# Laravel's URL generator for named routes: route() URLs with extra
# parameters as a query string, and signed URLs (URL::signedRoute,
# URL::temporarySignedRoute) with their validation and the `signed`
# middleware (ValidateSignature).

import [Request], [Response] from "bpl-express";
import configText, configTextOr from "./src/config_store.bpl";
import [Routes], [RouteInfo], [MiddlewareNext], [MiddlewareArguments] from "./src/routes.bpl";
import prefersJson from "./src/responses.bpl";
import [Array] from "std/array.bpl";
import [Hmac] from "std/hmac.bpl";
import [Map] from "std/map.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, strcmp, strlen from "std/c.bpl";

extern time(out: *long) ret long;

export [UrlGenerator];

frame urlSystemClock() ret long {
    return time(nullptr);
}

frame urlUnreserved(ch: char) ret bool {
    return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '-') || (ch == '.') || (ch == '_') || (ch == '~');
}

# rawurlencode (RFC 3986), as http_build_query with PHP_QUERY_RFC3986.
frame rawUrlEncode(out: *StringBuilder, value: string) {
    local digits: string = "0123456789ABCDEF";
    loop (local i: int = 0; value[i] != 0; i = i + 1) {
        local ch: char = value[i];
        if (urlUnreserved(ch)) {
            out.appendChar(ch);
        } else {
            local byte: int = cast<int>(cast<u8>(ch));
            out.appendChar('%');
            out.appendChar(digits[byte >> 4]);
            out.appendChar(digits[byte & 15]);
        }
    }
}

# A route parameter: rawurlencode, then the characters Laravel's
# RouteUrlGenerator leaves readable (except "/", "?", "#" and "%", which
# would change the URL's structure). A catch-all parameter (`spans`) also
# keeps "/".
frame encodeSegment(out: *StringBuilder, value: string, spans: bool) {
    if ((value == nullptr) || (value[0] == 0)) {
        throw "Missing required parameter for route";
    }
    local digits: string = "0123456789ABCDEF";
    loop (local i: int = 0; value[i] != 0; i = i + 1) {
        local ch: char = value[i];
        local keep: bool = urlUnreserved(ch) || (spans && (ch == '/')) || (ch == '@') || (ch == ':') || (ch == ';') || (ch == ',') || (ch == '=') || (ch == '+') || (ch == '!') || (ch == '*') || (ch == '|') || (ch == '&');
        if (keep) {
            out.appendChar(ch);
        } else {
            local byte: int = cast<int>(cast<u8>(ch));
            out.appendChar('%');
            out.appendChar(digits[byte >> 4]);
            out.appendChar(digits[byte & 15]);
        }
    }
}

# Keys in byte order (PHP's ksort on string keys).
frame sortedKeys(parameters: *Map<string, string>) ret Array<string> {
    local keys: Array<string> = Array<string>.new(4);
    if (parameters == nullptr) {
        return keys;
    }
    local all: Array<string> = parameters.keys();
    loop (local i: int = 0; i < all.len(); i = i + 1) {
        local key: string = all.get(i);
        local position: int = keys.len();
        keys.push(key);
        loop ((position > 0) && (strcmp(keys.get(position - 1), key) > 0)) {
            keys.set(position, keys.get(position - 1));
            position = position - 1;
        }
        keys.set(position, key);
    }
    all.destroy();
    return keys;
}

# hash_equals: compares every byte of two equal-length strings.
frame sameText(left: string, right: string) ret bool {
    local length: ulong = strlen(left);
    if (length != strlen(right)) {
        return false;
    }
    return Hmac.equal(cast<*u8>(left), cast<*u8>(right), cast<long>(length));
}

frame decimalValue(text: string) ret long {
    local value: long = 0;
    loop (local i: int = 0; (text[i] >= '0') && (text[i] <= '9'); i = i + 1) {
        value = (value * 10) + cast<long>(text[i] - '0');
    }
    return value;
}

