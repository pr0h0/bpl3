import [Request] from "bpl-express";
import [Negotiation] from "bpl-web-middleware";
import strcmp from "std/c.bpl";

export localRedirectPath;
export prefersJson;

frame localRedirectPath(location: string) ret bool {
    if ((location == nullptr) || (location[0] != '/') || (location[1] == '/')) {
        return false;
    }
    loop (local i: long = 0; location[i] != 0; i = i + 1) {
        local byte: uchar = cast<uchar>(location[i]);
        if ((byte <= 32) || (byte == 127) || (location[i] == '\\')) {
            return false;
        }
    }
    return true;
}

frame prefersJson(req: *Request) ret bool {
    local accept: string = req.header("accept").unwrapOr("*/*");
    local json: int = Negotiation.quality(accept, "application/json", true);
    if (json > Negotiation.quality(accept, "text/html", true)) {
        return true;
    }
    return (strcmp(accept, "*/*") == 0) && (strcmp(req.header("x-requested-with").unwrapOr(""), "XMLHttpRequest") == 0) && !req.header("x-pjax").isSome();
}
