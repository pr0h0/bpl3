# Standard Library: Math

The `Math` struct provides common mathematical functions for both integers and floating-point numbers.

## Import

```bpl
import [Math] from "std/math.bpl";
```

## Constants

Constants are exported separately from `Math`; import them with, for example,
`import {PI}, {E} from "std/math.bpl";`. The declarations below show their values.

```bpl
global const PI: float = 3.14159265358979323846;
global const E: float = 2.71828182845904523536;
global const TAU: float = 6.28318530717958647692;
global const SQRT2: float = 1.41421356237309504880;
global const LN2: float = 0.69314718055994530942;
global const LN10: float = 2.30258509299404568402;
```

## Basic Functions (Overloaded for int/float)

| Function                                                 | Description                    |
| -------------------------------------------------------- | ------------------------------ |
| `Math.abs(x: int) ret int`                               | Absolute value of integer      |
| `Math.abs(x: float) ret float`                           | Absolute value of float        |
| `Math.min(a: int, b: int) ret int`                       | Minimum of two integers        |
| `Math.min(a: float, b: float) ret float`                 | Minimum of two floats          |
| `Math.max(a: int, b: int) ret int`                       | Maximum of two integers        |
| `Math.max(a: float, b: float) ret float`                 | Maximum of two floats          |
| `Math.clamp(x: int, min: int, max: int) ret int`         | Clamp integer to range         |
| `Math.clamp(x: float, min: float, max: float) ret float` | Clamp float to range           |
| `Math.sign(x: int) ret int`                              | Sign of integer (-1, 0, 1)     |
| `Math.sign(x: float) ret float`                          | Sign of float (-1.0, 0.0, 1.0) |

`Math.abs(x: int)` throws `"Math.abs result exceeds int"` for -2,147,483,648,
whose nonnegative magnitude cannot fit in the existing `int` result type.

## Float Functions

| Function                                            | Description           |
| --------------------------------------------------- | --------------------- |
| `Math.sqrt(x: float) ret float`                     | Square root           |
| `Math.pow(x: float, y: float) ret float`            | Power (x^y)           |
| `Math.exp(x: float) ret float`                      | Exponential (e^x)     |
| `Math.log(x: float) ret float`                      | Natural logarithm     |
| `Math.log10(x: float) ret float`                    | Base-10 logarithm     |
| `Math.log2(x: float) ret float`                     | Base-2 logarithm      |
| `Math.floor(x: float) ret float`                    | Round down            |
| `Math.ceil(x: float) ret float`                     | Round up              |
| `Math.round(x: float) ret float`                    | Round to nearest      |
| `Math.copysign(x: float, y: float) ret float`       | Copy sign of y to x   |
| `Math.mod(x: float, y: float) ret float`            | Floating-point modulo |
| `Math.lerp(a: float, b: float, t: float) ret float` | Linear interpolation  |

On native targets, `Math.log10` and `Math.log2` use platform base-specific
logarithms directly, avoiding accuracy loss from dividing rounded natural
logarithms. Zero inputs return negative infinity;
negative inputs and NaN produce NaN, and positive infinity stays positive infinity.

WebAssembly keeps the previous natural-logarithm lowering and its precision.
A custom hosted runtime can supply `env.log`; the bundled freestanding runtime
and browser adapter do not provide this math dependency.

`Math.mod(x, y)` uses floor-modulo signs. A zero remainder takes the
divisor's sign, including when a zero dividend is divided by an infinite
divisor. Zero divisors, infinite dividends, and NaN inputs return NaN.

## Trigonometric Functions

| Function                                   | Description              |
| ------------------------------------------ | ------------------------ |
| `Math.sin(x: float) ret float`             | Sine                     |
| `Math.cos(x: float) ret float`             | Cosine                   |
| `Math.tan(x: float) ret float`             | Tangent                  |
| `Math.asin(x: float) ret float`            | Arc sine                 |
| `Math.acos(x: float) ret float`            | Arc cosine               |
| `Math.atan(x: float) ret float`            | Arc tangent              |
| `Math.atan2(y: float, x: float) ret float` | Two-argument arc tangent |

`Math.asin` and `Math.acos` return NaN for inputs outside [-1, 1], including
infinities, and propagate NaN. `asin` preserves signed zero and handles the
endpoints directly using a factored square root and `atan2`. `acos` uses the
corresponding direct `atan2` identity rather than subtracting nearly equal angles
near +1.

## Angle Conversion

| Function                              | Description        |
| ------------------------------------- | ------------------ |
| `Math.degToRad(deg: float) ret float` | Degrees to radians |
| `Math.radToDeg(rad: float) ret float` | Radians to degrees |

## Integer Utilities

| Function                              | Description             |
| ------------------------------------- | ----------------------- |
| `Math.gcd(a: int, b: int) ret long`   | Greatest common divisor |
| `Math.lcm(a: int, b: int) ret long`   | Least common multiple   |
| `Math.factorial(n: int) ret long`     | Factorial (n!)          |
| `Math.fibonacci(n: int) ret long`     | Fibonacci number        |
| `Math.isPowerOfTwo(x: int) ret bool`  | Check if power of two   |
| `Math.nextPowerOfTwo(x: int) ret int` | Next power of two       |
| `Math.isEven(x: int) ret bool`        | Check if even           |
| `Math.isOdd(x: int) ret bool`         | Check if odd            |

## More float functions

