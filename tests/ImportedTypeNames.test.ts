import { expect, test } from "bun:test";
import { runSpecModules } from "./helpers/languageSpec";

const LIBRARY = `
struct Box<T> {
    v: T,
}
struct Other {
    w: int,
}
struct Pair<A, B> {
    a: A,
    b: B,
    frame getB(this: *Pair<A, B>) ret B {
        return this.b;
    }
    frame make(a: A, b: B) ret Pair<A, B> {
        return Pair<A, B> { a: a, b: b };
    }
}
type IntBox = Box<int>;
type Twin<T> = Pair<T, T>;
frame mk<A, B>(a: A, b: B) ret Pair<A, B> {
    return Pair<A, B> { a: a, b: b };
}
export [Box];
export [Other];
export [Pair];
export [IntBox];
export [Twin];
export mk;
`;

// BUG-937: an alias reached under another name was passed on by that name to
// generic instantiations and code generation, which did not know it.
// spec: R-MOD-3, R-MOD-5
test("aliases imported under another name work as type arguments and in sizeof", () => {
  for (const level of [0, 3] as const) {
    const result = runSpecModules(
      {
        "lib.bpl": LIBRARY,
        "bridge.bpl": `
import Twin as OtherTwin from "./lib.bpl";
import Pair as OtherPair from "./lib.bpl";
frame dup<T>(x: T) ret OtherTwin<T> {
    return OtherPair<T, T> { a: x, b: x };
}
export dup;
`,
        "main.bpl": `
extern printf(fmt: string, ...);
import dup from "./bridge.bpl";
import IntBox as IB from "./lib.bpl";
import Twin as T2 from "./lib.bpl";
import Box as Bx from "./lib.bpl";
import * as lib from "./lib.bpl";
frame id<T>(x: T) ret T {
    return x;
}
frame main() ret int {
    local a: IB = id<IB>(IB { v: 3 });
    local b: Bx<IB> = id<Bx<IB>>(Bx<IB> { v: IB { v: 4 } });
    local c: T2<IB> = id<T2<IB>>(lib.Pair<IB, lib.IntBox> { a: a, b: id<lib.IntBox>(IB { v: 5 }) });
    local d: lib.Twin<long> = id<lib.Twin<long>>(lib.Pair<long, long> { a: 6, b: 7 });
    local e: T2<short> = dup<short>(cast<short>(8));
    printf("%d %d %d %ld %d %d %d\\n", a.v, b.v.v, c.b.v, d.b, cast<int>(sizeof<IB>()), cast<int>(sizeof<lib.IntBox>()), cast<int>(e.b));
    return 0;
}`,
      },
      "main.bpl",
      level,
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("3 4 5 7 4 4 8\n");
  }
}, 120_000);

// BUG-938: a field of a generic struct was resolved where the struct was
// used, before its type parameters were replaced, so a parameter named like
// an imported type there became that type.
// spec: R-MOD-3
test("type parameters keep their meaning where their names are imported types", () => {
  for (const level of [0, 3] as const) {
    const result = runSpecModules(
      {
        "lib.bpl": LIBRARY,
        "main.bpl": `
extern printf(fmt: string, ...);
import Box as B from "./lib.bpl";
import Other as A from "./lib.bpl";
import [Pair] from "./lib.bpl";
import mk from "./lib.bpl";
frame main() ret int {
    local p: Pair<long, short> = Pair<long, short>.make(1, cast<short>(2));
    local q: Pair<long, short> = Pair<long, short> { a: 3, b: cast<short>(4) };
    local r: Pair<A, B<int>> = mk<A, B<int>>(A { w: 5 }, B<int> { v: 6 });
    printf("%ld %d %d %d %d\\n", p.a, cast<int>(p.getB()), cast<int>(q.b), r.a.w, r.b.v);
    return 0;
}`,
      },
      "main.bpl",
      level,
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("1 2 4 5 6\n");
  }
}, 120_000);

// BUG-939: a generic alias inside a type argument was mangled by its own name,
// so `Pair<Twin<int>, long>` and `Pair<Pair<int, int>, long>` became two LLVM
// types for one type, and the spec call below returned the wrong one.
// spec: R-DECL-4
test("a generic alias and the type it names are one type in instantiations", () => {
  for (const level of [0, 3] as const) {
    const result = runSpecModules(
      {
        "main.bpl": `
extern printf(fmt: string, ...);
spec Getter<T> {
    frame fetch(this: *Self) ret T;
}
struct Box<T> : Getter<T> {
    v: T,
    frame fetch(this: *Box<T>) ret T {
        return this.v;
    }
}
struct Pair<A, B> {
    a: A,
    b: B,
}
type Twin<T> = Pair<T, T>;
frame viaSpec<T, G: Getter<T>>(g: G) ret T {
    local h: G = g;
    return h.fetch();
}
frame id<T>(x: T) ret T {
    return x;
}
frame main() ret int {
    local b: Box<Pair<Pair<int, int>, long>> = Box<Pair<Pair<int, int>, long>> { v: Pair<Pair<int, int>, long> { a: Pair<int, int> { a: 1, b: 2 }, b: 3 } };
    local p: Pair<Twin<int>, long> = viaSpec<Pair<Twin<int>, long>, Box<Pair<Pair<int, int>, long>>>(b);
    local f: Func<Twin<int>>(Twin<int>) = id<Twin<int>>;
    local g: Func<Pair<int, int>>(Pair<int, int>) = id<Pair<int, int>>;
    printf("%d %ld %d %d\\n", p.a.b, p.b, f(p.a).a, g(p.a).b);
    return 0;
}`,
      },
      "main.bpl",
      level,
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("2 3 1 2\n");
  }
}, 120_000);
