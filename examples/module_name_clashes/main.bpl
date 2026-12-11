import printf from "std/c.bpl";
import * as shapes from "./shapes.bpl";
import Described as Labeled, Result as Maybe, [Item] from "./labels.bpl";
import Described as Drawn, Item as Base, Result as Parsed from "./shapes.bpl";

frame describe<T: Drawn<int>>(item: *T) ret int {
    return item.describe(1);
}
frame label<T: Labeled<long>>(item: *T) ret long {
    return item.label(4);
}
frame orElse<T>(value: Maybe<T>, fallback: T) ret T {
    return match (value) {
        Maybe.Ok(found) => found,
        Maybe.Empty => fallback,
    };
}
frame parsed(value: Parsed<int, Base>) ret int {
    return match (value) {
        Parsed.Ok(number) => number,
        Parsed.Err(item) => item.area(),
    };
}

frame main() ret int {
    local item: Item = Item { size: 3, extra: 10 };
    local base: *Base = &item;
    local drawn: *Drawn<int> = &item;
    local labeled: *shapes.Described<int> = drawn;
    printf("%d %d %d\n", base.area(), drawn.describe(2), labeled.describe(5));
    printf("%d %lld\n", describe<Item>(&item), label<Item>(&item));
    printf("%d\n", describe<Drawn<int>>(drawn));
    printf("%d %d\n", base is *Item, base is *shapes.Item);
    printf("%d %d\n", orElse<int>(Maybe<int>.Ok(7), 1), orElse<int>(Maybe<int>.Empty, 1));
    printf("%d %d\n", parsed(shapes.parse(6)), parsed(shapes.parse(-6)));

    # A module's generic struct in a literal.
    local box: shapes.Box<long> = shapes.Box<long> { value: 8 };
    printf("%lld %d\n", box.get(), shapes.Box<int> { value: 9 }.get());
    return 0;
}
