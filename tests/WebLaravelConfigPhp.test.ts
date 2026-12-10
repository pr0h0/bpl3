import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's LoadConfiguration over config/*.php: Config.load reads each
// file with the PHP subset phpConfigFile evaluates (env(), casts, the
// *_path() helpers, use imports and ::class, explode/array_filter with
// arrow functions, spreads, Str::slug, parse_url, ternaries, ?? and ?:,
// arithmetic and comparisons) and merges it over the framework defaults.
// logging.channels, database.connections and the other mergeable options
// add entries (the default daily channel stays), other options replace.
// Paths are relative under ".", absolute under an absolute base, and an
// unsupported function names the file, the function and the line.
const source = String.raw`import [Config] from "bpl-laravel/config";
import [JsonValue] from "bpl-json";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame define(config: *Config) {
    config.setString("app.timezone", "Europe/Sarajevo");
}

frame main(argc: int, argv: *string) ret int {
    local config: Config = Config.new();
    try {
        config.destroy();
        config = Config.load(argv[1], define);
    } catch (message: string) {
        printf("error: %s\n", message);
        return 1;
    }
    local owner: *Config = &config;
    defer owner.destroy();
    loop (local i: int = 2; i < argc; i = i + 1) {
        local value: *JsonValue = config.get(argv[i]);
        if (value == nullptr) {
            printf("%s = (missing)\n", argv[i]);
            continue;
        }
        local text: String = value.stringify();
        printf("%s = %s\n", argv[i], text.toString());
        text.destroy();
    }
    return 0;
}
`;

