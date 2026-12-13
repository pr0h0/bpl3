/**
 * Random programs around interpolated strings, with an exact output oracle.
 *
 * Interpolations (R-LEX-11) mix text with escapes (`\t`, `\\`, `\"`, `\$`,
 * `` \` `` and `\${`) and printf-like sequences that must stay literal, and
 * holes of every primitive kind: integers of all widths at their extremes,
 * characters, `bool`, `double` (including `-0.0` and infinities), strings,
 * owned `String` variables (borrowed, so they stay usable), structs whose
 * `toString` returns an owning `String` or a borrowed `string`, calls
 * returning `String`, arithmetic, comparisons, ternaries and nested
 * interpolations. Results are printed, reused in later interpolations and
 * destroyed directly or by `defer`, also inside loops and helper functions,
 * so a wrong conversion, lost escape or ownership mistake changes the output
 * or crashes.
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
  | "ulong"
  | "uint"
  | "short"
  | "ushort"
  | "char"
  | "bool"
  | "double"
  | "str";

const KINDS: readonly Kind[] = [
  "int",
  "long",
  "ulong",
  "uint",
  "short",
  "ushort",
  "char",
  "bool",
  "double",
  "str",
];

const TYPES: Record<Kind, string> = {
  int: "int",
  long: "long",
  ulong: "ulong",
  uint: "uint",
  short: "short",
  ushort: "ushort",
  char: "char",
  bool: "bool",
  double: "double",
  str: "string",
};

const RANGES: Partial<Record<Kind, readonly [bigint, bigint]>> = {
  int: [-(1n << 31n), (1n << 31n) - 1n],
  long: [-(1n << 63n), (1n << 63n) - 1n],
  ulong: [0n, (1n << 64n) - 1n],
  uint: [0n, (1n << 32n) - 1n],
  short: [-(1n << 15n), (1n << 15n) - 1n],
  ushort: [0n, (1n << 16n) - 1n],
};

/** `%f` as the runtime prints it, for values with at most six decimals. */
function showDouble(x: number): string {
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  if (Object.is(x, -0)) return "-0.000000";
  return x.toFixed(6);
}

/** Text pieces: source spelling and what they show. */
const TEXT_PIECES: readonly (readonly [string, string])[] = [
  ["a", "a"],
  ["Bc", "Bc"],
  [" ", " "],
  ["=", "="],
  [":", ":"],
  [",", ","],
  ["{", "{"],
  ["}", "}"],
  ["%d", "%d"],
  ["%s", "%s"],
  ["%%", "%%"],
  ["\\t", "\t"],
  ["\\\\", "\\"],
  ['\\"', '"'],
  ["\\$", "$"],
  ["\\`", "`"],
  ["\\${", "${"],
  ["'", "'"],
];

interface Hole {
  readonly text: string;
  readonly shown: string;
}

