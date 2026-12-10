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
import [Session], [SessionStore], session, csrfToken, verifyCsrf, [ValidationRedirect], oldInput, redirectBack from "bpl-laravel/session";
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

frame regenerateSession(req: *Request, res: *Response) {
    local data: *Session = session(req);
    data.put("identity", "member");
    data.flash("transition", "signed in");
    data.now("during", "request only");
    res.appendHeader("Set-Cookie", "preference=compact; Path=/");
    data.regenerate();
    data.regenerate();
    if (!hasValue(data, "identity", "member") || !hasValue(data, "transition", "signed in") ||
        !hasValue(data, "during", "request only")) {
        throw "Regeneration lost current session data";
    }
    data.put("written", "after");
    res.status(204).end();
}

frame identity(req: *Request, res: *Response) {
    local data: *Session = session(req);
    if (hasValue(data, "identity", "member") && hasValue(data, "written", "after")) {
        if (hasValue(data, "during", nullptr) && hasValue(data, "transition", "signed in")) {
            res.text("member with flash");
        } else {
            res.text("member");
        }
    } else {
        res.text("guest");
    }
}

frame refreshToken(req: *Request, res: *Response) {
    session(req).regenerateToken();
    res.status(204).end();
}

frame previousPage(req: *Request, res: *Response) {
    redirectBack(req, res, "/fallback");
}

frame invalidateSession(req: *Request, res: *Response) {
    local data: *Session = session(req);
    data.flash("logout", "discard this");
    data.invalidate();
    if (!hasValue(data, "identity", nullptr) || !hasValue(data, "logout", nullptr) ||
        !hasValue(data, "_token", nullptr)) {
        throw "Invalidation retained session data";
    }
    data.regenerateToken();
    res.status(204).end();
}

frame migrateKeeping(req: *Request, res: *Response) {
    session(req).migrate(false);
    res.status(204).end();
}

frame migrateDestroying(req: *Request, res: *Response) {
    session(req).migrate(true);
    res.status(204).end();
}

global FIXTURE_DB: *SQLite = nullptr;

