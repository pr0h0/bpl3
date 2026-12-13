# Decimal: exact fixed-point decimal numbers for money and measurements.
#
# A Decimal is `units / 10^scale` with a signed 64-bit `units` and a scale
# of 0-18 fractional digits, so "12.34" is (1234, 2). Addition and
# subtraction align scales exactly; multiplication adds the scales; division
# and `rescale` round to a requested scale with an explicit rounding mode.
# Every operation throws "Decimal overflow" instead of wrapping.

export [Decimal];
export DECIMAL_ROUND_HALF_EVEN;
export DECIMAL_ROUND_HALF_UP;
export DECIMAL_ROUND_DOWN;
export DECIMAL_ROUND_UP;
export DECIMAL_ROUND_FLOOR;
export DECIMAL_ROUND_CEILING;

import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";

extern strlen(text: string) ret long;

# Banker's rounding: ties go to the even neighbour.
global DECIMAL_ROUND_HALF_EVEN: int = 0;
# Ties away from zero.
global DECIMAL_ROUND_HALF_UP: int = 1;
# Toward zero (truncation).
global DECIMAL_ROUND_DOWN: int = 2;
# Away from zero.
global DECIMAL_ROUND_UP: int = 3;
# Toward negative infinity.
global DECIMAL_ROUND_FLOOR: int = 4;
# Toward positive infinity.
global DECIMAL_ROUND_CEILING: int = 5;

global DECIMAL_MAX_SCALE: int = 18;

frame _decimalPow10(exponent: int) ret long {
    local result: long = 1;
    loop (local i: int = 0; i < exponent; i = i + 1) {
        result = result * 10;
    }
    return result;
}

frame _decimalCheckedMul(a: long, b: long) ret long {
    if ((a == cast<long>(0)) || (b == cast<long>(0))) {
        return 0;
    }
    local minimum: long = cast<long>(-9223372036854775807) - 1;
    if (((a == cast<long>(-1)) && (b == minimum)) || ((b == cast<long>(-1)) && (a == minimum))) {
        throw "Decimal overflow";
    }
    local product: long = a * b;
    if ((product / b) != a) {
        throw "Decimal overflow";
    }
    return product;
}

global DECIMAL_MAX_MAGNITUDE: ulong = 18446744073709551615;

# |value| as an unsigned magnitude (2^63 for the minimum long).
frame _decimalMagnitude(value: long) ret ulong {
    if (value < cast<long>(0)) {
        return cast<ulong>(0) - cast<ulong>(value);
    }
    return cast<ulong>(value);
}

# The long with this magnitude and sign; throws when it does not fit.
frame _decimalSigned(magnitude: ulong, negative: bool) ret long {
    local limit: ulong = cast<ulong>(9223372036854775807);
    if (negative) {
        limit = limit + cast<ulong>(1);
    }
    if (magnitude > limit) {
        throw "Decimal overflow";
    }
    if (negative) {
        return cast<long>(cast<ulong>(0) - magnitude);
    }
    return cast<long>(magnitude);
}

# -1, 0 or 1 as `a` (scale `aScale`) is below, equal to or above `b`
# (scale `bScale`), comparing unsigned magnitudes without overflow.
frame _decimalCompareMagnitudes(a: ulong, aScale: int, b: ulong, bScale: int) ret int {
    if (aScale < bScale) {
        return -_decimalCompareMagnitudes(b, bScale, a, aScale);
    }
    # Compare a with b * 10^(aScale - bScale); a scaled b beyond 64 bits is
    # larger than any a.
    local scaled: ulong = b;
    loop (local i: int = bScale; i < aScale; i = i + 1) {
        if (scaled > (DECIMAL_MAX_MAGNITUDE / cast<ulong>(10))) {
            return -1;
        }
        scaled = scaled * cast<ulong>(10);
    }
    if (a < scaled) {
        return -1;
    }
    if (a > scaled) {
        return 1;
    }
    return 0;
}

