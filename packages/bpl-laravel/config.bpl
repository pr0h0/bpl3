# Laravel's configuration repository (Illuminate\Config\Repository) and the
# config:cache, config:clear and config:show commands. Values are PHP-like
# JSON trees: objects are associative arrays and arrays are lists. Keys use
# dot notation as Arr::get, Arr::has and Arr::set do.

import [Console] from "./src/console.bpl";
import [Environment] from "./src/environment.bpl";
import phpAppendFloat, phpIsIntegerText from "./src/php_value.bpl";
import configBind, configUnbind, configBound, configEnvValue, configLookupRoot from "./src/config_store.bpl";
import [Json], [JsonError], [JsonKind], [JsonValue] from "bpl-json";
import [Env] from "std/env.bpl";
import [Array] from "std/array.bpl";
import [FS], [FileInfo] from "std/fs.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import atoi, free, malloc, printf, snprintf, strcmp, strlen, strncmp from "std/c.bpl";

export [Config];
export [ConfigCommands];

# The text of the last error the repository threw. It stays valid until the
# next one, so it survives the repository that raised it.
global CONFIG_FAILURE: string = nullptr;

frame configRaise(text: string) {
    local copy: string = configCopy(text, strlen(text));
    free(CONFIG_FAILURE);
    CONFIG_FAILURE = copy;
    throw CONFIG_FAILURE;
}

frame configCopy(text: string, length: long) ret string {
    local copy: string = cast<string>(malloc(length + 1));
    if (copy == nullptr) {
        throw "Configuration allocation failed";
    }
    loop (local i: long = 0; i < length; i = i + 1) {
        copy[i] = text[i];
    }
    copy[length] = 0;
    return copy;
}

# A PHP integer array key: "0", "7", "-3" but not "07", "+1" or "1.0".
# Returns -1 for anything that is not a non-negative list index.
frame configIndex(segment: string) ret int {
    if ((segment[0] == 0) || ((segment[0] == '0') && (segment[1] != 0))) {
        return -1;
    }
    local index: int = 0;
    loop (local i: int = 0; segment[i] != 0; i = i + 1) {
        if ((segment[i] < '0') || (segment[i] > '9') || (index > 100000000)) {
            return -1;
        }
        index = (index * 10) + cast<int>(segment[i] - '0');
    }
    return index;
}

# The member `segment` of an array (by key or list index), or nullptr when
# it does not exist. A null member exists, as with array_key_exists.
frame configChild(container: *JsonValue, segment: string) ret *JsonValue {
    if (container == nullptr) {
        return nullptr;
    }
    if (container.kind == JsonKind.Object) {
        return container.get(segment);
    }
    if (container.kind == JsonKind.Array) {
        local index: int = configIndex(segment);
        if ((index < 0) || (index >= container.len())) {
            return nullptr;
        }
        return container.at(index);
    }
    return nullptr;
}

# Turns a list into the equivalent associative array in place: its items
# keep their order under the keys "0", "1", ...
frame configMakeAssociative(list: *JsonValue) {
    local buffer: StringBuilder = StringBuilder.new(12);
    local owner: *StringBuilder = &buffer;
    defer owner.destroy();
    loop (local i: int = 0; i < list.items.len(); i = i + 1) {
        buffer.clear();
        buffer.appendInt(i);
        list.keys.push(configCopy(buffer.toString(), buffer.length));
    }
    list.kind = JsonKind.Object;
}

# $array[$segment] = $value on an array, taking ownership of `value`.
frame configAssign(container: *JsonValue, segment: string, value: *JsonValue) {
    if (container.kind == JsonKind.Array) {
        local index: int = configIndex(segment);
        if ((index >= 0) && (index < container.len())) {
            local old: *JsonValue = container.items.get(index);
            old.destroy();
            container.items.set(index, value);
            return;
        }
        if (index == container.len()) {
            container.push(value);
            return;
        }
        configMakeAssociative(container);
    }
    container.set(segment, value);
}

# PHP's gettype() names, used by the typed getters' messages.
frame configTypeName(value: *JsonValue) ret string {
    if ((value == nullptr) || (value.kind == JsonKind.Null)) {
        return "NULL";
    }
    if (value.kind == JsonKind.Bool) {
        return "boolean";
    }
    if (value.kind == JsonKind.Number) {
        if (value.exact) {
            return "integer";
        }
        return "double";
    }
    if (value.kind == JsonKind.String) {
        return "string";
    }
    return "array";
}

# get_debug_type() names, used by PHP's own type errors.
frame configDebugType(value: *JsonValue) ret string {
    if ((value == nullptr) || (value.kind == JsonKind.Null)) {
        return "null";
    }
    if (value.kind == JsonKind.Bool) {
        return "bool";
    }
    if (value.kind == JsonKind.Number) {
        if (value.exact) {
            return "int";
        }
        return "float";
    }
    if (value.kind == JsonKind.String) {
        return "string";
    }
    return "array";
}

# InvalidArgumentException('Configuration value for key [k] must be a T,
# gettype given.').
frame configTypeError(out: *StringBuilder, key: string, expected: string, value: *JsonValue) {
    out.append("Configuration value for key [");
    out.append(key);
    out.append("] must be ");
    out.append(expected);
    out.append(", ");
    out.append(configTypeName(value));
    out.append(" given.");
}

# The next key `$array[] = $value` uses: one more than the largest integer
# key, or 0.
frame configNextIndex(array: *JsonValue) ret long {
    if (array.kind == JsonKind.Array) {
        return cast<long>(array.len());
    }
    local next: long = 0;
    loop (local i: int = 0; i < array.keys.len(); i = i + 1) {
        local key: long = 0;
        if (phpIsIntegerText(array.keys.get(i), &key) && (key >= next)) {
            next = key + 1;
        }
    }
    return next;
}

