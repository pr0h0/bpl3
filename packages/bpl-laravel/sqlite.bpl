import [SQLite], [Statement] from "bpl-sqlite";
import [Array] from "std/array.bpl";
import [DateTime] from "std/date.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp from "std/c.bpl";

extern time(out: *long) ret long;

export [SqlValue];
export [SqlRow];
export [ModelQuery];
export [JoinClause];
export [ModelPage];
export [ModelCollection];
export [Related];
export [HasMany];
export [HasOne];
export [BelongsTo];
export [BelongsToMany];
export [ModelClock];
export [ModelEvents];
export [ModelObserver];

global MODEL_TEST_NOW: long = 0;

# The clock behind model timestamps, as Carbon's: setTestNow(seconds) fixes
# it for tests and setTestNow(0) restores the system clock.
struct ModelClock {
    frame setTestNow(seconds: long) {
        MODEL_TEST_NOW = seconds;
    }

    frame now() ret long {
        if (MODEL_TEST_NOW != 0) {
            return MODEL_TEST_NOW;
        }
        return time(nullptr);
    }

    # freshTimestampString(): "Y-m-d H:i:s" in UTC.
    frame timestamp() ret String {
        local now: DateTime = DateTime.fromTimestamp(ModelClock.now());
        return now.formatPattern("%Y-%m-%d %H:%M:%S");
    }
}

# Soft-delete scopes.
global TRASHED_WITHOUT: int = 0;
global TRASHED_WITH: int = 1;
global TRASHED_ONLY: int = 2;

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

    frame has(this: *SqlRow, column: string) ret bool {
        loop (local i: int = 0; i < this.columns.len(); i = i + 1) {
            if (strcmp(this.columns.get(i), column) == 0) {
                return true;
            }
        }
        return false;
    }

    # A copy that borrows the same names and values.
    frame copy(this: *SqlRow) ret SqlRow {
        local out: SqlRow = SqlRow.new();
        loop (local i: int = 0; i < this.columns.len(); i = i + 1) {
            out.columns.push(this.columns.get(i));
            out.values.push(this.values.get(i));
        }
        return out;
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

# Predicate kinds.
# column operator [?]: `arity` (0 or 1) values are bound.
global PREDICATE_VALUE: int = 0;
# column [NOT] IN (...) over a borrowed list.
global PREDICATE_LIST: int = 1;
# A nested group: `operator` is "(" or "NOT (" up to the matching close.
global PREDICATE_OPEN: int = 2;
global PREDICATE_CLOSE: int = 3;
# column [NOT] BETWEEN value AND upper.
global PREDICATE_BETWEEN: int = 4;
# column operator other.
global PREDICATE_COLUMNS: int = 5;
# [NOT] EXISTS (SELECT 1 FROM other AS related WHERE related.foreign =
# table.column), or column IN (SELECT foreign FROM other WHERE pivot = ?)
# when `pivot` is set.
global PREDICATE_RELATED: int = 6;

# A filter joined to the previous one with AND or OR, in the order written.
# `operator` is a fixed SQL fragment chosen from an allowlist.
struct Predicate {
    kind: int,
    disjunction: bool,
    column: string,
    operator: string,
    value: SqlValue,
    upper: SqlValue,
    values: *Array<SqlValue>,
    arity: int,
    other: string,
    foreign: string,
    pivot: string,
}

frame predicate(kind: int, disjunction: bool, column: string, operator: string) ret Predicate {
    return Predicate { kind: kind, disjunction: disjunction, column: column, operator: operator, value: SqlValue.Null, upper: SqlValue.Null, values: nullptr, arity: 0, other: nullptr, foreign: nullptr, pivot: nullptr };
}

# Operators for comparing two columns.
frame columnOperator(operator: string) ret string {
    local sql: string = comparison(operator, SqlValue.Integer(0));
    if (strcmp(sql, " = ?") == 0) {
        return " = ";
    }
    if (strcmp(sql, " != ?") == 0) {
        return " != ";
    }
    if (strcmp(sql, " < ?") == 0) {
        return " < ";
    }
    if (strcmp(sql, " <= ?") == 0) {
        return " <= ";
    }
    if (strcmp(sql, " > ?") == 0) {
        return " > ";
    }
    if (strcmp(sql, " >= ?") == 0) {
        return " >= ";
    }
    throw "Invalid column comparison operator";
}

struct Ordering {
    column: string,
    descending: bool,
}

# One ON condition: `first operator second` over two columns, or
# `first operator ?` with a bound value when `hasValue` is set.
struct JoinCondition {
    disjunction: bool,
    first: string,
    operator: string,
    second: string,
    value: SqlValue,
    hasValue: bool,
}

# A joined table and its ON conditions, as Laravel's JoinClause. Identifiers
# and text values are borrowed until the query runs.
struct JoinClause {
    kind: string,
    table: string,
    conditions: Array<JoinCondition>,

    frame new(kind: string, table: string) ret JoinClause {
        if (table == nullptr) {
            throw "Missing SQL identifier";
        }
        local checked: StringBuilder = StringBuilder.new(32);
        try {
            appendTable(&checked, table);
        } catch (message: string) {
            checked.destroy();
            throw message;
        }
        checked.destroy();
        return JoinClause { kind: kind, table: table, conditions: Array<JoinCondition>.new(1) };
    }

    frame destroy(this: *JoinClause) {
        this.conditions.destroy();
    }

    frame addColumns(this: *JoinClause, disjunction: bool, first: string, operator: string, second: string) ret *JoinClause {
        if ((first == nullptr) || (second == nullptr)) {
            throw "Missing SQL identifier";
        }
        this.conditions.push(JoinCondition { disjunction: disjunction, first: first, operator: columnOperator(operator), second: second, value: SqlValue.Null, hasValue: false });
        return this;
    }

    # ON first operator second, comparing two columns.
    frame on(this: *JoinClause, first: string, operator: string, second: string) ret *JoinClause {
        return this.addColumns(false, first, operator, second);
    }

    frame orOn(this: *JoinClause, first: string, operator: string, second: string) ret *JoinClause {
        return this.addColumns(true, first, operator, second);
    }

    frame addValue(this: *JoinClause, disjunction: bool, column: string, operator: string, value: SqlValue) ret *JoinClause {
        if (column == nullptr) {
            throw "Missing SQL identifier";
        }
        local sql: string = comparison(operator, value);
        this.conditions.push(JoinCondition { disjunction: disjunction, first: column, operator: sql, second: nullptr, value: value, hasValue: !isNull(value) });
        return this;
    }

    # A condition against a bound value, as $join->where(...). A null value
    # with = or != becomes IS NULL or IS NOT NULL.
    frame where(this: *JoinClause, column: string, operator: string, value: SqlValue) ret *JoinClause {
        return this.addValue(false, column, operator, value);
    }

    frame orWhere(this: *JoinClause, column: string, operator: string, value: SqlValue) ret *JoinClause {
        return this.addValue(true, column, operator, value);
    }

    frame whereNull(this: *JoinClause, column: string) ret *JoinClause {
        return this.addValue(false, column, "=", SqlValue.Null);
    }

    frame whereNotNull(this: *JoinClause, column: string) ret *JoinClause {
        return this.addValue(false, column, "!=", SqlValue.Null);
    }

    frame append(this: *JoinClause, sql: *StringBuilder, prefix: string) {
        sql.appendChar(' ');
        sql.append(this.kind);
        sql.appendChar(' ');
        appendTable(sql, this.table);
        if (strcmp(this.kind, "CROSS JOIN") == 0) {
            return;
        }
        if (this.conditions.len() == 0) {
            throw "Join requires at least one condition";
        }
        sql.append(" ON ");
        loop (local i: int = 0; i < this.conditions.len(); i = i + 1) {
            local condition: *JoinCondition = this.conditions.getRef(i);
            if (i > 0) {
                if (condition.disjunction) {
                    sql.append(" OR ");
                } else {
                    sql.append(" AND ");
                }
            }
            appendIdentifiers(sql, condition.first, false, prefix);
            sql.append(condition.operator);
            if (condition.second != nullptr) {
                appendIdentifiers(sql, condition.second, false, prefix);
            }
        }
    }

    frame bind(this: *JoinClause, statement: *Statement, first: int) ret int {
        local index: int = first;
        loop (local i: int = 0; i < this.conditions.len(); i = i + 1) {
            local condition: *JoinCondition = this.conditions.getRef(i);
            if (condition.hasValue) {
                bindValue(statement, index, condition.value);
                index = index + 1;
            }
        }
        return index;
    }
}

frame identifierChar(ch: char) ret bool {
    return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '_');
}

