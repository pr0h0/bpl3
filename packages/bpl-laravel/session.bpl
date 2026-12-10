import [Request], [Response], [HttpMethod], [HttpException], [Cookies], [CookieJar], [CookieOptions] from "bpl-express";
import [MiddlewareNext] from "./index.bpl";
import [SQLite], [Statement] from "bpl-sqlite";
import [Form], hasMediaType from "bpl-web-middleware";
import localRedirectPath, prefersJson from "./src/responses.bpl";
import [Entropy] from "std/entropy.bpl";
import [Hmac] from "std/hmac.bpl";
import [Sha256] from "std/sha256.bpl";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import [Url], [ParsedUrl] from "std/url.bpl";
import [Encrypter] from "./encryption.bpl";
import [TestSessions], [TestRequests] from "./src/test_sessions.bpl";
import [RequestInfo] from "./request.bpl";
import configTextOr from "./src/config_store.bpl";
import strcmp, strlen, free, malloc from "std/c.bpl";

extern time(out: *long) ret long;

export [Session];
export [SessionStore];
export session;
export csrfToken;
export verifyCsrf;
export [PreventRequestForgery];
export [VerifyCsrfToken];
export [ValidationRedirect];
export oldInput;
export previousUrl;
export redirectBack;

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
    store: *SessionStore,
    response: *Response,
    cookie_header: String,

    frame clearCurrent(this: *Session) {
        loop (this.current.len() > 0) {
            local value: SessionValue = this.current.pop();
            value.destroy();
        }
    }

    frame destroy(this: *Session) {
        this.clearCurrent();
        this.current.destroy();
        this.cookie_header.destroy();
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

    # Returns an owned value while removing it from the session.
    frame pull(this: *Session, key: string) ret Option<String> {
        if (key == nullptr) {
            return Option<String>.None;
        }
        local index: int = this.currentIndex(key);
        local row: Statement = this.db.prepare("DELETE FROM laravel_session_values WHERE session_id=? AND key=? AND (flashed=0 OR ?) RETURNING value");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.token_hash).bindText(2, key).bindInt(3, cast<long>(index >= 0));
        local removed: bool = row.step();
        if (index >= 0) {
            local entry: SessionValue = this.current.swapRemove(index);
            entry.key.destroy();
            return Option<String>.Some(entry.value);
        }
        if (removed) {
            return Option<String>.Some(String.new(row.text(0)));
        }
        return Option<String>.None;
    }

    frame flush(this: *Session) {
        local row: Statement = this.db.prepare("DELETE FROM laravel_session_values WHERE session_id=?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.token_hash);
        row.step();
        this.clearCurrent();
    }

    # Laravel's regenerate(true): the values move to a new session ID with a
    # new CSRF token, and the old session is deleted.
    frame regenerate(this: *Session) {
        this.store.rotate(this, true);
    }

    # Store::migrate($destroy): a new session ID with the same data and
    # CSRF token. The old session is deleted when `destroy` is true and
    # otherwise stays valid, as in Laravel. Laravel's regenerate() without
    # arguments is migrate(false) followed by regenerateToken().
    frame migrate(this: *Session, destroy: bool) {
        this.store.rotateWith(this, true, false, destroy);
    }

    # Retire the identity and clear persistent and current-request values.
    frame invalidate(this: *Session) {
        this.store.rotate(this, false);
    }

    frame regenerateToken(this: *Session) {
        local token: string = Entropy.hexToken(32);
        defer free(token);
        this.put("_token", token);
    }

    # Takes ownership of the serialized header after queuing succeeds.
    frame issueCookie(this: *Session, header: *String) {
        Cookies.queue(this.response, header.data, this.cookie_header.data);
        this.cookie_header.destroy();
        this.cookie_header = *header;
        header.data = nullptr;
        header.length = 0;
    }
}

frame session(req: *Request) ret *Session {
    local current: *Session = cast<*Session>(req.session_context);
    if (current == nullptr) {
        throw "Session middleware is required";
    }
    return current;
}

