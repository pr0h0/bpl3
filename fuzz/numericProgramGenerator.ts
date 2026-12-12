/**
 * Random programs over BPL's integer and floating-point semantics, with an
 * exact output oracle.
 *
 * Expressions mix all eight integer types (under every alias), `double` and
 * `f32`: wrapping `+ - *` (R-TYPE-13), truncating `/` and dividend-signed
 * `%` (R-EXPR-1), bitwise operators, constant and runtime-masked shifts,
 * arithmetic or logical by signedness (R-TYPE-15), a right operand of any
 * other integer type converted to the left operand's type (R-CONV-2),
 * explicit casts that truncate or extend (R-CONV-10), float-to-integer casts
 * that truncate and saturate with NaN as 0, integer-to-float rounding,
 * ternaries and comparisons including NaN and infinities. Statements add
 * implicit conversions in initialization, arguments, returns and chained
 * assignments (R-CONV-1, R-EXPR-5), compound assignments, `++`/`--` in both
 * forms (R-EXPR-6), `switch` on every integer type with labels anywhere
 * in its range, bodies that fall through, break or continue an enclosing
 * loop (R-CTRL-8) whose body may `defer` code to each iteration's end, and lvalues that are locals, struct fields, array
 * elements, pointer targets and globals, read beside `local const` and
 * `global const` values, and updated in pairs through `@[noalias]`
 * pointer parameters (R-FN-13). Helpers carry random valid attribute lists
 * (R-FN-12), and `if` statements on target constants (R-DECL-11) put a call
 * to a function that exists nowhere in the branch no target compiles. Global initializers are constant expressions
 * (literals, `-`, `~`, integer arithmetic, shifts
 * and casts) that the compiler folds, which must agree with run time
 * (R-DECL-2). The model computes every value with
 * BigInt (or IEEE doubles, rounded to `f32` where needed); floats are printed
 * by their bit patterns, so a wrong rounding, sign of zero or saturation
 * changes the output.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

interface IntType {
  readonly bits: 8 | 16 | 32 | 64;
  readonly signed: boolean;
  readonly names: readonly string[];
}

const INTS: readonly IntType[] = [
  { bits: 8, signed: true, names: ["i8", "char"] },
  { bits: 8, signed: false, names: ["u8", "uchar"] },
  { bits: 16, signed: true, names: ["i16", "short"] },
  { bits: 16, signed: false, names: ["u16", "ushort"] },
  { bits: 32, signed: true, names: ["i32", "int"] },
  { bits: 32, signed: false, names: ["u32", "uint"] },
  { bits: 64, signed: true, names: ["i64", "long"] },
  { bits: 64, signed: false, names: ["u64", "ulong"] },
];

type FloatType = "f64" | "f32";
const FLOAT_NAMES: Record<FloatType, readonly string[]> = {
  f64: ["double", "float", "f64"],
  f32: ["f32"],
};

const norm = (t: IntType, v: bigint) =>
  t.signed ? BigInt.asIntN(t.bits, v) : BigInt.asUintN(t.bits, v);
const minOf = (t: IntType) => (t.signed ? -(1n << BigInt(t.bits - 1)) : 0n);
const maxOf = (t: IntType) =>
  t.signed ? (1n << BigInt(t.bits - 1)) - 1n : (1n << BigInt(t.bits)) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const I32_MIN = -(1n << 31n);
const I32_MAX = (1n << 31n) - 1n;

/** Float-to-integer cast: truncate toward zero, saturate, NaN is 0. */
function saturate(t: IntType, x: number): bigint {
  if (Number.isNaN(x)) return 0n;
  if (x === Infinity) return maxOf(t);
  if (x === -Infinity) return minOf(t);
  const whole = BigInt(Math.trunc(x));
  if (whole < minOf(t)) return minOf(t);
  if (whole > maxOf(t)) return maxOf(t);
  return whole;
}

/** An integer rounded to the nearest `f32`, ties to even. */
function toF32(v: bigint): number {
  const negative = v < 0n;
  let magnitude = negative ? -v : v;
  const length = magnitude.toString(2).length;
  if (length > 24) {
    const shift = BigInt(length - 24);
    let q = magnitude >> shift;
    const rest = magnitude - (q << shift);
    const half = 1n << (shift - 1n);
    if (rest > half || (rest === half && (q & 1n) === 1n)) q += 1n;
    magnitude = q << shift;
  }
  const result = Number(magnitude);
  return negative ? -result : result;
}

const f64View = new DataView(new ArrayBuffer(8));
const bits64 = (x: number) => {
  f64View.setFloat64(0, x);
  return f64View.getBigInt64(0);
};
const bits32 = (x: number) => {
  f64View.setFloat32(0, x);
  return f64View.getInt32(0);
};

