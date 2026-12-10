# Date parsing for the date rules, in UTC (Laravel's default timezone).
#
# parsePhpDate accepts the strtotime() forms applications send: ISO dates
# with optional time, fraction and zone ("2024-05-01", "2024-05-01
# 10:30", "2024-05-01T10:30:00.5+02:00"), "2024/05/01", "05/01/2024"
# (month first), "01-05-2024" and "01.05.2024" (day first), English month
# names ("1 May 2024", "May 1, 2024", "1-May-2024"), "@<timestamp>", the
# words now, today, midnight, noon, tomorrow and yesterday, a time of day,
# and relative offsets ("+1 day", "-2 weeks", "next month", "3 days ago").
# Impossible calendar dates are rejected rather than rolled over.

import strcmp, strlen, strncmp from "std/c.bpl";

extern time(out: *long) ret long;

export parsePhpDate;
export parseDateWithFormat;
export daysInMonth;

frame isLeapYear(year: long) ret bool {
    return (((year % 4) == 0) && ((year % 100) != 0)) || ((year % 400) == 0);
}

frame daysInMonth(year: long, month: long) ret long {
    if (month == 2) {
        if (isLeapYear(year)) {
            return 29;
        }
        return 28;
    }
    if ((month == 4) || (month == 6) || (month == 9) || (month == 11)) {
        return 30;
    }
    return 31;
}

# Days since 1970-01-01 of a proleptic Gregorian date (month 1 to 12; day
# may run past the month and rolls over linearly).
frame daysFromCivil(year: long, month: long, day: long) ret long {
    local y: long = year;
    if (month <= 2) {
        y = y - 1;
    }
    local era: long = y / 400;
    if ((y < 0) && ((y % 400) != 0)) {
        era = era - 1;
    }
    local yoe: long = y - (era * 400);
    local shifted: long = month + 9;
    if (month > 2) {
        shifted = month - 3;
    }
    local doy: long = ((153 * shifted) + 2) / 5;
    local doe: long = (((yoe * 365) + (yoe / 4)) - (yoe / 100)) + doy;
    return (((era * 146097) + doe) - 719468) + (day - 1);
}

# Splits days since the epoch into year, month and day.
frame civilFromDays(days: long, year: *long, month: *long, day: *long) {
    local z: long = days + 719468;
    local era: long = z / 146097;
    if ((z < 0) && ((z % 146097) != 0)) {
        era = era - 1;
    }
    local doe: long = z - (era * 146097);
    local yoe: long = (((doe - (doe / 1460)) + (doe / 36524)) - (doe / 146096)) / 365;
    local doy: long = doe - (((365 * yoe) + (yoe / 4)) - (yoe / 100));
    local mp: long = ((5 * doy) + 2) / 153;
    *day = (doy - (((153 * mp) + 2) / 5)) + 1;
    if (mp < 10) {
        *month = mp + 3;
    } else {
        *month = mp - 9;
    }
    *year = yoe + (era * 400);
    if (*month <= 2) {
        *year = *year + 1;
    }
}

# Broken-down time being parsed.
struct DateParts {
    year: long,
    month: long,
    day: long,
    hour: long,
    minute: long,
    second: long,
    offset: long,
    # Relative adjustments applied after the absolute fields.
    addYears: long,
    addMonths: long,
    addDays: long,
    addSeconds: long,
    hasDate: bool,
    hasTime: bool,

    frame stamp(this: *DateParts) ret long {
        local month: long = this.month + this.addMonths;
        local year: long = this.year + this.addYears;
        loop (month > 12) {
            month = month - 12;
            year = year + 1;
        }
        loop (month < 1) {
            month = month + 12;
            year = year - 1;
        }
        local days: long = daysFromCivil(year, month, 1) + (this.day - 1) + this.addDays;
        return (((days * 86400) + (this.hour * 3600) + (this.minute * 60) + this.second) - this.offset) + this.addSeconds;
    }
}

frame lowerChar(ch: char) ret char {
    if ((ch >= 'A') && (ch <= 'Z')) {
        return ch + 32;
    }
    return ch;
}

