import { test } from "bun:test";
import { spawnSync } from "node:child_process";
import { native } from "./helpers/webPackages";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";
const skip = process.platform !== "linux" || !sqlitePath.includes("/");

const fixtures = String.raw`
import [SQLite], [Statement] from "bpl-sqlite";
import [Schema], [Blueprint], [Migrator], [MigrationStatus], [MigrationCommands] from "bpl-laravel/database";
import [Console] from "bpl-laravel";
import [Array] from "std/array.bpl";
import strcmp from "std/c.bpl";

frame usersTable(table: *Blueprint) {
    table.id();
    table.string("email", 255).unique();
    table.string("name", 100).defaultText("O'Brien");
    table.boolean("active").defaultBool(true);
    table.timestamps();
}
frame createUsers(schema: *Schema) {
    schema.create("users", usersTable);
}
frame dropUsers(schema: *Schema) {
    schema.drop("users");
}
frame postsTable(table: *Blueprint) {
    table.id();
    table.foreignId("user_id").constrained("users").cascadeOnDelete();
    table.text("body").nullable();
    table.timestamp("created_at").useCurrent();
    table.index("user_id,created_at", nullptr);
}
frame createPosts(schema: *Schema) {
    schema.create("posts", postsTable);
}
frame dropPosts(schema: *Schema) {
    schema.dropIfExists("posts");
}
frame addTitle(table: *Blueprint) {
    table.string("title", 80).nullable().index();
    table.renameColumn("body", "content");
}
frame alterPosts(schema: *Schema) {
    schema.table("posts", addTitle);
}
frame removeTitle(table: *Blueprint) {
    table.dropIndex("posts_title_index");
    table.dropColumn("title");
    table.renameColumn("content", "body");
}
frame unalterPosts(schema: *Schema) {
    schema.table("posts", removeTitle);
}
frame noop(_schema: *Schema) {}

frame scalar(db: *SQLite, sql: string) ret long {
    local q: Statement = db.prepare(sql);
    local owner: *Statement = &q;
    defer owner.close();
    q.step();
    return q.integer(0);
}
`;

