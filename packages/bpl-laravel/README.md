# BPL Laravel

BPL Laravel is a Laravel-inspired application framework built on bpl-express.
It brings service providers, named routes, scoped middleware, typed route
actions, and an extensible console to native BPL web apps.

## Start an application

Run this from a checkout to copy the Notes starter and install its package
archives into a new application directory:

```sh
bun scripts/create_laravel_app.ts /tmp/my-notes
cd /tmp/my-notes
bpl run-script build
./notes migrate
./notes route:list
./notes serve
```

The starter requires Linux, Clang, and the SQLite 3 runtime. Its [README](../../examples/laravel_notes/README.md)
shows the HTTP requests and application layout. For an existing project,
install only the framework with
`bpl install /absolute/path/to/packages/bpl-laravel/bpl-laravel-0.1.0.tgz`.
Keep the checkout's sibling package archives available for transitive installs.

## Environment

Call `Environment.load(".")` at the start of `main`, before reading any
configuration. When `APP_ENV` is set and `.env.<APP_ENV>` exists, that file
is loaded; otherwise `.env` is. A missing file is skipped. Variables already
in the process environment take precedence, so deployment settings override
the file. Malformed lines throw. The file format is that of
`Env.loadFile` from `std/env.bpl`: `KEY=value`, optional `export`, `#`
comments, and single- or double-quoted values. As with Laravel's phpdotenv,
unquoted and double-quoted values expand `${NAME}` from the process
environment or an earlier line, as in `APP_URL=http://${APP_HOST}`.

`Environment.name()` returns `app.env` from the bound configuration (see
below), or `APP_ENV` when none is bound, defaulting to `production`.
`matches(name)`, `isLocal()`, and `isProduction()` compare it, and
`debug()` reads `app.debug` (or `APP_DEBUG`) as a boolean. The scaffolder
copies the starter's `.env.example` to `.env` and fills in a new `APP_KEY`,
as `laravel new` runs `key:generate`.

## Configuration

`bpl-laravel/config` provides Laravel's configuration repository and the
`config:cache`, `config:clear` and `config:show` commands. An application
describes its configuration files as one definition function, which reads
the environment the way `config/*.php` files call `env()`:

```bpl
import [Config], [ConfigCommands] from "bpl-laravel/config";

frame defineConfig(config: *Config) {
    config.setEnv("app.name", "APP_NAME", "Laravel");
    config.setEnvInt("app.port", "APP_PORT", 8080);
    config.setString("database.default", "sqlite");
}

local config: Config = Config.load(".", defineConfig);
local configOwner: *Config = &config;
defer configOwner.destroy();
local commands: ConfigCommands = ConfigCommands.new(".", &config, defineConfig);
commands.register(&console);
```

`Config.load(base, define)` runs Laravel's two bootstrappers. When the
configuration cache exists, the repository is read from it and the
environment file is not loaded. Otherwise `.env` is loaded as
`Environment.load` does, and the framework's defaults are applied before
`define` overrides them key by key, as Laravel 11 merges its own
configuration files under the application's. The defaults are `app.name`,
`app.env`, `app.debug`, `app.url`, `app.key`, `app.cipher`,
`app.previous_keys`, `auth.*` as `config/auth.php` sets it,
`cache.default`, `cache.prefix`,
`filesystems.default`, `hashing.*`, `mail.default`, `mail.from.*`,
`mail.mailers.smtp.*` and `mail.mailers.log.path`, each from the variable
the framework read before, plus `logging.*` as `config/logging.php` sets
it (see Logging). The loaded repository is bound as the one
`config()` reads, so the encrypter, URL generator, cache, mailer,
notifier, storage, `Environment` and `key:generate` read their settings
from it. With no repository bound they read the process environment, as
before. `Config.current()` returns a borrowed view of the bound repository
(destroying the view does nothing) and throws when none is bound.
`loadedFromCache` says which path the boot took.

### config/\*.php files

Between the defaults and `define`, `Config.load` reads the application's
`config/*.php` files the way LoadConfiguration does. Laravel's own skeleton
files load unchanged. Each `<name>.php` is merged over the defaults under
`<name>`, so its top-level options replace them. The mergeable options
(`logging.channels`, `database.connections`, `cache.stores`,
`filesystems.disks`, `mail.mailers`, `queue.connections`,
`broadcasting.connections`, `auth.guards`, `auth.providers` and
`auth.passwords`) add their entries instead, so a file with one extra
logging channel keeps the framework's other channels. Lists become JSON
arrays, and `config:cache` includes the files.

The files are evaluated rather than run, by a PHP expression subset:

```php
<?php

use App\Models\Product as Item;

return [
    'model' => Item::class,
    'debug' => (bool) env('APP_DEBUG', false),
    'prefix' => env('CACHE_PREFIX', Str::slug((string) env('APP_NAME', 'laravel')).'-cache-'),
    'keys' => [...array_filter(explode(',', (string) env('APP_PREVIOUS_KEYS', '')))],
    'path' => storage_path('logs/audit.log'),
    'ttl' => 60 * 60 * 24,
    'options' => extension_loaded('pdo_mysql') ? array_filter([...], fn ($value) => $value !== null) : [],
];
```

- **Values:** literals, arrays (with `...` unpacking) and `use` imports
  with `X::class`.
- **Operators:** `.`, `+`, `-`, `*`, `/`, `%`, `===`, `!==`, `==`, `!=`,
  `!`, `&&`, `||`, `??`, `?:`, ternaries and the `(int)`, `(bool)`,
  `(string)`, `(float)` and `(array)` casts.
- **Constants:** the syslog facilities (`LOG_USER`, `LOG_LOCAL0`–`7`),
  `PHP_URL_*`, `PHP_EOL`, `DIRECTORY_SEPARATOR`, `PHP_INT_MAX` and
  `ARRAY_FILTER_USE_*`. Class constants such as `Mysql::ATTR_SSL_CA`
  evaluate to their own name.
- **Functions:**
  - `env()`, which also strips surrounding quotes from the value.
  - The `*_path()` helpers. Their paths are project-relative when the base
    is `.` and absolute under an absolute base.
  - `trim`, `rtrim`, `ltrim`, `explode`, `implode`, `array_filter` (with an
    `fn` callback and `ARRAY_FILTER_USE_KEY`/`BOTH`), `array_merge`,
    `array_values` and `str_replace`.
  - `strtolower`, `strtoupper`, `ucfirst`, `lcfirst`, `parse_url`, and
    `intval`, `boolval`, `strval` and `floatval`.
  - `extension_loaded`, which is always false.
  - `Str::slug` (ASCII; other letters are dropped, not transliterated),
    `Str::lower` and `Str::upper`.
- **Evaluation:** both branches of a ternary are evaluated, since nothing
  has side effects.
- **Errors:** anything else stops the boot with
  `config/<file>: Invalid PHP array file: unsupported function name() on
line <n>`.
- **Subdirectories:** a file in a subdirectory loads under a dotted name,
  as `getNestedDirectory` names it. `config/services/mail.php` becomes
  `services.mail` and replaces that key after `config/services.php`
  loads. Files load in natural name order, and dotfiles and hidden
  directories are skipped, as Finder skips them.

The repository follows `Illuminate\Config\Repository` over JSON values:
objects are associative arrays and arrays are lists.

- `get(key)` uses `Arr::get` rules: an exact top-level key first, then
  the dotted path through objects and list indexes. It returns nullptr
  for a missing key; a null value exists. `has(key)` and `all()` follow
  it.
- `set(key, value)` uses `Arr::set` rules: missing or scalar intermediate
  segments become arrays, and a list given a key that is not its next
  index becomes an associative array. `setString`, `setInt`, `setFloat`,
  `setBool` and `setNull` wrap it.
- `setEnv`, `setEnvInt` and `setEnvBool` store `env(variable, default)`:
  the variable's text, with `true`, `false`, `null` and `empty` (bare or
  in parentheses) read as those values, or the default when the variable
  is unset. As in PHP, a set variable stays a string.
- `push` and `prepend` follow `Repository::push` (`$array[] = $value`, so
  associative arrays get the next integer key) and `array_unshift`
  (integer keys renumber; string keys stay). A scalar throws PHP's error
  message.
- `string`, `integer`, `float`, `boolean` and `array` are the typed
  getters. The fallback applies only to a missing key, and a value of
  another type throws `Configuration value for key [k] must be a string,
integer given.` with PHP's `gettype` names. An integer is not a float.

`config:cache` deletes the old cache, loads the environment file, builds
a fresh repository and writes it as JSON with PHP's array rules, so floats
keep their fraction and sequential arrays stay lists. It then reads the
file back and deletes it if that fails. The cache is
`bootstrap/cache/config.json`, or `APP_CONFIG_CACHE` (relative paths are
under the project directory). Like Laravel, the command fails when the
cache directory does not exist. `config:clear` deletes the cache.
`config:show <file-or-key>` prints Laravel's two-column view: the name,
then every leaf in dot notation with `⇁` between segments, dot leaders to
`COLUMNS` (at most 150), booleans and null as words, floats with PHP's 14
digits, and empty arrays as `[]`. An unknown key prints `Configuration
file or key <name> does not exist.` and exits 1.

## Logging

`bpl-laravel/log` provides Laravel's `LogManager` over a port of the
Monolog behaviour Laravel configures. Channels come from `logging.*` in the
bound configuration (see Configuration), whose defaults follow
`config/logging.php`: `LOG_CHANNEL` (`stack`), a stack of the `LOG_STACK`
channels (`single`), `LOG_LEVEL` (`debug`), `LOG_DAILY_DAYS` (14), and the
`single`, `daily`, `stderr`, `syslog`, `errorlog`, `null` and `emergency`
channels. Without a bound repository the manager uses those defaults.
Relative paths are under the project directory, and missing directories
are created.

```bpl
import [Log], [LogManager], [LogRecord] from "bpl-laravel/log";

local logs: LogManager = LogManager.new(".");
local owner: *LogManager = &logs;
defer owner.destroy();
logs.bind(); # the Log facade now uses it
logs.info("User {id} signed in", context); # context: *JsonValue or nullptr
logs.channel("daily").warning("Disk almost full", nullptr);
logs.stack("single,daily").error("Payment failed", nullptr);
Log.info("From anywhere", nullptr);
```

Do not move a manager after its first channel is created, because channels
keep a pointer to it.

**Channels.**

- Drivers: `single`, `daily`, `stack`, `errorlog`, `syslog`, and `monolog` with the
  `StreamHandler` (`with.stream` set to a path, `php://stderr` or
  `php://stdout`) or `NullHandler`. Handler and processor names may be
  short or fully qualified.
- `daily` writes `laravel-YYYY-MM-DD.log` beside the configured path. After
  creating a new day's file it keeps the newest `days` dated files, as
  `RotatingFileHandler` does.
- A stack combines its channels' handlers, each with its own level.
- `errorlog` writes to stderr with the extra line break PHP's CLI
  `error_log` adds.
- `syslog` sends each formatted record to `syslog(3)` as Monolog's
  `SyslogHandler` does, with `LOG_PID`, the app name in kebab case as the
  ident (`Str::snake(app.name, '-')`), and priorities from `LOG_DEBUG` to
  `LOG_EMERG`. `facility` takes a `LOG_*` value or a name such as
  `local0`, and defaults to `LOG_USER`. Another value fails with
  Monolog's `Unknown facility value "x" given`, logged as an
  `UnexpectedValueException` by the emergency logger.
  `logs.useSyslog(sink)` replaces `syslog(3)` with a
  `Func<void>(ident, facility, priority, message)` for tests.

**Format.** Each record is Monolog's
`[%datetime%] %channel%.%level_name%: %message% %context% %extra%` with
Laravel's `Y-m-d H:i:s` date in UTC. The channel is `app.env`. An empty
context leaves two trailing spaces, as in `laravel.log`. Context JSON keeps
slashes, Unicode and zero fractions, and lists stay lists. Inline line
breaks are allowed, so `\n` escapes in a context that starts with `{` or
`[` become real line breaks. With `replace_placeholders` (or the
`PsrLogMessageProcessor`), `{key}` takes the context value: `true` is `1`,
`false` and null are empty, floats use PHP's 14 digits, and arrays are
`array` followed by their JSON. The context is still written in full.

**Context and events.**

- `withContext(ctx)` and `withoutContext()` change the default channel's
  context, as `Logger::withContext` does.
- `shareContext(ctx)` adds to every channel, existing and future, and
  `flushSharedContext()` clears the shared copy.
- Contexts merge like `array_merge`: string keys replace and integer keys
  append.
- `listen(handler)` receives every MessageLogged event: the level, the
  unreplaced message and the merged context. It fires whatever the
  channel's level.

**Levels and errors.**

- `debug` through `emergency`, and `log(level, ...)` with a Laravel level
  name. An unknown name throws Monolog's undefined-method error.
- A channel that cannot be created (`Log [x] is not defined.`,
  `Driver [x] is not supported.`, `Invalid log level.`, or a handler that
  is not a Monolog handler) writes "Unable to create configured logger.
  Using emergency logger." to `logging.channels.emergency.path` and
  returns the emergency logger. The exception context omits PHP's file,
  line and stack trace.
- A file that cannot be opened throws `The stream or file "<path>" could
not be opened in append mode`.

`logs.clock` sets the time source for tests.

## Error handling

`bpl-laravel/exceptions` is Laravel's exception handler (`withExceptions`
in bootstrap/app.php). `register` installs it on the application, and it
handles everything a route throws:

```bpl
import [Exceptions], abort, abortIf, abortUnless from "bpl-laravel/exceptions";

frame show(req: *Request, res: *Response) {
    abortUnless(req.header("X-Team").isSome(), 403, "Members only");
    abort(404, "");
}

frame quiet(message: string) ret bool {
    return message[0] != 'Q'; # false skips the default logging
}

local exceptions: Exceptions = Exceptions.new();
exceptions.useViews(&views).reportable(quiet);
exceptions.register(&app);
```

- `abort(status, message)` throws an `HttpException`; `abortIf` and
  `abortUnless` throw when the condition is true or false. Like
  Symfony's exceptions, it is not caught by `catch (message: string)`.
- Unmatched routes become 404 exceptions with "The route <path> could not
  be found.", unless the application set a fallback with
  `app.http.router.useNotFound`.
- **Reporting:** a thrown string, or "A value other than a string was
  thrown", is logged at error level with Laravel's `exception` context.
  The log goes to the Log facade or, with `useLogger(&logs)`, to that
  manager. HTTP exceptions are not reported. `reportable(callback)` runs
  first, and a callback returning false stops the default logging.
- **Reporting controls:** BPL throws strings rather than exception
  classes, so the class-keyed controls take message patterns, with `*` as
  a wildcard as in `Str::is`:
  - `dontReport("Validation failed:*")` skips matching messages, and
    `dontReportWhen(callback)` skips a message when the callback returns
    true.
  - `level("*declined*", "warning")` logs matching messages at that level.
    The first matching pattern wins, and the default is error.
  - `context(callback)` adds entries to every report's log context, before
    `exception`.
  - `stopIgnoring()` reports HTTP exceptions too, with their Symfony class
    in the context.
  - `throttle(perMinute)` reports at most that many messages each minute
    and drops the rest (`Limit::perMinute`).
  - `report(message)` reports through the registered handler without
    rendering a response. `rescue(callback, fallback, reportIt)` runs
    `callback`; if it throws, it reports the failure when `reportIt` is
    true, then runs `fallback`. It returns whether the callback finished.
- **Rendering:** `renderable(callback)` callbacks run first, and the first
  that returns true has sent the response. Otherwise:
  - Requests that expect JSON (an `Accept` of `*/json` or `*+json`, or AJAX
    accepting anything) get `{"message": ...}`. That is the HTTP exception's
    message, or "Server Error" for other failures.
  - With `useViews`, `errors.<status>` renders, then `errors.4xx` or
    `errors.5xx`, with `$status` and `$message`.
  - Otherwise Laravel's minimal page renders: "404 | Not Found", the 403
    message or "Forbidden", "419 | Page Expired", "500 | Server Error", and
    the status text for other codes.
- With APP_DEBUG, JSON adds `"exception"` with the exception's class name,
  such as `Symfony\Component\HttpKernel\Exception\NotFoundHttpException`.
  Other failures show their message instead of "Server Error". There is no
  stack trace or debug page.
- A response that already sent its headers is ended as it is.

## Encryption

`bpl-laravel/encryption` provides Laravel's encrypter. A payload is
base64 of `{"iv":...,"value":...,"mac":...,"tag":...}`, Laravel's
envelope, so `encryptString` payloads and encrypted cookies are readable
by a PHP application with the same `APP_KEY`, and the reverse.

```bpl
import [Crypt], [Encrypter] from "bpl-laravel/encryption";

local secret: String = Crypt.encryptString("token");
local plain: String = Crypt.decryptString(secret.toString());

local encrypter: Encrypter = Encrypter.fromKey("base64:...", "AES-256-GCM");
local sealed: String = encrypter.encrypt("value"); # JSON-serialized, like encrypt()
```

- `Crypt` builds the encrypter from `APP_KEY` on each call. It also reads
  `APP_CIPHER` (default `AES-256-CBC`) and the comma-separated
  `APP_PREVIOUS_KEYS`.
- Supported ciphers are `AES-128-CBC`, `AES-256-CBC`, `AES-128-GCM` and
  `AES-256-GCM`. CBC payloads carry a hex HMAC-SHA256 MAC. GCM payloads carry
  the authentication tag.
- `encryptString` and `decryptString` work on the raw string. `encrypt` and
  `decrypt` serialize the value as JSON (`"value"`), as Laravel's Go and
  Rust ports do, not with PHP's `serialize`. `decrypt` throws `Only
serialized strings can be decrypted.` for anything but a JSON string.
- Previous keys can decrypt but are never used to encrypt, so keys can be
  rotated without breaking existing payloads.
- Failures throw Laravel's messages:
  - `The payload is invalid.`
  - `The MAC is invalid.`
  - `Could not decrypt the data.`
  - `No application encryption key has been specified.`
  - `Unsupported cipher or incorrect key length. ...`
- Plaintext containing a NUL byte cannot be returned as a BPL string and is
  rejected.
- `Encrypter.generateKey(cipher)` returns a new key in `APP_KEY` form.
- The ciphers come from [bpl-aes](../bpl-aes/README.md) (OpenSSL 3).
  `libcrypto.so.3` is loaded when an encrypter is created, so programs need
  no extra link flags. This module adds Laravel's key parsing, payload
  format, MAC, previous keys and cookie handling on top.

### Encrypted cookies

`EncryptCookies` is Laravel's cookie encryption middleware. Register it
before the session middleware, as in Laravel's `web` group:

```bpl
local encrypter: Encrypter = Encrypter.fromEnvironment();
local cookies: EncryptCookies = EncryptCookies.new(&encrypter);
cookies.except("theme"); # like encryptCookies(except: ['theme'])
routes.appendMiddleware(cookies.handle);
routes.appendMiddleware(store.handle);
```

- **Incoming cookies** are decrypted before later middleware and handlers
  read them with `Cookies.get`. A cookie is dropped when it does not
  decrypt, or when its name prefix shows it was issued under another name.
- **Outgoing cookies:** each `Set-Cookie` value is encrypted just before the
  headers are written. This covers cookies set by handlers, by the session,
  and on streamed responses.
- **PHP compatibility:** values carry Laravel's `CookieValuePrefix` (an
  HMAC-SHA1 of the cookie name) and are `rawurlencode`d as Symfony writes
  them. A PHP application with the same `APP_KEY` reads these cookies, and
  BPL reads PHP's, including cookies made with `APP_PREVIOUS_KEYS`.
- **Exceptions:** cookies being cleared (empty values) and excepted names are
  sent as set.
- **Restrictions:** a decrypted value must consist of cookie octets, which
  bpl-express requires. The middleware borrows the encrypter and the
  excepted names, and must outlive the application.

## Hashing

`Hash` and `Hasher` from `bpl-laravel/hashing` are Laravel's Hash facade
with `BcryptHasher`, `ArgonHasher` and `Argon2IdHasher`. Hashes are the
strings PHP's `password_hash` writes, so a Laravel database's passwords
verify unchanged: `$2y$` bcrypt from [bpl-bcrypt](../bpl-bcrypt/README.md)
(libxcrypt) and `$argon2i$`/`$argon2id$` from
[bpl-argon2](../bpl-argon2/README.md) (libsodium), each loaded on first use.
This module adds Laravel's drivers, configuration, PHP's option checks and
messages, and `password_get_info`. Programs that only need hashes can use
those packages directly.

```bpl
local hashed: String = Hash.make("secret");
if (Hash.check("secret", hashed.data) && Hash.needsRehash(hashed.data)) {
    # Store a new Hash.make() of the password.
}
```

- The facade reads `hashing.driver` (`bcrypt`, `argon` or `argon2id`),
  `hashing.bcrypt.rounds` (12), `hashing.bcrypt.verify` (true),
  `hashing.bcrypt.limit`, and `hashing.argon.memory`, `time`, `threads`
  and `verify` from the bound configuration, or `HASH_DRIVER`,
  `BCRYPT_ROUNDS`, `HASH_VERIFY`, `BCRYPT_LIMIT`, `ARGON_MEMORY`,
  `ARGON_TIME` and `ARGON_THREADS`. Missing Argon options fall back to
  `ArgonHasher`'s own defaults (1024 KiB, time 2, 2 threads), while the
  default configuration sets 65536, 4 and 1. Other drivers throw
  `Driver [x] not supported.`
- `Hasher.fromConfig()` returns the configured hasher;
  `Hasher.bcrypt(rounds)`, `Hasher.argon(memory, time, threads)` and
  `Hasher.argon2id(memory, time, threads)` make one without the
  algorithm check. `setRounds`, `setMemory`, `setTime` and `setThreads`
  change the options.
- `make` hashes with a random salt. For bcrypt, a value longer than the
  limit throws `Value is too long to hash. Value must be less than N
bytes.`, and a cost outside 4 to 31 throws `Bcrypt hashing not
supported.`
- The Argon2 drivers behave like PHP's sodium-backed `password_hash`
  (PHP built without libargon2). A memory cost under 8 KiB throws `Memory
cost is outside of allowed memory range`, a time cost under 1 throws
  `Time cost is outside of allowed time range`, and any thread count
  other than 1 throws `A thread value other than 1 is not supported by
this implementation`. Argon2i needs a time cost of at least 3; below
  that, or without libsodium, `make` throws `Argon2 hashing not
supported.`
- `check` returns false for an empty hash. With verify on, a hash of
  another algorithm throws `This password does not use the Bcrypt
