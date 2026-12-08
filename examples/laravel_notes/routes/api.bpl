import [Application], [RouteGroup], [Request], [Response], [RouteHandler], [ApiResourceActions] from "bpl-laravel";

import [NotesController] from "../app/http/controllers/notes.bpl";

export registerApi;

frame apiMiddleware(_req: *Request, res: *Response) {
    res.setHeader("Cache-Control", "no-store");
}

frame registerApi(app: *Application, notes: *NotesController, show: RouteHandler, store: RouteHandler, update: RouteHandler) {
    local api: RouteGroup = app.group("/api");
    api.use(apiMiddleware);
    api.apiResource("/notes", "notes", "note", ApiResourceActions { index: notes.index, store: store, show: show, update: update, destroy: notes.remove });
}