test.skipIf(skip)(
  "Laravel schema builder and migrator run reversible batches",
  () => {
    native(
      fixtures +
        String.raw`
frame broken(schema: *Schema) {
    schema.db.exec("CREATE TABLE half (id integer)");
    throw "boom";
}
frame commits(schema: *Schema) {
    schema.db.exec("CREATE TABLE half (id integer)");
    schema.db.commit();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    local dbOwner: *SQLite = &db;
    defer dbOwner.close();
    local m: Migrator = Migrator.new(&db);
    local mOwner: *Migrator = &m;
    defer mOwner.destroy();
    m.add("2024_01_01_000000_create_users_table", createUsers, dropUsers);
    m.add("2024_01_02_000000_create_posts_table", createPosts, dropPosts);
    if (m.run(false) != 2) { return 1; }
    m.add("2024_01_03_000000_alter_posts", alterPosts, unalterPosts);
    if (m.run(true) != 1) { return 2; }
    local schema: Schema = Schema.new(&db);
    if (!schema.hasColumn("posts", "content") || schema.hasColumn("posts", "body")) { return 3; }
    if (!schema.hasIndex("users_email_unique") || !schema.hasIndex("posts_user_id_created_at_index") || !schema.hasIndex("posts_title_index")) { return 4; }
    db.exec("INSERT INTO users(email) VALUES('a@b.c')");
    if (scalar(&db, "SELECT COUNT(*) FROM users WHERE name='O''Brien' AND active=1 AND created_at IS NULL") != 1) { return 5; }
    try {
        db.exec("INSERT INTO users(email) VALUES('a@b.c')");
        return 6;
    } catch {}
    db.exec("INSERT INTO posts(user_id) VALUES(1)");
    if (scalar(&db, "SELECT COUNT(*) FROM posts WHERE created_at IS NOT NULL") != 1) { return 7; }
    db.exec("DELETE FROM users");
    if (scalar(&db, "SELECT COUNT(*) FROM posts") != 0) { return 8; }
    if (scalar(&db, "SELECT MAX(batch) FROM migrations") != 2) { return 9; }

    local rows: Array<MigrationStatus> = m.status();
    if ((rows.len() != 3) || !rows.get(0).ran || (rows.get(0).batch != 1) || (rows.get(2).batch != 2)) { return 10; }
    rows.destroy();

    # The last batch reverts the alteration only.
    if (m.rollback(0) != 1) { return 11; }
    if (!schema.hasColumn("posts", "body") || schema.hasColumn("posts", "title") || schema.hasIndex("posts_title_index")) { return 12; }
    rows = m.status();
    if (rows.get(2).ran) { return 13; }
    rows.destroy();
    if (m.run(false) != 1) { return 14; }
    # Step rollback crosses batch boundaries, most recent first.
    if (m.rollback(2) != 2) { return 15; }
    if (schema.hasTable("posts") || !schema.hasTable("users")) { return 16; }

    # A failing migration rolls back its own changes and is not recorded.
    m.add("2024_01_04_000000_broken", broken, noop);
    try {
        m.run(false);
        return 17;
    } catch (message: string) {
        if (strcmp(message, "boom") != 0) { return 18; }
    }
    if (schema.hasTable("half") || (scalar(&db, "SELECT COUNT(*) FROM migrations") != 3)) { return 19; }
    if (m.reset() != 3) { return 20; }
    if ((scalar(&db, "SELECT COUNT(*) FROM migrations") != 0) || schema.hasTable("users")) { return 21; }

    # Migrations may not manage the surrounding transaction.
    local other: Migrator = Migrator.new(&db);
    local otherOwner: *Migrator = &other;
    defer otherOwner.destroy();
    other.add("commits", commits, noop);
    try {
        other.run(false);
        return 22;
    } catch (message: string) {
        if (strcmp(message, "Migrations manage their transaction") != 0) { return 23; }
    }
    if (schema.hasTable("half")) { return 24; }

    try {
        m.add("2024_01_01_000000_create_users_table", createUsers, dropUsers);
        return 25;
    } catch {}

    # A ran migration that is no longer registered blocks further changes.
    local good: Migrator = Migrator.new(&db);
    local goodOwner: *Migrator = &good;
    defer goodOwner.destroy();
    good.add("2024_01_01_000000_create_users_table", createUsers, dropUsers);
    good.add("2024_01_02_000000_create_posts_table", createPosts, dropPosts);
    good.add("2024_01_03_000000_alter_posts", alterPosts, unalterPosts);
    if (good.run(false) != 3) { return 26; }
    local partial: Migrator = Migrator.new(&db);
    local partialOwner: *Migrator = &partial;
    defer partialOwner.destroy();
    partial.add("2024_01_01_000000_create_users_table", createUsers, dropUsers);
    try {
        partial.run(false);
        return 27;
    } catch (message: string) {
        if (strcmp(message, "A ran migration is no longer registered") != 0) { return 28; }
    }

    # fresh drops tables and views created outside the migrations as well.
    db.exec("CREATE TABLE stray (id integer)");
    db.exec("CREATE VIEW stray_view AS SELECT id FROM stray");
    if (good.fresh() != 3) { return 29; }
    if (schema.hasTable("stray") || (scalar(&db, "SELECT COUNT(*) FROM sqlite_master WHERE name='stray_view'") != 0)) { return 30; }
    if (scalar(&db, "SELECT COUNT(DISTINCT batch) FROM migrations") != 1) { return 31; }
    if (scalar(&db, "PRAGMA foreign_keys") != 1) { return 32; }
    if (good.refresh() != 3) { return 33; }
    return 0;
}
`,
      ["--clang-flag=-l:libsqlite3.so.0"],
    );
  },
  90_000,
);

