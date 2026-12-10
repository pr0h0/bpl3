import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import phpAppendFloat, phpNumberText from "./php_value.bpl";
import [TypeInfo], {TYPE_KIND_ENUM} from "std/reflection.bpl";
import strcmp, strncmp from "std/c.bpl";

export [Rule];
export [DatabaseRule];
export [DateRule];
export [NumericRule];
export [EnumRule];
export [AnyOf];
export [FileRule];
export [DimensionsRule];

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

    # Rule::enum(Status::class) for the BPL enum `T`. A BPL enum has no
    # backing values, so it behaves like a string-backed enum whose values
    # are the variant names. Add it with Validator.ruleEnum.
    frame enumOf<T>() ret EnumRule {
        local info: *TypeInfo = typeof<T>();
        if (info.kind != TYPE_KIND_ENUM) {
            throw "Rule.enumOf requires an enum type.";
        }
        local rule: EnumRule = EnumRule { enumType: String.new(info.name), cases: Array<String>.new(info.num_fields), onlyCases: Array<String>.new(0), exceptCases: Array<String>.new(0) };
        loop (local i: int = 0; i < info.num_fields; i = i + 1) {
            rule.cases.push(String.new(info.fields[i].name));
        }
        return rule;
    }

    # File::default() as File::types([])...: "file" plus the fluent type,
    # extension and size rules. Pass toString() to Validator.rule.
    frame file() ret FileRule {
        return FileRule { typeList: Array<String>.new(0), extensionList: Array<String>.new(0), head: Array<String>.new(1), extra: Array<String>.new(0), minimum: -1.0, maximum: -1.0, rendered: String.new("") };
    }

    # File::image($allowSvg): a file rule that starts with "image" (or
    # "image:allow_svg").
    frame imageFile(allowSvg: bool) ret FileRule {
        local rule: FileRule = Rule.file();
        if (allowSvg) {
            rule.head.push(String.new("image:allow_svg"));
        } else {
            rule.head.push(String.new("image"));
        }
        return rule;
    }

    # Rule::dimensions(): "dimensions:" with the constraints in the order
    # they were set.
    frame dimensions() ret DimensionsRule {
        return DimensionsRule { constraints: Array<String>.new(4), rendered: String.new("") };
    }

    # Rule::anyOf($rules): passes when the value passes any alternative.
    # Add alternatives with `rules` and `fields`, then the rule with
    # Validator.ruleAnyOf.
    frame anyOf() ret AnyOf {
        return AnyOf { encoded: Array<String>.new(4) };
    }
}

# Illuminate\Validation\Rules\Enum. Strings are copied.
struct EnumRule {
    enumType: String,
    cases: Array<String>,
    onlyCases: Array<String>,
    exceptCases: Array<String>,

    frame destroy(this: *EnumRule) {
        this.enumType.destroy();
        releaseRuleStrings(&this.cases);
        releaseRuleStrings(&this.onlyCases);
        releaseRuleStrings(&this.exceptCases);
    }

    # only($values): accept just these cases (none listed accepts all).
    frame only(this: *EnumRule, values: *Array<string>) ret *EnumRule {
        loop (local i: int = 0; i < values.len(); i = i + 1) {
            this.onlyCases.push(String.new(values.get(i)));
        }
        return this;
    }

    # except($values): reject these cases.
    frame except(this: *EnumRule, values: *Array<string>) ret *EnumRule {
        loop (local i: int = 0; i < values.len(); i = i + 1) {
            this.exceptCases.push(String.new(values.get(i)));
        }
        return this;
    }

    # isDesirable(): a case that `only` (when set) lists and `except` does
    # not.
    frame accepts(this: *EnumRule, name: string) ret bool {
        if (!ruleListHas(&this.cases, name) || ruleListHas(&this.exceptCases, name)) {
            return false;
        }
        return (this.onlyCases.len() == 0) || ruleListHas(&this.onlyCases, name);
    }
}

# Illuminate\Validation\Rules\AnyOf. Each alternative is stored as
# "S", rules (rules for the value itself) or "K", count, then count pairs
# of field and rules (rules for the fields of an object value).
struct AnyOf {
    encoded: Array<String>,

