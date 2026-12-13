import [Config] from "bpl-laravel/config";
import [Validator] from "bpl-validation";
import [Option] from "std/option.bpl";

export defineConfig;
export [Settings];

# The application's configuration files (config/app.php, database.php and
# view.php). They run once at boot, after the environment file is loaded,
# or not at all once `notes config:cache` has written
# bootstrap/cache/config.json. Framework defaults fill every key left out.
frame defineConfig(config: *Config) {
    config.setEnv("app.name", "APP_NAME", "BPL Notes");
    config.setEnv("app.host", "APP_HOST", "127.0.0.1");
    config.setEnvInt("app.port", "APP_PORT", 8080);
    config.setString("database.default", "sqlite");
    config.setEnv("database.connections.sqlite.database", "DB_DATABASE", "notes.sqlite");
    config.setEnv("view.path", "VIEW_PATH", "resources/views");
}

# Typed settings read from the booted configuration.
struct Settings {
    host: string,
    port: int,
    database: string,
    views: string,

    frame load() ret Settings {
        local config: Config = Config.current();
        local validator: Validator = Validator.new();
        local owner: *Validator = &validator;
        defer owner.destroy();
        local port: Option<int> = Option<int>.None;
        if (config.has("app.port") && config.get("app.port").isInteger()) {
            port = Option<int>.Some(cast<int>(config.integer("app.port", 8080)));
        } else {
            port = validator.integer("APP_PORT", config.string("app.port", "8080"), 1, 65535);
        }
        if (!port.isSome() || (port.unwrap() < 1) || (port.unwrap() > 65535)) {
            throw "APP_PORT must be an integer from 1 to 65535";
        }
        return Settings { host: config.string("app.host", "127.0.0.1"), port: port.unwrap(), database: config.string("database.connections.sqlite.database", "notes.sqlite"), views: config.string("view.path", "resources/views") };
    }
}
