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

// ShouldQueue notifications: one SendQueuedNotifications job per channel,
// delivered by the worker with the notification id chosen at send time.
const probe = String.raw`import [Notifier], [Notifiable], [Notification] from "bpl-laravel/notifications";
import [Mailer], [MailMessage] from "bpl-laravel/mail";
import [Queue], [JobOptions], [Worker] from "bpl-laravel/queue";
import [Schema], [Blueprint] from "bpl-laravel/database";
import [SQLite], [Statement] from "bpl-sqlite";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

global NOW: long = 1700000000;

frame fakeClock() ret long {
    return NOW;
}

frame notifications(table: *Blueprint) {
    table.uuid("id").primary();
    table.string("type", 255);
    table.morphs("notifiable");
    table.text("data");
    table.timestamp("read_at").nullable();
    table.timestamps();
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) {
        return 2;
    }
    local db: SQLite = SQLite.open(":memory:");
    local schema: Schema = Schema.new(&db);
    schema.create("notifications", notifications);
    Queue.install(&db);
    local queue: Queue = Queue.database(&db);
    queue.useClock(fakeClock);
    local mailer: Mailer = Mailer.log(argv[1]);
    mailer.useClock(fakeClock);
    mailer.alwaysFrom("hello@example.com", "Example");
    local notifier: Notifier = Notifier.new(&mailer, &db);
    notifier.useClock(fakeClock);
    notifier.useAppName("Example");
    notifier.handleQueued(&queue);
    local worker: Worker = Worker.new(&queue);
    worker.quiet = true;

    local user: Notifiable = Notifiable.new("App\\Models\\User", 7, "ada@example.com", "Ada");
    local paid: Notification = Notification.new("App\\Notifications\\InvoicePaid");
    paid.via("mail").via("database").subject("Invoice paid").greeting("Hello Ada!").line("Your invoice was paid.").action("View invoice", "https://example.com/invoices/1").line("Thanks!").data("{\"invoice\":1}");
    local options: JobOptions = JobOptions.defaults();
    options.queue = "notifications";
    local id: String = notifier.queue(&user, &paid, &queue, &options);
    printf("id=%d jobs=%ld\n", id.length, queue.size("notifications"));
    local row: Statement = db.prepare("SELECT json_extract(payload, '$.job'), json_extract(json_extract(payload, '$.data'), '$.channel'), json_extract(json_extract(payload, '$.data'), '$.id') = ? FROM jobs ORDER BY id");
    row.bindText(1, id.toString());
    loop (row.step()) {
        printf("  %s channel=%ld same id=%ld\n", row.text(0), row.integer(1), row.integer(2));
    }
    row.close();
    printf("stored before=%d\n", notifier.count(&user, false));
    printf("processed=%d\n", worker.work("notifications", 0, 0, true));
    local stored: Statement = db.prepare("SELECT id = ?, type, notifiable_type, notifiable_id, data FROM notifications");
    stored.bindText(1, id.toString());
    loop (stored.step()) {
        printf("  stored same id=%ld %s %s %ld %s\n", stored.integer(0), stored.text(1), stored.text(2), stored.integer(3), stored.text(4));
    }
    stored.close();
    id.destroy();

    # A custom mail message and an on-demand notifiable travel too.
    local guest: Notifiable = Notifiable.route("guest@example.com", "Guest");
    local custom: MailMessage = MailMessage.new();
    custom.mailable("Welcome").subject("Welcome!").text("Hi there");
    local welcome: Notification = Notification.new("Welcome");
    welcome.via("mail").mailUsing(&custom);
    custom.destroy();
    local later: JobOptions = JobOptions.defaults();
    later.delay = 30;
    notifier.queue(&guest, &welcome, &queue, &later).destroy();
    printf("too early=%d\n", worker.work("default", 0, 0, true));
    NOW = NOW + 30;
    printf("processed=%d\n", worker.work("default", 0, 0, true));

    local broken: Notification = Notification.new("Broken");
    broken.via("database");
    try {
        notifier.queue(&guest, &broken, &queue, &options).destroy();
    } catch (message: string) {
        printf("guest database: %s\n", message);
    }
    broken.destroy();

    # Notification::fake records queued notifications as sent.
    notifier.fake();
    notifier.queue(&user, &paid, &queue, &options).destroy();
    notifier.assertSentTo(&user, "App\\Notifications\\InvoicePaid");
    printf("faked jobs=%ld sent via mail=%d\n", queue.size("notifications"), cast<int>(notifier.sentVia(&user, "App\\Notifications\\InvoicePaid", "mail")));

    welcome.destroy();
    guest.destroy();
    paid.destroy();
    user.destroy();
    notifier.destroy();
    mailer.destroy();
    queue.destroy();
    db.close();
    return 0;
}
`;

const expected = `id=36 jobs=2
  Illuminate\\Notifications\\SendQueuedNotifications channel=1 same id=1
  Illuminate\\Notifications\\SendQueuedNotifications channel=2 same id=1
stored before=0
processed=2
  stored same id=1 App\\Notifications\\InvoicePaid App\\Models\\User 7 {"invoice":1}
too early=0
processed=1
guest database: On-demand notifications cannot use the database channel
faked jobs=0 sent via mail=1
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel queued notifications",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-queued-notify-"));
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
      expect(entries).toContain("To: Ada <ada@example.com>");
      expect(entries).toContain("Subject: Invoice paid");
      expect(entries).toContain("Hello Ada!");
      expect(entries).toContain("Your invoice was paid.");
      expect(entries).toContain("View invoice: https://example.com/invoices/1");
      expect(entries).toContain("Thanks!");
      expect(entries).toContain("To: Guest <guest@example.com>");
      expect(entries).toContain("Subject: Welcome!");
      expect(entries).toContain("Hi there");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  240_000,
);
