# Declarations that main.bpl reaches only through `import * as shapes`.
struct Base {
    id: long,
    frame who(this: *Base) ret int {
        return 1;
    }
}

struct Cell<T> {
    v: T,
    n: long,
    frame get(this: *Cell<T>) ret T {
        return this.v;
    }
}

spec Named {
    frame name(this: *Self) ret string;
}

# A constrained type inside a generic signature.
enum Tag<T: Named> {
    Of(*T),
    Empty,
}

frame label<T: Named>(tag: Tag<T>) ret string {
    return match (tag) {
        Tag.Of(value) => value.name(),
        Tag.Empty => "empty",
    };
}

global const LIMIT: long = 10;
global hits: int = 0;

frame twice(x: int) ret int {
    return x * 2;
}

frame same<T>(x: T) ret T {
    return x;
}

frame kind(_x: int) ret string {
    return "int";
}

frame kind(_x: long) ret string {
    return "long";
}

frame kind<T>(_x: T) ret string {
    return "generic";
}

export [Base];
export [Cell];
export [Named];
export [Tag];
export label;
export LIMIT;
export hits;
export twice;
export same;
export kind;
