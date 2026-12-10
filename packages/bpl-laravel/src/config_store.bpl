# The configuration repository the application booted with, as Laravel's
# config() helper reads it. Framework components read their settings here
# when a repository is bound (Config.load binds one) and fall back to the
# process environment otherwise. A cached configuration is therefore
# enough on its own: the environment file is not loaded with it.

import [JsonKind], [JsonValue] from "bpl-json";
import [Env] from "std/env.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp from "std/c.bpl";

export configBind;
export configUnbind;
export configBound;
export configLookup;
export configText;
export configTextOr;
export configFlag;
export configEnvValue;
export configLookupRoot;

# The bound repository's items (borrowed), or nullptr.
global CONFIG_ITEMS: *JsonValue = nullptr;
# Texts made for non-string values, kept for the life of the process so the
# strings configText returns stay valid. A value only adds an entry when its
# text has not been made before.
global CONFIG_TEXTS: *JsonValue = nullptr;

frame configBind(items: *JsonValue) {
    CONFIG_ITEMS = items;
}

# Unbinds `items` if it is the bound repository.
frame configUnbind(items: *JsonValue) {
    if (CONFIG_ITEMS == items) {
        CONFIG_ITEMS = nullptr;
    }
}

frame configBound() ret bool {
    return CONFIG_ITEMS != nullptr;
}

# The dotted `key` in the bound repository, or nullptr when it is missing or
# no repository is bound. Segments name object members only.
frame configLookup(key: string) ret *JsonValue {
    local current: *JsonValue = CONFIG_ITEMS;
    if (current == nullptr) {
        return nullptr;
    }
    local segment: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &segment;
    defer owner.destroy();
    local i: int = 0;
    loop (current != nullptr) {
        segment.clear();
        loop ((key[i] != 0) && (key[i] != '.')) {
            segment.appendChar(key[i]);
            i = i + 1;
        }
        if (current.kind != JsonKind.Object) {
            return nullptr;
        }
        current = current.get(segment.toString());
        if (key[i] == 0) {
            return current;
        }
        i = i + 1;
    }
    return nullptr;
}

frame configIntern(text: string) ret string {
    if (CONFIG_TEXTS == nullptr) {
        CONFIG_TEXTS = JsonValue.newArray();
    }
    loop (local i: int = 0; i < CONFIG_TEXTS.len(); i = i + 1) {
        local seen: *JsonValue = CONFIG_TEXTS.at(i);
        if (strcmp(seen.text, text) == 0) {
            return seen.text;
        }
    }
    local made: *JsonValue = JsonValue.newString(text);
    CONFIG_TEXTS.push(made);
    return made.text;
}

# A configuration value as the text an environment variable would hold:
# strings as they are, integers in decimal, booleans "true" or "false", and
# lists joined with commas (as APP_PREVIOUS_KEYS is split). Null is nullptr.
frame configValueText(value: *JsonValue) ret string {
    if ((value == nullptr) || (value.kind == JsonKind.Null)) {
        return nullptr;
    }
    if (value.kind == JsonKind.String) {
        return value.text;
    }
    if (value.kind == JsonKind.Bool) {
        if (value.boolean) {
            return "true";
        }
        return "false";
    }
    local out: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    if (value.kind == JsonKind.Number) {
        if (value.exact) {
            out.appendLong(value.integer);
        } else {
            out.appendFloat(value.number);
        }
    } else {
        loop (local i: int = 0; i < value.len(); i = i + 1) {
            local item: string = configValueText(value.at(i));
            if (item == nullptr) {
                continue;
            }
            if (out.len() > 0) {
                out.appendChar(',');
            }
            out.append(item);
        }
    }
    return configIntern(out.toString());
}

# config(key) as text when a repository is bound, else the environment
# variable `variable`. Returns nullptr for a missing or null value.
frame configText(key: string, variable: string) ret string {
    if (CONFIG_ITEMS == nullptr) {
        return Env.get(variable);
    }
    return configValueText(configLookup(key));
}

frame configTextOr(key: string, variable: string, fallback: string) ret string {
    local text: string = configText(key, variable);
    if (text == nullptr) {
        return fallback;
    }
    return text;
}

# A boolean setting: the bound repository's boolean, or the environment
# variable read with Env.getBool ("true", "1", "yes" or "on").
frame configFlag(key: string, variable: string, fallback: bool) ret bool {
    if (CONFIG_ITEMS == nullptr) {
        return Env.getBool(variable, fallback);
    }
    local value: *JsonValue = configLookup(key);
    if ((value == nullptr) || (value.kind == JsonKind.Null)) {
        return fallback;
    }
    if (value.kind == JsonKind.Bool) {
        return value.boolean;
    }
    local text: string = configValueText(value);
    return (strcmp(text, "true") == 0) || (strcmp(text, "1") == 0) || (strcmp(text, "yes") == 0) || (strcmp(text, "on") == 0);
}

# Laravel's env(): the variable's text, with "true", "(true)", "false",
# "(false)", "null", "(null)", "empty" and "(empty)" read as those values.
# A missing variable gives `fallback`, which is adopted (and may be
# nullptr, read as null).
frame configEnvValue(variable: string, fallback: *JsonValue) ret *JsonValue {
    local text: string = Env.get(variable);
    if (text == nullptr) {
        if (fallback == nullptr) {
            return JsonValue.newNull();
        }
        return fallback;
    }
    if (fallback != nullptr) {
        fallback.destroy();
    }
    if ((strcmp(text, "true") == 0) || (strcmp(text, "(true)") == 0)) {
        return JsonValue.newBool(true);
    }
    if ((strcmp(text, "false") == 0) || (strcmp(text, "(false)") == 0)) {
        return JsonValue.newBool(false);
    }
    if ((strcmp(text, "null") == 0) || (strcmp(text, "(null)") == 0)) {
        return JsonValue.newNull();
    }
    if ((strcmp(text, "empty") == 0) || (strcmp(text, "(empty)") == 0)) {
        return JsonValue.newString("");
    }
    return JsonValue.newString(text);
}

# The bound repository's items (borrowed), or nullptr.
frame configLookupRoot() ret *JsonValue {
    return CONFIG_ITEMS;
}
