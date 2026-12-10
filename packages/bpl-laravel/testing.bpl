# Laravel's HTTP testing layer: TestClient sends requests through the
# application in process (MakesHttpRequests), and TestResponse offers
# Illuminate\Testing\TestResponse's assertions. A failed assertion throws
# Laravel's (or PHPUnit's) message; the response owns that string until its
# next failure or destroy(), so callers never free it.

import [Application] from "./src/application.bpl";
import [Request], [Response], [HttpMethod], [RouteHandler], [HttpException] from "bpl-express";
import [HttpResponse] from "bpl-http-client";
import [Json], [JsonValue] from "bpl-json";
import [ClientResponse], [HttpData] from "./http.bpl";
import [Encrypter] from "./encryption.bpl";
import [TestSessions], [TestRequests] from "./src/test_sessions.bpl";
import [ViewRecorder], [RenderedView] from "./src/view_recorder.bpl";
import [Entropy] from "std/entropy.bpl";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, strcmp, strlen, strncmp from "std/c.bpl";

extern strncasecmp(left: string, right: string, length: ulong) ret int;
extern strcasecmp(left: string, right: string) ret int;
extern strstr(haystack: string, needle: string) ret string;

export [TestClient];
export [TestResponse];
export [ViewRecorder];
export [AssertableJson];

global TEST_ROOT: string = "http://localhost";

struct TestPair {
    name: String,
    value: String,
}

frame destroyTestPairs(list: *Array<TestPair>) {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        list.getRef(i).name.destroy();
        list.getRef(i).value.destroy();
    }
    list.destroy();
}

frame setTestPair(list: *Array<TestPair>, name: string, value: string) {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        if (strcasecmp(list.getRef(i).name.data, name) == 0) {
            list.getRef(i).value.destroy();
            list.getRef(i).value = String.new(value);
            return;
        }
    }
    list.push(TestPair { name: String.new(name), value: String.new(value) });
}

frame removeTestPair(list: *Array<TestPair>, name: string) {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        if (strcasecmp(list.getRef(i).name.data, name) == 0) {
            list.getRef(i).name.destroy();
            list.getRef(i).value.destroy();
            list.removeAt(i);
            return;
        }
    }
}

# A Location header as a path on the test application ("" when it points
# elsewhere).
frame localTarget(location: string, out: *StringBuilder) {
    local root: int = cast<int>(strlen(TEST_ROOT));
    out.clear();
    if (strncmp(location, TEST_ROOT, cast<ulong>(root)) == 0) {
        out.append(cast<string>(&location[root]));
    } else if (location[0] == '/') {
        out.append(location);
    }
    if ((out.len() > 0) && (out.toString()[0] != '/')) {
        local rest: String = String.new(out.toString());
        out.clear();
        out.appendChar('/');
        out.append(rest.data);
        rest.destroy();
    } else if ((out.len() == 0) && (strncmp(location, TEST_ROOT, cast<ulong>(root)) == 0)) {
        out.appendChar('/');
    }
}

# Laravel's MakesHttpRequests: requests built in memory and dispatched
# through the application's request hooks, router and completion
# callbacks, the way the server would. It borrows the application.
struct TestClient {
    app: *Application,
    headers: Array<TestPair>,
    cookies: Array<TestPair>,
    plainCookies: Array<TestPair>,
    encrypter: *Encrypter,
    follow: bool,
    sessions: TestSessions,
    hasSessions: bool,
    sessionToken: String,
    failure: String,
    views: *ViewRecorder,

    frame new(app: *Application) ret TestClient {
        local none: TestSessions;
        none.cookie = nullptr;
        return TestClient { app: app, headers: Array<TestPair>.new(2), cookies: Array<TestPair>.new(0), plainCookies: Array<TestPair>.new(0), encrypter: nullptr, follow: false, sessions: none, hasSessions: false, sessionToken: String.new(nullptr), failure: String.new(nullptr), views: nullptr };
    }

    frame destroy(this: *TestClient) {
        destroyTestPairs(&this.headers);
        destroyTestPairs(&this.cookies);
        destroyTestPairs(&this.plainCookies);
        this.sessionToken.destroy();
        this.failure.destroy();
    }

    # The session store the application's StartSession middleware uses,
    # as `store.forTesting()`. The client then keeps the session cookie
    # between requests, so one test sees one session, as Laravel's array
    # session driver does.
    frame withSessionStore(this: *TestClient, sessions: TestSessions) ret *TestClient {
        this.sessions = sessions;
        this.hasSessions = true;
        return this;
    }

    frame requireSessions(this: *TestClient) {
        if (!this.hasSessions) {
            throw "Session test helpers require withSessionStore()";
        }
    }

    frame ensureSession(this: *TestClient) {
        this.requireSessions();
        if (this.sessionToken.data == nullptr) {
            local token: string = Entropy.hexToken(32);
            this.sessionToken = String.new(token);
            free(token);
        }
    }

    # withSession([$key => $value]): stored in the session before the next
    # request.
    frame withSession(this: *TestClient, key: string, value: string) ret *TestClient {
        this.ensureSession();
        local seed: Lambda<void>(string, string, string) = this.sessions.seed;
        seed(this.sessionToken.data, key, value);
        return this;
    }

    # The recorder the application's Views record into
    # (views.recordInto(&recorder)): responses then know the view they
    # rendered, for assertViewIs and assertViewHas. Borrowed.
    frame withViewRecorder(this: *TestClient, recorder: *ViewRecorder) ret *TestClient {
        this.views = recorder;
        return this;
    }

    # flushSession(): later requests start a new session.
    frame flushSession(this: *TestClient) ret *TestClient {
        this.sessionToken.destroy();
        this.sessionToken = String.new(nullptr);
        return this;
    }

    # The value of `key` in the client's current session (owned by the
    # caller), or None.
    frame session(this: *TestClient, key: string) ret Option<String> {
        this.requireSessions();
        if (this.sessionToken.data == nullptr) {
            return Option<String>.None;
        }
        local peek: Lambda<Option<String>>(string, string) = this.sessions.peek;
        return peek(this.sessionToken.data, key);
    }

    frame authKey(guard: string, out: *StringBuilder) {
        out.append("_auth.");
        if (guard == nullptr) {
            out.append("web");
        } else {
            out.append(guard);
        }
    }

    # actingAs($user, $guard): the session guard named `guard` ("web" when
    # null) sees the user with this identifier (the provider's identify()).
    frame actingAs(this: *TestClient, identifier: string, guard: string) ret *TestClient {
        if ((identifier == nullptr) || (identifier[0] == 0)) {
            throw "actingAs requires a user identifier";
        }
        local key: StringBuilder = StringBuilder.new(32);
        TestClient.authKey(guard, &key);
        this.withSession(key.toString(), identifier);
        key.destroy();
        return this;
    }

    frame clientFail(this: *TestClient, message: string) {
        this.failure.destroy();
        this.failure = String.new(message);
        throw this.failure.data;
    }

    frame authenticatedId(this: *TestClient, guard: string) ret Option<String> {
        local key: StringBuilder = StringBuilder.new(32);
        TestClient.authKey(guard, &key);
        local found: Option<String> = this.session(key.toString());
        key.destroy();
        return found;
    }

    # assertAuthenticated($guard): the session has a user for the guard.
    frame assertAuthenticated(this: *TestClient, guard: string) ret *TestClient {
        local found: Option<String> = this.authenticatedId(guard);
        if (!found.isSome()) {
            this.clientFail("The user is not authenticated");
        }
        local id: String = found.unwrap();
        id.destroy();
        return this;
    }

    frame assertGuest(this: *TestClient, guard: string) ret *TestClient {
        local found: Option<String> = this.authenticatedId(guard);
        if (found.isSome()) {
            local id: String = found.unwrap();
            id.destroy();
            this.clientFail("The user is authenticated");
        }
        return this;
    }

    # assertAuthenticatedAs($user, $guard), by the user's identifier.
    frame assertAuthenticatedAs(this: *TestClient, identifier: string, guard: string) ret *TestClient {
        local found: Option<String> = this.authenticatedId(guard);
        if (!found.isSome()) {
            this.clientFail("The current user is not authenticated.");
        }
        local id: String = found.unwrap();
        local same: bool = strcmp(id.data, identifier) == 0;
        id.destroy();
        if (!same) {
            this.clientFail("The currently authenticated user is not who was expected");
        }
        return this;
    }

    frame withHeader(this: *TestClient, name: string, value: string) ret *TestClient {
        setTestPair(&this.headers, name, value);
        return this;
    }

    frame withoutHeader(this: *TestClient, name: string) ret *TestClient {
        removeTestPair(&this.headers, name);
        return this;
    }

    # withToken($token, $type = 'Bearer'); a null `kind` means Bearer.
    frame withToken(this: *TestClient, token: string, kind: string) ret *TestClient {
        local value: StringBuilder = StringBuilder.new(64);
        if (kind == nullptr) {
            value.append("Bearer");
        } else {
            value.append(kind);
        }
        value.appendChar(' ');
        value.append(token);
        this.withHeader("Authorization", value.toString());
        value.destroy();
        return this;
    }

    # The encrypter EncryptCookies uses: withCookie then encrypts values
    # and responses' assertCookie decrypts them, as in Laravel.
    frame withEncrypter(this: *TestClient, encrypter: *Encrypter) ret *TestClient {
        this.encrypter = encrypter;
        return this;
    }

