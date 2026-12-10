import [Request], [Response], [Routes], [RouteInfo], [RouteGroup], [RouteDefinition] from "./index.bpl";
import session, csrfToken, oldInput from "./session.bpl";
import [Translator], [Replacements], makeReplacements from "./translation.bpl";
import [ViewRecorder] from "./src/view_recorder.bpl";
import phpIsNumericText, phpNumberText from "./src/php_value.bpl";
import configLookup from "./src/config_store.bpl";
import [JsonKind], [JsonValue] from "bpl-json";
import [Markdown], [MarkdownOptions] from "bpl-markdown";
import [DateTime] from "std/date.bpl";
import [TypeInfo], [FieldInfo], {TYPE_KIND_PRIMITIVE}, {TYPE_KIND_STRUCT}, {TYPE_KIND_ARRAY}, {TYPE_KIND_POINTER}, {TYPE_KIND_ENUM} from "std/reflection.bpl";
import [Array] from "std/array.bpl";
import [Map] from "std/map.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import malloc, free, memcpy, strcmp, strlen, strncmp from "std/c.bpl";

extern __bpl_read_file(path: string, data: *string, length: *int) ret int;
extern snprintf(out: string, size: long, format: string, ...) ret int;

export [Views];
export [ComponentRegistration];

# ---------------------------------------------------------------------------
# Values
# ---------------------------------------------------------------------------

global VALUE_NULL: int = 0;
global COMPONENT_PROPERTY_ERROR: char[192];
global VALUE_BOOL: int = 1;
global VALUE_INT: int = 2;
global VALUE_FLOAT: int = 3;
global VALUE_STRING: int = 4;
global VALUE_REF: int = 5;
global VALUE_LOOP: int = 6;
# Trusted markup such as a rendered component slot; echoed without escaping.
global VALUE_HTML: int = 7;
# A component's attribute bag; `number` indexes RenderContext.bags.
global VALUE_BAG: int = 8;

# Strings are borrowed from the view data, the template, or the render
# arena. References point at reflected data owned by the caller.
struct Value {
    kind: int,
    number: long,
    real: double,
    text: string,
    address: ulong,
    info: *TypeInfo,
}

frame nullValue() ret Value {
    return Value { kind: VALUE_NULL, number: 0, real: 0.0, text: nullptr, address: 0, info: nullptr };
}

frame boolValue(flag: bool) ret Value {
    local value: Value = nullValue();
    value.kind = VALUE_BOOL;
    if (flag) {
        value.number = 1;
    }
    return value;
}

frame intValue(number: long) ret Value {
    local value: Value = nullValue();
    value.kind = VALUE_INT;
    value.number = number;
    return value;
}

frame floatValue(real: double) ret Value {
    local value: Value = nullValue();
    value.kind = VALUE_FLOAT;
    value.real = real;
    return value;
}

frame stringValue(text: string) ret Value {
    if (text == nullptr) {
        return nullValue();
    }
    local value: Value = nullValue();
    value.kind = VALUE_STRING;
    value.text = text;
    return value;
}

frame htmlValue(text: string) ret Value {
    local value: Value = nullValue();
    value.kind = VALUE_HTML;
    value.text = text;
    if (text == nullptr) {
        value.text = "";
    }
    return value;
}

frame bagValue(index: int) ret Value {
    local value: Value = nullValue();
    value.kind = VALUE_BAG;
    value.number = cast<long>(index);
    return value;
}

frame refValue(address: ulong, info: *TypeInfo) ret Value {
    local value: Value = nullValue();
    value.kind = VALUE_REF;
    value.address = address;
    value.info = info;
    return value;
}

frame named(info: *TypeInfo, name: string) ret bool {
    return strcmp(info.name, name) == 0;
}

frame fieldNamed(info: *TypeInfo, name: string) ret int {
    loop (local i: int = 0; i < info.num_fields; i = i + 1) {
        if (strcmp(info.fields[i].name, name) == 0) {
            return i;
        }
    }
    return -1;
}

# Reads the value stored at `address` with reflected type `info`.
frame loadValue(address: ulong, info: *TypeInfo) ret Value {
    if ((address == 0) || (info == nullptr)) {
        return nullValue();
    }
    if (info.kind == TYPE_KIND_PRIMITIVE) {
        if (named(info, "string")) {
            return stringValue(*cast<*string>(address));
        }
        if (named(info, "bool")) {
            return boolValue(*cast<*bool>(address));
        }
        if (named(info, "int") || named(info, "i32")) {
            return intValue(cast<long>(*cast<*int>(address)));
        }
        if (named(info, "long") || named(info, "i64")) {
            return intValue(*cast<*long>(address));
        }
        if (named(info, "short") || named(info, "i16")) {
            return intValue(cast<long>(*cast<*i16>(address)));
        }
        if (named(info, "char") || named(info, "i8")) {
            return intValue(cast<long>(*cast<*i8>(address)));
        }
        if (named(info, "uchar") || named(info, "u8")) {
            return intValue(cast<long>(*cast<*u8>(address)));
        }
        if (named(info, "ushort") || named(info, "u16")) {
            return intValue(cast<long>(*cast<*u16>(address)));
        }
        if (named(info, "uint") || named(info, "u32")) {
            return intValue(cast<long>(*cast<*u32>(address)));
        }
        if (named(info, "ulong") || named(info, "u64")) {
            return intValue(cast<long>(*cast<*u64>(address)));
        }
        if (named(info, "f32")) {
            return floatValue(cast<double>(*cast<*f32>(address)));
        }
        if (named(info, "float") || named(info, "double") || named(info, "f64")) {
            return floatValue(*cast<*double>(address));
        }
        return nullValue();
    }
    if (info.kind == TYPE_KIND_POINTER) {
        local target: ulong = *cast<*ulong>(address);
        if (target == 0) {
            return nullValue();
        }
        return loadValue(target, info.element_type);
    }
    if (info.kind == TYPE_KIND_STRUCT) {
        if (named(info, "String")) {
            local data: int = fieldNamed(info, "data");
            if (data >= 0) {
                return stringValue(*cast<*string>(address + info.fields[data].offset));
            }
        }
        return refValue(address, info);
    }
    if (info.kind == TYPE_KIND_ARRAY) {
        return refValue(address, info);
    }
    if (info.kind == TYPE_KIND_ENUM) {
        # Enums render as the active variant's name.
        local tag: int = *cast<*int>(address);
        loop (local i: int = 0; i < info.num_fields; i = i + 1) {
            if (cast<long>(info.fields[i].offset) == cast<long>(tag)) {
                return stringValue(info.fields[i].name);
            }
        }
    }
    return nullValue();
}

# Iteration view of a value: a dynamic Array<T>, a fixed array, or a struct
# such as a model collection or page whose `items` field is an Array<T>.
struct Sequence {
    data: ulong,
    count: int,
    element: *TypeInfo,
    valid: bool,
}

frame dynamicSequence(address: ulong, info: *TypeInfo) ret Sequence {
    local result: Sequence = Sequence { data: 0, count: 0, element: nullptr, valid: false };
    if ((strcmp(info.name, "Array") != 0) && (strncmp(info.name, "Array_", 6) != 0)) {
        return result;
    }
    local data: int = fieldNamed(info, "data");
    local length: int = fieldNamed(info, "length");
    if ((data < 0) || (length < 0) || (info.fields[data].type_info.kind != TYPE_KIND_POINTER)) {
        return result;
    }
    result.data = *cast<*ulong>(address + info.fields[data].offset);
    result.count = *cast<*int>(address + info.fields[length].offset);
    result.element = info.fields[data].type_info.element_type;
    result.valid = result.element != nullptr;
    return result;
}

frame sequenceOf(value: Value) ret Sequence {
    local result: Sequence = Sequence { data: 0, count: 0, element: nullptr, valid: false };
    if (value.kind != VALUE_REF) {
        return result;
    }
    local info: *TypeInfo = value.info;
    if (info.kind == TYPE_KIND_ARRAY) {
        if ((info.element_type == nullptr) || (info.element_type.size == 0)) {
            return result;
        }
        result.data = value.address;
        result.count = cast<int>(info.size / info.element_type.size);
        result.element = info.element_type;
        result.valid = true;
        return result;
    }
    result = dynamicSequence(value.address, info);
    if (result.valid) {
        return result;
    }
    local items: int = fieldNamed(info, "items");
    if ((items >= 0) && (info.fields[items].type_info.kind == TYPE_KIND_STRUCT)) {
        return dynamicSequence(value.address + info.fields[items].offset, info.fields[items].type_info);
    }
    return result;
}

frame elementAt(sequence: Sequence, index: int) ret Value {
    return loadValue(sequence.data + (cast<ulong>(index) * sequence.element.size), sequence.element);
}

# PHP truthiness: null, false, 0, 0.0, "", "0" and empty sequences are false.
frame truthy(value: Value) ret bool {
    if (value.kind == VALUE_NULL) {
        return false;
    }
    if ((value.kind == VALUE_BOOL) || (value.kind == VALUE_INT)) {
        return value.number != 0;
    }
    if (value.kind == VALUE_FLOAT) {
        return value.real != 0.0;
    }
    if (value.kind == VALUE_STRING) {
        return (value.text[0] != 0) && (strcmp(value.text, "0") != 0);
    }
    if (value.kind == VALUE_HTML) {
        return value.text[0] != 0;
    }
    if (value.kind == VALUE_REF) {
        local sequence: Sequence = sequenceOf(value);
        if (sequence.valid) {
            return sequence.count > 0;
        }
    }
    return true;
}

# ---------------------------------------------------------------------------
# Expressions
# ---------------------------------------------------------------------------

global EXPR_LITERAL: int = 1;
global EXPR_VARIABLE: int = 2;
global EXPR_MEMBER: int = 3;
global EXPR_NOT: int = 4;
global EXPR_NEGATE: int = 5;
global EXPR_BINARY: int = 6;
global EXPR_TERNARY: int = 7;
global EXPR_CALL: int = 8;
# [a, 'key' => b]; `keys` holds nullptr for positional entries.
global EXPR_ARRAY: int = 9;
global EXPR_METHOD: int = 10;
# An attribute value echo: the operand is escaped unless it is markup.
global EXPR_ESCAPE: int = 11;
# An attribute value with echoes: `args` are concatenated.
global EXPR_INTERPOLATE: int = 12;
# PHP's match: `left` is the subject, `args` the arm results and `keys`
# each arm's conditions as an EXPR_ARRAY, or nullptr for `default`.
global EXPR_MATCH: int = 13;
# Array access: `left[right]`.
global EXPR_INDEX: int = 14;

global OP_OR: int = 1;
global OP_AND: int = 2;
global OP_EQUAL: int = 3;
global OP_NOT_EQUAL: int = 4;
global OP_IDENTICAL: int = 5;
global OP_NOT_IDENTICAL: int = 6;
global OP_LESS: int = 7;
global OP_LESS_EQUAL: int = 8;
global OP_GREATER: int = 9;
global OP_GREATER_EQUAL: int = 10;
global OP_CONCAT: int = 11;
global OP_ADD: int = 12;
global OP_SUBTRACT: int = 13;
global OP_MULTIPLY: int = 14;
global OP_DIVIDE: int = 15;
global OP_MODULO: int = 16;
global OP_COALESCE: int = 17;

struct Expr {
    kind: int,
    op: int,
    literal: Value,
    name: String,
    left: *Expr,
    right: *Expr,
    third: *Expr,
    args: Array<*Expr>,
    keys: Array<*Expr>,

    frame destroy(this: *Expr) {
        this.name.destroy();
        freeExpr(this.left);
        freeExpr(this.right);
        freeExpr(this.third);
        loop (local i: int = 0; i < this.args.len(); i = i + 1) {
            freeExpr(this.args.get(i));
        }
        this.args.destroy();
        loop (local j: int = 0; j < this.keys.len(); j = j + 1) {
            freeExpr(this.keys.get(j));
        }
        this.keys.destroy();
    }
}

frame newExpr(kind: int) ret *Expr {
    local expr: *Expr = cast<*Expr>(malloc(sizeof<Expr>()));
    if (expr == nullptr) {
        throw "Cannot allocate view expression";
    }
    expr.kind = kind;
    expr.op = 0;
    expr.literal = nullValue();
    expr.name = String.new(nullptr);
    expr.left = nullptr;
    expr.right = nullptr;
    expr.third = nullptr;
    expr.args = Array<*Expr>.new(0);
    expr.keys = Array<*Expr>.new(0);
    return expr;
}

frame freeExpr(expr: *Expr) {
    if (expr != nullptr) {
        expr.destroy();
        free(cast<*void>(expr));
    }
}

frame identifierStart(ch: char) ret bool {
    return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || (ch == '_');
}

frame identifierPart(ch: char) ret bool {
    return identifierStart(ch) || ((ch >= '0') && (ch <= '9'));
}

frame isDigit(ch: char) ret bool {
    return (ch >= '0') && (ch <= '9');
}

# Recursive-descent parser for the supported subset of PHP expressions.
# Precedence from lowest: ternary, ??, ||, &&, equality, comparison,
# concatenation/addition, multiplication, unary, member access and calls.
struct ExprParser {
    text: string,
    position: int,
    end: int,
    depth: int,

    frame fail(this: *ExprParser) {
        throw "Invalid Blade expression";
    }

    frame peek(this: *ExprParser) ret char {
        if (this.position >= this.end) {
            return cast<char>(0);
        }
        return this.text[this.position];
    }

    frame at(this: *ExprParser, offset: int) ret char {
        if ((this.position + offset) >= this.end) {
            return cast<char>(0);
        }
        return this.text[this.position + offset];
    }

    frame skip(this: *ExprParser) {
        loop ((this.peek() == ' ') || (this.peek() == '\t') || (this.peek() == '\n') || (this.peek() == '\r')) {
            this.position = this.position + 1;
        }
    }

    frame accept(this: *ExprParser, token: string) ret bool {
        this.skip();
        local length: int = cast<int>(strlen(token));
        if ((this.position + length) > this.end) {
            return false;
        }
        if (strncmp(&this.text[this.position], token, cast<long>(length)) != 0) {
            return false;
        }
        this.position = this.position + length;
        return true;
    }

    frame enter(this: *ExprParser) {
        this.depth = this.depth + 1;
        if (this.depth > 64) {
            throw "Blade expression is nested too deeply";
        }
    }

    frame binary(this: *ExprParser, op: int, left: *Expr, right: *Expr) ret *Expr {
        local expr: *Expr = newExpr(EXPR_BINARY);
        expr.op = op;
        expr.left = left;
        expr.right = right;
        return expr;
    }

    frame parse(this: *ExprParser) ret *Expr {
        this.enter();
        local condition: *Expr = this.coalesce();
        if (!this.accept("?")) {
            this.depth = this.depth - 1;
            return condition;
        }
        local expr: *Expr = newExpr(EXPR_TERNARY);
        expr.left = condition;
        try {
            expr.right = this.parse();
            if (!this.accept(":")) {
                this.fail();
            }
            expr.third = this.parse();
        } catch (message: string) {
            freeExpr(expr);
            throw message;
        }
        this.depth = this.depth - 1;
        return expr;
    }

    frame coalesce(this: *ExprParser) ret *Expr {
        local left: *Expr = this.disjunction();
        if (this.accept("??")) {
            local right: *Expr = nullptr;
            try {
                right = this.coalesce();
            } catch (message: string) {
                freeExpr(left);
                throw message;
            }
            return this.binary(OP_COALESCE, left, right);
        }
        return left;
    }

    frame disjunction(this: *ExprParser) ret *Expr {
        local left: *Expr = this.conjunction();
        loop (this.accept("||")) {
            local right: *Expr = nullptr;
            try {
                right = this.conjunction();
            } catch (message: string) {
                freeExpr(left);
                throw message;
            }
            left = this.binary(OP_OR, left, right);
        }
        return left;
    }

    frame conjunction(this: *ExprParser) ret *Expr {
        local left: *Expr = this.equality();
        loop (this.accept("&&")) {
            local right: *Expr = nullptr;
            try {
                right = this.equality();
            } catch (message: string) {
                freeExpr(left);
                throw message;
            }
            left = this.binary(OP_AND, left, right);
        }
        return left;
    }

    frame equality(this: *ExprParser) ret *Expr {
        local left: *Expr = this.comparison();
        loop {
            local op: int = 0;
            if (this.accept("===")) {
                op = OP_IDENTICAL;
            } else if (this.accept("!==")) {
                op = OP_NOT_IDENTICAL;
            } else if (this.accept("==")) {
                op = OP_EQUAL;
            } else if (this.accept("!=")) {
                op = OP_NOT_EQUAL;
            } else {
                return left;
            }
            local right: *Expr = nullptr;
            try {
                right = this.comparison();
            } catch (message: string) {
                freeExpr(left);
                throw message;
            }
            left = this.binary(op, left, right);
        }
        return left;
    }

    frame comparison(this: *ExprParser) ret *Expr {
        local left: *Expr = this.additive();
        loop {
            local op: int = 0;
            if (this.accept("<=")) {
                op = OP_LESS_EQUAL;
            } else if (this.accept(">=")) {
                op = OP_GREATER_EQUAL;
            } else if (this.accept("<")) {
                op = OP_LESS;
            } else if (this.accept(">")) {
                op = OP_GREATER;
            } else {
                return left;
            }
            local right: *Expr = nullptr;
            try {
                right = this.additive();
            } catch (message: string) {
                freeExpr(left);
                throw message;
            }
            left = this.binary(op, left, right);
        }
        return left;
    }

    frame additive(this: *ExprParser) ret *Expr {
        local left: *Expr = this.multiplicative();
        loop {
            local op: int = 0;
            this.skip();
            if ((this.peek() == '.') && !isDigit(this.at(1))) {
                this.position = this.position + 1;
                op = OP_CONCAT;
            } else if (this.accept("+")) {
                op = OP_ADD;
            } else if ((this.peek() == '-') && (this.at(1) != '>')) {
                this.position = this.position + 1;
                op = OP_SUBTRACT;
            } else {
                return left;
            }
            local right: *Expr = nullptr;
            try {
                right = this.multiplicative();
            } catch (message: string) {
                freeExpr(left);
                throw message;
            }
            left = this.binary(op, left, right);
        }
        return left;
    }

    frame multiplicative(this: *ExprParser) ret *Expr {
        local left: *Expr = this.unary();
        loop {
            local op: int = 0;
            if (this.accept("*")) {
                op = OP_MULTIPLY;
            } else if (this.accept("/")) {
                op = OP_DIVIDE;
            } else if (this.accept("%")) {
                op = OP_MODULO;
            } else {
                return left;
            }
            local right: *Expr = nullptr;
            try {
                right = this.unary();
            } catch (message: string) {
                freeExpr(left);
                throw message;
            }
            left = this.binary(op, left, right);
        }
        return left;
    }

    frame unary(this: *ExprParser) ret *Expr {
        this.skip();
        if ((this.peek() == '!') && (this.at(1) != '=')) {
            this.position = this.position + 1;
            this.enter();
            local expr: *Expr = newExpr(EXPR_NOT);
            try {
                expr.left = this.unary();
            } catch (message: string) {
                freeExpr(expr);
                throw message;
            }
            this.depth = this.depth - 1;
            return expr;
        }
        if (this.peek() == '-') {
            this.position = this.position + 1;
            this.enter();
            local negated: *Expr = newExpr(EXPR_NEGATE);
            try {
                negated.left = this.unary();
            } catch (message: string) {
                freeExpr(negated);
                throw message;
            }
            this.depth = this.depth - 1;
            return negated;
        }
        return this.postfix();
    }

    frame identifier(this: *ExprParser) ret String {
        this.skip();
        local start: int = this.position;
        if (!identifierStart(this.peek())) {
            this.fail();
        }
        loop (identifierPart(this.peek())) {
            this.position = this.position + 1;
        }
        local length: int = this.position - start;
        local buffer: StringBuilder = StringBuilder.new(length + 1);
        loop (local i: int = 0; i < length; i = i + 1) {
            buffer.appendChar(this.text[start + i]);
        }
        local result: String = String.new(buffer.toString());
        buffer.destroy();
        return result;
    }

    frame postfix(this: *ExprParser) ret *Expr {
        local expr: *Expr = this.primary();
        loop {
            this.skip();
            local member: bool = false;
            if (this.peek() == '[') {
                this.position = this.position + 1;
                local index: *Expr = newExpr(EXPR_INDEX);
                index.left = expr;
                try {
                    index.right = this.parse();
                    if (!this.accept("]")) {
                        this.fail();
                    }
                } catch (message: string) {
                    freeExpr(index);
                    throw message;
                }
                expr = index;
                continue;
            }
            if ((this.peek() == '-') && (this.at(1) == '>')) {
                this.position = this.position + 2;
                member = true;
            } else if ((this.peek() == '?') && (this.at(1) == '-') && (this.at(2) == '>')) {
                # The nullsafe operator; member access on null is already null.
                this.position = this.position + 3;
                member = true;
            }
            if (!member) {
                return expr;
            }
            local access: *Expr = newExpr(EXPR_MEMBER);
            access.left = expr;
            try {
                access.name = this.identifier();
                if (this.accept("(")) {
                    access.kind = EXPR_METHOD;
                    this.arguments(access);
                }
            } catch (message: string) {
                freeExpr(access);
                throw message;
            }
            expr = access;
        }
        return expr;
    }

    frame stringLiteral(this: *ExprParser, quote: char) ret *Expr {
        this.position = this.position + 1;
        local buffer: StringBuilder = StringBuilder.new(16);
        local owner: *StringBuilder = &buffer;
        defer owner.destroy();
        loop {
            local ch: char = this.peek();
            if (ch == 0) {
                throw "Unterminated string in Blade expression";
            }
            this.position = this.position + 1;
            if (ch == quote) {
                break;
            }
            if ((ch == '\\') && ((this.peek() == quote) || (this.peek() == '\\'))) {
                ch = this.peek();
                this.position = this.position + 1;
            } else if ((ch == '\\') && (quote == '"') && (this.peek() == 'n')) {
                ch = '\n';
                this.position = this.position + 1;
            }
            buffer.appendChar(ch);
        }
        local expr: *Expr = newExpr(EXPR_LITERAL);
        expr.name = String.new(buffer.toString());
        expr.literal = stringValue(expr.name.data);
        return expr;
    }

    frame numberLiteral(this: *ExprParser) ret *Expr {
        local value: long = 0;
        loop (isDigit(this.peek())) {
            if (value > 92233720368547758) {
                throw "Blade integer literal is too large";
            }
            value = (value * 10) + cast<long>(this.peek() - '0');
            this.position = this.position + 1;
        }
        local expr: *Expr = newExpr(EXPR_LITERAL);
        if ((this.peek() == '.') && isDigit(this.at(1))) {
            this.position = this.position + 1;
            local real: double = cast<double>(value);
            local scale: double = 0.1;
            loop (isDigit(this.peek())) {
                real = real + (cast<double>(this.peek() - '0') * scale);
                scale = scale / 10.0;
                this.position = this.position + 1;
            }
            expr.literal = floatValue(real);
            return expr;
        }
        expr.literal = intValue(value);
        return expr;
    }

