# Laravel's exception handling: abort() and the application exception
# handler (Illuminate\Foundation\Exceptions\Handler) that reports
# exceptions to the log and renders error responses.

import [Request], [Response], [HttpException], reasonPhrase from "bpl-express";
import [Application] from "./src/application.bpl";
import configFlag from "./src/config_store.bpl";
import [Views] from "./view.bpl";
import [Log], [LogManager] from "./log.bpl";
import [JsonValue] from "bpl-json";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strlen from "std/c.bpl";

export abort;
export abortIf;
export abortUnless;
export [Exceptions];
export [ErrorPage];
export report;
export rescue;

# The handler that register() installed. The server forks its workers, so
# each process has its own.
global EXCEPTIONS: *Exceptions = nullptr;

# abort($status, $message): ends the request with an HTTP error, rendered
# by the exception handler. HTTP exceptions are not reported.
# report($e): reports through the registered handler without rendering
# anything; without a handler it logs as the handler would.
frame report(message: string) {
    if (EXCEPTIONS != nullptr) {
        EXCEPTIONS.reportWith(message, 0);
        return;
    }
    local fallback: Exceptions = Exceptions.new();
    local owner: *Exceptions = &fallback;
    defer owner.destroy();
    fallback.reportWith(message, 0);
}

# rescue($callback, $rescue, $report): runs `callback`; a thrown string is
# reported (when `reportIt`) and `rescueWith` runs instead. Returns whether
# the callback finished.
frame rescue(callback: Lambda<void>(), rescueWith: Lambda<void>(), reportIt: bool) ret bool {
    try {
        callback();
        return true;
    } catch (message: string) {
        if (reportIt) {
            report(message);
        }
    } catch {
        if (reportIt) {
            report(nullptr);
        }
    }
    rescueWith();
    return false;
}

# Str::is($pattern, $value) for message patterns: `*` matches any text.
frame exceptionsMatches(pattern: string, value: string) ret bool {
    if (pattern[0] == 0) {
        return value[0] == 0;
    }
    if (pattern[0] == '*') {
        loop (local i: int = 0; ; i = i + 1) {
            if (exceptionsMatches(&pattern[1], &value[i])) {
                return true;
            }
            if (value[i] == 0) {
                return false;
            }
        }
    }
    if ((value[0] == 0) || (pattern[0] != value[0])) {
        return false;
    }
    return exceptionsMatches(&pattern[1], &value[1]);
}

extern time(out: *long) ret long;

frame exceptionsNow() ret long {
    return time(nullptr);
}

struct ExceptionLevel {
    pattern: String,
    level: String,
}

struct ExceptionContext {
    run: Func<void>(*JsonValue),
}

struct ExceptionFilter {
    run: Func<bool>(string),
}

frame abort(status: int, message: string) {
    HttpException.raise(status, message);
}

frame abortIf(condition: bool, status: int, message: string) {
    if (condition) {
        HttpException.raise(status, message);
    }
}

frame abortUnless(condition: bool, status: int, message: string) {
    if (!condition) {
        HttpException.raise(status, message);
    }
}

# The data an errors.<status> view receives: $status and $message.
struct ErrorPage {
    status: int,
    message: string,
}

# A reportable callback: returns false to stop the default logging, as
# returning false from Laravel's reportable() closure does.
struct ExceptionReporter {
    run: Func<bool>(string),
}

# A renderable callback: returns true when it sent the response.
struct ExceptionRenderer {
    run: Func<bool>(*Request, *Response, int, string),
}

frame exceptionsHandle(req: *Request, res: *Response, status: int, message: string) {
    local handler: *Exceptions = EXCEPTIONS;
    if (handler == nullptr) {
        return;
    }
    handler.handle(req, res, status, message);
}

# The router's 404: Symfony's NotFoundHttpException, rendered like any
# other HTTP exception.
frame exceptionsNotFound(req: *Request, _res: *Response) {
    local message: StringBuilder = StringBuilder.new(64);
    local owner: *StringBuilder = &message;
    defer owner.destroy();
    message.append("The route ");
    local path: string = req.path;
    if ((path[0] == '/') && (path[1] != 0)) {
        path = path + 1;
    }
    message.append(path);
    message.append(" could not be found.");
    HttpException.raise(404, message.toString());
}