# Returns an owned copy of the current session's form token.
frame csrfToken(req: *Request) ret String {
    local current: *Session = session(req);
    local existing: Option<String> = current.get("_token");
    if (existing.isSome()) {
        return existing.unwrap();
    }
    local token: string = Entropy.hexToken(32);
    defer free(token);
    local row: Statement = current.db.prepare("INSERT INTO laravel_session_values(session_id,key,value,flashed) VALUES(?,'_token',?,0) ON CONFLICT(session_id,key) DO NOTHING");
    local owner: *Statement = &row;
    defer owner.close();
    row.bindText(1, current.token_hash).bindText(2, token);
    row.step();
    return current.get("_token").unwrap();
}

# Laravel's getTokenFromRequest: the `_token` field, else X-CSRF-TOKEN, else
# (with an encrypter) the decrypted X-XSRF-TOKEN header that JavaScript
# copies from the XSRF-TOKEN cookie, minus its 41-character cookie prefix.
frame matchesCsrf(req: *Request, token: string, encrypter: *Encrypter) ret bool {
    local proposed: string = token;
    if ((proposed == nullptr) || (proposed[0] == 0)) {
        proposed = req.header("x-csrf-token").unwrapOr(nullptr);
    }
    local decrypted: String = String.new(nullptr);
    local decryptedOwner: *String = &decrypted;
    defer decryptedOwner.destroy();
    if (((proposed == nullptr) || (proposed[0] == 0)) && (encrypter != nullptr)) {
        local header: string = req.header("x-xsrf-token").unwrapOr(nullptr);
        if (header != nullptr) {
            try {
                decrypted.destroy();
                decrypted = encrypter.decryptString(header);
            } catch {
                decrypted = String.new(nullptr);
            }
            if ((decrypted.data != nullptr) && (decrypted.length > 41)) {
                proposed = cast<string>(cast<*u8>(decrypted.data) + 41);
            }
        }
    }
    if ((proposed == nullptr) || (strlen(proposed) != 64)) {
        return false;
    }
    local current: *Session = session(req);
    local stored: Option<String> = current.get("_token");
    if (!stored.isSome()) {
        return false;
    }
    local expected: String = stored.unwrap();
    local owner: *String = &expected;
    defer owner.destroy();
    return (expected.length == 64) && Hmac.equal(cast<*u8>(expected.data), cast<*u8>(proposed), 64);
}

frame requestMatchesCsrf(req: *Request, encrypter: *Encrypter) ret bool {
    if (hasMediaType(req, "application/x-www-form-urlencoded")) {
        local parsed: Option<Form> = Form.tryParse(req.body, req.body_length);
        if (parsed.isSome()) {
            local form: Form = parsed.unwrap();
            local owner: *Form = &form;
            defer owner.destroy();
            return matchesCsrf(req, form.get("_token").unwrapOr(nullptr), encrypter);
        }
    }
    return matchesCsrf(req, nullptr, encrypter);
}

frame readingRequest(req: *Request) ret bool {
    return (req.method == HttpMethod.GET) || (req.method == HttpMethod.HEAD) || (req.method == HttpMethod.OPTIONS);
}

# PreventRequestForgery's static state: allowSameSite(), useOriginOnly()
# and the globally excluded URIs from except().
global FORGERY_ALLOW_SAME_SITE: bool = false;
global FORGERY_ORIGIN_ONLY: bool = false;
global FORGERY_NEVER_VERIFY: *Array<String> = nullptr;

# runningUnitTests(): a TestClient request while APP_ENV is "testing".
frame forgeryRunningUnitTests() ret bool {
    return TestRequests.active() && (strcmp(configTextOr("app.env", "APP_ENV", "production"), "testing") == 0);
}

