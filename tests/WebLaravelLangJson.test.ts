import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Language groups are JSON files, lang/<locale>/<group>.json (PHP's
// `return [...]` files are not read), feeding the translator with nested
// groups, lists, fallback locales, choice() and an error for invalid JSON.
const source = String.raw`import [Translator], [Replacements] from "bpl-laravel/translation";
import [FS] from "std/fs.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame show(t: *Translator, key: string, replace: *Replacements) {
    local line: String = t.get(key, replace);
    printf("%s => %s\n", key, line.data);
    line.destroy();
}

frame main() ret int {
    FS.mkdir("lang");
    FS.mkdir("lang/en");
    FS.mkdir("lang/es");
    FS.writeFile("lang/en/messages.json", "{\n    \"welcome\": \"Welcome, :name!\",\n    \"farewell\": \"Bye,\\t:Name\\ud83d\\udc4b\\n\",\n    \"notes\": {\n        \"count\": \"{0} No notes|{1} One note|[2,*] :count notes\",\n        \"states\": {\"draft\": \"Draft\", \"published\": \"Published\"}\n    },\n    \"list\": [\"first\", \"second\"],\n    \"10\": \"ten\"\n}\n");
    FS.writeFile("lang/es/messages.json", "{\"welcome\": \"¡Bienvenido, :name!\"}");
    FS.writeFile("lang/en/legacy.php", "<?php\nreturn ['line' => 'from php'];\n");
    FS.writeFile("lang/en/broken.json", "{\"a\": \"x\",}");
    local t: Translator = Translator.new("lang", "en");
    local replace: Replacements = Replacements.new();
    replace.set("name", "Taylor");
    show(&t, "messages.welcome", &replace);
    show(&t, "messages.farewell", &replace);
    show(&t, "messages.notes.states.published", nullptr);
    show(&t, "messages.list.0", nullptr);
    show(&t, "messages.list.1", nullptr);
    show(&t, "messages.10", nullptr);
    show(&t, "legacy.line", nullptr);
    show(&t, "messages.missing", nullptr);
    local count: String = t.choice("messages.notes.count", 3, nullptr);
    printf("choice 3 => %s\n", count.data);
    count.destroy();
    t.setLocale("es");
    show(&t, "messages.welcome", &replace);
    show(&t, "messages.notes.states.draft", nullptr);
    t.setLocale("en");
    try {
        show(&t, "broken.a", nullptr);
    } catch (message: string) {
        printf("threw: %s\n", message);
    }
    replace.destroy();
    t.destroy();
    return 0;
}
`;

const expected =
  "messages.welcome => Welcome, Taylor!\nmessages.farewell => Bye,\tTaylor👋\n\nmessages.notes.states.published => Published\nmessages.list.0 => first\nmessages.list.1 => second\nmessages.10 => ten\nlegacy.line => legacy.line\nmessages.missing => messages.missing\nchoice 3 => 3 notes\nmessages.welcome => ¡Bienvenido, Taylor!\nmessages.notes.states.draft => Draft\nthrew: Invalid JSON language file\n";

test.skipIf(skip)(
  "JSON language group files load like Laravel's",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-lang-json-"));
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
