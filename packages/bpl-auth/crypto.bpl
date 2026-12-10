import [String] from "std/string.bpl";
import [Entropy] from "std/entropy.bpl";
import [Sha256] from "std/sha256.bpl";
import [Hmac] from "std/hmac.bpl";
import [Argon2], [Argon2Params], [Argon2Variant] from "bpl-argon2";
export [AuthCrypto];
extern strlen(text: string) ret ulong;
# glibc 2.25+; unlike memset, the compiler never elides it.
extern explicit_bzero(data: *void, size: ulong);
struct AuthCrypto {
    # Loads libsodium (through bpl-argon2) so a missing library fails at
    # startup rather than on the first login.
    frame init() {
        Argon2.load();
    }
    # Argon2id with libsodium's interactive limits: 64 MiB, two passes.
    frame passwordHash(password: string) ret String {
        if ((password == nullptr) || (strlen(password) < 12) || (strlen(password) > 256)) {
            throw "Password must contain 12 to 256 bytes";
        }
        return Argon2.hash(Argon2Variant.Argon2id, password, Argon2Params.of(65536, 2, 1));
    }
    frame verify(encoded: string, password: string) ret bool {
        if ((encoded == nullptr) || (password == nullptr) || (strlen(password) > 256)) {
            return false;
        }
        return Argon2.verify(password, encoded);
    }
    frame hex(bytes: *u8) ret String {
        local out: char[65];
        local digits: string = "0123456789abcdef";
        loop (local i: int = 0; i < 32; i = i + 1) {
            out[i * 2] = digits[cast<int>(bytes[i]) / 16];
            out[(i * 2) + 1] = digits[cast<int>(bytes[i]) % 16];
        }
        out[64] = 0;
        return String.new(cast<string>(&out[0]));
    }
    frame token() ret String {
        local bytes: u8[32];
        Entropy.bytes(&bytes[0], 32);
        return AuthCrypto.hex(&bytes[0]);
    }
    frame tokenValid(value: string) ret bool {
        if ((value == nullptr) || (strlen(value) != 64)) {
            return false;
        }
        loop (local i: int = 0; i < 64; i = i + 1) {
            if (!(((value[i] >= '0') && (value[i] <= '9')) || ((value[i] >= 'a') && (value[i] <= 'f')))) {
                return false;
            }
        }
        return true;
    }
    frame digest(value: string) ret String {
        if (value == nullptr) {
            throw "Cannot digest a null token";
        }
        local bytes: u8[32];
        Sha256.digest(cast<*u8>(value), cast<long>(strlen(value)), &bytes[0]);
        return AuthCrypto.hex(&bytes[0]);
    }
    frame equalToken(a: string, b: string) ret bool {
        if (!AuthCrypto.tokenValid(a) || !AuthCrypto.tokenValid(b)) {
            return false;
        }
        return Hmac.equal(cast<*u8>(a), cast<*u8>(b), 64);
    }
    frame wipe(data: string, size: ulong) {
        if (data != nullptr) {
            explicit_bzero(cast<*void>(data), size);
        }
    }
}
