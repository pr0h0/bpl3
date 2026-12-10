# Laravel's route:list: the registered routes, sorted and filtered, as
# dotted terminal lines or JSON.

import [Console] from "./console.bpl";
import [Routes], [RouteInfo], [RouteMethods] from "./routes.bpl";
import [HttpMethod], httpMethodName from "bpl-express";
import [Array] from "std/array.bpl";
import [Env] from "std/env.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import atoi, printf, strcmp, strlen, strncmp from "std/c.bpl";

extern strstr(haystack: string, needle: string) ret string;

export [RouteCommands];

# One listed route. The strings are owned by the row.
struct RouteRow {
    order: int,
    method: String,
    uri: String,
    name: String,
    middleware: Array<String>,

    frame destroy(this: *RouteRow) {
        this.method.destroy();
        this.uri.destroy();
        this.name.destroy();
        loop (local i: int = 0; i < this.middleware.len(); i = i + 1) {
            this.middleware.getRef(i).destroy();
        }
        this.middleware.destroy();
    }
}

# PHP's json_encode string escaping, including "\/".
frame appendJsonString(out: *StringBuilder, text: string) {
    if (text == nullptr) {
        out.append("null");
        return;
    }
    local digits: string = "0123456789abcdef";
    out.appendChar('"');
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local c: char = text[i];
        if (c == '"') {
            out.append("\\\"");
        } else if (c == '\\') {
            out.append("\\\\");
        } else if (c == '/') {
            out.append("\\/");
        } else if (c == '\n') {
            out.append("\\n");
        } else if (c == '\t') {
            out.append("\\t");
        } else if (c == '\r') {
            out.append("\\r");
        } else if (cast<int>(cast<u8>(c)) < 32) {
            local byte: int = cast<int>(cast<u8>(c));
            out.append("\\u00");
            out.appendChar(digits[byte >> 4]);
            out.appendChar(digits[byte & 15]);
        } else {
            out.appendChar(c);
        }
    }
    out.appendChar('"');
}

frame repeatChar(out: *StringBuilder, c: char, count: int) {
    loop (local i: int = 0; i < count; i = i + 1) {
        out.appendChar(c);
    }
}

# The value of "--option=value" when `argument` is that option, else null.
frame optionValue(argument: string, option: string) ret string {
    local length: long = strlen(option);
    if ((strncmp(argument, option, length) == 0) && (argument[length] == '=')) {
        return cast<string>(&argument[length + 1]);
    }
    return nullptr;
}

# Registers `route:list` for a borrowed route registry.
struct RouteCommands {
    routes: *Routes,

    frame new(routes: *Routes) ret RouteCommands {
        if (routes == nullptr) {
            throw "Missing route registry";
        }
        return RouteCommands { routes: routes };
    }

    frame register(this: *RouteCommands, console: *Console) {
        console.register("route:list", "List all registered routes [--method=] [--name=] [--path=] [--except-path=] [--sort=] [--reverse] [--json]", this.list);
    }

