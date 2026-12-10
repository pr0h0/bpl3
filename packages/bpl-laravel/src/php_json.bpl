# PHP json_encode helpers shared by casts and validation.

import [JsonValue], [JsonKind] from "bpl-json";
import [StringBuilder] from "std/string_builder.bpl";
import snprintf from "std/c.bpl";

extern strtod(text: string, end: *string) ret double;

export phpJsonQuote;
export phpJsonWrite;
export phpJsonFloat;

# json_encode's string escaping with Laravel's default flags: "/" becomes
# "\/" and characters outside ASCII become \uXXXX (surrogate pairs above
# U+FFFF). Invalid UTF-8 throws, as json_encode fails on it.
frame phpJsonQuote(out: *StringBuilder, text: string) {
    local digits: string = "0123456789abcdef";
    out.appendChar('"');
    local i: int = 0;
    loop (text[i] != 0) {
        local byte: int = cast<int>(cast<u8>(text[i]));
        if (byte < 128) {
            local ch: char = text[i];
            if (ch == '"') {
                out.append("\\\"");
            } else if (ch == '\\') {
                out.append("\\\\");
            } else if (ch == '/') {
                out.append("\\/");
            } else if (ch == '\n') {
                out.append("\\n");
            } else if (ch == '\r') {
                out.append("\\r");
            } else if (ch == '\t') {
                out.append("\\t");
            } else if (ch == '\x08') {
                out.append("\\b");
            } else if (byte == 12) {
                out.append("\\f");
            } else if (byte < 32) {
                out.append("\\u00");
                out.appendChar(digits[byte >> 4]);
                out.appendChar(digits[byte & 15]);
            } else {
                out.appendChar(ch);
            }
            i = i + 1;
            continue;
        }
        local extra: int = 0;
        local point: int = 0;
        if ((byte & 224) == 192) {
            extra = 1;
            point = byte & 31;
        } else if ((byte & 240) == 224) {
            extra = 2;
            point = byte & 15;
        } else if ((byte & 248) == 240) {
            extra = 3;
            point = byte & 7;
        } else {
            throw "Malformed UTF-8 characters, possibly incorrectly encoded";
        }
        loop (local k: int = 1; k <= extra; k = k + 1) {
            local next: int = cast<int>(cast<u8>(text[i + k]));
            if ((next & 192) != 128) {
                throw "Malformed UTF-8 characters, possibly incorrectly encoded";
            }
            point = (point << 6) | (next & 63);
        }
        if (((extra == 1) && (point < 128)) || ((extra == 2) && (point < 2048)) || ((extra == 3) && (point < 65536)) || (point > 1114111) || ((point >= 55296) && (point <= 57343))) {
            throw "Malformed UTF-8 characters, possibly incorrectly encoded";
        }
        if (point >= 65536) {
            local offset: int = point - 65536;
            phpJsonUnit(out, 55296 + (offset >> 10));
            phpJsonUnit(out, 56320 + (offset & 1023));
        } else {
            phpJsonUnit(out, point);
        }
        i = i + extra + 1;
    }
    out.appendChar('"');
}

frame phpJsonUnit(out: *StringBuilder, unit: int) {
    local digits: string = "0123456789abcdef";
    out.append("\\u");
    out.appendChar(digits[(unit >> 12) & 15]);
    out.appendChar(digits[(unit >> 8) & 15]);
    out.appendChar(digits[(unit >> 4) & 15]);
    out.appendChar(digits[unit & 15]);
}