# Illuminate\Routing\UrlGenerator for the routes it borrows. Absolute URLs
# start with the root (APP_URL by default; useRequestRoot takes it from a
# request). Signatures are HMAC-SHA256 under the application key as
# configured, "base64:" prefix included; previous keys still validate.
struct UrlGenerator {
    routes: *Routes,
    root: String,
    keys: Array<String>,
    clock: Func<long>(),

    frame new(routes: *Routes, root: string, key: string) ret UrlGenerator {
        if ((routes == nullptr) || (root == nullptr)) {
            throw "A URL generator needs routes and a root URL";
        }
        local generator: UrlGenerator = UrlGenerator { routes: routes, root: String.new(""), keys: Array<String>.new(1), clock: urlSystemClock };
        generator.forceRootUrl(root);
        if ((key != nullptr) && (key[0] != 0)) {
            generator.keys.push(String.new(key));
        }
        return generator;
    }

    # The root from APP_URL (http://localhost) and the keys from APP_KEY
    # and the comma-separated APP_PREVIOUS_KEYS.
    frame fromEnvironment(routes: *Routes) ret UrlGenerator {
        local generator: UrlGenerator = UrlGenerator.new(routes, configTextOr("app.url", "APP_URL", "http://localhost"), configText("app.key", "APP_KEY"));
        local previous: string = configText("app.previous_keys", "APP_PREVIOUS_KEYS");
        if (previous != nullptr) {
            local key: StringBuilder = StringBuilder.new(64);
            loop (local i: int = 0; ; i = i + 1) {
                if ((previous[i] == ',') || (previous[i] == 0)) {
                    if (key.len() > 0) {
                        generator.keys.push(String.new(key.toString()));
                    }
                    key.clear();
                    if (previous[i] == 0) {
                        break;
                    }
                } else if (previous[i] != ' ') {
                    key.appendChar(previous[i]);
                }
            }
            key.destroy();
        }
        return generator;
    }

    frame destroy(this: *UrlGenerator) {
        this.root.destroy();
        loop (local i: int = 0; i < this.keys.len(); i = i + 1) {
            this.keys.getRef(i).destroy();
        }
        this.keys.destroy();
    }

    frame useClock(this: *UrlGenerator, clock: Func<long>()) {
        this.clock = clock;
    }

    # URL::forceRootUrl: the scheme and host of absolute URLs (a trailing
    # slash is dropped).
    frame forceRootUrl(this: *UrlGenerator, root: string) {
        local length: int = cast<int>(strlen(root));
        loop ((length > 0) && (root[length - 1] == '/')) {
            length = length - 1;
        }
        local out: StringBuilder = StringBuilder.new(length + 1);
        loop (local i: int = 0; i < length; i = i + 1) {
            out.appendChar(root[i]);
        }
        this.root.destroy();
        this.root = String.new(out.toString());
        out.destroy();
    }

    # The request's scheme and host, as Laravel's generator uses during a
    # request ("http" unless the request says otherwise).
    frame useRequestRoot(this: *UrlGenerator, req: *Request) {
        local root: String = UrlGenerator.requestRoot(req);
        this.forceRootUrl(root.data);
        root.destroy();
    }

    frame requestRoot(req: *Request) ret String {
        local out: StringBuilder = StringBuilder.new(64);
        out.append("http://");
        out.append(req.header("host").unwrapOr("localhost"));
        local root: String = String.new(out.toString());
        out.destroy();
        return root;
    }

    frame pattern(this: *UrlGenerator, name: string) ret string {
        local info: RouteInfo = this.lookup(name);
        return info.pattern;
    }

    frame lookup(this: *UrlGenerator, name: string) ret RouteInfo {
        if (name == nullptr) {
            throw "Missing route name";
        }
        loop (local i: int = 0; i < this.routes.count(); i = i + 1) {
            local info: RouteInfo = this.routes.info(i);
            if (strcmp(info.name, name) == 0) {
                return info;
            }
        }
        local message: StringBuilder = StringBuilder.new(64);
        message.append("Route [");
        message.append(name);
        message.append("] not defined.");
        local text: String = String.new(message.toString());
        message.destroy();
        throw text.data;
    }

