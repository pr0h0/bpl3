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

// ShouldQueue event listeners: dispatching the event queues a job named
// after the listener, and a worker runs it with the decoded event.
const probe = String.raw`import [Events] from "bpl-laravel/events";
import [Queue], [JobOptions], [Worker] from "bpl-laravel/queue";
import [SQLite], [Statement] from "bpl-sqlite";
import free, printf from "std/c.bpl";

struct OrderShipped {
    orderId: int,
    email: string,
}

struct OrderCancelled {
    orderId: int,
}

global NOW: long = 1700000000;

frame fakeClock() ret long {
    return NOW;
}

frame logShipment(event: *OrderShipped) {
    printf("sync listener: order %d\n", event.orderId);
}

frame sendShipmentNotification(event: *OrderShipped) {
    printf("queued listener: order %d to %s\n", event.orderId, event.email);
}

frame refund(event: *OrderCancelled) {
    printf("refund %d\n", event.orderId);
}

frame check(label: string, events: *Events, queue: *Queue, which: int) {
    try {
        switch (which) {
            case 0:
                events.assertListening<OrderShipped>("SendShipmentNotification");
                break;
            case 1:
                events.assertListening<OrderShipped>("LogShipment");
                break;
            case 2:
                events.assertListening<OrderCancelled>("SendShipmentNotification");
                break;
            case 3:
                queue.assertPushed("SendShipmentNotification");
                break;
            case 4:
                queue.assertPushedOn("listeners", "SendShipmentNotification");
                break;
            default:
                queue.assertNotPushed("RefundOrder");
                break;
        }
        printf("%s: passed\n", label);
    } catch (message: string) {
        printf("%s: %s\n", label, message);
        free(cast<*void>(message));
    }
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    Queue.install(&db);
    local queue: Queue = Queue.database(&db);
    queue.useClock(fakeClock);
    local worker: Worker = Worker.new(&queue);
    worker.quiet = true;

    local events: Events = Events.new();
    events.listenAs<OrderShipped>("LogShipment", logShipment);
    local options: JobOptions = JobOptions.defaults();
    options.queue = "listeners";
    options.delay = 10;
    options.tries = 3;
    events.listenQueued<OrderShipped>(&queue, "SendShipmentNotification", sendShipmentNotification, &options);
    local refunds: JobOptions = JobOptions.defaults();
    events.listenQueued<OrderCancelled>(&queue, "RefundOrder", refund, &refunds);

    local shipped: OrderShipped = OrderShipped { orderId: 7, email: "ada@example.com" };
    events.dispatch<OrderShipped>(&shipped);
    local cancelled: OrderCancelled = OrderCancelled { orderId: 9 };
    events.dispatch<OrderCancelled>(&cancelled);
    local row: Statement = db.prepare("SELECT queue, available_at - 1700000000, json_extract(payload, '$.displayName'), json_extract(payload, '$.maxTries'), json_extract(payload, '$.data') FROM jobs ORDER BY id");
    loop (row.step()) {
        printf("  %s +%ld %s tries=%ld %s\n", row.text(0), row.integer(1), row.text(2), row.integer(3), row.text(4));
    }
    row.close();
    printf("processed=%d\n", worker.work("listeners", 0, 0, true));
    NOW = NOW + 10;
    printf("processed=%d\n", worker.work("listeners", 0, 0, true));
    printf("processed=%d\n", worker.work("default", 0, 0, true));

    check("listening", &events, &queue, 0);
    check("sync listening", &events, &queue, 1);
    check("wrong event", &events, &queue, 2);

    # Event::fake() records the event; no listener runs or is queued.
    events.fake();
    events.dispatch<OrderShipped>(&shipped);
    printf("faked=%d jobs=%ld\n", events.dispatched<OrderShipped>(), queue.size("listeners"));
    events.unfake();

    # Queue::fake() records the queued listener's job.
    queue.fake();
    events.dispatch<OrderShipped>(&shipped);
    check("pushed", &events, &queue, 3);
    check("pushed on", &events, &queue, 4);
    check("not pushed", &events, &queue, 5);

    events.forget<OrderShipped>();
    events.destroy();
    queue.destroy();
    db.close();
    return 0;
}
`;

const expected = `sync listener: order 7
  listeners +10 SendShipmentNotification tries=3 {"orderId":7,"email":"ada@example.com"}
  default +0 RefundOrder tries=0 {"orderId":9}
processed=0
queued listener: order 7 to ada@example.com
processed=1
refund 9
processed=1
listening: passed
sync listening: passed
wrong event: Event [OrderCancelled] does not have the [SendShipmentNotification] listener attached to it
faked=1 jobs=0
sync listener: order 7
pushed: passed
pushed on: passed
not pushed: passed
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel queued (ShouldQueue) event listeners",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-queued-listeners-"));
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
