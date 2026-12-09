import [Migrator] from "bpl-laravel/database";
import createNotesTable, dropNotesTable from "./migrations/create_notes_table.bpl";

export defineMigrations;

# Migrations run in the order they are added here.
frame defineMigrations(migrator: *Migrator) {
    migrator.add("0001_01_01_000000_create_notes_table", createNotesTable, dropNotesTable);
}
