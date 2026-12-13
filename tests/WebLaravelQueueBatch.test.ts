import { Database } from "bun:sqlite";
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

// Bus::batch on the database and sync connections: job_batches counts,
// then/catch/finally callbacks, cancellation, allowFailures,
// queue:retry-batch, queue:prune-batches and faked batches.
const probe = String.raw`import [Console] from "bpl-laravel";
import [Queue], [JobOptions], [Worker], [Batch], [PendingBatch], [QueueCommands] from "bpl-laravel/queue";
import [SQLite], [Statement] from "bpl-sqlite";
import [String] from "std/string.bpl";
import free, printf, strcmp from "std/c.bpl";

extern time(out: *long) ret long;

global NOW: long = 0;
global DATABASE: string = nullptr;
global FAIL_IMPORTS: bool = true;

frame fakeClock() ret long {
    return NOW;
}

frame importRow(data: string) {
    printf("import %s\n", data);
    if (FAIL_IMPORTS && (strcmp(data, "bad") == 0)) {
        throw "row is invalid";
    }
}

frame show(label: string, batch: *Batch) {
    printf("%s: name=%s total=%ld pending=%ld failed=%ld processed=%ld progress=%d finished=%d cancelled=%d failures=%d ids=%d\n", label, batch.name.toString(), batch.totalJobs, batch.pendingJobs, batch.failedJobs, batch.processedJobs(), batch.progress(), cast<int>(batch.finished()), cast<int>(batch.cancelled()), cast<int>(batch.hasFailures()), batch.failedJobIds.len());
}

frame thenCallback(batch: *Batch, _error: string) {
    show("  then", batch);
}

frame catchCallback(batch: *Batch, error: string) {
    printf("  catch %s\n", error);
    show("  catch", batch);
}

frame finallyCallback(batch: *Batch, _error: string) {
    show("  finally", batch);
}

frame connect() ret SQLite {
    return SQLite.open(DATABASE);
}

frame define(queue: *Queue) {
    queue.handleRaw("ImportRow", importRow);
    queue.batchCallback("then", thenCallback);
    queue.batchCallback("catch", catchCallback);
    queue.batchCallback("finally", finallyCallback);
}

frame artisan(command: string, argument: string) ret int {
    local console: Console = Console.new("artisan");
    local commands: QueueCommands = QueueCommands.new(connect, define);
    commands.register(&console);
    local args: string[3];
    args[0] = "artisan";
    args[1] = command;
    args[2] = argument;
    local argc: int = 3;
    if (argument == nullptr) {
        argc = 2;
    }
    local code: int = console.run(argc, &args[0]);
    console.destroy();
    return code;
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) {
        return 2;
    }
    DATABASE = argv[1];
    NOW = time(nullptr);
    local db: SQLite = SQLite.open(DATABASE);
    Queue.install(&db);
    local queue: Queue = Queue.database(&db);
    queue.useClock(fakeClock);
    define(&queue);
    local worker: Worker = Worker.new(&queue);
    worker.quiet = true;

    local unknown: PendingBatch = queue.batch();
    try {
        unknown.then("missing");
    } catch (message: string) {
        printf("unregistered: %s\n", message);
        # The message is built on the heap; the catcher owns it.
        free(cast<*void>(message));
    }
    unknown.destroy();

    # The first failure cancels the batch: the rest are skipped.
    local pending: PendingBatch = queue.batch();
    pending.add("ImportRow", "1").add("ImportRow", "bad").add("ImportRow", "3").name("Import CSV").onQueue("imports").then("then").catchUsing("catch").finally("finally");
    local batch: Batch = pending.dispatch();
    pending.destroy();
    show("dispatched", &batch);
    local queued: Statement = db.prepare("SELECT queue, json_extract(payload, '$.batchId') = ? FROM jobs ORDER BY id LIMIT 1");
    queued.bindText(1, batch.id.toString());
    queued.step();
    printf("queue=%s batchId=%ld\n", queued.text(0), queued.integer(1));
    queued.close();
    printf("processed=%d\n", worker.work("imports", 0, 0, true));
    batch.fresh();
    show("after", &batch);
    local failedIds: Statement = db.prepare("SELECT count(*) FROM failed_jobs WHERE uuid = ?");
    failedIds.bindText(1, batch.failedJobIds.getRef(0).toString());
    failedIds.step();
    printf("failed id recorded=%ld\n", failedIds.integer(0));
    failedIds.close();
    batch.destroy();

    # allowFailures keeps going; retrying the failed job finishes the batch.
    local tolerant: PendingBatch = queue.batch();
    tolerant.add("ImportRow", "a").add("ImportRow", "bad").add("ImportRow", "c").allowFailures().then("then").catchUsing("catch").finally("finally");
    local second: Batch = tolerant.dispatch();
    tolerant.destroy();
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    second.fresh();
    show("tolerant", &second);
    FAIL_IMPORTS = false;
    printf("retry-batch=%d\n", artisan("queue:retry-batch", second.id.toString()));
    db.exec("UPDATE jobs SET available_at = 0");
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    second.fresh();
    show("retried", &second);
    printf("retry again=%d\n", artisan("queue:retry-batch", second.id.toString()));
    printf("retry missing=%d\n", artisan("queue:retry-batch", "nope"));
    second.destroy();

    # Every job succeeds: then and finally run.
    local clean: PendingBatch = queue.batch();
    clean.add("ImportRow", "x").add("ImportRow", "y").then("then").finally("finally");
    clean.dispatch().destroy();
    clean.destroy();
    printf("processed=%d\n", worker.work("default", 0, 0, true));

    # An empty batch finishes at once.
    local empty: PendingBatch = queue.batch();
    empty.name("Empty").then("then").finally("finally");
    local finished: Batch = empty.dispatch();
    empty.destroy();
    show("empty", &finished);

    # A cancelled batch skips its remaining jobs.
    local cancelling: PendingBatch = queue.batch();
    cancelling.add("ImportRow", "never").finally("finally");
    local cancelled: Batch = cancelling.dispatch();
    cancelling.destroy();
    cancelled.cancel();
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    local lookup: Batch = Batch.empty(&queue);
    printf("found=%d\n", cast<int>(queue.findBatch(cancelled.id.toString(), &lookup)));
    show("cancelled", &lookup);
    lookup.destroy();
    cancelled.delete();
    printf("found deleted=%d\n", cast<int>(queue.findBatch(cancelled.id.toString(), &lookup)));
    cancelled.destroy();
    finished.destroy();

    # The sync connection runs the jobs as they are added.
    local sync: Queue = Queue.syncConnection();
    sync.useClock(fakeClock);
    local noDatabase: PendingBatch = sync.batch();
    try {
        noDatabase.add("ImportRow", "s").dispatch().destroy();
    } catch (message: string) {
        printf("sync: %s\n", message);
    }
    noDatabase.destroy();
    sync.useBatchDatabase(&db);
    define(&sync);
    local inline: PendingBatch = sync.batch();
    inline.add("ImportRow", "s1").add("ImportRow", "s2").then("then");
    inline.dispatch().destroy();
    inline.destroy();

    # A faked queue records the jobs.
    sync.fake();
    local faked: PendingBatch = sync.batch();
    faked.add("ImportRow", "f1").add("ImportRow", "f2").onQueue("imports");
    local fakeBatch: Batch = faked.dispatch();
    faked.destroy();
    show("fake", &fakeBatch);
    fakeBatch.destroy();
    sync.assertPushedTimes("ImportRow", 2);
    sync.assertPushedOn("imports", "ImportRow");
    sync.destroy();

    # Pruning: finished batches older than --hours, unfinished and
    # cancelled ones older than their own limits.
    db.exec("INSERT INTO job_batches (id, name, total_jobs, pending_jobs, failed_jobs, failed_job_ids, options, cancelled_at, created_at, finished_at) VALUES ('old', '', 1, 0, 0, '[]', NULL, NULL, 1000, 1000), ('stuck', '', 1, 1, 0, '[]', NULL, NULL, 1000, NULL), ('stopped', '', 1, 1, 1, '[]', NULL, 1000, 1000, 1000)");
    printf("prune=%d\n", artisan("queue:prune-batches", nullptr));
    printf("prune=%d\n", artisan("queue:prune-batches", "--unfinished=1"));
    printf("bad prune=%d\n", artisan("queue:prune-batches", "--hours=x"));
    local left: Statement = db.prepare("SELECT count(*) FROM job_batches");
    left.step();
    printf("batches left=%ld\n", left.integer(0));
    left.close();
    queue.destroy();
    db.close();
    return 0;
}
`;

