/**
 * Compares the debug type of every variable with the LLVM type it is stored as.
 *
 * Debug information is metadata, so nothing else notices when it is wrong: LLVM
 * accepts any description, and only a debugger would print garbage. The check
 * works on the IR text and follows structs, arrays and pointers to the end.
 */

type LlvmType =
  | { kind: "int" | "float"; bits: number }
  | { kind: "pointer"; to: LlvmType | undefined }
  | { kind: "array"; count: number; element: LlvmType }
  | { kind: "struct"; name?: string; fields: LlvmType[]; opaque?: boolean };

interface Layout {
  readonly size: number;
  readonly align: number;
}

const FLOAT_BITS: Record<string, number> = { half: 16, float: 32, double: 64 };

/** Parses the LLVM types of one module; named structs are resolved lazily. */
class LlvmTypes {
  private readonly bodies = new Map<string, string>();
  private readonly named = new Map<string, LlvmType>();
  private readonly layouts = new Map<LlvmType, Layout>();

  constructor(llvmIR: string) {
    for (const match of llvmIR.matchAll(/^%([^ ]+) = type (.*)$/gm))
      this.bodies.set(match[1]!, match[2]!);
  }

  parse(text: string): LlvmType {
    const { type, end } = this.read(text.trim(), 0);
    if (end !== text.trim().length)
      throw new Error(`Cannot parse LLVM type: ${text}`);
    return type;
  }

  private read(text: string, start: number): { type: LlvmType; end: number } {
    let { type, end } = this.readBase(text, start);
    for (;;) {
      if (text[end] === "*") {
        type = { kind: "pointer", to: type };
        end++;
      } else if (text.startsWith(" (", end)) {
        // A function type only ever appears behind a pointer.
        let depth = 0;
        do {
          end++;
          if (text[end] === "(") depth++;
          else if (text[end] === ")") depth--;
        } while (depth > 0);
        end += 2;
        type = { kind: "pointer", to: undefined };
      } else {
        return { type, end };
      }
    }
  }

  private readBase(
    text: string,
    start: number,
  ): { type: LlvmType; end: number } {
    const rest = text.slice(start);
    const array = /^\[(\d+) x /.exec(rest);
    if (array) {
      const { type, end } = this.read(text, start + array[0].length);
      return {
        type: { kind: "array", count: Number(array[1]), element: type },
        end: end + 1,
      };
    }
    if (rest.startsWith("{")) {
      const fields: LlvmType[] = [];
      let at = start + 1;
      for (;;) {
        while (text[at] === " " || text[at] === ",") at++;
        if (text[at] === "}")
          return { type: { kind: "struct", fields }, end: at + 1 };
        const { type, end } = this.read(text, at);
        fields.push(type);
        at = end;
      }
    }
    const word = /^%?[-a-zA-Z$._0-9]+/.exec(rest)?.[0];
    if (!word) throw new Error(`Cannot parse LLVM type: ${text}`);
    const end = start + word.length;
    if (word.startsWith("%")) return { type: this.lookup(word.slice(1)), end };
    if (FLOAT_BITS[word])
      return { type: { kind: "float", bits: FLOAT_BITS[word] }, end };
    if (word === "void") return { type: { kind: "struct", fields: [] }, end };
    return { type: { kind: "int", bits: Number(word.slice(1)) }, end };
  }

  private lookup(name: string): LlvmType {
    const known = this.named.get(name);
    if (known) return known;
    const body = this.bodies.get(name);
    const opaque = !body || body === "opaque";
    const type: LlvmType = { kind: "struct", name, fields: [], opaque };
    this.named.set(name, type);
    if (!opaque) {
      const parsed = this.parse(body);
      if (parsed.kind === "struct") type.fields.push(...parsed.fields);
    }
    return type;
  }

  /** The layout on x86-64, the target the generated programs are built for. */
  layout(type: LlvmType): Layout {
    const known = this.layouts.get(type);
    if (known) return known;
    const result = this.computeLayout(type);
    this.layouts.set(type, result);
    return result;
  }

  private computeLayout(type: LlvmType): Layout {
    switch (type.kind) {
      case "int":
      case "float": {
        const size = Math.max(1, type.bits / 8);
        return { size, align: size };
      }
      case "pointer":
        return { size: 8, align: 8 };
      case "array": {
        const { size, align } = this.layout(type.element);
        return { size: size * type.count, align };
      }
      case "struct": {
        const align = Math.max(
          1,
          ...type.fields.map((field) => this.layout(field).align),
        );
        const offsets = this.offsets(type.fields);
        const last = type.fields.length - 1;
        const end =
          last < 0 ? 0 : offsets[last]! + this.layout(type.fields[last]!).size;
        return { size: Math.ceil(end / align) * align, align };
      }
    }
  }

  offsets(fields: readonly LlvmType[]): number[] {
    let offset = 0;
    return fields.map((field) => {
      const { size, align } = this.layout(field);
      const start = Math.ceil(offset / align) * align;
      offset = start + size;
      return start;
    });
  }
}

function describe(type: LlvmType): string {
  switch (type.kind) {
    case "int":
      return `i${type.bits}`;
    case "float":
      return `f${type.bits}`;
    case "pointer":
      return type.to ? `${describe(type.to)}*` : "function*";
    case "array":
      return `[${type.count} x ${describe(type.element)}]`;
    case "struct":
      return type.name ?? `{ ${type.fields.map(describe).join(", ")} }`;
  }
}

/** Encodings of `DW_AT_encoding`: boolean, signed, unsigned and characters. */
const INTEGER_ENCODINGS = new Set(["2", "5", "6", "7", "8"]);
const FLOAT_ENCODING = "4";

class Checker {
  readonly problems: string[] = [];
  private readonly checked = new Set<string>();

