import { createHash } from "node:crypto";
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

// RateLimiter over the cache and the ThrottleRequests route middleware with
// numeric and named limits.
const probe = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [Cache], [RateLimiter] from "bpl-laravel/cache";
import [Limit], [ThrottleRequests] from "bpl-laravel/throttle";
import [SQLite], [Statement] from "bpl-sqlite";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf from "std/c.bpl";

global NOW: long = 1700000000;
global RAN: int = 0;

frame fakeClock() ret long {
    return NOW;
}

frame ok(_req: *Request, res: *Response) {
    res.status(200).send("ok");
}

frame userFrom(req: *Request) ret Option<String> {
    local header: Option<string> = req.header("x-user");
    if (header.isSome()) {
        return Option<String>.Some(String.new(header.unwrap()));
    }
    return Option<String>.None;
}

frame apiLimit(req: *Request) ret Limit {
    if (req.header("x-vip").isSome()) {
        return Limit.none();
    }
    local limit: Limit = Limit.perMinute(2);
    return limit.by(req.header("x-user").unwrapOr("guest"));
}

frame dispatch(app: *Application, raw: string) {
    local req: Request = app.http.parseRequest(raw);
    local res: Response = Response.new(-1);
    app.http.router.handle(&req, &res);
    printf("%d limit=%s remaining=%s retry=%s reset=%s type=%s\n", res.status_code, res.headers.get("x-ratelimit-limit").unwrapOr("-"), res.headers.get("x-ratelimit-remaining").unwrapOr("-"), res.headers.get("retry-after").unwrapOr("-"), res.headers.get("x-ratelimit-reset").unwrapOr("-"), res.headers.get("content-type").unwrapOr("-"));
    res.destroy();
    req.destroy();
}

frame work() {
    RAN = RAN + 1;
}

