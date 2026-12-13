/**
 * Random programs around `Any`, with an exact output oracle.
 *
 * Values of every kind (integers of each width, floating-point values, `bool`,
 * `char`, strings, pointers, structs, generic structs, enums, tuples, lambdas
 * and fixed arrays) are passed through `...Any` parameters and casts, then
 * told apart by `match` arms with guards, `is`, `match<T>` and read back with
 * `as` and `cast`. Types are also named through their aliases (`i32`, `f64`,
 * `uchar`, and the program's own `Num` and `Real`), which are the same types. A value boxed or read back the wrong way,
 * or a type confused with another, changes the output.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

type Kind =
  | "int"
  | "long"
  | "short"
  | "u8"
  | "char"
  | "bool"
  | "double"
  | "f32"
  | "string"
  | "pointer"
  | "point"
  | "boxInt"
  | "boxLong"
  | "choice"
  | "pair"
  | "lambda"
  | "array";

const KINDS: readonly Kind[] = [
  "int",
  "long",
  "short",
  "u8",
  "char",
  "bool",
  "double",
  "f32",
  "string",
  "pointer",
  "point",
  "boxInt",
  "boxLong",
  "choice",
  "pair",
  "lambda",
  "array",
];

/** The names a type can be written with; the first is the usual one. */
const SPELLINGS: Record<Kind, readonly string[]> = {
  int: ["int", "i32", "Num"],
  long: ["long", "i64"],
  short: ["short", "i16"],
  u8: ["u8", "uchar"],
  char: ["char", "i8"],
  bool: ["bool"],
  double: ["double", "f64", "float", "Real"],
  f32: ["f32"],
  string: ["string"],
  pointer: ["*int", "IntRef"],
  point: ["Pt"],
  boxInt: ["Box<int>", "IntBox"],
  boxLong: ["Box<long>"],
  choice: ["Ch"],
  pair: ["(int, long)", "Duo"],
  lambda: ["Lambda<int>(int)", "Fn"],
  array: ["int[3]", "Trio"],
};

/**
 * Aliases the program declares, through which a `T(v)` arm can name a type
 * that has no plain name of its own.
 */
const ALIASES: Partial<Record<Kind, string>> = {
  int: "Num",
  double: "Real",
  pointer: "IntRef",
  boxInt: "IntBox",
  pair: "Duo",
  lambda: "Fn",
  array: "Trio",
};

/** Kinds a `T(v)` match arm can name by a plain type name. */
const ARM_KINDS: readonly Kind[] = [
  "int",
  "long",
  "short",
  "u8",
  "char",
  "bool",
  "double",
  "f32",
  "string",
  "point",
  "choice",
];

/** What a value stands for in the model. */
type Model =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "point"; readonly x: number; readonly y: number }
  | { readonly kind: "choice"; readonly value: number | null }
  | { readonly kind: "pair"; readonly first: number; readonly second: number }
  | { readonly kind: "lambda"; readonly by: number }
  | { readonly kind: "array" };

interface Value {
  readonly kind: Kind;
  readonly text: string;
  readonly model: Model;
}

/** Globals the pointers point to, and the lambdas `main` declares. */
const GLOBALS = [11, 22, 33];
const LAMBDAS = [3, 5];
const ARRAY = [4, 5, 6];

