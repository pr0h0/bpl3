import [TlsConnection] from "bpl-tls";
import [Array] from "std/array.bpl";
import [Map] from "std/map.bpl";
import [Option] from "std/option.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import [HttpParser], [HttpHeaders], [HeaderField] from "bpl-http-parser";
import releaseStrings from "bpl-http-parser";
import send, strlen, sprintf, printf, free, __errno_location from "./libc.bpl";
export [Request];
export [Response];
export [HttpMethod];
export httpMethodName;
export knownHttpMethods;
export writeAll;

enum HttpMethod {
    GET,
    POST,
    PUT,
    DELETE,
    PATCH,
    OPTIONS,
    HEAD,
    UNKNOWN,
    QUERY,
}

frame httpMethodName(method: HttpMethod) ret string {
    return match (method) {
        HttpMethod.GET => "GET",
        HttpMethod.HEAD => "HEAD",
        HttpMethod.POST => "POST",
        HttpMethod.PUT => "PUT",
        HttpMethod.PATCH => "PATCH",
        HttpMethod.DELETE => "DELETE",
        HttpMethod.OPTIONS => "OPTIONS",
        HttpMethod.QUERY => "QUERY",
        HttpMethod.UNKNOWN => "UNKNOWN",
    };
}

frame knownHttpMethods() ret HttpMethod[8] {
    return [HttpMethod.GET, HttpMethod.HEAD, HttpMethod.POST, HttpMethod.PUT, HttpMethod.PATCH, HttpMethod.DELETE, HttpMethod.OPTIONS, HttpMethod.QUERY];
}

# Linux MSG_NOSIGNAL prevents a disconnected client from terminating the process.
frame writeAll(fd: int, data: string, size: long) ret bool {
    local offset: long = 0;
    loop (offset < size) {
        local written: long = send(fd, data + offset, cast<ulong>(size - offset), 16384);
        if (written < 0) {
            local error: *int = __errno_location();
            if (error[0] == 4) {
                continue;
            }
        }
        if (written <= 0) {
            return false;
        }
        offset = offset + written;
    }
    return true;
}

struct Request {
    method: HttpMethod,
    original_method: Option<HttpMethod>,
    # Borrowed by session middleware during dispatch; unused by the server.
    session_context: *void,
    peer_ip: char[16],
    started_at: long,
    target: string,
    path: string,
    query: Map<string, string>,
    headers: HttpHeaders,
    trailers: HttpHeaders,
    body: string,
    body_length: long,
    params: Map<string, string>,
    state: Map<string, string>,
    frame new() ret Request {
        local req: Request;
        req.method = HttpMethod.UNKNOWN;
        req.original_method = Option<HttpMethod>.None;
        req.session_context = nullptr;
        req.peer_ip[0] = 0;
        req.started_at = 0;
        req.target = nullptr;
        req.path = nullptr;
        req.body = nullptr;
        req.body_length = 0;
        req.query = Map<string, string>.new();
        req.headers = HttpHeaders.new();
        req.trailers = HttpHeaders.new();
        req.params = Map<string, string>.new();
        req.state = Map<string, string>.new();
        return req;
    }
    frame realMethod(this: *Request) ret HttpMethod {
        return this.original_method.unwrapOr(this.method);
    }

    frame setMethod(this: *Request, method: HttpMethod) {
        this.original_method = Option<HttpMethod>.Some(this.realMethod());
        this.method = method;
    }

    # Socket peer, never derived from forwarding headers. Empty in synthetic requests.
    frame peerAddress(this: *Request) ret string {
        return cast<string>(&this.peer_ip[0]);
    }
    frame getParam(this: *Request, key: string) ret Option<string> {
        return this.params.get(key);
    }
    # The original encoded path and query, including before mount rewrites.
    frame requestTarget(this: *Request) ret string {
        if (this.target != nullptr) {
            return this.target;
        }
        return this.path;
    }
    # Header keys are lowercase after parsing.
    frame header(this: *Request, key: string) ret Option<string> {
        return this.headers.get(key);
    }
    # Private application state, separate from client headers/query/path parameters.
    frame setState(this: *Request, key: string, value: string) {
        HttpParser.put(&this.state, HttpParser.copy(key, 0, cast<long>(strlen(key))), HttpParser.copy(value, 0, cast<long>(strlen(value))));
    }
    frame destroy(this: *Request) {
        releaseStrings(&this.query);
        this.headers.destroy();
        this.trailers.destroy();
        releaseStrings(&this.params);
        releaseStrings(&this.state);
        free(this.target);
        free(this.path);
        free(this.body);
        this.target = nullptr;
        this.path = nullptr;
        this.body = nullptr;
    }
}

