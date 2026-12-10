import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's exception handler: abort()/abortIf()/abortUnless() raise HTTP
// exceptions, unmatched routes become "The route x could not be found."
// 404s, uncaught failures are reported to the log (HTTP exceptions are not)
// and rendered as JSON for requests that expect it, through the
// errors.<status> view or the errors.4xx/5xx fallback, or as Laravel's
// minimal error page. reportable() callbacks can stop reporting and
// renderable() callbacks can take over the response. APP_DEBUG exposes the
// message and the exception class. The second run adds errors/4xx.
const source = String.raw`import [Application], [RouteGroup] from "bpl-laravel";
import [Request], [Response] from "bpl-express";
import [Exceptions], abort, abortIf, abortUnless from "bpl-laravel/exceptions";
import [LogManager] from "bpl-laravel/log";
import [Views] from "bpl-laravel/view";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [Env] from "std/env.bpl";
import printf from "std/c.bpl";

frame fixedClock() ret long {
    return 1796870400;
}

frame ok(_req: *Request, res: *Response) {
    res.text("fine");
}
frame missing(_req: *Request, _res: *Response) {
    abort(404, "");
}
frame forbidden(_req: *Request, _res: *Response) {
    abortUnless(false, 403, "You shall not pass <here>");
}
frame teapot(_req: *Request, _res: *Response) {
    abortIf(true, 418, "");
}
frame gone(_req: *Request, _res: *Response) {
    abort(410, "Gone for good");
}
frame boom(_req: *Request, _res: *Response) {
    throw "Database exploded: ünï";
}
frame number(_req: *Request, _res: *Response) {
    throw 7;
}
frame partial(_req: *Request, res: *Response) {
    res.status(200).write("partial ");
    throw "late failure";
}
frame caught(_req: *Request, res: *Response) {
    try {
        abort(404, "inner");
    } catch (_message: string) {
        res.text("strings do not catch aborts");
        return;
    } catch {
        res.text("caught the abort");
    }
}

frame quiet(message: string) ret bool {
    printf("reportable saw: %s\n", message);
    return message[0] != 'Q';
}
frame quietRoute(_req: *Request, _res: *Response) {
    throw "Quiet failure";
}
frame custom(_req: *Request, res: *Response, status: int, _message: string) ret bool {
    if (status == 409) {
        res.status(409).text("custom renderer");
        return true;
    }
    return false;
}
frame conflict(_req: *Request, _res: *Response) {
    abort(409, "conflict");
}

frame show(client: *TestClient, label: string, uri: string) {
    local response: TestResponse = client.get(uri);
    printf("== %s %s -> %d [%s]\n%s\n", label, uri, response.status(), response.header("Content-Type"), response.content());
    response.destroy();
}

frame main(_argc: int, argv: *string) ret int {
    local logs: LogManager = LogManager.new(".");
    local logsOwner: *LogManager = &logs;
    defer logsOwner.destroy();
    logs.clock = fixedClock;
    local views: Views = Views.new(argv[1]);
    local viewsOwner: *Views = &views;
    defer viewsOwner.destroy();
    local app: Application = Application.new();
    local appOwner: *Application = &app;
    defer appOwner.destroy();
    local routes: RouteGroup = app.group("");
    routes.get("/ok", "ok", ok);
    routes.get("/missing", "missing", missing);
    routes.get("/forbidden", "forbidden", forbidden);
    routes.get("/teapot", "teapot", teapot);
    routes.get("/gone", "gone", gone);
    routes.get("/boom", "boom", boom);
    routes.get("/number", "number", number);
    routes.get("/partial", "partial", partial);
    routes.get("/caught", "caught", caught);
    routes.get("/quiet", "quietRoute", quietRoute);
    routes.get("/conflict", "conflict", conflict);
    local exceptions: Exceptions = Exceptions.new();
    local exceptionsOwner: *Exceptions = &exceptions;
    defer exceptionsOwner.destroy();
    exceptions.useLogger(&logs).useViews(&views).reportable(quiet).renderable(custom);
    exceptions.register(&app);
    local client: TestClient = TestClient.new(&app);
    local clientOwner: *TestClient = &client;
    defer clientOwner.destroy();
    show(&client, "html", "/ok");
    show(&client, "html", "/missing");
    show(&client, "html", "/nowhere/else");
    show(&client, "html", "/forbidden");
    show(&client, "html", "/teapot");
    show(&client, "html", "/gone");
    show(&client, "html", "/boom");
    show(&client, "html", "/number");
    show(&client, "html", "/partial");
    show(&client, "html", "/caught");
    show(&client, "html", "/quiet");
    show(&client, "html", "/conflict");
    client.withHeader("Accept", "application/json");
    show(&client, "json", "/missing");
    show(&client, "json", "/nowhere");
    show(&client, "json", "/forbidden");
    show(&client, "json", "/boom");
    Env.set("APP_DEBUG", "true");
    show(&client, "debug-json", "/boom");
    show(&client, "debug-json", "/gone");
    local ajax: TestClient = TestClient.new(&app);
    local ajaxOwner: *TestClient = &ajax;
    defer ajaxOwner.destroy();
    ajax.withHeader("X-Requested-With", "XMLHttpRequest");
    show(&ajax, "ajax", "/boom");
    ajax.withHeader("Accept", "text/html");
    show(&ajax, "ajax-html", "/boom");
    return 0;
}
`;