const files: Record<string, string> = {
  "config/app.php": String.raw`<?php

return [

    'name' => env('APP_NAME', 'Laravel'),

    'debug' => (bool) env('APP_DEBUG', false),

    'url' => env('APP_URL', 'http://localhost'),

    'previous_keys' => [
        ...array_filter(
            explode(',', (string) env('APP_PREVIOUS_KEYS', ''))
        ),
    ],

];
`,
  "config/database.php": String.raw`<?php

use Illuminate\Support\Str;
use Pdo\Mysql;

return [

    'default' => env('DB_CONNECTION', 'sqlite'),

    'connections' => [

        'sqlite' => [
            'driver' => 'sqlite',
            'database' => env('DB_DATABASE', database_path('database.sqlite')),
        ],

        'mysql' => [
            'driver' => 'mysql',
            'options' => extension_loaded('pdo_mysql') ? array_filter([
                Mysql::ATTR_SSL_CA => env('MYSQL_ATTR_SSL_CA'),
            ], fn ($value) => $value !== null) : [],
        ],

    ],

    'redis' => [
        'options' => [
            'prefix' => env('REDIS_PREFIX', Str::slug((string) env('APP_NAME', 'laravel')).'-database-'),
        ],
    ],

];
`,
  "config/logging.php": String.raw`<?php

use Monolog\Handler\StreamHandler;
use Monolog\Handler\SyslogUdpHandler;
use Monolog\Processor\PsrLogMessageProcessor;

return [

    'default' => env('LOG_CHANNEL', 'stack'),

    'channels' => [

        'stack' => [
            'driver' => 'stack',
            'channels' => explode(',', (string) env('LOG_STACK', 'single')),
            'ignore_exceptions' => false,
        ],

        'audit' => [
            'driver' => 'single',
            'path' => storage_path('logs/audit.log'),
            'level' => env('LOG_LEVEL', 'debug'),
        ],

        'papertrail' => [
            'driver' => 'monolog',
            'level' => env('LOG_LEVEL', 'debug'),
            'handler' => env('LOG_PAPERTRAIL_HANDLER', SyslogUdpHandler::class),
            'handler_with' => [
                'host' => env('PAPERTRAIL_URL'),
                'port' => env('PAPERTRAIL_PORT'),
                'connectionString' => 'tls://'.env('PAPERTRAIL_URL').':'.env('PAPERTRAIL_PORT'),
            ],
            'processors' => [PsrLogMessageProcessor::class],
        ],

        'stderr' => [
            'driver' => 'monolog',
            'handler' => StreamHandler::class,
            'with' => [
                'stream' => 'php://stderr',
            ],
        ],

        'syslog' => [
            'driver' => 'syslog',
            'facility' => env('LOG_SYSLOG_FACILITY', LOG_USER),
        ],

    ],

];
`,
  "config/shop.php": String.raw`<?php

declare(strict_types=1);

use App\Models\Product as Item;

/*
 | Shop settings, read as config('shop.*').
 */
return [
    'model' => Item::class,
    'title' => Str::slug('My Shop @ Home_Page'), // Str is not imported
    'ttl' => 60 * 60 * 24,
    'ratio' => 3 / 4,
    'half' => 10 / 2,
    'rest' => 17 % 5,
    'tax' => (float) env('SHOP_TAX', '0.17'),
    'pages' => (int) '12 pages',
    'label' => env('SHOP_LABEL') ?? 'none',
    'mode' => env('APP_DEBUG') ? 'verbose' : 'quiet',
    'fallback' => env('SHOP_EMPTY') ?: 'default',
    'enabled' => !env('SHOP_DISABLED', false) && true,
    'same' => env('APP_ENV') === 'local',
    'loose' => '1' == 1,
    'url' => parse_url('https://user:secret@shop.test:8443/path/x?q=1#top'),
    'host' => parse_url(env('APP_URL'), PHP_URL_HOST),
    'tags' => [...['a', 'b'], ...['k' => 'v'], 'c'],
    'keys' => array_filter(['x' => 1, 'y' => 0, 'z' => 2], fn (string $key): bool => $key !== 'z', ARRAY_FILTER_USE_KEY),
    'path' => storage_path('/app/shop'),
    'upper' => strtoupper(trim('  hi  ')) . PHP_EOL,
    'joined' => implode('|', ['a', 'b']),
    'replaced' => str_replace('-', '_', 'a-b-c'),
    'list' => array('first', 5 => 'five', 'six', '8' => 'eight', 'nine'),
    'facility' => LOG_LOCAL3,
    "quoted" => "tab\there \u{263A}",
];
`,
  "config/services.php": String.raw`<?php

return ['mail' => ['host' => 'replaced', 'port' => 25], 'other' => 'kept'];
`,
  "config/services/mail.php": String.raw`<?php

return ['host' => 'smtp.test'];
`,
  "config/deep/a/b.php": String.raw`<?php

return ['leaf' => true];
`,
  "config/.hidden.php": String.raw`<?php

return ['skipped' => true];
`,
  "config/.secret/x.php": String.raw`<?php

return ['skipped' => true];
`,
  ".env": String.raw`APP_NAME="My Shop"
APP_ENV=local
APP_DEBUG=true
APP_URL=https://shop.example.com/
APP_PREVIOUS_KEYS=base64:one,,base64:two
LOG_STACK=single,audit
SHOP_EMPTY=
SHOP_TAX=0.25
`,
};

const broken = String.raw`<?php

return [
    'ok' => true,
    'bad' => base64_decode('aGk='),
];
`;

const keys = [
  "app.name",
  "app.debug",
  "app.url",
  "app.timezone",
  "app.previous_keys",
  "logging.default",
  "logging.channels.stack",
  "logging.channels.audit",
  "logging.channels.daily",
  "logging.channels.papertrail",
  "logging.channels.stderr",
  "logging.channels.syslog",
  "database.default",
  "database.connections.sqlite",
  "database.connections.mysql",
  "database.redis",
  "shop",
  "services",
  "deep",
  ".hidden",
  ".secret",
];

