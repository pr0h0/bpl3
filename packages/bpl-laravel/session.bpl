# Laravel's session store (Illuminate\Session\Store) on the database driver.
# Sessions live in Laravel's `sessions` table (id, user_id, ip_address,
# user_agent, payload, last_activity). As in Laravel's Go and Rust ports the
# payload is JSON: the attributes object, with flash bookkeeping under
# `_flash.new` and `_flash.old`. A request loads the payload when the
# session middleware opens it, works on it in memory and saves it just
# before the response headers are written.

import [Request], [Response], [HttpMethod], [HttpException], [Cookies], [CookieJar], [CookieOptions] from "bpl-express";
import [MiddlewareNext] from "./index.bpl";
import [SQLite], [Statement] from "bpl-sqlite";
import [Json], [JsonValue] from "bpl-json";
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
import printf, strcmp, strlen, free, malloc from "std/c.bpl";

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

# Laravel truncates the stored user agent to 500 characters.
global SESSION_USER_AGENT_LIMIT: long = 500;

# The `_flash.<which>` key list, created when missing or malformed.
frame sessionFlashList(attributes: *JsonValue, which: string) ret *JsonValue {
    local flash: *JsonValue = attributes.get("_flash");
    if ((flash == nullptr) || !flash.isObject()) {
        flash = JsonValue.newObject();
        attributes.set("_flash", flash);
    }
    local list: *JsonValue = flash.get(which);
    if ((list == nullptr) || !list.isArray()) {
        list = JsonValue.newArray();
        flash.set(which, list);
    }
    return list;
}

frame sessionListIndex(list: *JsonValue, key: string) ret int {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        local item: *JsonValue = list.at(i);
        if (item.isString() && (strcmp(item.text, key) == 0)) {
            return i;
        }
    }
    return -1;
}

frame sessionListAdd(list: *JsonValue, key: string) {
    if (sessionListIndex(list, key) < 0) {
        list.push(JsonValue.newString(key));
    }
}

frame sessionListRemove(list: *JsonValue, key: string) {
    local index: int = sessionListIndex(list, key);
    loop (index >= 0) {
        local item: *JsonValue = list.items.get(index);
        item.destroy();
        list.items.removeAt(index);
        index = sessionListIndex(list, key);
    }
}

# The user ID a session guard stored under `_auth.<guard>`, for the
# `user_id` column; -1 when nobody is signed in.
frame sessionUserId(attributes: *JsonValue) ret long {
    local auth: *JsonValue = attributes.get("_auth");
    if ((auth == nullptr) || !auth.isObject()) {
        return -1;
    }
    loop (local i: int = 0; i < auth.len(); i = i + 1) {
        local value: *JsonValue = auth.at(i);
        if (value.isInteger()) {
            return value.asLong(-1);
        }
        if (value.isString() && (value.text[0] != 0)) {
            local id: long = 0;
            local digits: bool = true;
            loop (local j: int = 0; value.text[j] != 0; j = j + 1) {
                local c: char = value.text[j];
                if ((c < '0') || (c > '9') || (j >= 18)) {
                    digits = false;
                    break;
                }
                id = (id * 10) + cast<long>(c - '0');
            }
            if (digits) {
                return id;
            }
        }
    }
    return -1;
}

frame sessionDecode(payload: string) ret *JsonValue {
    local parsed: *JsonValue = nullptr;
    try {
        parsed = Json.parse(payload);
    } catch {
        parsed = nullptr;
    }
    if ((parsed != nullptr) && !parsed.isObject()) {
        parsed.destroy();
        parsed = nullptr;
    }
    if (parsed == nullptr) {
        return JsonValue.newObject();
    }
    return parsed;
}

struct Session {
    db: *SQLite,
    # The stored ID: a digest of the cookie name and the cookie's token.
    id: string,
    # The attributes object; the session owns it.
    attributes: *JsonValue,
    store: *SessionStore,
    response: *Response,
    cookie_header: String,
    # Flash data aged and the current URL remembered (once per request).
    aged: bool,
    # Changed since the last save.
    dirty: bool,

    frame destroy(this: *Session) {
        if (this.attributes != nullptr) {
            this.attributes.destroy();
            this.attributes = nullptr;
        }
        this.cookie_header.destroy();
        free(this.id);
        this.id = nullptr;
    }