algorithm.` (or `Argon2i`, `Argon2id`). Otherwise it runs
  `password_verify`: Argon2 hashes are checked with
  `crypto_pwhash_str_verify`, and anything else with `crypt(3)` under any
  scheme libcrypt knows, compared in constant time. `Hash.verify` is
  `password_verify` itself.
- `info` is `password_get_info`, which identifies the hash by the name
  between its first two `$` signs. It returns `algo` `"2y"`, `algoName`
  `"bcrypt"` and the `cost` for a 60-character `$2y$` hash. For
  `$argon2i$` or `$argon2id$` hashes, `algo` and `algoName` are the
  algorithm and `memoryCost`, `timeCost` and `threads` are parsed from
  the hash, defaulting to 65536, 4 and 1 as PHP's `sscanf` does. Anything
  else has a null `algo` and `"unknown"`. Fields that do not apply are
  -1.
- `needsRehash` is true for another algorithm or other options.
  `verifyConfiguration` checks the algorithm and that the cost (or
  memory, time and threads) does not exceed the hasher's. `isHashed`
  follows Laravel.

## Password reset

`PasswordBroker<TUser>` from `bpl-laravel/passwords` is Laravel's
`PasswordBroker` with its `DatabaseTokenRepository`. Reset tokens live in
the `password_reset_tokens` table (`email`, `token`, `created_at`).

```bpl
local broker: PasswordBroker<User> = PasswordBroker<User>.new(&db, findUser, userEmail, releaseUser);
local sent: string = broker.sendResetLink(email, sendResetNotification);
local done: string = broker.reset(email, token, password, savePassword);
```

- `new(db, retrieve, email, release)` borrows the database. `retrieve`
  finds a user by email (`retrieveByCredentials`), `email` reads
  `getEmailForPasswordReset()`, and `release` frees a retrieved user.
- Settings come from `auth.passwords.users.table` (or
  `AUTH_PASSWORD_RESET_TOKEN_TABLE`), `expire` (60 minutes), `throttle`
  (60 seconds), `app.key` and `auth.timebox_duration` (200000
  microseconds). `setExpire`, `setThrottle`, `setTimebox` and `useClock`
  override them.
- A token is `hash_hmac('sha256', Str::random(40), $key)`. The key is
  `app.key`, base64-decoded when it starts with `base64:`. `createToken`
  deletes the user's earlier tokens and stores `Hash.make(token)` with a
  UTC `Y-m-d H:i:s` `created_at`. It returns the plain token.
- `tokenExists` needs a stored token that has not expired and whose hash
  checks. A token is valid through the expiry second itself, as Carbon's
  `isPast()` decides. `recentlyCreatedToken` is true inside the throttle
  window, never when throttle is 0. `deleteToken` and `deleteExpired`
  follow the repository.
- `sendResetLink(email, send)` returns `passwords.user` when no user
  matches and `passwords.throttled` inside the throttle window.
  Otherwise it creates a token, passes it to `send` (the user's
  `sendPasswordResetNotification`), and returns `passwords.sent`. A
  throwing `send` leaves the token stored, as in Laravel.
- `reset(email, token, password, apply)` returns `passwords.user` or
  `passwords.token` when validation fails. Otherwise `apply` receives the
  user and the new password, the token is deleted, and the result is
  `passwords.reset`. The status keys translate through
  `lang/en/passwords.php`; see `lang:publish`.
- Both calls take at least the timebox, as Laravel's `Timebox` does. A
  successful reset returns early.
- `register(&console)` adds `auth:clear-resets`, which deletes expired
  tokens and prints `Expired password reset tokens cleared successfully.`
- `ResetPassword.notification(url, expireMinutes)` builds the
  `ResetPassword` notification's mail message: the subject `Reset your
password`, the request line, a `Reset Password` action to `url`, the
  expiry line and the closing line. The application builds `url`, as
  `ResetPassword::createUrlUsing` or the `password.reset` route does.

## Email verification

`EmailVerification<TUser>` from `bpl-laravel/verification` is Laravel's
`MustVerifyEmail` flow: the `verified` middleware, the `VerifyEmail`
notification and the `EmailVerificationRequest`.

```bpl
local verification: EmailVerification<User> = EmailVerification<User>.new(&urls, guard.user, userKey, userEmail, hasVerifiedEmail, markEmailAsVerified, releaseUser);
app.aliasParameterizedMiddleware("signed", urls.validateSignature);
app.aliasParameterizedMiddleware("verified", verification.ensureVerified);
```

- `new(urls, user, key, email, verified, markVerified, release)` borrows
  the URL generator. `user` resolves the request's user, for example a
  `SessionGuard`'s bound `user`. The other callbacks are `getKey()`,
  `getEmailForVerification()`, `hasVerifiedEmail()`,
  `markEmailAsVerified()`, and a function that frees a resolved user.
- `ensureVerified` is `EnsureEmailIsVerified`. A guest or an unverified
  user gets a 403 `{"message":"Your email address is not verified."}`
  when the request expects JSON. Otherwise the middleware redirects to
  the `verification.notice` route, or the route named by `verified:name`,
  and stores `url.intended` as `Redirect::guest` does when a session is
  active.
- `verificationUrl(user)` is `VerifyEmail::verificationUrl`: the temporary
  signed `verification.verify` route with `id` (the key) and `hash` (the
  sha1 of the email). It lasts `auth.verification.expire` minutes (60);
  `setExpire` overrides that.
- `notification(user)` builds the `VerifyEmail` mail message: the subject
  `Verify Email Address`, the instruction line, the `Verify Email Address`
  action, and the closing line.
- `fulfill(req, res)` serves the `verification.verify` route, which
  should also use the `signed` middleware, as in Laravel. It authorizes
  the request: the route's `id` must equal the user's key and its `hash`
  the sha1 of the email, compared with `hash_equals`. A guest or a failed
  check gets the 403 `This action is unauthorized.` and false. Otherwise
  an unverified user is marked verified, `Verified<TUser>` is dispatched
  when `setDispatcher` set an event dispatcher, and true is returned so
  the route can redirect.
- `shouldSendNotification(user)` is the check that
  `SendEmailVerificationNotification` makes for a registered user.

## Application and routing

```bpl
import [Application], [RouteGroup], [Request], [Response] from "bpl-laravel";

frame showHealth(_req: *Request, res: *Response) {
    res.text("ok");
}

frame main() {
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    local web: RouteGroup = app.group("");
    web.get("/health", "health.show", showHealth);
    app.listen("127.0.0.1", 8080);
}
```

A group prefixes its registered route paths. Use `""` for the web root and a
prefix such as `"/api"` for a group. Within a group, the local route path
`"/"` maps to the group prefix itself. Call
`group.group("/v1", configure)` to register routes in a nested scope with the
combined prefix and inherited middleware. The callback borrows its child
group for the duration of the call.

Add composable route middleware with `group.appendMiddleware(handler)`.
Each handler takes `*Request`, `*Response`, and a `MiddlewareNext` callback.
A handler can call `next()` once, synchronously, or send its own response.
Work before `next()` runs outermost first. Work after `next()` runs in
reverse order. Headers must still be writable to change them after
`next()`, since bpl-express sends terminal responses immediately.

Register shared handlers with `app.aliasMiddleware("auth", guard.requireAuth)`
and compose aliases or previously registered groups with
`app.middlewareGroup("web", &members)`, where `members` is an
`Array<string>`. Assign either name with `group.withMiddleware("web")`.
Identical assignments run once, even if nested groups repeat them. By
default they run in the order first assigned. Use
`group.withoutMiddleware("auth")` to exclude an alias from
subsequent routes in that scope, or pass a group name to exclude all of its
aliases. Nest a group with an empty prefix to keep an exclusion local to a
single route. Application-wide hooks continue to run.

Use `app.aliasParameterizedMiddleware("role", requireRole)` for a handler
with a fourth argument of type `*MiddlewareArguments`. A route or named
group can use `"role:editor,publisher"`. Read the borrowed arguments with
`len()` and `get(index)`. Entries with identical arguments run once.
`withoutMiddleware("role:editor")` excludes that variant, and
`withoutMiddleware("role")` excludes every variant of the alias.

After registering aliases, call `app.middlewarePriority(&aliases)` to
supply their execution order for subsequent route registrations. The list
uses bare alias names and applies to all of their argument variants.
Middleware outside the list keeps its relative order.

Use `app.aliasTerminableMiddleware(name, handle, terminate)` to register
both phases of a named middleware. Use
`aliasParameterizedTerminableMiddleware` when the incoming handler takes
arguments, or `group.appendTerminableMiddleware(handle, terminate)` for
a handler attached directly to a route group. Termination callbacks receive
the request and response after the server finishes its final write attempt,
including streamed responses and error responses. Aliases and exclusions
apply to both phases. All terminators on the matched route run in middleware
order, including when a handler sends an early response.
`app.terminating(handler)` registers a global callback after the route
terminators. Keep any bound receiver alive for both phases.

`group.use(handler)` replaces the group's optional two-argument hook for
subsequent route registrations. Within each group it runs after that group's
composable middleware and before the child group or controller. A response
from that hook stops dispatch automatically. Each route records the
middleware present when it was registered. `app.middleware(handler)`
registers an application-wide hook. Use the group verb methods or
`group.on(method, path, name, handler)` to register routes. `group.query(...)`
registers an HTTP QUERY route, and `group.any(...)` registers every supported
verb.

An existing path requested with an unregistered method returns 405 with an
`Allow` header. Automatic OPTIONS returns an empty 200 response listing the
allowed verbs. An explicit OPTIONS handler takes precedence. GET also
advertises HEAD. A path with no matching route keeps the application's
configured not-found response.

Route names are optional, as in Laravel: pass `""` (or null) for an
unnamed route. A nonempty name must be unique, and a group's name prefix
applies only to named routes. Routes use whole-segment parameters such as
`"/notes/{note}"`. Literal segments use URL-unreserved characters. As in
Laravel's router, slashes around route URIs, group prefixes and resource
paths are trimmed and the parts joined with one `/`: `"notes"`, `"/notes"`
and `"/notes/"` are the same route, and an empty URI is the group's prefix
or `/`. A route with the same method and
shape as an earlier unconstrained route is rejected, even if the parameter
names differ, because the earlier route would always win. Otherwise
matching uses registration order, with explicit HEAD routes taking priority
over the GET fallback. Register specific paths before overlapping
parameterized paths.

### The current route

`currentRouteName(req)` is `Route::currentRouteName()`. It returns null
outside a route. `routeIs(req, "admin.*, profile")` is
`$request->routeIs(...)`: it takes comma-separated patterns where `*`
matches any characters, as `Str::is` does.

### Route name prefixes

`group.name("admin.")` is `Route::name('admin.')`. Later routes in the
group, and in groups nested inside it, get names that start with the
prefix. Nested prefixes combine, so `admin.` then `reports.` gives
`admin.reports.index`. Each route still needs its own name after the
prefix.

### Listing routes

`RouteCommands.new(&app.routes).register(&console)` adds Laravel's
`route:list`. It prints each route's methods (`GET|HEAD`, or `ANY` for
every verb), its URI without the leading slash, and its name, joined by
dots to the terminal width (`COLUMNS`, else 80). A
`Showing [N] routes` line follows. The options are:

- `--method=`, `--name=` and `--path=`, which match substrings, and
  `--except-path=a,b`;
- `--sort=` with `precedence`, `method`, `uri` (the default), `name` or
  `action`;
- `--reverse` (`-r`);
- `--json`, Laravel's JSON shape, with `action` "Closure", the route's
  named middleware, and a null `name` for unnamed routes (which print
  without a name and sort first by name).

An application without routes, or a filter that matches none, prints
Laravel's error and exits with 1. The Notes starter's `route:list` uses
it. Verbose middleware lines (`-v`) and domains are not listed.

### Redirect and fallback routes

`web.redirect("/here", "/there")` is `Route::redirect`. It answers every
verb on the path with a 302 and Symfony's RedirectResponse: a Location
header and the "Redirecting to" HTML page with the URL escaped.
`permanentRedirect` uses 301, and
`redirectWithStatus(path, destination, status)` takes any 3xx status. The
destination may use the route's parameters, such as `/old/{id}` to
`/new/{id}`. Values are encoded as route URLs are, and an absent optional
`{name?}` drops its segment. A required destination parameter that the
route lacks throws at registration. Laravel would only fail when the route
is requested. Redirect routes are unnamed, as in Laravel.

`web.fallback(handler)` is `Route::fallback`. It is a GET route on
`/{fallbackPlaceholder?}` under the group's prefix, with a `.*`
constraint, tried after every non-fallback route regardless of
registration order. Among fallbacks, the first registered wins, as in
Laravel, so register prefixed groups' fallbacks before the root one. The
route is unnamed, as in Laravel. As
in Laravel, a GET fallback makes other verbs on unknown paths answer 405.

### Optional parameters and defaults

A trailing `{name?}` segment is optional, as in Laravel. The route matches
with or without it. Several optional segments may follow each other, but
none may precede a required or literal segment, which throws `Optional
route parameters must be the last segments`. An absent optional parameter
is missing from `req.getParam`, unless `defaults(name, value)` supplies
it:

```bpl
web.get("/greet/{name?}", "greet", greet).defaults("name", "John");
web.get("/archive/{year?}/{month?}", "archive", archive).whereNumber("year").whereNumber("month");
web.get("/", "home", home).defaults("page", "home");
```

`defaults` is `Route::defaults`. It also works for parameters that are not
in the path. Constraints skip absent optional parameters. When generating
URLs, an omitted or empty optional parameter drops its segment:
`archive` with only `year` is `/archive/2024`, and with neither it is
`/archive`. `/spa/{any?}` with `where("any", ".*")` is Laravel's
single-page-application catch-all.

### Route constraints

The verb methods return a `RouteDefinition` for Laravel's fluent `where`
constraints:

```bpl
web.get("/users/{id}", "users.show", showUser).whereNumber("id");
web.get("/users/{name}", "users.byName", showByName).whereAlpha("name");
web.get("/files/{path}", "files.show", showFile).where("path", ".*");
web.get("/colors/{color}", "colors", showColor).whereIn("color", &colors);
```

`where(name, pattern)` takes a `std/regex.bpl` expression that the whole
percent-decoded parameter value must match. The shortcuts are
`whereNumber`, `whereAlpha`, `whereAlphaNumeric`, `whereUuid` and
`whereUlid`, which use Laravel's patterns. `whereIn(name, &values)` accepts
exactly one of an `Array<string>` of values, each matched literally. Laravel
joins the values into a regular expression without escaping them.

If any constraint fails, the route is skipped and later routes may match, so
`/users/42` and `/users/ada` above reach different controllers. Method
discovery for 405 responses and automatic OPTIONS also skips rejected routes.
A constraint that names a parameter the route does not have throws, where
Laravel would ignore it. An invalid pattern throws `Regex.compile`'s error.

A constraint that can match a value containing `/`, such as `.*`, turns the
route's last parameter into a catch-all when that parameter is the whole
final segment. `/files/{path}` then matches `/files/docs/2024/a.pdf` with
`path` = `docs/2024/a.pdf`. An empty catch-all value does not match.
`app.routes.url` and `UrlGenerator.route` keep the `/` separators in a
catch-all value and encode each segment. Only the last parameter can span
segments. In Laravel, any parameter can.

`app.pattern("id", "[0-9]+")` is `Route::pattern`. It constrains `{id}` in
every route registered afterwards. Within a group, `group.where(name,
pattern)` constrains that parameter in the group's later routes and nested
groups. A route's own `where` takes precedence over its innermost group's
constraint, which takes precedence over `app.pattern`. Constraints are
attached when a route is registered, so declare patterns first.

`app.routes.url("notes.show", &parameters)` returns a caller-owned `String`
that percent-encodes each parameter. Supply a `Map<string, string>` with
exactly the named parameters, or `nullptr` for a static route. Destroy the
returned string after using it. Route listings and the request state key
`route.name` expose the same registration names.

## Requests and trusted proxies

`RequestInfo` from `bpl-laravel/request` has Laravel's `$request`
methods for a bpl-express `Request`. `TrustProxies` configures the
trusted proxies, as `$middleware->trustProxies()` does.

```bpl
TrustProxies.at("10.0.0.0/8, 2001:db8::/32");
local ip: String = RequestInfo.ip(req);
local full: String = RequestInfo.fullUrl(req);
```

- `TrustProxies.at(list)` takes comma-separated addresses and CIDR ranges
  (IPv4 and IPv6). `*` trusts the connecting address, `**` every
  address, and `REMOTE_ADDR` and `PRIVATE_SUBNETS` follow Symfony.
  `withHeaders(bits)` limits the trusted `X-Forwarded-*` headers (`For`
  2, `Host` 4, `Proto` 8, `Port` 16, `Prefix` 32; the default 62 trusts
  them all). `reset()` trusts nothing, which is Laravel's default. The
  configuration is process-wide, like Symfony's static trusted proxies.
- `ips` and `ip` are `getClientIps`. Behind a trusted proxy,
  `X-Forwarded-For` and the connecting address are parsed, ports and IPv6
  brackets are stripped, invalid entries and trusted proxies are removed,
  and the result is reversed. When every entry is trusted, the first
  trusted one is returned. Otherwise the result is the connecting
  address.
- `isSecure` and `scheme` follow a trusted `X-Forwarded-Proto` (`https`,
  `on`, `ssl` or `1`). Without one the request is plain `http`.
- `host` is the trusted `X-Forwarded-Host` or the `Host` header,
  lowercase and without its port. A host with other characters throws
  `Invalid Host "..."`. `port`, `httpHost` and `schemeAndHttpHost`
  follow `X-Forwarded-Port` and the host's port. `baseUrl` is the trusted
  `X-Forwarded-Prefix` without trailing slashes.
- `root`, `url` and `fullUrl` build the URL as Laravel does. `fullUrl`
  appends `queryString`, Symfony's normalized query: decoded, the last
  repeated key wins, `k[]` keys are numbered, keys are sorted as `ksort`
  sorts them, and everything is re-encoded with `rawurlencode`.
- `path` (`/` for the root), `decodedPath`, `segments` and
  `segment(index, default)` follow Laravel. `pathIs(patterns)` is
  `$request->is()`, renamed because `is` is reserved; it and
  `fullUrlIs` take comma-separated `*` patterns.
- `ajax`, `pjax`, `prefetch`, `isJson`, `wantsJson`,
  `acceptsAnyContentType`, `expectsJson`, `bearerToken` and `userAgent`
  follow Laravel. The package's JSON responses (validation, auth,
  signed URLs, throttling, exceptions) decide with `expectsJson`.
- The URL generator's request root and the throttle's guest key
  (`|<ip>`) use these helpers, so they see the client through trusted
  proxies.

## URL generation and signed URLs

`UrlGenerator` from `bpl-laravel/url` is Laravel's URL generator for the
named routes it borrows. `UrlGenerator.fromEnvironment(&app.routes)`
takes the root from `APP_URL` (`http://localhost`) and the signing keys
from `APP_KEY` and the comma-separated `APP_PREVIOUS_KEYS`.
`UrlGenerator.new(&routes, root, key)` sets them directly.
`forceRootUrl(root)` changes the root, and `useRequestRoot(req)` takes it
from the request's `RequestInfo.root` (scheme, host, port and prefix,
through trusted proxies). Every URL it returns is a caller-owned `String`.

`route(name, &parameters, absolute)` is `route()`. It fills the path's
placeholders, and the other parameters become the query string, sorted
by key and encoded as `http_build_query` does with RFC 3986. A missing
placeholder throws `Missing required parameter for [Route: ...] [URI:
...] [Missing parameter: ...].`, and an unknown name throws `Route [name]
not defined.`. Both messages are heap strings for the caller to free.

`signedRoute(name, &parameters, expiresIn, absolute)` and
`temporarySignedRoute(name, seconds, &parameters, absolute)` append
Laravel's `signature`: the HMAC-SHA256 hex of the URL under the current
key, as configured (`base64:` prefix included). The URL includes any
`expires` timestamp, and parameters are sorted first, so a PHP
application with the same `APP_KEY` accepts the URL. `signature` and
`expires` are reserved parameter names.

- `hasValidSignature(req)` checks the request URL (`RequestInfo.root` and
  the path) against every key. It also checks that
  `expires` has not passed.
- `hasValidRelativeSignature(req)` checks only the path and query.
- `hasValidSignatureWhileIgnoring(req, &names, absolute)` leaves the
  named query parameters out.

Register the `signed` middleware with
`app.aliasParameterizedMiddleware("signed", urls.validateSignature)`.
`signed:relative` checks a relative signature, and other arguments name
query parameters to ignore, such as `signed:utm`. An invalid or expired
signature gets a 403 with `Invalid signature.`, as JSON when the client
prefers it. Behind a TLS proxy, trust the proxy (see Requests and
trusted proxies) so the request scheme is `https`, or use relative
signatures.

```bpl
local urls: UrlGenerator = UrlGenerator.fromEnvironment(&app.routes);
app.aliasParameterizedMiddleware("signed", urls.validateSignature);
local parameters: Map<string, string> = Map<string, string>.new();
parameters.set("user", "1");
local link: String = urls.temporarySignedRoute("unsubscribe", 3600, &parameters, true);
```

## Resource routes

Call `group.apiResource("/notes", "notes", "note", actions)` to register
`notes.index`, `notes.store`, `notes.show`, `notes.update`, and
`notes.destroy` from an `ApiResourceActions` value. The collection supports
GET and POST. The member path `/notes/{note}` supports GET, PUT, PATCH,
and DELETE. PUT and PATCH share the update action and route name.

For browser controllers, `group.resource(..., forms)` adds the
`/notes/create` and `/notes/{note}/edit` GET routes through a
`ResourceForms` value. The parameter is explicit, so the registered
path and model binding can use the same name. Resource registration
inherits the route group's middleware and rolls back the entire resource
if any route conflicts.

`group.pendingResource(path, name, parameter)` and
`group.pendingApiResource(...)` return a `PendingResource`, Laravel's
`PendingResourceRegistration`. Set handlers and options on it, then call
`register()`:

```bpl
local comments: PendingResource = routes.pendingResource("/photos/{photo}/comments", "photos.comments", "comment");
comments.actions(actions).forms(forms).except("create,edit").shallow().middlewareFor("store,update", "auth").register();
```

**Handlers.**

- `actions(api)` sets index, store, show, update and destroy.
  `forms(forms)` sets create and edit.
- `action("show", handler)` sets one action.
- Every action the registration selects must have a handler, otherwise
  `register()` throws.

**Selecting and naming routes.**

- `only("index,show")` and `except("destroy")` take Laravel's action
  names as a comma-separated list. An unknown name throws.
- `names("pics")` replaces the resource name in every route name.
  `name("show", "photos.view")` sets one full route name. The group's
  name prefix still applies to both.
