import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { native } from "./helpers/webPackages";

test.skipIf(process.platform !== "linux")(
  "Laravel providers and named routes preserve lifecycle, captures, and parameter semantics",
  () => {
    native(String.raw`
import [Application], [Provider], [RouteGroup], [Request], [Response], [HttpMethod], [Console], boot from "bpl-laravel";
import [Array] from "std/array.bpl";
import [Map] from "std/map.bpl";
import [String] from "std/string.bpl";
import strcmp from "std/c.bpl";

struct Services {
    order: int,
}

frame registerFirst(services: *Services) {
    services.order = 1;
}
frame registerSecond(services: *Services) {
    services.order = services.order * 10 + 2;
}
frame startFirst(services: *Services, _app: *Application) {
    services.order = services.order * 10 + 3;
}
frame startSecond(services: *Services, _app: *Application) {
    services.order = services.order * 10 + 4;
}

struct Controller {
    status: int,
    frame show(this: *Controller, req: *Request, res: *Response) {
        if (strcmp(req.getParam("item").unwrap(), "a/b +é") != 0) {
            throw "Incorrect parameter";
        }
        if (strcmp(req.state.get("route.name").unwrap(), "items.show") != 0) {
            throw "Incorrect route name";
        }
        res.status(this.status).end();
    }
}
frame middleware(_req: *Request, res: *Response) {
    res.setHeader("X-Group", "api");
}
frame blocked(_req: *Request, res: *Response) {
    res.status(403).end();
}
frame unreachable(_req: *Request, _res: *Response) {
    throw "Middleware should have stopped the handler";
}
frame head(_req: *Request, res: *Response) {
    res.status(204).end();
}

frame echoArg(argc: int, argv: *string) ret int {
    if ((argc == 1) && (strcmp(argv[0], "argument") == 0)) {
        return 42;
    }
    return 1;
}

frame main() ret int {
    local console: Console = Console.new("fixture");
    local consoleOwner: *Console = &console;
    defer consoleOwner.destroy();
    console.register("echo", "Check argv forwarding", echoArg);
    try {
        console.register("echo", "Duplicate command", echoArg);
        return 16;
    } catch {
    }
    local arguments: string[3] = ["fixture", "echo", "argument"];
    if (console.run(3, &arguments[0]) != 42) { return 17; }

    local app: Application = Application.new();
    local appOwner: *Application = &app;
    defer appOwner.destroy();
    local services: Services = Services { order: 0 };
    local providers: Array<Provider<Services>> = Array<Provider<Services>>.new(2);
    local providersOwner: *Array<Provider<Services>> = &providers;
    defer providersOwner.destroy();
    providers.push(Provider<Services> { register: registerFirst, start: startFirst });
    providers.push(Provider<Services> { register: registerSecond, start: startSecond });
    boot<Services>(&app, &services, &providers);
    if (services.order != 1234) { return 1; }
    try {
        boot<Services>(&app, &services, &providers);
        return 2;
    } catch {
    }

    local controller: Controller = Controller { status: 201 };
    local api: RouteGroup = app.group("/api");
    api.use(middleware);
    local pattern: String = String.new("/items/{item}");
    api.get(pattern.data, "items.show", controller.show);
    pattern.destroy();
    api.on(HttpMethod.HEAD, "/items/{item}", "items.head", head);
    api.use(blocked);
    api.post("/items", "items.store", unreachable);
    try {
        api.get("/items/{different}", "items.duplicate", unreachable);
        return 3;
    } catch {
    }
    try {
        api.get("/dupe/{x}/{x}", "invalid", unreachable);
        return 4;
    } catch {
    }
    try {
        api.get("/somewhere", "items.show", unreachable);
        return 5;
    } catch {
    }
    local web: RouteGroup = app.group("");
    web.get("/", "index", head);
    if (app.routes.count() != 4) { return 6; }

    local params: Map<string, string> = Map<string, string>.new();
    local paramsOwner: *Map<string, string> = &params;
    defer paramsOwner.destroy();
    params.set("item", "a/b +é");
    local url: String = app.routes.url("items.show", &params);
    local urlOwner: *String = &url;
    defer urlOwner.destroy();
    if (strcmp(url.data, "/api/items/a%2Fb%20%2B%C3%A9") != 0) { return 7; }
    local root: String = app.routes.url("index", nullptr);
    local rootOwner: *String = &root;
    defer rootOwner.destroy();
    if (strcmp(root.data, "/") != 0) { return 8; }
    try {
        app.routes.url("items.show", nullptr);
        return 9;
    } catch {
    }
    params.set("item", "..");
    try {
        app.routes.url("items.show", &params);
        return 10;
    } catch {
    }
    params.set("item", "valid");
    params.set("excess", "value");
    try {
        app.routes.url("items.show", &params);
        return 11;
    } catch {
    }

    local req: Request = app.http.parseRequest("GET /api/items/a%2Fb%20%2B%C3%A9 HTTP/1.1\r\nHost: x\r\n\r\n");
    local reqOwner: *Request = &req;
    defer reqOwner.destroy();
    local res: Response = Response.new(-1);
    local resOwner: *Response = &res;
    defer resOwner.destroy();
    controller.status = 202;
    app.http.router.handle(&req, &res);
    if ((res.status_code != 202) || (strcmp(res.headers.get("x-group").unwrap(), "api") != 0)) { return 12; }

    local post: Request = app.http.parseRequest("POST /api/items HTTP/1.1\r\nHost: x\r\n\r\n");
    local postOwner: *Request = &post;
    defer postOwner.destroy();
    local denied: Response = Response.new(-1);
    local deniedOwner: *Response = &denied;
    defer deniedOwner.destroy();
    app.http.router.handle(&post, &denied);
    if (denied.status_code != 403) { return 13; }

    local missing: Request = app.http.parseRequest("GET /api/missing HTTP/1.1\r\nHost: x\r\n\r\n");
    local missingOwner: *Request = &missing;
    defer missingOwner.destroy();
    local fallback: Response = Response.new(-1);
    local fallbackOwner: *Response = &fallback;
    defer fallbackOwner.destroy();
    app.http.router.handle(&missing, &fallback);
    if ((fallback.status_code != 404) || fallback.headers.get("x-group").isSome()) { return 14; }

    local headReq: Request = app.http.parseRequest("HEAD /api/items/a HTTP/1.1\r\nHost: x\r\n\r\n");
    local headReqOwner: *Request = &headReq;
    defer headReqOwner.destroy();
    local headRes: Response = Response.new(-1);
    local headResOwner: *Response = &headRes;
    defer headResOwner.destroy();
    app.http.router.handle(&headReq, &headRes);
    if (headRes.status_code != 204) { return 15; }
    return 0;
}
`);
  },
  90_000,
);

