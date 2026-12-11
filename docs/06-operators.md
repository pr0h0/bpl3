# Operators

This guide covers all operators available in BPL, their precedence, associativity, and usage patterns.

## Table of Contents

- [Operator Precedence](#operator-precedence)
- [Arithmetic Operators](#arithmetic-operators)
- [Comparison Operators](#comparison-operators)
- [Logical Operators](#logical-operators)
- [Bitwise Operators](#bitwise-operators)
- [Assignment Operators](#assignment-operators)
- [Compound Assignment](#compound-assignment)
- [Pointer Operators](#pointer-operators)
- [Cast Operator](#cast-operator)
- [Ternary Operator](#ternary-operator)
- [Member Access](#member-access)
- [Subscript Operator](#subscript-operator)
- [Type Operators](#type-operators)
- [Sizeof Operator](#sizeof-operator)
- [Offsetof Operator](#offsetof-operator)
- [Typeof Operator](#typeof-operator)

## Operator Precedence

BPL operators follow C-like precedence rules. Higher precedence operators bind more tightly.

| Precedence  | Operators                                                 | Description                           | Associativity |
| ----------- | --------------------------------------------------------- | ------------------------------------- | ------------- |
| 1 (highest) | `()` `[]` `.`                                             | Parentheses, subscript, member access | Left to right |
| 2           | `!` `~` `++` `--` `+` `-` `*` `&` `cast` `sizeof` `match` | Unary operators                       | Right to left |
| 3           | `*` `/` `%`                                               | Multiplicative                        | Left to right |
| 4           | `+` `-`                                                   | Additive                              | Left to right |
| 5           | `<<` `>>`                                                 | Bitwise shift                         | Left to right |
| 6           | `<` `<=` `>` `>=`                                         | Relational                            | Left to right |
| 7           | `==` `!=`                                                 | Equality                              | Left to right |
| 8           | `&`                                                       | Bitwise AND                           | Left to right |
| 9           | `^`                                                       | Bitwise XOR                           | Left to right |
| 10          | `\|`                                                      | Bitwise OR                            | Left to right |
| 11          | `&&`                                                      | Logical AND                           | Left to right |
| 12          | `\|\|`                                                    | Logical OR                            | Left to right |
| 13          | `?:`                                                      | Ternary conditional                   | Right to left |
| 14 (lowest) | `=` `+=` `-=` `*=` `/=` `%=` `&=` `^=` `\|=`              | Assignment                            | Right to left |

## Arithmetic Operators

### Binary Arithmetic

```bpl
local a: int = 10;
local b: int = 3;

local sum: int = a + b;        # 13
local diff: int = a - b;       # 7
local product: int = a * b;    # 30
local quotient: int = a / b;   # 3 (integer division)
local remainder: int = a % b;  # 1 (modulo)
```

**Supported Types:**

- Integers: `i8`, `i16`, `i32`, `i64`, `int`, `long`
- Floating-point: `f32`, `f64`, `float`, `double`
- Character: `char` (treated as integer)

**Important Notes:**

- Integer division truncates toward zero
- Division by zero is a checked runtime error
- Signed integer division and modulo also check the `INT_MIN / -1` overflow
  case and report an integer overflow runtime error
- Ordinary fixed-width integer addition, subtraction, and multiplication wrap
  modulo the type width unless a future checked-arithmetic feature is used
- Modulo (`%` and `%=`) requires integer operands; floating-point operands are
  rejected with `BPL_MODULO_OPERAND_TYPE_MISMATCH`

### Unary Arithmetic

```bpl
local x: int = 5;
local y: int = -x;  # Negation: -5
# Unary plus is not supported
# local z: int = +x;

# Increment/Decrement
local count: int = 0;
++count;  # Pre-increment: count = 1
--count;  # Pre-decrement: count = 0
count++;  # Post-increment: count = 1
count--;  # Post-decrement: count = 0
```

**Behavior:**

- `++x`: Increment then return new value
- `--x`: Decrement then return new value
- `x++`: Increment then return the previous value
- `x--`: Decrement then return the previous value

### Type Promotion

BPL requires explicit casts between integer and floating-point arithmetic:

```bpl
local i: int = 10;
local f: float = 3.5;
local result: float = cast<float>(i) + f;  # Explicit cast required
```

**Promotion Rules:**

BPL does not perform C-style arithmetic promotion. For compatible scalar integer
operands, the operation uses the left operand's type and converts the right
operand to it. Widening sign-extends signed sources and zero-extends unsigned
sources; narrowing keeps the low bits. Integer comparisons use the same operand
conversion and return bool. Use explicit casts to choose the intended width and
signedness, especially for comparisons or values that might be narrowed.

```bpl
local wide: long = 4294967297;
local narrowResult: int = 1 + wide;                 # 2: RHS narrows to int
local wideResult: long = cast<long>(1) + wide;      # 4294967298
local stillNarrow: long = 1 + wide;                # 2: assignment happens later
```

Integer literals normally have type int, so `5 * wide` uses int arithmetic.
Use `cast<long>(5) * wide` for a long operation. These rules also apply to
integer bitwise operations; shifts retain their separate count validation and
masking rules. Other limited implicit conversions are documented in
[LANGUAGE_SPEC.md](LANGUAGE_SPEC.md#conversion-semantics).

## Comparison Operators

```bpl
local a: int = 10;
local b: int = 20;

local eq: bool = (a == b);   # Equal: false
local neq: bool = (a != b);  # Not equal: true
local lt: bool = (a < b);    # Less than: true
local le: bool = (a <= b);   # Less or equal: true
local gt: bool = (a > b);    # Greater than: false
local ge: bool = (a >= b);   # Greater or equal: false
```

**Result Type:** Always `bool` (0 or 1)

**Pointer Comparison:**

```bpl
local a: int = 10;
local b: int = 20;
local p1: *int = &a;
local p2: *int = &b;
local same: bool = (p1 == p2);  # Pointer equality
```

**String Comparison:**

```bpl
# Strings compare by pointer address, not content!
# Use standard library functions for content comparison
local s1: string = "hello";
local s2: string = "hello";
local same: bool = (s1 == s2);  # May be false even if content matches
```

## Logical Operators

### Boolean Operations

```bpl
local a: bool = true;
local b: bool = false;

local and_result: bool = a && b;  # Logical AND: false
local or_result: bool = a || b;   # Logical OR: true
local not_result: bool = !a;      # Logical NOT: false
```

**Short-Circuit Evaluation:**

```bpl
local a: bool = true;
local b: bool = false;

# b is only evaluated if a is true
if (a && b) {
    # ...
}

# b is only evaluated if a is false
if (a || b) {
    # ...
}
```

Example:

```bpl
frame safeDivide(a: int, b: int) ret bool {
    # b != 0 is only checked if b != 0, preventing division by zero
    return (b != 0) && (a / b > 0);
}
```

### Boolean Contexts

BPL requires explicit boolean expressions in control flow statements (`if`, `loop`). Integers and pointers are NOT automatically converted to booleans.

```bpl
local x: int = 5;
if (x != 0) {  # Must compare explicitly
    printf("x is non-zero\n");
}

local p: *int = nullptr;
if (p == nullptr) {  # Must compare explicitly
    printf("p is nullptr\n");
}
```

## Bitwise Operators

### Binary Bitwise

```bpl
local a: int = 0b1100;  # 12
local b: int = 0b1010;  # 10

local and_bits: int = a & b;   # Bitwise AND: 0b1000 (8)
local or_bits: int = a | b;    # Bitwise OR:  0b1110 (14)
local xor_bits: int = a ^ b;   # Bitwise XOR: 0b0110 (6)
local not_bits: int = ~a;      # Bitwise NOT: 0b...0011 (-13 in two's complement)
```

### Shift Operators

```bpl
local x: int = 5;  # 0b101

local left: int = x << 2;   # Left shift:  0b10100 (20)
local right: int = x >> 1;  # Right shift: 0b10 (2)
```

**Important:**

- Left shift multiplies by powers of 2: `x << n` ≈ `x * 2^n`
- Right shift divides by powers of 2: `x >> n` ≈ `x / 2^n`
- Left shifts wrap in two's complement: `-1 << 1` is `-2`
- `>>` is arithmetic for signed operands and logical for unsigned operands
- A constant count that is negative or at least the operand bit width is a
  compile error (`BPL_SHIFT_COUNT_INVALID`)
- A count computed at runtime is masked to the operand width, so for `int`
  `1 << n` with `n = 32` yields `1` and with `n = -1` yields `-2147483648`

### Common Bit Manipulation

```bpl
local x: int = 0;
local n: int = 1;

# Set bit n
x = x | (1 << n);

# Clear bit n
x = x & ~(1 << n);

# Toggle bit n
x = x ^ (1 << n);

# Check if bit n is set
if ((x & (1 << n)) != 0) {
    # Bit is set
}

# Extract low byte
local low_byte: int = x & 0xFF;

# Swap using XOR
local a: int = 1;
local b: int = 2;
a = a ^ b;
b = b ^ a;
a = a ^ b;
```

## Assignment Operators

### Simple Assignment

```bpl
local x: int;
x = 10;  # Assign value

local y: int = x;  # Copy value
```

**Assignment is an expression:**

```bpl
local a: int;
local b: int;
local c: int;

# Assignment is a right-associative expression, so it chains
a = b = c = 5;

# Assignment in condition
local x: int;
x = 1;
if (x != 0) {
    # x was assigned and checked
}
```

## Compound Assignment

Compound operators combine operation and assignment:

```bpl
local x: int = 10;

x += 5;   # x = x + 5;   -> 15
x -= 3;   # x = x - 3;   -> 12
x *= 2;   # x = x * 2;   -> 24
x /= 4;   # x = x / 4;   -> 6
x %= 5;   # x = x % 5;   -> 1

x = x << 2;  # x = x << 2;  -> 4
x = x >> 1;  # x = x >> 1;  -> 2

x = x & 0xF;  # x = x & 0xF;
x = x | 0x10; # x = x | 0x10;
x = x ^ 0xFF; # x = x ^ 0xFF;
```

**Available Compound Operators:**

- Arithmetic: `+=`, `-=`, `*=`, `/=`, `%=`
- Bitwise (integer operands): `&=`, `|=`, `^=`

Shift assignment (`<<=` and `>>=`) is not supported; use `x = x << n` or
`x = x >> n`.

Arithmetic compound assignments support `f32` and `f64`. Integer `/=` and `%=`
respect the target's signedness and check for zero divisors and signed overflow,
including when conversion to the target type makes a divisor zero. The target
address is evaluated once.

**Equivalent but more efficient:**

```bpl
local array: int[10];
local idx: int = 0;

# Instead of:
array[idx] = array[idx] + 1;

# Use:
array[idx] += 1;  # Index calculated only once
```

## Pointer Operators

### Address-Of Operator (&)

```bpl
local x: int = 42;
local p: *int = &x;  # Get address of x
```

### Dereference Operator (\*)

```bpl
local x: int = 0;
local p: *int = &x;
local value: int = *p;  # Read value at address
*p = 100;               # Write value to address
```

### Pointer Arithmetic

```bpl
local arr: int[5];
arr[0] = 1; arr[1] = 2; arr[2] = 3; arr[3] = 4; arr[4] = 5;
local p: *int = &arr[0];

p = &p[1];  # Points to arr[1]
p = &p[2];  # Points to arr[3]
p = &p[-1]; # Points to arr[2]

local value: int = p[1];  # Read arr[3]
```

**Scaling:**

- Pointer arithmetic automatically scales by the pointed-to type size
- `p + 1` adds `sizeof(int)` bytes, not 1 byte

### Nullptr Checks

```bpl
local p: *int = nullptr;
local value: int;
if (p != nullptr) {
    value = *p;  # Safe to dereference
}
```

## Cast Operator

```bpl
import malloc from "std/c.bpl";

# Syntax: cast<TargetType>(expression)

local i: int = 42;
local f: float = cast<float>(i);      # Integer to float
local c: char = cast<char>(65);       # Integer to char ('A')

local p: *void = malloc(100);
local ip: *int = cast<*int>(p);       # Pointer cast

# Narrowing casts (may lose precision)
local large: long = 1000000;
local small: int = cast<int>(large);  # Truncation possible
```

**Cast Types:**

1. **Numeric casts:** Between integer and floating-point types
2. **Pointer casts:** Between pointer types
3. **Reinterpret casts:** Treat bits as different type

**Warning:** Unsafe casts can cause undefined behavior. Use with caution.

## Ternary Operator

```bpl
# Syntax: condition ? value_if_true : value_if_false

local a: int = 10;
local b: int = 20;
local max: int = (a > b) ? a : b;

local x: int = 5;
local sign: string = (x >= 0) ? "positive" : "negative";

local score: int = 85;
# Nested ternary
local category: string = (score >= 90) ? "A" :
                         (score >= 80) ? "B" :
                         (score >= 70) ? "C" : "F";
```

**Evaluation:**

- Condition is evaluated first
- Only one branch is evaluated (short-circuit)
- Both branches must have compatible types; the result has their common
  type (as for `match` arms) and each branch is converted to it

## Member Access

### Dot Operator (.)

```bpl
struct Point {
    x: int,
    y: int
}

local p: Point;
p.x = 10;
p.y = 20;
local sum: int = p.x + p.y;
```

### Pointer Access

Member access through a struct pointer dereferences it, so `p_ptr.x` and
`(*p_ptr).x` name the same field:

```bpl
struct Point { x: int, y: int }
local p: Point;
local p_ptr: *Point = &p;
p_ptr.x = 30;
(*p_ptr).y = 40;
```

## Subscript Operator

```bpl
local arr: int[5];
arr[0] = 10; arr[1] = 20; arr[2] = 30; arr[3] = 40; arr[4] = 50;

local first: int = arr[0];   # 10
local last: int = arr[4];    # 50

arr[2] = 35;  # Modify element

# Multi-dimensional arrays
local matrix: int[3][3];
matrix[1][2] = 5;
```

**Pointer subscripting:**

```bpl
local arr: int[5];
local p: *int = &arr[0];
local third: int = *(p + 2);  # Equivalent to: *(p + 2)
```

## Type Operators

### Type Check (`match`)

The `match` expression can check if a value matches a specific type or pattern.

```bpl
enum Option<T> { Some(T), None }
local opt: Option<int> = Option<int>.Some(10);

if (match<Option.Some>(opt)) {
    printf("opt is Some\n");
}
```

### Runtime Type Check (`is`)

The `is` operator checks whether a struct pointer's runtime type is exactly the
target type. A value of a type derived from the target does not match.

```bpl
struct Animal { name: string }
struct Dog : Animal { breed: string }

frame checkType(animal: *Animal) {
    if (animal is Dog) {
        printf("It's a dog!\n");
    }
}
```

The `is` operator performs a runtime vtable comparison, returning `true` if the actual type matches the target. See [Type Matching](56-type-matching.md) for more details.

### Safe Downcast (`as`)

The `as` operator attempts a safe downcast, returning `nullptr` if the types don't match.

```bpl
struct Animal { name: string }
struct Dog : Animal { breed: string }

frame processAnimal(animal: *Animal) {
    local dog: *Dog = animal as *Dog;
    if (dog != nullptr) {
        printf("Dog breed: %s\n", dog.breed);
    }
}
```

The `as` operator performs a runtime vtable check before casting. If the actual type doesn't match the target, it returns `nullptr` instead of performing an unsafe cast. See [Type Matching](56-type-matching.md) for more details.

Type aliases for class-pointer targets preserve the same runtime check, including
transitive aliases and generic aliases instantiated with a concrete class.

### Type Cast (`cast`)

The `cast` operator performs an explicit type conversion.

```bpl
local f: float = 3.14;
local i: int = cast<int>(f);
```

## Sizeof Operator

```bpl
# Syntax: sizeof(type), sizeof(expression), or sizeof<type>()

local int_size: int = sizeof(int);      # 4 (typically)
local int_size_alt: int = sizeof<int>(); # Alternative syntax

# local ptr_size: int = sizeof(*void);    # 8 on 64-bit, 4 on 32-bit

struct Data {
    a: int,
    b: float,
    c: char
}

local struct_size: int = sizeof(Data);

# Array size
local arr: int[10];
local arr_size: int = sizeof(arr);           # 40 (10 * 4)
local elem_count: int = sizeof(arr) / sizeof(int);  # 10
```

**Important:**

- `sizeof` is evaluated at compile-time
- Returns size in bytes
- For arrays, returns total size, not element count

## Offsetof Operator

The `offsetof` operator returns the byte offset of a field within a struct declaration.

```bpl
# Syntax: offsetof(Type, member_name)

struct Point {
    x: int,
    y: int
}

local off_x: int = offsetof(Point, x); # 0
local off_y: int = offsetof(Point, y); # 4 (if int is i32)
```

**Important:**

- Evaluated at compile-time.
- Returns the offset in bytes from the start of the struct.
- Names a field declared directly in the struct; an inherited field is not
  accepted, so ask the struct that declares it.
- Useful for low-level memory operations, serialization, or FFI.

## Typeof Operator

The `typeof` operator returns a runtime type identifier (TypeInfo) or is used for reflection.

```bpl
# Syntax: typeof<Type>() or typeof(expression)

import [TypeInfo], {TYPE_KIND_PRIMITIVE} from "std/reflection.bpl";

local info: *TypeInfo = typeof<int>();
local info2: *TypeInfo = typeof(10 + 20);

if (info.kind == TYPE_KIND_PRIMITIVE) {
    printf("It is an integer");
}
```

See [Reflection and JSON](55-reflection-and-json.md) for more details.

## Operator Overloading

A struct inherits the operator methods of its parent struct, also when either
is generic. Operands are converted to the method's parameter types like the
arguments of a call.

Overloaded unary operators evaluate their operand once. A pointer receiver borrows
the original storage of an addressable operand, including an indexed or nested
field; a temporary value is materialized for the call. Binary overload operands
are evaluated once in source order, including when overload selection uses the
right operand as its receiver. An overloaded index getter returns a value; when
used as a pointer receiver or borrowed operand, that value is materialized for
the operator call without invoking the getter again.

Value receivers (`this: Box`) receive a copy, including when the operand is
constant. Changes to receiver fields inside the operator do not change the
original value. Pointer receivers (`this: *Box`) can change the original storage.
The normal owning-copy rule applies: existing values that own an
`@[auto_destroy]` destructor cannot be passed as value receivers or value
arguments, and an operand that is a new value is destroyed after the statement. Use pointer parameters or produce a fresh value instead.

Custom types can define operator methods such as `__add__` for `+` and
`__neg__` for unary `-`. For example, this declaration defines unary negation:

```bpl
struct Box {
    value: int,
    frame __neg__(this: *Box) ret int {
        return -this.value;
    }
}
```

The expression `-box` invokes `Box.__neg__` when `box` has type `Box`.

## Common Patterns

### Safe Pointer Dereferencing

```bpl
local ptr: *int = nullptr;
if (ptr != nullptr && *ptr > 0) {
    # Safe: nullptr check prevents dereference
}
```

### Conditional Assignment

```bpl
local x: int = -5;
# Reset to default if negative
x = (x < 0) ? 0 : x;

local min: int = 0;
local max: int = 100;
# Clamp to range
x = (x < min) ? min : (x > max) ? max : x;
```

### Bit Flags

```bpl
local FLAG_READ: int = 0x01;
local FLAG_WRITE: int = 0x02;
local FLAG_EXECUTE: int = 0x04;

local permissions: int = FLAG_READ | FLAG_WRITE;

# Check flag
if ((permissions & FLAG_WRITE) != 0) {
    # Has write permission
}

# Set flag
permissions = permissions | FLAG_EXECUTE;

# Clear flag
permissions = permissions & ~FLAG_READ;

# Toggle flag
permissions = permissions ^ FLAG_WRITE;
```

### Loop Increment

```bpl
# Loop with increment
local i: int = 0;
loop (i < 10) {
    # i is used
    i = i + 1;
}

# Loop with pre-increment (same effect in loop body)
i = 0;
loop (i < 10) {
    # i is used
    ++i;
}
```

## Best Practices

1. **Use parentheses** for clarity, even when not required by precedence
2. **Avoid deep ternary nesting** - use if/else for complex conditions
3. **Check pointers before dereferencing** to prevent crashes
4. **Be explicit with casts** - don't rely on implicit conversion
5. **Use compound assignment** for efficiency and clarity
6. **Prefer pre-increment** (++i) over post-increment (i++) when value isn't used
7. **Use sizeof** instead of hard-coding type sizes
8. **Watch for integer overflow** in arithmetic operations
9. **Be careful with operator precedence** - `a & b == c` is `a & (b == c)`, not `(a & b) == c`

## Next Steps

- [Control Flow](07-control-flow.md) - if, loop, switch statements
- [Functions](08-functions-basics.md) - Function declarations and calls
- [Pointers](15-pointers.md) - Deep dive into pointer operations