  constructor(
    private readonly types: LlvmTypes,
    private readonly nodes: ReadonlyMap<string, string>,
  ) {}

  private field(node: string, name: string): string | undefined {
    return new RegExp(`\\b${name}: ("[^"]*"|[^,)]+)`).exec(node)?.[1];
  }

  check(type: LlvmType, id: string | undefined, path: string): void {
    const key = `${describe(type)} ${id}`;
    if (this.checked.has(key)) return;
    this.checked.add(key);

    const node = id && id !== "null" ? this.nodes.get(id) : undefined;
    const fail = (found: string): void => {
      this.problems.push(`${path}: ${describe(type)} is described as ${found}`);
    };
    if (!node) return fail("void");

    // A type the program never defines can only be declared.
    if (type.kind === "struct" && type.opaque) return;

    const name = this.field(node, "name") ?? this.field(node, "tag") ?? "?";
    const size = Number(this.field(node, "size")) / 8;
    const actual = this.types.layout(type).size;
    if (size !== actual) return fail(`${name} of ${size} bytes, not ${actual}`);

    switch (type.kind) {
      case "int":
      case "float": {
        if (type.kind === "int" && node.includes("DW_TAG_enumeration_type"))
          return;
        const encoding = this.field(node, "encoding") ?? "";
        const expected =
          type.kind === "float"
            ? encoding === FLOAT_ENCODING
            : INTEGER_ENCODINGS.has(encoding);
        if (!node.startsWith("!DIBasicType") || !expected) fail(name);
        return;
      }
      case "pointer": {
        if (!node.includes("DW_TAG_pointer_type")) return fail(name);
        const { to } = type;
        // `i8*` stands for any erased pointer, and code has no debug type.
        if (!to || (to.kind === "int" && to.bits === 8)) return;
        return this.check(to, this.field(node, "baseType"), `*${path}`);
      }
      case "array": {
        const count = /count: (\d+)/.exec(this.elements(node)[0] ?? "")?.[1];
        // The payload of an enum, described as a union of its variants.
        if (node.includes("DW_TAG_union_type")) {
          const oversized = this.elements(node).find(
            (member) => Number(this.field(member, "size")) / 8 > size,
          );
          if (oversized) fail(`a smaller union than ${oversized}`);
          return;
        }
        if (!node.includes("DW_TAG_array_type") || Number(count) !== type.count)
          return fail(`${name}[${count}]`);
        return this.check(
          type.element,
          this.field(node, "baseType"),
          `${path}[]`,
        );
      }
      case "struct":
        return this.checkMembers(type, node, path);
    }
  }

