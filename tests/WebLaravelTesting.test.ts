import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// bpl-laravel/testing: TestClient dispatches requests through the
// application in process (headers, tokens, JSON and form bodies,
// encrypted cookies, followed redirects, exceptions as 500s), and
// TestResponse's assertions pass silently or throw Laravel's messages.
const source = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [TestClient], [TestResponse], [AssertableJson] from "bpl-laravel/testing";
import [HttpData] from "bpl-laravel/http";
import [Encrypter], [EncryptCookies] from "bpl-laravel/encryption";
import [Cookies], [CookieOptions] from "bpl-express";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

extern strstr(haystack: string, needle: string) ret string;

frame home(_req: *Request, res: *Response) {
    res.html("<h1>Hello &amp; welcome</h1><p>Tom&#039;s <b>list</b></p>");
}

frame users(_req: *Request, res: *Response) {
    res.json("{\"data\":[{\"id\":1,\"name\":\"Ada\",\"tags\":[\"a\",\"b\"]},{\"id\":2,\"name\":\"Bob\",\"tags\":[]}],\"meta\":{\"total\":2}}");
}

frame store(req: *Request, res: *Response) {
    if ((req.body == nullptr) || (strstr(req.body, "\"name\"") == nullptr)) {
        res.status(422).json("{\"message\":\"The name field is required.\",\"errors\":{\"name\":[\"The name field is required.\"]}}");
        return;
    }
    res.status(201).setHeader("X-Echo", req.header("content-type").unwrapOr("-"));
    res.send(req.body);
}

frame form(req: *Request, res: *Response) {
    res.text(req.body);
}

frame whoami(req: *Request, res: *Response) {
    res.text(req.header("authorization").unwrapOr("guest"));
}

frame old(_req: *Request, res: *Response) {
    res.redirect("http://localhost/users");
}

frame theme(req: *Request, res: *Response) {
    local value: Option<String> = Cookies.get(req, "theme");
    local options: CookieOptions = CookieOptions.defaults();
    if (value.isSome()) {
        local text: String = value.unwrap();
        Cookies.set(res, "seen", text.data, &options);
        text.destroy();
    }
    Cookies.set(res, "plain", "raw", &options);
    res.text("ok");
}

frame download(_req: *Request, res: *Response) {
    res.setHeader("Content-Disposition", "attachment; filename=\"report.csv\"");
    res.send("a,b\n");
}

frame boom(_req: *Request, _res: *Response) {
    throw "boom";
}

frame empty(_req: *Request, res: *Response) {
    res.status(204).end();
}

frame userShape(json: *AssertableJson) {
    json.whereType("id", "integer").whereType("name", "string").has("tags").etc();
}

frame eachUser(json: *AssertableJson) {
    json.each(userShape);
}

frame listShape(json: *AssertableJson) {
    json.hasWith("data", 2, userShape).hasWith("data", -1, eachUser).where("meta", "{\"total\":2}").where("data.0.name", "\"Ada\"").whereNot("data.1.name", "\"Ada\"").missing("links").hasCount("data.0.tags", 2);
}

frame onlyData(json: *AssertableJson) {
    json.has("data");
}

frame firstId(json: *AssertableJson) {
    json.where("id", "1");
}

frame unscoped(json: *AssertableJson) {
    json.hasWith("data", 2, firstId).etc();
}

frame wrongTotal(json: *AssertableJson) {
    json.where("meta.total", "3").etc();
}

frame noEmail(json: *AssertableJson) {
    json.has("data.0.email");
}

frame threeUsers(json: *AssertableJson) {
    json.hasCount("data", 3);
}

frame totalType(json: *AssertableJson) {
    json.whereType("meta.total", "string|null");
}

frame noMeta(json: *AssertableJson) {
    json.missing("meta");
}

frame notAda(json: *AssertableJson) {
    json.whereNot("data.0.name", "\"Ada\"");
}

frame emptyFirst(json: *AssertableJson) {
    json.first(firstId);
}

frame emptyTags(json: *AssertableJson) {
    json.hasWith("data.1.tags", -1, emptyFirst).etc();
}

