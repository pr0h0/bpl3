import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

const source = String.raw`import [Http], [PendingRequest], [ClientResponse], [HttpData], [RecordedRequest] from "bpl-laravel/http";
import [JsonValue] from "bpl-json";
import [String] from "std/string.bpl";
import printf, strcmp, strncmp from "std/c.bpl";

extern strstr(haystack: string, needle: string) ret string;

frame show(label: string, response: *ClientResponse) {
    printf("%s: %d ok=%d successful=%d failed=%d client=%d server=%d body=%s\n", label, response.status(), cast<int>(response.ok()), cast<int>(response.successful()), cast<int>(response.failed()), cast<int>(response.clientError()), cast<int>(response.serverError()), response.body());
}

frame check(label: string, run: Lambda<void>()) {
    try {
        run();
        printf("%s: ok\n", label);
    } catch (error: string) {
        printf("%s: %s\n", label, error);
    }
}

frame real(base: string) {
    local http: Http = Http.new();
    local request: PendingRequest = http.request();
    request.baseUrl(base).withToken("secret", nullptr).acceptJson();
    local query: HttpData = HttpData.new();
    query.set("q", "laravel http").setInt("page", 2).setBool("draft", false);
    local found: ClientResponse = request.get("/search?sort=asc", &query);
    show("get", &found);
    local name: *JsonValue = found.json("echo.method");
    printf("json method=%s header=%s missing=%d\n", name.asString(""), found.header("x-served-by"), cast<int>(found.json("nope.deeper") == nullptr));
    found.destroy();
    query.destroy();

    local data: HttpData = HttpData.new();
    data.set("name", "Taylor \"T\" / Otwell").setInt("age", 40).setBool("admin", true).setJson("tags", "[\"a\",\"b\"]");
    local created: ClientResponse = request.post("users", &data);
    show("post", &created);
    created.destroy();

    local form: PendingRequest = http.request();
    form.baseUrl(base).asForm().withBasicAuth("user", "p@ss");
    local submitted: ClientResponse = form.post("/form", &data);
    show("form", &submitted);
    submitted.destroy();
    local removed: ClientResponse = form.delete("/items/1", nullptr);
    show("delete", &removed);
    removed.destroy();
    form.destroy();

    local raw: PendingRequest = http.request();
    raw.withBody("<xml/>", "application/xml");
    local uploaded: ClientResponse = raw.put(base, nullptr);
    show("raw", &uploaded);
    uploaded.destroy();
    raw.destroy();

    local missing: ClientResponse = request.get("/status/404", nullptr);
    show("missing", &missing);
    local missingPtr: *ClientResponse = &missing;
    check("throw", || { missingPtr.throwIfFailed(); });
    missing.destroy();

    local retrying: PendingRequest = http.request();
    retrying.baseUrl(base).retry(3, 10, true);
    local retriesPtr: *PendingRequest = &retrying;
    check("retry fails", || {
        local response: ClientResponse = retriesPtr.get("/status/500", nullptr);
        response.destroy();
    });
    local flaky: ClientResponse = retrying.get("/flaky", nullptr);
    show("retry recovers", &flaky);
    flaky.destroy();
    retrying.destroy();
    local quiet: PendingRequest = http.request();
    quiet.baseUrl(base).retry(2, 0, false);
    local quietResponse: ClientResponse = quiet.get("/status/503", nullptr);
    show("retry quiet", &quietResponse);
    quietResponse.destroy();
    quiet.destroy();

    local refused: PendingRequest = http.request();
    refused.timeout(2);
    local refusedPtr: *PendingRequest = &refused;
    check("connection", || {
        local response: ClientResponse = refusedPtr.get("http://127.0.0.1:1/", nullptr);
        response.destroy();
    });
    refused.destroy();
    printf("recorded=%d\n", http.recordedCount());
    request.destroy();
    http.destroy();
}

frame fake() {
    local http: Http = Http.new();
    http.stub("github.com/*").respond(200, "{\"login\":\"taylorotwell\"}").header("Content-Type", "application/json");
    http.stub("api.example.com/jobs").push(200, "first").push(500, "second").whenEmpty(204, "");
    http.stub("api.example.com/once").push(201, "only");
    local request: PendingRequest = http.request();
    request.withHeader("X-Trace", "abc");
    local user: ClientResponse = request.get("https://github.com/users/taylorotwell", nullptr);
    printf("github: %d login=%s type=%s\n", user.status(), user.json("login").asString(""), user.header("Content-Type"));
    user.destroy();
    loop (local i: int = 0; i < 3; i = i + 1) {
        local job: ClientResponse = request.post("https://api.example.com/jobs", nullptr);
        printf("job %d: %d %s\n", i, job.status(), job.body());
        job.destroy();
    }
    local once: ClientResponse = request.get("https://api.example.com/once", nullptr);
    once.destroy();
    local onceRequest: *PendingRequest = &request;
    check("sequence empty", || {
        local again: ClientResponse = onceRequest.get("https://api.example.com/once", nullptr);
        again.destroy();
    });
    local fakes: *Http = &http;
    check("sequences", || { fakes.assertSequencesAreEmpty(); });
    local data: HttpData = HttpData.new();
    data.set("title", "Hello");
    local posted: ClientResponse = request.post("https://github.com/repos", &data);
    posted.destroy();
    data.destroy();
    check("assertSent", || {
        fakes.assertSent(|r: *RecordedRequest| ret bool {
            return (strcmp(r.method(), "POST") == 0) && (strcmp(r.url(), "https://github.com/repos") == 0) && r.hasHeader("X-Trace", "abc") && r.isJson() && (strcmp(r.data("title"), "Hello") == 0) && (strcmp(r.body(), "{\"title\":\"Hello\"}") == 0);
        });
    });
    check("assertSent miss", || {
        fakes.assertSent(|r: *RecordedRequest| ret bool {
            return strcmp(r.method(), "PUT") == 0;
        });
    });
    check("assertNotSent", || {
        fakes.assertNotSent(|r: *RecordedRequest| ret bool {
            return strstr(r.url(), "github.com/users") != nullptr;
        });
    });
    check("assertSentCount", || { fakes.assertSentCount(6); });
    check("assertSentCount wrong", || { fakes.assertSentCount(2); });
    check("assertNothingSent", || { fakes.assertNothingSent(); });
    http.preventStrayRequests();
    check("stray", || {
        local stray: ClientResponse = onceRequest.get("https://laravel.com/docs", nullptr);
        stray.destroy();
    });
    request.destroy();
    http.destroy();

    local everything: Http = Http.new();
    everything.fake();
    local any: PendingRequest = everything.request();
    local blank: ClientResponse = any.get("https://example.org/anything", nullptr);
    printf("fake all: %d body=[%s] recorded=%d\n", blank.status(), blank.body(), everything.recordedCount());
    blank.destroy();
    any.destroy();
    everything.destroy();
}

frame main(argc: int, argv: *string) ret int {
    if ((argc > 2) && (strcmp(argv[1], "real") == 0)) {
        real(argv[2]);
    } else {
        fake();
    }
    return 0;
}
`;

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

