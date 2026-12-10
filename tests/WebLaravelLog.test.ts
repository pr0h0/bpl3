import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's logging: channels from config/logging.php (stack, single, daily
// with rotation, monolog stream and null handlers, errorlog), Monolog's line
// format with Laravel's date format and inline line breaks, placeholder
// replacement, channel and shared context merged as array_merge does,
// MessageLogged listeners, the syslog driver (ident from the app name,
// facility names and LOG_USER, priorities, unknown facilities), the Log facade, and the emergency logger for
// undefined channels, unsupported drivers, invalid levels and bad handlers.
// The second run has no bound configuration and uses the env defaults.
const source = String.raw`import [Config] from "bpl-laravel/config";
import [Log], [LogManager], [Logger], [LogRecord] from "bpl-laravel/log";
import [Json], [JsonValue] from "bpl-json";
import printf from "std/c.bpl";

global NOW: long = 1796870400;

frame fixedClock() ret long {
    return NOW;
}

frame heard(record: *LogRecord) {
    local count: int = 0;
    if (record.context != nullptr) {
        count = record.context.len();
    }
    printf("event %s: %s (%d context)\n", record.level, record.message, count);
}

frame syslogSink(ident: string, facility: int, priority: int, message: string) {
    printf("syslog %s %d %d %s", ident, facility, priority, message);
}

frame define(config: *Config) {
    config.setString("app.env", "testing");
    config.setString("app.name", "BPL Notes");
    config.setString("logging.channels.sys.driver", "syslog");
    config.setString("logging.channels.sys.facility", "Local0");
    config.setString("logging.channels.badfacility.driver", "syslog");
    config.setString("logging.channels.badfacility.facility", "nope");
    config.setString("logging.channels.audit.driver", "single");
    config.setString("logging.channels.audit.path", "storage/logs/audit.log");
    config.setString("logging.channels.audit.level", "warning");
    config.setString("logging.channels.weird.driver", "weird");
    config.setString("logging.channels.loud.driver", "single");
    config.setString("logging.channels.loud.level", "DEBUG");
    config.setString("logging.channels.rotating.driver", "daily");
    config.setString("logging.channels.rotating.path", "storage/logs/app.log");
    config.setInt("logging.channels.rotating.days", 2);
    config.setString("logging.channels.plain.driver", "single");
    config.setString("logging.channels.plain.path", "storage/logs/plain.log");
    config.setString("logging.channels.out.driver", "monolog");
    config.setString("logging.channels.out.handler", "StreamHandler");
    config.setString("logging.channels.out.with.stream", "php://stdout");
    config.setString("logging.channels.badhandler.driver", "monolog");
    config.setString("logging.channels.badhandler.handler", "FancyHandler");
}

frame unbound() ret int {
    local logs: LogManager = LogManager.new(".");
    local owner: *LogManager = &logs;
    defer owner.destroy();
    logs.clock = fixedClock;
    printf("default=%s\n", logs.getDefaultDriver());
    logs.debug("hidden debug", nullptr);
    logs.info("shown info", nullptr);
    return 0;
}

frame main(argc: int, _argv: *string) ret int {
    if (argc > 1) {
        return unbound();
    }
    local config: Config = Config.load(".", define);
    local configOwner: *Config = &config;
    defer configOwner.destroy();
    local logs: LogManager = LogManager.new(".");
    local owner: *LogManager = &logs;
    defer owner.destroy();
    logs.clock = fixedClock;
    logs.bind();
    logs.listen(heard);
    printf("default=%s\n", logs.getDefaultDriver());
    local context: *JsonValue = Json.parse("{\"id\":7,\"name\":\"Ada\",\"tags\":[\"a\",\"b\"],\"url\":\"http://x/y\",\"ratio\":2.0,\"ok\":true,\"none\":null,\"text\":\"line1\\nline2 ünï\"}");
    logs.info("User {id} ({name}) tags {tags} ok={ok} none={none} ratio={ratio} {missing}", context);
    logs.debug("plain message", nullptr);
    logs.warning("{{id}} braces {id", context);
    logs.log("notice", "via log()", nullptr);
    try {
        logs.log("loud", "bad level", nullptr);
    } catch (message: string) {
        printf("log() threw %s\n", message);
    }
    local shared: *JsonValue = Json.parse("{\"request\":\"abc\"}");
    logs.shareContext(shared);
    local extra: *JsonValue = Json.parse("{\"user\":1}");
    logs.withContext(extra);
    logs.error("with contexts", nullptr);
    local list: *JsonValue = Json.parse("[1,2]");
    logs.error("list context", list);
    logs.withoutContext();
    logs.error("after withoutContext", nullptr);
    local audit: *Logger = logs.channel("audit");
    audit.info("filtered out", nullptr);
    audit.warning("kept {user}", extra);
    audit.emergency("multi\nline", nullptr);
    logs.channel("plain").info("plain {id}", context);
    logs.channel("null").emergency("discarded", nullptr);
    logs.channel("out").alert("to stdout", nullptr);
    logs.channel("stderr").critical("to stderr", nullptr);
    logs.channel("errorlog").notice("to error_log", nullptr);
    logs.useSyslog(syslogSink);
    logs.channel("syslog").warning("to syslog", nullptr);
    logs.channel("sys").debug("to local0", nullptr);
    logs.channel("badfacility").info("after badfacility", nullptr);
    logs.channel("missing").info("after missing", nullptr);
    logs.channel("weird").info("after weird", nullptr);
    logs.channel("loud").info("after loud", nullptr);
    logs.channel("badhandler").info("after badhandler", nullptr);
    logs.stack("plain,audit").error("stacked", nullptr);
    local rotating: *Logger = logs.channel("rotating");
    rotating.info("day one", nullptr);
    NOW = NOW + 86400;
    rotating.info("day two", nullptr);
    NOW = NOW + 86400;
    rotating.info("day three", nullptr);
    Log.info("facade {id}", context);
    Log.channel("audit").error("facade audit", nullptr);
    context.destroy();
    shared.destroy();
    extra.destroy();
    list.destroy();
    return 0;
}
`;

