import [StringBuilder] from "std/string_builder.bpl";
import [Application], [RouteInfo], [HttpMethod], [Console], [RouteMethods] from "bpl-laravel";
import [Services] from "../app/providers/app_provider.bpl";
import configure from "../bootstrap/app.bpl";
import [Config] from "../config/app.bpl";
import migrate from "../database/migrations/create_notes.bpl";
import [SQLite], [Statement] from "bpl-sqlite";
import printf from "std/c.bpl";

export registerCommands;

frame runHttp(config: *Config, database: *SQLite) {
    # Fail at startup if the migrate command has yet to install the schema.
    local check: Statement = database.prepare("SELECT id, title FROM notes LIMIT 0");
    check.close();
    local services: Services;
    services.database = database;
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    configure(&app, &services);
    app.listen(config.host, config.port);
}

frame methodName(method: HttpMethod) ret string {
    return match (method) {
        HttpMethod.GET => "GET",
        HttpMethod.POST => "POST",
        HttpMethod.PUT => "PUT",
        HttpMethod.PATCH => "PATCH",
        HttpMethod.DELETE => "DELETE",
        HttpMethod.OPTIONS => "OPTIONS",
        HttpMethod.HEAD => "HEAD",
        HttpMethod.UNKNOWN => "UNKNOWN",
    };
}

frame listRoutes() {
    local services: Services;
    services.database = nullptr;
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    configure(&app, &services);
    loop (local i: int = 0; i < app.routes.count(); i = i + 1) {
        local route: RouteInfo = app.routes.info(i);
        local methods: StringBuilder = StringBuilder.new(32);
        local label: *StringBuilder = &methods;
        defer label.destroy();
        local known: HttpMethod[7] = RouteMethods.known();
        loop (local j: int = 0; j < 7; j = j + 1) {
            if (route.methods.includes(known[j])) {
                if (methods.len() > 0) {
                    methods.append("|");
                }
                methods.append(methodName(known[j]));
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

frame databaseCommand(serve: bool) ret int {
    try {
        local config: Config = Config.load();
        local db: SQLite = SQLite.open(config.database);
        local owner: *SQLite = &db;
        defer owner.close();
        if (serve) {
            runHttp(&config, &db);
        } else if (migrate(&db)) {
            printf("Applied create_notes\n");
        } else {
            printf("Nothing to migrate\n");
        }
        return 0;
    } catch (message: string) {
        printf("%s\n", message);
    } catch {
        printf("Application command failed\n");
    }
    return 1;
}

frame migrateCommand(argc: int, _argv: *string) ret int {
    if (argc != 0) {
        printf("Usage: notes migrate\n");
        return 2;
    }
    return databaseCommand(false);
}

frame serveCommand(argc: int, _argv: *string) ret int {
    if (argc != 0) {
        printf("Usage: notes serve\n");
        return 2;
    }
    return databaseCommand(true);
}

frame registerCommands(console: *Console) {
    console.register("serve", "Start the HTTP server", serveCommand);
    console.register("migrate", "Apply pending SQLite migrations", migrateCommand);
    console.register("route:list", "List registered HTTP routes", routesCommand);
}