frame isLetter(ch: char) ret bool {
    local lower: char = lowerChar(ch);
    return (lower >= 'a') && (lower <= 'z');
}

# Whether the word at `*at` equals `word` without case, followed by a
# non-letter; advances past it on success.
frame takeWord(text: string, at: *int, word: string) ret bool {
    local i: int = 0;
    loop (word[i] != 0) {
        if (lowerChar(text[*at + i]) != word[i]) {
            return false;
        }
        i = i + 1;
    }
    local next: char = lowerChar(text[*at + i]);
    if ((next >= 'a') && (next <= 'z')) {
        return false;
    }
    *at = *at + i;
    return true;
}

frame skipSpaces(text: string, at: *int) {
    loop ((text[*at] == ' ') || (text[*at] == '\t')) {
        *at = *at + 1;
    }
}

# Reads 1 to `maxDigits` decimal digits; -1 when none.
frame takeNumber(text: string, at: *int, maxDigits: int, count: *int) ret long {
    local value: long = 0;
    local digits: int = 0;
    loop ((digits < maxDigits) && (text[*at] >= '0') && (text[*at] <= '9')) {
        value = (value * 10) + cast<long>(text[*at] - '0');
        *at = *at + 1;
        digits = digits + 1;
    }
    *count = digits;
    if (digits == 0) {
        return -1;
    }
    return value;
}

global MONTH_NAMES: string = "january,february,march,april,may,june,july,august,september,october,november,december";

# A month name or its three-letter abbreviation (with optional "."),
# returning 1 to 12, or 0.
frame takeMonthName(text: string, at: *int) ret long {
    local start: int = 0;
    local month: long = 1;
    loop (local i: int = 0; true; i = i + 1) {
        if ((MONTH_NAMES[i] == ',') || (MONTH_NAMES[i] == 0)) {
            local length: int = i - start;
            local full: bool = true;
            loop (local k: int = 0; k < length; k = k + 1) {
                if (lowerChar(text[*at + k]) != MONTH_NAMES[start + k]) {
                    full = false;
                    break;
                }
            }
            if (full && !isLetter(text[*at + length])) {
                *at = *at + length;
                return month;
            }
            local abbreviated: bool = true;
            loop (local k: int = 0; k < 3; k = k + 1) {
                if (lowerChar(text[*at + k]) != MONTH_NAMES[start + k]) {
                    abbreviated = false;
                    break;
                }
            }
            if (abbreviated && !isLetter(text[*at + 3])) {
                *at = *at + 3;
                if (text[*at] == '.') {
                    *at = *at + 1;
                }
                return month;
            }
            if (MONTH_NAMES[i] == 0) {
                return 0;
            }
            start = i + 1;
            month = month + 1;
        }
    }
    return 0;
}

frame validCalendar(year: long, month: long, day: long) ret bool {
    return (month >= 1) && (month <= 12) && (day >= 1) && (day <= daysInMonth(year, month));
}