type SendTransform = Func<bool>(*void, *Response, string, long);
struct CompletionCallback {
    run: Lambda<void>(*Request, *Response),
}
struct HeaderCallback {
    request: *Request,
    run: Lambda<void>(*Request, *Response),
}
frame clearTransforming(res: *Response) {
    res.transforming = false;
}
# Standard reason phrases (RFC 9110). Other codes send an empty phrase,
# which HTTP/1.1 permits.
frame reasonPhrase(code: int) ret string {
    switch (code) {
        case 100: return "Continue";
        case 101: return "Switching Protocols";
        case 200: return "OK";
        case 201: return "Created";
        case 202: return "Accepted";
        case 204: return "No Content";
        case 206: return "Partial Content";
        case 301: return "Moved Permanently";
        case 302: return "Found";
        case 303: return "See Other";
        case 304: return "Not Modified";
        case 307: return "Temporary Redirect";
        case 308: return "Permanent Redirect";
        case 400: return "Bad Request";
        case 401: return "Unauthorized";
        case 403: return "Forbidden";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 406: return "Not Acceptable";
        case 408: return "Request Timeout";
        case 409: return "Conflict";
        case 410: return "Gone";
        case 411: return "Length Required";
        case 412: return "Precondition Failed";
        case 413: return "Content Too Large";
        case 414: return "URI Too Long";
        case 415: return "Unsupported Media Type";
        case 416: return "Range Not Satisfiable";
        case 419: return "Page Expired";
        case 422: return "Unprocessable Content";
        case 429: return "Too Many Requests";
        case 431: return "Request Header Fields Too Large";
        case 500: return "Internal Server Error";
        case 501: return "Not Implemented";
        case 502: return "Bad Gateway";
        case 503: return "Service Unavailable";
        case 504: return "Gateway Timeout";
        case 505: return "HTTP Version Not Supported";
        default: return "";
    }
}

