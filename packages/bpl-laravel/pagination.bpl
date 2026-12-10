# Laravel's paginators as JSON: LengthAwarePaginator and Paginator
# toArray() for a ModelPage, with URLs built as Laravel's url($page) and
# links from its UrlWindow.
import [Request] from "bpl-express";
import [Json], [JsonValue], [JsonKind] from "bpl-json";
import [JSON] from "std/json.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import [ModelPage] from "./sqlite.bpl";
import phpJsonWrite from "./src/php_json.bpl";
import phpFilterInt, phpAppendString from "./src/php_value.bpl";
import requestInput, requestQuery from "./src/request_input.bpl";
import strcmp from "std/c.bpl";

export [Paginator];

frame paginationUnreserved(ch: char) ret bool {
    return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '-') || (ch == '_') || (ch == '.') || (ch == '~');
}

# rawurlencode().
frame paginationEncode(out: *StringBuilder, text: string) {
    local digits: string = "0123456789ABCDEF";
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if (paginationUnreserved(ch)) {
            out.appendChar(ch);
        } else {
            local byte: int = cast<int>(cast<uchar>(ch));
            out.appendChar('%');
            out.appendChar(digits[byte >> 4]);
            out.appendChar(digits[byte & 15]);
        }
    }
}

# http_build_query($data, '', '&', PHP_QUERY_RFC3986) for one member:
# nested arrays become key[sub], null is skipped, booleans are 1 and 0.
frame paginationQueryMember(out: *StringBuilder, key: string, value: *JsonValue) {
    if ((value == nullptr) || (value.kind == JsonKind.Null)) {
        return;
    }
    if ((value.kind == JsonKind.Object) || (value.kind == JsonKind.Array)) {
        local child: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &child;
        defer owner.destroy();
        loop (local i: int = 0; i < value.items.len(); i = i + 1) {
            child.clear();
            child.append(key);
            child.appendChar('[');
            if (value.kind == JsonKind.Object) {
                child.append(value.keys.get(i));
            } else {
                child.appendInt(i);
            }
            child.appendChar(']');
            paginationQueryMember(out, child.toString(), value.items.get(i));
        }
        return;
    }
    if (out.len() > 0) {
        out.appendChar('&');
    }
    paginationEncode(out, key);
    out.appendChar('=');
    local text: StringBuilder = StringBuilder.new(16);
    local textOwner: *StringBuilder = &text;
    defer textOwner.destroy();
    if (value.kind == JsonKind.Bool) {
        if (value.boolean) {
            text.appendChar('1');
        } else {
            text.appendChar('0');
        }
    } else {
        phpAppendString(&text, value);
    }
    paginationEncode(out, text.toString());
}

# AbstractPaginator's URL state: the path, page name, query parameters
# added with appends() or withQueryString(), fragment and onEachSide.
struct Paginator {
    basePath: String,
    pageParameter: String,
    query: *JsonValue,
    fragmentText: String,
    eachSide: int,

    # A paginator for `path` (Paginator::resolveCurrentPath() gives the
    # request URL without its query; see fromRequest).
    # The constructor strips trailing slashes from any path except "/".
    frame new(path: string) ret Paginator {
        local trimmed: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &trimmed;
        defer owner.destroy();
        trimmed.append(path);
        if (strcmp(path, "/") != 0) {
            loop ((trimmed.len() > 0) && (trimmed.toString()[trimmed.len() - 1] == '/')) {
                trimmed.truncate(trimmed.len() - 1);
            }
        }
        return Paginator { basePath: String.new(trimmed.toString()), pageParameter: String.new("page"), query: JsonValue.newObject(), fragmentText: String.new(""), eachSide: 3 };
    }

    # Paginator::resolveCurrentPath(): $request->url(), the scheme, host
    # and path without the query or a trailing slash.
    frame fromRequest(req: *Request) ret Paginator {
        local path: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &path;
        defer owner.destroy();
        path.append("http://");
        path.append(req.header("host").unwrapOr("localhost"));
        if (req.path != nullptr) {
            path.append(req.path);
        }
        loop ((path.len() > 0) && (path.toString()[path.len() - 1] == '/')) {
            path.truncate(path.len() - 1);
        }
        return Paginator.new(path.toString());
    }

    # Paginator::resolveCurrentPage($pageName): the request's page input
    # when it is an integer of at least 1, otherwise 1.
    frame resolveCurrentPage(req: *Request, pageName: string) ret int {
        local input: *JsonValue = requestInput(req);
        local value: *JsonValue = input.get(pageName);
        local page: int = 1;
        if ((value != nullptr) && phpFilterInt(value)) {
            local text: StringBuilder = StringBuilder.new(16);
            phpAppendString(&text, value);
            local parsed: long = 0;
            local raw: string = text.toString();
            local negative: bool = false;
            local at: int = 0;
            loop ((raw[at] == ' ') || (raw[at] == '\t') || (raw[at] == '\n') || (raw[at] == '\r')) {
                at = at + 1;
            }
            if ((raw[at] == '-') || (raw[at] == '+')) {
                negative = raw[at] == '-';
                at = at + 1;
            }
            loop ((raw[at] >= '0') && (raw[at] <= '9') && (parsed < 2147483648)) {
                parsed = (parsed * 10) + cast<long>(raw[at] - '0');
                at = at + 1;
            }
            text.destroy();
            if (!negative && (parsed >= 1) && (parsed <= 2147483647)) {
                page = cast<int>(parsed);
            }
        }
        input.destroy();
        return page;
    }

