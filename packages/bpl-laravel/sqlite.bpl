import [SQLite], [Statement] from "bpl-sqlite";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp from "std/c.bpl";

export [SqlValue];
export [SqlRow];
export [ModelQuery];
export [ModelPage];
export [ModelCollection];

enum SqlValue {
    Integer(long),
    Real(double),
    Text(string),
    Null,
}

# Column/value pairs for insert and update. Column names and text values are
# borrowed until the statement runs.
struct SqlRow {
    columns: Array<string>,
    values: Array<SqlValue>,

    frame new() ret SqlRow {
        return SqlRow { columns: Array<string>.new(4), values: Array<SqlValue>.new(4) };
    }

    frame destroy(this: *SqlRow) {
        this.columns.destroy();
        this.values.destroy();
    }

    frame set(this: *SqlRow, column: string, value: SqlValue) ret *SqlRow {
        if (column == nullptr) {
            throw "Invalid SQL identifier";
        }
        loop (local i: int = 0; i < this.columns.len(); i = i + 1) {
            if (strcmp(this.columns.get(i), column) == 0) {
                this.values.set(i, value);
                return this;
            }
        }
        this.columns.push(column);
        this.values.push(value);
        return this;
    }
}

# A filter joined to the previous one with AND or OR, in the order written.
# `operator` is a fixed SQL fragment chosen from an allowlist.
struct Predicate {
    disjunction: bool,
    column: string,
    operator: string,
    value: SqlValue,
    values: *Array<SqlValue>,
    arity: int,
}

struct Ordering {
    column: string,
    descending: bool,
}

frame identifierChar(ch: char) ret bool {
    return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '_');
}

# A projection contains comma-separated identifiers. All identifiers are
# checked and quoted so keywords work as column names.
frame appendIdentifiers(out: *StringBuilder, names: string, list: bool, prefix: string) {
    if (names == nullptr) {
        throw "Missing SQL identifier";
    }
    local i: int = 0;
    loop {
        out.append(prefix);
        out.appendChar('"');
        local start: int = i;
        loop (identifierChar(names[i])) {
            out.appendChar(names[i]);
            i = i + 1;
        }
        if (i == start) {
            throw "Invalid SQL identifier";
        }
        out.appendChar('"');
        if (names[i] == 0) {
            return;
        }
        if (!list || (names[i] != ',')) {
            throw "Invalid SQL identifier";
        }
        out.appendChar(',');
        i = i + 1;
    }
}

frame bindValue(statement: *Statement, index: int, value: SqlValue) {
    match (value) {
        SqlValue.Integer(number) => statement.bindInt(index, number),
        SqlValue.Real(number) => statement.bindReal(index, number),
        SqlValue.Text(text) => statement.bindText(index, text),
        SqlValue.Null => statement.bindNull(index),
    };
}

frame isNull(value: SqlValue) ret bool {
    return match (value) {
        SqlValue.Null => true,
        _ => false,
    };
}

# Maps a Laravel comparison operator to its SQL fragment. A null value turns
# equality into IS NULL and inequality into IS NOT NULL, as in Laravel.
frame comparison(operator: string, value: SqlValue) ret string {
    if (operator == nullptr) {
        throw "Invalid query operator";
    }
    local equality: bool = strcmp(operator, "=") == 0;
    local inequality: bool = (strcmp(operator, "!=") == 0) || (strcmp(operator, "<>") == 0);
    if (isNull(value)) {
        if (equality) {
            return " IS NULL";
        }
        if (inequality) {
            return " IS NOT NULL";
        }
        throw "Only = and != can compare with null";
    }
    if (equality) {
        return " = ?";
    }
    if (inequality) {
        return " != ?";
    }
    if (strcmp(operator, "<") == 0) {
        return " < ?";
    }
    if (strcmp(operator, "<=") == 0) {
        return " <= ?";
    }
    if (strcmp(operator, ">") == 0) {
        return " > ?";
    }
    if (strcmp(operator, ">=") == 0) {
        return " >= ?";
    }
    if (strcmp(operator, "like") == 0) {
        return " LIKE ?";
    }
    if (strcmp(operator, "not like") == 0) {
        return " NOT LIKE ?";
    }
    throw "Invalid query operator";
}