# ExcludesPaths::inExceptArray: each URI, trimmed of slashes (except "/"),
# matches the full URL or the path, with * wildcards.
frame forgeryExcluded(req: *Request) ret bool {
    if (FORGERY_NEVER_VERIFY == nullptr) {
        return false;
    }
    loop (local i: int = 0; i < FORGERY_NEVER_VERIFY.len(); i = i + 1) {
        local pattern: string = FORGERY_NEVER_VERIFY.getRef(i).toString();
        local trimmed: StringBuilder = StringBuilder.new(32);
        local start: long = 0;
        local end: long = strlen(pattern);
        if (strcmp(pattern, "/") != 0) {
            loop ((start < end) && (pattern[start] == '/')) {
                start = start + 1;
            }
            loop ((end > start) && (pattern[end - 1] == '/')) {
                end = end - 1;
            }
        }
        loop (local j: long = start; j < end; j = j + 1) {
            trimmed.appendChar(pattern[j]);
        }
        local matched: bool = (trimmed.len() > 0) && (RequestInfo.fullUrlIs(req, trimmed.toString()) || RequestInfo.pathIs(req, trimmed.toString()));
        trimmed.destroy();
        if (matched) {
            return true;
        }
    }
    return false;
}

# hasValidOrigin(): a Sec-Fetch-Site of same-origin (or same-site, when
# allowed) passes without a token. With origin-only verification any other
# request throws "Origin mismatch.", which renders as HTTP 403.
frame forgeryValidOrigin(req: *Request) ret bool {
    local site: string = req.header("sec-fetch-site").unwrapOr(nullptr);
    if ((site != nullptr) && (strcmp(site, "same-origin") == 0)) {
        return true;
    }
    if ((site != nullptr) && (strcmp(site, "same-site") == 0) && FORGERY_ALLOW_SAME_SITE) {
        return true;
    }
    if (FORGERY_ORIGIN_ONLY) {
        HttpException.raise(403, "Origin mismatch.");
    }
    return false;
}

# Whether the request passes PreventRequestForgery: a reading verb, a
# TestClient request under APP_ENV=testing, an excluded URI, a same-origin
# Sec-Fetch-Site, or a matching token.
frame forgeryAllowed(req: *Request, encrypter: *Encrypter) ret bool {
    return readingRequest(req) || forgeryRunningUnitTests() || forgeryExcluded(req) || forgeryValidOrigin(req) || requestMatchesCsrf(req, encrypter);
}

# CSRF protection without the XSRF-TOKEN cookie: `_token` or X-CSRF-TOKEN,
# with PreventRequestForgery's origin check and exclusions. A mismatch
# throws Laravel's TokenMismatchException, rendered as HTTP 419 "CSRF token
# mismatch.".
frame verifyCsrf(req: *Request, _res: *Response, next: MiddlewareNext) {
    if (forgeryAllowed(req, nullptr)) {
        next();
        return;
    }
    HttpException.raise(419, "CSRF token mismatch.");
}

# Laravel's PreventRequestForgery (VerifyCsrfToken before Laravel 13).
# Writes pass with a same-origin Sec-Fetch-Site header (or same-site after
# allowSameSite()), an excluded URI, or the session token from `_token`,
# X-CSRF-TOKEN or the encrypted X-XSRF-TOKEN header; otherwise they throw
# "CSRF token mismatch." (HTTP 419). Every response carries the token in an
# XSRF-TOKEN cookie that scripts can read (not HttpOnly) for the session
# lifetime, for EncryptCookies to encrypt. Register it after the session
# middleware; it borrows the encrypter and must outlive the application.
struct PreventRequestForgery {
    encrypter: *Encrypter,
    addHttpCookie: bool,
    options: CookieOptions,

    # `store` supplies the cookie lifetime, path and Secure flag.
    frame new(encrypter: *Encrypter, store: *SessionStore) ret PreventRequestForgery {
        if ((encrypter == nullptr) || (store == nullptr)) {
            throw "PreventRequestForgery requires an encrypter and a session store";
        }
        local options: CookieOptions = store.options;
        options.http_only = false;
        options.max_age = cast<long>(store.lifetime);
        return PreventRequestForgery { encrypter: encrypter, addHttpCookie: true, options: options };
    }

