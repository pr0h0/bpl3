# Request input as Laravel sees it: parse_str() for query strings and form
# bodies, JSON bodies, and $request->all() after the default global
# TrimStrings and ConvertEmptyStringsToNull middleware.

import [Request], [HttpMethod] from "bpl-express";
import [Json], [JsonValue], [JsonKind] from "bpl-json";
import [Multipart], [MultipartPart] from "bpl-web-middleware";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strlen, malloc, free, snprintf from "std/c.bpl";

export parseQueryString;
export requestInput;
export registerValue;
export mergeReplace;
export isMultipart;
export requestQuery;

# A malloc'd NUL-terminated copy of `length` bytes, as bpl-json strings use.
frame copyBytes(text: string, length: long) ret string {
    local copy: string = cast<string>(malloc(length + 1));
    if (copy == nullptr) {
        throw "Request input allocation failed";
    }
    loop (local i: long = 0; i < length; i = i + 1) {
        copy[i] = text[i];
    }
    copy[length] = 0;
    return copy;
}

frame hexValue(ch: char) ret int {
    if ((ch >= '0') && (ch <= '9')) {
        return cast<int>(ch - '0');
    }
    if ((ch >= 'a') && (ch <= 'f')) {
        return cast<int>(ch - 'a') + 10;
    }
    if ((ch >= 'A') && (ch <= 'F')) {
        return cast<int>(ch - 'A') + 10;
    }
    return -1;
}

# urldecode() of text[start, end): "+" is a space and valid %XX escapes
# become bytes; anything else is copied.
frame urlDecodeRange(out: *StringBuilder, text: string, start: int, end: int) {
    local i: int = start;
    loop (i < end) {
        local ch: char = text[i];
        if (ch == '+') {
            out.appendChar(' ');
        } else if ((ch == '%') && ((i + 2) < end) && (hexValue(text[i + 1]) >= 0) && (hexValue(text[i + 2]) >= 0)) {
            out.appendChar(cast<char>((hexValue(text[i + 1]) * 16) + hexValue(text[i + 2])));
            i = i + 3;
            continue;
        } else {
            out.appendChar(ch);
        }
        i = i + 1;
    }
}

# The key PHP gives the next appended element: one past the largest
# integer key, or 0.
frame nextIndex(node: *JsonValue) ret int {
    local next: int = 0;
    local buffer: char[16];
    local text: string = cast<string>(&buffer[0]);
    loop (local i: int = 0; i < node.keys.len(); i = i + 1) {
        local key: string = node.keys.get(i);
        local value: int = 0;
        local digits: int = 0;
        local k: int = 0;
        local negative: bool = key[0] == '-';
        if (negative) {
            k = 1;
        }
        loop ((key[k] >= '0') && (key[k] <= '9') && (digits < 9)) {
            value = (value * 10) + cast<int>(key[k] - '0');
            k = k + 1;
            digits = digits + 1;
        }
        if ((digits == 0) || (key[k] != 0)) {
            continue;
        }
        if (negative) {
            value = -value;
        }
        snprintf(text, 16, "%d", value);
        if ((strcmp(text, key) == 0) && (value >= next)) {
            next = value + 1;
        }
    }
    return next;
}

# The member `key` of object `node`, replaced by a new object unless it
# already is one.
frame childObject(node: *JsonValue, key: string) ret *JsonValue {
    local existing: *JsonValue = node.get(key);
    if ((existing != nullptr) && (existing.kind == JsonKind.Object)) {
        return existing;
    }
    local created: *JsonValue = JsonValue.newObject();
    node.set(key, created);
    return created;
}

# php_register_variable_ex(): stores `value` under a name such as
# "user[tags][]", converting " " and "." in the base name to "_".
frame registerVariable(root: *JsonValue, name: string, value: string) {
    registerValue(root, name, JsonValue.newString(value), cast<*StringBuilder>(nullptr));
}

# registerVariable for any owned `item`, appending the dotted path it was
# stored under to `path` when that is not nullptr. An empty base name
# stores nothing and destroys `item`.
frame registerValue(root: *JsonValue, name: string, item: *JsonValue, path: *StringBuilder) {
    local at: int = 0;
    loop (name[at] == ' ') {
        at = at + 1;
    }
    local base: StringBuilder = StringBuilder.new(32);
    local baseOwner: *StringBuilder = &base;
    defer baseOwner.destroy();
    loop ((name[at] != 0) && (name[at] != '[')) {
        local ch: char = name[at];
        if ((ch == ' ') || (ch == '.')) {
            ch = '_';
        }
        base.appendChar(ch);
        at = at + 1;
    }
    if (name[at] == '[') {
        local close: int = at + 1;
        loop ((name[close] != 0) && (name[close] != ']')) {
            close = close + 1;
        }
        if (name[close] == 0) {
            base.appendChar('_');
            base.append(&name[at + 1]);
            at = cast<int>(strlen(name));
        }
    }
    if (base.len() == 0) {
        item.destroy();
        return;
    }
    if (path != nullptr) {
        path.append(base.toString());
    }
    local node: *JsonValue = root;
    local key: StringBuilder = StringBuilder.new(32);
    local keyOwner: *StringBuilder = &key;
    defer keyOwner.destroy();
    key.append(base.toString());
    loop (name[at] == '[') {
        local close: int = at + 1;
        loop ((name[close] != 0) && (name[close] != ']')) {
            close = close + 1;
        }
        if (name[close] == 0) {
            break;
        }
        node = childObject(node, key.toString());
        key.clear();
        if (close == (at + 1)) {
            key.appendInt(nextIndex(node));
        } else {
            key.appendBytes(&name[at + 1], cast<long>(close - at - 1));
        }
        if (path != nullptr) {
            path.appendChar('.');
            path.append(key.toString());
        }
        at = close + 1;
    }
    node.set(key.toString(), item);
}

