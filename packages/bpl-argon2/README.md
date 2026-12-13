# bpl-argon2

Argon2i and Argon2id password hashes in the PHC string form PHP's
`password_hash()` writes (`$argon2id$v=19$m=65536,t=4,p=1$<salt>$<hash>`), so
hashes move between BPL, PHP and other Argon2 implementations. Hashing uses
libsodium (`libsodium.so.23`), loaded on first use, so programs need no link
flags.

```bpl
import [Argon2], [Argon2Params], [Argon2Variant] from "bpl-argon2";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame main() ret int {
    local params: Argon2Params = Argon2Params.of(65536, 4, 1);
    local hashed: String = Argon2.hash(Argon2Variant.Argon2id, "correct horse battery staple", params);
    if (Argon2.verify("correct horse battery staple", hashed.data)) {
        local stored: Argon2Params = Argon2.params(hashed.data, params);
        printf("m=%d t=%d p=%d\n", stored.memory, stored.time, stored.threads);
    }
    if (Argon2.needsRehash(hashed.data, Argon2Variant.Argon2id, Argon2Params.of(131072, 4, 1))) {
        printf("rehash with the new memory cost on the next login\n");
    }
    hashed.destroy();
    return 0;
}
```

- `Argon2Params.of(memory, time, threads)` gives the memory cost in KiB, the
  time cost (passes) and the threads (lanes). PHP's defaults are 65536, 4
  and 1.
- `Argon2.hash(variant, password, params)` makes a hash with a random 16-byte
  salt and a 32-byte tag. It throws for a memory cost under 8 KiB, a time cost
  under 1 (under 3 for Argon2i, libsodium's minimum), or a thread count other
  than 1. libsodium hashes with a single lane, as PHP does when it uses
  libsodium instead of libargon2.
- `Argon2.verify(password, hash)` checks an Argon2i or Argon2id hash, including
  ones made with other salt lengths; it is false for anything else.
- `Argon2.variant(hash)` reads the `$argon2i$` or `$argon2id$` prefix.
  `Argon2.params(hash, defaults)` reads `v=..$m=..,t=..,p=..` in order and keeps
  `defaults` for fields it cannot read, as PHP's `password_get_info()` does.
  `Argon2.needsRehash(hash, variant, params)` is true unless the hash has that
  variant and exactly those parameters.

Requires libsodium (`libsodium.so.23` or `libsodium.so`).
