# Eloquent attribute casts for typed models. A model's decoder reads
# columns through the read casts, and the rows it writes are built with
# the write casts, which store values the way Laravel's $casts do (so a
# database Laravel wrote reads back here, and the other way round).

import [Statement] from "bpl-sqlite";
import [SqlValue] from "./sqlite.bpl";
import [Encrypter] from "./encryption.bpl";
import [Json], [JsonValue] from "bpl-json";
import [Date], [DateTime] from "std/date.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import snprintf, strcmp, strlen from "std/c.bpl";

export [Cast];

# json_encode's string escaping with Laravel's default flags: "/" becomes
# "\/" and characters outside ASCII become \uXXXX (surrogate pairs above
# U+FFFF). Invalid UTF-8 throws, as json_encode fails on it.
frame castQuote(out: *StringBuilder, text: string) {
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
            castUnit(out, 55296 + (offset >> 10));
            castUnit(out, 56320 + (offset & 1023));
        } else {
            castUnit(out, point);
        }
        i = i + extra + 1;
    }
    out.appendChar('"');
}

frame castUnit(out: *StringBuilder, unit: int) {
    local digits: string = "0123456789abcdef";
    out.append("\\u");
    out.appendChar(digits[(unit >> 12) & 15]);
    out.appendChar(digits[(unit >> 8) & 15]);
    out.appendChar(digits[(unit >> 4) & 15]);
    out.appendChar(digits[unit & 15]);
}

frame castJson(out: *StringBuilder, value: *JsonValue) {
    if ((value == nullptr) || value.isNull()) {
        out.append("null");
    } else if (value.isBool()) {
        out.appendBool(value.asBool(false));
    } else if (value.isNumber()) {
        JsonValue.writeNumber(out, value);
    } else if (value.isString()) {
        castQuote(out, value.asString(""));
    } else if (value.isArray()) {
        out.appendChar('[');
        loop (local i: int = 0; i < value.len(); i = i + 1) {
            if (i > 0) {
                out.appendChar(',');
            }
            castJson(out, value.at(i));
        }
        out.appendChar(']');
    } else {
        out.appendChar('{');
        loop (local i: int = 0; i < value.len(); i = i + 1) {
            if (i > 0) {
                out.appendChar(',');
            }
            castQuote(out, value.keyAt(i));
            out.appendChar(':');
            castJson(out, value.at(i));
        }
        out.appendChar('}');
    }
}

# Laravel's built-in casts. Read casts take the decoder's statement and a
# column index; write casts return the value to store. A returned String
# must outlive the write that borrows it through SqlValue.Text.
struct Cast {
    # 'boolean': PHP's (bool) of the stored value. NULL, 0, "0", "" and
    # 0.0 are false.
    frame boolean(row: *Statement, column: int) ret bool {
        if (row.isNull(column)) {
            return false;
        }
        local text: string = row.text(column);
        return !((text[0] == 0) || (strcmp(text, "0") == 0) || (strcmp(text, "0.0") == 0));
    }

    frame fromBool(value: bool) ret SqlValue {
        if (value) {
            return SqlValue.Integer(1);
        }
        return SqlValue.Integer(0);
    }

    # 'array' / 'json' / 'object' / 'collection': the decoded JSON, or null
    # for NULL or invalid JSON. The caller destroys it.
    frame json(row: *Statement, column: int) ret *JsonValue {
        if (row.isNull(column)) {
            return nullptr;
        }
        return Json.parse(row.text(column));
    }

    # The stored form of a JSON cast: json_encode with Laravel's flags.
    frame fromJson(value: *JsonValue) ret String {
        local out: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        castJson(&out, value);
        return String.new(out.toString());
    }