# parse_str(): decodes "a=1&b[]=2&b[]=3&c[x]=4" into a new object the
# caller destroys. Lists are objects keyed "0", "1", ... as PHP arrays.
frame parseQueryString(text: string) ret *JsonValue {
    local root: *JsonValue = JsonValue.newObject();
    if (text == nullptr) {
        return root;
    }
    local name: StringBuilder = StringBuilder.new(32);
    local nameOwner: *StringBuilder = &name;
    defer nameOwner.destroy();
    local value: StringBuilder = StringBuilder.new(64);
    local valueOwner: *StringBuilder = &value;
    defer valueOwner.destroy();
    local start: int = 0;
    loop (local i: int = 0; true; i = i + 1) {
        if ((text[i] != '&') && (text[i] != 0)) {
            continue;
        }
        if (i > start) {
            local equals: int = start;
            loop ((equals < i) && (text[equals] != '=')) {
                equals = equals + 1;
            }
            name.clear();
            value.clear();
            urlDecodeRange(&name, text, start, equals);
            if (equals < i) {
                urlDecodeRange(&value, text, equals + 1, i);
            }
            registerVariable(root, name.toString(), value.toString());
        }
        if (text[i] == 0) {
            break;
        }
        start = i + 1;
    }
    return root;
}

frame headerContains(req: *Request, name: string, needle: string) ret bool {
    local header: string = req.header(name).unwrapOr(nullptr);
    if (header == nullptr) {
        return false;
    }
    local length: int = cast<int>(strlen(needle));
    loop (local i: int = 0; header[i] != 0; i = i + 1) {
        local k: int = 0;
        loop (k < length) {
            local ch: char = header[i + k];
            if ((ch >= 'A') && (ch <= 'Z')) {
                ch = ch + 32;
            }
            if (ch != needle[k]) {
                break;
            }
            k = k + 1;
        }
        if (k == length) {
            return true;
        }
    }
    return false;
}

frame isTrimSpace(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == '\x0B') || (ch == '\x0C');
}

# Length of the Str::trim() whitespace sequence at `text`: ASCII space
# characters and the UTF-8 zero-width no-break space, zero-width space and
# left-to-right mark.
frame trimUnit(text: string) ret int {
    if (text[0] == 0) {
        return 0;
    }
    if (isTrimSpace(text[0])) {
        return 1;
    }
    local a: int = cast<int>(cast<u8>(text[0]));
    local b: int = cast<int>(cast<u8>(text[1]));
    local c: int = 0;
    if (b != 0) {
        c = cast<int>(cast<u8>(text[2]));
    }
    if ((a == 239) && (b == 187) && (c == 191)) {
        return 3;
    }
    if ((a == 226) && (b == 128) && ((c == 139) || (c == 142))) {
        return 3;
    }
    return 0;
}

frame trimmedCopy(text: string) ret string {
    local start: int = 0;
    loop (true) {
        local unit: int = trimUnit(&text[start]);
        if (unit == 0) {
            break;
        }
        start = start + unit;
    }
    local end: int = cast<int>(strlen(text));
    loop (end > start) {
        if (isTrimSpace(text[end - 1])) {
            end = end - 1;
            continue;
        }
        if (((end - start) >= 3) && (trimUnit(&text[end - 3]) == 3)) {
            end = end - 3;
            continue;
        }
        break;
    }
    return copyBytes(&text[start], cast<long>(end - start));
}

frame neverTrim(key: string) ret bool {
    return (strcmp(key, "password") == 0) || (strcmp(key, "password_confirmation") == 0) || (strcmp(key, "current_password") == 0);
}

# Whether `req` carries a multipart/form-data body PHP would parse.
frame isMultipart(req: *Request) ret bool {
    local method: HttpMethod = req.realMethod();
    return (method != HttpMethod.GET) && (method != HttpMethod.HEAD) && headerContains(req, "content-type", "multipart/form-data") && (req.body != nullptr);
}

# array_replace_recursive($target, $source) for objects: nested objects
# merge and other members replace. Copies what it takes from `source`.
frame mergeReplace(target: *JsonValue, source: *JsonValue) {
    loop (local i: int = 0; i < source.keys.len(); i = i + 1) {
        local key: string = source.keys.get(i);
        local item: *JsonValue = source.items.get(i);
        local current: *JsonValue = target.get(key);
        if ((current != nullptr) && (current.kind == JsonKind.Object) && (item.kind == JsonKind.Object)) {
            mergeReplace(current, item);
        } else {
            target.set(key, item.clone());
        }
    }
}

