# Laravel's logging (Illuminate\Log\LogManager over Monolog): channels from
# config/logging.php, Monolog's LineFormatter output, the
# PsrLogMessageProcessor placeholders, channel and shared context, the
# MessageLogged event, and the emergency logger for channels that cannot
# be created.

import [Config] from "./config.bpl";
import [Environment] from "./src/environment.bpl";
import configBound, configLookupRoot from "./src/config_store.bpl";
import phpAppendFloat, phpIsIntegerText from "./src/php_value.bpl";
import phpJsonFloat from "./src/php_json.bpl";
import [JsonKind], [JsonValue] from "bpl-json";
import [Array] from "std/array.bpl";
import [DateTime] from "std/date.bpl";
import [FS] from "std/fs.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, strcmp, strlen, strncmp from "std/c.bpl";

extern time(t: *long) ret long;
extern write(fd: int, data: string, length: long) ret long;
extern openlog(ident: string, option: int, facility: int);
extern syslog(priority: int, format: string, ...);
extern closelog();

export [Log];
export [LogManager];
export [Logger];
export [LogRecord];

global LOG_LEVEL_NAMES: string[8] = ["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"];
global LOG_LEVEL_LABELS: string[8] = ["DEBUG", "INFO", "NOTICE", "WARNING", "ERROR", "CRITICAL", "ALERT", "EMERGENCY"];

global LOG_HANDLER_NULL: int = 0;
global LOG_HANDLER_FILE: int = 1;
global LOG_HANDLER_DAILY: int = 2;
global LOG_HANDLER_STDERR: int = 3;
global LOG_HANDLER_STDOUT: int = 4;
global LOG_HANDLER_ERRORLOG: int = 5;
# Monolog's SyslogHandler: `path` holds the ident and `days` the facility.
global LOG_HANDLER_SYSLOG: int = 6;
global LOG_SYSLOG_NAMES: string[20] = ["auth", "authpriv", "cron", "daemon", "kern", "lpr", "mail", "news", "syslog", "user", "uucp", "local0", "local1", "local2", "local3", "local4", "local5", "local6", "local7", ""];
global LOG_SYSLOG_VALUES: int[20] = [32, 80, 72, 24, 0, 48, 16, 56, 40, 8, 64, 128, 136, 144, 152, 160, 168, 176, 184, -1];
# Where syslog records go when LOG_SYSLOG_REPLACED: (ident, facility,
# priority, message). Otherwise they go to syslog(3).
global LOG_SYSLOG_REPLACED: bool = false;
global LOG_SYSLOG_SINK: Func<void>(string, int, int, string);

# The manager the Log facade uses: the bound one, else a default manager
# for the working directory, created on first use.
global LOG_MANAGER: *LogManager = nullptr;
global LOG_DEFAULT_MANAGER: *LogManager = nullptr;

# The text of the last error logging threw, valid until the next one.
global LOG_FAILURE: string = nullptr;
# The PHP exception class of the last logRaise, for the emergency entry.
global LOG_FAILURE_CLASS: string = "InvalidArgumentException";

# Throws Monolog's UnexpectedValueException with `text`.
frame logRaiseUnexpected(text: string) {
    logRaiseClass("UnexpectedValueException", text);
}

frame logRaise(text: string) {
    logRaiseClass("InvalidArgumentException", text);
}

frame logRaiseClass(className: string, text: string) {
    LOG_FAILURE_CLASS = className;
    local length: long = strlen(text);
    local copy: string = cast<string>(malloc(length + 1));
    if (copy == nullptr) {
        throw "Log allocation failed";
    }
    loop (local i: long = 0; i <= length; i = i + 1) {
        copy[i] = text[i];
    }
    free(LOG_FAILURE);
    LOG_FAILURE = copy;
    throw LOG_FAILURE;
}

frame logClock() ret long {
    return time(nullptr);
}

# Monolog's level for a Laravel level name ("debug" ... "emergency"), as
# an index into the tables above, or -1.
frame logLevelIndex(name: string) ret int {
    if (name == nullptr) {
        return -1;
    }
    loop (local i: int = 0; i < 8; i = i + 1) {
        if (strcmp(LOG_LEVEL_NAMES[i], name) == 0) {
            return i;
        }
    }
    return -1;
}

# Whether an object's keys run 0, 1, 2, ..., so PHP holds it as a list.
frame logSequential(value: *JsonValue) ret bool {
    if (value.kind == JsonKind.Array) {
        return true;
    }
    loop (local i: int = 0; i < value.keys.len(); i = i + 1) {
        local key: long = 0;
        if (!phpIsIntegerText(value.keys.get(i), &key) || (key != cast<long>(i))) {
            return false;
        }
    }
    return true;
}

# Monolog's Utils::jsonEncode: JSON_UNESCAPED_SLASHES,
# JSON_UNESCAPED_UNICODE and JSON_PRESERVE_ZERO_FRACTION.
frame logJsonWrite(out: *StringBuilder, value: *JsonValue) {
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
            phpJsonFloat(out, value.number);
        }
    } else if (value.kind == JsonKind.String) {
        logJsonQuote(out, value.text);
    } else if (logSequential(value)) {
        out.appendChar('[');
        loop (local i: int = 0; i < value.len(); i = i + 1) {
            if (i > 0) {
                out.appendChar(',');
            }
            logJsonWrite(out, value.at(i));
        }
        out.appendChar(']');
    } else {
        out.appendChar('{');
        loop (local i: int = 0; i < value.len(); i = i + 1) {
            if (i > 0) {
                out.appendChar(',');
            }
            logJsonQuote(out, value.keys.get(i));
            out.appendChar(':');
            logJsonWrite(out, value.at(i));
        }
        out.appendChar('}');
    }
}

