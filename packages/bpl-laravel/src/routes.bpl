import [Router], [RouteHandler], [Request], [Response], [HttpMethod], knownHttpMethods from "bpl-express";
import [Regex] from "std/regex.bpl";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [Map] from "std/map.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import malloc, free, strcmp, strncmp, strlen from "std/c.bpl";
import sendRedirect from "./responses.bpl";

export [Routes];
export [RouteGroup];
export [RouteInfo];
export [RouteDefinition];
export [RouteMethods];
export [ApiResourceActions];
export [ResourceForms];
export [PendingResource];
export [Middleware];
export [MiddlewareNext];
export [ParameterizedMiddleware];
export [MiddlewareArguments];
export currentRouteName;
export routeIs;
export routeMissing;
export routeAllowsTrashed;

frame methodFlag(method: HttpMethod) ret uint {
    return match (method) {
        HttpMethod.GET => 1,
        HttpMethod.POST => 2,
        HttpMethod.PUT => 4,
        HttpMethod.PATCH => 8,
        HttpMethod.DELETE => 16,
        HttpMethod.OPTIONS => 32,
        HttpMethod.HEAD => 64,
        HttpMethod.QUERY => 128,
        HttpMethod.UNKNOWN => 0,
    };
}

struct RouteMethods {
    primary: HttpMethod,
    mask: uint,

    frame one(method: HttpMethod) ret RouteMethods {
        local flag: uint = methodFlag(method);
        if (flag == 0) {
            throw "A route requires a known HTTP method";
        }
        return RouteMethods { primary: method, mask: flag };
    }

    frame with(this: RouteMethods, method: HttpMethod) ret RouteMethods {
        local flag: uint = methodFlag(method);
        if (flag == 0) {
            throw "A route requires a known HTTP method";
        }
        return RouteMethods { primary: this.primary, mask: this.mask | flag };
    }

    frame includes(this: RouteMethods, method: HttpMethod) ret bool {
        return (this.mask & methodFlag(method)) != 0;
    }

    frame all() ret RouteMethods {
        return RouteMethods { primary: HttpMethod.GET, mask: 255 };
    }

    frame known() ret HttpMethod[8] {
        return knownHttpMethods();
    }
}

struct RouteInfo {
    method: HttpMethod,
    pattern: string,
    name: string,
    methods: RouteMethods,
    # The last parameter when a where() constraint lets it span several path
    # segments, or nullptr.
    catchAll: string,
}

# A where() constraint: the whole decoded parameter value has to match
# `regex`, compiled from `source`.
struct RouteConstraint {
    name: String,
    source: String,
    regex: Regex,

    frame create(name: string, source: string) ret RouteConstraint {
        if ((name == nullptr) || (name[0] == 0) || (source == nullptr) || (source[0] == 0)) {
            throw "A route constraint requires a parameter name and a pattern";
        }
        local regex: Regex = Regex.compile(source);
        return RouteConstraint { name: String.new(name), source: String.new(source), regex: regex };
    }

    frame copy(this: *RouteConstraint) ret RouteConstraint {
        return RouteConstraint.create(this.name.data, this.source.data);
    }

    frame destroy(this: *RouteConstraint) {
        this.name.destroy();
        this.source.destroy();
        this.regex.destroy();
    }

    # Whether a value containing "/" can match, so the parameter may span
    # several path segments, as Laravel allows with where('path', '.*').
    frame spansSegments(this: *RouteConstraint) ret bool {
        return this.regex.matches("/") || this.regex.matches("a/b") || this.regex.matches("0/0") || this.regex.matches("A/B");
    }
}

frame releaseStrings(strings: *Array<String>) {
    loop (local i: int = 0; i < strings.len(); i = i + 1) {
        strings.getRef(i).destroy();
    }
    strings.destroy();
}

frame releaseConstraints(constraints: *Array<RouteConstraint>) {
    loop (local i: int = 0; i < constraints.len(); i = i + 1) {
        constraints.getRef(i).destroy();
    }
    constraints.destroy();
}

# A RouteGroup.where() constraint, inherited by the group's later routes and
# nested groups. Routes owns every layer.
struct ConstraintLayer {
    parent: *ConstraintLayer,
    constraint: RouteConstraint,
}

# Whether `pattern` has the {name} or optional {name?} parameter.
frame patternHasParameter(pattern: string, name: string) ret bool {
    local length: int = cast<int>(strlen(name));
    loop (local i: int = 0; pattern[i] != 0; i = i + 1) {
        if ((pattern[i] == '{') && (strncmp(&pattern[i + 1], name, cast<long>(length)) == 0)) {
            local after: char = pattern[i + 1 + length];
            if ((after == '}') || ((after == '?') && (pattern[i + 2 + length] == '}'))) {
                return true;
            }
        }
    }
    return false;
}

# Whether {name} or {name?} is the pattern's whole last segment.
frame lastSegmentIs(pattern: string, name: string) ret bool {
    local length: int = cast<int>(strlen(name));
    local total: int = cast<int>(strlen(pattern));
    if ((total > 1) && (pattern[total - 2] == '?')) {
        total = total - 1;
    }
    local start: int = total - length - 3;
    return (start >= 0) && (pattern[start] == '/') && (pattern[start + 1] == '{') && (strncmp(&pattern[start + 2], name, cast<long>(length)) == 0) && (pattern[start + 2 + length] != 0) && (pattern[start + 2 + length] != '/') && ((pattern[start + 2 + length] == '}') || (pattern[start + 2 + length] == '?'));
}

