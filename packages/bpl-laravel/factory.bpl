import [SQLite] from "bpl-sqlite";
import [ModelQuery], [ModelCollection], [SqlRow], [SqlValue] from "./sqlite.bpl";
import [Array] from "std/array.bpl";
import [DateTime] from "std/date.bpl";
import [Rand] from "std/rand.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, strcmp, strlen from "std/c.bpl";

extern time(ptr: *long) ret long;

export [Faker];
export [Factory];

global FAKER_FIRST_NAMES: string[40] = ["James", "Mary", "John", "Patricia", "Robert", "Jennifer", "Michael", "Linda", "William", "Elizabeth", "David", "Barbara", "Richard", "Susan", "Joseph", "Jessica", "Thomas", "Sarah", "Charles", "Karen", "Christopher", "Nancy", "Daniel", "Lisa", "Matthew", "Betty", "Anthony", "Margaret", "Mark", "Sandra", "Donald", "Ashley", "Steven", "Kimberly", "Paul", "Emily", "Andrew", "Donna", "Joshua", "Michelle"];
global FAKER_LAST_NAMES: string[40] = ["Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis", "Rodriguez", "Martinez", "Hernandez", "Lopez", "Gonzalez", "Wilson", "Anderson", "Thomas", "Taylor", "Moore", "Jackson", "Martin", "Lee", "Perez", "Thompson", "White", "Harris", "Sanchez", "Clark", "Ramirez", "Lewis", "Robinson", "Walker", "Young", "Allen", "King", "Wright", "Scott", "Torres", "Nguyen", "Hill", "Flores"];
global FAKER_WORDS: string[64] = ["alias", "consequatur", "aut", "perferendis", "sit", "voluptatem", "accusantium", "doloremque", "aperiam", "eaque", "ipsa", "quae", "ab", "illo", "inventore", "veritatis", "et", "quasi", "architecto", "beatae", "vitae", "dicta", "sunt", "explicabo", "aspernatur", "odit", "fugit", "sed", "quia", "consequuntur", "magni", "dolores", "eos", "qui", "ratione", "sequi", "nesciunt", "neque", "dolorem", "ipsum", "dolor", "amet", "consectetur", "adipisci", "velit", "non", "numquam", "eius", "modi", "tempora", "incidunt", "ut", "labore", "dolore", "magnam", "aliquam", "quaerat", "enim", "minima", "veniam", "quis", "nostrum", "exercitationem", "ullam"];
global FAKER_FREE_DOMAINS: string[3] = ["gmail.com", "yahoo.com", "hotmail.com"];
global FAKER_SAFE_DOMAINS: string[3] = ["example.com", "example.net", "example.org"];

global FAKE_FIRST_NAME: int = 1;
global FAKE_LAST_NAME: int = 2;
global FAKE_NAME: int = 3;
global FAKE_WORD: int = 4;
global FAKE_WORDS: int = 5;
global FAKE_SENTENCE: int = 6;
global FAKE_PARAGRAPH: int = 7;
global FAKE_EMAIL: int = 8;
global FAKE_SAFE_EMAIL: int = 9;
global FAKE_USER_NAME: int = 10;
global FAKE_UUID: int = 11;
global FAKE_NUMERIFY: int = 12;
global FAKE_LEXIFY: int = 13;
global FAKE_BOTHIFY: int = 14;
global FAKE_ELEMENT: int = 15;
global FAKE_DATE: int = 16;
global FAKE_DATE_TIME: int = 17;
global FAKE_SLUG: int = 18;
global FAKE_TEXT: int = 19;
global FAKE_NUMBER: int = 20;

global FAKER_MAX_RETRIES: int = 10000;

# Fake data in the spirit of Laravel's fake() (FakerPHP, en_US). Generated
# text is owned by the Faker and stays valid until destroy(), so it can be
# borrowed by SqlRow values. Seed it for repeatable output.
struct Faker {
    rng: Rand,
    strings: Array<String>,
    seen: Array<String>,
    uniqueNext: bool,

    frame new() ret Faker {
        local now: long = 0;
        time(&now);
        return Faker.seeded(cast<ulong>(now));
    }

    # A Faker whose sequence is fixed by `seed`, as fake()->seed().
    frame seeded(seed: ulong) ret Faker {
        return Faker { rng: Rand.seed(seed), strings: Array<String>.new(16), seen: Array<String>.new(0), uniqueNext: false };
    }

