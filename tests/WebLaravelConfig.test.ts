import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// The configuration repository (Illuminate\Config\Repository): dot-notation
// get/has/set with Arr semantics, typed getters and their messages, push and
// prepend, framework defaults read with env() rules, and the config:cache,
// config:clear and config:show commands. A cached configuration boots
// without loading .env, and framework components (Environment, the
// encrypter) read the bound repository.
const source = String.raw`import [Config], [ConfigCommands] from "bpl-laravel/config";
import [Console], [Environment] from "bpl-laravel";
import [Encrypter] from "bpl-laravel/encryption";
import [JsonValue] from "bpl-json";
import [Env] from "std/env.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame define(config: *Config) {
    config.setString("app.name", Env.getOr("APP_NAME", "Laravel"));
    config.setEnvBool("app.debug", "APP_DEBUG", false);
    config.setInt("app.port", 8080);
    config.setFloat("app.ratio", 2.0);
    config.setFloat("app.third", 0.1 + 0.2);
    config.setNull("app.cipher_key");
    local providers: *JsonValue = JsonValue.newArray();
    providers.push(JsonValue.newString("AppServiceProvider"));
    providers.push(JsonValue.newString("RouteServiceProvider"));
    config.set("app.providers", providers);
    config.set("app.aliases", JsonValue.newObject());
    config.setString("database.connections.sqlite.database", "database.sqlite");
    config.setString("database.connections.sqlite.driver", "sqlite");
    config.setString("database.default", "sqlite");
}

frame typed(config: *Config, key: string) {
    try {
        printf("string(%s) = %s\n", key, config.string(key, nullptr));
    } catch (message: string) {
        printf("string(%s) threw %s\n", key, message);
    }
    try {
        printf("integer(%s) = %ld\n", key, config.integer(key, -1));
    } catch (message: string) {
        printf("integer(%s) threw %s\n", key, message);
    }
    try {
        printf("float(%s) = %g\n", key, config.float(key, -1.5));
    } catch (message: string) {
        printf("float(%s) threw %s\n", key, message);
    }
    try {
        printf("boolean(%s) = %d\n", key, cast<int>(config.boolean(key, true)));
    } catch (message: string) {
        printf("boolean(%s) threw %s\n", key, message);
    }
}

frame dump(config: *Config) {
    local text: String = config.serialize();
    printf("%s", text.toString());
    text.destroy();
}

frame main(argc: int, argv: *string) ret int {
    local config: Config = Config.new();
    try {
        config.destroy();
        config = Config.load(".", define);
    } catch (message: string) {
        printf("boot failed: %s\n", message);
        return 1;
    }
    local owner: *Config = &config;
    defer owner.destroy();
    if (argc > 1) {
        local console: Console = Console.new("artisan");
        local consoleOwner: *Console = &console;
        defer consoleOwner.destroy();
        local commands: ConfigCommands = ConfigCommands.new(".", &config, define);
        commands.register(&console);
        printf("cached=%d\n", cast<int>(config.loadedFromCache));
        return console.run(argc, argv);
    }
    local current: Config = Config.current();
    printf("environment=%s debug=%d current=%s\n", Environment.name(), cast<int>(Environment.debug()), current.string("app.name", nullptr));
    current.destroy();
    local encrypter: Encrypter = Encrypter.fromEnvironment();
    local sealed: String = encrypter.encryptString("secret");
    local plain: String = encrypter.decryptString(sealed.toString());
    printf("decrypted=%s\n", plain.toString());
    plain.destroy();
    sealed.destroy();
    encrypter.destroy();
    local seen: string = Env.get("APP_NAME");
    if (seen == nullptr) {
        seen = "(unset)";
    }
    printf("env APP_NAME=%s\n", seen);
    printf("cached=%d has(app.name)=%d has(app.nope)=%d has(app.cipher_key)=%d has(app.providers.1)=%d has(app.providers.2)=%d\n", cast<int>(config.loadedFromCache), cast<int>(config.has("app.name")), cast<int>(config.has("app.nope")), cast<int>(config.has("app.cipher_key")), cast<int>(config.has("app.providers.1")), cast<int>(config.has("app.providers.2")));
    typed(&config, "app.name");
    typed(&config, "app.port");
    typed(&config, "app.ratio");
    typed(&config, "app.debug");
    typed(&config, "app.cipher_key");
    typed(&config, "app.missing");
    typed(&config, "app.providers");
    config.push("app.providers", JsonValue.newString("Pushed"));
    config.prepend("app.providers", JsonValue.newString("First"));
    config.push("app.aliases", JsonValue.newString("A"));
    config.push("new.list", JsonValue.newInt(1));
    config.prepend("new.other", JsonValue.newInt(2));
    config.setString("app.providers.9", "far");
    config.setString("app.name.inner", "replaced");
    config.setString("dotted.key", "x");
    try {
        config.push("database.default", JsonValue.newInt(1));
    } catch (message: string) {
        printf("push scalar threw %s\n", message);
    }
    try {
        config.prepend("app.port", JsonValue.newInt(1));
    } catch (message: string) {
        printf("prepend scalar threw %s\n", message);
    }
    dump(&config);
    return 0;
}
`;

