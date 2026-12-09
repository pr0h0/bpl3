import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";

// Eloquent timestamps and SoftDeletes on the typed query builder.
const probe = String.raw`import [SQLite], [Statement] from "bpl-sqlite";
import [Schema], [Blueprint] from "bpl-laravel/database";
import [ModelQuery], [ModelClock], [ModelCollection], [SqlRow], [SqlValue] from "bpl-laravel/sqlite";
import [String] from "std/string.bpl";
import free, printf from "std/c.bpl";

struct Post {
    id: long,
    title: string,
}

frame decodePost(row: *Statement) ret Post {
    local title: String = String.new(row.text(1));
    return Post { id: row.integer(0), title: title.data };
}

frame releasePost(post: *Post) {
    free(post.title);
}

frame postsTable(table: *Blueprint) {
    table.id();
    table.string("title", 100);
    table.integer("votes").defaultInt(0);
    table.timestamps();
    table.softDeletes();
}

frame createPosts(schema: *Schema) {
    schema.create("posts", postsTable);
}

frame posts(db: *SQLite) ret ModelQuery<Post> {
    local query: ModelQuery<Post> = ModelQuery<Post>.new(db, "posts", "id,title", decodePost, releasePost);
    query.timestamps().softDeletes();
    return query;
}

frame dump(db: *SQLite) {
    local row: Statement = db.prepare("SELECT id, title, votes, created_at, updated_at, coalesce(deleted_at, '-') FROM posts ORDER BY id");
    loop (row.step()) {
        printf("  %ld %s votes=%ld created=%s updated=%s deleted=%s\n", row.integer(0), row.text(1), row.integer(2), row.text(3), row.text(4), row.text(5));
    }
    row.close();
}

frame titles(label: string, query: *ModelQuery<Post>) {
    local found: ModelCollection<Post> = query.orderBy("id", false).get();
    printf("%s:", label);
    loop (local i: int = 0; i < found.len(); i = i + 1) {
        printf(" %s", found.getRef(i).title);
    }
    printf(" (count=%ld)\n", query.count());
    found.destroy();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    local schema: Schema = Schema.new(&db);
    createPosts(&schema);
    ModelClock.setTestNow(1700000000);

    local insert: ModelQuery<Post> = posts(&db);
    local row: SqlRow = SqlRow.new();
    row.set("title", SqlValue.Text("first"));
    insert.insert(&row);
    row.set("title", SqlValue.Text("second"));
    insert.insert(&row);
    row.set("title", SqlValue.Text("third"));
    row.set("created_at", SqlValue.Text("2020-01-01 00:00:00"));
    insert.insert(&row);
    row.destroy();
    insert.destroy();
    dump(&db);

    ModelClock.setTestNow(1700000060);
    local update: ModelQuery<Post> = posts(&db);
    local changes: SqlRow = SqlRow.new();
    changes.set("title", SqlValue.Text("first!"));
    printf("updated=%d\n", update.where("id", SqlValue.Integer(1)).update(&changes));
    changes.destroy();
    update.destroy();
    ModelClock.setTestNow(1700000120);
    local bump: ModelQuery<Post> = posts(&db);
    printf("incremented=%d\n", bump.where("id", SqlValue.Integer(2)).increment("votes", 5));
    bump.destroy();
    dump(&db);

    ModelClock.setTestNow(1700000180);
    local remove: ModelQuery<Post> = posts(&db);
    printf("deleted=%d\n", remove.where("id", SqlValue.Integer(2)).delete());
    remove.destroy();
    local again: ModelQuery<Post> = posts(&db);
    printf("deleted again=%d\n", again.where("id", SqlValue.Integer(2)).delete());
    again.destroy();
    dump(&db);

    local visible: ModelQuery<Post> = posts(&db);
    titles("visible", &visible);
    visible.destroy();
    local all: ModelQuery<Post> = posts(&db);
    all.withTrashed();
    titles("withTrashed", &all);
    all.destroy();
    local trashed: ModelQuery<Post> = posts(&db);
    trashed.onlyTrashed();
    titles("onlyTrashed", &trashed);
    trashed.destroy();
    local filtered: ModelQuery<Post> = posts(&db);
    filtered.where("title", SqlValue.Text("second")).orWhere("title", SqlValue.Text("third"));
    titles("filtered", &filtered);
    filtered.destroy();
    local hidden: ModelQuery<Post> = posts(&db);
    local renamed: SqlRow = SqlRow.new();
    renamed.set("title", SqlValue.Text("ghost"));
    printf("update trashed=%d\n", hidden.where("id", SqlValue.Integer(2)).update(&renamed));
    renamed.destroy();
    hidden.destroy();

    ModelClock.setTestNow(1700000240);
    local restore: ModelQuery<Post> = posts(&db);
    printf("restored=%d\n", restore.where("id", SqlValue.Integer(2)).restore());
    restore.destroy();
    local touch: ModelQuery<Post> = posts(&db);
    printf("touched=%d\n", touch.where("id", SqlValue.Integer(3)).touch());
    touch.destroy();
    dump(&db);

    local trash: ModelQuery<Post> = posts(&db);
    trash.where("id", SqlValue.Integer(3)).delete();
    trash.destroy();
    local force: ModelQuery<Post> = posts(&db);
    printf("force deleted=%d\n", force.where("id", ">", SqlValue.Integer(1)).forceDelete());
    force.destroy();
    dump(&db);

    local plain: ModelQuery<Post> = ModelQuery<Post>.new(&db, "posts", "id,title", decodePost, releasePost);
    try {
        plain.withTrashed();
    } catch (message: string) {
        printf("plain: %s\n", message);
    }
    printf("plain delete=%d\n", plain.delete());
    plain.destroy();
    db.close();
    return 0;
}
`;

