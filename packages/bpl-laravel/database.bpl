import [SQLite], [Statement] from "bpl-sqlite";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import [Console] from "./src/console.bpl";
import [Environment] from "./src/environment.bpl";
import malloc, free, printf, strcmp, strlen, strncmp from "std/c.bpl";

extern sqlite3_get_autocommit(db: *void) ret int;

export [Schema];
export [Blueprint];
export [ColumnDefinition];
export [Migration];
export [Migrator];
export [MigrationStatus];
export [MigrationCommands];
export [Seeders];
export [Seeder];

frame schemaIdentifierChar(ch: char) ret bool {
    return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '_');
}

# Schema identifiers are restricted to letters, digits and underscores, and
# are always quoted, so SQL keywords remain usable as column names.
frame checkIdentifier(name: string) {
    if ((name == nullptr) || (name[0] == 0)) {
        throw "Invalid schema identifier";
    }
    local i: int = 0;
    loop (name[i] != 0) {
        if (!schemaIdentifierChar(name[i]) || (i >= 128)) {
            throw "Invalid schema identifier";
        }
        i = i + 1;
    }
}

frame appendQuoted(out: *StringBuilder, name: string) {
    checkIdentifier(name);
    out.appendChar('"');
    out.append(name);
    out.appendChar('"');
}

# Appends a comma-separated identifier list such as "user_id,created_at".
# With `separator` set, the names are joined with that text without quotes,
# which builds Laravel's conventional index names.
frame appendColumnList(out: *StringBuilder, columns: string, separator: string) {
    if ((columns == nullptr) || (columns[0] == 0)) {
        throw "Invalid schema identifier";
    }
    local i: int = 0;
    loop {
        local start: int = i;
        if (separator == nullptr) {
            out.appendChar('"');
        }
        loop (schemaIdentifierChar(columns[i])) {
            out.appendChar(columns[i]);
            i = i + 1;
        }
        if ((i == start) || ((i - start) > 128)) {
            throw "Invalid schema identifier";
        }
        if (separator == nullptr) {
            out.appendChar('"');
        }
        if (columns[i] == 0) {
            return;
        }
        if (columns[i] != ',') {
            throw "Invalid schema identifier";
        }
        if (separator == nullptr) {
            out.appendChar(',');
        } else {
            out.append(separator);
        }
        i = i + 1;
    }
}

frame appendTextLiteral(out: *StringBuilder, text: string) {
    if (text == nullptr) {
        throw "Invalid default value";
    }
    out.appendChar('\'');
    local i: int = 0;
    loop (text[i] != 0) {
        if (text[i] == '\'') {
            out.appendChar('\'');
        }
        out.appendChar(text[i]);
        i = i + 1;
    }
    out.appendChar('\'');
}

frame ownedCopy(text: string) ret String {
    checkIdentifier(text);
    return String.new(text);
}

# A column added by a Blueprint. Modifiers return the same definition so they
# can be chained: `table.string("email", 255).nullable().unique();`.
# Definitions are heap allocated and stay valid until the Blueprint is destroyed.
struct ColumnDefinition {
    name: String,
    sqlType: string,
    isNullable: bool,
    isUnique: bool,
    isIndexed: bool,
    isPrimary: bool,
    autoIncrement: bool,
    defaultSql: String,
    foreignTable: String,
    foreignColumn: String,
    onDeleteAction: string,
    onUpdateAction: string,
    blueprint: *Blueprint,

    frame destroy(this: *ColumnDefinition) {
        this.name.destroy();
        this.defaultSql.destroy();
        this.foreignTable.destroy();
        this.foreignColumn.destroy();
    }

    frame nullable(this: *ColumnDefinition) ret *ColumnDefinition {
        if (this.isPrimary) {
            throw "A primary key column cannot be nullable";
        }
        this.isNullable = true;
        return this;
    }

    frame unique(this: *ColumnDefinition) ret *ColumnDefinition {
        this.isUnique = true;
        return this;
    }

    frame index(this: *ColumnDefinition) ret *ColumnDefinition {
        this.isIndexed = true;
        return this;
    }

    frame primary(this: *ColumnDefinition) ret *ColumnDefinition {
        if (!this.blueprint.creating) {
            throw "SQLite cannot add a primary key to an existing table";
        }
        if (this.isNullable) {
            throw "A primary key column cannot be nullable";
        }
        this.isPrimary = true;
        return this;
    }

    frame setDefault(this: *ColumnDefinition, sql: *StringBuilder) {
        this.defaultSql.destroy();
        this.defaultSql = String.new(sql.toString());
    }

    frame defaultInt(this: *ColumnDefinition, value: long) ret *ColumnDefinition {
        local sql: StringBuilder = StringBuilder.new(24);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.appendLong(value);
        this.setDefault(&sql);
        return this;
    }

    frame defaultBool(this: *ColumnDefinition, value: bool) ret *ColumnDefinition {
        if (value) {
            return this.defaultInt(1);
        }
        return this.defaultInt(0);
    }

    frame defaultText(this: *ColumnDefinition, value: string) ret *ColumnDefinition {
        local sql: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        appendTextLiteral(&sql, value);
        this.setDefault(&sql);
        return this;
    }

    # Stores CURRENT_TIMESTAMP as the default, like Laravel's useCurrent().
    frame useCurrent(this: *ColumnDefinition) ret *ColumnDefinition {
        this.defaultSql.destroy();
        this.defaultSql = String.new("CURRENT_TIMESTAMP");
        return this;
    }

    # References `column` on `table`. foreignId(...).constrained("users")
    # is shorthand for references("id").on("users").
    frame references(this: *ColumnDefinition, column: string) ret *ColumnDefinition {
        local copy: String = ownedCopy(column);
        this.foreignColumn.destroy();
        this.foreignColumn = copy;
        return this;
    }

    frame on(this: *ColumnDefinition, table: string) ret *ColumnDefinition {
        local copy: String = ownedCopy(table);
        this.foreignTable.destroy();
        this.foreignTable = copy;
        return this;
    }

    frame constrained(this: *ColumnDefinition, table: string) ret *ColumnDefinition {
        return this.references("id").on(table);
    }

