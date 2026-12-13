import { it } from "bun:test";
import { expectCorrectnessSuite } from "./helpers/compilerCorrectness";

// BUG-929: `pair.0(x)` was compiled as a call to a method named `0` and
// failed with "Member access on non-struct type".
// spec: R-LAMBDA-5
it("calls the lambdas and functions that tuple elements hold", () => {
  expectCorrectnessSuite([
    {
      name: "tuple element calls",
      validateLlvm: true,
      expectedStdout: "7 10\n11\n6\n5\n",
      source: `
      extern printf(fmt: string, ...);
      frame twice(v: int) ret int {
          return v * 2;
      }
      frame make(by: int) ret (Lambda<int>(int), Func<int>(int)) {
          return (|v: int| ret int { return v + by; }, twice);
      }
      frame first<T>(pair: (Lambda<T>(T), T)) ret T {
          return pair.0(pair.1);
      }
      frame main() ret int {
          local p: (Lambda<int>(int), Func<int>(int)) = make(3);
          printf("%d %d\\n", p.0(4), p.1(5));
          printf("%d\\n", make(10).0(1));
          printf("%d\\n", first<int>((|v: int| ret int { return v - 1; }, 7)));
          local nested: ((Lambda<int>(int), int), int) = ((p.0, 1), 2);
          printf("%d\\n", nested.0.0(nested.1));
          return 0;
      }
    `,
    },
  ]);
}, 60000);
