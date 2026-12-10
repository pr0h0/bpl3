import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's email verification: the `verified` middleware
// (EnsureEmailIsVerified) redirecting guests and unverified users to
// verification.notice or a named route, or answering JSON with 403; the
// VerifyEmail URL (a temporary signed verification.verify route with the
// key and sha1 of the email); EmailVerificationRequest authorize/fulfill
// with the Verified event; and the VerifyEmail notification. It also
// links bpl-laravel/mail with bpl-laravel/testing (bpl-http-client), whose
// socket externs used to conflict.
const source = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [UrlGenerator] from "bpl-laravel/url";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [Events] from "bpl-laravel/events";
import [EmailVerification], [Verified] from "bpl-laravel/verification";
import [Mailer] from "bpl-laravel/mail";
import [Notifiable], [Notification], [Notifier] from "bpl-laravel/notifications";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import printf, strcmp from "std/c.bpl";

global NOW: long = 1700000000;
global VERIFIED: bool[3];

struct User {
    id: String,
    email: String,
}

frame clock() ret long {
    return NOW;
}

frame resolveUser(req: *Request) ret Option<User> {
    local id: string = req.header("x-user").unwrapOr("");
    if ((strcmp(id, "1") == 0) || (strcmp(id, "2") == 0)) {
        local email: string = "ann@example.com";
        if (id[0] == '2') {
            email = "bob@example.com";
        }
        return Option<User>.Some(User { id: String.new(id), email: String.new(email) });
    }
    return Option<User>.None;
}

frame userKey(user: *User) ret string {
    return user.id.toString();
}

frame userEmail(user: *User) ret string {
    return user.email.toString();
}

frame isVerified(user: *User) ret bool {
    return VERIFIED[cast<int>(user.id.data[0] - '0')];
}

frame markVerified(user: *User) {
    VERIFIED[cast<int>(user.id.data[0] - '0')] = true;
}

frame releaseUser(user: *User) {
    user.id.destroy();
    user.email.destroy();
}

frame onVerified(event: *Verified<User>) {
    printf("event Verified %s\n", event.user.email.toString());
}

frame ok(req: *Request, res: *Response) {
    res.status(200).send(req.path);
}

struct VerifyRoute {
    verification: *EmailVerification<User>,

    frame handle(this: *VerifyRoute, req: *Request, res: *Response) {
        if (this.verification.fulfill(req, res)) {
            res.redirect("/home");
        }
    }
}

frame dispatch(client: *TestClient, label: string, target: string, user: string, accept: string) {
    client.withHeader("X-User", user).withHeader("Accept", accept);
    local res: TestResponse = client.get(target);
    local location: string = res.header("location");
    if (location == nullptr) {
        location = "-";
    }
    printf("%s %d %s %s\n", label, res.status(), location, res.content());
    res.destroy();
    client.withoutHeader("X-User").withoutHeader("Accept");
}