- `shallow()` registers show, edit, update and destroy of a nested
  resource on the last path segment, as `/comments/{comment}` named
  `comments.show`. Index, create and store stay nested.

**Middleware and constraints.**

- `middleware(alias)` and `withoutMiddleware(alias)` apply to every
  route of the resource.
- `middlewareFor("store,update", alias)` and `withoutMiddlewareFor(...)`
  apply to the listed actions, after the resource middleware.
- `where(parameter, pattern)` constrains a parameter.
- Each list holds up to eight entries.

**Singletons.**

- `group.pendingSingleton("/profile", "profile")` is `Route::singleton`.
  It registers show and edit (GET) and update (PUT|PATCH) on the path
  itself.
- `creatable()` adds create, store and destroy. `destroyable()` adds
  destroy only.
- `group.pendingApiSingleton(...)` registers show and update.
  `creatable()` adds store and destroy.

**Verbs.** `app.routes.resourceVerbs("crear", "editar")` is
`Route::resourceVerbs`: resources registered afterwards use those create
and edit URI segments.

**Model binding.** `missing(handler)` is `->missing($callback)`: every
route of the resource answers with `handler` when a `ModelBinding`
finds no model. `withTrashed("show,edit")` lets the listed actions resolve
soft-deleted models. With an empty list it applies to show, edit and
update, as in Laravel. See
[Route model binding](#route-model-binding-and-form-requests).

**Open.** `scoped()`, `parameters()` and `Route::resources([...])` are not
implemented. Paths and parameters are explicit, so dotted resource names
do not generate nested paths.

Use `RouteMethods.one(method).with(other)` and `group.matchMethods(...)`
to register an individual route under several verbs. `RouteInfo.method`
is the primary verb and `RouteInfo.methods.includes(method)` checks each
registered verb.

## Route model binding and form requests

Use `ModelBinding<Model>.new("model", resolve, show, release)` to adapt a
controller that takes `*Model`, `*Request`, and `*Response` to a route
handler. The resolver receives the decoded `{model}` segment and returns
`Option<Model>`. A missing parameter or empty result returns 404 by default.
Set `binding.missing` to customize that response for every route using the
binding. A route's own `missing(handler)` (`Route::get(...)->missing(...)`,
also on resources) takes precedence. `binding.withTrashed(resolve)` adds the
resolver that includes soft-deleted models (`resolveSoftDeletableRouteBinding`).
Routes marked `withTrashed()` use it; other routes use the normal resolver.
A successful resolution
transfers ownership to the binding. The controller borrows the model, and
the release callback runs when the controller returns or throws.

Use `FormRequest<Input>.new(maxBytes, authorize, rules, store)` for typed JSON
writes. The authorization callback inspects the request. Pass `allowAnyone`
for a public action. After authorization, the form request checks the JSON
content type, enforces the byte limit, parses `Input`, and calls
`rules(input, validator)`. The controller runs only with valid input. Failed
authorization returns 403, unsupported media returns 415, oversized input
returns 413, malformed JSON returns 400, and validation failures return 422
with field errors. Parsed JSON input is released when the handler exits.

Call `formRequest.acceptForm(decode)` to also accept
`application/x-www-form-urlencoded`. The decoder takes a borrowed `*Form`
and returns a typed input value. Field strings remain valid through
validation and the action. The same authorization, byte limit, and rules
apply to both content types. A form request returns JSON field errors by
default. Use `onInvalidForm(handler)` to customize validation failures for
URL-encoded submissions.

`Application` resolves POST method overrides before matching a route. It
reads `X-HTTP-Method-Override` first, then the URL-encoded `_method` field,
then the query parameter. For example, a form can submit
`_method=PATCH&title=Edited` to a PATCH action. Overrides are
case-insensitive. GET, HEAD, CONNECT, and TRACE override targets are ignored.
`req.method` gives the effective verb, and `req.realMethod()` gives the
original verb.

Store each adapter in application services, then register its bound
`handle` method with the route group. The Notes provider wires these
adapters for `notes.show` and `notes.store`. Their lifetime follows the
same borrowing rules as other bound controllers.

## Validation

`bpl-laravel/validation` is Laravel's `Validator`. It checks rule strings
against JSON-shaped input and produces Laravel's English messages and
422 response:

```bpl
import [Request], [Response] from "bpl-laravel";
import [Validator] from "bpl-laravel/validation";
import [String] from "std/string.bpl";

frame store(req: *Request, res: *Response) {
    local v: Validator = Validator.fromRequest(req);
    local owner: *Validator = &v;
    defer owner.destroy();
    v.rule("title", "required|string|max:255").rule("tags", "array").rule("tags.*", "distinct|string").rule("publish_at", "nullable|date|after:today");
    if (v.fails()) {
        v.sendErrors(res);
        return;
    }
    local data: String = v.validatedJson();
    res.status(201).json(data.data);
    data.destroy();
}
```

**Input.** `Validator.fromRequest(req)` reads `$request->all()`. That is the
JSON body when the Content-Type is JSON. Otherwise it is the URL-encoded
or `multipart/form-data` body, except on GET and HEAD. Query keys the body
does not set are added.
Form and query strings are decoded as `parse_str()` does: `tags[]=a`
appends, `user[name]=x` nests, and `.` or a space in a base name becomes
`_`. The default `TrimStrings` and `ConvertEmptyStringsToNull` middleware
then apply. `password`, `password_confirmation` and `current_password` are
not trimmed. `Validator.make(&json)` copies a `JsonValue`, and
`Validator.fromJson(text)` parses text. `requestInput(req)` and
`parseQueryString(text)` are exported on their own.

**Uploaded files.** `fromRequest` adds the files of a multipart body
under their field names, using the same bracket rules: `photos[]` becomes
`photos.0`, `photos.1`. A file input left empty is null.
`withFile(attribute, clientName, clientType, &data, size)` adds one by
hand, like `UploadedFile::fake()`. The data holds the client name as a
placeholder at the file's path, so `validated()` reports that name.

- **Type rules:** `file` passes for uploaded files.
  - `mimes:jpg,png` compares the extension Symfony guesses from the
    content's sniffed MIME type, so MP3 audio is `mpga`. `jpg` and `jpeg`
    count as each other.
  - `mimetypes:image/png,text/*` compares the sniffed type, with family
    wildcards.
  - `image` is `mimes:jpg,jpeg,png,gif,bmp,webp`, plus `svg` with
    `image:allow_svg`.
  - `extensions:pdf` checks the client file name's extension.
  - These rules reject a client extension of `php`, `phtml`, `phar` and
    the like unless `php` is listed.
  - The sniffing follows finfo for common formats: JPEG, PNG, GIF, BMP,
    WebP, TIFF, ICO, HEIC, MP4, QuickTime, PDF, ZIP, gzip, 7z, RAR, MP3,
    Ogg, WebM, WAV, SVG, XML, HTML, RTF and plain text. Other content is
    `application/octet-stream`.
- **Sizes:** `size`, `min`, `max`, `between`, `gt`, `gte`, `lt` and `lte`
  measure files in kilobytes and use the `.file` messages.
- **`dimensions`:** checks `width`, `height`, `min_width`, `max_width`,
  `min_height`, `max_height`, `ratio`, `min_ratio` and `max_ratio`.
  - Sizes are read from PNG, GIF, JPEG, BMP and WebP headers, as
    `getimagesize()` does.
  - SVG always passes, and other files fail.
- **Other rules:** presence, prohibition and exclusion rules see an
  uploaded file as present. Other built-in rules such as `string` fail
  for a file, and the file rules fail for anything that is not a file.
  Extensions receive the placeholder.
- **Builders:** `Rule.file()` (`File::types()`) and `Rule.imageFile(allowSvg)`
  (`File::image()`) render Laravel's rule order with `toString()`:
  - `file`, then `mimetypes` for `types()` entries that contain `/` and
    `mimes` for the rest. A file must pass both when both are listed, as
    in Laravel.
  - Then `extensions` (lowercased) and one size rule: `min`, `max`,
    `between`, or `size` from `exactly`.
  - Then `image` and any `dimensions(&rule)` or `rules(text)` in order.
  - `minSize("1mb")` and `maxSize("10mb")` take `kb`, `mb`, `gb` and `tb`
    suffixes in powers of 1000, rounded. Any other text throws "Invalid
    file size suffix.".
  - `Rule.dimensions()` sets `width`, `height`, `minWidth`, `maxWidth`,
    `minHeight`, `maxHeight`, `ratio`, `minRatio`, `maxRatio` and
    `ratioBetween`. Setting one again replaces it in place.
- **Not supported:** `uploaded` failures (a parsed body has no upload
  errors), `File::defaults()`, and `email:dns`.

**Rules.**

- **Adding rules:** `rule(attribute, "a|b:param")` splits on `|`.
  `ruleList(attribute, &rules)` takes one rule per element, so a `regex`
  parameter may contain `|`. Attributes may use `*` wildcards.
- **Wildcard expansion:** wildcards expand over the data as Laravel's
  `ValidationData` does. Missing leaves become null, and expanded
  attributes run after the explicit ones.
- **Rule order:** rules run in order. Empty strings and missing keys only
  run implicit rules (`required*`, `present*`, `accepted*`, `missing*`,
  `filled`, ...).
- **Markers:** `sometimes` skips absent keys, `nullable` skips null values,
  and `bail` stops at the first failure. Exclusion rules drop the
  attribute from the data and from `validated()`.
- **Exclusion rules:** `exclude`, `exclude_if`, `exclude_unless`,
  `exclude_with` and `exclude_without`.
- **Supported rules:** `accepted(_if)`, `after(_or_equal)`, `alpha`,
  `alpha_dash`, `alpha_num`, `array`, `ascii`, `before(_or_equal)`,
  `between`, `boolean`, `confirmed`, `contains`, `date`, `date_equals`,
  `date_format`, `decimal`, `declined(_if)`, `different`, `digits`,
  `digits_between`, `distinct`, `doesnt_contain`, `doesnt_end_with`,
  `doesnt_start_with`, `email`, `ends_with`, `exists`, `filled`, `gt`,
  `gte`, `hex_color`, `in`, `in_array`, `in_array_keys`, `integer`, `ip`,
  `ipv4`, `ipv6`, `json`, `list`, `lowercase`, `lt`, `lte`, `mac_address`,
  `max`, `max_digits`, `min`, `min_digits`, `missing` (with `_if`,
  `_unless`, `_with` and `_with_all`), `multiple_of`, `not_in`,
  `not_regex`, `numeric`, `present` (with the same variants),
  `prohibited` (with `_if`, `_if_accepted`, `_if_declined` and `_unless`),
  `prohibits`, `regex`, `required` (with `_if`, `_if_accepted`,
  `_if_declined`, `_unless`, `_with`, `_with_all`, `_without` and
  `_without_all`), `required_array_keys`, `same`, `size`, `starts_with`,
  `string`, `timezone`, `unique`, `uppercase`, `url`, `ulid` and `uuid`.
- **Rule errors:** an unknown rule throws
  `Method Illuminate\Validation\Validator::validateX does not exist.` A
  rule given too few parameters throws Laravel's
  `requires at least N parameters`.

**Messages.**

- **Custom messages:** `message(key, text)` sets one for
  `"attribute.rule"`, `"rule"` or `"attribute"`. Keys may use `*`, and
  size rules accept `"max.string"`-style keys.
- **Display names:** `attribute(name, display)` renames `:attribute` and
  `:other`. `valueName(attribute, value, display)` renames a value in
  `:value`, `:values` and `:input`.
- **Placeholders:** messages fill `:attribute`, `:Attribute`,
  `:ATTRIBUTE`, `:input`, `:index`, `:position` (also `:second-index`
  and so on) and each rule's own placeholders.
- **Translations:** `useTranslator(&translator)` looks up
  `validation.custom.*`, `validation.<rule>` (`validation.max.string` for
  size rules), `validation.attributes.*` and `validation.values.*` before
  the built-in lines.
- **Results:** `errors()` returns the `MessageBag`, which provides `has`
  and `first` (both accept `*`), `get`, `count`, `all` and `toJson`.
  `errorsJson()`, `summary()` ("... (and 2 more errors)"),
  `exceptionJson()` and `sendErrors(res)` produce Laravel's
  ValidationException output. `failedRule(attribute, rule)` reports
  which rule failed.
- **Validated data:** `validated()` returns only attributes that have
  rules. An `array` or `list` with element rules keeps only the validated
  keys. `validatedJson()` encodes the result as `json_encode()` does.

**Rule details.**

- `timezone`, `timezone:europe` and `timezone:all_with_bc` list
  `DateTimeZone` groups. `timezone:per_country,US` filters by country.
- An unknown group throws `Undefined constant DateTimeZone::...`. A
  missing country throws PHP's `timezone_identifiers_list()` argument
  error.

**Rule builders.** `Rule` builds the texts Laravel's rule objects
produce:

```bpl
local roles: String = Rule.in(&allowed);
local email: DatabaseRule = Rule.unique("users", nullptr);
email.ignore(id).where("account_id", account).withoutTrashed();
local at: DateRule = Rule.date();
at.format("Y-m-d").afterToday();
v.ruleObject("role", roles.data).ruleObject("email", email.toString()).rule("starts_at", at.toString());
```

- **Adding rule texts:** `ruleObject(attribute, text)` adds one rule
  whole, so quoted values may contain `|`.
- **List rules:** `Rule.in(&values)` and `Rule.notIn(&values)` quote
  each value, and return a `String` the caller destroys.
- **Conditional rules:** `Rule.requiredIf(condition)`,
  `Rule.prohibitedIf` and `Rule.excludeIf` return the rule or an empty
  text that adds nothing.
- **Database rules:** `Rule.unique(table, column)` and
  `Rule.exists(table, column)` return a `DatabaseRule`. A null column
  uses the attribute's name.
- **DatabaseRule methods:** `ignore(id)`, `ignoreUsing(id, idColumn)`,
  `where`, `whereNot`, `whereNull`, `whereNotNull`, `withoutTrashed` and
  `onlyTrashed`. `toString()` gives `unique:...` or `exists:...` as
  Laravel writes them, with `addslashes` on the ignored id.
- **Date rules:** `Rule.date()` returns a `DateRule`, with `format`,
  `before`, `after`, `beforeOrEqual`, `afterOrEqual`, `beforeToday`,
  `afterToday`, `todayOrBefore`, `todayOrAfter`, `between` and
  `betweenOrEqual`.
- **Numeric rules:** `Rule.numeric()` returns a `NumericRule`, with
  `integer`, `min`, `max`, `between`, `exactly`, `multipleOf`, `decimal`,
  digit counts and field comparisons. Numbers are `double`, so pass
  `3.0`.
- **Combined rules:** a `DateRule` or `NumericRule` text holds several
  `|` rules, so pass it to `rule`. Destroy builders when done; a
  `toString()` result is borrowed until the builder changes.
- **Parameter quoting:** parameters are split as
  `str_getcsv($text, escape: '\\')` splits them, so inside quotes `\"`
  does not end a value.

**Password rules.** `rulePassword(attribute, Password.min(8).letters().mixedCase().numbers().symbols())`
adds Laravel's `Password` rule object. `max(size)` and
`rules("not_in:...")` add more rules.

- It runs an inner validator over the same data, custom messages and
  attributes with `string|min|max` and the extra rules.
- It then adds `password.mixed`, `password.letters`, `password.symbols`
  and `password.numbers` failures in that order. The mixed-case check
  needs both cases on one line.
- A custom message for the attribute and
  `Illuminate\Validation\Rules\Password` (or the attribute alone)
  replaces all of its messages.
- `uncompromised(threshold)` runs after the other checks pass. It asks
  the verifier given to `useUncompromisedVerifier(verify)`, and fails
  with "The given :attribute has appeared in a data leak. Please choose
  a different :attribute." when the password was seen in more than
  `threshold` leaks. Without a verifier it throws.
  - `NotPwnedVerifier.new(&http)` from `bpl-laravel/http` is Laravel's
    verifier. Pass its bound `verify`.
  - It requests `https://api.pwnedpasswords.com/range/<prefix>` with
    `Add-Padding: true` and a 30 second timeout. The prefix is the first
    five hex digits of the uppercase SHA-1.
  - It compares the listed suffixes and counts. An empty password fails,
    and an unreachable or failing service passes.
- `Password.useDefaults(rule)` is `Password::defaults($rule)`.
  `Password.defaults()` returns that rule or `Password.min(8)`, and
  `forgetDefaults()` clears it.

**Rule objects.** These rules are objects in Laravel, so each has its own
`Validator` method (import `EnumRule` and `AnyOf` from
`bpl-laravel/validation` too) and runs where it was added in the rule order. A custom
message keyed by the attribute and the rule class (for example
`status.Illuminate\Validation\Rules\Enum`) replaces the default.
`failedRule(attribute, "enum")`, `"anyof"` and `"can"` report them.

```bpl
enum Status {
    Draft,
    Published,
}

local status: EnumRule = Rule.enumOf<Status>();
v.ruleEnum("status", &status);

local contact: AnyOf = Rule.anyOf();
contact.rules("required|string|email").fields(&phoneFields);
v.ruleAnyOf("contact", &contact);

v.useGate(gate).ruleCan("role", "assign-role", &arguments);
v.useCurrentPassword(checkPassword).rule("password", "required|current_password");
```

- **`Rule.enumOf<T>()`** (`Rule::enum`) accepts the variant names of the BPL
  enum `T`, like a string-backed enum whose values are the names.
  `only(&names)` and `except(&names)` narrow the cases. Scalars are
  compared by their string form, and null and arrays fail. The message is
  "The selected :attribute is invalid.".
- **`Rule.anyOf()`** (`Rule::anyOf`) passes when any alternative passes.
  `rules(text)` adds rules for the value, and `fields(&pairs)` adds
  `[field, rules, ...]` for an object value. As in Laravel, each
  alternative runs in a fresh validator. An object value is the data and
  any other value is `[$value]`, with plain rules applied to key 0. So an
  object passes a plain alternative unless its rules are implicit; start
  plain alternatives with `required`. The inner validators share the
  presence verifier, gate, password check, translator and extensions. The
  message is "The :attribute field is invalid.".
- **`ruleCan(attribute, ability, &arguments)`** (`Rule::can`) asks the gate
  given to `useGate(allows)`, which receives the ability, the arguments
  and the value. The message is "The :attribute field contains an
  unauthorized value.". Without a gate it throws.
- **`current_password[:guard]`** calls the check given to
  `useCurrentPassword(check)` with the guard (`nullptr` for the default)
  and the value's string form. The check should return false when no
  user is authenticated, and compare the hash, for example with
  `AuthCrypto` from `bpl-auth`. Arrays fail, and the rule throws without a
  check. The message is "The password is incorrect.".
- **`encoding:<name>`** follows `mb_check_encoding` for `UTF-8` (no
  overlong forms, surrogates or values past U+10FFFF), `ASCII`,
  `ISO-8859-1`, `8bit` and `pass`, checking every key and value of
  arrays. Other mbstring encodings throw as unsupported. Names mbstring
  does not know throw Laravel's "is not a valid encoding." error.

**Extending.** `extend(name, check, message)` and
`extendImplicit(name, check, message)` add named rules. Each check receives
the attribute, the value and the parameters. `ruleUsing(attribute, check)`
adds a closure rule that returns `nullptr` to pass or a failure message.
`sometimesWhen(attribute, rules, condition)` adds rules when the condition
holds for the data. `after(hook)` runs after the rules, and the hook may
call `addError`. `stopOnFirstFailure()` stops after the first failing
attribute. `exists` and `unique` call the counter given to
`usePresenceVerifier(count)` with a `PresenceQuery`. The query carries the
table, column and value, the ignored id for `unique:table,column,id,idColumn`,
the distinct values for an array, and any extra column/value conditions.
Without a verifier these rules throw `Presence verifier has not been set.`

`DatabasePresenceVerifier` from `bpl-laravel/presence` is Laravel's
database verifier for a borrowed SQLite connection:

```bpl
local presence: DatabasePresenceVerifier = DatabasePresenceVerifier.new(&db);
v.usePresenceVerifier(presence.count).rule("email", "required|email|unique:users,email").rule("team_id", "exists:teams,id");
```

It runs Laravel's `getCount` and `getMultiCount` queries:

- `exists` counts matching rows. For an array value it counts distinct
  matches.
- `unique` excludes the ignored id, using the `id` column unless another
  is named.
- Extra conditions are `NULL`, `NOT_NULL`, `!value` or a value.
  Identifiers are quoted, so `main.users` names a schema-qualified table.
- A missing table or column throws when the statement is prepared.

**Limits.**

- **Dates:** dates are parsed in UTC. Supported forms are ISO dates and
  times with zones, `Y/m/d`, `m/d/Y`, `d-m-Y`, `d.m.Y`, English month
  names, `@timestamp`, `now`, `today`, `tomorrow`, `yesterday`, `noon`,
  and relative offsets (`+1 week`, `next month`, `3 days ago`).
  Impossible dates are rejected rather than rolled over. `date_format`
  supports `d j m n M F Y y H G h g i s v u A a P O p U`.
- **Regular expressions:** `regex` patterns run on `std/regex`. The `i`,
  `x`, `u` and `D` modifiers work. Lookaround, backreferences, `\b`, `\p`
  and named groups throw.
- **Letters and case:** outside ASCII, letter classes and case checks
  approximate Unicode. Case checks cover Latin-1, Latin Extended-A, Greek
  and Cyrillic.
- **Email modes:** `email:dns` and `email:spoof` throw.
- **Time zones:** `timezone` uses the system tz database. Its
  `zone.tab` gives the canonical names and countries that PHP's
  `timezone_identifiers_list()` returns, so the PHP release's database
  may differ slightly.
- **Not implemented:** encodings other than UTF-8, ASCII and ISO-8859-1.

## SQLite sessions and flash data

Import `SessionStore`, `Session`, and `session` from `bpl-laravel/session`.
Link SQLite 3.35 or newer and call `SessionStore.install(&db)` during database
setup. Keep a `SessionStore.new(&db, "laravel_session", 7200, secure)` value in
application services and register its bound `handle` with
`group.appendMiddleware(store.handle)`. Use `secure = true` for HTTPS.
The cookie defaults to HttpOnly, SameSite=Lax, and a path of `/`.

Sessions live in Laravel's `sessions` table: `id`, `user_id`,
`ip_address`, `user_agent`, `payload` and `last_activity`.
`SessionStore.install(&db)` creates it with Laravel's indexes. The ID
column holds a digest of the cookie's random token. As in Laravel's Go
and Rust ports, the payload is JSON, not PHP `serialize()` output, so
PHP Laravel cannot read these sessions. `user_id` comes from the session
guard's `_auth.<guard>` value. The user agent is cut to 500 characters,
as in Laravel.

