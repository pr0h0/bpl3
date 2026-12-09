import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Route::redirect / permanentRedirect / redirect with a status send
// Symfony's RedirectResponse with route parameters substituted, for every
// verb. Route::fallback catches unmatched GET paths after all other
// routes (a prefixed group's fallback stays within its prefix), and a
// GET fallback turns other verbs on unknown paths into 405s as in Laravel.
const source = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import printf, strcmp from "std/c.bpl";

frame known(_req: *Request, res: *Response) {
    res.text("known");
}

frame missing(req: *Request, res: *Response) {
    res.status(404).text(req.getParam("fallbackPlaceholder").unwrapOr("(root)"));
}

frame apiMissing(req: *Request, res: *Response) {
    res.status(404).json("{\"message\":\"Not Found.\"}");
    printf("api fallback for %s\n", req.getParam("fallbackPlaceholder").unwrapOr("(none)"));
}

frame api(routes: *RouteGroup) {
    routes.fallback(apiMissing);
    routes.get("/users", "api.users", known);
}

frame show(response: *TestResponse, label: string) {
    local location: string = response.header("Location");
    if (location == nullptr) {
        printf("%s -> %d [%s]\n", label, response.status(), response.content());
    } else if (strcmp(label, "/legacy") == 0) {
        printf("%s -> %d %s\n%s\n", label, response.status(), location, response.content());
    } else {
        printf("%s -> %d %s\n", label, response.status(), location);
    }
}

frame visit(client: *TestClient, uri: string) {
    local response: TestResponse = client.get(uri);
    show(&response, uri);
    response.destroy();
}

frame main() ret int {
    local app: Application = Application.new();
    local routes: RouteGroup = app.group("");
    routes.group("/api", api);
    routes.fallback(missing);
    routes.get("/known", "known", known);
    routes.redirect("/old/{id}", "/new/{id}");
    routes.permanentRedirect("/legacy", "https://example.com/x?a=1&b=<2>");
    routes.redirectWithStatus("/temp/{slug?}", "/blog/{slug?}", 307);
    try {
        routes.redirect("/bad", "/target/{id}");
    } catch (e: string) {
        printf("bad: %s\n", e);
    }
    local client: TestClient = TestClient.new(&app);
    visit(&client, "/known");
    visit(&client, "/nope/deeper");
    visit(&client, "/");
    visit(&client, "/old/5");
    visit(&client, "/legacy");
    visit(&client, "/temp");
    visit(&client, "/temp/a%20b");
    visit(&client, "/api/users");
    visit(&client, "/api/nope");
    local posted: TestResponse = client.post("/old/7", nullptr);
    show(&posted, "POST /old/7");
    posted.destroy();
    local unknown: TestResponse = client.post("/nope", nullptr);
    printf("POST /nope -> %d\n", unknown.status());
    unknown.destroy();
    local head: TestResponse = client.head("/nope");
    printf("HEAD /nope -> %d\n", head.status());
    head.destroy();
    client.destroy();
    app.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "redirect routes and fallback routes",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-redirects-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe(
        'bad: A redirect destination parameter must be a parameter of the route\n/known -> 200 [known]\n/nope/deeper -> 404 [nope/deeper]\n/ -> 404 [(root)]\n/old/5 -> 302 /new/5\n/legacy -> 301 https://example.com/x?a=1&b=<2>\n<!DOCTYPE html>\n<html>\n    <head>\n        <meta charset="UTF-8" />\n        <meta http-equiv="refresh" content="0;url=\'https://example.com/x?a=1&amp;b=&lt;2&gt;\'" />\n\n        <title>Redirecting to https://example.com/x?a=1&amp;b=&lt;2&gt;</title>\n    </head>\n    <body>\n        Redirecting to <a href="https://example.com/x?a=1&amp;b=&lt;2&gt;">https://example.com/x?a=1&amp;b=&lt;2&gt;</a>.\n    </body>\n</html>\n/temp -> 307 /blog\n/temp/a%20b -> 307 /blog/a%20b\n/api/users -> 200 [known]\napi fallback for nope\n/api/nope -> 404 [{"message":"Not Found."}]\nPOST /old/7 -> 302 /new/7\nPOST /nope -> 405\nHEAD /nope -> 404\n',
      );
      expect(run.status).toBe(0);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
