# Five-field cron expressions as Laravel's scheduler reads them
# (dragonmantank/cron-expression 3.x): `*`, `?`, lists, ranges, steps,
# month and weekday names, 7 for Sunday, `L`, `LW` and `nW` in the day of
# the month, `nL` and `n#k` in the day of the week, and the `@daily`-style
# aliases. Times are Unix timestamps read in UTC.

import [Date] from "std/date.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";

export [CronExpression];

global CRON_MONTH_NAMES: string[12] = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
global CRON_DAY_NAMES: string[7] = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
global CRON_ALIASES: string[7] = ["@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly"];
global CRON_ALIAS_EXPRESSIONS: string[7] = ["0 0 1 1 *", "0 0 1 1 *", "0 0 1 * *", "0 0 * * 0", "0 0 * * *", "0 0 * * *", "0 * * * *"];

frame cronUpper(ch: char) ret char {
    if ((ch >= 'a') && (ch <= 'z')) {
        return ch - cast<char>(32);
    }
    return ch;
}

# PCRE's \s, which splits the fields.
frame cronSpace(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == '\x0B') || (ch == '\x0C');
}

# Whether text[start..end) is exactly `literal`.
frame cronIs(text: string, start: int, end: int, literal: string) ret bool {
    local i: int = 0;
    loop (((start + i) < end) && (literal[i] != 0)) {
        if (text[start + i] != literal[i]) {
            return false;
        }
        i = i + 1;
    }
    return ((start + i) == end) && (literal[i] == 0);
}

# The first `ch` in text[start..end), or -1.
frame cronFind(text: string, start: int, end: int, ch: char) ret int {
    loop (local i: int = start; i < end; i = i + 1) {
        if (text[i] == ch) {
            return i;
        }
    }
    return -1;
}

frame cronDigits(text: string, start: int, end: int) ret bool {
    if (start >= end) {
        return false;
    }
    loop (local i: int = start; i < end; i = i + 1) {
        if ((text[i] < '0') || (text[i] > '9')) {
            return false;
        }
    }
    return true;
}

# A number, or a month (position 3) or weekday (position 4) name in any
# case; -1 when text[start..end) is neither.
frame cronValue(text: string, start: int, end: int, position: int) ret int {
    if (cronDigits(text, start, end)) {
        local value: int = 0;
        loop (local i: int = start; i < end; i = i + 1) {
            if (value > 1000) {
                return -1;
            }
            value = (value * 10) + cast<int>(text[i] - '0');
        }
        return value;
    }
    if (((end - start) != 3) || ((position != 3) && (position != 4))) {
        return -1;
    }
    local count: int = 12;
    if (position == 4) {
        count = 7;
    }
    loop (local n: int = 0; n < count; n = n + 1) {
        local name: string = CRON_MONTH_NAMES[n];
        if (position == 4) {
            name = CRON_DAY_NAMES[n];
        }
        if ((cronUpper(text[start]) == name[0]) && (cronUpper(text[start + 1]) == name[1]) && (cronUpper(text[start + 2]) == name[2])) {
            if (position == 3) {
                return n + 1;
            }
            return n;
        }
    }
    return -1;
}

# A step as FILTER_VALIDATE_INT reads it, which must be positive: digits
# without a leading zero. -1 otherwise.
frame cronStep(text: string, start: int, end: int) ret int {
    if (!cronDigits(text, start, end) || (text[start] == '0')) {
        return -1;
    }
    return cronValue(text, start, end, 0);
}

frame cronLow(position: int) ret int {
    if ((position == 2) || (position == 3)) {
        return 1;
    }
    return 0;
}

frame cronHigh(position: int) ret int {
    if (position == 0) {
        return 59;
    }
    if (position == 1) {
        return 23;
    }
    if (position == 2) {
        return 31;
    }
    if (position == 3) {
        return 12;
    }
    return 7;
}

