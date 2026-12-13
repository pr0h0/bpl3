# Time

import [DateTime] from "std/date.bpl";

export [Time];
export [Duration];
export [Stopwatch];

extern __bpl_clock(monotonic: int, units: int, result: *long) ret int;
extern __bpl_sleep_us(microseconds: long) ret int;
extern malloc(size: long) ret *void;
extern snprintf(dst: string, size: long, format: string, ...) ret int;
extern strlen(text: string) ret long;

# One number of a duration: the integer part (which must fit a long) and up
# to nine fraction digits.
struct DurationNumber {
    whole: ulong,
    fraction: ulong,
    fractionScale: ulong,
    wholeDigits: int,
    fractionDigits: int,
    separator: bool,
}

# Reads digits, an optional '.' (or ',' when `allowComma`) and fraction
# digits at `*position`. False when the integer part does not fit a long.
frame _durationNumber(text: string, position: *long, n: long, allowComma: bool, number: *DurationNumber) ret bool {
    local i: long = *position;
    number.whole = 0;
    number.fraction = 0;
    number.fractionScale = 1;
    number.wholeDigits = 0;
    number.fractionDigits = 0;
    number.separator = false;
    loop ((i < n) && (text[i] >= '0') && (text[i] <= '9')) {
        local digit: ulong = cast<ulong>(cast<int>(text[i]) - 48);
        if (number.whole > ((cast<ulong>(9223372036854775807) - digit) / cast<ulong>(10))) {
            return false;
        }
        number.whole = (number.whole * cast<ulong>(10)) + digit;
        number.wholeDigits = number.wholeDigits + 1;
        i = i + 1;
    }
    if ((i < n) && ((text[i] == '.') || (allowComma && (text[i] == ',')))) {
        number.separator = true;
        i = i + 1;
        loop ((i < n) && (text[i] >= '0') && (text[i] <= '9')) {
            if (number.fractionDigits < 9) {
                number.fraction = (number.fraction * cast<ulong>(10)) + cast<ulong>(cast<int>(text[i]) - 48);
                number.fractionScale = number.fractionScale * cast<ulong>(10);
            }
            number.fractionDigits = number.fractionDigits + 1;
            i = i + 1;
        }
    }
    *position = i;
    return true;
}

# A running duration total: whole milliseconds plus a sub-millisecond carry
# in microseconds, bounded by `limit` milliseconds.
struct DurationTotal {
    ms: ulong,
    us: ulong,
    limit: ulong,

    # Adds `ms` milliseconds and `us` (< 1000) microseconds.
    frame add(this: *DurationTotal, ms: ulong, us: ulong) ret bool {
        this.us = this.us + us;
        local carried: ulong = ms + (this.us / cast<ulong>(1000));
        this.us = this.us % cast<ulong>(1000);
        if ((carried < ms) || (carried > (this.limit - this.ms))) {
            return false;
        }
        this.ms = this.ms + carried;
        return true;
    }

    # Adds `number` units of `unitMs` milliseconds. The fraction is floored
    # to microseconds when `microseconds`, otherwise to milliseconds.
    frame addScaled(this: *DurationTotal, number: *DurationNumber, unitMs: ulong, microseconds: bool) ret bool {
        if ((unitMs != cast<ulong>(0)) && (number.whole > (this.limit / unitMs))) {
            return false;
        }
        local wholeMs: ulong = number.whole * unitMs;
        # fraction < 10^9 and a unit of at most a day keep this in range.
        if (microseconds) {
            local fractionUs: ulong = (number.fraction * (unitMs * cast<ulong>(1000))) / number.fractionScale;
            return this.add(wholeMs + (fractionUs / cast<ulong>(1000)), fractionUs % cast<ulong>(1000)) && (wholeMs <= this.limit);
        }
        local fractionMs: ulong = (number.fraction * unitMs) / number.fractionScale;
        return this.add(wholeMs + fractionMs, cast<ulong>(0)) && (wholeMs <= this.limit);
    }
}

struct Duration {
    milliseconds: long,

    frame fromMs(ms: long) ret Duration {
        local d: Duration;
        d.milliseconds = ms;
        return d;
    }

    frame fromSeconds(sec: long) ret Duration {
        local d: Duration;
        d.milliseconds = checkedTimeScale(sec, 1000);
        return d;
    }

    frame fromMinutes(min: long) ret Duration {
        local d: Duration;
        d.milliseconds = checkedTimeScale(min, 60000);
        return d;
    }

