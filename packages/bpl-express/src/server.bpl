extern __bpl_file_modified(fd: int, seconds: *long) ret int;
extern memmove(dest: *void, src: *void, size: ulong) ret *void;
import [Representation] from "./representation.bpl";
import [String] from "std/string.bpl";
import [ShutdownSignals] from "./shutdown.bpl";
import [TlsContext], [TlsConnection] from "bpl-tls";
import [Array] from "std/array.bpl";
import getpeername, inet_ntop from "./libc.bpl";
import [Map] from "std/map.bpl";
import [Option] from "std/option.bpl";
import [Router], [RouteHandler] from "./router.bpl";
import [Request], [Response], [HttpMethod], [HttpException], [ExceptionHandler], reasonPhrase from "./http.bpl";
import socket, bind, listen, accept, read, close, setsockopt, htons, printf, sprintf, memset, strncmp, strlen, open, lseek, malloc, free, strcmp, realpath, inet_addr from "./libc.bpl";
import kill, fork, waitpid, getpid, getppid, prctl, _exit, usleep, clock_gettime, poll, __errno_location, [timespec], [pollfd] from "./libc.bpl";
import [sockaddr_in], [timeval] from "./libc.bpl";
import [HttpParser], [ParsedRequest] from "bpl-http-parser";
export [App];
export [Request];
export [Response];
export [Router];

frame defaultStaticMiddleware(_req: *Request, _res: *Response) {
}

frame defaultWorkerShutdown() {
}

