import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildNative } from "./helpers/webPackages";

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
        "errors.unsupported": `@component('alert') x @endcomponent`,
        "errors.expression": `{{ $title + }}`,
        "errors.variable": `<p>
{{ $nope }}</p>`,
        "errors.struct": `{{ $notes }}`,
        "errors.csrf": `@csrf`,
        "errors.include": `@include('layouts.child')`,
        "layouts.child": `@extends('layouts.app')`,
      });
      const exe = buildNative(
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
        ["--clang-flag=-l:libsqlite3.so.0"],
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
  "Blade components, slots, stacks, switches and include data render like Laravel",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-components-"));
    try {
      const views = join(out, "views");
      writeViews(views, {
        "components.alert": `@props(['type' => 'info', 'message'])
<div {{ $attributes->merge(['class' => 'alert alert-' . $type]) }}>
@isset($title)<strong>{{ $title }}</strong>
@endisset
{{ $message ?? '' }}{{ $slot }}
</div>
`,
        "components.forms.input": `<input {{ $attributes->class(['input', 'input-error' => $invalid ?? false])->merge(['type' => 'text']) }}>
`,
        "components.badge": `<span title="{{ $label }}">{{ $label }}|{{ $count }}|{{ $slot->isEmpty() ? 'empty' : 'full' }}|{{ $attributes->get('data-id', 'none') }}|{{ $attributes->has('count') ? 'has' : 'no' }}</span>
`,
        "components.card.index": `<section {{ $attributes->only(['id']) }}>{{ $header }}|{{ $slot }}|{{ $attributes->except(['id', 'class']) }}</section>
`,
        "components.leak": `{{ $msg }}`,
        "components.breaker": `@break`,
        "layouts.app": `<head>
@stack('styles')
</head>
<body>
@yield('content')
@stack('scripts')
</body>
`,
        page: `@extends('layouts.app')
@push('scripts')
<script src="/app.js"></script>
@endpush
@prepend('scripts')
<script src="/first.js"></script>
@endprepend
@section('content')
<x-alert type="error" :message="$msg" class="mb-4" id="a1" data-x='q"u' :title="$heading">
    Body & {{ $msg }}
</x-alert>
<x-alert>
    <x-slot:title>Slot <em>title</em></x-slot>
    plain
</x-alert>
<x-forms.input name="email" :value="$msg" invalid />
<x-forms.input name="other" type="email" disabled />
<x-badge :label="$heading" :count="$count" data-id="b{{ $count }}" />
<x-card id="c1" class="wide" ::open="x" wire:model="name" x-data>
<x-slot name="header">Head</x-slot>
Body
</x-card>
@foreach ($items as $item)
@once
@push('styles')
<style>.once{}</style>
@endpush
@endonce
@pushOnce('styles')
<style>.push-once{}</style>
@endPushOnce
@switch($item)
@case(1)
one
@break
@case(2)
two
@case(3)
two-or-three
@break
@default
other {{ $item }}
@endswitch
@endforeach
<p @class(['p-4', 'bold' => $count > 1, 'hidden' => false]) @style(['color: red' => true, 'margin: 0'])></p>
<input type="checkbox" @checked($count > 1) @disabled(false) @required(true)>
@include('partial', ['who' => 'world', 'n' => $count + 1])
@includeIf('missing')
@includeWhen($count > 1, 'partial', ['who' => 'when', 'n' => 0])
@includeUnless($count > 1, 'partial', ['who' => 'unless', 'n' => 0])
@endsection
`,
        partial: `<i>{{ $who }} {{ $n }} {{ $heading }}</i>
`,
        "errors.component": `<x-missing />`,
        "errors.isolated": `<x-leak />`,
        "errors.closing": `<x-alert>
</x-badge>`,
        "errors.slot": `<x-slot:title>x</x-slot>`,
        "errors.case": `@switch($count)
oops
@case(1)
@endswitch`,
        "errors.array": `{{ ['a'] }}`,
        "errors.props": `@props('x')`,
        "errors.break": `@foreach ($items as $item)<x-breaker />@endforeach`,
        "errors.attribute": `<x-alert :message>`,
      });
      const exe = buildNative(
        String.raw`
import [Views] from "bpl-laravel/view";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

struct Page {
    msg: string,
    heading: string,
    count: int,
    items: Array<int>,
}

frame expectError(views: *Views, name: string, page: *Page) {
    try {
        views.render<Page>(name, page);
        printf("rendered %s\n", name);
    } catch (message: string) {
        printf("%s => %s\n", name, views.lastError.data);
    }
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) { return 1; }
    local views: Views = Views.new(argv[1]);
    local owner: *Views = &views;
    defer owner.destroy();
    local items: Array<int> = Array<int>.new(4);
    items.push(1);
    items.push(2);
    items.push(3);
    items.push(9);
    local page: Page = Page { msg: "<hi>", heading: "Head \"q\"", count: 2, items: items };
    local html: String = views.render<Page>("page", &page);
    printf("%s=====\n", html.data);
    html.destroy();
    expectError(&views, "errors.component", &page);
    expectError(&views, "errors.isolated", &page);
    expectError(&views, "errors.closing", &page);
    expectError(&views, "errors.slot", &page);
    expectError(&views, "errors.case", &page);
    expectError(&views, "errors.array", &page);
    expectError(&views, "errors.props", &page);
    expectError(&views, "errors.break", &page);
    expectError(&views, "errors.attribute", &page);
    items.destroy();
    return 0;
}
`,
        out,
        ["--clang-flag=-l:libsqlite3.so.0"],
      );
      const run = spawnSync(exe, [views], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      const [page, errors] = run.stdout.split("=====\n");
      expect(page).toBe(`<head>
<style>.once{}</style>
<style>.push-once{}</style>
</head>
<body>
<div class="alert alert-error mb-4" id="a1" data-x="q\\"u" title="Head &quot;q&quot;">
&lt;hi&gt;Body & &lt;hi&gt;
</div>
<div class="alert alert-info">
<strong>Slot <em>title</em></strong>
plain
</div>
<input type="text" class="input input-error" name="email" value="&lt;hi&gt;" invalid="invalid">
<input type="email" class="input" name="other" disabled="disabled">
<span title="Head &quot;q&quot;">Head &quot;q&quot;|2|empty|b2|has</span>
<section id="c1">Head|Body|:open="x" wire:model="name" x-data=""</section>
one
two
two-or-three
two-or-three
other 9
<p class="p-4 bold" style="color: red; margin: 0;"></p>
<input type="checkbox" checked  required>
<i>world 3 Head &quot;q&quot;</i>
<i>when 0 Head &quot;q&quot;</i>
<script src="/first.js"></script>
<script src="/app.js"></script>
</body>
`);
      expect(errors!.trimEnd().split("\n")).toEqual([
        "errors.component => errors.component:1: Unknown Blade component",
        "errors.isolated => components.leak:1: Undefined view variable",
        "errors.closing => errors.closing:2: Mismatched Blade component closing tag",
        "errors.slot => errors.slot:1: <x-slot> must be inside a component",
        "errors.case => errors.case:3: Unexpected content before the first @case",
        "errors.array => errors.array:1: Array literals are only supported as directive and attribute method arguments",
        "errors.props => errors.props:1: Blade @props expects an array of names and defaults",
        "errors.break => components.breaker:1: @break and @continue must be inside a loop",
        "errors.attribute => errors.attribute:1: A bound Blade component attribute needs a value",
      ]);
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  120_000,
);

test.skipIf(skip)(
  "Blade @auth, @can and @for directives use registered guards and abilities",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-auth-view-"));
    try {
      const views = join(out, "views");
      writeViews(views, {
        auth: `@auth
in
@elseauth('admin')
admin
@else
out
@endauth
@guest('admin')guest-admin @endguest
@can('publish')pub @endcan
@can('edit', $note)edit {{ $note->id }} @elsecan('view', $note)view @else none @endcan
@cannot('edit', $other)cannot-other @endcannot
@canany(['delete', 'edit'], $note)any @endcanany
@can('edit', $count)wrong-type @else denied-type @endcan
@can('unknown')x @else undefined @endcan
@for ($i = 0; $i < 3; $i++){{ $i }},@endfor
@for ($i = 10; $i > 0; $i -= 4){{ $i }} @endfor
@for ($i = 0; $i < 10; ++$i)@continue($i % 2 == 0)@break($i > 6){{ $i }}@endfor
@while ($count > 5)never @endwhile
`,
        "errors.step": `@for ($i = 0; $i < 3; $j++)@endfor`,
        "errors.forever": `@while (true)@endwhile`,
      });
      const exe = buildNative(
        String.raw`
import [Views] from "bpl-laravel/view";
import [Request] from "bpl-laravel";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

struct Note {
    id: int,
}

struct Page {
    note: Note,
    other: Note,
    count: int,
}

global SIGNED_IN: bool = false;

frame web(_req: *Request) ret bool {
    return SIGNED_IN;
}

frame admin(_req: *Request) ret bool {
    return true;
}

frame edit(_req: *Request, note: *Note) ret bool {
    return note.id == 1;
}

frame view(_req: *Request, _note: *Note) ret bool {
    return true;
}

frame expectError(views: *Views, req: *Request, name: string, page: *Page) {
    try {
        views.renderFor<Page>(req, name, page);
        printf("rendered %s\n", name);
    } catch (message: string) {
        printf("%s => %s\n", name, views.lastError.data);
    }
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) { return 1; }
    local views: Views = Views.new(argv[1]);
    local owner: *Views = &views;
    defer owner.destroy();
    views.useGuard("web", web);
    views.useGuard("admin", admin);
    views.define("publish", web);
    views.defineFor<Note>("edit", edit);
    views.defineFor<Note>("view", view);
    local req: Request;
    local page: Page = Page { note: Note { id: 1 }, other: Note { id: 2 }, count: 2 };
    loop (local round: int = 0; round < 2; round = round + 1) {
        local html: String = views.renderFor<Page>(&req, "auth", &page);
        printf("%s=====\n", html.data);
        html.destroy();
        SIGNED_IN = true;
        page.note.id = 3;
    }
    try {
        views.defineFor<Note>("edit", edit);
    } catch (message: string) {
        printf("%s\n", message);
    }
    expectError(&views, &req, "errors.step", &page);
    expectError(&views, &req, "errors.forever", &page);
    local bare: Views = Views.new(argv[1]);
    local bareOwner: *Views = &bare;
    defer bareOwner.destroy();
    expectError(&bare, &req, "auth", &page);
    return 0;
}
`,
        out,
        ["--clang-flag=-l:libsqlite3.so.0"],
      );
      const run = spawnSync(exe, [views], {
        encoding: "utf8",
        timeout: 20_000,
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout.split("=====\n")).toEqual([
        "admin\nedit 1 cannot-other any  denied-type  undefined 0,1,2,10 6 2 135",
        "in\npub view cannot-other  denied-type  undefined 0,1,2,10 6 2 135",
        [
          "Duplicate view ability",
          "errors.step => errors.step:1: Blade @for must step the variable it initializes",
          "errors.forever => errors.forever:1: A Blade loop exceeded its iteration limit",
          "auth => auth:1: Call views.useGuard before using @auth or @guest",
          "",
        ].join("\n"),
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
      const exe = buildNative(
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
        ["--clang-flag=-l:libsqlite3.so.0"],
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