frame rejectedRotation(req: *Request, res: *Response) {
    local data: *Session = session(req);
    data.put("keep_original", "yes");
    FIXTURE_DB.exec("CREATE TEMP TRIGGER block_test_rotation BEFORE DELETE ON main.sessions BEGIN SELECT RAISE(ABORT,'test refused rotation'); END");
    defer FIXTURE_DB.exec("DROP TRIGGER temp.block_test_rotation");
    try {
        data.regenerate();
    } catch (_err: string) {
        if (!hasValue(data, "keep_original", "yes")) {
            throw "Failed rotation lost the original data";
        }
        data.forget("keep_original");
        res.status(409).end();
        return;
    }
    throw "Expected rotation to fail";
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 4) { return 1; }
    local db: SQLite = SQLite.open(argv[1]);
    local dbOwner: *SQLite = &db;
    defer dbOwner.close();
    SessionStore.install(&db);
    FIXTURE_DB = &db;
    local store: SessionStore = SessionStore.new(&db, "laravel_session", 3600, false);
    if (strcmp(argv[3], "expire") == 0) {
        local columns: Statement = db.prepare("SELECT count(*) FROM sessions WHERE user_agent IS NOT NULL AND ip_address='127.0.0.1' AND payload LIKE '{%'");
        local columnsOwner: *Statement = &columns;
        defer columnsOwner.close();
        if (!columns.step() || columns.integer(0) == 0) { return 3; }
        db.exec("UPDATE sessions SET last_activity=0");
        store.prune();
        local row: Statement = db.prepare("SELECT count(*) FROM sessions");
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
    routes.post("/rotate-fresh", "rotate.fresh", regenerateSession);
    routes.appendMiddleware(verifyCsrf);
    local fields: Array<string> = Array<string>.new(1);
    local fieldsOwner: *Array<string> = &fields;
    defer fieldsOwner.destroy();
    fields.push("summary");
    local redirect: ValidationRedirect = ValidationRedirect.new("/form", &fields);
    local form: FormRequest<Input> = FormRequest<Input>.new(2048, allowAnyone, rules, save);
    form.acceptForm(decode);
    form.onInvalidForm(redirect.handle);
    local back: ValidationRedirect = ValidationRedirect.back("/fallback", &fields);
    local backForm: FormRequest<Input> = FormRequest<Input>.new(2048, allowAnyone, rules, save);
    backForm.acceptForm(decode);
    backForm.onInvalidForm(back.handle);
    routes.get("/form", "form", showForm);
    routes.patch("/form", "form.update", form.handle);
    routes.get("/form/alternate", "form.alternate", showForm);
    routes.patch("/form/back", "form.back", backForm.handle);
    routes.get("/previous", "previous", previousPage);
    routes.get("/identity", "identity", identity);
    routes.post("/login", "login", regenerateSession);
    routes.post("/refresh-token", "token", refreshToken);
    routes.post("/reject-rotation", "rotate.rejected", rejectedRotation);
    routes.post("/migrate", "migrate", migrateKeeping);
    routes.post("/migrate-destroy", "migrate.destroy", migrateDestroying);
    routes.post("/logout", "logout", invalidateSession);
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
      const request = (
        path: string,
        cookie?: string,
        method = "GET",
        token?: string,
        headers: Record<string, string> = {},
      ) =>
        fetch(origin + path, {
          method,
          keepalive: false,
          redirect: "manual",
          headers: {
            ...(cookie ? { Cookie: cookie } : {}),
            ...(token ? { "X-CSRF-TOKEN": token } : {}),
            ...headers,
          },
          signal: AbortSignal.timeout(3000),
        });
      const submit = (
        cookie: string | undefined,
        fields: Record<string, string>,
        headers: Record<string, string> = {},
        path = "/form",
      ) =>
        fetch(origin + path, {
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

      const fresh = await request("/rotate-fresh", undefined, "POST");
      expect(fresh.status).toBe(204);
      const freshHeaders = fresh.headers.getSetCookie();
      expect(freshHeaders).toHaveLength(2);
      expect(freshHeaders[0]).toMatch(/^laravel_session=[0-9a-f]{64};/);
      expect(freshHeaders[1]).toBe("preference=compact; Path=/");
      const freshCookie = freshHeaders[0]?.split(";")[0];
      expect(await (await request("/identity", freshCookie)).text()).toBe(
        "member with flash",
      );

      const anon = await request("/form", newCookie);
      const anonToken = anon.headers.get("x-test-csrf") ?? "";
      expect(anonToken).toMatch(/^[a-f0-9]{64}$/);
      const login = await request("/login", newCookie, "POST", anonToken);
      expect(login.status).toBe(204);
      const issued = login.headers.getSetCookie();
      expect(issued).toHaveLength(2);
      expect(issued[0]).toBe("preference=compact; Path=/");
      const memberCookie = issued[1]?.split(";")[0];
      expect(memberCookie).toMatch(/^laravel_session=[0-9a-f]{64}$/);
      expect(memberCookie).not.toBe(newCookie);
      expect(await (await request("/identity", newCookie)).text()).toBe(
        "guest",
      );
      await stop();
      await start();
      expect(await (await request("/identity", memberCookie)).text()).toBe(
        "member with flash",
      );
      expect(await (await request("/identity", memberCookie)).text()).toBe(
        "member",
      );
      const member = await request("/form", memberCookie);
      const memberToken = member.headers.get("x-test-csrf") ?? "";
      expect(memberToken).toMatch(/^[a-f0-9]{64}$/);
      expect(memberToken).not.toBe(anonToken);
      const stale = await request(
        "/refresh-token",
        memberCookie,
        "POST",
        anonToken,
      );
      expect(stale.status).toBe(419);
      await stale.text();
      const refreshed = await request(
        "/refresh-token",
        memberCookie,
        "POST",
        memberToken,
      );
      expect(refreshed.status).toBe(204);
      expect(refreshed.headers.getSetCookie()).toHaveLength(0);
      const afterRefresh = await request("/form", memberCookie);
      const refreshedToken = afterRefresh.headers.get("x-test-csrf") ?? "";
      expect(refreshedToken).toMatch(/^[a-f0-9]{64}$/);
      expect(refreshedToken).not.toBe(memberToken);
      // migrate(false) moves the data and CSRF token to a new ID and keeps
      // the old session; migrate(true) deletes the old one.
      const migrated = await request(
        "/migrate",
        memberCookie,
        "POST",
        refreshedToken,
      );
      expect(migrated.status).toBe(204);
      const movedCookie = migrated.headers.getSetCookie()[0]?.split(";")[0];
      expect(movedCookie).toMatch(/^laravel_session=[0-9a-f]{64}$/);
      expect(movedCookie).not.toBe(memberCookie);
      expect(await (await request("/identity", movedCookie)).text()).toBe(
        "member",
      );
      expect(await (await request("/identity", memberCookie)).text()).toBe(
        "member",
      );
      const movedForm = await request("/form", movedCookie);
      expect(movedForm.headers.get("x-test-csrf")).toBe(refreshedToken);
      const destroyed = await request(
        "/migrate-destroy",
        movedCookie,
        "POST",
        refreshedToken,
      );
      expect(destroyed.status).toBe(204);
      const finalCookie = destroyed.headers.getSetCookie()[0]?.split(";")[0];
      expect(finalCookie).not.toBe(movedCookie);
      expect(await (await request("/identity", movedCookie)).text()).toBe(
        "guest",
      );
      expect(await (await request("/identity", finalCookie)).text()).toBe(
        "member",
      );
      const rejected = await request(
        "/reject-rotation",
        memberCookie,
        "POST",
        refreshedToken,
      );
      expect(rejected.status).toBe(409);
      expect(rejected.headers.getSetCookie()).toHaveLength(0);
      expect(await (await request("/identity", memberCookie)).text()).toBe(
        "member",
      );
      const logout = await request(
        "/logout",
        memberCookie,
        "POST",
        refreshedToken,
      );
      expect(logout.status).toBe(204);
      const retired = logout.headers.getSetCookie();
      expect(retired).toHaveLength(1);
      const guestCookie = retired[0]?.split(";")[0];
      expect(guestCookie).toMatch(/^laravel_session=[0-9a-f]{64}$/);
      expect(guestCookie).not.toBe(memberCookie);
      expect(await (await request("/identity", memberCookie)).text()).toBe(
        "guest",
      );
      expect(await (await request("/identity", guestCookie)).text()).toBe(
        "guest",
      );
      const guest = await request("/form", guestCookie);
      const guestToken = guest.headers.get("x-test-csrf") ?? "";
      expect(guestToken).toMatch(/^[a-f0-9]{64}$/);
      expect(guestToken).not.toBe(refreshedToken);

      const freshForm = await request("/form", undefined, "GET", undefined, {
        "X-Requested-With": "XMLHttpRequest",
      });
      const backCookie = freshForm.headers.get("set-cookie")?.split(";")[0];
      const backToken = freshForm.headers.get("x-test-csrf") ?? "";
      expect(backCookie).toMatch(/^laravel_session=[0-9a-f]{64}$/);
      expect(backToken).toMatch(/^[a-f0-9]{64}$/);
      const invalidBack = (headers: Record<string, string> = {}) =>
        submit(
          backCookie,
          { _token: backToken, summary: "remember this" },
          headers,
          "/form/back",
        );
      const fallback = await invalidBack();
      expect(fallback.status).toBe(302);
      expect(fallback.headers.get("location")).toBe("/fallback");
      await fallback.text();
      const previous = "/form?tag=one&tag=two&q=a%2Bb%20c";
      const visited = await request(previous, backCookie);
      expect(visited.status).toBe(200);
      await visited.json();
      const skippedHeaders: Record<string, string>[] = [
        { "X-Requested-With": "XMLHttpRequest" },
        { "Sec-Purpose": "prefetch" },
        { Precognition: "true" },
      ];
      for (const headers of skippedHeaders) {
        const skipped = await request(
          "/form/alternate",
          backCookie,
          "GET",
          undefined,
          headers,
        );
        expect(skipped.status).toBe(204);
      }
      expect(
        (await request("/form/alternate", backCookie, "HEAD")).status,
      ).toBe(204);
      await stop();
      await start();
      for (const referer of [
        "http://elsewhere.example/form",
        "http://127.0.0.1:1/form",
        origin.replace("http:", "https:") + "/form",
        "//elsewhere.example/form",
        origin + "//elsewhere.example/form",
      ]) {
        const rejectedReferer = await invalidBack({ Referer: referer });
        expect(rejectedReferer.status).toBe(302);
        expect(rejectedReferer.headers.get("location")).toBe(previous);
        await rejectedReferer.text();
      }
      const destination = await request(previous, backCookie);
      expect(await destination.json()).toEqual({
        errors: { title: "required" },
      });
      expect(destination.headers.get("x-test-summary")).toBe("remember this");

      const preferred = "/form/alternate?tab=a%2Fb";
      const fromReferer = await invalidBack({ Referer: origin + preferred });
      expect(fromReferer.status).toBe(302);
      expect(fromReferer.headers.get("location")).toBe(preferred);
      await fromReferer.text();
      await (await request(preferred, backCookie)).json();
      const failedJson = await invalidBack({
        Accept: "application/json",
        Referer: origin + previous,
      });
      expect(failedJson.status).toBe(422);
      expect(failedJson.headers.get("location")).toBeNull();
      expect(await failedJson.json()).toEqual({
        errors: { title: "required" },
      });
      expect((await request(preferred, backCookie)).status).toBe(204);
      const backRedirect = await request("/previous", backCookie);
      expect(backRedirect.status).toBe(302);
      expect(backRedirect.headers.get("location")).toBe(preferred);
      await backRedirect.text();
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
