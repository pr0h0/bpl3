import [Application], [RouteGroup], [Request], [Response] from "bpl-laravel";
import [HomeController] from "../app/http/controllers/home.bpl";

export registerWeb;

frame health(_req: *Request, res: *Response) {
    res.text("ok");
}

frame registerWeb(app: *Application, home: *HomeController) {
    local web: RouteGroup = app.group("");
    web.get("/", "home", home.show);
    web.get("/health", "health", health);
}
