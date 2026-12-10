import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's paginator JSON: LengthAwarePaginator and Paginator toArray()
// keys, url($page) with appended query parameters, a custom page name, a
// path that already has a query and a fragment, UrlWindow's small, start,
// middle and end sliders with onEachSide(), trailing-slash trimming, and
// the current path and page resolved from requests through TestClient.
const source = String.raw`import [Application], [RouteGroup] from "bpl-laravel";
import [Request], [Response] from "bpl-express";
import [Paginator] from "bpl-laravel/pagination";
import [ModelPage] from "bpl-laravel/sqlite";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

struct Note {
    id: int,
    title: string,
}

frame keep(_note: *Note) {}

frame notesPage(first: int, count: int, page: int, perPage: int, total: long, lastPage: int, hasMore: bool) ret ModelPage<Note> {
    local items: Array<Note> = Array<Note>.new(4);
    loop (local i: int = 0; i < count; i = i + 1) {
        items.push(Note { id: first + i, title: "Caf\xc3\xa9 / \"notes\"" });
    }
    return ModelPage<Note> { items: items, page: page, perPage: perPage, hasMore: hasMore, total: total, lastPage: lastPage, release: keep };
}

frame show(label: string, paginator: *Paginator, page: *ModelPage<Note>) {
    local text: String = paginator.toJson<Note>(page);
    printf("== %s\n%s\n", label, text.data);
    text.destroy();
}

frame index(req: *Request, res: *Response) {
    local current: int = Paginator.resolveCurrentPage(req, "page");
    local paginator: Paginator = Paginator.fromRequest(req);
    local owner: *Paginator = &paginator;
    defer owner.destroy();
    paginator.withQueryString(req);
    local page: ModelPage<Note> = notesPage(((current - 1) * 2) + 1, 1, current, 2, cast<long>(-1), 0, false);
    local text: String = paginator.toJson<Note>(&page);
    page.destroy();
    res.json(text.data);
    text.destroy();
}

frame windowLinks(label: string, current: int, last: int, side: int) {
    local paginator: Paginator = Paginator.new("/w");
    paginator.onEachSide(side);
    local page: ModelPage<Note> = notesPage(1, 0, current, 1, cast<long>(last), last, current < last);
    local text: String = paginator.toJson<Note>(&page);
    printf("== window %s\n%s\n", label, text.data);
    text.destroy();
    page.destroy();
    paginator.destroy();
}

frame main() ret int {
    local paginator: Paginator = Paginator.new("http://localhost/notes");
    local page: ModelPage<Note> = notesPage(3, 2, 2, 2, cast<long>(5), 3, true);
    show("length aware", &paginator, &page);
    page.destroy();
    page = notesPage(1, 0, 9, 2, cast<long>(5), 3, false);
    show("past the end", &paginator, &page);
    page.destroy();
    page = notesPage(1, 2, 1, 2, cast<long>(-1), 0, true);
    paginator.setPageName("p").appends("sort", "title asc").appends("p", "7").appends("tag", "a&b=c/ü").fragment("list");
    show("simple with query", &paginator, &page);
    page.destroy();
    paginator.withPath("/notes?mode=all");
    page = notesPage(1, 1, 1, 2, cast<long>(1), 1, false);
    show("path with query", &paginator, &page);
    page.destroy();
    paginator.destroy();

    local slashes: Paginator = Paginator.new("/notes///");
    local root: Paginator = Paginator.new("/");
    local first: String = slashes.url(0);
    local second: String = root.url(2);
    printf("== urls %s %s\n", first.data, second.data);
    first.destroy();
    second.destroy();
    slashes.destroy();
    root.destroy();

    windowLinks("small", 3, 13, 3);
    windowLinks("start", 2, 20, 3);
    windowLinks("middle", 10, 20, 3);
    windowLinks("end", 19, 20, 3);
    windowLinks("side one", 10, 20, 1);

    local app: Application = Application.new();
    local appOwner: *Application = &app;
    defer appOwner.destroy();
    local routes: RouteGroup = app.group("");
    routes.get("/notes", "notes.index", index);
    local client: TestClient = TestClient.new(&app);
    local clientOwner: *TestClient = &client;
    defer clientOwner.destroy();
    local uris: string[5] = ["/notes?page=3&sort=+title%20asc+&empty=&filter[tag]=x", "/notes?page=0", "/notes?page=abc", "/notes?page=%202", "/notes"];
    loop (local i: int = 0; i < 5; i = i + 1) {
        local response: TestResponse = client.get(uris[i]);
        printf("== request %s -> %d\n%s\n", uris[i], response.status(), response.content());
        response.destroy();
    }
    return 0;
}
`;

