import [Console] from "bpl-laravel";
import registerCommands from "./routes/console.bpl";

frame main(argc: int, argv: *string) ret int {
    local console: Console = Console.new("notes");
    local owner: *Console = &console;
    defer owner.destroy();
    registerCommands(&console);
    return console.run(argc, argv);
}
