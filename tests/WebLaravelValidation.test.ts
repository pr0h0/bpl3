import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";
const skip = process.platform !== "linux" || !sqlitePath.includes("/");
const flags = [
  "--clang-flag=-l:libsqlite3.so.0",
  "--clang-flag=-fsanitize=address",
];
const env = { ...process.env, ASAN_OPTIONS: "detect_leaks=1" };

// bpl-laravel/validation: Laravel's Validator. Each expected line is the
// message bag, exception JSON or validated data Laravel 13 produces for the
// same rules and input (json_encode escaping included).
const core = String.raw`import [Validator], [PresenceQuery] from "bpl-laravel/validation";
import [JsonValue] from "bpl-json";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import printf, strcmp from "std/c.bpl";

frame showFull(label: string, json: string, configure: Func<void>(*Validator)) {
    local v: Validator = Validator.fromJson(json);
    local owner: *Validator = &v;
    defer owner.destroy();
    configure(&v);
    if (v.passes()) {
        local data: String = v.validatedJson();
        printf("%s: pass %s\n", label, data.data);
        data.destroy();
        return;
    }
    local body: String = v.exceptionJson();
    printf("%s: %s\n", label, body.data);
    body.destroy();
}

frame basic(v: *Validator) {
    v.rule("name", "required|string|max:5").rule("age", "required|integer|min:18").rule("email", "email").rule("bio", "nullable|string|min:3");
}

frame wild(v: *Validator) {
    v.rule("items", "array").rule("items.*.name", "required|string").rule("items.*.qty", "integer|gt:0");
}

frame sizes(v: *Validator) {
    v.rule("n", "numeric|between:1,10").rule("s", "between:2,3").rule("a", "array|size:2").rule("m", "max:3");
}

frame conditional(v: *Validator) {
    v.rule("type", "required|in:a,b").rule("reason", "required_if:type,b|string").rule("other", "required_with:reason").rule("code", "required_unless:type,a,c");
}

frame bail(v: *Validator) {
    v.rule("x", "bail|integer|min:10").rule("y", "integer|min:10").rule("z", "sometimes|required|string");
}

frame custom(v: *Validator) {
    v.rule("first_name", "required").rule("userEmail", "required|email").rule("pw", "required|confirmed|min:8");
    v.message("first_name.required", "We need your :attribute!").message("min.string", ":Attribute too short (:min)").attribute("userEmail", "e-mail address");
}

frame formats(v: *Validator) {
    v.rule("u", "url").rule("id", "uuid").rule("ip", "ip").rule("c", "hex_color").rule("d", "date").rule("df", "date_format:Y-m-d").rule("r", "regex:/^[a-z]+$/i").rule("al", "alpha_dash").rule("ul", "ulid").rule("j", "json");
}

frame ips(v: *Validator) {
    v.rule("a", "ipv6").rule("b", "ipv6").rule("c", "ipv4").rule("d", "ip").rule("e", "ipv6");
}

frame dates(v: *Validator) {
    v.rule("start", "required|date|after:2024-01-01").rule("end", "required|date|after_or_equal:start").rule("old", "before:tomorrow");
}

frame show(label: string, json: string, configure: Func<void>(*Validator)) {
    local v: Validator = Validator.fromJson(json);
    local owner: *Validator = &v;
    defer owner.destroy();
    configure(&v);
    if (v.passes()) {
        local data: String = v.validatedJson();
        printf("%s: pass %s\n", label, data.data);
        data.destroy();
        return;
    }
    local body: String = v.errorsJson();
    printf("%s: %s\n", label, body.data);
    body.destroy();
}

frame exclusion(v: *Validator) {
    v.rule("has_appointment", "required|boolean").rule("appointment_date", "exclude_if:has_appointment,false|required|date").rule("doctor", "exclude_unless:has_appointment,true|required|string");
}

frame accept(v: *Validator) {
    v.rule("terms", "accepted").rule("spam", "declined").rule("role", "required").rule("admin_code", "prohibited_unless:role,admin").rule("legacy", "prohibited").rule("token", "missing_if:role,guest");
}

frame lists(v: *Validator) {
    v.rule("tags", "list|distinct").rule("tags.*", "distinct:ignore_case").rule("pick", "in_array:tags.*").rule("cfg", "required_array_keys:a,b").rule("ids", "array:x,y");
}

frame numbers(v: *Validator) {
    v.rule("pin", "digits:4").rule("zip", "digits_between:3,5").rule("step", "multiple_of:0.5").rule("price", "decimal:2").rule("range", "decimal:1,3").rule("big", "gt:small").rule("small", "integer").rule("list", "array|lte:other").rule("other", "array");
}

frame strings(v: *Validator) {
    v.rule("code", "starts_with:ab,cd|ends_with:z").rule("lower", "lowercase").rule("upper", "uppercase").rule("same_a", "same:same_b").rule("diff", "different:same_a").rule("ascii", "ascii").rule("mac", "mac_address").rule("v4", "uuid:4").rule("mail", "email:filter").rule("site", "url:http").rule("when", "date_format:d/m/Y,Y-m-d");
}

frame positions(v: *Validator) {
    v.rule("people.*.email", "required|email").message("people.*.email.required", "Person #:position (:index) needs an :attribute").attribute("people.*.email", "e-mail");
}

frame isEven(_attribute: string, value: *JsonValue, parameters: *Array<String>) ret bool {
    if (parameters.len() > 0) {
        return (value.asLong(1) % parameters.getRef(0).toString()[0] - 48) == 0;
    }
    return (value.asLong(1) % 2) == 0;
}

frame noBanned(_attribute: string, value: *JsonValue) ret string {
    if (strcmp(value.asString(""), "banned") == 0) {
        return "The :attribute is not allowed (got :input).";
    }
    return nullptr;
}

frame afterHook(v: *Validator) {
    if (v.errors().has("n")) {
        v.addError("summary", "Fix n first.");
    }
}

frame extension(v: *Validator) {
    v.extend("even", isEven, "The :attribute must be even.").rule("n", "integer|even").ruleUsing("user", noBanned).after(afterHook);
}

frame stopFirst(v: *Validator) {
    v.rule("a", "required").rule("b", "required").stopOnFirstFailure();
}

frame countRows(query: *PresenceQuery) ret long {
    if (strcmp(query.table, "users") != 0) {
        return 0;
    }
    if (query.values != nullptr) {
        return cast<long>(query.values.len()) - 1;
    }
    if ((strcmp(query.value, "taken@x.io") == 0) && ((query.excludeId == nullptr) || (strcmp(query.excludeId, "7") != 0))) {
        return 1;
    }
    if (strcmp(query.column, "id") == 0) {
        return 1;
    }
    return 0;
}

frame presence(v: *Validator) {
    v.usePresenceVerifier(countRows).rule("email", "required|email|unique:users").rule("owner", "exists:users,id").rule("again", "unique:users,email,7").rule("roles", "array|exists:users,id").rule("bad", "email|unique:users");
}

frame presenceRules(v: *Validator) {
    v.rule("phone", "required_without_all:email,fax").rule("fax", "present_with:phone").rule("pager", "missing_with:fax").rule("promo", "prohibits:discount").rule("title", "string|gte:sub").rule("sub", "string").rule("nums", "array|min:2").rule("nums.*", "integer|lt:10");
}

frame relative(v: *Validator) {
    v.rule("past", "date|before:today").rule("future", "date|after:+1 week").rule("stamp", "date_format:U|after:@0").rule("named", "date|date_equals:2024-05-01").rule("tz", "date|after:2024-05-01T00:00:00Z");
}

frame bagChecks() {
    local v: Validator = Validator.fromJson("{\"items\":[{},{\"name\":1}],\"age\":\"x\"}");
    local owner: *Validator = &v;
    defer owner.destroy();
    v.rule("items.*.name", "required|string").rule("age", "integer|min:3");
    printf("fails=%d count=%d has=%d first=%s missing=%d\n", v.fails(), v.errors().count(), v.errors().has("items.*"), v.errors().first("items.*"), v.errors().missing("title"));
    printf("failedRule required=%d string=%d min=%d integer=%d\n", v.failedRule("items.0.name", "required"), v.failedRule("items.1.name", "string"), v.failedRule("age", "min"), v.failedRule("age", "int"));
    local summary: String = v.summary();
    printf("summary=%s\n", summary.data);
    summary.destroy();
    try {
        local data: *JsonValue = v.validated();
        data.destroy();
    } catch (e: string) {
        printf("validated threw: %s\n", e);
    }
}

frame unknownRule() {
    local v: Validator = Validator.fromJson("{\"a\":1}");
    local owner: *Validator = &v;
    defer owner.destroy();
    v.rule("a", "is_awesome");
    try {
        v.passes();
    } catch (e: string) {
        printf("unknown: %s\n", e);
    }
    local w: Validator = Validator.fromJson("{\"a\":1}");
    local wOwner: *Validator = &w;
    defer wOwner.destroy();
    w.rule("a", "required_if:b");
    try {
        w.passes();
    } catch (e: string) {
        printf("params: %s\n", e);
    }
    local x: Validator = Validator.fromJson("{\"a\":\"x\"}");
    local xOwner: *Validator = &x;
    defer xOwner.destroy();
    x.rule("a", "unique:users");
    try {
        x.passes();
    } catch (e: string) {
        printf("verifier: %s\n", e);
    }
}

frame main() ret int {
    showFull("basic-fail", "{\"name\":\"abcdefg\",\"age\":\"17\",\"email\":\"nope\",\"bio\":null}", basic);
    showFull("basic-pass", "{\"name\":\"ab\",\"age\":30,\"email\":\"a@b.co\",\"bio\":null,\"extra\":1}", basic);
    showFull("basic-empty", "{\"name\":\"  \",\"bio\":\"\"}", basic);
    showFull("wild", "{\"items\":[{\"name\":\"a\",\"qty\":2},{\"qty\":0},{\"name\":5,\"qty\":\"x\"}]}", wild);
    showFull("wild-pass", "{\"items\":[{\"name\":\"a\",\"qty\":2,\"junk\":1}]}", wild);
    showFull("sizes", "{\"n\":\"11\",\"s\":\"abcd\",\"a\":[1],\"m\":[1,2,3,4]}", sizes);
    showFull("conditional", "{\"type\":\"b\"}", conditional);
    showFull("conditional2", "{\"type\":\"c\",\"reason\":\"x\"}", conditional);
    showFull("bail", "{\"x\":\"abc\",\"y\":\"abc\",\"z\":\"\"}", bail);
    showFull("custom", "{\"first_name\":\"\",\"userEmail\":\"bad\",\"pw\":\"abc\",\"pw_confirmation\":\"abd\"}", custom);
    showFull("formats", "{\"u\":\"notaurl\",\"id\":\"123\",\"ip\":\"256.1.1.1\",\"c\":\"#abcg\",\"d\":\"2024-02-30\",\"df\":\"2024-1-01\",\"r\":\"ABC1\",\"al\":\"a b\",\"ul\":\"01ARZ3NDEKTSV4RRFFQ69G5FAV\",\"j\":\"{bad\"}", formats);
    showFull("formats-ok", "{\"u\":\"https://example.com/a?b=1#c\",\"id\":\"550e8400-e29b-41d4-a716-446655440000\",\"ip\":\"::1\",\"c\":\"#abc\",\"d\":\"2024-02-29\",\"df\":\"2024-01-01\",\"r\":\"ABc\",\"al\":\"a-b_c\",\"ul\":\"01ARZ3NDEKTSV4RRFFQ69G5FAV\",\"j\":\"[1,2]\"}", formats);
    showFull("ips", "{\"a\":\"1:2:3:4:5:6::1.2.3.4\",\"b\":\"1:2:3:4:5:6:1.2.3.4\",\"c\":\"01.2.3.4\",\"d\":\"fe80::1\",\"e\":\"1:2:3:4:5:6:7::\"}", ips);
    showFull("dates", "{\"start\":\"2023-12-31\",\"end\":\"2023-01-01\",\"old\":\"2999-01-01\"}", dates);
    show("exclude-false", "{\"has_appointment\":false,\"appointment_date\":\"nope\",\"doctor\":5}", exclusion);
    show("exclude-true", "{\"has_appointment\":true,\"appointment_date\":\"nope\"}", exclusion);
    show("accept", "{\"terms\":\"no\",\"spam\":\"yes\",\"role\":\"user\",\"admin_code\":\"x\",\"legacy\":1}", accept);
    show("accept-ok", "{\"terms\":\"on\",\"spam\":false,\"role\":\"admin\",\"admin_code\":\"x\",\"legacy\":\"\",\"token\":\"t\"}", accept);
    show("guest", "{\"terms\":1,\"spam\":0,\"role\":\"guest\",\"token\":null}", accept);
    show("lists", "{\"tags\":[\"a\",\"B\",\"b\",\"a\"],\"pick\":\"c\",\"cfg\":{\"a\":1},\"ids\":{\"x\":1,\"z\":2}}", lists);
    show("lists-ok", "{\"tags\":[\"a\",\"b\"],\"pick\":\"b\",\"cfg\":{\"a\":1,\"b\":2},\"ids\":{\"x\":1}}", lists);
    show("numbers", "{\"pin\":\"12a4\",\"zip\":123456,\"step\":1.2,\"price\":\"1.5\",\"range\":\"2.12345\",\"big\":3,\"small\":5,\"list\":[1,2,3],\"other\":[1]}", numbers);
    show("numbers-ok", "{\"pin\":\"0123\",\"zip\":\"1234\",\"step\":\"2.5\",\"price\":\"1.50\",\"range\":2.12,\"big\":9,\"small\":5,\"list\":[1],\"other\":[1,2]}", numbers);
    show("strings", "{\"code\":\"xyz\",\"lower\":\"aBc\",\"upper\":\"ABc\",\"same_a\":1,\"same_b\":\"1\",\"diff\":1,\"ascii\":\"café\",\"mac\":\"01:23:45:67:89\",\"v4\":\"550e8400-e29b-11d4-a716-446655440000\",\"mail\":\"user@localhost\",\"site\":\"https://x.io\",\"when\":\"31/02/2024\"}", strings);
    show("strings-ok", "{\"code\":\"abz\",\"lower\":\"été\",\"upper\":\"ÉTÉ\",\"same_a\":\"x\",\"same_b\":\"x\",\"diff\":\"y\",\"ascii\":\"plain\",\"mac\":\"01-23-45-67-89-ab\",\"v4\":\"550e8400-e29b-41d4-a716-446655440000\",\"mail\":\"user@example.com\",\"site\":\"http://x.io\",\"when\":\"29/02/2024\"}", strings);
    show("positions", "{\"people\":[{\"email\":\"a@b.c\"},{},{\"email\":\"bad\"}]}", positions);
    show("extension", "{\"n\":3,\"user\":\"banned\"}", extension);
    show("stop-first", "{}", stopFirst);
    show("presence", "{\"email\":\"taken@x.io\",\"owner\":4,\"again\":\"taken@x.io\",\"roles\":[1,2,2],\"bad\":\"nope\"}", presence);
    show("presence-rules", "{\"pager\":1,\"fax\":2,\"promo\":\"x\",\"discount\":5,\"title\":\"ab\",\"sub\":\"abc\",\"nums\":[3,12]}", presenceRules);
    show("presence-rules-ok", "{\"email\":\"a@b.c\",\"promo\":\"x\",\"title\":\"abc\",\"sub\":\"ab\",\"nums\":[1,2]}", presenceRules);
    show("relative", "{\"past\":\"2999-01-01\",\"future\":\"2001-01-01\",\"stamp\":\"-5\",\"named\":\"1 May 2024\",\"tz\":\"2024-04-30 23:00:00 -02:00\"}", relative);
    show("relative-bad", "{\"past\":\"yesterday\",\"future\":\"next year\",\"stamp\":\"60\",\"named\":\"May 2, 2024\",\"tz\":\"2024-04-30 23:00:00 +02:00\"}", relative);
    bagChecks();
    unknownRule();
    return 0;
}
`;

