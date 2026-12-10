# Laravel's hashing (Illuminate\Hashing): the Hash facade over the bcrypt,
# argon and argon2id drivers, configured from config/hashing.php
# (hashing.driver, hashing.bcrypt.rounds, verify and limit,
# hashing.argon.memory, time, threads and verify) or HASH_DRIVER,
# BCRYPT_ROUNDS, HASH_VERIFY, BCRYPT_LIMIT, ARGON_MEMORY, ARGON_TIME and
# ARGON_THREADS. Hashes are PHP's password_hash() strings: bcrypt
# ("$2y$12$...") computed with libcrypt (libcrypt.so.1) and Argon2
# ("$argon2id$v=19$m=65536,t=4,p=1$...") computed with libsodium
# (libsodium.so.23), both loaded on first use, so PHP and this module
# verify each other's hashes.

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
global HASH_SODIUM: *void = nullptr;
global HASH_SODIUM_STR: Func<int>(*u8, string, ulong, ulong, ulong, int);
global HASH_SODIUM_VERIFY: Func<int>(string, string, ulong);
# libsodium's crypto_pwhash_ALG_ARGON2I13 and ALG_ARGON2ID13.
global HASH_ALG_ARGON2I: int = 1;
global HASH_ALG_ARGON2ID: int = 2;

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

# Loads libsodium for the Argon2 drivers, as PHP's sodium extension
# provides them when PHP is built without libargon2.
frame hashSodium() {
    if (HASH_SODIUM != nullptr) {
        return;
    }
    local handle: *void = dlopen("libsodium.so.23", 2);
    if (handle == nullptr) {
        handle = dlopen("libsodium.so", 2);
    }
    if (handle == nullptr) {
        throw "Argon2 hashing not supported.";
    }
    local init: *void = dlsym(handle, "sodium_init");
    local str: *void = dlsym(handle, "crypto_pwhash_str_alg");
    local verify: *void = dlsym(handle, "crypto_pwhash_str_verify");
    if ((init == nullptr) || (str == nullptr) || (verify == nullptr)) {
        throw "Argon2 hashing not supported.";
    }
    local initialize: Func<int>() = cast<Func<int>()>(init);
    if (initialize() < 0) {
        throw "Argon2 hashing not supported.";
    }
    HASH_SODIUM_STR = cast<Func<int>(*u8, string, ulong, ulong, ulong, int)>(str);
    HASH_SODIUM_VERIFY = cast<Func<int>(string, string, ulong)>(verify);
    HASH_SODIUM = handle;
}