# Numeric and month-name calendar dates at `*at`.
frame takeDate(text: string, at: *int, parts: *DateParts) ret bool {
    local start: int = *at;
    local count: int = 0;
    local first: long = takeNumber(text, at, 4, &count);
    if (first < 0) {
        local month: long = takeMonthName(text, at);
        if (month == 0) {
            return false;
        }
        skipSpaces(text, at);
        local dayCount: int = 0;
        local day: long = takeNumber(text, at, 2, &dayCount);
        if (day < 0) {
            *at = start;
            return false;
        }
        takeOrdinal(text, at);
        if (text[*at] == ',') {
            *at = *at + 1;
        }
        skipSpaces(text, at);
        local yearCount: int = 0;
        local year: long = takeNumber(text, at, 4, &yearCount);
        if (yearCount != 4) {
            *at = start;
            return false;
        }
        return setDate(parts, year, month, day);
    }
    if (count == 4) {
        local separator: char = text[*at];
        if ((separator != '-') && (separator != '/')) {
            *at = start;
            return false;
        }
        *at = *at + 1;
        local monthCount: int = 0;
        local month: long = takeNumber(text, at, 2, &monthCount);
        if ((month < 0) || (text[*at] != separator)) {
            *at = start;
            return false;
        }
        *at = *at + 1;
        local dayCount: int = 0;
        local day: long = takeNumber(text, at, 2, &dayCount);
        if (day < 0) {
            *at = start;
            return false;
        }
        return setDate(parts, first, month, day);
    }
    if (count > 2) {
        *at = start;
        return false;
    }
    local separator: char = text[*at];
    if ((separator == '/') || (separator == '-') || (separator == '.')) {
        *at = *at + 1;
        if ((separator == '-') && !((text[*at] >= '0') && (text[*at] <= '9'))) {
            local named: long = takeMonthName(text, at);
            if ((named == 0) || (text[*at] != '-')) {
                *at = start;
                return false;
            }
            *at = *at + 1;
            local yearCount: int = 0;
            local year: long = takeNumber(text, at, 4, &yearCount);
            if (yearCount != 4) {
                *at = start;
                return false;
            }
            return setDate(parts, year, named, first);
        }
        local secondCount: int = 0;
        local second: long = takeNumber(text, at, 2, &secondCount);
        if ((second < 0) || (text[*at] != separator)) {
            *at = start;
            return false;
        }
        *at = *at + 1;
        local yearCount: int = 0;
        local year: long = takeNumber(text, at, 4, &yearCount);
        if (yearCount != 4) {
            *at = start;
            return false;
        }
        if (separator == '/') {
            return setDate(parts, year, first, second);
        }
        return setDate(parts, year, second, first);
    }
    if ((separator == ' ') || (separator == '-')) {
        skipSpaces(text, at);
        local month: long = takeMonthName(text, at);
        if (month == 0) {
            *at = start;
            return false;
        }
        skipSpaces(text, at);
        local yearCount: int = 0;
        local year: long = takeNumber(text, at, 4, &yearCount);
        if (yearCount != 4) {
            *at = start;
            return false;
        }
        return setDate(parts, year, month, first);
    }
    *at = start;
    return false;
}

frame takeOrdinal(text: string, at: *int) {
    if (takeWord(text, at, "st") || takeWord(text, at, "nd") || takeWord(text, at, "rd") || takeWord(text, at, "th")) {
        return;
    }
}

frame setDate(parts: *DateParts, year: long, month: long, day: long) ret bool {
    if (!validCalendar(year, month, day)) {
        return false;
    }
    parts.year = year;
    parts.month = month;
    parts.day = day;
    parts.hour = 0;
    parts.minute = 0;
    parts.second = 0;
    parts.hasDate = true;
    return true;
}

# HH:MM[:SS[.fraction]] with an optional am/pm marker.
frame takeTime(text: string, at: *int, parts: *DateParts) ret bool {
    local start: int = *at;
    local count: int = 0;
    local hour: long = takeNumber(text, at, 2, &count);
    if ((hour < 0) || (text[*at] != ':')) {
        *at = start;
        return false;
    }
    *at = *at + 1;
    local minute: long = takeNumber(text, at, 2, &count);
    if ((minute < 0) || (count != 2) || (minute > 59)) {
        *at = start;
        return false;
    }
    local second: long = 0;
    if (text[*at] == ':') {
        *at = *at + 1;
        second = takeNumber(text, at, 2, &count);
        if ((second < 0) || (count != 2) || (second > 59)) {
            *at = start;
            return false;
        }
        if ((text[*at] == '.') || (text[*at] == ',')) {
            *at = *at + 1;
            loop ((text[*at] >= '0') && (text[*at] <= '9')) {
                *at = *at + 1;
            }
        }
    }
    local back: int = *at;
    skipSpaces(text, at);
    if (takeWord(text, at, "am") || takeWord(text, at, "a.m.")) {
        if ((hour < 1) || (hour > 12)) {
            *at = start;
            return false;
        }
        if (hour == 12) {
            hour = 0;
        }
    } else if (takeWord(text, at, "pm") || takeWord(text, at, "p.m.")) {
        if ((hour < 1) || (hour > 12)) {
            *at = start;
            return false;
        }
        if (hour != 12) {
            hour = hour + 12;
        }
    } else {
        *at = back;
    }
    if (hour > 23) {
        *at = start;
        return false;
    }
    parts.hour = hour;
    parts.minute = minute;
    parts.second = second;
    parts.hasTime = true;
    return true;
}

