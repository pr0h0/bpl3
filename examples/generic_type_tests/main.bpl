import printf from "std/c.bpl";

# Type tests and downcasts on generic structs, and the method tables of specs
# reached by several parents (BUG-884 to BUG-888).
spec Named<T> {
    frame id(this: *Self) ret T;
}

spec Counted<T>: Named<T> {
    frame count(this: *Self) ret int;
}

# Both parents lead to Named<T>, which has one entry.
spec Item<T>: Counted<T>, Named<T> {
    frame weight(this: *Self) ret int;
}

struct Base<T>: Item<T> {
    key: T,
    frame id(this: *Base<T>) ret T {
        return this.key;
    }
    frame count(this: *Base<T>) ret int {
        return 1;
    }
    frame weight(this: *Base<T>) ret int {
        return 10;
    }
}

struct Big<T>: Base<T> {
    extra: int,
    frame weight(this: *Big<T>) ret int {
        return this.extra;
    }
}

# No methods: the pair still records its type.
struct Plain<T> {
    v: T,
}

struct Kid<T>: Plain<T> {
    w: T,
}

struct Cell<T>: Named<long> {
    v: T,
    frame id(this: *Cell<T>) ret long {
        return cast<long>(this.v);
    }
}

frame isA<T>(item: *Item<int>) ret bool {
    return item is *T;
}

frame main() ret int {
    local base: Base<int> = Base<int> { key: 1 };
    local big: Big<int> = Big<int> { key: 2, extra: 30 };

    local item: *Item<int> = &big;
    printf("%d %d %d\n", item.id(), item.count(), item.weight());
    printf("%d %d %d\n", item is Big<int>, item is Base<int>, item is Big<uint>);
    printf("%d %d\n", isA<Big<int>>(item), isA<Base<int>>(item));
    printf("%d\n", (item as *Big<int>).extra);

    local up: *Base<int> = &big;
    local plain: *Base<int> = &base;
    printf("%d %d\n", up is *Big<int>, plain is *Big<int>);
    printf("%d %d\n", (up as *Big<int>) != nullptr, (plain as *Big<int>) != nullptr);
    # A conversion to the pointer's own type or a parent always succeeds.
    printf("%d %d\n", (up as *Base<int>).weight(), (&big as *Base<int>).weight());

    local kid: Kid<long> = Kid<long> { v: 4, w: 5 };
    local parent: *Plain<long> = &kid;
    printf("%d %lld\n", parent is *Kid<long>, (parent as *Kid<long>).w);

    # int and uint have the same size, but not the same conversion.
    local signed: Cell<int> = Cell<int> { v: -1 };
    local unsigned: Cell<uint> = Cell<uint> { v: cast<uint>(-1) };
    local a: *Named<long> = &signed;
    local b: *Named<long> = &unsigned;
    printf("%lld %lld\n", a.id(), b.id());
    return 0;
}