frame cronInvalid(text: string, start: int, end: int, position: int) {
    local message: StringBuilder = StringBuilder.new(64);
    message.append("Invalid CRON field value ");
    message.appendBytes(&text[start], cast<long>(end - start));
    message.append(" at position ");
    message.appendInt(position);
    local owned: String = String.new(message.toString());
    message.destroy();
    throw owned.data;
}

frame cronInvalidExpression(text: string) {
    local message: StringBuilder = StringBuilder.new(64);
    message.append(text);
    message.append(" is not a valid CRON expression");
    local owned: String = String.new(message.toString());
    message.destroy();
    throw owned.data;
}

# The weekday (0 = Sunday) of day `target` in the month where `day` falls
# on `weekday`.
frame cronWeekdayOf(target: int, day: int, weekday: int) ret int {
    return (((weekday + (target - day)) % 7) + 7) % 7;
}

frame cronIsWorkday(target: int, day: int, weekday: int) ret bool {
    local w: int = cronWeekdayOf(target, day, weekday);
    return (w >= 1) && (w <= 5);
}

# `nW`: day `target` when it is Monday to Friday, else the nearest such day
# of the same month, trying one day before, one after, two before and two
# after. -1 when `target` is past the end of the month.
frame cronNearestWorkday(target: int, day: int, weekday: int, daysInMonth: int) ret int {
    if (target > daysInMonth) {
        return -1;
    }
    if (cronIsWorkday(target, day, weekday)) {
        return target;
    }
    local offsets: int[4] = [-1, 1, -2, 2];
    loop (local i: int = 0; i < 4; i = i + 1) {
        local adjusted: int = target + offsets[i];
        if ((adjusted > 0) && (adjusted <= daysInMonth) && cronIsWorkday(adjusted, day, weekday)) {
            return adjusted;
        }
    }
    return -1;
}

# `LW`: the month's last Monday-to-Friday day.
frame cronLastWorkday(day: int, weekday: int, daysInMonth: int) ret int {
    local last: int = cronWeekdayOf(daysInMonth, day, weekday);
    if (last == 0) {
        return daysInMonth - 2;
    }
    if (last == 6) {
        return daysInMonth - 1;
    }
    return daysInMonth;
}

# A parsed expression. Each field is a bit set of its allowed values;
# weekday bit 0 is Sunday (7 is folded into it). The day-of-month and
# day-of-week specials are kept beside the bits.
struct CronExpression {
    minutes: ulong,
    hours: ulong,
    days: ulong,
    months: ulong,
    weekdays: ulong,
    # `L`, `LW` and `nW` (0 when absent) in the day of the month.
    lastDay: bool,
    lastWorkday: bool,
    nearestWorkday: int,
    # `nL` (bit n) and `n#k` (bit n * 8 + k) in the day of the week.
    lastWeekdays: ulong,
    nthWeekdays: ulong,
    # Whether the day fields are exactly `*` or `?`. When neither is, a day
    # matching either field is due.
    anyDay: bool,
    anyWeekday: bool,

