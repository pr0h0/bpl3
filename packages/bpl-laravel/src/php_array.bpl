# The PHP subset Laravel's array files use: lang/<locale>/<group>.php and
# config/*.php. After an optional `<?php` tag, `declare(strict_types=1);`
# and `use` imports comes `return [...];` (or `array(...)`). Its values are
# expressions over literals and arrays (with `...` unpacking): `.`, `+`,
# `-`, `*`, `/`, `%`, comparisons, `!`, `&&`, `||`, `??`, ternaries, casts,
# `X::class`, the global constants configuration uses, env(), the *_path()
# helpers and the string and array functions call() lists. Expressions
# have no side effects, so both branches of a ternary are evaluated.

import [JsonValue], [JsonKind] from "bpl-json";
import [StringBuilder] from "std/string_builder.bpl";
import [Env] from "std/env.bpl";
import strcmp, strlen, strncmp from "std/c.bpl";
import phpAppendString, phpIdentical, phpIsIntegerText, phpIsNumericText, phpIsSpace, phpLooseEquals, phpNumberText, phpTruthy from "./php_value.bpl";

export phpArrayFile;
export phpConfigFile;

global PHP_ARRAY_ERROR: char[160];

struct PhpArrayReader {
    text: string,
    at: int,
    # The project directory for the *_path() helpers.
    base: string,
    # `use` imports: alias -> fully qualified name (borrowed).
    aliases: *JsonValue,
    # Arrow functions: their body offsets and parameter names (borrowed).
    closures: *JsonValue,
    # The arrow function parameters in scope (borrowed).
    variables: *JsonValue,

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

    frame startsWith(this: *PhpArrayReader, token: string) ret bool {
        return strncmp(&this.text[this.at], token, strlen(token)) == 0;
    }

    frame identStart(ch: char) ret bool {
        return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || (ch == '_') || ((cast<int>(ch) & 128) != 0);
    }

    frame identChar(ch: char) ret bool {
        return PhpArrayReader.identStart(ch) || ((ch >= '0') && (ch <= '9'));
    }

    # A (possibly qualified) name such as `env`, `Str` or `\App\Models\User`.
    frame qualifiedName(this: *PhpArrayReader, out: *StringBuilder) {
        if (this.peek() == '\\') {
            this.at = this.at + 1;
        }
        loop (PhpArrayReader.identChar(this.peek()) || ((this.peek() == '\\') && PhpArrayReader.identStart(this.text[this.at + 1]))) {
            out.appendChar(this.peek());
            this.at = this.at + 1;
        }
    }

    # A name with its first segment replaced by the `use` import it names.
    frame resolveName(this: *PhpArrayReader, raw: string, out: *StringBuilder) {
        local first: StringBuilder = StringBuilder.new(32);
        local firstOwner: *StringBuilder = &first;
        defer firstOwner.destroy();
        local i: int = 0;
        loop ((raw[i] != 0) && (raw[i] != '\\')) {
            first.appendChar(raw[i]);
            i = i + 1;
        }
        local imported: *JsonValue = this.aliases.get(first.toString());
        if (imported == nullptr) {
            out.append(raw);
            return;
        }
        out.append(imported.text);
        out.append(&raw[i]);
    }

    # The value of an expression: literals, arrays, `.` concatenation,
    # arithmetic, comparisons, `!`, `&&`, `||`, `??`, ternaries, casts,
    # constants, `X::class` and the helper functions configuration files
    # call (see call()). Owned by the caller.
    frame expression(this: *PhpArrayReader, depth: int) ret *JsonValue {
        if (depth > 64) {
            this.fail("expression nested too deeply");
        }
        return this.level(0, depth);
    }

    # Parses the right operand while `left` is held, freeing it on a throw.
    frame operand(this: *PhpArrayReader, n: int, depth: int, left: *JsonValue) ret *JsonValue {
        local right: *JsonValue = nullptr;
        try {
            right = this.level(n, depth);
        } catch (message: string) {
            left.destroy();
            throw message;
        }
        return right;
    }

    # Precedence levels, loosest first: 0 ternary, 1 `??`, 2 `||`/`or`,
    # 3 `&&`/`and`, 4 equality, 5 `.`, 6 `+`/`-`, 7 `*`/`/`/`%`, 8 unary.
    frame level(this: *PhpArrayReader, n: int, depth: int) ret *JsonValue {
        if (n >= 8) {
            return this.unary(depth);
        }
        if (n == 0) {
            return this.ternary(depth);
        }
        local left: *JsonValue = this.level(n + 1, depth);
        if (n == 1) {
            this.skip();
            if (!this.startsWith("??")) {
                return left;
            }
            this.at = this.at + 2;
            local fallback: *JsonValue = this.operand(1, depth, left);
            if (left.kind == JsonKind.Null) {
                left.destroy();
                return fallback;
            }
            fallback.destroy();
            return left;
        }
        loop {
            this.skip();
            local op: int = this.binaryOperator(n);
            if (op == 0) {
                return left;
            }
            local right: *JsonValue = this.operand(n + 1, depth, left);
            left = this.apply(op, left, right);
        }
        return left;
    }

    # The operator of level `n` at the cursor (consumed), or 0.
    frame binaryOperator(this: *PhpArrayReader, n: int) ret int {
        local ch: char = this.peek();
        local next: char = this.text[this.at + 1];
        if (n == 2) {
            if (this.startsWith("||")) {
                this.at = this.at + 2;
                return 1;
            }
            if (this.keywordAt("or")) {
                this.at = this.at + 2;
                return 1;
            }
        } else if (n == 3) {
            if (this.startsWith("&&")) {
                this.at = this.at + 2;
                return 2;
            }
            if (this.keywordAt("and")) {
                this.at = this.at + 3;
                return 2;
            }
        } else if (n == 4) {
            if (this.startsWith("===")) {
                this.at = this.at + 3;
                return 3;
            }
            if (this.startsWith("!==")) {
                this.at = this.at + 3;
                return 4;
            }
            if (this.startsWith("==")) {
                this.at = this.at + 2;
                return 5;
            }
            if (this.startsWith("!=") || this.startsWith("<>")) {
                this.at = this.at + 2;
                return 6;
            }
        } else if (n == 5) {
            if ((ch == '.') && (next != '.') && !((next >= '0') && (next <= '9'))) {
                this.at = this.at + 1;
                return 7;
            }
        } else if (n == 6) {
            if (((ch == '+') || (ch == '-')) && (next != '>') && (next != '=') && (next != ch)) {
                this.at = this.at + 1;
                if (ch == '+') {
                    return 8;
                }
                return 9;
            }
        } else if (n == 7) {
            if (((ch == '*') || (ch == '/') || (ch == '%')) && (next != '*') && (next != '=')) {
                this.at = this.at + 1;
                if (ch == '*') {
                    return 10;
                }
                if (ch == '/') {
                    return 11;
                }
                return 12;
            }
        }
        return 0;
    }