    frame fromHours(hours: long) ret Duration {
        local d: Duration;
        d.milliseconds = checkedTimeScale(hours, 3600000);
        return d;
    }

    /#
    The duration as text in the style of Go's `time.Duration`: `0s`, `450ms`
    under a second, otherwise seconds with any fraction (`1.5s`) preceded by
    minutes and hours once they are non-zero (`2m3s`, `1h0m0s`,
    `25h1m1.25s`), and a leading `-` when negative. Returns a newly
    allocated string (caller must free), or nullptr if allocation fails.
    #/
    frame format(this: *Duration) ret string {
        # "-2562047788015h12m55.808s" is the longest result.
        local output: string = cast<string>(malloc(40));
        if (output == nullptr) {
            return cast<string>(nullptr);
        }
        local sign: string = "";
        local magnitude: ulong = cast<ulong>(this.milliseconds);
        if (this.milliseconds < 0) {
            sign = "-";
            magnitude = cast<ulong>(0) - magnitude;
        }
        if (magnitude == cast<ulong>(0)) {
            snprintf(output, 40, "0s");
            return output;
        }
        if (magnitude < cast<ulong>(1000)) {
            snprintf(output, 40, "%s%lums", sign, magnitude);
            return output;
        }
        local hours: ulong = magnitude / cast<ulong>(3600000);
        local minutes: ulong = (magnitude / cast<ulong>(60000)) % cast<ulong>(60);
        local seconds: ulong = (magnitude / cast<ulong>(1000)) % cast<ulong>(60);
        local millis: ulong = magnitude % cast<ulong>(1000);
        # The fraction keeps only significant digits: .5, .25, .125.
        local fraction: char[8];
        fraction[0] = cast<char>(0);
        if (millis != cast<ulong>(0)) {
            local digits: ulong = millis;
            local width: int = 3;
            loop ((digits % cast<ulong>(10)) == cast<ulong>(0)) {
                digits = digits / cast<ulong>(10);
                width = width - 1;
            }
            snprintf(cast<string>(&fraction[0]), 8, ".%0*lu", width, digits);
        }
        if (hours > cast<ulong>(0)) {
            snprintf(output, 40, "%s%luh%lum%lu%ss", sign, hours, minutes, seconds, cast<string>(&fraction[0]));
        } else if (minutes > cast<ulong>(0)) {
            snprintf(output, 40, "%s%lum%lu%ss", sign, minutes, seconds, cast<string>(&fraction[0]));
        } else {
            snprintf(output, 40, "%s%lu%ss", sign, seconds, cast<string>(&fraction[0]));
        }
        return output;
    }

    frame fromDays(days: long) ret Duration {
        local d: Duration;
        d.milliseconds = checkedTimeScale(days, 86400000);
        return d;
    }

    frame toDays(this: *Duration) ret long {
        return this.milliseconds / 86400000;
    }

    frame isZero(this: *Duration) ret bool {
        return this.milliseconds == 0;
    }

    frame isNegative(this: *Duration) ret bool {
        return this.milliseconds < 0;
    }

    # The magnitude; throws "Duration overflow" for the minimum duration,
    # whose magnitude does not fit.
    frame abs(this: *Duration) ret Duration {
        if (this.milliseconds < 0) {
            if (this.milliseconds == cast<long>(0x8000000000000000)) {
                throw "Duration overflow";
            }
            return Duration.fromMs(-this.milliseconds);
        }
        return *this;
    }

    # The duration multiplied by `factor` (any sign); throws "Duration
    # overflow" when the result does not fit.
    frame scale(this: *Duration, factor: long) ret Duration {
        return Duration.fromMs(checkedTimeScale(this.milliseconds, factor));
    }

