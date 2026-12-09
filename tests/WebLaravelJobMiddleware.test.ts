import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";

// WithoutOverlapping, RateLimited and ThrottlesExceptions job middleware,
// and MaxAttemptsExceeded for jobs that middleware keeps releasing.
const probe = String.raw`import [Queue], [JobOptions], [JobMiddleware], [Worker] from "bpl-laravel/queue";
import [Cache], [CacheLock], [Limit] from "bpl-laravel/cache";
import [SQLite], [Statement] from "bpl-sqlite";
import printf from "std/c.bpl";

global NOW: long = 1700000000;
global FLAKY: bool = true;

frame fakeClock() ret long {
    return NOW;
}

frame report(data: string) {
    printf("report %s\n", data);
}

frame backup(data: string) {
    printf("backup %s\n", data);
}

frame sync(data: string) {
    printf("sync %s\n", data);
    if (FLAKY) {
        throw "api down";
    }
}

frame backupLimit(data: string) ret Limit {
    local limit: Limit = Limit.perMinute(1);
    return limit.by(data);
}

frame dump(db: *SQLite) {
    local row: Statement = db.prepare("SELECT json_extract(payload, '$.job'), json_extract(payload, '$.data'), attempts, available_at - ? FROM jobs ORDER BY id");
    row.bindInt(1, NOW);
    loop (row.step()) {
        printf("  job %s %s attempts=%ld in=%ld\n", row.text(0), row.text(1), row.integer(2), row.integer(3));
    }
    row.close();
    local failed: Statement = db.prepare("SELECT json_extract(payload, '$.job'), exception FROM failed_jobs ORDER BY id");
    loop (failed.step()) {
        printf("  failed %s: %s\n", failed.text(0), failed.text(1));
    }
    failed.close();
    db.exec("DELETE FROM failed_jobs");
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    Queue.install(&db);
    Cache.install(&db);
    local cache: Cache = Cache.database(&db, "");
    cache.useClock(fakeClock);
    local queue: Queue = Queue.database(&db);
    queue.useClock(fakeClock);
    queue.useCache(&cache);
    queue.handleRaw("Report", report);
    queue.handleRaw("Backup", backup);
    queue.handleRaw("Sync", sync);
    local overlap: JobMiddleware = JobMiddleware.withoutOverlapping("daily");
    queue.middleware("Report", overlap.releaseAfter(30));
    local limited: JobMiddleware = JobMiddleware.rateLimited("backups");
    queue.middleware("Backup", limited);
    queue.rateLimiter("backups", backupLimit);
    local throttled: JobMiddleware = JobMiddleware.throttlesExceptions(2, 600);
    queue.middleware("Sync", throttled.backoff(1));
    local worker: Worker = Worker.new(&queue);
    worker.quiet = true;
    worker.tries = 0;

    # WithoutOverlapping: a held lock releases the job for 30 seconds.
    local held: CacheLock = cache.lock("laravel-queue-overlap:Report:daily", 0);
    printf("held=%d\n", cast<int>(held.get()));
    queue.push("Report", "first").destroy();
    printf("run=%d\n", cast<int>(worker.runOnce("default")));
    dump(&db);
    held.release();
    held.destroy();
    NOW = NOW + 30;
    printf("run=%d\n", cast<int>(worker.runOnce("default")));
    local locks: Statement = db.prepare("SELECT count(*) FROM cache_locks");
    locks.step();
    printf("locks after=%ld\n", locks.integer(0));
    locks.close();

    # RateLimited: one backup per minute per key.
    queue.push("Backup", "user-1").destroy();
    queue.push("Backup", "user-1").destroy();
    queue.push("Backup", "user-2").destroy();
    printf("processed=%d\n", worker.work("default", 3, 0, true));
    dump(&db);
    NOW = NOW + 63;
    printf("processed=%d\n", worker.work("default", 0, 0, true));

    # ThrottlesExceptions: exceptions release the job after the backoff;
    # after two the job waits for the window.
    queue.push("Sync", "orders").destroy();
    printf("run=%d\n", cast<int>(worker.runOnce("default")));
    dump(&db);
    NOW = NOW + 60;
    printf("run=%d\n", cast<int>(worker.runOnce("default")));
    dump(&db);
    NOW = NOW + 60;
    printf("run=%d\n", cast<int>(worker.runOnce("default")));
    dump(&db);
    FLAKY = false;
    NOW = NOW + 483;
    printf("run=%d\n", cast<int>(worker.runOnce("default")));
    dump(&db);

    # A job released past its tries fails with MaxAttemptsExceeded.
    local again: CacheLock = cache.lock("laravel-queue-overlap:Report:daily", 0);
    again.get();
    local once: JobOptions = JobOptions.defaults();
    once.tries = 1;
    queue.pushRaw("Report", "limited", &once).destroy();
    worker.runOnce("default");
    NOW = NOW + 30;
    worker.runOnce("default");
    dump(&db);
    again.release();
    again.destroy();

    # dontRelease deletes an overlapping job instead.
    local dropping: Queue = Queue.database(&db);
    dropping.useClock(fakeClock);
    dropping.useCache(&cache);
    dropping.handleRaw("Report", report);
    local drop: JobMiddleware = JobMiddleware.withoutOverlapping("daily");
    dropping.middleware("Report", drop.dontRelease());
    local dropWorker: Worker = Worker.new(&dropping);
    dropWorker.quiet = true;
    local busy: CacheLock = cache.lock("laravel-queue-overlap:Report:daily", 0);
    busy.get();
    dropping.push("Report", "dropped").destroy();
    printf("run=%d\n", cast<int>(dropWorker.runOnce("default")));
    dump(&db);
    busy.release();
    busy.destroy();

    # Middleware needs the cache for its locks and counters.
    local bare: Queue = Queue.syncConnection();
    bare.handleRaw("Report", report);
    local bareOverlap: JobMiddleware = JobMiddleware.withoutOverlapping("x");
    bare.middleware("Report", bareOverlap);
    try {
        bare.push("Report", "bare").destroy();
    } catch (message: string) {
        printf("bare: %s\n", message);
    }
    bare.destroy();
    dropping.destroy();
    queue.destroy();
    cache.destroy();
    db.close();
    return 0;
}
`;

const expected = `held=1
run=1
  job Report first attempts=1 in=30
report first
run=1
locks after=0
backup user-1
backup user-2
processed=3
  job Backup user-1 attempts=1 in=63
backup user-1
processed=1
sync orders
run=1
  job Sync orders attempts=1 in=60
sync orders
run=1
  job Sync orders attempts=2 in=60
run=1
  job Sync orders attempts=3 in=483
sync orders
run=1
  failed Report: Report has been attempted too many times.
run=1
bare: Job middleware needs a cache: call useCache() first
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel job middleware",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-job-middleware-"));
    try {
      const exe = buildNative(probe, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  240_000,
);