frame logJsonQuote(out: *StringBuilder, text: string) {
    local digits: string = "0123456789abcdef";
    out.appendChar('"');
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        local byte: int = cast<int>(cast<u8>(ch));
        if (ch == '"') {
            out.append("\\\"");
        } else if (ch == '\\') {
            out.append("\\\\");
        } else if (ch == '\n') {
            out.append("\\n");
        } else if (ch == '\r') {
            out.append("\\r");
        } else if (ch == '\t') {
            out.append("\\t");
        } else if (byte == 8) {
            out.append("\\b");
        } else if (byte == 12) {
            out.append("\\f");
        } else if (byte < 32) {
            out.append("\\u00");
            out.appendChar(digits[byte >> 4]);
            out.appendChar(digits[byte & 15]);
        } else {
            out.appendChar(ch);
        }
    }
    out.appendChar('"');
}

# LineFormatter::replaceNewlines with inline line breaks allowed: text that
# starts with "{" or "[" has its escaped \r and \n turned back into line
# breaks; other text is unchanged.
frame logAppendInline(out: *StringBuilder, text: string) {
    if ((text[0] != '{') && (text[0] != '[')) {
        out.append(text);
        return;
    }
    local i: int = 0;
    loop (text[i] != 0) {
        if ((text[i] == '\\') && (text[i + 1] == 'n')) {
            out.appendChar('\n');
            i = i + 2;
        } else if ((text[i] == '\\') && (text[i + 1] == 'r')) {
            out.appendChar('\r');
            i = i + 2;
        } else {
            out.appendChar(text[i]);
            i = i + 1;
        }
    }
}

# The text strtr() puts in place of a {key} placeholder, as
# PsrLogMessageProcessor prepares it: scalars as PHP strings (true is "1",
# false and null are empty) and arrays as "array" plus their JSON.
frame logAppendPlaceholder(out: *StringBuilder, value: *JsonValue) {
    if ((value.kind == JsonKind.Null) || ((value.kind == JsonKind.Bool) && !value.boolean)) {
        return;
    }
    if (value.kind == JsonKind.Bool) {
        out.appendChar('1');
    } else if (value.kind == JsonKind.Number) {
        if (value.exact) {
            out.appendLong(value.integer);
        } else {
            phpAppendFloat(out, value.number);
        }
    } else if (value.kind == JsonKind.String) {
        out.append(value.text);
    } else {
        out.append("array");
        logJsonWrite(out, value);
    }
}

# PsrLogMessageProcessor: every {key} naming a context member is replaced
# once, left to right; replaced text is not scanned again.
frame logInterpolate(out: *StringBuilder, message: string, context: *JsonValue) {
    local key: StringBuilder = StringBuilder.new(16);
    local keyOwner: *StringBuilder = &key;
    defer keyOwner.destroy();
    local i: int = 0;
    loop (message[i] != 0) {
        if ((message[i] == '{') && (context != nullptr) && (context.len() > 0)) {
            local end: int = i + 1;
            loop ((message[end] != 0) && (message[end] != '}')) {
                end = end + 1;
            }
            if (message[end] == '}') {
                key.clear();
                loop (local k: int = i + 1; k < end; k = k + 1) {
                    key.appendChar(message[k]);
                }
                local value: *JsonValue = context.get(key.toString());
                if (value != nullptr) {
                    logAppendPlaceholder(out, value);
                    i = end + 1;
                    continue;
                }
            }
        }
        out.appendChar(message[i]);
        i = i + 1;
    }
}

# array_merge($into, $source) on contexts: string keys replace, integer
# keys append under the next index. `source` is borrowed.
frame logMergeContext(into: *JsonValue, source: *JsonValue) {
    if ((source == nullptr) || ((source.kind != JsonKind.Object) && (source.kind != JsonKind.Array))) {
        return;
    }
    local index: StringBuilder = StringBuilder.new(12);
    local owner: *StringBuilder = &index;
    defer owner.destroy();
    loop (local i: int = 0; i < source.len(); i = i + 1) {
        local numeric: long = 0;
        local name: string = nullptr;
        if (source.kind == JsonKind.Object) {
            name = source.keys.get(i);
        }
        if ((name == nullptr) || phpIsIntegerText(name, &numeric)) {
            local next: long = 0;
            loop (local k: int = 0; k < into.keys.len(); k = k + 1) {
                local existing: long = 0;
                if (phpIsIntegerText(into.keys.get(k), &existing) && (existing >= next)) {
                    next = existing + 1;
                }
            }
            index.clear();
            index.appendLong(next);
            into.set(index.toString(), source.at(i).clone());
        } else {
            into.set(name, source.at(i).clone());
        }
    }
}

# A Monolog handler: where records go and the lowest level it takes.
struct LogHandler {
    kind: int,
    path: String,
    level: int,
    days: int,
}

# The MessageLogged event: the level name, the message before placeholder
# replacement, and the merged context. All borrowed for the listener call.
struct LogRecord {
    level: string,
    message: string,
    context: *JsonValue,
}

# Containers of callable types cannot be generated yet (BUG-854).
struct LogListener {
    run: Func<void>(*LogRecord),
}

# SyslogHandler::write: openlog($ident, LOG_PID, $facility) and
# syslog($priority, $formatted). The log is closed again so the ident
# need not outlive the record.
frame logSyslog(ident: string, facility: int, priority: int, message: string) {
    openlog(ident, 1, facility);
    syslog(priority, "%s", message);
    closelog();
}

frame logEqualsIgnoreCase(left: string, right: string) ret bool {
    local i: int = 0;
    loop ((left[i] != 0) && (right[i] != 0)) {
        local a: char = left[i];
        local b: char = right[i];
        if ((a >= 'A') && (a <= 'Z')) {
            a = cast<char>(a + 32);
        }
        if ((b >= 'A') && (b <= 'Z')) {
            b = cast<char>(b + 32);
        }
        if (a != b) {
            return false;
        }
        i = i + 1;
    }
    return left[i] == right[i];
}