    # route($name, $parameters, $absolute): the route's path with its
    # {placeholders} filled from `parameters`; the others become the query
    # string, sorted by key. `trailing` (or null) is appended to the
    # query as the last parameter, already encoded.
    frame build(this: *UrlGenerator, name: string, parameters: *Map<string, string>, absolute: bool, trailing: string) ret String {
        local info: RouteInfo = this.lookup(name);
        local pattern: string = info.pattern;
        local out: StringBuilder = StringBuilder.new(96);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        local used: Array<String> = Array<String>.new(2);
        local usedOwner: *Array<String> = &used;
        defer {
            loop (local u: int = 0; u < usedOwner.len(); u = u + 1) {
                usedOwner.getRef(u).destroy();
            }
            usedOwner.destroy();
        }
        local key: StringBuilder = StringBuilder.new(16);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        if (absolute) {
            out.append(this.root.data);
        }
        local path: StringBuilder = StringBuilder.new(64);
        local pathOwner: *StringBuilder = &path;
        defer pathOwner.destroy();
        loop (local i: int = 0; pattern[i] != 0; i = i + 1) {
            if (pattern[i] != '{') {
                path.appendChar(pattern[i]);
                continue;
            }
            key.clear();
            i = i + 1;
            loop ((pattern[i] != '}') && (pattern[i] != '?') && (pattern[i] != 0)) {
                key.appendChar(pattern[i]);
                i = i + 1;
            }
            local optional: bool = pattern[i] == '?';
            if (optional) {
                i = i + 1;
            }
            local value: string = nullptr;
            if (parameters != nullptr) {
                value = parameters.get(key.toString()).unwrapOr(nullptr);
            }
            # An omitted optional parameter drops its segment (Laravel
            # removes the placeholder and collapses the slashes).
            if (optional && ((value == nullptr) || (value[0] == 0))) {
                if (value != nullptr) {
                    used.push(String.new(key.toString()));
                }
                path.truncate(path.len() - 1);
                continue;
            }
            if (value == nullptr) {
                local message: StringBuilder = StringBuilder.new(96);
                message.append("Missing required parameter for [Route: ");
                message.append(name);
                message.append("] [URI: ");
                message.append(pattern);
                message.append("] [Missing parameter: ");
                message.append(key.toString());
                message.append("].");
                local text: String = String.new(message.toString());
                message.destroy();
                throw text.data;
            }
            encodeSegment(&path, value, (info.catchAll != nullptr) && (strcmp(info.catchAll, key.toString()) == 0));
            used.push(String.new(key.toString()));
        }
        # UrlGenerator::format: no trailing slash on an absolute URL.
        local text: string = path.toString();
        if (!absolute || (strcmp(text, "/") != 0)) {
            out.append(text);
        }
        local keys: Array<string> = sortedKeys(parameters);
        local first: bool = true;
        loop (local i: int = 0; i < keys.len(); i = i + 1) {
            local name: string = keys.get(i);
            local taken: bool = false;
            loop (local u: int = 0; u < used.len(); u = u + 1) {
                if (strcmp(used.getRef(u).data, name) == 0) {
                    taken = true;
                }
            }
            if (taken) {
                continue;
            }
            if (first) {
                out.appendChar('?');
            } else {
                out.appendChar('&');
            }
            first = false;
            rawUrlEncode(&out, name);
            out.appendChar('=');
            rawUrlEncode(&out, parameters.get(name).unwrapOr(""));
        }
        keys.destroy();
        if (trailing != nullptr) {
            if (first) {
                out.appendChar('?');
            } else {
                out.appendChar('&');
            }
            out.append(trailing);
        }
        return String.new(out.toString());
    }

    frame route(this: *UrlGenerator, name: string, parameters: *Map<string, string>, absolute: bool) ret String {
        return this.build(name, parameters, absolute, nullptr);
    }

