import { describe, expect, test } from "bun:test";
import { runBplOraclePipeline } from "../fuzz/compilerFuzz";
import { composeFuzzModules } from "../fuzz/moduleProgramGenerator";
import { lexWithGrammar } from "../compiler/frontend/GrammarLexer";
import { Parser } from "../compiler/frontend/Parser";
import { TypeChecker } from "../compiler/middleend/TypeChecker";

const HEADER = `extern printf(fmt: string, ...);
enum E<A, V> {
    T(A), S { x: A, y: int }, U,
    frame n(this: *E<A, V>) ret int {
        return match (*this) { E.T(_) => 1, E.S { x: _, y: y } => 10 + y, E.U => 100 };
    }
}
enum Outer<A, V> { In(E<A, V>), No }
struct Keep<A, V> {
    e: E<A, V>,
    frame put(this: *Keep<A, V>, e: E<A, V>) { this.e = e; }
}
frame plain(e: E<long, int>) ret int { return e.n(); }
frame count<A, V>(e: E<A, V>) ret int { return e.n(); }
frame inner<A, V>(w: Outer<A, V>) ret int {
    return match (w) { Outer.In(e) => e.n(), Outer.No => 0 };
}
`;

/** Each snippet yields 10 times E.T plus E.S plus E.U through one context. */
const CONTEXTS: Record<string, string> = {
  declaration: "local e: E<A, V> = @; total = total + e.n();",
  assignment: "local e: E<A, V> = E<A, V>.U; e = @; total = total + e.n();",
  "generic argument": "total = total + count<A, V>(@);",
  "struct field":
    "local k: Keep<A, V> = Keep<A, V> { e: @ }; total = total + k.e.n();",
  "method argument":
    "local k: Keep<A, V> = Keep<A, V> { e: E<A, V>.U }; k.put(@); total = total + k.e.n();",
  payload: "total = total + inner<A, V>(Outer.In(@));",
  conditional:
    "local e: E<A, V> = total == total ? @ : E.U; total = total + e.n();",
  "match arm":
    "local e: E<A, V> = match (1) { 1 => @, _ => E.U }; total = total + e.n();",
  "match block":
    "local e: E<A, V> = match (1) { 1 => { return @; }, _ => { return E.U; } }; total = total + e.n();",
  "array element": "local e: E<A, V>[2] = [E.U, @]; total = total + e[1].n();",
  "tuple element":
    "local pair: (E<A, V>, int) = (@, 1); local (e: E<A, V>, one: int) = pair; total = total + e.n() * one;",
  "sibling branch": "total = total + (total == total ? @ : E<A, V>.U).n();",
  "sibling match block":
    "total = total + (match (1) { 1 => { return @; }, _ => { return E<A, V>.U; } }).n();",
};
const VARIANTS = ["E.T(a)", "E.S { x: a, y: 5 }", "E.U"];

function errors(source: string): string[] {
  const checker = new TypeChecker({ collectAllErrors: true });
  checker.checkProgram(
    new Parser(source, "enum.bpl", lexWithGrammar(source, "enum.bpl")).parse(),
  );
  return checker.getErrors().map((error) => error.message);
}

function run(source: string): string {
  const outcome = runBplOraclePipeline(source, "enum.bpl");
  return outcome.ok ? "" : String(outcome.message);
}

describe("enum variants without type arguments", () => {
  test("take them from every context the specification lists", () => {
    const names = Object.keys(CONTEXTS);
    const frames = names.map(
      (name, index) => `frame c${index}<A, V>(a: A) ret int {
    local total: int = 0;
    ${VARIANTS.map((variant) => `if (true) { ${CONTEXTS[name]!.replaceAll("@", variant)} }`).join("\n    ")}
    return total;
}
`,
    );
    const calls = names.map(
      (_, index) => `printf("%d\\n", c${index}<long, string>(3));`,
    );
    expect(
      run(`${HEADER}${frames.join("")}
frame made<A, V>(kind: int, a: A) ret E<A, V> {
    if (kind == 0) { return E.T(a); }
    if (kind == 1) { return E.S { x: a, y: 5 }; }
    return E.U;
}
frame main() ret int {
    ${calls.join("\n    ")}
    local a: long = 3;
    printf("%d %d %d\\n", plain(E.T(5)), plain(E.S { x: 5, y: 5 }), plain(E.U));
    printf("%d %d %d\\n", made<int, int>(0, 1).n(), made<int, int>(1, 1).n(), made<int, int>(2, 1).n());
    local e: E<long, int> = E.T(a);
    printf("%d %d %d\\n", cast<int>(e == E.T(3)), cast<int>(E.U == e), cast<int>(E.S { x: 3, y: 1 } != e));
    return 0;
}
${names.map(() => "# fuzz-expect: 116\n").join("")}# fuzz-expect: 1 15 100
# fuzz-expect: 1 15 100
# fuzz-expect: 1 0 1
`),
    ).toBe("");
  }, 120_000);

  test("are an error when nothing determines them", () => {
    for (const value of VARIANTS) {
      const found = errors(
        `${HEADER}frame main(a: int) ret int { return ${value}.n() + a; }`,
      );
      expect(found).toEqual([
        "Cannot determine the type arguments of this enum value",
      ]);
    }
    // The payload alone suffices when it mentions every parameter.
    expect(
      errors(
        "enum O<T> { Some(T), None }\nframe main() ret int { return match (O.Some(1)) { O.Some(x) => x, O.None => 0 }; }",
      ),
    ).toEqual([]);
  });
});

