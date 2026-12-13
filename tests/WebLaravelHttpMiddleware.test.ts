import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// beforeSending, withRequestMiddleware and withResponseMiddleware in the
// order of Laravel's handler stack, and withCookies with Guzzle's cookie
// jar (domain/path/secure matching, Set-Cookie capture across redirects,
// Max-Age removal, $response->cookies()).
const source = String.raw`import [Http], [PendingRequest], [ClientResponse], [HttpData], [RecordedRequest], [CookieJar], [SetCookie] from "bpl-laravel/http";
import [StringBuilder] from "std/string_builder.bpl";
import printf from "std/c.bpl";

frame trace(request: *RecordedRequest) {
    request.withHeader("X-Trace", "before");
}

frame first(request: *RecordedRequest) {
    request.withHeader("X-Mid", "one");
}

frame second(request: *RecordedRequest) {
    local current: string = request.header("X-Mid");
    if (current == nullptr) {
        request.withHeader("X-Mid", "two");
    } else {
        local both: StringBuilder = StringBuilder.new(16);
        both.append(current);
        both.append(",two");
        request.withHeader("X-Mid", both.toString());
        both.destroy();
    }
}

frame early(response: *ClientResponse) {
    local current: string = response.header("X-Order");
    if (current == nullptr) {
        response.withHeader("X-Order", "early");
    } else {
        local both: StringBuilder = StringBuilder.new(16);
        both.append(current);
        both.append(",early");
        response.withHeader("X-Order", both.toString());
        both.destroy();
    }
}

frame late(response: *ClientResponse) {
    response.withHeader("X-Order", "late");
}

frame rewrite(response: *ClientResponse) {
    if (response.status() == 201) {
        response.withStatus(202).withBody("{\"rewritten\":true}");
    }
}

frame url(base: string, path: string) ret StringBuilder {
    local out: StringBuilder = StringBuilder.new(64);
    out.append(base);
    out.append(path);
    return out;
}

frame jarLine(response: *ClientResponse) {
    local jar: *CookieJar = response.cookies();
    printf("jar %d:", jar.count());
    loop (local i: int = 0; i < jar.count(); i = i + 1) {
        local cookie: *SetCookie = jar.at(i);
        printf(" %s=%s@%s%s", cookie.getName(), cookie.getValue(), cookie.getDomain(), cookie.getPath());
    }
    printf("\n");
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) {
        return 2;
    }
    local http: Http = Http.new();

    local request: PendingRequest = http.request();
    request.beforeSending(trace).withRequestMiddleware(first).withRequestMiddleware(second).withResponseMiddleware(early).withResponseMiddleware(late);
    local echo: StringBuilder = url(argv[1], "/echo");
    local response: ClientResponse = request.get(echo.toString(), nullptr);
    printf("%d %s order=%s\n", response.status(), response.body(), response.header("X-Order"));
    response.destroy();
    request.destroy();

    local cookies: HttpData = HttpData.new();
    cookies.set("session", "abc").set("theme", "dark");
    local browser: PendingRequest = http.request();
    browser.withCookies(&cookies, "127.0.0.1");
    cookies.destroy();
    local login: StringBuilder = url(argv[1], "/login");
    local loggedIn: ClientResponse = browser.get(login.toString(), nullptr);
    printf("%d %s\n", loggedIn.status(), loggedIn.body());
    jarLine(&loggedIn);
    local theme: *SetCookie = loggedIn.cookies().getCookieByName("theme");
    printf("theme=%s missing=%d\n", theme.getValue(), cast<int>(loggedIn.cookies().getCookieByName("nope") == nullptr));
    loggedIn.destroy();
    local logout: StringBuilder = url(argv[1], "/logout");
    local loggedOut: ClientResponse = browser.get(logout.toString(), nullptr);
    printf("%d %s\n", loggedOut.status(), loggedOut.body());
    jarLine(&loggedOut);
    loggedOut.destroy();
    local scoped: StringBuilder = url(argv[1], "/private/page");
    local privatePage: ClientResponse = browser.get(scoped.toString(), nullptr);
    printf("%d %s\n", privatePage.status(), privatePage.body());
    privatePage.destroy();
    browser.destroy();
    login.destroy();
    logout.destroy();
    scoped.destroy();
    echo.destroy();

    http.fake();
    http.stub("example.com/*").respond(201, "{}").header("Set-Cookie", "fake=1");
    local faked: PendingRequest = http.request();
    faked.withCookies(nullptr, "example.com").beforeSending(trace).withRequestMiddleware(first).withResponseMiddleware(rewrite);
    local data: HttpData = HttpData.new();
    data.set("name", "Ada");
    local stored: ClientResponse = faked.post("https://example.com/users", &data);
    local rewritten: string = "no";
    if (stored.json("rewritten") != nullptr) {
        rewritten = "yes";
    }
    printf("fake %d %s json=%s\n", stored.status(), stored.body(), rewritten);
    jarLine(&stored);
    stored.destroy();
    local again: ClientResponse = faked.get("https://example.com/users", nullptr);
    again.destroy();
    data.destroy();
    faked.destroy();
    loop (local i: int = 0; i < http.recordedCount(); i = i + 1) {
        local recorded: *RecordedRequest = http.recordedAt(i);
        local cookie: string = recorded.header("Cookie");
        if (cookie == nullptr) {
            cookie = "-";
        }
        printf("recorded %s trace=%d mid=%d cookie=%s\n", recorded.method(), cast<int>(recorded.hasHeader("X-Trace", "before")), cast<int>(recorded.hasHeader("X-Mid", nullptr)), cookie);
    }
    http.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "Laravel HTTP client middleware and cookies",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-middleware-"));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const path = new URL(request.url).pathname;
        const cookie = request.headers.get("cookie") ?? "-";
        if (path === "/login") {
          const headers = new Headers({ Location: "/echo" });
          headers.append("Set-Cookie", "token=t1; Path=/; HttpOnly");
          headers.append("Set-Cookie", "theme=light");
          headers.append("Set-Cookie", "scoped=1; Path=/private");
          headers.append("Set-Cookie", "foreign=1; Domain=example.com");
          headers.append("Set-Cookie", "secure=1; Secure");
          headers.append("Set-Cookie", "broken");
          return new Response(null, { status: 302, headers });
        }
        if (path === "/logout") {
          return new Response(`cookie=${cookie}`, {
            headers: { "Set-Cookie": "token=; Max-Age=0; Path=/" },
          });
        }
        const trace = request.headers.get("x-trace") ?? "-";
        const mid = request.headers.get("x-mid") ?? "-";
        return new Response(
          `${path} trace=${trace} mid=${mid} cookie=${cookie}`,
        );
      },
    });
    try {
      const exe = buildNative(source, dir, ["--clang-flag=-fsanitize=address"]);
      const child = Bun.spawn([exe, `http://127.0.0.1:${server.port}`], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(status, stdout + stderr).toBe(0);
      expect(stdout).toBe(
        [
          "200 /echo trace=before mid=one,two cookie=- order=late,early",
          "200 /echo trace=- mid=- cookie=session=abc; token=t1; theme=light",
          "jar 5: session=abc@127.0.0.1/ token=t1@127.0.0.1/ theme=light@127.0.0.1/ scoped=1@127.0.0.1/private secure=1@127.0.0.1/",
          "theme=light missing=1",
          "200 cookie=session=abc; token=t1; theme=light",
          "jar 4: session=abc@127.0.0.1/ theme=light@127.0.0.1/ scoped=1@127.0.0.1/private secure=1@127.0.0.1/",
          "200 /private/page trace=- mid=- cookie=session=abc; theme=light; scoped=1",
          'fake 202 {"rewritten":true} json=yes',
          "jar 1: fake=1@example.com/",
          "recorded POST trace=1 mid=0 cookie=-",
          "recorded GET trace=1 mid=0 cookie=fake=1",
          "",
        ].join("\n"),
      );
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
