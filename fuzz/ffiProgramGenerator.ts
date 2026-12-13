/**
 * Random programs half in BPL and half in C that call each other.
 *
 * BPL calls C functions with scalars, enums, by-value structs and struct
 * pointers; C calls BPL functions exported with `@[c_export]` or passed as
 * callbacks. The receiving side prints every value it gets, down to the last
 * field and array element, and the generator knows what each one should be.
 */

interface Scalar {
  readonly kind: "scalar";
  readonly bpl: string;
  readonly c: string;
  /** Integer width and signedness; absent for the other kinds. */
  readonly bits?: number;
  readonly signed?: boolean;
}
interface Struct {
  readonly kind: "struct";
  readonly name: string;
  readonly fields: readonly Type[];
}
interface FixedArray {
  readonly kind: "array";
  readonly element: Type;
  readonly length: number;
}
type Type = Scalar | Struct | FixedArray;
type Value = bigint | number | boolean | string | readonly Value[];

const integer = (bpl: string, c: string, bits: number, signed: boolean) =>
  ({ kind: "scalar", bpl, c, bits, signed }) as const;
const SCALARS: readonly Scalar[] = [
  integer("i8", "signed char", 8, true),
  integer("u8", "unsigned char", 8, false),
  integer("short", "short", 16, true),
  integer("ushort", "unsigned short", 16, false),
  integer("int", "int", 32, true),
  integer("uint", "unsigned", 32, false),
  integer("long", "long long", 64, true),
  integer("ulong", "unsigned long long", 64, false),
  { kind: "scalar", bpl: "f32", c: "float" },
  { kind: "scalar", bpl: "double", c: "double" },
  { kind: "scalar", bpl: "bool", c: "_Bool" },
  { kind: "scalar", bpl: "string", c: "const char *" },
  { kind: "scalar", bpl: "Color", c: "enum Color" },
];
const COLORS = ["Red", "Green", "Blue"];

export interface FfiProgram {
  readonly bpl: string;
  readonly c: string;
  readonly expectedStdout: string;
}