const coreExpected: string[] = [
  'basic-fail: {"message":"The name field must not be greater than 5 characters. (and 2 more errors)","errors":{"name":["The name field must not be greater than 5 characters."],"age":["The age field must be at least 18."],"email":["The email field must be a valid email address."]}}',
  'basic-pass: pass {"name":"ab","age":30,"email":"a@b.co","bio":null}',
  'basic-empty: {"message":"The name field is required. (and 1 more error)","errors":{"name":["The name field is required."],"age":["The age field is required."]}}',
  'wild: {"message":"The items.1.name field is required. (and 4 more errors)","errors":{"items.1.name":["The items.1.name field is required."],"items.2.name":["The items.2.name field must be a string."],"items.1.qty":["The items.1.qty field must be greater than 0."],"items.2.qty":["The items.2.qty field must be an integer.","The items.2.qty field must be greater than 0."]}}',
  'wild-pass: pass {"items":[{"name":"a","qty":2}]}',
  'sizes: {"message":"The n field must be between 1 and 10. (and 3 more errors)","errors":{"n":["The n field must be between 1 and 10."],"s":["The s field must be between 2 and 3 characters."],"a":["The a field must contain 2 items."],"m":["The m field must not be greater than 3 characters."]}}',
  'conditional: {"message":"The reason field is required when type is b. (and 1 more error)","errors":{"reason":["The reason field is required when type is b."],"code":["The code field is required unless type is in a, c."]}}',
  'conditional2: {"message":"The selected type is invalid. (and 1 more error)","errors":{"type":["The selected type is invalid."],"other":["The other field is required when reason is present."]}}',
  'bail: {"message":"The x field must be an integer. (and 3 more errors)","errors":{"x":["The x field must be an integer."],"y":["The y field must be an integer.","The y field must be at least 10."],"z":["The z field is required."]}}',
  'custom: {"message":"We need your first name! (and 3 more errors)","errors":{"first_name":["We need your first name!"],"userEmail":["The e-mail address field must be a valid email address."],"pw":["The pw field confirmation does not match.","Pw too short (8)"]}}',
  'formats: {"message":"The u field must be a valid URL. (and 8 more errors)","errors":{"u":["The u field must be a valid URL."],"id":["The id field must be a valid UUID."],"ip":["The ip field must be a valid IP address."],"c":["The c field must be a valid hexadecimal color."],"d":["The d field must be a valid date."],"df":["The df field must match the format Y-m-d."],"r":["The r field format is invalid."],"al":["The al field must only contain letters, numbers, dashes, and underscores."],"j":["The j field must be a valid JSON string."]}}',
  'formats-ok: pass {"u":"https://example.com/a?b=1#c","id":"550e8400-e29b-41d4-a716-446655440000","ip":"::1","c":"#abc","d":"2024-02-29","df":"2024-01-01","r":"ABc","al":"a-b_c","ul":"01ARZ3NDEKTSV4RRFFQ69G5FAV","j":"[1,2]"}',
  'ips: {"message":"The a field must be a valid IPv6 address. (and 1 more error)","errors":{"a":["The a field must be a valid IPv6 address."],"c":["The c field must be a valid IPv4 address."]}}',
  'dates: {"message":"The start field must be a date after 2024-01-01. (and 2 more errors)","errors":{"start":["The start field must be a date after 2024-01-01."],"end":["The end field must be a date after or equal to start."],"old":["The old field must be a date before tomorrow."]}}',
  'exclude-false: pass {"has_appointment":false}',
  'exclude-true: {"appointment_date":["The appointment date field must be a valid date."],"doctor":["The doctor field is required."]}',
  'accept: {"terms":["The terms field must be accepted."],"spam":["The spam field must be declined."],"admin_code":["The admin code field is prohibited unless role is in admin."],"legacy":["The legacy field is prohibited."]}',
  'accept-ok: pass {"terms":"on","spam":false,"role":"admin","admin_code":"x","legacy":"","token":"t"}',
  'guest: {"token":["The token field must be missing when role is guest."]}',
  'lists: {"pick":["The pick field must exist in tags.*."],"cfg":["The cfg field must contain entries for: a, b."],"ids":["The ids field must be an array."],"tags.0":["The tags.0 field has a duplicate value."],"tags.1":["The tags.1 field has a duplicate value."],"tags.2":["The tags.2 field has a duplicate value."],"tags.3":["The tags.3 field has a duplicate value."]}',
  'lists-ok: pass {"pick":"b","cfg":{"a":1,"b":2},"ids":{"x":1},"tags":["a","b"]}',
  'numbers: {"pin":["The pin field must be 4 digits."],"zip":["The zip field must be between 3 and 5 digits."],"step":["The step field must be a multiple of 0.5."],"price":["The price field must have 2 decimal places."],"range":["The range field must have 1-3 decimal places."],"big":["The big field must be greater than 5."],"list":["The list field must not have more than 1 items."]}',
  'numbers-ok: pass {"pin":"0123","zip":"1234","step":"2.5","price":"1.50","range":2.12,"big":9,"small":5,"list":[1],"other":[1,2]}',
  'strings: {"code":["The code field must start with one of the following: ab, cd."],"lower":["The lower field must be lowercase."],"upper":["The upper field must be uppercase."],"same_a":["The same a field must match same b."],"diff":["The diff field and same a must be different."],"ascii":["The ascii field must only contain single-byte alphanumeric characters and symbols."],"mac":["The mac field must be a valid MAC address."],"v4":["The v4 field must be a valid UUID."],"mail":["The mail field must be a valid email address."],"site":["The site field must be a valid URL."],"when":["The when field must match the format d/m/Y."]}',
  'strings-ok: pass {"code":"abz","lower":"\u00e9t\u00e9","upper":"\u00c9T\u00c9","same_a":"x","diff":"y","ascii":"plain","mac":"01-23-45-67-89-ab","v4":"550e8400-e29b-41d4-a716-446655440000","mail":"user@example.com","site":"http://x.io","when":"29/02/2024"}',
  'positions: {"people.1.email":["Person #2 (1) needs an e-mail"],"people.2.email":["The e-mail field must be a valid email address."]}',
  'extension: {"n":["The n must be even."],"user":["The user is not allowed (got banned)."],"summary":["Fix n first."]}',
  'stop-first: {"a":["The a field is required."]}',
  'presence: {"email":["The email has already been taken."],"roles":["The selected roles is invalid."],"bad":["The bad field must be a valid email address."]}',
  'presence-rules: {"pager":["The pager field must be missing when fax is present."],"promo":["The promo field prohibits discount from being present."],"title":["The title field must be greater than or equal to 3 characters."],"nums.1":["The nums.1 field must be less than 10."]}',
  'presence-rules-ok: pass {"promo":"x","title":"abc","sub":"ab","nums":[1,2]}',
  'relative: {"past":["The past field must be a date before today."],"future":["The future field must be a date after +1 week."],"stamp":["The stamp field must be a date after @0."]}',
  'relative-bad: {"named":["The named field must be a date equal to 2024-05-01."],"tz":["The tz field must be a date after 2024-05-01T00:00:00Z."]}',
  "fails=1 count=4 has=1 first=The items.0.name field is required. missing=1",
  "failedRule required=1 string=1 min=1 integer=1",
  "summary=The age field must be an integer. (and 3 more errors)",
  "validated threw: The given data was invalid.",
  "unknown: Method Illuminate\\Validation\\Validator::validateIsAwesome does not exist.",
  "params: Validation rule required_if requires at least 2 parameters.",
  "verifier: Presence verifier has not been set.",
];