  private elements(node: string): string[] {
    const list = this.nodes.get(this.field(node, "elements") ?? "") ?? "";
    return [...list.matchAll(/!\d+/g)].map(
      (match) => this.nodes.get(match[0]) ?? "",
    );
  }

  private checkMembers(
    type: LlvmType & { kind: "struct" },
    node: string,
    path: string,
  ): void {
    const members = new Map<number, string>();
    for (const member of this.elements(node)) {
      const offset = Number(this.field(member, "offset")) / 8;
      if (members.has(offset))
        this.problems.push(`${path}: two members at offset ${offset}`);
      members.set(offset, member);
    }
    // LLVM stores a struct without fields as one byte.
    if (members.size === 0 && type.fields.map(describe).join() === "i8") return;
    const offsets = this.types.offsets(type.fields);
    for (const [index, field] of type.fields.entries()) {
      const offset = offsets[index]!;
      const member = members.get(offset);
      members.delete(offset);
      if (member) {
        const name = this.field(member, "name")!.replaceAll('"', "");
        this.check(field, this.field(member, "baseType"), `${path}.${name}`);
      } else if (
        // The method table and padding are the compiler's own.
        !(index === 0 && describe(field) === "i8*") &&
        this.types.layout(field).size > 0 &&
        !(field.kind === "array" && describe(field.element) === "i8")
      ) {
        this.problems.push(
          `${path}: ${describe(type)} has no member for field ${index}, ${describe(field)}`,
        );
      }
    }
    for (const offset of members.keys())
      this.problems.push(`${path}: a member at offset ${offset} has no field`);
  }
}

/** Describes each variable whose debug type does not match its storage. */
export function checkDebugInfo(llvmIR: string): string[] {
  const nodes = new Map<string, string>();
  for (const match of llvmIR.matchAll(/^(!\d+) = (?:distinct )?(.*)$/gm))
    nodes.set(match[1]!, match[2]!);
  const types = new LlvmTypes(llvmIR);
  const checker = new Checker(types, nodes);

  const variable = (storage: string, id: string) => {
    const node = nodes.get(id) ?? "";
    const name = /\bname: "([^"]*)"/.exec(node)?.[1] ?? id;
    checker.check(types.parse(storage), /\btype: (!\d+)/.exec(node)?.[1], name);
  };
  const scopes = new Map<string, string>();
  for (const match of llvmIR.matchAll(
    /call void @llvm\.dbg\.declare\(metadata (.*)\* %[^ ,]+, metadata (!\d+), metadata !DIExpression\(([^)]*)\)/g,
  )) {
    // Storage that is dereferenced first holds the variable's address.
    const [, storage, id, operations] = match;
    variable(
      operations === "DW_OP_deref" ? storage!.replace(/\*$/, "") : storage!,
      id!,
    );
    // A debugger shows only one of two variables with the same name and scope.
    const node = nodes.get(id!) ?? "";
    const name = /\bname: "([^"]*)"/.exec(node)?.[1];
    const key = `${name} in ${/\bscope: (!\d+)/.exec(node)?.[1]}`;
    if (scopes.has(key))
      checker.problems.push(`${name}: declared twice in one debugger scope`);
    scopes.set(key, id!);
  }
  for (const match of llvmIR.matchAll(
    /^@[^ ]+ = (?:global|constant) (.*), !dbg (!\d+)$/gm,
  )) {
    const id = /\bvar: (!\d+)/.exec(nodes.get(match[2]!) ?? "")?.[1];
    if (id) variable(leadingType(match[1]!), id);
  }
  return checker.problems;
}

/** The type in front of a global's initial value. */
function leadingType(text: string): string {
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if ("[{(".includes(character)) depth++;
    else if ("]})".includes(character)) depth--;
    else if (character === " " && depth === 0 && text[index + 1] !== "(")
      return text.slice(0, index);
  }
  return text;
}
