import [SQLite], [Migrations] from "bpl-sqlite";

export migrate;

frame createNotes(db: *SQLite) {
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 2147483647), title TEXT NOT NULL)");
}

frame migrate(db: *SQLite) ret bool {
    return Migrations.apply(db, 1, "create_notes", "notes-v1", createNotes);
}