    frame requireForeign(this: *ColumnDefinition) {
        if (this.foreignTable.data == nullptr) {
            throw "Declare the referenced table before its foreign key actions";
        }
    }

    frame cascadeOnDelete(this: *ColumnDefinition) ret *ColumnDefinition {
        this.requireForeign();
        this.onDeleteAction = "CASCADE";
        return this;
    }

    frame restrictOnDelete(this: *ColumnDefinition) ret *ColumnDefinition {
        this.requireForeign();
        this.onDeleteAction = "RESTRICT";
        return this;
    }

    frame nullOnDelete(this: *ColumnDefinition) ret *ColumnDefinition {
        this.requireForeign();
        this.onDeleteAction = "SET NULL";
        return this;
    }

    frame cascadeOnUpdate(this: *ColumnDefinition) ret *ColumnDefinition {
        this.requireForeign();
        this.onUpdateAction = "CASCADE";
        return this;
    }

    frame appendDefinition(this: *ColumnDefinition, out: *StringBuilder) {
        appendQuoted(out, this.name.data);
        out.appendChar(' ');
        out.append(this.sqlType);
        if (this.isPrimary) {
            out.append(" PRIMARY KEY");
            if (this.autoIncrement) {
                out.append(" AUTOINCREMENT");
            }
        }
        if (!this.isNullable) {
            out.append(" NOT NULL");
        }
        if (this.defaultSql.data != nullptr) {
            out.append(" DEFAULT ");
            out.append(this.defaultSql.data);
        }
        if (this.foreignTable.data != nullptr) {
            out.append(" REFERENCES ");
            appendQuoted(out, this.foreignTable.data);
            out.appendChar('(');
            if (this.foreignColumn.data == nullptr) {
                out.append("\"id\"");
            } else {
                appendQuoted(out, this.foreignColumn.data);
            }
            out.appendChar(')');
            if (this.onDeleteAction != nullptr) {
                out.append(" ON DELETE ");
                out.append(this.onDeleteAction);
            }
            if (this.onUpdateAction != nullptr) {
                out.append(" ON UPDATE ");
                out.append(this.onUpdateAction);
            }
        }
    }
}

# Table-level operations in declaration order. ADD_COLUMN refers to a column
# by index. The other kinds use `first` and, for renames, `second`.
global COMMAND_ADD_COLUMN: int = 1;
global COMMAND_INDEX: int = 2;
global COMMAND_UNIQUE: int = 3;
global COMMAND_PRIMARY: int = 4;
global COMMAND_DROP_COLUMN: int = 5;
global COMMAND_RENAME_COLUMN: int = 6;
global COMMAND_DROP_INDEX: int = 7;

struct TableCommand {
    kind: int,
    column: int,
    first: String,
    second: String,

    frame destroy(this: *TableCommand) {
        this.first.destroy();
        this.second.destroy();
    }
}

# Collects the columns and commands for one table. Schema.create and
# Schema.table pass a borrowed Blueprint to the caller's callback and compile
# it afterwards.
struct Blueprint {
    table: String,
    creating: bool,
    columns: Array<*ColumnDefinition>,
    commands: Array<TableCommand>,

    frame new(table: string, creating: bool) ret Blueprint {
        return Blueprint { table: ownedCopy(table), creating: creating, columns: Array<*ColumnDefinition>.new(4), commands: Array<TableCommand>.new(4) };
    }

    frame destroy(this: *Blueprint) {
        loop (local i: int = 0; i < this.columns.len(); i = i + 1) {
            local column: *ColumnDefinition = this.columns.get(i);
            column.destroy();
            free(cast<*void>(column));
        }
        this.columns.destroy();
        loop (local i: int = 0; i < this.commands.len(); i = i + 1) {
            this.commands.getRef(i).destroy();
        }
        this.commands.destroy();
        this.table.destroy();
    }

    frame pushCommand(this: *Blueprint, kind: int, column: int, first: string, second: string) {
        local command: TableCommand = TableCommand { kind: kind, column: column, first: String.new(first), second: String.new(second) };
        this.commands.push(command);
    }

    frame addColumn(this: *Blueprint, name: string, sqlType: string) ret *ColumnDefinition {
        checkIdentifier(name);
        loop (local i: int = 0; i < this.columns.len(); i = i + 1) {
            if (strcmp(this.columns.get(i).name.data, name) == 0) {
                throw "Duplicate column in blueprint";
            }
        }
        local column: *ColumnDefinition = cast<*ColumnDefinition>(malloc(sizeof<ColumnDefinition>()));
        if (column == nullptr) {
            throw "Cannot allocate column definition";
        }
        column.name = String.new(name);
        column.sqlType = sqlType;
        column.isNullable = false;
        column.isUnique = false;
        column.isIndexed = false;
        column.isPrimary = false;
        column.autoIncrement = false;
        column.defaultSql = String.new(nullptr);
        column.foreignTable = String.new(nullptr);
        column.foreignColumn = String.new(nullptr);
        column.onDeleteAction = nullptr;
        column.onUpdateAction = nullptr;
        column.blueprint = this;
        this.columns.push(column);
        this.pushCommand(COMMAND_ADD_COLUMN, this.columns.len() - 1, nullptr, nullptr);
        return column;
    }

    # An auto-incrementing integer primary key named `id`.
    frame id(this: *Blueprint) ret *ColumnDefinition {
        return this.increments("id");
    }

    frame increments(this: *Blueprint, name: string) ret *ColumnDefinition {
        local column: *ColumnDefinition = this.addColumn(name, "integer");
        column.primary();
        column.autoIncrement = true;
        return column;
    }