    frame destroy(this: *Paginator) {
        this.basePath.destroy();
        this.pageParameter.destroy();
        this.query.destroy();
        this.fragmentText.destroy();
    }

    # withPath($path) / setPath($path).
    frame withPath(this: *Paginator, path: string) ret *Paginator {
        this.basePath.destroy();
        this.basePath = String.new(path);
        return this;
    }

    # setPageName($name).
    frame setPageName(this: *Paginator, name: string) ret *Paginator {
        this.pageParameter.destroy();
        this.pageParameter = String.new(name);
        return this;
    }

    # appends($key, $value): a query parameter for every URL, except the
    # page name itself.
    frame appends(this: *Paginator, key: string, value: string) ret *Paginator {
        if (strcmp(key, this.pageParameter.data) != 0) {
            this.query.set(key, JsonValue.newString(value));
        }
        return this;
    }

    # withQueryString(): appends the request's query parameters as
    # $request->query() gives them after TrimStrings and
    # ConvertEmptyStringsToNull (empty values become null and drop out).
    frame withQueryString(this: *Paginator, req: *Request) ret *Paginator {
        local parsed: *JsonValue = requestQuery(req);
        loop (local i: int = 0; i < parsed.keys.len(); i = i + 1) {
            local key: string = parsed.keys.get(i);
            if (strcmp(key, this.pageParameter.data) != 0) {
                this.query.set(key, parsed.items.get(i).clone());
            }
        }
        parsed.destroy();
        return this;
    }

    # fragment($fragment): "#fragment" after every URL.
    frame fragment(this: *Paginator, text: string) ret *Paginator {
        this.fragmentText.destroy();
        this.fragmentText = String.new(text);
        return this;
    }

    # onEachSide($count): pages shown on each side of the current one.
    frame onEachSide(this: *Paginator, count: int) ret *Paginator {
        this.eachSide = count;
        return this;
    }

    # url($page): the path with the appended query and the page, then the
    # fragment. Pages below 1 become 1.
    frame url(this: *Paginator, page: int) ret String {
        local number: int = page;
        if (number <= 0) {
            number = 1;
        }
        local query: StringBuilder = StringBuilder.new(32);
        local queryOwner: *StringBuilder = &query;
        defer queryOwner.destroy();
        local pageText: StringBuilder = StringBuilder.new(12);
        local pageOwner: *StringBuilder = &pageText;
        defer pageOwner.destroy();
        pageText.appendInt(number);
        local pageValue: *JsonValue = JsonValue.newString(pageText.toString());
        loop (local i: int = 0; i < this.query.keys.len(); i = i + 1) {
            paginationQueryMember(&query, this.query.keys.get(i), this.query.items.get(i));
        }
        paginationQueryMember(&query, this.pageParameter.data, pageValue);
        pageValue.destroy();
        local out: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        out.append(this.basePath.data);
        local hasQuestion: bool = false;
        loop (local i: int = 0; this.basePath.data[i] != 0; i = i + 1) {
            if (this.basePath.data[i] == '?') {
                hasQuestion = true;
            }
        }
        if (hasQuestion) {
            out.appendChar('&');
        } else {
            out.appendChar('?');
        }
        out.append(query.toString());
        if (this.fragmentText.length > 0) {
            out.appendChar('#');
            out.append(this.fragmentText.data);
        }
        return String.new(out.toString());
    }

    frame urlValue(this: *Paginator, page: int) ret *JsonValue {
        local text: String = this.url(page);
        local value: *JsonValue = JsonValue.newString(text.data);
        text.destroy();
        return value;
    }

    frame link(this: *Paginator, page: int, current: int, label: string) ret *JsonValue {
        local item: *JsonValue = JsonValue.newObject();
        item.set("url", this.urlValue(page));
        if (label != nullptr) {
            item.setString("label", label);
            item.set("page", JsonValue.newNull());
        } else {
            local text: StringBuilder = StringBuilder.new(12);
            text.appendInt(page);
            item.setString("label", text.toString());
            text.destroy();
            item.set("page", JsonValue.newInt(cast<long>(page)));
        }
        item.set("active", JsonValue.newBool(page == current));
        return item;
    }

    frame pushRange(this: *Paginator, links: *JsonValue, first: int, last: int, current: int) {
        loop (local page: int = first; page <= last; page = page + 1) {
            links.push(this.link(page, current, nullptr));
        }
    }

    frame pushDots(links: *JsonValue) {
        local dots: *JsonValue = JsonValue.newObject();
        dots.set("url", JsonValue.newNull());
        dots.setString("label", "...");
        dots.set("active", JsonValue.newBool(false));
        links.push(dots);
    }

