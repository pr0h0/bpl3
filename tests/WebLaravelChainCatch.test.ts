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

// Bus::chain()->catch(): named chain callbacks run with the exception of
// the chain's job that fails for good.
const probe = String.raw`import [Queue], [JobOptions], [Worker], [PendingChain] from "bpl-laravel/queue";
import [SQLite], [Statement] from "bpl-sqlite";
import free, printf, strcmp from "std/c.bpl";

global QUEUE: *Queue = nullptr;

frame step(data: string) {
    printf("step %s\n", data);
    if (strcmp(data, "boom") == 0) {
        throw "Exploded";
    }
    if (strcmp(data, "give up") == 0) {
        QUEUE.fail("Gave up");
    }
}

frame notify(error: string) {
    printf("notify: %s\n", error);
}

frame audit(error: string) {
    printf("audit: %s\n", error);
    throw "ignored";
}

frame register(queue: *Queue) {
    queue.handleRaw("Step", step);
    queue.chainCallback("notify", notify);
    queue.chainCallback("audit", audit);
}

frame dispatchChain(queue: *Queue, middle: string, catching: bool) {
    local chain: PendingChain = queue.chain();
    local owner: *PendingChain = &chain;
    defer owner.destroy();
    local options: JobOptions = JobOptions.defaults();
    options.tries = 1;
    chain.add("Step", "first").addWith("Step", middle, &options).add("Step", "last");
    if (catching) {
        chain.catchUsing("notify").catchUsing("audit");
    }
    chain.dispatch().destroy();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    Queue.install(&db);
    local queue: Queue = Queue.database(&db);
    QUEUE = &queue;
    register(&queue);
    local worker: Worker = Worker.new(&queue);
    worker.quiet = true;

    dispatchChain(&queue, "boom", true);
    local row: Statement = db.prepare("SELECT json_extract(payload, '$.chainCatch') FROM jobs");
    loop (row.step()) {
        printf("chainCatch=%s\n", row.text(0));
    }
    row.close();
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    dispatchChain(&queue, "give up", true);
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    dispatchChain(&queue, "fine", true);
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    dispatchChain(&queue, "boom", false);
    printf("processed=%d\n", worker.work("default", 0, 0, true));

    local chain: PendingChain = queue.chain();
    try {
        chain.catchUsing("missing");
    } catch (message: string) {
        printf("missing: %s\n", message);
        free(cast<*void>(message));
    }
    chain.destroy();

    local sync: Queue = Queue.syncConnection();
    QUEUE = &sync;
    register(&sync);
    try {
        dispatchChain(&sync, "boom", true);
    } catch (message: string) {
        printf("sync threw: %s\n", message);
    }
    dispatchChain(&sync, "give up", true);
    sync.destroy();
    queue.destroy();
    db.close();
    return 0;
}
`;

const expected = `chainCatch=notify,audit
step first
step boom
notify: Exploded
audit: Exploded
processed=2
step first
step give up
notify: Gave up
audit: Gave up
processed=2
step first
step fine
step last
processed=3
step first
step boom
processed=2
missing: Chain callback [missing] is not registered.
step first
step boom
notify: Exploded
audit: Exploded
sync threw: Exploded
step first
step give up
notify: Gave up
audit: Gave up
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel chain catch callbacks",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-chain-catch-"));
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