test.skipIf(process.platform !== "linux")(
  "typed route actions gate requests and release models after a controller throws",
  () => {
    native(String.raw`
import [Application], [FormRequest], [ModelBinding], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [Validator] from "bpl-validation";
import [Option] from "std/option.bpl";
import strcmp from "std/c.bpl";

struct Model {
    key: string,
}

struct Input {
    title: string,
}

global resolves: int = 0;
global releases: int = 0;
global validations: int = 0;
global writes: int = 0;

frame resolveModel(key: string) ret Option<Model> {
    resolves += 1;
    if (strcmp(key, "item") == 0) {
        return Option<Model>.Some(Model { key: key });
    }
    return Option<Model>.None;
}
frame releaseModel(model: *Model) {
    if (strcmp(model.key, "item") == 0) {
        releases += 1;
    }
}
frame showModel(model: *Model, req: *Request, res: *Response) {
    if (strcmp(model.key, "item") != 0) {
        throw "Route did not load the expected model";
    }
    if (req.header("x-test-throw").isSome()) {
        throw "Controller failed";
    }
    res.status(204).end();
}
frame permit(req: *Request) ret bool {
    return req.header("x-test-allow").isSome();
}
frame rules(input: *Input, validator: *Validator) {
    validations += 1;
    validator.required("title", input.title);
}
frame store(input: *Input, _req: *Request, res: *Response) {
    if (strcmp(input.title, "ok") == 0) {
        writes += 1;
        res.status(201).end();
    }
}

frame dispatch(app: *Application, raw: string) ret int {
    local req: Request = app.http.parseRequest(raw);
    local reqOwner: *Request = &req;
    defer reqOwner.destroy();
    local res: Response = Response.new(-1);
    local resOwner: *Response = &res;
    defer resOwner.destroy();
    app.http.router.handle(&req, &res);
    return res.status_code;
}

frame main() ret int {
    local model: ModelBinding<Model> = ModelBinding<Model>.new("key", resolveModel, showModel, releaseModel);
    local form: FormRequest<Input> = FormRequest<Input>.new(32, permit, rules, store);
    local app: Application = Application.new();
    local appOwner: *Application = &app;
    defer appOwner.destroy();
    local routes: RouteGroup = app.group("");
    routes.get("/models/{key}", "models.show", model.handle);
    routes.get("/missing-key", "models.missing", model.handle);
    routes.post("/items", "items.store", form.handle);

    if (dispatch(&app, "GET /missing-key HTTP/1.1\r\nHost: x\r\n\r\n") != 404 || resolves != 0) { return 1; }
    if (dispatch(&app, "GET /models/unknown HTTP/1.1\r\nHost: x\r\n\r\n") != 404 || resolves != 1 || releases != 0) { return 2; }
    if (dispatch(&app, "GET /models/it%65m HTTP/1.1\r\nHost: x\r\n\r\n") != 204 || releases != 1) { return 3; }
    try {
        dispatch(&app, "GET /models/item HTTP/1.1\r\nHost: x\r\nX-Test-Throw: yes\r\n\r\n");
        return 4;
    } catch (message: string) {
        if (strcmp(message, "Controller failed") != 0 || releases != 2) { return 5; }
    }

    if (dispatch(&app, "POST /items HTTP/1.1\r\nHost: x\r\n\r\n") != 403) { return 6; }
    if (dispatch(&app, "POST /items HTTP/1.1\r\nHost: x\r\nX-Test-Allow: yes\r\n\r\n") != 415) { return 7; }
    if (dispatch(&app, "POST /items HTTP/1.1\r\nHost: x\r\nX-Test-Allow: yes\r\nContent-Type: application/json\r\nContent-Length: 1\r\n\r\n{") != 400) { return 8; }
    if (validations != 0 || writes != 0) { return 9; }
    if (dispatch(&app, "POST /items HTTP/1.1\r\nHost: x\r\nX-Test-Allow: yes\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}") != 422) { return 10; }
    if (validations != 1 || writes != 0) { return 11; }
    if (dispatch(&app, "POST /items HTTP/1.1\r\nHost: x\r\nX-Test-Allow: yes\r\nContent-Type: application/json\r\nContent-Length: 14\r\n\r\n{\"title\":\"ok\"}") != 201) { return 12; }
    if (validations != 2 || writes != 1) { return 13; }
    return 0;
}
`);
  },
  90_000,
);

