import { expect, it } from "bun:test";
import { expectCorrectnessSuite } from "./helpers/compilerCorrectness";
import { expectCheckDiagnostics, runSpecModules } from "./helpers/languageSpec";

// BUG-930: tuples, enums, lambdas and fixed arrays passed as `Any` produced
// invalid IR, and boxing an f32 numbered its registers out of order.
// BUG-931: `cast<T>(any)` and `any as T` had no lowering.
// spec: R-CONV-11, R-MATCH-2
it("boxes values of every kind in Any and reads them back", () => {
  expectCorrectnessSuite([
    {
      name: "Any match arms for every payload kind",
      validateLlvm: true,
      expectedStdout:
        "int 1\nlong 2\nshort 3\nu8 4\nbool 1\nchar c\ndouble 1.50\nf32 2.50\nstring s\nP 5 6\nother\nE 10\nE -1\nother\nother\nother\n",
      source: `
      extern printf(fmt: string, ...);
      import [Any] from "std/type.bpl";
      struct P {
          x: int,
          y: int,
      }
      enum E {
          A(int),
          B,
      }
      frame show(args: ...Any, count: int) {
          loop (local i: int = 0; i < count; i = i + 1) {
              match (args[i]) {
                  int(v) => printf("int %d\\n", v),
                  long(v) => printf("long %lld\\n", v),
                  short(v) => printf("short %d\\n", cast<int>(v)),
                  u8(v) => printf("u8 %d\\n", cast<int>(v)),
                  bool(v) => printf("bool %d\\n", cast<int>(v)),
                  char(v) => printf("char %c\\n", v),
                  double(v) => printf("double %.2f\\n", v),
                  f32(v) => printf("f32 %.2f\\n", cast<double>(v)),
                  string(v) => printf("string %s\\n", v),
                  P(v) => printf("P %d %d\\n", v.x, v.y),
                  E(v) => printf("E %d\\n", match (v) { E.A(n) => n, E.B => -1 }),
                  _ => printf("other\\n"),
              };
          }
      }
      frame main() ret int {
          local k: int = 9;
          local f: Lambda<int>(int) = |v: int| ret int { return v + k; };
          local xs: int[3] = [1, 2, 3];
          show(1, cast<long>(2), cast<short>(3), cast<u8>(4), true, 'c', 1.5,
              cast<f32>(2.5), "s", P { x: 5, y: 6 }, (7, cast<long>(8)), E.A(10),
              E.B, f, &k, xs);
          return 0;
      }
    `,
    },
    {
      name: "Any is and as for composite and scalar types",
      validateLlvm: true,
      expectedStdout:
        "1000000\ntuple 7 8\n0100000\nlambda 10\n0010000\n0001000\n0000100\nbox 4\n0000010\n0000001\n3 1.50 s 9 -5 2.50 1 3\n",
      source: `
      extern printf(fmt: string, ...);
      import [Any] from "std/type.bpl";
      struct Box<T> {
          v: T,
      }
      frame kinds(args: ...Any, count: int) {
          loop (local i: int = 0; i < count; i = i + 1) {
              local a: Any = args[i];
              printf("%d%d%d%d%d%d%d\\n", cast<int>(a is (int, long)),
                  cast<int>(a is Lambda<int>(int)), cast<int>(a is int[3]),
                  cast<int>(a is *int), cast<int>(a is Box<int>),
                  cast<int>(a is Box<long>), cast<int>(a is int));
              if (a is Box<int>) {
                  local b: Box<int> = a as Box<int>;
                  printf("box %d\\n", b.v);
              }
              if (a is (int, long)) {
                  local t: (int, long) = a as (int, long);
                  printf("tuple %d %lld\\n", t.0, t.1);
              }
              if (a is Lambda<int>(int)) {
                  local f: Lambda<int>(int) = cast<Lambda<int>(int)>(a);
                  printf("lambda %d\\n", f(1));
              }
          }
      }
      frame scalars(args: ...Any, count: int) {
          printf("%d %.2f %s %d %lld %.2f %d %d\\n", args[0] as int,
              args[1] as double, args[2] as string, *(args[3] as *int),
              args[4] as long, cast<double>(args[5] as f32),
              cast<int>(args[6] as bool), count - 4);
      }
      frame main() ret int {
          local k: int = 9;
          local f: Lambda<int>(int) = |v: int| ret int { return v + k; };
          local xs: int[3] = [1, 2, 3];
          kinds((7, cast<long>(8)), f, xs, &k, Box<int> { v: 4 },
              Box<long> { v: cast<long>(5) }, 6);
          scalars(3, 1.5, "s", &k, cast<long>(-5), cast<f32>(2.5), true);
          return 0;
      }
    `,
    },
  ]);
}, 120000);

