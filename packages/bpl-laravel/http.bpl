# Laravel's HTTP client (the Http facade over Guzzle) built on
# bpl-http-client: pending requests with headers, auth, JSON or form bodies,
# timeouts and retries; responses with status helpers and JSON access; and
# Http::fake() stubs, sequences and assertions.

import [RequestBuilder], [HttpResponse], [HttpMethod] from "bpl-http-client";
import [Json], [JsonValue] from "bpl-json";
import [Array] from "std/array.bpl";
import [Base64] from "std/base64.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import [Entropy] from "std/entropy.bpl";
import [Sha1] from "std/sha1.bpl";
import free, malloc, memcpy, strcmp, strlen, strncmp from "std/c.bpl";

extern usleep(microseconds: uint) ret int;
extern memcmp(left: *void, right: *void, length: ulong) ret int;
extern strncasecmp(left: string, right: string, length: ulong) ret int;
extern strcasecmp(left: string, right: string) ret int;
extern pthread_create(thread: *ulong, attr: *void, start: Func<*void>(*void), arg: *void) ret int;
extern pthread_join(thread: ulong, result: **void) ret int;

export [HttpData];
export [RecordedRequest];
export [ClientResponse];
export [SetCookie];
export [CookieJar];
export [HttpStub];
export [PendingRequest];
export [Pool];
export [Http];
export [NotPwnedVerifier];

global DATA_TEXT: int = 0;
global DATA_INT: int = 1;
global DATA_BOOL: int = 2;
global DATA_JSON: int = 3;

global BODY_JSON: int = 0;
global BODY_FORM: int = 1;
global BODY_RAW: int = 2;
global BODY_MULTIPART: int = 3;

global HTTP_HEX: string = "0123456789ABCDEF";

frame httpFail(prefix: string, middle: string, suffix: string) {
    local message: StringBuilder = StringBuilder.new(96);
    message.append(prefix);
    message.append(middle);
    message.append(suffix);
    local text: String = String.new(message.toString());
    message.destroy();
    throw text.data;
}

frame appendJsonString(out: *StringBuilder, text: string) {
    out.appendChar('"');
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: int = cast<int>(cast<u8>(text[i]));
        if (ch == '"') {
            out.append("\\\"");
        } else if (ch == '\\') {
            out.append("\\\\");
        } else if (ch == '/') {
            # json_encode escapes slashes by default.
            out.append("\\/");
        } else if (ch == '\n') {
            out.append("\\n");
        } else if (ch == '\r') {
            out.append("\\r");
        } else if (ch == '\t') {
            out.append("\\t");
        } else if (ch < 32) {
            out.append("\\u00");
            out.appendChar(HTTP_HEX[(ch >> 4) & 15]);
            out.appendChar(HTTP_HEX[ch & 15]);
        } else {
            out.appendChar(cast<char>(ch));
        }
    }
    out.appendChar('"');
}

# Percent-encodes `text` as http_build_query does; `plusSpaces` selects
# RFC 1738 (form bodies) over RFC 3986 (query strings).
frame appendEncoded(out: *StringBuilder, text: string, plusSpaces: bool) {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: int = cast<int>(cast<u8>(text[i]));
        local plain: bool = ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '-') || (ch == '_') || (ch == '.');
        if (!plusSpaces && (ch == '~')) {
            plain = true;
        }
        if (plain) {
            out.appendChar(cast<char>(ch));
        } else if (plusSpaces && (ch == ' ')) {
            out.appendChar('+');
        } else {
            out.appendChar('%');
            out.appendChar(HTTP_HEX[(ch >> 4) & 15]);
            out.appendChar(HTTP_HEX[ch & 15]);
        }
    }
}

# Laravel's Str::is with `*` wildcards.
frame wildcardMatch(pattern: string, text: string) ret bool {
    if (pattern[0] == 0) {
        return text[0] == 0;
    }
    if (pattern[0] == '*') {
        loop (local i: int = 0; ; i = i + 1) {
            if (wildcardMatch(&pattern[1], &text[i])) {
                return true;
            }
            if (text[i] == 0) {
                return false;
            }
        }
    }
    if ((text[0] == 0) || (pattern[0] != text[0])) {
        return false;
    }
    return wildcardMatch(&pattern[1], &text[1]);
}

struct HttpField {
    key: String,
    value: String,
    kind: int,
}

# Request data, as the array passed to post() or get(): ordered keys whose
# values encode as JSON strings, numbers, booleans or raw JSON, or as form
# and query fields.
struct HttpData {
    fields: Array<HttpField>,

    frame new() ret HttpData {
        return HttpData { fields: Array<HttpField>.new(4) };
    }

    frame destroy(this: *HttpData) {
        loop (local i: int = 0; i < this.fields.len(); i = i + 1) {
            this.fields.getRef(i).key.destroy();
            this.fields.getRef(i).value.destroy();
        }
        this.fields.destroy();
    }

    frame clone(this: *HttpData) ret HttpData {
        local copy: HttpData = HttpData.new();
        loop (local i: int = 0; i < this.fields.len(); i = i + 1) {
            local field: *HttpField = this.fields.getRef(i);
            copy.put(field.key.data, field.value.data, field.kind);
        }
        return copy;
    }

    frame put(this: *HttpData, key: string, value: string, kind: int) ret *HttpData {
        if ((key == nullptr) || (value == nullptr)) {
            throw "HTTP data keys and values are required";
        }
        loop (local i: int = 0; i < this.fields.len(); i = i + 1) {
            local field: *HttpField = this.fields.getRef(i);
            if (strcmp(field.key.data, key) == 0) {
                field.value.destroy();
                field.value = String.new(value);
                field.kind = kind;
                return this;
            }
        }
        this.fields.push(HttpField { key: String.new(key), value: String.new(value), kind: kind });
        return this;
    }

    frame set(this: *HttpData, key: string, value: string) ret *HttpData {
        return this.put(key, value, DATA_TEXT);
    }

    frame setInt(this: *HttpData, key: string, value: long) ret *HttpData {
        local text: StringBuilder = StringBuilder.new(24);
        text.appendLong(value);
        this.put(key, text.toString(), DATA_INT);
        text.destroy();
        return this;
    }

    frame setBool(this: *HttpData, key: string, value: bool) ret *HttpData {
        if (value) {
            return this.put(key, "true", DATA_BOOL);
        }
        return this.put(key, "false", DATA_BOOL);
    }

    # A value already encoded as JSON, such as an array or object.
    frame setJson(this: *HttpData, key: string, json: string) ret *HttpData {
        return this.put(key, json, DATA_JSON);
    }

    frame get(this: *HttpData, key: string) ret string {
        loop (local i: int = 0; i < this.fields.len(); i = i + 1) {
            if (strcmp(this.fields.getRef(i).key.data, key) == 0) {
                return this.fields.getRef(i).value.data;
            }
        }
        return nullptr;
    }

    frame isEmpty(this: *HttpData) ret bool {
        return this.fields.len() == 0;
    }

    # The JSON object json_encode would write ("[]" when empty, as PHP
    # encodes an empty array).
    frame appendJson(this: *HttpData, out: *StringBuilder) {
        if (this.fields.len() == 0) {
            out.append("[]");
            return;
        }
        out.appendChar('{');
        loop (local i: int = 0; i < this.fields.len(); i = i + 1) {
            local field: *HttpField = this.fields.getRef(i);
            if (i > 0) {
                out.appendChar(',');
            }
            appendJsonString(out, field.key.data);
            out.appendChar(':');
            if (field.kind == DATA_TEXT) {
                appendJsonString(out, field.value.data);
            } else {
                out.append(field.value.data);
            }
        }
        out.appendChar('}');
    }

    # key=value pairs joined with '&'; booleans encode as 1 and 0, as
    # http_build_query does.
    frame appendQuery(this: *HttpData, out: *StringBuilder, plusSpaces: bool) {
        loop (local i: int = 0; i < this.fields.len(); i = i + 1) {
            local field: *HttpField = this.fields.getRef(i);
            if (i > 0) {
                out.appendChar('&');
            }
            appendEncoded(out, field.key.data, plusSpaces);
            out.appendChar('=');
            if (field.kind == DATA_BOOL) {
                if (strcmp(field.value.data, "true") == 0) {
                    out.appendChar('1');
                } else {
                    out.appendChar('0');
                }
            } else {
                appendEncoded(out, field.value.data, plusSpaces);
            }
        }
    }
}

# One multipart part: a data field or an attached file. `data` holds
# `length` bytes (NUL bytes allowed) plus a terminating NUL.
struct HttpPart {
    name: String,
    data: string,
    length: long,
    filename: String,
    contentType: String,

    frame make(name: string, data: *u8, length: long, filename: string, contentType: string) ret HttpPart {
        if ((name == nullptr) || (name[0] == 0) || ((data == nullptr) && (length > 0)) || (length < 0)) {
            throw "Invalid multipart part";
        }
        local copy: string = cast<string>(malloc(length + cast<long>(1)));
        if (copy == nullptr) {
            throw "Out of memory";
        }
        if (length > 0) {
            memcpy(cast<*void>(copy), cast<*void>(data), cast<ulong>(length));
        }
        copy[length] = 0;
        return HttpPart { name: String.new(name), data: copy, length: length, filename: String.new(filename), contentType: String.new(contentType) };
    }

    frame copy(this: *HttpPart) ret HttpPart {
        return HttpPart.make(this.name.data, cast<*u8>(this.data), this.length, this.filename.data, this.contentType.data);
    }

    frame destroy(this: *HttpPart) {
        this.name.destroy();
        free(cast<*void>(this.data));
        this.filename.destroy();
        this.contentType.destroy();
    }

    # Guzzle's MultipartStream element: Content-Disposition, Content-Length
    # (when not empty) and, for a file, Content-Type, then the contents.
    frame appendTo(this: *HttpPart, out: *StringBuilder, boundary: string) {
        out.append("--");
        out.append(boundary);
        out.append("\r\nContent-Disposition: form-data; name=\"");
        out.append(this.name.data);
        out.appendChar('"');
        if (this.filename.data != nullptr) {
            out.append("; filename=\"");
            out.append(baseName(this.filename.data));
            out.appendChar('"');
        }
        out.append("\r\n");
        if (this.length > 0) {
            out.append("Content-Length: ");
            out.appendLong(this.length);
            out.append("\r\n");
        }
        if (this.contentType.data != nullptr) {
            out.append("Content-Type: ");
            out.append(this.contentType.data);
            out.append("\r\n");
        } else if (this.filename.data != nullptr) {
            out.append("Content-Type: ");
            out.append(mimeTypeFor(this.filename.data));
            out.append("\r\n");
        }
        out.append("\r\n");
        loop (local i: long = 0; i < this.length; i = i + 1) {
            out.appendChar(this.data[i]);
        }
        out.append("\r\n");
    }
}

