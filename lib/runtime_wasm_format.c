/**
 * printf-style formatting for WebAssembly builds, which link no C library.
 *
 * `snprintf` and `sprintf` write to memory, so they work in freestanding
 * modules too. The hosted printf family (runtime_wasm_host.ll) passes its
 * arguments to `__bpl_vformat` with a writer that calls the host.
 *
 * The output matches C for the conversions d i u x X o c s p f F e E g G and
 * %, with their flags, widths and precisions. Doubles are converted exactly
 * and rounded half to even. BPL's `long` is 64 bits on every target, so `l`,
 * `ll`, `z`, `j` and `t` all read 64-bit arguments. Any other specifier is
 * copied to the output and reads no argument.
 *
 * The file uses no headers: a wasm toolchain need not have any.
 */

typedef __builtin_va_list va_list;
typedef unsigned int u32;
typedef unsigned long long u64;

typedef void (*bpl_writer)(int fd, const char *data, int length);

typedef struct {
  /** Receives buffered output, or null when writing to memory. */
  bpl_writer write;
  int fd;
  char *dest;
  /** Bytes that fit in `dest`, without the terminating NUL. */
  u64 capacity;
  /** Bytes produced so far, including those that did not fit. */
  u64 length;
  u32 buffered;
  char buffer[128];
} Sink;

typedef struct {
  int left, plus, space, alternate, zero;
  int width;
  /** -1 when the specifier has none. */
  int precision;
} Spec;

enum {
  /** 2^-1074 times 2^53 - 1 has 767 significant digits. */
  MAX_DIGITS = 774,
  LIMBS = MAX_DIGITS / 9,
  LIMB_BASE = 1000000000,
};

static void flush(Sink *sink) {
  if (sink->buffered > 0) sink->write(sink->fd, sink->buffer, (int)sink->buffered);
  sink->buffered = 0;
}

static void put(Sink *sink, char c) {
  if (!sink->write) {
    if (sink->length < sink->capacity) sink->dest[sink->length] = c;
  } else {
    if (sink->buffered == sizeof sink->buffer) flush(sink);
    sink->buffer[sink->buffered++] = c;
  }
  sink->length++;
}

static void put_bytes(Sink *sink, const char *data, u32 length) {
  if (sink->write && length > sizeof sink->buffer) {
    flush(sink);
    sink->write(sink->fd, data, (int)length);
    sink->length += length;
    return;
  }
  for (u32 i = 0; i < length; i++) put(sink, data[i]);
}

static void repeat(Sink *sink, char c, int count) {
  for (; count > 0; count--) put(sink, c);
}

static u32 text_length(const char *text) {
  u32 length = 0;
  while (text[length]) length++;
  return length;
}

/**
 * Writes the padding and `prefix` (a sign or 0x) before a body of `length`
 * bytes, and returns the padding to write after it.
 */
static int begin_field(Sink *sink, const Spec *spec, const char *prefix,
                       int length, int zero_pad) {
  int prefix_length = (int)text_length(prefix);
  int padding = spec->width - prefix_length - length;
  if (!spec->left && !zero_pad) repeat(sink, ' ', padding);
  put_bytes(sink, prefix, (u32)prefix_length);
  if (!spec->left && zero_pad) repeat(sink, '0', padding);
  return spec->left ? padding : 0;
}

static void format_text(Sink *sink, const Spec *spec, const char *text,
                        u32 length) {
  int after = begin_field(sink, spec, "", (int)length, 0);
  put_bytes(sink, text, length);
  repeat(sink, ' ', after);
}

static const char *sign_of(const Spec *spec, int negative) {
  return negative ? "-" : spec->plus ? "+" : spec->space ? " " : "";
}

static void format_integer(Sink *sink, const Spec *spec, u64 value, u32 base,
                           int uppercase, const char *prefix) {
  const char *digits = uppercase ? "0123456789ABCDEF" : "0123456789abcdef";
  char text[24];
  int start = sizeof text;
  for (u64 rest = value; rest > 0; rest /= base) text[--start] = digits[rest % base];
  int count = (int)sizeof text - start;

  int minimum = spec->precision < 0 ? 1 : spec->precision;
  if (base == 8 && spec->alternate && minimum <= count) minimum = count + 1;
  int zeros = minimum > count ? minimum - count : 0;
  int after = begin_field(sink, spec, prefix, zeros + count,
                          spec->zero && spec->precision < 0);
  repeat(sink, '0', zeros);
  put_bytes(sink, text + start, (u32)count);
  repeat(sink, ' ', after);
}