frame main() ret int {
    local app: Application = Application.new();
    local urls: UrlGenerator = UrlGenerator.new(&app.routes, "http://localhost/", "base64:c2VjcmV0");
    urls.useClock(clock);
    local events: Events = Events.new();
    events.listen<Verified<User>>(onVerified);
    local verification: EmailVerification<User> = EmailVerification<User>.new(&urls, resolveUser, userKey, userEmail, isVerified, markVerified, releaseUser);
    verification.setDispatcher(&events);
    app.aliasParameterizedMiddleware("signed", urls.validateSignature);
    app.aliasParameterizedMiddleware("verified", verification.ensureVerified);
    local web: RouteGroup = app.group("");
    web.get("/email/verify", "verification.notice", ok);
    web.get("/custom-notice", "custom.notice", ok);
    local route: VerifyRoute = VerifyRoute { verification: &verification };
    local signed: RouteGroup = app.group("");
    signed.withMiddleware("signed");
    signed.get("/email/verify/{id}/{hash}", "verification.verify", route.handle);
    local protected: RouteGroup = app.group("");
    protected.withMiddleware("verified");
    protected.get("/dashboard", "dashboard", ok);
    local custom: RouteGroup = app.group("");
    custom.withMiddleware("verified:custom.notice");
    custom.get("/billing", "billing", ok);

    local client: TestClient = TestClient.new(&app);
    dispatch(&client, "guest", "/dashboard", "", "text/html");
    dispatch(&client, "guest json", "/dashboard", "", "application/json");
    dispatch(&client, "unverified", "/dashboard", "1", "text/html");
    dispatch(&client, "custom", "/billing", "1", "text/html");
    local ann: User = User { id: String.new("1"), email: String.new("ann@example.com") };
    printf("should send=%d\n", cast<int>(verification.shouldSendNotification(&ann)));
    local link: String = verification.verificationUrl(&ann);
    printf("url %s\n", link.toString());
    local path: string = cast<string>(&link.data[16]);
    dispatch(&client, "other user", path, "2", "text/html");
    dispatch(&client, "other user json", path, "2", "application/json");
    dispatch(&client, "verify", path, "1", "text/html");
    dispatch(&client, "again", path, "1", "text/html");
    dispatch(&client, "verified", "/dashboard", "1", "text/html");
    NOW = NOW + 3601;
    dispatch(&client, "expired", path, "1", "text/html");
    link.destroy();

    local mailer: Mailer = Mailer.array();
    mailer.alwaysFrom("hello@example.com", "Laravel");
    local notifier: Notifier = Notifier.new(&mailer, nullptr);
    local to: Notifiable = Notifiable.route("ann@example.com", "Ann");
    local notification: Notification = verification.notification(&ann);
    local id: String = notifier.send(&to, &notification);
    printf("=== MAIL\nsubject=%s\n%s=== END\n", mailer.sent().get(0).getSubject(), mailer.sent().get(0).getText());
    id.destroy();
    notification.destroy();
    to.destroy();
    notifier.destroy();
    mailer.destroy();
    releaseUser(&ann);
    client.destroy();
    events.destroy();
    urls.destroy();
    app.destroy();
    return 0;
}
`;

// The URL VerifyEmail signs at 1700000000 + elapsed seconds, valid for 60
// minutes, HMAC-SHA256 under the raw app.key string, as Laravel signs.
function url(expiresAt: number): string {
  const hash = createHash("sha1").update("ann@example.com").digest("hex");
  const unsigned = `http://localhost/email/verify/1/${hash}?expires=${1700000000 + expiresAt}`;
  const signature = createHmac("sha256", "base64:c2VjcmV0")
    .update(unsigned)
    .digest("hex");
  return `${unsigned}&signature=${signature}`;
}

test.skipIf(skip)(
  "bpl-laravel verification: Laravel's email verification flow",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-verification-"));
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
        },
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(
        `guest 302 http://localhost/email/verify \n` +
          `guest json 403 - {"message":"Your email address is not verified."}\n` +
          `unverified 302 http://localhost/email/verify \n` +
          `custom 302 http://localhost/custom-notice \n` +
          `should send=1\n` +
          `url ${url(3600)}\n` +
          `other user 403 - This action is unauthorized.\n` +
          `other user json 403 - {"message":"This action is unauthorized."}\n` +
          `event Verified ann@example.com\n` +
          `verify 302 /home \n` +
          `again 302 /home \n` +
          `verified 200 - /dashboard\n` +
          `expired 403 - Invalid signature.\n` +
          `=== MAIL\n` +
          `subject=Verify Email Address\n` +
          `Hello!\n` +
          `\n` +
          `Please click the button below to verify your email address.\n` +
          `\n` +
          `Verify Email Address: ${url(7201)}\n` +
          `\n` +
          `If you did not create an account, no further action is required.\n` +
          `\n` +
          `Regards,\n` +
          `Laravel\n` +
          `\n` +
          `If you're having trouble clicking the "Verify Email Address" button, copy and paste the URL below\n` +
          `into your web browser: ${url(7201)}\n` +
          `=== END\n`,
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
