import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Model observer classes: a ModelObserver<T> subclass overrides the events
// it handles and ModelEvents.observe registers all of them after earlier
// listeners, so creating can cancel a create, two observers and a plain
// listener run in registration order, and the soft delete, restore and
// force delete events reach the overrides, without leaking.
const source = String.raw`import [SQLite], [Statement] from "bpl-sqlite";
import [Schema], [Blueprint] from "bpl-laravel/database";
import [ModelQuery], [ModelEvents], [ModelObserver], [ModelClock], [SqlRow], [SqlValue] from "bpl-laravel/sqlite";
import [String] from "std/string.bpl";
import free, printf, strcmp from "std/c.bpl";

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
    table.timestamps();
    table.softDeletes();
}

frame createPosts(schema: *Schema) {
    schema.create("posts", postsTable);
}

# php artisan make:observer PostObserver --model=Post
struct PostObserver: ModelObserver<Post> {
    label: string,
    count: int,
    frame creating(this: *PostObserver, row: *SqlRow) ret bool {
        local title: string = "";
        loop (local i: int = 0; i < row.columns.len(); i = i + 1) {
            if (strcmp(row.columns.get(i), "title") == 0) {
                match (row.values.get(i)) {
                    SqlValue.Text(value) => {
                        title = value;
                    },
                    _ => {
                    },
                };
            }
        }
        printf("  [%s] creating %s\n", this.label, title);
        return strcmp(title, "spam") != 0;
    }
    frame created(this: *PostObserver, post: *Post) {
        this.count = this.count + 1;
        printf("  [%s] created #%ld %s (%d so far)\n", this.label, post.id, post.title, this.count);
    }
    frame updated(this: *PostObserver, post: *Post) {
        printf("  [%s] updated #%ld %s\n", this.label, post.id, post.title);
    }
    frame deleting(this: *PostObserver, post: *Post) ret bool {
        printf("  [%s] deleting #%ld\n", this.label, post.id);
        return true;
    }
    frame trashed(this: *PostObserver, post: *Post) {
        printf("  [%s] trashed #%ld\n", this.label, post.id);
    }
    frame restored(this: *PostObserver, post: *Post) {
        printf("  [%s] restored #%ld\n", this.label, post.id);
    }
    frame forceDeleted(this: *PostObserver, post: *Post) {
        printf("  [%s] forceDeleted #%ld\n", this.label, post.id);
    }
}

# A second observer that only audits saves.
struct AuditObserver: ModelObserver<Post> {
    frame saved(this: *AuditObserver, post: *Post) {
        printf("  [audit] saved #%ld\n", post.id);
    }
}

frame listenerCreated(post: *Post) {
    printf("  [listener] created #%ld\n", post.id);
}

frame posts(db: *SQLite, events: *ModelEvents<Post>) ret ModelQuery<Post> {
    local query: ModelQuery<Post> = ModelQuery<Post>.new(db, "posts", "id,title", decodePost, releasePost);
    query.timestamps().softDeletes().withEvents(events);
    return query;
}

frame main() ret int {
    ModelClock.setTestNow(1700000000);
    local db: SQLite = SQLite.open(":memory:");
    local schema: Schema = Schema.new(&db);
    createPosts(&schema);
    local events: ModelEvents<Post> = ModelEvents<Post>.new();
    local observer: PostObserver = PostObserver { label: "posts", count: 0 };
    local audit: AuditObserver = AuditObserver {};
    events.created(listenerCreated).observe(&observer).observe(&audit);
    local query: ModelQuery<Post> = posts(&db, &events);
    local row: SqlRow = SqlRow.new();
    row.set("title", SqlValue.Text("Hello"));
    printf("create Hello -> %ld\n", query.create(&row));
    row.destroy();
    row = SqlRow.new();
    row.set("title", SqlValue.Text("spam"));
    printf("create spam -> %ld\n", query.create(&row));
    row.destroy();
    row = SqlRow.new();
    row.set("title", SqlValue.Text("Hello again"));
    printf("update #1 -> %d\n", cast<int>(query.updateModel(SqlValue.Integer(1), &row)));
    row.destroy();
    printf("delete #1 -> %d\n", cast<int>(query.deleteModel(SqlValue.Integer(1))));
    printf("restore #1 -> %d\n", cast<int>(query.restoreModel(SqlValue.Integer(1))));
    printf("force delete #1 -> %d\n", cast<int>(query.forceDeleteModel(SqlValue.Integer(1))));
    printf("observer counted %d\n", observer.count);
    query.destroy();
    events.destroy();
    schema.destroy();
    db.close();
    return 0;
}
`;

const expected =
  "  [posts] creating Hello\n  [listener] created #1\n  [posts] created #1 Hello (1 so far)\n  [audit] saved #1\ncreate Hello -> 1\n  [posts] creating spam\ncreate spam -> 0\n  [posts] updated #1 Hello again\n  [audit] saved #1\nupdate #1 -> 1\n  [posts] deleting #1\n  [posts] trashed #1\ndelete #1 -> 1\n  [posts] updated #1 Hello again\n  [audit] saved #1\n  [posts] restored #1\nrestore #1 -> 1\n  [posts] deleting #1\n  [posts] forceDeleted #1\nforce delete #1 -> 1\nobserver counted 1\n";

test.skipIf(skip)(
  "model observers receive Eloquent's events",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-observers-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const result = spawnSync(exe, [], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ASAN_OPTIONS: "detect_leaks=1",
        },
      });
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(expected);
      expect(result.status).toBe(0);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