const expected =
  '== length aware\n{"current_page":2,"data":[{"id":3,"title":"Caf\\u00e9 \\/ \\"notes\\""},{"id":4,"title":"Caf\\u00e9 \\/ \\"notes\\""}],"first_page_url":"http:\\/\\/localhost\\/notes?page=1","from":3,"last_page":3,"last_page_url":"http:\\/\\/localhost\\/notes?page=3","links":[{"url":"http:\\/\\/localhost\\/notes?page=1","label":"&laquo; Previous","page":1,"active":false},{"url":"http:\\/\\/localhost\\/notes?page=1","label":"1","page":1,"active":false},{"url":"http:\\/\\/localhost\\/notes?page=2","label":"2","page":2,"active":true},{"url":"http:\\/\\/localhost\\/notes?page=3","label":"3","page":3,"active":false},{"url":"http:\\/\\/localhost\\/notes?page=3","label":"Next &raquo;","page":3,"active":false}],"next_page_url":"http:\\/\\/localhost\\/notes?page=3","path":"http:\\/\\/localhost\\/notes","per_page":2,"prev_page_url":"http:\\/\\/localhost\\/notes?page=1","to":4,"total":5}\n== past the end\n{"current_page":9,"data":[],"first_page_url":"http:\\/\\/localhost\\/notes?page=1","from":null,"last_page":3,"last_page_url":"http:\\/\\/localhost\\/notes?page=3","links":[{"url":"http:\\/\\/localhost\\/notes?page=8","label":"&laquo; Previous","page":8,"active":false},{"url":"http:\\/\\/localhost\\/notes?page=1","label":"1","page":1,"active":false},{"url":"http:\\/\\/localhost\\/notes?page=2","label":"2","page":2,"active":false},{"url":"http:\\/\\/localhost\\/notes?page=3","label":"3","page":3,"active":false},{"url":null,"label":"Next &raquo;","page":null,"active":false}],"next_page_url":null,"path":"http:\\/\\/localhost\\/notes","per_page":2,"prev_page_url":"http:\\/\\/localhost\\/notes?page=8","to":null,"total":5}\n== simple with query\n{"current_page":1,"current_page_url":"http:\\/\\/localhost\\/notes?sort=title%20asc&tag=a%26b%3Dc%2F%C3%BC&p=1#list","data":[{"id":1,"title":"Caf\\u00e9 \\/ \\"notes\\""},{"id":2,"title":"Caf\\u00e9 \\/ \\"notes\\""}],"first_page_url":"http:\\/\\/localhost\\/notes?sort=title%20asc&tag=a%26b%3Dc%2F%C3%BC&p=1#list","from":1,"next_page_url":"http:\\/\\/localhost\\/notes?sort=title%20asc&tag=a%26b%3Dc%2F%C3%BC&p=2#list","path":"http:\\/\\/localhost\\/notes","per_page":2,"prev_page_url":null,"to":2}\n== path with query\n{"current_page":1,"data":[{"id":1,"title":"Caf\\u00e9 \\/ \\"notes\\""}],"first_page_url":"\\/notes?mode=all&sort=title%20asc&tag=a%26b%3Dc%2F%C3%BC&p=1#list","from":1,"last_page":1,"last_page_url":"\\/notes?mode=all&sort=title%20asc&tag=a%26b%3Dc%2F%C3%BC&p=1#list","links":[{"url":null,"label":"&laquo; Previous","page":null,"active":false},{"url":"\\/notes?mode=all&sort=title%20asc&tag=a%26b%3Dc%2F%C3%BC&p=1#list","label":"1","page":1,"active":true},{"url":null,"label":"Next &raquo;","page":null,"active":false}],"next_page_url":null,"path":"\\/notes?mode=all","per_page":2,"prev_page_url":null,"to":1,"total":1}\n== urls /notes?page=1 /?page=2\n== window small\n{"current_page":3,"data":[],"first_page_url":"\\/w?page=1","from":null,"last_page":13,"last_page_url":"\\/w?page=13","links":[{"url":"\\/w?page=2","label":"&laquo; Previous","page":2,"active":false},{"url":"\\/w?page=1","label":"1","page":1,"active":false},{"url":"\\/w?page=2","label":"2","page":2,"active":false},{"url":"\\/w?page=3","label":"3","page":3,"active":true},{"url":"\\/w?page=4","label":"4","page":4,"active":false},{"url":"\\/w?page=5","label":"5","page":5,"active":false},{"url":"\\/w?page=6","label":"6","page":6,"active":false},{"url":"\\/w?page=7","label":"7","page":7,"active":false},{"url":"\\/w?page=8","label":"8","page":8,"active":false},{"url":"\\/w?page=9","label":"9","page":9,"active":false},{"url":"\\/w?page=10","label":"10","page":10,"active":false},{"url":"\\/w?page=11","label":"11","page":11,"active":false},{"url":"\\/w?page=12","label":"12","page":12,"active":false},{"url":"\\/w?page=13","label":"13","page":13,"active":false},{"url":"\\/w?page=4","label":"Next &raquo;","page":4,"active":false}],"next_page_url":"\\/w?page=4","path":"\\/w","per_page":1,"prev_page_url":"\\/w?page=2","to":null,"total":13}\n== window start\n{"current_page":2,"data":[],"first_page_url":"\\/w?page=1","from":null,"last_page":20,"last_page_url":"\\/w?page=20","links":[{"url":"\\/w?page=1","label":"&laquo; Previous","page":1,"active":false},{"url":"\\/w?page=1","label":"1","page":1,"active":false},{"url":"\\/w?page=2","label":"2","page":2,"active":true},{"url":"\\/w?page=3","label":"3","page":3,"active":false},{"url":"\\/w?page=4","label":"4","page":4,"active":false},{"url":"\\/w?page=5","label":"5","page":5,"active":false},{"url":"\\/w?page=6","label":"6","page":6,"active":false},{"url":"\\/w?page=7","label":"7","page":7,"active":false},{"url":"\\/w?page=8","label":"8","page":8,"active":false},{"url":"\\/w?page=9","label":"9","page":9,"active":false},{"url":"\\/w?page=10","label":"10","page":10,"active":false},{"url":null,"label":"...","active":false},{"url":"\\/w?page=19","label":"19","page":19,"active":false},{"url":"\\/w?page=20","label":"20","page":20,"active":false},{"url":"\\/w?page=3","label":"Next &raquo;","page":3,"active":false}],"next_page_url":"\\/w?page=3","path":"\\/w","per_page":1,"prev_page_url":"\\/w?page=1","to":null,"total":20}\n== window middle\n{"current_page":10,"data":[],"first_page_url":"\\/w?page=1","from":null,"last_page":20,"last_page_url":"\\/w?page=20","links":[{"url":"\\/w?page=9","label":"&laquo; Previous","page":9,"active":false},{"url":"\\/w?page=1","label":"1","page":1,"active":false},{"url":"\\/w?page=2","label":"2","page":2,"active":false},{"url":null,"label":"...","active":false},{"url":"\\/w?page=7","label":"7","page":7,"active":false},{"url":"\\/w?page=8","label":"8","page":8,"active":false},{"url":"\\/w?page=9","label":"9","page":9,"active":false},{"url":"\\/w?page=10","label":"10","page":10,"active":true},{"url":"\\/w?page=11","label":"11","page":11,"active":false},{"url":"\\/w?page=12","label":"12","page":12,"active":false},{"url":"\\/w?page=13","label":"13","page":13,"active":false},{"url":null,"label":"...","active":false},{"url":"\\/w?page=19","label":"19","page":19,"active":false},{"url":"\\/w?page=20","label":"20","page":20,"active":false},{"url":"\\/w?page=11","label":"Next &raquo;","page":11,"active":false}],"next_page_url":"\\/w?page=11","path":"\\/w","per_page":1,"prev_page_url":"\\/w?page=9","to":null,"total":20}\n== window end\n{"current_page":19,"data":[],"first_page_url":"\\/w?page=1","from":null,"last_page":20,"last_page_url":"\\/w?page=20","links":[{"url":"\\/w?page=18","label":"&laquo; Previous","page":18,"active":false},{"url":"\\/w?page=1","label":"1","page":1,"active":false},{"url":"\\/w?page=2","label":"2","page":2,"active":false},{"url":null,"label":"...","active":false},{"url":"\\/w?page=11","label":"11","page":11,"active":false},{"url":"\\/w?page=12","label":"12","page":12,"active":false},{"url":"\\/w?page=13","label":"13","page":13,"active":false},{"url":"\\/w?page=14","label":"14","page":14,"active":false},{"url":"\\/w?page=15","label":"15","page":15,"active":false},{"url":"\\/w?page=16","label":"16","page":16,"active":false},{"url":"\\/w?page=17","label":"17","page":17,"active":false},{"url":"\\/w?page=18","label":"18","page":18,"active":false},{"url":"\\/w?page=19","label":"19","page":19,"active":true},{"url":"\\/w?page=20","label":"20","page":20,"active":false},{"url":"\\/w?page=20","label":"Next &raquo;","page":20,"active":false}],"next_page_url":"\\/w?page=20","path":"\\/w","per_page":1,"prev_page_url":"\\/w?page=18","to":null,"total":20}\n== window side one\n{"current_page":10,"data":[],"first_page_url":"\\/w?page=1","from":null,"last_page":20,"last_page_url":"\\/w?page=20","links":[{"url":"\\/w?page=9","label":"&laquo; Previous","page":9,"active":false},{"url":"\\/w?page=1","label":"1","page":1,"active":false},{"url":"\\/w?page=2","label":"2","page":2,"active":false},{"url":null,"label":"...","active":false},{"url":"\\/w?page=9","label":"9","page":9,"active":false},{"url":"\\/w?page=10","label":"10","page":10,"active":true},{"url":"\\/w?page=11","label":"11","page":11,"active":false},{"url":null,"label":"...","active":false},{"url":"\\/w?page=19","label":"19","page":19,"active":false},{"url":"\\/w?page=20","label":"20","page":20,"active":false},{"url":"\\/w?page=11","label":"Next &raquo;","page":11,"active":false}],"next_page_url":"\\/w?page=11","path":"\\/w","per_page":1,"prev_page_url":"\\/w?page=9","to":null,"total":20}\n== request /notes?page=3&sort=+title%20asc+&empty=&filter[tag]=x -> 200\n{"current_page":3,"current_page_url":"http:\\/\\/localhost\\/notes?sort=title%20asc&filter%5Btag%5D=x&page=3","data":[{"id":5,"title":"Caf\\u00e9 \\/ \\"notes\\""}],"first_page_url":"http:\\/\\/localhost\\/notes?sort=title%20asc&filter%5Btag%5D=x&page=1","from":5,"next_page_url":null,"path":"http:\\/\\/localhost\\/notes","per_page":2,"prev_page_url":"http:\\/\\/localhost\\/notes?sort=title%20asc&filter%5Btag%5D=x&page=2","to":5}\n== request /notes?page=0 -> 200\n{"current_page":1,"current_page_url":"http:\\/\\/localhost\\/notes?page=1","data":[{"id":1,"title":"Caf\\u00e9 \\/ \\"notes\\""}],"first_page_url":"http:\\/\\/localhost\\/notes?page=1","from":1,"next_page_url":null,"path":"http:\\/\\/localhost\\/notes","per_page":2,"prev_page_url":null,"to":1}\n== request /notes?page=abc -> 200\n{"current_page":1,"current_page_url":"http:\\/\\/localhost\\/notes?page=1","data":[{"id":1,"title":"Caf\\u00e9 \\/ \\"notes\\""}],"first_page_url":"http:\\/\\/localhost\\/notes?page=1","from":1,"next_page_url":null,"path":"http:\\/\\/localhost\\/notes","per_page":2,"prev_page_url":null,"to":1}\n== request /notes?page=%202 -> 200\n{"current_page":2,"current_page_url":"http:\\/\\/localhost\\/notes?page=2","data":[{"id":3,"title":"Caf\\u00e9 \\/ \\"notes\\""}],"first_page_url":"http:\\/\\/localhost\\/notes?page=1","from":3,"next_page_url":null,"path":"http:\\/\\/localhost\\/notes","per_page":2,"prev_page_url":"http:\\/\\/localhost\\/notes?page=1","to":3}\n== request /notes -> 200\n{"current_page":1,"current_page_url":"http:\\/\\/localhost\\/notes?page=1","data":[{"id":1,"title":"Caf\\u00e9 \\/ \\"notes\\""}],"first_page_url":"http:\\/\\/localhost\\/notes?page=1","from":1,"next_page_url":null,"path":"http:\\/\\/localhost\\/notes","per_page":2,"prev_page_url":null,"to":1}\n';

test.skipIf(skip)(
  "paginator JSON, URLs and link windows follow Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-pagination-"));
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