const dotenv =
  'APP_NAME="From Env"\nAPP_ENV=local\nAPP_DEBUG=true\nAPP_KEY=base64:2fl+Ktvkfl+Fuz4Qp/A75G2RTiWVA/ZoKZvp6fiiM10=\nAPP_PREVIOUS_KEYS=base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=,0,,base64:AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=\nMAIL_PORT=587\nMAIL_USERNAME=null\n';

interface Step {
  args: string[];
  env: Record<string, string>;
  stdout: string;
  status: number;
}

const steps: Step[] = [
  {
    args: [],
    env: {},
    stdout:
      'environment=local debug=1 current=From Env\ndecrypted=secret\nenv APP_NAME=From Env\ncached=0 has(app.name)=1 has(app.nope)=0 has(app.cipher_key)=1 has(app.providers.1)=1 has(app.providers.2)=0\nstring(app.name) = From Env\ninteger(app.name) threw Configuration value for key [app.name] must be an integer, string given.\nfloat(app.name) threw Configuration value for key [app.name] must be a float, string given.\nboolean(app.name) threw Configuration value for key [app.name] must be a boolean, string given.\nstring(app.port) threw Configuration value for key [app.port] must be a string, integer given.\ninteger(app.port) = 8080\nfloat(app.port) threw Configuration value for key [app.port] must be a float, integer given.\nboolean(app.port) threw Configuration value for key [app.port] must be a boolean, integer given.\nstring(app.ratio) threw Configuration value for key [app.ratio] must be a string, double given.\ninteger(app.ratio) threw Configuration value for key [app.ratio] must be an integer, double given.\nfloat(app.ratio) = 2\nboolean(app.ratio) threw Configuration value for key [app.ratio] must be a boolean, double given.\nstring(app.debug) threw Configuration value for key [app.debug] must be a string, boolean given.\ninteger(app.debug) threw Configuration value for key [app.debug] must be an integer, boolean given.\nfloat(app.debug) threw Configuration value for key [app.debug] must be a float, boolean given.\nboolean(app.debug) = 1\nstring(app.cipher_key) threw Configuration value for key [app.cipher_key] must be a string, NULL given.\ninteger(app.cipher_key) threw Configuration value for key [app.cipher_key] must be an integer, NULL given.\nfloat(app.cipher_key) threw Configuration value for key [app.cipher_key] must be a float, NULL given.\nboolean(app.cipher_key) threw Configuration value for key [app.cipher_key] must be a boolean, NULL given.\nstring(app.missing) threw Configuration value for key [app.missing] must be a string, NULL given.\ninteger(app.missing) = -1\nfloat(app.missing) = -1.5\nboolean(app.missing) = 1\nstring(app.providers) threw Configuration value for key [app.providers] must be a string, array given.\ninteger(app.providers) threw Configuration value for key [app.providers] must be an integer, array given.\nfloat(app.providers) threw Configuration value for key [app.providers] must be a float, array given.\nboolean(app.providers) threw Configuration value for key [app.providers] must be a boolean, array given.\npush scalar threw [] operator not supported for strings\nprepend scalar threw array_unshift(): Argument #1 ($array) must be of type array, int given\n{"app":{"name":{"inner":"replaced"},"env":"local","debug":true,"url":"http:\\/\\/localhost","cipher":"AES-256-CBC","key":"base64:2fl+Ktvkfl+Fuz4Qp\\/A75G2RTiWVA\\/ZoKZvp6fiiM10=","previous_keys":["base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","base64:AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="],"port":8080,"ratio":2.0,"third":0.30000000000000004,"cipher_key":null,"providers":{"0":"First","1":"AppServiceProvider","2":"RouteServiceProvider","3":"Pushed","9":"far"},"aliases":["A"]},"auth":{"defaults":{"guard":"web","passwords":"users"},"guards":{"web":{"driver":"session","provider":"users"}},"providers":{"users":{"driver":"eloquent","model":"App\\\\Models\\\\User"}},"passwords":{"users":{"provider":"users","table":"password_reset_tokens","expire":60,"throttle":60}},"password_timeout":10800},"cache":{"default":"database","prefix":null},"filesystems":{"default":"local"},"hashing":{"driver":"bcrypt","bcrypt":{"rounds":12,"verify":true,"limit":null},"argon":{"memory":65536,"threads":1,"time":4,"verify":true},"rehash_on_login":true},"mail":{"default":"log","mailers":{"smtp":{"scheme":"smtp","host":"127.0.0.1","port":"587","username":null,"password":null,"local_domain":null},"log":{"path":"storage\\/logs\\/laravel.log"}},"from":{"address":"hello@example.com","name":"From Env"}},"logging":{"default":"stack","deprecations":{"channel":"null","trace":false},"channels":{"stack":{"driver":"stack","channels":["single"],"ignore_exceptions":false},"single":{"driver":"single","path":"storage\\/logs\\/laravel.log","level":"debug","replace_placeholders":true},"daily":{"driver":"daily","path":"storage\\/logs\\/laravel.log","level":"debug","days":14,"replace_placeholders":true},"stderr":{"driver":"monolog","level":"debug","handler":"Monolog\\\\Handler\\\\StreamHandler","formatter":null,"with":{"stream":"php:\\/\\/stderr"},"processors":["Monolog\\\\Processor\\\\PsrLogMessageProcessor"]},"syslog":{"driver":"syslog","level":"debug","facility":8,"replace_placeholders":true},"errorlog":{"driver":"errorlog","level":"debug","replace_placeholders":true},"null":{"driver":"monolog","handler":"Monolog\\\\Handler\\\\NullHandler"},"emergency":{"path":"storage\\/logs\\/laravel.log"}}},"database":{"connections":{"sqlite":{"database":"database.sqlite","driver":"sqlite"}},"default":"sqlite"},"new":{"list":[1],"other":[2]},"dotted":{"key":"x"}}\n',
    status: 0,
  },
  {
    args: ["config:show", "app"],
    env: {},
    stdout:
      "cached=0\n\n  app ..............................................................\n  name .................................................... From Env\n  env ........................................................ local\n  debug ....................................................... true\n  url ............................................. http://localhost\n  cipher ............................................... AES-256-CBC\n  key .......... base64:2fl+Ktvkfl+Fuz4Qp/A75G2RTiWVA/ZoKZvp6fiiM10=\n  previous_keys \u21c1 0 base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n  previous_keys \u21c1 1 base64:AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=\n  port ........................................................ 8080\n  ratio .......................................................... 2\n  third ........................................................ 0.3\n  cipher_key .................................................. null\n  providers \u21c1 0 ................................. AppServiceProvider\n  providers \u21c1 1 ............................... RouteServiceProvider\n  aliases ....................................................... []\n\n",
    status: 0,
  },
  {
    args: ["config:show", "mail.mailers.smtp"],
    env: {},
    stdout:
      "cached=0\n\n  mail.mailers.smtp ................................................\n  scheme ...................................................... smtp\n  host ................................................... 127.0.0.1\n  port ......................................................... 587\n  username .................................................... null\n  password .................................................... null\n  local_domain ................................................ null\n\n",
    status: 0,
  },
  {
    args: ["config:show", "app.name"],
    env: {},
    stdout:
      "cached=0\n\n  app.name ................................................ From Env\n\n",
    status: 0,
  },
  {
    args: ["config:show", "nope"],
    env: {},
    stdout:
      "cached=0\n\n   ERROR  Configuration file or key nope does not exist.\n\n",
    status: 1,
  },
  {
    args: ["config:show"],
    env: {},
    stdout:
      'cached=0\n\n   ERROR  Not enough arguments (missing: "config").\n\n',
    status: 2,
  },
  {
    args: ["config:show", "a", "b"],
    env: {},
    stdout:
      'cached=0\n\n   ERROR  Too many arguments to "config:show" command, expected arguments "config".\n\n',
    status: 2,
  },
  {
    args: ["config:cache"],
    env: {},
    stdout: "cached=0\n\n   INFO  Configuration cached successfully.\n\n",
    status: 0,
  },
  {
    args: [],
    env: {},
    stdout:
      'environment=local debug=1 current=From Env\ndecrypted=secret\nenv APP_NAME=(unset)\ncached=1 has(app.name)=1 has(app.nope)=0 has(app.cipher_key)=1 has(app.providers.1)=1 has(app.providers.2)=0\nstring(app.name) = From Env\ninteger(app.name) threw Configuration value for key [app.name] must be an integer, string given.\nfloat(app.name) threw Configuration value for key [app.name] must be a float, string given.\nboolean(app.name) threw Configuration value for key [app.name] must be a boolean, string given.\nstring(app.port) threw Configuration value for key [app.port] must be a string, integer given.\ninteger(app.port) = 8080\nfloat(app.port) threw Configuration value for key [app.port] must be a float, integer given.\nboolean(app.port) threw Configuration value for key [app.port] must be a boolean, integer given.\nstring(app.ratio) threw Configuration value for key [app.ratio] must be a string, double given.\ninteger(app.ratio) threw Configuration value for key [app.ratio] must be an integer, double given.\nfloat(app.ratio) = 2\nboolean(app.ratio) threw Configuration value for key [app.ratio] must be a boolean, double given.\nstring(app.debug) threw Configuration value for key [app.debug] must be a string, boolean given.\ninteger(app.debug) threw Configuration value for key [app.debug] must be an integer, boolean given.\nfloat(app.debug) threw Configuration value for key [app.debug] must be a float, boolean given.\nboolean(app.debug) = 1\nstring(app.cipher_key) threw Configuration value for key [app.cipher_key] must be a string, NULL given.\ninteger(app.cipher_key) threw Configuration value for key [app.cipher_key] must be an integer, NULL given.\nfloat(app.cipher_key) threw Configuration value for key [app.cipher_key] must be a float, NULL given.\nboolean(app.cipher_key) threw Configuration value for key [app.cipher_key] must be a boolean, NULL given.\nstring(app.missing) threw Configuration value for key [app.missing] must be a string, NULL given.\ninteger(app.missing) = -1\nfloat(app.missing) = -1.5\nboolean(app.missing) = 1\nstring(app.providers) threw Configuration value for key [app.providers] must be a string, array given.\ninteger(app.providers) threw Configuration value for key [app.providers] must be an integer, array given.\nfloat(app.providers) threw Configuration value for key [app.providers] must be a float, array given.\nboolean(app.providers) threw Configuration value for key [app.providers] must be a boolean, array given.\npush scalar threw [] operator not supported for strings\nprepend scalar threw array_unshift(): Argument #1 ($array) must be of type array, int given\n{"app":{"name":{"inner":"replaced"},"env":"local","debug":true,"url":"http:\\/\\/localhost","cipher":"AES-256-CBC","key":"base64:2fl+Ktvkfl+Fuz4Qp\\/A75G2RTiWVA\\/ZoKZvp6fiiM10=","previous_keys":["base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","base64:AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="],"port":8080,"ratio":2.0,"third":0.30000000000000004,"cipher_key":null,"providers":{"0":"First","1":"AppServiceProvider","2":"RouteServiceProvider","3":"Pushed","9":"far"},"aliases":["A"]},"auth":{"defaults":{"guard":"web","passwords":"users"},"guards":{"web":{"driver":"session","provider":"users"}},"providers":{"users":{"driver":"eloquent","model":"App\\\\Models\\\\User"}},"passwords":{"users":{"provider":"users","table":"password_reset_tokens","expire":60,"throttle":60}},"password_timeout":10800},"cache":{"default":"database","prefix":null},"filesystems":{"default":"local"},"hashing":{"driver":"bcrypt","bcrypt":{"rounds":12,"verify":true,"limit":null},"argon":{"memory":65536,"threads":1,"time":4,"verify":true},"rehash_on_login":true},"mail":{"default":"log","mailers":{"smtp":{"scheme":"smtp","host":"127.0.0.1","port":"587","username":null,"password":null,"local_domain":null},"log":{"path":"storage\\/logs\\/laravel.log"}},"from":{"address":"hello@example.com","name":"From Env"}},"logging":{"default":"stack","deprecations":{"channel":"null","trace":false},"channels":{"stack":{"driver":"stack","channels":["single"],"ignore_exceptions":false},"single":{"driver":"single","path":"storage\\/logs\\/laravel.log","level":"debug","replace_placeholders":true},"daily":{"driver":"daily","path":"storage\\/logs\\/laravel.log","level":"debug","days":14,"replace_placeholders":true},"stderr":{"driver":"monolog","level":"debug","handler":"Monolog\\\\Handler\\\\StreamHandler","formatter":null,"with":{"stream":"php:\\/\\/stderr"},"processors":["Monolog\\\\Processor\\\\PsrLogMessageProcessor"]},"syslog":{"driver":"syslog","level":"debug","facility":8,"replace_placeholders":true},"errorlog":{"driver":"errorlog","level":"debug","replace_placeholders":true},"null":{"driver":"monolog","handler":"Monolog\\\\Handler\\\\NullHandler"},"emergency":{"path":"storage\\/logs\\/laravel.log"}}},"database":{"connections":{"sqlite":{"database":"database.sqlite","driver":"sqlite"}},"default":"sqlite"},"new":{"list":[1],"other":[2]},"dotted":{"key":"x"}}\n',
    status: 0,
  },
  {
    args: ["config:show", "database"],
    env: {},
    stdout:
      "cached=1\n\n  database .........................................................\n  connections \u21c1 sqlite \u21c1 database .................. database.sqlite\n  connections \u21c1 sqlite \u21c1 driver ............................. sqlite\n  default ................................................... sqlite\n\n",
    status: 0,
  },
  {
    args: ["config:clear"],
    env: {},
    stdout:
      "cached=1\n\n   INFO  Configuration cache cleared successfully.\n\n",
    status: 0,
  },
  {
    args: [],
    env: {},
    stdout: "boot failed: Invalid configuration cache\n",
    status: 1,
  },
  {
    args: [],
    env: {},
    stdout: "boot failed: Invalid configuration cache\n",
    status: 1,
  },
  {
    args: ["config:cache"],
    env: {
      APP_CONFIG_CACHE: "custom/config.json",
    },
    stdout: "cached=0\n\n   INFO  Configuration cached successfully.\n\n",
    status: 0,
  },
  {
    args: ["config:show", "app.name"],
    env: {
      APP_CONFIG_CACHE: "custom/config.json",
    },
    stdout:
      "cached=1\n\n  app.name ................................................ From Env\n\n",
    status: 0,
  },
  {
    args: ["config:show", "app.name"],
    env: {
      APP_CONFIG_CACHE: "<work>/custom/config.json",
    },
    stdout:
      "cached=1\n\n  app.name ................................................ From Env\n\n",
    status: 0,
  },
  {
    args: ["config:clear"],
    env: {
      APP_CONFIG_CACHE: "custom/config.json",
    },
    stdout:
      "cached=1\n\n   INFO  Configuration cache cleared successfully.\n\n",
    status: 0,
  },
  {
    args: ["config:cache"],
    env: {},
    stdout:
      "cached=0\n\n   ERROR  Unable to write the configuration cache [./bootstrap/cache/config.json].\n\n",
    status: 1,
  },
];