    frame primary(this: *ExprParser) ret *Expr {
        this.skip();
        local ch: char = this.peek();
        if (ch == '(') {
            this.position = this.position + 1;
            local inner: *Expr = this.parse();
            if (!this.accept(")")) {
                freeExpr(inner);
                this.fail();
            }
            return inner;
        }
        if ((ch == '\'') || (ch == '"')) {
            return this.stringLiteral(ch);
        }
        if (ch == '[') {
            return this.array();
        }
        if (isDigit(ch)) {
            return this.numberLiteral();
        }
        if (ch == '$') {
            this.position = this.position + 1;
            local variable: *Expr = newExpr(EXPR_VARIABLE);
            try {
                variable.name = this.identifier();
            } catch (message: string) {
                freeExpr(variable);
                throw message;
            }
            return variable;
        }
        if ((ch == '\\') && identifierStart(this.at(1))) {
            this.position = this.position + 1;
        }
        local name: String = this.identifier();
        # Qualified names and static calls: Illuminate\Mail\Markdown::parse(...).
        if (((this.peek() == '\\') && identifierStart(this.at(1))) || ((this.peek() == ':') && (this.at(1) == ':'))) {
            local qualified: StringBuilder = StringBuilder.new(48);
            qualified.append(name.data);
            name.destroy();
            loop ((this.peek() == '\\') && identifierStart(this.at(1))) {
                this.position = this.position + 1;
                qualified.appendChar('\\');
                local segment: String = this.identifier();
                qualified.append(segment.data);
                segment.destroy();
            }
            if ((this.peek() == ':') && (this.at(1) == ':')) {
                this.position = this.position + 2;
                qualified.append("::");
                local member: String = String.new(nullptr);
                try {
                    member = this.identifier();
                } catch (message: string) {
                    qualified.destroy();
                    throw message;
                }
                qualified.append(member.data);
                member.destroy();
            }
            name = String.new(qualified.toString());
            qualified.destroy();
        }
        if ((strcmp(name.data, "match") == 0) && this.accept("(")) {
            name.destroy();
            return this.matchArms();
        }
        if ((strcmp(name.data, "true") == 0) || (strcmp(name.data, "false") == 0) || (strcmp(name.data, "null") == 0)) {
            local literal: *Expr = newExpr(EXPR_LITERAL);
            if (strcmp(name.data, "null") != 0) {
                literal.literal = boolValue(strcmp(name.data, "true") == 0);
            }
            name.destroy();
            return literal;
        }
        local call: *Expr = newExpr(EXPR_CALL);
        call.name = name;
        try {
            if (!this.accept("(")) {
                this.fail();
            }
            this.arguments(call);
        } catch (message: string) {
            freeExpr(call);
            throw message;
        }
        return call;
    }

    # match ($subject) { a, b => x, default => y } after "match(".
    frame matchArms(this: *ExprParser) ret *Expr {
        local expr: *Expr = newExpr(EXPR_MATCH);
        try {
            expr.left = this.parse();
            if (!this.accept(")") || !this.accept("{")) {
                this.fail();
            }
            loop (!this.accept("}")) {
                this.skip();
                if (startsAt(this.text, this.position, "default") && !identifierPart(this.at(7))) {
                    this.position = this.position + 7;
                    expr.keys.push(nullptr);
                } else {
                    local conditions: *Expr = newExpr(EXPR_ARRAY);
                    expr.keys.push(conditions);
                    loop {
                        conditions.args.push(this.parse());
                        if (!this.accept(",")) {
                            break;
                        }
                        this.skip();
                        if (startsAt(this.text, this.position, "=>")) {
                            break;
                        }
                    }
                }
                if (!this.accept("=>")) {
                    this.fail();
                }
                expr.args.push(this.parse());
                if (!this.accept(",")) {
                    if (!this.accept("}")) {
                        this.fail();
                    }
                    break;
                }
            }
        } catch (message: string) {
            freeExpr(expr);
            throw message;
        }
        return expr;
    }

    # Parses call arguments after the opening parenthesis.
    frame arguments(this: *ExprParser, call: *Expr) {
        if (this.accept(")")) {
            return;
        }
        loop {
            call.args.push(this.parse());
            if (this.accept(")")) {
                return;
            }
            if (!this.accept(",")) {
                this.fail();
            }
        }
    }

    frame array(this: *ExprParser) ret *Expr {
        this.position = this.position + 1;
        local array: *Expr = newExpr(EXPR_ARRAY);
        try {
            loop (!this.accept("]")) {
                local item: *Expr = this.parse();
                if (this.accept("=>")) {
                    array.keys.push(item);
                    array.args.push(this.parse());
                } else {
                    array.keys.push(nullptr);
                    array.args.push(item);
                }
                if (!this.accept(",")) {
                    if (!this.accept("]")) {
                        this.fail();
                    }
                    break;
                }
            }
        } catch (message: string) {
            freeExpr(array);
            throw message;
        }
        return array;
    }
}

frame parseExpression(text: string, start: int, end: int) ret *Expr {
    local parser: ExprParser = ExprParser { text: text, position: start, end: end, depth: 0 };
    local expr: *Expr = parser.parse();
    parser.skip();
    if (parser.position != end) {
        freeExpr(expr);
        throw "Invalid Blade expression";
    }
    return expr;
}

# ---------------------------------------------------------------------------
# Templates
# ---------------------------------------------------------------------------

global NODE_TEXT: int = 1;
global NODE_ECHO: int = 2;
global NODE_RAW: int = 3;
global NODE_IF: int = 4;
global NODE_FOREACH: int = 5;
global NODE_SECTION: int = 6;
global NODE_YIELD: int = 7;
global NODE_INCLUDE: int = 8;
global NODE_CSRF: int = 9;
global NODE_METHOD: int = 10;
global NODE_JSON: int = 11;
global NODE_ERROR: int = 12;
global NODE_BREAK: int = 13;
global NODE_CONTINUE: int = 14;
# <x-name>: `text` is the name, `alternate` holds NODE_ATTRIBUTE nodes and
# `children` the slot content; `keyName` caches the resolved view.
global NODE_COMPONENT: int = 15;
global NODE_SLOT: int = 16;
# A component attribute: `text` is the name; `special` marks a bound value.
global NODE_ATTRIBUTE: int = 17;
global NODE_PROPS: int = 18;
# @push/@prepend (`special`), with `chained` for the *Once forms.
global NODE_PUSH: int = 19;
global NODE_STACK: int = 20;
global NODE_ONCE: int = 21;
global NODE_SWITCH: int = 22;
# A @case, or @default when `special`.
global NODE_CASE: int = 23;
# @class, or @style when `special`.
global NODE_CLASS: int = 24;
# @checked, @selected, @disabled, @readonly and @required.
global NODE_FLAG: int = 25;
# @for (`keyName` is the variable) and @while (no variable).
global NODE_FOR: int = 26;
# @aware: `expr` is the array of names and defaults.
global NODE_AWARE: int = 27;
# A PHP statement from @php or <?php: assigns `expr` to the variable
# `keyName`, or evaluates it when keyName is null.
global NODE_ASSIGN: int = 28;

# Iterations allowed for one @for or @while, standing in for PHP's
# execution time limit.
global LOOP_LIMIT: int = 1000000;

struct Node {
    kind: int,
    line: int,
    text: String,
    expr: *Expr,
    keyName: String,
    itemName: String,
    children: Array<*Node>,
    alternate: Array<*Node>,
    # IF: inside the alternate branch; also marks @elseif links.
    inAlternate: bool,
    chained: bool,
    # FOREACH: declared with @forelse. SECTION: rendered in place (@show).
    special: bool,
    # FOR: the initial value, the step operand and its operator (0 assigns).
    initial: *Expr,
    step: *Expr,
    stepOp: int,

    frame destroy(this: *Node) {
        this.text.destroy();
        this.keyName.destroy();
        this.itemName.destroy();
        freeExpr(this.expr);
        freeExpr(this.initial);
        freeExpr(this.step);
        freeNodes(&this.children);
        freeNodes(&this.alternate);
    }
}

frame newNode(kind: int, line: int) ret *Node {
    local node: *Node = cast<*Node>(malloc(sizeof<Node>()));
    if (node == nullptr) {
        throw "Cannot allocate view node";
    }
    node.kind = kind;
    node.line = line;
    node.text = String.new(nullptr);
    node.expr = nullptr;
    node.keyName = String.new(nullptr);
    node.itemName = String.new(nullptr);
    node.children = Array<*Node>.new(0);
    node.alternate = Array<*Node>.new(0);
    node.inAlternate = false;
    node.chained = false;
    node.special = false;
    node.initial = nullptr;
    node.step = nullptr;
    node.stepOp = 0;
    return node;
}

frame freeNodes(nodes: *Array<*Node>) {
    loop (local i: int = 0; i < nodes.len(); i = i + 1) {
        local node: *Node = nodes.get(i);
        node.destroy();
        free(cast<*void>(node));
    }
    nodes.destroy();
}

struct Template {
    name: String,
    nodes: Array<*Node>,
    parent: String,

    frame destroy(this: *Template) {
        this.name.destroy();
        this.parent.destroy();
        freeNodes(&this.nodes);
    }
}

frame copyRange(text: string, start: int, end: int) ret String {
    local buffer: StringBuilder = StringBuilder.new((end - start) + 1);
    loop (local i: int = start; i < end; i = i + 1) {
        buffer.appendChar(text[i]);
    }
    local result: String = String.new(buffer.toString());
    buffer.destroy();
    return result;
}

frame startsAt(text: string, position: int, token: string) ret bool {
    return strncmp(&text[position], token, strlen(token)) == 0;
}

# Finds `token` from `start`, returning -1 when absent.
frame findToken(text: string, start: int, token: string) ret int {
    local i: int = start;
    loop (text[i] != 0) {
        if (startsAt(text, i, token)) {
            return i;
        }
        i = i + 1;
    }
    return -1;
}

frame isBlank(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t') || (ch == '\r') || (ch == '\n');
}

# Splits directive arguments on top-level commas. Returns start/end pairs.
frame splitArguments(text: string, start: int, end: int, out: *Array<int>) {
    splitOn(text, start, end, ',', out);
}

# Splits on top-level `separator` characters. Returns start/end pairs.
frame splitOn(text: string, start: int, end: int, separator: char, out: *Array<int>) {
    local depth: int = 0;
    local quote: char = cast<char>(0);
    local segment: int = start;
    loop (local i: int = start; i < end; i = i + 1) {
        local ch: char = text[i];
        if (quote != 0) {
            if ((ch == '\\') && ((i + 1) < end)) {
                i = i + 1;
            } else if (ch == quote) {
                quote = cast<char>(0);
            }
            continue;
        }
        if ((ch == '\'') || (ch == '"')) {
            quote = ch;
        } else if ((ch == '(') || (ch == '[') || (ch == '{')) {
            depth = depth + 1;
        } else if ((ch == ')') || (ch == ']') || (ch == '}')) {
            depth = depth - 1;
        } else if ((ch == separator) && (depth == 0)) {
            out.push(segment);
            out.push(i);
            segment = i + 1;
        }
    }
    out.push(segment);
    out.push(end);
}

# The PHP code in source[start, end) with its comments blanked out, so
# statement splitting and parsing see only code.
frame phpCode(source: string, start: int, end: int) ret String {
    local out: StringBuilder = StringBuilder.new((end - start) + 1);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    local quote: char = cast<char>(0);
    local i: int = start;
    loop (i < end) {
        local ch: char = source[i];
        if (quote != 0) {
            out.appendChar(ch);
            if ((ch == '\\') && ((i + 1) < end)) {
                out.appendChar(source[i + 1]);
                i = i + 2;
                continue;
            }
            if (ch == quote) {
                quote = cast<char>(0);
            }
            i = i + 1;
            continue;
        }
        if ((ch == '\'') || (ch == '"')) {
            quote = ch;
            out.appendChar(ch);
            i = i + 1;
            continue;
        }
        if (((ch == '/') && ((i + 1) < end) && (source[i + 1] == '/')) || ((ch == '#') && (((i + 1) >= end) || (source[i + 1] != '[')))) {
            loop ((i < end) && (source[i] != '\n')) {
                out.appendChar(' ');
                i = i + 1;
            }
            continue;
        }
        if ((ch == '/') && ((i + 1) < end) && (source[i + 1] == '*')) {
            local close: int = findToken(source, i + 2, "*/");
            if ((close < 0) || ((close + 2) > end)) {
                throw "Unclosed comment in a PHP block";
            }
            loop (i < (close + 2)) {
                if (source[i] == '\n') {
                    out.appendChar('\n');
                } else {
                    out.appendChar(' ');
                }
                i = i + 1;
            }
            continue;
        }
        out.appendChar(ch);
        i = i + 1;
    }
    return String.new(out.toString());
}

# A quoted string literal argument such as 'layouts.app'.
frame literalArgument(text: string, start: int, end: int) ret String {
    local first: int = start;
    local last: int = end;
    loop ((first < last) && isBlank(text[first])) {
        first = first + 1;
    }
    loop ((last > first) && isBlank(text[last - 1])) {
        last = last - 1;
    }
    if (((last - first) < 2) || ((text[first] != '\'') && (text[first] != '"')) || (text[last - 1] != text[first])) {
        throw "Blade directive expects a string literal";
    }
    loop (local i: int = first + 1; i < (last - 1); i = i + 1) {
        if ((text[i] == text[first]) || (text[i] == '\\')) {
            throw "Blade directive expects a string literal";
        }
    }
    return copyRange(text, first + 1, last - 1);
}

# trim()'s default characters.
frame viewIsTrimmed(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == cast<char>(11)) || (ch == cast<char>(0));
}

# strip_tags($text): drops tags, comments and PHP blocks, keeping text.
frame viewStripTags(out: *StringBuilder, text: string) {
    local i: int = 0;
    loop (text[i] != 0) {
        if ((text[i] == '<') && (strncmp(&text[i], "<!--", 4) == 0)) {
            local end: int = findToken(text, i + 4, "-->");
            if (end < 0) {
                return;
            }
            i = end + 3;
            continue;
        }
        if (text[i] == '<') {
            local next: char = text[i + 1];
            if (identifierStart(next) || (next == '/') || (next == '!') || (next == '?')) {
                local quote: char = cast<char>(0);
                i = i + 1;
                loop ((text[i] != 0) && ((quote != 0) || (text[i] != '>'))) {
                    if (quote != 0) {
                        if (text[i] == quote) {
                            quote = cast<char>(0);
                        }
                    } else if ((text[i] == '"') || (text[i] == '\'')) {
                        quote = text[i];
                    }
                    i = i + 1;
                }
                if (text[i] == '>') {
                    i = i + 1;
                }
                continue;
            }
        }
        out.appendChar(text[i]);
        i = i + 1;
    }
}

frame viewTwoDigits(out: *StringBuilder, value: int) {
    if (value < 10) {
        out.appendChar('0');
    }
    out.appendInt(value);
}

extern time(out: *long) ret long;

frame viewNow() ret long {
    return time(nullptr);
}