/** An integer literal of type `long` (or `int`) holding `v`'s bits. */
function longLiteral(v: bigint): string {
  const value = BigInt.asIntN(64, v);
  return value === I64_MIN ? "(-9223372036854775807 - 1)" : `${value}`;
}

/** A floating literal for an exactly representable value. */
function floatLiteral(x: number): string {
  if (Number.isInteger(x)) return `${BigInt(x)}.0`;
  return `${x}`;
}

interface IntExpr {
  readonly text: string;
  readonly v: bigint;
}
interface FloatExpr {
  readonly text: string;
  readonly v: number;
}

/** A storage location; lvalues aliasing one location share the cell. */
interface Cell {
  v: bigint | number;
}
interface IntLvalue {
  readonly text: string;
  readonly t: IntType;
  readonly cell: Cell;
}
interface FloatLvalue {
  readonly text: string;
  readonly f: FloatType;
  readonly cell: Cell;
}

export function generateNumericProgram(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean } = {},
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  const name = (t: IntType) => pick(t.names);
  const fname = (f: FloatType) => pick(FLOAT_NAMES[f]);

  const declarations: string[] = [];
  const statements: string[] = [];
  const output: string[] = [];
  const intLvalues: IntLvalue[] = [];
  /** `local const` and `global const` values: read, never assigned. */
  const intConsts: IntLvalue[] = [];
  const floatLvalues: FloatLvalue[] = [];
  let counter = 0;

  /** An interesting value of `t`: an edge or a random one. */
  const valueOf = (t: IntType): bigint => {
    const roll = int(0, 9);
    if (roll <= 4) {
      return norm(
        t,
        pick([
          0n,
          1n,
          -1n,
          2n,
          minOf(t),
          maxOf(t),
          minOf(t) + 1n,
          maxOf(t) - 1n,
          0x7fn,
          0x80n,
          0xffn,
          0x100n,
          0x7fffn,
          0x8000n,
          0xffffn,
          0x7fffffffn,
          0x80000000n,
          0xffffffffn,
        ]),
      );
    }
    if (roll <= 7) return norm(t, BigInt(int(-300, 300)));
    let wide = 0n;
    for (let i = 0; i < 4; i++) wide = (wide << 16n) | BigInt(int(0, 0xffff));
    return norm(t, wide);
  };

  const floatValue = (): number => {
    const roll = int(0, 9);
    if (roll <= 5) return int(-800, 800) / 8;
    if (roll === 6) return pick([0, -0, 0.5, -0.5, 1, -1]);
    // Large values exercise saturation and f32 rounding.
    return (
      (chance(0.5) ? 1 : -1) *
      pick([
        2147483648,
        4294967296,
        9223372036854775808,
        18446744073709551616,
        16777217,
        3000000000,
        1099511627776,
        1.5 * 2 ** 70,
      ])
    );
  };

  const castLiteral = (t: IntType, v: bigint): IntExpr => ({
    text: `cast<${name(t)}>(${longLiteral(v)})`,
    v,
  });

  /**
   * While set, expressions are global initializers: literals, unary `-` and
   * `~`, integer arithmetic and numeric casts, folded at compile time.
   */
  let constantOnly = false;

  const floatLeaf = (f: FloatType): FloatExpr => {
    const lvalues = constantOnly ? [] : floatLvalues.filter((lv) => lv.f === f);
    if (lvalues.length > 0 && chance(0.6)) {
      const lv = pick(lvalues);
      return { text: lv.text, v: lv.cell.v as number };
    }
    const x = f === "f32" ? Math.fround(floatValue()) : floatValue();
    // A negative literal is a negation, so it is grouped.
    const literal = Object.is(x, -0) ? "(-0.0)" : floatLiteral(x);
    const grouped = literal.startsWith("-") ? `(${literal})` : literal;
    return {
      text: f === "f32" ? `cast<f32>(${grouped})` : grouped,
      v: x,
    };
  };

  const intLeaf = (t: IntType): IntExpr => {
    // A global initializer reads no other global (R-DECL-2).
    const lvalues = constantOnly
      ? []
      : [...intLvalues, ...intConsts].filter((lv) => lv.t === t);
    if (lvalues.length > 0 && chance(0.7)) {
      const lv = pick(lvalues);
      return { text: lv.text, v: lv.cell.v as bigint };
    }
    return castLiteral(t, valueOf(t));
  };

  /** A bare literal: an `int`, or a `long` beyond `int`'s range. */
  const bareLiteral = (): IntExpr => {
    const v = chance(0.8)
      ? BigInt(int(-70000, 70000))
      : chance(0.5)
        ? pick([I32_MAX + 1n, I32_MIN - 1n, 1n << 40n, -(1n << 40n), I64_MAX])
        : pick([0n, 1n, -1n, 255n, 256n, 65535n, 65536n, I32_MAX, I32_MIN]);
    const text =
      v < 0n ? `(${v})` : chance(0.2) ? `0x${v.toString(16)}` : `${v}`;
    return { text, v };
  };

  /** A right operand converted to `t`: a literal or any integer type. */
  const rightOf = (t: IntType, depth: number): IntExpr => {
    if (chance(0.3)) {
      const literal = bareLiteral();
      return { text: literal.text, v: norm(t, literal.v) };
    }
    const operand = genInt(pick(INTS), depth);
    return { text: operand.text, v: norm(t, operand.v) };
  };

  /** Helper names by conversion, and their declarations. */
  const helperNames = new Map<string, string>();
  const helpers: string[] = [];
  /** `frame name(x: from) ret to { return x; }`: two implicit conversions. */
  /** A valid, random function attribute list, or nothing (R-FN-12). */
  const attributes = (): string => {
    const list: string[] = [];
    const inlining = pick(["", "", "inline", "always_inline", "noinline"]);
    const heat = pick(["", "", "hot", "cold"]);
    const size = pick(["", "", "", "optsize", "minsize"]);
    if (inlining === "" && size === "" && chance(0.5)) list.push("optnone");
    list.push(...[inlining, heat, size].filter((a) => a !== ""));
    if (chance(0.3)) list.push("nounwind");
    if (chance(0.2)) list.push("unchecked");
    list.sort(() => (chance(0.5) ? 1 : -1));
    return list.length > 0 && chance(0.6) ? `@[${list.join(", ")}]\n` : "";
  };

  const helper = (from: IntType, to: IntType): string => {
    const key = `${INTS.indexOf(from)},${INTS.indexOf(to)}`;
    let helperName = helperNames.get(key);
    if (helperName === undefined) {
      helperName = `conv${helperNames.size}`;
      helperNames.set(key, helperName);
      helpers.push(
        `${attributes()}frame ${helperName}(x: ${name(from)}) ret ${name(to)} {\n    return x;\n}`,
      );
    }
    return helperName;
  };

  /**
   * `upd<N>(p, q)` through two `@[noalias]` pointers (R-FN-13): each
   * compound assignment converts its right side to the target's type.
   */
  const noaliasNames = new Map<string, string>();
  const noaliasHelper = (a: IntType, b: IntType): string => {
    const key = `${INTS.indexOf(a)},${INTS.indexOf(b)}`;
    let helperName = noaliasNames.get(key);
    if (helperName === undefined) {
      helperName = `upd${noaliasNames.size}`;
      noaliasNames.set(key, helperName);
      helpers.push(
        `${attributes()}frame ${helperName}(@[noalias] p: *${name(a)}, @[noalias] q: *${name(b)}) ret ${name(a)} {\n    *p += *q;\n    *q ^= *p;\n    *p -= *q;\n    return *p;\n}`,
      );
    }
    return helperName;
  };
  /** The model of `upd<N>`: new values of both targets. */
  const runNoalias = (a: IntType, b: IntType, p: bigint, q: bigint) => {
    const p1 = norm(a, p + q);
    const q1 = norm(b, q ^ p1);
    return { p: norm(a, p1 - q1), q: q1 };
  };

  /**
   * A condition over target constants (R-DECL-11) with its value on a 64-bit
   * native target and on wasm32. Only `__TARGET_WASM__` and the pointer width
   * are used, which agree on every 64-bit native operating system.
   */
  interface TargetCondition {
    readonly text: string;
    readonly native: boolean;
    readonly wasm: boolean;
  }
  const targetCondition = (depth: number): TargetCondition => {
    const roll = depth <= 0 ? int(0, 2) : int(0, 6);
    if (roll === 0) {
      return { text: "__TARGET_WASM__", native: false, wasm: true };
    }
    if (roll === 1) {
      const literal = pick([-1, 0, 16, 32, 48, 64, 128]);
      const op = pick(["==", "!=", "<", "<=", ">", ">="] as const);
      const at = (bits: number) => compare(op, BigInt(bits), BigInt(literal));
      return {
        text: `__TARGET_POINTER_BITS__ ${op} ${literal < 0 ? `(${literal})` : literal}`,
        native: at(64),
        wasm: at(32),
      };
    }
    if (roll === 2) {
      const value = chance(0.5);
      return { text: `${value}`, native: value, wasm: value };
    }
    if (roll === 3) {
      const inner = targetCondition(depth - 1);
      return {
        text: `!(${inner.text})`,
        native: !inner.native,
        wasm: !inner.wasm,
      };
    }
    const left = targetCondition(depth - 1);
    const right = targetCondition(depth - 1);
    const and = roll <= 4;
    return {
      text: `(${left.text}) ${and ? "&&" : "||"} (${right.text})`,
      native: and ? left.native && right.native : left.native || right.native,
      wasm: and ? left.wasm && right.wasm : left.wasm || right.wasm,
    };
  };
  /** Called only from branches that no supported target compiles. */
  let usesAbsent = false;

  const genCondition = (depth: number): { text: string; v: boolean } => {
    const roll = int(0, 9);
    if (roll <= 5 || depth <= 0) {
      const t = pick(INTS);
      const left = genInt(t, depth - 1);
      const right = rightOf(t, depth - 1);
      const op = pick(["==", "!=", "<", "<=", ">", ">="] as const);
      const v = compare(op, left.v, right.v);
      return { text: `(${left.text} ${op} ${right.text})`, v };
    }
    if (roll <= 7) {
      const f = pick<FloatType>(["f64", "f32"]);
      const left = genFloat(f, depth - 1);
      const right = genFloat(f, depth - 1);
      const op = pick(["==", "!=", "<", "<=", ">", ">="] as const);
      return {
        text: `(${left.text} ${op} ${right.text})`,
        v: compare(op, left.v, right.v),
      };
    }
    if (roll === 8) {
      const inner = genCondition(depth - 1);
      return { text: `(!${inner.text})`, v: !inner.v };
    }
    const a = genCondition(depth - 1);
    const b = genCondition(depth - 1);
    return chance(0.5)
      ? { text: `(${a.text} && ${b.text})`, v: a.v && b.v }
      : { text: `(${a.text} || ${b.text})`, v: a.v || b.v };
  };

  function compare(
    op: "==" | "!=" | "<" | "<=" | ">" | ">=",
    a: bigint | number,
    b: bigint | number,
  ): boolean {
    // Number comparisons follow IEEE: NaN is unordered and unequal.
    switch (op) {
      case "==":
        return a === b;
      case "!=":
        return a !== b;
      case "<":
        return a < b;
      case "<=":
        return a <= b;
      case ">":
        return a > b;
      case ">=":
        return a >= b;
    }
  }

  function genInt(t: IntType, depth: number): IntExpr {
    if (depth <= 0 || chance(0.25)) return intLeaf(t);
    const roll = int(0, 19);
    if (roll <= 5) {
      const left = genInt(t, depth - 1);
      const right = rightOf(t, depth - 1);
      const op = pick(["+", "-", "*", "&", "|", "^"] as const);
      const v =
        op === "+"
          ? left.v + right.v
          : op === "-"
            ? left.v - right.v
            : op === "*"
              ? left.v * right.v
              : op === "&"
                ? left.v & right.v
                : op === "|"
                  ? left.v | right.v
                  : left.v ^ right.v;
      return { text: `(${left.text} ${op} ${right.text})`, v: norm(t, v) };
    }
    if (roll <= 7) {
      const left = genInt(t, depth - 1);
      const right = rightOf(t, depth - 1);
      const invalid =
        right.v === 0n || (t.signed && left.v === minOf(t) && right.v === -1n);
      if (invalid) {
        return {
          text: `(${left.text} + ${right.text})`,
          v: norm(t, left.v + right.v),
        };
      }
      return chance(0.5)
        ? {
            text: `(${left.text} / ${right.text})`,
            v: norm(t, left.v / right.v),
          }
        : {
            text: `(${left.text} % ${right.text})`,
            v: norm(t, left.v % right.v),
          };
    }
    if (roll <= 9) {
      const left = genInt(t, depth - 1);
      let count: bigint;
      let text: string;
      if (chance(0.4)) {
        count = BigInt(int(0, t.bits - 1));
        text = chance(0.2) ? `0x${count.toString(16)}` : `${count}`;
      } else {
        // A runtime count is converted to the left type and masked.
        const operand = genInt(pick(INTS), depth - 1);
        count = operand.v & BigInt(t.bits - 1);
        text = operand.text;
      }
      return chance(0.5)
        ? { text: `(${left.text} << ${text})`, v: norm(t, left.v << count) }
        : { text: `(${left.text} >> ${text})`, v: norm(t, left.v >> count) };
    }
    if (roll <= 11) {
      const inner = genInt(t, depth - 1);
      return chance(0.5)
        ? { text: `(-${inner.text})`, v: norm(t, -inner.v) }
        : { text: `(~${inner.text})`, v: norm(t, ~inner.v) };
    }
    if (roll <= 13) {
      const inner = genInt(pick(INTS), depth - 1);
      return {
        text: chance(0.8)
          ? `cast<${name(t)}>(${inner.text})`
          : `(${inner.text} as ${name(t)})`,
        v: norm(t, inner.v),
      };
    }
    if (roll <= 15 || constantOnly) {
      const inner = genFloat(pick<FloatType>(["f64", "f32"]), depth - 1);
      return {
        text: `cast<${name(t)}>(${inner.text})`,
        v: saturate(t, inner.v),
      };
    }
    if (roll <= 17) {
      const condition = genCondition(depth - 1);
      const a = genInt(t, depth - 1);
      const b = genInt(t, depth - 1);
      return {
        text: `(${condition.text} ? ${a.text} : ${b.text})`,
        v: condition.v ? a.v : b.v,
      };
    }
    // Argument and return conversions through a helper.
    const from = pick(INTS);
    const argument = genInt(pick(INTS), depth - 1);
    return {
      text: `${helper(from, t)}(${argument.text})`,
      v: norm(t, norm(from, argument.v)),
    };
  }

  function genFloat(f: FloatType, depth: number): FloatExpr {
    const round = (x: number) => (f === "f32" ? Math.fround(x) : x);
    if (depth <= 0 || chance(0.25)) return floatLeaf(f);
    // Float arithmetic and comparisons are not constant initializers.
    const roll = constantOnly ? int(4, 7) : int(0, 9);
    if (roll <= 3) {
      const left = genFloat(f, depth - 1);
      const right = genFloat(f, depth - 1);
      const op = pick(["+", "-", "*", "/"] as const);
      const v =
        op === "+"
          ? left.v + right.v
          : op === "-"
            ? left.v - right.v
            : op === "*"
              ? left.v * right.v
              : left.v / right.v;
      return { text: `(${left.text} ${op} ${right.text})`, v: round(v) };
    }
    if (roll === 4) {
      const inner = genFloat(f, depth - 1);
      return { text: `(-${inner.text})`, v: -inner.v };
    }
    if (roll <= 6) {
      const inner = genInt(pick(INTS), depth - 1);
      return {
        text: `cast<${fname(f)}>(${inner.text})`,
        v: f === "f32" ? toF32(inner.v) : Number(inner.v),
      };
    }
    if (roll === 7) {
      const other: FloatType = f === "f32" ? "f64" : "f32";
      const inner = genFloat(other, depth - 1);
      return { text: `cast<${fname(f)}>(${inner.text})`, v: round(inner.v) };
    }
    const condition = genCondition(depth - 1);
    const a = genFloat(f, depth - 1);
    const b = genFloat(f, depth - 1);
    return {
      text: `(${condition.text} ? ${a.text} : ${b.text})`,
      v: condition.v ? a.v : b.v,
    };
  }

  const printInt = (t: IntType, text: string, v: bigint) => {
    statements.push(
      t.signed
        ? `printf("%ld\\n", cast<long>(${text}));`
        : `printf("%lu\\n", cast<ulong>(${text}));`,
    );
    output.push(`${v}`);
  };

  const printFloat = (f: FloatType, text: string, v: number) => {
    if (Number.isNaN(v)) {
      // NaN payloads and signs are not specified; only NaN-ness is.
      statements.push(`printf("%d\\n", (${text} != ${text}) ? 1 : 0);`);
      output.push("1");
    } else if (f === "f64") {
      statements.push(`printf("%ld\\n", bits64(${text}));`);
      output.push(`${bits64(v)}`);
    } else {
      statements.push(`printf("%d\\n", bits32(${text}));`);
      output.push(`${bits32(v)}`);
    }
  };

  // Globals, a struct of narrow fields and an array give other lvalues.
  const fieldTypes = Array.from({ length: int(2, 4) }, () => pick(INTS));
  declarations.push(
    `struct Bag {\n${fieldTypes.map((t, i) => `    f${i}: ${name(t)},`).join("\n")}\n}`,
  );
  declarations.push(
    "frame bits64(x: double) ret long {\n    local p: *void = &x;\n    local q: *long = p;\n    return *q;\n}",
    "frame bits32(x: f32) ret int {\n    local p: *void = &x;\n    local q: *int = p;\n    return *q;\n}",
  );
  const bagInit = fieldTypes.map((t, i) => {
    const literal = castLiteral(t, valueOf(t));
    intLvalues.push({ text: `bag.f${i}`, t, cell: { v: literal.v } });
    return `f${i}: ${literal.text}`;
  });
  statements.push(`local bag: Bag = Bag { ${bagInit.join(", ")} };`);
  const arrayType = pick(INTS);
  const arrayInit = [0, 1, 2].map((i) => {
    const literal = castLiteral(arrayType, valueOf(arrayType));
    intLvalues.push({
      text: `arr[${i}]`,
      t: arrayType,
      cell: { v: literal.v },
    });
    return literal.text;
  });
  statements.push(
    `local arr: ${name(arrayType)}[3] = [${arrayInit.join(", ")}];`,
  );

  // Drawn after the setup: a fresh seed's first draws are small.
  // Initializers are bare literals or constant expressions folded by the
  // compiler, converted to the global's type.
  const globalCount = int(0, 4);
  constantOnly = true;
  for (let i = 0; i < globalCount; i++) {
    const t = pick(INTS);
    let init: IntExpr;
    if (chance(0.3)) {
      const v = norm(t, BigInt(int(-200, 200)));
      init = { text: `${v}`, v };
    } else {
      const source = genInt(chance(0.6) ? t : pick(INTS), int(1, 3));
      init = { text: source.text, v: norm(t, source.v) };
    }
    if (chance(0.3)) {
      // A global constant, read like a local one.
      const constant = `k${i}`;
      declarations.push(`global const ${constant}: ${name(t)} = ${init.text};`);
      intConsts.push({ text: constant, t, cell: { v: init.v } });
      continue;
    }
    const global = `g${i}`;
    declarations.push(`global ${global}: ${name(t)} = ${init.text};`);
    intLvalues.push({ text: global, t, cell: { v: init.v } });
  }
  const floatGlobalCount = int(0, 2);
  for (let i = 0; i < floatGlobalCount; i++) {
    const f = pick<FloatType>(["f64", "f32"]);
    const init = genFloat(f, int(1, 3));
    const global = `h${i}`;
    declarations.push(`global ${global}: ${fname(f)} = ${init.text};`);
    floatLvalues.push({ text: global, f, cell: { v: init.v } });
  }
  constantOnly = false;
  const steps = int(12, 30);
  for (let step = 0; step < steps; step++) {
    const roll = int(0, 19);
    const depth = int(1, 4);
    if (roll <= 3) {
      // A local of an integer type, from any integer expression.
      const t = pick(INTS);
      let init: IntExpr;
      if (chance(0.2)) {
        // A bare literal must fit the declared type.
        const v = valueOf(t);
        init =
          v > I64_MIN && v <= I64_MAX ? { text: `${v}`, v } : castLiteral(t, v);
      } else {
        const source = genInt(chance(0.5) ? t : pick(INTS), depth);
        init = { text: source.text, v: norm(t, source.v) };
      }
      if (chance(0.25)) {
        const constant = `c${counter++}`;
        statements.push(`local const ${constant}: ${name(t)} = ${init.text};`);
        intConsts.push({ text: constant, t, cell: { v: init.v } });
      } else {
        const local = `v${counter++}`;
        statements.push(`local ${local}: ${name(t)} = ${init.text};`);
        intLvalues.push({ text: local, t, cell: { v: init.v } });
      }
    } else if (roll === 4 && intLvalues.length > 0 && chance(0.3)) {
      // An `if` on target constants compiles only the branch that runs, so
      // a branch no target takes may call a function that does not exist.
      let condition = targetCondition(int(0, 3));
      if (!condition.text.includes("__TARGET_")) {
        condition = {
          text: `(${condition.text}) && __TARGET_POINTER_BITS__ > 0`,
          native: condition.native,
          wasm: condition.wasm,
        };
      }
      const target = pick(intLvalues);
      const right = rightOf(target.t, int(0, 2));
      const live = `${target.text} += ${right.text};`;
      const absent = `${target.text} = cast<${name(target.t)}>(bpl_fuzz_absent(${int(0, 9)}));`;
      const same = condition.native === condition.wasm;
      const thenText = !same || condition.native ? live : absent;
      const elseText = !same || !condition.native ? live : absent;
      if (thenText === absent || elseText === absent) usesAbsent = true;
      // Without `else` a false condition does nothing.
      const withElse = !same || chance(0.7);
      statements.push(
        `if (${condition.text}) { ${thenText} }${withElse ? ` else { ${elseText} }` : ""}`,
      );
      if (withElse || condition.native) {
        target.cell.v = norm(target.t, (target.cell.v as bigint) + right.v);
      }
    } else if (roll === 4) {
      const f = pick<FloatType>(["f64", "f32"]);
      const init = genFloat(f, depth);
      const local = `d${counter++}`;
      statements.push(`local ${local}: ${fname(f)} = ${init.text};`);
      floatLvalues.push({ text: local, f, cell: { v: init.v } });
    } else if (roll <= 8) {
      const t = pick(INTS);
      const e = genInt(t, depth);
      printInt(t, e.text, e.v);
    } else if (roll === 9) {
      const f = pick<FloatType>(["f64", "f32"]);
      const e = genFloat(f, depth);
      printFloat(f, e.text, e.v);
    } else if (roll <= 12 && intLvalues.length > 0) {
      // Compound assignment converts the right side to the target's type.
      const target = pick(intLvalues);
      const right = rightOf(target.t, depth);
      const current = target.cell.v as bigint;
      let op = pick(["+", "-", "*", "/", "%", "&", "|", "^"] as const);
      if (
        (op === "/" || op === "%") &&
        (right.v === 0n ||
          (target.t.signed && current === minOf(target.t) && right.v === -1n))
      ) {
        op = "+";
      }
      const v =
        op === "+"
          ? current + right.v
          : op === "-"
            ? current - right.v
            : op === "*"
              ? current * right.v
              : op === "/"
                ? current / right.v
                : op === "%"
                  ? current % right.v
                  : op === "&"
                    ? current & right.v
                    : op === "|"
                      ? current | right.v
                      : current ^ right.v;
      statements.push(`${target.text} ${op}= ${right.text};`);
      target.cell.v = norm(target.t, v);
    } else if (roll === 13 && intLvalues.length > 0) {
      const target = pick(intLvalues);
      const current = target.cell.v as bigint;
      const up = chance(0.5);
      const next = norm(target.t, up ? current + 1n : current - 1n);
      const op = up ? "++" : "--";
      if (chance(0.5)) {
        // Printed: postfix yields the old value, prefix the new one.
        const postfix = chance(0.5);
        printInt(
          target.t,
          postfix ? `${target.text}${op}` : `${op}${target.text}`,
          postfix ? current : next,
        );
      } else {
        statements.push(`${target.text}${op};`);
      }
      target.cell.v = next;
    } else if (roll === 14 && intLvalues.length > 1) {
      // `a = b = e`: each assignment converts to its target's type.
      const a = pick(intLvalues);
      const b = pick(intLvalues.filter((lv) => lv.cell !== a.cell));
      const e = genInt(pick(INTS), depth);
      statements.push(`${a.text} = ${b.text} = ${e.text};`);
      b.cell.v = norm(b.t, e.v);
      a.cell.v = norm(a.t, b.cell.v);
    } else if (roll === 15 && intLvalues.length > 1 && chance(0.3)) {
      // Two distinct locations through `@[noalias]` pointers.
      const addressable = intLvalues.filter((lv) => !lv.text.startsWith("(*"));
      const first = pick(addressable);
      const others = addressable.filter((lv) => lv.cell !== first.cell);
      if (others.length === 0) continue;
      const second = pick(others);
      const next = runNoalias(
        first.t,
        second.t,
        first.cell.v as bigint,
        second.cell.v as bigint,
      );
      printInt(
        first.t,
        `${noaliasHelper(first.t, second.t)}(&${first.text}, &${second.text})`,
        next.p,
      );
      first.cell.v = next.p;
      second.cell.v = next.q;
    } else if (roll === 15 && intLvalues.length > 0) {
      // A pointer aliases an existing location.
      const target = pick(intLvalues.filter((lv) => !lv.text.startsWith("(*")));
      const pointer = `p${counter++}`;
      statements.push(
        `local ${pointer}: *${name(target.t)} = &${target.text};`,
      );
      intLvalues.push({
        text: `(*${pointer})`,
        t: target.t,
        cell: target.cell,
      });
    } else if (roll === 16 && floatLvalues.length > 0) {
      const target = pick(floatLvalues);
      const round = (x: number) => (target.f === "f32" ? Math.fround(x) : x);
      const current = target.cell.v as number;
      if (chance(0.3)) {
        const up = chance(0.5);
        statements.push(`${target.text}${up ? "++" : "--"};`);
        target.cell.v = round(up ? current + 1 : current - 1);
      } else {
        const right = genFloat(target.f, depth);
        const op = pick(["+", "-", "*", "/"] as const);
        const v =
          op === "+"
            ? current + right.v
            : op === "-"
              ? current - right.v
              : op === "*"
                ? current * right.v
                : current / right.v;
        statements.push(`${target.text} ${op}= ${right.text};`);
        target.cell.v = round(v);
      }
    } else if (roll === 17) {
      // A switch on an integer of any type, with labels in its range, run
      // once on an expression or in a loop over small values.
      const t = pick(INTS);
      const inLoop = chance(0.4);
      const loopCount = int(1, 5);
      const subject = inLoop ? undefined : genInt(t, depth);
      const labels = new Set<bigint>();
      if (subject && chance(0.6)) labels.add(subject.v);
      // A loop draws labels from `loopCount + 2` small values.
      const count = Math.min(int(1, 4), inLoop ? loopCount + 2 : 4);
      while (labels.size < count) {
        labels.add(inLoop ? BigInt(int(0, loopCount + 1)) : valueOf(t));
      }
      const cases = [...labels]
        .filter((v) => v > I64_MIN && v <= I64_MAX)
        .sort(() => (chance(0.5) ? 1 : -1));
      const hasDefault = chance(0.7);
      const bodyCount = cases.length + (hasDefault ? 1 : 0);
      // A body prints its index, may bump a location, and ends with `break`,
      // `fallthrough` (not the last body) or, in a loop, `continue`.
      const bodies = Array.from({ length: bodyCount }, (_, index) => {
        const bump =
          intLvalues.length > 0 && chance(0.3)
            ? { target: pick(intLvalues), delta: BigInt(int(-3, 5)) }
            : undefined;
        const end =
          index < bodyCount - 1 && chance(0.35)
            ? "fallthrough"
            : inLoop && chance(0.3)
              ? "continue"
              : "break";
        return { index, bump, end };
      });
      const bodyText = (body: (typeof bodies)[number]) =>
        `printf("%d\\n", ${body.index});${
          body.bump
            ? ` ${body.bump.target.text} += ${body.bump.delta < 0n ? `(${body.bump.delta})` : body.bump.delta};`
            : ""
        } ${body.end};`;
      const lines = cases.map(
        (v, index) =>
          `case ${v < 0n ? v : chance(0.2) ? `0x${v.toString(16)}` : v}: ${bodyText(bodies[index]!)}`,
      );
      if (hasDefault) lines.push(`default: ${bodyText(bodies.at(-1)!)}`);
      /** Runs the switch for `value`; false when a body continues the loop. */
      const runSwitch = (value: bigint): boolean => {
        let at = cases.indexOf(value);
        if (at < 0) at = hasDefault ? bodyCount - 1 : bodyCount;
        for (; at < bodyCount; at++) {
          const body = bodies[at]!;
          output.push(`${body.index}`);
          if (body.bump) {
            const { target, delta } = body.bump;
            target.cell.v = norm(target.t, (target.cell.v as bigint) + delta);
          }
          if (body.end === "continue") return false;
          if (body.end === "break") break;
        }
        return true;
      };
      if (subject) {
        statements.push(`switch (${subject.text}) { ${lines.join(" ")} }`);
        runSwitch(subject.v);
      } else {
        const k = `j${counter++}`;
        // A `defer` in the loop body runs as each iteration ends, also when
        // a case continues the loop (R-DEFER-1), after the body's updates.
        const deferred = chance(0.4)
          ? {
              bump:
                intLvalues.length > 0 && chance(0.5)
                  ? { target: pick(intLvalues), delta: BigInt(int(1, 7)) }
                  : undefined,
            }
          : undefined;
        const deferText = deferred
          ? `defer { printf("%d\\n", cast<int>(${k}) + 200);${
              deferred.bump
                ? ` ${deferred.bump.target.text} += ${deferred.bump.delta};`
                : ""
            } } `
          : "";
        statements.push(
          `loop (local ${k}: ${name(t)} = 0; ${k} < ${loopCount}; ${k}++) { ${deferText}switch (${k}) { ${lines.join(" ")} } printf("%d\\n", 100); }`,
        );
        for (let value = 0n; value < BigInt(loopCount); value++) {
          if (runSwitch(value)) output.push("100");
          if (deferred) {
            output.push(`${value + 200n}`);
            if (deferred.bump) {
              const { target, delta } = deferred.bump;
              target.cell.v = norm(target.t, (target.cell.v as bigint) + delta);
            }
          }
        }
      }
    } else {
      // Plain assignment from any integer type.
      if (intLvalues.length === 0) continue;
      const target = pick(intLvalues);
      const e = genInt(pick(INTS), depth);
      statements.push(`${target.text} = ${e.text};`);
      target.cell.v = norm(target.t, e.v);
    }
  }

  // The final state of every location; this also uses every local.
  for (const lv of intLvalues) printInt(lv.t, lv.text, lv.cell.v as bigint);
  for (const c of intConsts) printInt(c.t, c.text, c.cell.v as bigint);
  for (const lv of floatLvalues) printFloat(lv.f, lv.text, lv.cell.v as number);

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    "extern printf(fmt: string, ...);",
    ...(usesAbsent ? ["extern bpl_fuzz_absent(x: int) ret int;"] : []),
  ];
  const texts = [
    ...declarations,
    ...helpers,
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
