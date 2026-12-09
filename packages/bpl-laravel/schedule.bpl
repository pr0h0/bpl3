import [Console] from "./src/console.bpl";
import [Environment] from "./src/environment.bpl";
import [Cache], [CacheLock] from "./cache.bpl";
import [Array] from "std/array.bpl";
import [Date], [DateTime] from "std/date.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, printf, strcmp, strlen, strncmp from "std/c.bpl";

extern time(ptr: *long) ret long;
extern usleep(microseconds: uint) ret int;
extern fflush(stream: *void) ret int;

export [CronExpression];
export [ScheduledEvent];
export [Schedule];
export [ScheduleCommands];

frame scheduleSystemClock() ret long {
    return time(nullptr);
}

frame noScheduledCallback() {
}

# ---------------------------------------------------------------------------
# Cron expressions
# ---------------------------------------------------------------------------

global CRON_MONTH_NAMES: string[12] = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
global CRON_DAY_NAMES: string[7] = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

frame cronUpper(ch: char) ret char {
    if ((ch >= 'a') && (ch <= 'z')) {
        return ch - cast<char>(32);
    }
    return ch;
}

# Reads a number or a month/day name at `text[*index]`; -1 when neither.
frame cronValue(text: string, index: *int, position: int) ret int {
    local i: int = index[0];
    if ((text[i] >= '0') && (text[i] <= '9')) {
        local value: int = 0;
        loop ((text[i] >= '0') && (text[i] <= '9')) {
            if (value > 1000) {
                return -1;
            }
            value = (value * 10) + cast<int>(text[i] - '0');
            i = i + 1;
        }
        index[0] = i;
        return value;
    }
    if ((position != 3) && (position != 4)) {
        return -1;
    }
    loop (local n: int = 0; n < 12; n = n + 1) {
        if ((position == 4) && (n >= 7)) {
            return -1;
        }
        local name: string = CRON_MONTH_NAMES[n];
        if (position == 4) {
            name = CRON_DAY_NAMES[n];
        }
        if ((cronUpper(text[i]) == name[0]) && (cronUpper(text[i + 1]) == name[1]) && (cronUpper(text[i + 2]) == name[2])) {
            index[0] = i + 3;
            if (position == 3) {
                return n + 1;
            }
            return n;
        }
    }
    return -1;
}

frame cronInvalid(field: string, position: int) {
    local message: StringBuilder = StringBuilder.new(64);
    message.append("Invalid CRON field value ");
    message.append(field);
    message.append(" at position ");
    message.appendInt(position);
    local text: String = String.new(message.toString());
    message.destroy();
    throw text.data;
}

# A five-field cron expression (minute, hour, day of month, month, day of
# week) as dragonmantank/cron-expression reads it: `*`, lists, ranges,
# steps, month and weekday names, `?`, 7 for Sunday, and `L` for the last
# day of the month. When both day fields are restricted, either may match.
struct CronExpression {
    minutes: ulong,
    hours: ulong,
    days: ulong,
    months: ulong,
    weekdays: ulong,
    lastDay: bool,
    anyDay: bool,
    anyWeekday: bool,

    frame parse(expression: string) ret CronExpression {
        if (expression == nullptr) {
            throw "Invalid CRON expression";
        }
        local cron: CronExpression = CronExpression { minutes: 0, hours: 0, days: 0, months: 0, weekdays: 0, lastDay: false, anyDay: false, anyWeekday: false };
        local field: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &field;
        defer owner.destroy();
        local position: int = 0;
        local i: int = 0;
        loop {
            loop (expression[i] == ' ') {
                i = i + 1;
            }
            if (expression[i] == 0) {
                break;
            }
            field.clear();
            loop ((expression[i] != 0) && (expression[i] != ' ')) {
                field.appendChar(expression[i]);
                i = i + 1;
            }
            if (position >= 5) {
                throw "Invalid CRON expression: expected five fields";
            }
            cron.parseField(field.toString(), position);
            position = position + 1;
        }
        if (position != 5) {
            throw "Invalid CRON expression: expected five fields";
        }
        return cron;
    }

