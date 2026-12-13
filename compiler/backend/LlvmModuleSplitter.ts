/**
 * Splits the LLVM IR of a whole program into one LLVM module per object file.
 *
 * Code generation sees the whole program, so each symbol is generated once and
 * the numbers it hands out (exception type ids, thunk names) agree everywhere.
 * Splitting its output keeps both properties: every strong definition goes to
 * exactly one unit and the others declare it. Generating each module on its own
 * would have to reproduce the same decisions in every module instead.
 */

/** One LLVM module of a split program. */
export interface LlvmUnit {
  /** The source file whose functions it defines, or the shared unit's key. */
  readonly key: string;
  readonly llvmIR: string;
}

export interface LlvmSplitOptions {
  /** Source file of each function that has one, by symbol name. */
  readonly definitionFiles: ReadonlyMap<string, string>;
  /** Files that get a unit of their own, in output order. */
  readonly files: readonly string[];
  /** Key of the unit for everything else: globals, thunks, runtime helpers. */
  readonly sharedKey: string;
}

type ItemKind =
  | "type"
  | "attributes"
  | "metadata"
  | "namedMetadata"
  | "declaration"
  | "global"
  | "alias"
  | "function";

interface Item {
  readonly name: string;
  readonly kind: ItemKind;
  readonly text: string;
  /** Copied into every unit that uses it; the linker merges or ignores copies. */
  readonly copied: boolean;
  /** Names of other items the text mentions. */
  references: string[];
  /** What a unit contains when another one defines the item. */
  external?: Item;
}

