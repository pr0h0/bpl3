import [Application], [Console], [RouteCommands] from "bpl-laravel";
import [Services] from "../app/providers/app_provider.bpl";
import configure from "../bootstrap/app.bpl";
import [Settings] from "../config/app.bpl";
import [SQLite], [Statement] from "bpl-sqlite";
import [Views] from "bpl-laravel/view";
import [Exceptions] from "bpl-laravel/exceptions";
import [Schedule] from "bpl-laravel/schedule";
import printf from "std/c.bpl";

export registerCommands;
export defineSchedule;
export openDatabase;

frame runHttp(config: *Settings, database: *SQLite) {
    # Fail at startup if the migrate command has yet to install the schema.
    local check: Statement = database.prepare("SELECT id, title FROM notes LIMIT 0");
    check.close();
    local views: Views = Views.new(config.views);
    local viewsOwner: *Views = &views;
    defer viewsOwner.destroy();
    local services: Services;
    services.database = database;
    services.views = &views;
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    configure(&app, &services);
    # Laravel's exception handler: reports failures to the log and renders
    # resources/views/errors/<status> or the default error pages.
    local exceptions: Exceptions = Exceptions.new();
    local exceptionsOwner: *Exceptions = &exceptions;
    defer exceptionsOwner.destroy();
    exceptions.useViews(&views).register(&app);
    app.listen(config.host, config.port);
}

# route:list builds the routes without services, then lists them with the
# framework's RouteCommands (Laravel's route:list options).
frame routesCommand(argc: int, argv: *string) ret int {
    local services: Services;
    services.database = nullptr;
    services.views = nullptr;
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    configure(&app, &services);
    local commands: RouteCommands = RouteCommands.new(&app.routes);
    return commands.list(argc, argv);
}

frame openDatabase() ret SQLite {
    local config: Settings = Settings.load();
    return SQLite.open(config.database);
}

frame serve() ret int {
    try {
        local config: Settings = Settings.load();
        local db: SQLite = SQLite.open(config.database);
        local owner: *SQLite = &db;
        defer owner.close();
        runHttp(&config, &db);
        return 0;
    } catch (message: string) {
        printf("%s\n", message);
    } catch {
        printf("Application command failed\n");
    }
    return 1;
}

frame serveCommand(argc: int, _argv: *string) ret int {
    if (argc != 0) {
        printf("Usage: notes serve\n");
        return 2;
    }
    return serve();
}

frame registerCommands(console: *Console) {
    console.register("serve", "Start the HTTP server", serveCommand);
    console.register("route:list", "List all registered routes [--method=] [--name=] [--path=] [--except-path=] [--sort=] [--reverse] [--json]", routesCommand);
}

# The task schedule `notes schedule:run` checks every minute; run that from
# cron (* * * * *) or keep `notes schedule:work` running.
frame defineSchedule(schedule: *Schedule) {
    schedule.command("queue:work --stop-when-empty").everyMinute();
}
