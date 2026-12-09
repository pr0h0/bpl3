import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// UrlGenerator: route() with query parameters, URL::signedRoute and
// temporarySignedRoute (HMAC-SHA256 of the URL under APP_KEY), signature
// validation (absolute, relative, ignored parameters, previous keys,
// expiry) and the `signed` middleware's 403.
const source = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [UrlGenerator] from "bpl-laravel/url";
import [Map] from "std/map.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf, free from "std/c.bpl";

global NOW: long = 1700000000;

frame clock() ret long {
    return NOW;
}

frame ok(req: *Request, res: *Response) {
    res.status(200).send(req.path);
}

frame dispatch(app: *Application, label: string, target: string, accept: string) {
    local raw: StringBuilder = StringBuilder.new(128);
    raw.append("GET ");
    raw.append(target);
    raw.append(" HTTP/1.1\r\nHost: x\r\nAccept: ");
    raw.append(accept);
    raw.append("\r\n\r\n");
    local req: Request = app.http.parseRequest(raw.toString());
    local res: Response = Response.new(-1);
    app.http.router.handle(&req, &res);
    printf("%s %d %s\n", label, res.status_code, res.headers.get("content-type").unwrapOr("-"));
    res.destroy();
    req.destroy();
    raw.destroy();
}

# The path and query of an absolute URL on http://x.
frame pathOf(url: *String) ret string {
    return cast<string>(&url.data[8]);
}

frame main() ret int {
    local app: Application = Application.new();
    local signer: UrlGenerator = UrlGenerator.new(&app.routes, "http://x/", "base64:c2VjcmV0");
    signer.useClock(clock);
    local checker: UrlGenerator = UrlGenerator.fromEnvironment(&app.routes);
    checker.useClock(clock);
    app.aliasParameterizedMiddleware("signed", checker.validateSignature);
    local signed: RouteGroup = app.group("");
    signed.withMiddleware("signed");
    signed.get("/unsubscribe/{user}", "unsubscribe", ok);
    signed.get("/", "home", ok);
    local relative: RouteGroup = app.group("");
    relative.withMiddleware("signed:relative");
    relative.get("/download/{file}", "download", ok);
    local ignoring: RouteGroup = app.group("");
    ignoring.withMiddleware("signed:utm");
    ignoring.get("/invite", "invite", ok);

    local parameters: Map<string, string> = Map<string, string>.new();
    parameters.set("user", "1");
    parameters.set("ref", "mail list");
    parameters.set("a", "x&y");
    local plain: String = signer.route("unsubscribe", &parameters, true);
    local plainRelative: String = signer.route("unsubscribe", &parameters, false);
    printf("route %s\nrelative %s\n", plain.data, plainRelative.data);
    plain.destroy();
    plainRelative.destroy();

    local user: Map<string, string> = Map<string, string>.new();
    user.set("user", "1");
    local forever: String = signer.signedRoute("unsubscribe", &user, 0, true);
    printf("signed %s\n", forever.data);
    dispatch(&app, "valid", pathOf(&forever), "text/html");
    local tampered: StringBuilder = StringBuilder.new(128);
    tampered.append("/unsubscribe/2");
    tampered.append(&forever.data[22]);
    dispatch(&app, "tampered", tampered.toString(), "text/html");
    dispatch(&app, "tampered json", tampered.toString(), "application/json");
    tampered.destroy();
    dispatch(&app, "unsigned", "/unsubscribe/1", "text/html");
    forever.destroy();

    local temporary: String = signer.temporarySignedRoute("unsubscribe", 60, &user, true);
    printf("temporary %s\n", temporary.data);
    dispatch(&app, "fresh", pathOf(&temporary), "text/html");
    NOW = NOW + 61;
    dispatch(&app, "expired", pathOf(&temporary), "text/html");
    temporary.destroy();

    local file: Map<string, string> = Map<string, string>.new();
    file.set("file", "a b.txt");
    local download: String = signer.signedRoute("download", &file, 0, false);
    printf("relative signed %s\n", download.data);
    dispatch(&app, "relative", download.data, "text/html");
    download.destroy();

    local invite: String = signer.signedRoute("invite", nullptr, 0, true);
    local tracked: StringBuilder = StringBuilder.new(128);
    tracked.append(pathOf(&invite));
    tracked.append("&utm=newsletter");
    dispatch(&app, "ignored utm", tracked.toString(), "text/html");
    tracked.destroy();
    local home: String = signer.signedRoute("home", nullptr, 0, true);
    printf("home %s\n", home.data);
    local rooted: StringBuilder = StringBuilder.new(96);
    rooted.appendChar('/');
    rooted.append(pathOf(&home));
    dispatch(&app, "home", rooted.toString(), "text/html");
    rooted.destroy();
    home.destroy();
    invite.destroy();

    local reserved: Map<string, string> = Map<string, string>.new();
    reserved.set("signature", "x");
    try {
        local bad: String = signer.signedRoute("home", &reserved, 0, true);
        bad.destroy();
    } catch (message: string) {
        printf("reserved: %s\n", message);
    }
    try {
        local missing: String = signer.route("unsubscribe", nullptr, true);
        missing.destroy();
    } catch (message: string) {
        printf("missing: %s\n", message);
        free(cast<*void>(message));
    }
    try {
        local unknown: String = signer.route("nope", nullptr, true);
        unknown.destroy();
    } catch (message: string) {
        printf("unknown: %s\n", message);
        free(cast<*void>(message));
    }

    parameters.destroy();
    user.destroy();
    file.destroy();
    reserved.destroy();
    signer.destroy();
    checker.destroy();
    app.destroy();
    return 0;
}
`;

const key = "base64:c2VjcmV0";
const sign = (url: string) =>
  createHmac("sha256", key).update(url).digest("hex");

test.skipIf(skip)(
  "Laravel signed URLs",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-signed-"));
    try {
      const exe = buildNative(source, dir, ["--clang-flag=-fsanitize=address"]);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        env: {
          ...process.env,
          APP_URL: "http://x",
          APP_KEY: "base64:bmV3",
          APP_PREVIOUS_KEYS: key,
          ASAN_OPTIONS: "detect_leaks=1",
        },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      const now = 1700000000;
      const forever = `http://x/unsubscribe/1?signature=${sign("http://x/unsubscribe/1")}`;
      const temporaryBase = `http://x/unsubscribe/1?expires=${now + 60}`;
      const temporary = `${temporaryBase}&signature=${sign(temporaryBase)}`;
      const download = `/download/a%20b.txt?signature=${sign("/download/a%20b.txt")}`;
      const home = `http://x?signature=${sign("http://x")}`;
      expect(run.stdout).toBe(
        [
          "route http://x/unsubscribe/1?a=x%26y&ref=mail%20list",
          "relative /unsubscribe/1?a=x%26y&ref=mail%20list",
          `signed ${forever}`,
          "valid 200 -",
          "tampered 403 text/html; charset=utf-8",
          "tampered json 403 application/json; charset=utf-8",
          "unsigned 403 text/html; charset=utf-8",
          `temporary ${temporary}`,
          "fresh 200 -",
          "expired 403 text/html; charset=utf-8",
          `relative signed ${download}`,
          "relative 200 -",
          "ignored utm 200 -",
          `home ${home}`,
          "home 200 -",
          'reserved: "Signature" is a reserved parameter when generating signed routes. Please rename your route parameter.',
          "missing: Missing required parameter for [Route: unsubscribe] [URI: /unsubscribe/{user}] [Missing parameter: user].",
          "unknown: Route [nope] not defined.",
          "",
        ].join("\n"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
