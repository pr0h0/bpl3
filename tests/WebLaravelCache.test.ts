import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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

// Runs the same scenario on the array and database stores with a fake
// clock, then prints the stored database rows.
const probe = String.raw`import [Cache], [CacheLock] from "bpl-laravel/cache";
import [SQLite], [Statement] from "bpl-sqlite";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

global NOW: long = 1000;
global CALLS: int = 0;

frame fakeClock() ret long {
    return NOW;
}

frame show(cache: *Cache, key: string) {
    local value: Option<String> = cache.get(key);
    if (value.isSome()) {
        local text: String = value.unwrap();
        printf("%s=[%s]\n", key, text.toString());
        text.destroy();
    } else {
        printf("%s=null\n", key);
    }
}

frame compute() ret String {
    CALLS = CALLS + 1;
    return String.new("computed");
}

frame exercise(cache: *Cache) {
    cache.useClock(fakeClock);
    cache.put("a", "one", 60);
    show(cache, "a");
    printf("has=%d missing=%d\n", cast<int>(cache.has("a")), cast<int>(cache.missing("b")));
    printf("add existing=%d add new=%d\n", cast<int>(cache.add("a", "x", 60)), cast<int>(cache.add("b", "two", 10)));
    NOW = 1011;
    show(cache, "b");
    printf("add after expiry=%d\n", cast<int>(cache.add("b", "again", 10)));
    show(cache, "b");
    printf("inc=%ld inc=%ld dec=%ld\n", cache.increment("n", 1), cache.increment("n", 5), cache.decrement("n", 2));
    show(cache, "n");
    cache.put("s", "10", 60);
    printf("inc string=%ld\n", cache.increment("s", 1));
    local r1: String = cache.remember("r", 30, compute);
    local r2: String = cache.remember("r", 30, compute);
    printf("remember=%s,%s calls=%d\n", r1.toString(), r2.toString(), CALLS);
    r1.destroy();
    r2.destroy();
    local pulled: Option<String> = cache.pull("a");
    local p: String = pulled.unwrap();
    printf("pull=%s\n", p.toString());
    p.destroy();
    show(cache, "a");
    cache.put("z", "gone", 0);
    show(cache, "z");
    local fallback: String = cache.getOr("none", "default");
    printf("getOr=%s\n", fallback.toString());
    fallback.destroy();
    cache.forever("f", "keep");
    NOW = 1000 + 315359999;
    show(cache, "f");
    NOW = 1011;
    local lock: CacheLock = cache.lock("job", 5);
    local other: CacheLock = cache.lock("job", 5);
    printf("lock=%d other=%d reentrant=%d owned=%d\n", cast<int>(lock.get()), cast<int>(other.get()), cast<int>(lock.get()), cast<int>(lock.isOwnedByCurrentProcess()));
    local restored: CacheLock = cache.restoreLock("job", lock.owner());
    printf("restored owned=%d other release=%d\n", cast<int>(restored.isOwnedByCurrentProcess()), cast<int>(other.release()));
    NOW = 1017;
    printf("after expiry other=%d lock release=%d\n", cast<int>(other.get()), cast<int>(lock.release()));
    other.forceRelease();
    printf("free again=%d\n", cast<int>(lock.get()));
    lock.release();
    restored.destroy();
    other.destroy();
    lock.destroy();
    cache.flush();
    show(cache, "f");
}

frame main() ret int {
    local memory: Cache = Cache.array();
    exercise(&memory);
    memory.destroy();
    printf("--- database\n");
    local db: SQLite = SQLite.open(":memory:");
    Cache.install(&db);
    local prefix: String = Cache.defaultPrefix();
    printf("prefix=%s\n", prefix.toString());
    local cache: Cache = Cache.database(&db, prefix.toString());
    prefix.destroy();
    NOW = 1000;
    exercise(&cache);
    cache.put("x", "héllo \"q\"", 60);
    local row: Statement = db.prepare("SELECT key, value, expiration FROM cache");
    loop (row.step()) {
        printf("row %s %s %ld\n", row.text(0), row.text(1), row.integer(2));
    }
    row.close();
    cache.destroy();
    db.close();
    return 0;
}
`;

const scenario = (calls: number) =>
  `a=[one]
has=1 missing=1
add existing=0 add new=1
b=null
add after expiry=1
b=[again]
inc=1 inc=6 dec=4
n=[4]
inc string=11
remember=computed,computed calls=CALLS
pull=one
a=null
z=null
getOr=default
f=[keep]
lock=1 other=0 reentrant=1 owned=1
restored owned=1 other release=0
after expiry other=1 lock release=0
free again=1
f=null`.replace("CALLS", String(calls));

