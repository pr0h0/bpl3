import [Request], [Response] from "bpl-express";
import [Negotiation] from "bpl-web-middleware";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp from "std/c.bpl";

export localRedirectPath;
export prefersJson;
export sendRedirect;

# htmlspecialchars($text, ENT_QUOTES, 'UTF-8').
frame appendHtmlEscaped(out: *StringBuilder, text: string) {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local c: char = text[i];
        if (c == '&') {
            out.append("&amp;");
        } else if (c == '<') {
            out.append("&lt;");
        } else if (c == '>') {
            out.append("&gt;");
        } else if (c == '"') {
            out.append("&quot;");
        } else if (c == '\'') {
            out.append("&#039;");
        } else {
            out.appendChar(c);
        }
    }
}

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

frame prefersJson(req: *Request) ret bool {
    local accept: string = req.header("accept").unwrapOr("*/*");
    local json: int = Negotiation.quality(accept, "application/json", true);
    if (json > Negotiation.quality(accept, "text/html", true)) {
        return true;
    }
    return (strcmp(accept, "*/*") == 0) && (strcmp(req.header("x-requested-with").unwrapOr(""), "XMLHttpRequest") == 0) && !req.header("x-pjax").isSome();
}
