# PHP value semantics over bpl-json values, as the validator needs them:
# string casts, is_numeric, truthiness, loose (==) and strict (===)
# comparison. A nullptr value stands for a missing key, which PHP reads as
# null.

import [JsonValue], [JsonKind] from "bpl-json";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strlen, snprintf from "std/c.bpl";

extern strtod(text: string, end: *string) ret double;

global PHP_INT_MAX: long = 9223372036854775807;

export phpIsNull;
export phpIsArray;
export phpIsList;
export phpIsString;
export phpIsBool;
export phpIsNumber;
export phpCount;
export phpAppendKey;
export phpAppendString;
export phpAppendFloat;
export phpIsSpace;
export phpIsNumericText;
export phpIsNumeric;
export phpNumber;
export phpNumberText;
export phpTruthy;
export phpLooseEqualsText;
export phpLooseEquals;
export phpIdentical;
export phpIsBlank;
export phpIsBlankText;
export phpIsIntegerText;
export phpFilterInt;
export phpCompareNumericTexts;

frame phpIsNull(value: *JsonValue) ret bool {
    return (value == nullptr) || (value.kind == JsonKind.Null);
}

frame phpIsArray(value: *JsonValue) ret bool {
    return (value != nullptr) && ((value.kind == JsonKind.Array) || (value.kind == JsonKind.Object));
}

frame phpIsString(value: *JsonValue) ret bool {
    return (value != nullptr) && (value.kind == JsonKind.String);
}

frame phpIsBool(value: *JsonValue) ret bool {
    return (value != nullptr) && (value.kind == JsonKind.Bool);
}

frame phpIsNumber(value: *JsonValue) ret bool {
    return (value != nullptr) && (value.kind == JsonKind.Number);
}

frame phpCount(value: *JsonValue) ret int {
    if (!phpIsArray(value)) {
        return 0;
    }
    return value.items.len();
}

# Whether `key` is the canonical decimal spelling of `index`, the form PHP
# turns into an integer array key.
frame keyIsIndex(key: string, index: int) ret bool {
    local buffer: char[16];
    local text: string = cast<string>(&buffer[0]);
    snprintf(text, 16, "%d", index);
    return strcmp(key, text) == 0;
}

# array_is_list(): JSON arrays, and objects whose keys are 0, 1, 2, ...
frame phpIsList(value: *JsonValue) ret bool {
    if (value == nullptr) {
        return false;
    }
    if (value.kind == JsonKind.Array) {
        return true;
    }
    if (value.kind != JsonKind.Object) {
        return false;
    }
    loop (local i: int = 0; i < value.keys.len(); i = i + 1) {
        if (!keyIsIndex(value.keys.get(i), i)) {
            return false;
        }
    }
    return true;
}

# Appends the key of member `index`: the object key, or the list index.
frame phpAppendKey(out: *StringBuilder, value: *JsonValue, index: int) {
    if (value.kind == JsonKind.Object) {
        out.append(value.keys.get(index));
        return;
    }
    out.appendInt(index);
}

# (string) $float with PHP's default precision of 14 significant digits.
frame phpAppendFloat(out: *StringBuilder, number: double) {
    if (number != number) {
        out.append("NAN");
        return;
    }
    if ((number - number) != 0.0) {
        if (number < 0.0) {
            out.append("-INF");
        } else {
            out.append("INF");
        }
        return;
    }
    local buffer: char[64];
    local text: string = cast<string>(&buffer[0]);
    snprintf(text, 64, "%.14G", number);
    local exponent: int = -1;
    local dotted: bool = false;
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if (text[i] == 'E') {
            exponent = i;
            break;
        }
        if (text[i] == '.') {
            dotted = true;
        }
    }
    if (exponent < 0) {
        out.append(text);
        return;
    }
    loop (local i: int = 0; i < exponent; i = i + 1) {
        out.appendChar(text[i]);
    }
    if (!dotted) {
        out.append(".0");
    }
    out.appendChar('E');
    out.appendChar(text[exponent + 1]);
    local at: int = exponent + 2;
    loop ((text[at] == '0') && (text[at + 1] != 0)) {
        at = at + 1;
    }
    out.append(&text[at]);
}

