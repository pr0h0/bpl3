import [Application], [RouteGroup], [Request], [Response], [RouteHandler], [ApiResourceActions], [MiddlewareNext] from "bpl-laravel";

import [NotesController] from "../app/http/controllers/notes.bpl";

export registerApi;

frame apiMiddleware(_req: *Request, res: *Response, next: MiddlewareNext) {
    res.setHeader("Cache-Control", "no-store");
    next();
}

frame registerApi(app: *Application, notes: *NotesController, show: RouteHandler, store: RouteHandler, update: RouteHandler) {
    app.aliasMiddleware("api.no-cache", apiMiddleware);
    local api: RouteGroup = app.group("/api");
    api.withMiddleware("api.no-cache");
    api.apiResource("/notes", "notes", "note", ApiResourceActions { index: notes.index, store: store, show: show, update: update, destroy: notes.remove });
}