    # withCookie($name, $value): encrypted with Laravel's cookie prefix when
    # an encrypter is set, otherwise sent as is.
    frame withCookie(this: *TestClient, name: string, value: string) ret *TestClient {
        setTestPair(&this.cookies, name, value);
        return this;
    }

    frame withUnencryptedCookie(this: *TestClient, name: string, value: string) ret *TestClient {
        setTestPair(&this.plainCookies, name, value);
        return this;
    }

    # followingRedirects(): responses that redirect within the
    # application are followed with GET requests.
    frame followingRedirects(this: *TestClient) ret *TestClient {
        this.follow = true;
        return this;
    }

    frame get(this: *TestClient, uri: string) ret TestResponse {
        return this.call("GET", uri, nullptr, nullptr, false);
    }

    frame getJson(this: *TestClient, uri: string) ret TestResponse {
        return this.call("GET", uri, nullptr, nullptr, true);
    }

    frame head(this: *TestClient, uri: string) ret TestResponse {
        return this.call("HEAD", uri, nullptr, nullptr, false);
    }

    frame options(this: *TestClient, uri: string) ret TestResponse {
        return this.call("OPTIONS", uri, nullptr, nullptr, false);
    }

    # post($uri, $data): the data as a form body.
    frame post(this: *TestClient, uri: string, data: *HttpData) ret TestResponse {
        return this.sendData("POST", uri, data, false);
    }

    # postJson($uri, $data): the data as JSON, accepting JSON.
    frame postJson(this: *TestClient, uri: string, data: *HttpData) ret TestResponse {
        return this.sendData("POST", uri, data, true);
    }

    frame put(this: *TestClient, uri: string, data: *HttpData) ret TestResponse {
        return this.sendData("PUT", uri, data, false);
    }

    frame putJson(this: *TestClient, uri: string, data: *HttpData) ret TestResponse {
        return this.sendData("PUT", uri, data, true);
    }

    frame patch(this: *TestClient, uri: string, data: *HttpData) ret TestResponse {
        return this.sendData("PATCH", uri, data, false);
    }

    frame patchJson(this: *TestClient, uri: string, data: *HttpData) ret TestResponse {
        return this.sendData("PATCH", uri, data, true);
    }

    frame delete(this: *TestClient, uri: string, data: *HttpData) ret TestResponse {
        return this.sendData("DELETE", uri, data, false);
    }

    frame deleteJson(this: *TestClient, uri: string, data: *HttpData) ret TestResponse {
        return this.sendData("DELETE", uri, data, true);
    }

    frame sendData(this: *TestClient, verb: string, uri: string, data: *HttpData, json: bool) ret TestResponse {
        local body: StringBuilder = StringBuilder.new(64);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        if (json) {
            if (data != nullptr) {
                data.appendJson(&body);
            } else {
                body.append("[]");
            }
            return this.call(verb, uri, body.toString(), "application/json", true);
        }
        if (data != nullptr) {
            data.appendQuery(&body, true);
        }
        return this.call(verb, uri, body.toString(), "application/x-www-form-urlencoded", false);
    }

    # call($method, $uri, ...): one request with a raw body of
    # `contentType` (null for none). `json` adds Accept: application/json.
    frame call(this: *TestClient, verb: string, uri: string, body: string, contentType: string, json: bool) ret TestResponse {
        local response: TestResponse = this.dispatch(verb, uri, body, contentType, json);
        local hops: int = 0;
        loop (this.follow && response.isRedirect() && (hops < 20)) {
            local location: string = response.header("Location");
            if (location == nullptr) {
                break;
            }
            local target: StringBuilder = StringBuilder.new(64);
            localTarget(location, &target);
            if (target.len() == 0) {
                target.destroy();
                break;
            }
            local next: TestResponse = this.dispatch("GET", target.toString(), nullptr, nullptr, json);
            target.destroy();
            response.destroy();
            response = next;
            hops = hops + 1;
        }
        return response;
    }

    frame dispatch(this: *TestClient, verb: string, uri: string, body: string, contentType: string, json: bool) ret TestResponse {
        if ((uri == nullptr) || (uri[0] == 0)) {
            throw "A test request needs a URI";
        }
        local raw: StringBuilder = StringBuilder.new(256);
        local rawOwner: *StringBuilder = &raw;
        defer rawOwner.destroy();
        raw.append(verb);
        raw.appendChar(' ');
        if (uri[0] != '/') {
            raw.appendChar('/');
        }
        raw.append(uri);
        raw.append(" HTTP/1.1\r\nHost: localhost\r\n");
        loop (local i: int = 0; i < this.headers.len(); i = i + 1) {
            raw.append(this.headers.getRef(i).name.data);
            raw.append(": ");
            raw.append(this.headers.getRef(i).value.data);
            raw.append("\r\n");
        }
        if (json && (this.headerIndex("Accept") < 0)) {
            raw.append("Accept: application/json\r\n");
        }
        this.appendCookies(&raw);
        local length: long = 0;
        if (body != nullptr) {
            length = cast<long>(strlen(body));
        }
        if (contentType != nullptr) {
            raw.append("Content-Type: ");
            raw.append(contentType);
            raw.append("\r\n");
        }
        raw.append("Content-Length: ");
        raw.appendLong(length);
        raw.append("\r\n\r\n");
        if (body != nullptr) {
            raw.append(body);
        }
        local captured: StringBuilder = StringBuilder.new(512);
        local capturedOwner: *StringBuilder = &captured;
        defer capturedOwner.destroy();
        local req: Request = this.app.http.parseRequest(raw.toString());
        local reqOwner: *Request = &req;
        defer reqOwner.destroy();
        local res: Response = Response.new(-1);
        res.capture = &captured;
        local viewsBefore: int = 0;
        if (this.views != nullptr) {
            viewsBefore = this.views.count();
        }
        local resOwner: *Response = &res;
        defer resOwner.destroy();
        res.head_only = req.method == HttpMethod.HEAD;
        TestRequests.begin();
        defer TestRequests.end();
        try {
            loop (local i: int = 0; i < this.app.http.before_requests.len(); i = i + 1) {
                local ware: RouteHandler = this.app.http.before_requests.get(i);
                ware(&req, &res);
                if (res.body_sent) {
                    break;
                }
            }
            if (!res.body_sent) {
                if ((req.method == HttpMethod.UNKNOWN) && !this.app.http.router.methodFallback) {
                    res.status(405).text("Unsupported method");
                } else if (!this.app.http.tryServeStatic(&req, &res)) {
                    this.app.http.router.handle(&req, &res);
                }
            }
            res.end();
        } catch (failure: HttpException) {
            # As the server does: the application's exception handler (or
            # the default response) renders the failure.
            this.app.http.fail(&req, &res, failure.status, failure.message);
        } catch (message: string) {
            this.app.http.fail(&req, &res, 0, message);
        } catch {
            this.app.http.fail(&req, &res, 0, nullptr);
        }
        this.app.http.complete(&req, &res);
        local parsed: *HttpResponse = HttpResponse.parseBytes(captured.toString(), cast<long>(captured.length), res.head_only);
        if (parsed.status == 0) {
            local message: String = String.new(parsed.error);
            parsed.destroy();
            throw message.data;
        }
        local response: TestResponse = TestResponse.wrap(parsed, this.encrypter);
        if ((this.views != nullptr) && (this.views.count() > viewsBefore)) {
            # The last view rendered for the request is the response's.
            local view: *RenderedView = this.views.at(this.views.count() - 1);
            response.viewName = String.new(view.name.data);
            response.viewData = Json.parse(view.data.data);
        }
        if (this.hasSessions) {
            local issued: Option<String> = response.cookieValue(this.sessions.cookie, true);
            if (issued.isSome()) {
                this.sessionToken.destroy();
                this.sessionToken = issued.unwrap();
                if (this.sessionToken.length == 0) {
                    this.flushSession();
                }
            }
            response.sessions = this.sessions;
            response.hasSessions = true;
            if (this.sessionToken.data != nullptr) {
                response.sessionToken = String.new(this.sessionToken.data);
            }
        }
        return response;
    }

    frame headerIndex(this: *TestClient, name: string) ret int {
        loop (local i: int = 0; i < this.headers.len(); i = i + 1) {
            if (strcasecmp(this.headers.getRef(i).name.data, name) == 0) {
                return i;
            }
        }
        return -1;
    }

    # name=value, encrypted when the client has an encrypter.
    frame appendCookie(this: *TestClient, raw: *StringBuilder, name: string, value: string) {
        raw.append(name);
        raw.appendChar('=');
        if (this.encrypter != nullptr) {
            local sealed: String = this.encrypter.encryptCookie(name, value);
            raw.append(sealed.data);
            sealed.destroy();
        } else {
            raw.append(value);
        }
    }

    frame appendCookies(this: *TestClient, raw: *StringBuilder) {
        local hasSession: bool = this.hasSessions && (this.sessionToken.data != nullptr);
        if ((this.cookies.len() == 0) && (this.plainCookies.len() == 0) && !hasSession) {
            return;
        }
        raw.append("Cookie: ");
        local first: bool = true;
        if (hasSession) {
            first = false;
            this.appendCookie(raw, this.sessions.cookie, this.sessionToken.data);
        }
        loop (local i: int = 0; i < this.cookies.len(); i = i + 1) {
            local cookie: *TestPair = this.cookies.getRef(i);
            if (!first) {
                raw.append("; ");
            }
            first = false;
            this.appendCookie(raw, cookie.name.data, cookie.value.data);
        }
        loop (local i: int = 0; i < this.plainCookies.len(); i = i + 1) {
            if (!first) {
                raw.append("; ");
            }
            first = false;
            raw.append(this.plainCookies.getRef(i).name.data);
            raw.appendChar('=');
            raw.append(this.plainCookies.getRef(i).value.data);
        }
        raw.append("\r\n");
    }
}