    frame parseField(this: *CronExpression, field: string, position: int) {
        local low: int = 0;
        local high: int = 59;
        if (position == 1) {
            high = 23;
        } else if (position == 2) {
            low = 1;
            high = 31;
        } else if (position == 3) {
            low = 1;
            high = 12;
        } else if (position == 4) {
            high = 7;
        }
        local bits: ulong = 0;
        local i: int = 0;
        local wildcard: bool = false;
        loop {
            local first: int = low;
            local last: int = high;
            local step: int = 1;
            local star: bool = false;
            if ((field[i] == '*') || (field[i] == '?')) {
                star = true;
                i = i + 1;
            } else if ((position == 2) && (field[i] == 'L')) {
                this.lastDay = true;
                i = i + 1;
                first = -1;
            } else {
                first = cronValue(field, &i, position);
                if ((first < low) || (first > high)) {
                    cronInvalid(field, position);
                }
                last = first;
                if (field[i] == '-') {
                    i = i + 1;
                    last = cronValue(field, &i, position);
                    if ((last < first) || (last > high)) {
                        cronInvalid(field, position);
                    }
                }
            }
            if ((field[i] == '/') && (first >= 0)) {
                i = i + 1;
                step = cronValue(field, &i, 0);
                if (step < 1) {
                    cronInvalid(field, position);
                }
                if (!star && (last == first)) {
                    last = high;
                }
            }
            if (star && (step == 1)) {
                wildcard = true;
            }
            if (first >= 0) {
                loop (local value: int = first; value <= last; value = value + step) {
                    local bit: int = value;
                    if ((position == 4) && (value == 7)) {
                        bit = 0;
                    }
                    bits = bits | (cast<ulong>(1) << cast<ulong>(bit));
                }
            }
            if (field[i] == 0) {
                break;
            }
            if (field[i] != ',') {
                cronInvalid(field, position);
            }
            i = i + 1;
        }
        if (position == 0) {
            this.minutes = bits;
        } else if (position == 1) {
            this.hours = bits;
        } else if (position == 2) {
            this.days = bits;
            this.anyDay = wildcard;
        } else if (position == 3) {
            this.months = bits;
        } else {
            this.weekdays = bits;
            this.anyWeekday = wildcard;
        }
    }

    frame has(bits: ulong, value: int) ret bool {
        return (bits & (cast<ulong>(1) << cast<ulong>(value))) != cast<ulong>(0);
    }

    frame dayMatches(this: *CronExpression, date: *Date) ret bool {
        local byDay: bool = CronExpression.has(this.days, date.day) || (this.lastDay && (date.day == date.daysInMonth()));
        local byWeekday: bool = CronExpression.has(this.weekdays, date.dayOfWeek());
        if (this.anyDay && this.anyWeekday) {
            return true;
        }
        if (this.anyDay) {
            return byWeekday;
        }
        if (this.anyWeekday) {
            return byDay;
        }
        return byDay || byWeekday;
    }

    # Whether the minute containing `timestamp` (UTC) is due.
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

