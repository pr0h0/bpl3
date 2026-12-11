import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const HEADER = `extern printf(fmt: string, ...);
struct R {
    id: int,
    @[auto_destroy]
    frame destroy(this: *R) { printf("d%d ", this.id); this.id = 0 - this.id; }
}
`;

function run(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "bpl-unwind-"));
  try {
    const entry = join(dir, "main.bpl");
    writeFileSync(entry, HEADER + source);
    return [0, 3].map((level) => {
      const { status, stdout, stderr } = spawnSync(
        "bun",
        [resolve("index.ts"), "run", entry, "-O", `${level}`],
        { encoding: "utf8", timeout: 60_000 },
      );
      return { status, stdout, stderr };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The program prints `stdout` at both optimization levels and succeeds. */
function expectOutput(source: string, stdout: string) {
  for (const result of run(source))
    expect(result).toEqual({ status: 0, stdout, stderr: "" });
}

// spec: R-EXC-3, R-EXC-4, R-DEFER-5
describe("unwinding", () => {
  // BUG-905: the pending exception lived in globals that a nested throw
  // overwrote, so the handler saw the nested exception instead.
  test("keeps the exception while cleanup throws and catches its own", () => {
    expectOutput(
      `struct Noisy {
    id: int,
    @[auto_destroy]
    frame destroy(this: *Noisy) {
        try { throw this.id; } catch (e: int) { printf("n%d ", e); }
    }
}
struct Info { code: int, text: string }
frame fromDefer() {
    defer { try { throw "nested"; } catch (s: string) { printf("%s ", s); } }
    throw 1;
}
frame fromDestructor() { local _n: Noisy = Noisy { id: 7 }; throw Info { code: 2, text: "two" }; }
frame passing() { local _n: Noisy = Noisy { id: 8 }; fromDestructor(); }
frame rethrown() {
    defer { try { throw 5; } catch (e: int) { printf("i%d ", e); } }
    try { throw 2.5; } catch (_e: string) { printf("wrong "); }
}
frame main() ret int {
    loop (local k: int = 0; k < 3; k = k + 1) {
        try {
            if (k == 0) { fromDefer(); } else if (k == 1) { passing(); } else { rethrown(); }
        }
        catch (e: int) { printf("int %d\\n", e); }
        catch (e: Info) { printf("info %d %s\\n", e.code, e.text); }
        catch (e: double) { printf("double %.1f\\n", e); }
        catch { printf("wrong\\n"); }
    }
    return 0;
}`,
      "nested int 1\nn7 n8 info 2 two\ni5 double 2.5\n",
    );
  }, 60_000);

  // Destructors of the throwing frame ran before its `defer` blocks, which
  // then read destroyed locals (R-DEFER-5).
  test("runs defer blocks and destructors in one last-in, first-out order", () => {
    expectOutput(
      `frame leaf(direct: bool) {
    local a: R = R { id: 1 };
    defer { printf("f%d ", a.id); }
    {
        local b: R = R { id: 2 };
        defer { printf("g%d ", b.id); }
        local _c: R = R { id: 3 };
        if (direct) { throw 0; }
        leaf(true);
    }
}
frame moved() { local a: R = R { id: 4 }; defer { printf("m%d ", a.id); } local _b: R = R { id: 5 }; throw a; }
frame main() ret int {
    try { leaf(true); } catch (_e: int) { printf("|\\n"); }
    try { leaf(false); } catch (_e: int) { printf("|\\n"); }
    try { moved(); } catch (e: R) { printf("caught %d ", e.id); }
    printf("|\\n");
    try { local _x: R = R { id: 6 }; defer { printf("x "); } throw 0; } catch (_e: int) { printf("|\\n"); }
    return 0;
}`,
      "d3 g2 d2 f1 d1 |\nd3 g2 d2 f1 d1 d3 g2 d2 f1 d1 |\nd5 m4 caught 4 d4 |\nx d6 |\n",
    );
  }, 60_000);

  test("runs every frame's cleanup before reporting an uncaught exception", () => {
    const uncaught = run(`frame inner() { local _b: R = R { id: 2 }; throw 1; }
frame main() ret int {
    local _a: R = R { id: 1 };
    defer { printf("defer "); }
    try { inner(); } catch (_s: string) { printf("wrong"); }
    return 0;
}`);
    for (const { status, stdout, stderr } of uncaught) {
      expect(status).toBe(1);
      expect(stdout).toBe("d2 defer d1 ");
      expect(stderr).toContain("Uncaught exception");
    }
  }, 60_000);

  test("lets an exception from cleanup replace the pending one", () => {
    expectOutput(
      `frame f() {
    local _a: R = R { id: 1 };
    defer { throw "second"; }
    local _b: R = R { id: 2 };
    throw 1;
}
frame main() ret int {
    try { f(); } catch (e: int) { printf("int %d\\n", e); } catch (s: string) { printf("%s\\n", s); }
    return 0;
}`,
      "d2 d1 second\n",
    );
  }, 60_000);
});
