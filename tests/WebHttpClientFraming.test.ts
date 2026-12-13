import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// The client stops reading once a Content-Length or chunked response is
// complete. Bun keeps the connection open after a delayed response even
// though the request says "Connection: close", so a client that waited for
// EOF stalled until its deadline.
const source = String.raw`import [RequestBuilder], [HttpResponse], [HttpMethod] from "bpl-http-client";
import [StringBuilder] from "std/string_builder.bpl";
import printf from "std/c.bpl";

frame fetch(base: string, path: string, method: HttpMethod) {
    local url: StringBuilder = StringBuilder.new(64);
    url.append(base);
    url.append(path);
    local request: RequestBuilder = RequestBuilder.new(url.toString());
    request.setMethod(method);
    request.timeout_seconds = cast<long>(20);
    local response: *HttpResponse = request.send();
    printf("%s %d [%s] %s\n", path, response.status, response.body, response.error);
    response.destroy();
    request.destroy();
    url.destroy();
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) {
        return 2;
    }
    fetch(argv[1], "/length", HttpMethod.GET);
    fetch(argv[1], "/chunked", HttpMethod.GET);
    fetch(argv[1], "/length", HttpMethod.HEAD);
    fetch(argv[1], "/empty", HttpMethod.GET);
    return 0;
}
`;

test.skipIf(skip)(
  "HTTP client finishes framed responses without waiting for EOF",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-http-framing-"));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname;
        await Bun.sleep(200);
        if (path === "/chunked") {
          const stream = new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("part one, "));
              await Bun.sleep(200);
              controller.enqueue(new TextEncoder().encode("part two"));
              controller.close();
            },
          });
          return new Response(stream);
        }
        if (path === "/empty") {
          return new Response(null, { status: 204 });
        }
        return new Response("framed by length");
      },
    });
    try {
      const exe = buildNative(source, dir, ["--clang-flag=-fsanitize=address"]);
      const started = Date.now();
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
      const elapsed = Date.now() - started;
      expect(status, stdout + stderr).toBe(0);
      expect(stdout).toBe(
        [
          "/length 200 [framed by length] ",
          "/chunked 200 [part one, part two] ",
          "/length 200 [] ",
          "/empty 204 [] ",
          "",
        ].join("\n"),
      );
      // Four requests of 200-400 ms each; waiting for EOF took ~10 s each.
      expect(elapsed).toBeLessThan(8_000);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