global CONFIG_FILE_ERROR: char[320];

# Finder::create()->files()->name('*.json')->in($configPath): the .json
# files under `directory`, named with their subdirectories joined by dots.
# Dotfiles and hidden directories are skipped, as Finder ignores them.
frame configCollectFiles(directory: string, prefix: string, names: *Array<String>, paths: *Array<String>, depth: int) {
    if (depth > 16) {
        return;
    }
    local entries: Array<String> = FS.listDir(directory);
    loop (local i: int = 0; i < entries.len(); i = i + 1) {
        local entry: string = entries.getRef(i).toString();
        if (entry[0] == '.') {
            continue;
        }
        local path: StringBuilder = StringBuilder.new(96);
        path.append(directory);
        path.appendChar('/');
        path.append(entry);
        local info: FileInfo = FS.stat(path.toString());
        local length: int = cast<int>(strlen(entry));
        if (info.isDir) {
            local nextPrefix: StringBuilder = StringBuilder.new(32);
            nextPrefix.append(prefix);
            nextPrefix.append(entry);
            nextPrefix.appendChar('.');
            configCollectFiles(path.toString(), nextPrefix.toString(), names, paths, depth + 1);
            nextPrefix.destroy();
        } else if (info.isFile && (length > 5) && (strncmp(&entry[length - 5], ".json", 5) == 0)) {
            local name: StringBuilder = StringBuilder.new(32);
            name.append(prefix);
            loop (local k: int = 0; k < (length - 5); k = k + 1) {
                name.appendChar(entry[k]);
            }
            names.push(String.new(name.toString()));
            paths.push(String.new(path.toString()));
            name.destroy();
        }
        path.destroy();
    }
    loop (local i: int = 0; i < entries.len(); i = i + 1) {
        entries.getRef(i).destroy();
    }
    entries.destroy();
}

# strnatcmp: digit runs compare by value, everything else by byte.
frame configNaturalCompare(left: string, right: string) ret int {
    local i: int = 0;
    local j: int = 0;
    loop ((left[i] != 0) && (right[j] != 0)) {
        local leftDigit: bool = (left[i] >= '0') && (left[i] <= '9');
        local rightDigit: bool = (right[j] >= '0') && (right[j] <= '9');
        if (leftDigit && rightDigit) {
            loop (left[i] == '0') {
                i = i + 1;
            }
            loop (right[j] == '0') {
                j = j + 1;
            }
            local leftEnd: int = i;
            loop ((left[leftEnd] >= '0') && (left[leftEnd] <= '9')) {
                leftEnd = leftEnd + 1;
            }
            local rightEnd: int = j;
            loop ((right[rightEnd] >= '0') && (right[rightEnd] <= '9')) {
                rightEnd = rightEnd + 1;
            }
            if ((leftEnd - i) != (rightEnd - j)) {
                return (leftEnd - i) - (rightEnd - j);
            }
            loop (i < leftEnd) {
                if (left[i] != right[j]) {
                    return cast<int>(left[i]) - cast<int>(right[j]);
                }
                i = i + 1;
                j = j + 1;
            }
        } else {
            if (left[i] != right[j]) {
                return cast<int>(cast<u8>(left[i])) - cast<int>(cast<u8>(right[j]));
            }
            i = i + 1;
            j = j + 1;
        }
    }
    return cast<int>(cast<u8>(left[i])) - cast<int>(cast<u8>(right[j]));
}

# LoadConfiguration::mergeableOptions: the options of a framework file whose
# entries an application file adds to rather than replaces.
frame configMergeable(file: string, option: string) ret bool {
    if (strcmp(file, "auth") == 0) {
        return (strcmp(option, "guards") == 0) || (strcmp(option, "providers") == 0) || (strcmp(option, "passwords") == 0);
    }
    if ((strcmp(file, "broadcasting") == 0) || (strcmp(file, "database") == 0) || (strcmp(file, "queue") == 0)) {
        return strcmp(option, "connections") == 0;
    }
    if (strcmp(file, "cache") == 0) {
        return strcmp(option, "stores") == 0;
    }
    if (strcmp(file, "filesystems") == 0) {
        return strcmp(option, "disks") == 0;
    }
    if (strcmp(file, "logging") == 0) {
        return strcmp(option, "channels") == 0;
    }
    if (strcmp(file, "mail") == 0) {
        return strcmp(option, "mailers") == 0;
    }
    return false;
}

# Laravel's configuration repository. It owns its tree; values passed to
# set(), push() and prepend() are adopted, and values returned by get() and
# all() are borrowed until the next change.
struct Config {
    items: *JsonValue,
    loadedFromCache: bool,
    # False for the view Config.current() returns, which destroy() leaves.
    owned: bool,

    frame new() ret Config {
        return Config { items: JsonValue.newObject(), loadedFromCache: false, owned: true };
    }

    # The repository the application booted with (Config.load binds it), as
    # the Config facade and config() helper reach it. The view borrows the
    # bound tree; destroying it is harmless. Throws when none is bound.
    frame current() ret Config {
        if (!configBound()) {
            throw "No configuration repository is bound";
        }
        return Config { items: configLookupRoot(), loadedFromCache: false, owned: false };
    }

    # Binds this repository as the one framework components read.
    frame bind(this: *Config) {
        configBind(this.items);
    }