    frame destroy(this: *Faker) {
        loop (local i: int = 0; i < this.strings.len(); i = i + 1) {
            this.strings.getRef(i).destroy();
        }
        this.strings.destroy();
        this.resetUnique();
        this.seen.destroy();
    }

    # Makes the next generator return a value it has not returned under
    # unique() before, as fake()->unique(). Values are tracked per
    # generator; a generator that runs out throws after 10000 retries.
    frame unique(this: *Faker) ret *Faker {
        this.uniqueNext = true;
        return this;
    }

    # Forgets the values unique() has returned, as unique(reset: true).
    frame resetUnique(this: *Faker) {
        loop (local i: int = 0; i < this.seen.len(); i = i + 1) {
            this.seen.getRef(i).destroy();
        }
        this.seen.clear();
    }

    # An integer in [min, max], both inclusive.
    frame between(this: *Faker, min: long, max: long) ret long {
        if (max <= min) {
            return min;
        }
        return min + cast<long>(this.rng.nextBelow(cast<ulong>((max - min) + 1)));
    }

    frame pick(this: *Faker, count: int) ret int {
        return cast<int>(this.between(0, cast<long>(count - 1)));
    }

    frame numberBetween(this: *Faker, min: long, max: long) ret long {
        if (!this.uniqueNext) {
            return this.between(min, max);
        }
        this.uniqueNext = false;
        local key: StringBuilder = StringBuilder.new(24);
        local owner: *StringBuilder = &key;
        defer owner.destroy();
        loop (local tries: int = 0; tries < FAKER_MAX_RETRIES; tries = tries + 1) {
            local value: long = this.between(min, max);
            key.clear();
            key.appendChar(cast<char>(FAKE_NUMBER));
            key.appendLong(value);
            if (!this.wasSeen(key.toString())) {
                this.seen.push(String.new(key.toString()));
                return value;
            }
        }
        throw "Maximum retries of 10000 reached without finding a unique value";
    }

    # A digit from 0 to 9.
    frame randomDigit(this: *Faker) ret long {
        return this.numberBetween(0, 9);
    }

    # A number with up to `digits` digits.
    frame randomNumber(this: *Faker, digits: int) ret long {
        local max: long = 1;
        loop (local i: int = 0; i < digits; i = i + 1) {
            max = max * 10;
        }
        return this.numberBetween(0, max - 1);
    }

    # A number in [min, max] rounded to `decimals` places.
    frame randomFloat(this: *Faker, decimals: int, min: double, max: double) ret double {
        local scale: double = 1.0;
        loop (local i: int = 0; i < decimals; i = i + 1) {
            scale = scale * 10.0;
        }
        local value: double = min + (cast<double>(this.rng.nextFloat()) * (max - min));
        return cast<double>(cast<long>((value * scale) + 0.5)) / scale;
    }

    # True with the given percent chance, as boolean($chanceOfGettingTrue).
    frame boolean(this: *Faker, chance: int) ret bool {
        return this.between(1, 100) <= cast<long>(chance);
    }

    frame firstName(this: *Faker) ret string {
        return this.generate(FAKE_FIRST_NAME, 0, nullptr);
    }

    frame lastName(this: *Faker) ret string {
        return this.generate(FAKE_LAST_NAME, 0, nullptr);
    }

    frame name(this: *Faker) ret string {
        return this.generate(FAKE_NAME, 0, nullptr);
    }

    frame word(this: *Faker) ret string {
        return this.generate(FAKE_WORD, 0, nullptr);
    }

    # `count` lorem words separated by spaces.
    frame words(this: *Faker, count: int) ret string {
        return this.generate(FAKE_WORDS, count, nullptr);
    }

    # A capitalized sentence of about `words` words ending in a period.
    frame sentence(this: *Faker, words: int) ret string {
        return this.generate(FAKE_SENTENCE, words, nullptr);
    }

    # About `sentences` sentences.
    frame paragraph(this: *Faker, sentences: int) ret string {
        return this.generate(FAKE_PARAGRAPH, sentences, nullptr);
    }

    # Sentences totalling at most `maxCharacters` characters (at least 5).
    frame text(this: *Faker, maxCharacters: int) ret string {
        return this.generate(FAKE_TEXT, maxCharacters, nullptr);
    }

