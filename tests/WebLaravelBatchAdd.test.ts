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

// Batch::add(): a batched job adds jobs to its own batch ($this->batch()),
// and jobs can be added to a finished batch.
const probe = String.raw`import [Queue], [JobOptions], [Worker], [Batch], [PendingBatch] from "bpl-laravel/queue";
import [SQLite], [Statement] from "bpl-sqlite";
import free, printf, strcmp from "std/c.bpl";

global QUEUE: *Queue = nullptr;

frame show(label: string, batch: *Batch) {
    printf("%s: total=%ld pending=%ld progress=%d finished=%d\n", label, batch.totalJobs, batch.pendingJobs, batch.progress(), cast<int>(batch.finished()));
}

frame fan(data: string) {
    local batch: Batch = Batch.empty(QUEUE);
    local owner: *Batch = &batch;
    defer owner.destroy();
    if (!QUEUE.currentBatch(&batch)) {
        printf("fan %s: no batch\n", data);
        return;
    }
    show("fan before", &batch);
    batch.add("Leaf", "one");
    local options: JobOptions = JobOptions.defaults();
    options.queue = "leaves";
    batch.addWith("Leaf", "two", &options);
    show("fan after", &batch);
}

frame leaf(data: string) {
    printf("leaf %s\n", data);
}

frame done(batch: *Batch, _error: string) {
    show("then", batch);
}

frame dumpJobs(db: *SQLite) {
    local row: Statement = db.prepare("SELECT queue, json_extract(payload, '$.job'), json_extract(payload, '$.data'), length(json_extract(payload, '$.batchId')) FROM jobs ORDER BY id");
    loop (row.step()) {
        printf("  job %s %s %s batchId=%ld\n", row.text(0), row.text(1), row.text(2), row.integer(3));
    }
    row.close();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    Queue.install(&db);
    local queue: Queue = Queue.database(&db);
    QUEUE = &queue;
    queue.handleRaw("Fan", fan);
    queue.handleRaw("Leaf", leaf);
    queue.batchCallback("done", done);
    local worker: Worker = Worker.new(&queue);
    worker.quiet = true;

    local pending: PendingBatch = queue.batch();
    pending.add("Fan", "root").onQueue("work").then("done");
    local batch: Batch = pending.dispatch();
    pending.destroy();
    show("dispatched", &batch);
    printf("processed=%d\n", worker.work("work", 0, 0, true));
    dumpJobs(&db);
    printf("processed=%d\n", worker.work("work,leaves", 0, 0, true));
    batch.fresh();
    show("fresh", &batch);

    # Adding to a finished batch reopens it.
    batch.add("Leaf", "late");
    show("late", &batch);
    printf("processed=%d\n", worker.work("work", 0, 0, true));
    batch.fresh();
    show("late fresh", &batch);

    # Outside a job there is no current batch.
    fan("outside");
    batch.destroy();

    # A faked queue records the added job.
    queue.fake();
    local fakePending: PendingBatch = queue.batch();
    fakePending.add("Fan", "faked");
    local fakeBatch: Batch = fakePending.dispatch();
    fakePending.destroy();
    fakeBatch.add("Leaf", "recorded");
    show("fake", &fakeBatch);
    printf("pushed Leaf=%d\n", queue.pushedCount("Leaf"));
    fakeBatch.destroy();

    # The sync connection runs the added job at once.
    local syncDb: SQLite = SQLite.open(":memory:");
    Queue.install(&syncDb);
    local sync: Queue = Queue.syncConnection();
    sync.useBatchDatabase(&syncDb);
    QUEUE = &sync;
    sync.handleRaw("Fan", fan);
    sync.handleRaw("Leaf", leaf);
    sync.batchCallback("done", done);
    local syncPending: PendingBatch = sync.batch();
    syncPending.add("Fan", "sync").then("done");
    local syncBatch: Batch = syncPending.dispatch();
    syncPending.destroy();
    syncBatch.fresh();
    show("sync", &syncBatch);
    syncBatch.destroy();
    sync.destroy();
    syncDb.close();
    queue.destroy();
    db.close();
    return 0;
}
`;

const expected = `dispatched: total=1 pending=1 progress=0 finished=0
fan before: total=1 pending=1 progress=0 finished=0
fan after: total=3 pending=3 progress=0 finished=0
leaf one
processed=2
  job leaves Leaf two batchId=36
leaf two
then: total=3 pending=0 progress=100 finished=1
processed=1
fresh: total=3 pending=0 progress=100 finished=1
late: total=4 pending=1 progress=75 finished=0
leaf late
then: total=4 pending=0 progress=100 finished=1
processed=1
late fresh: total=4 pending=0 progress=100 finished=1
fan outside: no batch
fake: total=2 pending=2 progress=0 finished=0
pushed Leaf=1
fan before: total=1 pending=1 progress=0 finished=0
leaf one
leaf two
fan after: total=3 pending=1 progress=67 finished=0
then: total=3 pending=0 progress=100 finished=1
sync: total=3 pending=0 progress=100 finished=1
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel Batch::add and the running job's batch",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-batch-add-"));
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