const expected = `unregistered: Batch callback [missing] is not registered.
dispatched: name=Import CSV total=3 pending=3 failed=0 processed=0 progress=0 finished=0 cancelled=0 failures=0 ids=0
queue=imports batchId=1
import 1
import bad
  catch row is invalid
  catch: name=Import CSV total=3 pending=2 failed=1 processed=1 progress=33 finished=1 cancelled=1 failures=1 ids=1
  finally: name=Import CSV total=3 pending=1 failed=1 processed=2 progress=67 finished=1 cancelled=1 failures=1 ids=1
processed=3
after: name=Import CSV total=3 pending=1 failed=1 processed=2 progress=67 finished=1 cancelled=1 failures=1 ids=1
failed id recorded=1
import a
import bad
  catch row is invalid
  catch: name= total=3 pending=2 failed=1 processed=1 progress=33 finished=0 cancelled=0 failures=1 ids=1
import c
  finally: name= total=3 pending=1 failed=1 processed=2 progress=67 finished=0 cancelled=0 failures=1 ids=1
processed=3
tolerant: name= total=3 pending=1 failed=1 processed=2 progress=67 finished=0 cancelled=0 failures=1 ids=1
Pushing failed queue jobs of the batch [BATCH] back onto the queue.
  UUID DONE
retry-batch=0
import bad
  then: name= total=3 pending=0 failed=1 processed=3 progress=100 finished=1 cancelled=0 failures=1 ids=0
processed=1
retried: name= total=3 pending=0 failed=1 processed=3 progress=100 finished=1 cancelled=0 failures=1 ids=0
The given batch does not contain any failed jobs.
retry again=1
Unable to find a batch with ID [nope].
retry missing=1
import x
import y
  then: name= total=2 pending=0 failed=0 processed=2 progress=100 finished=1 cancelled=0 failures=0 ids=0
  finally: name= total=2 pending=0 failed=0 processed=2 progress=100 finished=1 cancelled=0 failures=0 ids=0
processed=2
  then: name=Empty total=0 pending=0 failed=0 processed=0 progress=0 finished=1 cancelled=0 failures=0 ids=0
  finally: name=Empty total=0 pending=0 failed=0 processed=0 progress=0 finished=1 cancelled=0 failures=0 ids=0
empty: name=Empty total=0 pending=0 failed=0 processed=0 progress=0 finished=1 cancelled=0 failures=0 ids=0
  finally: name= total=1 pending=0 failed=0 processed=1 progress=100 finished=1 cancelled=1 failures=0 ids=0
processed=1
found=1
cancelled: name= total=1 pending=0 failed=0 processed=1 progress=100 finished=1 cancelled=1 failures=0 ids=0
found deleted=0
sync: Job batching needs a database: call useBatchDatabase() first
import s1
import s2
  then: name= total=2 pending=0 failed=0 processed=2 progress=100 finished=1 cancelled=0 failures=0 ids=0
fake: name= total=2 pending=2 failed=0 processed=0 progress=0 finished=0 cancelled=0 failures=0 ids=0
2 entries deleted.
prune=0
0 entries deleted.
1 unfinished entries deleted.
prune=0
Usage: queue:prune-batches [--hours=24] [--unfinished=H] [--cancelled=H]
bad prune=2
batches left=5
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel job batches, callbacks and batch commands",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-queue-batch-"));
    try {
      const exe = buildNative(probe, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const database = join(dir, "queue.sqlite");
      const run = spawnSync(exe, [database], {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      const db = new Database(database, { readonly: true });
      try {
        const retried = db
          .query(
            "SELECT id FROM job_batches WHERE total_jobs = 3 AND name = ''",
          )
          .get() as { id: string };
        expect(retried.id).toHaveLength(36);
        const uuid = /^ {2}([0-9a-f-]{36}) DONE$/m.exec(run.stdout)?.[1] ?? "";
        expect(uuid).toHaveLength(36);
        expect(
          run.stdout.replace(retried.id, "BATCH").replace(uuid, "UUID"),
        ).toBe(expected);
        const options = db
          .query("SELECT options FROM job_batches WHERE id = ?")
          .get(retried.id) as { options: string };
        expect(JSON.parse(options.options)).toEqual({
          allowFailures: true,
          queue: "",
          thenCallbacks: "then",
          catchCallbacks: "catch",
          finallyCallbacks: "finally",
        });
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  240_000,
);