export function generateAnyProgram(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean } = {},
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  const spell = (kind: Kind) =>
    chance(0.7) ? SPELLINGS[kind][0]! : pick(SPELLINGS[kind]);

  const value = (kind: Kind): Value => {
    const number = (text: string, n: number): Value => ({
      kind,
      text,
      model: { kind: "number", value: n },
    });
    switch (kind) {
      case "int": {
        const n = int(-40, 99);
        return number(chance(0.5) ? `${n}` : `cast<int>(${n})`, n);
      }
      case "long": {
        const n = int(-40, 99);
        return number(`cast<long>(${n})`, n);
      }
      case "short": {
        const n = int(-40, 99);
        return number(`cast<short>(${n})`, n);
      }
      case "u8": {
        const n = int(0, 255);
        return number(`cast<u8>(${n})`, n);
      }
      case "char": {
        const letter = pick([..."abcxyz"]);
        return {
          kind,
          text: `'${letter}'`,
          model: { kind: "text", value: letter },
        };
      }
      case "bool": {
        const b = chance(0.5);
        return number(`${b}`, b ? 1 : 0);
      }
      case "double": {
        const n = int(-20, 40) / 2;
        return number(Number.isInteger(n) ? `${n}.0` : `${n}`, n);
      }
      case "f32": {
        const n = int(-20, 40) / 4;
        return number(`cast<f32>(${n.toFixed(2)})`, n);
      }
      case "string": {
        const word = `w${int(0, 99)}`;
        return {
          kind,
          text: `"${word}"`,
          model: { kind: "text", value: word },
        };
      }
      case "pointer": {
        const index = int(0, GLOBALS.length - 1);
        return number(`&g${index}`, GLOBALS[index]!);
      }
      case "point": {
        const x = int(-9, 30);
        const y = int(-9, 30);
        return {
          kind,
          text: `Pt { x: ${x}, y: ${y} }`,
          model: { kind: "point", x, y },
        };
      }
      case "boxInt": {
        const n = int(-9, 50);
        return number(`Box<int> { v: ${n} }`, n);
      }
      case "boxLong": {
        const n = int(-9, 50);
        return number(`Box<long> { v: cast<long>(${n}) }`, n);
      }
      case "choice": {
        if (chance(0.3))
          return {
            kind,
            text: "Ch.Off",
            model: { kind: "choice", value: null },
          };
        const n = int(-9, 50);
        return {
          kind,
          text: `Ch.On(${n})`,
          model: { kind: "choice", value: n },
        };
      }
      case "pair": {
        const first = int(-9, 50);
        const second = int(-9, 50);
        return {
          kind,
          text: `(${first}, cast<long>(${second}))`,
          model: { kind: "pair", first, second },
        };
      }
      case "lambda": {
        const index = int(0, LAMBDAS.length - 1);
        return {
          kind,
          text: `add${index}`,
          model: { kind: "lambda", by: LAMBDAS[index]! },
        };
      }
      case "array":
        return { kind, text: "numbers", model: { kind: "array" } };
    }
  };

  /** `printf` arguments that show a value of the kind held in `name`. */
  const show = (
    kind: Kind,
    name: string,
  ): { format: string; args: string[] } => {
    switch (kind) {
      case "int":
        return { format: "%d", args: [name] };
      case "long":
        return { format: "%lld", args: [name] };
      case "short":
      case "u8":
      case "bool":
        return { format: "%d", args: [`cast<int>(${name})`] };
      case "char":
        return { format: "%c", args: [name] };
      case "double":
        return { format: "%.2f", args: [name] };
      case "f32":
        return { format: "%.2f", args: [`cast<double>(${name})`] };
      case "string":
        return { format: "%s", args: [name] };
      case "pointer":
        return { format: "%d", args: [`*${name}`] };
      case "point":
        return { format: "%d,%d", args: [`${name}.x`, `${name}.y`] };
      case "boxInt":
        return { format: "%d", args: [`${name}.v`] };
      case "boxLong":
        return { format: "%lld", args: [`${name}.v`] };
      case "choice":
        return {
          format: "%d",
          args: [`match (${name}) { Ch.On(n) => n, Ch.Off => -100 }`],
        };
      case "pair":
        return { format: "%d,%lld", args: [`${name}.0`, `${name}.1`] };
      case "lambda":
        return { format: "%d", args: [`${name}(2)`] };
      case "array":
        return {
          format: "%d",
          args: [`${name}[0] + ${name}[1] + ${name}[2]`],
        };
    }
  };
  const render = (model: Model): string => {
    switch (model.kind) {
      case "number":
        return Number.isInteger(model.value) && !isFractional(model)
          ? `${model.value}`
          : model.value.toFixed(2);
      case "text":
        return model.value;
      case "point":
        return `${model.x},${model.y}`;
      case "choice":
        return `${model.value ?? -100}`;
      case "pair":
        return `${model.first},${model.second}`;
      case "lambda":
        return `${2 + model.by}`;
      case "array":
        return `${ARRAY.reduce((sum, n) => sum + n, 0)}`;
    }
  };
  /** Floating-point kinds print with two decimals even when whole. */
  const fractional = new WeakSet<Model>();
  const isFractional = (model: Model) => fractional.has(model);

  /** A guard on the bound value `v`, and whether it holds for a model. */
  const guard = (
    kind: Kind,
  ): { text: string; holds: (model: Model) => boolean } | undefined => {
    const limit = int(-5, 30);
    const numeric = (model: Model) =>
      model.kind === "number" ? model.value : Number.NaN;
    switch (kind) {
      case "int":
      case "long":
        return { text: `v > ${limit}`, holds: (m) => numeric(m) > limit };
      case "short":
        return {
          text: `cast<int>(v) > ${limit}`,
          holds: (m) => numeric(m) > limit,
        };
      case "u8":
        return {
          text: `cast<int>(v) > ${limit * 4}`,
          holds: (m) => numeric(m) > limit * 4,
        };
      case "double":
        return { text: `v > ${limit}.0`, holds: (m) => numeric(m) > limit };
      case "f32":
        return {
          text: `cast<double>(v) > ${limit}.0`,
          holds: (m) => numeric(m) > limit,
        };
      case "bool":
        return { text: "v", holds: (m) => numeric(m) === 1 };
      case "point":
        return {
          text: `v.x > ${limit}`,
          holds: (m) => m.kind === "point" && m.x > limit,
        };
      case "choice":
        return {
          text: "match (v) { Ch.On(n) => n > 0, Ch.Off => false }",
          holds: (m) => m.kind === "choice" && (m.value ?? 0) > 0,
        };
      default:
        return undefined;
    }
  };

  const output: string[] = [];
  let checkCount = 0;

  /** One test of each argument: what it prints and how. */
  interface Check {
    readonly text: string;
    readonly run: (arg: Value) => void;
  }

  const matchCheck = (): Check => {
    const id = ++checkCount;
    const kinds = KINDS.filter(
      (kind) => (ARM_KINDS.includes(kind) || ALIASES[kind]) && chance(0.4),
    );
    /** How an arm names the kind: by an alias when it has no plain name. */
    const armType = (kind: Kind) =>
      ARM_KINDS.includes(kind) && !(ALIASES[kind] && chance(0.3))
        ? spell(kind)
        : ALIASES[kind]!;
    const arms: { text: string; kind: Kind; when?: (m: Model) => boolean }[] =
      [];
    for (const kind of kinds) {
      const shown = show(kind, "v");
      const body = (tag: string) =>
        `printf("${id}${tag}:${shown.format}\\n"${shown.args.map((a) => `, ${a}`).join("")})`;
      const condition = chance(0.35) ? guard(kind) : undefined;
      if (condition) {
        arms.push({
          text: `${armType(kind)}(v) if ${condition.text} => ${body("g")}`,
          kind,
          when: condition.holds,
        });
        if (chance(0.5)) continue;
      }
      arms.push({ text: `${armType(kind)}(v) => ${body("m")}`, kind });
    }
    arms.sort(() => rng() - 0.5);
    // An unguarded arm hides any later arm of its type.
    const kept = arms.filter(
      (arm, index) =>
        !arms
          .slice(0, index)
          .some((before) => before.kind === arm.kind && !before.when),
    );
    return {
      text: `match (a) {\n${kept.map(({ text }) => `    ${text},\n`).join("")}    _ => printf("${id}_\\n"),\n};`,
      run: (arg) => {
        for (const arm of kept) {
          if (arm.kind !== arg.kind) continue;
          if (arm.when && !arm.when(arg.model)) continue;
          output.push(`${id}${arm.when ? "g" : "m"}:${render(arg.model)}`);
          return;
        }
        output.push(`${id}_`);
      },
    };
  };

  const isCheck = (): Check => {
    const id = ++checkCount;
    const kinds = KINDS.filter(() => chance(0.35));
    const tests = kinds.map((kind) => {
      const type = spell(kind);
      const test = chance(0.3) ? `match<${type}>(a)` : `a is ${type}`;
      if (kind === "array" || chance(0.2))
        return `if (${test}) {\n    printf("${id}:${kind}\\n");\n}`;
      const shown = show(kind, "x");
      const read =
        kind === "lambda" || chance(0.3) ? `cast<${type}>(a)` : `a as ${type}`;
      return `if (${test}) {\n    local x: ${type} = ${read};\n    printf("${id}:${kind}=${shown.format}\\n"${shown.args.map((a) => `, ${a}`).join("")});\n}`;
    });
    return {
      text: tests.join(chance(0.5) ? "\n" : " else "),
      run: (arg) => {
        if (!kinds.includes(arg.kind)) return;
        const index = kinds.indexOf(arg.kind);
        const plain = !tests[index]!.includes("local x");
        output.push(
          plain
            ? `${id}:${arg.kind}`
            : `${id}:${arg.kind}=${render(arg.model)}`,
        );
      },
    };
  };

  const declarations: string[] = [
    "struct Pt {\n    x: int,\n    y: int,\n}",
    "type Num = int;",
    "type Real = f64;",
    "type IntRef = *int;",
    "type IntBox = Box<int>;",
    "type Duo = (int, long);",
    "type Fn = Lambda<int>(int);",
    "type Trio = int[3];",
    "struct Box<T> {\n    v: T,\n}",
    "enum Ch {\n    On(int),\n    Off,\n}",
    ...GLOBALS.map((n, index) => `global g${index}: int = ${n};`),
  ];

  const inspectors: { name: string; checks: Check[] }[] = [];
  for (let index = 0; index < int(2, 4); index++) {
    const checks = Array.from({ length: int(1, 3) }, () =>
      chance(0.5) ? matchCheck() : isCheck(),
    ).filter(({ text }) => text.length > 0);
    if (checks.length === 0) checks.push(matchCheck());
    const name = `inspect${index}`;
    inspectors.push({ name, checks });
    declarations.push(
      `frame ${name}(args: ...Any, count: int) {\n    loop (local i: int = 0; i < count; i = i + 1) {\n        local a: Any = args[i];\n${checks
        .map(({ text }) => `        ${text.replaceAll("\n", "\n        ")}\n`)
        .join("")}    }\n}`,
    );
  }

  const calls: string[] = [];
  for (let round = 0; round < int(3, 7); round++) {
    const inspector = pick(inspectors);
    const args = Array.from({ length: int(1, 6) }, () => value(pick(KINDS)));
    for (const arg of args)
      if (arg.kind === "double" || arg.kind === "f32")
        fractional.add(arg.model);
    if (chance(0.25)) {
      // Boxed first into locals of type Any, then passed along.
      const names = args.map((_, index) => `any${round}_${index}`);
      for (const [index, arg] of args.entries())
        calls.push(`local ${names[index]}: Any = cast<Any>(${arg.text});`);
      calls.push(
        `${inspector.name}(${names.map((name) => `${name}`).join(", ")});`,
      );
    } else {
      calls.push(
        `${inspector.name}(${args.map(({ text }) => text).join(", ")});`,
      );
    }
    calls.push(`printf("--\\n");`);
    for (const arg of args)
      for (const check of inspector.checks) check.run(arg);
    output.push("--");
  }
  calls.push(`printf("%d %d\\n", add0(0) + add1(0), numbers[2]);`);
  output.push(`${LAMBDAS[0]! + LAMBDAS[1]!} ${ARRAY[2]}`);

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    "extern printf(fmt: string, ...);",
    'import [Any] from "std/type.bpl";',
  ];
  const texts = [
    ...declarations,
    `frame main() ret int {\n${LAMBDAS.map((by, index) => `    local add${index}: Lambda<int>(int) = |v: int| ret int { return v + ${by}; };\n`).join("")}    local numbers: int[3] = [${ARRAY.join(", ")}];\n${calls.map((line) => `    ${line}\n`).join("")}    return 0;\n}`,
  ];
  const expectations = output.map((line) => `${EXPECT_MARKER}${line}`);
  return {
    source: options.modules
      ? splitIntoModules(texts, expectations.join("\n"), rng, header)
      : `${[...header, ...texts, ...expectations].join("\n")}\n`,
    expectedStdout: output.map((line) => `${line}\n`).join(""),
  };
}