    # Stops adding the XSRF-TOKEN cookie ($addHttpCookie = false).
    frame withoutCookie(this: *PreventRequestForgery) ret *PreventRequestForgery {
        this.addHttpCookie = false;
        return this;
    }

    # PreventRequestForgery::except(): excludes a URI pattern (such as
    # "stripe/*" or a full URL) from verification for every instance.
    frame except(uri: string) {
        if (FORGERY_NEVER_VERIFY == nullptr) {
            FORGERY_NEVER_VERIFY = cast<*Array<String>>(malloc(sizeof(Array<String>)));
            if (FORGERY_NEVER_VERIFY == nullptr) {
                throw "Out of memory";
            }
            *FORGERY_NEVER_VERIFY = Array<String>.new(4);
        }
        loop (local i: int = 0; i < FORGERY_NEVER_VERIFY.len(); i = i + 1) {
            if (strcmp(FORGERY_NEVER_VERIFY.getRef(i).toString(), uri) == 0) {
                return;
            }
        }
        FORGERY_NEVER_VERIFY.push(String.new(uri));
    }

    # PreventRequestForgery::allowSameSite(): also accept same-site requests.
    frame allowSameSite(allow: bool) {
        FORGERY_ALLOW_SAME_SITE = allow;
    }

    # PreventRequestForgery::useOriginOnly(): rely on Sec-Fetch-Site alone;
    # other writes throw "Origin mismatch." (HTTP 403) and no XSRF-TOKEN
    # cookie is added.
    frame useOriginOnly(originOnly: bool) {
        FORGERY_ORIGIN_ONLY = originOnly;
    }

    # PreventRequestForgery::flushState(): clears the exclusions and both
    # origin options.
    frame flushState() {
        if (FORGERY_NEVER_VERIFY != nullptr) {
            loop (local i: int = 0; i < FORGERY_NEVER_VERIFY.len(); i = i + 1) {
                FORGERY_NEVER_VERIFY.getRef(i).destroy();
            }
            FORGERY_NEVER_VERIFY.destroy();
            free(cast<string>(FORGERY_NEVER_VERIFY));
            FORGERY_NEVER_VERIFY = nullptr;
        }
        FORGERY_ALLOW_SAME_SITE = false;
        FORGERY_ORIGIN_ONLY = false;
    }

    # shouldAddXsrfTokenCookie(): never with origin-only verification.
    frame shouldAddXsrfTokenCookie(this: *PreventRequestForgery) ret bool {
        return !FORGERY_ORIGIN_ONLY && this.addHttpCookie;
    }

    frame handle(this: *PreventRequestForgery, req: *Request, res: *Response, next: MiddlewareNext) {
        if (forgeryAllowed(req, this.encrypter)) {
            if (this.shouldAddXsrfTokenCookie()) {
                res.beforeHeaders(req, this.addCookie);
            }
            next();
            return;
        }
        HttpException.raise(419, "CSRF token mismatch.");
    }

    # Runs as the headers are written, so a token regenerated by the handler
    # is the one sent. Skipped once the session has closed.
    frame addCookie(this: *PreventRequestForgery, req: *Request, res: *Response) {
        if (req.session_context == nullptr) {
            return;
        }
        local token: String = csrfToken(req);
        local owner: *String = &token;
        defer owner.destroy();
        Cookies.set(res, "XSRF-TOKEN", token.toString(), &this.options);
    }
}

# The deprecated pre-Laravel 13 name.
type VerifyCsrfToken = PreventRequestForgery;

frame oldInputKey(key: *StringBuilder, field: string) {
    key.append("_old_input.");
    key.append(field);
}

# Returns an owned copy of a selected input field from the previous request.
frame oldInput(req: *Request, field: string) ret Option<String> {
    local key: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &key;
    defer owner.destroy();
    oldInputKey(&key, field);
    return session(req).get(key.toString());
}