    frame integer(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "integer");
    }

    frame bigInteger(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "integer");
    }

    # An integer column intended as a foreign key; chain constrained(table).
    frame foreignId(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "integer");
    }

    # SQLite does not enforce varchar lengths; the length is accepted for
    # Laravel compatibility and must be positive.
    frame string(this: *Blueprint, name: string, length: int) ret *ColumnDefinition {
        if (length < 1) {
            throw "String column length must be positive";
        }
        return this.addColumn(name, "varchar");
    }

    frame text(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "text");
    }

    # SQLite has one text type, so these match Laravel's SQLite grammar.
    frame mediumText(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "text");
    }

    frame longText(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "text");
    }

    frame boolean(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "tinyint(1)");
    }

    frame double(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "double");
    }

    frame decimal(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "numeric");
    }

    frame date(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "date");
    }

    frame dateTime(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "datetime");
    }

    frame timestamp(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "datetime");
    }

    # Laravel's SQLite grammar stores UUIDs and ULIDs as varchar.
    frame uuid(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "varchar");
    }

    frame ulid(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "varchar");
    }

    # `{name}_type` and `{name}_id` columns with a composite index, as
    # Laravel's morphs(); `idType` is "integer" or "varchar" (uuidMorphs).
    frame addMorphs(this: *Blueprint, name: string, idType: string, nullable: bool) {
        local typeColumn: StringBuilder = StringBuilder.new(32);
        local typeOwner: *StringBuilder = &typeColumn;
        defer typeOwner.destroy();
        typeColumn.append(name);
        typeColumn.append("_type");
        local idColumn: StringBuilder = StringBuilder.new(32);
        local idOwner: *StringBuilder = &idColumn;
        defer idOwner.destroy();
        idColumn.append(name);
        idColumn.append("_id");
        local first: *ColumnDefinition = this.addColumn(typeColumn.toString(), "varchar");
        local second: *ColumnDefinition = this.addColumn(idColumn.toString(), idType);
        if (nullable) {
            first.nullable();
            second.nullable();
        }
        typeColumn.appendChar(',');
        typeColumn.append(idColumn.toString());
        this.index(typeColumn.toString(), nullptr);
    }

    frame morphs(this: *Blueprint, name: string) {
        this.addMorphs(name, "integer", false);
    }

    frame nullableMorphs(this: *Blueprint, name: string) {
        this.addMorphs(name, "integer", true);
    }

    frame uuidMorphs(this: *Blueprint, name: string) {
        this.addMorphs(name, "varchar", false);
    }

    frame json(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "text");
    }

    frame binary(this: *Blueprint, name: string) ret *ColumnDefinition {
        return this.addColumn(name, "blob");
    }

    # Nullable created_at and updated_at columns.
    frame timestamps(this: *Blueprint) {
        this.timestamp("created_at").nullable();
        this.timestamp("updated_at").nullable();
    }

    frame softDeletes(this: *Blueprint) ret *ColumnDefinition {
        return this.timestamp("deleted_at").nullable();
    }

    # Composite indexes take a comma-separated column list. A null name uses
    # Laravel's `{table}_{columns}_{index|unique}` convention.
    frame index(this: *Blueprint, columns: string, name: string) {
        this.pushCommand(COMMAND_INDEX, -1, columns, name);
    }

    frame unique(this: *Blueprint, columns: string, name: string) {
        this.pushCommand(COMMAND_UNIQUE, -1, columns, name);
    }

    frame primary(this: *Blueprint, columns: string) {
        if (!this.creating) {
            throw "SQLite cannot add a primary key to an existing table";
        }
        this.pushCommand(COMMAND_PRIMARY, -1, columns, nullptr);
    }

    frame dropColumn(this: *Blueprint, name: string) {
        if (this.creating) {
            throw "Cannot drop a column while creating a table";
        }
        checkIdentifier(name);
        this.pushCommand(COMMAND_DROP_COLUMN, -1, name, nullptr);
    }

    frame renameColumn(this: *Blueprint, current: string, target: string) {
        if (this.creating) {
            throw "Cannot rename a column while creating a table";
        }
        checkIdentifier(current);
        checkIdentifier(target);
        this.pushCommand(COMMAND_RENAME_COLUMN, -1, current, target);
    }

    frame dropIndex(this: *Blueprint, name: string) {
        checkIdentifier(name);
        this.pushCommand(COMMAND_DROP_INDEX, -1, name, nullptr);
    }

    frame dropUnique(this: *Blueprint, name: string) {
        this.dropIndex(name);
    }

    frame appendIndexName(this: *Blueprint, out: *StringBuilder, columns: string, name: string, suffix: string) {
        if (name != nullptr) {
            appendQuoted(out, name);
            return;
        }
        out.appendChar('"');
        out.append(this.table.data);
        out.appendChar('_');
        appendColumnList(out, columns, "_");
        out.appendChar('_');
        out.append(suffix);
        out.appendChar('"');
    }

    frame indexStatement(this: *Blueprint, columns: string, name: string, isUnique: bool) ret String {
        local sql: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        if (isUnique) {
            sql.append("CREATE UNIQUE INDEX ");
            this.appendIndexName(&sql, columns, name, "unique");
        } else {
            sql.append("CREATE INDEX ");
            this.appendIndexName(&sql, columns, name, "index");
        }
        sql.append(" ON ");
        appendQuoted(&sql, this.table.data);
        sql.append(" (");
        appendColumnList(&sql, columns, nullptr);
        sql.appendChar(')');
        return String.new(sql.toString());
    }

    frame columnIndexes(this: *Blueprint, column: *ColumnDefinition, out: *Array<String>) {
        if (column.isUnique) {
            out.push(this.indexStatement(column.name.data, nullptr, true));
        }
        if (column.isIndexed) {
            out.push(this.indexStatement(column.name.data, nullptr, false));
        }
    }

    frame createStatement(this: *Blueprint) ret String {
        local sql: StringBuilder = StringBuilder.new(256);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("CREATE TABLE ");
        appendQuoted(&sql, this.table.data);
        sql.append(" (");
        if (this.columns.len() == 0) {
            throw "A table needs at least one column";
        }
        local primaryColumns: int = 0;
        loop (local i: int = 0; i < this.columns.len(); i = i + 1) {
            local column: *ColumnDefinition = this.columns.get(i);
            if (i > 0) {
                sql.append(", ");
            }
            column.appendDefinition(&sql);
            if (column.isPrimary) {
                primaryColumns = primaryColumns + 1;
            }
        }
        loop (local i: int = 0; i < this.commands.len(); i = i + 1) {
            local command: *TableCommand = this.commands.getRef(i);
            if (command.kind == COMMAND_PRIMARY) {
                primaryColumns = primaryColumns + 1;
                sql.append(", PRIMARY KEY (");
                appendColumnList(&sql, command.first.data, nullptr);
                sql.appendChar(')');
            }
        }
        if (primaryColumns > 1) {
            throw "A table can declare only one primary key";
        }
        sql.appendChar(')');
        return String.new(sql.toString());
    }

    frame addColumnStatement(this: *Blueprint, column: *ColumnDefinition) ret String {
        if (column.isPrimary) {
            throw "SQLite cannot add a primary key to an existing table";
        }
        if (!column.isNullable && (column.defaultSql.data == nullptr)) {
            throw "A column added to an existing table must be nullable or have a default";
        }
        local sql: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("ALTER TABLE ");
        appendQuoted(&sql, this.table.data);
        sql.append(" ADD COLUMN ");
        column.appendDefinition(&sql);
        return String.new(sql.toString());
    }

    frame alterStatement(this: *Blueprint, command: *TableCommand) ret String {
        local sql: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        if (command.kind == COMMAND_DROP_COLUMN) {
            sql.append("ALTER TABLE ");
            appendQuoted(&sql, this.table.data);
            sql.append(" DROP COLUMN ");
            appendQuoted(&sql, command.first.data);
        } else if (command.kind == COMMAND_RENAME_COLUMN) {
            sql.append("ALTER TABLE ");
            appendQuoted(&sql, this.table.data);
            sql.append(" RENAME COLUMN ");
            appendQuoted(&sql, command.first.data);
            sql.append(" TO ");
            appendQuoted(&sql, command.second.data);
        } else {
            sql.append("DROP INDEX ");
            appendQuoted(&sql, command.first.data);
        }
        return String.new(sql.toString());
    }

    # Compiles the blueprint into SQL statements in declaration order. Index
    # modifiers on a column follow the statement that creates the column.
    frame toSql(this: *Blueprint) ret Array<String> {
        local statements: Array<String> = Array<String>.new(4);
        local done: bool = false;
        local completed: *bool = &done;
        local owner: *Array<String> = &statements;
        defer {
            if (!completed[0]) {
                loop (owner.len() > 0) {
                    local statement: String = owner.pop();
                    statement.destroy();
                }
                owner.destroy();
            }
        }
        if (this.creating) {
            statements.push(this.createStatement());
        }
        loop (local i: int = 0; i < this.commands.len(); i = i + 1) {
            local command: *TableCommand = this.commands.getRef(i);
            if (command.kind == COMMAND_ADD_COLUMN) {
                local column: *ColumnDefinition = this.columns.get(command.column);
                if (!this.creating) {
                    statements.push(this.addColumnStatement(column));
                }
                this.columnIndexes(column, &statements);
            } else if (command.kind == COMMAND_INDEX) {
                statements.push(this.indexStatement(command.first.data, command.second.data, false));
            } else if (command.kind == COMMAND_UNIQUE) {
                statements.push(this.indexStatement(command.first.data, command.second.data, true));
            } else if (command.kind != COMMAND_PRIMARY) {
                statements.push(this.alterStatement(command));
            }
        }
        done = true;
        return statements;
    }
}

