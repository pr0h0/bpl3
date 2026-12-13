# bcrypt password hashes in the "$2y$<cost>$<salt+hash>" form PHP's
# password_hash() writes, computed with libxcrypt (libcrypt.so.1, loaded on
# first use) so they verify in PHP and the other way round.

import [Entropy] from "std/entropy.bpl";
import [Hmac] from "std/hmac.bpl";
import [String] from "std/string.bpl";
import free, malloc, memset, strlen, strncmp from "std/c.bpl";

extern dlopen(path: string, flags: int) ret *void;
extern dlsym(handle: *void, name: string) ret *void;

export [Bcrypt];

# libxcrypt's struct crypt_data size, the work area crypt_rn needs.
global BCRYPT_DATA_SIZE: int = 32768;
global BCRYPT_LIBRARY: *void = nullptr;
global BCRYPT_CRYPT_RN: Func<string>(string, string, *void, int);
global BCRYPT_GENSALT_RN: Func<string>(string, ulong, *u8, int, *u8, int);

struct Bcrypt {
    # Loads libcrypt.so.1 once. Throws when libxcrypt is not installed.
    frame load() {
        if (BCRYPT_LIBRARY != nullptr) {
            return;
        }
        local handle: *void = dlopen("libcrypt.so.1", 2);
        if (handle == nullptr) {
            throw "bcrypt requires libxcrypt (libcrypt.so.1)";
        }
        local crypt: *void = dlsym(handle, "crypt_rn");
        local gensalt: *void = dlsym(handle, "crypt_gensalt_rn");
        if ((crypt == nullptr) || (gensalt == nullptr)) {
            throw "bcrypt requires libxcrypt (libcrypt.so.1)";
        }
        BCRYPT_CRYPT_RN = cast<Func<string>(string, string, *void, int)>(crypt);
        BCRYPT_GENSALT_RN = cast<Func<string>(string, ulong, *u8, int, *u8, int)>(gensalt);
        BCRYPT_LIBRARY = handle;
    }

    # crypt(3): `value` hashed with `setting` (a hash or salt string of any
    # scheme libxcrypt knows). Returns an owned String, or a null String
    # when the setting is rejected. The work area is wiped before it is
    # freed, since it held the value.
    frame crypt(value: string, setting: string) ret String {
        Bcrypt.load();
        local data: *void = malloc(cast<long>(BCRYPT_DATA_SIZE));
        if (data == nullptr) {
            throw "Out of memory";
        }
        local text: string = value;
        if (text == nullptr) {
            text = "";
        }
        local result: string = BCRYPT_CRYPT_RN(text, setting, data, BCRYPT_DATA_SIZE);
        local hashed: String = String.new(nullptr);
        if ((result != nullptr) && (result[0] != '*')) {
            hashed = String.new(result);
        }
        memset(data, 0, cast<long>(BCRYPT_DATA_SIZE));
        free(data);
        return hashed;
    }

    # A new "$2y$" hash of `password` at `cost` (4 to 31) with a random
    # 16-byte salt. Throws for another cost.
    frame hash(password: string, cost: int) ret String {
        if ((cost < 4) || (cost > 31)) {
            throw "bcrypt cost must be from 4 to 31";
        }
        Bcrypt.load();
        local salt: u8[16];
        Entropy.bytes(&salt[0], 16);
        local setting: u8[64];
        local made: string = BCRYPT_GENSALT_RN("$2y$", cast<ulong>(cost), &salt[0], 16, &setting[0], 64);
        if (made == nullptr) {
            throw "bcrypt salt generation failed";
        }
        local hashed: String = Bcrypt.crypt(password, made);
        if (hashed.data == nullptr) {
            throw "bcrypt hashing failed";
        }
        return hashed;
    }

    # Whether `password` matches `hashed`: crypt(3) with the hash as its
    # setting, compared in constant time. Any crypt(3) scheme libxcrypt
    # knows is accepted, as PHP's password_verify() falls back to crypt().
    frame verify(password: string, hashed: string) ret bool {
        if ((hashed == nullptr) || (hashed[0] == 0)) {
            return false;
        }
        local computed: String = Bcrypt.crypt(password, hashed);
        if (computed.data == nullptr) {
            return false;
        }
        local length: long = strlen(hashed);
        local same: bool = (cast<long>(computed.length) == length) && Hmac.equal(cast<*u8>(computed.data), cast<*u8>(hashed), length);
        computed.destroy();
        return same;
    }

    # Whether `hashed` is a 60-character "$2a$", "$2b$" or "$2y$" hash.
    frame isHash(hashed: string) ret bool {
        if ((hashed == nullptr) || (strlen(hashed) != 60)) {
            return false;
        }
        return ((strncmp(hashed, "$2a$", 4) == 0) || (strncmp(hashed, "$2b$", 4) == 0) || (strncmp(hashed, "$2y$", 4) == 0)) && (Bcrypt.cost(hashed) >= 0);
    }

    # The cost of a "$2a$", "$2b$" or "$2y$" hash, or -1.
    frame cost(hashed: string) ret int {
        if ((hashed == nullptr) || (strncmp(hashed, "$2", 2) != 0) || ((hashed[2] != 'a') && (hashed[2] != 'b') && (hashed[2] != 'y')) || (hashed[3] != '$')) {
            return -1;
        }
        local cost: int = 0;
        local i: int = 4;
        loop ((hashed[i] >= '0') && (hashed[i] <= '9')) {
            cost = (cost * 10) + cast<int>(hashed[i] - '0');
            i = i + 1;
            if (i > 6) {
                return -1;
            }
        }
        if ((i == 4) || (hashed[i] != '$')) {
            return -1;
        }
        return cost;
    }

    # Whether `hashed` is not a bcrypt hash at `cost`.
    frame needsRehash(hashed: string, cost: int) ret bool {
        return !Bcrypt.isHash(hashed) || (Bcrypt.cost(hashed) != cost);
    }
}