frame destroyParts(parts: *Array<HttpPart>) {
    loop (local i: int = 0; i < parts.len(); i = i + 1) {
        parts.getRef(i).destroy();
    }
    parts.destroy();
}

frame copyParts(parts: *Array<HttpPart>) ret Array<HttpPart> {
    local copy: Array<HttpPart> = Array<HttpPart>.new(parts.len() + 1);
    loop (local i: int = 0; i < parts.len(); i = i + 1) {
        copy.push(parts.getRef(i).copy());
    }
    return copy;
}

# basename(): the part after the last slash.
frame baseName(path: string) ret string {
    local start: int = 0;
    loop (local i: int = 0; path[i] != 0; i = i + 1) {
        if (path[i] == '/') {
            start = i + 1;
        }
    }
    return cast<string>(&path[start]);
}

# Guzzle's MimeType::fromFilename for common extensions, else
# application/octet-stream.
frame mimeTypeFor(filename: string) ret string {
    local dot: int = -1;
    loop (local i: int = 0; filename[i] != 0; i = i + 1) {
        if (filename[i] == '.') {
            dot = i;
        } else if (filename[i] == '/') {
            dot = -1;
        }
    }
    if (dot < 0) {
        return "application/octet-stream";
    }
    local extension: StringBuilder = StringBuilder.new(8);
    local owner: *StringBuilder = &extension;
    defer owner.destroy();
    loop (local k: int = dot + 1; filename[k] != 0; k = k + 1) {
        local c: char = filename[k];
        if ((c >= 'A') && (c <= 'Z')) {
            c = cast<char>(cast<int>(c) + 32);
        }
        extension.appendChar(c);
    }
    local wanted: string = extension.toString();
    if (strcmp(wanted, "jpg") == 0) {
        return "image/jpeg";
    }
    if (strcmp(wanted, "jpeg") == 0) {
        return "image/jpeg";
    }
    if (strcmp(wanted, "png") == 0) {
        return "image/png";
    }
    if (strcmp(wanted, "gif") == 0) {
        return "image/gif";
    }
    if (strcmp(wanted, "webp") == 0) {
        return "image/webp";
    }
    if (strcmp(wanted, "svg") == 0) {
        return "image/svg+xml";
    }
    if (strcmp(wanted, "bmp") == 0) {
        return "image/bmp";
    }
    if (strcmp(wanted, "ico") == 0) {
        return "image/vnd.microsoft.icon";
    }
    if (strcmp(wanted, "tif") == 0) {
        return "image/tiff";
    }
    if (strcmp(wanted, "tiff") == 0) {
        return "image/tiff";
    }
    if (strcmp(wanted, "pdf") == 0) {
        return "application/pdf";
    }
    if (strcmp(wanted, "txt") == 0) {
        return "text/plain";
    }
    if (strcmp(wanted, "csv") == 0) {
        return "text/csv";
    }
    if (strcmp(wanted, "htm") == 0) {
        return "text/html";
    }
    if (strcmp(wanted, "html") == 0) {
        return "text/html";
    }
    if (strcmp(wanted, "css") == 0) {
        return "text/css";
    }
    if (strcmp(wanted, "js") == 0) {
        return "text/javascript";
    }
    if (strcmp(wanted, "json") == 0) {
        return "application/json";
    }
    if (strcmp(wanted, "xml") == 0) {
        return "application/xml";
    }
    if (strcmp(wanted, "zip") == 0) {
        return "application/zip";
    }
    if (strcmp(wanted, "gz") == 0) {
        return "application/gzip";
    }
    if (strcmp(wanted, "tar") == 0) {
        return "application/x-tar";
    }
    if (strcmp(wanted, "mp3") == 0) {
        return "audio/mpeg";
    }
    if (strcmp(wanted, "wav") == 0) {
        return "audio/x-wav";
    }
    if (strcmp(wanted, "ogg") == 0) {
        return "audio/ogg";
    }
    if (strcmp(wanted, "mp4") == 0) {
        return "video/mp4";
    }
    if (strcmp(wanted, "mov") == 0) {
        return "video/quicktime";
    }
    if (strcmp(wanted, "webm") == 0) {
        return "video/webm";
    }
    if (strcmp(wanted, "doc") == 0) {
        return "application/msword";
    }
    if (strcmp(wanted, "docx") == 0) {
        return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    }
    if (strcmp(wanted, "xls") == 0) {
        return "application/vnd.ms-excel";
    }
    if (strcmp(wanted, "xlsx") == 0) {
        return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }
    return "application/octet-stream";
}

struct HeaderPair {
    name: String,
    value: String,
}

frame destroyPairs(list: *Array<HeaderPair>) {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        list.getRef(i).name.destroy();
        list.getRef(i).value.destroy();
    }
    list.destroy();
}

frame findPair(list: *Array<HeaderPair>, name: string) ret int {
    local length: ulong = strlen(name);
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        local candidate: string = list.getRef(i).name.data;
        if ((strlen(candidate) == length) && (strncasecmp(candidate, name, length) == 0)) {
            return i;
        }
    }
    return -1;
}

frame setPair(list: *Array<HeaderPair>, name: string, value: string) {
    local index: int = findPair(list, name);
    if (index >= 0) {
        list.getRef(index).value.destroy();
        list.getRef(index).value = String.new(value);
        return;
    }
    list.push(HeaderPair { name: String.new(name), value: String.new(value) });
}

frame removePair(list: *Array<HeaderPair>, name: string) {
    local index: int = findPair(list, name);
    if (index >= 0) {
        list.getRef(index).name.destroy();
        list.getRef(index).value.destroy();
        list.removeAt(index);
    }
}

# Bytes copied into a String that keeps its exact length.
frame bytesString(data: string, length: int) ret String {
    local bytes: string = cast<string>(malloc(cast<long>(length) + cast<long>(1)));
    if (bytes == nullptr) {
        throw "Out of memory";
    }
    if (length > 0) {
        memcpy(cast<*void>(bytes), cast<*void>(data), cast<ulong>(length));
    }
    bytes[length] = 0;
    return String { data: bytes, length: length };
}

# The index just past "scheme://authority" in `url`, or 0.
frame originEnd(url: string) ret int {
    local i: int = 0;
    loop ((url[i] != 0) && (url[i] != ':') && (url[i] != '/')) {
        i = i + 1;
    }
    if ((url[i] != ':') || (url[i + 1] != '/') || (url[i + 2] != '/')) {
        return 0;
    }
    i = i + 3;
    loop ((url[i] != 0) && (url[i] != '/') && (url[i] != '?') && (url[i] != '#')) {
        i = i + 1;
    }
    return i;
}

# UriComparator::isCrossOrigin: a different scheme, host or port.
frame crossOrigin(source: string, target: string) ret bool {
    local a: int = originEnd(source);
    local b: int = originEnd(target);
    return (a != b) || (strncasecmp(source, target, cast<ulong>(a)) != 0);
}

# Resolves a Location header against the request URL (RFC 3986 reference
# resolution, without dot-segment removal).
frame resolveLocation(base: string, location: string) ret String {
    local out: StringBuilder = StringBuilder.new(128);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    local origin: int = originEnd(base);
    if (originEnd(location) > 0) {
        out.append(location);
    } else if ((location[0] == '/') && (location[1] == '/')) {
        local colon: int = 0;
        loop ((base[colon] != 0) && (base[colon] != ':')) {
            colon = colon + 1;
        }
        loop (local i: int = 0; i <= colon; i = i + 1) {
            out.appendChar(base[i]);
        }
        out.append(location);
    } else if (location[0] == '/') {
        loop (local i: int = 0; i < origin; i = i + 1) {
            out.appendChar(base[i]);
        }
        out.append(location);
    } else {
        # The base without its query and fragment.
        local end: int = origin;
        loop ((base[end] != 0) && (base[end] != '?') && (base[end] != '#')) {
            end = end + 1;
        }
        if (location[0] == '?') {
            loop (local i: int = 0; i < end; i = i + 1) {
                out.appendChar(base[i]);
            }
        } else {
            # Up to the last slash of the path ("/" when it has none).
            local slash: int = -1;
            loop (local i: int = origin; i < end; i = i + 1) {
                if (base[i] == '/') {
                    slash = i;
                }
            }
            loop (local i: int = 0; i < origin; i = i + 1) {
                out.appendChar(base[i]);
            }
            if (slash < 0) {
                out.appendChar('/');
            } else {
                loop (local i: int = origin; i <= slash; i = i + 1) {
                    out.appendChar(base[i]);
                }
            }
            local rest: string = location;
            if ((rest[0] == '.') && (rest[1] == '/')) {
                rest = cast<string>(&rest[2]);
            }
            out.append(rest);
            return String.new(out.toString());
        }
        out.append(location);
    }
    return String.new(out.toString());
}

frame copyPairs(list: *Array<HeaderPair>) ret Array<HeaderPair> {
    local copy: Array<HeaderPair> = Array<HeaderPair>.new(list.len());
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        copy.push(HeaderPair { name: String.new(list.getRef(i).name.data), value: String.new(list.getRef(i).value.data) });
    }
    return copy;
}

# The host of `url`, lowercase, without user info or port.
frame urlHost(url: string) ret String {
    local end: int = originEnd(url);
    local out: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    if (end == 0) {
        return String.new("");
    }
    local start: int = 0;
    loop (url[start] != ':') {
        start = start + 1;
    }
    start = start + 3;
    loop (local i: int = start; i < end; i = i + 1) {
        if (url[i] == '@') {
            start = i + 1;
        }
    }
    local bracket: bool = url[start] == '[';
    loop (local i: int = start; i < end; i = i + 1) {
        local c: char = url[i];
        if (bracket && (c == ']')) {
            out.appendChar(c);
            break;
        }
        if (!bracket && (c == ':')) {
            break;
        }
        if ((c >= 'A') && (c <= 'Z')) {
            c = cast<char>(c + 32);
        }
        out.appendChar(c);
    }
    return String.new(out.toString());
}

# The path of `url` ("/" when it has none).
frame urlPath(url: string) ret String {
    local start: int = originEnd(url);
    local out: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    loop (local i: int = start; (url[i] != 0) && (url[i] != '?') && (url[i] != '#'); i = i + 1) {
        out.appendChar(url[i]);
    }
    if (out.len() == 0) {
        out.appendChar('/');
    }
    return String.new(out.toString());
}

frame isHttps(url: string) ret bool {
    return strncasecmp(url, "https://", 8) == 0;
}