frame destroyStatements(statements: *Array<String>) {
    loop (statements.len() > 0) {
        local statement: String = statements.pop();
        statement.destroy();
    }
    statements.destroy();
}

# Schema operations on a borrowed SQLite connection. Migrations receive a
# Schema and can reach the connection through `schema.db` for data changes.
struct Schema {
    db: *SQLite,

    frame new(db: *SQLite) ret Schema {
        if (db == nullptr) {
            throw "Missing schema connection";
        }
        return Schema { db: db };
    }

    frame build(this: *Schema, table: string, creating: bool, configure: Lambda<void>(*Blueprint)) {
        local blueprint: Blueprint = Blueprint.new(table, creating);
        local owner: *Blueprint = &blueprint;
        defer owner.destroy();
        configure(&blueprint);
        local statements: Array<String> = blueprint.toSql();
        local statementsOwner: *Array<String> = &statements;
        defer destroyStatements(statementsOwner);
        loop (local i: int = 0; i < statements.len(); i = i + 1) {
            this.db.exec(statements.getRef(i).data);
        }
    }

    frame create(this: *Schema, table: string, configure: Lambda<void>(*Blueprint)) {
        this.build(table, true, configure);
    }

    frame table(this: *Schema, table: string, configure: Lambda<void>(*Blueprint)) {
        this.build(table, false, configure);
    }

    frame dropStatement(this: *Schema, table: string, ifExists: bool) {
        local sql: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("DROP TABLE ");
        if (ifExists) {
            sql.append("IF EXISTS ");
        }
        appendQuoted(&sql, table);
        this.db.exec(sql.toString());
    }

    frame drop(this: *Schema, table: string) {
        this.dropStatement(table, false);
    }

    frame dropIfExists(this: *Schema, table: string) {
        this.dropStatement(table, true);
    }

    frame rename(this: *Schema, current: string, target: string) {
        local sql: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &sql;
        defer owner.destroy();
        sql.append("ALTER TABLE ");
        appendQuoted(&sql, current);
        sql.append(" RENAME TO ");
        appendQuoted(&sql, target);
        this.db.exec(sql.toString());
    }

    frame hasTable(this: *Schema, table: string) ret bool {
        checkIdentifier(table);
        local query: Statement = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
        local owner: *Statement = &query;
        defer owner.close();
        query.bindText(1, table);
        return query.step();
    }

    frame hasColumn(this: *Schema, table: string, column: string) ret bool {
        checkIdentifier(table);
        checkIdentifier(column);
        local query: Statement = this.db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=?");
        local owner: *Statement = &query;
        defer owner.close();
        query.bindText(1, table).bindText(2, column);
        return query.step();
    }

    frame hasIndex(this: *Schema, index: string) ret bool {
        checkIdentifier(index);
        local query: Statement = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?");
        local owner: *Statement = &query;
        defer owner.close();
        query.bindText(1, index);
        return query.step();
    }