# PHP's date($format, $timestamp) in UTC for the common format
# characters; a backslash escapes the next one.
frame viewPhpDate(out: *StringBuilder, format: string, timestamp: long) {
    local date: DateTime = DateTime.fromTimestamp(timestamp);
    local days: string[7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    local months: string[12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    local dayNumber: long = timestamp / cast<long>(86400);
    if ((timestamp % cast<long>(86400)) < 0) {
        dayNumber = dayNumber - 1;
    }
    local weekday: int = cast<int>((dayNumber + 4) % 7);
    if (weekday < 0) {
        weekday = weekday + 7;
    }
    loop (local i: int = 0; format[i] != 0; i = i + 1) {
        local ch: char = format[i];
        if ((ch == '\\') && (format[i + 1] != 0)) {
            i = i + 1;
            out.appendChar(format[i]);
        } else if (ch == 'd') {
            viewTwoDigits(out, date.day);
        } else if (ch == 'j') {
            out.appendInt(date.day);
        } else if (ch == 'D') {
            local day: string = days[weekday];
            out.appendChar(day[0]);
            out.appendChar(day[1]);
            out.appendChar(day[2]);
        } else if (ch == 'l') {
            out.append(days[weekday]);
        } else if (ch == 'N') {
            if (weekday == 0) {
                out.appendInt(7);
            } else {
                out.appendInt(weekday);
            }
        } else if (ch == 'w') {
            out.appendInt(weekday);
        } else if (ch == 'F') {
            out.append(months[date.month - 1]);
        } else if (ch == 'M') {
            local month: string = months[date.month - 1];
            out.appendChar(month[0]);
            out.appendChar(month[1]);
            out.appendChar(month[2]);
        } else if (ch == 'm') {
            viewTwoDigits(out, date.month);
        } else if (ch == 'n') {
            out.appendInt(date.month);
        } else if (ch == 'Y') {
            out.appendInt(date.year);
        } else if (ch == 'y') {
            viewTwoDigits(out, date.year % 100);
        } else if (ch == 'H') {
            viewTwoDigits(out, date.hour);
        } else if (ch == 'G') {
            out.appendInt(date.hour);
        } else if ((ch == 'h') || (ch == 'g')) {
            local hour: int = date.hour % 12;
            if (hour == 0) {
                hour = 12;
            }
            if (ch == 'h') {
                viewTwoDigits(out, hour);
            } else {
                out.appendInt(hour);
            }
        } else if ((ch == 'a') || (ch == 'A')) {
            if (date.hour < 12) {
                if (ch == 'a') {
                    out.append("am");
                } else {
                    out.append("AM");
                }
            } else if (ch == 'a') {
                out.append("pm");
            } else {
                out.append("PM");
            }
        } else if (ch == 'i') {
            viewTwoDigits(out, date.minute);
        } else if (ch == 's') {
            viewTwoDigits(out, date.second);
        } else if (ch == 'U') {
            out.appendLong(timestamp);
        } else {
            out.appendChar(ch);
        }
    }
}

frame checkViewName(name: string) {
    if ((name == nullptr) || (name[0] == 0) || (name[0] == '.')) {
        throw "Invalid view name";
    }
    local i: int = 0;
    # An optional namespace: "mail::message".
    local separator: int = findToken(name, 0, "::");
    if (separator == 0) {
        throw "Invalid view name";
    }
    if (separator > 0) {
        loop (i < separator) {
            if (!identifierPart(name[i]) && (name[i] != '-')) {
                throw "Invalid view name";
            }
            i = i + 1;
        }
        i = separator + 2;
        if ((name[i] == 0) || (name[i] == '.')) {
            throw "Invalid view name";
        }
    }
    loop (name[i] != 0) {
        local ch: char = name[i];
        if (ch == '.') {
            if ((name[i + 1] == '.') || (name[i + 1] == 0)) {
                throw "Invalid view name";
            }
        } else if (!identifierPart(ch) && (ch != '-')) {
            throw "Invalid view name";
        }
        i = i + 1;
    }
}

# An array literal whose positional entries are string literals and whose
# keys, when present, are string literals.
frame checkNameArray(expr: *Expr, message: string) {
    if (expr.kind != EXPR_ARRAY) {
        throw message;
    }
    loop (local i: int = 0; i < expr.args.len(); i = i + 1) {
        local name: *Expr = expr.keys.get(i);
        if (name == nullptr) {
            name = expr.args.get(i);
        }
        if ((name.kind != EXPR_LITERAL) || (name.literal.kind != VALUE_STRING)) {
            throw message;
        }
    }
}

frame attributeNameChar(ch: char) ret bool {
    return (ch != 0) && !isBlank(ch) && (ch != '=') && (ch != '>') && (ch != '/') && (ch != '"') && (ch != '\'') && (ch != '<');
}

frame componentNameChar(ch: char) ret bool {
    return identifierPart(ch) || (ch == '-') || (ch == '.') || (ch == ':');
}

struct TemplateParser {
    source: string,
    position: int,
    line: int,
    template: *Template,
    stack: Array<*Node>,
    text: StringBuilder,
    textLine: int,

    frame target(this: *TemplateParser) ret *Array<*Node> {
        if (this.stack.len() == 0) {
            return &this.template.nodes;
        }
        local top: *Node = this.stack.get(this.stack.len() - 1);
        if (top.inAlternate) {
            return &top.alternate;
        }
        return &top.children;
    }

    frame append(this: *TemplateParser, node: *Node) {
        this.target().push(node);
    }

    frame flushText(this: *TemplateParser) {
        if (this.text.len() == 0) {
            return;
        }
        local node: *Node = newNode(NODE_TEXT, this.textLine);
        node.text = String.new(this.text.toString());
        this.append(node);
        this.text.clear();
    }

    frame advance(this: *TemplateParser, count: int) {
        loop (local i: int = 0; i < count; i = i + 1) {
            if (this.source[this.position] == '\n') {
                this.line = this.line + 1;
            }
            this.position = this.position + 1;
        }
    }

    # A compiled directive ends with PHP's `?>`, which consumes one newline
    # directly after it. Blade templates rely on that for their layout.
    frame skipNewline(this: *TemplateParser) {
        if (this.source[this.position] == '\n') {
            this.advance(1);
        } else if ((this.source[this.position] == '\r') && (this.source[this.position + 1] == '\n')) {
            this.advance(2);
        }
    }

    frame addText(this: *TemplateParser, ch: char) {
        if (this.text.len() == 0) {
            this.textLine = this.line;
        }
        this.text.appendChar(ch);
    }

    frame expressionNode(this: *TemplateParser, kind: int, close: string, open: int) {
        local start: int = this.position + open;
        local end: int = findToken(this.source, start, close);
        if (end < 0) {
            throw "Unclosed Blade echo";
        }
        local node: *Node = newNode(kind, this.line);
        try {
            node.expr = parseExpression(this.source, start, end);
        } catch (message: string) {
            node.destroy();
            free(cast<*void>(node));
            throw message;
        }
        this.flushText();
        this.append(node);
        this.advance((end + cast<int>(strlen(close))) - this.position);
    }

    frame top(this: *TemplateParser, kind: int) ret *Node {
        if (this.stack.len() == 0) {
            throw "Unexpected Blade closing directive";
        }
        local node: *Node = this.stack.get(this.stack.len() - 1);
        if (node.kind != kind) {
            throw "Mismatched Blade closing directive";
        }
        return node;
    }

    frame open(this: *TemplateParser, node: *Node) {
        this.append(node);
        this.stack.push(node);
    }

    frame closeIf(this: *TemplateParser) {
        loop {
            local node: *Node = this.top(NODE_IF);
            this.stack.pop();
            if (!node.chained) {
                return;
            }
        }
    }

    # Directive arguments are the balanced parenthesized text after the name.
    # The statements of a @php or <?php block: `$name = expr;`, the
    # compound forms `.=`, `+=`, `-=`, `*=`, `/=` and `??=`, and expressions
    # evaluated for nothing; `echo a, b;` writes its values unescaped.
    # `//`, `#` and `/* */` comments are skipped.
    frame phpStatements(this: *TemplateParser, start: int, end: int) {
        local code: String = phpCode(this.source, start, end);
        local codeOwner: *String = &code;
        defer codeOwner.destroy();
        local text: string = code.data;
        local statements: Array<int> = Array<int>.new(4);
        local statementsOwner: *Array<int> = &statements;
        defer statementsOwner.destroy();
        splitOn(text, 0, end - start, ';', &statements);
        loop (local i: int = 0; i < statements.len(); i = i + 2) {
            local first: int = statements.get(i);
            local last: int = statements.get(i + 1);
            loop ((first < last) && isBlank(text[first])) {
                first = first + 1;
            }
            loop ((last > first) && isBlank(text[last - 1])) {
                last = last - 1;
            }
            if (first == last) {
                continue;
            }
            if (startsAt(text, first, "echo") && ((first + 4) < last) && !identifierPart(text[first + 4])) {
                local values: Array<int> = Array<int>.new(2);
                local valuesOwner: *Array<int> = &values;
                defer valuesOwner.destroy();
                splitOn(text, first + 4, last, ',', &values);
                loop (local v: int = 0; v < values.len(); v = v + 2) {
                    local echoed: *Node = newNode(NODE_RAW, this.line);
                    this.append(echoed);
                    echoed.expr = parseExpression(text, values.get(v), values.get(v + 1));
                }
                continue;
            }
            local statement: *Node = newNode(NODE_ASSIGN, this.line);
            this.append(statement);
            local at: int = first;
            if ((text[at] == '$') && identifierStart(text[at + 1])) {
                local nameEnd: int = at + 1;
                loop (identifierPart(text[nameEnd])) {
                    nameEnd = nameEnd + 1;
                }
                local operator: int = nameEnd;
                loop ((operator < last) && isBlank(text[operator])) {
                    operator = operator + 1;
                }
                local op: int = -1;
                local width: int = 0;
                local next: char = text[operator + 1];
                if ((text[operator] == '=') && (next != '=') && (next != '>')) {
                    op = 0;
                    width = 1;
                } else if (next == '=') {
                    local symbol: char = text[operator];
                    width = 2;
                    if (symbol == '.') {
                        op = OP_CONCAT;
                    } else if (symbol == '+') {
                        op = OP_ADD;
                    } else if (symbol == '-') {
                        op = OP_SUBTRACT;
                    } else if (symbol == '*') {
                        op = OP_MULTIPLY;
                    } else if (symbol == '/') {
                        op = OP_DIVIDE;
                    }
                } else if (startsAt(text, operator, "??=")) {
                    op = OP_COALESCE;
                    width = 3;
                }
                if (op >= 0) {
                    statement.keyName = copyRange(text, at + 1, nameEnd);
                    local value: *Expr = parseExpression(text, operator + width, last);
                    if (op == 0) {
                        statement.expr = value;
                    } else {
                        local current: *Expr = newExpr(EXPR_VARIABLE);
                        current.name = String.new(statement.keyName.data);
                        local combined: *Expr = newExpr(EXPR_BINARY);
                        combined.op = op;
                        combined.left = current;
                        combined.right = value;
                        statement.expr = combined;
                    }
                    continue;
                }
            }
            statement.expr = parseExpression(text, first, last);
        }
    }

    frame directive(this: *TemplateParser, name: String, argsStart: int, argsEnd: int, hasArgs: bool) {
        local n: string = name.data;
        local line: int = this.line;
        if (strcmp(n, "php") == 0) {
            if (!hasArgs) {
                throw "Unexpected @php";
            }
            this.phpStatements(argsStart, argsEnd);
            return;
        }
        if (strcmp(n, "endphp") == 0) {
            throw "Unexpected @endphp";
        }
        if ((strcmp(n, "if") == 0) || (strcmp(n, "unless") == 0) || (strcmp(n, "isset") == 0) || (strcmp(n, "hasSection") == 0) || (strcmp(n, "error") == 0) || ((strcmp(n, "empty") == 0) && hasArgs)) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local node: *Node = newNode(NODE_IF, line);
            this.open(node);
            if (strcmp(n, "if") == 0) {
                node.expr = parseExpression(this.source, argsStart, argsEnd);
            } else if (strcmp(n, "unless") == 0) {
                node.expr = newExpr(EXPR_NOT);
                node.expr.left = parseExpression(this.source, argsStart, argsEnd);
            } else if (strcmp(n, "error") == 0) {
                node.kind = NODE_ERROR;
                node.text = literalArgument(this.source, argsStart, argsEnd);
            } else {
                local call: *Expr = newExpr(EXPR_CALL);
                node.expr = call;
                call.name = String.new(n);
                call.args.push(parseExpression(this.source, argsStart, argsEnd));
            }
            return;
        }
        if (strcmp(n, "elseif") == 0) {
            if (!hasArgs) {
                throw "Unexpected @elseif";
            }
            this.chain(line).expr = parseExpression(this.source, argsStart, argsEnd);
            return;
        }
        if ((strcmp(n, "auth") == 0) || (strcmp(n, "guest") == 0) || (strcmp(n, "can") == 0) || (strcmp(n, "cannot") == 0) || (strcmp(n, "canany") == 0)) {
            local guarded: *Node = newNode(NODE_IF, line);
            this.open(guarded);
            guarded.expr = this.authorization(n, argsStart, argsEnd, hasArgs);
            return;
        }
        if ((strcmp(n, "elseauth") == 0) || (strcmp(n, "elseguest") == 0) || (strcmp(n, "elsecan") == 0) || (strcmp(n, "elsecannot") == 0) || (strcmp(n, "elsecanany") == 0)) {
            local chainedCheck: *Node = this.chain(line);
            chainedCheck.expr = this.authorization(&n[4], argsStart, argsEnd, hasArgs);
            return;
        }
        if ((strcmp(n, "endauth") == 0) || (strcmp(n, "endguest") == 0) || (strcmp(n, "endcan") == 0) || (strcmp(n, "endcannot") == 0) || (strcmp(n, "endcanany") == 0)) {
            this.closeIf();
            return;
        }
        if ((strcmp(n, "for") == 0) || (strcmp(n, "while") == 0)) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local repeat: *Node = newNode(NODE_FOR, line);
            this.open(repeat);
            if (strcmp(n, "while") == 0) {
                repeat.expr = parseExpression(this.source, argsStart, argsEnd);
                return;
            }
            local clauses: Array<int> = Array<int>.new(6);
            local clausesOwner: *Array<int> = &clauses;
            defer clausesOwner.destroy();
            splitOn(this.source, argsStart, argsEnd, ';', &clauses);
            if (clauses.len() != 6) {
                throw "Blade @for expects `$i = start; condition; step`";
            }
            this.forClause(repeat, clauses.get(0), clauses.get(1), true);
            repeat.expr = parseExpression(this.source, clauses.get(2), clauses.get(3));
            this.forClause(repeat, clauses.get(4), clauses.get(5), false);
            return;
        }
        if ((strcmp(n, "endfor") == 0) || (strcmp(n, "endwhile") == 0)) {
            local finished: *Node = this.top(NODE_FOR);
            if ((finished.keyName.data == nullptr) != (strcmp(n, "endwhile") == 0)) {
                throw "Mismatched Blade closing directive";
            }
            this.stack.pop();
            return;
        }
        if (strcmp(n, "else") == 0) {
            local branch: *Node = this.top(NODE_IF);
            if (branch.inAlternate) {
                throw "Unexpected @else";
            }
            branch.inAlternate = true;
            return;
        }
        if ((strcmp(n, "endif") == 0) || (strcmp(n, "endunless") == 0) || (strcmp(n, "endisset") == 0) || (strcmp(n, "endempty") == 0)) {
            this.closeIf();
            return;
        }
        if (strcmp(n, "enderror") == 0) {
            this.top(NODE_ERROR);
            this.stack.pop();
            return;
        }
        if (strcmp(n, "empty") == 0) {
            local loopNode: *Node = this.top(NODE_FOREACH);
            if (!loopNode.special || loopNode.inAlternate) {
                throw "Unexpected @empty";
            }
            loopNode.inAlternate = true;
            return;
        }
        if ((strcmp(n, "foreach") == 0) || (strcmp(n, "forelse") == 0)) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local each: *Node = newNode(NODE_FOREACH, line);
            each.special = strcmp(n, "forelse") == 0;
            this.open(each);
            # Split on the last top-level " as ".
            local split: int = -1;
            loop (local i: int = argsStart; (i + 4) <= argsEnd; i = i + 1) {
                if (startsAt(this.source, i, " as ")) {
                    split = i;
                }
            }
            if (split < 0) {
                throw "Blade @foreach expects `$items as $item`";
            }
            each.expr = parseExpression(this.source, argsStart, split);
            local arrow: int = findToken(this.source, split + 4, "=>");
            local itemStart: int = split + 4;
            if ((arrow >= 0) && (arrow < argsEnd)) {
                each.keyName = this.variableName(split + 4, arrow);
                itemStart = arrow + 2;
            }
            each.itemName = this.variableName(itemStart, argsEnd);
            return;
        }
        if ((strcmp(n, "endforeach") == 0) || (strcmp(n, "endforelse") == 0)) {
            local closing: *Node = this.top(NODE_FOREACH);
            if (closing.special != (strcmp(n, "endforelse") == 0)) {
                throw "Mismatched Blade closing directive";
            }
            this.stack.pop();
            return;
        }
        if ((strcmp(n, "break") == 0) || (strcmp(n, "continue") == 0)) {
            local jump: *Node = newNode(NODE_BREAK, line);
            if (strcmp(n, "continue") == 0) {
                jump.kind = NODE_CONTINUE;
            }
            this.append(jump);
            if (hasArgs) {
                jump.expr = parseExpression(this.source, argsStart, argsEnd);
            }
            return;
        }
        if (strcmp(n, "section") == 0) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local parts: Array<int> = Array<int>.new(4);
            local partsOwner: *Array<int> = &parts;
            defer partsOwner.destroy();
            splitArguments(this.source, argsStart, argsEnd, &parts);
            local section: *Node = newNode(NODE_SECTION, line);
            if (parts.len() == 4) {
                this.append(section);
                section.text = literalArgument(this.source, parts.get(0), parts.get(1));
                local inline: *Node = newNode(NODE_ECHO, line);
                section.children.push(inline);
                inline.expr = parseExpression(this.source, parts.get(2), parts.get(3));
                return;
            }
            if (parts.len() != 2) {
                section.destroy();
                free(cast<*void>(section));
                throw "Blade @section expects a name and an optional value";
            }
            this.open(section);
            section.text = literalArgument(this.source, argsStart, argsEnd);
            return;
        }
        if ((strcmp(n, "endsection") == 0) || (strcmp(n, "stop") == 0) || (strcmp(n, "show") == 0)) {
            local ended: *Node = this.top(NODE_SECTION);
            ended.special = strcmp(n, "show") == 0;
            this.stack.pop();
            return;
        }
        if (strcmp(n, "yield") == 0) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local yieldParts: Array<int> = Array<int>.new(4);
            local yieldOwner: *Array<int> = &yieldParts;
            defer yieldOwner.destroy();
            splitArguments(this.source, argsStart, argsEnd, &yieldParts);
            if (yieldParts.len() > 4) {
                throw "Blade @yield expects a name and an optional default";
            }
            local yielded: *Node = newNode(NODE_YIELD, line);
            this.append(yielded);
            yielded.text = literalArgument(this.source, yieldParts.get(0), yieldParts.get(1));
            if (yieldParts.len() == 4) {
                yielded.expr = parseExpression(this.source, yieldParts.get(2), yieldParts.get(3));
            }
            return;
        }
        if (strcmp(n, "extends") == 0) {
            if (!hasArgs || (this.template.parent.data != nullptr) || (this.stack.len() > 0)) {
                throw "Invalid Blade @extends";
            }
            this.template.parent = literalArgument(this.source, argsStart, argsEnd);
            checkViewName(this.template.parent.data);
            return;
        }
        if ((strcmp(n, "include") == 0) || (strcmp(n, "includeIf") == 0) || (strcmp(n, "includeWhen") == 0) || (strcmp(n, "includeUnless") == 0)) {
            this.include(n, line, argsStart, argsEnd, hasArgs);
            return;
        }
        if (strcmp(n, "switch") == 0) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local choice: *Node = newNode(NODE_SWITCH, line);
            this.open(choice);
            choice.expr = parseExpression(this.source, argsStart, argsEnd);
            return;
        }
        if ((strcmp(n, "case") == 0) || (strcmp(n, "default") == 0)) {
            this.switchCase(strcmp(n, "default") == 0, line, argsStart, argsEnd, hasArgs);
            return;
        }
        if (strcmp(n, "endswitch") == 0) {
            if ((this.stack.len() > 0) && (this.stack.get(this.stack.len() - 1).kind == NODE_CASE)) {
                this.stack.pop();
            }
            this.top(NODE_SWITCH);
            this.stack.pop();
            return;
        }
        if (strcmp(n, "props") == 0) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local props: *Node = newNode(NODE_PROPS, line);
            this.append(props);
            props.expr = parseExpression(this.source, argsStart, argsEnd);
            checkNameArray(props.expr, "Blade @props expects an array of names and defaults");
            return;
        }
        if (strcmp(n, "aware") == 0) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local aware: *Node = newNode(NODE_AWARE, line);
            this.append(aware);
            aware.expr = parseExpression(this.source, argsStart, argsEnd);
            checkNameArray(aware.expr, "Blade @aware expects an array of names and defaults");
            return;
        }
        if ((strcmp(n, "push") == 0) || (strcmp(n, "prepend") == 0) || (strcmp(n, "pushOnce") == 0) || (strcmp(n, "prependOnce") == 0)) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local pushed: *Node = newNode(NODE_PUSH, line);
            this.open(pushed);
            pushed.special = (strcmp(n, "prepend") == 0) || (strcmp(n, "prependOnce") == 0);
            pushed.chained = (strcmp(n, "pushOnce") == 0) || (strcmp(n, "prependOnce") == 0);
            pushed.text = literalArgument(this.source, argsStart, argsEnd);
            return;
        }
        if ((strcmp(n, "endpush") == 0) || (strcmp(n, "endprepend") == 0) || (strcmp(n, "endPushOnce") == 0) || (strcmp(n, "endPrependOnce") == 0)) {
            local closedPush: *Node = this.top(NODE_PUSH);
            local prepend: bool = (strcmp(n, "endprepend") == 0) || (strcmp(n, "endPrependOnce") == 0);
            local once: bool = (strcmp(n, "endPushOnce") == 0) || (strcmp(n, "endPrependOnce") == 0);
            if ((closedPush.special != prepend) || (closedPush.chained != once)) {
                throw "Mismatched Blade closing directive";
            }
            this.stack.pop();
            return;
        }
        if (strcmp(n, "stack") == 0) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local stacked: *Node = newNode(NODE_STACK, line);
            this.append(stacked);
            stacked.text = literalArgument(this.source, argsStart, argsEnd);
            return;
        }
        if (strcmp(n, "once") == 0) {
            this.open(newNode(NODE_ONCE, line));
            return;
        }
        if (strcmp(n, "endonce") == 0) {
            this.top(NODE_ONCE);
            this.stack.pop();
            return;
        }
        if ((strcmp(n, "class") == 0) || (strcmp(n, "style") == 0)) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local classes: *Node = newNode(NODE_CLASS, line);
            this.append(classes);
            classes.special = strcmp(n, "style") == 0;
            classes.expr = parseExpression(this.source, argsStart, argsEnd);
            if (classes.expr.kind != EXPR_ARRAY) {
                throw "Blade @class and @style expect an array";
            }
            return;
        }
        if ((strcmp(n, "checked") == 0) || (strcmp(n, "selected") == 0) || (strcmp(n, "disabled") == 0) || (strcmp(n, "readonly") == 0) || (strcmp(n, "required") == 0)) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local flag: *Node = newNode(NODE_FLAG, line);
            this.append(flag);
            flag.text = String.new(n);
            flag.expr = parseExpression(this.source, argsStart, argsEnd);
            return;
        }
        if (strcmp(n, "csrf") == 0) {
            this.append(newNode(NODE_CSRF, line));
            return;
        }
        if (strcmp(n, "method") == 0) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local method: *Node = newNode(NODE_METHOD, line);
            this.append(method);
            method.text = literalArgument(this.source, argsStart, argsEnd);
            return;
        }
        if ((strcmp(n, "lang") == 0) || (strcmp(n, "choice") == 0)) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            # Laravel echoes these without escaping.
            local translated: *Node = newNode(NODE_RAW, line);
            this.append(translated);
            local call: *Expr = newExpr(EXPR_CALL);
            translated.expr = call;
            if (strcmp(n, "lang") == 0) {
                call.name = String.new("__");
            } else {
                call.name = String.new("trans_choice");
            }
            local parser: ExprParser = ExprParser { text: this.source, position: argsStart, end: argsEnd, depth: 0 };
            loop {
                call.args.push(parser.parse());
                parser.skip();
                if (parser.position >= argsEnd) {
                    break;
                }
                if (!parser.accept(",")) {
                    throw "Invalid Blade expression";
                }
            }
            return;
        }
        if (strcmp(n, "json") == 0) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local encoded: *Node = newNode(NODE_JSON, line);
            this.append(encoded);
            encoded.expr = parseExpression(this.source, argsStart, argsEnd);
            return;
        }
        throw "Unsupported Blade directive";
    }

    # Moves the open @if into its alternate branch and opens a chained @if.
    frame chain(this: *TemplateParser, line: int) ret *Node {
        local current: *Node = this.top(NODE_IF);
        if (current.inAlternate) {
            throw "Unexpected @elseif";
        }
        current.inAlternate = true;
        local chained: *Node = newNode(NODE_IF, line);
        chained.chained = true;
        this.open(chained);
        return chained;
    }

    # @auth('guard'), @guest('guard'), @can('ability', $resource),
    # @cannot(...) and @canany([...], $resource) as internal helper calls.
    frame authorization(this: *TemplateParser, n: string, argsStart: int, argsEnd: int, hasArgs: bool) ret *Expr {
        local call: *Expr = newExpr(EXPR_CALL);
        local negate: bool = strcmp(n, "cannot") == 0;
        local result: *Expr = call;
        if (negate) {
            result = newExpr(EXPR_NOT);
            result.left = call;
        }
        try {
            # Template expressions cannot call these helpers: their names
            # start with '@'.
            if (strcmp(n, "auth") == 0) {
                call.name = String.new("@auth");
            } else if (strcmp(n, "guest") == 0) {
                call.name = String.new("@guest");
            } else if (strcmp(n, "canany") == 0) {
                call.name = String.new("@canany");
            } else {
                call.name = String.new("@can");
            }
            if (hasArgs) {
                local parts: Array<int> = Array<int>.new(4);
                local partsOwner: *Array<int> = &parts;
                defer partsOwner.destroy();
                splitArguments(this.source, argsStart, argsEnd, &parts);
                loop (local i: int = 0; i < parts.len(); i = i + 2) {
                    call.args.push(parseExpression(this.source, parts.get(i), parts.get(i + 1)));
                }
            }
            local auth: bool = (strcmp(n, "auth") == 0) || (strcmp(n, "guest") == 0);
            if ((auth && (call.args.len() > 1)) || (!auth && ((call.args.len() < 1) || (call.args.len() > 2)))) {
                throw "Wrong number of Blade directive arguments";
            }
        } catch (message: string) {
            freeExpr(result);
            throw message;
        }
        return result;
    }

    # The `$i = start` and `$i++` clauses of @for.
    frame forClause(this: *TemplateParser, node: *Node, start: int, end: int, initial: bool) {
        local first: int = start;
        local last: int = end;
        loop ((first < last) && isBlank(this.source[first])) {
            first = first + 1;
        }
        loop ((last > first) && isBlank(this.source[last - 1])) {
            last = last - 1;
        }
        local op: int = 0;
        local prefixed: bool = startsAt(this.source, first, "++") || startsAt(this.source, first, "--");
        if (prefixed) {
            op = OP_ADD;
            if (this.source[first] == '-') {
                op = OP_SUBTRACT;
            }
            first = first + 2;
        }
        if ((this.source[first] != '$') || !identifierStart(this.source[first + 1])) {
            throw "Blade @for clauses must assign a variable";
        }
        local nameEnd: int = first + 1;
        loop (identifierPart(this.source[nameEnd])) {
            nameEnd = nameEnd + 1;
        }
        local name: String = copyRange(this.source, first + 1, nameEnd);
        local nameOwner: *String = &name;
        defer nameOwner.destroy();
        if (initial) {
            node.keyName = String.new(name.data);
        } else if (strcmp(node.keyName.data, name.data) != 0) {
            throw "Blade @for must step the variable it initializes";
        }
        local at: int = nameEnd;
        loop ((at < last) && isBlank(this.source[at])) {
            at = at + 1;
        }
        local operand: int = at;
        if (prefixed || startsAt(this.source, at, "++") || startsAt(this.source, at, "--")) {
            if (!prefixed) {
                op = OP_ADD;
                if (this.source[at] == '-') {
                    op = OP_SUBTRACT;
                }
                at = at + 2;
            }
            if (initial || (at != last)) {
                throw "Invalid Blade @for clause";
            }
            node.stepOp = op;
            node.step = newExpr(EXPR_LITERAL);
            node.step.literal = intValue(1);
            return;
        }
        if (!initial && (startsAt(this.source, at, "+=") || startsAt(this.source, at, "-="))) {
            op = OP_ADD;
            if (this.source[at] == '-') {
                op = OP_SUBTRACT;
            }
            operand = at + 2;
        } else if ((this.source[at] == '=') && (this.source[at + 1] != '=')) {
            operand = at + 1;
        } else {
            throw "Invalid Blade @for clause";
        }
        local value: *Expr = parseExpression(this.source, operand, last);
        if (initial) {
            node.initial = value;
        } else {
            node.step = value;
            node.stepOp = op;
        }
    }

    # @include('view', [data]), @includeIf('view', [data]),
    # @includeWhen($condition, 'view', [data]) and @includeUnless(...).
    frame include(this: *TemplateParser, n: string, line: int, argsStart: int, argsEnd: int, hasArgs: bool) {
        if (!hasArgs) {
            throw "Blade directive expects arguments";
        }
        local parts: Array<int> = Array<int>.new(6);
        local partsOwner: *Array<int> = &parts;
        defer partsOwner.destroy();
        splitArguments(this.source, argsStart, argsEnd, &parts);
        local conditional: bool = (strcmp(n, "includeWhen") == 0) || (strcmp(n, "includeUnless") == 0);
        local first: int = 0;
        if (conditional) {
            first = 2;
        }
        if ((parts.len() != (first + 2)) && (parts.len() != (first + 4))) {
            throw "Blade @include expects a view name and optional data";
        }
        local included: *Node = newNode(NODE_INCLUDE, line);
        if (conditional) {
            local guard: *Node = newNode(NODE_IF, line);
            this.append(guard);
            guard.children.push(included);
            if (strcmp(n, "includeWhen") == 0) {
                guard.expr = parseExpression(this.source, parts.get(0), parts.get(1));
            } else {
                guard.expr = newExpr(EXPR_NOT);
                guard.expr.left = parseExpression(this.source, parts.get(0), parts.get(1));
            }
        } else {
            this.append(included);
        }
        included.special = strcmp(n, "includeIf") == 0;
        included.text = literalArgument(this.source, parts.get(first), parts.get(first + 1));
        checkViewName(included.text.data);
        if (parts.len() == (first + 4)) {
            included.expr = parseExpression(this.source, parts.get(first + 2), parts.get(first + 3));
            if (included.expr.kind != EXPR_ARRAY) {
                throw "Blade @include data must be an array";
            }
            loop (local i: int = 0; i < included.expr.keys.len(); i = i + 1) {
                local key: *Expr = included.expr.keys.get(i);
                if ((key == nullptr) || (key.kind != EXPR_LITERAL) || (key.literal.kind != VALUE_STRING) || !identifierStart(key.literal.text[0])) {
                    throw "Blade @include data keys must be variable names";
                }
            }
        }
    }

    frame switchCase(this: *TemplateParser, fallback: bool, line: int, argsStart: int, argsEnd: int, hasArgs: bool) {
        if ((this.stack.len() > 0) && (this.stack.get(this.stack.len() - 1).kind == NODE_CASE)) {
            this.stack.pop();
        }
        local choice: *Node = this.top(NODE_SWITCH);
        if (fallback == hasArgs) {
            throw "Blade @case expects a value and @default none";
        }
        # PHP allows only whitespace between a switch and its first case.
        local cases: Array<*Node> = Array<*Node>.new(4);
        loop (local i: int = 0; i < choice.children.len(); i = i + 1) {
            local child: *Node = choice.children.get(i);
            if (child.kind == NODE_CASE) {
                cases.push(child);
            } else {
                local k: int = 0;
                loop ((child.kind == NODE_TEXT) && isBlank(child.text.data[k])) {
                    k = k + 1;
                }
                if ((child.kind != NODE_TEXT) || (child.text.data[k] != 0)) {
                    cases.destroy();
                    throw "Unexpected content before the first @case";
                }
                child.destroy();
                free(cast<*void>(child));
            }
        }
        choice.children.destroy();
        choice.children = cases;
        local branch: *Node = newNode(NODE_CASE, line);
        branch.special = fallback;
        this.open(branch);
        if (!fallback) {
            branch.expr = parseExpression(this.source, argsStart, argsEnd);
        }
    }

    # An attribute value: literal text with optional {{ }} echoes.
    frame attributeText(this: *TemplateParser, start: int, end: int) ret *Expr {
        local echo: int = findToken(this.source, start, "{{");
        if ((echo < 0) || (echo >= end)) {
            local literal: *Expr = newExpr(EXPR_LITERAL);
            literal.name = copyRange(this.source, start, end);
            literal.literal = stringValue(literal.name.data);
            return literal;
        }
        local joined: *Expr = newExpr(EXPR_INTERPOLATE);
        try {
            local position: int = start;
            loop (position < end) {
                local open: int = findToken(this.source, position, "{{");
                if ((open < 0) || (open >= end)) {
                    open = end;
                }
                if (open > position) {
                    local text: *Expr = newExpr(EXPR_LITERAL);
                    joined.args.push(text);
                    text.name = copyRange(this.source, position, open);
                    text.literal = stringValue(text.name.data);
                }
                if (open == end) {
                    break;
                }
                local close: int = findToken(this.source, open + 2, "}}");
                if ((close < 0) || (close >= end)) {
                    throw "Unclosed Blade echo";
                }
                local escaped: *Expr = newExpr(EXPR_ESCAPE);
                joined.args.push(escaped);
                escaped.left = parseExpression(this.source, open + 2, close);
                position = close + 2;
            }
        } catch (message: string) {
            freeExpr(joined);
            throw message;
        }
        return joined;
    }

    # Parses one attribute at `i` into `owner.alternate`; returns its end.
    frame componentAttribute(this: *TemplateParser, owner: *Node, start: int) ret int {
        local i: int = start;
        local bound: bool = false;
        if ((this.source[i] == ':') && (this.source[i + 1] == ':')) {
            # ::name passes a literal attribute named :name, as for Alpine.
            i = i + 1;
        } else if (this.source[i] == ':') {
            bound = true;
            i = i + 1;
        }
        local attribute: *Node = newNode(NODE_ATTRIBUTE, this.line);
        owner.alternate.push(attribute);
        attribute.special = bound;
        if (bound && (this.source[i] == '$')) {
            # :$name is shorthand for :name="$name".
            local nameEnd: int = i + 1;
            if (!identifierStart(this.source[nameEnd])) {
                throw "Invalid Blade component attribute";
            }
            loop (identifierPart(this.source[nameEnd])) {
                nameEnd = nameEnd + 1;
            }
            attribute.text = copyRange(this.source, i + 1, nameEnd);
            attribute.expr = newExpr(EXPR_VARIABLE);
            attribute.expr.name = copyRange(this.source, i + 1, nameEnd);
            return nameEnd;
        }
        local nameStart: int = i;
        loop (attributeNameChar(this.source[i])) {
            i = i + 1;
        }
        if (i == nameStart) {
            throw "Invalid Blade component attribute";
        }
        attribute.text = copyRange(this.source, nameStart, i);
        local j: int = i;
        loop (isBlank(this.source[j])) {
            j = j + 1;
        }
        if (this.source[j] != '=') {
            if (bound) {
                throw "A bound Blade component attribute needs a value";
            }
            attribute.expr = newExpr(EXPR_LITERAL);
            attribute.expr.literal = boolValue(true);
            return i;
        }
        j = j + 1;
        loop (isBlank(this.source[j])) {
            j = j + 1;
        }
        local quote: char = this.source[j];
        if ((quote != '"') && (quote != '\'')) {
            throw "Blade component attribute values must be quoted";
        }
        local valueEnd: int = j + 1;
        loop (this.source[valueEnd] != quote) {
            if (this.source[valueEnd] == 0) {
                throw "Unclosed Blade component attribute";
            }
            valueEnd = valueEnd + 1;
        }
        if (bound) {
            attribute.expr = parseExpression(this.source, j + 1, valueEnd);
        } else {
            attribute.expr = this.attributeText(j + 1, valueEnd);
        }
        return valueEnd + 1;
    }

    # <x-name ...>, <x-name ... />, </x-name>, <x-slot:name> and </x-slot>.
    frame componentTag(this: *TemplateParser) {
        local p: int = this.position;
        local closing: bool = this.source[p + 1] == '/';
        local i: int = p + 3;
        if (closing) {
            i = p + 4;
        }
        local nameStart: int = i;
        loop (componentNameChar(this.source[i])) {
            i = i + 1;
        }
        local name: String = copyRange(this.source, nameStart, i);
        local nameOwner: *String = &name;
        defer nameOwner.destroy();
        local slot: bool = (strcmp(name.data, "slot") == 0) || startsAt(name.data, 0, "slot:");
        if (closing) {
            loop (isBlank(this.source[i])) {
                i = i + 1;
            }
            if (this.source[i] != '>') {
                throw "Invalid Blade component closing tag";
            }
            if (slot) {
                this.top(NODE_SLOT);
            } else if (strcmp(this.top(NODE_COMPONENT).text.data, name.data) != 0) {
                throw "Mismatched Blade component closing tag";
            }
            this.stack.pop();
            this.advance((i + 1) - p);
            return;
        }
        local node: *Node = nullptr;
        if (slot) {
            # The slot belongs to the nearest enclosing component; Blade
            # directives such as @isset may stand between them.
            local owner: int = this.stack.len() - 1;
            loop ((owner >= 0) && (this.stack.get(owner).kind != NODE_COMPONENT)) {
                if (this.stack.get(owner).kind == NODE_SLOT) {
                    throw "<x-slot> cannot be inside another slot";
                }
                owner = owner - 1;
            }
            if (owner < 0) {
                throw "<x-slot> must be inside a component";
            }
            node = newNode(NODE_SLOT, this.line);
            this.append(node);
            if (name.data[4] == ':') {
                node.text = String.new(&name.data[5]);
            }
        } else {
            # Only a namespace prefix may use colons: <x-mail::button>.
            local separator: int = findToken(name.data, 0, "::");
            local colon: int = findToken(name.data, 0, ":");
            if ((colon >= 0) && ((separator <= 0) || (colon != separator) || (findToken(name.data, separator + 2, ":") >= 0) || (name.data[separator + 2] == 0))) {
                throw "Unsupported Blade component name";
            }
            node = newNode(NODE_COMPONENT, this.line);
            this.append(node);
            node.text = String.new(name.data);
            checkViewName(node.text.data);
        }
        local selfClosing: bool = false;
        loop {
            loop (isBlank(this.source[i])) {
                i = i + 1;
            }
            local c: char = this.source[i];
            if (c == 0) {
                throw "Unclosed Blade component tag";
            }
            if ((c == '/') && (this.source[i + 1] == '>')) {
                selfClosing = true;
                i = i + 2;
                break;
            }
            if (c == '>') {
                i = i + 1;
                break;
            }
            i = this.componentAttribute(node, i);
        }
        if (slot) {
            # A slot takes its name from the tag or from a static name="...".
            loop (local k: int = 0; k < node.alternate.len(); k = k + 1) {
                local attribute: *Node = node.alternate.get(k);
                if ((node.text.data != nullptr) || attribute.special || (strcmp(attribute.text.data, "name") != 0) || (attribute.expr.kind != EXPR_LITERAL) || (attribute.expr.literal.kind != VALUE_STRING)) {
                    throw "Blade slots accept only a name";
                }
                node.text = String.new(attribute.expr.literal.text);
            }
            if ((node.text.data == nullptr) || !identifierStart(node.text.data[0])) {
                throw "A Blade slot needs a name";
            }
        }
        if (!selfClosing) {
            this.stack.push(node);
        }
        this.advance(i - p);
    }

    frame variableName(this: *TemplateParser, start: int, end: int) ret String {
        local first: int = start;
        local last: int = end;
        loop ((first < last) && isBlank(this.source[first])) {
            first = first + 1;
        }
        loop ((last > first) && isBlank(this.source[last - 1])) {
            last = last - 1;
        }
        if (((last - first) < 2) || (this.source[first] != '$') || !identifierStart(this.source[first + 1])) {
            throw "Blade @foreach expects a variable name";
        }
        loop (local i: int = first + 1; i < last; i = i + 1) {
            if (!identifierPart(this.source[i])) {
                throw "Blade @foreach expects a variable name";
            }
        }
        return copyRange(this.source, first + 1, last);
    }

    frame known(this: *TemplateParser, name: string) ret bool {
        local directives: string[83] = ["if", "elseif", "else", "endif", "unless", "endunless", "isset", "endisset", "empty", "endempty", "foreach", "endforeach", "forelse", "endforelse", "break", "continue", "section", "endsection", "show", "stop", "yield", "extends", "include", "csrf", "method", "json", "error", "enderror", "hasSection", "verbatim", "endverbatim", "php", "endphp", "includeIf", "includeWhen", "includeUnless", "switch", "case", "default", "endswitch", "props", "push", "endpush", "prepend", "endprepend", "pushOnce", "endPushOnce", "prependOnce", "endPrependOnce", "stack", "once", "endonce", "class", "style", "checked", "selected", "disabled", "readonly", "required", "for", "endfor", "while", "endwhile", "component", "endcomponent", "parent", "auth", "elseauth", "endauth", "guest", "elseguest", "endguest", "can", "elsecan", "endcan", "cannot", "elsecannot", "endcannot", "canany", "elsecanany", "endcanany", "lang", "choice"];
        loop (local i: int = 0; i < 83; i = i + 1) {
            if (strcmp(directives[i], name) == 0) {
                return true;
            }
        }
        return strcmp(name, "aware") == 0;
    }

    frame parse(this: *TemplateParser) {
        loop (this.source[this.position] != 0) {
            local p: int = this.position;
            local ch: char = this.source[p];
            if (startsAt(this.source, p, "{{--")) {
                local close: int = findToken(this.source, p + 4, "--}}");
                if (close < 0) {
                    throw "Unclosed Blade comment";
                }
                this.advance((close + 4) - p);
                continue;
            }
            if (startsAt(this.source, p, "@{{")) {
                this.addText('{');
                this.addText('{');
                this.advance(3);
                continue;
            }
            if (startsAt(this.source, p, "{!!")) {
                this.expressionNode(NODE_RAW, "!!}", 3);
                continue;
            }
            if (startsAt(this.source, p, "{{")) {
                this.expressionNode(NODE_ECHO, "}}", 2);
                continue;
            }
            if ((ch == '<') && (startsAt(this.source, p, "<x-") || startsAt(this.source, p, "</x-"))) {
                local nameAt: int = p + 3;
                if (this.source[p + 1] == '/') {
                    nameAt = p + 4;
                }
                if (identifierStart(this.source[nameAt])) {
                    this.flushText();
                    this.componentTag();
                    # Component tags compile to PHP blocks, which consume
                    # the newline that follows them.
                    this.skipNewline();
                    continue;
                }
            }
            if (startsAt(this.source, p, "<?php") || startsAt(this.source, p, "<?=")) {
                # Raw PHP blocks: statements, or <?= an unescaped echo.
                local closeTag: int = findToken(this.source, p + 3, "?>");
                if (closeTag < 0) {
                    throw "Unclosed PHP block";
                }
                this.flushText();
                if (this.source[p + 2] == '=') {
                    local shortEcho: *Node = newNode(NODE_RAW, this.line);
                    this.append(shortEcho);
                    local echoEnd: int = closeTag;
                    loop ((echoEnd > (p + 3)) && (isBlank(this.source[echoEnd - 1]) || (this.source[echoEnd - 1] == ';'))) {
                        echoEnd = echoEnd - 1;
                    }
                    shortEcho.expr = parseExpression(this.source, p + 3, echoEnd);
                } else {
                    this.phpStatements(p + 5, closeTag);
                }
                this.advance((closeTag + 2) - p);
                # PHP's closing tag consumes the newline after it.
                this.skipNewline();
                continue;
            }
            if ((ch == '@') && (this.source[p + 1] == '@')) {
                this.addText('@');
                this.advance(2);
                continue;
            }
            if ((ch == '@') && identifierStart(this.source[p + 1]) && ((p == 0) || !identifierPart(this.source[p - 1]))) {
                local end: int = p + 1;
                loop (identifierPart(this.source[end])) {
                    end = end + 1;
                }
                local name: String = copyRange(this.source, p + 1, end);
                local nameOwner: *String = &name;
                defer nameOwner.destroy();
                if (!this.known(name.data)) {
                    this.addText(ch);
                    this.advance(1);
                    continue;
                }
                local afterName: int = end;
                loop ((this.source[afterName] == ' ') || (this.source[afterName] == '\t')) {
                    afterName = afterName + 1;
                }
                if ((strcmp(name.data, "php") == 0) && (this.source[afterName] != '(')) {
                    # @php ... @endphp compiles to one PHP block.
                    local phpEnd: int = findToken(this.source, end, "@endphp");
                    if (phpEnd < 0) {
                        throw "Unclosed Blade @php";
                    }
                    this.flushText();
                    this.phpStatements(end, phpEnd);
                    this.advance((phpEnd + 7) - p);
                    this.skipNewline();
                    continue;
                }
                if (strcmp(name.data, "verbatim") == 0) {
                    local verbatimEnd: int = findToken(this.source, end, "@endverbatim");
                    if (verbatimEnd < 0) {
                        throw "Unclosed Blade @verbatim";
                    }
                    this.advance(end - p);
                    loop (this.position < verbatimEnd) {
                        this.addText(this.source[this.position]);
                        this.advance(1);
                    }
                    # Blade keeps the whitespace around a verbatim block.
                    this.advance(12);
                    continue;
                }
                # Arguments follow the name, optionally after spaces.
                local open: int = end;
                loop ((this.source[open] == ' ') || (this.source[open] == '\t')) {
                    open = open + 1;
                }
                local hasArgs: bool = false;
                local argsStart: int = 0;
                local argsEnd: int = 0;
                local consumed: int = end;
                if (this.source[open] == '(') {
                    local depth: int = 0;
                    local quote: char = cast<char>(0);
                    local i: int = open;
                    loop {
                        local c: char = this.source[i];
                        if (c == 0) {
                            throw "Unclosed Blade directive arguments";
                        }
                        if (quote != 0) {
                            if ((c == '\\') && (this.source[i + 1] != 0)) {
                                i = i + 1;
                            } else if (c == quote) {
                                quote = cast<char>(0);
                            }
                        } else if ((c == '\'') || (c == '"')) {
                            quote = c;
                        } else if (c == '(') {
                            depth = depth + 1;
                        } else if (c == ')') {
                            depth = depth - 1;
                            if (depth == 0) {
                                break;
                            }
                        }
                        i = i + 1;
                    }
                    hasArgs = true;
                    argsStart = open + 1;
                    argsEnd = i;
                    consumed = i + 1;
                }
                this.flushText();
                this.directive(name, argsStart, argsEnd, hasArgs);
                this.advance(consumed - p);
                this.skipNewline();
                continue;
            }
            this.addText(ch);
            this.advance(1);
        }
        this.flushText();
        if (this.stack.len() > 0) {
            throw "Unclosed Blade block directive";
        }
    }
}

# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

struct Binding {
    name: string,
    value: Value,
}

struct LoopState {
    index: int,
    count: int,
}

struct SectionContent {
    name: string,
    content: String,
}

struct StackEntry {
    name: string,
    content: String,
    prepend: bool,
}

# A component's attributes. `raw` values become props and variables; `safe`
# values are escaped for output unless the template wrote them literally.
struct AttributeBag {
    names: Array<string>,
    raw: Array<Value>,
    safe: Array<Value>,
}

# user-name and user_name -> userName. Returns a null String for names that
# cannot be variables, such as wire:model.
frame camelName(name: string) ret String {
    if ((name == nullptr) || !identifierStart(name[0])) {
        return String.new(nullptr);
    }
    local out: StringBuilder = StringBuilder.new(16);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    local upper: bool = false;
    local i: int = 0;
    loop (name[i] != 0) {
        local ch: char = name[i];
        if ((ch == '-') || (ch == '_')) {
            upper = out.len() > 0;
        } else if (!identifierPart(ch)) {
            return String.new(nullptr);
        } else if (upper && (ch >= 'a') && (ch <= 'z')) {
            out.appendChar(cast<char>(ch - 32));
            upper = false;
        } else {
            out.appendChar(ch);
            upper = false;
        }
        i = i + 1;
    }
    return String.new(out.toString());
}

frame trimmedCopy(text: string) ret String {
    local first: int = 0;
    loop (isBlank(text[first])) {
        first = first + 1;
    }
    local last: int = cast<int>(strlen(text));
    loop ((last > first) && isBlank(text[last - 1])) {
        last = last - 1;
    }
    return copyRange(text, first, last);
}

struct RenderContext {
    views: *Views,
    request: *Request,
    root: ulong,
    rootInfo: *TypeInfo,
    scope: Array<Binding>,
    loops: Array<LoopState>,
    sections: Array<SectionContent>,
    temps: Array<String>,
    jump: int,
    depth: int,
    template: *Template,
    line: int,
    # A component sees bindings and loops from these indices onward.
    scopeBase: int,
    loopBase: int,
    switches: int,
    # Open @for and @while loops, which accept @break and @continue.
    repeats: int,
    bags: Array<AttributeBag>,
    stacks: Array<StackEntry>,
    onces: Array<ulong>,
    # Route::view: route parameters are view variables after the data.
    routeVariables: bool,
    # The attribute bags passed to the components being rendered, outermost
    # first, for @aware.
    componentBags: Array<int>,
    # The named slots of the component whose content is rendering; an
    # <x-slot> anywhere in that content (inside @if, @isset, loops) binds
    # there.
    slotTarget: *Array<Binding>,

    frame destroy(this: *RenderContext) {
        this.scope.destroy();
        this.loops.destroy();
        loop (local b: int = 0; b < this.bags.len(); b = b + 1) {
            local bag: *AttributeBag = this.bags.getRef(b);
            bag.names.destroy();
            bag.raw.destroy();
            bag.safe.destroy();
        }
        this.bags.destroy();
        loop (local s: int = 0; s < this.stacks.len(); s = s + 1) {
            this.stacks.getRef(s).content.destroy();
        }
        this.stacks.destroy();
        this.onces.destroy();
        this.componentBags.destroy();
        loop (local i: int = 0; i < this.sections.len(); i = i + 1) {
            this.sections.getRef(i).content.destroy();
        }
        this.sections.destroy();
        loop (local j: int = 0; j < this.temps.len(); j = j + 1) {
            this.temps.getRef(j).destroy();
        }
        this.temps.destroy();
    }

    # Keeps an owned string alive until rendering completes.
    frame keep(this: *RenderContext, text: String) ret Value {
        this.temps.push(text);
        return stringValue(this.temps.getRef(this.temps.len() - 1).data);
    }

    # Trimmed rendered markup, as Blade stores component slots.
    frame html(this: *RenderContext, text: string) ret Value {
        this.temps.push(trimmedCopy(text));
        return htmlValue(this.temps.getRef(this.temps.len() - 1).data);
    }

    # A camelCase variable name kept for the render, or nullptr.
    frame keepName(this: *RenderContext, name: string) ret string {
        local camel: String = camelName(name);
        if (camel.data == nullptr) {
            return nullptr;
        }
        return this.keep(camel).text;
    }

    frame fail(this: *RenderContext, message: string) {
        this.views.record(this.template, this.line, message);
        throw message;
    }

    frame lookup(this: *RenderContext, name: string, soft: bool) ret Value {
        local i: int = this.scope.len() - 1;
        loop (i >= this.scopeBase) {
            local binding: *Binding = this.scope.getRef(i);
            if (strcmp(binding.name, name) == 0) {
                return binding.value;
            }
            i = i - 1;
        }
        if ((strcmp(name, "loop") == 0) && (this.loops.len() > this.loopBase)) {
            local current: Value = nullValue();
            current.kind = VALUE_LOOP;
            current.number = cast<long>(this.loops.len() - 1);
            return current;
        }
        if ((this.root != 0) && (this.rootInfo != nullptr) && (this.rootInfo.kind == TYPE_KIND_STRUCT)) {
            local field: int = fieldNamed(this.rootInfo, name);
            if (field >= 0) {
                return loadValue(this.root + this.rootInfo.fields[field].offset, this.rootInfo.fields[field].type_info);
            }
        }
        if (this.routeVariables && (this.request != nullptr) && this.request.params.has(name)) {
            return stringValue(this.request.params.get(name).unwrap());
        }
        if (!soft) {
            this.fail("Undefined view variable");
        }
        return nullValue();
    }

    frame member(this: *RenderContext, target: Value, name: string, soft: bool) ret Value {
        if (target.kind == VALUE_NULL) {
            return nullValue();
        }
        if (target.kind == VALUE_LOOP) {
            local state: LoopState = this.loops.get(cast<int>(target.number));
            if (strcmp(name, "index") == 0) {
                return intValue(cast<long>(state.index));
            }
            if (strcmp(name, "iteration") == 0) {
                return intValue(cast<long>(state.index + 1));
            }
            if (strcmp(name, "count") == 0) {
                return intValue(cast<long>(state.count));
            }
            if (strcmp(name, "remaining") == 0) {
                return intValue(cast<long>((state.count - state.index) - 1));
            }
            if (strcmp(name, "first") == 0) {
                return boolValue(state.index == 0);
            }
            if (strcmp(name, "last") == 0) {
                return boolValue(state.index == (state.count - 1));
            }
            if (strcmp(name, "even") == 0) {
                return boolValue(((state.index + 1) % 2) == 0);
            }
            if (strcmp(name, "odd") == 0) {
                return boolValue(((state.index + 1) % 2) == 1);
            }
            if (strcmp(name, "depth") == 0) {
                return intValue((target.number - cast<long>(this.loopBase)) + 1);
            }
            if (strcmp(name, "parent") == 0) {
                if (target.number <= cast<long>(this.loopBase)) {
                    return nullValue();
                }
                local parent: Value = target;
                parent.number = target.number - 1;
                return parent;
            }
        } else if ((target.kind == VALUE_REF) && (target.info.kind == TYPE_KIND_STRUCT)) {
            local field: int = fieldNamed(target.info, name);
            if (field >= 0) {
                return loadValue(target.address + target.info.fields[field].offset, target.info.fields[field].type_info);
            }
        }
        if (!soft) {
            this.fail("Undefined view property");
        }
        return nullValue();
    }

    frame display(this: *RenderContext, value: Value, out: *StringBuilder) {
        if ((value.kind == VALUE_STRING) || (value.kind == VALUE_HTML)) {
            out.append(value.text);
        } else if (value.kind == VALUE_BAG) {
            this.renderBag(cast<int>(value.number), out);
        } else if (value.kind == VALUE_INT) {
            out.appendLong(value.number);
        } else if (value.kind == VALUE_BOOL) {
            if (value.number != 0) {
                out.appendChar('1');
            }
        } else if (value.kind == VALUE_FLOAT) {
            local digits: char[40];
            snprintf(&digits[0], 40, "%.14G", value.real);
            out.append(&digits[0]);
        } else if (value.kind != VALUE_NULL) {
            this.fail("Cannot display a structured view value");
        }
    }

    frame stringify(this: *RenderContext, value: Value) ret Value {
        if ((value.kind == VALUE_STRING) || (value.kind == VALUE_NULL)) {
            return value;
        }
        if (value.kind == VALUE_HTML) {
            return stringValue(value.text);
        }
        local out: StringBuilder = StringBuilder.new(24);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        this.display(value, &out);
        return this.keep(String.new(out.toString()));
    }

