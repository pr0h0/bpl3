import [Request], [Response] from "bpl-express";
import [Validator] from "bpl-validation";
import [Form], hasMediaType, requireJson from "bpl-web-middleware";
import [Option] from "std/option.bpl";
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
    form_decoder: Option<Lambda<T>(*Form)>,
    invalid_form: Option<Lambda<void>(*Form, string, *Request, *Response)>,

    frame new(maxBytes: long, authorize: Lambda<bool>(*Request), rules: Lambda<void>(*T, *Validator), action: Lambda<void>(*T, *Request, *Response)) ret FormRequest<T> {
        if (maxBytes < 1) {
            throw "Form request body limit must be positive";
        }
        return FormRequest<T> { max_bytes: maxBytes, authorize: authorize, rules: rules, action: action, form_decoder: Option<Lambda<T>(*Form)>.None, invalid_form: Option<Lambda<void>(*Form, string, *Request, *Response)>.None };
    }

    # The decoder may borrow field strings from the form. The form remains
    # alive until rules and the action have returned.
    frame acceptForm(this: *FormRequest<T>, decoder: Lambda<T>(*Form)) {
        this.form_decoder = Option<Lambda<T>(*Form)>.Some(decoder);
    }

    # The form and serialized errors are borrowed for the callback.
    frame onInvalidForm(this: *FormRequest<T>, handler: Lambda<void>(*Form, string, *Request, *Response)) {
        this.invalid_form = Option<Lambda<void>(*Form, string, *Request, *Response)>.Some(handler);
    }

    frame handle(this: *FormRequest<T>, req: *Request, res: *Response) {
        if (!this.authorize(req)) {
            res.status(403).json("{\"error\":\"Forbidden\"}");
            return;
        }
        local useForm: bool = this.form_decoder.isSome() && hasMediaType(req, "application/x-www-form-urlencoded");
        if (!useForm) {
            requireJson(req, res);
            if (res.body_sent) {
                return;
            }
        }
        if (req.body_length > this.max_bytes) {
            res.status(413).json("{\"error\":\"Request body too large\"}");
            return;
        }
        if (useForm) {
            this.handleForm(req, res);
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
        this.validate(input, req, res);
    }

    frame handleForm(this: *FormRequest<T>, req: *Request, res: *Response) {
        local decoded: Option<Form> = Form.tryParse(req.body, req.body_length);
        if (!decoded.isSome()) {
            res.status(400).json("{\"error\":\"Invalid form encoding\"}");
            return;
        }
        local form: Form = decoded.unwrap();
        local owner: *Form = &form;
        defer owner.destroy();
        local decode: Lambda<T>(*Form) = this.form_decoder.unwrap();
        local input: T = decode(&form);
        this.validateInput(&input, &form, req, res);
    }

    frame validate(this: *FormRequest<T>, input: *T, req: *Request, res: *Response) {
        this.validateInput(input, nullptr, req, res);
    }

    frame validateInput(this: *FormRequest<T>, input: *T, form: *Form, req: *Request, res: *Response) {
        local validator: Validator = Validator.new();
        local owner: *Validator = &validator;
        defer owner.destroy();
        this.rules(input, &validator);
        if (!validator.ok()) {
            local errors: String = validator.json();
            local errorsOwner: *String = &errors;
            defer errorsOwner.destroy();
            if ((form != nullptr) && this.invalid_form.isSome()) {
                local handler: Lambda<void>(*Form, string, *Request, *Response) = this.invalid_form.unwrap();
                handler(form, errors.data, req, res);
            } else {
                res.status(422).json(errors.data);
            }
            return;
        }
        this.action(input, req, res);
    }
}