    # URL::signedRoute: the route URL with `signature`, the HMAC-SHA256 of
    # the URL (with any `expires`) under the current key. `expiresIn` is
    # seconds from now, or 0 for a URL that never expires.
    frame signedRoute(this: *UrlGenerator, name: string, parameters: *Map<string, string>, expiresIn: long, absolute: bool) ret String {
        if (this.keys.len() == 0) {
            throw "No application encryption key has been specified.";
        }
        local owned: Map<string, string> = Map<string, string>.new();
        local ownedOwner: *Map<string, string> = &owned;
        defer ownedOwner.destroy();
        if (parameters != nullptr) {
            if (parameters.get("signature").isSome()) {
                throw "\"Signature\" is a reserved parameter when generating signed routes. Please rename your route parameter.";
            }
            if (parameters.get("expires").isSome()) {
                throw "\"Expires\" is a reserved parameter when generating signed routes. Please rename your route parameter.";
            }
            local keys: Array<string> = parameters.keys();
            loop (local i: int = 0; i < keys.len(); i = i + 1) {
                owned.set(keys.get(i), parameters.get(keys.get(i)).unwrapOr(""));
            }
            keys.destroy();
        }
        local expires: StringBuilder = StringBuilder.new(16);
        local expiresOwner: *StringBuilder = &expires;
        defer expiresOwner.destroy();
        if (expiresIn > 0) {
            expires.appendLong(this.clock() + expiresIn);
            owned.set("expires", expires.toString());
        }
        local unsigned: String = this.build(name, &owned, absolute, nullptr);
        local signature: string = Hmac.hex(this.keys.getRef(0).data, unsigned.data);
        unsigned.destroy();
        if (signature == nullptr) {
            throw "Out of memory";
        }
        local trailing: StringBuilder = StringBuilder.new(80);
        trailing.append("signature=");
        trailing.append(signature);
        free(cast<*void>(signature));
        local url: String = this.build(name, &owned, absolute, trailing.toString());
        trailing.destroy();
        return url;
    }

    # URL::temporarySignedRoute: a signed URL that expires `seconds` from
    # now.
    frame temporarySignedRoute(this: *UrlGenerator, name: string, seconds: long, parameters: *Map<string, string>, absolute: bool) ret String {
        if (seconds <= 0) {
            throw "A temporary signed route needs an expiration in the future";
        }
        return this.signedRoute(name, parameters, seconds, absolute);
    }

    # $request->hasValidSignature(): a correct signature that has not
    # expired.
    frame hasValidSignature(this: *UrlGenerator, req: *Request) ret bool {
        return this.hasValidSignatureWhileIgnoring(req, nullptr, true);
    }

    frame hasValidRelativeSignature(this: *UrlGenerator, req: *Request) ret bool {
        return this.hasValidSignatureWhileIgnoring(req, nullptr, false);
    }

    # The query parameters named in `ignore` are left out of the signed
    # URL, as hasValidSignatureWhileIgnoring does.
    frame hasValidSignatureWhileIgnoring(this: *UrlGenerator, req: *Request, ignore: *Array<string>, absolute: bool) ret bool {
        return this.hasCorrectSignature(req, absolute, ignore) && this.signatureHasNotExpired(req);
    }