# An IPv4 or bracketed IPv6 host, which only matches a domain exactly.
frame isIpHost(host: string) ret bool {
    if (host[0] == '[') {
        return true;
    }
    local dots: int = 0;
    loop (local i: int = 0; host[i] != 0; i = i + 1) {
        if (host[i] == '.') {
            dots = dots + 1;
        } else if ((host[i] < '0') || (host[i] > '9')) {
            return false;
        }
    }
    return dots == 3;
}

# `text` from `start` for `length` bytes, without surrounding whitespace.
frame trimmedSlice(text: string, start: int, length: int) ret String {
    local first: int = start;
    local last: int = start + length;
    loop ((first < last) && ((text[first] == ' ') || (text[first] == '\t'))) {
        first = first + 1;
    }
    loop ((last > first) && ((text[last - 1] == ' ') || (text[last - 1] == '\t') || (text[last - 1] == '\r') || (text[last - 1] == '\n'))) {
        last = last - 1;
    }
    return bytesString(cast<string>(&text[first]), last - first);
}

# A cookie in a client cookie jar: Guzzle's SetCookie.
struct SetCookie {
    name: String,
    value: String,
    domain: String,
    path: String,
    secure: bool,

    frame make(name: string, value: string, domain: string, path: string, secure: bool) ret SetCookie {
        return SetCookie { name: String.new(name), value: String.new(value), domain: String.new(domain), path: String.new(path), secure: secure };
    }

    frame copy(this: *SetCookie) ret SetCookie {
        return SetCookie.make(this.name.data, this.value.data, this.domain.data, this.path.data, this.secure);
    }

    frame destroy(this: *SetCookie) {
        this.name.destroy();
        this.value.destroy();
        this.domain.destroy();
        this.path.destroy();
    }

    frame getName(this: *SetCookie) ret string {
        return this.name.data;
    }

    frame getValue(this: *SetCookie) ret string {
        return this.value.data;
    }

    frame getDomain(this: *SetCookie) ret string {
        return this.domain.data;
    }

    frame getPath(this: *SetCookie) ret string {
        return this.path.data;
    }

    frame getSecure(this: *SetCookie) ret bool {
        return this.secure;
    }

    # SetCookie::matchesDomain: the domain itself, or (for a host name)
    # any subdomain of it. A leading dot is ignored.
    frame matchesDomain(this: *SetCookie, host: string) ret bool {
        local domain: string = this.domain.data;
        if (domain[0] == '.') {
            domain = cast<string>(&domain[1]);
        }
        if ((domain[0] == 0) || (strcasecmp(host, domain) == 0)) {
            return true;
        }
        if (isIpHost(host)) {
            return false;
        }
        local hostLength: int = cast<int>(strlen(host));
        local domainLength: int = cast<int>(strlen(domain));
        if (hostLength <= domainLength) {
            return false;
        }
        return (host[hostLength - domainLength - 1] == '.') && (strcasecmp(cast<string>(&host[hostLength - domainLength]), domain) == 0);
    }

    # SetCookie::matchesPath (RFC 6265 5.1.4).
    frame matchesPath(this: *SetCookie, path: string) ret bool {
        local cookiePath: string = this.path.data;
        if ((strcmp(cookiePath, "/") == 0) || (strcmp(cookiePath, path) == 0)) {
            return true;
        }
        local length: int = cast<int>(strlen(cookiePath));
        if (strncmp(path, cookiePath, cast<ulong>(length)) != 0) {
            return false;
        }
        return (cookiePath[length - 1] == '/') || (path[length] == '/');
    }
}

# Guzzle's CookieJar: cookies sent to matching requests and updated from
# their Set-Cookie headers.
struct CookieJar {
    cookies: Array<SetCookie>,

    # An empty jar allocates nothing until a cookie is stored.
    frame new() ret CookieJar {
        return CookieJar { cookies: Array<SetCookie> { data: nullptr, capacity: 0, length: 0 } };
    }

    frame copy(this: *CookieJar) ret CookieJar {
        local jar: CookieJar = CookieJar.new();
        loop (local i: int = 0; i < this.cookies.len(); i = i + 1) {
            jar.cookies.push(this.cookies.getRef(i).copy());
        }
        return jar;
    }

    frame destroy(this: *CookieJar) {
        this.clear();
        this.cookies.destroy();
    }

    frame clear(this: *CookieJar) {
        loop (local i: int = 0; i < this.cookies.len(); i = i + 1) {
            this.cookies.getRef(i).destroy();
        }
        this.cookies.clear();
    }

    frame count(this: *CookieJar) ret int {
        return this.cookies.len();
    }

    frame at(this: *CookieJar, index: int) ret *SetCookie {
        return this.cookies.getRef(index);
    }

    # The first cookie named `name`, or null.
    frame getCookieByName(this: *CookieJar, name: string) ret *SetCookie {
        loop (local i: int = 0; i < this.cookies.len(); i = i + 1) {
            if (strcmp(this.cookies.getRef(i).name.data, name) == 0) {
                return this.cookies.getRef(i);
            }
        }
        return nullptr;
    }

    frame indexOf(this: *CookieJar, name: string, domain: string, path: string) ret int {
        loop (local i: int = 0; i < this.cookies.len(); i = i + 1) {
            local cookie: *SetCookie = this.cookies.getRef(i);
            if ((strcmp(cookie.name.data, name) == 0) && (strcasecmp(cookie.domain.data, domain) == 0) && (strcmp(cookie.path.data, path) == 0)) {
                return i;
            }
        }
        return -1;
    }

    # Stores `cookie` (the jar takes it), replacing one with the same name,
    # domain and path.
    frame setCookie(this: *CookieJar, cookie: SetCookie) {
        local index: int = this.indexOf(cookie.name.data, cookie.domain.data, cookie.path.data);
        if (index >= 0) {
            this.cookies.getRef(index).destroy();
            this.cookies.removeAt(index);
        }
        this.cookies.push(cookie);
    }

    # The Cookie header for `url` ("" when no cookie matches).
    frame headerFor(this: *CookieJar, url: string) ret String {
        local host: String = urlHost(url);
        local path: String = urlPath(url);
        local out: StringBuilder = StringBuilder.new(64);
        loop (local i: int = 0; i < this.cookies.len(); i = i + 1) {
            local cookie: *SetCookie = this.cookies.getRef(i);
            if (cookie.matchesDomain(host.data) && cookie.matchesPath(path.data) && (!cookie.secure || isHttps(url))) {
                if (out.len() > 0) {
                    out.append("; ");
                }
                out.append(cookie.name.data);
                out.appendChar('=');
                out.append(cookie.value.data);
            }
        }
        local header: String = String.new(out.toString());
        out.destroy();
        host.destroy();
        path.destroy();
        return header;
    }

    # CookieJar::extractCookies: each Set-Cookie of a response to `url`.
    frame extract(this: *CookieJar, url: string, response: *HttpResponse) {
        local values: Array<string> = response.headers.getAll("set-cookie");
        loop (local i: int = 0; i < values.len(); i = i + 1) {
            this.store(url, values.get(i));
        }
        values.destroy();
    }

    # SetCookie::fromString plus the jar's checks: the Domain must match
    # the request host (it defaults to the host), the Path defaults to the
    # request path's directory, and Max-Age <= 0 removes the cookie.
    frame store(this: *CookieJar, url: string, header: string) {
        local host: String = urlHost(url);
        local hostOwner: *String = &host;
        defer hostOwner.destroy();
        local name: String = String.new("");
        local value: String = String.new("");
        local domain: String = String.new(host.data);
        local path: String = String.new(nullptr);
        local secure: bool = false;
        local expired: bool = false;
        local valid: bool = true;
        local start: int = 0;
        local index: int = 0;
        loop {
            local end: int = start;
            loop ((header[end] != 0) && (header[end] != ';')) {
                end = end + 1;
            }
            local equals: int = start;
            loop ((equals < end) && (header[equals] != '=')) {
                equals = equals + 1;
            }
            local key: String = trimmedSlice(header, start, equals - start);
            local text: String = String.new("");
            if (equals < end) {
                text.destroy();
                text = trimmedSlice(header, equals + 1, end - equals - 1);
            }
            if (index == 0) {
                valid = equals < end;
                name.destroy();
                value.destroy();
                name = key;
                value = text;
            } else {
                if (strcasecmp(key.data, "domain") == 0) {
                    if (text.length > 0) {
                        domain.destroy();
                        domain = String.new(text.data);
                    }
                } else if (strcasecmp(key.data, "path") == 0) {
                    path.destroy();
                    path = String.new(text.data);
                } else if (strcasecmp(key.data, "secure") == 0) {
                    secure = true;
                } else if (strcasecmp(key.data, "max-age") == 0) {
                    local negative: bool = text.data[0] == '-';
                    local zero: bool = true;
                    loop (local k: int = 0; text.data[k] != 0; k = k + 1) {
                        if ((text.data[k] >= '1') && (text.data[k] <= '9')) {
                            zero = false;
                        }
                    }
                    expired = negative || zero;
                }
                key.destroy();
                text.destroy();
            }
            index = index + 1;
            if (header[end] == 0) {
                break;
            }
            start = end + 1;
        }
        if ((path.data == nullptr) || (path.data[0] != '/')) {
            # SetCookie's default: the request path up to its last slash.
            path.destroy();
            local requestPath: String = urlPath(url);
            local slash: int = 0;
            loop (local k: int = 0; k < requestPath.length; k = k + 1) {
                if (requestPath.data[k] == '/') {
                    slash = k;
                }
            }
            if (slash == 0) {
                path = String.new("/");
            } else {
                path = bytesString(requestPath.data, slash);
            }
            requestPath.destroy();
        }
        local cookie: SetCookie = SetCookie { name: name, value: value, domain: domain, path: path, secure: secure };
        if (!valid || (name.length == 0) || !cookie.matchesDomain(host.data)) {
            cookie.destroy();
            return;
        }
        if (expired) {
            local existing: int = this.indexOf(name.data, domain.data, path.data);
            if (existing >= 0) {
                this.cookies.getRef(existing).destroy();
                this.cookies.removeAt(existing);
            }
            cookie.destroy();
            return;
        }
        this.setCookie(cookie);
    }
}

# A request as it was sent, for Http::assertSent callbacks.
struct RecordedRequest {
    verb: String,
    target: String,
    headers: Array<HeaderPair>,
    payload: String,
    fields: HttpData,
    format: int,
    # The multipart parts (data fields, then attached files).
    parts: Array<HttpPart>,

    frame destroy(this: *RecordedRequest) {
        this.verb.destroy();
        this.target.destroy();
        destroyPairs(&this.headers);
        this.payload.destroy();
        this.fields.destroy();
        destroyParts(&this.parts);
    }

