import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's LoadConfiguration over config/*.json: Config.load merges each
// file over the framework defaults. logging.channels, database.connections
// and the other mergeable options add entries (the default daily channel
// stays); other options replace. Subdirectories load under dotted names,
// hidden files are skipped, settings that read the environment come from
// the define callback (as Laravel's Go and Rust ports configure in code),
// and invalid JSON names the file, line and column.
const source = String.raw`import [Config] from "bpl-laravel/config";
import [JsonValue] from "bpl-json";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame define(config: *Config) {
    config.setString("app.timezone", "Europe/Sarajevo");
}

frame main(argc: int, argv: *string) ret int {
    local config: Config = Config.new();
    try {
        config.destroy();
        config = Config.load(argv[1], define);
    } catch (message: string) {
        printf("error: %s\n", message);
        return 1;
    }
    local owner: *Config = &config;
    defer owner.destroy();
    loop (local i: int = 2; i < argc; i = i + 1) {
        local value: *JsonValue = config.get(argv[i]);
        if (value == nullptr) {
            printf("%s = (missing)\n", argv[i]);
            continue;
        }
        local text: String = value.stringify();
        printf("%s = %s\n", argv[i], text.toString());
        text.destroy();
    }
    return 0;
}
`;

const files: Record<string, string> = {
  "config/app.json":
    '{"name": "My Shop", "previous_keys": ["base64:one", "base64:two"]}\n',
  "config/logging.json": JSON.stringify({
    channels: {
      audit: {
        driver: "single",
        path: "storage/logs/audit.log",
        level: "debug",
      },
    },
  }),
  "config/shop.json": JSON.stringify({
    title: "My Shop",
    ttl: 86400,
    ratio: 0.75,
    tags: ["a", "b"],
    nested: { enabled: true, label: null },
  }),
  "config/services.json":
    '{"mail": {"host": "replaced", "port": 25}, "other": "kept"}',
  "config/services/mail.json": '{"host": "smtp.test"}',
  "config/deep/a/b.json": '{"leaf": true}',
  "config/notes.php": "<?php\nreturn ['skipped' => true];\n",
  "config/.hidden.json": '{"skipped": true}',
  "config/.secret/x.json": '{"skipped": true}',
  ".env": "APP_ENV=local\nAPP_DEBUG=true\nLOG_STACK=single,audit\n",
};

const broken = '{\n    "ok": true,\n    "bad": tru\n}\n';

const keys = [
  "app.name",
  "app.debug",
  "app.timezone",
  "app.previous_keys",
  "logging.channels.audit",
  "logging.channels.daily",
  "shop",
  "services",
  "deep",
  "notes",
  ".hidden",
  ".secret",
];

const expected =
  'app.name = "My Shop"\napp.debug = true\napp.timezone = "Europe/Sarajevo"\napp.previous_keys = ["base64:one","base64:two"]\nlogging.channels.audit = {"driver":"single","path":"storage/logs/audit.log","level":"debug"}\nlogging.channels.daily = {"driver":"daily","path":"storage/logs/laravel.log","level":"debug","days":14,"replace_placeholders":true}\nshop = {"title":"My Shop","ttl":86400,"ratio":0.75,"tags":["a","b"],"nested":{"enabled":true,"label":null}}\nservices = {"mail":{"host":"smtp.test"},"other":"kept"}\ndeep = {"a":{"b":{"leaf":true}}}\nnotes = (missing)\n.hidden = (missing)\n.secret = (missing)\n';

test.skipIf(skip)(
  "bpl-laravel config: config/*.json files over the framework defaults",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-config-files-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const project = join(dir, "project");
      mkdirSync(join(project, "config"), { recursive: true });
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(project, name)), { recursive: true });
        writeFileSync(join(project, name), text);
      }
      const env = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ASAN_OPTIONS: "detect_leaks=1",
      };
      const run = (cwd: string, args: string[]) =>
        spawnSync(exe, args, { cwd, encoding: "utf8", timeout: 60_000, env });
      const loaded = run(project, [".", ...keys]);
      expect(loaded.stderr).toBe("");
      expect(loaded.stdout).toBe(expected);
      expect(loaded.status).toBe(0);
      const failing = join(dir, "broken");
      mkdirSync(join(failing, "config"), { recursive: true });
      writeFileSync(join(failing, "config", "broken.json"), broken);
      const error = run(failing, ["."]);
      expect(error.stderr).toBe("");
      expect(error.stdout).toBe(
        "error: config/broken.json: Invalid JSON at line 3, column 12: unexpected character\n",
      );
      expect(error.status).toBe(1);
      // A nested file's error names its path under config/.
      const nested = join(dir, "nested");
      mkdirSync(join(nested, "config", "sub"), { recursive: true });
      writeFileSync(join(nested, "config", "sub", "broken.json"), broken);
      const nestedError = run(nested, ["."]);
      expect(nestedError.stdout).toBe(
        "error: config/sub/broken.json: Invalid JSON at line 3, column 12: unexpected character\n",
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