frame collections(json: *AssertableJson) {
    local keys: Array<string> = Array<string>.new(2);
    local keysOwner: *Array<string> = &keys;
    defer keysOwner.destroy();
    keys.push("data");
    keys.push("meta");
    local gone: Array<string> = Array<string>.new(2);
    local goneOwner: *Array<string> = &gone;
    defer goneOwner.destroy();
    gone.push("links");
    gone.push("errors");
    local some: Array<string> = Array<string>.new(2);
    local someOwner: *Array<string> = &some;
    defer someOwner.destroy();
    some.push("links");
    some.push("meta");
    local pairs: Array<string> = Array<string>.new(4);
    local pairsOwner: *Array<string> = &pairs;
    defer pairsOwner.destroy();
    pairs.push("meta.total");
    pairs.push("2");
    pairs.push("data.0.name");
    pairs.push("\"Ada\"");
    json.hasAll(&keys).missingAll(&gone).hasAny(&some).whereAll(&pairs).whereContains("data.0.tags", "\"b\"").whereContains("data.0.tags", "[\"a\",\"b\"]").whereContains("data", "{\"id\":2,\"name\":\"Bob\",\"tags\":[]}");
}

frame noneOf(json: *AssertableJson) {
    local gone: Array<string> = Array<string>.new(2);
    local goneOwner: *Array<string> = &gone;
    defer goneOwner.destroy();
    gone.push("links");
    gone.push("errors");
    json.hasAny(&gone);
}

frame tagsContain(json: *AssertableJson) {
    json.whereContains("data.0.tags", "[\"a\",\"z\",true,null]").etc();
}

frame idsContain(json: *AssertableJson) {
    json.scope("data", eachId).etc();
}

frame eachId(json: *AssertableJson) {
    json.whereContains("id", "[1,2]").whereContains("id", "\"1\"");
}

# Prints the assertion's message, or "pass".
frame report(label: string, message: string) {
    if (message == nullptr) {
        printf("%s: pass\n", label);
    } else {
        printf("%s: %s\n", label, message);
    }
}