// Validator.fromRequest(): parse_str() form bodies (bracket keys, "." to
// "_" mangling), JSON bodies, query merging, the default TrimStrings
// (passwords excepted) and ConvertEmptyStringsToNull middleware, the 422
// response, and translator-provided validation lines.
const http = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [Validator] from "bpl-laravel/validation";
import [Translator] from "bpl-laravel/translation";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

global LANG: *Translator = nullptr;

frame signup(req: *Request, res: *Response) {
    local v: Validator = Validator.fromRequest(req);
    local owner: *Validator = &v;
    defer owner.destroy();
    v.rule("name", "required|string|max:2").rule("email", "nullable|email").rule("tags.*", "distinct").rule("password", "required|confirmed|min:8").rule("source", "in:ad,web").rule("user_name", "required").rule("nick", "sometimes|required");
    if (v.fails()) {
        v.sendErrors(res);
        return;
    }
    local data: String = v.validatedJson();
    res.json(data.data);
    data.destroy();
}

frame translated(req: *Request, res: *Response) {
    local v: Validator = Validator.fromRequest(req);
    local owner: *Validator = &v;
    defer owner.destroy();
    v.useTranslator(LANG).rule("name", "required").rule("email", "required|email").rule("age", "integer|max:120");
    if (v.fails()) {
        v.sendErrors(res);
        return;
    }
    res.json("{}");
}

