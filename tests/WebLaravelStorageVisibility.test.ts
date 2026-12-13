import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { buildNative } from "./helpers/webPackages";

// Storage visibility on local disks: Flysystem's permissions for public
// and private files and directories, the public disk's visibility option,
// setVisibility/getVisibility, put with a visibility, and copies keeping
// it.
const probe = String.raw`import [Disk], [Storage] from "bpl-laravel/storage";
import printf, free from "std/c.bpl";

extern umask(mask: int) ret int;

frame show(disk: *Disk, path: string) {
    printf("%s %s\n", path, disk.getVisibility(path));
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) {
        return 2;
    }
    umask(18);
    local storage: Storage = Storage.fromEnvironment(argv[1]);
    local local_: *Disk = storage.disk("local");
    local publicDisk: *Disk = storage.disk("public");

    local_.put("notes/a.txt", "a");
    show(local_, "notes/a.txt");
    show(local_, "notes");
    local_.putWithVisibility("notes/secret.txt", "s", "private");
    show(local_, "notes/secret.txt");
    printf("set=%d\n", cast<int>(local_.setVisibility("notes/a.txt", "private")));
    show(local_, "notes/a.txt");
    local_.copy("notes/a.txt", "copies/a.txt");
    show(local_, "copies/a.txt");
    printf("missing=%d\n", cast<int>(local_.setVisibility("nope.txt", "public")));
    try {
        local_.getVisibility("nope.txt");
    } catch (message: string) {
        # storageFail throws a heap copy of its message; "Invalid
        # visibility" below is a literal (BUG-968).
        printf("%s\n", message);
        free(cast<*void>(message));
    }
    try {
        local_.setVisibility("notes/a.txt", "world");
    } catch (message: string) {
        printf("%s\n", message);
    }

    publicDisk.put("avatars/1.png", "png");
    show(publicDisk, "avatars/1.png");
    show(publicDisk, "avatars");
    publicDisk.setVisibility("avatars", "private");
    show(publicDisk, "avatars");
    local_.makeDirectory("reports/2026");
    show(local_, "reports/2026");
    local_.withDirectoryVisibility("public").makeDirectory("shared");
    show(local_, "shared");

    local fake: *Disk = storage.fake("public");
    fake.put("x.txt", "x");
    show(fake, "x.txt");
    storage.destroy();
    return 0;
}
`;

const expected = `notes/a.txt public
notes private
notes/secret.txt private
set=1
notes/a.txt private
copies/a.txt private
missing=0
Unable to retrieve the visibility for file at location: nope.txt.
Invalid visibility
avatars/1.png public
avatars public
avatars private
reports/2026 private
shared public
x.txt public
`;

test.skipIf(process.platform !== "linux")(
  "Laravel storage visibility on local disks",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-visibility-"));
    try {
      const exe = buildNative(probe, dir, ["--clang-flag=-fsanitize=address"]);
      const base = join(dir, "app");
      const run = spawnSync(exe, [base], {
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toBe(expected);
      const mode = (path: string) =>
        (statSync(join(base, path)).mode & 0o777).toString(8);
      expect(mode("storage/app/private/notes/a.txt")).toBe("600");
      expect(mode("storage/app/private/notes/secret.txt")).toBe("600");
      expect(mode("storage/app/private/notes")).toBe("700");
      expect(mode("storage/app/private/reports")).toBe("700");
      expect(mode("storage/app/private/shared")).toBe("755");
      expect(mode("storage/app/public/avatars/1.png")).toBe("644");
      expect(mode("storage/app/public/avatars")).toBe("700");
      expect(mode("storage/framework/testing/disks/public/x.txt")).toBe("644");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