frame exceptionsEscape(out: *StringBuilder, text: string) {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if (ch == '&') {
            out.append("&amp;");
        } else if (ch == '<') {
            out.append("&lt;");
        } else if (ch == '>') {
            out.append("&gt;");
        } else if (ch == '"') {
            out.append("&quot;");
        } else if (ch == '\'') {
            out.append("&#039;");
        } else {
            out.appendChar(ch);
        }
    }
}

# json_encode with JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES of a string.
frame exceptionsJsonString(out: *StringBuilder, text: string) {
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
        } else if (byte < 32) {
            out.append("\\u00");
            out.appendChar(digits[byte >> 4]);
            out.appendChar(digits[byte & 15]);
        } else if (byte >= 128) {
            # json_encode escapes non-ASCII as \uXXXX.
            local extra: int = 0;
            local point: int = 0;
            if ((byte & 224) == 192) {
                extra = 1;
                point = byte & 31;
            } else if ((byte & 240) == 224) {
                extra = 2;
                point = byte & 15;
            } else {
                extra = 3;
                point = byte & 7;
            }
            loop (local k: int = 1; (k <= extra) && (text[i + k] != 0); k = k + 1) {
                point = (point << 6) | (cast<int>(cast<u8>(text[i + k])) & 63);
            }
            i = i + extra;
            if (point >= 65536) {
                local offset: int = point - 65536;
                exceptionsUnit(out, 55296 + (offset >> 10));
                exceptionsUnit(out, 56320 + (offset & 1023));
            } else {
                exceptionsUnit(out, point);
            }
        } else {
            out.appendChar(ch);
        }
    }
    out.appendChar('"');
}

frame exceptionsUnit(out: *StringBuilder, unit: int) {
    local digits: string = "0123456789abcdef";
    out.append("\\u");
    out.appendChar(digits[(unit >> 12) & 15]);
    out.appendChar(digits[(unit >> 8) & 15]);
    out.appendChar(digits[(unit >> 4) & 15]);
    out.appendChar(digits[unit & 15]);
}

# Symfony's exception class for an HTTP status, as Laravel's debug JSON
# names it.
frame exceptionsClass(status: int) ret string {
    if (status == 0) {
        return "Exception";
    }
    if (status == 400) {
        return "Symfony\\Component\\HttpKernel\\Exception\\BadRequestHttpException";
    }
    if (status == 401) {
        return "Symfony\\Component\\HttpKernel\\Exception\\UnauthorizedHttpException";
    }
    if (status == 403) {
        return "Symfony\\Component\\HttpKernel\\Exception\\AccessDeniedHttpException";
    }
    if (status == 404) {
        return "Symfony\\Component\\HttpKernel\\Exception\\NotFoundHttpException";
    }
    if (status == 405) {
        return "Symfony\\Component\\HttpKernel\\Exception\\MethodNotAllowedHttpException";
    }
    if (status == 409) {
        return "Symfony\\Component\\HttpKernel\\Exception\\ConflictHttpException";
    }
    if (status == 410) {
        return "Symfony\\Component\\HttpKernel\\Exception\\GoneHttpException";
    }
    if (status == 422) {
        return "Symfony\\Component\\HttpKernel\\Exception\\UnprocessableEntityHttpException";
    }
    if (status == 429) {
        return "Symfony\\Component\\HttpKernel\\Exception\\TooManyRequestsHttpException";
    }
    if (status == 503) {
        return "Symfony\\Component\\HttpKernel\\Exception\\ServiceUnavailableHttpException";
    }
    return "Symfony\\Component\\HttpKernel\\Exception\\HttpException";
}

# The framework's errors::<status> views: their title and message.
frame exceptionsTitle(status: int, message: string) ret string {
    if (status == 401) {
        return "Unauthorized";
    }
    if (status == 402) {
        return "Payment Required";
    }
    if (status == 403) {
        if ((message != nullptr) && (message[0] != 0)) {
            return message;
        }
        return "Forbidden";
    }
    if (status == 404) {
        return "Not Found";
    }
    if (status == 419) {
        return "Page Expired";
    }
    if (status == 429) {
        return "Too Many Requests";
    }
    if (status == 500) {
        return "Server Error";
    }
    if (status == 503) {
        return "Service Unavailable";
    }
    return reasonPhrase(status);
}

