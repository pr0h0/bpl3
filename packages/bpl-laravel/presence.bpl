import [SQLite], [Statement] from "bpl-sqlite";
import [PresenceQuery] from "./validation.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp from "std/c.bpl";

export [DatabasePresenceVerifier];

# Appends `name` quoted as an SQLite identifier. Each dot-separated part
# ("schema.table") is quoted on its own, and quotes are doubled, as
# Laravel's grammar wraps identifiers.
frame appendIdentifier(sql: *StringBuilder, name: string) {
    sql.appendChar('"');
    loop (local i: int = 0; name[i] != 0; i = i + 1) {
        if (name[i] == '.') {
            sql.append("\".\"");
        } else if (name[i] == '"') {
            sql.append("\"\"");
        } else {
            sql.appendChar(name[i]);
        }
    }
    sql.appendChar('"');
}

# Illuminate\Validation\DatabasePresenceVerifier over one SQLite connection,
# which is borrowed. Pass its bound `count` method to
# Validator.usePresenceVerifier so `exists` and `unique` query the database.
struct DatabasePresenceVerifier {
    db: *SQLite,

    frame new(db: *SQLite) ret DatabasePresenceVerifier {
        if (db == nullptr) {
            throw "A presence verifier needs a database connection";
        }
        return DatabasePresenceVerifier { db: db };
    }

    # getCount for one value (`exists`, `unique`, with the ignored id) and
    # getMultiCount for an array value (`exists` counts distinct matches).
    frame count(this: *DatabasePresenceVerifier, query: *PresenceQuery) ret long {
        local sql: StringBuilder = StringBuilder.new(128);
        local sqlOwner: *StringBuilder = &sql;
        defer sqlOwner.destroy();
        local multi: bool = query.values != nullptr;
        if (multi) {
            sql.append("select count(distinct ");
            appendIdentifier(&sql, query.column);
            sql.append(") as aggregate from ");
        } else {
            sql.append("select count(*) as aggregate from ");
        }
        appendIdentifier(&sql, query.table);
        sql.append(" where ");
        if (multi) {
            if (query.values.len() == 0) {
                # whereIn with no values matches nothing.
                sql.append("0 = 1");
            } else {
                appendIdentifier(&sql, query.column);
                sql.append(" in (");
                loop (local i: int = 0; i < query.values.len(); i = i + 1) {
                    if (i > 0) {
                        sql.append(", ");
                    }
                    sql.appendChar('?');
                }
                sql.appendChar(')');
            }
        } else {
            appendIdentifier(&sql, query.column);
            sql.append(" = ?");
            if (query.excludeId != nullptr) {
                sql.append(" and ");
                if ((query.idColumn != nullptr) && (query.idColumn[0] != 0)) {
                    appendIdentifier(&sql, query.idColumn);
                } else {
                    appendIdentifier(&sql, "id");
                }
                sql.append(" <> ?");
            }
        }
        # addConditions: "NULL", "NOT_NULL", "!value" and "value".
        local extraCount: int = 0;
        if (query.extra != nullptr) {
            extraCount = query.extra.len() / 2;
        }
        loop (local i: int = 0; i < extraCount; i = i + 1) {
            local value: string = query.extra.getRef((i * 2) + 1).data;
            sql.append(" and ");
            appendIdentifier(&sql, query.extra.getRef(i * 2).data);
            if (strcmp(value, "NULL") == 0) {
                sql.append(" is null");
            } else if (strcmp(value, "NOT_NULL") == 0) {
                sql.append(" is not null");
            } else if (value[0] == '!') {
                sql.append(" != ?");
            } else {
                sql.append(" = ?");
            }
        }
        local statement: Statement = this.db.prepare(sql.toString());
        local statementOwner: *Statement = &statement;
        defer statementOwner.close();
        local index: int = 1;
        if (multi) {
            loop (local i: int = 0; i < query.values.len(); i = i + 1) {
                statement.bindText(index, query.values.getRef(i).data);
                index = index + 1;
            }
        } else {
            statement.bindText(index, query.value);
            index = index + 1;
            if (query.excludeId != nullptr) {
                statement.bindText(index, query.excludeId);
                index = index + 1;
            }
        }
        loop (local i: int = 0; i < extraCount; i = i + 1) {
            local value: string = query.extra.getRef((i * 2) + 1).data;
            if ((strcmp(value, "NULL") == 0) || (strcmp(value, "NOT_NULL") == 0)) {
                continue;
            }
            if (value[0] == '!') {
                statement.bindText(index, &value[1]);
            } else {
                statement.bindText(index, value);
            }
            index = index + 1;
        }
        if (!statement.step()) {
            return 0;
        }
        return statement.integer(0);
    }
}
