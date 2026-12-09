import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";

// Typed and raw jobs with a fake clock: retries with backoff, failures,
// delays, queue priority, retry_after recovery and the sync connection.
const probe = String.raw`import [Queue], [JobOptions], [Worker] from "bpl-laravel/queue";
import [SQLite], [Statement] from "bpl-sqlite";
import [String] from "std/string.bpl";
import printf, strcmp from "std/c.bpl";

global NOW: long = 1700000000;
global FLAKY: int = 0;

frame fakeClock() ret long {
    return NOW;
}

struct SendWelcome {
    email: string,
    retries: int,
}

frame sendWelcome(job: *SendWelcome) {
    printf("welcome %s\n", job.email);
}

frame flaky(job: *SendWelcome) {
    FLAKY = FLAKY + 1;
    if (FLAKY <= job.retries) {
        throw "mail server down";
    }
    printf("flaky ok after %d\n", FLAKY);
}

frame report(data: string) {
    printf("report %s\n", data);
    if (strcmp(data, "bad") == 0) {
        throw "report failed";
    }
}

frame dump(db: *SQLite) {
    local row: Statement = db.prepare("SELECT queue, attempts, reserved_at IS NOT NULL, available_at - 1700000000 FROM jobs ORDER BY id");
    loop (row.step()) {
        printf("  job %s attempts=%ld reserved=%ld available=+%ld\n", row.text(0), row.integer(1), row.integer(2), row.integer(3));
    }
    row.close();
    local failed: Statement = db.prepare("SELECT queue, exception, failed_at, json_extract(payload, '$.displayName') FROM failed_jobs ORDER BY id");
    loop (failed.step()) {
        printf("  failed %s %s %s [%s]\n", failed.text(0), failed.text(3), failed.text(1), failed.text(2));
    }
    failed.close();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    Queue.install(&db);
    local queue: Queue = Queue.database(&db);
    queue.useClock(fakeClock);
    queue.handle<SendWelcome>("SendWelcome", sendWelcome);
    queue.handle<SendWelcome>("Flaky", flaky);
    queue.handleRaw("Report", report);
    local worker: Worker = Worker.new(&queue);
    worker.quiet = true;

    local job: SendWelcome = SendWelcome { email: "ada@example.com", retries: 0 };
    local options: JobOptions = JobOptions.defaults();
    local uuid: String = queue.dispatch<SendWelcome>("SendWelcome", &job, &options);
    printf("uuid length=%d dash=%c version=%c\n", uuid.length, uuid.get(8), uuid.get(14));
    uuid.destroy();
    printf("size=%ld\n", queue.size("default"));
    printf("processed=%d\n", worker.work("default", 0, 0, true));

    local flakyJob: SendWelcome = SendWelcome { email: "x", retries: 2 };
    local retrying: JobOptions = JobOptions.defaults();
    retrying.tries = 3;
    retrying.backoff = 10;
    queue.dispatch<SendWelcome>("Flaky", &flakyJob, &retrying).destroy();
    printf("run=%d\n", cast<int>(worker.runOnce("default")));
    dump(&db);
    printf("too early=%d\n", cast<int>(worker.runOnce("default")));
    NOW = NOW + 10;
    printf("run=%d\n", cast<int>(worker.runOnce("default")));
    NOW = NOW + 10;
    printf("run=%d\n", cast<int>(worker.runOnce("default")));
    dump(&db);

    local reports: JobOptions = JobOptions.defaults();
    reports.queue = "reports";
    queue.pushRaw("Report", "bad", &reports).destroy();
    queue.pushRaw("Report", "fine", &reports).destroy();
    queue.push("Unknown", "{}").destroy();
    local delayed: JobOptions = JobOptions.defaults();
    delayed.delay = 60;
    queue.pushRaw("Report", "later", &delayed).destroy();
    printf("processed=%d\n", worker.work("reports,default", 0, 0, true));
    dump(&db);
    NOW = NOW + 60;
    printf("processed=%d\n", worker.work("default", 1, 0, false));

    # A job reserved by a worker that died is retried after retry_after.
    queue.pushRaw("Report", "orphan", &reports).destroy();
    db.exec("UPDATE jobs SET reserved_at = 1700000080, attempts = 1");
    printf("reserved run=%d\n", cast<int>(worker.runOnce("reports")));
    NOW = NOW + 90;
    worker.tries = 3;
    printf("recovered run=%d\n", cast<int>(worker.runOnce("reports")));
    dump(&db);
    printf("cleared=%ld\n", queue.clear("reports"));

    local sync: Queue = Queue.syncConnection();
    sync.handleRaw("Report", report);
    sync.push("Report", "now").destroy();
    try {
        sync.push("Report", "bad").destroy();
    } catch (message: string) {
        printf("sync threw %s\n", message);
    }
    sync.destroy();
    queue.destroy();
    db.close();
    return 0;
}
`;

