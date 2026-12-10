import [HttpParser], releaseStrings from "bpl-http-parser";
import [Request], [Response], [HttpMethod], httpMethodName, knownHttpMethods from "./http.bpl";
import [Array] from "std/array.bpl";
import [Map] from "std/map.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strncmp, strlen, printf, malloc, free from "./libc.bpl";

export [Router];
export [RouteHandler];
export [RouteGuard];

type RouteHandler = Lambda<void>(*Request, *Response);
# Decides whether a route whose path matched accepts the request, given the
# route's decoded parameters. A rejected route falls through to later routes,
# as if its path had not matched.
type RouteGuard = Lambda<bool>(*Map<string, string>);

frame acceptAllRoutes(_params: *Map<string, string>) ret bool {
    return true;
}

struct Route {
    method: HttpMethod,
    path: string,
    handler: RouteHandler,
    guard: RouteGuard,
    guarded: bool,
    # Fallback routes are tried after every other route.
    fallback: bool,
}

struct SubRouter {
    prefix: string,
    router: *void,
    # *Router
    # *Router
}

frame defaultNotFoundHandler(_req: *Request, res: *Response) {
    res.status(404).send("Cannot match path");
}

# Returns the mounted path view, or nullptr when the prefix does not match a
# complete path segment.
frame mountedPath(prefix: string, path: string) ret string {
    local size: ulong = strlen(prefix);
    if (strncmp(path, prefix, size) != 0) {
        return nullptr;
    }
    if (strcmp(prefix, "/") == 0) {
        return path;
    }
    if (path[size] == 0) {
        return "/";
    }
    if (path[size] == '/') {
        return path + cast<long>(size);
    }
    return nullptr;
}

struct Router {
    routes: Array<Route>,
    middlewares: Array<RouteHandler>,
    subrouters: Array<SubRouter>,
    notFoundHandler: RouteHandler,
    methodFallback: bool,
    frame new() ret Router {
        local r: Router;
        r.routes = Array<Route>.new(16);
        r.middlewares = Array<RouteHandler>.new(16);
        r.subrouters = Array<SubRouter>.new(4);
        r.notFoundHandler = defaultNotFoundHandler;
        r.methodFallback = false;
        return r;
    }

    frame addMiddleware(this: *Router, handler: RouteHandler) {
        # Adds a middleware handler to the router.
        # Middlewares are executed in the order they are added, before any route matching logic.
        # If a middleware sends a response (via res.send, res.json, etc.), processing stops
        # and subsequent middlewares or path-matching routes are NOT executed.
        this.middlewares.push(handler);
    }

    frame useRouter(this: *Router, path: string, router: *Router) {
        # Mounts a sub-router at a specific path prefix.
        # Example: if mounted at "/api", a route "/users" inside the sub-router
        # will match requests to "/api/users".
        # The sub-router's middlewares will run after the parent's logic delegates to it.
        # Req.path is temporarily rewritten (striped of prefix) during sub-router execution.
        local sr: SubRouter;
        sr.prefix = path;
        sr.router = router;
        this.subrouters.push(sr);
    }

    frame ping(this: *Router) {
        printf("PING\n");
    }

    frame useNotFound(this: *Router, handler: RouteHandler) {
        this.notFoundHandler = handler;
    }

    # Whether useNotFound replaced the default 404 handler.
    frame hasNotFoundHandler(this: *Router) ret bool {
        return this.notFoundHandler != defaultNotFoundHandler;
    }

    frame get(this: *Router, path: string, handler: RouteHandler) {
        this.on(HttpMethod.GET, path, handler);
    }

    frame post(this: *Router, path: string, handler: RouteHandler) {
        this.on(HttpMethod.POST, path, handler);
    }

    frame put(this: *Router, path: string, handler: RouteHandler) {
        this.on(HttpMethod.PUT, path, handler);
    }

    frame delete(this: *Router, path: string, handler: RouteHandler) {
        this.on(HttpMethod.DELETE, path, handler);
    }

    frame on(this: *Router, method: HttpMethod, path: string, handler: RouteHandler) {
        this.routes.push(Route { method: method, path: path, handler: handler, guard: acceptAllRoutes, guarded: false, fallback: false });
    }

