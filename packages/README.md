# BPL web packages

The web stack is split into a small HTTP core and optional extensions. Workspace
imports use these source directories. For another project, install the `.tgz`
archives with `bpl install /absolute/path/package.tgz`. Archive dependencies use
relative sibling archive references, so keep the package directory layout when
installing from a checkout. Repack edited packages with `bun index.ts pack
packages/package-name -o packages/package-name` before distributing them.

| Package                                            | Purpose                                                                       | Optional native dependency             |
| -------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------- |
| [bpl-laravel](bpl-laravel/README.md)               | Laravel-style providers, named routes, scoped middleware, and a Notes starter | Uses bpl-express                       |
| [bpl-express](bpl-express/README.md)               | Routing, middleware, responses, public assets                                 | Linux sockets; OpenSSL 3 for HTTPS     |
| [bpl-http-parser](bpl-http-parser/README.md)       | Bounded request framing and decoded queries                                   | None                                   |
| [bpl-http-client](bpl-http-client/README.md)       | Synchronous HTTP/HTTPS requests and bounded responses                         | Linux sockets; OpenSSL 3 for HTTPS     |
| [bpl-templ](bpl-templ/README.md)                   | Compiled templates and HTML escaping                                          | Native template CLI                    |
| [bpl-db](bpl-db/README.md)                         | Typed in-memory tables and trusted snapshots                                  | None                                   |
| [bpl-validation](bpl-validation/README.md)         | Input rules and JSON field errors                                             | None                                   |
| [bpl-web-middleware](bpl-web-middleware/README.md) | Headers, configurable CORS, negotiation, gzip, JSON checks, forms             | Uses bpl-express; optional libz.so.1   |
| [bpl-tls](bpl-tls/README.md)                       | Native TLS transport with verified client connections                         | OpenSSL 3 runtime, loaded on use       |
| [bpl-rate-limit](bpl-rate-limit/README.md)         | Shared request throttling middleware                                          | SQLite 3.35+                           |
| [bpl-passport](bpl-passport/README.md)             | Named authentication strategies                                               | Uses bpl-express                       |
| [bpl-passport-local](bpl-passport-local/README.md) | Bounded username/password JSON strategy                                       | Linux/glibc credential wiping          |
| [bpl-auth](bpl-auth/README.md)                     | Passwords, revocable sessions, CSRF                                           | SQLite; libsodium loaded on use        |
| [bpl-csv](bpl-csv/README.md)                       | Optional CSV downloads and reports                                            | None                                   |
| [bpl-sqlite](bpl-sqlite/README.md)                 | Prepared statements, migrations, WAL and online backups                       | Link native SQLite                     |
| [bpl-json](bpl-json/README.md)                     | Dynamic JSON values: strict parsing, editing, serialization                   | None                                   |
| [bpl-json-schema](bpl-json-schema/README.md)       | JSON Schema (2020-12 subset) validation with JSON Pointer errors              | None                                   |
| [bpl-bcrypt](bpl-bcrypt/README.md)                 | PHP-compatible `$2y$` bcrypt password hashes                                  | libxcrypt, loaded on use               |
| [bpl-argon2](bpl-argon2/README.md)                 | PHP-compatible Argon2i/Argon2id password hashes                               | libsodium, loaded on use               |
| [bpl-aes](bpl-aes/README.md)                       | AES-128/256 CBC and GCM encryption                                            | OpenSSL 3 runtime, loaded on use       |
| [bpl-ip](bpl-ip/README.md)                         | IPv4/IPv6 parsing, CIDR ranges and private subnets (PHP/Symfony rules)        | None                                   |
| [bpl-cron](bpl-cron/README.md)                     | Cron expressions with Laravel's syntax: next/previous runs, `L`/`W`/`#`       | None                                   |
| [bpl-mime](bpl-mime/README.md)                     | MIME email: encoded headers, quoted-printable, alternatives, attachments      | None                                   |
| [bpl-smtp](bpl-smtp/README.md)                     | SMTP client with STARTTLS, smtps and AUTH PLAIN/LOGIN                         | OpenSSL 3 runtime (TLS), loaded on use |
| [bpl-css-inliner](bpl-css-inliner/README.md)       | Inline `<style>` rules into style attributes for HTML email                   | None                                   |
| [bpl-faker](bpl-faker/README.md)                   | Seedable fake names, text, emails, UUIDs, patterns and dates (FakerPHP style) | None                                   |
| [bpl-jwt](bpl-jwt/README.md)                       | HS256/HS512 JSON Web Tokens with pinned algorithms and claim checks           | None                                   |
| [bpl-cache](bpl-cache/README.md)                   | In-memory LRU cache with TTLs, byte budget and compute-on-miss                | None                                   |
| [bpl-metrics](bpl-metrics/README.md)               | Prometheus counters, gauges and histograms for a /metrics route               | None                                   |
| [bpl-markdown](bpl-markdown/README.md)             | Safe Markdown to HTML (CommonMark/GFM subset, escaped raw HTML)               | None                                   |
| [bpl-log](bpl-log/README.md)                       | Structured JSON-lines/logfmt logging with context and redaction               | None                                   |
| [bpl-websocket](bpl-websocket/README.md)           | RFC 6455 WebSocket server connections for bpl-express routes                  | Uses bpl-express                       |

