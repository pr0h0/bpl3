export [Counter];
export [Old];
export [Shade];
export [Legacy];

struct Counter {
    count: int,

    frame new(start: int) ret Counter {
        return Counter { count: start };
    }

    frame bump(this: *Counter) ret int {
        this.count = this.count + 1;
        return this.count;
    }
}

enum Shade {
    Light,
    Dark(int),
}

type Old = Counter;
type Legacy = Shade;