    # Registers a route that also has to pass `guard` once its path matches.
    frame onGuarded(this: *Router, method: HttpMethod, path: string, handler: RouteHandler, guard: RouteGuard) {
        this.routes.push(Route { method: method, path: path, handler: handler, guard: guard, guarded: true, fallback: false });
    }

    # Points every route registered with the path pointer `previous` at
    # `path` and guards it with `guard`. Routes borrow their paths, so a
    # caller that rebuilds a path calls this before releasing the old one.
    frame retarget(this: *Router, previous: string, path: string, guard: RouteGuard) {
        loop (local i: int = 0; i < this.routes.len(); i = i + 1) {
            local route: *Route = this.routes.getRef(i);
            if (cast<*void>(route.path) == cast<*void>(previous)) {
                route.path = path;
                route.guard = guard;
                route.guarded = true;
            }
        }
    }

    # Marks every route registered with the path pointer `path` as a
    # fallback, tried only after all other routes, as Laravel's
    # Route::fallback().
    frame markFallback(this: *Router, path: string) {
        loop (local i: int = 0; i < this.routes.len(); i = i + 1) {
            local route: *Route = this.routes.getRef(i);
            if (cast<*void>(route.path) == cast<*void>(path)) {
                route.fallback = true;
            }
        }
    }

    # Whether `route` matches `path`, including its guard. The guard sees the
    # parameters in a scratch map, so a rejected route leaves none behind.
    frame accepts(this: *Router, route: *Route, path: string) ret bool {
        if (!this.matchPath(route.path, path, nullptr)) {
            return false;
        }
        if (!route.guarded) {
            return true;
        }
        local scratch: Map<string, string> = Map<string, string>.new();
        local scratchOwner: *Map<string, string> = &scratch;
        defer releaseStrings(scratchOwner);
        this.matchPath(route.path, path, &scratch);
        local guard: RouteGuard = route.guard;
        return guard(&scratch);
    }
    # Registers `handler` for GET, POST, PUT, DELETE, PATCH, OPTIONS and QUERY (HEAD
    # falls back to GET).
    frame all(this: *Router, path: string, handler: RouteHandler) {
        this.on(HttpMethod.GET, path, handler);
        this.on(HttpMethod.POST, path, handler);
        this.on(HttpMethod.PUT, path, handler);
        this.on(HttpMethod.DELETE, path, handler);
        this.on(HttpMethod.PATCH, path, handler);
        this.on(HttpMethod.OPTIONS, path, handler);
        this.on(HttpMethod.QUERY, path, handler);
    }
    frame patch(this: *Router, path: string, handler: RouteHandler) {
        this.on(HttpMethod.PATCH, path, handler);
    }
    frame options(this: *Router, path: string, handler: RouteHandler) {
        this.on(HttpMethod.OPTIONS, path, handler);
    }
    frame head(this: *Router, path: string, handler: RouteHandler) {
        this.on(HttpMethod.HEAD, path, handler);
    }
    frame destroy(this: *Router) {
        this.routes.destroy();
        this.middlewares.destroy();
        this.subrouters.destroy();
    }

    frame tryHandle(this: *Router, req: *Request, res: *Response) ret bool {
        # Run middlewares
        local m_i: int = 0;
        loop (m_i < this.middlewares.len()) {
            local ware: RouteHandler = this.middlewares.get(m_i);
            ware(req, res);
            if (res.body_sent) {
                return true;
            }
            m_i = m_i + 1;
        }

        # Check subrouters
        local s_i: int = 0;
        loop (s_i < this.subrouters.len()) {
            local sr: SubRouter = this.subrouters.get(s_i);
            local childPath: string = mountedPath(sr.prefix, req.path);
            if (childPath != nullptr) {
                local oldPath: string = req.path;
                defer {
                    req.path = oldPath;
                }
                req.path = childPath;
                local sub: *Router = cast<*Router>(sr.router);
                if (sub.tryHandle(req, res)) {
                    return true;
                }
            }
            s_i = s_i + 1;
        }

        return this.dispatchRoutes(req, res, false) || this.dispatchRoutes(req, res, true);
    }