    /#
        Parses Go-style durations such as "1h30m", "1.5s", "250ms", "-2m"
        or "1h2m3.25s" (units h, m, s, ms, us and ns, in any order and
        repeatable; each component is truncated to whole microseconds and
        the total to milliseconds), and ISO 8601 durations such as "PT1H30M",
        "P2DT3H" or "PT0.5S" (designators D, then T and H, M, S, in that
        order and at most once each, with a fraction only on the last; days
        count as 24 hours; years, months and weeks are rejected). Every
        number must fit a long, digits of a fraction after the ninth are
        ignored, and the total must fit a Duration, so whatever `format` and
        `formatIso` produce reads back. Returns false, leaving `output`
        unchanged, otherwise.
    #/
    frame parse(text: string, output: *Duration) ret bool {
        if ((text == nullptr) || (output == nullptr)) {
            return false;
        }
        local n: long = strlen(text);
        if (n == cast<long>(0)) {
            return false;
        }
        local i: long = 0;
        local negative: bool = false;
        if ((text[0] == '-') || (text[0] == '+')) {
            negative = text[0] == '-';
            i = 1;
        }
        local total: DurationTotal;
        total.ms = 0;
        total.us = 0;
        # A negative total may reach 2^63 milliseconds.
        total.limit = cast<ulong>(9223372036854775807);
        if (negative) {
            total.limit = total.limit + cast<ulong>(1);
        }
        if ((i < n) && ((text[i] == 'P') || (text[i] == 'p'))) {
            if (!Duration._parseIso(text, i + 1, n, &total)) {
                return false;
            }
        } else if (((n - i) == cast<long>(1)) && (text[i] == '0')) {
            # The bare "0" needs no unit.
        } else if (!Duration._parseGo(text, i, n, &total)) {
            return false;
        }
        local magnitude: ulong = total.ms;
        if (negative) {
            magnitude = cast<ulong>(0) - magnitude;
        }
        *output = Duration.fromMs(cast<long>(magnitude));
        return true;
    }

    frame _parseGo(text: string, start: long, n: long, total: *DurationTotal) ret bool {
        local i: long = start;
        if (i >= n) {
            return false;
        }
        loop (i < n) {
            local number: DurationNumber;
            if (!_durationNumber(text, &i, n, false, &number)) {
                return false;
            }
            if ((number.wholeDigits + number.fractionDigits) == 0) {
                return false;
            }
            # Microseconds per unit; nanoseconds are handled apart.
            local unitUs: ulong = 0;
            if (((i + 1) < n) && (text[i] == 'm') && (text[i + 1] == 's')) {
                unitUs = 1000;
                i = i + 2;
            } else if (((i + 1) < n) && (text[i] == 'u') && (text[i + 1] == 's')) {
                # Whole microseconds; a fraction of one adds nothing.
                i = i + 2;
                if (!total.add(number.whole / cast<ulong>(1000), number.whole % cast<ulong>(1000))) {
                    return false;
                }
                continue;
            } else if (((i + 1) < n) && (text[i] == 'n') && (text[i + 1] == 's')) {
                i = i + 2;
                local micros: ulong = number.whole / cast<ulong>(1000);
                if (!total.add(micros / cast<ulong>(1000), micros % cast<ulong>(1000))) {
                    return false;
                }
                continue;
            } else if ((i < n) && (text[i] == 'h')) {
                unitUs = 3600000000;
                i = i + 1;
            } else if ((i < n) && (text[i] == 'm')) {
                unitUs = 60000000;
                i = i + 1;
            } else if ((i < n) && (text[i] == 's')) {
                unitUs = 1000000;
                i = i + 1;
            } else {
                return false;
            }
            if (!total.addScaled(&number, unitUs / cast<ulong>(1000), true)) {
                return false;
            }
        }
        return true;
    }

    frame _parseIso(text: string, start: long, n: long, total: *DurationTotal) ret bool {
        local i: long = start;
        local inTime: bool = false;
        local timeComponents: int = 0;
        # Designators must appear in the order D, H, M, S: 0 means none yet.
        local lastOrder: int = 0;
        local any: bool = false;
        local sawFraction: bool = false;
        loop (i < n) {
            if ((text[i] == 'T') || (text[i] == 't')) {
                if (inTime) {
                    return false;
                }
                inTime = true;
                i = i + 1;
                continue;
            }
            # Only the last component may carry a fraction.
            if (sawFraction) {
                return false;
            }
            local number: DurationNumber;
            if (!_durationNumber(text, &i, n, true, &number)) {
                return false;
            }
            if ((number.wholeDigits == 0) || (number.separator && (number.fractionDigits == 0)) || (i >= n)) {
                return false;
            }
            local unit: char = text[i];
            i = i + 1;
            local unitMs: ulong = 0;
            local order: int = 0;
            if (!inTime && ((unit == 'D') || (unit == 'd'))) {
                unitMs = 86400000;
                order = 1;
            } else if (inTime && ((unit == 'H') || (unit == 'h'))) {
                unitMs = 3600000;
                order = 2;
            } else if (inTime && ((unit == 'M') || (unit == 'm'))) {
                unitMs = 60000;
                order = 3;
            } else if (inTime && ((unit == 'S') || (unit == 's'))) {
                unitMs = 1000;
                order = 4;
            } else {
                return false;
            }
            if (order <= lastOrder) {
                return false;
            }
            lastOrder = order;
            if (inTime) {
                timeComponents = timeComponents + 1;
            }
            sawFraction = number.separator;
            if (!total.addScaled(&number, unitMs, false)) {
                return false;
            }
            any = true;
        }
        # "P" alone and a "T" with no time component are not durations.
        if (!any || (inTime && (timeComponents == 0))) {
            return false;
        }
        return true;
    }