    # Drops every view and table, including the migrations repository.
    frame dropAllTables(this: *Schema) {
        local names: Array<String> = Array<String>.new(8);
        local kinds: Array<bool> = Array<bool>.new(8);
        local namesOwner: *Array<String> = &names;
        local kindsOwner: *Array<bool> = &kinds;
        defer {
            destroyStatements(namesOwner);
            kindsOwner.destroy();
        }
        local query: Statement = this.db.prepare("SELECT name, type='view' FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type='table'");
        local queryOwner: *Statement = &query;
        defer queryOwner.close();
        loop (query.step()) {
            names.push(String.new(query.text(0)));
            kinds.push(query.integer(1) != 0);
        }
        query.close();
        this.db.exec("PRAGMA foreign_keys = OFF");
        local schema: *Schema = this;
        defer {
            try {
                schema.db.exec("PRAGMA foreign_keys = ON");
            } catch {
            }
        }
        this.db.begin();
        local committed: bool = false;
        local done: *bool = &committed;
        defer {
            if (!done[0]) {
                try {
                    schema.db.rollback();
                } catch {
                }
            }
        }
        loop (local i: int = 0; i < names.len(); i = i + 1) {
            local sql: StringBuilder = StringBuilder.new(64);
            if (kinds.get(i)) {
                sql.append("DROP VIEW ");
            } else {
                sql.append("DROP TABLE ");
            }
            sql.appendChar('"');
            sql.append(names.getRef(i).data);
            sql.appendChar('"');
            try {
                this.db.exec(sql.toString());
            } catch {
                sql.destroy();
                throw "Cannot drop database tables";
            }
            sql.destroy();
        }
        this.db.commit();
        committed = true;
    }
}

# A named, reversible migration. Names are borrowed and ordered by
# registration; use Laravel's timestamp prefixes to keep the order clear.
struct Migration {
    name: string,
    up: Lambda<void>(*Schema),
    down: Lambda<void>(*Schema),
}

# Status rows borrow migration names from the Migrator.
struct MigrationStatus {
    name: string,
    ran: bool,
    batch: long,
}

struct RanMigration {
    name: String,
    batch: long,

    frame destroy(this: *RanMigration) {
        this.name.destroy();
    }
}

frame destroyRan(ran: *Array<RanMigration>) {
    loop (ran.len() > 0) {
        local entry: RanMigration = ran.pop();
        entry.destroy();
    }
    ran.destroy();
}

struct MigrationTransaction {
    db: *SQLite,
    committed: bool,

    frame destroy(this: *MigrationTransaction) {
        if (!this.committed) {
            this.db.migration_running = false;
            try {
                this.db.rollback();
            } catch {
            }
        }
    }
}

# Runs registered migrations in batches recorded in Laravel's `migrations`
# table (id, migration, batch). Each migration runs in its own transaction.
struct Migrator {
    db: *SQLite,
    migrations: Array<Migration>,
    verbose: bool,

    frame new(db: *SQLite) ret Migrator {
        if (db == nullptr) {
            throw "Missing migration connection";
        }
        return Migrator { db: db, migrations: Array<Migration>.new(4), verbose: false };
    }

    frame destroy(this: *Migrator) {
        this.migrations.destroy();
    }

    frame add(this: *Migrator, name: string, up: Lambda<void>(*Schema), down: Lambda<void>(*Schema)) {
        if ((name == nullptr) || (strlen(name) < 1) || (strlen(name) > 255)) {
            throw "Invalid migration name";
        }
        loop (local i: int = 0; i < this.migrations.len(); i = i + 1) {
            if (strcmp(this.migrations.get(i).name, name) == 0) {
                throw "Duplicate migration name";
            }
        }
        this.migrations.push(Migration { name: name, up: up, down: down });
    }

    frame install(this: *Migrator) {
        this.db.exec("CREATE TABLE IF NOT EXISTS \"migrations\" (\"id\" integer PRIMARY KEY AUTOINCREMENT NOT NULL, \"migration\" varchar NOT NULL, \"batch\" integer NOT NULL)");
    }

    frame repositoryExists(this: *Migrator) ret bool {
        local schema: Schema = Schema.new(this.db);
        return schema.hasTable("migrations");
    }

    # Ran migrations ordered from the most recent: batch, then insertion.
    frame ran(this: *Migrator) ret Array<RanMigration> {
        local result: Array<RanMigration> = Array<RanMigration>.new(8);
        if (!this.repositoryExists()) {
            return result;
        }
        local owner: *Array<RanMigration> = &result;
        local done: bool = false;
        local completed: *bool = &done;
        defer {
            if (!completed[0]) {
                destroyRan(owner);
            }
        }
        local query: Statement = this.db.prepare("SELECT migration, batch FROM migrations ORDER BY batch DESC, id DESC");
        local queryOwner: *Statement = &query;
        defer queryOwner.close();
        loop (query.step()) {
            result.push(RanMigration { name: String.new(query.text(0)), batch: query.integer(1) });
        }
        done = true;
        return result;
    }

    frame registered(this: *Migrator, name: string) ret int {
        loop (local i: int = 0; i < this.migrations.len(); i = i + 1) {
            if (strcmp(this.migrations.get(i).name, name) == 0) {
                return i;
            }
        }
        return -1;
    }

    frame lastBatch(this: *Migrator) ret long {
        local query: Statement = this.db.prepare("SELECT COALESCE(MAX(batch), 0) FROM migrations");
        local owner: *Statement = &query;
        defer owner.close();
        query.step();
        return query.integer(0);
    }

    frame transact(this: *Migrator, migration: Migration, batch: long, applying: bool) {
        this.db.begin();
        local transaction: MigrationTransaction = MigrationTransaction { db: this.db, committed: false };
        local owner: *MigrationTransaction = &transaction;
        defer owner.destroy();
        local schema: Schema = Schema.new(this.db);
        this.db.migration_running = true;
        if (applying) {
            migration.up(&schema);
        } else {
            migration.down(&schema);
        }
        this.db.migration_running = false;
        if (sqlite3_get_autocommit(this.db.handle) != 0) {
            throw "Migration changed its transaction";
        }
        local record: Statement = Statement.new();
        if (applying) {
            record = this.db.prepare("INSERT INTO migrations(migration, batch) VALUES(?, ?)");
            record.bindText(1, migration.name).bindInt(2, batch);
        } else {
            record = this.db.prepare("DELETE FROM migrations WHERE migration=?");
            record.bindText(1, migration.name);
        }
        local recordOwner: *Statement = &record;
        defer recordOwner.close();
        record.step();
        record.close();
        this.db.commit();
        transaction.committed = true;
    }

