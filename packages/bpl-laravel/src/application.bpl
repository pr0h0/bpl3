import [App], [RouteHandler] from "bpl-express";
import overridePostMethod from "./method_override.bpl";
import [Routes], [RouteGroup], [Middleware], [ParameterizedMiddleware] from "./routes.bpl";

import [Array] from "std/array.bpl";

export [Application];
export [Provider];
export boot;

struct Application {
    http: App,
    routes: Routes,
    boot_started: bool,

    frame new() ret Application {
        local app: Application;
        app.http = App.new();
        app.http.router.useMethodFallback();
        app.http.beforeRequest(overridePostMethod);
        app.routes = Routes.new();
        app.boot_started = false;
        return app;
    }

    frame group(this: *Application, prefix: string) ret RouteGroup {
        return RouteGroup.new(&this.routes, &this.http.router, prefix);
    }

    # Route::pattern(): constrains `name` in every route registered later.
    frame pattern(this: *Application, name: string, source: string) {
        this.routes.pattern(name, source);
    }

    frame middleware(this: *Application, handler: RouteHandler) {
        this.http.beforeRequest(handler);
    }

    frame aliasMiddleware(this: *Application, name: string, handler: Middleware) {
        this.routes.aliasMiddleware(name, handler);
    }

    frame aliasParameterizedMiddleware(this: *Application, name: string, handler: ParameterizedMiddleware) {
        this.routes.aliasParameterizedMiddleware(name, handler);
    }

    frame aliasTerminableMiddleware(this: *Application, name: string, handler: Middleware, terminate: RouteHandler) {
        this.routes.aliasTerminableMiddleware(name, handler, terminate);
    }

    frame aliasParameterizedTerminableMiddleware(this: *Application, name: string, handler: ParameterizedMiddleware, terminate: RouteHandler) {
        this.routes.aliasParameterizedTerminableMiddleware(name, handler, terminate);
    }

    frame terminating(this: *Application, handler: RouteHandler) {
        this.http.afterRequest(handler);
    }

    frame middlewarePriority(this: *Application, aliases: *Array<string>) {
        this.routes.setMiddlewarePriority(aliases);
    }

    frame middlewareGroup(this: *Application, name: string, members: *Array<string>) {
        this.routes.middlewareGroup(name, members);
    }

    frame listen(this: *Application, host: string, port: int) {
        this.http.listenOn(port, host);
    }

    frame destroy(this: *Application) {
        this.http.destroy();
        this.routes.destroy();
    }
}

# Application-owned service structs give register and boot hooks the same typed
# container. Registration runs for every provider before the first boot hook.
struct Provider<T> {
    register: Func<void>(*T),
    start: Func<void>(*T, *Application),
}

frame boot<T>(app: *Application, services: *T, providers: *Array<Provider<T>>) {
    if (app.boot_started) {
        throw "Application boot has already started";
    }
    app.boot_started = true;
    loop (local i: int = 0; i < providers.len(); i = i + 1) {
        local provider: Provider<T> = providers.get(i);
        provider.register(services);
    }
    loop (local i: int = 0; i < providers.len(); i = i + 1) {
        local provider: Provider<T> = providers.get(i);
        provider.start(services, app);
    }
}
