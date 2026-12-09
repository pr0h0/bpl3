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

// InteractsWithQueue: attempts(), release(), delete() and fail() from a
// running job, and the job's failed() method.
const probe = String.raw`import [Queue], [JobOptions], [PendingChain], [Worker] from "bpl-laravel/queue";
import [SQLite], [Statement] from "bpl-sqlite";
import [String] from "std/string.bpl";
import printf, strlen from "std/c.bpl";

global NOW: long = 1700000000;
global QUEUE: *Queue = nullptr;

frame fakeClock() ret long {
    return NOW;
}

frame flaky(data: string) {
    printf("flaky %s attempt %ld id=%d\n", data, QUEUE.attempts(), cast<int>(strlen(QUEUE.jobId())));
    if (QUEUE.attempts() == 1) {
        QUEUE.release(5);
        printf("  released=%d\n", cast<int>(QUEUE.isReleased()));
    }
}

frame doomed(data: string) {
    printf("doomed %s attempt %ld\n", data, QUEUE.attempts());
    if (data[0] == 'n') {
        QUEUE.fail(nullptr);
    } else {
        QUEUE.fail("Card declined");
    }
    printf("  failed=%d\n", cast<int>(QUEUE.hasFailed()));
}

frame boom(data: string) {
    printf("boom %s attempt %ld\n", data, QUEUE.attempts());
    throw "Exploded";
}

frame failThenThrow(_data: string) {
    QUEUE.fail("Gave up");
    throw "Thrown after fail";
}

frame releaseThenThrow(_data: string) {
    QUEUE.release(30);
    throw "Thrown after release";
}

frame remove(data: string) {
    QUEUE.delete();
    printf("remove %s deleted=%d\n", data, cast<int>(QUEUE.isDeleted()));
}

frame step(data: string) {
    printf("step %s\n", data);
}

frame onFailed(data: string, exception: string) {
    printf("failed(%s): %s\n", data, exception);
}

frame chainTwo(queue: *Queue, first: string, firstData: string, second: string, secondData: string) {
    local chain: PendingChain = queue.chain();
    local owner: *PendingChain = &chain;
    defer owner.destroy();
    chain.add(first, firstData).add(second, secondData);
    chain.dispatch().destroy();
}

frame register(queue: *Queue) {
    queue.handleRaw("Flaky", flaky);
    queue.handleRaw("Doomed", doomed);
    queue.handleRaw("Boom", boom);
    queue.handleRaw("FailThenThrow", failThenThrow);
    queue.handleRaw("ReleaseThenThrow", releaseThenThrow);
    queue.handleRaw("Remove", remove);
    queue.handleRaw("Step", step);
    queue.onFailure("Doomed", onFailed);
    queue.onFailure("Boom", onFailed);
    queue.onFailure("FailThenThrow", onFailed);
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    Queue.install(&db);
    local queue: Queue = Queue.database(&db);
    QUEUE = &queue;
    queue.useClock(fakeClock);
    register(&queue);
    printf("outside: attempts=%ld id=[%s]\n", queue.attempts(), queue.jobId());
    queue.release(10);
    queue.fail("ignored");
    local worker: Worker = Worker.new(&queue);
    worker.quiet = true;

    local options: JobOptions = JobOptions.defaults();
    options.tries = 3;
    queue.pushRaw("Flaky", "a", &options).destroy();
    queue.pushRaw("Doomed", "card", &options).destroy();
    queue.pushRaw("Doomed", "null", &options).destroy();
    options.tries = 2;
    queue.pushRaw("Boom", "b", &options).destroy();
    queue.pushRaw("FailThenThrow", "f", &options).destroy();
    queue.pushRaw("ReleaseThenThrow", "r", &options).destroy();
    chainTwo(&queue, "Remove", "x", "Step", "after remove");

    printf("processed=%d\n", worker.work("default", 0, 0, true));
    local row: Statement = db.prepare("SELECT json_extract(payload, '$.job'), attempts, available_at - 1700000000 FROM jobs ORDER BY id");
    loop (row.step()) {
        printf("  pending %s attempts=%ld +%ld\n", row.text(0), row.integer(1), row.integer(2));
    }
    row.close();
    NOW = NOW + 5;
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    local failed: Statement = db.prepare("SELECT json_extract(payload, '$.job'), exception FROM failed_jobs ORDER BY id");
    loop (failed.step()) {
        printf("  failed_jobs %s: %s\n", failed.text(0), failed.text(1));
    }
    failed.close();

    # The sync connection: fail() runs failed() without an exception for
    # the dispatcher, and stops the chain.
    local sync: Queue = Queue.syncConnection();
    QUEUE = &sync;
    register(&sync);
    chainTwo(&sync, "Doomed", "sync", "Step", "never");
    chainTwo(&sync, "Flaky", "sync", "Step", "never either");
    chainTwo(&sync, "Remove", "sync", "Step", "after sync remove");
    try {
        sync.pushRaw("Boom", "sync", &options).destroy();
    } catch (message: string) {
        printf("sync threw: %s\n", message);
    }
    sync.destroy();
    queue.destroy();
    db.close();
    return 0;
}
`;

const expected = `outside: attempts=1 id=[]
flaky a attempt 1 id=36
  released=1
doomed card attempt 1
  failed=1
failed(card): Card declined
doomed null attempt 1
  failed=1
failed(null): Illuminate\\Queue\\ManuallyFailedException
boom b attempt 1
boom b attempt 2
failed(b): Exploded
failed(f): Gave up
remove x deleted=1
step after remove
processed=9
  pending Flaky attempts=1 +5
  pending ReleaseThenThrow attempts=1 +30
flaky a attempt 2 id=36
processed=1
  failed_jobs Doomed: Card declined
  failed_jobs Doomed: Illuminate\\Queue\\ManuallyFailedException
  failed_jobs Boom: Exploded
  failed_jobs FailThenThrow: Gave up
doomed sync attempt 1
  failed=1
failed(sync): Card declined
flaky sync attempt 1 id=36
  released=1
remove sync deleted=1
step after sync remove
boom sync attempt 1
failed(sync): Exploded
sync threw: Exploded
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel InteractsWithQueue and failed() hooks",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-interacts-"));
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
  120_000,
);