A controller calls `session(req)` to borrow the current session.
`put(key, value)` stores a string at a dotted key (`cart.items`) and
`get(key)` returns an owned `Option<String>`. A non-string value comes
back as its JSON text. `has(key)`, `exists(key)` and `all()` work as in
Laravel. `forget(key)`, `pull(key)` and `flush()` remove data. The
middleware loads the payload when it opens the session. It saves the
payload just before the response headers go out, or when the request
ends. An idle session expires after the configured lifetime. Call
`store.prune()` from an application command or scheduler to delete
expired rows, as Laravel's session garbage collection does.

`flash(key, value)` makes the value available immediately and to the next
request using that session. `now(key, value)` keeps it for the current
request. `keep(key)` extends a selected flash value by one request, and
`reflash()` extends all current flash values. Flash keys are tracked
under `_flash.new` and `_flash.old` and age when the session is saved,
as in Laravel. Use these APIs
before returning a redirect to carry status messages to the destination.

Call `session(req).regenerate()` after verifying credentials and before
sending the response. It keeps session values and pending flash data,
replaces the cookie and CSRF token, and deletes the previous session ID,
as Laravel's `regenerate(true)` does. `migrate(destroy)` is
`Store::migrate`: it moves the data and CSRF token to a new ID and
deletes the old session only when `destroy` is true. Otherwise the old
cookie stays valid, as after Laravel's `regenerate()` without arguments,
which is `migrate(false)` followed by `regenerateToken()`.
Call `session(req).invalidate()` to replace the cookie and clear all data
from the session, including the CSRF token. Use `regenerateToken()` to
issue a fresh form token after invalidating a session or to refresh the
token independently of the cookie. ID changes keep any other cookies
queued on the response. If deleting the old session fails, the session
keeps its ID and data.

## Browser form protection and validation redirects

Register `group.appendMiddleware(verifyCsrf)` after
`group.appendMiddleware(store.handle)` and before declaring the protected
routes. Import `verifyCsrf` and `csrfToken` from `bpl-laravel/session`.
Call `csrfToken(req)` in the form page handler, release the returned
`String` after rendering, and submit its value as the hidden `_token`
field in a URL-encoded form. JavaScript can send the same token in the
`X-CSRF-TOKEN` header. GET, HEAD, and OPTIONS pass through. A write with a
missing or mismatched token throws Laravel's `CSRF token mismatch.`, which
renders as HTTP 419 ("Page Expired" with the exception handler). This
includes POST submissions that override the method.

`PreventRequestForgery` is the full Laravel 13 middleware;
`VerifyCsrfToken` remains as its deprecated alias. Create it with
`PreventRequestForgery.new(&encrypter, &store)` and register
`csrf.handle` in place of `verifyCsrf`. The origin checks and exclusions
below apply to both middlewares.

- **Origin verification:** a write whose `Sec-Fetch-Site` header is
  `same-origin` passes without a token, since browsers send that header
  and scripts cannot forge it. `PreventRequestForgery.allowSameSite(true)`
  also accepts `same-site` requests from sibling subdomains.
- **Origin only:** `PreventRequestForgery.useOriginOnly(true)` relies on
  the header alone. Other writes throw `Origin mismatch.` (HTTP 403), and
  no XSRF-TOKEN cookie is sent.
- **Exclusions:** `PreventRequestForgery.except("stripe/*")` skips
  verification for paths or full URLs matching the pattern, as
  `$middleware->preventRequestForgery(except: [...])` does. Slashes around
  a pattern are trimmed, and `*` is a wildcard.
- **Order:** reading verbs, HTTP tests, exclusions, the origin check, then
  the token. `PreventRequestForgery.flushState()` clears the exclusions and
  both origin options, which are global like Laravel's static properties.
- **HTTP tests:** as Laravel skips the check while running unit tests,
  `TestClient` requests pass when `APP_ENV` (or `app.env`) is `testing`.
- **XSRF-TOKEN cookie:** every response handled after the check gets an
  `XSRF-TOKEN` cookie holding the session token. Scripts can read it (it is
  not `HttpOnly`), and it lasts as long as the session.
- **Encryption:** with `EncryptCookies` registered before the session, as in
  Laravel's `web` group, the cookie is encrypted. Axios and similar clients
  copy it back as `X-XSRF-TOKEN`. The middleware decrypts that header and
  strips the 41-character cookie prefix, as Laravel does.
- **Token at write time:** the cookie is added as the headers are written,
  so a token regenerated by the handler is the one sent.
- **Opting out:** `csrf.withoutCookie()` disables the cookie, like
  `$addHttpCookie = false`.

For browser validation, keep a `ValidationRedirect.new("/form", fields)`
adapter beside the form request and register
`formRequest.onInvalidForm(adapter.handle)`. Pass a local destination
and a pointer to an `Array<string>` of field names to save as old input.
Pass `nullptr` to flash errors alone. Keep the adapter and any borrowed
field names alive while serving routes. The adapter returns HTTP 302
and flashes the JSON field errors as `session(req).get("errors")`.
Read selected fields with `oldInput(req, "field")`. Both lookups return
owned optional strings. Requests that prefer JSON over HTML receive
HTTP 422 without flashing validation data.

Use `ValidationRedirect.back("/form", fields)` to return to the previous
page with `/form` as the fallback. A local Referer or an absolute Referer
matching the connection's scheme, request host, and effective port takes
precedence over the session's previous page. Returned locations are local
paths. Session middleware records matched GET requests with their original
encoded query strings. It skips AJAX, prefetch, and precognitive requests.
Use `redirectBack(req, res, "/")` from any controller, or
`previousUrl(req, res, "/")` for an owned copy of the destination.

## Session authentication

Import `UserProvider<User, Credentials>`, `SessionGuard<User, Credentials>`,
and `redirectIntended` from `bpl-laravel/auth`. Supply four callbacks to
`UserProvider.new`. The `authenticate` callback verifies the application's typed
credentials and returns an owned user on success. The `retrieve` callback
loads an eligible user by identifier. The `identify` callback borrows an
identifier from a user, and `release` destroys a returned user. Applications
can use `AuthCrypto` from the optional `bpl-auth` package to verify password
hashes.

Keep a `SessionGuard<User, Credentials>.new("web", "/login", provider)` in
application services and destroy it at shutdown. Separate guard names have
separate session identities. Register the session middleware first, CSRF
middleware on browser form routes, and `guard.requireAuth` on the protected
routes. Guests requesting JSON receive 401. Browser guests are redirected
to the login page, with their intended destination kept in the session.

Call `guard.attempt(req, credentials, remember)` from a login action
(`Auth::attempt($credentials, $remember)`; `guard.login(req, &user,
remember)` logs a user in directly). Successful authentication rotates the
session ID and stores the user's identifier.
Use `redirectIntended(req, res, "/")` to consume the saved destination and
redirect. `guard.user(req)` returns an owned optional user resolved through
the provider, and `guard.id(req)` (`Auth::id()`) returns the stored
identifier without loading the user. `guard.check(req)` and
`guard.guest(req)` return booleans. For logout, call `guard.logout(req)`, then `session(req).invalidate()`
and `session(req).regenerateToken()` to clear the browser session and
establish a new token. Apply `verifyCsrf` to login and logout writes.

### Remembering users

"Remember me" needs a `remember_token` column and three more provider
callbacks, Laravel's `retrieveByToken`, `getRememberToken` and
`updateRememberToken`:

```bpl
provider.rememberUsing(users.retrieveByToken, rememberTokenOf, users.updateRememberToken);
local guard: SessionGuard<User, Credentials> = SessionGuard<User, Credentials>.new("web", "/login", provider);
guard.attempt(req, &credentials, true);
```

- **Logging in:** with `remember`, a user without a token gets a random
  60-character one. The response carries Laravel's
  `remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d` cookie
  (`remember_{guard}_{sha1(SessionGuard::class)}`, `getRecallerName()`)
  holding `id|token|`, for 576000 minutes (`setRememberDuration`).
- **Encryption:** register `EncryptCookies`, as Laravel's web group does,
  so the cookie is encrypted. `rememberCookie(&options)` sets its path,
  domain, Secure and SameSite flags.
- **Returning:** when the session has no user, `guard.user(req)` (and
  `check` and `requireAuth`) read the cookie. They log in the user whose id
  and token match, rotating the session, and `guard.viaRemember(req)` is
  then true for that request.
- **Logging out:** `guard.logout(req)` expires the cookie and gives a user
  with a token a new one, so other remembered devices are signed out too.
- The recaller's third segment (the password hash in Laravel, read only by
  `AuthenticateSession`) is left empty.

### Authentication events

Give the guard an event dispatcher with `guard.setDispatcher(&events)`.
It dispatches Laravel's `Illuminate\Auth\Events` as typed events
exported by `bpl-laravel/auth`. Each event carries the guard's name, and
the user or credentials it carries are borrowed for the dispatch:

| Event                      | When                                                     |
| -------------------------- | -------------------------------------------------------- |
| `Attempting<TCredentials>` | `attempt` starts (credentials, remember)                 |
| `Validated<TUser>`         | the credentials matched a user                           |
| `Failed<TCredentials>`     | the credentials did not match                            |
| `Login<TUser>`             | `login`, or a user restored from the remember cookie     |
| `Authenticated<TUser>`     | a user is first resolved in a request (once per request) |
| `Logout<TUser>`            | `logout`; `user` is `nullptr` when nobody was logged in  |

```bpl
events.listen<Login<User>>(recordLastLogin);
guard.setDispatcher(&events);
```

## Gates and model policies

Import `Authorization`, `Gate<Actor, Resource>`, and
`GateCheck<Actor, Resource>` from `bpl-laravel/authorization`. Create a gate
for the actor and resource types and keep it alive while serving its routes.
Register named abilities with `gate.define("update", policy.update)`.
A policy can group related bound methods for one resource. Each callback
receives borrowed pointers and returns `Authorization.allow()`,
`Authorization.deny(message)`, or `Authorization.denyAsNotFound()`.
Use `denyWithStatus(status, message)` for another HTTP 4xx response.

`inspect` returns the full decision. `allows` and `denies` return booleans.
Register hooks with `before` and `after` for authenticated actors. The first
before hook that returns a decision takes precedence over the ability.
After hooks see the result and can supply a decision when the ability
or before hooks supplied none. Use `defineForGuests` to register an ability
that accepts a null actor.

Create a `GateCheck` with the gate, ability name, actor resolver, and
release callback. A session guard's bound `user` method can resolve the
actor. Use `binding.can(check.authorize)` on a `ModelBinding` to check
the resolved resource before the controller runs. For an ability such as
creating a resource, attach `check.handle` as middleware. That check
passes a null resource. The adapter writes a JSON denial with the
decision's status and message.

## SQLite models and the query builder

Import `ModelQuery<T>`, `ModelPage<T>`, `ModelCollection<T>`, `SqlRow`, and
`SqlValue` from `bpl-laravel/sqlite` and link SQLite when building. Construct
a query with a connection, table name, comma-separated projection such as
`"id,title"`, row decoder, and model release callback. Projection order
matches the decoder's column indices. Query identifiers accept letters,
digits, and underscores, optionally qualified with a table as
`table.column`. The query borrows names, text values, and
`whereIn` lists until execution. Every value is a bound SQLite parameter.

`where(column, value)` adds an equality filter, and `SqlValue.Null` matches
SQL NULL. `where(column, operator, value)` accepts `=`, `!=`, `<>`, `<`,
`<=`, `>`, `>=`, `like`, and `not like`. Comparing with `SqlValue.Null`
using `=` or `!=` becomes `IS NULL` or `IS NOT NULL`. `orWhere` has the same
two forms. Filters are joined in the order written with SQL's usual
precedence, so AND binds tighter than OR. `whereNull`, `whereNotNull`,
`whereIn(column, &values)`, and `whereNotIn` complete the filters, each
with an `or` form such as `orWhereNull`. An empty `whereIn` list matches no
rows. `whereBetween(column, low, high)`, `whereNotBetween`, and
`orWhereBetween` test ranges, and `whereColumn(first, operator, second)`
compares two columns.

Pass a callback to group filters in parentheses, as Laravel's
`where(function ($query) { ... })` does:

```bpl
frame popular(query: *ModelQuery<Post>) {
    query.where("votes", ">=", SqlValue.Integer(10)).orWhere("featured", SqlValue.Integer(1));
}

query.where("user_id", SqlValue.Integer(id)).where(popular);
# WHERE user_id IS ? AND (votes >= ? OR featured IS ?)
```

`where(callback)`, `orWhere(callback)`, `whereNot(callback)`, and
`orWhereNot(callback)` add groups; a group with no filters is omitted.

### Joins

`join(table, first, operator, second)`, `leftJoin`, and `rightJoin` add a
joined table, and `crossJoin(table)` adds one without a condition. The
table may carry an alias, as in `"users as u"`. Name joined columns as
`table.column` anywhere a column is accepted; an unqualified column always
names the model's own table, so the projection and the decoder keep their
meaning. Pass a `Lambda<void>(*JoinClause)` instead of the columns to build
the ON clause, as Laravel's `join($table, function ($join) { ... })`:

```bpl
frame activeAuthors(join: *JoinClause) {
    join.on("users.id", "=", "posts.user_id").where("users.active", "=", SqlValue.Integer(1));
}

posts.join("users", activeAuthors).where("users.name", SqlValue.Text("ada"));
# SELECT "posts"."id","posts"."title" FROM "posts"
#   INNER JOIN "users" ON "users"."id" = "posts"."user_id" AND "users"."active" = ?
#   WHERE "users"."name" IS ?
```

`JoinClause` has `on`, `orOn`, `where`, `orWhere`, `whereNull`, and
`whereNotNull`; ON values bind before the WHERE values. A join can repeat
model rows, so `distinct()` selects distinct rows and makes `count()` count
them. `pluckText("users.name")` reads a joined column. Updates, deletes,
and increments reject queries with joins.

`orderBy(column, descending)` adds a sort key; call it again for secondary
keys. `latest(column)` and `oldest(column)` are shorthands. `limit`/`take`
and `offset`/`skip` bound `get()`. Reads:

- `first()` returns an owned optional model.
- `get()` returns a `ModelCollection<T>` that owns its models. Read them
  with `len()` and `getRef(index)`.
- `count()` and `exists()` ignore order, limit, and offset, as do
  `sum(column)`, which returns 0 without rows, and `avg`, `min`, and
  `max`, which return `None` without rows.
- `find(id)` and `findOrFail(id)` read by the `id` column, and
  `firstOrFail()` reads the first row. The `OrFail` forms throw
  "No query results for model".
- `pluckText(column)` and `pluckInt(column)` return one column of every
  matching row, honoring order and limits; `valueText(column)` and
  `valueInt(column)` read it from the first row.
- `chunk(size, callback)` passes ordered `ModelCollection<T>` chunks to a
  `Lambda<bool>(*ModelCollection<T>)` and releases each one afterwards.
  Return false to stop.
- `simplePaginate(page, perPage)` reads one extra row to determine
  `hasMore`. `paginate(page, perPage)` also counts the matching rows and
  sets `total` and `lastPage`. Both require an order key and use 1-based
  page numbers. Use a unique key such as the primary key for deterministic
  pages. Send a page as Laravel's paginator JSON with `Paginator`
  ([Pagination](#pagination)).

Writes take an `SqlRow` built with `row.set(column, value)`. `insert(&row)`
returns the new rowid; a row without columns inserts the table's default
values. `update(&row)` and `delete()` apply to the filtered
rows and return the number changed; without filters they affect every row,
as in Laravel. `increment(column, amount)` and `decrement` adjust a numeric
column. Updates and deletes reject order, limit, and offset. Destroy
every query, row, collection, and page you create.

### Pagination

`Paginator` from `bpl-laravel/pagination` turns a `ModelPage<T>` into
Laravel's paginator JSON. Pages from `paginate()` get
LengthAwarePaginator's keys (`current_page`, `data`, `first_page_url`,
`from`, `last_page`, `last_page_url`, `links`, `next_page_url`, `path`,
`per_page`, `prev_page_url`, `to`, `total`). Pages from `simplePaginate()`
get Paginator's keys (`current_page`, `current_page_url`, `data`,
`first_page_url`, `from`, `next_page_url`, `path`, `per_page`,
`prev_page_url`, `to`). Each item is encoded with `JSON.stringify<T>`, and
the output uses JsonResponse's escaping (`\/` and `\uXXXX`).

```bpl
frame index(req: *Request, res: *Response) {
    local query: ModelQuery<Note> = notes.query();
    query.latest("id");
    local page: ModelPage<Note> = query.paginate(Paginator.resolveCurrentPage(req, "page"), 15);
    query.destroy();
    local paginator: Paginator = Paginator.fromRequest(req);
    paginator.withQueryString(req).onEachSide(2);
    local body: String = paginator.toJson<Note>(&page);
    res.json(body.data);
    body.destroy();
    paginator.destroy();
    page.destroy();
}
```

These follow Laravel's resolvers and AbstractPaginator:

- `Paginator.resolveCurrentPage(req, pageName)` returns the request's input
  value when it passes FILTER_VALIDATE_INT and is at least 1. Otherwise it
  returns 1.
- `Paginator.fromRequest(req)` uses `$request->url()` as the path: `http://`,
  the Host header and the path, with no query or trailing slash.
  `Paginator.new(path)` takes any path and trims trailing slashes except
  from `/`.
- `withPath`, `setPageName`, `appends(key, value)`, `fragment` and
  `onEachSide` (default 3) shape the URLs.
- `url(page)` builds `Arr::query` URLs: appended parameters first, then the
  page, RFC 3986 encoded. It adds `&` when the path already has a query.
  Pages below 1 become 1.
- `withQueryString(req)` keeps the request's query as `$request->query()`
  gives it after TrimStrings and ConvertEmptyStringsToNull.
- `links` holds Previous (`&laquo; Previous`), the UrlWindow pages and Next
  (`Next &raquo;`). Each page entry has `url`, `label`, `page` and `active`.
  `...` separators have only `url`, `label` and `active`. Fewer than
  `onEachSide * 2 + 8` pages are listed in full. Otherwise the list is the
  beginning or end window plus the last or first two pages, or the first two,
  the pages around the current one and the last two.
- `from` and `to` are null for a page without items.

`toArray<T>(&page)` returns the same structure as a `JsonValue` for further
changes.

### Timestamps and soft deletes

`timestamps()` marks a model that uses Eloquent timestamps: `insert` fills
`created_at` and `updated_at`, and `update`, `increment` and soft
`delete` set `updated_at`, unless the row already sets them. `touch()`
sets `updated_at` on the matching rows. Timestamps are `Y-m-d H:i:s` in
UTC; `ModelClock.setTestNow(seconds)` fixes the clock in tests, as
`Carbon::setTestNow` does.

`softDeletes()` marks a model that uses `SoftDeletes` with a `deleted_at`
column (`Blueprint.softDeletes()`):

- every read, update and delete skips trashed rows, with the scope
  `deleted_at IS NULL` wrapped around the query's own filters;
- `delete()` sets `deleted_at` instead of removing rows;
- `withTrashed()` includes trashed rows and `onlyTrashed()` reads only
  them;
- `restore()` clears `deleted_at` on the matching rows and
  `forceDelete()` removes them, trashed or not.

Set both in the repository frame that builds the model's queries:

```bpl
frame query(this: *Posts) ret ModelQuery<Post> {
    local query: ModelQuery<Post> = ModelQuery<Post>.new(this.database, "posts", "id,title", decodePost, releasePost);
    query.timestamps().softDeletes();
    return query;
}
```

### Relationships

Relationships are typed values built from a query factory, usually a bound
repository frame such as `posts.query`, which the relationship borrows:

```bpl
local posts: HasMany<Post> = HasMany<Post>.new(repo.posts, "user_id", postUserId);
local author: BelongsTo<User> = BelongsTo<User>.new(repo.users, "id", userId);
local tags: BelongsToMany<Tag> = BelongsToMany<Tag>.new(repo.tags, "post_tag", "post_id", "tag_id", "id");

local mine: ModelCollection<Post> = posts.get(user.id);
local recent: ModelQuery<Post> = posts.query(user.id);
recent.latest("id").take(5);
```

- `HasMany<T>.new(related, foreignKey, foreignOf)` and `HasOne<T>` cover
  children whose `foreignKey` holds the parent key. `query(parentKey)`
  returns a query to refine and destroy; `get`, `count` (has-many), and
  `create(parentKey, &row)`, which sets the foreign key, cover common use.
  `has<TParent>(&parents, "id")` and `doesntHave` filter a parent query by
  whether children exist, like Laravel's `has`.
- `BelongsTo<T>.new(related, ownerKey, keyOf)` reads the owner of a foreign
  key value with `get(value)`.
- `BelongsToMany<T>.new(related, pivot, foreignPivotKey, relatedPivotKey,
relatedKey)` reads linked models through the pivot table. `attach`
  keeps an existing link, `detach` and `detachAll` remove links, and
  `sync(parentKey, &keys)` sets the links in one transaction.
- `eager(&keys)` on `HasMany`, `HasOne`, and `BelongsTo` loads the related
  models for many parents with one `whereIn` query, avoiding N+1 queries.
  The returned `Related<T>` owns the models; `forKey(key)` returns borrowed
  pointers for one parent and `firstFor(key)` the first. The `foreignOf` and
  `keyOf` frames read the grouping key from each loaded model.

### Model events

`ModelEvents<T>` holds Eloquent's model events for one model type.
`query.withEvents(&events)` attaches them. The model operations below
fire them, in Laravel's order:

- `create(row)`, which is `Model::create`: saving, creating, then the
  insert (with timestamps), created, saved. It returns the rowid.
- `updateModel(key, row)`, which is `$model->update()`: saving,
  updating, the write, updated, saved.
- `deleteModel(key)`: deleting, the (soft) delete, then trashed for soft
  deletes, then deleted.
- `forceDeleteModel(key)`: forceDeleting, deleting, the delete, deleted,
  forceDeleted.
- `restoreModel(key)`: restoring, a save of `deleted_at = NULL` with its
  saving/updating/updated/saved events, then restored.
- `retrieved` fires for every model a query hydrates.

The key column is `id` unless `primaryKey(column)` names another.

```bpl
frame sluggify(row: *SqlRow) ret bool {
    row.set("slug", SqlValue.Text("generated-slug"));
    return true;
}

frame audit(post: *Post) {
    printf("post %ld saved\n", post.id);
}

local events: ModelEvents<Post> = ModelEvents<Post>.new();
events.creating(sluggify).saved(audit);
query.withEvents(&events).create(&row);
```

