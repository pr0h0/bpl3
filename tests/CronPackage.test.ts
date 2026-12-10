import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// 2024-01-01 00:00:30 UTC, a Monday.
const START = 1704067230;

// argv: a timestamp, then expressions. Prints next and previous run times
// for each, or the parse error.
const PROGRAM = String.raw`import [CronExpression] from "bpl-cron";
import printf from "std/c.bpl";

extern atol(text: string) ret long;

frame main(argc: int, argv: *string) ret int {
    local now: long = atol(argv[1]);
    loop (local i: int = 2; i < argc; i = i + 1) {
        try {
            local cron: CronExpression = CronExpression.parse(argv[i]);
            printf("%s | %ld %ld %d\n", argv[i], cron.next(now), cron.previous(now), cast<int>(cron.matches(now)));
        } catch (message: string) {
            printf("%s | %s\n", argv[i], message);
        }
    }
    printf("valid %d %d\n", cast<int>(CronExpression.isValid("@weekly")), cast<int>(CronExpression.isValid("* * *")));
    return 0;
}
`;

function run(now: number, expressions: string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "bpl-cron-package-"));
  try {
    const exe = buildNative(PROGRAM, dir, ["--clang-flag=-fsanitize=address"]);
    const result = spawnSync(exe, [String(now), ...expressions], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0" },
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return result.stdout.trimEnd().split("\n");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

// Only the next run time of each line.
function nextOf(line: string | undefined): string {
  return (line ?? "").split(" | ")[1]?.split(" ")[0] ?? "";
}

test.skipIf(skip)(
  "bpl-cron reads Laravel's cron syntax as dragonmantank does",
  () => {
    const cases: [string, number][] = [
      ["* * * * *", 1704067260],
      ["@daily", 1704153600],
      ["@HOURLY", 1704070800],
      ["0 0 LW * *", 1706659200],
      ["0 0 15W * *", 1705276800],
      // Saturday the 6th: the Friday before.
      ["0 0 6W * *", 1704412800],
      // Sunday the 7th: the Saturday before is skipped for Monday.
      ["0 0 7W * *", 1704672000],
      ["0 0 * * 5L", 1706227200],
      ["0 0 * * 2#3", 1705363200],
      ["0 0 * * SUN#1", 1704585600],
      // January and February 2024 have four Sundays; March has five.
      ["0 0 * * 0#5", 1711843200],
      // Both day fields restricted: either matches, even "*/1".
      ["0 0 */1 * 1", 1704153600],
      ["0 0 * * 1", 1704672000],
      ["0 0 ? * 1", 1704672000],
      // A step past the field's top picks one value (70 % 60).
      ["*/70 * * * *", 1704067800],
      // A step past the range picks its start.
      ["40-45/10 * * * *", 1704069600],
      ["0 0 * * 5-0", 1704412800],
      ["0 0 * * 7-2", 1704153600],
      ["0 0 * * mon/2", 1704672000],
      ["0 0 * JAN-MAR 1,3", 1704240000],
      // Valid, but the range is empty: never due.
      ["10-5 * * * *", -1],
    ];
    const lines = run(
      START,
      cases.map(([expression]) => expression),
    );
    expect(lines.slice(0, cases.length).map(nextOf)).toEqual(
      cases.map(([, next]) => String(next)),
    );
    expect(lines.slice(cases.length)).toEqual(["valid 1 0"]);
  },
);

test.skipIf(skip)(
  "bpl-cron finds previous runs, checks due minutes and handles month ends",
  () => {
    const lines = run(START, ["*/15 * * * *", "0 0 1 1 *", "0 0 * * *"]);
    expect(lines.slice(0, 3)).toEqual([
      "*/15 * * * * | 1704068100 1704066300 1",
      "0 0 1 1 * | 1735689600 1672531200 1",
      "0 0 * * * | 1704153600 1703980800 1",
    ]);
    // From 2024-05-31: 1W skips Saturday 1 June and Sunday 2 June. LW in
    // March 2024 (the 31st is a Sunday) is Friday the 29th.
    const june = run(1717113630, ["0 0 1W * *"]);
    expect(nextOf(june[0])).toBe("1717372800");
    const march = run(1709251230, ["0 0 LW * *"]);
    expect(nextOf(march[0])).toBe("1711670400");
  },
);

test.skipIf(skip)("bpl-cron reports dragonmantank's errors", () => {
  const bad = [
    "* * * *",
    "? * * * *",
    "* * ? * ?",
    "* * * * * *",
    "60 * * * *",
    "5/10 * * * *",
    "*/0 * * * *",
    "*/05 * * * *",
    "* * 1,L * *",
    "* * 1,15W * *",
    "* * * * 1#6",
    "* * * * 8L",
    "1-x * * * *",
    "1-2-3 * * * *",
    "* * * 13 *",
    "* * 0 * *",
  ];
  expect(run(START, bad).slice(0, bad.length)).toEqual([
    "* * * * | * * * * is not a valid CRON expression",
    "? * * * * | ? * * * * is not a valid CRON expression",
    "* * ? * ? | * * ? * ? is not a valid CRON expression",
    "* * * * * * | 6 is not a valid position",
    "60 * * * * | Invalid CRON field value 60 at position 0",
    "5/10 * * * * | Invalid CRON field value 5/10 at position 0",
    "*/0 * * * * | Invalid CRON field value */0 at position 0",
    "*/05 * * * * | Invalid CRON field value */05 at position 0",
    "* * 1,L * * | Invalid CRON field value 1,L at position 2",
    "* * 1,15W * * | Invalid CRON field value 1,15W at position 2",
    "* * * * 1#6 | Invalid CRON field value 1#6 at position 4",
    "* * * * 8L | Invalid CRON field value 8L at position 4",
    "1-x * * * * | Invalid CRON field value 1-x at position 0",
    "1-2-3 * * * * | Invalid CRON field value 1-2-3 at position 0",
    "* * * 13 * | Invalid CRON field value 13 at position 3",
    "* * 0 * * | Invalid CRON field value 0 at position 2",
  ]);
});
