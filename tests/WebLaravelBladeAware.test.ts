import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Blade's @aware: a child component takes the attribute passed to itself,
// else the one passed to the nearest enclosing component (slot content
// renders inside its component), else its default. Defaults from a parent's
// @props are not passed data, and bound attributes are passed as values.
const source = String.raw`import [Views] from "bpl-laravel/view";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

struct Page {
    brand: string,
}

frame main(_argc: int, argv: *string) ret int {
    local views: Views = Views.new(argv[1]);
    local page: Page = Page { brand: "teal" };
    local html: String = views.render<Page>("page", &page);
    printf("%s", html.data);
    html.destroy();
    views.destroy();
    return 0;
}
`;

const views: Record<string, string> = {
  "components/menu/index.blade.html":
    "@props(['color' => 'gray'])\n<ul data-color=\"{{ $color }}\" {{ $attributes }}>{{ $slot }}</ul>\n",
  "components/menu/item.blade.html":
    "@aware(['color' => 'gray', 'size', 'variant' => 'plain'])\n<li class=\"text-{{ $color }}\" data-size=\"{{ $size ?? 'none' }}\" data-variant=\"{{ $variant }}\">{{ $slot }}</li>\n",
  "components/panel.blade.html": "<section>{{ $slot }}</section>\n",
  "page.blade.html":
    '<x-menu color="purple" size="lg">\n<x-menu.item>Inherited</x-menu.item>\n<x-menu.item color="red">Own</x-menu.item>\n<x-panel variant="boxed"><x-menu.item>Nearest</x-menu.item></x-panel>\n</x-menu>\n<x-menu><x-menu.item>Default prop not passed</x-menu.item></x-menu>\n<x-menu.item>Alone</x-menu.item>\n<x-menu :color="$brand"><x-menu.item>Bound</x-menu.item></x-menu>\n',
};

const expected =
  '<ul data-color="purple" size="lg"><li class="text-purple" data-size="lg" data-variant="plain">Inherited</li>\n<li class="text-red" data-size="lg" data-variant="plain">Own</li>\n<section><li class="text-purple" data-size="lg" data-variant="boxed">Nearest</li></section></ul>\n<ul data-color="gray" ><li class="text-gray" data-size="none" data-variant="plain">Default prop not passed</li></ul>\n<li class="text-gray" data-size="none" data-variant="plain">Alone</li>\n<ul data-color="teal" ><li class="text-teal" data-size="none" data-variant="plain">Bound</li></ul>\n';

test.skipIf(skip)(
  "@aware reads data passed to enclosing components",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-aware-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const root = join(dir, "views");
      for (const [name, text] of Object.entries(views)) {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), text);
      }
      const result = spawnSync(exe, [root], {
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