const expected =
  'app.name = "My Shop"\napp.debug = true\napp.url = "https://shop.example.com/"\napp.timezone = "Europe/Sarajevo"\napp.previous_keys = ["base64:one","base64:two"]\nlogging.default = "stack"\nlogging.channels.stack = {"driver":"stack","channels":["single","audit"],"ignore_exceptions":false}\nlogging.channels.audit = {"driver":"single","path":"storage/logs/audit.log","level":"debug"}\nlogging.channels.daily = {"driver":"daily","path":"storage/logs/laravel.log","level":"debug","days":14,"replace_placeholders":true}\nlogging.channels.papertrail = {"driver":"monolog","level":"debug","handler":"Monolog\\\\Handler\\\\SyslogUdpHandler","handler_with":{"host":null,"port":null,"connectionString":"tls://:"},"processors":["Monolog\\\\Processor\\\\PsrLogMessageProcessor"]}\nlogging.channels.stderr = {"driver":"monolog","handler":"Monolog\\\\Handler\\\\StreamHandler","with":{"stream":"php://stderr"}}\nlogging.channels.syslog = {"driver":"syslog","facility":8}\ndatabase.default = "sqlite"\ndatabase.connections.sqlite = {"driver":"sqlite","database":"database/database.sqlite"}\ndatabase.connections.mysql = {"driver":"mysql","options":[]}\ndatabase.redis = {"options":{"prefix":"my-shop-database-"}}\nshop = {"model":"App\\\\Models\\\\Product","title":"my-shop-at-home-page","ttl":86400,"ratio":0.75,"half":5,"rest":2,"tax":0.25,"pages":12,"label":"none","mode":"verbose","fallback":"default","enabled":true,"same":true,"loose":true,"url":{"scheme":"https","host":"shop.test","port":8443,"user":"user","pass":"secret","path":"/path/x","query":"q=1","fragment":"top"},"host":"shop.example.com","tags":{"0":"a","1":"b","k":"v","2":"c"},"keys":{"x":1,"y":0},"path":"storage/app/shop","upper":"HI\\n","joined":"a|b","replaced":"a_b_c","list":{"0":"first","5":"five","6":"six","8":"eight","9":"nine"},"facility":152,"quoted":"tab\\there \u263a"}\nservices = {"mail":{"host":"smtp.test"},"other":"kept"}\ndeep = {"a":{"b":{"leaf":true}}}\n.hidden = (missing)\n.secret = (missing)\n';

test.skipIf(skip)(
  "bpl-laravel config: config/*.php files over the framework defaults",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-config-php-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const project = join(dir, "project");
      mkdirSync(join(project, "config"), { recursive: true });
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(project, name)), { recursive: true });
        writeFileSync(join(project, name), text);
      }
      const env = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ASAN_OPTIONS: "detect_leaks=1",
      };
      const run = (cwd: string, args: string[]) =>
        spawnSync(exe, args, { cwd, encoding: "utf8", timeout: 60_000, env });
      const loaded = run(project, [".", ...keys]);
      expect(loaded.stderr).toBe("");
      expect(loaded.stdout).toBe(expected);
      expect(loaded.status).toBe(0);
      const absolute = run(project, [project, "shop.path"]);
      expect(absolute.stdout).toBe(
        "shop.path = " +
          JSON.stringify(join(project, "storage/app/shop")) +
          "\n",
      );
      expect(absolute.status).toBe(0);
      const failing = join(dir, "broken");
      mkdirSync(join(failing, "config"), { recursive: true });
      writeFileSync(join(failing, "config", "broken.php"), broken);
      const error = run(failing, ["."]);
      expect(error.stderr).toBe("");
      expect(error.stdout).toBe(
        "error: config/broken.php: Invalid PHP array file: unsupported function base64_decode() on line 5\n",
      );
      expect(error.status).toBe(1);
      // A nested file's error names its path under config/.
      const nested = join(dir, "nested");
      mkdirSync(join(nested, "config", "sub"), { recursive: true });
      writeFileSync(join(nested, "config", "sub", "broken.php"), broken);
      const nestedError = run(nested, ["."]);
      expect(nestedError.stdout).toBe(
        "error: config/sub/broken.php: Invalid PHP array file: unsupported function base64_decode() on line 5\n",
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
