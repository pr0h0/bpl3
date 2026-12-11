import printf from "std/c.bpl";

# Type arguments on a struct variant, as on any other variant (BUG-895).
enum Either<A, B> {
    L(A),
    Both { a: A, b: B },
    None,
}
type Ints = Either<int, int>;
type Left<T> = Either<T, u8>;
frame mk<A, B>(a: A, b: B) ret Either<B, A> {
    return Either<B, A>.Both { a: b, b: a };
}
frame sum(e: Either<long, u8>) ret long {
    return match (e) {
        Either.L(v) => v,
        Either.Both { a: x, b: y } => x + cast<long>(y),
        Either.None => 0,
    };
}
frame main() ret int {
    printf("%lld\n", sum(mk<u8, long>(200, 5000000000)));
    printf("%lld\n", sum(Either<long, u8>.Both { a: 6000000000, b: 1 }));
    printf("%lld\n", sum(Left<long>.Both { a: 7000000000, b: 2 }));
    local i: Ints = Ints.Both { a: 1, b: 2 };
    printf("%d\n", i == Either<int, int>.Both { a: 1, b: 2 });
    return 0;
}
