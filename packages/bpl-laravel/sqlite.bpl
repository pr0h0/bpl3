import [SQLite], [Statement] from "bpl-sqlite";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [StringBuilder] from "std/string_builder.bpl";

export [SqlValue];
export [ModelQuery];
export [ModelPage];

enum SqlValue {
    Integer(long),
    Real(double),
    Text(string),
    Null,
}

struct Predicate {
    column: string,
    value: SqlValue,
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

struct ModelPage<T> {
    items: Array<T>,
    page: int,
    perPage: int,
    hasMore: bool,
    release: Func<void>(*T),

    frame destroy(this: *ModelPage<T>) {
        loop (local i: int = 0; i < this.items.len(); i = i + 1) {
            this.release(this.items.getRef(i));
        }
        this.items.destroy();
    }
}

# Query identifiers and text values are borrowed until execution. The decoder
# transfers an independent model to the caller (or to its owning page).
struct ModelQuery<T> {
    database: *SQLite,
    table: string,
    projection: string,
    decode: Func<T>(*Statement),
    release: Func<void>(*T),
    predicates: Array<Predicate>,
    orderColumn: string,
    descending: bool,

    frame new(database: *SQLite, table: string, projection: string, decode: Func<T>(*Statement), release: Func<void>(*T)) ret ModelQuery<T> {
        return ModelQuery<T> { database: database, table: table, projection: projection, decode: decode, release: release, predicates: Array<Predicate>.new(0), orderColumn: nullptr, descending: false };
    }

    frame destroy(this: *ModelQuery<T>) {
        this.predicates.destroy();
    }

    frame where(this: *ModelQuery<T>, column: string, value: SqlValue) ret *ModelQuery<T> {
        this.predicates.push(Predicate { column: column, value: value });
        return this;
    }

    frame orderBy(this: *ModelQuery<T>, column: string, descending: bool) ret *ModelQuery<T> {
        if (column == nullptr) {
            throw "Missing order column";
        }
        this.orderColumn = column;
        this.descending = descending;
        return this;
    }

    frame prepare(this: *ModelQuery<T>, limit: long, offset: long) ret Statement {
        local sql: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("SELECT ");
        appendIdentifiers(&sql, this.projection, true, "source.");
        sql.append(" FROM ");
        appendIdentifiers(&sql, this.table, false, "");
        sql.append(" AS source");
        loop (local i: int = 0; i < this.predicates.len(); i = i + 1) {
            if (i == 0) {
                sql.append(" WHERE ");
            } else {
                sql.append(" AND ");
            }
            appendIdentifiers(&sql, this.predicates.get(i).column, false, "source.");
            sql.append(" IS ?");
        }
        if (this.orderColumn != nullptr) {
            sql.append(" ORDER BY ");
            appendIdentifiers(&sql, this.orderColumn, false, "source.");
            if (this.descending) {
                sql.append(" DESC");
            }
        }
        sql.append(" LIMIT ? OFFSET ?");
        local statement: Statement = this.database.prepare(sql.toString());
        try {
            local count: int = this.predicates.len();
            loop (local i: int = 0; i < count; i = i + 1) {
                bindValue(&statement, i + 1, this.predicates.get(i).value);
            }
            statement.bindInt(count + 1, limit).bindInt(count + 2, offset);
        } catch {
            statement.close();
            throw "Cannot bind model query parameters";
        }
        return statement;
    }

    frame first(this: *ModelQuery<T>) ret Option<T> {
        local statement: Statement = this.prepare(1, 0);
        local owner: *Statement = &statement;
        defer owner.close();
        if (!statement.step()) {
            return Option<T>.None;
        }
        return Option<T>.Some(this.decode(&statement));
    }

    frame simplePaginate(this: *ModelQuery<T>, page: int, perPage: int) ret ModelPage<T> {
        if ((page < 1) || (perPage < 1)) {
            throw "Page and page size must be positive";
        }
        if (this.orderColumn == nullptr) {
            throw "Pagination requires an order column";
        }
        local offset: long = cast<long>(page - 1) * cast<long>(perPage);
        local statement: Statement = this.prepare(cast<long>(perPage) + 1, offset);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        local result: ModelPage<T> = ModelPage<T> { items: Array<T>.new(0), page: page, perPage: perPage, hasMore: false, release: this.release };
        local owner: *ModelPage<T> = &result;
        local returned: bool = false;
        local completed: *bool = &returned;
        defer {
            if (!completed[0]) {
                owner.destroy();
            }
        }
        loop (statement.step()) {
            if (result.items.len() == perPage) {
                result.hasMore = true;
                break;
            }
            # Reserve before decoding so a row that owns storage can be added
            # without a subsequent allocation.
            if (result.items.len() == result.items.capacity) {
                local capacity: long = (cast<long>(result.items.capacity) * 2) + 1;
                if (capacity > cast<long>(perPage)) {
                    capacity = cast<long>(perPage);
                }
                result.items.reserve(cast<int>(capacity));
            }
            result.items.push(this.decode(&statement));
        }
        returned = true;
        return result;
    }
}