    frame destroy(this: *AnyOf) {
        releaseRuleStrings(&this.encoded);
    }

    # An alternative of "|"-separated rules for the value.
    frame rules(this: *AnyOf, text: string) ret *AnyOf {
        this.encoded.push(String.new("S"));
        this.encoded.push(String.new(text));
        return this;
    }

    # An alternative of rules keyed by field, as [field, rules, ...], for
    # values that are objects.
    frame fields(this: *AnyOf, pairs: *Array<string>) ret *AnyOf {
        if ((pairs.len() % 2) != 0) {
            throw "AnyOf.fields expects field and rules pairs.";
        }
        local count: StringBuilder = StringBuilder.new(8);
        local owner: *StringBuilder = &count;
        defer owner.destroy();
        count.appendInt(pairs.len() / 2);
        this.encoded.push(String.new("K"));
        this.encoded.push(String.new(count.toString()));
        loop (local i: int = 0; i < pairs.len(); i = i + 1) {
            this.encoded.push(String.new(pairs.get(i)));
        }
        return this;
    }
}

frame releaseRuleStrings(values: *Array<String>) {
    loop (local i: int = 0; i < values.len(); i = i + 1) {
        values.getRef(i).destroy();
    }
    values.destroy();
}

frame ruleListHas(values: *Array<String>, name: string) ret bool {
    loop (local i: int = 0; i < values.len(); i = i + 1) {
        if (strcmp(values.getRef(i).data, name) == 0) {
            return true;
        }
    }
    return false;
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

# Illuminate\Validation\Rules\File: "file", mimetypes and mimes from
# types(), extensions, the size rule (min, max, between or size, in
# kilobytes), then any rules added with rules().
struct FileRule {
    typeList: Array<String>,
    extensionList: Array<String>,
    head: Array<String>,
    extra: Array<String>,
    minimum: double,
    maximum: double,
    rendered: String,

    frame destroy(this: *FileRule) {
        releaseRuleStrings(&this.typeList);
        releaseRuleStrings(&this.extensionList);
        releaseRuleStrings(&this.head);
        releaseRuleStrings(&this.extra);
        this.rendered.destroy();
    }

    # types($mimetypes): entries with "/" become mimetypes, others mimes.
    frame types(this: *FileRule, values: *Array<string>) ret *FileRule {
        loop (local i: int = 0; i < values.len(); i = i + 1) {
            this.typeList.push(String.new(values.get(i)));
        }
        return this;
    }

    # extensions($extensions), lowercased.
    frame extensions(this: *FileRule, values: *Array<string>) ret *FileRule {
        loop (local i: int = 0; i < values.len(); i = i + 1) {
            local lowered: StringBuilder = StringBuilder.new(16);
            local text: string = values.get(i);
            loop (local k: int = 0; text[k] != 0; k = k + 1) {
                local ch: char = text[k];
                if ((ch >= 'A') && (ch <= 'Z')) {
                    ch = cast<char>(ch + 32);
                }
                lowered.appendChar(ch);
            }
            this.extensionList.push(String.new(lowered.toString()));
            lowered.destroy();
        }
        return this;
    }

    frame min(this: *FileRule, kilobytes: double) ret *FileRule {
        this.minimum = kilobytes;
        return this;
    }

    frame max(this: *FileRule, kilobytes: double) ret *FileRule {
        this.maximum = kilobytes;
        return this;
    }

    frame between(this: *FileRule, minimum: double, maximum: double) ret *FileRule {
        this.minimum = minimum;
        this.maximum = maximum;
        return this;
    }

    # size($size): exactly this many kilobytes.
    frame exactly(this: *FileRule, kilobytes: double) ret *FileRule {
        this.minimum = kilobytes;
        this.maximum = kilobytes;
        return this;
    }

    # min('1mb'), max('10mb') and the like: "kb", "mb", "gb" and "tb"
    # suffixes in powers of 1000, rounded. Other text throws.
    frame minSize(this: *FileRule, size: string) ret *FileRule {
        this.minimum = fileKilobytes(size);
        return this;
    }

    frame maxSize(this: *FileRule, size: string) ret *FileRule {
        this.maximum = fileKilobytes(size);
        return this;
    }

    # dimensions(Rule::dimensions()...): adds its rule text.
    frame dimensions(this: *FileRule, rule: *DimensionsRule) ret *FileRule {
        this.extra.push(String.new(rule.toString()));
        return this;
    }

    # rules($rules): more "|"-separated rules, appended last.
    frame rules(this: *FileRule, text: string) ret *FileRule {
        this.extra.push(String.new(text));
        return this;
    }

    # The rules joined with "|". Borrowed until the rule changes or is
    # destroyed.
    frame toString(this: *FileRule) ret string {
        local text: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append("file");
        local mimetypes: StringBuilder = StringBuilder.new(32);
        local mimetypesOwner: *StringBuilder = &mimetypes;
        defer mimetypesOwner.destroy();
        local mimes: StringBuilder = StringBuilder.new(32);
        local mimesOwner: *StringBuilder = &mimes;
        defer mimesOwner.destroy();
        loop (local i: int = 0; i < this.typeList.len(); i = i + 1) {
            local value: string = this.typeList.getRef(i).data;
            local slash: bool = false;
            loop (local k: int = 0; value[k] != 0; k = k + 1) {
                if (value[k] == '/') {
                    slash = true;
                }
            }
            local target: *StringBuilder = &mimes;
            if (slash) {
                target = &mimetypes;
            }
            if (target.len() > 0) {
                target.appendChar(',');
            }
            target.append(value);
        }
        if (mimetypes.len() > 0) {
            text.append("|mimetypes:");
            text.append(mimetypes.toString());
        }
        if (mimes.len() > 0) {
            text.append("|mimes:");
            text.append(mimes.toString());
        }
        if (this.extensionList.len() > 0) {
            text.append("|extensions:");
            loop (local i: int = 0; i < this.extensionList.len(); i = i + 1) {
                if (i > 0) {
                    text.appendChar(',');
                }
                text.append(this.extensionList.getRef(i).data);
            }
        }
        local hasMinimum: bool = this.minimum >= 0.0;
        local hasMaximum: bool = this.maximum >= 0.0;
        if (hasMinimum && !hasMaximum) {
            text.append("|min:");
            phpAppendFloat(&text, this.minimum);
        } else if (hasMaximum && !hasMinimum) {
            text.append("|max:");
            phpAppendFloat(&text, this.maximum);
        } else if (hasMinimum && (this.minimum != this.maximum)) {
            text.append("|between:");
            phpAppendFloat(&text, this.minimum);
            text.appendChar(',');
            phpAppendFloat(&text, this.maximum);
        } else if (hasMinimum) {
            text.append("|size:");
            phpAppendFloat(&text, this.minimum);
        }
        loop (local i: int = 0; i < this.head.len(); i = i + 1) {
            text.appendChar('|');
            text.append(this.head.getRef(i).data);
        }
        loop (local i: int = 0; i < this.extra.len(); i = i + 1) {
            text.appendChar('|');
            text.append(this.extra.getRef(i).data);
        }
        this.rendered.destroy();
        this.rendered = String.new(text.toString());
        return this.rendered.data;
    }
}

# File::toKilobytes(): a number with a kb, mb, gb or tb suffix.
frame fileKilobytes(size: string) ret double {
    local lowered: StringBuilder = StringBuilder.new(16);
    local owner: *StringBuilder = &lowered;
    defer owner.destroy();
    local start: int = 0;
    loop ((size[start] == ' ') || (size[start] == '\t') || (size[start] == '\n')) {
        start = start + 1;
    }
    loop (local i: int = start; size[i] != 0; i = i + 1) {
        local ch: char = size[i];
        if ((ch >= 'A') && (ch <= 'Z')) {
            ch = cast<char>(ch + 32);
        }
        lowered.appendChar(ch);
    }
    loop ((lowered.len() > 0) && ((lowered.toString()[lowered.len() - 1] == ' ') || (lowered.toString()[lowered.len() - 1] == '\t') || (lowered.toString()[lowered.len() - 1] == '\n'))) {
        lowered.truncate(lowered.len() - 1);
    }
    local text: string = lowered.toString();
    local length: int = lowered.len();
    local factor: double = 0.0;
    if (length >= 2) {
        local suffix: string = &text[length - 2];
        if (strcmp(suffix, "kb") == 0) {
            factor = 1.0;
        } else if (strcmp(suffix, "mb") == 0) {
            factor = 1000.0;
        } else if (strcmp(suffix, "gb") == 0) {
            factor = 1000000.0;
        } else if (strcmp(suffix, "tb") == 0) {
            factor = 1000000000.0;
        }
    }
    if (factor == 0.0) {
        throw "Invalid file size suffix.";
    }
    local value: double = phpNumberText(text) * factor;
    local rounded: double = cast<double>(cast<long>(value + 0.5));
    if (value < 0.0) {
        rounded = cast<double>(cast<long>(value - 0.5));
    }
    return rounded;
}

# Illuminate\Validation\Rules\Dimensions.
struct DimensionsRule {
    constraints: Array<String>,
    rendered: String,

    frame destroy(this: *DimensionsRule) {
        releaseRuleStrings(&this.constraints);
        this.rendered.destroy();
    }

    # Sets `key` to `value`, replacing an earlier setting in place.
    frame put(this: *DimensionsRule, key: string, value: double) ret *DimensionsRule {
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append(key);
        text.appendChar('=');
        phpAppendFloat(&text, value);
        local length: long = 0;
        loop (key[length] != 0) {
            length = length + 1;
        }
        loop (local i: int = 0; i < this.constraints.len(); i = i + 1) {
            local existing: string = this.constraints.getRef(i).data;
            if ((strncmp(existing, key, length) == 0) && (existing[length] == '=')) {
                this.constraints.getRef(i).destroy();
                *this.constraints.getRef(i) = String.new(text.toString());
                return this;
            }
        }
        this.constraints.push(String.new(text.toString()));
        return this;
    }

    frame width(this: *DimensionsRule, value: double) ret *DimensionsRule {
        return this.put("width", value);
    }

    frame height(this: *DimensionsRule, value: double) ret *DimensionsRule {
        return this.put("height", value);
    }

    frame minWidth(this: *DimensionsRule, value: double) ret *DimensionsRule {
        return this.put("min_width", value);
    }

    frame minHeight(this: *DimensionsRule, value: double) ret *DimensionsRule {
        return this.put("min_height", value);
    }

    frame maxWidth(this: *DimensionsRule, value: double) ret *DimensionsRule {
        return this.put("max_width", value);
    }

    frame maxHeight(this: *DimensionsRule, value: double) ret *DimensionsRule {
        return this.put("max_height", value);
    }

    frame ratio(this: *DimensionsRule, value: double) ret *DimensionsRule {
        return this.put("ratio", value);
    }

    frame minRatio(this: *DimensionsRule, value: double) ret *DimensionsRule {
        return this.put("min_ratio", value);
    }

    frame maxRatio(this: *DimensionsRule, value: double) ret *DimensionsRule {
        return this.put("max_ratio", value);
    }

    # ratioBetween($min, $max): min_ratio and max_ratio.
    frame ratioBetween(this: *DimensionsRule, minimum: double, maximum: double) ret *DimensionsRule {
        this.put("min_ratio", minimum);
        return this.put("max_ratio", maximum);
    }

    # __toString(). Borrowed until the rule changes or is destroyed.
    frame toString(this: *DimensionsRule) ret string {
        local text: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append("dimensions:");
        loop (local i: int = 0; i < this.constraints.len(); i = i + 1) {
            if (i > 0) {
                text.appendChar(',');
            }
            text.append(this.constraints.getRef(i).data);
        }
        this.rendered.destroy();
        this.rendered = String.new(text.toString());
        return this.rendered.data;
    }
}