# True when `hashed` names an Argon2 algorithm ("$argon2i$" or
# "$argon2id$"), which password_verify() checks with libsodium.
frame hashIsArgon(hashed: string) ret bool {
    return (strncmp(hashed, "$argon2i$", 9) == 0) || (strncmp(hashed, "$argon2id$", 10) == 0);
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

# password_get_info(): PHP identifies a hash by the name between its
# first two "$" signs: "2y" (bcrypt, which must be 60 characters),
# "argon2i" or "argon2id"; anything else is the unknown algorithm.
struct HashInfo {
    # "2y", "argon2i", "argon2id", or nullptr.
    algo: string,
    # "bcrypt", "argon2i", "argon2id" or "unknown".
    algoName: string,
    # The bcrypt cost, or -1 when the hash is not bcrypt.
    cost: int,
    # The Argon2 memory_cost (KiB), time_cost and threads, or -1 when the
    # hash is not Argon2.
    memoryCost: int,
    timeCost: int,
    threads: int,
}

# Reads `prefix` then a decimal number at `*index`, as sscanf() does;
# false (leaving `*out`) when either is missing.
frame hashScanNumber(hashed: string, index: *long, prefix: string, out: *int) ret bool {
    local i: long = *index;
    local length: long = strlen(prefix);
    if (strncmp(&hashed[i], prefix, length) != 0) {
        return false;
    }
    i = i + length;
    local negative: bool = hashed[i] == '-';
    if (negative || (hashed[i] == '+')) {
        i = i + 1;
    }
    if ((hashed[i] < '0') || (hashed[i] > '9')) {
        return false;
    }
    local value: long = 0;
    loop ((hashed[i] >= '0') && (hashed[i] <= '9')) {
        if (value < 100000000000) {
            value = (value * 10) + cast<long>(hashed[i] - '0');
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

# PHP's Argon2 get_info: sscanf("$argon2id$v=%ld$m=%ld,t=%ld,p=%ld")
# over the defaults memory_cost 65536, time_cost 4 and threads 1.
frame hashArgonInfo(hashed: string, algo: string) ret HashInfo {
    local info: HashInfo = HashInfo { algo: algo, algoName: algo, cost: -1, memoryCost: 65536, timeCost: 4, threads: 1 };
    local index: long = strlen(algo) + 2;
    local version: int = 0;
    if (hashScanNumber(hashed, &index, "v=", &version) && hashScanNumber(hashed, &index, "$m=", &info.memoryCost) && hashScanNumber(hashed, &index, ",t=", &info.timeCost)) {
        hashScanNumber(hashed, &index, ",p=", &info.threads);
    }
    return info;
}

frame hashInfo(hashed: string) ret HashInfo {
    local unknown: HashInfo = HashInfo { algo: nullptr, algoName: "unknown", cost: -1, memoryCost: -1, timeCost: -1, threads: -1 };
    if (hashed == nullptr) {
        return unknown;
    }
    if ((strlen(hashed) == 60) && (strncmp(hashed, "$2y$", 4) == 0)) {
        return HashInfo { algo: "2y", algoName: "bcrypt", cost: hashBcryptCost(hashed), memoryCost: -1, timeCost: -1, threads: -1 };
    }
    if (strncmp(hashed, "$argon2id$", 10) == 0) {
        return hashArgonInfo(hashed, "argon2id");
    }
    if (strncmp(hashed, "$argon2i$", 9) == 0) {
        return hashArgonInfo(hashed, "argon2i");
    }
    return unknown;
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

# A hashing driver: Laravel's BcryptHasher, ArgonHasher ("argon",
# Argon2i) or Argon2IdHasher ("argon2id"). The Argon2 drivers behave as
# PHP's sodium-backed password_hash(): only one thread is supported.
struct Hasher {
    driver: String,
    rounds: int,
    verifyAlgorithm: bool,
    # Longest value make() accepts, or 0 for no limit (bcrypt only).
    limit: int,
    # Argon2 memory cost in KiB, time cost and threads.
    memory: int,
    time: int,
    threads: int,

    # BcryptHasher with `rounds` (Laravel's default is 12), no algorithm
    # check and no limit.
    frame bcrypt(rounds: int) ret Hasher {
        return Hasher { driver: String.new("bcrypt"), rounds: rounds, verifyAlgorithm: false, limit: 0, memory: 1024, time: 2, threads: 1 };
    }

    # ArgonHasher (Argon2i) with the given memory (KiB), time and threads,
    # and no algorithm check.
    frame argon(memory: int, time: int, threads: int) ret Hasher {
        return Hasher { driver: String.new("argon"), rounds: 12, verifyAlgorithm: false, limit: 0, memory: memory, time: time, threads: threads };
    }

    # Argon2IdHasher with the given memory (KiB), time and threads, and no
    # algorithm check.
    frame argon2id(memory: int, time: int, threads: int) ret Hasher {
        return Hasher { driver: String.new("argon2id"), rounds: 12, verifyAlgorithm: false, limit: 0, memory: memory, time: time, threads: threads };
    }

    # HashManager's default driver from config/hashing.php. Bcrypt uses
    # the hashing.bcrypt options (12 rounds, verify on, no limit), the
    # Argon2 drivers the hashing.argon options, falling back to
    # ArgonHasher's own defaults (1024 KiB, time 2, 2 threads, verify on)
    # for missing keys.
    frame fromConfig() ret Hasher {
        local driver: string = configTextOr("hashing.driver", "HASH_DRIVER", "bcrypt");
        if (strcmp(driver, "bcrypt") == 0) {
            return Hasher { driver: String.new(driver), rounds: hashConfigInt("hashing.bcrypt.rounds", "BCRYPT_ROUNDS", 12), verifyAlgorithm: hashConfigBool("hashing.bcrypt.verify", "HASH_VERIFY", true), limit: hashConfigInt("hashing.bcrypt.limit", "BCRYPT_LIMIT", 0), memory: 1024, time: 2, threads: 1 };
        }
        if ((strcmp(driver, "argon") == 0) || (strcmp(driver, "argon2id") == 0)) {
            return Hasher { driver: String.new(driver), rounds: 12, verifyAlgorithm: hashConfigBool("hashing.argon.verify", "HASH_VERIFY", true), limit: 0, memory: hashConfigInt("hashing.argon.memory", "ARGON_MEMORY", 1024), time: hashConfigInt("hashing.argon.time", "ARGON_TIME", 2), threads: hashConfigInt("hashing.argon.threads", "ARGON_THREADS", 2) };
        }
        local message: StringBuilder = StringBuilder.new(64);
        message.append("Driver [");
        message.append(driver);
        message.append("] not supported.");
        hashRaise(&message);
        return Hasher.bcrypt(12);
    }

    frame destroy(this: *Hasher) {
        this.driver.destroy();
    }

    frame isBcrypt(this: *Hasher) ret bool {
        return strcmp(this.driver.toString(), "bcrypt") == 0;
    }

    # The password_get_info() algoName this driver produces.
    frame algorithmName(this: *Hasher) ret string {
        if (this.isBcrypt()) {
            return "bcrypt";
        }
        if (strcmp(this.driver.toString(), "argon") == 0) {
            return "argon2i";
        }
        return "argon2id";
    }

    # Hash::make(): password_hash() with a random salt. Bcrypt uses the
    # cost `rounds`; Argon2 the memory_cost, time_cost and threads
    # options.
    frame make(this: *Hasher, value: string) ret String {
        local text: string = value;
        if (text == nullptr) {
            text = "";
        }
        if (!this.isBcrypt()) {
            return this.makeArgon(text);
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

    # password_hash($value, PASSWORD_ARGON2I/ID, [...]) through the sodium
    # extension: its option checks and messages, then
    # crypto_pwhash_str_alg with memory * 1024 bytes and `time` passes.
    frame makeArgon(this: *Hasher, text: string) ret String {
        # crypto_pwhash_MEMLIMIT_MIN is 8192 bytes, OPSLIMIT_MIN is 1.
        if (this.memory < 8) {
            throw "Memory cost is outside of allowed memory range";
        }
        if (this.time < 1) {
            throw "Time cost is outside of allowed time range";
        }
        if (this.threads != 1) {
            throw "A thread value other than 1 is not supported by this implementation";
        }
        hashSodium();
        local algorithm: int = HASH_ALG_ARGON2ID;
        if (strcmp(this.driver.toString(), "argon") == 0) {
            algorithm = HASH_ALG_ARGON2I;
        }
        local out: u8[128];
        local status: int = HASH_SODIUM_STR(&out[0], text, cast<ulong>(strlen(text)), cast<ulong>(this.time), cast<ulong>(this.memory) * cast<ulong>(1024), algorithm);
        if (status != 0) {
            throw "Argon2 hashing not supported.";
        }
        return String.new(cast<string>(&out[0]));
    }

    # Hash::check(): false for an empty hash; with verify on, a hash of
    # another algorithm throws "This password does not use the Bcrypt
    # algorithm." (or Argon2i, Argon2id); otherwise password_verify().
    frame check(this: *Hasher, value: string, hashed: string) ret bool {
        if ((hashed == nullptr) || (hashed[0] == 0)) {
            return false;
        }
        if (this.verifyAlgorithm && (strcmp(hashInfo(hashed).algoName, this.algorithmName()) != 0)) {
            if (this.isBcrypt()) {
                throw "This password does not use the Bcrypt algorithm.";
            }
            if (strcmp(this.driver.toString(), "argon") == 0) {
                throw "This password does not use the Argon2i algorithm.";
            }
            throw "This password does not use the Argon2id algorithm.";
        }
        return Hash.verify(value, hashed);
    }

    # Hash::needsRehash(): password_needs_rehash(): true when `hashed` is
    # another algorithm or was made with other options.
    frame needsRehash(this: *Hasher, hashed: string) ret bool {
        local info: HashInfo = hashInfo(hashed);
        if (strcmp(info.algoName, this.algorithmName()) != 0) {
            return true;
        }
        if (this.isBcrypt()) {
            return info.cost != this.rounds;
        }
        return (info.memoryCost != this.memory) || (info.timeCost != this.time) || (info.threads != this.threads);
    }

    # Hash::verifyConfiguration(): a hash of this driver's algorithm whose
    # cost (bcrypt) or memory, time and threads (Argon2) do not exceed
    # this hasher's.
    frame verifyConfiguration(this: *Hasher, hashed: string) ret bool {
        local info: HashInfo = hashInfo(hashed);
        if (strcmp(info.algoName, this.algorithmName()) != 0) {
            return false;
        }
        if (this.isBcrypt()) {
            return (info.cost >= 0) && (info.cost <= this.rounds);
        }
        return (info.memoryCost <= this.memory) && (info.timeCost <= this.time) && (info.threads <= this.threads);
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

    # ArgonHasher::setMemory, setTime and setThreads.
    frame setMemory(this: *Hasher, memory: int) ret *Hasher {
        this.memory = memory;
        return this;
    }

    frame setTime(this: *Hasher, time: int) ret *Hasher {
        this.time = time;
        return this;
    }

    frame setThreads(this: *Hasher, threads: int) ret *Hasher {
        this.threads = threads;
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

    # password_verify(): Argon2 hashes are checked with libsodium's
    # crypto_pwhash_str_verify; anything else is crypt()ed with the hash
    # as its setting and compared in constant time, so any crypt(3)
    # scheme libcrypt knows is accepted, as PHP's crypt() fallback does.
    frame verify(value: string, hashed: string) ret bool {
        if ((hashed == nullptr) || (hashed[0] == 0)) {
            return false;
        }
        local text: string = value;
        if (text == nullptr) {
            text = "";
        }
        if (hashIsArgon(hashed)) {
            hashSodium();
            return HASH_SODIUM_VERIFY(hashed, text, cast<ulong>(strlen(text))) == 0;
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
