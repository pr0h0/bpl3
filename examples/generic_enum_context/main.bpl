# The expected type supplies the type arguments of an enum variant, generic
# aliases name their type in expressions, and enums can be thrown.
import printf from "std/c.bpl";
import [Outcome], [Checked], [Holder] from "./shapes.bpl";
import * as shapes from "./shapes.bpl";

# `Signal` is declared at the end of the file.
frame strength(signal: Signal) ret int {
    return match (signal) {
        Signal.Level(value) => value,
        Signal.Off => 0,
    };
}

frame describe<T>(outcome: Outcome<T, string>) ret string {
    return match (outcome) {
        Outcome.Ok(_) => "ok",
        Outcome.Failed { error: error, code: _ } => error,
        Outcome.Pending => "pending",
    };
}

# The payload says nothing about E, the return type does.
frame succeed<T, E>(value: T) ret Outcome<T, E> {
    return Outcome.Ok(value);
}

frame pick<T>(step: int, value: T) ret Outcome<T, string> {
    local outcome: Outcome<T, string> = step == 0 ? Outcome.Pending : Outcome.Ok(value);
    if (step == 2) {
        outcome = Outcome.Failed { error: "refused", code: step };
    }
    return outcome;
}

frame fail(kind: int) {
    switch (kind) {
        case 0:
            throw Signal.Level(7);
        case 1:
            throw Checked<int>.Failed { error: "thrown", code: 3 };
        case 2:
            throw cast<uint>(5);
        default:
            throw |x: int| ret int {
                return x * kind;
            };
    }
}

frame main() ret int {
    printf("%d %d\n", strength(Signal.Level(4)), strength(Signal.Off));
    loop (local step: int = 0; step < 3; step = step + 1) {
        printf("%s ", describe<long>(pick<long>(step, 5)));
    }
    printf("%s\n", describe<long>(Outcome.Ok(5)));

    local done: Outcome<int, string> = succeed<int, string>(1);
    printf("%d %d\n", done == Outcome.Ok(1) ? 1 : 0, Outcome.Pending == done ? 1 : 0);

    local holder: Holder<int> = shapes.Holder<int> { value: 8 };
    printf("%d %d\n", holder.value, shapes.Holder<int>.make(9).value);
    printf("%s\n", describe<int>(shapes.Checked<int>.Pending));

    loop (local kind: int = 0; kind < 4; kind = kind + 1) {
        try {
            fail(kind);
        } catch (signal: Signal) {
            printf("signal %d\n", strength(signal));
        } catch (outcome: Outcome<int, string>) {
            printf("outcome %s\n", describe<int>(outcome));
        } catch (_number: int) {
            printf("an int clause does not catch a uint\n");
        } catch (number: uint) {
            printf("uint %d\n", cast<int>(number));
        } catch (scale: Lambda<int>(int)) {
            printf("lambda %d\n", scale(4));
        }
    }
    return 0;
}

enum Signal {
    Off,
    Level(int),
}