test.skipIf(skip)(
  "Laravel blueprints reject unsafe identifiers and unsupported SQLite alterations",
  () => {
    native(
      fixtures +
        String.raw`
frame badIdentifier(table: *Blueprint) {
    table.string("bad name", 10);
}
frame requiredColumn(table: *Blueprint) {
    table.integer("votes");
}
frame defaultedColumn(table: *Blueprint) {
    table.integer("votes").defaultInt(0);
}
frame alterPrimary(table: *Blueprint) {
    table.integer("other").nullable().primary();
}
frame duplicate(table: *Blueprint) {
    table.id();
    table.integer("id");
}
frame twoKeys(table: *Blueprint) {
    table.id();
    table.primary("id");
}
frame dropWhileCreating(table: *Blueprint) {
    table.id();
    table.dropColumn("id");
}
frame actionFirst(table: *Blueprint) {
    table.integer("user_id").cascadeOnDelete();
}
frame composite(table: *Blueprint) {
    table.integer("a");
    table.integer("b");
    table.primary("a,b");
    table.unique("b,a", "pair_unique");
}

frame expectError(schema: *Schema, table: string, creating: bool, configure: Func<void>(*Blueprint), message: string) ret bool {
    try {
        if (creating) {
            schema.create(table, configure);
        } else {
            schema.table(table, configure);
        }
    } catch (actual: string) {
        return strcmp(actual, message) == 0;
    }
    return false;
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    local dbOwner: *SQLite = &db;
    defer dbOwner.close();
    local schema: Schema = Schema.new(&db);
    createUsers(&schema);
    if (!expectError(&schema, "t1", true, badIdentifier, "Invalid schema identifier")) { return 1; }
    if (!expectError(&schema, "bad-table", true, usersTable, "Invalid schema identifier")) { return 2; }
    if (!expectError(&schema, "users", false, requiredColumn, "A column added to an existing table must be nullable or have a default")) { return 3; }
    if (!expectError(&schema, "users", false, alterPrimary, "SQLite cannot add a primary key to an existing table")) { return 4; }
    if (!expectError(&schema, "t2", true, duplicate, "Duplicate column in blueprint")) { return 5; }
    if (!expectError(&schema, "t3", true, twoKeys, "A table can declare only one primary key")) { return 6; }
    if (!expectError(&schema, "t4", true, dropWhileCreating, "Cannot drop a column while creating a table")) { return 7; }
    if (!expectError(&schema, "t5", true, actionFirst, "Declare the referenced table before its foreign key actions")) { return 8; }
    if (schema.hasTable("t1") || schema.hasTable("t2") || schema.hasTable("t3")) { return 9; }
    schema.table("users", defaultedColumn);
    if (scalar(&db, "SELECT COUNT(*) FROM pragma_table_info('users') WHERE name='votes' AND dflt_value='0' AND \"notnull\"=1") != 1) { return 10; }
    schema.create("pairs", composite);
    if (scalar(&db, "SELECT COUNT(*) FROM pragma_table_info('pairs') WHERE pk>0") != 2) { return 11; }
    if (!schema.hasIndex("pair_unique")) { return 12; }
    schema.rename("pairs", "couples");
    if (!schema.hasTable("couples") || schema.hasTable("pairs")) { return 13; }
    return 0;
}
`,
      ["--clang-flag=-l:libsqlite3.so.0"],
    );
  },
  90_000,
);

