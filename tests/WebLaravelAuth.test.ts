import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const libraries = ["libsqlite3.so.0", "libsodium.so.23"];
const available = libraries.every((library) =>
  spawnSync("clang", [`-print-file-name=${library}`], {
    encoding: "utf8",
  }).stdout?.includes("/"),
);

test.skipIf(process.platform !== "linux" || !available)(
  "Laravel session guards and policies protect browser routes",
  async () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-auth-"));
    let server: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const src = join(out, "scaffold");
      const scaffold = spawnSync(
        "bun",
        [resolve("scripts/create_laravel_app.ts"), src],
        { encoding: "utf8", timeout: 90_000 },
      );
      expect(scaffold.status, scaffold.stdout + scaffold.stderr).toBe(0);
      const installed = spawnSync(
        "bun",
        [
          resolve("index.ts"),
          "install",
          resolve("packages/bpl-auth/bpl-auth-0.1.0.tgz"),
        ],
        { cwd: src, encoding: "utf8", timeout: 90_000 },
      );
      expect(installed.status, installed.stdout + installed.stderr).toBe(0);
      const main = join(src, "auth_fixture.bpl");
      writeFileSync(
        main,
        String.raw`
import [Application], [RouteGroup], [Request], [Response], [Form], [FormRequest], [ModelBinding], allowAnyone from "bpl-laravel";
import [SessionStore], [Session], session, csrfToken, verifyCsrf from "bpl-laravel/session";
import [UserProvider], [SessionGuard], redirectIntended from "bpl-laravel/auth";
import [Authorization], [Gate], [GateCheck] from "bpl-laravel/authorization";
import [SQLite], [Statement] from "bpl-sqlite";
import [AuthCrypto] from "bpl-auth";
import [Validator] from "bpl-validation";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import atoi, strcmp from "std/c.bpl";

struct User { id: String, email: String }
struct Credentials { email: string, password: string }
struct Post { owner: String, title: String }

global releasedPosts: int = 0;

frame postById(id: string) ret Option<Post> {
    switch (id) {
        case "one": return Option<Post>.Some(Post { owner: String.new("member-1"), title: String.new("Own post") });
        case "two": return Option<Post>.Some(Post { owner: String.new("another-member"), title: String.new("Private post") });
        case "broken": return Option<Post>.Some(Post { owner: String.new("member-1"), title: String.new("Broken post") });
        default: return Option<Post>.None;
    }
}

frame releasePost(post: *Post) {
    post.owner.destroy();
    post.title.destroy();
    releasedPosts = releasedPosts + 1;
}

frame showPost(post: *Post, _req: *Request, res: *Response) { res.text(post.title.data); }

frame missingPost(_req: *Request, res: *Response) {
    local result: Authorization = Authorization.denyAsNotFound();
    result.authorize(res);
}

frame countReleased(_req: *Request, res: *Response) {
    local count: String = String.fromInt(cast<long>(releasedPosts));
    local owner: *String = &count;
    defer owner.destroy();
    res.text(count.data);
}

struct PostPolicy {
    legacy: bool,

    frame view(this: *PostPolicy, actor: *User, post: *Post) ret Authorization {
        if (strcmp(actor.id.data, post.owner.data) != 0) {
            return Authorization.denyAsNotFound();
        }
        return Authorization.allow();
    }

    frame update(this: *PostPolicy, actor: *User, post: *Post) ret Authorization {
        if (strcmp(post.title.data, "Broken post") == 0) { throw "Policy error"; }
        if (strcmp(actor.id.data, post.owner.data) != 0) {
            return Authorization.deny("You do not own \"this\" post.");
        }
        return Authorization.allow();
    }

    frame create(this: *PostPolicy, _actor: *User, post: *Post) ret Authorization {
        if (post != nullptr) { throw "Create expects no resource"; }
        return Authorization.allow();
    }

    frame before(this: *PostPolicy, _actor: *User, ability: string, _post: *Post) ret Option<Authorization> {
        if (strcmp(ability, "staff-preview") == 0) { return Option<Authorization>.Some(Authorization.allow()); }
        return Option<Authorization>.None;
    }

    frame after(this: *PostPolicy, _actor: *User, ability: string, _post: *Post, _previous: Option<Authorization>) ret Option<Authorization> {
        if (this.legacy && ((strcmp(ability, "legacy") == 0) || (strcmp(ability, "update") == 0))) {
            return Option<Authorization>.Some(Authorization.allow());
        }
        return Option<Authorization>.None;
    }
}

frame guestsMayBrowse(actor: *User, _post: *Post) ret Authorization {
    if (actor == nullptr) { return Authorization.allow(); }
    return Authorization.denyWithStatus(409, "Already signed in.");
}

struct PolicyRoutes {
    view: *ModelBinding<Post>,
    edit: *ModelBinding<Post>,
    create: *GateCheck<User,Post>,
    browse: *GateCheck<User,Post>,

    frame posts(this: *PolicyRoutes, routes: *RouteGroup) {
        routes.get("/{post}", "post", this.view.handle);
        routes.get("/{post}/edit", "post.edit", this.edit.handle);
        routes.appendMiddleware(this.create.handle);
        routes.get("/create/form", "post.create", health);
    }

    frame catalog(this: *PolicyRoutes, routes: *RouteGroup) {
        routes.appendMiddleware(this.browse.handle);
        routes.get("/", "catalog", health);
    }
}

frame identify(user: *User) ret string { return user.id.data; }
frame releaseUser(user: *User) { user.id.destroy(); user.email.destroy(); }
frame readUser(row: *Statement) ret User {
    return User { id: String.new(row.text(0)), email: String.new(row.text(1)) };
}

struct Users {
    db: *SQLite,
    dummy: string,

    frame retrieve(this: *Users, id: string) ret Option<User> {
        local row: Statement = this.db.prepare("SELECT id,email FROM users WHERE id=? AND active=1");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id);
        if (row.step()) { return Option<User>.Some(readUser(&row)); }
        return Option<User>.None;
    }

    frame authenticate(this: *Users, credentials: *Credentials) ret Option<User> {
        local row: Statement = this.db.prepare("SELECT id,email,password_hash FROM users WHERE email=? AND active=1");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, credentials.email);
        if (!row.step()) {
            AuthCrypto.verify(this.dummy, credentials.password);
            return Option<User>.None;
        }
        if (!AuthCrypto.verify(row.text(2), credentials.password)) { return Option<User>.None; }
        return Option<User>.Some(readUser(&row));
    }
}

frame decode(form: *Form) ret Credentials {
    return Credentials { email: form.get("email").unwrapOr(""), password: form.get("password").unwrapOr("") };
}

frame rules(input: *Credentials, validator: *Validator) {
    validator.required("email", input.email).required("password", input.password);
}

frame loginPage(req: *Request, res: *Response) {
    local token: String = csrfToken(req);
    local owner: *String = &token;
    defer owner.destroy();
    res.text(token.data);
}

frame health(_req: *Request, res: *Response) { res.text("ready"); }
frame intended(req: *Request, res: *Response) { redirectIntended(req, res, "/"); }

struct Actions {
    guard: *SessionGuard<User,Credentials>,
    admin: *SessionGuard<User,Credentials>,

    frame submit(this: *Actions, credentials: *Credentials, req: *Request, res: *Response) {
        if (!this.guard.attempt(req, credentials, false)) {
            res.status(422).json("{\"message\":\"Invalid credentials.\"}");
            return;
        }
        redirectIntended(req, res, "/account");
    }

    frame profile(this: *Actions, req: *Request, res: *Response) {
        local user: User = this.guard.user(req).unwrap();
        local owner: *User = &user;
        defer releaseUser(owner);
        # Auth::id() reads the same identifier without loading the user.
        local stored: String = this.guard.id(req).unwrap();
        local same: bool = strcmp(stored.data, user.id.data) == 0;
        stored.destroy();
        if (!same) {
            res.text("id mismatch");
            return;
        }
        res.text(user.email.data);
    }

    frame signOut(this: *Actions, req: *Request, res: *Response) {
        local data: *Session = session(req);
        this.guard.logout(req);
        data.invalidate();
        data.regenerateToken();
        res.redirect("/login");
    }

    frame configureAccount(this: *Actions, routes: *RouteGroup) {
        routes.appendMiddleware(this.guard.requireAuth);
        routes.get("/account", "account", this.profile);
        routes.get("/intended", "intended", intended);
        routes.post("/logout", "logout", this.signOut);
    }

    frame configureAdmin(this: *Actions, routes: *RouteGroup) {
        routes.appendMiddleware(this.admin.requireAuth);
        routes.get("/", "admin", health);
    }
}

frame seed(db: *SQLite) {
    db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, active INTEGER NOT NULL)");
    local hash: String = AuthCrypto.passwordHash("fixture-password-123");
    local owner: *String = &hash;
    defer owner.destroy();
    local row: Statement = db.prepare("INSERT OR IGNORE INTO users VALUES('member-1','member@example.test',?,1)");
    local rowOwner: *Statement = &row;
    defer rowOwner.close();
    row.bindText(1, hash.data);
    row.step();
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 3) { return 1; }
    AuthCrypto.init();
    local db: SQLite = SQLite.open(argv[1]);
    local dbOwner: *SQLite = &db;
    defer dbOwner.close();
    if (strcmp(argv[2], "disable") == 0) {
        db.exec("UPDATE users SET active=0");
        return 0;
    }
    seed(&db);
    SessionStore.install(&db);
    local store: SessionStore = SessionStore.new(&db, "laravel_session", 3600, false);
    local dummy: String = AuthCrypto.passwordHash("fixture-unused-password");
    local dummyOwner: *String = &dummy;
    defer dummyOwner.destroy();
    local users: Users = Users { db: &db, dummy: dummy.data };
    local provider: UserProvider<User,Credentials> = UserProvider<User,Credentials>.new(users.authenticate, users.retrieve, identify, releaseUser);
    local web: SessionGuard<User,Credentials> = SessionGuard<User,Credentials>.new("web", "/login", provider);
    local webOwner: *SessionGuard<User,Credentials> = &web;
    defer webOwner.destroy();
    local admin: SessionGuard<User,Credentials> = SessionGuard<User,Credentials>.new("admin", "/login", provider);
    local adminOwner: *SessionGuard<User,Credentials> = &admin;
    defer adminOwner.destroy();
    local actions: Actions = Actions { guard: &web, admin: &admin };
    local policy: PostPolicy = PostPolicy { legacy: true };
    local gates: Gate<User,Post> = Gate<User,Post>.new();
    local gatesOwner: *Gate<User,Post> = &gates;
    defer gatesOwner.destroy();
    gates.define("view", policy.view);
    gates.define("update", policy.update);
    gates.define("create", policy.create);
    gates.defineForGuests("browse", guestsMayBrowse);
    gates.define("staff-preview", policy.update);
    gates.before(policy.before);
    gates.after(policy.after);
    local actor: User = User { id: String.new("member-1"), email: String.new("member@example.test") };
    local actorOwner: *User = &actor;
    defer releaseUser(actorOwner);
    if (!gates.denies("missing", &actor, nullptr) ||
        !gates.allows("staff-preview", &actor, nullptr) ||
        !gates.allows("legacy", &actor, nullptr)) { return 2; }
    local viewCheck: GateCheck<User,Post> = GateCheck<User,Post>.new(&gates, "view", web.user, releaseUser);
    local editCheck: GateCheck<User,Post> = GateCheck<User,Post>.new(&gates, "update", web.user, releaseUser);
    local createCheck: GateCheck<User,Post> = GateCheck<User,Post>.new(&gates, "create", web.user, releaseUser);
    local browseCheck: GateCheck<User,Post> = GateCheck<User,Post>.new(&gates, "browse", web.user, releaseUser);
    local view: ModelBinding<Post> = ModelBinding<Post>.new("post", postById, showPost, releasePost);
    view.can(viewCheck.authorize);
    view.missing = missingPost;
    local edit: ModelBinding<Post> = ModelBinding<Post>.new("post", postById, showPost, releasePost);
    edit.can(editCheck.authorize);
    local policyRoutes: PolicyRoutes = PolicyRoutes { view: &view, edit: &edit, create: &createCheck, browse: &browseCheck };
    local form: FormRequest<Credentials> = FormRequest<Credentials>.new(2048, allowAnyone, rules, actions.submit);
    form.acceptForm(decode);
    local app: Application = Application.new();
    local appOwner: *Application = &app;
    defer appOwner.destroy();
    local routes: RouteGroup = app.group("");
    routes.get("/health", "health", health);
    routes.get("/released", "released", countReleased);
    routes.appendMiddleware(store.handle);
    routes.appendMiddleware(verifyCsrf);
    routes.get("/login", "login", loginPage);
    routes.post("/login", "login.submit", form.handle);
    routes.group("", actions.configureAccount);
    routes.group("/admin", actions.configureAdmin);
    routes.group("/posts", policyRoutes.posts);
    routes.group("/catalog", policyRoutes.catalog);
    app.listen("127.0.0.1", atoi(argv[2]));
    return 0;
}
`,
      );
      const exe = join(out, "app");
      const build = spawnSync(
        "bun",
        [
          resolve("index.ts"),
          "build",
          main,
          "-O",
          "3",
          "-o",
          exe,
          ...libraries.map((library) => `--clang-flag=-l:${library}`),
        ],
        { encoding: "utf8", timeout: 120_000 },
      );
      expect(build.status, build.stdout + build.stderr).toBe(0);
      const probe = createServer();
      await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
      const addr = probe.address();
      await new Promise<void>((done) => probe.close(() => done()));
      if (!addr || typeof addr === "string") throw new Error("No test port");
      const db = join(out, "auth.sqlite");
      const port = String(addr.port);
      const request = (
        path: string,
        cookie?: string,
        init: RequestInit = {},
      ) => {
        const headers = new Headers(init.headers);
        if (cookie) headers.set("cookie", cookie);
        return fetch(`http://127.0.0.1:${port}${path}`, {
          ...init,
          headers,
          redirect: "manual",
          keepalive: false,
          signal: AbortSignal.timeout(5000),
        });
      };
      const start = async () => {
        const child = Bun.spawn([exe, db, port], {
          stdout: "ignore",
          stderr: "inherit",
        });
        server = child;
        for (let i = 0; i < 150; i++) {
          const alive = await request("/health").catch(() => undefined);
          if (alive?.ok) {
            await alive.text();
            return;
          }
          if (child.exitCode !== null) break;
          await Bun.sleep(20);
        }
        throw new Error("Auth fixture did not start");
      };
      const stop = async () => {
        if (!server) throw new Error("No running auth fixture");
        server.kill("SIGTERM");
        expect(await server.exited).toBe(0);
        server = undefined;
      };
      const cookieFrom = (res: Response) =>
        res.headers.get("set-cookie")?.split(";")[0];
      const login = (
        cookie: string | undefined,
        token: string,
        password: string,
      ) =>
        request("/login", cookie, {
          method: "POST",
          body: new URLSearchParams({
            _token: token,
            email: "member@example.test",
            password,
          }),
        });

      await start();
      const destination = "/account?tag=a&tag=b";
      const guest = await request(destination);
      expect(guest.status).toBe(302);
      expect(guest.headers.get("location")).toBe("/login");
      const guestCookie = cookieFrom(guest);
      expect(guestCookie).toMatch(/^laravel_session=[0-9a-f]{64}$/);
      await guest.text();
      const mayBrowse = await request("/catalog", guestCookie);
      expect(await mayBrowse.text()).toBe("ready");
      const guestCreate = await request("/posts/create/form", guestCookie);
      expect(guestCreate.status).toBe(403);
      expect(await guestCreate.json()).toEqual({
        message: "This action is unauthorized.",
      });
      const api = await request("/account?tag=json", guestCookie, {
        headers: { Accept: "application/json" },
      });
      expect(api.status).toBe(401);
      expect(api.headers.get("location")).toBeNull();
      expect(await api.json()).toEqual({ message: "Unauthenticated." });
      const token = await (await request("/login", guestCookie)).text();
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      const failed = await login(guestCookie, token, "wrong-password");
      expect(failed.status).toBe(422);
      expect(cookieFrom(failed)).toBeUndefined();
      await failed.json();
      const loggedIn = await login(guestCookie, token, "fixture-password-123");
      expect(loggedIn.status).toBe(302);
      expect(loggedIn.headers.get("location")).toBe(destination);
      const memberCookie = cookieFrom(loggedIn);
      expect(memberCookie).toMatch(/^laravel_session=[0-9a-f]{64}$/);
      expect(memberCookie).not.toBe(guestCookie);
      await loggedIn.text();
      await stop();
      await start();
      expect(await (await request(destination, memberCookie)).text()).toBe(
        "member@example.test",
      );
      expect(await (await request("/posts/one", memberCookie)).text()).toBe(
        "Own post",
      );
      expect(
        await (await request("/posts/one/edit", memberCookie)).text(),
      ).toBe("Own post");
      const deniedEdit = await request("/posts/two/edit", memberCookie);
      expect(deniedEdit.status).toBe(403);
      expect(await deniedEdit.json()).toEqual({
        message: 'You do not own "this" post.',
      });
      for (const id of ["two", "missing"]) {
        const hidden = await request("/posts/" + id, memberCookie);
        expect(hidden.status).toBe(404);
        expect(await hidden.json()).toEqual({ message: "Not found." });
      }
      const policyError = await request("/posts/broken/edit", memberCookie);
      expect(policyError.status).toBe(500);
      await policyError.text();
      expect(await (await request("/released")).text()).toBe("5");
      expect(
        await (await request("/posts/create/form", memberCookie)).text(),
      ).toBe("ready");
      const mayNotBrowse = await request("/catalog", memberCookie);
      expect(mayNotBrowse.status).toBe(409);
      expect(await mayNotBrowse.json()).toEqual({
        message: "Already signed in.",
      });
      expect(
        (await request("/intended", memberCookie)).headers.get("location"),
      ).toBe("/");
      const admin = await request("/admin", memberCookie, {
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      expect(admin.status).toBe(401);
      await admin.json();
      expect((await request(destination, guestCookie)).status).toBe(302);
      const activeToken = await (await request("/login", memberCookie)).text();
      expect(activeToken).not.toBe(token);
      const logout = await request("/logout", memberCookie, {
        method: "POST",
        headers: { "X-CSRF-TOKEN": activeToken },
      });
      expect(logout.status).toBe(302);
      expect(logout.headers.get("location")).toBe("/login");
      const loggedOutCookie = cookieFrom(logout);
      expect(loggedOutCookie).toMatch(/^laravel_session=[0-9a-f]{64}$/);
      expect(loggedOutCookie).not.toBe(memberCookie);
      await logout.text();
      expect((await request(destination, memberCookie)).status).toBe(302);
      expect((await request(destination, loggedOutCookie)).status).toBe(302);

      const newToken = await (await request("/login", loggedOutCookie)).text();
      const relogged = await login(
        loggedOutCookie,
        newToken,
        "fixture-password-123",
      );
      expect(relogged.status).toBe(302);
      const disabledCookie = cookieFrom(relogged);
      expect(disabledCookie).toMatch(/^laravel_session=[0-9a-f]{64}$/);
      await relogged.text();
      await stop();
      const disable = spawnSync(exe, [db, "disable"], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(disable.status, disable.stdout + disable.stderr).toBe(0);
      await start();
      const disabled = await request(destination, disabledCookie, {
        headers: { Accept: "application/json" },
      });
      expect(disabled.status).toBe(401);
      await disabled.json();
    } finally {
      if (server) {
        server.kill("SIGKILL");
        await server.exited;
      }
      rmSync(out, { recursive: true, force: true });
    }
  },
  180_000,
);