const cacheContents =
  '{"app":{"name":"From Env","env":"local","debug":true,"url":"http:\\/\\/localhost","cipher":"AES-256-CBC","key":"base64:2fl+Ktvkfl+Fuz4Qp\\/A75G2RTiWVA\\/ZoKZvp6fiiM10=","previous_keys":["base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","base64:AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="],"port":8080,"ratio":2.0,"third":0.30000000000000004,"cipher_key":null,"providers":["AppServiceProvider","RouteServiceProvider"],"aliases":[]},"auth":{"defaults":{"guard":"web","passwords":"users"},"guards":{"web":{"driver":"session","provider":"users"}},"providers":{"users":{"driver":"eloquent","model":"App\\\\Models\\\\User"}},"passwords":{"users":{"provider":"users","table":"password_reset_tokens","expire":60,"throttle":60}},"password_timeout":10800},"cache":{"default":"database","prefix":null},"filesystems":{"default":"local"},"hashing":{"driver":"bcrypt","bcrypt":{"rounds":12,"verify":true,"limit":null},"argon":{"memory":65536,"threads":1,"time":4,"verify":true},"rehash_on_login":true},"mail":{"default":"log","mailers":{"smtp":{"scheme":"smtp","host":"127.0.0.1","port":"587","username":null,"password":null,"local_domain":null},"log":{"path":"storage\\/logs\\/laravel.log"}},"from":{"address":"hello@example.com","name":"From Env"}},"logging":{"default":"stack","deprecations":{"channel":"null","trace":false},"channels":{"stack":{"driver":"stack","channels":["single"],"ignore_exceptions":false},"single":{"driver":"single","path":"storage\\/logs\\/laravel.log","level":"debug","replace_placeholders":true},"daily":{"driver":"daily","path":"storage\\/logs\\/laravel.log","level":"debug","days":14,"replace_placeholders":true},"stderr":{"driver":"monolog","level":"debug","handler":"Monolog\\\\Handler\\\\StreamHandler","formatter":null,"with":{"stream":"php:\\/\\/stderr"},"processors":["Monolog\\\\Processor\\\\PsrLogMessageProcessor"]},"syslog":{"driver":"syslog","level":"debug","facility":8,"replace_placeholders":true},"errorlog":{"driver":"errorlog","level":"debug","replace_placeholders":true},"null":{"driver":"monolog","handler":"Monolog\\\\Handler\\\\NullHandler"},"emergency":{"path":"storage\\/logs\\/laravel.log"}}},"database":{"connections":{"sqlite":{"database":"database.sqlite","driver":"sqlite"}},"default":"sqlite"}}\n';