struct ModelPage<T> {
    items: Array<T>,
    page: int,
    perPage: int,
    hasMore: bool,
    # Matching rows and the last page number for paginate(); -1 for
    # simplePaginate(), which does not count rows.
    total: long,
    lastPage: int,
    release: Func<void>(*T),

    frame destroy(this: *ModelPage<T>) {
        loop (local i: int = 0; i < this.items.len(); i = i + 1) {
            this.release(this.items.getRef(i));
        }
        this.items.destroy();
    }
}

# Models returned by get(). Destroying the collection releases every model.
struct ModelCollection<T> {
    items: Array<T>,
    release: Func<void>(*T),

    frame destroy(this: *ModelCollection<T>) {
        loop (local i: int = 0; i < this.items.len(); i = i + 1) {
            this.release(this.items.getRef(i));
        }
        this.items.destroy();
    }

    frame len(this: *ModelCollection<T>) ret int {
        return this.items.len();
    }

    frame getRef(this: *ModelCollection<T>, index: int) ret *T {
        return this.items.getRef(index);
    }
}

# Query identifiers, text values and whereIn lists are borrowed until
# execution. The decoder transfers an independent model to the caller (or to
# its owning page or collection).
struct ModelQuery<T> {
    database: *SQLite,
    table: string,
    projection: string,
    decode: Func<T>(*Statement),
    release: Func<void>(*T),
    predicates: Array<Predicate>,
    orders: Array<Ordering>,
    limitCount: long,
    offsetCount: long,

    frame new(database: *SQLite, table: string, projection: string, decode: Func<T>(*Statement), release: Func<void>(*T)) ret ModelQuery<T> {
        return ModelQuery<T> { database: database, table: table, projection: projection, decode: decode, release: release, predicates: Array<Predicate>.new(0), orders: Array<Ordering>.new(0), limitCount: -1, offsetCount: 0 };
    }

    frame destroy(this: *ModelQuery<T>) {
        this.predicates.destroy();
        this.orders.destroy();
    }

    frame addPredicate(this: *ModelQuery<T>, disjunction: bool, column: string, operator: string, value: SqlValue, values: *Array<SqlValue>, arity: int) ret *ModelQuery<T> {
        if (column == nullptr) {
            throw "Missing SQL identifier";
        }
        this.predicates.push(Predicate { disjunction: disjunction, column: column, operator: operator, value: value, values: values, arity: arity });
        return this;
    }

    # Equality filter; SqlValue.Null matches SQL NULL.
    frame where(this: *ModelQuery<T>, column: string, value: SqlValue) ret *ModelQuery<T> {
        return this.addPredicate(false, column, " IS ?", value, nullptr, 1);
    }

    # Comparison filter with =, !=, <>, <, <=, >, >=, like or not like.
    frame where(this: *ModelQuery<T>, column: string, operator: string, value: SqlValue) ret *ModelQuery<T> {
        local sql: string = comparison(operator, value);
        local arity: int = 1;
        if (isNull(value)) {
            arity = 0;
        }
        return this.addPredicate(false, column, sql, value, nullptr, arity);
    }

    frame orWhere(this: *ModelQuery<T>, column: string, value: SqlValue) ret *ModelQuery<T> {
        return this.addPredicate(true, column, " IS ?", value, nullptr, 1);
    }

    frame orWhere(this: *ModelQuery<T>, column: string, operator: string, value: SqlValue) ret *ModelQuery<T> {
        local sql: string = comparison(operator, value);
        local arity: int = 1;
        if (isNull(value)) {
            arity = 0;
        }
        return this.addPredicate(true, column, sql, value, nullptr, arity);
    }

    frame whereNull(this: *ModelQuery<T>, column: string) ret *ModelQuery<T> {
        return this.addPredicate(false, column, " IS NULL", SqlValue.Null, nullptr, 0);
    }

    frame whereNotNull(this: *ModelQuery<T>, column: string) ret *ModelQuery<T> {
        return this.addPredicate(false, column, " IS NOT NULL", SqlValue.Null, nullptr, 0);
    }