    # Lowercase words joined by hyphens.
    frame slug(this: *Faker, words: int) ret string {
        return this.generate(FAKE_SLUG, words, nullptr);
    }

    frame email(this: *Faker) ret string {
        return this.generate(FAKE_EMAIL, 0, nullptr);
    }

    # An address at example.com, example.net or example.org.
    frame safeEmail(this: *Faker) ret string {
        return this.generate(FAKE_SAFE_EMAIL, 0, nullptr);
    }

    frame userName(this: *Faker) ret string {
        return this.generate(FAKE_USER_NAME, 0, nullptr);
    }

    # A random version 4 UUID.
    frame uuid(this: *Faker) ret string {
        return this.generate(FAKE_UUID, 0, nullptr);
    }

    # Replaces each '#' with a digit, as numerify("###-####").
    frame numerify(this: *Faker, pattern: string) ret string {
        return this.generate(FAKE_NUMERIFY, 0, pattern);
    }

    # Replaces each '?' with a lowercase letter.
    frame lexify(this: *Faker, pattern: string) ret string {
        return this.generate(FAKE_LEXIFY, 0, pattern);
    }

    # Applies numerify and lexify.
    frame bothify(this: *Faker, pattern: string) ret string {
        return this.generate(FAKE_BOTHIFY, 0, pattern);
    }

    frame phoneNumber(this: *Faker) ret string {
        return this.generate(FAKE_NUMERIFY, 0, "###-###-####");
    }

    # One element of a comma-separated list, as randomElement([...]).
    frame randomElement(this: *Faker, choices: string) ret string {
        return this.generate(FAKE_ELEMENT, 0, choices);
    }

    # A date between 1970-01-01 and today as "Y-m-d".
    frame date(this: *Faker) ret string {
        return this.generate(FAKE_DATE, 0, nullptr);
    }

    # A date and time between 1970 and now as "Y-m-d H:i:s".
    frame dateTime(this: *Faker) ret string {
        return this.generate(FAKE_DATE_TIME, 0, nullptr);
    }

    frame wasSeen(this: *Faker, key: string) ret bool {
        loop (local i: int = 0; i < this.seen.len(); i = i + 1) {
            if (strcmp(this.seen.getRef(i).data, key) == 0) {
                return true;
            }
        }
        return false;
    }

    # Produces a value of `kind`, retrying under unique(), and keeps it.
    frame generate(this: *Faker, kind: int, count: int, pattern: string) ret string {
        local unique: bool = this.uniqueNext;
        this.uniqueNext = false;
        local out: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        local key: StringBuilder = StringBuilder.new(32);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        loop (local tries: int = 0; tries < FAKER_MAX_RETRIES; tries = tries + 1) {
            out.clear();
            this.produce(&out, kind, count, pattern);
            if (!unique) {
                return this.keep(out.toString());
            }
            key.clear();
            key.appendChar(cast<char>(kind));
            key.append(out.toString());
            if (!this.wasSeen(key.toString())) {
                this.seen.push(String.new(key.toString()));
                return this.keep(out.toString());
            }
        }
        throw "Maximum retries of 10000 reached without finding a unique value";
    }

    frame keep(this: *Faker, text: string) ret string {
        this.strings.push(String.new(text));
        return this.strings.getRef(this.strings.len() - 1).data;
    }

    frame appendWords(this: *Faker, out: *StringBuilder, count: int, separator: char) {
        loop (local i: int = 0; i < count; i = i + 1) {
            if (i > 0) {
                out.appendChar(separator);
            }
            out.append(FAKER_WORDS[this.pick(64)]);
        }
    }

    # Faker varies sentence and paragraph lengths by up to 40 percent.
    frame vary(this: *Faker, count: int) ret int {
        if (count < 1) {
            return 1;
        }
        return cast<int>((cast<long>(count) * this.between(60, 140)) / 100) + 1;
    }

    frame appendSentence(this: *Faker, out: *StringBuilder, words: int) {
        local start: int = out.len();
        this.appendWords(out, this.vary(words), ' ');
        local text: string = out.toString();
        if ((text[start] >= 'a') && (text[start] <= 'z')) {
            text[start] = text[start] - cast<char>(32);
        }
        out.appendChar('.');
    }

