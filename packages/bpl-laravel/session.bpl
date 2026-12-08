import [Request], [Response], [Cookies], [CookieJar], [CookieOptions] from "bpl-express";
import [MiddlewareNext] from "./index.bpl";
import [SQLite], [Statement] from "bpl-sqlite";
import [Entropy] from "std/entropy.bpl";
import [Sha256] from "std/sha256.bpl";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strlen, free from "std/c.bpl";

extern time(out: *long) ret long;

export [Session];
export [SessionStore];
export session;

struct SessionValue {
    key: String,
    value: String,

    frame destroy(this: *SessionValue) {
        this.key.destroy();
        this.value.destroy();
    }
}

struct Session {
    db: *SQLite,
    token_hash: string,
    current: Array<SessionValue>,

    frame clearCurrent(this: *Session) {
        loop (this.current.len() > 0) {
            local value: SessionValue = this.current.pop();
            value.destroy();
        }
    }

    frame destroy(this: *Session) {
        this.clearCurrent();
        this.current.destroy();
        free(this.token_hash);
        this.token_hash = nullptr;
    }

    frame currentIndex(this: *Session, key: string) ret int {
        loop (local i: int = 0; i < this.current.len(); i = i + 1) {
            if (strcmp(this.current.getRef(i).key.data, key) == 0) {
                return i;
            }
        }
        return -1;
    }

    frame dropCurrent(this: *Session, key: string) {
        local index: int = this.currentIndex(key);
        if (index >= 0) {
            local value: SessionValue = this.current.swapRemove(index);
            value.destroy();
        }
    }

    frame appendCurrent(this: *Session, key: string, text: string) {
        local value: SessionValue = SessionValue { key: String.new(nullptr), value: String.new(nullptr) };
        local owner: *SessionValue = &value;
        local added: bool = false;
        local transferred: *bool = &added;
        defer {
            if (!transferred[0]) {
                owner.destroy();
            }
        }
        value.key.assign(key);
        value.value.assign(text);
        this.current.push(value);
        added = true;
    }

