import { expect, test } from "bun:test";
import { resolve } from "path";
import { TextDocument } from "vscode-languageserver-textdocument";
import { ASTRenameHandler } from "../services/ASTRenameHandler";
import { ASTResolver } from "../services/ASTResolver";
import { SymbolIndex } from "../services/SymbolIndex";

/** Renames the symbol at `<>` in `marked` to `updated`. */
function rename(marked: string): string | undefined {
  const offset = marked.indexOf("<>");
  const source = marked.replace("<>", "");
  const document = TextDocument.create(
    "file:///tmp/bpl-lambda-rename.bpl",
    "bpl",
    1,
    source,
  );
  const index = new SymbolIndex(resolve(import.meta.dir, "../../.."));
  const handler = new ASTRenameHandler(new ASTResolver(index), index);
  const position = document.positionAt(offset);
  const params = { textDocument: { uri: document.uri }, position };
  expect(handler.prepareRename(params, document)).not.toBeNull();
  const edits = handler.rename({ ...params, newName: "updated" }, document)
    ?.changes?.[document.uri];
  return edits && TextDocument.applyEdits(document, edits);
}

const program = (
  outer: string,
  parameter: string,
  inner: string,
  local: string,
  last: string,
) => `frame run(seed: int) ret int {
    local ${outer}: int = seed;
    local f: Lambda<int>(int) = |${parameter}: int| ret int {
        if (${inner} > 1) {
            local ${local}: int = 2;
            return ${local};
        }
        return ${inner};
    };
    return f(${last});
}
`;

test("a lambda parameter is renamed apart from an outer local", () => {
  const renamed = program("x", "updated", "updated", "x", "x");
  for (const marked of [
    program("x", "<>x", "x", "x", "x"),
    program("x", "x", "x", "x", "x").replace(
      "return x;\n    }",
      "return <>x;\n    }",
    ),
  ])
    expect(rename(marked)).toBe(renamed);
});

test("renaming an outer local leaves a lambda parameter alone", () => {
  const renamed = program("updated", "x", "x", "x", "updated");
  expect(rename(program("<>x", "x", "x", "x", "x"))).toBe(renamed);
  expect(rename(program("x", "x", "x", "x", "<>x"))).toBe(renamed);
});

test("renaming a function parameter leaves a lambda parameter alone", () => {
  const source = (outer: string, inner: string) =>
    `frame run(${outer}: int) ret int { local f: Lambda<int>(int) = |${inner}| ret int { return x; }; return f(${outer}); }`;
  expect(rename(source("x", "x: int").replace("run(x", "run(<>x"))).toBe(
    source("updated", "x: int"),
  );
});

test("a captured variable is renamed inside the lambda", () => {
  const source = (name: string) =>
    `frame run() ret int { local ${name}: int = 1; local f: Lambda<int>(int) = |y: int| ret int { return ${name} + y; }; return f(${name}); }`;
  expect(rename(source("x").replace("local x", "local <>x"))).toBe(
    source("updated"),
  );
});