# The units of a + b (or a - b when `subtract`) at the larger scale, from
# signed magnitudes so that only a sum that does not fit throws. A scaled
# magnitude beyond 64 bits cannot be cancelled by the other operand, whose
# magnitude is at most 2^63.
frame _decimalSum(a: long, aScale: int, b: long, bScale: int, subtract: bool) ret long {
    local aNegative: bool = a < cast<long>(0);
    local bNegative: bool = (b < cast<long>(0)) != subtract;
    local left: ulong = _decimalMagnitude(a);
    local right: ulong = _decimalMagnitude(b);
    loop (local i: int = aScale; i < bScale; i = i + 1) {
        if (left > (DECIMAL_MAX_MAGNITUDE / cast<ulong>(10))) {
            throw "Decimal overflow";
        }
        left = left * cast<ulong>(10);
    }
    loop (local i: int = bScale; i < aScale; i = i + 1) {
        if (right > (DECIMAL_MAX_MAGNITUDE / cast<ulong>(10))) {
            throw "Decimal overflow";
        }
        right = right * cast<ulong>(10);
    }
    if (aNegative == bNegative) {
        if (left > (DECIMAL_MAX_MAGNITUDE - right)) {
            throw "Decimal overflow";
        }
        return _decimalSigned(left + right, aNegative);
    }
    if (left >= right) {
        return _decimalSigned(left - right, aNegative);
    }
    return _decimalSigned(right - left, bNegative);
}

# numerator * 10^up / (denominator * 10^down) rounded with `mode`, computed
# on unsigned magnitudes by long division so that no intermediate value
# overflows; throws only when the rounded quotient does not fit in a long.
# Callers pass `up` or `down`, not both.
frame _decimalQuotient(numerator: long, denominator: long, up: int, down: int, mode: int) ret long {
    local negative: bool = (numerator < cast<long>(0)) != (denominator < cast<long>(0));
    local divisor: ulong = _decimalMagnitude(denominator);
    # A divisor beyond 64 bits exceeds twice any numerator magnitude.
    local divisorFits: bool = true;
    loop (local i: int = 0; i < down; i = i + 1) {
        if (divisor > (DECIMAL_MAX_MAGNITUDE / cast<ulong>(10))) {
            divisorFits = false;
            break;
        }
        divisor = divisor * cast<ulong>(10);
    }
    local quotient: ulong = 0;
    local remainder: ulong = _decimalMagnitude(numerator);
    if (divisorFits) {
        quotient = remainder / divisor;
        remainder = remainder % divisor;
        loop (local i: int = 0; i < up; i = i + 1) {
            # The next digit is (10 * remainder) / divisor; add the
            # remainder ten times modulo the divisor so nothing overflows.
            local digit: ulong = 0;
            local next: ulong = 0;
            loop (local j: int = 0; j < 10; j = j + 1) {
                if (next >= (divisor - remainder)) {
                    next = next - (divisor - remainder);
                    digit = digit + cast<ulong>(1);
                } else {
                    next = next + remainder;
                }
            }
            if (quotient > ((DECIMAL_MAX_MAGNITUDE - digit) / cast<ulong>(10))) {
                throw "Decimal overflow";
            }
            quotient = (quotient * cast<ulong>(10)) + digit;
            remainder = next;
        }
    }
    if (remainder == cast<ulong>(0)) {
        return _decimalSigned(quotient, negative);
    }
    # Compare 2 * remainder with the divisor without overflow.
    local half: int = -1;
    if (divisorFits) {
        if (remainder > (divisor - remainder)) {
            half = 1;
        } else if (remainder == (divisor - remainder)) {
            half = 0;
        }
    }
    local awayFromZero: bool = false;
    if (mode == DECIMAL_ROUND_HALF_EVEN) {
        awayFromZero = (half > 0) || ((half == 0) && ((quotient % cast<ulong>(2)) != cast<ulong>(0)));
    } else if (mode == DECIMAL_ROUND_HALF_UP) {
        awayFromZero = half >= 0;
    } else if (mode == DECIMAL_ROUND_DOWN) {
        awayFromZero = false;
    } else if (mode == DECIMAL_ROUND_UP) {
        awayFromZero = true;
    } else if (mode == DECIMAL_ROUND_FLOOR) {
        awayFromZero = negative;
    } else if (mode == DECIMAL_ROUND_CEILING) {
        awayFromZero = !negative;
    } else {
        throw "Decimal: unknown rounding mode";
    }
    if (awayFromZero) {
        if (quotient == DECIMAL_MAX_MAGNITUDE) {
            throw "Decimal overflow";
        }
        quotient = quotient + cast<ulong>(1);
    }
    return _decimalSigned(quotient, negative);
}

struct Decimal {
    units: long,
    scale: int,
    frame new(units: long, scale: int) ret Decimal {
        if ((scale < 0) || (scale > DECIMAL_MAX_SCALE)) {
            throw "Decimal scale must be 0-18";
        }
        return Decimal { units: units, scale: scale };
    }

    frame fromLong(value: long) ret Decimal {
        return Decimal { units: value, scale: 0 };
    }

    frame zero() ret Decimal {
        return Decimal { units: 0, scale: 0 };
    }

