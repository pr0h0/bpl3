# Struct and enum literals may name their type through a module or an alias,
# and their fields convert like any other literal's (BUG-872, BUG-873).
import * as n from "./shapes.bpl";
import [AG], [AE], [AH], [ARec] from "./shapes.bpl";
extern printf(fmt: string, ...);
struct Own {
    q: short,
    in: n.Rec,
}
type AOwn = Own;
type L = n.E;
type LH = n.H<double>;
type AA = AOwn;
struct V {
    k: long,
    frame get(this: *V) ret long {
        return this.k;
    }
}
type AV = V;
# The module's private structs of these names are other types.
struct Rec {
    name: string,
}
struct S2 {
    x: int,
    frame make(k: int) ret S2 {
        return S2 { x: k };
    }
}
frame sameNames() {
    local a: n.ARec = n.ARec { id: 1, w: 2, b: 3 };
    local s: S2 = S2.make(4);
    local r: Rec = Rec { name: "mine" };
    printf("%lld %s %d\n", a.w, r.name, s.x);
    printf("%lld\n", match (n.AE.M { v: 8 }) {
        n.AE.A => 0,
        n.E.M { v: q } => q,
    });
    local h: n.AH = n.AH.T2(5);
    printf("%lld\n", match (h) {
        n.AH.T2(z) => z,
        _ => 0,
    });
    printf("%d\n", cast<int>(n.AS.make(6).x));
}
frame main() ret int {
    sameNames();
    local i: int = 3;
    local a: n.Rec = n.Rec { id: 6, w: i, b: i };
    printf("a %lld %lld %d\n", a.id, a.w, cast<int>(a.b));
    local b: n.ARec = n.ARec { b: 1, id: i, w: 5 };
    printf("b %lld %lld\n", b.id, b.w);
    local c: ARec = ARec { b: 1, id: i, w: 5 };
    printf("c %lld %lld\n", c.id, c.w);
    local d: AG = AG { v: i, w: i };
    printf("d %lld %lld\n", d.v, d.w);
    local e: n.AG = n.AG { v: i, w: i };
    printf("e %lld %lld\n", e.v, e.w);
    local f: AOwn = AOwn { q: 7, in: n.Rec { id: i, w: i, b: 2 } };
    local g: AA = AA { q: 8, in: f.in };
    printf("f %d %lld %d\n", cast<int>(f.q), f.in.w, cast<int>(g.q));
    printf("g %lld\n", match (AE.M { v: i }) {
        AE.M { v: q } => q,
        AE.A => 0,
    });
    printf("h %lld\n", match (L.M { v: i }) {
        n.E.M { v: q } => q,
        n.E.A => 0,
    });
    printf("i %lld\n", match (AH.M { v: i }) {
        AH.M { v: q } => q,
        AH.T2(z) => z,
        AH.A => 0,
    });
    local lh: LH = LH.M { v: 2.5 };
    printf("j %.1f\n", match (lh) {
        LH.M { v: q } => q,
        LH.T2(z) => z,
        LH.A => 0.0,
    });
    printf("k %lld %lld\n", AV { k: i }.get(), V { k: i }.get());
    local arr: AV[2] = [AV { k: 1 }, V { k: i }];
    printf("l %lld\n", arr[1].k);
    return 0;
}
