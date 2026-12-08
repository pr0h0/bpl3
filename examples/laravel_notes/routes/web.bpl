import [Application], [RouteGroup], [Request], [Response] from "bpl-laravel";

export registerWeb;

frame home(_req: *Request, res: *Response) {
    res.html("<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>BPL Notes</title><h1>BPL Notes</h1><p>Read a note at <code>/api/notes/{id}</code>.</p><p><a href=\"/health\">Health check</a></p></html>");
}

frame health(_req: *Request, res: *Response) {
    res.text("ok");
}

frame notFound(_req: *Request, res: *Response) {
    res.status(404).json("{\"error\":\"Route not found\"}");
}

frame registerWeb(app: *Application) {
    local web: RouteGroup = app.group("");
    web.get("/", "home", home);
    web.get("/health", "health", health);
    app.http.router.useNotFound(notFound);
}