test("an enum declared after its uses matches, compares and throws", () => {
  expect(
    run(`extern printf(fmt: string, ...);
frame value(e: Late) ret int { return match (e) { Late.A(x, y) => cast<int>(x + y), Late.B => -1 }; }
frame same(a: Late, b: Late) ret int { return cast<int>(a == b); }
frame main() ret int {
    printf("%d %d\\n", value(Late.A(1, 2)), value(Late.B));
    printf("%d %d\\n", same(Late.A(1, 2), Late.A(1, 2)), same(Late.A(1, 2), Late.A(1, 3)));
    try { throw Late.A(4, 5); } catch (e: Late) { printf("%d\\n", value(e)); }
    return 0;
}
enum Late { A(long, long), B }
# fuzz-expect: 3 -1
# fuzz-expect: 1 0
# fuzz-expect: 9
`),
  ).toBe("");
}, 60_000);

test("a thrown value is caught by exactly its own type", () => {
  expect(
    run(`extern printf(fmt: string, ...);
struct Box<T> { v: T }
type Alias<T> = Box<T>;
type Id = int;
enum O<T> { Some(T), None }
global CELL: int = 5;
frame add(x: int) ret int { return x + 1; }
frame fail(k: int) {
    switch (k) {
        case 0: throw cast<Id>(1);
        case 1: throw cast<uint>(2);
        case 2: throw cast<uchar>(3);
        case 3: throw cast<f64>(1.5);
        case 4: throw cast<f32>(2.5);
        case 5: throw O<int>.Some(4);
        case 6: throw O<string>.Some("s");
        case 7: throw Alias<int> { v: 6 };
        case 8: throw add;
        case 9: throw |x: int| ret int { return x * k; };
        case 10: throw &CELL;
        default: throw Box<O<int>> { v: O<int>.None };
    }
}
frame main() ret int {
    loop (local k: int = 0; k < 12; k = k + 1) {
        try { fail(k); }
        catch (e: int) { printf("int %d\\n", e); }
        catch (e: char) { printf("char %d\\n", cast<int>(e)); }
        catch (e: uint) { printf("uint %d\\n", cast<int>(e)); }
        catch (e: uchar) { printf("uchar %d\\n", cast<int>(e)); }
        catch (e: double) { printf("double %.1f\\n", e); }
        catch (e: f32) { printf("f32 %.1f\\n", cast<double>(e)); }
        catch (e: O<string>) { printf("string %d\\n", cast<int>(e == O<string>.None)); }
        catch (e: O<int>) { printf("some %d\\n", match (e) { O.Some(x) => x, O.None => 0 }); }
        catch (e: Box<int>) { printf("box %d\\n", e.v); }
        catch (e: Func<int>(int)) { printf("func %d\\n", e(1)); }
        catch (e: Lambda<int>(int)) { printf("lambda %d\\n", e(1)); }
        catch (_e: *uint) { printf("wrong\\n"); }
        catch (e: *int) { printf("pointer %d\\n", *e); }
        catch { printf("other\\n"); }
    }
    return 0;
}
# fuzz-expect: int 1
# fuzz-expect: uint 2
# fuzz-expect: uchar 3
# fuzz-expect: double 1.5
# fuzz-expect: f32 2.5
# fuzz-expect: some 4
# fuzz-expect: string 0
# fuzz-expect: box 6
# fuzz-expect: func 2
# fuzz-expect: lambda 9
# fuzz-expect: pointer 5
# fuzz-expect: other
`),
  ).toBe("");
}, 60_000);

test("a generic alias names its struct or enum in expressions", () => {
  const library = `struct Box<T> { v: T, frame make(v: T) ret Box<T> { return Box<T> { v: v }; } }
enum O<T> { Some(T), S { x: T }, None }
type Pair<T> = Box<T>;
type Maybe<T> = O<T>;
frame use(o: O<int>) ret int { return match (o) { O.Some(x) => x, O.S { x: x } => x * 2, O.None => 0 }; }
`;
  const uses = (prefix: string) => `
    total = total + ${prefix}Pair<int> { v: 1 }.v + ${prefix}Pair<int>.make(2).v;
    total = total + use(${prefix}Maybe<int>.Some(3)) + use(${prefix}Maybe<int>.S { x: 4 });
    total = total + use(${prefix}Maybe.Some(5)) + use(${prefix}Maybe.S { x: 6 }) + use(${prefix}Maybe.None);`;
  expect(
    run(
      composeFuzzModules(
        [
          [
            "main.bpl",
            `extern printf(fmt: string, ...);
import [Pair], [Maybe], use from "./lib.bpl";
import * as lib from "./lib.bpl";
frame main() ret int {
    local total: int = 0;${uses("")}${uses("lib.")}
    printf("%d\\n", total);
    return 0;
}
`,
          ],
          [
            "lib.bpl",
            `${library}export [Pair];\nexport [Maybe];\nexport use;\n`,
          ],
        ],
        "# fuzz-expect: 62",
      ),
    ),
  ).toBe("");
  for (const use of ["Pair<int, int> { v: 1 }.v", "Pair<int, int>.make(1).v"])
    expect(errors(`${library}frame main() ret int { return ${use}; }`)).toEqual(
      ["Type alias 'Pair' expects 1 type arguments, but got 2"],
    );
}, 60_000);
