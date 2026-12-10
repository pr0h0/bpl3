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

  const brokenModule = `
struct Thing {
    x: int,
}

frame broken(from: int) ret int {
    return from;
}

export [Thing];
export broken;
`;

  const reservedWordError =
    "'from' is a reserved word and cannot be used as a name";

  it("does not repeat a module's parse error in its importer", () => {
    const errors = checkWithModules(
      `
import [Thing] from "./m.bpl";

frame main() ret int {
    local t: Thing = Thing { x: 1 };
    return t.x;
}
`,
      { "m.bpl": brokenModule },
    );
    expect(errors).toEqual([reservedWordError]);
  });

  it("does not report re-exports of a failed import", () => {
    const errors = checkWithModules(
      `
import [Thing] from "./lib.bpl";

frame main() ret int {
    local t: Thing = Thing { x: 1 };
    return t.x;
}
`,
      {
        "m.bpl": brokenModule,
        "lib.bpl": `
import [Thing], broken from "./m.bpl";

export [Thing];
export broken;
`,
      },
    );
    expect(errors).toEqual([reservedWordError]);
  });

  it("still reports an export the module never declares", () => {
    const errors = checkWithModules(
      `
import [Missing] from "./m.bpl";

frame main() ret int {
    return 0;
}
`,
      { "m.bpl": "struct Thing {\n    x: int,\n}\n\nexport [Thing];\n" },
    );
    expect(errors).toEqual(["Module './m.bpl' does not export 'Missing'"]);
  });

  it("reports an exported but undefined symbol once, in its module", () => {
    const errors = checkWithModules(
      `
import [Ghost] from "./m.bpl";

frame main() ret int {
    local g: Ghost = Ghost { x: 1 };
    return g.x;
}
`,
      { "m.bpl": "export [Ghost];\n" },
    );
    expect(errors).toEqual(["Cannot export undefined symbol 'Ghost'"]);
  });
});

describe("failed local declarations", () => {
  it("keep their name declared after an undefined type", () => {
    const errors = checkWithModules(
      `
frame main() ret int {
    local t: Nope = Nope { x: 1 };
    return t.x;
}
`,
      {},
    );
    expect(errors).toEqual(["Undefined type 'Nope'"]);
  });

  it("are not also reported as unused", () => {
    const errors = checkWithModules(
      `
frame main() ret int {
    local t: Nope = Nope { x: 1 };
    return 0;
}
`,
      {},
    );
    expect(errors).toEqual(["Undefined type 'Nope'"]);
  });
});
