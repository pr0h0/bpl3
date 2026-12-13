# BPL3 implementation status and backlog

Reviewed against source and regression tests on 2026-10-25. This is the canonical
feature-status list; [PLAN.md](PLAN.md) describes priorities rather than repeating
this inventory. Checked items describe implemented behavior, not a guarantee that
all related enhancements or platform support are complete.

## Implemented compiler and language features

- [x] LLVM IR generation, native compilation through Clang, optimization levels,
      target triples, and function attributes.
- [x] Peggy parser with source locations and multiple-error recovery when
      `collectAllErrors` is enabled (`tests/ParserRecovery.test.ts`).
- [x] Declaration hoisting, explicit local types, aliases, type compatibility,
      casts, integer literal range checks, and missing-return analysis.
- [x] Same-scope redeclaration errors, outer-scope shadowing warnings, unused
      variable diagnostics with `_` suppression, and unreachable-code checking.
- [x] Structs, inheritance, methods with explicit `this`, constructors,
      explicit destructors, and implicit initialization through an instance `new`.
- [x] `@[auto_destroy]` destructors for variables, the values they own and
      temporaries, on every exit including exceptions, with owning copies
      rejected (`tests/OwningTemporaries.test.ts`). Missing: replacing an owning
      value by assignment, moves out of fields and locals, owning enum payloads.
- [x] Generic functions, structs, enums, constraints, monomorphization, and
      generic-aware operator overload resolution. Inference is context-dependent;
      examples should retain explicit local types and generic arguments.
- [x] Specs/interfaces, function overloads, operator overloads, tuples, arrays,
      and pointer operations.
- [x] Imports/exports, namespace imports, module resolution, cached compilation,
      and linking. `--cache --jobs N` splits the program's IR into one object per
      module (`compiler/backend/LlvmModuleSplitter.ts`) and compiles them in a
      bounded pool; other builds compile one object.
- [x] Enums with unit/tuple/struct variants, payloads, equality, methods, guards,
      exhaustiveness diagnostics, and `match<Type>` checks.
- [x] Nested enum tuple-variant and tuple patterns
      (`tests/NestedEnumPatternMatching.test.ts`, `tests/NestedTupleMatch.test.ts`).
      Struct-variant pattern fields currently use simple bindings.
- [x] `is`/`as` expressions and direct branch narrowing for supported type checks.
      User-defined `ret value is Type` guard syntax is not implemented.
- [x] `loop`, C-style loops, switch, block scope, const checking, try/catch/throw,
      and scope-bound LIFO `defer` cleanup.
- [x] Closures/lambdas with captures and bound methods. `Func` is a raw function
      pointer; `Lambda` carries a function and capture context. Writes to a
      captured value through its address or a mutating pointer-receiver
      method are accepted and lost when the call returns (BUG-951, open).
- [x] Homogeneous `...T` variadics packed as `T*` plus count, and heterogeneous
      `...Any` arguments.
- [x] Backtick string interpolation with `${expression}`, lowered to `String`
      operations; see [the interpolation guide](../54-string-interpolation.md).
- [x] Inline assembly flavors `intel`, `att`, `llvm`, and `raw`, including operand
      interpolation, explicit LLVM constraints, clobbers, and flavor-specific emission.
      LLVM/Clang validate assembly content; BPL does not provide a full assembler.
- [x] Reflection metadata through `typeof`, `TypeInfo`, `FieldInfo`, and
      `MethodInfo` (`lib/reflection.bpl`, `tests/TypeReflection.test.ts`).
- [x] DWARF debug metadata, source locations, type descriptors, and variable
      declarations through `DebugInfoGenerator` and the `--dwarf`/`--debug` options.

## Implemented tools and runtime

- [x] CLI build/run/check/test, AST/LLVM output, eval/stdin (which run the
      program), formatter, linter, documentation generation, shell completions
      generated from the command definitions, and toolchain doctor. `bpl new`
      scaffolds tests for `bpl test`.