    frame clone(this: *RecordedRequest) ret RecordedRequest {
        return RecordedRequest { verb: String.new(this.verb.data), target: String.new(this.target.data), headers: copyPairs(&this.headers), payload: bytesString(this.payload.data, this.payload.length), fields: this.fields.clone(), format: this.format, parts: copyParts(&this.parts) };
    }

    # The mutators below change the request in place, for beforeSending
    # callbacks and request middleware (PSR-7's with* methods).
    frame withHeader(this: *RecordedRequest, name: string, value: string) ret *RecordedRequest {
        setPair(&this.headers, name, value);
        return this;
    }

    frame withoutHeader(this: *RecordedRequest, name: string) ret *RecordedRequest {
        removePair(&this.headers, name);
        return this;
    }

    frame withBody(this: *RecordedRequest, body: string) ret *RecordedRequest {
        local text: string = body;
        if (text == nullptr) {
            text = "";
        }
        this.payload.destroy();
        this.payload = String.new(text);
        return this;
    }

    frame withMethod(this: *RecordedRequest, verb: string) ret *RecordedRequest {
        this.verb.destroy();
        this.verb = String.new(verb);
        return this;
    }

    frame withUrl(this: *RecordedRequest, url: string) ret *RecordedRequest {
        this.target.destroy();
        this.target = String.new(url);
        return this;
    }

    frame isMultipart(this: *RecordedRequest) ret bool {
        local contentType: string = this.header("Content-Type");
        return (contentType != nullptr) && (strncmp(contentType, "multipart/", 10) == 0);
    }

    # Request::hasFile($name, $value, $filename): a multipart part named
    # `name`, with `contents` and `filename` when they are not null.
    frame hasFile(this: *RecordedRequest, name: string, contents: string, filename: string) ret bool {
        if (!this.isMultipart()) {
            return false;
        }
        loop (local i: int = 0; i < this.parts.len(); i = i + 1) {
            local part: *HttpPart = this.parts.getRef(i);
            local matches: bool = strcmp(part.name.data, name) == 0;
            if (matches && (contents != nullptr)) {
                local length: long = cast<long>(strlen(contents));
                matches = (length == part.length) && (memcmp(cast<*void>(part.data), cast<*void>(contents), cast<ulong>(length)) == 0);
            }
            if (matches && (filename != nullptr)) {
                matches = (part.filename.data != nullptr) && (strcmp(part.filename.data, filename) == 0);
            }
            if (matches) {
                return true;
            }
        }
        return false;
    }

    # The body's length in bytes (a multipart body may contain NUL bytes).
    frame bodyLength(this: *RecordedRequest) ret int {
        return this.payload.length;
    }

    frame method(this: *RecordedRequest) ret string {
        return this.verb.data;
    }

    frame url(this: *RecordedRequest) ret string {
        return this.target.data;
    }

    frame body(this: *RecordedRequest) ret string {
        return this.payload.data;
    }

    # The header value, or null.
    frame header(this: *RecordedRequest, name: string) ret string {
        local index: int = findPair(&this.headers, name);
        if (index < 0) {
            return nullptr;
        }
        return this.headers.getRef(index).value.data;
    }

    # hasHeader(name) with a null value checks presence only.
    frame hasHeader(this: *RecordedRequest, name: string, value: string) ret bool {
        local actual: string = this.header(name);
        if (actual == nullptr) {
            return false;
        }
        return (value == nullptr) || (strcmp(actual, value) == 0);
    }

    frame isJson(this: *RecordedRequest) ret bool {
        local contentType: string = this.header("Content-Type");
        return (contentType != nullptr) && (strncmp(contentType, "application/json", 16) == 0);
    }

    frame isForm(this: *RecordedRequest) ret bool {
        local contentType: string = this.header("Content-Type");
        return (contentType != nullptr) && (strncmp(contentType, "application/x-www-form-urlencoded", 33) == 0);
    }

    # A field of the data passed to the request (query data for GET).
    frame data(this: *RecordedRequest, key: string) ret string {
        return this.fields.get(key);
    }
}

# A response: Laravel's Illuminate\Http\Client\Response.
struct ClientResponse {
    inner: *HttpResponse,
    decoded: *JsonValue,
    triedJson: bool,
    # The request's cookie jar after this response.
    jar: CookieJar,

    frame wrap(inner: *HttpResponse) ret ClientResponse {
        return ClientResponse { inner: inner, decoded: nullptr, triedJson: false, jar: CookieJar.new() };
    }

    frame destroy(this: *ClientResponse) {
        this.forgetJson();
        # Safe twice: a destroyed jar is empty with no storage.
        this.jar.destroy();
        if (this.inner != nullptr) {
            this.inner.destroy();
            this.inner = nullptr;
        }
    }

    frame forgetJson(this: *ClientResponse) {
        if (this.decoded != nullptr) {
            this.decoded.destroy();
            this.decoded = nullptr;
        }
        this.triedJson = false;
    }

    # Response::cookies(): the jar of the request that produced it.
    frame cookies(this: *ClientResponse) ret *CookieJar {
        return &this.jar;
    }

    # The mutators below change the response in place, for response
    # middleware (PSR-7's with* methods).
    frame withStatus(this: *ClientResponse, status: int) ret *ClientResponse {
        this.inner.status = status;
        return this;
    }

    frame withHeader(this: *ClientResponse, name: string, value: string) ret *ClientResponse {
        this.inner.headers.set(name, value);
        return this;
    }

    frame withoutHeader(this: *ClientResponse, name: string) ret *ClientResponse {
        this.inner.headers.remove(name);
        return this;
    }

    frame withBody(this: *ClientResponse, body: string) ret *ClientResponse {
        local text: string = body;
        if (text == nullptr) {
            text = "";
        }
        local copy: String = String.new(text);
        free(cast<*void>(this.inner.body));
        this.inner.body = copy.data;
        this.inner.body_length = cast<long>(copy.length);
        this.forgetJson();
        return this;
    }

    frame status(this: *ClientResponse) ret int {
        return this.inner.status;
    }

    frame body(this: *ClientResponse) ret string {
        return this.inner.body;
    }

    frame ok(this: *ClientResponse) ret bool {
        return this.inner.status == 200;
    }

    frame successful(this: *ClientResponse) ret bool {
        return (this.inner.status >= 200) && (this.inner.status < 300);
    }

    frame redirect(this: *ClientResponse) ret bool {
        return (this.inner.status >= 300) && (this.inner.status < 400);
    }

    frame failed(this: *ClientResponse) ret bool {
        return this.serverError() || this.clientError();
    }

    frame clientError(this: *ClientResponse) ret bool {
        return (this.inner.status >= 400) && (this.inner.status < 500);
    }

    frame serverError(this: *ClientResponse) ret bool {
        return this.inner.status >= 500;
    }

    # The first value of a response header, or null.
    frame header(this: *ClientResponse, name: string) ret string {
        local values: Array<string> = this.inner.headers.getAll(name);
        local value: string = nullptr;
        if (values.len() > 0) {
            value = values.get(0);
        }
        values.destroy();
        return value;
    }

    # The decoded JSON body, or the value at a dotted `key`; null when the
    # body is not JSON or the key is missing. The response owns it.
    frame json(this: *ClientResponse, key: string) ret *JsonValue {
        if (!this.triedJson) {
            this.triedJson = true;
            if ((this.inner.body != nullptr) && (this.inner.body[0] != 0)) {
                local parsed: *JsonValue = Json.parse(this.inner.body);
                if ((parsed != nullptr) && !parsed.isNull()) {
                    this.decoded = parsed;
                } else if (parsed != nullptr) {
                    parsed.destroy();
                }
            }
        }
        if ((this.decoded == nullptr) || (key == nullptr)) {
            return this.decoded;
        }
        return this.decoded.path(key);
    }

    # RequestException's message: the status line and a body summary cut
    # at 120 characters, as Guzzle's bodySummary does.
    frame appendFailure(this: *ClientResponse, out: *StringBuilder) {
        out.append("HTTP request returned status code ");
        out.appendInt(this.inner.status);
        local body: string = this.inner.body;
        if ((body == nullptr) || (body[0] == 0)) {
            return;
        }
        out.append(":\n");
        local length: int = cast<int>(strlen(body));
        if (length > 120) {
            loop (local i: int = 0; i < 120; i = i + 1) {
                out.appendChar(body[i]);
            }
            out.append(" (truncated...)");
        } else {
            out.append(body);
        }
        out.append("\n");
    }

    # Laravel's $response->throw(): throws a RequestException message when
    # the status is 4xx or 5xx.
    frame throwIfFailed(this: *ClientResponse) {
        if (!this.failed()) {
            return;
        }
        local message: StringBuilder = StringBuilder.new(160);
        this.appendFailure(&message);
        local text: String = String.new(message.toString());
        message.destroy();
        throw text.data;
    }
}

struct StubResponse {
    status: int,
    body: String,
    headers: Array<HeaderPair>,
}

frame destroyStub(response: *StubResponse) {
    response.body.destroy();
    destroyPairs(&response.headers);
}

# A fake for URLs matching `pattern`: one response repeated, or a sequence
# consumed in order (Http::sequence()).
struct HttpStub {
    pattern: String,
    responses: Array<StubResponse>,
    sequence: bool,
    position: int,
    fallback: StubResponse,
    hasFallback: bool,

    frame destroy(this: *HttpStub) {
        this.pattern.destroy();
        loop (local i: int = 0; i < this.responses.len(); i = i + 1) {
            destroyStub(this.responses.getRef(i));
        }
        this.responses.destroy();
        destroyStub(&this.fallback);
    }

    frame add(this: *HttpStub, status: int, body: string) {
        local text: string = body;
        if (text == nullptr) {
            text = "";
        }
        this.responses.push(StubResponse { status: status, body: String.new(text), headers: Array<HeaderPair>.new(0) });
    }

    # Http::response(body, status): the stub always answers with it.
    frame respond(this: *HttpStub, status: int, body: string) ret *HttpStub {
        loop (local i: int = 0; i < this.responses.len(); i = i + 1) {
            destroyStub(this.responses.getRef(i));
        }
        this.responses.clear();
        this.sequence = false;
        this.add(status, body);
        return this;
    }

    # Appends to a response sequence; each request takes the next one.
    frame push(this: *HttpStub, status: int, body: string) ret *HttpStub {
        if (!this.sequence) {
            loop (local i: int = 0; i < this.responses.len(); i = i + 1) {
                destroyStub(this.responses.getRef(i));
            }
            this.responses.clear();
            this.sequence = true;
            this.position = 0;
        }
        this.add(status, body);
        return this;
    }