# TrimStrings then ConvertEmptyStringsToNull over every nested string,
# keyed by its dotted path as the middleware sees it.
frame cleanValue(value: *JsonValue, key: *StringBuilder) {
    if (value.kind == JsonKind.String) {
        if (!neverTrim(key.toString())) {
            local trimmed: string = trimmedCopy(value.text);
            free(cast<*void>(value.text));
            value.text = trimmed;
        }
        if (value.text[0] == 0) {
            free(cast<*void>(value.text));
            value.text = nullptr;
            value.kind = JsonKind.Null;
        }
        return;
    }
    if ((value.kind != JsonKind.Array) && (value.kind != JsonKind.Object)) {
        return;
    }
    local length: int = key.len();
    loop (local i: int = 0; i < value.items.len(); i = i + 1) {
        key.truncate(length);
        if (length > 0) {
            key.appendChar('.');
        }
        if (value.kind == JsonKind.Object) {
            key.append(value.keys.get(i));
        } else {
            key.appendInt(i);
        }
        cleanValue(value.items.get(i), key);
    }
    key.truncate(length);
}

# $request->all() for `req`: the JSON body (when the Content-Type is JSON)
# or the form body (except on GET and HEAD), plus query keys the body does
# not define, cleaned by the default TrimStrings (passwords excepted) and
# ConvertEmptyStringsToNull middleware. The caller destroys the object.
frame requestInput(req: *Request) ret *JsonValue {
    local query: string = nullptr;
    if (req.target != nullptr) {
        loop (local i: int = 0; req.target[i] != 0; i = i + 1) {
            if (req.target[i] == '?') {
                query = &req.target[i + 1];
                break;
            }
        }
    }
    local fromQuery: *JsonValue = parseQueryString(query);
    local input: *JsonValue = nullptr;
    local method: HttpMethod = req.realMethod();
    local json: bool = headerContains(req, "content-type", "/json") || headerContains(req, "content-type", "+json");
    if (json) {
        if ((req.body != nullptr) && (req.body_length > 0)) {
            local copy: string = copyBytes(req.body, req.body_length);
            input = Json.parse(copy);
            free(cast<*void>(copy));
        }
        if ((input != nullptr) && (input.kind == JsonKind.Array)) {
            local buffer: char[16];
            local text: string = cast<string>(&buffer[0]);
            input.kind = JsonKind.Object;
            loop (local i: int = 0; i < input.items.len(); i = i + 1) {
                snprintf(text, 16, "%d", i);
                input.keys.push(copyBytes(text, strlen(text)));
            }
        } else if ((input != nullptr) && (input.kind != JsonKind.Object)) {
            input.destroy();
            input = nullptr;
        }
    } else if ((method != HttpMethod.GET) && (method != HttpMethod.HEAD) && headerContains(req, "content-type", "application/x-www-form-urlencoded") && (req.body != nullptr)) {
        local copy: string = copyBytes(req.body, req.body_length);
        input = parseQueryString(copy);
        free(cast<*void>(copy));
    } else if (isMultipart(req)) {
        # multipart/form-data fields; file parts reach the validator
        # through Validator.fromRequest.
        input = JsonValue.newObject();
        try {
            local form: Multipart = Multipart.fromRequest(req);
            local formOwner: *Multipart = &form;
            defer formOwner.destroy();
            loop (local i: int = 0; i < form.count(); i = i + 1) {
                local part: *MultipartPart = form.get(i);
                if (part.filename == nullptr) {
                    registerVariable(input, part.name, part.data);
                }
            }
        } catch {
            # A malformed body gives no fields, as PHP's parser does.
        }
    }
    if (input == nullptr) {
        input = JsonValue.newObject();
    }
    loop (local i: int = 0; i < fromQuery.keys.len(); i = i + 1) {
        local key: string = fromQuery.keys.get(i);
        if (!input.has(key)) {
            input.set(key, fromQuery.items.get(i).clone());
        }
    }
    fromQuery.destroy();
    local path: StringBuilder = StringBuilder.new(32);
    local pathOwner: *StringBuilder = &path;
    defer pathOwner.destroy();
    cleanValue(input, &path);
    return input;
}

# $request->query() after the default TrimStrings and
# ConvertEmptyStringsToNull middleware. The caller destroys the object.
frame requestQuery(req: *Request) ret *JsonValue {
    local query: string = nullptr;
    if (req.target != nullptr) {
        loop (local i: int = 0; req.target[i] != 0; i = i + 1) {
            if (req.target[i] == '?') {
                query = &req.target[i + 1];
                break;
            }
        }
    }
    local parsed: *JsonValue = parseQueryString(query);
    local path: StringBuilder = StringBuilder.new(32);
    local pathOwner: *StringBuilder = &path;
    defer pathOwner.destroy();
    cleanValue(parsed, &path);
    return parsed;
}
