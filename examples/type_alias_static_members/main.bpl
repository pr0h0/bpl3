import [Old], [Legacy] from "./counter.bpl";
import [Array] from "std/array.bpl";
import printf from "std/c.bpl";

type Local = Old;
type Ints = Array<int>;

frame main() ret int {
    local first: Old = Old.new(4);
    local second: Local = Local.new(10);
    local items: Ints = Ints.new(2);
    items.push(7);
    local shade: Legacy = Legacy.Dark(3);
    match (shade) {
        Legacy.Light => printf("light\n"),
        Legacy.Dark(level) => printf("dark %d\n", level),
    };
    printf("%d %d %d\n", first.bump(), second.bump(), items.get(0));
    items.destroy();
    return 0;
}