- [x] Lint rules for naming (`L001`, `_private` helpers allowed) and unused
      imports (`L002`); checker warnings for shadowing and integer-to-`bool`
      conversions.
- [x] Source-span diagnostics and in-memory source previews for eval/stdin;
      JSON diagnostics for supported analysis and tooling commands.
- [x] `bpl dev`/watch mode with debounce and compilation-error recovery.
      Directory watchers discover new `.bpl`/`.x` modules/subdirectories, follow
      transitive imports outside the entry tree, and survive atomic replacement.
      Missing imports and watch failures retry; long-running programs run
      asynchronously and stop before rebuilds. Unrelated dependency and hidden
      directory trees are excluded from recursive entry-tree discovery.
- [x] VS Code language server: completion, hover, definitions, references,
      rename, implementation lookup, auto-import and other quick fixes, formatting,
      semantic tokens, inlay hints, symbols, and hierarchy providers.
      Missing-return diagnostics do not offer an invalid bare-return edit.
- [x] Runtime checks for supported null access, bounds, division failures, and
      stack overflow, with native error reporting and stack traces on supported
      platforms. Raw pointers still require manual lifetime/bounds management.
- [x] Native runtime builds on Linux/macOS and Windows compiler-component smoke
      tests. WSL remains the documented Windows native-build workflow.
- [x] WebAssembly MVP: wasm32 layout/codegen, direct `.wasm` output with a wasm
      linker, object fallback without one, hosted/freestanding runtime shims, and
      browser playground integration. WASI and broader host APIs remain follow-ups.
- [x] C binding generator for supported prototypes, common primitive/pointer and
      variadic mappings, constants, primitive typedefs, plain structs, and enums.
      Complex macros, bitfields, packed layouts, and complete ABI metadata need
      more capable header parsing.
- [x] Fuzz generation, saved artifacts/replay/promotion, differential O0/O3 checks,
      correctness corpora, sanitizer checks, LLVM verification, and benchmarks.
- [x] Release smoke/manifest checks, packed CLI coverage, CI suite planning,
      pinned Prettier and `bpl format` checks in CI (`format:check`,
      `format:bpl:check`), and batched baseline test logging that preserves
      failure status.

## Implemented libraries and packages

- [x] `Option<T>`/`Result<T,E>` and typed runtime error structs.
- [x] Strings/builders, formatting, filesystem/path helpers, argument parsing,
      date/time/duration, JSON parsing/serialization, random/numeric helpers, and
      stable FNV-1a (32/64-bit), CRC-32 and Adler-32 hashing, SHA-1
      (`lib/sha1.bpl`, for protocols that require it), SHA-256
      (`lib/sha256.bpl`), SHA-384 (`lib/sha384.bpl`) and SHA-512
      (`lib/sha512.bpl`).
- [x] Collections including arrays, maps, sets, linked lists, deques, queues,
      stacks, priority queues, and collection iteration specs.
- [x] Base64, Base32 and Hex codecs in `lib/base64.bpl`, `lib/base32.bpl` and
      `lib/hex.bpl`, UTF-8 helpers,
      and CSV writing in the bundled `bpl-csv` package (it does not parse CSV).
- [x] Environment access through `Env`; shell-free `run`/`runWith` (argv,
      separate stdout/stderr, stdin, process-group timeouts), quoted shell
      execution, trusted-text shell execution, and sleep through
      `lib/process.bpl`. There is no streaming/interactive child I/O, signal
      API or Windows support.
- [x] Leveled logging in `lib/log.bpl`: a minimum level (also from
      `BPL_LOG_LEVEL`), level prefixes, UTC timestamps, and standard output or
      standard error.
      Structured JSON-lines/logfmt output lives in the bundled `bpl-log`
      package; other output targets (files with rotation, syslog) remain open.
- [x] Explicit arena/page/pool/stack allocators in `lib/memory/`, including arena
      reset/reuse (`tests/StdlibArenaReset.test.ts`). Allocation remains manual;
      compiler-enforced regions and ownership are not implemented.