    # Applies pending migrations in registration order. All of them share one
    # new batch, or each receives its own batch when `step` is set. Returns
    # the number of migrations applied.
    frame run(this: *Migrator, step: bool) ret int {
        this.install();
        local ran: Array<RanMigration> = this.ran();
        local ranOwner: *Array<RanMigration> = &ran;
        defer destroyRan(ranOwner);
        loop (local i: int = 0; i < ran.len(); i = i + 1) {
            if (this.registered(ran.getRef(i).name.data) < 0) {
                throw "A ran migration is no longer registered";
            }
        }
        local batch: long = this.lastBatch() + 1;
        local applied: int = 0;
        loop (local i: int = 0; i < this.migrations.len(); i = i + 1) {
            local migration: Migration = this.migrations.get(i);
            local pending: bool = true;
            loop (local j: int = 0; j < ran.len(); j = j + 1) {
                if (strcmp(ran.getRef(j).name.data, migration.name) == 0) {
                    pending = false;
                    break;
                }
            }
            if (!pending) {
                continue;
            }
            this.transact(migration, batch, true);
            if (this.verbose) {
                printf("Migrated: %s\n", migration.name);
            }
            applied = applied + 1;
            if (step) {
                batch = batch + 1;
            }
        }
        return applied;
    }

    # Rolls back the most recent batch, or the most recent `steps`
    # migrations when `steps` is positive. Returns the number rolled back.
    frame rollback(this: *Migrator, steps: int) ret int {
        if (steps < 0) {
            throw "Rollback steps must not be negative";
        }
        local ran: Array<RanMigration> = this.ran();
        local ranOwner: *Array<RanMigration> = &ran;
        defer destroyRan(ranOwner);
        if (ran.len() == 0) {
            return 0;
        }
        local batch: long = ran.getRef(0).batch;
        local count: int = 0;
        loop (local i: int = 0; i < ran.len(); i = i + 1) {
            local entry: *RanMigration = ran.getRef(i);
            if (steps > 0) {
                if (count == steps) {
                    break;
                }
            } else if (entry.batch != batch) {
                break;
            }
            local index: int = this.registered(entry.name.data);
            if (index < 0) {
                throw "A ran migration is no longer registered";
            }
            local migration: Migration = this.migrations.get(index);
            this.transact(migration, entry.batch, false);
            if (this.verbose) {
                printf("Rolled back: %s\n", migration.name);
            }
            count = count + 1;
        }
        return count;
    }

    # Rolls back every ran migration, most recent first.
    frame reset(this: *Migrator) ret int {
        local ran: Array<RanMigration> = this.ran();
        local total: int = ran.len();
        destroyRan(&ran);
        if (total == 0) {
            return 0;
        }
        return this.rollback(total);
    }

    # Rolls back every migration and applies them again in one new batch.
    frame refresh(this: *Migrator) ret int {
        this.reset();
        return this.run(false);
    }

    # Drops all tables without running down migrations, then migrates.
    frame fresh(this: *Migrator) ret int {
        local schema: Schema = Schema.new(this.db);
        schema.dropAllTables();
        if (this.verbose) {
            printf("Dropped all tables\n");
        }
        return this.run(false);
    }

    # Registered migrations in order, with their batch when they have run.
    frame status(this: *Migrator) ret Array<MigrationStatus> {
        local ran: Array<RanMigration> = this.ran();
        local ranOwner: *Array<RanMigration> = &ran;
        defer destroyRan(ranOwner);
        local result: Array<MigrationStatus> = Array<MigrationStatus>.new(this.migrations.len() + 1);
        loop (local i: int = 0; i < this.migrations.len(); i = i + 1) {
            local name: string = this.migrations.get(i).name;
            local row: MigrationStatus = MigrationStatus { name: name, ran: false, batch: 0 };
            loop (local j: int = 0; j < ran.len(); j = j + 1) {
                if (strcmp(ran.getRef(j).name.data, name) == 0) {
                    row.ran = true;
                    row.batch = ran.getRef(j).batch;
                    break;
                }
            }
            result.push(row);
        }
        return result;
    }
}

global ACTION_MIGRATE: int = 1;
global ACTION_ROLLBACK: int = 2;
global ACTION_RESET: int = 3;
global ACTION_REFRESH: int = 4;
global ACTION_FRESH: int = 5;
global ACTION_STATUS: int = 6;
global ACTION_INSTALL: int = 7;
global ACTION_SEED: int = 8;

# Parses the digits after a `--step=` prefix. Returns -1 when invalid.
frame parseSteps(text: string) ret int {
    local value: int = 0;
    local i: int = 0;
    if (text[0] == 0) {
        return -1;
    }
    loop (text[i] != 0) {
        if ((text[i] < '0') || (text[i] > '9') || (value > 100000)) {
            return -1;
        }
        value = (value * 10) + cast<int>(text[i] - '0');
        i = i + 1;
    }
    if (value < 1) {
        return -1;
    }
    return value;
}

frame printMigrationStatus(migrator: *Migrator) {
    if (!migrator.repositoryExists()) {
        printf("Migration table not found.\n");
        return;
    }
    local rows: Array<MigrationStatus> = migrator.status();
    local owner: *Array<MigrationStatus> = &rows;
    defer owner.destroy();
    if (rows.len() == 0) {
        printf("No migrations found.\n");
        return;
    }
    printf("%-56s %s\n", "Migration name", "Batch / Status");
    loop (local i: int = 0; i < rows.len(); i = i + 1) {
        local row: MigrationStatus = rows.get(i);
        if (row.ran) {
            printf("%-56s [%ld] Ran\n", row.name, row.batch);
        } else {
            printf("%-56s Pending\n", row.name);
        }
    }
}

# A named seeder, as a class under database/seeders.
struct SeederEntry {
    name: string,
    run: Lambda<void>(*Seeder),
}

# The application's seeders by name. Names are borrowed; "DatabaseSeeder" is
# the one `db:seed` runs by default.
struct Seeders {
    entries: Array<SeederEntry>,
    called: Array<string>,

    frame new() ret Seeders {
        return Seeders { entries: Array<SeederEntry>.new(4), called: Array<string>.new(4) };
    }

