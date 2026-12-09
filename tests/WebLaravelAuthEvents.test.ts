import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";

// Illuminate\Auth\Events from a session guard given a dispatcher:
// Attempting, Validated, Failed, Login (also from the remember cookie),
// Authenticated (once per request) and Logout.
const probe = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [SessionStore], session from "bpl-laravel/session";
import [Encrypter], [EncryptCookies] from "bpl-laravel/encryption";
import [UserProvider], [SessionGuard], [Attempting], [Validated], [Failed], [Login], [Authenticated], [Logout] from "bpl-laravel/auth";
import [Events] from "bpl-laravel/events";
import [SQLite], [Statement] from "bpl-sqlite";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf, snprintf, strlen, strncmp from "std/c.bpl";

extern strstr(haystack: string, needle: string) ret string;

global BODY: char[64];

frame say(res: *Response, text: string) {
    snprintf(cast<string>(&BODY[0]), 64, "%s", text);
    res.text(text);
}

struct User {
    id: String,
    token: String,
}

struct Credentials {
    email: string,
}

frame releaseUser(user: *User) {
    user.id.destroy();
    user.token.destroy();
}

frame identify(user: *User) ret string {
    return user.id.toString();
}

frame tokenOf(user: *User) ret string {
    return user.token.toString();
}

struct Users {
    db: *SQLite,

    frame read(this: *Users, row: *Statement) ret Option<User> {
        if (!row.step()) {
            return Option<User>.None;
        }
        local token: string = "";
        if (!row.isNull(1)) {
            token = row.text(1);
        }
        return Option<User>.Some(User { id: String.new(row.text(0)), token: String.new(token) });
    }

