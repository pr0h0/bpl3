import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
import [TestClient], [TestResponse] from "bpl-laravel/testing";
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
