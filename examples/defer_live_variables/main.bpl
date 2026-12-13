# Deferred code works on the variables themselves, so it sees changes made
# after the defer statement and its writes reach them.
import printf from "std/c.bpl";

struct Buffer {
    length: int,

    frame push(this: *Buffer) {
        this.length = this.length + 1;
    }

    frame destroy(this: *Buffer) {
        printf("destroy length=%d\n", this.length);
    }
}

frame grow() {
    local buffer: Buffer = Buffer { length: 0 };
    defer buffer.destroy();
    buffer.push();
    buffer.push();
}

frame counted() ret int {
    local calls: int = 0;
    defer {
        calls = calls + 1;
        printf("calls=%d\n", calls);
    }
    calls = 10;
    return calls;
}

frame throwing(depth: int) {
    local state: int = 1;
    defer printf("unwind depth=%d state=%d\n", depth, state);
    state = depth * 100;
    if (depth == 2) {
        throw "stop";
    }
    throwing(depth + 1);
}

frame generic<T>(value: T) ret T {
    local current: T = value;
    defer printf("generic current=%d\n", cast<int>(current));
    current = current + value;
    return current;
}

frame parameter(value: int) {
    defer printf("parameter=%d\n", value);
    value = value * 2;
}

frame main() ret int {
    grow();
    printf("returned=%d\n", counted());
    try {
        throwing(1);
    } catch (message: string) {
        printf("caught %s\n", message);
    }
    loop (local i: int = 0; i < 2; i = i + 1) {
        local item: int = i;
        defer printf("loop item=%d\n", item);
        item = item + 10;
    }
    printf("generic=%d\n", generic<int>(4));
    parameter(3);
    local values: int[3] = [1, 2, 3];
    defer printf("values[2]=%d\n", values[2]);
    values[2] = 30;
    local run: Lambda<void>() = || {
        local inner: int = 1;
        defer printf("lambda inner=%d\n", inner);
        inner = 7;
    };
    run();
    return 0;
}