const boundStdout =
  '[2026-12-10 02:40:00] testing.ALERT: to stdout {"request":"abc"} \ndefault=stack\nevent info: User {id} ({name}) tags {tags} ok={ok} none={none} ratio={ratio} {missing} (8 context)\nevent debug: plain message (0 context)\nevent warning: {{id}} braces {id (8 context)\nevent notice: via log() (0 context)\nlog() threw Call to undefined method Monolog\\Logger::loud()\nevent error: with contexts (2 context)\nevent error: list context (4 context)\nevent error: after withoutContext (0 context)\nevent info: filtered out (1 context)\nevent warning: kept {user} (2 context)\nevent emergency: multi\nline (1 context)\nevent info: plain {id} (9 context)\nevent emergency: discarded (1 context)\nevent alert: to stdout (1 context)\nevent critical: to stderr (1 context)\nevent notice: to error_log (1 context)\nsyslog b-p-l-notes 8 4 [2026-12-10 02:40:00] testing.WARNING: to syslog {"request":"abc"} \nevent warning: to syslog (1 context)\nsyslog b-p-l-notes 128 7 [2026-12-10 02:40:00] testing.DEBUG: to local0 {"request":"abc"} \nevent debug: to local0 (1 context)\nevent emergency: Unable to create configured logger. Using emergency logger. (1 context)\nevent info: after badfacility (0 context)\nevent emergency: Unable to create configured logger. Using emergency logger. (1 context)\nevent info: after missing (0 context)\nevent emergency: Unable to create configured logger. Using emergency logger. (1 context)\nevent info: after weird (0 context)\nevent emergency: Unable to create configured logger. Using emergency logger. (1 context)\nevent info: after loud (0 context)\nevent emergency: Unable to create configured logger. Using emergency logger. (1 context)\nevent info: after badhandler (0 context)\nevent error: stacked (1 context)\nevent info: day one (1 context)\nevent info: day two (1 context)\nevent info: day three (1 context)\nevent info: facade {id} (8 context)\nevent error: facade audit (1 context)\n';
const boundStderr =
  '[2026-12-10 02:40:00] testing.CRITICAL: to stderr {"request":"abc"} \n[2026-12-10 02:40:00] testing.NOTICE: to error_log {"request":"abc"} \n\n';