    frame destroy(this: *Seeders) {
        this.entries.destroy();
        this.called.destroy();
    }

    # Registers or replaces the seeder `name`.
    frame add(this: *Seeders, name: string, run: Lambda<void>(*Seeder)) ret *Seeders {
        checkIdentifier(name);
        local index: int = this.find(name);
        if (index >= 0) {
            this.entries.getRef(index).run = run;
        } else {
            this.entries.push(SeederEntry { name: name, run: run });
        }
        return this;
    }

    frame find(this: *Seeders, name: string) ret int {
        loop (local i: int = 0; i < this.entries.len(); i = i + 1) {
            if (strcmp(this.entries.getRef(i).name, name) == 0) {
                return i;
            }
        }
        return -1;
    }

    frame has(this: *Seeders, name: string) ret bool {
        return this.find(name) >= 0;
    }

    # Runs the seeder `name` against `db`, as Seeder::__invoke. Throws
    # "Target class [name] does not exist." for an unknown name.
    frame run(this: *Seeders, db: *SQLite, name: string) {
        local seeder: Seeder = Seeder { db: db, seeders: this, silent: false };
        this.called.clear();
        seeder.invoke(name);
    }
}

# What a seeder receives, as Laravel's Seeder base class: the connection and
# call() to run other seeders.
struct Seeder {
    db: *SQLite,
    seeders: *Seeders,
    silent: bool,

    frame invoke(this: *Seeder, name: string) {
        if (name == nullptr) {
            throw "Missing seeder name";
        }
        local index: int = this.seeders.find(name);
        if (index < 0) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Target class [");
            message.append(name);
            message.append("] does not exist.");
            local text: String = String.new(message.toString());
            message.destroy();
            throw text.data;
        }
        local entry: SeederEntry = this.seeders.entries.get(index);
        this.seeders.called.push(entry.name);
        local nested: Seeder = Seeder { db: this.db, seeders: this.seeders, silent: this.silent };
        entry.run(&nested);
    }

    # Runs another seeder, printing "Seeding:" and "Seeded:" lines.
    frame call(this: *Seeder, name: string) ret *Seeder {
        if (!this.silent) {
            printf("Seeding: %s\n", name);
        }
        this.invoke(name);
        if (!this.silent) {
            printf("Seeded:  %s\n", name);
        }
        return this;
    }

    # Runs several seeders, given as a comma-separated list of names.
    frame callAll(this: *Seeder, names: string) ret *Seeder {
        local list: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &list;
        defer owner.destroy();
        local i: int = 0;
        loop {
            list.clear();
            loop ((names[i] != 0) && (names[i] != ',')) {
                if (names[i] != ' ') {
                    list.appendChar(names[i]);
                }
                i = i + 1;
            }
            local name: String = String.new(list.toString());
            local nameOwner: *String = &name;
            defer nameOwner.destroy();
            this.call(name.data);
            if (names[i] == 0) {
                return this;
            }
            i = i + 1;
        }
        return this;
    }

    # Runs another seeder without output, as callSilent().
    frame callSilent(this: *Seeder, name: string) ret *Seeder {
        local quiet: Seeder = Seeder { db: this.db, seeders: this.seeders, silent: true };
        quiet.invoke(name);
        return this;
    }

    # Runs another seeder unless it already ran during this seeding, as
    # callOnce().
    frame callOnce(this: *Seeder, name: string) ret *Seeder {
        loop (local i: int = 0; i < this.seeders.called.len(); i = i + 1) {
            if (strcmp(this.seeders.called.get(i), name) == 0) {
                return this;
            }
        }
        return this.call(name);
    }
}

frame noSeeders(_seeders: *Seeders) {
}

# Options shared by the migrate family. Exit codes follow Laravel: usage
# errors return 2.
struct MigrateOptions {
    steps: int,
    seed: bool,
    seeder: string,
    force: bool,
    valid: bool,
}

frame parseMigrateOptions(argc: int, argv: *string, step: bool, stepCount: bool, seed: bool) ret MigrateOptions {
    local options: MigrateOptions = MigrateOptions { steps: 0, seed: false, seeder: "DatabaseSeeder", force: false, valid: true };
    loop (local i: int = 0; i < argc; i = i + 1) {
        local argument: string = argv[i];
        if (strcmp(argument, "--force") == 0) {
            options.force = true;
        } else if (step && (strcmp(argument, "--step") == 0)) {
            options.steps = 1;
        } else if (stepCount && (strncmp(argument, "--step=", 7) == 0)) {
            options.steps = parseSteps(&argument[7]);
            if (options.steps < 1) {
                options.valid = false;
            }
        } else if (seed && (strcmp(argument, "--seed") == 0)) {
            options.seed = true;
        } else if (seed && (strncmp(argument, "--seeder=", 9) == 0) && (argument[9] != 0)) {
            options.seed = true;
            options.seeder = &argument[9];
        } else {
            options.valid = false;
        }
    }
    return options;
}

frame confirmProduction(force: bool) ret bool {
    if (!force && Environment.isProduction()) {
        printf("APPLICATION IN PRODUCTION.\nCommand cancelled.\n");
        return false;
    }
    return true;
}

# Artisan-style migration commands. `connect` opens the application database
# for each command, and `define` registers the application's migrations on a
# fresh Migrator. seeders() adds `db:seed` and the `--seed` option. The
# console borrows this value: keep it alive while the console runs.
struct MigrationCommands {
    connect: Lambda<SQLite>(),
    define: Lambda<void>(*Migrator),
    seed: Lambda<void>(*Seeders),
    seeding: bool,

    frame new(connect: Lambda<SQLite>(), define: Lambda<void>(*Migrator)) ret MigrationCommands {
        return MigrationCommands { connect: connect, define: define, seed: cast<Lambda<void>(*Seeders)>(noSeeders), seeding: false };
    }

    # Registers the application's seeders, enabling db:seed and --seed.
    frame seeders(this: *MigrationCommands, define: Lambda<void>(*Seeders)) ret *MigrationCommands {
        this.seed = define;
        this.seeding = true;
        return this;
    }

