# A declaration's initializer reads the binding its name had before the
# declaration, so a local shadowing an outer one can start from it (BUG-862).
# The name means the outer binding again after the block (BUG-869).
import printf from "std/c.bpl";

global count: int = 5;
global total: long = 5;

frame afterShadowing() {
    if (count > 0) {
        local (total: long, count: int) = (7, 9);
        printf("tuple %lld %d\n", total, count);
    }
    loop (local count: int = 0; count < 1; count = count + 1) {
        printf("loop %d\n", count);
    }
    if (count > 0) {
        defer {
            total = total + 1;
            count = count + 3;
        }
    }
    printf("globals %lld %d\n", total, count);
}

frame main() ret int {
    afterShadowing();
    count = 5;
    local value: int = 99;
    if (value > 0) {
        local value: int = value + 1;
        printf("inner %d\n", value);
    }
    printf("outer %d\n", value);
    local count: int = count * 2;
    printf("count %d\n", count);
    defer {
        local value: int = value + 2;
        printf("deferred %d\n", value);
    }
    value = 1;
    return 0;
}