# A projection contains comma-separated identifiers. All identifiers are
# checked and quoted so keywords work as column names. A qualified
# `table.column` names another table (such as a joined one) and is written
# without `prefix`.
frame appendIdentifiers(out: *StringBuilder, names: string, list: bool, prefix: string) {
    if (names == nullptr) {
        throw "Missing SQL identifier";
    }
    local i: int = 0;
    loop {
        if (!qualifiedAt(names, i)) {
            out.append(prefix);
        }
        i = appendSegment(out, names, i);
        if (names[i] == '.') {
            out.appendChar('.');
            i = appendSegment(out, names, i + 1);
        }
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

# Whether the identifier starting at `start` is qualified with a table.
frame qualifiedAt(names: string, start: int) ret bool {
    local i: int = start;
    loop (identifierChar(names[i])) {
        i = i + 1;
    }
    return names[i] == '.';
}

# Quotes one identifier segment and returns the index after it.
frame appendSegment(out: *StringBuilder, names: string, start: int) ret int {
    local i: int = start;
    out.appendChar('"');
    loop (identifierChar(names[i])) {
        out.appendChar(names[i]);
        i = i + 1;
    }
    if (i == start) {
        throw "Invalid SQL identifier";
    }
    out.appendChar('"');
    return i;
}

# A table reference, optionally aliased as Laravel writes it: "users as u".
frame appendTable(out: *StringBuilder, name: string) {
    if (name == nullptr) {
        throw "Missing SQL identifier";
    }
    local i: int = appendSegment(out, name, 0);
    if (name[i] == 0) {
        return;
    }
    if ((name[i] != ' ') || ((name[i + 1] != 'a') && (name[i + 1] != 'A')) || ((name[i + 2] != 's') && (name[i + 2] != 'S')) || (name[i + 3] != ' ')) {
        throw "Invalid SQL identifier";
    }
    out.append(" AS ");
    i = appendSegment(out, name, i + 4);
    if (name[i] != 0) {
        throw "Invalid SQL identifier";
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

# ---------------------------------------------------------------------------
# Model events
# ---------------------------------------------------------------------------

struct RowListener {
    call: Lambda<bool>(*SqlRow),
}

struct ChangeListener<T> {
    call: Lambda<bool>(*T, *SqlRow),
}

struct ModelListener<T> {
    call: Lambda<bool>(*T),
}

struct ModelHook<T> {
    call: Lambda<void>(*T),
}

# An observer class (php artisan make:observer): extend it, override the
# events you handle and pass the observer to ModelEvents.observe. The
# "-ing" methods return false to cancel, as their listeners do.
#
#     struct NoteObserver: ModelObserver<Note> {
#         frame created(this: *NoteObserver, note: *Note) { ... }
#     }
struct ModelObserver<T> {
    frame retrieved(this: *ModelObserver<T>, _model: *T) {
    }
    frame creating(this: *ModelObserver<T>, _row: *SqlRow) ret bool {
        return true;
    }
    frame created(this: *ModelObserver<T>, _model: *T) {
    }
    frame updating(this: *ModelObserver<T>, _model: *T, _changes: *SqlRow) ret bool {
        return true;
    }
    frame updated(this: *ModelObserver<T>, _model: *T) {
    }
    frame saving(this: *ModelObserver<T>, _row: *SqlRow) ret bool {
        return true;
    }
    frame saved(this: *ModelObserver<T>, _model: *T) {
    }
    frame deleting(this: *ModelObserver<T>, _model: *T) ret bool {
        return true;
    }
    frame deleted(this: *ModelObserver<T>, _model: *T) {
    }
    frame trashed(this: *ModelObserver<T>, _model: *T) {
    }
    frame forceDeleting(this: *ModelObserver<T>, _model: *T) ret bool {
        return true;
    }
    frame forceDeleted(this: *ModelObserver<T>, _model: *T) {
    }
    frame restoring(this: *ModelObserver<T>, _model: *T) ret bool {
        return true;
    }
    frame restored(this: *ModelObserver<T>, _model: *T) {
    }
}

# Eloquent's model events for one model type. Attach them with
# query.withEvents(&events); the model operations (create, updateModel,
# deleteModel, forceDeleteModel, restoreModel) and every hydrated model
# (retrieved) fire them. Query-builder writes (insert, update, delete,
# restore, forceDelete) do not, as mass updates in Laravel do not.
#
# A "-ing" listener returning false cancels the operation, which then
# returns false or 0. creating and saving receive the row being written
# (they may change it; values must outlive the write), updating receives
# the stored model and the changes, and the other listeners receive the
# model as stored afterwards (or before deletion). Listeners are borrowed.
struct ModelEvents<T> {
    creatingHooks: Array<RowListener>,
    savingHooks: Array<RowListener>,
    updatingHooks: Array<ChangeListener<T>>,
    deletingHooks: Array<ModelListener<T>>,
    restoringHooks: Array<ModelListener<T>>,
    forceDeletingHooks: Array<ModelListener<T>>,
    createdHooks: Array<ModelHook<T>>,
    updatedHooks: Array<ModelHook<T>>,
    savedHooks: Array<ModelHook<T>>,
    deletedHooks: Array<ModelHook<T>>,
    trashedHooks: Array<ModelHook<T>>,
    restoredHooks: Array<ModelHook<T>>,
    forceDeletedHooks: Array<ModelHook<T>>,
    retrievedHooks: Array<ModelHook<T>>,
    muted: int,

    frame new() ret ModelEvents<T> {
        return ModelEvents<T> { creatingHooks: Array<RowListener>.new(0), savingHooks: Array<RowListener>.new(0), updatingHooks: Array<ChangeListener<T>>.new(0), deletingHooks: Array<ModelListener<T>>.new(0), restoringHooks: Array<ModelListener<T>>.new(0), forceDeletingHooks: Array<ModelListener<T>>.new(0), createdHooks: Array<ModelHook<T>>.new(0), updatedHooks: Array<ModelHook<T>>.new(0), savedHooks: Array<ModelHook<T>>.new(0), deletedHooks: Array<ModelHook<T>>.new(0), trashedHooks: Array<ModelHook<T>>.new(0), restoredHooks: Array<ModelHook<T>>.new(0), forceDeletedHooks: Array<ModelHook<T>>.new(0), retrievedHooks: Array<ModelHook<T>>.new(0), muted: 0 };
    }

    frame destroy(this: *ModelEvents<T>) {
        this.creatingHooks.destroy();
        this.savingHooks.destroy();
        this.updatingHooks.destroy();
        this.deletingHooks.destroy();
        this.restoringHooks.destroy();
        this.forceDeletingHooks.destroy();
        this.createdHooks.destroy();
        this.updatedHooks.destroy();
        this.savedHooks.destroy();
        this.deletedHooks.destroy();
        this.trashedHooks.destroy();
        this.restoredHooks.destroy();
        this.forceDeletedHooks.destroy();
        this.retrievedHooks.destroy();
    }

    frame creating(this: *ModelEvents<T>, listener: Lambda<bool>(*SqlRow)) ret *ModelEvents<T> {
        this.creatingHooks.push(RowListener { call: listener });
        return this;
    }

    frame saving(this: *ModelEvents<T>, listener: Lambda<bool>(*SqlRow)) ret *ModelEvents<T> {
        this.savingHooks.push(RowListener { call: listener });
        return this;
    }

    frame updating(this: *ModelEvents<T>, listener: Lambda<bool>(*T, *SqlRow)) ret *ModelEvents<T> {
        this.updatingHooks.push(ChangeListener<T> { call: listener });
        return this;
    }

    frame deleting(this: *ModelEvents<T>, listener: Lambda<bool>(*T)) ret *ModelEvents<T> {
        this.deletingHooks.push(ModelListener<T> { call: listener });
        return this;
    }

    frame restoring(this: *ModelEvents<T>, listener: Lambda<bool>(*T)) ret *ModelEvents<T> {
        this.restoringHooks.push(ModelListener<T> { call: listener });
        return this;
    }

    frame forceDeleting(this: *ModelEvents<T>, listener: Lambda<bool>(*T)) ret *ModelEvents<T> {
        this.forceDeletingHooks.push(ModelListener<T> { call: listener });
        return this;
    }

    frame created(this: *ModelEvents<T>, listener: Lambda<void>(*T)) ret *ModelEvents<T> {
        this.createdHooks.push(ModelHook<T> { call: listener });
        return this;
    }

    frame updated(this: *ModelEvents<T>, listener: Lambda<void>(*T)) ret *ModelEvents<T> {
        this.updatedHooks.push(ModelHook<T> { call: listener });
        return this;
    }

    frame saved(this: *ModelEvents<T>, listener: Lambda<void>(*T)) ret *ModelEvents<T> {
        this.savedHooks.push(ModelHook<T> { call: listener });
        return this;
    }

    frame deleted(this: *ModelEvents<T>, listener: Lambda<void>(*T)) ret *ModelEvents<T> {
        this.deletedHooks.push(ModelHook<T> { call: listener });
        return this;
    }

    # trashed: after a soft delete.
    frame trashed(this: *ModelEvents<T>, listener: Lambda<void>(*T)) ret *ModelEvents<T> {
        this.trashedHooks.push(ModelHook<T> { call: listener });
        return this;
    }

    frame restored(this: *ModelEvents<T>, listener: Lambda<void>(*T)) ret *ModelEvents<T> {
        this.restoredHooks.push(ModelHook<T> { call: listener });
        return this;
    }

    frame forceDeleted(this: *ModelEvents<T>, listener: Lambda<void>(*T)) ret *ModelEvents<T> {
        this.forceDeletedHooks.push(ModelHook<T> { call: listener });
        return this;
    }

    frame retrieved(this: *ModelEvents<T>, listener: Lambda<void>(*T)) ret *ModelEvents<T> {
        this.retrievedHooks.push(ModelHook<T> { call: listener });
        return this;
    }

    # Model::observe($observer): registers every event method of the
    # observer (a ModelObserver<T> subclass; methods it does not override
    # do nothing) after the listeners already registered. The observer is
    # borrowed.
    frame observe(this: *ModelEvents<T>, observer: *ModelObserver<T>) ret *ModelEvents<T> {
        # Bound methods dispatch to the subclass overrides and, unlike
        # capturing lambdas (BUG-850), allocate nothing.
        this.retrieved(observer.retrieved);
        this.creating(observer.creating);
        this.created(observer.created);
        this.updating(observer.updating);
        this.updated(observer.updated);
        this.saving(observer.saving);
        this.saved(observer.saved);
        this.deleting(observer.deleting);
        this.deleted(observer.deleted);
        this.trashed(observer.trashed);
        this.forceDeleting(observer.forceDeleting);
        this.forceDeleted(observer.forceDeleted);
        this.restoring(observer.restoring);
        this.restored(observer.restored);
        return this;
    }

    # Model::withoutEvents($callback): no events fire while it runs.
    frame withoutEvents(this: *ModelEvents<T>, callback: Lambda<void>()) {
        this.muted = this.muted + 1;
        try {
            callback();
        } catch (message: string) {
            this.muted = this.muted - 1;
            throw message;
        }
        this.muted = this.muted - 1;
    }

    frame active(this: *ModelEvents<T>) ret bool {
        return this.muted == 0;
    }

    frame fireRow(this: *ModelEvents<T>, hooks: *Array<RowListener>, row: *SqlRow) ret bool {
        if (!this.active()) {
            return true;
        }
        loop (local i: int = 0; i < hooks.len(); i = i + 1) {
            local listener: Lambda<bool>(*SqlRow) = hooks.getRef(i).call;
            if (!listener(row)) {
                return false;
            }
        }
        return true;
    }

    frame fireChange(this: *ModelEvents<T>, model: *T, row: *SqlRow) ret bool {
        if (!this.active()) {
            return true;
        }
        loop (local i: int = 0; i < this.updatingHooks.len(); i = i + 1) {
            local listener: Lambda<bool>(*T, *SqlRow) = this.updatingHooks.getRef(i).call;
            if (!listener(model, row)) {
                return false;
            }
        }
        return true;
    }

    frame fireHalting(this: *ModelEvents<T>, hooks: *Array<ModelListener<T>>, model: *T) ret bool {
        if (!this.active()) {
            return true;
        }
        loop (local i: int = 0; i < hooks.len(); i = i + 1) {
            local listener: Lambda<bool>(*T) = hooks.getRef(i).call;
            if (!listener(model)) {
                return false;
            }
        }
        return true;
    }

    frame fire(this: *ModelEvents<T>, hooks: *Array<ModelHook<T>>, model: *T) {
        if (!this.active()) {
            return;
        }
        loop (local i: int = 0; i < hooks.len(); i = i + 1) {
            local listener: Lambda<void>(*T) = hooks.getRef(i).call;
            listener(model);
        }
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
    writePrefix: String,
    joins: Array<JoinClause>,
    distinctRows: bool,
    usesTimestamps: bool,
    softDeleteColumn: string,
    trashed: int,
    events: *ModelEvents<T>,
    keyName: string,

    frame new(database: *SQLite, table: string, projection: string, decode: Func<T>(*Statement), release: Func<void>(*T)) ret ModelQuery<T> {
        return ModelQuery<T> { database: database, table: table, projection: projection, decode: decode, release: release, predicates: Array<Predicate>.new(0), orders: Array<Ordering>.new(0), limitCount: -1, offsetCount: 0, writePrefix: String.new(nullptr), joins: Array<JoinClause>.new(0), distinctRows: false, usesTimestamps: false, softDeleteColumn: nullptr, trashed: TRASHED_WITHOUT, events: nullptr, keyName: "id" };
    }

    # The model's events (borrowed); see ModelEvents.
    frame withEvents(this: *ModelQuery<T>, events: *ModelEvents<T>) ret *ModelQuery<T> {
        this.events = events;
        return this;
    }

    # The primary key column ($primaryKey), "id" by default. Borrowed.
    frame primaryKey(this: *ModelQuery<T>, column: string) ret *ModelQuery<T> {
        this.keyName = column;
        return this;
    }

    # A query on the same model with no filters, ordering or events.
    frame fresh(this: *ModelQuery<T>, trashed: int) ret ModelQuery<T> {
        local query: ModelQuery<T> = ModelQuery<T>.new(this.database, this.table, this.projection, this.decode, this.release);
        query.usesTimestamps = this.usesTimestamps;
        query.softDeleteColumn = this.softDeleteColumn;
        query.trashed = trashed;
        query.keyName = this.keyName;
        return query;
    }

    # The stored model with this key, if any, without firing retrieved.
    frame loadKey(this: *ModelQuery<T>, column: string, key: SqlValue, trashed: int) ret Option<T> {
        local query: ModelQuery<T> = this.fresh(trashed);
        local owner: *ModelQuery<T> = &query;
        defer owner.destroy();
        return query.where(column, key).first();
    }

    frame fireRetrieved(this: *ModelQuery<T>, model: *T) {
        if ((this.events != nullptr) && (this.events.retrievedHooks.len() > 0)) {
            this.events.fire(&this.events.retrievedHooks, model);
        }
    }

    # Model::create($attributes): fires saving and creating (either may
    # cancel, returning 0), inserts the row (with timestamps) and fires
    # created and saved with the stored model. Returns the rowid.
    frame create(this: *ModelQuery<T>, row: *SqlRow) ret long {
        local events: *ModelEvents<T> = this.events;
        if (events != nullptr) {
            if (!events.fireRow(&events.savingHooks, row) || !events.fireRow(&events.creatingHooks, row)) {
                return 0;
            }
        }
        local id: long = this.insert(row);
        if ((events != nullptr) && events.active() && ((events.createdHooks.len() > 0) || (events.savedHooks.len() > 0))) {
            local stored: Option<T> = this.loadKey("rowid", SqlValue.Integer(id), TRASHED_WITH);
            if (stored.isSome()) {
                local model: T = stored.unwrap();
                local modelOwner: *T = &model;
                defer this.release(modelOwner);
                events.fire(&events.createdHooks, &model);
                events.fire(&events.savedHooks, &model);
            }
        }
        return id;
    }

    # $model->update($attributes) for the model with this primary key:
    # fires saving and updating (either may cancel), writes the changes
    # (with updated_at), then fires updated and saved with the stored
    # model. False when no such model exists or a listener cancelled.
    frame updateModel(this: *ModelQuery<T>, key: SqlValue, row: *SqlRow) ret bool {
        return this.saveModel(key, row, this.trashed);
    }

    frame saveModel(this: *ModelQuery<T>, key: SqlValue, row: *SqlRow, trashed: int) ret bool {
        local found: Option<T> = this.loadKey(this.keyName, key, trashed);
        if (!found.isSome()) {
            return false;
        }
        local model: T = found.unwrap();
        local modelOwner: *T = &model;
        defer this.release(modelOwner);
        local events: *ModelEvents<T> = this.events;
        if (events != nullptr) {
            if (!events.fireRow(&events.savingHooks, row) || !events.fireChange(&model, row)) {
                return false;
            }
        }
        local writer: ModelQuery<T> = this.fresh(TRASHED_WITH);
        local writerOwner: *ModelQuery<T> = &writer;
        defer writerOwner.destroy();
        writer.where(this.keyName, key).update(row);
        if ((events != nullptr) && events.active() && ((events.updatedHooks.len() > 0) || (events.savedHooks.len() > 0))) {
            local stored: Option<T> = this.loadKey(this.keyName, key, TRASHED_WITH);
            if (stored.isSome()) {
                local after: T = stored.unwrap();
                local afterOwner: *T = &after;
                defer this.release(afterOwner);
                events.fire(&events.updatedHooks, &after);
                events.fire(&events.savedHooks, &after);
            }
        }
        return true;
    }

    # $model->delete() for the model with this primary key: fires deleting
    # (which may cancel), soft-deletes or deletes it, then fires trashed
    # (soft deletes) and deleted.
    frame deleteModel(this: *ModelQuery<T>, key: SqlValue) ret bool {
        local found: Option<T> = this.loadKey(this.keyName, key, TRASHED_WITHOUT);
        if (!found.isSome()) {
            return false;
        }
        local model: T = found.unwrap();
        local modelOwner: *T = &model;
        defer this.release(modelOwner);
        local events: *ModelEvents<T> = this.events;
        if ((events != nullptr) && !events.fireHalting(&events.deletingHooks, &model)) {
            return false;
        }
        local writer: ModelQuery<T> = this.fresh(TRASHED_WITHOUT);
        local writerOwner: *ModelQuery<T> = &writer;
        defer writerOwner.destroy();
        writer.where(this.keyName, key).delete();
        if (events != nullptr) {
            if (this.softDeleteColumn != nullptr) {
                events.fire(&events.trashedHooks, &model);
            }
            events.fire(&events.deletedHooks, &model);
        }
        return true;
    }

    # $model->forceDelete(): forceDeleting (which may cancel), deleting,
    # the delete, deleted and forceDeleted, trashed or not.
    frame forceDeleteModel(this: *ModelQuery<T>, key: SqlValue) ret bool {
        local found: Option<T> = this.loadKey(this.keyName, key, TRASHED_WITH);
        if (!found.isSome()) {
            return false;
        }
        local model: T = found.unwrap();
        local modelOwner: *T = &model;
        defer this.release(modelOwner);
        local events: *ModelEvents<T> = this.events;
        if (events != nullptr) {
            if (!events.fireHalting(&events.forceDeletingHooks, &model) || !events.fireHalting(&events.deletingHooks, &model)) {
                return false;
            }
        }
        local writer: ModelQuery<T> = this.fresh(TRASHED_WITH);
        local writerOwner: *ModelQuery<T> = &writer;
        defer writerOwner.destroy();
        writer.where(this.keyName, key).forceDeleteRows();
        if (events != nullptr) {
            events.fire(&events.deletedHooks, &model);
            events.fire(&events.forceDeletedHooks, &model);
        }
        return true;
    }

    # $model->restore() for a trashed model: restoring (which may cancel),
    # then a save of deleted_at = NULL (saving, updating, updated, saved),
    # then restored.
    frame restoreModel(this: *ModelQuery<T>, key: SqlValue) ret bool {
        this.requireSoftDeletes();
        local found: Option<T> = this.loadKey(this.keyName, key, TRASHED_ONLY);
        if (!found.isSome()) {
            return false;
        }
        local model: T = found.unwrap();
        local modelOwner: *T = &model;
        defer this.release(modelOwner);
        local events: *ModelEvents<T> = this.events;
        if ((events != nullptr) && !events.fireHalting(&events.restoringHooks, &model)) {
            return false;
        }
        local row: SqlRow = SqlRow.new();
        local rowOwner: *SqlRow = &row;
        defer rowOwner.destroy();
        row.set(this.softDeleteColumn, SqlValue.Null);
        if (!this.saveModel(key, &row, TRASHED_ONLY)) {
            return false;
        }
        if ((events != nullptr) && events.active() && (events.restoredHooks.len() > 0)) {
            local stored: Option<T> = this.loadKey(this.keyName, key, TRASHED_WITH);
            if (stored.isSome()) {
                local after: T = stored.unwrap();
                local afterOwner: *T = &after;
                defer this.release(afterOwner);
                events.fire(&events.restoredHooks, &after);
            }
        }
        return true;
    }

    frame destroy(this: *ModelQuery<T>) {
        this.predicates.destroy();
        this.orders.destroy();
        this.writePrefix.destroy();
        loop (local i: int = 0; i < this.joins.len(); i = i + 1) {
            this.joins.getRef(i).destroy();
        }
        this.joins.destroy();
    }

    # Joins `table` ON first operator second, as Laravel's join(). Unqualified
    # columns elsewhere in the query name this model's table; qualify joined
    # columns as "table.column". The table may carry an alias: "users as u".
    frame join(this: *ModelQuery<T>, table: string, first: string, operator: string, second: string) ret *ModelQuery<T> {
        return this.addJoin("INNER JOIN", table, first, operator, second);
    }

    frame leftJoin(this: *ModelQuery<T>, table: string, first: string, operator: string, second: string) ret *ModelQuery<T> {
        return this.addJoin("LEFT JOIN", table, first, operator, second);
    }

    frame rightJoin(this: *ModelQuery<T>, table: string, first: string, operator: string, second: string) ret *ModelQuery<T> {
        return this.addJoin("RIGHT JOIN", table, first, operator, second);
    }

    frame crossJoin(this: *ModelQuery<T>, table: string) ret *ModelQuery<T> {
        this.joins.push(JoinClause.new("CROSS JOIN", table));
        return this;
    }

    # A join whose ON clause the callback builds, as join($table, function
    # ($join) { ... }); the callback adds on(), orOn() and where() conditions.
    frame join(this: *ModelQuery<T>, table: string, build: Lambda<void>(*JoinClause)) ret *ModelQuery<T> {
        return this.joinWith("INNER JOIN", table, build);
    }

    frame leftJoin(this: *ModelQuery<T>, table: string, build: Lambda<void>(*JoinClause)) ret *ModelQuery<T> {
        return this.joinWith("LEFT JOIN", table, build);
    }

    frame rightJoin(this: *ModelQuery<T>, table: string, build: Lambda<void>(*JoinClause)) ret *ModelQuery<T> {
        return this.joinWith("RIGHT JOIN", table, build);
    }

    frame addJoin(this: *ModelQuery<T>, kind: string, table: string, first: string, operator: string, second: string) ret *ModelQuery<T> {
        local clause: JoinClause = JoinClause.new(kind, table);
        try {
            clause.on(first, operator, second);
        } catch (message: string) {
            clause.destroy();
            throw message;
        }
        this.joins.push(clause);
        return this;
    }

    frame joinWith(this: *ModelQuery<T>, kind: string, table: string, build: Lambda<void>(*JoinClause)) ret *ModelQuery<T> {
        this.joins.push(JoinClause.new(kind, table));
        build(this.joins.getRef(this.joins.len() - 1));
        return this;
    }

    # The model uses timestamps ($timestamps = true): insert() fills
    # created_at and updated_at, and update(), increment() and delete() of
    # a soft-deleting model set updated_at, unless the row sets them.
    frame timestamps(this: *ModelQuery<T>) ret *ModelQuery<T> {
        this.usesTimestamps = true;
        return this;
    }

    # The model uses SoftDeletes with the deleted_at column: queries skip
    # trashed rows, delete() sets deleted_at, and withTrashed(),
    # onlyTrashed(), restore() and forceDelete() are available.
    frame softDeletes(this: *ModelQuery<T>) ret *ModelQuery<T> {
        this.softDeleteColumn = "deleted_at";
        return this;
    }

    frame requireSoftDeletes(this: *ModelQuery<T>) {
        if (this.softDeleteColumn == nullptr) {
            throw "The model does not use soft deletes";
        }
    }

    frame withTrashed(this: *ModelQuery<T>) ret *ModelQuery<T> {
        this.requireSoftDeletes();
        this.trashed = TRASHED_WITH;
        return this;
    }

    frame onlyTrashed(this: *ModelQuery<T>) ret *ModelQuery<T> {
        this.requireSoftDeletes();
        this.trashed = TRASHED_ONLY;
        return this;
    }

    frame withoutTrashed(this: *ModelQuery<T>) ret *ModelQuery<T> {
        this.requireSoftDeletes();
        this.trashed = TRASHED_WITHOUT;
        return this;
    }

    # Selects distinct rows, as Laravel's distinct(). count() then counts the
    # distinct projected rows.
    frame distinct(this: *ModelQuery<T>) ret *ModelQuery<T> {
        this.distinctRows = true;
        return this;
    }

    frame addPredicate(this: *ModelQuery<T>, disjunction: bool, column: string, operator: string, value: SqlValue, values: *Array<SqlValue>, arity: int) ret *ModelQuery<T> {
        if (column == nullptr) {
            throw "Missing SQL identifier";
        }
        local kind: int = PREDICATE_VALUE;
        if (arity < 0) {
            kind = PREDICATE_LIST;
        }
        local filter: Predicate = predicate(kind, disjunction, column, operator);
        filter.value = value;
        filter.values = values;
        filter.arity = arity;
        this.predicates.push(filter);
        return this;
    }

    frame addPredicateValue(this: *ModelQuery<T>, filter: Predicate) ret *ModelQuery<T> {
        if (filter.column == nullptr) {
            throw "Missing SQL identifier";
        }
        this.predicates.push(filter);
        return this;
    }

    frame group(this: *ModelQuery<T>, disjunction: bool, operator: string, build: Lambda<void>(*ModelQuery<T>)) ret *ModelQuery<T> {
        this.predicates.push(predicate(PREDICATE_OPEN, disjunction, nullptr, operator));
        build(this);
        this.predicates.push(predicate(PREDICATE_CLOSE, false, nullptr, ")"));
        return this;
    }

    # A parenthesized group of filters, as Laravel's where(function ...).
    # The callback adds filters to this query; an empty group is omitted.
    frame where(this: *ModelQuery<T>, build: Lambda<void>(*ModelQuery<T>)) ret *ModelQuery<T> {
        return this.group(false, "(", build);
    }

    frame orWhere(this: *ModelQuery<T>, build: Lambda<void>(*ModelQuery<T>)) ret *ModelQuery<T> {
        return this.group(true, "(", build);
    }

    frame whereNot(this: *ModelQuery<T>, build: Lambda<void>(*ModelQuery<T>)) ret *ModelQuery<T> {
        return this.group(false, "NOT (", build);
    }

    frame orWhereNot(this: *ModelQuery<T>, build: Lambda<void>(*ModelQuery<T>)) ret *ModelQuery<T> {
        return this.group(true, "NOT (", build);
    }

    frame between(this: *ModelQuery<T>, disjunction: bool, column: string, operator: string, low: SqlValue, high: SqlValue) ret *ModelQuery<T> {
        if (isNull(low) || isNull(high)) {
            throw "Between bounds must not be null";
        }
        local filter: Predicate = predicate(PREDICATE_BETWEEN, disjunction, column, operator);
        filter.value = low;
        filter.upper = high;
        return this.addPredicateValue(filter);
    }

    frame whereBetween(this: *ModelQuery<T>, column: string, low: SqlValue, high: SqlValue) ret *ModelQuery<T> {
        return this.between(false, column, " BETWEEN ? AND ?", low, high);
    }

    frame whereNotBetween(this: *ModelQuery<T>, column: string, low: SqlValue, high: SqlValue) ret *ModelQuery<T> {
        return this.between(false, column, " NOT BETWEEN ? AND ?", low, high);
    }

    frame orWhereBetween(this: *ModelQuery<T>, column: string, low: SqlValue, high: SqlValue) ret *ModelQuery<T> {
        return this.between(true, column, " BETWEEN ? AND ?", low, high);
    }

    # Compares two columns of the same row with =, !=, <>, <, <=, > or >=.
    frame whereColumn(this: *ModelQuery<T>, first: string, operator: string, second: string) ret *ModelQuery<T> {
        local filter: Predicate = predicate(PREDICATE_COLUMNS, false, first, columnOperator(operator));
        if (second == nullptr) {
            throw "Missing SQL identifier";
        }
        filter.other = second;
        return this.addPredicateValue(filter);
    }

    frame orWhereColumn(this: *ModelQuery<T>, first: string, operator: string, second: string) ret *ModelQuery<T> {
        local filter: Predicate = predicate(PREDICATE_COLUMNS, true, first, columnOperator(operator));
        if (second == nullptr) {
            throw "Missing SQL identifier";
        }
        filter.other = second;
        return this.addPredicateValue(filter);
    }

    # EXISTS over a related table whose `foreign` column references this
    # query's `localKey` column; `negate` selects NOT EXISTS. Used by has().
    frame whereRelated(this: *ModelQuery<T>, negate: bool, table: string, foreign: string, localKey: string) ret *ModelQuery<T> {
        local operator: string = "EXISTS";
        if (negate) {
            operator = "NOT EXISTS";
        }
        local filter: Predicate = predicate(PREDICATE_RELATED, false, localKey, operator);
        filter.other = table;
        filter.foreign = foreign;
        if ((table == nullptr) || (foreign == nullptr)) {
            throw "Missing SQL identifier";
        }
        return this.addPredicateValue(filter);
    }

    # column IN (SELECT foreign FROM pivot WHERE owner = value), for
    # many-to-many relationships.
    frame whereInPivot(this: *ModelQuery<T>, column: string, pivot: string, foreign: string, owner: string, value: SqlValue) ret *ModelQuery<T> {
        local filter: Predicate = predicate(PREDICATE_RELATED, false, column, " IN ");
        filter.other = pivot;
        filter.foreign = foreign;
        filter.pivot = owner;
        filter.value = value;
        filter.arity = 1;
        if ((pivot == nullptr) || (foreign == nullptr) || (owner == nullptr)) {
            throw "Missing SQL identifier";
        }
        return this.addPredicateValue(filter);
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

    frame orWhereNull(this: *ModelQuery<T>, column: string) ret *ModelQuery<T> {
        return this.addPredicate(true, column, " IS NULL", SqlValue.Null, nullptr, 0);
    }

    frame orWhereNotNull(this: *ModelQuery<T>, column: string) ret *ModelQuery<T> {
        return this.addPredicate(true, column, " IS NOT NULL", SqlValue.Null, nullptr, 0);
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

    frame orWhereIn(this: *ModelQuery<T>, column: string, values: *Array<SqlValue>) ret *ModelQuery<T> {
        if (values == nullptr) {
            throw "Missing whereIn values";
        }
        return this.addPredicate(true, column, " IN ", SqlValue.Null, values, -1);
    }

    frame orWhereNotIn(this: *ModelQuery<T>, column: string, values: *Array<SqlValue>) ret *ModelQuery<T> {
        if (values == nullptr) {
            throw "Missing whereIn values";
        }
        return this.addPredicate(true, column, " NOT IN ", SqlValue.Null, values, -1);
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

    # The index of the close matching the group opened at `open`, and whether
    # the group holds any filter. Empty groups are omitted, like Laravel.
    frame groupEnd(this: *ModelQuery<T>, open: int, content: *bool) ret int {
        local depth: int = 0;
        content[0] = false;
        loop (local i: int = open; i < this.predicates.len(); i = i + 1) {
            local kind: int = this.predicates.getRef(i).kind;
            if (kind == PREDICATE_OPEN) {
                depth = depth + 1;
            } else if (kind == PREDICATE_CLOSE) {
                depth = depth - 1;
                if (depth == 0) {
                    return i;
                }
            } else {
                content[0] = true;
            }
        }
        throw "Unbalanced query filter group";
    }

    # The filters, behind the soft-delete scope when it applies.
    frame appendWhere(this: *ModelQuery<T>, sql: *StringBuilder, prefix: string) {
        if ((this.softDeleteColumn == nullptr) || (this.trashed == TRASHED_WITH)) {
            this.appendFilters(sql, prefix);
            return;
        }
        local filters: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &filters;
        defer owner.destroy();
        this.appendFilters(&filters, prefix);
        sql.append(" WHERE ");
        appendIdentifiers(sql, this.softDeleteColumn, false, prefix);
        if (this.trashed == TRASHED_ONLY) {
            sql.append(" IS NOT NULL");
        } else {
            sql.append(" IS NULL");
        }
        if (filters.len() > 7) {
            sql.append(" AND (");
            sql.append(cast<string>(cast<*u8>(filters.toString()) + cast<long>(7)));
            sql.appendChar(')');
        }
    }

    frame appendFilters(this: *ModelQuery<T>, sql: *StringBuilder, prefix: string) {
        local started: bool = false;
        local first: bool = true;
        local i: int = 0;
        loop (i < this.predicates.len()) {
            local predicate: *Predicate = this.predicates.getRef(i);
            i = i + 1;
            if (predicate.kind == PREDICATE_OPEN) {
                local content: bool = false;
                local close: int = this.groupEnd(i - 1, &content);
                if (!content) {
                    i = close + 1;
                    continue;
                }
            }
            if (predicate.kind == PREDICATE_CLOSE) {
                sql.appendChar(')');
                first = false;
                continue;
            }
            if (!started) {
                sql.append(" WHERE ");
                started = true;
            } else if (!first) {
                if (predicate.disjunction) {
                    sql.append(" OR ");
                } else {
                    sql.append(" AND ");
                }
            }
            first = false;
            if (predicate.kind == PREDICATE_OPEN) {
                sql.append(predicate.operator);
                first = true;
            } else if ((predicate.kind == PREDICATE_VALUE) || (predicate.kind == PREDICATE_BETWEEN)) {
                appendIdentifiers(sql, predicate.column, false, prefix);
                sql.append(predicate.operator);
            } else if (predicate.kind == PREDICATE_COLUMNS) {
                appendIdentifiers(sql, predicate.column, false, prefix);
                sql.append(predicate.operator);
                appendIdentifiers(sql, predicate.other, false, prefix);
            } else if (predicate.kind == PREDICATE_RELATED) {
                if (predicate.pivot != nullptr) {
                    appendIdentifiers(sql, predicate.column, false, prefix);
                    sql.append(" IN (SELECT ");
                    appendIdentifiers(sql, predicate.foreign, false, "");
                    sql.append(" FROM ");
                    appendIdentifiers(sql, predicate.other, false, "");
                    sql.append(" WHERE ");
                    appendIdentifiers(sql, predicate.pivot, false, "");
                    sql.append(" = ?)");
                } else {
                    sql.append(predicate.operator);
                    sql.append(" (SELECT 1 FROM ");
                    appendIdentifiers(sql, predicate.other, false, "");
                    sql.append(" AS related WHERE ");
                    appendIdentifiers(sql, predicate.foreign, false, "related.");
                    sql.append(" = ");
                    appendIdentifiers(sql, predicate.column, false, prefix);
                    sql.appendChar(')');
                }
            } else {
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
    }

    frame bindJoins(this: *ModelQuery<T>, statement: *Statement, first: int) ret int {
        local index: int = first;
        loop (local i: int = 0; i < this.joins.len(); i = i + 1) {
            index = this.joins.getRef(i).bind(statement, index);
        }
        return index;
    }

    # Binds filter parameters starting at `first` and returns the next index.
    # Omitted empty groups hold no parameters.
    frame bindWhere(this: *ModelQuery<T>, statement: *Statement, first: int) ret int {
        local index: int = first;
        loop (local i: int = 0; i < this.predicates.len(); i = i + 1) {
            local predicate: *Predicate = this.predicates.getRef(i);
            if (predicate.kind == PREDICATE_LIST) {
                loop (local j: int = 0; j < predicate.values.len(); j = j + 1) {
                    bindValue(statement, index, predicate.values.get(j));
                    index = index + 1;
                }
            } else if (predicate.kind == PREDICATE_BETWEEN) {
                bindValue(statement, index, predicate.value);
                bindValue(statement, index + 1, predicate.upper);
                index = index + 2;
            } else if (((predicate.kind == PREDICATE_VALUE) || (predicate.kind == PREDICATE_RELATED)) && (predicate.arity == 1)) {
                bindValue(statement, index, predicate.value);
                index = index + 1;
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
            appendIdentifiers(sql, order.column, false, this.qualifier());
            if (order.descending) {
                sql.append(" DESC");
            }
        }
    }

    # Prepares a statement and binds filters plus any trailing integers.
    frame prepareWith(this: *ModelQuery<T>, sql: *StringBuilder, trailing: int, first: long, second: long) ret Statement {
        local statement: Statement = this.database.prepare(sql.toString());
        try {
            local next: int = this.bindWhere(&statement, this.bindJoins(&statement, 1));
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
        local prefix: string = this.qualifier();
        loop (local i: int = 0; i < this.joins.len(); i = i + 1) {
            this.joins.getRef(i).append(sql, prefix);
        }
        this.appendWhere(sql, prefix);
    }

    frame prepare(this: *ModelQuery<T>, limit: long, offset: long) ret Statement {
        return this.prepareColumns(this.projection, limit, offset);
    }

    frame prepareColumns(this: *ModelQuery<T>, columns: string, limit: long, offset: long) ret Statement {
        local sql: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("SELECT ");
        if (this.distinctRows) {
            sql.append("DISTINCT ");
        }
        appendIdentifiers(&sql, columns, true, this.qualifier());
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
        local model: T = this.decode(&statement);
        if ((this.events != nullptr) && (this.events.retrievedHooks.len() > 0)) {
            try {
                this.fireRetrieved(&model);
            } catch (message: string) {
                this.release(&model);
                throw message;
            }
        }
        return Option<T>.Some(model);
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
            this.fireRetrieved(items.getRef(items.len() - 1));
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
        if (this.distinctRows) {
            sql.append("SELECT COUNT(*) FROM (SELECT DISTINCT ");
            appendIdentifiers(&sql, this.projection, true, this.qualifier());
            this.appendSource(&sql);
            sql.appendChar(')');
        } else {
            sql.append("SELECT COUNT(*)");
            this.appendSource(&sql);
        }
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

    # Runs an aggregate over the matching rows, ignoring order and limits.
    frame aggregate(this: *ModelQuery<T>, function: string, column: string) ret Option<double> {
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("SELECT ");
        sql.append(function);
        sql.appendChar('(');
        appendIdentifiers(&sql, column, false, this.qualifier());
        sql.appendChar(')');
        this.appendSource(&sql);
        local statement: Statement = this.prepareWith(&sql, 0, 0, 0);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        statement.step();
        if (statement.isNull(0)) {
            return Option<double>.None;
        }
        return Option<double>.Some(statement.real(0));
    }

    # The sum of a column; 0 when no rows match, as in Laravel.
    frame sum(this: *ModelQuery<T>, column: string) ret double {
        return this.aggregate("TOTAL", column).unwrapOr(0.0);
    }

    # The average, minimum or maximum; None when no rows match.
    frame avg(this: *ModelQuery<T>, column: string) ret Option<double> {
        return this.aggregate("AVG", column);
    }

    frame min(this: *ModelQuery<T>, column: string) ret Option<double> {
        return this.aggregate("MIN", column);
    }

    frame max(this: *ModelQuery<T>, column: string) ret Option<double> {
        return this.aggregate("MAX", column);
    }

    # One column of every matching row as text, honoring order and limits.
    # Null values become empty strings. The caller destroys each String.
    frame pluckText(this: *ModelQuery<T>, column: string) ret Array<String> {
        local statement: Statement = this.prepareColumns(column, this.limitCount, this.offsetCount);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        local values: Array<String> = Array<String>.new(4);
        loop (statement.step()) {
            if (statement.isNull(0)) {
                values.push(String.new(""));
            } else {
                values.push(String.new(statement.text(0)));
            }
        }
        return values;
    }

    frame pluckInt(this: *ModelQuery<T>, column: string) ret Array<long> {
        local statement: Statement = this.prepareColumns(column, this.limitCount, this.offsetCount);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        local values: Array<long> = Array<long>.new(4);
        loop (statement.step()) {
            values.push(statement.integer(0));
        }
        return values;
    }

    # One column of the first matching row; None without a row or for null.
    frame valueText(this: *ModelQuery<T>, column: string) ret Option<String> {
        local statement: Statement = this.prepareColumns(column, 1, this.offsetCount);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        if (!statement.step() || statement.isNull(0)) {
            return Option<String>.None;
        }
        return Option<String>.Some(String.new(statement.text(0)));
    }

    frame valueInt(this: *ModelQuery<T>, column: string) ret Option<long> {
        local statement: Statement = this.prepareColumns(column, 1, this.offsetCount);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        if (!statement.step() || statement.isNull(0)) {
            return Option<long>.None;
        }
        return Option<long>.Some(statement.integer(0));
    }

    # Finds a model by its "id" column, adding that filter to the query.
    frame find(this: *ModelQuery<T>, id: long) ret Option<T> {
        return this.where("id", SqlValue.Integer(id)).first();
    }

    frame findOrFail(this: *ModelQuery<T>, id: long) ret T {
        local found: Option<T> = this.find(id);
        if (!found.isSome()) {
            throw "No query results for model";
        }
        return found.unwrap();
    }

    frame firstOrFail(this: *ModelQuery<T>) ret T {
        local found: Option<T> = this.first();
        if (!found.isSome()) {
            throw "No query results for model";
        }
        return found.unwrap();
    }

    # Passes the matching models to `callback` in ordered chunks of `size`;
    # each chunk is released after the callback. Returning false stops.
    # Returns false when stopped early.
    frame chunk(this: *ModelQuery<T>, size: int, callback: Lambda<bool>(*ModelCollection<T>)) ret bool {
        if (size < 1) {
            throw "Chunk size must be positive";
        }
        if (this.orders.len() == 0) {
            throw "Chunking requires an order column";
        }
        local offset: long = this.offsetCount;
        loop {
            local statement: Statement = this.prepare(cast<long>(size), offset);
            local items: ModelCollection<T> = ModelCollection<T> { items: Array<T>.new(0), release: this.release };
            try {
                this.collect(&statement, &items.items, -1);
            } catch (message: string) {
                statement.close();
                items.destroy();
                throw message;
            }
            statement.close();
            local count: int = items.len();
            if (count == 0) {
                items.destroy();
                return true;
            }
            local proceed: bool = false;
            try {
                proceed = callback(&items);
            } catch (message: string) {
                items.destroy();
                throw message;
            }
            items.destroy();
            if (!proceed) {
                return false;
            }
            if (count < size) {
                return true;
            }
            offset = offset + cast<long>(count);
        }
        return true;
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

    # Updates and deletes qualify filter columns with the table name, so
    # related-table subqueries refer to the outer row.
    frame qualifier(this: *ModelQuery<T>) ret string {
        if (this.writePrefix.data == nullptr) {
            local prefix: StringBuilder = StringBuilder.new(32);
            appendIdentifiers(&prefix, this.table, false, "");
            prefix.appendChar('.');
            this.writePrefix = String.new(prefix.toString());
            prefix.destroy();
        }
        return this.writePrefix.data;
    }

    # Adds `amount` to a numeric column of the matching rows and returns how
    # many changed. decrement() subtracts.
    frame increment(this: *ModelQuery<T>, column: string, amount: long) ret int {
        this.rejectWriteModifiers();
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("UPDATE ");
        appendIdentifiers(&sql, this.table, false, "");
        sql.append(" SET ");
        appendIdentifiers(&sql, column, false, "");
        sql.append(" = ");
        appendIdentifiers(&sql, column, false, "");
        sql.append(" + ?");
        local stamp: String = String.new(nullptr);
        local stampOwner: *String = &stamp;
        defer stampOwner.destroy();
        local next: int = 2;
        if (this.usesTimestamps) {
            stamp = ModelClock.timestamp();
            sql.append(", \"updated_at\" = ?");
        }
        this.appendWhere(&sql, this.qualifier());
        local statement: Statement = this.database.prepare(sql.toString());
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        statement.bindInt(1, amount);
        if (this.usesTimestamps) {
            statement.bindText(2, stamp.toString());
            next = 3;
        }
        this.bindWhere(&statement, next);
        statement.step();
        return this.database.changes();
    }

    frame decrement(this: *ModelQuery<T>, column: string, amount: long) ret int {
        return this.increment(column, -amount);
    }

    frame rejectWriteModifiers(this: *ModelQuery<T>) {
        if ((this.orders.len() > 0) || (this.limitCount >= 0) || (this.offsetCount > 0)) {
            throw "Updates and deletes do not support order, limit, or offset";
        }
        if (this.joins.len() > 0) {
            throw "Updates and deletes do not support joins";
        }
    }

    # Inserts a row and returns its rowid, as insertGetId(). A row without
    # columns inserts the table's default values. Filters do not apply to
    # inserts.
    frame insert(this: *ModelQuery<T>, row: *SqlRow) ret long {
        if (row == nullptr) {
            throw "Insert requires a row";
        }
        if (this.usesTimestamps) {
            local stamp: String = ModelClock.timestamp();
            local stampOwner: *String = &stamp;
            defer stampOwner.destroy();
            local stamped: SqlRow = row.copy();
            local stampedOwner: *SqlRow = &stamped;
            defer stampedOwner.destroy();
            if (!stamped.has("updated_at")) {
                stamped.set("updated_at", SqlValue.Text(stamp.toString()));
            }
            if (!stamped.has("created_at")) {
                stamped.set("created_at", SqlValue.Text(stamp.toString()));
            }
            return this.insertRow(&stamped);
        }
        return this.insertRow(row);
    }

    frame insertRow(this: *ModelQuery<T>, row: *SqlRow) ret long {
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("INSERT INTO ");
        appendIdentifiers(&sql, this.table, false, "");
        if (row.columns.len() == 0) {
            sql.append(" DEFAULT VALUES");
            local empty: Statement = this.database.prepare(sql.toString());
            local emptyOwner: *Statement = &empty;
            defer emptyOwner.close();
            empty.step();
            return this.database.lastInsertId();
        }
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
        if (this.usesTimestamps && !row.has("updated_at")) {
            local stamp: String = ModelClock.timestamp();
            local stampOwner: *String = &stamp;
            defer stampOwner.destroy();
            local stamped: SqlRow = row.copy();
            local stampedOwner: *SqlRow = &stamped;
            defer stampedOwner.destroy();
            stamped.set("updated_at", SqlValue.Text(stamp.toString()));
            return this.updateRow(&stamped);
        }
        return this.updateRow(row);
    }

    frame updateRow(this: *ModelQuery<T>, row: *SqlRow) ret int {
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
        this.appendWhere(&sql, this.qualifier());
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
        if (this.softDeleteColumn != nullptr) {
            local stamp: String = ModelClock.timestamp();
            local stampOwner: *String = &stamp;
            defer stampOwner.destroy();
            local row: SqlRow = SqlRow.new();
            local rowOwner: *SqlRow = &row;
            defer rowOwner.destroy();
            row.set(this.softDeleteColumn, SqlValue.Text(stamp.toString()));
            if (this.usesTimestamps) {
                row.set("updated_at", SqlValue.Text(stamp.toString()));
            }
            return this.updateRow(&row);
        }
        return this.forceDeleteRows();
    }

    # Restores the matching trashed rows (deleted_at = NULL) and returns
    # how many changed.
    frame restore(this: *ModelQuery<T>) ret int {
        this.requireSoftDeletes();
        local previous: int = this.trashed;
        this.trashed = TRASHED_WITH;
        local row: SqlRow = SqlRow.new();
        local rowOwner: *SqlRow = &row;
        defer rowOwner.destroy();
        row.set(this.softDeleteColumn, SqlValue.Null);
        local changed: int = 0;
        try {
            changed = this.update(&row);
        } catch (message: string) {
            this.trashed = previous;
            throw message;
        }
        this.trashed = previous;
        return changed;
    }

    # Deletes the matching rows for good, trashed or not.
    frame forceDelete(this: *ModelQuery<T>) ret int {
        local previous: int = this.trashed;
        if (this.softDeleteColumn != nullptr) {
            this.trashed = TRASHED_WITH;
        }
        local removed: int = 0;
        try {
            removed = this.forceDeleteRows();
        } catch (message: string) {
            this.trashed = previous;
            throw message;
        }
        this.trashed = previous;
        return removed;
    }

    # Sets updated_at on the matching rows (touch()).
    frame touch(this: *ModelQuery<T>) ret int {
        local stamp: String = ModelClock.timestamp();
        local stampOwner: *String = &stamp;
        defer stampOwner.destroy();
        local row: SqlRow = SqlRow.new();
        local rowOwner: *SqlRow = &row;
        defer rowOwner.destroy();
        row.set("updated_at", SqlValue.Text(stamp.toString()));
        return this.updateRow(&row);
    }

    frame forceDeleteRows(this: *ModelQuery<T>) ret int {
        this.rejectWriteModifiers();
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("DELETE FROM ");
        appendIdentifiers(&sql, this.table, false, "");
        this.appendWhere(&sql, this.qualifier());
        local statement: Statement = this.prepareWith(&sql, 0, 0, 0);
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        statement.step();
        return this.database.changes();
    }
}

# ---------------------------------------------------------------------------
# Relationships
# ---------------------------------------------------------------------------

# Eager-loaded related models with the key each one belongs to. Destroying
# it releases the models.
struct Related<T> {
    items: ModelCollection<T>,
    keys: Array<long>,

    frame destroy(this: *Related<T>) {
        this.items.destroy();
        this.keys.destroy();
    }

    frame len(this: *Related<T>) ret int {
        return this.items.len();
    }

    # The models loaded for `key`, borrowed from this value. The caller
    # destroys the returned array.
    frame forKey(this: *Related<T>, key: long) ret Array<*T> {
        local found: Array<*T> = Array<*T>.new(2);
        loop (local i: int = 0; i < this.keys.len(); i = i + 1) {
            if (this.keys.get(i) == key) {
                found.push(this.items.getRef(i));
            }
        }
        return found;
    }

    frame firstFor(this: *Related<T>, key: long) ret Option<*T> {
        loop (local i: int = 0; i < this.keys.len(); i = i + 1) {
            if (this.keys.get(i) == key) {
                return Option<*T>.Some(this.items.getRef(i));
            }
        }
        return Option<*T>.None;
    }
}

# Loads every model whose `column` is one of `keys` with one query, and
# records each model's key with `keyOf`.
frame eagerLoad<T>(related: Lambda<ModelQuery<T>>(), column: string, keys: *Array<long>, keyOf: Func<long>(*T)) ret Related<T> {
    local values: Array<SqlValue> = Array<SqlValue>.new(keys.len() + 1);
    local valuesOwner: *Array<SqlValue> = &values;
    defer valuesOwner.destroy();
    loop (local i: int = 0; i < keys.len(); i = i + 1) {
        values.push(SqlValue.Integer(keys.get(i)));
    }
    local query: ModelQuery<T> = related();
    local queryOwner: *ModelQuery<T> = &query;
    defer queryOwner.destroy();
    local result: Related<T> = Related<T> { items: query.whereIn(column, &values).get(), keys: Array<long>.new(4) };
    loop (local j: int = 0; j < result.items.len(); j = j + 1) {
        result.keys.push(keyOf(result.items.getRef(j)));
    }
    return result;
}

frame relatedTable<T>(related: Lambda<ModelQuery<T>>()) ret string {
    local query: ModelQuery<T> = related();
    local table: string = query.table;
    query.destroy();
    return table;
}

# A parent's children whose `foreignKey` column holds the parent's key, as
# Laravel's hasMany. `related` creates the child query (such as a bound
# repository query frame) and `foreignOf` reads a child's foreign key for
# eager loading. Names and callbacks are borrowed.
struct HasMany<TChild> {
    related: Lambda<ModelQuery<TChild>>(),
    foreignKey: string,
    foreignOf: Func<long>(*TChild),

    frame new(related: Lambda<ModelQuery<TChild>>(), foreignKey: string, foreignOf: Func<long>(*TChild)) ret HasMany<TChild> {
        if (foreignKey == nullptr) {
            throw "Missing SQL identifier";
        }
        return HasMany<TChild> { related: related, foreignKey: foreignKey, foreignOf: foreignOf };
    }

    # The children of `parentKey` as a query the caller can refine and
    # must destroy.
    frame query(this: *HasMany<TChild>, parentKey: long) ret ModelQuery<TChild> {
        local query: ModelQuery<TChild> = this.related();
        query.where(this.foreignKey, SqlValue.Integer(parentKey));
        return query;
    }

    frame get(this: *HasMany<TChild>, parentKey: long) ret ModelCollection<TChild> {
        local query: ModelQuery<TChild> = this.query(parentKey);
        local owner: *ModelQuery<TChild> = &query;
        defer owner.destroy();
        return query.get();
    }

    frame count(this: *HasMany<TChild>, parentKey: long) ret long {
        local query: ModelQuery<TChild> = this.query(parentKey);
        local owner: *ModelQuery<TChild> = &query;
        defer owner.destroy();
        return query.count();
    }

    # Inserts a child for `parentKey`, setting the foreign key in `row`.
    frame create(this: *HasMany<TChild>, parentKey: long, row: *SqlRow) ret long {
        row.set(this.foreignKey, SqlValue.Integer(parentKey));
        local query: ModelQuery<TChild> = this.related();
        local owner: *ModelQuery<TChild> = &query;
        defer owner.destroy();
        return query.insert(row);
    }

    # Loads the children of every key in one query.
    frame eager(this: *HasMany<TChild>, parentKeys: *Array<long>) ret Related<TChild> {
        return eagerLoad<TChild>(this.related, this.foreignKey, parentKeys, this.foreignOf);
    }

    # Keeps parents with at least one child (Laravel's has), matching the
    # parents' `localKey` column.
    frame has<TParent>(this: *HasMany<TChild>, parents: *ModelQuery<TParent>, localKey: string) ret *ModelQuery<TParent> {
        return parents.whereRelated(false, relatedTable<TChild>(this.related), this.foreignKey, localKey);
    }

    frame doesntHave<TParent>(this: *HasMany<TChild>, parents: *ModelQuery<TParent>, localKey: string) ret *ModelQuery<TParent> {
        return parents.whereRelated(true, relatedTable<TChild>(this.related), this.foreignKey, localKey);
    }
}

# A parent's single child, as Laravel's hasOne.
struct HasOne<TChild> {
    children: HasMany<TChild>,

    frame new(related: Lambda<ModelQuery<TChild>>(), foreignKey: string, foreignOf: Func<long>(*TChild)) ret HasOne<TChild> {
        return HasOne<TChild> { children: HasMany<TChild>.new(related, foreignKey, foreignOf) };
    }

    frame query(this: *HasOne<TChild>, parentKey: long) ret ModelQuery<TChild> {
        return this.children.query(parentKey);
    }

    frame get(this: *HasOne<TChild>, parentKey: long) ret Option<TChild> {
        local query: ModelQuery<TChild> = this.children.query(parentKey);
        local owner: *ModelQuery<TChild> = &query;
        defer owner.destroy();
        return query.first();
    }

    frame create(this: *HasOne<TChild>, parentKey: long, row: *SqlRow) ret long {
        return this.children.create(parentKey, row);
    }

    frame eager(this: *HasOne<TChild>, parentKeys: *Array<long>) ret Related<TChild> {
        return this.children.eager(parentKeys);
    }
}

# The model a child's foreign key refers to, as Laravel's belongsTo.
# `ownerKey` is the referenced column, usually "id", and `keyOf` reads it
# from a loaded owner for eager loading.
struct BelongsTo<TOwner> {
    related: Lambda<ModelQuery<TOwner>>(),
    ownerKey: string,
    keyOf: Func<long>(*TOwner),

    frame new(related: Lambda<ModelQuery<TOwner>>(), ownerKey: string, keyOf: Func<long>(*TOwner)) ret BelongsTo<TOwner> {
        if (ownerKey == nullptr) {
            throw "Missing SQL identifier";
        }
        return BelongsTo<TOwner> { related: related, ownerKey: ownerKey, keyOf: keyOf };
    }

    frame get(this: *BelongsTo<TOwner>, foreignValue: long) ret Option<TOwner> {
        local query: ModelQuery<TOwner> = this.related();
        local owner: *ModelQuery<TOwner> = &query;
        defer owner.destroy();
        return query.where(this.ownerKey, SqlValue.Integer(foreignValue)).first();
    }

    # Loads the owners for every foreign key value in one query.
    frame eager(this: *BelongsTo<TOwner>, foreignValues: *Array<long>) ret Related<TOwner> {
        return eagerLoad<TOwner>(this.related, this.ownerKey, foreignValues, this.keyOf);
    }
}

# Models linked through a pivot table, as Laravel's belongsToMany. The
# pivot's `foreignPivotKey` holds the parent key and `relatedPivotKey` the
# related model's `relatedKey`.
struct BelongsToMany<TRelated> {
    related: Lambda<ModelQuery<TRelated>>(),
    pivot: string,
    foreignPivotKey: string,
    relatedPivotKey: string,
    relatedKey: string,

    frame new(related: Lambda<ModelQuery<TRelated>>(), pivot: string, foreignPivotKey: string, relatedPivotKey: string, relatedKey: string) ret BelongsToMany<TRelated> {
        if ((pivot == nullptr) || (foreignPivotKey == nullptr) || (relatedPivotKey == nullptr) || (relatedKey == nullptr)) {
            throw "Missing SQL identifier";
        }
        return BelongsToMany<TRelated> { related: related, pivot: pivot, foreignPivotKey: foreignPivotKey, relatedPivotKey: relatedPivotKey, relatedKey: relatedKey };
    }

    frame query(this: *BelongsToMany<TRelated>, parentKey: long) ret ModelQuery<TRelated> {
        local query: ModelQuery<TRelated> = this.related();
        query.whereInPivot(this.relatedKey, this.pivot, this.relatedPivotKey, this.foreignPivotKey, SqlValue.Integer(parentKey));
        return query;
    }

    frame get(this: *BelongsToMany<TRelated>, parentKey: long) ret ModelCollection<TRelated> {
        local query: ModelQuery<TRelated> = this.query(parentKey);
        local owner: *ModelQuery<TRelated> = &query;
        defer owner.destroy();
        return query.get();
    }

    frame database(this: *BelongsToMany<TRelated>) ret *SQLite {
        local query: ModelQuery<TRelated> = this.related();
        local database: *SQLite = query.database;
        query.destroy();
        return database;
    }

    # Runs `INSERT OR IGNORE`/`DELETE` on the pivot for one pair, or for every
    # related key of the parent when `relatedKey` is negative and deleting.
    frame pivotStatement(this: *BelongsToMany<TRelated>, insert: bool, parentKey: long, relatedValue: long, all: bool) ret int {
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        if (insert) {
            sql.append("INSERT INTO ");
            appendIdentifiers(&sql, this.pivot, false, "");
            sql.append(" (");
            appendIdentifiers(&sql, this.foreignPivotKey, false, "");
            sql.appendChar(',');
            appendIdentifiers(&sql, this.relatedPivotKey, false, "");
            sql.append(") SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM ");
            appendIdentifiers(&sql, this.pivot, false, "");
            sql.append(" WHERE ");
            appendIdentifiers(&sql, this.foreignPivotKey, false, "");
            sql.append(" = ? AND ");
            appendIdentifiers(&sql, this.relatedPivotKey, false, "");
            sql.append(" = ?)");
        } else {
            sql.append("DELETE FROM ");
            appendIdentifiers(&sql, this.pivot, false, "");
            sql.append(" WHERE ");
            appendIdentifiers(&sql, this.foreignPivotKey, false, "");
            sql.append(" = ?");
            if (!all) {
                sql.append(" AND ");
                appendIdentifiers(&sql, this.relatedPivotKey, false, "");
                sql.append(" = ?");
            }
        }
        local database: *SQLite = this.database();
        local statement: Statement = database.prepare(sql.toString());
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        statement.bindInt(1, parentKey);
        if (insert) {
            statement.bindInt(2, relatedValue);
            statement.bindInt(3, parentKey);
            statement.bindInt(4, relatedValue);
        } else if (!all) {
            statement.bindInt(2, relatedValue);
        }
        statement.step();
        return database.changes();
    }

    # Links a related model; an existing link is kept.
    frame attach(this: *BelongsToMany<TRelated>, parentKey: long, relatedValue: long) {
        this.pivotStatement(true, parentKey, relatedValue, false);
    }

    # Removes one link and returns how many pivot rows were deleted.
    frame detach(this: *BelongsToMany<TRelated>, parentKey: long, relatedValue: long) ret int {
        return this.pivotStatement(false, parentKey, relatedValue, false);
    }

    frame detachAll(this: *BelongsToMany<TRelated>, parentKey: long) ret int {
        return this.pivotStatement(false, parentKey, 0, true);
    }

    # Makes the parent's links exactly `relatedValues`, in one transaction.
    frame sync(this: *BelongsToMany<TRelated>, parentKey: long, relatedValues: *Array<long>) {
        local database: *SQLite = this.database();
        database.begin();
        try {
            this.detachAll(parentKey);
            loop (local i: int = 0; i < relatedValues.len(); i = i + 1) {
                this.attach(parentKey, relatedValues.get(i));
            }
        } catch (message: string) {
            database.rollback();
            throw message;
        }
        database.commit();
    }
}