    # linkCollection(): Previous, the UrlWindow's pages with "..." between
    # its parts, then Next.
    frame links(this: *Paginator, current: int, lastPage: int, hasMore: bool) ret *JsonValue {
        local links: *JsonValue = JsonValue.newArray();
        local previous: *JsonValue = JsonValue.newObject();
        if (current > 1) {
            previous.set("url", this.urlValue(current - 1));
        } else {
            previous.set("url", JsonValue.newNull());
        }
        previous.setString("label", "&laquo; Previous");
        if (current > 1) {
            previous.set("page", JsonValue.newInt(cast<long>(current - 1)));
        } else {
            previous.set("page", JsonValue.newNull());
        }
        previous.set("active", JsonValue.newBool(false));
        links.push(previous);
        local side: int = this.eachSide;
        local window: int = side + 4;
        if (lastPage < ((side * 2) + 8)) {
            this.pushRange(links, 1, lastPage, current);
        } else if (current <= window) {
            this.pushRange(links, 1, window + side, current);
            Paginator.pushDots(links);
            this.pushRange(links, lastPage - 1, lastPage, current);
        } else if (current > (lastPage - window)) {
            this.pushRange(links, 1, 2, current);
            Paginator.pushDots(links);
            this.pushRange(links, lastPage - (window + (side - 1)), lastPage, current);
        } else {
            this.pushRange(links, 1, 2, current);
            Paginator.pushDots(links);
            this.pushRange(links, current - side, current + side, current);
            Paginator.pushDots(links);
            this.pushRange(links, lastPage - 1, lastPage, current);
        }
        local next: *JsonValue = JsonValue.newObject();
        if (hasMore) {
            next.set("url", this.urlValue(current + 1));
        } else {
            next.set("url", JsonValue.newNull());
        }
        next.setString("label", "Next &raquo;");
        if (hasMore) {
            next.set("page", JsonValue.newInt(cast<long>(current + 1)));
        } else {
            next.set("page", JsonValue.newNull());
        }
        next.set("active", JsonValue.newBool(false));
        links.push(next);
        return links;
    }

    # toArray() of the paginator for `page`: LengthAwarePaginator's keys
    # for paginate() results, Paginator's for simplePaginate(). Each item
    # is encoded with JSON.stringify<T>. The caller destroys the value.
    frame toArray<T>(this: *Paginator, page: *ModelPage<T>) ret *JsonValue {
        local result: *JsonValue = JsonValue.newObject();
        local current: int = page.page;
        local count: int = page.items.len();
        local data: *JsonValue = JsonValue.newArray();
        loop (local i: int = 0; i < count; i = i + 1) {
            local encoded: String = JSON.stringify<T>(page.items.getRef(i));
            local item: *JsonValue = Json.parse(encoded.data);
            encoded.destroy();
            if (item == nullptr) {
                item = JsonValue.newNull();
            }
            data.push(item);
        }
        local fromValue: *JsonValue = JsonValue.newNull();
        local to: *JsonValue = JsonValue.newNull();
        if (count > 0) {
            local first: long = (cast<long>(current - 1) * cast<long>(page.perPage)) + 1;
            fromValue.destroy();
            to.destroy();
            fromValue = JsonValue.newInt(first);
            to = JsonValue.newInt((first + cast<long>(count)) - 1);
        }
        local previous: *JsonValue = JsonValue.newNull();
        if (current > 1) {
            previous.destroy();
            previous = this.urlValue(current - 1);
        }
        local next: *JsonValue = JsonValue.newNull();
        local hasMore: bool = page.hasMore;
        if (page.total >= 0) {
            hasMore = current < page.lastPage;
        }
        if (hasMore) {
            next.destroy();
            next = this.urlValue(current + 1);
        }
        result.set("current_page", JsonValue.newInt(cast<long>(current)));
        if (page.total < 0) {
            result.set("current_page_url", this.urlValue(current));
        }
        result.set("data", data);
        result.set("first_page_url", this.urlValue(1));
        result.set("from", fromValue);
        if (page.total >= 0) {
            result.set("last_page", JsonValue.newInt(cast<long>(page.lastPage)));
            result.set("last_page_url", this.urlValue(page.lastPage));
            result.set("links", this.links(current, page.lastPage, hasMore));
        }
        result.set("next_page_url", next);
        result.setString("path", this.basePath.data);
        result.set("per_page", JsonValue.newInt(cast<long>(page.perPage)));
        result.set("prev_page_url", previous);
        result.set("to", to);
        if (page.total >= 0) {
            result.set("total", JsonValue.newInt(page.total));
        }
        return result;
    }

    # toJson() as a JsonResponse sends it (escaped slashes and Unicode).
    frame toJson<T>(this: *Paginator, page: *ModelPage<T>) ret String {
        local value: *JsonValue = this.toArray<T>(page);
        local out: StringBuilder = StringBuilder.new(256);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        phpJsonWrite(&out, value);
        value.destroy();
        return String.new(out.toString());
    }
}
