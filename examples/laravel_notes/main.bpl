import [Console], [Environment], [KeyCommands], [MakeCommands] from "bpl-laravel";
import [MigrationCommands] from "bpl-laravel/database";
import [CacheCommands] from "bpl-laravel/cache";
import [QueueCommands] from "bpl-laravel/queue";
import [Schedule], [ScheduleCommands] from "bpl-laravel/schedule";
import [StorageCommands] from "bpl-laravel/storage";
import defineJobs from "./app/jobs.bpl";
import registerCommands, defineSchedule, openDatabase from "./routes/console.bpl";
import defineMigrations from "./database/migrations.bpl";
import defineSeeders from "./database/seeders.bpl";
import printf from "std/c.bpl";

frame main(argc: int, argv: *string) ret int {
    # Load .env (or .env.<APP_ENV>) before any configuration is read.
    try {
        Environment.load(".");
    } catch (message: string) {
        printf("%s\n", message);
        return 1;
    }
    local console: Console = Console.new("notes");
    local owner: *Console = &console;
    defer owner.destroy();
    local migrations: MigrationCommands = MigrationCommands.new(openDatabase, defineMigrations);
    migrations.seeders(defineSeeders).register(&console);
    local generators: MakeCommands = MakeCommands.new(".");
    generators.register(&console);
    local keys: KeyCommands = KeyCommands.new(".");
    keys.register(&console);
    local cache: CacheCommands = CacheCommands.new(openDatabase);
    cache.register(&console);
    local queue: QueueCommands = QueueCommands.new(openDatabase, defineJobs);
    queue.register(&console);
    local schedule: Schedule = Schedule.new();
    local scheduleOwner: *Schedule = &schedule;
    defer scheduleOwner.destroy();
    defineSchedule(&schedule);
    local scheduler: ScheduleCommands = ScheduleCommands.new(&schedule);
    scheduler.register(&console);
    local storage: StorageCommands = StorageCommands.new(".");
    local storageOwner: *StorageCommands = &storage;
    defer storageOwner.destroy();
    storage.register(&console);
    registerCommands(&console);
    return console.run(argc, argv);
}