A listener for an "-ing" event returns `bool`, and `false` cancels the
operation, which then returns `false` or `0`. `creating` and `saving`
receive the row being written and may change it, `updating` receives the
stored model and the changes, and the other listeners receive the model
as stored. `events.withoutEvents(callback)` mutes them all while the
callback runs. Query-builder writes (`insert`, `update`, `delete`,
`restore`, `forceDelete`) fire nothing, just as Laravel's mass updates
fire nothing.

Observer classes extend `ModelObserver<T>` and override the events they
handle. The base methods do nothing, and the "-ing" methods return true.
`events.observe(&observer)` is `Model::observe()`. It registers every event
of the observer after the listeners already registered, so observers and
listeners run in registration order. The observer is borrowed.
`make:observer PostObserver [--model=Post]` writes one with Laravel's
created, updated, deleted, restored and forceDeleted stubs.

```bpl
struct PostObserver: ModelObserver<Post> {
    frame creating(this: *PostObserver, row: *SqlRow) ret bool {
        row.set("slug", SqlValue.Text("generated-slug"));
        return true;
    }

    frame deleted(this: *PostObserver, post: *Post) {
        printf("post %ld deleted\n", post.id);
    }
}

local observer: PostObserver = PostObserver {};
events.observe(&observer);
```

### Attribute casts

`bpl-laravel/casts` provides Laravel's built-in casts for typed models.
Read casts are called from the decoder with the statement and a column
index. Write casts produce the stored form, which is the same as what
Laravel stores, so either side can read the other's data:

| Laravel cast                    | Read                                              | Write                                            |
| ------------------------------- | ------------------------------------------------- | ------------------------------------------------ |
| `boolean`                       | `Cast.boolean(row, i)`                            | `Cast.fromBool(value)` (1 or 0)                  |
| `array`, `json`, `collection`   | `Cast.json(row, i)` (`*JsonValue`, null for NULL) | `Cast.fromJson(value)` (json_encode's escaping)  |
| `datetime`, `date`, `timestamp` | `Cast.datetime`, `Cast.date`, `Cast.timestamp`    | `Cast.fromDateTime`, `fromDate`, `fromTimestamp` |
| `decimal:<n>`                   | `Cast.decimal(row, i, n)`                         | `Cast.fromDecimal(value, n)`                     |
| `encrypted`                     | `Cast.encrypted(row, i, &encrypter)`              | `Cast.fromEncrypted(value, &encrypter)`          |
| `encrypted:array`               | `Cast.encryptedJson(row, i, &encrypter)`          | `Cast.fromEncryptedJson(value, &encrypter)`      |

```bpl
frame decodeSetting(row: *Statement) ret Setting {
    return Setting { id: row.integer(0), active: Cast.boolean(row, 1), options: Cast.json(row, 2), publishedAt: Cast.datetime(row, 3) };
}
```

Dates are stored as `Y-m-d H:i:s`. Reading also accepts a bare date or a
Unix timestamp. Write casts that return a `String` must keep it alive
until the row that borrows it through `SqlValue.Text` is written.

`EnumCast<E>` is an enum cast (`'status' => Status::class`) for an enum of
unit variants. PHP enums store their backing values, so
`EnumCast<Status>.backedBy("draft,published,archived")` lists them in
variant order (integer-backed enums list their numbers). With those values,
data written by Laravel reads back unchanged. `EnumCast<Status>.names()`
stores the variant names instead.

- `get(row, i)` returns `Option<E>`: NULL is None, and an unknown value
  throws PHP's `"x" is not a valid backing value for enum Status`.
- `set(&value)` returns the `SqlValue` to store, borrowed from the cast.
- `fromValue(text)` is `Enum::from()` and `valueOf(variant)` is `->value`.
- An enum with payload variants is rejected.

A custom cast class implements `CastsAttributes<T>`, Laravel's interface:
`get(row, column) ret T` for the decoder and `set(&value) ret SqlValue` for
writes. `EnumCast<E>` implements `CastsAttributes<Option<E>>`, so generic
code constrained by the spec (`<T, C: CastsAttributes<T>>`) accepts either.

## Cache

`bpl-laravel/cache` provides Laravel's cache repository with the `database`,
`array`, and `file` stores. The first two use Laravel's `cache` and
`cache_locks` tables:

- **Database store:** the tables live in the application's SQLite
  database. Run the `create_cache_table` migration (`make:cache-table`) or
  call `Cache.install(&db)`.
- **Array store:** the tables live in a private in-memory database, so
  entries last as long as the repository.
- **File store:** `Cache.file(directory)` keeps FileStore's layout. Each
  item lives at `<directory>/<sha1[0:2]>/<sha1[2:4]>/<sha1(key)>` and holds
  a 10-digit expiration timestamp (`9999999999` for forever) followed by
  the JSON value. Keys are not
  prefixed, `forget` reports whether a file was deleted, `flush` deletes
  the directories under the cache path, and counters keep their remaining
  time. Its locks follow FileLock: a held lock is not re-entered, and a
  zero timeout lasts until it is released.

`Cache.fromEnvironment(&db, basePath)` opens the store `CACHE_STORE` names:
`database` (the default, with the default prefix), `file` (at
`storage/framework/cache/data`), or `array`.

```bpl
import [Cache], [CacheLock] from "bpl-laravel/cache";

local prefix: String = Cache.defaultPrefix(); # CACHE_PREFIX or <app>_cache_
local cache: Cache = Cache.database(&db, prefix.toString());
cache.put("greeting", "hello", 600);
local value: Option<String> = cache.get("greeting");
local views: long = cache.increment("views", 1);
local stats: String = cache.remember("stats", 60, computeStats);

local lock: CacheLock = cache.lock("reports", 10);
if (lock.get()) {
    # ... exclusive work ...
    lock.release();
}
```

- **Reading:** `get`, `getOr`, `has`, `missing` and `pull`.
- **Writing:**
  - `put(key, value, seconds)`. A TTL of zero or less forgets the item, as
    in Laravel.
  - `add` stores only when the item is missing or expired.
  - `forever` stores for ten years, as DatabaseStore does.
  - `forget` removes one item. `flush` removes every item but keeps locks.
- **Computed values:** `remember`, `rememberForever` and `sear` store a
  callback's `String` result.
- **Counters:** `increment` and `decrement` start a missing counter from
  zero, as the array, file and Redis stores do. An existing counter keeps
  its expiration.
- **Value format:** values are stored as JSON (`"hello"`, and `3` for
  counters) with the configured key prefix, as in Laravel's Go and Rust
  ports. PHP's `serialize` format is not used.
- **Atomic locks:** `lock(name, seconds)` returns a `CacheLock`.
  - `get()` tries once and lets the current owner take the lock again.
    Expired locks can be taken by anyone.
  - `block(seconds)` retries every 250 ms, then throws
    `Unable to acquire lock.`.
  - `run(callback)` runs a callback while holding the lock.
  - `release()` releases a lock this owner holds. `forceRelease()` releases
    it whoever holds it.
  - `restoreLock(name, owner())` returns a handle on a lock acquired in an
    earlier request.
- **Testing:** `useClock(clock)` replaces the clock, so tests can move
  through time.

### Cache tags

`cache.tags(&names)` (an `Array<string>`) or `cache.tag(name)` returns a
`TaggedCache`, which borrows the repository. As in Laravel, only the array
store supports tags; the database and file stores throw `This cache store
does not support tagging.`.

A `TaggedCache` offers `get`, `getOr`, `has`, `missing`, `put`,
`forever`, `add`, `putInteger`, `getInteger`, `increment`, `decrement`,
`remember`, `rememberForever`, `pull`, `forget`, and `flush`. Destroy it
after use. Laravel's `TagSet` layout is kept:

- Each tag's id (`uniqid` without its dot) is stored forever under
  `tag:<name>:key`.
- An item lives under the SHA-1 of the ids joined by `|`, then `:` and
  the key. Only the same tags, in the same order, reach it.
- `flush()` gives each of its tags a new id. Every item stored under any
  of those tags, in any combination, becomes unreachable.

```bpl
local people: TaggedCache = cache.tag("people");
people.put("John", "Doe", 60);
people.flush();
people.destroy();
```

`CacheCommands.new(connect).register(&console)` adds `cache:clear` and
`cache:forget <key>` for the `CACHE_STORE` store, connecting to the
database only for the database store. They print Laravel's messages.

## Rate limiting

`RateLimiter` (from `bpl-laravel/cache`) counts hits in the cache exactly
as Laravel's does: the count under the key and the end of the window
under `<key>:timer`. It provides `hit(key, decaySeconds)`,
`increment`, `decrement`, `attempts`, `tooManyAttempts(key, max)`,
`remaining`/`retriesLeft`, `resetAttempts`, `clear`, `availableIn` and
`attempt(key, max, callback, decaySeconds)`.

`ThrottleRequests` (from `bpl-laravel/throttle`) is the `throttle` route
middleware:

```bpl
frame apiLimit(req: *Request) ret Limit {
    local limit: Limit = Limit.perMinute(60);
    return limit.by(req.peerAddress());
}

local throttle: ThrottleRequests = ThrottleRequests.new(&cache);
throttle.resolveUserUsing(guard.id);
throttle.define("api", apiLimit); # RateLimiter::for('api', ...)
app.aliasParameterizedMiddleware("throttle", throttle.handle);
api.withMiddleware("throttle:api");
uploads.withMiddleware("throttle:10,1"); # 10 per minute
```

- `throttle:max,minutes,prefix` limits by the request signature: the
  SHA-1 of the user's identifier, or of `|<ip>` for guests. Without
  arguments it allows 60 a minute.
- `throttle:name` uses a limiter from `define`, keyed by the MD5 of the
  name and the limit's `by` key. `Limit.perSecond`, `perMinute`,
  `perMinutes`, `perHour` and `perDay` build limits; `Limit.none()` lets
  the request through unthrottled.
- Responses carry `X-RateLimit-Limit` and `X-RateLimit-Remaining`. Over the
  limit the middleware answers 429 "Too Many Attempts." (JSON for JSON
  requests) with `Retry-After` and `X-RateLimit-Reset`.

## Events

`bpl-laravel/events` provides Laravel's event dispatcher.

- **Typed events:** events are structs, and listeners receive a borrowed
  pointer to the dispatched value. Listeners run in registration order.
- **Named events:** `listenNamed(pattern, handler)` and
  `dispatchNamed(name, payload)` carry a string payload. Patterns may use
  `*` wildcards (`user.*`), as with `Str::is`.

```bpl
import [Events] from "bpl-laravel/events";

struct OrderShipped {
    id: int,
}

local events: Events = Events.new();
events.listen<OrderShipped>(mailer.onShipped);  # bound method or frame
events.listenStoppable<OrderShipped>(audit);    # return false to stop
events.listenNamed("user.*", logActivity);      # handler(name, payload)

local event: OrderShipped = OrderShipped { id: 7 };
events.dispatch<OrderShipped>(&event);
events.dispatchNamed("user.login", "42");
```

- **Stopping propagation:** a stoppable listener that returns `false` stops
  later listeners, as returning `false` does in Laravel. `dispatch` then
  returns `false`.
- **Exceptions:** a listener's exception propagates to the dispatcher.
- **Changing listeners:** listeners cannot be added or removed while an
  event is being dispatched.
- **Inspecting and removing:** `hasListeners<T>()`,
  `hasNamedListeners(name)`, `forget<T>()` and `forgetNamed(pattern)`.
- **Faking for tests:**
  - `fake()` records every later event instead of running listeners.
    `fakeOnly<T>()` and `fakeNamed(pattern)` fake selected events and let
    the rest run. `unfake()` restores dispatching.
  - Assertions throw Laravel's messages: `assertDispatched<T>()`,
    `assertDispatchedTimes<T>(n)`, `assertNotDispatched<T>()`,
    `assertDispatchedNamed(name)`, `assertNotDispatchedNamed(name)` and
    `assertNothingDispatched()`. `dispatched<T>()` and
    `dispatchedNamed(name)` return counts.
- **Subscribers:** a subscriber is a struct whose `subscribe(&events)`
  method registers its bound listeners.
- **Named listeners:** `listenAs<T>(name, handler)` registers a listener
  under its Laravel class name. `assertListening<T>(name)` checks that it is
  attached, as `Event::assertListening` does.

### Queued listeners

A listener that implements `ShouldQueue` in Laravel is registered with
`listenQueued<T>(&queue, name, handler, &options)`:

- Dispatching a `T` pushes a job named `name` onto the queue. The job
  carries the event as JSON, like Laravel's `CallQueuedListener`.
- The queue's workers decode the event and run `handler`. Workers must
  register the listener the same way, during the same bootstrap.
- The `JobOptions` set the listener's `$queue`, `$delay`, `$tries` and
  `$backoff`.
- The event struct must be JSON-serializable through `std/json`.

```bpl
local options: JobOptions = JobOptions.defaults();
options.queue = "listeners";
options.delay = 10;
events.listenQueued<OrderShipped>(&queue, "SendShipmentNotification", sendShipmentNotification, &options);
events.dispatch<OrderShipped>(&event);   # queued; a worker runs it later
```

- **Lifetimes:** the queue is borrowed and must outlive the dispatcher. The
  queue name is copied; the other option strings are borrowed.
- **Fakes:** `Event::fake()` records the event without queueing the
  listener. With `Queue::fake()`, `queue.assertPushed(name)` sees the
  listener's job.

## Queues

`bpl-laravel/queue` provides Laravel's queue with the `database` and `sync`
connections.

- **Storage:** jobs wait in Laravel's `jobs` table and failures are kept in
  `failed_jobs`. The Notes starter's `create_jobs_table` migration creates
  both, and `Queue.install(&db)` creates them directly.
- **Job data:** a job is a name plus data. `dispatch<T>` stores a struct as
  JSON, and the handler registered with `handle<T>` receives it decoded:
  the typed counterpart of a serialized job class. `handleRaw` and
  `push`/`pushRaw` work on plain strings.

```bpl
import [Queue], [JobOptions], [Worker] from "bpl-laravel/queue";

struct SendInvoice {
    number: int,
}

frame sendInvoice(job: *SendInvoice) {
    # throw to retry or fail the job
}

local queue: Queue = Queue.database(&db);
queue.handle<SendInvoice>("SendInvoice", sendInvoice);

local options: JobOptions = JobOptions.defaults();
options.queue = "billing"; # onQueue
options.delay = 60;        # delay(60)
options.tries = 3;         # $tries
options.backoff = 10;      # $backoff
local invoice: SendInvoice = SendInvoice { number: 7 };
queue.dispatch<SendInvoice>("SendInvoice", &invoice, &options).destroy();
```

- **Payload:** the `payload` column holds JSON with Laravel's `uuid`,
  `displayName`, `job`, `maxTries`, `backoff` and `data` members, plus
  `chained` (the jobs after this one in a chain), `chainCatch`, `uniqueKey`
  and `batchId`.
- **Worker:** a `Worker` reserves the oldest available job on each queue in
  priority order. A job reserved longer than `retry_after` (90 seconds,
  `setRetryAfter`) is assumed abandoned and retried.
  - A handler that returns deletes the job.
  - When a handler throws, the job is released after its backoff until it
    has used its tries, the job's own or the worker's `--tries`.
  - When the tries are used up, the job moves to `failed_jobs` with the
    exception message. An unregistered job fails at once.
- **Sync connection:** `Queue.syncConnection()` runs jobs as they are
  dispatched, and their exceptions propagate.

### Interacting with the queue

A handler calls the queue's `InteractsWithQueue` methods to act on the
job it is running:

- `attempts()` and `jobId()` return the job's attempt and uuid. Outside a
  job they return 1 and "".
- `release(seconds)`: once the handler returns, the job goes back on its
  queue for that many seconds. Its chain, batch and unique lock wait for
  the next attempt. A release made before the handler throws still wins.
- `delete()` removes the job as a successful one.
- `fail(message)`: once the handler returns, the job moves to
  `failed_jobs` whatever tries it has left, even if the handler then
  throws. A `nullptr` message records a `ManuallyFailedException`. The
  chain stops and the batch records the failure.
- `isReleased()`, `isDeleted()` and `hasFailed()` report what the handler
  has done so far.
- On the sync connection, a released job is not run again. A failed job
  stops its chain without throwing to the dispatcher.

```bpl
frame chargeCard(data: string) {
    if (gatewayDown()) {
        QUEUE.release(30);       # $this->release(30)
        return;
    }
    if (declined(data)) {
        QUEUE.fail("Card declined");
    }
}

queue.onFailure("ChargeCard", refundOrder);   # the job's failed() method
```

`onFailure(name, handler)` registers the job's `failed()` method. It runs
with the job's data and the exception when the job fails for good:

- when the job runs out of tries;
- when the job is failed with `fail()`;
- when a sync job throws.

An exception thrown from `failed()` is ignored, so the worker keeps going.

### Faking the queue

`queue.fake()` is `Queue::fake()`: jobs are recorded as `PushedJob`s
(name, data, queue, delay and the comma-separated names of chained jobs)
instead of being queued or run, and `size` counts them. The assertions
throw Laravel's messages: `assertPushed`, `assertPushedWhere(name,
callback)`, `assertPushedOn(queue, name)`, `assertPushedTimes`,
`assertNotPushed`, `assertNothingPushed`, `assertCount`,
`assertPushedWithChain(name, "Next,Last")` and `assertPushedWithoutChain`.
As in Laravel, a job pushed without a queue name does not match
`assertPushedOn("default", ...)`.

### Job chains

`queue.chain()` is `Bus::chain`: each job is queued when the one before it
succeeds, and a job that fails for good ends the chain (a job released for
another try keeps it). `onQueue` sets the queue of every job that does not
name its own, and `delay` delays the first job. On the sync connection the
chain runs at once and stops at the first exception, which propagates.

```bpl
local chain: PendingChain = queue.chain();
chain.addJob<Podcast>("ProcessPodcast", &podcast).add("OptimizePodcast", "{}").onQueue("podcasts");
chain.dispatch().destroy();
chain.destroy();
```

`addWith(name, data, &options)` gives one job its own queue, delay, tries
and backoff.

`catchUsing(name)` is the chain's `catch` callback. A closure cannot be
stored in a job payload, so callbacks are registered by name with
`queue.chainCallback(name, handler)`, and the payload's `chainCatch` member
lists them.

- The callbacks run, in order, with the exception of the chain's job that
  fails for good: out of tries, failed with `fail()`, or throwing on the
  sync connection.
- Their own exceptions are ignored.
- Naming a callback that is not registered throws `Chain callback [name]
is not registered.`

```bpl
queue.chainCallback("notify", notifyAdmins);   # handler(exception)
chain.add("ProcessPodcast", "{}").add("PublishPodcast", "{}").catchUsing("notify");
```

### Job batches

`queue.batch()` is `Bus::batch`: its jobs run independently and are tracked
in Laravel's `job_batches` table (created by `Queue.install` and
`make:queue-batches-table`). `dispatch()` returns a `Batch` with `id`,
`name`, `totalJobs`, `pendingJobs`, `failedJobs`, `failedJobIds`,
`processedJobs()`, `progress()`, `finished()`, `cancelled()`,
`hasFailures()`, `cancel()`, `fresh()` and `delete()`;
`queue.findBatch(id, &batch)` is `Bus::findBatch`.

PHP closures cannot be stored, so callbacks are registered by name with
`queue.batchCallback(name, callback)` (in the `define` function the worker
also runs) and named by the batch:

```bpl
queue.batchCallback("ImportFinished", |batch: *Batch, _error: string| {
    printf("%ld rows imported\n", batch.processedJobs());
});
local pending: PendingBatch = queue.batch();
pending.add("ImportRow", "1").add("ImportRow", "2").name("Import CSV").then("ImportFinished");
local batch: Batch = pending.dispatch();
pending.destroy();
batch.destroy();
```

- `then` callbacks run when every job has succeeded.
- `catchUsing` callbacks run on the first failure, with its exception
  message. Unless the batch was built with `allowFailures()`, that failure
  cancels it.
- `finally` callbacks run once every job has run once, failed or not.
- The jobs of a cancelled batch are skipped and count as processed, as if
  each used `SkipIfBatchCancelled`.
- An empty batch finishes at once. On the sync connection jobs run as
  they are dispatched; give it a database with `useBatchDatabase(&db)`.
  A faked queue records the jobs and returns an unsaved batch.

`batch.add(name, data)`, `addWith(name, data, &options)` and
`addJob<T>(name, &job)` are `Batch::add`:

- The job is added to a dispatched batch, which gains a pending job and is
  no longer finished.
- The job goes on the batch's queue unless its options name another.
- The `Batch` is then reloaded.

A batched job reaches its own batch, as `$this->batch()` does, with
`queue.currentBatch(&batch)`. It returns false outside a batched job.

```bpl
frame importCsv(data: string) {
    local batch: Batch = Batch.empty(QUEUE);
    local owner: *Batch = &batch;
    defer owner.destroy();
    if (QUEUE.currentBatch(&batch)) {
        batch.add("ImportRow", "1");   # $this->batch()->add(...)
    }
}
```

### Job middleware

`queue.middleware(name, middleware)` adds Laravel's job middleware to the
job `name`, outermost first (the job class's `middleware()`). It keeps its
locks and counters in the cache given to `useCache`:

```bpl
local overlap: JobMiddleware = JobMiddleware.withoutOverlapping("reports");
queue.middleware("GenerateReport", overlap.releaseAfter(60).expireAfter(180));
local limited: JobMiddleware = JobMiddleware.rateLimited("backups");
queue.middleware("Backup", limited);
queue.rateLimiter("backups", backupLimit); # Lambda<Limit>(string data)
local throttled: JobMiddleware = JobMiddleware.throttlesExceptions(10, 300);
queue.middleware("SyncOrders", throttled.backoff(5));
```

- `withoutOverlapping(key)` holds the lock
  `laravel-queue-overlap:<job>:<key>` (`shared()` drops the job name)
  while the job runs. An overlapping job is released after `releaseAfter`
  seconds (0 by default), or deleted with `dontRelease()`; `expireAfter`
  bounds the lock.
- `rateLimited(name)` asks the limiter registered with
  `queue.rateLimiter(name, ...)` for the job data's `Limit`. Over the limit
  the job is released until the window ends, plus 3 seconds, or deleted
  with `dontRelease()`.
- `throttlesExceptions(maxAttempts, decaySeconds)` turns an exception into
  a release after `backoff(minutes)`; after `maxAttempts` exceptions within
  the window the job waits for the window to end. `by(key)` or `byData()`
  shares or splits the counter (the MD5 of the job name by default).
- Releases count as attempts: a job that is still released when it has
  used its tries fails with "<job> has been attempted too many times."
  The worker logs a release as `DONE`, or `FAIL` after an exception.

### Unique jobs

Setting `options.unique` (with an optional `uniqueId`) makes a job
`ShouldBeUnique`. Dispatching takes the cache lock
`laravel_unique_job:<name>:<uniqueId>` from the cache given to
`queue.useCache(&cache)`. While another job holds the lock nothing is
queued and the returned UUID is empty. The lock lasts `uniqueFor` seconds
(0 keeps it until released) and is released when the job succeeds or fails
for good, not when it is retried. With `uniqueUntilProcessing`
(`ShouldBeUniqueUntilProcessing`) it is released as each attempt starts.

`QueueCommands.new(connect, defineJobs).register(&console)` adds:

| Command                   | Behaviour                                                                                                                                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queue:work`              | Processes jobs. Accepts `--queue=high,default`, `--once`, `--stop-when-empty`, `--tries`, `--backoff`, `--sleep`, `--max-jobs` and `--max-time`. Each job is logged as `RUNNING`, then `DONE` or `FAIL`. |
| `queue:failed`            | Lists failed jobs.                                                                                                                                                                                       |
| `queue:retry <uuid\|all>` | Pushes failed jobs back onto their queue.                                                                                                                                                                |
| `queue:forget <uuid>`     | Deletes one failed job.                                                                                                                                                                                  |
| `queue:flush`             | Deletes all failed jobs.                                                                                                                                                                                 |
| `queue:clear [queue]`     | Deletes the jobs waiting on a queue.                                                                                                                                                                     |
| `queue:retry-batch <id>`  | Pushes a batch's failed jobs back onto their queues.                                                                                                                                                     |
| `queue:prune-batches`     | Deletes finished batches older than `--hours` (24), and with `--unfinished=H` or `--cancelled=H` unfinished or cancelled ones older than H hours.                                                        |