test.skipIf(skip)(
  "Laravel migration commands manage batches through the console",
  () => {
    native(
      fixtures +
        String.raw`
extern getpid() ret int;
extern unlink(path: string) ret int;
extern snprintf(out: string, size: long, format: string, ...) ret int;

global databasePath: char[96];

frame connect() ret SQLite {
    return SQLite.open(&databasePath[0]);
}
frame define(migrator: *Migrator) {
    migrator.add("2024_01_01_000000_create_users_table", createUsers, dropUsers);
    migrator.add("2024_01_02_000000_create_posts_table", createPosts, dropPosts);
}

frame command(console: *Console, name: string, argument: string) ret int {
    local argv: string[3] = ["fixture", name, argument];
    if (argument == nullptr) {
        return console.run(2, &argv[0]);
    }
    return console.run(3, &argv[0]);
}

frame batches() ret long {
    local db: SQLite = connect();
    local owner: *SQLite = &db;
    defer owner.close();
    return scalar(&db, "SELECT COUNT(*) * 10 + COALESCE(MAX(batch), 0) FROM migrations");
}

frame main() ret int {
    snprintf(&databasePath[0], 96, "/tmp/bpl-laravel-migrate-%d.sqlite", getpid());
    unlink(&databasePath[0]);
    defer unlink(&databasePath[0]);
    local console: Console = Console.new("fixture");
    local consoleOwner: *Console = &console;
    defer consoleOwner.destroy();
    local commands: MigrationCommands = MigrationCommands.new(connect, define);
    commands.register(&console);
    if (command(&console, "migrate:status", nullptr) != 0) { return 1; }
    if (command(&console, "migrate", "--step") != 0) { return 2; }
    if (batches() != 22) { return 3; }
    if (command(&console, "migrate:rollback", nullptr) != 0) { return 4; }
    if (batches() != 11) { return 5; }
    if (command(&console, "migrate", nullptr) != 0) { return 6; }
    if (batches() != 22) { return 7; }
    if (command(&console, "migrate:rollback", "--step=2") != 0) { return 8; }
    if (batches() != 0) { return 9; }
    if (command(&console, "migrate:rollback", "--step=0") != 2) { return 10; }
    if (command(&console, "migrate", "--force") != 2) { return 11; }
    if (command(&console, "migrate:refresh", nullptr) != 0) { return 12; }
    if (batches() != 21) { return 13; }
    if (command(&console, "migrate:fresh", nullptr) != 0) { return 14; }
    if (batches() != 21) { return 15; }
    if (command(&console, "migrate:reset", nullptr) != 0) { return 16; }
    if (batches() != 0) { return 17; }
    if (command(&console, "migrate:status", nullptr) != 0) { return 18; }
    return 0;
}
`,
      ["--clang-flag=-l:libsqlite3.so.0"],
    );
  },
  90_000,
);

