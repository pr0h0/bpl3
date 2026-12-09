import { expect, test } from "bun:test";
import { CodeGenerator } from "../compiler/backend/CodeGenerator";
import { lexWithGrammar } from "../compiler/frontend/GrammarLexer";
import { Parser } from "../compiler/frontend/Parser";
import { TypeChecker } from "../compiler/middleend/TypeChecker";
import { expectCorrectnessSuite } from "./helpers/compilerCorrectness";
test("LLVM string literals preserve astral Unicode and mixed UTF-8", () => {
  expectCorrectnessSuite([
    {
      name: "astral-string-literals",
      validateLlvm: true,
      source: `import printf from "std/c.bpl"; frame main() ret int { printf("%s\\n", "A😀é界𝄞\\\"\\\\Z"); return 0; }`,
      expectedStdout: 'A😀é界𝄞"\\Z\n',
    },
  ]);
}, 60000);

// Opaque pointers accept a reference whose array type differs from the
// constant, so validateLlvm cannot see it: every use of a string constant
// must name the constant's UTF-8 byte length, not the UTF-16 length.
test("string constant references use the constant's UTF-8 length", () => {
  const source = `extern puts(text: string) ret int;
frame main() ret int {
    puts("Zoë 😀 界");
    local s: string = "é";
    puts(s);
    return 0;
}`;
  const tokens = lexWithGrammar(source, "astral_lengths.bpl");
  const program = new Parser(source, "astral_lengths.bpl", tokens).parse();
  new TypeChecker().checkProgram(program);
  const ir = new CodeGenerator().generate(program);
  const declared = new Map<string, number>();
  for (const match of ir.matchAll(
    /^(@\.str\.\d+) = private unnamed_addr constant \[(\d+) x i8\]/gm,
  )) {
    declared.set(match[1]!, Number(match[2]));
  }
  let references = 0;
  for (const match of ir.matchAll(
    /getelementptr inbounds \(\[(\d+) x i8\], \[\d+ x i8\]\* (@\.str\.\d+),/g,
  )) {
    references += 1;
    expect(Number(match[1])).toBe(declared.get(match[2]!)!);
  }
  expect(references).toBeGreaterThanOrEqual(2);
});