const consoleProbe = String.raw`
import [Console], [MakeCommands] from "bpl-laravel";
import [Cache], [CacheCommands], [CacheLock] from "bpl-laravel/cache";
import [SQLite] from "bpl-sqlite";
import [Env] from "std/env.bpl";
import [String] from "std/string.bpl";
import strcmp from "std/c.bpl";

frame connect() ret SQLite {
    return SQLite.open(Env.get("DB_DATABASE"));
}

frame main(argc: int, argv: *string) ret int {
    if ((argc == 2) && (strcmp(argv[1], "seed") == 0)) {
        local db: SQLite = connect();
        Cache.install(&db);
        local prefix: String = Cache.defaultPrefix();
        local cache: Cache = Cache.database(&db, prefix.toString());
        prefix.destroy();
        cache.forever("kept", "1");
        cache.put("dropped", "2", 60);
        local lock: CacheLock = cache.lock("held", 60);
        lock.get();
        lock.destroy();
        cache.destroy();
        db.close();
        return 0;
    }
    local console: Console = Console.new("artisan");
    local make: MakeCommands = MakeCommands.new(".");
    make.register(&console);
    local commands: CacheCommands = CacheCommands.new(connect);
    commands.register(&console);
    local code: int = console.run(argc, argv);
    console.destroy();
    return code;
}
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel cache repository, locks, cache table generator and commands",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-cache-"));
    try {
      const flags = ["--clang-flag=-l:libsqlite3.so.0"];
      const exe = buildNative(probe, dir, flags);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        env: { ...process.env, APP_NAME: "BPL Notes!", CACHE_PREFIX: "" },
        timeout: 10_000,
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      const [memory, database] = run.stdout.split("--- database\n");
      // The array store forgets nothing between remember calls; the
      // database store starts its own count from one.
      expect(memory!.trimEnd()).toBe(scenario(1));
      expect(database!.trimEnd()).toBe(
        "prefix=\n" + scenario(2) + '\nrow x s:10:"h\u00e9llo \"q\""; 1077',
      );
      // Without CACHE_PREFIX the prefix is the snake slug of APP_NAME.
      const named = spawnSync(exe, [], {
        encoding: "utf8",
        env: {
          ...process.env,
          APP_NAME: "BPL Notes!",
          CACHE_PREFIX: undefined,
        },
        timeout: 10_000,
      });
      expect(named.stdout).toContain("prefix=bpl_notes_cache_\n");
      expect(named.stdout).toContain("row bpl_notes_cache_x ");

      // make:cache-table, cache:forget and cache:clear
      const app = join(dir, "app");
      mkdirSync(join(app, "database", "migrations"), { recursive: true });
      const artisan = buildNative(consoleProbe, dir, flags);
      const env = {
        ...process.env,
        APP_NAME: "Demo",
        CACHE_PREFIX: undefined,
        DB_DATABASE: join(dir, "cache.sqlite"),
      };
      const cmd = (...args: string[]) =>
        spawnSync(artisan, args, {
          cwd: app,
          encoding: "utf8",
          env,
          timeout: 10_000,
        });
      const made = cmd("make:cache-table");
      expect(made.status, made.stdout + made.stderr).toBe(0);
      expect(made.stdout).toMatch(
        /^Migration \[database\/migrations\/\d{4}_\d{2}_\d{2}_\d{6}_create_cache_table\.bpl\] created successfully\.\n$/,
      );
      const [file] = readdirSync(join(app, "database", "migrations"));
      const migration = readFileSync(
        join(app, "database", "migrations", file!),
        "utf8",
      );
      expect(migration).toContain('table.string("key", 255).primary();');
      expect(migration).toContain('table.mediumText("value");');
      expect(migration).toContain('schema.create("cache_locks", cacheLocks);');
      expect(
        readFileSync(join(app, "database", "migrations.bpl"), "utf8"),
      ).toContain(
        `migrator.add("${file!.slice(0, -4)}", migration1.up, migration1.down);`,
      );
      const again = cmd("make:cache-table");
      expect(again.status).toBe(1);
      expect(again.stdout).toBe(
        "A create_cache_table migration already exists.\n",
      );
      expect(cmd("make:cache-table", "extra").status).toBe(2);

      expect(cmd("seed").status).toBe(0);
      const forgot = cmd("cache:forget", "dropped");
      expect(forgot.status).toBe(0);
      expect(forgot.stdout).toBe(
        "The [dropped] key has been removed from the cache.\n",
      );
      const db = new Database(env.DB_DATABASE, { readonly: true });
      const keys = () =>
        db.query("SELECT key, value FROM cache ORDER BY key").all() as {
          key: string;
          value: string;
        }[];
      expect(keys()).toEqual([{ key: "demo_cache_kept", value: 's:1:"1";' }]);
      const cleared = cmd("cache:clear");
      expect(cleared.status).toBe(0);
      expect(cleared.stdout).toBe("Application cache cleared successfully.\n");
      expect(keys()).toEqual([]);
      // Locks survive a flush, as with DatabaseStore::flush.
      expect(
        db.query("SELECT key FROM cache_locks").all() as { key: string }[],
      ).toEqual([{ key: "demo_cache_held" }]);
      db.close();
      expect(cmd("cache:forget").status).toBe(2);
      expect(cmd("cache:clear", "x").status).toBe(2);
      expect(existsSync(join(app, "database", "migrations.bpl"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  240_000,
);
