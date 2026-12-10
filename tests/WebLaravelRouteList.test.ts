import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// route:list (RouteCommands): Laravel's dotted listing sized to COLUMNS
// with GET|HEAD, ANY and the route count, its --json shape, the --method,
// --name, --path, --except-path, --sort and --reverse options, and its
// errors. Route group name prefixes (group.name("admin.")) nest.
const source = String.raw`import [Application], [Request], [Response], [RouteGroup], [Console], [RouteCommands], [ApiResourceActions] from "bpl-laravel";
import [Array] from "std/array.bpl";
import printf from "std/c.bpl";

frame action(_req: *Request, res: *Response) {
    res.text("ok");
}

frame guard(_req: *Request, _res: *Response, next: Lambda<void>()) {
    next();
}

frame admin(routes: *RouteGroup) {
    routes.name("admin.");
    routes.withMiddleware("auth");
    routes.get("/users/{user}", "users.show", action);
    routes.group("/reports", reports);
}

frame reports(routes: *RouteGroup) {
    routes.name("reports.");
    routes.get("/", "index", action);
}

frame main(argc: int, argv: *string) ret int {
    local app: Application = Application.new();
    app.aliasMiddleware("auth", guard);
    local routes: RouteGroup = app.group("");
    routes.get("/", "home", action);
    routes.post("/login", "login", action);
    routes.any("/hook", "hook", action);
    routes.group("/admin", admin);
    routes.redirect("/old", "/");
    local actions: ApiResourceActions = ApiResourceActions { index: action, store: action, show: action, update: action, destroy: action };
    routes.apiResource("/photos", "photos", "photo", actions);
    local console: Console = Console.new("artisan");
    local commands: RouteCommands = RouteCommands.new(&app.routes);
    commands.register(&console);
    local status: int = console.run(argc, argv);
    console.destroy();
    app.destroy();
    return status;
}
`;

const cases: {
  args: string[];
  columns: string;
  stdout: string;
  status: number;
}[] = [
  {
    args: ["route:list"],
    columns: "72",
    stdout:
      "\n  GET|HEAD        / ............................................. home\n  GET|HEAD        admin/reports .................. admin.reports.index\n  GET|HEAD        admin/users/{user} ................ admin.users.show\n  ANY             hook .......................................... hook\n  POST            login ........................................ login\n  ANY             old .................................. redirect:/old\n  GET|HEAD        photos ................................ photos.index\n  POST            photos ................................ photos.store\n  GET|HEAD        photos/{photo} ......................... photos.show\n  PUT|PATCH       photos/{photo} ....................... photos.update\n  DELETE          photos/{photo} ...................... photos.destroy\n\n                                                   Showing [11] routes\n\n",
    status: 0,
  },
  {
    args: ["route:list", "--json"],
    columns: "72",
    stdout:
      '[{"domain":null,"method":"GET|HEAD","uri":"\\/","name":"home","action":"Closure","middleware":[]},{"domain":null,"method":"GET|HEAD","uri":"admin\\/reports","name":"admin.reports.index","action":"Closure","middleware":["auth"]},{"domain":null,"method":"GET|HEAD","uri":"admin\\/users\\/{user}","name":"admin.users.show","action":"Closure","middleware":["auth"]},{"domain":null,"method":"GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|QUERY","uri":"hook","name":"hook","action":"Closure","middleware":[]},{"domain":null,"method":"POST","uri":"login","name":"login","action":"Closure","middleware":[]},{"domain":null,"method":"GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|QUERY","uri":"old","name":"redirect:\\/old","action":"Closure","middleware":[]},{"domain":null,"method":"GET|HEAD","uri":"photos","name":"photos.index","action":"Closure","middleware":[]},{"domain":null,"method":"POST","uri":"photos","name":"photos.store","action":"Closure","middleware":[]},{"domain":null,"method":"GET|HEAD","uri":"photos\\/{photo}","name":"photos.show","action":"Closure","middleware":[]},{"domain":null,"method":"PUT|PATCH","uri":"photos\\/{photo}","name":"photos.update","action":"Closure","middleware":[]},{"domain":null,"method":"DELETE","uri":"photos\\/{photo}","name":"photos.destroy","action":"Closure","middleware":[]}]\n',
    status: 0,
  },
  {
    args: ["route:list", "--method=post", "--sort=name"],
    columns: "60",
    stdout:
      "\n  ANY        hook ................................... hook\n  POST       login ................................. login\n  POST       photos ......................... photos.store\n  ANY        old ........................... redirect:/old\n\n                                        Showing [4] routes\n\n",
    status: 0,
  },
  {
    args: ["route:list", "--path=admin", "--reverse", "--sort=name"],
    columns: "80",
    stdout:
      "\n  GET|HEAD       admin/users/{user} ......................... admin.users.show\n  GET|HEAD       admin/reports ........................... admin.reports.index\n\n                                                            Showing [2] routes\n\n",
    status: 0,
  },
  {
    args: ["route:list", "--except-path=admin,photos"],
    columns: "80",
    stdout:
      "\n  GET|HEAD       / ...................................................... home\n  ANY            hook ................................................... hook\n  POST           login ................................................. login\n  ANY            old ........................................... redirect:/old\n\n                                                            Showing [4] routes\n\n",
    status: 0,
  },
  {
    args: ["route:list", "--name=nothing"],
    columns: "80",
    stdout:
      "\n   ERROR  Your application doesn't have any routes matching the given criteria.\n\n",
    status: 1,
  },
  {
    args: ["route:list", "--bogus"],
    columns: "80",
    stdout:
      "Usage: route:list [--method=] [--name=] [--path=] [--except-path=] [--sort=] [--reverse] [--json]\n",
    status: 2,
  },
];

test.skipIf(skip)(
  "route:list lists, filters and sorts routes",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-route-list-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      for (const item of cases) {
        const run = spawnSync(exe, item.args, {
          encoding: "utf8",
          timeout: 60_000,
          env: {
            ...process.env,
            COLUMNS: item.columns,
            ASAN_OPTIONS: "detect_leaks=1",
          },
        });
        expect(run.stderr).toBe("");
        expect(run.stdout).toBe(item.stdout);
        expect(run.status).toBe(item.status);
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
