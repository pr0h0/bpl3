import [Request], [Response], [Routes] from "bpl-laravel";
import [ModelPage] from "bpl-laravel/sqlite";
import [Validator] from "bpl-validation";
import [Option] from "std/option.bpl";
import [Array] from "std/array.bpl";
import [Notes], [Note], parseNoteId from "../../models/note.bpl";
import [StoreNote] from "../requests/store_note.bpl";
import [JSON] from "std/json.bpl";
import [String] from "std/string.bpl";
import [Map] from "std/map.bpl";
import [StringBuilder] from "std/string_builder.bpl";

export [NotesController];
export showNote;
export missingNote;

frame sendNote(res: *Response, note: *Note) {
    local body: String = JSON.stringify<Note>(note);
    local owner: *String = &body;
    defer owner.destroy();
    res.json(body.data);
}

frame showNote(note: *Note, _req: *Request, res: *Response) {
    sendNote(res, note);
}

frame missingNote(_req: *Request, res: *Response) {
    res.status(404).json("{\"error\":\"Note not found\"}");
}

struct NotesPage {
    data: Array<Note>,
    page: int,
    per_page: int,
    has_more: bool,
}

struct NotesController {
    repository: Notes,
    routes: *Routes,

    frame index(this: *NotesController, req: *Request, res: *Response) {
        local validator: Validator = Validator.new();
        local validatorOwner: *Validator = &validator;
        defer validatorOwner.destroy();
        local page: Option<int> = validator.integer("page", req.query.get("page").unwrapOr("1"), 1, 2147483647);
        local perPage: Option<int> = validator.integer("per_page", req.query.get("per_page").unwrapOr("20"), 1, 100);
        if (!validator.ok()) {
            local errors: String = validator.json();
            local errorsOwner: *String = &errors;
            defer errorsOwner.destroy();
            res.status(422).json(errors.data);
            return;
        }
        local results: ModelPage<Note> = this.repository.paginate(page.unwrap(), perPage.unwrap());
        local owner: *ModelPage<Note> = &results;
        defer owner.destroy();
        local payload: NotesPage = NotesPage { data: results.items, page: results.page, per_page: results.perPage, has_more: results.hasMore };
        local body: String = JSON.stringify<NotesPage>(&payload);
        local bodyOwner: *String = &body;
        defer bodyOwner.destroy();
        res.json(body.data);
    }

    frame update(this: *NotesController, input: *StoreNote, req: *Request, res: *Response) {
        local id: Option<int> = parseNoteId(req.getParam("note").unwrapOr(""));
        if (!id.isSome() || !this.repository.update(id.unwrap(), input.title)) {
            missingNote(req, res);
            return;
        }
        local note: Note = Note { id: id.unwrap(), title: input.title };
        sendNote(res, &note);
    }

    frame remove(this: *NotesController, req: *Request, res: *Response) {
        local id: Option<int> = parseNoteId(req.getParam("note").unwrapOr(""));
        if (!id.isSome() || !this.repository.remove(id.unwrap())) {
            missingNote(req, res);
            return;
        }
        res.status(204).end();
    }

    frame store(this: *NotesController, input: *StoreNote, _req: *Request, res: *Response) {
        local id: long = this.repository.create(input.title);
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
