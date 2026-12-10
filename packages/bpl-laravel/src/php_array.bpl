# The PHP subset Laravel's configuration-style files use, such as
# lang/<locale>/<group>.php: an optional `<?php` tag and
# `declare(strict_types=1);`, then `return [...];` (or `array(...)`) of
# string or integer keys and string, number, boolean, null or nested array
# values, with comments and `.` concatenation of literals.

import [JsonValue], [JsonKind] from "bpl-json";
import [StringBuilder] from "std/string_builder.bpl";
import strncmp from "std/c.bpl";
import phpNumberText from "./php_value.bpl";

export phpArrayFile;

global PHP_ARRAY_ERROR: char[160];

struct PhpArrayReader {
    text: string,
    at: int,

    frame fail(this: *PhpArrayReader, message: string) {
        local line: int = 1;
        loop (local i: int = 0; i < this.at; i = i + 1) {
            if (this.text[i] == '\n') {
                line = line + 1;
            }
        }
        local out: StringBuilder = StringBuilder.new(96);
        out.append("Invalid PHP array file: ");
        out.append(message);
        out.append(" on line ");
        out.appendInt(line);
        local i: int = 0;
        loop ((i < 159) && (out.toString()[i] != 0)) {
            PHP_ARRAY_ERROR[i] = out.toString()[i];
            i = i + 1;
        }
        PHP_ARRAY_ERROR[i] = 0;
        out.destroy();
        throw cast<string>(&PHP_ARRAY_ERROR[0]);
    }

    frame peek(this: *PhpArrayReader) ret char {
        return this.text[this.at];
    }