    # Parses "-12.340", "+3", ".5" or "7." keeping the written scale.
    frame parse(text: string) ret Option<Decimal> {
        if (text == nullptr) {
            return Option<Decimal>.None;
        }
        local n: long = strlen(text);
        local i: long = 0;
        local negative: bool = false;
        if ((n > cast<long>(0)) && ((text[0] == '-') || (text[0] == '+'))) {
            negative = text[0] == '-';
            i = 1;
        }
        # The magnitude may reach 2^63 when the value is negative.
        local limit: ulong = cast<ulong>(9223372036854775807);
        if (negative) {
            limit = limit + cast<ulong>(1);
        }
        local magnitude: ulong = 0;
        local scale: int = 0;
        local digits: int = 0;
        local seenPoint: bool = false;
        loop (i < n) {
            local c: char = text[i];
            if ((c == '.') && !seenPoint) {
                seenPoint = true;
                i = i + 1;
                continue;
            }
            if ((c < '0') || (c > '9')) {
                return Option<Decimal>.None;
            }
            if (seenPoint) {
                if (scale == DECIMAL_MAX_SCALE) {
                    return Option<Decimal>.None;
                }
                scale = scale + 1;
            }
            local digit: ulong = cast<ulong>(cast<int>(c) - 48);
            if (magnitude > ((limit - digit) / cast<ulong>(10))) {
                return Option<Decimal>.None;
            }
            magnitude = (magnitude * cast<ulong>(10)) + digit;
            digits = digits + 1;
            i = i + 1;
        }
        if (digits == 0) {
            return Option<Decimal>.None;
        }
        return Option<Decimal>.Some(Decimal { units: _decimalSigned(magnitude, negative), scale: scale });
    }

    # Rounds `value * 10^scale` (computed in double precision) half-even,
    # so 2.675 at scale 2 gives 2.68 because 2.675 * 100.0 is exactly 267.5.
    frame fromFloat(value: float, scale: int) ret Decimal {
        if ((scale < 0) || (scale > DECIMAL_MAX_SCALE)) {
            throw "Decimal scale must be 0-18";
        }
        local scaled: float = value * cast<float>(_decimalPow10(scale));
        if ((scaled != scaled) || (scaled > 9223372036854775000.0) || (scaled < -9223372036854775000.0)) {
            throw "Decimal overflow";
        }
        local whole: long = cast<long>(scaled);
        local fraction: float = scaled - cast<float>(whole);
        if ((fraction > 0.5) || ((fraction == 0.5) && ((whole % 2) != cast<long>(0)))) {
            whole = whole + 1;
        } else if ((fraction < -0.5) || ((fraction == -0.5) && ((whole % 2) != cast<long>(0)))) {
            whole = whole - 1;
        }
        return Decimal { units: whole, scale: scale };
    }

    frame toFloat(this: *Decimal) ret float {
        return cast<float>(this.units) / cast<float>(_decimalPow10(this.scale));
    }

    # The same value at a larger scale (exact), or rounded to a smaller one.
    frame rescale(this: *Decimal, scale: int, mode: int) ret Decimal {
        if ((scale < 0) || (scale > DECIMAL_MAX_SCALE)) {
            throw "Decimal scale must be 0-18";
        }
        if (scale >= this.scale) {
            return Decimal { units: _decimalCheckedMul(this.units, _decimalPow10(scale - this.scale)), scale: scale };
        }
        return Decimal { units: _decimalQuotient(this.units, 1, 0, this.scale - scale, mode), scale: scale };
    }

    # Rounds to `scale` digits with banker's rounding.
    frame round(this: *Decimal, scale: int) ret Decimal {
        return this.rescale(scale, DECIMAL_ROUND_HALF_EVEN);
    }

    frame add(this: *Decimal, other: *Decimal) ret Decimal {
        local scale: int = this.scale;
        if (other.scale > scale) {
            scale = other.scale;
        }
        return Decimal { units: _decimalSum(this.units, this.scale, other.units, other.scale, false), scale: scale };
    }

    frame subtract(this: *Decimal, other: *Decimal) ret Decimal {
        local scale: int = this.scale;
        if (other.scale > scale) {
            scale = other.scale;
        }
        return Decimal { units: _decimalSum(this.units, this.scale, other.units, other.scale, true), scale: scale };
    }

    frame negate(this: *Decimal) ret Decimal {
        return Decimal { units: _decimalCheckedMul(this.units, -1), scale: this.scale };
    }

    frame abs(this: *Decimal) ret Decimal {
        if (this.units < cast<long>(0)) {
            return this.negate();
        }
        return *this;
    }

