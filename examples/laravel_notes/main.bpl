import [Console] from "bpl-laravel";
import [MigrationCommands] from "bpl-laravel/database";
import registerCommands, openDatabase from "./routes/console.bpl";
import defineMigrations from "./database/migrations.bpl";

frame main(argc: int, argv: *string) ret int {
    local console: Console = Console.new("notes");
    local owner: *Console = &console;
    defer owner.destroy();
    local migrations: MigrationCommands = MigrationCommands.new(openDatabase, defineMigrations);
    migrations.register(&console);
    registerCommands(&console);
    return console.run(argc, argv);
}
