import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";
const skip = process.platform !== "linux" || !sqlitePath.includes("/");

const files: Record<string, string> = {
  "lang/en/messages.json":
    '{\n  "welcome": "Welcome, :name!",\n  "shout": "HELLO :NAME, meet :Name and :name",\n  "apples": "{0} There are none|[1,19] There are some|[20,*] There are many",\n  "items": "One item|:count items",\n  "nested": { "deep": { "line": "Deep line" } },\n  "only_en": "English only",\n  "overlap": ":user and :username",\n  "range": "{1,3} few|[4,*] lots"\n}\n',
  "lang/es.json":
    '{ "I love programming.": "Me encanta programar.", "Hello :name": "Hola :name" }\n',
  "lang/es/messages.json":
    '{ "welcome": "¡Bienvenido, :name!", "items": "Un artículo|:count artículos" }\n',
  "lang/ru/messages.json":
    '{ "files": ":count файл|:count файла|:count файлов" }\n',
  "views/page.blade.html":
    "<h1>{{ __('messages.welcome', ['name' => $user]) }}</h1>\n<p>{{ __('Hello :name', ['name' => '<b>']) }}</p>\n<p>@lang('messages.shout', ['name' => $user])</p>\n<p>@choice('messages.items', $count)</p>\n<p>{{ trans_choice('messages.items', $items) }}</p>\n<p>{{ trans('messages.nope') }}</p>\n",
};

test.skipIf(skip)(
  "Laravel translator resolves JSON and group lines, plurals and Blade helpers",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-lang-"));
    try {
      for (const [name, contents] of Object.entries(files)) {
        mkdirSync(dirname(join(out, name)), { recursive: true });
        writeFileSync(join(out, name), contents);
      }
      const exe = buildNative(
        String.raw`import [Translator], [Replacements], [Lang], __, transChoice from "bpl-laravel/translation";
import [String] from "std/string.bpl";
import [Views] from "bpl-laravel/view";
import [Array] from "std/array.bpl";
import printf from "std/c.bpl";

frame show(label: string, text: String) {
    printf("%s: %s\n", label, text.data);
    text.destroy();
}

struct Page {
    user: string,
    count: int,
    items: Array<int>,
}

frame main() ret int {
    local t: Translator = Translator.new("lang", "en");
    local r: Replacements = Replacements.new();
    r.set("name", "dayle").set("user", "U").set("username", "UN");
    show("welcome", t.get("messages.welcome", &r));
    show("shout", t.get("messages.shout", &r));
    show("overlap", t.get("messages.overlap", &r));
    show("nested", t.get("messages.nested.deep.line", nullptr));
    show("missing", t.get("messages.nope", nullptr));
    show("missing-replaced", t.get("Hi :name", &r));
    show("group-array", t.get("messages.nested", nullptr));
    show("choice0", t.choice("messages.apples", 0, nullptr));
    show("choice5", t.choice("messages.apples", 5, nullptr));
    show("choice25", t.choice("messages.apples", 25, nullptr));
    show("items1", t.choice("messages.items", 1, nullptr));
    show("items7", t.choice("messages.items", 7, &r));
    show("range2", t.choice("messages.range", 2, nullptr));
    show("range9", t.choice("messages.range", 9, nullptr));
    printf("has: %d %d %d\n", cast<int>(t.has("messages.welcome")), cast<int>(t.has("messages.nope")), cast<int>(t.hasForLocale("messages.welcome", "ru")));
    t.setLocale("es");
    show("es-json", t.get("I love programming.", nullptr));
    show("es-json-replace", t.get("Hello :name", &r));
    show("es-group", t.get("messages.welcome", &r));
    show("es-fallback", t.get("messages.only_en", nullptr));
    show("es-items", t.choice("messages.items", 3, nullptr));
    t.setLocale("ru");
    show("ru1", t.choice("messages.files", 1, nullptr));
    show("ru3", t.choice("messages.files", 3, nullptr));
    show("ru5", t.choice("messages.files", 5, nullptr));
    show("ru21", t.choice("messages.files", 21, nullptr));
    show("ru-fallback-rules", t.choice("messages.items", 2, nullptr));
    Lang.use(&t);
    Lang.setLocale("en");
    show("helper", __("messages.welcome", &r));
    show("helper-choice", transChoice("messages.items", 2, nullptr));
    printf("locale: %s fallback: %s\n", Lang.getLocale(), t.getFallback());
    local configured: Translator = Translator.fromEnvironment("lang");
    printf("environment: %s %s\n", configured.getLocale(), configured.getFallback());
    configured.destroy();
    try {
        t.setLocale("../etc");
    } catch (message: string) {
        printf("%s\n", message);
    }
    local views: Views = Views.new("views");
    views.useTranslator(&t);
    local page: Page = Page { user: "taylor", count: 1, items: Array<int>.new(3) };
    page.items.push(1);
    page.items.push(2);
    page.items.push(3);
    local html: String = views.render<Page>("page", &page);
    printf("%s", html.data);
    html.destroy();
    page.items.destroy();
    views.destroy();
    r.destroy();
    t.destroy();
    return 0;
}
`,
        out,
        ["--clang-flag=-l:libsqlite3.so.0"],
      );
      const run = spawnSync(exe, [], {
        cwd: out,
        env: { ...process.env, APP_LOCALE: "es", APP_FALLBACK_LOCALE: "" },
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(`welcome: Welcome, dayle!
shout: HELLO DAYLE, meet Dayle and dayle
overlap: U and UN
nested: Deep line
missing: messages.nope
missing-replaced: Hi dayle
group-array: messages.nested
choice0: There are none
choice5: There are some
choice25: There are many
items1: One item
items7: 7 items
range2: few
range9: lots
has: 1 0 0
es-json: Me encanta programar.
es-json-replace: Hola dayle
es-group: ¡Bienvenido, dayle!
es-fallback: English only
es-items: 3 artículos
ru1: 1 файл
ru3: 3 файла
ru5: 5 файлов
ru21: 21 файл
ru-fallback-rules: 2 items
helper: Welcome, dayle!
helper-choice: 2 items
locale: en fallback: en
environment: es en
Invalid locale
<h1>Welcome, taylor!</h1>
<p>Hello &lt;b&gt;</p>
<p>HELLO TAYLOR, meet Taylor and taylor</p>
<p>One item</p>
<p>3 items</p>
<p>messages.nope</p>
`);
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  90_000,
);