    # Applies a binary operator, freeing both operands.
    frame apply(this: *PhpArrayReader, op: int, left: *JsonValue, right: *JsonValue) ret *JsonValue {
        local result: *JsonValue = nullptr;
        if (op == 1) {
            result = JsonValue.newBool(phpTruthy(left) || phpTruthy(right));
        } else if (op == 2) {
            result = JsonValue.newBool(phpTruthy(left) && phpTruthy(right));
        } else if (op == 3) {
            result = JsonValue.newBool(phpIdentical(left, right));
        } else if (op == 4) {
            result = JsonValue.newBool(!phpIdentical(left, right));
        } else if (op == 5) {
            result = JsonValue.newBool(phpLooseEquals(left, right));
        } else if (op == 6) {
            result = JsonValue.newBool(!phpLooseEquals(left, right));
        } else if (op == 7) {
            local text: StringBuilder = StringBuilder.new(32);
            phpAppendString(&text, left);
            phpAppendString(&text, right);
            result = JsonValue.newString(text.toString());
            text.destroy();
        } else {
            local integers: bool = phpExprIsInteger(left) && phpExprIsInteger(right);
            local a: double = phpExprNumber(left);
            local b: double = phpExprNumber(right);
            local x: long = phpExprInteger(left);
            local y: long = phpExprInteger(right);
            if (((op == 11) || (op == 12)) && (b == 0.0)) {
                left.destroy();
                right.destroy();
                if (op == 11) {
                    this.fail("division by zero");
                }
                this.fail("modulo by zero");
            }
            if (op == 12) {
                result = JsonValue.newInt(x % y);
            } else if (op == 11) {
                if (integers && ((x % y) == 0)) {
                    result = JsonValue.newInt(x / y);
                } else {
                    result = JsonValue.newNumber(a / b);
                }
            } else if (integers) {
                if (op == 8) {
                    result = JsonValue.newInt(x + y);
                } else if (op == 9) {
                    result = JsonValue.newInt(x - y);
                } else {
                    result = JsonValue.newInt(x * y);
                }
            } else if (op == 8) {
                result = JsonValue.newNumber(a + b);
            } else if (op == 9) {
                result = JsonValue.newNumber(a - b);
            } else {
                result = JsonValue.newNumber(a * b);
            }
        }
        left.destroy();
        right.destroy();
        return result;
    }

    frame ternary(this: *PhpArrayReader, depth: int) ret *JsonValue {
        local condition: *JsonValue = this.level(1, depth);
        this.skip();
        if ((this.peek() != '?') || (this.text[this.at + 1] == '?')) {
            return condition;
        }
        this.at = this.at + 1;
        this.skip();
        if (this.peek() == ':') {
            this.at = this.at + 1;
            local other: *JsonValue = this.operand(0, depth, condition);
            if (phpTruthy(condition)) {
                other.destroy();
                return condition;
            }
            condition.destroy();
            return other;
        }
        local yes: *JsonValue = this.operand(0, depth, condition);
        this.skip();
        if (this.peek() != ':') {
            condition.destroy();
            yes.destroy();
            this.fail("expected : in the ternary expression");
        }
        this.at = this.at + 1;
        local no: *JsonValue = nullptr;
        try {
            no = this.level(0, depth);
        } catch (message: string) {
            condition.destroy();
            yes.destroy();
            throw message;
        }
        local chosen: bool = phpTruthy(condition);
        condition.destroy();
        if (chosen) {
            no.destroy();
            return yes;
        }
        yes.destroy();
        return no;
    }

    # A cast such as `(int)` at the cursor (consumed): 1 int, 2 bool,
    # 3 string, 4 float, 5 array, or 0.
    frame castAt(this: *PhpArrayReader) ret int {
        local j: int = this.at + 1;
        loop ((this.text[j] == ' ') || (this.text[j] == '\t')) {
            j = j + 1;
        }
        local word: char[12];
        local length: int = 0;
        loop ((length < 11) && (this.text[j] >= 'a') && (this.text[j] <= 'z')) {
            word[length] = this.text[j];
            length = length + 1;
            j = j + 1;
        }
        word[length] = 0;
        loop ((this.text[j] == ' ') || (this.text[j] == '\t')) {
            j = j + 1;
        }
        if (this.text[j] != ')') {
            return 0;
        }
        local name: string = cast<string>(&word[0]);
        local kind: int = 0;
        if ((strcmp(name, "int") == 0) || (strcmp(name, "integer") == 0)) {
            kind = 1;
        } else if ((strcmp(name, "bool") == 0) || (strcmp(name, "boolean") == 0)) {
            kind = 2;
        } else if (strcmp(name, "string") == 0) {
            kind = 3;
        } else if ((strcmp(name, "float") == 0) || (strcmp(name, "double") == 0)) {
            kind = 4;
        } else if (strcmp(name, "array") == 0) {
            kind = 5;
        }
        if (kind != 0) {
            this.at = j + 1;
        }
        return kind;
    }

    frame unary(this: *PhpArrayReader, depth: int) ret *JsonValue {
        this.skip();
        local ch: char = this.peek();
        if ((ch == '!') && (this.text[this.at + 1] != '=')) {
            this.at = this.at + 1;
            local value: *JsonValue = this.unary(depth);
            local truthy: bool = phpTruthy(value);
            value.destroy();
            return JsonValue.newBool(!truthy);
        }
        if ((ch == '-') || (ch == '+')) {
            this.at = this.at + 1;
            local value: *JsonValue = this.unary(depth);
            if (ch == '+') {
                return phpExprCast(4 + (cast<int>(phpExprIsInteger(value)) * 2), value);
            }
            local negated: *JsonValue = nullptr;
            if (phpExprIsInteger(value)) {
                negated = JsonValue.newInt(0 - phpExprInteger(value));
            } else {
                negated = JsonValue.newNumber(0.0 - phpExprNumber(value));
            }
            value.destroy();
            return negated;
        }
        if (ch == '(') {
            local kind: int = this.castAt();
            if (kind != 0) {
                return phpExprCast(kind, this.unary(depth));
            }
            this.at = this.at + 1;
            local inner: *JsonValue = this.expression(depth + 1);
            this.skip();
            if (this.peek() != ')') {
                inner.destroy();
                this.fail("expected )");
            }
            this.at = this.at + 1;
            return inner;
        }
        return this.primary(depth);
    }