    # Skips whitespace and //, # and /* */ comments.
    frame skip(this: *PhpArrayReader) {
        loop {
            local ch: char = this.text[this.at];
            if ((ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r')) {
                this.at = this.at + 1;
            } else if ((ch == '#') || ((ch == '/') && (this.text[this.at + 1] == '/'))) {
                loop ((this.text[this.at] != 0) && (this.text[this.at] != '\n')) {
                    this.at = this.at + 1;
                }
            } else if ((ch == '/') && (this.text[this.at + 1] == '*')) {
                this.at = this.at + 2;
                loop (!((this.text[this.at] == '*') && (this.text[this.at + 1] == '/'))) {
                    if (this.text[this.at] == 0) {
                        this.fail("unterminated comment");
                    }
                    this.at = this.at + 1;
                }
                this.at = this.at + 2;
            } else {
                return;
            }
        }
    }

    frame keywordAt(this: *PhpArrayReader, word: string) ret bool {
        local length: int = 0;
        loop (word[length] != 0) {
            local a: char = this.text[this.at + length];
            if ((a >= 'A') && (a <= 'Z')) {
                a = cast<char>(a + 32);
            }
            if (a != word[length]) {
                return false;
            }
            length = length + 1;
        }
        local next: char = this.text[this.at + length];
        return !(((next >= 'a') && (next <= 'z')) || ((next >= 'A') && (next <= 'Z')) || ((next >= '0') && (next <= '9')) || (next == '_'));
    }

    frame expect(this: *PhpArrayReader, ch: char, message: string) {
        this.skip();
        if (this.text[this.at] != ch) {
            this.fail(message);
        }
        this.at = this.at + 1;
    }

    frame singleQuoted(this: *PhpArrayReader, out: *StringBuilder) {
        this.at = this.at + 1;
        loop (this.text[this.at] != '\'') {
            local ch: char = this.text[this.at];
            if (ch == 0) {
                this.fail("unterminated string");
            }
            if ((ch == '\\') && ((this.text[this.at + 1] == '\'') || (this.text[this.at + 1] == '\\'))) {
                this.at = this.at + 1;
                ch = this.text[this.at];
            }
            out.appendChar(ch);
            this.at = this.at + 1;
        }
        this.at = this.at + 1;
    }

    frame hexDigit(ch: char) ret int {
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

    frame appendUtf8(out: *StringBuilder, code: int) {
        if (code < 128) {
            out.appendChar(cast<char>(code));
        } else if (code < 2048) {
            out.appendChar(cast<char>(192 | (code >> 6)));
            out.appendChar(cast<char>(128 | (code & 63)));
        } else if (code < 65536) {
            out.appendChar(cast<char>(224 | (code >> 12)));
            out.appendChar(cast<char>(128 | ((code >> 6) & 63)));
            out.appendChar(cast<char>(128 | (code & 63)));
        } else {
            out.appendChar(cast<char>(240 | (code >> 18)));
            out.appendChar(cast<char>(128 | ((code >> 12) & 63)));
            out.appendChar(cast<char>(128 | ((code >> 6) & 63)));
            out.appendChar(cast<char>(128 | (code & 63)));
        }
    }

    # A double-quoted string with PHP's escapes. Variable interpolation is
    # not supported: language lines use :placeholders.
    frame doubleQuoted(this: *PhpArrayReader, out: *StringBuilder) {
        this.at = this.at + 1;
        loop (this.text[this.at] != '"') {
            local ch: char = this.text[this.at];
            if (ch == 0) {
                this.fail("unterminated string");
            }
            if ((ch == '$') && ((this.text[this.at + 1] == '{') || (this.text[this.at + 1] == '_') || ((this.text[this.at + 1] >= 'a') && (this.text[this.at + 1] <= 'z')) || ((this.text[this.at + 1] >= 'A') && (this.text[this.at + 1] <= 'Z')))) {
                this.fail("variable interpolation is not supported");
            }
            if (ch != '\\') {
                out.appendChar(ch);
                this.at = this.at + 1;
                continue;
            }
            local next: char = this.text[this.at + 1];
            this.at = this.at + 2;
            if (next == 'n') {
                out.appendChar('\n');
            } else if (next == 't') {
                out.appendChar('\t');
            } else if (next == 'r') {
                out.appendChar('\r');
            } else if (next == 'v') {
                out.appendChar(cast<char>(11));
            } else if (next == 'e') {
                out.appendChar(cast<char>(27));
            } else if (next == 'f') {
                out.appendChar(cast<char>(12));
            } else if ((next == '\\') || (next == '$') || (next == '"')) {
                out.appendChar(next);
            } else if ((next == 'x') && (PhpArrayReader.hexDigit(this.text[this.at]) >= 0)) {
                local value: int = PhpArrayReader.hexDigit(this.text[this.at]);
                this.at = this.at + 1;
                if (PhpArrayReader.hexDigit(this.text[this.at]) >= 0) {
                    value = (value * 16) + PhpArrayReader.hexDigit(this.text[this.at]);
                    this.at = this.at + 1;
                }
                out.appendChar(cast<char>(value));
            } else if ((next == 'u') && (this.text[this.at] == '{')) {
                this.at = this.at + 1;
                local code: int = 0;
                loop (PhpArrayReader.hexDigit(this.text[this.at]) >= 0) {
                    code = (code * 16) + PhpArrayReader.hexDigit(this.text[this.at]);
                    this.at = this.at + 1;
                }
                if (this.text[this.at] != '}') {
                    this.fail("invalid \\u escape");
                }
                this.at = this.at + 1;
                PhpArrayReader.appendUtf8(out, code);
            } else if ((next >= '0') && (next <= '7')) {
                local value: int = cast<int>(next - '0');
                local digits: int = 1;
                loop ((digits < 3) && (this.text[this.at] >= '0') && (this.text[this.at] <= '7')) {
                    value = (value * 8) + cast<int>(this.text[this.at] - '0');
                    this.at = this.at + 1;
                    digits = digits + 1;
                }
                out.appendChar(cast<char>(value & 255));
            } else {
                out.appendChar('\\');
                out.appendChar(next);
            }
        }
        this.at = this.at + 1;
    }

    # A string literal, or literals joined with `.`.
    frame stringValue(this: *PhpArrayReader, out: *StringBuilder) {
        loop {
            if (this.peek() == '\'') {
                this.singleQuoted(out);
            } else {
                this.doubleQuoted(out);
            }
            this.skip();
            if ((this.peek() != '.') || ((this.text[this.at + 1] >= '0') && (this.text[this.at + 1] <= '9'))) {
                return;
            }
            this.at = this.at + 1;
            this.skip();
            if ((this.peek() != '\'') && (this.peek() != '"')) {
                this.fail("only string literals can be concatenated");
            }
        }
    }

    frame number(this: *PhpArrayReader) ret *JsonValue {
        local start: int = this.at;
        local negative: bool = false;
        if ((this.peek() == '-') || (this.peek() == '+')) {
            negative = this.peek() == '-';
            this.at = this.at + 1;
        }
        local digits: StringBuilder = StringBuilder.new(24);
        local owner: *StringBuilder = &digits;
        defer owner.destroy();
        local fractional: bool = false;
        loop (((this.peek() >= '0') && (this.peek() <= '9')) || (this.peek() == '_') || (this.peek() == '.') || (this.peek() == 'e') || (this.peek() == 'E')) {
            local ch: char = this.peek();
            if ((ch == '.') || (ch == 'e') || (ch == 'E')) {
                fractional = true;
            }
            if (ch != '_') {
                digits.appendChar(ch);
            }
            this.at = this.at + 1;
            if (((ch == 'e') || (ch == 'E')) && ((this.peek() == '-') || (this.peek() == '+'))) {
                digits.appendChar(this.peek());
                this.at = this.at + 1;
            }
        }
        if (digits.len() == 0) {
            this.at = start;
            this.fail("unexpected value");
        }
        if (fractional) {
            local value: double = phpNumberText(digits.toString());
            if (negative) {
                value = 0.0 - value;
            }
            return JsonValue.newNumber(value);
        }
        local value: long = 0;
        loop (local i: int = 0; digits.toString()[i] != 0; i = i + 1) {
            value = (value * 10) + cast<long>(digits.toString()[i] - '0');
        }
        if (negative) {
            value = 0 - value;
        }
        return JsonValue.newInt(value);
    }

    frame value(this: *PhpArrayReader, depth: int) ret *JsonValue {
        this.skip();
        local ch: char = this.peek();
        if ((ch == '\'') || (ch == '"')) {
            local text: StringBuilder = StringBuilder.new(32);
            local textOwner: *StringBuilder = &text;
            defer textOwner.destroy();
            this.stringValue(&text);
            return JsonValue.newString(text.toString());
        }
        if (ch == '[') {
            this.at = this.at + 1;
            return this.members(']', depth + 1);
        }
        if (this.keywordAt("array")) {
            this.at = this.at + 5;
            this.expect('(', "expected ( after array");
            return this.members(')', depth + 1);
        }
        if (this.keywordAt("true")) {
            this.at = this.at + 4;
            return JsonValue.newBool(true);
        }
        if (this.keywordAt("false")) {
            this.at = this.at + 5;
            return JsonValue.newBool(false);
        }
        if (this.keywordAt("null")) {
            this.at = this.at + 4;
            return JsonValue.newNull();
        }
        return this.number();
    }

    # The elements of an array up to `close`, as an object whose keys are
    # the PHP keys (integer keys as decimal text, implicit keys counting up
    # from the largest integer key so far).
    frame members(this: *PhpArrayReader, close: char, depth: int) ret *JsonValue {
        if (depth > 64) {
            this.fail("arrays nested too deeply");
        }
        local result: *JsonValue = JsonValue.newObject();
        local next: long = 0;
        local key: StringBuilder = StringBuilder.new(32);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        try {
            loop {
                this.skip();
                if (this.peek() == close) {
                    this.at = this.at + 1;
                    return result;
                }
                local item: *JsonValue = this.value(depth);
                this.skip();
                key.clear();
                if ((this.peek() == '=') && (this.text[this.at + 1] == '>')) {
                    this.at = this.at + 2;
                    if (item.kind == JsonKind.String) {
                        key.append(item.text);
                        # PHP casts decimal integer strings to integer keys.
                        local numeric: bool = (item.text[0] != 0) && ((item.text[0] != '0') || (item.text[1] == 0));
                        local parsed: long = 0;
                        loop (local i: int = 0; numeric && (item.text[i] != 0); i = i + 1) {
                            if ((item.text[i] < '0') || (item.text[i] > '9') || (i > 17)) {
                                numeric = false;
                            } else {
                                parsed = (parsed * 10) + cast<long>(item.text[i] - '0');
                            }
                        }
                        if (numeric && (parsed >= next)) {
                            next = parsed + 1;
                        }
                    } else if ((item.kind == JsonKind.Number) && item.isInteger()) {
                        local integer: long = item.asLong(0);
                        key.appendLong(integer);
                        if (integer >= next) {
                            next = integer + 1;
                        }
                    } else if (item.kind == JsonKind.Bool) {
                        if (item.boolean) {
                            key.appendChar('1');
                        } else {
                            key.appendChar('0');
                        }
                    } else if (item.kind == JsonKind.Null) {
                        key.append("");
                    } else {
                        item.destroy();
                        this.fail("invalid array key");
                    }
                    item.destroy();
                    item = this.value(depth);
                    this.skip();
                } else {
                    key.appendLong(next);
                    next = next + 1;
                }
                result.set(key.toString(), item);
                if (this.peek() == ',') {
                    this.at = this.at + 1;
                } else if (this.peek() != close) {
                    this.fail("expected , or the end of the array");
                }
            }
        } catch (message: string) {
            result.destroy();
            throw message;
        }
        return result;
    }
}

# Parses a PHP file that returns an array. The caller destroys the result.
# Throws "Invalid PHP array file: <reason> on line <n>" for other syntax.
frame phpArrayFile(text: string) ret *JsonValue {
    local reader: PhpArrayReader = PhpArrayReader { text: text, at: 0 };
    reader.skip();
    if (strncmp(&text[reader.at], "<?php", 5) == 0) {
        reader.at = reader.at + 5;
    }
    reader.skip();
    if (reader.keywordAt("declare")) {
        loop ((text[reader.at] != 0) && (text[reader.at] != ';')) {
            reader.at = reader.at + 1;
        }
        reader.expect(';', "expected ; after declare");
        reader.skip();
    }
    if (!reader.keywordAt("return")) {
        reader.fail("expected return");
    }
    reader.at = reader.at + 6;
    reader.skip();
    if ((reader.peek() != '[') && !reader.keywordAt("array")) {
        reader.fail("the file must return an array");
    }
    local result: *JsonValue = reader.value(0);
    try {
        reader.expect(';', "expected ; after the array");
        reader.skip();
        if (strncmp(&text[reader.at], "?>", 2) == 0) {
            reader.at = reader.at + 2;
            reader.skip();
        }
        if (text[reader.at] != 0) {
            reader.fail("unexpected text after the array");
        }
    } catch (message: string) {
        result.destroy();
        throw message;
    }
    return result;
}