    # Parses an expression or one of the aliases @yearly, @annually,
    # @monthly, @weekly, @daily, @midnight and @hourly (in any case). Throws
    # dragonmantank's messages: "<expression> is not a valid CRON
    # expression" for fewer than five fields or a `?` outside the day
    # fields, "Invalid CRON field value <field> at position <n>" for a bad
    # field and "6 is not a valid position" for a sixth field.
    frame parse(expression: string) ret CronExpression {
        if (expression == nullptr) {
            throw " is not a valid CRON expression";
        }
        local text: string = expression;
        loop (local a: int = 0; a < 7; a = a + 1) {
            local alias: string = CRON_ALIASES[a];
            local same: bool = true;
            local k: int = 0;
            loop (same && (alias[k] != 0)) {
                if ((text[k] == 0) || (cronUpper(text[k]) != cronUpper(alias[k]))) {
                    same = false;
                }
                k = k + 1;
            }
            if (same && (text[k] == 0)) {
                text = CRON_ALIAS_EXPRESSIONS[a];
                break;
            }
        }
        local starts: int[6];
        local ends: int[6];
        local count: int = 0;
        local i: int = 0;
        loop {
            loop ((text[i] != 0) && cronSpace(text[i])) {
                i = i + 1;
            }
            if (text[i] == 0) {
                break;
            }
            local start: int = i;
            loop ((text[i] != 0) && !cronSpace(text[i])) {
                i = i + 1;
            }
            if (count < 6) {
                starts[count] = start;
                ends[count] = i;
            }
            count = count + 1;
        }
        if (count < 5) {
            cronInvalidExpression(text);
        }
        if (cronIs(text, starts[0], ends[0], "?") || cronIs(text, starts[1], ends[1], "?") || cronIs(text, starts[3], ends[3], "?") || (cronIs(text, starts[2], ends[2], "?") && cronIs(text, starts[4], ends[4], "?"))) {
            cronInvalidExpression(text);
        }
        local cron: CronExpression = CronExpression { minutes: 0, hours: 0, days: 0, months: 0, weekdays: 0, lastDay: false, lastWorkday: false, nearestWorkday: 0, lastWeekdays: 0, nthWeekdays: 0, anyDay: false, anyWeekday: false };
        loop (local p: int = 0; p < 5; p = p + 1) {
            cron.parseField(text, starts[p], ends[p], p);
        }
        if (count > 5) {
            throw "6 is not a valid position";
        }
        return cron;
    }

    # Whether `expression` parses.
    frame isValid(expression: string) ret bool {
        try {
            CronExpression.parse(expression);
        } catch (_message: string) {
            return false;
        }
        return true;
    }

    frame parseField(this: *CronExpression, text: string, start: int, end: int, position: int) {
        local any: bool = cronIs(text, start, end, "*") || cronIs(text, start, end, "?");
        if ((position == 2) && (cronFind(text, start, end, ',') >= 0) && ((cronFind(text, start, end, 'W') >= 0) || (cronFind(text, start, end, 'L') >= 0))) {
            cronInvalid(text, start, end, position);
        }
        local itemStart: int = start;
        loop (local i: int = start; i <= end; i = i + 1) {
            if ((i == end) || (text[i] == ',')) {
                this.parseItem(text, itemStart, i, position, start, end);
                itemStart = i + 1;
            }
        }
        if (position == 2) {
            this.anyDay = any;
        } else if (position == 4) {
            this.anyWeekday = any;
        }
    }

    frame add(this: *CronExpression, position: int, value: int) {
        local bit: ulong = cast<ulong>(1) << cast<ulong>(value);
        if (position == 0) {
            this.minutes = this.minutes | bit;
        } else if (position == 1) {
            this.hours = this.hours | bit;
        } else if (position == 2) {
            this.days = this.days | bit;
        } else if (position == 3) {
            this.months = this.months | bit;
        } else {
            this.weekdays = this.weekdays | (cast<ulong>(1) << cast<ulong>(value % 7));
        }
    }

