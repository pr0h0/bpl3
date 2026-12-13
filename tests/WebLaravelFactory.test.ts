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
const skip = process.platform !== "linux" || !sqlitePath.includes("/");

test.skipIf(skip)(
  "Laravel factories create models with states, sequences and relations",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-factory-"));
    try {
      const exe = buildNative(
        String.raw`import [SQLite], [Statement] from "bpl-sqlite";
import [ModelQuery], [ModelCollection], [SqlRow], [SqlValue] from "bpl-laravel/sqlite";
import [Factory], [Faker] from "bpl-laravel/factory";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import free, printf, strcmp, strlen from "std/c.bpl";

extern strstr(haystack: string, needle: string) ret string;

struct User {
    id: long,
    name: string,
    email: string,
    admin: long,
}

struct Post {
    id: long,
    userId: long,
    title: string,
}

global db: SQLite;
global hooked: int = 0;

frame decodeUser(row: *Statement) ret User {
    local name: String = String.new(row.text(1));
    local email: String = String.new(row.text(2));
    return User { id: row.integer(0), name: name.data, email: email.data, admin: row.integer(3) };
}

frame releaseUser(user: *User) {
    free(user.name);
    free(user.email);
}

frame decodePost(row: *Statement) ret Post {
    local title: String = String.new(row.text(2));
    return Post { id: row.integer(0), userId: row.integer(1), title: title.data };
}

frame releasePost(post: *Post) {
    free(post.title);
}

frame users() ret ModelQuery<User> {
    return ModelQuery<User>.new(&db, "users", "id,name,email,admin", decodeUser, releaseUser);
}

frame posts() ret ModelQuery<Post> {
    return ModelQuery<Post>.new(&db, "posts", "id,user_id,title", decodePost, releasePost);
}

frame userDefinition(row: *SqlRow, fake: *Faker) {
    row.set("name", SqlValue.Text(fake.name())).set("email", SqlValue.Text(fake.unique().safeEmail())).set("admin", SqlValue.Integer(0));
}

frame postDefinition(row: *SqlRow, fake: *Faker) {
    row.set("title", SqlValue.Text(fake.sentence(4)));
}

frame admin(row: *SqlRow, _fake: *Faker) {
    row.set("admin", SqlValue.Integer(1));
}

frame numbered(row: *SqlRow, index: int) {
    if (index == 0) {
        row.set("title", SqlValue.Text("first"));
    }
}

frame hook(_user: *User) {
    hooked += 1;
}

frame scalar(sql: string) ret long {
    local statement: Statement = db.prepare(sql);
    statement.step();
    local value: long = statement.integer(0);
    statement.close();
    return value;
}

frame main() ret int {
    db = SQLite.open(":memory:");
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, admin INTEGER)");
    db.exec("CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT)");

    local fake: Faker = Faker.seeded(42);
    local again: Faker = Faker.seeded(42);
    printf("seeded: %d\n", cast<int>(strcmp(fake.name(), again.name()) == 0));
    again.destroy();
    printf("number: %d\n", cast<int>(fake.numberBetween(5, 5)));
    local digits: string = fake.numerify("##-??");
    printf("numerify: %d %d %c\n", cast<int>(strlen(digits)), cast<int>((digits[0] >= '0') && (digits[0] <= '9')), digits[3]);
    local both: string = fake.bothify("#?");
    printf("bothify: %d %d\n", cast<int>((both[0] >= '0') && (both[0] <= '9')), cast<int>((both[1] >= 'a') && (both[1] <= 'z')));
    local uuid: string = fake.uuid();
    printf("uuid: %d %c %c\n", cast<int>(strlen(uuid)), uuid[14], uuid[8]);
    local sentence: string = fake.sentence(6);
    printf("sentence: %d %c\n", cast<int>((sentence[0] >= 'A') && (sentence[0] <= 'Z')), sentence[strlen(sentence) - 1]);
    printf("text: %d\n", cast<int>(strlen(fake.text(60)) <= 60));
    printf("element: %s\n", fake.randomElement("draft"));
    local date: string = fake.date();
    printf("date: %d %c %c\n", cast<int>(strlen(date)), date[4], date[7]);
    printf("dateTime: %d\n", cast<int>(strlen(fake.dateTime())));
    printf("safeEmail: %d\n", cast<int>(strstr(fake.safeEmail(), "@example.") != nullptr));
    local seen: int = 0;
    loop (local i: int = 0; i < 10; i = i + 1) {
        seen += cast<int>(fake.unique().numberBetween(1, 10));
    }
    printf("unique sum: %d\n", seen);
    try {
        fake.unique().numberBetween(1, 10);
    } catch (message: string) {
        printf("%s\n", message);
    }
    fake.resetUnique();
    printf("reset: %d\n", cast<int>(fake.unique().numberBetween(3, 3)));

    local userFactory: Factory<User> = Factory<User>.using(users, userDefinition, &fake);
    local created: ModelCollection<User> = userFactory.count(3).afterCreating(hook).create();
    printf("created: %d ids %d..%d hooked %d\n", created.len(), cast<int>(created.getRef(0).id), cast<int>(created.getRef(2).id), hooked);
    created.destroy();

    local postFactory: Factory<Post> = Factory<Post>.new(posts, postDefinition);
    local admins: Factory<User> = Factory<User>.using(users, userDefinition, &fake);
    admins.state(admin).has<Post>(postFactory.count(2).sequence(numbered), "user_id");
    local boss: User = admins.set("name", SqlValue.Text("Boss")).createOne();
    printf("boss: %s admin=%d posts=%d\n", boss.name, cast<int>(boss.admin), cast<int>(scalar("SELECT COUNT(*) FROM posts WHERE user_id = (SELECT id FROM users WHERE name = 'Boss')")));
    printf("first: %d\n", cast<int>(scalar("SELECT COUNT(*) FROM posts WHERE title = 'first'")));
    releaseUser(&boss);

    local owned: Factory<Post> = Factory<Post>.new(posts, postDefinition);
    local owner: Factory<User> = Factory<User>.using(users, userDefinition, &fake);
    local flags: Array<SqlValue> = Array<SqlValue>.new(2);
    flags.push(SqlValue.Text("A"));
    flags.push(SqlValue.Text("B"));
    local titled: ModelCollection<Post> = owned.for<User>(&owner, "user_id").sequence("title", &flags).count(3).create();
    printf("for: %s %s %s same-owner=%d users=%d\n", titled.getRef(0).title, titled.getRef(1).title, titled.getRef(2).title, cast<int>((titled.getRef(0).userId == titled.getRef(2).userId) && (titled.getRef(0).userId > 0)), cast<int>(scalar("SELECT COUNT(*) FROM users")));
    titled.destroy();

    local rows: Array<SqlRow> = userFactory.count(2).raw();
    printf("raw: %d %d\n", rows.len(), rows.getRef(0).columns.len());
    loop (local i: int = 0; i < rows.len(); i = i + 1) {
        rows.getRef(i).destroy();
    }
    rows.destroy();
    printf("users: %d\n", cast<int>(scalar("SELECT COUNT(*) FROM users")));

    flags.destroy();
    owner.destroy();
    owned.destroy();
    admins.destroy();
    postFactory.destroy();
    userFactory.destroy();
    fake.destroy();
    db.close();
    return 0;
}
`,
        out,
        ["--clang-flag=-l:libsqlite3.so.0"],
      );
      const run = spawnSync(exe, [], { encoding: "utf8", timeout: 10_000 });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(`seeded: 1
number: 5
numerify: 5 1 ?
bothify: 1 1
uuid: 36 4 -
sentence: 1 .
text: 1
element: draft
date: 10 - -
dateTime: 19
safeEmail: 1
unique sum: 55
Maximum retries of 10000 reached without finding a unique value
reset: 3
created: 3 ids 1..3 hooked 3
boss: Boss admin=1 posts=2
first: 1
for: A B A same-owner=1 users=5
raw: 2 3
users: 5
`);
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  90_000,
);
