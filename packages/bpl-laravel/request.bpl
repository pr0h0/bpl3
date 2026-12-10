# Laravel's request inspection (Illuminate\Http\Request over Symfony's
# Request) and the TrustProxies middleware: the client IP chain, scheme,
# host and port, URLs, path segments, content negotiation flags and the
# bearer token, honoring X-Forwarded-* headers only from trusted proxies.

import [Request] from "bpl-express";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strlen, strncmp from "std/c.bpl";

extern strncasecmp(left: string, right: string, length: ulong) ret int;
extern strcasecmp(left: string, right: string) ret int;

export [RequestInfo];
export [TrustProxies];

# Symfony's Request::HEADER_* bits.
global REQUEST_HEADER_X_FORWARDED_FOR: int = 2;
global REQUEST_HEADER_X_FORWARDED_HOST: int = 4;
global REQUEST_HEADER_X_FORWARDED_PROTO: int = 8;
global REQUEST_HEADER_X_FORWARDED_PORT: int = 16;
global REQUEST_HEADER_X_FORWARDED_PREFIX: int = 32;

# The trusted proxies ("*", "**", REMOTE_ADDR, PRIVATE_SUBNETS, addresses
# and CIDR ranges, comma-separated) and the trusted header set.
global TRUSTED_PROXIES: String;
global TRUSTED_PROXIES_SET: bool = false;
global TRUSTED_HEADER_SET: int = 62;

global REQUEST_HOST_ERROR: char[320];
global REQUEST_PRIVATE_SUBNETS: string = "127.0.0.0/8,10.0.0.0/8,192.168.0.0/16,172.16.0.0/12,169.254.0.0/16,0.0.0.0/8,240.0.0.0/4,::1/128,fc00::/7,fe80::/10,::ffff:0:0/96,::/128";

frame requestIsDigit(ch: char) ret bool {
    return (ch >= '0') && (ch <= '9');
}