    # A header on the most recently added response.
    frame header(this: *HttpStub, name: string, value: string) ret *HttpStub {
        if (this.responses.len() == 0) {
            throw "Add a response before its headers";
        }
        setPair(&this.responses.getRef(this.responses.len() - 1).headers, name, value);
        return this;
    }

    # The response once the sequence is exhausted, as whenEmpty().
    frame whenEmpty(this: *HttpStub, status: int, body: string) ret *HttpStub {
        destroyStub(&this.fallback);
        local text: string = body;
        if (text == nullptr) {
            text = "";
        }
        this.fallback = StubResponse { status: status, body: String.new(text), headers: Array<HeaderPair>.new(0) };
        this.hasFallback = true;
        return this;
    }

    frame isEmpty(this: *HttpStub) ret bool {
        return this.sequence && (this.position >= this.responses.len());
    }

    frame next(this: *HttpStub) ret *StubResponse {
        if (!this.sequence) {
            if (this.responses.len() == 0) {
                return nullptr;
            }
            return this.responses.getRef(0);
        }
        if (this.position < this.responses.len()) {
            local response: *StubResponse = this.responses.getRef(this.position);
            this.position = this.position + 1;
            return response;
        }
        if (this.hasFallback) {
            return &this.fallback;
        }
        throw "A request was made, but the response sequence is empty.";
    }
}

# Laravel's Http factory: creates pending requests and holds the fakes and
# the recorded requests.
struct Http {
    faking: bool,
    preventStray: bool,
    stubs: Array<*HttpStub>,
    recorded: Array<*RecordedRequest>,

    frame new() ret Http {
        return Http { faking: false, preventStray: false, stubs: Array<*HttpStub>.new(0), recorded: Array<*RecordedRequest>.new(0) };
    }

    frame destroy(this: *Http) {
        loop (local i: int = 0; i < this.stubs.len(); i = i + 1) {
            local stub: *HttpStub = this.stubs.get(i);
            stub.destroy();
            free(cast<*void>(stub));
        }
        this.stubs.destroy();
        this.clearRecorded();
        this.recorded.destroy();
    }

    frame clearRecorded(this: *Http) {
        loop (local i: int = 0; i < this.recorded.len(); i = i + 1) {
            local request: *RecordedRequest = this.recorded.get(i);
            request.destroy();
            free(cast<*void>(request));
        }
        this.recorded.clear();
    }

    # A new pending request; destroy it after use.
    frame request(this: *Http) ret PendingRequest {
        return PendingRequest.new(this);
    }

    # Http::pool(callback, concurrency): `build` queues requests on the
    # pool, which is then sent; read the results from the returned pool
    # and destroy it after use.
    frame pool(this: *Http, build: Lambda<void>(*Pool), concurrency: int) ret Pool {
        local pool: Pool = Pool.new(this);
        try {
            build(&pool);
            pool.send(concurrency);
        } catch (message: string) {
            pool.destroy();
            throw message;
        }
        return pool;
    }

    # Http::fake(): every request without a matching stub gets an empty
    # 200 response, and requests are recorded.
    frame fake(this: *Http) {
        this.faking = true;
    }

    # Http::fake([pattern => ...]): a stub for URLs matching `pattern`
    # (`*` is a wildcard; a leading `*` is implied, so "github.com/*"
    # matches any scheme). The factory owns it.
    frame stub(this: *Http, pattern: string) ret *HttpStub {
        if ((pattern == nullptr) || (pattern[0] == 0)) {
            throw "Stub pattern is required";
        }
        this.faking = true;
        local stub: *HttpStub = cast<*HttpStub>(malloc(sizeof(HttpStub)));
        if (stub == nullptr) {
            throw "Out of memory";
        }
        local full: StringBuilder = StringBuilder.new(64);
        if (pattern[0] != '*') {
            full.appendChar('*');
        }
        full.append(pattern);
        stub[0] = HttpStub { pattern: String.new(full.toString()), responses: Array<StubResponse>.new(1), sequence: false, position: 0, fallback: StubResponse { status: 0, body: String.new(nullptr), headers: Array<HeaderPair>.new(0) }, hasFallback: false };
        full.destroy();
        this.stubs.push(stub);
        return stub;
    }

    # Unmatched requests throw instead of reaching the network.
    frame preventStrayRequests(this: *Http) {
        this.preventStray = true;
    }

    frame allowStrayRequests(this: *Http) {
        this.preventStray = false;
    }

    # The fake response for `url`, or null to send the request for real.
    frame fakeResponse(this: *Http, url: string) ret *HttpResponse {
        loop (local i: int = 0; i < this.stubs.len(); i = i + 1) {
            local stub: *HttpStub = this.stubs.get(i);
            if (wildcardMatch(stub.pattern.data, url)) {
                local chosen: *StubResponse = stub.next();
                local response: *HttpResponse = HttpResponse.new(chosen.status, chosen.body.data);
                loop (local k: int = 0; k < chosen.headers.len(); k = k + 1) {
                    response.headers.set(chosen.headers.getRef(k).name.data, chosen.headers.getRef(k).value.data);
                }
                return response;
            }
        }
        if (this.preventStray) {
            httpFail("Attempted request to [", url, "] without a matching fake.");
        }
        if (this.faking && (this.stubs.len() == 0)) {
            return HttpResponse.new(200, "");
        }
        return nullptr;
    }

    frame record(this: *Http, request: *RecordedRequest) {
        local copy: *RecordedRequest = cast<*RecordedRequest>(malloc(sizeof(RecordedRequest)));
        if (copy == nullptr) {
            throw "Out of memory";
        }
        copy[0] = request[0];
        this.recorded.push(copy);
    }

    frame recordedCount(this: *Http) ret int {
        return this.recorded.len();
    }

    frame recordedAt(this: *Http, index: int) ret *RecordedRequest {
        return this.recorded.get(index);
    }

    frame countMatching(this: *Http, matches: Lambda<bool>(*RecordedRequest)) ret int {
        local count: int = 0;
        loop (local i: int = 0; i < this.recorded.len(); i = i + 1) {
            if (matches(this.recorded.get(i))) {
                count = count + 1;
            }
        }
        return count;
    }

    # Http's assertions, with Laravel's failure messages.
    frame assertSent(this: *Http, matches: Lambda<bool>(*RecordedRequest)) {
        if (this.countMatching(matches) == 0) {
            throw "An expected request was not recorded.";
        }
    }

    frame assertNotSent(this: *Http, matches: Lambda<bool>(*RecordedRequest)) {
        if (this.countMatching(matches) > 0) {
            throw "Unexpected request was recorded.";
        }
    }

    frame assertNothingSent(this: *Http) {
        if (this.recorded.len() > 0) {
            throw "Requests were recorded.";
        }
    }

    frame assertSentCount(this: *Http, count: int) {
        if (this.recorded.len() != count) {
            local message: StringBuilder = StringBuilder.new(80);
            message.append("Failed asserting that actual size ");
            message.appendInt(this.recorded.len());
            message.append(" matches expected size ");
            message.appendInt(count);
            message.append(".");
            local text: String = String.new(message.toString());
            message.destroy();
            throw text.data;
        }
    }

    frame assertSequencesAreEmpty(this: *Http) {
        loop (local i: int = 0; i < this.stubs.len(); i = i + 1) {
            local stub: *HttpStub = this.stubs.get(i);
            if (stub.sequence && !stub.isEmpty()) {
                throw "Not all response sequences are empty.";
            }
        }
    }
}

# Laravel's PendingRequest: the options of one request.
# Lambdas cannot be array elements, so callbacks are kept in structs.
struct RequestCallback {
    run: Lambda<void>(*RecordedRequest),
}

struct ResponseCallback {
    run: Lambda<void>(*ClientResponse),
}

struct PendingRequest {
    factory: *Http,
    base: String,
    headers: Array<HeaderPair>,
    format: int,
    rawBody: String,
    query: HttpData,
    timeoutSeconds: int,
    tries: int,
    retryDelay: int,
    retryThrows: bool,
    files: Array<HttpPart>,
    followRedirects: bool,
    redirectLimit: int,
    # The cookie jar, used once withCookies() is called.
    jar: CookieJar,
    useJar: bool,
    beforeSendingCallbacks: Array<RequestCallback>,
    requestMiddleware: Array<RequestCallback>,
    responseMiddleware: Array<ResponseCallback>,
    # A request made through a Pool is queued here instead of being sent.
    pooled: bool,
    poolQueued: bool,
    poolVerb: String,
    poolUrl: String,
    poolData: HttpData,
    poolHasData: bool,

    frame new(factory: *Http) ret PendingRequest {
        local request: PendingRequest = PendingRequest { factory: factory, base: String.new(nullptr), headers: Array<HeaderPair>.new(4), format: BODY_JSON, rawBody: String.new(nullptr), query: HttpData.new(), timeoutSeconds: 30, tries: 1, retryDelay: 0, retryThrows: true, files: Array<HttpPart>.new(1), followRedirects: true, redirectLimit: 5, jar: CookieJar.new(), useJar: false, beforeSendingCallbacks: Array<RequestCallback>.new(0), requestMiddleware: Array<RequestCallback>.new(0), responseMiddleware: Array<ResponseCallback>.new(0), pooled: false, poolQueued: false, poolVerb: String.new(nullptr), poolUrl: String.new(nullptr), poolData: HttpData.new(), poolHasData: false };
        setPair(&request.headers, "User-Agent", "GuzzleHttp/7");
        return request;
    }

    frame destroy(this: *PendingRequest) {
        this.base.destroy();
        destroyPairs(&this.headers);
        this.rawBody.destroy();
        this.query.destroy();
        destroyParts(&this.files);
        this.jar.destroy();
        this.beforeSendingCallbacks.destroy();
        this.requestMiddleware.destroy();
        this.responseMiddleware.destroy();
        this.poolVerb.destroy();
        this.poolUrl.destroy();
        this.poolData.destroy();
    }

    # withCookies($cookies, $domain): adds the cookies to the request's
    # jar for `domain` (path "/"). The jar then also keeps the cookies
    # responses set, and sends matching ones with every request and
    # redirect made through this pending request.
    frame withCookies(this: *PendingRequest, cookies: *HttpData, domain: string) ret *PendingRequest {
        this.useJar = true;
        if (cookies != nullptr) {
            loop (local i: int = 0; i < cookies.fields.len(); i = i + 1) {
                local field: *HttpField = cookies.fields.getRef(i);
                this.jar.setCookie(SetCookie.make(field.key.data, field.value.data, domain, "/", false));
            }
        }
        return this;
    }

