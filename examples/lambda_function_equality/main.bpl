import printf from "std/c.bpl";

frame base(x: int) {
    printf("base %d\n", x);
}

frame other(x: int) {
    printf("other %d\n", x);
}

frame main() ret int {
    local handler: Lambda<void>(int) = base;
    local raw: Func<void>(int) = other;
    local offset: int = 10;
    local closure: Lambda<void>(int) = |x: int| {
        printf("closure %d\n", x + offset);
    };
    printf("%d %d\n", handler == base, handler != base);
    printf("%d\n", handler == other);
    printf("%d\n", handler != raw);
    handler = raw;
    printf("%d %d\n", handler == other, handler == raw);
    printf("%d %d\n", closure == base, closure != raw);
    handler(1);
    closure(2);
    return 0;
}
