import [Application], [RouteGroup], [Request], [Response], [RouteHandler] from "bpl-laravel";

export registerApi;

frame apiMiddleware(_req: *Request, res: *Response) {
    res.setHeader("Cache-Control", "no-store");
}

frame registerApi(app: *Application, show: RouteHandler, store: RouteHandler) {
    local api: RouteGroup = app.group("/api");
    api.use(apiMiddleware);
    api.get("/notes/{note}", "notes.show", show);
    api.post("/notes", "notes.store", store);
}