For a Laravel-style app layout, scaffold the [Notes starter](../examples/laravel_notes/README.md) with `bun scripts/create_laravel_app.ts /tmp/my-notes`.

Start with the [college task board](../examples/college_web/README.md). Handler
signatures follow the familiar Express/Gin pattern: `frame handler(req:
*Request, res: *Response)`. Send a terminal response to short-circuit middleware;
mount borrowed routers for application modules. Validation records field codes
rather than silently converting invalid input. SQLite provides explicit SQL
and bindings rather than a mandatory ORM.

For optional functionality, publish another BPL package exposing RouteHandler
frames, a router factory, or a service object. Keep database/email/queue/native
library dependencies in that extension's manifest and link instructions. Avoid
loading optional services in the core. Use a wrapper frame when middleware needs
configuration; keep referenced state alive through the server loop. Examples
include application-specific permissions, a mail provider integration, or a job
queue adapter. CSV exports already have an optional writer; the other examples
are extension points, not built-in modules.

Ownership is explicit: copy request data before keeping it, close prepared
statements, release JSON parse results, and destroy validators/builders. BPL
defers capture values. For a mutable owner, defer through a pointer to the live
object (`local owner: *StringBuilder = &sb; defer owner.destroy();`) so cleanup
observes buffer growth and changed fields.

Current limits are material: the HTTP backend is Linux IPv4 without HTTP/2;
keep-alive is opt-in (`app.keepAlive`) and plain-HTTP only, and multipart
uploads are buffered in memory within the request size limit. Native HTTPS is available through
`listenTLS` / `listenTLSWorkers`; certificate provisioning and renewal remain external. `listen` is sequential; `listenWorkers`
provides bounded process concurrency with private worker memory. The optional
bpl-auth package supplies password/session/CSRF handling; application queries
still enforce ownership. It does not include email verification, reset/MFA,
roles, a connection pool, or an ORM. The SQLite package offers versioned callback migrations and online
backups; the college example uses a migration for anonymous-task ownership. Chunked
request bodies are decoded with validated trailers; other transfer codings are
rejected with 501. Public deployment still needs configured certificates and HTTPS,
traffic management, backups, monitoring, and workload testing. These modules do
not establish parity with mature frameworks or guarantee a bug-free deployment.

Run package regressions with:

```bash
bun test tests/WebPackages.test.ts tests/WebAuthCrypto.test.ts tests/WebWorkerPool.test.ts tests/WebJsonInputLimits.test.ts tests/WebCSVPackage.test.ts tests/WebValidationPackage.test.ts tests/WebMiddlewarePackage.test.ts tests/WebSQLitePackage.test.ts tests/WebCollegeExample.test.ts tests/WebPackageCompilerRegressions.test.ts tests/PackageManifestSchema.test.ts tests/WebCookies.test.ts tests/WebKeepAlive.test.ts tests/WebMultipart.test.ts
bun test tests/JsonPackage.test.ts tests/JsonSchemaPackage.test.ts tests/JwtPackage.test.ts tests/CachePackage.test.ts tests/MetricsPackage.test.ts tests/MarkdownPackage.test.ts tests/LogPackage.test.ts tests/WebSocketPackage.test.ts tests/PackageEcosystem.test.ts
```

Socket tests require Linux; SQLite tests skip when the runtime library is absent.
Template/parsing/validation tests compile and run real native BPL programs.
