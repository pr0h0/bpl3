# `*T` converted to a `*Spec` inside generic code, and specs and spec aliases
# used as type arguments.
extern printf(fmt: string, ...);

spec Scored {
    frame score(this: *Self) ret int;
}

type Rated = Scored;

struct Plain: Scored {
    n: int,
    frame score(this: *Plain) ret int {
        return this.n;
    }
}

struct Boxed<T>: Scored {
    v: T,
    frame score(this: *Boxed<T>) ret int {
        return cast<int>(this.v) + 1;
    }
}

struct Field {
    item: *Scored,
}

global kept: *Scored;

frame direct(item: *Scored) ret int {
    return item.score();
}

frame viaLocal<T: Scored>(item: *T) ret int {
    local scored: *Scored = item;
    return scored.score();
}

frame viaArgument<T: Scored>(item: *T) ret int {
    return direct(item);
}

frame viaReturn<T: Scored>(item: *T) ret *Scored {
    return item;
}

frame viaStorage<T: Scored>(item: *T) ret int {
    kept = item;
    local field: Field = Field { item: item };
    local items: *Scored[2] = [item, cast<*Scored>(item)];
    return kept.score() + field.item.score() + items[0].score() + items[1].score();
}

frame viaCapture<T: Scored>(item: *T) ret Lambda<int>() {
    return || ret int {
        return direct(item) + item.score();
    };
}

struct Wrapper<T: Scored> {
    item: *T,
    frame twice(this: *Wrapper<T>) ret int {
        local scored: *Scored = this.item;
        return scored.score() + this.item.score();
    }
}

frame compare<T: Scored>(a: *T, b: *T) ret int {
    if (a == nullptr) {
        return 0;
    }
    return a == b ? 1 : 2;
}

frame swap<T>(a: **T, b: **T) {
    local held: *T = *a;
    *a = *b;
    *b = held;
}

frame report<T: Scored>(name: string, item: *T) {
    printf("%s %d %d %d", name, viaLocal<T>(item), viaArgument<T>(item), viaReturn<T>(item).score());
    printf(" %d %d", viaStorage<T>(item), viaCapture<T>(item)());
    printf(" %d %d\n", Wrapper<T> { item: item }.twice(), compare<T>(item, item));
}

frame main() ret int {
    local plain: Plain = Plain { n: 4 };
    local boxed: Boxed<long> = Boxed<long> { v: 6 };
    report<Plain>("struct", &plain);
    report<Boxed<long>>("generic", &boxed);

    # The type argument is the spec itself, also through its alias.
    local first: *Scored = &plain;
    local second: *Rated = &boxed;
    report<Scored>("spec", first);
    report<Rated>("alias", second);
    swap<Scored>(&first, &second);
    printf("swap %d %d\n", first.score(), second.score());
    printf("compare %d %d\n", compare<Scored>(first, second), compare<Scored>(nullptr, second));
    return 0;
}
