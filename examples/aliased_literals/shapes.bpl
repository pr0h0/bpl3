type Id = long;
struct Rec {
    id: Id,
    w: long,
    b: u8,
}
struct G<T> {
    v: T,
    w: long,
}
enum E {
    A,
    M { v: long },
}
enum H<T> {
    A,
    M { v: T },
    T2(T),
}
type ARec = Rec;
type AG = G<long>;
type AE = E;
type AH = H<long>;
export [Id];
export [Rec];
export [G];
export [E];
export [H];
export [ARec];
export [AG];
export [AE];
export [AH];
struct S2 {
    x: long,
    pad: long,
    frame make(k: int) ret S2 {
        return S2 { x: k, pad: 9 };
    }
}
type AS = S2;
export [S2];
export [AS];
