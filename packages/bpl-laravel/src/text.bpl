# Text helpers shared across bpl-laravel: Laravel's e() (htmlspecialchars),
# PHP's rawurlencode and hash_equals, Str::random and Str::uuid, built on std
# where std has the primitive.

import [Entropy] from "std/entropy.bpl";
import [Hmac] from "std/hmac.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import [UUID] from "std/uuid.bpl";
import [Url] from "std/url.bpl";
import free, malloc, memcpy, strlen from "std/c.bpl";

export appendHtmlEscaped;
export appendRawUrlEncoded;
export appendRawUrlEncodedBytes;
export appendRawUrlEncodedExcept;
export isUrlUnreserved;
export appendRandomAlnum;
export hashEquals;
export uuidString;

# htmlspecialchars($text, ENT_QUOTES, 'UTF-8'), as Laravel's e() writes it.
frame appendHtmlEscaped(out: *StringBuilder, text: string) {
    if (text == nullptr) {
        return;
    }
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local c: char = text[i];
        if (c == '&') {
            out.append("&amp;");
        } else if (c == '<') {
            out.append("&lt;");
        } else if (c == '>') {
            out.append("&gt;");
        } else if (c == '"') {
            out.append("&quot;");
        } else if (c == '\'') {
            out.append("&#039;");
        } else {
            out.appendChar(c);
        }
    }
}

# An RFC 3986 unreserved character (A-Z, a-z, 0-9, "-", "_", ".", "~").
frame isUrlUnreserved(ch: char) ret bool {
    return Url.isUnreserved(cast<int>(cast<u8>(ch)));
}

# PHP's rawurlencode (std's Url.encodeComponent): every byte except the
# RFC 3986 unreserved characters becomes %XX.
frame appendRawUrlEncoded(out: *StringBuilder, text: string) {
    local encoded: string = Url.encodeComponent(text);
    if (encoded == nullptr) {
        throw "Out of memory";
    }
    out.append(encoded);
    free(encoded);
}

# rawurlencode of the first `length` bytes of `text`.
frame appendRawUrlEncodedBytes(out: *StringBuilder, text: string, length: int) {
    local copy: string = cast<string>(malloc(cast<long>(length) + 1));
    if (copy == nullptr) {
        throw "Out of memory";
    }
    memcpy(cast<*void>(copy), cast<*void>(text), cast<long>(length));
    copy[length] = 0;
    appendRawUrlEncoded(out, copy);
    free(copy);
}

# Str::random($length): `length` characters from [0-9A-Za-z], drawn from
# the operating system's entropy.
frame appendRandomAlnum(out: *StringBuilder, length: int) {
    local alphabet: string = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    loop (local i: int = 0; i < length; i = i + 1) {
        out.appendChar(alphabet[cast<int>(Entropy.below(62))]);
    }
}

# hash_equals: equal length and bytes, compared without an early exit. A
# null argument never matches.
frame hashEquals(known: string, given: string) ret bool {
    if ((known == nullptr) || (given == nullptr)) {
        return false;
    }
    local length: ulong = strlen(known);
    if (length != strlen(given)) {
        return false;
    }
    return Hmac.equal(cast<*u8>(known), cast<*u8>(given), cast<long>(length));
}

# Str::uuid(): a random (version 4) UUID in lowercase 8-4-4-4-12 form.
frame uuidString() ret String {
    local uuid: UUID = UUID.v4();
    local text: string = uuid.toString();
    if (text == nullptr) {
        throw "Out of memory";
    }
    local result: String = String.new(text);
    free(text);
    return result;
}

# rawurlencode, except that the bytes listed in `readable` stay as they are
# (Laravel's RouteUrlGenerator keeps "/", "@", ":", ";" and the like).
frame appendRawUrlEncodedExcept(out: *StringBuilder, text: string, readable: string) {
    local digits: string = "0123456789ABCDEF";
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        local keep: bool = isUrlUnreserved(ch);
        loop (local k: int = 0; !keep && (readable[k] != 0); k = k + 1) {
            keep = readable[k] == ch;
        }
        if (keep) {
            out.appendChar(ch);
        } else {
            local byte: int = cast<int>(cast<u8>(ch));
            out.appendChar('%');
            out.appendChar(digits[byte >> 4]);
            out.appendChar(digits[byte & 15]);
        }
    }
}