# Request::expectsJson: an AJAX request that is not PJAX and accepts any
# content type, or a request whose first Accept type is JSON (wantsJson).
frame exceptionsExpectsJson(req: *Request) ret bool {
    local accept: Option<string> = req.header("Accept");
    local first: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &first;
    defer owner.destroy();
    if (accept.isSome()) {
        local text: string = accept.unwrap();
        loop (local i: int = 0; (text[i] != 0) && (text[i] != ','); i = i + 1) {
            local ch: char = text[i];
            if (ch == ';') {
                break;
            }
            if (ch != ' ') {
                if ((ch >= 'A') && (ch <= 'Z')) {
                    ch = ch + cast<char>(32);
                }
                first.appendChar(ch);
            }
        }
    }
    local wanted: string = first.toString();
    loop (local i: int = 0; wanted[i] != 0; i = i + 1) {
        if (((wanted[i] == '/') || (wanted[i] == '+')) && (wanted[i + 1] == 'j') && (wanted[i + 2] == 's') && (wanted[i + 3] == 'o') && (wanted[i + 4] == 'n')) {
            return true;
        }
    }
    local requested: Option<string> = req.header("X-Requested-With");
    local ajax: bool = requested.isSome() && (strcmp(requested.unwrap(), "XMLHttpRequest") == 0);
    local pjax: bool = req.header("X-PJAX").isSome();
    local any: bool = (wanted[0] == 0) || (strcmp(wanted, "*/*") == 0) || (strcmp(wanted, "*") == 0);
    return ajax && !pjax && any;
}

# Laravel's application exception handler. register() installs it on the
# application: thrown exceptions are reported (logged at error level) and
# rendered; abort()'s HTTP exceptions are rendered without being reported.
struct Exceptions {
    views: *Views,
    logs: *LogManager,
    reporters: Array<ExceptionReporter>,
    renderers: Array<ExceptionRenderer>,
    ignored: Array<String>,
    ignoreWhen: Array<ExceptionFilter>,
    levels: Array<ExceptionLevel>,
    contexts: Array<ExceptionContext>,
    reportHttp: bool,
    # throttle(): at most `throttleLimit` reports per minute (0 = no limit).
    throttleLimit: int,
    windowStart: long,
    windowCount: int,
    clock: Func<long>(),

    frame new() ret Exceptions {
        return Exceptions { views: nullptr, logs: nullptr, reporters: Array<ExceptionReporter>.new(0), renderers: Array<ExceptionRenderer>.new(0), ignored: Array<String>.new(0), ignoreWhen: Array<ExceptionFilter>.new(0), levels: Array<ExceptionLevel>.new(0), contexts: Array<ExceptionContext>.new(0), reportHttp: false, throttleLimit: 0, windowStart: 0, windowCount: 0, clock: exceptionsNow };
    }

    # dontReport(...): messages matching `pattern` (`*` is a wildcard) are
    # not reported. BPL throws strings, so patterns stand in for classes.
    frame dontReport(this: *Exceptions, pattern: string) ret *Exceptions {
        this.ignored.push(String.new(pattern));
        return this;
    }

    # dontReportWhen($callback): a callback returning true skips the report.
    frame dontReportWhen(this: *Exceptions, callback: Func<bool>(string)) ret *Exceptions {
        this.ignoreWhen.push(ExceptionFilter { run: callback });
        return this;
    }

    # level($type, $level): the log level for messages matching `pattern`;
    # the first match wins and the default is error.
    frame level(this: *Exceptions, pattern: string, level: string) ret *Exceptions {
        this.levels.push(ExceptionLevel { pattern: String.new(pattern), level: String.new(level) });
        return this;
    }

    # stopIgnoring(HttpException::class): HTTP exceptions are reported too.
    frame stopIgnoring(this: *Exceptions) ret *Exceptions {
        this.reportHttp = true;
        return this;
    }

