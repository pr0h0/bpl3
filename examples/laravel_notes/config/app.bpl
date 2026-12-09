import [Env] from "std/env.bpl";
import [Validator] from "bpl-validation";
import [Option] from "std/option.bpl";

export [Config];

struct Config {
    host: string,
    port: int,
    database: string,
    views: string,

    frame load() ret Config {
        local validator: Validator = Validator.new();
        local owner: *Validator = &validator;
        defer owner.destroy();
        local port: Option<int> = validator.integer("APP_PORT", Env.getOr("APP_PORT", "8080"), 1, 65535);
        if (!port.isSome()) {
            throw "APP_PORT must be an integer from 1 to 65535";
        }
        return Config { host: Env.getOr("APP_HOST", "127.0.0.1"), port: port.unwrap(), database: Env.getOr("DB_DATABASE", "notes.sqlite"), views: Env.getOr("VIEW_PATH", "resources/views") };
    }
}