    # 'datetime' / 'immutable_datetime': the stored "Y-m-d H:i:s" (or a
    # date alone, at midnight, or a Unix timestamp), or None for NULL or
    # an unreadable value.
    frame datetime(row: *Statement, column: int) ret Option<DateTime> {
        if (row.isNull(column)) {
            return Option<DateTime>.None;
        }
        local text: string = row.text(column);
        local parsed: DateTime = DateTime.new(1970, 1, 1, 0, 0, 0);
        if (DateTime.tryParse(text, &parsed)) {
            return Option<DateTime>.Some(parsed);
        }
        local day: Date = Date.new(1970, 1, 1);
        if ((strlen(text) == 10) && Date.tryParse(text, &day)) {
            return Option<DateTime>.Some(DateTime.fromDate(day));
        }
        if (Cast.numeric(text)) {
            return Option<DateTime>.Some(DateTime.fromTimestamp(row.integer(column)));
        }
        return Option<DateTime>.None;
    }

    # 'date': the date part of a datetime value, at midnight.
    frame date(row: *Statement, column: int) ret Option<Date> {
        local value: Option<DateTime> = Cast.datetime(row, column);
        if (!value.isSome()) {
            return Option<Date>.None;
        }
        local moment: DateTime = value.unwrap();
        return Option<Date>.Some(moment.toDate());
    }

    # 'timestamp': the Unix timestamp of a datetime value, or `fallback`.
    frame timestamp(row: *Statement, column: int, fallback: long) ret long {
        local value: Option<DateTime> = Cast.datetime(row, column);
        if (!value.isSome()) {
            return fallback;
        }
        local moment: DateTime = value.unwrap();
        return moment.toTimestamp();
    }

    # The stored form of the date casts: "Y-m-d H:i:s" ($dateFormat).
    frame fromDateTime(value: *DateTime) ret String {
        return value.formatPattern("%Y-%m-%d %H:%M:%S");
    }

    frame fromTimestamp(seconds: long) ret String {
        local moment: DateTime = DateTime.fromTimestamp(seconds);
        return Cast.fromDateTime(&moment);
    }

    # The stored form of 'date': "Y-m-d 00:00:00", as Laravel stores dates.
    frame fromDate(value: *Date) ret String {
        local moment: DateTime = DateTime.fromDate(*value);
        return Cast.fromDateTime(&moment);
    }

    # 'decimal:<places>': the number rounded to `places` digits, as text.
    frame decimal(row: *Statement, column: int, places: int) ret String {
        if (row.isNull(column)) {
            return String.new(nullptr);
        }
        return Cast.fromDecimal(row.real(column), places);
    }

    frame fromDecimal(value: double, places: int) ret String {
        if ((places < 0) || (places > 17)) {
            throw "Decimal places must be 0 to 17";
        }
        local buffer: char[64];
        snprintf(cast<string>(&buffer[0]), 64, "%.*f", places, value);
        return String.new(cast<string>(&buffer[0]));
    }

    # 'encrypted': the decrypted text, or None for NULL. A value that does
    # not decrypt throws "The payload is invalid." as Laravel does.
    frame encrypted(row: *Statement, column: int, encrypter: *Encrypter) ret Option<String> {
        if (row.isNull(column)) {
            return Option<String>.None;
        }
        return Option<String>.Some(encrypter.decryptString(row.text(column)));
    }

    frame fromEncrypted(value: string, encrypter: *Encrypter) ret String {
        return encrypter.encryptString(value);
    }

    # 'encrypted:array' / 'encrypted:json': decrypted, then decoded.
    frame encryptedJson(row: *Statement, column: int, encrypter: *Encrypter) ret *JsonValue {
        if (row.isNull(column)) {
            return nullptr;
        }
        local plain: String = encrypter.decryptString(row.text(column));
        local value: *JsonValue = Json.parse(plain.data);
        plain.destroy();
        return value;
    }

    frame fromEncryptedJson(value: *JsonValue, encrypter: *Encrypter) ret String {
        local json: String = Cast.fromJson(value);
        local sealed: String = encrypter.encryptString(json.data);
        json.destroy();
        return sealed;
    }

    frame numeric(text: string) ret bool {
        local i: int = 0;
        if (text[0] == '-') {
            i = 1;
        }
        if (text[i] == 0) {
            return false;
        }
        loop (text[i] != 0) {
            if ((text[i] < '0') || (text[i] > '9')) {
                return false;
            }
            i = i + 1;
        }
        return true;
    }
}
