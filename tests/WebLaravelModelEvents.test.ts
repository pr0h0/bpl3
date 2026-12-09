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

// Eloquent model events: create/updateModel/deleteModel/restoreModel/
// forceDeleteModel fire Laravel's events in Laravel's order, "-ing"
// listeners can change the row or cancel, retrieved fires on hydration,
// withoutEvents mutes them, and query-builder writes stay silent.
const probe = String.raw`import [SQLite], [Statement] from "bpl-sqlite";
import [Schema], [Blueprint] from "bpl-laravel/database";
import [ModelQuery], [ModelEvents], [ModelClock], [ModelCollection], [SqlRow], [SqlValue] from "bpl-laravel/sqlite";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import free, printf, strcmp from "std/c.bpl";

struct Post {
    id: long,
    title: string,
    slug: string,
}

frame decodePost(row: *Statement) ret Post {
    local title: String = String.new(row.text(1));
    local slug: String = String.new(row.text(2));
    return Post { id: row.integer(0), title: title.data, slug: slug.data };
}

frame releasePost(post: *Post) {
    free(post.title);
    free(post.slug);
}

frame postsTable(table: *Blueprint) {
    table.id();
    table.string("title", 100);
    table.string("slug", 100).defaultText("-");
    table.timestamps();
    table.softDeletes();
}

frame createPosts(schema: *Schema) {
    schema.create("posts", postsTable);
}

global EVENTS: *ModelEvents<Post> = nullptr;

frame posts(db: *SQLite) ret ModelQuery<Post> {
    local query: ModelQuery<Post> = ModelQuery<Post>.new(db, "posts", "id,title,slug", decodePost, releasePost);
    query.timestamps().softDeletes().withEvents(EVENTS);
    return query;
}

frame text(row: *SqlRow, column: string) ret string {
    loop (local i: int = 0; i < row.columns.len(); i = i + 1) {
        if (strcmp(row.columns.get(i), column) == 0) {
            match (row.values.get(i)) {
                SqlValue.Text(value) => {
                    return value;
                },
                SqlValue.Null => {
                    return "NULL";
                },
                _ => {
                    return "?";
                },
            };
        }
    }
    return "-";
}

frame saving(row: *SqlRow) ret bool {
    printf("  saving title=%s\n", text(row, "title"));
    return true;
}

frame creating(row: *SqlRow) ret bool {
    printf("  creating title=%s\n", text(row, "title"));
    if (strcmp(text(row, "title"), "blocked") == 0) {
        return false;
    }
    # Like a slug set in a creating listener.
    row.set("slug", SqlValue.Text("from-creating"));
    return true;
}

frame created(post: *Post) {
    printf("  created #%ld %s slug=%s\n", post.id, post.title, post.slug);
}

frame saved(post: *Post) {
    printf("  saved #%ld %s\n", post.id, post.title);
}

frame updating(post: *Post, changes: *SqlRow) ret bool {
    printf("  updating #%ld %s -> %s\n", post.id, post.title, text(changes, "title"));
    return strcmp(text(changes, "title"), "nope") != 0;
}

frame updated(post: *Post) {
    printf("  updated #%ld %s\n", post.id, post.title);
}

frame deleting(post: *Post) ret bool {
    printf("  deleting #%ld\n", post.id);
    return post.id != 3;
}

frame trashed(post: *Post) {
    printf("  trashed #%ld\n", post.id);
}

frame deleted(post: *Post) {
    printf("  deleted #%ld\n", post.id);
}

frame restoring(post: *Post) ret bool {
    printf("  restoring #%ld\n", post.id);
    return true;
}

frame restored(post: *Post) {
    printf("  restored #%ld\n", post.id);
}

frame forceDeleting(post: *Post) ret bool {
    printf("  forceDeleting #%ld\n", post.id);
    return true;
}

frame forceDeleted(post: *Post) {
    printf("  forceDeleted #%ld\n", post.id);
}

frame retrieved(post: *Post) {
    printf("  retrieved #%ld\n", post.id);
}

global DB: *SQLite = nullptr;

frame quietCreate() {
    local query: ModelQuery<Post> = posts(DB);
    local row: SqlRow = SqlRow.new();
    row.set("title", SqlValue.Text("quiet"));
    printf("  quiet id=%ld\n", query.create(&row));
    row.destroy();
    query.destroy();
}

frame create(title: string) {
    local query: ModelQuery<Post> = posts(DB);
    local row: SqlRow = SqlRow.new();
    row.set("title", SqlValue.Text(title));
    printf("create %s -> %ld\n", title, query.create(&row));
    row.destroy();
    query.destroy();
}

frame rename(id: long, title: string) {
    local query: ModelQuery<Post> = posts(DB);
    local row: SqlRow = SqlRow.new();
    row.set("title", SqlValue.Text(title));
    printf("update #%ld %s -> %d\n", id, title, cast<int>(query.updateModel(SqlValue.Integer(id), &row)));
    row.destroy();
    query.destroy();
}

frame main() ret int {
    ModelClock.setTestNow(1700000000);
    local db: SQLite = SQLite.open(":memory:");
    DB = &db;
    local schema: Schema = Schema.new(&db);
    createPosts(&schema);
    local events: ModelEvents<Post> = ModelEvents<Post>.new();
    EVENTS = &events;
    events.saving(saving).creating(creating).created(created).saved(saved).updating(updating).updated(updated);
    events.deleting(deleting).trashed(trashed).deleted(deleted).restoring(restoring).restored(restored);
    events.forceDeleting(forceDeleting).forceDeleted(forceDeleted).retrieved(retrieved);

    create("First");
    create("blocked");
    create("Second");
    create("Third");

    printf("find\n");
    local finder: ModelQuery<Post> = posts(&db);
    local found: Option<Post> = finder.find(2);
    local post: Post = found.unwrap();
    releasePost(&post);
    finder.destroy();
    printf("get\n");
    local lister: ModelQuery<Post> = posts(&db);
    local all: ModelCollection<Post> = lister.get();
    printf("  %d posts\n", all.len());
    all.destroy();
    lister.destroy();

    rename(1, "First edited");
    rename(1, "nope");
    rename(9, "missing");

    printf("delete #2 -> ");
    local remover: ModelQuery<Post> = posts(&db);
    printf("%d\n", cast<int>(remover.deleteModel(SqlValue.Integer(2))));
    printf("delete #3 (cancelled) -> %d\n", cast<int>(remover.deleteModel(SqlValue.Integer(3))));
    printf("delete #2 again -> %d\n", cast<int>(remover.deleteModel(SqlValue.Integer(2))));
    printf("restore #2\n");
    printf("  -> %d\n", cast<int>(remover.restoreModel(SqlValue.Integer(2))));
    printf("force delete #2\n");
    printf("  -> %d\n", cast<int>(remover.forceDeleteModel(SqlValue.Integer(2))));
    remover.destroy();

    printf("query builder writes\n");
    local mass: ModelQuery<Post> = posts(&db);
    local row: SqlRow = SqlRow.new();
    row.set("title", SqlValue.Text("mass"));
    printf("  updated %d\n", mass.where("id", SqlValue.Integer(3)).update(&row));
    row.destroy();
    mass.destroy();
    local raw: ModelQuery<Post> = posts(&db);
    local inserted: SqlRow = SqlRow.new();
    inserted.set("title", SqlValue.Text("raw"));
    printf("  inserted %ld\n", raw.insert(&inserted));
    inserted.destroy();
    raw.destroy();

    printf("withoutEvents\n");
    events.withoutEvents(quietCreate);

    local dump: Statement = db.prepare("SELECT id, title, slug, coalesce(deleted_at, '-') FROM posts ORDER BY id");
    loop (dump.step()) {
        printf("row %ld %s %s %s\n", dump.integer(0), dump.text(1), dump.text(2), dump.text(3));
    }
    dump.close();
    events.destroy();
    schema.destroy();
    db.close();
    return 0;
}
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Eloquent model events",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-model-events-"));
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
      expect(run.stdout).toBe(
        [
          "  saving title=First",
          "  creating title=First",
          "  created #1 First slug=from-creating",
          "  saved #1 First",
          "create First -> 1",
          "  saving title=blocked",
          "  creating title=blocked",
          "create blocked -> 0",
          "  saving title=Second",
          "  creating title=Second",
          "  created #2 Second slug=from-creating",
          "  saved #2 Second",
          "create Second -> 2",
          "  saving title=Third",
          "  creating title=Third",
          "  created #3 Third slug=from-creating",
          "  saved #3 Third",
          "create Third -> 3",
          "find",
          "  retrieved #2",
          "get",
          "  retrieved #1",
          "  retrieved #2",
          "  retrieved #3",
          "  3 posts",
          "  saving title=First edited",
          "  updating #1 First -> First edited",
          "  updated #1 First edited",
          "  saved #1 First edited",
          "update #1 First edited -> 1",
          "  saving title=nope",
          "  updating #1 First edited -> nope",
          "update #1 nope -> 0",
          "update #9 missing -> 0",
          "delete #2 ->   deleting #2",
          "  trashed #2",
          "  deleted #2",
          "1",
          "  deleting #3",
          "delete #3 (cancelled) -> 0",
          "delete #2 again -> 0",
          "restore #2",
          "  restoring #2",
          "  saving title=-",
          "  updating #2 Second -> -",
          "  updated #2 Second",
          "  saved #2 Second",
          "  restored #2",
          "  -> 1",
          "force delete #2",
          "  forceDeleting #2",
          "  deleting #2",
          "  deleted #2",
          "  forceDeleted #2",
          "  -> 1",
          "query builder writes",
          "  updated 1",
          "  inserted 4",
          "withoutEvents",
          "  quiet id=5",
          "row 1 First edited from-creating -",
          "row 3 mass from-creating -",
          "row 4 raw - -",
          "row 5 quiet - -",
          "",
        ].join("\n"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
