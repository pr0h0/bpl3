import [Schema], [Blueprint] from "bpl-laravel/database";

export up;
export down;

frame jobs(table: *Blueprint) {
    table.id();
    table.string("queue", 255).index();
    table.longText("payload");
    table.integer("attempts");
    table.integer("reserved_at").nullable();
    table.integer("available_at");
    table.integer("created_at");
}

frame failedJobs(table: *Blueprint) {
    table.id();
    table.string("uuid", 255).unique();
    table.text("connection");
    table.text("queue");
    table.longText("payload");
    table.longText("exception");
    table.timestamp("failed_at").useCurrent();
}

frame up(schema: *Schema) {
    schema.create("jobs", jobs);
    schema.create("failed_jobs", failedJobs);
}

frame down(schema: *Schema) {
    schema.dropIfExists("jobs");
    schema.dropIfExists("failed_jobs");
}