- [x] Bundled web packages: HTTP parser/server framework (cookies, opt-in
      plain-HTTP keep-alive with pipelining, wildcard captures, static caching
      headers), synchronous HTTP/HTTPS client, optional TLS, middleware
      (including buffered multipart/form-data), validation, rate limiting,
      authentication (Argon2id through `bpl-argon2`, with libsodium loaded
      at run time rather than linked), database/SQLite, templates, and CSV; see
      [packages/README.md](../../packages/README.md).
      The socket stack targets Linux IPv4. HTTP/2, keep-alive over TLS,
      streaming uploads, broader networking and portability remain open; see
      each package's limits before deployment.
- [x] Laravel-style application foundation (`bpl-laravel`) with two-phase typed
      providers, named routes and URL generation (UrlGenerator: route()
      query parameters and Laravel-compatible signed and temporary signed
      URLs with the `signed` middleware), nested route groups with
      composable middleware, API and browser resource routing, explicit
      model binding, typed JSON and URL-encoded form requests, a command registry, SQLite model
      reads with bound filters and simple pagination, and a Notes CRUD starter.
      See [the package guide](../../packages/bpl-laravel/README.md).
      Model relationships, schema builders, implicit binding, sessions, queues,
      and broader command support remain open.
- [x] Bundled general-purpose packages: dynamic JSON values (`bpl-json`), JSON
      Schema 2020-12 subset validation (`bpl-json-schema`), HS256/HS512 JWTs
      (`bpl-jwt`), an LRU/TTL cache (`bpl-cache`), Prometheus metrics
      (`bpl-metrics`), safe Markdown rendering (`bpl-markdown`), structured
      logging (`bpl-log`) and RFC 6455 WebSocket server connections
      (`bpl-websocket`, one connection per worker process). Remote
      JSON Schema references, asymmetric JWT algorithms, reference-style
      Markdown links and cross-process caches remain open.
- [x] Local package init/pack/install/list, manifest validation, cache checks,
      binary links, `bpl.lock`, exact restore, and `install --locked` verification.
      Cache-based version constraints are supported; full dependency graph
      planning/rollback and a remote package registry remain open. See
      [the package management guide](../25-package-management.md).

## Remaining work

Priority numbers are relative (lower is more urgent). Ongoing maintenance and
regression work is prioritized in [PLAN.md](PLAN.md).

### Laravel PHP 13.x parity

