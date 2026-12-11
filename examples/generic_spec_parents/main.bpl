# Generic specs reached through other specs, parent structs and constraints.
extern printf(fmt: string, ...);

spec Getter<T> {
    frame val(this: *Self) ret T;
}

spec Pair<A, B> {
    frame first(this: *Self) ret A;
    frame second(this: *Self, x: A) ret B;
}

# The parent's type arguments swap the names of this spec's own.
spec Flip<A, B>: Pair<B, A> {
    frame flip(this: *Self, y: B) ret A;
}

spec Counted: Flip<int, long>, Getter<int> {
    frame count(this: *Self) ret int;
}

struct Base {
    id: int,
}

struct Box<T>: Base, Getter<T> {
    v: T,
    frame val(this: *Box<T>) ret T {
        return this.v;
    }
}

struct LongBox: Box<long> {
    extra: int,
}

struct Counter: Counted {
    n: int,
    frame first(this: *Counter) ret long {
        return 10;
    }
    frame second(this: *Counter, x: long) ret int {
        return this.n + cast<int>(x);
    }
    frame flip(this: *Counter, y: long) ret int {
        return cast<int>(y) * 2;
    }
    frame val(this: *Counter) ret int {
        return this.n;
    }
    frame count(this: *Counter) ret int {
        return 7;
    }
}

frame read<T, G: Getter<T>>(source: *G) ret T {
    return source.val();
}

frame readInt<G: Getter<int>>(source: *G) ret int {
    return read<int, G>(source);
}

frame chain<P: Pair<long, int>>(pair: *P) ret int {
    return pair.second(pair.first());
}

frame chainCounted<C: Counted>(item: *C) ret int {
    return chain<C>(item) + readInt<C>(item);
}

frame dispatch(pair: *Pair<long, int>) ret int {
    return pair.second(pair.first());
}

frame main() ret int {
    local box: Box<int> = Box<int> { id: 1, v: 5 };
    local long_box: LongBox = LongBox { id: 2, v: 6, extra: 0 };
    local counter: Counter = Counter { n: 1 };
    printf("%d %lld %d\n", readInt<Box<int>>(&box), read<long, LongBox>(&long_box), readInt<Counter>(&counter));
    printf("%d %d\n", chain<Counter>(&counter), chainCounted<Counter>(&counter));

    local counted: *Counted = &counter;
    local flipped: *Flip<int, long> = counted;
    local getter: *Getter<long> = &long_box;
    printf("%lld %d %d %d %d\n", counted.first(), counted.second(2), counted.flip(3), counted.val(), counted.count());
    printf("%d %d %lld\n", flipped.flip(4), dispatch(counted), getter.val());
    return 0;
}
