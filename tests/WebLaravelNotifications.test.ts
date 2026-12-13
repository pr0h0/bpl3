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
const skip = process.platform !== "linux" || !sqlitePath.includes("/");

const source = String.raw`import [SQLite], [Statement] from "bpl-sqlite";
import [Schema], [Blueprint] from "bpl-laravel/database";
import [Mailer], [MailMessage] from "bpl-laravel/mail";
import [Notifiable], [Notification], [DatabaseNotification], [Notifier] from "bpl-laravel/notifications";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

extern strstr(haystack: string, needle: string) ret string;

struct InvoiceData {
    invoice_id: int,
    amount: int,
}

frame fixedClock() ret long {
    return 1700000000;
}

frame laterClock() ret long {
    return 1700000600;
}

frame notifications(table: *Blueprint) {
    table.uuid("id").primary();
    table.string("type", 255);
    table.morphs("notifiable");
    table.text("data");
    table.timestamp("read_at").nullable();
    table.timestamps();
}

frame invoicePaid(amount: int) ret Notification {
    local notification: Notification = Notification.new("App\\Notifications\\InvoicePaid");
    notification.via("mail").via("database");
    notification.greeting("Hi Taylor!").line("One of your invoices has been paid!").line("Amount: <b>$99</b>").action("View Invoice", "https://example.com/invoice/1?a=1&b=2").line("Thank you for using our application!");
    local data: InvoiceData = InvoiceData { invoice_id: 1, amount: amount };
    notification.dataFrom<InvoiceData>(&data);
    return notification;
}

frame check(label: string, run: Lambda<void>()) {
    try {
        run();
        printf("%s: ok\n", label);
    } catch (error: string) {
        printf("%s: %s\n", label, error);
    }
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    local schema: Schema = Schema.new(&db);
    schema.create("notifications", notifications);
    local index: Statement = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'notifications' AND sql IS NOT NULL");
    loop (index.step()) {
        printf("index: %s\n", index.text(0));
    }
    index.close();

    local mailer: Mailer = Mailer.array();
    mailer.alwaysFrom("hello@example.com", "Laravel");
    local notifier: Notifier = Notifier.new(&mailer, &db);
    notifier.useClock(fixedClock);
    notifier.useAppName("Laravel");
    local user: Notifiable = Notifiable.new("App\\Models\\User", 7, "taylor@example.com", "Taylor Otwell");
    local other: Notifiable = Notifiable.new("App\\Models\\User", 8, "abigail@example.com", nullptr);

    local paid: Notification = invoicePaid(99);
    local id: String = notifier.send(&user, &paid);
    local second: Notification = invoicePaid(150);
    notifier.useClock(laterClock);
    local secondId: String = notifier.send(&user, &second);
    local plain: Notification = Notification.new("ProjectArchived");
    plain.via("mail").error().line("The project was archived.");
    local _ignored: String = notifier.send(&other, &plain);
    _ignored.destroy();

    mailer.assertSentTimes("App\\Notifications\\InvoicePaid", 2);
    mailer.assertSent("ProjectArchived");
    local mail: *MailMessage = mailer.sent().get(0);
    printf("mail: to=%d subject=%s\n", cast<int>(mail.hasTo("taylor@example.com")), mail.getSubject());
    printf("--- text\n%s--- html\n%s---\n", mail.getText(), mail.getHtml());
    local archived: *MailMessage = mailer.sent().get(2);
    printf("archived: %s\n%s", archived.getSubject(), archived.getText());

    printf("count=%d unread=%d other=%d\n", notifier.count(&user, false), notifier.unreadCount(&user), notifier.count(&other, false));
    local list: Array<DatabaseNotification> = notifier.notifications(&user);
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        local row: *DatabaseNotification = list.getRef(i);
        printf("row: newest=%d kind=%s data=%s read=%d created=%s\n", cast<int>(strstr(row.id.data, secondId.data) != nullptr), row.kind.data, row.data.data, cast<int>(row.read()), row.createdAt.data);
        row.destroy();
    }
    list.destroy();
    local stored: Statement = db.prepare("SELECT notifiable_type, notifiable_id, updated_at FROM notifications WHERE id = ?");
    stored.bindText(1, id.data);
    stored.step();
    printf("stored: %s %d %s\n", stored.text(0), cast<int>(stored.integer(1)), stored.text(2));
    stored.close();

    printf("markAsRead=%d again=%d unread=%d\n", cast<int>(notifier.markAsRead(id.data)), cast<int>(notifier.markAsRead(id.data)), notifier.unreadCount(&user));
    local unread: Array<DatabaseNotification> = notifier.unreadNotifications(&user);
    printf("unread list=%d\n", unread.len());
    loop (local i: int = 0; i < unread.len(); i = i + 1) {
        unread.getRef(i).destroy();
    }
    unread.destroy();
    printf("markAsUnread=%d unread=%d\n", cast<int>(notifier.markAsUnread(id.data)), notifier.unreadCount(&user));
    printf("markAllAsRead=%d unread=%d\n", notifier.markAllAsRead(&user), notifier.unreadCount(&user));
    printf("delete=%d count=%d\n", cast<int>(notifier.deleteNotification(secondId.data)), notifier.count(&user, false));

    # A custom mail and an on-demand notifiable.
    local custom: MailMessage = MailMessage.new();
    custom.mailable("Welcome").subject("Custom subject").text("Custom body");
    local welcome: Notification = Notification.new("WelcomeNotification");
    welcome.via("mail").mailUsing(&custom);
    local guest: Notifiable = Notifiable.route("guest@example.com", nullptr);
    local _guestId: String = notifier.send(&guest, &welcome);
    _guestId.destroy();
    local last: *MailMessage = mailer.sent().get(3);
    printf("custom: to=%d subject=%s text=%s\n", cast<int>(last.hasTo("guest@example.com")), last.getSubject(), last.getText());
    local storeGuest: Notification = Notification.new("Stored");
    storeGuest.via("database");
    local guests: *Notifier = &notifier;
    local guestPtr: *Notifiable = &guest;
    local storePtr: *Notification = &storeGuest;
    check("on-demand database", || { local _x: String = guests.send(guestPtr, storePtr); });
    check("driver", || {
        local bad: Notification = Notification.new("Bad");
        bad.via("slack");
    });

    # Notification::fake() and its assertions.
    notifier.fake();
    local fakes: *Notifier = &notifier;
    local userPtr: *Notifiable = &user;
    local otherPtr: *Notifiable = &other;
    check("nothing", || { fakes.assertNothingSent(); });
    local fakePaid: String = notifier.send(&user, &paid);
    fakePaid.destroy();
    local fakeAgain: String = notifier.send(&user, &paid);
    fakeAgain.destroy();
    local fakeGuest: String = notifier.send(&guest, &welcome);
    fakeGuest.destroy();
    check("sentTo", || { fakes.assertSentTo(userPtr, "App\\Notifications\\InvoicePaid"); });
    check("sentTo other", || { fakes.assertSentTo(otherPtr, "App\\Notifications\\InvoicePaid"); });
    check("sentToTimes", || { fakes.assertSentToTimes(userPtr, "App\\Notifications\\InvoicePaid", 2); });
    check("sentToTimes wrong", || { fakes.assertSentToTimes(userPtr, "App\\Notifications\\InvoicePaid", 1); });
    check("notSentTo", || { fakes.assertNotSentTo(userPtr, "App\\Notifications\\InvoicePaid"); });
    check("nothingSentTo", || { fakes.assertNothingSentTo(otherPtr); });
    check("nothingSentTo user", || { fakes.assertNothingSentTo(userPtr); });
    check("onDemand", || { fakes.assertSentOnDemand("WelcomeNotification"); });
    check("count", || { fakes.assertCount(3); });
    check("count wrong", || { fakes.assertCount(5); });
    check("nothing wrong", || { fakes.assertNothingSent(); });
    printf("via mail=%d database=%d\n", cast<int>(notifier.sentVia(&user, "App\\Notifications\\InvoicePaid", "mail")), cast<int>(notifier.sentVia(&guest, "WelcomeNotification", "database")));
    printf("mails=%d\n", mailer.sent().len());

    storeGuest.destroy();
    guest.destroy();
    welcome.destroy();
    custom.destroy();
    id.destroy();
    secondId.destroy();
    plain.destroy();
    second.destroy();
    paid.destroy();
    other.destroy();
    user.destroy();
    notifier.destroy();
    mailer.destroy();
    db.close();
    return 0;
}
`;

