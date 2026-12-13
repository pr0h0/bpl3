import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Class-based Blade components: Views.component registers a struct whose
// fields are the component's constructor properties, filled from matching
// (kebab-to-camel) attributes over a defaults value with PHP-style
// coercion, with a mount hook for derived properties, shouldRender, struct
// pointer properties, the rest of the attributes in $attributes, anonymous
// components unaffected, and errors for duplicate tags and mismatched types.
const source = String.raw`import [Views] from "bpl-laravel/view";
import [FS] from "std/fs.bpl";
import [String] from "std/string.bpl";
import printf, strcmp from "std/c.bpl";

struct User {
    name: string,
    admin: bool,
}

struct Page {
    count: int,
    title: string,
    user: User,
}

# class Alert extends Component { __construct(public string $type = 'info', ...) }
struct Alert {
    kind: string,
    message: string,
    level: int,
    dismissible: bool,
    icon: string,
}

frame mountAlert(alert: *Alert) {
    # A derived property, computed as a constructor body would.
    if (strcmp(alert.kind, "error") == 0) {
        alert.icon = "!";
    } else {
        alert.icon = "i";
    }
}

struct UserCard {
    user: *User,
    compact: bool,
}

struct Banner {
    show: bool,
}

frame bannerVisible(banner: *Banner) ret bool {
    return banner.show;
}

struct Broken {
    level: int,
}

frame render(views: *Views, name: string, page: *Page) {
    try {
        local html: String = views.render<Page>(name, page);
        printf("== %s\n%s", name, html.data);
        html.destroy();
    } catch (message: string) {
        printf("== %s threw: %s\n", name, message);
    }
}

frame main() ret int {
    FS.mkdirp("views/components");
    FS.writeFile("views/components/alert.blade.html", "<div {{ $attributes->merge(['class' => 'alert alert-' . $kind]) }}>[{{ $icon }}] {{ $message }} (level {{ $level }}@if ($dismissible), dismissible @endif) {{ $slot }}</div>\n");
    FS.writeFile("views/components/user-card.blade.html", "<p>{{ $user->name }}@if ($user->admin) (admin)@endif @if ($compact) compact @else full @endif</p>\n");
    FS.writeFile("views/components/banner.blade.html", "<aside>{{ $slot }}</aside>\n");
    FS.writeFile("views/components/note.blade.html", "@props(['title'])<em {{ $attributes }}>{{ $title }}</em>\n");
    FS.writeFile("views/page.blade.html", "<x-alert kind=\"error\" message=\"Saved {{ $count }} notes\" level=\"3\" dismissible class=\"mb-4\" data-id=\"7\">Body</x-alert>\n<x-alert :message=\"$title\" />\n<x-user-card :user=\"$user\" compact />\n<x-banner :show=\"false\">hidden</x-banner>\n<x-banner show>visible</x-banner>\n<x-note title=\"anonymous\" class=\"n\" />\n");
    FS.writeFile("views/broken.blade.html", "<x-broken :level=\"$user\" />\n");
    local views: Views = Views.new("views");
    views.component<Alert>("alert", "components.alert", Alert { kind: "info", message: "", level: 1, dismissible: false, icon: "" }).mount(mountAlert);
    views.component<UserCard>("user-card", "components.user-card", UserCard { user: nullptr, compact: false });
    views.component<Banner>("banner", "components.banner", Banner { show: false }).shouldRender(bannerVisible);
    views.component<Broken>("broken", "components.banner", Broken { level: 0 });
    try {
        views.component<Banner>("banner", "components.banner", Banner { show: false });
    } catch (message: string) {
        printf("threw: %s\n", message);
    }
    local page: Page = Page { count: 2, title: "Plain <info>", user: User { name: "Taylor", admin: true } };
    render(&views, "page", &page);
    render(&views, "broken", &page);
    views.destroy();
    return 0;
}
`;

const expected =
  'threw: A class-based component with this tag is already registered\n== page\n<div class="alert alert-error mb-4" data-id="7">[!] Saved 2 notes (level 3, dismissible ) Body</div>\n<div class="alert alert-info">[i] Plain &lt;info&gt; (level 1) </div>\n<p>Taylor (admin)  compact </p>\n<aside>visible</aside>\n<em class="n">anonymous</em>\n== broken threw: Cannot assign the attribute to component property level\n';

test.skipIf(skip)(
  "class-based Blade components follow Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-class-components-"));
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
