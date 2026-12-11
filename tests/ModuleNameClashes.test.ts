import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Formatter } from "../compiler/formatter/Formatter";
import { Parser } from "../compiler/frontend/Parser";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "bpl-name-clashes-"));
  writeFileSync(
    join(dir, "a.bpl"),
    `spec S<T> { frame m(this: *Self, x: T) ret T; }
struct P { a: int, frame get(this: *P) ret int { return this.a; } }
struct Box<T> { v: T }
export [S]; export [P]; export [Box];`,
  );
  writeFileSync(
    join(dir, "b.bpl"),
    `import S as SA, P as PA from "./a.bpl";
spec S<T> { frame n(this: *Self, x: T) ret T; }
struct P: PA { b: int }
struct OnlyA: SA<int> { k: int, frame m(this: *OnlyA, x: int) ret int { return x + this.k; } }
export [S]; export [P]; export [OnlyA];`,
  );
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function check(source: string): string {
  const entry = join(dir, "main.bpl");
  writeFileSync(
    entry,
    `import S as SA, P as PA from "./a.bpl";
import S as SB, P as PB, [OnlyA] from "./b.bpl";
import * as a from "./a.bpl";
import * as b from "./b.bpl";
frame useA<T: SA<int>>(p: *T) ret int { return p.m(1); }
frame useB<T: SB<int>>(p: *T) ret int { return p.n(1); }
${source}`,
  );
  const result = spawnSync(
    "bun",
    [resolve("index.ts"), "check", entry, "--json"],
    { encoding: "utf8", timeout: 60000 },
  );
  const report = JSON.parse(result.stdout);
  return (report.files[0].diagnostics ?? [])
    .map((error: { message: string }) => error.message)
    .join("\n");
}

const main = (body: string) => `frame main() ret int { ${body} }`;

describe("types that share a name across modules", () => {
  test("are the same type under every import form", () => {
    for (const body of [
      "local o: OnlyA = OnlyA { k: 1 }; local s: *SA<int> = &o; local t: *a.S<int> = s; return t.m(1);",
      "local o: b.OnlyA = OnlyA { k: 1 }; return useA<OnlyA>(&o) + useA<b.OnlyA>(&o);",
      "local p: PB = b.P { a: 1, b: 2 }; local q: *PA = &p; local r: *a.P = q; return r.get() + p.get();",
      "local x: a.Box<PA> = a.Box<a.P> { v: PA { a: 1 } }; return x.v.a;",
    ])
      expect(check(main(body)), body).toBe("");
  }, 120_000);

  test("do not stand in for each other", () => {
    for (const [body, message] of [
      [
        "local o: OnlyA = OnlyA { k: 1 }; local s: *SB<int> = &o; return s.n(1);",
        "Type mismatch",
      ],
      [
        "local o: OnlyA = OnlyA { k: 1 }; return useB<OnlyA>(&o);",
        "does not satisfy constraint",
      ],
      [
        "local p: PA = PA { a: 1 }; local q: *PB = &p; return q.b;",
        "Type mismatch",
      ],
      [
        "local x: a.Box<PB> = a.Box<PA> { v: PA { a: 1 } }; return x.v.a;",
        "Type mismatch",
      ],
    ] as const)
      expect(check(main(body)), body).toContain(message);
  }, 120_000);
});

describe("generic struct literals of a module", () => {
  test("check the struct, its arguments and its fields", () => {
    for (const [value, message] of [
      ["a.Box<int, int> { v: 1 }", "expects 1 arguments, but got 2"],
      ["a.Nope<int> { v: 1 }", "Unknown struct 'a.Nope'"],
      ['a.Box<int> { v: "x" }', "Type mismatch for field 'v'"],
      ["a.Box<int> { w: 1 }", "Missing field 'v'"],
    ] as const)
      expect(
        check(main(`local x: a.Box<int> = ${value}; return x.v;`)),
        value,
      ).toContain(message);
  }, 120_000);

  test("are kept by the formatter", () => {
    const source =
      "global x: a.b.Box<int, *long> = a.b.Box<int, *long> { v: 1, w: 2 };\n";
    const program = new Parser(source, "literal.bpl").parse();
    expect(program.errors ?? []).toEqual([]);
    expect(new Formatter().format(program, source)).toBe(source);
  });
});

// spec: R-STRUCT-8
test("names the compiler uses itself do not get in the way", () => {
  // `Type` is the root struct and cannot be declared, but an import may be
  // renamed to it; the others name types of the generated code.
  writeFileSync(
    join(dir, "named.bpl"),
    `struct Thing { a: int, b: int, frame destroy(this: *Thing) { this.a = 0; } }
struct DeferNode { a: double }
struct ExceptionFrame { a: double }
export [Thing]; export [DeferNode]; export [ExceptionFrame];`,
  );
  const entry = join(dir, "names.bpl");
  writeFileSync(
    entry,
    `import Thing as Type, [DeferNode], [ExceptionFrame] from "./named.bpl";
import printf from "std/c.bpl";
struct S { v: int, frame get(this: *S) ret int { return this.v; } @[auto_destroy] frame destroy(this: *S) { printf("~S\\n"); } }
frame main() ret int {
    local s: S = S { v: 5 };
    local t: Type = Type { a: 1, b: 2 };
    local d: DeferNode = DeferNode { a: 0.5 };
    local e: ExceptionFrame = ExceptionFrame { a: 1.5 };
    defer { printf("%.1f\\n", d.a + e.a); }
    try { throw t.b; } catch (n: int) { printf("%d %d\\n", s.get(), n); }
    return 0;
}`,
  );
  const { status, stdout, stderr } = spawnSync(
    "bun",
    [resolve("index.ts"), "run", entry],
    { encoding: "utf8", timeout: 60_000 },
  );
  expect({ status, stdout, stderr }).toEqual({
    status: 0,
    stdout: "5 2\n2.0\n~S\n",
    stderr: "",
  });
}, 120_000);