    # Runs the first matching route among the fallback or the other routes.
    frame dispatchRoutes(this: *Router, req: *Request, res: *Response, fallback: bool) ret bool {
        # Explicit HEAD handlers take priority over GET fallback.
        if (req.method == HttpMethod.HEAD) {
            loop (local h: int = 0; h < this.routes.len(); h = h + 1) {
                local candidate: Route = this.routes.get(h);
                if ((candidate.fallback == fallback) && (candidate.method == HttpMethod.HEAD) && this.accepts(&candidate, req.path)) {
                    this.matchPath(candidate.path, req.path, &req.params);
                    req.setState("request.route", candidate.path);
                    candidate.handler(req, res);
                    return true;
                }
            }
        }
        local i: int = 0;
        loop (i < this.routes.len()) {
            local route: Route = this.routes.get(i);
            if ((route.fallback == fallback) && ((route.method == req.method) || ((req.method == HttpMethod.HEAD) && (route.method == HttpMethod.GET)))) {
                if (this.accepts(&route, req.path)) {
                    this.matchPath(route.path, req.path, &req.params);
                    req.setState("request.route", route.path);
                    route.handler(req, res);
                    return true;
                }
            }
            i = i + 1;
        }
        return false;
    }

    # Opt in to 405/Allow and automatic OPTIONS for known paths. Explicit
    # routes and middleware still take precedence.
    frame useMethodFallback(this: *Router) {
        this.methodFallback = true;
    }

    frame collectMethods(this: *Router, path: string, methods: *Array<HttpMethod>) {
        loop (local i: int = 0; i < this.routes.len(); i = i + 1) {
            local route: Route = this.routes.get(i);
            if (!methods.contains(route.method) && this.accepts(&route, path)) {
                methods.push(route.method);
            }
        }
        loop (local i: int = 0; i < this.subrouters.len(); i = i + 1) {
            local mount: SubRouter = this.subrouters.get(i);
            local childPath: string = mountedPath(mount.prefix, path);
            if (childPath != nullptr) {
                local child: *Router = cast<*Router>(mount.router);
                child.collectMethods(childPath, methods);
            }
        }
    }

    frame sendMethodFallback(this: *Router, req: *Request, res: *Response) ret bool {
        local methods: Array<HttpMethod> = Array<HttpMethod>.new(8);
        local methodsOwner: *Array<HttpMethod> = &methods;
        defer methodsOwner.destroy();
        this.collectMethods(req.path, &methods);
        if (methods.contains(HttpMethod.GET) && !methods.contains(HttpMethod.HEAD)) {
            methods.push(HttpMethod.HEAD);
        }
        local allow: StringBuilder = StringBuilder.new(48);
        local allowOwner: *StringBuilder = &allow;
        defer allowOwner.destroy();
        local verbs: HttpMethod[8] = knownHttpMethods();
        local separator: string = (req.method == HttpMethod.OPTIONS) ? "," : ", ";
        loop (local i: int = 0; i < 8; i = i + 1) {
            if (methods.contains(verbs[i])) {
                if (allow.len() > 0) {
                    allow.append(separator);
                }
                allow.append(httpMethodName(verbs[i]));
            }
        }
        if (allow.len() == 0) {
            return false;
        }
        res.setHeader("Allow", allow.toString());
        if (req.method == HttpMethod.OPTIONS) {
            res.status(200).end();
        } else {
            res.status(405).text("Method Not Allowed");
        }
        return true;
    }

    frame handle(this: *Router, req: *Request, res: *Response) {
        if (this.tryHandle(req, res)) {
            return;
        }
        if (!this.methodFallback || !this.sendMethodFallback(req, res)) {
            this.notFoundHandler(req, res);
        }
    }