# Z, UTC, GMT or a numeric offset (+HH, +HHMM, +HH:MM).
frame takeZone(text: string, at: *int, parts: *DateParts) ret bool {
    if ((text[*at] == 'Z') || (text[*at] == 'z')) {
        *at = *at + 1;
        parts.offset = 0;
        return true;
    }
    if (takeWord(text, at, "utc") || takeWord(text, at, "gmt")) {
        if ((text[*at] != '+') && (text[*at] != '-')) {
            parts.offset = 0;
            return true;
        }
    }
    if ((text[*at] != '+') && (text[*at] != '-')) {
        return false;
    }
    local start: int = *at;
    local sign: long = 1;
    if (text[*at] == '-') {
        sign = -1;
    }
    *at = *at + 1;
    local count: int = 0;
    local hours: long = takeNumber(text, at, 2, &count);
    if ((hours < 0) || (count != 2)) {
        *at = start;
        return false;
    }
    local minutes: long = 0;
    if (text[*at] == ':') {
        *at = *at + 1;
    }
    if ((text[*at] >= '0') && (text[*at] <= '9')) {
        minutes = takeNumber(text, at, 2, &count);
        if (count != 2) {
            *at = start;
            return false;
        }
    }
    parts.offset = sign * ((hours * 3600) + (minutes * 60));
    return true;
}

# "+N unit", "-N unit", "N unit", "next unit" and "last unit"; returns the
# signed amount applied, or false when nothing matched.
frame takeRelative(text: string, at: *int, parts: *DateParts) ret bool {
    local start: int = *at;
    local amount: long = 1;
    if (takeWord(text, at, "next")) {
        amount = 1;
    } else if (takeWord(text, at, "last") || takeWord(text, at, "previous")) {
        amount = -1;
    } else {
        local sign: long = 1;
        if (text[*at] == '+') {
            *at = *at + 1;
        } else if (text[*at] == '-') {
            sign = -1;
            *at = *at + 1;
        }
        skipSpaces(text, at);
        local count: int = 0;
        local number: long = takeNumber(text, at, 9, &count);
        if (number < 0) {
            *at = start;
            return false;
        }
        amount = sign * number;
    }
    skipSpaces(text, at);
    if (takeWord(text, at, "seconds") || takeWord(text, at, "second") || takeWord(text, at, "secs") || takeWord(text, at, "sec")) {
        parts.addSeconds = parts.addSeconds + amount;
    } else if (takeWord(text, at, "minutes") || takeWord(text, at, "minute") || takeWord(text, at, "mins") || takeWord(text, at, "min")) {
        parts.addSeconds = parts.addSeconds + (amount * 60);
    } else if (takeWord(text, at, "hours") || takeWord(text, at, "hour")) {
        parts.addSeconds = parts.addSeconds + (amount * 3600);
    } else if (takeWord(text, at, "days") || takeWord(text, at, "day")) {
        parts.addDays = parts.addDays + amount;
    } else if (takeWord(text, at, "weeks") || takeWord(text, at, "week")) {
        parts.addDays = parts.addDays + (amount * 7);
    } else if (takeWord(text, at, "fortnights") || takeWord(text, at, "fortnight")) {
        parts.addDays = parts.addDays + (amount * 14);
    } else if (takeWord(text, at, "months") || takeWord(text, at, "month")) {
        parts.addMonths = parts.addMonths + amount;
    } else if (takeWord(text, at, "years") || takeWord(text, at, "year")) {
        parts.addYears = parts.addYears + amount;
    } else {
        *at = start;
        return false;
    }
    return true;
}

