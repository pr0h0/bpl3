import [StringBuilder] from "std/string_builder.bpl";
import [Application], [RouteInfo], [HttpMethod], [Console], [RouteMethods], httpMethodName from "bpl-laravel";
import [Services] from "../app/providers/app_provider.bpl";
import configure from "../bootstrap/app.bpl";
import [Config] from "../config/app.bpl";
import [SQLite], [Statement] from "bpl-sqlite";
import [Views] from "bpl-laravel/view";
import [Schedule] from "bpl-laravel/schedule";
import printf from "std/c.bpl";

export registerCommands;
export defineSchedule;
export openDatabase;

frame runHttp(config: *Config, database: *SQLite) {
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
    app.listen(config.host, config.port);
}

frame listRoutes() {
    local services: Services;
    services.database = nullptr;
    services.views = nullptr;
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    configure(&app, &services);
    loop (local i: int = 0; i < app.routes.count(); i = i + 1) {
        local route: RouteInfo = app.routes.info(i);
        local methods: StringBuilder = StringBuilder.new(32);
        local label: *StringBuilder = &methods;
        defer label.destroy();
        local known: HttpMethod[8] = RouteMethods.known();
        loop (local j: int = 0; j < 8; j = j + 1) {
            if (route.methods.includes(known[j])) {
                if (methods.len() > 0) {
                    methods.append("|");
                }
                methods.append(httpMethodName(known[j]));
            }
        }
        printf("%-7s %-22s %s\n", methods.toString(), route.pattern, route.name);
    }
}

frame routesCommand(argc: int, _argv: *string) ret int {
    if (argc != 0) {
        printf("Usage: notes route:list\n");
        return 2;
    }
    listRoutes();
    return 0;
}

frame openDatabase() ret SQLite {
    local config: Config = Config.load();
    return SQLite.open(config.database);
}

frame serve() ret int {
    try {
        local config: Config = Config.load();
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
    console.register("route:list", "List registered HTTP routes", routesCommand);
}

# The task schedule `notes schedule:run` checks every minute; run that from
# cron (* * * * *) or keep `notes schedule:work` running.
frame defineSchedule(schedule: *Schedule) {
    schedule.command("queue:work --stop-when-empty").everyMinute();
}