/** Strings and comments can hold anything, so they are matched first. */
const TOKEN_PATTERN =
  /[@%]"[^"]*"|"[^"]*"|;[^\n]*|[@%!][-a-zA-Z$._][-a-zA-Z$._0-9]*|[@!#]\d+/g;
const NAME = String.raw`(?:"[^"]*"|[-a-zA-Z$._0-9]+)`;
const GLOBAL_PATTERN = new RegExp(
  String.raw`^(@${NAME}) = ((?:[a-z_]+(?:\([^)]*\))? )*?)(global|constant|alias) `,
);
const FUNCTION_NAME_PATTERN = new RegExp(String.raw`(@${NAME})\(`);
const ITEM_NAME_PATTERN = new RegExp(String.raw`^([%!]${NAME}) = `);
const ATTRIBUTES_PATTERN = /^attributes (#\d+) = /;
const FUNCTION_LINKAGE_PATTERN = /^define ((?:[a-z_]+ )*?)(internal |private )/;

export function splitLlvmModule(
  llvmIR: string,
  options: LlvmSplitOptions,
): LlvmUnit[] {
  const { header, items } = parseItems(llvmIR);
  const files = new Set(options.files);
  const owned = new Map<string, Item[]>();
  for (const item of items.values()) {
    if (!isStrongDefinition(item)) continue;
    const owner = findOwner(item, items, options.definitionFiles);
    const key =
      owner !== undefined && files.has(owner) ? owner : options.sharedKey;
    const group = owned.get(key);
    if (group) group.push(item);
    else owned.set(key, [item]);
  }

  const units: LlvmUnit[] = [];
  for (const key of [...options.files, options.sharedKey]) {
    const definitions = owned.get(key);
    if (!definitions) continue;
    units.push({ key, llvmIR: renderUnit(header, items, definitions) });
  }
  return units;
}

function isStrongDefinition(item: Item): boolean {
  return (
    !item.copied &&
    (item.kind === "function" ||
      item.kind === "global" ||
      item.kind === "alias")
  );
}

/** An alias lives beside the function it names, which must be a definition. */
function findOwner(
  item: Item,
  items: ReadonlyMap<string, Item>,
  definitionFiles: ReadonlyMap<string, string>,
): string | undefined {
  if (item.kind === "alias") {
    const target = item.references.find(
      (name) => items.get(name)?.kind === "function",
    );
    if (target) return definitionFiles.get(symbolName(target));
  }
  return definitionFiles.get(symbolName(item.name));
}

function symbolName(reference: string): string {
  const name = reference.slice(1);
  return name.startsWith('"') ? name.slice(1, -1) : name;
}

function parseItems(llvmIR: string): {
  header: string[];
  items: Map<string, Item>;
} {
  const header: string[] = [];
  const items = new Map<string, Item>();
  const lines = llvmIR.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line === "" || line.startsWith(";")) continue;
    if (line.startsWith("target ") || line.startsWith("source_filename ")) {
      header.push(line);
      continue;
    }

    const start = index;
    if (line.startsWith("define ")) {
      while (lines[index] !== "}") {
        if (++index >= lines.length) throw unexpectedIr(line);
      }
    } else {
      let depth = bracketDepth(line);
      while (depth > 0) {
        if (++index >= lines.length) throw unexpectedIr(line);
        depth += bracketDepth(lines[index]!);
      }
    }
    const item = parseItem(lines.slice(start, index + 1).join("\n"));
    items.set(item.name, item);
  }

  for (const item of items.values()) {
    resolveReferences(item, items);
    if (item.external) resolveReferences(item.external, items);
  }
  return { header, items };
}

function unexpectedIr(line: string): Error {
  return new Error(`Cannot split LLVM IR at: ${line.slice(0, 120)}`);
}

function bracketDepth(line: string): number {
  let depth = 0;
  for (const token of line.matchAll(/"[^"]*"|;.*|[([{]|[)\]}]/g)) {
    const text = token[0];
    if ("([{".includes(text)) depth++;
    else if (")]}".includes(text)) depth--;
  }
  return depth;
}

function parseItem(text: string): Item {
  if (text.startsWith("define ")) return parseFunction(text);
  if (text.startsWith("declare ")) {
    const name = FUNCTION_NAME_PATTERN.exec(text)?.[1];
    if (!name) throw unexpectedIr(text);
    return makeItem(name, "declaration", text, true);
  }
  if (text.startsWith("@")) return parseGlobal(text);

  const attributes = ATTRIBUTES_PATTERN.exec(text)?.[1];
  if (attributes) return makeItem(attributes, "attributes", text, true);
  const name = ITEM_NAME_PATTERN.exec(text)?.[1];
  if (!name) throw unexpectedIr(text);
  if (name.startsWith("%")) return makeItem(name, "type", text, true);
  return makeItem(
    name,
    /^!\d/.test(name) ? "metadata" : "namedMetadata",
    text,
    true,
  );
}

function makeItem(
  name: string,
  kind: ItemKind,
  text: string,
  copied: boolean,
): Item {
  return { name, kind, text, copied, references: [] };
}

function parseFunction(text: string): Item {
  const bodyStart = text.indexOf("{\n");
  const nameMatch = FUNCTION_NAME_PATTERN.exec(text);
  if (bodyStart < 0 || !nameMatch) throw unexpectedIr(text);
  const name = nameMatch[1]!;
  if (/^define (?:[a-z_]+ )*?linkonce_odr /.test(text)) {
    return makeItem(name, "function", text, true);
  }
  // An internal function is one definition the other units have to reach.
  const definition = text.replace(FUNCTION_LINKAGE_PATTERN, "define $1hidden ");

  const signatureStart = definition.indexOf(`${name}(`) + name.length;
  const signatureEnd = matchingBracket(definition, signatureStart) + 1;
  const suffix = definition
    .slice(signatureEnd, definition.indexOf("{\n", signatureEnd))
    .replace(/ !dbg !\d+/, "")
    .replace(/ align \d+/, "")
    .trimEnd();
  return {
    ...makeItem(name, "function", definition, false),
    external: makeItem(
      name,
      "declaration",
      `declare ${definition.slice("define ".length, signatureEnd)}${suffix}`,
      true,
    ),
  };
}

function parseGlobal(text: string): Item {
  const match = GLOBAL_PATTERN.exec(text);
  if (!match) throw unexpectedIr(text);
  const [prefix, name, modifiers, keyword] = match as unknown as [
    string,
    string,
    string,
    string,
  ];
  const words = modifiers.split(" ");
  if (words.includes("external"))
    return makeItem(name, "declaration", text, true);

  const rest = text.slice(prefix.length);
  const type = rest.slice(0, typeLength(rest));
  if (keyword === "alias") {
    return {
      ...makeItem(name, "alias", text, false),
      external: makeItem(
        name,
        "declaration",
        aliasDeclaration(name, type),
        true,
      ),
    };
  }
  if (
    words.includes("linkonce_odr") ||
    (words.includes("private") && keyword === "constant")
  ) {
    return makeItem(name, "global", text, true);
  }

  const kept = words
    .filter((word) => word !== "private" && word !== "internal" && word !== "")
    .map((word) => `${word} `)
    .join("");
  // A file-local variable is still one variable to every unit that uses it.
  const isLocal = words.includes("private") || words.includes("internal");
  const hidden = isLocal ? "hidden " : "";
  return {
    ...makeItem(
      name,
      "global",
      `${name} = ${hidden}${kept}${keyword} ${rest}`,
      false,
    ),
    external: makeItem(
      name,
      "declaration",
      `${name} = external ${hidden}${kept}${keyword} ${type}`,
      true,
    ),
  };
}

/** The type of an alias is the function type of what it names. */
function aliasDeclaration(name: string, type: string): string {
  const parameters = type.indexOf("(");
  return parameters < 0
    ? `${name} = external global ${type}`
    : `declare ${type.slice(0, parameters)}${name}${type.slice(parameters)}`;
}

/** Length of the type at the start of `text`, e.g. `i32 (i8*)*` or `[2 x T]`. */
function typeLength(text: string): number {
  let index = 0;
  while (index < text.length) {
    const character = text[index]!;
    if ("([{<".includes(character)) {
      index = matchingBracket(text, index) + 1;
    } else if (character === '"') {
      index = text.indexOf('"', index + 1) + 1;
    } else if (character === ",") {
      return index;
    } else if (character === " ") {
      // A space ends the type unless a parameter list follows it.
      if (text[index + 1] !== "(") return index;
      index++;
    } else {
      index++;
    }
  }
  return index;
}

function matchingBracket(text: string, start: number): number {
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    const character = text[index]!;
    if (character === '"') {
      index = text.indexOf('"', index + 1);
      if (index < 0) break;
    } else if ("([{<".includes(character)) {
      depth++;
    } else if (")]}>".includes(character) && --depth === 0) {
      return index;
    }
  }
  throw unexpectedIr(text.slice(start));
}

