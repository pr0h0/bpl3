import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's exception reporting controls, keyed on thrown messages because
// BPL throws strings: dontReport() patterns (Str::is wildcards) and
// dontReportWhen() callbacks skip reports, level() picks the log level of
// matching messages, context() adds shared log context before "exception",
// stopIgnoring() reports HTTP exceptions with their Symfony class, and
// throttle() caps reports per minute. report() reports without rendering and
// rescue() runs a fallback after reporting (or not) a thrown string.
const source = String.raw`import [Application], [RouteGroup] from "bpl-laravel";
import [Request], [Response] from "bpl-express";
import [Exceptions], abort, report, rescue from "bpl-laravel/exceptions";
import [LogManager] from "bpl-laravel/log";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [JsonValue] from "bpl-json";
import printf from "std/c.bpl";

global NOW: long = 1796870400;

frame fixedClock() ret long {
    return 1796870400;
}
frame movingClock() ret long {
    return NOW;
}

frame boom(_req: *Request, _res: *Response) {
    throw "Database exploded";
}
frame gone(_req: *Request, _res: *Response) {
    abort(410, "Gone for good");
}
frame validation(_req: *Request, _res: *Response) {
    throw "Validation failed: name";
}

frame skipTenant(message: string) ret bool {
    return message[0] == 'T';
}
frame addContext(context: *JsonValue) {
    context.setString("user", "42");
}
frame failing() {
    throw "Payment declined";
}
frame fine() {
    printf("callback finished\n");
}
frame fallback() {
    printf("rescue fallback ran\n");
}

frame show(client: *TestClient, uri: string) {
    local response: TestResponse = client.get(uri);
    printf("%s -> %d\n", uri, response.status());
    response.destroy();
}

frame main() ret int {
    local logs: LogManager = LogManager.new(".");
    local logsOwner: *LogManager = &logs;
    defer logsOwner.destroy();
    logs.clock = fixedClock;
    local app: Application = Application.new();
    local appOwner: *Application = &app;
    defer appOwner.destroy();
    local routes: RouteGroup = app.group("");
    routes.get("/boom", "", boom);
    routes.get("/gone", "", gone);
    routes.get("/validation", "", validation);
    local exceptions: Exceptions = Exceptions.new();
    local exceptionsOwner: *Exceptions = &exceptions;
    defer exceptionsOwner.destroy();
    exceptions.useLogger(&logs);
    exceptions.dontReport("Validation failed:*").dontReportWhen(skipTenant);
    exceptions.level("*declined*", "warning").level("Disk*", "critical");
    exceptions.context(addContext);
    exceptions.register(&app);
    local client: TestClient = TestClient.new(&app);
    local clientOwner: *TestClient = &client;
    defer clientOwner.destroy();
    show(&client, "/boom");
    show(&client, "/gone");
    show(&client, "/validation");
    report("Tenant missing");
    report("Disk full");
    printf("rescue: %d\n", cast<int>(rescue(failing, fallback, true)));
    printf("rescue quiet: %d\n", cast<int>(rescue(failing, fallback, false)));
    printf("rescue fine: %d\n", cast<int>(rescue(fine, fallback, true)));
    exceptions.stopIgnoring();
    show(&client, "/gone");
    exceptions.clock = movingClock;
    exceptions.throttle(2);
    report("Burst one");
    report("Burst two");
    report("Burst three");
    NOW = NOW + 60;
    report("Next minute");
    return 0;
}
`;

const expectedLog =
  '[2026-12-10 02:40:00] production.ERROR: Database exploded {"user":"42","exception":"[object] (Exception(code: 0): Database exploded)"} \n[2026-12-10 02:40:00] production.CRITICAL: Disk full {"user":"42","exception":"[object] (Exception(code: 0): Disk full)"} \n[2026-12-10 02:40:00] production.WARNING: Payment declined {"user":"42","exception":"[object] (Exception(code: 0): Payment declined)"} \n[2026-12-10 02:40:00] production.ERROR: Gone for good {"user":"42","exception":"[object] (Symfony\\\\Component\\\\HttpKernel\\\\Exception\\\\GoneHttpException(code: 0): Gone for good)"} \n[2026-12-10 02:40:00] production.ERROR: Burst one {"user":"42","exception":"[object] (Exception(code: 0): Burst one)"} \n[2026-12-10 02:40:00] production.ERROR: Burst two {"user":"42","exception":"[object] (Exception(code: 0): Burst two)"} \n[2026-12-10 02:40:00] production.ERROR: Next minute {"user":"42","exception":"[object] (Exception(code: 0): Next minute)"} \n';

const expected =
  "/boom -> 500\n/gone -> 410\n/validation -> 500\nrescue fallback ran\nrescue: 0\nrescue fallback ran\nrescue quiet: 0\ncallback finished\nrescue fine: 1\n/gone -> 410\n";

test.skipIf(skip)(
  "bpl-laravel exceptions: dontReport, level, context, stopIgnoring, throttle, report and rescue",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-exreport-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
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
      expect(result.stdout).toBe(expected);
      expect(result.status).toBe(0);
      expect(
        readFileSync(join(dir, "storage", "logs", "laravel.log"), "utf8"),
      ).toBe(expectedLog);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
