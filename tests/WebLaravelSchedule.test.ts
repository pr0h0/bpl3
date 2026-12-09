import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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

// Monday 2026-12-07 00:00:00 UTC.
const monday = Date.UTC(2026, 11, 7) / 1000;

test.skipIf(skip)(
  "Laravel schedule runs due commands and callbacks with filters and locks",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-schedule-"));
    try {
      const exe = buildNative(
        String.raw`import [SQLite] from "bpl-sqlite";
import [Console] from "bpl-laravel";
import [Cache], [CacheLock] from "bpl-laravel/cache";
import [Schedule], [ScheduleCommands], [CronExpression] from "bpl-laravel/schedule";
import [Env] from "std/env.bpl";
import atoi, printf from "std/c.bpl";

extern atol(text: string) ret long;

global fixedNow: long = 0;
global ticks: int = 0;

frame clock() ret long {
    return fixedNow;
}

frame greet(argc: int, argv: *string) ret int {
    if (argc != 1) {
        return 2;
    }
    printf("hello %s\n", argv[0]);
    return 0;
}

frame fails(_argc: int, _argv: *string) ret int {
    return 3;
}

frame tick() {
    ticks += 1;
    printf("tick %d\n", ticks);
}

frame boom() {
    throw "boom";
}

frame never() ret bool {
    return false;
}

frame always() ret bool {
    return true;
}

frame reportFailure() {
    printf("failure hook\n");
}

frame beforeHook() {
    printf("before hook\n");
}

frame next(expression: string, after: long) {
    local cron: CronExpression = CronExpression.parse(expression);
    printf("%s -> %ld\n", expression, cron.next(after));
}

frame cronCheck(_argc: int, _argv: *string) ret int {
    next("*/15 * * * *", fixedNow);
    next("0 9 * * MON-FRI", fixedNow);
    next("30 2 L * *", fixedNow);
    next("0 0 1 1 *", fixedNow);
    next("0 0 13 * 5", fixedNow);
    next("0 0 29 2 *", fixedNow);
    local bad: string[5] = ["* * * *", "60 * * * *", "* * * * 8", "*/0 * * * *", "1-x * * * *"];
    loop (local i: int = 0; i < 5; i = i + 1) {
        try {
            CronExpression.parse(bad[i]);
            printf("accepted %s\n", bad[i]);
        } catch (message: string) {
            printf("%s\n", message);
        }
    }
    return 0;
}

frame main(argc: int, argv: *string) ret int {
    fixedNow = atol(Env.getOr("NOW", "0"));
    local db: SQLite = SQLite.open(":memory:");
    Cache.install(&db);
    local cache: Cache = Cache.database(&db, "");
    if (Env.get("HOLD_LOCK") != nullptr) {
        local held: CacheLock = cache.lock("framework/schedule-* * * * * locked", 600);
        held.get();
        held.destroy();
    }
    local schedule: Schedule = Schedule.new();
    schedule.useClock(clock);
    schedule.useCache(&cache);
    schedule.command("greet world").daily();
    schedule.call(tick).everyFiveMinutes().name("tick").before(beforeHook);
    schedule.call(boom).hourly().name("boom").onFailure(reportFailure);
    schedule.command("greet skipped").everyMinute().when(never);
    schedule.command("greet always").everyMinute().when(always).skip(never).weekdays().between("23:00", "1:00");
    schedule.call(tick).everyMinute().environments("staging, production").name("production only");
    schedule.call(tick).everyMinute().withoutOverlapping(10).name("locked");
    schedule.command("fails").weeklyOn(1, "8:15");
    schedule.command("greet \"two words\"").monthlyOn(7, "0:00").name("quoted");

    local console: Console = Console.new("fixture");
    console.register("greet", "Greets", greet);
    console.register("fails", "Fails", fails);
    console.register("cron:check", "Checks cron", cronCheck);
    local commands: ScheduleCommands = ScheduleCommands.new(&schedule);
    commands.register(&console);
    local code: int = console.run(argc, argv);
    console.destroy();
    schedule.destroy();
    cache.destroy();
    db.close();
    return code;
}
`,
        out,
        ["--clang-flag=-l:libsqlite3.so.0"],
      );
      const run = (
        args: string[],
        now: number,
        env: Record<string, string> = {},
      ) => {
        const result = spawnSync(exe, args, {
          encoding: "utf8",
          timeout: 10_000,
          env: { ...process.env, APP_ENV: "local", NOW: String(now), ...env },
        });
        return { code: result.status, out: result.stdout + result.stderr };
      };
      expect(run(["schedule:run"], monday)).toEqual({
        code: 1,
        out: `  2026-12-07 00:00:00 Running [fixture greet world]
hello world
  DONE
  2026-12-07 00:00:00 Running [tick]
before hook
tick 1
  DONE
  2026-12-07 00:00:00 Running [boom]
boom
  FAIL
failure hook
  2026-12-07 00:00:00 Running [fixture greet always]
hello always
  DONE
  2026-12-07 00:00:00 Running [locked]
tick 2
  DONE
  2026-12-07 00:00:00 Running [quoted]
hello two words
  DONE
`,
      });
      expect(run(["schedule:list"], monday).out).toBe(
        `  0 0 * * *    fixture greet world  Next Due: 2026-12-08 00:00:00 UTC
  */5 * * * *  tick  Next Due: 2026-12-07 00:05:00 UTC
  0 * * * *    boom  Next Due: 2026-12-07 01:00:00 UTC
  * * * * *    fixture greet skipped  Next Due: 2026-12-07 00:01:00 UTC
  * * * * 1-5  fixture greet always  Next Due: 2026-12-07 00:01:00 UTC
  * * * * *    production only  Next Due: 2026-12-07 00:01:00 UTC
  * * * * *    locked  Next Due: 2026-12-07 00:01:00 UTC
  15 8 * * 1   fixture fails  Next Due: 2026-12-07 08:15:00 UTC
  0 0 7 * *    quoted  Next Due: 2027-01-07 00:00:00 UTC
`,
      );
      // Outside the 23:00-1:00 window only every-minute tasks run.
      expect(run(["schedule:run"], monday + 2 * 3600 + 60).out).toBe(
        `  2026-12-07 02:01:00 Running [locked]
tick 1
  DONE
`,
      );
      expect(
        run(["schedule:run"], monday + 2 * 3600 + 120, { HOLD_LOCK: "1" }),
      ).toEqual({
        code: 0,
        out: "  Skipping [locked], as command already running.\n",
      });
      expect(
        run(["schedule:run"], monday + 2 * 3600 + 120, {
          APP_ENV: "production",
        }).out,
      ).toContain("Running [production only]");
      // A failing command reports FAIL and a non-zero exit.
      expect(run(["schedule:run"], monday + 8 * 3600 + 15 * 60)).toEqual({
        code: 1,
        out: `  2026-12-07 08:15:00 Running [tick]
before hook
tick 1
  DONE
  2026-12-07 08:15:00 Running [locked]
tick 2
  DONE
  2026-12-07 08:15:00 Running [fixture fails]
  FAIL
`,
      });
      // Saturday: weekdays() excludes "greet always" and nothing else is due
      // outside every-minute tasks; with the lock held nothing runs.
      expect(
        run(["schedule:run"], monday + 5 * 86400 + 3 * 3600 + 60, {
          HOLD_LOCK: "1",
        }).out,
      ).toBe("  Skipping [locked], as command already running.\n");
      expect(run(["schedule:test", "--name=quoted"], monday).out).toBe(
        "  2026-12-07 00:00:00 Running [quoted]\nhello two words\n  DONE\n",
      );
      expect(run(["schedule:test"], monday).code).toBe(2);
      expect(run(["schedule:test", "--name=nope"], monday)).toEqual({
        code: 1,
        out: "No matching scheduled command found.\n",
      });
      expect(run(["schedule:run", "extra"], monday).code).toBe(2);
      expect(run(["cron:check"], monday).out).toBe(
        [
          `*/15 * * * * -> ${monday + 15 * 60}`,
          `0 9 * * MON-FRI -> ${monday + 9 * 3600}`,
          `30 2 L * * -> ${Date.UTC(2026, 11, 31, 2, 30) / 1000}`,
          `0 0 1 1 * -> ${Date.UTC(2027, 0, 1) / 1000}`,
          // Day of month and weekday both restricted: either matches.
          `0 0 13 * 5 -> ${Date.UTC(2026, 11, 11) / 1000}`,
          `0 0 29 2 * -> ${Date.UTC(2028, 1, 29) / 1000}`,
          "Invalid CRON expression: expected five fields",
          "Invalid CRON field value 60 at position 0",
          "Invalid CRON field value 8 at position 4",
          "Invalid CRON field value */0 at position 0",
          "Invalid CRON field value 1-x at position 0",
          "",
        ].join("\n"),
      );
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  90_000,
);