# Str::snake($name, '-'): words joined and lowercased, with a hyphen
# before each inner uppercase letter.
frame logSnakeIdent(out: *StringBuilder, name: string) {
    local lower: bool = true;
    loop (local i: int = 0; name[i] != 0; i = i + 1) {
        if (!((name[i] >= 'a') && (name[i] <= 'z'))) {
            lower = false;
        }
    }
    if (lower) {
        out.append(name);
        return;
    }
    # ucwords, then drop whitespace.
    local words: StringBuilder = StringBuilder.new(32);
    local wordsOwner: *StringBuilder = &words;
    defer wordsOwner.destroy();
    local start: bool = true;
    loop (local i: int = 0; name[i] != 0; i = i + 1) {
        local ch: char = name[i];
        if ((ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == cast<char>(11)) || (ch == cast<char>(12))) {
            start = true;
            continue;
        }
        if (start && (ch >= 'a') && (ch <= 'z')) {
            ch = cast<char>(ch - 32);
        }
        start = false;
        words.appendChar(ch);
    }
    local text: string = words.toString();
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if ((i > 0) && (ch >= 'A') && (ch <= 'Z')) {
            out.appendChar('-');
        }
        if ((ch >= 'A') && (ch <= 'Z')) {
            ch = cast<char>(ch + 32);
        }
        out.appendChar(ch);
    }
}

# A resolved channel (Illuminate\Log\Logger over a Monolog logger).
struct Logger {
    manager: *LogManager,
    name: String,
    channel: String,
    handlers: Array<LogHandler>,
    placeholders: bool,
    context: *JsonValue,

    frame make(manager: *LogManager, name: string, channel: string) ret *Logger {
        local logger: *Logger = cast<*Logger>(malloc(sizeof<Logger>()));
        if (logger == nullptr) {
            throw "Log allocation failed";
        }
        *logger = Logger { manager: manager, name: String.new(name), channel: String.new(channel), handlers: Array<LogHandler>.new(1), placeholders: false, context: JsonValue.newObject() };
        return logger;
    }

    frame addHandler(this: *Logger, kind: int, path: string, level: int, days: int) {
        local text: string = "";
        if (path != nullptr) {
            text = path;
        }
        this.handlers.push(LogHandler { kind: kind, path: String.new(text), level: level, days: days });
    }

    # Logger::withContext: merged into every later record of this channel.
    frame withContext(this: *Logger, context: *JsonValue) ret *Logger {
        logMergeContext(this.context, context);
        return this;
    }

    # Logger::withoutContext.
    frame withoutContext(this: *Logger) ret *Logger {
        this.context.destroy();
        this.context = JsonValue.newObject();
        return this;
    }

    frame debug(this: *Logger, message: string, context: *JsonValue) {
        this.write(0, message, context);
    }
    frame info(this: *Logger, message: string, context: *JsonValue) {
        this.write(1, message, context);
    }
    frame notice(this: *Logger, message: string, context: *JsonValue) {
        this.write(2, message, context);
    }
    frame warning(this: *Logger, message: string, context: *JsonValue) {
        this.write(3, message, context);
    }
    frame error(this: *Logger, message: string, context: *JsonValue) {
        this.write(4, message, context);
    }
    frame critical(this: *Logger, message: string, context: *JsonValue) {
        this.write(5, message, context);
    }
    frame alert(this: *Logger, message: string, context: *JsonValue) {
        this.write(6, message, context);
    }
    frame emergency(this: *Logger, message: string, context: *JsonValue) {
        this.write(7, message, context);
    }

    # Logger::log($level, ...): `level` is a Laravel level name.
    frame log(this: *Logger, level: string, message: string, context: *JsonValue) {
        local index: int = logLevelIndex(level);
        if (index < 0) {
            local text: StringBuilder = StringBuilder.new(64);
            local owner: *StringBuilder = &text;
            defer owner.destroy();
            text.append("Call to undefined method Monolog\\Logger::");
            if (level != nullptr) {
                text.append(level);
            }
            text.append("()");
            logRaise(text.toString());
        }
        this.write(index, message, context);
    }

    # Logger::writeLog: the channel context merged with `context`, written
    # by every handler at or below the level, then the MessageLogged event
    # (which fires whatever the level). `context` is borrowed and may be
    # nullptr for [].
    frame write(this: *Logger, level: int, message: string, context: *JsonValue) {
        local merged: *JsonValue = this.context.clone();
        local mergedOwner: **JsonValue = &merged;
        defer {
            local value: *JsonValue = *mergedOwner;
            value.destroy();
        }
        logMergeContext(merged, context);
        local text: string = "";
        if (message != nullptr) {
            text = message;
        }
        local line: StringBuilder = StringBuilder.new(128);
        local lineOwner: *StringBuilder = &line;
        defer lineOwner.destroy();
        local plain: StringBuilder = StringBuilder.new(128);
        local plainOwner: *StringBuilder = &plain;
        defer plainOwner.destroy();
        local handled: bool = false;
        loop (local i: int = 0; i < this.handlers.len(); i = i + 1) {
            local handler: *LogHandler = this.handlers.getRef(i);
            if ((handler.kind == LOG_HANDLER_NULL) || (level < handler.level)) {
                continue;
            }
            if (!handled) {
                this.format(&line, level, text, merged);
                handled = true;
            }
            this.manager.emit(handler, line.toString(), level);
        }
        this.manager.dispatch(LOG_LEVEL_NAMES[level], text, merged);
    }