frame main() ret int {
    local encrypter: Encrypter = Encrypter.fromKey("base64:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=", "AES-256-CBC");
    local cookies: EncryptCookies = EncryptCookies.new(&encrypter);
    cookies.except("plain");
    local app: Application = Application.new();
    local routes: RouteGroup = app.group("");
    routes.get("/", "home", home);
    routes.get("/users", "users.index", users);
    routes.post("/users", "users.store", store);
    routes.post("/form", "form", form);
    routes.get("/whoami", "whoami", whoami);
    routes.get("/old", "old", old);
    routes.get("/download", "download", download);
    routes.get("/boom", "boom", boom);
    routes.get("/empty", "empty", empty);
    local cookieRoutes: RouteGroup = app.group("");
    cookieRoutes.appendMiddleware(cookies.handle);
    cookieRoutes.get("/theme", "theme", theme);

    local client: TestClient = TestClient.new(&app);

    # Passing assertions chain and print nothing.
    local page: TestResponse = client.get("/");
    page.assertOk().assertSee("Hello & welcome").assertSee("Tom's").assertSeeText("Tom's list").assertDontSee("Goodbye").assertSeeHtml("<b>list</b>").assertHeader("Content-Type", "text/html; charset=utf-8").assertHeaderMissing("Location");
    local order: Array<string> = Array<string>.new(2);
    order.push("Hello");
    order.push("list");
    page.assertSeeInOrder(&order);
    report("page", nullptr);
    try {
        page.assertSee("Goodbye");
    } catch (e: string) {
        report("see", e);
    }
    try {
        page.assertStatus(404);
    } catch (e: string) {
        report("status", e);
    }
    try {
        page.assertHeader("Content-Type", "text/plain");
    } catch (e: string) {
        report("header", e);
    }
    try {
        page.assertHeader("X-Missing", nullptr);
    } catch (e: string) {
        report("header missing", e);
    }
    try {
        page.assertSuccessful().assertClientError();
    } catch (e: string) {
        report("client error", e);
    }
    page.destroy();

    local list: TestResponse = client.getJson("/users");
    list.assertOk().assertJson("{\"meta\":{\"total\":2}}").assertJson("{\"data\":[{\"name\":\"Ada\"}]}").assertJsonPath("data.1.name", "\"Bob\"").assertJsonPath("meta.total", "2").assertJsonCount(2, "data").assertJsonCount(2, "data.0.tags").assertJsonFragment("{\"name\":\"Bob\",\"id\":2}").assertJsonMissing("{\"name\":\"Eve\"}").assertJsonMissingPath("data.2").assertJsonStructure("{\"data\":{\"*\":[\"id\",\"name\",\"tags\"]},\"meta\":[\"total\"]}").assertExactJson("{\"meta\":{\"total\":2},\"data\":[{\"tags\":[\"a\",\"b\"],\"name\":\"Ada\",\"id\":1},{\"id\":2,\"name\":\"Bob\",\"tags\":[]}]}");
    report("json", nullptr);
    list.assertJsonWith(listShape);
    report("fluent", nullptr);
    try {
        list.assertJsonWith(onlyData);
    } catch (e: string) {
        report("fluent root", e);
    }
    try {
        list.assertJsonWith(unscoped);
    } catch (e: string) {
        report("fluent scope", e);
    }
    try {
        list.assertJsonWith(wrongTotal);
    } catch (e: string) {
        report("fluent where", e);
    }
    try {
        list.assertJsonWith(noEmail);
    } catch (e: string) {
        report("fluent has", e);
    }
    try {
        list.assertJsonWith(threeUsers);
    } catch (e: string) {
        report("fluent count", e);
    }
    try {
        list.assertJsonWith(totalType);
    } catch (e: string) {
        report("fluent type", e);
    }
    try {
        list.assertJsonWith(noMeta);
    } catch (e: string) {
        report("fluent missing", e);
    }
    try {
        list.assertJsonWith(notAda);
    } catch (e: string) {
        report("fluent not", e);
    }
    try {
        list.assertJsonWith(emptyTags);
    } catch (e: string) {
        report("fluent first", e);
    }
    try {
        list.assertJsonWith(collections);
        report("fluent collections", nullptr);
        list.assertJsonWith(noneOf);
    } catch (e: string) {
        report("fluent any", e);
    }
    try {
        list.assertJsonWith(tagsContain);
    } catch (e: string) {
        report("fluent contains", e);
    }
    try {
        list.assertJsonWith(idsContain);
    } catch (e: string) {
        report("fluent contains field", e);
    }
    try {
        list.assertJsonPath("data.0.name", "\"Eve\"");
    } catch (e: string) {
        report("path", e);
    }
    try {
        list.assertJsonCount(3, "data");
    } catch (e: string) {
        report("count", e);
    }
    try {
        list.assertJson("{\"meta\":{\"total\":3}}");
    } catch (e: string) {
        report("subset", e);
    }
    try {
        list.assertJsonFragment("{\"name\":\"Eve\"}");
    } catch (e: string) {
        report("fragment", e);
    }
    try {
        list.assertJsonStructure("{\"data\":{\"*\":[\"email\"]}}");
    } catch (e: string) {
        report("structure", e);
    }
    try {
        list.assertJsonMissing("{\"name\":\"Ada\"}");
    } catch (e: string) {
        report("missing", e);
    }
    list.destroy();

    local payload: HttpData = HttpData.new();
    payload.set("name", "Ada Lovelace");
    payload.setInt("age", 36);
    local created: TestResponse = client.postJson("/users", &payload);
    created.assertCreated().assertHeader("X-Echo", "application/json").assertExactJson("{\"name\":\"Ada Lovelace\",\"age\":36}");
    report("created", nullptr);
    created.destroy();
    local submitted: TestResponse = client.post("/form", &payload);
    submitted.assertOk().assertContent("name=Ada+Lovelace&age=36");
    report("form", nullptr);
    submitted.destroy();
    payload.destroy();
    local invalid: TestResponse = client.postJson("/users", nullptr);
    invalid.assertUnprocessable().assertJsonValidationErrorFor("name").assertInvalid("name").assertValid("email");
    try {
        invalid.assertJsonValidationErrorFor("email");
    } catch (e: string) {
        report("validation", e);
    }
    try {
        invalid.assertOk();
    } catch (e: string) {
        report("status details", e);
    }
    invalid.destroy();

    local guest: TestResponse = client.get("/whoami");
    guest.assertContent("guest");
    guest.destroy();
    client.withToken("secret", nullptr).withHeader("X-Trace", "1");
    local bearer: TestResponse = client.get("/whoami");
    bearer.assertContent("Bearer secret");
    bearer.destroy();
    client.withToken("abc", "Basic");
    local basic: TestResponse = client.get("/whoami");
    basic.assertContent("Basic abc");
    basic.destroy();
    client.withoutHeader("Authorization");
    report("headers", nullptr);

    local moved: TestResponse = client.get("/old");
    moved.assertRedirect("/users").assertFound().assertLocation("http://localhost/users").assertRedirectContains("users");
    try {
        moved.assertRedirect("/login");
    } catch (e: string) {
        report("location", e);
    }
    moved.destroy();
    client.followingRedirects();
    local followed: TestResponse = client.get("/old");
    followed.assertOk().assertJsonPath("meta.total", "2");
    report("redirects", nullptr);
    followed.destroy();

    client.withEncrypter(&encrypter).withCookie("theme", "dark").withUnencryptedCookie("plain", "raw");
    local themed: TestResponse = client.get("/theme");
    themed.assertOk().assertCookie("seen", "dark").assertPlainCookie("plain", "raw").assertCookieMissing("theme");
    try {
        themed.assertCookie("seen", "light");
    } catch (e: string) {
        report("cookie value", e);
    }
    try {
        themed.assertCookieMissing("seen");
    } catch (e: string) {
        report("cookie present", e);
    }
    try {
        themed.assertCookie("absent", nullptr);
    } catch (e: string) {
        report("cookie missing", e);
    }
    report("cookies", nullptr);
    themed.destroy();

    local file: TestResponse = client.get("/download");
    file.assertDownload("report.csv");
    try {
        file.assertDownload("other.csv");
    } catch (e: string) {
        report("download", e);
    }
    file.destroy();
    local failed: TestResponse = client.get("/boom");
    failed.assertInternalServerError().assertServerError().assertContent("Internal server error");
    failed.destroy();
    local nothing: TestResponse = client.get("/empty");
    nothing.assertNoContent();
    nothing.destroy();
    local missing: TestResponse = client.get("/nope");
    missing.assertNotFound().assertClientError();
    missing.destroy();
    local headOnly: TestResponse = client.head("/users");
    headOnly.assertOk().assertContent("");
    headOnly.destroy();
    report("statuses", nullptr);

    order.destroy();
    client.destroy();
    app.destroy();
    cookies.destroy();
    encrypter.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "Laravel HTTP tests: TestClient and TestResponse",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-testing-"));
    try {
      const exe = buildNative(source, dir, ["--clang-flag=-fsanitize=address"]);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(
        [
          "page: pass",
          `see: Failed asserting that '<h1>Hello &amp; welcome</h1><p>Tom&#039;s <b>list</b></p>' contains "Goodbye".`,
          "status: Expected response status code [404] but received 200.",
          "header: Header [Content-Type] was found, but value [text/html; charset=utf-8] does not match [text/plain].",
          "header missing: Header [X-Missing] not present on response.",
          "client error: Expected response status code [>=400, < 500] but received 200.",
          "json: pass",
          "fluent: pass",
          "fluent root: Unexpected properties were found on the root level.",
          "fluent scope: Unexpected properties were found in scope [data.0].",
          "fluent where: Property [meta.total] does not match the expected value.",
          "fluent has: Property [data.0.email] does not exist.",
          "fluent count: Property [data] does not have the expected size.",
          "fluent type: Property [meta.total] is not of expected type [string|null].",
          "fluent missing: Property [meta] was found while it was expected to be missing.",
          "fluent not: Property [data.0.name] contains a value that should be missing: [data.0.name, Ada]",
          "fluent first: Cannot scope directly onto the first element of property [data.1.tags] because it is empty.",
          "fluent collections: pass",
          "fluent any: None of properties [links, errors] exist.",
          "fluent contains: Property [data.0.tags] does not contain [z, 1, ].",
          "fluent contains field: Property [id] does not contain [1].",
          "path: Failed asserting that 'Ada' is identical to 'Eve'.",
          "count: Failed to assert that the response count matched the expected 3",
          'subset: Unable to find JSON: \n\n[{"meta":{"total":3}}]\n\nwithin response JSON:\n\n[{"data":[{"id":1,"name":"Ada","tags":["a","b"]},{"id":2,"name":"Bob","tags":[]}],"meta":{"total":2}}].\n\n',
          'fragment: Unable to find JSON fragment: \n\n[{"name":"Eve"}]\n\nwithin\n\n[{"data":[{"id":1,"name":"Ada","tags":["a","b"]},{"id":2,"name":"Bob","tags":[]}],"meta":{"total":2}}].',
          "structure: Failed asserting that an array has the key 'email'.",
          'missing: Found unexpected JSON fragment: \n\n[{"name":"Ada"}]\n\nwithin\n\n[{"data":[{"id":1,"name":"Ada","tags":["a","b"]},{"id":2,"name":"Bob","tags":[]}],"meta":{"total":2}}].',
          "created: pass",
          "form: pass",
          `validation: Failed to find a validation error in the response for key: 'email'\n\nResponse has the following JSON validation errors:\n\n{"name":["The name field is required."]}\n`,
          `status details: Expected response status code [200] but received 422.\n\nThe following errors occurred during the last request:\n\n{"name":["The name field is required."]}`,
          "headers: pass",
          "location: Failed asserting that two strings are equal.\nExpected: 'http://localhost/login'\nActual: 'http://localhost/users'",
          "redirects: pass",
          "cookie value: Cookie [seen] was found, but value [dark] does not match [light].",
          "cookie present: Cookie [seen] is present on response.",
          "cookie missing: Cookie [absent] not present on response.",
          "cookies: pass",
          "download: Expected file [other.csv] is not present in Content-Disposition header.",
          "statuses: pass",
          "",
        ].join("\n"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";

// Session helpers: withSessionStore keeps one session across requests
// (rotations included), withSession seeds it, actingAs logs a user in for
// a session guard, and the session and authentication assertions read it.
const sessionSource = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [HttpData] from "bpl-laravel/http";
import [Encrypter], [EncryptCookies] from "bpl-laravel/encryption";
import [SessionStore], [Session], session from "bpl-laravel/session";
import [UserProvider], [SessionGuard] from "bpl-laravel/auth";
import [Views] from "bpl-laravel/view";
import [ViewRecorder] from "bpl-laravel/testing";
import [SQLite] from "bpl-sqlite";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf, strcmp, atoi from "std/c.bpl";

extern strstr(haystack: string, needle: string) ret string;

struct User {
    id: String,
}

struct Credentials {
    id: string,
}

frame releaseUser(user: *User) {
    user.id.destroy();
}

frame identify(user: *User) ret string {
    return user.id.data;
}

frame retrieve(id: string) ret Option<User> {
    if ((strcmp(id, "1") == 0) || (strcmp(id, "2") == 0)) {
        return Option<User>.Some(User { id: String.new(id) });
    }
    return Option<User>.None;
}

frame authenticate(credentials: *Credentials) ret Option<User> {
    return retrieve(credentials.id);
}

global GUARD: *SessionGuard<User, Credentials> = nullptr;
global VIEWS: *Views = nullptr;

struct Author {
    name: string,
    posts: int,
}

struct ShowPage {
    title: string,
    author: Author,
    tags: Array<string>,
}

frame show(req: *Request, res: *Response) {
    local tags: Array<string> = Array<string>.new(2);
    tags.push("bpl");
    tags.push("laravel");
    local page: ShowPage = ShowPage { title: "Hello <World>", author: Author { name: "Ada", posts: 3 }, tags: tags };
    VIEWS.respond<ShowPage>(req, res, "posts.show", &page);
    tags.destroy();
}

frame dashboard(req: *Request, res: *Response) {
    local found: Option<String> = GUARD.id(req);
    local id: String = found.unwrap();
    local text: StringBuilder = StringBuilder.new(16);
    text.append("hi ");
    text.append(id.data);
    res.text(text.toString());
    text.destroy();
    id.destroy();
}

frame counter(req: *Request, res: *Response) {
    local data: *Session = session(req);
    local current: Option<String> = data.get("count");
    local next: int = 1;
    if (current.isSome()) {
        local text: String = current.unwrap();
        next = atoi(text.data) + 1;
        text.destroy();
    }
    local value: String = String.fromInt(cast<long>(next));
    data.put("count", value.data);
    res.text(value.data);
    value.destroy();
}

frame profile(req: *Request, res: *Response) {
    local data: *Session = session(req);
    if ((req.body == nullptr) || (strstr(req.body, "name=") == nullptr)) {
        data.flash("errors", "{\"errors\":{\"name\":\"The name field is required.\"}}");
        data.flash("_old_input.email", "ada@example.com");
        res.redirect("/profile");
        return;
    }
    data.flash("status", "saved");
    res.redirect("/dashboard");
}

frame login(req: *Request, res: *Response) {
    local credentials: Credentials = Credentials { id: "2" };
    GUARD.attempt(req, &credentials, false);
    res.text("in");
}

frame logout(req: *Request, res: *Response) {
    GUARD.logout(req);
    res.text("out");
}

frame report(label: string, message: string) {
    if (message == nullptr) {
        printf("%s: pass\n", label);
    } else {
        printf("%s: %s\n", label, message);
    }
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) {
        return 2;
    }
    local db: SQLite = SQLite.open(":memory:");
    SessionStore.install(&db);
    local store: SessionStore = SessionStore.new(&db, "laravel_session", 3600, false);
    local encrypter: Encrypter = Encrypter.fromKey("base64:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "AES-256-CBC");
    local cookies: EncryptCookies = EncryptCookies.new(&encrypter);
    local provider: UserProvider<User, Credentials> = UserProvider<User, Credentials>.new(authenticate, retrieve, identify, releaseUser);
    local guard: SessionGuard<User, Credentials> = SessionGuard<User, Credentials>.new("web", "/login", provider);
    GUARD = &guard;
    local app: Application = Application.new();
    local routes: RouteGroup = app.group("");
    routes.appendMiddleware(cookies.handle);
    routes.appendMiddleware(store.handle);
    routes.get("/counter", "counter", counter);
    routes.get("/posts/1", "posts.show", show);
    routes.post("/profile", "profile", profile);
    routes.post("/login", "login", login);
    routes.post("/logout", "logout", logout);
    routes.appendMiddleware(guard.requireAuth);
    routes.get("/dashboard", "dashboard", dashboard);

    local views: Views = Views.new(argv[1]);
    VIEWS = &views;
    local recorder: ViewRecorder = ViewRecorder.new();
    views.recordInto(&recorder);
    local client: TestClient = TestClient.new(&app);
    client.withEncrypter(&encrypter).withSessionStore(store.forTesting()).withViewRecorder(&recorder);

    local post: TestResponse = client.get("/posts/1");
    post.assertOk().assertSee("Hello <World>").assertViewIs("posts.show").assertViewHas("title", "\"Hello <World>\"").assertViewHas("author.posts", "3").assertViewHas("author", "{\"posts\":3,\"name\":\"Ada\"}").assertViewHas("tags.1", nullptr).assertViewMissing("body");
    report("view", nullptr);
    try {
        post.assertViewIs("posts.index");
    } catch (e: string) {
        report("view is", e);
    }
    try {
        post.assertViewHas("author.name", "\"Bob\"");
    } catch (e: string) {
        report("view value", e);
    }
    try {
        post.assertViewHas("author.posts", "4");
    } catch (e: string) {
        report("view number", e);
    }
    try {
        post.assertViewHas("body", nullptr);
    } catch (e: string) {
        report("view key", e);
    }
    try {
        post.assertViewMissing("title");
    } catch (e: string) {
        report("view missing", e);
    }
    post.destroy();

    local guest: TestResponse = client.get("/dashboard");
    guest.assertRedirect("/login").assertSessionHas("url.intended", "/dashboard");
    guest.destroy();
    client.assertGuest(nullptr);
    try {
        client.assertAuthenticated(nullptr);
    } catch (e: string) {
        report("authenticated", e);
    }

    local first: TestResponse = client.get("/counter");
    first.assertContent("1");
    try {
        first.assertViewIs("posts.show");
    } catch (e: string) {
        report("not a view", e);
    }
    first.destroy();
    local second: TestResponse = client.get("/counter");
    second.assertContent("2").assertSessionHas("count", "2").assertSessionHas("count", nullptr).assertSessionMissing("nope");
    report("session", nullptr);
    try {
        second.assertSessionHas("count", "3");
    } catch (e: string) {
        report("has value", e);
    }
    try {
        second.assertSessionHas("nope", nullptr);
    } catch (e: string) {
        report("has key", e);
    }
    try {
        second.assertSessionMissing("count");
    } catch (e: string) {
        report("missing", e);
    }
    second.destroy();
    client.withSession("count", "41");
    local seeded: TestResponse = client.get("/counter");
    seeded.assertContent("42");
    seeded.destroy();
    local stored: Option<String> = client.session("count");
    local storedText: String = stored.unwrap();
    printf("client session: %s\n", storedText.data);
    storedText.destroy();

    local invalid: TestResponse = client.post("/profile", nullptr);
    invalid.assertRedirect("/profile").assertSessionHasErrors("name").assertInvalid("name").assertValid("email").assertSessionDoesntHaveErrors("email").assertSessionHasInput("email", "ada@example.com");
    report("errors", nullptr);
    try {
        invalid.assertSessionHasErrors("email");
    } catch (e: string) {
        report("has errors", e);
    }
    try {
        invalid.assertSessionHasNoErrors();
    } catch (e: string) {
        report("no errors", e);
    }
    try {
        invalid.assertSessionDoesntHaveErrors("name");
    } catch (e: string) {
        report("doesnt have", e);
    }
    try {
        invalid.assertSessionHasInput("phone", nullptr);
    } catch (e: string) {
        report("input", e);
    }
    invalid.destroy();
    local form: HttpData = HttpData.new();
    form.set("name", "Ada");
    local saved: TestResponse = client.post("/profile", &form);
    saved.assertRedirect("/dashboard").assertSessionHasNoErrors().assertSessionHas("status", "saved");
    saved.destroy();
    form.destroy();

    client.actingAs("1", nullptr);
    local inside: TestResponse = client.get("/dashboard");
    inside.assertOk().assertContent("hi 1");
    inside.destroy();
    client.assertAuthenticated(nullptr).assertAuthenticatedAs("1", nullptr).assertGuest("admin");
    try {
        client.assertAuthenticatedAs("2", nullptr);
    } catch (e: string) {
        report("as", e);
    }
    try {
        client.assertGuest(nullptr);
    } catch (e: string) {
        report("guest", e);
    }

    # Logging in rotates the session; the client follows the new cookie.
    local rotated: TestResponse = client.post("/login", nullptr);
    rotated.assertOk();
    rotated.destroy();
    client.assertAuthenticatedAs("2", nullptr);
    local out: TestResponse = client.post("/logout", nullptr);
    out.assertContent("out");
    out.destroy();
    client.assertGuest(nullptr);
    client.actingAs("1", nullptr).flushSession();
    local fresh: TestResponse = client.get("/dashboard");
    fresh.assertRedirect("/login");
    fresh.destroy();
    report("auth", nullptr);

    local plain: TestClient = TestClient.new(&app);
    try {
        plain.withSession("a", "b");
    } catch (e: string) {
        report("no store", e);
    }
    plain.destroy();

    client.destroy();
    recorder.destroy();
    views.destroy();
    app.destroy();
    guard.destroy();
    cookies.destroy();
    encrypter.destroy();
    db.close();
    return 0;
}
`;

test.skipIf(skip || !sqlitePath.includes("/"))(
  "Laravel HTTP tests: sessions and actingAs",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-testing-session-"));
    try {
      const exe = buildNative(sessionSource, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      mkdirSync(join(dir, "views", "posts"), { recursive: true });
      writeFileSync(
        join(dir, "views", "posts", "show.blade.html"),
        "<h1>{{ $title }}</h1><p>{{ $author->name }}</p>\n",
      );
      const run = spawnSync(exe, [join(dir, "views")], {
        encoding: "utf8",
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(
        [
          "view: pass",
          "view is: Failed asserting that two strings are equal.\nExpected: 'posts.index'\nActual: 'posts.show'",
          "view value: Failed asserting that two strings are equal.\nExpected: 'Bob'\nActual: 'Ada'",
          "view number: Failed asserting that 3 matches expected 4.",
          "view key: Failed asserting that an array has the key 'body'.",
          "view missing: Failed asserting that an array does not have the key 'title'.",
          "authenticated: The user is not authenticated",
          "not a view: The response is not a view.",
          "session: pass",
          "has value: Failed asserting that two strings are equal.\nExpected: '3'\nActual: '2'",
          "has key: Session is missing expected key [nope].",
          "missing: Session has unexpected key [count].",
          "client session: 42",
          "errors: pass",
          "has errors: Session missing error: email",
          'no errors: Session has unexpected errors: \n\n{"name":"The name field is required."}',
          "doesnt have: Session has unexpected error: name",
          "input: Session is missing expected key [phone].",
          "as: The currently authenticated user is not who was expected",
          "guest: The user is authenticated",
          "auth: pass",
          "no store: Session test helpers require withSessionStore()",
          "",
        ].join("\n"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
