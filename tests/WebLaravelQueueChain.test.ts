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

// Bus::chain on the database and sync connections, and ShouldBeUnique /
// ShouldBeUniqueUntilProcessing jobs holding a cache lock.
const probe = String.raw`import [Queue], [JobOptions], [Worker], [PendingChain], [PushedJob] from "bpl-laravel/queue";
import [Cache] from "bpl-laravel/cache";
import [SQLite], [Statement] from "bpl-sqlite";
import [String] from "std/string.bpl";
import printf, strcmp from "std/c.bpl";

global NOW: long = 1700000000;
global FAILS: int = 0;

frame fakeClock() ret long {
    return NOW;
}

struct Podcast {
    id: int,
}

frame process(podcast: *Podcast) {
    printf("process %d\n", podcast.id);
}

frame step(data: string) {
    printf("step %s\n", data);
    if (strcmp(data, "boom") == 0) {
        throw "step failed";
    }
}

frame flaky(data: string) {
    FAILS = FAILS + 1;
    printf("flaky %s attempt %d\n", data, FAILS);
    if (FAILS == 1) {
        throw "try again";
    }
}

frame expectFailure(label: string, check: Lambda<void>()) {
    try {
        check();
        printf("%s: passed\n", label);
    } catch (message: string) {
        printf("%s: %s\n", label, message);
    }
}

frame dump(db: *SQLite) {
    local row: Statement = db.prepare("SELECT queue, available_at - 1700000000, json_extract(payload, '$.job'), json_array_length(payload, '$.chained'), coalesce(json_extract(payload, '$.chained[0].job'), '-') FROM jobs ORDER BY id");
    loop (row.step()) {
        printf("  job %s +%ld %s chained=%ld next=%s\n", row.text(0), row.integer(1), row.text(2), row.integer(3), row.text(4));
    }
    row.close();
}

frame locks(db: *SQLite) {
    local row: Statement = db.prepare("SELECT key FROM cache_locks ORDER BY key");
    local count: int = 0;
    loop (row.step()) {
        printf("  lock %s\n", row.text(0));
        count = count + 1;
    }
    if (count == 0) {
        printf("  no locks\n");
    }
    row.close();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    Queue.install(&db);
    Cache.install(&db);
    local queue: Queue = Queue.database(&db);
    queue.useClock(fakeClock);
    queue.handle<Podcast>("ProcessPodcast", process);
    queue.handleRaw("Step", step);
    queue.handleRaw("Flaky", flaky);
    local worker: Worker = Worker.new(&queue);
    worker.quiet = true;

    # A chain runs in order on the chain's queue; a job's own queue wins.
    local podcast: Podcast = Podcast { id: 7 };
    local own: JobOptions = JobOptions.defaults();
    own.queue = "special";
    local chain: PendingChain = queue.chain();
    chain.addJob<Podcast>("ProcessPodcast", &podcast).add("Step", "optimize").addWith("Step", "release", &own).onQueue("podcasts").delay(5);
    local uuid: String = chain.dispatch();
    printf("uuid length=%d\n", uuid.length);
    uuid.destroy();
    chain.destroy();
    dump(&db);
    printf("early=%d\n", cast<int>(worker.runOnce("podcasts")));
    NOW = NOW + 5;
    printf("run=%d\n", cast<int>(worker.runOnce("podcasts")));
    dump(&db);
    printf("run=%d\n", cast<int>(worker.runOnce("podcasts")));
    dump(&db);
    printf("run=%d\n", cast<int>(worker.runOnce("special")));
    dump(&db);

    # A job that fails for good ends the chain; a retried one keeps it.
    local broken: PendingChain = queue.chain();
    broken.add("Step", "boom").add("Step", "never");
    broken.dispatch().destroy();
    broken.destroy();
    local retried: PendingChain = queue.chain();
    local twice: JobOptions = JobOptions.defaults();
    twice.tries = 2;
    retried.addWith("Flaky", "first", &twice).add("Step", "after flaky");
    retried.dispatch().destroy();
    retried.destroy();
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    local failed: Statement = db.prepare("SELECT exception, json_extract(payload, '$.chained[0].data') FROM failed_jobs");
    loop (failed.step()) {
        printf("  failed %s next=%s\n", failed.text(0), failed.text(1));
    }
    failed.close();

    local empty: PendingChain = queue.chain();
    try {
        empty.dispatch().destroy();
    } catch (message: string) {
        printf("empty: %s\n", message);
    }
    empty.destroy();

    # Unique jobs need a cache for their lock.
    local unique: JobOptions = JobOptions.defaults();
    unique.unique = true;
    unique.uniqueId = "42";
    try {
        queue.pushRaw("Step", "unique", &unique).destroy();
    } catch (message: string) {
        printf("no cache: %s\n", message);
    }
    local cache: Cache = Cache.database(&db, "app_");
    queue.useCache(&cache);
    local first: String = queue.pushRaw("Step", "unique", &unique);
    local second: String = queue.pushRaw("Step", "unique", &unique);
    printf("first=%d second=%d size=%ld\n", first.length, second.length, queue.size("default"));
    first.destroy();
    second.destroy();
    local other: JobOptions = JobOptions.defaults();
    other.unique = true;
    other.uniqueId = "43";
    queue.pushRaw("Step", "other id", &other).destroy();
    locks(&db);
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    locks(&db);
    local again: String = queue.pushRaw("Step", "unique", &unique);
    printf("again=%d\n", again.length);
    again.destroy();
    printf("processed=%d\n", worker.work("default", 0, 0, true));

    # A failed unique job releases its lock; until-processing releases it
    # as the job starts, even when the attempt is retried.
    local failing: JobOptions = JobOptions.defaults();
    failing.unique = true;
    queue.pushRaw("Step", "boom", &failing).destroy();
    locks(&db);
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    locks(&db);
    FAILS = 0;
    local processing: JobOptions = JobOptions.defaults();
    processing.unique = true;
    processing.uniqueUntilProcessing = true;
    processing.tries = 2;
    queue.pushRaw("Flaky", "until", &processing).destroy();
    locks(&db);
    printf("run=%d\n", cast<int>(worker.runOnce("default")));
    locks(&db);
    local duplicate: String = queue.pushRaw("Flaky", "until", &processing);
    printf("while retrying=%d size=%ld\n", duplicate.length, queue.size("default"));
    duplicate.destroy();
    printf("processed=%d\n", worker.work("default", 0, 0, true));

    # uniqueFor: the lock expires on its own.
    local timed: JobOptions = JobOptions.defaults();
    timed.unique = true;
    timed.uniqueFor = 60;
    cache.useClock(fakeClock);
    queue.pushRaw("Step", "timed", &timed).destroy();
    local blocked: String = queue.pushRaw("Step", "timed", &timed);
    NOW = NOW + 61;
    local expired: String = queue.pushRaw("Step", "timed", &timed);
    printf("blocked=%d expired=%d size=%ld\n", blocked.length, expired.length, queue.size("default"));
    blocked.destroy();
    expired.destroy();
    queue.clear("default");

    # The sync connection runs a chain at once and stops at a failure. The
    # timed lock above is still held: clearing a queue keeps unique locks.
    local sync: Queue = Queue.syncConnection();
    sync.handleRaw("Step", step);
    sync.useCache(&cache);
    local inline: PendingChain = sync.chain();
    inline.add("Step", "one").add("Step", "two");
    inline.dispatch().destroy();
    inline.destroy();
    local stopping: PendingChain = sync.chain();
    stopping.add("Step", "boom").add("Step", "skipped");
    try {
        stopping.dispatch().destroy();
    } catch (message: string) {
        printf("sync threw %s\n", message);
    }
    stopping.destroy();
    local syncUnique: JobOptions = JobOptions.defaults();
    syncUnique.unique = true;
    syncUnique.uniqueId = "sync";
    sync.pushRaw("Step", "sync unique", &syncUnique).destroy();
    sync.pushRaw("Step", "sync unique", &syncUnique).destroy();
    locks(&db);

    # Queue::fake records jobs instead of running them.
    local fake: Queue = Queue.syncConnection();
    fake.handleRaw("Step", step);
    fake.fake();
    local fakeRef: *Queue = &fake;
    expectFailure("nothing", || { fakeRef.assertNothingPushed(); });
    local billing: JobOptions = JobOptions.defaults();
    billing.queue = "billing";
    billing.delay = 30;
    fake.pushRaw("Step", "invoice 1", &billing).destroy();
    fake.push("Step", "plain").destroy();
    fake.push("Notify", "{}").destroy();
    local fakeChain: PendingChain = fake.chain();
    fakeChain.add("Download", "a").add("Step", "b").add("Notify", "c");
    fakeChain.dispatch().destroy();
    fakeChain.destroy();
    local fakeUnique: JobOptions = JobOptions.defaults();
    fakeUnique.unique = true;
    fake.pushRaw("Unique", "x", &fakeUnique).destroy();
    printf("pushed=%d billing size=%ld default size=%ld\n", fake.pushedJobs().len(), fake.size("billing"), fake.size("default"));
    expectFailure("pushed", || { fakeRef.assertPushed("Step"); });
    expectFailure("missing", || { fakeRef.assertPushed("Missing"); });
    expectFailure("times", || { fakeRef.assertPushedTimes("Step", 3); });
    expectFailure("times ok", || { fakeRef.assertPushedTimes("Step", 2); });
    expectFailure("on", || { fakeRef.assertPushedOn("billing", "Step"); });
    expectFailure("on default", || { fakeRef.assertPushedOn("default", "Notify"); });
    expectFailure("where", || {
        fakeRef.assertPushedWhere("Step", |job: *PushedJob| ret bool {
            return job.delay == 30 && strcmp(job.data.toString(), "invoice 1") == 0;
        });
    });
    expectFailure("where miss", || {
        fakeRef.assertPushedWhere("Step", |job: *PushedJob| ret bool {
            return job.delay == 99;
        });
    });
    expectFailure("not", || { fakeRef.assertNotPushed("Notify"); });
    expectFailure("count", || { fakeRef.assertCount(4); });
    expectFailure("chain", || { fakeRef.assertPushedWithChain("Download", "Step,Notify"); });
    expectFailure("bad chain", || { fakeRef.assertPushedWithChain("Download", "Notify"); });
    expectFailure("no chain", || { fakeRef.assertPushedWithoutChain("Download"); });
    expectFailure("without", || { fakeRef.assertPushedWithoutChain("Notify"); });
    expectFailure("nothing", || { fakeRef.assertNothingPushed(); });
    fake.fake();
    expectFailure("refaked", || { fakeRef.assertNothingPushed(); });
    fake.destroy();
    sync.destroy();
    cache.destroy();
    queue.destroy();
    db.close();
    return 0;
}
`;

