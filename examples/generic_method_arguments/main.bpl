import printf from "std/c.bpl";

# The receiver, the method and the caller may use the same type parameter
# names for different types (BUG-889 to BUG-891).
spec Source<T> {
    frame next(this: *Self) ret T;
}

struct Number: Source<long> {
    v: long,
    frame next(this: *Number) ret long {
        return this.v;
    }
}

struct Pair<A, B> {
    a: A,
    b: B,
    frame set(this: *Pair<A, B>, a: A, b: B) ret A {
        this.a = a;
        this.b = b;
        return a;
    }
    frame mix<C>(this: *Pair<A, B>, a: A, b: B, c: C) ret C {
        this.a = a;
        this.b = b;
        return c;
    }
    # The constraint names the receiver's parameter.
    frame fill<C: Source<A>>(this: *Pair<A, B>, source: *C) ret A {
        this.a = source.next();
        return this.a;
    }
    frame both<C>(a: A, _b: B, c: C) ret (A, C) {
        return (a, c);
    }
}

struct Box<T> {
    v: T,
    frame put(this: *Box<T>, v: T) ret T {
        this.v = v;
        return v;
    }
}

frame swapped<A, B>(p: *Pair<B, A>, a: A, b: B) ret B {
    return p.set(b, a);
}

frame rotated<A, B, C>(p: *Pair<B, C>, a: A, b: B, c: C) ret A {
    return p.mix<A>(b, c, a);
}

frame inferred<A, B, C>(p: *Pair<B, C>, a: A, b: B, c: C) ret A {
    return p.mix(b, c, a);
}

frame built<A, B, C>(a: A, b: B, c: C) ret (B, A) {
    return Pair<B, C>.both<A>(b, c, a);
}

frame filled<B: Source<A>, A, C>(p: *Pair<A, C>, source: *B) ret A {
    return p.fill(source);
}

frame nested<T>(box: *Box<Box<T>>, v: Box<T>) ret Box<T> {
    return box.put(v);
}

frame main() ret int {
    local p: Pair<long, u8> = Pair<long, u8> { a: 0, b: 0 };
    local r: long = swapped<u8, long>(&p, 200, 5000000000);
    printf("%lld %lld %d\n", r, p.a, cast<int>(p.b));
    local d: double = rotated<double, long, u8>(&p, 1.5, 6000000000, 201);
    printf("%.1f %lld %d\n", d, p.a, cast<int>(p.b));
    d = inferred<double, long, u8>(&p, 2.5, 7000000000, 202);
    printf("%.1f %lld %d\n", d, p.a, cast<int>(p.b));
    local t: (long, double) = built<double, long, u8>(3.5, 8000000000, 203);
    printf("%lld %.1f\n", t.0, t.1);
    local n: Number = Number { v: 9000000000 };
    r = filled<Number, long, u8>(&p, &n);
    printf("%lld %lld\n", r, p.a);
    local box: Box<Box<int>> = Box<Box<int>> { v: Box<int> { v: 1 } };
    local inner: Box<int> = nested<int>(&box, Box<int> { v: 42 });
    printf("%d %d\n", inner.v, box.v.v);
    return 0;
}