    frame appendUserName(this: *Faker, out: *StringBuilder) {
        local first: string = FAKER_FIRST_NAMES[this.pick(40)];
        local last: string = FAKER_LAST_NAMES[this.pick(40)];
        local format: int = this.pick(3);
        if (format == 0) {
            appendLower(out, last);
            out.appendChar('.');
            appendLower(out, first);
        } else if (format == 1) {
            appendLower(out, first);
            out.appendChar('.');
            appendLower(out, last);
        } else {
            appendLower(out, first);
            out.appendLong(this.between(0, 99));
        }
    }

    frame appendPattern(this: *Faker, out: *StringBuilder, pattern: string, digits: bool, letters: bool) {
        if (pattern == nullptr) {
            throw "Faker pattern must not be null";
        }
        loop (local i: int = 0; pattern[i] != 0; i = i + 1) {
            if (digits && (pattern[i] == '#')) {
                out.appendChar(cast<char>('0' + cast<char>(this.between(0, 9))));
            } else if (letters && (pattern[i] == '?')) {
                out.appendChar(cast<char>('a' + cast<char>(this.between(0, 25))));
            } else {
                out.appendChar(pattern[i]);
            }
        }
    }

    frame appendElement(this: *Faker, out: *StringBuilder, choices: string) {
        if ((choices == nullptr) || (choices[0] == 0)) {
            throw "randomElement needs at least one choice";
        }
        local count: int = 1;
        loop (local i: int = 0; choices[i] != 0; i = i + 1) {
            if (choices[i] == ',') {
                count = count + 1;
            }
        }
        local wanted: int = this.pick(count);
        local index: int = 0;
        loop (local i: int = 0; choices[i] != 0; i = i + 1) {
            if (choices[i] == ',') {
                index = index + 1;
            } else if ((index == wanted) && ((choices[i] != ' ') || (out.len() > 0))) {
                out.appendChar(choices[i]);
            }
        }
    }

    frame appendTimestamp(this: *Faker, out: *StringBuilder, withTime: bool) {
        local now: long = 0;
        time(&now);
        local at: DateTime = DateTime.fromTimestamp(this.between(0, now));
        local formatted: string = at.format();
        local length: int = cast<int>(strlen(formatted));
        if (!withTime) {
            length = 10;
        }
        loop (local i: int = 0; i < length; i = i + 1) {
            out.appendChar(formatted[i]);
        }
        free(formatted);
    }

    frame produce(this: *Faker, out: *StringBuilder, kind: int, count: int, pattern: string) {
        if (kind == FAKE_FIRST_NAME) {
            out.append(FAKER_FIRST_NAMES[this.pick(40)]);
        } else if (kind == FAKE_LAST_NAME) {
            out.append(FAKER_LAST_NAMES[this.pick(40)]);
        } else if (kind == FAKE_NAME) {
            out.append(FAKER_FIRST_NAMES[this.pick(40)]);
            out.appendChar(' ');
            out.append(FAKER_LAST_NAMES[this.pick(40)]);
        } else if (kind == FAKE_WORD) {
            this.appendWords(out, 1, ' ');
        } else if (kind == FAKE_WORDS) {
            this.appendWords(out, count, ' ');
        } else if (kind == FAKE_SLUG) {
            this.appendWords(out, this.vary(count), '-');
        } else if (kind == FAKE_SENTENCE) {
            this.appendSentence(out, count);
        } else if (kind == FAKE_PARAGRAPH) {
            local sentences: int = this.vary(count);
            loop (local i: int = 0; i < sentences; i = i + 1) {
                if (i > 0) {
                    out.appendChar(' ');
                }
                this.appendSentence(out, 6);
            }
        } else if (kind == FAKE_TEXT) {
            this.appendText(out, count);
        } else if ((kind == FAKE_EMAIL) || (kind == FAKE_SAFE_EMAIL)) {
            this.appendUserName(out);
            out.appendChar('@');
            if (kind == FAKE_EMAIL) {
                out.append(FAKER_FREE_DOMAINS[this.pick(3)]);
            } else {
                out.append(FAKER_SAFE_DOMAINS[this.pick(3)]);
            }
        } else if (kind == FAKE_USER_NAME) {
            this.appendUserName(out);
        } else if (kind == FAKE_UUID) {
            this.appendUuid(out);
        } else if (kind == FAKE_NUMERIFY) {
            this.appendPattern(out, pattern, true, false);
        } else if (kind == FAKE_LEXIFY) {
            this.appendPattern(out, pattern, false, true);
        } else if (kind == FAKE_BOTHIFY) {
            this.appendPattern(out, pattern, true, true);
        } else if (kind == FAKE_ELEMENT) {
            this.appendElement(out, pattern);
        } else if (kind == FAKE_DATE) {
            this.appendTimestamp(out, false);
        } else {
            this.appendTimestamp(out, true);
        }
    }

