import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Prints one generated value per line: label=value.
const PROGRAM = String.raw`import [Faker] from "bpl-faker";
import printf from "std/c.bpl";

extern atol(text: string) ret long;

frame main(_argc: int, argv: *string) ret int {
    local faker: Faker = Faker.seeded(cast<ulong>(atol(argv[1])));
    loop (local i: int = 0; i < 20; i = i + 1) {
        printf("name=%s\n", faker.name());
        printf("email=%s\n", faker.email());
        printf("safeEmail=%s\n", faker.safeEmail());
        printf("userName=%s\n", faker.userName());
        printf("uuid=%s\n", faker.uuid());
        printf("phone=%s\n", faker.phoneNumber());
        printf("bothify=%s\n", faker.bothify("??-##"));
        printf("slug=%s\n", faker.slug(3));
        printf("sentence=%s\n", faker.sentence(4));
        printf("text=%s\n", faker.text(60));
        printf("date=%s\n", faker.date());
        printf("dateTime=%s\n", faker.dateTime());
        printf("element=%s\n", faker.randomElement("red,green,blue"));
        printf("between=%ld\n", faker.numberBetween(5, 9));
        printf("digits=%ld\n", faker.randomNumber(3));
    }
    loop (local i: int = 0; i < 3; i = i + 1) {
        printf("unique=%s\n", faker.unique().randomElement("a,b,c"));
    }
    try {
        faker.unique().randomElement("a,b,c");
    } catch (message: string) {
        printf("exhausted=%s\n", message);
    }
    faker.resetUnique();
    printf("afterReset=%d\n", cast<int>(faker.unique().randomElement("a") != nullptr));
    faker.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "bpl-faker is repeatable under a seed and keeps FakerPHP's formats",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-faker-"));
    try {
      const exe = buildNative(PROGRAM, dir, [
        "--clang-flag=-fsanitize=address",
      ]);
      const run = (seed: number): string[] => {
        const result = spawnSync(exe, [String(seed)], {
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0" },
        });
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        return result.stdout.trimEnd().split("\n");
      };
      const first = run(42);
      expect(run(42)).toEqual(first);
      expect(run(43)).not.toEqual(first);
      const formats: Record<string, RegExp> = {
        name: /^[A-Z][a-z]+ [A-Z][a-z]+$/,
        email: /^[a-z0-9._]+@(gmail|yahoo|hotmail)\.com$/,
        safeEmail: /^[a-z0-9._]+@example\.(com|net|org)$/,
        userName: /^[a-z0-9._]+$/,
        uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        phone: /^\d{3}-\d{3}-\d{4}$/,
        bothify: /^[a-z]{2}-\d{2}$/,
        slug: /^[a-z]+(-[a-z]+)*$/,
        sentence: /^[A-Z][a-z]*( [a-z]+)*\.$/,
        text: /^[A-Z].{0,59}$/,
        date: /^(19[7-9]\d|20\d\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/,
        dateTime: /^\d{4}-\d\d-\d\d (\d\d):\d\d:\d\d$/,
        element: /^(red|green|blue)$/,
        between: /^[5-9]$/,
        digits: /^\d{1,3}$/,
        unique: /^[abc]$/,
      };
      const uniques: string[] = [];
      for (const line of first) {
        const at = line.indexOf("=");
        const label = line.slice(0, at);
        const value = line.slice(at + 1);
        if (label === "unique") uniques.push(value);
        const format = formats[label];
        if (format) expect(value).toMatch(format);
      }
      expect([...uniques].sort()).toEqual(["a", "b", "c"]);
      expect(first.slice(-2)).toEqual([
        "exhausted=Maximum retries of 10000 reached without finding a unique value",
        "afterReset=1",
      ]);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
);