    frame retrieve(this: *Users, id: string) ret Option<User> {
        local row: Statement = this.db.prepare("SELECT id, remember_token FROM users WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id);
        return this.read(&row);
    }

    frame authenticate(this: *Users, credentials: *Credentials) ret Option<User> {
        local row: Statement = this.db.prepare("SELECT id, remember_token FROM users WHERE email = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, credentials.email);
        return this.read(&row);
    }

    frame retrieveByToken(this: *Users, id: string, token: string) ret Option<User> {
        local row: Statement = this.db.prepare("SELECT id, remember_token FROM users WHERE id = ? AND remember_token = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id).bindText(2, token);
        return this.read(&row);
    }

    frame updateRememberToken(this: *Users, user: *User, token: string) {
        local row: Statement = this.db.prepare("UPDATE users SET remember_token = ? WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, token).bindText(2, user.id.toString());
        row.step();
        user.token.destroy();
        user.token = String.new(token);
    }
}

global GUARD: *SessionGuard<User, Credentials> = nullptr;
global COOKIES: *EncryptCookies = nullptr;

frame login(req: *Request, res: *Response) {
    local credentials: Credentials = Credentials { email: "ada@example.com" };
    if (req.query.get("wrong").isSome()) {
        credentials.email = "nobody@example.com";
    }
    local remember: bool = req.query.get("remember").isSome();
    if (GUARD.attempt(req, &credentials, remember)) {
        say(res, "logged in");
    } else {
        res.status(422);
        say(res, "invalid");
    }
}

frame me(req: *Request, res: *Response) {
    local found: Option<User> = GUARD.user(req);
    if (!found.isSome()) {
        say(res, "guest");
        return;
    }
    local user: User = found.unwrap();
    local owner: *User = &user;
    defer releaseUser(owner);
    # A second lookup in the same request does not repeat Authenticated.
    local again: Option<User> = GUARD.user(req);
    local second: User = again.unwrap();
    releaseUser(&second);
    local text: StringBuilder = StringBuilder.new(32);
    text.append("user ");
    text.append(user.id.toString());
    if (GUARD.viaRemember(req)) {
        text.append(" via remember");
    }
    say(res, text.toString());
    text.destroy();
}

frame logout(req: *Request, res: *Response) {
    GUARD.logout(req);
    session(req).invalidate();
    say(res, "logged out");
}

# Replaces (or, with a nullptr pair, removes) the cookie "name" in the
# jar, keeping the others, as a browser does.
frame merge(jar: *StringBuilder, name: string, pair: string) {
    local current: String = String.new(jar.toString());
    local parts: Array<String> = current.split(';');
    current.destroy();
    local next: StringBuilder = StringBuilder.new(256);
    local length: ulong = cast<ulong>(strlen(name));
    loop (local i: int = 0; i < parts.len(); i = i + 1) {
        local part: string = parts.getRef(i).toString();
        loop (part[0] == ' ') {
            part = cast<string>(&part[1]);
        }
        local same: bool = (strncmp(part, name, length) == 0) && (part[cast<int>(length)] == '=');
        if (!same && (part[0] != 0)) {
            if (next.len() > 0) {
                next.append("; ");
            }
            next.append(part);
        }
        parts.getRef(i).destroy();
    }
    parts.destroy();
    if (pair != nullptr) {
        if (next.len() > 0) {
            next.append("; ");
        }
        next.append(pair);
    }
    jar.clear();
    jar.append(next.toString());
    next.destroy();
}

frame onAttempting(event: *Attempting<Credentials>) {
    printf("  event Attempting guard=%s email=%s remember=%d\n", event.guard, event.credentials.email, cast<int>(event.remember));
}

frame onValidated(event: *Validated<User>) {
    printf("  event Validated guard=%s user=%s\n", event.guard, event.user.id.toString());
}

frame onFailed(event: *Failed<Credentials>) {
    printf("  event Failed guard=%s email=%s\n", event.guard, event.credentials.email);
}

frame onLogin(event: *Login<User>) {
    printf("  event Login guard=%s user=%s remember=%d\n", event.guard, event.user.id.toString(), cast<int>(event.remember));
}

frame onAuthenticated(event: *Authenticated<User>) {
    printf("  event Authenticated guard=%s user=%s\n", event.guard, event.user.id.toString());
}

frame onLogout(event: *Logout<User>) {
    if (event.user == nullptr) {
        printf("  event Logout guard=%s user=none\n", event.guard);
    } else {
        printf("  event Logout guard=%s user=%s\n", event.guard, event.user.id.toString());
    }
}

# Sends one request and stores the cookies the response set in the jar;
# prints the body and the remember cookie's state.
frame send(app: *Application, path: string, jar: *StringBuilder) {
    local raw: StringBuilder = StringBuilder.new(256);
    raw.append("GET ");
    raw.append(path);
    raw.append(" HTTP/1.1\r\nHost: localhost\r\n");
    if (jar.len() > 0) {
        raw.append("Cookie: ");
        raw.append(jar.toString());
        raw.append("\r\n");
    }
    raw.append("\r\n");
    local req: Request = app.http.parseRequest(raw.toString());
    raw.destroy();
    local res: Response = Response.new(-1);
    app.http.router.handle(&req, &res);
    printf("%s -> %d %s\n", path, res.status_code, cast<string>(&BODY[0]));
    local set: Array<string> = res.headers.getAll("set-cookie");
    loop (local i: int = 0; i < set.len(); i = i + 1) {
        local header: string = set.get(i);
        local name: String = String.new(header);
        local cut: int = 0;
        loop ((header[cut] != 0) && (header[cut] != '=')) {
            cut = cut + 1;
        }
        local end: int = cut;
        loop ((header[end] != 0) && (header[end] != ';')) {
            end = end + 1;
        }
        local isRemember: bool = strncmp(header, GUARD.getRecallerName(), cast<ulong>(strlen(GUARD.getRecallerName()))) == 0;
        local expired: bool = strstr(header, "Max-Age=0") != nullptr;
        if (isRemember) {
            if (expired) {
                printf("  remember cookie expired\n");
            } else {
                local value: String = name.substring(cut + 1, end - cut - 1);
                local plain: Option<String> = COOKIES.decryptCookie(GUARD.getRecallerName(), value.toString());
                local text: String = plain.unwrap();
                printf("  remember cookie: %d chars, max-age=%d, httponly=%d\n", cast<int>(text.length), cast<int>(strstr(header, "Max-Age=34560000") != nullptr), cast<int>(strstr(header, "HttpOnly") != nullptr));
                printf("  plaintext id=%c sep=%c%c tail=%c\n", text.get(0), text.get(1), text.get(62), text.get(cast<int>(text.length) - 1));
                text.destroy();
                value.destroy();
            }
        }
        local cookieName: String = name.substring(0, cut);
        local pair: String = name.substring(0, end);
        if (expired) {
            merge(jar, cookieName.toString(), nullptr);
        } else {
            merge(jar, cookieName.toString(), pair.toString());
        }
        cookieName.destroy();
        pair.destroy();
        name.destroy();
    }
    set.destroy();
    res.destroy();
    req.destroy();
}

frame token(db: *SQLite) ret String {
    local row: Statement = db.prepare("SELECT coalesce(remember_token, '') FROM users WHERE id = '1'");
    row.step();
    local value: String = String.new(row.text(0));
    row.close();
    return value;
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    db.exec("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL, remember_token TEXT)");
    db.exec("INSERT INTO users VALUES ('1', 'ada@example.com', NULL)");
    SessionStore.install(&db);
    local store: SessionStore = SessionStore.new(&db, "laravel_session", 3600, false);
    local encrypter: Encrypter = Encrypter.fromKey("base64:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "aes-256-cbc");
    local cookies: EncryptCookies = EncryptCookies.new(&encrypter);
    COOKIES = &cookies;
    local users: Users = Users { db: &db };
    local provider: UserProvider<User, Credentials> = UserProvider<User, Credentials>.new(users.authenticate, users.retrieve, identify, releaseUser);
    provider.rememberUsing(users.retrieveByToken, tokenOf, users.updateRememberToken);
    local guard: SessionGuard<User, Credentials> = SessionGuard<User, Credentials>.new("web", "/login", provider);
    GUARD = &guard;
    printf("recaller=%s\n", guard.getRecallerName());

    local app: Application = Application.new();
    local routes: RouteGroup = app.group("");
    routes.appendMiddleware(cookies.handle);
    routes.appendMiddleware(store.handle);
    routes.get("/login", "login", login);
    routes.get("/me", "me", me);
    routes.get("/logout", "logout", logout);

    local events: Events = Events.new();
    events.listen<Attempting<Credentials>>(onAttempting);
    events.listen<Validated<User>>(onValidated);
    events.listen<Failed<Credentials>>(onFailed);
    events.listen<Login<User>>(onLogin);
    events.listen<Authenticated<User>>(onAuthenticated);
    events.listen<Logout<User>>(onLogout);
    guard.setDispatcher(&events);

    local jar: StringBuilder = StringBuilder.new(256);
    send(&app, "/login?wrong=1", &jar);
    send(&app, "/login?remember=1", &jar);
    send(&app, "/me", &jar);

    # A session-less return through the remember cookie logs in again.
    local remembered: String = String.new(strstr(jar.toString(), guard.getRecallerName()));
    local cut: int = 0;
    loop ((remembered.get(cut) != 0) && (remembered.get(cut) != ';')) {
        cut = cut + 1;
    }
    local recaller: String = remembered.substring(0, cut);
    remembered.destroy();
    local fresh: StringBuilder = StringBuilder.new(256);
    fresh.append(recaller.toString());
    send(&app, "/me", &fresh);
    send(&app, "/logout", &fresh);
    send(&app, "/logout", &fresh);
    fresh.destroy();
    recaller.destroy();
    jar.destroy();
    guard.destroy();
    events.destroy();
    app.destroy();
    cookies.destroy();
    encrypter.destroy();
    db.close();
    return 0;
}
`;

const expected = `recaller=remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d
  event Attempting guard=web email=nobody@example.com remember=0
  event Failed guard=web email=nobody@example.com
/login?wrong=1 -> 422 invalid
  event Attempting guard=web email=ada@example.com remember=1
  event Validated guard=web user=1
  event Login guard=web user=1 remember=1
  event Authenticated guard=web user=1
/login?remember=1 -> 200 logged in
  remember cookie: 63 chars, max-age=1, httponly=1
  plaintext id=1 sep=|| tail=|
  event Authenticated guard=web user=1
/me -> 200 user 1
  event Login guard=web user=1 remember=1
  event Authenticated guard=web user=1
/me -> 200 user 1 via remember
  event Authenticated guard=web user=1
  event Logout guard=web user=1
/logout -> 200 logged out
  remember cookie expired
  event Logout guard=web user=none
/logout -> 200 logged out
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel authentication events",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-auth-events-"));
    try {
      const exe = buildNative(probe, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