const expected = `  1 first votes=0 created=2023-11-14 22:13:20 updated=2023-11-14 22:13:20 deleted=-
  2 second votes=0 created=2023-11-14 22:13:20 updated=2023-11-14 22:13:20 deleted=-
  3 third votes=0 created=2020-01-01 00:00:00 updated=2023-11-14 22:13:20 deleted=-
updated=1
incremented=1
  1 first! votes=0 created=2023-11-14 22:13:20 updated=2023-11-14 22:14:20 deleted=-
  2 second votes=5 created=2023-11-14 22:13:20 updated=2023-11-14 22:15:20 deleted=-
  3 third votes=0 created=2020-01-01 00:00:00 updated=2023-11-14 22:13:20 deleted=-
deleted=1
deleted again=0
  1 first! votes=0 created=2023-11-14 22:13:20 updated=2023-11-14 22:14:20 deleted=-
  2 second votes=5 created=2023-11-14 22:13:20 updated=2023-11-14 22:16:20 deleted=2023-11-14 22:16:20
  3 third votes=0 created=2020-01-01 00:00:00 updated=2023-11-14 22:13:20 deleted=-
visible: first! third (count=2)
withTrashed: first! second third (count=3)
onlyTrashed: second (count=1)
filtered: third (count=1)
update trashed=0
restored=1
touched=1
  1 first! votes=0 created=2023-11-14 22:13:20 updated=2023-11-14 22:14:20 deleted=-
  2 second votes=5 created=2023-11-14 22:13:20 updated=2023-11-14 22:17:20 deleted=-
  3 third votes=0 created=2020-01-01 00:00:00 updated=2023-11-14 22:17:20 deleted=-
force deleted=2
  1 first! votes=0 created=2023-11-14 22:13:20 updated=2023-11-14 22:14:20 deleted=-
plain: The model does not use soft deletes
plain delete=1
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel model timestamps and soft deletes",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-soft-deletes-"));
    try {
      const exe = buildNative(probe, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  240_000,
);
