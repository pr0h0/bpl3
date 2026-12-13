import { expect, test } from "bun:test";
import { Parser } from "../compiler/frontend/Parser";
import { lexWithGrammar } from "../compiler/frontend/GrammarLexer";
import { TypeChecker } from "../compiler/middleend/TypeChecker";

function messages(source: string) {
  const filename = "call-recovery.bpl";
  const checker = new TypeChecker({ collectAllErrors: true });
  checker.checkProgram(
    new Parser(source, filename, lexWithGrammar(source, filename)).parse(),
  );
  return checker.getErrors().map((error) => error.message);
}

// A call whose callee fails is abandoned before its arguments are
// checked; the variables they name must not also be reported as unused.
for (const [label, call, error] of [
  ["undefined receiver", "MISSING.call(value);", "Undefined symbol 'MISSING'"],
  [
    "undefined function",
    "missingFunction(value);",
    "Undefined symbol 'missingFunction'",
  ],
  [
    "nested argument",
    "missingFunction(1 + value * 2);",
    "Undefined symbol 'missingFunction'",
  ],
  ["receiver variable", "value.missing();", "Cannot access member"],
] as const) {
  test(`failed call does not report its arguments as unused: ${label}`, () => {
    const errors = messages(
      `frame run(value: int) {\n    ${call}\n}\n\nframe main() ret int {\n    run(1);\n    return 0;\n}\n`,
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(error);
  });
}

test("failed call still reports variables it does not mention", () => {
  const errors = messages(
    "frame run(value: int, other: int) {\n    missingFunction(value);\n}\n\nframe main() ret int {\n    run(1, 2);\n    return 0;\n}\n",
  );
  expect(errors).toEqual([
    "Undefined symbol 'missingFunction'",
    "Unused variable 'other'",
  ]);
});