    # ISO 8601 form such as "PT1H30M", "P1DT2H3.5S" or "PT0S"; a negative
    # duration gets a leading "-". Returns a new string the caller frees.
    frame formatIso(this: *Duration) ret string {
        local text: string = cast<string>(malloc(64));
        if (text == nullptr) {
            return text;
        }
        local magnitude: ulong = cast<ulong>(this.milliseconds);
        local sign: string = "";
        if (this.milliseconds < 0) {
            magnitude = cast<ulong>(0) - magnitude;
            sign = "-";
        }
        local days: ulong = magnitude / cast<ulong>(86400000);
        local rest: ulong = magnitude % cast<ulong>(86400000);
        local hours: ulong = rest / cast<ulong>(3600000);
        rest = rest % cast<ulong>(3600000);
        local minutes: ulong = rest / cast<ulong>(60000);
        rest = rest % cast<ulong>(60000);
        local seconds: ulong = rest / cast<ulong>(1000);
        local millis: ulong = rest % cast<ulong>(1000);
        local at: int = snprintf(text, 64, "%sP", sign);
        if (days > cast<ulong>(0)) {
            at = at + snprintf(text + at, cast<long>(64 - at), "%luD", days);
        }
        if ((hours + minutes + seconds + millis) > cast<ulong>(0)) {
            at = at + snprintf(text + at, cast<long>(64 - at), "T");
            if (hours > cast<ulong>(0)) {
                at = at + snprintf(text + at, cast<long>(64 - at), "%luH", hours);
            }
            if (minutes > cast<ulong>(0)) {
                at = at + snprintf(text + at, cast<long>(64 - at), "%luM", minutes);
            }
            if (millis > cast<ulong>(0)) {
                at = at + snprintf(text + at, cast<long>(64 - at), "%lu.%03luS", seconds, millis);
                # Drop trailing zeros of the fraction.
                loop (text[at - 2] == '0') {
                    text[at - 2] = 'S';
                    at = at - 1;
                }
                text[at] = cast<char>(0);
            } else if (seconds > cast<ulong>(0)) {
                at = at + snprintf(text + at, cast<long>(64 - at), "%luS", seconds);
            }
        } else if (days == cast<ulong>(0)) {
            snprintf(text + at, cast<long>(64 - at), "T0S");
        }
        return text;
    }

    frame toMs(this: *Duration) ret long {
        return this.milliseconds;
    }

    frame toSeconds(this: *Duration) ret long {
        return this.milliseconds / cast<long>(1000);
    }

    frame toMinutes(this: *Duration) ret long {
        return this.milliseconds / (cast<long>(60) * cast<long>(1000));
    }

    frame toHours(this: *Duration) ret long {
        return this.milliseconds / (cast<long>(60) * cast<long>(60) * cast<long>(1000));
    }

    frame __add__(this: *Duration, other: Duration) ret Duration {
        local maximum: long = cast<long>(0x7fffffffffffffff);
        local minimum: long = cast<long>(0x8000000000000000);
        if (((other.milliseconds > 0) && (this.milliseconds > (maximum - other.milliseconds))) || ((other.milliseconds < 0) && (this.milliseconds < (minimum - other.milliseconds)))) {
            throw "Duration overflow";
        }
        return Duration.fromMs(this.milliseconds + other.milliseconds);
    }

    frame __sub__(this: *Duration, other: Duration) ret Duration {
        local maximum: long = cast<long>(0x7fffffffffffffff);
        local minimum: long = cast<long>(0x8000000000000000);
        if (((other.milliseconds < 0) && (this.milliseconds > (maximum + other.milliseconds))) || ((other.milliseconds > 0) && (this.milliseconds < (minimum + other.milliseconds)))) {
            throw "Duration overflow";
        }
        return Duration.fromMs(this.milliseconds - other.milliseconds);
    }

    frame __eq__(this: *Duration, other: *Duration) ret bool {
        return this.milliseconds == other.milliseconds;
    }