test.skipIf(process.platform !== "linux")(
  "nested and named middleware wrap routes, stop dispatch, and respect exclusions",
  () => {
    native(String.raw`
import [Application], [RouteGroup], [MiddlewareNext], [MiddlewareArguments], [Request], [Response] from "bpl-laravel";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import strcmp from "std/c.bpl";

global trace: int = 0;
global calls: int = 0;

frame outer(_req: *Request, _res: *Response, next: MiddlewareNext) {
    trace = trace * 10 + 1;
    next();
    trace = trace * 10 + 6;
}
frame legacy(_req: *Request, _res: *Response) {
    trace = trace * 10 + 2;
}
frame inner(_req: *Request, _res: *Response, next: MiddlewareNext) {
    trace = trace * 10 + 3;
    next();
    trace = trace * 10 + 5;
}
frame action(_req: *Request, res: *Response) {
    trace = trace * 10 + 4;
    calls += 1;
    res.status(204).end();
}
frame deny(_req: *Request, res: *Response, _next: MiddlewareNext) {
    trace = trace * 10 + 7;
    res.status(403).end();
}
frame twice(_req: *Request, _res: *Response, next: MiddlewareNext) {
    next();
    next();
}
frame tag(_req: *Request, _res: *Response, next: MiddlewareNext, args: *MiddlewareArguments) {
    if (args.len() == 0) {
        trace = trace * 10 + 2;
    } else if ((args.len() == 1) && (strcmp(args.get(0), "") == 0)) {
        trace = trace * 10 + 7;
    } else if ((args.len() == 1) && (strcmp(args.get(0), "viewer") == 0)) {
        trace = trace * 10 + 9;
    } else if ((args.len() == 3) && (strcmp(args.get(0), "editor") == 0) &&
        (strcmp(args.get(1), "") == 0) && (strcmp(args.get(2), "team:one") == 0)) {
        trace = trace * 10 + 8;
    } else {
        throw "Incorrect middleware arguments";
    }
    next();
}
frame registerChild(group: *RouteGroup) {
    group.appendMiddleware(inner);
    group.get("/", "child.index", action);
    group.appendMiddleware(deny);
    group.get("/private", "child.private", action);
}
frame publicRoutes(group: *RouteGroup) {
    group.withoutMiddleware("deny");
    group.withMiddleware("outer");
    group.get("/", "named.public", action);
    group.withoutMiddleware("wrappers");
    group.withMiddleware("inner");
    group.get("/bare", "named.bare", action);
}
frame dispatch(app: *Application, raw: string) ret int {
    local req: Request = app.http.parseRequest(raw);
    local reqOwner: *Request = &req;
    defer reqOwner.destroy();
    local res: Response = Response.new(-1);
    local resOwner: *Response = &res;
    defer resOwner.destroy();
    app.http.router.handle(&req, &res);
    return res.status_code;
}
frame main() ret int {
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    local api: RouteGroup = app.group("/api");
    api.use(legacy);
    api.appendMiddleware(outer);
    api.group("/child", registerChild);
    local direct: RouteGroup = app.group("");
    direct.appendMiddleware(twice);
    direct.get("/twice", "twice", action);

    local url: String = app.routes.url("child.index", nullptr);
    local urlOwner: *String = &url;
    defer urlOwner.destroy();
    if (strcmp(url.data, "/api/child") != 0) { return 1; }
    if (dispatch(&app, "GET /api/child HTTP/1.1\r\nHost: x\r\n\r\n") != 204 || trace != 123456 || calls != 1) { return 2; }
    trace = 0;
    if (dispatch(&app, "GET /api/child/private HTTP/1.1\r\nHost: x\r\n\r\n") != 403 || trace != 123756 || calls != 1) { return 3; }
    trace = 0;
    if (dispatch(&app, "GET /api/child/missing HTTP/1.1\r\nHost: x\r\n\r\n") != 404 || trace != 0) { return 4; }
    try {
        dispatch(&app, "GET /twice HTTP/1.1\r\nHost: x\r\n\r\n");
        return 5;
    } catch (message: string) {
        if (calls != 2 || strcmp(message, "Middleware continuation already used") != 0) { return 6; }
    }
    app.aliasMiddleware("outer", outer);
    app.aliasMiddleware("inner", inner);
    app.aliasMiddleware("deny", deny);
    local members: Array<string> = Array<string>.new(2);
    local memberOwner: *Array<string> = &members;
    defer memberOwner.destroy();
    members.push("outer");
    members.push("inner");
    app.middlewareGroup("wrappers", &members);
    members.clear();
    members.push("wrappers");
    members.push("unregistered");
    try {
        app.middlewareGroup("protected", &members);
        return 7;
    } catch (message: string) {
        if (strcmp(message, "Unknown middleware alias or group") != 0) { return 8; }
    }
    members.pop();
    members.push("deny");
    app.middlewareGroup("protected", &members);
    local named: RouteGroup = app.group("/named");
    named.withMiddleware("protected");
    named.get("/", "named.private", action);
    named.group("/public", publicRoutes);
    named.get("/still-private", "named.still-private", action);
    trace = 0;
    if (dispatch(&app, "GET /named HTTP/1.1\r\nHost: x\r\n\r\n") != 403 || trace != 13756) { return 9; }
    trace = 0;
    if (dispatch(&app, "GET /named/public HTTP/1.1\r\nHost: x\r\n\r\n") != 204 || trace != 13456) { return 10; }
    trace = 0;
    if (dispatch(&app, "GET /named/public/bare HTTP/1.1\r\nHost: x\r\n\r\n") != 204 || trace != 4) { return 11; }
    trace = 0;
    if (dispatch(&app, "GET /named/still-private HTTP/1.1\r\nHost: x\r\n\r\n") != 403 || trace != 13756 || calls != 4) { return 12; }
    app.aliasParameterizedMiddleware("tag", tag);
    members.clear();
    members.push("inner");
    members.push("tag:editor,,team:one");
    members.push("outer");
    members.push("tag:editor,,team:one");
    members.push("tag:viewer");
    app.middlewareGroup("priority-test", &members);
    members.clear();
    members.push("outer");
    members.push("inner");
    app.middlewarePriority(&members);
    members.set(0, "inner");
    try {
        app.middlewarePriority(&members);
        return 19;
    } catch (message: string) {
        if (strcmp(message, "Middleware priority requires distinct registered aliases") != 0) { return 20; }
    }
    local sorted: RouteGroup = app.group("/priority");
    sorted.withMiddleware("priority-test");
    sorted.get("/", "priority.sorted", action);
    sorted.withoutMiddleware("tag:viewer");
    sorted.get("/filtered", "priority.filtered", action);
    sorted.withoutMiddleware("tag");
    sorted.get("/all", "priority.all", action);
    local arguments: RouteGroup = app.group("/arguments");
    arguments.withMiddleware("tag");
    arguments.withMiddleware("tag:");
    arguments.get("/", "arguments.empty", action);
    try {
        arguments.withMiddleware("outer:invalid");
        return 13;
    } catch (message: string) {
        if (strcmp(message, "Middleware alias does not accept parameters") != 0) { return 14; }
    }
    trace = 0;
    if (dispatch(&app, "GET /priority HTTP/1.1\r\nHost: x\r\n\r\n") != 204 || trace != 1389456) { return 15; }
    trace = 0;
    if (dispatch(&app, "GET /priority/filtered HTTP/1.1\r\nHost: x\r\n\r\n") != 204 || trace != 138456) { return 16; }
    trace = 0;
    if (dispatch(&app, "GET /priority/all HTTP/1.1\r\nHost: x\r\n\r\n") != 204 || trace != 13456) { return 17; }
    trace = 0;
    if (dispatch(&app, "GET /arguments HTTP/1.1\r\nHost: x\r\n\r\n") != 204 || trace != 274) { return 18; }
    return 0;
}
`);
  },
  90_000,
);