All commands print Laravel's messages.

## Task scheduling

Import `Schedule` and `ScheduleCommands` from `bpl-laravel/schedule`. As
Laravel's `routes/console.php`, define the schedule with `command`, which
runs a console command line in-process, and `call`, which runs a
`Lambda<void>()`:

```bpl
frame defineSchedule(schedule: *Schedule) {
    schedule.command("emails:send --force").dailyAt("13:00").weekdays();
    schedule.call(pruneTokens).everyFiveMinutes().name("prune tokens");
}
```

The frequency methods edit a five-field cron expression the way Laravel's
`ManagesFrequencies` does, so they combine: `cron(expression)`,
`everyMinute`, `everyTwoMinutes` through `everyThirtyMinutes`, `hourly`,
`hourlyAt(minute)`, `everyOddHour`, `everyTwoHours`, `everyThreeHours`,
`everyFourHours`, `everySixHours`, `daily`, `dailyAt("H:MM")`,
`twiceDaily(first, second)`, `twiceDailyAt`, `weekdays`, `weekends`,
`mondays` through `sundays`, `days("1,3")`, `weekly`, `weeklyOn(day, time)`,
`monthly`, `monthlyOn(day, time)`, `twiceMonthly`, `lastDayOfMonth(time)`,
`quarterly`, `quarterlyOn`, `yearly`, and `yearlyOn(month, day, time)`.
`between(start, end)` and `unlessBetween` limit the time of day,
`when(check)` and `skip(check)` take `Lambda<bool>()` filters, and
`environments("staging, production")` limits `APP_ENV`. `before`, `after`,
`onSuccess`, and `onFailure` add hooks. `withoutOverlapping(minutes)` skips a
run while the previous one holds its lock; give the schedule a cache with
`schedule.useCache(&cache)`. `name(label)` (or `description`) labels the
task. Times are UTC, Laravel's default application timezone.

`CronExpression.parse(expression)` accepts `*`, lists, ranges, steps, month
and weekday names, `?`, 7 for Sunday, and `L` for the last day of the month;
when both day fields are restricted, either matches. `matches(timestamp)`
tests a minute and `next(timestamp)` finds the next due one. Invalid fields
throw "Invalid CRON field value X at position N".

`ScheduleCommands.new(&schedule)` registers:

- `schedule:run` runs the tasks due this minute, printing
  `  <time> Running [task]` and `DONE` or `FAIL`. It prints "No scheduled
  commands are ready to run." when none is due and exits with 1 when a task
  failed (a non-zero command exit or a thrown callback).
- `schedule:list` prints each expression, task, and next due time.
- `schedule:test [--name=Name]` runs one task now.
- `schedule:work` runs `schedule:run` at the start of every minute.

Run `schedule:run` from cron every minute (`* * * * * cd /app && ./notes
schedule:run`) or keep `schedule:work` running.

## Schema builder and migrations

Import `Schema`, `Blueprint`, `Migrator`, and `MigrationCommands` from
`bpl-laravel/database` and link SQLite 3.35 or newer. A migration is a pair of
frames that take a `*Schema`:

```bpl
import [Schema], [Blueprint] from "bpl-laravel/database";

export up;
export down;

frame columns(table: *Blueprint) {
    table.id();
    table.foreignId("user_id").constrained("users").cascadeOnDelete();
    table.string("title", 120).index();
    table.text("body").nullable();
    table.boolean("published").defaultBool(false);
    table.timestamps();
}

frame up(schema: *Schema) {
    schema.create("posts", columns);
}

frame down(schema: *Schema) {
    schema.dropIfExists("posts");
}
```

`schema.create(table, configure)` and `schema.table(table, configure)` pass a
borrowed `*Blueprint` to the callback and execute the compiled statements in
declaration order. Column types are `id`, `increments`, `integer`,
`bigInteger`, `foreignId`, `string(name, length)`, `text`, `mediumText`,
`longText`, `boolean`,
`double`, `decimal`, `date`, `dateTime`, `timestamp`, `json`, `binary`,
`uuid`, and `ulid`, with the `timestamps()` and `softDeletes()` shortcuts.
`morphs(name)`, `nullableMorphs(name)`, and `uuidMorphs(name)` add
`{name}_type` and `{name}_id` columns with their composite index. They map to Laravel's
SQLite column types. Columns are NOT NULL unless marked `nullable()`.
Chain `unique()`, `index()`, `primary()`, `defaultInt`, `defaultBool`,
`defaultText`, `useCurrent()`, `references(column).on(table)` or
`constrained(table)`, and the foreign key actions `cascadeOnDelete`,
`restrictOnDelete`, `nullOnDelete`, and `cascadeOnUpdate`. Column
definitions stay valid until the callback returns.

Table-level methods take comma-separated column lists: `index("a,b", name)`,
`unique("a,b", name)`, and `primary("a,b")` while creating. Pass `nullptr`
as the name for Laravel's `{table}_{columns}_{index|unique}` convention.
When altering a table, use `dropColumn`, `renameColumn`, `dropIndex`, and
`dropUnique`. SQLite cannot add a primary key to an existing table, and an
added column must be nullable or have a default. `Schema` also provides
`drop`, `dropIfExists`, `rename`, `hasTable`, `hasColumn`, `hasIndex`, and
`dropAllTables`. Identifiers accept letters, digits, and underscores and are
always quoted. Use `schema.db` for data statements inside a migration.

A `Migrator` borrows the connection and the registered names and callbacks.
Register migrations in order with `migrator.add(name, up, down)`, using
Laravel's timestamp-prefixed names. The migrator records them in Laravel's
`migrations` table with a batch number. Each migration runs in its own
transaction, so a failure rolls back that migration and leaves earlier ones
applied. A migration must not begin, commit, or roll back a transaction.

- `run(step)` applies pending migrations as one batch, or one batch per
  migration when `step` is true.
- `rollback(0)` reverts the last batch. `rollback(n)` reverts the last `n`
  migrations across batches.
- `reset()` reverts every migration, `refresh()` resets and migrates again,
  and `fresh()` drops every table and view and migrates without running any
  down callbacks.
- `status()` returns an `Array<MigrationStatus>` with each registered name,
  whether it ran, and its batch.

Unlike Laravel PHP, the migrator refuses to run or roll back when the
`migrations` table names a migration that is no longer registered.

`MigrationCommands.new(connect, define)` adds the Artisan commands `migrate`
(`--step`), `migrate:install`, `migrate:rollback` (`--step=N`),
`migrate:reset`, `migrate:refresh`, `migrate:fresh`, and `migrate:status` to a
`Console` through `commands.register(&console)`. `connect` opens the
application database for each command, and `define` registers the migrations
on a new `Migrator`. Keep the commands value alive while the console runs.
The Notes starter registers its migrations in `database/migrations.bpl`,
which `make:migration` regenerates.

As in Laravel, `APP_ENV` defaults to `production`, where every command that
changes the schema prints "APPLICATION IN PRODUCTION." and "Command
cancelled." and exits with 1 unless given `--force`. `migrate:status` and
`migrate:install` never ask.

### Seeders

`commands.seeders(define)` registers the application's seeders before
`register`, adding `db:seed` and the `--seed` and `--seeder=Name` options of
`migrate`, `migrate:refresh`, and `migrate:fresh`. `define` receives a
`Seeders` registry; `seeders.add(name, run)` registers a
`Lambda<void>(*Seeder)` under a class name:

```bpl
frame userSeeder(seeder: *Seeder) {
    seeder.db.exec("INSERT INTO users (name) VALUES ('ada')");
}

frame databaseSeeder(seeder: *Seeder) {
    seeder.call("UserSeeder");
}

frame defineSeeders(seeders: *Seeders) {
    seeders.add("DatabaseSeeder", databaseSeeder);
    seeders.add("UserSeeder", userSeeder);
}
```

A `Seeder` carries the connection in `db`. `call(name)` runs another seeder
between "Seeding: Name" and "Seeded: Name" lines, `callAll("A, B")` runs
several, `callSilent(name)` prints nothing, and `callOnce(name)` skips a
seeder that already ran during this seeding. `db:seed` prints "Seeding
database." and runs `DatabaseSeeder`, or the class given as `db:seed Name` or
`--class=Name`. An unknown class fails with "Target class [Name] does not
exist." `db:seed` needs `--force` in production. The starter keeps its
seeders in `database/seeders/`, registered by `database/seeders.bpl`.

### Factories

Import `Factory<T>` and `Faker` from `bpl-laravel/factory`.
`Factory<T>.new(query, definition)` takes the model's
`Lambda<ModelQuery<T>>()`, such as a repository's bound `query` method, and a
`Lambda<void>(*SqlRow, *Faker)` that sets the default attributes:

```bpl
frame definition(row: *SqlRow, fake: *Faker) {
    row.set("name", SqlValue.Text(fake.name()));
    row.set("email", SqlValue.Text(fake.unique().safeEmail()));
}

local users: Factory<User> = Factory<User>.new(repository.users, definition);
local created: ModelCollection<User> = users.count(3).create();
```

`create()` inserts `count(n)` rows (one by default) and returns the models,
read back by their `id` column in insertion order. `createOne()` returns a
single model, and `raw()` returns the attribute rows without inserting
them. Attributes apply in order: the definition, `state(callback)` callbacks,
sequences, then `set(column, value)` overrides, as
`create(['column' => value])`. `sequence(column, &values)` cycles values
across the rows, and `sequence(callback)` receives each row and its index.
`has<Post>(&posts, "user_id")` creates the child factory's rows for every
new model, `for<User>(&users, "user_id")` creates one parent per `create()`
and stores its id, and `afterCreating(callback)` runs on each model. A
factory borrows the factories passed to `has` and `for`; destroy each one
after use.

`Faker` follows Laravel's `fake()` with an en_US subset: `name`,
`firstName`, `lastName`, `word`, `words(n)`, `sentence(n)`, `paragraph(n)`,
`text(max)`, `slug(n)`, `email`, `safeEmail`, `userName`, `phoneNumber`,
`uuid`, `numerify("###")`, `lexify("???")`, `bothify`,
`randomElement("a,b,c")`, `date`, `dateTime`, `numberBetween(min, max)`,
`randomDigit`, `randomNumber(digits)`, `randomFloat(decimals, min, max)`,
and `boolean(percent)`. `unique()` makes the next call return a value that
generator has not returned before and throws "Maximum retries of 10000
reached without finding a unique value" when it runs out; `resetUnique()`
forgets them. Generated text belongs to the Faker until it is destroyed.
`Factory<T>.new` creates a Faker seeded from the clock;
`Factory<T>.using(query, definition, &faker)` shares one, such as
`Faker.seeded(42)` for repeatable data.

## Views and Blade templates

Import `Views` from `bpl-laravel/view`. `Views.new("resources/views")` loads
Blade templates from that directory on first use and caches the parsed
result; `flush()` clears the cache. The view `notes.index` is read from
`resources/views/notes/index.blade.html`. View names use letters, digits,
underscores, and hyphens, separated by dots. The view module uses the
session helpers, so link SQLite when building.

Pass the view's data as a struct. Its fields become the template variables,
read through reflection and borrowed while rendering:

```bpl
struct NotesPage {
    title: string,
    notes: Array<Note>,
}

frame index(this: *NotesController, req: *Request, res: *Response) {
    local page: NotesPage = NotesPage { title: "Notes", notes: this.load() };
    this.views.respond<NotesPage>(req, res, "notes.index", &page);
}
```

`respond<T>(req, res, name, &data)` sends `text/html`. `renderFor<T>(req,
name, &data)` and `render<T>(name, &data)` return an owned `String`;
`render` has no request, so `@csrf`, `@error`, `old()`, and `csrf_token()`
fail there. `exists(name)` checks for a view file.

`Route::view` registers a GET (and HEAD) route that only renders a view:

```bpl
views.route(&routes, "/welcome", "welcome");
views.routeWith<TeamPage>(&routes, "/teams/{team}", "teams.show", &page);
views.routeWithStatus<TeamPage>(&routes, "/gone", "errors.gone", &page, 410);
```

**Data and variables.**

- The data struct is borrowed for the life of the route.
- Route parameters are also view variables. A data field with the same
  name takes precedence, as `array_merge($routeParameters, $data)` does.

**Route definition.**

- Each call returns the `RouteDefinition`, so constraints such as
  `whereNumber` apply.
- The route is named `view:<full path>`, because every route here needs
  a name.
- Laravel's `$headers` argument is not supported. Use middleware to add
  headers.

Templates use Blade syntax:

```blade
@extends('layouts.app')

@section('title', $title)

@section('content')
@forelse ($notes as $note)
<li class="{{ $loop->even ? 'even' : 'odd' }}">
    <a href="{{ route('notes.show', $note->id) }}">{{ $note->title }}</a>
</li>
@empty
<p>No notes yet.</p>
@endforelse
@endsection
```

- `{{ $value }}` escapes HTML; `{!! $value !!}` writes it unescaped.
  `{{-- comments --}}` are removed, and `@{{` and `@@` print literal
  `{{` and `@`. `@verbatim ... @endverbatim` copies its contents.
- Expressions support `$variables`, `->` and `?->` property access,
  string, integer, float, boolean and null literals, `.` concatenation,
  arithmetic, comparisons (`==`, `===`, `!=`, `!==`, `<`, `<=`, `>`,
  `>=`), `!`, `&&`, `||`, `??`, and the ternary operator, with PHP's
  truthiness and loose equality rules. Array literals such as
  `['a', 'key' => $value]` are accepted as arguments to the directives
  and attribute methods that take them.
- `@if`, `@elseif`, `@else`, `@unless`, `@isset`, `@empty`, and
  `@hasSection` control output. `@foreach ($items as $item)`,
  `@foreach ($items as $index => $item)`, and `@forelse ... @empty`
  iterate an `Array<T>`, a fixed-size array, or a struct whose `items`
  field is an `Array<T>`, such as `ModelPage` and `ModelCollection`.
  `$loop` provides `index`, `iteration`, `remaining`, `count`, `first`,
  `last`, `even`, `odd`, `depth`, and `parent`. `@break` and
  `@continue` accept an optional condition.
- `@extends`, `@section ... @endsection`, inline `@section('name',
value)`, `@yield('name', default)`, and layout sections ending in
  `@show` build layouts. A child view's sections take precedence.
  `@include('partials.name')` renders a partial with the current
  variables, and `@include('partials.name', ['key' => $value])` adds
  variables. `@includeIf` skips a missing view, and
  `@includeWhen($condition, ...)` and `@includeUnless` include
  conditionally.
- `@push('name') ... @endpush` and `@prepend` collect content that
  `@stack('name')` outputs, prepends first. `@once ... @endonce`,
  `@pushOnce`, and `@prependOnce` render once per response. As in Blade, a
  stack shows content pushed before it renders, which includes everything
  a child view pushes before its layout.
- `@switch($value)`, `@case(value)`, `@default`, and `@endswitch` compare
  with `==` and fall through until `@break`. `@for ($i = 0; $i < 10; $i++)`
  takes one variable, a condition, and a `++`, `--`, `+=`, `-=`, or `=`
  step; `@while (condition)` repeats while the condition holds. Both accept
  `@break` and `@continue`, and stop with an error after a million
  iterations, as PHP's execution time limit would.
- `@auth`, `@guest`, `@auth('admin')`, and `@elseauth` check guards
  registered with `views.useGuard(name, check)`, where `check` is a
  `Lambda<bool>(*Request)` such as a bound `SessionGuard.check`; the first
  guard is the default. `@can('ability')`, `@can('ability', $resource)`,
  `@cannot`, `@canany([...], $resource)`, and their `@else` forms use
  abilities from `views.define(name, check)` and
  `views.defineFor<T>(name, check)`, whose check receives the `*T`
  resource. As with Laravel's gate, an undefined ability, or a resource
  of a type without a definition, is denied.
- `@class(['p-4', 'font-bold' => $active])` and `@style([...])` write
  `class` and `style` attributes from the entries that apply.
  `@checked`, `@selected`, `@disabled`, `@readonly`, and `@required`
  write the attribute name when their condition is true.
- `@csrf` and `@method('PATCH')` emit the hidden form fields used by
  `verifyCsrf` and method overrides. `old('field', default)` reads the
  flashed old input, and `@error('field') ... @enderror` renders when a
  validation redirect flashed an error for the field, with `$message`
  bound to it. `@json($value)` encodes a value for a script block.
- `route('name')` and `route('name', $parameter)` generate URLs after
  `views.useRoutes(&app.routes)`. The one-parameter form fills the
  route's only parameter. `count()`, `isset()`, `empty()`, and
  `csrf_token()` are also available.

`String` fields display as text, enums display their variant name, and
null pointers are `null`. Displaying a struct or array is an error.
Like Blade, a directive or component tag consumes the newline that follows
it. Syntax and runtime errors throw, and `views.lastError` holds the view
name, line, and message. The `@component` directive is not supported and
is reported as an error.

`@php($total = $price * 2)`, `@php ... @endphp`, and `<?php ... ?>` run
PHP statements: assignments (`=`, `.=`, `+=`, `-=`, `*=`, `/=`, and
`??=`), `echo` (unescaped), and expressions. `<?= $value ?>` echoes
unescaped. Comments are skipped, and PHP's closing tag consumes the
newline after it. Assigned variables are view variables until the
enclosing view or component ends; unlike PHP, a variable first assigned
inside a loop ends with that loop. Expressions also support array access
(`$lines[0]`, `$user['name']`) and PHP's `match (...) { a, b => x,
default => y }`, which compares with `===` and throws `Unhandled match
case` when no arm matches.

These PHP helpers are available in expressions: `config('key',
default)`, which reads the loaded configuration; `date(format)` with PHP's
format letters, using `views.clock` (a `Func<long>()` returning Unix
seconds) for the time; `trim`, `ltrim`, `rtrim`, `strip_tags`,
`str_replace`, `strtolower`, `strtoupper`, `ucfirst`, and `nl2br`;
`Illuminate\Mail\Markdown::parse` and `Str::markdown`, which return
rendered Markdown (`Str::markdown` escapes nothing and adds
strikethrough); and `app()->getLocale()`, `app()->currentLocale()`, and
`app()->environment()`. Without a translator, `__('key', [...])` returns
the key with its `:name` replacements applied.

`views.addNamespace("mail", "vendor.mail.html,components.mail")` makes
`mail::button` look for `vendor.mail.html.button`, then
`components.mail.button`, as `View::addNamespace` does with its hint paths;
`replaceNamespace` replaces the list. `<x-mail::button>` renders the view
`mail::button`. `views.addTemplate(name, source)` registers a view from
source, for packages that ship their views; it takes precedence over a
file of the same name and survives `flush()`.

### Components

Anonymous components live in `resources/views/components`. `<x-alert>`
renders `components/alert.blade.html`, `<x-forms.input>` renders
`components/forms/input.blade.html`, and `<x-card>` falls back to
`components/card/index.blade.html` and then
`components/card/card.blade.html`.

```blade
{{-- resources/views/components/alert.blade.html --}}
@props(['type' => 'info', 'message'])
<div {{ $attributes->merge(['class' => 'alert alert-' . $type]) }}>
    @isset($title)<strong>{{ $title }}</strong>@endisset
    {{ $message }} {{ $slot }}
</div>
```

```blade
<x-alert type="error" :message="$error" class="mb-4">
    <x-slot:title>Saving failed</x-slot>
    Try again.
</x-alert>
<x-alert :$message />
```

- `name="text"` passes a string, which may contain `{{ }}` echoes;
  `:name="expression"` passes any value, including a struct;
  `:$name` is short for `:name="$name"`; an attribute without a value
  is `true`; and `::name` passes a literal `:name` attribute, as for
  Alpine.
- A component sees only its own data. `@props([...])` names its props,
  with defaults for keyed entries; a kebab-case attribute such as
  `user-name` fills the `userName` prop. Without `@props`, every
  attribute is also a camelCase variable.
- `$attributes` holds the attributes that are not props. `{{ $attributes }}`
  writes them as `key="value"` pairs, escaping bound values and omitting
  `false` and `null`. `merge([...])` puts defaults first, appends to
  `class` and `style`, and otherwise lets the passed attribute win.
  `class([...])` merges conditional classes, and `get`, `has`, `only`,
  and `except` read or filter the bag.
- `$slot` holds the tag's content and `<x-slot:name>` or
  `<x-slot name="name">` fills `$name`. A named slot may sit inside
  directives such as `@isset` or `@if` within the component tag, but not
  inside another slot. Slots are trimmed, rendered
  markup that `{{ }}` writes unescaped; `isEmpty()`, `isNotEmpty()`, and
  `hasActualContent()` test them.
- `@aware(['color' => 'gray'])` lets a child component read data from its
  parents, as Laravel's `getConsumableComponentData` does:
  - The attribute passed to the child itself wins.
  - Otherwise the value passed to the nearest enclosing component
    applies. Slot content renders inside its component, so
    `<x-menu color="purple"><x-menu.item/></x-menu>` gives the item
    `purple`.
  - Otherwise the default applies, or null for an unkeyed name.
  - A parent's `@props` default that was not passed is not visible.
  - `@aware` does not remove names from `$attributes`. List them in
    `@props` for that.

Class-based components (`Blade::component('alert', Alert::class)`) are
structs. The struct's fields are the class's public constructor properties
and become the view's variables:

```bpl
struct Alert {
    kind: string,
    message: string,
    level: int,
    dismissible: bool,
    icon: string,
}

