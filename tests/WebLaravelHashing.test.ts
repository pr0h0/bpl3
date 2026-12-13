import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's Hash facade and BcryptHasher over libcrypt: PHP-compatible
// "$2y$" hashes (Laravel's factory hash of "password" verifies),
// password_get_info, needsRehash against the configured rounds, the
// verify option rejecting other algorithms, password_verify's crypt()
// fallback, the limit option, invalid costs, and the Argon2 drivers over
// libsodium: their hashes verify with Bun.password (an independent Argon2
// implementation) and Bun's hashes verify here.
const source = String.raw`import printf, strcmp from "std/c.bpl";
import [String] from "std/string.bpl";
import [Hash], [Hasher], [HashInfo] from "bpl-laravel/hashing";

frame main() ret int {
    local hasher: Hasher = Hasher.bcrypt(4);
    local made: String = hasher.make("secret");
    local other: String = hasher.make("secret");
    printf("prefix=%.7s len=%d distinct=%d\n", made.data, made.length, cast<int>(strcmp(made.data, other.data) != 0));
    printf("check=%d wrong=%d\n", cast<int>(hasher.check("secret", made.data)), cast<int>(hasher.check("nope", made.data)));
    printf("rehash=%d rehash-default=%d\n", cast<int>(hasher.needsRehash(made.data)), cast<int>(Hash.needsRehash(made.data)));
    local factory: string = "$2y$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi";
    printf("factory=%d %d\n", cast<int>(Hash.check("password", factory)), cast<int>(Hash.check("Password", factory)));
    local info: HashInfo = Hash.info(factory);
    printf("info=%s %s %d\n", info.algo, info.algoName, info.cost);
    local unknown: HashInfo = Hash.info("plain");
    printf("unknown=%d %s %d\n", cast<int>(unknown.algo == nullptr), unknown.algoName, unknown.cost);
    printf("isHashed=%d %d verifyConfiguration=%d %d\n", cast<int>(Hash.isHashed(factory)), cast<int>(Hash.isHashed("plain")), cast<int>(hasher.verifyConfiguration(made.data)), cast<int>(hasher.verifyConfiguration(factory)));
    printf("empty=%d\n", cast<int>(Hash.check("x", "")));
    try {
        Hash.check("password", "$1$saltsalt$qjXMvbEw8oaL.CzflDtaK/");
    } catch (message: string) {
        printf("verify: %s\n", message);
    }
    local lax: Hasher = Hasher.bcrypt(4);
    printf("md5crypt=%d\n", cast<int>(lax.check("password", "$1$saltsalt$qjXMvbEw8oaL.CzflDtaK/")));
    lax.limit = 3;
    try {
        local _long: String = lax.make("toolong");
    } catch (message: string) {
        printf("limit: %s\n", message);
    }
    lax.limit = 0;
    lax.setRounds(32);
    try {
        local _bad: String = lax.make("x");
    } catch (message: string) {
        printf("cost: %s\n", message);
    }
    local configured: String = Hash.make("from env");
    printf("env=%.7s %d\n", configured.data, cast<int>(Hash.check("from env", configured.data)));
    configured.destroy();
    local id: Hasher = Hasher.argon2id(1024, 2, 1);
    local argonMade: String = id.make("secret");
    printf("argon2id=%.30s check=%d wrong=%d rehash=%d verifyConfiguration=%d\n", argonMade.data, cast<int>(id.check("secret", argonMade.data)), cast<int>(id.check("nope", argonMade.data)), cast<int>(id.needsRehash(argonMade.data)), cast<int>(id.verifyConfiguration(argonMade.data)));
    local argonInfo: HashInfo = id.info(argonMade.data);
    printf("argon info=%s %s %d m=%d t=%d p=%d\n", argonInfo.algo, argonInfo.algoName, argonInfo.cost, argonInfo.memoryCost, argonInfo.timeCost, argonInfo.threads);
    local i: Hasher = Hasher.argon(1024, 3, 1);
    local argonI: String = i.make("secret");
    printf("argon2i=%.29s check=%d cross-rehash=%d %d\n", argonI.data, cast<int>(i.check("secret", argonI.data)), cast<int>(i.needsRehash(argonMade.data)), cast<int>(id.needsRehash(argonI.data)));
    local bunId: string = "$argon2id$v=19$m=1024,t=2,p=1$w9Uf0pmvXkE/OyKFvAOLJbmiTYMeHy2SN4J4++vI0tk$j8KQZjmaVsiBUxl75IzGUJhzqf4qbf+VIXvgDMgUCNw";
    local bunI: string = "$argon2i$v=19$m=1024,t=3,p=1$hiWB4jpGE1GQLPhO8XfPnFxDHI5x46ATAnhcP8tKzB4$G4g2I00wXb4tMvbtnL4HKNHUGkXO46/662HB902BKWs";
    printf("bun=%d %d %d\n", cast<int>(Hash.verify("password", bunId)), cast<int>(Hash.verify("password", bunI)), cast<int>(Hash.verify("Password", bunI)));
    local odd: HashInfo = Hash.info("$argon2id$v=19$m=x");
    printf("odd=%s m=%d t=%d p=%d\n", odd.algoName, odd.memoryCost, odd.timeCost, odd.threads);
    id.verifyAlgorithm = true;
    try {
        id.check("secret", argonI.data);
    } catch (message: string) {
        printf("verify: %s\n", message);
    }
    i.verifyAlgorithm = true;
    try {
        i.check("password", factory);
    } catch (message: string) {
        printf("verify: %s\n", message);
    }
    printf("bcrypt-driver argon check=%d rehash=%d\n", cast<int>(hasher.check("secret", argonMade.data)), cast<int>(hasher.needsRehash(argonMade.data)));
    id.setThreads(2);
    try {
        local _threads: String = id.make("x");
    } catch (message: string) {
        printf("threads: %s\n", message);
    }
    id.setThreads(1).setMemory(4);
    try {
        local _memory: String = id.make("x");
    } catch (message: string) {
        printf("memory: %s\n", message);
    }
    id.setMemory(1024).setTime(0);
    try {
        local _time: String = id.make("x");
    } catch (message: string) {
        printf("time: %s\n", message);
    }
    i.setTime(1);
    try {
        local _passes: String = i.make("x");
    } catch (message: string) {
        printf("argon2i passes: %s\n", message);
    }
    argonI.destroy();
    i.destroy();
    argonMade.destroy();
    id.destroy();
    lax.destroy();
    other.destroy();
    made.destroy();
    hasher.destroy();
    return 0;
}
`;

