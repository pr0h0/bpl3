import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

const source = String.raw`import [Console] from "bpl-laravel";
import [Disk], [Storage], [StorageCommands] from "bpl-laravel/storage";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import printf, strcmp from "std/c.bpl";

frame show(label: string, text: String) {
    if (text.data == nullptr) {
        printf("%s: (null)\n", label);
    } else {
        printf("%s: %s\n", label, text.data);
    }
    text.destroy();
}

frame list(label: string, items: Array<String>) {
    printf("%s:", label);
    loop (local i: int = 0; i < items.len(); i = i + 1) {
        printf(" %s", items.getRef(i).data);
        items.getRef(i).destroy();
    }
    printf("\n");
    items.destroy();
}

frame check(label: string, run: Lambda<void>()) {
    try {
        run();
        printf("%s: ok\n", label);
    } catch (error: string) {
        printf("%s: %s\n", label, error);
    }
}

frame main(argc: int, argv: *string) ret int {
    local base: string = argv[1];
    if ((argc > 2) && (strcmp(argv[2], "artisan") == 0)) {
        local console: Console = Console.new("artisan");
        local commands: StorageCommands = StorageCommands.new(base);
        commands.register(&console);
        local status: int = console.run(argc - 2, &argv[2]);
        commands.destroy();
        console.destroy();
        return status;
    }
    local storage: Storage = Storage.fromEnvironment(base);
    local disk: *Disk = storage.disk("local");
    printf("put=%d\n", cast<int>(disk.put("docs/./readme.txt", "Hello")));
    show("get", disk.get("docs/readme.txt"));
    show("missing get", disk.get("docs/none.txt"));
    printf("exists=%d missing=%d dir=%d file=%d\n", cast<int>(disk.exists("docs//readme.txt")), cast<int>(disk.missing("docs/none.txt")), cast<int>(disk.directoryExists("docs")), cast<int>(disk.fileExists("docs")));
    disk.append("docs/readme.txt", "World", "\n");
    disk.prepend("docs/readme.txt", "Title", "\n");
    disk.append("logs/new.log", "first", "\n");
    show("appended", disk.get("docs/readme.txt"));
    show("new", disk.get("logs/new.log"));
    printf("size=%d modified=%d\n", cast<int>(disk.size("docs/readme.txt")), cast<int>(disk.lastModified("docs/readme.txt") > 1600000000));
    printf("copy=%d move=%d copy missing=%d\n", cast<int>(disk.copy("docs/readme.txt", "backup/a/readme.txt")), cast<int>(disk.move("logs/new.log", "archive/old.log")), cast<int>(disk.copy("nope.txt", "x.txt")));
    disk.put("docs/b.txt", "b");
    disk.put("docs/.hidden", "h");
    disk.makeDirectory("empty/inner");
    list("files", disk.files("docs", false));
    list("root files", disk.files("", false));
    list("allFiles", disk.allFiles(""));
    list("directories", disk.directories("", false));
    list("allDirectories", disk.allDirectories(""));
    show("path", disk.path("docs/../docs/b.txt"));
    printf("delete=%d again=%d dir=%d\n", cast<int>(disk.delete("docs/b.txt")), cast<int>(disk.delete("docs/b.txt")), cast<int>(disk.delete("docs")));
    printf("deleteDirectory=%d missing=%d root=%d\n", cast<int>(disk.deleteDirectory("backup")), cast<int>(disk.deleteDirectory("backup")), cast<int>(disk.deleteDirectory("")));
    local disks: *Storage = &storage;
    check("traversal", || { disks.disk("local").put("../escape.txt", "x"); });
    check("traversal deep", || { disks.disk("local").exists("a/../../b"); });
    check("corrupted", || { disks.disk("local").exists("a\tb"); });
    check("size missing", || { disks.disk("local").size("none.txt"); });
    check("url local", || { local _u: String = disks.disk("local").url("a.txt"); });
    check("unknown disk", || { disks.disk("s3"); });
    local pub: *Disk = storage.disk("public");
    show("url", pub.url("/avatars/1.png"));
    pub.put("avatars/1.png", "png");

    # Storage::fake().
    local fake: *Disk = storage.fake("public");
    show("fake root", String.new(fake.getRoot()));
    show("fake url", fake.url("a.png"));
    local fakes: *Disk = fake;
    check("assertMissing", || { fakes.assertMissing("avatars/1.png"); });
    fake.put("avatars/2.png", "two");
    fake.put("avatars/3.png", "three");
    fake.put("avatars/thumbs/3.png", "small");
    check("assertExists", || { fakes.assertExists("avatars/2.png"); });
    check("assertExists missing", || { fakes.assertExists("avatars/9.png"); });
    check("assertExistsWith", || { fakes.assertExistsWith("avatars/2.png", "two"); });
    check("assertExistsWith wrong", || { fakes.assertExistsWith("avatars/2.png", "deux"); });
    check("assertMissing found", || { fakes.assertMissing("avatars/2.png"); });
    check("assertCount", || { fakes.assertCount("avatars", 2, false); });
    check("assertCount recursive", || { fakes.assertCount("avatars", 4, true); });
    check("assertDirectoryEmpty", || { fakes.assertDirectoryEmpty("avatars"); });
    fake.makeDirectory("blank");
    check("assertDirectoryEmpty blank", || { fakes.assertDirectoryEmpty("blank"); });
    storage.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "Laravel storage disks read, write, list, fake and link files",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-storage-"));
    try {
      const exe = buildNative(source, out, ["--clang-flag=-fsanitize=address"]);
      const app = join(out, "app");
      mkdirSync(app);
      const env = {
        ...process.env,
        ASAN_OPTIONS: "detect_leaks=0",
        APP_URL: "https://example.com/",
      };
      const result = spawnSync(exe, [app], { encoding: "utf8", env });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(
        [
          "put=1",
          "get: Hello",
          "missing get: (null)",
          "exists=1 missing=1 dir=1 file=0",
          "appended: Title",
          "Hello",
          "World",
          "new: first",
          "size=17 modified=1",
          "copy=1 move=1 copy missing=0",
          "files: docs/.hidden docs/b.txt docs/readme.txt",
          "root files:",
          "allFiles: archive/old.log backup/a/readme.txt docs/.hidden docs/b.txt docs/readme.txt",
          "directories: archive backup docs empty logs",
          "allDirectories: archive backup backup/a docs empty empty/inner logs",
          `path: ${app}/storage/app/private/docs/b.txt`,
          "delete=1 again=1 dir=0",
          "deleteDirectory=1 missing=1 root=0",
          "traversal: Path traversal detected: ../escape.txt",
          "traversal deep: Path traversal detected: a/../../b",
          "corrupted: Corrupted path detected: a\tb",
          "size missing: Unable to retrieve the file_size for file at location: none.txt.",
          "url local: This driver does not support retrieving URLs.",
          "unknown disk: Disk [s3] does not have a configured driver.",
          "url: https://example.com/storage/avatars/1.png",
          `fake root: ${app}/storage/framework/testing/disks/public`,
          "fake url: https://example.com/storage/a.png",
          "assertMissing: ok",
          "assertExists: ok",
          "assertExists missing: Unable to find a file or directory at path [avatars/9.png].",
          "assertExistsWith: ok",
          "assertExistsWith wrong: File or directory [avatars/2.png] was found, but content [two] does not match [deux].",
          "assertMissing found: Found unexpected file or directory at path [avatars/2.png].",
          "assertCount: ok",
          "assertCount recursive: Expected [4] files at [avatars], but found [3].",
          "assertDirectoryEmpty: Directory [avatars] is not empty.",
          "assertDirectoryEmpty blank: ok",
          "",
        ].join("\n"),
      );
      expect(
        readFileSync(
          join(app, "storage", "app", "public", "avatars", "1.png"),
          "utf8",
        ),
      ).toBe("png");
      expect(existsSync(join(app, "escape.txt"))).toBe(false);

      const link = spawnSync(exe, [app, "artisan", "storage:link"], {
        encoding: "utf8",
        env,
      });
      expect(link.status).toBe(0);
      expect(link.stdout).toBe(
        "  INFO  The [public/storage] link has been connected to [storage/app/public].\n",
      );
      expect(lstatSync(join(app, "public", "storage")).isSymbolicLink()).toBe(
        true,
      );
      expect(readlinkSync(join(app, "public", "storage"))).toBe(
        "../storage/app/public",
      );
      expect(
        readFileSync(
          join(app, "public", "storage", "avatars", "1.png"),
          "utf8",
        ),
      ).toBe("png");
      expect(
        spawnSync(exe, [app, "artisan", "storage:link"], {
          encoding: "utf8",
          env,
        }).stdout,
      ).toBe("  ERROR  The [public/storage] link already exists.\n");
      expect(
        spawnSync(exe, [app, "artisan", "storage:link", "--force"], {
          encoding: "utf8",
          env,
        }).stdout,
      ).toContain("has been connected");
      expect(
        spawnSync(exe, [app, "artisan", "storage:unlink"], {
          encoding: "utf8",
          env,
        }).stdout,
      ).toBe("  INFO  The [public/storage] link has been deleted.\n");
      expect(existsSync(join(app, "public", "storage"))).toBe(false);
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  240_000,
);
