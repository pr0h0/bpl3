import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";
const skip = process.platform !== "linux" || !sqlitePath.includes("/");

const source = String.raw`import [SQLite] from "bpl-sqlite";
import [Console] from "bpl-laravel";
import [Cache], [CacheLock], [CacheCommands] from "bpl-laravel/cache";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import printf, strcmp from "std/c.bpl";

global NOW: long = 1700000000;

frame clock() ret long {
    return NOW;
}

frame connect() ret SQLite {
    return SQLite.open(":memory:");
}

frame show(label: string, value: Option<String>) {
    if (value.isSome()) {
        local text: String = value.unwrap();
        printf("%s: %s\n", label, text.data);
        text.destroy();
    } else {
        printf("%s: (none)\n", label);
    }
}

frame main(argc: int, argv: *string) ret int {
    if ((argc > 2) && (strcmp(argv[1], "artisan") == 0)) {
        local console: Console = Console.new("artisan");
        local commands: CacheCommands = CacheCommands.new(connect);
        commands.register(&console);
        local status: int = console.run(argc - 1, &argv[1]);
        console.destroy();
        return status;
    }
    local cache: Cache = Cache.file("unused");
    cache.destroy();
    try {
        cache = Cache.fromEnvironment(nullptr, argv[1]);
    } catch (error: string) {
        printf("%s\n", error);
        return 1;
    }
    cache.useClock(clock);
    printf("put=%d\n", cast<int>(cache.put("greeting", "hello", 60)));
    cache.forever("forever", "always");
    show("get", cache.get("greeting"));
    printf("has=%d missing=%d\n", cast<int>(cache.has("greeting")), cast<int>(cache.missing("nope")));
    printf("add existing=%d add new=%d\n", cast<int>(cache.add("greeting", "other", 60)), cast<int>(cache.add("fresh", "new", 300)));
    printf("increment=%d again=%d decrement=%d\n", cast<int>(cache.increment("visits", 1)), cast<int>(cache.increment("visits", 5)), cast<int>(cache.decrement("visits", 2)));
    cache.put("timed", "1", 100);
    printf("timed increment=%d\n", cast<int>(cache.increment("timed", 4)));
    NOW = NOW + 61;
    show("expired", cache.get("greeting"));
    show("timed later", cache.get("timed"));
    show("forever", cache.get("forever"));
    show("remember", Option<String>.Some(cache.remember("computed", 10, || ret String { return String.new("made"); })));
    show("remember cached", Option<String>.Some(cache.remember("computed", 10, || ret String { return String.new("again"); })));
    show("pull", cache.pull("fresh"));
    printf("forget=%d forget missing=%d\n", cast<int>(cache.forget("forever")), cast<int>(cache.forget("forever")));

    local lock: CacheLock = cache.lock("reports", 30);
    printf("lock=%d reenter=%d owned=%d\n", cast<int>(lock.get()), cast<int>(lock.get()), cast<int>(lock.isOwnedByCurrentProcess()));
    local other: CacheLock = cache.lock("reports", 30);
    printf("other=%d release other=%d\n", cast<int>(other.get()), cast<int>(other.release()));
    local restored: CacheLock = cache.restoreLock("reports", lock.owner());
    printf("restored owned=%d release=%d other now=%d\n", cast<int>(restored.isOwnedByCurrentProcess()), cast<int>(restored.release()), cast<int>(other.get()));
    NOW = NOW + 31;
    local late: CacheLock = cache.lock("reports", 0);
    printf("after expiry=%d\n", cast<int>(late.get()));
    late.forceRelease();
    late.destroy();
    restored.destroy();
    other.destroy();
    lock.destroy();
    cache.put("kept", "yes", 3600);
    cache.destroy();
    return 0;
}
`;

function sha1(text: string) {
  return createHash("sha1").update(text).digest("hex");
}

function itemPath(root: string, key: string) {
  const hash = sha1(key);
  return join(root, hash.slice(0, 2), hash.slice(2, 4), hash);
}

test.skipIf(skip)(
  "Laravel file cache store keeps FileStore's layout, expiry and locks",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-file-cache-"));
    try {
      const exe = buildNative(source, out, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const app = join(out, "app");
      mkdirSync(app);
      const env = {
        ...process.env,
        CACHE_STORE: "file",
        ASAN_OPTIONS: "detect_leaks=0",
      };
      const result = spawnSync(exe, [app], { cwd: app, encoding: "utf8", env });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(
        [
          "put=1",
          "get: hello",
          "has=1 missing=1",
          "add existing=0 add new=1",
          "increment=1 again=6 decrement=4",
          "timed increment=5",
          "expired: (none)",
          "timed later: 5",
          "forever: always",
          "remember: made",
          "remember cached: made",
          "pull: new",
          "forget=1 forget missing=0",
          "lock=1 reenter=0 owned=1",
          "other=0 release other=0",
          "restored owned=1 release=1 other now=1",
          "after expiry=1",
          "",
        ].join("\n"),
      );
      const root = join(app, "storage", "framework", "cache", "data");
      // FileStore's layout, with JSON values as in Laravel's Go and Rust
      // ports.
      expect(readFileSync(itemPath(root, "kept"), "utf8")).toBe(
        `${1700000000 + 61 + 31 + 3600}"yes"`,
      );
      expect(readFileSync(itemPath(root, "visits"), "utf8")).toBe(
        "99999999994",
      );
      expect(readFileSync(itemPath(root, "timed"), "utf8")).toBe(
        `${1700000000 + 100}5`,
      );
      expect(existsSync(itemPath(root, "greeting"))).toBe(false);
      expect(existsSync(itemPath(root, "reports"))).toBe(false);

      const forget = spawnSync(exe, ["artisan", "cache:forget", "kept"], {
        cwd: app,
        encoding: "utf8",
        env,
      });
      expect(forget.stdout).toBe(
        "The [kept] key has been removed from the cache.\n",
      );
      expect(existsSync(itemPath(root, "kept"))).toBe(false);
      expect(readdirSync(root).length).toBeGreaterThan(0);
      const clear = spawnSync(exe, ["artisan", "cache:clear"], {
        cwd: app,
        encoding: "utf8",
        env,
      });
      expect(clear.status).toBe(0);
      expect(clear.stdout).toBe("Application cache cleared successfully.\n");
      expect(readdirSync(root)).toEqual([]);

      const unsupported = spawnSync(exe, [app], {
        cwd: app,
        encoding: "utf8",
        env: { ...env, CACHE_STORE: "redis" },
      });
      expect(unsupported.status).not.toBe(0);
      expect(unsupported.stderr + unsupported.stdout).toContain(
        "Unsupported cache store: use database, file or array",
      );
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  240_000,
);