    # LineFormatter "[%datetime%] %channel%.%level_name%: %message%
    # %context% %extra%\n" with Laravel's "Y-m-d H:i:s" dates, inline line
    # breaks and empty context and extra left out.
    frame format(this: *Logger, out: *StringBuilder, level: int, message: string, context: *JsonValue) {
        local now: DateTime = DateTime.fromTimestamp(this.manager.clock());
        out.appendChar('[');
        logAppendDate(out, &now);
        out.append("] ");
        out.append(this.channel.toString());
        out.appendChar('.');
        out.append(LOG_LEVEL_LABELS[level]);
        out.append(": ");
        local body: StringBuilder = StringBuilder.new(64);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        if (this.placeholders && (strchrIndex(message, '{') >= 0)) {
            logInterpolate(&body, message, context);
        } else {
            body.append(message);
        }
        logAppendInline(out, body.toString());
        out.appendChar(' ');
        if (context.len() > 0) {
            body.clear();
            logJsonWrite(&body, context);
            logAppendInline(out, body.toString());
        }
        out.append(" \n");
    }

    frame destroy(this: *Logger) {
        loop (local i: int = 0; i < this.handlers.len(); i = i + 1) {
            this.handlers.getRef(i).path.destroy();
        }
        this.handlers.destroy();
        this.name.destroy();
        this.channel.destroy();
        this.context.destroy();
    }
}

frame strchrIndex(text: string, ch: char) ret int {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if (text[i] == ch) {
            return i;
        }
    }
    return -1;
}

frame logAppendTwo(out: *StringBuilder, value: int) {
    if (value < 10) {
        out.appendChar('0');
    }
    out.appendInt(value);
}

# date('Y-m-d H:i:s') in UTC.
frame logAppendDate(out: *StringBuilder, now: *DateTime) {
    out.appendInt(now.year);
    out.appendChar('-');
    logAppendTwo(out, now.month);
    out.appendChar('-');
    logAppendTwo(out, now.day);
    out.appendChar(' ');
    logAppendTwo(out, now.hour);
    out.appendChar(':');
    logAppendTwo(out, now.minute);
    out.appendChar(':');
    logAppendTwo(out, now.second);
}

# Laravel's LogManager. Channels are read from the bound configuration
# repository (`logging.*`), or from the framework defaults when none is
# bound. Relative log paths are under `base`.
struct LogManager {
    base: String,
    # The configuration items (borrowed from the bound repository, or the
    # owned defaults).
    items: *JsonValue,
    defaults: Config,
    channels: Array<*Logger>,
    shared: *JsonValue,
    listeners: Array<LogListener>,
    emergencyLogger: *Logger,
    defaultChannel: String,
    clock: Func<long>(),

    frame new(base: string) ret LogManager {
        if ((base == nullptr) || (base[0] == 0)) {
            throw "Missing project directory";
        }
        local defaults: Config = Config.new();
        local items: *JsonValue = nullptr;
        if (configBound()) {
            items = configLookupRoot();
        } else {
            Config.defaults(&defaults);
            items = defaults.items;
        }
        local fallback: string = "stack";
        local configured: *JsonValue = logPath(items, "logging.default");
        if ((configured != nullptr) && (configured.kind == JsonKind.String)) {
            fallback = configured.text;
        }
        return LogManager { base: String.new(base), items: items, defaults: defaults, channels: Array<*Logger>.new(2), shared: JsonValue.newObject(), listeners: Array<LogListener>.new(0), emergencyLogger: nullptr, defaultChannel: String.new(fallback), clock: logClock };
    }

    # The global manager the Log facade uses until another is bound.
    frame bind(this: *LogManager) {
        LOG_MANAGER = this;
    }

    frame getDefaultDriver(this: *LogManager) ret string {
        return this.defaultChannel.toString();
    }

    frame setDefaultDriver(this: *LogManager, name: string) {
        this.defaultChannel.destroy();
        this.defaultChannel = String.new(name);
    }

    # The default channel.
    frame driver(this: *LogManager) ret *Logger {
        return this.channel(this.defaultChannel.toString());
    }

    # Log::channel($name): the channel, created once. A channel that cannot
    # be created logs "Unable to create configured logger. Using emergency
    # logger." to the emergency logger and returns it.
    frame channel(this: *LogManager, name: string) ret *Logger {
        loop (local i: int = 0; i < this.channels.len(); i = i + 1) {
            local cached: *Logger = this.channels.get(i);
            if (strcmp(cached.name.toString(), name) == 0) {
                return cached;
            }
        }
        local logger: *Logger = Logger.make(this, name, Environment.name());
        try {
            this.configure(logger, name, 0);
        } catch (message: string) {
            logger.destroy();
            free(cast<*void>(logger));
            return this.emergencyFor(message);
        }
        logger.withContext(this.shared);
        this.channels.push(logger);
        return logger;
    }

    # Log::stack(['single', 'daily']) as a comma-separated list: an
    # on-demand stack, created once per list.
    frame stack(this: *LogManager, names: string) ret *Logger {
        local key: StringBuilder = StringBuilder.new(32);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        key.append("stack:");
        key.append(names);
        loop (local i: int = 0; i < this.channels.len(); i = i + 1) {
            local cached: *Logger = this.channels.get(i);
            if (strcmp(cached.name.toString(), key.toString()) == 0) {
                return cached;
            }
        }
        local logger: *Logger = Logger.make(this, key.toString(), Environment.name());
        try {
            this.addStackMembers(logger, names, 0);
        } catch (message: string) {
            logger.destroy();
            free(cast<*void>(logger));
            return this.emergencyFor(message);
        }
        logger.withContext(this.shared);
        this.channels.push(logger);
        return logger;
    }

