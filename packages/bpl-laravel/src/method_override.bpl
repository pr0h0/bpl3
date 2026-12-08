import [Request], [Response], [HttpMethod], httpMethodName, knownHttpMethods from "bpl-express";
import [Form], hasMediaType from "bpl-web-middleware";
import [Option] from "std/option.bpl";

import [StringUtils] from "std/string_utils.bpl";

export overridePostMethod;

frame applyOverride(req: *Request, res: *Response, value: string) {
    if ((value == nullptr) || (value[0] == 0)) {
        return;
    }
    loop (local i: long = 0; value[i] != 0; i = i + 1) {
        local c: char = value[i];
        if (!((c >= 'A') && (c <= 'Z')) && !((c >= 'a') && (c <= 'z'))) {
            res.status(400).json("{\"error\":\"Invalid HTTP method override\"}");
            return;
        }
    }
    if (StringUtils.equalsIgnoreCase(value, "GET") || StringUtils.equalsIgnoreCase(value, "HEAD") || StringUtils.equalsIgnoreCase(value, "CONNECT") || StringUtils.equalsIgnoreCase(value, "TRACE")) {
        return;
    }
    local known: HttpMethod[8] = knownHttpMethods();
    loop (local i: int = 0; i < 8; i = i + 1) {
        if (StringUtils.equalsIgnoreCase(value, httpMethodName(known[i]))) {
            req.setMethod(known[i]);
            return;
        }
    }
    req.setMethod(HttpMethod.UNKNOWN);
}

frame overridePostMethod(req: *Request, res: *Response) {
    if (req.method != HttpMethod.POST) {
        return;
    }
    local header: string = req.header("x-http-method-override").unwrapOr("");
    if (header[0] != 0) {
        applyOverride(req, res, header);
        return;
    }
    local query: string = req.query.get("_method").unwrapOr(nullptr);
    if (hasMediaType(req, "application/x-www-form-urlencoded")) {
        local decoded: Option<Form> = Form.tryParse(req.body, req.body_length);
        if (!decoded.isSome()) {
            res.status(400).json("{\"error\":\"Invalid form encoding\"}");
            return;
        }
        local form: Form = decoded.unwrap();
        local owner: *Form = &form;
        defer owner.destroy();
        applyOverride(req, res, form.get("_method").unwrapOr(query));
        return;
    }
    applyOverride(req, res, query);
}
