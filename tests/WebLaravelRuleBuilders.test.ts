import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Rule builders: Rule.in/notIn quoting (values with "|", quotes and
// commas), requiredIf/prohibitedIf/excludeIf, unique/exists texts with
// ignore, where conditions and addslashes, the date and numeric fluent
// rules, and how the validator parses each text (str_getcsv escapes).
const source = String.raw`import [Validator], [Rule], [DatabaseRule], [DateRule], [NumericRule], [PresenceQuery] from "bpl-laravel/validation";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame countRows(query: *PresenceQuery) ret long {
    printf("  query table=%s column=%s value=%s exclude=%s idColumn=%s extra=", query.table, query.column, query.value, query.excludeId, query.idColumn);
    loop (local i: int = 0; i < query.extra.len(); i = i + 1) {
        printf("[%s]", query.extra.getRef(i).data);
    }
    printf("\n");
    return 0;
}

frame show(label: string, json: string, attribute: string, rule: string, object: bool) {
    local v: Validator = Validator.fromJson(json);
    local owner: *Validator = &v;
    defer owner.destroy();
    v.usePresenceVerifier(countRows);
    if (object) {
        v.ruleObject(attribute, rule);
    } else {
        v.rule(attribute, rule);
    }
    local errors: String = v.errorsJson();
    printf("%s: %s -> %s\n", label, rule, errors.data);
    errors.destroy();
}

frame main() ret int {
    local roles: Array<string> = Array<string>.new(3);
    roles.push("admin");
    roles.push("a|b");
    roles.push("say \"hi\", ok");
    local inRule: String = Rule.in(&roles);
    show("in pipe", "{\"role\":\"a|b\"}", "role", inRule.data, true);
    show("in quote", "{\"role\":\"say \\\"hi\\\", ok\"}", "role", inRule.data, true);
    show("in miss", "{\"role\":\"guest\"}", "role", inRule.data, true);
    inRule.destroy();
    local notIn: String = Rule.notIn(&roles);
    show("not in", "{\"role\":\"admin\"}", "role", notIn.data, true);
    notIn.destroy();
    roles.destroy();
    show("required if true", "{}", "name", Rule.requiredIf(true), true);
    show("required if false", "{}", "name", Rule.requiredIf(false), true);
    show("prohibited if", "{\"name\":\"x\"}", "name", Rule.prohibitedIf(true), true);
    show("exclude if", "{\"name\":\"x\"}", "name", Rule.excludeIf(true), true);

    local unique: DatabaseRule = Rule.unique("users", nullptr);
    show("unique", "{\"email\":\"a@b.c\"}", "email", unique.toString(), true);
    unique.ignore("5").where("account_id", "1").whereNot("status", "banned").whereNull("deleted_at").whereNotNull("verified_at");
    show("unique ignore", "{\"email\":\"a@b.c\"}", "email", unique.toString(), true);
    unique.ignoreUsing("it's \"x\"", "uuid");
    show("unique slashes", "{\"email\":\"a@b.c\"}", "email", unique.toString(), true);
    unique.destroy();
    local exists: DatabaseRule = Rule.exists("teams", "id");
    exists.withoutTrashed().where("name", "a,\"b\"");
    show("exists", "{\"team\":\"3\"}", "team", exists.toString(), true);
    exists.destroy();
    local plain: DatabaseRule = Rule.exists("teams", nullptr);
    show("exists plain", "{\"team\":\"3\"}", "team", plain.toString(), true);
    try {
        plain.ignore("1");
    } catch (message: string) {
        printf("ignore on exists: %s\n", message);
    }
    plain.destroy();

    local date: DateRule = Rule.date();
    date.afterToday().before("2100-01-01");
    show("date", "{\"at\":\"2000-01-01\"}", "at", date.toString(), false);
    date.format("Y-m-d").between("2000-01-01", "2000-12-31");
    show("date format", "{\"at\":\"2001-05-05\"}", "at", date.toString(), false);
    date.destroy();
    local today: DateRule = Rule.date();
    today.todayOrBefore().todayOrAfter().beforeToday().betweenOrEqual("a", "b");
    printf("date chain: %s\n", today.toString());
    today.destroy();

    local number: NumericRule = Rule.numeric();
    number.integer().min(1.0).max(10.5).integer().multipleOf(0.5).between(1.0, 2.0).exactly(3.0).decimal(0, 2).decimal(1, -1).digits(2).digitsBetween(1, 3).minDigits(1).maxDigits(4).greaterThan("a").greaterThanOrEqualTo("b").lessThan("c").lessThanOrEqualTo("d").same("e").different("f");
    printf("numeric chain: %s\n", number.toString());
    number.destroy();
    local size: NumericRule = Rule.numeric();
    size.integer().min(3.0);
    show("numeric", "{\"n\":\"2\"}", "n", size.toString(), false);
    size.destroy();
    return 0;
}
`;

const expectedOutput =
  'in pipe: in:"admin","a|b","say ""hi"", ok" -> []\nin quote: in:"admin","a|b","say ""hi"", ok" -> []\nin miss: in:"admin","a|b","say ""hi"", ok" -> {"role":["The selected role is invalid."]}\nnot in: not_in:"admin","a|b","say ""hi"", ok" -> {"role":["The selected role is invalid."]}\nrequired if true: required -> {"name":["The name field is required."]}\nrequired if false:  -> []\nprohibited if: prohibited -> {"name":["The name field is prohibited."]}\nexclude if: exclude -> []\n  query table=users column=email value=a@b.c exclude=(null) idColumn=id extra=\nunique: unique:users,NULL,NULL,id -> []\n  query table=users column=email value=a@b.c exclude=5 idColumn=id extra=[account_id][1][status][!banned][deleted_at][NULL][verified_at][NOT_NULL]\nunique ignore: unique:users,NULL,"5",id,account_id,"1",status,"!banned",deleted_at,"NULL",verified_at,"NOT_NULL" -> []\n  query table=users column=email value=a@b.c exclude=it\'s "x" idColumn=uuid extra=[account_id][1][status][!banned][deleted_at][NULL][verified_at][NOT_NULL]\nunique slashes: unique:users,NULL,"it\\\'s \\"x\\"",uuid,account_id,"1",status,"!banned",deleted_at,"NULL",verified_at,"NOT_NULL" -> []\n  query table=teams column=id value=3 exclude=(null) idColumn=(null) extra=[deleted_at][NULL][name][a,"b"]\nexists: exists:teams,id,deleted_at,"NULL",name,"a,""b""" -> {"team":["The selected team is invalid."]}\n  query table=teams column=team value=3 exclude=(null) idColumn=(null) extra=\nexists plain: exists:teams,NULL -> {"team":["The selected team is invalid."]}\nignore on exists: Only unique rules can ignore a row\ndate: date|after:today|before:2100-01-01 -> {"at":["The at field must be a date after today."]}\ndate format: date_format:Y-m-d|after:today|before:2100-01-01|after:2000-01-01|before:2000-12-31 -> {"at":["The at field must be a date after today.","The at field must be a date before 2000-12-31."]}\ndate chain: date|before_or_equal:today|after_or_equal:today|before:today|after_or_equal:a|before_or_equal:b\nnumeric chain: numeric|integer|min:1|max:10.5|multiple_of:0.5|between:1,2|size:3|decimal:0,2|decimal:1|digits:2|digits_between:1,3|min_digits:1|max_digits:4|gt:a|gte:b|lt:c|lte:d|same:e|different:f\nnumeric: numeric|integer|min:3 -> {"n":["The n field must be at least 3."]}\n';

test.skipIf(skip)(
  "Rule builders produce Laravel's rule texts",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-rule-builders-"));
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
