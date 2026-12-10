# Interpolated primitives whose types a syntax scan cannot see: method
# results, field reads, array elements and imported functions (BUG-860).
import [String] from "std/string.bpl";
import [Array] from "std/array.bpl";
import printf, strlen from "std/c.bpl";

struct Box<T> {
    value: T,

    frame size(this: *Box<T>) ret int {
        return 4;
    }
}

struct Point {
    x: int,
    y: int,
}

frame main() ret int {
    local box: Box<long> = Box<long> { value: 9 };
    local items: Array<int> = Array<int>.new(2);
    items.push(5);
    local point: Point = Point { x: 1, y: 2 };
    local numbers: int[] = [10, 20];
    local text: String = `size=${box.size()} value=${box.value} len=${items.len()} x=${point.x} n=${numbers[1]} strlen=${strlen("abc")}`;
    printf("%s\n", text.data);
    text.destroy();
    items.destroy();
    return 0;
}