frame localReferer(req: *Request, res: *Response) ret Option<String> {
    local referer: string = req.header("referer").unwrapOr(nullptr);
    if (localRedirectPath(referer)) {
        return Option<String>.Some(String.new(referer));
    }
    local parsed: Option<ParsedUrl> = Url.parse(referer);
    if (!parsed.isSome()) {
        return Option<String>.None;
    }
    local url: ParsedUrl = parsed.unwrap();
    local owner: *ParsedUrl = &url;
    defer owner.destroy();
    local scheme: string = "http";
    if (res.tls != nullptr) {
        scheme = "https";
    }
    if (!url.hasAuthority || (url.host.length == 0) || (url.userinfo.length != 0) || (strcmp(url.scheme.data, scheme) != 0)) {
        return Option<String>.None;
    }
    local host: string = req.header("host").unwrapOr(nullptr);
    if (host == nullptr) {
        return Option<String>.None;
    }
    local base: StringBuilder = StringBuilder.new(64);
    local baseOwner: *StringBuilder = &base;
    defer baseOwner.destroy();
    base.append(scheme);
    base.append("://");
    base.append(host);
    local authority: Option<ParsedUrl> = Url.parse(base.toString());
    if (!authority.isSome()) {
        return Option<String>.None;
    }
    local origin: ParsedUrl = authority.unwrap();
    local originOwner: *ParsedUrl = &origin;
    defer originOwner.destroy();
    if ((origin.userinfo.length != 0) || (origin.path.length != 0) || (origin.query.length != 0) || (origin.fragment.length != 0) || (strcmp(origin.host.data, url.host.data) != 0) || (origin.effectivePort() != url.effectivePort())) {
        return Option<String>.None;
    }
    local path: string = url.path.data;
    if (url.path.length == 0) {
        path = "/";
    }
    local target: StringBuilder = StringBuilder.new(64);
    local targetOwner: *StringBuilder = &target;
    defer targetOwner.destroy();
    target.append(path);
    if (url.query.length > 0) {
        target.append("?");
        target.append(url.query.data);
    }
    if (!localRedirectPath(target.toString())) {
        return Option<String>.None;
    }
    return Option<String>.Some(String.new(target.toString()));
}

# Returns an owned path suitable for a Location header.
frame previousUrl(req: *Request, res: *Response, fallback: string) ret String {
    if (!localRedirectPath(fallback)) {
        throw "Previous URL fallback requires a local path";
    }
    local referer: Option<String> = localReferer(req, res);
    if (referer.isSome()) {
        return referer.unwrap();
    }
    if (req.session_context != nullptr) {
        local stored: Option<String> = session(req).get("_previous.url");
        if (stored.isSome()) {
            local value: String = stored.unwrap();
            if (localRedirectPath(value.data)) {
                return value;
            }
            value.destroy();
        }
    }
    return String.new(fallback);
}

frame redirectBack(req: *Request, res: *Response, fallback: string) {
    local target: String = previousUrl(req, res, fallback);
    local owner: *String = &target;
    defer owner.destroy();
    res.redirect(target.data);
}

struct ValidationRedirect {
    location: string,
    fields: *Array<string>,
    use_previous: bool,

    # The location and field list are borrowed by the adapter.
    frame new(location: string, fields: *Array<string>) ret ValidationRedirect {
        if (!localRedirectPath(location)) {
            throw "Validation redirect requires a local path";
        }
        return ValidationRedirect { location: location, fields: fields, use_previous: false };
    }

    frame back(fallback: string, fields: *Array<string>) ret ValidationRedirect {
        local adapter: ValidationRedirect = ValidationRedirect.new(fallback, fields);
        adapter.use_previous = true;
        return adapter;
    }