test.skipIf(process.platform !== "linux")(
  "resource registration shares update methods and rolls back on collisions",
  () => {
    native(String.raw`
import [Application], [RouteGroup], [RouteInfo], [ApiResourceActions], [ResourceForms], [HttpMethod], [Request], [Response] from "bpl-laravel";
import [String] from "std/string.bpl";
import [Map] from "std/map.bpl";
import strcmp from "std/c.bpl";

frame action(_req: *Request, res: *Response) {
    res.status(204).end();
}
frame form(_req: *Request, res: *Response) {
    res.status(200).text("form");
}
frame dispatch(app: *Application, raw: string) ret int {
    local req: Request = app.http.parseRequest(raw);
    local requestOwner: *Request = &req;
    defer requestOwner.destroy();
    local res: Response = Response.new(-1);
    local responseOwner: *Response = &res;
    defer responseOwner.destroy();
    app.http.router.handle(&req, &res);
    return res.status_code;
}
frame main() ret int {
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    local api: RouteGroup = app.group("/api");
    local actions: ApiResourceActions = ApiResourceActions {
        index: action, store: action, show: action, update: action, destroy: action,
    };
    api.apiResource("/items", "items", "item", actions);
    if (app.routes.count() != 5) { return 1; }
    local update: RouteInfo = app.routes.info(3);
    if (strcmp(update.name, "items.update") != 0 || update.method != HttpMethod.PUT ||
        !update.methods.includes(HttpMethod.PUT) || !update.methods.includes(HttpMethod.PATCH)) { return 2; }
    if (dispatch(&app, "PUT /api/items/7 HTTP/1.1\r\nHost: x\r\n\r\n") != 204) { return 3; }
    if (dispatch(&app, "PATCH /api/items/7 HTTP/1.1\r\nHost: x\r\n\r\n") != 204) { return 4; }

    local params: Map<string, string> = Map<string, string>.new();
    local paramsOwner: *Map<string, string> = &params;
    defer paramsOwner.destroy();
    params.set("item", "two words");
    local url: String = app.routes.url("items.update", &params);
    local urlOwner: *String = &url;
    defer urlOwner.destroy();
    if (strcmp(url.data, "/api/items/two%20words") != 0) { return 5; }

    try {
        api.on(HttpMethod.PATCH, "/items/{other}", "items.collision", action);
        return 6;
    } catch {
    }
    api.on(HttpMethod.PATCH, "/conflicts/{key}", "conflict", action);
    try {
        api.apiResource("/conflicts", "conflicts", "conflict", actions);
        return 7;
    } catch (message: string) {
        if (strcmp(message, "Duplicate route pattern for this HTTP method") != 0) { return 8; }
    }
    if (app.routes.count() != 6) { return 9; }
    if (dispatch(&app, "GET /api/conflicts HTTP/1.1\r\nHost: x\r\n\r\n") != 404) { return 10; }
    if (dispatch(&app, "PUT /api/conflicts/7 HTTP/1.1\r\nHost: x\r\n\r\n") != 405) { return 11; }
    if (dispatch(&app, "PATCH /api/conflicts/7 HTTP/1.1\r\nHost: x\r\n\r\n") != 204) { return 12; }

    local web: RouteGroup = app.group("");
    web.resource("/widgets", "widgets", "widget", actions, ResourceForms { create: form, edit: form });
    if (app.routes.count() != 13) { return 13; }
    if (dispatch(&app, "GET /widgets/create HTTP/1.1\r\nHost: x\r\n\r\n") != 200) { return 14; }
    if (dispatch(&app, "GET /widgets/7/edit HTTP/1.1\r\nHost: x\r\n\r\n") != 200) { return 15; }
    if (dispatch(&app, "GET /widgets/7 HTTP/1.1\r\nHost: x\r\n\r\n") != 204) { return 16; }
    return 0;
}
`);
  },
  90_000,
);

