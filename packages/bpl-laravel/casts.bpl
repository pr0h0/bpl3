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
import [Array] from "std/array.bpl";
import [TypeInfo] from "std/reflection.bpl";
import phpJsonQuote from "./src/php_json.bpl";
import snprintf, strcmp, strlen from "std/c.bpl";

export [Cast];
export [CastsAttributes];
export [EnumCast];

# The message of the last failed enum cast; thrown strings must outlive
# the throw.
global ENUM_CAST_ERROR: char[256];

# Laravel's CastsAttributes: a custom cast class. get() reads the column
# for the decoder and set() returns the value to store; text it returns
# must outlive the write that borrows it.
spec CastsAttributes<T> {
    frame get(this: *Self, row: *Statement, column: int) ret T;
    frame set(this: *Self, value: *T) ret SqlValue;
}

# An enum cast ('status' => Status::class) for an enum of unit variants.
# PHP enums store their backing value: backedBy() takes those values in
# variant order (a Laravel database reads back unchanged), and names()
# stores the variant names. NULL reads as None; an unknown value throws
# PHP's ValueError message.
struct EnumCast<E>: CastsAttributes<Option<E>> {
    values: Array<String>,

    frame names() ret EnumCast<E> {
        local info: *TypeInfo = EnumCast<E>.unitEnum();
        local result: EnumCast<E> = EnumCast<E> { values: Array<String>.new(info.num_fields) };
        loop (local i: int = 0; i < info.num_fields; i = i + 1) {
            result.values.push(String.new(info.fields[i].name));
        }
        return result;
    }

    # backedBy("draft,published,archived"): one backing value per variant,
    # in declaration order. Integer-backed enums list their numbers.
    frame backedBy(list: string) ret EnumCast<E> {
        local info: *TypeInfo = EnumCast<E>.unitEnum();
        local result: EnumCast<E> = EnumCast<E> { values: Array<String>.new(info.num_fields) };
        local item: StringBuilder = StringBuilder.new(16);
        local itemOwner: *StringBuilder = &item;
        defer itemOwner.destroy();
        local i: int = 0;
        loop (list != nullptr) {
            if ((list[i] == ',') || (list[i] == 0)) {
                result.values.push(String.new(item.toString()));
                item.clear();
                if (list[i] == 0) {
                    break;
                }
            } else {
                item.appendChar(list[i]);
            }
            i = i + 1;
        }
        if (result.values.len() != info.num_fields) {
            result.destroy();
            throw "EnumCast.backedBy needs one value per enum variant";
        }
        return result;
    }

    frame unitEnum() ret *TypeInfo {
        local info: *TypeInfo = typeof<E>();
        if ((info.num_fields == 0) || (sizeof<E>() != sizeof<int>())) {
            throw "EnumCast needs an enum of unit variants";
        }
        return info;
    }

    frame destroy(this: *EnumCast<E>) {
        loop (local i: int = 0; i < this.values.len(); i = i + 1) {
            this.values.getRef(i).destroy();
        }
        this.values.destroy();
    }

    # Status::from($stored), or None for NULL.
    frame get(this: *EnumCast<E>, row: *Statement, column: int) ret Option<E> {
        if (row.isNull(column)) {
            return Option<E>.None;
        }
        return Option<E>.Some(this.fromValue(row.text(column)));
    }

    # Enum::from($value): the variant whose backing value is `text`.
    frame fromValue(this: *EnumCast<E>, text: string) ret E {
        local info: *TypeInfo = typeof<E>();
        loop (local i: int = 0; i < this.values.len(); i = i + 1) {
            if (strcmp(this.values.getRef(i).data, text) == 0) {
                local value: E;
                # A unit-variant enum is its tag, which reflection records
                # as the variant's offset (as std/json reads enums).
                *cast<*int>(cast<*void>(&value)) = cast<int>(info.fields[i].offset);
                return value;
            }
        }
        snprintf(cast<string>(&ENUM_CAST_ERROR[0]), 256, "\"%s\" is not a valid backing value for enum %s", text, info.name);
        throw cast<string>(&ENUM_CAST_ERROR[0]);
    }

    # The backing value of `value` (borrowed from the cast).
    frame valueOf(this: *EnumCast<E>, value: E) ret string {
        local copy: E = value;
        local tag: int = *cast<*int>(cast<*void>(&copy));
        local info: *TypeInfo = typeof<E>();
        loop (local i: int = 0; i < info.num_fields; i = i + 1) {
            if (cast<int>(info.fields[i].offset) == tag) {
                return this.values.getRef(i).data;
            }
        }
        throw "Unknown enum variant";
    }

    # The stored form: the backing value, or NULL for None. The text is
    # borrowed from the cast, which must outlive the write.
    frame set(this: *EnumCast<E>, value: *Option<E>) ret SqlValue {
        if (!value.isSome()) {
            return SqlValue.Null;
        }
        return SqlValue.Text(this.valueOf(value.unwrap()));
    }
}

frame castJson(out: *StringBuilder, value: *JsonValue) {
    if ((value == nullptr) || value.isNull()) {
        out.append("null");
    } else if (value.isBool()) {
        out.appendBool(value.asBool(false));
    } else if (value.isNumber()) {
        JsonValue.writeNumber(out, value);
    } else if (value.isString()) {
        phpJsonQuote(out, value.asString(""));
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
            phpJsonQuote(out, value.keyAt(i));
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