    # beforeSending(callback): runs before each request (and each
    # redirect hop) is recorded and sent; it may change the request.
    frame beforeSending(this: *PendingRequest, callback: Lambda<void>(*RecordedRequest)) ret *PendingRequest {
        this.beforeSendingCallbacks.push(RequestCallback { run: callback });
        return this;
    }

    # withRequestMiddleware(callback): changes each request after it is
    # recorded, just before it is sent; middleware runs in the order added.
    frame withRequestMiddleware(this: *PendingRequest, callback: Lambda<void>(*RecordedRequest)) ret *PendingRequest {
        this.requestMiddleware.push(RequestCallback { run: callback });
        return this;
    }

    # withResponseMiddleware(callback): changes each response before it is
    # recorded and before redirects and cookies see it; as Guzzle's stack,
    # the last middleware added runs first.
    frame withResponseMiddleware(this: *PendingRequest, callback: Lambda<void>(*ClientResponse)) ret *PendingRequest {
        this.responseMiddleware.push(ResponseCallback { run: callback });
        return this;
    }

    frame baseUrl(this: *PendingRequest, url: string) ret *PendingRequest {
        this.base.destroy();
        this.base = String.new(url);
        return this;
    }

    frame withHeader(this: *PendingRequest, name: string, value: string) ret *PendingRequest {
        if ((name == nullptr) || (value == nullptr)) {
            throw "Header name and value are required";
        }
        setPair(&this.headers, name, value);
        return this;
    }

    frame withUserAgent(this: *PendingRequest, agent: string) ret *PendingRequest {
        return this.withHeader("User-Agent", agent);
    }

    # Authorization: <type> <token>; the type is "Bearer" by default.
    frame withToken(this: *PendingRequest, token: string, kind: string) ret *PendingRequest {
        local value: StringBuilder = StringBuilder.new(64);
        if (kind == nullptr) {
            value.append("Bearer");
        } else {
            value.append(kind);
        }
        value.appendChar(' ');
        value.append(token);
        this.withHeader("Authorization", value.toString());
        value.destroy();
        return this;
    }

    frame withBasicAuth(this: *PendingRequest, username: string, password: string) ret *PendingRequest {
        local pair: StringBuilder = StringBuilder.new(64);
        pair.append(username);
        pair.appendChar(':');
        pair.append(password);
        local encoded: string = Base64.encode(cast<*u8>(pair.toString()), pair.len());
        pair.destroy();
        local value: StringBuilder = StringBuilder.new(64);
        value.append("Basic ");
        value.append(encoded);
        free(cast<*void>(encoded));
        this.withHeader("Authorization", value.toString());
        value.destroy();
        return this;
    }

    frame accept(this: *PendingRequest, contentType: string) ret *PendingRequest {
        return this.withHeader("Accept", contentType);
    }

    frame acceptJson(this: *PendingRequest) ret *PendingRequest {
        return this.accept("application/json");
    }

    frame asJson(this: *PendingRequest) ret *PendingRequest {
        this.format = BODY_JSON;
        return this;
    }

    frame asForm(this: *PendingRequest) ret *PendingRequest {
        this.format = BODY_FORM;
        return this;
    }

    # withoutRedirecting(): a redirect response is returned as it is.
    frame withoutRedirecting(this: *PendingRequest) ret *PendingRequest {
        this.followRedirects = false;
        return this;
    }

    # maxRedirects(n): follow at most `n` redirects (Guzzle's default is 5).
    frame maxRedirects(this: *PendingRequest, count: int) ret *PendingRequest {
        if (count < 0) {
            throw "Invalid redirect limit";
        }
        this.followRedirects = true;
        this.redirectLimit = count;
        return this;
    }

    # asMultipart(): data fields are sent as multipart/form-data parts.
    frame asMultipart(this: *PendingRequest) ret *PendingRequest {
        this.format = BODY_MULTIPART;
        return this;
    }

    # attach($name, $contents, $filename, ['Content-Type' => ...]): adds a
    # file part and switches to multipart. `filename` and `contentType`
    # may be null; a file's type is then guessed from its extension.
    frame attach(this: *PendingRequest, name: string, contents: string, filename: string, contentType: string) ret *PendingRequest {
        if (contents == nullptr) {
            throw "Invalid multipart part";
        }
        return this.attachBytes(name, cast<*u8>(contents), cast<long>(strlen(contents)), filename, contentType);
    }

    # attach() with binary contents of `length` bytes.
    frame attachBytes(this: *PendingRequest, name: string, data: *u8, length: long, filename: string, contentType: string) ret *PendingRequest {
        this.files.push(HttpPart.make(name, data, length, filename, contentType));
        this.format = BODY_MULTIPART;
        return this;
    }

    # A raw body with its content type, as withBody().
    frame withBody(this: *PendingRequest, content: string, contentType: string) ret *PendingRequest {
        this.rawBody.destroy();
        this.rawBody = String.new(content);
        this.format = BODY_RAW;
        if (contentType == nullptr) {
            return this.withHeader("Content-Type", "application/json");
        }
        return this.withHeader("Content-Type", contentType);
    }

    frame withQueryParameter(this: *PendingRequest, key: string, value: string) ret *PendingRequest {
        this.query.set(key, value);
        return this;
    }

    frame timeout(this: *PendingRequest, seconds: int) ret *PendingRequest {
        if ((seconds < 1) || (seconds > 300)) {
            throw "HTTP timeout must be 1 to 300 seconds";
        }
        this.timeoutSeconds = seconds;
        return this;
    }

    # retry(times, sleepMilliseconds, throw): retries connection failures
    # and 4xx/5xx responses; after the last attempt a failed response
    # throws a RequestException message when `throwOnFailure`.
    frame retry(this: *PendingRequest, times: int, sleepMilliseconds: int, throwOnFailure: bool) ret *PendingRequest {
        if ((times < 1) || (sleepMilliseconds < 0)) {
            throw "Invalid retry options";
        }
        this.tries = times;
        this.retryDelay = sleepMilliseconds;
        this.retryThrows = throwOnFailure;
        return this;
    }

    frame get(this: *PendingRequest, url: string, query: *HttpData) ret ClientResponse {
        return this.send("GET", url, query);
    }

    frame head(this: *PendingRequest, url: string, query: *HttpData) ret ClientResponse {
        return this.send("HEAD", url, query);
    }

    frame post(this: *PendingRequest, url: string, data: *HttpData) ret ClientResponse {
        return this.send("POST", url, data);
    }

    frame put(this: *PendingRequest, url: string, data: *HttpData) ret ClientResponse {
        return this.send("PUT", url, data);
    }

    frame patch(this: *PendingRequest, url: string, data: *HttpData) ret ClientResponse {
        return this.send("PATCH", url, data);
    }

    frame delete(this: *PendingRequest, url: string, data: *HttpData) ret ClientResponse {
        return this.send("DELETE", url, data);
    }