    # The defaults of the framework's own configuration files, which an
    # application's definition overrides key by key (Laravel 11 merges the
    # framework's config/*.php under the application's). Values come from
    # the environment as env() reads them.
    frame defaults(config: *Config) {
        config.set("app.name", configEnvValue("APP_NAME", JsonValue.newString("Laravel")));
        config.set("app.env", configEnvValue("APP_ENV", JsonValue.newString("production")));
        config.setBool("app.debug", Env.getBool("APP_DEBUG", false));
        config.set("app.url", configEnvValue("APP_URL", JsonValue.newString("http://localhost")));
        config.set("app.cipher", configEnvValue("APP_CIPHER", JsonValue.newString("AES-256-CBC")));
        config.set("app.key", configEnvValue("APP_KEY", nullptr));
        # array_filter(explode(',', (string) env('APP_PREVIOUS_KEYS', ''))).
        local previous: *JsonValue = JsonValue.newArray();
        local keys: string = Env.get("APP_PREVIOUS_KEYS");
        if (keys != nullptr) {
            local start: int = 0;
            loop (local i: int = 0; ; i = i + 1) {
                if ((keys[i] == ',') || (keys[i] == 0)) {
                    if ((i > start) && !((i == (start + 1)) && (keys[start] == '0'))) {
                        previous.push(JsonValue.adoptString(configCopy(keys + start, cast<long>(i - start))));
                    }
                    start = i + 1;
                    if (keys[i] == 0) {
                        break;
                    }
                }
            }
        }
        config.set("app.previous_keys", previous);
        # config/auth.php.
        config.set("auth.defaults.guard", configEnvValue("AUTH_GUARD", JsonValue.newString("web")));
        config.set("auth.defaults.passwords", configEnvValue("AUTH_PASSWORD_BROKER", JsonValue.newString("users")));
        config.set("auth.guards.web.driver", JsonValue.newString("session"));
        config.set("auth.guards.web.provider", JsonValue.newString("users"));
        config.set("auth.providers.users.driver", JsonValue.newString("eloquent"));
        config.set("auth.providers.users.model", configEnvValue("AUTH_MODEL", JsonValue.newString("App\\Models\\User")));
        config.set("auth.passwords.users.provider", JsonValue.newString("users"));
        config.set("auth.passwords.users.table", configEnvValue("AUTH_PASSWORD_RESET_TOKEN_TABLE", JsonValue.newString("password_reset_tokens")));
        config.set("auth.passwords.users.expire", JsonValue.newInt(60));
        config.set("auth.passwords.users.throttle", JsonValue.newInt(60));
        config.set("auth.password_timeout", configEnvValue("AUTH_PASSWORD_TIMEOUT", JsonValue.newInt(10800)));
        config.set("cache.default", configEnvValue("CACHE_STORE", JsonValue.newString("database")));
        config.set("cache.prefix", configEnvValue("CACHE_PREFIX", nullptr));
        config.set("filesystems.default", configEnvValue("FILESYSTEM_DISK", JsonValue.newString("local")));
        # config/hashing.php.
        config.set("hashing.driver", configEnvValue("HASH_DRIVER", JsonValue.newString("bcrypt")));
        config.set("hashing.bcrypt.rounds", configEnvValue("BCRYPT_ROUNDS", JsonValue.newInt(12)));
        config.set("hashing.bcrypt.verify", configEnvValue("HASH_VERIFY", JsonValue.newBool(true)));
        config.set("hashing.bcrypt.limit", configEnvValue("BCRYPT_LIMIT", nullptr));
        config.set("hashing.argon.memory", configEnvValue("ARGON_MEMORY", JsonValue.newInt(65536)));
        config.set("hashing.argon.threads", configEnvValue("ARGON_THREADS", JsonValue.newInt(1)));
        config.set("hashing.argon.time", configEnvValue("ARGON_TIME", JsonValue.newInt(4)));
        config.set("hashing.argon.verify", configEnvValue("HASH_VERIFY", JsonValue.newBool(true)));
        config.setBool("hashing.rehash_on_login", true);
        config.set("mail.default", configEnvValue("MAIL_MAILER", JsonValue.newString("log")));
        config.set("mail.mailers.smtp.scheme", configEnvValue("MAIL_SCHEME", JsonValue.newString("smtp")));
        config.set("mail.mailers.smtp.host", configEnvValue("MAIL_HOST", JsonValue.newString("127.0.0.1")));
        config.set("mail.mailers.smtp.port", configEnvValue("MAIL_PORT", JsonValue.newInt(2525)));
        config.set("mail.mailers.smtp.username", configEnvValue("MAIL_USERNAME", nullptr));
        config.set("mail.mailers.smtp.password", configEnvValue("MAIL_PASSWORD", nullptr));
        config.set("mail.mailers.smtp.local_domain", configEnvValue("MAIL_EHLO_DOMAIN", nullptr));
        config.set("mail.mailers.log.path", configEnvValue("MAIL_LOG_PATH", JsonValue.newString("storage/logs/laravel.log")));
        config.set("mail.from.address", configEnvValue("MAIL_FROM_ADDRESS", JsonValue.newString("hello@example.com")));
        local fromName: string = Env.get("MAIL_FROM_NAME");
        if ((fromName == nullptr) || (fromName[0] == 0)) {
            fromName = Env.getOr("APP_NAME", "Example");
        }
        config.setString("mail.from.name", fromName);
        Config.loggingDefaults(config);
    }

