import [Router], [RouteHandler], [Request], [Response], [HttpMethod] from "bpl-express";
import [Array] from "std/array.bpl";
import [Map] from "std/map.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import malloc, free, strcmp from "std/c.bpl";

export [Routes];
export [RouteGroup];
export [RouteInfo];
export [Middleware];
export [MiddlewareNext];

struct RouteInfo {
    method: HttpMethod,
    pattern: string,
    name: string,
}

frame unreserved(ch: char) ret bool {
    return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '-') || (ch == '_') || (ch == '.') || (ch == '~');
}

frame dotSegment(value: string) ret bool {
    return (strcmp(value, ".") == 0) || (strcmp(value, "..") == 0);
}

# Compile complete {parameter} segments to Express patterns. The shape uses
# anonymous segments so routes that differ only in parameter names collide.
frame compilePattern(pattern: string, compiled: *StringBuilder, shape: *StringBuilder) {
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
    loop (pattern[i] != 0) {
        segment.clear();
        local parameter: bool = pattern[i] == '{';
        if (parameter) {
            i = i + 1;
            loop ((pattern[i] != '}') && unreserved(pattern[i])) {
                segment.appendChar(pattern[i]);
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
            compiled.appendChar(':');
            shape.appendChar(':');
        } else {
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

frame appendEncoded(builder: *StringBuilder, value: string) {
    if ((value == nullptr) || (value[0] == 0) || dotSegment(value)) {
        throw "Route parameter must be a nonempty path segment";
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

enum MiddlewareStep {
    Before(RouteHandler),
    Around(Middleware),
}

struct MiddlewareLayer {
    step: MiddlewareStep,
    previous: *MiddlewareLayer,
}

# Each continuation borrows a separate one-shot cursor on the current stack.
struct MiddlewareCall {
    steps: *Array<MiddlewareStep>,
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
        match (this.steps.get(this.index)) {
            MiddlewareStep.Before(handler) => {
                handler(this.request, this.response);
                next.run();
            },
            MiddlewareStep.Around(handler) => handler(this.request, this.response, next.run),
        };
    }
}

struct RouteEntry {
    info: RouteInfo,
    compiled: String,
    shape: String,
    handler: RouteHandler,
    before: RouteHandler,
    steps: Array<MiddlewareStep>,

    frame handle(this: *RouteEntry, req: *Request, res: *Response) {
        req.setState("route.name", this.info.name);
        local call: MiddlewareCall = MiddlewareCall { steps: &this.steps, handler: this.handler, before: this.before, request: req, response: res, index: this.steps.len() - 1, used: false };
        call.run();
    }

    frame destroy(this: *RouteEntry) {
        this.steps.destroy();
        this.compiled.destroy();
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

    frame new() ret Routes {
        local routes: Routes;
        routes.entries = Array<*RouteEntry>.new(0);
        routes.layers = Array<*MiddlewareLayer>.new(0);
        return routes;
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
    }

    frame appendLayer(this: *Routes, previous: *MiddlewareLayer, step: MiddlewareStep) ret *MiddlewareLayer {
        this.layers.reserve(this.layers.len() + 1);
        local layer: *MiddlewareLayer = malloc(cast<ulong>(sizeof<MiddlewareLayer>()));
        if (layer == nullptr) {
            throw "Middleware allocation failed";
        }
        layer[0] = MiddlewareLayer { step: step, previous: previous };
        this.layers.push(layer);
        return layer;
    }

    frame count(this: *Routes) ret int {
        return this.entries.len();
    }

    frame info(this: *Routes, index: int) ret RouteInfo {
        local route: *RouteEntry = this.entries.get(index);
        return route.info;
    }

    frame url(this: *Routes, name: string, parameters: *Map<string, string>) ret String {
        if (name == nullptr) {
            throw "Missing route name";
        }
        loop (local i: int = 0; i < this.entries.len(); i = i + 1) {
            local info: RouteInfo = this.info(i);
            if (strcmp(info.name, name) == 0) {
                return buildUrl(info.pattern, parameters);
            }
        }
        throw "Unknown route name";
    }

    frame add(this: *Routes, router: *Router, method: HttpMethod, pattern: string, name: string, middleware: RouteHandler, handler: RouteHandler) {
        this.addWithMiddleware(router, method, pattern, name, nullptr, middleware, handler);
    }

    frame addWithMiddleware(this: *Routes, router: *Router, method: HttpMethod, pattern: string, name: string, layers: *MiddlewareLayer, middleware: RouteHandler, handler: RouteHandler) {
        if ((name == nullptr) || (name[0] == 0) || (method == HttpMethod.UNKNOWN)) {
            throw "A route requires a name and an HTTP method";
        }
        local compiled: StringBuilder = StringBuilder.new(64);
        local compiledOwner: *StringBuilder = &compiled;
        defer compiledOwner.destroy();
        local shape: StringBuilder = StringBuilder.new(64);
        local shapeOwner: *StringBuilder = &shape;
        defer shapeOwner.destroy();
        compilePattern(pattern, &compiled, &shape);
        loop (local i: int = 0; i < this.entries.len(); i = i + 1) {
            local route: *RouteEntry = this.entries.get(i);
            if (strcmp(name, route.info.name) == 0) {
                throw "Duplicate route name";
            }
            if ((route.info.method == method) && (strcmp(shape.toString(), route.shape.data) == 0)) {
                throw "Duplicate route pattern for this HTTP method";
            }
        }

        local entry: *RouteEntry = malloc(cast<ulong>(sizeof<RouteEntry>()));
        if (entry == nullptr) {
            throw "Route allocation failed";
        }
        local info: RouteInfo = RouteInfo { method: method, pattern: nullptr, name: nullptr };
        entry[0] = RouteEntry { info: info, compiled: String.new(nullptr), shape: String.new(nullptr), steps: Array<MiddlewareStep>.new(0), handler: handler, before: middleware };
        local registered: bool = false;
        local completed: *bool = &registered;
        defer {
            if (!completed[0]) {
                entry.destroy();
            }
        }
        loop (local layer: *MiddlewareLayer = layers; layer != nullptr; layer = layer.previous) {
            entry.steps.push(layer.step);
        }
        entry.compiled.assign(compiled.toString());
        entry.shape.assign(shape.toString());
        local pathCopy: String = String.new(pattern);
        entry.info.pattern = pathCopy.data;
        local nameCopy: String = String.new(name);
        entry.info.name = nameCopy.data;
        this.entries.push(entry);
        try {
            router.on(method, entry.compiled.data, entry.handle);
        } catch {
            this.entries.pop();
            throw "Cannot register HTTP route";
        }
        registered = true;
    }
}

frame buildUrl(pattern: string, parameters: *Map<string, string>) ret String {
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
            loop (pattern[i] != '}') {
                key.appendChar(pattern[i]);
                i = i + 1;
            }
            if (parameters == nullptr) {
                throw "Missing route parameter";
            }
            local value: string = parameters.get(key.toString()).unwrapOr(nullptr);
            appendEncoded(&result, value);
            used = used + 1;
        } else {
            result.appendChar(pattern[i]);
        }
        i = i + 1;
    }
    if ((parameters != nullptr) && (parameters.size() != used)) {
        throw "Unexpected route parameters";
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

    frame new(routes: *Routes, router: *Router, prefix: string) ret RouteGroup {
        return RouteGroup { routes: routes, router: router, prefix: prefix, middleware: noMiddleware, layers: nullptr };
    }

    frame use(this: *RouteGroup, middleware: RouteHandler) {
        this.middleware = middleware;
    }

    frame appendMiddleware(this: *RouteGroup, handler: Middleware) {
        this.layers = this.routes.appendLayer(this.layers, MiddlewareStep.Around(handler));
    }

    frame group(this: *RouteGroup, prefix: string, configure: Lambda<void>(*RouteGroup)) {
        local path: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &path;
        defer owner.destroy();
        path.append(this.prefix);
        if ((prefix != nullptr) && (strcmp(prefix, "/") != 0)) {
            if ((prefix[0] != 0) && (prefix[0] != '/')) {
                throw "Group prefixes must begin with /";
            }
            path.append(prefix);
        }
        local child: RouteGroup = RouteGroup.new(this.routes, this.router, path.toString());
        child.layers = this.routes.appendLayer(this.layers, MiddlewareStep.Before(this.middleware));
        configure(&child);
    }

    frame on(this: *RouteGroup, method: HttpMethod, path: string, name: string, handler: RouteHandler) {
        if ((path == nullptr) || (path[0] != '/')) {
            throw "Route paths must begin with /";
        }
        local full: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &full;
        defer owner.destroy();
        full.append(this.prefix);
        if ((strcmp(path, "/") != 0) || (full.len() == 0)) {
            full.append(path);
        }
        this.routes.addWithMiddleware(this.router, method, full.toString(), name, this.layers, this.middleware, handler);
    }

    frame get(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.GET, path, name, handler);
    }

    frame post(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.POST, path, name, handler);
    }
}
