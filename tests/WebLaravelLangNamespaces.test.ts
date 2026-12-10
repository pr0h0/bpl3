import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Translator::addNamespace and addJsonPath: "courier::messages.key" reads
// the package's lang files, lang/vendor/courier overrides them with
// array_replace_recursive, the fallback locale applies, unknown
// namespaces return the key, and package JSON strings are overridden by
// the application's lang/<locale>.json.
const source = String.raw`import [Translator] from "bpl-laravel/translation";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame show(translator: *Translator, key: string) {
    local line: String = translator.get(key, nullptr);
    printf("%s => %s\n", key, line.toString());
    line.destroy();
}

frame main() ret int {
    local translator: Translator = Translator.new("lang", "en");
    show(&translator, "courier::messages.welcome");
    translator.addNamespace("courier", "pkg/lang");
    translator.addJsonPath("pkgjson");
    translator.setFallback("fr");
    show(&translator, "messages.welcome");
    show(&translator, "courier::messages.welcome");
    show(&translator, "courier::messages.nested.a");
    show(&translator, "courier::messages.nested.b");
    show(&translator, "courier::messages.nested.c");
    show(&translator, "courier::messages.list.0");
    show(&translator, "courier::messages.list.1");
    show(&translator, "courier::messages.only");
    show(&translator, "courier::messages.fr_only");
    show(&translator, "courier::missing.key");
    show(&translator, "other::messages.welcome");
    show(&translator, "Hello");
    show(&translator, "Bye");
    show(&translator, "::messages.welcome");
    printf("has=%d %d\n", cast<int>(translator.has("courier::messages.only")), cast<int>(translator.hasForLocale("courier::messages.fr_only", "en")));
    translator.destroy();
    return 0;
}
`;

const files: Record<string, string> = {
  "lang/en/messages.php":
    "<?php\nreturn ['welcome' => 'App welcome, :name'];\n",
  "pkg/lang/en/messages.php":
    "<?php\nreturn [\n    'welcome' => 'Courier welcome',\n    'nested' => ['a' => 'Package A', 'b' => 'Package B'],\n    'list' => ['one', 'two'],\n    'only' => 'Package only',\n];\n",
  "pkg/lang/fr/messages.php": "<?php\nreturn ['fr_only' => 'Seulement'];\n",
  "lang/vendor/courier/en/messages.php":
    "<?php\nreturn [\n    'welcome' => 'Overridden welcome, :name',\n    'nested' => ['b' => 'Vendor B', 'c' => 'Vendor C'],\n    'list' => [1 => 'deux'],\n];\n",
  "pkgjson/en.json": '{"Hello": "Package hello", "Bye": "Package bye"}\n',
  "lang/en.json": '{"Hello": "App hello"}\n',
};

test.skipIf(skip)(
  "bpl-laravel translation: package namespaces and JSON paths",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-lang-ns-"));
    try {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text);
      }
      mkdirSync(join(dir, "out"));
      const exe = buildNative(source, join(dir, "out"), [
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
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(
        "courier::messages.welcome => courier::messages.welcome\nmessages.welcome => App welcome, :name\ncourier::messages.welcome => Overridden welcome, :name\ncourier::messages.nested.a => Package A\ncourier::messages.nested.b => Vendor B\ncourier::messages.nested.c => Vendor C\ncourier::messages.list.0 => one\ncourier::messages.list.1 => deux\ncourier::messages.only => Package only\ncourier::messages.fr_only => Seulement\ncourier::missing.key => courier::missing.key\nother::messages.welcome => other::messages.welcome\nHello => App hello\nBye => Package bye\n::messages.welcome => ::messages.welcome\nhas=1 0\n",
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