function run(exe: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0" },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (output += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`exit ${code}: ${output}`));
      else resolve(output);
    });
  });
}

test.skipIf(skip)(
  "Laravel HTTP client sends requests, retries, and fakes responses",
  async () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-http-"));
    const seen: Seen[] = [];
    let flaky = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk.toString("utf8")));
      req.on("end", () => {
        seen.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body,
        });
        const status = /^\/status\/(\d+)/.exec(req.url ?? "");
        if (status) {
          res.writeHead(Number(status[1]), { Connection: "close" });
          res.end(`status ${status[1]}`);
          return;
        }
        if (req.url === "/flaky") {
          flaky += 1;
          res.writeHead(flaky < 3 ? 502 : 200, { Connection: "close" });
          res.end(`attempt ${flaky}`);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          "X-Served-By": "node",
          Connection: "close",
        });
        res.end(JSON.stringify({ echo: { method: req.method, url: req.url } }));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const exe = buildNative(source, out, ["--clang-flag=-fsanitize=address"]);
      const real = await run(exe, ["real", base]);
      expect(real).toBe(
        [
          'get: 200 ok=1 successful=1 failed=0 client=0 server=0 body={"echo":{"method":"GET","url":"/search?sort=asc&q=laravel%20http&page=2&draft=0"}}',
          "json method=GET header=node missing=1",
          'post: 200 ok=1 successful=1 failed=0 client=0 server=0 body={"echo":{"method":"POST","url":"/users"}}',
          'form: 200 ok=1 successful=1 failed=0 client=0 server=0 body={"echo":{"method":"POST","url":"/form"}}',
          'delete: 200 ok=1 successful=1 failed=0 client=0 server=0 body={"echo":{"method":"DELETE","url":"/items/1"}}',
          'raw: 200 ok=1 successful=1 failed=0 client=0 server=0 body={"echo":{"method":"PUT","url":"/"}}',
          "missing: 404 ok=0 successful=0 failed=1 client=1 server=0 body=status 404",
          "throw: HTTP request returned status code 404:\nstatus 404\n",
          "retry fails: HTTP request returned status code 500:\nstatus 500\n",
          "retry recovers: 200 ok=1 successful=1 failed=0 client=0 server=0 body=attempt 3",
          "retry quiet: 503 ok=0 successful=0 failed=1 client=0 server=1 body=status 503",
          "connection: Connection failed",
          "recorded=0",
          "",
        ].join("\n"),
      );
      const [get, post, form, del, raw] = seen;
      expect(get!.headers["authorization"]).toBe("Bearer secret");
      expect(get!.headers["accept"]).toBe("application/json");
      expect(get!.headers["user-agent"]).toBe("GuzzleHttp/7");
      expect(post!.headers["content-type"]).toBe("application/json");
      expect(post!.body).toBe(
        '{"name":"Taylor \\"T\\" \\/ Otwell","age":40,"admin":true,"tags":["a","b"]}',
      );
      expect(form!.headers["content-type"]).toBe(
        "application/x-www-form-urlencoded",
      );
      expect(form!.headers["authorization"]).toBe(
        `Basic ${Buffer.from("user:p@ss").toString("base64")}`,
      );
      expect(form!.body).toBe(
        "name=Taylor+%22T%22+%2F+Otwell&age=40&admin=1&tags=%5B%22a%22%2C%22b%22%5D",
      );
      expect(del!.body).toBe("");
      expect(raw!.headers["content-type"]).toBe("application/xml");
      expect(raw!.body).toBe("<xml/>");
      expect(seen.filter((s) => s.url === "/status/500")).toHaveLength(3);
      expect(seen.filter((s) => s.url === "/status/503")).toHaveLength(2);

      expect(await run(exe, ["fake"])).toBe(
        [
          "github: 200 login=taylorotwell type=application/json",
          "job 0: 200 first",
          "job 1: 500 second",
          "job 2: 204 ",
          "sequence empty: A request was made, but the response sequence is empty.",
          "sequences: ok",
          "assertSent: ok",
          "assertSent miss: An expected request was not recorded.",
          "assertNotSent: Unexpected request was recorded.",
          "assertSentCount: ok",
          "assertSentCount wrong: Failed asserting that actual size 6 matches expected size 2.",
          "assertNothingSent: Requests were recorded.",
          "stray: Attempted request to [https://laravel.com/docs] without a matching fake.",
          "fake all: 200 body=[] recorded=1",
          "",
        ].join("\n"),
      );
    } finally {
      server.close();
      rmSync(out, { force: true, recursive: true });
    }
  },
  240_000,
);