    # Whole sentences that fit `maxCharacters`, as Faker's text(); below 25
    # characters it uses words instead.
    frame appendText(this: *Faker, out: *StringBuilder, maxCharacters: int) {
        if (maxCharacters < 5) {
            throw "text() can only generate text of at least 5 characters";
        }
        local piece: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &piece;
        defer owner.destroy();
        loop {
            piece.clear();
            if (maxCharacters < 25) {
                this.appendWords(&piece, 1, ' ');
            } else {
                this.appendSentence(&piece, 6);
            }
            local extra: int = piece.len();
            if (out.len() > 0) {
                extra = extra + 1;
            }
            if ((out.len() + extra) > (maxCharacters - 1)) {
                if (out.len() == 0) {
                    # A single piece longer than the limit is cut to fit.
                    local text: string = piece.toString();
                    loop (local i: int = 0; i < (maxCharacters - 1); i = i + 1) {
                        out.appendChar(text[i]);
                    }
                }
                break;
            }
            if (out.len() > 0) {
                out.appendChar(' ');
            }
            out.append(piece.toString());
        }
        if (maxCharacters < 25) {
            local text: string = out.toString();
            if ((text[0] >= 'a') && (text[0] <= 'z')) {
                text[0] = text[0] - cast<char>(32);
            }
            out.appendChar('.');
        }
    }

    frame appendUuid(this: *Faker, out: *StringBuilder) {
        local hex: string = "0123456789abcdef";
        loop (local i: int = 0; i < 32; i = i + 1) {
            if ((i == 8) || (i == 12) || (i == 16) || (i == 20)) {
                out.appendChar('-');
            }
            local digit: int = this.pick(16);
            if (i == 12) {
                digit = 4;
            } else if (i == 16) {
                digit = 8 + (digit & 3);
            }
            out.appendChar(hex[digit]);
        }
    }
}

frame appendLower(out: *StringBuilder, text: string) {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if ((ch >= 'A') && (ch <= 'Z')) {
            ch = ch + cast<char>(32);
        }
        out.appendChar(ch);
    }
}

frame noSequence(_row: *SqlRow, _index: int) {
}

# A sequence of values cycled across created rows, or a callback receiving
# each row's index in the create() call.
struct FactorySequence {
    column: string,
    values: *Array<SqlValue>,
    apply: Lambda<void>(*SqlRow, int),
}

# A state callback; callable arrays need a struct wrapper.
struct FactoryState {
    apply: Lambda<void>(*SqlRow, *Faker),
}

struct FactoryHook<T> {
    run: Lambda<void>(*T),
}

# A belongs-to parent created once per create() call; its id fills `column`.
struct FactoryParent {
    column: string,
    create: Lambda<long>(),
}

# Children created for every new row; `create` receives the foreign key
# column and the new row's id.
struct FactoryChild {
    column: string,
    create: Lambda<void>(string, long),
}

# Laravel's model factories for a ModelQuery<T> model. `query` returns a
# fresh query for the model's table (as a relationship's `related`
# callback) and `definition` fills a row's default attributes from the
# Faker. Rows are inserted with the model's query and read back by their
# "id" column. Text values may borrow Faker output or other storage that
# outlives create(). Factories passed to has() or for() are borrowed.
struct Factory<T> {
    query: Lambda<ModelQuery<T>>(),
    definition: Lambda<void>(*SqlRow, *Faker),
    faker: *Faker,
    ownsFaker: bool,
    amount: int,
    states: Array<FactoryState>,
    sequences: Array<FactorySequence>,
    overrides: SqlRow,
    parents: Array<FactoryParent>,
    children: Array<FactoryChild>,
    after: Array<FactoryHook<T>>,