frame requestHexValue(ch: char) ret int {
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

# FILTER_VALIDATE_IP's IPv4 form: four decimal octets without leading
# zeros. Writes the four bytes.
frame requestParseIpv4(text: string, length: int, out: *u8) ret bool {
    local at: int = 0;
    loop (local part: int = 0; part < 4; part = part + 1) {
        if (part > 0) {
            if ((at >= length) || (text[at] != '.')) {
                return false;
            }
            at = at + 1;
        }
        local start: int = at;
        local value: int = 0;
        loop ((at < length) && requestIsDigit(text[at]) && ((at - start) < 4)) {
            value = (value * 10) + cast<int>(text[at] - '0');
            at = at + 1;
        }
        local digits: int = at - start;
        if ((digits == 0) || (digits > 3) || (value > 255) || ((digits > 1) && (text[start] == '0'))) {
            return false;
        }
        out[part] = cast<u8>(value);
    }
    return at == length;
}

# An IPv6 address (with "::" and an optional trailing IPv4 part) as 16
# bytes.
frame requestParseIpv6(text: string, length: int, out: *u8) ret bool {
    local groups: int[8];
    local count: int = 0;
    local gap: int = -1;
    local at: int = 0;
    if ((length >= 2) && (text[0] == ':') && (text[1] == ':')) {
        gap = 0;
        at = 2;
        if (at == length) {
            loop (local i: int = 0; i < 16; i = i + 1) {
                out[i] = 0;
            }
            return true;
        }
    } else if ((length > 0) && (text[0] == ':')) {
        return false;
    }
    loop (at < length) {
        # A trailing dotted IPv4 part fills the last two groups.
        local dotted: bool = false;
        loop (local scan: int = at; (scan < length) && (text[scan] != ':'); scan = scan + 1) {
            if (text[scan] == '.') {
                dotted = true;
            }
        }
        if (dotted) {
            local four: u8[4];
            if ((count > 6) || !requestParseIpv4(cast<string>(cast<*u8>(text) + at), length - at, &four[0])) {
                return false;
            }
            groups[count] = (cast<int>(four[0]) << 8) | cast<int>(four[1]);
            groups[count + 1] = (cast<int>(four[2]) << 8) | cast<int>(four[3]);
            count = count + 2;
            at = length;
            break;
        }
        local value: int = 0;
        local digits: int = 0;
        loop ((at < length) && (requestHexValue(text[at]) >= 0)) {
            value = (value * 16) + requestHexValue(text[at]);
            digits = digits + 1;
            at = at + 1;
        }
        if ((digits == 0) || (digits > 4) || (count >= 8)) {
            return false;
        }
        groups[count] = value;
        count = count + 1;
        if (at == length) {
            break;
        }
        if (text[at] != ':') {
            return false;
        }
        at = at + 1;
        if ((at < length) && (text[at] == ':')) {
            if (gap >= 0) {
                return false;
            }
            gap = count;
            at = at + 1;
            if (at == length) {
                break;
            }
        } else if (at == length) {
            return false;
        }
    }
    if (((gap < 0) && (count != 8)) || ((gap >= 0) && (count > 7))) {
        return false;
    }
    local full: int[8];
    local missing: int = 8 - count;
    local target: int = 0;
    loop (local i: int = 0; i < count; i = i + 1) {
        if (i == gap) {
            loop (local z: int = 0; z < missing; z = z + 1) {
                full[target] = 0;
                target = target + 1;
            }
        }
        full[target] = groups[i];
        target = target + 1;
    }
    if (gap == count) {
        loop (local z: int = 0; z < missing; z = z + 1) {
            full[target] = 0;
            target = target + 1;
        }
    }
    loop (local i: int = 0; i < 8; i = i + 1) {
        out[i * 2] = cast<u8>(full[i] >> 8);
        out[(i * 2) + 1] = cast<u8>(full[i] & 255);
    }
    return true;
}

# Parses an address as 4 (IPv4) or 16 (IPv6) bytes; returns the byte
# count or 0.
frame requestParseIp(text: string, length: int, out: *u8) ret int {
    if (requestParseIpv4(text, length, out)) {
        return 4;
    }
    if (requestParseIpv6(text, length, out)) {
        return 16;
    }
    return 0;
}

# IpUtils::checkIp for one entry: an address or CIDR of the same family.
frame requestMatchesEntry(ip: *u8, size: int, entry: string, length: int) ret bool {
    local slash: int = -1;
    loop (local i: int = 0; i < length; i = i + 1) {
        if (entry[i] == '/') {
            slash = i;
        }
    }
    local addressLength: int = length;
    local bits: int = size * 8;
    if (slash >= 0) {
        addressLength = slash;
        if (slash == (length - 1)) {
            return false;
        }
        bits = 0;
        loop (local i: int = slash + 1; i < length; i = i + 1) {
            if (!requestIsDigit(entry[i]) || (bits > 1000)) {
                return false;
            }
            bits = (bits * 10) + cast<int>(entry[i] - '0');
        }
        if (bits > (size * 8)) {
            return false;
        }
    }
    local network: u8[16];
    if (requestParseIp(entry, addressLength, &network[0]) != size) {
        return false;
    }
    loop (local i: int = 0; i < size; i = i + 1) {
        local keep: int = bits - (i * 8);
        if (keep <= 0) {
            return true;
        }
        local mask: int = 255;
        if (keep < 8) {
            mask = (255 << (8 - keep)) & 255;
        }
        if ((cast<int>(ip[i]) & mask) != (cast<int>(network[i]) & mask)) {
            return false;
        }
    }
    return true;
}

# Whether `address` is in the comma-separated `list` of addresses and
# ranges. `remote` stands in for "*" and REMOTE_ADDR.
frame requestInList(address: string, length: int, list: string, remote: string) ret bool {
    local bytes: u8[16];
    local size: int = requestParseIp(address, length, &bytes[0]);
    if ((size == 0) || (list == nullptr)) {
        return false;
    }
    local start: int = 0;
    loop (local i: int = 0; ; i = i + 1) {
        if ((list[i] == ',') || (list[i] == 0)) {
            local first: int = start;
            local to: int = i;
            loop ((first < to) && (list[first] == ' ')) {
                first = first + 1;
            }
            loop ((to > first) && (list[to - 1] == ' ')) {
                to = to - 1;
            }
            local entry: string = cast<string>(cast<*u8>(list) + first);
            local entryLength: int = to - first;
            if (entryLength > 0) {
                if (((entryLength == 1) && (entry[0] == '*')) || ((entryLength == 11) && (strncmp(entry, "REMOTE_ADDR", 11) == 0))) {
                    if ((remote != nullptr) && (cast<int>(strlen(remote)) == length) && (strncmp(remote, address, cast<ulong>(length)) == 0)) {
                        return true;
                    }
                } else if ((entryLength == 2) && (entry[0] == '*') && (entry[1] == '*')) {
                    return true;
                } else if ((entryLength == 15) && (strncmp(entry, "PRIVATE_SUBNETS", 15) == 0)) {
                    if (requestInList(address, length, REQUEST_PRIVATE_SUBNETS, nullptr)) {
                        return true;
                    }
                } else if (requestMatchesEntry(&bytes[0], size, entry, entryLength)) {
                    return true;
                }
            }
            start = i + 1;
            if (list[i] == 0) {
                break;
            }
        }
    }
    return false;
}

frame requestHeaderName(kind: int) ret string {
    if (kind == REQUEST_HEADER_X_FORWARDED_FOR) {
        return "x-forwarded-for";
    }
    if (kind == REQUEST_HEADER_X_FORWARDED_HOST) {
        return "x-forwarded-host";
    }
    if (kind == REQUEST_HEADER_X_FORWARDED_PROTO) {
        return "x-forwarded-proto";
    }
    if (kind == REQUEST_HEADER_X_FORWARDED_PORT) {
        return "x-forwarded-port";
    }
    return "x-forwarded-prefix";
}

# getTrustedValues for a non-address header: the first comma-separated
# value, trimmed, or false when the header is untrusted or absent.
frame requestTrustedFirst(req: *Request, kind: int, out: *StringBuilder) ret bool {
    if (((TRUSTED_HEADER_SET & kind) == 0) || !RequestInfo.isFromTrustedProxy(req)) {
        return false;
    }
    local value: string = req.header(requestHeaderName(kind)).unwrapOr(nullptr);
    if (value == nullptr) {
        return false;
    }
    local first: int = 0;
    loop ((value[first] == ' ') || (value[first] == '\t')) {
        first = first + 1;
    }
    local to: int = first;
    loop ((value[to] != 0) && (value[to] != ',')) {
        to = to + 1;
    }
    loop ((to > first) && ((value[to - 1] == ' ') || (value[to - 1] == '\t'))) {
        to = to - 1;
    }
    loop (local i: int = first; i < to; i = i + 1) {
        out.appendChar(value[i]);
    }
    return true;
}

# rawurlencode.
frame requestRawEncode(text: string, length: int, out: *StringBuilder) {
    local digits: string = "0123456789ABCDEF";
    loop (local i: int = 0; i < length; i = i + 1) {
        local ch: char = text[i];
        if (((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || requestIsDigit(ch) || (ch == '-') || (ch == '_') || (ch == '.') || (ch == '~')) {
            out.appendChar(ch);
        } else {
            local byte: int = cast<int>(cast<u8>(ch));
            out.appendChar('%');
            out.appendChar(digits[byte >> 4]);
            out.appendChar(digits[byte & 15]);
        }
    }
}

# urldecode (`plus` turns "+" into a space) or rawurldecode.
frame requestDecode(text: string, length: int, plus: bool, out: *StringBuilder) {
    local i: int = 0;
    loop (i < length) {
        local ch: char = text[i];
        if ((ch == '%') && ((i + 2) < length) && (requestHexValue(text[i + 1]) >= 0) && (requestHexValue(text[i + 2]) >= 0)) {
            out.appendChar(cast<char>((requestHexValue(text[i + 1]) * 16) + requestHexValue(text[i + 2])));
            i = i + 3;
        } else {
            if (plus && (ch == '+')) {
                out.appendChar(' ');
            } else {
                out.appendChar(ch);
            }
            i = i + 1;
        }
    }
}

struct RequestQueryPair {
    key: String,
    value: String,
}

frame requestNumericKey(key: string) ret bool {
    if ((key[0] == 0) || ((key[0] == '0') && (key[1] != 0))) {
        return false;
    }
    local i: int = 0;
    if (key[0] == '-') {
        i = 1;
        if ((key[1] == 0) || (key[1] == '0')) {
            return false;
        }
    }
    loop (key[i] != 0) {
        if (!requestIsDigit(key[i])) {
            return false;
        }
        i = i + 1;
    }
    return i < 19;
}

frame requestLongValue(key: string) ret long {
    local negative: bool = key[0] == '-';
    local i: int = 0;
    if (negative) {
        i = 1;
    }
    local value: long = 0;
    loop (key[i] != 0) {
        value = (value * 10) + cast<long>(key[i] - '0');
        i = i + 1;
    }
    if (negative) {
        return -value;
    }
    return value;
}

# ksort's order for PHP array keys: integer keys numerically, otherwise
# as strings.
frame requestKeyBefore(left: string, right: string) ret bool {
    local leftNumeric: bool = requestNumericKey(left);
    local rightNumeric: bool = requestNumericKey(right);
    if (leftNumeric && rightNumeric) {
        return requestLongValue(left) < requestLongValue(right);
    }
    return strcmp(left, right) < 0;
}

# Request::normalizeQueryString: the pairs decoded (the last of a repeated
# key wins, "k[]" keys are numbered), sorted by key, and re-encoded with
# rawurlencode. Bracketed keys sort as whole strings.
frame requestNormalizeQuery(query: string, length: int, out: *StringBuilder) {
    local pairs: Array<RequestQueryPair> = Array<RequestQueryPair>.new(4);
    local start: int = 0;
    loop (local i: int = 0; i <= length; i = i + 1) {
        if ((i == length) || (query[i] == '&')) {
            local part: string = cast<string>(cast<*u8>(query) + start);
            local partLength: int = i - start;
            local equals: int = -1;
            loop (local j: int = 0; j < partLength; j = j + 1) {
                if ((equals < 0) && (part[j] == '=')) {
                    equals = j;
                }
            }
            local keyLength: int = partLength;
            if (equals >= 0) {
                keyLength = equals;
            }
            local key: StringBuilder = StringBuilder.new(16);
            requestDecode(part, keyLength, true, &key);
            local keyStart: int = 0;
            local keyText: string = key.toString();
            loop (keyText[keyStart] == ' ') {
                keyStart = keyStart + 1;
            }
            if (keyText[keyStart] != 0) {
                local value: StringBuilder = StringBuilder.new(16);
                if (equals >= 0) {
                    requestDecode(cast<string>(cast<*u8>(part) + equals + 1), partLength - equals - 1, true, &value);
                }
                local name: string = cast<string>(cast<*u8>(keyText) + keyStart);
                # parse_str numbers "k[]" keys: k[0], k[1], ...
                local numbered: StringBuilder = StringBuilder.new(24);
                local nameLength: int = cast<int>(strlen(name));
                if ((nameLength > 2) && (name[nameLength - 2] == '[') && (name[nameLength - 1] == ']')) {
                    local next: int = 0;
                    loop (local p: int = 0; p < pairs.len(); p = p + 1) {
                        local existingKey: string = pairs.getRef(p).key.toString();
                        if ((strncmp(existingKey, name, cast<ulong>(nameLength - 1)) == 0) && requestIsDigit(existingKey[nameLength - 1])) {
                            next = next + 1;
                        }
                    }
                    loop (local c: int = 0; c < (nameLength - 1); c = c + 1) {
                        numbered.appendChar(name[c]);
                    }
                    numbered.appendInt(next);
                    numbered.appendChar(']');
                    name = numbered.toString();
                }
                local replaced: bool = false;
                loop (local p: int = 0; p < pairs.len(); p = p + 1) {
                    local existing: *RequestQueryPair = pairs.getRef(p);
                    if (strcmp(existing.key.toString(), name) == 0) {
                        existing.value.destroy();
                        existing.value = String.new(value.toString());
                        replaced = true;
                    }
                }
                if (!replaced) {
                    pairs.push(RequestQueryPair { key: String.new(name), value: String.new(value.toString()) });
                }
                value.destroy();
                numbered.destroy();
            }
            key.destroy();
            start = i + 1;
        }
    }
    # Insertion sort keeps equal keys stable.
    loop (local i: int = 1; i < pairs.len(); i = i + 1) {
        local j: int = i;
        loop ((j > 0) && requestKeyBefore(pairs.getRef(j).key.toString(), pairs.getRef(j - 1).key.toString())) {
            local held: RequestQueryPair = pairs.get(j);
            pairs.set(j, pairs.get(j - 1));
            pairs.set(j - 1, held);
            j = j - 1;
        }
    }
    loop (local i: int = 0; i < pairs.len(); i = i + 1) {
        local pair: *RequestQueryPair = pairs.getRef(i);
        if (i > 0) {
            out.appendChar('&');
        }
        requestRawEncode(pair.key.toString(), pair.key.length, out);
        out.appendChar('=');
        requestRawEncode(pair.value.toString(), pair.value.length, out);
        pair.key.destroy();
        pair.value.destroy();
    }
    pairs.destroy();
}

# Str::is with `*` as the only wildcard.
frame requestWildcard(pattern: string, value: string) ret bool {
    local p: int = 0;
    local v: int = 0;
    local star: int = -1;
    local resume: int = 0;
    loop (value[v] != 0) {
        if ((pattern[p] != 0) && (pattern[p] != '*') && (pattern[p] == value[v])) {
            p = p + 1;
            v = v + 1;
        } else if (pattern[p] == '*') {
            star = p;
            resume = v;
            p = p + 1;
        } else if (star >= 0) {
            p = star + 1;
            resume = resume + 1;
            v = resume;
        } else {
            return false;
        }
    }
    loop (pattern[p] == '*') {
        p = p + 1;
    }
    return pattern[p] == 0;
}

frame requestContainsJson(text: string) ret bool {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if (((text[i] == '/') || (text[i] == '+')) && (strncasecmp(cast<string>(cast<*u8>(text) + i + 1), "json", 4) == 0)) {
            return true;
        }
    }
    return false;
}

# Request::getAcceptableContentTypes()[0]: the Accept item with the
# highest quality (the first among equals), or empty.
frame requestFirstAcceptable(req: *Request, out: *StringBuilder) {
    local accept: string = req.header("accept").unwrapOr("");
    local best: float = -1.0;
    local start: int = 0;
    loop (local i: int = 0; ; i = i + 1) {
        if ((accept[i] == ',') || (accept[i] == 0)) {
            local first: int = start;
            loop ((first < i) && (accept[first] == ' ')) {
                first = first + 1;
            }
            local valueEnd: int = first;
            loop ((valueEnd < i) && (accept[valueEnd] != ';')) {
                valueEnd = valueEnd + 1;
            }
            local to: int = valueEnd;
            loop ((to > first) && (accept[to - 1] == ' ')) {
                to = to - 1;
            }
            local quality: float = 1.0;
            loop (local j: int = valueEnd; j < i; j = j + 1) {
                if ((accept[j] == ';') || (accept[j] == ' ')) {
                    continue;
                }
                if (((accept[j] == 'q') || (accept[j] == 'Q')) && (accept[j + 1] == '=')) {
                    quality = 0.0;
                    local scale: float = 0.0;
                    local k: int = j + 2;
                    loop ((k < i) && (requestIsDigit(accept[k]) || (accept[k] == '.'))) {
                        if (accept[k] == '.') {
                            scale = 1.0;
                        } else if (scale > 0.0) {
                            scale = scale / 10.0;
                            quality = quality + (scale * cast<float>(accept[k] - '0'));
                        } else {
                            quality = (quality * 10.0) + cast<float>(accept[k] - '0');
                        }
                        k = k + 1;
                    }
                    break;
                }
                loop ((j < i) && (accept[j] != ';')) {
                    j = j + 1;
                }
            }
            if ((to > first) && (quality > best)) {
                best = quality;
                out.clear();
                loop (local j: int = first; j < to; j = j + 1) {
                    out.appendChar(accept[j]);
                }
            }
            start = i + 1;
            if (accept[i] == 0) {
                break;
            }
        }
    }
}

# The trusted proxies, as TrustProxies configures them.
struct TrustProxies {
    # $middleware->trustProxies(at: ...): "*" trusts the connecting
    # address, "**" every address; otherwise addresses, CIDR ranges,
    # REMOTE_ADDR and PRIVATE_SUBNETS separated by commas.
    frame at(proxies: string) {
        if (TRUSTED_PROXIES_SET) {
            TRUSTED_PROXIES.destroy();
        }
        TRUSTED_PROXIES = String.new(proxies);
        TRUSTED_PROXIES_SET = (proxies != nullptr) && (proxies[0] != 0);
    }

    # $middleware->trustProxies(headers: ...): the Request::HEADER_X_*
    # bits trusted (FOR 2, HOST 4, PROTO 8, PORT 16, PREFIX 32; Laravel's
    # default is all of them, 62).
    frame withHeaders(headers: int) {
        TRUSTED_HEADER_SET = headers;
    }

    # No proxies trusted, Laravel's default.
    frame reset() {
        if (TRUSTED_PROXIES_SET) {
            TRUSTED_PROXIES.destroy();
        }
        TRUSTED_PROXIES_SET = false;
        TRUSTED_HEADER_SET = 62;
    }

    frame forFor() ret int {
        return REQUEST_HEADER_X_FORWARDED_FOR;
    }

    frame forHost() ret int {
        return REQUEST_HEADER_X_FORWARDED_HOST;
    }

    frame forProto() ret int {
        return REQUEST_HEADER_X_FORWARDED_PROTO;
    }

    frame forPort() ret int {
        return REQUEST_HEADER_X_FORWARDED_PORT;
    }

    frame forPrefix() ret int {
        return REQUEST_HEADER_X_FORWARDED_PREFIX;
    }
}

# Laravel's $request methods for a bpl-express Request.
struct RequestInfo {
    # isFromTrustedProxy: the connecting address is a trusted proxy.
    frame isFromTrustedProxy(req: *Request) ret bool {
        if (!TRUSTED_PROXIES_SET) {
            return false;
        }
        local remote: string = req.peerAddress();
        if (remote[0] == 0) {
            return false;
        }
        return requestInList(remote, cast<int>(strlen(remote)), TRUSTED_PROXIES.toString(), remote);
    }

    # getClientIps: the X-Forwarded-For chain first a trusted proxy, nearest
    # untrusted address first, without the trusted proxies; otherwise the
    # connecting address.
    frame ips(req: *Request) ret Array<String> {
        local result: Array<String> = Array<String>.new(2);
        local remote: string = req.peerAddress();
        local forwarded: string = nullptr;
        if (((TRUSTED_HEADER_SET & REQUEST_HEADER_X_FORWARDED_FOR) != 0) && RequestInfo.isFromTrustedProxy(req)) {
            forwarded = req.header("x-forwarded-for").unwrapOr(nullptr);
        }
        if (forwarded == nullptr) {
            result.push(String.new(remote));
            return result;
        }
        # normalizeAndFilterClientIps over the header's values plus the
        # connecting address.
        local chain: Array<String> = Array<String>.new(4);
        local start: int = 0;
        loop (local i: int = 0; ; i = i + 1) {
            if ((forwarded[i] == ',') || (forwarded[i] == 0)) {
                local first: int = start;
                local to: int = i;
                loop ((first < to) && ((forwarded[first] == ' ') || (forwarded[first] == '\t'))) {
                    first = first + 1;
                }
                loop ((to > first) && ((forwarded[to - 1] == ' ') || (forwarded[to - 1] == '\t'))) {
                    to = to - 1;
                }
                local item: StringBuilder = StringBuilder.new(48);
                loop (local j: int = first; j < to; j = j + 1) {
                    item.appendChar(forwarded[j]);
                }
                chain.push(String.new(item.toString()));
                item.destroy();
                start = i + 1;
                if (forwarded[i] == 0) {
                    break;
                }
            }
        }
        chain.push(String.new(remote));
        local kept: Array<String> = Array<String>.new(4);
        local firstTrusted: String = String.new(nullptr);
        loop (local i: int = 0; i < chain.len(); i = i + 1) {
            local raw: *String = chain.getRef(i);
            local text: string = raw.toString();
            local first: int = 0;
            local length: int = raw.length;
            local hasDot: bool = false;
            loop (local j: int = 1; j < length; j = j + 1) {
                if (text[j] == '.') {
                    hasDot = true;
                }
            }
            if (hasDot) {
                # Strip an IPv4 address's :port.
                loop (local j: int = 1; j < length; j = j + 1) {
                    if (text[j] == ':') {
                        length = j;
                        break;
                    }
                }
            } else if ((length > 0) && (text[0] == '[')) {
                # Strip an IPv6 address's brackets and :port.
                local close: int = 1;
                loop ((close < length) && (text[close] != ']')) {
                    close = close + 1;
                }
                first = 1;
                length = close - 1;
            }
            local address: string = cast<string>(cast<*u8>(text) + first);
            local bytes: u8[16];
            if ((length > 0) && (requestParseIp(address, length, &bytes[0]) > 0)) {
                local copy: StringBuilder = StringBuilder.new(48);
                loop (local j: int = 0; j < length; j = j + 1) {
                    copy.appendChar(address[j]);
                }
                if (requestInList(copy.toString(), length, TRUSTED_PROXIES.toString(), remote)) {
                    if (firstTrusted.data == nullptr) {
                        firstTrusted = String.new(copy.toString());
                    }
                } else {
                    kept.push(String.new(copy.toString()));
                }
                copy.destroy();
            }
            raw.destroy();
        }
        chain.destroy();
        if (kept.len() == 0) {
            result.push(firstTrusted);
        } else {
            firstTrusted.destroy();
            loop (local i: int = kept.len() - 1; i >= 0; i = i - 1) {
                result.push(kept.get(i));
            }
        }
        kept.destroy();
        return result;
    }

    # $request->ip(): the first of ips().
    frame ip(req: *Request) ret String {
        local all: Array<String> = RequestInfo.ips(req);
        local first: String = all.get(0);
        loop (local i: int = 1; i < all.len(); i = i + 1) {
            all.getRef(i).destroy();
        }
        all.destroy();
        return first;
    }

    # isSecure: X-Forwarded-Proto first a trusted proxy is https, on, ssl or
    # 1. Without one the request is plain HTTP.
    frame isSecure(req: *Request) ret bool {
        local proto: StringBuilder = StringBuilder.new(16);
        local secure: bool = false;
        if (requestTrustedFirst(req, REQUEST_HEADER_X_FORWARDED_PROTO, &proto)) {
            local value: string = proto.toString();
            secure = (strcasecmp(value, "https") == 0) || (strcasecmp(value, "on") == 0) || (strcasecmp(value, "ssl") == 0) || (strcmp(value, "1") == 0);
        }
        proto.destroy();
        return secure;
    }

    frame scheme(req: *Request) ret string {
        if (RequestInfo.isSecure(req)) {
            return "https";
        }
        return "http";
    }

    # getHost: the trusted X-Forwarded-Host or the Host header, lowercase,
    # without its port. Throws `Invalid Host "..."` for other characters.
    frame host(req: *Request) ret String {
        local raw: StringBuilder = StringBuilder.new(64);
        if (!requestTrustedFirst(req, REQUEST_HEADER_X_FORWARDED_HOST, &raw)) {
            raw.append(req.header("host").unwrapOr(""));
        }
        local text: string = raw.toString();
        local first: int = 0;
        local to: int = cast<int>(strlen(text));
        loop ((first < to) && ((text[first] == ' ') || (text[first] == '\t') || (text[first] == '\n') || (text[first] == '\r'))) {
            first = first + 1;
        }
        loop ((to > first) && ((text[to - 1] == ' ') || (text[to - 1] == '\t') || (text[to - 1] == '\n') || (text[to - 1] == '\r'))) {
            to = to - 1;
        }
        # preg_replace('/:\d+$/', '').
        local digitsFrom: int = to;
        loop ((digitsFrom > first) && requestIsDigit(text[digitsFrom - 1])) {
            digitsFrom = digitsFrom - 1;
        }
        if ((digitsFrom < to) && (digitsFrom > first) && (text[digitsFrom - 1] == ':')) {
            to = digitsFrom - 1;
        }
        local host: StringBuilder = StringBuilder.new(64);
        loop (local i: int = first; i < to; i = i + 1) {
            local ch: char = text[i];
            if ((ch >= 'A') && (ch <= 'Z')) {
                ch = cast<char>(ch + 32);
            }
            host.appendChar(ch);
        }
        raw.destroy();
        # '' === preg_replace('/(?:^\[)?[a-zA-Z0-9-:\]_]+\.?/', '', $host).
        local value: string = host.toString();
        local length: int = host.len();
        local at: int = 0;
        local valid: bool = true;
        if ((length > 0) && (value[0] == '[')) {
            at = 1;
        }
        loop ((at < length) && valid) {
            local run: int = 0;
            loop ((at < length) && (((value[at] >= 'a') && (value[at] <= 'z')) || requestIsDigit(value[at]) || (value[at] == '-') || (value[at] == ':') || (value[at] == ']') || (value[at] == '_'))) {
                at = at + 1;
                run = run + 1;
            }
            if (run == 0) {
                valid = false;
            } else if ((at < length) && (value[at] == '.')) {
                at = at + 1;
            }
        }
        if (!valid) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Invalid Host \"");
            message.append(value);
            message.append("\".");
            local text: string = message.toString();
            local n: int = 0;
            loop ((text[n] != 0) && (n < 319)) {
                REQUEST_HOST_ERROR[n] = text[n];
                n = n + 1;
            }
            REQUEST_HOST_ERROR[n] = 0;
            message.destroy();
            host.destroy();
            throw cast<string>(&REQUEST_HOST_ERROR[0]);
        }
        local result: String = String.new(value);
        host.destroy();
        return result;
    }

    # getPort: the trusted X-Forwarded-Port, the port of the trusted
    # X-Forwarded-Host or Host header, or the scheme's default.
    frame port(req: *Request) ret int {
        local source: StringBuilder = StringBuilder.new(64);
        local found: bool = requestTrustedFirst(req, REQUEST_HEADER_X_FORWARDED_PORT, &source);
        if (found) {
            local digits: StringBuilder = StringBuilder.new(64);
            digits.append("0.0.0.0:");
            digits.append(source.toString());
            source.destroy();
            source = digits;
        } else {
            found = requestTrustedFirst(req, REQUEST_HEADER_X_FORWARDED_HOST, &source);
        }
        if (!found) {
            source.append(req.header("host").unwrapOr(""));
        }
        local text: string = source.toString();
        local length: int = source.len();
        local colon: int = -1;
        if ((length > 0) && (text[0] == '[')) {
            local close: int = length - 1;
            loop ((close > 0) && (text[close] != ']')) {
                close = close - 1;
            }
            loop (local i: int = close; i < length; i = i + 1) {
                if (text[i] == ':') {
                    colon = i;
                    break;
                }
            }
        } else {
            loop (local i: int = 0; i < length; i = i + 1) {
                if (text[i] == ':') {
                    colon = i;
                }
            }
        }
        local port: int = -1;
        # (int) substr($host, $pos + 1) when that is not "" or "0".
        if ((colon >= 0) && ((colon + 1) < length) && !(((colon + 2) == length) && (text[colon + 1] == '0'))) {
            port = 0;
            local i: int = colon + 1;
            loop ((i < length) && requestIsDigit(text[i]) && (port < 100000000)) {
                port = (port * 10) + cast<int>(text[i] - '0');
                i = i + 1;
            }
        }
        source.destroy();
        if (port >= 0) {
            return port;
        }
        if (RequestInfo.isSecure(req)) {
            return 443;
        }
        return 80;
    }

    # getHttpHost: the host, with the port unless it is the scheme's
    # default.
    frame httpHost(req: *Request) ret String {
        local host: String = RequestInfo.host(req);
        local port: int = RequestInfo.port(req);
        local secure: bool = RequestInfo.isSecure(req);
        if ((!secure && (port == 80)) || (secure && (port == 443))) {
            return host;
        }
        local out: StringBuilder = StringBuilder.new(64);
        out.append(host.toString());
        out.appendChar(':');
        out.appendInt(port);
        host.destroy();
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    frame schemeAndHttpHost(req: *Request) ret String {
        local out: StringBuilder = StringBuilder.new(64);
        out.append(RequestInfo.scheme(req));
        out.append("://");
        local host: String = RequestInfo.httpHost(req);
        out.append(host.toString());
        host.destroy();
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # getBaseUrl: the trusted X-Forwarded-Prefix without trailing slashes.
    frame baseUrl(req: *Request) ret String {
        local prefix: StringBuilder = StringBuilder.new(32);
        requestTrustedFirst(req, REQUEST_HEADER_X_FORWARDED_PREFIX, &prefix);
        local text: string = prefix.toString();
        local length: int = prefix.len();
        loop ((length > 0) && (text[length - 1] == '/')) {
            length = length - 1;
        }
        local out: StringBuilder = StringBuilder.new(32);
        loop (local i: int = 0; i < length; i = i + 1) {
            out.appendChar(text[i]);
        }
        prefix.destroy();
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # The raw path of the request target, "/" when empty.
    frame pathInfo(req: *Request, out: *StringBuilder) {
        local target: string = req.target;
        if ((target == nullptr) || (target[0] != '/')) {
            out.appendChar('/');
            return;
        }
        loop (local i: int = 0; (target[i] != 0) && (target[i] != '?') && (target[i] != '#'); i = i + 1) {
            out.appendChar(target[i]);
        }
    }

    # getQueryString: the normalized query, or empty.
    frame queryString(req: *Request) ret String {
        local target: string = req.target;
        local out: StringBuilder = StringBuilder.new(64);
        if (target != nullptr) {
            local at: int = 0;
            loop ((target[at] != 0) && (target[at] != '?')) {
                at = at + 1;
            }
            if (target[at] == '?') {
                local query: string = cast<string>(cast<*u8>(target) + at + 1);
                local length: int = 0;
                loop ((query[length] != 0) && (query[length] != '#')) {
                    length = length + 1;
                }
                if (length > 0) {
                    requestNormalizeQuery(query, length, &out);
                }
            }
        }
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # $request->root(): the scheme, host and base URL.
    frame root(req: *Request) ret String {
        local out: StringBuilder = StringBuilder.new(96);
        local origin: String = RequestInfo.schemeAndHttpHost(req);
        out.append(origin.toString());
        origin.destroy();
        local base: String = RequestInfo.baseUrl(req);
        out.append(base.toString());
        base.destroy();
        local text: string = out.toString();
        local length: int = out.len();
        loop ((length > 0) && (text[length - 1] == '/')) {
            length = length - 1;
        }
        local trimmed: StringBuilder = StringBuilder.new(length + 1);
        loop (local i: int = 0; i < length; i = i + 1) {
            trimmed.appendChar(text[i]);
        }
        local result: String = String.new(trimmed.toString());
        trimmed.destroy();
        out.destroy();
        return result;
    }

    # $request->url(): the URL without the query string or a trailing
    # slash.
    frame url(req: *Request) ret String {
        local out: StringBuilder = StringBuilder.new(128);
        local origin: String = RequestInfo.schemeAndHttpHost(req);
        out.append(origin.toString());
        origin.destroy();
        local base: String = RequestInfo.baseUrl(req);
        out.append(base.toString());
        base.destroy();
        RequestInfo.pathInfo(req, &out);
        local text: string = out.toString();
        local length: int = out.len();
        loop ((length > 0) && (text[length - 1] == '/')) {
            length = length - 1;
        }
        local trimmed: StringBuilder = StringBuilder.new(length + 1);
        loop (local i: int = 0; i < length; i = i + 1) {
            trimmed.appendChar(text[i]);
        }
        local result: String = String.new(trimmed.toString());
        trimmed.destroy();
        out.destroy();
        return result;
    }

    # $request->fullUrl(): url() with the normalized query string.
    frame fullUrl(req: *Request) ret String {
        local url: String = RequestInfo.url(req);
        local query: String = RequestInfo.queryString(req);
        if (query.length == 0) {
            query.destroy();
            return url;
        }
        local out: StringBuilder = StringBuilder.new(128);
        out.append(url.toString());
        local path: StringBuilder = StringBuilder.new(32);
        local base: String = RequestInfo.baseUrl(req);
        path.append(base.toString());
        base.destroy();
        RequestInfo.pathInfo(req, &path);
        if (strcmp(path.toString(), "/") == 0) {
            out.append("/?");
        } else {
            out.appendChar('?');
        }
        path.destroy();
        out.append(query.toString());
        query.destroy();
        url.destroy();
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # $request->path(): the path without surrounding slashes, or "/".
    frame path(req: *Request) ret String {
        local info: StringBuilder = StringBuilder.new(64);
        RequestInfo.pathInfo(req, &info);
        local text: string = info.toString();
        local first: int = 0;
        local to: int = info.len();
        loop ((first < to) && (text[first] == '/')) {
            first = first + 1;
        }
        loop ((to > first) && (text[to - 1] == '/')) {
            to = to - 1;
        }
        local out: StringBuilder = StringBuilder.new(64);
        if (first == to) {
            out.appendChar('/');
        } else {
            loop (local i: int = first; i < to; i = i + 1) {
                out.appendChar(text[i]);
            }
        }
        info.destroy();
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # $request->decodedPath(): rawurldecode(path()).
    frame decodedPath(req: *Request) ret String {
        local path: String = RequestInfo.path(req);
        local out: StringBuilder = StringBuilder.new(64);
        requestDecode(path.toString(), path.length, false, &out);
        path.destroy();
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # $request->segments(): the non-empty segments of decodedPath().
    frame segments(req: *Request) ret Array<String> {
        local path: String = RequestInfo.decodedPath(req);
        local result: Array<String> = Array<String>.new(4);
        local text: string = path.toString();
        local part: StringBuilder = StringBuilder.new(32);
        loop (local i: int = 0; ; i = i + 1) {
            if ((text[i] == '/') || (text[i] == 0)) {
                if (part.len() > 0) {
                    result.push(String.new(part.toString()));
                }
                part.clear();
                if (text[i] == 0) {
                    break;
                }
            } else {
                part.appendChar(text[i]);
            }
        }
        part.destroy();
        path.destroy();
        return result;
    }

    # $request->segment($index, $default): the 1-based segment, or
    # `fallback`.
    frame segment(req: *Request, index: int, fallback: string) ret String {
        local all: Array<String> = RequestInfo.segments(req);
        local result: String = String.new(fallback);
        loop (local i: int = 0; i < all.len(); i = i + 1) {
            if (i == (index - 1)) {
                result.destroy();
                result = all.get(i);
            } else {
                all.getRef(i).destroy();
            }
        }
        all.destroy();
        return result;
    }

    # $request->is(...$patterns) (`is` is reserved in BPL): decodedPath() matches one of the
    # comma-separated patterns, where `*` is a wildcard.
    frame pathIs(req: *Request, patterns: string) ret bool {
        local path: String = RequestInfo.decodedPath(req);
        local matched: bool = RequestInfo.anyPattern(patterns, path.toString());
        path.destroy();
        return matched;
    }

    # $request->fullUrlIs(...$patterns) against fullUrl().
    frame fullUrlIs(req: *Request, patterns: string) ret bool {
        local url: String = RequestInfo.fullUrl(req);
        local matched: bool = RequestInfo.anyPattern(patterns, url.toString());
        url.destroy();
        return matched;
    }

    frame anyPattern(patterns: string, value: string) ret bool {
        local one: StringBuilder = StringBuilder.new(32);
        local matched: bool = false;
        loop (local i: int = 0; ; i = i + 1) {
            if ((patterns[i] == ',') || (patterns[i] == 0)) {
                if ((one.len() > 0) && requestWildcard(one.toString(), value)) {
                    matched = true;
                }
                one.clear();
                if (patterns[i] == 0) {
                    break;
                }
            } else if (patterns[i] != ' ') {
                one.appendChar(patterns[i]);
            }
        }
        one.destroy();
        return matched;
    }

    # $request->ajax(): X-Requested-With is XMLHttpRequest.
    frame ajax(req: *Request) ret bool {
        return strcmp(req.header("x-requested-with").unwrapOr(""), "XMLHttpRequest") == 0;
    }

    # $request->pjax(): X-PJAX is truthy.
    frame pjax(req: *Request) ret bool {
        local value: string = req.header("x-pjax").unwrapOr("");
        return (value[0] != 0) && (strcmp(value, "0") != 0);
    }

    # $request->prefetch(): X-Moz, Purpose or Sec-Purpose is "prefetch".
    frame prefetch(req: *Request) ret bool {
        return (strcasecmp(req.header("x-moz").unwrapOr(""), "prefetch") == 0) || (strcasecmp(req.header("purpose").unwrapOr(""), "prefetch") == 0) || (strcasecmp(req.header("sec-purpose").unwrapOr(""), "prefetch") == 0);
    }

    # $request->isJson(): the Content-Type has /json or +json.
    frame isJson(req: *Request) ret bool {
        return requestContainsJson(req.header("content-type").unwrapOr(""));
    }

    # $request->wantsJson(): the most acceptable type has /json or +json.
    frame wantsJson(req: *Request) ret bool {
        local first: StringBuilder = StringBuilder.new(32);
        requestFirstAcceptable(req, &first);
        local wants: bool = requestContainsJson(first.toString());
        first.destroy();
        return wants;
    }

    # $request->acceptsAnyContentType(): no Accept types, or */* or *
    # first.
    frame acceptsAnyContentType(req: *Request) ret bool {
        local first: StringBuilder = StringBuilder.new(32);
        requestFirstAcceptable(req, &first);
        local text: string = first.toString();
        local any: bool = (first.len() == 0) || (strcmp(text, "*/*") == 0) || (strcmp(text, "*") == 0);
        first.destroy();
        return any;
    }

    # $request->expectsJson(): an AJAX (not PJAX) request accepting
    # anything, or wantsJson().
    frame expectsJson(req: *Request) ret bool {
        return (RequestInfo.ajax(req) && !RequestInfo.pjax(req) && RequestInfo.acceptsAnyContentType(req)) || RequestInfo.wantsJson(req);
    }

    # $request->bearerToken(): the text after the last "Bearer " in
    # Authorization, up to a comma, or empty.
    frame bearerToken(req: *Request) ret String {
        local header: string = req.header("authorization").unwrapOr("");
        local length: int = cast<int>(strlen(header));
        local position: int = -1;
        loop (local i: int = length - 7; i >= 0; i = i - 1) {
            if (strncasecmp(cast<string>(cast<*u8>(header) + i), "bearer ", 7) == 0) {
                position = i;
                break;
            }
        }
        local out: StringBuilder = StringBuilder.new(64);
        if (position >= 0) {
            loop (local i: int = position + 7; (i < length) && (header[i] != ','); i = i + 1) {
                out.appendChar(header[i]);
            }
        }
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # $request->userAgent().
    frame userAgent(req: *Request) ret string {
        return req.header("user-agent").unwrapOr(nullptr);
    }
}
