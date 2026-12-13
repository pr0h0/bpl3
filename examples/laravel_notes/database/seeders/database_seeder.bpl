import [Seeder], [Seeders] from "bpl-laravel/database";
import [ModelCollection], [SqlValue] from "bpl-laravel/sqlite";
import [Factory] from "bpl-laravel/factory";
import [Note], [Notes] from "../../app/models/note.bpl";
import * as notes from "../factories/note_factory.bpl";

export register;

# Seeds the application's database: `notes db:seed` or `migrate --seed`.
frame run(seeder: *Seeder) {
    local repository: Notes = Notes { database: seeder.db };
    local factory: Factory<Note> = notes.factory(&repository);
    local owner: *Factory<Note> = &factory;
    defer owner.destroy();
    local created: ModelCollection<Note> = factory.set("title", SqlValue.Text("Welcome to BPL Notes")).create();
    created.destroy();
}

frame register(seeders: *Seeders) {
    seeders.add("DatabaseSeeder", run);
}
