import [SQLite], [Statement] from "bpl-sqlite";
import [ModelQuery], [ModelPage], [SqlValue], [SqlRow] from "bpl-laravel/sqlite";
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
        local row: SqlRow = SqlRow.new();
        local rowOwner: *SqlRow = &row;
        defer rowOwner.destroy();
        row.set("title", SqlValue.Text(title));
        local query: ModelQuery<Note> = this.query();
        local owner: *ModelQuery<Note> = &query;
        defer owner.destroy();
        return query.insert(&row);
    }

    frame update(this: *Notes, id: long, title: string) ret bool {
        local row: SqlRow = SqlRow.new();
        local rowOwner: *SqlRow = &row;
        defer rowOwner.destroy();
        row.set("title", SqlValue.Text(title));
        local query: ModelQuery<Note> = this.query();
        local owner: *ModelQuery<Note> = &query;
        defer owner.destroy();
        return query.where("id", SqlValue.Integer(id)).update(&row) != 0;
    }

    frame remove(this: *Notes, id: long) ret bool {
        local query: ModelQuery<Note> = this.query();
        local owner: *ModelQuery<Note> = &query;
        defer owner.destroy();
        return query.where("id", SqlValue.Integer(id)).delete() != 0;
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
