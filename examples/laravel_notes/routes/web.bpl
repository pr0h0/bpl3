import [Application], [RouteGroup], [Request], [Response] from "bpl-laravel";
import [HomeController] from "../app/http/controllers/home.bpl";

export registerWeb;

frame health(_req: *Request, res: *Response) {
    res.text("ok");
}

frame notFound(_req: *Request, res: *Response) {
    res.status(404).json("{\"error\":\"Route not found\"}");
}

frame registerWeb(app: *Application, home: *HomeController) {
    local web: RouteGroup = app.group("");
    web.get("/", "home", home.show);
    web.get("/health", "health", health);
    app.http.router.useNotFound(notFound);
}