    frame handle(this: *ValidationRedirect, form: *Form, errors: string, req: *Request, res: *Response) {
        if (prefersJson(req)) {
            res.status(422).json(errors);
            return;
        }
        local current: *Session = session(req);
        current.flash("errors", errors);
        loop (local i: int = 0; (this.fields != nullptr) && (i < this.fields.len()); i = i + 1) {
            local field: string = this.fields.get(i);
            local value: Option<string> = form.get(field);
            if (value.isSome()) {
                local key: StringBuilder = StringBuilder.new(32);
                local owner: *StringBuilder = &key;
                defer owner.destroy();
                oldInputKey(&key, field);
                current.flash(key.toString(), value.unwrap());
            }
        }
        if (this.use_previous) {
            redirectBack(req, res, this.location);
        } else {
            res.redirect(this.location);
        }
    }
}

frame rememberPrevious(req: *Request, current: *Session) {
    if ((req.method != HttpMethod.GET) || (strcmp(req.header("x-requested-with").unwrapOr(""), "XMLHttpRequest") == 0) || (strcmp(req.header("purpose").unwrapOr(""), "prefetch") == 0) || (strcmp(req.header("sec-purpose").unwrapOr(""), "prefetch") == 0) || (strcmp(req.header("x-moz").unwrapOr(""), "prefetch") == 0) || (strcmp(req.header("precognition").unwrapOr(""), "true") == 0)) {
        return;
    }
    local target: string = req.requestTarget();
    if (localRedirectPath(target)) {
        current.put("_previous.url", target);
    }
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

    frame createReplacement(this: *SessionStore, oldHash: string, newHash: string, now: long) {
        local row: Statement = this.db.prepare("INSERT INTO laravel_sessions(id,expires_at) SELECT ?,? FROM laravel_sessions WHERE id=? AND expires_at>?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, newHash).bindInt(2, now + cast<long>(this.lifetime)).bindText(3, oldHash).bindInt(4, now);
        row.step();
        if (this.db.changes() != 1) {
            throw "Session is no longer active";
        }
    }

    frame copyValues(this: *SessionStore, oldHash: string, newHash: string, token: string) {
        local copied: Statement = this.db.prepare("INSERT INTO laravel_session_values(session_id,key,value,flashed) SELECT ?,key,value,flashed FROM laravel_session_values WHERE session_id=? AND key<>'_token' UNION ALL SELECT ?,'_token',?,0");
        local owner: *Statement = &copied;
        defer owner.close();
        copied.bindText(1, newHash).bindText(2, oldHash).bindText(3, newHash).bindText(4, token);
        copied.step();
    }

    # The operations bpl-laravel/testing's TestClient.withSessionStore
    # needs, bound to this store (which must outlive the client).
    frame forTesting(this: *SessionStore) ret TestSessions {
        return TestSessions { cookie: this.cookie, seed: this.seed, peek: this.peek };
    }

    # Stores `key` in the session that cookie `token` names, creating the
    # session when it does not exist (test helpers' withSession).
    frame seed(this: *SessionStore, token: string, key: string, value: string) {
        if (!validSessionToken(token) || (key == nullptr) || (value == nullptr)) {
            throw "Session seeding requires a session token, key and value";
        }
        local hash: string = sessionHash(this.cookie, token);
        defer free(hash);
        local parent: Statement = this.db.prepare("INSERT INTO laravel_sessions(id,expires_at) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET expires_at=excluded.expires_at");
        local parentOwner: *Statement = &parent;
        defer parentOwner.close();
        parent.bindText(1, hash).bindInt(2, time(nullptr) + cast<long>(this.lifetime));
        parent.step();
        local row: Statement = this.db.prepare("INSERT INTO laravel_session_values(session_id,key,value,flashed) VALUES(?,?,?,0) ON CONFLICT(session_id,key) DO UPDATE SET value=excluded.value,flashed=0");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, hash).bindText(2, key).bindText(3, value);
        row.step();
    }

    # The stored value of `key`, flashed or not, in the session that cookie
    # `token` names, without consuming flash data. The caller owns it.
    frame peek(this: *SessionStore, token: string, key: string) ret Option<String> {
        if (!validSessionToken(token) || (key == nullptr)) {
            return Option<String>.None;
        }
        local hash: string = sessionHash(this.cookie, token);
        defer free(hash);
        local row: Statement = this.db.prepare("SELECT v.value FROM laravel_session_values v JOIN laravel_sessions s ON s.id=v.session_id WHERE v.session_id=? AND v.key=? AND s.expires_at>?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, hash).bindText(2, key).bindInt(3, time(nullptr));
        if (row.step()) {
            return Option<String>.Some(String.new(row.text(0)));
        }
        return Option<String>.None;
    }

    frame retire(this: *SessionStore, hash: string) {
        local row: Statement = this.db.prepare("DELETE FROM laravel_sessions WHERE id=?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, hash);
        row.step();
    }

    frame rotate(this: *SessionStore, current: *Session, preserve: bool) {
        this.rotateWith(current, preserve, true, true);
    }

    # Moves `current` to a new identity. `preserve` copies its values
    # (with a new CSRF token when `newToken`); `destroy` deletes the old
    # session, which otherwise stays valid under its old cookie.
    frame rotateWith(this: *SessionStore, current: *Session, preserve: bool, newToken: bool, destroy: bool) {
        if (current.response.headers_sent) {
            throw "Session rotation requires unsent response headers";
        }
        local now: long = time(nullptr);
        if (now < 0) {
            throw "Cannot read session clock";
        }
        local token: string = Entropy.hexToken(32);
        defer free(token);
        local header: String = Cookies.serialize(this.cookie, token, &this.options);
        local headerOwner: *String = &header;
        defer headerOwner.destroy();
        local hash: string = sessionHash(this.cookie, token);
        local hashOwner: *string = &hash;
        defer free(hashOwner[0]);
        local db: *SQLite = this.db;
        db.begin();
        local committed: bool = false;
        local done: *bool = &committed;
        defer {
            if (!done[0]) {
                db.rollback();
            }
        }
        this.createReplacement(current.token_hash, hash, now);
        if (preserve && newToken) {
            local csrf: string = Entropy.hexToken(32);
            defer free(csrf);
            this.copyValues(current.token_hash, hash, csrf);
        } else if (preserve) {
            local copied: Statement = this.db.prepare("INSERT INTO laravel_session_values(session_id,key,value,flashed) SELECT ?,key,value,flashed FROM laravel_session_values WHERE session_id=?");
            local copiedOwner: *Statement = &copied;
            defer copiedOwner.close();
            copied.bindText(1, hash).bindText(2, current.token_hash);
            copied.step();
        }
        if (destroy) {
            this.retire(current.token_hash);
        }
        db.commit();
        committed = true;
        free(current.token_hash);
        current.token_hash = hash;
        hash = nullptr;
        if (preserve) {
            if (newToken) {
                current.dropCurrent("_token");
            }
        } else {
            current.clearCurrent();
        }
        current.issueCookie(&header);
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
        local header: String = String.new(nullptr);
        local headerOwner: *String = &header;
        defer headerOwner.destroy();
        if (!found) {
            free(current.token_hash);
            current.token_hash = nullptr;
            local token: string = Entropy.hexToken(32);
            defer free(token);
            header = Cookies.serialize(this.cookie, token, &this.options);
            current.token_hash = sessionHash(this.cookie, token);
            this.create(current.token_hash, expires);
        }
        this.consumeFlash(current);
        db.commit();
        committed = true;
        current.store = this;
        current.response = res;
        if (header.data != nullptr) {
            current.issueCookie(&header);
        }
    }

    frame handle(this: *SessionStore, req: *Request, res: *Response, next: MiddlewareNext) {
        if (req.session_context != nullptr) {
            next();
            return;
        }
        local current: Session = Session { db: this.db, token_hash: nullptr, current: Array<SessionValue>.new(0), store: nullptr, response: nullptr, cookie_header: String.new(nullptr) };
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
        rememberPrevious(req, &current);
    }
}
