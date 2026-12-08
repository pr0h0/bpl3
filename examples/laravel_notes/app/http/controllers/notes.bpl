import [Request], [Response], [Routes] from "bpl-laravel";
import [Notes], [Note] from "../../models/note.bpl";
import [Validator] from "bpl-validation";
import [Option] from "std/option.bpl";
import [JSON] from "std/json.bpl";
import [String] from "std/string.bpl";
import [Map] from "std/map.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, strlen from "std/c.bpl";

export [NotesController];

struct NoteInput {
    title: string,
}

frame sendNote(res: *Response, note: *Note) {
    local body: String = JSON.stringify<Note>(note);
    local owner: *String = &body;
    defer owner.destroy();
    res.json(body.data);
}

struct NotesController {
    notes: Notes,
    routes: *Routes,

    frame show(this: *NotesController, req: *Request, res: *Response) {
        local validator: Validator = Validator.new();
        local validatorOwner: *Validator = &validator;
        defer validatorOwner.destroy();
        local id: Option<int> = validator.integer("id", req.getParam("note").unwrapOr(""), 1, 2147483647);
        if (!id.isSome()) {
            res.status(404).json("{\"error\":\"Note not found\"}");
            return;
        }
        local found: Option<Note> = this.notes.find(id.unwrap());
        if (!found.isSome()) {
            res.status(404).json("{\"error\":\"Note not found\"}");
            return;
        }
        local note: Note = found.unwrap();
        defer free(note.title);
        sendNote(res, &note);
    }

    frame store(this: *NotesController, req: *Request, res: *Response) {
        if (req.body_length > 4096) {
            res.status(413).json("{\"error\":\"Note input too large\"}");
            return;
        }
        if ((req.body == nullptr) || (strlen(req.body) != req.body_length)) {
            res.status(400).json("{\"error\":\"Invalid JSON\"}");
            return;
        }
        local input: *NoteInput = JSON.parse<NoteInput>(req.body);
        if (input == nullptr) {
            res.status(400).json("{\"error\":\"Invalid JSON\"}");
            return;
        }
        defer JSON.free<NoteInput>(input);
        local validator: Validator = Validator.new();
        local validatorOwner: *Validator = &validator;
        defer validatorOwner.destroy();
        validator.required("title", input.title).length("title", input.title, 1, 120);
        if (!validator.ok()) {
            local errors: String = validator.json();
            local errorsOwner: *String = &errors;
            defer errorsOwner.destroy();
            res.status(422).json(errors.data);
            return;
        }
        local id: long = this.notes.create(input.title);
        local number: StringBuilder = StringBuilder.new(24);
        local numberOwner: *StringBuilder = &number;
        defer numberOwner.destroy();
        number.appendLong(id);
        local parameters: Map<string, string> = Map<string, string>.new();
        local paramsOwner: *Map<string, string> = &parameters;
        defer paramsOwner.destroy();
        parameters.set("note", number.toString());
        local url: String = this.routes.url("notes.show", &parameters);
        local urlOwner: *String = &url;
        defer urlOwner.destroy();
        res.status(201).setHeader("Location", url.data);
        local note: Note = Note { id: id, title: input.title };
        sendNote(res, &note);
    }
}