    # config/logging.php: the stack of LOG_STACK channels by default, and
    # the single, daily, stderr, syslog, errorlog, null and emergency
    # channels. Paths are relative to the project directory.
    frame loggingDefaults(config: *Config) {
        config.set("logging.default", configEnvValue("LOG_CHANNEL", JsonValue.newString("stack")));
        config.set("logging.deprecations.channel", configEnvValue("LOG_DEPRECATIONS_CHANNEL", JsonValue.newString("null")));
        config.set("logging.deprecations.trace", configEnvValue("LOG_DEPRECATIONS_TRACE", JsonValue.newBool(false)));
        config.setString("logging.channels.stack.driver", "stack");
        # explode(',', env('LOG_STACK', 'single')).
        local stack: *JsonValue = JsonValue.newArray();
        local names: string = Env.getOr("LOG_STACK", "single");
        local start: int = 0;
        loop (local i: int = 0; ; i = i + 1) {
            if ((names[i] == ',') || (names[i] == 0)) {
                stack.push(JsonValue.adoptString(configCopy(names + start, cast<long>(i - start))));
                start = i + 1;
                if (names[i] == 0) {
                    break;
                }
            }
        }
        config.set("logging.channels.stack.channels", stack);
        config.setBool("logging.channels.stack.ignore_exceptions", false);
        config.setString("logging.channels.single.driver", "single");
        config.setString("logging.channels.single.path", "storage/logs/laravel.log");
        config.set("logging.channels.single.level", configEnvValue("LOG_LEVEL", JsonValue.newString("debug")));
        config.setBool("logging.channels.single.replace_placeholders", true);
        config.setString("logging.channels.daily.driver", "daily");
        config.setString("logging.channels.daily.path", "storage/logs/laravel.log");
        config.set("logging.channels.daily.level", configEnvValue("LOG_LEVEL", JsonValue.newString("debug")));
        config.set("logging.channels.daily.days", configEnvValue("LOG_DAILY_DAYS", JsonValue.newInt(14)));
        config.setBool("logging.channels.daily.replace_placeholders", true);
        config.setString("logging.channels.stderr.driver", "monolog");
        config.set("logging.channels.stderr.level", configEnvValue("LOG_LEVEL", JsonValue.newString("debug")));
        config.setString("logging.channels.stderr.handler", "Monolog\\Handler\\StreamHandler");
        config.set("logging.channels.stderr.formatter", configEnvValue("LOG_STDERR_FORMATTER", nullptr));
        config.setString("logging.channels.stderr.with.stream", "php://stderr");
        local processors: *JsonValue = JsonValue.newArray();
        processors.push(JsonValue.newString("Monolog\\Processor\\PsrLogMessageProcessor"));
        config.set("logging.channels.stderr.processors", processors);
        config.setString("logging.channels.syslog.driver", "syslog");
        config.set("logging.channels.syslog.level", configEnvValue("LOG_LEVEL", JsonValue.newString("debug")));
        config.set("logging.channels.syslog.facility", configEnvValue("LOG_SYSLOG_FACILITY", JsonValue.newInt(8)));
        config.setBool("logging.channels.syslog.replace_placeholders", true);
        config.setString("logging.channels.errorlog.driver", "errorlog");
        config.set("logging.channels.errorlog.level", configEnvValue("LOG_LEVEL", JsonValue.newString("debug")));
        config.setBool("logging.channels.errorlog.replace_placeholders", true);
        config.setString("logging.channels.null.driver", "monolog");
        config.setString("logging.channels.null.handler", "Monolog\\Handler\\NullHandler");
        config.setString("logging.channels.emergency.path", "storage/logs/laravel.log");
    }

    # A repository over `items`, which must be an object; ownership moves.
    frame fromItems(items: *JsonValue) ret Config {
        if ((items == nullptr) || (items.kind != JsonKind.Object)) {
            throw "Configuration items must be an object";
        }
        return Config { items: items, loadedFromCache: false, owned: true };
    }

    # The cached configuration path: APP_CONFIG_CACHE when set (relative
    # values are under `base`), else bootstrap/cache/config.json, as
    # Application::getCachedConfigPath() normalizes it.
    frame cachePath(base: string) ret String {
        local path: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &path;
        defer owner.destroy();
        local custom: string = Env.get("APP_CONFIG_CACHE");
        if (custom != nullptr) {
            if ((custom[0] == '/') || (custom[0] == '\\')) {
                return String.new(custom);
            }
            path.append(base);
            path.appendChar('/');
            path.append(custom);
            return String.new(path.toString());
        }
        path.append(base);
        path.append("/bootstrap/cache/config.json");
        return String.new(path.toString());
    }

    # Whether `base` has a configuration cache.
    frame isCached(base: string) ret bool {
        local path: String = Config.cachePath(base);
        local owner: *String = &path;
        defer owner.destroy();
        return FS.exists(path.toString());
    }

    # Laravel's LoadEnvironmentVariables and LoadConfiguration bootstrappers.
    # With a configuration cache, the repository is read from it and the
    # environment file is not loaded. Otherwise the environment file is
    # loaded and `define` builds the repository over the config/*.json files
    # do. Throws for an unreadable or malformed cache.
    frame load(base: string, define: Func<void>(*Config)) ret Config {
        local path: String = Config.cachePath(base);
        local owner: *String = &path;
        defer owner.destroy();
        if (FS.exists(path.toString())) {
            local text: String = FS.readFile(path.toString());
            local textOwner: *String = &text;
            defer textOwner.destroy();
            local error: JsonError = JsonError.none();
            local items: *JsonValue = Json.parseChecked(text.toString(), &error);
            if (items == nullptr) {
                throw "Invalid configuration cache";
            }
            if ((items.kind == JsonKind.Array) && (items.len() == 0)) {
                items.destroy();
                items = JsonValue.newObject();
            }
            if (items.kind != JsonKind.Object) {
                items.destroy();
                throw "Invalid configuration cache";
            }
            local cached: Config = Config.fromItems(items);
            cached.loadedFromCache = true;
            cached.bind();
            return cached;
        }
        Environment.load(base);
        local config: Config = Config.freshIn(base, define);
        config.bind();
        return config;
    }