frame setToday(parts: *DateParts, now: long, dayShift: long) {
    local days: long = now / 86400;
    if ((now < 0) && ((now % 86400) != 0)) {
        days = days - 1;
    }
    local year: long = 0;
    local month: long = 0;
    local day: long = 0;
    civilFromDays(days + dayShift, &year, &month, &day);
    parts.year = year;
    parts.month = month;
    parts.day = day;
    parts.hour = 0;
    parts.minute = 0;
    parts.second = 0;
    parts.hasDate = true;
}

# Parses `text` as strtotime() would (see the module comment), storing the
# Unix timestamp. Returns false for anything it does not recognise.
frame parsePhpDate(text: string, out: *long) ret bool {
    if (text == nullptr) {
        return false;
    }
    local now: long = time(cast<*long>(nullptr));
    local at: int = 0;
    skipSpaces(text, &at);
    if (text[at] == 0) {
        return false;
    }
    if (text[at] == '@') {
        at = at + 1;
        local sign: long = 1;
        if (text[at] == '-') {
            sign = -1;
            at = at + 1;
        }
        local count: int = 0;
        local value: long = takeNumber(text, &at, 18, &count);
        skipSpaces(text, &at);
        if ((value < 0) || (text[at] != 0)) {
            return false;
        }
        *out = sign * value;
        return true;
    }
    local parts: DateParts;
    parts.year = 0;
    parts.month = 1;
    parts.day = 1;
    parts.hour = 0;
    parts.minute = 0;
    parts.second = 0;
    parts.offset = 0;
    parts.addYears = 0;
    parts.addMonths = 0;
    parts.addDays = 0;
    parts.addSeconds = 0;
    parts.hasDate = false;
    parts.hasTime = false;
    local relative: bool = false;
    local ago: bool = false;
    local base: bool = false;
    loop (text[at] != 0) {
        local before: int = at;
        if (!parts.hasDate && !base && takeDate(text, &at, &parts)) {
            if ((text[at] == 'T') || (text[at] == 't')) {
                at = at + 1;
                if (!takeTime(text, &at, &parts)) {
                    return false;
                }
            }
        } else if (!parts.hasTime && takeTime(text, &at, &parts)) {
            local zoneAt: int = at;
            skipSpaces(text, &zoneAt);
            if (takeZone(text, &zoneAt, &parts)) {
                at = zoneAt;
            }
        } else if (!base && !parts.hasDate && takeWord(text, &at, "now")) {
            base = true;
            setToday(&parts, now, 0);
            local seconds: long = now % 86400;
            if (seconds < 0) {
                seconds = seconds + 86400;
            }
            parts.second = seconds;
        } else if (!base && !parts.hasDate && (takeWord(text, &at, "today") || takeWord(text, &at, "midnight"))) {
            base = true;
            setToday(&parts, now, 0);
        } else if (!base && !parts.hasDate && takeWord(text, &at, "tomorrow")) {
            base = true;
            setToday(&parts, now, 1);
        } else if (!base && !parts.hasDate && takeWord(text, &at, "yesterday")) {
            base = true;
            setToday(&parts, now, -1);
        } else if (takeWord(text, &at, "noon")) {
            if (!base && !parts.hasDate) {
                setToday(&parts, now, 0);
                base = true;
            }
            parts.hour = 12;
            parts.minute = 0;
            parts.second = 0;
            parts.hasTime = true;
        } else if (relative && takeWord(text, &at, "ago")) {
            ago = true;
        } else if (takeRelative(text, &at, &parts)) {
            relative = true;
        } else if (!((parts.hasDate || parts.hasTime) && takeZone(text, &at, &parts))) {
            return false;
        }
        if (at == before) {
            return false;
        }
        skipSpaces(text, &at);
        if (text[at] == ',') {
            at = at + 1;
            skipSpaces(text, &at);
        }
    }
    if (!parts.hasDate && !base) {
        local hour: long = parts.hour;
        local minute: long = parts.minute;
        local second: long = parts.second;
        local timed: bool = parts.hasTime;
        setToday(&parts, now, 0);
        if (timed) {
            parts.hour = hour;
            parts.minute = minute;
            parts.second = second;
        } else {
            local seconds: long = now % 86400;
            if (seconds < 0) {
                seconds = seconds + 86400;
            }
            parts.second = seconds;
        }
    }
    if (ago) {
        parts.addYears = -parts.addYears;
        parts.addMonths = -parts.addMonths;
        parts.addDays = -parts.addDays;
        parts.addSeconds = -parts.addSeconds;
    }
    *out = parts.stamp();
    return true;
}

