# bpl-faker

Seedable fake data in the style of FakerPHP (an en_US subset), as
Laravel's `fake()` and model factories use it. The package has no native
dependencies.

```bpl
import [Faker] from "bpl-faker";
import printf from "std/c.bpl";

frame main() ret int {
    local faker: Faker = Faker.seeded(42);
    printf("%s <%s>\n", faker.name(), faker.safeEmail());
    printf("%s %s %ld\n", faker.uuid(), faker.bothify("??-####"), faker.numberBetween(1, 6));
    printf("%s\n", faker.unique().randomElement("red,green,blue"));
    faker.destroy();
    return 0;
}
```

`Faker.new()` seeds from the clock. `Faker.seeded(seed)` gives the same
sequence for the same seed, as `fake()->seed()` does. Every generator
returns a `string` that the Faker owns until `destroy()`, so callers can
borrow it.

## Generators

- **Names:** `firstName`, `lastName`, `name`.
- **Lorem text:**
  - `word` and `words(n)`.
  - `sentence(n)` and `paragraph(n)` vary their length by up to 40
    percent, as FakerPHP does.
  - `text(max)` gives whole sentences within `max` characters. Below 25
    characters it uses words.
  - `slug(n)` is lowercase words joined by hyphens, also of varying length.
- **Internet:**
  - `email` uses gmail.com, yahoo.com or hotmail.com.
  - `safeEmail` uses example.com, example.net or example.org.
  - `userName`.
- **Identifiers and patterns:**
  - `uuid` (version 4).
  - `phoneNumber` (`###-###-####`).
  - `numerify("###")` replaces `#` with digits.
  - `lexify("???")` replaces `?` with lowercase letters.
  - `bothify` does both.
- **Choices and numbers:**
  - `randomElement("a,b,c")` picks one item of a comma-separated list.
  - `numberBetween(min, max)` and `between` are inclusive.
  - `randomDigit`, `randomNumber(digits)` and `randomFloat(decimals, min,
max)`.
  - `boolean(percent)` is true with that percent chance.
- **Dates:** `date` (`Y-m-d`) and `dateTime` (`Y-m-d H:i:s`), from 1970
  to now.

## unique()

`unique()` makes the next call return a value that generator has not
returned under `unique()` before. When a generator runs out, it throws
"Maximum retries of 10000 reached without finding a unique value".
`resetUnique()` forgets the values, as `unique(reset: true)` does.