The target is documented framework behavior and application workflows in native
BPL. Track individual features and acceptance tests as each area is implemented.
The [Laravel PHP 13.x documentation](https://laravel.com/php/docs/13.x/middleware)
indexes the target areas. The [BPL Laravel guide](../../packages/bpl-laravel/README.md)
describes shipped APIs.

- [ ] Bootstrap and container resolution, service lifetimes, facades, contracts,
      provider discovery, and configuration.
      Environment bootstrap loads `.env` or `.env.<APP_ENV>` without
      overriding real variables, expands `${NAME}` like phpdotenv, and
      exposes `APP_ENV` and `APP_DEBUG`. `key:generate` writes `APP_KEY`,
      and the encrypter reads and writes Laravel's AES-CBC/GCM payloads
      (ciphers from the standalone `bpl-aes` package)
      with previous-key rotation. `EncryptCookies` encrypts and decrypts
      cookies in Laravel's format. `bpl-laravel/config` has the configuration
      repository (Arr get/has/set, push/prepend, typed getters with
      Laravel's messages, `env()` value rules), framework defaults under the
      application's definition, `config:cache`/`config:clear`/`config:show`,
      and a cached boot that skips `.env`. The bound repository feeds the
      encrypter, URL generator, cache, mailer, notifier, storage,
      `Environment` and `key:generate`. `config/*.json` files are merged as
      LoadConfiguration merges config/*.php, mergeable options included,
      with subdirectories as dotted names; PHP config files are not read
      (as in Laravel's Go and Rust ports, environment-driven settings are
      code). Still open: `config:publish`, and repository use
      by the remaining components
      that take settings as arguments (database paths, session options).
      `bpl-laravel/log` has Laravel's LogManager and Log facade over
      config/logging.php: single, daily (with rotation), stack, errorlog,
      syslog and monolog stream/null channels, Monolog's line format,
      placeholders, channel and shared context, MessageLogged listeners
      and the emergency logger. Still open: Slack/Papertrail handlers,
      custom drivers and `tap`, non-UTC timezones, and exception stack
      traces in context.
      `bpl-laravel/exceptions` has Laravel's exception handler: `abort`,
      `abortIf`, `abortUnless`, unmatched-route 404s, reporting to the log
      (HTTP exceptions are not reported), `report`/`render` callbacks, JSON
      for requests that expect it, `errors.<status>` and `errors.4xx`/`5xx`
      views, Laravel's default error pages and the APP_DEBUG message and
      class. Message-pattern `dontReport`/`dontReportWhen`, `level`,
      shared `context`, `stopIgnoring`, per-minute `throttle`, and the
      `report()`/`rescue()` helpers are in. Still open: exception classes
      beyond HTTP status (BPL throws values, not class hierarchies), so
      class-keyed maps, `dontReportDuplicates` and per-exception context()
      have no instance to key on; Lottery/keyed throttles and the debug
      page with a stack trace.
- [ ] Full HTTP dispatch and testing, resource
      routing options and nested binding, model binding, request validation, responses, and exception
      handling. Nested route middleware, named routes, method discovery, QUERY,
      automatic OPTIONS, and core API and browser resource registration are
      implemented. Global request hooks, middleware aliases, nested named
      stacks, parameterized aliases, route priorities, exclusions scoped
      to route groups, and route and global termination callbacks are supported.
      Route constraints (`where`, `whereNumber`, `whereAlpha`,
      `whereAlphaNumeric`, `whereUuid`, `whereUlid`, `whereIn`, group
      `where` and `Route::pattern`) fall through to later routes when they
      fail. A slash-capable constraint makes the last parameter a catch-all.
      Trailing optional parameters (`{name?}`), `Route::defaults`,
      `Route::redirect`/`permanentRedirect`, `Route::fallback`, group name
      prefixes and `route:list` (filters, sorting, JSON) are supported.
      Route URIs, group prefixes and resource paths are slash-trimmed and
      joined as Laravel's router does (`notes` and `/notes/` are `/notes`).
      `PendingResource` registrations support only/except, names/name,
      shallow nesting, resource and per-action middleware, where,
      `Route::resourceVerbs`, and singleton and API singleton resources
      with creatable/destroyable. Route and resource `missing()` and
      `withTrashed()` drive ModelBinding, and `currentRouteName`/`routeIs`
      report the matched route. Route names are optional (redirect and
      fallback routes are unnamed). Resource `scoped()`, `parameters()`,
      `Route::resources([...])`,
      multi-segment parameters elsewhere in a route, and optional
      parameters before other segments remain open.
      `bpl-laravel/validation` provides Laravel's `Validator`. It handles
      rule strings with wildcards, `bail`, `sometimes` and `nullable`,
      exclusion rules, and about 100 built-in rules, including `exists`
      and `unique` through a presence-verifier callback or the SQLite
      `DatabasePresenceVerifier`. It produces
      Laravel's English messages and placeholders, custom messages,
      attributes and translator lookups, MessageBag, `validated()`, the
      422 ValidationException JSON, extensions, closure rules and after
      hooks. Request input follows `$request->all()` (parse_str,
      TrimStrings, ConvertEmptyStringsToNull). The `timezone`,
      `current_password` (through an application check) and `encoding`
      (UTF-8, ASCII, ISO-8859-1) rules and the `Password`, `Enum` (BPL
      enum variant names), `AnyOf` and `Can` (through a gate callback)
      rule objects are supported, as are multipart/form-data input and the
      file rules (file, image, mimes and mimetypes from sniffed content,
      extensions, kilobyte sizes, dimensions) with the `File` and
      `Dimensions` builders, and `Password::uncompromised()` (through
      NotPwnedVerifier) and `Password::defaults()`. Other encodings,
      `email:dns`, `Rule::` builders beyond in/notIn,
      unique/exists, requiredIf/prohibitedIf/excludeIf, date and numeric,
      full PCRE, and full strtotime remain open.
- [ ] Browser workflows, views, Blade-style templates, asset integration,
      sessions, CSRF, authentication, authorization, and account management.
      Runtime Blade views render struct data through reflection with
      layouts, sections, includes, conditionals, loops with `$loop`,
      escaping, `@csrf`, `@method`, `old()`, `@error`, `@json`, and
      `route()`. Anonymous components support attributes, `@props`,
      `$attributes` merging, and named slots; stacks, `@once`, `@switch`,
      `@class`/`@style`, attribute conditionals, and `@include` data and
      conditions are implemented, as are `@for`, `@while`, `@auth`/`@guest`
      with registered guards, and `@can`/`@cannot`/`@canany` with typed
      abilities. `Route::view` routes render a view with optional data and
      status, passing route parameters as view variables. `@aware` reads
      data passed to enclosing components. Class-based components are
      structs registered with Views.component (attributes fill fields with
      PHP coercion, mount and shouldRender hooks). View namespaces
      (`ns::name`, addNamespace/replaceNamespace), source-registered
      package views, named slots inside directives, `@php`/`<?php`
      assignments and echo, array access, `match`, and the `config`,
      `date`, string and Markdown helpers are implemented; component
      methods callable from views and PHP control structures inside
      `@php` remain open.
      POST method overrides, typed URL-encoded requests, sessions in
      Laravel's single `sessions` table (JSON payload as in the Go and Rust
      ports, user_id/ip_address/user_agent/last_activity columns, `_flash`
      aging) with idle expiry, CSRF form and header tokens, and validation
      redirects to configured local paths with errors and selected old input
      are implemented. Sessions can regenerate their ID and CSRF token while
      preserving data, invalidate their ID and clear data, or refresh their
      CSRF token alone. Previous-page redirects use a local Referer, the
      last session page, or a configured fallback. `migrate(destroy)`
      keeps or deletes the previous session ID.
      `bpl-laravel/request` has Laravel's request helpers (ip/ips,
      isSecure, host/port, root/url/fullUrl, path/segments/is, ajax/pjax/
      wantsJson/expectsJson, bearerToken) and TrustProxies (CIDR ranges,
      `*`/`**`, PRIVATE_SUBNETS, trusted header bits; addresses parsed by
      the standalone `bpl-ip` package). `PreventRequestForgery` (Laravel 13; `VerifyCsrfToken`
      remains as an alias) issues the encrypted XSRF-TOKEN cookie, accepts
      the X-XSRF-TOKEN header, passes same-origin Sec-Fetch-Site requests
      (same-site with allowSameSite), supports except(), useOriginOnly()
      (403 "Origin mismatch.") and flushState(), throws 419 "CSRF token
      mismatch." and skips TestClient requests under APP_ENV=testing.
      Named session guards support provider-based authentication, logout,
      protected routes, intended redirects, and JSON guest responses.
      `bpl-laravel/hashing` has the Hash facade with BcryptHasher (PHP's
      `$2y$` bcrypt from the standalone `bpl-bcrypt` package,
      info/needsRehash/verify/limit) and the argon/argon2id drivers (PHP's
      sodium-backed Argon2 from the standalone `bpl-argon2` package; one
      thread only, as in PHP without libargon2). `bpl-laravel/passwords` has the password
      reset broker (DatabaseTokenRepository tokens, throttle, expiry,
      timebox, statuses, `auth:clear-resets`) and the ResetPassword
      notification; reset controllers and routes are the application's.
      `bpl-laravel/verification` has email verification (the `verified`
      middleware, the signed VerifyEmail URL and notification, the
      EmailVerificationRequest fulfill and the Verified event).
      Typed gates support named abilities, default denials, explicit guest
      abilities, and before and after hooks. Bound model policies support
      route checks and custom denial statuses. Remember-me cookies
      (`remember_web_*` recallers, viaRemember, token cycling on logout)
      and the authentication events (Attempting, Validated, Failed,
      Login, Authenticated, Logout) are implemented; automatic policy
      discovery and
      account-management workflows remain open.
- [ ] Database drivers, query builder, schemas and reversible migrations,
      Eloquent-style models, relationships, factories, seeding, and pagination.
      The SQLite schema builder supports Laravel's common column types,
      modifiers, indexes, foreign keys, and column alterations. The
      migrator records batches in a `migrations` table, runs each
      migration in a transaction, and provides `migrate`, `rollback`
      (by batch or step), `reset`, `refresh`, `fresh`, and `status`
      console commands, which need `--force` in production. Named seeders
      run through `db:seed`, `migrate --seed` and `make:seeder`, with
      Laravel's call, callSilent and callOnce. Model factories support
      count, state, sequence, set, has/for relations, afterCreating, raw and
      createOne with an en_US Faker subset and unique() (the standalone
      `bpl-faker` package), plus
      `make:factory`. The typed query builder supports comparison, OR,
      null, and IN filters, multi-key ordering, limit and offset, get, count, exists, simple and length-aware pagination (with Laravel's paginator JSON, URLs and UrlWindow links in bpl-laravel/pagination), and
      insert, update, and delete, with nested and negated filter groups,
      range and column comparisons, sum/avg/min/max, pluck and value
      reads, find/findOrFail, chunking, increment/decrement, inner, left,
      right and cross joins with JoinClause callbacks, and distinct.
      Typed has-many, has-one, belongs-to, and many-to-many relationships
      support relation queries, creation, `has`/`doesntHave` filters,
      pivot attach/detach/sync, and eager loading in one query. Other
      database drivers and column changes requiring table rebuilds
      remain open. Model events (ModelEvents with create/updateModel/
      deleteModel/forceDeleteModel/restoreModel, retrieved, cancellation
      and withoutEvents) and the built-in attribute casts (bpl-laravel/
      casts: boolean, json, datetime/date/timestamp, decimal, encrypted)
      are implemented, as are observer classes (ModelObserver<T> with
      events.observe and make:observer), custom cast classes
      (CastsAttributes<T>) and enum casts (EnumCast<E> with PHP backing
      values or variant names). Laravel's RateLimiter and the
      `throttle` route middleware (numeric and named limits) are
      implemented. Model queries can use Eloquent
      timestamps and SoftDeletes (withTrashed, onlyTrashed, restore,
      forceDelete, touch) with a test clock.
- [ ] Artisan generation and commands, events, queues, scheduling, concurrency,
      broadcasting, cache, storage, HTTP client, mail, notifications, and search.
      `make:migration`, `make:model` (`-m`), `make:controller`
      (`--resource`, `--api`), `make:request`, `make:middleware`, and
      `make:view`, `make:event`, `make:listener`, `make:command`,
      `make:policy`, `make:rule`, `make:cast`, `make:component`,
      `make:enum`, `make:class`, `make:interface`, `make:exception` and
      `make:test` (bpl test files) generate starter-layout files that build unchanged;
      `make:migration` regenerates the ordered migration registry, and
      `key:generate` sets the application key. The database and array
      cache stores support Laravel's repository API, JSON values (as in the Go and Rust ports),
      atomic locks, `make:cache-table`, `cache:clear` and `cache:forget`;
      the file store keeps FileStore's on-disk layout and FileLock locks,
      selected by `CACHE_STORE`; the array store supports cache tags
      (TagSet ids and namespaced keys, flush by tag); Redis remains open.
      The event dispatcher supports typed and named (wildcard) events,
      stoppable listeners, queued (ShouldQueue) listeners pushed as jobs
      named after the listener, and fakes with Laravel's assertions
      (assertListening included). The
      database and sync queues dispatch typed JSON jobs with delays,
      tries and backoff, and the worker reserves, retries and fails jobs
      into `failed_jobs`; `queue:work`, `queue:failed`, `queue:retry`,
      `queue:forget`, `queue:flush`, `queue:clear`, `make:job`,
      `make:queue-table` and `make:queue-failed-table` are implemented.
      Job chains (`Bus::chain`) and unique jobs (`ShouldBeUnique`,
      `ShouldBeUniqueUntilProcessing`) and `Queue::fake` with its
      assertions are implemented, as are job batches (`Bus::batch` over
      `job_batches` with named then/catch/finally callbacks,
      `queue:retry-batch`, `queue:prune-batches` and
      `make:queue-batches-table`, `Batch::add` and a job's own batch)
      and chain catch callbacks. Job middleware (WithoutOverlapping,
      RateLimited, ThrottlesExceptions), InteractsWithQueue (`attempts`,
      `release`, `delete`, `fail`) and job `failed()` handlers are
      implemented. The
      task scheduler runs commands and callbacks on cron expressions (the
      standalone `bpl-cron` package, dragonmantank syntax) with
      Laravel's frequency helpers, time windows, filters, environments,
      hooks and overlap locks through `schedule:run`, `schedule:list`,
      `schedule:test` and `schedule:work` (UTC only). The mailer builds
      MIME messages (multipart text/HTML, base64 attachments, RFC 2047
      headers, header-injection checks; the standalone `bpl-mime` package)
      and sends them over SMTP with STARTTLS or implicit TLS and AUTH
      PLAIN/LOGIN (the standalone `bpl-smtp` package), to the log, or to the
      array transport with MailFake's assertions, configured from the
      `MAIL_*` environment; `make:mail` generates a mailable.
      Notifications go through the mail channel (Laravel's greeting,
      lines, action and salutation layout, or a custom message) and the
      database channel (`notifications` table with read/unread helpers),
      with on-demand notifiables, Notification::fake() assertions,
      `make:notification` and `make:notifications-table`. Mail can be
      queued (`Mail::queue`/`later`, SendQueuedMailable jobs, MailFake
      queue assertions), and so can notifications (SendQueuedNotifications
      per channel). The failover and roundrobin mailers follow Symfony's
      transports (retry_after, "All transports failed.",
      MAIL_MAILER=failover). Markdown mail renders Laravel 13's mail
      components and default theme, with CssToInlineStyles-style CSS
      inlining (the standalone `bpl-css-inliner` package) and `make:mail --markdown`, and renders notifications
      through `notifications::email` or a per-notification markdown view
      and theme; DOMDocument re-serialization, SES/Postmark transports and
      broadcast/SMS/Slack channels remain open. Local storage disks
      follow the Storage facade (Flysystem path normalization, put/get,
      append/prepend, copy/move, listings, URLs), Storage::fake() with its
      assertions, `storage:link`/`storage:unlink`, and Flysystem's
      public/private visibility. Storage::response/download, the local
      disk's `serve` route and its temporary signed URLs are implemented;
      cloud disks and streams remain open. The HTTP
      client wraps bpl-http-client in Laravel's PendingRequest (headers,
      token/basic auth, JSON/form/raw bodies, query data, timeouts,
      retries, RequestException) and Http::fake() with URL stubs,
      sequences, stray-request prevention and assertions, and multipart
      uploads (attach/asMultipart in Guzzle's format, hasFile), and
      Guzzle's redirect following (method/body rewriting, cross-origin
      credential stripping, maxRedirects/withoutRedirecting, recorded
      hops), beforeSending/request/response middleware in the handler
      stack's order, and withCookies with Guzzle's cookie jar
      (Set-Cookie capture, domain/path/secure matching, cookies()), and
      Http::pool on threads (named/indexed results, concurrency limit,
      ConnectionException results); Guzzle middleware callables remain
      open. Other generators, custom stubs, and the
      remaining subsystems are open.
- [ ] Framework test helpers, application localization, package extension
      points, and first-party package workflows. HTTP tests
      (bpl-laravel/testing) send requests through the application in
      process (JSON and form bodies, headers, tokens, encrypted cookies,
      followed redirects) and offer TestResponse's status, redirect,
      header, content, JSON, validation-error, cookie and download
      assertions with Laravel's messages, and sessions across requests
      (withSession, actingAs, session and authentication assertions)
      and the rendered view (assertViewIs/assertViewHas/
      assertViewMissing through a ViewRecorder) and fluent JSON
      (assertJsonWith/AssertableJson with scopes and the interaction
      check, plus hasAll/hasAny/missingAll/whereAll/whereContains);
      Dusk-style browser tests and parallel testing remain open. The translator reads
      Laravel's JSON locale files and JSON group files (lang/<locale>/
      <group>.json; PHP group files are not read) with fallback locales,
      :placeholder replacements, `trans_choice` conditions and plural
      rules, and Blade's `__`, `trans`, `trans_choice`, `@lang` and
      `@choice`, `lang:publish` writes Laravel's lang/en lines as JSON, and
      package namespaces (addNamespace with lang/vendor overrides,
      addJsonPath) are implemented.

### Near-term reliability

- [ ] [2] Type-check and generate only the modules a change affects; cached builds
      still do both for the whole program.
- [ ] [2] Plan package dependency graphs before mutation and provide rollback
      across package replacements; retain root/transitive version constraints.
- [ ] [2] Expand required-linker wasm execution and host API/platform coverage.
- [ ] [3] Improve binding generation for complex C headers and ABI layouts.
- [x] [4] Assess qualified-pattern support: module-qualified enums
      (`ns.Shape.Circle { ... }`) work in construction, nested patterns and
      `switch` labels; tuple-variant payloads and struct-variant fields take
      nested patterns.

### Developer experience

Concrete defects are tracked in [BUGS.md](BUGS.md) (BUG-423 onward).

- [ ] [5] More lint rules beyond naming, unused imports, unused private
      functions, constant conditions, self-assignment, self-comparison,
      duplicate conditions, empty branches and overwritten values.
- [ ] [5] Review the 26 playground lessons (`playground/tutorials/*.json`)
      against the current language: drop most emojis, fix the prose and the
      line notes that point at the wrong lines, and keep the tone of an
      ordinary course. The frontend rewrite and Markdown rendering are done.

### Language and library extensions

- [ ] [4] Assignment over owning values, moves out of fields and locals, owning
      enum payloads, and smart pointers.
- [ ] [6] Default/named function arguments and explicit member visibility rules
      beyond the existing module import/export mechanism.
- [ ] [7] Remote package registry/publishing and richer dependency resolution.
- [ ] [7] Structured logging, broader portable networking and OS
      APIs, cryptographic hashes beyond SHA-256, SHA-512, HMAC-SHA256 and
      HMAC-SHA512, regex backreferences and lookaround (captures exist), and archiving (DEFLATE/zlib/gzip compression
      exists in `lib/compress.bpl`; its encoder emits fixed-Huffman blocks only).
- [ ] [8] Async/await. Native threads (`lib/thread.bpl`) and synchronization
      (`lib/sync.bpl`: atomics, locks, condition variables, channels) are
      implemented on pthreads; there is no async runtime or WebAssembly threading.
- [ ] [8] Null-safe navigation/coalescing, BPL middle-end optimizations,
      compile-time function evaluation, and source-level code coverage.
- [ ] [8] Compiler-enforced region lifetimes beyond the existing manual arenas.
- [ ] [9] Interactive REPL, macros, extension methods, generators, and pipeline
      operator syntax.
- [ ] [9] Complete the self-hosting compiler. Reader/scanner and supporting types
      exist in `src/`; the parser is a scaffold whose `parse()` returns `nullptr`.
      See [the self-hosting plan](../../src/SELF_HOSTING_ROADMAP.md) for that project's
      phase breakdown. Other IDE integrations and broader C++ interop also remain
      extensions beyond the current VS Code tooling and C binding generator.