# Appends a parameter value as Laravel's RouteUrlGenerator does:
# rawurlencode, then "/", "@", ":", ";", ",", "=", "+", "!", "*", "|" and
# "&" stay readable.
frame appendRouteValue(out: *StringBuilder, value: string) {
    local digits: string = "0123456789ABCDEF";
    local readable: string = "/@:;,=+!*|&";
    loop (local i: int = 0; value[i] != 0; i = i + 1) {
        local ch: char = value[i];
        local keep: bool = unreserved(ch);
        loop (local k: int = 0; !keep && (readable[k] != 0); k = k + 1) {
            keep = readable[k] == ch;
        }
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

# Route::redirect's RedirectController: the destination with the matched
# route's parameters substituted, sent as a RedirectResponse.
struct RedirectTarget {
    destination: String,
    status: int,

    frame handle(this: *RedirectTarget, req: *Request, res: *Response) {
        local url: StringBuilder = StringBuilder.new(64);
        local urlOwner: *StringBuilder = &url;
        defer urlOwner.destroy();
        local key: StringBuilder = StringBuilder.new(16);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        local text: string = this.destination.data;
        loop (local i: int = 0; text[i] != 0; i = i + 1) {
            if (text[i] != '{') {
                url.appendChar(text[i]);
                continue;
            }
            key.clear();
            i = i + 1;
            loop ((text[i] != '}') && (text[i] != '?')) {
                key.appendChar(text[i]);
                i = i + 1;
            }
            local optional: bool = text[i] == '?';
            if (optional) {
                i = i + 1;
            }
            local value: string = req.getParam(key.toString()).unwrapOr(nullptr);
            if ((value == nullptr) || (value[0] == 0)) {
                if (!optional) {
                    throw "Missing required parameter for the redirect destination";
                }
                if ((url.len() > 0) && (url.toString()[url.len() - 1] == '/')) {
                    url.truncate(url.len() - 1);
                }
                continue;
            }
            appendRouteValue(&url, value);
        }
        if (url.len() == 0) {
            url.appendChar('/');
        }
        sendRedirect(res, url.toString(), this.status);
    }
}

# A Route::defaults() value, used when the request lacks the parameter.
struct RouteDefault {
    name: String,
    value: String,
}

frame regexSpecial(ch: char) ret bool {
    local special: string = "\\.[](){}|*+?^$";
    loop (local i: int = 0; special[i] != 0; i = i + 1) {
        if (special[i] == ch) {
            return true;
        }
    }
    return false;
}

# A regular expression matching exactly one of `values`, each taken
# literally.
frame alternationOf(values: *Array<string>) ret String {
    if ((values == nullptr) || (values.len() == 0)) {
        throw "whereIn requires at least one value";
    }
    local out: StringBuilder = StringBuilder.new(64);
    local outOwner: *StringBuilder = &out;
    defer outOwner.destroy();
    loop (local i: int = 0; i < values.len(); i = i + 1) {
        local value: string = values.get(i);
        if ((value == nullptr) || (value[0] == 0)) {
            throw "whereIn values must be nonempty";
        }
        if (i > 0) {
            out.appendChar('|');
        }
        loop (local c: int = 0; value[c] != 0; c = c + 1) {
            if (regexSpecial(value[c])) {
                out.appendChar('\\');
            }
            out.appendChar(value[c]);
        }
    }
    return String.new(out.toString());
}

global RESOURCE_KIND_WEB: int = 0;
global RESOURCE_KIND_API: int = 1;
global RESOURCE_KIND_SINGLETON: int = 2;
global RESOURCE_KIND_API_SINGLETON: int = 3;
global RESOURCE_ACTION_NAMES: string[7] = ["index", "create", "store", "show", "edit", "update", "destroy"];
global RESOURCE_OPTION_LIMIT: int = 8;
# Router::current(): the RouteEntry whose handler is running (a *RouteEntry).
global CURRENT_ROUTE: *void = nullptr;

struct ApiResourceActions {
    index: RouteHandler,
    store: RouteHandler,
    show: RouteHandler,
    update: RouteHandler,
    destroy: RouteHandler,
}

struct ResourceForms {
    create: RouteHandler,
    edit: RouteHandler,
}

frame unreserved(ch: char) ret bool {
    return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '-') || (ch == '_') || (ch == '.') || (ch == '~');
}

frame dotSegment(value: string) ret bool {
    return (strcmp(value, ".") == 0) || (strcmp(value, "..") == 0);
}

# Appends `text` without its leading and trailing slashes.
frame appendSlashTrimmed(out: *StringBuilder, text: string) {
    if (text == nullptr) {
        return;
    }
    local start: int = 0;
    loop (text[start] == '/') {
        start = start + 1;
    }
    local end: int = start;
    loop (local i: int = start; text[i] != 0; i = i + 1) {
        if (text[i] != '/') {
            end = i + 1;
        }
    }
    loop (local i: int = start; i < end; i = i + 1) {
        out.appendChar(text[i]);
    }
}

# Router::prefix($uri) with a leading slash: "/" followed by
# trim(trim($prefix, '/').'/'.trim($uri, '/'), '/'), so "notes",
# "/notes" and "/notes/" are the same route, and an empty result is "/".
frame appendRouteUri(out: *StringBuilder, prefix: string, uri: string) {
    out.appendChar('/');
    local start: int = out.len();
    appendSlashTrimmed(out, prefix);
    local afterPrefix: int = out.len();
    if (afterPrefix > start) {
        out.appendChar('/');
    }
    appendSlashTrimmed(out, uri);
    if ((out.len() == (afterPrefix + 1)) && (afterPrefix > start)) {
        out.truncate(afterPrefix);
    }
}

# Compile complete {parameter} segments to Express patterns. The shape uses
# anonymous segments so routes that differ only in parameter names collide.
# Optional {parameter?} segments must come last; `cuts` (when not null)
# receives the compiled length before each one, so every prefix is also a
# router path.
frame compilePattern(pattern: string, compiled: *StringBuilder, shape: *StringBuilder, cuts: *Array<int>) {
    if ((pattern == nullptr) || (pattern[0] != '/')) {
        throw "Route patterns must begin with /";
    }
    compiled.appendChar('/');
    shape.appendChar('/');
    local segment: StringBuilder = StringBuilder.new(32);
    local buffer: *StringBuilder = &segment;
    defer buffer.destroy();
    local names: Array<string> = Array<string>.new(0);
    local namesOwner: *Array<string> = &names;
    defer {
        loop (local n: int = 0; n < namesOwner.len(); n = n + 1) {
            free(namesOwner.get(n));
        }
        namesOwner.destroy();
    }
    local i: int = 1;
    local optionalSeen: bool = false;
    loop (pattern[i] != 0) {
        segment.clear();
        local parameter: bool = pattern[i] == '{';
        local optional: bool = false;
        if (parameter) {
            i = i + 1;
            loop ((pattern[i] != '}') && unreserved(pattern[i])) {
                segment.appendChar(pattern[i]);
                i = i + 1;
            }
            if (pattern[i] == '?') {
                optional = true;
                i = i + 1;
            }
            if ((segment.len() == 0) || (pattern[i] != '}')) {
                throw "Invalid route parameter";
            }
            i = i + 1;
            if (names.contains(segment.toString())) {
                throw "Duplicate route parameter";
            }
            names.reserve(names.len() + 1);
            local key: String = String.new(segment.toString());
            names.push(key.data);
            if (optional) {
                if (cuts != nullptr) {
                    cuts.push(compiled.len() - 1);
                }
                shape.appendChar('?');
            } else if (optionalSeen) {
                throw "Optional route parameters must be the last segments";
            }
            optionalSeen = optionalSeen || optional;
            compiled.appendChar(':');
            shape.appendChar(':');
        } else {
            if (optionalSeen) {
                throw "Optional route parameters must be the last segments";
            }
            loop (unreserved(pattern[i])) {
                segment.appendChar(pattern[i]);
                i = i + 1;
            }
            if ((segment.len() == 0) || dotSegment(segment.toString())) {
                throw "Invalid route path segment";
            }
            shape.append(segment.toString());
        }
        compiled.append(segment.toString());
        if (pattern[i] == '/') {
            i = i + 1;
            if (pattern[i] == 0) {
                throw "Route patterns must omit the trailing slash";
            }
            compiled.appendChar('/');
            shape.appendChar('/');
        } else if (pattern[i] != 0) {
            throw "Invalid route path segment";
        }
    }
}

# Percent-encodes a parameter value. A catch-all parameter (`spans`) keeps
# its "/" separators, so each of its segments has to be valid on its own.
frame appendEncoded(builder: *StringBuilder, value: string, spans: bool) {
    if ((value == nullptr) || (value[0] == 0) || dotSegment(value)) {
        throw "Route parameter must be a nonempty path segment";
    }
    if (spans) {
        local segment: StringBuilder = StringBuilder.new(32);
        local segmentOwner: *StringBuilder = &segment;
        defer segmentOwner.destroy();
        loop (local i: int = 0; ; i = i + 1) {
            if ((value[i] == '/') || (value[i] == 0)) {
                appendEncoded(builder, segment.toString(), false);
                if (value[i] == 0) {
                    return;
                }
                builder.appendChar('/');
                segment.clear();
            } else {
                segment.appendChar(value[i]);
            }
        }
    }
    local digits: string = "0123456789ABCDEF";
    loop (local i: int = 0; value[i] != 0; i = i + 1) {
        local ch: char = value[i];
        if (unreserved(ch)) {
            builder.appendChar(ch);
        } else {
            local byte: int = cast<int>(cast<u8>(ch));
            builder.appendChar('%');
            builder.appendChar(digits[byte >> 4]);
            builder.appendChar(digits[byte & 15]);
        }
    }
}

frame noMiddleware(_req: *Request, _res: *Response) {
}

type MiddlewareNext = Lambda<void>();
type Middleware = Lambda<void>(*Request, *Response, MiddlewareNext);
type ParameterizedMiddleware = Lambda<void>(*Request, *Response, MiddlewareNext, *MiddlewareArguments);

# Argument strings are borrowed for the middleware invocation.
struct MiddlewareArguments {
    storage: String,
    parts: Array<string>,

    frame len(this: *MiddlewareArguments) ret int {
        return this.parts.len();
    }

    frame get(this: *MiddlewareArguments, index: int) ret string {
        return this.parts.get(index);
    }

    frame parse(this: *MiddlewareArguments, text: string) {
        if (text == nullptr) {
            return;
        }
        this.storage.assign(text);
        local start: string = this.storage.data;
        loop (local i: int = 0; i < this.storage.length; i = i + 1) {
            if (this.storage.data[i] == ',') {
                this.storage.data[i] = 0;
                this.parts.push(start);
                start = this.storage.data + i + 1;
            }
        }
        this.parts.push(start);
    }

    frame destroy(this: *MiddlewareArguments) {
        this.parts.destroy();
        this.storage.destroy();
    }
}

enum MiddlewareStep {
    Before(RouteHandler),
    Around(Middleware),
    Parameterized(ParameterizedMiddleware, string),
}

struct MiddlewareLayer {
    step: MiddlewareStep,
    terminate: Option<RouteHandler>,
    previous: *MiddlewareLayer,
    name: string,
    arguments: string,
    excluded: bool,
}

struct NamedHandler {
    name: string,
    step: MiddlewareStep,
    terminate: Option<RouteHandler>,
    arguments: string,
}

struct NamedMiddleware {
    name: String,
    handlers: Array<NamedHandler>,
    alias: bool,
}

# Each continuation borrows a separate one-shot cursor on the current stack.
struct MiddlewareCall {
    steps: *Array<*MiddlewareLayer>,
    handler: RouteHandler,
    before: RouteHandler,
    request: *Request,
    response: *Response,
    index: int,
    used: bool,

    frame run(this: *MiddlewareCall) {
        if (this.used) {
            throw "Middleware continuation already used";
        }
        this.used = true;
        if (this.response.body_sent) {
            return;
        }
        if (this.index < 0) {
            this.before(this.request, this.response);
            if (!this.response.body_sent) {
                this.handler(this.request, this.response);
            }
            return;
        }
        local next: MiddlewareCall = MiddlewareCall { steps: this.steps, handler: this.handler, before: this.before, request: this.request, response: this.response, index: this.index - 1, used: false };
        local layer: *MiddlewareLayer = this.steps.get(this.index);
        match (layer.step) {
            MiddlewareStep.Before(handler) => {
                handler(this.request, this.response);
                next.run();
            },
            MiddlewareStep.Around(handler) => handler(this.request, this.response, next.run),
            MiddlewareStep.Parameterized(handler, text) => {
                local arguments: MiddlewareArguments = MiddlewareArguments { storage: String.new(nullptr), parts: Array<string>.new(0) };
                local owner: *MiddlewareArguments = &arguments;
                defer owner.destroy();
                arguments.parse(text);
                handler(this.request, this.response, next.run, &arguments);
            },
        };
    }
}

struct RouteEntry {
    info: RouteInfo,
    # Router paths: one per optional-parameter prefix, then the full path.
    compiled: Array<String>,
    defaults: Array<RouteDefault>,
    shape: String,
    handler: RouteHandler,
    before: RouteHandler,
    steps: Array<*MiddlewareLayer>,
    constraints: Array<RouteConstraint>,
    router: *Router,
    # Route::missing(): the response when implicit model binding fails.
    missingHandler: RouteHandler,
    hasMissing: bool,
    # Route::withTrashed(): model bindings may resolve soft-deleted models.
    trashed: bool,

    # The route guard: every constrained parameter has to match. A catch-all
    # parameter arrives as the router's "*" capture and must be nonempty.
    frame accepts(this: *RouteEntry, params: *Map<string, string>) ret bool {
        loop (local i: int = 0; i < this.constraints.len(); i = i + 1) {
            local constraint: *RouteConstraint = this.constraints.getRef(i);
            local key: string = constraint.name.data;
            if ((this.info.catchAll != nullptr) && (strcmp(key, this.info.catchAll) == 0)) {
                key = "*";
            }
            # An absent optional parameter is not checked.
            local value: string = params.get(key).unwrapOr(nullptr);
            if ((value != nullptr) && ((value[0] == 0) || !constraint.regex.matches(value))) {
                return false;
            }
        }
        return true;
    }

    # Stores the router's "*" capture under the catch-all parameter's name.
    frame nameCatchAll(this: *RouteEntry, req: *Request) {
        if (this.info.catchAll == nullptr) {
            return;
        }
        local value: string = req.params.get("*").unwrapOr(nullptr);
        if (value == nullptr) {
            return;
        }
        local keys: Array<string> = req.params.keys();
        local starKey: string = nullptr;
        loop (local i: int = 0; i < keys.len(); i = i + 1) {
            if (strcmp(keys.get(i), "*") == 0) {
                starKey = keys.get(i);
            }
        }
        keys.destroy();
        local name: String = String.new(this.info.catchAll);
        local copy: String = String.new(value);
        req.params.set(name.data, copy.data);
        req.params.remove("*");
        free(starKey);
        free(value);
    }

    frame constraintIndex(this: *RouteEntry, name: string) ret int {
        loop (local i: int = 0; i < this.constraints.len(); i = i + 1) {
            if (strcmp(this.constraints.getRef(i).name.data, name) == 0) {
                return i;
            }
        }
        return -1;
    }

    # Adds or replaces the constraint for one of the route's parameters.
    frame constrain(this: *RouteEntry, constraint: RouteConstraint) {
        local index: int = this.constraintIndex(constraint.name.data);
        if (index >= 0) {
            this.constraints.getRef(index).destroy();
            this.constraints.set(index, constraint);
        } else {
            this.constraints.push(constraint);
        }
    }

    # The router paths for the compiled pattern: its prefixes before each
    # optional parameter ("/" for an empty prefix), then routerPath().
    frame routerPaths(this: *RouteEntry, compiled: string, cuts: *Array<int>) ret Array<String> {
        local paths: Array<String> = Array<String>.new(cuts.len() + 1);
        loop (local c: int = 0; c < cuts.len(); c = c + 1) {
            local prefix: StringBuilder = StringBuilder.new(64);
            local cut: int = cuts.get(c);
            loop (local i: int = 0; i < cut; i = i + 1) {
                prefix.appendChar(compiled[i]);
            }
            if (cut == 0) {
                prefix.appendChar('/');
            }
            paths.push(String.new(prefix.toString()));
            prefix.destroy();
        }
        paths.push(this.routerPath(compiled));
        return paths;
    }

    # The full router path: the Express form of the pattern, whose last
    # parameter becomes a trailing "*" when its constraint spans segments.
    frame routerPath(this: *RouteEntry, compiled: string) ret String {
        this.info.catchAll = nullptr;
        loop (local i: int = 0; i < this.constraints.len(); i = i + 1) {
            local constraint: *RouteConstraint = this.constraints.getRef(i);
            if (lastSegmentIs(this.info.pattern, constraint.name.data) && constraint.spansSegments()) {
                this.info.catchAll = constraint.name.data;
            }
        }
        if (this.info.catchAll == nullptr) {
            return String.new(compiled);
        }
        local out: StringBuilder = StringBuilder.new(64);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        local cut: int = cast<int>(strlen(compiled)) - cast<int>(strlen(this.info.catchAll)) - 1;
        loop (local i: int = 0; i < cut; i = i + 1) {
            out.appendChar(compiled[i]);
        }
        out.appendChar('*');
        return String.new(out.toString());
    }

    # Recomputes the router paths after a constraint change and updates
    # this route's router registrations, which borrow the paths.
    frame refresh(this: *RouteEntry) {
        local plain: StringBuilder = StringBuilder.new(64);
        local plainOwner: *StringBuilder = &plain;
        defer plainOwner.destroy();
        local shape: StringBuilder = StringBuilder.new(64);
        local shapeOwner: *StringBuilder = &shape;
        defer shapeOwner.destroy();
        local cuts: Array<int> = Array<int>.new(2);
        local cutsOwner: *Array<int> = &cuts;
        defer cutsOwner.destroy();
        compilePattern(this.info.pattern, &plain, &shape, &cuts);
        local next: Array<String> = this.routerPaths(plain.toString(), &cuts);
        loop (local i: int = 0; i < next.len(); i = i + 1) {
            this.router.retarget(this.compiled.getRef(i).data, next.getRef(i).data, this.accepts);
        }
        releaseStrings(&this.compiled);
        this.compiled = next;
    }

    # Route::defaults(): stores `value` for `name`, replacing an earlier
    # default.
    frame setDefault(this: *RouteEntry, name: string, value: string) {
        loop (local i: int = 0; i < this.defaults.len(); i = i + 1) {
            local existing: *RouteDefault = this.defaults.getRef(i);
            if (strcmp(existing.name.data, name) == 0) {
                existing.value.destroy();
                existing.value = String.new(value);
                return;
            }
        }
        this.defaults.push(RouteDefault { name: String.new(name), value: String.new(value) });
    }

    # Fills parameters the request lacks from the route's defaults.
    frame applyDefaults(this: *RouteEntry, req: *Request) {
        loop (local i: int = 0; i < this.defaults.len(); i = i + 1) {
            local entry: *RouteDefault = this.defaults.getRef(i);
            if (!req.params.has(entry.name.data)) {
                local key: String = String.new(entry.name.data);
                local value: String = String.new(entry.value.data);
                req.params.set(key.data, value.data);
            }
        }
    }

    frame handle(this: *RouteEntry, req: *Request, res: *Response) {
        this.nameCatchAll(req);
        this.applyDefaults(req);
        req.setState("route.name", this.info.name);
        local previous: *void = CURRENT_ROUTE;
        CURRENT_ROUTE = cast<*void>(this);
        defer {
            CURRENT_ROUTE = previous;
        }
        # Register the matched route's entire completion stack, even when a
        # handler short-circuits the incoming middleware pipeline.
        loop (local i: int = this.steps.len() - 1; i >= 0; i = i - 1) {
            local layer: *MiddlewareLayer = this.steps.get(i);
            if (layer.terminate.isSome()) {
                res.onComplete(layer.terminate.unwrap());
            }
        }
        local call: MiddlewareCall = MiddlewareCall { steps: &this.steps, handler: this.handler, before: this.before, request: req, response: res, index: this.steps.len() - 1, used: false };
        call.run();
    }

    frame destroy(this: *RouteEntry) {
        this.steps.destroy();
        releaseConstraints(&this.constraints);
        releaseStrings(&this.compiled);
        loop (local i: int = 0; i < this.defaults.len(); i = i + 1) {
            this.defaults.getRef(i).name.destroy();
            this.defaults.getRef(i).value.destroy();
        }
        this.defaults.destroy();
        this.shape.destroy();
        free(this.info.pattern);
        free(this.info.name);
        free(this);
    }
}

# Route definitions and generated URLs have separate lifetimes. A URL returned
# by url() belongs to its caller. A RouteInfo borrows this registry's strings.
struct Routes {
    entries: Array<*RouteEntry>,
    layers: Array<*MiddlewareLayer>,
    named: Array<NamedMiddleware>,
    arguments: Array<String>,
    priority: Array<string>,
    patterns: Array<RouteConstraint>,
    constraintLayers: Array<*ConstraintLayer>,
    redirects: Array<*RedirectTarget>,
    # Route::resourceVerbs(): the URI segments of create and edit actions.
    createVerb: string,
    editVerb: string,

    frame new() ret Routes {
        local routes: Routes;
        routes.entries = Array<*RouteEntry>.new(0);
        routes.layers = Array<*MiddlewareLayer>.new(0);
        routes.named = Array<NamedMiddleware>.new(0);
        routes.arguments = Array<String>.new(0);
        routes.priority = Array<string>.new(0);
        routes.patterns = Array<RouteConstraint>.new(0);
        routes.constraintLayers = Array<*ConstraintLayer>.new(0);
        routes.redirects = Array<*RedirectTarget>.new(0);
        routes.createVerb = "create";
        routes.editVerb = "edit";
        return routes;
    }

    # Route::resourceVerbs(['create' => ..., 'edit' => ...]): resources
    # registered afterwards use these URI segments, such as "crear" and
    # "editar", for their create and edit actions.
    frame resourceVerbs(this: *Routes, create: string, edit: string) {
        if ((create == nullptr) || (create[0] == 0) || (edit == nullptr) || (edit[0] == 0)) {
            throw "Resource verbs cannot be empty";
        }
        loop (local i: int = 0; create[i] != 0; i = i + 1) {
            if (!unreserved(create[i])) {
                throw "Invalid resource verb";
            }
        }
        loop (local i: int = 0; edit[i] != 0; i = i + 1) {
            if (!unreserved(edit[i])) {
                throw "Invalid resource verb";
            }
        }
        this.createVerb = this.internArguments(create);
        this.editVerb = this.internArguments(edit);
    }

    frame destroy(this: *Routes) {
        loop (local i: int = 0; i < this.entries.len(); i = i + 1) {
            local route: *RouteEntry = this.entries.get(i);
            route.destroy();
        }
        this.entries.destroy();
        loop (local i: int = 0; i < this.layers.len(); i = i + 1) {
            free(this.layers.get(i));
        }
        this.layers.destroy();
        loop (local i: int = 0; i < this.named.len(); i = i + 1) {
            local stack: *NamedMiddleware = this.named.getRef(i);
            stack.handlers.destroy();
            stack.name.destroy();
        }
        this.named.destroy();
        loop (local i: int = 0; i < this.arguments.len(); i = i + 1) {
            this.arguments.getRef(i).destroy();
        }
        this.arguments.destroy();
        this.priority.destroy();
        releaseConstraints(&this.patterns);
        loop (local i: int = 0; i < this.constraintLayers.len(); i = i + 1) {
            local layer: *ConstraintLayer = this.constraintLayers.get(i);
            layer.constraint.destroy();
            free(layer);
        }
        this.constraintLayers.destroy();
        loop (local i: int = 0; i < this.redirects.len(); i = i + 1) {
            local target: *RedirectTarget = this.redirects.get(i);
            target.destination.destroy();
            free(target);
        }
        this.redirects.destroy();
    }

    frame addRedirect(this: *Routes, destination: string, status: int) ret *RedirectTarget {
        local target: *RedirectTarget = malloc(cast<ulong>(sizeof<RedirectTarget>()));
        if (target == nullptr) {
            throw "Route allocation failed";
        }
        target[0] = RedirectTarget { destination: String.new(destination), status: status };
        this.redirects.push(target);
        return target;
    }

    # Route::pattern(): a constraint for every route registered afterwards
    # with this parameter, unless a group or the route constrains it.
    frame pattern(this: *Routes, name: string, source: string) {
        local constraint: RouteConstraint = RouteConstraint.create(name, source);
        loop (local i: int = 0; i < this.patterns.len(); i = i + 1) {
            local existing: *RouteConstraint = this.patterns.getRef(i);
            if (strcmp(existing.name.data, name) == 0) {
                existing.destroy();
                this.patterns.set(i, constraint);
                return;
            }
        }
        this.patterns.push(constraint);
    }

    frame addConstraintLayer(this: *Routes, parent: *ConstraintLayer, name: string, source: string) ret *ConstraintLayer {
        local constraint: RouteConstraint = RouteConstraint.create(name, source);
        local layer: *ConstraintLayer = malloc(cast<ulong>(sizeof<ConstraintLayer>()));
        if (layer == nullptr) {
            constraint.destroy();
            throw "Route constraint allocation failed";
        }
        layer[0] = ConstraintLayer { parent: parent, constraint: constraint };
        this.constraintLayers.push(layer);
        return layer;
    }

    # The inherited constraints for `pattern`'s parameters: the innermost
    # group's, then Route::pattern()'s.
    frame inheritConstraints(this: *Routes, entry: *RouteEntry, layers: *ConstraintLayer) {
        local layer: *ConstraintLayer = layers;
        loop (layer != nullptr) {
            local name: string = layer.constraint.name.data;
            if (patternHasParameter(entry.info.pattern, name) && (entry.constraintIndex(name) < 0)) {
                entry.constraints.push(layer.constraint.copy());
            }
            layer = layer.parent;
        }
        loop (local i: int = 0; i < this.patterns.len(); i = i + 1) {
            local shared: *RouteConstraint = this.patterns.getRef(i);
            local name: string = shared.name.data;
            if (patternHasParameter(entry.info.pattern, name) && (entry.constraintIndex(name) < 0)) {
                entry.constraints.push(shared.copy());
            }
        }
    }

    frame appendLayer(this: *Routes, previous: *MiddlewareLayer, step: MiddlewareStep) ret *MiddlewareLayer {
        return this.addLayer(previous, step, nullptr, nullptr, false, Option<RouteHandler>.None);
    }

    frame addLayer(this: *Routes, previous: *MiddlewareLayer, step: MiddlewareStep, name: string, arguments: string, excluded: bool, terminate: Option<RouteHandler>) ret *MiddlewareLayer {
        this.layers.reserve(this.layers.len() + 1);
        local layer: *MiddlewareLayer = malloc(cast<ulong>(sizeof<MiddlewareLayer>()));
        if (layer == nullptr) {
            throw "Middleware allocation failed";
        }
        layer[0] = MiddlewareLayer { step: step, previous: previous, name: name, arguments: arguments, excluded: excluded, terminate: terminate };
        this.layers.push(layer);
        return layer;
    }

    frame namedStack(this: *Routes, name: string) ret *NamedMiddleware {
        if (name != nullptr) {
            loop (local i: int = 0; i < this.named.len(); i = i + 1) {
                local stack: *NamedMiddleware = this.named.getRef(i);
                if (strcmp(stack.name.data, name) == 0) {
                    return stack;
                }
            }
        }
        return nullptr;
    }

    frame aliasMiddleware(this: *Routes, name: string, handler: Middleware) {
        this.defineMiddleware(name, nullptr, Option<MiddlewareStep>.Some(MiddlewareStep.Around(handler)), Option<RouteHandler>.None);
    }

    frame aliasParameterizedMiddleware(this: *Routes, name: string, handler: ParameterizedMiddleware) {
        this.defineMiddleware(name, nullptr, Option<MiddlewareStep>.Some(MiddlewareStep.Parameterized(handler, nullptr)), Option<RouteHandler>.None);
    }

    frame aliasTerminableMiddleware(this: *Routes, name: string, handler: Middleware, terminate: RouteHandler) {
        this.defineMiddleware(name, nullptr, Option<MiddlewareStep>.Some(MiddlewareStep.Around(handler)), Option<RouteHandler>.Some(terminate));
    }

    frame aliasParameterizedTerminableMiddleware(this: *Routes, name: string, handler: ParameterizedMiddleware, terminate: RouteHandler) {
        this.defineMiddleware(name, nullptr, Option<MiddlewareStep>.Some(MiddlewareStep.Parameterized(handler, nullptr)), Option<RouteHandler>.Some(terminate));
    }

    frame middlewareGroup(this: *Routes, name: string, members: *Array<string>) {
        if (members == nullptr) {
            throw "Middleware group requires a member list";
        }
        this.defineMiddleware(name, members, Option<MiddlewareStep>.None, Option<RouteHandler>.None);
    }

    # A definition becomes visible only after every member has been resolved.
    frame defineMiddleware(this: *Routes, name: string, members: *Array<string>, handler: Option<MiddlewareStep>, terminate: Option<RouteHandler>) {
        if ((name == nullptr) || (name[0] == 0) || (this.namedStack(name) != nullptr)) {
            throw "Middleware names must be nonempty and unique";
        }
        loop (local i: int = 0; name[i] != 0; i = i + 1) {
            if (name[i] == ':') {
                throw "Middleware names cannot contain a colon";
            }
        }
        local stack: NamedMiddleware = NamedMiddleware { name: String.new(nullptr), handlers: Array<NamedHandler>.new(0), alias: handler.isSome() };
        local owner: *NamedMiddleware = &stack;
        local stored: bool = false;
        local committed: *bool = &stored;
        defer {
            if (!committed[0]) {
                owner.handlers.destroy();
                owner.name.destroy();
            }
        }
        stack.name.assign(name);
        if (handler.isSome()) {
            stack.handlers.push(NamedHandler { name: stack.name.data, step: handler.unwrap(), arguments: nullptr, terminate: terminate });
        } else {
            loop (local i: int = 0; i < members.len(); i = i + 1) {
                this.resolveMiddleware(members.get(i), &stack.handlers);
            }
        }
        this.named.push(stack);
        stored = true;
    }

    frame internArguments(this: *Routes, text: string) ret string {
        loop (local i: int = 0; i < this.arguments.len(); i = i + 1) {
            local value: *String = this.arguments.getRef(i);
            if (strcmp(value.data, text) == 0) {
                return value.data;
            }
        }
        this.arguments.reserve(this.arguments.len() + 1);
        local value: String = String.new(text);
        this.arguments.push(value);
        return value.data;
    }

    frame resolveMiddleware(this: *Routes, name: string, target: *Array<NamedHandler>) {
        if (name == nullptr) {
            throw "Unknown middleware alias or group";
        }
        local key: StringBuilder = StringBuilder.new(32);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        local i: int = 0;
        loop ((name[i] != 0) && (name[i] != ':')) {
            key.appendChar(name[i]);
            i = i + 1;
        }
        local stack: *NamedMiddleware = this.namedStack(key.toString());
        if (stack == nullptr) {
            throw "Unknown middleware alias or group";
        }
        if (name[i] == ':') {
            if (!stack.alias) {
                throw "Middleware parameters require an alias";
            }
            local alias: NamedHandler = stack.handlers.get(0);
            match (alias.step) {
                MiddlewareStep.Parameterized(handler, _text) => {
                    local arguments: string = this.internArguments(name + i + 1);
                    target.push(NamedHandler { name: alias.name, step: MiddlewareStep.Parameterized(handler, arguments), arguments: arguments, terminate: alias.terminate });
                },
                _ => {
                    throw "Middleware alias does not accept parameters";
                },
            };
            return;
        }
        loop (local j: int = 0; j < stack.handlers.len(); j = j + 1) {
            target.push(stack.handlers.get(j));
        }
    }

    frame applyMiddleware(this: *Routes, previous: *MiddlewareLayer, name: string, excluded: bool) ret *MiddlewareLayer {
        local handlers: Array<NamedHandler> = Array<NamedHandler>.new(0);
        local owner: *Array<NamedHandler> = &handlers;
        defer owner.destroy();
        this.resolveMiddleware(name, &handlers);
        local layers: *MiddlewareLayer = previous;
        loop (local i: int = 0; i < handlers.len(); i = i + 1) {
            local item: NamedHandler = handlers.get(i);
            layers = this.addLayer(layers, item.step, item.name, item.arguments, excluded, item.terminate);
        }
        return layers;
    }

    frame includeLayer(this: *Routes, top: *MiddlewareLayer, layer: *MiddlewareLayer) ret bool {
        if (layer.name == nullptr) {
            return true;
        }
        if (layer.excluded) {
            return false;
        }
        # Prefer the earliest assignment and honor exclusions anywhere in
        # the branch, regardless of the order of the registration calls.
        local earlier: bool = false;
        loop (local candidate: *MiddlewareLayer = top; candidate != nullptr; candidate = candidate.previous) {
            if (candidate == layer) {
                earlier = true;
            } else if (cast<*char>(candidate.name) == cast<*char>(layer.name)) {
                local same: bool = cast<*char>(candidate.arguments) == cast<*char>(layer.arguments);
                if ((candidate.excluded && (same || (candidate.arguments == nullptr))) || (earlier && same)) {
                    return false;
                }
            }
        }
        return true;
    }

    frame setMiddlewarePriority(this: *Routes, names: *Array<string>) {
        if (names == nullptr) {
            throw "Middleware priority requires an alias list";
        }
        local order: Array<string> = Array<string>.new(names.len());
        local owner: *Array<string> = &order;
        local transferred: bool = false;
        local complete: *bool = &transferred;
        defer {
            if (!complete[0]) {
                owner.destroy();
            }
        }
        loop (local i: int = 0; i < names.len(); i = i + 1) {
            local stack: *NamedMiddleware = this.namedStack(names.get(i));
            if ((stack == nullptr) || !stack.alias || order.contains(stack.name.data)) {
                throw "Middleware priority requires distinct registered aliases";
            }
            order.push(stack.name.data);
        }
        this.priority.destroy();
        this.priority = order;
        transferred = true;
    }

    frame priorityIndex(this: *Routes, name: string) ret int {
        loop (local i: int = 0; i < this.priority.len(); i = i + 1) {
            if (cast<*char>(name) == cast<*char>(this.priority.get(i))) {
                return i;
            }
        }
        return -1;
    }

    frame middlewareSteps(this: *Routes, top: *MiddlewareLayer, steps: *Array<*MiddlewareLayer>) {
        if (this.priority.len() == 0) {
            loop (local layer: *MiddlewareLayer = top; layer != nullptr; layer = layer.previous) {
                if (this.includeLayer(top, layer)) {
                    steps.push(layer);
                }
            }
            return;
        }
        local selected: Array<*MiddlewareLayer> = Array<*MiddlewareLayer>.new(0);
        local owner: *Array<*MiddlewareLayer> = &selected;
        defer owner.destroy();
        loop (local layer: *MiddlewareLayer = top; layer != nullptr; layer = layer.previous) {
            if (this.includeLayer(top, layer)) {
                selected.push(layer);
            }
        }
        # The stack is stored in reverse execution order. Move an inverted
        # prioritized handler just before its predecessor, then rescan.
        loop {
            local previous: int = -1;
            local last: int = -1;
            local moved: bool = false;
            loop (local i: int = selected.len() - 1; i >= 0; i = i - 1) {
                local layer: *MiddlewareLayer = selected.get(i);
                local priority: int = this.priorityIndex(layer.name);
                if (priority < 0) {
                    continue;
                }
                if ((last >= 0) && (priority < last)) {
                    selected.removeAt(i);
                    selected.insert(previous, layer);
                    moved = true;
                    break;
                }
                previous = i;
                last = priority;
            }
            if (!moved) {
                break;
            }
        }
        loop (local i: int = 0; i < selected.len(); i = i + 1) {
            local layer: *MiddlewareLayer = selected.get(i);
            steps.push(layer);
        }
    }

    frame count(this: *Routes) ret int {
        return this.entries.len();
    }

    frame info(this: *Routes, index: int) ret RouteInfo {
        local route: *RouteEntry = this.entries.get(index);
        return route.info;
    }

    # The named middleware of route `index`, outermost first, as
    # "alias" or "alias:arguments". Anonymous handlers are not listed.
    frame middlewareNames(this: *Routes, index: int, out: *Array<String>) {
        local route: *RouteEntry = this.entries.get(index);
        loop (local i: int = route.steps.len() - 1; i >= 0; i = i - 1) {
            local layer: *MiddlewareLayer = route.steps.get(i);
            if ((layer.name == nullptr) || (layer.name[0] == 0) || layer.excluded) {
                continue;
            }
            local text: StringBuilder = StringBuilder.new(32);
            text.append(layer.name);
            if ((layer.arguments != nullptr) && (layer.arguments[0] != 0)) {
                text.appendChar(':');
                text.append(layer.arguments);
            }
            out.push(String.new(text.toString()));
            text.destroy();
        }
    }

    frame url(this: *Routes, name: string, parameters: *Map<string, string>) ret String {
        if (name == nullptr) {
            throw "Missing route name";
        }
        loop (local i: int = 0; i < this.entries.len(); i = i + 1) {
            local info: RouteInfo = this.info(i);
            if (strcmp(info.name, name) == 0) {
                return buildUrl(info, parameters);
            }
        }
        throw "Unknown route name";
    }

    frame add(this: *Routes, router: *Router, method: HttpMethod, pattern: string, name: string, middleware: RouteHandler, handler: RouteHandler) {
        this.addWithMiddleware(router, method, pattern, name, nullptr, middleware, handler);
    }

    frame addWithMiddleware(this: *Routes, router: *Router, method: HttpMethod, pattern: string, name: string, layers: *MiddlewareLayer, middleware: RouteHandler, handler: RouteHandler) {
        this.addMethods(router, RouteMethods.one(method), pattern, name, layers, nullptr, middleware, handler);
    }

    frame rollback(this: *Routes, router: *Router, registered: int, entries: int) {
        router.routes.truncate(registered);
        loop (this.entries.len() > entries) {
            local route: *RouteEntry = this.entries.pop();
            route.destroy();
        }
    }

    frame addMethods(this: *Routes, router: *Router, methods: RouteMethods, pattern: string, name: string, layers: *MiddlewareLayer, constraints: *ConstraintLayer, middleware: RouteHandler, handler: RouteHandler) ret *RouteEntry {
        if ((name == nullptr) || (name[0] == 0) || !methods.includes(methods.primary) || (methods.mask > 255)) {
            throw "A route requires a name and known HTTP methods";
        }
        local compiled: StringBuilder = StringBuilder.new(64);
        local compiledOwner: *StringBuilder = &compiled;
        defer compiledOwner.destroy();
        local shape: StringBuilder = StringBuilder.new(64);
        local shapeOwner: *StringBuilder = &shape;
        defer shapeOwner.destroy();
        local cuts: Array<int> = Array<int>.new(2);
        local cutsOwner: *Array<int> = &cuts;
        defer cutsOwner.destroy();
        compilePattern(pattern, &compiled, &shape, &cuts);
        loop (local i: int = 0; i < this.entries.len(); i = i + 1) {
            local route: *RouteEntry = this.entries.get(i);
            if (strcmp(name, route.info.name) == 0) {
                throw "Duplicate route name";
            }
            # An earlier route with the same shape shadows this one, unless
            # its constraints let requests fall through.
            if (((route.info.methods.mask & methods.mask) != 0) && (route.constraints.len() == 0) && (strcmp(shape.toString(), route.shape.data) == 0)) {
                throw "Duplicate route pattern for this HTTP method";
            }
        }

        local entry: *RouteEntry = malloc(cast<ulong>(sizeof<RouteEntry>()));
        if (entry == nullptr) {
            throw "Route allocation failed";
        }
        local info: RouteInfo = RouteInfo { method: methods.primary, pattern: nullptr, name: nullptr, methods: methods, catchAll: nullptr };
        entry[0] = RouteEntry { info: info, compiled: Array<String> { data: nullptr, capacity: 0, length: 0 }, defaults: Array<RouteDefault> { data: nullptr, capacity: 0, length: 0 }, shape: String.new(nullptr), steps: Array<*MiddlewareLayer>.new(0), handler: handler, before: middleware, constraints: Array<RouteConstraint>.new(0), router: router, missingHandler: handler, hasMissing: false, trashed: false };
        local registered: bool = false;
        local completed: *bool = &registered;
        defer {
            if (!completed[0]) {
                entry.destroy();
            }
        }
        this.middlewareSteps(layers, &entry.steps);
        entry.shape.assign(shape.toString());
        local pathCopy: String = String.new(pattern);
        entry.info.pattern = pathCopy.data;
        this.inheritConstraints(entry, constraints);
        entry.compiled.destroy();
        entry.compiled = entry.routerPaths(compiled.toString(), &cuts);
        local nameCopy: String = String.new(name);
        entry.info.name = nameCopy.data;
        local previous: int = router.routes.len();
        defer {
            if (!completed[0]) {
                router.routes.truncate(previous);
            }
        }
        local known: HttpMethod[8] = RouteMethods.known();
        loop (local i: int = 0; i < 8; i = i + 1) {
            if (!methods.includes(known[i])) {
                continue;
            }
            loop (local v: int = 0; v < entry.compiled.len(); v = v + 1) {
                local path: string = entry.compiled.getRef(v).data;
                if (entry.constraints.len() > 0) {
                    router.onGuarded(known[i], path, entry.handle, entry.accepts);
                } else {
                    router.on(known[i], path, entry.handle);
                }
            }
        }
        this.entries.push(entry);
        registered = true;
        return entry;
    }
}

frame buildUrl(info: RouteInfo, parameters: *Map<string, string>) ret String {
    local pattern: string = info.pattern;
    local result: StringBuilder = StringBuilder.new(64);
    local resultOwner: *StringBuilder = &result;
    defer resultOwner.destroy();
    local key: StringBuilder = StringBuilder.new(32);
    local keyOwner: *StringBuilder = &key;
    defer keyOwner.destroy();
    local used: int = 0;
    local i: int = 0;
    loop (pattern[i] != 0) {
        if (pattern[i] == '{') {
            key.clear();
            i = i + 1;
            loop ((pattern[i] != '}') && (pattern[i] != '?')) {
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
            # An omitted optional parameter drops its segment.
            if (optional && ((value == nullptr) || (value[0] == 0))) {
                if (value != nullptr) {
                    used = used + 1;
                }
                result.truncate(result.len() - 1);
                i = i + 1;
                continue;
            }
            if (parameters == nullptr) {
                throw "Missing route parameter";
            }
            appendEncoded(&result, value, (info.catchAll != nullptr) && (strcmp(info.catchAll, key.toString()) == 0));
            used = used + 1;
        } else {
            result.appendChar(pattern[i]);
        }
        i = i + 1;
    }
    if ((parameters != nullptr) && (parameters.size() != used)) {
        throw "Unexpected route parameters";
    }
    if (result.len() == 0) {
        result.appendChar('/');
    }
    return String.new(result.toString());
}

# A short-lived registration scope. It borrows its prefix and router.
struct RouteGroup {
    routes: *Routes,
    router: *Router,
    prefix: string,
    middleware: RouteHandler,
    layers: *MiddlewareLayer,
    constraints: *ConstraintLayer,
    # Prepended to the names of later routes and nested groups' routes.
    namePrefix: string,

    frame new(routes: *Routes, router: *Router, prefix: string) ret RouteGroup {
        return RouteGroup { routes: routes, router: router, prefix: prefix, middleware: noMiddleware, layers: nullptr, constraints: nullptr, namePrefix: "" };
    }

    # Route::name('admin.'): later route names in this group and its nested
    # groups start with `prefix`, after any prefix the group already has.
    frame name(this: *RouteGroup, prefix: string) {
        if (prefix == nullptr) {
            throw "A route name prefix cannot be null";
        }
        local combined: StringBuilder = StringBuilder.new(32);
        local combinedOwner: *StringBuilder = &combined;
        defer combinedOwner.destroy();
        combined.append(this.namePrefix);
        combined.append(prefix);
        this.namePrefix = this.routes.internArguments(combined.toString());
    }

    # Route::where() on a group: constrains `name` in the group's later
    # routes and nested groups that have that parameter.
    frame where(this: *RouteGroup, name: string, source: string) {
        this.constraints = this.routes.addConstraintLayer(this.constraints, name, source);
    }

    frame use(this: *RouteGroup, middleware: RouteHandler) {
        this.middleware = middleware;
    }

    frame appendMiddleware(this: *RouteGroup, handler: Middleware) {
        this.layers = this.routes.appendLayer(this.layers, MiddlewareStep.Around(handler));
    }

    frame appendTerminableMiddleware(this: *RouteGroup, handler: Middleware, terminate: RouteHandler) {
        this.layers = this.routes.addLayer(this.layers, MiddlewareStep.Around(handler), nullptr, nullptr, false, Option<RouteHandler>.Some(terminate));
    }

    frame withMiddleware(this: *RouteGroup, name: string) {
        this.layers = this.routes.applyMiddleware(this.layers, name, false);
    }

    frame withoutMiddleware(this: *RouteGroup, name: string) {
        this.layers = this.routes.applyMiddleware(this.layers, name, true);
    }

    frame group(this: *RouteGroup, prefix: string, configure: Lambda<void>(*RouteGroup)) {
        local path: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &path;
        defer owner.destroy();
        # Prefixes join as in Laravel: slashes around each part are trimmed.
        appendRouteUri(&path, this.prefix, prefix);
        if (path.len() == 1) {
            path.clear();
        }
        local child: RouteGroup = RouteGroup.new(this.routes, this.router, path.toString());
        child.layers = this.routes.appendLayer(this.layers, MiddlewareStep.Before(this.middleware));
        child.constraints = this.constraints;
        child.namePrefix = this.namePrefix;
        configure(&child);
    }

    frame on(this: *RouteGroup, method: HttpMethod, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        return this.matchMethods(RouteMethods.one(method), path, name, handler);
    }

    frame matchMethods(this: *RouteGroup, methods: RouteMethods, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        if (path == nullptr) {
            throw "A route requires a path";
        }
        local full: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &full;
        defer owner.destroy();
        appendRouteUri(&full, this.prefix, path);
        local fullName: StringBuilder = StringBuilder.new(32);
        local fullNameOwner: *StringBuilder = &fullName;
        defer fullNameOwner.destroy();
        # A route still needs its own name; the prefix alone is not one.
        if ((name != nullptr) && (name[0] != 0)) {
            fullName.append(this.namePrefix);
            fullName.append(name);
        }
        return RouteDefinition { entry: this.routes.addMethods(this.router, methods, full.toString(), fullName.toString(), this.layers, this.constraints, this.middleware, handler) };
    }

    # Route::redirect($uri, $destination): every verb on `path` redirects
    # with 302 to `destination`, where {parameters} of the route are
    # substituted. The route is named "redirect:<full path>".
    frame redirect(this: *RouteGroup, path: string, destination: string) ret RouteDefinition {
        return this.redirectWithStatus(path, destination, 302);
    }

    # Route::permanentRedirect: redirect() with 301.
    frame permanentRedirect(this: *RouteGroup, path: string, destination: string) ret RouteDefinition {
        return this.redirectWithStatus(path, destination, 301);
    }

    # Route::redirect($uri, $destination, $status). Every required
    # destination parameter must be a parameter of the route.
    frame redirectWithStatus(this: *RouteGroup, path: string, destination: string, status: int) ret RouteDefinition {
        if ((destination == nullptr) || (destination[0] == 0) || (status < 300) || (status > 399)) {
            throw "A redirect route requires a destination and a 3xx status";
        }
        local full: StringBuilder = StringBuilder.new(64);
        local fullOwner: *StringBuilder = &full;
        defer fullOwner.destroy();
        appendRouteUri(&full, this.prefix, path);
        local key: StringBuilder = StringBuilder.new(16);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        loop (local i: int = 0; destination[i] != 0; i = i + 1) {
            if (destination[i] != '{') {
                continue;
            }
            key.clear();
            i = i + 1;
            loop ((destination[i] != 0) && (destination[i] != '}') && (destination[i] != '?')) {
                key.appendChar(destination[i]);
                i = i + 1;
            }
            if ((destination[i] != '?') && !patternHasParameter(full.toString(), key.toString())) {
                throw "A redirect destination parameter must be a parameter of the route";
            }
        }
        local name: StringBuilder = StringBuilder.new(64);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        name.append("redirect:");
        name.append(full.toString());
        local target: *RedirectTarget = this.routes.addRedirect(destination, status);
        return this.matchMethods(RouteMethods.all(), path, name.toString(), target.handle);
    }

    # Route::fallback($action): a GET route on any path under the group,
    # tried after every other route. Its catch-all parameter is
    # "fallbackPlaceholder". The route is named "fallback", or
    # "fallback:<prefix>" in a prefixed group.
    frame fallback(this: *RouteGroup, handler: RouteHandler) ret RouteDefinition {
        local name: StringBuilder = StringBuilder.new(32);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        name.append("fallback");
        local prefixed: StringBuilder = StringBuilder.new(32);
        local prefixedOwner: *StringBuilder = &prefixed;
        defer prefixedOwner.destroy();
        appendRouteUri(&prefixed, this.prefix, nullptr);
        if (prefixed.len() > 1) {
            name.appendChar(':');
            name.append(prefixed.toString());
        }
        local definition: RouteDefinition = this.matchMethods(RouteMethods.one(HttpMethod.GET), "/{fallbackPlaceholder?}", name.toString(), handler);
        definition.where("fallbackPlaceholder", ".*");
        loop (local i: int = 0; i < definition.entry.compiled.len(); i = i + 1) {
            this.router.markFallback(definition.entry.compiled.getRef(i).data);
        }
        return definition;
    }

    # Route::apiResource(): index, store, show, update and destroy.
    frame apiResource(this: *RouteGroup, path: string, name: string, parameter: string, actions: ApiResourceActions) {
        local pending: PendingResource = this.pendingApiResource(path, name, parameter);
        pending.actions(actions).register();
    }

    # Route::resource(): the API actions plus the create and edit forms.
    frame resource(this: *RouteGroup, path: string, name: string, parameter: string, actions: ApiResourceActions, forms: ResourceForms) {
        local pending: PendingResource = this.pendingResource(path, name, parameter);
        pending.actions(actions).forms(forms).register();
    }

    # Route::resource() returning its PendingResourceRegistration. Set the
    # handlers and options, then call register().
    frame pendingResource(this: *RouteGroup, path: string, name: string, parameter: string) ret PendingResource {
        return PendingResource.create(this, RESOURCE_KIND_WEB, path, name, parameter);
    }

    # Route::apiResource() returning its pending registration.
    frame pendingApiResource(this: *RouteGroup, path: string, name: string, parameter: string) ret PendingResource {
        return PendingResource.create(this, RESOURCE_KIND_API, path, name, parameter);
    }

    # Route::singleton(): show, edit and update on `path` itself, plus
    # create, store and destroy when creatable() or destroyable().
    frame pendingSingleton(this: *RouteGroup, path: string, name: string) ret PendingResource {
        return PendingResource.create(this, RESOURCE_KIND_SINGLETON, path, name, nullptr);
    }

    # Route::apiSingleton(): show and update, plus store and destroy when
    # creatable() or destroyable().
    frame pendingApiSingleton(this: *RouteGroup, path: string, name: string) ret PendingResource {
        return PendingResource.create(this, RESOURCE_KIND_API_SINGLETON, path, name, nullptr);
    }

    frame get(this: *RouteGroup, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        return this.on(HttpMethod.GET, path, name, handler);
    }

    frame post(this: *RouteGroup, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        return this.on(HttpMethod.POST, path, name, handler);
    }
    frame put(this: *RouteGroup, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        return this.on(HttpMethod.PUT, path, name, handler);
    }

    frame patch(this: *RouteGroup, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        return this.on(HttpMethod.PATCH, path, name, handler);
    }

    frame delete(this: *RouteGroup, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        return this.on(HttpMethod.DELETE, path, name, handler);
    }

    frame options(this: *RouteGroup, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        return this.on(HttpMethod.OPTIONS, path, name, handler);
    }

    frame head(this: *RouteGroup, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        return this.on(HttpMethod.HEAD, path, name, handler);
    }

    frame query(this: *RouteGroup, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        return this.on(HttpMethod.QUERY, path, name, handler);
    }

    frame any(this: *RouteGroup, path: string, name: string, handler: RouteHandler) ret RouteDefinition {
        return this.matchMethods(RouteMethods.all(), path, name, handler);
    }
}

# A registered route, returned by RouteGroup.get() and the other verbs so
# where() constraints can follow, as in Laravel's fluent Route API. A
# constraint applies to the whole decoded parameter value; a route whose
# constraints fail is skipped, so a later route may match the request.
# The bit of a resource action name ("index", ..., "destroy"), or 0.
frame resourceActionBit(text: string, start: int, end: int) ret int {
    loop (local i: int = 0; i < 7; i = i + 1) {
        local name: string = RESOURCE_ACTION_NAMES[i];
        local length: int = cast<int>(strlen(name));
        if ((length == (end - start)) && (strncmp(name, &text[start], cast<ulong>(length)) == 0)) {
            return 1 << i;
        }
    }
    return 0;
}

# The actions of a comma-separated list such as "index,show" as bits.
frame resourceActionMask(list: string) ret int {
    if (list == nullptr) {
        throw "A resource action list cannot be null";
    }
    local mask: int = 0;
    local i: int = 0;
    loop (list[i] != 0) {
        loop ((list[i] == ' ') || (list[i] == ',')) {
            i = i + 1;
        }
        if (list[i] == 0) {
            break;
        }
        local start: int = i;
        loop ((list[i] != 0) && (list[i] != ',') && (list[i] != ' ')) {
            i = i + 1;
        }
        local bit: int = resourceActionBit(list, start, i);
        if (bit == 0) {
            throw "Unknown resource action; expected index, create, store, show, edit, update or destroy";
        }
        mask = mask | bit;
    }
    return mask;
}

# Laravel's PendingResourceRegistration and
# PendingSingletonResourceRegistration. Its strings are borrowed until
# register(), which adds the routes in Laravel's order: index, create,
# store, show, edit, update, destroy. Every action that the resource kind,
# only(), except(), creatable() and destroyable() select must have a
# handler.
struct PendingResource {
    group: *RouteGroup,
    kind: int,
    path: string,
    resourceName: string,
    parameter: string,
    handlers: RouteHandler[7],
    provided: int,
    onlyMask: int,
    exceptMask: int,
    creatableResource: bool,
    destroyableResource: bool,
    shallowResource: bool,
    baseName: string,
    routeNames: string[7],
    middlewareNames: string[8],
    middlewareActions: int[8],
    middlewareExcluded: bool[8],
    middlewareCount: int,
    whereNames: string[8],
    wherePatterns: string[8],
    whereCount: int,
    missingHandler: RouteHandler,
    hasMissing: bool,
    trashedMask: int,
    registered: bool,

    frame create(group: *RouteGroup, kind: int, path: string, name: string, parameter: string) ret PendingResource {
        local singleton: bool = kind >= RESOURCE_KIND_SINGLETON;
        local trimmed: StringBuilder = StringBuilder.new(32);
        appendSlashTrimmed(&trimmed, path);
        local empty: bool = trimmed.len() == 0;
        trimmed.destroy();
        if (empty || (name == nullptr) || (name[0] == 0)) {
            throw "A resource requires a collection path and name";
        }
        if (!singleton) {
            if ((parameter == nullptr) || (parameter[0] == 0)) {
                throw "A resource requires a collection path, name, and parameter";
            }
            loop (local i: int = 0; parameter[i] != 0; i = i + 1) {
                if (!unreserved(parameter[i])) {
                    throw "Invalid resource parameter";
                }
            }
        }
        local pending: PendingResource;
        pending.group = group;
        pending.kind = kind;
        pending.path = path;
        pending.resourceName = name;
        pending.parameter = parameter;
        loop (local i: int = 0; i < 7; i = i + 1) {
            pending.handlers[i] = noMiddleware;
            pending.routeNames[i] = nullptr;
        }
        pending.provided = 0;
        pending.onlyMask = 127;
        pending.exceptMask = 0;
        pending.creatableResource = false;
        pending.destroyableResource = false;
        pending.shallowResource = false;
        pending.baseName = nullptr;
        pending.middlewareCount = 0;
        pending.whereCount = 0;
        pending.missingHandler = noMiddleware;
        pending.hasMissing = false;
        pending.trashedMask = 0;
        pending.registered = false;
        return pending;
    }

    # The handler of one action by name ("index", ..., "destroy").
    frame action(this: *PendingResource, action: string, handler: RouteHandler) ret *PendingResource {
        local bit: int = resourceActionMask(action);
        loop (local i: int = 0; i < 7; i = i + 1) {
            if (bit == (1 << i)) {
                this.handlers[i] = handler;
                this.provided = this.provided | bit;
                return this;
            }
        }
        throw "action() takes exactly one resource action";
    }

    # The index, store, show, update and destroy handlers. A singleton
    # ignores index.
    frame actions(this: *PendingResource, actions: ApiResourceActions) ret *PendingResource {
        this.handlers[0] = actions.index;
        this.handlers[2] = actions.store;
        this.handlers[3] = actions.show;
        this.handlers[5] = actions.update;
        this.handlers[6] = actions.destroy;
        this.provided = this.provided | 1 | 4 | 8 | 32 | 64;
        return this;
    }

    # The create and edit form handlers.
    frame forms(this: *PendingResource, forms: ResourceForms) ret *PendingResource {
        this.handlers[1] = forms.create;
        this.handlers[4] = forms.edit;
        this.provided = this.provided | 2 | 16;
        return this;
    }

    # ->only(['index', 'show']) as "index,show": register only these.
    frame only(this: *PendingResource, list: string) ret *PendingResource {
        this.onlyMask = resourceActionMask(list);
        return this;
    }

    # ->missing($callback): every route of the resource answers with
    # `handler` when its implicit model binding finds no model.
    frame missing(this: *PendingResource, handler: RouteHandler) ret *PendingResource {
        this.missingHandler = handler;
        this.hasMissing = true;
        return this;
    }

    # ->withTrashed($methods): the listed actions (show, edit and update
    # when `list` is empty or null) resolve soft-deleted models.
    frame withTrashed(this: *PendingResource, list: string) ret *PendingResource {
        if ((list == nullptr) || (list[0] == 0)) {
            this.trashedMask = 8 | 16 | 32;
        } else {
            this.trashedMask = resourceActionMask(list);
        }
        return this;
    }

    # ->except(['destroy']) as "destroy": register every other action.
    frame except(this: *PendingResource, list: string) ret *PendingResource {
        this.exceptMask = resourceActionMask(list);
        return this;
    }

    # ->names('photo'): route names start with `base` instead of the
    # resource name, as in "photo.index".
    frame names(this: *PendingResource, base: string) ret *PendingResource {
        if ((base == nullptr) || (base[0] == 0)) {
            throw "A resource name cannot be empty";
        }
        this.baseName = base;
        return this;
    }

    # ->name('show', 'photos.view'): the full route name of one action.
    frame name(this: *PendingResource, action: string, routeName: string) ret *PendingResource {
        if ((routeName == nullptr) || (routeName[0] == 0)) {
            throw "A resource route name cannot be empty";
        }
        local bit: int = resourceActionMask(action);
        loop (local i: int = 0; i < 7; i = i + 1) {
            if (bit == (1 << i)) {
                this.routeNames[i] = routeName;
                return this;
            }
        }
        throw "name() takes exactly one resource action";
    }

    # ->shallow(): show, edit, update and destroy of a nested resource use
    # the last path segment ("/comments/{comment}" for
    # "/photos/{photo}/comments") and the last part of the resource name
    # ("comments.show").
    frame shallow(this: *PendingResource) ret *PendingResource {
        if (this.kind >= RESOURCE_KIND_SINGLETON) {
            throw "A singleton resource cannot be shallow";
        }
        this.shallowResource = true;
        return this;
    }

    # ->creatable() on a singleton: also create (web only), store and
    # destroy.
    frame creatable(this: *PendingResource) ret *PendingResource {
        if (this.kind < RESOURCE_KIND_SINGLETON) {
            throw "Only singleton resources are creatable";
        }
        this.creatableResource = true;
        return this;
    }

    # ->destroyable() on a singleton: also destroy.
    frame destroyable(this: *PendingResource) ret *PendingResource {
        if (this.kind < RESOURCE_KIND_SINGLETON) {
            throw "Only singleton resources are destroyable";
        }
        this.destroyableResource = true;
        return this;
    }

    # ->middleware('auth'): a middleware alias or group on every route.
    frame middleware(this: *PendingResource, name: string) ret *PendingResource {
        return this.addMiddleware(127, name, false);
    }

    # ->withoutMiddleware('auth') on every route.
    frame withoutMiddleware(this: *PendingResource, name: string) ret *PendingResource {
        return this.addMiddleware(127, name, true);
    }

    # ->middlewareFor('store,update', 'auth'): middleware on some actions,
    # after the resource's own middleware.
    frame middlewareFor(this: *PendingResource, actions: string, name: string) ret *PendingResource {
        return this.addMiddleware(resourceActionMask(actions), name, false);
    }

    # ->withoutMiddlewareFor('index,show', 'auth').
    frame withoutMiddlewareFor(this: *PendingResource, actions: string, name: string) ret *PendingResource {
        return this.addMiddleware(resourceActionMask(actions), name, true);
    }

    frame addMiddleware(this: *PendingResource, actions: int, name: string, excluded: bool) ret *PendingResource {
        if ((name == nullptr) || (name[0] == 0)) {
            throw "A resource middleware name cannot be empty";
        }
        if (this.middlewareCount >= RESOURCE_OPTION_LIMIT) {
            throw "A resource accepts at most 8 middleware options";
        }
        this.middlewareNames[this.middlewareCount] = name;
        this.middlewareActions[this.middlewareCount] = actions;
        this.middlewareExcluded[this.middlewareCount] = excluded;
        this.middlewareCount = this.middlewareCount + 1;
        return this;
    }

    # ->where(['photo' => '[0-9]+']) for one parameter.
    frame where(this: *PendingResource, name: string, source: string) ret *PendingResource {
        if (this.whereCount >= RESOURCE_OPTION_LIMIT) {
            throw "A resource accepts at most 8 where constraints";
        }
        this.whereNames[this.whereCount] = name;
        this.wherePatterns[this.whereCount] = source;
        this.whereCount = this.whereCount + 1;
        return this;
    }

    # The actions this registration adds, as bits.
    frame selected(this: *PendingResource) ret int {
        local mask: int = 127;
        if (this.kind == RESOURCE_KIND_API) {
            mask = 1 | 4 | 8 | 32 | 64;
        } else if (this.kind == RESOURCE_KIND_SINGLETON) {
            mask = 8 | 16 | 32;
            if (this.creatableResource) {
                mask = mask | 2 | 4 | 64;
            }
        } else if (this.kind == RESOURCE_KIND_API_SINGLETON) {
            mask = 8 | 32;
            if (this.creatableResource) {
                mask = mask | 4 | 64;
            }
        }
        if ((this.kind >= RESOURCE_KIND_SINGLETON) && this.destroyableResource) {
            mask = mask | 64;
        }
        return mask & this.onlyMask & ~this.exceptMask;
    }

    # Adds the routes; any conflict removes all of them again.
    frame register(this: *PendingResource) {
        if (this.registered) {
            throw "A pending resource can only be registered once";
        }
        local mask: int = this.selected();
        if ((mask & ~this.provided) != 0) {
            throw "A selected resource action has no handler";
        }
        this.registered = true;
        local group: *RouteGroup = this.group;
        local routes: *Routes = group.routes;
        local router: *Router = group.router;
        local registered: int = router.routes.len();
        local entries: int = routes.count();
        local complete: bool = false;
        local committed: *bool = &complete;
        defer {
            if (!committed[0]) {
                routes.rollback(router, registered, entries);
            }
        }
        local singleton: bool = this.kind >= RESOURCE_KIND_SINGLETON;
        # Route::resource('photos') and ('/photos/') both mean /photos.
        local base: StringBuilder = StringBuilder.new(64);
        local baseOwner: *StringBuilder = &base;
        defer baseOwner.destroy();
        appendRouteUri(&base, nullptr, this.path);
        local path: string = base.toString();
        local member: StringBuilder = StringBuilder.new(64);
        local memberOwner: *StringBuilder = &member;
        defer memberOwner.destroy();
        local memberName: string = this.resourceName;
        if (this.shallowResource) {
            local slash: int = -1;
            loop (local i: int = 0; path[i] != 0; i = i + 1) {
                if (path[i] == '/') {
                    slash = i;
                }
            }
            if ((path[slash + 1] == '{') || (path[slash + 1] == 0)) {
                throw "A shallow resource path must end with a static segment";
            }
            member.append(&path[slash]);
            loop (local i: int = 0; this.resourceName[i] != 0; i = i + 1) {
                if (this.resourceName[i] == '.') {
                    memberName = &this.resourceName[i + 1];
                }
            }
        } else {
            member.append(path);
        }
        if (!singleton) {
            member.append("/{");
            member.append(this.parameter);
            member.appendChar('}');
        }
        local uri: StringBuilder = StringBuilder.new(64);
        local uriOwner: *StringBuilder = &uri;
        defer uriOwner.destroy();
        local routeName: StringBuilder = StringBuilder.new(64);
        local routeNameOwner: *StringBuilder = &routeName;
        defer routeNameOwner.destroy();
        loop (local i: int = 0; i < 7; i = i + 1) {
            if ((mask & (1 << i)) == 0) {
                continue;
            }
            # index, create and store use the collection path; a singleton
            # uses its path for every action.
            local onMember: bool = (i >= 3) || singleton;
            uri.clear();
            if (onMember && !(singleton && (i == 1))) {
                uri.append(member.toString());
            } else {
                uri.append(path);
            }
            if (i == 1) {
                uri.appendChar('/');
                uri.append(routes.createVerb);
            } else if (i == 4) {
                uri.appendChar('/');
                uri.append(routes.editVerb);
            }
            routeName.clear();
            if (this.routeNames[i] != nullptr) {
                routeName.append(this.routeNames[i]);
            } else {
                if (this.baseName != nullptr) {
                    routeName.append(this.baseName);
                } else if (onMember && !singleton) {
                    routeName.append(memberName);
                } else {
                    routeName.append(this.resourceName);
                }
                routeName.appendChar('.');
                routeName.append(RESOURCE_ACTION_NAMES[i]);
            }
            local child: RouteGroup = group[0];
            loop (local m: int = 0; m < this.middlewareCount; m = m + 1) {
                if ((this.middlewareActions[m] & (1 << i)) != 0) {
                    if (this.middlewareExcluded[m]) {
                        child.withoutMiddleware(this.middlewareNames[m]);
                    } else {
                        child.withMiddleware(this.middlewareNames[m]);
                    }
                }
            }
            loop (local w: int = 0; w < this.whereCount; w = w + 1) {
                child.where(this.whereNames[w], this.wherePatterns[w]);
            }
            local methods: RouteMethods = RouteMethods.one(HttpMethod.GET);
            if (i == 2) {
                methods = RouteMethods.one(HttpMethod.POST);
            } else if (i == 5) {
                local put: RouteMethods = RouteMethods.one(HttpMethod.PUT);
                methods = put.with(HttpMethod.PATCH);
            } else if (i == 6) {
                methods = RouteMethods.one(HttpMethod.DELETE);
            }
            local definition: RouteDefinition = child.matchMethods(methods, uri.toString(), routeName.toString(), this.handlers[i]);
            if (this.hasMissing) {
                definition.missing(this.missingHandler);
            }
            if ((this.trashedMask & (1 << i)) != 0) {
                definition.withTrashed();
            }
        }
        complete = true;
    }
}

struct RouteDefinition {
    entry: *RouteEntry,

    # ->missing($callback): the response when the route's implicit model
    # binding finds no model, instead of the 404.
    frame missing(this: RouteDefinition, handler: RouteHandler) ret RouteDefinition {
        this.entry.missingHandler = handler;
        this.entry.hasMissing = true;
        return this;
    }

    # ->withTrashed(): the route's model bindings may resolve soft-deleted
    # models.
    frame withTrashed(this: RouteDefinition) ret RouteDefinition {
        this.entry.trashed = true;
        return this;
    }

    frame where(this: RouteDefinition, name: string, source: string) ret RouteDefinition {
        if ((name == nullptr) || !patternHasParameter(this.entry.info.pattern, name)) {
            throw "A where() constraint must name one of the route's parameters";
        }
        this.entry.constrain(RouteConstraint.create(name, source));
        this.entry.refresh();
        return this;
    }

    # Route::defaults(): `value` stands in for `name` when the request does
    # not supply it, such as an absent optional parameter or a parameter
    # the route does not have.
    frame defaults(this: RouteDefinition, name: string, value: string) ret RouteDefinition {
        if ((name == nullptr) || (name[0] == 0) || (value == nullptr)) {
            throw "A route default requires a parameter name and a value";
        }
        this.entry.setDefault(name, value);
        return this;
    }

    frame whereNumber(this: RouteDefinition, name: string) ret RouteDefinition {
        return this.where(name, "[0-9]+");
    }

    frame whereAlpha(this: RouteDefinition, name: string) ret RouteDefinition {
        return this.where(name, "[a-zA-Z]+");
    }

    frame whereAlphaNumeric(this: RouteDefinition, name: string) ret RouteDefinition {
        return this.where(name, "[a-zA-Z0-9]+");
    }

    frame whereUuid(this: RouteDefinition, name: string) ret RouteDefinition {
        return this.where(name, "[\\da-fA-F]{8}-[\\da-fA-F]{4}-[\\da-fA-F]{4}-[\\da-fA-F]{4}-[\\da-fA-F]{12}");
    }

    frame whereUlid(this: RouteDefinition, name: string) ret RouteDefinition {
        return this.where(name, "[0-7][0-9a-hjkmnp-tv-zA-HJKMNP-TV-Z]{25}");
    }

    # One of `values`, each matched literally.
    frame whereIn(this: RouteDefinition, name: string, values: *Array<string>) ret RouteDefinition {
        local source: String = alternationOf(values);
        local owner: *String = &source;
        defer owner.destroy();
        return this.where(name, source.data);
    }
}

# Str::is($pattern, $value): `*` matches any run of characters.
frame routeNameMatches(pattern: string, value: string) ret bool {
    if (pattern[0] == 0) {
        return value[0] == 0;
    }
    if (pattern[0] == '*') {
        loop (local i: int = 0; ; i = i + 1) {
            if (routeNameMatches(&pattern[1], &value[i])) {
                return true;
            }
            if (value[i] == 0) {
                return false;
            }
        }
    }
    if ((value[0] == 0) || (pattern[0] != value[0])) {
        return false;
    }
    return routeNameMatches(&pattern[1], &value[1]);
}

# Route::currentRouteName(): the matched route's name, or null outside a
# named route.
frame currentRouteName(req: *Request) ret string {
    local name: string = req.state.get("route.name").unwrapOr(nullptr);
    if ((name == nullptr) || (name[0] == 0)) {
        return nullptr;
    }
    return name;
}

# $request->routeIs(...$patterns): whether the matched route's name
# matches one of the comma-separated patterns, where `*` is a wildcard.
frame routeIs(req: *Request, patterns: string) ret bool {
    local name: string = currentRouteName(req);
    if ((name == nullptr) || (patterns == nullptr)) {
        return false;
    }
    local one: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &one;
    defer owner.destroy();
    local i: int = 0;
    loop {
        if ((patterns[i] == ',') || (patterns[i] == 0)) {
            if ((one.len() > 0) && routeNameMatches(one.toString(), name)) {
                return true;
            }
            one.clear();
            if (patterns[i] == 0) {
                return false;
            }
        } else if (patterns[i] != ' ') {
            one.appendChar(patterns[i]);
        }
        i = i + 1;
    }
    return false;
}

# Runs the current route's missing() handler, if it has one.
frame routeMissing(req: *Request, res: *Response) ret bool {
    if (CURRENT_ROUTE == nullptr) {
        return false;
    }
    local entry: *RouteEntry = cast<*RouteEntry>(CURRENT_ROUTE);
    if (!entry.hasMissing) {
        return false;
    }
    entry.missingHandler(req, res);
    return true;
}

# Route::allowsTrashedBindings() for the current route.
frame routeAllowsTrashed() ret bool {
    if (CURRENT_ROUTE == nullptr) {
        return false;
    }
    local entry: *RouteEntry = cast<*RouteEntry>(CURRENT_ROUTE);
    return entry.trashed;
}