    frame __lt__(this: *Duration, other: *Duration) ret bool {
        return this.milliseconds < other.milliseconds;
    }

    frame __gt__(this: *Duration, other: *Duration) ret bool {
        return this.milliseconds > other.milliseconds;
    }

    frame __le__(this: *Duration, other: *Duration) ret bool {
        return this.milliseconds <= other.milliseconds;
    }

    frame __ge__(this: *Duration, other: *Duration) ret bool {
        return this.milliseconds >= other.milliseconds;
    }
}

struct Stopwatch {
    startTime: long,
    running: bool,
    elapsedTime: long,

    frame new() ret Stopwatch {
        local sw: Stopwatch;
        sw.startTime = 0;
        sw.running = false;
        sw.elapsedTime = 0;
        return sw;
    }

    frame start(this: *Stopwatch) {
        this.startTime = Time.monotonicMs();
        this.elapsedTime = 0;
        this.running = true;
    }

    frame elapsed(this: *Stopwatch) ret Duration {
        if (!this.running) {
            return Duration.fromMs(this.elapsedTime);
        }
        local now: long = Time.monotonicMs();
        return Duration.fromMs(now - this.startTime);
    }

    frame elapsedMs(this: *Stopwatch) ret long {
        return this.elapsed().toMs();
    }

    frame stop(this: *Stopwatch) ret Duration {
        local d: Duration = this.elapsed();
        this.running = false;
        this.elapsedTime = d.milliseconds;
        return d;
    }

    frame reset(this: *Stopwatch) {
        this.startTime = 0;
        this.elapsedTime = 0;
        this.running = false;
    }

    frame restart(this: *Stopwatch) {
        this.startTime = Time.monotonicMs();
        this.elapsedTime = 0;
        this.running = true;
    }
}

struct Time {
    # Legacy int timestamp. Throws rather than wrapping outside the int range.
    frame now() ret int {
        local seconds: long = Time.nowSeconds();
        if ((seconds < cast<long>(-2147483648)) || (seconds > cast<long>(2147483647))) {
            throw "Time.now exceeds int range; use Time.nowSeconds";
        }
        return cast<int>(seconds);
    }

    frame nowSeconds() ret long {
        return readClock(0, 1);
    }
    frame nowMs() ret long {
        return readClock(0, 1000);
    }
    frame nowUs() ret long {
        return readClock(0, 1000000);
    }

    # Unspecified epoch, suitable only for differences within this system.
    frame monotonicMs() ret long {
        return readClock(1, 1000);
    }
    frame monotonicUs() ret long {
        return readClock(1, 1000000);
    }

    frame sleep(ms: long) {
        Time.sleepUs(checkedTimeScale(ms, 1000));
    }

    frame sleepUs(usec: long) {
        if (__bpl_sleep_us(usec) != 0) {
            throw "Cannot sleep for requested duration";
        }
    }

    frame sleepSeconds(sec: long) {
        Time.sleepUs(checkedTimeScale(sec, 1000000));
    }

    # Format UTC Unix seconds using the proleptic Gregorian calendar.
    # The caller owns the returned string; out-of-range years throw a string.
    frame formatTimestamp(timestamp: long) ret string {
        local dt: DateTime = DateTime.fromTimestamp(timestamp);
        return dt.format();
    }

    # Measure execution time of a function (returns milliseconds)
    frame measure(action: Lambda<void>()) ret long {
        local start: long = Time.monotonicMs();
        action();
        return Time.monotonicMs() - start;
    }
}

# value * scale for any signs; throws "Duration overflow" when the product
# does not fit. Dividing the limits by the scale only worked for a positive
# scale, and trapped for a zero scale or the minimum long by -1.
frame checkedTimeScale(value: long, scale: long) ret long {
    if ((value == cast<long>(0)) || (scale == cast<long>(0))) {
        return 0;
    }
    local minimum: long = cast<long>(0x8000000000000000);
    if (((value == minimum) && (scale == cast<long>(-1))) || ((scale == minimum) && (value == cast<long>(-1)))) {
        throw "Duration overflow";
    }
    local product: long = value * scale;
    if ((product / scale) != value) {
        throw "Duration overflow";
    }
    return product;
}

frame readClock(monotonic: int, units: int) ret long {
    local result: long = 0;
    if (__bpl_clock(monotonic, units, &result) != 0) {
        throw "Cannot read clock";
    }
    return result;
}