export function generateFfiProgram(rng: () => number): FfiProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  const list = <T>(min: number, max: number, make: (index: number) => T) =>
    Array.from({ length: int(min, max) }, (_, index) => make(index));

  // ---- Values ------------------------------------------------------------

  const valueOf = (type: Type): Value => {
    if (type.kind === "struct") return type.fields.map(valueOf);
    if (type.kind === "array")
      return Array.from({ length: type.length }, () => valueOf(type.element));
    if (type.bits !== undefined) {
      const max = (1n << BigInt(type.signed ? type.bits - 1 : type.bits)) - 1n;
      const roll = rng();
      if (roll < 0.15) return max;
      // One above the smallest, which has no literal of its own in C.
      if (roll < 0.3) return type.signed ? -max : 0n;
      const value = BigInt(Math.floor(rng() * 2 ** 53)) * 1021n;
      return (type.signed && chance(0.5) ? -1n : 1n) * (value % (max + 1n));
    }
    if (type.bpl === "bool") return chance(0.5);
    if (type.bpl === "string") return pick(["", "x", "hello", "a b"]);
    if (type.bpl === "Color") return pick(COLORS);
    return int(-4000, 4000) / 8;
  };
  const literal = (type: Type, value: Value, language: "bpl" | "c"): string => {
    const bpl = language === "bpl";
    if (type.kind !== "scalar") {
      const items = (value as readonly Value[]).map((item, index) => {
        const isArray = type.kind === "array";
        const text = literal(
          isArray ? type.element : type.fields[index]!,
          item,
          language,
        );
        return bpl && !isArray ? `m${index}: ${text}` : text;
      });
      if (type.kind === "array")
        return bpl ? `[${items.join(", ")}]` : `{ ${items.join(", ")} }`;
      return bpl
        ? `${type.name} { ${items.join(", ")} }`
        : `{ ${items.join(", ")} }`;
    }
    if (typeof value === "string") {
      if (type.bpl === "Color") return bpl ? `Color.${value}` : value;
      return JSON.stringify(value);
    }
    if (typeof value === "boolean") return bpl ? `${value}` : value ? "1" : "0";
    if (typeof value === "number")
      return bpl ? `cast<${type.bpl}>(${value.toFixed(3)})` : `${value}`;
    return bpl
      ? `cast<${type.bpl}>(${value})`
      : `${value}${type.signed ? "LL" : "ULL"}`;
  };

  // ---- Printing ----------------------------------------------------------

  /** The scalars inside `text`, each with what `printf` needs and prints. */
  const leaves = (
    type: Type,
    text: string,
    value: Value,
    language: "bpl" | "c",
  ): { format: string; argument: string; printed: string }[] => {
    if (type.kind !== "scalar")
      return (value as readonly Value[]).flatMap((item, index) =>
        type.kind === "array"
          ? leaves(type.element, `${text}[${index}]`, item, language)
          : leaves(type.fields[index]!, `${text}.m${index}`, item, language),
      );
    const bpl = language === "bpl";
    const cast = (to: string, c: string) =>
      bpl ? `cast<${to}>(${text})` : `(${c})${text}`;
    if (typeof value === "bigint")
      return [
        type.signed
          ? {
              format: "%lld",
              argument: cast("long", "long long"),
              printed: `${value}`,
            }
          : {
              format: "%llu",
              argument: cast("ulong", "unsigned long long"),
              printed: `${value}`,
            },
      ];
    if (typeof value === "number")
      return [
        {
          format: "%.3f",
          argument: cast("double", "double"),
          printed: (value === 0 ? 0 : value).toFixed(3),
        },
      ];
    if (typeof value === "boolean")
      return [
        {
          format: "%d",
          argument: cast("int", "int"),
          printed: value ? "1" : "0",
        },
      ];
    if (type.bpl === "string")
      return [{ format: "<%s>", argument: text, printed: `<${value}>` }];
    // An enum passed to a variadic function arrives as its tag.
    return [
      {
        format: "%d",
        argument: text,
        printed: `${COLORS.indexOf(value as string)}`,
      },
    ];
  };
  const output: string[] = [];
  /** A statement that prints `values`; its output is expected next. */
  const print = (
    label: string,
    values: readonly { type: Type; text: string; value: Value }[],
    language: "bpl" | "c",
  ): { statement: string; line: string } => {
    const all = values.flatMap(({ type, text, value }) =>
      leaves(type, text, value, language),
    );
    return {
      statement: `printf("${[label, ...all.map(({ format }) => format)].join(" ")}\\n"${all.map(({ argument }) => `, ${argument}`).join("")});`,
      line: [label, ...all.map(({ printed }) => printed)].join(" "),
    };
  };

  // ---- Declarations ------------------------------------------------------

  const structs: Struct[] = [];
  const cType = (type: Type, name: string): string => {
    let suffix = "";
    while (type.kind === "array") {
      suffix += `[${type.length}]`;
      type = type.element;
    }
    const base = type.kind === "struct" ? `struct ${type.name}` : type.c;
    return `${base} ${name}${suffix}`.trim();
  };
  const bplType = (type: Type): string => {
    let suffix = "";
    while (type.kind === "array") {
      suffix += `[${type.length}]`;
      type = type.element;
    }
    return (type.kind === "struct" ? type.name : type.bpl) + suffix;
  };
  const fieldType = (kinds: readonly Scalar[]): Type => {
    let type: Type =
      structs.length > 0 && chance(0.2) ? pick(structs) : pick(kinds);
    for (let depth = chance(0.2) ? int(1, 2) : 0; depth > 0; depth--)
      type = { kind: "array", element: type, length: int(1, 4) };
    return type;
  };
  for (let index = int(3, 7); index > 0; index--) {
    // Structs of one or two kinds of scalar have calling conventions of their
    // own on some targets.
    const kinds = list(1, 3, () => pick(SCALARS));
    structs.push({
      kind: "struct",
      name: `S${structs.length}`,
      fields: list(1, 5, () => fieldType(kinds)),
    });
  }
  const anyType = (): Type => (chance(0.5) ? pick(SCALARS) : pick(structs));

  const bpl: string[] = [];
  const c: string[] = [];
  const main: string[] = [];
  const line = (text: string) => output.push(text);
  const parameters = (types: readonly Type[], language: "bpl" | "c") =>
    types
      .map((type, index) =>
        language === "bpl"
          ? `p${index}: ${bplType(type)}`
          : cType(type, `p${index}`),
      )
      .join(", ") || (language === "c" ? "void" : "");
  const received = (types: readonly Type[], values: readonly Value[]) =>
    types.map((type, index) => ({
      type,
      text: `p${index}`,
      value: values[index]!,
    }));

  /** BPL calls a C function and prints its result. */
  const callOut = (index: number) => {
    const types = list(0, 9, anyType);
    const values = types.map(valueOf);
    const result = anyType();
    const returned = valueOf(result);
    const got = print(`c${index}`, received(types, values), "c");
    c.push(
      `${cType(result, "")} c${index}(${parameters(types, "c")}) {\n    ${got.statement}\n    ${cType(result, "r")} = ${literal(result, returned, "c")};\n    return r;\n}`,
    );
    bpl.push(
      `extern c${index}(${parameters(types, "bpl")}) ret ${bplType(result)};`,
    );
    const back = print(
      `=${index}`,
      [{ type: result, text: `r${index}`, value: returned }],
      "bpl",
    );
    // Arguments are literals or locals: the call may copy either.
    const args = types.map((type, position) => {
      const text = literal(type, values[position]!, "bpl");
      if (chance(0.5)) return text;
      const name = `a${index}_${position}`;
      main.push(`local ${name}: ${bplType(type)} = ${text};`);
      return name;
    });
    main.push(
      `local r${index}: ${bplType(result)} = c${index}(${args.join(", ")});`,
      back.statement,
    );
    line(got.line);
    line(back.line);
  };

  /** C reads and replaces a struct through a pointer. */
  const callPointer = (index: number) => {
    const type = pick(structs);
    const before = valueOf(type);
    const after = valueOf(type);
    const got = print(
      `p${index}`,
      [{ type, text: "(*p)", value: before }],
      "c",
    );
    c.push(
      `void p${index}(struct ${type.name} *p) {\n    ${got.statement}\n    struct ${type.name} next = ${literal(type, after, "c")};\n    *p = next;\n}`,
    );
    bpl.push(`extern p${index}(p: *${type.name});`);
    const back = print(
      `=${index}`,
      [{ type, text: `v${index}`, value: after }],
      "bpl",
    );
    main.push(
      `local v${index}: ${type.name} = ${literal(type, before, "bpl")};`,
      `p${index}(&v${index});`,
      back.statement,
    );
    line(got.line);
    line(back.line);
  };

  /** C calls a BPL function, exported or passed to it, with scalars. */
  const callIn = (index: number) => {
    const types = list(0, 9, () => pick(SCALARS.filter(isPlain)));
    const values = types.map(valueOf);
    const result = pick(SCALARS.filter(isPlain));
    const returned = valueOf(result);
    const exported = chance(0.5);
    const got = print(`b${index}`, received(types, values), "bpl");
    bpl.push(
      `${exported ? "@[c_export]\n" : ""}frame b${index}(${parameters(types, "bpl")}) ret ${result.bpl} {\n    ${got.statement}\n    return ${literal(result, returned, "bpl")};\n}`,
      exported
        ? `extern run${index}();`
        : `extern run${index}(f: Func<${result.bpl}>(${types.map(bplType).join(", ")}));`,
    );
    const back = print(
      `=${index}`,
      [{ type: result, text: "r", value: returned }],
      "c",
    );
    const callee = exported ? `b${index}` : "f";
    const prototype = `${result.c} ${exported ? callee : "(*f)"}(${parameters(types, "c")})`;
    c.push(
      `${exported ? `${prototype};\n` : ""}void run${index}(${exported ? "void" : prototype}) {\n    ${cType(result, "r")} = ${callee}(${types.map((type, position) => literal(type, values[position]!, "c")).join(", ")});\n    ${back.statement}\n}`,
    );
    main.push(`run${index}(${exported ? "" : `b${index}`});`);
    line(got.line);
    line(back.line);
  };

  for (let index = 0, count = int(6, 14); index < count; index++)
    pick([callOut, callOut, callPointer, callIn])(index);

  const structText = (language: "bpl" | "c") =>
    structs.map(
      ({ name, fields }) =>
        `struct ${name} { ${fields
          .map((type, index) =>
            language === "bpl"
              ? `m${index}: ${bplType(type)},`
              : `${cType(type, `m${index}`)};`,
          )
          .join(" ")} }${language === "c" ? ";" : ""}`,
    );
  return {
    bpl: [
      `extern printf(fmt: string, ...);`,
      `enum Color { ${COLORS.join(", ")} }`,
      ...structText("bpl"),
      ...bpl,
      `frame main() ret int {\n${main.map((text) => `    ${text}`).join("\n")}\n    return 0;\n}`,
      "",
    ].join("\n"),
    c: [
      "#include <stdio.h>",
      `enum Color { ${COLORS.join(", ")} };`,
      ...structText("c"),
      ...c,
      "",
    ].join("\n"),
    expectedStdout: output.map((text) => `${text}\n`).join(""),
  };
}

/** Types that callbacks and exports take besides numbers and pointers. */
function isPlain(type: Scalar): boolean {
  return type.bpl !== "Color";
}
