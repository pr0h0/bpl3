import { describe, expect, it } from "bun:test";
import { Formatter } from "../compiler/formatter/Formatter";
import { Parser } from "../compiler/frontend/Parser";
import { TypeChecker } from "../compiler/middleend/TypeChecker";

const DECLARATIONS = `
enum Either<A, B> { Left(A), Both { a: A, b: B } }
type Same<T> = Either<T, T>;
`;

function check(body: string): string[] {
  const program = new Parser(`${DECLARATIONS}${body}`, "variants.bpl").parse();
  const checker = new TypeChecker({ skipImportResolution: true });
  try {
    checker.checkProgram(program);
  } catch (error) {
    return [(error as Error).message];
  }
  return checker.getErrors().map((error) => error.message);
}

describe("type arguments on struct variants", () => {
  it("accepts them on an enum and on a generic alias", () => {
    expect(
      check(
        `frame f<A, B>(a: A, b: B) ret Either<B, A> { return Either<B, A>.Both { a: b, b: a }; }
         frame g() ret Either<int, int> { return Same<int>.Both { a: 1, b: 2 }; }`,
      ),
    ).toEqual([]);
  });

  it("checks their number, their names and the fields against them", () => {
    for (const [value, message] of [
      ["Either<int>.Both { a: 1, b: 2 }", "expects 2 type arguments"],
      ["Either<int, Nope>.Both { a: 1, b: 2 }", "Undefined type 'Nope'"],
      ['Either<int, int>.Both { a: 1, b: "x" }', "Type mismatch for field 'b'"],
      ["Either<int, long>.Both { a: 1, b: 2 }", ""],
    ] as const) {
      const errors = check(
        `frame f() ret Either<int, int> { return ${value}; }`,
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(message);
    }
  });

  it("are kept by the formatter", () => {
    const source =
      "global e: Either<int, long> = Either<int, long>.Both { a: 1, b: 2 };\n";
    const program = new Parser(source, "variants.bpl").parse();
    expect(new Formatter().format(program, source)).toBe(source);
  });
});
