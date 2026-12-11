struct Box<T> {
    value: T,
    frame make(value: T) ret Box<T> {
        return Box<T> { value: value };
    }
}

enum Outcome<T, E> {
    Ok(T),
    Failed { error: E, code: int },
    Pending,
}

type Holder<T> = Box<T>;
type Checked<T> = Outcome<T, string>;

export [Box];
export [Outcome];
export [Holder];
export [Checked];
