import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";

// Mail::queue / Mail::later through the database queue, and MailFake's
// queued-mail assertions.
const probe = String.raw`import [Mailer], [MailMessage] from "bpl-laravel/mail";
import [Queue], [JobOptions], [Worker] from "bpl-laravel/queue";
import [SQLite], [Statement] from "bpl-sqlite";
import [String] from "std/string.bpl";
import free, printf from "std/c.bpl";

global NOW: long = 1700000000;

frame fakeClock() ret long {
    return NOW;
}

frame check(label: string, mailer: *Mailer, which: int) {
    try {
        switch (which) {
            case 0:
                mailer.assertNothingQueued();
                break;
            case 1:
                mailer.assertQueued("OrderShipped");
                break;
            case 2:
                mailer.assertQueued("Invoice");
                break;
            case 3:
                mailer.assertQueuedTimes("OrderShipped", 3);
                break;
            case 4:
                mailer.assertNotQueued("OrderShipped");
                break;
            case 5:
                mailer.assertQueuedCount(1);
                break;
            default:
                mailer.assertNothingSent();
                break;
        }
        printf("%s: passed\n", label);
    } catch (message: string) {
        printf("%s: %s\n", label, message);
        free(cast<*void>(message));
    }
}

frame build(message: *MailMessage) {
    local bytes: u8[4];
    bytes[0] = cast<u8>(0);
    bytes[1] = cast<u8>(255);
    bytes[2] = cast<u8>(10);
    bytes[3] = cast<u8>(66);
    message.mailable("OrderShipped").sender("shop@example.com", "Shop").recipient("ada@example.com", "Ada Lovelace").recipient("bob@example.com", nullptr).cc("cc@example.com", nullptr).bcc("audit@example.com", nullptr).replyTo("help@example.com", "Help").subject("Your order shipped").text("Tracking: 42").html("<p>Tracking: <b>42</b></p>").attachData("raw.bin", &bytes[0], 4, "application/octet-stream").header("X-Order", "42");
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) {
        return 2;
    }
    local db: SQLite = SQLite.open(":memory:");
    Queue.install(&db);
    local queue: Queue = Queue.database(&db);
    queue.useClock(fakeClock);
    local mailer: Mailer = Mailer.log(argv[1]);
    mailer.useClock(fakeClock);
    mailer.handleQueued(&queue);
    local worker: Worker = Worker.new(&queue);
    worker.quiet = true;

    local message: MailMessage = MailMessage.new();
    build(&message);
    local options: JobOptions = JobOptions.defaults();
    options.queue = "mail";
    local uuid: String = mailer.queue(&message, &queue, &options);
    printf("uuid=%d size=%ld\n", uuid.length, queue.size("mail"));
    uuid.destroy();
    mailer.later(60, &message, &queue).destroy();
    local row: Statement = db.prepare("SELECT queue, available_at - 1700000000, json_extract(payload, '$.job'), json_extract(json_extract(payload, '$.data'), '$.subject') FROM jobs ORDER BY id");
    loop (row.step()) {
        printf("  %s +%ld %s [%s]\n", row.text(0), row.integer(1), row.text(2), row.text(3));
    }
    row.close();

    # The JSON form round-trips every part of the message.
    local json: String = message.toJson();
    local copy: MailMessage = MailMessage.fromJson(json.toString());
    local again: String = copy.toJson();
    printf("round trip=%d\n", cast<int>(json.length == again.length));
    local original: String = message.render(NOW);
    local rebuilt: String = copy.render(NOW);
    printf("same headers=%d\n", cast<int>(original.length == rebuilt.length));
    original.destroy();
    rebuilt.destroy();
    json.destroy();
    again.destroy();
    copy.destroy();

    printf("processed=%d\n", worker.work("mail", 0, 0, true));
    NOW = NOW + 60;
    printf("processed=%d\n", worker.work("default", 0, 0, true));
    try {
        MailMessage.fromJson("{");
    } catch (problem: string) {
        printf("bad: %s\n", problem);
    }

    # MailFake records queued mail.
    local fake: Mailer = Mailer.array();
    fake.fake();
    check("nothing", &fake, 0);
    fake.queue(&message, &queue, &options).destroy();
    fake.later(30, &message, &queue).destroy();
    printf("queued=%d sent=%d jobs=%ld\n", fake.queued().len(), fake.sent().len(), queue.size("mail"));
    check("queued", &fake, 1);
    check("missing", &fake, 2);
    check("times", &fake, 3);
    check("not", &fake, 4);
    check("count", &fake, 5);
    check("nothing", &fake, 0);
    check("nothing sent", &fake, 6);
    fake.destroy();
    message.destroy();
    mailer.destroy();
    queue.destroy();
    db.close();
    return 0;
}
`;

const expected = `uuid=36 size=1
  mail +0 Illuminate\\Mail\\SendQueuedMailable [Your order shipped]
  default +60 Illuminate\\Mail\\SendQueuedMailable [Your order shipped]
round trip=1
same headers=1
processed=1
processed=1
bad: The queued mail could not be decoded.
nothing: passed
queued=2 sent=0 jobs=0
queued: passed
missing: The expected [Invoice] mailable was not queued.
times: The expected [OrderShipped] mailable was queued 2 times instead of 3 times.
not: The unexpected [OrderShipped] mailable was queued.
count: The total number of mailables queued was 2 instead of 1.
nothing: The following mailables were queued unexpectedly: OrderShipped, OrderShipped
nothing sent: passed
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel queued mail and MailFake queue assertions",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-queued-mail-"));
    try {
      const exe = buildNative(probe, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const log = join(dir, "laravel.log");
      const run = spawnSync(exe, [log], {
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...process.env,
          APP_ENV: "testing",
          ASAN_OPTIONS: "detect_leaks=1",
        },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(expected);
      const entries = readFileSync(log, "utf8");
      // Both queued copies were delivered with every part intact.
      expect(
        entries.match(/^\[2023-11-14 22:1\d:\d\d\] testing\.DEBUG: /gm),
      ).toHaveLength(2);
      expect(entries).toContain("From: Shop <shop@example.com>");
      expect(entries).toContain(
        "To: Ada Lovelace <ada@example.com>,\n bob@example.com",
      );
      expect(entries).toContain("Cc: cc@example.com");
      expect(entries).not.toContain("audit@example.com");
      expect(entries).toContain("Reply-To: Help <help@example.com>");
      expect(entries).toContain("Subject: Your order shipped");
      expect(entries).toContain("X-Order: 42");
      expect(entries).toContain("Tracking: 42");
      expect(entries).toContain("AP8KQg==");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  240_000,
);
