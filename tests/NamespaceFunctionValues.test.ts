import { expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

const handlers = `import printf from "std/c.bpl";
export up;
export down;
frame up(x: int) { printf("up %d\\n", x); }
frame down(x: int) { printf("down %d\\n", x); }
`;

const main = `import * as m from "./handlers.bpl";
frame call(f: Func<void>(int), x: int) { f(x); }
frame callLambda(f: Lambda<void>(int), x: int) { f(x); }
frame main() ret int {
    m.up(1);
    call(m.up, 2);
    callLambda(m.down, 3);
    local down: Func<void>(int) = m.down;
    down(4);
    local up: int = 5;
    call(m.up, up);
    return 0;
}
`;

// BUG-838: a namespaced function used as a value loaded an undefined global.
// spec: R-MOD-5
test("namespaced functions can be passed and stored as values", () => {
  const directory = mkdtempSync(join(tmpdir(), "bpl-namespace-functions-"));
  try {
    writeFileSync(join(directory, "handlers.bpl"), handlers);
    writeFileSync(join(directory, "main.bpl"), main);
    const build = spawnSync(
      process.execPath,
      [resolve("index.ts"), join(directory, "main.bpl")],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(build.status, build.stdout + build.stderr).toBe(0);
    const run = spawnSync(join(directory, "main"), [], { encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("up 1\nup 2\ndown 3\ndown 4\nup 5\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