    frame matchPath(this: *Router, routePath: string, reqPath: string, params: *Map<string, string>) ret bool {
        # Matches a route path pattern against the actual request path.
        # Supports:
        # 1. Exact match: "/foo/bar" matches "/foo/bar"
        # 2. Parameters: "/users/:id" matches "/users/123", extracting id="123"
        # 3. Wildcards: "/files/*" matches "/files/foo.jpg", "/files/a/b/c"
        #    The '*' character must be at the end of a segment or path to act as a wildcard.

        # Pass 1: Check match
        local r_idx: int = 0;
        local q_idx: int = 0;
        local r_len: int = cast<int>(strlen(routePath));
        local q_len: int = cast<int>(strlen(reqPath));

        local wildcard: int = -1;
        loop ((r_idx < r_len) && (q_idx < q_len)) {
            if ((routePath[r_idx] == '*') && (r_idx == (r_len - 1))) {
                wildcard = q_idx;
                r_idx = r_len;
                q_idx = q_len;
                break;
            }
            # Check for parameter
            if (routePath[r_idx] == ':') {
                if ((reqPath[q_idx] == '/') || ((r_idx + 1) == r_len) || (routePath[r_idx + 1] == '/')) {
                    return false;
                }
                # Skip route segment
                loop ((r_idx < r_len) && (routePath[r_idx] != '/')) {
                    r_idx = r_idx + 1;
                }
                # Skip req segment
                local seg_start: int = q_idx;
                loop ((q_idx < q_len) && (reqPath[q_idx] != '/')) {
                    q_idx = q_idx + 1;
                }
                # Validate the escapes here, so a failed match adds no
                # parameters to `params` for a later route to see.
                local checked: string = HttpParser.decode(&reqPath[seg_start], cast<long>(q_idx - seg_start), false);
                if (checked == nullptr) {
                    return false;
                }
                free(checked);
            } else {
                if (routePath[r_idx] != reqPath[q_idx]) {
                    return false;
                }
                r_idx = r_idx + 1;
                q_idx = q_idx + 1;
            }
        }

        # Check for trailing *
        if (r_idx < r_len) {
            if ((routePath[r_idx] == '*') && (r_idx == (r_len - 1))) {
                wildcard = q_idx;
                r_idx = r_len;
                q_idx = q_len;
            }
        }
        # Check if both ended
        if ((r_idx != r_len) || (q_idx != q_len)) {
            return false;
        }
        if (wildcard >= 0) {
            local rest: string = HttpParser.decode(&reqPath[wildcard], cast<long>(q_len - wildcard), false);
            if (rest == nullptr) {
                return false;
            }
            free(rest);
        }
        if (params == nullptr) {
            return true;
        }
        # Pass 2: Extract params
        r_idx = 0;
        q_idx = 0;
        loop ((r_idx < r_len) && (q_idx < q_len)) {
            if ((routePath[r_idx] == '*') && (r_idx == (r_len - 1))) {
                break;
            }
            if (routePath[r_idx] == ':') {
                r_idx = r_idx + 1; # Skip ':'
                local key_start: int = r_idx;
                loop ((r_idx < r_len) && (routePath[r_idx] != '/')) {
                    r_idx = r_idx + 1;
                }
                local key_len: int = r_idx - key_start;
                local val_start: int = q_idx;
                loop ((q_idx < q_len) && (reqPath[q_idx] != '/')) {
                    q_idx = q_idx + 1;
                }
                local val_len: int = q_idx - val_start;
                # Allocate and copy
                local key_str: *char = malloc(cast<ulong>(key_len + 1));
                local val_str: *char = malloc(cast<ulong>(val_len + 1));

                if ((key_str == nullptr) || (val_str == nullptr)) {
                    free(key_str);
                    free(val_str);
                    throw "Route parameter allocation failed";
                }
                local k: int = 0;
                loop (k < key_len) {
                    key_str[k] = routePath[key_start + k];
                    k = k + 1;
                }
                key_str[key_len] = '\0';

                local v: int = 0;
                loop (v < val_len) {
                    val_str[v] = reqPath[val_start + v];
                    v = v + 1;
                }
                val_str[val_len] = '\0';

                # Path parameters are percent-decoded (`John%20Doe` is
                # `John Doe`); `+` stays literal in paths. Pass 1 rejected
                # invalid escapes and `%00`.
                local decoded: string = HttpParser.decode(val_str, cast<long>(val_len), false);
                free(val_str);
                HttpParser.put(params, key_str, decoded);
            } else {
                r_idx = r_idx + 1;
                q_idx = q_idx + 1;
            }
        }
        # A trailing wildcard captures the (decoded) rest of the path as "*".
        if (wildcard >= 0) {
            local key: string = malloc(2);
            if (key == nullptr) {
                throw "Route parameter allocation failed";
            }
            key[0] = '*';
            key[1] = '\0';
            HttpParser.put(params, key, HttpParser.decode(&reqPath[wildcard], cast<long>(q_len - wildcard), false));
        }
        return true;
    }
}