frame mountAlert(alert: *Alert) {
    alert.icon = "i";
}

views.component<Alert>("alert", "components.alert", Alert { kind: "info", message: "", level: 1, dismissible: false, icon: "" }).mount(mountAlert);
```

- `<x-alert kind="error" level="3" dismissible class="mb-4">` starts from a
  copy of the defaults value. Each attribute named like a field (kebab-case
  fills camelCase) is assigned the way PHP coerces a constructor argument:
  numeric strings for numbers, truthiness for `bool`, and `:user="$user"`
  for a `*User` or `User` field.
- A value that cannot be assigned fails with `Cannot assign the attribute
to component property <name>`. The remaining attributes are `$attributes`.
  Unlike anonymous components, they do not become variables.
- `mount(hook)` runs after the properties are filled, as the constructor
  body would, for derived properties.
- `shouldRender(hook)` returning false renders nothing.
- String fields borrow the attribute text for the render.
- Reserved words such as `type` cannot be field names, and methods are not
  callable from the view.

## Mail

Import `Mailer` and `MailMessage` from `bpl-laravel/mail`. A `MailMessage`
holds what a Laravel mailable's envelope, content, and attachments
describe. `from` and `to` are reserved words in BPL, so the sender and
recipient setters are `sender` and `recipient`:

```bpl
local message: MailMessage = MailMessage.new();
message.mailable("OrderShipped").recipient("taylor@example.com", "Taylor").cc("ops@example.com", nullptr).subject("Order Shipped").text("Your order shipped.").html(page.data);
message.attach("storage/invoice.pdf", nullptr, "application/pdf");
mailer.send(&message);
message.destroy();
```

`bcc`, `replyTo`, `header(name, value)`, and `attachData(name, bytes,
length, mime)` complete the builder. Every value is copied. Addresses and
header values that contain CR or LF are rejected. `render(timestamp)`
produces the MIME message: quoted-printable text and HTML parts (as
`multipart/alternative` when both are set), base64 attachments in
`multipart/mixed`, RFC 2047 encoded words for non-ASCII subjects and
names, a `Message-ID` on the sender's domain, and no `Bcc` header.

`Mailer.fromEnvironment()` follows `config/mail.php`. `MAIL_MAILER` is
`smtp`, `log` (the default), `array`, or `failover`, which is the default
configuration's failover mailer (smtp, then log). The SMTP mailer reads `MAIL_HOST`
(`127.0.0.1`), `MAIL_PORT` (`2525`), `MAIL_USERNAME`, `MAIL_PASSWORD`,
`MAIL_SCHEME` (`smtp` upgrades with STARTTLS when the server offers it, and
`smtps` uses TLS from the start), and `MAIL_EHLO_DOMAIN`. The log mailer
appends each message to `MAIL_LOG_PATH` (`storage/logs/laravel.log`) as a
`[Y-m-d H:i:s] <env>.DEBUG:` entry. `MAIL_FROM_ADDRESS`
(`hello@example.com`) and `MAIL_FROM_NAME` (`APP_NAME`) set the default
sender, as `alwaysFrom(address, name)` does. `Mailer.smtp(host, port,
username, password, scheme)`, `Mailer.log(path)`, and `Mailer.array()`
create a mailer directly. SMTP delivery follows Symfony's ESMTP transport:
EHLO (or HELO when EHLO is refused), STARTTLS when offered, AUTH PLAIN or LOGIN, one `RCPT TO`
per To, Cc, and Bcc address, dot-stuffed `DATA`, and `QUIT`. A rejected
command throws Symfony's `Expected response code "250" but got code "550",
with message "..."`. The mailer owns that message until its next SMTP
error or `destroy()`, so do not free it. `send` first throws Symfony's validation messages
when the message has no body, no recipient, or no sender.

`mailer.fake()` switches to the array transport, as `Mail::fake()` does.
`sent()` lists the kept messages, whose `hasTo`, `hasCc`, `hasBcc`,
`hasReplyTo`, `hasFrom`, `hasSubject`, and `hasAttachment` inspect them.
`assertSent(name)`, `assertSentTimes(name, n)`, `assertNotSent(name)`,
`assertNothingSent()`, and `assertSentCount(n)` throw Laravel's messages,
matching the name passed to `mailable`.

### Markdown mail

`MailMarkdown` from `bpl-laravel/mail_markdown` renders Laravel's Markdown
mailables. `MailMarkdown.new(&views)` registers Laravel 13's mail
components (`message`, `layout`, `header`, `footer`, `button`, `panel`,
`table`, `subcopy`) and the default theme as package views, and points the
`mail::` view namespace at them. The view is ordinary Blade:

```blade
<x-mail::message>
# Order Shipped

Your order has shipped.

<x-mail::button :url="$url" color="success">
View Order
</x-mail::button>

