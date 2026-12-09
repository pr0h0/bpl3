import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";
const skip = process.platform !== "linux" || !sqlitePath.includes("/");

// Cache::tags(): TagSet ids under "tag:{name}:key", items under
// sha1(ids joined by "|") + ":" + key, flush() resetting the ids, and the
// database/file stores refusing tags.
const source = String.raw`import [SQLite] from "bpl-sqlite";
import [Cache], [TaggedCache] from "bpl-laravel/cache";
import [Array] from "std/array.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

global NOW: long = 1700000000;

frame clock() ret long {
    return NOW;
}

frame show(label: string, value: Option<String>) {
    if (value.isSome()) {
        local text: String = value.unwrap();
        printf("%s: %s\n", label, text.data);
        text.destroy();
    } else {
        printf("%s: (none)\n", label);
    }
}

frame computed() ret String {
    return String.new("computed");
}

frame pair(first: string, second: string) ret Array<string> {
    local names: Array<string> = Array<string>.new(2);
    names.push(first);
    names.push(second);
    return names;
}

frame main() ret int {
    local cache: Cache = Cache.array();
    cache.useClock(clock);

    local peopleArtists: Array<string> = pair("people", "artists");
    local artistsPeople: Array<string> = pair("artists", "people");
    local peopleAuthors: Array<string> = pair("people", "authors");
    local artists: TaggedCache = cache.tags(&peopleArtists);
    local reversed: TaggedCache = cache.tags(&artistsPeople);
    local authors: TaggedCache = cache.tags(&peopleAuthors);

    printf("put=%d\n", cast<int>(artists.put("John", "Doe", 60)));
    authors.put("Anne", "Rice", 60);
    show("tagged", artists.get("John"));
    show("reversed order", reversed.get("John"));
    show("untagged", cache.get("John"));
    show("tag id people", cache.get("tag:people:key"));
    show("tag id artists", cache.get("tag:artists:key"));
    local item: String = artists.itemKey("John");
    printf("item key %s\n", item.data);
    item.destroy();

    printf("has=%d missing=%d\n", cast<int>(artists.has("John")), cast<int>(artists.missing("Nobody")));
    printf("increment %ld %ld\n", artists.increment("plays", 1), artists.increment("plays", 4));
    local remembered: String = artists.remember("cached", 60, computed);
    printf("remember %s\n", remembered.data);
    remembered.destroy();
    artists.forever("kept", "forever");
    show("pull", artists.pull("kept"));
    show("after pull", artists.get("kept"));
    printf("add existing=%d add new=%d\n", cast<int>(artists.add("John", "Other", 60)), cast<int>(artists.add("Jane", "Roe", 10)));

    NOW = NOW + 11;
    show("expired", artists.get("Jane"));
    show("still", artists.get("John"));

    local onlyAuthors: TaggedCache = cache.tag("authors");
    printf("flush authors=%d\n", cast<int>(onlyAuthors.flush()));
    show("anne after authors flush", authors.get("Anne"));
    show("john after authors flush", artists.get("John"));

    local people: TaggedCache = cache.tag("people");
    people.flush();
    show("john after people flush", artists.get("John"));
    show("plays after people flush", artists.get("plays"));
    artists.put("John", "Again", 60);
    show("john stored again", artists.get("John"));
    show("new people id", cache.get("tag:people:key"));

    artists.destroy();
    reversed.destroy();
    authors.destroy();
    onlyAuthors.destroy();
    people.destroy();
    peopleArtists.destroy();
    artistsPeople.destroy();
    peopleAuthors.destroy();
    cache.destroy();

    local db: SQLite = SQLite.open(":memory:");
    Cache.install(&db);
    local database: Cache = Cache.database(&db, "app_");
    try {
        local refused: TaggedCache = database.tag("people");
        refused.destroy();
    } catch (message: string) {
        printf("database: %s\n", message);
    }
    database.destroy();
    db.close();
    local files: Cache = Cache.file("/nonexistent");
    try {
        local refused: TaggedCache = files.tag("people");
        refused.destroy();
    } catch (message: string) {
        printf("file: %s\n", message);
    }
    files.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "Laravel cache tags",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-cache-tags-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const run = spawnSync(exe, [], {
        encoding: "utf8",
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      const lines = run.stdout.split("\n");
      const id = (label: string) =>
        (lines.find((line) => line.startsWith(`${label}: `)) ?? "").slice(
          label.length + 2,
        );
      const people = id("tag id people");
      const artists = id("tag id artists");
      const renewed = id("new people id");
      // uniqid('', true) without the dot: 13 hex digits, then 8 digits.
      for (const value of [people, artists, renewed]) {
        expect(value).toMatch(/^[0-9a-f]{13}[0-9]{8}$/);
      }
      expect(renewed).not.toBe(people);
      const itemKey =
        createHash("sha1").update(`${people}|${artists}`).digest("hex") +
        ":John";
      expect(run.stdout).toBe(
        [
          "put=1",
          "tagged: Doe",
          "reversed order: (none)",
          "untagged: (none)",
          `tag id people: ${people}`,
          `tag id artists: ${artists}`,
          `item key ${itemKey}`,
          "has=1 missing=1",
          "increment 1 5",
          "remember computed",
          "pull: forever",
          "after pull: (none)",
          "add existing=0 add new=1",
          "expired: (none)",
          "still: Doe",
          "flush authors=1",
          "anne after authors flush: (none)",
          "john after authors flush: Doe",
          "john after people flush: (none)",
          "plays after people flush: (none)",
          "john stored again: Again",
          `new people id: ${renewed}`,
          "database: This cache store does not support tagging.",
          "file: This cache store does not support tagging.",
          "",
        ].join("\n"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
