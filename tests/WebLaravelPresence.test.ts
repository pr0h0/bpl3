import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// DatabasePresenceVerifier: `exists` and `unique` against SQLite, with
// the default column, ignored ids and id columns, NULL / NOT_NULL /
// "!value" / value conditions, array values counted distinct, schema
// qualified tables, and the error for a missing table.
const source = String.raw`import [SQLite] from "bpl-sqlite";
import [Validator] from "bpl-laravel/validation";
import [DatabasePresenceVerifier] from "bpl-laravel/presence";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

global VERIFIER: *DatabasePresenceVerifier = nullptr;

frame check(json: string, attribute: string, rules: string) {
    local v: Validator = Validator.fromJson(json);
    local owner: *Validator = &v;
    defer owner.destroy();
    v.usePresenceVerifier(VERIFIER.count);
    v.rule(attribute, rules);
    local errors: String = v.errorsJson();
    printf("%s %s -> %s\n", rules, json, errors.data);
    errors.destroy();
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    db.exec("create table users (id integer primary key, email text, team_id integer, deleted_at text, \"role\" text)");
    db.exec("insert into users (id, email, team_id, deleted_at, role) values (1, 'ada@example.com', 1, null, 'admin'), (2, 'bob@example.com', 2, '2024-01-01', 'user'), (3, 'cy@example.com', 1, null, 'user')");
    db.exec("create table tags (name text)");
    db.exec("insert into tags values ('red'), ('blue'), ('red')");
    local verifier: DatabasePresenceVerifier = DatabasePresenceVerifier.new(&db);
    VERIFIER = &verifier;
    check("{\"email\":\"ada@example.com\"}", "email", "exists:users,email");
    check("{\"email\":\"zed@example.com\"}", "email", "exists:users,email");
    check("{\"email\":\"ada@example.com\"}", "email", "exists:users");
    check("{\"email\":\"ada@example.com\"}", "email", "unique:users,email");
    check("{\"email\":\"ada@example.com\"}", "email", "unique:users,email,1");
    check("{\"email\":\"ada@example.com\"}", "email", "unique:users,email,2");
    check("{\"email\":\"ada@example.com\"}", "email", "unique:users,email,ada@example.com,email");
    check("{\"email\":\"bob@example.com\"}", "email", "exists:users,email,deleted_at,NULL");
    check("{\"email\":\"bob@example.com\"}", "email", "exists:users,email,deleted_at,NOT_NULL");
    check("{\"email\":\"cy@example.com\"}", "email", "exists:users,email,role,!user");
    check("{\"email\":\"cy@example.com\"}", "email", "exists:users,email,team_id,1");
    check("{\"email\":\"cy@example.com\"}", "email", "unique:users,email,NULL,id,team_id,2");
    check("{\"tags\":[\"red\",\"blue\"]}", "tags", "exists:tags,name");
    check("{\"tags\":[\"red\",\"green\"]}", "tags", "exists:tags,name");
    check("{\"tags\":[\"red\",\"red\"]}", "tags", "exists:tags,name");
    check("{\"team\":\"1\"}", "team", "exists:users,team_id");
    check("{\"email\":\"x\"}", "email", "exists:main.users,email");
    try {
        check("{\"email\":\"x\"}", "email", "exists:missing_table,email");
    } catch (message: string) {
        printf("missing table: %s\n", message);
    }
    db.close();
    return 0;
}
`;

const expectedOutput =
  'exists:users,email {"email":"ada@example.com"} -> []\nexists:users,email {"email":"zed@example.com"} -> {"email":["The selected email is invalid."]}\nexists:users {"email":"ada@example.com"} -> []\nunique:users,email {"email":"ada@example.com"} -> {"email":["The email has already been taken."]}\nunique:users,email,1 {"email":"ada@example.com"} -> []\nunique:users,email,2 {"email":"ada@example.com"} -> {"email":["The email has already been taken."]}\nunique:users,email,ada@example.com,email {"email":"ada@example.com"} -> []\nexists:users,email,deleted_at,NULL {"email":"bob@example.com"} -> {"email":["The selected email is invalid."]}\nexists:users,email,deleted_at,NOT_NULL {"email":"bob@example.com"} -> []\nexists:users,email,role,!user {"email":"cy@example.com"} -> {"email":["The selected email is invalid."]}\nexists:users,email,team_id,1 {"email":"cy@example.com"} -> []\nunique:users,email,NULL,id,team_id,2 {"email":"cy@example.com"} -> []\nexists:tags,name {"tags":["red","blue"]} -> []\nexists:tags,name {"tags":["red","green"]} -> {"tags":["The selected tags is invalid."]}\nexists:tags,name {"tags":["red","red"]} -> []\nexists:users,team_id {"team":"1"} -> []\nexists:main.users,email {"email":"x"} -> {"email":["The selected email is invalid."]}\nmissing table: Cannot prepare SQL statement\n';

test.skipIf(skip)(
  "database presence verifier counts rows like Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-presence-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe(expectedOutput);
      expect(run.status).toBe(0);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
