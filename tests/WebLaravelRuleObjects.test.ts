import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's Enum, AnyOf and Can rule objects and the current_password and
// encoding rules. Rule.enumOf<T>() accepts the variant names of a BPL enum
// (only/except narrow them); AnyOf runs each alternative in a fresh
// validator over the value, as Laravel does, including object values that
// skip plain rules for key 0; current_password asks the application's
// check for the given guard; encoding follows mb_check_encoding for UTF-8,
// ASCII and ISO-8859-1.
const source = String.raw`import [Validator], [Rule], [EnumRule], [AnyOf] from "bpl-laravel/validation";
import [Array] from "std/array.bpl";
import [JsonValue], [JsonKind] from "bpl-json";
import [String] from "std/string.bpl";
import printf, strcmp from "std/c.bpl";

enum Status {
    Draft,
    Published,
    Archived,
}

frame report(label: string, validator: *Validator) {
    try {
        if (validator.passes()) {
            printf("%s: pass\n", label);
            return;
        }
        local errors: String = validator.errorsJson();
        printf("%s: %s\n", label, errors.data);
        errors.destroy();
    } catch (message: string) {
        printf("%s: threw %s\n", label, message);
    }
}

frame enumCase(label: string, json: string, restrict: bool) {
    local validator: Validator = Validator.fromJson(json);
    local rule: EnumRule = Rule.enumOf<Status>();
    if (restrict) {
        local only: Array<string> = Array<string>.new(2);
        only.push("Draft");
        only.push("Archived");
        local except: Array<string> = Array<string>.new(1);
        except.push("Archived");
        rule.only(&only).except(&except);
        only.destroy();
        except.destroy();
    }
    validator.ruleEnum("status", &rule);
    rule.destroy();
    report(label, &validator);
    if (!validator.passes()) {
        printf("  failed enum class: %d\n", validator.failedRule("status", "enum"));
    }
    validator.destroy();
}

frame contactRule() ret AnyOf {
    local any: AnyOf = Rule.anyOf();
    any.rules("required|string|email").rules("required|integer|min:10");
    local phone: Array<string> = Array<string>.new(4);
    phone.push("type");
    phone.push("required|in:phone");
    phone.push("number");
    phone.push("required|digits_between:3,6");
    any.fields(&phone);
    phone.destroy();
    return any;
}

frame anyCase(label: string, json: string) {
    local validator: Validator = Validator.fromJson(json);
    local any: AnyOf = contactRule();
    validator.rule("contact", "required").ruleAnyOf("contact", &any);
    any.destroy();
    report(label, &validator);
    validator.destroy();
}

frame checkPassword(guard: string, value: string) ret bool {
    if (guard == nullptr) {
        printf("  check default guard\n");
        return strcmp(value, "secret") == 0;
    }
    printf("  check guard %s\n", guard);
    return strcmp(value, "admin-secret") == 0;
}

frame passwordCase(label: string, json: string, rules: string, withCheck: bool) {
    local validator: Validator = Validator.fromJson(json);
    validator.rule("password", rules);
    if (withCheck) {
        validator.useCurrentPassword(checkPassword);
    }
    report(label, &validator);
    validator.destroy();
}

frame gate(ability: string, arguments: *Array<String>, value: *JsonValue) ret bool {
    printf("  gate %s (%d arguments", ability, arguments.len());
    loop (local i: int = 0; i < arguments.len(); i = i + 1) {
        printf(" %s", arguments.getRef(i).data);
    }
    printf(")\n");
    return (value.kind == JsonKind.String) && (strcmp(value.text, "editor") == 0);
}

frame canCase(label: string, json: string, withGate: bool) {
    local validator: Validator = Validator.fromJson(json);
    local arguments: Array<string> = Array<string>.new(1);
    arguments.push("App\\Models\\Team");
    validator.ruleCan("role", "assign-role", &arguments);
    arguments.destroy();
    if (withGate) {
        validator.useGate(gate);
    }
    report(label, &validator);
    validator.destroy();
}

frame encodingCase(label: string, json: string, rules: string) {
    local validator: Validator = Validator.fromJson(json);
    validator.rule("name", rules);
    report(label, &validator);
    validator.destroy();
}

frame main() ret int {
    enumCase("enum draft", "{\"status\":\"Draft\"}", false);
    enumCase("enum lowercase", "{\"status\":\"draft\"}", false);
    enumCase("enum number", "{\"status\":1}", false);
    enumCase("enum null", "{\"status\":null}", false);
    enumCase("enum empty", "{\"status\":\"\"}", false);
    enumCase("enum missing", "{}", false);
    enumCase("enum array", "{\"status\":[\"Draft\"]}", false);
    enumCase("enum only", "{\"status\":\"Draft\"}", true);
    enumCase("enum only rejects", "{\"status\":\"Published\"}", true);
    enumCase("enum except rejects", "{\"status\":\"Archived\"}", true);

    local custom: Validator = Validator.fromJson("{\"status\":\"Gone\"}");
    local rule: EnumRule = Rule.enumOf<Status>();
    custom.ruleEnum("status", &rule).message("status.Illuminate\\Validation\\Rules\\Enum", "Pick a real :attribute.");
    rule.destroy();
    report("enum custom message", &custom);
    custom.destroy();

    anyCase("any email", "{\"contact\":\"a@example.com\"}");
    anyCase("any integer", "{\"contact\":42}");
    anyCase("any small integer", "{\"contact\":4}");
    anyCase("any text", "{\"contact\":\"nope\"}");
    anyCase("any phone", "{\"contact\":{\"type\":\"phone\",\"number\":\"12345\"}}");
    anyCase("any bad phone", "{\"contact\":{\"type\":\"phone\",\"number\":\"12\"}}");
    anyCase("any list", "{\"contact\":[\"a@example.com\"]}");
    anyCase("any missing", "{}");

    # Like Laravel's AnyOf, an object value is the inner data, so plain
    # rules for key 0 are skipped unless they are implicit.
    local loose: Validator = Validator.fromJson("{\"contact\":{\"type\":\"fax\"}}");
    local lenient: AnyOf = Rule.anyOf();
    lenient.rules("string|email");
    loose.ruleAnyOf("contact", &lenient);
    lenient.destroy();
    report("any object skips plain rules", &loose);
    loose.destroy();

    local items: Validator = Validator.fromJson("{\"items\":[\"x@example.com\",11,\"bad\"]}");
    local any: AnyOf = contactRule();
    items.ruleAnyOf("items.*", &any);
    any.destroy();
    report("any wildcard", &items);
    items.destroy();

    passwordCase("password ok", "{\"password\":\"secret\"}", "required|current_password", true);
    passwordCase("password wrong", "{\"password\":\"guess\"}", "required|current_password", true);
    passwordCase("password guard", "{\"password\":\"admin-secret\"}", "current_password:admin", true);
    passwordCase("password number", "{\"password\":12}", "current_password", true);
    passwordCase("password array", "{\"password\":[\"secret\"]}", "current_password", true);
    passwordCase("password unset", "{\"password\":\"secret\"}", "current_password", false);

    canCase("can allowed", "{\"role\":\"editor\"}", true);
    canCase("can denied", "{\"role\":\"owner\"}", true);
    canCase("can without gate", "{\"role\":\"editor\"}", false);

    encodingCase("utf8", "{\"name\":\"h\\u00e9llo \\ud83d\\ude00\"}", "encoding:UTF-8");
    encodingCase("ascii", "{\"name\":\"h\\u00e9llo\"}", "encoding:ascii");
    encodingCase("ascii ok", "{\"name\":[\"plain\",{\"k\":\"v\"}]}", "encoding:ASCII");
    encodingCase("ascii key", "{\"name\":{\"\\u00e9\":\"v\"}}", "encoding:ASCII");
    encodingCase("latin1", "{\"name\":\"h\\u00e9llo\"}", "encoding:ISO-8859-1");
    encodingCase("unknown", "{\"name\":\"x\"}", "encoding:klingon");
    encodingCase("unsupported", "{\"name\":\"x\"}", "encoding:UTF-16");
    encodingCase("number", "{\"name\":12}", "encoding:ascii");

    local raw: Validator = Validator.fromJson("{}");
    local value: String = String.new("bad \xc3\x28 bytes");
    raw.data.setString("name", value.data);
    value.destroy();
    raw.rule("name", "encoding:UTF-8");
    report("invalid utf8", &raw);
    raw.destroy();
    return 0;
}
`;

