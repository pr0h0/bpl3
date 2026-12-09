import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { makeRepoTempDir } from "./helpers/repoTempDir";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";
const skip = process.platform !== "linux" || !sqlitePath.includes("/");

function writeViews(root: string, views: Record<string, string>) {
  for (const [name, source] of Object.entries(views)) {
    const file = join(root, ...name.split(".")) + ".blade.html";
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
}

// Builds the program in the repository so workspace packages resolve.
function build(source: string, outDir: string): string {
  const dir = makeRepoTempDir("laravel-view-test-");
  try {
    const file = join(dir, "main.bpl");
    writeFileSync(file, source);
    const exe = join(outDir, "main");
    const result = spawnSync(
      "bun",
      [
        resolve("index.ts"),
        "build",
        file,
        "-o",
        exe,
        "--clang-flag=-l:libsqlite3.so.0",
      ],
      { encoding: "utf8", timeout: 90_000 },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return exe;
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

test.skipIf(skip)(
  "Blade views render layouts, loops, conditionals and escaped data through reflection",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-view-"));
    try {
      const views = join(out, "views");
      writeViews(views, {
        "layouts.app": `<!doctype html>
<title>@yield('title', 'Default & title')</title>
@section('sidebar')
<aside>Default sidebar</aside>
@show
<main>@yield('content')</main>
@hasSection('footer')
<footer>@yield('footer')</footer>
@else
<footer>none</footer>
@endif
`,
        "notes.index": `@extends('layouts.app')
{{-- Comment with {{ $missing }} --}}
@section('title', $title . ' (' . count($notes) . ')')
@section('sidebar')
<nav>{{ $owner?->name ?? 'anonymous' }}</nav>
@endsection
@section('content')
<h1>{{ $title }}</h1>
@forelse ($notes as $i => $note)
@include('partials.note')
@continue($note->id == 2)
@if ($loop->last)<hr data-last="{{ $loop->iteration }}/{{ $loop->count }}">@endif
@break($note->id >= 3)
@empty
<p>No notes</p>
@endforelse
@foreach ($groups as $group)
@foreach ($group->tags as $tag)
{{ $loop->parent->index }}.{{ $loop->index }}={{ $tag }}{{ $loop->depth }}
@endforeach
@endforeach
@unless ($admin)<p>guest</p>@endunless
@isset($owner->name)<p>{{ $owner->name }}</p>@endisset
@empty($subtitle)<p>no subtitle</p>@endempty
<p>{{ $subtitle ?? 'none' }} {{ $admin ? 'yes' : 'no' }} {{ 7 / 2 }} {{ 6 / 3 }} {{ -$score + 1 }} {{ $score % 3 }} {{ $ratio }}</p>
<p>{{ $score >= 5 && !$admin }}|{{ $admin }}|{{ 'a' === 'a' }}|{{ 1 == '1' }}|{{ 1 === '1' }}|{{ $kind }}</p>
<p>@{{ raw }} @@if user@example.com {!! $html !!} {{ $html }}</p>
@verbatim
<p>{{ untouched }} @if</p>
@endverbatim
<script>var data = @json($notes);</script>
@endsection
`,
        "partials.note": `<li class="{{ $loop->even ? 'even' : 'odd' }}">{{ $i }}: {{ $note->title }}@if ($note->pinned) *@endif</li>
`,
        "errors.unclosed": `@if ($admin)
<p>
`,
        "errors.mismatch": `<p>
@if ($admin)
@foreach ($notes as $note)
@endif
`,
        "errors.unsupported": `@php echo 1; @endphp`,
        "errors.expression": `{{ $title + }}`,
        "errors.variable": `<p>
{{ $nope }}</p>`,
        "errors.struct": `{{ $notes }}`,
        "errors.csrf": `@csrf`,
        "errors.include": `@include('layouts.child')`,
        "layouts.child": `@extends('layouts.app')`,
      });
      const exe = build(
        String.raw`
import [Views] from "bpl-laravel/view";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

enum Kind {
    Draft,
    Published,
}

struct Note {
    id: long,
    title: string,
    pinned: bool,
}

struct Owner {
    name: String,
}

struct Group {
    tags: string[2],
}

struct Page {
    title: string,
    subtitle: string,
    notes: Array<Note>,
    groups: Array<Group>,
    admin: bool,
    owner: *Owner,
    score: int,
    ratio: double,
    kind: Kind,
    html: string,
}

frame expectError(views: *Views, name: string, page: *Page) {
    try {
        views.render<Page>(name, page);
        printf("rendered %s\n", name);
    } catch (message: string) {
        printf("%s => %s | %s\n", name, message, views.lastError.data);
    }
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) { return 1; }
    local views: Views = Views.new(argv[1]);
    local owner: *Views = &views;
    defer owner.destroy();
    local page: Page;
    page.title = "Notes <&>";
    page.subtitle = nullptr;
    page.notes = Array<Note>.new(4);
    page.notes.push(Note { id: 1, title: "First 'one'", pinned: true });
    page.notes.push(Note { id: 2, title: "Second", pinned: false });
    page.notes.push(Note { id: 3, title: "Third", pinned: false });
    page.notes.push(Note { id: 4, title: "Fourth", pinned: false });
    page.groups = Array<Group>.new(2);
    page.groups.push(Group { tags: ["a", "b"] });
    page.groups.push(Group { tags: ["c", "d"] });
    page.admin = false;
    local person: Owner = Owner { name: String.new("Ada") };
    page.owner = &person;
    page.score = 5;
    page.ratio = 0.25;
    page.kind = Kind.Published;
    page.html = "<b>bold</b>";
    local html: String = views.render<Page>("notes.index", &page);
    printf("%s", html.data);
    html.destroy();
    printf("=====\n");
    page.notes.clear();
    page.owner = nullptr;
    page.subtitle = "Sub";
    page.admin = true;
    html = views.render<Page>("notes.index", &page);
    printf("%s", html.data);
    html.destroy();
    printf("=====\n");
    expectError(&views, "errors.unclosed", &page);
    expectError(&views, "errors.mismatch", &page);
    expectError(&views, "errors.unsupported", &page);
    expectError(&views, "errors.expression", &page);
    expectError(&views, "errors.variable", &page);
    expectError(&views, "errors.struct", &page);
    expectError(&views, "errors.csrf", &page);
    expectError(&views, "errors.include", &page);
    expectError(&views, "missing", &page);
    expectError(&views, "../escape", &page);
    expectError(&views, "notes..index", &page);
    if (!views.exists("notes.index") || views.exists("notes.missing")) { return 2; }
    page.notes.destroy();
    page.groups.destroy();
    person.name.destroy();
    return 0;
}
`,
        out,
      );
      const run = spawnSync(exe, [views], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      const [full, empty, errors] = run.stdout.split("=====\n");
      expect(full).toBe(`<!doctype html>
<title>Notes &lt;&amp;&gt; (4)</title>
<nav>Ada</nav>
<main><h1>Notes &lt;&amp;&gt;</h1>
<li class="odd">0: First &#039;one&#039; *</li>
<li class="even">1: Second</li>
<li class="odd">2: Third</li>
0.0=a2
0.1=b2
1.0=c2
1.1=d2
<p>guest</p><p>Ada</p><p>no subtitle</p><p>none no 3.5 2 -4 2 0.25</p>
<p>1||1|1||Published</p>
<p>{{ raw }} @if user@example.com <b>bold</b> &lt;b&gt;bold&lt;/b&gt;</p>

<p>{{ untouched }} @if</p>

<script>var data = [{"id":1,"title":"First \\u0027one\\u0027","pinned":true},{"id":2,"title":"Second","pinned":false},{"id":3,"title":"Third","pinned":false},{"id":4,"title":"Fourth","pinned":false}];</script>
</main>
<footer>none</footer>
`);
      expect(empty).toBe(`<!doctype html>
<title>Notes &lt;&amp;&gt; (0)</title>
<nav>anonymous</nav>
<main><h1>Notes &lt;&amp;&gt;</h1>
<p>No notes</p>
0.0=a2
0.1=b2
1.0=c2
1.1=d2
<p>Sub yes 3.5 2 -4 2 0.25</p>
<p>|1|1|1||Published</p>
<p>{{ raw }} @if user@example.com <b>bold</b> &lt;b&gt;bold&lt;/b&gt;</p>

<p>{{ untouched }} @if</p>

<script>var data = [];</script>
</main>
<footer>none</footer>
`);
      expect(errors!.trimEnd().split("\n")).toEqual([
        "errors.unclosed => Unclosed Blade block directive | errors.unclosed:3: Unclosed Blade block directive",
        "errors.mismatch => Mismatched Blade closing directive | errors.mismatch:4: Mismatched Blade closing directive",
        "errors.unsupported => Unsupported Blade directive | errors.unsupported:1: Unsupported Blade directive",
        "errors.expression => Invalid Blade expression | errors.expression:1: Invalid Blade expression",
        "errors.variable => Undefined view variable | errors.variable:2: Undefined view variable",
        "errors.struct => Cannot display a structured view value | errors.struct:1: Cannot display a structured view value",
        "errors.csrf => This view helper requires the current request | errors.csrf:1: This view helper requires the current request",
        "errors.include => An included view cannot use @extends | errors.include:1: An included view cannot use @extends",
        "missing => View not found | view:0: View not found",
        "../escape => Invalid view name | view:0: Invalid view name",
        "notes..index => Invalid view name | view:0: Invalid view name",
      ]);
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  120_000,
);

test.skipIf(skip)(
  "Blade views read the session for @csrf, old input and flashed validation errors",
  async () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-view-http-"));
    let server: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const views = join(out, "views");
      writeViews(views, {
        form: `<form method="POST" action="{{ route('notes.update', $id) }}">
@csrf
@method('PATCH')
<input name="title" value="{{ old('title', $title) }}">
@error('title')
<p class="error">{{ $message }}</p>
@enderror
@error('body')
<p class="error">unexpected</p>
@enderror
<a href="{{ route('notes.index') }}">{{ csrf_token() === csrf_token() ? 'stable' : 'changed' }}</a>
</form>
`,
      });
      const exe = build(
        String.raw`
import [Application], [RouteGroup], [Request], [Response], [Form], [FormRequest], allowAnyone from "bpl-laravel";
import [SessionStore], verifyCsrf, [ValidationRedirect] from "bpl-laravel/session";
import [Views] from "bpl-laravel/view";
import [SQLite] from "bpl-sqlite";
import [Validator] from "bpl-validation";
import [Array] from "std/array.bpl";
import atoi from "std/c.bpl";

struct Input {
    title: string,
}

struct FormPage {
    id: long,
    title: string,
}

global views: *Views = nullptr;

frame rules(input: *Input, validator: *Validator) {
    validator.required("title", input.title).length("title", input.title, 1, 5);
}

frame decode(form: *Form) ret Input {
    return Input { title: form.get("title").unwrapOr(nullptr) };
}

frame save(_input: *Input, _req: *Request, res: *Response) {
    res.status(204).end();
}

frame showForm(req: *Request, res: *Response) {
    local page: FormPage = FormPage { id: 7, title: "Stored" };
    views.respond<FormPage>(req, res, "form", &page);
}

frame health(_req: *Request, res: *Response) {
    res.text("ready");
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 4) { return 1; }
    local db: SQLite = SQLite.open(argv[1]);
    local dbOwner: *SQLite = &db;
    defer dbOwner.close();
    SessionStore.install(&db);
    local store: SessionStore = SessionStore.new(&db, "laravel_session", 3600, false);
    local factory: Views = Views.new(argv[3]);
    local factoryOwner: *Views = &factory;
    defer factoryOwner.destroy();
    views = &factory;
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    factory.useRoutes(&app.routes);
    local routes: RouteGroup = app.group("");
    routes.get("/health", "health", health);
    routes.appendMiddleware(store.handle);
    routes.appendMiddleware(verifyCsrf);
    local fields: Array<string> = Array<string>.new(1);
    local fieldsOwner: *Array<string> = &fields;
    defer fieldsOwner.destroy();
    fields.push("title");
    local redirect: ValidationRedirect = ValidationRedirect.new("/notes/7/edit", &fields);
    local form: FormRequest<Input> = FormRequest<Input>.new(2048, allowAnyone, rules, save);
    form.acceptForm(decode);
    form.onInvalidForm(redirect.handle);
    routes.get("/notes", "notes.index", health);
    routes.get("/notes/{note}/edit", "notes.edit", showForm);
    routes.patch("/notes/{note}", "notes.update", form.handle);
    app.listen("127.0.0.1", atoi(argv[2]));
    return 0;
}
`,
        out,
      );
      const probe = createServer();
      await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
      const addr = probe.address();
      await new Promise<void>((done) => probe.close(() => done()));
      if (!addr || typeof addr === "string") throw new Error("No test port");
      const origin = `http://127.0.0.1:${addr.port}`;
      const request = (path: string, init: RequestInit = {}) =>
        fetch(origin + path, {
          keepalive: false,
          redirect: "manual",
          signal: AbortSignal.timeout(3000),
          ...init,
        });
      server = Bun.spawn(
        [exe, join(out, "session.sqlite"), String(addr.port), views],
        { stdout: "ignore", stderr: "inherit" },
      );
      let ready = false;
      for (let attempt = 0; attempt < 100 && !ready; attempt++) {
        const health = await request("/health").catch(() => undefined);
        if (health?.ok) {
          await health.text();
          ready = true;
        } else {
          await Bun.sleep(20);
        }
      }
      expect(ready).toBe(true);

      const first = await request("/notes/7/edit");
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      const cookie = first.headers.get("set-cookie")!.split(";")[0]!;
      const page = await first.text();
      const token = page.match(/name="_token" value="([0-9a-f]+)"/)?.[1];
      expect(token).toBeDefined();
      expect(page).toContain('<form method="POST" action="/notes/7">');
      expect(page).toContain(
        '<input type="hidden" name="_method" value="PATCH">',
      );
      expect(page).toContain('<input name="title" value="Stored">');
      expect(page).toContain('<a href="/notes">stable</a>');
      expect(page).not.toContain("error");

      const rejected = await request("/notes/7", {
        method: "POST",
        headers: { Cookie: cookie },
        body: new URLSearchParams({ _method: "PATCH", title: "too long" }),
      });
      expect(rejected.status).toBe(419);
      await rejected.text();

      const invalid = await request("/notes/7", {
        method: "POST",
        headers: { Cookie: cookie },
        body: new URLSearchParams({
          _method: "PATCH",
          _token: token!,
          title: "<long>",
        }),
      });
      expect(invalid.status).toBe(302);
      expect(invalid.headers.get("location")).toBe("/notes/7/edit");
      await invalid.text();

      const redisplay = await request("/notes/7/edit", {
        headers: { Cookie: cookie },
      });
      const errors = await redisplay.text();
      expect(errors).toContain('<input name="title" value="&lt;long&gt;">');
      expect(errors).toContain('<p class="error">length</p>');
      expect(errors).not.toContain("unexpected");
      expect(errors).toContain(`value="${token}"`);

      const again = await request("/notes/7/edit", {
        headers: { Cookie: cookie },
      });
      const cleared = await again.text();
      expect(cleared).toContain('<input name="title" value="Stored">');
      expect(cleared).not.toContain("error");
    } finally {
      server?.kill("SIGTERM");
      await server?.exited;
      rmSync(out, { force: true, recursive: true });
    }
  },
  120_000,
);
