import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fuzzCachedBuild } from "../fuzz/cached_build_fuzz";

const MODULES = {
  "lib.bpl": `
export [Bad]; export [Worse]; export [Box]; export [Shape]; export [Square];
export fail; export pass; export apply; export count; export bump;

struct Bad { code: int, }
struct Worse { code: int, }

spec Shape { frame area(this: *Self) ret int; }
struct Square : Shape {
    side: int,
    frame area(this: *Square) ret int { return this.side * this.side; }
}

struct Box<T> {
    value: T,
    frame get(this: *Box<T>) ret T { return this.value; }
    frame copy(this: Box<T>) ret T { return this.value; }
}

global count: int = 3;

frame bump() { count = count + 1; }
frame pass<T>(value: T) ret T { return value; }
frame apply<T>(make: Lambda<T>(int), value: int) ret T { return make(value); }
frame fail(kind: int) {
    if (kind == 1) { throw Bad { code: 11 }; }
    throw Worse { code: 22 };
}
`,
  "main.bpl": `
import [Bad], [Worse], [Box], [Shape], [Square], fail, pass, apply, count, bump
    from "./lib.bpl";
extern printf(fmt: string, ...);

struct Mine { code: int, }
struct Pair { a: int, b: long, }

frame own() { throw Mine { code: 33 }; }

frame main() ret int {
    local pair: Pair = pass<Pair>(Pair { a: 1, b: 2 });
    local box: Box<Pair> = Box<Pair> { value: pair };
    local add: int = 5;
    local made: Pair = apply<Pair>(|n: int| ret Pair {
        return Pair { a: n + add, b: 9 };
    }, 4);
    local copy: Lambda<Pair>() = box.copy;
    printf("%d %d %d\\n", box.get().a, made.a, copy().a);

    try { own(); } catch (e: Mine) { printf("mine %d\\n", e.code); }
    try { fail(2); } catch (e: Mine) { printf("wrong\\n"); }
    catch (e: Bad) { printf("wrong\\n"); }
    catch (e: Worse) { printf("worse %d\\n", e.code); }

    bump();
    count = count * 2;
    bump();
    local square: Square = Square { side: 3 };
    local shape: *Shape = &square;
    printf("%d %d\\n", count, shape.area());
    return 0;
}
`,
};

const OUTPUT = "1 9 1\nmine 33\nworse 22\n9 9\n";

// Generic instances, exception types, thunks and variables cross the objects.
test.each([
  ["one object per module", ["--jobs", "2"]],
  ["one object per module, optimized", ["--jobs", "2", "-O", "3"]],
  ["one object per module, with debug information", ["--jobs", "2", "--debug"]],
  ["one object", []],
])(
  "a cached program prints what it prints without a cache: %s",
  (_name, flags) => {
    const directory = mkdtempSync(join(tmpdir(), "bpl-cached-modules-"));
    try {
      for (const [name, text] of Object.entries(MODULES))
        writeFileSync(join(directory, name), text);
      for (let build = 0; build < 2; build++) {
        const result = spawnSync(
          "bun",
          [
            resolve(import.meta.dir, "../index.ts"),
            "run",
            join(directory, "main.bpl"),
            "--cache",
            ...flags,
          ],
          { encoding: "utf8" },
        );
        expect(result.stderr).toBe("");
        // The output is the program's alone.
        expect(result.stdout).toBe(OUTPUT);
        expect(result.status).toBe(0);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  120_000,
);

test("a WebAssembly build ignores the cache", () => {
  const directory = mkdtempSync(join(tmpdir(), "bpl-cached-wasm-"));
  try {
    const main = join(directory, "main.bpl");
    const output = join(directory, "main.wasm");
    writeFileSync(main, "frame main() ret int { return 0; }\n");
    const result = spawnSync(
      "bun",
      [
        resolve(import.meta.dir, "../index.ts"),
        "build",
        main,
        "--cache",
        "--target",
        "wasm32-unknown-unknown",
        "-o",
        output,
      ],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(output).subarray(0, 4).toString()).toBe("\0asm");
    expect(existsSync(join(directory, ".bpl-cache"))).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);

test("a generated program survives being rebuilt and changed", () => {
  expect(fuzzCachedBuild(1)).toBeUndefined();
}, 240_000);