frame dumpCache(db: *SQLite) {
    local row: Statement = db.prepare("SELECT key, value, expiration - 1700000000 FROM cache ORDER BY key");
    loop (row.step()) {
        printf("  %s = %s (+%ld)\n", row.text(0), row.text(1), row.integer(2));
    }
    row.close();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    Cache.install(&db);
    local cache: Cache = Cache.database(&db, "app_");
    cache.useClock(fakeClock);

    local limiter: RateLimiter = RateLimiter.new(&cache);
    printf("hit=%ld hit=%ld attempts=%ld remaining=%ld too many=%d\n", limiter.hit("send:1", 60), limiter.hit("send:1", 60), limiter.attempts("send:1"), limiter.remaining("send:1", 3), cast<int>(limiter.tooManyAttempts("send:1", 2)));
    printf("available in=%ld\n", limiter.availableIn("send:1"));
    dumpCache(&db);
    NOW = NOW + 61;
    printf("after window too many=%d attempts=%ld\n", cast<int>(limiter.tooManyAttempts("send:1", 2)), limiter.attempts("send:1"));
    printf("hit=%ld\n", limiter.hit("send:1", 60));
    printf("attempt=%d attempt=%d attempt=%d ran=%d\n", cast<int>(limiter.attempt("job", 2, work, 30)), cast<int>(limiter.attempt("job", 2, work, 30)), cast<int>(limiter.attempt("job", 2, work, 30)), RAN);
    printf("increment=%ld decrement=%ld\n", limiter.increment("bulk", 60, 5), limiter.decrement("bulk", 60, 2));
    limiter.clear("job");
    printf("cleared attempts=%ld available=%ld\n", limiter.attempts("job"), limiter.availableIn("job"));
    printf("reset=%d\n", cast<int>(limiter.resetAttempts("bulk")));
    local entities: StringBuilder = StringBuilder.new(32);
    RateLimiter.clean("a&b<c>\"d'e", &entities);
    printf("clean=%s\n", entities.toString());
    entities.destroy();

    local throttle: ThrottleRequests = ThrottleRequests.new(&cache);
    throttle.resolveUserUsing(userFrom);
    throttle.define("api", apiLimit);
    local app: Application = Application.new();
    app.aliasParameterizedMiddleware("throttle", throttle.handle);
    local limited: RouteGroup = app.group("");
    limited.withMiddleware("throttle:2,1");
    limited.get("/limited", "limited", ok);
    local api: RouteGroup = app.group("");
    api.withMiddleware("throttle:api");
    api.get("/api", "api", ok);
    local plain: RouteGroup = app.group("");
    plain.withMiddleware("throttle");
    plain.get("/plain", "plain", ok);

    dispatch(&app, "GET /limited HTTP/1.1\r\nHost: x\r\n\r\n");
    dispatch(&app, "GET /limited HTTP/1.1\r\nHost: x\r\n\r\n");
    dispatch(&app, "GET /limited HTTP/1.1\r\nHost: x\r\n\r\n");
    dispatch(&app, "GET /limited HTTP/1.1\r\nHost: x\r\nAccept: application/json\r\n\r\n");
    dispatch(&app, "GET /limited HTTP/1.1\r\nHost: x\r\nX-User: 7\r\n\r\n");
    NOW = NOW + 30;
    dispatch(&app, "GET /limited HTTP/1.1\r\nHost: x\r\n\r\n");
    NOW = NOW + 31;
    dispatch(&app, "GET /limited HTTP/1.1\r\nHost: x\r\n\r\n");
    dispatch(&app, "GET /api HTTP/1.1\r\nHost: x\r\nX-User: 9\r\n\r\n");
    dispatch(&app, "GET /api HTTP/1.1\r\nHost: x\r\nX-User: 9\r\n\r\n");
    dispatch(&app, "GET /api HTTP/1.1\r\nHost: x\r\nX-User: 9\r\n\r\n");
    dispatch(&app, "GET /api HTTP/1.1\r\nHost: x\r\nX-User: 10\r\n\r\n");
    dispatch(&app, "GET /api HTTP/1.1\r\nHost: x\r\nX-User: 9\r\nX-Vip: 1\r\n\r\n");
    dispatch(&app, "GET /plain HTTP/1.1\r\nHost: x\r\n\r\n");
    local keys: Statement = db.prepare("SELECT key FROM cache WHERE key NOT LIKE '%:timer' AND key LIKE 'app_%' AND length(key) > 30 ORDER BY key");
    loop (keys.step()) {
        printf("  key %s\n", keys.text(0));
    }
    keys.close();
    throttle.destroy();
    app.destroy();
    cache.destroy();
    db.close();
    return 0;
}
`;

const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");
const md5 = (text: string) => createHash("md5").update(text).digest("hex");

const keys = [
  `app_${md5("api10")}`,
  `app_${md5("api9")}`,
  `app_${sha1("|")}`,
  `app_${sha1("7")}`,
].sort();

const expected = `hit=1 hit=2 attempts=2 remaining=1 too many=1
available in=60
  app_send:1 = i:2; (+60)
  app_send:1:timer = i:1700000060; (+60)
after window too many=0 attempts=0
hit=1
attempt=1 attempt=1 attempt=0 ran=2
increment=5 decrement=3
cleared attempts=0 available=0
reset=1
clean=aablcgqd&#039;e
200 limit=2 remaining=1 retry=- reset=- type=-
200 limit=2 remaining=0 retry=- reset=- type=-
429 limit=2 remaining=0 retry=60 reset=1700000121 type=text/html; charset=utf-8
429 limit=2 remaining=0 retry=60 reset=1700000121 type=application/json; charset=utf-8
200 limit=2 remaining=1 retry=- reset=- type=-
429 limit=2 remaining=0 retry=30 reset=1700000121 type=text/html; charset=utf-8
200 limit=2 remaining=1 retry=- reset=- type=-
200 limit=2 remaining=1 retry=- reset=- type=-
200 limit=2 remaining=0 retry=- reset=- type=-
429 limit=2 remaining=0 retry=60 reset=1700000182 type=text/html; charset=utf-8
200 limit=2 remaining=1 retry=- reset=- type=-
200 limit=- remaining=- retry=- reset=- type=-
200 limit=60 remaining=58 retry=- reset=- type=-
${keys.map((key) => `  key ${key}`).join("\n")}
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel rate limiter and throttle middleware",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-throttle-"));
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
  240_000,
);
