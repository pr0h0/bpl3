# bpl-cron

Five-field cron expressions as Laravel's scheduler reads them, following
dragonmantank/cron-expression 3.x. Times are Unix timestamps read in UTC.
The package has no native dependencies.

```bpl
import [CronExpression] from "bpl-cron";
import printf from "std/c.bpl";

frame main() ret int {
    # The third Tuesday of every month at 09:30.
    local cron: CronExpression = CronExpression.parse("30 9 * * TUE#3");
    local now: long = 1704067200;
    printf("next=%ld previous=%ld due=%d\n", cron.next(now), cron.previous(now), cast<int>(cron.matches(now)));
    printf("valid=%d\n", cast<int>(CronExpression.isValid("0 0 31W * *")));
    return 0;
}
```

The example prints:

```text
next=1705397400 previous=1702978200 due=0
valid=1
```

## Syntax

The fields are minute (0-59), hour (0-23), day of the month (1-31), month
(1-12 or `JAN`-`DEC`) and day of the week (0-7 or `SUN`-`SAT`, with both 0
and 7 meaning Sunday). Fields are separated by any whitespace.

- `*` matches every value. `a-b` is a range, `a,b` a list, and `*/n` or
  `a-b/n` a step.
- dragonmantank's step rules apply:
  - A step larger than the field's maximum picks one value. For example,
    `*/70` in the minute field is minute 10, from 70 % 60.
  - A step larger than its range picks the range's start.
  - A number before a step (`5/10`) is an error.
  - A name before a step (`MON/2`) is that value alone.
- A range whose start is past its end (`10-5`) is valid but never matches.
  In the day of the week, `7-n` reads as `0-n` and `n-0` reads as `n-7`.
- Day of the month:
  - `?` is the same as `*`.
  - `L` is the last day of the month.
  - `LW` is the month's last weekday, Monday to Friday.
  - `15W` is the weekday nearest the 15th. If the 15th falls on a weekend,
    the day before, the day after, two days before and two days after are
    tried in that order, staying in the same month.
  - `L` and `W` cannot appear in a list.
- Day of the week:
  - `?` is the same as `*`.
  - `5L` is the month's last Friday.
  - `2#3` is the third Tuesday, with the count from 1 to 5.
  - Both may appear in lists.
- When both day fields are restricted (neither is exactly `*` or `?`), a day
  that matches either one is due, as in cron(8). `*/1` counts as
  restricted.
- The aliases `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`,
  `@midnight` and `@hourly` work in any case.

## API

- `CronExpression.parse(expression)` returns the parsed expression or throws
  dragonmantank's messages:
  - `"<expression> is not a valid CRON expression"` for fewer than five
    fields, a `?` in the minute, hour or month field, or `?` in both day
    fields.
  - `"Invalid CRON field value <field> at position <n>"` for a bad field
    (positions count from 0).
  - `"6 is not a valid position"` for a sixth field.
- `CronExpression.isValid(expression)` reports whether it parses.
- `cron.matches(timestamp)` is `isDue`: whether the minute containing
  `timestamp` is due.
- `cron.next(timestamp)` returns the first due minute after the one that
  contains `timestamp` (`getNextRunDate`).
- `cron.previous(timestamp)` returns the last due minute before it
  (`getPreviousRunDate`).
- Both searches look up to ten years away and return -1 when nothing
  matches (dragonmantank throws "Impossible CRON expression").
- A `CronExpression` is plain data and needs no `destroy`.

## Differences from dragonmantank

dragonmantank gives some inputs results that look accidental. bpl-cron
handles those inputs as follows:

- `LW` is the month's last weekday. dragonmantank reads it as day 0 and
  matches an unrelated day.
- `31W` in a shorter month never matches. dragonmantank rolls it into the
  next month.
- `*W`, `*L`, ranges before `#` or `L`, extra slashes and signed or
  zero-padded steps are errors.
- Time zones and daylight-saving transitions are not handled: every time
  is UTC.