    # The exact product; its scale is the sum of the scales (at most 18).
    frame multiply(this: *Decimal, other: *Decimal) ret Decimal {
        local scale: int = this.scale + other.scale;
        if (scale > DECIMAL_MAX_SCALE) {
            throw "Decimal overflow";
        }
        return Decimal { units: _decimalCheckedMul(this.units, other.units), scale: scale };
    }

    # The quotient rounded to `scale` digits with `mode`. Throws on division
    # by zero.
    frame divide(this: *Decimal, other: *Decimal, scale: int, mode: int) ret Decimal {
        if (other.units == cast<long>(0)) {
            throw "Decimal division by zero";
        }
        if ((scale < 0) || (scale > DECIMAL_MAX_SCALE)) {
            throw "Decimal scale must be 0-18";
        }
        # units = this.units * 10^(scale + other.scale - this.scale) / other.units
        local shift: int = (scale + other.scale) - this.scale;
        if (shift >= 0) {
            return Decimal { units: _decimalQuotient(this.units, other.units, shift, 0, mode), scale: scale };
        }
        return Decimal { units: _decimalQuotient(this.units, other.units, 0, -shift, mode), scale: scale };
    }

    # Multiplies by a whole number.
    frame multiplyLong(this: *Decimal, factor: long) ret Decimal {
        return Decimal { units: _decimalCheckedMul(this.units, factor), scale: this.scale };
    }

    # Splits into `parts` amounts at this scale that differ by at most one
    # unit and sum exactly to this value (earlier parts get the extra units).
    frame allocate(this: *Decimal, parts: int, index: int) ret Decimal {
        if ((parts < 1) || (index < 0) || (index >= parts)) {
            throw "Decimal.allocate: bad part";
        }
        local share: long = this.units / cast<long>(parts);
        local remainder: long = this.units % cast<long>(parts);
        local units: long = share;
        if (remainder > cast<long>(0)) {
            if (cast<long>(index) < remainder) {
                units = units + 1;
            }
        } else if (remainder < cast<long>(0)) {
            if (cast<long>(index) < -remainder) {
                units = units - 1;
            }
        }
        return Decimal { units: units, scale: this.scale };
    }

    # Numeric comparison regardless of scale: negative, zero or positive.
    frame compare(this: *Decimal, other: *Decimal) ret int {
        local left: int = this.sign();
        local right: int = other.sign();
        if (left != right) {
            if (left < right) {
                return -1;
            }
            return 1;
        }
        if (left == 0) {
            return 0;
        }
        local order: int = _decimalCompareMagnitudes(_decimalMagnitude(this.units), this.scale, _decimalMagnitude(other.units), other.scale);
        return order * left;
    }

    # -1, 0 or 1 by the sign of the value.
    frame sign(this: *Decimal) ret int {
        if (this.units < cast<long>(0)) {
            return -1;
        }
        if (this.units > cast<long>(0)) {
            return 1;
        }
        return 0;
    }

    frame equals(this: *Decimal, other: *Decimal) ret bool {
        return this.compare(other) == 0;
    }

    frame isZero(this: *Decimal) ret bool {
        return this.units == cast<long>(0);
    }

    frame isNegative(this: *Decimal) ret bool {
        return this.units < cast<long>(0);
    }

    # The value with trailing fractional zeros removed ("1.500" -> "1.5").
    frame normalize(this: *Decimal) ret Decimal {
        local units: long = this.units;
        local scale: int = this.scale;
        loop ((scale > 0) && ((units % 10) == cast<long>(0))) {
            units = units / 10;
            scale = scale - 1;
        }
        return Decimal { units: units, scale: scale };
    }

    # Text with exactly `scale` fractional digits, e.g. "-0.05". Returns a
    # new String the caller destroys.
    frame toString(this: *Decimal) ret String {
        local out: StringBuilder = StringBuilder.new(24);
        local magnitude: ulong = cast<ulong>(this.units);
        if (this.units < cast<long>(0)) {
            magnitude = cast<ulong>(0) - magnitude;
            out.appendChar('-');
        }
        local digits: char[24];
        local count: int = 0;
        loop {
            digits[count] = cast<char>(cast<int>(magnitude % cast<ulong>(10)) + 48);
            count = count + 1;
            magnitude = magnitude / cast<ulong>(10);
            if (magnitude == cast<ulong>(0)) {
                break;
            }
        }
        # Ensure at least one digit before the point.
        loop (count <= this.scale) {
            digits[count] = '0';
            count = count + 1;
        }
        loop (local i: int = count - 1; i >= 0; i = i - 1) {
            out.appendChar(digits[i]);
            if ((i == this.scale) && (this.scale > 0)) {
                out.appendChar('.');
            }
        }
        local result: String;
        result.data = out.buffer;
        result.length = out.length;
        return result;
    }
}
