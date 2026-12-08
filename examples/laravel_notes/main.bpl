import [Application], [RouteInfo], [HttpMethod] from "bpl-laravel";
import [Services] from "./app/providers/app_provider.bpl";
import configure from "./bootstrap/app.bpl";
import [Config] from "./config/app.bpl";
import migrate from "./database/migrations/create_notes.bpl";
import [SQLite], [Statement] from "bpl-sqlite";
import printf, strcmp from "std/c.bpl";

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
        printf("%-7s %-22s %s\n", methodName(route.method), route.pattern, route.name);
    }
}

frame main(argc: int, argv: *string) ret int {
    if ((argc == 2) && (strcmp(argv[1], "route:list") == 0)) {
        listRoutes();
        return 0;
    }
    if ((argc != 2) || ((strcmp(argv[1], "serve") != 0) && (strcmp(argv[1], "migrate") != 0))) {
        printf("Usage: notes serve | migrate | route:list\n");
        if ((argc == 2) && (strcmp(argv[1], "--help") == 0)) {
            return 0;
        }
        return 2;
    }
    try {
        local config: Config = Config.load();
        local db: SQLite = SQLite.open(config.database);
        local owner: *SQLite = &db;
        defer owner.close();
        if (strcmp(argv[1], "migrate") == 0) {
            if (migrate(&db)) {
                printf("Applied create_notes\n");
            } else {
                printf("Nothing to migrate\n");
            }
        } else {
            runHttp(&config, &db);
        }
        return 0;
    } catch (message: string) {
        printf("%s\n", message);
    } catch {
        printf("Application command failed\n");
    }
    return 1;
}