frame takeExact(text: string, at: *int, digits: int, value: *long) ret bool {
    local result: long = 0;
    loop (local i: int = 0; i < digits; i = i + 1) {
        local ch: char = text[*at + i];
        if ((ch < '0') || (ch > '9')) {
            return false;
        }
        result = (result * 10) + cast<long>(ch - '0');
    }
    *at = *at + digits;
    *value = result;
    return true;
}

# One or two digits without a leading zero (the n, j, G and g formats).
frame takeUnpadded(text: string, at: *int, value: *long) ret bool {
    local ch: char = text[*at];
    if ((ch < '0') || (ch > '9')) {
        return false;
    }
    if ((ch == '0') && (text[*at + 1] >= '0') && (text[*at + 1] <= '9')) {
        return false;
    }
    local count: int = 0;
    *value = takeNumber(text, at, 2, &count);
    return true;
}

frame takeLiteralWord(text: string, at: *int, word: string, length: int) ret bool {
    if (strncmp(&text[*at], word, cast<long>(length)) != 0) {
        return false;
    }
    *at = *at + length;
    return true;
}

global MONTH_TITLES: string = "January,February,March,April,May,June,July,August,September,October,November,December";

# The month name at `*at` in exact case, full or abbreviated.
frame takeMonthTitle(text: string, at: *int, full: bool, month: *long) ret bool {
    local start: int = 0;
    local index: long = 1;
    loop (local i: int = 0; true; i = i + 1) {
        if ((MONTH_TITLES[i] == ',') || (MONTH_TITLES[i] == 0)) {
            local length: int = i - start;
            if (!full) {
                length = 3;
            }
            if (takeLiteralWord(text, at, &MONTH_TITLES[start], length)) {
                *month = index;
                return true;
            }
            if (MONTH_TITLES[i] == 0) {
                return false;
            }
            start = i + 1;
            index = index + 1;
        }
    }
    return false;
}

