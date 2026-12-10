import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's password reset broker: the PasswordBroker statuses (user,
// sent, throttled, token, reset), bcrypt-hashed tokens in the configured
// table with a "Y-m-d H:i:s" created_at, expiry, deleteExpired through
// auth:clear-resets, the timebox, and the ResetPassword notification.
const source = String.raw`import printf, strcmp, strlen from "std/c.bpl";
import [String] from "std/string.bpl";
import [Option] from "std/option.bpl";
import [SQLite], [Statement] from "bpl-sqlite";
import [Console] from "bpl-laravel";
import [Hash] from "bpl-laravel/hashing";
import [PasswordBroker], [ResetPassword] from "bpl-laravel/passwords";
import [Mailer] from "bpl-laravel/mail";
import [Notifiable], [Notification], [Notifier] from "bpl-laravel/notifications";

extern gettimeofday(tv: *long, tz: *void) ret int;

struct User {
    email: String,
}

global NOW: long = 1800000000;
global TOKEN: char[128];

frame clock() ret long {
    return NOW;
}

frame micros() ret long {
    local tv: long[2];
    gettimeofday(&tv[0], nullptr);
    return (tv[0] * 1000000) + tv[1];
}

frame findUser(email: string) ret Option<User> {
    if (strcmp(email, "taylor@example.com") == 0) {
        return Option<User>.Some(User { email: String.new(email) });
    }
    return Option<User>.None;
}

frame userEmail(user: *User) ret string {
    return user.email.toString();
}

frame releaseUser(user: *User) {
    user.email.destroy();
}

frame sendLink(user: *User, token: string) {
    local i: int = 0;
    loop (token[i] != 0) {
        TOKEN[i] = token[i];
        i = i + 1;
    }
    TOKEN[i] = 0;
    printf("notify %s (%d chars)\n", user.email.toString(), i);
}

frame failLink(_user: *User, _token: string) {
    throw "mailer down";
}

frame applyPassword(user: *User, password: string) {
    printf("save %s password=%s\n", user.email.toString(), password);
}

frame showRows(db: *SQLite) {
    local rows: Statement = db.prepare("SELECT email, token, created_at FROM resets ORDER BY email");
    loop (rows.step()) {
        local hashed: string = rows.text(1);
        local matches: bool = (strlen(hashed) == 60) && Hash.check(&TOKEN[0], hashed);
        printf("row %s %.4s len=%d check=%d at=%s\n", rows.text(0), hashed, cast<int>(strlen(hashed)), cast<int>(matches), rows.text(2));
    }
    rows.close();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    db.exec("CREATE TABLE resets (email TEXT PRIMARY KEY, token TEXT NOT NULL, created_at TEXT)");
    local broker: PasswordBroker<User> = PasswordBroker<User>.new(&db, findUser, userEmail, releaseUser);
    local started: long = micros();
    printf("missing: %s\n", broker.sendResetLink("nobody@example.com", sendLink));
    printf("timebox=%d\n", cast<int>((micros() - started) >= 200000));
    broker.useClock(clock);
    broker.setTimebox(0);
    printf("first: %s\n", broker.sendResetLink("taylor@example.com", sendLink));
    showRows(&db);
    printf("again: %s\n", broker.sendResetLink("taylor@example.com", sendLink));
    NOW = NOW + 60;
    printf("after 60s: %s\n", broker.sendResetLink("taylor@example.com", sendLink));
    printf("throttled: %s\n", broker.sendResetLink("taylor@example.com", failLink));
    NOW = NOW + 61;
    try {
        broker.sendResetLink("taylor@example.com", failLink);
    } catch (message: string) {
        printf("send failed: %s\n", message);
    }
    printf("kept: %s\n", broker.sendResetLink("taylor@example.com", sendLink));
    NOW = NOW + 60;
    printf("resend: %s\n", broker.sendResetLink("taylor@example.com", sendLink));
    printf("wrong token: %s\n", broker.reset("taylor@example.com", "nope", "secret", applyPassword));
    printf("unknown user: %s\n", broker.reset("nobody@example.com", &TOKEN[0], "secret", applyPassword));
    printf("reset: %s\n", broker.reset("taylor@example.com", &TOKEN[0], "secret", applyPassword));
    printf("reused: %s\n", broker.reset("taylor@example.com", &TOKEN[0], "secret", applyPassword));
    NOW = NOW + 3600;
    printf("later: %s\n", broker.sendResetLink("taylor@example.com", sendLink));
    NOW = NOW + 3599;
    local taylor: User = User { email: String.new("taylor@example.com") };
    printf("exists at 59:59=%d\n", cast<int>(broker.tokenExists(&taylor, &TOKEN[0])));
    NOW = NOW + 1;
    printf("exists at 60:00=%d\n", cast<int>(broker.tokenExists(&taylor, &TOKEN[0])));
    NOW = NOW + 1;
    printf("expired: %s\n", broker.reset("taylor@example.com", &TOKEN[0], "secret", applyPassword));
    releaseUser(&taylor);
    db.exec("INSERT INTO resets VALUES ('stale@example.com', 'x', '2027-01-15 08:00:00'), ('zed@example.com', 'x', '2027-01-15 11:00:00')");
    local console: Console = Console.new("artisan");
    broker.register(&console);
    local argv: string[3];
    argv[0] = "artisan";
    argv[1] = "auth:clear-resets";
    printf("exit=%d\n", console.run(2, &argv[0]));
    showRows(&db);
    argv[2] = "users";
    printf("exit=%d\n", console.run(3, &argv[0]));
    console.destroy();
    broker.destroy();
    db.close();

    local mailer: Mailer = Mailer.array();
    mailer.alwaysFrom("hello@example.com", "Laravel");
    local notifier: Notifier = Notifier.new(&mailer, nullptr);
    local user: Notifiable = Notifiable.route("taylor@example.com", "Taylor");
    local notification: Notification = ResetPassword.notification("http://localhost/reset-password/abc?email=taylor%40example.com", 60);
    local id: String = notifier.send(&user, &notification);
    printf("=== MAIL\nsubject=%s\n%s=== END\n", mailer.sent().get(0).getSubject(), mailer.sent().get(0).getText());
    id.destroy();
    notification.destroy();
    user.destroy();
    notifier.destroy();
    mailer.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "bpl-laravel passwords: Laravel's password reset broker",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-passwords-"));
    try {
      mkdirSync(join(dir, "main"));
      const exe = buildNative(source, join(dir, "main"), [
        "--clang-flag=-fsanitize=address",
        "--clang-flag=-l:libsqlite3.so.0",
      ]);
      const result = spawnSync(exe, [], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ASAN_OPTIONS: "detect_leaks=1",
          APP_KEY: "base64:2fl+Ktvkfl+Fuz4Qp/A75G2RTiWVA/ZoKZvp6fiiM10=",
          AUTH_PASSWORD_RESET_TOKEN_TABLE: "resets",
          BCRYPT_ROUNDS: "4",
        },
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(
        "missing: passwords.user\n" +
          "timebox=1\n" +
          "notify taylor@example.com (64 chars)\n" +
          "first: passwords.sent\n" +
          "row taylor@example.com $2y$ len=60 check=1 at=2027-01-15 08:00:00\n" +
          "again: passwords.throttled\n" +
          "notify taylor@example.com (64 chars)\n" +
          "after 60s: passwords.sent\n" +
          "throttled: passwords.throttled\n" +
          "send failed: mailer down\n" +
          "kept: passwords.throttled\n" +
          "notify taylor@example.com (64 chars)\n" +
          "resend: passwords.sent\n" +
          "wrong token: passwords.token\n" +
          "unknown user: passwords.user\n" +
          "save taylor@example.com password=secret\n" +
          "reset: passwords.reset\n" +
          "reused: passwords.token\n" +
          "notify taylor@example.com (64 chars)\n" +
          "later: passwords.sent\n" +
          "exists at 59:59=1\n" +
          "exists at 60:00=1\n" +
          "expired: passwords.token\n" +
          "Expired password reset tokens cleared successfully.\n" +
          "exit=0\n" +
          "row zed@example.com x len=1 check=0 at=2027-01-15 11:00:00\n" +
          "Expired password reset tokens cleared successfully.\n" +
          "exit=0\n" +
          "=== MAIL\n" +
          "subject=Reset your password\n" +
          "Hello!\n" +
          "\n" +
          "You are receiving this email because we received a password reset request for your account.\n" +
          "\n" +
          "Reset Password: http://localhost/reset-password/abc?email=taylor%40example.com\n" +
          "\n" +
          "This password reset link will expire in 60 minutes.\n" +
          "\n" +
          "If you did not request a password reset, no further action is required.\n" +
          "\n" +
          "Regards,\n" +
          "Laravel\n" +
          "\n" +
          'If you\'re having trouble clicking the "Reset Password" button, copy and paste the URL below\n' +
          "into your web browser: http://localhost/reset-password/abc?email=taylor%40example.com\n" +
          "=== END\n",
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