const notFoundView = "<h1>Missing: {{ $message }} ({{ $status }})</h1>\n";
const clientView = "<p>Client {{ $status }}: {{ $message }}</p>\n";

const plainStdout =
  '== html /ok -> 200 [text/plain; charset=utf-8]\nfine\n== html /missing -> 404 [text/html; charset=utf-8]\n<h1>Missing:  (404)</h1>\n\n== html /nowhere/else -> 404 [text/html; charset=utf-8]\n<h1>Missing: The route nowhere/else could not be found. (404)</h1>\n\n== html /forbidden -> 403 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>You shall not pass &lt;here&gt;</title>\n    </head>\n    <body>\n        <div>403 | You shall not pass &lt;here&gt;</div>\n    </body>\n</html>\n\n== html /teapot -> 418 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>I&#039;m a teapot</title>\n    </head>\n    <body>\n        <div>418 | I&#039;m a teapot</div>\n    </body>\n</html>\n\n== html /gone -> 410 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>Gone</title>\n    </head>\n    <body>\n        <div>410 | Gone</div>\n    </body>\n</html>\n\nreportable saw: Database exploded: \u00fcn\u00ef\n== html /boom -> 500 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>Server Error</title>\n    </head>\n    <body>\n        <div>500 | Server Error</div>\n    </body>\n</html>\n\nreportable saw: A value other than a string was thrown\n== html /number -> 500 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>Server Error</title>\n    </head>\n    <body>\n        <div>500 | Server Error</div>\n    </body>\n</html>\n\n== html /partial -> 200 [(null)]\npartial \n== html /caught -> 200 [text/plain; charset=utf-8]\ncaught the abort\nreportable saw: Quiet failure\n== html /quiet -> 500 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>Server Error</title>\n    </head>\n    <body>\n        <div>500 | Server Error</div>\n    </body>\n</html>\n\n== html /conflict -> 409 [text/plain; charset=utf-8]\ncustom renderer\n== json /missing -> 404 [application/json; charset=utf-8]\n{\n    "message": ""\n}\n== json /nowhere -> 404 [application/json; charset=utf-8]\n{\n    "message": "The route nowhere could not be found."\n}\n== json /forbidden -> 403 [application/json; charset=utf-8]\n{\n    "message": "You shall not pass <here>"\n}\nreportable saw: Database exploded: \u00fcn\u00ef\n== json /boom -> 500 [application/json; charset=utf-8]\n{\n    "message": "Server Error"\n}\nreportable saw: Database exploded: \u00fcn\u00ef\n== debug-json /boom -> 500 [application/json; charset=utf-8]\n{\n    "message": "Database exploded: \\u00fcn\\u00ef",\n    "exception": "Exception"\n}\n== debug-json /gone -> 410 [application/json; charset=utf-8]\n{\n    "message": "Gone for good",\n    "exception": "Symfony\\\\Component\\\\HttpKernel\\\\Exception\\\\GoneHttpException"\n}\nreportable saw: Database exploded: \u00fcn\u00ef\n== ajax /boom -> 500 [application/json; charset=utf-8]\n{\n    "message": "Database exploded: \\u00fcn\\u00ef",\n    "exception": "Exception"\n}\nreportable saw: Database exploded: \u00fcn\u00ef\n== ajax-html /boom -> 500 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>Database exploded: \u00fcn\u00ef</title>\n    </head>\n    <body>\n        <div>500 | Database exploded: \u00fcn\u00ef</div>\n    </body>\n</html>\n\n';

