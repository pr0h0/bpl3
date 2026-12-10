import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Password::uncompromised() through NotPwnedVerifier: the SHA-1 prefix
// range request with Add-Padding, the threshold, the leak message after
// the other checks, class-keyed custom messages, an unreachable service
// passing, and Password::defaults() with a configured default rule.
const source = String.raw`import [Validator], [Password] from "bpl-laravel/validation";
import [Http], [NotPwnedVerifier], [RecordedRequest] from "bpl-laravel/http";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame check(label: string, json: string, rule: Password, verifier: *NotPwnedVerifier) {
    local v: Validator = Validator.fromJson(json);
    v.rulePassword("password", rule);
    if (verifier != nullptr) {
        v.useUncompromisedVerifier(verifier.verify);
    }
    try {
        if (v.passes()) {
            printf("%s: pass\n", label);
        } else {
            local errors: String = v.errorsJson();
            printf("%s: %s (failed password %d)\n", label, errors.data, v.failedRule("password", "password"));
            errors.destroy();
        }
    } catch (message: string) {
        printf("%s: threw %s\n", label, message);
    }
    v.destroy();
}

frame main() ret int {
    local http: Http = Http.new();
    local httpOwner: *Http = &http;
    defer httpOwner.destroy();
    http.fake();
    http.stub("api.pwnedpasswords.com/range/5BAA6").respond(200, "0018A45C4D1DEF81644B54AB7F969B88D65:1\r\n1E4C9B93F3F0682250B6CF8331B7EE68FD8:9545824\r\n00D4F6E8FA6EECAD2A3AA415EEC418D38EC:0\r\n");
    http.stub("api.pwnedpasswords.com/range/*").respond(200, "0018A45C4D1DEF81644B54AB7F969B88D65:3\r\n");
    local verifier: NotPwnedVerifier = NotPwnedVerifier.new(&http);

    check("leaked", "{\"password\":\"password\"}", Password.min(8).uncompromised(0), &verifier);
    check("leaked under threshold", "{\"password\":\"password\"}", Password.min(8).uncompromised(10000000), &verifier);
    check("not leaked", "{\"password\":\"Correct-Horse-9\"}", Password.min(8).uncompromised(0), &verifier);
    check("short first", "{\"password\":\"pass\"}", Password.min(8).uncompromised(0), &verifier);
    check("no verifier", "{\"password\":\"password\"}", Password.min(8).uncompromised(0), cast<*NotPwnedVerifier>(nullptr));
    check("not checked", "{\"password\":\"password\"}", Password.min(8), cast<*NotPwnedVerifier>(nullptr));
    printf("requests: %d\n", http.recordedCount());
    loop (local i: int = 0; i < http.recordedCount(); i = i + 1) {
        local request: *RecordedRequest = http.recordedAt(i);
        printf("  %s padding=%s\n", request.url(), request.header("Add-Padding"));
    }

    local custom: Validator = Validator.fromJson("{\"password\":\"password\"}");
    custom.rulePassword("password", Password.min(8).uncompromised(0)).useUncompromisedVerifier(verifier.verify).message("password.Illuminate\\Validation\\Rules\\Password", "Pick another :attribute.");
    local errors: String = custom.errorsJson();
    printf("custom: %s\n", errors.data);
    errors.destroy();
    custom.destroy();

    local down: Http = Http.new();
    local downOwner: *Http = &down;
    defer downOwner.destroy();
    down.fake();
    down.stub("api.pwnedpasswords.com/*").respond(503, "");
    local offline: NotPwnedVerifier = NotPwnedVerifier.new(&down);
    check("service down", "{\"password\":\"password\"}", Password.min(8).uncompromised(0), &offline);
    printf("empty password verifies: %d\n", offline.verify("", 0));

    local fallback: Password = Password.defaults();
    printf("default min %d max %d\n", fallback.minimum, fallback.maximum);
    Password.useDefaults(Password.min(12).mixedCase().uncompromised(3));
    local configured: Password = Password.defaults();
    printf("configured min %d mixed %d threshold %d\n", configured.minimum, configured.needMixed, configured.threshold);
    check("defaults rule", "{\"password\":\"alllowercase1\"}", Password.defaults(), &verifier);
    Password.forgetDefaults();
    printf("forgotten min %d\n", Password.defaults().minimum);
    return 0;
}
`;

const expected =
  'leaked: {"password":["The given password has appeared in a data leak. Please choose a different password."]} (failed password 1)\nleaked under threshold: pass\nnot leaked: pass\nshort first: {"password":["The password field must be at least 8 characters."]} (failed password 1)\nno verifier: threw Password::uncompromised() needs Validator.useUncompromisedVerifier.\nnot checked: pass\nrequests: 3\n  https://api.pwnedpasswords.com/range/5BAA6 padding=true\n  https://api.pwnedpasswords.com/range/5BAA6 padding=true\n  https://api.pwnedpasswords.com/range/9D3D3 padding=true\ncustom: {"password":["Pick another password."]}\nservice down: pass\nempty password verifies: 0\ndefault min 8 max 0\nconfigured min 12 mixed 1 threshold 3\ndefaults rule: {"password":["The password field must contain at least one uppercase and one lowercase letter."]} (failed password 1)\nforgotten min 8\n';

test.skipIf(skip)(
  "uncompromised passwords and password defaults follow Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-pwned-"));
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