    frame buildUrl(this: *PendingRequest, url: string, query: *HttpData) ret String {
        local out: StringBuilder = StringBuilder.new(128);
        local absolute: bool = (strncasecmp(url, "http://", 7) == 0) || (strncasecmp(url, "https://", 8) == 0);
        if (!absolute && (this.base.data != nullptr)) {
            local base: string = this.base.data;
            local end: int = cast<int>(strlen(base));
            loop ((end > 0) && (base[end - 1] == '/')) {
                end = end - 1;
            }
            loop (local i: int = 0; i < end; i = i + 1) {
                out.appendChar(base[i]);
            }
            out.appendChar('/');
            local start: int = 0;
            loop (url[start] == '/') {
                start = start + 1;
            }
            out.append(&url[start]);
        } else {
            out.append(url);
        }
        local hasQuery: bool = false;
        loop (local i: int = 0; url[i] != 0; i = i + 1) {
            if (url[i] == '?') {
                hasQuery = true;
            }
        }
        local lists: Array<*HttpData> = Array<*HttpData>.new(2);
        lists.push(&this.query);
        if (query != nullptr) {
            lists.push(query);
        }
        loop (local l: int = 0; l < lists.len(); l = l + 1) {
            local data: *HttpData = lists.get(l);
            if (data.isEmpty()) {
                continue;
            }
            if (hasQuery) {
                out.appendChar('&');
            } else {
                out.appendChar('?');
                hasQuery = true;
            }
            data.appendQuery(&out, false);
        }
        lists.destroy();
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # Sends the request with `data` as the query (GET, HEAD) or the body.
    # Sends the request. A connection failure that remains after the
    # retries throws the transport's error (ConnectionException). In a
    # pool, the request is queued instead and an empty placeholder is
    # returned; read the result from the pool once it is sent.
    frame send(this: *PendingRequest, verb: string, url: string, data: *HttpData) ret ClientResponse {
        if ((url == nullptr) || (url[0] == 0)) {
            throw "A request URL is required";
        }
        if (this.pooled) {
            if (this.poolQueued) {
                throw "A pooled request can only be sent once";
            }
            this.poolQueued = true;
            this.poolVerb.destroy();
            this.poolVerb = String.new(verb);
            this.poolUrl.destroy();
            this.poolUrl = String.new(url);
            this.poolHasData = data != nullptr;
            if (data != nullptr) {
                this.poolData.destroy();
                this.poolData = data.clone();
            }
            return ClientResponse.wrap(nullptr);
        }
        local response: ClientResponse = this.perform(verb, url, data);
        if (response.inner.status == 0) {
            local error: String = String.new(response.inner.error);
            response.destroy();
            throw error.data;
        }
        return response;
    }

    # send() without the ConnectionException: a connection failure
    # returns a response with status 0 and the transport's error.
    frame perform(this: *PendingRequest, verb: string, url: string, data: *HttpData) ret ClientResponse {
        local queryData: bool = (strcmp(verb, "GET") == 0) || (strcmp(verb, "HEAD") == 0);
        local target: String = String.new(nullptr);
        if (queryData) {
            target = this.buildUrl(url, data);
        } else {
            target = this.buildUrl(url, nullptr);
        }
        local targetOwner: *String = &target;
        defer targetOwner.destroy();
        local headers: Array<HeaderPair> = copyPairs(&this.headers);
        local headersOwner: *Array<HeaderPair> = &headers;
        defer destroyPairs(headersOwner);
        local body: StringBuilder = StringBuilder.new(128);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        local parts: Array<HttpPart> = Array<HttpPart>.new(1);
        local partsOwner: *Array<HttpPart> = &parts;
        local keepParts: bool = false;
        local keepPartsOwner: *bool = &keepParts;
        defer {
            if (!keepPartsOwner[0]) {
                destroyParts(partsOwner);
            }
        }
        if ((this.format == BODY_MULTIPART) && !queryData) {
            # Data fields come first, then the attached files, as Laravel
            # merges pendingFiles after the parsed data.
            if (data != nullptr) {
                loop (local i: int = 0; i < data.fields.len(); i = i + 1) {
                    local field: *HttpField = data.fields.getRef(i);
                    local value: string = field.value.data;
                    if (field.kind == DATA_BOOL) {
                        if (strcmp(value, "true") == 0) {
                            value = "1";
                        } else {
                            value = "";
                        }
                    }
                    parts.push(HttpPart.make(field.key.data, cast<*u8>(value), cast<long>(strlen(value)), nullptr, nullptr));
                }
            }
            loop (local k: int = 0; k < this.files.len(); k = k + 1) {
                parts.push(this.files.getRef(k).copy());
            }
            # Guzzle's boundary: sha1(uniqid('', true)), 40 hex digits.
            local boundary: string = Entropy.hexToken(20);
            defer free(cast<*void>(boundary));
            loop (local p: int = 0; p < parts.len(); p = p + 1) {
                parts.getRef(p).appendTo(&body, boundary);
            }
            body.append("--");
            body.append(boundary);
            body.append("--\r\n");
            local contentType: StringBuilder = StringBuilder.new(64);
            contentType.append("multipart/form-data; boundary=");
            contentType.append(boundary);
            setPair(&headers, "Content-Type", contentType.toString());
            contentType.destroy();
        } else if (this.format == BODY_RAW) {
            if (this.rawBody.data != nullptr) {
                body.append(this.rawBody.data);
            }
        } else if (!queryData) {
            # As Laravel, DELETE sends a body only when it has data.
            local hasData: bool = (data != nullptr) && !data.isEmpty();
            if (hasData || (strcmp(verb, "DELETE") != 0)) {
                if (this.format == BODY_FORM) {
                    if (data != nullptr) {
                        data.appendQuery(&body, true);
                    }
                    setPair(&headers, "Content-Type", "application/x-www-form-urlencoded");
                } else {
                    if (data != nullptr) {
                        data.appendJson(&body);
                    } else {
                        body.append("[]");
                    }
                    setPair(&headers, "Content-Type", "application/json");
                }
            }
        }
        local fields: HttpData = HttpData.new();
        if (data != nullptr) {
            fields.destroy();
            fields = data.clone();
        }
        local payload: String = String.new("");
        if (body.len() > 0) {
            payload.destroy();
            local bytes: string = cast<string>(malloc(cast<long>(body.len()) + cast<long>(1)));
            if (bytes == nullptr) {
                throw "Out of memory";
            }
            memcpy(cast<*void>(bytes), cast<*void>(body.toString()), cast<ulong>(body.len() + 1));
            payload = String { data: bytes, length: body.len() };
        }
        keepParts = true;
        local recorded: RecordedRequest = RecordedRequest { verb: String.new(verb), target: String.new(target.data), headers: copyPairs(&headers), payload: payload, fields: fields, format: this.format, parts: parts };
        local recordedOwner: *RecordedRequest = &recorded;
        defer recordedOwner.destroy();
        local attempt: int = 1;
        loop {
            local inner: *HttpResponse = this.exchange(&recorded);
            local response: ClientResponse = ClientResponse.wrap(inner);
            local failed: bool = (inner.status == 0) || response.failed();
            if (failed && (attempt < this.tries)) {
                response.destroy();
                attempt = attempt + 1;
                if (this.retryDelay > 0) {
                    usleep(cast<uint>(this.retryDelay * 1000));
                }
                continue;
            }
            response.jar.destroy();
            response.jar = this.jar.copy();
            if (failed && (this.tries > 1) && this.retryThrows) {
                try {
                    response.throwIfFailed();
                } catch (message: string) {
                    response.destroy();
                    throw message;
                }
            }
            return response;
        }
        return ClientResponse.wrap(nullptr);
    }

    # Sends `original`, following redirects as Guzzle's RedirectMiddleware
    # does: a 303, or a 301/302 of a method other than GET, HEAD or
    # OPTIONS, becomes a GET without a body; 307 and 308 keep the method
    # and body; Authorization and Cookie are dropped across origins.
    #
    # Each hop then passes the inner layers of Laravel's handler stack in
    # order: the cookie jar adds a Cookie header, beforeSending callbacks
    # run, the request is recorded (while faking), request middleware
    # runs, a stub or the network answers, response middleware runs (last
    # added first), and the jar keeps the response's cookies. A hop is
    # recorded only once it has a response; the first hop records the
    # original data and parts.
    frame exchange(this: *PendingRequest, original: *RecordedRequest) ret *HttpResponse {
        local hopVerb: String = String.new(original.verb.data);
        local hopUrl: String = String.new(original.target.data);
        local hopHeaders: Array<HeaderPair> = copyPairs(&original.headers);
        local hopBody: string = original.payload.data;
        local hopLength: int = original.payload.length;
        local redirects: int = 0;
        local verbOwner: *String = &hopVerb;
        local urlOwner: *String = &hopUrl;
        local headersOwner: *Array<HeaderPair> = &hopHeaders;
        defer {
            verbOwner.destroy();
            urlOwner.destroy();
            destroyPairs(headersOwner);
        }
        loop {
            local hop: RecordedRequest = RecordedRequest { verb: String.new(hopVerb.data), target: String.new(hopUrl.data), headers: copyPairs(&hopHeaders), payload: bytesString(hopBody, hopLength), fields: HttpData.new(), format: this.format, parts: Array<HttpPart>.new(1) };
            if (redirects == 0) {
                hop.destroy();
                hop = original.clone();
            }
            local hopOwner: *RecordedRequest = &hop;
            defer hopOwner.destroy();
            local inner: *HttpResponse = this.sendHop(&hop);
            local status: int = inner.status;
            local location: string = nullptr;
            local values: Array<string> = inner.headers.getAll("location");
            if (values.len() > 0) {
                location = values.get(0);
            }
            values.destroy();
            local redirect: bool = ((status == 301) || (status == 302) || (status == 303) || (status == 307) || (status == 308)) && (location != nullptr) && (location[0] != 0);
            if (!this.followRedirects || !redirect) {
                return inner;
            }
            if (redirects >= this.redirectLimit) {
                inner.destroy();
                local message: StringBuilder = StringBuilder.new(64);
                message.append("Will not follow more than ");
                message.appendInt(this.redirectLimit);
                message.append(" redirects");
                local text: String = String.new(message.toString());
                message.destroy();
                throw text.data;
            }
            local next: String = resolveLocation(hopUrl.data, location);
            inner.destroy();
            if ((status == 303) || (status <= 302)) {
                local safe: bool = (strcmp(hopVerb.data, "GET") == 0) || (strcmp(hopVerb.data, "HEAD") == 0) || (strcmp(hopVerb.data, "OPTIONS") == 0);
                if (!safe) {
                    hopVerb.destroy();
                    hopVerb = String.new("GET");
                }
                # The body is dropped, so its type no longer describes it.
                removePair(&hopHeaders, "Content-Type");
                hopBody = "";
                hopLength = 0;
            }
            if (crossOrigin(hopUrl.data, next.data)) {
                removePair(&hopHeaders, "Authorization");
                removePair(&hopHeaders, "Cookie");
            }
            hopUrl.destroy();
            hopUrl = next;
            redirects = redirects + 1;
        }
        return nullptr;
    }

    # One hop through the jar, callbacks, recorder, middleware and the
    # stub or transport (see exchange).
    frame sendHop(this: *PendingRequest, hop: *RecordedRequest) ret *HttpResponse {
        if (this.useJar) {
            local cookie: String = this.jar.headerFor(hop.target.data);
            if (cookie.length > 0) {
                setPair(&hop.headers, "Cookie", cookie.data);
            }
            cookie.destroy();
        }
        loop (local i: int = 0; i < this.beforeSendingCallbacks.len(); i = i + 1) {
            local callback: Lambda<void>(*RecordedRequest) = this.beforeSendingCallbacks.getRef(i).run;
            callback(hop);
        }
        local snapshot: RecordedRequest = hop.clone();
        local snapshotOwner: *RecordedRequest = &snapshot;
        local recorded: bool = false;
        local recordedOwner: *bool = &recorded;
        defer {
            if (!recordedOwner[0]) {
                snapshotOwner.destroy();
            }
        }
        loop (local i: int = 0; i < this.requestMiddleware.len(); i = i + 1) {
            local middleware: Lambda<void>(*RecordedRequest) = this.requestMiddleware.getRef(i).run;
            middleware(hop);
        }
        local inner: *HttpResponse = this.factory.fakeResponse(hop.target.data);
        if (inner == nullptr) {
            inner = this.transmit(hop.verb.data, hop.target.data, &hop.headers, hop.payload.data, cast<long>(hop.payload.length));
        }
        if (this.responseMiddleware.len() > 0) {
            local view: ClientResponse = ClientResponse.wrap(inner);
            local viewOwner: *ClientResponse = &view;
            defer {
                viewOwner.inner = nullptr;
                viewOwner.destroy();
            }
            loop (local i: int = this.responseMiddleware.len() - 1; i >= 0; i = i - 1) {
                local middleware: Lambda<void>(*ClientResponse) = this.responseMiddleware.getRef(i).run;
                try {
                    middleware(&view);
                } catch (message: string) {
                    inner.destroy();
                    throw message;
                }
            }
        }
        if (this.factory.faking) {
            this.factory.record(&snapshot);
            recorded = true;
        }
        if (this.useJar) {
            this.jar.extract(hop.target.data, inner);
        }
        return inner;
    }

    frame transmit(this: *PendingRequest, verb: string, url: string, headers: *Array<HeaderPair>, body: string, length: long) ret *HttpResponse {
        local request: RequestBuilder = RequestBuilder.new(url);
        local owner: *RequestBuilder = &request;
        defer owner.destroy();
        request.timeout_seconds = cast<long>(this.timeoutSeconds);
        if (strcmp(verb, "GET") == 0) {
            request.setMethod(HttpMethod.GET);
        } else if (strcmp(verb, "POST") == 0) {
            request.setMethod(HttpMethod.POST);
        } else if (strcmp(verb, "PUT") == 0) {
            request.setMethod(HttpMethod.PUT);
        } else if (strcmp(verb, "PATCH") == 0) {
            request.setMethod(HttpMethod.PATCH);
        } else if (strcmp(verb, "DELETE") == 0) {
            request.setMethod(HttpMethod.DELETE);
        } else if (strcmp(verb, "HEAD") == 0) {
            request.setMethod(HttpMethod.HEAD);
        } else {
            request.methodCustom(verb);
        }
        loop (local i: int = 0; i < headers.len(); i = i + 1) {
            request.header(headers.getRef(i).name.data, headers.getRef(i).value.data);
        }
        request.bytes(body, length);
        return request.send();
    }
}

# One request of a pool. It is heap-allocated so that `named` can hand out a
# stable pointer to its PendingRequest.
struct PoolEntry {
    key: String,
    named: bool,
    request: PendingRequest,
    response: ClientResponse,
    error: String,
    handle: ulong,