# (string) $value: null and false are empty, true is "1", arrays "Array".
frame phpAppendString(out: *StringBuilder, value: *JsonValue) {
    if (phpIsNull(value)) {
        return;
    }
    if (value.kind == JsonKind.Bool) {
        if (value.boolean) {
            out.appendChar('1');
        }
        return;
    }
    if (value.kind == JsonKind.Number) {
        if (value.exact) {
            out.appendLong(value.integer);
        } else {
            phpAppendFloat(out, value.number);
        }
        return;
    }
    if (value.kind == JsonKind.String) {
        out.append(value.text);
        return;
    }
    out.append("Array");
}

frame phpIsSpace(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == '\x0B') || (ch == '\x0C');
}

# PHP 8 numeric strings: optional surrounding whitespace, an optional sign,
# digits with an optional fraction, and an optional exponent.
frame phpIsNumericText(text: string) ret bool {
    if (text == nullptr) {
        return false;
    }
    local i: int = 0;
    loop (phpIsSpace(text[i])) {
        i = i + 1;
    }
    if ((text[i] == '+') || (text[i] == '-')) {
        i = i + 1;
    }
    local digits: int = 0;
    loop ((text[i] >= '0') && (text[i] <= '9')) {
        i = i + 1;
        digits = digits + 1;
    }
    if (text[i] == '.') {
        i = i + 1;
        loop ((text[i] >= '0') && (text[i] <= '9')) {
            i = i + 1;
            digits = digits + 1;
        }
    }
    if (digits == 0) {
        return false;
    }
    if ((text[i] == 'e') || (text[i] == 'E')) {
        i = i + 1;
        if ((text[i] == '+') || (text[i] == '-')) {
            i = i + 1;
        }
        local exponent: int = 0;
        loop ((text[i] >= '0') && (text[i] <= '9')) {
            i = i + 1;
            exponent = exponent + 1;
        }
        if (exponent == 0) {
            return false;
        }
    }
    loop (phpIsSpace(text[i])) {
        i = i + 1;
    }
    return text[i] == 0;
}

frame phpIsNumeric(value: *JsonValue) ret bool {
    if (value == nullptr) {
        return false;
    }
    if (value.kind == JsonKind.Number) {
        return true;
    }
    return (value.kind == JsonKind.String) && phpIsNumericText(value.text);
}

frame phpNumberText(text: string) ret double {
    return strtod(text, cast<*string>(nullptr));
}

# The numeric value PHP uses for arithmetic on `value`.
frame phpNumber(value: *JsonValue) ret double {
    if (phpIsNull(value)) {
        return 0.0;
    }
    if (value.kind == JsonKind.Number) {
        return value.number;
    }
    if (value.kind == JsonKind.Bool) {
        if (value.boolean) {
            return 1.0;
        }
        return 0.0;
    }
    if ((value.kind == JsonKind.String) && phpIsNumericText(value.text)) {
        return phpNumberText(value.text);
    }
    return 0.0;
}

frame phpTextTruthy(text: string) ret bool {
    return (text[0] != 0) && !((text[0] == '0') && (text[1] == 0));
}

frame phpTruthy(value: *JsonValue) ret bool {
    if (phpIsNull(value)) {
        return false;
    }
    if (value.kind == JsonKind.Bool) {
        return value.boolean;
    }
    if (value.kind == JsonKind.Number) {
        return value.number != 0.0;
    }
    if (value.kind == JsonKind.String) {
        return phpTextTruthy(value.text);
    }
    return value.items.len() > 0;
}