const expected = `uuid length=36 dash=- version=4
size=1
welcome ada@example.com
processed=1
run=1
  job default attempts=1 reserved=0 available=+10
too early=0
run=1
flaky ok after 3
run=1
report bad
report fine
processed=3
  job default attempts=0 reserved=0 available=+80
  failed reports Report report failed [2023-11-14 22:13:40]
  failed default Unknown Job [Unknown] is not registered. [2023-11-14 22:13:40]
report later
processed=1
reserved run=0
report orphan
recovered run=1
  failed reports Report report failed [2023-11-14 22:13:40]
  failed default Unknown Job [Unknown] is not registered. [2023-11-14 22:13:40]
cleared=0
report now
report bad
sync threw report failed
`;

const consoleProbe = String.raw`
import [Console], [MakeCommands] from "bpl-laravel";
import [Queue], [JobOptions], [QueueCommands] from "bpl-laravel/queue";
import [SQLite] from "bpl-sqlite";
import [Env] from "std/env.bpl";
import printf, strcmp from "std/c.bpl";

struct Invoice {
    number: int,
}

frame connect() ret SQLite {
    return SQLite.open(Env.get("DB_DATABASE"));
}

frame sendInvoice(invoice: *Invoice) {
    if (Env.has("FAIL_INVOICES")) {
        throw "smtp unavailable";
    }
    printf("invoice %d sent\n", invoice.number);
}

frame define(queue: *Queue) {
    queue.handle<Invoice>("SendInvoice", sendInvoice);
}

frame main(argc: int, argv: *string) ret int {
    if ((argc == 3) && (strcmp(argv[1], "dispatch") == 0)) {
        local db: SQLite = connect();
        Queue.install(&db);
        local queue: Queue = Queue.database(&db);
        local invoice: Invoice = Invoice { number: 7 };
        local options: JobOptions = JobOptions.defaults();
        options.queue = argv[2];
        queue.dispatch<Invoice>("SendInvoice", &invoice, &options).destroy();
        queue.destroy();
        db.close();
        return 0;
    }
    local console: Console = Console.new("artisan");
    local make: MakeCommands = MakeCommands.new(".");
    make.register(&console);
    local commands: QueueCommands = QueueCommands.new(connect, define);
    commands.register(&console);
    local code: int = console.run(argc, argv);
    console.destroy();
    return code;
}
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel database queue, worker, failed jobs, commands and generators",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-queue-"));
    try {
      const flags = ["--clang-flag=-l:libsqlite3.so.0"];
      const exe = buildNative(probe, dir, flags);
      const run = spawnSync(exe, [], { encoding: "utf8", timeout: 10_000 });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(expected);

      const app = join(dir, "app");
      mkdirSync(join(app, "database", "migrations"), { recursive: true });
      const artisan = buildNative(consoleProbe, dir, flags);
      const database = join(dir, "queue.sqlite");
      const cmd = (args: string[], extra: Record<string, string> = {}) =>
        spawnSync(artisan, args, {
          cwd: app,
          encoding: "utf8",
          env: { ...process.env, DB_DATABASE: database, ...extra },
          timeout: 20_000,
        });
      const ok = (args: string[], extra: Record<string, string> = {}) => {
        const result = cmd(args, extra);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        return result.stdout;
      };

      ok(["dispatch", "default"]);
      ok(["dispatch", "high"]);
      // --queue lists queues in priority order.
      const worked = ok(["queue:work", "--queue=high,default", "--once"]);
      expect(worked).toMatch(
        /^  \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} SendInvoice RUNNING\ninvoice 7 sent\n  \S+ \S+ SendInvoice DONE\n$/,
      );
      const db = new Database(database, { readonly: true });
      const queues = () =>
        (db.query("SELECT queue FROM jobs").all() as { queue: string }[]).map(
          (r) => r.queue,
        );
      expect(queues()).toEqual(["default"]);

      const failing = ok(["queue:work", "--stop-when-empty"], {
        FAIL_INVOICES: "1",
      });
      expect(failing).toContain("SendInvoice FAIL");
      expect(queues()).toEqual([]);
      const failed = db
        .query("SELECT uuid, connection, queue, exception FROM failed_jobs")
        .all() as {
        uuid: string;
        connection: string;
        queue: string;
        exception: string;
      }[];
      expect(failed).toHaveLength(1);
      const uuid = failed[0]!.uuid;
      expect(failed[0]).toMatchObject({
        connection: "database",
        queue: "default",
        exception: "smtp unavailable",
      });
      expect(ok(["queue:failed"])).toMatch(
        new RegExp(`^  \\S+ \\S+ ${uuid} database@default SendInvoice\\n$`),
      );
      expect(ok(["queue:retry", uuid])).toBe(
        `The failed job [${uuid}] has been pushed back onto the queue.\n`,
      );
      expect(queues()).toEqual(["default"]);
      expect(ok(["queue:failed"])).toBe("No failed jobs found.\n");
      expect(ok(["queue:work", "--stop-when-empty"])).toContain(
        "invoice 7 sent\n",
      );

      // Worker --tries keeps a failing job until its attempts run out.
      ok(["dispatch", "default"]);
      const retried = ok(
        ["queue:work", "--stop-when-empty", "--tries=2", "--max-jobs=1"],
        { FAIL_INVOICES: "1" },
      );
      expect(retried).toContain("FAIL");
      expect(
        db.query("SELECT attempts FROM jobs").all() as { attempts: number }[],
      ).toEqual([{ attempts: 1 }]);
      ok(["queue:work", "--stop-when-empty", "--tries=2"], {
        FAIL_INVOICES: "1",
      });
      expect(queues()).toEqual([]);
      const second = (
        db.query("SELECT uuid FROM failed_jobs").get() as { uuid: string }
      ).uuid;
      const missing = cmd(["queue:retry", "nope"]);
      expect(missing.status).toBe(1);
      expect(missing.stdout).toBe(
        "Unable to find failed job with ID [nope].\n",
      );
      expect(ok(["queue:forget", second])).toBe(
        "Failed job deleted successfully.\n",
      );
      expect(cmd(["queue:forget", second]).stdout).toBe(
        "No failed job matches the given ID.\n",
      );
      ok(["dispatch", "mail"]);
      ok(["dispatch", "mail"]);
      expect(ok(["queue:clear", "mail"])).toBe(
        "Cleared 2 jobs from the [mail] queue.\n",
      );
      expect(ok(["queue:flush"])).toBe(
        "All failed jobs deleted successfully.\n",
      );
      expect(ok(["queue:retry", "all"])).toBe("No retryable jobs found.\n");
      for (const bad of [
        ["queue:work", "--tries=x"],
        ["queue:work", "--unknown"],
        ["queue:failed", "x"],
        ["queue:retry"],
        ["queue:clear", "a", "b"],
      ]) {
        expect(cmd(bad).status).toBe(2);
      }
      db.close();

      // Generators
      expect(ok(["make:queue-table"])).toMatch(
        /^Migration \[database\/migrations\/\d{4}_\d{2}_\d{2}_\d{6}_create_jobs_table\.bpl\] created successfully\.\n$/,
      );
      expect(ok(["make:queue-failed-table"])).toContain(
        "_create_failed_jobs_table.bpl] created successfully.",
      );
      expect(ok(["make:queue-batches-table"])).toContain(
        "_create_job_batches_table.bpl] created successfully.",
      );
      expect(cmd(["make:queue-table"]).stdout).toBe(
        "A create_jobs_table migration already exists.\n",
      );
      expect(ok(["make:job", "SendWelcomeEmail"])).toBe(
        "Job [app/jobs/send_welcome_email.bpl] created successfully.\n",
      );
      ok(["make:job", "PruneNotes"]);
      expect(readFileSync(join(app, "app", "jobs.bpl"), "utf8")).toBe(
        "# Generated by `make:job` from app/jobs/. Each job exports `register`.\n" +
          'import [Queue] from "bpl-laravel/queue";\n' +
          'import * as job1 from "./jobs/prune_notes.bpl";\n' +
          'import * as job2 from "./jobs/send_welcome_email.bpl";\n\n' +
          "export defineJobs;\n\n" +
          "frame defineJobs(queue: *Queue) {\n" +
          "    job1.register(queue);\n" +
          "    job2.register(queue);\n" +
          "}\n",
      );
      expect(
        readFileSync(
          join(app, "app", "jobs", "send_welcome_email.bpl"),
          "utf8",
        ),
      ).toContain(
        'queue.handle<SendWelcomeEmail>("SendWelcomeEmail", handle);',
      );
      expect(cmd(["make:job", "SendWelcomeEmail"]).status).toBe(1);
      expect(cmd(["make:job", "lower"]).status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  240_000,
);