/** A nonnegative number: 0.d1d2d3... times 10 to the power `point`. */
typedef struct {
  char digits[MAX_DIGITS + 1];
  int count;
  int point;
} Decimal;

static u32 multiply(u32 *limbs, u32 used, u32 factor) {
  u64 carry = 0;
  for (u32 i = 0; i < used; i++) {
    u64 product = (u64)limbs[i] * factor + carry;
    limbs[i] = (u32)(product % LIMB_BASE);
    carry = product / LIMB_BASE;
  }
  for (; carry > 0; carry /= LIMB_BASE) limbs[used++] = (u32)(carry % LIMB_BASE);
  return used;
}

/** Every digit of the finite number whose IEEE bits are `bits`. */
static void to_decimal(u64 bits, Decimal *out) {
  u64 mantissa = bits & 0xfffffffffffffULL;
  int exponent = (int)(bits >> 52 & 0x7ff);
  if (exponent > 0) mantissa |= 1ULL << 52;
  else exponent = 1;
  exponent -= 1075;

  out->count = 0;
  out->point = 1;
  if (mantissa == 0) return;
  while (exponent < 0 && (mantissa & 1) == 0) {
    mantissa >>= 1;
    exponent++;
  }

  // m * 2^e is an integer when e >= 0; otherwise it is m * 5^-e / 10^-e.
  u32 limbs[LIMBS + 2];
  u32 used = 0;
  for (u64 rest = mantissa; rest > 0; rest /= LIMB_BASE)
    limbs[used++] = (u32)(rest % LIMB_BASE);
  for (int left = exponent; left > 0; left -= 29)
    used = multiply(limbs, used, 1u << (left < 29 ? left : 29));
  int fives = exponent < 0 ? -exponent : 0;
  for (; fives >= 13; fives -= 13) used = multiply(limbs, used, 1220703125u);
  for (; fives > 0; fives--) used = multiply(limbs, used, 5);

  for (u32 i = used; i-- > 0;) {
    for (u32 unit = LIMB_BASE / 10; unit > 0; unit /= 10) {
      char digit = (char)('0' + limbs[i] / unit % 10);
      if (out->count > 0 || digit != '0') out->digits[out->count++] = digit;
    }
  }
  out->point = out->count + (exponent < 0 ? exponent : 0);
}

/** Keeps the first `keep` digits, rounding half to even. */
static void round_decimal(Decimal *number, int keep) {
  if (keep >= number->count) return;
  if (keep < 0) {
    number->count = 0;
    return;
  }
  int up = number->digits[keep] > '5';
  if (number->digits[keep] == '5') {
    for (int i = keep + 1; i < number->count && !up; i++)
      up = number->digits[i] != '0';
    if (!up) up = keep > 0 && (number->digits[keep - 1] - '0') % 2 == 1;
  }
  number->count = keep;
  if (!up) return;
  int i = keep;
  while (i > 0 && number->digits[i - 1] == '9') number->digits[--i] = '0';
  if (i > 0) {
    number->digits[i - 1]++;
    return;
  }
  // 9.99 became 10.0: the digits are 1 followed by zeros.
  number->digits[0] = '1';
  if (keep == 0) number->count = 1;
  number->point++;
}

static char digit_at(const Decimal *number, int index) {
  return index >= 0 && index < number->count ? number->digits[index] : '0';
}

