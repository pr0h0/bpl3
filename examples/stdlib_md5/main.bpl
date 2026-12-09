import printf, free, malloc, memset from "std/c.bpl";
import [Md5] from "std/md5.bpl";

frame show(label: string, text: string) {
    local digest: string = Md5.hex(text);
    printf("%s %s\n", label, digest);
    free(cast<*void>(digest));
}

frame showRepeated(length: int) {
    # Lengths around 56 and 64 bytes exercise each padding path.
    local data: *u8 = cast<*u8>(malloc(cast<long>(length) + cast<long>(1)));
    memset(cast<*void>(data), 120, cast<long>(length));
    local digest: string = Md5.hexBytes(data, cast<long>(length));
    printf("x%d %s\n", length, digest);
    free(cast<*void>(digest));
    free(cast<*void>(data));
}

frame main() ret int {
    show("empty", "");
    show("abc", "abc");
    show("fox", "The quick brown fox jumps over the lazy dog");
    show("digits", "12345678901234567890123456789012345678901234567890123456789012345678901234567890");
    showRepeated(55);
    showRepeated(56);
    showRepeated(63);
    showRepeated(64);
    showRepeated(65);

    # Streaming in pieces gives the same digest as one call.
    local context: Md5 = Md5.new();
    context.update(cast<*u8>("The quick brown "), 16);
    context.update(cast<*u8>("fox jumps over the lazy dog"), 27);
    local raw: u8[16];
    context.finish(&raw[0]);
    printf("streamed ");
    loop (local i: int = 0; i < 16; i = i + 1) {
        printf("%02x", cast<int>(raw[i]));
    }
    printf("\n");
    return 0;
}
