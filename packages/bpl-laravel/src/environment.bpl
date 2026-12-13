import [Env] from "std/env.bpl";
import configFlag, configText from "./config_store.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp from "std/c.bpl";

extern access(path: string, mode: int) ret int;

export [Environment];

frame fileExists(path: string) ret bool {
    return access(path, 0) == 0;
}

frame environmentPath(out: *StringBuilder, directory: string, suffix: string) {
    out.clear();
    out.append(directory);
    out.append("/.env");
    if (suffix != nullptr) {
        out.appendChar('.');
        out.append(suffix);
    }
}

# Laravel's environment bootstrap. Values already in the process environment
# take precedence over the file, as with Laravel's immutable dotenv loader.
struct Environment {
    # The environment file Laravel reads: `<directory>/.env.<APP_ENV>` when
    # APP_ENV is set and that file exists, otherwise `<directory>/.env`
    # (which may not exist). Throws for a missing directory or an APP_ENV
    # that is not a plain name.
    frame path(directory: string) ret String {
        if ((directory == nullptr) || (directory[0] == 0)) {
            throw "Missing environment directory";
        }
        local path: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &path;
        defer owner.destroy();
        local selected: string = Env.get("APP_ENV");
        if ((selected != nullptr) && (selected[0] != 0)) {
            local i: int = 0;
            loop (selected[i] != 0) {
                local ch: char = selected[i];
                local safe: bool = ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '_') || (ch == '-');
                if (!safe) {
                    throw "APP_ENV may contain only letters, digits, underscores and hyphens";
                }
                i = i + 1;
            }
            environmentPath(&path, directory, selected);
            if (!fileExists(path.toString())) {
                environmentPath(&path, directory, nullptr);
            }
        } else {
            environmentPath(&path, directory, nullptr);
        }
        return String.new(path.toString());
    }

    # Loads `<directory>/.env.<APP_ENV>` when APP_ENV is set and that file
    # exists, otherwise `<directory>/.env`. A missing file is skipped. Returns
    # the number of variables set and throws when the file is malformed or
    # unreadable.
    frame load(directory: string) ret int {
        local path: String = Environment.path(directory);
        local owner: *String = &path;
        defer owner.destroy();
        if (!fileExists(path.toString())) {
            return 0;
        }
        local count: int = Env.loadFile(path.toString(), false);
        if (count < 0) {
            throw "Invalid environment file";
        }
        return count;
    }

    # APP_ENV, defaulting to "production" as in Laravel.
    frame name() ret string {
        local value: string = configText("app.env", "APP_ENV");
        if ((value == nullptr) || (value[0] == 0)) {
            return "production";
        }
        return value;
    }

    frame matches(environment: string) ret bool {
        return (environment != nullptr) && (strcmp(Environment.name(), environment) == 0);
    }

    frame isLocal() ret bool {
        return Environment.matches("local");
    }

    frame isProduction() ret bool {
        return Environment.matches("production");
    }

    # APP_DEBUG as a boolean ("true", "1", "yes" or "on"), defaulting to false.
    frame debug() ret bool {
        return configFlag("app.debug", "APP_DEBUG", false);
    }
}