frame show(label: string, response: *TestResponse) {
    printf("%s %d %s\n", label, response.status(), response.content());
}

frame main(_argc: int, argv: **char) ret int {
    local translator: Translator = Translator.new(argv[1], "es");
    LANG = &translator;
    local app: Application = Application.new();
    local routes: RouteGroup = app.group("");
    routes.post("/signup", "signup", signup);
    routes.post("/es", "es", translated);
    local client: TestClient = TestClient.new(&app);
    local a: TestResponse = client.call("POST", "/signup?source=tv&nick=", "name=%20Ada%20&email=&tags[]=x&tags[]=x&password=%20secret%20&password_confirmation=%20secret%20&user.name=u", "application/x-www-form-urlencoded", true);
    show("form", &a);
    a.destroy();
    local b: TestResponse = client.call("POST", "/signup?source=ad", "{\"name\":\" Al \",\"email\":\"\",\"tags\":[\"a\",\"b\"],\"password\":\"12345678\",\"password_confirmation\":\"12345678\",\"user_name\":\"u\",\"extra\":true}", "application/json", true);
    show("json", &b);
    b.destroy();
    local c: TestResponse = client.call("POST", "/es", "age=200&email=nope", "application/x-www-form-urlencoded", true);
    show("es", &c);
    c.destroy();
    client.destroy();
    app.destroy();
    translator.destroy();
    return 0;
}
`;

const httpExpected: string[] = [
  'form 422 {"message":"The name field must not be greater than 2 characters. (and 4 more errors)","errors":{"name":["The name field must not be greater than 2 characters."],"source":["The selected source is invalid."],"nick":["The nick field is required."],"tags.0":["The tags.0 field has a duplicate value."],"tags.1":["The tags.1 field has a duplicate value."]}}',
  'json 200 {"name":"Al","email":null,"password":"12345678","source":"ad","user_name":"u","tags":["a","b"]}',
  'es 422 {"message":"El campo nombre es obligatorio. (y 2 errores m\u00e1s)","errors":{"name":["El campo nombre es obligatorio."],"email":["Correo nope inv\u00e1lido."],"age":["El campo age no debe ser mayor que 120."]}}',
];

function run(source: string, args: (dir: string) => string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-validation-"));
  try {
    const exe = buildNative(source, dir, flags);
    const result = spawnSync(exe, args(dir), {
      encoding: "utf8",
      timeout: 30_000,
      env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(skip)(
  "Validator rules, messages, wildcards and validated data",
  () => {
    const stdout = run(core, () => []);
    expect(stdout.trimEnd().split("\n")).toEqual(coreExpected);
  },
  240_000,
);

test.skipIf(skip)(
  "Validator.fromRequest and translated messages",
  () => {
    const stdout = run(http, (dir) => {
      const lang = join(dir, "lang");
      mkdirSync(join(lang, "es"), { recursive: true });
      writeFileSync(
        join(lang, "es", "validation.json"),
        '{"required":"El campo :attribute es obligatorio.","max":{"numeric":"El campo :attribute no debe ser mayor que :max."},"attributes":{"name":"nombre"},"custom":{"email":{"email":"Correo :input inv\\u00e1lido."}}}',
      );
      writeFileSync(
        join(lang, "es.json"),
        '{"(and :count more errors)":"(y :count errores m\\u00e1s)"}',
      );
      return [lang];
    });
    expect(stdout.trimEnd().split("\n")).toEqual(httpExpected);
  },
  240_000,
);
