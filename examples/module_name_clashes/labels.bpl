import Described as ShapeDescribed, Item as ShapeItem from "./shapes.bpl";
spec Described<T> {
    frame label(this: *Self, x: T) ret T;
}
# A child may have its parent's name when the parent comes from elsewhere.
struct Item: ShapeItem, ShapeDescribed<int>, Described<long> {
    extra: int,
    frame describe(this: *Item, x: int) ret int {
        return this.area() + x;
    }
    frame label(this: *Item, x: long) ret long {
        return x * cast<long>(this.extra);
    }
}
enum Result<T> {
    Ok(T),
    Empty,
}
export [Described];
export [Item];
export [Result];
