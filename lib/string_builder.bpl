# StringBuilder - Efficient string building with dynamic buffer

export [StringBuilder];

extern malloc(size: long) ret *void;
extern free(ptr: *void) ret void;
extern memcpy(dest: *void, src: *void, n: long) ret *void;
extern strlen(s: string) ret long;
extern strcpy(dst: string, src: string) ret string;
extern strcat(dst: string, src: string) ret string;
extern snprintf(dst: string, size: long, format: string, ...) ret int;

import [String] from "std/string.bpl";

struct StringBuilder {
    buffer: string,
    length: int,
    capacity: int,
    /#
        Creates a new StringBuilder with specified initial capacity
    #/
    frame new(initial_capacity: int) ret StringBuilder {
        # A negative capacity reached malloc as a huge size_t, which returned
        # null, and the terminator below was then written through it.
        if (initial_capacity < 0) {
            initial_capacity = 0;
        }
        local sb: StringBuilder;
        sb.capacity = initial_capacity;
        sb.length = 0;
        sb.buffer = cast<string>(malloc(cast<long>(initial_capacity) + cast<long>(1)));
        if (sb.buffer == nullptr) {
            throw "StringBuilder allocation failed";
        }
        sb.buffer[0] = cast<char>(0); # Null terminator
        return sb;
    }

    /#
        Creates a new StringBuilder with default capacity of 256
    #/
    frame newDefault() ret StringBuilder {
        return StringBuilder.new(256);
    }

    /#
        Destroys the StringBuilder and frees memory
    #/
    frame destroy(this: *StringBuilder) {
        if (this.buffer != nullptr) {
            free(cast<*void>(this.buffer));
            this.buffer = nullptr;
        }
        this.length = 0;
        this.capacity = 0;
    }

    /#
        Ensures the buffer has enough capacity for additional bytes
    #/
    frame ensureCapacity(this: *StringBuilder, additional: int) {
        # The running total and the doubled capacity both leave the int range
        # for a large builder, so the sizes are computed in long and the
        # request is refused before it can wrap into a small allocation.
        local needed: long = cast<long>(this.length) + cast<long>(additional);
        if (needed > cast<long>(2147483646)) {
            throw "StringBuilder capacity exceeded";
        }
        if (needed >= cast<long>(this.capacity)) {
            # Grow to at least double the current capacity or needed size
            local new_capacity: long = cast<long>(this.capacity) * cast<long>(2);
            if (new_capacity < needed) {
                new_capacity = needed + cast<long>(1);
            }
            if (new_capacity > cast<long>(2147483646)) {
                new_capacity = cast<long>(2147483646);
            }
            local new_buffer: string = cast<string>(malloc(new_capacity + cast<long>(1)));
            if (new_buffer == nullptr) {
                throw "StringBuilder allocation failed";
            }

            # Copy old content
            if (this.buffer != nullptr) {
                memcpy(cast<*void>(new_buffer), cast<*void>(this.buffer), cast<long>(this.length));
                free(cast<*void>(this.buffer));
            }
            this.buffer = new_buffer;
            this.capacity = cast<int>(new_capacity);
            this.buffer[this.length] = cast<char>(0); # Null terminator
        }
    }

    /#
        Appends a C-string to the builder
    #/
    frame append(this: *StringBuilder, str: string) {
        if (str == nullptr) {
            return;
        }
        local source_length: long = strlen(str);
        if (source_length > (cast<long>(2147483646) - cast<long>(this.length))) {
            throw "StringBuilder capacity exceeded";
        }
        local str_len: int = cast<int>(source_length);
        # toString() borrows this buffer. Save an offset before growth can
        # free it, then resolve the source against the replacement buffer.
        local offset: long = -1;
        local source_address: ulong = cast<ulong>(str);
        local buffer_address: ulong = cast<ulong>(this.buffer);
        if ((this.buffer != nullptr) && (source_address >= buffer_address)) {
            local distance: ulong = source_address - buffer_address;
            if (distance <= cast<ulong>(this.length)) {
                offset = cast<long>(distance);
            }
        }
        this.ensureCapacity(str_len);
        if (offset >= cast<long>(0)) {
            str = this.buffer + offset;
        }

        # Copy the string
        local i: int = 0;
        loop (i < str_len) {
            this.buffer[this.length + i] = str[i];
            i = i + 1;
        }

        this.length = this.length + str_len;
        this.buffer[this.length] = cast<char>(0); # Null terminator
    }

    /#
        Appends `size` bytes from `data`, which may contain NUL bytes
        (toString() then stops at the first one; use length for the
        rest). The data must not point into this builder.
    #/
    frame appendBytes(this: *StringBuilder, data: string, size: long) {
        if ((data == nullptr) || (size <= cast<long>(0))) {
            return;
        }
        if (size > (cast<long>(2147483646) - cast<long>(this.length))) {
            throw "StringBuilder capacity exceeded";
        }
        this.ensureCapacity(cast<int>(size));
        memcpy(cast<*void>(this.buffer + cast<long>(this.length)), cast<*void>(data), size);
        this.length = this.length + cast<int>(size);
        this.buffer[this.length] = cast<char>(0);
    }