    # The list is borrowed until execution. An empty list matches no rows for
    # whereIn and every row for whereNotIn.
    frame whereIn(this: *ModelQuery<T>, column: string, values: *Array<SqlValue>) ret *ModelQuery<T> {
        if (values == nullptr) {
            throw "Missing whereIn values";
        }
        return this.addPredicate(false, column, " IN ", SqlValue.Null, values, -1);
    }

    frame whereNotIn(this: *ModelQuery<T>, column: string, values: *Array<SqlValue>) ret *ModelQuery<T> {
        if (values == nullptr) {
            throw "Missing whereIn values";
        }
        return this.addPredicate(false, column, " NOT IN ", SqlValue.Null, values, -1);
    }

    # Adds an order key; repeated calls sort by each key in turn.
    frame orderBy(this: *ModelQuery<T>, column: string, descending: bool) ret *ModelQuery<T> {
        if (column == nullptr) {
            throw "Missing order column";
        }
        this.orders.push(Ordering { column: column, descending: descending });
        return this;
    }

    frame latest(this: *ModelQuery<T>, column: string) ret *ModelQuery<T> {
        return this.orderBy(column, true);
    }

    frame oldest(this: *ModelQuery<T>, column: string) ret *ModelQuery<T> {
        return this.orderBy(column, false);
    }

    frame limit(this: *ModelQuery<T>, count: long) ret *ModelQuery<T> {
        if (count < 0) {
            throw "Query limit must not be negative";
        }
        this.limitCount = count;
        return this;
    }

    frame offset(this: *ModelQuery<T>, count: long) ret *ModelQuery<T> {
        if (count < 0) {
            throw "Query offset must not be negative";
        }
        this.offsetCount = count;
        return this;
    }

    frame take(this: *ModelQuery<T>, count: long) ret *ModelQuery<T> {
        return this.limit(count);
    }

    frame skip(this: *ModelQuery<T>, count: long) ret *ModelQuery<T> {
        return this.offset(count);
    }

    frame appendWhere(this: *ModelQuery<T>, sql: *StringBuilder, prefix: string) {
        loop (local i: int = 0; i < this.predicates.len(); i = i + 1) {
            local predicate: *Predicate = this.predicates.getRef(i);
            if (i == 0) {
                sql.append(" WHERE ");
            } else if (predicate.disjunction) {
                sql.append(" OR ");
            } else {
                sql.append(" AND ");
            }
            if (predicate.arity >= 0) {
                appendIdentifiers(sql, predicate.column, false, prefix);
                sql.append(predicate.operator);
                continue;
            }
            local count: int = predicate.values.len();
            if (count == 0) {
                # Validate the column even though the list is empty.
                local ignored: StringBuilder = StringBuilder.new(32);
                appendIdentifiers(&ignored, predicate.column, false, "");
                ignored.destroy();
                if (strcmp(predicate.operator, " IN ") == 0) {
                    sql.append("0 = 1");
                } else {
                    sql.append("1 = 1");
                }
                continue;
            }
            appendIdentifiers(sql, predicate.column, false, prefix);
            sql.append(predicate.operator);
            sql.appendChar('(');
            loop (local j: int = 0; j < count; j = j + 1) {
                if (j > 0) {
                    sql.appendChar(',');
                }
                sql.appendChar('?');
            }
            sql.appendChar(')');
        }
    }

    # Binds filter parameters starting at index 1 and returns the next index.
    frame bindWhere(this: *ModelQuery<T>, statement: *Statement, first: int) ret int {
        local index: int = first;
        loop (local i: int = 0; i < this.predicates.len(); i = i + 1) {
            local predicate: *Predicate = this.predicates.getRef(i);
            if (predicate.arity == 1) {
                bindValue(statement, index, predicate.value);
                index = index + 1;
            } else if (predicate.arity < 0) {
                loop (local j: int = 0; j < predicate.values.len(); j = j + 1) {
                    bindValue(statement, index, predicate.values.get(j));
                    index = index + 1;
                }
            }
        }
        return index;
    }

    frame appendOrders(this: *ModelQuery<T>, sql: *StringBuilder) {
        loop (local i: int = 0; i < this.orders.len(); i = i + 1) {
            if (i == 0) {
                sql.append(" ORDER BY ");
            } else {
                sql.append(", ");
            }
            local order: Ordering = this.orders.get(i);
            appendIdentifiers(sql, order.column, false, "source.");
            if (order.descending) {
                sql.append(" DESC");
            }
        }
    }