const boundFiles: Record<string, string> = {
  "storage/logs/app-2026-12-11.log":
    '[2026-12-11 02:40:00] testing.INFO: day two {"request":"abc"} \n',
  "storage/logs/app-2026-12-12.log":
    '[2026-12-12 02:40:00] testing.INFO: day three {"request":"abc"} \n',
  "storage/logs/app-notadate.log": "",
  "storage/logs/audit.log":
    '[2026-12-10 02:40:00] testing.WARNING: kept {user} {"request":"abc","user":1} \n[2026-12-10 02:40:00] testing.EMERGENCY: multi\nline {"request":"abc"} \n[2026-12-10 02:40:00] testing.ERROR: stacked {"request":"abc"} \n[2026-12-12 02:40:00] testing.ERROR: facade audit {"request":"abc"} \n',
  "storage/logs/laravel.log":
    '[2026-12-10 02:40:00] testing.INFO: User 7 (Ada) tags array["a","b"] ok=1 none= ratio=2 {missing} {"id":7,"name":"Ada","tags":["a","b"],"url":"http://x/y","ratio":2.0,"ok":true,"none":null,"text":"line1\nline2 \u00fcn\u00ef"} \n[2026-12-10 02:40:00] testing.DEBUG: plain message  \n[2026-12-10 02:40:00] testing.WARNING: {7} braces {id {"id":7,"name":"Ada","tags":["a","b"],"url":"http://x/y","ratio":2.0,"ok":true,"none":null,"text":"line1\nline2 \u00fcn\u00ef"} \n[2026-12-10 02:40:00] testing.NOTICE: via log()  \n[2026-12-10 02:40:00] testing.ERROR: with contexts {"request":"abc","user":1} \n[2026-12-10 02:40:00] testing.ERROR: list context {"request":"abc","user":1,"0":1,"1":2} \n[2026-12-10 02:40:00] testing.ERROR: after withoutContext  \n[2026-12-10 02:40:00] testing.EMERGENCY: Unable to create configured logger. Using emergency logger. {"exception":"[object] (UnexpectedValueException(code: 0): Unknown facility value \\"nope\\" given)"} \n[2026-12-10 02:40:00] testing.INFO: after badfacility  \n[2026-12-10 02:40:00] testing.EMERGENCY: Unable to create configured logger. Using emergency logger. {"exception":"[object] (InvalidArgumentException(code: 0): Log [missing] is not defined.)"} \n[2026-12-10 02:40:00] testing.INFO: after missing  \n[2026-12-10 02:40:00] testing.EMERGENCY: Unable to create configured logger. Using emergency logger. {"exception":"[object] (InvalidArgumentException(code: 0): Driver [weird] is not supported.)"} \n[2026-12-10 02:40:00] testing.INFO: after weird  \n[2026-12-10 02:40:00] testing.EMERGENCY: Unable to create configured logger. Using emergency logger. {"exception":"[object] (InvalidArgumentException(code: 0): Invalid log level.)"} \n[2026-12-10 02:40:00] testing.INFO: after loud  \n[2026-12-10 02:40:00] testing.EMERGENCY: Unable to create configured logger. Using emergency logger. {"exception":"[object] (InvalidArgumentException(code: 0): FancyHandler must be an instance of Monolog\\\\Handler\\\\HandlerInterface)"} \n[2026-12-10 02:40:00] testing.INFO: after badhandler  \n[2026-12-12 02:40:00] testing.INFO: facade 7 {"id":7,"name":"Ada","tags":["a","b"],"url":"http://x/y","ratio":2.0,"ok":true,"none":null,"text":"line1\nline2 \u00fcn\u00ef"} \n',
  "storage/logs/plain.log":
    '[2026-12-10 02:40:00] testing.INFO: plain {id} {"request":"abc","id":7,"name":"Ada","tags":["a","b"],"url":"http://x/y","ratio":2.0,"ok":true,"none":null,"text":"line1\nline2 \u00fcn\u00ef"} \n[2026-12-10 02:40:00] testing.ERROR: stacked {"request":"abc"} \n',
};
const unboundStdout = "default=stack\n";
const unboundFiles: Record<string, string> = {
  "storage/logs/laravel-2026-12-10.log":
    "[2026-12-10 02:40:00] staging.INFO: shown info  \n",
  "storage/logs/laravel.log":
    "[2026-12-10 02:40:00] staging.INFO: shown info  \n",
};

const listFiles = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      const path = join(current, entry);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(dir, path)] = readFileSync(path, "utf8");
    }
  };
  walk(dir);
  return Object.fromEntries(Object.entries(out).sort());
};

test.skipIf(skip)(
  "log channels, formatting, context and rotation follow Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-log-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const base = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ASAN_OPTIONS: "detect_leaks=1",
      };
      const bound = join(dir, "bound");
      mkdirSync(join(bound, "storage", "logs"), { recursive: true });
      for (const name of [
        "app-2026-01-01.log",
        "app-2026-01-02.log",
        "app-notadate.log",
      ])
        writeFileSync(join(bound, "storage", "logs", name), "");
      const first = spawnSync(exe, [], {
        cwd: bound,
        encoding: "utf8",
        timeout: 60_000,
        env: base,
      });
      expect(first.stderr).toBe(boundStderr);
      expect(first.stdout).toBe(boundStdout);
      expect(first.status).toBe(0);
      expect(listFiles(bound)).toEqual(boundFiles);

      const unbound = join(dir, "unbound");
      mkdirSync(unbound);
      const second = spawnSync(exe, ["unbound"], {
        cwd: unbound,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...base,
          LOG_LEVEL: "info",
          LOG_STACK: "single,daily",
          APP_ENV: "staging",
        },
      });
      expect(second.stderr).toBe("");
      expect(second.stdout).toBe(unboundStdout);
      expect(second.status).toBe(0);
      expect(listFiles(unbound)).toEqual(unboundFiles);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