# A numeric string without fraction or exponent whose value fits a long.
frame phpIsIntegerText(text: string, out: *long) ret bool {
    local i: int = 0;
    loop (phpIsSpace(text[i])) {
        i = i + 1;
    }
    local negative: bool = false;
    if ((text[i] == '+') || (text[i] == '-')) {
        negative = text[i] == '-';
        i = i + 1;
    }
    local digits: int = 0;
    local result: long = 0;
    loop ((text[i] >= '0') && (text[i] <= '9')) {
        local digit: long = cast<long>(text[i] - '0');
        if (result > ((PHP_INT_MAX - digit) / 10)) {
            return false;
        }
        result = (result * 10) + digit;
        i = i + 1;
        digits = digits + 1;
    }
    loop (phpIsSpace(text[i])) {
        i = i + 1;
    }
    if ((digits == 0) || (text[i] != 0)) {
        return false;
    }
    if (negative) {
        result = -result;
    }
    *out = result;
    return true;
}

# Compares two numeric strings by value: -1, 0 or 1.
frame phpCompareNumericTexts(left: string, right: string) ret int {
    local a: long = 0;
    local b: long = 0;
    if (phpIsIntegerText(left, &a) && phpIsIntegerText(right, &b)) {
        if (a < b) {
            return -1;
        }
        if (a > b) {
            return 1;
        }
        return 0;
    }
    local x: double = phpNumberText(left);
    local y: double = phpNumberText(right);
    if (x < y) {
        return -1;
    }
    if (x > y) {
        return 1;
    }
    return 0;
}

# $value == "text" under PHP 8 comparison rules.
frame phpLooseEqualsText(value: *JsonValue, text: string) ret bool {
    if (phpIsNull(value)) {
        return text[0] == 0;
    }
    if (value.kind == JsonKind.Bool) {
        return value.boolean == phpTextTruthy(text);
    }
    if (value.kind == JsonKind.Number) {
        if (phpIsNumericText(text)) {
            local whole: long = 0;
            if (value.exact && phpIsIntegerText(text, &whole)) {
                return value.integer == whole;
            }
            return value.number == phpNumberText(text);
        }
        local rendered: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &rendered;
        defer owner.destroy();
        phpAppendString(&rendered, value);
        return strcmp(rendered.toString(), text) == 0;
    }
    if (value.kind == JsonKind.String) {
        if (phpIsNumericText(value.text) && phpIsNumericText(text)) {
            return phpCompareNumericTexts(value.text, text) == 0;
        }
        return strcmp(value.text, text) == 0;
    }
    return false;
}

frame phpKeyEquals(left: *JsonValue, leftIndex: int, right: *JsonValue, rightIndex: int) ret bool {
    local a: StringBuilder = StringBuilder.new(16);
    local aOwner: *StringBuilder = &a;
    defer aOwner.destroy();
    local b: StringBuilder = StringBuilder.new(16);
    local bOwner: *StringBuilder = &b;
    defer bOwner.destroy();
    phpAppendKey(&a, left, leftIndex);
    phpAppendKey(&b, right, rightIndex);
    return strcmp(a.toString(), b.toString()) == 0;
}

# $left == $right under PHP 8 comparison rules.
frame phpLooseEquals(left: *JsonValue, right: *JsonValue) ret bool {
    local leftNull: bool = phpIsNull(left);
    local rightNull: bool = phpIsNull(right);
    if (leftNull && rightNull) {
        return true;
    }
    if (leftNull || rightNull) {
        local other: *JsonValue = left;
        if (leftNull) {
            other = right;
        }
        return !phpTruthy(other) && ((other.kind != JsonKind.String) || (other.text[0] == 0));
    }
    if ((left.kind == JsonKind.Bool) || (right.kind == JsonKind.Bool)) {
        return phpTruthy(left) == phpTruthy(right);
    }
    if ((left.kind == JsonKind.Number) && (right.kind == JsonKind.Number)) {
        if (left.exact && right.exact) {
            return left.integer == right.integer;
        }
        return left.number == right.number;
    }
    if (right.kind == JsonKind.String) {
        if ((left.kind == JsonKind.Number) || (left.kind == JsonKind.String)) {
            return phpLooseEqualsText(left, right.text);
        }
        return false;
    }
    if ((left.kind == JsonKind.String) && (right.kind == JsonKind.Number)) {
        return phpLooseEqualsText(right, left.text);
    }
    if (phpIsArray(left) && phpIsArray(right)) {
        if (left.items.len() != right.items.len()) {
            return false;
        }
        loop (local i: int = 0; i < left.items.len(); i = i + 1) {
            local found: bool = false;
            loop (local j: int = 0; j < right.items.len(); j = j + 1) {
                if (phpKeyEquals(left, i, right, j)) {
                    found = phpLooseEquals(left.items.get(i), right.items.get(j));
                    break;
                }
            }
            if (!found) {
                return false;
            }
        }
        return true;
    }
    return false;
}