    # One list item in text[start..end); fieldStart..fieldEnd is the whole
    # field, for the error message.
    frame parseItem(this: *CronExpression, text: string, start: int, end: int, position: int, fieldStart: int, fieldEnd: int) {
        local low: int = cronLow(position);
        local high: int = cronHigh(position);
        if (cronIs(text, start, end, "*") || (((position == 2) || (position == 4)) && cronIs(text, start, end, "?"))) {
            loop (local v: int = low; v <= high; v = v + 1) {
                this.add(position, v);
            }
            return;
        }
        if ((position == 2) && ((end - start) >= 1)) {
            if (cronIs(text, start, end, "L")) {
                this.lastDay = true;
                return;
            }
            if (((end - start) >= 2) && (text[end - 1] == 'W')) {
                if (cronIs(text, start, end - 1, "L")) {
                    this.lastWorkday = true;
                    return;
                }
                local target: int = cronValue(text, start, end - 1, 2);
                if ((target < 1) || (target > 31)) {
                    cronInvalid(text, fieldStart, fieldEnd, position);
                }
                this.nearestWorkday = target;
                return;
            }
        }
        if (position == 4) {
            local hash: int = cronFind(text, start, end, '#');
            if (hash >= 0) {
                local weekday: int = cronValue(text, start, hash, 4);
                local nth: int = cronValue(text, hash + 1, end, 0);
                if ((weekday < 0) || (weekday > 7) || (nth < 1) || (nth > 5)) {
                    cronInvalid(text, fieldStart, fieldEnd, position);
                }
                this.nthWeekdays = this.nthWeekdays | (cast<ulong>(1) << cast<ulong>(((weekday % 7) * 8) + nth));
                return;
            }
            if (((end - start) >= 2) && (text[end - 1] == 'L')) {
                local weekday: int = cronValue(text, start, end - 1, 4);
                if ((weekday < 0) || (weekday > 7)) {
                    cronInvalid(text, fieldStart, fieldEnd, position);
                }
                this.lastWeekdays = this.lastWeekdays | (cast<ulong>(1) << cast<ulong>(weekday % 7));
                return;
            }
        }
        local slash: int = cronFind(text, start, end, '/');
        if (slash >= 0) {
            local step: int = cronStep(text, slash + 1, end);
            if ((step < 1) || (cronFind(text, slash + 1, end, '/') >= 0)) {
                cronInvalid(text, fieldStart, fieldEnd, position);
            }
            local first: int = low;
            local last: int = high;
            if (!cronIs(text, start, slash, "*")) {
                local dash: int = cronFind(text, start, slash, '-');
                if (dash >= 0) {
                    first = cronValue(text, start, dash, position);
                    last = cronValue(text, dash + 1, slash, position);
                    if ((cronFind(text, dash + 1, slash, '-') >= 0) || (first < low) || (first > high) || (last < low) || (last > high)) {
                        cronInvalid(text, fieldStart, fieldEnd, position);
                    }
                } else {
                    # dragonmantank rejects a number before the step ("5/10")
                    # and reads a name before it as that value alone.
                    first = cronValue(text, start, slash, position);
                    if (cronDigits(text, start, slash) || (first < low) || (first > high)) {
                        cronInvalid(text, fieldStart, fieldEnd, position);
                    }
                    last = first;
                }
            }
            if (first > last) {
                return;
            }
            # As AbstractField::isInIncrementsOfRanges: a step past the
            # field's top picks one value, and a step past the range picks
            # its start.
            if (step > high) {
                this.add(position, low + (step % ((high - low) + 1)));
            } else if (step > (last - first)) {
                this.add(position, first);
            } else {
                loop (local v: int = first; v <= last; v = v + step) {
                    this.add(position, v);
                }
            }
            return;
        }
        local dash: int = cronFind(text, start, end, '-');
        if (dash >= 0) {
            local first: int = cronValue(text, start, dash, position);
            local last: int = cronValue(text, dash + 1, end, position);
            if ((cronFind(text, dash + 1, end, '-') >= 0) || (first < low) || (first > high) || (last < low) || (last > high)) {
                cronInvalid(text, fieldStart, fieldEnd, position);
            }
            # DayOfWeekField reads 7-n as 0-n and n-0 as n-7.
            if (position == 4) {
                if (first == 7) {
                    first = 0;
                } else if (last == 0) {
                    last = 7;
                }
            }
            loop (local v: int = first; v <= last; v = v + 1) {
                this.add(position, v);
            }
            return;
        }
        local value: int = cronValue(text, start, end, position);
        if ((value < low) || (value > high)) {
            cronInvalid(text, fieldStart, fieldEnd, position);
        }
        this.add(position, value);
    }

    frame has(bits: ulong, value: int) ret bool {
        return (bits & (cast<ulong>(1) << cast<ulong>(value))) != cast<ulong>(0);
    }

