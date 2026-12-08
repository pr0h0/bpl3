import [Router], [RouteHandler], [Request], [Response], [HttpMethod] from "bpl-express";
import [Array] from "std/array.bpl";
import [Map] from "std/map.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import malloc, free, strcmp from "std/c.bpl";

export [Routes];
export [RouteGroup];
export [RouteInfo];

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

struct RouteEntry {
    info: RouteInfo,
    compiled: String,
    shape: String,
    handler: RouteHandler,
    middleware: RouteHandler,

    frame handle(this: *RouteEntry, req: *Request, res: *Response) {
        req.setState("route.name", this.info.name);
        this.middleware(req, res);
        if (!res.body_sent) {
            this.handler(req, res);
        }
    }

    frame destroy(this: *RouteEntry) {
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

    frame new() ret Routes {
        local routes: Routes;
        routes.entries = Array<*RouteEntry>.new(0);
        return routes;
    }

    frame destroy(this: *Routes) {
        loop (local i: int = 0; i < this.entries.len(); i = i + 1) {
            local route: *RouteEntry = this.entries.get(i);
            route.destroy();
        }
        this.entries.destroy();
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
        entry[0] = RouteEntry { info: info, compiled: String.new(nullptr), shape: String.new(nullptr), middleware: middleware, handler: handler };
        local registered: bool = false;
        local completed: *bool = &registered;
        defer {
            if (!completed[0]) {
                entry.destroy();
            }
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

    frame new(routes: *Routes, router: *Router, prefix: string) ret RouteGroup {
        return RouteGroup { routes: routes, router: router, prefix: prefix, middleware: noMiddleware };
    }

    frame use(this: *RouteGroup, middleware: RouteHandler) {
        this.middleware = middleware;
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
        this.routes.add(this.router, method, full.toString(), name, this.middleware, handler);
    }

    frame get(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.GET, path, name, handler);
    }

    frame post(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.POST, path, name, handler);
    }
}
