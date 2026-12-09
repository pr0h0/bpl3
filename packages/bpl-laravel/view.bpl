import [Request], [Response], [Routes], [RouteInfo] from "./index.bpl";
import session, csrfToken, oldInput from "./session.bpl";
import [TypeInfo], [FieldInfo], {TYPE_KIND_PRIMITIVE}, {TYPE_KIND_STRUCT}, {TYPE_KIND_ARRAY}, {TYPE_KIND_POINTER}, {TYPE_KIND_ENUM} from "std/reflection.bpl";
import [Array] from "std/array.bpl";
import [Map] from "std/map.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import malloc, free, strcmp, strlen, strncmp from "std/c.bpl";

extern __bpl_read_file(path: string, data: *string, length: *int) ret int;
extern snprintf(out: string, size: long, format: string, ...) ret int;

export [Views];

# ---------------------------------------------------------------------------
# Values
# ---------------------------------------------------------------------------

global VALUE_NULL: int = 0;
global VALUE_BOOL: int = 1;
global VALUE_INT: int = 2;
global VALUE_FLOAT: int = 3;
global VALUE_STRING: int = 4;
global VALUE_REF: int = 5;
global VALUE_LOOP: int = 6;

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

    frame destroy(this: *Expr) {
        this.name.destroy();
        freeExpr(this.left);
        freeExpr(this.right);
        freeExpr(this.third);
        loop (local i: int = 0; i < this.args.len(); i = i + 1) {
            freeExpr(this.args.get(i));
        }
        this.args.destroy();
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
        local name: String = this.identifier();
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
            if (!this.accept(")")) {
                loop {
                    call.args.push(this.parse());
                    if (this.accept(")")) {
                        break;
                    }
                    if (!this.accept(",")) {
                        this.fail();
                    }
                }
            }
        } catch (message: string) {
            freeExpr(call);
            throw message;
        }
        return call;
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

    frame destroy(this: *Node) {
        this.text.destroy();
        this.keyName.destroy();
        this.itemName.destroy();
        freeExpr(this.expr);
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
        } else if ((ch == '(') || (ch == '[')) {
            depth = depth + 1;
        } else if ((ch == ')') || (ch == ']')) {
            depth = depth - 1;
        } else if ((ch == ',') && (depth == 0)) {
            out.push(segment);
            out.push(i);
            segment = i + 1;
        }
    }
    out.push(segment);
    out.push(end);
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

