import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { CodeGenerator } from "../compiler/backend/CodeGenerator";
import { Parser } from "../compiler/frontend/Parser";
import { TypeChecker } from "../compiler/middleend/TypeChecker";

/** The program prints `stdout` at both optimization levels and succeeds. */
function expectOutput(source: string, stdout: string) {
  const dir = mkdtempSync(join(tmpdir(), "bpl-owning-"));
  try {
    const entry = join(dir, "main.bpl");
    writeFileSync(entry, `extern printf(fmt: string, ...);\n${source}`);
    for (const level of ["0", "3"]) {
      const result = spawnSync(
        "bun",
        [resolve("index.ts"), "run", entry, "-O", level],
        { encoding: "utf8", timeout: 60_000 },
      );
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(stdout);
      expect(result.status).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Messages of the errors that checking, or else building, reports. */
function errors(source: string): string[] {
  const program = new Parser(source, "owning.bpl").parse();
  const checker = new TypeChecker({ collectAllErrors: true });
  checker.checkProgram(program);
  const found = checker.getErrors();
  if (found.length > 0) return found.map(({ message }) => message);
  try {
    new CodeGenerator().generate(program);
    return [];
  } catch (error) {
    return [(error as Error).message];
  }
}

// Every program prints `+id` when it makes a value and `-id` when a destructor
// runs, so a missing or repeated destructor shows up in its place.
// spec: R-DTOR-4
test("temporaries are destroyed at the end of their statement", () => {
  expectOutput(
    `struct R {
    id: int,
    @[auto_destroy]
    frame destroy(this: *R) { printf(" -%d", this.id); this.id = 0 - this.id; }
    frame get(this: *R) ret int { return this.id; }
    frame poke(this: *R) ret int { this.id = this.id + 100; return this.id; }
    frame val(this: R) ret int { return this.id; }
    frame __add__(this: *R, other: *R) ret int { return this.id + other.id; }
    frame __sub__(this: *R, other: *R) ret R { return mk(this.id - other.id); }
    frame __get__(this: *R, i: int) ret int { return this.id + i; }
    frame chain(this: *R) ret R { return mk(this.id + 1); }
}
spec Named { frame name(this: *Self) ret int; }
struct S : Named {
    id: int,
    frame name(this: *S) ret int { return this.id; }
    @[auto_destroy]
    frame destroy(this: *S) { printf(" -S%d", this.id); }
}
struct Box { r: R, frame peek(this: *Box) ret int { return this.r.id; } }
struct V { items: R[], n: int }
frame mk(id: int) ret R { printf(" +%d", id); return R { id: id }; }
frame ms(id: int) ret S { printf(" +S%d", id); return S { id: id }; }
frame box(id: int) ret Box { return Box { r: mk(id) }; }
frame pair(a: int) ret (R, int) { return (mk(a), a); }
frame useP(r: *R) ret int { return r.id; }
frame useV(r: R) ret int { return r.id; }
frame useN(n: Named) ret int { return n.name(); }
frame useS(s: R[]) ret int { return s[0].id + s[1].id; }
frame ok(b: bool, r: int) ret bool { return b || r < 0; }
frame ret1() ret int { return mk(1).get(); }
frame boom(i: int) ret int { if (i > 0) { throw i; } return i; }
frame t(n: int) { printf("\\n%d:", n); }
frame main() ret int {
    t(1); mk(1);
    t(2); R { id: 3 };
    t(3); printf(" =%d", mk(1).get());
    t(4); printf(" =%d", mk(1).id);
    t(5); printf(" =%d", box(1).peek());
    t(6); printf(" =%d", box(1).r.id);
    t(7); printf(" =%d", box(1).r.get());
    t(8); printf(" =%d", mk(1).chain().chain().id);
    t(9); if (mk(1).get() == 1) { printf(" body"); }
    t(10); loop (local i: int = 0; i < mk(2).id; i = i + mk(1).id) { printf(" b%d", i); }
    t(11); switch (mk(1).id) { case 1: printf(" one"); break; default: break; }
    t(12); printf(" =%d", ret1());
    t(13); printf(" =%d", [mk(1), mk(2)][1].id);
    t(14); { local s: R[] = [mk(1), mk(2)]; printf(" =%d", s[0].id); printf(" end"); }
    t(15); printf(" =%d", mk(1).val());
    t(16); local q: R = mk(1); printf(" =%d", useP(&q));
    t(17); printf(" =%d", useV(mk(1)));
    t(18); printf(" =%d", useN(ms(1)));
    t(19); printf(" =%d", useS([mk(1), mk(2)]));
    t(20); printf(" =%d", mk(1) + mk(2));
    t(21); printf(" =%d", (mk(5) - mk(2)).id);
    t(22); printf(" =%d", mk(5)[2]);
    t(23); printf(" =%d", pair(4).1);
    t(24); printf(" =%d", pair(4).0.id);
    t(25); local x: int = mk(1).id + mk(2).id; printf(" x%d", x);
    t(26); x = mk(7).id; printf(" x%d", x);
    t(27); if (x > 100 && ok(true, mk(1).id)) { printf(" no"); } printf(" end");
    t(28); if (x < 100 && ok(true, mk(1).id)) { printf(" yes"); } printf(" end");
    t(29); printf(" =%d", (x > 3 ? mk(1) : mk(2)).id);
    t(30); printf(" =%d", x > 3 ? mk(1).id : mk(2).id);
    t(31); printf(" =%d", match (x) { 7 => mk(1), _ => mk(2) }.id);
    t(32); printf(" =%d", match (x) { 7 => mk(1).id, _ => mk(2).id });
    t(33); try { printf(" =%d", mk(1).id + boom(1)); } catch (e: int) { printf(" c%d", e); }
    t(34); loop (local i: int = 0; i < 3; i = i + 1) { try { printf(" =%d", mk(i).id + boom(i == 1 ? 1 : 0)); } catch (e: int) { printf(" c%d", e); } }
    t(35); try { throw mk(1).id; } catch (e: int) { printf(" c%d", e); }
    t(36); try { throw mk(1); } catch (e: R) { printf(" c%d", e.id); }
    t(37); local n: Named = ms(3); printf(" =%d", n.name());
    t(38); { local v: V = V { items: [mk(1), mk(2)], n: mk(3).id }; printf(" =%d", v.items[1].id); }
    t(39); { local y: int = mk(1).poke(); printf(" =%d", y); }
    t(40); printf(" =%d", mk(1) == mk(1) ? 1 : 0);
    t(41); mk(1) - mk(2);
    t(42); box(1); pair(2); [mk(3), mk(4)];
    t(44); printf(" =%d", (x > 3 ? mk(1) : mk(2)).poke());
    t(45); match (mk(1).id) { 1 => printf(" arm"), _ => printf(" other") };
    t(46); local l: Lambda<int>(int) = |q: int| ret int { return mk(q).id; }; printf(" =%d", l(3));
    t(47); printf(" =%d", mk(cast<int>(mk(1).id)).id);
    t(99);
    return 0;
}
`,
    `
1: +1 -1
2: -3
3: +1 =1 -1
4: +1 =1 -1
5: +1 =1 -1
6: +1 =1 -1
7: +1 =1 -1
8: +1 +2 +3 =3 -3 -2 -1
9: +1 -1 body
10: +2 -2 b0 +1 -1 +2 -2 b1 +1 -1 +2 -2
11: +1 -1 one
12: +1 -1 =1
13: +1 +2 =2 -2 -1
14: +1 +2 =1 end -2 -1
15: +1 -1 =1
16: +1 =1
17: +1 -1 =1
18: +S1 =1 -S1
19: +1 +2 =3 -2 -1
20: +1 +2 =3 -2 -1
21: +5 +2 +3 =3 -3 -2 -5
22: +5 =7 -5
23: +4 =4 -4
24: +4 =4 -4
25: +1 +2 -2 -1 x3
26: +7 -7 x7
27: end
28: +1 -1 yes end
29: +1 =1 -1
30: +1 =1 -1
31: +1 =1 -1
32: +1 =1 -1
33: +1 -1 c1
34: +0 =0 -0 +1 -1 c1 +2 =2 -2
35: +1 -1 c1
36: +1 c1 -1
37: +S3 =3
38: +1 +2 +3 =2 -3 -2 -1
39: +1 -101 =101
40: +1 +1 =1 -1 -1
41: +1 +2 +-1 --1 -2 -1
42: +1 -1 +2 -2 +3 +4 -4 -3
44: +1 =101 -101
45: +1 arm -1
46: +3 -3 =3
47: +1 +1 =1 -1 -1
99: -S3 -1`,
  );
}, 120_000);

// spec: R-DTOR-5
test("operands already evaluated are destroyed when a later one throws", () => {
  expectOutput(
    `struct R {
    id: int,
    @[auto_destroy]
    frame destroy(this: *R) { printf(" -%d", this.id); }
    frame val(this: R, k: int) ret int { return this.id + k; }
    frame get(this: *R, k: int) ret int { return this.id + k; }
    frame two(this: *R, a: R, b: int) ret int { return this.id + a.id + b; }
    frame __sub__(this: R, other: R) ret int { return this.id - other.id; }
}
struct P { a: R, b: R, c: int }
frame mk(id: int) ret R { printf(" +%d", id); return R { id: id }; }
frame boom(i: int) ret int { if (i > 0) { throw i; } return i; }
frame bk(id: int, i: int) ret R { boom(i); return mk(id); }
frame f(a: R, b: int, c: R) ret int { return a.id + b + c.id; }
frame vs(n: int, ...args: R, c: int) ret int { return n + args[0].id + c; }
frame t(n: int) { printf("\\n%d:", n); }
frame run(b: int) {
    t(1); try { printf(" =%d", f(mk(1), boom(b), mk(2))); } catch (e: int) { printf(" c%d", e); }
    t(2); try { printf(" =%d", f(mk(1), 5, bk(2, b))); } catch (e: int) { printf(" c%d", e); }
    t(3); try { printf(" =%d", mk(1).val(boom(b))); } catch (e: int) { printf(" c%d", e); }
    t(4); try { printf(" =%d", mk(1).get(boom(b))); } catch (e: int) { printf(" c%d", e); }
    t(5); try { printf(" =%d", mk(1).two(mk(2), boom(b))); } catch (e: int) { printf(" c%d", e); }
    t(6); try { printf(" =%d", mk(5) - bk(3, b)); } catch (e: int) { printf(" c%d", e); }
    t(7); try { local p: P = P { a: mk(1), b: mk(2), c: boom(b) }; printf(" =%d", p.c); } catch (e: int) { printf(" c%d", e); }
    t(8); try { local p: R[2] = [mk(1), bk(2, b)]; printf(" =%d", p[1].id); } catch (e: int) { printf(" c%d", e); }
    t(9); try { local p: (R, int) = (mk(1), boom(b)); printf(" =%d", p.1); } catch (e: int) { printf(" c%d", e); }
    t(10); try { printf(" =%d", mk(5) == bk(3, b) ? 1 : 0); } catch (e: int) { printf(" c%d", e); }
    t(11); try { printf(" =%d", vs(1, mk(5), bk(3, b))); } catch (e: int) { printf(" c%d", e); }
    t(12); loop (local i: int = 0; i < 2; i = i + 1) { printf(" =%d", f(mk(1), match (i) { 0 => 4, _ => { if (b > 0) { break; } return 3; } }, mk(2))); }
}
frame main() ret int { run(0); run(9); t(99); return 0; }
`,
    `
1: +1 +2 -2 -1 =3
2: +1 +2 -2 -1 =8
3: +1 -1 =1
4: +1 =1 -1
5: +1 +2 -2 =3 -1
6: +5 +3 -3 -5 =2
7: +1 +2 =0 -2 -1
8: +1 +2 =2 -2 -1
9: +1 =0 -1
10: +5 +3 =0 -3 -5
11: +5 +3 =8 -3 -5
12: +1 +2 -2 -1 =7 +1 +2 -2 -1 =6
1: +1 -1 c9
2: +1 -1 c9
3: +1 -1 c9
4: +1 -1 c9
5: +1 +2 -2 -1 c9
6: +5 -5 c9
7: +1 +2 -2 -1 c9
8: +1 -1 c9
9: +1 -1 c9
10: +5 -5 c9
11: +5 -5 c9
12: +1 +2 -2 -1 =7 +1 -1
99:`,
  );
}, 120_000);

// spec: R-DTOR-1, R-DTOR-2
test("inherited and generic destructors run once and on the right field", () => {
  expectOutput(
    `struct R {
    id: int,
    @[auto_destroy]
    frame destroy(this: *R) { printf(" -%d", this.id); this.id = 0 - this.id; }
    frame val(this: R) ret int { return this.id; }
    frame get(this: *R) ret int { return this.id; }
}
struct D : R { x: int }
struct E : R { x: int, @[auto_destroy] frame destroy(this: *E) { printf(" -E%d", this.x); } }
struct P { r: R, frame val(this: P) ret int { return this.r.id; } }
struct Q : P { s: R }
struct G<T> { v: T, frame val(this: G<T>) ret int { return 5; } frame get(this: *G<T>) ret int { return 6; } }
type RA = R;
frame mk(id: int) ret R { printf(" +%d", id); return R { id: id }; }
frame ra(id: int) ret RA { return mk(id); }
frame md(id: int) ret D { printf(" +D%d", id); return D { id: id, x: id + 10 }; }
frame me(id: int) ret E { printf(" +E%d", id); return E { id: id, x: id + 10 }; }
frame mq(id: int) ret Q { return Q { r: mk(id), s: mk(id + 1) }; }
frame useR(r: R) ret int { return r.id; }
frame t(n: int) { printf("\\n%d:", n); }
frame main() ret int {
    t(0); printf(" =%d", mk(1).val());
    t(1); printf(" =%d", md(1).get());
    t(3); printf(" =%d", me(1).get());
    t(6); printf(" =%d", mq(1).s.id);
    t(7); { local _d: D = md(1); }
    t(8); { local _d: E = me(1); }
    t(9); { local _d: Q = mq(1); }
    t(10); ra(1); printf(" =%d", ra(2).id);
    t(11); { local _a: RA = ra(1); }
    t(15); printf(" =%d", G<R> { v: mk(1) }.get());
    return 0;
}
`,
    `
0: +1 -1 =1
1: +D1 =1 -1
3: +E1 =1 -E11 -1
6: +1 +2 =2 -2 -1
7: +D1 -1
8: +E1 -E11 -1
9: +1 +2 -2 -1
10: +1 -1 +2 =2 -2
11: +1 -1
15: +1 =6 -1`,
  );
  expectOutput(
    `struct R { id: int, @[auto_destroy] frame destroy(this: *R) { printf(" -%d", this.id); } }
struct P { a: R, b: R, @[auto_destroy] frame destroy(this: *P) { printf(" -P"); } }
struct C : P { c: R, frame destroy(this: *C) { printf(" -C"); } }
struct D : C { d: R }
frame main() ret int {
    local _d: D = D { a: R { id: 1 }, b: R { id: 2 }, c: R { id: 3 }, d: R { id: 4 } };
    return 0;
}
`,
    " -C -P -4 -3 -2 -1",
  );
}, 120_000);

// spec: R-EXC-5
test("a catch-all destroys the exception before its body runs", () => {
  expectOutput(
    `struct R { id: int, @[auto_destroy] frame destroy(this: *R) { printf(" -%d", this.id); } }
frame mk(id: int) ret R { printf(" +%d", id); return R { id: id }; }
frame t(n: int) { printf("\\n%d:", n); }
frame main() ret int {
    t(1); try { throw mk(1); } catch { printf(" any"); }
    t(2);
    t(3); loop (local i: int = 0; i < 2; i = i + 1) { try { local r: R = mk(i); if (i == 0) { throw r; } } catch { printf(" c"); } }
    t(4);
    return 0;
}
`,
    `
1: +1 -1 any
2:
3: +0 -0 c +1 -1
4:`,
  );
}, 120_000);

// spec: R-ARR-8
test("a method's slice parameter views the caller's array", () => {
  expectOutput(
    `spec Cnt { frame bump(this: *Self); }
struct N : Cnt { n: int, frame bump(this: *N) { this.n = this.n + 1; } }
spec Fil { frame fill(this: *Self, s: int[]); frame by(this: *Self, b: i8, f: bool, u: uchar) ret int; }
struct O : Fil {
    frame by(this: *O, b: i8, f: bool, u: uchar) ret int { return cast<int>(b) + cast<int>(f) * 1000 + cast<int>(u) * 10000 + this.k; }
    k: int,
    frame fill(this: *O, s: int[]) { s[0] = this.k; }
    frame hit(this: *O, c: Cnt) { this.k = this.k + 0; c.bump(); }
    frame raw(this: *O, s: *int) { s[1] = this.k; }
    frame tup(this: *O, t: (long, double)) ret double { return cast<double>(t.0) + t.1 + cast<double>(this.k); }
}
struct O2 : O { z: int, frame fill(this: *O2, s: int[]) { s[0] = this.z; } }
frame fillf(s: int[]) { s[0] = 9; }
frame hitf(c: Cnt) { c.bump(); }
frame main() ret int {
    local a: int[3] = [1, 2, 3];
    local o: O = O { k: 7 };
    local o2: O2 = O2 { k: 5, z: 8 };
    local n: N = N { n: 1 };
    fillf(a); printf("%d ", a[0]);
    o.fill(a); printf("%d ", a[0]);
    o2.fill(a); printf("%d ", a[0]);
    local p: *O = &o2; p.fill(a); printf("%d ", a[0]);
    o.raw(a); printf("%d ", a[1]);
    hitf(n); printf("%d ", n.n);
    o.hit(n); printf("%d ", n.n);
    printf("%f\\n", o.tup((1, 2.5)));
    local s: *Fil = &o; s.fill(a); a[0] = a[0] + 1; s.fill(a); printf("%d %d %d\\n", a[0], s.by(-3, true, 200), o.by(-3, true, 200));
    return 0;
}
`,
    `9 7 8 8 7 1 1 10.500000
7 2001004 2001004
`,
  );
}, 120_000);

// spec: R-DTOR-3, R-CONV-7
describe("rejected copies", () => {
  const OWNER = `struct R {
    id: int,
    @[auto_destroy] frame destroy(this: *R) { this.id = 0; }
    frame val(this: R) ret int { return this.id; }
}
struct E : R { x: int, @[auto_destroy] frame destroy(this: *E) { this.x = 0; } }
struct G<T> { v: T, frame val(this: G<T>) ret int { return 1; } }
frame mk(id: int) ret R { return R { id: id }; }
frame me(id: int) ret E { return E { id: id, x: id }; }
frame useR(r: R) ret int { return r.id; }
`;
  const COPY =
    /^Cannot copy '\w+', which has an '@\[auto_destroy\]' destructor, /;
  const SLICE = "Cannot convert 'E' to its parent 'R' by value: ";

  test.each([
    ["called", "r.val();"],
    ["called through a pointer", "(&r).val();"],
    ["bound", "local _f: Lambda<int>() = r.val;"],
  ])("a value receiver %s on an existing value", (_name, use) => {
    const found = errors(`${OWNER}frame main() { local r: R = mk(1); ${use} }`);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(COPY);
    expect(found[0]).toContain("the value receiver of 'val'");
  });

  test("a child converted to its parent by value", () => {
    const uses = [
      "local a: R = me(1); a.id;",
      "useR(me(1));",
      "me(1).val();",
      "local h: H = H { r: me(1) }; h.r.id;",
      "local t: (R, int) = (me(1), 2); t.1;",
      "local c: R = cast<R>(me(1)); c.id;",
      "local e: R = flag ? me(1) : me(2); e.id;",
    ];
    for (const use of uses) {
      const found = errors(
        `${OWNER}struct H { r: R }\nframe f(flag: bool) { flag; ${use} }`,
      );
      expect(found.length).toBeGreaterThan(0);
      for (const message of found) expect(message).toStartWith(SLICE);
    }
    expect(errors(`${OWNER}frame up() ret R { return me(1); }`)[0]).toStartWith(
      SLICE,
    );
    // A pointer to the parent keeps the whole value, and cutting off a part
    // that owns nothing is fine.
    expect(
      errors(`${OWNER}struct F : R { y: int }
frame cut() ret R { return F { id: 1, y: 2 }; }
frame f() { local e: E = me(1); local p: *R = &e; p.id; }`),
    ).toEqual([]);
  });

  test("a local thrown from a try that does not contain it", () => {
    const thrown = (body: string) => errors(`${OWNER}frame f() { ${body} }`);
    expect(thrown("local r: R = mk(1); try { throw r; } catch { }")[0]).toMatch(
      COPY,
    );
    expect(thrown("try { local r: R = mk(1); throw r; } catch { }")).toEqual(
      [],
    );
    expect(thrown("local r: R = mk(1); throw r;")).toEqual([]);
  });

  // `bpl check` sees `T`; the copy shows once `T` is known to own something.
  test("copies in generic code, for the types that own something", () => {
    const generic = `${OWNER}frame wrap<T>(v: T) ret G<T> { return G<T> { v: v }; }
frame two<T>(v: T) { local _w: T = v; }
frame self<T>(g: *G<T>) ret int { return g.val(); }
frame set<T>(g: *G<T>, v: T) { g.v = v; }
frame same<T>(v: T) ret T { return v; }
frame lazy<T>(v: T) ret Lambda<int>() { return || ret int { return cast<int>(sizeof(v)); }; }
`;
    const uses = [
      ["two<T>(mk);", "into a new variable"],
      ["wrap<T>(mk).val();", "into a struct field"],
      ["lazy<T>(mk)();", "into a lambda capture"],
      ["local g: G<T> = G<T> { v: mk }; self<T>(&g);", "receiver of 'val'"],
      [
        "local g: G<T> = G<T> { v: mk }; set<T>(&g, mk);",
        "replacement cleanup",
      ],
    ] as const;
    for (const [use, message] of uses) {
      const withType = (type: string, value: string) =>
        errors(
          `${generic}frame main() { ${use.replaceAll("<T>", `<${type}>`).replaceAll("mk", value)} }`,
        );
      expect(withType("R", "mk(1)")[0]).toContain(message);
      expect(withType("int", "1")).toEqual([]);
    }
    expect(errors(`${generic}frame main() { same<R>(mk(1)); }`)).toEqual([]);
  });
});
