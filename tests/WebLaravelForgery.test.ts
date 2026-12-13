import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel 13's PreventRequestForgery (and the deprecated VerifyCsrfToken
// name, and the cookie-less verifyCsrf): a same-origin Sec-Fetch-Site
// passes without a token, same-site only after allowSameSite(), except()
// excludes URIs, useOriginOnly() answers other writes with 403 "Origin
// mismatch." and drops the XSRF-TOKEN cookie, flushState() resets it all,
// a mismatch is HTTP 419 "CSRF token mismatch.", and TestClient requests
// skip the check under APP_ENV=testing.
const source = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [SessionStore], [PreventRequestForgery], [VerifyCsrfToken], verifyCsrf from "bpl-laravel/session";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [Encrypter] from "bpl-laravel/encryption";
import [SQLite] from "bpl-sqlite";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame done(_req: *Request, res: *Response) {
    res.text("done");
}

frame send(client: *TestClient, verb: string, uri: string, site: string) {
    if (site == nullptr) {
        client.withoutHeader("Sec-Fetch-Site");
    } else {
        client.withHeader("Sec-Fetch-Site", site);
    }
    local response: TestResponse = client.call(verb, uri, "", "application/x-www-form-urlencoded", false);
    local value: Option<String> = response.cookieValue("XSRF-TOKEN", false);
    local cookie: bool = value.isSome();
    if (cookie) {
        local text: String = value.unwrap();
        text.destroy();
    }
    printf("%s %s [%s] => %d %s xsrf=%d\n", verb, uri, site, response.status(), response.content(), cast<int>(cookie));
    response.destroy();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    SessionStore.install(&db);
    local store: SessionStore = SessionStore.new(&db, "laravel_session", 3600, false);
    local encrypter: Encrypter = Encrypter.fromKey("base64:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "AES-256-CBC");
    local forgery: PreventRequestForgery = PreventRequestForgery.new(&encrypter, &store);
    local legacy: VerifyCsrfToken = VerifyCsrfToken.new(&encrypter, &store);
    legacy.withoutCookie();
    local app: Application = Application.new();
    local web: RouteGroup = app.group("");
    web.appendMiddleware(store.handle);
    web.appendMiddleware(forgery.handle);
    web.get("/form", "form", done);
    web.post("/submit", "submit", done);
    web.post("/webhooks/stripe", "stripe", done);
    web.post("/exact", "exact", done);
    web.post("/full", "full", done);
    local plain: RouteGroup = app.group("/plain");
    plain.appendMiddleware(store.handle);
    plain.appendMiddleware(verifyCsrf);
    plain.post("/submit", "plain.submit", done);
    local client: TestClient = TestClient.new(&app);

    send(&client, "GET", "/form", nullptr);
    send(&client, "POST", "/submit", nullptr);
    send(&client, "POST", "/submit", "same-origin");
    send(&client, "POST", "/submit", "same-site");
    send(&client, "POST", "/submit", "cross-site");
    send(&client, "POST", "/submit", "none");
    send(&client, "POST", "/plain/submit", nullptr);
    send(&client, "POST", "/plain/submit", "same-origin");
    PreventRequestForgery.allowSameSite(true);
    send(&client, "POST", "/submit", "same-site");
    send(&client, "POST", "/plain/submit", "same-site");
    PreventRequestForgery.except("webhooks/*");
    PreventRequestForgery.except("/exact/");
    PreventRequestForgery.except("http://localhost/full");
    PreventRequestForgery.except("webhooks/*");
    send(&client, "POST", "/webhooks/stripe", nullptr);
    send(&client, "POST", "/exact", nullptr);
    send(&client, "POST", "/full", nullptr);
    PreventRequestForgery.useOriginOnly(true);
    send(&client, "POST", "/submit", "cross-site");
    send(&client, "POST", "/submit", nullptr);
    send(&client, "POST", "/submit", "same-origin");
    send(&client, "GET", "/form", nullptr);
    send(&client, "POST", "/webhooks/stripe", "cross-site");
    PreventRequestForgery.flushState();
    send(&client, "POST", "/webhooks/stripe", nullptr);
    send(&client, "POST", "/submit", "same-site");
    send(&client, "GET", "/form", nullptr);

    client.destroy();
    app.destroy();
    encrypter.destroy();
    db.close();
    return 0;
}
`;

test.skipIf(skip)(
  "bpl-laravel PreventRequestForgery: origin checks, exclusions and tests",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-forgery-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-fsanitize=address",
        "--clang-flag=-l:libsqlite3.so.0",
      ]);
      const env = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ASAN_OPTIONS: "detect_leaks=1",
      };
      const run = spawnSync(exe, [], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env,
      });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      const mismatch = "419 CSRF token mismatch.";
      expect(run.stdout).toBe(
        [
          "GET /form [(null)] => 200 done xsrf=1",
          `POST /submit [(null)] => ${mismatch} xsrf=0`,
          "POST /submit [same-origin] => 200 done xsrf=1",
          `POST /submit [same-site] => ${mismatch} xsrf=0`,
          `POST /submit [cross-site] => ${mismatch} xsrf=0`,
          `POST /submit [none] => ${mismatch} xsrf=0`,
          `POST /plain/submit [(null)] => ${mismatch} xsrf=0`,
          "POST /plain/submit [same-origin] => 200 done xsrf=0",
          "POST /submit [same-site] => 200 done xsrf=1",
          "POST /plain/submit [same-site] => 200 done xsrf=0",
          "POST /webhooks/stripe [(null)] => 200 done xsrf=1",
          "POST /exact [(null)] => 200 done xsrf=1",
          "POST /full [(null)] => 200 done xsrf=1",
          "POST /submit [cross-site] => 403 Origin mismatch. xsrf=0",
          "POST /submit [(null)] => 403 Origin mismatch. xsrf=0",
          "POST /submit [same-origin] => 200 done xsrf=0",
          "GET /form [(null)] => 200 done xsrf=0",
          "POST /webhooks/stripe [cross-site] => 200 done xsrf=0",
          `POST /webhooks/stripe [(null)] => ${mismatch} xsrf=0`,
          `POST /submit [same-site] => ${mismatch} xsrf=0`,
          "GET /form [(null)] => 200 done xsrf=1",
          "",
        ].join("\n"),
      );
      // runningUnitTests(): TestClient requests skip the check while
      // APP_ENV is "testing".
      const testing = spawnSync(exe, [], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...env, APP_ENV: "testing" },
      });
      expect(testing.stderr).toBe("");
      expect(testing.stdout.split("\n")[1]).toBe(
        "POST /submit [(null)] => 200 done xsrf=1",
      );
      expect(testing.stdout).not.toContain("419");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