test.skipIf(process.platform !== "linux")(
  "Laravel dispatch reports alternate verbs across mounts without invoking route handlers",
  () => {
    native(String.raw`
import [Application], [RouteGroup], [HttpMethod], [Request], [Response] from "bpl-laravel";
import [Router] from "bpl-express";
import strcmp from "std/c.bpl";

global calls: int = 0;

frame handler(_req: *Request, res: *Response) {
    calls += 1;
    res.status(204).end();
}
frame query(req: *Request, res: *Response) {
    if (strcmp(req.getParam("item").unwrap(), "7") != 0) {
        throw "The query handler lost its path parameter";
    }
    calls += 1;
    res.status(202).end();
}
frame fallback(req: *Request, res: *Response) {
    res.setHeader("Original-Path", req.path);
    res.status(410).end();
}

frame check(router: *Router, app: *Application, raw: string, status: int, allow: string) ret bool {
    local req: Request = app.http.parseRequest(raw);
    local originalPath: string = req.path;
    local reqOwner: *Request = &req;
    defer reqOwner.destroy();
    local res: Response = Response.new(-1);
    local resOwner: *Response = &res;
    defer resOwner.destroy();
    router.handle(&req, &res);
    if ((res.status_code != status) || (strcmp(res.headers.get("allow").unwrapOr(""), allow) != 0)) {
        return false;
    }
    if ((status == 405) || (allow[0] != 0)) {
        return (req.params.size() == 0) && req.state.get("route.name").isNone();
    }
    if (status == 410) {
        return strcmp(res.headers.get("original-path").unwrapOr(""), originalPath) == 0;
    }
    return true;
}

frame main() ret int {
    local child: Router = Router.new();
    local childOwner: *Router = &child;
    defer childOwner.destroy();
    child.get("/items/:child", handler);
    child.post("/items/:child", handler);

    local app: Application = Application.new();
    local appOwner: *Application = &app;
    defer appOwner.destroy();
    app.http.router.useRouter("/api", &child);
    app.http.router.useNotFound(fallback);
    local overridden: Request = app.http.parseRequest("POST /api/items/7 HTTP/1.1\r\nHost: x\r\n\r\n");
    local requestOwner: *Request = &overridden;
    defer requestOwner.destroy();
    if (overridden.realMethod() != HttpMethod.POST) { return 13; }
    overridden.setMethod(HttpMethod.PUT);
    overridden.setMethod(HttpMethod.PATCH);
    if (overridden.method != HttpMethod.PATCH || overridden.realMethod() != HttpMethod.POST) { return 14; }
    local api: RouteGroup = app.group("/api");
    api.get("/items/{item}", "items.show", handler);
    api.query("/items/{item}", "items.query", query);
    api.options("/custom", "custom.options", handler);
    api.any("/all", "all", handler);

    if (!check(&app.http.router, &app, "PUT /api/items/7 HTTP/1.1\r\nHost: x\r\n\r\n", 405, "GET, HEAD, POST, QUERY")) { return 1; }
    if (!check(&app.http.router, &app, "OPTIONS /api/items/%37 HTTP/1.1\r\nHost: x\r\n\r\n", 200, "GET,HEAD,POST,QUERY")) { return 2; }
    if (!check(&app.http.router, &app, "PROPFIND /api/items/7 HTTP/1.1\r\nHost: x\r\n\r\n", 405, "GET, HEAD, POST, QUERY")) { return 3; }
    if (!check(&app.http.router, &app, "OPTIONS /apix/items/7 HTTP/1.1\r\nHost: x\r\n\r\n", 410, "")) { return 4; }
    if (!check(&app.http.router, &app, "PUT /api/items/%00 HTTP/1.1\r\nHost: x\r\n\r\n", 410, "")) { return 5; }
    if (!check(&app.http.router, &app, "PUT /api/absent HTTP/1.1\r\nHost: x\r\n\r\n", 410, "")) { return 6; }
    if (calls != 0) { return 7; }

    if (!check(&app.http.router, &app, "QUERY /api/items/%37 HTTP/1.1\r\nHost: x\r\n\r\n", 202, "")) { return 8; }
    if (!check(&app.http.router, &app, "OPTIONS /api/custom HTTP/1.1\r\nHost: x\r\n\r\n", 204, "")) { return 9; }
    if (!check(&child, &app, "PUT /items/7 HTTP/1.1\r\nHost: x\r\n\r\n", 404, "")) { return 10; }
    if (!check(&app.http.router, &app, "QUERY /api/all HTTP/1.1\r\nHost: x\r\n\r\n", 204, "")) { return 11; }
    if (calls != 3) { return 12; }
    return 0;
}
`);
  },
  90_000,
);

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "SQLite model queries bind typed predicates and clean up partially decoded pages",
  () => {
    native(
      String.raw`
import [SQLite], [Statement] from "bpl-sqlite";
import [ModelQuery], [ModelPage], [SqlValue] from "bpl-laravel/sqlite";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import free, strcmp from "std/c.bpl";

struct Item {
    id: long,
    title: string,
}

global released: int = 0;
global failOn: long = 0;

frame decode(stmt: *Statement) ret Item {
    local id: long = stmt.integer(0);
    if (id == failOn) {
        throw "Cannot decode fixture";
    }
    local title: String = String.new(stmt.text(1));
    return Item { id: id, title: title.data };
}

frame release(item: *Item) {
    free(item.title);
    released += 1;
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    local dbOwner: *SQLite = &db;
    defer dbOwner.close();
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, \"select\" TEXT, weight REAL, tag TEXT)");
    db.exec("INSERT INTO items VALUES (1, 'first', 1.25, NULL), (2, 'second', 1.25, 'x'), (3, 'third', 2.5, NULL)");

    local filtered: ModelQuery<Item> = ModelQuery<Item>.new(&db, "items", "id,select", decode, release);
    local filteredOwner: *ModelQuery<Item> = &filtered;
    defer filteredOwner.destroy();
    filtered.where("select", SqlValue.Text("first")).where("weight", SqlValue.Real(1.25)).where("tag", SqlValue.Null);
    local found: Option<Item> = filtered.first();
    if (!found.isSome()) { return 1; }
    local item: Item = found.unwrap();
    if (item.id != 1 || strcmp(item.title, "first") != 0) { return 2; }
    release(&item);

    local query: ModelQuery<Item> = ModelQuery<Item>.new(&db, "items", "id,select", decode, release);
    local queryOwner: *ModelQuery<Item> = &query;
    defer queryOwner.destroy();

    try {
        query.simplePaginate(1, 2);
        return 3;
    } catch (message: string) {
        if (strcmp(message, "Pagination requires an order column") != 0) { return 4; }
    }
    query.orderBy("id", false);
    local first: ModelPage<Item> = query.simplePaginate(1, 2);
    local firstOwner: *ModelPage<Item> = &first;
    defer firstOwner.destroy();
    if (!first.hasMore || first.items.len() != 2 || first.items.get(1).id != 2) { return 5; }
    local second: ModelPage<Item> = query.simplePaginate(2, 2);
    local secondOwner: *ModelPage<Item> = &second;
    defer secondOwner.destroy();
    if (second.hasMore || second.items.len() != 1 || second.items.get(0).id != 3) { return 6; }

    failOn = 2;
    try {
        query.simplePaginate(1, 3);
        return 7;
    } catch (message: string) {
        if (strcmp(message, "Cannot decode fixture") != 0 || released != 2) { return 8; }
    }
    failOn = 0;
    query.where("select", SqlValue.Text("value with ' characters")).where("id", SqlValue.Integer(1));
    if (query.first().isSome()) { return 9; }

    query.orderBy("unknown", false);
    try {
        query.first();
        return 10;
    } catch {
    }
    query.orderBy("id DESC", false);
    try {
        query.first();
        return 11;
    } catch (message: string) {
        if (strcmp(message, "Invalid SQL identifier") != 0) { return 12; }
    }
    return 0;
}
`,
      ["--clang-flag=-l:libsqlite3.so.0"],
    );
  },
  90_000,
);

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel starter installs outside the checkout and serves persisted notes",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-"));
    const app = join(dir, "notes-app");
    const database = join(app, "notes.sqlite");
    let server: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const create = spawnSync(
        "bun",
        [resolve("scripts/create_laravel_app.ts"), app],
        { encoding: "utf8", timeout: 90_000 },
      );
      expect(create.status, create.stdout + create.stderr).toBe(0);
      expect(existsSync(join(app, ".env"))).toBe(true);
      expect(existsSync(join(app, ".env.example"))).toBe(true);
      const build = spawnSync(
        "bun",
        [
          resolve("index.ts"),
          "build",
          "--project",
          "-O",
          "3",
          "--clang-flag=-l:libsqlite3.so.0",
          "-o",
          "notes",
        ],
        { cwd: app, encoding: "utf8", timeout: 180_000 },
      );
      expect(build.status, build.stdout + build.stderr).toBe(0);

      const exe = join(app, "notes");
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        APP_HOST: "127.0.0.1",
        APP_PORT: "8080",
        DB_DATABASE: database,
      };
      const run = (command: string, env: NodeJS.ProcessEnv = baseEnv) => {
        const result = spawnSync(exe, command.split(" "), {
          cwd: app,
          env,
          encoding: "utf8",
          timeout: 10_000,
        });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        return result.stdout;
      };
      expect(run("--help")).toContain("Run the pending database migrations");
      const routes = run("route:list", {
        ...baseEnv,
        APP_PORT: "invalid",
        COLUMNS: "80",
      });
      expect(routes).toContain(
        "  GET|HEAD        api/notes/{note} ................................ notes.show\n",
      );
      expect(routes).toContain("Showing [7] routes");
      expect(routes).toContain(
        "  PUT|PATCH       api/notes/{note} .............................. notes.update\n",
      );
      expect(routes.match(/notes\.update/g)).toHaveLength(1);
      expect(existsSync(database)).toBe(false);
      expect(run("migrate")).toContain(
        "Migrated: 0001_01_01_000000_create_notes_table",
      );
      expect(run("migrate")).toContain("Nothing to migrate");
      expect(run("migrate:status")).toMatch(
        /0001_01_01_000000_create_notes_table\s+\[1\] Ran/,
      );
      expect(run("schedule:list")).toMatch(
        /^ {2}\* \* \* \* \* {2}notes queue:work --stop-when-empty {2}Next Due: /,
      );
      expect(run("schedule:run")).toContain(
        "Running [notes queue:work --stop-when-empty]\n  DONE\n",
      );
      expect(run("storage:link")).toBe(
        "  INFO  The [public/storage] link has been connected to [storage/app/public].\n",
      );
      expect(existsSync(join(app, "storage", "app", "public"))).toBe(true);
      expect(existsSync(join(app, "public", "storage"))).toBe(true);
      // config:cache freezes the configuration; config:clear removes it.
      const cached = join(app, "bootstrap", "cache", "config.json");
      expect(run("config:cache")).toBe(
        "\n   INFO  Configuration cached successfully.\n\n",
      );
      expect(JSON.parse(readFileSync(cached, "utf8")).app.port).toBe("8080");
      expect(
        run("config:show app.port", { ...baseEnv, COLUMNS: "40" }),
      ).toContain("\n  app.port ...................... 8080\n\n");
      expect(run("config:clear")).toBe(
        "\n   INFO  Configuration cache cleared successfully.\n\n",
      );
      expect(existsSync(cached)).toBe(false);

      const probe = createServer();
      await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
      const address = probe.address();
      await new Promise<void>((done) => probe.close(() => done()));
      if (!address || typeof address === "string")
        throw new Error("No test port");
      const origin = `http://127.0.0.1:${address.port}`;
      // The starter serves one request per connection.
      const request = (url: string, init?: RequestInit) =>
        fetch(url, { ...init, keepalive: false });
      const start = async () => {
        const child = Bun.spawn([exe, "serve"], {
          cwd: app,
          env: { ...baseEnv, APP_PORT: String(address.port) },
          stdout: "ignore",
          stderr: "inherit",
        });
        server = child;
        for (let attempt = 0; attempt < 150; attempt++) {
          const health = await request(`${origin}/health`, {
            signal: AbortSignal.timeout(1_000),
          }).catch(() => undefined);
          if (health && (await health.text()) === "ok") return;
          if (child.exitCode !== null) break;
          await Bun.sleep(20);
        }
        throw new Error("Notes server did not start");
      };
      await start();

      // Unmatched routes go through Laravel's exception handler: JSON for
      // requests that expect it, otherwise resources/views/errors/404.
      const unknownJson = await request(`${origin}/no/such/page`, {
        headers: { Accept: "application/json" },
      });
      expect(unknownJson.status).toBe(404);
      // The starter's .env sets APP_DEBUG, which adds the exception class.
      expect(await unknownJson.json()).toEqual({
        message: "The route no/such/page could not be found.",
        exception:
          "Symfony\\Component\\HttpKernel\\Exception\\NotFoundHttpException",
      });
      const unknownPage = await request(`${origin}/no/such/page`);
      expect(unknownPage.status).toBe(404);
      expect(unknownPage.headers.get("Content-Type")).toBe(
        "text/html; charset=utf-8",
      );
      const unknownHtml = await unknownPage.text();
      expect(unknownHtml).toContain("<title>Not Found · BPL Notes</title>");
      expect(unknownHtml).toContain(
        "<p>The route no/such/page could not be found.</p>",
      );

      const post = (body: string, contentType = "application/json") =>
        request(`${origin}/api/notes`, {
          method: "POST",
          headers: { "Content-Type": contentType },
          body,
        });
      const required = await post("{}");
      expect(required.status).toBe(422);
      expect(await required.json()).toEqual({ errors: { title: "required" } });
      const wrongType = await post("plain", "text/plain");
      expect(wrongType.status).toBe(415);
      await wrongType.text();
      const malformed = await post("{");
      expect(malformed.status).toBe(400);
      await malformed.text();

      const oversized = await post(JSON.stringify({ title: "x".repeat(4096) }));
      expect(oversized.status).toBe(413);
      await oversized.text();

      const note = { id: 1, title: 'First note — with quotes "and emoji 😀"' };
      const created = await post(JSON.stringify({ title: note.title }));
      expect(created.status).toBe(201);
      expect(created.headers.get("Location")).toBe("/api/notes/1");
      expect(await created.json()).toEqual(note);
      server!.kill("SIGTERM");
      expect(await server!.exited).toBe(0);
      server = undefined;

      await start();
      const found = await request(`${origin}/api/notes/1`);
      expect(found.status).toBe(200);
      expect(found.headers.get("Cache-Control")).toBe("no-store");
      expect(found.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(await found.json()).toEqual(note);
      const home = await request(`${origin}/`);
      expect(home.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      const homePage = await home.text();
      expect(homePage).toContain("<title>Home · BPL Notes</title>");
      expect(homePage).toContain(
        '<li class="latest"><a href="/api/notes/1">First note — with quotes &quot;and emoji 😀&quot;</a></li>',
      );
      const wrongVerb = await request(`${origin}/api/notes/1`, {
        method: "POST",
      });
      expect(wrongVerb.status).toBe(405);
      expect(wrongVerb.headers.get("Allow")).toBe(
        "GET, HEAD, PUT, PATCH, DELETE",
      );
      await wrongVerb.text();

      const options = await request(`${origin}/api/notes/1`, {
        method: "OPTIONS",
      });
      expect(options.status).toBe(200);
      expect(options.headers.get("Allow")).toBe("GET,HEAD,PUT,PATCH,DELETE");
      expect(await options.text()).toBe("");
      const missing = await request(`${origin}/api/notes/2`);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: "Note not found" });
      const invalidKey = await request(`${origin}/api/notes/invalid`);
      expect(invalidKey.status).toBe(404);
      expect(await invalidKey.json()).toEqual({ error: "Note not found" });
      const createdSecond = await post(JSON.stringify({ title: "Second" }));
      expect(createdSecond.status).toBe(201);
      const secondNote = { id: 2, title: "Second" };
      expect(await createdSecond.json()).toEqual(secondNote);

      // Laravel's simple paginator JSON; withQueryString() keeps per_page.
      const pageUrl = (page: number) =>
        `${origin}/api/notes?per_page=1&page=${page}`;
      for (const [page, data, hasMore] of [
        [1, [secondNote], true],
        [2, [note], false],
        [3, [], false],
      ] as const) {
        const listing = await request(
          `${origin}/api/notes?page=${page}&per_page=1`,
        );
        expect(listing.status).toBe(200);
        expect(await listing.json()).toEqual({
          current_page: page,
          current_page_url: pageUrl(page),
          data,
          first_page_url: pageUrl(1),
          from: data.length > 0 ? page : null,
          next_page_url: hasMore ? pageUrl(page + 1) : null,
          path: `${origin}/api/notes`,
          per_page: 1,
          prev_page_url: page > 1 ? pageUrl(page - 1) : null,
          to: data.length > 0 ? page : null,
        });
      }
      const invalidPage = await request(`${origin}/api/notes?page=0`);
      expect(invalidPage.status).toBe(200);
      expect(
        ((await invalidPage.json()) as { current_page: number }).current_page,
      ).toBe(1);
      const invalidSize = await request(
        `${origin}/api/notes?page=2&per_page=101`,
      );
      expect(invalidSize.status).toBe(422);
      expect(await invalidSize.json()).toEqual({
        errors: { per_page: "range" },
      });

      const put = (id: number, body: object) =>
        request(`${origin}/api/notes/${id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      expect((await put(1, {})).status).toBe(422);
      expect((await put(99, { title: "Missing" })).status).toBe(404);
      const updated = await put(1, { title: "Updated" });
      expect(updated.status).toBe(200);
      expect(await updated.json()).toEqual({ id: 1, title: "Updated" });
      const reread = await request(`${origin}/api/notes/1`);
      expect(await reread.json()).toEqual({ id: 1, title: "Updated" });
      const patched = await request(`${origin}/api/notes/1`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Patched" }),
      });
      expect(patched.status).toBe(200);
      expect(await patched.json()).toEqual({ id: 1, title: "Patched" });
      const remove = () =>
        request(`${origin}/api/notes/1`, { method: "DELETE" });
      const removed = await remove();
      expect(removed.status).toBe(204);
      expect(await removed.text()).toBe("");
      expect((await remove()).status).toBe(404);
      expect((await request(`${origin}/api/notes/1`)).status).toBe(404);

      const form = (path: string, body: string, override?: string) =>
        request(origin + path, {
          method: "POST",
          headers: {
            "Content-Type": "Application/X-Www-Form-Urlencoded; charset=UTF-8",
            ...(override ? { "X-HTTP-Method-Override": override } : {}),
          },
          body,
        });

      const badForm = await form("/api/notes", "title=%ZZ");
      expect(badForm.status).toBe(400);
      await badForm.text();
      const invalidOverride = await form("/api/notes/2", "_method=PUT!");
      expect(invalidOverride.status).toBe(400);
      await invalidOverride.text();
      const invalidForm = await form("/api/notes/2", "_method=PUT");
      expect(invalidForm.status).toBe(422);
      expect(await invalidForm.json()).toEqual({
        errors: { title: "required" },
      });

      const createdFromForm = await form(
        "/api/notes",
        "_method=GET&title=Browser+form",
      );
      expect(createdFromForm.status).toBe(201);
      const browserNote = { id: 3, title: "Browser form" };
      expect(await createdFromForm.json()).toEqual(browserNote);

      const patchedFromForm = await form(
        "/api/notes/3?_method=DELETE",
        "_method=patch&title=Edited+%26+saved",
      );
      expect(patchedFromForm.status).toBe(200);
      expect(await patchedFromForm.json()).toEqual({
        id: 3,
        title: "Edited & saved",
      });

      const headerWins = await form(
        "/api/notes/3",
        "_method=DELETE&title=Header",
        "PUT",
      );
      expect(headerWins.status).toBe(200);
      expect(await headerWins.json()).toEqual({ id: 3, title: "Header" });

      const ignoredOnGet = await request(
        `${origin}/api/notes/3?_method=DELETE`,
        {
          headers: { "X-HTTP-Method-Override": "DELETE" },
        },
      );
      expect(ignoredOnGet.status).toBe(200);
      await ignoredOnGet.text();

      const removedFromForm = await form("/api/notes/3?_method=DELETE", "");
      expect(removedFromForm.status).toBe(204);
      expect((await request(`${origin}/api/notes/3`)).status).toBe(404);
    } finally {
      if (server) {
        server.kill("SIGKILL");
        await server.exited;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
  300_000,
);
