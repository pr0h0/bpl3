# bpl-express

A small Express-inspired HTTP framework. The current socket backend targets
**Linux IPv4** and handles one connection at a time in `listen` mode. The optional process
worker mode handles connections concurrently. It is suitable for local
projects and small services; it does not provide an asynchronous event loop,
HTTP/2, or production load guarantees. Keep-alive is opt-in and plain-HTTP
only; multipart bodies are parsed by `bpl-web-middleware`.
Use a reverse proxy for HTTPS and deployment controls.

```bpl
import [App], [Request], [Response] from "bpl-express";
frame hello(_req: *Request, res: *Response) { res.text("Hello BPL"); }
frame main() {
    local app: App = App.new();
    app.router.get("/", hello);
    app.listen(3000);
}
```

Run from this repository with `bun index.ts run your-app.bpl`. Workspace imports
resolve packages directly. For another project, install the packaged archives:
`bpl install /path/to/bpl-express-0.1.0.tgz` (its parser dependency is included
through the manifest's local archive reference).

`listen(port)` binds **127.0.0.1**. Use `listenOn(port, "0.0.0.0")` to bind all
IPv4 interfaces. `open(port, host)` returns a listener descriptor for embedding;
`serveConnection(fd)` handles an accepted descriptor without closing it. The
caller closes both descriptors. Accepted connections have five-second read/write inactivity deadlines
(`app.timeout_seconds`) and a ten-second total request assembly deadline
(`app.request_timeout_seconds`). Each deadline accepts 1–300 seconds. Requests are bounded
to 16 KiB headers and 1 MiB bodies. Fragmented fixed-length and chunked requests are assembled; unsupported
request transfer codings return 501. By default every response closes the
connection (`Connection: close`).

`app.keepAlive(maxRequests, idleSeconds)` enables persistent plain-HTTP
connections: up to `maxRequests` (2 to 10000) requests per connection, which
closes after `idleSeconds` (1 to 300) without a new request. HTTP/1.1 clients
keep the connection unless they send `Connection: close`; HTTP/1.0 clients
must send `Connection: keep-alive`. Pipelined requests are answered in order.
A kept connection waits in the pending set described below, so an idle
client never blocks the sequential server or a worker. The connection closes
after the last allowed request (announced with `Connection: close`), after an
invalid request, a handler failure or a write failure. HTTPS connections and
`serveConnection` still serve one request per connection.

`listen`, `listenOn` and each worker keep up to 64 accepted connections in a
pending set, so idle sockets such as browser preconnects and clients that
stall partway through a request do not hold the server. A plain HTTP request
is assembled from whatever bytes each connection has sent and served only
once it is complete; one still incomplete at `request_timeout_seconds` gets
408, and a connection that sends nothing in that time is closed without a
response. TLS connections are served from their first bytes, because the
handshake reads in blocking steps, so a TLS client that stalls mid-request
still occupies its worker until the request deadline.

Routes support `get`, `post`, `put`, `delete`, `patch`, `options`, `head`,
`all` (every method above except `head`, which falls back to `get`), and
`on(method, path, handler)`. Parameters use `/users/:id`; nonterminal `*`
characters are literal and do not stop later parameter extraction. A final `*` matches
remaining path characters, which are percent-decoded and available as the `*`
parameter (`/files/*` on `/files/a/b.png` gives `req.getParam("*")` =
`a/b.png`). `req.getParam("id")` returns `Option<string>`.
Parameter values are percent-decoded (`/users/John%20Doe` gives `John Doe`; `+`
stays literal in paths), and a path with an invalid escape or `%00` in a
parameter does not match the route.
`req.state` holds application-owned strings separately from client data.
`req.setState(key, value)` copies strings for middleware identity/context; the
request destroys them after handling. Client headers/query parameters cannot
set these values.

`req.method` is the effective method. Middleware can call
`req.setMethod(method)` while preserving the original verb through
`req.realMethod()`.

Query parameters decode percent escapes and `+`; header access is case-insensitive.
`req.header("content-type")` returns an option. `body_length` counts bytes,
including embedded NULs; `body` is also NUL-terminated for text APIs.

`app.use(handler)` runs middleware before routing. A terminal response stops
processing. `app.useRouter("/api", &router)` mounts a borrowed router: keep it
alive through `listen`. Subrouters run before parent routes. Each router owns
its arrays; `destroy()` does not destroy mounted routers or borrowed route paths.

`router.onGuarded(method, path, handler, guard)` registers a route that must
also pass a `RouteGuard` (`Lambda<bool>(*Map<string, string>)`). The guard
runs after the path matches and receives the decoded parameters in a scratch
map. If it returns false, the route is treated as not matching: routing
continues with later routes, and the request's parameters stay untouched.
`router.markFallback(path)` marks the routes registered with that path
pointer as fallbacks, tried only after every other route.
Routes borrow their paths. `router.retarget(previous, path, guard)` updates
every route registered with the path pointer `previous` to use `path`
and `guard`. Release the old path only after retargeting.

Enable `app.router.useMethodFallback()` to return 405 and an `Allow` header
when a route path exists under another verb. Automatic OPTIONS returns 200
with the same allowed verbs and an empty body. Explicit OPTIONS routes and
terminal middleware take precedence. Mounted routers participate in method
discovery, and GET also advertises HEAD. The router recognizes HTTP QUERY
along with GET, HEAD, POST, PUT, PATCH, DELETE, and OPTIONS.

Responses:

- `status(code)`, `setHeader(name, value)` and `appendHeader(name, value)` are chainable before headers start.
- `send(text)`, `text(text)`, `html(text)`, and `json(text)` end the response.
  `json` sets the media type; the caller supplies valid JSON.
- `sendBytes(buffer, length)` sends binary data.
- `write(text)` streams chunks; call `end()` afterward. The server also ends
  unfinished responses when a handler returns. **Migration:** older multi-call
  `send` handlers must use `write` for intermediate chunks.
- `redirect(location)` sends a 302 redirect. HEAD suppresses bodies; GET routes
  are available to HEAD requests. 204 and 304 suppress bodies and framing.

Plain HTTP response writes retry EINTR and continue from the correct offset after
partial writes. Closed sockets and zero-byte writes stop output.

Custom headers are emitted. Invalid names, control characters in values, and
manual framing headers are rejected. Header strings are copied and owned by the response. A handler exception before headers produces a generic 500, or the
`HttpException` status with its reason phrase; after headers it ends the
existing response. `HttpException.raise(status, message)` throws an
exception that carries an HTTP status; `catch (failure: HttpException)`
catches it, and `catch (message: string)` does not. `app.onException(handler)`
replaces the default response: the
`ExceptionHandler` receives the request, the response, the status (0 for
anything but an `HttpException`) and the message (the thrown string, or
null). `router.hasNotFoundHandler()` reports whether `useNotFound` replaced
the default 404. Requests own parsed allocations and are
cleaned up after handling; do not retain their pointers in application state.

`res.beforeHeaders(req, hook)` registers a `Lambda<void>(*Request, *Response)`
that runs with the borrowed request just before the status line and headers
are written, whether `send`, `json`,
`write` or `end` writes them. The hook can still change the status and
headers. Hooks run once, most recently registered first, so middleware sees
the response in the reverse of the order it saw the request. An exception
from a hook stops the write and propagates. Captured state must outlive the
response.

`res.onComplete(handler)` registers a callback for the current response.
The server runs completion callbacks once in registration order after
finalizing the response, before the application's `afterRequest` observers.
Callbacks receive borrowed request and response pointers. Check
`res.io_failed` to distinguish a completed write from a failed write attempt.
An exception in one completion callback leaves later callbacks eligible to run.

`useStatic("/assets", "./public")` serves bounded files (8 MiB maximum), including
binary files. Canonical paths must remain inside the configured directory;
symlinks that escape it are rejected. Keep the asset tree trusted and immutable
while serving: canonicalization is not an atomic filesystem sandbox. Static
files run before router middleware, so use it for public assets only.
`useStaticMiddleware(handler)` supplies an optional handler immediately before
static content is sent; use it to apply CSP/frame/referrer headers to HTML as
well as API responses. It may send a terminal response instead of the file.
Content types follow the file extension (HTML, CSS, JavaScript, JSON, source
maps, text, CSV, XML, SVG, PNG, JPEG, GIF, WebP, ICO, WebAssembly and WOFF2,
case-insensitively; `App.mimeType(path)` exposes the table), and other files are
`application/octet-stream` with `nosniff`. Static files always carry an ETag
and Last-Modified for conditional requests; `app.staticMaxAge(seconds)` also
sends `Cache-Control: public, max-age=N` (`0` sends `no-cache`, which
revalidates with the ETag each time). Use long max-ages only for fingerprinted
file names.

Setting `res.capture` to a `StringBuilder` makes the response append the bytes
it would write (status line, headers and body) to that builder instead of the
connection. In-process test clients such as `bpl-laravel/testing` use it with
`Response.new(-1)`; the builder is borrowed.

## Cookies

`Cookies` reads the `Cookie` header and writes `Set-Cookie` lines:

```bpl
import [App], [Request], [Response], [Cookies], [CookieOptions] from "bpl-express";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";

frame theme(req: *Request, res: *Response) {
    local current: Option<String> = Cookies.get(req, "theme");
    local options: CookieOptions = CookieOptions.defaults();
    options.max_age = 31536000;
    if (!current.isSome()) {
        Cookies.set(res, "theme", "dark", &options);
        res.text("theme set");
        return;
    }
    local value: String = current.unwrap();
    res.text(value.data);
    value.destroy();
}

frame main() {
    local app: App = App.new();
    app.router.get("/theme", theme);
    app.listen(3000);
}
```

- `Cookies.of(req)` returns a `CookieJar` (`get`, `has`, `count`, `destroy`)
  of owned copies; `Cookies.get(req, name)` returns one value as an owned
  `String`. `Cookies.parse(header)` parses any header value. Pairs with
  invalid names or values are skipped, quoted values are unquoted, and when a
  name repeats the first occurrence wins. Values are not percent-decoded.
- `Cookies.set(res, name, value, &options)` appends a `Set-Cookie` header and
  `Cookies.serialize` returns the text. `CookieOptions.defaults()` is
  `Path=/; HttpOnly; SameSite=Lax`, host-only, session lifetime. Fields:
  `path`, `domain`, `max_age` (seconds, negative omits it), `secure`,
  `http_only` and `same_site` (`"Strict"`, `"Lax"`, `"None"` or `nullptr`).
- Invalid input throws rather than producing a header browsers would
  misinterpret: names must be HTTP tokens, values RFC 6265 cookie octets
  (no spaces, quotes, commas, semicolons or backslashes; encode other data
  with base64url), paths must start with `/`, attributes cannot contain `;`,
  `SameSite=None` requires `secure`, `__Secure-` names require `secure`, and
  `__Host-` names require `secure`, `Path=/` and no domain.
- `Cookies.clear(res, name, &options)` expires a cookie; use the same path
  and domain it was set with.
- `Cookies.sign(name, value, secret)` appends an HMAC-SHA256 signature
  (`value.signature`, base64url) bound to the cookie name, and
  `Cookies.unsign(name, signed, secret)` returns the value only when the
  signature matches, compared in constant time. Secrets must be at least 32
  bytes. Signing prevents tampering but does not hide the value.

Optional middleware and validation are separate packages. Templates can use
`bpl-templ`; database integrations can use `bpl-db` or `bpl-sqlite`.

## Process worker mode

`app.listenWorkers(port, host, workers, initialize)` starts a supervisor with
1–8 Linux process workers sharing the listener. Each worker handles requests
sequentially; different workers handle connections concurrently. `initialize`
is an ordinary `Func<void>()` BPL frame called after fork. Open SQLite and other
worker-local services there. Never inherit a live database connection into a
worker or use this mode after starting host threads. Route configuration must
be ready before calling listenWorkers.

Workers have private memory: updates to in-memory globals/caches are not shared.
Use SQLite or another external store for shared application state. The supervisor
reaps and restarts workers that exit, with a brief backoff; Linux parent-death
signals stop workers when the supervisor exits. Shutdown does not drain active
requests. This is process concurrency through POSIX FFI, not language-level async
or a thread API. Resource use is bounded by the configured worker count.

## Native HTTPS

TLS is handled inside the BPL process by the optional `bpl-tls` transport.
Install OpenSSL 3's runtime (`libssl.so.3`) on Linux; no TLS linker flags are
needed with glibc 2.34 or newer. Plain HTTP never loads OpenSSL.

```bpl
# Replace listenOn with:
app.listenTLS(8443, "127.0.0.1", "fullchain.pem", "key.pem");
# Or use bounded process workers (initialize opens worker-local services):
app.listenTLSWorkers(8443, "127.0.0.1", 2, initialize, "fullchain.pem", "key.pem");
```

Provide a PEM leaf certificate followed by intermediate certificates, and its
matching unencrypted PEM key. Startup rejects unreadable or mismatched files.
Certificates are loaded at listener startup; renew them externally and restart
the service to reload. The TLS handshake and request assembly share the total
`request_timeout_seconds` deadline. Subsequent reads also obey the inactivity
limit; response writes use `timeout_seconds` per output operation.

TLS 1.2 and TLS 1.3 are supported. HTTP routing, middleware, static files, binary
responses, HEAD, and streaming retain their existing APIs. This remains HTTP/1.1
with one request per connection, without HTTP/2, mutual TLS, or automatic issuance.
Configure authentication with the exact HTTPS origin and Secure cookies.

## Graceful shutdown

SIGTERM and SIGINT stop accepting new requests and allow active requests to
finish. Process-worker listeners share a `shutdown_timeout_seconds` grace period
(default 10, configurable 1–300); remaining workers are killed and reaped when
it expires. `app.onWorkerShutdown(cleanup)` registers a worker-local cleanup
frame, called after a normal drain, before that worker exits. It is not called
for SIGKILL or a worker that exceeds the grace period. Single-process listeners
return after their active handler finishes; an arbitrary blocking handler cannot
be forcibly drained in that mode. Transport deadlines still apply.

Signal handling uses Linux signalfd and restores the calling thread's previous
signal mask when the listener returns. This assumes a single-threaded server
entry point. Unexpected supervisor death kills its workers, including stuck ones.
The supervisor reaps only its own pool; application child processes remain the
application's responsibility. Listener sockets are nonblocking to avoid workers
blocking in accept after another worker consumes a ready connection.

Run `bun benchmark/web.ts` for a disposable local HTTP/HTTPS + SQLite
benchmark across 1/2/4 workers and 1/8/32 concurrent requests. It reports status
counts, validated database update counts, latency percentiles, throughput, and
supervisor/worker PSS and summed RSS. Set `BPL_BENCH_REQUESTS` (20–20000),
`BPL_BENCH_WAL=1`, and optionally `BPL_BENCH_OUTPUT=/path/report.json`.
It requires Linux, Python 3, OpenSSL 3, and the native SQLite runtime. These
machine-specific measurements are not a production capacity guarantee.

Unexpected worker failures are restarted with backoff. `worker_restart_limit`
(default 30, range 1–1000) bounds restarts across the whole pool in a 60-second
window; exceeding it stops the supervisor with an error after cleaning its pool.
This prevents a repeatedly failing initializer from creating an endless restart
loop. A deployment supervisor may separately restart the app under its own policy.

Request and response headers use the shared `HttpHeaders` collection from
bpl-http-parser. Use `res.appendHeader("Set-Cookie", value)` for each independent
cookie; setHeader replaces all values. `req.headers.getAll(name)` preserves
repeated fields and returns an array owning only its storage; its string values
borrow the request. Authentication/framing singleton duplicates remain rejected.

Chunked requests expose a decoded binary `body`/`body_length`; `req.trailers`
contains separately validated trailer fields. The request wire buffer allows
1 MiB decoded body plus 64 KiB chunk metadata and 16 KiB headers. Total assembly
and inactivity deadlines also apply to chunked requests. Requests carrying both
Content-Length and Transfer-Encoding, duplicate encodings, or forbidden trailer
fields are rejected before a handler runs.

## Conditional responses and byte ranges

Conditional ETag comparisons validate the complete list before accepting a match;
malformed suffixes, control bytes and wildcard/tag mixtures do not match.

Static assets now emit a weak content ETag, Last-Modified from the open file,
and Accept-Ranges. If-None-Match takes precedence over If-Modified-Since; matching
GET/HEAD conditions return 304 without a body. If-Match and If-Unmodified-Since
fail with 412 before range handling. Static roots retain their trusted immutable
asset contract; weak FNV-1a validators are cache hints, not cryptographic identities.

One `Range: bytes=start-end`, `bytes=start-` or `bytes=-suffix` is supported for
GET. The bytes unit is case-insensitive. Satisfiable ranges return 206 and Content-Range, unsatisfiable single ranges
return 416 with `bytes */size`. Invalid, unknown-unit and multiple ranges fall
back to the full response; multipart ranges are not generated. HEAD ignores
Range and sends full-response metadata without body bytes. If-Range requires a
matching strong ETag or a usable modification date; weak ETags cause a full
response. The generic helper accepts caller-supplied strong validators.

`Representation.send(req,res,data,size,etag,modifiedSeconds)` applies the same
conditional/range logic to a caller-owned binary buffer. Pass nullptr for no
ETag and -1 for an unknown modification time. Evaluate authorization and resource
existence before calling it. Its validators describe that exact representation;
it is not a persistence or authorization mechanism. `HttpDate.format` emits
IMF-fixdate, and parse also accepts obsolete RFC850/asctime formats.