    /#
        Appends a String object to the builder
    #/
    frame appendString(this: *StringBuilder, str: String) {
        this.append(str.toString());
    }

    /#
        Appends a single character to the builder
    #/
    frame appendChar(this: *StringBuilder, ch: char) {
        this.ensureCapacity(1);
        this.buffer[this.length] = ch;
        this.length = this.length + 1;
        this.buffer[this.length] = cast<char>(0); # Null terminator
    }

    /#
        Appends an integer to the builder
    #/
    frame appendInt(this: *StringBuilder, value: int) {
        # Convert int to string manually
        # Handle negative numbers
        local is_negative: bool = false;
        local abs_value: long = cast<long>(value);

        if (value < 0) {
            is_negative = true;
            # Widen before negation: INT_MIN has no positive int counterpart.
            abs_value = -abs_value;
        }
        # Count digits
        local temp: long = abs_value;
        local digit_count: int = 0;
        if (temp == 0) {
            digit_count = 1;
        } else {
            loop (temp > 0) {
                digit_count = digit_count + 1;
                temp = temp / 10;
            }
        }

        # Add space for minus sign if needed
        local total_len: int = digit_count;
        if (is_negative) {
            total_len = total_len + 1;
        }
        this.ensureCapacity(total_len);

        # Write minus sign
        if (is_negative) {
            this.buffer[this.length] = cast<char>(45); # '-'
            this.length = this.length + 1;
        }
        # Write digits in reverse order
        local pos: int = (this.length + digit_count) - 1;
        local val: long = abs_value;
        if (val == 0) {
            this.buffer[this.length] = cast<char>(48); # '0'
            this.length = this.length + 1;
        } else {
            loop (val > 0) {
                local digit: int = cast<int>(val % 10);
                this.buffer[pos] = cast<char>(48 + digit); # '0' + digit
                pos = pos - 1;
                val = val / 10;
            }
            this.length = this.length + digit_count;
        }

        this.buffer[this.length] = cast<char>(0); # Null terminator
    }

    /#
        Clears the builder without freeing memory
    #/
    frame clear(this: *StringBuilder) {
        this.length = 0;
        if (this.buffer != nullptr) {
            this.buffer[0] = cast<char>(0);
        }
    }

    /#
        Shortens the contents to their first `length` bytes, keeping the
        memory. Throws when `length` is negative or past the end.
    #/
    frame truncate(this: *StringBuilder, length: int) {
        if ((length < 0) || (length > this.length)) {
            throw "StringBuilder.truncate: length out of range";
        }
        this.length = length;
        if (this.buffer != nullptr) {
            this.buffer[length] = cast<char>(0);
        }
    }

    /#
        Returns the current length
    #/
    frame len(this: *StringBuilder) ret int {
        return this.length;
    }

    /#
        Borrows the current buffer. Growth or destruction invalidates it.
    #/
    # Appends a `long` in decimal.
    frame appendLong(this: *StringBuilder, value: long) {
        local digits: char[24];
        snprintf(cast<string>(&digits[0]), 24, "%ld", value);
        this.append(cast<string>(&digits[0]));
    }

    # Appends a floating-point value in its shortest `%g` form (`0.25`,
    # `1e+20`, `inf`, `nan`).
    frame appendFloat(this: *StringBuilder, value: float) {
        local text: char[32];
        snprintf(cast<string>(&text[0]), 32, "%g", value);
        this.append(cast<string>(&text[0]));
    }

    # Appends a floating-point value with exactly `decimals` digits after the
    # point (0 to 17), rounded; other counts are clamped to that range.
    frame appendFixed(this: *StringBuilder, value: float, decimals: int) {
        if (decimals < 0) {
            decimals = 0;
        }
        if (decimals > 17) {
            decimals = 17;
        }
        # The largest double has 309 integer digits.
        local text: char[352];
        snprintf(cast<string>(&text[0]), 352, "%.*f", decimals, value);
        this.append(cast<string>(&text[0]));
    }

    # Appends `true` or `false`.
    frame appendBool(this: *StringBuilder, value: bool) {
        if (value) {
            this.append("true");
        } else {
            this.append("false");
        }
    }

    frame toString(this: *StringBuilder) ret string {
        return this.buffer;
    }

    # Operator overloading: Append with << operator
    # Returns the builder itself so `sb << a << b` appends to the same buffer.
    frame __lshift__(this: *StringBuilder, str: string) ret *StringBuilder {
        this.append(str);
        return this;
    }
}