struct App {
    router: Router,
    before_requests: Array<RouteHandler>,
    after_requests: Array<RouteHandler>,
    tls: *TlsContext,
    port: int,
    shutdown_timeout_seconds: long,
    worker_restart_limit: int,
    worker_shutdown: Func<void>(),
    static_url: string,
    static_dir: string,
    static_middleware: RouteHandler,
    # Cache-Control max-age for static files in seconds; negative omits it.
    static_max_age: long,
    timeout_seconds: long,
    request_timeout_seconds: long,
    # Requests served per plain-HTTP connection; 1 (the default) disables
    # keep-alive. Set with keepAlive().
    keep_alive_requests: int,
    keep_alive_idle_seconds: long,
    # Renders the response for a handler that threw (see fail()).
    exception_handler: ExceptionHandler,
    has_exception_handler: bool,
    frame new() ret App {
        local app: App;
        app.router = Router.new();
        app.before_requests = Array<RouteHandler>.new(4);
        app.after_requests = Array<RouteHandler>.new(4);
        app.tls = nullptr;
        app.port = 3000;
        app.shutdown_timeout_seconds = 10;
        app.worker_restart_limit = 30;
        app.worker_shutdown = defaultWorkerShutdown;
        app.has_exception_handler = false;
        app.static_url = "";
        app.static_dir = "";
        app.static_middleware = defaultStaticMiddleware;
        app.static_max_age = -1;
        app.timeout_seconds = 5;
        app.request_timeout_seconds = 10;
        app.keep_alive_requests = 1;
        app.keep_alive_idle_seconds = 5;
        return app;
    }
    # Persistent plain-HTTP connections: up to `maxRequests` (2 to 10000)
    # requests per connection, closing a connection idle for `idleSeconds`
    # (1 to 300). Idle connections wait in the accept loop's pending set, so
    # they do not block other clients. HTTPS connections still serve one
    # request each.
    frame keepAlive(this: *App, maxRequests: int, idleSeconds: long) {
        if ((maxRequests < 2) || (maxRequests > 10000) || (idleSeconds < 1) || (idleSeconds > 300)) {
            throw "Keep-alive needs 2 to 10000 requests and 1 to 300 idle seconds";
        }
        this.keep_alive_requests = maxRequests;
        this.keep_alive_idle_seconds = idleSeconds;
    }
    frame beforeRequest(this: *App, handler: RouteHandler) {
        this.before_requests.push(handler);
    }
    frame afterRequest(this: *App, handler: RouteHandler) {
        this.after_requests.push(handler);
    }
    # Sets the handler that reports and renders exceptions thrown by
    # request hooks and routes.
    frame onException(this: *App, handler: ExceptionHandler) {
        this.exception_handler = handler;
        this.has_exception_handler = true;
    }
    # Ends a request whose handler threw. `status` is an HttpException's
    # status, or 0 for any other exception, which also closes the
    # connection. With headers already sent the response just ends.
    # Otherwise the exception handler renders it; when there is none, when
    # it throws, or when it sends nothing, an HttpException gets its
    # message (or reason phrase) as text and anything else a 500.
    frame fail(this: *App, req: *Request, res: *Response, status: int, message: string) {
        if (status == 0) {
            res.handler_failed = true;
        }
        if (res.headers_sent) {
            res.end();
            return;
        }
        if (this.has_exception_handler) {
            local handler: ExceptionHandler = this.exception_handler;
            try {
                handler(req, res, status, message);
            } catch {
                res.handler_failed = true;
            }
        }
        if (res.headers_sent) {
            res.end();
            return;
        }
        if (status > 0) {
            local text: string = reasonPhrase(status);
            if ((message != nullptr) && (message[0] != 0)) {
                text = message;
            }
            res.status(status).text(text);
        } else {
            res.status(500).text("Internal server error");
        }
    }
    frame complete(this: *App, req: *Request, res: *Response) {
        if (!res.runCompletions(req)) {
            return;
        }
        loop (local i: int = 0; i < this.after_requests.len(); i = i + 1) {
            local observer: RouteHandler = this.after_requests.get(i);
            try {
                observer(req, res);
            } catch {
                printf("HTTP completion observer failed\n");
            }
        }
    }
    frame onWorkerShutdown(this: *App, handler: Func<void>()) {
        this.worker_shutdown = handler;
    }
    frame useStatic(this: *App, url: string, dir: string) {
        this.static_url = url;
        this.static_dir = dir;
    }
    # Sends "Cache-Control: public, max-age=N" with static files (0 to one
    # year; 0 means revalidate every time using the ETag). Static
    # middleware can still override the header.
    frame staticMaxAge(this: *App, seconds: long) {
        if ((seconds < 0) || (seconds > 31536000)) {
            throw "Static max-age must be 0 to 31536000 seconds";
        }
        this.static_max_age = seconds;
    }
    frame useStaticMiddleware(this: *App, handler: RouteHandler) {
        this.static_middleware = handler;
    }
    frame use(this: *App, handler: RouteHandler) {
        this.router.addMiddleware(handler);
    }
    frame useRouter(this: *App, path: string, router: *Router) {
        this.router.useRouter(path, router);
    }
    # Linux IPv4 server. Loopback is the default; use listenOn for public binding.
    frame open(this: *App, port: int, host: string) ret int {
        if ((port < 0) || (port > 65535)) {
            throw "Invalid listen port";
        }
        if (host == nullptr) {
            throw "Invalid listen host";
        }
        local fd: int = socket(2, 2049, 0);
        if (fd < 0) {
            throw "Socket creation failed";
        }
        local opt: int = 1;
        setsockopt(fd, 1, 2, cast<*void>(&opt), 4);
        local address: sockaddr_in;
        memset(&address, 0, sizeof<sockaddr_in>());
        address.sin_family = 2;
        address.sin_port = htons(cast<ushort>(port));
        address.sin_addr = inet_addr(host);
        if ((address.sin_addr == 4294967295) || (bind(fd, &address, 16) < 0) || (listen(fd, 128) < 0)) {
            close(fd);
            throw "Cannot bind HTTP listener";
        }
        this.port = port;
        return fd;
    }
    frame listen(this: *App, port: int) {
        this.listenOn(port, "127.0.0.1");
    }
    frame listenOn(this: *App, port: int, host: string) {
        local fd: int = this.open(port, host);
        defer close(fd);
        local protocol: string = "HTTP";
        if (this.tls != nullptr) {
            protocol = "HTTPS";
        }
        printf("%s listening on %s:%d\n", protocol, host, port);
        local signals: ShutdownSignals = ShutdownSignals.new();
        local scope: *ShutdownSignals = &signals;
        defer scope.destroy();
        this.acceptLoop(fd, scope);
    }
    # Native HTTPS. Certificate chain and private key are PEM files.
    frame listenTLS(this: *App, port: int, host: string, certificateFile: string, keyFile: string) {
        local context: TlsContext = TlsContext.serverContext(certificateFile, keyFile);
        local cleanup: *TlsContext = &context;
        defer cleanup.destroy();
        this.tls = &context;
        defer this.clearTLS();
        this.listenOn(port, host);
    }
    frame listenTLSWorkers(this: *App, port: int, host: string, workers: int, initialize: Func<void>(), certificateFile: string, keyFile: string) {
        local context: TlsContext = TlsContext.serverContext(certificateFile, keyFile);
        local cleanup: *TlsContext = &context;
        defer cleanup.destroy();
        this.tls = &context;
        defer this.clearTLS();
        this.listenWorkers(port, host, workers, initialize);
    }
    frame clearTLS(this: *App) {
        this.tls = nullptr;
    }
    # Bounded Linux process workers. Init must open all worker-local connections.
    frame listenWorkers(this: *App, port: int, host: string, workers: int, initialize: Func<void>()) {
        if ((workers < 1) || (workers > 8)) {
            throw "Worker count must be 1 to 8";
        }
        if ((this.worker_restart_limit < 1) || (this.worker_restart_limit > 1000)) {
            throw "Worker restart limit must be 1 to 1000";
        }
        if ((this.shutdown_timeout_seconds < 1) || (this.shutdown_timeout_seconds > 300)) {
            throw "Shutdown grace must be 1 to 300 seconds";
        }
        local fd: int = this.open(port, host);
        defer close(fd);
        local signals: ShutdownSignals = ShutdownSignals.new();
        local scope: *ShutdownSignals = &signals;
        defer scope.destroy();
        local parent: int = getpid();
        local pids: int[8] = [0, 0, 0, 0, 0, 0, 0, 0];
        local workerPids: *int = &pids[0];
        defer App.stopWorkers(workerPids, workers, parent, this.shutdown_timeout_seconds);
        loop (local slot: int = 0; slot < workers; slot = slot + 1) {
            pids[slot] = this.startWorker(fd, parent, initialize, signals.fd);
            if (pids[slot] < 0) {
                throw "Cannot start HTTP worker";
            }
        }
        local protocol: string = "HTTP";
        if (this.tls != nullptr) {
            protocol = "HTTPS";
        }
        printf("%s listening on %s:%d with %d process workers\n", protocol, host, port, workers);
        local restart_window: long = App.monotonicMilliseconds();
        local restarts: int = 0;
        loop {
            if (signals.wait(-1, 100) < 0) {
                break;
            }
            loop (local slot: int = 0; slot < workers; slot = slot + 1) {
                local status: int = 0;
                local ended: int = waitpid(pids[slot], &status, 1);
                local missing: bool = false;
                if (ended < 0) {
                    local error: *int = __errno_location();
                    missing = error[0] == 10;
                }
                if ((ended == pids[slot]) || missing) {
                    pids[slot] = 0;
                    local now: long = App.monotonicMilliseconds();
                    if ((now - restart_window) >= 60000) {
                        restart_window = now;
                        restarts = 0;
                    }
                    restarts = restarts + 1;
                    if (restarts > this.worker_restart_limit) {
                        throw "HTTP worker restart budget exceeded";
                    }
                    if (signals.requested()) {
                        break;
                    }
                    usleep(100000);
                    if (signals.requested()) {
                        break;
                    }
                    pids[slot] = this.startWorker(fd, parent, initialize, signals.fd);
                    if (pids[slot] < 0) {
                        throw "Cannot restart HTTP worker";
                    }
                }
            }
        }
    }
    frame stopWorkers(pids: *int, count: int, parent: int, grace: long) {
        if (getpid() != parent) {
            return;
        }
        loop (local i: int = 0; i < count; i = i + 1) {
            if (pids[i] > 0) {
                kill(pids[i], 15);
            }
        }
        local deadline: long = App.monotonicMilliseconds() + (grace * 1000);
        loop {
            local remaining: int = 0;
            loop (local i: int = 0; i < count; i = i + 1) {
                if (pids[i] > 0) {
                    local status: int = 0;
                    local ended: int = waitpid(pids[i], &status, 1);
                    if (ended == pids[i]) {
                        pids[i] = 0;
                    } else if (ended < 0) {
                        local error: *int = __errno_location();
                        if (error[0] == 10) {
                            pids[i] = 0;
                        }
                    }
                    if (pids[i] > 0) {
                        remaining = remaining + 1;
                    }
                }
            }
            if (remaining == 0) {
                return;
            }
            if (App.monotonicMilliseconds() >= deadline) {
                break;
            }
            usleep(10000);
        }
        loop (local i: int = 0; i < count; i = i + 1) {
            if (pids[i] > 0) {
                kill(pids[i], 9);
            }
        }
        loop (local i: int = 0; i < count; i = i + 1) {
            if (pids[i] > 0) {
                local status: int = 0;
                loop (waitpid(pids[i], &status, 0) < 0) {
                    local error: *int = __errno_location();
                    if (error[0] != 4) {
                        break;
                    }
                }
                pids[i] = 0;
            }
        }
    }
    frame startWorker(this: *App, fd: int, parent: int, initialize: Func<void>(), signal_fd: int) ret int {
        local child: int = fork();
        if (child != 0) {
            return child;
        }
        close(signal_fd);
        # Unexpected supervisor death must also terminate a stuck worker.
        if ((prctl(1, 9, 0, 0, 0) < 0) || (getppid() != parent)) {
            _exit(1);
        }
        try {
            local signals: ShutdownSignals = ShutdownSignals.new();
            initialize();
            this.acceptLoop(fd, &signals);
            this.worker_shutdown();
        } catch {
            _exit(1);
        }
        _exit(0);
        return 0;
    }
    # Accepted connections wait in a pending set until they are ready to
    # serve, so idle sockets (browser preconnects, clients that never send)
    # and clients that stall partway through a request do not occupy the
    # worker. Plain HTTP requests are assembled here from whatever bytes are
    # available and handed to serveRequest once complete, invalid, too
    # large or past the request deadline (which answers 408). TLS connections
    # are handed over on their first bytes, since the handshake reads in
    # blocking steps. A connection that stays silent for the request timeout
    # is closed. Returns when shutdown is requested.
    frame acceptLoop(this: *App, fd: int, signals: *ShutdownSignals) {
        # [0] shutdown signals, [1] listener, [2..] pending connections.
        local fds: pollfd[66];
        local accepted_at: long[64];
        # Bytes read so far for each pending plain connection.
        local buffers: string[64];
        local used: long[64];
        # Requests already served on each connection, and its idle limit.
        local served: int[64];
        local limits: long[64];
        local pending: int = 0;
        local idle_limit: long = this.request_timeout_seconds * 1000;
        loop {
            if (signals.requested()) {
                break;
            }
            fds[0].fd = signals.fd;
            fds[0].events = 1;
            fds[0].revents = 0;
            # A full pending set stops accepting until a connection frees up.
            fds[1].fd = fd;
            if (pending >= 64) {
                fds[1].fd = -1;
            }
            fds[1].events = 1;
            fds[1].revents = 0;
            local wait: int = -1;
            local now: long = App.monotonicMilliseconds();
            loop (local i: int = 0; i < pending; i = i + 1) {
                fds[2 + i].events = 1;
                fds[2 + i].revents = 0;
                local left: long = (accepted_at[i] + limits[i]) - now;
                if (left < 0) {
                    left = 0;
                }
                if ((wait < 0) || (left < cast<long>(wait))) {
                    wait = cast<int>(left);
                }
            }
            local result: int = poll(&fds[0], cast<ulong>(2 + pending), wait);
            if (signals.requested()) {
                break;
            }
            if (result < 0) {
                local error: *int = __errno_location();
                if (error[0] == 4) {
                    continue;
                }
                break;
            }
            now = App.monotonicMilliseconds();
            # Serve ready connections; drop ones idle past the limit.
            local kept: int = 0;
            loop (local i: int = 0; i < pending; i = i + 1) {
                local client: int = fds[2 + i].fd;
                local serve: bool = false;
                local drop: bool = false;
                if (fds[2 + i].revents != 0) {
                    if (this.tls != nullptr) {
                        serve = true;
                    } else {
                        local before: long = used[i];
                        local state: int = this.assembleRequest(client, &buffers[i], &used[i]);
                        serve = state == 1;
                        drop = state == 2;
                        if ((before == 0) && (used[i] > 0) && (served[i] > 0)) {
                            # A kept connection's next request has started:
                            # its deadline counts from the first byte.
                            accepted_at[i] = now;
                            limits[i] = idle_limit;
                        }
                    }
                } else if ((now - accepted_at[i]) >= limits[i]) {
                    # A partial request gets its 408; a silent one is closed.
                    serve = used[i] > 0;
                    drop = !serve;
                }
                if (serve) {
                    local rest: string = nullptr;
                    local rest_used: long = 0;
                    local count: int = served[i];
                    local keep: bool = false;
                    try {
                        keep = this.serveKept(client, buffers[i], used[i], accepted_at[i], count, &rest, &rest_used);
                        # Pipelined requests already buffered are served now.
                        loop (keep && App.requestReady(rest, rest_used)) {
                            count = count + 1;
                            local next: string = rest;
                            rest = nullptr;
                            keep = this.serveKept(client, next, rest_used, App.monotonicMilliseconds(), count, &rest, &rest_used);
                        }
                    } catch {
                        keep = false;
                    }
                    if (keep) {
                        fds[2 + kept].fd = client;
                        accepted_at[kept] = App.monotonicMilliseconds();
                        buffers[kept] = rest;
                        used[kept] = rest_used;
                        served[kept] = count + 1;
                        limits[kept] = this.keep_alive_idle_seconds * 1000;
                        if (rest_used > 0) {
                            limits[kept] = idle_limit;
                        }
                        kept = kept + 1;
                    } else {
                        free(rest);
                        close(client);
                    }
                } else if (drop) {
                    free(buffers[i]);
                    close(client);
                } else {
                    fds[2 + kept].fd = client;
                    accepted_at[kept] = accepted_at[i];
                    buffers[kept] = buffers[i];
                    used[kept] = used[i];
                    served[kept] = served[i];
                    limits[kept] = limits[i];
                    kept = kept + 1;
                }
            }
            pending = kept;
            if ((fds[1].fd >= 0) && (fds[1].revents != 0)) {
                # Drain the backlog; another worker may win the race.
                loop (pending < 64) {
                    local client: int = accept(fd, nullptr, nullptr);
                    if (client < 0) {
                        break;
                    }
                    fds[2 + pending].fd = client;
                    accepted_at[pending] = App.monotonicMilliseconds();
                    buffers[pending] = nullptr;
                    used[pending] = 0;
                    served[pending] = 0;
                    limits[pending] = idle_limit;
                    pending = pending + 1;
                }
            }
        }
        loop (local i: int = 0; i < pending; i = i + 1) {
            free(buffers[i]);
            close(fds[2 + i].fd);
        }
    }
    # Reads the bytes available on a readable plain connection into its
    # buffer (allocated on first use). Returns 0 while the request is still
    # incomplete, 1 when serveRequest should answer it (complete, invalid,
    # too large, or the client closed partway through), and 2 when the
    # connection closed or failed before sending anything.
    frame assembleRequest(this: *App, client: int, buffer: *string, used: *long) ret int {
        if (buffer[0] == nullptr) {
            buffer[0] = malloc(1130497);
            if (buffer[0] == nullptr) {
                return 2;
            }
        }
        local count: long = read(client, buffer[0] + used[0], cast<ulong>(1130496 - used[0]));
        if (count <= 0) {
            if (used[0] > 0) {
                return 1;
            }
            return 2;
        }
        used[0] = used[0] + count;
        buffer[0][used[0]] = 0;
        if (used[0] >= 1130496) {
            return 1;
        }
        if (App.requestReady(buffer[0], used[0])) {
            return 1;
        }
        return 0;
    }
    # Whether `used` buffered bytes hold a complete or invalid request.
    frame requestReady(buffer: string, used: long) ret bool {
        if ((buffer == nullptr) || (used <= 0)) {
            return false;
        }
        local parsed: ParsedRequest = HttpParser.parseBytes(buffer, used);
        local ready: bool = parsed.valid || (parsed.error_code != 0);
        parsed.destroy();
        return ready;
    }
    frame releaseBuffer(buffer: *string) {
        free(buffer[0]);
        buffer[0] = nullptr;
    }
    # Whether the client allows reusing the connection: HTTP/1.1 unless
    # "Connection: close", HTTP/1.0 only with "Connection: keep-alive".
    frame clientKeepsAlive(buffer: string, used: long, req: *Request) ret bool {
        local line: long = 0;
        loop (((line + 1) < used) && !((buffer[line] == '\r') && (buffer[line + 1] == '\n'))) {
            line = line + 1;
        }
        if (line < 8) {
            return false;
        }
        local http11: bool = strncmp(buffer + (line - 8), "HTTP/1.1", 8) == 0;
        local wanted: bool = http11;
        local header: Option<string> = req.header("connection");
        if (header.isSome()) {
            local value: string = header.unwrap();
            local i: long = 0;
            loop (value[i] != 0) {
                loop ((value[i] == ' ') || (value[i] == '\t') || (value[i] == ',')) {
                    i = i + 1;
                }
                local start: long = i;
                loop ((value[i] != 0) && (value[i] != ',') && (value[i] != ' ') && (value[i] != '\t')) {
                    i = i + 1;
                }
                if (App.tokenIs(value, start, i, "close")) {
                    return false;
                }
                if (App.tokenIs(value, start, i, "keep-alive")) {
                    wanted = true;
                }
            }
        }
        return wanted;
    }
    frame tokenIs(text: string, start: long, end: long, word: string) ret bool {
        local length: long = cast<long>(strlen(word));
        if ((end - start) != length) {
            return false;
        }
        loop (local i: long = 0; i < length; i = i + 1) {
            local c: char = text[start + i];
            if ((c >= 'A') && (c <= 'Z')) {
                c = c + cast<char>(32);
            }
            if (c != word[i]) {
                return false;
            }
        }
        return true;
    }
    frame monotonicMilliseconds() ret long {
        local now: timespec;
        if (clock_gettime(1, &now) < 0) {
            throw "Cannot read monotonic clock";
        }
        return (now.tv_sec * 1000) + (now.tv_nsec / 1000000);
    }
    # One bounded request per connection, with Connection: close.
    frame serveConnection(this: *App, fd: int) {
        this.serveRequest(fd, nullptr, 0, App.monotonicMilliseconds());
    }
    # Serves `fd` like serveConnection. `initial` holds `initial_used` bytes
    # already read by acceptLoop (or is null) and is freed here; the request
    # deadline counts from `started`, the time the connection was accepted.
    frame serveRequest(this: *App, fd: int, initial: string, initial_used: long, started: long) {
        local rest: string = nullptr;
        local rest_used: long = 0;
        if (this.serveKept(fd, initial, initial_used, started, this.keep_alive_requests, &rest, &rest_used)) {
            free(rest);
        }
    }
    # serveRequest for the `served`-th request of a connection. Returns true
    # when the connection may serve another request; then the unread bytes
    # stay in `rest` (owned by the caller, `rest_used` bytes).
    frame serveKept(this: *App, fd: int, initial: string, initial_used: long, started: long, served: int, rest: *string, rest_used: *long) ret bool {
        rest[0] = nullptr;
        rest_used[0] = 0;
        local buffer: string = initial;
        if (buffer == nullptr) {
            buffer = malloc(1130497);
            if (buffer == nullptr) {
                return false;
            }
        }
        local owned: *string = &buffer;
        defer App.releaseBuffer(owned);
        if ((this.timeout_seconds < 1) || (this.timeout_seconds > 300) || (this.request_timeout_seconds < 1) || (this.request_timeout_seconds > 300)) {
            throw "HTTP deadlines must be 1 to 300 seconds";
        }
        local deadline: long = started + (this.request_timeout_seconds * 1000);
        local timeout: timeval;
        timeout.tv_sec = this.timeout_seconds;
        timeout.tv_usec = 0;
        setsockopt(fd, 1, 20, &timeout, cast<uint>(sizeof<timeval>()));
        setsockopt(fd, 1, 21, &timeout, cast<uint>(sizeof<timeval>()));
        local tls: TlsConnection = TlsConnection.empty();
        local cleanup_tls: *TlsConnection = &tls;
        defer cleanup_tls.destroy();
        if (this.tls != nullptr) {
            if (!tls.open(this.tls, fd, nullptr, deadline)) {
                return false;
            }
        }
        defer tls.shutdown(TlsConnection.deadline(this.timeout_seconds));
        local used: long = initial_used;
        # Bytes handed over by acceptLoop are parsed before reading more.
        local read_more: bool = used == 0;
        local res: Response = Response.new(fd);
        res.write_timeout_seconds = this.timeout_seconds;
        if (this.tls != nullptr) {
            res.tls = &tls;
        }
        local cleanup_res: *Response = &res;
        defer cleanup_res.destroy();
        loop {
            local remaining: long = deadline - App.monotonicMilliseconds();
            if (remaining <= 0) {
                res.status(408).text("Request deadline exceeded");
                return false;
            }
            if (!read_more) {
                read_more = true;
            } else {
                if (remaining > (this.timeout_seconds * 1000)) {
                    remaining = this.timeout_seconds * 1000;
                }
                local count: long = 0;
                if (this.tls != nullptr) {
                    local read_deadline: long = App.monotonicMilliseconds() + remaining;
                    if (read_deadline > deadline) {
                        read_deadline = deadline;
                    }
                    count = tls.read(buffer + used, 1130496 - used, read_deadline);
                } else {
                    local ready: pollfd;
                    ready.fd = fd;
                    ready.events = 1;
                    ready.revents = 0;
                    local available: int = poll(&ready, 1, cast<int>(remaining));
                    if (available == 0) {
                        res.status(408).text("Request timed out");
                        return false;
                    }
                    if (available < 0) {
                        local error: *int = __errno_location();
                        if (error[0] == 4) {
                            continue;
                        }
                        return false;
                    }
                    count = read(fd, buffer + used, cast<ulong>(1130496 - used));
                }
                if (count <= 0) {
                    if (count < 0) {
                        res.status(408).text("Request read failed or timed out");
                    } else {
                        res.status(400).text("Incomplete request");
                    }
                    return false;
                }
                used = used + count;
                buffer[used] = 0;
            }
            local parsed: ParsedRequest = HttpParser.parseBytes(buffer, used);
            if (!parsed.valid) {
                local code: int = parsed.error_code;
                parsed.destroy();
                if (code != 0) {
                    res.status(code).text("Invalid request");
                    return false;
                }
                if (used >= 1130496) {
                    res.status(413).text("Request too large");
                    return false;
                }
                continue;
            }
            local consumed: long = parsed.message_length;
            local req: Request = this.fromParsed(&parsed);
            local cleanup_req: *Request = &req;
            defer cleanup_req.destroy();
            req.started_at = started;
            local address: sockaddr_in;
            local address_size: uint = cast<uint>(sizeof<sockaddr_in>());
            if ((getpeername(fd, &address, &address_size) == 0) && (address.sin_family == 2)) {
                inet_ntop(2, &address.sin_addr, cast<string>(&req.peer_ip[0]), 16);
            }
            defer this.complete(cleanup_req, cleanup_res);
            res.head_only = req.method == HttpMethod.HEAD;
            res.keep_alive = (this.tls == nullptr) && ((served + 1) < this.keep_alive_requests) && (consumed > 0) && (consumed <= used) && App.clientKeepsAlive(buffer, used, &req);
            try {
                loop (local i: int = 0; i < this.before_requests.len(); i = i + 1) {
                    local ware: RouteHandler = this.before_requests.get(i);
                    ware(&req, &res);
                    if (res.body_sent) {
                        break;
                    }
                }
                if (!res.body_sent) {
                    if ((req.method == HttpMethod.UNKNOWN) && !this.router.methodFallback) {
                        res.status(405).text("Unsupported method");
                    } else if (!this.tryServeStatic(&req, &res)) {
                        this.router.handle(&req, &res);
                    }
                }
                res.end();
            } catch (failure: HttpException) {
                this.fail(&req, &res, failure.status, failure.message);
            } catch (message: string) {
                this.fail(&req, &res, 0, message);
            } catch {
                this.fail(&req, &res, 0, nullptr);
            }
            if (!res.keep_alive || res.io_failed || res.handler_failed || !res.body_sent) {
                return false;
            }
            # Keep the bytes after this request (a pipelined request).
            local left: long = used - consumed;
            if (left > 0) {
                memmove(buffer, buffer + consumed, cast<ulong>(left));
            }
            buffer[left] = 0;
            rest[0] = buffer;
            rest_used[0] = left;
            buffer = nullptr;
            return true;
        }
    }
    # Content-Type for a static file name (by extension, case-insensitive);
    # unknown extensions are application/octet-stream.
    frame mimeType(path: string) ret string {
        local types: string[38] = [".html", "text/html; charset=utf-8", ".htm", "text/html; charset=utf-8", ".css", "text/css; charset=utf-8", ".js", "text/javascript; charset=utf-8", ".mjs", "text/javascript; charset=utf-8", ".json", "application/json", ".map", "application/json", ".txt", "text/plain; charset=utf-8", ".csv", "text/csv; charset=utf-8", ".xml", "application/xml", ".svg", "image/svg+xml", ".png", "image/png", ".jpg", "image/jpeg", ".jpeg", "image/jpeg", ".gif", "image/gif", ".webp", "image/webp", ".ico", "image/x-icon", ".wasm", "application/wasm", ".woff2", "font/woff2"];
        local length: long = cast<long>(strlen(path));
        loop (local i: int = 0; i < 38; i = i + 2) {
            local ext: string = types[i];
            local size: long = cast<long>(strlen(ext));
            if (length >= size) {
                local same: bool = true;
                loop (local j: long = 0; j < size; j = j + 1) {
                    local c: char = path[(length - size) + j];
                    if ((c >= 'A') && (c <= 'Z')) {
                        c = c + cast<char>(32);
                    }
                    if (c != ext[j]) {
                        same = false;
                        break;
                    }
                }
                if (same) {
                    return types[i + 1];
                }
            }
        }
        return "application/octet-stream";
    }
    frame tryServeStatic(this: *App, req: *Request, res: *Response) ret bool {
        local prefix: long = cast<long>(strlen(this.static_url));
        if ((prefix == 0) || ((req.method != HttpMethod.GET) && (req.method != HttpMethod.HEAD))) {
            return false;
        }
        local len: long = cast<long>(strlen(req.path));
        if ((len < prefix) || (strncmp(req.path, this.static_url, cast<ulong>(prefix)) != 0)) {
            return false;
        }
        if ((len > prefix) && (req.path[prefix] != '/') && (this.static_url[prefix - 1] != '/')) {
            return false;
        }
        local root: string = realpath(this.static_dir, nullptr);
        if (root == nullptr) {
            return false;
        }
        defer free(root);
        local relative: string = HttpParser.decode(req.path + prefix, len - prefix, false);
        if (relative == nullptr) {
            res.status(400).text("Invalid path");
            return true;
        }
        defer free(relative);
        local root_len: long = cast<long>(strlen(root));
        local rel_len: long = cast<long>(strlen(relative));
        local candidate: string = malloc(cast<ulong>(root_len + rel_len + 14));
        if (candidate == nullptr) {
            throw "Static path allocation failed";
        }
        defer free(candidate);
        local i: long = 0;
        loop (i < root_len) {
            candidate[i] = root[i];
            i = i + 1;
        }
        candidate[i] = '/';
        i = i + 1;
        loop (local j: long = 0; j < rel_len; j = j + 1) {
            candidate[i] = relative[j];
            i = i + 1;
        }
        if ((rel_len == 0) || (candidate[i - 1] == '/')) {
            local index: string = "index.html";
            loop (local j: int = 0; j < 10; j = j + 1) {
                candidate[i] = index[j];
                i = i + 1;
            }
        }
        candidate[i] = 0;
        local path: string = realpath(candidate, nullptr);
        if (path == nullptr) {
            return false;
        }
        defer free(path);
        # Canonical containment prevents escaping the configured asset root.
        if ((strncmp(path, root, cast<ulong>(root_len)) != 0) || ((root_len > 1) && (path[root_len] != '/'))) {
            res.status(403).text("Forbidden");
            return true;
        }
        # Linux O_NOFOLLOW
        local file: int = open(path, 131072);
        if (file < 0) {
            return false;
        }
        defer close(file);
        local size: long = lseek(file, 0, 2);
        if ((size < 0) || (size > 8388608) || (lseek(file, 0, 0) < 0)) {
            res.status(413).text("Static file too large");
            return true;
        }
        local content: string = malloc(cast<ulong>(size + 1));
        if (content == nullptr) {
            throw "Static file allocation failed";
        }
        defer free(content);
        local got: long = 0;
        loop (got < size) {
            local n: long = read(file, content + got, cast<ulong>(size - got));
            if (n <= 0) {
                res.status(500).text("File read failed");
                return true;
            }
            got = got + n;
        }
        res.setHeader("Content-Type", App.mimeType(path));
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (this.static_max_age >= 0) {
            local cache: char[64];
            sprintf(cast<string>(&cache[0]), "public, max-age=%ld", this.static_max_age);
            if (this.static_max_age == 0) {
                sprintf(cast<string>(&cache[0]), "no-cache");
            }
            res.setHeader("Cache-Control", cast<string>(&cache[0]));
        }
        req.setState("request.route", "[static]");
        this.static_middleware(req, res);
        if (!res.body_sent) {
            local tag: String = Representation.tag(content, size);
            local tagOwner: *String = &tag;
            defer tagOwner.destroy();
            local modified: long = -1;
            if (__bpl_file_modified(file, &modified) != 0) {
                modified = -1;
            }
            Representation.send(req, res, content, size, tag.data, modified);
        }
        return true;
    }
    # Moves allocations from parsed into Request. Do not destroy parsed afterward.
    frame fromParsed(this: *App, parsed: *ParsedRequest) ret Request {
        local req: Request;
        req.target = parsed.target;
        req.path = parsed.path;
        req.body = parsed.body;
        req.body_length = parsed.body_length;
        req.headers = parsed.headers;
        req.trailers = parsed.trailers;
        req.query = parsed.query;
        req.params = parsed.params;
        req.state = Map<string, string>.new();
        req.peer_ip[0] = 0;
        req.started_at = 0;
        req.method = HttpMethod.UNKNOWN;
        req.original_method = Option<HttpMethod>.None;
        req.session_context = nullptr;
        if (strcmp(parsed.method, "GET") == 0) {
            req.method = HttpMethod.GET;
        } else if (strcmp(parsed.method, "POST") == 0) {
            req.method = HttpMethod.POST;
        } else if (strcmp(parsed.method, "PUT") == 0) {
            req.method = HttpMethod.PUT;
        } else if (strcmp(parsed.method, "DELETE") == 0) {
            req.method = HttpMethod.DELETE;
        } else if (strcmp(parsed.method, "PATCH") == 0) {
            req.method = HttpMethod.PATCH;
        } else if (strcmp(parsed.method, "OPTIONS") == 0) {
            req.method = HttpMethod.OPTIONS;
        } else if (strcmp(parsed.method, "HEAD") == 0) {
            req.method = HttpMethod.HEAD;
        } else if (strcmp(parsed.method, "QUERY") == 0) {
            req.method = HttpMethod.QUERY;
        }
        free(parsed.method);
        parsed.method = nullptr;
        return req;
    }
    frame parseRequest(this: *App, raw: string) ret Request {
        local parsed: ParsedRequest = HttpParser.parse(raw);
        if (!parsed.valid) {
            parsed.destroy();
            throw "Invalid request";
        }
        return this.fromParsed(&parsed);
    }
    frame destroy(this: *App) {
        this.router.destroy();
        this.before_requests.destroy();
        this.after_requests.destroy();
    }
}
