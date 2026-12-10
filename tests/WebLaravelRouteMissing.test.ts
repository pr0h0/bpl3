import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Route and resource missing() and withTrashed() with ModelBinding:
// a failed binding answers with the route's missing() handler instead of
// the 404, withTrashed() routes (show, edit and update of a resource by
// default) resolve through the binding's soft-deleting resolver, and
// currentRouteName()/routeIs() report the matched route with Str::is
// wildcards.
const source = String.raw`import [Application], [RouteGroup], [ModelBinding], [ApiResourceActions], [PendingResource], [RouteHandler], currentRouteName, routeIs from "bpl-laravel";
import [Request], [Response] from "bpl-express";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [Option] from "std/option.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf, strcmp from "std/c.bpl";

struct Note {
    id: int,
    trashed: bool,
}

# Note 1 exists; note 2 is soft deleted.
frame findNote(key: string) ret Option<Note> {
    if (strcmp(key, "1") == 0) {
        return Option<Note>.Some(Note { id: 1, trashed: false });
    }
    return Option<Note>.None;
}

frame findNoteWithTrashed(key: string) ret Option<Note> {
    if (strcmp(key, "2") == 0) {
        return Option<Note>.Some(Note { id: 2, trashed: true });
    }
    return findNote(key);
}

frame releaseNote(_note: *Note) {}

frame showNote(note: *Note, req: *Request, res: *Response) {
    local out: StringBuilder = StringBuilder.new(64);
    out.append("note ");
    out.appendInt(note.id);
    if (note.trashed) {
        out.append(" (trashed)");
    }
    out.append(" via ");
    out.append(currentRouteName(req));
    if (routeIs(req, "photos.*")) {
        out.append(" [photos]");
    }
    if (routeIs(req, "admin.*, notes.trashed")) {
        out.append(" [admin or trashed]");
    }
    res.text(out.toString());
    out.destroy();
}

frame backToIndex(_req: *Request, res: *Response) {
    res.status(302).setHeader("Location", "/photos");
    res.text("missing: back to the index");
}

frame listing(req: *Request, res: *Response) {
    local name: string = currentRouteName(req);
    if (routeIs(req, "photos.index")) {
        res.text(name);
    } else {
        res.text("unnamed");
    }
}

frame show(client: *TestClient, uri: string, method: string) {
    local response: TestResponse = client.get(uri);
    if (strcmp(method, "DELETE") == 0) {
        response.destroy();
        response = client.delete(uri, nullptr);
    }
    printf("%s %s -> %d %s\n", method, uri, response.status(), response.content());
    response.destroy();
}

frame main() ret int {
    try {
        return run();
    } catch (message: string) {
        printf("threw %s\n", message);
    }
    return 1;
}

frame run() ret int {
    local binding: ModelBinding<Note> = ModelBinding<Note>.new("note", findNote, showNote, releaseNote);
    binding.withTrashed(findNoteWithTrashed);
    local photo: ModelBinding<Note> = ModelBinding<Note>.new("photo", findNote, showNote, releaseNote);
    photo.withTrashed(findNoteWithTrashed);
    local app: Application = Application.new();
    local appOwner: *Application = &app;
    defer appOwner.destroy();
    local routes: RouteGroup = app.group("");
    local handler: RouteHandler = binding.handle;
    routes.get("/notes/{note}", "notes.show", handler);
    routes.get("/redirecting/{note}", "notes.redirecting", handler).missing(backToIndex);
    routes.get("/trashed/{note}", "notes.trashed", handler).withTrashed();
    routes.get("/plain", "plain", listing);
    local photoHandler: RouteHandler = photo.handle;
    local photos: PendingResource = routes.pendingApiResource("photos", "photos", "photo");
    photos.actions(ApiResourceActions { index: listing, store: listing, show: photoHandler, update: photoHandler, destroy: photoHandler }).missing(backToIndex).withTrashed("").register();
    local client: TestClient = TestClient.new(&app);
    local clientOwner: *TestClient = &client;
    defer clientOwner.destroy();
    show(&client, "/notes/1", "GET");
    show(&client, "/notes/2", "GET");
    show(&client, "/redirecting/1", "GET");
    show(&client, "/redirecting/9", "GET");
    show(&client, "/trashed/2", "GET");
    show(&client, "/trashed/9", "GET");
    show(&client, "/plain", "GET");
    show(&client, "/photos", "GET");
    show(&client, "/photos/1", "GET");
    show(&client, "/photos/2", "GET");
    show(&client, "/photos/9", "GET");
    show(&client, "/photos/2", "DELETE");
    return 0;
}
`;

const expected =
  'GET /notes/1 -> 200 note 1 via notes.show\nGET /notes/2 -> 404 {"error":"Model not found"}\nGET /redirecting/1 -> 200 note 1 via notes.redirecting\nGET /redirecting/9 -> 302 missing: back to the index\nGET /trashed/2 -> 200 note 2 (trashed) via notes.trashed [admin or trashed]\nGET /trashed/9 -> 404 {"error":"Model not found"}\nGET /plain -> 200 unnamed\nGET /photos -> 200 photos.index\nGET /photos/1 -> 200 note 1 via photos.show [photos]\nGET /photos/2 -> 200 note 2 (trashed) via photos.show [photos]\nGET /photos/9 -> 302 missing: back to the index\nDELETE /photos/2 -> 302 missing: back to the index\n';

test.skipIf(skip)(
  "route missing(), withTrashed() and routeIs() follow Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-route-missing-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const result = spawnSync(exe, [], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ASAN_OPTIONS: "detect_leaks=1",
        },
      });
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(expected);
      expect(result.status).toBe(0);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
