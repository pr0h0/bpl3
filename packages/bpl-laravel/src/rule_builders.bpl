import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import phpAppendFloat from "./php_value.bpl";
import strcmp from "std/c.bpl";

export [Rule];
export [DatabaseRule];
export [DateRule];
export [NumericRule];

# Appends `value` as a double-quoted str_getcsv field, doubling quotes.
frame appendQuoted(out: *StringBuilder, value: string) {
    out.appendChar('"');
    loop (local i: int = 0; value[i] != 0; i = i + 1) {
        if (value[i] == '"') {
            out.append("\"\"");
        } else {
            out.appendChar(value[i]);
        }
    }
    out.appendChar('"');
}

# Appends `value` as addslashes() would, inside double quotes.
frame appendSlashed(out: *StringBuilder, value: string) {
    out.appendChar('"');
    loop (local i: int = 0; value[i] != 0; i = i + 1) {
        if ((value[i] == '"') || (value[i] == '\'') || (value[i] == '\\')) {
            out.appendChar('\\');
        }
        out.appendChar(value[i]);
    }
    out.appendChar('"');
}

# Laravel's Rule:: factory. The rule texts are what each rule object's
# __toString() gives; add them with Validator.ruleObject (one rule) or,
# for DateRule and NumericRule, Validator.rule (several "|" rules).
struct Rule {
    # Rule::in($values): "in:" with each value quoted. Owned by the caller.
    frame in(values: *Array<string>) ret String {
        return Rule.listRule("in:", values);
    }

    # Rule::notIn($values). Owned by the caller.
    frame notIn(values: *Array<string>) ret String {
        return Rule.listRule("not_in:", values);
    }

    frame listRule(prefix: string, values: *Array<string>) ret String {
        local text: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append(prefix);
        loop (local i: int = 0; i < values.len(); i = i + 1) {
            if (i > 0) {
                text.appendChar(',');
            }
            appendQuoted(&text, values.get(i));
        }
        return String.new(text.toString());
    }

    # Rule::requiredIf($condition): "required" when it holds, otherwise
    # an empty rule that adds nothing.
    frame requiredIf(condition: bool) ret string {
        if (condition) {
            return "required";
        }
        return "";
    }

    # Rule::prohibitedIf($condition).
    frame prohibitedIf(condition: bool) ret string {
        if (condition) {
            return "prohibited";
        }
        return "";
    }

    # Rule::excludeIf($condition).
    frame excludeIf(condition: bool) ret string {
        if (condition) {
            return "exclude";
        }
        return "";
    }

    # Rule::unique($table, $column = 'NULL'); a null column guesses the
    # attribute's name.
    frame unique(table: string, column: string) ret DatabaseRule {
        return DatabaseRule.create(true, table, column);
    }

    # Rule::exists($table, $column = 'NULL').
    frame exists(table: string, column: string) ret DatabaseRule {
        return DatabaseRule.create(false, table, column);
    }

    # Rule::date(): "date" plus fluent comparisons.
    frame date() ret DateRule {
        return DateRule { head: String.new("date"), constraints: Array<String>.new(4), rendered: String.new("") };
    }

    # Rule::numeric(): "numeric" plus fluent size and digit rules.
    frame numeric() ret NumericRule {
        local rule: NumericRule = NumericRule { constraints: Array<String>.new(4), rendered: String.new("") };
        rule.constraints.push(String.new("numeric"));
        return rule;
    }
}

# Illuminate\Validation\Rules\Unique and Exists. Strings are copied.
struct DatabaseRule {
    isUnique: bool,
    table: String,
    column: String,
    ignored: String,
    hasIgnore: bool,
    idColumn: String,
    wheres: Array<String>,
    rendered: String,

    frame create(isUnique: bool, table: string, column: string) ret DatabaseRule {
        if ((table == nullptr) || (table[0] == 0)) {
            throw "A database rule needs a table";
        }
        local name: string = column;
        if ((name == nullptr) || (name[0] == 0)) {
            name = "NULL";
        }
        return DatabaseRule { isUnique: isUnique, table: String.new(table), column: String.new(name), ignored: String.new(""), hasIgnore: false, idColumn: String.new("id"), wheres: Array<String>.new(0), rendered: String.new("") };
    }

    frame destroy(this: *DatabaseRule) {
        this.table.destroy();
        this.column.destroy();
        this.ignored.destroy();
        this.idColumn.destroy();
        loop (local i: int = 0; i < this.wheres.len(); i = i + 1) {
            this.wheres.getRef(i).destroy();
        }
        this.wheres.destroy();
        this.rendered.destroy();
    }

    # ->ignore($id): unique skips the row whose id column equals `id`.
    frame ignore(this: *DatabaseRule, id: string) ret *DatabaseRule {
        return this.ignoreUsing(id, "id");
    }