    # LoadConfiguration for the application's config/*.json files: each file
    # `<name>.json` is merged over the framework defaults under `<name>`
    # (array_merge: its top-level options replace the defaults). The
    # options in configMergeable add their entries, such as one more
    # logging channel, to the framework's. Files in subdirectories load
    # under dotted names (config/services/mail.json is `services.mail`), as
    # getNestedDirectory names them; dotfiles and hidden directories are
    # skipped, and files load in natural name order. Throws
    # "config/<file>: Invalid JSON at line L, column C: <reason>" for a file
    # that is not JSON. Settings that read the environment belong in the
    # `define` callback, as Laravel's Go and Rust ports configure in code.
    frame loadFiles(this: *Config, base: string) {
        local directory: StringBuilder = StringBuilder.new(64);
        local directoryOwner: *StringBuilder = &directory;
        defer directoryOwner.destroy();
        directory.append(base);
        directory.append("/config");
        local names: Array<String> = Array<String>.new(8);
        local paths: Array<String> = Array<String>.new(8);
        local namesOwner: *Array<String> = &names;
        local pathsOwner: *Array<String> = &paths;
        defer {
            loop (local i: int = 0; i < namesOwner.len(); i = i + 1) {
                namesOwner.getRef(i).destroy();
                pathsOwner.getRef(i).destroy();
            }
            namesOwner.destroy();
            pathsOwner.destroy();
        }
        configCollectFiles(directory.toString(), "", &names, &paths, 0);
        # ksort($files, SORT_NATURAL).
        loop (local i: int = 1; i < names.len(); i = i + 1) {
            loop (local j: int = i; (j > 0) && (configNaturalCompare(names.getRef(j - 1).toString(), names.getRef(j).toString()) > 0); j = j - 1) {
                local swapName: String = names.get(j);
                names.set(j, names.get(j - 1));
                names.set(j - 1, swapName);
                local swapPath: String = paths.get(j);
                paths.set(j, paths.get(j - 1));
                paths.set(j - 1, swapPath);
            }
        }
        loop (local i: int = 0; i < names.len(); i = i + 1) {
            local name: string = names.getRef(i).toString();
            local text: String = FS.readFile(paths.getRef(i).toString());
            local textOwner: *String = &text;
            defer textOwner.destroy();
            local error: JsonError = JsonError.none();
            local items: *JsonValue = Json.parseChecked(text.toString(), &error);
            if (items == nullptr) {
                local relative: string = paths.getRef(i).toString();
                relative = cast<string>(cast<*u8>(relative) + directory.len() + 1);
                snprintf(cast<string>(&CONFIG_FILE_ERROR[0]), 320, "config/%s: Invalid JSON at line %d, column %d: %s", relative, error.line, error.column, error.message);
                throw cast<string>(&CONFIG_FILE_ERROR[0]);
            }
            local nested: bool = false;
            loop (local k: int = 0; name[k] != 0; k = k + 1) {
                if (name[k] == '.') {
                    nested = true;
                }
            }
            if (nested) {
                # $repository->set('services.mail', $config).
                this.set(name, items);
            } else {
                this.mergeFile(name, items);
                items.destroy();
            }
        }
    }

    # Merges one configuration file's items (borrowed) under `name`.
    frame mergeFile(this: *Config, name: string, items: *JsonValue) {
        local node: *JsonValue = this.items.get(name);
        if ((items.kind != JsonKind.Object) || (node == nullptr) || (node.kind != JsonKind.Object)) {
            if ((node == nullptr) || (items.len() > 0) || (items.kind == JsonKind.Object)) {
                this.items.set(name, items.clone());
            }
            return;
        }
        loop (local i: int = 0; i < items.len(); i = i + 1) {
            local option: string = items.keyAt(i);
            local value: *JsonValue = items.at(i);
            local current: *JsonValue = node.get(option);
            if (configMergeable(name, option) && (value.kind == JsonKind.Object) && (current != nullptr) && (current.kind == JsonKind.Object)) {
                loop (local k: int = 0; k < value.len(); k = k + 1) {
                    current.set(value.keyAt(k), value.at(k).clone());
                }
            } else {
                node.set(option, value.clone());
            }
        }
    }

    # The framework defaults, then the config/*.json files under `base`, then
    # `define`, without binding.
    frame freshIn(base: string, define: Func<void>(*Config)) ret Config {
        local config: Config = Config.new();
        try {
            Config.defaults(&config);
            config.loadFiles(base);
            define(&config);
        } catch (message: string) {
            config.destroy();
            throw message;
        }
        return config;
    }

    # The framework defaults overridden by `define`, without binding.
    frame fresh(define: Func<void>(*Config)) ret Config {
        local config: Config = Config.new();
        try {
            Config.defaults(&config);
            define(&config);
        } catch (message: string) {
            config.destroy();
            throw message;
        }
        return config;
    }

    frame raise(this: *Config, text: string) {
        configRaise(text);
    }

    frame raiseType(this: *Config, key: string, expected: string, value: *JsonValue) {
        local message: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &message;
        defer owner.destroy();
        configTypeError(&message, key, expected, value);
        this.raise(message.toString());
    }