    frame numeric(this: *RenderContext, value: Value) ret Value {
        if ((value.kind == VALUE_INT) || (value.kind == VALUE_FLOAT)) {
            return value;
        }
        if ((value.kind == VALUE_BOOL) || (value.kind == VALUE_NULL)) {
            return intValue(value.number);
        }
        this.fail("Arithmetic requires numeric view values");
        return value;
    }

    frame compare(this: *RenderContext, left: Value, right: Value) ret int {
        if (((left.kind == VALUE_INT) || (left.kind == VALUE_FLOAT)) && ((right.kind == VALUE_INT) || (right.kind == VALUE_FLOAT))) {
            local a: double = left.real;
            local b: double = right.real;
            if (left.kind == VALUE_INT) {
                a = cast<double>(left.number);
            }
            if (right.kind == VALUE_INT) {
                b = cast<double>(right.number);
            }
            if (a < b) {
                return -1;
            }
            if (a > b) {
                return 1;
            }
            return 0;
        }
        if ((left.kind == VALUE_STRING) && (right.kind == VALUE_STRING)) {
            return strcmp(left.text, right.text);
        }
        this.fail("Cannot compare these view values");
        return 0;
    }

    frame equal(this: *RenderContext, leftValue: Value, rightValue: Value, strict: bool) ret bool {
        local left: Value = leftValue;
        local right: Value = rightValue;
        if (left.kind == VALUE_HTML) {
            left.kind = VALUE_STRING;
        }
        if (right.kind == VALUE_HTML) {
            right.kind = VALUE_STRING;
        }
        if (strict && (left.kind != right.kind)) {
            return false;
        }
        if ((left.kind == VALUE_NULL) || (right.kind == VALUE_NULL) || (left.kind == VALUE_BOOL) || (right.kind == VALUE_BOOL)) {
            if ((left.kind == VALUE_NULL) && (right.kind == VALUE_NULL)) {
                return true;
            }
            return truthy(left) == truthy(right);
        }
        if ((left.kind == VALUE_REF) || (right.kind == VALUE_REF) || (left.kind == VALUE_LOOP) || (right.kind == VALUE_LOOP) || (left.kind == VALUE_BAG) || (right.kind == VALUE_BAG)) {
            return (left.kind == right.kind) && (left.address == right.address) && (left.number == right.number);
        }
        if ((left.kind == VALUE_STRING) != (right.kind == VALUE_STRING)) {
            local leftText: Value = this.stringify(left);
            local rightText: Value = this.stringify(right);
            return strcmp(leftText.text, rightText.text) == 0;
        }
        return this.compare(left, right) == 0;
    }

    frame arithmetic(this: *RenderContext, op: int, leftValue: Value, rightValue: Value) ret Value {
        local left: Value = this.numeric(leftValue);
        local right: Value = this.numeric(rightValue);
        if ((left.kind == VALUE_INT) && (right.kind == VALUE_INT) && (op != OP_DIVIDE)) {
            if (op == OP_ADD) {
                return intValue(left.number + right.number);
            }
            if (op == OP_SUBTRACT) {
                return intValue(left.number - right.number);
            }
            if (op == OP_MULTIPLY) {
                return intValue(left.number * right.number);
            }
            if (right.number == 0) {
                this.fail("Modulo by zero in view");
            }
            return intValue(left.number % right.number);
        }
        local a: double = left.real;
        local b: double = right.real;
        if (left.kind == VALUE_INT) {
            a = cast<double>(left.number);
        }
        if (right.kind == VALUE_INT) {
            b = cast<double>(right.number);
        }
        if (op == OP_ADD) {
            return floatValue(a + b);
        }
        if (op == OP_SUBTRACT) {
            return floatValue(a - b);
        }
        if (op == OP_MULTIPLY) {
            return floatValue(a * b);
        }
        if (b == 0.0) {
            this.fail("Division by zero in view");
        }
        if (op == OP_DIVIDE) {
            if ((left.kind == VALUE_INT) && (right.kind == VALUE_INT) && ((left.number % right.number) == 0)) {
                return intValue(left.number / right.number);
            }
            return floatValue(a / b);
        }
        this.fail("Modulo requires integer view values");
        return nullValue();
    }

    frame evaluate(this: *RenderContext, expr: *Expr) ret Value {
        return this.evaluateMode(expr, false);
    }

    # Soft evaluation yields null for undefined variables and properties, as
    # isset, empty and ?? do in PHP.
    frame evaluateMode(this: *RenderContext, expr: *Expr, soft: bool) ret Value {
        if (expr.kind == EXPR_LITERAL) {
            return expr.literal;
        }
        if (expr.kind == EXPR_VARIABLE) {
            return this.lookup(expr.name.data, soft);
        }
        if (expr.kind == EXPR_MEMBER) {
            return this.member(this.evaluateMode(expr.left, soft), expr.name.data, soft);
        }
        if (expr.kind == EXPR_NOT) {
            return boolValue(!truthy(this.evaluate(expr.left)));
        }
        if (expr.kind == EXPR_NEGATE) {
            return this.arithmetic(OP_SUBTRACT, intValue(0), this.evaluate(expr.left));
        }
        if (expr.kind == EXPR_TERNARY) {
            if (truthy(this.evaluate(expr.left))) {
                return this.evaluate(expr.right);
            }
            return this.evaluate(expr.third);
        }
        if (expr.kind == EXPR_CALL) {
            return this.call(expr);
        }
        if (expr.kind == EXPR_METHOD) {
            return this.method(expr);
        }
        if (expr.kind == EXPR_ESCAPE) {
            local escaped: StringBuilder = StringBuilder.new(32);
            local escapedOwner: *StringBuilder = &escaped;
            defer escapedOwner.destroy();
            this.echo(this.evaluate(expr.left), &escaped, true);
            return this.keep(String.new(escaped.toString()));
        }
        if (expr.kind == EXPR_INTERPOLATE) {
            local joined: StringBuilder = StringBuilder.new(32);
            local joinedOwner: *StringBuilder = &joined;
            defer joinedOwner.destroy();
            loop (local i: int = 0; i < expr.args.len(); i = i + 1) {
                this.display(this.evaluate(expr.args.get(i)), &joined);
            }
            return this.keep(String.new(joined.toString()));
        }
        if (expr.kind == EXPR_ARRAY) {
            this.fail("Array literals are only supported as directive and attribute method arguments");
        }
        if (expr.kind == EXPR_INDEX) {
            # $list[0] reads an element; $value['name'] a field, as for ->.
            local container: Value = this.evaluateMode(expr.left, soft);
            local key: Value = this.evaluate(expr.right);
            if (key.kind == VALUE_INT) {
                local sequence: Sequence = sequenceOf(container);
                if (sequence.valid) {
                    if ((key.number >= 0) && (key.number < cast<long>(sequence.count))) {
                        return elementAt(sequence, cast<int>(key.number));
                    }
                    if (!soft) {
                        this.fail("Undefined array key");
                    }
                    return nullValue();
                }
            }
            if (container.kind == VALUE_NULL) {
                return nullValue();
            }
            local name: Value = this.stringify(key);
            return this.member(container, name.text, soft);
        }
        if (expr.kind == EXPR_MATCH) {
            # Arms compare with ===, in order; only the chosen result runs.
            local subject: Value = this.evaluate(expr.left);
            local fallback: int = -1;
            loop (local i: int = 0; i < expr.keys.len(); i = i + 1) {
                local conditions: *Expr = expr.keys.get(i);
                if (conditions == nullptr) {
                    fallback = i;
                    continue;
                }
                loop (local j: int = 0; j < conditions.args.len(); j = j + 1) {
                    if (this.equal(subject, this.evaluate(conditions.args.get(j)), true)) {
                        return this.evaluate(expr.args.get(i));
                    }
                }
            }
            if (fallback < 0) {
                this.fail("Unhandled match case");
            }
            return this.evaluate(expr.args.get(fallback));
        }
        local op: int = expr.op;
        if (op == OP_COALESCE) {
            local candidate: Value = this.evaluateMode(expr.left, true);
            if (candidate.kind != VALUE_NULL) {
                return candidate;
            }
            return this.evaluate(expr.right);
        }
        if (op == OP_OR) {
            return boolValue(truthy(this.evaluate(expr.left)) || truthy(this.evaluate(expr.right)));
        }
        if (op == OP_AND) {
            return boolValue(truthy(this.evaluate(expr.left)) && truthy(this.evaluate(expr.right)));
        }
        local left: Value = this.evaluate(expr.left);
        local right: Value = this.evaluate(expr.right);
        if (op == OP_EQUAL) {
            return boolValue(this.equal(left, right, false));
        }
        if (op == OP_NOT_EQUAL) {
            return boolValue(!this.equal(left, right, false));
        }
        if (op == OP_IDENTICAL) {
            return boolValue(this.equal(left, right, true));
        }
        if (op == OP_NOT_IDENTICAL) {
            return boolValue(!this.equal(left, right, true));
        }
        if (op == OP_LESS) {
            return boolValue(this.compare(left, right) < 0);
        }
        if (op == OP_LESS_EQUAL) {
            return boolValue(this.compare(left, right) <= 0);
        }
        if (op == OP_GREATER) {
            return boolValue(this.compare(left, right) > 0);
        }
        if (op == OP_GREATER_EQUAL) {
            return boolValue(this.compare(left, right) >= 0);
        }
        if (op == OP_CONCAT) {
            local out: StringBuilder = StringBuilder.new(32);
            local owner: *StringBuilder = &out;
            defer owner.destroy();
            this.display(left, &out);
            this.display(right, &out);
            return this.keep(String.new(out.toString()));
        }
        return this.arithmetic(op, left, right);
    }

    frame requireRequest(this: *RenderContext) ret *Request {
        if (this.request == nullptr) {
            this.fail("This view helper requires the current request");
        }
        return this.request;
    }

    frame argumentCount(this: *RenderContext, expr: *Expr, minimum: int, maximum: int) {
        if ((expr.args.len() < minimum) || (expr.args.len() > maximum)) {
            this.fail("Wrong number of view helper arguments");
        }
    }

    frame call(this: *RenderContext, expr: *Expr) ret Value {
        local name: string = expr.name.data;
        if ((strcmp(name, "isset") == 0) || (strcmp(name, "empty") == 0)) {
            this.argumentCount(expr, 1, 1);
            local probe: Value = this.evaluateMode(expr.args.get(0), true);
            if (strcmp(name, "isset") == 0) {
                return boolValue(probe.kind != VALUE_NULL);
            }
            return boolValue(!truthy(probe));
        }
        if (strcmp(name, "count") == 0) {
            this.argumentCount(expr, 1, 1);
            local sequence: Sequence = sequenceOf(this.evaluate(expr.args.get(0)));
            if (!sequence.valid) {
                this.fail("count() expects an array or collection");
            }
            return intValue(cast<long>(sequence.count));
        }
        if (strcmp(name, "hasSection") == 0) {
            this.argumentCount(expr, 1, 1);
            local section: Value = this.evaluate(expr.args.get(0));
            if (section.kind != VALUE_STRING) {
                this.fail("hasSection() expects a section name");
            }
            local index: int = this.sectionIndex(section.text);
            return boolValue((index >= 0) && (this.sections.getRef(index).content.length > 0));
        }
        if (strcmp(name, "old") == 0) {
            this.argumentCount(expr, 1, 2);
            local field: Value = this.evaluate(expr.args.get(0));
            if (field.kind != VALUE_STRING) {
                this.fail("old() expects a field name");
            }
            local previous: Option<String> = oldInput(this.requireRequest(), field.text);
            if (previous.isSome()) {
                return this.keep(previous.unwrap());
            }
            if (expr.args.len() == 2) {
                return this.evaluate(expr.args.get(1));
            }
            return nullValue();
        }
        if ((strcmp(name, "@auth") == 0) || (strcmp(name, "@guest") == 0)) {
            local guard: string = nullptr;
            if (expr.args.len() == 1) {
                guard = this.stringArgument(expr.args.get(0), "Blade @auth expects a guard name");
            }
            local signedIn: bool = false;
            try {
                signedIn = this.views.authenticated(this.requireRequest(), guard);
            } catch (message: string) {
                this.fail(message);
            }
            if (strcmp(name, "@auth") == 0) {
                return boolValue(signedIn);
            }
            return boolValue(!signedIn);
        }
        if ((strcmp(name, "@can") == 0) || (strcmp(name, "@canany") == 0)) {
            local resource: Value = nullValue();
            local hasResource: bool = expr.args.len() == 2;
            if (hasResource) {
                resource = this.evaluate(expr.args.get(1));
            }
            local abilities: *Expr = expr.args.get(0);
            if (strcmp(name, "@can") == 0) {
                local ability: string = this.stringArgument(abilities, "Blade @can expects an ability name");
                return boolValue(this.views.allows(this.requireRequest(), ability, resource, hasResource));
            }
            if (abilities.kind != EXPR_ARRAY) {
                this.fail("Blade @canany expects an array of abilities");
            }
            loop (local i: int = 0; i < abilities.args.len(); i = i + 1) {
                local each: string = this.stringArgument(abilities.args.get(i), "Blade @canany expects an array of abilities");
                if (this.views.allows(this.requireRequest(), each, resource, hasResource)) {
                    return boolValue(true);
                }
            }
            return boolValue(false);
        }
        if ((strcmp(name, "__") == 0) || (strcmp(name, "trans") == 0) || (strcmp(name, "trans_choice") == 0)) {
            return this.translate(expr, strcmp(name, "trans_choice") == 0);
        }
        if (strcmp(name, "csrf_token") == 0) {
            this.argumentCount(expr, 0, 0);
            return this.keep(csrfToken(this.requireRequest()));
        }
        if (strcmp(name, "route") == 0) {
            this.argumentCount(expr, 1, 2);
            local route: Value = this.evaluate(expr.args.get(0));
            if (route.kind != VALUE_STRING) {
                this.fail("route() expects a route name");
            }
            local parameter: Value = nullValue();
            if (expr.args.len() == 2) {
                parameter = this.stringify(this.evaluate(expr.args.get(1)));
            }
            return this.keep(this.views.routeUrl(route.text, expr.args.len() == 2, parameter.text));
        }
        local helper: Value = this.stringHelper(expr);
        if (helper.kind != VALUE_LOOP) {
            return helper;
        }
        this.fail("Unknown view helper");
        return nullValue();
    }

    # The text of a helper argument.
    frame textArgument(this: *RenderContext, expr: *Expr, index: int) ret string {
        local value: Value = this.stringify(this.evaluate(expr.args.get(index)));
        if (value.text == nullptr) {
            return "";
        }
        return value.text;
    }

    # config(), date(), the string helpers views call, and the Markdown
    # converters. A VALUE_LOOP kind means the name is not one of them.
    frame stringHelper(this: *RenderContext, expr: *Expr) ret Value {
        local name: string = expr.name.data;
        if (strcmp(name, "config") == 0) {
            this.argumentCount(expr, 1, 2);
            local found: *JsonValue = configLookup(this.textArgument(expr, 0));
            if (found == nullptr) {
                if (expr.args.len() > 1) {
                    return this.evaluate(expr.args.get(1));
                }
                return nullValue();
            }
            if (found.kind == JsonKind.String) {
                return this.keep(String.new(found.text));
            }
            if (found.kind == JsonKind.Bool) {
                return boolValue(found.boolean);
            }
            if (found.kind == JsonKind.Number) {
                if (found.exact) {
                    return intValue(found.integer);
                }
                return floatValue(found.number);
            }
            if (found.kind == JsonKind.Null) {
                return nullValue();
            }
            this.fail("config() in a view returns only scalar values");
        }
        if (strcmp(name, "date") == 0) {
            this.argumentCount(expr, 1, 2);
            local clock: Func<long>() = this.views.clock;
            local timestamp: long = clock();
            if (expr.args.len() > 1) {
                local given: Value = this.evaluate(expr.args.get(1));
                if (given.kind != VALUE_INT) {
                    this.fail("date() expects an integer timestamp");
                }
                timestamp = given.number;
            }
            local formatted: StringBuilder = StringBuilder.new(32);
            viewPhpDate(&formatted, this.textArgument(expr, 0), timestamp);
            local result: Value = this.keep(String.new(formatted.toString()));
            formatted.destroy();
            return result;
        }
        if ((strcmp(name, "trim") == 0) || (strcmp(name, "rtrim") == 0) || (strcmp(name, "ltrim") == 0)) {
            this.argumentCount(expr, 1, 1);
            local text: string = this.textArgument(expr, 0);
            local first: int = 0;
            local last: int = cast<int>(strlen(text));
            if (name[0] != 'r') {
                loop ((first < last) && viewIsTrimmed(text[first])) {
                    first = first + 1;
                }
            }
            if (name[0] != 'l') {
                loop ((last > first) && viewIsTrimmed(text[last - 1])) {
                    last = last - 1;
                }
            }
            return this.keep(copyRange(text, first, last));
        }
        if (strcmp(name, "strip_tags") == 0) {
            this.argumentCount(expr, 1, 1);
            local stripped: StringBuilder = StringBuilder.new(64);
            local strippedOwner: *StringBuilder = &stripped;
            defer strippedOwner.destroy();
            viewStripTags(&stripped, this.textArgument(expr, 0));
            return this.keep(String.new(stripped.toString()));
        }
        if (strcmp(name, "str_replace") == 0) {
            this.argumentCount(expr, 3, 3);
            local search: string = this.textArgument(expr, 0);
            local replace: string = this.textArgument(expr, 1);
            local subject: string = this.textArgument(expr, 2);
            local replaced: StringBuilder = StringBuilder.new(64);
            local replacedOwner: *StringBuilder = &replaced;
            defer replacedOwner.destroy();
            local width: int = cast<int>(strlen(search));
            local i: int = 0;
            loop (subject[i] != 0) {
                if ((width > 0) && (strncmp(&subject[i], search, cast<long>(width)) == 0)) {
                    replaced.append(replace);
                    i = i + width;
                } else {
                    replaced.appendChar(subject[i]);
                    i = i + 1;
                }
            }
            return this.keep(String.new(replaced.toString()));
        }
        if ((strcmp(name, "strtolower") == 0) || (strcmp(name, "strtoupper") == 0) || (strcmp(name, "ucfirst") == 0)) {
            this.argumentCount(expr, 1, 1);
            local changed: String = String.new(this.textArgument(expr, 0));
            loop (local i: int = 0; changed.data[i] != 0; i = i + 1) {
                local ch: char = changed.data[i];
                if ((name[5] == 'l') && (ch >= 'A') && (ch <= 'Z')) {
                    changed.data[i] = cast<char>(ch + 32);
                } else if ((name[5] != 'l') && (ch >= 'a') && (ch <= 'z')) {
                    changed.data[i] = cast<char>(ch - 32);
                }
                if (name[0] == 'u') {
                    break;
                }
            }
            return this.keep(changed);
        }
        if (strcmp(name, "nl2br") == 0) {
            this.argumentCount(expr, 1, 1);
            local text: string = this.textArgument(expr, 0);
            local broken: StringBuilder = StringBuilder.new(64);
            local brokenOwner: *StringBuilder = &broken;
            defer brokenOwner.destroy();
            loop (local i: int = 0; text[i] != 0; i = i + 1) {
                if ((text[i] == '\r') || (text[i] == '\n')) {
                    broken.append("<br />");
                    broken.appendChar(text[i]);
                    if ((text[i] == '\r') && (text[i + 1] == '\n')) {
                        i = i + 1;
                        broken.appendChar('\n');
                    }
                } else {
                    broken.appendChar(text[i]);
                }
            }
            return this.keep(String.new(broken.toString()));
        }
        # Illuminate\Mail\Markdown::parse: league/commonmark's core set and
        # tables with raw HTML allowed. Str::markdown adds GFM's
        # strikethrough.
        local mail: bool = (strcmp(name, "Illuminate\\Mail\\Markdown::parse") == 0) || (strcmp(name, "Markdown::parse") == 0);
        local str: bool = (strcmp(name, "Illuminate\\Support\\Str::markdown") == 0) || (strcmp(name, "Str::markdown") == 0);
        if (mail || str) {
            this.argumentCount(expr, 1, 1);
            local options: MarkdownOptions = MarkdownOptions.defaults();
            options.allow_html = true;
            options.strikethrough = str;
            local rendered: String = Markdown.render(this.textArgument(expr, 0), &options);
            this.temps.push(rendered);
            return htmlValue(this.temps.getRef(this.temps.len() - 1).data);
        }
        local unknown: Value = nullValue();
        unknown.kind = VALUE_LOOP;
        return unknown;
    }

    # __('key', ['name' => $value]) and trans_choice('key', $count, [...]).
    frame translate(this: *RenderContext, expr: *Expr, choice: bool) ret Value {
        local first: int = 1;
        if (choice) {
            first = 2;
        }
        this.argumentCount(expr, first, first + 1);
        if ((this.views.translator == nullptr) && choice) {
            this.fail("Translation helpers require Views.useTranslator()");
        }
        local key: Value = this.stringify(this.evaluate(expr.args.get(0)));
        local count: long = 0;
        if (choice) {
            local number: Value = this.evaluate(expr.args.get(1));
            if (number.kind == VALUE_INT) {
                count = number.number;
            } else if (number.kind == VALUE_FLOAT) {
                count = cast<long>(number.real);
            } else {
                local sequence: Sequence = sequenceOf(number);
                if (!sequence.valid) {
                    this.fail("trans_choice() expects a number or a countable value");
                }
                count = cast<long>(sequence.count);
            }
        }
        local replace: Replacements = Replacements.new();
        local replaceOwner: *Replacements = &replace;
        defer replaceOwner.destroy();
        if (expr.args.len() > first) {
            local array: *Expr = expr.args.get(first);
            if (array.kind != EXPR_ARRAY) {
                this.fail("Translation replacements must be an array literal");
            }
            loop (local i: int = 0; i < array.args.len(); i = i + 1) {
                if (array.keys.get(i) == nullptr) {
                    this.fail("Translation replacements need string keys");
                }
                local name: Value = this.stringify(this.evaluate(array.keys.get(i)));
                local value: Value = this.stringify(this.evaluate(array.args.get(i)));
                if ((name.text == nullptr) || (name.text[0] == 0)) {
                    this.fail("Translation replacements need string keys");
                }
                local text: string = value.text;
                if (text == nullptr) {
                    text = "";
                }
                replace.set(name.text, text);
            }
        }
        if (this.views.translator == nullptr) {
            # Without language files, __('key') is the key with its
            # replacements, as Laravel's translator returns it.
            local keyText: string = key.text;
            if (keyText == nullptr) {
                keyText = "";
            }
            return this.keep(makeReplacements(keyText, &replace, nullptr));
        }
        try {
            if (choice) {
                return this.keep(this.views.translator.choice(key.text, count, &replace));
            }
            return this.keep(this.views.translator.get(key.text, &replace));
        } catch (message: string) {
            this.fail(message);
        }
        return nullValue();
    }

    frame sectionIndex(this: *RenderContext, name: string) ret int {
        loop (local i: int = 0; i < this.sections.len(); i = i + 1) {
            if (strcmp(this.sections.getRef(i).name, name) == 0) {
                return i;
            }
        }
        return -1;
    }

    frame escaped(this: *RenderContext, text: string, out: *StringBuilder) {
        local i: int = 0;
        loop (text[i] != 0) {
            local ch: char = text[i];
            if (ch == '&') {
                out.append("&amp;");
            } else if (ch == '<') {
                out.append("&lt;");
            } else if (ch == '>') {
                out.append("&gt;");
            } else if (ch == '"') {
                out.append("&quot;");
            } else if (ch == '\'') {
                out.append("&#039;");
            } else {
                out.appendChar(ch);
            }
            i = i + 1;
        }
    }

