import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel route constraints: where(), whereNumber/Alpha/AlphaNumeric/Uuid/
// Ulid/In, group where() and Route::pattern(). A route whose constraints
// fail falls through to later routes; a constraint that can match "/" on the
// last parameter makes it a catch-all, and generated URLs keep its "/".
const source = String.raw`import [Application], [Request], [Response], [RouteGroup], [Routes] from "bpl-laravel";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [UrlGenerator] from "bpl-laravel/url";
import [Array] from "std/array.bpl";
import [Map] from "std/map.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame show(req: *Request, res: *Response) {
    res.text(req.getParam("id").unwrapOr("-"));
}

frame slug(req: *Request, res: *Response) {
    res.text(req.getParam("slug").unwrapOr("-"));
}

frame file(req: *Request, res: *Response) {
    res.text(req.getParam("path").unwrapOr("-"));
}

frame page(req: *Request, res: *Response) {
    res.text(req.getParam("page").unwrapOr("-"));
}

frame post(req: *Request, res: *Response) {
    res.text(req.getParam("post").unwrapOr("-"));
}

frame admin(routes: *RouteGroup) {
    routes.where("post", "[0-9]+");
    routes.get("/posts/{post}", "admin.posts", post);
}

frame head(client: *TestClient, uri: string) {
    local response: TestResponse = client.head(uri);
    printf("HEAD %s -> %d\n", uri, response.status());
    response.destroy();
}

frame visit(client: *TestClient, uri: string) {
    local response: TestResponse = client.get(uri);
    printf("%s -> %d %s\n", uri, response.status(), response.content());
    response.destroy();
}

frame main() ret int {
    try {
        run();
    } catch (e: string) {
        printf("uncaught: %s\n", e);
    }
    return 0;
}

frame run() {
    local app: Application = Application.new();
    app.pattern("page", "[a-z]+");
    local routes: RouteGroup = app.group("");
    routes.get("/users/{id}", "users.show", show).whereNumber("id");
    routes.get("/users/{slug}", "users.slug", slug).whereAlpha("slug");
    routes.get("/files/{path}", "files", file).where("path", ".*");
    routes.get("/pages/{page}", "pages", page);
    local colors: Array<string> = Array<string>.new(2);
    colors.push("red");
    colors.push("a.b");
    routes.get("/colors/{id}", "colors", show).whereIn("id", &colors);
    colors.destroy();
    routes.get("/items/{id}", "items", show).whereUuid("id");
    routes.group("/admin", admin);
    try {
        routes.get("/x/{id}", "x", show).where("nope", "[0-9]+");
    } catch (e: string) {
        printf("where: %s\n", e);
    }
    try {
        routes.get("/y/{id}", "y", show).where("id", "[0-9");
    } catch (e: string) {
        printf("regex: %s\n", e);
    }
    local client: TestClient = TestClient.new(&app);
    visit(&client, "/users/42");
    visit(&client, "/users/ada");
    visit(&client, "/users/a1");
    visit(&client, "/files/docs/2024/report%20final.pdf");
    visit(&client, "/files/");
    visit(&client, "/files");
    visit(&client, "/pages/about");
    visit(&client, "/pages/About");
    visit(&client, "/colors/red");
    visit(&client, "/colors/a.b");
    visit(&client, "/colors/axb");
    visit(&client, "/items/123e4567-e89b-12d3-a456-426614174000");
    visit(&client, "/items/123");
    visit(&client, "/admin/posts/7");
    visit(&client, "/admin/posts/new");
    head(&client, "/users/42");
    head(&client, "/users/a1");
    local wrongMethod: TestResponse = client.post("/users/42", nullptr);
    printf("POST /users/42 -> %d\n", wrongMethod.status());
    wrongMethod.destroy();
    local rejected: TestResponse = client.post("/users/a1", nullptr);
    printf("POST /users/a1 -> %d\n", rejected.status());
    rejected.destroy();
    local urls: UrlGenerator = UrlGenerator.new(&app.routes, "http://localhost", "k");
    local params: Map<string, string> = Map<string, string>.new();
    params.set("path", "docs/a b.pdf");
    local link: String = urls.route("files", &params, false);
    printf("url: %s\n", link.data);
    link.destroy();
    local plain: String = app.routes.url("files", &params);
    printf("routes.url: %s\n", plain.data);
    plain.destroy();
    params.destroy();
    urls.destroy();
    client.destroy();
    app.destroy();
}
`;

test.skipIf(skip)(
  "route constraints select routes and catch-all parameters",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-constraints-"));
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
        "where: A where() constraint must name one of the route's parameters\nregex: Regex: missing ']'\n/users/42 -> 200 42\n/users/ada -> 200 ada\n/users/a1 -> 404 Cannot match path\n/files/docs/2024/report%20final.pdf -> 200 docs/2024/report final.pdf\n/files/ -> 404 Cannot match path\n/files -> 404 Cannot match path\n/pages/about -> 200 about\n/pages/About -> 404 Cannot match path\n/colors/red -> 200 red\n/colors/a.b -> 200 a.b\n/colors/axb -> 404 Cannot match path\n/items/123e4567-e89b-12d3-a456-426614174000 -> 200 123e4567-e89b-12d3-a456-426614174000\n/items/123 -> 404 Cannot match path\n/admin/posts/7 -> 200 7\n/admin/posts/new -> 404 Cannot match path\nHEAD /users/42 -> 200\nHEAD /users/a1 -> 404\nPOST /users/42 -> 405\nPOST /users/a1 -> 404\nurl: /files/docs/a%20b.pdf\nroutes.url: /files/docs/a%20b.pdf\n",
      );
      expect(run.status).toBe(0);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