    frame emergencyFor(this: *LogManager, message: string) ret *Logger {
        if (this.emergencyLogger == nullptr) {
            this.emergencyLogger = Logger.make(this, "emergency", Environment.name());
            local path: string = "storage/logs/laravel.log";
            local configured: *JsonValue = logPath(this.items, "logging.channels.emergency.path");
            if ((configured != nullptr) && (configured.kind == JsonKind.String)) {
                path = configured.text;
            }
            this.emergencyLogger.addHandler(LOG_HANDLER_FILE, path, 0, 0);
        }
        local exception: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &exception;
        defer owner.destroy();
        exception.append("[object] (");
        # Only a logRaise failure knows its class.
        if (message == LOG_FAILURE) {
            exception.append(LOG_FAILURE_CLASS);
        } else {
            exception.append("InvalidArgumentException");
        }
        exception.append("(code: 0): ");
        exception.append(message);
        exception.appendChar(')');
        local context: *JsonValue = JsonValue.newObject();
        context.setString("exception", exception.toString());
        try {
            this.emergencyLogger.emergency("Unable to create configured logger. Using emergency logger.", context);
        } catch (failure: string) {
            context.destroy();
            throw failure;
        }
        context.destroy();
        return this.emergencyLogger;
    }

    # LogManager::resolve: the handlers of channel `name`.
    frame configure(this: *LogManager, logger: *Logger, name: string, depth: int) {
        if (depth > 8) {
            throw "Log stacks are nested too deeply";
        }
        local channels: *JsonValue = logPath(this.items, "logging.channels");
        local config: *JsonValue = nullptr;
        if ((channels != nullptr) && (channels.kind == JsonKind.Object)) {
            config = channels.get(name);
        }
        if ((config == nullptr) || (config.kind != JsonKind.Object)) {
            local text: StringBuilder = StringBuilder.new(48);
            local owner: *StringBuilder = &text;
            defer owner.destroy();
            text.append("Log [");
            text.append(name);
            text.append("] is not defined.");
            logRaise(text.toString());
        }
        local driver: string = logString(config, "driver", "");
        if (strcmp(driver, "stack") == 0) {
            local members: *JsonValue = config.get("channels");
            if ((members != nullptr) && ((members.kind == JsonKind.Array) || (members.kind == JsonKind.Object))) {
                loop (local i: int = 0; i < members.len(); i = i + 1) {
                    local member: *JsonValue = members.at(i);
                    if (member.kind == JsonKind.String) {
                        this.configure(logger, member.text, depth + 1);
                    }
                }
            }
            return;
        }
        local level: int = logParseLevel(config);
        if (logFlag(config, "replace_placeholders")) {
            logger.placeholders = true;
        }
        if (strcmp(driver, "single") == 0) {
            local path: String = this.resolvePath(config);
            local pathOwner: *String = &path;
            defer pathOwner.destroy();
            logger.addHandler(LOG_HANDLER_FILE, path.toString(), level, 0);
        } else if (strcmp(driver, "daily") == 0) {
            local days: int = 7;
            local configured: *JsonValue = config.get("days");
            if (configured != nullptr) {
                days = logInteger(configured);
            }
            local path: String = this.resolvePath(config);
            local pathOwner: *String = &path;
            defer pathOwner.destroy();
            logger.addHandler(LOG_HANDLER_DAILY, path.toString(), level, days);
        } else if (strcmp(driver, "errorlog") == 0) {
            logger.addHandler(LOG_HANDLER_ERRORLOG, nullptr, level, 0);
        } else if (strcmp(driver, "syslog") == 0) {
            # LogManager::createSyslogDriver: the ident is the snake-cased
            # app name and the facility defaults to LOG_USER.
            local facility: int = 8;
            local configured: *JsonValue = config.get("facility");
            local numeric: long = 0;
            if ((configured != nullptr) && (configured.kind == JsonKind.String) && !phpIsIntegerText(configured.text, &numeric)) {
                facility = -1;
                loop (local i: int = 0; (LOG_SYSLOG_NAMES[i][0] != 0) && (facility < 0); i = i + 1) {
                    if (logEqualsIgnoreCase(configured.text, LOG_SYSLOG_NAMES[i])) {
                        facility = LOG_SYSLOG_VALUES[i];
                    }
                }
            } else if ((configured != nullptr) && (configured.kind != JsonKind.Null)) {
                facility = logInteger(configured);
                local known: bool = false;
                loop (local i: int = 0; LOG_SYSLOG_VALUES[i] >= 0; i = i + 1) {
                    if (LOG_SYSLOG_VALUES[i] == facility) {
                        known = true;
                    }
                }
                if (!known) {
                    facility = -1;
                }
            }
            if (facility < 0) {
                local text: StringBuilder = StringBuilder.new(48);
                local owner: *StringBuilder = &text;
                defer owner.destroy();
                text.append("Unknown facility value \"");
                if (configured.kind == JsonKind.String) {
                    text.append(configured.text);
                } else {
                    text.appendLong(cast<long>(logInteger(configured)));
                }
                text.append("\" given");
                logRaiseUnexpected(text.toString());
            }
            local ident: StringBuilder = StringBuilder.new(32);
            local identOwner: *StringBuilder = &ident;
            defer identOwner.destroy();
            local appName: *JsonValue = logPath(this.items, "app.name");
            if ((appName != nullptr) && (appName.kind == JsonKind.String)) {
                logSnakeIdent(&ident, appName.text);
            } else {
                ident.append("laravel");
            }
            logger.addHandler(LOG_HANDLER_SYSLOG, ident.toString(), level, facility);
        } else if (strcmp(driver, "monolog") == 0) {
            local handler: string = logString(config, "handler", "");
            local processors: *JsonValue = config.get("processors");
            if ((processors != nullptr) && (processors.kind == JsonKind.Array)) {
                loop (local i: int = 0; i < processors.len(); i = i + 1) {
                    local processor: *JsonValue = processors.at(i);
                    if ((processor.kind == JsonKind.String) && logNamed(processor.text, "PsrLogMessageProcessor", "Monolog\\Processor\\")) {
                        logger.placeholders = true;
                    }
                }
            }
            if (logNamed(handler, "NullHandler", "Monolog\\Handler\\")) {
                logger.addHandler(LOG_HANDLER_NULL, nullptr, level, 0);
            } else if (logNamed(handler, "StreamHandler", "Monolog\\Handler\\")) {
                local stream: string = "";
                local with: *JsonValue = config.get("with");
                if ((with != nullptr) && (with.kind == JsonKind.Object)) {
                    stream = logString(with, "stream", "");
                }
                if (strcmp(stream, "php://stderr") == 0) {
                    logger.addHandler(LOG_HANDLER_STDERR, nullptr, level, 0);
                } else if (strcmp(stream, "php://stdout") == 0) {
                    logger.addHandler(LOG_HANDLER_STDOUT, nullptr, level, 0);
                } else {
                    local path: String = this.absolute(stream);
                    local pathOwner: *String = &path;
                    defer pathOwner.destroy();
                    logger.addHandler(LOG_HANDLER_FILE, path.toString(), level, 0);
                }
            } else {
                local text: StringBuilder = StringBuilder.new(64);
                local owner: *StringBuilder = &text;
                defer owner.destroy();
                text.append(handler);
                text.append(" must be an instance of Monolog\\Handler\\HandlerInterface");
                logRaise(text.toString());
            }
        } else {
            local text: StringBuilder = StringBuilder.new(48);
            local owner: *StringBuilder = &text;
            defer owner.destroy();
            text.append("Driver [");
            text.append(driver);
            text.append("] is not supported.");
            logRaise(text.toString());
        }
    }

