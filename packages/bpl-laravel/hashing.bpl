# Laravel's hashing (Illuminate\Hashing): the Hash facade over the bcrypt
# driver, configured from config/hashing.php (hashing.driver,
# hashing.bcrypt.rounds, verify and limit) or HASH_DRIVER, BCRYPT_ROUNDS,
# HASH_VERIFY and BCRYPT_LIMIT. Hashes are PHP's password_hash() bcrypt
# strings ("$2y$12$..."), computed with libcrypt (libcrypt.so.1, loaded on
# first use), so PHP and this module verify each other's hashes.

import configLookup, configTextOr from "./src/config_store.bpl";
import [JsonKind], [JsonValue] from "bpl-json";
import [Entropy] from "std/entropy.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, strcmp, strlen, strncmp from "std/c.bpl";

extern dlopen(path: string, flags: int) ret *void;
extern dlsym(handle: *void, name: string) ret *void;

export [Hasher];
export [HashInfo];
export [Hash];

# libxcrypt's struct crypt_data size, the work area crypt_rn needs.
global HASH_CRYPT_DATA_SIZE: int = 32768;
global HASH_LIBRARY: *void = nullptr;
global HASH_CRYPT_RN: Func<string>(string, string, *void, int);
global HASH_GENSALT_RN: Func<string>(string, ulong, *u8, int, *u8, int);
# Messages with numbers in them; thrown strings must outlive the throw.
global HASH_ERROR: char[160];

frame hashLibrary() {
    if (HASH_LIBRARY != nullptr) {
        return;
    }
    local handle: *void = dlopen("libcrypt.so.1", 2);
    if (handle == nullptr) {
        throw "Bcrypt hashing not supported.";
    }
    local crypt: *void = dlsym(handle, "crypt_rn");
    local gensalt: *void = dlsym(handle, "crypt_gensalt_rn");
    if ((crypt == nullptr) || (gensalt == nullptr)) {
        throw "Bcrypt hashing not supported.";
    }
    HASH_CRYPT_RN = cast<Func<string>(string, string, *void, int)>(crypt);
    HASH_GENSALT_RN = cast<Func<string>(string, ulong, *u8, int, *u8, int)>(gensalt);
    HASH_LIBRARY = handle;
}

# crypt(value, setting) as an owned String, or a null String when libcrypt
# rejects the setting.
frame hashCrypt(value: string, setting: string) ret String {
    hashLibrary();
    local data: *void = malloc(cast<long>(HASH_CRYPT_DATA_SIZE));
    if (data == nullptr) {
        throw "Out of memory";
    }
    local result: string = HASH_CRYPT_RN(value, setting, data, HASH_CRYPT_DATA_SIZE);
    local hashed: String = String.new(nullptr);
    if ((result != nullptr) && (result[0] != '*')) {
        hashed = String.new(result);
    }
    # The work area holds the password; clear it before freeing.
    local bytes: *u8 = cast<*u8>(data);
    loop (local i: int = 0; i < HASH_CRYPT_DATA_SIZE; i = i + 1) {
        bytes[i] = cast<u8>(0);
    }
    free(data);
    return hashed;
}

# Constant-time comparison of two strings of equal length.
frame hashEquals(left: string, right: string) ret bool {
    local length: long = strlen(left);
    if (length != strlen(right)) {
        return false;
    }
    local difference: int = 0;
    loop (local i: long = 0; i < length; i = i + 1) {
        difference = difference | (cast<int>(left[i]) ^ cast<int>(right[i]));
    }
    return difference == 0;
}