test.skipIf(skip)(
  "Laravel notifications send mail and database notifications and fake them",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-notify-"));
    try {
      const exe = buildNative(source, out, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const result = spawnSync(exe, [], {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0" },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(
        [
          "index: notifications_notifiable_type_notifiable_id_index",
          "mail: to=1 subject=Invoice Paid",
          "--- text",
          "Hi Taylor!",
          "",
          "One of your invoices has been paid!",
          "",
          "Amount: <b>$99</b>",
          "",
          "View Invoice: https://example.com/invoice/1?a=1&b=2",
          "",
          "Thank you for using our application!",
          "",
          "Regards,",
          "Laravel",
          "",
          'If you\'re having trouble clicking the "View Invoice" button, copy and paste the URL below',
          "into your web browser: https://example.com/invoice/1?a=1&b=2",
          "--- html",
          "<!DOCTYPE html>",
          "<html>",
          "<body>",
          "<h1>Hi Taylor!</h1>",
          "<p>One of your invoices has been paid!</p>",
          "<p>Amount: &lt;b&gt;$99&lt;/b&gt;</p>",
          '<p><a href="https://example.com/invoice/1?a=1&amp;b=2" class="button button-primary" target="_blank" rel="noopener">View Invoice</a></p>',
          "<p>Thank you for using our application!</p>",
          "<p>Regards,<br>",
          "Laravel</p>",
          '<p class="subcopy">If you\'re having trouble clicking the "View Invoice" button, copy and paste the URL below into your web browser: <a href="https://example.com/invoice/1?a=1&amp;b=2">https://example.com/invoice/1?a=1&amp;b=2</a></p>',
          "</body>",
          "</html>",
          "---",
          "archived: Project Archived",
          "Whoops!",
          "",
          "The project was archived.",
          "",
          "Regards,",
          "Laravel",
          "count=2 unread=2 other=0",
          'row: newest=1 kind=App\\Notifications\\InvoicePaid data={"invoice_id":1,"amount":150} read=0 created=2023-11-14 22:23:20',
          'row: newest=0 kind=App\\Notifications\\InvoicePaid data={"invoice_id":1,"amount":99} read=0 created=2023-11-14 22:13:20',
          "stored: App\\Models\\User 7 2023-11-14 22:13:20",
          "markAsRead=1 again=0 unread=1",
          "unread list=1",
          "markAsUnread=1 unread=2",
          "markAllAsRead=2 unread=0",
          "delete=1 count=1",
          "custom: to=1 subject=Custom subject text=Custom body",
          "on-demand database: On-demand notifications cannot use the database channel",
          "driver: Driver [slack] not supported.",
          "nothing: ok",
          "sentTo: ok",
          "sentTo other: The expected [App\\Notifications\\InvoicePaid] notification was not sent.",
          "sentToTimes: ok",
          "sentToTimes wrong: Expected [App\\Notifications\\InvoicePaid] to be sent 1 times, but was sent 2 times.",
          "notSentTo: The unexpected [App\\Notifications\\InvoicePaid] notification was sent.",
          "nothingSentTo: ok",
          "nothingSentTo user: Notifications were sent unexpectedly.",
          "onDemand: ok",
          "count: ok",
          "count wrong: Expected 5 notifications to be sent, but 3 were sent.",
          "nothing wrong: Notifications were sent unexpectedly.",
          "via mail=1 database=0",
          "mails=4",
          "",
        ].join("\n"),
      );
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  240_000,
);
