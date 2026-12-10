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
// fallback, the limit option, invalid costs, and the argon drivers.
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
    lax.destroy();
    other.destroy();
    made.destroy();
    hasher.destroy();
    return 0;
}
`;

const argon = String.raw`import printf from "std/c.bpl";
import [String] from "std/string.bpl";
import [Hash] from "bpl-laravel/hashing";

frame main() ret int {
    try {
        local _made: String = Hash.make("x");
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
          "env=$2y$05$ 1\n",
      );
      const argonExe = buildNative(argon, join(dir, "argon"), flags);
      for (const driver of ["argon", "argon2id", "md5"]) {
        const run = spawnSync(argonExe, [], {
          cwd: dir,
          encoding: "utf8",
          timeout: 60_000,
          env: { ...env, HASH_DRIVER: driver },
        });
        expect(run.stdout).toBe(
          driver === "md5"
            ? "Driver [md5] not supported.\n"
            : "Argon2 hashing not supported.\n",
        );
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
