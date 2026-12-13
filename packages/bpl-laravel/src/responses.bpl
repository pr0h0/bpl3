import [Request], [Response] from "bpl-express";
import appendHtmlEscaped from "./text.bpl";
import [RequestInfo] from "../request.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp from "std/c.bpl";

export localRedirectPath;
export prefersJson;
export sendRedirect;

# Symfony's RedirectResponse: `status`, the Location header and its
# "Redirecting to" HTML page.
frame sendRedirect(res: *Response, url: string, status: int) {
    local escaped: StringBuilder = StringBuilder.new(64);
    local escapedOwner: *StringBuilder = &escaped;
    defer escapedOwner.destroy();
    appendHtmlEscaped(&escaped, url);
    local target: string = escaped.toString();
    local body: StringBuilder = StringBuilder.new(320);
    local bodyOwner: *StringBuilder = &body;
    defer bodyOwner.destroy();
    body.append("<!DOCTYPE html>\n<html>\n    <head>\n        <meta charset=\"UTF-8\" />\n        <meta http-equiv=\"refresh\" content=\"0;url='");
    body.append(target);
    body.append("'\" />\n\n        <title>Redirecting to ");
    body.append(target);
    body.append("</title>\n    </head>\n    <body>\n        Redirecting to <a href=\"");
    body.append(target);
    body.append("\">");
    body.append(target);
    body.append("</a>.\n    </body>\n</html>");
    res.status(status).setHeader("Location", url);
    res.html(body.toString());
}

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

# $request->expectsJson().
frame prefersJson(req: *Request) ret bool {
    return RequestInfo.expectsJson(req);
}
