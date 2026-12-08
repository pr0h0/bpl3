import [Router], [RouteHandler], [Request], [Response], [HttpMethod], knownHttpMethods from "bpl-express";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [Map] from "std/map.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import malloc, free, strcmp from "std/c.bpl";

export [Routes];
export [RouteGroup];
export [RouteInfo];
export [RouteMethods];
export [ApiResourceActions];
export [ResourceForms];
export [Middleware];
export [MiddlewareNext];
export [ParameterizedMiddleware];
export [MiddlewareArguments];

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
}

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
    compiled: String,
    shape: String,
    handler: RouteHandler,
    before: RouteHandler,
    steps: Array<*MiddlewareLayer>,

    frame handle(this: *RouteEntry, req: *Request, res: *Response) {
        req.setState("route.name", this.info.name);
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
    named: Array<NamedMiddleware>,
    arguments: Array<String>,
    priority: Array<string>,

    frame new() ret Routes {
        local routes: Routes;
        routes.entries = Array<*RouteEntry>.new(0);
        routes.layers = Array<*MiddlewareLayer>.new(0);
        routes.named = Array<NamedMiddleware>.new(0);
        routes.arguments = Array<String>.new(0);
        routes.priority = Array<string>.new(0);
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
        this.addMethods(router, RouteMethods.one(method), pattern, name, layers, middleware, handler);
    }

    frame rollback(this: *Routes, router: *Router, registered: int, entries: int) {
        router.routes.truncate(registered);
        loop (this.entries.len() > entries) {
            local route: *RouteEntry = this.entries.pop();
            route.destroy();
        }
    }

    frame addMethods(this: *Routes, router: *Router, methods: RouteMethods, pattern: string, name: string, layers: *MiddlewareLayer, middleware: RouteHandler, handler: RouteHandler) {
        if ((name == nullptr) || (name[0] == 0) || !methods.includes(methods.primary) || (methods.mask > 255)) {
            throw "A route requires a name and known HTTP methods";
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
            if (((route.info.methods.mask & methods.mask) != 0) && (strcmp(shape.toString(), route.shape.data) == 0)) {
                throw "Duplicate route pattern for this HTTP method";
            }
        }

        local entry: *RouteEntry = malloc(cast<ulong>(sizeof<RouteEntry>()));
        if (entry == nullptr) {
            throw "Route allocation failed";
        }
        local info: RouteInfo = RouteInfo { method: methods.primary, pattern: nullptr, name: nullptr, methods: methods };
        entry[0] = RouteEntry { info: info, compiled: String.new(nullptr), shape: String.new(nullptr), steps: Array<*MiddlewareLayer>.new(0), handler: handler, before: middleware };
        local registered: bool = false;
        local completed: *bool = &registered;
        defer {
            if (!completed[0]) {
                entry.destroy();
            }
        }
        this.middlewareSteps(layers, &entry.steps);
        entry.compiled.assign(compiled.toString());
        entry.shape.assign(shape.toString());
        local pathCopy: String = String.new(pattern);
        entry.info.pattern = pathCopy.data;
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
            if (methods.includes(known[i])) {
                router.on(known[i], entry.compiled.data, entry.handle);
            }
        }
        this.entries.push(entry);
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
        this.matchMethods(RouteMethods.one(method), path, name, handler);
    }

    frame matchMethods(this: *RouteGroup, methods: RouteMethods, path: string, name: string, handler: RouteHandler) {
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
        this.routes.addMethods(this.router, methods, full.toString(), name, this.layers, this.middleware, handler);
    }

    frame apiResource(this: *RouteGroup, path: string, name: string, parameter: string, actions: ApiResourceActions) {
        this.registerResource(path, name, parameter, actions, Option<ResourceForms>.None);
    }

    frame resource(this: *RouteGroup, path: string, name: string, parameter: string, actions: ApiResourceActions, forms: ResourceForms) {
        this.registerResource(path, name, parameter, actions, Option<ResourceForms>.Some(forms));
    }

    frame registerResource(this: *RouteGroup, path: string, name: string, parameter: string, actions: ApiResourceActions, forms: Option<ResourceForms>) {
        if ((path == nullptr) || (path[0] != '/') || (path[1] == 0) || (name == nullptr) || (name[0] == 0) || (parameter == nullptr) || (parameter[0] == 0)) {
            throw "A resource requires a collection path, name, and parameter";
        }
        loop (local i: int = 0; parameter[i] != 0; i = i + 1) {
            if (!unreserved(parameter[i])) {
                throw "Invalid resource parameter";
            }
        }
        local member: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &member;
        defer owner.destroy();
        member.append(path);
        member.append("/{");
        member.append(parameter);
        member.append("}");

        local routes: *Routes = this.routes;
        local router: *Router = this.router;
        local registered: int = router.routes.len();
        local entries: int = routes.count();
        local complete: bool = false;
        local committed: *bool = &complete;
        defer {
            if (!committed[0]) {
                routes.rollback(router, registered, entries);
            }
        }

        this.resourceRoute(RouteMethods.one(HttpMethod.GET), path, name, ".index", actions.index);
        if (forms.isSome()) {
            local web: ResourceForms = forms.unwrap();
            this.resourceForm(path, "/create", name, ".create", web.create);
        }
        this.resourceRoute(RouteMethods.one(HttpMethod.POST), path, name, ".store", actions.store);
        this.resourceRoute(RouteMethods.one(HttpMethod.GET), member.toString(), name, ".show", actions.show);
        if (forms.isSome()) {
            local web: ResourceForms = forms.unwrap();
            this.resourceForm(member.toString(), "/edit", name, ".edit", web.edit);
        }
        local put: RouteMethods = RouteMethods.one(HttpMethod.PUT);
        this.resourceRoute(put.with(HttpMethod.PATCH), member.toString(), name, ".update", actions.update);
        this.resourceRoute(RouteMethods.one(HttpMethod.DELETE), member.toString(), name, ".destroy", actions.destroy);
        complete = true;
    }

    frame resourceForm(this: *RouteGroup, base: string, segment: string, name: string, suffix: string, handler: RouteHandler) {
        local path: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &path;
        defer owner.destroy();
        path.append(base);
        path.append(segment);
        this.resourceRoute(RouteMethods.one(HttpMethod.GET), path.toString(), name, suffix, handler);
    }

    frame resourceRoute(this: *RouteGroup, methods: RouteMethods, path: string, name: string, suffix: string, handler: RouteHandler) {
        local full: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &full;
        defer owner.destroy();
        full.append(name);
        full.append(suffix);
        this.matchMethods(methods, path, full.toString(), handler);
    }

    frame get(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.GET, path, name, handler);
    }

    frame post(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.POST, path, name, handler);
    }
    frame put(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.PUT, path, name, handler);
    }

    frame patch(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.PATCH, path, name, handler);
    }

    frame delete(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.DELETE, path, name, handler);
    }

    frame options(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.OPTIONS, path, name, handler);
    }

    frame head(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.HEAD, path, name, handler);
    }

    frame query(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.on(HttpMethod.QUERY, path, name, handler);
    }

    frame any(this: *RouteGroup, path: string, name: string, handler: RouteHandler) {
        this.matchMethods(RouteMethods.all(), path, name, handler);
    }
}
