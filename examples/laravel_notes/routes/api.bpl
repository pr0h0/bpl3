import [Application], [RouteGroup], [Request], [Response], [RouteHandler], [HttpMethod] from "bpl-laravel";

import [NotesController] from "../app/http/controllers/notes.bpl";

export registerApi;

frame apiMiddleware(_req: *Request, res: *Response) {
    res.setHeader("Cache-Control", "no-store");
}

frame registerApi(app: *Application, notes: *NotesController, show: RouteHandler, store: RouteHandler, update: RouteHandler) {
    local api: RouteGroup = app.group("/api");
    api.use(apiMiddleware);
    api.get("/notes", "notes.index", notes.index);
    api.get("/notes/{note}", "notes.show", show);
    api.post("/notes", "notes.store", store);
    api.on(HttpMethod.PUT, "/notes/{note}", "notes.update", update);
    api.on(HttpMethod.DELETE, "/notes/{note}", "notes.destroy", notes.remove);
}
