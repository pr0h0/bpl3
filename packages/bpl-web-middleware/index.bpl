import [Request], [Response] from "bpl-express";
import [HttpParser], releaseStrings from "bpl-http-parser";
import [Map] from "std/map.bpl";
import [Option] from "std/option.bpl";
extern strcmp(a: string, b: string) ret int;
extern strlen(text: string) ret long;
export securityHeaders;
export requireJson;
export hasMediaType;
export cors;
export [Form];

frame securityHeaders(_req: *Request, res: *Response) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "same-origin");
}
# expected is a lowercase media type without parameters.
frame hasMediaType(req: *Request, expected: string) ret bool {
    local value: string = req.header("content-type").unwrapOr(nullptr);
    if (value == nullptr) {
        return false;
    }
    local i: long = 0;
    loop (expected[i] != 0) {
        local c: char = value[i];
        if ((c >= 'A') && (c <= 'Z')) {
            c = c + cast<char>(32);
        }
        if (c != expected[i]) {
            return false;
        }
        i = i + 1;
    }
    loop ((value[i] == ' ') || (value[i] == '\t')) {
        i = i + 1;
    }
    return (value[i] == 0) || (value[i] == ';');
}

frame requireJson(req: *Request, res: *Response) {
    if (!hasMediaType(req, "application/json")) {
        res.status(415).json("{\"error\":\"application/json required\"}");
    }
}
import [Cors], cors, vary from "./cors.bpl";
export [Cors];
export vary;

struct Form {
    fields: Map<string, string>,
    frame hasValidBody(body: string, bytes: long) ret bool {
        return (body != nullptr) && (bytes >= 0) && (bytes <= 1048576) && (strlen(body) == bytes);
    }

    frame decode(body: string) ret Option<Form> {
        local form: Form;
        form.fields = Map<string, string>.new();
        local owned: *Form = &form;
        local transferred: bool = false;
        local completed: *bool = &transferred;
        defer {
            if (!completed[0]) {
                owned.destroy();
            }
        }
        if (!HttpParser.parseQuery(body, &form.fields)) {
            return Option<Form>.None;
        }
        transferred = true;
        return Option<Form>.Some(form);
    }

    frame tryParse(body: string, bytes: long) ret Option<Form> {
        if (!Form.hasValidBody(body, bytes)) {
            return Option<Form>.None;
        }
        return Form.decode(body);
    }

    frame parse(body: string, bytes: long) ret Form {
        if (!Form.hasValidBody(body, bytes)) {
            throw "Form requires a bounded text body";
        }
        local decoded: Option<Form> = Form.decode(body);
        if (!decoded.isSome()) {
            throw "Invalid form encoding";
        }
        return decoded.unwrap();
    }
    frame get(this: *Form, key: string) ret Option<string> {
        return this.fields.get(key);
    }
    frame destroy(this: *Form) {
        releaseStrings(&this.fields);
    }
}

import [AccessLog], requestId, accessLog from "./logging.bpl";
export [AccessLog];
export requestId;
export accessLog;

import [Negotiation] from "./negotiation.bpl";
export [Negotiation];

import [Compression], [CompressedBytes], compression from "./compression.bpl";
export [Compression];
export [CompressedBytes];
export compression;

import [Multipart], [MultipartPart] from "./multipart.bpl";
export [Multipart];
export [MultipartPart];
