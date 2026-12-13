import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Local-disk file serving (Laravel 11+ `serve`): Storage.serveFiles
// registers storage.local at /storage/{path}, Disk.temporaryUrl signs it
// (the signature is Laravel's HMAC of the relative URL), and ServeFile
// answers 403 without a valid signature, 404 for missing files, and sends
// files with no-cache and sandboxing headers. Storage::download sets an
// attachment disposition with an ASCII fallback name.
const source = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [UrlGenerator] from "bpl-laravel/url";
import [Storage], [Disk] from "bpl-laravel/storage";
import [String] from "std/string.bpl";
import printf, strlen from "std/c.bpl";

global STORAGE: *Storage = nullptr;
global NOW: long = 1700000000;

frame clock() ret long {
    return NOW;
}

frame download(_req: *Request, res: *Response) {
    STORAGE.disk("local").download(res, "reports/2024/q1 final.txt", "r\xC3\xA9sum\xC3\xA9 100%.txt");
}

frame h(response: *TestResponse, name: string) ret string {
    local value: string = response.header(name);
    if (value == nullptr) {
        return "-";
    }
    return value;
}

frame visit(client: *TestClient, uri: string) {
    local response: TestResponse = client.get(uri);
    printf("%d %s | %s | %s | %s\n", response.status(), response.content(), h(&response, "Content-Type"), h(&response, "Content-Disposition"), h(&response, "Cache-Control"));
    response.destroy();
}

frame main(_argc: int, argv: *string) ret int {
    local app: Application = Application.new();
    local urls: UrlGenerator = UrlGenerator.new(&app.routes, "http://localhost", "secret");
    urls.useClock(clock);
    local storage: Storage = Storage.fromEnvironment(argv[1]);
    STORAGE = &storage;
    local local_: *Disk = storage.disk("local");
    local_.put("reports/2024/q1 final.txt", "quarterly");
    local web: RouteGroup = app.group("");
    try {
        local _early: String = local_.temporaryUrl("a.txt", 60);
    } catch (e: string) {
        printf("before serve: %s\n", e);
    }
    storage.serveFiles(&web, &urls);
    web.get("/download", "download", download);
    printf("provides: %d\n", local_.providesTemporaryUrls());
    local url: String = local_.temporaryUrl("reports/2024/q1 final.txt", 300);
    printf("url: %s\n", url.data);
    local path: string = &url.data[16];
    local client: TestClient = TestClient.new(&app);
    visit(&client, path);
    visit(&client, "/storage/reports/2024/q1%20final.txt");
    local missing: String = local_.temporaryUrl("nope.txt", 300);
    visit(&client, &missing.data[16]);
    NOW = NOW + 301;
    visit(&client, path);
    visit(&client, "/download");
    local plain: String = local_.url("docs/a.txt");
    local pub: String = storage.disk("public").url("avatars/1.png");
    printf("urls: %s %s\n", plain.data, pub.data);
    try {
        local _p: String = storage.disk("public").temporaryUrl("a.txt", 60);
    } catch (e: string) {
        printf("public: %s\n", e);
    }
    plain.destroy();
    pub.destroy();
    missing.destroy();
    url.destroy();
    client.destroy();
    storage.destroy();
    urls.destroy();
    app.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "local disks serve files through temporary signed URLs",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-serve-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const base = join(dir, "app");
      mkdirSync(base);
      const run = spawnSync(exe, [base], {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          APP_ENV: "local",
          ASAN_OPTIONS: "detect_leaks=1",
        },
      });
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe(
        'before serve: This driver does not support creating temporary URLs.\nprovides: 1\nurl: http://localhost/storage/reports/2024/q1%20final.txt?expires=1700000300&signature=30110d26bb4dd9c2118cc6cc82164703cf2eb0a8da82c3c81735e13cb130ebb8\n200 quarterly | text/plain; charset=utf-8 | inline; filename="q1 final.txt" | max-age=0, must-revalidate, no-cache, no-store, private\n403 Forbidden | text/html; charset=utf-8 | - | -\n404 Not Found | text/html; charset=utf-8 | - | -\n403 Forbidden | text/html; charset=utf-8 | - | -\n200 quarterly | text/plain; charset=utf-8 | attachment; filename="resume 100.txt"; filename*=utf-8\'\'r%C3%A9sum%C3%A9%20100%25.txt | -\nurls: /storage/docs/a.txt http://localhost/storage/avatars/1.png\npublic: This driver does not support creating temporary URLs.\n',
      );
      expect(run.status).toBe(0);
      // In production a rejected signature is a 404.
      const production = spawnSync(exe, [base], {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          APP_ENV: "production",
          ASAN_OPTIONS: "detect_leaks=1",
        },
      });
      expect(production.stdout.split("\n")[4]).toBe(
        "404 Not Found | text/html; charset=utf-8 | - | -",
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
