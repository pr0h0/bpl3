import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// PendingResource: Laravel's PendingResourceRegistration and singleton
// registrations. only/except, names/name, shallow nesting, middleware,
// middlewareFor, where, Route::resourceVerbs, singleton and apiSingleton
// with creatable/destroyable, the registration errors, and rollback of a
// resource whose route conflicts.
const source = String.raw`import [Application], [Request], [Response], [RouteGroup], [Console], [RouteCommands], [ApiResourceActions], [ResourceForms], [PendingResource] from "bpl-laravel";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import printf from "std/c.bpl";
import [Option] from "std/option.bpl";

frame index(_req: *Request, res: *Response) {
    res.text("index");
}
frame create(_req: *Request, res: *Response) {
    res.text("create");
}
frame store(_req: *Request, res: *Response) {
    res.text("store");
}
frame show(req: *Request, res: *Response) {
    local id: Option<string> = req.getParam("comment");
    res.text(id.unwrapOr("none"));
}
frame edit(_req: *Request, res: *Response) {
    res.text("edit");
}
frame update(_req: *Request, res: *Response) {
    res.text("update");
}
frame remove(_req: *Request, res: *Response) {
    res.text("destroy");
}

frame guard(_req: *Request, _res: *Response, next: Lambda<void>()) {
    next();
}

frame main(argc: int, argv: *string) ret int {
    local app: Application = Application.new();
    app.aliasMiddleware("auth", guard);
    app.aliasMiddleware("log", guard);
    app.routes.resourceVerbs("crear", "editar");
    local routes: RouteGroup = app.group("");
    local actions: ApiResourceActions = ApiResourceActions { index: index, store: store, show: show, update: update, destroy: remove };
    local forms: ResourceForms = ResourceForms { create: create, edit: edit };

    local photos: PendingResource = routes.pendingResource("/photos", "photos", "photo");
    photos.actions(actions).forms(forms).only("index, show,edit").names("pics").name("show", "photos.view").middleware("auth").register();

    local comments: PendingResource = routes.pendingResource("/photos/{photo}/comments", "photos.comments", "comment");
    comments.actions(actions).forms(forms).except("create,edit").shallow().middlewareFor("store,update", "log").where("comment", "[0-9]+").register();

    local profile: PendingResource = routes.pendingSingleton("/profile", "profile");
    profile.actions(actions).forms(forms).register();

    local avatar: PendingResource = routes.pendingApiSingleton("/user/avatar", "avatar");
    avatar.actions(actions).creatable().register();

    local thumb: PendingResource = routes.pendingSingleton("/photos/{photo}/thumbnail", "photos.thumbnail");
    thumb.action("show", show).action("edit", edit).action("update", update).action("destroy", remove).destroyable().register();

    local only: PendingResource = routes.pendingApiResource("/tags", "tags", "tag");
    only.action("index", index).action("show", show).only("index,show").register();

    if ((argc > 1) && (argv[1][0] == 'r')) {
        local console: Console = Console.new("artisan");
        local commands: RouteCommands = RouteCommands.new(&app.routes);
        commands.register(&console);
        local status: int = console.run(argc, argv);
        console.destroy();
        app.destroy();
        return status;
    }
    local client: TestClient = TestClient.new(&app);
    local a: TestResponse = client.get("/comments/42");
    printf("GET /comments/42 -> %d %s\n", a.status(), a.content());
    a.destroy();
    local b: TestResponse = client.get("/comments/abc");
    printf("GET /comments/abc -> %d\n", b.status());
    b.destroy();
    local c: TestResponse = client.get("/photos/crear");
    printf("GET /photos/crear -> %d\n", c.status());
    c.destroy();
    local d: TestResponse = client.get("/photos/7/editar");
    printf("GET /photos/7/editar -> %d %s\n", d.status(), d.content());
    d.destroy();
    client.destroy();

    try {
        local p: PendingResource = routes.pendingResource("/x", "x", "x");
        p.only("index,shw");
        printf("unknown action: no error\n");
    } catch (message: string) {
        printf("unknown action: %s\n", message);
    }
    try {
        local p: PendingResource = routes.pendingResource("/y", "y", "y");
        p.actions(actions).register();
        printf("missing handler: no error\n");
    } catch (message: string) {
        printf("missing handler: %s\n", message);
    }
    try {
        local p: PendingResource = routes.pendingSingleton("/z", "z");
        p.shallow();
        printf("singleton shallow: no error\n");
    } catch (message: string) {
        printf("singleton shallow: %s\n", message);
    }
    try {
        local p: PendingResource = routes.pendingResource("/w", "w", "w");
        p.creatable();
        printf("creatable resource: no error\n");
    } catch (message: string) {
        printf("creatable resource: %s\n", message);
    }
    try {
        local p: PendingResource = routes.pendingApiResource("/v", "v", "v");
        p.actions(actions).register();
        p.register();
        printf("register twice: no error\n");
    } catch (message: string) {
        printf("register twice: %s\n", message);
    }
    local before: int = app.routes.count();
    try {
        local p: PendingResource = routes.pendingApiResource("/u", "u", "u");
        p.actions(actions).name("destroy", "tags.index").register();
        printf("conflict rolls back: no error\n");
    } catch (message: string) {
        printf("conflict rolls back: %s\n", message);
    }
    printf("routes before %d after %d\n", before, app.routes.count());
    app.destroy();
    return 0;
}
`;

