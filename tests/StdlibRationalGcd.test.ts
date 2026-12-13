import { test } from "bun:test";
import { expectCorrectnessSuite } from "./helpers/compilerCorrectness";

const minimum = -(1n << 63n);
const cases: Array<[bigint, bigint]> = [
  [minimum, -1n],
  [-1n, minimum],
  [minimum, 1n],
  [1n, minimum],
  [minimum, -2n],
  [-2n, minimum],
  [minimum, 3n],
  [3n, minimum],
  [0n, -1n],
  [-1n, 0n],
  [-72n, 30n],
  [72n, -30n],
];
const gcd = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
};
test("Rational gcd handles LONG_MIN and negative unit divisors", () => {
  expectCorrectnessSuite([
    {
      name: "rational-gcd-negative-unit",
      validateLlvm: true,
      source: `
      import [Rational] from "std/rational.bpl";
      extern printf(fmt: string, ...);
      frame main() ret int {
        ${cases.map(([a, b]) => `printf("%ld\\n", Rational.gcd(cast<long>(${a}), cast<long>(${b})));`).join("\n")}
        return 0;
      }`,
      expectedStdout: cases.map(([a, b]) => gcd(a, b)).join("\n") + "\n",
    },
  ]);
}, 60000);

// BUG-963: the gcd of the minimum long with zero or itself is 2^63, which
// came back as the minimum long; it now throws, while simplify still reduces
// such values.
test("Rational gcd rejects a result of 2^63", () => {
  expectCorrectnessSuite([
    {
      name: "rational-gcd-minimum",
      source: `
      import [Rational] from "std/rational.bpl";
      extern printf(fmt: string, ...);
      frame tryGcd(a: long, b: long) {
        try { printf("%ld\\n", Rational.gcd(a, b)); } catch (m: string) { printf("%s\\n", m); }
      }
      frame main() ret int {
        local minimum: long = cast<long>(-9223372036854775807) - 1;
        tryGcd(minimum, cast<long>(0));
        tryGcd(cast<long>(0), minimum);
        tryGcd(minimum, minimum);
        tryGcd(minimum, cast<long>(-4611686018427387904));
        local one: Rational = Rational.new(minimum, minimum);
        local zero: Rational = Rational.new(cast<long>(0), minimum);
        printf("%ld/%ld %ld/%ld\\n", one.num, one.den, zero.num, zero.den);
        return 0;
      }`,
      expectedStdout:
        "Rational.gcd result exceeds long\nRational.gcd result exceeds long\nRational.gcd result exceeds long\n4611686018427387904\n1/1 0/1\n",
    },
  ]);
}, 60000);