# The cost of a "$2y$NN$" hash, or -1.
frame hashBcryptCost(hashed: string) ret int {
    if ((hashed == nullptr) || (strncmp(hashed, "$2y$", 4) != 0)) {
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

# password_get_info(): PHP identifies bcrypt hashes as "$2y$" strings of
# 60 characters; anything else is the unknown algorithm.
struct HashInfo {
    # "2y" for bcrypt, or nullptr.
    algo: string,
    # "bcrypt" or "unknown".
    algoName: string,
    # The bcrypt cost, or -1 when there are no options.
    cost: int,
}

frame hashInfo(hashed: string) ret HashInfo {
    if ((hashed != nullptr) && (strlen(hashed) == 60) && (strncmp(hashed, "$2y", 3) == 0)) {
        return HashInfo { algo: "2y", algoName: "bcrypt", cost: hashBcryptCost(hashed) };
    }
    return HashInfo { algo: nullptr, algoName: "unknown", cost: -1 };
}

# The integer setting `key`, or `fallback` when it is missing or null.
frame hashConfigInt(key: string, variable: string, fallback: int) ret int {
    local text: string = configTextOr(key, variable, nullptr);
    if ((text == nullptr) || (text[0] == 0)) {
        return fallback;
    }
    local value: int = 0;
    local negative: bool = text[0] == '-';
    loop (local i: int = cast<int>(negative); text[i] != 0; i = i + 1) {
        if ((text[i] < '0') || (text[i] > '9')) {
            return fallback;
        }
        value = (value * 10) + cast<int>(text[i] - '0');
    }
    if (negative) {
        return -value;
    }
    return value;
}

frame hashConfigBool(key: string, variable: string, fallback: bool) ret bool {
    local value: *JsonValue = configLookup(key);
    if ((value != nullptr) && (value.kind == JsonKind.Bool)) {
        return value.boolean;
    }
    local text: string = configTextOr(key, variable, nullptr);
    if (text == nullptr) {
        return fallback;
    }
    return (strcmp(text, "true") == 0) || (strcmp(text, "(true)") == 0) || (strcmp(text, "1") == 0);
}

# A hashing driver: Laravel's BcryptHasher. The argon and argon2id drivers
# need libargon2 and are not available; using one throws Laravel's
# "Argon2 hashing not supported.".
struct Hasher {
    driver: String,
    rounds: int,
    verifyAlgorithm: bool,
    # Longest value make() accepts, or 0 for no limit.
    limit: int,

    # BcryptHasher with `rounds` (Laravel's default is 12), no algorithm
    # check and no limit.
    frame bcrypt(rounds: int) ret Hasher {
        return Hasher { driver: String.new("bcrypt"), rounds: rounds, verifyAlgorithm: false, limit: 0 };
    }

    # HashManager's default driver from config/hashing.php, with the
    # framework defaults: bcrypt, 12 rounds, verify on, no limit.
    frame fromConfig() ret Hasher {
        local driver: string = configTextOr("hashing.driver", "HASH_DRIVER", "bcrypt");
        if ((strcmp(driver, "bcrypt") != 0) && (strcmp(driver, "argon") != 0) && (strcmp(driver, "argon2id") != 0)) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Driver [");
            message.append(driver);
            message.append("] not supported.");
            hashRaise(&message);
        }
        return Hasher { driver: String.new(driver), rounds: hashConfigInt("hashing.bcrypt.rounds", "BCRYPT_ROUNDS", 12), verifyAlgorithm: hashConfigBool("hashing.bcrypt.verify", "HASH_VERIFY", true), limit: hashConfigInt("hashing.bcrypt.limit", "BCRYPT_LIMIT", 0) };
    }

    frame destroy(this: *Hasher) {
        this.driver.destroy();
    }

    frame requireBcrypt(this: *Hasher) {
        if (strcmp(this.driver.toString(), "bcrypt") != 0) {
            throw "Argon2 hashing not supported.";
        }
    }

    # Hash::make(): password_hash($value, PASSWORD_BCRYPT, ['cost' =>
    # rounds]) with a random salt.
    frame make(this: *Hasher, value: string) ret String {
        this.requireBcrypt();
        local text: string = value;
        if (text == nullptr) {
            text = "";
        }
        if ((this.limit > 0) && (strlen(text) > cast<long>(this.limit))) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Value is too long to hash. Value must be less than ");
            message.appendInt(this.limit);
            message.append(" bytes.");
            hashRaise(&message);
        }
        # PHP rejects costs outside 4..31 with a ValueError, which Laravel
        # reports as unsupported.
        if ((this.rounds < 4) || (this.rounds > 31)) {
            throw "Bcrypt hashing not supported.";
        }
        hashLibrary();
        local salt: u8[16];
        Entropy.bytes(&salt[0], 16);
        local setting: u8[64];
        local made: string = HASH_GENSALT_RN("$2y$", cast<ulong>(this.rounds), &salt[0], 16, &setting[0], 64);
        if (made == nullptr) {
            throw "Bcrypt hashing not supported.";
        }
        local hashed: String = hashCrypt(text, made);
        if (hashed.data == nullptr) {
            throw "Bcrypt hashing not supported.";
        }
        return hashed;
    }

    # Hash::check(): false for an empty hash; with verify on, a hash that
    # is not bcrypt throws "This password does not use the Bcrypt
    # algorithm."; otherwise password_verify().
    frame check(this: *Hasher, value: string, hashed: string) ret bool {
        if ((hashed == nullptr) || (hashed[0] == 0)) {
            return false;
        }
        this.requireBcrypt();
        if (this.verifyAlgorithm && (strcmp(hashInfo(hashed).algoName, "bcrypt") != 0)) {
            throw "This password does not use the Bcrypt algorithm.";
        }
        return Hash.verify(value, hashed);
    }

    # Hash::needsRehash(): true unless `hashed` is bcrypt at this cost.
    frame needsRehash(this: *Hasher, hashed: string) ret bool {
        local info: HashInfo = hashInfo(hashed);
        if (info.algo == nullptr) {
            return true;
        }
        return info.cost != this.rounds;
    }

    # Hash::verifyConfiguration(): a bcrypt hash whose cost does not
    # exceed this hasher's rounds.
    frame verifyConfiguration(this: *Hasher, hashed: string) ret bool {
        local info: HashInfo = hashInfo(hashed);
        return (strcmp(info.algoName, "bcrypt") == 0) && (info.cost >= 0) && (info.cost <= this.rounds);
    }

    # Hash::isHashed(): password_get_info() recognizes the algorithm.
    frame isHashed(this: *Hasher, value: string) ret bool {
        return hashInfo(value).algo != nullptr;
    }

    frame info(this: *Hasher, hashed: string) ret HashInfo {
        return hashInfo(hashed);
    }

    frame setRounds(this: *Hasher, rounds: int) ret *Hasher {
        this.rounds = rounds;
        return this;
    }
}

# Throws the builder's text (copied to HASH_ERROR) after destroying it.
frame hashRaise(message: *StringBuilder) {
    local text: string = message.toString();
    local length: long = strlen(text);
    if (length > 159) {
        length = 159;
    }
    loop (local i: long = 0; i < length; i = i + 1) {
        HASH_ERROR[i] = text[i];
    }
    HASH_ERROR[length] = cast<char>(0);
    message.destroy();
    throw cast<string>(&HASH_ERROR[0]);
}

# The Hash facade over the configured default driver, read on each call.
struct Hash {
    frame make(value: string) ret String {
        local hasher: Hasher = Hasher.fromConfig();
        local owner: *Hasher = &hasher;
        defer owner.destroy();
        return hasher.make(value);
    }

    frame check(value: string, hashed: string) ret bool {
        local hasher: Hasher = Hasher.fromConfig();
        local owner: *Hasher = &hasher;
        defer owner.destroy();
        return hasher.check(value, hashed);
    }

    frame needsRehash(hashed: string) ret bool {
        local hasher: Hasher = Hasher.fromConfig();
        local owner: *Hasher = &hasher;
        defer owner.destroy();
        return hasher.needsRehash(hashed);
    }

    frame isHashed(value: string) ret bool {
        return hashInfo(value).algo != nullptr;
    }

    frame info(hashed: string) ret HashInfo {
        return hashInfo(hashed);
    }

    # password_verify(): crypt() the value with the hash as its setting
    # and compare in constant time. Any crypt(3) scheme libcrypt knows is
    # accepted, as PHP's crypt() fallback does.
    frame verify(value: string, hashed: string) ret bool {
        if ((hashed == nullptr) || (hashed[0] == 0)) {
            return false;
        }
        local text: string = value;
        if (text == nullptr) {
            text = "";
        }
        local computed: String = hashCrypt(text, hashed);
        local computedOwner: *String = &computed;
        defer computedOwner.destroy();
        if (computed.data == nullptr) {
            return false;
        }
        return hashEquals(computed.data, hashed);
    }
}
