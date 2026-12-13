import { expect, test } from "bun:test";
import { Parser } from "../compiler/frontend/Parser";
import { lexWithGrammar } from "../compiler/frontend/GrammarLexer";
import { TypeChecker } from "../compiler/middleend/TypeChecker";

// BUG-857: an alias is interchangeable with its type (R-DECL-4), so a
// struct alias reaches static frames and an enum alias its variants.
function errors(source: string) {
  const file = "type-alias-static-members.bpl";
  const checker = new TypeChecker({ collectAllErrors: true });
  checker.checkProgram(
    new Parser(source, file, lexWithGrammar(source, file)).parse(),
  );
  return checker.getErrors().map((error) => error.message);
}

const declarations = `
struct Counter {
    count: int,
    frame new(start: int) ret Counter {
        return Counter { count: start };
    }
}
enum Shade { Light, Dark(int) }
type Old = Counter;
type Older = Old;
type Legacy = Shade;
`;

test("a struct alias reaches the struct's static frames", () => {
  expect(
    errors(
      `${declarations}frame main() ret int {
    local first: Old = Old.new(1);
    local second: Older = Older.new(2);
    return first.count + second.count;
}`,
    ),
  ).toEqual([]);
});

test("an enum alias reaches the enum's variants", () => {
  expect(
    errors(
      `${declarations}frame main() ret int {
    local shade: Legacy = Legacy.Dark(3);
    return match (shade) {
        Legacy.Light => 0,
        Legacy.Dark(level) => level,
    };
}`,
    ),
  ).toEqual([]);
});

test("an alias still rejects members its type lacks", () => {
  expect(
    errors(`${declarations}frame main() { Old.missing(); }`).some((message) =>
      message.includes("missing"),
    ),
  ).toBe(true);
});