# DateTime::createFromFormat('!' . format, text) followed by the format()
# round-trip check Laravel's date_format rule performs, so fields must use
# the exact width and range the format prints. Supports d j m n M F Y y H
# G h g i s v u A a P O p U, backslash escapes and literal characters;
# other format letters never match.
frame parseDateWithFormat(format: string, text: string, out: *long) ret bool {
    local year: long = 1970;
    local month: long = 1;
    local day: long = 1;
    local hour: long = 0;
    local minute: long = 0;
    local second: long = 0;
    local offset: long = 0;
    local meridiem: int = 0;
    local twelve: bool = false;
    local stamp: long = 0;
    local hasStamp: bool = false;
    local at: int = 0;
    loop (local f: int = 0; format[f] != 0; f = f + 1) {
        local code: char = format[f];
        if (code == '\\') {
            f = f + 1;
            if (format[f] == 0) {
                return false;
            }
            if (text[at] != format[f]) {
                return false;
            }
            at = at + 1;
        } else if ((code == '!') || (code == '|')) {
            continue;
        } else if (code == 'd') {
            if (!takeExact(text, &at, 2, &day)) {
                return false;
            }
        } else if (code == 'j') {
            if (!takeUnpadded(text, &at, &day)) {
                return false;
            }
        } else if (code == 'm') {
            if (!takeExact(text, &at, 2, &month)) {
                return false;
            }
        } else if (code == 'n') {
            if (!takeUnpadded(text, &at, &month)) {
                return false;
            }
        } else if ((code == 'M') || (code == 'F')) {
            if (!takeMonthTitle(text, &at, code == 'F', &month)) {
                return false;
            }
        } else if (code == 'Y') {
            if (!takeExact(text, &at, 4, &year)) {
                return false;
            }
        } else if (code == 'y') {
            if (!takeExact(text, &at, 2, &year)) {
                return false;
            }
            if (year < 70) {
                year = year + 2000;
            } else {
                year = year + 1900;
            }
        } else if (code == 'H') {
            if (!takeExact(text, &at, 2, &hour) || (hour > 23)) {
                return false;
            }
        } else if (code == 'G') {
            if (!takeUnpadded(text, &at, &hour) || (hour > 23)) {
                return false;
            }
        } else if (code == 'h') {
            if (!takeExact(text, &at, 2, &hour) || (hour < 1) || (hour > 12)) {
                return false;
            }
            twelve = true;
        } else if (code == 'g') {
            if (!takeUnpadded(text, &at, &hour) || (hour < 1) || (hour > 12)) {
                return false;
            }
            twelve = true;
        } else if (code == 'i') {
            if (!takeExact(text, &at, 2, &minute) || (minute > 59)) {
                return false;
            }
        } else if (code == 's') {
            if (!takeExact(text, &at, 2, &second) || (second > 59)) {
                return false;
            }
        } else if ((code == 'v') || (code == 'u')) {
            local fraction: long = 0;
            local width: int = 3;
            if (code == 'u') {
                width = 6;
            }
            if (!takeExact(text, &at, width, &fraction)) {
                return false;
            }
        } else if (code == 'A') {
            if (takeLiteralWord(text, &at, "AM", 2)) {
                meridiem = 1;
            } else if (takeLiteralWord(text, &at, "PM", 2)) {
                meridiem = 2;
            } else {
                return false;
            }
        } else if (code == 'a') {
            if (takeLiteralWord(text, &at, "am", 2)) {
                meridiem = 1;
            } else if (takeLiteralWord(text, &at, "pm", 2)) {
                meridiem = 2;
            } else {
                return false;
            }
        } else if ((code == 'P') || (code == 'O') || (code == 'p')) {
            if ((code == 'p') && (text[at] == 'Z')) {
                at = at + 1;
                offset = 0;
                continue;
            }
            if ((text[at] != '+') && (text[at] != '-')) {
                return false;
            }
            local sign: long = 1;
            if (text[at] == '-') {
                sign = -1;
            }
            at = at + 1;
            local hours: long = 0;
            local minutes: long = 0;
            if (!takeExact(text, &at, 2, &hours)) {
                return false;
            }
            if (code != 'O') {
                if (text[at] != ':') {
                    return false;
                }
                at = at + 1;
            }
            if (!takeExact(text, &at, 2, &minutes) || (minutes > 59)) {
                return false;
            }
            offset = sign * ((hours * 3600) + (minutes * 60));
        } else if (code == 'U') {
            local sign: long = 1;
            if (text[at] == '-') {
                sign = -1;
                at = at + 1;
            }
            if ((text[at] == '0') && (text[at + 1] >= '0') && (text[at + 1] <= '9')) {
                return false;
            }
            local count: int = 0;
            local value: long = takeNumber(text, &at, 18, &count);
            if (value < 0) {
                return false;
            }
            stamp = sign * value;
            hasStamp = true;
        } else if (((code >= 'a') && (code <= 'z')) || ((code >= 'A') && (code <= 'Z'))) {
            return false;
        } else {
            if (text[at] != code) {
                return false;
            }
            at = at + 1;
        }
    }
    if (text[at] != 0) {
        return false;
    }
    if (hasStamp) {
        *out = stamp;
        return true;
    }
    if (twelve) {
        if (meridiem == 0) {
            meridiem = 1;
        }
        if (hour == 12) {
            hour = 0;
        }
        if (meridiem == 2) {
            hour = hour + 12;
        }
    } else if (meridiem != 0) {
        return false;
    }
    if (!validCalendar(year, month, day)) {
        return false;
    }
    *out = ((daysFromCivil(year, month, day) * 86400) + (hour * 3600) + (minute * 60) + second) - offset;
    return true;
}