    frame register(this: *MigrationCommands, console: *Console) {
        if (this.seeding) {
            console.register("migrate", "Run the pending database migrations [--step] [--seed] [--seeder=Name] [--force]", this.migrate);
            console.register("migrate:refresh", "Reset and re-run all migrations [--seed] [--seeder=Name] [--force]", this.refresh);
            console.register("migrate:fresh", "Drop all tables and re-run all migrations [--seed] [--seeder=Name] [--force]", this.fresh);
            console.register("db:seed", "Seed the database with records [class] [--class=Name] [--force]", this.dbSeed);
        } else {
            console.register("migrate", "Run the pending database migrations [--step] [--force]", this.migrate);
            console.register("migrate:refresh", "Reset and re-run all migrations [--force]", this.refresh);
            console.register("migrate:fresh", "Drop all tables and re-run all migrations [--force]", this.fresh);
        }
        console.register("migrate:install", "Create the migration repository", this.install);
        console.register("migrate:rollback", "Roll back the last batch [--step=N] [--force]", this.rollback);
        console.register("migrate:reset", "Roll back all database migrations [--force]", this.reset);
        console.register("migrate:status", "Show the status of each migration", this.status);
    }

    frame runSeeder(this: *MigrationCommands, db: *SQLite, name: string) {
        local registry: Seeders = Seeders.new();
        local owner: *Seeders = &registry;
        defer owner.destroy();
        this.seed(&registry);
        printf("Seeding database.\n");
        registry.run(db, name);
    }

    frame execute(this: *MigrationCommands, action: int, options: *MigrateOptions) ret int {
        try {
            local db: SQLite = this.connect();
            local dbOwner: *SQLite = &db;
            defer dbOwner.close();
            local migrator: Migrator = Migrator.new(&db);
            local migratorOwner: *Migrator = &migrator;
            defer migratorOwner.destroy();
            migrator.verbose = true;
            this.define(&migrator);
            if (action == ACTION_STATUS) {
                printMigrationStatus(&migrator);
                return 0;
            }
            if (action == ACTION_INSTALL) {
                migrator.install();
                printf("Migration table created successfully.\n");
                return 0;
            }
            if (action == ACTION_SEED) {
                this.runSeeder(&db, options.seeder);
                return 0;
            }
            local count: int = 0;
            if (action == ACTION_MIGRATE) {
                count = migrator.run(options.steps > 0);
                if (count == 0) {
                    printf("Nothing to migrate.\n");
                }
            } else if (action == ACTION_ROLLBACK) {
                count = migrator.rollback(options.steps);
                if (count == 0) {
                    printf("Nothing to rollback.\n");
                }
            } else if (action == ACTION_RESET) {
                count = migrator.reset();
                if (count == 0) {
                    printf("Nothing to rollback.\n");
                }
            } else if (action == ACTION_REFRESH) {
                count = migrator.refresh();
            } else {
                count = migrator.fresh();
            }
            if (options.seed) {
                this.runSeeder(&db, options.seeder);
            }
            return 0;
        } catch (message: string) {
            printf("%s\n", message);
        } catch {
            printf("Migration command failed\n");
        }
        return 1;
    }

    # Parses the options a command accepts and runs it; destructive actions
    # need --force in production.
    frame command(this: *MigrationCommands, argc: int, argv: *string, usage: string, action: int, step: bool, stepCount: bool, seed: bool, confirm: bool) ret int {
        local options: MigrateOptions = parseMigrateOptions(argc, argv, step, stepCount, seed && this.seeding);
        if (!options.valid) {
            printf("Usage: %s\n", usage);
            return 2;
        }
        if (confirm && !confirmProduction(options.force)) {
            return 1;
        }
        return this.execute(action, &options);
    }

    frame migrate(this: *MigrationCommands, argc: int, argv: *string) ret int {
        return this.command(argc, argv, "migrate [--step] [--seed] [--seeder=Name] [--force]", ACTION_MIGRATE, true, false, true, true);
    }

    frame rollback(this: *MigrationCommands, argc: int, argv: *string) ret int {
        return this.command(argc, argv, "migrate:rollback [--step=N] [--force]", ACTION_ROLLBACK, false, true, false, true);
    }

    frame install(this: *MigrationCommands, argc: int, argv: *string) ret int {
        return this.command(argc, argv, "migrate:install", ACTION_INSTALL, false, false, false, false);
    }

    frame reset(this: *MigrationCommands, argc: int, argv: *string) ret int {
        return this.command(argc, argv, "migrate:reset [--force]", ACTION_RESET, false, false, false, true);
    }

    frame refresh(this: *MigrationCommands, argc: int, argv: *string) ret int {
        return this.command(argc, argv, "migrate:refresh [--seed] [--seeder=Name] [--force]", ACTION_REFRESH, false, false, true, true);
    }

    frame fresh(this: *MigrationCommands, argc: int, argv: *string) ret int {
        return this.command(argc, argv, "migrate:fresh [--seed] [--seeder=Name] [--force]", ACTION_FRESH, false, false, true, true);
    }

    frame status(this: *MigrationCommands, argc: int, argv: *string) ret int {
        return this.command(argc, argv, "migrate:status", ACTION_STATUS, false, false, false, false);
    }

    # db:seed [class] [--class=Name] [--force], seeding with DatabaseSeeder
    # unless a class is named.
    frame dbSeed(this: *MigrationCommands, argc: int, argv: *string) ret int {
        local options: MigrateOptions = MigrateOptions { steps: 0, seed: true, seeder: "DatabaseSeeder", force: false, valid: true };
        local named: bool = false;
        loop (local i: int = 0; i < argc; i = i + 1) {
            local argument: string = argv[i];
            if (strcmp(argument, "--force") == 0) {
                options.force = true;
            } else if ((strncmp(argument, "--class=", 8) == 0) && (argument[8] != 0) && !named) {
                options.seeder = &argument[8];
                named = true;
            } else if ((argument[0] != '-') && !named) {
                options.seeder = argument;
                named = true;
            } else {
                options.valid = false;
            }
        }
        if (!options.valid) {
            printf("Usage: db:seed [class] [--class=Name] [--force]\n");
            return 2;
        }
        if (!confirmProduction(options.force)) {
            return 1;
        }
        return this.execute(ACTION_SEED, &options);
    }
}