# e(): htmlspecialchars with ENT_QUOTES.
frame appendEscaped(out: *StringBuilder, text: string) {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if (ch == '&') {
            out.append("&amp;");
        } else if (ch == '<') {
            out.append("&lt;");
        } else if (ch == '>') {
            out.append("&gt;");
        } else if (ch == '"') {
            out.append("&quot;");
        } else if (ch == '\'') {
            out.append("&#039;");
        } else {
            out.appendChar(ch);
        }
    }
}

# strip_tags: the text outside <...>.
frame appendStripped(out: *StringBuilder, text: string) {
    local inTag: bool = false;
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if (text[i] == '<') {
            inTag = true;
        } else if (text[i] == '>') {
            inTag = false;
        } else if (!inTag) {
            out.appendChar(text[i]);
        }
    }
}

frame appendJsonString(out: *StringBuilder, text: string) {
    local digits: string = "0123456789abcdef";
    out.appendChar('"');
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if (ch == '"') {
            out.append("\\\"");
        } else if (ch == '\\') {
            out.append("\\\\");
        } else if (ch == '/') {
            out.append("\\/");
        } else if (ch == '\n') {
            out.append("\\n");
        } else if (ch == '\r') {
            out.append("\\r");
        } else if (ch == '\t') {
            out.append("\\t");
        } else if (cast<int>(cast<u8>(ch)) < 32) {
            out.append("\\u00");
            out.appendChar(digits[cast<int>(cast<u8>(ch)) >> 4]);
            out.appendChar(digits[cast<int>(cast<u8>(ch)) & 15]);
        } else {
            out.appendChar(ch);
        }
    }
    out.appendChar('"');
}

# json_encode(Arr::sortRecursive($value)): compact JSON with object keys
# sorted, as Laravel's fragment and exact-JSON assertions compare it.
frame appendCanonical(out: *StringBuilder, value: *JsonValue) {
    if ((value == nullptr) || value.isNull()) {
        out.append("null");
    } else if (value.isBool()) {
        if (value.asBool(false)) {
            out.append("true");
        } else {
            out.append("false");
        }
    } else if (value.isNumber()) {
        JsonValue.writeNumber(out, value);
    } else if (value.isString()) {
        appendJsonString(out, value.asString(nullptr));
    } else if (value.isArray()) {
        out.appendChar('[');
        loop (local i: int = 0; i < value.len(); i = i + 1) {
            if (i > 0) {
                out.appendChar(',');
            }
            appendCanonical(out, value.at(i));
        }
        out.appendChar(']');
    } else {
        local keys: Array<string> = sortedJsonKeys(value);
        out.appendChar('{');
        loop (local i: int = 0; i < keys.len(); i = i + 1) {
            if (i > 0) {
                out.appendChar(',');
            }
            appendJsonString(out, keys.get(i));
            out.appendChar(':');
            appendCanonical(out, value.get(keys.get(i)));
        }
        out.appendChar('}');
        keys.destroy();
    }
}

frame sortedJsonKeys(value: *JsonValue) ret Array<string> {
    local keys: Array<string> = Array<string>.new(value.len());
    loop (local i: int = 0; i < value.len(); i = i + 1) {
        local key: string = value.keyAt(i);
        local duplicate: bool = false;
        loop (local k: int = 0; k < keys.len(); k = k + 1) {
            if (strcmp(keys.get(k), key) == 0) {
                duplicate = true;
            }
        }
        if (duplicate) {
            continue;
        }
        local position: int = keys.len();
        keys.push(key);
        loop ((position > 0) && (strcmp(keys.get(position - 1), key) > 0)) {
            keys.set(position, keys.get(position - 1));
            position = position - 1;
        }
        keys.set(position, key);
    }
    return keys;
}

frame canonicalText(value: *JsonValue) ret String {
    local out: StringBuilder = StringBuilder.new(64);
    appendCanonical(&out, value);
    local text: String = String.new(out.toString());
    out.destroy();
    return text;
}

# PHPUnit's ArraySubset over decoded JSON: every key of an expected object
# exists with a matching value, list items compare by position, and
# scalars compare loosely (a number equals its numeric string).
frame jsonSubset(expected: *JsonValue, actual: *JsonValue) ret bool {
    if (expected.isObject() || expected.isArray()) {
        if ((actual == nullptr) || !(actual.isObject() || actual.isArray())) {
            return false;
        }
        loop (local i: int = 0; i < expected.len(); i = i + 1) {
            local mine: *JsonValue = expected.at(i);
            local theirs: *JsonValue = nullptr;
            if (expected.isObject()) {
                if (!actual.isObject() || !actual.has(expected.keyAt(i))) {
                    return false;
                }
                theirs = actual.get(expected.keyAt(i));
            } else {
                if (!actual.isArray() || (i >= actual.len())) {
                    return false;
                }
                theirs = actual.at(i);
            }
            if (!jsonSubset(mine, theirs)) {
                return false;
            }
        }
        return true;
    }
    if (actual == nullptr) {
        return expected.isNull();
    }
    if (expected.equals(actual)) {
        return true;
    }
    if ((expected.isNumber() && actual.isString()) || (expected.isString() && actual.isNumber())) {
        local left: String = canonicalText(expected);
        local right: String = canonicalText(actual);
        local text: string = left.data;
        if (expected.isString()) {
            text = expected.asString(nullptr);
        }
        local other: string = right.data;
        if (actual.isString()) {
            other = actual.asString(nullptr);
        }
        local same: bool = strcmp(text, other) == 0;
        left.destroy();
        right.destroy();
        return same;
    }
    return false;
}

# PHP's gettype() of a decoded JSON value, lowercased.
frame jsonTypeName(value: *JsonValue) ret string {
    if ((value == nullptr) || value.isNull()) {
        return "null";
    }
    if (value.isBool()) {
        return "boolean";
    }
    if (value.isNumber()) {
        if (value.exact) {
            return "integer";
        }
        return "double";
    }
    if (value.isString()) {
        return "string";
    }
    return "array";
}

# Whether two JSON values are identical (PHP's ===): same type and value,
# object keys compared in sorted order.
frame jsonIdentical(left: *JsonValue, right: *JsonValue) ret bool {
    if ((left == nullptr) || (right == nullptr)) {
        return left == right;
    }
    if (strcmp(jsonTypeName(left), jsonTypeName(right)) != 0) {
        return false;
    }
    local a: String = canonicalText(left);
    local b: String = canonicalText(right);
    local same: bool = strcmp(a.data, b.data) == 0;
    a.destroy();
    b.destroy();
    return same;
}

# Collection::containsStrict($key, $search) or containsStrict($search) over
# the items of `actual` (a scalar is a one-item collection).
frame jsonContainsStrict(actual: *JsonValue, search: *JsonValue, key: string) ret bool {
    if ((actual == nullptr) || !(actual.isArray() || actual.isObject())) {
        return jsonIdentical(actual, search);
    }
    loop (local i: int = 0; i < actual.len(); i = i + 1) {
        local item: *JsonValue = actual.at(i);
        if (jsonIdentical(item, search)) {
            return true;
        }
        if ((item != nullptr) && item.isObject() && (item.path(key) != nullptr) && jsonIdentical(item.path(key), search)) {
            return true;
        }
    }
    return false;
}

# PHP's string conversion of a scalar, for implode(): strings as is,
# true as "1", false and null as "".
frame appendPhpString(out: *StringBuilder, value: *JsonValue) {
    if ((value == nullptr) || value.isNull()) {
        return;
    }
    if (value.isString()) {
        out.append(value.asString(""));
    } else if (value.isBool()) {
        if (value.asBool(false)) {
            out.appendChar('1');
        }
    } else {
        local text: String = canonicalText(value);
        out.append(text.data);
        text.destroy();
    }
}

# Illuminate\Testing\Fluent\AssertableJson: assertJsonWith's fluent
# assertions over one scope of the response JSON. Each property a method
# touches counts as interacted; when a scope ends, every property of an
# object or list must have been, unless etc() was called.
struct AssertableJson {
    value: *JsonValue,
    path: String,
    interactions: Array<String>,
    owner: *TestResponse,
    strict: bool,

    frame scoped(value: *JsonValue, path: string, owner: *TestResponse) ret AssertableJson {
        return AssertableJson { value: value, path: String.new(path), interactions: Array<String> { data: nullptr, capacity: 0, length: 0 }, owner: owner, strict: true };
    }

    frame destroy(this: *AssertableJson) {
        this.path.destroy();
        loop (local i: int = 0; i < this.interactions.len(); i = i + 1) {
            this.interactions.getRef(i).destroy();
        }
        this.interactions.destroy();
    }

    frame dotPath(this: *AssertableJson, key: string, out: *StringBuilder) {
        if (this.path.length > 0) {
            out.append(this.path.data);
            if (key != nullptr) {
                out.appendChar('.');
            }
        }
        if (key != nullptr) {
            out.append(key);
        }
    }

    frame failProperty(this: *AssertableJson, key: string, suffix: string) {
        local message: StringBuilder = StringBuilder.new(80);
        message.append("Property [");
        this.dotPath(key, &message);
        message.append("] ");
        message.append(suffix);
        this.owner.fail(&message);
    }

    frame prop(this: *AssertableJson, key: string) ret *JsonValue {
        if ((key == nullptr) || (this.value == nullptr)) {
            return this.value;
        }
        return this.value.path(key);
    }