const expectedOutput =
  "GET /comments/42 -> 200 42\nGET /comments/abc -> 404\nGET /photos/crear -> 200\nGET /photos/7/editar -> 200 edit\nunknown action: Unknown resource action; expected index, create, store, show, edit, update or destroy\nmissing handler: A selected resource action has no handler\nsingleton shallow: A singleton resource cannot be shallow\ncreatable resource: Only singleton resources are creatable\nregister twice: A pending resource can only be registered once\nconflict rolls back: Duplicate route name\nroutes before 26 after 26\n";

const expectedRoutes = [
  ["GET|HEAD", "comments/{comment}", "comments.show", []],
  ["PUT|PATCH", "comments/{comment}", "comments.update", ["log"]],
  ["DELETE", "comments/{comment}", "comments.destroy", []],
  ["GET|HEAD", "photos", "pics.index", ["auth"]],
  ["GET|HEAD", "photos/{photo}", "photos.view", ["auth"]],
  ["GET|HEAD", "photos/{photo}/comments", "photos.comments.index", []],
  ["POST", "photos/{photo}/comments", "photos.comments.store", ["log"]],
  ["GET|HEAD", "photos/{photo}/editar", "pics.edit", ["auth"]],
  ["GET|HEAD", "photos/{photo}/thumbnail", "photos.thumbnail.show", []],
  ["PUT|PATCH", "photos/{photo}/thumbnail", "photos.thumbnail.update", []],
  ["DELETE", "photos/{photo}/thumbnail", "photos.thumbnail.destroy", []],
  ["GET|HEAD", "photos/{photo}/thumbnail/editar", "photos.thumbnail.edit", []],
  ["GET|HEAD", "profile", "profile.show", []],
  ["PUT|PATCH", "profile", "profile.update", []],
  ["GET|HEAD", "profile/editar", "profile.edit", []],
  ["GET|HEAD", "tags", "tags.index", []],
  ["GET|HEAD", "tags/{tag}", "tags.show", []],
  ["POST", "user/avatar", "avatar.store", []],
  ["GET|HEAD", "user/avatar", "avatar.show", []],
  ["PUT|PATCH", "user/avatar", "avatar.update", []],
  ["DELETE", "user/avatar", "avatar.destroy", []],
];

test.skipIf(skip)(
  "pending resource registrations follow Laravel's options",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-resources-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const env = { ...process.env, ASAN_OPTIONS: "detect_leaks=1" };
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        timeout: 60_000,
        env,
      });
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe(expectedOutput);
      expect(run.status).toBe(0);
      const list = spawnSync(exe, ["route:list", "--json"], {
        encoding: "utf8",
        timeout: 60_000,
        env,
      });
      expect(list.stderr).toBe("");
      const routes = JSON.parse(list.stdout) as {
        method: string;
        uri: string;
        name: string;
        middleware: string[];
      }[];
      expect(
        routes.map((route) => [
          route.method,
          route.uri,
          route.name,
          route.middleware,
        ]),
      ).toEqual(expectedRoutes);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