// BUG-932: a `Type(v)` arm naming an imported type through an alias reached
// code generation under the alias, and `module.Type(v)` was not found.
it("matches Any arms that name imported types by alias and module", () => {
  for (const level of [0, 3] as const) {
    const result = runSpecModules(
      {
        "types.bpl": `
        struct Pt {
            x: int,
            y: int,
        }
        enum Ch {
            On(int),
            Off,
        }
        export [Pt];
        export [Ch];`,
        "main.bpl": `
        extern printf(fmt: string, ...);
        import [Any] from "std/type.bpl";
        import Pt as OtherPt from "./types.bpl";
        import * as types from "./types.bpl";
        frame show(args: ...Any, count: int) {
            loop (local i: int = 0; i < count; i = i + 1) {
                match (args[i]) {
                    OtherPt(v) => printf("alias %d\\n", v.x),
                    types.Ch(v) => printf("ns %d\\n", match (v) {
                        types.Ch.On(n) => n,
                        types.Ch.Off => -1,
                    }),
                    _ => printf("other\\n"),
                };
                printf("%d %d\\n", cast<int>(args[i] is types.Pt),
                    cast<int>(args[i] is types.Ch));
            }
        }
        frame main() ret int {
            show(OtherPt { x: 1, y: 2 }, types.Ch.On(5), 3);
            return 0;
        }`,
      },
      "main.bpl",
      level,
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("alias 1\n1 0\nns 5\n0 1\nother\n0 0\n");
    expect(result.exitCode).toBe(0);
  }
}, 120000);

// BUG-933: an arm for a type an earlier unguarded arm already matched under
// another name (`int` and `i32`) was accepted and could never run.
it("rejects an Any arm whose type an earlier arm already matches", () => {
  const source = (first: string, second: string) => `
  extern printf(fmt: string, ...);
  import [Any] from "std/type.bpl";
  frame main() ret int {
      local a: Any = cast<Any>(3);
      match (a) {
          ${first}(v) => printf("a %d\\n", cast<int>(v)),
          ${second}(w) => printf("b %d\\n", cast<int>(w)),
          _ => printf("c\\n"),
      };
      return 0;
  }`;
  expectCheckDiagnostics(
    [
      ["int", "i32"],
      ["double", "f64"],
      ["float", "double"],
      ["u8", "uchar"],
      ["char", "i8"],
      ["long", "i64"],
    ].map(([first, second]) => ({
      name: `${first}-then-${second}`,
      source: source(first!, second!),
      code: "BPL_MATCH_EXHAUSTIVENESS_MISMATCH",
      message: "Unreachable match arm",
    })),
  );
  expectCorrectnessSuite([
    {
      name: "Any arms of different types",
      validateLlvm: true,
      expectedStdout: "a 3\nc\n",
      source: `
      extern printf(fmt: string, ...);
      import [Any] from "std/type.bpl";
      frame show(a: Any) {
          match (a) {
              int(v) => printf("a %d\\n", v),
              long(w) => printf("b %lld\\n", w),
              u8(x) => printf("c %d\\n", cast<int>(x)),
              i8(y) => printf("d %d\\n", cast<int>(y)),
              _ => printf("c\\n"),
          };
      }
      frame main() ret int {
          show(cast<Any>(3));
          show(cast<Any>(true));
          return 0;
      }
    `,
    },
  ]);
}, 120000);