    # Prepares a statement and binds filters plus any trailing integers.
    frame prepareWith(this: *ModelQuery<T>, sql: *StringBuilder, trailing: int, first: long, second: long) ret Statement {
        local statement: Statement = this.database.prepare(sql.toString());
        try {
            local next: int = this.bindWhere(&statement, 1);
            if (trailing > 0) {
                statement.bindInt(next, first);
            }
            if (trailing > 1) {
                statement.bindInt(next + 1, second);
            }
        } catch {
            statement.close();
            throw "Cannot bind model query parameters";
        }
        return statement;
    }

    frame appendSource(this: *ModelQuery<T>, sql: *StringBuilder) {
        sql.append(" FROM ");
        appendIdentifiers(sql, this.table, false, "");
        sql.append(" AS source");
        this.appendWhere(sql, "source.");
    }

    frame prepare(this: *ModelQuery<T>, limit: long, offset: long) ret Statement {
        local sql: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("SELECT ");
        appendIdentifiers(&sql, this.projection, true, "source.");
        this.appendSource(&sql);
        this.appendOrders(&sql);
        sql.append(" LIMIT ? OFFSET ?");
        return this.prepareWith(&sql, 2, limit, offset);
    }

    frame first(this: *ModelQuery<T>) ret Option<T> {
        local statement: Statement = this.prepare(1, this.offsetCount);
        local owner: *Statement = &statement;
        defer owner.close();
        if (!statement.step()) {
            return Option<T>.None;
        }
        return Option<T>.Some(this.decode(&statement));
    }

    # Decodes rows into `items`, reserving before each decode so a row that
    # owns storage can be added without a subsequent allocation.
    frame collect(this: *ModelQuery<T>, statement: *Statement, items: *Array<T>, maximum: long) ret bool {
        loop (statement.step()) {
            if (cast<long>(items.len()) == maximum) {
                return true;
            }
            if (items.len() == items.capacity) {
                local capacity: long = (cast<long>(items.capacity) * 2) + 1;
                if ((maximum >= 0) && (capacity > maximum)) {
                    capacity = maximum;
                }
                items.reserve(cast<int>(capacity));
            }
            items.push(this.decode(statement));
        }
        return false;
    }

    # Every matching model, honoring limit and offset.
    frame get(this: *ModelQuery<T>) ret ModelCollection<T> {
        local statement: Statement = this.prepare(this.limitCount, this.offsetCount);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        local result: ModelCollection<T> = ModelCollection<T> { items: Array<T>.new(0), release: this.release };
        local owner: *ModelCollection<T> = &result;
        local returned: bool = false;
        local completed: *bool = &returned;
        defer {
            if (!completed[0]) {
                owner.destroy();
            }
        }
        this.collect(&statement, &result.items, -1);
        returned = true;
        return result;
    }

    # Counts matching rows, ignoring order, limit and offset.
    frame count(this: *ModelQuery<T>) ret long {
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("SELECT COUNT(*)");
        this.appendSource(&sql);
        local statement: Statement = this.prepareWith(&sql, 0, 0, 0);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        statement.step();
        return statement.integer(0);
    }

    frame exists(this: *ModelQuery<T>) ret bool {
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("SELECT EXISTS(SELECT 1");
        this.appendSource(&sql);
        sql.appendChar(')');
        local statement: Statement = this.prepareWith(&sql, 0, 0, 0);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        statement.step();
        return statement.integer(0) != 0;
    }

    frame pageOf(this: *ModelQuery<T>, page: int, perPage: int, extra: long) ret ModelPage<T> {
        if ((page < 1) || (perPage < 1)) {
            throw "Page and page size must be positive";
        }
        if (this.orders.len() == 0) {
            throw "Pagination requires an order column";
        }
        local offset: long = cast<long>(page - 1) * cast<long>(perPage);
        local statement: Statement = this.prepare(cast<long>(perPage) + extra, offset);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        local result: ModelPage<T> = ModelPage<T> { items: Array<T>.new(0), page: page, perPage: perPage, hasMore: false, total: -1, lastPage: -1, release: this.release };
        local owner: *ModelPage<T> = &result;
        local returned: bool = false;
        local completed: *bool = &returned;
        defer {
            if (!completed[0]) {
                owner.destroy();
            }
        }
        result.hasMore = this.collect(&statement, &result.items, cast<long>(perPage));
        returned = true;
        return result;
    }