const expected = `uuid length=36
  job podcasts +5 ProcessPodcast chained=2 next=Step
early=0
process 7
run=1
  job podcasts +5 Step chained=1 next=Step
step optimize
run=1
  job special +5 Step chained=0 next=-
step release
run=1
step boom
flaky first attempt 1
flaky first attempt 2
step after flaky
processed=4
  failed step failed next=never
empty: A chain needs at least one job
no cache: Unique jobs need a cache: call useCache() first
first=36 second=0 size=1
  lock app_laravel_unique_job:Step:42
  lock app_laravel_unique_job:Step:43
step unique
step other id
processed=2
  no locks
again=36
step unique
processed=1
  lock app_laravel_unique_job:Step:
step boom
processed=1
  no locks
  lock app_laravel_unique_job:Flaky:
flaky until attempt 1
run=1
  no locks
while retrying=36 size=2
flaky until attempt 2
flaky until attempt 3
processed=2
blocked=0 expired=36 size=2
step one
step two
step boom
sync threw step failed
step sync unique
step sync unique
  lock app_laravel_unique_job:Step:
nothing: passed
pushed=5 billing size=1 default size=4
pushed: passed
missing: The expected [Missing] job was not pushed.
times: The expected [Step] job was pushed 2 times instead of 3 times.
times ok: passed
on: passed
on default: The expected [Notify] job was not pushed.
where: passed
where miss: The expected [Step] job was not pushed.
not: The unexpected [Notify] job was pushed.
count: Expected 4 jobs to be pushed, but found 5 instead.
chain: passed
bad chain: The expected chain was not pushed.
no chain: The expected chain was not pushed.
without: passed
nothing: The following jobs were pushed unexpectedly:

- Step
- Notify
- Download
- Unique

refaked: passed
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel job chains and unique jobs",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-queue-chain-"));
    try {
      const exe = buildNative(probe, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        timeout: 20_000,
        // Assertion messages are heap strings thrown on purpose and the
        // probe's closures live until exit; the queue paths are leak-free.
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0" },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  240_000,
);