    # Arr::get: a literal top-level key first, then the dotted path. Returns
    # nullptr when the key does not exist; a null value exists.
    frame get(this: *Config, key: string) ret *JsonValue {
        if (key == nullptr) {
            return this.items;
        }
        local literal: *JsonValue = this.items.get(key);
        if (literal != nullptr) {
            return literal;
        }
        local current: *JsonValue = this.items;
        local start: long = 0;
        local length: long = strlen(key);
        local dotted: bool = false;
        loop (local i: long = 0; i < length; i = i + 1) {
            if (key[i] == '.') {
                dotted = true;
                break;
            }
        }
        if (!dotted) {
            return nullptr;
        }
        loop ((current != nullptr) && (start <= length)) {
            local end: long = start;
            loop ((end < length) && (key[end] != '.')) {
                end = end + 1;
            }
            local segment: string = configCopy(key + start, end - start);
            current = configChild(current, segment);
            free(segment);
            start = end + 1;
        }
        return current;
    }

    # Arr::has.
    frame has(this: *Config, key: string) ret bool {
        if ((key == nullptr) || (key[0] == 0)) {
            return false;
        }
        return this.get(key) != nullptr;
    }

    # The whole repository, borrowed.
    frame all(this: *Config) ret *JsonValue {
        return this.items;
    }

    # Arr::set: every segment but the last becomes an array when it is
    # missing or not one. Takes ownership of `value`.
    frame set(this: *Config, key: string, value: *JsonValue) {
        if ((key == nullptr) || (value == nullptr)) {
            if (value != nullptr) {
                value.destroy();
            }
            throw "Configuration set requires a key and value";
        }
        local current: *JsonValue = this.items;
        local start: long = 0;
        local length: long = strlen(key);
        loop {
            local end: long = start;
            loop ((end < length) && (key[end] != '.')) {
                end = end + 1;
            }
            local segment: string = configCopy(key + start, end - start);
            if (end >= length) {
                configAssign(current, segment, value);
                free(segment);
                return;
            }
            local child: *JsonValue = configChild(current, segment);
            if ((child == nullptr) || ((child.kind != JsonKind.Object) && (child.kind != JsonKind.Array))) {
                child = JsonValue.newObject();
                configAssign(current, segment, child);
            }
            free(segment);
            current = child;
            start = end + 1;
        }
    }

    frame setString(this: *Config, key: string, text: string) {
        this.set(key, JsonValue.newString(text));
    }
    frame setInt(this: *Config, key: string, number: long) {
        this.set(key, JsonValue.newInt(number));
    }
    frame setFloat(this: *Config, key: string, number: double) {
        this.set(key, JsonValue.newNumber(number));
    }
    frame setBool(this: *Config, key: string, flag: bool) {
        this.set(key, JsonValue.newBool(flag));
    }
    frame setNull(this: *Config, key: string) {
        this.set(key, JsonValue.newNull());
    }

    # `key => env(variable, fallback)` as a config file writes it: the
    # variable's text with env()'s true/false/null/empty words, else
    # `fallback` (nullptr for null).
    frame setEnv(this: *Config, key: string, variable: string, fallback: string) {
        local value: *JsonValue = nullptr;
        if (fallback != nullptr) {
            value = JsonValue.newString(fallback);
        }
        this.set(key, configEnvValue(variable, value));
    }

    # `key => env(variable, fallback)` with an integer fallback; a set
    # variable still gives its text, as env() does.
    frame setEnvInt(this: *Config, key: string, variable: string, fallback: long) {
        this.set(key, configEnvValue(variable, JsonValue.newInt(fallback)));
    }

    # `key => env(variable, fallback)` with a boolean fallback.
    frame setEnvBool(this: *Config, key: string, variable: string, fallback: bool) {
        this.set(key, configEnvValue(variable, JsonValue.newBool(fallback)));
    }

    # Repository::push: `$array[] = $value` on the value at `key` (missing
    # or null start a new list). Takes ownership of `value`.
    frame push(this: *Config, key: string, value: *JsonValue) {
        local current: *JsonValue = this.get(key);
        local updated: *JsonValue = nullptr;
        if ((current == nullptr) || (current.kind == JsonKind.Null)) {
            updated = JsonValue.newArray();
        } else if ((current.kind == JsonKind.Object) || (current.kind == JsonKind.Array)) {
            updated = current.clone();
        } else {
            value.destroy();
            if (current.kind == JsonKind.String) {
                throw "[] operator not supported for strings";
            }
            throw "Cannot use a scalar value as an array";
        }
        if (updated.kind == JsonKind.Array) {
            updated.push(value);
        } else {
            local index: StringBuilder = StringBuilder.new(24);
            local owner: *StringBuilder = &index;
            defer owner.destroy();
            index.appendLong(configNextIndex(updated));
            updated.set(index.toString(), value);
        }
        this.set(key, updated);
    }

    # Repository::prepend: array_unshift on the value at `key` (missing
    # starts a new list). Integer keys are renumbered; string keys stay.
    # Takes ownership of `value`.
    frame prepend(this: *Config, key: string, value: *JsonValue) {
        local current: *JsonValue = this.get(key);
        if (current == nullptr) {
            local list: *JsonValue = JsonValue.newArray();
            list.push(value);
            this.set(key, list);
            return;
        }
        if ((current.kind != JsonKind.Object) && (current.kind != JsonKind.Array)) {
            value.destroy();
            local message: StringBuilder = StringBuilder.new(96);
            local owner: *StringBuilder = &message;
            defer owner.destroy();
            message.append("array_unshift(): Argument #1 ($array) must be of type array, ");
            message.append(configDebugType(current));
            message.append(" given");
            this.raise(message.toString());
        }
        if (current.kind == JsonKind.Array) {
            local list: *JsonValue = JsonValue.newArray();
            list.push(value);
            loop (local i: int = 0; i < current.len(); i = i + 1) {
                list.push(current.at(i).clone());
            }
            this.set(key, list);
            return;
        }
        local object: *JsonValue = JsonValue.newObject();
        local index: StringBuilder = StringBuilder.new(24);
        local owner: *StringBuilder = &index;
        defer owner.destroy();
        object.set("0", value);
        local next: long = 1;
        loop (local i: int = 0; i < current.keys.len(); i = i + 1) {
            local name: string = current.keys.get(i);
            local numeric: long = 0;
            if (phpIsIntegerText(name, &numeric)) {
                index.clear();
                index.appendLong(next);
                next = next + 1;
                object.set(index.toString(), current.at(i).clone());
            } else {
                object.set(name, current.at(i).clone());
            }
        }
        this.set(key, object);
    }