    frame new(query: Lambda<ModelQuery<T>>(), definition: Lambda<void>(*SqlRow, *Faker)) ret Factory<T> {
        local faker: *Faker = cast<*Faker>(malloc(sizeof(Faker)));
        if (faker == nullptr) {
            throw "Out of memory";
        }
        faker[0] = Faker.new();
        local factory: Factory<T> = Factory<T>.using(query, definition, faker);
        factory.ownsFaker = true;
        return factory;
    }

    # A factory drawing from a borrowed Faker, such as a seeded one.
    frame using(query: Lambda<ModelQuery<T>>(), definition: Lambda<void>(*SqlRow, *Faker), faker: *Faker) ret Factory<T> {
        return Factory<T> { query: query, definition: definition, faker: faker, ownsFaker: false, amount: 1, states: Array<FactoryState>.new(0), sequences: Array<FactorySequence>.new(0), overrides: SqlRow.new(), parents: Array<FactoryParent>.new(0), children: Array<FactoryChild>.new(0), after: Array<FactoryHook<T>>.new(0) };
    }

    frame destroy(this: *Factory<T>) {
        if (this.ownsFaker) {
            this.faker.destroy();
            free(cast<*void>(this.faker));
        }
        this.states.destroy();
        this.sequences.destroy();
        this.overrides.destroy();
        this.parents.destroy();
        this.children.destroy();
        this.after.destroy();
    }

    # How many rows create() and raw() produce, as count($n).
    frame count(this: *Factory<T>, amount: int) ret *Factory<T> {
        if (amount < 0) {
            throw "Factory count must not be negative";
        }
        this.amount = amount;
        return this;
    }

    # Changes attributes after the definition, as state(); states apply in
    # the order added.
    frame state(this: *Factory<T>, apply: Lambda<void>(*SqlRow, *Faker)) ret *Factory<T> {
        this.states.push(FactoryState { apply: apply });
        return this;
    }

    # Fixes an attribute for every row, as create(['column' => value]).
    # Applied after states and sequences.
    frame set(this: *Factory<T>, column: string, value: SqlValue) ret *Factory<T> {
        this.overrides.set(column, value);
        return this;
    }

    # Cycles `values` through `column` across the created rows, as
    # sequence(['column' => a], ['column' => b]). The list is borrowed.
    frame sequence(this: *Factory<T>, column: string, values: *Array<SqlValue>) ret *Factory<T> {
        if ((column == nullptr) || (values == nullptr) || (values.len() == 0)) {
            throw "A factory sequence needs a column and at least one value";
        }
        this.sequences.push(FactorySequence { column: column, values: values, apply: cast<Lambda<void>(*SqlRow, int)>(noSequence) });
        return this;
    }

    # Calls `apply` with each row and its index in the create() call, as
    # sequence(fn (Sequence $sequence) => ...).
    frame sequence(this: *Factory<T>, apply: Lambda<void>(*SqlRow, int)) ret *Factory<T> {
        this.sequences.push(FactorySequence { column: nullptr, values: nullptr, apply: apply });
        return this;
    }

    # Creates one parent with `parent` per create() call and stores its id in
    # `column`, as for(Parent::factory()).
    frame for<TParent>(this: *Factory<T>, parent: *Factory<TParent>, column: string) ret *Factory<T> {
        if (column == nullptr) {
            throw "Missing SQL identifier";
        }
        this.parents.push(FactoryParent { column: column, create: parent.createId });
        return this;
    }

    # Creates `child` rows for each new row with `column` set to its id, as
    # has(Child::factory()->count(n)).
    frame has<TChild>(this: *Factory<T>, child: *Factory<TChild>, column: string) ret *Factory<T> {
        if (column == nullptr) {
            throw "Missing SQL identifier";
        }
        this.children.push(FactoryChild { column: column, create: child.createFor });
        return this;
    }

    # Runs `callback` on every created model, as afterCreating().
    frame afterCreating(this: *Factory<T>, callback: Lambda<void>(*T)) ret *Factory<T> {
        this.after.push(FactoryHook<T> { run: callback });
        return this;
    }