    frame primary(this: *PhpArrayReader, depth: int) ret *JsonValue {
        local ch: char = this.peek();
        if ((ch == '\'') || (ch == '"')) {
            local text: StringBuilder = StringBuilder.new(32);
            local textOwner: *StringBuilder = &text;
            defer textOwner.destroy();
            if (ch == '\'') {
                this.singleQuoted(&text);
            } else {
                this.doubleQuoted(&text);
            }
            return JsonValue.newString(text.toString());
        }
        if (ch == '[') {
            this.at = this.at + 1;
            return this.members(']', depth + 1);
        }
        if (((ch >= '0') && (ch <= '9')) || ((ch == '.') && (this.text[this.at + 1] >= '0') && (this.text[this.at + 1] <= '9'))) {
            return this.number();
        }
        if ((ch == '$') && PhpArrayReader.identStart(this.text[this.at + 1])) {
            local start: int = this.at;
            this.at = this.at + 1;
            local variable: StringBuilder = StringBuilder.new(16);
            local variableOwner: *StringBuilder = &variable;
            defer variableOwner.destroy();
            loop (PhpArrayReader.identChar(this.peek())) {
                variable.appendChar(this.peek());
                this.at = this.at + 1;
            }
            local bound: *JsonValue = this.variables.get(variable.toString());
            if (bound == nullptr) {
                this.at = start;
                local message: StringBuilder = StringBuilder.new(48);
                local messageOwner: *StringBuilder = &message;
                defer messageOwner.destroy();
                message.append("undefined variable $");
                message.append(variable.toString());
                this.fail(message.toString());
            }
            return bound.clone();
        }
        if (!PhpArrayReader.identStart(ch) && (ch != '\\')) {
            this.fail("unexpected value");
        }
        if (this.keywordAt("static")) {
            local after: int = this.at;
            this.at = this.at + 6;
            this.skip();
            if (!this.keywordAt("fn")) {
                this.at = after;
            }
        }
        if (this.keywordAt("fn")) {
            return this.arrowFunction(depth);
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
        local start: int = this.at;
        local raw: StringBuilder = StringBuilder.new(32);
        local rawOwner: *StringBuilder = &raw;
        defer rawOwner.destroy();
        this.qualifiedName(&raw);
        this.skip();
        if ((this.peek() == '(') && (strcmp(raw.toString(), "array") == 0)) {
            this.at = this.at + 1;
            return this.members(')', depth + 1);
        }
        if (this.startsWith("::")) {
            this.at = this.at + 2;
            this.skip();
            local member: StringBuilder = StringBuilder.new(32);
            local memberOwner: *StringBuilder = &member;
            defer memberOwner.destroy();
            loop (PhpArrayReader.identChar(this.peek())) {
                member.appendChar(this.peek());
                this.at = this.at + 1;
            }
            local resolved: StringBuilder = StringBuilder.new(64);
            local resolvedOwner: *StringBuilder = &resolved;
            defer resolvedOwner.destroy();
            this.resolveName(raw.toString(), &resolved);
            if (phpExprLowerEquals(member.toString(), "class")) {
                return JsonValue.newString(resolved.toString());
            }
            resolved.append("::");
            resolved.append(member.toString());
            this.skip();
            if (this.peek() == '(') {
                local lowered: StringBuilder = StringBuilder.new(64);
                local loweredOwner: *StringBuilder = &lowered;
                defer loweredOwner.destroy();
                phpExprAppendLower(&lowered, resolved.toString());
                return this.invoke(lowered.toString(), this.arguments(depth), start);
            }
            # Class constants have no class to read them from; they stand
            # for themselves (configuration only uses them as keys).
            return JsonValue.newString(resolved.toString());
        }
        if (this.peek() == '(') {
            local lowered: StringBuilder = StringBuilder.new(32);
            local loweredOwner: *StringBuilder = &lowered;
            defer loweredOwner.destroy();
            phpExprAppendLower(&lowered, raw.toString());
            return this.invoke(lowered.toString(), this.arguments(depth), start);
        }
        local constant: *JsonValue = phpExprConstant(raw.toString());
        if (constant == nullptr) {
            this.at = start;
            local message: StringBuilder = StringBuilder.new(48);
            local messageOwner: *StringBuilder = &message;
            defer messageOwner.destroy();
            message.append("undefined constant ");
            message.append(raw.toString());
            this.fail(message.toString());
        }
        return constant;
    }

    # `fn ($value) => expression`: the body is checked with its parameters
    # bound to null and kept as a closure value that array_filter() calls.
    frame arrowFunction(this: *PhpArrayReader, depth: int) ret *JsonValue {
        this.at = this.at + 2;
        this.expect('(', "expected ( after fn");
        local closure: *JsonValue = JsonValue.newObject();
        local parameters: *JsonValue = JsonValue.newArray();
        closure.set("parameters", parameters);
        try {
            loop {
                this.skip();
                if (this.peek() == ')') {
                    this.at = this.at + 1;
                    break;
                }
                # An optional type before the parameter.
                if (this.peek() == '?') {
                    this.at = this.at + 1;
                }
                local ignored: StringBuilder = StringBuilder.new(16);
                this.qualifiedName(&ignored);
                ignored.destroy();
                this.skip();
                if ((this.peek() != '$') || !PhpArrayReader.identStart(this.text[this.at + 1])) {
                    this.fail("expected a parameter");
                }
                this.at = this.at + 1;
                local name: StringBuilder = StringBuilder.new(16);
                loop (PhpArrayReader.identChar(this.peek())) {
                    name.appendChar(this.peek());
                    this.at = this.at + 1;
                }
                parameters.push(JsonValue.newString(name.toString()));
                this.variables.set(name.toString(), JsonValue.newNull());
                name.destroy();
                this.skip();
                if (this.peek() == ',') {
                    this.at = this.at + 1;
                } else if (this.peek() != ')') {
                    this.fail("expected , or ) in the parameter list");
                }
            }
            this.skip();
            if (this.peek() == ':') {
                this.at = this.at + 1;
                this.skip();
                if (this.peek() == '?') {
                    this.at = this.at + 1;
                }
                local ignored: StringBuilder = StringBuilder.new(16);
                this.qualifiedName(&ignored);
                ignored.destroy();
                this.skip();
            }
            if (!this.startsWith("=>")) {
                this.fail("expected => in the arrow function");
            }
            this.at = this.at + 2;
            closure.setInt("start", cast<long>(this.at));
            local checked: *JsonValue = this.expression(depth + 1);
            checked.destroy();
        } catch (message: string) {
            closure.destroy();
            throw message;
        }
        local marker: StringBuilder = StringBuilder.new(8);
        marker.appendChar(cast<char>(1));
        marker.appendInt(this.closures.len());
        this.closures.push(closure);
        local result: *JsonValue = JsonValue.newString(marker.toString());
        marker.destroy();
        return result;
    }

    # The closure a value made by arrowFunction() names, or nullptr.
    frame closureOf(this: *PhpArrayReader, value: *JsonValue) ret *JsonValue {
        if ((value.kind != JsonKind.String) || (value.text[0] != cast<char>(1))) {
            return nullptr;
        }
        local index: int = 0;
        loop (local i: int = 1; value.text[i] != 0; i = i + 1) {
            index = (index * 10) + cast<int>(value.text[i] - '0');
        }
        return this.closures.at(index);
    }

    # Calls a closure with up to two arguments (borrowed).
    frame callClosure(this: *PhpArrayReader, closure: *JsonValue, first: *JsonValue, second: *JsonValue) ret *JsonValue {
        local parameters: *JsonValue = closure.get("parameters");
        if (parameters.len() > 0) {
            this.variables.set(parameters.at(0).text, first.clone());
        }
        if ((parameters.len() > 1) && (second != nullptr)) {
            this.variables.set(parameters.at(1).text, second.clone());
        }
        local saved: int = this.at;
        this.at = cast<int>(closure.get("start").asLong(0));
        local result: *JsonValue = this.expression(1);
        this.at = saved;
        return result;
    }

    # A parenthesized argument list as a PHP list (owned).
    frame arguments(this: *PhpArrayReader, depth: int) ret *JsonValue {
        this.at = this.at + 1;
        local args: *JsonValue = JsonValue.newArray();
        try {
            loop {
                this.skip();
                if (this.peek() == ')') {
                    this.at = this.at + 1;
                    return args;
                }
                args.push(this.expression(depth + 1));
                this.skip();
                if (this.peek() == ',') {
                    this.at = this.at + 1;
                } else if (this.peek() != ')') {
                    this.fail("expected , or ) in the argument list");
                }
            }
        } catch (message: string) {
            args.destroy();
            throw message;
        }
        return args;
    }

    # Calls `name` (lowercase) with `args`, which it frees.
    frame invoke(this: *PhpArrayReader, name: string, args: *JsonValue, start: int) ret *JsonValue {
        local result: *JsonValue = nullptr;
        try {
            result = this.call(name, args, start);
        } catch (message: string) {
            args.destroy();
            throw message;
        }
        args.destroy();
        return result;
    }

    frame arity(this: *PhpArrayReader, args: *JsonValue, least: int, most: int, start: int) {
        if ((args.len() < least) || (args.len() > most)) {
            this.at = start;
            this.fail("wrong number of arguments");
        }
    }

    frame argText(args: *JsonValue, index: int, out: *StringBuilder) {
        phpAppendString(out, args.at(index));
    }

    # The helpers configuration files call: env(), the *_path() helpers,
    # trim/rtrim/ltrim, explode, implode, array_filter, array_merge,
    # array_values, str_replace, strtolower/strtoupper, ucfirst/lcfirst,
    # parse_url, intval/boolval/strval/floatval, extension_loaded (always
    # false: no PHP extensions) and Str::slug/lower/upper.
    frame call(this: *PhpArrayReader, name: string, args: *JsonValue, start: int) ret *JsonValue {
        local text: StringBuilder = StringBuilder.new(64);
        local textOwner: *StringBuilder = &text;
        defer textOwner.destroy();
        if (strcmp(name, "env") == 0) {
            this.arity(args, 1, 2, start);
            PhpArrayReader.argText(args, 0, &text);
            local fallback: *JsonValue = nullptr;
            if (args.len() > 1) {
                fallback = args.at(1).clone();
            }
            return phpExprEnv(text.toString(), fallback);
        }
        local folder: string = phpExprPathFolder(name);
        if (folder != nullptr) {
            this.arity(args, 0, 1, start);
            local sub: StringBuilder = StringBuilder.new(32);
            local subOwner: *StringBuilder = &sub;
            defer subOwner.destroy();
            if (args.len() > 0) {
                PhpArrayReader.argText(args, 0, &sub);
            }
            phpExprAppendPath(&text, this.base, folder, sub.toString());
            return JsonValue.newString(text.toString());
        }
        if ((strcmp(name, "trim") == 0) || (strcmp(name, "rtrim") == 0) || (strcmp(name, "ltrim") == 0) || (strcmp(name, "chop") == 0)) {
            this.arity(args, 1, 2, start);
            local chars: StringBuilder = StringBuilder.new(8);
            local charsOwner: *StringBuilder = &chars;
            defer charsOwner.destroy();
            if (args.len() > 1) {
                PhpArrayReader.argText(args, 1, &chars);
            } else {
                chars.append(" \n\r\t");
                chars.appendChar(cast<char>(11));
            }
            local subject: StringBuilder = StringBuilder.new(32);
            local subjectOwner: *StringBuilder = &subject;
            defer subjectOwner.destroy();
            PhpArrayReader.argText(args, 0, &subject);
            local value: string = subject.toString();
            local first: int = 0;
            local last: int = cast<int>(strlen(value));
            if ((name[0] != 'r') && (name[0] != 'c')) {
                loop ((first < last) && phpExprHasChar(chars.toString(), value[first])) {
                    first = first + 1;
                }
            }
            if (name[0] != 'l') {
                loop ((last > first) && phpExprHasChar(chars.toString(), value[last - 1])) {
                    last = last - 1;
                }
            }
            loop (local i: int = first; i < last; i = i + 1) {
                text.appendChar(value[i]);
            }
            return JsonValue.newString(text.toString());
        }
        if (strcmp(name, "explode") == 0) {
            this.arity(args, 2, 3, start);
            local separator: StringBuilder = StringBuilder.new(8);
            local separatorOwner: *StringBuilder = &separator;
            defer separatorOwner.destroy();
            PhpArrayReader.argText(args, 0, &separator);
            if (separator.len() == 0) {
                this.at = start;
                this.fail("explode() separator cannot be empty");
            }
            # No limit is -1; PHP treats a limit of 0 as 1.
            local limit: long = -1;
            if (args.len() > 2) {
                limit = phpExprInteger(args.at(2));
                if (limit < 0) {
                    this.at = start;
                    this.fail("negative explode() limits are not supported");
                }
                if (limit == 0) {
                    limit = 1;
                }
            }
            PhpArrayReader.argText(args, 1, &text);
            local value: string = text.toString();
            local sep: string = separator.toString();
            local width: int = separator.len();
            local result: *JsonValue = JsonValue.newObject();
            local piece: StringBuilder = StringBuilder.new(32);
            local index: long = 0;
            local i: int = 0;
            loop {
                local ends: bool = value[i] == 0;
                local splits: bool = !ends && (strncmp(&value[i], sep, cast<ulong>(width)) == 0) && ((limit < 0) || (index < (limit - 1)));
                if (ends || splits) {
                    local key: StringBuilder = StringBuilder.new(8);
                    key.appendLong(index);
                    result.set(key.toString(), JsonValue.newString(piece.toString()));
                    key.destroy();
                    index = index + 1;
                    piece.clear();
                    if (ends) {
                        break;
                    }
                    i = i + width;
                } else {
                    piece.appendChar(value[i]);
                    i = i + 1;
                }
            }
            piece.destroy();
            return result;
        }
        if ((strcmp(name, "implode") == 0) || (strcmp(name, "join") == 0)) {
            this.arity(args, 2, 2, start);
            local list: *JsonValue = args.at(1);
            if (list.kind != JsonKind.Object) {
                this.at = start;
                this.fail("implode() expects an array");
            }
            loop (local i: int = 0; i < list.len(); i = i + 1) {
                if (i > 0) {
                    PhpArrayReader.argText(args, 0, &text);
                }
                phpAppendString(&text, list.at(i));
            }
            return JsonValue.newString(text.toString());
        }
        if (strcmp(name, "array_filter") == 0) {
            this.arity(args, 1, 3, start);
            local list: *JsonValue = args.at(0);
            if (list.kind != JsonKind.Object) {
                this.at = start;
                this.fail("expected an array argument");
            }
            local closure: *JsonValue = nullptr;
            if ((args.len() > 1) && (args.at(1).kind != JsonKind.Null)) {
                closure = this.closureOf(args.at(1));
                if (closure == nullptr) {
                    this.at = start;
                    this.fail("array_filter() callbacks must be arrow functions");
                }
            }
            # ARRAY_FILTER_USE_BOTH is 1 and ARRAY_FILTER_USE_KEY is 2.
            local mode: long = 0;
            if (args.len() > 2) {
                mode = phpExprInteger(args.at(2));
            }
            local result: *JsonValue = JsonValue.newObject();
            try {
                loop (local i: int = 0; i < list.len(); i = i + 1) {
                    local keep: bool = false;
                    if (closure == nullptr) {
                        keep = phpTruthy(list.at(i));
                    } else {
                        local key: *JsonValue = phpExprKeyValue(list.keyAt(i));
                        local verdict: *JsonValue = nullptr;
                        try {
                            if (mode == 2) {
                                verdict = this.callClosure(closure, key, nullptr);
                            } else if (mode == 1) {
                                verdict = this.callClosure(closure, list.at(i), key);
                            } else {
                                verdict = this.callClosure(closure, list.at(i), nullptr);
                            }
                        } catch (message: string) {
                            key.destroy();
                            throw message;
                        }
                        key.destroy();
                        keep = phpTruthy(verdict);
                        verdict.destroy();
                    }
                    if (keep) {
                        result.set(list.keyAt(i), list.at(i).clone());
                    }
                }
            } catch (message: string) {
                result.destroy();
                throw message;
            }
            return result;
        }
        if (strcmp(name, "array_values") == 0) {
            this.arity(args, 1, 1, start);
            local list: *JsonValue = args.at(0);
            if (list.kind != JsonKind.Object) {
                this.at = start;
                this.fail("expected an array argument");
            }
            local result: *JsonValue = JsonValue.newObject();
            local index: long = 0;
            loop (local i: int = 0; i < list.len(); i = i + 1) {
                local key: StringBuilder = StringBuilder.new(8);
                key.appendLong(index);
                result.set(key.toString(), list.at(i).clone());
                key.destroy();
                index = index + 1;
            }
            return result;
        }
        if (strcmp(name, "array_merge") == 0) {
            local result: *JsonValue = JsonValue.newObject();
            local next: long = 0;
            loop (local a: int = 0; a < args.len(); a = a + 1) {
                if (args.at(a).kind != JsonKind.Object) {
                    result.destroy();
                    this.at = start;
                    this.fail("array_merge() expects arrays");
                }
                phpExprAppendArray(result, args.at(a), &next);
            }
            return result;
        }
        if (strcmp(name, "str_replace") == 0) {
            this.arity(args, 3, 3, start);
            local search: StringBuilder = StringBuilder.new(16);
            local searchOwner: *StringBuilder = &search;
            defer searchOwner.destroy();
            local replace: StringBuilder = StringBuilder.new(16);
            local replaceOwner: *StringBuilder = &replace;
            defer replaceOwner.destroy();
            local subject: StringBuilder = StringBuilder.new(32);
            local subjectOwner: *StringBuilder = &subject;
            defer subjectOwner.destroy();
            PhpArrayReader.argText(args, 0, &search);
            PhpArrayReader.argText(args, 1, &replace);
            PhpArrayReader.argText(args, 2, &subject);
            phpExprReplace(&text, subject.toString(), search.toString(), replace.toString());
            return JsonValue.newString(text.toString());
        }
        if ((strcmp(name, "strtolower") == 0) || (strcmp(name, "illuminate\\support\\str::lower") == 0) || (strcmp(name, "str::lower") == 0)) {
            this.arity(args, 1, 1, start);
            local subject: StringBuilder = StringBuilder.new(32);
            local subjectOwner: *StringBuilder = &subject;
            defer subjectOwner.destroy();
            PhpArrayReader.argText(args, 0, &subject);
            phpExprAppendLower(&text, subject.toString());
            return JsonValue.newString(text.toString());
        }
        if ((strcmp(name, "strtoupper") == 0) || (strcmp(name, "illuminate\\support\\str::upper") == 0) || (strcmp(name, "str::upper") == 0) || (strcmp(name, "ucfirst") == 0) || (strcmp(name, "lcfirst") == 0)) {
            this.arity(args, 1, 1, start);
            PhpArrayReader.argText(args, 0, &text);
            local value: string = text.toString();
            local whole: bool = (name[0] != 'u') && (name[0] != 'l');
            loop (local i: int = 0; value[i] != 0; i = i + 1) {
                if ((name[0] == 'l') && (value[i] >= 'A') && (value[i] <= 'Z')) {
                    value[i] = cast<char>(value[i] + 32);
                } else if ((name[0] != 'l') && (value[i] >= 'a') && (value[i] <= 'z')) {
                    value[i] = cast<char>(value[i] - 32);
                }
                if (!whole) {
                    break;
                }
            }
            return JsonValue.newString(value);
        }
        if ((strcmp(name, "illuminate\\support\\str::slug") == 0) || (strcmp(name, "str::slug") == 0)) {
            this.arity(args, 1, 2, start);
            local subject: StringBuilder = StringBuilder.new(32);
            local subjectOwner: *StringBuilder = &subject;
            defer subjectOwner.destroy();
            local separator: StringBuilder = StringBuilder.new(4);
            local separatorOwner: *StringBuilder = &separator;
            defer separatorOwner.destroy();
            PhpArrayReader.argText(args, 0, &subject);
            if (args.len() > 1) {
                PhpArrayReader.argText(args, 1, &separator);
            } else {
                separator.appendChar('-');
            }
            phpExprSlug(&text, subject.toString(), separator.toString());
            return JsonValue.newString(text.toString());
        }
        if (strcmp(name, "parse_url") == 0) {
            this.arity(args, 1, 2, start);
            PhpArrayReader.argText(args, 0, &text);
            local component: long = -1;
            if (args.len() > 1) {
                component = phpExprInteger(args.at(1));
            }
            return phpExprParseUrl(text.toString(), component);
        }
        if (strcmp(name, "intval") == 0) {
            this.arity(args, 1, 1, start);
            return phpExprCast(1, args.at(0).clone());
        }
        if (strcmp(name, "boolval") == 0) {
            this.arity(args, 1, 1, start);
            return phpExprCast(2, args.at(0).clone());
        }
        if (strcmp(name, "strval") == 0) {
            this.arity(args, 1, 1, start);
            return phpExprCast(3, args.at(0).clone());
        }
        if (strcmp(name, "floatval") == 0) {
            this.arity(args, 1, 1, start);
            return phpExprCast(4, args.at(0).clone());
        }
        if (strcmp(name, "extension_loaded") == 0) {
            this.arity(args, 1, 1, start);
            return JsonValue.newBool(false);
        }
        this.at = start;
        local message: StringBuilder = StringBuilder.new(48);
        local messageOwner: *StringBuilder = &message;
        defer messageOwner.destroy();
        message.append("unsupported function ");
        message.append(name);
        message.append("()");
        this.fail(message.toString());
        return nullptr;
    }

    # The elements of an array up to `close`, as an object whose keys are
    # the PHP keys (integer keys as decimal text, implicit keys counting up
    # from the largest integer key so far). `...$array` unpacks an array.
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
                if (this.startsWith("...")) {
                    this.at = this.at + 3;
                    local spread: *JsonValue = this.expression(depth);
                    if (spread.kind != JsonKind.Object) {
                        spread.destroy();
                        this.fail("only arrays can be unpacked");
                    }
                    phpExprAppendArray(result, spread, &next);
                    spread.destroy();
                } else {
                    local item: *JsonValue = this.expression(depth);
                    this.skip();
                    key.clear();
                    if ((this.peek() == '=') && (this.text[this.at + 1] == '>')) {
                        this.at = this.at + 2;
                        if (item.kind == JsonKind.String) {
                            key.append(item.text);
                            # PHP casts decimal integer strings to integer keys.
                            local parsed: long = 0;
                            if (phpExprIntegerKey(item.text, &parsed) && (parsed >= next)) {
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
                        item = this.expression(depth);
                        this.skip();
                    } else {
                        key.appendLong(next);
                        next = next + 1;
                    }
                    result.set(key.toString(), item);
                }
                this.skip();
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

# Whether a value acts as a PHP integer in arithmetic.
frame phpExprIsInteger(value: *JsonValue) ret bool {
    if ((value.kind == JsonKind.Null) || (value.kind == JsonKind.Bool)) {
        return true;
    }
    if (value.kind == JsonKind.Number) {
        return value.exact;
    }
    if (value.kind == JsonKind.String) {
        local parsed: long = 0;
        return phpIsIntegerText(value.text, &parsed);
    }
    return false;
}

# The leading number of a string, as PHP's numeric conversions read it.
frame phpExprLeadingNumber(text: string) ret double {
    local i: int = 0;
    loop (phpIsSpace(text[i])) {
        i = i + 1;
    }
    local digits: StringBuilder = StringBuilder.new(24);
    local start: int = i;
    if ((text[i] == '-') || (text[i] == '+')) {
        digits.appendChar(text[i]);
        i = i + 1;
    }
    local seen: bool = false;
    loop (((text[i] >= '0') && (text[i] <= '9')) || ((text[i] == '.') && !seen)) {
        if (text[i] == '.') {
            seen = true;
        }
        digits.appendChar(text[i]);
        i = i + 1;
    }
    if (((text[i] == 'e') || (text[i] == 'E')) && (i > start)) {
        local j: int = i + 1;
        if ((text[j] == '-') || (text[j] == '+')) {
            j = j + 1;
        }
        if ((text[j] >= '0') && (text[j] <= '9')) {
            loop (i < j) {
                digits.appendChar(text[i]);
                i = i + 1;
            }
            loop ((text[i] >= '0') && (text[i] <= '9')) {
                digits.appendChar(text[i]);
                i = i + 1;
            }
        }
    }
    local value: double = 0.0;
    if (phpIsNumericText(digits.toString())) {
        value = phpNumberText(digits.toString());
    }
    digits.destroy();
    return value;
}

frame phpExprNumber(value: *JsonValue) ret double {
    if (value.kind == JsonKind.Number) {
        return value.number;
    }
    if (value.kind == JsonKind.Bool) {
        if (value.boolean) {
            return 1.0;
        }
        return 0.0;
    }
    if (value.kind == JsonKind.String) {
        return phpExprLeadingNumber(value.text);
    }
    if ((value.kind == JsonKind.Object) || (value.kind == JsonKind.Array)) {
        if (value.len() > 0) {
            return 1.0;
        }
    }
    return 0.0;
}

frame phpExprInteger(value: *JsonValue) ret long {
    if ((value.kind == JsonKind.Number) && value.exact) {
        return value.integer;
    }
    return cast<long>(phpExprNumber(value));
}

# (int), (bool), (string), (float) and (array) casts (kinds 1-5); 6 keeps
# an integer for unary plus. Frees `value`.
frame phpExprCast(kind: int, value: *JsonValue) ret *JsonValue {
    local result: *JsonValue = nullptr;
    if ((kind == 1) || (kind == 6)) {
        result = JsonValue.newInt(phpExprInteger(value));
    } else if (kind == 2) {
        result = JsonValue.newBool(phpTruthy(value));
    } else if (kind == 3) {
        local text: StringBuilder = StringBuilder.new(32);
        phpAppendString(&text, value);
        result = JsonValue.newString(text.toString());
        text.destroy();
    } else if (kind == 4) {
        result = JsonValue.newNumber(phpExprNumber(value));
    } else {
        if (value.kind == JsonKind.Object) {
            return value;
        }
        result = JsonValue.newObject();
        if (value.kind != JsonKind.Null) {
            result.set("0", value);
            return result;
        }
    }
    value.destroy();
    return result;
}

frame phpExprAppendLower(out: *StringBuilder, text: string) {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if ((ch >= 'A') && (ch <= 'Z')) {
            ch = cast<char>(ch + 32);
        }
        out.appendChar(ch);
    }
}

frame phpExprLowerEquals(text: string, lower: string) ret bool {
    local i: int = 0;
    loop ((text[i] != 0) && (lower[i] != 0)) {
        local ch: char = text[i];
        if ((ch >= 'A') && (ch <= 'Z')) {
            ch = cast<char>(ch + 32);
        }
        if (ch != lower[i]) {
            return false;
        }
        i = i + 1;
    }
    return text[i] == lower[i];
}

frame phpExprHasChar(set: string, ch: char) ret bool {
    loop (local i: int = 0; set[i] != 0; i = i + 1) {
        if (set[i] == ch) {
            return true;
        }
    }
    return false;
}

# The global constants configuration files use: the syslog facilities
# (LOG_USER, LOG_LOCAL0-7, ...), PHP_URL_*, PHP_EOL, DIRECTORY_SEPARATOR
# and PHP_INT_MAX/PHP_INT_SIZE. Owned; nullptr for others.
frame phpExprConstant(raw: string) ret *JsonValue {
    local name: string = raw;
    local facilities: string[12] = ["LOG_KERN", "LOG_USER", "LOG_MAIL", "LOG_DAEMON", "LOG_AUTH", "LOG_SYSLOG", "LOG_LPR", "LOG_NEWS", "LOG_UUCP", "LOG_CRON", "LOG_AUTHPRIV", "LOG_FTP"];
    loop (local i: int = 0; i < 12; i = i + 1) {
        if (strcmp(name, facilities[i]) == 0) {
            return JsonValue.newInt(cast<long>(i * 8));
        }
    }
    if ((strncmp(name, "LOG_LOCAL", 9) == 0) && (name[9] >= '0') && (name[9] <= '7') && (name[10] == 0)) {
        return JsonValue.newInt(cast<long>(128 + (cast<int>(name[9] - '0') * 8)));
    }
    local parts: string[8] = ["PHP_URL_SCHEME", "PHP_URL_HOST", "PHP_URL_PORT", "PHP_URL_USER", "PHP_URL_PASS", "PHP_URL_PATH", "PHP_URL_QUERY", "PHP_URL_FRAGMENT"];
    loop (local i: int = 0; i < 8; i = i + 1) {
        if (strcmp(name, parts[i]) == 0) {
            return JsonValue.newInt(cast<long>(i));
        }
    }
    if (strcmp(name, "ARRAY_FILTER_USE_BOTH") == 0) {
        return JsonValue.newInt(1);
    }
    if (strcmp(name, "ARRAY_FILTER_USE_KEY") == 0) {
        return JsonValue.newInt(2);
    }
    if (strcmp(name, "PHP_EOL") == 0) {
        return JsonValue.newString("\n");
    }
    if (strcmp(name, "DIRECTORY_SEPARATOR") == 0) {
        return JsonValue.newString("/");
    }
    if (strcmp(name, "PHP_INT_MAX") == 0) {
        return JsonValue.newInt(9223372036854775807);
    }
    if (strcmp(name, "PHP_INT_SIZE") == 0) {
        return JsonValue.newInt(8);
    }
    return nullptr;
}

# env($key, $default): the variable with Env's true/false/null/empty words
# and surrounding quotes removed, else the default (owned, or nullptr for
# null).
frame phpExprEnv(variable: string, fallback: *JsonValue) ret *JsonValue {
    local text: string = Env.get(variable);
    if (text == nullptr) {
        if (fallback == nullptr) {
            return JsonValue.newNull();
        }
        return fallback;
    }
    if (fallback != nullptr) {
        fallback.destroy();
    }
    local lowered: StringBuilder = StringBuilder.new(16);
    local owner: *StringBuilder = &lowered;
    defer owner.destroy();
    phpExprAppendLower(&lowered, text);
    local word: string = lowered.toString();
    if ((strcmp(word, "true") == 0) || (strcmp(word, "(true)") == 0)) {
        return JsonValue.newBool(true);
    }
    if ((strcmp(word, "false") == 0) || (strcmp(word, "(false)") == 0)) {
        return JsonValue.newBool(false);
    }
    if ((strcmp(word, "empty") == 0) || (strcmp(word, "(empty)") == 0)) {
        return JsonValue.newString("");
    }
    if ((strcmp(word, "null") == 0) || (strcmp(word, "(null)") == 0)) {
        return JsonValue.newNull();
    }
    local length: int = cast<int>(strlen(text));
    if ((length >= 2) && ((text[0] == '"') || (text[0] == '\'')) && (text[length - 1] == text[0])) {
        local inner: StringBuilder = StringBuilder.new(length);
        loop (local i: int = 1; i < (length - 1); i = i + 1) {
            inner.appendChar(text[i]);
        }
        local value: *JsonValue = JsonValue.newString(inner.toString());
        inner.destroy();
        return value;
    }
    return JsonValue.newString(text);
}

# The folder of a *_path() helper under the base path ("" for base_path),
# or nullptr for other names.
frame phpExprPathFolder(name: string) ret string {
    if (strcmp(name, "base_path") == 0) {
        return "";
    }
    if (strcmp(name, "storage_path") == 0) {
        return "storage";
    }
    if (strcmp(name, "database_path") == 0) {
        return "database";
    }
    if (strcmp(name, "public_path") == 0) {
        return "public";
    }
    if (strcmp(name, "resource_path") == 0) {
        return "resources";
    }
    if (strcmp(name, "app_path") == 0) {
        return "app";
    }
    if (strcmp(name, "config_path") == 0) {
        return "config";
    }
    if (strcmp(name, "lang_path") == 0) {
        return "lang";
    }
    return nullptr;
}

# Application::joinPaths for base/folder/sub. A base of "." (or none)
# gives project-relative paths such as storage/logs/laravel.log, the form
# the rest of the package uses.
frame phpExprAppendPath(out: *StringBuilder, base: string, folder: string, sub: string) {
    local relative: bool = (base == nullptr) || (base[0] == 0) || (strcmp(base, ".") == 0);
    if (!relative) {
        out.append(base);
        local length: int = cast<int>(strlen(base));
        if ((folder[0] != 0) && (base[length - 1] != '/')) {
            out.appendChar('/');
        }
    }
    out.append(folder);
    if (sub[0] != 0) {
        local i: int = 0;
        loop (sub[i] == '/') {
            i = i + 1;
        }
        if ((out.len() > 0) && (out.toString()[out.len() - 1] != '/')) {
            out.appendChar('/');
        }
        out.append(&sub[i]);
    }
    if (out.len() == 0) {
        out.appendChar('.');
    }
}

# Appends `source`'s entries to `target` as array_merge and `...` do:
# integer keys are renumbered from `next`, string keys overwrite.
frame phpExprAppendArray(target: *JsonValue, source: *JsonValue, next: *long) {
    loop (local i: int = 0; i < source.len(); i = i + 1) {
        local key: string = source.keyAt(i);
        local parsed: long = 0;
        if (phpExprIntegerKey(key, &parsed)) {
            local renumbered: StringBuilder = StringBuilder.new(8);
            renumbered.appendLong(next[0]);
            target.set(renumbered.toString(), source.at(i).clone());
            renumbered.destroy();
            next[0] = next[0] + 1;
        } else {
            target.set(key, source.at(i).clone());
        }
    }
}

# An array key as the value PHP passes for it: an integer or a string.
frame phpExprKeyValue(key: string) ret *JsonValue {
    local parsed: long = 0;
    if (phpExprIntegerKey(key, &parsed)) {
        return JsonValue.newInt(parsed);
    }
    return JsonValue.newString(key);
}

# Whether an array key is PHP's canonical decimal integer form.
frame phpExprIntegerKey(key: string, out: *long) ret bool {
    local i: int = 0;
    local negative: bool = key[0] == '-';
    if (negative) {
        i = 1;
    }
    if ((key[i] == 0) || ((key[i] == '0') && ((key[i + 1] != 0) || negative))) {
        return false;
    }
    local value: long = 0;
    loop (key[i] != 0) {
        if ((key[i] < '0') || (key[i] > '9') || (i > 17)) {
            return false;
        }
        value = (value * 10) + cast<long>(key[i] - '0');
        i = i + 1;
    }
    if (negative) {
        value = 0 - value;
    }
    out[0] = value;
    return true;
}

frame phpExprReplace(out: *StringBuilder, subject: string, search: string, replace: string) {
    local width: int = cast<int>(strlen(search));
    local i: int = 0;
    loop (subject[i] != 0) {
        if ((width > 0) && (strncmp(&subject[i], search, cast<ulong>(width)) == 0)) {
            out.append(replace);
            i = i + width;
        } else {
            out.appendChar(subject[i]);
            i = i + 1;
        }
    }
}

# Str::slug for ASCII text: `_` becomes the separator, `@` becomes "at",
# other punctuation is dropped, whitespace and separator runs collapse and
# the result is lowercase without separators at either end. Non-ASCII
# bytes are dropped rather than transliterated.
frame phpExprSlug(out: *StringBuilder, title: string, separator: string) {
    local spaced: StringBuilder = StringBuilder.new(32);
    local spacedOwner: *StringBuilder = &spaced;
    defer spacedOwner.destroy();
    local sepWidth: int = cast<int>(strlen(separator));
    loop (local i: int = 0; title[i] != 0; i = i + 1) {
        local ch: char = title[i];
        if ((ch == '_') && (strcmp(separator, "_") != 0)) {
            spaced.append(separator);
        } else if ((ch == '-') && (strcmp(separator, "-") != 0)) {
            spaced.append(separator);
        } else if (ch == '@') {
            spaced.append(separator);
            spaced.append("at");
            spaced.append(separator);
        } else {
            spaced.appendChar(ch);
        }
    }
    local text: string = spaced.toString();
    local pending: bool = false;
    local i: int = 0;
    loop (text[i] != 0) {
        local ch: char = text[i];
        local isSeparator: bool = (sepWidth > 0) && (strncmp(&text[i], separator, cast<ulong>(sepWidth)) == 0);
        if (isSeparator || phpIsSpace(ch)) {
            pending = true;
            if (isSeparator) {
                i = i + sepWidth;
            } else {
                i = i + 1;
            }
            continue;
        }
        local keep: bool = ((ch >= 'a') && (ch <= 'z')) || ((ch >= '0') && (ch <= '9')) || ((ch >= 'A') && (ch <= 'Z'));
        if (keep) {
            if (pending && (out.len() > 0)) {
                out.append(separator);
            }
            pending = false;
            if ((ch >= 'A') && (ch <= 'Z')) {
                ch = cast<char>(ch + 32);
            }
            out.appendChar(ch);
        }
        i = i + 1;
    }
}

# parse_url($url, $component): the component (PHP_URL_* 0-7) or, for -1,
# the array of the parts present. Missing components are null.
frame phpExprParseUrl(url: string, component: long) ret *JsonValue {
    local parts: *JsonValue = JsonValue.newObject();
    local i: int = 0;
    local scheme: int = 0;
    loop (((url[scheme] >= 'a') && (url[scheme] <= 'z')) || ((url[scheme] >= 'A') && (url[scheme] <= 'Z')) || ((scheme > 0) && (((url[scheme] >= '0') && (url[scheme] <= '9')) || (url[scheme] == '+') || (url[scheme] == '-') || (url[scheme] == '.')))) {
        scheme = scheme + 1;
    }
    local piece: StringBuilder = StringBuilder.new(32);
    local pieceOwner: *StringBuilder = &piece;
    defer pieceOwner.destroy();
    if ((scheme > 0) && (url[scheme] == ':') && (url[scheme + 1] == '/') && (url[scheme + 2] == '/')) {
        loop (local k: int = 0; k < scheme; k = k + 1) {
            piece.appendChar(url[k]);
        }
        parts.setString("scheme", piece.toString());
        i = scheme + 1;
    }
    if ((url[i] == '/') && (url[i + 1] == '/')) {
        i = i + 2;
        local end: int = i;
        loop ((url[end] != 0) && (url[end] != '/') && (url[end] != '?') && (url[end] != '#')) {
            end = end + 1;
        }
        local at: int = -1;
        loop (local k: int = i; k < end; k = k + 1) {
            if (url[k] == '@') {
                at = k;
            }
        }
        if (at >= 0) {
            local colon: int = -1;
            loop (local k: int = i; k < at; k = k + 1) {
                if ((url[k] == ':') && (colon < 0)) {
                    colon = k;
                }
            }
            local userEnd: int = at;
            if (colon >= 0) {
                userEnd = colon;
            }
            piece.clear();
            loop (local k: int = i; k < userEnd; k = k + 1) {
                piece.appendChar(url[k]);
            }
            parts.setString("user", piece.toString());
            if (colon >= 0) {
                piece.clear();
                loop (local k: int = colon + 1; k < at; k = k + 1) {
                    piece.appendChar(url[k]);
                }
                parts.setString("pass", piece.toString());
            }
            i = at + 1;
        }
        local hostEnd: int = end;
        if (url[i] == '[') {
            loop ((hostEnd > i) && (url[hostEnd - 1] != ']')) {
                hostEnd = hostEnd - 1;
            }
            if (hostEnd == i) {
                hostEnd = end;
            }
        } else {
            loop (local k: int = i; k < end; k = k + 1) {
                if (url[k] == ':') {
                    hostEnd = k;
                    break;
                }
            }
        }
        piece.clear();
        loop (local k: int = i; k < hostEnd; k = k + 1) {
            piece.appendChar(url[k]);
        }
        parts.setString("host", piece.toString());
        if ((hostEnd < end) && (url[hostEnd] == ':') && ((hostEnd + 1) < end)) {
            local port: long = 0;
            loop (local k: int = hostEnd + 1; k < end; k = k + 1) {
                if ((url[k] < '0') || (url[k] > '9')) {
                    parts.destroy();
                    return JsonValue.newBool(false);
                }
                port = (port * 10) + cast<long>(url[k] - '0');
            }
            parts.setInt("port", port);
        }
        i = end;
    }
    local names: string[3] = ["path", "query", "fragment"];
    local stops: string[3] = ["?#", "#", ""];
    local leads: char[3] = [0, '?', '#'];
    loop (local p: int = 0; p < 3; p = p + 1) {
        if ((p > 0) && (url[i] != leads[p])) {
            continue;
        }
        if (p > 0) {
            i = i + 1;
        }
        piece.clear();
        loop ((url[i] != 0) && !phpExprHasChar(stops[p], url[i])) {
            piece.appendChar(url[i]);
            i = i + 1;
        }
        if ((p > 0) || (piece.len() > 0)) {
            parts.setString(names[p], piece.toString());
        }
    }
    if (component < 0) {
        local ordered: *JsonValue = JsonValue.newObject();
        local order: string[8] = ["scheme", "host", "port", "user", "pass", "path", "query", "fragment"];
        loop (local k: int = 0; k < 8; k = k + 1) {
            local part: *JsonValue = parts.get(order[k]);
            if (part != nullptr) {
                ordered.set(order[k], part.clone());
            }
        }
        parts.destroy();
        return ordered;
    }
    local order: string[8] = ["scheme", "host", "port", "user", "pass", "path", "query", "fragment"];
    local result: *JsonValue = nullptr;
    if ((component >= 0) && (component < 8)) {
        local part: *JsonValue = parts.get(order[cast<int>(component)]);
        if (part != nullptr) {
            result = part.clone();
        }
    }
    parts.destroy();
    if (result == nullptr) {
        return JsonValue.newNull();
    }
    return result;
}

# A copy of a parsed PHP array with lists (keys 0..n-1 in order, including
# empty arrays) as JSON arrays, the form configuration values take.
frame phpListified(value: *JsonValue) ret *JsonValue {
    if (value.kind != JsonKind.Object) {
        return value.clone();
    }
    local sequential: bool = true;
    loop (local i: int = 0; sequential && (i < value.len()); i = i + 1) {
        local parsed: long = 0;
        if (!phpExprIntegerKey(value.keyAt(i), &parsed) || (parsed != cast<long>(i))) {
            sequential = false;
        }
    }
    local result: *JsonValue = nullptr;
    if (sequential) {
        result = JsonValue.newArray();
    } else {
        result = JsonValue.newObject();
    }
    loop (local i: int = 0; i < value.len(); i = i + 1) {
        local child: *JsonValue = phpListified(value.at(i));
        if (sequential) {
            result.push(child);
        } else {
            result.set(value.keyAt(i), child);
        }
    }
    return result;
}

# Reads `return [...];` after the optional `<?php`, `declare(...)` and
# `use` imports. `base` is the project directory for the *_path() helpers.
frame phpReadArrayFile(text: string, base: string) ret *JsonValue {
    local aliases: *JsonValue = JsonValue.newObject();
    defer aliases.destroy();
    local closures: *JsonValue = JsonValue.newArray();
    defer closures.destroy();
    local variables: *JsonValue = JsonValue.newObject();
    defer variables.destroy();
    local reader: PhpArrayReader = PhpArrayReader { text: text, at: 0, base: base, aliases: aliases, closures: closures, variables: variables };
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
    loop (reader.keywordAt("use")) {
        reader.at = reader.at + 3;
        reader.skip();
        local name: StringBuilder = StringBuilder.new(48);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        reader.qualifiedName(&name);
        if (name.len() == 0) {
            reader.fail("expected a name after use");
        }
        local alias: string = name.toString();
        loop (local i: int = 0; name.toString()[i] != 0; i = i + 1) {
            if (name.toString()[i] == '\\') {
                alias = &name.toString()[i + 1];
            }
        }
        reader.skip();
        local renamed: StringBuilder = StringBuilder.new(16);
        local renamedOwner: *StringBuilder = &renamed;
        defer renamedOwner.destroy();
        if (reader.keywordAt("as")) {
            reader.at = reader.at + 2;
            reader.skip();
            loop (PhpArrayReader.identChar(reader.peek())) {
                renamed.appendChar(reader.peek());
                reader.at = reader.at + 1;
            }
            alias = renamed.toString();
        }
        aliases.setString(alias, name.toString());
        reader.expect(';', "expected ; after the use import");
        reader.skip();
    }
    if (!reader.keywordAt("return")) {
        reader.fail("expected return");
    }
    reader.at = reader.at + 6;
    local result: *JsonValue = reader.expression(0);
    try {
        if (result.kind != JsonKind.Object) {
            reader.fail("the file must return an array");
        }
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

# Parses a PHP file that returns an array, as an object keyed by the PHP
# keys. The caller destroys the result. Throws "Invalid PHP array file:
# <reason> on line <n>" for other syntax.
frame phpArrayFile(text: string) ret *JsonValue {
    return phpReadArrayFile(text, ".");
}

# A config/*.php file: as phpArrayFile, with lists as JSON arrays and the
# *_path() helpers under `base`.
frame phpConfigFile(text: string, base: string) ret *JsonValue {
    local parsed: *JsonValue = phpReadArrayFile(text, base);
    local result: *JsonValue = phpListified(parsed);
    parsed.destroy();
    return result;
}
