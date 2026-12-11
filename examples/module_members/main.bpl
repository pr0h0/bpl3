# Types and functions of a module used by their qualified names as parents,
# constraints, generic calls, function values and inside lambdas.
import * as shapes from "./shapes.bpl";
extern printf(fmt: string, ...);

struct Holder {
    k: int,
    frame describe<T: shapes.Named>(this: *Holder, item: *T, tag: shapes.Tag<T>) {
        printf("%d %s %s\n", this.k, item.name(), shapes.label<T>(tag));
    }
}

frame main() ret int {
    # These structs are declared below, with parents from the module.
    local leaf: Leaf = Leaf { id: 4, extra: 5 };
    local parent: *shapes.Base = &leaf;
    printf("a %lld %d %d %d\n", leaf.id, leaf.extra, leaf.who(), parent.who());

    local pair: Pair<int> = Pair<int> { v: 6, n: 7, second: 8 };
    printf("b %d %lld %d\n", pair.get(), pair.n, pair.sum());

    local dog: Dog = Dog { age: 3 };
    local holder: Holder = Holder { k: 9 };
    holder.describe<Dog>(&dog, shapes.Tag<Dog>.Of(&dog));
    holder.describe<Dog>(&dog, shapes.Tag<Dog>.Empty);
    printf("c %s\n", nameOf<Dog>(&dog));

    local plain: Func<int>(int) = shapes.twice;
    local generic: Func<long>(long) = shapes.same<long>;
    printf("d %d %lld %lld\n", plain(2), generic(3), shapes.same<long>(6));

    local byInt: Func<string>(int) = shapes.kind;
    local byLong: Lambda<string>(long) = shapes.kind;
    local byType: Func<string>(long) = shapes.kind<long>;
    printf("e %s %s %s\n", byInt(1), byLong(1), byType(1));
    printf("f %s %s\n", shapes.kind(1), shapes.kind<int>(1));

    local offset: int = 100;
    local count: Lambda<long>(shapes.Base) = |base: shapes.Base| ret long {
        shapes.hits = shapes.hits + 1;
        return base.id + shapes.LIMIT + cast<long>(shapes.same<int>(offset));
    };
    printf("g %lld %lld", count(shapes.Base { id: 1 }), count(leaf));
    printf(" %d\n", shapes.hits);
    return 0;
}

frame nameOf<T: shapes.Named>(item: *T) ret string {
    return item.name();
}

struct Leaf: shapes.Base {
    extra: int,
    frame who(this: *Leaf) ret int {
        return 2;
    }
}

struct Pair<T>: shapes.Cell<T> {
    second: T,
    frame sum(this: *Pair<T>) ret T {
        return this.v + this.second;
    }
}

struct Dog: shapes.Named {
    age: int,
    frame name(this: *Dog) ret string {
        return "dog";
    }
}
