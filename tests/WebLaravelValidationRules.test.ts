import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// The timezone rule (DateTimeZone groups, PER_COUNTRY, ALL_WITH_BC and
// the PHP errors for unknown groups and missing countries) and the
// Password rule object (inner string/min/max validation, mixed case per
// line, letters, numbers, symbols, extra rules, custom messages and
// attributes).
const timezoneSource = String.raw`import [Validator] from "bpl-laravel/validation";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame check(json: string, rules: string) {
    local v: Validator = Validator.fromJson(json);
    local owner: *Validator = &v;
    defer owner.destroy();
    v.rule("tz", rules);
    try {
        local errors: String = v.errorsJson();
        printf("%s %s -> %s\n", rules, json, errors.data);
        errors.destroy();
    } catch (message: string) {
        printf("%s %s -> threw %s\n", rules, json, message);
    }
}

frame main() ret int {
    check("{\"tz\":\"Europe/Sarajevo\"}", "timezone");
    check("{\"tz\":\"UTC\"}", "timezone");
    check("{\"tz\":\"utc\"}", "timezone");
    check("{\"tz\":\"US/Eastern\"}", "timezone");
    check("{\"tz\":\"US/Eastern\"}", "timezone:all_with_bc");
    check("{\"tz\":\"Etc/GMT+5\"}", "timezone:ALL_WITH_BC");
    check("{\"tz\":\"America/New_York\"}", "timezone:Europe");
    check("{\"tz\":\"Europe/Paris\"}", "timezone:europe");
    check("{\"tz\":\"UTC\"}", "timezone:utc");
    check("{\"tz\":\"America/New_York\"}", "timezone:per_country,US");
    check("{\"tz\":\"America/New_York\"}", "timezone:per_country,us");
    check("{\"tz\":\"Europe/Paris\"}", "timezone:per_country,US");
    check("{\"tz\":\"Europe/Paris\"}", "timezone:per_country");
    check("{\"tz\":\"Europe/Paris\"}", "timezone:mars");
    check("{\"tz\":5}", "timezone");
    check("{\"tz\":\"\"}", "timezone");
    check("{\"tz\":\"Mars/Base\"}", "timezone");
    return 0;
}
`;

const timezoneOutput =
  'timezone {"tz":"Europe/Sarajevo"} -> {}\ntimezone {"tz":"UTC"} -> {}\ntimezone {"tz":"utc"} -> {"tz":["The tz field must be a valid timezone."]}\ntimezone {"tz":"US/Eastern"} -> {"tz":["The tz field must be a valid timezone."]}\ntimezone:all_with_bc {"tz":"US/Eastern"} -> {}\ntimezone:ALL_WITH_BC {"tz":"Etc/GMT+5"} -> {}\ntimezone:Europe {"tz":"America/New_York"} -> {"tz":["The tz field must be a valid timezone."]}\ntimezone:europe {"tz":"Europe/Paris"} -> {}\ntimezone:utc {"tz":"UTC"} -> {}\ntimezone:per_country,US {"tz":"America/New_York"} -> {}\ntimezone:per_country,us {"tz":"America/New_York"} -> {}\ntimezone:per_country,US {"tz":"Europe/Paris"} -> {"tz":["The tz field must be a valid timezone."]}\ntimezone:per_country {"tz":"Europe/Paris"} -> threw timezone_identifiers_list(): Argument #2 ($countryCode) must be a two-letter ISO 3166-1 compatible country code when argument #1 ($timezoneGroup) is DateTimeZone::PER_COUNTRY\ntimezone:mars {"tz":"Europe/Paris"} -> threw Undefined constant DateTimeZone::MARS\ntimezone {"tz":5} -> {"tz":["The tz field must be a valid timezone."]}\ntimezone {"tz":""} -> {}\ntimezone {"tz":"Mars/Base"} -> {"tz":["The tz field must be a valid timezone."]}\n';