# json_encode() of a float with serialize_precision -1: the shortest
# round-tripping digits, ".0" on whole numbers, exponent form below 1e-4
# and from 1e15.
frame phpJsonFloat(out: *StringBuilder, number: double) {
    if ((number != number) || ((number - number) != 0.0)) {
        out.append("0");
        return;
    }
    local buffer: char[64];
    local text: string = cast<string>(&buffer[0]);
    loop (local precision: int = 1; precision <= 17; precision = precision + 1) {
        snprintf(text, 64, "%.*e", precision - 1, number);
        if (strtod(text, cast<*string>(nullptr)) == number) {
            break;
        }
    }
    local at: int = 0;
    if (text[0] == '-') {
        out.appendChar('-');
        at = 1;
    }
    local digits: char[24];
    local count: int = 0;
    loop ((text[at] != 'e') && (text[at] != 0)) {
        if (text[at] != '.') {
            digits[count] = text[at];
            count = count + 1;
        }
        at = at + 1;
    }
    loop ((count > 1) && (digits[count - 1] == '0')) {
        count = count - 1;
    }
    local exponent: int = 0;
    if (text[at] == 'e') {
        local sign: int = 1;
        at = at + 1;
        if (text[at] == '-') {
            sign = -1;
        }
        at = at + 1;
        loop ((text[at] >= '0') && (text[at] <= '9')) {
            exponent = (exponent * 10) + cast<int>(text[at] - '0');
            at = at + 1;
        }
        exponent = exponent * sign;
    }
    local point: int = exponent + 1;
    if ((point < -3) || (point > 15)) {
        out.appendChar(digits[0]);
        out.appendChar('.');
        if (count > 1) {
            loop (local i: int = 1; i < count; i = i + 1) {
                out.appendChar(digits[i]);
            }
        } else {
            out.appendChar('0');
        }
        out.appendChar('e');
        if (exponent < 0) {
            out.appendChar('-');
            out.appendInt(-exponent);
        } else {
            out.appendChar('+');
            out.appendInt(exponent);
        }
        return;
    }
    if (point <= 0) {
        out.append("0.");
        loop (local i: int = point; i < 0; i = i + 1) {
            out.appendChar('0');
        }
        loop (local i: int = 0; i < count; i = i + 1) {
            out.appendChar(digits[i]);
        }
        return;
    }
    loop (local i: int = 0; i < point; i = i + 1) {
        if (i < count) {
            out.appendChar(digits[i]);
        } else {
            out.appendChar('0');
        }
    }
    out.appendChar('.');
    if (count > point) {
        loop (local i: int = point; i < count; i = i + 1) {
            out.appendChar(digits[i]);
        }
    } else {
        out.appendChar('0');
    }
}

# Whether an object's keys are 0, 1, 2, ... so PHP would encode it as a
# JSON list.
frame phpJsonSequential(value: *JsonValue) ret bool {
    local buffer: char[16];
    local text: string = cast<string>(&buffer[0]);
    loop (local i: int = 0; i < value.keys.len(); i = i + 1) {
        snprintf(text, 16, "%d", i);
        local key: string = value.keys.get(i);
        local k: int = 0;
        loop ((key[k] != 0) && (key[k] == text[k])) {
            k = k + 1;
        }
        if ((key[k] != 0) || (text[k] != 0)) {
            return false;
        }
    }
    return true;
}

# json_encode($value) for a value decoded with associative arrays: objects
# whose keys run 0, 1, 2, ... (including empty ones) become lists, as PHP
# arrays do.
frame phpJsonWrite(out: *StringBuilder, value: *JsonValue) {
    if ((value == nullptr) || (value.kind == JsonKind.Null)) {
        out.append("null");
        return;
    }
    if (value.kind == JsonKind.Bool) {
        if (value.boolean) {
            out.append("true");
        } else {
            out.append("false");
        }
        return;
    }
    if (value.kind == JsonKind.Number) {
        if (value.exact) {
            out.appendLong(value.integer);
        } else {
            phpJsonFloat(out, value.number);
        }
        return;
    }
    if (value.kind == JsonKind.String) {
        phpJsonQuote(out, value.text);
        return;
    }
    if ((value.kind == JsonKind.Array) || phpJsonSequential(value)) {
        out.appendChar('[');
        loop (local i: int = 0; i < value.items.len(); i = i + 1) {
            if (i > 0) {
                out.appendChar(',');
            }
            phpJsonWrite(out, value.items.get(i));
        }
        out.appendChar(']');
        return;
    }
    out.appendChar('{');
    loop (local i: int = 0; i < value.items.len(); i = i + 1) {
        if (i > 0) {
            out.appendChar(',');
        }
        phpJsonQuote(out, value.keys.get(i));
        out.appendChar(':');
        phpJsonWrite(out, value.items.get(i));
    }
    out.appendChar('}');
}