# $left === $right: integers and floats are different types, and arrays
# must hold identical pairs in the same order.
frame phpIdentical(left: *JsonValue, right: *JsonValue) ret bool {
    local leftNull: bool = phpIsNull(left);
    local rightNull: bool = phpIsNull(right);
    if (leftNull || rightNull) {
        return leftNull && rightNull;
    }
    if (phpIsArray(left) && phpIsArray(right)) {
        if (left.items.len() != right.items.len()) {
            return false;
        }
        loop (local i: int = 0; i < left.items.len(); i = i + 1) {
            if (!phpKeyEquals(left, i, right, i) || !phpIdentical(left.items.get(i), right.items.get(i))) {
                return false;
            }
        }
        return true;
    }
    if (left.kind != right.kind) {
        return false;
    }
    if (left.kind == JsonKind.Bool) {
        return left.boolean == right.boolean;
    }
    if (left.kind == JsonKind.Number) {
        if (left.exact != right.exact) {
            return false;
        }
        if (left.exact) {
            return left.integer == right.integer;
        }
        return left.number == right.number;
    }
    return strcmp(left.text, right.text) == 0;
}

# trim($text) === '' with PHP's default trim characters.
frame phpIsBlankText(text: string) ret bool {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if (!((ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == '\x0B'))) {
            return false;
        }
    }
    return true;
}

# Laravel's validateRequired failure: null, a blank string or an empty array.
frame phpIsBlank(value: *JsonValue) ret bool {
    if (phpIsNull(value)) {
        return true;
    }
    if (value.kind == JsonKind.String) {
        return phpIsBlankText(value.text);
    }
    if (phpIsArray(value)) {
        return value.items.len() == 0;
    }
    return false;
}

# filter_var($value, FILTER_VALIDATE_INT) !== false.
frame phpFilterInt(value: *JsonValue) ret bool {
    if (phpIsNull(value) || phpIsArray(value)) {
        return false;
    }
    if (value.kind == JsonKind.Bool) {
        return value.boolean;
    }
    local rendered: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &rendered;
    defer owner.destroy();
    phpAppendString(&rendered, value);
    local text: string = rendered.toString();
    local start: int = 0;
    loop (phpIsSpace(text[start])) {
        start = start + 1;
    }
    local end: int = cast<int>(strlen(text));
    loop ((end > start) && phpIsSpace(text[end - 1])) {
        end = end - 1;
    }
    local i: int = start;
    local negative: bool = false;
    if ((i < end) && ((text[i] == '+') || (text[i] == '-'))) {
        negative = text[i] == '-';
        i = i + 1;
    }
    if (i >= end) {
        return false;
    }
    if ((text[i] == '0') && ((i + 1) < end)) {
        return false;
    }
    local result: long = 0;
    loop (i < end) {
        if ((text[i] < '0') || (text[i] > '9')) {
            return false;
        }
        local digit: long = cast<long>(text[i] - '0');
        if (negative) {
            if (result < ((digit - PHP_INT_MAX - 1) / 10)) {
                return false;
            }
            result = (result * 10) - digit;
        } else {
            if (result > ((PHP_INT_MAX - digit) / 10)) {
                return false;
            }
            result = (result * 10) + digit;
        }
        i = i + 1;
    }
    return true;
}
