import { expect, test } from "bun:test";
import { resolve } from "path";
import { TextDocument } from "vscode-languageserver-textdocument";
import { ASTRenameHandler } from "../services/ASTRenameHandler";
import { ASTResolver } from "../services/ASTResolver";
import { SymbolIndex } from "../services/SymbolIndex";

const SPECS = [
  "spec Sized { frame size(this: *Self) ret int; }",
  "spec Rated: Sized { frame rate(this: *Self) ret int; }",
  "struct Item: Sized { n: int, frame size(this: *Item) ret int { return this.n; } }",
  "frame sizeOf(item: *Item) ret int { return item.size(); }",
  "frame other() ret int { return 1; }",
].join("\n");

function rename(source: string): string | null {
  const document = TextDocument.create(
    "file:///tmp/bpl-spec-method-rename.bpl",
    "bpl",
    1,
    source,
  );
  const index = new SymbolIndex(resolve(import.meta.dir, "../../.."));
  const handler = new ASTRenameHandler(new ASTResolver(index), index);
  const edit = handler.rename(
    {
      textDocument: { uri: document.uri },
      position: document.positionAt(source.indexOf("size(") + 1),
      newName: "updated",
    },
    document,
  );
  const edits = edit?.changes?.[document.uri];
  return edits ? TextDocument.applyEdits(document, edits) : null;
}

for (const exports of ["", "\nexport other;"]) {
  test(`a private spec's method is renamed with its implementations${exports && " beside other exports"}`, () => {
    expect(rename(SPECS + exports)).toBe(
      (SPECS + exports).replaceAll("size(", "updated("),
    );
  });
}

// Another module may implement or call the method, and only this file would
// be edited (BUG-892).
for (const exported of ["[Sized]", "[Rated]", "[Item]", "sizeOf"]) {
  test(`exporting ${exported} declines the rename of the spec's method`, () => {
    expect(rename(`${SPECS}\nexport ${exported};`)).toBeNull();
  });
}