    # The key of the i-th property: an object key or a list index.
    frame keyOf(value: *JsonValue, index: int, out: *StringBuilder) {
        out.clear();
        if (value.isObject()) {
            out.append(value.keyAt(index));
        } else {
            out.appendInt(index);
        }
    }

    frame interactsWith(this: *AssertableJson, key: string) {
        local prefix: StringBuilder = StringBuilder.new(16);
        loop (local i: int = 0; (key[i] != 0) && (key[i] != '.'); i = i + 1) {
            prefix.appendChar(key[i]);
        }
        loop (local i: int = 0; i < this.interactions.len(); i = i + 1) {
            if (strcmp(this.interactions.getRef(i).data, prefix.toString()) == 0) {
                prefix.destroy();
                return;
            }
        }
        this.interactions.push(String.new(prefix.toString()));
        prefix.destroy();
    }

    frame hasInteracted(this: *AssertableJson, key: string) ret bool {
        loop (local i: int = 0; i < this.interactions.len(); i = i + 1) {
            if (strcmp(this.interactions.getRef(i).data, key) == 0) {
                return true;
            }
        }
        return false;
    }

    # has($key): the dotted property exists.
    frame has(this: *AssertableJson, key: string) ret *AssertableJson {
        if (this.prop(key) == nullptr) {
            this.failProperty(key, "does not exist.");
        }
        this.interactsWith(key);
        return this;
    }

    # has($key, $length).
    frame hasCount(this: *AssertableJson, key: string, length: int) ret *AssertableJson {
        this.has(key);
        return this.count(key, length);
    }

    # has($key, $callback) when `length` is negative: `callback` scopes
    # into the property. has($key, $length, $callback) otherwise: the
    # property has `length` items and `callback` scopes into the first.
    frame hasWith(this: *AssertableJson, key: string, length: int, callback: Lambda<void>(*AssertableJson)) ret *AssertableJson {
        this.has(key);
        if (length < 0) {
            return this.scope(key, callback);
        }
        local path: StringBuilder = StringBuilder.new(32);
        this.dotPath(key, &path);
        local child: AssertableJson = AssertableJson.scoped(this.prop(key), path.toString(), this.owner);
        path.destroy();
        local childOwner: *AssertableJson = &child;
        defer childOwner.destroy();
        child.countItems(length);
        child.first(callback);
        child.etc();
        return this;
    }

    # count($key, $length): the property has `length` items.
    frame count(this: *AssertableJson, key: string, length: int) ret *AssertableJson {
        local target: *JsonValue = this.prop(key);
        local size: int = 0;
        if ((target != nullptr) && (target.isArray() || target.isObject())) {
            size = target.len();
        } else if ((target != nullptr) && !target.isNull()) {
            size = -1;
        }
        if (size != length) {
            this.failProperty(key, "does not have the expected size.");
        }
        return this;
    }

    # count($length): this scope has `length` items.
    frame countItems(this: *AssertableJson, length: int) ret *AssertableJson {
        local size: int = -1;
        if ((this.value != nullptr) && (this.value.isArray() || this.value.isObject())) {
            size = this.value.len();
        }
        if (size != length) {
            if (this.path.length > 0) {
                this.failProperty(nullptr, "does not have the expected size.");
            }
            local message: StringBuilder = StringBuilder.new(48);
            message.append("Root level does not have the expected size.");
            this.owner.fail(&message);
        }
        return this;
    }

    # where($key, $expected): the property is identical to `json`, with
    # object keys compared in sorted order.
    frame where(this: *AssertableJson, key: string, json: string) ret *AssertableJson {
        this.has(key);
        local expected: *JsonValue = TestResponse.parseExpected(json);
        local left: String = canonicalText(expected);
        local right: String = canonicalText(this.prop(key));
        expected.destroy();
        local same: bool = strcmp(left.data, right.data) == 0;
        left.destroy();
        right.destroy();
        if (!same) {
            this.failProperty(key, "does not match the expected value.");
        }
        return this;
    }

    frame whereNot(this: *AssertableJson, key: string, json: string) ret *AssertableJson {
        this.has(key);
        local expected: *JsonValue = TestResponse.parseExpected(json);
        local left: String = canonicalText(expected);
        local right: String = canonicalText(this.prop(key));
        local same: bool = strcmp(left.data, right.data) == 0;
        right.destroy();
        if (same) {
            local suffix: StringBuilder = StringBuilder.new(64);
            suffix.append("contains a value that should be missing: [");
            suffix.append(key);
            suffix.append(", ");
            if (expected.isString()) {
                suffix.append(expected.asString(""));
            } else {
                suffix.append(left.data);
            }
            suffix.append("]");
            local text: String = String.new(suffix.toString());
            suffix.destroy();
            left.destroy();
            expected.destroy();
            local textOwner: *String = &text;
            defer textOwner.destroy();
            this.failProperty(key, text.data);
        }
        left.destroy();
        expected.destroy();
        return this;
    }

    # whereType($key, $type): PHP type names ("string", "integer",
    # "double", "boolean", "array", "null"), several joined with "|".
    frame whereType(this: *AssertableJson, key: string, types: string) ret *AssertableJson {
        this.has(key);
        local actual: string = jsonTypeName(this.prop(key));
        local length: ulong = strlen(actual);
        local found: bool = false;
        local start: int = 0;
        loop (local i: int = 0; !found; i = i + 1) {
            if ((types[i] == '|') || (types[i] == 0)) {
                if ((cast<ulong>(i - start) == length) && (strncmp(cast<string>(&types[start]), actual, length) == 0)) {
                    found = true;
                }
                if (types[i] == 0) {
                    break;
                }
                start = i + 1;
            }
        }
        if (!found) {
            local suffix: StringBuilder = StringBuilder.new(48);
            suffix.append("is not of expected type [");
            suffix.append(types);
            suffix.append("].");
            local text: String = String.new(suffix.toString());
            suffix.destroy();
            local textOwner: *String = &text;
            defer textOwner.destroy();
            this.failProperty(key, text.data);
        }
        return this;
    }

    # hasAll($keys): every property exists.
    frame hasAll(this: *AssertableJson, keys: *Array<string>) ret *AssertableJson {
        loop (local i: int = 0; i < keys.len(); i = i + 1) {
            this.has(keys.get(i));
        }
        return this;
    }