const expected =
  'enum draft: pass\nenum lowercase: {"status":["The selected status is invalid."]}\n  failed enum class: 1\nenum number: {"status":["The selected status is invalid."]}\n  failed enum class: 1\nenum null: {"status":["The selected status is invalid."]}\n  failed enum class: 1\nenum empty: pass\nenum missing: pass\nenum array: {"status":["The selected status is invalid."]}\n  failed enum class: 1\nenum only: pass\nenum only rejects: {"status":["The selected status is invalid."]}\n  failed enum class: 1\nenum except rejects: {"status":["The selected status is invalid."]}\n  failed enum class: 1\nenum custom message: {"status":["Pick a real status."]}\nany email: pass\nany integer: pass\nany small integer: {"contact":["The contact field is invalid."]}\nany text: {"contact":["The contact field is invalid."]}\nany phone: pass\nany bad phone: {"contact":["The contact field is invalid."]}\nany list: {"contact":["The contact field is invalid."]}\nany missing: {"contact":["The contact field is required."]}\nany object skips plain rules: pass\nany wildcard: {"items.2":["The items.2 field is invalid."]}\n  check default guard\npassword ok: pass\n  check default guard\npassword wrong: {"password":["The password is incorrect."]}\n  check guard admin\npassword guard: pass\n  check default guard\npassword number: {"password":["The password is incorrect."]}\npassword array: {"password":["The password is incorrect."]}\npassword unset: threw The current_password rule needs Validator.useCurrentPassword.\n  gate assign-role (1 arguments App\\Models\\Team)\ncan allowed: pass\n  gate assign-role (1 arguments App\\Models\\Team)\ncan denied: {"role":["The role field contains an unauthorized value."]}\ncan without gate: threw Rule::can needs Validator.useGate.\nutf8: pass\nascii: {"name":["The name field must be encoded in ascii."]}\nascii ok: pass\nascii key: {"name":["The name field must be encoded in ASCII."]}\nlatin1: pass\nunknown: threw Validation rule encoding parameter [klingon] is not a valid encoding.\nunsupported: threw Validation rule encoding parameter [UTF-16] is not supported by bpl-laravel.\nnumber: pass\ninvalid utf8: {"name":["The name field must be encoded in UTF-8."]}\n';

test.skipIf(skip)(
  "enum, any_of, can, current_password and encoding follow Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-rule-objects-"));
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
