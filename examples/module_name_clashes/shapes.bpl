# Declares the same names as `labels.bpl`, with other meanings.
spec Described<T> {
    frame describe(this: *Self, x: T) ret T;
}
struct Item {
    size: int,
    frame area(this: *Item) ret int {
        return this.size * this.size;
    }
}
struct Box<T> {
    value: T,
    frame get(this: *Box<T>) ret T {
        return this.value;
    }
}
enum Result<T, E> {
    Ok(T),
    Err(E),
}
frame parse(x: int) ret Result<int, Item> {
    if (x < 0) {
        return Result<int, Item>.Err(Item { size: x });
    }
    return Result<int, Item>.Ok(x);
}
export [Described];
export [Item];
export [Box];
export [Result];
export parse;
