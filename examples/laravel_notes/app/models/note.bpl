import [SQLite], [Statement] from "bpl-sqlite";
import [ModelQuery], [ModelPage], [SqlValue] from "bpl-laravel/sqlite";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";

import [Validator] from "bpl-validation";
import free from "std/c.bpl";

export [Note];
export [Notes];
export releaseNote;
export parseNoteId;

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

    frame update(this: *Notes, id: long, title: string) ret bool {
        local query: Statement = this.database.prepare("UPDATE notes SET title=? WHERE id=?");
        local owner: *Statement = &query;
        defer owner.close();
        query.bindText(1, title).bindInt(2, id);
        query.step();
        return this.database.changes() != 0;
    }

    frame remove(this: *Notes, id: long) ret bool {
        local query: Statement = this.database.prepare("DELETE FROM notes WHERE id=?");
        local owner: *Statement = &query;
        defer owner.close();
        query.bindInt(1, id);
        query.step();
        return this.database.changes() != 0;
    }

    frame query(this: *Notes) ret ModelQuery<Note> {
        return ModelQuery<Note>.new(this.database, "notes", "id,title", decodeNote, releaseNote);
    }

    frame resolve(this: *Notes, key: string) ret Option<Note> {
        local id: Option<int> = parseNoteId(key);
        if (!id.isSome()) {
            return Option<Note>.None;
        }
        local query: ModelQuery<Note> = this.query();
        local owner: *ModelQuery<Note> = &query;
        defer owner.destroy();
        return query.where("id", SqlValue.Integer(id.unwrap())).first();
    }

    frame paginate(this: *Notes, page: int, perPage: int) ret ModelPage<Note> {
        local query: ModelQuery<Note> = this.query();
        local owner: *ModelQuery<Note> = &query;
        defer owner.destroy();
        return query.orderBy("id", true).simplePaginate(page, perPage);
    }
}

frame parseNoteId(key: string) ret Option<int> {
    local validator: Validator = Validator.new();
    local owner: *Validator = &validator;
    defer owner.destroy();
    return validator.integer("id", key, 1, 2147483647);
}

# Copy SQLite column text before its statement advances or closes.
frame decodeNote(row: *Statement) ret Note {
    local id: long = row.integer(0);
    local title: String = String.new(row.text(1));
    return Note { id: id, title: title.data };
}
