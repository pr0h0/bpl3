import [Seeder], [Seeders] from "bpl-laravel/database";

export register;

# Seeds the application's database: `notes db:seed` or `migrate --seed`.
frame run(seeder: *Seeder) {
    seeder.db.exec("INSERT INTO notes (title) VALUES ('Welcome to BPL Notes')");
}

frame register(seeders: *Seeders) {
    seeders.add("DatabaseSeeder", run);
}