    frame echo(this: *RenderContext, value: Value, out: *StringBuilder, escape: bool) {
        if (!escape || (value.kind == VALUE_HTML) || (value.kind == VALUE_BAG)) {
            this.display(value, out);
            return;
        }
        local text: Value = this.stringify(value);
        if (text.kind == VALUE_STRING) {
            this.escaped(text.text, out);
        }
    }

    frame encodeJson(this: *RenderContext, input: Value, out: *StringBuilder, depth: int) {
        local value: Value = input;
        if (value.kind == VALUE_HTML) {
            value.kind = VALUE_STRING;
        }
        if (depth > 32) {
            this.fail("View data is nested too deeply for @json");
        }
        if (value.kind == VALUE_NULL) {
            out.append("null");
        } else if (value.kind == VALUE_BOOL) {
            if (value.number != 0) {
                out.append("true");
            } else {
                out.append("false");
            }
        } else if ((value.kind == VALUE_INT) || (value.kind == VALUE_FLOAT)) {
            this.display(value, out);
        } else if (value.kind == VALUE_STRING) {
            # Escape markup characters so the JSON is safe inside <script>.
            out.appendChar('"');
            local i: int = 0;
            loop (value.text[i] != 0) {
                local ch: char = value.text[i];
                if ((ch == '"') || (ch == '\\')) {
                    out.appendChar('\\');
                    out.appendChar(ch);
                } else if (ch == '\n') {
                    out.append("\\n");
                } else if (ch == '<') {
                    out.append("\\u003C");
                } else if (ch == '>') {
                    out.append("\\u003E");
                } else if (ch == '&') {
                    out.append("\\u0026");
                } else if (ch == '\'') {
                    out.append("\\u0027");
                } else if (cast<u8>(ch) < cast<u8>(32)) {
                    local hex: string = "0123456789abcdef";
                    out.append("\\u00");
                    out.appendChar(hex[cast<int>(cast<u8>(ch)) >> 4]);
                    out.appendChar(hex[cast<int>(cast<u8>(ch)) & 15]);
                } else {
                    out.appendChar(ch);
                }
                i = i + 1;
            }
            out.appendChar('"');
        } else if (value.kind == VALUE_REF) {
            local sequence: Sequence = sequenceOf(value);
            if (sequence.valid) {
                out.appendChar('[');
                loop (local j: int = 0; j < sequence.count; j = j + 1) {
                    if (j > 0) {
                        out.appendChar(',');
                    }
                    this.encodeJson(elementAt(sequence, j), out, depth + 1);
                }
                out.appendChar(']');
                return;
            }
            out.appendChar('{');
            loop (local k: int = 0; k < value.info.num_fields; k = k + 1) {
                local field: FieldInfo = value.info.fields[k];
                if (k > 0) {
                    out.appendChar(',');
                }
                this.encodeJson(stringValue(field.name), out, depth + 1);
                out.appendChar(':');
                this.encodeJson(loadValue(value.address + field.offset, field.type_info), out, depth + 1);
            }
            out.appendChar('}');
        } else {
            this.fail("Cannot encode this view value as JSON");
        }
    }

    frame renderNodes(this: *RenderContext, nodes: *Array<*Node>, out: *StringBuilder) {
        loop (local i: int = 0; i < nodes.len(); i = i + 1) {
            this.renderNode(nodes.get(i), out);
            if (this.jump != 0) {
                return;
            }
        }
    }

    # An <x-slot>: its rendered content binds to the enclosing component.
    frame renderSlot(this: *RenderContext, node: *Node) {
        local target: *Array<Binding> = this.slotTarget;
        if (target == nullptr) {
            this.fail("<x-slot> must be inside a component");
        }
        local slot: StringBuilder = StringBuilder.new(64);
        local slotOwner: *StringBuilder = &slot;
        defer slotOwner.destroy();
        this.renderNodes(&node.children, &slot);
        this.slotTarget = target;
        local value: Value = this.html(slot.toString());
        local slotName: string = this.keepName(node.text.data);
        if (slotName == nullptr) {
            this.fail("Invalid Blade slot name");
        }
        target.push(Binding { name: slotName, value: value });
    }

    frame renderNode(this: *RenderContext, node: *Node, out: *StringBuilder) {
        this.line = node.line;
        local kind: int = node.kind;
        if (kind == NODE_SLOT) {
            this.renderSlot(node);
            return;
        }
        if (kind == NODE_TEXT) {
            out.append(node.text.data);
        } else if (kind == NODE_ECHO) {
            this.echo(this.evaluate(node.expr), out, true);
        } else if (kind == NODE_RAW) {
            this.echo(this.evaluate(node.expr), out, false);
        } else if (kind == NODE_IF) {
            if (truthy(this.evaluate(node.expr))) {
                this.renderNodes(&node.children, out);
            } else {
                this.renderNodes(&node.alternate, out);
            }
        } else if (kind == NODE_FOREACH) {
            this.renderLoop(node, out);
        } else if (kind == NODE_SECTION) {
            this.renderSection(node, out);
        } else if (kind == NODE_YIELD) {
            local index: int = this.sectionIndex(node.text.data);
            if (index >= 0) {
                out.append(this.sections.getRef(index).content.data);
            } else if (node.expr != nullptr) {
                this.echo(this.evaluate(node.expr), out, true);
            }
        } else if (kind == NODE_INCLUDE) {
            this.renderInclude(node, out);
        } else if (kind == NODE_COMPONENT) {
            this.renderComponent(node, out);
        } else if (kind == NODE_PUSH) {
            this.renderPush(node);
        } else if (kind == NODE_STACK) {
            this.renderStack(node.text.data, out);
        } else if (kind == NODE_ONCE) {
            if (this.once(node)) {
                this.renderNodes(&node.children, out);
            }
        } else if (kind == NODE_SWITCH) {
            this.renderSwitch(node, out);
        } else if (kind == NODE_FOR) {
            this.renderFor(node, out);
        } else if (kind == NODE_CLASS) {
            this.renderClass(node, out);
        } else if (kind == NODE_AWARE) {
            this.applyAware(node);
        } else if (kind == NODE_ASSIGN) {
            this.assign(node);
        } else if (kind == NODE_FLAG) {
            if (truthy(this.evaluate(node.expr))) {
                out.append(node.text.data);
            }
        } else if (kind == NODE_CSRF) {
            local token: Value = this.keep(csrfToken(this.requireRequest()));
            out.append("<input type=\"hidden\" name=\"_token\" value=\"");
            this.escaped(token.text, out);
            out.append("\" autocomplete=\"off\">");
        } else if (kind == NODE_METHOD) {
            out.append("<input type=\"hidden\" name=\"_method\" value=\"");
            this.escaped(node.text.data, out);
            out.append("\">");
        } else if (kind == NODE_JSON) {
            this.encodeJson(this.evaluate(node.expr), out, 0);
        } else if (kind == NODE_ERROR) {
            this.renderError(node, out);
        } else if ((kind == NODE_BREAK) || (kind == NODE_CONTINUE)) {
            if ((this.loops.len() == this.loopBase) && (this.repeats == 0) && ((kind == NODE_CONTINUE) || (this.switches == 0))) {
                this.fail("@break and @continue must be inside a loop");
            }
            if ((node.expr == nullptr) || truthy(this.evaluate(node.expr))) {
                if (kind == NODE_BREAK) {
                    this.jump = 1;
                } else {
                    this.jump = 2;
                }
            }
        }
    }

    frame renderInclude(this: *RenderContext, node: *Node, out: *StringBuilder) {
        local included: *Template = nullptr;
        if (node.special) {
            included = this.views.find(node.text.data);
            if (included == nullptr) {
                return;
            }
        } else {
            included = this.views.load(node.text.data);
        }
        if (included.parent.data != nullptr) {
            this.fail("An included view cannot use @extends");
        }
        # Included views share the caller's variables, plus the given data.
        local bindings: int = this.scope.len();
        if (node.expr != nullptr) {
            local values: Array<Value> = Array<Value>.new(4);
            local valuesOwner: *Array<Value> = &values;
            defer valuesOwner.destroy();
            loop (local i: int = 0; i < node.expr.args.len(); i = i + 1) {
                values.push(this.evaluate(node.expr.args.get(i)));
            }
            loop (local j: int = 0; j < values.len(); j = j + 1) {
                this.scope.push(Binding { name: node.expr.keys.get(j).literal.text, value: values.get(j) });
            }
        }
        this.enterTemplate();
        local previous: *Template = this.template;
        this.template = included;
        this.renderNodes(&included.nodes, out);
        this.template = previous;
        this.depth = this.depth - 1;
        loop (this.scope.len() > bindings) {
            this.scope.pop();
        }
    }

    frame newBag(this: *RenderContext) ret int {
        this.bags.push(AttributeBag { names: Array<string>.new(4), raw: Array<Value>.new(4), safe: Array<Value>.new(4) });
        return this.bags.len() - 1;
    }

    frame bagAdd(this: *RenderContext, index: int, name: string, raw: Value, safe: Value) {
        local bag: *AttributeBag = this.bags.getRef(index);
        bag.names.push(name);
        bag.raw.push(raw);
        bag.safe.push(safe);
    }

    frame bagSize(this: *RenderContext, index: int) ret int {
        return this.bags.getRef(index).names.len();
    }

    frame bagName(this: *RenderContext, index: int, entry: int) ret string {
        return this.bags.getRef(index).names.get(entry);
    }

    # Finds an attribute by name, or by its camelCase form for props.
    frame bagFind(this: *RenderContext, index: int, name: string, camel: bool) ret int {
        loop (local i: int = 0; i < this.bagSize(index); i = i + 1) {
            local candidate: string = this.bagName(index, i);
            if (strcmp(candidate, name) == 0) {
                return i;
            }
            if (camel) {
                local converted: String = camelName(candidate);
                local matches: bool = (converted.data != nullptr) && (strcmp(converted.data, name) == 0);
                converted.destroy();
                if (matches) {
                    return i;
                }
            }
        }
        return -1;
    }

    # Bound attribute values are escaped for the attribute bag, as Laravel
    # sanitizes component attributes.
    frame safeAttribute(this: *RenderContext, raw: Value) ret Value {
        if ((raw.kind == VALUE_NULL) || (raw.kind == VALUE_BOOL) || (raw.kind == VALUE_REF) || (raw.kind == VALUE_HTML) || (raw.kind == VALUE_BAG)) {
            return raw;
        }
        local out: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        this.echo(raw, &out, true);
        return this.keep(String.new(out.toString()));
    }

    # Renders key="value" pairs. false and null are omitted and true renders
    # as the attribute name.
    frame renderBag(this: *RenderContext, index: int, out: *StringBuilder) {
        local first: bool = true;
        loop (local i: int = 0; i < this.bagSize(index); i = i + 1) {
            local name: string = this.bagName(index, i);
            local value: Value = this.bags.getRef(index).safe.get(i);
            if ((value.kind == VALUE_NULL) || ((value.kind == VALUE_BOOL) && (value.number == 0))) {
                continue;
            }
            if (!first) {
                out.appendChar(' ');
            }
            first = false;
            out.append(name);
            out.append("=\"");
            if (value.kind == VALUE_BOOL) {
                if ((strcmp(name, "x-data") != 0) && (strncmp(name, "wire:", 5) != 0)) {
                    out.append(name);
                }
            } else {
                local text: Value = this.stringify(value);
                local trimmed: String = trimmedCopy(text.text);
                local k: int = 0;
                loop (trimmed.data[k] != 0) {
                    if (trimmed.data[k] == '"') {
                        out.appendChar('\\');
                    }
                    out.appendChar(trimmed.data[k]);
                    k = k + 1;
                }
                trimmed.destroy();
            }
            out.appendChar('"');
        }
    }

    frame componentTemplate(this: *RenderContext, node: *Node) ret *Template {
        if (node.keyName.data != nullptr) {
            return this.views.load(node.keyName.data);
        }
        # <x-mail::button> is the view mail::button (resolved through the
        # namespace on every render, so replaceNamespace switches it);
        # other namespaces use ns::components.name.
        local separator: int = findToken(node.text.data, 0, "::");
        if (separator > 0) {
            local direct: *Template = nullptr;
            if (startsAt(node.text.data, 0, "mail::")) {
                direct = this.views.find(node.text.data);
                if (direct != nullptr) {
                    node.keyName = String.new(node.text.data);
                    return direct;
                }
            }
            local guessed: StringBuilder = StringBuilder.new(48);
            local guessedOwner: *StringBuilder = &guessed;
            defer guessedOwner.destroy();
            loop (local k: int = 0; k < separator; k = k + 1) {
                guessed.appendChar(node.text.data[k]);
            }
            guessed.append("::components.");
            guessed.append(&node.text.data[separator + 2]);
            direct = this.views.find(guessed.toString());
            if (direct == nullptr) {
                this.fail("Unknown Blade component");
            }
            node.keyName = String.new(guessed.toString());
            return direct;
        }
        # <x-card> uses components/card, then components/card/index, then
        # components/card/card.
        local last: int = 0;
        local i: int = 0;
        loop (node.text.data[i] != 0) {
            if (node.text.data[i] == '.') {
                last = i + 1;
            }
            i = i + 1;
        }
        loop (local attempt: int = 0; attempt < 3; attempt = attempt + 1) {
            local name: StringBuilder = StringBuilder.new(48);
            local nameOwner: *StringBuilder = &name;
            defer nameOwner.destroy();
            name.append("components.");
            name.append(node.text.data);
            if (attempt == 1) {
                name.append(".index");
            } else if (attempt == 2) {
                name.appendChar('.');
                name.append(&node.text.data[last]);
            }
            local found: *Template = this.views.find(name.toString());
            if (found != nullptr) {
                node.keyName = String.new(name.toString());
                return found;
            }
        }
        this.fail("Unknown Blade component");
        return nullptr;
    }

    # Binds @props from the attributes, applying defaults, and returns the
    # bag of the remaining attributes.
    frame applyProps(this: *RenderContext, props: *Node, bag: int) ret int {
        local taken: Array<bool> = Array<bool>.new(4);
        local takenOwner: *Array<bool> = &taken;
        defer takenOwner.destroy();
        loop (local i: int = 0; i < this.bagSize(bag); i = i + 1) {
            taken.push(false);
        }
        local entries: *Expr = props.expr;
        loop (local j: int = 0; j < entries.args.len(); j = j + 1) {
            local fallback: *Expr = nullptr;
            local name: string = nullptr;
            if (entries.keys.get(j) != nullptr) {
                name = entries.keys.get(j).literal.text;
                fallback = entries.args.get(j);
            } else {
                name = entries.args.get(j).literal.text;
            }
            local found: int = this.bagFind(bag, name, true);
            if (found >= 0) {
                taken.set(found, true);
                this.scope.push(Binding { name: name, value: this.bags.getRef(bag).raw.get(found) });
            } else if (fallback != nullptr) {
                local value: Value = this.evaluate(fallback);
                this.scope.push(Binding { name: name, value: value });
            }
        }
        local rest: int = this.newBag();
        loop (local k: int = 0; k < taken.len(); k = k + 1) {
            if (!taken.get(k)) {
                local source: *AttributeBag = this.bags.getRef(bag);
                local name: string = source.names.get(k);
                local raw: Value = source.raw.get(k);
                local safe: Value = source.safe.get(k);
                this.bagAdd(rest, name, raw, safe);
            }
        }
        return rest;
    }

    # @aware: each name takes the attribute passed to this component, else
    # the one passed to the nearest enclosing component, else its default.
    # Defaults from an ancestor's @props are not passed data.
    frame applyAware(this: *RenderContext, node: *Node) {
        local entries: *Expr = node.expr;
        loop (local j: int = 0; j < entries.args.len(); j = j + 1) {
            local fallback: *Expr = nullptr;
            local name: string = nullptr;
            if (entries.keys.get(j) != nullptr) {
                name = entries.keys.get(j).literal.text;
                fallback = entries.args.get(j);
            } else {
                name = entries.args.get(j).literal.text;
            }
            local found: bool = false;
            local level: int = this.componentBags.len() - 1;
            loop ((level >= 0) && !found) {
                local bag: int = this.componentBags.get(level);
                local index: int = this.bagFind(bag, name, true);
                if (index >= 0) {
                    this.scope.push(Binding { name: name, value: this.bags.getRef(bag).raw.get(index) });
                    found = true;
                }
                level = level - 1;
            }
            if (!found) {
                if (fallback != nullptr) {
                    this.scope.push(Binding { name: name, value: this.evaluate(fallback) });
                } else {
                    this.scope.push(Binding { name: name, value: nullValue() });
                }
            }
        }
    }

    # Renders an anonymous component from resources/views/components. The
    # component sees only its attributes, props, slots and $attributes.
    # Assigns an attribute to a class component's property the way PHP
    # coerces a constructor argument: numeric strings for numbers, PHP
    # truthiness for booleans, and matching types for structs and pointers.
    frame storeField(this: *RenderContext, address: ulong, info: *TypeInfo, value: Value, name: string) {
        local kind: int = value.kind;
        if (info.kind == TYPE_KIND_PRIMITIVE) {
            if (named(info, "string")) {
                if ((kind == VALUE_REF) || (kind == VALUE_BAG) || (kind == VALUE_LOOP)) {
                    this.failProperty(name);
                }
                local text: Value = this.stringify(value);
                *cast<*string>(address) = text.text;
                return;
            }
            if (named(info, "bool")) {
                *cast<*bool>(address) = truthy(value);
                return;
            }
            if ((kind == VALUE_STRING) && phpIsNumericText(value.text)) {
                local number: double = phpNumberText(value.text);
                value = floatValue(number);
                if ((number == cast<double>(cast<long>(number))) && !named(info, "float") && !named(info, "double") && !named(info, "f64") && !named(info, "f32")) {
                    value = intValue(cast<long>(number));
                }
                kind = value.kind;
            }
            if ((kind != VALUE_INT) && (kind != VALUE_FLOAT) && (kind != VALUE_BOOL)) {
                this.failProperty(name);
            }
            local whole: long = value.number;
            local real: double = cast<double>(value.number);
            if (kind == VALUE_FLOAT) {
                whole = cast<long>(value.real);
                real = value.real;
            }
            if (named(info, "float") || named(info, "double") || named(info, "f64")) {
                *cast<*double>(address) = real;
            } else if (named(info, "f32")) {
                *cast<*f32>(address) = cast<f32>(real);
            } else if (named(info, "long") || named(info, "i64") || named(info, "ulong") || named(info, "u64")) {
                *cast<*long>(address) = whole;
            } else if (named(info, "int") || named(info, "i32") || named(info, "uint") || named(info, "u32")) {
                *cast<*int>(address) = cast<int>(whole);
            } else if (named(info, "short") || named(info, "i16") || named(info, "ushort") || named(info, "u16")) {
                *cast<*i16>(address) = cast<i16>(whole);
            } else if (named(info, "char") || named(info, "i8") || named(info, "uchar") || named(info, "u8")) {
                *cast<*i8>(address) = cast<i8>(whole);
            } else {
                this.failProperty(name);
            }
            return;
        }
        if (info.kind == TYPE_KIND_POINTER) {
            if (kind == VALUE_NULL) {
                *cast<*ulong>(address) = 0;
                return;
            }
            if ((kind == VALUE_REF) && sameType(value.info, info.element_type)) {
                *cast<*ulong>(address) = value.address;
                return;
            }
            this.failProperty(name);
        }
        if ((kind == VALUE_REF) && sameType(value.info, info)) {
            memcpy(cast<*void>(address), cast<*void>(value.address), info.size);
            return;
        }
        this.failProperty(name);
    }

    # The message outlives the render (thrown strings must), so it is kept
    # in a module buffer.
    frame failProperty(this: *RenderContext, name: string) {
        snprintf(cast<string>(&COMPONENT_PROPERTY_ERROR[0]), 192, "Cannot assign the attribute to component property %s", name);
        this.fail(cast<string>(&COMPONENT_PROPERTY_ERROR[0]));
    }

    frame renderComponent(this: *RenderContext, node: *Node, out: *StringBuilder) {
        local klass: *ComponentClass = this.views.componentClass(node.text.data);
        local template: *Template = nullptr;
        if (klass != nullptr) {
            template = this.views.load(klass.view.data);
        } else {
            template = this.componentTemplate(node);
        }
        if (template.parent.data != nullptr) {
            this.fail("A component view cannot use @extends");
        }
        local bag: int = this.newBag();
        loop (local i: int = 0; i < node.alternate.len(); i = i + 1) {
            local attribute: *Node = node.alternate.get(i);
            this.line = attribute.line;
            local raw: Value = this.evaluate(attribute.expr);
            local safe: Value = raw;
            if (attribute.special) {
                safe = this.safeAttribute(raw);
            }
            this.bagAdd(bag, attribute.text.data, raw, safe);
        }
        # The slot content renders inside this component, as Blade compiles
        # it between startComponent and endComponent.
        this.componentBags.push(bag);
        local slots: Array<Binding> = Array<Binding>.new(4);
        local slotsOwner: *Array<Binding> = &slots;
        defer slotsOwner.destroy();
        local content: StringBuilder = StringBuilder.new(128);
        local contentOwner: *StringBuilder = &content;
        defer contentOwner.destroy();
        local savedSlotTarget: *Array<Binding> = this.slotTarget;
        this.slotTarget = &slots;
        loop (local j: int = 0; j < node.children.len(); j = j + 1) {
            this.renderNode(node.children.get(j), &content);
            if (this.jump != 0) {
                this.slotTarget = savedSlotTarget;
                this.fail("@break and @continue cannot leave a component");
            }
        }
        this.slotTarget = savedSlotTarget;
        slots.push(Binding { name: "slot", value: this.html(content.toString()) });
        local savedScope: int = this.scope.len();
        local savedScopeBase: int = this.scopeBase;
        local savedLoopBase: int = this.loopBase;
        local savedSwitches: int = this.switches;
        local savedRepeats: int = this.repeats;
        local savedRoot: ulong = this.root;
        local savedRootInfo: *TypeInfo = this.rootInfo;
        local savedTemplate: *Template = this.template;
        this.scopeBase = savedScope;
        this.loopBase = this.loops.len();
        this.switches = 0;
        this.repeats = 0;
        this.root = 0;
        this.rootInfo = nullptr;
        this.template = template;
        # A class component's instance: the defaults, then the attributes
        # named like its fields; the rest stay in $attributes.
        local instance: *void = nullptr;
        local instanceOwner: **void = &instance;
        defer {
            free(instanceOwner[0]);
        }
        if (klass != nullptr) {
            instance = malloc(klass.size);
            if (instance == nullptr) {
                this.fail("Cannot allocate a view component");
            }
            memcpy(instance, klass.defaults, klass.size);
            local taken: Array<bool> = Array<bool>.new(4);
            local takenOwner: *Array<bool> = &taken;
            defer takenOwner.destroy();
            loop (local t: int = 0; t < this.bagSize(bag); t = t + 1) {
                taken.push(false);
            }
            loop (local f: int = 0; f < klass.info.num_fields; f = f + 1) {
                local field: *FieldInfo = &klass.info.fields[f];
                local found: int = this.bagFind(bag, field.name, true);
                if (found >= 0) {
                    taken.set(found, true);
                    this.storeField(cast<ulong>(instance) + field.offset, field.type_info, this.bags.getRef(bag).raw.get(found), field.name);
                }
            }
            local rest: int = this.newBag();
            loop (local r: int = 0; r < taken.len(); r = r + 1) {
                if (!taken.get(r)) {
                    local source: *AttributeBag = this.bags.getRef(bag);
                    this.bagAdd(rest, source.names.get(r), source.raw.get(r), source.safe.get(r));
                }
            }
            bag = rest;
            local mount: Lambda<void>(ulong) = klass.mount;
            mount(cast<ulong>(instance));
            local shouldRender: Lambda<bool>(ulong) = klass.shouldRender;
            if (!shouldRender(cast<ulong>(instance))) {
                this.componentBags.pop();
                this.template = savedTemplate;
                this.root = savedRoot;
                this.rootInfo = savedRootInfo;
                this.switches = savedSwitches;
                this.repeats = savedRepeats;
                this.loopBase = savedLoopBase;
                this.scopeBase = savedScopeBase;
                return;
            }
            this.root = cast<ulong>(instance);
            this.rootInfo = klass.info;
        }
        local props: *Node = nullptr;
        loop (local k: int = 0; (k < template.nodes.len()) && (props == nullptr); k = k + 1) {
            if (template.nodes.get(k).kind == NODE_PROPS) {
                props = template.nodes.get(k);
            }
        }
        if (props != nullptr) {
            this.line = props.line;
            bag = this.applyProps(props, bag);
        } else if (klass == nullptr) {
            # Without @props every attribute of an anonymous component is
            # also a variable.
            loop (local a: int = 0; a < this.bagSize(bag); a = a + 1) {
                local variable: string = this.keepName(this.bagName(bag, a));
                if (variable != nullptr) {
                    this.scope.push(Binding { name: variable, value: this.bags.getRef(bag).raw.get(a) });
                }
            }
        }
        this.scope.push(Binding { name: "attributes", value: bagValue(bag) });
        loop (local b: int = 0; b < slots.len(); b = b + 1) {
            this.scope.push(slots.get(b));
        }
        this.enterTemplate();
        this.renderNodes(&template.nodes, out);
        this.depth = this.depth - 1;
        this.componentBags.pop();
        this.template = savedTemplate;
        this.root = savedRoot;
        this.rootInfo = savedRootInfo;
        this.switches = savedSwitches;
        this.repeats = savedRepeats;
        this.loopBase = savedLoopBase;
        this.scopeBase = savedScopeBase;
        loop (this.scope.len() > savedScope) {
            this.scope.pop();
        }
    }