    # The route's methods joined with "|", HEAD after GET as Laravel lists
    # it.
    frame methodsOf(info: RouteInfo) ret String {
        local out: StringBuilder = StringBuilder.new(32);
        local known: HttpMethod[8] = RouteMethods.known();
        loop (local i: int = 0; i < 8; i = i + 1) {
            local listed: bool = info.methods.includes(known[i]) || ((known[i] == HttpMethod.HEAD) && info.methods.includes(HttpMethod.GET));
            if (listed) {
                if (out.len() > 0) {
                    out.appendChar('|');
                }
                out.append(httpMethodName(known[i]));
            }
        }
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # Route::uri(): the pattern without its leading slash, "/" for the root.
    frame uriOf(pattern: string) ret String {
        if ((pattern[0] == '/') && (pattern[1] != 0)) {
            return String.new(&pattern[1]);
        }
        return String.new(pattern);
    }

    frame compare(left: *RouteRow, right: *RouteRow, column: string) ret int {
        local order: int = left.order - right.order;
        if (strcmp(column, "precedence") == 0) {
            return order;
        }
        local result: int = 0;
        if (strcmp(column, "method") == 0) {
            result = strcmp(left.method.data, right.method.data);
        } else if ((strcmp(column, "name") == 0) || (strcmp(column, "action") == 0)) {
            result = strcmp(left.name.data, right.name.data);
        } else if (strcmp(column, "uri") == 0) {
            result = strcmp(left.uri.data, right.uri.data);
        }
        if (result == 0) {
            return order;
        }
        return result;
    }

    # route:list [--method=] [--name=] [--path=] [--except-path=a,b]
    # [--sort=precedence|method|uri|name|action] [--reverse|-r] [--json].
    # Filters match substrings, as Laravel's. Exit codes: 0 when routes are
    # listed, 1 when none are (Laravel's error messages), 2 for usage
    # errors.
    frame list(this: *RouteCommands, argc: int, argv: *string) ret int {
        local method: string = nullptr;
        local name: string = nullptr;
        local path: string = nullptr;
        local exceptPath: string = nullptr;
        local sort: string = "uri";
        local reverse: bool = false;
        local json: bool = false;
        loop (local i: int = 0; i < argc; i = i + 1) {
            local argument: string = argv[i];
            if (optionValue(argument, "--method") != nullptr) {
                method = optionValue(argument, "--method");
            } else if (optionValue(argument, "--name") != nullptr) {
                name = optionValue(argument, "--name");
            } else if (optionValue(argument, "--path") != nullptr) {
                path = optionValue(argument, "--path");
            } else if (optionValue(argument, "--except-path") != nullptr) {
                exceptPath = optionValue(argument, "--except-path");
            } else if (optionValue(argument, "--sort") != nullptr) {
                sort = optionValue(argument, "--sort");
            } else if ((strcmp(argument, "--reverse") == 0) || (strcmp(argument, "-r") == 0)) {
                reverse = true;
            } else if (strcmp(argument, "--json") == 0) {
                json = true;
            } else {
                printf("Usage: route:list [--method=] [--name=] [--path=] [--except-path=] [--sort=] [--reverse] [--json]\n");
                return 2;
            }
        }
        if (this.routes.count() == 0) {
            printf("\n   ERROR  Your application doesn't have any routes.\n\n");
            return 1;
        }
        local upper: StringBuilder = StringBuilder.new(16);
        local upperOwner: *StringBuilder = &upper;
        defer upperOwner.destroy();
        if (method != nullptr) {
            loop (local i: int = 0; method[i] != 0; i = i + 1) {
                local c: char = method[i];
                if ((c >= 'a') && (c <= 'z')) {
                    c = c - cast<char>(32);
                }
                upper.appendChar(c);
            }
        }
        local rows: Array<RouteRow> = Array<RouteRow>.new(this.routes.count());
        local rowsOwner: *Array<RouteRow> = &rows;
        defer {
            loop (local i: int = 0; i < rowsOwner.len(); i = i + 1) {
                rowsOwner.getRef(i).destroy();
            }
            rowsOwner.destroy();
        }
        loop (local i: int = 0; i < this.routes.count(); i = i + 1) {
            local info: RouteInfo = this.routes.info(i);
            local row: RouteRow = RouteRow { order: i, method: RouteCommands.methodsOf(info), uri: RouteCommands.uriOf(info.pattern), name: String.new(info.name), middleware: Array<String>.new(0) };
            local keep: bool = ((name == nullptr) || (strstr(row.name.data, name) != nullptr)) && ((path == nullptr) || (strstr(row.uri.data, path) != nullptr)) && ((method == nullptr) || (strstr(row.method.data, upper.toString()) != nullptr));
            if (keep && (exceptPath != nullptr)) {
                local part: StringBuilder = StringBuilder.new(16);
                loop (local c: int = 0; ; c = c + 1) {
                    if ((exceptPath[c] == ',') || (exceptPath[c] == 0)) {
                        if ((part.len() > 0) && (strstr(row.uri.data, part.toString()) != nullptr)) {
                            keep = false;
                        }
                        part.clear();
                        if (exceptPath[c] == 0) {
                            break;
                        }
                    } else {
                        part.appendChar(exceptPath[c]);
                    }
                }
                part.destroy();
            }
            if (!keep) {
                row.destroy();
                continue;
            }
            this.routes.middlewareNames(i, &row.middleware);
            rows.push(row);
        }
        # A stable insertion sort on the sort column.
        loop (local i: int = 1; i < rows.len(); i = i + 1) {
            local j: int = i;
            loop ((j > 0) && (RouteCommands.compare(rows.getRef(j - 1), rows.getRef(j), sort) > 0)) {
                local swap: RouteRow = rows.get(j - 1);
                rows.set(j - 1, rows.get(j));
                rows.set(j, swap);
                j = j - 1;
            }
        }
        if (reverse) {
            loop (local i: int = 0; i < (rows.len() / 2); i = i + 1) {
                local swap: RouteRow = rows.get(i);
                rows.set(i, rows.get(rows.len() - 1 - i));
                rows.set(rows.len() - 1 - i, swap);
            }
        }
        if (rows.len() == 0) {
            printf("\n   ERROR  Your application doesn't have any routes matching the given criteria.\n\n");
            return 1;
        }
        if (json) {
            this.printJson(&rows);
        } else {
            this.printLines(&rows);
        }
        return 0;
    }

    frame printJson(this: *RouteCommands, rows: *Array<RouteRow>) {
        local out: StringBuilder = StringBuilder.new(256);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        out.appendChar('[');
        loop (local i: int = 0; i < rows.len(); i = i + 1) {
            local row: *RouteRow = rows.getRef(i);
            if (i > 0) {
                out.appendChar(',');
            }
            out.append("{\"domain\":null,\"method\":");
            appendJsonString(&out, row.method.data);
            out.append(",\"uri\":");
            appendJsonString(&out, row.uri.data);
            out.append(",\"name\":");
            # Route::getName() is null for an unnamed route.
            if (row.name.length == 0) {
                out.append("null");
            } else {
                appendJsonString(&out, row.name.data);
            }
            out.append(",\"action\":\"Closure\",\"middleware\":[");
            loop (local m: int = 0; m < row.middleware.len(); m = m + 1) {
                if (m > 0) {
                    out.appendChar(',');
                }
                appendJsonString(&out, row.middleware.getRef(m).data);
            }
            out.append("]}");
        }
        out.appendChar(']');
        printf("%s\n", out.toString());
    }

    # Laravel's forCli: method, padding, URI, dots to the terminal width
    # (COLUMNS, else 80), then the route name; every-verb routes show ANY.
    frame printLines(this: *RouteCommands, rows: *Array<RouteRow>) {
        local width: int = 80;
        local columns: string = Env.get("COLUMNS");
        if ((columns != nullptr) && (atoi(columns) > 0)) {
            width = atoi(columns);
        }
        local any: string = "GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|QUERY";
        local widest: int = 0;
        loop (local i: int = 0; i < rows.len(); i = i + 1) {
            local label: string = rows.getRef(i).method.data;
            if (strcmp(label, any) == 0) {
                label = "ANY";
            }
            local length: int = cast<int>(strlen(label));
            if (length > widest) {
                widest = length;
            }
        }
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        out.appendChar('\n');
        loop (local i: int = 0; i < rows.len(); i = i + 1) {
            local row: *RouteRow = rows.getRef(i);
            local label: string = row.method.data;
            if (strcmp(label, any) == 0) {
                label = "ANY";
            }
            local methodLength: int = cast<int>(strlen(label));
            local spaces: int = (widest + 6) - methodLength;
            if (spaces < 0) {
                spaces = 0;
            }
            local action: string = row.name.data;
            local actionLength: int = cast<int>(strlen(action));
            local extra: int = 0;
            if (actionLength > 0) {
                extra = 1;
            }
            local dots: int = width - (methodLength + spaces + cast<int>(row.uri.length) + actionLength) - 6 - extra;
            out.append("  ");
            out.append(label);
            out.appendChar(' ');
            repeatChar(&out, ' ', spaces);
            out.append(row.uri.data);
            if (dots > 0) {
                out.appendChar(' ');
                repeatChar(&out, '.', dots);
            }
            out.appendChar(' ');
            out.append(action);
            out.appendChar('\n');
        }
        out.appendChar('\n');
        local count: StringBuilder = StringBuilder.new(32);
        count.append("Showing [");
        count.appendInt(rows.len());
        count.append("] routes");
        repeatChar(&out, ' ', width - count.len() - 2);
        out.append(count.toString());
        count.destroy();
        out.append("\n\n");
        printf("%s", out.toString());
    }
}