function resolveReferences(item: Item, items: ReadonlyMap<string, Item>): void {
  const references = new Set<string>();
  for (const token of item.text.matchAll(TOKEN_PATTERN)) {
    const name = token[0];
    if (name !== item.name && items.has(name)) references.add(name);
  }
  item.references = [...references];
}

const SECTION_ORDER: readonly ItemKind[][] = [
  ["type"],
  ["declaration", "global"],
  ["function"],
  ["alias"],
  ["attributes"],
  ["namedMetadata", "metadata"],
];

function renderUnit(
  header: readonly string[],
  items: ReadonlyMap<string, Item>,
  definitions: readonly Item[],
): string {
  const owned = new Set(definitions.map(({ name }) => name));
  const included = new Map<string, Item>();
  const pending: Item[] = [...definitions];
  const definesGlobal = definitions.some(({ kind }) => kind === "global");
  for (const item of items.values()) {
    if (item.kind === "namedMetadata") pending.push(item);
  }
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (included.has(next.name)) continue;
    // A compile unit lists the program's global variables. Only the unit that
    // defines them may, or a debugger finds entries without an address.
    const item =
      !definesGlobal && next.text.includes("!DICompileUnit(")
        ? withoutGlobalList(next, items)
        : next;
    included.set(item.name, item);
    for (const name of item.references) {
      if (included.has(name)) continue;
      const target = items.get(name)!;
      pending.push(
        target.external && !owned.has(name) ? target.external : target,
      );
    }
  }

  const sections: string[] = [header.join("\n")];
  for (const kinds of SECTION_ORDER) {
    const texts: string[] = [];
    // Program order keeps a type before the ones that contain it.
    for (const name of items.keys()) {
      const item = included.get(name);
      if (item && kinds.includes(item.kind)) texts.push(item.text);
    }
    if (texts.length > 0) sections.push(texts.join("\n"));
  }
  return renumber(`${sections.join("\n\n")}\n`, included);
}

function withoutGlobalList(unit: Item, items: ReadonlyMap<string, Item>): Item {
  const stripped: Item = {
    ...unit,
    text: unit.text.replace(/, globals: !\d+/, ""),
  };
  resolveReferences(stripped, items);
  return stripped;
}

/**
 * Numbers local names in order of appearance. They are assigned program-wide,
 * so otherwise an extra string literal in one module would change the text, and
 * with it the cache key, of every module after it.
 */
function renumber(text: string, included: ReadonlyMap<string, Item>): string {
  const renamed = new Map<string, string>();
  const counters = new Map<string, number>();
  const rename = (name: string, prefix: string): string => {
    const existing = renamed.get(name);
    if (existing !== undefined) return existing;
    const next = counters.get(prefix) ?? 0;
    counters.set(prefix, next + 1);
    const replacement = `${prefix}${next}`;
    renamed.set(name, replacement);
    return replacement;
  };
  return text.replace(TOKEN_PATTERN, (token) => {
    if (/^[!#]\d/.test(token)) return rename(token, token[0]!);
    if (/^@\.str\.\d+$/.test(token)) return rename(token, "@.str.");
    const capture = /^%struct\.lambda_capture_\d+$/.test(token);
    return capture && included.has(token)
      ? rename(token, "%struct.lambda_capture_")
      : token;
  });
}