    frame once(this: *RenderContext, node: *Node) ret bool {
        local key: ulong = cast<ulong>(node);
        loop (local i: int = 0; i < this.onces.len(); i = i + 1) {
            if (this.onces.get(i) == key) {
                return false;
            }
        }
        this.onces.push(key);
        return true;
    }

    frame renderPush(this: *RenderContext, node: *Node) {
        if (node.chained && !this.once(node)) {
            return;
        }
        local content: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &content;
        defer owner.destroy();
        this.renderNodes(&node.children, &content);
        this.stacks.push(StackEntry { name: node.text.data, content: String.new(content.toString()), prepend: node.special });
    }

    # Prepended content comes first, latest first, then pushes in order.
    frame renderStack(this: *RenderContext, name: string, out: *StringBuilder) {
        local i: int = this.stacks.len() - 1;
        loop (i >= 0) {
            local entry: *StackEntry = this.stacks.getRef(i);
            if (entry.prepend && (strcmp(entry.name, name) == 0)) {
                out.append(entry.content.data);
            }
            i = i - 1;
        }
        loop (local j: int = 0; j < this.stacks.len(); j = j + 1) {
            local pushed: *StackEntry = this.stacks.getRef(j);
            if (!pushed.prepend && (strcmp(pushed.name, name) == 0)) {
                out.append(pushed.content.data);
            }
        }
    }

    # A @php statement. Assigned variables live until the enclosing view,
    # component or loop scope ends.
    frame assign(this: *RenderContext, node: *Node) {
        local value: Value = this.evaluate(node.expr);
        if (node.keyName.data == nullptr) {
            return;
        }
        local i: int = this.scope.len() - 1;
        loop (i >= this.scopeBase) {
            if (strcmp(this.scope.getRef(i).name, node.keyName.data) == 0) {
                this.scope.getRef(i).value = value;
                return;
            }
            i = i - 1;
        }
        this.scope.push(Binding { name: node.keyName.data, value: value });
    }

    frame renderFor(this: *RenderContext, node: *Node, out: *StringBuilder) {
        local binding: int = this.scope.len();
        if (node.keyName.data != nullptr) {
            this.scope.push(Binding { name: node.keyName.data, value: this.evaluate(node.initial) });
        }
        this.repeats = this.repeats + 1;
        local iterations: int = 0;
        loop (truthy(this.evaluate(node.expr))) {
            iterations = iterations + 1;
            if (iterations > LOOP_LIMIT) {
                this.fail("A Blade loop exceeded its iteration limit");
            }
            this.renderNodes(&node.children, out);
            if (this.jump == 1) {
                this.jump = 0;
                break;
            }
            this.jump = 0;
            if (node.step != nullptr) {
                this.line = node.line;
                local next: Value = this.evaluate(node.step);
                if (node.stepOp != 0) {
                    next = this.arithmetic(node.stepOp, this.scope.get(binding).value, next);
                }
                this.scope.getRef(binding).value = next;
            }
        }
        this.repeats = this.repeats - 1;
        loop (this.scope.len() > binding) {
            this.scope.pop();
        }
    }

    # Runs from the first case equal (==) to the subject, or @default, and
    # falls through until @break.
    frame renderSwitch(this: *RenderContext, node: *Node, out: *StringBuilder) {
        local subject: Value = this.evaluate(node.expr);
        local start: int = -1;
        local fallback: int = -1;
        loop (local i: int = 0; (i < node.children.len()) && (start < 0); i = i + 1) {
            local branch: *Node = node.children.get(i);
            this.line = branch.line;
            if (branch.special) {
                if (fallback < 0) {
                    fallback = i;
                }
            } else if (this.equal(subject, this.evaluate(branch.expr), false)) {
                start = i;
            }
        }
        if (start < 0) {
            start = fallback;
        }
        if (start < 0) {
            return;
        }
        this.switches = this.switches + 1;
        loop (local j: int = start; (j < node.children.len()) && (this.jump == 0); j = j + 1) {
            this.renderNodes(&node.children.get(j).children, out);
        }
        this.switches = this.switches - 1;
        if (this.jump == 1) {
            this.jump = 0;
        }
    }

    # Arr::toCssClasses and Arr::toCssStyles: positional entries are kept and
    # keyed entries are kept when their value is truthy.
    frame cssList(this: *RenderContext, list: *Expr, style: bool, out: *StringBuilder) {
        loop (local i: int = 0; i < list.args.len(); i = i + 1) {
            local key: *Expr = list.keys.get(i);
            local item: Value = nullValue();
            if (key == nullptr) {
                item = this.stringify(this.evaluate(list.args.get(i)));
            } else if (truthy(this.evaluate(list.args.get(i)))) {
                item = this.stringify(this.evaluate(key));
            }
            if ((item.kind != VALUE_STRING) || (item.text[0] == 0)) {
                continue;
            }
            if (out.len() > 0) {
                out.appendChar(' ');
            }
            out.append(item.text);
            if (style && (item.text[strlen(item.text) - 1] != ';')) {
                out.appendChar(';');
            }
        }
    }

    frame renderClass(this: *RenderContext, node: *Node, out: *StringBuilder) {
        local list: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &list;
        defer owner.destroy();
        this.cssList(node.expr, node.special, &list);
        if (node.special) {
            out.append("style=\"");
        } else {
            out.append("class=\"");
        }
        this.escaped(list.toString(), out);
        out.appendChar('"');
    }

    frame stringArgument(this: *RenderContext, expr: *Expr, message: string) ret string {
        local value: Value = this.evaluate(expr);
        if (value.kind != VALUE_STRING) {
            this.fail(message);
        }
        return value.text;
    }

    # Joins a default class or style with the attribute's value.
    frame appendAttribute(this: *RenderContext, key: string, defaults: Value, current: Value) ret Value {
        local first: Value = this.stringify(defaults);
        local second: Value = this.stringify(current);
        local out: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        if ((first.kind == VALUE_STRING) && (first.text[0] != 0)) {
            out.append(first.text);
        }
        if ((second.kind == VALUE_STRING) && (second.text[0] != 0) && ((first.kind != VALUE_STRING) || (strcmp(first.text, second.text) != 0))) {
            if (out.len() > 0) {
                out.appendChar(' ');
            }
            out.append(second.text);
            if ((strcmp(key, "style") == 0) && (second.text[strlen(second.text) - 1] != ';')) {
                out.appendChar(';');
            }
        }
        return this.keep(String.new(out.toString()));
    }

    # $attributes->merge(): defaults first, class and style appended, other
    # attributes override their defaults.
    frame mergeBag(this: *RenderContext, bag: int, keys: *Array<string>, values: *Array<Value>) ret int {
        local result: int = this.newBag();
        loop (local i: int = 0; i < keys.len(); i = i + 1) {
            local key: string = keys.get(i);
            local value: Value = values.get(i);
            local found: int = this.bagFind(bag, key, false);
            if (found >= 0) {
                local current: Value = this.bags.getRef(bag).safe.get(found);
                if ((strcmp(key, "class") == 0) || (strcmp(key, "style") == 0)) {
                    value = this.appendAttribute(key, value, current);
                } else {
                    value = current;
                }
            }
            this.bagAdd(result, key, value, value);
        }
        loop (local k: int = 0; k < this.bagSize(bag); k = k + 1) {
            local name: string = this.bagName(bag, k);
            local listed: bool = false;
            loop (local j: int = 0; j < keys.len(); j = j + 1) {
                if (strcmp(keys.get(j), name) == 0) {
                    listed = true;
                }
            }
            if (!listed) {
                local raw: Value = this.bags.getRef(bag).raw.get(k);
                local safe: Value = this.bags.getRef(bag).safe.get(k);
                this.bagAdd(result, name, raw, safe);
            }
        }
        return result;
    }

    frame bagMethod(this: *RenderContext, bag: int, expr: *Expr) ret Value {
        local name: string = expr.name.data;
        if ((strcmp(name, "get") == 0) || (strcmp(name, "has") == 0)) {
            this.argumentCount(expr, 1, 2);
            local key: string = this.stringArgument(expr.args.get(0), "Attribute names must be strings");
            local found: int = this.bagFind(bag, key, false);
            if (strcmp(name, "has") == 0) {
                return boolValue(found >= 0);
            }
            if (found >= 0) {
                return this.bags.getRef(bag).safe.get(found);
            }
            if (expr.args.len() == 2) {
                return this.evaluate(expr.args.get(1));
            }
            return nullValue();
        }
        if ((strcmp(name, "only") == 0) || (strcmp(name, "except") == 0)) {
            this.argumentCount(expr, 1, 1);
            local names: Array<string> = Array<string>.new(4);
            local namesOwner: *Array<string> = &names;
            defer namesOwner.destroy();
            local list: *Expr = expr.args.get(0);
            if (list.kind == EXPR_ARRAY) {
                loop (local i: int = 0; i < list.args.len(); i = i + 1) {
                    names.push(this.stringArgument(list.args.get(i), "Attribute names must be strings"));
                }
            } else {
                names.push(this.stringArgument(list, "Attribute names must be strings"));
            }
            local only: bool = strcmp(name, "only") == 0;
            local result: int = this.newBag();
            loop (local k: int = 0; k < this.bagSize(bag); k = k + 1) {
                local listed: bool = false;
                loop (local j: int = 0; j < names.len(); j = j + 1) {
                    if (strcmp(names.get(j), this.bagName(bag, k)) == 0) {
                        listed = true;
                    }
                }
                if (listed == only) {
                    local entryName: string = this.bagName(bag, k);
                    local raw: Value = this.bags.getRef(bag).raw.get(k);
                    local safe: Value = this.bags.getRef(bag).safe.get(k);
                    this.bagAdd(result, entryName, raw, safe);
                }
            }
            return bagValue(result);
        }
        if ((strcmp(name, "merge") == 0) || (strcmp(name, "class") == 0)) {
            this.argumentCount(expr, 1, 1);
            local defaults: *Expr = expr.args.get(0);
            if (defaults.kind != EXPR_ARRAY) {
                this.fail("Attribute merge() and class() expect an array");
            }
            local keys: Array<string> = Array<string>.new(4);
            local keysOwner: *Array<string> = &keys;
            defer keysOwner.destroy();
            local values: Array<Value> = Array<Value>.new(4);
            local valuesOwner: *Array<Value> = &values;
            defer valuesOwner.destroy();
            if (strcmp(name, "class") == 0) {
                local classes: StringBuilder = StringBuilder.new(32);
                local classesOwner: *StringBuilder = &classes;
                defer classesOwner.destroy();
                this.cssList(defaults, false, &classes);
                keys.push("class");
                values.push(this.safeAttribute(this.keep(String.new(classes.toString()))));
            } else {
                loop (local i: int = 0; i < defaults.args.len(); i = i + 1) {
                    if (defaults.keys.get(i) == nullptr) {
                        this.fail("Attribute merge() expects name => value pairs");
                    }
                    keys.push(this.stringArgument(defaults.keys.get(i), "Attribute names must be strings"));
                    values.push(this.safeAttribute(this.evaluate(defaults.args.get(i))));
                }
            }
            return bagValue(this.mergeBag(bag, &keys, &values));
        }
        this.fail("Unknown attribute bag method");
        return nullValue();
    }

    frame method(this: *RenderContext, expr: *Expr) ret Value {
        local name: string = expr.name.data;
        # app()->getLocale(), app()->currentLocale() and
        # app()->environment().
        if ((expr.left.kind == EXPR_CALL) && (strcmp(expr.left.name.data, "app") == 0) && (expr.left.args.len() == 0)) {
            this.argumentCount(expr, 0, 0);
            if ((strcmp(name, "getLocale") == 0) || (strcmp(name, "currentLocale") == 0)) {
                if (this.views.translator != nullptr) {
                    return stringValue(this.views.translator.getLocale());
                }
                local configured: *JsonValue = configLookup("app.locale");
                if ((configured != nullptr) && (configured.kind == JsonKind.String)) {
                    return this.keep(String.new(configured.text));
                }
                return stringValue("en");
            }
            if (strcmp(name, "environment") == 0) {
                local environment: *JsonValue = configLookup("app.env");
                if ((environment != nullptr) && (environment.kind == JsonKind.String)) {
                    return this.keep(String.new(environment.text));
                }
                return stringValue("production");
            }
            this.fail("Unknown app() method in a view");
        }
        local target: Value = this.evaluate(expr.left);
        if (target.kind == VALUE_NULL) {
            return nullValue();
        }
        if (target.kind == VALUE_BAG) {
            return this.bagMethod(cast<int>(target.number), expr);
        }
        if (target.kind == VALUE_HTML) {
            this.argumentCount(expr, 0, 0);
            if ((strcmp(name, "isEmpty") == 0) || (strcmp(name, "isNotEmpty") == 0) || (strcmp(name, "hasActualContent") == 0)) {
                local empty: bool = target.text[0] == 0;
                if (strcmp(name, "isEmpty") == 0) {
                    return boolValue(empty);
                }
                return boolValue(!empty);
            }
            if (strcmp(name, "toHtml") == 0) {
                return target;
            }
        }
        this.fail("Unknown view method");
        return nullValue();
    }

    frame renderLoop(this: *RenderContext, node: *Node, out: *StringBuilder) {
        local items: Value = this.evaluate(node.expr);
        local sequence: Sequence = Sequence { data: 0, count: 0, element: nullptr, valid: true };
        if (items.kind != VALUE_NULL) {
            sequence = sequenceOf(items);
        }
        if (!sequence.valid) {
            this.fail("@foreach expects an array or collection");
        }
        if (sequence.count == 0) {
            this.renderNodes(&node.alternate, out);
            return;
        }
        this.loops.push(LoopState { index: 0, count: sequence.count });
        local bindings: int = this.scope.len();
        if (node.keyName.data != nullptr) {
            this.scope.push(Binding { name: node.keyName.data, value: nullValue() });
        }
        this.scope.push(Binding { name: node.itemName.data, value: nullValue() });
        loop (local i: int = 0; i < sequence.count; i = i + 1) {
            this.loops.getRef(this.loops.len() - 1).index = i;
            if (node.keyName.data != nullptr) {
                this.scope.getRef(bindings).value = intValue(cast<long>(i));
            }
            this.scope.getRef(this.scope.len() - 1).value = elementAt(sequence, i);
            this.renderNodes(&node.children, out);
            if (this.jump == 1) {
                this.jump = 0;
                break;
            }
            this.jump = 0;
        }
        loop (this.scope.len() > bindings) {
            this.scope.pop();
        }
        this.loops.pop();
    }

    frame renderSection(this: *RenderContext, node: *Node, out: *StringBuilder) {
        local index: int = this.sectionIndex(node.text.data);
        if (node.special) {
            # @show: a layout's default section content, replaced by a child.
            if (index >= 0) {
                out.append(this.sections.getRef(index).content.data);
            } else {
                this.renderNodes(&node.children, out);
            }
            return;
        }
        if (index >= 0) {
            # The child view rendered first, so its section takes precedence.
            return;
        }
        local content: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &content;
        defer owner.destroy();
        this.renderNodes(&node.children, &content);
        this.sections.push(SectionContent { name: node.text.data, content: String.new(content.toString()) });
    }

    frame renderError(this: *RenderContext, node: *Node, out: *StringBuilder) {
        local errors: Option<String> = session(this.requireRequest()).get("errors");
        if (!errors.isSome()) {
            return;
        }
        local json: Value = this.keep(errors.unwrap());
        local message: Option<String> = fieldError(json.text, node.text.data);
        if (!message.isSome()) {
            return;
        }
        local text: Value = this.keep(message.unwrap());
        this.scope.push(Binding { name: "message", value: text });
        this.renderNodes(&node.children, out);
        this.scope.pop();
    }

    frame enterTemplate(this: *RenderContext) {
        this.depth = this.depth + 1;
        if (this.depth > 32) {
            this.fail("Views are nested too deeply");
        }
    }

    # Renders a view and the layouts it extends. A child's output outside its
    # sections is discarded, as in Blade.
    frame renderTemplate(this: *RenderContext, template: *Template, out: *StringBuilder) {
        local current: *Template = template;
        loop {
            this.enterTemplate();
            this.template = current;
            if (current.parent.data == nullptr) {
                this.renderNodes(&current.nodes, out);
                return;
            }
            local discarded: StringBuilder = StringBuilder.new(64);
            local owner: *StringBuilder = &discarded;
            defer owner.destroy();
            this.renderNodes(&current.nodes, &discarded);
            current = this.views.load(current.parent.data);
        }
    }
}