    frame build(this: *Factory<T>, row: *SqlRow, index: int) {
        this.definition(row, this.faker);
        loop (local i: int = 0; i < this.states.len(); i = i + 1) {
            local state: FactoryState = this.states.get(i);
            state.apply(row, this.faker);
        }
        loop (local i: int = 0; i < this.sequences.len(); i = i + 1) {
            local sequence: FactorySequence = this.sequences.get(i);
            if (sequence.values != nullptr) {
                row.set(sequence.column, sequence.values.get(index % sequence.values.len()));
            } else {
                sequence.apply(row, index);
            }
        }
        loop (local i: int = 0; i < this.overrides.columns.len(); i = i + 1) {
            row.set(this.overrides.columns.get(i), this.overrides.values.get(i));
        }
    }

    # The attribute rows create() would insert, without touching the
    # database, as raw(). Parents are not created. Destroy every row and the
    # array; text values borrow the Faker.
    frame raw(this: *Factory<T>) ret Array<SqlRow> {
        local rows: Array<SqlRow> = Array<SqlRow>.new(this.amount);
        loop (local i: int = 0; i < this.amount; i = i + 1) {
            local row: SqlRow = SqlRow.new();
            this.build(&row, i);
            rows.push(row);
        }
        return rows;
    }

    # Inserts the rows and returns the created models in insertion order.
    frame create(this: *Factory<T>) ret ModelCollection<T> {
        local query: ModelQuery<T> = this.query();
        local queryOwner: *ModelQuery<T> = &query;
        defer queryOwner.destroy();
        local parentIds: Array<long> = Array<long>.new(this.parents.len());
        local parentOwner: *Array<long> = &parentIds;
        defer parentOwner.destroy();
        loop (local i: int = 0; i < this.parents.len(); i = i + 1) {
            local parent: FactoryParent = this.parents.get(i);
            parentIds.push(parent.create());
        }
        local ids: Array<SqlValue> = Array<SqlValue>.new(this.amount);
        local idsOwner: *Array<SqlValue> = &ids;
        defer idsOwner.destroy();
        loop (local i: int = 0; i < this.amount; i = i + 1) {
            local row: SqlRow = SqlRow.new();
            local rowOwner: *SqlRow = &row;
            defer rowOwner.destroy();
            this.build(&row, i);
            loop (local p: int = 0; p < this.parents.len(); p = p + 1) {
                row.set(this.parents.get(p).column, SqlValue.Integer(parentIds.get(p)));
            }
            local id: long = query.insert(&row);
            ids.push(SqlValue.Integer(id));
            loop (local c: int = 0; c < this.children.len(); c = c + 1) {
                local child: FactoryChild = this.children.get(c);
                child.create(child.column, id);
            }
        }
        local reader: ModelQuery<T> = this.query();
        local readerOwner: *ModelQuery<T> = &reader;
        defer readerOwner.destroy();
        local models: ModelCollection<T> = reader.whereIn("id", &ids).orderBy("id", false).get();
        loop (local i: int = 0; i < this.after.len(); i = i + 1) {
            local hook: FactoryHook<T> = this.after.get(i);
            loop (local m: int = 0; m < models.len(); m = m + 1) {
                hook.run(models.getRef(m));
            }
        }
        return models;
    }

    # Creates a single model regardless of count(), as createOne().
    frame createOne(this: *Factory<T>) ret T {
        local self: *Factory<T> = this;
        local amount: int = this.amount;
        defer {
            self.amount = amount;
        }
        this.amount = 1;
        local models: ModelCollection<T> = this.create();
        local model: T = models.items.pop();
        models.destroy();
        return model;
    }

    # Creates one row and returns its id; used by for().
    frame createId(this: *Factory<T>) ret long {
        local row: SqlRow = SqlRow.new();
        local rowOwner: *SqlRow = &row;
        defer rowOwner.destroy();
        local query: ModelQuery<T> = this.query();
        local queryOwner: *ModelQuery<T> = &query;
        defer queryOwner.destroy();
        this.build(&row, 0);
        loop (local i: int = 0; i < this.parents.len(); i = i + 1) {
            local parent: FactoryParent = this.parents.get(i);
            row.set(parent.column, SqlValue.Integer(parent.create()));
        }
        return query.insert(&row);
    }

    # Creates count() rows with `column` set to `parent`; used by has().
    frame createFor(this: *Factory<T>, column: string, parent: long) {
        this.overrides.set(column, SqlValue.Integer(parent));
        local models: ModelCollection<T> = this.create();
        models.destroy();
    }
}