    # hasAny($keys): at least one property exists. Every key counts as
    # interacted with.
    frame hasAny(this: *AssertableJson, keys: *Array<string>) ret *AssertableJson {
        local found: bool = false;
        loop (local i: int = 0; i < keys.len(); i = i + 1) {
            if (this.prop(keys.get(i)) != nullptr) {
                found = true;
            }
        }
        if (!found) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("None of properties [");
            loop (local i: int = 0; i < keys.len(); i = i + 1) {
                if (i > 0) {
                    message.append(", ");
                }
                message.append(keys.get(i));
            }
            message.append("] exist.");
            this.owner.fail(&message);
        }
        loop (local i: int = 0; i < keys.len(); i = i + 1) {
            this.interactsWith(keys.get(i));
        }
        return this;
    }

    # missingAll($keys): no property exists.
    frame missingAll(this: *AssertableJson, keys: *Array<string>) ret *AssertableJson {
        loop (local i: int = 0; i < keys.len(); i = i + 1) {
            this.missing(keys.get(i));
        }
        return this;
    }

    # whereAll($bindings): `bindings` alternates keys and expected JSON
    # values, each checked with where().
    frame whereAll(this: *AssertableJson, bindings: *Array<string>) ret *AssertableJson {
        if ((bindings.len() % 2) != 0) {
            throw "whereAll takes key and JSON value pairs";
        }
        loop (local i: int = 0; i < bindings.len(); i = i + 2) {
            this.where(bindings.get(i), bindings.get(i + 1));
        }
        return this;
    }

    # whereContains($key, $expected): every expected value (the items of a
    # JSON list, else the value itself) is strictly equal to an item of the
    # property, or to an item's `key` field. A missing property searches
    # this scope.
    frame whereContains(this: *AssertableJson, key: string, json: string) ret *AssertableJson {
        local actual: *JsonValue = this.prop(key);
        if ((actual == nullptr) || actual.isNull()) {
            actual = this.value;
        }
        local expected: *JsonValue = TestResponse.parseExpected(json);
        local expectedOwner: *JsonValue = expected;
        defer expectedOwner.destroy();
        local missing: StringBuilder = StringBuilder.new(32);
        local missingOwner: *StringBuilder = &missing;
        defer missingOwner.destroy();
        local count: int = 1;
        if (expected.isArray()) {
            count = expected.len();
        }
        local absent: int = 0;
        loop (local i: int = 0; i < count; i = i + 1) {
            local search: *JsonValue = expected;
            if (expected.isArray()) {
                search = expected.at(i);
            }
            if (!jsonContainsStrict(actual, search, key)) {
                if (absent > 0) {
                    missing.append(", ");
                }
                appendPhpString(&missing, search);
                absent = absent + 1;
            }
        }
        if (absent > 0) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Property [");
            message.append(key);
            message.append("] does not contain [");
            message.append(missing.toString());
            message.append("].");
            this.owner.fail(&message);
        }
        this.interactsWith(key);
        return this;
    }

    # missing($key): the dotted property does not exist.
    frame missing(this: *AssertableJson, key: string) ret *AssertableJson {
        if (this.prop(key) != nullptr) {
            this.failProperty(key, "was found while it was expected to be missing.");
        }
        return this;
    }

    # scope($key, $callback): `callback` asserts on the property.
    frame scope(this: *AssertableJson, key: string, callback: Lambda<void>(*AssertableJson)) ret *AssertableJson {
        local target: *JsonValue = this.prop(key);
        this.interactsWith(key);
        local path: StringBuilder = StringBuilder.new(32);
        this.dotPath(key, &path);
        local child: AssertableJson = AssertableJson.scoped(target, path.toString(), this.owner);
        path.destroy();
        local childOwner: *AssertableJson = &child;
        defer childOwner.destroy();
        callback(&child);
        child.interacted();
        return this;
    }

    # first($callback): `callback` asserts on the first item.
    frame first(this: *AssertableJson, callback: Lambda<void>(*AssertableJson)) ret *AssertableJson {
        if ((this.value == nullptr) || !(this.value.isArray() || this.value.isObject()) || (this.value.len() == 0)) {
            local message: StringBuilder = StringBuilder.new(96);
            if (this.path.length == 0) {
                message.append("Cannot scope directly onto the first element of the root level because it is empty.");
            } else {
                message.append("Cannot scope directly onto the first element of property [");
                message.append(this.path.data);
                message.append("] because it is empty.");
            }
            this.owner.fail(&message);
        }
        local key: StringBuilder = StringBuilder.new(16);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        AssertableJson.keyOf(this.value, 0, &key);
        this.interactsWith(key.toString());
        return this.scope(key.toString(), callback);
    }

    # each($callback): `callback` asserts on every item.
    frame each(this: *AssertableJson, callback: Lambda<void>(*AssertableJson)) ret *AssertableJson {
        if ((this.value == nullptr) || !(this.value.isArray() || this.value.isObject()) || (this.value.len() == 0)) {
            local message: StringBuilder = StringBuilder.new(96);
            if (this.path.length == 0) {
                message.append("Cannot scope directly onto each element of the root level because it is empty.");
            } else {
                message.append("Cannot scope directly onto each element of property [");
                message.append(this.path.data);
                message.append("] because it is empty.");
            }
            this.owner.fail(&message);
        }
        local key: StringBuilder = StringBuilder.new(16);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        loop (local i: int = 0; i < this.value.len(); i = i + 1) {
            AssertableJson.keyOf(this.value, i, &key);
            this.interactsWith(key.toString());
            this.scope(key.toString(), callback);
        }
        return this;
    }

    # etc(): properties this scope did not touch are allowed.
    frame etc(this: *AssertableJson) ret *AssertableJson {
        this.strict = false;
        return this;
    }

    # interacted(): every property of the scope was touched (or etc()).
    frame interacted(this: *AssertableJson) {
        if (!this.strict || (this.value == nullptr) || !(this.value.isArray() || this.value.isObject())) {
            return;
        }
        local key: StringBuilder = StringBuilder.new(16);
        loop (local i: int = 0; i < this.value.len(); i = i + 1) {
            AssertableJson.keyOf(this.value, i, &key);
            if (!this.hasInteracted(key.toString())) {
                key.destroy();
                local message: StringBuilder = StringBuilder.new(64);
                if (this.path.length == 0) {
                    message.append("Unexpected properties were found on the root level.");
                } else {
                    message.append("Unexpected properties were found in scope [");
                    message.append(this.path.data);
                    message.append("].");
                }
                this.owner.fail(&message);
            }
        }
        key.destroy();
    }
}

# Illuminate\Testing\TestResponse over a captured response.
struct TestResponse {
    response: ClientResponse,
    encrypter: *Encrypter,
    failure: String,
    # The session after the request (assertSession*), when the client has
    # a session store.
    sessions: TestSessions,
    hasSessions: bool,
    sessionToken: String,
    # The view behind the response, when the client has a view recorder.
    viewName: String,
    viewData: *JsonValue,

    frame wrap(inner: *HttpResponse, encrypter: *Encrypter) ret TestResponse {
        local none: TestSessions;
        none.cookie = nullptr;
        return TestResponse { response: ClientResponse.wrap(inner), encrypter: encrypter, failure: String.new(nullptr), sessions: none, hasSessions: false, sessionToken: String.new(nullptr), viewName: String.new(nullptr), viewData: nullptr };
    }

    frame destroy(this: *TestResponse) {
        this.response.destroy();
        this.failure.destroy();
        this.sessionToken.destroy();
        this.viewName.destroy();
        if (this.viewData != nullptr) {
            this.viewData.destroy();
            this.viewData = nullptr;
        }
    }

    frame requireView(this: *TestResponse) {
        if (this.viewName.data == nullptr) {
            local message: StringBuilder = StringBuilder.new(32);
            message.append("The response is not a view.");
            this.fail(&message);
        }
    }

    # The view's data at a dotted key (null when absent); the response
    # owns it.
    frame viewValue(this: *TestResponse, key: string) ret *JsonValue {
        this.requireView();
        if (this.viewData == nullptr) {
            return nullptr;
        }
        return this.viewData.path(key);
    }

