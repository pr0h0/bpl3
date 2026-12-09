import [Schema], [Blueprint] from "bpl-laravel/database";

export createNotesTable;
export dropNotesTable;

frame notesTable(table: *Blueprint) {
    table.id();
    table.string("title", 120);
}

frame createNotesTable(schema: *Schema) {
    schema.create("notes", notesTable);
}

frame dropNotesTable(schema: *Schema) {
    schema.drop("notes");
}
