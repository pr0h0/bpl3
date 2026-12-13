import [SqlRow], [SqlValue] from "bpl-laravel/sqlite";
import [Factory], [Faker] from "bpl-laravel/factory";
import [Note], [Notes] from "../../app/models/note.bpl";

export definition;
export factory;

# A note's default attributes.
frame definition(row: *SqlRow, fake: *Faker) {
    row.set("title", SqlValue.Text(fake.sentence(4)));
}

# Use count(), state(), set(), has() and for(), then create(). The
# repository must outlive the factory; destroy the factory afterwards.
frame factory(repository: *Notes) ret Factory<Note> {
    return Factory<Note>.new(repository.query, definition);
}