    # assertViewIs($value): the response rendered this view.
    frame assertViewIs(this: *TestResponse, name: string) ret *TestResponse {
        this.requireView();
        if (strcmp(this.viewName.data, name) != 0) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Failed asserting that two strings are equal.\nExpected: '");
            message.append(name);
            message.append("'\nActual: '");
            message.append(this.viewName.data);
            message.append("'");
            this.fail(&message);
        }
        return this;
    }

    # assertViewHas($key, $value = null): the view's data has the dotted
    # key and, when `json` is given, that value (loosely, as assertEquals).
    frame assertViewHas(this: *TestResponse, key: string, json: string) ret *TestResponse {
        local actual: *JsonValue = this.viewValue(key);
        if (actual == nullptr) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Failed asserting that an array has the key '");
            message.append(key);
            message.append("'.");
            this.fail(&message);
        }
        if (json == nullptr) {
            return this;
        }
        local expected: *JsonValue = TestResponse.parseExpected(json);
        local equal: bool = expected.equals(actual) || (jsonSubset(expected, actual) && jsonSubset(actual, expected));
        if (!equal) {
            local message: StringBuilder = StringBuilder.new(96);
            if (expected.isString() && actual.isString()) {
                message.append("Failed asserting that two strings are equal.\nExpected: '");
                message.append(expected.asString(nullptr));
                message.append("'\nActual: '");
                message.append(actual.asString(nullptr));
                message.append("'");
            } else {
                message.append("Failed asserting that ");
                TestResponse.appendExported(&message, actual);
                message.append(" matches expected ");
                TestResponse.appendExported(&message, expected);
                message.append(".");
            }
            expected.destroy();
            this.fail(&message);
        }
        expected.destroy();
        return this;
    }

    frame assertViewMissing(this: *TestResponse, key: string) ret *TestResponse {
        if (this.viewValue(key) != nullptr) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Failed asserting that an array does not have the key '");
            message.append(key);
            message.append("'.");
            this.fail(&message);
        }
        return this;
    }

    # Throws `message`, which this response keeps.
    frame fail(this: *TestResponse, message: *StringBuilder) {
        this.failure.destroy();
        this.failure = String.new(message.toString());
        message.destroy();
        throw this.failure.data;
    }

    frame status(this: *TestResponse) ret int {
        return this.response.status();
    }

    frame content(this: *TestResponse) ret string {
        return this.response.body();
    }

    frame header(this: *TestResponse, name: string) ret string {
        return this.response.header(name);
    }

    # The decoded JSON body, or the value at a dotted path (null when
    # absent); the response owns it.
    frame json(this: *TestResponse, path: string) ret *JsonValue {
        return this.response.json(path);
    }

    frame isRedirect(this: *TestResponse) ret bool {
        local code: int = this.status();
        return (code == 201) || (code == 301) || (code == 302) || (code == 303) || (code == 307) || (code == 308);
    }

    # TestResponse::statusMessageWithDetails.
    frame failStatus(this: *TestResponse, expected: string) {
        local message: StringBuilder = StringBuilder.new(96);
        message.append("Expected response status code [");
        message.append(expected);
        message.append("] but received ");
        message.appendInt(this.status());
        message.append(".");
        local errors: *JsonValue = nullptr;
        if (this.status() == 422) {
            errors = this.json("errors");
        }
        if (errors != nullptr) {
            message.append("\n\nThe following errors occurred during the last request:\n\n");
            appendCanonical(&message, errors);
        }
        this.fail(&message);
    }

    frame assertStatus(this: *TestResponse, code: int) ret *TestResponse {
        if (this.status() != code) {
            local expected: StringBuilder = StringBuilder.new(8);
            expected.appendInt(code);
            local text: String = String.new(expected.toString());
            expected.destroy();
            local textOwner: *String = &text;
            defer textOwner.destroy();
            this.failStatus(text.data);
        }
        return this;
    }

    frame assertOk(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(200);
    }

    frame assertCreated(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(201);
    }

    frame assertAccepted(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(202);
    }

    # assertNoContent($status = 204): the status and an empty body.
    frame assertNoContent(this: *TestResponse) ret *TestResponse {
        this.assertStatus(204);
        if ((this.content() != nullptr) && (this.content()[0] != 0)) {
            local message: StringBuilder = StringBuilder.new(32);
            message.append("Response content is not empty.");
            this.fail(&message);
        }
        return this;
    }

    frame assertMovedPermanently(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(301);
    }

    frame assertFound(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(302);
    }

    frame assertNotModified(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(304);
    }

    frame assertTemporaryRedirect(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(307);
    }

    frame assertPermanentRedirect(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(308);
    }

    frame assertBadRequest(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(400);
    }

    frame assertUnauthorized(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(401);
    }

    frame assertPaymentRequired(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(402);
    }

    frame assertForbidden(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(403);
    }

    frame assertNotFound(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(404);
    }

    frame assertMethodNotAllowed(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(405);
    }

    frame assertNotAcceptable(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(406);
    }

    frame assertRequestTimeout(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(408);
    }

    frame assertConflict(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(409);
    }

    frame assertGone(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(410);
    }

    frame assertUnsupportedMediaType(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(415);
    }

    frame assertUnprocessable(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(422);
    }

    frame assertTooManyRequests(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(429);
    }

    frame assertInternalServerError(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(500);
    }

    frame assertServiceUnavailable(this: *TestResponse) ret *TestResponse {
        return this.assertStatus(503);
    }

    frame assertSuccessful(this: *TestResponse) ret *TestResponse {
        if ((this.status() < 200) || (this.status() >= 300)) {
            this.failStatus(">=200, <300");
        }
        return this;
    }

    frame assertClientError(this: *TestResponse) ret *TestResponse {
        if ((this.status() < 400) || (this.status() >= 500)) {
            this.failStatus(">=400, < 500");
        }
        return this;
    }

    frame assertServerError(this: *TestResponse) ret *TestResponse {
        if ((this.status() < 500) || (this.status() >= 600)) {
            this.failStatus(">=500, < 600");
        }
        return this;
    }

    # assertRedirect($uri = null): a redirect status and, when `uri` is
    # given, that Location (both resolved against http://localhost).
    frame assertRedirect(this: *TestResponse, uri: string) ret *TestResponse {
        if (!this.isRedirect()) {
            this.failStatus("201, 301, 302, 303, 307, 308");
        }
        if (uri != nullptr) {
            this.assertLocation(uri);
        }
        return this;
    }

    frame assertLocation(this: *TestResponse, uri: string) ret *TestResponse {
        local location: string = this.header("Location");
        if (location == nullptr) {
            location = "";
        }
        local expected: StringBuilder = StringBuilder.new(64);
        local actual: StringBuilder = StringBuilder.new(64);
        TestResponse.absolute(uri, &expected);
        TestResponse.absolute(location, &actual);
        if (strcmp(expected.toString(), actual.toString()) != 0) {
            local message: StringBuilder = StringBuilder.new(128);
            message.append("Failed asserting that two strings are equal.\nExpected: '");
            message.append(expected.toString());
            message.append("'\nActual: '");
            message.append(actual.toString());
            message.append("'");
            expected.destroy();
            actual.destroy();
            this.fail(&message);
        }
        expected.destroy();
        actual.destroy();
        return this;
    }

    frame assertRedirectContains(this: *TestResponse, text: string) ret *TestResponse {
        if (!this.isRedirect()) {
            this.failStatus("201, 301, 302, 303, 307, 308");
        }
        local location: string = this.header("Location");
        if ((location == nullptr) || (strstr(location, text) == nullptr)) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Redirect location [");
            if (location != nullptr) {
                message.append(location);
            }
            message.append("] does not contain [");
            message.append(text);
            message.append("].");
            this.fail(&message);
        }
        return this;
    }

    # url()->to(): an absolute URL on http://localhost.
    frame absolute(uri: string, out: *StringBuilder) {
        out.clear();
        if ((strncasecmp(uri, "http://", 7) == 0) || (strncasecmp(uri, "https://", 8) == 0)) {
            out.append(uri);
        } else {
            out.append(TEST_ROOT);
            if (uri[0] != '/') {
                out.appendChar('/');
            }
            out.append(uri);
        }
        # UrlGenerator::to trims a trailing slash.
        loop ((out.len() > 0) && (out.toString()[out.len() - 1] == '/')) {
            local trimmed: String = String.new(out.toString());
            out.clear();
            loop (local i: int = 0; i < (trimmed.length - 1); i = i + 1) {
                out.appendChar(trimmed.data[i]);
            }
            trimmed.destroy();
        }
    }

    frame assertHeader(this: *TestResponse, name: string, value: string) ret *TestResponse {
        local actual: string = this.header(name);
        if (actual == nullptr) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Header [");
            message.append(name);
            message.append("] not present on response.");
            this.fail(&message);
        }
        if ((value != nullptr) && (strcmp(actual, value) != 0)) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Header [");
            message.append(name);
            message.append("] was found, but value [");
            message.append(actual);
            message.append("] does not match [");
            message.append(value);
            message.append("].");
            this.fail(&message);
        }
        return this;
    }

    frame assertHeaderMissing(this: *TestResponse, name: string) ret *TestResponse {
        if (this.header(name) != nullptr) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Unexpected header [");
            message.append(name);
            message.append("] is present on response.");
            this.fail(&message);
        }
        return this;
    }

    frame assertContent(this: *TestResponse, value: string) ret *TestResponse {
        if (strcmp(this.content(), value) != 0) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Failed asserting that two strings are identical.\nExpected: '");
            message.append(value);
            message.append("'\nActual: '");
            message.append(this.content());
            message.append("'");
            this.fail(&message);
        }
        return this;
    }

    frame failContains(this: *TestResponse, haystack: string, needle: string, negated: bool) {
        local message: StringBuilder = StringBuilder.new(128);
        message.append("Failed asserting that '");
        message.append(haystack);
        if (negated) {
            message.append("' does not contain \"");
        } else {
            message.append("' contains \"");
        }
        message.append(needle);
        message.append("\".");
        this.fail(&message);
    }

    frame checkSee(this: *TestResponse, value: string, escape: bool, text: bool, negated: bool) {
        local needle: StringBuilder = StringBuilder.new(64);
        local needleOwner: *StringBuilder = &needle;
        defer needleOwner.destroy();
        if (escape) {
            appendEscaped(&needle, value);
        } else {
            needle.append(value);
        }
        local haystack: StringBuilder = StringBuilder.new(256);
        local haystackOwner: *StringBuilder = &haystack;
        defer haystackOwner.destroy();
        if (text) {
            appendStripped(&haystack, this.content());
        } else {
            haystack.append(this.content());
        }
        local found: bool = strstr(haystack.toString(), needle.toString()) != nullptr;
        if (found == negated) {
            this.failContains(haystack.toString(), needle.toString(), negated);
        }
    }

    # assertSee($value): the escaped value appears in the content.
    frame assertSee(this: *TestResponse, value: string) ret *TestResponse {
        this.checkSee(value, true, false, false);
        return this;
    }

    frame assertSeeHtml(this: *TestResponse, value: string) ret *TestResponse {
        this.checkSee(value, false, false, false);
        return this;
    }

    frame assertDontSee(this: *TestResponse, value: string) ret *TestResponse {
        this.checkSee(value, true, false, true);
        return this;
    }

    frame assertDontSeeHtml(this: *TestResponse, value: string) ret *TestResponse {
        this.checkSee(value, false, false, true);
        return this;
    }

    # assertSeeText($value): the escaped value in the content without tags.
    frame assertSeeText(this: *TestResponse, value: string) ret *TestResponse {
        this.checkSee(value, true, true, false);
        return this;
    }

    frame assertDontSeeText(this: *TestResponse, value: string) ret *TestResponse {
        this.checkSee(value, true, true, true);
        return this;
    }

    # assertSeeInOrder($values): each escaped value after the previous one.
    frame assertSeeInOrder(this: *TestResponse, values: *Array<string>) ret *TestResponse {
        local at: string = this.content();
        loop (local i: int = 0; i < values.len(); i = i + 1) {
            local needle: StringBuilder = StringBuilder.new(64);
            appendEscaped(&needle, values.get(i));
            local found: string = strstr(at, needle.toString());
            if (found == nullptr) {
                local message: StringBuilder = StringBuilder.new(128);
                message.append("Failed asserting that '");
                message.append(this.content());
                message.append("' contains \"");
                message.append(needle.toString());
                message.append("\" in specified order.");
                needle.destroy();
                this.fail(&message);
            }
            at = cast<string>(cast<*u8>(found) + needle.len());
            needle.destroy();
        }
        return this;
    }

    frame decoded(this: *TestResponse) ret *JsonValue {
        local value: *JsonValue = this.json(nullptr);
        if (value == nullptr) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Invalid JSON was returned from the route.");
            this.fail(&message);
        }
        return value;
    }

    frame parseExpected(json: string) ret *JsonValue {
        local expected: *JsonValue = Json.parse(json);
        if (expected == nullptr) {
            throw "The expected JSON is invalid";
        }
        return expected;
    }

    # assertJson($data): the response JSON contains `json` (a subset).
    frame assertJson(this: *TestResponse, json: string) ret *TestResponse {
        local actual: *JsonValue = this.decoded();
        local expected: *JsonValue = TestResponse.parseExpected(json);
        local ok: bool = jsonSubset(expected, actual);
        if (!ok) {
            local message: StringBuilder = StringBuilder.new(128);
            message.append("Unable to find JSON: \n\n[");
            appendCanonical(&message, expected);
            message.append("]\n\nwithin response JSON:\n\n[");
            appendCanonical(&message, actual);
            message.append("].\n\n");
            expected.destroy();
            this.fail(&message);
        }
        expected.destroy();
        return this;
    }

    # assertJson(fn (AssertableJson $json) => ...): `callback` asserts on
    # the response JSON fluently. For an object, every top-level property
    # must be touched unless the callback calls etc().
    frame assertJsonWith(this: *TestResponse, callback: Lambda<void>(*AssertableJson)) ret *TestResponse {
        local root: *JsonValue = this.decoded();
        local scope: AssertableJson = AssertableJson.scoped(root, "", this);
        local scopeOwner: *AssertableJson = &scope;
        defer scopeOwner.destroy();
        callback(&scope);
        if (root.isObject()) {
            scope.interacted();
        }
        return this;
    }

    # assertExactJson($data): the same JSON, ignoring object key order.
    frame assertExactJson(this: *TestResponse, json: string) ret *TestResponse {
        local actual: *JsonValue = this.decoded();
        local expected: *JsonValue = TestResponse.parseExpected(json);
        local left: String = canonicalText(expected);
        local right: String = canonicalText(actual);
        expected.destroy();
        local same: bool = strcmp(left.data, right.data) == 0;
        if (!same) {
            local message: StringBuilder = StringBuilder.new(128);
            message.append("Failed asserting that two strings are equal.\nExpected: '");
            message.append(left.data);
            message.append("'\nActual: '");
            message.append(right.data);
            message.append("'");
            left.destroy();
            right.destroy();
            this.fail(&message);
        }
        left.destroy();
        right.destroy();
        return this;
    }

    # PHPUnit's export of a value in assertSame messages.
    frame appendExported(out: *StringBuilder, value: *JsonValue) {
        if ((value != nullptr) && value.isString()) {
            out.appendChar('\'');
            out.append(value.asString(nullptr));
            out.appendChar('\'');
        } else {
            appendCanonical(out, value);
        }
    }

    # assertJsonPath($path, $expect): the value at the dotted path is
    # identical to `json`.
    frame assertJsonPath(this: *TestResponse, path: string, json: string) ret *TestResponse {
        this.decoded();
        local actual: *JsonValue = this.json(path);
        local expected: *JsonValue = TestResponse.parseExpected(json);
        local same: bool = (actual != nullptr) && expected.equals(actual);
        if (!same) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Failed asserting that ");
            TestResponse.appendExported(&message, actual);
            message.append(" is identical to ");
            TestResponse.appendExported(&message, expected);
            message.append(".");
            expected.destroy();
            this.fail(&message);
        }
        expected.destroy();
        return this;
    }

    frame assertJsonMissingPath(this: *TestResponse, path: string) ret *TestResponse {
        this.decoded();
        if (this.json(path) != nullptr) {
            local message: StringBuilder = StringBuilder.new(48);
            message.append("Failed asserting that true is false.");
            this.fail(&message);
        }
        return this;
    }

    # assertJsonCount($count, $key = null): items in the JSON (or at `key`).
    frame assertJsonCount(this: *TestResponse, count: int, key: string) ret *TestResponse {
        local root: *JsonValue = this.decoded();
        local target: *JsonValue = root;
        if (key != nullptr) {
            target = this.json(key);
        }
        local actual: int = -1;
        if ((target != nullptr) && (target.isArray() || target.isObject())) {
            actual = target.len();
        }
        if (actual != count) {
            local message: StringBuilder = StringBuilder.new(80);
            message.append("Failed to assert that the response count matched the expected ");
            message.appendInt(count);
            this.fail(&message);
        }
        return this;
    }

    # jsonSearchStrings: `"key":value` followed by "]", "}" or ",".
    frame fragmentFound(haystack: string, key: string, value: *JsonValue) ret bool {
        local needle: StringBuilder = StringBuilder.new(64);
        appendJsonString(&needle, key);
        needle.appendChar(':');
        appendCanonical(&needle, value);
        local endings: string = "]},";
        local found: bool = false;
        loop (local i: int = 0; (i < 3) && !found; i = i + 1) {
            needle.appendChar(endings[i]);
            found = strstr(haystack, needle.toString()) != nullptr;
            local trimmed: String = String.new(needle.toString());
            needle.clear();
            loop (local k: int = 0; k < (trimmed.length - 1); k = k + 1) {
                needle.appendChar(trimmed.data[k]);
            }
            trimmed.destroy();
        }
        needle.destroy();
        return found;
    }

    # assertJsonFragment($data): each key/value pair of `json` appears
    # somewhere in the response JSON.
    frame assertJsonFragment(this: *TestResponse, json: string) ret *TestResponse {
        local actual: String = canonicalText(this.decoded());
        local actualOwner: *String = &actual;
        defer actualOwner.destroy();
        local expected: *JsonValue = TestResponse.parseExpected(json);
        if (!expected.isObject()) {
            expected.destroy();
            throw "assertJsonFragment expects a JSON object";
        }
        local keys: Array<string> = sortedJsonKeys(expected);
        loop (local i: int = 0; i < keys.len(); i = i + 1) {
            if (!TestResponse.fragmentFound(actual.data, keys.get(i), expected.get(keys.get(i)))) {
                local message: StringBuilder = StringBuilder.new(128);
                message.append("Unable to find JSON fragment: \n\n[{");
                appendJsonString(&message, keys.get(i));
                message.appendChar(':');
                appendCanonical(&message, expected.get(keys.get(i)));
                message.append("}]\n\nwithin\n\n[");
                message.append(actual.data);
                message.append("].");
                keys.destroy();
                expected.destroy();
                this.fail(&message);
            }
        }
        keys.destroy();
        expected.destroy();
        return this;
    }

    # assertJsonMissing($data): fails only when every pair is present.
    frame assertJsonMissing(this: *TestResponse, json: string) ret *TestResponse {
        local actual: String = canonicalText(this.decoded());
        local actualOwner: *String = &actual;
        defer actualOwner.destroy();
        local expected: *JsonValue = TestResponse.parseExpected(json);
        if (!expected.isObject()) {
            expected.destroy();
            throw "assertJsonMissing expects a JSON object";
        }
        local keys: Array<string> = sortedJsonKeys(expected);
        local allFound: bool = true;
        loop (local i: int = 0; i < keys.len(); i = i + 1) {
            if (!TestResponse.fragmentFound(actual.data, keys.get(i), expected.get(keys.get(i)))) {
                allFound = false;
            }
        }
        keys.destroy();
        if (allFound) {
            local message: StringBuilder = StringBuilder.new(128);
            message.append("Found unexpected JSON fragment: \n\n[");
            appendCanonical(&message, expected);
            message.append("]\n\nwithin\n\n[");
            message.append(actual.data);
            message.append("].");
            expected.destroy();
            this.fail(&message);
        }
        expected.destroy();
        return this;
    }

    # assertJsonStructure($structure): names in a list must exist, an
    # object maps names to nested structures, and "*" applies the nested
    # structure to every item.
    frame assertJsonStructure(this: *TestResponse, structure: string) ret *TestResponse {
        local actual: *JsonValue = this.decoded();
        local expected: *JsonValue = TestResponse.parseExpected(structure);
        local missing: StringBuilder = StringBuilder.new(32);
        local ok: bool = TestResponse.structureMatches(expected, actual, &missing);
        expected.destroy();
        if (!ok) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Failed asserting that an array has the key '");
            message.append(missing.toString());
            message.append("'.");
            missing.destroy();
            this.fail(&message);
        }
        missing.destroy();
        return this;
    }

    frame structureMatches(structure: *JsonValue, actual: *JsonValue, missing: *StringBuilder) ret bool {
        loop (local i: int = 0; i < structure.len(); i = i + 1) {
            local name: string = nullptr;
            local nested: *JsonValue = nullptr;
            if (structure.isObject()) {
                name = structure.keyAt(i);
                nested = structure.at(i);
            } else if (structure.at(i).isString()) {
                name = structure.at(i).asString(nullptr);
            } else {
                throw "A JSON structure lists names or maps them to structures";
            }
            if (strcmp(name, "*") == 0) {
                if ((actual == nullptr) || !(actual.isArray() || actual.isObject())) {
                    missing.clear();
                    missing.append("*");
                    return false;
                }
                loop (local k: int = 0; k < actual.len(); k = k + 1) {
                    if ((nested != nullptr) && !TestResponse.structureMatches(nested, actual.at(k), missing)) {
                        return false;
                    }
                }
                continue;
            }
            if ((actual == nullptr) || !actual.isObject() || !actual.has(name)) {
                missing.clear();
                missing.append(name);
                return false;
            }
            if ((nested != nullptr) && !TestResponse.structureMatches(nested, actual.get(name), missing)) {
                return false;
            }
        }
        return true;
    }

    # assertJsonValidationErrorFor($key): a validation error for `key`
    # under "errors".
    frame assertJsonValidationErrorFor(this: *TestResponse, key: string) ret *TestResponse {
        local errors: *JsonValue = nullptr;
        if (this.json(nullptr) != nullptr) {
            errors = this.json("errors");
        }
        if ((errors == nullptr) || !errors.isObject() || !errors.has(key)) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Failed to find a validation error in the response for key: '");
            message.append(key);
            message.append("'");
            if ((errors != nullptr) && errors.isObject()) {
                message.append("\n\nResponse has the following JSON validation errors:\n\n");
                appendCanonical(&message, errors);
                message.append("\n");
            } else {
                message.append("\n\nResponse does not have JSON validation errors.");
            }
            this.fail(&message);
        }
        return this;
    }

    frame assertJsonMissingValidationErrors(this: *TestResponse, key: string) ret *TestResponse {
        local errors: *JsonValue = nullptr;
        if (this.json(nullptr) != nullptr) {
            errors = this.json("errors");
        }
        if ((errors != nullptr) && errors.isObject() && errors.has(key)) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Found unexpected validation error for key: '");
            message.append(key);
            message.append("'");
            this.fail(&message);
        }
        return this;
    }

    # A JSON response (by Content-Type), whose validation errors are in
    # the body rather than the session.
    frame isJson(this: *TestResponse) ret bool {
        local kind: string = this.header("Content-Type");
        return (kind != nullptr) && (strstr(kind, "json") != nullptr);
    }

    # assertInvalid($key): a validation error for `key` in the JSON body,
    # or for other responses in the session's errors.
    frame assertInvalid(this: *TestResponse, key: string) ret *TestResponse {
        if (this.isJson() || !this.hasSessions) {
            return this.assertJsonValidationErrorFor(key);
        }
        return this.assertSessionHasErrors(key);
    }

    frame assertValid(this: *TestResponse, key: string) ret *TestResponse {
        if (this.isJson() || !this.hasSessions) {
            return this.assertJsonMissingValidationErrors(key);
        }
        return this.assertSessionDoesntHaveErrors(key);
    }

    # The value of `key` in the session after the request (owned by the
    # caller), or None.
    frame session(this: *TestResponse, key: string) ret Option<String> {
        if (!this.hasSessions) {
            throw "Session assertions require the client's withSessionStore()";
        }
        if (this.sessionToken.data == nullptr) {
            return Option<String>.None;
        }
        local peek: Lambda<Option<String>>(string, string) = this.sessions.peek;
        return peek(this.sessionToken.data, key);
    }

    frame failSessionKey(this: *TestResponse, key: string) {
        local message: StringBuilder = StringBuilder.new(64);
        message.append("Session is missing expected key [");
        message.append(key);
        message.append("].");
        this.fail(&message);
    }

    # assertSessionHas($key, $value = null).
    frame assertSessionHas(this: *TestResponse, key: string, value: string) ret *TestResponse {
        local found: Option<String> = this.session(key);
        if (!found.isSome()) {
            this.failSessionKey(key);
        }
        local actual: String = found.unwrap();
        local actualOwner: *String = &actual;
        defer actualOwner.destroy();
        if ((value != nullptr) && (strcmp(actual.data, value) != 0)) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Failed asserting that two strings are equal.\nExpected: '");
            message.append(value);
            message.append("'\nActual: '");
            message.append(actual.data);
            message.append("'");
            this.fail(&message);
        }
        return this;
    }

    frame assertSessionMissing(this: *TestResponse, key: string) ret *TestResponse {
        local found: Option<String> = this.session(key);
        if (found.isSome()) {
            local actual: String = found.unwrap();
            actual.destroy();
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Session has unexpected key [");
            message.append(key);
            message.append("].");
            this.fail(&message);
        }
        return this;
    }

    # assertSessionHasInput($key, $value = null): old input flashed for the
    # next request.
    frame assertSessionHasInput(this: *TestResponse, field: string, value: string) ret *TestResponse {
        local key: StringBuilder = StringBuilder.new(32);
        key.append("_old_input.");
        key.append(field);
        local found: Option<String> = this.session(key.toString());
        key.destroy();
        if (!found.isSome()) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Session is missing expected key [");
            message.append(field);
            message.append("].");
            this.fail(&message);
        }
        local actual: String = found.unwrap();
        local actualOwner: *String = &actual;
        defer actualOwner.destroy();
        if ((value != nullptr) && (strcmp(actual.data, value) != 0)) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Failed asserting that two strings are equal.\nExpected: '");
            message.append(value);
            message.append("'\nActual: '");
            message.append(actual.data);
            message.append("'");
            this.fail(&message);
        }
        return this;
    }

    # The session's validation errors (an object of field => messages),
    # or null; the caller destroys it.
    frame sessionErrors(this: *TestResponse) ret *JsonValue {
        local found: Option<String> = this.session("errors");
        if (!found.isSome()) {
            return nullptr;
        }
        local text: String = found.unwrap();
        local parsed: *JsonValue = Json.parse(text.data);
        text.destroy();
        if (parsed == nullptr) {
            return nullptr;
        }
        # ValidationRedirect flashes the 422 body, {"errors":{field: message}}.
        local errors: *JsonValue = parsed.get("errors");
        if ((errors == nullptr) || !errors.isObject()) {
            parsed.destroy();
            return nullptr;
        }
        local copy: *JsonValue = errors.clone();
        parsed.destroy();
        return copy;
    }

    # assertSessionHasErrors($key): a validation error for `key`.
    frame assertSessionHasErrors(this: *TestResponse, key: string) ret *TestResponse {
        local errors: *JsonValue = this.sessionErrors();
        if (errors == nullptr) {
            this.failSessionKey("errors");
        }
        local found: bool = errors.has(key);
        errors.destroy();
        if (!found) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Session missing error: ");
            message.append(key);
            this.fail(&message);
        }
        return this;
    }

    frame assertSessionDoesntHaveErrors(this: *TestResponse, key: string) ret *TestResponse {
        local errors: *JsonValue = this.sessionErrors();
        if (errors == nullptr) {
            return this;
        }
        local found: bool = errors.has(key);
        errors.destroy();
        if (found) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Session has unexpected error: ");
            message.append(key);
            this.fail(&message);
        }
        return this;
    }

    # assertSessionHasNoErrors(): no validation errors at all.
    frame assertSessionHasNoErrors(this: *TestResponse) ret *TestResponse {
        local errors: *JsonValue = this.sessionErrors();
        if (errors == nullptr) {
            return this;
        }
        local message: StringBuilder = StringBuilder.new(96);
        message.append("Session has unexpected errors: \n\n");
        appendCanonical(&message, errors);
        errors.destroy();
        this.fail(&message);
        return this;
    }

    # The raw value of a Set-Cookie for `name`, or None.
    frame rawCookie(this: *TestResponse, name: string) ret Option<String> {
        local values: Array<string> = this.response.inner.headers.getAll("set-cookie");
        local length: ulong = strlen(name);
        local found: Option<String> = Option<String>.None;
        loop (local i: int = 0; i < values.len(); i = i + 1) {
            local header: string = values.get(i);
            if ((strncmp(header, name, length) == 0) && (header[length] == '=')) {
                local value: StringBuilder = StringBuilder.new(64);
                loop (local k: ulong = length + 1; (header[k] != 0) && (header[k] != ';'); k = k + 1) {
                    value.appendChar(header[k]);
                }
                found = Option<String>.Some(String.new(value.toString()));
                value.destroy();
            }
        }
        values.destroy();
        return found;
    }

    # The cookie's value, decrypted when the client has an encrypter (and
    # `encrypted` is true); None when it is missing or does not decrypt.
    frame cookieValue(this: *TestResponse, name: string, encrypted: bool) ret Option<String> {
        local raw: Option<String> = this.rawCookie(name);
        if (!raw.isSome() || !encrypted || (this.encrypter == nullptr)) {
            return raw;
        }
        local sealed: String = raw.unwrap();
        local plain: Option<String> = this.encrypter.decryptCookie(name, sealed.data);
        sealed.destroy();
        return plain;
    }

    frame checkCookie(this: *TestResponse, name: string, value: string, encrypted: bool) {
        local actual: Option<String> = this.cookieValue(name, encrypted);
        if (!actual.isSome()) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Cookie [");
            message.append(name);
            message.append("] not present on response.");
            this.fail(&message);
        }
        local text: String = actual.unwrap();
        local textOwner: *String = &text;
        defer textOwner.destroy();
        if ((value != nullptr) && (strcmp(text.data, value) != 0)) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Cookie [");
            message.append(name);
            message.append("] was found, but value [");
            message.append(text.data);
            message.append("] does not match [");
            message.append(value);
            message.append("].");
            this.fail(&message);
        }
    }

    # assertCookie($name, $value = null): decrypted when the client has an
    # encrypter.
    frame assertCookie(this: *TestResponse, name: string, value: string) ret *TestResponse {
        this.checkCookie(name, value, true);
        return this;
    }

    frame assertPlainCookie(this: *TestResponse, name: string, value: string) ret *TestResponse {
        this.checkCookie(name, value, false);
        return this;
    }

    frame assertCookieMissing(this: *TestResponse, name: string) ret *TestResponse {
        local raw: Option<String> = this.rawCookie(name);
        if (raw.isSome()) {
            local text: String = raw.unwrap();
            text.destroy();
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Cookie [");
            message.append(name);
            message.append("] is present on response.");
            this.fail(&message);
        }
        return this;
    }

    # assertDownload($filename = null): a Content-Disposition attachment,
    # with that file name when given.
    frame assertDownload(this: *TestResponse, filename: string) ret *TestResponse {
        local disposition: string = this.header("Content-Disposition");
        if ((disposition == nullptr) || (strncasecmp(disposition, "attachment", 10) != 0)) {
            local message: StringBuilder = StringBuilder.new(48);
            message.append("Response does not offer a file download.");
            this.fail(&message);
        }
        if (filename != nullptr) {
            local quoted: StringBuilder = StringBuilder.new(64);
            quoted.append("filename=\"");
            quoted.append(filename);
            quoted.append("\"");
            local plain: StringBuilder = StringBuilder.new(64);
            plain.append("filename=");
            plain.append(filename);
            local found: bool = (strstr(disposition, quoted.toString()) != nullptr) || (strstr(disposition, plain.toString()) != nullptr);
            quoted.destroy();
            plain.destroy();
            if (!found) {
                local message: StringBuilder = StringBuilder.new(80);
                message.append("Expected file [");
                message.append(filename);
                message.append("] is not present in Content-Disposition header.");
                this.fail(&message);
            }
        }
        return this;
    }
}