const fallbackStdout =
  '== html /ok -> 200 [text/plain; charset=utf-8]\nfine\n== html /missing -> 404 [text/html; charset=utf-8]\n<h1>Missing:  (404)</h1>\n\n== html /nowhere/else -> 404 [text/html; charset=utf-8]\n<h1>Missing: The route nowhere/else could not be found. (404)</h1>\n\n== html /forbidden -> 403 [text/html; charset=utf-8]\n<p>Client 403: You shall not pass &lt;here&gt;</p>\n\n== html /teapot -> 418 [text/html; charset=utf-8]\n<p>Client 418: </p>\n\n== html /gone -> 410 [text/html; charset=utf-8]\n<p>Client 410: Gone for good</p>\n\nreportable saw: Database exploded: \u00fcn\u00ef\n== html /boom -> 500 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>Server Error</title>\n    </head>\n    <body>\n        <div>500 | Server Error</div>\n    </body>\n</html>\n\nreportable saw: A value other than a string was thrown\n== html /number -> 500 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>Server Error</title>\n    </head>\n    <body>\n        <div>500 | Server Error</div>\n    </body>\n</html>\n\n== html /partial -> 200 [(null)]\npartial \n== html /caught -> 200 [text/plain; charset=utf-8]\ncaught the abort\nreportable saw: Quiet failure\n== html /quiet -> 500 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>Server Error</title>\n    </head>\n    <body>\n        <div>500 | Server Error</div>\n    </body>\n</html>\n\n== html /conflict -> 409 [text/plain; charset=utf-8]\ncustom renderer\n== json /missing -> 404 [application/json; charset=utf-8]\n{\n    "message": ""\n}\n== json /nowhere -> 404 [application/json; charset=utf-8]\n{\n    "message": "The route nowhere could not be found."\n}\n== json /forbidden -> 403 [application/json; charset=utf-8]\n{\n    "message": "You shall not pass <here>"\n}\nreportable saw: Database exploded: \u00fcn\u00ef\n== json /boom -> 500 [application/json; charset=utf-8]\n{\n    "message": "Server Error"\n}\nreportable saw: Database exploded: \u00fcn\u00ef\n== debug-json /boom -> 500 [application/json; charset=utf-8]\n{\n    "message": "Database exploded: \\u00fcn\\u00ef",\n    "exception": "Exception"\n}\n== debug-json /gone -> 410 [application/json; charset=utf-8]\n{\n    "message": "Gone for good",\n    "exception": "Symfony\\\\Component\\\\HttpKernel\\\\Exception\\\\GoneHttpException"\n}\nreportable saw: Database exploded: \u00fcn\u00ef\n== ajax /boom -> 500 [application/json; charset=utf-8]\n{\n    "message": "Database exploded: \\u00fcn\\u00ef",\n    "exception": "Exception"\n}\nreportable saw: Database exploded: \u00fcn\u00ef\n== ajax-html /boom -> 500 [text/html; charset=utf-8]\n<!DOCTYPE html>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <meta name="viewport" content="width=device-width, initial-scale=1">\n\n        <title>Database exploded: \u00fcn\u00ef</title>\n    </head>\n    <body>\n        <div>500 | Database exploded: \u00fcn\u00ef</div>\n    </body>\n</html>\n\n';

const expectedLog =
  '[2026-12-10 02:40:00] production.ERROR: Database exploded: \u00fcn\u00ef {"exception":"[object] (Exception(code: 0): Database exploded: \u00fcn\u00ef)"} \n[2026-12-10 02:40:00] production.ERROR: A value other than a string was thrown {"exception":"[object] (Exception(code: 0): A value other than a string was thrown)"} \n[2026-12-10 02:40:00] production.ERROR: Database exploded: \u00fcn\u00ef {"exception":"[object] (Exception(code: 0): Database exploded: \u00fcn\u00ef)"} \n[2026-12-10 02:40:00] production.ERROR: Database exploded: \u00fcn\u00ef {"exception":"[object] (Exception(code: 0): Database exploded: \u00fcn\u00ef)"} \n[2026-12-10 02:40:00] production.ERROR: Database exploded: \u00fcn\u00ef {"exception":"[object] (Exception(code: 0): Database exploded: \u00fcn\u00ef)"} \n[2026-12-10 02:40:00] production.ERROR: Database exploded: \u00fcn\u00ef {"exception":"[object] (Exception(code: 0): Database exploded: \u00fcn\u00ef)"} \n';

test.skipIf(skip)(
  "exceptions are reported and rendered the way Laravel's handler does",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-exceptions-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const cases: [string, boolean, string][] = [
        ["plain", false, plainStdout],
        ["fallback", true, fallbackStdout],
      ];
      for (const [name, withClientView, stdout] of cases) {
        const work = join(dir, name);
        mkdirSync(join(work, "views", "errors"), { recursive: true });
        writeFileSync(
          join(work, "views", "errors", "404.blade.html"),
          notFoundView,
        );
        if (withClientView)
          writeFileSync(
            join(work, "views", "errors", "4xx.blade.html"),
            clientView,
          );
        const result = spawnSync(exe, ["views"], {
          cwd: work,
          encoding: "utf8",
          timeout: 60_000,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            ASAN_OPTIONS: "detect_leaks=1",
          },
        });
        expect(result.stderr).toBe("");
        expect(result.stdout).toBe(stdout);
        expect(result.status).toBe(0);
        expect(
          readFileSync(join(work, "storage", "logs", "laravel.log"), "utf8"),
        ).toBe(expectedLog);
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
