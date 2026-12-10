import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Sessions live in Laravel's single `sessions` table with a JSON payload,
// as in Laravel's Go and Rust ports: user_id comes from the session guard,
// ip_address and user_agent from the request, and flash data ages through
// `_flash.new` and `_flash.old`.
test.skipIf(skip)(
  "Laravel sessions use the sessions table with a JSON payload",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-session-table-"));
    try {
      const source = String.raw`
import [Application], [RouteGroup], [Request], [Response] from "bpl-laravel";
import [Session], [SessionStore], session from "bpl-laravel/session";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [SQLite], [Statement] from "bpl-sqlite";
import [String] from "std/string.bpl";
import [Option] from "std/option.bpl";
import printf from "std/c.bpl";

frame login(req: *Request, res: *Response) {
    local data: *Session = session(req);
    data.put("_auth.web", "7");
    data.put("cart.items.0", "apple");
    data.flash("status", "Welcome");
    data.now("draft", "only now");
    res.text("in");
}

frame text(data: *Session, key: string) ret String {
    local value: Option<String> = data.get(key);
    if (value.isSome()) {
        return value.unwrap();
    }
    return String.new("-");
}

frame show(req: *Request, res: *Response) {
    local data: *Session = session(req);
    local status: String = text(data, "status");
    local draft: String = text(data, "draft");
    local cart: String = text(data, "cart");
    printf("show: %s %s %s %d\n", status.data, draft.data, cart.data, cast<int>(data.has("cart.items.0")));
    status.destroy();
    draft.destroy();
    cart.destroy();
    res.text("shown");
}

frame row(db: *SQLite) {
    local q: Statement = db.prepare("SELECT count(*), max(user_id), max(ip_address IS NULL), max(user_agent), max(payload) FROM sessions");
    if (q.step()) {
        printf("rows=%d user=%lld ipnull=%lld agent=%s\n", cast<int>(q.integer(0)), q.integer(1), q.integer(2), q.text(3));
        printf("payload=%s\n", q.text(4));
    }
    q.close();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    SessionStore.install(&db);
    local store: SessionStore = SessionStore.new(&db, "laravel_session", 3600, false);
    local app: Application = Application.new();
    local routes: RouteGroup = app.group("");
    routes.appendMiddleware(store.handle);
    routes.post("/login", "login", login);
    routes.get("/show", "show", show);
    local client: TestClient = TestClient.new(&app);
    client.withSessionStore(store.forTesting()).withHeader("User-Agent", "probe/1.0");
    local first: TestResponse = client.post("/login", nullptr);
    first.assertOk();
    first.destroy();
    row(&db);
    loop (local i: int = 0; i < 2; i = i + 1) {
        local next: TestResponse = client.get("/show");
        next.assertOk();
        next.destroy();
    }
    row(&db);
    client.destroy();
    app.destroy();
    db.close();
    return 0;
}
`;
      const exe = buildNative(source, dir, [
        "--clang-flag=-fsanitize=address",
        "--clang-flag=-l:libsqlite3.so.0",
      ]);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ASAN_OPTIONS: "detect_leaks=1",
        },
      });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.stdout.trim().split("\n")).toEqual([
        "rows=1 user=7 ipnull=1 agent=probe/1.0",
        'payload={"_auth":{"web":"7"},"cart":{"items":{"0":"apple"}},"status":"Welcome","_flash":{"old":["status"],"new":[]}}',
        'show: Welcome - {"items":{"0":"apple"}} 1',
        'show: - - {"items":{"0":"apple"}} 1',
        "rows=1 user=7 ipnull=1 agent=probe/1.0",
        'payload={"_auth":{"web":"7"},"cart":{"items":{"0":"apple"}},"_flash":{"old":[],"new":[]},"_previous":{"url":"/show"}}',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
