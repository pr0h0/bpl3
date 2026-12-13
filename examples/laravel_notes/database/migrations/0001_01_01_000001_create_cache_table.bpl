import [Schema], [Blueprint] from "bpl-laravel/database";

export up;
export down;

frame cache(table: *Blueprint) {
    table.string("key", 255).primary();
    table.mediumText("value");
    table.integer("expiration").index();
}

frame cacheLocks(table: *Blueprint) {
    table.string("key", 255).primary();
    table.string("owner", 255);
    table.integer("expiration").index();
}

frame up(schema: *Schema) {
    schema.create("cache", cache);
    schema.create("cache_locks", cacheLocks);
}

frame down(schema: *Schema) {
    schema.dropIfExists("cache");
    schema.dropIfExists("cache_locks");
}
