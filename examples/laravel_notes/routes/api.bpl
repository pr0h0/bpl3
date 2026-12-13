import [Application], [RouteGroup], [Request], [Response], [RouteHandler], [ApiResourceActions], [MiddlewareNext], [MiddlewareArguments] from "bpl-laravel";

import [NotesController] from "../app/http/controllers/notes.bpl";

export registerApi;

frame apiCache(_req: *Request, res: *Response, next: MiddlewareNext, arguments: *MiddlewareArguments) {
    res.setHeader("Cache-Control", arguments.get(0));
    next();
}

frame registerApi(app: *Application, notes: *NotesController, show: RouteHandler, store: RouteHandler, update: RouteHandler) {
    app.aliasParameterizedMiddleware("api.cache", apiCache);
    local api: RouteGroup = app.group("/api");
    api.withMiddleware("api.cache:no-store");
    api.apiResource("/notes", "notes", "note", ApiResourceActions { index: notes.index, store: store, show: show, update: update, destroy: notes.remove });
}
