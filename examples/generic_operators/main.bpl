import printf from "std/c.bpl";

# Operators of generic structs: inherited by a child, whose type parameters
# may have other names, and used in generic code (BUG-893, BUG-894).
struct V<T> {
    x: T,
    frame __add__(this: V<T>, o: V<T>) ret V<T> {
        return V<T> { x: this.x + o.x };
    }
    frame __neg__(this: V<T>) ret V<T> {
        return V<T> { x: cast<T>(0) - this.x };
    }
    frame __lt__(this: *V<T>, o: V<T>) ret bool {
        return this.x < o.x;
    }
    frame __eq__(this: V<T>, o: V<T>) ret bool {
        return this.x == o.x;
    }
    frame __get__(this: V<T>, k: long) ret T {
        return this.x + cast<T>(k);
    }
    frame __set__(this: *V<T>, k: long, v: T) {
        this.x = v - cast<T>(k);
    }
    frame __call__(this: V<T>, k: long) ret T {
        return this.x * cast<T>(k);
    }
}
struct W<T>: V<T> {
    y: T,
}
struct Plain {
    n: long,
    frame __add__(this: Plain, o: long) ret long {
        return this.n + o;
    }
}
struct Sub: Plain {
    m: int,
}
frame show<T>(a: W<T>, b: W<T>) {
    local s: V<T> = a + b;
    printf("%lld %lld\n", cast<long>(s.x), cast<long>((-a).x));
    printf("%d %d %d %d\n", a < b, a > b, a == b, a != b);
    local k: int = 3;
    local c: W<T> = a;
    c[k] = b.x;
    printf("%lld %lld %lld\n", cast<long>(a[k]), cast<long>(a(k)), cast<long>(c.x));
}
struct Pair<A, B> {
    a: A,
    b: B,
    frame __add__(this: *Pair<A, B>, o: B) ret A {
        return this.a + cast<A>(o);
    }
    frame __neg__(this: *Pair<A, B>) ret A {
        return cast<A>(0) - this.a;
    }
    frame __call__(this: *Pair<A, B>, x: B) ret A {
        return this.a * cast<A>(x);
    }
    frame __get__(this: *Pair<A, B>, x: B) ret A {
        return this.a - cast<A>(x);
    }
}
struct Node<B, A>: Pair<A, B> {
    k: int,
}
struct Both<T>: Pair<T, T> {
    k: T,
}
frame apply<B, A>(p: Pair<B, A>, k: A) ret B {
    return p[k] + p(k) + (p + k);
}

frame main() ret int {
    local n: Node<u8, long> = Node<u8, long> { a: 5000000000, b: 1, k: 2 };
    local b: Both<int> = Both<int> { a: 5, b: 1, k: 2 };
    printf("%lld %d\n", n + cast<u8>(200), b + 3);
    printf("%lld %d\n", -n, -b);
    printf("%lld %d\n", n(cast<u8>(200)), b(3));
    printf("%lld %d\n", n[cast<u8>(200)], b[3]);
    local p: Pair<long, u8> = Pair<long, u8> { a: 4000000000, b: 3 };
    printf("%lld\n", apply<long, u8>(p, 2));
    show<int>(W<int> { x: 5, y: 1 }, W<int> { x: 9, y: 2 });
    show<u8>(W<u8> { x: 250, y: 1 }, W<u8> { x: 9, y: 2 });
    local s: Sub = Sub { n: 5000000000, m: 1 };
    local i: int = 7;
    printf("%lld\n", s + i);
    return 0;
}