    frame addStackMembers(this: *LogManager, logger: *Logger, names: string, depth: int) {
        local name: StringBuilder = StringBuilder.new(16);
        local owner: *StringBuilder = &name;
        defer owner.destroy();
        loop (local i: int = 0; ; i = i + 1) {
            if ((names[i] == ',') || (names[i] == 0)) {
                this.configure(logger, name.toString(), depth + 1);
                name.clear();
                if (names[i] == 0) {
                    return;
                }
            } else {
                name.appendChar(names[i]);
            }
        }
    }

    frame absolute(this: *LogManager, path: string) ret String {
        if (path[0] == '/') {
            return String.new(path);
        }
        local out: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        out.append(this.base.toString());
        out.appendChar('/');
        out.append(path);
        return String.new(out.toString());
    }

    frame resolvePath(this: *LogManager, config: *JsonValue) ret String {
        return this.absolute(logString(config, "path", "storage/logs/laravel.log"));
    }

    # Writes one formatted record through `handler`.
    frame emit(this: *LogManager, handler: *LogHandler, line: string, level: int) {
        if (handler.kind == LOG_HANDLER_STDERR) {
            write(2, line, strlen(line));
            return;
        }
        if (handler.kind == LOG_HANDLER_STDOUT) {
            write(1, line, strlen(line));
            return;
        }
        if (handler.kind == LOG_HANDLER_SYSLOG) {
            # Monolog's syslog priorities run from LOG_EMERG (0) for
            # emergency to LOG_DEBUG (7).
            if (LOG_SYSLOG_REPLACED) {
                LOG_SYSLOG_SINK(handler.path.toString(), handler.days, 7 - level, line);
            } else {
                logSyslog(handler.path.toString(), handler.days, 7 - level, line);
            }
            return;
        }
        if (handler.kind == LOG_HANDLER_ERRORLOG) {
            # error_log() on the CLI writes the message and a line break.
            write(2, line, strlen(line));
            write(2, "\n", 1);
            return;
        }
        local path: StringBuilder = StringBuilder.new(64);
        local pathOwner: *StringBuilder = &path;
        defer pathOwner.destroy();
        path.append(handler.path.toString());
        local created: bool = false;
        if (handler.kind == LOG_HANDLER_DAILY) {
            path.clear();
            logDailyName(&path, handler.path.toString(), this.clock());
        }
        if (!FS.exists(path.toString())) {
            created = true;
            local directory: StringBuilder = StringBuilder.new(64);
            local directoryOwner: *StringBuilder = &directory;
            defer directoryOwner.destroy();
            local text: string = path.toString();
            local slash: int = -1;
            loop (local i: int = 0; text[i] != 0; i = i + 1) {
                if (text[i] == '/') {
                    slash = i;
                }
            }
            if (slash > 0) {
                loop (local i: int = 0; i < slash; i = i + 1) {
                    directory.appendChar(text[i]);
                }
                FS.mkdirp(directory.toString());
            }
        }
        if (!FS.appendFile(path.toString(), line)) {
            local message: StringBuilder = StringBuilder.new(96);
            local owner: *StringBuilder = &message;
            defer owner.destroy();
            message.append("The stream or file \"");
            message.append(path.toString());
            message.append("\" could not be opened in append mode");
            logRaise(message.toString());
        }
        if (created && (handler.kind == LOG_HANDLER_DAILY) && (handler.days > 0)) {
            logPrune(handler.path.toString(), handler.days);
        }
    }

    frame dispatch(this: *LogManager, level: string, message: string, context: *JsonValue) {
        if (this.listeners.len() == 0) {
            return;
        }
        local record: LogRecord = LogRecord { level: level, message: message, context: context };
        loop (local i: int = 0; i < this.listeners.len(); i = i + 1) {
            local listener: Func<void>(*LogRecord) = this.listeners.get(i).run;
            listener(&record);
        }
    }

    # Log::listen: called with every MessageLogged event.
    # Sends syslog records to `sink` (ident, facility, priority, message)
    # instead of syslog(3), for tests.
    frame useSyslog(this: *LogManager, sink: Func<void>(string, int, int, string)) {
        LOG_SYSLOG_SINK = sink;
        LOG_SYSLOG_REPLACED = true;
    }