static void format_double(Sink *sink, const Spec *spec, double value,
                          char conversion) {
  u64 bits;
  __builtin_memcpy(&bits, &value, sizeof bits);
  const char *sign = sign_of(spec, (int)(bits >> 63));
  bits &= ~(1ULL << 63);
  int uppercase = conversion < 'a';
  char kind = uppercase ? (char)(conversion + 32) : conversion;

  if (bits >= 0x7ffULL << 52) {
    int infinite = bits == 0x7ffULL << 52;
    int after = begin_field(sink, spec, sign, 3, 0);
    put_bytes(sink, infinite ? uppercase ? "INF" : "inf" : uppercase ? "NAN" : "nan", 3);
    repeat(sink, ' ', after);
    return;
  }

  Decimal number;
  to_decimal(bits, &number);
  int precision = spec->precision < 0 ? 6 : spec->precision;
  if (kind == 'g') {
    if (precision == 0) precision = 1;
    round_decimal(&number, precision);
    int magnitude = number.count > 0 ? number.point - 1 : 0;
    kind = magnitude < -4 || magnitude >= precision ? 'e' : 'f';
    precision -= kind == 'e' ? 1 : magnitude + 1;
    if (!spec->alternate) {
      // Digits past the last nonzero one are not printed.
      int last = number.count;
      while (last > 0 && number.digits[last - 1] == '0') last--;
      int needed = last - (kind == 'e' ? 1 : number.point);
      if (needed < 0) needed = 0;
      if (precision > needed) precision = needed;
    }
  } else {
    // A precision far past the last digit only appends zeros.
    int keep = kind == 'e' ? 1 : number.point;
    if (precision < MAX_DIGITS * 2) round_decimal(&number, keep + precision);
  }

  if (number.count == 0) number.point = 1;
  int dot = precision > 0 || spec->alternate;
  if (kind == 'f') {
    int whole = number.point > 0 ? number.point : 1;
    int after = begin_field(sink, spec, sign, whole + dot + precision, spec->zero);
    for (int i = number.point - whole; i < number.point; i++)
      put(sink, digit_at(&number, i));
    if (dot) put(sink, '.');
    for (int i = 0; i < precision; i++) put(sink, digit_at(&number, number.point + i));
    repeat(sink, ' ', after);
    return;
  }

  int exponent = number.point - 1;
  int magnitude = exponent < 0 ? -exponent : exponent;
  int after = begin_field(sink, spec, sign,
                          1 + dot + precision + (magnitude >= 100 ? 5 : 4),
                          spec->zero);
  put(sink, digit_at(&number, 0));
  if (dot) put(sink, '.');
  for (int i = 1; i <= precision; i++) put(sink, digit_at(&number, i));
  put(sink, uppercase ? 'E' : 'e');
  put(sink, exponent < 0 ? '-' : '+');
  if (magnitude >= 100) put(sink, (char)('0' + magnitude / 100));
  put(sink, (char)('0' + magnitude / 10 % 10));
  put(sink, (char)('0' + magnitude % 10));
  repeat(sink, ' ', after);
}

static int parse_number(const char **cursor) {
  int value = 0;
  for (; **cursor >= '0' && **cursor <= '9'; (*cursor)++)
    if (value < 100000000) value = value * 10 + (**cursor - '0');
  return value;
}