    # context($callback): adds entries to every report's log context,
    # before the "exception" entry.
    frame context(this: *Exceptions, callback: Func<void>(*JsonValue)) ret *Exceptions {
        this.contexts.push(ExceptionContext { run: callback });
        return this;
    }

    # throttle(fn () => Limit::perMinute($n)): at most `perMinute` reports
    # in each minute; the rest are dropped.
    frame throttle(this: *Exceptions, perMinute: int) ret *Exceptions {
        this.throttleLimit = perMinute;
        return this;
    }

    # Handler::shouldntReport for a message (status 0) or HTTP exception.
    frame shouldntReport(this: *Exceptions, text: string, status: int) ret bool {
        if ((status != 0) && !this.reportHttp) {
            return true;
        }
        loop (local i: int = 0; i < this.ignored.len(); i = i + 1) {
            if (exceptionsMatches(this.ignored.getRef(i).data, text)) {
                return true;
            }
        }
        loop (local i: int = 0; i < this.ignoreWhen.len(); i = i + 1) {
            local callback: Func<bool>(string) = this.ignoreWhen.get(i).run;
            if (callback(text)) {
                return true;
            }
        }
        if (this.throttleLimit > 0) {
            local clock: Func<long>() = this.clock;
            local now: long = clock();
            if ((now - this.windowStart) >= 60) {
                this.windowStart = now;
                this.windowCount = 0;
            }
            if (this.windowCount >= this.throttleLimit) {
                return true;
            }
            this.windowCount = this.windowCount + 1;
        }
        return false;
    }

    # Renders resources/views/errors/<status>.blade.php, or errors/4xx /
    # errors/5xx, when it exists.
    frame useViews(this: *Exceptions, views: *Views) ret *Exceptions {
        this.views = views;
        return this;
    }

    # Reports through `logs` instead of the Log facade.
    frame useLogger(this: *Exceptions, logs: *LogManager) ret *Exceptions {
        this.logs = logs;
        return this;
    }

    # withExceptions()->report(...): runs before the default logging;
    # returning false stops it.
    frame reportable(this: *Exceptions, callback: Func<bool>(string)) ret *Exceptions {
        this.reporters.push(ExceptionReporter { run: callback });
        return this;
    }

    # withExceptions()->render(...): the first callback that returns true
    # has sent the response.
    frame renderable(this: *Exceptions, callback: Func<bool>(*Request, *Response, int, string)) ret *Exceptions {
        this.renderers.push(ExceptionRenderer { run: callback });
        return this;
    }

    # Installs the handler on `app`, including the 404 for unmatched
    # routes. The handler must stay in place while the application runs.
    frame register(this: *Exceptions, app: *Application) {
        EXCEPTIONS = this;
        app.http.onException(exceptionsHandle);
        # A fallback route (useNotFound) keeps precedence, as
        # Route::fallback does.
        if (!app.http.router.hasNotFoundHandler()) {
            app.http.router.useNotFound(exceptionsNotFound);
        }
    }

    frame handle(this: *Exceptions, req: *Request, res: *Response, status: int, message: string) {
        try {
            this.reportWith(message, status);
        } catch {
            # A failed report must not stop the response.
        }
        this.render(req, res, status, message);
    }

    # Handler::report: the message at error level with the exception as
    # context, after the reportable callbacks.
    frame report(this: *Exceptions, message: string) {
        this.reportWith(message, 0);
    }

    # report() for a thrown string (status 0) or an HTTP exception.
    frame reportWith(this: *Exceptions, message: string, status: int) {
        local text: string = message;
        if (text == nullptr) {
            text = "A value other than a string was thrown";
        }
        if (this.shouldntReport(text, status)) {
            return;
        }
        loop (local i: int = 0; i < this.reporters.len(); i = i + 1) {
            local callback: Func<bool>(string) = this.reporters.get(i).run;
            if (!callback(text)) {
                return;
            }
        }
        local exception: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &exception;
        defer owner.destroy();
        exception.append("[object] (");
        if (status == 0) {
            exception.append("Exception");
        } else {
            exception.append(exceptionsClass(status));
        }
        exception.append("(code: 0): ");
        exception.append(text);
        exception.appendChar(')');
        local context: *JsonValue = JsonValue.newObject();
        local level: string = "error";
        loop (local i: int = 0; i < this.levels.len(); i = i + 1) {
            if (exceptionsMatches(this.levels.getRef(i).pattern.data, text)) {
                level = this.levels.getRef(i).level.data;
                break;
            }
        }
        try {
            loop (local i: int = 0; i < this.contexts.len(); i = i + 1) {
                local callback: Func<void>(*JsonValue) = this.contexts.get(i).run;
                callback(context);
            }
            context.setString("exception", exception.toString());
            if (this.logs != nullptr) {
                this.logs.log(level, text, context);
            } else {
                Log.log(level, text, context);
            }
        } catch (failure: string) {
            context.destroy();
            throw failure;
        }
        context.destroy();
    }

