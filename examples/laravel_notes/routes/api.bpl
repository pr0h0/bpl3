import [Application], [RouteGroup], [Request], [Response], [HttpMethod] from "bpl-laravel";
import [NotesController] from "../app/http/controllers/notes.bpl";
import requireJson from "bpl-web-middleware";

export registerApi;

frame apiMiddleware(req: *Request, res: *Response) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method == HttpMethod.POST) {
        requireJson(req, res);
    }
}

frame registerApi(app: *Application, notes: *NotesController) {
    local api: RouteGroup = app.group("/api");
    api.use(apiMiddleware);
    api.get("/notes/{note}", "notes.show", notes.show);
    api.post("/notes", "notes.store", notes.store);
}
