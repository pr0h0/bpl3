# bpl-bcrypt

bcrypt password hashes in the `$2y$<cost>$...` form PHP's `password_hash()`
writes, so hashes move freely between BPL and PHP (or any other bcrypt
implementation). Hashing uses libxcrypt (`libcrypt.so.1`), loaded on first
use, so programs need no link flags.

```bpl
import [Bcrypt] from "bpl-bcrypt";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame main() ret int {
    local hashed: String = Bcrypt.hash("correct horse battery staple", 12);
    if (Bcrypt.verify("correct horse battery staple", hashed.data)) {
        printf("cost %d\n", Bcrypt.cost(hashed.data));
    }
    if (Bcrypt.needsRehash(hashed.data, 13)) {
        printf("rehash at the new cost on the next login\n");
    }
    hashed.destroy();
    return 0;
}
```

- `Bcrypt.hash(password, cost)` makes a `$2y$` hash with a random 16-byte
  salt. The cost must be 4 to 31; anything else throws.
- `Bcrypt.verify(password, hash)` runs `crypt(3)` with the hash as its setting
  and compares in constant time. As PHP's `password_verify()` falls back to
  `crypt()`, any scheme libxcrypt knows is accepted, including `$2a$`, `$2b$`
  and `$1$`. An empty or unrecognized hash returns false.
- `Bcrypt.cost(hash)` reads the cost of a `$2a$`, `$2b$` or `$2y$` hash (-1
  otherwise). `Bcrypt.isHash(hash)` checks for a 60-character bcrypt hash.
  `Bcrypt.needsRehash(hash, cost)` is true unless the hash is bcrypt at that
  cost.
- `Bcrypt.crypt(value, setting)` is `crypt(3)` itself and returns a null
  `String` when the setting is rejected. The work area holding the password
  is wiped before it is freed.

Requires Linux with libxcrypt (`libcrypt.so.1`), which glibc distributions
install by default.