    frame listen(this: *LogManager, listener: Func<void>(*LogRecord)) {
        this.listeners.push(LogListener { run: listener });
    }

    # Log::withContext and Log::withoutContext on the default channel.
    frame withContext(this: *LogManager, context: *JsonValue) ret *Logger {
        return this.driver().withContext(context);
    }
    frame withoutContext(this: *LogManager) ret *Logger {
        return this.driver().withoutContext();
    }

    # Log::shareContext: merged into every channel, existing and future.
    frame shareContext(this: *LogManager, context: *JsonValue) {
        loop (local i: int = 0; i < this.channels.len(); i = i + 1) {
            this.channels.get(i).withContext(context);
        }
        logMergeContext(this.shared, context);
    }

    # Log::sharedContext (borrowed).
    frame sharedContext(this: *LogManager) ret *JsonValue {
        return this.shared;
    }

    # Log::flushSharedContext; channels keep what they were given.
    frame flushSharedContext(this: *LogManager) {
        this.shared.destroy();
        this.shared = JsonValue.newObject();
    }

    frame debug(this: *LogManager, message: string, context: *JsonValue) {
        this.driver().write(0, message, context);
    }
    frame info(this: *LogManager, message: string, context: *JsonValue) {
        this.driver().write(1, message, context);
    }
    frame notice(this: *LogManager, message: string, context: *JsonValue) {
        this.driver().write(2, message, context);
    }
    frame warning(this: *LogManager, message: string, context: *JsonValue) {
        this.driver().write(3, message, context);
    }
    frame error(this: *LogManager, message: string, context: *JsonValue) {
        this.driver().write(4, message, context);
    }
    frame critical(this: *LogManager, message: string, context: *JsonValue) {
        this.driver().write(5, message, context);
    }
    frame alert(this: *LogManager, message: string, context: *JsonValue) {
        this.driver().write(6, message, context);
    }
    frame emergency(this: *LogManager, message: string, context: *JsonValue) {
        this.driver().write(7, message, context);
    }
    frame log(this: *LogManager, level: string, message: string, context: *JsonValue) {
        this.driver().log(level, message, context);
    }

    frame destroy(this: *LogManager) {
        if (LOG_MANAGER == this) {
            LOG_MANAGER = nullptr;
        }
        loop (local i: int = 0; i < this.channels.len(); i = i + 1) {
            local logger: *Logger = this.channels.get(i);
            logger.destroy();
            free(cast<*void>(logger));
        }
        this.channels.destroy();
        if (this.emergencyLogger != nullptr) {
            this.emergencyLogger.destroy();
            free(cast<*void>(this.emergencyLogger));
            this.emergencyLogger = nullptr;
        }
        this.listeners.destroy();
        this.shared.destroy();
        this.defaults.destroy();
        this.base.destroy();
        this.defaultChannel.destroy();
    }
}

# Laravel's Log facade.
struct Log {
    frame manager() ret *LogManager {
        if (LOG_MANAGER != nullptr) {
            return LOG_MANAGER;
        }
        if (LOG_DEFAULT_MANAGER == nullptr) {
            local made: *LogManager = cast<*LogManager>(malloc(sizeof<LogManager>()));
            if (made == nullptr) {
                throw "Log allocation failed";
            }
            *made = LogManager.new(".");
            LOG_DEFAULT_MANAGER = made;
        }
        return LOG_DEFAULT_MANAGER;
    }

    frame channel(name: string) ret *Logger {
        return Log.manager().channel(name);
    }
    frame stack(names: string) ret *Logger {
        return Log.manager().stack(names);
    }
    frame debug(message: string, context: *JsonValue) {
        Log.manager().debug(message, context);
    }
    frame info(message: string, context: *JsonValue) {
        Log.manager().info(message, context);
    }
    frame notice(message: string, context: *JsonValue) {
        Log.manager().notice(message, context);
    }
    frame warning(message: string, context: *JsonValue) {
        Log.manager().warning(message, context);
    }
    frame error(message: string, context: *JsonValue) {
        Log.manager().error(message, context);
    }
    frame critical(message: string, context: *JsonValue) {
        Log.manager().critical(message, context);
    }
    frame alert(message: string, context: *JsonValue) {
        Log.manager().alert(message, context);
    }
    frame emergency(message: string, context: *JsonValue) {
        Log.manager().emergency(message, context);
    }
    frame log(level: string, message: string, context: *JsonValue) {
        Log.manager().log(level, message, context);
    }
}

# A dotted path through objects in the configuration items.
frame logPath(items: *JsonValue, dotted: string) ret *JsonValue {
    if (items == nullptr) {
        return nullptr;
    }
    return items.path(dotted);
}

frame logString(config: *JsonValue, key: string, fallback: string) ret string {
    local value: *JsonValue = config.get(key);
    if ((value == nullptr) || (value.kind != JsonKind.String)) {
        return fallback;
    }
    return value.text;
}

# A configuration flag read as PHP truthiness.
frame logFlag(config: *JsonValue, key: string) ret bool {
    local value: *JsonValue = config.get(key);
    if (value == nullptr) {
        return false;
    }
    if (value.kind == JsonKind.Bool) {
        return value.boolean;
    }
    if (value.kind == JsonKind.Number) {
        return value.number != 0.0;
    }
    if (value.kind == JsonKind.String) {
        return (value.text[0] != 0) && !((value.text[0] == '0') && (value.text[1] == 0));
    }
    return false;
}

