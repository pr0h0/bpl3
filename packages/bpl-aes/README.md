# bpl-aes

AES-128 and AES-256 encryption in CBC mode (PKCS#7 padding) and GCM mode
(16-byte tag) over OpenSSL 3's EVP interface. `libcrypto.so.3` is loaded on
first use, as bpl-tls loads `libssl.so.3`, so programs need no link flags.
Output matches OpenSSL, Node's `crypto` and PHP's `openssl_encrypt`.

```bpl
import [Aes], [AesCipher] from "bpl-aes";
import [Entropy] from "std/entropy.bpl";
import printf, strlen from "std/c.bpl";

frame main() ret int {
    local cipher: AesCipher = Aes.parse("aes-256-gcm").unwrap();
    local key: u8[32];
    local iv: u8[12];
    Entropy.bytes(&key[0], cast<long>(Aes.keyLength(cipher)));
    Entropy.bytes(&iv[0], cast<long>(Aes.ivLength(cipher)));
    local message: string = "attack at dawn";
    local length: int = cast<int>(strlen(message));
    local sealed: u8[64];
    local tag: u8[16];
    local produced: int = Aes.encrypt(cipher, &key[0], &iv[0], cast<*u8>(message), length, &sealed[0], &tag[0]);
    local opened: u8[64];
    local restored: int = Aes.decrypt(cipher, &key[0], &iv[0], &sealed[0], produced, &opened[0], &tag[0]);
    printf("%d bytes back: %d\n", restored, cast<int>(restored == length));
    return 0;
}
```

- `Aes.parse(name)` accepts `aes-128-cbc`, `aes-256-cbc`, `aes-128-gcm` and
  `aes-256-gcm` in any case; `Aes.name(cipher)` returns the lowercase name.
- `Aes.keyLength(cipher)` is 16 or 32 bytes. `Aes.ivLength(cipher)` is 16 for
  CBC and 12 for GCM. `Aes.isAead(cipher)` is true for GCM.
- `Aes.encrypt(cipher, key, iv, data, length, out, tag)` writes the ciphertext
  to `out`, which needs room for `length + 16` bytes, and returns its length.
  GCM writes the 16-byte tag to `tag`; CBC ignores it, so it may be `nullptr`.
- `Aes.decrypt(...)` takes the same arguments and returns the plaintext length,
  or -1 when the CBC padding or the GCM tag does not verify. Treat -1 as a
  tampered or wrongly keyed message.
- Neither call authenticates CBC data. Add a MAC (for example HMAC-SHA256 from
  `std/hmac.bpl`, as Laravel's encrypter does) or use GCM.
- `Aes.load()` loads OpenSSL up front; the other calls load it on first use
  and throw when `libcrypto.so.3` is missing.

Requires OpenSSL 3 (`libcrypto.so.3`).