    # The first due minute after the one containing `after`, searching up to
    # five years ahead; -1 when there is none.
    frame next(this: *CronExpression, after: long) ret long {
        local at: long = ((after / 60) + 1) * 60;
        local limit: long = after + (5 * 366 * 86400);
        loop (at <= limit) {
            local date: Date = Date.fromTimestamp(at);
            local seconds: long = at % 86400;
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
}

# ---------------------------------------------------------------------------
# Scheduled events
# ---------------------------------------------------------------------------

global EVENT_BEFORE: int = 0;
global EVENT_AFTER: int = 1;
global EVENT_SUCCESS: int = 2;
global EVENT_FAILURE: int = 3;

struct EventFilter {
    check: Lambda<bool>(),
    reject: bool,
}

struct EventHook {
    run: Lambda<void>(),
    moment: int,
}

# Parses "H" or "H:MM" into minutes after midnight.
frame scheduleTime(text: string) ret int {
    if (text == nullptr) {
        throw "Invalid schedule time";
    }
    local hour: int = 0;
    local minute: int = 0;
    local i: int = 0;
    local digits: int = 0;
    loop ((text[i] >= '0') && (text[i] <= '9')) {
        hour = (hour * 10) + cast<int>(text[i] - '0');
        i = i + 1;
        digits = digits + 1;
    }
    if ((digits == 0) || (digits > 2) || (hour > 23)) {
        throw "Invalid schedule time";
    }
    if (text[i] == ':') {
        i = i + 1;
        digits = 0;
        loop ((text[i] >= '0') && (text[i] <= '9')) {
            minute = (minute * 10) + cast<int>(text[i] - '0');
            i = i + 1;
            digits = digits + 1;
        }
        if ((digits == 0) || (digits > 2) || (minute > 59)) {
            throw "Invalid schedule time";
        }
    }
    if (text[i] != 0) {
        throw "Invalid schedule time";
    }
    return (hour * 60) + minute;
}

# A command or callback on the schedule, as Illuminate\Console\Scheduling\
# Event. The frequency methods edit its cron expression the way Laravel's
# ManagesFrequencies does, so they combine: `weekdays().hourly()`.
struct ScheduledEvent {
    command: String,
    callback: Lambda<void>(),
    isCallback: bool,
    fields: Array<String>,
    label: String,
    allowedEnvironments: String,
    filters: Array<EventFilter>,
    hooks: Array<EventHook>,
    windowStart: int,
    windowEnd: int,
    windowMode: int,
    overlapMinutes: long,
    exitCode: int,

    frame create(command: string, callback: Lambda<void>(), isCallback: bool) ret *ScheduledEvent {
        local event: *ScheduledEvent = cast<*ScheduledEvent>(malloc(sizeof(ScheduledEvent)));
        if (event == nullptr) {
            throw "Out of memory";
        }
        event[0] = ScheduledEvent { command: String.new(command), callback: callback, isCallback: isCallback, fields: Array<String>.new(5), label: String.new(nullptr), allowedEnvironments: String.new(nullptr), filters: Array<EventFilter>.new(0), hooks: Array<EventHook>.new(0), windowStart: 0, windowEnd: 0, windowMode: 0, overlapMinutes: 0, exitCode: 0 };
        loop (local i: int = 0; i < 5; i = i + 1) {
            event.fields.push(String.new("*"));
        }
        return event;
    }

    frame destroy(this: *ScheduledEvent) {
        this.command.destroy();
        loop (local i: int = 0; i < this.fields.len(); i = i + 1) {
            this.fields.getRef(i).destroy();
        }
        this.fields.destroy();
        this.label.destroy();
        this.allowedEnvironments.destroy();
        this.filters.destroy();
        this.hooks.destroy();
    }

    # The cron expression; the caller destroys the String.
    frame expression(this: *ScheduledEvent) ret String {
        local out: StringBuilder = StringBuilder.new(32);
        loop (local i: int = 0; i < 5; i = i + 1) {
            if (i > 0) {
                out.appendChar(' ');
            }
            out.append(this.fields.getRef(i).data);
        }
        local text: String = String.new(out.toString());
        out.destroy();
        return text;
    }

    # What schedule:list and schedule:run show: the name, the command with
    # the console program, or "Callback".
    frame summary(this: *ScheduledEvent, program: string, out: *StringBuilder) {
        if (this.label.data != nullptr) {
            out.append(this.label.data);
        } else if (this.isCallback) {
            out.append("Callback");
        } else {
            out.append(program);
            out.appendChar(' ');
            out.append(this.command.data);
        }
    }

    frame splice(this: *ScheduledEvent, position: int, value: string) ret *ScheduledEvent {
        local field: *String = this.fields.getRef(position - 1);
        field.destroy();
        field[0] = String.new(value);
        return this;
    }

    frame spliceInt(this: *ScheduledEvent, position: int, value: int) ret *ScheduledEvent {
        local text: StringBuilder = StringBuilder.new(8);
        text.appendInt(value);
        this.splice(position, text.toString());
        text.destroy();
        return this;
    }

    # Replaces the whole expression, as cron('* * * * *'). It is validated.
    frame cron(this: *ScheduledEvent, expression: string) ret *ScheduledEvent {
        CronExpression.parse(expression);
        local field: StringBuilder = StringBuilder.new(16);
        local owner: *StringBuilder = &field;
        defer owner.destroy();
        local position: int = 1;
        local i: int = 0;
        loop (position <= 5) {
            loop (expression[i] == ' ') {
                i = i + 1;
            }
            field.clear();
            loop ((expression[i] != 0) && (expression[i] != ' ')) {
                field.appendChar(expression[i]);
                i = i + 1;
            }
            this.splice(position, field.toString());
            position = position + 1;
        }
        return this;
    }

    frame everyMinute(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.splice(1, "*");
    }

    frame everyTwoMinutes(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.splice(1, "*/2");
    }

    frame everyThreeMinutes(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.splice(1, "*/3");
    }

    frame everyFourMinutes(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.splice(1, "*/4");
    }

    frame everyFiveMinutes(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.splice(1, "*/5");
    }

    frame everyTenMinutes(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.splice(1, "*/10");
    }

    frame everyFifteenMinutes(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.splice(1, "*/15");
    }

    frame everyThirtyMinutes(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.splice(1, "0,30");
    }

    frame hourly(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.splice(1, "0");
    }

    frame hourlyAt(this: *ScheduledEvent, minute: int) ret *ScheduledEvent {
        if ((minute < 0) || (minute > 59)) {
            throw "Invalid schedule minute";
        }
        return this.spliceInt(1, minute);
    }

    frame hourBased(this: *ScheduledEvent, minute: int, hours: string) ret *ScheduledEvent {
        return this.hourlyAt(minute).splice(2, hours);
    }

    frame everyOddHour(this: *ScheduledEvent, minute: int) ret *ScheduledEvent {
        return this.hourBased(minute, "1-23/2");
    }

    frame everyTwoHours(this: *ScheduledEvent, minute: int) ret *ScheduledEvent {
        return this.hourBased(minute, "*/2");
    }

    frame everyThreeHours(this: *ScheduledEvent, minute: int) ret *ScheduledEvent {
        return this.hourBased(minute, "*/3");
    }

    frame everyFourHours(this: *ScheduledEvent, minute: int) ret *ScheduledEvent {
        return this.hourBased(minute, "*/4");
    }

    frame everySixHours(this: *ScheduledEvent, minute: int) ret *ScheduledEvent {
        return this.hourBased(minute, "*/6");
    }

    frame daily(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.hourBased(0, "0");
    }

    # Daily at "H:MM", as dailyAt('13:00').
    frame dailyAt(this: *ScheduledEvent, at: string) ret *ScheduledEvent {
        local minutes: int = scheduleTime(at);
        this.spliceInt(2, minutes / 60);
        return this.spliceInt(1, minutes % 60);
    }

    frame twiceDaily(this: *ScheduledEvent, first: int, second: int) ret *ScheduledEvent {
        return this.twiceDailyAt(first, second, 0);
    }

    frame twiceDailyAt(this: *ScheduledEvent, first: int, second: int, minute: int) ret *ScheduledEvent {
        if ((first < 0) || (first > 23) || (second < 0) || (second > 23)) {
            throw "Invalid schedule hour";
        }
        local hours: StringBuilder = StringBuilder.new(8);
        hours.appendInt(first);
        hours.appendChar(',');
        hours.appendInt(second);
        this.hourBased(minute, hours.toString());
        hours.destroy();
        return this;
    }

    # Restricts the days of the week, as days([1, 3]) with "1,3".
    frame days(this: *ScheduledEvent, days: string) ret *ScheduledEvent {
        return this.splice(5, days);
    }

    frame weekdays(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.days("1-5");
    }

    frame weekends(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.days("6,0");
    }

    frame sundays(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.days("0");
    }

    frame mondays(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.days("1");
    }

    frame tuesdays(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.days("2");
    }

    frame wednesdays(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.days("3");
    }

    frame thursdays(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.days("4");
    }

    frame fridays(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.days("5");
    }

    frame saturdays(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.days("6");
    }

    frame weekly(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.hourBased(0, "0").splice(5, "0");
    }

    # Weekly on `day` (0 is Sunday) at "H:MM".
    frame weeklyOn(this: *ScheduledEvent, day: int, at: string) ret *ScheduledEvent {
        if ((day < 0) || (day > 7)) {
            throw "Invalid schedule day";
        }
        return this.dailyAt(at).spliceInt(5, day);
    }

    frame monthly(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.hourBased(0, "0").splice(3, "1");
    }

    frame monthlyOn(this: *ScheduledEvent, day: int, at: string) ret *ScheduledEvent {
        if ((day < 1) || (day > 31)) {
            throw "Invalid schedule day";
        }
        return this.dailyAt(at).spliceInt(3, day);
    }

    frame twiceMonthly(this: *ScheduledEvent, first: int, second: int, at: string) ret *ScheduledEvent {
        if ((first < 1) || (first > 31) || (second < 1) || (second > 31)) {
            throw "Invalid schedule day";
        }
        local days: StringBuilder = StringBuilder.new(8);
        days.appendInt(first);
        days.appendChar(',');
        days.appendInt(second);
        this.dailyAt(at).splice(3, days.toString());
        days.destroy();
        return this;
    }

    frame lastDayOfMonth(this: *ScheduledEvent, at: string) ret *ScheduledEvent {
        return this.dailyAt(at).splice(3, "L");
    }

    frame quarterly(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.hourBased(0, "0").splice(3, "1").splice(4, "1-12/3");
    }

    frame quarterlyOn(this: *ScheduledEvent, day: int, at: string) ret *ScheduledEvent {
        return this.monthlyOn(day, at).splice(4, "1-12/3");
    }

    frame yearly(this: *ScheduledEvent) ret *ScheduledEvent {
        return this.hourBased(0, "0").splice(3, "1").splice(4, "1");
    }

    frame yearlyOn(this: *ScheduledEvent, month: int, day: int, at: string) ret *ScheduledEvent {
        if ((month < 1) || (month > 12)) {
            throw "Invalid schedule month";
        }
        return this.monthlyOn(day, at).spliceInt(4, month);
    }

    # Runs only between two times of day ("H:MM", inclusive); a window may
    # wrap past midnight.
    frame between(this: *ScheduledEvent, start: string, end: string) ret *ScheduledEvent {
        this.windowStart = scheduleTime(start);
        this.windowEnd = scheduleTime(end);
        this.windowMode = 1;
        return this;
    }

    frame unlessBetween(this: *ScheduledEvent, start: string, end: string) ret *ScheduledEvent {
        this.between(start, end);
        this.windowMode = 2;
        return this;
    }

    # Runs only when `check` returns true, as when(fn () => ...).
    frame when(this: *ScheduledEvent, check: Lambda<bool>()) ret *ScheduledEvent {
        this.filters.push(EventFilter { check: check, reject: false });
        return this;
    }

    # Skips the run when `check` returns true.
    frame skip(this: *ScheduledEvent, check: Lambda<bool>()) ret *ScheduledEvent {
        this.filters.push(EventFilter { check: check, reject: true });
        return this;
    }

    # Runs only in the listed APP_ENV values, as environments(['staging']).
    frame environments(this: *ScheduledEvent, names: string) ret *ScheduledEvent {
        this.allowedEnvironments.destroy();
        this.allowedEnvironments = String.new(names);
        return this;
    }

    # Skips a run while the previous one still holds its cache lock, which
    # expires after `minutes` (Laravel's default is 1440). Needs
    # Schedule.useCache().
    frame withoutOverlapping(this: *ScheduledEvent, minutes: long) ret *ScheduledEvent {
        if (minutes < 1) {
            throw "withoutOverlapping needs a positive expiry";
        }
        this.overlapMinutes = minutes;
        return this;
    }

    # The label schedule:list and schedule:test use, as name() and
    # description().
    frame name(this: *ScheduledEvent, label: string) ret *ScheduledEvent {
        this.label.destroy();
        this.label = String.new(label);
        return this;
    }

    frame description(this: *ScheduledEvent, label: string) ret *ScheduledEvent {
        return this.name(label);
    }

    frame hook(this: *ScheduledEvent, moment: int, run: Lambda<void>()) ret *ScheduledEvent {
        this.hooks.push(EventHook { run: run, moment: moment });
        return this;
    }

    frame before(this: *ScheduledEvent, run: Lambda<void>()) ret *ScheduledEvent {
        return this.hook(EVENT_BEFORE, run);
    }

    frame after(this: *ScheduledEvent, run: Lambda<void>()) ret *ScheduledEvent {
        return this.hook(EVENT_AFTER, run);
    }

    frame onSuccess(this: *ScheduledEvent, run: Lambda<void>()) ret *ScheduledEvent {
        return this.hook(EVENT_SUCCESS, run);
    }

    frame onFailure(this: *ScheduledEvent, run: Lambda<void>()) ret *ScheduledEvent {
        return this.hook(EVENT_FAILURE, run);
    }

    frame runHooks(this: *ScheduledEvent, moment: int) {
        loop (local i: int = 0; i < this.hooks.len(); i = i + 1) {
            local hook: EventHook = this.hooks.get(i);
            if (hook.moment == moment) {
                hook.run();
            }
        }
    }

    frame runsInEnvironment(this: *ScheduledEvent) ret bool {
        local names: string = this.allowedEnvironments.data;
        if ((names == nullptr) || (names[0] == 0)) {
            return true;
        }
        local current: string = Environment.name();
        local length: int = cast<int>(strlen(current));
        local i: int = 0;
        loop {
            loop (names[i] == ' ') {
                i = i + 1;
            }
            local start: int = i;
            loop ((names[i] != 0) && (names[i] != ',') && (names[i] != ' ')) {
                i = i + 1;
            }
            if (((i - start) == length) && (strncmp(&names[start], current, cast<long>(length)) == 0)) {
                return true;
            }
            loop (names[i] == ' ') {
                i = i + 1;
            }
            if (names[i] != ',') {
                return false;
            }
            i = i + 1;
        }
        return false;
    }

    # Whether the cron expression, environment and time window allow a run
    # at `now`; filters are checked separately, as Laravel does.
    frame isDue(this: *ScheduledEvent, now: long) ret bool {
        local expression: String = this.expression();
        local cron: CronExpression = CronExpression.parse(expression.data);
        expression.destroy();
        if (!cron.matches(now) || !this.runsInEnvironment()) {
            return false;
        }
        return true;
    }

    frame filtersPass(this: *ScheduledEvent, now: long) ret bool {
        if (this.windowMode != 0) {
            local seconds: long = now % 86400;
            local minute: int = cast<int>(seconds / 60);
            local inside: bool = false;
            if (this.windowStart <= this.windowEnd) {
                inside = (minute >= this.windowStart) && (minute <= this.windowEnd);
            } else {
                inside = (minute >= this.windowStart) || (minute <= this.windowEnd);
            }
            if ((this.windowMode == 1) != inside) {
                return false;
            }
        }
        loop (local i: int = 0; i < this.filters.len(); i = i + 1) {
            local filter: EventFilter = this.filters.get(i);
            if (filter.check() == filter.reject) {
                return false;
            }
        }
        return true;
    }

    # The lock name withoutOverlapping uses.
    frame mutexName(this: *ScheduledEvent, out: *StringBuilder) {
        local expression: String = this.expression();
        out.append("framework/schedule-");
        out.append(expression.data);
        out.appendChar(' ');
        if (this.label.data != nullptr) {
            out.append(this.label.data);
        } else {
            out.append(this.command.data);
        }
        expression.destroy();
    }
}

# Splits a command line on spaces; double quotes group words.
frame splitCommand(command: string, words: *Array<String>) {
    local word: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &word;
    defer owner.destroy();
    local i: int = 0;
    loop {
        loop (command[i] == ' ') {
            i = i + 1;
        }
        if (command[i] == 0) {
            return;
        }
        word.clear();
        local quoted: bool = false;
        loop ((command[i] != 0) && (quoted || (command[i] != ' '))) {
            if (command[i] == '"') {
                quoted = !quoted;
            } else {
                word.appendChar(command[i]);
            }
            i = i + 1;
        }
        if (quoted) {
            throw "Unterminated quote in scheduled command";
        }
        words.push(String.new(word.toString()));
    }
}

# The application's task schedule, as routes/console.php defines it with
# Schedule::command() and Schedule::call(). Times are UTC, Laravel's
# default application timezone.
struct Schedule {
    events: Array<*ScheduledEvent>,
    cache: *Cache,
    clock: Func<long>(),

    frame new() ret Schedule {
        return Schedule { events: Array<*ScheduledEvent>.new(4), cache: nullptr, clock: scheduleSystemClock };
    }

    frame destroy(this: *Schedule) {
        loop (local i: int = 0; i < this.events.len(); i = i + 1) {
            local event: *ScheduledEvent = this.events.get(i);
            event.destroy();
            free(cast<*void>(event));
        }
        this.events.destroy();
    }

    # Schedules a console command line such as "cache:clear" or
    # "emails:send --force"; it runs in-process through the console.
    frame command(this: *Schedule, command: string) ret *ScheduledEvent {
        if ((command == nullptr) || (command[0] == 0)) {
            throw "Missing scheduled command";
        }
        local event: *ScheduledEvent = ScheduledEvent.create(command, cast<Lambda<void>()>(noScheduledCallback), false);
        this.events.push(event);
        return event;
    }

    # Schedules a callback, as Schedule::call(); throw to report failure.
    frame call(this: *Schedule, callback: Lambda<void>()) ret *ScheduledEvent {
        local event: *ScheduledEvent = ScheduledEvent.create("", callback, true);
        this.events.push(event);
        return event;
    }

    # The cache whose locks withoutOverlapping uses; borrowed.
    frame useCache(this: *Schedule, cache: *Cache) {
        this.cache = cache;
    }

    frame useClock(this: *Schedule, clock: Func<long>()) {
        this.clock = clock;
    }

    frame now(this: *Schedule) ret long {
        return this.clock();
    }
}

# schedule:list, schedule:run, schedule:test and schedule:work. Commands
# run through the console this value is registered with; keep both alive
# while the console runs.
struct ScheduleCommands {
    schedule: *Schedule,
    console: *Console,

    frame new(schedule: *Schedule) ret ScheduleCommands {
        return ScheduleCommands { schedule: schedule, console: nullptr };
    }

    frame register(this: *ScheduleCommands, console: *Console) {
        this.console = console;
        console.register("schedule:list", "List all scheduled tasks", this.list);
        console.register("schedule:run", "Run the scheduled commands", this.run);
        console.register("schedule:test", "Run a scheduled command [--name=Name]", this.test);
        console.register("schedule:work", "Start the schedule worker", this.work);
    }

    frame list(this: *ScheduleCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            printf("Usage: schedule:list\n");
            return 2;
        }
        local events: *Array<*ScheduledEvent> = &this.schedule.events;
        if (events.len() == 0) {
            printf("No scheduled tasks have been defined.\n");
            return 0;
        }
        local width: int = 0;
        loop (local i: int = 0; i < events.len(); i = i + 1) {
            local expression: String = events.get(i).expression();
            if (expression.length > width) {
                width = expression.length;
            }
            expression.destroy();
        }
        local now: long = this.schedule.now();
        local line: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &line;
        defer owner.destroy();
        loop (local i: int = 0; i < events.len(); i = i + 1) {
            local event: *ScheduledEvent = events.get(i);
            local expression: String = event.expression();
            local cron: CronExpression = CronExpression.parse(expression.data);
            line.clear();
            line.append("  ");
            line.append(expression.data);
            loop (local pad: int = expression.length; pad < width; pad = pad + 1) {
                line.appendChar(' ');
            }
            line.append("  ");
            event.summary(this.console.program, &line);
            line.append("  Next Due: ");
            local next: long = cron.next(now);
            if (next < 0) {
                line.append("never");
            } else {
                local at: DateTime = DateTime.fromTimestamp(next);
                local formatted: string = at.format();
                line.append(formatted);
                line.append(" UTC");
                free(cast<*void>(formatted));
            }
            printf("%s\n", line.toString());
            expression.destroy();
        }
        return 0;
    }

    # Runs one event with its hooks and overlap lock. Returns false when it
    # failed.
    frame execute(this: *ScheduleCommands, event: *ScheduledEvent, now: long) ret bool {
        local summary: StringBuilder = StringBuilder.new(64);
        local summaryOwner: *StringBuilder = &summary;
        defer summaryOwner.destroy();
        event.summary(this.console.program, &summary);
        local lock: CacheLock = CacheLock { cache: nullptr, name: String.new(nullptr), holder: String.new(nullptr), seconds: 0 };
        local locked: bool = false;
        if (event.overlapMinutes > 0) {
            if (this.schedule.cache == nullptr) {
                throw "withoutOverlapping requires Schedule.useCache()";
            }
            local name: StringBuilder = StringBuilder.new(64);
            event.mutexName(&name);
            lock.destroy();
            lock = this.schedule.cache.lock(name.toString(), event.overlapMinutes * 60);
            name.destroy();
            if (!lock.get()) {
                printf("  Skipping [%s], as command already running.\n", summary.toString());
                lock.destroy();
                return true;
            }
            locked = true;
        }
        local at: DateTime = DateTime.fromTimestamp(now);
        local formatted: string = at.format();
        printf("  %s Running [%s]\n", formatted, summary.toString());
        free(cast<*void>(formatted));
        fflush(nullptr);
        local succeeded: bool = true;
        try {
            event.runHooks(EVENT_BEFORE);
            if (event.isCallback) {
                event.callback();
                event.exitCode = 0;
            } else {
                event.exitCode = this.runCommand(event.command.data);
            }
            succeeded = event.exitCode == 0;
        } catch (message: string) {
            printf("%s\n", message);
            event.exitCode = 1;
            succeeded = false;
        } catch {
            event.exitCode = 1;
            succeeded = false;
        }
        fflush(nullptr);
        if (succeeded) {
            printf("  DONE\n");
        } else {
            printf("  FAIL\n");
        }
        try {
            event.runHooks(EVENT_AFTER);
            if (succeeded) {
                event.runHooks(EVENT_SUCCESS);
            } else {
                event.runHooks(EVENT_FAILURE);
            }
        } catch (message: string) {
            printf("%s\n", message);
            succeeded = false;
        }
        if (locked) {
            lock.release();
        }
        lock.destroy();
        return succeeded;
    }

    frame runCommand(this: *ScheduleCommands, command: string) ret int {
        local words: Array<String> = Array<String>.new(4);
        local wordsOwner: *Array<String> = &words;
        defer {
            loop (local k: int = 0; k < wordsOwner.len(); k = k + 1) {
                wordsOwner.getRef(k).destroy();
            }
            wordsOwner.destroy();
        }
        splitCommand(command, &words);
        local argv: Array<string> = Array<string>.new(words.len() + 1);
        local argvOwner: *Array<string> = &argv;
        defer argvOwner.destroy();
        argv.push(this.console.program);
        loop (local i: int = 0; i < words.len(); i = i + 1) {
            argv.push(words.getRef(i).data);
        }
        return this.console.run(argv.len(), argv.data);
    }

    # Runs every event due in the current minute. Returns 1 when one failed.
    frame runDue(this: *ScheduleCommands, now: long) ret int {
        local ran: bool = false;
        local failed: bool = false;
        loop (local i: int = 0; i < this.schedule.events.len(); i = i + 1) {
            local event: *ScheduledEvent = this.schedule.events.get(i);
            if (!event.isDue(now) || !event.filtersPass(now)) {
                continue;
            }
            ran = true;
            if (!this.execute(event, now)) {
                failed = true;
            }
        }
        if (!ran) {
            printf("No scheduled commands are ready to run.\n");
        }
        if (failed) {
            return 1;
        }
        return 0;
    }

    frame run(this: *ScheduleCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            printf("Usage: schedule:run\n");
            return 2;
        }
        try {
            return this.runDue(this.schedule.now());
        } catch (message: string) {
            printf("%s\n", message);
        }
        return 1;
    }