const passwordSource = String.raw`import [Validator], [Password] from "bpl-laravel/validation";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame check(label: string, json: string, password: Password, custom: string, customText: string) {
    local v: Validator = Validator.fromJson(json);
    local owner: *Validator = &v;
    defer owner.destroy();
    if (custom != nullptr) {
        if (custom[0] == '@') {
            v.attribute("password", &custom[1]);
        } else {
            v.message(custom, customText);
        }
    }
    v.rule("password", "required");
    v.rulePassword("password", password);
    local errors: String = v.errorsJson();
    printf("%s -> %s failed=%d\n", label, errors.data, v.failedRule("password", "password"));
    errors.destroy();
}

frame main() ret int {
    local strong: Password = Password.min(8).letters().mixedCase().numbers().symbols();
    check("short", "{\"password\":\"abc\"}", strong, nullptr, nullptr);
    check("strong", "{\"password\":\"Passw0rd!\"}", strong, nullptr, nullptr);
    check("integer", "{\"password\":12345678}", strong, nullptr, nullptr);
    check("array", "{\"password\":[\"a\"]}", strong, nullptr, nullptr);
    check("space symbol", "{\"password\":\"Pass w0rd\"}", strong, nullptr, nullptr);
    check("lines", "{\"password\":\"abcd1234!\\nEFGH\"}", strong, nullptr, nullptr);
    check("unicode", "{\"password\":\"Ünïcödé1€\"}", strong, nullptr, nullptr);
    check("digits only", "{\"password\":\"12345678\"}", Password.min(8).letters(), nullptr, nullptr);
    check("superscript", "{\"password\":\"abcdefg²\"}", Password.min(8).numbers(), nullptr, nullptr);
    check("max", "{\"password\":\"aaaaaaaaaaaa\"}", Password.min(4).max(10), nullptr, nullptr);
    check("min zero", "{\"password\":\"a\"}", Password.min(0), nullptr, nullptr);
    check("blank", "{\"password\":\"\"}", strong, nullptr, nullptr);
    check("missing", "{}", strong, nullptr, nullptr);
    check("extra rules", "{\"password\":\"password123\"}", Password.min(8).rules("not_in:password123,secret"), nullptr, nullptr);
    check("custom class", "{\"password\":\"abc\"}", strong, "password.Illuminate\\Validation\\Rules\\Password", "Pick a stronger :attribute.");
    check("custom attribute", "{\"password\":\"abc\"}", strong, "password", "Bad password.");
    check("custom min", "{\"password\":\"abc\"}", Password.min(8), "password.min", "Too short: :min.");
    check("custom mixed", "{\"password\":\"abcdefgh\"}", Password.min(8).mixedCase(), "password.mixed", "Mix it up.");
    check("display name", "{\"password\":\"abc\"}", Password.min(8).numbers(), "@passphrase", nullptr);
    return 0;
}
`;

const passwordOutput =
  'short -> {"password":["The password field must be at least 8 characters.","The password field must contain at least one uppercase and one lowercase letter.","The password field must contain at least one symbol.","The password field must contain at least one number."]} failed=1\nstrong -> {} failed=0\ninteger -> {"password":["The password field must be a string."]} failed=1\narray -> {"password":["The password field must be a string.","The password field must be at least 8 characters."]} failed=1\nspace symbol -> {} failed=0\nlines -> {"password":["The password field must contain at least one uppercase and one lowercase letter."]} failed=1\nunicode -> {} failed=0\ndigits only -> {"password":["The password field must contain at least one letter."]} failed=1\nsuperscript -> {} failed=0\nmax -> {"password":["The password field must not be greater than 10 characters."]} failed=1\nmin zero -> {} failed=0\nblank -> {"password":["The password field is required."]} failed=0\nmissing -> {"password":["The password field is required."]} failed=0\nextra rules -> {"password":["The selected password is invalid."]} failed=1\ncustom class -> {"password":["Pick a stronger password."]} failed=1\ncustom attribute -> {"password":["Bad password."]} failed=1\ncustom min -> {"password":["Too short: 8."]} failed=1\ncustom mixed -> {"password":["Mix it up."]} failed=1\ndisplay name -> {"password":["The passphrase field must be at least 8 characters.","The passphrase field must contain at least one number."]} failed=1\n';

for (const [name, source, output] of [
  ["timezone", timezoneSource, timezoneOutput],
  ["password", passwordSource, passwordOutput],
] as const) {
  test.skipIf(skip)(
    `${name} validation rule matches Laravel`,
    () => {
      const dir = mkdtempSync(join(tmpdir(), `bpl-laravel-${name}-rule-`));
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
        expect(run.stdout).toBe(output);
        expect(run.status).toBe(0);
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    },
    240_000,
  );
}