    # The attributes object, borrowed (Laravel's all()).
    frame all(this: *Session) ret *JsonValue {
        return this.attributes;
    }

    # The value at a dotted key; non-string values come back as JSON text.
    # The caller owns the returned copy.
    frame get(this: *Session, key: string) ret Option<String> {
        if (key == nullptr) {
            return Option<String>.None;
        }
        local value: *JsonValue = this.attributes.path(key);
        if ((value == nullptr) || value.isNull()) {
            return Option<String>.None;
        }
        if (value.isString()) {
            return Option<String>.Some(String.new(value.text));
        }
        return Option<String>.Some(value.stringify());
    }

    # Laravel's has(): the key exists and is not null.
    frame has(this: *Session, key: string) ret bool {
        if (key == nullptr) {
            return false;
        }
        local value: *JsonValue = this.attributes.path(key);
        return (value != nullptr) && !value.isNull();
    }

    # Laravel's exists(): the key exists, even with a null value.
    frame exists(this: *Session, key: string) ret bool {
        return (key != nullptr) && (this.attributes.path(key) != nullptr);
    }

    # Stores a JSON value at a dotted key, taking ownership of it.
    frame putValue(this: *Session, key: string, value: *JsonValue) {
        if ((key == nullptr) || (value == nullptr)) {
            if (value != nullptr) {
                value.destroy();
            }
            throw "Session keys and values must be strings";
        }
        this.attributes.setPath(key, value);
        this.dirty = true;
    }

    frame put(this: *Session, key: string, value: string) {
        if ((key == nullptr) || (value == nullptr)) {
            throw "Session keys and values must be strings";
        }
        this.putValue(key, JsonValue.newString(value));
    }

    # Available for this request and the next one.
    frame flash(this: *Session, key: string, value: string) {
        this.put(key, value);
        sessionListAdd(sessionFlashList(this.attributes, "new"), key);
        sessionListRemove(sessionFlashList(this.attributes, "old"), key);
    }

    # Available for this request only.
    frame now(this: *Session, key: string, value: string) {
        this.put(key, value);
        sessionListAdd(sessionFlashList(this.attributes, "old"), key);
    }

    # Keeps a flashed key for one more request.
    frame keep(this: *Session, key: string) {
        if (key == nullptr) {
            return;
        }
        sessionListAdd(sessionFlashList(this.attributes, "new"), key);
        sessionListRemove(sessionFlashList(this.attributes, "old"), key);
        this.dirty = true;
    }

    # Keeps every flashed key for one more request.
    frame reflash(this: *Session) {
        local old: *JsonValue = sessionFlashList(this.attributes, "old");
        local fresh: *JsonValue = sessionFlashList(this.attributes, "new");
        loop (local i: int = 0; i < old.len(); i = i + 1) {
            local item: *JsonValue = old.at(i);
            if (item.isString()) {
                sessionListAdd(fresh, item.text);
            }
        }
        this.attributes.get("_flash").set("old", JsonValue.newArray());
        this.dirty = true;
    }

    # Laravel's ageFlashData: forget the old flash keys and mark the new
    # ones old.
    frame ageFlashData(this: *Session) {
        local old: *JsonValue = sessionFlashList(this.attributes, "old");
        loop (local i: int = 0; i < old.len(); i = i + 1) {
            local item: *JsonValue = old.at(i);
            if (item.isString()) {
                this.attributes.removePath(item.text);
            }
        }
        local flash: *JsonValue = this.attributes.get("_flash");
        local fresh: *JsonValue = flash.take("new");
        if ((fresh == nullptr) || !fresh.isArray()) {
            if (fresh != nullptr) {
                fresh.destroy();
            }
            fresh = JsonValue.newArray();
        }
        flash.set("old", fresh);
        flash.set("new", JsonValue.newArray());
        this.dirty = true;
    }

    frame forget(this: *Session, key: string) {
        if (key == nullptr) {
            return;
        }
        this.attributes.removePath(key);
        this.dirty = true;
    }

    # Returns an owned value while removing it from the session.
    frame pull(this: *Session, key: string) ret Option<String> {
        local value: Option<String> = this.get(key);
        this.forget(key);
        return value;
    }