# Reads `field` from Laravel's flashed `{"errors":{field:message}}` JSON.
frame fieldError(json: string, field: string) ret Option<String> {
    local start: int = findToken(json, 0, "{\"errors\":{");
    if (start != 0) {
        return Option<String>.None;
    }
    local i: int = 11;
    loop (json[i] == '"') {
        local key: StringBuilder = StringBuilder.new(16);
        local value: StringBuilder = StringBuilder.new(32);
        i = decodeJsonString(json, i, &key);
        if ((i < 0) || (json[i] != ':')) {
            key.destroy();
            value.destroy();
            return Option<String>.None;
        }
        i = decodeJsonString(json, i + 1, &value);
        local matched: bool = (i >= 0) && (strcmp(key.toString(), field) == 0);
        if (matched) {
            local result: String = String.new(value.toString());
            key.destroy();
            value.destroy();
            return Option<String>.Some(result);
        }
        key.destroy();
        value.destroy();
        if ((i < 0) || (json[i] != ',')) {
            return Option<String>.None;
        }
        i = i + 1;
    }
    return Option<String>.None;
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

# Decodes a JSON string starting at the opening quote. Returns the index
# after the closing quote, or -1 when malformed.
frame decodeJsonString(json: string, start: int, out: *StringBuilder) ret int {
    if (json[start] != '"') {
        return -1;
    }
    local i: int = start + 1;
    loop (json[i] != '"') {
        local ch: char = json[i];
        if (ch == 0) {
            return -1;
        }
        if (ch != '\\') {
            out.appendChar(ch);
            i = i + 1;
            continue;
        }
        local escape: char = json[i + 1];
        i = i + 2;
        if (escape == 'n') {
            out.appendChar('\n');
        } else if (escape == 't') {
            out.appendChar('\t');
        } else if (escape == 'r') {
            out.appendChar('\r');
        } else if (escape == 'b') {
            out.appendChar(cast<char>(8));
        } else if (escape == 'f') {
            out.appendChar(cast<char>(12));
        } else if (escape == 'u') {
            local code: int = 0;
            loop (local k: int = 0; k < 4; k = k + 1) {
                local digit: int = hexDigit(json[i + k]);
                if (digit < 0) {
                    return -1;
                }
                code = (code * 16) + digit;
            }
            i = i + 4;
            if (code < 128) {
                out.appendChar(cast<char>(code));
            } else if (code < 2048) {
                out.appendChar(cast<char>(192 | (code >> 6)));
                out.appendChar(cast<char>(128 | (code & 63)));
            } else {
                out.appendChar(cast<char>(224 | (code >> 12)));
                out.appendChar(cast<char>(128 | ((code >> 6) & 63)));
                out.appendChar(cast<char>(128 | (code & 63)));
            }
        } else if ((escape == '"') || (escape == '\\') || (escape == '/')) {
            out.appendChar(escape);
        } else {
            return -1;
        }
    }
    return i + 1;
}

# ---------------------------------------------------------------------------
# View factory
# ---------------------------------------------------------------------------

struct ViewGuard {
    name: string,
    check: Lambda<bool>(*Request),
}

struct ViewAbility {
    name: string,
    info: *TypeInfo,
    simple: Option<Lambda<bool>(*Request)>,
    typed: Option<Lambda<bool>(*Request, ulong)>,
    release: Option<Lambda<void>()>,
}

# Adapts a typed ability check to the reflected resource address.
struct AbilityAdapter<T> {
    check: Lambda<bool>(*Request, *T),

    frame call(this: *AbilityAdapter<T>, req: *Request, address: ulong) ret bool {
        return this.check(req, cast<*T>(address));
    }

    frame release(this: *AbilityAdapter<T>) {
        free(cast<*void>(this));
    }
}

# The mount and shouldRender hooks of a class-based component, adapted to
# the reflected instance address.
struct ComponentHooks<T> {
    mountHook: Option<Lambda<void>(*T)>,
    renderHook: Option<Lambda<bool>(*T)>,

    frame mount(this: *ComponentHooks<T>, address: ulong) {
        if (this.mountHook.isSome()) {
            local hook: Lambda<void>(*T) = this.mountHook.unwrap();
            hook(cast<*T>(address));
        }
    }

    frame shouldRender(this: *ComponentHooks<T>, address: ulong) ret bool {
        if (this.renderHook.isSome()) {
            local hook: Lambda<bool>(*T) = this.renderHook.unwrap();
            return hook(cast<*T>(address));
        }
        return true;
    }

    frame release(this: *ComponentHooks<T>) {
        free(cast<*void>(this));
    }
}

# A class-based component registered with Views.component; owned by its
# Views.
struct ComponentClass {
    tag: String,
    view: String,
    info: *TypeInfo,
    size: ulong,
    defaults: *void,
    mount: Lambda<void>(ulong),
    shouldRender: Lambda<bool>(ulong),
    release: Lambda<void>(),
}

# What Views.component returns: sets the component's hooks.
struct ComponentRegistration<T> {
    hooks: *ComponentHooks<T>,

    # Runs after the attributes fill the properties, as the body of the
    # class's constructor would (derived properties, validation).
    frame mount(this: ComponentRegistration<T>, hook: Lambda<void>(*T)) ret ComponentRegistration<T> {
        this.hooks.mountHook = Option<Lambda<void>(*T)>.Some(hook);
        return this;
    }

    # Component::shouldRender(): false renders nothing.
    frame shouldRender(this: ComponentRegistration<T>, hook: Lambda<bool>(*T)) ret ComponentRegistration<T> {
        this.hooks.renderHook = Option<Lambda<bool>(*T)>.Some(hook);
        return this;
    }
}

frame sameType(left: *TypeInfo, right: *TypeInfo) ret bool {
    if ((left == nullptr) || (right == nullptr)) {
        return left == right;
    }
    return (left == right) || (strcmp(left.name, right.name) == 0);
}

# Loads Blade templates from `root` on first use and caches the parsed
# templates. A view named "notes.index" is read from
# `<root>/notes/index.blade.html`. Data is a struct whose fields become the
# template's variables; it is read through reflection and borrowed while
# rendering.
# The action of a Route::view route; owned by its Views.
struct ViewRoute {
    views: *Views,
    view: String,
    data: ulong,
    info: *TypeInfo,
    status: int,

    frame handle(this: *ViewRoute, req: *Request, res: *Response) {
        local html: String = this.views.renderWith(req, this.view.data, this.data, this.info, true);
        local owner: *String = &html;
        defer owner.destroy();
        res.status(this.status);
        res.html(html.data);
    }
}

struct ViewSource {
    name: String,
    source: String,
}

struct ViewNamespace {
    name: String,
    # Comma-separated view-name prefixes.
    prefixes: String,
}

struct Views {
    root: String,
    templates: Array<*Template>,
    routes: *Routes,
    lastError: String,
    guards: Array<ViewGuard>,
    abilities: Array<ViewAbility>,
    translator: *Translator,
    recorder: *ViewRecorder,
    viewRoutes: Array<*ViewRoute>,
    classes: Array<ComponentClass>,
    # View namespaces (View::addNamespace): "ns::name" tries each prefix
    # in order as "<prefix>.name".
    namespaces: Array<ViewNamespace>,
    # The time date() formats in views.
    clock: Func<long>(),
    # Templates registered from source (addTemplate).
    sources: Array<ViewSource>,

    frame new(root: string) ret Views {
        if ((root == nullptr) || (root[0] == 0)) {
            throw "Missing views directory";
        }
        return Views { root: String.new(root), templates: Array<*Template>.new(4), routes: nullptr, lastError: String.new(nullptr), guards: Array<ViewGuard>.new(2), abilities: Array<ViewAbility>.new(4), translator: nullptr, recorder: nullptr, viewRoutes: Array<*ViewRoute>.new(0), classes: Array<ComponentClass>.new(0), namespaces: Array<ViewNamespace>.new(0), clock: viewNow, sources: Array<ViewSource>.new(0) };
    }

    # View::addNamespace($namespace, $hints): "ns::name" also looks for
    # "<prefix>.name" for each prefix in the comma-separated `prefixes`,
    # after the namespace's existing hints.
    frame addNamespace(this: *Views, namespace: string, prefixes: string) {
        local index: int = this.namespaceIndex(namespace);
        if (index < 0) {
            this.namespaces.push(ViewNamespace { name: String.new(namespace), prefixes: String.new(prefixes) });
            return;
        }
        local entry: *ViewNamespace = this.namespaces.getRef(index);
        local joined: StringBuilder = StringBuilder.new(64);
        joined.append(entry.prefixes.data);
        joined.appendChar(',');
        joined.append(prefixes);
        entry.prefixes.destroy();
        entry.prefixes = String.new(joined.toString());
        joined.destroy();
    }

    # View::replaceNamespace: the namespace's hints become `prefixes`.
    frame replaceNamespace(this: *Views, namespace: string, prefixes: string) {
        local index: int = this.namespaceIndex(namespace);
        if (index < 0) {
            this.addNamespace(namespace, prefixes);
            return;
        }
        local entry: *ViewNamespace = this.namespaces.getRef(index);
        entry.prefixes.destroy();
        entry.prefixes = String.new(prefixes);
    }

    frame namespaceIndex(this: *Views, namespace: string) ret int {
        loop (local i: int = 0; i < this.namespaces.len(); i = i + 1) {
            if (strcmp(this.namespaces.getRef(i).name.data, namespace) == 0) {
                return i;
            }
        }
        return -1;
    }

    # Registers a template from source under `name`, as a package view
    # that needs no file; a view file of the same name is not read. The
    # source is copied and parsed when the view is first used.
    frame addTemplate(this: *Views, name: string, source: string) {
        checkViewName(name);
        loop (local i: int = 0; i < this.templates.len(); i = i + 1) {
            local cached: *Template = this.templates.get(i);
            if (strcmp(cached.name.data, name) == 0) {
                cached.destroy();
                free(cast<*void>(cached));
                this.templates.removeAt(i);
                break;
            }
        }
        loop (local i: int = 0; i < this.sources.len(); i = i + 1) {
            local entry: *ViewSource = this.sources.getRef(i);
            if (strcmp(entry.name.data, name) == 0) {
                entry.source.destroy();
                entry.source = String.new(source);
                return;
            }
        }
        this.sources.push(ViewSource { name: String.new(name), source: String.new(source) });
    }

    # Resolves "ns::name" through the namespace hints, or nullptr.
    frame findNamespaced(this: *Views, name: string, separator: int) ret *Template {
        local namespace: String = copyRange(name, 0, separator);
        local namespaceOwner: *String = &namespace;
        defer namespaceOwner.destroy();
        local index: int = this.namespaceIndex(namespace.data);
        if (index < 0) {
            this.record(nullptr, 0, "No hint path defined for the view namespace");
            throw "No hint path defined for the view namespace";
        }
        local prefixes: string = this.namespaces.getRef(index).prefixes.data;
        local start: int = 0;
        loop (local i: int = 0; ; i = i + 1) {
            if ((prefixes[i] == ',') || (prefixes[i] == 0)) {
                if (i > start) {
                    local candidate: StringBuilder = StringBuilder.new(64);
                    local candidateOwner: *StringBuilder = &candidate;
                    defer candidateOwner.destroy();
                    loop (local k: int = start; k < i; k = k + 1) {
                        candidate.appendChar(prefixes[k]);
                    }
                    candidate.appendChar('.');
                    candidate.append(&name[separator + 2]);
                    local found: *Template = this.find(candidate.toString());
                    if (found != nullptr) {
                        return found;
                    }
                }
                start = i + 1;
                if (prefixes[i] == 0) {
                    break;
                }
            }
        }
        return nullptr;
    }

    # Records each view rendered for a request (respond, renderFor) with
    # its data, for bpl-laravel/testing's view assertions. Borrowed; null
    # stops recording.
    frame recordInto(this: *Views, recorder: *ViewRecorder) {
        this.recorder = recorder;
    }

    # The translator behind __(), trans(), trans_choice(), @lang and
    # @choice; borrowed.
    frame useTranslator(this: *Views, translator: *Translator) {
        this.translator = translator;
    }

    frame destroy(this: *Views) {
        this.flush();
        this.templates.destroy();
        loop (local i: int = 0; i < this.sources.len(); i = i + 1) {
            this.sources.getRef(i).name.destroy();
            this.sources.getRef(i).source.destroy();
        }
        this.sources.destroy();
        loop (local i: int = 0; i < this.namespaces.len(); i = i + 1) {
            this.namespaces.getRef(i).name.destroy();
            this.namespaces.getRef(i).prefixes.destroy();
        }
        this.namespaces.destroy();
        this.root.destroy();
        this.lastError.destroy();
        this.guards.destroy();
        loop (local i: int = 0; i < this.abilities.len(); i = i + 1) {
            local ability: *ViewAbility = this.abilities.getRef(i);
            if (ability.release.isSome()) {
                local release: Lambda<void>() = ability.release.unwrap();
                release();
            }
        }
        this.abilities.destroy();
        loop (local i: int = 0; i < this.viewRoutes.len(); i = i + 1) {
            local route: *ViewRoute = this.viewRoutes.get(i);
            route.view.destroy();
            free(cast<*void>(route));
        }
        this.viewRoutes.destroy();
        loop (local i: int = 0; i < this.classes.len(); i = i + 1) {
            local klass: *ComponentClass = this.classes.getRef(i);
            klass.tag.destroy();
            klass.view.destroy();
            free(klass.defaults);
            local release: Lambda<void>() = klass.release;
            release();
        }
        this.classes.destroy();
    }

    # A class-based component (Blade::component('alert', Alert::class)):
    # <x-tag> renders `view` with a copy of `defaults` whose fields are
    # filled from the attributes of the same name (kebab-case attributes
    # fill camelCase fields), as constructor arguments are. The fields are
    # the view's variables; the other attributes are $attributes. String
    # fields borrow the rendered attribute text for the render.
    frame component<T>(this: *Views, tag: string, view: string, defaults: T) ret ComponentRegistration<T> {
        local info: *TypeInfo = typeof<T>();
        if ((tag == nullptr) || (tag[0] == 0) || (view == nullptr) || (view[0] == 0) || (info.kind != TYPE_KIND_STRUCT)) {
            throw "A class-based component needs a tag, a view and a struct";
        }
        loop (local i: int = 0; i < this.classes.len(); i = i + 1) {
            if (strcmp(this.classes.getRef(i).tag.data, tag) == 0) {
                throw "A class-based component with this tag is already registered";
            }
        }
        local hooks: *ComponentHooks<T> = cast<*ComponentHooks<T>>(malloc(sizeof<ComponentHooks<T>>()));
        local copy: *T = cast<*T>(malloc(sizeof<T>()));
        if ((hooks == nullptr) || (copy == nullptr)) {
            free(cast<*void>(hooks));
            free(cast<*void>(copy));
            throw "Cannot allocate a view component";
        }
        *hooks = ComponentHooks<T> { mountHook: Option<Lambda<void>(*T)>.None, renderHook: Option<Lambda<bool>(*T)>.None };
        *copy = defaults;
        this.classes.push(ComponentClass { tag: String.new(tag), view: String.new(view), info: info, size: sizeof<T>(), defaults: cast<*void>(copy), mount: hooks.mount, shouldRender: hooks.shouldRender, release: hooks.release });
        return ComponentRegistration<T> { hooks: hooks };
    }

    frame componentClass(this: *Views, tag: string) ret *ComponentClass {
        loop (local i: int = 0; i < this.classes.len(); i = i + 1) {
            if (strcmp(this.classes.getRef(i).tag.data, tag) == 0) {
                return this.classes.getRef(i);
            }
        }
        return nullptr;
    }

    # Lets @auth('name') and @guest('name') check a guard, such as a bound
    # SessionGuard.check. The first guard is the default. Names and checks
    # are borrowed.
    frame useGuard(this: *Views, name: string, check: Lambda<bool>(*Request)) {
        if ((name == nullptr) || (name[0] == 0)) {
            throw "Missing guard name";
        }
        loop (local i: int = 0; i < this.guards.len(); i = i + 1) {
            if (strcmp(this.guards.getRef(i).name, name) == 0) {
                throw "Duplicate view guard";
            }
        }
        this.guards.push(ViewGuard { name: name, check: check });
    }

    # Defines an ability for @can('name') without a resource.
    frame define(this: *Views, ability: string, check: Lambda<bool>(*Request)) {
        this.addAbility(ViewAbility { name: ability, info: nullptr, simple: Option<Lambda<bool>(*Request)>.Some(check), typed: Option<Lambda<bool>(*Request, ulong)>.None, release: Option<Lambda<void>()>.None });
    }

    # Defines an ability for @can('name', $resource) where the resource is
    # a T. Abilities with the same name may cover different types.
    frame defineFor<T>(this: *Views, ability: string, check: Lambda<bool>(*Request, *T)) {
        local adapter: *AbilityAdapter<T> = cast<*AbilityAdapter<T>>(malloc(sizeof<AbilityAdapter<T>>()));
        if (adapter == nullptr) {
            throw "Cannot allocate view ability";
        }
        *adapter = AbilityAdapter<T> { check: check };
        try {
            this.addAbility(ViewAbility { name: ability, info: typeof<T>(), simple: Option<Lambda<bool>(*Request)>.None, typed: Option<Lambda<bool>(*Request, ulong)>.Some(adapter.call), release: Option<Lambda<void>()>.Some(adapter.release) });
        } catch (message: string) {
            free(cast<*void>(adapter));
            throw message;
        }
    }

    frame addAbility(this: *Views, ability: ViewAbility) {
        if ((ability.name == nullptr) || (ability.name[0] == 0)) {
            throw "Missing ability name";
        }
        loop (local i: int = 0; i < this.abilities.len(); i = i + 1) {
            local existing: *ViewAbility = this.abilities.getRef(i);
            if ((strcmp(existing.name, ability.name) == 0) && sameType(existing.info, ability.info)) {
                throw "Duplicate view ability";
            }
        }
        this.abilities.push(ability);
    }

    frame authenticated(this: *Views, req: *Request, guard: string) ret bool {
        if (this.guards.len() == 0) {
            throw "Call views.useGuard before using @auth or @guest";
        }
        if (guard == nullptr) {
            return this.guards.getRef(0).check(req);
        }
        loop (local i: int = 0; i < this.guards.len(); i = i + 1) {
            if (strcmp(this.guards.getRef(i).name, guard) == 0) {
                return this.guards.getRef(i).check(req);
            }
        }
        throw "Unknown view guard";
    }

    # Undefined abilities, and resources of a type without a definition,
    # are denied, as Laravel's gate denies them.
    frame allows(this: *Views, req: *Request, ability: string, resource: Value, hasResource: bool) ret bool {
        loop (local i: int = 0; i < this.abilities.len(); i = i + 1) {
            local candidate: *ViewAbility = this.abilities.getRef(i);
            if (strcmp(candidate.name, ability) != 0) {
                continue;
            }
            if (!hasResource && candidate.simple.isSome()) {
                local simple: Lambda<bool>(*Request) = candidate.simple.unwrap();
                return simple(req);
            }
            if (hasResource && candidate.typed.isSome() && (resource.kind == VALUE_REF) && sameType(candidate.info, resource.info)) {
                local typed: Lambda<bool>(*Request, ulong) = candidate.typed.unwrap();
                return typed(req, resource.address);
            }
        }
        return false;
    }

    # Lets templates call route(name) and route(name, parameter). The routes
    # are borrowed.
    frame useRoutes(this: *Views, routes: *Routes) {
        this.routes = routes;
    }

    # Drops cached templates so the next render reads them from disk again.
    frame flush(this: *Views) {
        loop (local i: int = 0; i < this.templates.len(); i = i + 1) {
            local template: *Template = this.templates.get(i);
            template.destroy();
            free(cast<*void>(template));
        }
        this.templates.clear();
    }

    frame record(this: *Views, template: *Template, line: int, message: string) {
        local text: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        if (template != nullptr) {
            text.append(template.name.data);
        } else {
            text.append("view");
        }
        text.appendChar(':');
        text.appendInt(line);
        text.append(": ");
        text.append(message);
        this.lastError.destroy();
        this.lastError = String.new(text.toString());
    }

    frame exists(this: *Views, name: string) ret bool {
        checkViewName(name);
        local path: String = this.path(name);
        local owner: *String = &path;
        defer owner.destroy();
        local buffer: string = nullptr;
        local length: int = 0;
        if (__bpl_read_file(path.data, &buffer, &length) != 0) {
            return false;
        }
        free(cast<*void>(buffer));
        return true;
    }

    frame path(this: *Views, name: string) ret String {
        local path: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &path;
        defer owner.destroy();
        path.append(this.root.data);
        path.appendChar('/');
        local i: int = 0;
        loop (name[i] != 0) {
            if (name[i] == '.') {
                path.appendChar('/');
            } else {
                path.appendChar(name[i]);
            }
            i = i + 1;
        }
        path.append(".blade.html");
        return String.new(path.toString());
    }

    frame load(this: *Views, name: string) ret *Template {
        local template: *Template = this.find(name);
        if (template == nullptr) {
            this.record(nullptr, 0, "View not found");
            throw "View not found";
        }
        return template;
    }

    # Like load, but returns nullptr when the view file does not exist.
    frame find(this: *Views, name: string) ret *Template {
        if (name != nullptr) {
            local separator: int = findToken(name, 0, "::");
            if (separator > 0) {
                return this.findNamespaced(name, separator);
            }
        }
        try {
            checkViewName(name);
        } catch (message: string) {
            this.record(nullptr, 0, message);
            throw message;
        }
        loop (local i: int = 0; i < this.templates.len(); i = i + 1) {
            local cached: *Template = this.templates.get(i);
            if (strcmp(cached.name.data, name) == 0) {
                return cached;
            }
        }
        loop (local i: int = 0; i < this.sources.len(); i = i + 1) {
            local entry: *ViewSource = this.sources.getRef(i);
            if (strcmp(entry.name.data, name) == 0) {
                local registered: *Template = this.parseTemplate(name, entry.source.data);
                this.templates.push(registered);
                return registered;
            }
        }
        local path: String = this.path(name);
        local pathOwner: *String = &path;
        defer pathOwner.destroy();
        local source: string = nullptr;
        local length: int = 0;
        if (__bpl_read_file(path.data, &source, &length) != 0) {
            return nullptr;
        }
        local template: *Template = nullptr;
        try {
            template = this.parseTemplate(name, source);
        } catch (message: string) {
            free(cast<*void>(source));
            throw message;
        }
        free(cast<*void>(source));
        this.templates.push(template);
        return template;
    }

    # Parses `source` (borrowed) into a new template named `name`.
    frame parseTemplate(this: *Views, name: string, source: string) ret *Template {
        local template: *Template = cast<*Template>(malloc(sizeof<Template>()));
        if (template == nullptr) {
            throw "Cannot allocate view";
        }
        template.name = String.new(name);
        template.nodes = Array<*Node>.new(4);
        template.parent = String.new(nullptr);
        local parser: TemplateParser = TemplateParser { source: source, position: 0, line: 1, template: template, stack: Array<*Node>.new(4), text: StringBuilder.new(256), textLine: 1 };
        try {
            parser.parse();
        } catch (message: string) {
            this.record(template, parser.line, message);
            parser.stack.destroy();
            parser.text.destroy();
            template.destroy();
            free(cast<*void>(template));
            throw message;
        }
        parser.stack.destroy();
        parser.text.destroy();
        return template;
    }

    frame routeUrl(this: *Views, name: string, withParameter: bool, parameter: string) ret String {
        if (this.routes == nullptr) {
            throw "Call views.useRoutes before using route() in a view";
        }
        if (!withParameter) {
            return this.routes.url(name, nullptr);
        }
        loop (local i: int = 0; i < this.routes.count(); i = i + 1) {
            local info: RouteInfo = this.routes.info(i);
            if (strcmp(info.name, name) != 0) {
                continue;
            }
            local open: int = findToken(info.pattern, 0, "{");
            if (open < 0) {
                throw "route() was given a parameter for a static route";
            }
            local close: int = findToken(info.pattern, open, "}");
            if (findToken(info.pattern, close, "{") >= 0) {
                throw "route() supports routes with one parameter";
            }
            local key: String = copyRange(info.pattern, open + 1, close);
            local keyOwner: *String = &key;
            defer keyOwner.destroy();
            local parameters: Map<string, string> = Map<string, string>.new();
            local parametersOwner: *Map<string, string> = &parameters;
            defer parametersOwner.destroy();
            if (parameter == nullptr) {
                parameters.set(key.data, "");
            } else {
                parameters.set(key.data, parameter);
            }
            return this.routes.url(name, &parameters);
        }
        throw "Unknown route name";
    }

    frame renderAny(this: *Views, request: *Request, name: string, data: ulong, info: *TypeInfo) ret String {
        return this.renderWith(request, name, data, info, false);
    }

    frame renderWith(this: *Views, request: *Request, name: string, data: ulong, info: *TypeInfo, routeVariables: bool) ret String {
        local template: *Template = this.load(name);
        local context: RenderContext = RenderContext { views: this, request: request, root: data, rootInfo: info, scope: Array<Binding>.new(4), loops: Array<LoopState>.new(2), sections: Array<SectionContent>.new(2), temps: Array<String>.new(8), jump: 0, depth: 0, template: template, line: 0, scopeBase: 0, loopBase: 0, switches: 0, repeats: 0, bags: Array<AttributeBag>.new(2), stacks: Array<StackEntry>.new(2), onces: Array<ulong>.new(2), routeVariables: routeVariables, componentBags: Array<int>.new(2), slotTarget: nullptr };
        local contextOwner: *RenderContext = &context;
        defer contextOwner.destroy();
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        context.renderTemplate(template, &out);
        if ((this.recorder != nullptr) && (request != nullptr)) {
            local snapshot: StringBuilder = StringBuilder.new(256);
            local snapshotOwner: *StringBuilder = &snapshot;
            defer snapshotOwner.destroy();
            try {
                context.encodeJson(loadValue(data, info), &snapshot, 0);
            } catch {
                # Data @json cannot encode is recorded as no data.
                snapshot.clear();
                snapshot.append("{}");
            }
            this.recorder.record(name, snapshot.toString());
        }
        return String.new(out.toString());
    }

    # Renders without request helpers; @csrf, @error and old() fail.
    frame render<T>(this: *Views, name: string, data: *T) ret String {
        return this.renderAny(nullptr, name, cast<ulong>(data), typeof<T>());
    }

    frame renderFor<T>(this: *Views, req: *Request, name: string, data: *T) ret String {
        return this.renderAny(req, name, cast<ulong>(data), typeof<T>());
    }

    # Route::view($uri, $view): a GET (and HEAD) route that renders `view`.
    # Route parameters are view variables. The route is named
    # "view:<full path>".
    frame route(this: *Views, group: *RouteGroup, path: string, view: string) ret RouteDefinition {
        return this.addViewRoute(group, path, view, 0, nullptr, 200);
    }

    # Route::view($uri, $view, $data): `data` is borrowed for the life of
    # the route. Its fields take precedence over route parameters, as
    # array_merge($routeParameters, $data) does.
    frame routeWith<T>(this: *Views, group: *RouteGroup, path: string, view: string, data: *T) ret RouteDefinition {
        return this.addViewRoute(group, path, view, cast<ulong>(data), typeof<T>(), 200);
    }

    # Route::view($uri, $view, $data, $status).
    frame routeWithStatus<T>(this: *Views, group: *RouteGroup, path: string, view: string, data: *T, status: int) ret RouteDefinition {
        return this.addViewRoute(group, path, view, cast<ulong>(data), typeof<T>(), status);
    }

    frame addViewRoute(this: *Views, group: *RouteGroup, path: string, view: string, data: ulong, info: *TypeInfo, status: int) ret RouteDefinition {
        if ((view == nullptr) || (view[0] == 0)) {
            throw "Missing view name";
        }
        if ((status < 100) || (status > 599)) {
            throw "Invalid view route status";
        }
        if ((path == nullptr) || (path[0] != '/')) {
            throw "Route paths must begin with /";
        }
        local route: *ViewRoute = cast<*ViewRoute>(malloc(cast<ulong>(sizeof(ViewRoute))));
        if (route == nullptr) {
            throw "Cannot allocate view route";
        }
        route[0] = ViewRoute { views: this, view: String.new(view), data: data, info: info, status: status };
        this.viewRoutes.push(route);
        local name: StringBuilder = StringBuilder.new(64);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        name.append("view:");
        name.append(group.prefix);
        if ((strcmp(path, "/") != 0) || (group.prefix[0] == 0)) {
            name.append(path);
        }
        return group.get(path, name.toString(), route.handle);
    }

    # Renders the view and sends it as text/html with the current status.
    frame respond<T>(this: *Views, req: *Request, res: *Response, name: string, data: *T) {
        local html: String = this.renderAny(req, name, cast<ulong>(data), typeof<T>());
        local owner: *String = &html;
        defer owner.destroy();
        res.html(html.data);
    }
}
