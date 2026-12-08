import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const sqlitePath = spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
  encoding: "utf8",
}).stdout?.trim();

test.skipIf(process.platform !== "linux" || !sqlitePath?.includes("/"))(
  "Laravel browser sessions persist across restart, protect writes, and flash form errors",
  async () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-session-"));
    let server: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const src = join(out, "scaffold");
      const scaffold = spawnSync(
        "bun",
        [resolve("scripts/create_laravel_app.ts"), src],
        { encoding: "utf8", timeout: 90_000 },
      );
      expect(scaffold.status, scaffold.stdout + scaffold.stderr).toBe(0);
      const main = join(src, "session_fixture.bpl");
      const exe = join(out, "app");
      writeFileSync(
        main,
        String.raw`
import [Application], [RouteGroup], [Request], [Response], [Form], [FormRequest], allowAnyone from "bpl-laravel";
import [Session], [SessionStore], session, csrfToken, verifyCsrf, [ValidationRedirect], oldInput from "bpl-laravel/session";
import [SQLite], [Statement] from "bpl-sqlite";
import [Validator] from "bpl-validation";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import atoi, strcmp from "std/c.bpl";

frame hasValue(data: *Session, key: string, expected: string) ret bool {
    local value: String = data.get(key).unwrapOr(String.new(nullptr));
    local owner: *String = &value;
    defer owner.destroy();
    if (expected == nullptr) {
        return value.data == nullptr;
    }
    return (value.data != nullptr) && (strcmp(value.data, expected) == 0);
}

frame health(_req: *Request, res: *Response) {
    res.text("ready");
}

frame writeValues(req: *Request, res: *Response) {
    local data: *Session = session(req);
    data.put("persist", "database");
    data.flash("notice", "saved");
    data.flash("kept", "one more");
    data.now("current", "here");
    if (!hasValue(data, "notice", "saved") || !hasValue(data, "current", "here")) {
        throw "Current flash is missing";
    }
    res.status(303).setHeader("Location", "/read").end();
}

frame readValues(req: *Request, res: *Response) {
    local data: *Session = session(req);
    if (!hasValue(data, "persist", "database") || !hasValue(data, "notice", "saved") ||
        !hasValue(data, "kept", "one more") || !hasValue(data, "current", nullptr)) {
        throw "Incorrect session data after redirect";
    }
    data.keep("kept");
    res.text("after redirect");
}

frame readKept(req: *Request, res: *Response) {
    local data: *Session = session(req);
    if (!hasValue(data, "persist", "database") || !hasValue(data, "notice", nullptr) ||
        !hasValue(data, "kept", "one more")) {
        throw "Incorrect session data after aging";
    }
    data.reflash();
    res.text("kept");
}

frame forgetValues(req: *Request, res: *Response) {
    local data: *Session = session(req);
    if (!hasValue(data, "kept", "one more")) {
        throw "Reflashed value is missing";
    }
    data.forget("kept");
    data.flush();
    res.status(204).end();
}

frame checkEmpty(req: *Request, res: *Response) {
    local data: *Session = session(req);
    if (!hasValue(data, "persist", nullptr) || !hasValue(data, "notice", nullptr) ||
        !hasValue(data, "kept", nullptr)) {
        throw "Expected an empty session";
    }
    res.status(204).end();
}

struct Input {
    title: string,
    summary: string,
}

frame decode(form: *Form) ret Input {
    return Input { title: form.get("title").unwrapOr(""), summary: form.get("summary").unwrapOr("") };
}

frame rules(input: *Input, validator: *Validator) {
    validator.required("title", input.title);
}

frame save(input: *Input, _req: *Request, res: *Response) {
    res.text(input.title);
}

frame showForm(req: *Request, res: *Response) {
    local token: String = csrfToken(req);
    local tokenOwner: *String = &token;
    defer tokenOwner.destroy();
    res.setHeader("X-Test-CSRF", token.data);
    local errors: String = session(req).get("errors").unwrapOr(String.new(nullptr));
    local errorsOwner: *String = &errors;
    defer errorsOwner.destroy();
    local summary: String = oldInput(req, "summary").unwrapOr(String.new(nullptr));
    local summaryOwner: *String = &summary;
    defer summaryOwner.destroy();
    local password: String = oldInput(req, "password").unwrapOr(String.new(nullptr));
    local passwordOwner: *String = &password;
    defer passwordOwner.destroy();
    if (password.data != nullptr) { throw "Unexpected flashed password"; }
    if (errors.data != nullptr) {
        res.setHeader("X-Test-Summary", summary.data).json(errors.data);
    } else {
        if (summary.data != nullptr) { throw "Old input outlived the validation errors"; }
        res.status(204).end();
    }
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 4) { return 1; }
    local db: SQLite = SQLite.open(argv[1]);
    local dbOwner: *SQLite = &db;
    defer dbOwner.close();
    SessionStore.install(&db);
    local store: SessionStore = SessionStore.new(&db, "laravel_session", 3600, false);
    if (strcmp(argv[3], "expire") == 0) {
        db.exec("UPDATE laravel_sessions SET expires_at=0");
        store.prune();
        local row: Statement = db.prepare("SELECT count(*) FROM laravel_session_values");
        local owner: *Statement = &row;
        defer owner.close();
        if (!row.step() || row.integer(0) != 0) { return 2; }
        return 0;
    }
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    local routes: RouteGroup = app.group("");
    routes.get("/health", "health", health);
    routes.appendMiddleware(store.handle);
    routes.post("/write", "write", writeValues);
    routes.get("/read", "read", readValues);
    routes.get("/kept", "kept", readKept);
    routes.post("/forget", "forget", forgetValues);
    routes.get("/empty", "empty", checkEmpty);
    routes.appendMiddleware(verifyCsrf);
    local fields: Array<string> = Array<string>.new(1);
    local fieldsOwner: *Array<string> = &fields;
    defer fieldsOwner.destroy();
    fields.push("summary");
    local redirect: ValidationRedirect = ValidationRedirect.new("/form", &fields);
    local form: FormRequest<Input> = FormRequest<Input>.new(2048, allowAnyone, rules, save);
    form.acceptForm(decode);
    form.onInvalidForm(redirect.handle);
    routes.get("/form", "form", showForm);
    routes.patch("/form", "form.update", form.handle);
    app.listen("127.0.0.1", atoi(argv[2]));
    return 0;
}
`,
      );
      const build = spawnSync(
        "bun",
        [
          resolve("index.ts"),
          "build",
          main,
          "-O",
          "3",
          "--clang-flag=-l:libsqlite3.so.0",
          "-o",
          exe,
        ],
        { encoding: "utf8", timeout: 90_000 },
      );
      expect(build.status, build.stdout + build.stderr).toBe(0);

      const probe = createServer();
      await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
      const addr = probe.address();
      await new Promise<void>((done) => probe.close(() => done()));
      if (!addr || typeof addr === "string") throw new Error("No test port");
      const db = join(out, "session.sqlite");
      const port = String(addr.port);
      const origin = `http://127.0.0.1:${port}`;
      const request = (path: string, cookie?: string, method = "GET") =>
        fetch(origin + path, {
          method,
          keepalive: false,
          redirect: "manual",
          headers: cookie ? { Cookie: cookie } : undefined,
          signal: AbortSignal.timeout(3000),
        });
      const submit = (
        cookie: string | undefined,
        fields: Record<string, string>,
        headers: Record<string, string> = {},
      ) =>
        fetch(origin + "/form", {
          method: "POST",
          keepalive: false,
          redirect: "manual",
          headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
          body: new URLSearchParams({ _method: "PATCH", ...fields }),
          signal: AbortSignal.timeout(3000),
        });
      const start = async () => {
        const child = Bun.spawn([exe, db, port, "serve"], {
          stdout: "ignore",
          stderr: "inherit",
        });
        server = child;
        for (let attempt = 0; attempt < 100; attempt++) {
          const health = await request("/health").catch(() => undefined);
          if (health?.ok) {
            await health.text();
            return;
          }
          if (child.exitCode !== null) break;
          await Bun.sleep(20);
        }
        throw new Error("Session fixture did not start");
      };
      const stop = async () => {
        const child = server;
        if (!child) throw new Error("No running fixture");
        child.kill("SIGTERM");
        expect(await child.exited).toBe(0);
        server = undefined;
      };

      await start();
      const redirect = await request("/write", undefined, "POST");
      expect(redirect.status).toBe(303);
      expect(redirect.headers.get("location")).toBe("/read");
      const cookieHeader = redirect.headers.get("set-cookie") ?? "";
      expect(cookieHeader).toMatch(/^laravel_session=[0-9a-f]{64};/);
      expect(cookieHeader).toContain("HttpOnly");
      expect(cookieHeader).toContain("SameSite=Lax");
      const cookie = cookieHeader.split(";")[0];
      await redirect.text();

      await stop();
      await start();
      const read = await request("/read", cookie);
      expect(read.status).toBe(200);
      expect(await read.text()).toBe("after redirect");
      expect(read.headers.get("set-cookie")).toBeNull();

      const other = await request("/empty");
      expect(other.status).toBe(204);
      const otherCookie = other.headers.get("set-cookie")?.split(";")[0];
      expect(otherCookie).toMatch(/^laravel_session=[0-9a-f]{64}$/);
      expect(otherCookie).not.toBe(cookie);
      const kept = await request("/kept", cookie);
      expect(kept.status).toBe(200);
      expect(await kept.text()).toBe("kept");
      const flushed = await request("/forget", cookie, "POST");
      expect(flushed.status).toBe(204);
      expect((await request("/empty", cookie)).status).toBe(204);

      const form = await request("/form", cookie);
      expect(form.status).toBe(204);
      const token = form.headers.get("x-test-csrf") ?? "";
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      expect((await request("/form", cookie, "HEAD")).status).toBe(204);
      const otherForm = await request("/form", otherCookie);
      const otherToken = otherForm.headers.get("x-test-csrf") ?? "";
      expect(otherToken).toMatch(/^[a-f0-9]{64}$/);
      expect(otherToken).not.toBe(token);
      for (const [sessionCookie, body] of [
        [cookie, { title: "missing token" }],
        [cookie, { title: "wrong session", _token: otherToken }],
        [undefined, { title: "no session", _token: token }],
      ] as const) {
        const denied = await submit(sessionCookie, body);
        expect(denied.status).toBe(419);
        await denied.text();
      }
      const saved = await submit(cookie, { title: "saved", _token: token });
      expect(saved.status).toBe(200);
      expect(await saved.text()).toBe("saved");
      const json = await submit(
        cookie,
        {},
        { Accept: "application/json", "X-CSRF-TOKEN": token },
      );
      expect(json.status).toBe(422);
      expect(await json.json()).toEqual({ errors: { title: "required" } });
      expect((await request("/form", cookie)).status).toBe(204);
      const invalid = await submit(cookie, {
        _token: token,
        summary: "remember this",
        password: "secret",
      });
      expect(invalid.status).toBe(302);
      expect(invalid.headers.get("location")).toBe("/form");
      await invalid.text();
      await stop();
      await start();
      expect((await request("/form", otherCookie)).status).toBe(204);
      const errors = await request("/form", cookie);
      expect(errors.status).toBe(200);
      expect(errors.headers.get("x-test-csrf")).toBe(token);
      expect(errors.headers.get("x-test-summary")).toBe("remember this");
      expect(await errors.json()).toEqual({ errors: { title: "required" } });
      expect((await request("/form", cookie)).status).toBe(204);

      const writeBeforeExpiry = await request("/write", cookie, "POST");
      expect(writeBeforeExpiry.status).toBe(303);
      await writeBeforeExpiry.text();
      await stop();
      const expire = spawnSync(exe, [db, port, "expire"], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(expire.status, expire.stdout + expire.stderr).toBe(0);
      await start();
      const expired = await request("/empty", cookie);
      expect(expired.status).toBe(204);
      const newCookie = expired.headers.get("set-cookie")?.split(";")[0];
      expect(newCookie).toMatch(/^laravel_session=[0-9a-f]{64}$/);
      expect(newCookie).not.toBe(cookie);
    } finally {
      if (server) {
        server.kill("SIGKILL");
        await server.exited;
      }
      rmSync(out, { recursive: true, force: true });
    }
  },
  120_000,
);