    # ->ignore($id, $idColumn).
    frame ignoreUsing(this: *DatabaseRule, id: string, idColumn: string) ret *DatabaseRule {
        if (!this.isUnique) {
            throw "Only unique rules can ignore a row";
        }
        this.ignored.destroy();
        this.ignored = String.new(id);
        this.hasIgnore = id != nullptr;
        this.idColumn.destroy();
        this.idColumn = String.new(idColumn);
        return this;
    }

    # ->where($column, $value); a null value is whereNull.
    frame where(this: *DatabaseRule, column: string, value: string) ret *DatabaseRule {
        if (value == nullptr) {
            return this.whereNull(column);
        }
        this.wheres.push(String.new(column));
        this.wheres.push(String.new(value));
        return this;
    }

    # ->whereNot($column, $value): "!value".
    frame whereNot(this: *DatabaseRule, column: string, value: string) ret *DatabaseRule {
        local negated: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &negated;
        defer owner.destroy();
        negated.appendChar('!');
        negated.append(value);
        return this.where(column, negated.toString());
    }

    # ->whereNull($column).
    frame whereNull(this: *DatabaseRule, column: string) ret *DatabaseRule {
        return this.where(column, "NULL");
    }

    # ->whereNotNull($column).
    frame whereNotNull(this: *DatabaseRule, column: string) ret *DatabaseRule {
        return this.where(column, "NOT_NULL");
    }

    # ->withoutTrashed($deletedAtColumn = 'deleted_at').
    frame withoutTrashed(this: *DatabaseRule) ret *DatabaseRule {
        return this.whereNull("deleted_at");
    }

    # ->onlyTrashed($deletedAtColumn = 'deleted_at').
    frame onlyTrashed(this: *DatabaseRule) ret *DatabaseRule {
        return this.whereNotNull("deleted_at");
    }

    # __toString(): "unique:table,column,ignored|NULL,idColumn,wheres" or
    # "exists:table,column,wheres", with trailing commas trimmed. Borrowed
    # until the rule changes or is destroyed.
    frame toString(this: *DatabaseRule) ret string {
        local text: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        if (this.isUnique) {
            text.append("unique:");
        } else {
            text.append("exists:");
        }
        text.append(this.table.data);
        text.appendChar(',');
        text.append(this.column.data);
        text.appendChar(',');
        if (this.isUnique) {
            if (this.hasIgnore) {
                appendSlashed(&text, this.ignored.data);
            } else {
                text.append("NULL");
            }
            text.appendChar(',');
            text.append(this.idColumn.data);
            text.appendChar(',');
        }
        loop (local i: int = 0; i < this.wheres.len(); i = i + 2) {
            if (i > 0) {
                text.appendChar(',');
            }
            text.append(this.wheres.getRef(i).data);
            text.appendChar(',');
            appendQuoted(&text, this.wheres.getRef(i + 1).data);
        }
        loop ((text.len() > 0) && (text.toString()[text.len() - 1] == ',')) {
            text.truncate(text.len() - 1);
        }
        this.rendered.destroy();
        this.rendered = String.new(text.toString());
        return this.rendered.data;
    }
}

# Illuminate\Validation\Rules\Date: "date" (or "date_format:...") and the
# comparisons added in order.
struct DateRule {
    # "date", or "date_format:..." after format().
    head: String,
    constraints: Array<String>,
    rendered: String,

    frame destroy(this: *DateRule) {
        this.head.destroy();
        loop (local i: int = 0; i < this.constraints.len(); i = i + 1) {
            this.constraints.getRef(i).destroy();
        }
        this.constraints.destroy();
        this.rendered.destroy();
    }

    frame add(this: *DateRule, prefix: string, date: string) ret *DateRule {
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append(prefix);
        text.append(date);
        this.constraints.push(String.new(text.toString()));
        return this;
    }

    # ->format($format): date_format:format replaces the first constraint.
    frame format(this: *DateRule, format: string) ret *DateRule {
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append("date_format:");
        text.append(format);
        this.head.destroy();
        this.head = String.new(text.toString());
        return this;
    }

    frame before(this: *DateRule, date: string) ret *DateRule {
        return this.add("before:", date);
    }

    frame after(this: *DateRule, date: string) ret *DateRule {
        return this.add("after:", date);
    }

    frame beforeOrEqual(this: *DateRule, date: string) ret *DateRule {
        return this.add("before_or_equal:", date);
    }

    frame afterOrEqual(this: *DateRule, date: string) ret *DateRule {
        return this.add("after_or_equal:", date);
    }

    frame beforeToday(this: *DateRule) ret *DateRule {
        return this.before("today");
    }

    frame afterToday(this: *DateRule) ret *DateRule {
        return this.after("today");
    }

    frame todayOrBefore(this: *DateRule) ret *DateRule {
        return this.beforeOrEqual("today");
    }

    frame todayOrAfter(this: *DateRule) ret *DateRule {
        return this.afterOrEqual("today");
    }

    # ->between($from, $to): after:from|before:to.
    frame between(this: *DateRule, first: string, last: string) ret *DateRule {
        return this.after(first).before(last);
    }