    # Handler::render: renderable callbacks, then JSON for requests that
    # expect it, then the errors.<status> view, then the built-in page.
    frame render(this: *Exceptions, req: *Request, res: *Response, status: int, message: string) {
        loop (local i: int = 0; i < this.renderers.len(); i = i + 1) {
            local callback: Func<bool>(*Request, *Response, int, string) = this.renderers.get(i).run;
            if (callback(req, res, status, message)) {
                return;
            }
        }
        local code: int = status;
        if (code == 0) {
            code = 500;
        }
        local text: string = "";
        if (message != nullptr) {
            text = message;
        }
        local debug: bool = configFlag("app.debug", "APP_DEBUG", false);
        if (exceptionsExpectsJson(req)) {
            local body: StringBuilder = StringBuilder.new(96);
            local bodyOwner: *StringBuilder = &body;
            defer bodyOwner.destroy();
            body.append("{\n    \"message\": ");
            if ((status > 0) || debug) {
                exceptionsJsonString(&body, text);
            } else {
                body.append("\"Server Error\"");
            }
            if (debug) {
                body.append(",\n    \"exception\": ");
                exceptionsJsonString(&body, exceptionsClass(status));
            }
            body.append("\n}");
            res.status(code).json(body.toString());
            return;
        }
        if (((status > 0) || !debug) && (this.views != nullptr)) {
            local view: StringBuilder = StringBuilder.new(16);
            local viewOwner: *StringBuilder = &view;
            defer viewOwner.destroy();
            view.append("errors.");
            view.appendInt(code);
            if (!this.views.exists(view.toString())) {
                # Laravel falls back to errors.4xx or errors.5xx.
                view.truncate(7);
                view.appendInt(code / 100);
                view.append("xx");
            }
            if (this.views.exists(view.toString())) {
                local page: ErrorPage = ErrorPage { status: code, message: text };
                local html: String = this.views.renderFor<ErrorPage>(req, view.toString(), &page);
                local htmlOwner: *String = &html;
                defer htmlOwner.destroy();
                res.status(code).html(html.toString());
                return;
            }
        }
        local title: string = exceptionsTitle(code, text);
        if ((status == 0) && debug) {
            title = text;
        }
        local page: StringBuilder = StringBuilder.new(256);
        local pageOwner: *StringBuilder = &page;
        defer pageOwner.destroy();
        page.append("<!DOCTYPE html>\n<html lang=\"en\">\n    <head>\n        <meta charset=\"utf-8\">\n        <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\n        <title>");
        exceptionsEscape(&page, title);
        page.append("</title>\n    </head>\n    <body>\n        <div>");
        page.appendInt(code);
        page.append(" | ");
        exceptionsEscape(&page, title);
        page.append("</div>\n    </body>\n</html>\n");
        res.status(code).html(page.toString());
    }

    frame destroy(this: *Exceptions) {
        if (EXCEPTIONS == this) {
            EXCEPTIONS = nullptr;
        }
        this.reporters.destroy();
        this.renderers.destroy();
        loop (local i: int = 0; i < this.ignored.len(); i = i + 1) {
            this.ignored.getRef(i).destroy();
        }
        this.ignored.destroy();
        this.ignoreWhen.destroy();
        loop (local i: int = 0; i < this.levels.len(); i = i + 1) {
            this.levels.getRef(i).pattern.destroy();
            this.levels.getRef(i).level.destroy();
        }
        this.levels.destroy();
        this.contexts.destroy();
    }
}
