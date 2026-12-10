import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's PHP language files: lang/<locale>/<group>.php returning an
// array (with the <?php tag, declare, comments, single- and double-quoted
// escapes, concatenation, array() syntax, nested groups and PHP's implicit
// and integer keys) feeds the translator ahead of group JSON files, with
// fallback locales, choice() and line-numbered errors for unsupported PHP.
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
    FS.writeFile("lang/en/messages.php", "<?php\n\ndeclare(strict_types=1);\n\n/*\n|--------------------------------------------------------------------------\n| Messages\n|--------------------------------------------------------------------------\n*/\n\nreturn [\n    'welcome' => 'Welcome, :name!', // greeting\n    \"farewell\" => \"Bye,\\t:Name\\u{1F44B}\\n\",\n    'quote' => 'It\\'s a \\\\ backslash',\n    'joined' => 'Hello ' . \"world\" . '!',\n    # nested groups\n    'notes' => [\n        'count' => '{0} No notes|{1} One note|[2,*] :count notes',\n        'states' => array('draft' => 'Draft', 'published' => 'Published',),\n    ],\n    'list' => ['first', 'second', 5 => 'fifth', 'sixth'],\n    '10' => 'ten',\n];\n");
    FS.writeFile("lang/es/messages.php", "<?php\nreturn array(\n    'welcome' => '¡Bienvenido, :name!',\n);\n");
    FS.writeFile("lang/en/legacy.json", "{\"line\": \"from json\"}");
    FS.writeFile("lang/en/broken.php", "<?php\nreturn [\n    'a' => 'x',\n    'b' => \"$name\",\n];\n");
    FS.writeFile("lang/en/nope.php", "<?php\n$x = 1;\n");
    local t: Translator = Translator.new("lang", "en");
    local replace: Replacements = Replacements.new();
    replace.set("name", "Taylor");
    show(&t, "messages.welcome", &replace);
    show(&t, "messages.farewell", &replace);
    show(&t, "messages.quote", nullptr);
    show(&t, "messages.joined", nullptr);
    show(&t, "messages.notes.states.published", nullptr);
    show(&t, "messages.list.0", nullptr);
    show(&t, "messages.list.5", nullptr);
    show(&t, "messages.list.6", nullptr);
    show(&t, "messages.10", nullptr);
    show(&t, "legacy.line", nullptr);
    show(&t, "messages.missing", nullptr);
    local count: String = t.choice("messages.notes.count", 3, nullptr);
    printf("choice 3 => %s\n", count.data);
    count.destroy();
    t.setLocale("es");
    show(&t, "messages.welcome", &replace);
    show(&t, "messages.quote", nullptr);
    t.setLocale("en");
    try {
        show(&t, "broken.a", nullptr);
    } catch (message: string) {
        printf("threw: %s\n", message);
    }
    try {
        show(&t, "nope.a", nullptr);
    } catch (message: string) {
        printf("threw: %s\n", message);
    }
    replace.destroy();
    t.destroy();
    return 0;
}
`;

const expected =
  "messages.welcome => Welcome, Taylor!\nmessages.farewell => Bye,\tTaylor\ud83d\udc4b\n\nmessages.quote => It's a \\ backslash\nmessages.joined => Hello world!\nmessages.notes.states.published => Published\nmessages.list.0 => first\nmessages.list.5 => fifth\nmessages.list.6 => sixth\nmessages.10 => ten\nlegacy.line => from json\nmessages.missing => messages.missing\nchoice 3 => 3 notes\nmessages.welcome => \u00a1Bienvenido, Taylor!\nmessages.quote => It's a \\ backslash\nthrew: Invalid PHP array file: variable interpolation is not supported on line 4\nthrew: Invalid PHP array file: expected return on line 2\n";

test.skipIf(skip)(
  "PHP language files load as in Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-lang-php-"));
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