export function generateInterpolationProgram(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean } = {},
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;

  const declarations: string[] = [
    "struct Pt {\n    x: int,\n    y: int,\n    frame toString(this: *Pt) ret String {\n        return `(${this.x}, ${this.y})`;\n    }\n}",
    'struct Tag {\n    n: int,\n    frame toString(this: *Tag) ret string {\n        return this.n > 0 ? "pos" : "non-pos";\n    }\n}',
    "frame label(n: long, s: string) ret String {\n    return `<${s}#${n}>`;\n}",
  ];
  const statements: string[] = [];
  const output: string[] = [];
  let counter = 0;

  interface Variable {
    readonly name: string;
    readonly kind: Kind;
    readonly shown: string;
    readonly value: bigint | number | boolean | string;
  }
  const variables: Variable[] = [];
  /** Live `String` variables and what they hold. */
  const strings: { name: string; shown: string }[] = [];
  const points: { name: string; x: bigint; y: bigint }[] = [];
  const tags: { name: string; n: bigint }[] = [];

  /** An edge of the kind's range or a small value inside it. */
  const intValue = (kind: Kind): bigint => {
    const [min, max] = RANGES[kind]!;
    if (chance(0.4)) return pick([min, max, 0n, min + 1n, max - 1n]);
    const small = BigInt(int(-5000, 5000));
    return small < min ? -small : small;
  };

  const intText = (kind: Kind, v: bigint): string => {
    if (kind === "long" && v === RANGES.long![0]) {
      return "(-9223372036854775807 - 1)";
    }
    if (kind === "ulong" && v > RANGES.long![1]) {
      return `cast<ulong>(${v - (1n << 64n)})`;
    }
    if (kind === "int" || kind === "long") {
      return v < 0n ? `(${v})` : `${v}`;
    }
    return `cast<${TYPES[kind]}>(${v})`;
  };

  const makeValue = (kind: Kind): Hole & { value: Variable["value"] } => {
    switch (kind) {
      case "char": {
        const code = int(33, 126);
        const ch = String.fromCharCode(code);
        const escaped = ch === "'" ? "\\'" : ch === "\\" ? "\\\\" : ch;
        return { text: `'${escaped}'`, shown: ch, value: ch };
      }
      case "bool": {
        const b = chance(0.5);
        return { text: `${b}`, shown: `${b}`, value: b };
      }
      case "double": {
        const x = chance(0.15)
          ? pick([-0, Infinity, -Infinity])
          : int(-64000, 64000) / 64;
        const text = Object.is(x, -0)
          ? "(-0.0)"
          : x === Infinity
            ? "(1.0 / 0.0)"
            : x === -Infinity
              ? "(-1.0 / 0.0)"
              : Number.isInteger(x)
                ? `${x}.0`
                : `${x}`;
        return {
          text: x < 0 && !text.startsWith("(") ? `(${text})` : text,
          shown: showDouble(x),
          value: x,
        };
      }
      case "str": {
        const s = pick(["", "plain", "two words", "%d", "tab\\there", 'q\\"t']);
        // `s` is source spelling; what it shows replaces the escapes.
        const shown = s.replace(/\\t/g, "\t").replace(/\\"/g, '"');
        return { text: `"${s}"`, shown, value: shown };
      }
      default: {
        const v = intValue(kind);
        return { text: intText(kind, v), shown: `${v}`, value: v };
      }
    }
  };

  const declareVariable = (kind: Kind) => {
    const value = makeValue(kind);
    const name = `v${counter++}`;
    statements.push(`local ${name}: ${TYPES[kind]} = ${value.text};`);
    variables.push({ name, kind, shown: value.shown, value: value.value });
  };
  for (const kind of KINDS) if (chance(0.7)) declareVariable(kind);

  /** One interpolation hole. */
  const hole = (depth: number): Hole => {
    const roll = int(0, 19);
    if (roll <= 5 && variables.length > 0) {
      const variable = pick(variables);
      return { text: variable.name, shown: variable.shown };
    }
    if (roll <= 8) {
      const value = makeValue(pick(KINDS));
      return { text: value.text, shown: value.shown };
    }
    if (roll === 9) {
      const a = int(-1000, 1000);
      const b = int(-1000, 1000);
      return {
        text: `${a} * ${b < 0 ? `(${b})` : b} + 7`,
        shown: `${a * b + 7}`,
      };
    }
    if (roll === 10) {
      const a = int(-9, 9);
      const b = int(-9, 9);
      return { text: `${a} < ${b}`, shown: `${a < b}` };
    }
    if (roll === 11) {
      const a = int(-9, 9);
      return {
        text: `${a} > 0 ? "yes" : "no"`,
        shown: a > 0 ? "yes" : "no",
      };
    }
    if (roll === 12 && strings.length > 0) {
      // A live `String` is borrowed and stays usable.
      const s = pick(strings);
      return { text: s.name, shown: s.shown };
    }
    if (roll === 13 && points.length > 0) {
      const p = pick(points);
      return chance(0.5)
        ? { text: p.name, shown: `(${p.x}, ${p.y})` }
        : { text: `${p.name}.toString()`, shown: `(${p.x}, ${p.y})` };
    }
    if (roll === 14 && tags.length > 0) {
      const t = pick(tags);
      return { text: t.name, shown: t.n > 0n ? "pos" : "non-pos" };
    }
    if (roll === 15) {
      const n = BigInt(int(-99, 99));
      const s = pick(["k", "", "%s"]);
      return {
        text: `label(${n < 0n ? `(${n})` : n}, "${s}")`,
        shown: `<${s}#${n}>`,
      };
    }
    if (roll === 16 && depth > 0) {
      const inner = interpolation(depth - 1);
      return { text: inner.text, shown: inner.shown };
    }
    if (roll === 17) {
      const x = BigInt(int(-50, 50));
      const y = BigInt(int(-50, 50));
      return {
        text: `Pt { x: ${x}, y: ${y} }.toString()`,
        shown: `(${x}, ${y})`,
      };
    }
    const value = makeValue(pick(KINDS));
    return { text: value.text, shown: value.shown };
  };

  function interpolation(depth: number): Hole {
    let text = "`";
    let shown = "";
    const holes = int(0, 4);
    const piece = () => {
      for (let i = 0, n = int(0, 3); i < n; i++) {
        const [source, display] = pick(TEXT_PIECES);
        text += source;
        shown += display;
      }
    };
    piece();
    for (let i = 0; i < holes; i++) {
      const h = hole(depth);
      text += `\${${h.text}}`;
      shown += h.shown;
      piece();
    }
    return { text: `${text}\``, shown };
  }

  const steps = int(6, 16);
  for (let step = 0; step < steps; step++) {
    const roll = int(0, 9);
    if (roll <= 3) {
      // A String from an interpolation: printed, kept or destroyed.
      const value = interpolation(2);
      const name = `s${counter++}`;
      statements.push(`local ${name}: String = ${value.text};`);
      statements.push(`printf("%s|\\n", ${name}.data);`);
      output.push(`${value.shown}|`);
      if (chance(0.5)) {
        strings.push({ name, shown: value.shown });
        statements.push(`defer ${name}.destroy();`);
      } else {
        statements.push(`${name}.destroy();`);
      }
    } else if (roll === 4) {
      const name = `s${counter++}`;
      const value = makeValue("str");
      statements.push(`local ${name}: String = String.new(${value.text});`);
      statements.push(`defer ${name}.destroy();`);
      strings.push({ name, shown: value.shown });
    } else if (roll === 5) {
      const name = `p${counter++}`;
      const x = BigInt(int(-50, 50));
      const y = BigInt(int(-50, 50));
      statements.push(`local ${name}: Pt = Pt { x: ${x}, y: ${y} };`);
      points.push({ name, x, y });
    } else if (roll === 6) {
      const name = `g${counter++}`;
      const n = BigInt(int(-5, 5));
      statements.push(`local ${name}: Tag = Tag { n: ${n} };`);
      tags.push({ name, n });
    } else if (roll === 7) {
      // Interpolations made and destroyed in a loop.
      const count = int(1, 4);
      const index = `i${counter++}`;
      const before = pick(TEXT_PIECES.slice(0, 8));
      const after = pick(TEXT_PIECES.slice(0, 8));
      const name = `s${counter++}`;
      statements.push(
        `loop (local ${index}: int = 0; ${index} < ${count}; ${index} += 1) { local ${name}: String = \`${before[0]}\${${index} * 3}${after[0]}\`; printf("%s|\\n", ${name}.data); ${name}.destroy(); }`,
      );
      for (let i = 0; i < count; i++) {
        output.push(`${before[1]}${i * 3}${after[1]}|`);
      }
    } else if (roll === 8) {
      // An interpolation returned from a helper function.
      const fn = `make${counter++}`;
      const kind = pick(KINDS);
      const argument = makeValue(kind);
      const prefix = pick(TEXT_PIECES);
      declarations.push(
        `frame ${fn}(x: ${TYPES[kind]}) ret String {\n    return \`${prefix[0]}\${x}\${x}\`;\n}`,
      );
      const name = `s${counter++}`;
      statements.push(`local ${name}: String = ${fn}(${argument.text});`);
      statements.push(`printf("%s|\\n", ${name}.data);`);
      statements.push(`${name}.destroy();`);
      output.push(`${prefix[1]}${argument.shown}${argument.shown}|`);
    } else if (variables.length > 0) {
      // A variable alone in an interpolation.
      const variable = pick(variables);
      const name = `s${counter++}`;
      statements.push(`local ${name}: String = \`\${${variable.name}}\`;`);
      statements.push(`printf("%s|\\n", ${name}.data);`);
      statements.push(`${name}.destroy();`);
      output.push(`${variable.shown}|`);
    }
  }

  // Every variable is used: show each once more.
  for (const variable of variables) {
    const name = `s${counter++}`;
    statements.push(
      `local ${name}: String = \`${variable.name}=\${${variable.name}}\`;`,
    );
    statements.push(`printf("%s|\\n", ${name}.data);`);
    statements.push(`${name}.destroy();`);
    output.push(`${variable.name}=${variable.shown}|`);
  }
  for (const p of points) {
    statements.push(`printf("%d|\\n", ${p.name}.x + ${p.name}.y);`);
    output.push(`${p.x + p.y}|`);
  }
  for (const t of tags) {
    statements.push(`printf("%d|\\n", ${t.name}.n);`);
    output.push(`${t.n}|`);
  }

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    'import [String] from "std/string.bpl";',
    "extern printf(fmt: string, ...);",
  ];
  const texts = [
    ...declarations,
    `frame main() ret int {\n${statements.map((line) => `    ${line}\n`).join("")}    return 0;\n}`,
  ];
  const expectations = output.map((line) => `${EXPECT_MARKER}${line}`);
  return {
    source: options.modules
      ? splitIntoModules(texts, expectations.join("\n"), rng, header)
      : `${[...header, ...texts, ...expectations].join("\n")}\n`,
    expectedStdout: output.map((line) => `${line}\n`).join(""),
  };
}