    frame destroy(this: *PoolEntry) {
        this.key.destroy();
        this.request.destroy();
        this.response.destroy();
        this.error.destroy();
    }

    # Sends the queued request; a failure becomes `error`.
    frame run(this: *PoolEntry) {
        if (!this.request.poolQueued) {
            return;
        }
        this.request.pooled = false;
        local data: *HttpData = nullptr;
        if (this.request.poolHasData) {
            data = &this.request.poolData;
        }
        try {
            local response: ClientResponse = this.request.perform(this.request.poolVerb.data, this.request.poolUrl.data, data);
            if (response.inner.status == 0) {
                this.error = String.new(response.inner.error);
                response.destroy();
            } else {
                this.response = response;
            }
        } catch (message: string) {
            this.error = String.new(message);
        }
    }
}

frame runPoolEntry(argument: *void) ret *void {
    local entry: *PoolEntry = cast<*PoolEntry>(argument);
    entry.run();
    return nullptr;
}

# Http::pool(): requests sent concurrently, one thread each. Results are
# keyed as PHP keys the returned array: by the `named` key, or by position
# among the unnamed requests.
struct Pool {
    factory: *Http,
    entries: Array<*PoolEntry>,
    sent: bool,

    frame new(factory: *Http) ret Pool {
        return Pool { factory: factory, entries: Array<*PoolEntry>.new(4), sent: false };
    }

    frame destroy(this: *Pool) {
        loop (local i: int = 0; i < this.entries.len(); i = i + 1) {
            local entry: *PoolEntry = this.entries.get(i);
            entry.destroy();
            free(cast<*void>(entry));
        }
        this.entries.destroy();
    }

    frame entry(this: *Pool, key: string) ret *PendingRequest {
        if (this.sent) {
            throw "The pool was already sent";
        }
        local entry: *PoolEntry = cast<*PoolEntry>(malloc(sizeof(PoolEntry)));
        if (entry == nullptr) {
            throw "Out of memory";
        }
        entry[0] = PoolEntry { key: String.new(key), named: key != nullptr, request: PendingRequest.new(this.factory), response: ClientResponse.wrap(nullptr), error: String.new(nullptr), handle: cast<ulong>(0) };
        entry.request.pooled = true;
        this.entries.push(entry);
        return &entry.request;
    }

    # $pool->as($key) (`as` is a BPL keyword): a pending request whose
    # result is stored under `key`.
    frame named(this: *Pool, key: string) ret *PendingRequest {
        if ((key == nullptr) || (key[0] == 0)) {
            throw "A pool key is required";
        }
        return this.entry(key);
    }

    # A pending request whose result is stored under the next index.
    frame request(this: *Pool) ret *PendingRequest {
        return this.entry(nullptr);
    }

    frame get(this: *Pool, url: string, query: *HttpData) {
        local placeholder: ClientResponse = this.request().get(url, query);
        placeholder.destroy();
    }

    frame head(this: *Pool, url: string, query: *HttpData) {
        local placeholder: ClientResponse = this.request().head(url, query);
        placeholder.destroy();
    }

    frame post(this: *Pool, url: string, data: *HttpData) {
        local placeholder: ClientResponse = this.request().post(url, data);
        placeholder.destroy();
    }

    frame put(this: *Pool, url: string, data: *HttpData) {
        local placeholder: ClientResponse = this.request().put(url, data);
        placeholder.destroy();
    }

    frame patch(this: *Pool, url: string, data: *HttpData) {
        local placeholder: ClientResponse = this.request().patch(url, data);
        placeholder.destroy();
    }

    frame delete(this: *Pool, url: string, data: *HttpData) {
        local placeholder: ClientResponse = this.request().delete(url, data);
        placeholder.destroy();
    }

    # Sends every queued request, at most `concurrency` at a time (all at
    # once when it is 0 or less). While faking, requests run one after
    # another on this thread, so stubs and recordings keep their order.
    frame send(this: *Pool, concurrency: int) {
        if (this.sent) {
            throw "The pool was already sent";
        }
        this.sent = true;
        local count: int = this.entries.len();
        if (this.factory.faking) {
            loop (local i: int = 0; i < count; i = i + 1) {
                this.entries.get(i).run();
            }
            return;
        }
        local limit: int = concurrency;
        if (limit <= 0) {
            limit = count;
        }
        local running: Array<bool> = Array<bool>.new(count);
        local started: int = 0;
        local joined: int = 0;
        loop (joined < count) {
            loop ((started < count) && ((started - joined) < limit)) {
                local entry: *PoolEntry = this.entries.get(started);
                local spawned: bool = pthread_create(&entry.handle, nullptr, runPoolEntry, cast<*void>(entry)) == 0;
                if (!spawned) {
                    entry.run();
                }
                running.push(spawned);
                started = started + 1;
            }
            if (running.get(joined)) {
                pthread_join(this.entries.get(joined).handle, nullptr);
            }
            joined = joined + 1;
        }
        running.destroy();
    }

    frame count(this: *Pool) ret int {
        return this.entries.len();
    }

    frame find(this: *Pool, key: string) ret *PoolEntry {
        loop (local i: int = 0; i < this.entries.len(); i = i + 1) {
            local entry: *PoolEntry = this.entries.get(i);
            if (entry.named && (strcmp(entry.key.data, key) == 0)) {
                return entry;
            }
        }
        return nullptr;
    }

    frame findAt(this: *Pool, index: int) ret *PoolEntry {
        local position: int = 0;
        loop (local i: int = 0; i < this.entries.len(); i = i + 1) {
            local entry: *PoolEntry = this.entries.get(i);
            if (!entry.named) {
                if (position == index) {
                    return entry;
                }
                position = position + 1;
            }
        }
        return nullptr;
    }

    # The response stored under `key`, or null when there is none or the
    # request failed (see `error`).
    frame response(this: *Pool, key: string) ret *ClientResponse {
        local entry: *PoolEntry = this.find(key);
        if ((entry == nullptr) || (entry.response.inner == nullptr)) {
            return nullptr;
        }
        return &entry.response;
    }

    # The response of the `index`th unnamed request, or null.
    frame at(this: *Pool, index: int) ret *ClientResponse {
        local entry: *PoolEntry = this.findAt(index);
        if ((entry == nullptr) || (entry.response.inner == nullptr)) {
            return nullptr;
        }
        return &entry.response;
    }

    # The ConnectionException (or other exception) message of the request
    # stored under `key`, or null when it got a response.
    frame error(this: *Pool, key: string) ret string {
        local entry: *PoolEntry = this.find(key);
        if (entry == nullptr) {
            return nullptr;
        }
        return entry.error.data;
    }

    frame errorAt(this: *Pool, index: int) ret string {
        local entry: *PoolEntry = this.findAt(index);
        if (entry == nullptr) {
            return nullptr;
        }
        return entry.error.data;
    }
}

# Illuminate\Validation\NotPwnedVerifier: the UncompromisedVerifier for
# Password::uncompromised(). Pass the bound `verify` to
# Validator.useUncompromisedVerifier.
struct NotPwnedVerifier {
    http: *Http,
    timeoutSeconds: int,

    # A verifier that sends its requests through `http` (borrowed) with
    # Laravel's 30 second timeout.
    frame new(http: *Http) ret NotPwnedVerifier {
        return NotPwnedVerifier { http: http, timeoutSeconds: 30 };
    }

    # Asks https://api.pwnedpasswords.com/range/<first five hex digits of
    # the uppercase SHA-1> with Add-Padding. The password is compromised
    # when its suffix is listed with a count above `threshold`. An empty
    # password fails; a failed or unsuccessful request passes, as
    # Laravel's verifier treats an unreachable service.
    frame verify(this: *NotPwnedVerifier, value: string, threshold: int) ret bool {
        if ((value == nullptr) || (value[0] == 0)) {
            return false;
        }
        local hex: string = Sha1.hex(value);
        if (hex == nullptr) {
            throw "SHA-1 allocation failed";
        }
        loop (local i: int = 0; i < 40; i = i + 1) {
            if ((hex[i] >= 'a') && (hex[i] <= 'f')) {
                hex[i] = cast<char>(hex[i] - 32);
            }
        }
        local url: StringBuilder = StringBuilder.new(64);
        local urlOwner: *StringBuilder = &url;
        defer urlOwner.destroy();
        url.append("https://api.pwnedpasswords.com/range/");
        url.appendBytes(hex, 5);
        local body: String = String.new("");
        local bodyOwner: *String = &body;
        defer bodyOwner.destroy();
        try {
            local request: PendingRequest = this.http.request();
            local requestOwner: *PendingRequest = &request;
            defer requestOwner.destroy();
            request.withHeader("Add-Padding", "true").timeout(this.timeoutSeconds);
            local response: ClientResponse = request.get(url.toString(), cast<*HttpData>(nullptr));
            local responseOwner: *ClientResponse = &response;
            defer responseOwner.destroy();
            if (response.successful() && (response.body() != nullptr)) {
                body.destroy();
                body = String.new(response.body());
            }
        } catch (failure: string) {
            if (strncmp(failure, "Attempted request to", 20) == 0) {
                free(hex);
                throw failure;
            }
        } catch {
            # A connection failure leaves the body empty.
        }
        local compromised: bool = false;
        local text: string = body.data;
        local start: int = 0;
        loop (!compromised) {
            local end: int = start;
            loop ((text[end] != 0) && (text[end] != '\n')) {
                end = end + 1;
            }
            local colon: int = start;
            loop ((colon < end) && (text[colon] != ':')) {
                colon = colon + 1;
            }
            local first: int = start;
            loop ((first < colon) && ((text[first] == ' ') || (text[first] == '\r') || (text[first] == '\t'))) {
                first = first + 1;
            }
            if ((colon < end) && ((colon - first) == 35) && (strncmp(&text[first], &hex[5], 35) == 0)) {
                local count: long = 0;
                local at: int = colon + 1;
                loop ((text[at] >= '0') && (text[at] <= '9')) {
                    count = (count * 10) + cast<long>(text[at] - '0');
                    at = at + 1;
                }
                compromised = count > cast<long>(threshold);
            }
            if (text[end] == 0) {
                break;
            }
            start = end + 1;
        }
        free(hex);
        return !compromised;
    }
}
