import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { checkBplSanitizerSupport } from "./helpers/compilerCorrectness";
import { makeRepoTempDir } from "./helpers/repoTempDir";

// A thrown struct is copied into a heap box; the handler that catches it
// must release the box, whether it binds the value or is a catch-all.
const source = String.raw`import [IOError] from "std/errors.bpl";
import printf from "std/c.bpl";

struct Failure {
    code: int,
    detail: string,
}

frame fail(code: int) {
    throw Failure { code: code, detail: "bad" };
}

frame failIo() {
    throw IOError { message: "io", code: 5 };
}

frame relay(code: int) {
    try {
        fail(code);
    } catch (e: int) {
        printf("wrong %d\n", e);
    }
}

frame main() ret int {
    local total: int = 0;
    loop (local i: int = 0; i < 3; i = i + 1) {
        try {
            fail(i);
        } catch (e: Failure) {
            total = total + e.code;
        }
        try {
            failIo();
        } catch {
            total = total + 10;
        }
        try {
            relay(100);
        } catch (e: Failure) {
            total = total + e.code;
        }
        try {
            try {
                fail(1000);
            } catch (e: Failure) {
                throw Failure { code: e.code + 1, detail: e.detail };
            }
        } catch {
            total = total + 1;
        }
        try {
            throw "text";
        } catch {
            total = total + 2;
        }
    }
    printf("total=%d\n", total);
    return 0;
}
`;

const support = checkBplSanitizerSupport();
test.skipIf(!support.supported)(
  "caught struct exceptions release their heap boxes",
  () => {
    const dir = makeRepoTempDir("caught-exception-box-");
    try {
      const file = join(dir, "main.bpl");
      writeFileSync(file, source);
      const exe = join(dir, "main");
      const build = spawnSync(
        "bun",
        [
          resolve("index.ts"),
          "build",
          file,
          "--clang-flag=-fsanitize=address,undefined",
          "-o",
          exe,
        ],
        { encoding: "utf8", timeout: 60000 },
      );
      expect(build.status, build.stdout + build.stderr).toBe(0);
      const result = spawnSync(exe, [], {
        encoding: "utf8",
        timeout: 20000,
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("total=342\n");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
);