    # Repository::string(): the value must be a string. `fallback` is used
    # only when the key is missing; a null value throws.
    frame string(this: *Config, key: string, fallback: string) ret string {
        local value: *JsonValue = this.get(key);
        if ((value == nullptr) && (fallback != nullptr)) {
            return fallback;
        }
        if ((value == nullptr) || (value.kind != JsonKind.String)) {
            this.raiseType(key, "a string", value);
        }
        return value.text;
    }

    # Repository::integer(); `fallback` applies only to a missing key.
    frame integer(this: *Config, key: string, fallback: long) ret long {
        local value: *JsonValue = this.get(key);
        if (value == nullptr) {
            return fallback;
        }
        if ((value.kind != JsonKind.Number) || !value.exact) {
            this.raiseType(key, "an integer", value);
        }
        return value.integer;
    }

    # Repository::float(); integers are rejected as is_float() does.
    frame float(this: *Config, key: string, fallback: double) ret double {
        local value: *JsonValue = this.get(key);
        if (value == nullptr) {
            return fallback;
        }
        if ((value.kind != JsonKind.Number) || value.exact) {
            this.raiseType(key, "a float", value);
        }
        return value.number;
    }

    # Repository::boolean(); `fallback` applies only to a missing key.
    frame boolean(this: *Config, key: string, fallback: bool) ret bool {
        local value: *JsonValue = this.get(key);
        if (value == nullptr) {
            return fallback;
        }
        if (value.kind != JsonKind.Bool) {
            this.raiseType(key, "a boolean", value);
        }
        return value.boolean;
    }

    # Repository::array(): an object or list, borrowed. A missing key gives
    # nullptr, which callers read as an empty array.
    frame array(this: *Config, key: string) ret *JsonValue {
        local value: *JsonValue = this.get(key);
        if (value == nullptr) {
            return nullptr;
        }
        if ((value.kind != JsonKind.Object) && (value.kind != JsonKind.Array)) {
            this.raiseType(key, "an array", value);
        }
        return value;
    }

    # The cache file's contents: the repository as JSON. Whole floats keep
    # their fraction, so the typed getters read the same types back.
    frame serialize(this: *Config) ret String {
        local out: StringBuilder = StringBuilder.new(256);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        local text: String = this.items.stringify();
        out.append(text.data);
        text.destroy();
        out.appendChar('\n');
        return String.new(out.toString());
    }

    frame destroy(this: *Config) {
        if (!this.owned) {
            return;
        }
        if (this.items != nullptr) {
            configUnbind(this.items);
            this.items.destroy();
            this.items = nullptr;
        }
    }
}

# Display width of UTF-8 text: one column per code point.
frame configWidth(text: string) ret int {
    local width: int = 0;
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if ((cast<int>(cast<u8>(text[i])) & 192) != 128) {
            width = width + 1;
        }
    }
    return width;
}

# The components' twoColumnDetail line: two-space margins, then the first
# column, a dot leader to the content width (terminal width minus margins,
# at most 150) and the second column when there is one.
frame configTwoColumns(out: *StringBuilder, first: string, second: string) {
    local width: int = 80;
    local columns: string = Env.get("COLUMNS");
    if ((columns != nullptr) && (atoi(columns) > 0)) {
        width = atoi(columns);
    }
    local content: int = width - 4;
    if (content > 150) {
        content = 150;
    }
    local dots: int = content - configWidth(first) - 1;
    if (second != nullptr) {
        dots = dots - configWidth(second) - 1;
    }
    out.append("  ");
    out.append(first);
    if (dots > 0) {
        out.appendChar(' ');
        loop (local i: int = 0; i < dots; i = i + 1) {
            out.appendChar('.');
        }
    }
    if (second != nullptr) {
        out.appendChar(' ');
        out.append(second);
    }
    out.appendChar('\n');
}

# ConfigShowCommand::formatValue without colors.
frame configFormatValue(out: *StringBuilder, value: *JsonValue) {
    if ((value == nullptr) || (value.kind == JsonKind.Null)) {
        out.append("null");
    } else if (value.kind == JsonKind.Bool) {
        if (value.boolean) {
            out.append("true");
        } else {
            out.append("false");
        }
    } else if (value.kind == JsonKind.Number) {
        if (value.exact) {
            out.appendLong(value.integer);
        } else {
            phpAppendFloat(out, value.number);
        }
    } else if (value.kind == JsonKind.String) {
        out.append(value.text);
    } else {
        out.append("[]");
    }
}

# ConfigShowCommand::formatKey: "a.b.c" reads "a ⇁ b ⇁ c".
frame configFormatKey(out: *StringBuilder, key: string) {
    loop (local i: int = 0; key[i] != 0; i = i + 1) {
        if (key[i] == '.') {
            out.append(" ⇁ ");
        } else {
            out.appendChar(key[i]);
        }
    }
}

