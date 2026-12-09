import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Guzzle's RedirectMiddleware behind Http: method/body rewriting per
// status, relative Locations, cross-origin credential stripping, the
// redirect limit, withoutRedirecting(), and faked hops being recorded.
const source = String.raw`import [Http], [PendingRequest], [ClientResponse], [HttpData], [RecordedRequest] from "bpl-laravel/http";
import [StringBuilder] from "std/string_builder.bpl";
import printf, free from "std/c.bpl";

frame show(label: string, response: *ClientResponse) {
    printf("%s %d %s\n", label, response.status(), response.body());
}

frame call(http: *Http, verb: string, base: string, path: string, limit: int, follow: bool) {
    local url: StringBuilder = StringBuilder.new(64);
    url.append(base);
    url.append(path);
    local request: PendingRequest = http.request();
    request.withToken("secret", "Bearer").withHeader("Cookie", "a=1");
    if (limit >= 0) {
        request.maxRedirects(limit);
    }
    if (!follow) {
        request.withoutRedirecting();
    }
    local data: HttpData = HttpData.new();
    data.set("name", "Ada");
    try {
        local response: ClientResponse = request.get(url.toString(), nullptr);
        if (verb[0] == 'P') {
            response.destroy();
            if (verb[1] == 'O') {
                response = request.post(url.toString(), &data);
            } else {
                response = request.put(url.toString(), &data);
            }
        }
        show(path, &response);
        if (!follow) {
            printf("location %s\n", response.header("Location"));
        }
        response.destroy();
    } catch (message: string) {
        printf("%s threw %s\n", path, message);
        free(cast<*void>(message));
    }
    data.destroy();
    request.destroy();
    url.destroy();
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 3) {
        return 2;
    }
    local http: Http = Http.new();
    local a: string = argv[1];
    call(&http, "POST", a, "/dir/found", -1, true);
    call(&http, "POST", a, "/see-other", -1, true);
    call(&http, "POST", a, "/temporary", -1, true);
    call(&http, "PUT", a, "/permanent", -1, true);
    call(&http, "GET", a, "/away", -1, true);
    call(&http, "GET", a, "/loop", 2, true);
    call(&http, "GET", a, "/loop", -1, true);
    call(&http, "GET", a, "/dir/found", -1, false);

    http.fake();
    http.stub("example.com/old").respond(301, "").header("Location", "/new");
    http.stub("example.com/new").respond(200, "moved");
    http.stub("example.com/plain").respond(200, "plain");
    local faked: PendingRequest = http.request();
    local data: HttpData = HttpData.new();
    data.set("name", "Ada");
    local moved: ClientResponse = faked.post("https://example.com/old", &data);
    show("fake", &moved);
    moved.destroy();
    local plain: ClientResponse = faked.get("https://example.com/plain", nullptr);
    show("fake", &plain);
    plain.destroy();
    data.destroy();
    faked.destroy();
    printf("recorded %d\n", http.recordedCount());
    loop (local i: int = 0; i < http.recordedCount(); i = i + 1) {
        local recorded: *RecordedRequest = http.recordedAt(i);
        printf("%s %s [%s]\n", recorded.method(), recorded.url(), recorded.body());
    }
    http.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "Laravel HTTP client follows redirects as Guzzle does",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-redirects-"));
    const echo = async (request: Request) => {
      const body = await request.text();
      const auth = request.headers.get("authorization") ?? "-";
      const cookie = request.headers.get("cookie") ?? "-";
      const type = request.headers.get("content-type") ?? "-";
      const path = new URL(request.url).pathname;
      return new Response(
        `${request.method} ${path} body=${body || "-"} auth=${auth} cookie=${cookie} type=${type}`,
      );
    };
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: echo });
    const redirect = (status: number, location: string) =>
      new Response(null, { status, headers: { Location: location } });
    let mainPort = 0;
    const main = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request): Response | Promise<Response> {
        const path = new URL(request.url).pathname;
        switch (path) {
          case "/dir/found":
            return redirect(302, "echo");
          case "/see-other":
            return redirect(303, "/echo");
          case "/temporary":
            return redirect(307, "/echo");
          case "/permanent":
            return redirect(308, `http://127.0.0.1:${mainPort}/echo`);
          case "/away":
            return redirect(302, `http://127.0.0.1:${other.port}/echo`);
          case "/loop":
            return redirect(302, "/loop");
          default:
            return echo(request);
        }
      },
    });
    mainPort = main.port ?? 0;
    try {
      const exe = buildNative(source, dir, ["--clang-flag=-fsanitize=address"]);
      const child = Bun.spawn(
        [
          exe,
          `http://127.0.0.1:${main.port}`,
          `http://127.0.0.1:${other.port}`,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
        },
      );
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(status, stdout + stderr).toBe(0);
      const same = "auth=Bearer secret cookie=a=1";
      expect(stdout).toBe(
        [
          `/dir/found 200 GET /dir/echo body=- ${same} type=-`,
          `/see-other 200 GET /echo body=- ${same} type=-`,
          `/temporary 200 POST /echo body={"name":"Ada"} ${same} type=application/json`,
          `/permanent 200 PUT /echo body={"name":"Ada"} ${same} type=application/json`,
          "/away 200 GET /echo body=- auth=- cookie=- type=-",
          "/loop threw Will not follow more than 2 redirects",
          "/loop threw Will not follow more than 5 redirects",
          "/dir/found 302 ",
          "location echo",
          "fake 200 moved",
          "fake 200 plain",
          "recorded 3",
          'POST https://example.com/old [{"name":"Ada"}]',
          "GET https://example.com/new []",
          "GET https://example.com/plain []",
          "",
        ].join("\n"),
      );
    } finally {
      main.stop(true);
      other.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