Thanks,<br>
{{ config('app.name') }}
</x-mail::message>
```

`markdown.build<T>(&message, "mail.orders.shipped", &data)` sets the
message's HTML and text parts, as a mailable's `content(markdown: ...)`
does. `render<T>` and `renderText<T>` return either part as an owned
`String`:

- The HTML part renders with the HTML components, which parse their slots
  as CommonMark with tables and raw HTML (`Markdown::parse`). The theme's
  CSS is then inlined into `style` attributes, following
  CssToInlineStyles: rules apply in specificity order, `!important` wins,
  and the element's own `style` comes last. Type, `*`, class, id and
  attribute selectors, `:not()`, `:first-child`, `:last-child`,
  `:only-child`, `:first-of-type`, `:last-of-type`, and the descendant and
  child combinators are supported. Other selectors and `@media` blocks
  are skipped.
- The text part renders with the text components, collapses runs of line
  breaks into one blank line, and decodes HTML entities.

`theme(name)` picks the view `mail.<name>` when it exists, else
`mail::themes.<name>`. As after `php artisan vendor:publish
--tag=laravel-mail`, `resources/views/vendor/mail/html/<component>` and
`.../text/<component>` override a component, and
`resources/views/vendor/mail/html/themes/<name>` a theme. Published files
use the `.blade.html` extension.

Unlike Laravel, markup outside `style` attributes is kept as written rather
than re-serialized by DOMDocument, so the HTML can differ in attribute
quoting and entity encoding.

### Failover and round-robin mailers

`Mailer.failover(&mailers)` and `Mailer.roundRobin(&mailers)` move the
mailers out of an `Array<Mailer>` into a composite mailer, which then owns
them. Destroy only the composite. They follow Symfony's transports:

- **Failover** sends with the first mailer until it fails, then keeps
  using the next one that works.
- **Round robin** starts at a random mailer and moves to the next one for
  each message.
- A mailer that fails is skipped for `retry_after` seconds (60, or
  `setRetryAfter(seconds)`), and is tried again after that.
- When every mailer fails, `send` throws `All transports failed.`.

`mailer.mailer(index)` returns one of the inner mailers, for example to
read an array mailer's `sent()` list.

```bpl
local mailers: Array<Mailer> = Array<Mailer>.new(2);
mailers.push(Mailer.smtp("smtp.example.com", 587, user, password, "smtp"));
mailers.push(Mailer.log("storage/logs/laravel.log"));
local mailer: Mailer = Mailer.failover(&mailers);
mailers.destroy();
```

### Queued mail

`mailer.queue(&message, &queue, &options)` is `Mail::queue`: it pushes an
`Illuminate\Mail\SendQueuedMailable` job whose data is the message as JSON
(attachments in Base64) and returns its UUID; `options` picks the queue
and delay. `mailer.later(seconds, &message, &queue)` is `Mail::later`.
Workers send the queued messages after `mailer.handleQueued(&queue)`
registers the handler. A faked mailer records queued messages instead:
`queued()`, `assertQueued`, `assertQueuedTimes`, `assertNotQueued`,
`assertNothingQueued` and `assertQueuedCount` throw Laravel's messages.
`MailMessage.toJson()` and `MailMessage.fromJson(json)` convert a message
on their own.

## Notifications

Import `Notifiable`, `Notification`, and `Notifier` from
`bpl-laravel/notifications`. A `Notifiable` stands for a notifiable model:
its morph type, key, and the address the mail channel routes to.
`Notifiable.route(address, name)` is an on-demand notifiable, as
`Notification::route('mail', ...)`.

```bpl
local notification: Notification = Notification.new("App\\Notifications\\InvoicePaid");
notification.via("mail").via("database");
notification.greeting("Hello!").line("One of your invoices has been paid!").action("View Invoice", url).line("Thank you for using our application!");
notification.dataFrom<InvoiceData>(&invoice);
local notifier: Notifier = Notifier.new(&mailer, &db);
local id: String = notifier.send(&user, &notification);
```

`via` accepts `mail` and `database`. Other drivers throw Laravel's `Driver
[x] not supported.`. The mail channel builds Laravel's notification email
as text and HTML parts. It starts with the greeting (`Hello!`, or
`Whoops!` after `error()`), then lists the intro lines and the action
button colored by level (`success()`, `error()`), then the outro lines and
the salutation (`Regards,` and `APP_NAME` by default). When there is an
action, a subcopy repeats its URL. HTML parts escape every value. The
subject defaults to the type's base name in title case (`Invoice Paid`).
As `SimpleMessage::line` does, each line's own lines are trimmed and
joined with spaces.

`markdown.forNotifications(&notifier)` renders those messages as Laravel
does, through the `notifications::email` Markdown view (see Markdown mail)
with the `MailMarkdown` theme. The view receives `SimpleMessage::toArray()`
as a struct: `level`, `subject`, `greeting`, `salutation`, `introLines`,
`outroLines`, `actionText`, `actionUrl`, and `displayableActionUrl`.
`resources/views/vendor/notifications/email.blade.html` overrides it, and
`notification.markdown("mail.invoice.paid")` names another view for one
notification, and `notification.theme("custom")` (`MailMessage::theme`)
renders that notification with another theme and leaves the
`MailMarkdown` theme unchanged. Both survive queueing. Without `forNotifications`, a notification with a markdown
view throws when the mail channel sends it, and the others use the plain
layout described above. The `MailMarkdown` must outlive the notifier's
sends.
`mailUsing(&message)` sends a copy of your own `MailMessage` instead, as
`toMail()` returning a mailable. Notifiables without an address get no
mail, as in Laravel.

The database channel inserts a row into Laravel's `notifications` table
(`make:notifications-table`). The row holds a UUID, the type, the
notifiable's morph type and key, the `data` JSON from `data(json)` or
compact `dataFrom<T>`, a null `read_at`, and `Y-m-d H:i:s` UTC timestamps.
`notifications(&user)` and `unreadNotifications(&user)` return
`DatabaseNotification` rows, newest first. `count`, `unreadCount`,
`markAsRead(id)`, `markAsUnread(id)`, `markAllAsRead(&user)`, and
`deleteNotification(id)` cover the Notifiable trait's helpers.

`notifier.fake()` records sends instead, as `Notification::fake()`.
`assertSentTo`, `assertSentToTimes`, `assertNotSentTo`,
`assertSentOnDemand`, `assertSentTimes`, `assertNothingSent`,
`assertNothingSentTo`, and `assertCount` throw Laravel's messages, and
`sentVia(&user, type, channel)` checks the channels used. Other channels,
such as broadcast, SMS, and Slack, are not implemented yet.

`notifier.queue(&user, &notification, &queue, &options)` sends a
`ShouldQueue` notification: it pushes one
`Illuminate\Notifications\SendQueuedNotifications` job per channel, all
carrying the notification id it returns, and the worker delivers them
after `notifier.handleQueued(&queue)`. The job data holds the notifiable,
the notification and any custom mail message as JSON. A faked notifier
records queued notifications as sent.

## File storage

Import `Storage`, `Disk`, and `StorageCommands` from `bpl-laravel/storage`.
`Storage.fromEnvironment(basePath)` configures Laravel's default local
disks. `local` lives at `storage/app/private`. `public` lives at
`storage/app/public` and is served from `APP_URL/storage`.
`FILESYSTEM_DISK` names the default disk that `defaultDisk()` returns.
`storage.disk("name")` returns a borrowed `*Disk`. An unknown name throws
`Disk [name] does not have a configured driver.`, and
`addDisk(name, root, url)` adds another local disk.

```bpl
local storage: Storage = Storage.fromEnvironment(".");
local disk: *Disk = storage.disk("public");
disk.put("avatars/1.png", contents);
local url: String = disk.url("avatars/1.png");
```

Paths are normalized as Flysystem does: `.` and empty segments drop and
`..` climbs. Climbing above the root throws `Path traversal detected:
<path>`, and control characters throw `Corrupted path detected: <path>`.
`put` and `putBytes` create parent directories and return `false` on
failure. `get` returns a `String` whose data is null when the file is
missing. `getBytes`, `exists`, `missing`, `fileExists`, `directoryExists`,
`append(path, data, separator)`, `prepend`, `delete`, `copy`, `move`,
`size`, `lastModified`, `path`, `url`, `makeDirectory`, and
`deleteDirectory` follow the facade. `files(dir, recursive)`, `allFiles`,
`directories`, and `allDirectories` return root-relative paths sorted by
path, and skip symbolic links. Deleting a missing file or directory counts
as success, as Flysystem's local adapter does. A disk without a URL
returns `/storage/<path>` from `url`, as `getLocalUrl` does.

Visibility follows Flysystem's local adapter:

- **Permissions:** public files are 0644 and private files 0600. Public
  directories are 0755 and private ones 0700.
- **Reading and changing:** `setVisibility(path, "public"|"private")` and
  `getVisibility(path)` (`private` for 0600 files and 0700 directories,
  otherwise `public`). `putWithVisibility(path, contents, visibility)` is
  `Storage::put($path, $contents, 'public')`.
- **Disk options:** `withVisibility(visibility)` and
  `withDirectoryVisibility(visibility)` are the disk's `visibility` and
  `directory_visibility` options. The `public` disk has
  `visibility: public`.
- **New files:** with a visibility option set, every file written gets its
  permissions. Otherwise files keep the umask's.
- **New directories:** they get the directory visibility, else the
  visibility, else private, so the `local` disk creates 0700 directories
  as Laravel does.
- **Copies:** `copy` keeps the source's visibility.

`storage.fake("public")` swaps the disk for an emptied
`storage/framework/testing/disks/public` directory and keeps its URL and
visibility options, as `Storage::fake()` does. `assertExists`, `assertExistsWith(path, content)`,
`assertMissing`, `assertCount(path, count, recursive)`, and
`assertDirectoryEmpty` throw Laravel's messages.

`StorageCommands.new(basePath).register(&console)` adds `storage:link`
(`--force` replaces an existing link). It creates the relative
`public/storage` link to `storage/app/public` and prints Laravel's
messages. `storage:unlink` removes it. The Notes starter registers both.
Cloud disks (S3, FTP, SFTP) and streams are not implemented yet.

### Serving files and temporary URLs

`disk.response(res, path, name)` sends a file inline, and
`disk.download(res, path, name)` sends it as an attachment, as
`Storage::response` and `Storage::download` do. Both set Content-Type,
Content-Length and Content-Disposition. Pass `nullptr` for `name` to use
the file's own name. The disposition has an ASCII fallback name without `%`,
which transliterates Latin-1 letters (é is e, ß is ss), plus a UTF-8
`filename*` when the two differ. A missing file throws
`Unable to read file from location: <path>.`.

The `local` disk from `Storage.fromEnvironment` has Laravel 11's
`serve` option. Other disks can opt in with `disk.serving(true)`.
`storage.serveFiles(&group, &urls)` is FilesystemServiceProvider's
`serveFiles`. It registers `GET /storage/{path}` (or the path of the disk's
URL) named `storage.<disk>` for each serving disk. Its `path` parameter is
a catch-all.

```bpl
local urls: UrlGenerator = UrlGenerator.fromEnvironment(&app.routes);
local storage: Storage = Storage.fromEnvironment(".");
local web: RouteGroup = app.group("");
storage.serveFiles(&web, &urls);
local link: String = storage.disk("local").temporaryUrl("reports/q1.pdf", 300);
```

`disk.temporaryUrl(path, seconds)` is `Storage::temporaryUrl`. It returns
the generator's root followed by a relative temporary signed route, which
Laravel's ServeFile accepts. Disks that are not served, or are served
before `serveFiles` runs, throw `This driver does not support creating
temporary URLs.`. `providesTemporaryUrls()` reports which case applies.

The route:

- requires a valid relative signature, unless the disk's visibility is
  `public`;
- answers 403 to a bad or expired signature, or 404 when `APP_ENV` is
  `production` or unset;
- answers 404 for missing files and path traversal;
- serves files with `Cache-Control: max-age=0, must-revalidate, no-cache,
no-store, private` and a sandboxing `Content-Security-Policy`.

The routes borrow the disks and the generator, so keep both alive and do
not replace a served disk afterwards.

## HTTP client

Import `Http`, `PendingRequest`, `ClientResponse`, `HttpData`, and
`RecordedRequest` from `bpl-laravel/http`. `Http.new()` is the factory
behind Laravel's `Http` facade. `http.request()` starts a `PendingRequest`
(destroy it after use) that sends through `bpl-http-client`, with HTTPS
through `bpl-tls`:

```bpl
local request: PendingRequest = http.request();
request.baseUrl("https://api.example.com").withToken(token, nullptr).acceptJson().retry(3, 100, true);
local data: HttpData = HttpData.new();
data.set("name", "Taylor").setInt("age", 40).setBool("admin", true);
local response: ClientResponse = request.post("users", &data);
if (response.successful()) {
    printf("%s\n", response.json("data.id").asString(""));
}
response.destroy();
```

`HttpData` holds the request's data array. Values are strings, integers,
booleans, or raw JSON (`setJson`). `get` and `head` send it as the query
string. `post`, `put`, `patch`, and `delete` send it as the body: JSON by
default, as json_encode writes it (an empty array is `[]`), or form fields
after `asForm()`. `delete` sends no body without data, and
`withBody(content, type)` sends a raw body. `withHeader`, `withUserAgent`,
`withToken(token, type)` (`Bearer` by default), `withBasicAuth`, `accept`,
`acceptJson`, `withQueryParameter`, and `timeout(seconds)` (30 by
default) complete the options. Requests send Guzzle's `User-Agent`. A
relative URL joins the base URL.

`attach(name, contents, filename, contentType)` adds a file and switches
the request to `multipart/form-data`. `attachBytes(name, data, length,
filename, contentType)` takes binary contents, and `asMultipart()` sends
the data fields alone as parts. The body follows Guzzle's MultipartStream:

- The boundary is 40 hex digits.
- The data fields come first, then the files, as Laravel merges them.
- Each part has a `Content-Disposition` with `name` and, for a file, the
  basename of `filename`.
- Each non-empty part has a `Content-Length`.
- A file has a `Content-Type`: the one given, else one guessed from its
  extension (`application/octet-stream` when unknown).
- Booleans are sent as `1` or an empty string.

```bpl
request.attach("avatar", contents, "photo.jpg", nullptr).post("/profile", &data);
```

`ClientResponse` offers `status`, `body`, `header`, `ok`, `successful`,
`redirect`, `failed`, `clientError`, and `serverError`. `json(key)`
returns the decoded body, or the value at a dotted key, as a `JsonValue`
the response owns (null when absent). `throwIfFailed()` throws the
`RequestException` message for 4xx and 5xx responses: `HTTP request
returned status code 404:` followed by the body, cut to 120 characters.
`retry(times, sleepMilliseconds, throw)` retries connection failures and
failed responses. After the last attempt it throws that message, unless
`throw` is false. A connection failure that remains throws the
transport's error.

`http.fake()` answers every request with an empty 200 response and
records it, as `Http::fake()` does. `http.stub(pattern)` fakes URLs
matching a `*` pattern (a leading `*` is implied, so `github.com/*`
matches any scheme). On the stub, `respond(status, body)` always answers
the same way, `push(status, body)` builds a sequence, `whenEmpty` answers
once the sequence runs out (otherwise Laravel's `A request was made, but
the response sequence is empty.`), and `header(name, value)` adds a
header to the latest response. `preventStrayRequests()` makes unmatched
requests throw `Attempted request to [url] without a matching fake.`.
While faking, `assertSent(|r: *RecordedRequest| ret bool { ... })`,
`assertNotSent`, `assertSentCount`, `assertNothingSent`, and
`assertSequencesAreEmpty` throw Laravel's messages. `RecordedRequest`
exposes `method`, `url`, `body` (`bodyLength` counts its bytes), `header`,
`hasHeader`, `isJson`, `isForm`, `isMultipart`, `hasFile(name, contents,
filename)` (null arguments match anything), and `data(key)`. Guzzle
middleware callables (`withMiddleware`) are not implemented.

`http.pool(build, concurrency)` is `Http::pool`. `build` receives the
`*Pool` and queues requests: `pool.named("key")` is `$pool->as('key')`
(`as` is a BPL keyword) and returns a pending request to configure.
`pool.get(url, query)`, `post`, and the other verbs queue unnamed
requests. Sending a queued request returns an empty placeholder
response. Once `build` returns, the requests run on their own threads,
at most `concurrency` at a time (all at once for 0). While faking, they
run one after another, so stubs and recordings keep their order.

Results are keyed as PHP keys the returned array:

- `pool.response("key")` reads a named result, and `pool.at(index)`
  reads the `index`th unnamed request's result.
- Both return null when the request failed. Read its
  `ConnectionException` message (or another exception's) with
  `pool.error("key")` or `pool.errorAt(index)`.

Destroy the pool after use. `Pool.new(&http)` with `pool.send(concurrency)`
builds a pool without a callback.

```bpl
frame build(pool: *Pool) {
    pool.named("users").withToken(token, "Bearer").get("https://api.test/users", nullptr);
    pool.get("https://api.test/stats", nullptr);
}

local pool: Pool = http.pool(build, 0);
local users: *ClientResponse = pool.response("users");
pool.destroy();
```

Redirects are followed as Guzzle's `RedirectMiddleware` does, up to five
times:

- A 303, or a 301/302 for a method other than GET, HEAD, or OPTIONS,
  becomes a GET without a body or `Content-Type`. A 301/302 for a safe
  method also drops the body. A 307 or 308 keeps the method and body.
- A relative `Location` resolves against the request URL.
- `Authorization` and `Cookie` headers are dropped when the redirect
  changes the scheme, host, or port.
- Past the limit, the request throws `Will not follow more than N
redirects`. `maxRedirects(count)` changes the limit, and
  `withoutRedirecting()` returns the 3xx response itself.
- While faking, stub responses redirect too, and every hop is recorded
  as its own request.

Each request, and each redirect hop, passes the layers of Laravel's
handler stack in order:

1. The cookie jar adds a `Cookie` header.
2. `beforeSending(callback)` callbacks run.
3. While faking, the request is recorded, so assertions see changes from
   the callbacks but not from request middleware.
4. `withRequestMiddleware(callback)` callbacks change the request, in
   the order they were added.
5. A stub or the network answers.
6. `withResponseMiddleware(callback)` callbacks change the response, the
   last one added first.
7. The jar keeps the response's cookies.

Request callbacks receive the `*RecordedRequest` and may change it with
`withHeader`, `withoutHeader`, `withBody`, `withMethod`, and `withUrl`.
Response callbacks receive the `*ClientResponse` and may use
`withStatus`, `withHeader`, `withoutHeader`, and `withBody`.

```bpl
frame traced(request: *RecordedRequest) {
    request.withHeader("X-Trace", "1");
}

http.request().withRequestMiddleware(traced).get("https://example.com", nullptr);
```

`withCookies(&cookies, domain)` puts the `HttpData` pairs into the
pending request's `CookieJar` for `domain`, with path `/`. From then on
the jar works as Guzzle's:

- Matching cookies are sent with every request and redirect: the domain
  or a subdomain, the path or one below it, and secure cookies only over
  HTTPS.
- `Set-Cookie` responses update the jar. A cookie whose `Domain` does
  not match the host is ignored. The path defaults to the request path's
  directory, and `Max-Age=0` removes the cookie. `Expires` is not read,
  so such a cookie lasts as long as the jar.

`response.cookies()` returns the jar after that response.
`getCookieByName`, `count`, and `at` read it, and each `SetCookie` has
`getName`, `getValue`, `getDomain`, `getPath`, and `getSecure`.

## HTTP tests

`bpl-laravel/testing` follows Laravel's HTTP tests. A `TestClient`
borrows the application and sends each request through it in process,
the way the server would: request hooks, static files, the router and its
middleware, then the completion callbacks. An exception becomes a 500
"Internal server error" response. Each request returns a `TestResponse`,
whose assertions chain and throw Laravel's (or PHPUnit's) message when
they fail. The response owns that message, so callers never free it.

```bpl
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [HttpData] from "bpl-laravel/http";

local client: TestClient = TestClient.new(&app);
local page: TestResponse = client.get("/");
page.assertOk().assertSee("Hello & welcome").assertHeader("Content-Type", "text/html; charset=utf-8");
page.destroy();

local data: HttpData = HttpData.new();
data.set("name", "Ada");
local created: TestResponse = client.withToken("secret", nullptr).postJson("/users", &data);
created.assertCreated().assertJsonPath("name", "\"Ada\"").assertJsonCount(2, nullptr);
created.destroy();
data.destroy();
client.destroy();
```

The client sends `get`, `getJson`, `head`, `options`, `post`, `put`,
`patch` and `delete` with form bodies, their `...Json` variants (a JSON
body and `Accept: application/json`), and `call(verb, uri, body,
contentType, json)` for raw bodies. `withHeader`, `withoutHeader`,
`withToken(token, kind)` (Bearer when `kind` is null),
`withCookie`, `withUnencryptedCookie` and `followingRedirects` (GET
requests for redirects within the application) configure later requests.
After `withEncrypter(&encrypter)`, `withCookie` values are encrypted as
`EncryptCookies` expects, and `assertCookie` decrypts response cookies.

`TestResponse` has `status()`, `content()`, `header(name)` and
`json(path)`, and these assertions:

- Status: `assertStatus(code)`, `assertOk`, `assertCreated`,
  `assertAccepted`, `assertNoContent` (also an empty body), the redirect,
  4xx and 5xx names Laravel uses (`assertFound`, `assertNotFound`,
  `assertForbidden`, `assertUnprocessable`, `assertTooManyRequests`, ...),
  and the ranges `assertSuccessful`, `assertClientError` and
  `assertServerError`. A failed 422 lists the validation errors.
- Redirects: `assertRedirect(uri)` (any redirect when `uri` is null),
  `assertLocation` and `assertRedirectContains`, comparing URLs on
  `http://localhost`.
- Headers and content: `assertHeader(name, value)`,
  `assertHeaderMissing`, `assertContent`, `assertDownload(filename)`, and
  `assertSee`, `assertDontSee`, `assertSeeText`, `assertDontSeeText` and
  `assertSeeInOrder`, which escape the value with `e()` first, and
  `assertSeeHtml`/`assertDontSeeHtml`, which do not.
- JSON (expected values are JSON text): `assertJson` (a subset; list
  items compare by position), `assertExactJson`, `assertJsonPath`,
  `assertJsonMissingPath`, `assertJsonCount(count, key)`,
  `assertJsonFragment`, `assertJsonMissing`, `assertJsonStructure`
  (with `*` for every item), `assertJsonValidationErrorFor`,
  `assertJsonMissingValidationErrors`, `assertInvalid` and `assertValid`.
- Cookies: `assertCookie(name, value)`, `assertPlainCookie` and
  `assertCookieMissing`.

### Sessions and authentication in tests

`client.withSessionStore(store.forTesting())` tells the client which
`SessionStore` the application uses. The client then keeps the session
cookie between requests, including after a rotation on login, so one test
sees one session, as Laravel's array driver does. `withSession(key,
value)` stores a value before the next request, `flushSession()` starts
over, and `client.session(key)` reads the current value.

`actingAs(identifier, guard)` logs a user in for a `SessionGuard` (`"web"`
when `guard` is null) by its provider identifier. `assertAuthenticated`,
`assertGuest` and `assertAuthenticatedAs` check the client's session.

```bpl
client.withSessionStore(store.forTesting()).actingAs("1", nullptr);
local response: TestResponse = client.post("/profile", nullptr);
response.assertRedirect("/profile").assertSessionHasErrors("name").assertSessionHasInput("email", nullptr);
response.destroy();
client.assertAuthenticatedAs("1", nullptr);
```

Responses then also have `assertSessionHas(key, value)`,
`assertSessionMissing`, `assertSessionHasInput`, `assertSessionHasErrors`,
`assertSessionDoesntHaveErrors` and `assertSessionHasNoErrors`, which read
the session after the request, flash data included. `assertInvalid` and
`assertValid` read the session's errors for responses that are not JSON.

### View assertions

Views record what they render for a request once they have a recorder.
Give the same recorder to the client, and each response knows its view:

```bpl
local recorder: ViewRecorder = ViewRecorder.new();
views.recordInto(&recorder);
client.withViewRecorder(&recorder);
local page: TestResponse = client.get("/posts/1");
page.assertViewIs("posts.show").assertViewHas("author.name", "\"Ada\"").assertViewMissing("draft");
page.destroy();
```

`assertViewHas(key, json)` reads a dotted key from the view's data, which
is encoded the way `@json` encodes it, and compares it with `json` loosely,
as `assertEquals` does. A null `json` only requires the key.
`assertViewMissing` requires the key to be absent. A response that
rendered no view fails these assertions with "The response is not a
view." Import `ViewRecorder` from `bpl-laravel/testing`.

### Fluent JSON

`assertJsonWith(callback)` is `assertJson` with a closure. The callback
receives an `AssertableJson` for the response JSON:

```bpl
frame user(json: *AssertableJson) {
    json.whereType("id", "integer").where("name", "\"Ada\"").missing("password").etc();
}

frame users(json: *AssertableJson) {
    json.hasWith("data", 2, user).where("meta.total", "2");
}

response.assertJsonWith(users);
```

- `has(key)`, `hasCount(key, n)`, and `hasWith(key, n, callback)`. The
  last scopes into the first of `n` items, or into the property itself
  when `n` is negative.
- `count(key, n)` and `countItems(n)`.
- `where(key, json)` and `whereNot(key, json)`, which compare identical
  JSON with object keys sorted.
- `whereType(key, "integer|null")`, with PHP's type names: string,
  integer, double, boolean, array and null.
- `missing(key)`.
- `hasAll(&keys)`, `hasAny(&keys)` and `missingAll(&keys)`, which take an
  `Array<string>`. `hasAny` fails with "None of properties [a, b] exist.".
- `whereAll(&bindings)`, where the array alternates keys and expected JSON
  values.
- `whereContains(key, json)`. Each expected value, either the items of a
  JSON list or the value itself, must be strictly equal to one of the
  property's items or to an item's `key` field. A scalar property counts
  as one item, and a missing property searches the current scope. Failures
  read "Property [tags] does not contain [z, 1].", with values converted to
  strings as PHP does.
- `scope(key, callback)`, `first(callback)` and `each(callback)`.
- `etc()`.

As in Laravel, a scope fails when it ends with properties it never
touched ("Unexpected properties were found in scope [data.0]."), unless
it called `etc()`. A root list is not checked.

## Localization

Import `Translator`, `Replacements`, and `Lang` from
`bpl-laravel/translation`. As in Laravel, whole-string lines live in
`lang/<locale>.json`, and short-key lines live in group files read with keys
such as `messages.welcome` or nested `validation.custom.email.required`. A
group is Laravel's PHP file `lang/<locale>/<group>.php`:

```php
<?php

return [
    'welcome' => 'Welcome, :name!',
    'apples' => '{0} None|[1,19] Some|[20,*] Many',
    'states' => ['draft' => 'Draft', 'published' => 'Published'],
];
```

`lang:publish`, registered by `MakeCommands`, writes Laravel 13's
`auth.php`, `pagination.php`, `passwords.php`, and `validation.php` to
`lang/en`. It keeps files that exist unless `--force` is given, and
`--existing` overwrites only the files already published.

The PHP reader supports the subset these files use:

- the `<?php` tag, `declare(...)` and comments;
- `return [...]` or `array(...)`;
- single- and double-quoted strings with PHP's escapes, and `.`
  concatenation of literals;
- integers, floats, booleans and null;
- nested arrays, with PHP's implicit and integer keys (`list.0`).

Any other PHP, such as variables or function calls, throws `Invalid PHP
array file: <reason> on line <n>`. When a group has no `.php` file,
`lang/<locale>/<group>.json` with the same structure is read instead (a
bpl-laravel extension).

`Translator.new("lang", "en")` or `Translator.fromEnvironment("lang")`
(`APP_LOCALE` and `APP_FALLBACK_LOCALE`, both `en` by default) loads files on
first use. `get(key, &replace)` returns an owned `String`: the locale's JSON
line, then its group line, then the fallback locale's group line, or the
key itself. `Replacements.new().set("name", value)` fills `:name`, `:Name`
(first letter uppercased), and `:NAME` (uppercased), preferring the
longest name at each colon. `choice(key, count, &replace)` follows
`trans_choice`: forms separated by `|`, explicit `{n}` and `[a,b]`
conditions (with `*` for an open end), otherwise the locale's plural rule
from Laravel's `MessageSelector`, with `:count` set to the number. `has`,
`hasForLocale`, `setLocale`, `getLocale`, `setFallback`, and `flush`
complete the API. `Lang.use(&translator)` installs it for `Lang.get`,
`Lang.choice`, and the `__(key, &replace)` and `transChoice` helpers.

In Blade, `views.useTranslator(&translator)` enables `{{ __('key') }}`,
`{{ trans('key', ['name' => $user]) }}`, and
`{{ trans_choice('key', $count) }}` (a collection counts its items), and
the unescaped `@lang('key')` and `@choice('key', $count)` directives.

Packages register their lines as Laravel's service providers do.
`translator.addNamespace("courier", "vendor/courier/lang")` makes
`courier::messages.welcome` read `vendor/courier/lang/<locale>/messages.php`.
The application's `lang/vendor/courier/<locale>/messages.php` overrides
those lines with `array_replace_recursive`, so nested arrays merge key by
key and lists merge by index. Fallback locales apply. A namespace that
was never added leaves the key untranslated.
`translator.addJsonPath("vendor/courier/lang")` adds a package's
`<locale>.json` strings, which the application's `lang/<locale>.json`
overrides line by line.

## Providers and ownership

Define a typed services struct for the dependencies your application uses.
Each `Provider<T>` supplies a `register: Func<void>(*T)` hook and a
`start: Func<void>(*T, *Application)` hook. Put them in an
`Array<Provider<T>>` and call `boot<T>(&app, &services, &providers)`.
All registration hooks run before any start hook. Use start hooks to register
routes and middleware or to connect services. A failed boot leaves cleanup
to the owning bootstrap frame. Create a fresh application before retrying.

Route paths and names are copied when registered. Bound controllers and
middleware borrow their original storage. Keep the application, services,
and referenced values in place until the server stops. Destroy the
application before destroying any state its handlers borrow.

## Console commands

Create a `Console` with the program name, call `register(name, description,
handler)` for each command, and return `console.run(argc, argv)` from
`main`. The console prints registered commands for `--help`. Each handler
receives the argument count and array after the command name, and returns
the process exit code. The console borrows command names, descriptions, and
captured handler state for its lifetime.

The Notes starter declares its commands in `routes/console.bpl`. Run
`./notes --help` to see them.

## Generators

`MakeCommands.new(basePath)` adds Artisan's `make:*` generators to a
`Console` through `generators.register(&console)`. The paths follow the Notes
starter layout under `basePath`:

| Command                                                                  | Writes                                                                            |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `make:migration add_votes_to_users_table`                                | `database/migrations/<YYYY_MM_DD_HHMMSS>_add_votes_to_users_table.bpl`            |
| `make:model Post [-m]`                                                   | `app/models/post.bpl`, plus a `create_posts_table` migration with `-m`            |
| `make:controller PostController [--resource\|--api]`                     | `app/http/controllers/post_controller.bpl`                                        |
| `make:request StorePostRequest`                                          | `app/http/requests/store_post_request.bpl`                                        |
| `make:middleware EnsureTokenIsValid`                                     | `app/http/middleware/ensure_token_is_valid.bpl`                                   |
| `make:view posts.index`                                                  | `resources/views/posts/index.blade.html`                                          |
| `make:cache-table`                                                       | a `create_cache_table` migration for the database cache store                     |
| `make:job SendWelcomeEmail`                                              | `app/jobs/send_welcome_email.bpl`, plus the `app/jobs.bpl` registry               |
| `make:seeder UserSeeder`                                                 | `database/seeders/user_seeder.bpl`, plus `database/seeders.bpl`                   |
| `make:factory PostFactory [--model=Post]`                                | `database/factories/post_factory.bpl`                                             |
| `make:observer PostObserver [--model=Post]`                              | `app/observers/post_observer.bpl`                                                 |
| `make:mail OrderShipped [--markdown=mail.shipped]`                       | `app/mail/order_shipped.bpl`, plus the Markdown view                              |
| `make:notification InvoicePaid`                                          | `app/notifications/invoice_paid.bpl`                                              |
| `make:notifications-table`                                               | a `create_notifications_table` migration for the database channel                 |
| `make:queue-table`                                                       | a `create_jobs_table` migration for the database queue                            |
| `make:queue-failed-table`                                                | a `create_failed_jobs_table` migration                                            |
| `make:queue-batches-table`                                               | a `create_job_batches_table` migration                                            |
| `make:event OrderShipped`                                                | `app/events/order_shipped.bpl`                                                    |
| `make:listener SendShipmentNotification --event=OrderShipped [--queued]` | `app/listeners/send_shipment_notification.bpl`                                    |
| `make:command SendEmails [--command=app:send-emails]`                    | `app/console/commands/send_emails.bpl`, plus `app/console/commands.bpl`           |
| `make:policy PostPolicy [--model=Post]`                                  | `app/policies/post_policy.bpl`                                                    |
| `make:rule Uppercase`                                                    | `app/rules/uppercase.bpl`                                                         |
| `make:cast AsSlug`                                                       | `app/casts/as_slug.bpl`                                                           |
| `make:component Alert [--view]`                                          | `app/view/components/alert.bpl` and `resources/views/components/alert.blade.html` |
| `make:enum Status [--string\|--int]`                                     | `app/enums/status.bpl` (or `app/enumerations/`, or `app/`)                        |
| `make:class Slugger [--invokable]`                                       | `app/slugger.bpl`                                                                 |
| `make:interface Shape`                                                   | `app/contracts/shape.bpl` (or `app/interfaces/`, or `app/`)                       |
| `make:exception NotFoundException [--render] [--report]`                 | `app/exceptions/not_found_exception.bpl`                                          |
| `make:test UserTest [--unit]`                                            | `tests/feature/user_test.bpl` (or `tests/unit/`)                                  |
| `lang:publish [--existing] [--force]`                                    | `lang/en/{auth,pagination,passwords,validation}.php`                              |

Class names are StudlyCase and file names are their snake_case form.
Migration names are snake_case. As in Laravel, `create_<table>_table` gets a
`schema.create` stub and `..._to_<table>_table`, `..._from_<table>_table`
and `..._in_<table>_table` get `schema.table` stubs. Migration timestamps use
UTC. A model gets a struct with an `id`, a decoder and release frame for
`ModelQuery`, and a repository named after its table (`Posts`) whose `query()`
targets the regular English plural of the model name. `--resource` adds the
seven browser actions and `--api` the five API actions. Each action is a
bound frame taking `(*Request, *Response)`, ready for a route file. A request
gets a struct, a validation frame, and a form decoder for `FormRequest`.

Generators never overwrite a file. They exit with 1 when the file, or a
migration with the same name, already exists, and with 2 and a usage line
when an argument is invalid.

A generated job holds a data struct, a `handle` frame and a `register`
frame. `make:job` also rewrites `app/jobs.bpl`, whose `defineJobs(queue)`
calls every job's `register`. The starter passes it to `QueueCommands`.
`make:seeder` likewise writes a seeder with `run` and `register` frames and
rewrites `database/seeders.bpl`, whose `defineSeeders(seeders)` the starter
passes to `MigrationCommands.seeders`. `make:factory` writes a
`definition` and a `factory(&repository)` frame for the model named by
`--model` or by the class name without `Factory`. `make:mail` writes a `build(message)` frame that names the mailable and
sets its subject from the class name ("Order Shipped"). With
`--markdown=mail.shipped` it also writes Laravel's Markdown mail stub to
`resources/views/mail/shipped.blade.html`, a content struct for the view's
`$url`, and a `build(message, markdown)` frame that renders it with
`MailMarkdown`. `make:notification`
writes a `create()` frame with the stub's mail channel, lines, and action.

The remaining generators follow Laravel's stubs:

- `make:event` writes an empty event struct for `events.dispatch<T>`.
- `make:listener` requires `--event`. It writes a `handle(*Event)` frame
  and a `register(events)` frame that attaches it with `listenAs` under
  its `App\Listeners\<Name>` class name. With `--queued`,
  `register(events, queue)` attaches it with `listenQueued` as a
  `ShouldQueue` listener.
- `make:command` writes `handle(argc, argv)` and `register(console)` with
  the signature `app:<kebab-name>`, or the `--command` value, and the
  description `Command description`. It rewrites
  `app/console/commands.bpl`, whose `defineCommands(console)` the starter
  calls, as Laravel loads `app/Console/Commands`.
- `make:policy` writes a policy struct whose `viewAny`, `view`, `create`,
  `update`, `delete`, `restore`, and `forceDelete` abilities deny until
  implemented, and a `register(gate)` method for a `Gate<User, Model>`.
  The model is `--model` or the name without `Policy`; `User` comes from
  `app/models/user.bpl`.
- `make:rule` writes a `validate(attribute, value)` closure rule for
  `validator.ruleUsing`.
- `make:cast` writes a `CastsAttributes<String>` struct with `get` and
  `set`.
- `make:component` writes a class-based component struct with a
  `register(views)` frame for `<x-alert>` and its view. `--view` writes
  only the view, an anonymous component. The view holds the stub's
  `<div>` with a fixed quotation in place of Laravel's random one.
- `make:enum` writes an enum with one placeholder case, because BPL enums
  need a case. `--string` and `--int` note that a backed enum's values
  are listed with `EnumCast.backedBy`.
- `make:class` writes a struct with a `new()` constructor; `--invokable`
  adds `invoke()`. `make:interface` writes an empty `spec`.
- `make:exception` writes `raise()`, which throws
  `App\Exceptions\Name`, and `matches(message)`, which accepts that
  message alone or followed by `: details`. `--report` adds a `report`
  callback that stops the default logging, as a `report()` method does.
  `--render` adds a `render` callback that falls back until it sends a
  response. Either flag adds `register(exceptions)`.
- `make:test` writes a file of `bpl test` frames. The feature stub sends
  `GET /` through a `TestClient` and asserts status 200 against a
  placeholder route, to be replaced by the application's own routes; the
  `--unit` stub asserts with `std/assert.bpl`. Names ending in `Test`
  give the `*_test.bpl` files `bpl test tests` runs.

BPL cannot discover modules at run time, so `make:migration` also rewrites
`database/migrations.bpl`. That file imports every migration in
`database/migrations/` under a namespace, ordered by file name, and registers
its exported `up` and `down` frames. Rebuild the application to pick up new
migrations. Do not edit the registry by hand; rename or delete a migration
file and run `make:migration` again to rewrite it.

## Application key

`KeyCommands.new(basePath).register(&console)` adds `key:generate`. The
command creates a random key for `APP_CIPHER` and writes it to the
environment file the application loads (`.env.<APP_ENV>` or `.env`).

- As with Laravel's replacement pattern, only lines starting with
  `APP_KEY=<the key the process booted with>` are replaced.
- If no such line exists, the command prints `Unable to set application key.
No APP_KEY variable was found in the .env file.` and exits with 1.
- `--show` prints a key without writing anything.
- In production, replacing an existing key requires `--force`. Without it,
  the command prints `Command cancelled.` and exits with 1, where Artisan
  would ask for confirmation.

## Design sources and scope

The provider ordering and directory layout come from Laravel PHP. First-party
Laravel Go and Laravel Rust both keep route files and a command workflow while
using native typed handlers. Goravel illustrates explicit startup around
Go's HTTP layer. BPL follows those conventions with typed service structs and
bound frames, and uses the existing BPL packages for storage and validation.

- [Laravel request lifecycle](https://laravel.com/php/docs/lifecycle)
- [Laravel service providers](https://laravel.com/php/docs/providers)
- [Laravel Go](https://laravel.com/blog/introducing-laravel-for-go)
- [Laravel Rust](https://laravel.com/blog/introducing-laravel-for-rust)
- [Goravel request lifecycle](https://docs.goravel.dev/architecture-concepts/request-lifecycle.html)

BPL Laravel uses bpl-express's Linux HTTP implementation. Remaining work
includes job middleware, queued listeners, Redis caches,
and the remaining
Artisan generators.