    # The caller owns the returned copy, including for current-request data.
    frame get(this: *Session, key: string) ret Option<String> {
        if (key == nullptr) {
            return Option<String>.None;
        }
        local index: int = this.currentIndex(key);
        if (index >= 0) {
            return Option<String>.Some(String.new(this.current.getRef(index).value.data));
        }
        local row: Statement = this.db.prepare("SELECT value FROM laravel_session_values WHERE session_id=? AND key=? AND flashed=0");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.token_hash).bindText(2, key);
        if (row.step()) {
            return Option<String>.Some(String.new(row.text(0)));
        }
        return Option<String>.None;
    }

    frame write(this: *Session, key: string, value: string, flashed: bool) {
        if ((key == nullptr) || (value == nullptr)) {
            throw "Session keys and values must be strings";
        }
        local row: Statement = this.db.prepare("INSERT INTO laravel_session_values(session_id,key,value,flashed) VALUES(?,?,?,?) ON CONFLICT(session_id,key) DO UPDATE SET value=excluded.value,flashed=excluded.flashed");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.token_hash).bindText(2, key).bindText(3, value).bindInt(4, cast<long>(flashed));
        row.step();
    }

    frame put(this: *Session, key: string, value: string) {
        this.write(key, value, false);
        this.dropCurrent(key);
    }

    frame flash(this: *Session, key: string, value: string) {
        this.write(key, value, true);
        this.dropCurrent(key);
        this.appendCurrent(key, value);
    }

    frame now(this: *Session, key: string, value: string) {
        if ((key == nullptr) || (value == nullptr)) {
            throw "Session keys and values must be strings";
        }
        this.forget(key);
        this.appendCurrent(key, value);
    }

    frame keep(this: *Session, key: string) {
        if (key != nullptr) {
            local index: int = this.currentIndex(key);
            if (index >= 0) {
                this.write(key, this.current.getRef(index).value.data, true);
            }
        }
    }

    frame reflash(this: *Session) {
        loop (local i: int = 0; i < this.current.len(); i = i + 1) {
            local value: *SessionValue = this.current.getRef(i);
            this.write(value.key.data, value.value.data, true);
        }
    }

    frame forget(this: *Session, key: string) {
        if (key == nullptr) {
            return;
        }
        local row: Statement = this.db.prepare("DELETE FROM laravel_session_values WHERE session_id=? AND key=?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.token_hash).bindText(2, key);
        row.step();
        this.dropCurrent(key);
    }

    frame flush(this: *Session) {
        local row: Statement = this.db.prepare("DELETE FROM laravel_session_values WHERE session_id=?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.token_hash);
        row.step();
        this.clearCurrent();
    }
}

frame session(req: *Request) ret *Session {
    local current: *Session = cast<*Session>(req.session_context);
    if (current == nullptr) {
        throw "Session middleware is required";
    }
    return current;
}

frame validSessionToken(value: string) ret bool {
    if ((value == nullptr) || (strlen(value) != 64)) {
        return false;
    }
    loop (local i: int = 0; i < 64; i = i + 1) {
        local c: char = value[i];
        if (!((c >= '0') && (c <= '9')) && !((c >= 'a') && (c <= 'f'))) {
            return false;
        }
    }
    return true;
}

# Bind the storage key to the cookie namespace when several applications
# share a database.
frame sessionHash(cookie: string, token: string) ret string {
    local identity: StringBuilder = StringBuilder.new(96);
    local owner: *StringBuilder = &identity;
    defer owner.destroy();
    identity.append(cookie);
    identity.append("=");
    identity.append(token);
    local hash: string = Sha256.hex(identity.toString());
    if (hash == nullptr) {
        throw "Cannot digest session token";
    }
    return hash;
}

struct SessionStore {
    db: *SQLite,
    cookie: string,
    lifetime: int,
    options: CookieOptions,

    frame install(db: *SQLite) {
        db.exec("CREATE TABLE IF NOT EXISTS laravel_sessions(id TEXT PRIMARY KEY NOT NULL, expires_at INTEGER NOT NULL)");
        db.exec("CREATE INDEX IF NOT EXISTS laravel_sessions_expiration ON laravel_sessions(expires_at)");
        db.exec("CREATE TABLE IF NOT EXISTS laravel_session_values(session_id TEXT NOT NULL REFERENCES laravel_sessions(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, flashed INTEGER NOT NULL, PRIMARY KEY(session_id,key))");
    }

    frame new(db: *SQLite, cookie: string, lifetimeSeconds: int, secure: bool) ret SessionStore {
        if ((db == nullptr) || (lifetimeSeconds <= 0)) {
            throw "Session storage requires a database and positive lifetime";
        }
        local options: CookieOptions = CookieOptions.defaults();
        options.secure = secure;
        local checked: String = Cookies.serialize(cookie, "", &options);
        checked.destroy();
        return SessionStore { db: db, cookie: cookie, lifetime: lifetimeSeconds, options: options };
    }

    frame prune(this: *SessionStore) {
        local row: Statement = this.db.prepare("DELETE FROM laravel_sessions WHERE expires_at<=?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindInt(1, time(nullptr));
        row.step();
    }

    frame touch(this: *SessionStore, hash: string, now: long, expires: long) ret bool {
        local row: Statement = this.db.prepare("UPDATE laravel_sessions SET expires_at=? WHERE id=? AND expires_at>?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindInt(1, expires).bindText(2, hash).bindInt(3, now);
        row.step();
        return this.db.changes() == 1;
    }

    frame create(this: *SessionStore, hash: string, expires: long) {
        local row: Statement = this.db.prepare("INSERT INTO laravel_sessions(id,expires_at) VALUES(?,?)");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, hash).bindInt(2, expires);
        row.step();
    }

    frame consumeFlash(this: *SessionStore, current: *Session) {
        local row: Statement = this.db.prepare("DELETE FROM laravel_session_values WHERE session_id=? AND flashed=1 RETURNING key,value");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, current.token_hash);
        loop (row.step()) {
            current.appendCurrent(row.text(0), row.text(1));
        }
    }

    frame open(this: *SessionStore, current: *Session, cookie: string, res: *Response) {
        local now: long = time(nullptr);
        if (now < 0) {
            throw "Cannot read session clock";
        }
        local expires: long = now + cast<long>(this.lifetime);
        local db: *SQLite = this.db;
        db.begin();
        local committed: bool = false;
        local done: *bool = &committed;
        defer {
            if (!done[0]) {
                db.rollback();
            }
        }

        local found: bool = false;
        if (validSessionToken(cookie)) {
            current.token_hash = sessionHash(this.cookie, cookie);
            found = this.touch(current.token_hash, now, expires);
        }
        local token: string = nullptr;
        local tokenOwner: *string = &token;
        defer {
            free(tokenOwner[0]);
        }
        if (!found) {
            free(current.token_hash);
            current.token_hash = nullptr;
            token = Entropy.hexToken(32);
            current.token_hash = sessionHash(this.cookie, token);
            this.create(current.token_hash, expires);
        }
        this.consumeFlash(current);
        db.commit();
        committed = true;
        if (token != nullptr) {
            Cookies.set(res, this.cookie, token, &this.options);
        }
    }

    frame handle(this: *SessionStore, req: *Request, res: *Response, next: MiddlewareNext) {
        if (req.session_context != nullptr) {
            next();
            return;
        }
        local current: Session = Session { db: this.db, token_hash: nullptr, current: Array<SessionValue>.new(0) };
        local owner: *Session = &current;
        defer owner.destroy();
        local jar: CookieJar = Cookies.of(req);
        local jarOwner: *CookieJar = &jar;
        defer jarOwner.destroy();
        this.open(&current, jar.get(this.cookie).unwrapOr(nullptr), res);
        req.session_context = &current;
        defer {
            req.session_context = nullptr;
        }
        next();
    }
}