    # Reads one extra row in the same statement to determine `hasMore`.
    frame simplePaginate(this: *ModelQuery<T>, page: int, perPage: int) ret ModelPage<T> {
        return this.pageOf(page, perPage, 1);
    }

    # Counts the matching rows first, then sets `total` and `lastPage`.
    frame paginate(this: *ModelQuery<T>, page: int, perPage: int) ret ModelPage<T> {
        if ((page < 1) || (perPage < 1)) {
            throw "Page and page size must be positive";
        }
        local total: long = this.count();
        local result: ModelPage<T> = this.pageOf(page, perPage, 0);
        result.total = total;
        local last: long = ((total + cast<long>(perPage)) - 1) / cast<long>(perPage);
        if (last < 1) {
            last = 1;
        }
        if (last > 2147483647) {
            last = 2147483647;
        }
        result.lastPage = cast<int>(last);
        result.hasMore = (cast<long>(page) * cast<long>(perPage)) < total;
        return result;
    }

    frame rejectWriteModifiers(this: *ModelQuery<T>) {
        if ((this.orders.len() > 0) || (this.limitCount >= 0) || (this.offsetCount > 0)) {
            throw "Updates and deletes do not support order, limit, or offset";
        }
    }

    # Inserts a row and returns its rowid. Filters do not apply to inserts.
    frame insert(this: *ModelQuery<T>, row: *SqlRow) ret long {
        if ((row == nullptr) || (row.columns.len() == 0)) {
            throw "Insert requires at least one column";
        }
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("INSERT INTO ");
        appendIdentifiers(&sql, this.table, false, "");
        sql.append(" (");
        loop (local i: int = 0; i < row.columns.len(); i = i + 1) {
            if (i > 0) {
                sql.appendChar(',');
            }
            appendIdentifiers(&sql, row.columns.get(i), false, "");
        }
        sql.append(") VALUES (");
        loop (local i: int = 0; i < row.columns.len(); i = i + 1) {
            if (i > 0) {
                sql.appendChar(',');
            }
            sql.appendChar('?');
        }
        sql.appendChar(')');
        local statement: Statement = this.database.prepare(sql.toString());
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        loop (local i: int = 0; i < row.values.len(); i = i + 1) {
            bindValue(&statement, i + 1, row.values.get(i));
        }
        statement.step();
        return this.database.lastInsertId();
    }

    # Updates the matching rows and returns how many changed.
    frame update(this: *ModelQuery<T>, row: *SqlRow) ret int {
        if ((row == nullptr) || (row.columns.len() == 0)) {
            throw "Update requires at least one column";
        }
        this.rejectWriteModifiers();
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("UPDATE ");
        appendIdentifiers(&sql, this.table, false, "");
        sql.append(" SET ");
        loop (local i: int = 0; i < row.columns.len(); i = i + 1) {
            if (i > 0) {
                sql.appendChar(',');
            }
            appendIdentifiers(&sql, row.columns.get(i), false, "");
            sql.append(" = ?");
        }
        this.appendWhere(&sql, "");
        local statement: Statement = this.database.prepare(sql.toString());
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        loop (local i: int = 0; i < row.values.len(); i = i + 1) {
            bindValue(&statement, i + 1, row.values.get(i));
        }
        this.bindWhere(&statement, row.values.len() + 1);
        statement.step();
        return this.database.changes();
    }

    # Deletes the matching rows and returns how many were removed. Without
    # filters it deletes every row, like Laravel's query builder.
    frame delete(this: *ModelQuery<T>) ret int {
        this.rejectWriteModifiers();
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("DELETE FROM ");
        appendIdentifiers(&sql, this.table, false, "");
        this.appendWhere(&sql, "");
        local statement: Statement = this.prepareWith(&sql, 0, 0, 0);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        statement.step();
        return this.database.changes();
    }
}