# (int) $value for numbers and numeric strings.
frame logInteger(value: *JsonValue) ret int {
    if (value.kind == JsonKind.Number) {
        if (value.exact) {
            return cast<int>(value.integer);
        }
        return cast<int>(value.number);
    }
    if (value.kind == JsonKind.String) {
        local result: int = 0;
        loop (local i: int = 0; (value.text[i] >= '0') && (value.text[i] <= '9'); i = i + 1) {
            result = (result * 10) + cast<int>(value.text[i] - '0');
        }
        return result;
    }
    return 0;
}

# LogManager::level: the channel's "level" (default "debug"); another name
# throws "Invalid log level.".
frame logParseLevel(config: *JsonValue) ret int {
    local name: string = logString(config, "level", "debug");
    local configured: *JsonValue = config.get("level");
    if ((configured != nullptr) && (configured.kind != JsonKind.String)) {
        throw "Invalid log level.";
    }
    local index: int = logLevelIndex(name);
    if (index < 0) {
        throw "Invalid log level.";
    }
    return index;
}

# A Monolog class named either way: "StreamHandler" or its full name.
frame logNamed(name: string, short: string, namespace: string) ret bool {
    if (strcmp(name, short) == 0) {
        return true;
    }
    local length: long = strlen(namespace);
    return (strncmp(name, namespace, length) == 0) && (strcmp(name + length, short) == 0);
}

# Splits `path` into the part before the extension of its last segment
# and the extension (without the dot), as pathinfo() does.
frame logExtensionAt(path: string) ret int {
    local slash: int = -1;
    local dot: int = -1;
    loop (local i: int = 0; path[i] != 0; i = i + 1) {
        if (path[i] == '/') {
            slash = i;
            dot = -1;
        } else if (path[i] == '.') {
            dot = i;
        }
    }
    if ((dot < 0) || (dot == (slash + 1))) {
        return -1;
    }
    return dot;
}

# RotatingFileHandler's "{filename}-{date}" name: laravel.log on
# 2026-12-10 is laravel-2026-12-10.log.
frame logDailyName(out: *StringBuilder, path: string, now: long) {
    local dot: int = logExtensionAt(path);
    local stem: int = cast<int>(strlen(path));
    if (dot >= 0) {
        stem = dot;
    }
    loop (local i: int = 0; i < stem; i = i + 1) {
        out.appendChar(path[i]);
    }
    local date: DateTime = DateTime.fromTimestamp(now);
    out.appendChar('-');
    out.appendInt(date.year);
    out.appendChar('-');
    logAppendTwo(out, date.month);
    out.appendChar('-');
    logAppendTwo(out, date.day);
    if (dot >= 0) {
        out.append(path + dot);
    }
}

# Whether `name` is "<stem>-DDDD-DD-DD<extension>".
frame logDailyMatch(name: string, stem: string, extension: string) ret bool {
    local stemLength: long = strlen(stem);
    if (strncmp(name, stem, stemLength) != 0) {
        return false;
    }
    local rest: string = name + stemLength;
    local pattern: string = "-0000-00-00";
    loop (local i: int = 0; i < 11; i = i + 1) {
        if (pattern[i] == '0') {
            if ((rest[i] < '0') || (rest[i] > '9')) {
                return false;
            }
        } else if (rest[i] != pattern[i]) {
            return false;
        }
    }
    return strcmp(rest + 11, extension) == 0;
}

# RotatingFileHandler::rotate: keeps the newest `days` dated files.
frame logPrune(path: string, days: int) {
    local slash: int = -1;
    loop (local i: int = 0; path[i] != 0; i = i + 1) {
        if (path[i] == '/') {
            slash = i;
        }
    }
    local directory: StringBuilder = StringBuilder.new(64);
    local directoryOwner: *StringBuilder = &directory;
    defer directoryOwner.destroy();
    if (slash < 0) {
        directory.appendChar('.');
    } else {
        loop (local i: int = 0; i < slash; i = i + 1) {
            directory.appendChar(path[i]);
        }
    }
    local file: string = path + slash + 1;
    local dot: int = logExtensionAt(file);
    local stem: StringBuilder = StringBuilder.new(32);
    local stemOwner: *StringBuilder = &stem;
    defer stemOwner.destroy();
    local extension: string = "";
    if (dot >= 0) {
        loop (local i: int = 0; i < dot; i = i + 1) {
            stem.appendChar(file[i]);
        }
        extension = file + dot;
    } else {
        stem.append(file);
    }
    local entries: Array<String> = FS.listDir(directory.toString());
    local entriesOwner: *Array<String> = &entries;
    defer {
        loop (local i: int = 0; i < entriesOwner.len(); i = i + 1) {
            entriesOwner.getRef(i).destroy();
        }
        entriesOwner.destroy();
    }
    local matches: Array<string> = Array<string>.new(entries.len());
    local matchesOwner: *Array<string> = &matches;
    defer matchesOwner.destroy();
    loop (local i: int = 0; i < entries.len(); i = i + 1) {
        local name: string = entries.getRef(i).toString();
        if (logDailyMatch(name, stem.toString(), extension)) {
            matches.push(name);
        }
    }
    if (matches.len() <= days) {
        return;
    }
    # Newest first: dated names sort by date.
    loop (local i: int = 1; i < matches.len(); i = i + 1) {
        local current: string = matches.get(i);
        local j: int = i - 1;
        loop ((j >= 0) && (strcmp(matches.get(j), current) < 0)) {
            matches.set(j + 1, matches.get(j));
            j = j - 1;
        }
        matches.set(j + 1, current);
    }
    local target: StringBuilder = StringBuilder.new(64);
    local targetOwner: *StringBuilder = &target;
    defer targetOwner.destroy();
    loop (local i: int = days; i < matches.len(); i = i + 1) {
        target.clear();
        target.append(directory.toString());
        target.appendChar('/');
        target.append(matches.get(i));
        FS.remove(target.toString());
    }
}
