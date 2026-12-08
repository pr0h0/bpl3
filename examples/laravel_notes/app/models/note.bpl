import [SQLite], [Statement] from "bpl-sqlite";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";

import [Validator] from "bpl-validation";
import free from "std/c.bpl";

export [Note];
export [Notes];
export releaseNote;

struct Note {
    id: long,
    title: string,
}

frame releaseNote(note: *Note) {
    free(note.title);
}

struct Notes {
    database: *SQLite,

    frame create(this: *Notes, title: string) ret long {
        local query: Statement = this.database.prepare("INSERT INTO notes(title) VALUES(?)");
        local owner: *Statement = &query;
        defer owner.close();
        query.bindText(1, title);
        query.step();
        return this.database.lastInsertId();
    }

    frame resolve(this: *Notes, key: string) ret Option<Note> {
        local validator: Validator = Validator.new();
        local owner: *Validator = &validator;
        defer owner.destroy();
        local id: Option<int> = validator.integer("id", key, 1, 2147483647);
        if (!id.isSome()) {
            return Option<Note>.None;
        }
        return this.find(id.unwrap());
    }

    # The returned note owns its title. SQLite only lends column text until
    # the statement advances or closes.
    frame find(this: *Notes, id: long) ret Option<Note> {
        local query: Statement = this.database.prepare("SELECT id, title FROM notes WHERE id=?");
        local owner: *Statement = &query;
        defer owner.close();
        query.bindInt(1, id);
        if (!query.step()) {
            return Option<Note>.None;
        }
        local title: String = String.new(query.text(1));
        return Option<Note>.Some(Note { id: query.integer(0), title: title.data });
    }
}
