import [Schema], [Blueprint] from "bpl-laravel/database";

export up;
export down;

frame columns(table: *Blueprint) {
    table.id();
    table.string("title", 120);
}

frame up(schema: *Schema) {
    schema.create("notes", columns);
}

frame down(schema: *Schema) {
    schema.dropIfExists("notes");
}
