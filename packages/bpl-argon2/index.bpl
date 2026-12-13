# Argon2i and Argon2id password hashes in the PHC string form PHP's
# password_hash() writes ("$argon2id$v=19$m=65536,t=4,p=1$<salt>$<hash>"),
# computed with libsodium (libsodium.so.23, loaded on first use) so they
# verify in PHP and other Argon2 implementations, and the other way round.
# libsodium hashes with a single thread (lane).

import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import strlen, strncmp from "std/c.bpl";

extern dlopen(path: string, flags: int) ret *void;
extern dlsym(handle: *void, name: string) ret *void;

export [Argon2Variant];
export [Argon2Params];
export [Argon2];

enum Argon2Variant {
    Argon2i,
    Argon2id,
}

# Memory cost in KiB, time cost (passes) and threads (lanes).
struct Argon2Params {
    memory: int,
    time: int,
    threads: int,

    frame of(memory: int, time: int, threads: int) ret Argon2Params {
        return Argon2Params { memory: memory, time: time, threads: threads };
    }
}

global ARGON2_LIBRARY: *void = nullptr;
global ARGON2_STR_ALG: Func<int>(*u8, string, ulong, ulong, ulong, int);
global ARGON2_STR_VERIFY: Func<int>(string, string, ulong);

# Reads `prefix` and then a decimal number at `*index`; false (leaving
# `*out` unchanged) when either is missing.
frame argon2ScanNumber(encoded: string, index: *long, prefix: string, out: *int) ret bool {
    local i: long = *index;
    local length: long = strlen(prefix);
    if (strncmp(&encoded[i], prefix, length) != 0) {
        return false;
    }
    i = i + length;
    local negative: bool = encoded[i] == '-';
    if (negative || (encoded[i] == '+')) {
        i = i + 1;
    }
    if ((encoded[i] < '0') || (encoded[i] > '9')) {
        return false;
    }
    local value: long = 0;
    loop ((encoded[i] >= '0') && (encoded[i] <= '9')) {
        if (value < 100000000000) {
            value = (value * 10) + cast<long>(encoded[i] - '0');
        }
        i = i + 1;
    }
    if (negative) {
        value = -value;
    }
    if (value > 2147483647) {
        value = 2147483647;
    }
    if (value < -2147483647) {
        value = -2147483647;
    }
    *out = cast<int>(value);
    *index = i;
    return true;
}

struct Argon2 {
    # Loads libsodium once. Throws when it is not installed.
    frame load() {
        if (ARGON2_LIBRARY != nullptr) {
            return;
        }
        local handle: *void = dlopen("libsodium.so.23", 2);
        if (handle == nullptr) {
            handle = dlopen("libsodium.so", 2);
        }
        if (handle == nullptr) {
            throw "Argon2 requires libsodium (libsodium.so.23)";
        }
        local init: *void = dlsym(handle, "sodium_init");
        local str: *void = dlsym(handle, "crypto_pwhash_str_alg");
        local verify: *void = dlsym(handle, "crypto_pwhash_str_verify");
        if ((init == nullptr) || (str == nullptr) || (verify == nullptr)) {
            throw "Argon2 requires libsodium (libsodium.so.23)";
        }
        local initialize: Func<int>() = cast<Func<int>()>(init);
        if (initialize() < 0) {
            throw "libsodium could not be initialized";
        }
        ARGON2_STR_ALG = cast<Func<int>(*u8, string, ulong, ulong, ulong, int)>(str);
        ARGON2_STR_VERIFY = cast<Func<int>(string, string, ulong)>(verify);
        ARGON2_LIBRARY = handle;
    }

    # A new hash of `password` with a random 16-byte salt and a 32-byte
    # tag. Throws for a memory cost under 8 KiB, a time cost under 1 (3 for
    # Argon2i), a thread count other than 1, or a libsodium failure.
    frame hash(variant: Argon2Variant, password: string, params: Argon2Params) ret String {
        if (params.memory < 8) {
            throw "Argon2 memory cost must be at least 8 KiB";
        }
        if ((params.time < 1) || ((variant == Argon2Variant.Argon2i) && (params.time < 3))) {
            throw "Argon2 time cost is too low (Argon2id needs 1, Argon2i 3)";
        }
        if (params.threads != 1) {
            throw "libsodium's Argon2 supports exactly one thread";
        }
        Argon2.load();
        local text: string = password;
        if (text == nullptr) {
            text = "";
        }
        # crypto_pwhash_ALG_ARGON2I13 is 1, crypto_pwhash_ALG_ARGON2ID13 2.
        local algorithm: int = 2;
        if (variant == Argon2Variant.Argon2i) {
            algorithm = 1;
        }
        # crypto_pwhash_STRBYTES.
        local out: u8[128];
        if (ARGON2_STR_ALG(&out[0], text, cast<ulong>(strlen(text)), cast<ulong>(params.time), cast<ulong>(params.memory) * cast<ulong>(1024), algorithm) != 0) {
            throw "Argon2 hashing failed";
        }
        return String.new(cast<string>(&out[0]));
    }

    # Whether `password` matches an Argon2i or Argon2id hash. False for
    # anything else.
    frame verify(password: string, encoded: string) ret bool {
        if (!Argon2.variant(encoded).isSome()) {
            return false;
        }
        Argon2.load();
        local text: string = password;
        if (text == nullptr) {
            text = "";
        }
        return ARGON2_STR_VERIFY(encoded, text, cast<ulong>(strlen(text))) == 0;
    }

    # The variant named by a "$argon2i$" or "$argon2id$" prefix.
    frame variant(encoded: string) ret Option<Argon2Variant> {
        if (encoded == nullptr) {
            return Option<Argon2Variant>.None;
        }
        if (strncmp(encoded, "$argon2id$", 10) == 0) {
            return Option<Argon2Variant>.Some(Argon2Variant.Argon2id);
        }
        if (strncmp(encoded, "$argon2i$", 9) == 0) {
            return Option<Argon2Variant>.Some(Argon2Variant.Argon2i);
        }
        return Option<Argon2Variant>.None;
    }

    # The memory, time and threads of an encoded hash, read in order
    # ("v=..$m=..,t=..,p=.."); fields that cannot be read keep `defaults`,
    # as PHP's sscanf-based password_get_info() does.
    frame params(encoded: string, defaults: Argon2Params) ret Argon2Params {
        local result: Argon2Params = defaults;
        local found: Option<Argon2Variant> = Argon2.variant(encoded);
        if (!found.isSome()) {
            return result;
        }
        local index: long = 10;
        if (found.unwrap() == Argon2Variant.Argon2i) {
            index = 9;
        }
        local version: int = 0;
        if (argon2ScanNumber(encoded, &index, "v=", &version) && argon2ScanNumber(encoded, &index, "$m=", &result.memory) && argon2ScanNumber(encoded, &index, ",t=", &result.time)) {
            argon2ScanNumber(encoded, &index, ",p=", &result.threads);
        }
        return result;
    }

    # Whether `encoded` is not a `variant` hash with exactly `params`.
    frame needsRehash(encoded: string, variant: Argon2Variant, params: Argon2Params) ret bool {
        local found: Option<Argon2Variant> = Argon2.variant(encoded);
        if (!found.isSome() || (found.unwrap() != variant)) {
            return true;
        }
        local current: Argon2Params = Argon2.params(encoded, Argon2Params.of(-1, -1, -1));
        return (current.memory != params.memory) || (current.time != params.time) || (current.threads != params.threads);
    }
}
