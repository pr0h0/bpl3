import [Request], [Response] from "bpl-express";
import [Validator] from "bpl-validation";
import requireJson from "bpl-web-middleware";
import [JSON] from "std/json.bpl";
import [String] from "std/string.bpl";
import strlen from "std/c.bpl";

export [FormRequest];
export allowAnyone;

frame allowAnyone(_req: *Request) ret bool {
    return true;
}

# The action borrows its input for the duration of the call. The typed JSON
# allocation is released on success, validation failure, or a thrown error.
struct FormRequest<T> {
    max_bytes: long,
    authorize: Lambda<bool>(*Request),
    rules: Lambda<void>(*T, *Validator),
    action: Lambda<void>(*T, *Request, *Response),

    frame new(maxBytes: long, authorize: Lambda<bool>(*Request), rules: Lambda<void>(*T, *Validator), action: Lambda<void>(*T, *Request, *Response)) ret FormRequest<T> {
        if (maxBytes < 1) {
            throw "Form request body limit must be positive";
        }
        return FormRequest<T> { max_bytes: maxBytes, authorize: authorize, rules: rules, action: action };
    }

    frame handle(this: *FormRequest<T>, req: *Request, res: *Response) {
        if (!this.authorize(req)) {
            res.status(403).json("{\"error\":\"Forbidden\"}");
            return;
        }
        requireJson(req, res);
        if (res.body_sent) {
            return;
        }
        if (req.body_length > this.max_bytes) {
            res.status(413).json("{\"error\":\"Request body too large\"}");
            return;
        }
        if ((req.body == nullptr) || (strlen(req.body) != req.body_length)) {
            res.status(400).json("{\"error\":\"Invalid JSON\"}");
            return;
        }
        local input: *T = JSON.parse<T>(req.body);
        if (input == nullptr) {
            res.status(400).json("{\"error\":\"Invalid JSON\"}");
            return;
        }
        defer JSON.free<T>(input);

        local validator: Validator = Validator.new();
        local owner: *Validator = &validator;
        defer owner.destroy();
        this.rules(input, &validator);
        if (!validator.ok()) {
            local errors: String = validator.json();
            local errorsOwner: *String = &errors;
            defer errorsOwner.destroy();
            res.status(422).json(errors.data);
            return;
        }
        this.action(input, req, res);
    }
}
