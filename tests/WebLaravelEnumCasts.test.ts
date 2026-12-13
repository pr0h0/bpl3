import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Enum casts and custom cast classes: EnumCast stores a unit-variant enum
// by its PHP backing values (strings or integers, in variant order) or its
// variant names, reads NULL as None and throws PHP's ValueError message for
// unknown values, rejects enums with payloads, and, like a custom
// CastsAttributes class, works through a generic spec-constrained helper.
const source = String.raw`import [SQLite], [Statement] from "bpl-sqlite";
import [Cast], [CastsAttributes], [EnumCast] from "bpl-laravel/casts";
import [SqlRow], [SqlValue] from "bpl-laravel/sqlite";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf from "std/c.bpl";

# enum Status: string { case Draft = 'draft'; ... }
enum Status {
    Draft,
    Published,
    Archived,
}

# enum Priority: int { case Low = 1; case High = 3; }
enum Priority {
    Low,
    High,
}

enum Shape {
    Dot,
    Circle(int),
}

# A custom cast class: stores text upper-cased and reads it back with a
# prefix.
struct Shout: CastsAttributes<String> {
    stored: String,
    frame get(this: *Shout, row: *Statement, column: int) ret String {
        local out: StringBuilder = StringBuilder.new(32);
        out.append("read:");
        out.append(row.text(column));
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }
    frame set(this: *Shout, value: *String) ret SqlValue {
        this.stored.destroy();
        this.stored = String.new(value.data);
        loop (local i: int = 0; i < this.stored.length; i = i + 1) {
            local ch: char = this.stored.data[i];
            if ((ch >= 'a') && (ch <= 'z')) {
                this.stored.data[i] = cast<char>(ch - 32);
            }
        }
        return SqlValue.Text(this.stored.data);
    }
}

frame statusName(value: Option<Status>) ret string {
    if (!value.isSome()) {
        return "null";
    }
    match (value.unwrap()) {
        Status.Draft => {
            return "Draft";
        },
        Status.Published => {
            return "Published";
        },
        Status.Archived => {
            return "Archived";
        },
    };
    return "?";
}

# Any CastsAttributes implementation, as a model attribute would use it.
frame roundTrip<T, C: CastsAttributes<T>>(caster: *C, db: *SQLite, value: *T) ret T {
    local stored: SqlValue = caster.set(value);
    local insert: Statement = db.prepare("INSERT INTO attrs (value) VALUES (?)");
    match (stored) {
        SqlValue.Text(text) => {
            insert.bindText(1, text);
        },
        SqlValue.Null => {
            insert.bindNull(1);
        },
        _ => {
        },
    };
    insert.step();
    insert.close();
    local select: Statement = db.prepare("SELECT value FROM attrs ORDER BY rowid DESC LIMIT 1");
    select.step();
    if (select.isNull(0)) {
        printf("  stored NULL\n");
    } else {
        printf("  stored %s\n", select.text(0));
    }
    local result: T = caster.get(&select, 0);
    select.close();
    return result;
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    db.exec("CREATE TABLE posts (id INTEGER PRIMARY KEY, status TEXT, priority INTEGER)");
    db.exec("CREATE TABLE attrs (value TEXT)");
    db.exec("INSERT INTO posts (status, priority) VALUES ('published', 3), (NULL, 1), ('deleted', 1)");
    local status: EnumCast<Status> = EnumCast<Status>.backedBy("draft,published,archived");
    local priority: EnumCast<Priority> = EnumCast<Priority>.backedBy("1,3");
    local rows: Statement = db.prepare("SELECT status, priority FROM posts ORDER BY id");
    loop (rows.step()) {
        try {
            local value: Option<Status> = status.get(&rows, 0);
            local level: Option<Priority> = priority.get(&rows, 1);
            printf("status=%s priority=%s\n", statusName(value), priority.valueOf(level.unwrap()));
        } catch (message: string) {
            printf("threw: %s\n", message);
        }
    }
    rows.close();

    local row: SqlRow = SqlRow.new();
    local archived: Option<Status> = Option<Status>.Some(Status.Archived);
    local none: Option<Status> = Option<Status>.None;
    local high: Option<Priority> = Option<Priority>.Some(Priority.High);
    row.set("status", status.set(&archived));
    row.set("priority", priority.set(&high));
    row.set("other", status.set(&none));
    printf("row columns=%d\n", row.columns.len());
    row.destroy();

    printf("round trip status\n");
    local back: Option<Status> = roundTrip<Option<Status>, EnumCast<Status>>(&status, &db, &archived);
    printf("  -> %s\n", statusName(back));
    back = roundTrip<Option<Status>, EnumCast<Status>>(&status, &db, &none);
    printf("  -> %s\n", statusName(back));

    local names: EnumCast<Status> = EnumCast<Status>.names();
    printf("names: %s %s\n", names.valueOf(Status.Draft), names.valueOf(Status.Archived));
    printf("names from Published: %s\n", statusName(Option<Status>.Some(names.fromValue("Published"))));
    names.destroy();

    try {
        local _wrong: EnumCast<Status> = EnumCast<Status>.backedBy("draft,published");
    } catch (message: string) {
        printf("threw: %s\n", message);
    }
    try {
        local _shapes: EnumCast<Shape> = EnumCast<Shape>.names();
    } catch (message: string) {
        printf("threw: %s\n", message);
    }
    printf("custom cast\n");
    local shout: Shout = Shout { stored: String.new("") };
    local text: String = String.new("hello");
    local read: String = roundTrip<String, Shout>(&shout, &db, &text);
    printf("  -> %s\n", read.data);
    read.destroy();
    text.destroy();
    shout.stored.destroy();

    status.destroy();
    priority.destroy();
    db.close();
    return 0;
}
`;

const expected =
  'status=Published priority=3\nstatus=null priority=1\nthrew: "deleted" is not a valid backing value for enum Status\nrow columns=3\nround trip status\n  stored archived\n  -> Archived\n  stored NULL\n  -> null\nnames: Draft Archived\nnames from Published: Published\nthrew: EnumCast.backedBy needs one value per enum variant\nthrew: EnumCast needs an enum of unit variants\ncustom cast\n  stored HELLO\n  -> read:HELLO\n';

test.skipIf(skip)(
  "enum casts and custom casts follow Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-enum-casts-"));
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