struct Response {
    send_transform: SendTransform,
    transform_context: *void,
    transforming: bool,
    client_fd: int,
    tls: *TlsConnection,
    write_timeout_seconds: long,
    status_code: int,
    headers: HttpHeaders,
    body_sent: bool,
    headers_sent: bool,
    is_chunked: bool,
    head_only: bool,
    io_failed: bool,
    handler_failed: bool,
    # Advertise and allow a persistent connection (set by the server).
    keep_alive: bool,
    completions: Array<CompletionCallback>,
    completed: bool,
    header_hooks: Array<HeaderCallback>,
    headers_finalized: bool,
    # When set, the bytes the response writes are appended here instead of
    # being sent to the client (in-process test clients). Borrowed.
    capture: *StringBuilder,
    frame new(fd: int) ret Response {
        local res: Response;
        res.client_fd = fd;
        res.tls = nullptr;
        res.write_timeout_seconds = 5;
        res.status_code = 200;
        res.send_transform = cast<SendTransform>(cast<*void>(nullptr));
        res.transform_context = nullptr;
        res.transforming = false;
        res.headers = HttpHeaders.new();
        res.body_sent = false;
        res.headers_sent = false;
        res.is_chunked = false;
        res.head_only = false;
        res.io_failed = false;
        res.handler_failed = false;
        res.keep_alive = false;
        res.completions = Array<CompletionCallback>.new(0);
        res.completed = false;
        res.header_hooks = Array<HeaderCallback>.new(0);
        res.headers_finalized = false;
        res.capture = nullptr;
        return res;
    }
    frame status(this: *Response, code: int) ret *Response {
        if (this.headers_sent) {
            throw "Response headers already sent";
        }
        if ((code < 200) || (code > 599)) {
            throw "Invalid response status";
        }
        this.status_code = code;
        return this;
    }
    frame equalHeader(a: string, b: string) ret bool {
        local i: int = 0;
        loop ((a[i] != 0) && (b[i] != 0)) {
            local ac: char = a[i];
            local bc: char = b[i];
            if ((ac >= 'A') && (ac <= 'Z')) {
                ac = ac + cast<char>(32);
            }
            if ((bc >= 'A') && (bc <= 'Z')) {
                bc = bc + cast<char>(32);
            }
            if (ac != bc) {
                return false;
            }
            i = i + 1;
        }
        return a[i] == b[i];
    }
    frame setHeader(this: *Response, key: string, value: string) ret *Response {
        if (this.headers_sent) {
            throw "Response headers already sent";
        }
        if ((key == nullptr) || (value == nullptr) || (key[0] == 0)) {
            throw "Invalid response header";
        }
        local i: int = 0;
        loop (key[i] != 0) {
            if (!HttpParser.token(key[i])) {
                throw "Invalid response header name";
            }
            i = i + 1;
        }
        i = 0;
        loop (value[i] != 0) {
            if (((cast<u8>(value[i]) < cast<u8>(32)) && (value[i] != '\t')) || (value[i] == 127)) {
                throw "Invalid response header value";
            }
            i = i + 1;
        }
        if (Response.equalHeader(key, "content-length") || Response.equalHeader(key, "transfer-encoding") || Response.equalHeader(key, "connection")) {
            throw "Response framing headers are managed by the framework";
        }
        this.headers.set(key, value);
        return this;
    }
    frame appendHeader(this: *Response, key: string, value: string) ret *Response {
        if (this.headers_sent) {
            throw "Response headers already sent";
        }
        if ((key == nullptr) || Response.equalHeader(key, "content-length") || Response.equalHeader(key, "transfer-encoding") || Response.equalHeader(key, "connection")) {
            throw "Response framing headers are managed by the framework";
        }
        this.headers.append(key, value);
        return this;
    }
    frame _output(this: *Response, data: string, size: long) {
        if (this.capture != nullptr) {
            this.capture.appendBytes(data, size);
            return;
        }
        if (!this.io_failed) {
            local ok: bool = false;
            if (this.tls == nullptr) {
                ok = writeAll(this.client_fd, data, size);
            } else {
                ok = this.tls.writeAll(data, size, TlsConnection.deadline(this.write_timeout_seconds));
            }
            if (!ok) {
                this.io_failed = true;
            }
        }
    }
    frame _writeHeaders(this: *Response, size: long) {
        if (this.headers_sent) {
            return;
        }
        this.finalizeHeaders();
        local sb: StringBuilder = StringBuilder.new(256);
        local number: char[32];
        sprintf(cast<string>(&number[0]), "%d", this.status_code);
        sb.append("HTTP/1.1 ");
        sb.append(cast<string>(&number[0]));
        sb.appendChar(' ');
        sb.append(reasonPhrase(this.status_code));
        if (this.keep_alive) {
            sb.append("\r\nConnection: keep-alive\r\n");
        } else {
            sb.append("\r\nConnection: close\r\n");
        }
        if ((this.status_code != 204) && (this.status_code != 304)) {
            if ((size < 0) && !this.head_only) {
                sb.append("Transfer-Encoding: chunked\r\n");
                this.is_chunked = true;
            } else {
                if (size < 0) {
                    size = 0;
                }
                sprintf(cast<string>(&number[0]), "%ld", size);
                sb.append("Content-Length: ");
                sb.append(cast<string>(&number[0]));
                sb.append("\r\n");
            }
        }
        loop (local i: int = 0; i < this.headers.lines.len(); i = i + 1) {
            local line: HeaderField = this.headers.lines.get(i);
            sb.append(line.name);
            sb.append(": ");
            sb.append(line.value);
            sb.append("\r\n");
        }
        sb.append("\r\n");
        this._output(sb.toString(), cast<long>(sb.length));
        sb.destroy();
        this.headers_sent = true;
    }
    # Terminal Express-style send. Streaming uses write(), followed by end().
    frame send(this: *Response, body: string) {
        local size: long = 0;
        if (body != nullptr) {
            size = cast<long>(strlen(body));
        }
        this.sendBytes(body, size);
    }
    frame sendBytes(this: *Response, body: string, size: long) {
        if (this.body_sent) {
            return;
        }
        if ((size < 0) || ((size > 0) && (body == nullptr))) {
            throw "Invalid response buffer";
        }
        if (this.headers_sent) {
            throw "Cannot send after streaming has started";
        }
        if (!this.transforming && (cast<*void>(this.send_transform) != nullptr)) {
            if (this.transform(body, size)) {
                return;
            }
        }
        this._writeHeaders(size);
        if (!this.head_only && (this.status_code != 204) && (this.status_code != 304) && (size > 0)) {
            this._output(body, size);
        }
        this.body_sent = true;
    }
    frame transform(this: *Response, body: string, size: long) ret bool {
        this.transforming = true;
        defer clearTransforming(this);
        local handled: bool = this.send_transform(this.transform_context, this, body, size);
        return handled || this.body_sent;
    }
    frame write(this: *Response, body: string) {
        if (this.body_sent) {
            return;
        }
        this._writeHeaders(-1);
        if (this.head_only || (this.status_code == 204) || (this.status_code == 304) || (body == nullptr)) {
            return;
        }
        local size: long = cast<long>(strlen(body));
        if (size > 0) {
            local number: char[32];
            sprintf(cast<string>(&number[0]), "%lx\r\n", size);
            this._output(cast<string>(&number[0]), cast<long>(strlen(cast<string>(&number[0]))));
            this._output(body, size);
            this._output("\r\n", 2);
        }
    }
    frame end(this: *Response) {
        if (this.body_sent) {
            return;
        }
        this._writeHeaders(0);
        if (this.is_chunked) {
            this._output("0\r\n\r\n", 5);
        }
        this.body_sent = true;
    }
    frame json(this: *Response, body: string) {
        this.setHeader("Content-Type", "application/json; charset=utf-8");
        this.send(body);
    }
    frame text(this: *Response, body: string) {
        this.setHeader("Content-Type", "text/plain; charset=utf-8");
        this.send(body);
    }
    frame html(this: *Response, body: string) {
        this.setHeader("Content-Type", "text/html; charset=utf-8");
        this.send(body);
    }
    frame redirect(this: *Response, location: string) {
        this.status(302).setHeader("Location", location).end();
    }
    # Registers a hook that may change the status and headers just before
    # they are written, whichever of send, json, write or end writes them.
    # The hook receives `req`, which it borrows, and this response. Hooks run
    # once, most recently registered first, so middleware sees the response
    # in the reverse of the order it saw the request. A hook that throws
    # stops the write and propagates the exception. State a hook captures
    # must outlive the response.
    frame beforeHeaders(this: *Response, req: *Request, hook: Lambda<void>(*Request, *Response)) {
        if (this.headers_sent || this.headers_finalized) {
            throw "Response headers already sent";
        }
        this.header_hooks.push(HeaderCallback { request: req, run: hook });
    }
    frame finalizeHeaders(this: *Response) {
        if (this.headers_finalized) {
            return;
        }
        this.headers_finalized = true;
        local i: int = this.header_hooks.len() - 1;
        loop (i >= 0) {
            local hook: HeaderCallback = this.header_hooks.get(i);
            hook.run(hook.request, this);
            i = i - 1;
        }
    }
    # Callbacks borrow the request and response after the final write attempt.
    frame onComplete(this: *Response, handler: Lambda<void>(*Request, *Response)) {
        if (this.completed) {
            throw "Response completion has already started";
        }
        this.completions.push(CompletionCallback { run: handler });
    }
    frame runCompletions(this: *Response, req: *Request) ret bool {
        if (this.completed) {
            return false;
        }
        this.completed = true;
        loop (local i: int = 0; i < this.completions.len(); i = i + 1) {
            local callback: CompletionCallback = this.completions.get(i);
            try {
                callback.run(req, this);
            } catch {
                printf("HTTP completion observer failed\n");
            }
        }
        return true;
    }
    # Header strings are copied and owned by the response.
    frame destroy(this: *Response) {
        this.headers.destroy();
        this.completions.destroy();
        this.header_hooks.destroy();
    }
}

export [SendTransform];
