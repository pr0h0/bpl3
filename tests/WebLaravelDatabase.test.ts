import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative, native } from "./helpers/webPackages";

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
import [Env] from "std/env.bpl";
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
    # APP_ENV defaults to production, where these commands need --force.
    Env.set("APP_ENV", "local");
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
    if (command(&console, "migrate", "--bogus") != 2) { return 11; }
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

test.skipIf(skip)(
  "Query builder groups, aggregates and Eloquent-style relationships",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-relations-"));
    try {
      const exe = buildNative(
        String.raw`import [SQLite], [Statement] from "bpl-sqlite";
import [ModelQuery], [ModelCollection], [SqlValue], [SqlRow], [Related], [HasMany], [HasOne], [BelongsTo], [BelongsToMany] from "bpl-laravel/sqlite";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import free, printf from "std/c.bpl";

struct User {
    id: long,
    name: string,
}

struct Post {
    id: long,
    userId: long,
    title: string,
    votes: long,
}

struct Tag {
    id: long,
    name: string,
}

frame decodeUser(row: *Statement) ret User {
    local name: String = String.new(row.text(1));
    return User { id: row.integer(0), name: name.data };
}

frame releaseUser(user: *User) {
    free(user.name);
}

frame userKey(user: *User) ret long {
    return user.id;
}

frame decodePost(row: *Statement) ret Post {
    local title: String = String.new(row.text(2));
    return Post { id: row.integer(0), userId: row.integer(1), title: title.data, votes: row.integer(3) };
}

frame releasePost(post: *Post) {
    free(post.title);
}

frame postOwner(post: *Post) ret long {
    return post.userId;
}

frame decodeTag(row: *Statement) ret Tag {
    local name: String = String.new(row.text(1));
    return Tag { id: row.integer(0), name: name.data };
}

frame releaseTag(tag: *Tag) {
    free(tag.name);
}

struct Db {
    database: *SQLite,

    frame users(this: *Db) ret ModelQuery<User> {
        return ModelQuery<User>.new(this.database, "users", "id,name", decodeUser, releaseUser);
    }

    frame posts(this: *Db) ret ModelQuery<Post> {
        return ModelQuery<Post>.new(this.database, "posts", "id,user_id,title,votes", decodePost, releasePost);
    }

    frame tags(this: *Db) ret ModelQuery<Tag> {
        return ModelQuery<Tag>.new(this.database, "tags", "id,name", decodeTag, releaseTag);
    }
}

frame popular(query: *ModelQuery<Post>) {
    query.where("votes", ">=", SqlValue.Integer(10)).orWhere("title", "like", SqlValue.Text("%BPL%"));
}

frame empty(_query: *ModelQuery<Post>) {
}

frame nested(query: *ModelQuery<Post>) {
    query.where(empty).where("user_id", SqlValue.Integer(1));
}

frame printTitles(posts: *ModelCollection<Post>) ret bool {
    loop (local i: int = 0; i < posts.len(); i = i + 1) {
        printf("%s;", posts.getRef(i).title);
    }
    printf("|");
    return posts.getRef(0).id < 3;
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
    db.exec("CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, title TEXT NOT NULL, votes INTEGER NOT NULL, min_votes INTEGER NOT NULL DEFAULT 5)");
    db.exec("CREATE TABLE profiles (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, title TEXT NOT NULL, votes INTEGER NOT NULL)");
    db.exec("CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
    db.exec("CREATE TABLE post_tag (post_id INTEGER NOT NULL, tag_id INTEGER NOT NULL)");
    db.exec("INSERT INTO users (name) VALUES ('ada'), ('bob'), ('cy')");
    db.exec("INSERT INTO tags (name) VALUES ('x'), ('y'), ('z')");
    local repo: Db = Db { database: &db };
    local posts: HasMany<Post> = HasMany<Post>.new(repo.posts, "user_id", postOwner);
    local author: BelongsTo<User> = BelongsTo<User>.new(repo.users, "id", userKey);
    local tags: BelongsToMany<Tag> = BelongsToMany<Tag>.new(repo.tags, "post_tag", "post_id", "tag_id", "id");
    local titles: string[5] = ["Hello BPL", "Second", "Third", "Fourth", "Fifth"];
    local owners: long[5] = [1, 1, 2, 1, 2];
    local votes: long[5] = [3, 12, 7, 20, 1];
    loop (local i: int = 0; i < 5; i = i + 1) {
        local row: SqlRow = SqlRow.new();
        row.set("title", SqlValue.Text(titles[i])).set("votes", SqlValue.Integer(votes[i]));
        posts.create(owners[i], &row);
        row.destroy();
    }
    # Grouped filters: user 1 AND (votes >= 10 OR title like %BPL%)
    local q: ModelQuery<Post> = repo.posts();
    q.where("user_id", SqlValue.Integer(1)).where(popular).orderBy("id", false);
    local found: ModelCollection<Post> = q.get();
    printf("grouped:");
    loop (local i: int = 0; i < found.len(); i = i + 1) {
        printf(" %s", found.getRef(i).title);
    }
    printf("\n");
    found.destroy();
    q.destroy();
    q = repo.posts();
    printf("nested-empty: %d\n", cast<int>(q.where(nested).count()));
    q.destroy();
    q = repo.posts();
    printf("not: %d\n", cast<int>(q.whereNot(popular).count()));
    q.destroy();
    q = repo.posts();
    printf("between: %d notbetween: %d\n", cast<int>(q.whereBetween("votes", SqlValue.Integer(5), SqlValue.Integer(15)).count()), 0);
    q.destroy();
    q = repo.posts();
    printf("column: %d\n", cast<int>(q.whereColumn("votes", ">", "min_votes").count()));
    q.destroy();
    q = repo.posts();
    printf("sum=%g avg=%g min=%g max=%g\n", q.sum("votes"), q.avg("votes").unwrap(), q.min("votes").unwrap(), q.max("votes").unwrap());
    q.where("votes", ">", SqlValue.Integer(100));
    printf("empty: sum=%g avg=%d\n", q.sum("votes"), cast<int>(q.avg("votes").isSome()));
    q.destroy();
    q = repo.posts();
    local names: Array<String> = q.orderBy("votes", true).take(3).pluckText("title");
    loop (local i: int = 0; i < names.len(); i = i + 1) {
        printf("%s,", names.getRef(i).data);
        names.getRef(i).destroy();
    }
    names.destroy();
    printf("\n");
    q.destroy();
    q = repo.posts();
    local first: String = q.orderBy("votes", false).valueText("title").unwrap();
    printf("value: %s\n", first.data);
    first.destroy();
    q.destroy();
    q = repo.posts();
    local post: Post = q.findOrFail(4);
    printf("find: %s\n", post.title);
    releasePost(&post);
    q.destroy();
    q = repo.posts();
    try {
        q.findOrFail(99);
    } catch (message: string) {
        printf("missing: %s\n", message);
    }
    q.destroy();
    q = repo.posts();
    printf("increment: %d\n", q.where("user_id", SqlValue.Integer(2)).increment("votes", 5));
    q.destroy();
    q = repo.posts();
    printf("chunks: %d\n", cast<int>(q.orderBy("id", false).chunk(2, printTitles)));
    q.destroy();
    # Relationships
    printf("ada has %d posts\n", cast<int>(posts.count(1)));
    local users: ModelQuery<User> = repo.users();
    local withPosts: ModelCollection<User> = posts.has<User>(&users, "id").orderBy("id", false).get();
    printf("has:");
    loop (local i: int = 0; i < withPosts.len(); i = i + 1) {
        printf(" %s", withPosts.getRef(i).name);
    }
    printf("\n");
    withPosts.destroy();
    users.destroy();
    users = repo.users();
    local without: ModelCollection<User> = posts.doesntHave<User>(&users, "id").get();
    printf("doesntHave: %s\n", without.getRef(0).name);
    without.destroy();
    users.destroy();
    local keys: Array<long> = Array<long>.new(3);
    keys.push(1);
    keys.push(2);
    keys.push(3);
    local eager: Related<Post> = posts.eager(&keys);
    loop (local k: int = 0; k < 3; k = k + 1) {
        local mine: Array<*Post> = eager.forKey(keys.get(k));
        printf("user %d:", cast<int>(keys.get(k)));
        loop (local i: int = 0; i < mine.len(); i = i + 1) {
            printf(" %s", mine.get(i).title);
        }
        printf("\n");
        mine.destroy();
    }
    eager.destroy();
    local owner: Option<User> = author.get(2);
    local bob: User = owner.unwrap();
    printf("author: %s\n", bob.name);
    releaseUser(&bob);
    local ownerKeys: Array<long> = Array<long>.new(2);
    ownerKeys.push(2);
    ownerKeys.push(1);
    local authors: Related<User> = author.eager(&ownerKeys);
    printf("eager author: %s %d\n", authors.firstFor(1).unwrap().name, cast<int>(authors.firstFor(9).isSome()));
    authors.destroy();
    ownerKeys.destroy();
    keys.destroy();
    local profile: HasOne<Post> = HasOne<Post>.new(repo.posts, "user_id", postOwner);
    printf("hasOne: %d\n", cast<int>(profile.get(3).isSome()));
    tags.attach(1, 1);
    tags.attach(1, 2);
    tags.attach(1, 2);
    local linked: ModelCollection<Tag> = tags.get(1);
    printf("tags: %d\n", linked.len());
    linked.destroy();
    local wanted: Array<long> = Array<long>.new(2);
    wanted.push(3);
    wanted.push(2);
    tags.sync(1, &wanted);
    wanted.destroy();
    local tagQuery: ModelQuery<Tag> = tags.query(1);
    local synced: Array<String> = tagQuery.orderBy("name", false).pluckText("name");
    printf("synced: %s %s\n", synced.getRef(0).data, synced.getRef(1).data);
    synced.getRef(0).destroy();
    synced.getRef(1).destroy();
    synced.destroy();
    tagQuery.destroy();
    printf("detach: %d %d\n", tags.detach(1, 3), tags.detach(1, 3));
    # Deletes with related filters keep referring to the outer row.
    users = repo.users();
    printf("delete-without-posts: %d\n", posts.doesntHave<User>(&users, "id").delete());
    users.destroy();
    db.close();
    return 0;
}
`,
        out,
        ["--clang-flag=-l:libsqlite3.so.0"],
      );
      const run = spawnSync(exe, [], { encoding: "utf8", timeout: 10_000 });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(`grouped: Hello BPL Second Fourth
nested-empty: 3
not: 2
between: 2 notbetween: 0
column: 3
sum=43 avg=8.6 min=1 max=20
empty: sum=0 avg=0
Fourth,Second,Third,
value: Fifth
find: Fourth
missing: No query results for model
increment: 2
Hello BPL;Second;|Third;Fourth;|chunks: 0
ada has 3 posts
has: ada bob
doesntHave: cy
user 1: Hello BPL Second Fourth
user 2: Third Fifth
user 3:
author: bob
eager author: ada 0
hasOne: 0
tags: 2
synced: y z
detach: 1 0
delete-without-posts: 1
`);
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  90_000,
);

test.skipIf(skip)(
  "Query builder joins qualify columns and bind ON values first",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-joins-"));
    try {
      const exe = buildNative(
        String.raw`import [SQLite], [Statement] from "bpl-sqlite";
import [ModelQuery], [ModelCollection], [JoinClause], [SqlValue] from "bpl-laravel/sqlite";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import free, printf from "std/c.bpl";

struct Post {
    id: long,
    title: string,
}

frame decode(row: *Statement) ret Post {
    local title: String = String.new(row.text(1));
    return Post { id: row.integer(0), title: title.data };
}

frame release(post: *Post) {
    free(post.title);
}

frame posts(db: *SQLite) ret ModelQuery<Post> {
    return ModelQuery<Post>.new(db, "posts", "id,title", decode, release);
}

frame show(label: string, query: *ModelQuery<Post>) {
    local list: ModelCollection<Post> = query.get();
    printf("%s:", label);
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        printf(" %s", list.getRef(i).title);
    }
    printf(" (%d)\n", cast<int>(query.count()));
    list.destroy();
    query.destroy();
}

frame activeAuthors(join: *JoinClause) {
    join.on("users.id", "=", "posts.user_id").where("users.active", "=", SqlValue.Integer(1));
}

frame byName(join: *JoinClause) {
    join.on("u.id", "=", "posts.user_id").orOn("u.id", "=", "posts.editor_id");
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, active INTEGER)");
    db.exec("CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER, editor_id INTEGER, title TEXT)");
    db.exec("INSERT INTO users VALUES (1,'ada',1),(2,'bob',0),(3,'cy',1)");
    db.exec("INSERT INTO posts VALUES (1,1,NULL,'one'),(2,2,3,'two'),(3,9,NULL,'orphan'),(4,1,2,'four')");

    local q: ModelQuery<Post> = posts(&db);
    q.join("users", "users.id", "=", "posts.user_id").where("users.name", SqlValue.Text("ada")).orderBy("id", false);
    show("join", &q);

    q = posts(&db);
    q.leftJoin("users", "users.id", "=", "user_id").whereNull("users.id");
    show("left", &q);

    q = posts(&db);
    q.join("users", activeAuthors).where("title", "!=", SqlValue.Text("four"));
    show("closure", &q);

    q = posts(&db);
    q.join("users as u", byName).where("u.name", SqlValue.Text("cy")).orderBy("id", false);
    show("alias", &q);

    q = posts(&db);
    q.join("users as u", byName).distinct().orderBy("id", false);
    show("distinct", &q);

    q = posts(&db);
    q.rightJoin("users", "users.id", "=", "posts.user_id").orderBy("users.id", false);
    local names: Array<String> = q.pluckText("users.name");
    printf("right:");
    loop (local i: int = 0; i < names.len(); i = i + 1) {
        printf(" %s", names.getRef(i).data);
        names.getRef(i).destroy();
    }
    printf("\n");
    names.destroy();
    q.destroy();

    q = posts(&db);
    q.crossJoin("users").where("users.id", SqlValue.Integer(2));
    printf("cross: %d\n", cast<int>(q.count()));
    q.destroy();

    q = posts(&db);
    q.join("users", "users.id", "=", "posts.user_id");
    try {
        q.delete();
    } catch (message: string) {
        printf("delete: %s\n", message);
    }
    try {
        q.join("users; DROP", "a", "=", "b");
    } catch (message: string) {
        printf("table: %s\n", message);
    }
    try {
        q.join("users", "users.id", "~", "posts.user_id");
    } catch (message: string) {
        printf("operator: %s\n", message);
    }
    try {
        q.where("users..id", SqlValue.Integer(1)).count();
    } catch (message: string) {
        printf("column: %s\n", message);
    }
    q.destroy();
    db.close();
    return 0;
}
`,
        out,
        ["--clang-flag=-l:libsqlite3.so.0"],
      );
      const run = spawnSync(exe, [], { encoding: "utf8", timeout: 10_000 });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(`join: one four (2)
left: orphan (1)
closure: one (1)
alias: two (1)
distinct: one two four (3)
right: ada ada bob cy
cross: 4
delete: Updates and deletes do not support joins
table: Invalid SQL identifier
operator: Invalid query operator
column: Invalid SQL identifier
`);
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  90_000,
);

test.skipIf(skip)(
  "db:seed and migrate --seed run registered seeders",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-seed-"));
    try {
      const exe = buildNative(
        String.raw`import [SQLite], [Statement] from "bpl-sqlite";
import [Schema], [Blueprint], [Migrator], [MigrationCommands], [Seeders], [Seeder] from "bpl-laravel/database";
import [Console] from "bpl-laravel";
import [Env] from "std/env.bpl";
import printf from "std/c.bpl";

frame connect() ret SQLite {
    return SQLite.open(Env.getOr("DB_DATABASE", ":memory:"));
}

frame usersTable(table: *Blueprint) {
    table.id();
    table.string("name", 50);
}

frame up(schema: *Schema) {
    schema.create("users", usersTable);
}

frame down(schema: *Schema) {
    schema.drop("users");
}

frame defineMigrations(migrator: *Migrator) {
    migrator.add("2024_01_01_000000_create_users_table", up, down);
}

frame userSeeder(seeder: *Seeder) {
    seeder.db.exec("INSERT INTO users (name) VALUES ('ada')");
}

frame adminSeeder(seeder: *Seeder) {
    seeder.db.exec("INSERT INTO users (name) VALUES ('admin')");
    seeder.callOnce("UserSeeder");
}

frame databaseSeeder(seeder: *Seeder) {
    seeder.callAll("UserSeeder, AdminSeeder");
    seeder.callSilent("UserSeeder");
}

frame defineSeeders(seeders: *Seeders) {
    seeders.add("DatabaseSeeder", databaseSeeder);
    seeders.add("UserSeeder", userSeeder);
    seeders.add("AdminSeeder", adminSeeder);
}

frame count() {
    local db: SQLite = connect();
    local statement: Statement = db.prepare("SELECT COUNT(*) FROM users");
    statement.step();
    printf("users=%d\n", cast<int>(statement.integer(0)));
    statement.close();
    db.close();
}

frame main(argc: int, argv: *string) ret int {
    local console: Console = Console.new("fixture");
    local commands: MigrationCommands = MigrationCommands.new(connect, defineMigrations);
    commands.seeders(defineSeeders).register(&console);
    local code: int = console.run(argc, argv);
    if ((code == 0) && (Env.get("COUNT") != nullptr)) {
        count();
    }
    console.destroy();
    return code;
}
`,
        out,
        ["--clang-flag=-l:libsqlite3.so.0"],
      );
      const database = join(out, "app.sqlite");
      const run = (args: string[], env: Record<string, string> = {}) => {
        const result = spawnSync(exe, args, {
          encoding: "utf8",
          timeout: 10_000,
          env: {
            ...process.env,
            APP_ENV: "local",
            DB_DATABASE: database,
            COUNT: "1",
            ...env,
          },
        });
        return { code: result.status, out: result.stdout + result.stderr };
      };
      expect(run(["migrate", "--seed"])).toEqual({
        code: 0,
        out: `Migrated: 2024_01_01_000000_create_users_table
Seeding database.
Seeding: UserSeeder
Seeded:  UserSeeder
Seeding: AdminSeeder
Seeded:  AdminSeeder
users=3
`,
      });
      expect(run(["db:seed", "--class=AdminSeeder"])).toEqual({
        code: 0,
        out: `Seeding database.
Seeding: UserSeeder
Seeded:  UserSeeder
users=5
`,
      });
      expect(run(["db:seed", "UserSeeder"]).out).toBe(
        "Seeding database.\nusers=6\n",
      );
      expect(run(["db:seed", "Missing"])).toEqual({
        code: 1,
        out: "Seeding database.\nTarget class [Missing] does not exist.\n",
      });
      expect(
        run(["migrate:fresh", "--seeder=UserSeeder"]).out.split("\n").slice(-3),
      ).toEqual(["Seeding database.", "users=1", ""]);
      const cancelled = "APPLICATION IN PRODUCTION.\nCommand cancelled.\n";
      expect(run(["db:seed"], { APP_ENV: "production" })).toEqual({
        code: 1,
        out: cancelled,
      });
      expect(run(["migrate:fresh"], { APP_ENV: "production" })).toEqual({
        code: 1,
        out: cancelled,
      });
      expect(
        run(["db:seed", "--force", "--class=UserSeeder"], {
          APP_ENV: "production",
        }).out,
      ).toBe("Seeding database.\nusers=2\n");
      expect(run(["migrate:status"], { APP_ENV: "production" }).code).toBe(0);
      expect(run(["db:seed", "--step"]).code).toBe(2);
      expect(run(["migrate:rollback", "--seed"]).code).toBe(2);
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  90_000,
);