static void format(Sink *sink, const char *text, va_list arguments) {
  while (*text) {
    if (*text != '%') {
      const char *start = text;
      while (*text && *text != '%') text++;
      put_bytes(sink, start, (u32)(text - start));
      continue;
    }

    const char *start = text++;
    Spec spec = {0, 0, 0, 0, 0, 0, -1};
    for (;; text++) {
      if (*text == '-') spec.left = 1;
      else if (*text == '+') spec.plus = 1;
      else if (*text == ' ') spec.space = 1;
      else if (*text == '#') spec.alternate = 1;
      else if (*text == '0') spec.zero = 1;
      else break;
    }
    // Not yet consumed: an unknown specifier must not read arguments.
    int star_width = *text == '*';
    if (star_width) text++;
    else spec.width = parse_number(&text);
    int star_precision = 0;
    if (*text == '.') {
      text++;
      star_precision = *text == '*';
      if (star_precision) text++;
      else spec.precision = parse_number(&text);
    }
    int wide = 0, half = 0;
    for (; *text == 'h'; text++) half++;
    if (!half)
      for (; *text == 'l' || *text == 'z' || *text == 'j' || *text == 't'; text++)
        wide = 1;

    char conversion = *text;
    const char *known = "diuxXocspfFeEgG%";
    while (*known && *known != conversion) known++;
    if (!conversion || !*known) {
      if (conversion) text++;
      put_bytes(sink, start, (u32)(text - start));
      continue;
    }
    text++;

    if (star_width) {
      spec.width = __builtin_va_arg(arguments, int);
      if (spec.width < 0) {
        spec.left = 1;
        spec.width = -spec.width;
      }
    }
    if (star_precision) {
      spec.precision = __builtin_va_arg(arguments, int);
      if (spec.precision < 0) spec.precision = -1;
    }

    switch (conversion) {
      case '%':
        put(sink, '%');
        break;
      case 'c': {
        char c = (char)__builtin_va_arg(arguments, int);
        format_text(sink, &spec, &c, 1);
        break;
      }
      case 's': {
        const char *value = __builtin_va_arg(arguments, const char *);
        if (!value) value = spec.precision >= 0 && spec.precision < 6 ? "" : "(null)";
        u32 length = 0;
        while ((spec.precision < 0 || length < (u32)spec.precision) && value[length])
          length++;
        format_text(sink, &spec, value, length);
        break;
      }
      case 'p': {
        u32 address = (u32)__builtin_va_arg(arguments, void *);
        if (address) format_integer(sink, &spec, address, 16, 0, "0x");
        else format_text(sink, &spec, "(nil)", 5);
        break;
      }
      case 'd':
      case 'i': {
        long long value = wide ? __builtin_va_arg(arguments, long long)
                               : __builtin_va_arg(arguments, int);
        if (half == 1) value = (short)value;
        if (half > 1) value = (signed char)value;
        u64 magnitude = value < 0 ? -(u64)value : (u64)value;
        format_integer(sink, &spec, magnitude, 10, 0, sign_of(&spec, value < 0));
        break;
      }
      case 'u':
      case 'o':
      case 'x':
      case 'X': {
        u64 value = wide ? __builtin_va_arg(arguments, u64)
                         : __builtin_va_arg(arguments, u32);
        if (half == 1) value = (unsigned short)value;
        if (half > 1) value = (unsigned char)value;
        int uppercase = conversion == 'X';
        int hex = uppercase || conversion == 'x';
        const char *prefix =
            hex && spec.alternate && value ? uppercase ? "0X" : "0x" : "";
        format_integer(sink, &spec, value, hex ? 16 : conversion == 'o' ? 8 : 10,
                       uppercase, prefix);
        break;
      }
      default:
        format_double(sink, &spec, __builtin_va_arg(arguments, double), conversion);
    }
  }
}

static int format_memory(char *dest, u64 size, const char *text,
                         va_list arguments) {
  Sink sink;
  sink.write = 0;
  sink.dest = dest;
  sink.capacity = size > 0 ? size - 1 : 0;
  sink.length = 0;
  format(&sink, text, arguments);
  if (size > 0) dest[sink.length < sink.capacity ? sink.length : sink.capacity] = 0;
  return (int)sink.length;
}

/** Formats to `write(fd, ...)` and returns the number of bytes written. */
int __bpl_vformat(bpl_writer write, int fd, const char *text, va_list arguments) {
  Sink sink;
  sink.write = write;
  sink.fd = fd;
  sink.length = 0;
  sink.buffered = 0;
  format(&sink, text, arguments);
  flush(&sink);
  return (int)sink.length;
}

// `size` is 64 bits because BPL declares it `long`. The C names need an
// assembler label, as the compiler knows them with another prototype.
__attribute__((weak)) int bpl_snprintf(char *dest, u64 size, const char *text, ...)
    __asm__("snprintf");
__attribute__((weak)) int bpl_sprintf(char *dest, const char *text, ...)
    __asm__("sprintf");

int bpl_snprintf(char *dest, u64 size, const char *text, ...) {
  va_list arguments;
  __builtin_va_start(arguments, text);
  int length = format_memory(dest, size, text, arguments);
  __builtin_va_end(arguments);
  return length;
}

int bpl_sprintf(char *dest, const char *text, ...) {
  va_list arguments;
  __builtin_va_start(arguments, text);
  int length = format_memory(dest, ~0ULL, text, arguments);
  __builtin_va_end(arguments);
  return length;
}