// The configured driver's hash with check() and needsRehash(), or the
// error it throws.
const argon = String.raw`import printf from "std/c.bpl";
import [String] from "std/string.bpl";
import [Hash] from "bpl-laravel/hashing";

frame main() ret int {
    try {
        local made: String = Hash.make("x");
        printf("%s %d %d\n", made.data, cast<int>(Hash.check("x", made.data)), cast<int>(Hash.needsRehash(made.data)));
        made.destroy();
    } catch (message: string) {
        printf("%s\n", message);
    }
    return 0;
}
`;

test.skipIf(skip)(
  "bpl-laravel hashing: bcrypt hashes compatible with PHP's password_hash",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-hashing-"));
    try {
      const flags = ["--clang-flag=-fsanitize=address"];
      mkdirSync(join(dir, "main"));
      mkdirSync(join(dir, "argon"));
      const exe = buildNative(source, join(dir, "main"), flags);
      const env = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ASAN_OPTIONS: "detect_leaks=1",
        BCRYPT_ROUNDS: "5",
      };
      const result = spawnSync(exe, [], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env,
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(
        "prefix=$2y$04$ len=60 distinct=1\n" +
          "check=1 wrong=0\n" +
          "rehash=0 rehash-default=1\n" +
          "factory=1 0\n" +
          "info=2y bcrypt 10\n" +
          "unknown=1 unknown -1\n" +
          "isHashed=1 0 verifyConfiguration=1 0\n" +
          "empty=0\n" +
          "verify: This password does not use the Bcrypt algorithm.\n" +
          "md5crypt=1\n" +
          "limit: Value is too long to hash. Value must be less than 3 bytes.\n" +
          "cost: Bcrypt hashing not supported.\n" +
          "env=$2y$05$ 1\n" +
          "argon2id=$argon2id$v=19$m=1024,t=2,p=1$ check=1 wrong=0 rehash=0 verifyConfiguration=1\n" +
          "argon info=argon2id argon2id -1 m=1024 t=2 p=1\n" +
          "argon2i=$argon2i$v=19$m=1024,t=3,p=1$ check=1 cross-rehash=1 1\n" +
          "bun=1 1 0\n" +
          "odd=argon2id m=65536 t=4 p=1\n" +
          "verify: This password does not use the Argon2id algorithm.\n" +
          "verify: This password does not use the Argon2i algorithm.\n" +
          "bcrypt-driver argon check=1 rehash=1\n" +
          "threads: A thread value other than 1 is not supported by this implementation\n" +
          "memory: Memory cost is outside of allowed memory range\n" +
          "time: Time cost is outside of allowed time range\n" +
          "argon2i passes: Argon2 hashing not supported.\n",
      );
      const argonExe = buildNative(argon, join(dir, "argon"), flags);
      const runDriver = (extra: Record<string, string>): string =>
        spawnSync(argonExe, [], {
          cwd: dir,
          encoding: "utf8",
          timeout: 60_000,
          env: { ...env, ...extra },
        }).stdout;
      expect(runDriver({ HASH_DRIVER: "md5" })).toBe(
        "Driver [md5] not supported.\n",
      );
      // Without config, ArgonHasher's own defaults use two threads, which
      // libsodium (like PHP's sodium extension) does not support.
      expect(runDriver({ HASH_DRIVER: "argon2id" })).toBe(
        "A thread value other than 1 is not supported by this implementation\n",
      );
      const tuned = {
        ARGON_MEMORY: "2048",
        ARGON_TIME: "3",
        ARGON_THREADS: "1",
      };
      for (const [driver, algo] of [
        ["argon", "argon2i"],
        ["argon2id", "argon2id"],
      ] as const) {
        const output = runDriver({ ...tuned, HASH_DRIVER: driver });
        const prefix = `$${algo}$v=19$m=2048,t=3,p=1$`;
        expect(output.startsWith(prefix)).toBe(true);
        expect(output.endsWith(" 1 0\n")).toBe(true);
        const hash = output.split(" ")[0]!;
        const verify = spawnSync(
          process.execPath,
          [
            "-e",
            "process.stdout.write(String(Bun.password.verifySync('x', process.argv[1])))",
            hash,
          ],
          { encoding: "utf8", timeout: 60_000 },
        );
        expect(verify.stdout).toBe("true");
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