    frame dayMatches(this: *CronExpression, date: *Date) ret bool {
        if (this.anyDay && this.anyWeekday) {
            return true;
        }
        local daysInMonth: int = date.daysInMonth();
        local weekday: int = date.dayOfWeek();
        local byDay: bool = CronExpression.has(this.days, date.day) || (this.lastDay && (date.day == daysInMonth)) || (this.lastWorkday && (date.day == cronLastWorkday(date.day, weekday, daysInMonth))) || ((this.nearestWorkday > 0) && (date.day == cronNearestWorkday(this.nearestWorkday, date.day, weekday, daysInMonth)));
        local byWeekday: bool = CronExpression.has(this.weekdays, weekday) || (CronExpression.has(this.lastWeekdays, weekday) && ((daysInMonth - date.day) < 7)) || CronExpression.has(this.nthWeekdays, (weekday * 8) + ((date.day - 1) / 7) + 1);
        if (this.anyDay) {
            return byWeekday;
        }
        if (this.anyWeekday) {
            return byDay;
        }
        return byDay || byWeekday;
    }

    # Whether the minute containing `timestamp` (UTC) is due (isDue).
    frame matches(this: *CronExpression, timestamp: long) ret bool {
        local seconds: long = timestamp % 86400;
        if (seconds < 0) {
            seconds = seconds + 86400;
        }
        local minute: int = cast<int>((seconds / 60) % 60);
        local hour: int = cast<int>(seconds / 3600);
        if (!CronExpression.has(this.minutes, minute) || !CronExpression.has(this.hours, hour)) {
            return false;
        }
        local date: Date = Date.fromTimestamp(timestamp);
        return CronExpression.has(this.months, date.month) && this.dayMatches(&date);
    }

    # The first due minute after the one containing `after`
    # (getNextRunDate), searching up to ten years ahead; -1 when none.
    frame next(this: *CronExpression, after: long) ret long {
        if ((this.minutes == cast<ulong>(0)) || (this.hours == cast<ulong>(0)) || (this.months == cast<ulong>(0))) {
            return -1;
        }
        local at: long = (cronFloorMinute(after)) + 60;
        local limit: long = after + (10 * 366 * 86400);
        loop (at <= limit) {
            local seconds: long = cronSecondsOfDay(at);
            local date: Date = Date.fromTimestamp(at);
            if (!CronExpression.has(this.months, date.month) || !this.dayMatches(&date)) {
                at = (at - seconds) + 86400;
                continue;
            }
            if (!CronExpression.has(this.hours, cast<int>(seconds / 3600))) {
                at = (at - (seconds % 3600)) + 3600;
                continue;
            }
            if (CronExpression.has(this.minutes, cast<int>((seconds / 60) % 60))) {
                return at;
            }
            at = at + 60;
        }
        return -1;
    }

    # The last due minute before the one containing `before`
    # (getPreviousRunDate), searching up to ten years back; -1 when none.
    frame previous(this: *CronExpression, before: long) ret long {
        if ((this.minutes == cast<ulong>(0)) || (this.hours == cast<ulong>(0)) || (this.months == cast<ulong>(0))) {
            return -1;
        }
        local at: long = cronFloorMinute(before) - 60;
        local limit: long = before - (10 * 366 * 86400);
        loop (at >= limit) {
            local seconds: long = cronSecondsOfDay(at);
            local date: Date = Date.fromTimestamp(at);
            if (!CronExpression.has(this.months, date.month) || !this.dayMatches(&date)) {
                at = (at - seconds) - 60;
                continue;
            }
            if (!CronExpression.has(this.hours, cast<int>(seconds / 3600))) {
                at = (at - (seconds % 3600)) - 60;
                continue;
            }
            if (CronExpression.has(this.minutes, cast<int>((seconds / 60) % 60))) {
                return at;
            }
            at = at - 60;
        }
        return -1;
    }
}

frame cronFloorMinute(timestamp: long) ret long {
    local rest: long = timestamp % 60;
    if (rest < 0) {
        rest = rest + 60;
    }
    return timestamp - rest;
}

frame cronSecondsOfDay(timestamp: long) ret long {
    local seconds: long = timestamp % 86400;
    if (seconds < 0) {
        seconds = seconds + 86400;
    }
    return seconds;
}
