import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { formatDiagnosticTypePair } from "../compiler/middleend/DiagnosticTypeFormatter";

// BUG-952: different types that spell the same name their declarations.
function check(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "bpl-type-pair-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(dir, name), text);
    }
    const result = Bun.spawnSync(
      [process.execPath, resolve("index.ts"), "check", join(dir, "main.bpl")],
      { env: { ...process.env, NO_COLOR: "1" } },
    );
    return { status: result.exitCode, stderr: result.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("BUG-952: same-named types in diagnostics", () => {
  test("name where each of two same-named structs is declared", () => {
    const result = check({
      "a.bpl": "struct Box { v: int, }\nexport [Box];\n",
      "main.bpl": `import * as a from "./a.bpl";
struct Box { v: int, }
frame make() ret a.Box {
    local mine: Box = Box { v: 1 };
    return mine;
}
frame main() ret int {
    local mine: Box = Box { v: 2 };
    local theirs: a.Box = mine;
    return theirs.v + make().v;
}
`,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Return type mismatch: expected Box (declared at a.bpl:1:1), got Box (declared at main.bpl:2:1)",
    );
    expect(result.stderr).toContain(
      "cannot assign Box (declared at main.bpl:2:1) to Box (declared at a.bpl:1:1)",
    );
  });

  test("leave distinct spellings and identical types alone", () => {
    const int = {
      kind: "BasicType" as const,
      name: "int",
      genericArgs: [],
      pointerDepth: 0,
      arrayDimensions: [],
      location: {
        file: "x.bpl",
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 4,
      },
    };
    expect(formatDiagnosticTypePair(int, { ...int, name: "long" })).toEqual([
      "int",
      "long",
    ]);
    expect(formatDiagnosticTypePair(int, { ...int })).toEqual(["int", "int"]);
  });
});
