import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Http::attach() / asMultipart(): Guzzle's multipart/form-data body, parsed
// by a real server, and the faked request's isMultipart/hasFile.
const source = String.raw`import [Http], [PendingRequest], [ClientResponse], [HttpData], [RecordedRequest] from "bpl-laravel/http";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf from "std/c.bpl";

extern strstr(haystack: string, needle: string) ret string;

frame upload(request: *PendingRequest, url: string) ret ClientResponse {
    local bytes: u8[4];
    bytes[0] = cast<u8>(66);
    bytes[1] = cast<u8>(0);
    bytes[2] = cast<u8>(255);
    bytes[3] = cast<u8>(10);
    local data: HttpData = HttpData.new();
    data.set("name", "Ada Lovelace").setInt("age", 36).setBool("admin", true).setBool("banned", false);
    request.attach("avatar", "PNG-DATA", "photos/me.PNG", nullptr).attach("notes", "plain text", nullptr, nullptr).attachBytes("blob", &bytes[0], 4, "raw.bin", "application/x-custom");
    local response: ClientResponse = request.post(url, &data);
    data.destroy();
    return response;
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) {
        return 2;
    }
    local http: Http = Http.new();
    local request: PendingRequest = http.request();
    local url: StringBuilder = StringBuilder.new(64);
    url.append(argv[1]);
    url.append("/upload");
    local response: ClientResponse = upload(&request, url.toString());
    printf("%d %s\n", response.status(), response.body());
    response.destroy();
    request.destroy();

    # A data-only multipart request.
    local only: PendingRequest = http.request();
    local fields: HttpData = HttpData.new();
    fields.set("title", "Hello");
    local sent: ClientResponse = only.asMultipart().post(url.toString(), &fields);
    printf("%d %s\n", sent.status(), sent.body());
    sent.destroy();
    fields.destroy();
    only.destroy();
    url.destroy();

    http.fake();
    http.stub("*").respond(201, "stored");
    local faked: PendingRequest = http.request();
    local stored: ClientResponse = upload(&faked, "https://example.com/upload");
    printf("fake %d %s\n", stored.status(), stored.body());
    stored.destroy();
    faked.destroy();
    local recorded: *RecordedRequest = http.recordedAt(0);
    printf("multipart=%d json=%d form=%d\n", cast<int>(recorded.isMultipart()), cast<int>(recorded.isJson()), cast<int>(recorded.isForm()));
    printf("hasFile avatar=%d avatar+contents=%d avatar+file=%d wrong contents=%d name field=%d missing=%d\n", cast<int>(recorded.hasFile("avatar", nullptr, nullptr)), cast<int>(recorded.hasFile("avatar", "PNG-DATA", nullptr)), cast<int>(recorded.hasFile("avatar", "PNG-DATA", "photos/me.PNG")), cast<int>(recorded.hasFile("avatar", "other", nullptr)), cast<int>(recorded.hasFile("name", "Ada Lovelace", nullptr)), cast<int>(recorded.hasFile("nope", nullptr, nullptr)));
    local contentType: string = recorded.header("Content-Type");
    local boundary: String = String.new(&contentType[30]);
    printf("type prefix=%d boundary length=%d\n", cast<int>(strstr(contentType, "multipart/form-data; boundary=") == contentType), boundary.length);
    boundary.destroy();
    printf("body has avatar headers=%d blob type=%d no length for empty=%d\n", cast<int>(strstr(recorded.body(), "Content-Disposition: form-data; name=\"avatar\"; filename=\"me.PNG\"\r\nContent-Length: 8\r\nContent-Type: image/png\r\n\r\nPNG-DATA\r\n") != nullptr), cast<int>(strstr(recorded.body(), "Content-Type: application/x-custom") != nullptr), cast<int>(strstr(recorded.body(), "name=\"banned\"\r\n\r\n\r\n") != nullptr));
    http.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "Laravel HTTP client multipart uploads",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-multipart-"));
    const bodies: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const type = request.headers.get("content-type") ?? "";
        bodies.push(await request.clone().text());
        const form = await request.formData();
        const parts: string[] = [];
        for (const [name, value] of form.entries()) {
          if (typeof value === "string") {
            parts.push(`${name}=${value}`);
          } else {
            const bytes = new Uint8Array(await value.arrayBuffer());
            parts.push(`${name}:${value.name}:${Array.from(bytes).join(",")}`);
          }
        }
        const boundary = /boundary=([0-9a-f]{40})$/.test(type);
        return new Response(`boundary=${boundary} ${parts.join(" | ")}`);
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
          "200 boundary=true name=Ada Lovelace | age=36 | admin=1 | banned= | avatar:me.PNG:80,78,71,45,68,65,84,65 | notes=plain text | blob:raw.bin:66,0,255,10",
          "200 boundary=true title=Hello",
          "fake 201 stored",
          "multipart=1 json=0 form=0",
          "hasFile avatar=1 avatar+contents=1 avatar+file=1 wrong contents=0 name field=1 missing=0",
          "type prefix=1 boundary length=40",
          "body has avatar headers=1 blob type=1 no length for empty=1",
          "",
        ].join("\n"),
      );
      // Guzzle's part headers. (Bun's formData() drops part types here, so
      // they are checked on the raw body.)
      const [first = "", second = ""] = bodies;
      const boundary = first.slice(2, 42);
      expect(first).toContain(
        'Content-Disposition: form-data; name="avatar"; filename="me.PNG"\r\nContent-Length: 8\r\nContent-Type: image/png\r\n\r\nPNG-DATA\r\n',
      );
      expect(first).toContain(
        'name="blob"; filename="raw.bin"\r\nContent-Length: 4\r\nContent-Type: application/x-custom\r\n\r\nB\u0000\ufffd\n\r\n',
      );
      expect(first).toContain(
        'Content-Disposition: form-data; name="notes"\r\nContent-Length: 10\r\n\r\nplain text\r\n',
      );
      expect(first.endsWith(`--${boundary}--\r\n`)).toBe(true);
      expect(second).toBe(
        `--${second.slice(2, 42)}\r\nContent-Disposition: form-data; name="title"\r\nContent-Length: 5\r\n\r\nHello\r\n--${second.slice(2, 42)}--\r\n`,
      );
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