test.skipIf(skip)(
  "config repository, cache and show commands follow Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-config-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const work = join(dir, "work");
      mkdirSync(join(work, "bootstrap", "cache"), { recursive: true });
      writeFileSync(join(work, ".env"), dotenv);
      const cachePath = join(work, "bootstrap", "cache", "config.json");
      const run = (index: number) => {
        const step = steps[index]!;
        const env: Record<string, string> = {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ASAN_OPTIONS: "detect_leaks=1",
          COLUMNS: "70",
        };
        for (const [key, value] of Object.entries(step.env))
          env[key] = value.replace("<work>", work);
        const result = spawnSync(exe, step.args, {
          cwd: work,
          encoding: "utf8",
          timeout: 60_000,
          env,
        });
        expect(result.stderr).toBe("");
        expect(result.stdout).toBe(step.stdout);
        expect(result.status).toBe(step.status);
      };
      // Fresh boot, config:show variants and config:cache.
      for (let i = 0; i <= 7; i++) run(i);
      expect(readFileSync(cachePath, "utf8")).toBe(cacheContents);
      // Cached boot (no .env), config:show from the cache, config:clear.
      for (let i = 8; i <= 10; i++) run(i);
      expect(existsSync(cachePath)).toBe(false);
      // Malformed caches stop the boot.
      writeFileSync(cachePath, "{");
      run(11);
      writeFileSync(cachePath, "[1]");
      run(12);
      unlinkSync(cachePath);
      // APP_CONFIG_CACHE, relative to the project or absolute.
      mkdirSync(join(work, "custom"));
      run(13);
      expect(existsSync(join(work, "custom", "config.json"))).toBe(true);
      run(14);
      run(15);
      run(16);
      expect(existsSync(join(work, "custom", "config.json"))).toBe(false);
      // An unwritable cache path fails the command.
      rmdirSync(join(work, "bootstrap", "cache"));
      run(17);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
