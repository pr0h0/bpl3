import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Http::pool(): concurrent requests on threads, results keyed by `named`
// key or unnamed index, the concurrency limit, ConnectionException
// results, and faked pools running in order.
const source = String.raw`import [Http], [Pool], [PendingRequest], [ClientResponse], [HttpData], [RecordedRequest] from "bpl-laravel/http";
import [StringBuilder] from "std/string_builder.bpl";
import printf from "std/c.bpl";

global BASE: char[64];

frame url(path: string) ret StringBuilder {
    local out: StringBuilder = StringBuilder.new(64);
    out.append(cast<string>(&BASE[0]));
    out.append(path);
    return out;
}

frame build(pool: *Pool) {
    local first: StringBuilder = url("/slow?name=first");
    local placeholder: ClientResponse = pool.named("first").withHeader("X-Name", "header").get(first.toString(), nullptr);
    placeholder.destroy();
    first.destroy();
    local data: HttpData = HttpData.new();
    data.set("name", "second");
    local second: StringBuilder = url("/slow");
    pool.named("second").asForm().post(second.toString(), &data);
    data.destroy();
    local third: StringBuilder = url("/slow?name=third");
    pool.get(third.toString(), nullptr);
    pool.get("http://127.0.0.1:1/refused", nullptr);
    second.destroy();
    third.destroy();
}

frame maxInFlight(http: *Http) {
    local request: PendingRequest = http.request();
    local max: StringBuilder = url("/max");
    local response: ClientResponse = request.get(max.toString(), nullptr);
    printf("max in flight %s\n", response.body());
    response.destroy();
    max.destroy();
    request.destroy();
}

frame show(label: string, response: *ClientResponse) {
    if (response == nullptr) {
        printf("%s none\n", label);
        return;
    }
    printf("%s %d %s\n", label, response.status(), response.body());
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) {
        return 2;
    }
    local i: int = 0;
    loop ((argv[1][i] != 0) && (i < 63)) {
        BASE[i] = argv[1][i];
        i = i + 1;
    }
    BASE[i] = 0;
    local http: Http = Http.new();

    local pool: Pool = http.pool(build, 0);
    printf("count %d\n", pool.count());
    show("first", pool.response("first"));
    show("second", pool.response("second"));
    show("0", pool.at(0));
    show("1", pool.at(1));
    printf("refused error=%d first error=%d missing=%d\n", cast<int>(pool.errorAt(1) != nullptr), cast<int>(pool.error("first") != nullptr), cast<int>(pool.response("nope") == nullptr));
    pool.destroy();
    maxInFlight(&http);

    local limited: Pool = Pool.new(&http);
    loop (local k: int = 0; k < 3; k = k + 1) {
        local slow: StringBuilder = url("/slow?name=limited");
        limited.get(slow.toString(), nullptr);
        slow.destroy();
    }
    limited.send(1);
    show("limited", limited.at(2));
    limited.destroy();
    maxInFlight(&http);

    local twice: Pool = Pool.new(&http);
    local request: *PendingRequest = twice.named("once");
    local placeholder: ClientResponse = request.get("http://127.0.0.1:1/", nullptr);
    placeholder.destroy();
    try {
        local again: ClientResponse = request.get("http://127.0.0.1:1/", nullptr);
        again.destroy();
    } catch (message: string) {
        printf("twice: %s\n", message);
    }
    try {
        twice.named("");
    } catch (message: string) {
        printf("empty key: %s\n", message);
    }
    twice.destroy();

    http.fake();
    http.stub("example.com/*").push(200, "one").push(201, "two");
    local faked: Pool = Pool.new(&http);
    faked.named("a").get("https://example.com/a", nullptr);
    faked.named("b").get("https://example.com/b", nullptr);
    faked.send(0);
    show("a", faked.response("a"));
    show("b", faked.response("b"));
    faked.destroy();
    loop (local k: int = 0; k < http.recordedCount(); k = k + 1) {
        printf("recorded %s\n", http.recordedAt(k).url());
    }
    http.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "Laravel HTTP client pools",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-pool-"));
    let inFlight = 0;
    let maxSeen = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/max") {
          const seen = maxSeen;
          maxSeen = 0;
          return new Response(String(seen));
        }
        inFlight += 1;
        maxSeen = Math.max(maxSeen, inFlight);
        const body = await request.text();
        await Bun.sleep(300);
        inFlight -= 1;
        const name =
          url.searchParams.get("name") ?? new URLSearchParams(body).get("name");
        const header = request.headers.get("x-name") ?? "-";
        return new Response(`${request.method} ${name} header=${header}`);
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
          "count 4",
          "first 200 GET first header=header",
          "second 200 POST second header=-",
          "0 200 GET third header=-",
          "1 none",
          "refused error=1 first error=0 missing=1",
          "max in flight 3",
          "limited 200 GET limited header=-",
          "max in flight 1",
          "twice: A pooled request can only be sent once",
          "empty key: A pool key is required",
          "a 200 one",
          "b 201 two",
          "recorded https://example.com/a",
          "recorded https://example.com/b",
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
