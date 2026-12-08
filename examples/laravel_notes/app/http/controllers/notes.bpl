import [Request], [Response], [Routes] from "bpl-laravel";
import [Notes], [Note] from "../../models/note.bpl";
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

struct NotesController {
    repository: Notes,
    routes: *Routes,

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
