/**
 * Random programs around native variadic parameters (`xs: ...T, count: int`),
 * with an exact output oracle.
 *
 * Arguments of every element kind (integers of three widths, `double`,
 * `bool`, a struct, a generic struct, pointers and strings) are passed in
 * calls with none to several arguments, as literals, variables, fields and
 * call results, after fixed leading parameters. Functions fold their
 * arguments into a hash, forward single arguments to other variadic
 * functions, and generic variadics (`lastOf<T>`, `countOf<T>`) are
 * instantiated with each kind. A misplaced, truncated or miscounted
 * argument changes the output.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

type Kind =
  "int" | "long" | "short" | "double" | "bool" | "pt" | "box" | "ptr" | "str";

const KINDS: readonly Kind[] = [
  "int",
  "long",
  "short",
  "double",
  "bool",
  "pt",
  "box",
  "ptr",
  "str",
];

const TYPES: Record<Kind, string> = {
  int: "int",
  long: "long",
  short: "short",
  double: "double",
  bool: "bool",
  pt: "Pt",
  box: "Box<long>",
  ptr: "*int",
  str: "string",
};

/** How a folding function turns one argument `x` into a `long`. */
const AS_LONG: Record<Kind, (x: string) => string> = {
  int: (x) => `cast<long>(${x})`,
  long: (x) => x,
  short: (x) => `cast<long>(${x})`,
  double: (x) => `cast<long>(${x} * 2.0)`,
  bool: (x) => `(${x} ? 3 : 5)`,
  pt: (x) => `cast<long>(${x}.x) * 7 + ${x}.y`,
  box: (x) => `${x}.v`,
  ptr: (x) => `cast<long>(*${x})`,
  str: (x) => `cast<long>(${x}[0])`,
};

/** The model of an argument: what `AS_LONG` makes of it. */
interface Arg {
  readonly text: string;
  readonly folded: bigint;
  /** How `lastOf` prints it: format and value. */
  readonly shown: string;
}

const wrap = (value: bigint) => BigInt.asIntN(64, value);
const STRINGS = ["apple", "Bee", "cat", "Dot", "zebra", "@home", "~x"];

