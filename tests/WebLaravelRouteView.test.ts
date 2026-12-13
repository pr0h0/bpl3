import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Route::view (Views.route, routeWith, routeWithStatus): GET and HEAD
// routes that render a view as text/html, with route parameters as view
// variables after the data's fields, a custom status, constraints on the
// returned definition, group prefixes, view recording for assertViewIs,
// and the registration errors.
const source = String.raw`import [Application], [RouteGroup], [Console], [RouteCommands] from "bpl-laravel";
import [Views] from "bpl-laravel/view";
import [TestClient], [TestResponse], [ViewRecorder] from "bpl-laravel/testing";
import printf from "std/c.bpl";

struct Greeting {
    greeting: string,
    team: string,
}

global VIEWS: *Views = nullptr;

frame admin(routes: *RouteGroup) {
    VIEWS.route(routes, "/", "welcome");
}

frame main(argc: int, argv: *string) ret int {
    local app: Application = Application.new();
    local views: Views = Views.new(argv[1]);
    VIEWS = &views;
    local recorder: ViewRecorder = ViewRecorder.new();
    views.recordInto(&recorder);
    local routes: RouteGroup = app.group("");
    local greeting: Greeting = Greeting { greeting: "Hello", team: "data-team" };
    views.route(&routes, "/welcome", "welcome");
    views.routeWith<Greeting>(&routes, "/teams/{team}/users/{id}", "pages.user", &greeting).whereNumber("id");
    views.routeWithStatus<Greeting>(&routes, "/gone", "welcome", &greeting, 410);
    routes.group("/admin", admin);
    if ((argc > 2) && (argv[2][0] == 'r')) {
        local console: Console = Console.new("artisan");
        local commands: RouteCommands = RouteCommands.new(&app.routes);
        commands.register(&console);
        local status: int = console.run(argc - 1, &argv[1]);
        console.destroy();
        views.destroy();
        recorder.destroy();
        app.destroy();
        return status;
    }
    local client: TestClient = TestClient.new(&app);
    client.withViewRecorder(&recorder);
    local a: TestResponse = client.get("/welcome");
    a.assertOk().assertViewIs("welcome");
    printf("%d %s|%s", a.status(), a.header("content-type"), a.content());
    a.destroy();
    local b: TestResponse = client.get("/teams/ops/users/7");
    b.assertViewIs("pages.user").assertViewHas("team", "\"data-team\"");
    printf("%d %s", b.status(), b.content());
    b.destroy();
    local c: TestResponse = client.get("/teams/ops/users/x");
    printf("%d\n", c.status());
    c.destroy();
    local d: TestResponse = client.get("/gone");
    printf("%d %s", d.status(), d.content());
    d.destroy();
    local e: TestResponse = client.call("HEAD", "/welcome", "", "", false);
    printf("HEAD %d [%s]\n", e.status(), e.content());
    e.destroy();
    local f: TestResponse = client.get("/admin");
    printf("%d %s", f.status(), f.content());
    f.destroy();
    try {
        views.route(&routes, "/bad", "");
    } catch (message: string) {
        printf("%s\n", message);
    }
    try {
        views.routeWithStatus<Greeting>(&routes, "/bad", "welcome", &greeting, 99);
    } catch (message: string) {
        printf("%s\n", message);
    }
    client.destroy();
    views.destroy();
    recorder.destroy();
    app.destroy();
    return 0;
}
`;

const expectedOutput =
  "200 text/html; charset=utf-8|<h1>Welcome</h1>\n200 <p>Hello user 7 from data-team</p>\n404\n410 <h1>Welcome</h1>\nHEAD 200 []\n200 <h1>Welcome</h1>\nMissing view name\nInvalid view route status\n";

const expectedList =
  "\n  GET|HEAD       admin ........................................... view:/admin\n  GET|HEAD       gone ............................................. view:/gone\n  GET|HEAD       teams/{team}/users/{id} ....... view:/teams/{team}/users/{id}\n  GET|HEAD       welcome ....................................... view:/welcome\n\n                                                            Showing [4] routes\n\n";

test.skipIf(skip)(
  "Route::view renders views with data and route parameters",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-route-view-"));
    try {
      const views = join(dir, "views");
      mkdirSync(join(views, "pages"), { recursive: true });
      writeFileSync(join(views, "welcome.blade.html"), "<h1>Welcome</h1>\n");
      writeFileSync(
        join(views, "pages", "user.blade.html"),
        "<p>{{ $greeting }} user {{ $id }} from {{ $team }}</p>\n",
      );
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const env = {
        ...process.env,
        ASAN_OPTIONS: "detect_leaks=1",
        COLUMNS: "80",
      };
      const run = spawnSync(exe, [views], {
        encoding: "utf8",
        timeout: 60_000,
        env,
      });
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe(expectedOutput);
      expect(run.status).toBe(0);
      const list = spawnSync(exe, [views, "route:list"], {
        encoding: "utf8",
        timeout: 60_000,
        env,
      });
      expect(list.stderr).toBe("");
      expect(list.stdout).toBe(expectedList);
      expect(list.status).toBe(0);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