frame checkViewName(name: string) {
    if ((name == nullptr) || (name[0] == 0) || (name[0] == '.')) {
        throw "Invalid view name";
    }
    local i: int = 0;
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
    frame directive(this: *TemplateParser, name: String, argsStart: int, argsEnd: int, hasArgs: bool) {
        local n: string = name.data;
        local line: int = this.line;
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
            local current: *Node = this.top(NODE_IF);
            if (current.inAlternate || !hasArgs) {
                throw "Unexpected @elseif";
            }
            current.inAlternate = true;
            local chained: *Node = newNode(NODE_IF, line);
            chained.chained = true;
            this.open(chained);
            chained.expr = parseExpression(this.source, argsStart, argsEnd);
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
        if (strcmp(n, "include") == 0) {
            if (!hasArgs) {
                throw "Blade directive expects arguments";
            }
            local included: *Node = newNode(NODE_INCLUDE, line);
            this.append(included);
            included.text = literalArgument(this.source, argsStart, argsEnd);
            checkViewName(included.text.data);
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
        local directives: string[33] = ["if", "elseif", "else", "endif", "unless", "endunless", "isset", "endisset", "empty", "endempty", "foreach", "endforeach", "forelse", "endforelse", "break", "continue", "section", "endsection", "show", "stop", "yield", "extends", "include", "csrf", "method", "json", "error", "enderror", "hasSection", "verbatim", "endverbatim", "php", "endphp"];
        loop (local i: int = 0; i < 33; i = i + 1) {
            if (strcmp(directives[i], name) == 0) {
                return true;
            }
        }
        # Directives Laravel provides that this engine does not, so they are
        # reported instead of being copied into the page.
        local unsupported: string[22] = ["for", "endfor", "while", "endwhile", "switch", "case", "endswitch", "auth", "endauth", "guest", "endguest", "can", "endcan", "cannot", "component", "endcomponent", "push", "endpush", "stack", "once", "props", "parent"];
        loop (local j: int = 0; j < 22; j = j + 1) {
            if (strcmp(unsupported[j], name) == 0) {
                return true;
            }
        }
        return false;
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

    frame destroy(this: *RenderContext) {
        this.scope.destroy();
        this.loops.destroy();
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

    frame fail(this: *RenderContext, message: string) {
        this.views.record(this.template, this.line, message);
        throw message;
    }

    frame lookup(this: *RenderContext, name: string, soft: bool) ret Value {
        local i: int = this.scope.len() - 1;
        loop (i >= 0) {
            local binding: *Binding = this.scope.getRef(i);
            if (strcmp(binding.name, name) == 0) {
                return binding.value;
            }
            i = i - 1;
        }
        if ((strcmp(name, "loop") == 0) && (this.loops.len() > 0)) {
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
                return intValue(target.number + 1);
            }
            if (strcmp(name, "parent") == 0) {
                if (target.number == 0) {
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
        if (value.kind == VALUE_STRING) {
            out.append(value.text);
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

    frame equal(this: *RenderContext, left: Value, right: Value, strict: bool) ret bool {
        if (strict && (left.kind != right.kind)) {
            return false;
        }
        if ((left.kind == VALUE_NULL) || (right.kind == VALUE_NULL) || (left.kind == VALUE_BOOL) || (right.kind == VALUE_BOOL)) {
            if ((left.kind == VALUE_NULL) && (right.kind == VALUE_NULL)) {
                return true;
            }
            return truthy(left) == truthy(right);
        }
        if ((left.kind == VALUE_REF) || (right.kind == VALUE_REF) || (left.kind == VALUE_LOOP) || (right.kind == VALUE_LOOP)) {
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
        this.fail("Unknown view helper");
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
        if (!escape) {
            this.display(value, out);
            return;
        }
        local text: Value = this.stringify(value);
        if (text.kind == VALUE_STRING) {
            this.escaped(text.text, out);
        }
    }

    frame encodeJson(this: *RenderContext, value: Value, out: *StringBuilder, depth: int) {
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

    frame renderNode(this: *RenderContext, node: *Node, out: *StringBuilder) {
        this.line = node.line;
        local kind: int = node.kind;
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
            local included: *Template = this.views.load(node.text.data);
            if (included.parent.data != nullptr) {
                this.fail("An included view cannot use @extends");
            }
            this.enterTemplate();
            local previous: *Template = this.template;
            this.template = included;
            this.renderNodes(&included.nodes, out);
            this.template = previous;
            this.depth = this.depth - 1;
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
            if (this.loops.len() == 0) {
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

# Loads Blade templates from `root` on first use and caches the parsed
# templates. A view named "notes.index" is read from
# `<root>/notes/index.blade.html`. Data is a struct whose fields become the
# template's variables; it is read through reflection and borrowed while
# rendering.
struct Views {
    root: String,
    templates: Array<*Template>,
    routes: *Routes,
    lastError: String,

    frame new(root: string) ret Views {
        if ((root == nullptr) || (root[0] == 0)) {
            throw "Missing views directory";
        }
        return Views { root: String.new(root), templates: Array<*Template>.new(4), routes: nullptr, lastError: String.new(nullptr) };
    }

    frame destroy(this: *Views) {
        this.flush();
        this.templates.destroy();
        this.root.destroy();
        this.lastError.destroy();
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
        local path: String = this.path(name);
        local pathOwner: *String = &path;
        defer pathOwner.destroy();
        local source: string = nullptr;
        local length: int = 0;
        if (__bpl_read_file(path.data, &source, &length) != 0) {
            this.record(nullptr, 0, "View not found");
            throw "View not found";
        }
        local template: *Template = cast<*Template>(malloc(sizeof<Template>()));
        if (template == nullptr) {
            free(cast<*void>(source));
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
            free(cast<*void>(source));
            throw message;
        }
        parser.stack.destroy();
        parser.text.destroy();
        free(cast<*void>(source));
        this.templates.push(template);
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
        local template: *Template = this.load(name);
        local context: RenderContext = RenderContext { views: this, request: request, root: data, rootInfo: info, scope: Array<Binding>.new(4), loops: Array<LoopState>.new(2), sections: Array<SectionContent>.new(2), temps: Array<String>.new(8), jump: 0, depth: 0, template: template, line: 0 };
        local contextOwner: *RenderContext = &context;
        defer contextOwner.destroy();
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        context.renderTemplate(template, &out);
        return String.new(out.toString());
    }

    # Renders without request helpers; @csrf, @error and old() fail.
    frame render<T>(this: *Views, name: string, data: *T) ret String {
        return this.renderAny(nullptr, name, cast<ulong>(data), typeof<T>());
    }

    frame renderFor<T>(this: *Views, req: *Request, name: string, data: *T) ret String {
        return this.renderAny(req, name, cast<ulong>(data), typeof<T>());
    }

    # Renders the view and sends it as text/html with the current status.
    frame respond<T>(this: *Views, req: *Request, res: *Response, name: string, data: *T) {
        local html: String = this.renderAny(req, name, cast<ulong>(data), typeof<T>());
        local owner: *String = &html;
        defer owner.destroy();
        res.html(html.data);
    }
}
