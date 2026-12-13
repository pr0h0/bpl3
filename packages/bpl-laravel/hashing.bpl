# Laravel's hashing (Illuminate\Hashing): the Hash facade over the bcrypt,
# argon and argon2id drivers, configured from config/hashing.php
# (hashing.driver, hashing.bcrypt.rounds, verify and limit,
# hashing.argon.memory, time, threads and verify) or HASH_DRIVER,
# BCRYPT_ROUNDS, HASH_VERIFY, BCRYPT_LIMIT, ARGON_MEMORY, ARGON_TIME and
# ARGON_THREADS. Hashes are PHP's password_hash() strings: bcrypt
# ("$2y$12$...") from bpl-bcrypt and Argon2
# ("$argon2id$v=19$m=65536,t=4,p=1$...") from bpl-argon2, so PHP and this
# module verify each other's hashes. This module adds Laravel's drivers,
# configuration, PHP's option checks and messages, and password_get_info.

import configLookup, configTextOr from "./src/config_store.bpl";
import [JsonKind], [JsonValue] from "bpl-json";
import [Bcrypt] from "bpl-bcrypt";
import [Argon2], [Argon2Params], [Argon2Variant] from "bpl-argon2";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strlen, strncmp from "std/c.bpl";

export [Hasher];
export [HashInfo];
export [Hash];

# Messages with numbers in them; thrown strings must outlive the throw.
global HASH_ERROR: char[160];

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

frame hashInfo(hashed: string) ret HashInfo {
    local unknown: HashInfo = HashInfo { algo: nullptr, algoName: "unknown", cost: -1, memoryCost: -1, timeCost: -1, threads: -1 };
    if (hashed == nullptr) {
        return unknown;
    }
    if ((strlen(hashed) == 60) && (strncmp(hashed, "$2y$", 4) == 0)) {
        return HashInfo { algo: "2y", algoName: "bcrypt", cost: Bcrypt.cost(hashed), memoryCost: -1, timeCost: -1, threads: -1 };
    }
    local variant: Option<Argon2Variant> = Argon2.variant(hashed);
    if (!variant.isSome()) {
        return unknown;
    }
    local algo: string = "argon2id";
    if (variant.unwrap() == Argon2Variant.Argon2i) {
        algo = "argon2i";
    }
    # PHP's defaults for fields its sscanf cannot read.
    local params: Argon2Params = Argon2.params(hashed, Argon2Params.of(65536, 4, 1));
    return HashInfo { algo: algo, algoName: algo, cost: -1, memoryCost: params.memory, timeCost: params.time, threads: params.threads };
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
        try {
            return Bcrypt.hash(text, this.rounds);
        } catch {
            throw "Bcrypt hashing not supported.";
        }
        return String.new(nullptr);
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
        local variant: Argon2Variant = Argon2Variant.Argon2id;
        if (strcmp(this.driver.toString(), "argon") == 0) {
            variant = Argon2Variant.Argon2i;
        }
        try {
            return Argon2.hash(variant, text, Argon2Params.of(this.memory, this.time, this.threads));
        } catch {
            throw "Argon2 hashing not supported.";
        }
        return String.new(nullptr);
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

    # password_verify(): Argon2 hashes are checked by bpl-argon2; anything
    # else by bpl-bcrypt's crypt(3) comparison, which accepts any scheme
    # libxcrypt knows, as PHP's crypt() fallback does.
    frame verify(value: string, hashed: string) ret bool {
        if ((hashed == nullptr) || (hashed[0] == 0)) {
            return false;
        }
        local text: string = value;
        if (text == nullptr) {
            text = "";
        }
        if (Argon2.variant(hashed).isSome()) {
            return Argon2.verify(text, hashed);
        }
        return Bcrypt.verify(text, hashed);
    }
}
