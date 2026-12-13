/**
 * Random programs that exercise the standard library against exact models:
 * JavaScript strings, arrays, maps, sets, dates, JSON and regular expressions,
 * arbitrary-precision BigInt, and Node's codecs, hashes, checksums, one-time
 * passwords and POSIX paths. Each block of operations prints what it
 * observes, so the first differing line names the failing operation.
 */
import { createHash, createHmac } from "crypto";
import { posix } from "path";
import {
  constants as zlibConstants,
  crc32,
  deflateRawSync,
  deflateSync,
  gzipSync,
  inflateSync,
} from "zlib";

import { EXPECT_MARKER, type GeneratedProgram } from "./programGenerator";

interface Block {
  /** Top-level declarations the block's code uses. */
  declarations?: string[];
  imports: string[];
  code: string[];
  output: string[];
}

const NONE = -999;
const optionValue = (expr: string) =>
  `match (${expr}) { Option<int>.Some(v) => v, Option<int>.None => ${NONE} }`;

function compareBytes(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function gcd(a: bigint, b: bigint): bigint {
  let [x, y] = [a < 0n ? -a : a, b < 0n ? -b : b];
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

/**
 * A random program built from library blocks. `only` restricts the blocks to
 * those whose names (such as "csvBlock") it lists, for targeted runs.
 */
/** A double as C's printf("%.17g") prints it (no negative zeros). */
function formatG17(x: number): string {
  if (x === 0) return "0";
  const exponent = Math.floor(Math.log10(Math.abs(x)));
  if (exponent < -4 || exponent >= 17) {
    const [mantissa, e] = x.toExponential(16).split("e");
    const digits = mantissa!.replace(/\.?0+$/, "");
    const ex = Number(e);
    return `${digits}e${ex < 0 ? "-" : "+"}${String(Math.abs(ex)).padStart(2, "0")}`;
  }
  return x
    .toPrecision(17)
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");
}

export function generateStdlibProgram(
  rng: () => number,
  only?: readonly string[],
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  const text = (alphabet: string, max: number) =>
    Array.from({ length: int(0, max) }, () =>
      alphabet.charAt(int(0, alphabet.length - 1)),
    ).join("");
  let counter = 0;
  const fresh = (prefix: string) => `${prefix}${counter++}`;

  const stringBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const value = text("ab ,A1", 14);
    const name = fresh("s");
    code.push(`local ${name}: String = String.new("${value}");`);
    const show = (label: string, expr: string, expected: string) => {
      const local = fresh("t");
      code.push(
        `local ${local}: String = ${expr};`,
        `printf("${label}=[%s]\\n", ${local}.cstr());`,
      );
      output.push(`${label}=[${expected}]`);
    };
    const number = (
      label: string,
      expr: string,
      expected: number | boolean,
    ) => {
      code.push(`printf("${label}=%d\\n", cast<int>(${expr}));`);
      output.push(`${label}=${Number(expected)}`);
    };
    const needle = text("ab,", 2) || "a";
    const replacement = text("xy", 2);
    for (let index = int(4, 12); index > 0; index--) {
      switch (int(0, 16)) {
        case 0: {
          const [start, len] = [int(-1, 16), int(-1, 16)];
          show(
            "sub",
            `${name}.substring(${start}, ${len})`,
            start < 0 || start >= value.length || len <= 0
              ? ""
              : value.slice(start, start + len),
          );
          break;
        }
        case 1:
          show("trim", `${name}.trim()`, value.trim());
          break;
        case 2:
          show("trimL", `${name}.trimLeft()`, value.trimStart());
          break;
        case 3:
          show("trimR", `${name}.trimRight()`, value.trimEnd());
          break;
        case 4:
          show("up", `${name}.toUpper()`, value.toUpperCase());
          break;
        case 5:
          show("low", `${name}.toLower()`, value.toLowerCase());
          break;
        case 6:
          show("rev", `${name}.reverse()`, [...value].reverse().join(""));
          break;
        case 7: {
          const count = int(0, 3);
          show("rep", `${name}.repeat(${count})`, value.repeat(count));
          break;
        }
        case 8: {
          const width = int(0, 20);
          show(
            "padL",
            `${name}.padLeft(${width}, '*')`,
            value.padStart(width, "*"),
          );
          show(
            "padR",
            `${name}.padRight(${width}, '*')`,
            value.padEnd(width, "*"),
          );
          break;
        }
        case 9:
          show(
            "one",
            `${name}.replace("${needle}", "${replacement}")`,
            value.includes(needle)
              ? value.replace(needle, () => replacement)
              : value,
          );
          break;
        case 10:
          show(
            "all",
            `${name}.replaceAll("${needle}", "${replacement}")`,
            value.split(needle).join(replacement),
          );
          break;
        case 11:
          number("idx", `${name}.indexOf("${needle}")`, value.indexOf(needle));
          number(
            "last",
            `${name}.lastIndexOf("${needle}")`,
            value.lastIndexOf(needle),
          );
          number(
            "count",
            `${name}.count("${needle}")`,
            value.split(needle).length - 1,
          );
          break;
        case 12:
          number(
            "starts",
            `${name}.startsWith("${needle}")`,
            value.startsWith(needle),
          );
          number(
            "ends",
            `${name}.endsWith("${needle}")`,
            value.endsWith(needle),
          );
          number(
            "has",
            `${name}.includes("${needle}")`,
            value.includes(needle),
          );
          break;
        case 13:
          number("digits", `${name}.isDigits()`, /^[0-9]+$/.test(value));
          number("alpha", `${name}.isAlpha()`, /^[a-zA-Z]+$/.test(value));
          number(
            "alnum",
            `${name}.isAlphanumeric()`,
            /^[a-zA-Z0-9]+$/.test(value),
          );
          break;
        case 14: {
          const other = text("ab ,A1", 6);
          show("cat", `${name} + "${other}"`, value + other);
          const right = fresh("o");
          code.push(`local ${right}: String = String.new("${other}");`);
          number("eq", `${name} == ${right}`, value === other);
          number("lt", `${name} < ${right}`, compareBytes(value, other) < 0);
          number("ge", `${name} >= ${right}`, compareBytes(value, other) >= 0);
          break;
        }
        case 15: {
          const parts = fresh("p");
          const expected = value.length === 0 ? [] : value.split(",");
          code.push(
            `local ${parts}: Array<String> = ${name}.split(',');`,
            `printf("split=%d\\n", ${parts}.len());`,
          );
          output.push(`split=${expected.length}`);
          expected.forEach((part, slot) => {
            code.push(
              `printf("part=[%s]\\n", ${parts}.getRef(${slot}).cstr());`,
            );
            output.push(`part=[${part}]`);
          });
          break;
        }
        default:
          if (value.length > 0) {
            const slot = int(0, value.length - 1);
            number("at", `${name}.get(${slot})`, value.charCodeAt(slot));
          }
          break;
      }
    }
    return {
      imports: [
        'import [String] from "std/string.bpl";',
        'import [Array] from "std/array.bpl";',
      ],
      code,
      output,
    };
  };

  const arrayBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const name = fresh("xs");
    code.push(`local ${name}: Array<int> = Array<int>.new(${int(1, 4)});`);
    const model: number[] = [];
    const say = (label: string, expr: string, value: number | boolean) => {
      code.push(`printf("${label}=%d\\n", cast<int>(${expr}));`);
      output.push(`${label}=${Number(value)}`);
    };
    for (let index = int(8, 40); index > 0; index--) {
      const value = int(-9, 9);
      switch (int(0, 13)) {
        case 0:
        case 1:
        case 2:
        case 3:
          code.push(`${name}.push(${value});`);
          model.push(value);
          break;
        case 4:
          if (model.length > 0) say("pop", `${name}.pop()`, model.pop()!);
          break;
        case 5:
          if (model.length > 0) {
            const slot = int(0, model.length - 1);
            say("get", `${name}.get(${slot})`, model[slot]!);
          }
          break;
        case 6:
          if (model.length > 0) {
            const slot = int(0, model.length - 1);
            code.push(`${name}.set(${slot}, ${value});`);
            model[slot] = value;
          }
          break;
        case 7: {
          const slot = int(0, model.length);
          code.push(`${name}.insert(${slot}, ${value});`);
          model.splice(slot, 0, value);
          break;
        }
        case 8:
          if (model.length > 0) {
            const slot = int(0, model.length - 1);
            code.push(`${name}.removeAt(${slot});`);
            model.splice(slot, 1);
          }
          break;
        case 9:
          say("idx", `${name}.indexOf(${value})`, model.indexOf(value));
          say("has", `${name}.contains(${value})`, model.includes(value));
          break;
        case 10: {
          code.push(
            `${name}.sortBy(|a: int, b: int| ret int { return a - b; });`,
          );
          model.sort((a, b) => a - b);
          break;
        }
        case 11: {
          const kept = fresh("kept");
          code.push(
            `local ${kept}: Array<int> = ${name}.filter(|v: int, i: int| ret bool { return ((v + i) & 1) == 0; });`,
            `printf("kept=%d\\n", ${kept}.len());`,
          );
          output.push(
            `kept=${model.filter((v, i) => ((v + i) & 1) === 0).length}`,
          );
          break;
        }
        case 12: {
          say(
            "every",
            `${name}.every(|v: int| ret bool { return v > -5; })`,
            model.every((v) => v > -5),
          );
          say(
            "some",
            `${name}.some(|v: int| ret bool { return v > 5; })`,
            model.some((v) => v > 5),
          );
          const found = model.find((v) => v > 2);
          code.push(
            `printf("find=%d\\n", ${optionValue(`${name}.find(|v: int| ret bool { return v > 2; })`)});`,
          );
          output.push(`find=${found ?? NONE}`);
          break;
        }
        default: {
          const copy = fresh("copy");
          code.push(
            `local ${copy}: Array<int> = ${name}.clone();`,
            `${copy}.push(1);`,
            `printf("clone=%d %d\\n", ${copy}.len(), ${name}.len());`,
          );
          output.push(`clone=${model.length + 1} ${model.length}`);
          break;
        }
      }
    }
    say("len", `${name}.len()`, model.length);
    model.forEach((value, slot) => say("v", `${name}.get(${slot})`, value));
    return {
      imports: [
        'import [Array] from "std/array.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  const mapBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const name = fresh("m");
    code.push(`local ${name}: Map<int, int> = Map<int, int>.new();`);
    const model = new Map<number, number>();
    const say = (label: string, expr: string, value: number | boolean) => {
      code.push(`printf("${label}=%d\\n", cast<int>(${expr}));`);
      output.push(`${label}=${Number(value)}`);
    };
    for (let index = int(20, 70); index > 0; index--) {
      const key = int(-20, 60);
      const value = int(-99, 99);
      switch (int(0, 6)) {
        case 0:
        case 1:
        case 2:
          code.push(`${name}.set(${key}, ${value});`);
          model.set(key, value);
          break;
        case 3:
          code.push(
            `printf("get=%d\\n", ${optionValue(`${name}.get(${key})`)});`,
          );
          output.push(`get=${model.get(key) ?? NONE}`);
          break;
        case 4:
          say("or", `${name}.getOr(${key}, 777)`, model.get(key) ?? 777);
          say("has", `${name}.has(${key})`, model.has(key));
          break;
        case 5:
          say("rm", `${name}.remove(${key})`, model.delete(key));
          break;
        default:
          say("size", `${name}.size()`, model.size);
          break;
      }
    }
    const keys = fresh("k");
    code.push(`local ${keys}: Array<int> = ${name}.keys();`);
    code.push(
      `local sum${keys}: int = 0;`,
      `loop (local i: int = 0; i < ${keys}.len(); i = i + 1) { sum${keys} = sum${keys} + ${keys}.get(i); }`,
      `printf("keys=%d %d\\n", ${keys}.len(), sum${keys});`,
    );
    output.push(
      `keys=${model.size} ${[...model.keys()].reduce((a, b) => a + b, 0)}`,
    );
    return {
      imports: [
        'import [Map] from "std/map.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  const setBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const [a, b] = [fresh("a"), fresh("b")];
    code.push(
      `local ${a}: Set<int> = Set<int>.new();`,
      `local ${b}: Set<int> = Set<int>.new();`,
    );
    const left = new Set<number>();
    const right = new Set<number>();
    for (let index = int(10, 40); index > 0; index--) {
      const value = int(0, 20);
      const useLeft = int(0, 1) === 0;
      const [local, model] = useLeft ? [a, left] : [b, right];
      if (int(0, 3) === 0) {
        code.push(`printf("rm=%d\\n", cast<int>(${local}.remove(${value})));`);
        output.push(`rm=${Number(model.delete(value))}`);
      } else {
        code.push(`${local}.add(${value});`);
        model.add(value);
      }
    }
    const report = (label: string, method: string, values: number[]) => {
      const set = fresh("r");
      const items = fresh("items");
      code.push(
        `local ${set}: Set<int> = ${a}.${method}(&${b});`,
        `local ${items}: Array<int> = ${set}.toArray();`,
        `local sum${items}: int = 0;`,
        `loop (local i: int = 0; i < ${items}.len(); i = i + 1) { sum${items} = sum${items} + ${items}.get(i); }`,
        `printf("${label}=%d %d\\n", ${set}.size(), sum${items});`,
      );
      output.push(
        `${label}=${values.length} ${values.reduce((x, y) => x + y, 0)}`,
      );
    };
    report("union", "union", [...new Set([...left, ...right])]);
    report(
      "inter",
      "intersection",
      [...left].filter((value) => right.has(value)),
    );
    report(
      "diff",
      "difference",
      [...left].filter((value) => !right.has(value)),
    );
    code.push(`printf("sub=%d\\n", cast<int>(${a}.isSubsetOf(&${b})));`);
    output.push(`sub=${Number([...left].every((value) => right.has(value)))}`);
    return {
      imports: [
        'import [Set] from "std/set.bpl";',
        'import [Array] from "std/array.bpl";',
      ],
      code,
      output,
    };
  };

  const dequeBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const name = fresh("d");
    code.push(`local ${name}: Deque<int> = Deque<int>.new(${int(1, 3)});`);
    const model: number[] = [];
    const option = (label: string, expr: string, value: number | undefined) => {
      code.push(`printf("${label}=%d\\n", ${optionValue(expr)});`);
      output.push(`${label}=${value ?? NONE}`);
    };
    for (let index = int(15, 60); index > 0; index--) {
      const value = int(-99, 99);
      switch (int(0, 6)) {
        case 0:
        case 1:
          code.push(`${name}.pushBack(${value});`);
          model.push(value);
          break;
        case 2:
          code.push(`${name}.pushFront(${value});`);
          model.unshift(value);
          break;
        case 3:
          option("popF", `${name}.popFront()`, model.shift());
          break;
        case 4:
          option("popB", `${name}.popBack()`, model.pop());
          break;
        case 5: {
          const slot = int(-1, model.length);
          option(
            "get",
            `${name}.get(${slot})`,
            slot >= 0 && slot < model.length ? model[slot] : undefined,
          );
          break;
        }
        default: {
          const slot = int(-1, model.length);
          const ok = slot >= 0 && slot < model.length;
          code.push(
            `printf("set=%d\\n", cast<int>(${name}.set(${slot}, ${value})));`,
          );
          output.push(`set=${Number(ok)}`);
          if (ok) model[slot] = value;
          break;
        }
      }
    }
    option("peekF", `${name}.peekFront()`, model[0]);
    option("peekB", `${name}.peekBack()`, model[model.length - 1]);
    code.push(`printf("size=%d\\n", ${name}.size());`);
    output.push(`size=${model.length}`);
    return {
      imports: [
        'import [Deque] from "std/deque.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  const bigIntBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const digits = () => {
      const size = pick([1, 4, 9, 10, 18, 19, 28, 40]);
      const body = text("0123456789", size) || "0";
      return BigInt(`${int(0, 1) === 0 ? "-" : ""}${body}`);
    };
    const [x, y] = [digits(), digits() || 1n];
    const [a, b] = [fresh("n"), fresh("n")];
    code.push(
      `local ${a}: BigInt = BigInt.parse("${x}");`,
      `local ${b}: BigInt = BigInt.parse("${y}");`,
    );
    const show = (label: string, expr: string, value: bigint) => {
      const local = fresh("r");
      code.push(
        `local ${local}: BigInt = ${expr};`,
        `printf("${label}=%s\\n", ${local}.toString());`,
      );
      output.push(`${label}=${value}`);
    };
    show("self", `${a}.clone()`, x);
    show("add", `${a}.add(&${b})`, x + y);
    show("sub", `${a}.subtract(&${b})`, x - y);
    show("mul", `${a}.multiply(&${b})`, x * y);
    show("neg", `${a}.negate()`, -x);
    show("abs", `${a}.abs()`, x < 0n ? -x : x);
    show("gcd", `${a}.gcd(&${b})`, gcd(x, y));
    const exponent = int(0, 5);
    show("pow", `${a}.pow(${exponent})`, x ** BigInt(exponent));
    if (y !== 0n) {
      const rest = fresh("rem");
      const quotient = fresh("q");
      code.push(
        `local ${rest}: BigInt = BigInt.fromLong(cast<long>(0));`,
        `local ${quotient}: BigInt = ${a}.divide(&${b}, &${rest});`,
        `printf("div=%s rem=%s\\n", ${quotient}.toString(), ${rest}.toString());`,
      );
      output.push(`div=${x / y} rem=${x % y}`);
    }
    code.push(
      `printf("cmp=%d eq=%d\\n", ${a}.compare(&${b}), cast<int>(${a}.equals(&${b})));`,
    );
    output.push(`cmp=${x < y ? -1 : x > y ? 1 : 0} eq=${Number(x === y)}`);
    return {
      imports: ['import [BigInt] from "std/bigint.bpl";'],
      code,
      output,
    };
  };

  const rationalBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const part = () => BigInt(int(-40, 40));
    const denominator = () => BigInt(pick([1, 2, 3, 4, 6, 7, 9, 12, -5, -8]));
    const normal = (n: bigint, d: bigint): [bigint, bigint] => {
      const divisor = gcd(n, d) || 1n;
      const sign = d < 0n ? -1n : 1n;
      return [(n / divisor) * sign, (d / divisor) * sign];
    };
    const [an, ad] = [part(), denominator()];
    const [bn, bd] = [part() || 1n, denominator()];
    const [a, b] = [fresh("q"), fresh("q")];
    code.push(
      `local ${a}: Rational = Rational.new(cast<long>(${an}), cast<long>(${ad}));`,
      `local ${b}: Rational = Rational.new(cast<long>(${bn}), cast<long>(${bd}));`,
    );
    const show = (label: string, expr: string, n: bigint, d: bigint) => {
      const local = fresh("r");
      const [num, den] = normal(n, d);
      code.push(
        `local ${local}: Rational = ${expr};`,
        `printf("${label}=%ld/%ld\\n", ${local}.num, ${local}.den);`,
      );
      output.push(`${label}=${num}/${den}`);
    };
    show("add", `${a}.add(${b})`, an * bd + bn * ad, ad * bd);
    show("sub", `${a}.sub(${b})`, an * bd - bn * ad, ad * bd);
    show("mul", `${a}.mul(${b})`, an * bn, ad * bd);
    if (bn !== 0n) show("div", `${a}.div(${b})`, an * bd, ad * bn);
    show("neg", `${a}.negate()`, -an, ad);
    const [num, den] = normal(an, ad);
    const floor = (num - (((num % den) + den) % den)) / den;
    const remainder = num - floor * den;
    code.push(
      `printf("floor=%ld ceil=%ld round=%ld\\n", ${a}.floor(), ${a}.ceil(), ${a}.round());`,
    );
    output.push(
      `floor=${floor} ceil=${remainder === 0n ? floor : floor + 1n} round=${remainder >= den - remainder ? floor + 1n : floor}`,
    );
    const compared =
      an * bd * (ad * bd > 0n ? 1n : -1n) - bn * ad * (ad * bd > 0n ? 1n : -1n);
    code.push(`printf("cmp=%d\\n", ${a}.compare(&${b}));`);
    output.push(`cmp=${compared < 0n ? -1 : compared > 0n ? 1 : 0}`);
    return {
      imports: ['import [Rational] from "std/rational.bpl";'],
      code,
      output,
    };
  };

  const codecBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const value = text("abcXYZ019 +/-_~.", 40);
    const buffer = Buffer.from(value);
    const line = (label: string, expr: string, expected: string) => {
      code.push(`printf("${label}=[%s]\\n", ${expr});`);
      output.push(`${label}=[${expected}]`);
    };
    const encoded = buffer.toString("base64");
    line("b64", `Base64.encodeString("${value}")`, encoded);
    line(
      "b64url",
      `Base64.encodeStringUrl("${value}")`,
      buffer.toString("base64url"),
    );
    line("b64back", `Base64.decodeToString("${encoded}")`, value);
    const hex = buffer.toString("hex");
    line("hex", `Hex.encodeString("${value}")`, hex);
    line("hexback", `Hex.decodeToString("${hex}")`, value);
    const encoded32 = base32Encode(buffer);
    line("b32", `Base32.encodeString("${value}")`, encoded32);
    line("b32back", `Base32.decodeToString("${encoded32}")`, value);
    line(
      "sha1",
      `Sha1.hex("${value}")`,
      createHash("sha1").update(buffer).digest("hex"),
    );
    return {
      imports: [
        'import [Base32] from "std/base32.bpl";',
        'import [Base64] from "std/base64.bpl";',
        'import [Hex] from "std/hex.bpl";',
        'import [Sha1] from "std/sha1.bpl";',
      ],
      code,
      output,
    };
  };

  const heapBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const name = fresh("pq");
    code.push(
      `local ${name}: PriorityQueue<int> = PriorityQueue<int>.new(${int(1, 3)});`,
    );
    const model: number[] = [];
    for (let index = int(15, 60); index > 0; index--) {
      if (int(0, 2) === 0) {
        model.sort((a, b) => a - b);
        code.push(`printf("pop=%d\\n", ${optionValue(`${name}.pop()`)});`);
        output.push(`pop=${model.shift() ?? NONE}`);
      } else {
        const value = int(-30, 30);
        code.push(`${name}.push(${value});`);
        model.push(value);
      }
    }
    code.push(`printf("len=%d\\n", ${name}.len());`);
    output.push(`len=${model.length}`);
    return {
      imports: [
        'import [PriorityQueue] from "std/priority_queue.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  const listBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const list = fresh("ll");
    const queue = fresh("qq");
    code.push(
      `local ${list}: LinkedList<int> = LinkedList<int>.new();`,
      `local ${queue}: Queue<int> = Queue<int>.new(${int(1, 3)});`,
    );
    const listModel: number[] = [];
    const queueModel: number[] = [];
    const option = (label: string, expr: string, value: number | undefined) => {
      code.push(`printf("${label}=%d\\n", ${optionValue(expr)});`);
      output.push(`${label}=${value ?? NONE}`);
    };
    for (let index = int(20, 60); index > 0; index--) {
      const value = int(-99, 99);
      switch (int(0, 7)) {
        case 0:
          code.push(`${list}.pushBack(${value});`);
          listModel.push(value);
          break;
        case 1:
          code.push(`${list}.pushFront(${value});`);
          listModel.unshift(value);
          break;
        case 2:
          option("lpopB", `${list}.popBack()`, listModel.pop());
          break;
        case 3:
          option("lpopF", `${list}.popFront()`, listModel.shift());
          break;
        case 4:
          option("front", `${list}.front()`, listModel[0]);
          option("back", `${list}.back()`, listModel[listModel.length - 1]);
          break;
        case 5:
        case 6:
          code.push(`${queue}.enqueue(${value});`);
          queueModel.push(value);
          break;
        default:
          option("deq", `${queue}.dequeue()`, queueModel.shift());
          option("peek", `${queue}.peek()`, queueModel[0]);
          break;
      }
    }
    code.push(`printf("sizes=%d %d\\n", ${list}.len(), ${queue}.size());`);
    output.push(`sizes=${listModel.length} ${queueModel.length}`);
    return {
      imports: [
        'import [LinkedList] from "std/linked_list.bpl";',
        'import [Queue] from "std/queue.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  const bitsBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const size = pick([1, 7, 8, 31, 32, 33, 63, 64, 65, 100, 128, 130]);
    const [a, b] = [fresh("ba"), fresh("bb")];
    code.push(
      `local ${a}: BitSet = BitSet.new(${size});`,
      `local ${b}: BitSet = BitSet.new(${size});`,
    );
    const left = Array.from({ length: size }, () => false);
    const right = Array.from({ length: size }, () => false);
    const say = (label: string, expr: string, value: number | boolean) => {
      code.push(`printf("${label}=%d\\n", cast<int>(${expr}));`);
      output.push(`${label}=${Number(value)}`);
    };
    const report = () => {
      say("count", `${a}.count()`, left.filter(Boolean).length);
      say("first", `${a}.firstSet()`, left.indexOf(true));
      say("last", `${a}.lastSet()`, left.lastIndexOf(true));
      say("all", `${a}.all()`, left.every(Boolean));
      say("any", `${a}.any()`, left.some(Boolean));
      say("none", `${a}.none()`, !left.some(Boolean));
    };
    for (let index = int(15, 50); index > 0; index--) {
      const slot = int(0, size - 1);
      const useLeft = int(0, 2) > 0;
      const [local, model] = useLeft ? [a, left] : [b, right];
      switch (int(0, 9)) {
        case 0:
        case 1:
        case 2:
          code.push(`${local}.set(${slot});`);
          model[slot] = true;
          break;
        case 3:
          code.push(`${local}.clear(${slot});`);
          model[slot] = false;
          break;
        case 4:
          code.push(`${local}.flip(${slot});`);
          model[slot] = !model[slot];
          break;
        case 5:
          say("test", `${local}.test(${slot})`, model[slot]!);
          break;
        case 6: {
          const [method, combine] = pick([
            ["andWith", (x: boolean, y: boolean) => x && y],
            ["orWith", (x: boolean, y: boolean) => x || y],
            ["xorWith", (x: boolean, y: boolean) => x !== y],
          ] as const);
          code.push(`${a}.${method}(&${b});`);
          left.forEach((value, bit) => {
            left[bit] = combine(value, right[bit]!);
          });
          break;
        }
        case 7:
          code.push(`${local}.flipAll();`);
          model.forEach((value, bit) => {
            model[bit] = !value;
          });
          break;
        case 8:
          say(
            "eq",
            `${a}.equals(&${b})`,
            left.every((value, bit) => value === right[bit]),
          );
          break;
        default:
          report();
          break;
      }
    }
    report();
    return {
      imports: ['import [BitSet] from "std/bitset.bpl";'],
      code,
      output,
    };
  };

  const parseBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const INT_MAX = 2147483647n;
    const samples = [
      "0",
      "7",
      "-7",
      "+7",
      "007",
      "12a",
      "a12",
      "",
      "-",
      "+",
      " 5",
      "5 ",
      "2147483647",
      "-2147483648",
      "2147483648",
      "-2147483649",
      "9223372036854775807",
      "-9223372036854775808",
      "9223372036854775808",
      "99999999999999999999",
    ];
    for (let index = int(4, 10); index > 0; index--) {
      const value = pick(samples);
      const local = fresh("pv");
      const valid = /^[+-]?\d+$/.test(value);
      const parsed = valid ? BigInt(value) : 0n;
      const fits = (max: bigint) =>
        valid && parsed <= max && parsed >= -max - 1n;
      if (int(0, 1) === 0) {
        const ok = fits(INT_MAX);
        code.push(
          `local ${local}: int = 123;`,
          `printf("int=%d", cast<int>(Parse.int("${value}", &${local})));`,
          `printf(" %d\\n", ${local});`,
        );
        output.push(`int=${Number(ok)} ${ok ? parsed : 123}`);
      } else {
        const ok = fits(9223372036854775807n);
        code.push(
          `local ${local}: long = cast<long>(123);`,
          `printf("long=%d", cast<int>(Parse.long("${value}", &${local})));`,
          `printf(" %ld\\n", ${local});`,
        );
        output.push(`long=${Number(ok)} ${ok ? parsed : 123}`);
      }
    }
    return { imports: ['import [Parse] from "std/parse.bpl";'], code, output };
  };

  const base32Encode = (buffer: Buffer): string => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = 0;
    let value = 0;
    let result = "";
    for (const byte of buffer) {
      value = (value << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        result += alphabet[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
      value &= (1 << bits) - 1;
    }
    if (bits > 0) result += alphabet[(value << (5 - bits)) & 31];
    return result.padEnd(Math.ceil(result.length / 8) * 8, "=");
  };

  const literal = (value: string) =>
    `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

  /** Prints each line a value is expected to produce, under one label. */
  const expectLines = (output: string[], label: string, value: string) => {
    value.split("\n").forEach((line, index) => {
      output.push(index === 0 ? `${label}=${line}` : line);
    });
  };

  const hashBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    // Message lengths around each padding and block boundary of the hashes.
    const sized = (length: number) =>
      Array.from({ length }, () => "abcXYZ019 -_".charAt(int(0, 11))).join("");
    const edge = () =>
      pick([0, 1, 55, 56, 57, 63, 64, 65, 111, 112, 113, 127, 128, 129, 250]);
    const algorithms = [
      ["md5", "Md5", 16],
      ["sha1", "Sha1", 20],
      ["sha256", "Sha256", 32],
      ["sha384", "Sha384", 48],
      ["sha512", "Sha512", 64],
    ] as const;
    const printDigest = (buffer: string, size: number) => {
      code.push(
        `loop (local i: int = 0; i < ${size}; i = i + 1) { printf("%02x", cast<int>(${buffer}[i])); }`,
        `printf("\\n");`,
      );
    };
    for (let index = int(2, 4); index > 0; index--) {
      const [algorithm, type, size] = pick(algorithms);
      const message = sized(edge());
      code.push(
        `printf("${algorithm}=%s\\n", ${type}.hex(${literal(message)}));`,
      );
      output.push(
        `${algorithm}=${createHash(algorithm).update(message).digest("hex")}`,
      );

      // The same digest whatever the update boundaries are.
      const state = fresh("h");
      const digest = fresh("d");
      code.push(`local ${state}: ${type} = ${type}.new();`);
      let rest = message;
      while (rest.length > 0) {
        const piece = rest.slice(0, int(1, 70));
        rest = rest.slice(piece.length);
        code.push(
          `${state}.update(cast<*u8>(${literal(piece)}), ${piece.length});`,
        );
      }
      code.push(
        `local ${digest}: u8[${size}];`,
        `${state}.finish(&${digest}[0]);`,
      );
      printDigest(digest, size);
      output.push(createHash(algorithm).update(message).digest("hex"));
    }
    const key = sized(pick([1, 20, 63, 64, 65, 127, 128, 129, 200]));
    const message = sized(edge());
    code.push(
      `printf("hmac=%s\\n", Hmac.hex(${literal(key)}, ${literal(message)}));`,
      `printf("hmac512=%s\\n", HmacSha512.hex(${literal(key)}, ${literal(message)}));`,
    );
    const hmac = (algorithm: string) =>
      createHmac(algorithm, key).update(message).digest("hex");
    output.push(`hmac=${hmac("sha256")}`, `hmac512=${hmac("sha512")}`);
    const mac = fresh("d");
    code.push(
      `local ${mac}: u8[20];`,
      `HmacSha1.digest(cast<*u8>(${literal(key)}), ${key.length}, cast<*u8>(${literal(message)}), ${message.length}, &${mac}[0]);`,
    );
    printDigest(mac, 20);
    output.push(hmac("sha1"));
    return {
      imports: [
        'import [Md5] from "std/md5.bpl";',
        'import [Sha1] from "std/sha1.bpl";',
        'import [Sha256] from "std/sha256.bpl";',
        'import [Sha384] from "std/sha384.bpl";',
        'import [Sha512] from "std/sha512.bpl";',
        'import [Hmac], [HmacSha512], [HmacSha1] from "std/hmac.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/hash` checksums and `std/otp` codes against FNV-1a, zlib and RFC 4226. */
  const checksumBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const bytes = (value: string) => Buffer.from(value, "latin1");
    const fnv32 = (value: string) =>
      bytes(value).reduce(
        (hash, byte) => Math.imul(hash ^ byte, 16777619) >>> 0,
        2166136261,
      );
    const fnv64 = (value: string) =>
      bytes(value).reduce(
        (hash, byte) =>
          ((hash ^ BigInt(byte)) * 1099511628211n) & 0xffffffffffffffffn,
        14695981039346656037n,
      );
    const adler32 = (value: string) => {
      let [a, b] = [1, 0];
      for (const byte of bytes(value)) {
        a = (a + byte) % 65521;
        b = (b + a) % 65521;
      }
      return b * 65536 + a;
    };
    for (let index = int(2, 5); index > 0; index--) {
      const message = text('abcXYZ019 -_"', 40);
      const split = int(0, message.length);
      const text0 = literal(message);
      const tail = literal(message.slice(split));
      code.push(
        `printf("fnv=%u %lu sum=%u\\n", Hash.fnv1a32(${text0}), Hash.fnv1a64(${text0}), Hash.checksum32(${text0}));`,
        `printf("crc=%u %u adler=%u\\n", Hash.crc32String(${text0}), Hash.crc32Update(Hash.crc32(cast<*u8>(${text0}), ${split}), cast<*u8>(${tail}), ${message.length - split}), Hash.adler32(cast<*u8>(${text0}), ${message.length}));`,
      );
      const crc = crc32(bytes(message)) >>> 0;
      output.push(
        `fnv=${fnv32(message)} ${fnv64(message)} sum=${bytes(message).reduce((a, b) => a + b, 0)}`,
        `crc=${crc} ${crc} adler=${adler32(message)}`,
      );
    }
    const [left, right] = [int(0, 0xffffffff), int(0, 0xffffffff)];
    code.push(`printf("combine=%u\\n", Hash.combine32(${left}, ${right}));`);
    output.push(
      `combine=${(left ^ ((right + 2654435769 + ((left << 6) >>> 0) + (left >>> 2)) >>> 0)) >>> 0}`,
    );
    const key = text("abcXYZ019 -_", 70) || "k";
    for (let index = int(1, 3); index > 0; index--) {
      const counter = pick([0, 1, int(0, 1 << 30), int(0, 2 ** 40)]);
      const digits = int(5, 10);
      code.push(
        `printf("hotp=%d\\n", Otp.hotp(cast<*u8>(${literal(key)}), ${key.length}, ${counter}, ${digits}));`,
      );
      const message = Buffer.alloc(8);
      message.writeBigUInt64BE(BigInt(counter));
      const mac = createHmac("sha1", key).update(message).digest();
      const offset = mac[19]! & 0x0f;
      const value = mac.readUInt32BE(offset) & 0x7fffffff;
      output.push(
        `hotp=${digits < 6 || digits > 9 ? -1 : value % 10 ** digits}`,
      );
    }
    return {
      imports: [
        'import [Hash] from "std/hash.bpl";',
        'import [Otp] from "std/otp.bpl";',
      ],
      code,
      output,
    };
  };

  const pathBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const part = () =>
      pick(["a", "bc", "d.txt", ".hid", "e.tar.gz", "f.", "..", "."]);
    const path = (absolute: boolean, parts = int(1, 5)) =>
      (absolute ? "/" : "") +
      Array.from({ length: parts }, part).join("/") +
      (int(0, 3) === 0 ? "/" : "");
    const show = (label: string, expr: string, expected: string) => {
      const name = fresh("p");
      code.push(
        `local ${name}: String = ${expr};`,
        `printf("${label}=[%s]\\n", ${name}.data);`,
      );
      output.push(`${label}=[${expected}]`);
    };
    for (let index = int(3, 8); index > 0; index--) {
      const value = path(int(0, 1) === 0);
      const quoted = literal(value);
      show("dir", `Path.dirname(${quoted})`, posix.dirname(value));
      show("base", `Path.basename(${quoted})`, posix.basename(value));
      show("ext", `Path.extname(${quoted})`, posix.extname(value));
      show(
        "norm",
        `Path.normalize(${quoted})`,
        // Unlike Node, the canonical form has no trailing slash.
        posix.normalize(value).replace(/(?<=.)\/$/, ""),
      );
      code.push(`printf("abs=%d\\n", cast<int>(Path.isAbsolute(${quoted})));`);
      output.push(`abs=${Number(posix.isAbsolute(value))}`);
      const from = path(true);
      const to = path(true);
      show(
        "rel",
        `Path.relative(${literal(from)}, ${literal(to)})`,
        posix.relative(from, to),
      );
    }
    return {
      imports: [
        'import [Path] from "std/path.bpl";',
        'import [String] from "std/string.bpl";',
      ],
      code,
      output,
    };
  };

  const urlBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const encode = (value: string, plus: boolean) =>
      [...Buffer.from(value)]
        .map((byte) => {
          const char = String.fromCharCode(byte);
          if (/[A-Za-z0-9\-_.~]/.test(char)) return char;
          if (plus && byte === 32) return "+";
          return `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
        })
        .join("");
    for (let index = int(2, 6); index > 0; index--) {
      const value = text("aZ09-_.~!*'() %+/&=é€", 24);
      const quoted = literal(value);
      const component = encode(value, false);
      const form = encode(value, true);
      code.push(
        `printf("enc=%s\\n", Url.encodeComponent(${quoted}));`,
        `printf("form=%s\\n", Url.encodeForm(${quoted}));`,
        `printf("dec=%s\\n", Url.decode(${literal(component)}));`,
        `printf("defo=%s\\n", Url.decodeForm(${literal(form)}));`,
      );
      output.push(
        `enc=${component}`,
        `form=${form}`,
        `dec=${value}`,
        `defo=${value}`,
      );
    }
    return {
      imports: ['import [Url] from "std/url.bpl";'],
      code,
      output,
    };
  };

  const utf8Block = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const say = (label: string, expr: string, value: number) => {
      code.push(`printf("${label}=%d\\n", cast<int>(${expr}));`);
      output.push(`${label}=${value}`);
    };
    for (let index = int(2, 5); index > 0; index--) {
      const points = Array.from({ length: int(0, 10) }, () =>
        pick([
          int(1, 0x7f),
          int(0x80, 0x7ff),
          int(0x800, 0xd7ff),
          int(0xe000, 0xffff),
          int(0x10000, 0x10ffff),
        ]),
      ).filter((point) => point !== 34 && point !== 92 && point >= 32);
      const value = String.fromCodePoint(...points);
      const quoted = literal(value);
      const bytes = Buffer.byteLength(value);
      say("bytes", `UTF8.byteLength(${quoted})`, bytes);
      say("count", `UTF8.codepointCount(${quoted})`, points.length);
      say("valid", `UTF8.isValid(${quoted})`, 1);
      say(
        "ascii",
        `UTF8.isAsciiString(${quoted})`,
        Number(points.every((point) => point < 0x80)),
      );
      const list = fresh("u");
      code.push(`local ${list}: Array<u32> = UTF8.toCodepoints(${quoted});`);
      say("n", `${list}.len()`, points.length);
      let at = 0;
      points.forEach((point, position) => {
        say("cp", `${list}.get(${position})`, point);
        say("at", `UTF8.decodeCodepoint(${quoted}, ${at})`, point);
        at += Buffer.byteLength(String.fromCodePoint(point));
      });
      for (const point of points) {
        const buffer = fresh("b");
        const written = fresh("w");
        const encoded = Buffer.from(String.fromCodePoint(point));
        code.push(
          `local ${buffer}: u8[5];`,
          `local ${written}: int = UTF8.encodeCodepoint(cast<u32>(${point}), &${buffer}[0]);`,
          `printf("enc=%d:", ${written});`,
          `loop (local i: int = 0; i < ${written}; i = i + 1) { printf("%02x", cast<int>(${buffer}[i])); }`,
          `printf("\\n");`,
        );
        output.push(`enc=${encoded.length}:${encoded.toString("hex")}`);
      }
    }
    // Byte sequences near every rule of well-formed UTF-8.
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (let index = int(4, 12); index > 0; index--) {
      const bytes = Array.from({ length: int(1, 6) }, () =>
        pick([
          int(0x41, 0x5a),
          int(0x80, 0xbf),
          0xa0,
          0x8f,
          0x90,
          int(0xc0, 0xc2),
          int(0xc3, 0xdf),
          0xe0,
          0xed,
          0xef,
          0xf0,
          0xf4,
          0xf5,
          0xff,
        ]),
      );
      const source = bytes
        .map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`)
        .join("");
      let valid = 1;
      try {
        decoder.decode(Buffer.from(bytes));
      } catch {
        valid = 0;
      }
      say("raw", `UTF8.isValid("${source}")`, valid);
    }
    return {
      imports: [
        'import [UTF8] from "std/utf8.bpl";',
        'import [Array] from "std/array.bpl";',
      ],
      code,
      output,
    };
  };

  const jsonBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const scalar = (): unknown =>
      pick([
        () => int(-999, 999),
        () => true,
        () => false,
        () => null,
        () => text('ab {}[],:"\\/', 8),
      ])();
    const value = (depth: number): unknown => {
      const shape = depth <= 0 ? 0 : int(0, 3);
      if (shape === 1) {
        return Array.from({ length: int(0, 4) }, () => value(depth - 1));
      }
      if (shape === 2) {
        const object: Record<string, unknown> = {};
        for (let index = int(0, 4); index > 0; index--) {
          object[`k${text("abc", 2)}`] = value(depth - 1);
        }
        return object;
      }
      return scalar();
    };
    const gap = () => pick(["", "", " ", "\\t", "  "]);
    // JSON source text with arbitrary insignificant whitespace.
    const spaced = (item: unknown): string => {
      if (Array.isArray(item)) {
        return `[${gap()}${item.map((entry) => `${gap()}${spaced(entry)}${gap()}`).join(",")}${gap()}]`;
      }
      if (item !== null && typeof item === "object") {
        const fields = Object.entries(item).map(
          ([key, entry]) =>
            `${gap()}${JSON.stringify(key)}${gap()}:${gap()}${spaced(entry)}${gap()}`,
        );
        return `{${gap()}${fields.join(",")}${gap()}}`;
      }
      return JSON.stringify(item);
    };
    // The text goes straight into a string literal; `\t` above already is one.
    const quote = (source: string) =>
      `"${source.replace(/\\(?!t)/g, "\\\\").replace(/"/g, '\\"')}"`;
    for (let index = int(2, 5); index > 0; index--) {
      const item = value(3);
      const source = quote(spaced(item));
      const indent = int(1, 4);
      code.push(
        `printf("min=%s\\n", JSON.minify(${source}));`,
        `printf("pretty=%s\\n", JSON.pretty(${source}, ${indent}));`,
      );
      output.push(`min=${JSON.stringify(item)}`);
      expectLines(output, "pretty", JSON.stringify(item, null, indent));
    }
    return { imports: ['import [JSON] from "std/json.bpl";'], code, output };
  };

  const regexBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const atom = (depth: number): string =>
      pick([
        () => pick(["a", "b", "c", "1"]),
        () => ".",
        () => "\\d",
        () => pick(["[ab]", "[^a]", "[a-c]", "[0-9b]"]),
        () => (depth > 0 ? `(${alternation(depth - 1)})` : "a"),
      ])();
    const repeated = (depth: number): string =>
      atom(depth) +
      pick([
        "",
        "",
        "",
        "*",
        "+",
        "?",
        `{${int(0, 2)}}`,
        `{${int(0, 1)},${int(1, 3)}}`,
      ]);
    const sequence = (depth: number): string =>
      Array.from({ length: int(1, 3) }, () => repeated(depth)).join("");
    const alternation = (depth: number): string =>
      Array.from({ length: int(1, 2) }, () => sequence(depth)).join("|");
    for (let index = int(2, 5); index > 0; index--) {
      const pattern = alternation(2);
      const full = new RegExp(`^(?:${pattern})$`, "s");
      const name = fresh("r");
      code.push(`local ${name}: Regex = Regex.compile(${literal(pattern)});`);
      for (let round = int(2, 5); round > 0; round--) {
        const subject = text("abc1", 10);
        // Leftmost match, then the longest at that position.
        const find = (begin: number): [number, number] | undefined => {
          for (let start = begin; start <= subject.length; start++) {
            for (let end = subject.length; end >= start; end--) {
              if (full.test(subject.slice(start, end))) return [start, end];
            }
          }
          return undefined;
        };
        const matches: [number, number][] = [];
        for (let at = 0; at <= subject.length;) {
          const found = find(at);
          if (!found) break;
          matches.push(found);
          at = found[0] === found[1] ? found[1] + 1 : found[1];
        }
        let replaced = "";
        let first = "";
        let copied = 0;
        matches.forEach(([start, end], position) => {
          replaced += `${subject.slice(copied, start)}#`;
          copied = end;
          if (start === end && start < subject.length) {
            replaced += subject[start];
            copied = start + 1;
          }
          if (position === 0) {
            first = `${replaced}${subject.slice(copied)}`;
          }
        });
        replaced += subject.slice(copied);
        const pieces: string[] = [];
        let previous = 0;
        for (const [start, end] of matches) {
          pieces.push(subject.slice(previous, start));
          previous = end;
        }
        pieces.push(subject.slice(previous));
        const quoted = literal(subject);
        const list = fresh("q");
        code.push(
          `printf("full=%d\\n", cast<int>(${name}.matches(${quoted})));`,
          `printf("some=%d\\n", cast<int>(${name}.contains(${quoted})));`,
          `printf("count=%ld\\n", ${name}.countMatches(${quoted}));`,
          `printf("all=%s\\n", ${name}.replaceAll(${quoted}, "#"));`,
          `printf("one=%s\\n", ${name}.replaceFirst(${quoted}, "#"));`,
          `local ${list}: Array<string> = ${name}.split(${quoted});`,
          `printf("n=%d\\n", ${list}.len());`,
          `loop (local i: int = 0; i < ${list}.len(); i = i + 1) { printf("[%s]", ${list}.get(i)); }`,
          `printf("\\n");`,
        );
        output.push(
          `full=${Number(full.test(subject))}`,
          `some=${Number(matches.length > 0)}`,
          `count=${matches.length}`,
          `all=${replaced}`,
          `one=${matches.length > 0 ? first : subject}`,
          `n=${pieces.length}`,
          pieces.map((piece) => `[${piece}]`).join(""),
        );
      }
      code.push(`${name}.destroy();`);
    }
    return {
      imports: [
        'import [Regex] from "std/regex.bpl";',
        'import [Array] from "std/array.bpl";',
      ],
      code,
      output,
    };
  };

  const dateBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const DAY = 86400000;
    const lastDay = (year: number, month: number) =>
      new Date(Date.UTC(year, month, 0)).getUTCDate();
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const random = () => {
      const year = int(1900, 2100);
      const month = int(1, 12);
      const day = pick([
        1,
        28,
        lastDay(year, month),
        int(1, lastDay(year, month)),
      ]);
      return { year, month, day, ms: Date.UTC(year, month - 1, day) };
    };
    const shift = (
      from: { year: number; month: number; day: number },
      months: number,
    ) => {
      const total = from.year * 12 + from.month - 1 + months;
      const year = Math.floor(total / 12);
      const month = total - year * 12 + 1;
      return iso(
        Date.UTC(year, month - 1, Math.min(from.day, lastDay(year, month))),
      );
    };
    const isoWeek = (ms: number) => {
      const weekday = (new Date(ms).getUTCDay() + 6) % 7;
      const thursday = new Date(ms + (3 - weekday) * DAY);
      const start = Date.UTC(thursday.getUTCFullYear(), 0, 1);
      return Math.floor((thursday.getTime() - start) / (7 * DAY)) + 1;
    };
    const say = (label: string, expr: string, value: number) => {
      code.push(`printf("${label}=%ld\\n", cast<long>(${expr}));`);
      output.push(`${label}=${value}`);
    };
    for (let index = int(3, 8); index > 0; index--) {
      const date = random();
      const other = random();
      const a = fresh("d");
      const b = fresh("d");
      code.push(
        `local ${a}: Date = Date.new(${date.year}, ${date.month}, ${date.day});`,
        `local ${b}: Date = Date.new(${other.year}, ${other.month}, ${other.day});`,
        `printf("fmt=%s\\n", ${a}.format());`,
      );
      output.push(`fmt=${iso(date.ms)}`);
      const startOfYear = Date.UTC(date.year, 0, 1);
      say("ts", `${a}.toTimestamp()`, date.ms / 1000);
      say("doy", `${a}.dayOfYear()`, (date.ms - startOfYear) / DAY + 1);
      say("dow", `${a}.dayOfWeek()`, new Date(date.ms).getUTCDay());
      say("week", `${a}.weekOfYear()`, isoWeek(date.ms));
      say("dim", `${a}.daysInMonth()`, lastDay(date.year, date.month));
      say("leap", `${a}.isLeapYear()`, Number(lastDay(date.year, 2) === 29));
      say("diff", `${a}.diffDays(&${b})`, (date.ms - other.ms) / DAY);
      say("cmp", `${a}.compare(&${b})`, Math.sign(date.ms - other.ms));
      const moved = [
        ["add", "addDays", int(-40000, 40000), 0],
        ["mon", "addMonths", int(-600, 600), 1],
        ["yr", "addYears", int(-50, 50), 12],
      ] as const;
      for (const [label, method, amount, unit] of moved) {
        const result = fresh("d");
        code.push(
          `local ${result}: Date = ${a}.${method}(${amount});`,
          `printf("${label}=%s\\n", ${result}.format());`,
        );
        output.push(
          `${label}=${unit === 0 ? iso(date.ms + amount * DAY) : shift(date, amount * unit)}`,
        );
      }
      const back = fresh("d");
      code.push(
        `local ${back}: Date = Date.fromTimestamp(${date.ms / 1000 + int(0, 86399)});`,
        `printf("from=%s\\n", ${back}.format());`,
      );
      output.push(`from=${iso(date.ms)}`);
      // Parsing accepts exactly the dates that exist.
      const year = int(1900, 2100);
      const month = int(1, 13);
      const day = int(1, 31);
      const textual = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const parsed = fresh("d");
      code.push(`local ${parsed}: Date = Date.new(1, 1, 1);`);
      say(
        "parse",
        `Date.tryParse("${textual}", &${parsed})`,
        Number(month <= 12 && day <= lastDay(year, month)),
      );
      code.push(`${parsed}.isValid();`);
    }
    return { imports: ['import [Date] from "std/date.bpl";'], code, output };
  };

  const algorithmBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const items = Array.from({ length: int(1, 14) }, () => int(-9, 9));
    const fill = (name: string, values: number[]) => {
      code.push(`local ${name}: Array<int> = Array<int>.new(${int(1, 4)});`);
      for (const value of values) code.push(`${name}.push(${value});`);
    };
    const show = (label: string, name: string, values: number[]) => {
      code.push(
        `printf("${label}=");`,
        `loop (local i: int = 0; i < ${name}.len(); i = i + 1) { printf("%d,", ${name}.get(i)); }`,
        `printf("\\n");`,
      );
      output.push(`${label}=${values.map((value) => `${value},`).join("")}`);
    };
    const say = (label: string, expr: string, value: number) => {
      code.push(`printf("${label}=%ld\\n", cast<long>(${expr}));`);
      output.push(`${label}=${value}`);
    };
    const ascending = [...items].sort((a, b) => a - b);
    const a = fresh("a");
    fill(a, items);
    say(
      "sum",
      `Algorithm.sum(&${a})`,
      items.reduce((x, y) => x + y, 0),
    );
    say("min", `Algorithm.min(&${a})`, ascending[0]!);
    say("max", `Algorithm.max(&${a})`, ascending.at(-1)!);
    const needle = int(-9, 9);
    say(
      "count",
      `Algorithm.count(&${a}, ${needle})`,
      items.filter((value) => value === needle).length,
    );
    say(
      "sorted",
      `Algorithm.isSorted(&${a})`,
      Number(items.every((value, i) => i === 0 || items[i - 1]! <= value)),
    );
    const distinct = fresh("a");
    code.push(`local ${distinct}: Array<int> = Algorithm.unique(&${a});`);
    const uniqueItems = [...new Set(items)];
    show("unique", distinct, uniqueItems);
    const merged = fresh("a");
    code.push(
      `local ${merged}: Array<int> = Algorithm.merge(&${a}, &${distinct});`,
    );
    show("merge", merged, [...items, ...uniqueItems]);
    say(
      "eq",
      `Algorithm.equals(&${a}, &${distinct})`,
      Number(items.length === uniqueItems.length),
    );
    code.push(`Algorithm.reverse(&${a});`);
    show("rev", a, [...items].reverse());
    const sort = pick([
      [".sortAsc", ascending],
      [".quickSort", ascending],
      [".sortDesc", [...ascending].reverse()],
    ] as const);
    code.push(`Algorithm${sort[0]}(&${a});`);
    show("sort", a, [...sort[1]]);
    const sortedUnique = [...new Set(ascending)];
    const b = fresh("a");
    fill(b, sortedUnique);
    for (const target of [-10, 10, ...sortedUnique]) {
      say(
        "bs",
        `Algorithm.binarySearch(&${b}, ${target})`,
        sortedUnique.indexOf(target),
      );
    }

    // Population statistics of the same data, read through a raw array.
    const data = fresh("v");
    code.push(`local ${data}: int[${items.length}] = [${items.join(", ")}];`);
    const float = (label: string, method: string, value: number) => {
      code.push(
        `printf("${label}=%.6f\\n", Stats.${method}(&${data}[0], ${items.length}));`,
      );
      output.push(`${label}=${value.toFixed(6)}`);
    };
    const mean = items.reduce((x, y) => x + y, 0) / items.length;
    const variance =
      items.reduce((x, y) => x + (y - mean) * (y - mean), 0) / items.length;
    float("mean", "mean", mean);
    float("var", "variance", variance);
    float("sd", "stddev", Math.sqrt(variance));
    const middle = Math.floor(items.length / 2);
    float(
      "med",
      "median",
      items.length % 2 === 1
        ? ascending[middle]!
        : (ascending[middle - 1]! + ascending[middle]!) / 2,
    );
    const occurrences = (value: number) =>
      items.filter((other) => other === value).length;
    // `median` above sorted the data in place, and the first mode found wins.
    const mode = ascending.reduce(
      (best, value) => (occurrences(value) > occurrences(best) ? value : best),
      ascending[0]!,
    );
    say("mode", `Stats.mode(&${data}[0], ${items.length})`, mode);
    say(
      "range",
      `Stats.range(&${data}[0], ${items.length})`,
      ascending.at(-1)! - ascending[0]!,
    );

    // A stack against an array model.
    const stack = fresh("st");
    code.push(`local ${stack}: Stack<int> = Stack<int>.new(${int(0, 3)});`);
    const model: number[] = [];
    for (let index = int(10, 40); index > 0; index--) {
      switch (int(0, 3)) {
        case 0: {
          code.push(`printf("pop=%d\\n", ${optionValue(`${stack}.pop()`)});`);
          output.push(`pop=${model.pop() ?? NONE}`);
          break;
        }
        case 1:
          code.push(`printf("top=%d\\n", ${optionValue(`${stack}.peek()`)});`);
          output.push(`top=${model.at(-1) ?? NONE}`);
          break;
        default: {
          const value = int(-50, 50);
          code.push(`${stack}.push(${value});`);
          model.push(value);
        }
      }
    }
    say("size", `${stack}.size()`, model.length);
    say("empty", `${stack}.isEmpty()`, Number(model.length === 0));
    return {
      imports: [
        'import [Algorithm] from "std/algorithm.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [Option] from "std/option.bpl";',
        'import [Stack] from "std/stack.bpl";',
        'import [Stats] from "std/stats.bpl";',
      ],
      code,
      output,
    };
  };

  const textToolsBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const say = (label: string, expr: string, value: number) => {
      code.push(`printf("${label}=%d\\n", cast<int>(${expr}));`);
      output.push(`${label}=${value}`);
    };
    const showOwned = (label: string, expr: string, value: string) => {
      const name = fresh("s");
      code.push(
        `local ${name}: String = ${expr};`,
        `printf("${label}=[%s]\\n", ${name}.data);`,
      );
      output.push(`${label}=[${value}]`);
    };
    for (let index = int(2, 5); index > 0; index--) {
      const value = text("ab  c", 14);
      const part = text("ab", 2);
      const quoted = literal(value);
      say(
        "starts",
        `StringUtils.startsWith(${quoted}, "${part}")`,
        Number(value.startsWith(part)),
      );
      say(
        "ends",
        `StringUtils.endsWith(${quoted}, "${part}")`,
        Number(value.endsWith(part)),
      );
      say("find", `StringUtils.find(${quoted}, 'b')`, value.indexOf("b"));
      const from = int(0, value.length);
      if (part.length > 0) {
        say(
          "search",
          `StringUtils.findString(${quoted}, "${part}", ${from})`,
          value.indexOf(part, from),
        );
        const replacement = text("xy", 3);
        showOwned(
          "repl",
          `StringUtils.replace(${quoted}, "${part}", "${replacement}")`,
          value.split(part).join(replacement),
        );
      }
      showOwned(
        "trim",
        `StringUtils.trim(${quoted})`,
        value.replace(/^ +| +$/g, ""),
      );
      showOwned(
        "swap",
        `StringUtils.replaceChar(${quoted}, 'a', 'z')`,
        value.replaceAll("a", "z"),
      );
    }
    const list = fresh("j");
    const parts = Array.from({ length: int(0, 5) }, () => text("ab", 3));
    code.push(`local ${list}: Array<string> = Array<string>.new(1);`);
    for (const part of parts) code.push(`${list}.push("${part}");`);
    code.push(`printf("join=%s\\n", StringUtils.join(&${list}, "--"));`);
    output.push(`join=${parts.join("--")}`);

    const builder = fresh("sb");
    code.push(
      `local ${builder}: StringBuilder = StringBuilder.new(${int(1, 8)});`,
    );
    let built = "";
    for (let index = int(5, 30); index > 0; index--) {
      switch (int(0, 5)) {
        case 0: {
          const piece = text("ab c", 40);
          code.push(`${builder}.append("${piece}");`);
          built += piece;
          break;
        }
        case 1: {
          const code_ = int(97, 122);
          code.push(`${builder}.appendChar(cast<char>(${code_}));`);
          built += String.fromCharCode(code_);
          break;
        }
        case 2: {
          const value = pick([0, -1, 2147483647, -2147483648, int(-999, 999)]);
          code.push(
            `${builder}.appendInt(${value === -2147483648 ? "cast<int>(-2147483648)" : value});`,
          );
          built += String(value);
          break;
        }
        case 3: {
          const value = pick([5000000000, -5000000000, int(-999, 999)]);
          code.push(`${builder}.appendLong(cast<long>(${value}));`);
          built += String(value);
          break;
        }
        case 4: {
          const value = int(0, 1) === 0;
          code.push(`${builder}.appendBool(${value});`);
          built += String(value);
          break;
        }
        default: {
          // Eighths need three places, so no digit is an exact rounding tie
          // (`toFixed` and C's `%f` round those differently).
          const value = int(-5000, 5000) / 8;
          const decimals = int(3, 6);
          code.push(
            `${builder}.appendFixed(${value.toFixed(3)}, ${decimals});`,
          );
          built += value.toFixed(decimals);
        }
      }
      if (int(0, 14) === 0) {
        code.push(`${builder}.clear();`);
        built = "";
      }
    }
    say("len", `${builder}.len()`, Buffer.byteLength(built));
    code.push(`printf("built=[%s]\\n", ${builder}.toString());`);
    output.push(`built=[${built}]`);
    code.push(`${builder}.destroy();`);

    for (const [method, test] of [
      ["isDigit", /[0-9]/],
      ["isHexDigit", /[0-9a-fA-F]/],
      ["isAlpha", /[a-zA-Z]/],
      ["isAlphaNumeric", /[a-zA-Z0-9]/],
      ["isWhitespace", /[ \t\r\n]/],
    ] as const) {
      const byte = int(1, 127);
      say(
        method,
        `CharUtils.${method}(cast<char>(${byte}))`,
        Number(test.test(String.fromCharCode(byte))),
      );
    }
    const byte = int(1, 127);
    const letter = String.fromCharCode(byte);
    say(
      "lower",
      `CharUtils.toLower(cast<char>(${byte}))`,
      /[A-Z]/.test(letter) ? byte + 32 : byte,
    );
    say(
      "upper",
      `CharUtils.toUpper(cast<char>(${byte}))`,
      /[a-z]/.test(letter) ? byte - 32 : byte,
    );
    return {
      imports: [
        'import [StringUtils] from "std/string_utils.bpl";',
        'import [StringBuilder] from "std/string_builder.bpl";',
        'import [CharUtils] from "std/char_utils.bpl";',
        'import [String] from "std/string.bpl";',
        'import [Array] from "std/array.bpl";',
      ],
      code,
      output,
    };
  };

  /** A struct value with its expected JSON text and C layout. */
  interface Reflected {
    type: string;
    expr: string;
    json: string;
    /** Undefined when the type's size is not modelled (`Array<int>`). */
    size?: number;
    align: number;
  }

  const reflectionBlock = (): Block => {
    const declarations: string[] = [];
    const code: string[] = [];
    const output: string[] = [];
    const integer = (type: string, size: number, values: string[]) => {
      const value = pick(values);
      return { type, expr: value, json: value, size, align: size };
    };
    const small = () => String(int(-99, 99));
    const stringField = (): Reflected => {
      const value = text('ab "\\\n\t/é', 8);
      const expr = value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\t/g, "\\t");
      return {
        type: "string",
        expr: `"${expr}"`,
        json: JSON.stringify(value),
        size: 8,
        align: 8,
      };
    };
    const scalar = (): Reflected =>
      pick([
        () => integer("int", 4, ["-2147483648", "2147483647", small()]),
        () =>
          integer("long", 8, [
            "9223372036854775807",
            "-9223372036854775807",
            small(),
          ]),
        () => integer("i8", 1, ["-128", "127", small()]),
        () => integer("i16", 2, ["-32768", "32767", small()]),
        () => integer("u8", 1, ["0", "255", String(int(0, 99))]),
        () => integer("u16", 2, ["0", "65535", String(int(0, 99))]),
        () => integer("u32", 4, ["0", "4294967295", String(int(0, 99))]),
        () =>
          integer("ulong", 8, [
            "0",
            "18446744073709551615",
            String(int(0, 99)),
          ]),
        () => {
          const value = String(int(0, 1) === 0);
          return { type: "bool", expr: value, json: value, size: 1, align: 1 };
        },
        () => {
          const value = (int(-800, 800) * 2 + 1) / 16;
          return {
            type: "double",
            expr: String(value),
            json: String(value),
            size: 8,
            align: 8,
          };
        },
        () => {
          // Sixteenths are exact in binary32; JSON prints them with "%.9g".
          const value = (int(-800, 800) * 2 + 1) / 16;
          return {
            type: "f32",
            expr: `cast<f32>(${value})`,
            json: String(Number(value.toPrecision(9))),
            size: 4,
            align: 4,
          };
        },
        stringField,
      ])();
    const field = (depth: number): Reflected => {
      switch (int(0, 8)) {
        case 0:
          return depth > 0 ? structure(depth - 1) : scalar();
        case 1: {
          const length = int(1, 3);
          const values = Array.from({ length }, small);
          return {
            type: `int[${length}]`,
            expr: `[${values.join(", ")}]`,
            json: `[${values.join(", ")}]`,
            size: 4 * length,
            align: 4,
          };
        }
        case 2: {
          if (int(0, 1) === 0) {
            return {
              type: "*int",
              expr: "nullptr",
              json: "null",
              size: 8,
              align: 8,
            };
          }
          const name = fresh("target");
          const value = small();
          code.push(`local ${name}: int = ${value};`);
          return {
            type: "*int",
            expr: `&${name}`,
            json: value,
            size: 8,
            align: 8,
          };
        }
        case 3: {
          const name = fresh("list");
          const values = Array.from({ length: int(0, 3) }, small);
          code.push(`local ${name}: Array<int> = Array<int>.new(1);`);
          for (const value of values) code.push(`${name}.push(${value});`);
          return {
            type: "Array<int>",
            expr: name,
            json: `[${values.join(", ")}]`,
            align: 8,
          };
        }
        default:
          return scalar();
      }
    };
    const layouts: {
      name: string;
      fields: string[];
      offsets: (number | undefined)[];
      size?: number;
      method: boolean;
      json: string;
      expr: string;
      entries: string[];
    }[] = [];
    function structure(depth: number): Reflected {
      const name = fresh("Reflected");
      const method = int(0, 3) === 0;
      const members = Array.from({ length: int(1, 6) }, () => field(depth));
      const names = members.map((_, index) => `f${index}`);
      let offset: number | undefined = method ? 8 : 0;
      let align = method ? 8 : 1;
      const offsets = members.map((member) => {
        align = Math.max(align, member.align);
        if (offset === undefined) return undefined;
        const at = Math.ceil(offset / member.align) * member.align;
        offset = member.size === undefined ? undefined : at + member.size;
        return at;
      });
      const size =
        offset === undefined ? undefined : Math.ceil(offset / align) * align;
      declarations.push(
        [
          `struct ${name} {`,
          ...members.map((member, index) => `    f${index}: ${member.type},`),
          ...(method
            ? [`    frame tag(this: *${name}) ret int { return 7; }`]
            : []),
          "}",
        ].join("\n"),
      );
      const entries = members.map(
        (member, index) => `"f${index}": ${member.json}`,
      );
      const json = `{${entries.join(", ")}}`;
      const expr = `${name} { ${members
        .map((member, index) => `f${index}: ${member.expr}`)
        .join(", ")} }`;
      layouts.push({
        name,
        fields: names,
        offsets,
        size,
        method,
        json,
        expr,
        entries,
      });
      return { type: name, expr, json, size, align };
    }

    structure(int(0, 2));
    const root = layouts.at(-1)!;
    const value = fresh("v");
    code.push(
      `local ${value}: ${root.name} = ${root.expr};`,
      `local ${value}j: String = JSON.stringify<${root.name}>(&${value});`,
      `printf("json=%s\\n", ${value}j.toString());`,
      `${value}j.destroy();`,
    );
    output.push(`json=${root.json}`);

    // The same object in another key order, with keys the struct lacks.
    const shuffled = [...root.entries];
    for (let index = shuffled.length - 1; index > 0; index--) {
      const other = int(0, index);
      [shuffled[index], shuffled[other]] = [shuffled[other]!, shuffled[index]!];
    }
    shuffled.splice(
      int(0, shuffled.length),
      0,
      `"unknown": ${pick(['[1, {"a": "}"}]', '{"b": []}', "null", '"]"'])}`,
    );
    const parsed = fresh("p");
    code.push(
      `local ${parsed}: *${root.name} = JSON.parse<${root.name}>(${literal(`{${shuffled.join(", ")}}`)});`,
      `if (${parsed} == nullptr) { printf("back=null\\n"); } else {`,
      `    local ${parsed}j: String = JSON.stringify<${root.name}>(${parsed});`,
      `    printf("back=%s\\n", ${parsed}j.toString());`,
      `    ${parsed}j.destroy();`,
      ...(root.method ? [`    printf("tag=%d\\n", ${parsed}.tag());`] : []),
      `    JSON.free<${root.name}>(${parsed});`,
      "}",
    );
    output.push(`back=${root.json}`);
    if (root.method) output.push("tag=7");

    // Reflection metadata agrees with the C layout and with the compiler.
    for (const layout of layouts) {
      const info = fresh("info");
      code.push(
        `local ${info}: *TypeInfo = typeof<${layout.name}>();`,
        `printf("type=%s %d %d\\n", ${info}.name, ${info}.num_fields, cast<int>(${info}.kind));`,
        `printf("same=%d\\n", cast<int>(${info}.size == cast<ulong>(sizeof(${layout.name}))));`,
      );
      output.push(`type=${layout.name} ${layout.fields.length} 1`, "same=1");
      if (layout.size !== undefined) {
        code.push(`printf("size=%d\\n", cast<int>(${info}.size));`);
        output.push(`size=${layout.size}`);
      }
      layout.fields.forEach((field, index) => {
        code.push(
          `printf("${field}=%s %d\\n", ${info}.fields[${index}].name, cast<int>(${info}.fields[${index}].offset == cast<ulong>(offsetof(${layout.name}, ${field}))));`,
        );
        output.push(`${field}=${field} 1`);
        const at = layout.offsets[index];
        if (at !== undefined) {
          code.push(
            `printf("at=%d\\n", cast<int>(offsetof(${layout.name}, ${field})));`,
          );
          output.push(`at=${at}`);
        }
      });
    }
    return {
      declarations,
      imports: [
        'import [JSON] from "std/json.bpl";',
        'import [String] from "std/string.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [TypeInfo] from "std/reflection.bpl";',
      ],
      code,
      output,
    };
  };

  /** Prints the length and an order-sensitive sum of an `Array<int>`. */
  const reportKeys = (
    code: string[],
    output: string[],
    label: string,
    expr: string,
    keys: readonly number[],
  ) => {
    const list = fresh("keys");
    code.push(
      `local ${list}: Array<int> = ${expr};`,
      `local sum${list}: int = 0;`,
      `loop (local i: int = 0; i < ${list}.length; i = i + 1) { sum${list} = sum${list} + (i + 1) * ${list}.get(i); }`,
      `printf("${label}=%d %d\\n", ${list}.length, sum${list});`,
      `${list}.destroy();`,
    );
    output.push(
      `${label}=${keys.length} ${keys.reduce((sum, key, i) => sum + (i + 1) * key, 0)}`,
    );
  };

  const treeMapBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const name = fresh("tm");
    code.push(
      `local ${name}: TreeMap<int, int> = TreeMap<int, int>.new(compareInts);`,
    );
    const model = new Map<number, number>();
    const sorted = () => [...model.keys()].sort((a, b) => a - b);
    const option = (label: string, expr: string, value: number | undefined) => {
      code.push(`printf("${label}=%d\\n", ${optionValue(expr)});`);
      output.push(`${label}=${value ?? NONE}`);
    };
    for (let index = int(20, 70); index > 0; index--) {
      const key = int(-30, 60);
      switch (int(0, 9)) {
        case 0:
        case 1:
        case 2: {
          const value = int(-99, 99);
          code.push(
            `printf("put=%d\\n", cast<int>(${name}.put(${key}, ${value})));`,
          );
          output.push(`put=${Number(!model.has(key))}`);
          model.set(key, value);
          break;
        }
        case 3:
          option("get", `${name}.get(${key})`, model.get(key));
          break;
        case 4:
          code.push(`printf("rm=%d\\n", cast<int>(${name}.remove(${key})));`);
          output.push(`rm=${Number(model.delete(key))}`);
          break;
        case 5:
          option(
            "floor",
            `${name}.floorKey(${key})`,
            sorted()
              .filter((k) => k <= key)
              .at(-1),
          );
          break;
        case 6:
          option(
            "ceil",
            `${name}.ceilingKey(${key})`,
            sorted().find((k) => k >= key),
          );
          break;
        case 7:
          option("min", `${name}.minKey()`, sorted()[0]);
          option("max", `${name}.maxKey()`, sorted().at(-1));
          break;
        case 8: {
          const high = key + int(0, 40);
          reportKeys(
            code,
            output,
            "range",
            `${name}.keysInRange(${key}, ${high})`,
            sorted().filter((k) => k >= key && k < high),
          );
          break;
        }
        default:
          code.push(
            `printf("len=%d %d\\n", ${name}.len(), cast<int>(${name}.getOr(${key}, 777)));`,
          );
          output.push(`len=${model.size} ${model.get(key) ?? 777}`);
          break;
      }
    }
    reportKeys(code, output, "keys", `${name}.keys()`, sorted());
    reportKeys(
      code,
      output,
      "values",
      `${name}.values()`,
      sorted().map((k) => model.get(k)!),
    );
    // An AVL tree of n nodes is at most about 1.44 log2(n + 2) high.
    code.push(
      `printf("height=%d\\n", ${name}.height() <= ${Math.floor(1.45 * Math.log2(model.size + 2)) + 1} ? 1 : 0);`,
      `${name}.destroy();`,
    );
    output.push("height=1");
    return {
      imports: [
        'import [TreeMap], compareInts from "std/tree_map.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  const lruBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const name = fresh("lru");
    const capacity = int(1, 6);
    code.push(
      `local ${name}: LruCache<int, int> = LruCache<int, int>.new(${capacity});`,
    );
    // A JavaScript Map keeps insertion order: its first key is the oldest.
    const model = new Map<number, number>();
    const touch = (key: number) => {
      const value = model.get(key)!;
      model.delete(key);
      model.set(key, value);
    };
    for (let index = int(20, 60); index > 0; index--) {
      const key = int(0, 12);
      switch (int(0, 7)) {
        case 0:
        case 1:
        case 2: {
          const value = int(-99, 99);
          let evicted = false;
          if (model.has(key)) {
            model.set(key, value);
            touch(key);
          } else {
            if (model.size === capacity) {
              model.delete(model.keys().next().value!);
              evicted = true;
            }
            model.set(key, value);
          }
          code.push(
            `printf("put=%d\\n", cast<int>(${name}.put(${key}, ${value})));`,
          );
          output.push(`put=${Number(evicted)}`);
          break;
        }
        case 3:
          code.push(
            `printf("get=%d\\n", ${optionValue(`${name}.get(${key})`)});`,
          );
          output.push(`get=${model.get(key) ?? NONE}`);
          if (model.has(key)) touch(key);
          break;
        case 4:
          code.push(
            `printf("peek=%d\\n", ${optionValue(`${name}.peek(${key})`)});`,
          );
          output.push(`peek=${model.get(key) ?? NONE}`);
          break;
        case 5:
          code.push(`printf("rm=%d\\n", cast<int>(${name}.remove(${key})));`);
          output.push(`rm=${Number(model.delete(key))}`);
          break;
        case 6:
          code.push(
            `printf("old=%d\\n", ${optionValue(`${name}.oldestKey()`)});`,
          );
          output.push(`old=${model.keys().next().value ?? NONE}`);
          break;
        default:
          code.push(
            `printf("len=%d %d\\n", ${name}.len(), cast<int>(${name}.has(${key})));`,
          );
          output.push(`len=${model.size} ${Number(model.has(key))}`);
          break;
      }
    }
    reportKeys(
      code,
      output,
      "recency",
      `${name}.keysByRecency()`,
      [...model.keys()].reverse(),
    );
    code.push(`${name}.destroy();`);
    return {
      imports: [
        'import [LruCache] from "std/lru_cache.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/ring_buffer` against a bounded JavaScript array. */
  const ringBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const name = fresh("rb");
    const capacity = int(1, 6);
    code.push(
      `local ${name}: RingBuffer<int> = RingBuffer<int>.new(${capacity});`,
    );
    const model: number[] = [];
    const option = (label: string, expr: string, value: number | undefined) => {
      code.push(`printf("${label}=%d\\n", ${optionValue(expr)});`);
      output.push(`${label}=${value ?? NONE}`);
    };
    for (let index = int(20, 60); index > 0; index--) {
      const value = int(-99, 99);
      switch (int(0, 9)) {
        case 0:
        case 1: {
          const room = model.length < capacity;
          if (room) model.push(value);
          code.push(`printf("push=%d\\n", cast<int>(${name}.push(${value})));`);
          output.push(`push=${Number(room)}`);
          break;
        }
        case 2: {
          const room = model.length < capacity;
          if (room) model.unshift(value);
          code.push(
            `printf("front+=%d\\n", cast<int>(${name}.pushFront(${value})));`,
          );
          output.push(`front+=${Number(room)}`);
          break;
        }
        case 3: {
          const dropped = model.length < capacity ? undefined : model.shift();
          model.push(value);
          option("over", `${name}.pushOverwrite(${value})`, dropped);
          break;
        }
        case 4:
          option("pop", `${name}.pop()`, model.shift());
          break;
        case 5:
          option("popb", `${name}.popBack()`, model.pop());
          break;
        case 6:
          option("front", `${name}.front()`, model[0]);
          option("back", `${name}.back()`, model[model.length - 1]);
          break;
        case 7:
          if (model.length > 0) {
            const slot = int(0, model.length - 1);
            model[slot] = value;
            code.push(
              `${name}.set(${slot}, ${value});`,
              `printf("at=%d\\n", ${name}.get(${slot}));`,
            );
            output.push(`at=${value}`);
          } else {
            code.push(
              `try { ${name}.get(0); printf("get=ok\\n"); } catch { printf("get=throw\\n"); }`,
            );
            output.push("get=throw");
          }
          break;
        case 8:
          if (int(0, 5) === 0) {
            model.length = 0;
            code.push(`${name}.clear();`);
          }
          code.push(
            `printf("len=%d %d %d\\n", ${name}.len(), cast<int>(${name}.isEmpty()), cast<int>(${name}.isFull()));`,
          );
          output.push(
            `len=${model.length} ${Number(model.length === 0)} ${Number(model.length === capacity)}`,
          );
          break;
        default: {
          const sum = fresh("s");
          const iterator = fresh("it");
          code.push(
            `local ${sum}: int = 0;`,
            `local ${iterator}: RingBufferIterator<int> = ${name}.iterator();`,
            `loop { local n: int = ${optionValue(`${iterator}.next()`)}; if (n == ${NONE}) { break; } ${sum} = (${sum} * 3 + n) % 1000003; }`,
            `printf("iter=%d\\n", ${sum});`,
          );
          output.push(
            `iter=${model.reduce((s, v) => (s * 3 + v) % 1000003, 0)}`,
          );
          break;
        }
      }
    }
    reportKeys(code, output, "ring", `${name}.toArray()`, model);
    code.push(`${name}.destroy();`);
    return {
      imports: [
        'import [RingBuffer], [RingBufferIterator] from "std/ring_buffer.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/union_find` against explicit sets. */
  const unionFindBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const name = fresh("uf");
    const count = int(1, 16);
    code.push(`local ${name}: UnionFind = UnionFind.new(${count});`);
    const label = Array.from({ length: count }, (_, i) => i);
    const size = (x: number) => label.filter((l) => l === label[x]).length;
    for (let index = int(10, 40); index > 0; index--) {
      const a = int(0, count - 1);
      const b = int(0, count - 1);
      switch (int(0, 3)) {
        case 0:
        case 1: {
          const joined = label[a] !== label[b];
          if (joined) {
            const from = label[b]!;
            for (let i = 0; i < count; i++) {
              if (label[i] === from) label[i] = label[a]!;
            }
          }
          code.push(
            `printf("union=%d\\n", cast<int>(${name}.union(${a}, ${b})));`,
          );
          output.push(`union=${Number(joined)}`);
          break;
        }
        case 2:
          code.push(
            `printf("conn=%d\\n", cast<int>(${name}.connected(${a}, ${b})));`,
          );
          output.push(`conn=${Number(label[a] === label[b])}`);
          break;
        default:
          code.push(
            `printf("size=%d %d %d\\n", ${name}.setSize(${a}), ${name}.setCount(), ${name}.len());`,
          );
          output.push(`size=${size(a)} ${new Set(label).size} ${count}`);
          break;
      }
    }
    code.push(
      `try { ${name}.find(${count}); printf("find=ok\\n"); } catch { printf("find=throw\\n"); }`,
      `${name}.destroy();`,
    );
    output.push("find=throw");
    return {
      imports: ['import [UnionFind] from "std/union_find.bpl";'],
      code,
      output,
    };
  };

  /** `std/trie` against a JavaScript map of keys. */
  const trieBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const name = fresh("tr");
    code.push(`local ${name}: Trie<int> = Trie<int>.new();`);
    const model = new Map<string, number>();
    const word = () => text("abc", 4);
    const keys = (prefix: string) =>
      [...model.keys()].filter((k) => k.startsWith(prefix)).sort(compareBytes);
    for (let index = int(15, 50); index > 0; index--) {
      const key = word();
      switch (int(0, 7)) {
        case 0:
        case 1: {
          const value = int(-99, 99);
          const isNew = !model.has(key);
          model.set(key, value);
          code.push(
            `printf("ins=%d\\n", cast<int>(${name}.insert("${key}", ${value})));`,
          );
          output.push(`ins=${Number(isNew)}`);
          break;
        }
        case 2:
          code.push(
            `printf("get=%d\\n", ${optionValue(`${name}.get("${key}")`)});`,
          );
          output.push(`get=${model.get(key) ?? NONE}`);
          break;
        case 3:
          code.push(`printf("rm=%d\\n", cast<int>(${name}.remove("${key}")));`);
          output.push(`rm=${Number(model.delete(key))}`);
          break;
        case 4:
          code.push(
            `printf("pre=%d %d %d\\n", cast<int>(${name}.has("${key}")), cast<int>(${name}.hasPrefix("${key}")), ${name}.countPrefix("${key}"));`,
          );
          output.push(
            `pre=${Number(model.has(key))} ${Number(keys(key).length > 0)} ${keys(key).length}`,
          );
          break;
        case 5: {
          const probe = text("abc", 7);
          let best = -1;
          for (let i = 0; i <= probe.length; i++) {
            if (model.has(probe.slice(0, i))) best = i;
          }
          code.push(
            `printf("longest=%d\\n", ${name}.longestPrefixOf("${probe}"));`,
          );
          output.push(`longest=${best}`);
          break;
        }
        case 6: {
          const list = fresh("ks");
          code.push(
            `local ${list}: Array<String> = ${name}.keysWithPrefix("${key}");`,
            `printf("keys=");`,
            `loop (local i: int = 0; i < ${list}.len(); i = i + 1) { printf("[%s]", ${list}.getRef(i).cstr()); ${list}.getRef(i).destroy(); }`,
            `printf("\\n");`,
            `${list}.destroy();`,
          );
          output.push(
            `keys=${keys(key)
              .map((k) => `[${k}]`)
              .join("")}`,
          );
          break;
        }
        default:
          code.push(
            `printf("len=%d %d\\n", ${name}.len(), cast<int>(${name}.isEmpty()));`,
          );
          output.push(`len=${model.size} ${Number(model.size === 0)}`);
          break;
      }
    }
    code.push(`${name}.destroy();`);
    return {
      imports: [
        'import [Trie] from "std/trie.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [String] from "std/string.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/decimal` against exact BigInt arithmetic, including the 64-bit limits. */
  const decimalBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    type Dec = { units: bigint; scale: number };
    const MAX = (1n << 63n) - 1n;
    const MIN = -(1n << 63n);
    const pow = (e: number) => 10n ** BigInt(e);
    const fits = (units: bigint) => units >= MIN && units <= MAX;
    const unitsText = (units: bigint) =>
      units === MIN ? "-9223372036854775807 - 1" : String(units);
    const randomUnits = (): bigint => {
      switch (int(0, 5)) {
        case 0:
          return BigInt(int(-9, 9));
        case 1:
          return MAX - BigInt(int(0, 3));
        case 2:
          return MIN + BigInt(int(0, 3));
        case 3:
          return BigInt(pick([-1, 1])) * pow(int(9, 18)) + BigInt(int(-5, 5));
        default:
          return BigInt(int(-999999, 999999));
      }
    };
    const randomScale = () => pick([0, 0, 1, 2, 3, int(0, 18), 18]);
    const show = (value: Dec) => {
      const negative = value.units < 0n;
      const digits = (negative ? -value.units : value.units)
        .toString()
        .padStart(value.scale + 1, "0");
      const whole = digits.slice(0, digits.length - value.scale);
      const fraction = digits.slice(digits.length - value.scale);
      return `${negative ? "-" : ""}${whole}${value.scale > 0 ? `.${fraction}` : ""}`;
    };
    // Rounds numerator / denominator (both exact) with a Decimal mode.
    const divide = (numerator: bigint, denominator: bigint, mode: number) => {
      if (denominator < 0n)
        [numerator, denominator] = [-numerator, -denominator];
      const quotient = numerator / denominator;
      const remainder = numerator % denominator;
      if (remainder === 0n) return quotient;
      const negative = numerator < 0n;
      const twice = 2n * (remainder < 0n ? -remainder : remainder);
      const half = twice > denominator ? 1 : twice === denominator ? 0 : -1;
      const away = [
        half > 0 || (half === 0 && quotient % 2n !== 0n),
        half >= 0,
        false,
        true,
        negative,
        !negative,
      ][mode]!;
      return away ? quotient + (negative ? -1n : 1n) : quotient;
    };
    const values: { name: string; value: Dec }[] = [];
    const addValue = (value: Dec) => {
      const name = fresh("dec");
      code.push(
        `local ${name}: Decimal = Decimal.new(${unitsText(value.units)}, ${value.scale});`,
      );
      values.push({ name, value });
    };
    for (let index = int(2, 4); index > 0; index--) {
      addValue({ units: randomUnits(), scale: randomScale() });
    }
    // Prints a Decimal result, or "ovf" when the exact result does not fit.
    const result = (
      label: string,
      expr: string,
      units: bigint,
      scale: number,
    ) => {
      const name = fresh("r");
      code.push(
        `try { local ${name}: Decimal = ${expr}; local s${name}: String = ${name}.toString(); printf("${label}=%s\\n", s${name}.cstr()); s${name}.destroy(); } catch (e: string) { printf("${label}=%s\\n", e); }`,
      );
      output.push(
        `${label}=${fits(units) ? show({ units, scale }) : "Decimal overflow"}`,
      );
    };
    for (let index = int(6, 16); index > 0; index--) {
      const { name: a, value: x } = pick(values);
      const { name: b, value: y } = pick(values);
      const top = Math.max(x.scale, y.scale);
      const aligned = (value: Dec) => value.units * pow(top - value.scale);
      const mode = int(0, 5);
      switch (int(0, 9)) {
        case 0:
          result("add", `${a}.add(&${b})`, aligned(x) + aligned(y), top);
          break;
        case 1:
          result("sub", `${a}.subtract(&${b})`, aligned(x) - aligned(y), top);
          break;
        case 2: {
          const scale = x.scale + y.scale;
          const product = x.units * y.units;
          code.push(
            `try { local m: Decimal = ${a}.multiply(&${b}); local ms: String = m.toString(); printf("mul=%s\\n", ms.cstr()); ms.destroy(); } catch (e: string) { printf("mul=%s\\n", e); }`,
          );
          output.push(
            `mul=${scale <= 18 && fits(product) ? show({ units: product, scale }) : "Decimal overflow"}`,
          );
          break;
        }
        case 3: {
          const scale = randomScale();
          if (y.units === 0n) {
            code.push(
              `try { ${a}.divide(&${b}, ${scale}, ${mode}); } catch (e: string) { printf("div=%s\\n", e); }`,
            );
            output.push("div=Decimal division by zero");
            break;
          }
          // x / y * 10^scale = x.units * 10^(scale + y.scale) / (y.units * 10^x.scale)
          result(
            "div",
            `${a}.divide(&${b}, ${scale}, ${mode})`,
            divide(
              x.units * pow(scale + y.scale),
              y.units * pow(x.scale),
              mode,
            ),
            scale,
          );
          break;
        }
        case 4: {
          const scale = randomScale();
          const units =
            scale >= x.scale
              ? x.units * pow(scale - x.scale)
              : divide(x.units, pow(x.scale - scale), mode);
          result("rescale", `${a}.rescale(${scale}, ${mode})`, units, scale);
          break;
        }
        case 5: {
          const order = Math.sign(Number(aligned(x) - aligned(y)));
          code.push(
            `printf("cmp=%d %d %d\\n", ${a}.compare(&${b}), cast<int>(${a}.equals(&${b})), ${a}.sign());`,
          );
          output.push(
            `cmp=${order} ${Number(order === 0)} ${Math.sign(Number(x.units))}`,
          );
          break;
        }
        case 6: {
          let { units, scale } = x;
          while (scale > 0 && units % 10n === 0n) {
            units /= 10n;
            scale--;
          }
          result("norm", `${a}.normalize()`, units, scale);
          result("neg", `${a}.negate()`, -x.units, x.scale);
          result(
            "abs",
            `${a}.abs()`,
            x.units < 0n ? -x.units : x.units,
            x.scale,
          );
          break;
        }
        case 7: {
          const parts = int(1, 7);
          const share = x.units / BigInt(parts);
          const rest = x.units % BigInt(parts);
          const shares = Array.from({ length: parts }, (_, i) =>
            show({
              units:
                share +
                (BigInt(i) < (rest < 0n ? -rest : rest)
                  ? rest < 0n
                    ? -1n
                    : 1n
                  : 0n),
              scale: x.scale,
            }),
          );
          code.push(
            `loop (local i: int = 0; i < ${parts}; i = i + 1) { local p: Decimal = ${a}.allocate(${parts}, i); local ps: String = p.toString(); printf("[%s]", ps.cstr()); ps.destroy(); }`,
            `printf("\\n");`,
          );
          output.push(shares.map((part) => `[${part}]`).join(""));
          break;
        }
        case 8: {
          // A written value parses back to the same units and scale.
          const written = show(x);
          const variant = pick([
            written,
            written.startsWith("-") ? written : `+${written}`,
            written.replace(/^(-?)0\./, "$1."),
          ]);
          code.push(
            `match (Decimal.parse("${variant}")) { Option<Decimal>.Some(p) => { local ps: String = p.toString(); printf("parse=%s %d\\n", ps.cstr(), cast<int>(p.equals(&${a}))); ps.destroy(); }, Option<Decimal>.None => printf("parse=none\\n"), }`,
          );
          output.push(`parse=${written} 1`);
          break;
        }
        default: {
          const scale = Math.min(18, x.scale + int(0, 2));
          const bad = pick([
            "",
            "-",
            ".",
            "1.2.3",
            "12a",
            " 1",
            "9223372036854775808",
            "-9223372036854775809",
            `0.${"1".repeat(19)}`,
          ]);
          code.push(
            `match (Decimal.parse("${bad}")) { Option<Decimal>.Some(_p) => printf("bad=some\\n"), Option<Decimal>.None => printf("bad=none\\n"), }`,
          );
          output.push("bad=none");
          result(
            "round",
            `${a}.round(${scale})`,
            x.units * pow(scale - x.scale),
            scale,
          );
          break;
        }
      }
    }
    for (const { name, value } of values) {
      result("value", name, value.units, value.scale);
    }
    return {
      imports: [
        'import [Decimal] from "std/decimal.bpl";',
        'import [Option] from "std/option.bpl";',
        'import [String] from "std/string.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/csv` formatting and parsing against an RFC 4180 model. */
  const csvBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const delimiter = pick([",", ";", "\t", "|"]);
    const charLiteral = delimiter === "\t" ? "'\\t'" : `'${delimiter}'`;
    const escape = (value: string) =>
      value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
    // How the output shows control characters, so each record stays on a line.
    const visible = (value: string) =>
      value
        .replace(/\r/g, "<CR>")
        .replace(/\n/g, "<LF>")
        .replace(/\t/g, "<TAB>");
    const printVisible = (expr: string) =>
      `loop (local i: int = 0; ${expr}[i] != cast<char>(0); i = i + 1) { local c: char = ${expr}[i]; if (c == '\\r') { printf("<CR>"); } else if (c == '\\n') { printf("<LF>"); } else if (c == '\\t') { printf("<TAB>"); } else { printf("%c", c); } }`;
    const needsQuoting = (field: string) =>
      field.startsWith(" ") ||
      field.endsWith(" ") ||
      /["\r\n]/.test(field) ||
      field.includes(delimiter);
    const formatField = (field: string) =>
      needsQuoting(field) ? `"${field.replace(/"/g, '""')}"` : field;
    // The documented parser: quoted fields may hold anything, a quote inside
    // an unquoted field is literal, records end at LF, CRLF or CR, and a
    // trailing line break adds no row.
    const parse = (input: string): string[][] | string => {
      const rows: string[][] = [];
      let row: string[] = [];
      let field = "";
      let content = false;
      let i = 0;
      while (i < input.length) {
        const c = input[i]!;
        if (c === '"' && field.length === 0) {
          i++;
          let closed = false;
          while (i < input.length) {
            if (input[i] === '"') {
              if (input[i + 1] === '"') {
                field += '"';
                i += 2;
                continue;
              }
              closed = true;
              i++;
              break;
            }
            field += input[i];
            i++;
          }
          if (!closed) return "CSV: unterminated quoted field";
          if (
            i < input.length &&
            ![delimiter, "\n", "\r"].includes(input[i]!)
          ) {
            return "CSV: unexpected text after a quoted field";
          }
          content = true;
          continue;
        }
        if (c === delimiter) {
          row.push(field);
          field = "";
          content = true;
          i++;
          continue;
        }
        if (c === "\n" || c === "\r") {
          row.push(field);
          rows.push(row);
          row = [];
          field = "";
          content = false;
          i += c === "\r" && input[i + 1] === "\n" ? 2 : 1;
          continue;
        }
        field += c;
        content = true;
        i++;
      }
      if (content) {
        row.push(field);
        rows.push(row);
      }
      return rows;
    };
    const reportParse = (label: string, input: string) => {
      const table = fresh("csv");
      const expected = parse(input);
      code.push(
        `try {`,
        `    local ${table}: Array<Array<String>> = Csv.parseWith("${escape(input)}", ${charLiteral});`,
        `    printf("${label}=%d\\n", ${table}.len());`,
        `    loop (local r: int = 0; r < ${table}.len(); r = r + 1) {`,
        `        local row: *Array<String> = ${table}.getRef(r);`,
        `        printf("%d:", row.len());`,
        `        loop (local f: int = 0; f < row.len(); f = f + 1) { printf("["); ${printVisible("row.getRef(f).data")} printf("]"); }`,
        `        printf("\\n");`,
        `    }`,
        `    Csv.destroyRows(&${table});`,
        `} catch (e: string) { printf("${label}=%s\\n", e); }`,
      );
      if (typeof expected === "string") {
        output.push(`${label}=${expected}`);
        return;
      }
      output.push(`${label}=${expected.length}`);
      for (const row of expected) {
        output.push(
          `${row.length}:${row.map((f) => `[${visible(f)}]`).join("")}`,
        );
      }
    };
    const fieldText = () =>
      Array.from({ length: int(0, 5) }, () =>
        pick(["a", "b", " ", '"', ",", ";", "\t", "|", "\n", "\r", "x y"]),
      ).join("");

    // A table formats to RFC 4180 text that parses back to the same table.
    const rows = Array.from({ length: int(1, 4) }, () =>
      Array.from({ length: int(1, 4) }, fieldText),
    );
    const table = fresh("tbl");
    code.push(
      `local ${table}: Array<Array<String>> = Array<Array<String>>.new(4);`,
    );
    for (const row of rows) {
      const name = fresh("row");
      code.push(`local ${name}: Array<String> = Array<String>.new(4);`);
      for (const field of row) {
        code.push(`${name}.push(String.new("${escape(field)}"));`);
      }
      code.push(`${table}.push(${name});`);
    }
    const text = rows
      .map((row) => `${row.map(formatField).join(delimiter)}\r\n`)
      .join("");
    const formatted = fresh("out");
    code.push(
      `local ${formatted}: String = Csv.format(&${table}, ${charLiteral});`,
      `printf("format=");`,
      printVisible(`${formatted}.data`),
      `printf("\\n");`,
      `local first${formatted}: String = Csv.formatRow(${table}.getRef(0), ${charLiteral});`,
      `printf("row=");`,
      printVisible(`first${formatted}.data`),
      `printf("\\n");`,
      `first${formatted}.destroy();`,
    );
    output.push(
      `format=${visible(text)}`,
      `row=${visible(rows[0]!.map(formatField).join(delimiter))}`,
    );
    reportParse("back", text);
    code.push(`${formatted}.destroy();`, `Csv.destroyRows(&${table});`);

    // Arbitrary text, including malformed quoting.
    for (let index = int(1, 3); index > 0; index--) {
      const input = Array.from({ length: int(0, 12) }, () =>
        pick([
          '"',
          '""',
          "a",
          "b",
          " ",
          delimiter,
          delimiter,
          "\n",
          "\r",
          "\r\n",
        ]),
      ).join("");
      reportParse("parse", input);
    }
    return {
      imports: [
        'import [Csv] from "std/csv.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [String] from "std/string.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/base85` Ascii85 and Z85 against JavaScript models. */
  const base85Block = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const Z85 =
      "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#";
    const escape = (value: string) =>
      value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
    const word = (bytes: readonly number[], at: number) =>
      ((bytes[at]! << 24) >>> 0) +
      (bytes[at + 1]! << 16) +
      (bytes[at + 2]! << 8) +
      bytes[at + 3]!;
    const digits = (value: number, alphabet: (d: number) => string) => {
      const out: string[] = [];
      for (let k = 0; k < 5; k++) {
        out.unshift(alphabet(value % 85));
        value = Math.floor(value / 85);
      }
      return out.join("");
    };
    const ascii85 = (bytes: readonly number[]) => {
      let out = "";
      for (let i = 0; i < bytes.length; i += 4) {
        const count = Math.min(4, bytes.length - i);
        const group = [...bytes.slice(i, i + count), 0, 0, 0].slice(0, 4);
        const value = word(group, 0);
        out +=
          count === 4 && value === 0
            ? "z"
            : digits(value, (d) => String.fromCharCode(d + 33)).slice(
                0,
                count + 1,
              );
      }
      return out;
    };
    const space = (c: string) => " \t\n\r\f".includes(c);
    // The documented decoder: optional <~ ~> delimiters, whitespace ignored,
    // 'z' only between groups, a final group of k > 1 characters padded
    // with 'u'; returns null for invalid input.
    const decodeAscii85 = (input: string): number[] | null => {
      let start = 0;
      let end = input.length;
      while (start < end && space(input[start]!)) start++;
      if (input.startsWith("<~", start) && start + 1 < end) start += 2;
      while (end > start && space(input[end - 1]!)) end--;
      if (end - start >= 2 && input.slice(end - 2, end) === "~>") end -= 2;
      const out: number[] = [];
      let group = 0;
      let filled = 0;
      const emit = (value: number, count: number) => {
        for (let k = 0; k < count; k++) {
          out.push(Math.floor(value / 2 ** (24 - 8 * k)) % 256);
        }
      };
      for (let i = start; i < end; i++) {
        const c = input[i]!;
        if (space(c)) continue;
        if (c === "z") {
          if (filled !== 0) return null;
          out.push(0, 0, 0, 0);
          continue;
        }
        const code = c.charCodeAt(0);
        if (code < 33 || code > 117) return null;
        group = group * 85 + (code - 33);
        if (++filled === 5) {
          if (group > 0xffffffff) return null;
          emit(group, 4);
          group = 0;
          filled = 0;
        }
      }
      if (filled === 1) return null;
      if (filled > 1) {
        for (let k = filled; k < 5; k++) group = group * 85 + 84;
        if (group > 0xffffffff) return null;
        emit(group, filled - 1);
      }
      return out;
    };
    const hex = (bytes: readonly number[]) =>
      bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
    const printDecoded = (label: string, call: string, buffer: string) => {
      code.push(
        `local n${buffer}: int = ${call};`,
        `printf("${label}=%d ", n${buffer});`,
        `loop (local i: int = 0; i < n${buffer}; i = i + 1) { printf("%02x", cast<int>(${buffer}[i])); }`,
        `printf("\\n");`,
      );
    };
    const randomBytes = (length: number) =>
      Array.from({ length }, () =>
        pick([0, 0, 0, 255, int(0, 255), int(0, 255), int(1, 127)]),
      );

    for (let index = int(1, 3); index > 0; index--) {
      // Encode bytes (zero groups become 'z'), then decode them back.
      const bytes = randomBytes(int(0, 13));
      const data = fresh("b85");
      const encoded = ascii85(bytes);
      code.push(
        `local ${data}: u8[${Math.max(1, bytes.length)}];`,
        ...bytes.map((b, i) => `${data}[${i}] = cast<u8>(${b});`),
        `local e${data}: string = Base85.encode(&${data}[0], ${bytes.length});`,
        `printf("a85=%s\\n", e${data});`,
        `local d${data}: u8[${bytes.length + 4}];`,
      );
      output.push(`a85=${encoded}`);
      const wrapped = pick([
        encoded,
        `<~${encoded}~>`,
        ` ${encoded.replace(/(.{3})/g, "$1\n")}\t`,
      ]);
      printDecoded(
        "back",
        `Base85.decode("${escape(wrapped)}", &d${data}[0])`,
        `d${data}`,
      );
      output.push(`back=${bytes.length} ${hex(bytes)}`);
      code.push(`free(cast<*void>(e${data}));`);

      // Z85 needs a multiple of four bytes.
      const z85Bytes = randomBytes(4 * int(0, 3));
      const z = fresh("z85");
      const z85 = Array.from({ length: z85Bytes.length / 4 }, (_, g) =>
        digits(word(z85Bytes, 4 * g), (d) => Z85[d]!),
      ).join("");
      code.push(
        `local ${z}: u8[${Math.max(1, z85Bytes.length)}];`,
        ...z85Bytes.map((b, i) => `${z}[${i}] = cast<u8>(${b});`),
        `local e${z}: string = Base85.encodeZ85(&${z}[0], ${z85Bytes.length});`,
        `printf("z85=%s %d\\n", e${z}, Base85.decodedLengthZ85(e${z}));`,
        `local d${z}: u8[${z85Bytes.length + 4}];`,
      );
      output.push(`z85=${z85} ${z85Bytes.length}`);
      printDecoded("zback", `Base85.decodeZ85(e${z}, &d${z}[0])`, `d${z}`);
      output.push(`zback=${z85Bytes.length} ${hex(z85Bytes)}`);
      code.push(`free(cast<*void>(e${z}));`);
    }
    code.push(
      `local odd: u8[3];`,
      `odd[0] = cast<u8>(1); odd[1] = cast<u8>(2); odd[2] = cast<u8>(3);`,
      `printf("z85odd=%d\\n", cast<int>(Base85.encodeZ85(&odd[0], 3) == cast<string>(nullptr)));`,
    );
    output.push("z85odd=1");

    // Arbitrary text, valid or not.
    for (let index = int(1, 4); index > 0; index--) {
      const input = Array.from({ length: int(0, 12) }, () =>
        pick([
          "!",
          "u",
          "s8W-",
          "z",
          "v",
          " ",
          "\n",
          "<~",
          "~>",
          "A",
          "~",
          '"',
        ]),
      ).join("");
      const expected = decodeAscii85(input);
      const buffer = fresh("in");
      code.push(`local ${buffer}: u8[64];`);
      printDecoded(
        "a85in",
        `Base85.decode("${escape(input)}", &${buffer}[0])`,
        buffer,
      );
      code.push(
        `printf("len=%d\\n", Base85.decodedLength("${escape(input)}"));`,
      );
      output.push(
        expected === null
          ? "a85in=-1 "
          : `a85in=${expected.length} ${hex(expected)}`,
        `len=${expected === null ? -1 : expected.length}`,
      );
      const zInput = Array.from({ length: pick([0, 5, 5, 10, 7]) }, () =>
        pick([...Z85.slice(0, 20), "#", "%", "~", "\\"]),
      ).join("");
      let zExpected: number[] | null = zInput.length % 5 === 0 ? [] : null;
      for (let g = 0; zExpected !== null && g < zInput.length; g += 5) {
        let value = 0;
        for (const c of zInput.slice(g, g + 5)) {
          const digit = Z85.indexOf(c);
          if (digit < 0) {
            zExpected = null;
            break;
          }
          value = value * 85 + digit;
        }
        if (zExpected === null) break;
        if (value > 0xffffffff) {
          zExpected = null;
          break;
        }
        for (let k = 0; k < 4; k++) {
          zExpected.push(Math.floor(value / 2 ** (24 - 8 * k)) % 256);
        }
      }
      const zBuffer = fresh("zin");
      code.push(`local ${zBuffer}: u8[64];`);
      printDecoded(
        "z85in",
        `Base85.decodeZ85("${escape(zInput)}", &${zBuffer}[0])`,
        zBuffer,
      );
      output.push(
        zExpected === null
          ? "z85in=-1 "
          : `z85in=${zExpected.length} ${hex(zExpected)}`,
      );
    }
    return {
      imports: [
        'import [Base85] from "std/base85.bpl";',
        'import [free] from "std/c.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/uuid` formatting, parsing and ordering against byte models. */
  const uuidBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const hex = (bytes: readonly number[]) =>
      bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
    const dashed = (bytes: readonly number[]) =>
      hex(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
    const variant = (b: number) =>
      (b & 0x80) === 0
        ? 0
        : (b & 0xc0) === 0x80
          ? 1
          : (b & 0xe0) === 0xc0
            ? 2
            : 3;
    const values: { name: string; bytes: number[] }[] = [];
    for (let index = int(2, 4); index > 0; index--) {
      const bytes = Array.from({ length: 16 }, () =>
        pick([0, 0, 255, int(0, 255), int(0, 255)]),
      );
      if (int(0, 2) === 0) bytes.fill(0);
      if (int(0, 2) === 0 && values.length > 0) {
        bytes.splice(0, 16, ...pick(values).bytes);
        bytes[int(0, 15)] = int(0, 255);
      }
      const name = fresh("u");
      const raw = fresh("raw");
      code.push(
        `local ${raw}: u8[16];`,
        ...bytes.map((b, i) => `${raw}[${i}] = cast<u8>(${b});`),
        `local ${name}: UUID = UUID.fromBytes(&${raw}[0]);`,
        `local s${name}: string = ${name}.toString();`,
        `printf("uuid=%s %d %d %d %ld\\n", s${name}, ${name}.version(), ${name}.variant(), cast<int>(${name}.isNil()), ${name}.timestampMs());`,
      );
      const version = bytes[6]! >> 4;
      const stamp =
        version === 7
          ? String(bytes.slice(0, 6).reduce((ms, b) => ms * 256 + b, 0))
          : "-1";
      output.push(
        `uuid=${dashed(bytes)} ${version} ${variant(bytes[8]!)} ${Number(bytes.every((b) => b === 0))} ${stamp}`,
      );
      // The text parses back in dashed, upper-case and compact form.
      const text = pick([
        dashed(bytes),
        dashed(bytes).toUpperCase(),
        hex(bytes),
        hex(bytes).toUpperCase(),
      ]);
      const parsed = fresh("p");
      code.push(
        `local ${parsed}: UUID = UUID.nil();`,
        `printf("parse=%d %d\\n", cast<int>(UUID.tryFromString("${text}", &${parsed})), cast<int>(${parsed}.equals(&${name})));`,
        `free(cast<*void>(s${name}));`,
      );
      output.push("parse=1 1");
      values.push({ name, bytes });
    }
    for (let index = int(1, 4); index > 0; index--) {
      const a = pick(values);
      const b = pick(values);
      const order = Math.sign(
        a.bytes.map((x, i) => x - b.bytes[i]!).find((d) => d !== 0) ?? 0,
      );
      code.push(
        `printf("cmp=%d %d\\n", ${a.name}.compare(&${b.name}), cast<int>(${a.name}.equals(&${b.name})));`,
      );
      output.push(`cmp=${order} ${Number(order === 0)}`);
    }
    // Malformed text is rejected and leaves the destination unchanged.
    const base = dashed(pick(values).bytes);
    const bad = pick([
      base.slice(1),
      `${base}0`,
      base.replace("-", ""),
      base.replace(/-/, "0").replace(/^./, "-"),
      base.replace(/[0-9a-f]/, "g"),
      `{${base.slice(1, -1)}}`,
      base.replace(/-/g, "_"),
      "",
      hex(pick(values).bytes).slice(2) + "-0",
    ]);
    const kept = pick(values);
    code.push(
      `local ${kept.name}copy: UUID = ${kept.name}.clone();`,
      `printf("bad=%d %d %d\\n", cast<int>(UUID.isValid("${bad}")), cast<int>(UUID.tryFromString("${bad}", &${kept.name}copy)), cast<int>(${kept.name}copy.equals(&${kept.name})));`,
    );
    output.push("bad=0 0 1");
    // Generated UUIDs carry their version and the RFC variant, and v7 ones
    // sort in creation order.
    const count = int(2, 6);
    const v7 = fresh("v7");
    code.push(
      `local ${v7}: UUID = UUID.v7();`,
      `local ordered${v7}: int = 0;`,
      `loop (local i: int = 0; i < ${count}; i = i + 1) { local next: UUID = UUID.v7(); if (${v7}.compare(&next) < 0 && next.version() == 7 && next.variant() == 1 && next.timestampMs() >= ${v7}.timestampMs()) { ordered${v7} = ordered${v7} + 1; } ${v7} = next; }`,
      `local r${v7}: UUID = UUID.v4();`,
      `printf("gen=%d %d %d\\n", ordered${v7}, r${v7}.version(), r${v7}.variant());`,
    );
    output.push(`gen=${count} 4 1`);
    return {
      imports: [
        'import [UUID] from "std/uuid.bpl";',
        'import [free] from "std/c.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/compress` reading Node's zlib output and round-tripping its own. */
  const compressBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const words = [
      "the",
      "cat",
      "sat",
      "on",
      "a",
      "mat",
      " ",
      "\n",
      "zz",
      "0123",
      "BPL",
    ];
    // Text with repeats near and far, so matches of many lengths and
    // distances come up (the window is 32 KiB).
    const sample = (): string => {
      const parts: string[] = [];
      const size = pick([0, 1, 5, 40, 300, int(500, 3000)]);
      let total = 0;
      while (total < size) {
        const part =
          int(0, 4) === 0 && parts.length > 0
            ? pick(parts).repeat(int(1, 6))
            : int(0, 6) === 0
              ? String.fromCharCode(
                  ...Array.from({ length: int(1, 30) }, () => int(32, 126)),
                )
              : pick(words);
        parts.push(part);
        total += part.length;
      }
      return parts.join("").slice(0, size);
    };
    const escape = (value: string) =>
      value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
    // Length and a polynomial checksum, so long outputs stay one line.
    const digest = (bytes: Uint8Array) => {
      let sum = 0n;
      for (const b of bytes) sum = (sum * 31n + BigInt(b)) % 1000000007n;
      return `${bytes.length} ${sum}`;
    };
    const printDigest = (label: string, array: string) => {
      code.push(
        `local sum${array}: long = 0;`,
        `loop (local i: int = 0; i < ${array}.len(); i = i + 1) { sum${array} = (sum${array} * 31 + cast<long>(${array}.get(i))) % 1000000007; }`,
        `printf("${label}=%d %ld\\n", ${array}.len(), sum${array});`,
        `${array}.destroy();`,
      );
    };
    const bytesLiteral = (bytes: Uint8Array) =>
      `[${Array.from(bytes, (b) => String(b)).join(", ")}]`;

    for (let index = int(1, 3); index > 0; index--) {
      const text = sample();
      const input = Buffer.from(text, "latin1");
      // Node's zlib writes dynamic Huffman blocks the BPL inflater must read.
      const options = {
        level: int(0, 9),
        memLevel: int(1, 9),
        windowBits: int(9, 15),
        strategy: pick([
          zlibConstants.Z_DEFAULT_STRATEGY,
          zlibConstants.Z_FILTERED,
          zlibConstants.Z_HUFFMAN_ONLY,
          zlibConstants.Z_RLE,
          zlibConstants.Z_FIXED,
        ]),
      };
      const container = pick(["raw", "zlib", "gzip"] as const);
      const packed =
        container === "raw"
          ? deflateRawSync(input, options)
          : container === "zlib"
            ? deflateSync(input, options)
            : gzipSync(input, options);
      const call = {
        raw: "Deflate.inflate",
        zlib: "Deflate.zlibDecompress",
        gzip: "Deflate.gzipDecompress",
      }[container];
      const data = fresh("zin");
      code.push(
        `local ${data}: u8[${Math.max(1, packed.length)}] = ${bytesLiteral(packed.length > 0 ? packed : Buffer.from([0]))};`,
        `local out${data}: Array<u8> = ${call}(&${data}[0], ${packed.length});`,
      );
      printDigest(container, `out${data}`);
      output.push(`${container}=${digest(input)}`);

      // A damaged zlib stream is rejected exactly when Node rejects it.
      if (container === "zlib" && packed.length > 2) {
        const damaged = Buffer.from(packed);
        const at = int(2, damaged.length - 1);
        damaged[at] = damaged[at]! ^ (1 << int(0, 7));
        let expected: string;
        try {
          expected = `ok ${digest(inflateSync(damaged))}`;
        } catch {
          expected = "throw";
        }
        const bad = fresh("bad");
        code.push(
          `local ${bad}: u8[${damaged.length}] = ${bytesLiteral(damaged)};`,
          `try { local got: Array<u8> = Deflate.zlibDecompress(&${bad}[0], ${damaged.length}); local s: long = 0; loop (local i: int = 0; i < got.len(); i = i + 1) { s = (s * 31 + cast<long>(got.get(i))) % 1000000007; } printf("damaged=ok %d %ld\\n", got.len(), s); got.destroy(); } catch (e: string) { printf("damaged=throw\\n"); }`,
        );
        output.push(`damaged=${expected}`);
      }

      // Its own compression at every level decompresses to the input.
      const level = int(0, 9);
      const own = fresh("own");
      const source = `cast<*u8>("${escape(text)}")`;
      const kind = pick(["raw", "zlib", "gzip"] as const);
      const [compress, decompress] = {
        raw: ["Deflate.deflate", "Deflate.inflate"],
        zlib: ["Deflate.zlibCompress", "Deflate.zlibDecompress"],
        gzip: ["Deflate.gzipCompress", "Deflate.gzipDecompress"],
      }[kind];
      code.push(
        `local ${own}: Array<u8> = ${compress}(${source}, ${input.length}, ${level});`,
        `local back${own}: Array<u8> = ${decompress}(${own}.data, cast<long>(${own}.len()));`,
        `${own}.destroy();`,
      );
      printDigest(`own${kind}`, `back${own}`);
      output.push(`own${kind}=${digest(input)}`);
    }
    return {
      imports: [
        'import [Deflate] from "std/compress.bpl";',
        'import [Array] from "std/array.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/ini` lookups, serialization and its round trip against a model. */
  const iniBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const escape = (value: string) =>
      value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\t/g, "\\t");
    const visible = (value: string) =>
      value.replace(/\n/g, "|").replace(/\t/g, "<TAB>");
    const printVisible = (expr: string) =>
      `loop (local i: int = 0; ${expr}[i] != cast<char>(0); i = i + 1) { if (${expr}[i] == '\\n') { printf("|"); } else if (${expr}[i] == '\\t') { printf("<TAB>"); } else { printf("%c", ${expr}[i]); } }`;
    type Entry = { section: string; key: string; value: string };
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const entries: Entry[] = [];
    const order: string[] = [];
    const note = (section: string) => {
      if (!order.some((name) => same(name, section))) order.push(section);
    };
    const find = (section: string, key: string) =>
      entries.findIndex((e) => same(e.section, section) && same(e.key, key));
    const set = (section: string, key: string, value: string) => {
      const at = find(section, key);
      if (at >= 0) {
        entries[at]!.value = value;
        return;
      }
      if (section !== "") note(section);
      entries.push({ section, key, value });
    };
    const space = (c: string | undefined) => c === " " || c === "\t";
    const edge = (text: string) =>
      space(text[0]) || space(text[text.length - 1]);
    const keyWritable = (key: string) =>
      key !== "" &&
      !edge(key) &&
      !"[;#".includes(key[0]!) &&
      !/[=:\n\r]/.test(key);
    const quoted = (value: string) =>
      edge(value) ||
      (value.length >= 2 &&
        (value[0] === '"' || value[0] === "'") &&
        value[value.length - 1] === value[0]);
    // toText's output, or the message it throws.
    const toText = (): string | { error: string } => {
      let out = "";
      const section = (name: string): string | undefined => {
        for (const e of entries) {
          if (!same(e.section, name)) continue;
          if (!keyWritable(e.key)) return "INI: key cannot be written";
          if (/[\n\r]/.test(e.value)) return "INI: value cannot be written";
          out += `${e.key} = ${quoted(e.value) ? `"${e.value}"` : e.value}\n`;
        }
        return undefined;
      };
      const global = section("");
      if (global) return { error: global };
      for (const name of order) {
        if (edge(name) || /[\n\r]/.test(name)) {
          return { error: "INI: section name cannot be written" };
        }
        if (out.length > 0) out += "\n";
        out += `[${name}]\n`;
        const failed = section(name);
        if (failed) return { error: failed };
      }
      return out;
    };
    const getInt = (value: string, fallback: number) => {
      if (!/^[+-]?[0-9]+$/.test(value)) return String(fallback);
      const parsed = BigInt(value);
      return parsed >= -(1n << 63n) && parsed < 1n << 63n
        ? String(parsed)
        : String(fallback);
    };
    const getBool = (value: string, fallback: boolean) => {
      const lower = value.toLowerCase();
      if (["true", "yes", "on", "1"].includes(lower)) return 1;
      if (["false", "no", "off", "0"].includes(lower)) return 0;
      return Number(fallback);
    };
    const sections = ["", "", "Main", "main", "db", "Db", "x.y"];
    const keys = ["host", "HOST", "port", "n", "a b", "flag"];
    const values = () =>
      pick([
        () => String(int(-999, 999)),
        () => pick(["+5", "-0", "9223372036854775807", "-9223372036854775808"]),
        () =>
          pick(["9223372036854775808", "99999999999999999999", "1a", "", "-"]),
        () => pick(["true", "No", "ON", "off", "maybe", "1", "0"]),
        () => text("ab =:#;'\" ", 6),
        () => `"${text("ab ", 3)}"`,
        () => `'${text("ab ", 3)}'`,
      ])();
    const name = fresh("ini");
    code.push(`local ${name}: Ini = Ini.new();`);
    const keyText = (section: string, key: string) =>
      `"${escape(section)}", "${escape(key)}"`;
    for (let index = int(5, 25); index > 0; index--) {
      const section = pick(sections);
      const key = pick(keys);
      switch (int(0, 6)) {
        case 0:
        case 1:
        case 2: {
          const value = values();
          set(section, key, value);
          code.push(
            `${name}.set(${keyText(section, key)}, "${escape(value)}");`,
          );
          break;
        }
        case 3: {
          const at = find(section, key);
          const value = at >= 0 ? entries[at]!.value : "?";
          code.push(
            `printf("get=[");`,
            printVisible(`${name}.getOr(${keyText(section, key)}, "?")`),
            `printf("] %d\\n", cast<int>(${name}.has(${keyText(section, key)})));`,
          );
          output.push(`get=[${visible(value)}] ${Number(at >= 0)}`);
          break;
        }
        case 4: {
          const at = find(section, key);
          const value = at >= 0 ? entries[at]!.value : undefined;
          const fallback = int(-3, 3);
          const flag = int(0, 1) === 1;
          code.push(
            `printf("int=%ld %d\\n", ${name}.getInt(${keyText(section, key)}, ${fallback}), cast<int>(${name}.getBool(${keyText(section, key)}, ${flag})));`,
          );
          output.push(
            `int=${value === undefined ? fallback : getInt(value, fallback)} ${value === undefined ? Number(flag) : getBool(value, flag)}`,
          );
          break;
        }
        case 5: {
          const at = find(section, key);
          if (at >= 0) entries.splice(at, 1);
          code.push(
            `printf("rm=%d %d\\n", cast<int>(${name}.remove(${keyText(section, key)})), ${name}.len());`,
          );
          output.push(`rm=${Number(at >= 0)} ${entries.length}`);
          break;
        }
        default: {
          const list = fresh("ks");
          code.push(
            `local ${list}: Array<string> = ${name}.keys("${escape(section)}");`,
            `printf("keys=");`,
            `loop (local i: int = 0; i < ${list}.len(); i = i + 1) { printf("[%s]", ${list}.get(i)); }`,
            `printf("\\n");`,
            `${list}.destroy();`,
          );
          output.push(
            `keys=${entries
              .filter((e) => same(e.section, section))
              .map((e) => `[${e.key}]`)
              .join("")}`,
          );
          break;
        }
      }
    }
    // Rarely, a name or value that INI text cannot hold.
    if (int(0, 5) === 0) {
      const [section, key, value] = pick([
        ["", "k=v", "1"],
        ["", "#k", "1"],
        ["Main", "k", "a\nb"],
        ["side ", "k", "1"],
      ] as const);
      set(section, key, value);
      code.push(`${name}.set(${keyText(section, key)}, "${escape(value)}");`);
    }
    const list = fresh("secs");
    code.push(
      `local ${list}: Array<string> = ${name}.sections();`,
      `printf("sections=");`,
      `loop (local i: int = 0; i < ${list}.len(); i = i + 1) { printf("[%s]", ${list}.get(i)); }`,
      `printf("\\n");`,
      `${list}.destroy();`,
    );
    output.push(`sections=${order.map((s) => `[${visible(s)}]`).join("")}`);

    // The serialized text, and what parsing it gives back.
    const serialized = toText();
    const back = fresh("back");
    const probes = [...new Set(["", ...order])].flatMap((section) =>
      keys.map((key) => [section, key] as const),
    );
    code.push(
      `try {`,
      `    local t${back}: String = ${name}.toText();`,
      `    printf("text=");`,
      `    ${printVisible(`t${back}.data`)}`,
      `    printf("\\n");`,
      `    local ${back}: Ini = Ini.parse(t${back}.data);`,
      `    printf("len=%d\\n", ${back}.len());`,
      ...probes.map(
        ([section, key]) =>
          `    printf("["); ${printVisible(`${back}.getOr(${keyText(section, key)}, "-")`)} printf("]");`,
      ),
      `    printf("\\n");`,
      `    ${back}.destroy();`,
      `    t${back}.destroy();`,
      `} catch (e: string) { printf("text=%s\\n", e); }`,
      `${name}.destroy();`,
    );
    if (typeof serialized === "string") {
      output.push(
        `text=${visible(serialized)}`,
        `len=${entries.length}`,
        probes
          .map(([section, key]) => {
            const at = find(section, key);
            return `[${visible(at >= 0 ? entries[at]!.value : "-")}]`;
          })
          .join(""),
      );
    } else {
      output.push(`text=${serialized.error}`);
    }
    return {
      imports: [
        'import [Ini] from "std/ini.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [String] from "std/string.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/table` rendering in all three styles against a layout model. */
  const tableBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    // Cells with UTF-8 and ANSI colours, whose escapes take no width.
    const cell = () =>
      pick([
        () => text("ab1 ", 6),
        () => pick(["", "x", "id", "total", "  pad", "end  "]),
        () => `é${text("ab", 2)}日本`,
        () => `\x1b[31m${text("ab", 3)}\x1b[0m`,
        () => `\x1b[1;32mok\x1b[0m${text("z", 2)}`,
      ])();
    const escape = (value: string) =>
      value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\x1b/g, "\\x1b")
        .replace(
          /[^\x00-\x7f]/g,
          (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
        );
    const width = (value: string) =>
      [...value.replace(/\x1b\[[\x20-\x3f]*[\x40-\x7e]/g, "")].length;
    const header =
      int(0, 2) === 0 ? [] : Array.from({ length: int(1, 4) }, cell);
    const rows = Array.from({ length: int(0, 4) }, () =>
      Array.from({ length: int(0, 4) }, cell),
    );
    const alignments: number[] = [];
    const name = fresh("tab");
    const array = (cells: readonly string[]) => {
      const list = fresh("cells");
      code.push(`local ${list}: Array<string> = Array<string>.new(4);`);
      for (const c of cells) code.push(`${list}.push("${escape(c)}");`);
      return list;
    };
    code.push(`local ${name}: Table = Table.new();`);
    if (header.length > 0) code.push(`${name}.setHeader(&${array(header)});`);
    for (const row of rows) {
      if (int(0, 1) === 0) {
        code.push(`${name}.addRow(&${array(row)});`);
      } else {
        const list = fresh("strs");
        code.push(`local ${list}: Array<String> = Array<String>.new(4);`);
        for (const c of row)
          code.push(`${list}.push(String.new("${escape(c)}"));`);
        code.push(
          `${name}.addStringRow(&${list});`,
          `loop (local i: int = 0; i < ${list}.len(); i = i + 1) { ${list}.getRef(i).destroy(); }`,
          `${list}.destroy();`,
        );
      }
    }
    for (let index = int(0, 3); index > 0; index--) {
      const column = int(0, 4);
      const alignment = int(0, 3);
      while (alignments.length <= column) alignments.push(0);
      alignments[column] = alignment;
      code.push(`${name}.setAlignment(${column}, ${alignment});`);
    }
    let padding = 1;
    if (int(0, 2) === 0) {
      const requested = int(-1, 3);
      padding = Math.max(0, requested);
      code.push(`${name}.setPadding(${requested});`);
    }
    code.push(
      `printf("rows=%d\\n", ${name}.rowCount());`,
      `try { ${name}.setAlignment(-1, 1); } catch (e: string) { printf("%s\\n", e); }`,
    );
    output.push(`rows=${rows.length}`, "Table: column must not be negative");

    const columns = Math.max(header.length, ...rows.map((r) => r.length));
    const widths = Array.from({ length: columns }, (_, c) =>
      Math.max(
        c < header.length ? width(header[c]!) : 0,
        ...rows.map((r) => (c < r.length ? width(r[c]!) : 0)),
      ),
    );
    type Style = { fills: string[][]; vertical: string } | null;
    const render = (style: Style) => {
      const lines: string[] = [];
      const rule = ([fill, left, join, right]: string[]) =>
        left! +
        widths.map((w) => fill!.repeat(w + 2 * padding)).join(join!) +
        right!;
      const row = (cells: readonly string[]) => {
        let line = style ? style.vertical : "";
        widths.forEach((w, c) => {
          if (c > 0) line += style ? style.vertical : "  ";
          const value = c < cells.length ? cells[c]! : "";
          const alignment = c < alignments.length ? alignments[c]! : 0;
          const gap = w - width(value);
          const before =
            alignment === 1 ? gap : alignment === 2 ? Math.floor(gap / 2) : 0;
          const pad = style ? padding : 0;
          line += " ".repeat(pad + before) + value;
          if (style || c < widths.length - 1)
            line += " ".repeat(gap - before + pad);
        });
        return style ? line + style.vertical : line.replace(/ +$/, "");
      };
      if (style) lines.push(rule(style.fills[0]!));
      if (header.length > 0) {
        lines.push(row(header));
        lines.push(
          style
            ? rule(style.fills[1]!)
            : widths.map((w) => "-".repeat(w)).join("  "),
        );
      }
      for (const r of rows) lines.push(row(r));
      if (style) lines.push(rule(style.fills[2]!));
      return lines;
    };
    const visible = (line: string) =>
      line.replace(/\x1b/g, "~").replace(/ /g, ".");
    const styles: [string, Style][] = [
      [
        "render",
        {
          fills: [
            ["─", "┌", "┬", "┐"],
            ["─", "├", "┼", "┤"],
            ["─", "└", "┴", "┘"],
          ],
          vertical: "│",
        },
      ],
      [
        "renderAscii",
        {
          fills: [
            ["-", "+", "+", "+"],
            ["-", "+", "+", "+"],
            ["-", "+", "+", "+"],
          ],
          vertical: "|",
        },
      ],
      ["renderPlain", null],
    ];
    for (const [method, style] of styles) {
      const out = fresh("txt");
      code.push(
        `local ${out}: String = ${name}.${method}();`,
        `printf("${method}:\\n");`,
        `loop (local i: int = 0; i < ${out}.length; i = i + 1) { local c: char = ${out}.data[i]; if (c == cast<char>(27)) { printf("~"); } else if (c == ' ') { printf("."); } else { printf("%c", c); } }`,
        `${out}.destroy();`,
      );
      output.push(`${method}:`, ...render(style).map(visible));
    }
    code.push(`${name}.destroy();`);
    return {
      imports: [
        'import [Table] from "std/table.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [String] from "std/string.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/graph` traversals and algorithms against direct models. */
  const graphBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const UNREACHABLE = "9223372036854775807";
    const n = int(1, 8);
    const directed = int(0, 1) === 1;
    const negative = int(0, 4) === 0;
    type Edge = { source: number; target: number; weight: number };
    const stored: Edge[] = []; // directed edges in storage order
    const adjacency: Edge[][] = Array.from({ length: n }, () => []);
    const name = fresh("g");
    code.push(
      `local ${name}: Graph = Graph.${directed ? "directedGraph" : "undirectedGraph"}(${n});`,
    );
    const link = (edge: Edge) => {
      stored.push(edge);
      adjacency[edge.source]!.push(edge);
    };
    const logicalEdges: Edge[] = []; // one per addEdge call
    for (let index = int(0, 14); index > 0; index--) {
      const source = int(0, n - 1);
      // Repeat an earlier edge now and then, so parallel edges come up.
      const target =
        int(0, 4) === 0 && adjacency[source]!.length > 0
          ? pick(adjacency[source]!).target
          : int(0, n - 1);
      const weight = negative && int(0, 3) === 0 ? int(-3, -1) : int(0, 9);
      code.push(
        weight === 1 && int(0, 1) === 0
          ? `${name}.connect(${source}, ${target});`
          : `${name}.addEdge(${source}, ${target}, ${weight});`,
      );
      link({ source, target, weight });
      if (!directed && source !== target)
        link({ source: target, target: source, weight });
      logicalEdges.push({ source, target, weight });
    }
    const list = (
      label: string,
      expr: string,
      values: readonly (number | string)[],
    ) => {
      const array = fresh("a");
      code.push(
        `local ${array}: Array<${typeof values[0] === "string" ? "long" : "int"}> = ${expr};`,
        `printf("${label}=");`,
        `loop (local i: int = 0; i < ${array}.len(); i = i + 1) { printf(" %ld", cast<long>(${array}.get(i))); }`,
        `printf("\\n");`,
        `${array}.destroy();`,
      );
      output.push(`${label}=${values.map((v) => ` ${v}`).join("")}`);
    };
    const start = int(0, n - 1);
    code.push(
      `printf("size=%d %d\\n", ${name}.len(), ${name}.edgeCount());`,
      `try { ${name}.addEdge(0, ${n}, 1); } catch (e: string) { printf("%s\\n", e); }`,
    );
    output.push(
      `size=${n} ${logicalEdges.length}`,
      "Graph vertex out of range",
    );
    const probe = int(0, n - 1);
    const other = int(0, n - 1);
    code.push(
      `printf("deg=%d %d\\n", ${name}.outDegree(${probe}), cast<int>(${name}.hasEdge(${probe}, ${other})));`,
    );
    output.push(
      `deg=${adjacency[probe]!.length} ${Number(adjacency[probe]!.some((e) => e.target === other))}`,
    );
    list(
      "nbrs",
      `${name}.neighbors(${probe})`,
      adjacency[probe]!.map((e) => e.target).reverse(),
    );

    // Breadth-first order follows edges in insertion order.
    const bfs: number[] = [start];
    const distance = Array<number>(n).fill(-1);
    distance[start] = 0;
    for (let cursor = 0; cursor < bfs.length; cursor++) {
      for (const edge of adjacency[bfs[cursor]!]!) {
        if (distance[edge.target]! < 0) {
          distance[edge.target] = distance[bfs[cursor]!]! + 1;
          bfs.push(edge.target);
        }
      }
    }
    list("bfs", `${name}.bfs(${start})`, bfs);
    list("hops", `${name}.bfsDistances(${start})`, distance);
    const dfs: number[] = [];
    const visit = (vertex: number) => {
      if (dfs.includes(vertex)) return;
      dfs.push(vertex);
      for (const edge of adjacency[vertex]!) visit(edge.target);
    };
    visit(start);
    list("dfs", `${name}.dfs(${start})`, dfs);

    // Shortest paths: Dijkstra rejects negative weights, Bellman-Ford finds
    // a reachable negative cycle.
    const relax = (rounds: number) => {
      const best: (number | undefined)[] = Array(n).fill(undefined);
      best[start] = 0;
      let changed = false;
      for (let round = 0; round < rounds; round++) {
        changed = false;
        for (const edge of stored) {
          const from = best[edge.source];
          if (from === undefined) continue;
          if (
            best[edge.target] === undefined ||
            from + edge.weight < best[edge.target]!
          ) {
            best[edge.target] = from + edge.weight;
            changed = true;
          }
        }
        if (!changed) break;
      }
      return { best, changed };
    };
    const shown = (best: readonly (number | undefined)[]) =>
      best.map((d) => (d === undefined ? UNREACHABLE : String(d)));
    const target = int(0, n - 1);
    if (stored.some((e) => e.weight < 0)) {
      code.push(
        `try { local d: Array<long> = ${name}.dijkstra(${start}); d.destroy(); } catch (e: string) { printf("%s\\n", e); }`,
      );
      output.push("Graph.dijkstra requires non-negative weights");
    } else {
      const { best } = relax(n);
      list("dist", `${name}.dijkstra(${start})`, shown(best));
      const path = fresh("path");
      code.push(
        `local ${path}: Array<int> = ${name}.shortestPath(${start}, ${target});`,
        `if (${path}.len() == 0) { printf("path=none\\n"); } else { printf("path=%d %d\\n", ${path}.get(0), ${path}.get(${path}.len() - 1)); }`,
        `${path}.destroy();`,
      );
      output.push(
        best[target] === undefined ? "path=none" : `path=${start} ${target}`,
      );
    }
    const bellman = relax(n);
    code.push(
      `match (${name}.bellmanFord(${start})) {`,
      `    Option<Array<long>>.Some(d) => { printf("bf="); loop (local i: int = 0; i < d.len(); i = i + 1) { printf(" %ld", d.get(i)); } printf("\\n"); d.destroy(); },`,
      `    Option<Array<long>>.None => printf("bf=cycle\\n"),`,
      `}`,
    );
    output.push(
      bellman.changed
        ? "bf=cycle"
        : `bf=${shown(bellman.best)
            .map((d) => ` ${d}`)
            .join("")}`,
    );

    // Kahn's algorithm takes the smallest ready vertex first.
    const indegree = Array<number>(n).fill(0);
    for (const edge of stored) indegree[edge.target]!++;
    const ready = indegree.flatMap((d, v) => (d === 0 ? [v] : []));
    const topo: number[] = [];
    while (ready.length > 0) {
      ready.sort((a, b) => a - b);
      const vertex = ready.shift()!;
      topo.push(vertex);
      for (const edge of adjacency[vertex]!) {
        if (--indegree[edge.target]! === 0) ready.push(edge.target);
      }
    }
    code.push(
      `match (${name}.topologicalSort()) {`,
      `    Option<Array<int>>.Some(t) => { printf("topo="); loop (local i: int = 0; i < t.len(); i = i + 1) { printf(" %d", t.get(i)); } printf("\\n"); t.destroy(); },`,
      `    Option<Array<int>>.None => printf("topo=none\\n"),`,
      `}`,
    );
    output.push(
      topo.length === n
        ? `topo=${topo.map((v) => ` ${v}`).join("")}`
        : "topo=none",
    );

    // Components treat edges as undirected.
    const parent = Array.from({ length: n }, (_, i) => i);
    const root = (x: number): number =>
      parent[x] === x ? x : root(parent[x]!);
    let cyclic = false;
    for (const edge of logicalEdges) {
      const a = root(edge.source);
      const b = root(edge.target);
      if (a === b) cyclic = true;
      else parent[b] = a;
    }
    const labels: number[] = [];
    const seenRoots: number[] = [];
    for (let v = 0; v < n; v++) {
      const r = root(v);
      if (!seenRoots.includes(r)) seenRoots.push(r);
      labels.push(seenRoots.indexOf(r));
    }
    const count = fresh("count");
    code.push(`local ${count}: int = 0;`);
    list("cc", `${name}.connectedComponents(&${count})`, labels);
    code.push(
      `printf("ccount=%d cycle=%d bip=%d\\n", ${count}, cast<int>(${name}.hasCycle()), cast<int>(${name}.isBipartite()));`,
    );
    const colour = Array<number>(n).fill(-1);
    let bipartite = true;
    for (let s = 0; s < n; s++) {
      if (colour[s]! >= 0) continue;
      colour[s] = 0;
      const queue = [s];
      while (queue.length > 0) {
        const v = queue.shift()!;
        for (const edge of stored) {
          for (const [a, b] of [
            [edge.source, edge.target],
            [edge.target, edge.source],
          ] as const) {
            if (a !== v) continue;
            if (colour[b]! < 0) {
              colour[b] = 1 - colour[v]!;
              queue.push(b);
            } else if (colour[b] === colour[v]) bipartite = false;
          }
        }
      }
    }
    output.push(
      `ccount=${seenRoots.length} cycle=${Number(directed ? topo.length !== n : cyclic)} bip=${Number(bipartite)}`,
    );

    if (directed) {
      // Strongly connected components as their smallest member, and labels
      // that never decrease along an edge.
      const reach = Array.from({ length: n }, (_, v) => {
        const seen = new Set([v]);
        const stack = [v];
        while (stack.length > 0) {
          for (const edge of adjacency[stack.pop()!]!) {
            if (!seen.has(edge.target)) {
              seen.add(edge.target);
              stack.push(edge.target);
            }
          }
        }
        return seen;
      });
      const smallest = Array.from({ length: n }, (_, v) =>
        Math.min(...[...reach[v]!].filter((u) => reach[u]!.has(v))),
      );
      const scc = fresh("scc");
      code.push(
        `local n${scc}: int = 0;`,
        `local ${scc}: Array<int> = ${name}.stronglyConnectedComponents(&n${scc});`,
        `printf("scc=%d", n${scc});`,
        `loop (local v: int = 0; v < ${n}; v = v + 1) { local low: int = v; loop (local u: int = 0; u < v; u = u + 1) { if (${scc}.get(u) == ${scc}.get(v)) { low = u; break; } } printf(" %d", low); }`,
        `local ordered${scc}: int = 1;`,
        `loop (local u: int = 0; u < ${n}; u = u + 1) { loop (local v: int = 0; v < ${n}; v = v + 1) { if (${name}.hasEdge(u, v) && ${scc}.get(u) > ${scc}.get(v)) { ordered${scc} = 0; } } }`,
        `printf(" ordered=%d\\n", ordered${scc});`,
        `${scc}.destroy();`,
      );
      output.push(
        `scc=${new Set(smallest).size}${smallest.map((s) => ` ${s}`).join("")} ordered=1`,
      );
    } else {
      // Kruskal's total is the same for every minimum spanning forest.
      const sorted = [...logicalEdges].sort((a, b) => a.weight - b.weight);
      const forest = Array.from({ length: n }, (_, i) => i);
      const find = (x: number): number =>
        forest[x] === x ? x : find(forest[x]!);
      let total = 0;
      let chosen = 0;
      for (const edge of sorted) {
        const a = find(edge.source);
        const b = find(edge.target);
        if (a !== b) {
          forest[b] = a;
          total += edge.weight;
          chosen++;
        }
      }
      const mst = fresh("mst");
      code.push(
        `local total${mst}: long = 0;`,
        `local ${mst}: Array<GraphEdge> = ${name}.minimumSpanningTree(&total${mst});`,
        `printf("mst=%d %ld\\n", ${mst}.len(), total${mst});`,
        `${mst}.destroy();`,
      );
      output.push(`mst=${chosen} ${total}`);
    }
    code.push(`${name}.destroy();`);
    return {
      imports: [
        'import [Graph], [GraphEdge] from "std/graph.bpl";',
        'import [Array] from "std/array.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/bits` helpers (and the integer intrinsics behind them) on BigInt. */
  const bitOpsBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const M64 = (1n << 64n) - 1n;
    const M32 = (1n << 32n) - 1n;
    const value64 = (): bigint =>
      pick([
        () => 0n,
        () => M64,
        () => 1n << BigInt(int(0, 63)),
        () => (1n << BigInt(int(0, 63))) - 1n,
        () => BigInt.asUintN(64, BigInt(int(-99999, 99999)) * 2654435761n),
        () => BigInt(int(0, 255)),
      ])();
    const pop = (v: bigint) => v.toString(2).replace(/0/g, "").length;
    const clz = (v: bigint, w: number) =>
      v === 0n ? w : w - v.toString(2).length;
    const ctz = (v: bigint, w: number) => {
      if (v === 0n) return w;
      let n = 0;
      while (((v >> BigInt(n)) & 1n) === 0n) n++;
      return n;
    };
    const rotl = (v: bigint, c: number, w: number) => {
      const s = BigInt(((c % w) + w) % w);
      const mask = (1n << BigInt(w)) - 1n;
      return s === 0n ? v : ((v << s) | (v >> (BigInt(w) - s))) & mask;
    };
    const swap = (v: bigint, w: number) => {
      let out = 0n;
      for (let i = 0; i < w / 8; i++)
        out = (out << 8n) | ((v >> BigInt(8 * i)) & 255n);
      return out;
    };
    const reverse = (v: bigint, w: number) =>
      BigInt(
        `0b${v.toString(2).padStart(w, "0").split("").reverse().join("")}`,
      );
    const mask = (w: number) =>
      w <= 0 ? 0n : w >= 64 ? M64 : (1n << BigInt(w)) - 1n;
    const ul = (v: bigint) => `cast<ulong>(${v})`;
    for (let index = int(2, 5); index > 0; index--) {
      const v = value64();
      const v32 = v & M32;
      const name = fresh("v");
      code.push(
        `local ${name}: ulong = ${int(0, 1) === 0 ? ul(v) : `cast<ulong>(${v >> 32n}) << cast<ulong>(32) | cast<ulong>(${v & M32})`};`,
        `local w${name}: uint = cast<uint>(${name});`,
        `printf("count=%d %d %d %d %d %d %d %d\\n", Bits.popCount64(${name}), Bits.popCount32(w${name}), Bits.leadingZeros64(${name}), Bits.leadingZeros32(w${name}), Bits.trailingZeros64(${name}), Bits.trailingZeros32(w${name}), Bits.parity64(${name}), Bits.parity32(w${name}));`,
      );
      output.push(
        `count=${pop(v)} ${pop(v32)} ${clz(v, 64)} ${clz(v32, 32)} ${ctz(v, 64)} ${ctz(v32, 32)} ${pop(v) & 1} ${pop(v32) & 1}`,
      );
      const count = pick([
        0,
        1,
        31,
        32,
        33,
        63,
        64,
        65,
        -1,
        -33,
        int(-200, 200),
      ]);
      code.push(
        `printf("rot=%lu %lu %u %u\\n", Bits.rotateLeft64(${name}, ${count}), Bits.rotateRight64(${name}, ${count}), Bits.rotateLeft32(w${name}, ${count}), Bits.rotateRight32(w${name}, ${count}));`,
        `printf("swap=%lu %u %lu %u\\n", Bits.byteSwap64(${name}), Bits.byteSwap32(w${name}), Bits.reverseBits64(${name}), Bits.reverseBits32(w${name}));`,
        `printf("bit=%d %d %d %d %lu %d\\n", cast<int>(Bits.isPowerOfTwo64(${name})), Bits.highestBit64(${name}), Bits.highestBit32(w${name}), Bits.lowestBit64(${name}), Bits.isolateLowest64(${name}), Bits.lowestBit32(w${name}));`,
      );
      output.push(
        `rot=${rotl(v, count, 64)} ${rotl(v, -count, 64)} ${rotl(v32, count, 32)} ${rotl(v32, -count, 32)}`,
        `swap=${swap(v, 64)} ${swap(v32, 32)} ${reverse(v, 64)} ${reverse(v32, 32)}`,
        `bit=${Number(v !== 0n && (v & (v - 1n)) === 0n)} ${63 - clz(v, 64)} ${31 - clz(v32, 32)} ${v === 0n ? -1 : ctz(v, 64)} ${v & -v & M64} ${v32 === 0n ? -1 : ctz(v32, 32)}`,
      );
      const offset = pick([-1, 0, 1, int(0, 63), 63, 64]);
      const width = pick([-1, 0, 1, int(1, 64), 64, 65]);
      const field = value64();
      const index = pick([-1, 0, int(0, 63), 63, 64]);
      const inRange = offset >= 0 && offset < 64 && width > 0;
      const fieldMask = (mask(width) << BigInt(Math.max(0, offset))) & M64;
      const bitOk = index >= 0 && index < 64;
      const bit = 1n << BigInt(Math.max(0, index));
      code.push(
        `printf("field=%lu %lu %lu\\n", Bits.mask64(${width}), Bits.extract64(${name}, ${offset}, ${width}), Bits.insert64(${name}, ${offset}, ${width}, ${ul(field)}));`,
        `printf("set=%d %lu %lu %lu\\n", cast<int>(Bits.testBit64(${name}, ${index})), Bits.setBit64(${name}, ${index}), Bits.clearBit64(${name}, ${index}), Bits.toggleBit64(${name}, ${index}));`,
      );
      output.push(
        `field=${mask(width)} ${inRange ? (v >> BigInt(offset)) & mask(width) : 0n} ${inRange ? (v & ~fieldMask & M64) | ((field << BigInt(offset)) & fieldMask) : v}`,
        `set=${Number(bitOk && ((v >> BigInt(index)) & 1n) === 1n)} ${bitOk ? v | bit : v} ${bitOk ? v & ~bit & M64 : v} ${bitOk ? v ^ bit : v}`,
      );
      const extendWidth = pick([0, 1, 8, int(1, 63), 64]);
      const extended =
        extendWidth <= 0 || extendWidth >= 64
          ? BigInt.asIntN(64, v)
          : BigInt.asIntN(extendWidth, v & mask(extendWidth));
      const gray = v ^ (v >> 1n);
      const binaryWidth = pick([0, 1, 5, int(1, 64), 64, 70]);
      const shownWidth = Math.min(64, Math.max(1, binaryWidth));
      code.push(
        `local text${name}: string = Bits.toBinary64(${name}, ${binaryWidth});`,
        `printf("misc=%ld %lu %lu %lu %s\\n", Bits.signExtend64(${name}, ${extendWidth}), Bits.toGray64(${name}), Bits.fromGray64(Bits.toGray64(${name})), Bits.interleave(w${name}, cast<uint>(${name} >> cast<ulong>(32))), text${name});`,
        `free(cast<*void>(text${name}));`,
      );
      let morton = 0n;
      for (let i = 0n; i < 32n; i++) {
        morton |= ((v32 >> i) & 1n) << (2n * i);
        morton |= (((v >> 32n) >> i) & 1n) << (2n * i + 1n);
      }
      output.push(
        `misc=${extended} ${gray} ${v} ${morton} ${(v & mask(shownWidth)).toString(2).padStart(shownWidth, "0")}`,
      );
      if (v <= 1n << 63n) {
        let next = 1n;
        while (next < v) next <<= 1n;
        code.push(`printf("next=%lu\\n", Bits.nextPowerOfTwo64(${name}));`);
        output.push(`next=${next}`);
      } else {
        code.push(
          `try { Bits.nextPowerOfTwo64(${name}); } catch (e: string) { printf("%s\\n", e); }`,
        );
        output.push("Bits.nextPowerOfTwo64 overflow");
      }
    }
    return {
      imports: [
        'import [Bits] from "std/bits.bpl";',
        'import [free] from "std/c.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/binary` cursors against a byte array model. */
  const binaryBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const size = int(0, 24);
    const bytes = Array<number>(size).fill(0);
    let writeAt = 0;
    const name = fresh("buf");
    code.push(
      `local ${name}: u8[${Math.max(1, size)}];`,
      `loop (local i: int = 0; i < ${Math.max(1, size)}; i = i + 1) { ${name}[i] = cast<u8>(0); }`,
      `local w${name}: ByteWriter = ByteWriter.new(&${name}[0], ${size});`,
    );
    const widthCall: Record<number, string> = {
      1: "U8",
      2: "U16",
      4: "U32",
      8: "U64",
    };
    const cType: Record<number, string> = {
      1: "u8",
      2: "u16",
      4: "u32",
      8: "u64",
    };
    for (let index = int(3, 12); index > 0; index--) {
      const width = int(0, 9);
      const little = int(0, 1) === 1;
      const limit =
        width >= 8 ? 1n << 64n : 1n << BigInt(8 * Math.max(0, width));
      // Values one past the range only exist below eight bytes.
      const value =
        width < 8 && int(0, 4) === 0
          ? limit + BigInt(int(0, 3))
          : BigInt.asUintN(64, BigInt(int(0, 1 << 30)) * 2654435761n) % limit;
      switch (int(0, 4)) {
        case 0: {
          const position = int(-1, size + 1);
          const ok = position >= 0 && position <= size;
          if (ok) writeAt = position;
          code.push(
            `printf("seek=%d %d\\n", cast<int>(w${name}.seek(${position})), w${name}.position());`,
          );
          output.push(`seek=${Number(ok)} ${writeAt}`);
          break;
        }
        case 1: {
          const count = int(-1, 4);
          const ok = count >= 0 && count <= size - writeAt;
          if (ok) writeAt += count;
          code.push(
            `printf("skip=%d %d\\n", cast<int>(w${name}.skip(${count})), w${name}.remaining());`,
          );
          output.push(`skip=${Number(ok)} ${size - writeAt}`);
          break;
        }
        default: {
          const ok =
            width >= 1 &&
            width <= 8 &&
            width <= size - writeAt &&
            (width === 8 ? value < 1n << 64n : value < limit);
          const stored = BigInt.asUintN(64, value);
          if (ok) {
            for (let i = 0; i < width; i++) {
              const shift = BigInt(8 * (little ? i : width - 1 - i));
              bytes[writeAt + i] = Number((stored >> shift) & 255n);
            }
            writeAt += width;
          }
          const typed = widthCall[width];
          code.push(
            typed !== undefined && BigInt.asUintN(8 * width, value) === value
              ? `printf("put=%d\\n", cast<int>(w${name}.write${typed}${width === 1 ? "" : little ? "LE" : "BE"}(cast<${cType[width]}>(${value}))));`
              : `printf("put=%d\\n", cast<int>(w${name}.writeUnsigned(cast<u64>(${stored}), ${width}, ${little})));`,
          );
          output.push(`put=${Number(ok)}`);
          break;
        }
      }
    }
    code.push(
      `printf("bytes=");`,
      `loop (local i: int = 0; i < ${size}; i = i + 1) { printf("%02x", cast<int>(${name}[i])); }`,
      `printf("\\n");`,
      `local r${name}: ByteReader = ByteReader.new(&${name}[0], ${size});`,
    );
    output.push(
      `bytes=${bytes.map((b) => b.toString(16).padStart(2, "0")).join("")}`,
    );
    let readAt = 0;
    for (let index = int(3, 10); index > 0; index--) {
      const width = int(0, 9);
      const little = int(0, 1) === 1;
      if (int(0, 4) === 0) {
        const position = int(-1, size + 1);
        if (position >= 0 && position <= size) readAt = position;
        code.push(`${`r${name}`}.seek(${position});`);
        continue;
      }
      const ok = width >= 1 && width <= 8 && width <= size - readAt;
      let value = 0n;
      if (ok) {
        for (let i = 0; i < width; i++) {
          const shift = BigInt(8 * (little ? i : width - 1 - i));
          value |= BigInt(bytes[readAt + i]!) << shift;
        }
        readAt += width;
      }
      const typed = widthCall[width];
      const call =
        typed !== undefined
          ? `r${name}.read${typed}${width === 1 ? "" : little ? "LE" : "BE"}()`
          : `r${name}.readUnsigned(${width}, ${little})`;
      const type = typed !== undefined ? cType[width]! : "u64";
      code.push(
        `match (${call}) { Option<${type}>.Some(x) => printf("get=%lu %d\\n", cast<u64>(x), r${name}.position()), Option<${type}>.None => printf("get=none %d\\n", r${name}.position()), }`,
      );
      output.push(ok ? `get=${value} ${readAt}` : `get=none ${readAt}`);
    }
    return {
      imports: [
        'import [ByteReader], [ByteWriter] from "std/binary.bpl";',
        'import [Option] from "std/option.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/arg_parser` on random command lines against a parsing model. */
  const argParserBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    type FlagSpec = {
      name: string;
      alias?: string;
      value: boolean;
      fallback?: string;
    };
    type CommandSpec = {
      name: string;
      flags: FlagSpec[];
      args: { name: string; required: boolean }[];
      subs: CommandSpec[];
      action: number;
    };
    const build: CommandSpec = {
      name: "build",
      flags: [
        { name: "--jobs", alias: "-j", value: true, fallback: "1" },
        { name: "--force", value: false },
      ],
      args: [
        { name: "target", required: true },
        { name: "extra", required: false },
      ],
      subs: [],
      action: int(2, 9),
    };
    const run: CommandSpec = {
      name: "run",
      flags: [{ name: "--out", alias: "-o", value: true }],
      args: [{ name: "name", required: true }],
      subs: [],
      action: int(10, 20),
    };
    const root: CommandSpec = {
      name: "app",
      flags: [
        { name: "--verbose", alias: "-v", value: false },
        { name: "--out", alias: "-o", value: true },
        { name: "--level", value: true, fallback: "3" },
        { name: "--dry", value: false },
      ],
      args: [{ name: "file", required: false }],
      subs: [build, run],
      action: 0,
    };
    const actions = [build, run].map((command) => ({
      command,
      frame: fresh("argAction"),
    }));
    const declarations = actions.map(
      ({ command, frame }) =>
        `frame ${frame}(parsed: *ParsedArgs) ret int { return ${command.action} + parsed.positional.len(); }`,
    );
    const words = [
      "--verbose",
      "-v",
      "--out",
      "-o",
      "x.txt",
      "--out=a=b",
      "-o=",
      "--level",
      "7",
      "--level=9",
      "--dry",
      "--dry=1",
      "-",
      "--",
      "build",
      "run",
      "--jobs",
      "-j",
      "4",
      "-5",
      "-1.5",
      "-1.2.3",
      "--force",
      "pos",
      "--unknown",
      "-x",
      "--outline",
      "t1",
      "t2",
    ];
    const argv = [
      "app",
      ...Array.from({ length: int(0, 8) }, () => pick(words)),
    ];

    // The model.
    const flags = new Map<string, string>();
    const positional: string[] = [];
    const path = ["app"];
    let errors = 0;
    let command = root;
    let start = 0;
    let ended = false;
    const set = (flag: FlagSpec, value: string) => {
      flags.set(flag.name, value);
      if (flag.alias) flags.set(flag.alias, value);
    };
    const defaults = (spec: CommandSpec) => {
      for (const flag of spec.flags) {
        if (flag.fallback !== undefined && !flags.has(flag.name))
          set(flag, flag.fallback);
      }
    };
    const validate = (spec: CommandSpec) => {
      spec.args.forEach((arg, i) => {
        if (arg.required && positional.length - start <= i) errors++;
      });
    };
    // A leading minus on a decimal operand (digits and at most one point)
    // is not an option prefix.
    const negative = (text: string) => {
      if (text[0] !== "-") return false;
      let digits = 0;
      let dot = false;
      for (const c of text.slice(1)) {
        if (c >= "0" && c <= "9") digits++;
        else if (c === "." && !dot) dot = true;
        else return false;
      }
      return digits > 0;
    };
    const names = (text: string, name: string) =>
      text.startsWith(name) &&
      (text.length === name.length || text[name.length] === "=");
    const optionLike = (text: string) =>
      text.startsWith("-") && text !== "-" && !negative(text);
    defaults(root);
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (!ended && arg === "--") {
        ended = true;
        continue;
      }
      const sub = ended ? undefined : command.subs.find((s) => s.name === arg);
      if (sub) {
        validate(command);
        start = positional.length;
        command = sub;
        defaults(command);
        path.push(sub.name);
        continue;
      }
      if (!ended && optionLike(arg)) {
        const flag = command.flags.find(
          (f) =>
            names(arg, f.name) ||
            (f.alias !== undefined && names(arg, f.alias)),
        );
        if (!flag) {
          errors++;
          continue;
        }
        const eq = arg.indexOf("=");
        if (eq >= 0) {
          if (flag.value) set(flag, arg.slice(eq + 1));
          else errors++;
        } else if (flag.value) {
          const next = argv[i + 1];
          if (next === undefined || optionLike(next)) errors++;
          else {
            set(flag, next);
            i++;
          }
        } else set(flag, "true");
        continue;
      }
      positional.push(arg);
    }
    validate(command);
    const exit =
      errors > 0
        ? 1
        : command.action === 0
          ? 0
          : command.action + positional.length;

    const name = fresh("cli");
    const emitCommand = (spec: CommandSpec, variable: string) => {
      code.push(
        `local ${variable}: *Command = Command.new("${spec.name}", "about ${spec.name}");`,
      );
      for (const flag of spec.flags) {
        const alias = flag.alias === undefined ? "nullptr" : `"${flag.alias}"`;
        const made = `Flag.new("${flag.name}", ${alias}, "a flag", ${flag.value})`;
        code.push(
          `${variable}.addFlag(${flag.fallback === undefined ? made : `${made}.withDefault("${flag.fallback}")`});`,
        );
      }
      for (const arg of spec.args) {
        code.push(
          `${variable}.addArgument(Argument.new("${arg.name}", "an argument", ${arg.required}));`,
        );
      }
      const action = actions.find((a) => a.command === spec);
      if (action) code.push(`${variable}.setAction(${action.frame});`);
    };
    emitCommand(root, name);
    for (const sub of root.subs) {
      const variable = fresh("sub");
      emitCommand(sub, variable);
      code.push(`${name}.addSubcommand(${variable});`);
    }
    const argvName = fresh("argv");
    code.push(
      `local ${argvName}: string[${argv.length}] = [${argv.map((a) => `"${a}"`).join(", ")}];`,
      `local args${argvName}: Args = Args.new(${argv.length}, &${argvName}[0]);`,
      `local parser${argvName}: ArgParser = ArgParser.new(${name});`,
      `local p${argvName}: *ParsedArgs = parser${argvName}.parse(&args${argvName});`,
      `printf("cli=%d %d path=", p${argvName}.errorCount, p${argvName}.exitCode);`,
      `loop (local i: int = 0; i < p${argvName}.commandPath.len(); i = i + 1) { printf("/%s", p${argvName}.commandPath.get(i).data); }`,
      `printf(" pos=");`,
      `loop (local i: int = 0; i < p${argvName}.positional.len(); i = i + 1) { printf("[%s]", p${argvName}.positional.get(i).data); }`,
      `printf("\\n");`,
    );
    output.push(
      `cli=${errors} ${exit} path=${path.map((p) => `/${p}`).join("")} pos=${positional.map((p) => `[${p}]`).join("")}`,
    );
    const probes = [
      "--verbose",
      "-v",
      "--out",
      "-o",
      "--level",
      "--dry",
      "--jobs",
      "-j",
      "--force",
    ];
    code.push(
      `printf("flags=");`,
      ...probes.map(
        (probe) =>
          `match (p${argvName}.getFlag("${probe}")) { Option<*String>.Some(v) => printf("[%s]", v.data), Option<*String>.None => printf("-"), }`,
      ),
      `printf("\\n");`,
      `local jobs${argvName}: int = -1;`,
      `printf("jobs=%d %d %d\\n", cast<int>(p${argvName}.flagInt("--jobs", &jobs${argvName})), jobs${argvName}, cast<int>(p${argvName}.hasFlag("--level")));`,
      `p${argvName}.destroy();`,
      `free(cast<*void>(p${argvName}));`,
      `${name}.destroy();`,
      `free(cast<*void>(${name}));`,
    );
    output.push(
      `flags=${probes.map((probe) => (flags.has(probe) ? `[${flags.get(probe)}]` : "-")).join("")}`,
    );
    const jobs = flags.get("--jobs");
    const jobsValue =
      jobs !== undefined && /^[+-]?\d+$/.test(jobs) ? Number(jobs) : undefined;
    output.push(
      `jobs=${Number(jobsValue !== undefined)} ${jobsValue ?? -1} ${Number(flags.has("--level"))}`,
    );
    return {
      imports: [
        'import [ArgParser], [Command], [Flag], [Argument], [ParsedArgs] from "std/arg_parser.bpl";',
        'import [Args] from "std/args.bpl";',
        'import [String] from "std/string.bpl";',
        'import [Option] from "std/option.bpl";',
        'import [free] from "std/c.bpl";',
      ],
      declarations,
      code,
      output,
    };
  };

  /** `std/string_utils` searching, splitting, case and escaping helpers. */
  const stringUtilsBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const escapeLiteral = (value: string) =>
      value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t")
        .replace(/\v/g, "\\x0b")
        .replace(/\f/g, "\\x0c");
    const lit = (value: string) => `"${escapeLiteral(value)}"`;
    const visible = (value: string) =>
      value.replace(/[\x00-\x1f]/g, (c) => `<${c.charCodeAt(0)}>`);
    const printVisible = (expr: string) =>
      `loop (local i: int = 0; i < ${expr}.length; i = i + 1) { local c: int = cast<int>(${expr}.data[i]); if (c < 32) { printf("<%d>", c); } else { printf("%c", c); } }`;
    // Prints a String result, then destroys it.
    const text = (label: string, expr: string, expected: string) => {
      const name = fresh("su");
      code.push(
        `local ${name}: String = ${expr};`,
        `printf("${label}=[");`,
        printVisible(name),
        `printf("]\\n");`,
        `${name}.destroy();`,
      );
      output.push(`${label}=[${visible(expected)}]`);
    };
    const list = (label: string, expr: string, expected: readonly string[]) => {
      const name = fresh("sl");
      code.push(
        `local ${name}: Array<String> = ${expr};`,
        `printf("${label}=%d", ${name}.len());`,
        `loop (local k: int = 0; k < ${name}.len(); k = k + 1) { local part: String = ${name}.get(k); printf("["); ${printVisible("part")} printf("]"); }`,
        `printf("\\n");`,
        `StringUtils.destroyAll(&${name});`,
      );
      output.push(
        `${label}=${expected.length}${expected.map((p) => `[${visible(p)}]`).join("")}`,
      );
    };
    const number = (
      label: string,
      expr: string,
      expected: number | boolean,
    ) => {
      code.push(`printf("${label}=%d\\n", cast<int>(${expr}));`);
      output.push(`${label}=${Number(expected)}`);
    };
    const word = (alphabet: string, max: number) =>
      Array.from(
        { length: int(0, max) },
        () => alphabet[int(0, alphabet.length - 1)],
      ).join("");
    const isSpace = (c: string) => " \t\n\r\v\f".includes(c);
    const value = word("abAB1 _-\t\n.", 12);
    const needle = pick(["", "a", "ab", "b ", "AB", value.slice(0, 2), "zz"]);

    // Searching.
    const count = (h: string, n: string) => {
      if (n === "") return 0;
      let total = 0;
      for (let i = 0; i + n.length <= h.length;) {
        if (h.startsWith(n, i)) {
          total++;
          i += n.length;
        } else i++;
      }
      return total;
    };
    number(
      "contains",
      `StringUtils.contains(${lit(value)}, ${lit(needle)})`,
      value.includes(needle),
    );
    number(
      "index",
      `StringUtils.indexOf(${lit(value)}, ${lit(needle)})`,
      value.indexOf(needle),
    );
    number(
      "last",
      `StringUtils.lastIndexOf(${lit(value)}, ${lit(needle)})`,
      value.lastIndexOf(needle),
    );
    number(
      "count",
      `StringUtils.countOccurrences(${lit(value)}, ${lit(needle)})`,
      count(value, needle),
    );
    const other = pick([
      value.toUpperCase(),
      value.toLowerCase(),
      word("abAB", 6),
      value + "a",
    ]);
    const lowerA = value.toLowerCase();
    const lowerB = other.toLowerCase();
    code.push(
      `printf("cmp=%d %d\\n", StringUtils.compareIgnoreCase(${lit(value)}, ${lit(other)}) < 0 ? -1 : (StringUtils.compareIgnoreCase(${lit(value)}, ${lit(other)}) > 0 ? 1 : 0), cast<int>(StringUtils.equalsIgnoreCase(${lit(value)}, ${lit(other)})));`,
    );
    output.push(
      `cmp=${lowerA < lowerB ? -1 : lowerA > lowerB ? 1 : 0} ${Number(lowerA === lowerB)}`,
    );
    const pattern = word("ab*", 6);
    const wildcard = new RegExp(
      `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[\\s\\S]*")}$`,
    );
    const subject = word("ab", 6);
    number(
      "wild",
      `StringUtils.matchesWildcard(${lit(pattern)}, ${lit(subject)})`,
      wildcard.test(subject),
    );
    number(
      "prefix",
      `StringUtils.commonPrefixLength(${lit(value)}, ${lit(other)})`,
      (() => {
        let i = 0;
        while (i < value.length && i < other.length && value[i] === other[i])
          i++;
        return i;
      })(),
    );
    const edit = (a: string, b: string) => {
      const row = Array.from({ length: b.length + 1 }, (_, j) => j);
      for (let i = 1; i <= a.length; i++) {
        let diagonal = row[0]!;
        row[0] = i;
        for (let j = 1; j <= b.length; j++) {
          const above = row[j]!;
          row[j] = Math.min(
            diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
            above + 1,
            row[j - 1]! + 1,
          );
          diagonal = above;
        }
      }
      return row[b.length]!;
    };
    number(
      "edit",
      `StringUtils.editDistance(${lit(value)}, ${lit(other)})`,
      edit(value, other),
    );

    // Trimming and splitting.
    const trimStart = (s: string) => s.replace(/^[ \t\n\r\v\f]+/, "");
    const trimEnd = (s: string) => s.replace(/[ \t\n\r\v\f]+$/, "");
    number(
      "blank",
      `StringUtils.isBlank(${lit(value)})`,
      [...value].every(isSpace),
    );
    text(
      "trim",
      `StringUtils.trimWhitespace(${lit(value)})`,
      trimEnd(trimStart(value)),
    );
    text("ltrim", `StringUtils.trimStart(${lit(value)})`, trimStart(value));
    text("rtrim", `StringUtils.trimEnd(${lit(value)})`, trimEnd(value));
    const chars = word("a_.-", 3);
    let from = 0;
    let to = value.length;
    while (from < to && chars.includes(value[from]!)) from++;
    while (to > from && chars.includes(value[to - 1]!)) to--;
    text(
      "chars",
      `StringUtils.trimChars(${lit(value)}, ${lit(chars)})`,
      value.slice(from, to),
    );
    text(
      "nopre",
      `StringUtils.removePrefix(${lit(value)}, ${lit(needle)})`,
      value.startsWith(needle) ? value.slice(needle.length) : value,
    );
    text(
      "nosuf",
      `StringUtils.removeSuffix(${lit(value)}, ${lit(needle)})`,
      value.endsWith(needle)
        ? value.slice(0, value.length - needle.length)
        : value,
    );
    list(
      "split",
      `StringUtils.splitBy(${lit(value)}, ${lit(needle)})`,
      needle === "" ? [value] : value.split(needle),
    );
    list(
      "words",
      `StringUtils.splitWhitespace(${lit(value)})`,
      value.split(/[ \t\n\r\v\f]+/).filter((p) => p !== ""),
    );
    const lines = value.split(/\r\n|\n|\r/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    list("lines", `StringUtils.splitLines(${lit(value)})`, lines);
    const parts = Array.from({ length: int(0, 3) }, () => word("ab", 3));
    const joined = fresh("join");
    code.push(`local ${joined}: Array<String> = Array<String>.new(4);`);
    for (const part of parts)
      code.push(`${joined}.push(String.new(${lit(part)}));`);
    text(
      "join",
      `StringUtils.joinStrings(&${joined}, ${lit(needle)})`,
      parts.join(needle),
    );
    code.push(`StringUtils.destroyAll(&${joined});`);

    // Case conversion.
    const identifier = word("abAB1_- ", 12);
    const lower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const upper = (s: string) => s.replace(/[a-z]/g, (c) => c.toUpperCase());
    text(
      "lower",
      `StringUtils.toLowerAscii(${lit(identifier)})`,
      lower(identifier),
    );
    text(
      "upper",
      `StringUtils.toUpperAscii(${lit(identifier)})`,
      upper(identifier),
    );
    text(
      "cap",
      `StringUtils.capitalize(${lit(identifier)})`,
      upper(identifier.slice(0, 1)) + identifier.slice(1),
    );
    let start = true;
    let title = "";
    for (const c of identifier) {
      if (isSpace(c)) {
        start = true;
        title += c;
      } else {
        title += start ? upper(c) : lower(c);
        start = false;
      }
    }
    text("title", `StringUtils.toTitleCase(${lit(identifier)})`, title);
    // Words split at non-alphanumeric bytes, before a capital that follows a
    // lower-case letter or digit, and before the last capital of a run.
    const words: string[] = [];
    let current = "";
    for (let i = 0; i < identifier.length; i++) {
      const c = identifier[i]!;
      if (!/[A-Za-z0-9]/.test(c)) {
        if (current) words.push(current);
        current = "";
        continue;
      }
      if (current && /[A-Z]/.test(c)) {
        const previous = identifier[i - 1]!;
        const next = identifier[i + 1] ?? "";
        if (
          /[a-z0-9]/.test(previous) ||
          (/[A-Z]/.test(previous) && /[a-z]/.test(next))
        ) {
          words.push(current);
          current = "";
        }
      }
      current += c;
    }
    if (current) words.push(current);
    const lowered = words.map(lower);
    const capital = (w: string) => upper(w.slice(0, 1)) + w.slice(1);
    text(
      "snake",
      `StringUtils.toSnakeCase(${lit(identifier)})`,
      lowered.join("_"),
    );
    text(
      "kebab",
      `StringUtils.toKebabCase(${lit(identifier)})`,
      lowered.join("-"),
    );
    text(
      "camel",
      `StringUtils.toCamelCase(${lit(identifier)})`,
      lowered.map((w, i) => (i === 0 ? w : capital(w))).join(""),
    );
    text(
      "pascal",
      `StringUtils.toPascalCase(${lit(identifier)})`,
      lowered.map(capital).join(""),
    );

    // Layout.
    const width = int(-1, 16);
    const fill = pick(["*", ".", " "]);
    const total = width - value.length;
    const left = total > 0 ? Math.floor(total / 2) : 0;
    text(
      "pad",
      `StringUtils.padCenter(${lit(value)}, ${width}, '${fill}')`,
      fill.repeat(left) +
        value +
        fill.repeat(Math.max(0, width - left - value.length)),
    );
    const times = int(-1, 3);
    text(
      "repeat",
      `StringUtils.repeat(${lit(needle)}, ${times})`,
      needle.repeat(Math.max(0, times)),
    );
    const ellipsis = pick(["", ".", "..."]);
    text(
      "cut",
      `StringUtils.truncate(${lit(value)}, ${width}, "${ellipsis}")`,
      value.length <= width
        ? value
        : ellipsis.length >= width
          ? ellipsis.slice(0, Math.max(0, width))
          : value.slice(0, width - ellipsis.length) + ellipsis,
    );
    const wrapWidth = int(1, 8);
    let wrapped = "";
    let lineLength = 0;
    for (const w of value.split(/[ \t\n\r\v\f]+/).filter((p) => p !== "")) {
      if (lineLength > 0 && lineLength + 1 + w.length > wrapWidth) {
        wrapped += "\n";
        lineLength = 0;
      } else if (lineLength > 0) {
        wrapped += " ";
        lineLength++;
      }
      wrapped += w;
      lineLength += w.length;
    }
    text("wrap", `StringUtils.wordWrap(${lit(value)}, ${wrapWidth})`, wrapped);

    // Escaping round trip, and malformed escapes.
    const raw = word('ab"\\\n\t\r\x01\x7f', 8);
    const escaped = [...raw]
      .map((c) => {
        const code = c.charCodeAt(0);
        if (c === "\n") return "\\n";
        if (c === "\t") return "\\t";
        if (c === "\r") return "\\r";
        if (c === '"') return '\\"';
        if (c === "\\") return "\\\\";
        if (code < 32 || code === 127)
          return `\\x${code.toString(16).padStart(2, "0")}`;
        return c;
      })
      .join("");
    text("esc", `StringUtils.escape(${lit(raw)})`, escaped);
    text("unesc", `StringUtils.unescape(${lit(escaped)})`, raw);
    const bad = pick(["\\", "ab\\", "\\x4", "\\xg1", "\\q"]);
    const badMessage = bad.endsWith("\\")
      ? "StringUtils.unescape: trailing backslash"
      : bad.startsWith("\\x")
        ? "StringUtils.unescape: bad \\x escape"
        : "StringUtils.unescape: unknown escape";
    code.push(
      `try { local u: String = StringUtils.unescape(${lit(bad)}); u.destroy(); printf("bad=ok\\n"); } catch (e: string) { printf("bad=%s\\n", e); }`,
    );
    output.push(`bad=${badMessage}`);
    return {
      imports: [
        'import [StringUtils] from "std/string_utils.bpl";',
        'import [String] from "std/string.bpl";',
        'import [Array] from "std/array.bpl";',
      ],
      code,
      output,
    };
  };

  // Keyed by name so that `only` can select blocks.
  /** `std/range` against a BigInt model of start, end and step. */
  const rangeBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const INT_MIN = -2147483648n;
    const INT_MAX = 2147483647n;
    const fits = (value: bigint) => value >= INT_MIN && value <= INT_MAX;
    const intValue = (): bigint =>
      pick([
        () => BigInt(int(-20, 20)),
        () => INT_MIN + BigInt(int(0, 3)),
        () => INT_MAX - BigInt(int(0, 3)),
        () => BigInt(int(-2147483648, 2147483647)),
        () => BigInt(int(-100000, 100000)),
      ])();
    const stepValue = (): bigint =>
      pick([
        () => BigInt(pick([1, -1, 2, -2, 3, -3, 7, -7])),
        () => 0n,
        () => INT_MIN,
        () => INT_MAX,
        () => BigInt(int(-2147483648, 2147483647)),
        () => BigInt(int(-50000, 50000)),
        () => BigInt(int(-20, 20)),
      ])();
    interface Model {
      start: bigint;
      end: bigint;
      step: bigint;
    }
    const count = (r: Model): bigint => {
      if (r.step > 0n) {
        return r.start >= r.end ? 0n : (r.end - r.start + r.step - 1n) / r.step;
      }
      if (r.step < 0n) {
        return r.start <= r.end
          ? 0n
          : (r.start - r.end - r.step - 1n) / -r.step;
      }
      return 0n;
    };
    const contains = (r: Model, value: bigint): boolean => {
      if (r.step > 0n) {
        return (
          value >= r.start && value < r.end && (value - r.start) % r.step === 0n
        );
      }
      if (r.step < 0n) {
        return (
          value <= r.start &&
          value > r.end &&
          (r.start - value) % -r.step === 0n
        );
      }
      return false;
    };
    const ranges: { name: string; model: Model; used?: boolean }[] = [];
    const lengthOf = (name: string, r: Model) => {
      const n = count(r);
      code.push(
        `try { printf("len=%d\\n", ${name}.len()); } catch { printf("len=throw\\n"); }`,
      );
      output.push(n > INT_MAX ? "len=throw" : `len=${n}`);
    };
    const create = () => {
      const name = fresh("range");
      let model: Model;
      let expr: string;
      switch (int(0, 4)) {
        case 0: {
          const end = intValue();
          model = { start: 0n, end, step: 1n };
          expr = `Range.until(${end})`;
          break;
        }
        case 1: {
          const start = intValue();
          const end = intValue();
          model = { start, end, step: 1n };
          expr = `Range.between(${start}, ${end})`;
          break;
        }
        case 2: {
          const start = intValue();
          const end = intValue();
          model = { start, end: end + 1n, step: 1n };
          expr = `Range.betweenInclusive(${start}, ${end})`;
          break;
        }
        default: {
          const start = intValue();
          const end = intValue();
          const step = stepValue();
          model = { start, end, step };
          expr = `Range.new(${start}, ${end}, ${step})`;
          break;
        }
      }
      code.push(`local ${name}: Range = ${expr};`);
      ranges.push({ name, model });
    };
    create();
    for (let index = int(8, 24); index > 0; index--) {
      const target = pick(ranges);
      const r = target.model;
      const n = count(r);
      const operation = int(0, 6);
      if (operation === 0) {
        create();
        continue;
      }
      target.used = true;
      switch (operation) {
        case 1:
          lengthOf(target.name, r);
          break;
        case 2: {
          const k = BigInt(int(0, 3));
          const candidates = [
            r.start + k * r.step,
            r.start + k * r.step + 1n,
            r.start + (n - 1n) * r.step,
            r.end,
            r.end - 1n,
            r.start - 1n,
            INT_MIN,
            INT_MAX,
            intValue(),
          ].filter(fits);
          const value = pick(candidates.length > 0 ? candidates : [0n]);
          code.push(
            `printf("contains=%d\\n", cast<int>(${target.name}.contains(${value})));`,
          );
          output.push(`contains=${Number(contains(r, value))}`);
          break;
        }
        case 3: {
          const candidates = [0n, 1n, n - 1n, n, n + 1n, -1n, INT_MAX, INT_MIN];
          if (n > 0n) {
            candidates.push(
              BigInt(int(0, Number(n > 1000000n ? 1000000n : n - 1n))),
            );
          }
          const position = pick(candidates.filter(fits));
          const value = r.start + position * r.step;
          const valid = position >= 0n && position < n && fits(value);
          const indexed = int(0, 1) === 0;
          code.push(
            `try { printf("get=%d\\n", ${indexed ? `${target.name}[${position}]` : `${target.name}.get(${position})`}); } catch { printf("get=throw\\n"); }`,
          );
          output.push(valid ? `get=${value}` : "get=throw");
          break;
        }
        case 4: {
          const name = fresh("range");
          code.push(
            `local ${name}: Range = ${target.name};`,
            `try { ${name} = ${target.name}.reverse(); printf("rev=ok\\n"); } catch { printf("rev=throw\\n"); }`,
          );
          let model = { ...r };
          if (n > INT_MAX) {
            output.push("rev=throw");
          } else {
            output.push("rev=ok");
            if (n > 0n) {
              model = {
                start: r.start + (n - 1n) * r.step,
                end: r.start - r.step,
                step: -r.step,
              };
            }
          }
          ranges.push({ name, model });
          break;
        }
        default: {
          const other = pick(ranges);
          other.used = true;
          const o = other.model;
          const equal =
            r.start === o.start && r.end === o.end && r.step === o.step;
          code.push(
            `printf("eq=%d %d\\n", cast<int>(${target.name} == ${other.name}), cast<int>(${target.name} != ${other.name}));`,
          );
          output.push(`eq=${Number(equal)} ${Number(!equal)}`);
          break;
        }
      }
    }
    for (const range of ranges) {
      if (!range.used) lengthOf(range.name, range.model);
    }
    return {
      imports: ['import [Range] from "std/range.bpl";'],
      code,
      output,
    };
  };

  /** `std/iter` pipelines against JavaScript arrays with 32-bit wrapping. */
  const iterBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const arrays: string[] = [];
    const wrap = (value: number) => value | 0;
    const mod = (a: number, b: number) => a % b;
    const extreme = () =>
      pick([
        () => int(-20, 20),
        () => 2147483647 - int(0, 2),
        () => -2147483648 + int(0, 2),
        () => int(-2147483648, 2147483647),
      ])();
    const optionLine = (label: string, expr: string, value: number | null) => {
      code.push(
        `match (${expr}) { Option<int>.Some(v) => printf("${label}=some %d\\n", v), Option<int>.None => printf("${label}=none\\n"), }`,
      );
      output.push(value === null ? `${label}=none` : `${label}=some ${value}`);
    };
    const source = (): { name: string; values: number[] } => {
      const name = fresh("it");
      switch (int(0, 7)) {
        case 0: {
          const a = int(-10, 20);
          const b = int(-10, 20);
          code.push(`local ${name}: Iter<int> = iterRange(${a}, ${b});`);
          const values: number[] = [];
          for (let x = a; x < b; x++) values.push(x);
          return { name, values };
        }
        case 1: {
          const a = int(-20, 20);
          const b = int(-20, 20);
          const step = pick([1, 2, 3, 5, -1, -2, -3, -5]);
          code.push(
            `local ${name}: Iter<int> = iterRangeStep(${a}, ${b}, ${step});`,
          );
          const values: number[] = [];
          for (let x = a; step > 0 ? x < b : x > b; x += step) values.push(x);
          return { name, values };
        }
        case 2: {
          const array = fresh("items");
          const values = Array.from({ length: int(0, 8) }, extreme);
          code.push(
            `local ${array}: Array<int> = Array<int>.new(4);`,
            ...values.map((v) => `${array}.push(${v});`),
            `local ${name}: Iter<int> = Iter<int>.fromArray(&${array});`,
          );
          arrays.push(array);
          return { name, values };
        }
        case 3: {
          const counter = fresh("counter");
          const start = pick([int(-5, 5), 2147483647 - int(0, 3)]);
          const count = int(-1, 7);
          code.push(
            `local ${counter}: Iter<int> = iterCounter(${start});`,
            `local ${name}: Iter<int> = ${counter}.take(${count});`,
          );
          return {
            name,
            values: Array.from({ length: Math.max(count, 0) }, (_, i) =>
              wrap(start + i),
            ),
          };
        }
        case 4: {
          const value = extreme();
          const count = int(-1, 6);
          code.push(
            `local ${name}: Iter<int> = Iter<int>.repeatN(${value}, ${count});`,
          );
          return {
            name,
            values: Array.from({ length: Math.max(count, 0) }, () => value),
          };
        }
        case 5: {
          const value = extreme();
          code.push(`local ${name}: Iter<int> = Iter<int>.once(${value});`);
          return { name, values: [value] };
        }
        case 6:
          code.push(`local ${name}: Iter<int> = Iter<int>.empty();`);
          return { name, values: [] };
        default: {
          const first = int(0, 20);
          const limit = int(0, 500);
          code.push(
            `local ${name}: Iter<int> = Iter<int>.successors(${first}, |x: int| ret Option<int> { if (x < ${limit}) { return Option<int>.Some(x * 2 + 1); } return Option<int>.None; });`,
          );
          const values = [first];
          while (values[values.length - 1]! < limit) {
            values.push(values[values.length - 1]! * 2 + 1);
          }
          return { name, values };
        }
      }
    };
    let { name: current, values } = source();
    for (let adapters = int(0, 5); adapters > 0; adapters--) {
      const next = fresh("it");
      const from = current;
      const link = (expr: string) =>
        code.push(`local ${next}: Iter<int> = ${expr};`);
      switch (int(0, 15)) {
        case 0: {
          const k = int(-3, 3);
          const c = extreme();
          link(
            `${from}.map<int>(|x: int| ret int { return x * ${k} + ${c}; })`,
          );
          values = values.map((x) => wrap(Math.imul(x, k) + c));
          break;
        }
        case 1: {
          const m = int(2, 5);
          const r = int(-(m - 1), m - 1);
          link(
            `${from}.filter(|x: int| ret bool { return x % ${m} == ${r}; })`,
          );
          values = values.filter((x) => mod(x, m) === r);
          break;
        }
        case 2: {
          const n = int(-1, 8);
          link(`${from}.take(${n})`);
          values = values.slice(0, Math.max(n, 0));
          break;
        }
        case 3: {
          const n = int(-1, 6);
          link(`${from}.skip(${n})`);
          values = values.slice(Math.max(n, 0));
          break;
        }
        case 4: {
          const c = pick([int(-10, 20), extreme()]);
          link(`${from}.takeWhile(|x: int| ret bool { return x < ${c}; })`);
          const stop = values.findIndex((x) => !(x < c));
          values = stop < 0 ? values : values.slice(0, stop);
          break;
        }
        case 5: {
          const c = pick([int(-10, 20), extreme()]);
          link(`${from}.skipWhile(|x: int| ret bool { return x < ${c}; })`);
          const stop = values.findIndex((x) => !(x < c));
          values = stop < 0 ? [] : values.slice(stop);
          break;
        }
        case 6: {
          const step = int(1, 3);
          link(`${from}.stepBy(${step})`);
          values = values.filter((_, i) => i % step === 0);
          break;
        }
        case 7: {
          const other = source();
          link(`${from}.chain(${other.name})`);
          values = [...values, ...other.values];
          break;
        }
        case 8: {
          const initial = extreme();
          link(
            `${from}.scan<int>(${initial}, |s: int, x: int| ret int { return s + x; })`,
          );
          let state = initial;
          values = values.map((x) => (state = wrap(state + x)));
          break;
        }
        case 9: {
          const parity = int(0, 1) === 0;
          link(
            `${from}.dedupBy(|a: int, b: int| ret bool { return ${parity ? "a % 2 == b % 2" : "a == b"}; })`,
          );
          const same = (a: number, b: number) =>
            parity ? mod(a, 2) === mod(b, 2) : a === b;
          const kept: number[] = [];
          for (const x of values) {
            if (kept.length === 0 || !same(kept[kept.length - 1]!, x)) {
              kept.push(x);
            }
          }
          values = kept;
          break;
        }
        case 10:
          link(`${from}.fuse()`);
          break;
        case 11: {
          const m = int(2, 4);
          link(
            `${from}.filterMap<int>(|x: int| ret Option<int> { if (x % ${m} == 0) { return Option<int>.Some(x / ${m}); } return Option<int>.None; })`,
          );
          values = values
            .filter((x) => mod(x, m) === 0)
            .map((x) => Math.trunc(x / m));
          break;
        }
        case 12:
          link(
            `${from}.flatMap<int>(|x: int| ret Iter<int> { return Iter<int>.repeatN(x, ((x % 3) + 3) % 3); })`,
          );
          values = values.flatMap((x) =>
            Array.from({ length: ((x % 3) + 3) % 3 }, () => x),
          );
          break;
        case 13: {
          const pairs = fresh("pairs");
          code.push(
            `local ${pairs}: Iter<Enumerated<int>> = iterEnumerate<int>(${from});`,
          );
          link(
            `${pairs}.map<int>(|p: Enumerated<int>| ret int { return p.index * 100 + p.value; })`,
          );
          values = values.map((x, i) => wrap(i * 100 + x));
          break;
        }
        case 14: {
          const other = source();
          const pairs = fresh("pairs");
          code.push(
            `local ${pairs}: Iter<Zipped<int, int>> = ${from}.zip<int>(${other.name});`,
          );
          link(
            `${pairs}.map<int>(|p: Zipped<int, int>| ret int { return p.first - p.second; })`,
          );
          const length = Math.min(values.length, other.values.length);
          values = values
            .slice(0, length)
            .map((x, i) => wrap(x - other.values[i]!));
          break;
        }
        default: {
          const size = int(1, 4);
          const chunks = fresh("chunks");
          code.push(
            `local ${chunks}: Iter<Array<int>> = iterChunks<int>(${from}, ${size});`,
          );
          link(
            `${chunks}.map<int>(|chunk: Array<int>| ret int { local total: int = chunk.length * 1000; loop (local i: int = 0; i < chunk.length; i = i + 1) { total = total + chunk.get(i); } chunk.destroy(); return total; })`,
          );
          const sums: number[] = [];
          for (let i = 0; i < values.length; i += size) {
            const chunk = values.slice(i, i + size);
            sums.push(chunk.reduce((t, x) => wrap(t + x), chunk.length * 1000));
          }
          values = sums;
          break;
        }
      }
      current = next;
    }
    const it = current;
    let destroyIterator = true;
    const compareKey = int(0, 1) === 0;
    switch (int(0, 15)) {
      case 0: {
        const out = fresh("out");
        code.push(
          `local ${out}: Array<int> = ${it}.collect();`,
          `printf("collect=%d:", ${out}.length);`,
          `loop (local i: int = 0; i < ${out}.length; i = i + 1) { printf(" %d", ${out}.get(i)); }`,
          `printf("\\n");`,
          `${out}.destroy();`,
        );
        output.push(
          `collect=${values.length}:${values.map((v) => ` ${v}`).join("")}`,
        );
        break;
      }
      case 1:
        code.push(`printf("count=%d\\n", ${it}.count());`);
        output.push(`count=${values.length}`);
        break;
      case 2:
        code.push(`printf("sum=%ld\\n", sumInt(&${it}));`);
        output.push(`sum=${values.reduce((t, x) => t + BigInt(x), 0n)}`);
        break;
      case 3: {
        code.push(
          `printf("fold=%ld\\n", ${it}.fold<long>(cast<long>(1), |acc: long, x: int| ret long { return acc * cast<long>(3) + cast<long>(x); }));`,
        );
        const folded = values.reduce(
          (acc, x) => BigInt.asIntN(64, acc * 3n + BigInt(x)),
          1n,
        );
        output.push(`fold=${folded}`);
        break;
      }
      case 4:
        optionLine(
          "reduce",
          `${it}.reduce(|a: int, b: int| ret int { return a - b; })`,
          values.length === 0
            ? null
            : values.slice(1).reduce((a, b) => wrap(a - b), values[0]!),
        );
        break;
      case 5: {
        const c = pick([int(-10, 20), extreme()]);
        const any = int(0, 1) === 0;
        code.push(
          `printf("${any ? "any" : "all"}=%d\\n", cast<int>(${it}.${any ? "any" : "all"}(|x: int| ret bool { return x > ${c}; })));`,
        );
        output.push(
          `${any ? "any" : "all"}=${Number(any ? values.some((x) => x > c) : values.every((x) => x > c))}`,
        );
        break;
      }
      case 6: {
        const m = int(2, 4);
        const r = int(0, m - 1);
        const predicate = `|x: int| ret bool { return x % ${m} == ${r}; }`;
        const index = values.findIndex((x) => mod(x, m) === r);
        if (int(0, 1) === 0) {
          optionLine(
            "find",
            `${it}.find(${predicate})`,
            index < 0 ? null : values[index]!,
          );
        } else {
          optionLine(
            "position",
            `${it}.position(${predicate})`,
            index < 0 ? null : index,
          );
        }
        break;
      }
      case 7:
        optionLine(
          "last",
          `${it}.last()`,
          values.length === 0 ? null : values[values.length - 1]!,
        );
        break;
      case 8: {
        const index = int(-1, 6);
        optionLine(
          "nth",
          `${it}.nth(${index})`,
          index >= 0 && index < values.length ? values[index]! : null,
        );
        break;
      }
      case 9: {
        const min = int(0, 1) === 0;
        optionLine(
          min ? "min" : "max",
          `${min ? "minInt" : "maxInt"}(&${it})`,
          values.length === 0
            ? null
            : min
              ? Math.min(...values)
              : Math.max(...values),
        );
        break;
      }
      case 10: {
        const count = int(-1, 6);
        const skipped = fresh("skipped");
        code.push(
          `local ${skipped}: int = ${it}.advanceBy(${count});`,
          `printf("advance=%d rest=%d\\n", ${skipped}, ${it}.count());`,
        );
        const taken = Math.min(Math.max(count, 0), values.length);
        output.push(`advance=${taken} rest=${values.length - taken}`);
        break;
      }
      case 11: {
        const yes = fresh("yes");
        const no = fresh("no");
        code.push(
          `local (${yes}: Array<int>, ${no}: Array<int>) = ${it}.partition(|x: int| ret bool { return x % 2 == 0; });`,
          `printf("partition=%d %d", ${yes}.length, ${no}.length);`,
          `loop (local i: int = 0; i < ${yes}.length; i = i + 1) { printf(" %d", ${yes}.get(i)); }`,
          `printf(" |");`,
          `loop (local i: int = 0; i < ${no}.length; i = i + 1) { printf(" %d", ${no}.get(i)); }`,
          `printf("\\n");`,
          `${yes}.destroy();`,
          `${no}.destroy();`,
        );
        const even = values.filter((x) => mod(x, 2) === 0);
        const odd = values.filter((x) => mod(x, 2) !== 0);
        output.push(
          `partition=${even.length} ${odd.length}${even.map((v) => ` ${v}`).join("")} |${odd.map((v) => ` ${v}`).join("")}`,
        );
        break;
      }
      case 12: {
        const out = fresh("sorted");
        const key = compareKey ? "((a % 3) + 3) % 3" : "a";
        const keyB = compareKey ? "((b % 3) + 3) % 3" : "b";
        code.push(
          `local ${out}: Array<int> = ${it}.sortedBy(|a: int, b: int| ret int { if (${key} < ${keyB}) { return -1; } if (${key} > ${keyB}) { return 1; } return 0; });`,
          `printf("sorted=%d:", ${out}.length);`,
          `loop (local i: int = 0; i < ${out}.length; i = i + 1) { printf(" %d", ${out}.get(i)); }`,
          `printf("\\n");`,
          `${out}.destroy();`,
        );
        const keyOf = (x: number) => (compareKey ? ((x % 3) + 3) % 3 : x);
        const sorted = [...values].sort((a, b) => keyOf(a) - keyOf(b));
        output.push(
          `sorted=${sorted.length}:${sorted.map((v) => ` ${v}`).join("")}`,
        );
        break;
      }
      default: {
        const peek = fresh("peek");
        code.push(`local ${peek}: Peekable<int> = ${it}.peekable();`);
        destroyIterator = false;
        let position = 0;
        for (let step = int(1, 6); step > 0; step--) {
          const at = position < values.length ? values[position]! : null;
          switch (int(0, 2)) {
            case 0:
              optionLine("peek", `${peek}.peek()`, at);
              break;
            case 1:
              optionLine("next", `${peek}.next()`, at);
              if (at !== null) position++;
              break;
            default: {
              const c = int(-10, 20);
              const taken = at !== null && at < c;
              optionLine(
                "nextIf",
                `${peek}.nextIf(|x: int| ret bool { return x < ${c}; })`,
                taken ? at : null,
              );
              if (taken) position++;
              break;
            }
          }
        }
        code.push(`${peek}.destroy();`);
        break;
      }
    }
    if (destroyIterator) code.push(`${it}.destroy();`);
    for (const array of arrays) code.push(`${array}.destroy();`);
    const text = code.join("\n");
    const iterNames = [
      "[Iter]",
      "[Peekable]",
      "[Enumerated]",
      "[Zipped]",
      "iterEnumerate",
      "iterChunks",
      "iterRange",
      "iterRangeStep",
      "iterCounter",
      "sumInt",
      "minInt",
      "maxInt",
    ];
    return {
      imports: [
        'import [Array] from "std/array.bpl";',
        'import [Option] from "std/option.bpl";',
        `import ${iterNames
          .filter((name) =>
            new RegExp(`\\b${name.replace(/[[\]]/g, "")}\\b`).test(text),
          )
          .join(", ")} from "std/iter.bpl";`,
      ],
      code,
      output,
    };
  };

  /**
   * `std/semver` against the Semantic Versioning 2.0.0 grammar and
   * precedence, and npm's range rules (each comparator desugared to plain
   * `>=`, `>`, `<`, `<=`, `=` bounds, as node-semver does).
   */
  const semverBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const LONG_MAX = 9223372036854775807n;
    interface Version {
      major: bigint;
      minor: bigint;
      patch: bigint;
      pre: string[];
    }
    const numericId = /^[0-9]+$/;
    const compareIds = (a: string, b: string): number => {
      const an = numericId.test(a);
      const bn = numericId.test(b);
      if (an && bn) {
        const x = BigInt(a);
        const y = BigInt(b);
        return x < y ? -1 : x > y ? 1 : 0;
      }
      if (an) return -1;
      if (bn) return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    };
    const compareVersions = (a: Version, b: Version): number => {
      for (const key of ["major", "minor", "patch"] as const) {
        if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
      }
      if (a.pre.length === 0 || b.pre.length === 0) {
        return a.pre.length === b.pre.length ? 0 : a.pre.length === 0 ? 1 : -1;
      }
      for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
        const order = compareIds(a.pre[i]!, b.pre[i]!);
        if (order !== 0) return order;
      }
      return Math.sign(a.pre.length - b.pre.length);
    };
    const preId = /(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)/.source;
    const versionPattern = new RegExp(
      `^[vV]?(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)` +
        `(?:-(${preId}(?:\\.${preId})*))?` +
        `(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$`,
    );
    const parseVersion = (
      textValue: string,
    ): (Version & { build: string }) | null => {
      const match = versionPattern.exec(textValue);
      if (!match) return null;
      const [major, minor, patch] = [match[1]!, match[2]!, match[3]!].map(
        BigInt,
      ) as [bigint, bigint, bigint];
      if (major > LONG_MAX || minor > LONG_MAX || patch > LONG_MAX) {
        return null;
      }
      return {
        major,
        minor,
        patch,
        pre: match[4] === undefined ? [] : match[4].split("."),
        build: match[5] ?? "",
      };
    };
    const show = (v: Version & { build?: string }) =>
      `${v.major}.${v.minor}.${v.patch}${v.pre.length > 0 ? `-${v.pre.join(".")}` : ""}${v.build ? `+${v.build}` : ""}`;
    const smallNumber = () =>
      BigInt(pick([0, 0, 1, 1, 2, 3, 9, 10, 11, int(0, 30)]));
    const identifier = () =>
      pick([
        "alpha",
        "beta",
        "rc",
        "0",
        "1",
        "2",
        "10",
        "9",
        "x-y",
        "A",
        "a1",
        "1a",
        "-",
        "--a",
        "beta2",
      ]);
    const prerelease = () => Array.from({ length: int(1, 3) }, identifier);
    const version = (): Version => ({
      major: smallNumber(),
      minor: smallNumber(),
      patch: smallNumber(),
      pre: int(0, 2) === 0 ? prerelease() : [],
    });
    const versionText = (v: Version) => {
      const build =
        int(0, 4) === 0
          ? `+${pick(["build", "001", "a.b", "x-1.2", "sha.5114f85"])}`
          : "";
      return `${pick(["", "", "", "v"])}${show(v)}${build}`;
    };
    const mutate = (textValue: string): string =>
      pick([
        () => `0${textValue.replace(/^v/, "")}`,
        () => textValue.replace(/\.(\d)/, ".0$1"),
        () => `${textValue}-`,
        () => `${textValue}+`,
        () => `${textValue}.4`,
        () => textValue.replace(/\.\d+(?=[-+]|$)/, ""),
        () => `${textValue}-a..b`,
        () => `${textValue}-01`,
        () => `${textValue}+01`,
        () => `${textValue}-0a`,
        () => ` ${textValue}`,
        () => `${textValue} `,
        () => `${textValue}-a_b`,
        () => `V${textValue.replace(/^v/, "")}`,
        () => `vv${textValue}`,
        () => textValue.replace(/^v?\d+/, "9223372036854775807"),
        () => textValue.replace(/^v?\d+/, "9223372036854775808"),
        () =>
          textValue.replace(
            /^v?\d+/,
            `92233720368547758${int(0, 9)}${int(0, 9)}`,
          ),
        () => textValue.replace(/\.\d+/, ".18446744073709551616"),
        () => "",
        () => "1.2.3-",
        () => "1.2.3-+b",
        () => "1.2.3+b+c",
        () => "1.2.3-a+b-c.d",
      ])();
    const printParse = (textValue: string) => {
      code.push(
        `match (SemVer.parse("${textValue}")) { Option<SemVer>.Some(p) => { local ps: String = p.toString(); printf("parse=%s %d %d\\n", ps.cstr(), cast<int>(p.isPrerelease()), cast<int>(SemVer.isValid("${textValue}"))); ps.destroy(); p.destroy(); }, Option<SemVer>.None => printf("parse=none %d\\n", cast<int>(SemVer.isValid("${textValue}"))), }`,
      );
      const parsed = parseVersion(textValue);
      output.push(
        parsed === null
          ? "parse=none 0"
          : `parse=${show(parsed)} ${Number(parsed.pre.length > 0)} 1`,
      );
    };

    // npm range desugaring.
    type Op = ">=" | ">" | "<" | "<=" | "=";
    type Bound = [Op, Version];
    interface Partial {
      given: 0 | 1 | 2 | 3;
      major: bigint;
      minor: bigint;
      patch: bigint;
      pre: string[];
    }
    const at = (
      major: bigint,
      minor: bigint,
      patch: bigint,
      pre: string[] = [],
    ): Version => ({ major, minor, patch, pre });
    const nothing: Bound[] = [["<", at(0n, 0n, 0n, ["0"])]];
    const comparatorBounds = (op: string, p: Partial): Bound[] => {
      const { given, major: M, minor: m, patch: q, pre } = p;
      const exact = at(M, m, q, pre);
      const majorRange: Bound[] = [
        [">=", at(M, 0n, 0n)],
        ["<", at(M + 1n, 0n, 0n, ["0"])],
      ];
      const minorRange: Bound[] = [
        [">=", at(M, m, 0n)],
        ["<", at(M, m + 1n, 0n, ["0"])],
      ];
      if (op === "" || op === "=") {
        return given === 0
          ? []
          : given === 1
            ? majorRange
            : given === 2
              ? minorRange
              : [["=", exact]];
      }
      if (op === "~") {
        return given === 0
          ? []
          : given === 1
            ? majorRange
            : given === 2
              ? minorRange
              : [
                  [">=", exact],
                  ["<", at(M, m + 1n, 0n, ["0"])],
                ];
      }
      if (op === "^") {
        if (given === 0) return [];
        if (given === 1) return majorRange;
        if (given === 2) {
          return M > 0n
            ? [
                [">=", at(M, m, 0n)],
                ["<", at(M + 1n, 0n, 0n, ["0"])],
              ]
            : minorRange;
        }
        if (M > 0n) {
          return [
            [">=", exact],
            ["<", at(M + 1n, 0n, 0n, ["0"])],
          ];
        }
        if (m > 0n) {
          return [
            [">=", exact],
            ["<", at(0n, m + 1n, 0n, ["0"])],
          ];
        }
        return [
          [">=", exact],
          ["<", at(0n, 0n, q + 1n, ["0"])],
        ];
      }
      if (given === 0) return op === "<" || op === ">" ? nothing : [];
      if (given === 3) return [[op as Op, exact]];
      const one = given === 1;
      switch (op) {
        case ">":
          return [[">=", one ? at(M + 1n, 0n, 0n) : at(M, m + 1n, 0n)]];
        case ">=":
          return [[">=", one ? at(M, 0n, 0n) : at(M, m, 0n)]];
        case "<":
          return [["<", one ? at(M, 0n, 0n, ["0"]) : at(M, m, 0n, ["0"])]];
        default:
          return [
            ["<", one ? at(M + 1n, 0n, 0n, ["0"]) : at(M, m + 1n, 0n, ["0"])],
          ];
      }
    };
    const hyphenBounds = (low: Partial, high: Partial): Bound[] => {
      const bounds: Bound[] = [];
      if (low.given > 0) {
        bounds.push([
          ">=",
          at(
            low.major,
            low.given > 1 ? low.minor : 0n,
            low.given > 2 ? low.patch : 0n,
            low.given > 2 ? low.pre : [],
          ),
        ]);
      }
      if (high.given === 1) {
        bounds.push(["<", at(high.major + 1n, 0n, 0n, ["0"])]);
      } else if (high.given === 2) {
        bounds.push(["<", at(high.major, high.minor + 1n, 0n, ["0"])]);
      } else if (high.given === 3) {
        bounds.push(["<=", at(high.major, high.minor, high.patch, high.pre)]);
      }
      return bounds;
    };
    const holds = (v: Version, [op, bound]: Bound) => {
      const order = compareVersions(v, bound);
      return op === ">="
        ? order >= 0
        : op === ">"
          ? order > 0
          : op === "<"
            ? order < 0
            : op === "<="
              ? order <= 0
              : order === 0;
    };
    const setHolds = (v: Version, bounds: Bound[]) => {
      if (!bounds.every((bound) => holds(v, bound))) return false;
      if (v.pre.length === 0) return true;
      return bounds.some(
        ([, b]) =>
          b.pre.length > 0 &&
          b.major === v.major &&
          b.minor === v.minor &&
          b.patch === v.patch,
      );
    };
    const partial = (): { value: Partial; text: string } => {
      const given = pick([0, 1, 2, 3, 3, 3] as const);
      const major = int(0, 11) === 0 ? LONG_MAX : smallNumber();
      const minor = smallNumber();
      const patch = smallNumber();
      // A leading "-" in a range's prerelease confuses node-semver's
      // hyphen-range pattern, so ranges use the plainer identifiers.
      const pre =
        given === 3 && int(0, 2) === 0
          ? prerelease().filter((id) => !id.startsWith("-"))
          : [];
      const wild = () => pick(["x", "X", "*"]);
      let textValue: string;
      if (given === 0) {
        textValue = pick([wild(), `${wild()}.${wild()}`]);
      } else if (given === 1) {
        textValue = pick([
          `${major}`,
          `${major}.${wild()}`,
          `${major}.${wild()}.${wild()}`,
        ]);
      } else if (given === 2) {
        textValue = pick([`${major}.${minor}`, `${major}.${minor}.${wild()}`]);
      } else {
        textValue = `${major}.${minor}.${patch}${pre.length > 0 ? `-${pre.join(".")}` : ""}${int(0, 5) === 0 ? "+build.1" : ""}`;
      }
      if (given > 0 && int(0, 5) === 0) textValue = `v${textValue}`;
      return { value: { given, major, minor, patch, pre }, text: textValue };
    };
    const rangeValues: Version[] = [];
    const comparator = (): { bounds: Bound[]; text: string } => {
      if (int(0, 5) === 0) {
        const low = partial();
        const high = partial();
        rangeValues.push(low.value, high.value);
        return {
          bounds: hyphenBounds(low.value, high.value),
          text: `${low.text} - ${high.text}`,
        };
      }
      const op = pick(["", "=", ">", ">=", "<", "<=", "^", "~"]);
      const p = partial();
      rangeValues.push(p.value);
      const gap = op !== "" && int(0, 4) === 0 ? " " : "";
      return {
        bounds: comparatorBounds(op, p.value),
        text: `${op}${gap}${p.text}`,
      };
    };
    const range = (): {
      sets: Bound[][];
      text: string;
      malformed: boolean;
    } => {
      const sets = Array.from({ length: int(1, 3) }, () =>
        Array.from({ length: int(1, 3) }, comparator),
      );
      const texts = sets.map((set) => set.map((c) => c.text));
      // A malformed comparator anywhere makes the whole range throw, even
      // when an earlier set already matched.
      const malformed = int(0, 7) === 0;
      if (malformed) {
        const target = pick(texts);
        target.splice(
          int(0, target.length),
          0,
          pick([
            "1.2.99999999999999999999",
            "99999999999999999999",
            "abc",
            "1.2.3.4",
            "=>1.0.0",
            "1..2",
          ]),
        );
      }
      return {
        sets: sets.map((set) => set.flatMap((c) => c.bounds)),
        text: texts
          .map((set) => set.join(" "))
          .join(pick([" || ", "||", "  ||  "])),
        malformed,
      };
    };
    const nearVersion = (): Version => {
      if (rangeValues.length === 0 || int(0, 3) === 0) return version();
      const base = pick(rangeValues);
      const shift = () => BigInt(pick([0, 0, 0, 1, -1]));
      const clamp = (value: bigint) =>
        value < 0n ? 0n : value > LONG_MAX ? LONG_MAX : value;
      return {
        major: clamp(base.major + shift()),
        minor: clamp(base.minor + shift()),
        patch: clamp(base.patch + shift()),
        pre: pick([[], [], base.pre, prerelease(), ["0"]]),
      };
    };

    for (let index = int(6, 18); index > 0; index--) {
      switch (int(0, 4)) {
        case 0: {
          const textValue = versionText(version());
          printParse(int(0, 1) === 0 ? textValue : mutate(textValue));
          break;
        }
        case 1: {
          const a =
            int(0, 3) === 0
              ? mutate(versionText(version()))
              : versionText(version());
          const b = versionText(int(0, 1) === 0 ? version() : nearVersion());
          code.push(
            `try { printf("cmp=%d\\n", SemVer.compareStrings("${a}", "${b}")); } catch { printf("cmp=throw\\n"); }`,
          );
          const left = parseVersion(a);
          const right = parseVersion(b);
          output.push(
            left === null || right === null
              ? "cmp=throw"
              : `cmp=${compareVersions(left, right)}`,
          );
          break;
        }
        case 2: {
          const base = version();
          const kind = pick(["Major", "Minor", "Patch"] as const);
          if (int(0, 4) === 0) {
            const key =
              kind === "Major" ? "major" : kind === "Minor" ? "minor" : "patch";
            base[key] = LONG_MAX - BigInt(int(0, 1));
          }
          const shown = show(base);
          code.push(
            `match (SemVer.parse("${shown}")) { Option<SemVer>.Some(p) => { try { local b: SemVer = p.bump${kind}(); local bs: String = b.toString(); printf("bump=%s\\n", bs.cstr()); bs.destroy(); b.destroy(); } catch { printf("bump=throw\\n"); } p.destroy(); }, Option<SemVer>.None => printf("bump=none\\n"), }`,
          );
          const next =
            kind === "Major"
              ? at(base.major + 1n, 0n, 0n)
              : kind === "Minor"
                ? at(base.major, base.minor + 1n, 0n)
                : base.pre.length > 0
                  ? at(base.major, base.minor, base.patch)
                  : at(base.major, base.minor, base.patch + 1n);
          output.push(
            next.major > LONG_MAX ||
              next.minor > LONG_MAX ||
              next.patch > LONG_MAX
              ? "bump=throw"
              : `bump=${show(next)}`,
          );
          break;
        }
        default: {
          const r = range();
          for (let probes = int(1, 4); probes > 0; probes--) {
            const v = nearVersion();
            const shown = versionText(v);
            code.push(
              `try { printf("sat=%d\\n", cast<int>(SemVer.satisfiesString("${shown}", "${r.text}"))); } catch { printf("sat=throw\\n"); }`,
            );
            output.push(
              r.malformed
                ? "sat=throw"
                : `sat=${Number(r.sets.some((set) => setHolds(v, set)))}`,
            );
          }
          break;
        }
      }
    }
    return {
      imports: [
        'import [Option] from "std/option.bpl";',
        'import [String] from "std/string.bpl";',
        'import [SemVer] from "std/semver.bpl";',
      ],
      code,
      output,
    };
  };

  /** The integer half of `std/math` against exact BigInt models. */
  const mathBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const INT_MIN = -(2n ** 31n);
    const INT_MAX = 2n ** 31n - 1n;
    const LONG_MIN = -(2n ** 63n);
    const LONG_MAX = 2n ** 63n - 1n;
    const ULONG_MAX = 2n ** 64n - 1n;
    const big = (bits: number) => {
      let value = 0n;
      for (let i = 0; i < bits; i += 16) {
        value = (value << 16n) | BigInt(int(0, 65535));
      }
      return value & ((1n << BigInt(bits)) - 1n);
    };
    const intArg = (): bigint =>
      pick([
        () => BigInt(int(-30, 30)),
        () => INT_MIN + BigInt(int(0, 2)),
        () => INT_MAX - BigInt(int(0, 2)),
        () => BigInt(int(-2147483648, 2147483647)),
        () => BigInt(pick([1073741824, 1073741825, 1073741823, 65536, 46341])),
      ])();
    const anyLong = (): bigint =>
      pick([
        () => BigInt(int(-30, 30)),
        () => LONG_MIN + BigInt(int(0, 2)),
        () => LONG_MAX - BigInt(int(0, 2)),
        () => big(63) - (int(0, 1) === 0 ? 0n : 2n ** 62n),
        () => big(32),
        () => -big(40),
        () => BigInt(pick([-1, 1, 2, 3, 1 << 30])) * 2n ** BigInt(int(0, 62)),
      ])();
    const longArg = (): bigint => {
      const value = anyLong();
      return value >= LONG_MIN && value <= LONG_MAX ? value : value % 2n ** 62n;
    };
    const ulongArg = (): bigint =>
      pick([
        () => BigInt(int(0, 30)),
        () => ULONG_MAX - BigInt(int(0, 2)),
        () => big(64),
        () => big(33),
        () => 2n ** BigInt(int(0, 63)),
      ])();
    const intLit = (v: bigint) => `${v}`;
    const longLit = (v: bigint) =>
      v === LONG_MIN
        ? "(cast<long>(-9223372036854775807) - 1)"
        : `cast<long>(${v})`;
    const ulongLit = (v: bigint) => `cast<ulong>(${v})`;
    const check = (
      label: string,
      format: string,
      expr: string,
      value: bigint | boolean | string | null,
    ) => {
      code.push(
        `try { printf("${label}=${format}\\n", ${typeof value === "boolean" ? `cast<int>(${expr})` : expr}); } catch { printf("${label}=throw\\n"); }`,
      );
      output.push(
        `${label}=${value === null ? "throw" : typeof value === "boolean" ? Number(value) : value}`,
      );
    };
    const abs = (v: bigint) => (v < 0n ? -v : v);
    const gcd = (a: bigint, b: bigint): bigint => {
      let [x, y] = [abs(a), abs(b)];
      while (y !== 0n) [x, y] = [y, x % y];
      return x;
    };
    const fitsLong = (v: bigint) => v >= LONG_MIN && v <= LONG_MAX;
    const powMod = (base: bigint, e: bigint, m: bigint) => {
      let result = 1n % m;
      let b = base % m;
      while (e > 0n) {
        if (e & 1n) result = (result * b) % m;
        b = (b * b) % m;
        e >>= 1n;
      }
      return result;
    };
    const isPrime = (n: bigint): boolean => {
      if (n < 2n) return false;
      for (const p of [
        2n,
        3n,
        5n,
        7n,
        11n,
        13n,
        17n,
        19n,
        23n,
        29n,
        31n,
        37n,
      ]) {
        if (n === p) return true;
        if (n % p === 0n) return false;
      }
      let d = n - 1n;
      let r = 0;
      while ((d & 1n) === 0n) {
        d >>= 1n;
        r++;
      }
      // A different deterministic base set than the library's.
      for (const a of [
        2n,
        325n,
        9375n,
        28178n,
        450775n,
        9780504n,
        1795265022n,
      ]) {
        let x = powMod(a % n, d, n);
        if (x === 0n || x === 1n || x === n - 1n) continue;
        let composite = true;
        for (let j = 1; j < r; j++) {
          x = (x * x) % n;
          if (x === n - 1n) {
            composite = false;
            break;
          }
        }
        if (composite) return false;
      }
      return true;
    };
    const isqrt = (n: bigint) => {
      if (n < 2n) return n;
      let x = BigInt(Math.floor(Math.sqrt(Number(n))));
      while (x * x > n) x--;
      while ((x + 1n) * (x + 1n) <= n) x++;
      return x;
    };
    const binomial = (n: bigint, k: bigint) => {
      if (k < 0n || n < 0n || k > n) return 0n;
      if (k > n - k) k = n - k;
      let result = 1n;
      // C(n - k + i, i) grows with i, so stop once it passes the long range.
      for (let i = 1n; i <= k && result <= LONG_MAX; i++) {
        result = (result * (n - k + i)) / i;
      }
      return result;
    };
    const floorDiv = (a: bigint, b: bigint) => {
      const q = a / b;
      return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
    };
    const primeCandidate = (): bigint =>
      pick([
        () => BigInt(int(-5, 200)),
        () => longArg(),
        () =>
          BigInt(
            pick([
              561, 1105, 1729, 2047, 3215031751, 25326001, 4759123141,
              1122004669633, 2152302898747, 3474749660383, 341550071728321,
              3825123056546413051,
            ]),
          ),
        () =>
          BigInt(
            pick([2147483647, 4294967291, 4294967311, 1000000007, 998244353]),
          ) * BigInt(pick([1, 1, 3, 1000000007, 2147483647])),
        () => 9223372036854775783n - BigInt(int(0, 1)) * 2n,
        () => LONG_MAX,
      ])();
    for (let index = int(8, 24); index > 0; index--) {
      switch (int(0, 19)) {
        case 0: {
          const x = intArg();
          check(
            "abs",
            "%d",
            `Math.abs(${intLit(x)})`,
            x === INT_MIN ? null : abs(x),
          );
          break;
        }
        case 1: {
          const [a, b, c] = [intArg(), intArg(), intArg()];
          const lo = a < b ? a : b;
          const hi = a < b ? b : a;
          check(
            "minmax",
            "%d %d %d %d",
            `Math.min(${intLit(a)}, ${intLit(b)}), Math.max(${intLit(a)}, ${intLit(b)}), Math.clamp(${intLit(c)}, ${intLit(lo)}, ${intLit(hi)}), Math.sign(${intLit(c)})`,
            `${lo} ${hi} ${c < lo ? lo : c > hi ? hi : c} ${c > 0n ? 1 : c < 0n ? -1 : 0}`,
          );
          break;
        }
        case 2: {
          const x = intArg();
          code.push(
            `printf("parity=%d %d %d\\n", cast<int>(Math.isEven(${intLit(x)})), cast<int>(Math.isOdd(${intLit(x)})), cast<int>(Math.isPowerOfTwo(${intLit(x)})));`,
          );
          output.push(
            `parity=${Number(x % 2n === 0n)} ${Number(x % 2n !== 0n)} ${Number(x > 0n && (x & (x - 1n)) === 0n)}`,
          );
          break;
        }
        case 3: {
          const x = intArg();
          let p = 1n;
          while (p < x) p *= 2n;
          check(
            "nextpow",
            "%d",
            `Math.nextPowerOfTwo(${intLit(x)})`,
            p > INT_MAX ? null : p,
          );
          break;
        }
        case 4: {
          const [a, b] = [intArg(), intArg()];
          const g = gcd(a, b);
          check(
            "gcd",
            "%ld %ld",
            `Math.gcd(${intLit(a)}, ${intLit(b)}), Math.lcm(${intLit(a)}, ${intLit(b)})`,
            `${g} ${a === 0n || b === 0n ? 0n : (abs(a) / g) * abs(b)}`,
          );
          break;
        }
        case 5: {
          const n = BigInt(int(-3, 24));
          let f = 1n;
          for (let i = 2n; i <= n; i++) f *= i;
          check("fact", "%ld", `Math.factorial(${n})`, n > 20n ? null : f);
          break;
        }
        case 6: {
          const n = BigInt(pick([int(-3, 10), int(85, 95), 2147483647]));
          let [a, b] = [0n, 1n];
          for (let i = 0n; i < n && i <= 92n; i++) [a, b] = [b, a + b];
          check(
            "fib",
            "%ld",
            `Math.fibonacci(${n})`,
            n > 92n ? null : n <= 0n ? 0n : a,
          );
          break;
        }
        case 7: {
          const [a, b] = [longArg(), longArg()];
          const g = gcd(a, b);
          check(
            "gcdl",
            "%ld",
            `Math.gcdLong(${longLit(a)}, ${longLit(b)})`,
            fitsLong(g) ? g : null,
          );
          const l = a === 0n || b === 0n ? 0n : (abs(a) / g) * abs(b);
          check(
            "lcml",
            "%ld",
            `Math.lcmLong(${longLit(a)}, ${longLit(b)})`,
            fitsLong(g) && l <= LONG_MAX ? l : null,
          );
          break;
        }
        case 8: {
          const [a, b, m] = [
            ulongArg(),
            ulongArg(),
            int(0, 9) === 0 ? 0n : ulongArg(),
          ];
          check(
            "mulmod",
            "%lu",
            `Math.mulMod(${ulongLit(a)}, ${ulongLit(b)}, ${ulongLit(m)})`,
            m === 0n ? null : (a * b) % m,
          );
          break;
        }
        case 9: {
          const [b, e, m] = [
            ulongArg(),
            ulongArg(),
            int(0, 9) === 0 ? 0n : ulongArg(),
          ];
          check(
            "powmod",
            "%lu",
            `Math.powMod(${ulongLit(b)}, ${ulongLit(e)}, ${ulongLit(m)})`,
            m === 0n ? null : powMod(b, e, m),
          );
          break;
        }
        case 10: {
          const a = longArg();
          const m = pick([longArg(), BigInt(int(-2, 40)), 1000000007n]);
          let value = -1n;
          if (m > 1n && gcd(a, m) === 1n) {
            for (const candidate of [((a % m) + m) % m]) {
              // Extended Euclid on BigInt.
              let [r0, r1, s0, s1] = [candidate, m, 1n, 0n];
              while (r1 !== 0n) {
                const q = r0 / r1;
                [r0, r1] = [r1, r0 - q * r1];
                [s0, s1] = [s1, s0 - q * s1];
              }
              value = ((s0 % m) + m) % m;
            }
          }
          check(
            "modinv",
            "%ld",
            `Math.modInverse(${longLit(a)}, ${longLit(m)})`,
            value,
          );
          break;
        }
        case 11: {
          const n = pick([
            longArg(),
            BigInt(int(-2, 100)) ** 2n + BigInt(int(-1, 1)),
          ]);
          check(
            "isqrt",
            "%ld",
            `Math.isqrt(${longLit(n)})`,
            n < 0n ? null : isqrt(n),
          );
          break;
        }
        case 12: {
          const n = primeCandidate();
          if (!fitsLong(n)) break;
          check("prime", "%d", `Math.isPrime(${longLit(n)})`, isPrime(n));
          break;
        }
        case 13: {
          const limit = int(-2, 300);
          const primes: number[] = [];
          for (let i = 2; i <= limit; i++)
            if (isPrime(BigInt(i))) primes.push(i);
          const name = fresh("primes");
          code.push(
            `local ${name}: Array<int> = Math.primesUpTo(${limit});`,
            `local ${name}Sum: long = 0;`,
            `loop (local i: int = 0; i < ${name}.length; i = i + 1) { ${name}Sum = ${name}Sum * cast<long>(31) + cast<long>(${name}.get(i)); }`,
            `printf("primes=%d %ld\\n", ${name}.length, ${name}Sum);`,
            `${name}.destroy();`,
          );
          output.push(
            `primes=${primes.length} ${primes.reduce((h, p) => BigInt.asIntN(64, h * 31n + BigInt(p)), 0n)}`,
          );
          break;
        }
        case 14: {
          const n = BigInt(
            pick([int(-2, 70), int(60, 70), 2147483647, int(0, 1000)]),
          );
          const k = pick([
            BigInt(int(-2, 40)),
            n / 2n,
            n - BigInt(int(0, 3)),
            n + 1n,
          ]);
          const kk = k > INT_MAX ? INT_MAX : k;
          const exact = binomial(n, kk);
          check(
            "binom",
            "%ld",
            `Math.binomial(${intLit(n)}, ${intLit(kk)})`,
            exact > LONG_MAX ? null : exact,
          );
          break;
        }
        case 15: {
          const a = longArg();
          const b = pick([longArg(), BigInt(int(-5, 5)), -1n]);
          check(
            "fdiv",
            "%ld",
            `Math.floorDiv(${longLit(a)}, ${longLit(b)})`,
            b === 0n ? null : fitsLong(floorDiv(a, b)) ? floorDiv(a, b) : null,
          );
          check(
            "fmod",
            "%ld",
            `Math.floorMod(${longLit(a)}, ${longLit(b)})`,
            b === 0n ? null : a - b * floorDiv(a, b),
          );
          break;
        }
        case 16: {
          const [x, a, b] = [longArg(), longArg(), longArg()];
          const lo = a < b ? a : b;
          const hi = a < b ? b : a;
          check(
            "clampl",
            "%ld",
            `Math.clampLong(${longLit(x)}, ${longLit(lo)}, ${longLit(hi)})`,
            x < lo ? lo : x > hi ? hi : x,
          );
          break;
        }
        case 17: {
          const [a, b] = [longArg(), longArg()];
          const sum = a + b;
          check(
            "cadd",
            "%ld",
            `Math.checkedAdd(${longLit(a)}, ${longLit(b)})`,
            fitsLong(sum) ? sum : null,
          );
          check(
            "sadd",
            "%ld",
            `Math.saturatingAdd(${longLit(a)}, ${longLit(b)})`,
            sum > LONG_MAX ? LONG_MAX : sum < LONG_MIN ? LONG_MIN : sum,
          );
          break;
        }
        case 18: {
          const a = longArg();
          const b = pick([longArg(), BigInt(int(-3, 3)), -1n]);
          check(
            "cmul",
            "%ld",
            `Math.checkedMul(${longLit(a)}, ${longLit(b)})`,
            fitsLong(a * b) ? a * b : null,
          );
          break;
        }
        default: {
          const n = longArg();
          check(
            "digits",
            "%d",
            `Math.digitCount(${longLit(n)})`,
            BigInt(abs(n).toString().length),
          );
          break;
        }
      }
    }
    return {
      imports: [
        'import [Array] from "std/array.bpl";',
        'import [Math] from "std/math.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/result` combinators on Result<int, int> against a JavaScript model. */
  const resultBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    interface Model {
      ok: boolean;
      value: number;
    }
    const wrap = (value: number) => value | 0;
    const values: { name: string; model: Model; used?: boolean }[] = [];
    const small = () =>
      pick([int(-20, 20), 2147483647, -2147483648, int(-1000, 1000)]);
    const optionText = (label: string, expr: string, value: number | null) => {
      code.push(
        `match (${expr}) { Option<int>.Some(v) => printf("${label}=some %d\\n", v), Option<int>.None => printf("${label}=none\\n"), }`,
      );
      output.push(value === null ? `${label}=none` : `${label}=some ${value}`);
    };
    const add = (expr: string, model: Model) => {
      const name = fresh("res");
      code.push(`local ${name}: Result<int, int> = ${expr};`);
      values.push({ name, model });
    };
    const create = () => {
      const value = small();
      const ok = int(0, 1) === 0;
      add(`Result<int, int>.${ok ? "Ok" : "Err"}(${value})`, { ok, value });
    };
    create();
    for (let index = int(6, 20); index > 0; index--) {
      const operation = int(0, 17);
      if (operation === 0) {
        create();
        continue;
      }
      const target = pick(values);
      target.used = true;
      const r = target.model;
      const t = target.name;
      switch (operation) {
        case 1: {
          const k = int(-3, 3);
          const c = small();
          add(`${t}.map<int>(|x: int| ret int { return x * ${k} + ${c}; })`, {
            ok: r.ok,
            value: r.ok ? wrap(Math.imul(r.value, k) + c) : r.value,
          });
          break;
        }
        case 2: {
          const c = small();
          add(`${t}.mapErr<int>(|e: int| ret int { return e - ${c}; })`, {
            ok: r.ok,
            value: r.ok ? r.value : wrap(r.value - c),
          });
          break;
        }
        case 3: {
          const m = int(2, 4);
          add(
            `${t}.andThen<int>(|x: int| ret Result<int, int> { if (x % ${m} == 0) { return Result<int, int>.Ok(x / ${m}); } return Result<int, int>.Err(x); })`,
            !r.ok
              ? r
              : r.value % m === 0
                ? { ok: true, value: Math.trunc(r.value / m) }
                : { ok: false, value: r.value },
          );
          break;
        }
        case 4:
          add(
            `${t}.orElse<int>(|e: int| ret Result<int, int> { if (e % 2 == 0) { return Result<int, int>.Ok(e); } return Result<int, int>.Err(e + 1); })`,
            r.ok
              ? r
              : r.value % 2 === 0
                ? { ok: true, value: r.value }
                : { ok: false, value: wrap(r.value + 1) },
          );
          break;
        case 5:
          code.push(
            `printf("is=%d %d\\n", cast<int>(${t}.isOk()), cast<int>(${t}.isErr()));`,
          );
          output.push(`is=${Number(r.ok)} ${Number(!r.ok)}`);
          break;
        case 6: {
          const d = small();
          code.push(`printf("or=%d\\n", ${t}.unwrapOr(${d}));`);
          output.push(`or=${r.ok ? r.value : d}`);
          break;
        }
        case 7:
          code.push(
            `printf("orelse=%d\\n", ${t}.unwrapOrElse(|e: int| ret int { return e * 2; }));`,
          );
          output.push(`orelse=${r.ok ? r.value : wrap(r.value * 2)}`);
          break;
        case 8:
          optionText("ok", `${t}.ok()`, r.ok ? r.value : null);
          break;
        case 9:
          optionText("err", `${t}.err()`, r.ok ? null : r.value);
          break;
        case 10: {
          const c = small();
          code.push(
            `printf("and=%d %d\\n", cast<int>(${t}.isOkAnd(|x: int| ret bool { return x > ${c}; })), cast<int>(${t}.isErrAnd(|e: int| ret bool { return e > ${c}; })));`,
          );
          output.push(
            `and=${Number(r.ok && r.value > c)} ${Number(!r.ok && r.value > c)}`,
          );
          break;
        }
        case 11: {
          code.push(
            `printf("mapor=%ld\\n", ${t}.mapOr<long>(cast<long>(-1), |x: int| ret long { return cast<long>(x) * cast<long>(x); }));`,
          );
          output.push(
            `mapor=${r.ok ? BigInt(r.value) * BigInt(r.value) : -1n}`,
          );
          break;
        }
        case 12:
          code.push(
            `try { printf("unwrap=%d\\n", ${t}.unwrap()); } catch (e: int) { printf("unwrap=throw %d\\n", e); }`,
          );
          output.push(r.ok ? `unwrap=${r.value}` : `unwrap=throw ${r.value}`);
          break;
        case 13:
          code.push(
            `try { printf("unwraperr=%d\\n", ${t}.unwrapErr()); } catch { printf("unwraperr=throw\\n"); }`,
          );
          output.push(r.ok ? "unwraperr=throw" : `unwraperr=${r.value}`);
          break;
        case 14:
          code.push(
            `try { printf("expect=%d\\n", ${t}.expect("boom")); } catch (e: ResultUnwrapError) { printf("expect=%s\\n", e.message); }`,
          );
          output.push(r.ok ? `expect=${r.value}` : "expect=boom");
          break;
        case 15: {
          const other = pick(values);
          other.used = true;
          const o = other.model;
          const equal = r.ok === o.ok && r.value === o.value;
          code.push(
            `printf("eq=%d %d\\n", cast<int>(${t} == ${other.name}), cast<int>(${t} != ${other.name}));`,
          );
          output.push(`eq=${Number(equal)} ${Number(!equal)}`);
          break;
        }
        default:
          add(`${t}.clone()`, { ...r });
          break;
      }
    }
    for (const value of values) {
      if (value.used) continue;
      code.push(
        `printf("is=%d %d\\n", cast<int>(${value.name}.isOk()), cast<int>(${value.name}.isErr()));`,
      );
      output.push(`is=${Number(value.model.ok)} ${Number(!value.model.ok)}`);
    }
    return {
      imports: [
        'import [Option] from "std/option.bpl";',
        'import [Result] from "std/result.bpl";',
        'import [ResultUnwrapError] from "std/errors.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/scope_stack` against a JavaScript stack of maps. */
  const scopeStackBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const name = fresh("scopes");
    const scopes: Map<string, number>[] = [new Map()];
    const keys = ["a", "b", "c", "dd", "x_1"];
    code.push(`local ${name}: ScopeStack<int> = ScopeStack<int>.new();`);
    for (let index = int(10, 40); index > 0; index--) {
      const key = pick(keys);
      switch (int(0, 5)) {
        case 0:
          code.push(`${name}.enterScope();`);
          scopes.push(new Map());
          break;
        case 1:
          code.push(`${name}.exitScope();`);
          scopes.pop();
          break;
        case 2:
        case 3: {
          const value = int(-1000, 1000);
          code.push(`${name}.define("${key}", ${value});`);
          if (scopes.length === 0) scopes.push(new Map());
          scopes[scopes.length - 1]!.set(key, value);
          break;
        }
        case 4: {
          let found: number | null = null;
          for (let i = scopes.length - 1; i >= 0 && found === null; i--) {
            if (scopes[i]!.has(key)) found = scopes[i]!.get(key)!;
          }
          code.push(
            `match (${name}.lookup("${key}")) { Option<int>.Some(v) => printf("lookup=%d\\n", v), Option<int>.None => printf("lookup=none\\n"), }`,
          );
          output.push(found === null ? "lookup=none" : `lookup=${found}`);
          break;
        }
        default:
          code.push(
            `printf("current=%d\\n", cast<int>(${name}.isDefinedInCurrentScope("${key}")));`,
          );
          output.push(
            `current=${Number(scopes.length > 0 && scopes[scopes.length - 1]!.has(key))}`,
          );
          break;
      }
    }
    code.push(`${name}.destroy();`);
    return {
      imports: [
        'import [Option] from "std/option.bpl";',
        'import [ScopeStack] from "std/scope_stack.bpl";',
      ],
      code,
      output,
    };
  };

  /** `std/ansi` sequences, strip and visibleWidth against byte models. */
  const ansiBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const declarations = [
      "frame ansiShow(label: string, text: String) {",
      '    printf("%s=%d:", label, text.length);',
      "    loop (local i: int = 0; i < text.length; i = i + 1) {",
      "        local b: int = cast<int>(cast<u8>(text.data[i]));",
      "        if ((b >= 32) && (b < 127) && (b != 60)) {",
      '            printf("%c", b);',
      "        } else {",
      '            printf("<%02x>", b);',
      "        }",
      "    }",
      '    printf("\\n");',
      "}",
    ];
    const ESC = "\x1b";
    const bytesOf = (value: string) => [...Buffer.from(value, "utf8")];
    const showBytes = (label: string, bytes: number[]) =>
      `${label}=${bytes.length}:${bytes
        .map((b) =>
          b >= 32 && b < 127 && b !== 60
            ? String.fromCharCode(b)
            : `<${b.toString(16).padStart(2, "0")}>`,
        )
        .join("")}`;
    const show = (label: string, value: string) =>
      showBytes(label, bytesOf(value));
    // BPL literal for arbitrary text: escapes for control bytes, quotes and
    // backslashes; other characters (including UTF-8) are written directly.
    const bplText = (value: string) =>
      `"${[...value]
        .map((c) => {
          const n = c.codePointAt(0)!;
          if (c === "\\") return "\\\\";
          if (c === '"') return '\\"';
          if (n < 32 || n === 127)
            return `\\x${n.toString(16).padStart(2, "0")}`;
          return c;
        })
        .join("")}"`;
    const piece = (last: boolean): string =>
      pick([
        () => pick(["hi", "Hello", " ", "a b", "x=1;", "[1]", "~", "@"]),
        () => pick(["é", "漢字", "😀", "ñ"]),
        () =>
          `${ESC}[${pick(["", "0", "1", "31", "38;5;208", "1;4", "2", "10;20", "?25"])}${pick(["", "", " ", "!"]).trim()}${pick(["m", "H", "J", "K", "A", "~", "@", "h", "l"])}`,
        () =>
          `${ESC}]${pick(["0;title", "8;;http://x", "", "2;漢"])}${pick(["\x07", `${ESC}\\`])}`,
        () => `${ESC}${pick(["c", "7", "8", "(", "M", "=", ">"])}`,
        () =>
          last ? pick([ESC, `${ESC}[`, `${ESC}[12;`, `${ESC}]0;open`]) : "z",
      ])();
    const strip = (value: string): number[] => {
      const bytes = bytesOf(value);
      const out: number[] = [];
      let i = 0;
      while (i < bytes.length) {
        if (bytes[i] !== 27 || i + 1 >= bytes.length) {
          out.push(bytes[i]!);
          i++;
          continue;
        }
        const kind = bytes[i + 1]!;
        i += 2;
        if (kind === 0x5b) {
          // Parameter and intermediate bytes, then one final byte.
          while (i < bytes.length && (bytes[i]! < 0x40 || bytes[i]! > 0x7e))
            i++;
          i++;
        } else if (kind === 0x5d) {
          while (i < bytes.length) {
            if (bytes[i] === 7) {
              i++;
              break;
            }
            if (
              bytes[i] === 27 &&
              i + 1 < bytes.length &&
              bytes[i + 1] === 0x5c
            ) {
              i += 2;
              break;
            }
            i++;
          }
        }
      }
      return out;
    };
    for (let index = int(4, 12); index > 0; index--) {
      switch (int(0, 5)) {
        case 0:
        case 1: {
          const count = int(1, 6);
          const value = Array.from({ length: count }, (_, i) =>
            piece(i === count - 1),
          ).join("");
          const name = fresh("plain");
          code.push(
            `local ${name}: String = Ansi.strip(${bplText(value)});`,
            `ansiShow("strip", ${name});`,
            `printf("width=%d\\n", Ansi.visibleWidth(${bplText(value)}));`,
            `${name}.destroy();`,
          );
          const plain = strip(value);
          output.push(
            showBytes("strip", plain),
            `width=${plain.filter((b) => (b & 0xc0) !== 0x80).length}`,
          );
          break;
        }
        case 2: {
          const name = fresh("seq");
          const kind = pick(["color256", "background256"] as const);
          const value = pick([
            int(0, 255),
            int(-300, 600),
            -2147483648,
            2147483647,
          ]);
          code.push(
            `local ${name}: String = Ansi.${kind}(${value});`,
            `ansiShow("${kind}", ${name});`,
            `${name}.destroy();`,
          );
          output.push(
            show(
              kind,
              `${ESC}[${kind === "color256" ? 38 : 48};5;${value & 255}m`,
            ),
          );
          break;
        }
        case 3: {
          const name = fresh("seq");
          const kind = pick(["rgb", "backgroundRgb"] as const);
          const [r, g, b] = [0, 0, 0].map(() =>
            pick([int(0, 255), int(-300, 600), -1]),
          ) as [number, number, number];
          code.push(
            `local ${name}: String = Ansi.${kind}(${r}, ${g}, ${b});`,
            `ansiShow("${kind}", ${name});`,
            `${name}.destroy();`,
          );
          output.push(
            show(
              kind,
              `${ESC}[${kind === "rgb" ? 38 : 48};2;${r & 255};${g & 255};${b & 255}m`,
            ),
          );
          break;
        }
        case 4: {
          const name = fresh("seq");
          const [row, column] = [
            int(-5, 300),
            pick([int(1, 80), -2147483648, 2147483647]),
          ];
          code.push(
            `local ${name}: String = Ansi.moveTo(${row}, ${column});`,
            `ansiShow("move", ${name});`,
            `${name}.destroy();`,
          );
          output.push(show("move", `${ESC}[${row};${column}H`));
          break;
        }
        default: {
          const name = fresh("painted");
          const text = pick(["hi", "", "漢字", "a\tb", "50%"]);
          const style = pick([
            ["Ansi.bold()", `${ESC}[1m`],
            ["Ansi.red()", `${ESC}[31m`],
            ["Ansi.bgBlue()", `${ESC}[44m`],
            ["Ansi.underline()", `${ESC}[4m`],
            ['""', ""],
          ] as const);
          const enabled = int(0, 2);
          code.push(
            enabled === 2
              ? `local ${name}: String = Ansi.paint(${bplText(text)}, ${style[0]});`
              : `local ${name}: String = Ansi.paintIf(${bplText(text)}, ${style[0]}, ${enabled === 1});`,
            `ansiShow("paint", ${name});`,
            `${name}.destroy();`,
          );
          output.push(
            show("paint", enabled === 0 ? text : `${style[1]}${text}${ESC}[0m`),
          );
          break;
        }
      }
    }
    return {
      declarations,
      imports: [
        'import [String] from "std/string.bpl";',
        'import [Ansi] from "std/ansi.bpl";',
      ],
      code,
      output,
    };
  };

  /**
   * `Duration` text: Go-style and ISO 8601 parsing against an exact BigInt
   * model, `format`/`formatIso`, and reading both forms back.
   */
  const durationBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    const LONG_MAX = 2n ** 63n - 1n;
    const LONG_MIN = -(2n ** 63n);
    const digitsText = (min: number, max: number) =>
      Array.from({ length: int(min, max) }, () => String(int(0, 9))).join("");
    // Fraction digits after the ninth are ignored.
    const fractionValue = (digits: string): [bigint, bigint] => {
      const kept = digits.slice(0, 9);
      return [kept === "" ? 0n : BigInt(kept), 10n ** BigInt(kept.length)];
    };
    const goUnits: Record<string, [bigint, bigint]> = {
      h: [3600000000n, 1n],
      m: [60000000n, 1n],
      s: [1000000n, 1n],
      ms: [1000n, 1n],
      us: [1n, 1n],
      ns: [1n, 1000n],
    };
    const isoUnits: Record<string, bigint> = {
      D: 86400000n,
      H: 3600000n,
      M: 60000n,
      S: 1000n,
    };
    const signed = (negative: boolean, magnitude: bigint): bigint | null => {
      const value = negative ? -magnitude : magnitude;
      return value >= LONG_MIN && value <= LONG_MAX ? value : null;
    };
    const parseGo = (text: string, negative: boolean): bigint | null => {
      if (text === "0") return 0n;
      if (text === "") return null;
      let totalUs = 0n;
      const component = /^([0-9]*)(?:\.([0-9]*))?(ms|us|ns|h|m|s)/;
      let rest = text;
      while (rest !== "") {
        const match = component.exec(rest);
        if (!match) return null;
        const [all, whole = "", fraction, unit] = match;
        if (whole === "" && (fraction ?? "") === "") return null;
        const wholeValue = whole === "" ? 0n : BigInt(whole);
        if (wholeValue > LONG_MAX) return null;
        const [f, scale] = fractionValue(fraction ?? "");
        const [num, den] = goUnits[unit!]!;
        totalUs += ((wholeValue * scale + f) * num) / (scale * den);
        rest = rest.slice(all.length);
      }
      return signed(negative, totalUs / 1000n);
    };
    const parseIso = (text: string, negative: boolean): bigint | null => {
      const match =
        /^(?:([0-9]+)(?:[.,]([0-9]+))?D)?(?:T(?:([0-9]+)(?:[.,]([0-9]+))?H)?(?:([0-9]+)(?:[.,]([0-9]+))?M)?(?:([0-9]+)(?:[.,]([0-9]+))?S)?)?$/i.exec(
          text,
        );
      if (!match) return null;
      const parts = [
        [match[1], match[2], "D"],
        [match[3], match[4], "H"],
        [match[5], match[6], "M"],
        [match[7], match[8], "S"],
      ] as const;
      const present = parts.filter(([whole]) => whole !== undefined);
      if (present.length === 0) return null;
      if (/T/i.test(text) && !present.some(([, , unit]) => unit !== "D")) {
        return null;
      }
      // Only the last component may have a fraction.
      if (present.slice(0, -1).some(([, fraction]) => fraction !== undefined)) {
        return null;
      }
      let totalMs = 0n;
      for (const [whole, fraction, unit] of present) {
        const wholeValue = BigInt(whole!);
        if (wholeValue > LONG_MAX) return null;
        const [f, scale] = fractionValue(fraction ?? "");
        totalMs += ((wholeValue * scale + f) * isoUnits[unit]!) / scale;
      }
      return signed(negative, totalMs);
    };
    const parse = (text: string): bigint | null => {
      let rest = text;
      let negative = false;
      if (rest.startsWith("-") || rest.startsWith("+")) {
        negative = rest[0] === "-";
        rest = rest.slice(1);
      }
      if (/^p/i.test(rest)) return parseIso(rest.slice(1), negative);
      return parseGo(rest, negative);
    };
    const formatGo = (ms: bigint): string => {
      const sign = ms < 0n ? "-" : "";
      const m = ms < 0n ? -ms : ms;
      if (m === 0n) return "0s";
      if (m < 1000n) return `${sign}${m}ms`;
      const hours = m / 3600000n;
      const minutes = (m / 60000n) % 60n;
      const seconds = (m / 1000n) % 60n;
      const millis = m % 1000n;
      const fraction =
        millis === 0n
          ? ""
          : `.${millis.toString().padStart(3, "0").replace(/0+$/, "")}`;
      if (hours > 0n)
        return `${sign}${hours}h${minutes}m${seconds}${fraction}s`;
      if (minutes > 0n) return `${sign}${minutes}m${seconds}${fraction}s`;
      return `${sign}${seconds}${fraction}s`;
    };
    const formatIso = (ms: bigint): string => {
      const sign = ms < 0n ? "-" : "";
      let m = ms < 0n ? -ms : ms;
      const days = m / 86400000n;
      m %= 86400000n;
      const hours = m / 3600000n;
      m %= 3600000n;
      const minutes = m / 60000n;
      m %= 60000n;
      const seconds = m / 1000n;
      const millis = m % 1000n;
      let text = `${sign}P${days > 0n ? `${days}D` : ""}`;
      if (hours + minutes + seconds + millis > 0n) {
        text += "T";
        if (hours > 0n) text += `${hours}H`;
        if (minutes > 0n) text += `${minutes}M`;
        if (millis > 0n) {
          text += `${seconds}.${millis.toString().padStart(3, "0").replace(/0+$/, "")}S`;
        } else if (seconds > 0n) {
          text += `${seconds}S`;
        }
      } else if (days === 0n) {
        text += "T0S";
      }
      return text;
    };
    const number = (): string =>
      pick([
        () => String(int(0, 99)),
        () => digitsText(1, 3),
        () => `0${int(0, 9)}`,
        () => digitsText(10, 13),
        () => digitsText(18, 20),
      ])();
    const fraction = (): string =>
      pick(["", "", "", `.${digitsText(1, 3)}`, `.${digitsText(9, 12)}`, "."]);
    const goText = (): string => {
      if (int(0, 9) === 0) return "0";
      const parts = Array.from({ length: int(1, 4) }, () => {
        const unit = pick(Object.keys(goUnits));
        return `${pick([number(), number(), ""])}${fraction()}${unit}`;
      });
      return parts.join("");
    };
    const isoText = (): string => {
      const pieces: string[] = [];
      const lower = int(0, 4) === 0;
      if (int(0, 1) === 0) pieces.push(`${number()}D`);
      const time = ["H", "M", "S"].filter(() => int(0, 1) === 0);
      if (time.length > 0 || int(0, 5) === 0) {
        pieces.push("T", ...time.map((unit) => `${number()}${unit}`));
      }
      if (pieces.length > 0 && int(0, 2) === 0) {
        const last = pieces.length - 1;
        if (pieces[last] !== "T") {
          pieces[last] = pieces[last]!.replace(
            /([A-Z])$/,
            `${pick([".", ","])}${digitsText(1, 10)}$1`,
          );
        }
      }
      const text = `P${pieces.join("")}`;
      return lower ? text.toLowerCase() : text;
    };
    const mutate = (text: string): string =>
      pick([
        () => `${text}x`,
        () => text.replace(/[a-zA-Z]+$/, ""),
        () => `${text}${text.replace(/^[-+]?P/i, "")}`,
        () => text.replace(/\d/, ".5"),
        () => text.replace(/(\d)([A-Za-z])/, "$1 $2"),
        () => `-${text}`,
        () => text.replace(/T/i, ""),
        () => text.replace(/D/i, "Y"),
        () => text.replace(/S$/i, "W"),
        () => text.replace(/([0-9]+)H/i, "$1.5H"),
        () =>
          pick([
            "",
            "-",
            "+",
            "P",
            "PT",
            "P1DT",
            "PT1S1H",
            "PT1H1H",
            "PT1.5H30M",
            "PT1.S",
            "PT.5S",
            "P1H",
            "PT1D",
            "00",
            "1.5.5s",
            ".s",
            "1",
            "h",
          ]),
      ])();
    const literal = (text: string) => `"${text}"`;
    const parseLine = (text: string) => {
      code.push(
        `parsed = Duration.fromMs(cast<long>(-12345));`,
        `printf("parse=%d %ld\\n", cast<int>(Duration.parse(${literal(text)}, &parsed)), parsed.milliseconds);`,
      );
      const value = parse(text);
      output.push(value === null ? "parse=0 -12345" : `parse=1 ${value}`);
    };
    const longLit = (v: bigint) =>
      v === LONG_MIN
        ? "(cast<long>(-9223372036854775807) - 1)"
        : `cast<long>(${v})`;
    code.push("local parsed: Duration = Duration.fromMs(cast<long>(0));");
    for (let index = int(6, 16); index > 0; index--) {
      switch (int(0, 4)) {
        case 0: {
          const text = goText();
          parseLine(
            int(0, 4) === 0
              ? mutate(text)
              : `${pick(["", "", "-", "+"])}${text}`,
          );
          break;
        }
        case 1: {
          const text = isoText();
          parseLine(
            int(0, 3) === 0 ? mutate(text) : `${pick(["", "", "-"])}${text}`,
          );
          break;
        }
        default: {
          const ms = pick([
            () => BigInt(int(-5000, 5000)),
            () => BigInt(int(-2147483648, 2147483647)) * BigInt(int(1, 100000)),
            () => LONG_MAX - BigInt(int(0, 2)),
            () => LONG_MIN + BigInt(int(0, 2)),
            () => BigInt(pick([1, -1])) * BigInt(int(0, 1000)) * 86400000n,
          ])();
          const name = fresh("duration");
          code.push(
            `local ${name}: Duration = Duration.fromMs(${longLit(ms)});`,
            `local ${name}Go: string = ${name}.format();`,
            `local ${name}Iso: string = ${name}.formatIso();`,
            `printf("format=%s %s\\n", ${name}Go, ${name}Iso);`,
            `parsed = Duration.fromMs(cast<long>(0));`,
            `printf("back=%d %ld", cast<int>(Duration.parse(${name}Go, &parsed)), parsed.milliseconds);`,
            `parsed = Duration.fromMs(cast<long>(0));`,
            `printf(" %d %ld\\n", cast<int>(Duration.parse(${name}Iso, &parsed)), parsed.milliseconds);`,
            `free(cast<*void>(${name}Go));`,
            `free(cast<*void>(${name}Iso));`,
          );
          const go = formatGo(ms);
          const iso = formatIso(ms);
          output.push(`format=${go} ${iso}`);
          const goBack = parse(go);
          const isoBack = parse(iso);
          output.push(
            `back=${goBack === null ? "0 0" : `1 ${goBack}`} ${isoBack === null ? "0 0" : `1 ${isoBack}`}`,
          );
          break;
        }
      }
    }
    return {
      imports: [
        'import [free] from "std/c.bpl";',
        'import [Duration] from "std/time.bpl";',
      ],
      code,
      output,
    };
  };

  /**
   * `std/matrix` on small integer matrices against exact BigInt models:
   * arithmetic, trace, norm, determinant, rank, inverse (as the adjugate,
   * det * inverse) and toString, including values far beyond 64 bits.
   */
  const matrixBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    type Grid = bigint[][];
    interface Value {
      name: string;
      grid: Grid;
      rows: number;
      cols: number;
      /** Entries too large for exact double arithmetic. */
      huge?: boolean;
    }
    const values: Value[] = [];
    const floatLiteral = (v: bigint) => `${v}.0`;
    const make = (
      rows: number,
      cols: number,
      f: (i: number, j: number) => bigint,
    ): Grid =>
      Array.from({ length: rows }, (_, i) =>
        Array.from({ length: cols }, (_, j) => f(i, j)),
      );
    const add = (expr: string, grid: Grid, rows: number, cols: number) => {
      const name = fresh("mat");
      code.push(`local ${name}: Matrix = ${expr};`);
      values.push({ name, grid, rows, cols });
      return values[values.length - 1]!;
    };
    const create = () => {
      const rows = int(0, 4);
      const cols = pick([rows, int(0, 4)]);
      const grid = make(rows, cols, () =>
        BigInt(pick([0, int(-9, 9), int(-3, 3)])),
      );
      const value = add(`Matrix.new(${rows}, ${cols})`, grid, rows, cols);
      grid.forEach((row, i) =>
        row.forEach((v, j) => {
          if (v !== 0n)
            code.push(`${value.name}.set(${i}, ${j}, ${floatLiteral(v)});`);
        }),
      );
    };
    const showGrid = (grid: Grid, decimals: number) =>
      grid.map(
        (row) =>
          `[${row.map((v) => `${v}${decimals > 0 ? `.${"0".repeat(decimals)}` : ""}`).join(", ")}]`,
      );
    const printGrid = (value: Value, decimals: number) => {
      const s = fresh("text");
      code.push(
        `local ${s}: String = ${value.name}.toString(${decimals});`,
        `printf("%s", ${s}.cstr());`,
        `${s}.destroy();`,
      );
      output.push(...showGrid(value.grid, decimals));
    };
    const det = (grid: Grid): bigint => {
      const n = grid.length;
      if (n === 0) return 1n;
      // Bareiss fraction-free elimination.
      const m = grid.map((row) => [...row]);
      let sign = 1n;
      let previous = 1n;
      for (let k = 0; k < n - 1; k++) {
        if (m[k]![k] === 0n) {
          const swap = m.findIndex((row, i) => i > k && row[k] !== 0n);
          if (swap < 0) return 0n;
          [m[k], m[swap]] = [m[swap]!, m[k]!];
          sign = -sign;
        }
        for (let i = k + 1; i < n; i++) {
          for (let j = k + 1; j < n; j++) {
            m[i]![j] =
              (m[i]![j]! * m[k]![k]! - m[i]![k]! * m[k]![j]!) / previous;
          }
        }
        previous = m[k]![k]!;
      }
      return sign * m[n - 1]![n - 1]!;
    };
    const rank = (grid: Grid, cols: number): number => {
      const m = grid.map((row) => [...row]);
      let r = 0;
      for (let c = 0; c < cols && r < m.length; c++) {
        const p = m.findIndex((row, i) => i >= r && row[c] !== 0n);
        if (p < 0) continue;
        [m[r], m[p]] = [m[p]!, m[r]!];
        for (let i = r + 1; i < m.length; i++) {
          const factor = m[i]![c]!;
          const pivot = m[r]![c]!;
          for (let j = 0; j < cols; j++)
            m[i]![j] = m[i]![j]! * pivot - factor * m[r]![j]!;
        }
        r++;
      }
      return r;
    };
    const minor = (grid: Grid, skipRow: number, skipCol: number): Grid =>
      grid
        .filter((_, i) => i !== skipRow)
        .map((row) => row.filter((_, j) => j !== skipCol));
    // Exact integer entries square exactly in doubles up to 1e140; beyond
    // that the library scales by the largest entry, in row-major order.
    const norm = (grid: Grid): number => {
      const entries = grid.flat().map(Number);
      const largest = Math.max(0, ...entries.map(Math.abs));
      if (largest === 0) return 0;
      if (largest > 1e140) {
        let sum = 0;
        for (const x of entries) sum += (x / largest) * (x / largest);
        return largest * Math.sqrt(sum);
      }
      let sum = 0;
      for (const x of entries) sum += x * x;
      return Math.sqrt(sum);
    };
    create();
    for (let index = int(6, 16); index > 0; index--) {
      const operation = int(0, 13);
      if (operation === 0) {
        create();
        continue;
      }
      // Arithmetic on the huge entries rounds, so they are only printed,
      // indexed, traced and normed.
      const exact = values.filter((value) => !value.huge);
      const viewOnly = operation === 7 || operation === 11;
      const a = pick(viewOnly || exact.length === 0 ? values : exact);
      const b = pick(exact.length === 0 ? values : exact);
      if (!viewOnly && a.huge) continue;
      switch (operation) {
        case 1:
        case 2: {
          const subtract = operation === 2;
          const same = a.rows === b.rows && a.cols === b.cols;
          if (!same) {
            code.push(
              `try { local bad: Matrix = ${a.name}.${subtract ? "subtract" : "add"}(&${b.name}); bad.destroy(); printf("shape=ok\\n"); } catch { printf("shape=throw\\n"); }`,
            );
            output.push("shape=throw");
            break;
          }
          const value = add(
            `${a.name}.${subtract ? "subtract" : "add"}(&${b.name})`,
            make(a.rows, a.cols, (i, j) =>
              subtract
                ? a.grid[i]![j]! - b.grid[i]![j]!
                : a.grid[i]![j]! + b.grid[i]![j]!,
            ),
            a.rows,
            a.cols,
          );
          printGrid(value, 0);
          break;
        }
        case 3: {
          const k = BigInt(int(-4, 4));
          printGrid(
            add(
              `${a.name}.scale(${floatLiteral(k)})`,
              make(a.rows, a.cols, (i, j) => a.grid[i]![j]! * k),
              a.rows,
              a.cols,
            ),
            int(0, 2),
          );
          break;
        }
        case 4: {
          if (a.cols !== b.rows) {
            code.push(
              `try { local bad: Matrix = ${a.name}.multiply(&${b.name}); bad.destroy(); printf("mul=ok\\n"); } catch { printf("mul=throw\\n"); }`,
            );
            output.push("mul=throw");
            break;
          }
          printGrid(
            add(
              `${a.name}.multiply(&${b.name})`,
              make(a.rows, b.cols, (i, j) => {
                let sum = 0n;
                for (let k = 0; k < a.cols; k++)
                  sum += a.grid[i]![k]! * b.grid[k]![j]!;
                return sum;
              }),
              a.rows,
              b.cols,
            ),
            0,
          );
          break;
        }
        case 5:
          if (a.rows === b.rows && a.cols === b.cols) {
            printGrid(
              add(
                `${a.name}.hadamard(&${b.name})`,
                make(a.rows, a.cols, (i, j) => a.grid[i]![j]! * b.grid[i]![j]!),
                a.rows,
                a.cols,
              ),
              1,
            );
          }
          break;
        case 6:
          printGrid(
            add(
              `${a.name}.transpose()`,
              make(a.cols, a.rows, (i, j) => a.grid[j]![i]!),
              a.cols,
              a.rows,
            ),
            0,
          );
          break;
        case 7: {
          let trace = 0n;
          for (let i = 0; i < Math.min(a.rows, a.cols); i++)
            trace += a.grid[i]![i]!;
          code.push(
            `printf("trace=%.1f norm=%.17g\\n", ${a.name}.trace(), ${a.name}.norm());`,
          );
          output.push(`trace=${trace}.0 norm=${formatG17(norm(a.grid))}`);
          break;
        }
        case 8: {
          if (a.rows !== a.cols) {
            code.push(
              `try { printf("det=%f\\n", ${a.name}.determinant()); } catch { printf("det=throw\\n"); }`,
            );
            output.push("det=throw");
            break;
          }
          code.push(
            `printf("det=%ld\\n", cast<long>(Math.round(${a.name}.determinant())));`,
          );
          output.push(`det=${det(a.grid)}`);
          break;
        }
        case 9:
          code.push(`printf("rank=%d\\n", ${a.name}.rank());`);
          output.push(`rank=${rank(a.grid, a.cols)}`);
          break;
        case 10: {
          if (a.rows !== a.cols || det(a.grid) === 0n) {
            code.push(
              `try { local bad: Matrix = ${a.name}.inverse(); bad.destroy(); printf("inverse=ok\\n"); } catch { printf("inverse=throw\\n"); }`,
            );
            output.push("inverse=throw");
            break;
          }
          const d = det(a.grid);
          const inverse = fresh("inverse");
          const n = a.rows;
          code.push(
            `local ${inverse}: Matrix = ${a.name}.inverse();`,
            `printf("adj=");`,
            `loop (local i: int = 0; i < ${n}; i = i + 1) { loop (local j: int = 0; j < ${n}; j = j + 1) { printf(" %ld", cast<long>(Math.round(${inverse}.get(i, j) * ${floatLiteral(d)}))); } }`,
            `printf("\\n");`,
            `${inverse}.destroy();`,
          );
          const adjugate: bigint[] = [];
          for (let i = 0; i < n; i++) {
            for (let j = 0; j < n; j++) {
              const cofactor = det(minor(a.grid, j, i));
              adjugate.push((i + j) % 2 === 0 ? cofactor : -cofactor);
            }
          }
          output.push(`adj=${adjugate.map((v) => ` ${v}`).join("")}`);
          break;
        }
        case 11: {
          const row = int(-1, a.rows);
          const col = int(-1, a.cols);
          const inside = row >= 0 && row < a.rows && col >= 0 && col < a.cols;
          code.push(
            `try { printf("get=%.1f\\n", ${a.name}.get(${row}, ${col})); } catch { printf("get=throw\\n"); }`,
          );
          output.push(inside ? `get=${a.grid[row]![col]}.0` : "get=throw");
          break;
        }
        case 12: {
          // Exact integers far beyond 64 bits print in full.
          const big = BigInt(pick([1, -1, 3, 5])) * 2n ** BigInt(int(60, 1000));
          const value = add(`Matrix.new(1, 2)`, [[big, 7n]], 1, 2);
          value.huge = true;
          code.push(
            `${value.name}.set(0, 0, ${floatLiteral(big)});`,
            `${value.name}.set(0, 1, 7.0);`,
          );
          printGrid(value, int(0, 3));
          break;
        }
        default:
          code.push(
            `try { local bad: String = ${a.name}.toString(-1); bad.destroy(); printf("decimals=ok\\n"); } catch { printf("decimals=throw\\n"); }`,
          );
          output.push("decimals=throw");
          break;
      }
    }
    for (const value of values) code.push(`${value.name}.destroy();`);
    return {
      imports: [
        'import [String] from "std/string.bpl";',
        'import [Math] from "std/math.bpl";',
        'import [Matrix] from "std/matrix.bpl";',
      ],
      code,
      output,
    };
  };

  /**
   * `Complex` on Gaussian integers (with divisions and negative powers by
   * divisors whose squared magnitude is a power of two, so every result is
   * an exact dyadic double), and `Vec2`/`Vec3` on integer coordinates.
   */
  const vectorBlock = (): Block => {
    const code: string[] = [];
    const output: string[] = [];
    // Dyadic rationals as [numerator, log2 of the denominator].
    type Dyadic = [bigint, number];
    const reduce = ([n, e]: Dyadic): Dyadic => {
      while (e > 0 && n % 2n === 0n) {
        n /= 2n;
        e--;
      }
      return [n, e];
    };
    // Printed values get "+ 0.0", which turns a negative zero positive: the
    // integer model has no signed zeros.
    const show = ([n, e]: Dyadic): string => formatG17(Number(n) / 2 ** e);
    const literal = (n: bigint) => `${n}.0`;
    interface Gaussian {
      re: bigint;
      im: bigint;
      e: number;
    }
    const g = (re: bigint, im: bigint, e = 0): Gaussian => {
      // Keep a shared power-of-two denominator.
      while (e > 0 && re % 2n === 0n && im % 2n === 0n) {
        re /= 2n;
        im /= 2n;
        e--;
      }
      return { re, im, e };
    };
    const mul = (a: Gaussian, b: Gaussian) =>
      g(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re, a.e + b.e);
    const conj = (a: Gaussian) => g(a.re, -a.im, a.e);
    const norm2Exp = (b: Gaussian): number => {
      // |b|^2 as a power of two (b is chosen so it is one).
      let m = b.re * b.re + b.im * b.im;
      let k = 0;
      while (m > 1n) {
        m /= 2n;
        k++;
      }
      return k - 2 * b.e;
    };
    const div = (a: Gaussian, b: Gaussian): Gaussian => {
      const p = mul(a, conj(b));
      const k = norm2Exp(b);
      return k >= 0
        ? g(p.re, p.im, p.e + k)
        : g(p.re * 2n ** BigInt(-k), p.im * 2n ** BigInt(-k), p.e);
    };
    const showComplex = (label: string, value: Gaussian) =>
      `${label}=${show(reduce([value.re, value.e]))} ${show(reduce([value.im, value.e]))}`;
    const complexes: { name: string; value: Gaussian }[] = [];
    const smallInt = () => BigInt(int(-9, 9));
    const dyadicDivisors: [bigint, bigint][] = [
      [1n, 0n],
      [-1n, 0n],
      [0n, 1n],
      [0n, -1n],
      [1n, 1n],
      [1n, -1n],
      [-1n, 1n],
      [2n, 0n],
      [0n, 2n],
      [2n, 2n],
      [-2n, 2n],
      [4n, 0n],
    ];
    const addComplex = (expr: string, value: Gaussian) => {
      const name = fresh("z");
      code.push(`local ${name}: Complex = ${expr};`);
      complexes.push({ name, value });
      return name;
    };
    const printComplex = (label: string, expr: string, value: Gaussian) => {
      const name = fresh("w");
      code.push(
        `local ${name}: Complex = ${expr};`,
        `printf("${label}=%.17g %.17g\\n", ${name}.real + 0.0, ${name}.imag + 0.0);`,
      );
      output.push(showComplex(label, value));
    };
    {
      const re = smallInt();
      const im = smallInt();
      addComplex(`Complex.new(${literal(re)}, ${literal(im)})`, g(re, im));
    }
    const vectors: { name: string; dims: 2 | 3; v: bigint[] }[] = [];
    const addVector = (dims: 2 | 3, v: bigint[]) => {
      const name = fresh("v");
      code.push(
        `local ${name}: Vec${dims} = Vec${dims}.new(${v.map(literal).join(", ")});`,
      );
      vectors.push({ name, dims, v });
    };
    const triples: bigint[][] = [
      [3n, 4n],
      [5n, 12n],
      [8n, 15n],
      [20n, 21n],
      [0n, 7n],
      [2n, 3n, 6n],
      [1n, 4n, 8n],
      [1n, 2n, 2n],
      [4n, 4n, 7n],
      [0n, 0n, 3n],
    ];
    for (let index = int(8, 20); index > 0; index--) {
      switch (int(0, 11)) {
        case 0: {
          const re = smallInt();
          const im = smallInt();
          addComplex(`Complex.new(${literal(re)}, ${literal(im)})`, g(re, im));
          break;
        }
        case 1: {
          const a = pick(complexes);
          const b = pick(complexes);
          const op = pick(["add", "sub", "mul"] as const);
          const value =
            op === "mul"
              ? mul(a.value, b.value)
              : (() => {
                  const e = Math.max(a.value.e, b.value.e);
                  const scale = (x: Gaussian) => 2n ** BigInt(e - x.e);
                  const sign = op === "sub" ? -1n : 1n;
                  return g(
                    a.value.re * scale(a.value) +
                      sign * b.value.re * scale(b.value),
                    a.value.im * scale(a.value) +
                      sign * b.value.im * scale(b.value),
                    e,
                  );
                })();
          const operator = { add: "+", sub: "-", mul: "*" }[op];
          addComplex(
            int(0, 1) === 0
              ? `${a.name}.${op}(${b.name})`
              : `${a.name} ${operator} ${b.name}`,
            value,
          );
          break;
        }
        case 2: {
          const a = pick(complexes);
          const [re, im] = pick(dyadicDivisors);
          const divisor = g(re, im);
          const name = fresh("d");
          code.push(
            `local ${name}: Complex = Complex.new(${literal(re)}, ${literal(im)});`,
          );
          printComplex(
            "div",
            int(0, 1) === 0 ? `${a.name}.div(${name})` : `${a.name} / ${name}`,
            div(a.value, divisor),
          );
          break;
        }
        case 3: {
          const a = pick(complexes);
          const n = int(0, 6);
          let value = g(1n, 0n);
          for (let i = 0; i < n; i++) value = mul(value, a.value);
          printComplex("pow", `${a.name}.pow(${n})`, value);
          break;
        }
        case 4: {
          const [re, im] = pick(dyadicDivisors);
          const base = g(re, im);
          const n = int(1, 5);
          let value = g(1n, 0n);
          for (let i = 0; i < n; i++) value = div(value, base);
          const name = fresh("d");
          code.push(
            `local ${name}: Complex = Complex.new(${literal(re)}, ${literal(im)});`,
          );
          printComplex("powneg", `${name}.pow(${-n})`, value);
          break;
        }
        case 5: {
          const a = pick(complexes);
          const which = pick(["conjugate", "negate", "clone"] as const);
          printComplex(
            which,
            which === "negate" && int(0, 1) === 0
              ? `-${a.name}`
              : `${a.name}.${which}()`,
            which === "conjugate"
              ? conj(a.value)
              : which === "negate"
                ? g(-a.value.re, -a.value.im, a.value.e)
                : a.value,
          );
          break;
        }
        case 6: {
          const a = pick(complexes);
          const b = pick(complexes);
          const v = a.value;
          const equal =
            v.re === b.value.re && v.im === b.value.im && v.e === b.value.e;
          code.push(
            `printf("pred=%d %d %d %d %d\\n", cast<int>(${a.name}.isReal()), cast<int>(${a.name}.isImaginary()), cast<int>(${a.name}.isZero()), cast<int>(${a.name} == ${b.name}), cast<int>(${a.name} != ${b.name}));`,
            `printf("abs2=%.17g\\n", ${a.name}.absSquared() + 0.0);`,
          );
          output.push(
            `pred=${Number(v.im === 0n)} ${Number(v.re === 0n)} ${Number(v.re === 0n && v.im === 0n)} ${Number(equal)} ${Number(!equal)}`,
            `abs2=${show(reduce([v.re * v.re + v.im * v.im, 2 * v.e]))}`,
          );
          break;
        }
        case 7: {
          const t = pick(triples.filter((x) => x.length === 2));
          const k = BigInt(pick([1, 2, -3, 5]));
          const [x, y] = [t[0]! * k, t[1]! * k];
          const swap = int(0, 1) === 0;
          const name = fresh("m");
          code.push(
            `local ${name}: Complex = Complex.new(${literal(swap ? y : x)}, ${literal(swap ? x : y)});`,
            `printf("abs=%.17g\\n", ${name}.abs());`,
          );
          const length = BigInt(Math.round(Math.sqrt(Number(x * x + y * y))));
          output.push(`abs=${length}`);
          break;
        }
        case 8: {
          const dims = pick([2, 3] as const);
          addVector(dims, Array.from({ length: dims }, smallInt));
          break;
        }
        case 9: {
          const pool = vectors.length > 0 ? vectors : null;
          if (!pool) break;
          const a = pick(pool);
          const b = pick(pool.filter((x) => x.dims === a.dims));
          const op = pick([
            "add",
            "sub",
            "dot",
            "scale",
            "half",
            "neg",
            "eq",
            "cross",
          ] as const);
          const showV = (label: string, v: (bigint | Dyadic)[]) =>
            `${label}=${v.map((x) => (Array.isArray(x) ? show(reduce(x)) : show([x, 0]))).join(" ")}`;
          const fields = a.dims === 2 ? ["x", "y"] : ["x", "y", "z"];
          const printV = (
            label: string,
            expr: string,
            v: (bigint | Dyadic)[],
          ) => {
            const name = fresh("r");
            code.push(
              `local ${name}: Vec${a.dims} = ${expr};`,
              `printf("${label}=${fields.map(() => "%.17g").join(" ")}\\n", ${fields.map((f) => `${name}.${f} + 0.0`).join(", ")});`,
            );
            output.push(showV(label, v));
          };
          if (op === "add" || op === "sub") {
            const sign = op === "sub" ? -1n : 1n;
            printV(
              op,
              int(0, 1) === 0
                ? `${a.name}.${op}(${b.name})`
                : `${a.name} ${op === "add" ? "+" : "-"} ${b.name}`,
              a.v.map((x, i) => x + sign * b.v[i]!),
            );
          } else if (op === "dot") {
            code.push(
              `printf("dot=%.17g\\n", ${a.name}.dot(${b.name}) + 0.0);`,
            );
            output.push(
              `dot=${show([a.v.reduce((s, x, i) => s + x * b.v[i]!, 0n), 0])}`,
            );
          } else if (op === "scale") {
            const k = BigInt(int(-5, 5));
            printV(
              "scale",
              `${a.name} * ${literal(k)}`,
              a.v.map((x) => x * k),
            );
          } else if (op === "half") {
            const e = int(1, 3);
            printV(
              "div",
              `${a.name} / ${literal(2n ** BigInt(e))}`,
              a.v.map((x): Dyadic => [x, e]),
            );
          } else if (op === "neg") {
            printV(
              "neg",
              `-${a.name}`,
              a.v.map((x) => -x),
            );
          } else if (op === "eq") {
            const equal = a.v.every((x, i) => x === b.v[i]);
            code.push(
              `printf("veq=%d %d\\n", cast<int>(${a.name} == ${b.name}), cast<int>(${a.name} != ${b.name}));`,
            );
            output.push(`veq=${Number(equal)} ${Number(!equal)}`);
          } else if (a.dims === 3) {
            const [x1, y1, z1] = a.v as [bigint, bigint, bigint];
            const [x2, y2, z2] = b.v as [bigint, bigint, bigint];
            printV("cross", `${a.name}.cross(${b.name})`, [
              y1 * z2 - z1 * y2,
              z1 * x2 - x1 * z2,
              x1 * y2 - y1 * x2,
            ]);
          }
          break;
        }
        default: {
          const t = pick(triples);
          const k = BigInt(pick([1, 3, -2]));
          const v = t.map((x) => x * k);
          const dims = v.length as 2 | 3;
          const name = fresh("len");
          code.push(
            `local ${name}: Vec${dims} = Vec${dims}.new(${v.map(literal).join(", ")});`,
            `printf("len=%.17g\\n", ${name}.length());`,
          );
          output.push(
            `len=${BigInt(Math.round(Math.sqrt(Number(v.reduce((s, x) => s + x * x, 0n)))))}`,
          );
          break;
        }
      }
    }
    const used = code.join("\n");
    for (const { name } of [...complexes, ...vectors]) {
      if ((used.match(new RegExp(`\\b${name}\\b`, "g")) ?? []).length < 2) {
        code.push(`printf("keep=%d\\n", cast<int>(${name} == ${name}));`);
        output.push("keep=1");
      }
    }
    return {
      imports: [
        'import [Complex] from "std/complex.bpl";',
        'import [Vec2] from "std/vec2.bpl";',
        'import [Vec3] from "std/vec3.bpl";',
      ],
      code,
      output,
    };
  };

  const blocks: Record<string, () => Block> = {
    stringBlock,
    arrayBlock,
    mapBlock,
    setBlock,
    dequeBlock,
    bigIntBlock,
    rationalBlock,
    codecBlock,
    heapBlock,
    listBlock,
    bitsBlock,
    parseBlock,
    hashBlock,
    checksumBlock,
    pathBlock,
    urlBlock,
    utf8Block,
    jsonBlock,
    regexBlock,
    dateBlock,
    algorithmBlock,
    textToolsBlock,
    reflectionBlock,
    treeMapBlock,
    lruBlock,
    ringBlock,
    unionFindBlock,
    trieBlock,
    decimalBlock,
    csvBlock,
    base85Block,
    uuidBlock,
    compressBlock,
    iniBlock,
    tableBlock,
    graphBlock,
    bitOpsBlock,
    binaryBlock,
    argParserBlock,
    stringUtilsBlock,
    rangeBlock,
    iterBlock,
    semverBlock,
    mathBlock,
    resultBlock,
    scopeStackBlock,
    ansiBlock,
    durationBlock,
    matrixBlock,
    vectorBlock,
  };
  const allowed = Object.entries(blocks)
    .filter(([name]) => only === undefined || only.includes(name))
    .map(([, block]) => block);
  if (allowed.length === 0) {
    throw new Error(`no standard library blocks named ${only?.join(", ")}`);
  }
  const chosen = Array.from({ length: int(2, 5) }, () => pick(allowed)());
  const lines = [
    "extern printf(fmt: string, ...);",
    ...new Set(chosen.flatMap((block) => block.imports)),
    // A block chosen twice contributes its declarations once.
    ...new Set(chosen.map((block) => (block.declarations ?? []).join("\n"))),
    "frame main() ret int {",
    ...chosen.flatMap((block) => [
      "    {",
      ...block.code.map((line) => `        ${line}`),
      "    }",
    ]),
    "    return 0;",
    "}",
    ...chosen.flatMap((block) =>
      block.output.map((line) => `${EXPECT_MARKER}${line}`),
    ),
  ];
  return {
    source: `${lines.join("\n")}\n`,
    expectedStdout: chosen
      .flatMap((block) => block.output)
      .map((line) => `${line}\n`)
      .join(""),
  };
}