    # UrlGenerator::hasCorrectSignature: the request URL (absolute, or "/"
    # and its trimmed path) plus its raw query string without `signature`
    # and the ignored parameters, under any of the keys.
    frame hasCorrectSignature(this: *UrlGenerator, req: *Request, absolute: bool, ignore: *Array<string>) ret bool {
        local target: string = req.target;
        if (target == nullptr) {
            return false;
        }
        local query: int = 0;
        loop ((target[query] != 0) && (target[query] != '?')) {
            query = query + 1;
        }
        local original: StringBuilder = StringBuilder.new(128);
        local originalOwner: *StringBuilder = &original;
        defer originalOwner.destroy();
        local start: int = 0;
        local end: int = query;
        loop ((start < end) && (target[start] == '/')) {
            start = start + 1;
        }
        loop ((end > start) && (target[end - 1] == '/')) {
            end = end - 1;
        }
        if (absolute) {
            # Request::url(): the root and path without a trailing slash.
            local root: String = UrlGenerator.requestRoot(req);
            original.append(root.data);
            root.destroy();
            if (end > start) {
                original.appendChar('/');
            }
        } else {
            # '/'.$request->path(), where path() is "/" for the root.
            original.appendChar('/');
            if (end == start) {
                original.appendChar('/');
            }
        }
        loop (local i: int = start; i < end; i = i + 1) {
            original.appendChar(target[i]);
        }
        local kept: StringBuilder = StringBuilder.new(64);
        local keptOwner: *StringBuilder = &kept;
        defer keptOwner.destroy();
        if (target[query] == '?') {
            local piece: StringBuilder = StringBuilder.new(32);
            local name: StringBuilder = StringBuilder.new(16);
            local at: int = query + 1;
            loop {
                piece.clear();
                name.clear();
                local seenEquals: bool = false;
                loop ((target[at] != 0) && (target[at] != '&') && (target[at] != '#')) {
                    if (target[at] == '=') {
                        seenEquals = true;
                    }
                    if (!seenEquals) {
                        name.appendChar(target[at]);
                    }
                    piece.appendChar(target[at]);
                    at = at + 1;
                }
                local skip: bool = strcmp(name.toString(), "signature") == 0;
                if ((ignore != nullptr) && !skip) {
                    loop (local k: int = 0; k < ignore.len(); k = k + 1) {
                        if (strcmp(name.toString(), ignore.get(k)) == 0) {
                            skip = true;
                        }
                    }
                }
                if (!skip) {
                    if (kept.len() > 0) {
                        kept.appendChar('&');
                    }
                    kept.append(piece.toString());
                }
                if (target[at] != '&') {
                    break;
                }
                at = at + 1;
            }
            piece.destroy();
            name.destroy();
        }
        if (kept.len() > 0) {
            original.appendChar('?');
            original.append(kept.toString());
        }
        local given: string = req.query.get("signature").unwrapOr("");
        loop (local i: int = 0; i < this.keys.len(); i = i + 1) {
            local expected: string = Hmac.hex(this.keys.getRef(i).data, original.toString());
            if (expected == nullptr) {
                throw "Out of memory";
            }
            local matches: bool = sameText(expected, given);
            free(cast<*void>(expected));
            if (matches) {
                return true;
            }
        }
        return false;
    }

    # UrlGenerator::signatureHasNotExpired: no `expires`, or one not yet
    # passed.
    frame signatureHasNotExpired(this: *UrlGenerator, req: *Request) ret bool {
        local expires: string = req.query.get("expires").unwrapOr(nullptr);
        if ((expires == nullptr) || (expires[0] == 0) || (strcmp(expires, "0") == 0)) {
            return true;
        }
        return this.clock() <= decimalValue(expires);
    }

    # ValidateSignature: alias it with
    # app.aliasParameterizedMiddleware("signed", urls.validateSignature).
    # "signed:relative" checks a relative signature; other arguments name
    # query parameters to ignore. An invalid or expired signature gets
    # InvalidSignatureException's 403 "Invalid signature.".
    frame validateSignature(this: *UrlGenerator, req: *Request, res: *Response, next: MiddlewareNext, args: *MiddlewareArguments) {
        local relative: bool = false;
        local ignore: Array<string> = Array<string>.new(2);
        local ignoreOwner: *Array<string> = &ignore;
        defer ignoreOwner.destroy();
        loop (local i: int = 0; i < args.len(); i = i + 1) {
            if (strcmp(args.get(i), "relative") == 0) {
                relative = true;
            } else {
                ignore.push(args.get(i));
            }
        }
        if (this.hasValidSignatureWhileIgnoring(req, &ignore, !relative)) {
            next();
            return;
        }
        if (prefersJson(req)) {
            res.status(403).json("{\"message\":\"Invalid signature.\"}");
        } else {
            res.status(403).html("Invalid signature.");
        }
    }
}