test.skipIf(skip)(
  "Laravel query builder filters, paginates, and writes through bound parameters",
  () => {
    native(
      String.raw`
import [SQLite], [Statement] from "bpl-sqlite";
import [ModelQuery], [ModelPage], [ModelCollection], [SqlValue], [SqlRow] from "bpl-laravel/sqlite";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import free, strcmp, printf from "std/c.bpl";

struct Item {
    id: long,
    title: string,
}

global released: int = 0;

frame decode(stmt: *Statement) ret Item {
    local title: String = String.new(stmt.text(1));
    return Item { id: stmt.integer(0), title: title.data };
}

frame release(item: *Item) {
    free(item.title);
    released += 1;
}

frame items(db: *SQLite) ret ModelQuery<Item> {
    return ModelQuery<Item>.new(db, "items", "id,title", decode, release);
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    local dbOwner: *SQLite = &db;
    defer dbOwner.close();
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL, votes INTEGER NOT NULL DEFAULT 0, tag TEXT)");

    local writer: ModelQuery<Item> = items(&db);
    local writerOwner: *ModelQuery<Item> = &writer;
    defer writerOwner.destroy();
    loop (local i: int = 1; i <= 5; i = i + 1) {
        local row: SqlRow = SqlRow.new();
        row.set("title", SqlValue.Text("it's")).set("votes", SqlValue.Integer(cast<long>(i * 10)));
        if (i % 2 == 0) {
            row.set("tag", SqlValue.Text("even"));
        }
        if (writer.insert(&row) != cast<long>(i)) { return 1; }
        row.destroy();
    }

    local q: ModelQuery<Item> = items(&db);
    q.where("votes", ">", SqlValue.Integer(20)).where("votes", "<=", SqlValue.Integer(40));
    if (q.count() != 2) { return 2; }
    q.destroy();

    q = items(&db);
    q.where("tag", "=", SqlValue.Null).orWhere("votes", ">=", SqlValue.Integer(40));
    if (q.count() != 4) { return 3; }
    q.destroy();

    q = items(&db);
    local ids: Array<SqlValue> = Array<SqlValue>.new(3);
    ids.push(SqlValue.Integer(1));
    ids.push(SqlValue.Integer(3));
    ids.push(SqlValue.Integer(9));
    q.whereIn("id", &ids).orderBy("votes", true);
    local list: ModelCollection<Item> = q.get();
    if (list.len() != 2 || list.getRef(0).id != 3 || list.getRef(1).id != 1) { return 4; }
    list.destroy();
    q.destroy();

    local empty: Array<SqlValue> = Array<SqlValue>.new(0);
    q = items(&db);
    q.whereIn("id", &empty);
    if (q.exists()) { return 5; }
    q.destroy();
    q = items(&db);
    q.whereNotIn("id", &empty).whereNotNull("tag");
    if (q.count() != 2) { return 6; }
    q.destroy();

    q = items(&db);
    q.where("title", "like", SqlValue.Text("it%")).latest("votes").orderBy("id", false).skip(1).take(2);
    list = q.get();
    if (list.len() != 2 || list.getRef(0).id != 4 || strcmp(list.getRef(0).title, "it's") != 0) { return 7; }
    list.destroy();
    q.destroy();

    q = items(&db);
    q.oldest("id");
    local page: ModelPage<Item> = q.paginate(2, 2);
    if (page.total != 5 || page.lastPage != 3 || !page.hasMore || page.items.len() != 2 || page.items.get(0).id != 3) { return 8; }
    page.destroy();
    page = q.paginate(3, 2);
    if (page.hasMore || page.items.len() != 1) { return 9; }
    page.destroy();
    page = q.paginate(9, 2);
    if (page.hasMore || page.items.len() != 0 || page.lastPage != 3) { return 10; }
    page.destroy();
    page = q.simplePaginate(1, 2);
    if (page.total != -1 || !page.hasMore) { return 11; }
    page.destroy();
    q.destroy();

    q = items(&db);
    local change: SqlRow = SqlRow.new();
    change.set("tag", SqlValue.Null).set("title", SqlValue.Text("updated"));
    q.where("votes", ">", SqlValue.Integer(30));
    if (q.update(&change) != 2) { return 12; }
    change.destroy();
    q.destroy();
    q = items(&db);
    q.where("title", SqlValue.Text("updated")).whereNull("tag");
    if (q.count() != 2) { return 13; }
    if (q.delete() != 2) { return 14; }
    q.destroy();

    q = items(&db);
    try {
        q.where("votes", "<", SqlValue.Null);
        return 15;
    } catch {}
    try {
        q.where("votes", "; DROP", SqlValue.Integer(1));
        return 16;
    } catch {}
    q.orderBy("id", false);
    try {
        q.delete();
        return 17;
    } catch (message: string) {
        if (strcmp(message, "Updates and deletes do not support order, limit, or offset") != 0) { return 18; }
    }
    q.destroy();
    q = items(&db);
    if (q.delete() != 3 || q.exists()) { return 19; }
    q.destroy();
    ids.destroy();
    empty.destroy();
    if (released != 9) { printf("released %d\n", released); return 20; }
    return 0;
}
`,
      ["--clang-flag=-l:libsqlite3.so.0"],
    );
  },
  90_000,
);