    # Runs the event named --name=Name now, ignoring its frequency and
    # filters; with a single event the name may be omitted.
    frame test(this: *ScheduleCommands, argc: int, argv: *string) ret int {
        local wanted: string = nullptr;
        if ((argc == 1) && (strncmp(argv[0], "--name=", 7) == 0)) {
            wanted = &argv[0][7];
        } else if (argc != 0) {
            printf("Usage: schedule:test [--name=Name]\n");
            return 2;
        }
        local events: *Array<*ScheduledEvent> = &this.schedule.events;
        if (events.len() == 0) {
            printf("No scheduled commands have been defined.\n");
            return 0;
        }
        local chosen: *ScheduledEvent = nullptr;
        local summary: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &summary;
        defer owner.destroy();
        loop (local i: int = 0; i < events.len(); i = i + 1) {
            summary.clear();
            events.get(i).summary(this.console.program, &summary);
            if ((wanted == nullptr) || (strcmp(summary.toString(), wanted) == 0)) {
                if (chosen != nullptr) {
                    printf("Several scheduled commands match; pass --name with one of their names.\n");
                    return 2;
                }
                chosen = events.get(i);
            }
        }
        if (chosen == nullptr) {
            printf("No matching scheduled command found.\n");
            return 1;
        }
        try {
            if (this.execute(chosen, this.schedule.now())) {
                return 0;
            }
        } catch (message: string) {
            printf("%s\n", message);
        }
        return 1;
    }

    # Runs schedule:run at the start of every minute until stopped.
    frame work(this: *ScheduleCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            printf("Usage: schedule:work\n");
            return 2;
        }
        printf("Running scheduled tasks every minute.\n");
        fflush(nullptr);
        local last: long = -1;
        loop {
            local now: long = this.schedule.now();
            local minute: long = now / 60;
            if ((minute != last) && ((now % 60) == 0)) {
                last = minute;
                try {
                    this.runDue(now);
                } catch (message: string) {
                    printf("%s\n", message);
                }
                fflush(nullptr);
            }
            usleep(200000);
        }
        return 0;
    }
}