    # ->betweenOrEqual($from, $to).
    frame betweenOrEqual(this: *DateRule, first: string, last: string) ret *DateRule {
        return this.afterOrEqual(first).beforeOrEqual(last);
    }

    # __toString(): the constraints joined with "|". Borrowed until the
    # rule changes or is destroyed.
    frame toString(this: *DateRule) ret string {
        local text: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append(this.head.data);
        loop (local i: int = 0; i < this.constraints.len(); i = i + 1) {
            text.appendChar('|');
            text.append(this.constraints.getRef(i).data);
        }
        this.rendered.destroy();
        this.rendered = String.new(text.toString());
        return this.rendered.data;
    }
}

# Illuminate\Validation\Rules\Numeric: "numeric" plus size, comparison and
# digit rules, each kept once.
struct NumericRule {
    constraints: Array<String>,
    rendered: String,

    frame destroy(this: *NumericRule) {
        loop (local i: int = 0; i < this.constraints.len(); i = i + 1) {
            this.constraints.getRef(i).destroy();
        }
        this.constraints.destroy();
        this.rendered.destroy();
    }

    frame addText(this: *NumericRule, text: string) ret *NumericRule {
        loop (local i: int = 0; i < this.constraints.len(); i = i + 1) {
            if (strcmp(this.constraints.getRef(i).data, text) == 0) {
                return this;
            }
        }
        this.constraints.push(String.new(text));
        return this;
    }

    frame addNumber(this: *NumericRule, prefix: string, value: double) ret *NumericRule {
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append(prefix);
        phpAppendFloat(&text, value);
        return this.addText(text.toString());
    }

    frame addPair(this: *NumericRule, prefix: string, first: double, second: double) ret *NumericRule {
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append(prefix);
        phpAppendFloat(&text, first);
        text.appendChar(',');
        phpAppendFloat(&text, second);
        return this.addText(text.toString());
    }

    frame addField(this: *NumericRule, prefix: string, field: string) ret *NumericRule {
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append(prefix);
        text.append(field);
        return this.addText(text.toString());
    }

    frame integer(this: *NumericRule) ret *NumericRule {
        return this.addText("integer");
    }

    frame min(this: *NumericRule, value: double) ret *NumericRule {
        return this.addNumber("min:", value);
    }

    frame max(this: *NumericRule, value: double) ret *NumericRule {
        return this.addNumber("max:", value);
    }

    frame between(this: *NumericRule, min: double, max: double) ret *NumericRule {
        return this.addPair("between:", min, max);
    }

    # ->exactly($value): size:value.
    frame exactly(this: *NumericRule, value: double) ret *NumericRule {
        return this.addNumber("size:", value);
    }

    frame multipleOf(this: *NumericRule, value: double) ret *NumericRule {
        return this.addNumber("multiple_of:", value);
    }

    # ->decimal($min, $max = null); a negative max leaves it out.
    frame decimal(this: *NumericRule, min: long, max: long) ret *NumericRule {
        if (max < 0) {
            return this.addNumber("decimal:", cast<double>(min));
        }
        return this.addPair("decimal:", cast<double>(min), cast<double>(max));
    }

    frame digits(this: *NumericRule, length: long) ret *NumericRule {
        return this.addNumber("digits:", cast<double>(length));
    }

    frame digitsBetween(this: *NumericRule, min: long, max: long) ret *NumericRule {
        return this.addPair("digits_between:", cast<double>(min), cast<double>(max));
    }

    frame minDigits(this: *NumericRule, length: long) ret *NumericRule {
        return this.addNumber("min_digits:", cast<double>(length));
    }

    frame maxDigits(this: *NumericRule, length: long) ret *NumericRule {
        return this.addNumber("max_digits:", cast<double>(length));
    }

    frame greaterThan(this: *NumericRule, field: string) ret *NumericRule {
        return this.addField("gt:", field);
    }

    frame greaterThanOrEqualTo(this: *NumericRule, field: string) ret *NumericRule {
        return this.addField("gte:", field);
    }

    frame lessThan(this: *NumericRule, field: string) ret *NumericRule {
        return this.addField("lt:", field);
    }

    frame lessThanOrEqualTo(this: *NumericRule, field: string) ret *NumericRule {
        return this.addField("lte:", field);
    }

    frame same(this: *NumericRule, field: string) ret *NumericRule {
        return this.addField("same:", field);
    }

    frame different(this: *NumericRule, field: string) ret *NumericRule {
        return this.addField("different:", field);
    }

    # __toString(): the constraints joined with "|". Borrowed until the
    # rule changes or is destroyed.
    frame toString(this: *NumericRule) ret string {
        local text: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        loop (local i: int = 0; i < this.constraints.len(); i = i + 1) {
            if (i > 0) {
                text.appendChar('|');
            }
            text.append(this.constraints.getRef(i).data);
        }
        this.rendered.destroy();
        this.rendered = String.new(text.toString());
        return this.rendered.data;
    }
}