All of these are implemented in BPL on top of the LLVM intrinsics, so they are
available on every target `Math` supports.

| Function                                              | Notes                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `isFinite`, `trunc`, `fract`, `fma`                   | Classification, rounding toward zero, fractional part, FMA                           |
| `approxEqual(a, b, relTol, absTol)`                   | Relative or absolute tolerance comparison                                            |
| `cbrt`, `hypot`, `hypot3`, `exp2`, `logBase(x, base)` | `hypot`/`hypot3` avoid intermediate overflow and are exact for exact sums of squares |
| `expm1`, `log1p`                                      | Accurate near zero                                                                   |
| `powInt(x, n)`                                        | Integer exponent by repeated squaring (negative allowed)                             |
| `sinh`, `cosh`, `tanh`, `asinh`, `acosh`, `atanh`     | Hyperbolic functions; NaN outside the domain                                         |
| `erf`, `erfc`                                         | Abramowitz-Stegun 7.1.26, absolute error below 1.5e-7                                |
| `lgamma`, `tgamma`                                    | Lanczos approximation (about 15 digits), reflection below 0.5                        |
| `smoothstep`, `inverseLerp`, `remap`                  | Interpolation helpers (`remap` does not clamp)                                       |
| `wrapAngle(radians)`                                  | Wraps into `[-pi, pi)`                                                               |

## 64-bit integer functions

| Function                                                 | Notes                                                                                                                  |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `gcdLong`, `lcmLong`                                     | Throw when the result does not fit a `long`                                                                            |
| `mulMod(a, b, m)`, `powMod(base, e, m)`                  | Unsigned modular arithmetic without overflow                                                                           |
| `modInverse(a, m)`                                       | Inverse modulo `m`, or -1 when none exists                                                                             |
| `isqrt(n)`                                               | Exact `floor(sqrt(n))` for every non-negative `long`                                                                   |
| `isPrime(n)`                                             | Deterministic Miller-Rabin for every non-negative `long`                                                               |
| `primesUpTo(limit)`                                      | Sieve of Eratosthenes; returns an `Array<int>` to destroy                                                              |
| `binomial(n, k)`                                         | `C(n, k)`, 0 outside `0 <= k <= n`; throws on overflow                                                                 |
| `floorDiv`, `floorMod`                                   | Division rounding toward negative infinity; `floorDiv` throws for the minimum `long` by -1, where `floorMod` returns 0 |
| `clampLong`, `checkedAdd`, `checkedMul`, `saturatingAdd` | Overflow-aware arithmetic                                                                                              |
| `digitCount(n)`                                          | Decimal digits of the magnitude of `n` (1 for 0)                                                                       |

```bpl
import [Math] from "std/math.bpl";
extern printf(fmt: string, ...);

frame main() ret int {
    printf("%lu\n", Math.powMod(cast<ulong>(2), cast<ulong>(100), cast<ulong>(1000000007))); # 976371285
    printf("%d\n", Math.isPrime(cast<long>(1000000007))); # 1
    printf("%.4f\n", Math.hypot(3.0, 4.0)); # 5.0000
    return 0;
}
```

## Example

```bpl
import [Math], {PI} from "std/math.bpl";
extern printf(fmt: string, ...);

frame main() {
    # Basic operations
    printf("abs(-5) = %d\n", Math.abs(-5));
    printf("abs(-3.14) = %f\n", Math.abs(-3.14));
    printf("min(10, 20) = %d\n", Math.min(10, 20));
    printf("max(10.5, 20.5) = %f\n", Math.max(10.5, 20.5));
    printf("clamp(15, 0, 10) = %d\n", Math.clamp(15, 0, 10));

    # Trigonometry
    printf("sin(PI/2) = %f\n", Math.sin(PI / 2.0));
    printf("cos(0) = %f\n", Math.cos(0.0));

    # Other functions
    printf("sqrt(16) = %f\n", Math.sqrt(16.0));
    printf("pow(2, 8) = %f\n", Math.pow(2.0, 8.0));
    printf("gcd(48, 18) = %ld\n", Math.gcd(48, 18));
    printf("factorial(5) = %ld\n", Math.factorial(5));
}
```

## Vector magnitudes

`Vec2.length()`, `Vec3.length()` and `Complex.abs()` use `Math.hypot` and
`Math.hypot3`. Between magnitudes of 1e-140 and 1e140 these sum the squares
directly, so the result is correctly rounded whenever that sum is exact (the
length of (12, 12, 21) is exactly 27). Outside that range they scale by the
largest component to avoid overflow and underflow. An infinite component
gives positive infinity, including when another component is NaN; otherwise
a NaN component gives NaN.

`normalize()` keeps zero vectors at zero. A vector containing NaN produces NaN
components rather than silently becoming a zero vector.

## Integer sequence limits

`factorial(n)` returns exact signed `long` results through n=20 and throws
`"Math.factorial result exceeds long"` for larger inputs. `fibonacci(n)` returns
exact results through n=92 and throws `"Math.fibonacci result exceeds long"`
above that bound. Both reject oversized inputs before entering their loops.
The existing nonpositive-input behavior is unchanged: factorial returns 1,
and Fibonacci returns 0.

`nextPowerOfTwo(x)` returns the smallest positive power of two at least x.
Inputs at or below 1 return 1. Inputs above 1,073,741,824 throw
`"Math.nextPowerOfTwo result exceeds int"` because the next power cannot fit
in a positive signed `int`.
