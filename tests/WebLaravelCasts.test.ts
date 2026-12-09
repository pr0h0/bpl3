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

// The probe spells the emoji as BPL's \uD83D\uDE00: under `bun test`, Bun
// rewrites an astral character inside String.raw as the text \u{1f600}.
// Eloquent attribute casts: the write casts store values as Laravel's
// $casts do (json_encode's escaping, "Y-m-d H:i:s" dates, 1/0 booleans,
// rounded decimals, encrypted strings) and the read casts decode them.
const probe = String.raw`import [SQLite], [Statement] from "bpl-sqlite";
import [ModelQuery], [ModelCollection], [SqlRow], [SqlValue] from "bpl-laravel/sqlite";
import [Cast] from "bpl-laravel/casts";
import [Encrypter] from "bpl-laravel/encryption";
import [Json], [JsonValue] from "bpl-json";
import [Date], [DateTime] from "std/date.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

global CRYPT: *Encrypter = nullptr;

struct Setting {
    id: long,
    active: bool,
    options: *JsonValue,
    published: Option<DateTime>,
    day: Option<Date>,
    stamp: long,
    price: String,
    secret: Option<String>,
}

frame decodeSetting(row: *Statement) ret Setting {
    return Setting { id: row.integer(0), active: Cast.boolean(row, 1), options: Cast.json(row, 2), published: Cast.datetime(row, 3), day: Cast.date(row, 3), stamp: Cast.timestamp(row, 3, -1), price: Cast.decimal(row, 4, 2), secret: Cast.encrypted(row, 5, CRYPT) };
}

frame releaseSetting(setting: *Setting) {
    if (setting.options != nullptr) {
        setting.options.destroy();
    }
    setting.price.destroy();
    if (setting.secret.isSome()) {
        local text: String = setting.secret.unwrap();
        text.destroy();
    }
}

frame main() ret int {
    local encrypter: Encrypter = Encrypter.fromKey("base64:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "AES-256-CBC");
    CRYPT = &encrypter;
    local db: SQLite = SQLite.open(":memory:");
    db.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY, active INTEGER, options TEXT, published_at TEXT, price REAL, secret TEXT)");

    local options: *JsonValue = Json.parse("{\"theme\":\"dark/blue\",\"name\":\"Zoë \uD83D\uDE00\",\"tags\":[1,2.5,true,null]}");
    local json: String = Cast.fromJson(options);
    options.destroy();
    printf("json %s\n", json.data);
    local moment: DateTime = DateTime.new(2026, 12, 9, 14, 30, 5);
    local when: String = Cast.fromDateTime(&moment);
    local price: String = Cast.fromDecimal(19.987, 2);
    local secret: String = Cast.fromEncrypted("s3cret", &encrypter);
    printf("datetime %s price %s\n", when.data, price.data);

    local query: ModelQuery<Setting> = ModelQuery<Setting>.new(&db, "settings", "id,active,options,published_at,price,secret", decodeSetting, releaseSetting);
    local row: SqlRow = SqlRow.new();
    row.set("active", Cast.fromBool(true)).set("options", SqlValue.Text(json.data)).set("published_at", SqlValue.Text(when.data)).set("price", SqlValue.Text(price.data)).set("secret", SqlValue.Text(secret.data));
    query.insert(&row);
    row.destroy();
    local empty: SqlRow = SqlRow.new();
    empty.set("active", Cast.fromBool(false)).set("published_at", SqlValue.Text("2026-01-02"));
    query.insert(&empty);
    empty.destroy();
    local raw: SqlRow = SqlRow.new();
    raw.set("active", SqlValue.Text("0")).set("published_at", SqlValue.Text("1700000000"));
    query.insert(&raw);
    raw.destroy();

    local all: ModelCollection<Setting> = query.get();
    loop (local i: int = 0; i < all.len(); i = i + 1) {
        local setting: *Setting = all.getRef(i);
        printf("#%ld active=%d", setting.id, cast<int>(setting.active));
        if (setting.options != nullptr) {
            local name: *JsonValue = setting.options.get("name");
            printf(" name=%s theme=%s", name.asString(""), setting.options.get("theme").asString(""));
        }
        if (setting.published.isSome()) {
            local at: DateTime = setting.published.unwrap();
            local text: String = Cast.fromDateTime(&at);
            printf(" at=%s", text.data);
            text.destroy();
        }
        if (setting.day.isSome()) {
            local day: Date = setting.day.unwrap();
            local dayText: String = Cast.fromDate(&day);
            printf(" day=%s", dayText.data);
            dayText.destroy();
        }
        printf(" stamp=%ld", setting.stamp);
        if (setting.price.data != nullptr) {
            printf(" price=%s", setting.price.data);
        }
        if (setting.secret.isSome()) {
            printf(" secret=%s", setting.secret.unwrap().data);
        }
        printf("\n");
    }
    all.destroy();
    query.destroy();

    json.destroy();
    when.destroy();
    price.destroy();
    secret.destroy();
    encrypter.destroy();
    db.close();
    return 0;
}
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Eloquent attribute casts",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-casts-"));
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
      // PHP: json_encode(['theme' => 'dark/blue', 'name' => 'Zoë 😀', 'tags' => [1, 2.5, true, null]])
      // A plain string: Bun also rewrites \u escapes inside String.raw.
      const json =
        '{"theme":"dark\\/blue","name":"Zo\\u00eb \\ud83d\\ude00","tags":[1,2.5,true,null]}';
      expect(run.stdout).toBe(
        [
          `json ${json}`,
          "datetime 2026-12-09 14:30:05 price 19.99",
          "#1 active=1 name=Zoë 😀 theme=dark/blue at=2026-12-09 14:30:05 day=2026-12-09 00:00:00 stamp=1796826605 price=19.99 secret=s3cret",
          "#2 active=0 at=2026-01-02 00:00:00 day=2026-01-02 00:00:00 stamp=1767312000",
          "#3 active=0 at=2023-11-14 22:13:20 day=2023-11-14 00:00:00 stamp=1700000000",
          "",
        ].join("\n"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
