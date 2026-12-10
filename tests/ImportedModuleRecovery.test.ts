import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { Parser } from "../compiler/frontend/Parser";
import { TypeChecker } from "../compiler/middleend/TypeChecker";

// Type checks main.bpl the way `bpl check` does: imports are loaded by the
// type checker itself rather than pre-resolved.
function checkWithModules(main: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "bpl-imported-recovery-"));
  try {
    for (const [name, contents] of Object.entries(files)) {
      writeFileSync(join(dir, name), contents);
    }
    const entry = join(dir, "main.bpl");
    writeFileSync(entry, main);
    const program = new Parser(readFileSync(entry, "utf-8"), entry).parse();
    const checker = new TypeChecker({ collectAllErrors: true });
    checker.checkProgram(program, entry, { isEntryPoint: true });
    return checker.getErrors().map((error) => error.message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const conflictingModule = `
struct Other {
    x: int,
}

struct Thing {
    name: int,

    frame name(this: *Thing) ret int {
        return this.name;
    }
}

export [Thing];
export [Other];
`;

describe("imported module error recovery", () => {
  it("keeps a module's other exports after one declaration fails", () => {
    const errors = checkWithModules(
      `
import [Thing], [Other] from "./m.bpl";

frame main() ret int {
    local t: Thing = Thing { name: 1 };
    local o: Other = Other { x: 2 };
    return t.name + o.x;
}
`,
      { "m.bpl": conflictingModule },
    );
    expect(errors).toEqual([
      "Method 'name' conflicts with field in struct 'Thing'",
    ]);
  });

  it("reports the error once when two modules import the failing module", () => {
    const errors = checkWithModules(
      `
import [Other] from "./m.bpl";
import useThing from "./uses.bpl";

frame main() ret int {
    local o: Other = Other { x: 2 };
    return o.x + useThing();
}
`,
      {
        "m.bpl": conflictingModule,
        "uses.bpl": `
import [Thing] from "./m.bpl";

frame useThing() ret int {
    local t: Thing = Thing { name: 1 };
    return t.name;
}

export useThing;
`,
      },
    );
    expect(errors).toEqual([
      "Method 'name' conflicts with field in struct 'Thing'",
    ]);
  });
});