# Arr::dot over `value`, writing one detail line per leaf; non-empty arrays
# are flattened and empty ones show [].
frame configShowLeaves(out: *StringBuilder, value: *JsonValue, prefix: *StringBuilder) {
    local line: StringBuilder = StringBuilder.new(64);
    local lineOwner: *StringBuilder = &line;
    defer lineOwner.destroy();
    local shown: StringBuilder = StringBuilder.new(64);
    local shownOwner: *StringBuilder = &shown;
    defer shownOwner.destroy();
    loop (local i: int = 0; i < value.len(); i = i + 1) {
        local mark: int = cast<int>(prefix.length);
        if (value.kind == JsonKind.Object) {
            prefix.append(value.keys.get(i));
        } else {
            prefix.appendInt(i);
        }
        local child: *JsonValue = value.at(i);
        if (((child.kind == JsonKind.Object) || (child.kind == JsonKind.Array)) && (child.len() > 0)) {
            prefix.appendChar('.');
            configShowLeaves(out, child, prefix);
        } else {
            line.clear();
            configFormatKey(&line, prefix.toString());
            shown.clear();
            configFormatValue(&shown, child);
            configTwoColumns(out, line.toString(), shown.toString());
        }
        prefix.truncate(mark);
    }
}

# config:cache, config:clear and config:show. The commands borrow the
# project directory, the booted repository and the definition that builds
# a fresh one.
struct ConfigCommands {
    base: string,
    config: *Config,
    define: Func<void>(*Config),

    frame new(base: string, config: *Config, define: Func<void>(*Config)) ret ConfigCommands {
        if ((base == nullptr) || (base[0] == 0)) {
            throw "Missing project directory";
        }
        if (config == nullptr) {
            throw "Missing configuration repository";
        }
        return ConfigCommands { base: base, config: config, define: define };
    }

    frame register(this: *ConfigCommands, console: *Console) {
        console.register("config:cache", "Create a cache file for faster configuration loading", this.cache);
        console.register("config:clear", "Remove the configuration cache file", this.clear);
        console.register("config:show", "Display all of the values for a given configuration file or key", this.show);
    }

    # Deletes the cache file; a missing one is not an error.
    frame forget(this: *ConfigCommands) {
        local path: String = Config.cachePath(this.base);
        local owner: *String = &path;
        defer owner.destroy();
        FS.remove(path.toString());
    }

    # ConfigCacheCommand: clears the cache, loads the environment file and
    # builds a fresh repository, writes it, and reads it back. A cache that
    # cannot be read back is deleted. Exit codes: 0 on success, 1 when the
    # cache cannot be written, 2 for usage errors.
    frame cache(this: *ConfigCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            printf("Usage: config:cache\n");
            return 2;
        }
        this.forget();
        local fresh: Config = Config.new();
        try {
            Environment.load(this.base);
            fresh.destroy();
            fresh = Config.freshIn(this.base, this.define);
        } catch (message: string) {
            printf("\n   ERROR  %s\n\n", message);
            return 1;
        }
        local freshOwner: *Config = &fresh;
        defer freshOwner.destroy();
        local path: String = Config.cachePath(this.base);
        local pathOwner: *String = &path;
        defer pathOwner.destroy();
        local text: String = fresh.serialize();
        local textOwner: *String = &text;
        defer textOwner.destroy();
        if (!FS.writeFile(path.toString(), text.toString())) {
            printf("\n   ERROR  Unable to write the configuration cache [%s].\n\n", path.toString());
            return 1;
        }
        local error: JsonError = JsonError.none();
        local check: *JsonValue = Json.parseChecked(text.toString(), &error);
        if (check == nullptr) {
            FS.remove(path.toString());
            printf("\n   ERROR  Your configuration files are not serializable.\n\n");
            return 1;
        }
        check.destroy();
        printf("\n   INFO  Configuration cached successfully.\n\n");
        return 0;
    }

    # ConfigClearCommand.
    frame clear(this: *ConfigCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            printf("Usage: config:clear\n");
            return 2;
        }
        this.forget();
        printf("\n   INFO  Configuration cache cleared successfully.\n\n");
        return 0;
    }

    # ConfigShowCommand: the requested file or key as a title line, then
    # every leaf under it in dot notation. Exit codes: 0 on success, 1 for
    # an unknown key, 2 for usage errors.
    frame show(this: *ConfigCommands, argc: int, argv: *string) ret int {
        if (argc == 0) {
            printf("\n   ERROR  Not enough arguments (missing: \"config\").\n\n");
            return 2;
        }
        if (argc > 1) {
            printf("\n   ERROR  Too many arguments to \"config:show\" command, expected arguments \"config\".\n\n");
            return 2;
        }
        local name: string = argv[0];
        if (!this.config.has(name)) {
            printf("\n   ERROR  Configuration file or key %s does not exist.\n\n", name);
            return 1;
        }
        local data: *JsonValue = this.config.get(name);
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        out.appendChar('\n');
        if ((data.kind != JsonKind.Object) && (data.kind != JsonKind.Array)) {
            local shown: StringBuilder = StringBuilder.new(64);
            local shownOwner: *StringBuilder = &shown;
            defer shownOwner.destroy();
            configFormatValue(&shown, data);
            configTwoColumns(&out, name, shown.toString());
        } else {
            configTwoColumns(&out, name, nullptr);
            local prefix: StringBuilder = StringBuilder.new(64);
            local prefixOwner: *StringBuilder = &prefix;
            defer prefixOwner.destroy();
            configShowLeaves(&out, data, &prefix);
        }
        out.appendChar('\n');
        printf("%s", out.toString());
        return 0;
    }
}