    frame flush(this: *Session) {
        this.attributes.destroy();
        this.attributes = JsonValue.newObject();
        this.dirty = true;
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

    # Laravel's invalidate(): flush the data and move to a new ID, deleting
    # the old session.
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
    current.regenerateToken();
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

    # Laravel's sessions migration (make:session-table).
    frame install(db: *SQLite) {
        db.exec("CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY NOT NULL, user_id INTEGER, ip_address TEXT, user_agent TEXT, payload TEXT NOT NULL, last_activity INTEGER NOT NULL)");
        db.exec("CREATE INDEX IF NOT EXISTS sessions_user_id_index ON sessions(user_id)");
        db.exec("CREATE INDEX IF NOT EXISTS sessions_last_activity_index ON sessions(last_activity)");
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

    frame clock(this: *SessionStore) ret long {
        local now: long = time(nullptr);
        if (now < 0) {
            throw "Cannot read session clock";
        }
        return now;
    }

    # DatabaseSessionHandler::gc: delete sessions idle for the lifetime.
    frame prune(this: *SessionStore) {
        local row: Statement = this.db.prepare("DELETE FROM sessions WHERE last_activity<=?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindInt(1, this.clock() - cast<long>(this.lifetime));
        row.step();
    }

    # The stored attributes of an unexpired session, or nullptr.
    frame read(this: *SessionStore, id: string) ret *JsonValue {
        local row: Statement = this.db.prepare("SELECT payload FROM sessions WHERE id=? AND last_activity>?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id).bindInt(2, this.clock() - cast<long>(this.lifetime));
        if (!row.step()) {
            return nullptr;
        }
        return sessionDecode(row.text(0));
    }

    # Writes a session row. `req` supplies the IP address and user agent
    # columns and may be nullptr (test seeding).
    frame write(this: *SessionStore, id: string, attributes: *JsonValue, req: *Request) {
        local payload: String = attributes.stringify();
        local payloadOwner: *String = &payload;
        defer payloadOwner.destroy();
        local row: Statement = this.db.prepare("INSERT INTO sessions(id,user_id,ip_address,user_agent,payload,last_activity) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id,ip_address=excluded.ip_address,user_agent=excluded.user_agent,payload=excluded.payload,last_activity=excluded.last_activity");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id);
        local user: long = sessionUserId(attributes);
        if (user >= 0) {
            row.bindInt(2, user);
        } else {
            row.bindNull(2);
        }
        local ip: String = String.new(nullptr);
        local ipOwner: *String = &ip;
        defer ipOwner.destroy();
        local agent: String = String.new(nullptr);
        local agentOwner: *String = &agent;
        defer agentOwner.destroy();
        if (req != nullptr) {
            try {
                ip = RequestInfo.ip(req);
            } catch {
                ip = String.new(nullptr);
            }
            local header: string = req.header("user-agent").unwrapOr(nullptr);
            if (header != nullptr) {
                agent.assign(header);
                if (agent.length > SESSION_USER_AGENT_LIMIT) {
                    agent.data[SESSION_USER_AGENT_LIMIT] = 0;
                    agent.length = SESSION_USER_AGENT_LIMIT;
                }
            }
        }
        if ((ip.data != nullptr) && (ip.length > 0)) {
            row.bindText(3, ip.data);
        } else {
            row.bindNull(3);
        }
        if (agent.data != nullptr) {
            row.bindText(4, agent.data);
        } else {
            row.bindNull(4);
        }
        row.bindText(5, payload.data).bindInt(6, this.clock());
        row.step();
    }

    # Laravel's StartSession::saveSession: remember the current URL and age
    # the flash data once per request, then write the payload.
    frame save(this: *SessionStore, current: *Session, req: *Request) {
        if (!current.aged) {
            rememberPrevious(req, current);
            current.ageFlashData();
            current.aged = true;
        }
        this.write(current.id, current.attributes, req);
        current.dirty = false;
    }

    # Saves the request's session just before the response headers go out.
    frame saveBeforeHeaders(this: *SessionStore, req: *Request, _res: *Response) {
        local current: *Session = cast<*Session>(req.session_context);
        if ((current != nullptr) && (current.store == this) && (!current.aged || current.dirty)) {
            this.save(current, req);
        }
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
        local attributes: *JsonValue = this.read(hash);
        if (attributes == nullptr) {
            attributes = JsonValue.newObject();
        }
        local owner: **JsonValue = &attributes;
        defer owner[0].destroy();
        attributes.setPath(key, JsonValue.newString(value));
        this.write(hash, attributes, nullptr);
    }

    # The stored value of `key`, flashed or not, in the session that cookie
    # `token` names, without consuming flash data. The caller owns it.
    frame peek(this: *SessionStore, token: string, key: string) ret Option<String> {
        if (!validSessionToken(token) || (key == nullptr)) {
            return Option<String>.None;
        }
        local hash: string = sessionHash(this.cookie, token);
        defer free(hash);
        local attributes: *JsonValue = this.read(hash);
        if (attributes == nullptr) {
            return Option<String>.None;
        }
        local owner: **JsonValue = &attributes;
        defer owner[0].destroy();
        local value: *JsonValue = attributes.path(key);
        if ((value == nullptr) || value.isNull()) {
            return Option<String>.None;
        }
        if (value.isString()) {
            return Option<String>.Some(String.new(value.text));
        }
        return Option<String>.Some(value.stringify());
    }

    frame retire(this: *SessionStore, id: string) {
        local row: Statement = this.db.prepare("DELETE FROM sessions WHERE id=?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id);
        row.step();
    }

    frame rotate(this: *SessionStore, current: *Session, preserve: bool) {
        this.rotateWith(current, preserve, true, true);
    }

    # Moves `current` to a new ID. `preserve` keeps its values (with a new
    # CSRF token when `newToken`); `destroy` deletes the old session, which
    # otherwise stays valid under its old cookie with its saved data.
    frame rotateWith(this: *SessionStore, current: *Session, preserve: bool, newToken: bool, destroy: bool) {
        if (current.response.headers_sent || current.response.headers_finalized) {
            throw "Session rotation requires unsent response headers";
        }
        local token: string = Entropy.hexToken(32);
        defer free(token);
        local header: String = Cookies.serialize(this.cookie, token, &this.options);
        local headerOwner: *String = &header;
        defer headerOwner.destroy();
        local hash: string = sessionHash(this.cookie, token);
        local hashOwner: *string = &hash;
        defer free(hashOwner[0]);
        if (destroy) {
            this.retire(current.id);
        }
        free(current.id);
        current.id = hash;
        hash = nullptr;
        if (!preserve) {
            current.flush();
        } else if (newToken) {
            current.regenerateToken();
        }
        current.dirty = true;
        current.issueCookie(&header);
    }

    frame open(this: *SessionStore, current: *Session, cookie: string, req: *Request, res: *Response) {
        current.store = this;
        current.response = res;
        if (validSessionToken(cookie)) {
            current.id = sessionHash(this.cookie, cookie);
            current.attributes = this.read(current.id);
            if (current.attributes != nullptr) {
                res.beforeHeaders(req, this.saveBeforeHeaders);
                return;
            }
            free(current.id);
            current.id = nullptr;
        }
        local token: string = Entropy.hexToken(32);
        defer free(token);
        local header: String = Cookies.serialize(this.cookie, token, &this.options);
        local headerOwner: *String = &header;
        defer headerOwner.destroy();
        current.id = sessionHash(this.cookie, token);
        current.attributes = JsonValue.newObject();
        current.dirty = true;
        current.issueCookie(&header);
        res.beforeHeaders(req, this.saveBeforeHeaders);
    }

    # Saves a session whose request ended without writing headers or after
    # changing it later; failures are reported, not thrown.
    frame saveAfter(this: *SessionStore, current: *Session, req: *Request) {
        if (current.aged && !current.dirty) {
            return;
        }
        try {
            this.save(current, req);
        } catch {
            printf("Session could not be saved\n");
        }
    }

    frame handle(this: *SessionStore, req: *Request, res: *Response, next: MiddlewareNext) {
        if (req.session_context != nullptr) {
            next();
            return;
        }
        local current: Session = Session { db: this.db, id: nullptr, attributes: nullptr, store: nullptr, response: nullptr, cookie_header: String.new(nullptr), aged: false, dirty: false };
        local owner: *Session = &current;
        defer owner.destroy();
        local jar: CookieJar = Cookies.of(req);
        local jarOwner: *CookieJar = &jar;
        defer jarOwner.destroy();
        this.open(&current, jar.get(this.cookie).unwrapOr(nullptr), req, res);
        req.session_context = &current;
        defer {
            this.saveAfter(owner, req);
            req.session_context = nullptr;
        }
        next();
    }
}
