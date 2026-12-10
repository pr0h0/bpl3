import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's route URI joining: slashes around route URIs, group prefixes
// and resource paths are trimmed, so "notes", "/notes" and "/notes/" are
// one route, an empty URI is the prefix or "/", and redirects, fallbacks
// and api resources use the same joined paths. Names are optional; redirect
// and fallback routes are unnamed, as in Laravel.
const source = String.raw`import [Application], [RouteGroup], [ApiResourceActions] from "bpl-laravel";
import [Request], [Response] from "bpl-express";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import printf from "std/c.bpl";

frame named(req: *Request, res: *Response) {
    res.text(req.path);
}

frame admin(group: *RouteGroup) {
    group.get("users/", "admin.users", named);
    group.get("", "admin.home", named);
    group.fallback(named);
}

frame show(client: *TestClient, uri: string) {
    local response: TestResponse = client.get(uri);
    printf("%s -> %d %s\n", uri, response.status(), response.content());
    response.destroy();
}

frame main() ret int {
    local app: Application = Application.new();
    local appOwner: *Application = &app;
    defer appOwner.destroy();
    local routes: RouteGroup = app.group("");
    routes.get("notes", "notes", named);
    routes.get("/drafts/", "drafts", named);
    routes.get("", "home", named);
    routes.get("tags/{tag}/", "tags", named);
    routes.get("unnamed/one", "", named);
    routes.get("unnamed/two", nullptr, named);
    routes.group("/admin/", admin);
    local api: RouteGroup = app.group("api/");
    api.get("/ping", "ping", named);
    api.redirect("old", "/api/ping");
    api.apiResource("photos/", "photos", "photo", ApiResourceActions { index: named, store: named, show: named, update: named, destroy: named });
    local client: TestClient = TestClient.new(&app);
    local clientOwner: *TestClient = &client;
    defer clientOwner.destroy();
    show(&client, "/notes");
    show(&client, "/drafts");
    show(&client, "/");
    show(&client, "/tags/x");
    show(&client, "/unnamed/one");
    show(&client, "/unnamed/two");
    show(&client, "/admin/users");
    show(&client, "/admin");
    show(&client, "/admin/missing/page");
    show(&client, "/api/ping");
    show(&client, "/api/old");
    show(&client, "/api/photos");
    show(&client, "/api/photos/7");
    loop (local i: int = 0; i < app.routes.count(); i = i + 1) {
        printf("route %s [%s]\n", app.routes.info(i).pattern, app.routes.info(i).name);
    }
    return 0;
}
`;

const expected =
  '/notes -> 200 /notes\n/drafts -> 200 /drafts\n/ -> 200 /\n/tags/x -> 200 /tags/x\n/unnamed/one -> 200 /unnamed/one\n/unnamed/two -> 200 /unnamed/two\n/admin/users -> 200 /admin/users\n/admin -> 200 /admin\n/admin/missing/page -> 200 /admin/missing/page\n/api/ping -> 200 /api/ping\n/api/old -> 302 <!DOCTYPE html>\n<html>\n    <head>\n        <meta charset="UTF-8" />\n        <meta http-equiv="refresh" content="0;url=\'/api/ping\'" />\n\n        <title>Redirecting to /api/ping</title>\n    </head>\n    <body>\n        Redirecting to <a href="/api/ping">/api/ping</a>.\n    </body>\n</html>\n/api/photos -> 200 /api/photos\n/api/photos/7 -> 200 /api/photos/7\nroute /notes [notes]\nroute /drafts [drafts]\nroute / [home]\nroute /tags/{tag} [tags]\nroute /unnamed/one []\nroute /unnamed/two []\nroute /admin/users [admin.users]\nroute /admin [admin.home]\nroute /admin/{fallbackPlaceholder?} []\nroute /api/ping [ping]\nroute /api/old []\nroute /api/photos [photos.index]\nroute /api/photos [photos.store]\nroute /api/photos/{photo} [photos.show]\nroute /api/photos/{photo} [photos.update]\nroute /api/photos/{photo} [photos.destroy]\n';

test.skipIf(skip)(
  "route URIs are slash-trimmed and names optional as in Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-route-uris-"));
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
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