export function generateVariadicProgram(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean } = {},
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;

  const output: string[] = [];
  const statements: string[] = [];
  /** Variables of each kind declared in main, with their models. */
  const variables = new Map<Kind, Arg[]>();
  const cells = Array.from({ length: 4 }, () => BigInt(int(-50, 50)));
  let counter = 0;

  const literal = (kind: Kind): Arg => {
    switch (kind) {
      case "int": {
        const n = BigInt(int(-1000, 1000));
        return { text: `${n}`, folded: n, shown: `${n}` };
      }
      case "long": {
        const n = chance(0.3)
          ? BigInt(int(-9, 9)) * 10000000000n + BigInt(int(0, 99))
          : BigInt(int(-1000, 1000));
        return { text: `cast<long>(${n})`, folded: n, shown: `${n}` };
      }
      case "short": {
        const n = BigInt(int(-300, 300));
        return { text: `cast<short>(${n})`, folded: n, shown: `${n}` };
      }
      case "double": {
        // Halves are exact, so twice the value is an exact integer.
        const halves = int(-400, 400);
        const text = `${Math.trunc(halves / 2)}.${Math.abs(halves % 2) === 1 ? 5 : 0}`;
        const value = halves / 2;
        return {
          text: halves < 0 && Math.trunc(halves / 2) === 0 ? `-${text}` : text,
          folded: BigInt(halves),
          shown: value.toFixed(1),
        };
      }
      case "bool": {
        const b = chance(0.5);
        return { text: `${b}`, folded: b ? 3n : 5n, shown: b ? "1" : "0" };
      }
      case "pt": {
        const x = BigInt(int(-99, 99));
        const y = BigInt(int(-999, 999));
        return {
          text: `Pt { x: ${x}, y: ${y} }`,
          folded: wrap(x * 7n + y),
          shown: `${x},${y}`,
        };
      }
      case "box": {
        const v = BigInt(int(-5000, 5000));
        return {
          text: `Box<long> { v: ${v} }`,
          folded: v,
          shown: `${v}`,
        };
      }
      case "ptr": {
        const index = int(0, cells.length - 1);
        return {
          text: `&cells[${index}]`,
          folded: cells[index]!,
          shown: `${cells[index]!}`,
        };
      }
      case "str": {
        const s = pick(STRINGS);
        return {
          text: `"${s}"`,
          folded: BigInt(s.charCodeAt(0)),
          shown: s,
        };
      }
    }
  };

  const argument = (kind: Kind): Arg => {
    const declared = variables.get(kind) ?? [];
    if (declared.length > 0 && chance(0.4)) return pick(declared);
    if (kind === "int" && chance(0.15)) {
      // A call result as an argument.
      const inner = literal("int");
      return {
        text: `countOf<int>(${inner.text}, ${inner.text})`,
        folded: 2n,
        shown: "2",
      };
    }
    if (kind === "long" && chance(0.15)) {
      const pt = literal("pt");
      return {
        text: `${pt.text}.y`,
        folded: BigInt(pt.text.replace(/.*y: (-?\d+).*/, "$1")),
        shown: pt.text.replace(/.*y: (-?\d+).*/, "$1"),
      };
    }
    return literal(kind);
  };

  const fold = (seed: bigint, args: readonly Arg[]) => {
    let hash = seed;
    for (const arg of args) hash = wrap(hash * 31n + arg.folded);
    return wrap(hash + BigInt(args.length));
  };

  const declarations: string[] = [
    "struct Pt {\n    x: int,\n    y: long,\n}",
    "struct Box<T> {\n    v: T,\n}",
    `frame countOf<T>(_xs: ...T, count: int) ret int {\n    return count;\n}`,
    `frame lastOf<T>(fallback: T, xs: ...T, count: int) ret T {\n    if (count == 0) {\n        return fallback;\n    }\n    return xs[count - 1];\n}`,
  ];
  for (const kind of KINDS) {
    declarations.push(
      `frame fold_${kind}(seed: long, xs: ...${TYPES[kind]}, count: int) ret long {\n    local hash: long = seed;\n    loop (local i: int = 0; i < count; i = i + 1) {\n        hash = hash * 31 + ${AS_LONG[kind]("xs[i]")};\n    }\n    return hash + cast<long>(count);\n}`,
      // Forwards its first and last arguments to the folding function.
      `frame fwd_${kind}(xs: ...${TYPES[kind]}, count: int) ret long {\n    if (count == 0) {\n        return fold_${kind}(1);\n    }\n    return fold_${kind}(2, xs[0], xs[count - 1]) + cast<long>(count);\n}`,
    );
  }

  /** How `lastOf` results print. */
  const show = (kind: Kind, text: string): { format: string; args: string } => {
    switch (kind) {
      case "long":
        return { format: "%ld", args: text };
      case "short":
      case "bool":
        return { format: "%d", args: `cast<int>(${text})` };
      case "double":
        return { format: "%.1f", args: text };
      case "pt":
        return {
          format: "%d,%ld",
          args: `${text}.x, ${text}.y`,
        };
      case "box":
        return { format: "%ld", args: `${text}.v` };
      case "ptr":
        return { format: "%d", args: `*${text}` };
      case "str":
        return { format: "%s", args: text };
      default:
        return { format: "%d", args: text };
    }
  };

  for (let step = int(6, 14); step > 0; step--) {
    const kind = pick(KINDS);
    const roll = int(0, 9);
    if (roll <= 1) {
      // A variable of the kind, used as an argument later.
      const value = literal(kind);
      const name = `v${counter++}`;
      statements.push(`local ${name}: ${TYPES[kind]} = ${value.text};`);
      const shown = show(kind, name);
      statements.push(`printf("${shown.format}\\n", ${shown.args});`);
      output.push(value.shown);
      const list = variables.get(kind) ?? [];
      list.push({ ...value, text: name });
      variables.set(kind, list);
      continue;
    }
    const args = Array.from({ length: int(0, 6) }, () => argument(kind));
    const texts = args.map((arg) => arg.text);
    if (roll <= 5) {
      const seed = BigInt(int(-9, 9));
      statements.push(
        `printf("%ld\\n", fold_${kind}(${[`${seed}`, ...texts].join(", ")}));`,
      );
      output.push(`${fold(seed, args)}`);
    } else if (roll <= 7) {
      statements.push(`printf("%ld\\n", fwd_${kind}(${texts.join(", ")}));`);
      output.push(
        args.length === 0
          ? `${fold(1n, [])}`
          : `${wrap(fold(2n, [args[0]!, args[args.length - 1]!]) + BigInt(args.length))}`,
      );
    } else if (roll === 8) {
      statements.push(
        `printf("%d\\n", countOf<${TYPES[kind]}>(${texts.join(", ")}));`,
      );
      output.push(`${args.length}`);
    } else {
      const fallback = literal(kind);
      const shown = show(
        kind,
        `lastOf<${TYPES[kind]}>(${[fallback.text, ...texts].join(", ")})`,
      );
      // A struct result is read once per field; each read calls again.
      statements.push(`printf("${shown.format}\\n", ${shown.args});`);
      output.push((args[args.length - 1] ?? fallback).shown);
    }
  }

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    "extern printf(fmt: string, ...);",
  ];
  const texts = [
    ...declarations,
    `frame main() ret int {\n    local cells: int[${cells.length}] = [${cells.join(", ")}];\n${statements.map((line) => `    ${line}\n`).join("")}    printf("%d\\n", cells[0]);\n    return 0;\n}`,
  ];
  output.push(`${cells[0]!}`);
  const expectations = output.map((line) => `${EXPECT_MARKER}${line}`);
  return {
    source: options.modules
      ? splitIntoModules(texts, expectations.join("\n"), rng, header)
      : `${[...header, ...texts, ...expectations].join("\n")}\n`,
    expectedStdout: output.map((line) => `${line}\n`).join(""),
  };
}
