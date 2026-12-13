import { expect, test } from "bun:test";
import { lexWithGrammar } from "../compiler/frontend/GrammarLexer";
import { Parser } from "../compiler/frontend/Parser";
import { expectCorrectnessSuite } from "./helpers/compilerCorrectness";

const invalid = [
  String.raw`'\nABC'`,
  String.raw`'\tAB'`,
  String.raw`'\0z'`,
  String.raw`'\qtail'`,
  String.raw`'\\x'`,
  String.raw`'\x4'`,
  String.raw`'\x411'`,
  String.raw`'\xZZ'`,
  String.raw`'\u00e9'`,
  String.raw`'\u20ac'`,
  "'ab'",
];
for (const raw of invalid) {
  // spec: R-LEX-9
  test(`character literal rejects discarded suffix: ${raw}`, () => {
    expect(() =>
      new Parser(
        `frame main(){local value:char=${raw};}`,
        "char-bounds.bpl",
      ).parse(),
    ).toThrow("Character literal must contain exactly one character");
  });
}

const valid = [
  ["'a'", "a"],
  [String.raw`'\n'`, "\n"],
  [String.raw`'\t'`, "\t"],
  [String.raw`'\r'`, "\r"],
  [String.raw`'\0'`, "\0"],
  [String.raw`'\\'`, "\\"],
  [String.raw`'\''`, "'"],
  [String.raw`'\"'`, '"'],
  [String.raw`'\x41'`, "A"],
  [String.raw`'\xF0'`, "\u00f0"],
  [String.raw`'\u0041'`, "A"],
] as const;
for (const [raw, value] of valid) {
  // spec: R-LEX-9
  test(`single character decoding is unchanged: ${raw}`, () => {
    const program = new Parser(
      `frame main(){local value:char=${raw};}`,
      "char-bounds.bpl",
    ).parse();
    const fn = program.statements[0];
    if (fn?.kind !== "FunctionDecl") throw new Error("Expected function");
    const variable = fn.body.statements[0];
    if (variable?.kind !== "VariableDecl") throw new Error("Expected binding");
    expect(variable.initializer).toMatchObject({ kind: "Literal", value });
  });
}

const unknownEscapes = ["b", "f", "a", "v", "e", "q"];
for (const letter of unknownEscapes) {
  // spec: R-LEX-8, R-LEX-9
  test(`character literal rejects the unknown escape \\${letter}`, () => {
    expect(() =>
      new Parser(
        `frame main(){local value:char='\\${letter}';}`,
        "char-bounds.bpl",
      ).parse(),
    ).toThrow(`Unknown escape sequence \\${letter} in character literal`);
  });
}

// spec: R-LEX-9
test("valid escaped character literals retain native values at O0 and O3", () => {
  expectCorrectnessSuite([
    {
      name: "character-escape-bounds",
      source: String.raw`import [printf] from "std/c.bpl";
frame main() ret int {
    printf("%d %d %d %d %d\n", cast<int>('\n'), cast<int>('\t'), cast<int>('\0'), cast<int>('\\'), cast<int>('\''));
    return 0;
}`,
      expectedStdout: "10 9 0 92 39\n",
    },
  ]);
}, 30000);

// The token grammar (formatter, editor) accepts every literal the parser
// does; it used to stop after one character following a backslash.
for (const [raw, code] of [
  [String.raw`'\x41'`, 65],
  [String.raw`'\x08'`, 8],
  [String.raw`'\u0041'`, 65],
  [String.raw`'\\'`, 92],
  [String.raw`'\''`, 39],
] as const) {
  // spec: R-LEX-9
  test(`token grammar reads the character literal ${raw}`, () => {
    const tokens = lexWithGrammar(`x = ${raw};`, "char-tokens.bpl");
    expect(tokens[2]).toMatchObject({
      type: "CharLiteral",
      lexeme: raw,
      literal: code,
    });
  });
}
