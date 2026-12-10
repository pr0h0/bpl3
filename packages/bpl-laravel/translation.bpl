import [Json], [JsonValue] from "bpl-json";
import [Array] from "std/array.bpl";
import [Env] from "std/env.bpl";
import [FS] from "std/fs.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strlen, strncmp from "std/c.bpl";
import phpArrayFile from "./src/php_array.bpl";

export [Translator];
export [Replacements];
export [Lang];
export __;
export transChoice;
export makeReplacements;

# Named values for :placeholders in a translation line, as the replace
# array of __('key', ['name' => 'Dayle']). Names and values are borrowed.
struct Replacements {
    names: Array<string>,
    values: Array<string>,

    frame new() ret Replacements {
        return Replacements { names: Array<string>.new(2), values: Array<string>.new(2) };
    }

    frame destroy(this: *Replacements) {
        this.names.destroy();
        this.values.destroy();
    }

    frame set(this: *Replacements, name: string, value: string) ret *Replacements {
        if ((name == nullptr) || (name[0] == 0) || (value == nullptr)) {
            throw "Invalid translation replacement";
        }
        loop (local i: int = 0; i < this.names.len(); i = i + 1) {
            if (strcmp(this.names.get(i), name) == 0) {
                this.values.set(i, value);
                return this;
            }
        }
        this.names.push(name);
        this.values.push(value);
        return this;
    }
}

# A parsed language file: `lang/<locale>.json` when `group` is empty,
# otherwise `lang/<locale>/<group>.php` (or `.json`). `value` is null for a
# missing file.
struct LanguageFile {
    namespace: String,
    locale: String,
    group: String,
    value: *JsonValue,
}

# A package namespace (Translator::addNamespace) and its lang directory.
struct LanguageNamespace {
    name: String,
    hint: String,
}

# array_replace_recursive($base, $override) on parsed language files:
# nested arrays merge key by key (lists by index), anything else is
# replaced. `base` takes copies of `override`'s values.
frame languageReplace(base: *JsonValue, override: *JsonValue) {
    if (base.isObject() && override.isObject()) {
        loop (local i: int = 0; i < override.len(); i = i + 1) {
            local key: string = override.keyAt(i);
            local incoming: *JsonValue = override.at(i);
            local existing: *JsonValue = base.get(key);
            if ((existing != nullptr) && ((existing.isObject() && incoming.isObject()) || (existing.isArray() && incoming.isArray()))) {
                languageReplace(existing, incoming);
            } else {
                base.set(key, incoming.clone());
            }
        }
        return;
    }
    loop (local i: int = 0; i < override.len(); i = i + 1) {
        local incoming: *JsonValue = override.at(i);
        if (i < base.len()) {
            local existing: *JsonValue = base.at(i);
            if ((existing.isObject() && incoming.isObject()) || (existing.isArray() && incoming.isArray())) {
                languageReplace(existing, incoming);
            } else {
                existing.destroy();
                base.items.set(i, incoming.clone());
            }
        } else {
            base.push(incoming.clone());
        }
    }
}

# A group file under `directory`: <locale>/<group>.php (Laravel's
# FileLoader) or, as a bpl-laravel extension, <locale>/<group>.json; or
# the JSON strings file <locale>.json when `group` is empty. nullptr when
# there is none.
frame languageRead(directory: string, locale: string, group: string) ret *JsonValue {
    local target: StringBuilder = StringBuilder.new(64);
    local owner: *StringBuilder = &target;
    defer owner.destroy();
    target.append(directory);
    target.appendChar('/');
    target.append(locale);
    if (group[0] != 0) {
        target.appendChar('/');
        target.append(group);
        local base: int = target.len();
        target.append(".php");
        if (FS.exists(target.toString())) {
            local source: String = FS.readFile(target.toString());
            local value: *JsonValue = nullptr;
            try {
                value = phpArrayFile(source.data);
            } catch (message: string) {
                source.destroy();
                throw message;
            }
            source.destroy();
            return value;
        }
        target.truncate(base);
    }
    target.append(".json");
    if (!FS.exists(target.toString())) {
        return nullptr;
    }
    local text: String = FS.readFile(target.toString());
    local parsed: *JsonValue = Json.parse(text.data);
    text.destroy();
    if (parsed == nullptr) {
        throw "Invalid JSON language file";
    }
    return parsed;
}

frame languageNameChar(ch: char) ret bool {
    return isLowerLetter(ch) || isUpperLetter(ch) || ((ch >= '0') && (ch <= '9')) || (ch == '_') || (ch == '-');
}

frame localeSafe(locale: string) ret bool {
    if ((locale == nullptr) || (locale[0] == 0)) {
        return false;
    }
    loop (local i: int = 0; locale[i] != 0; i = i + 1) {
        local ch: char = locale[i];
        local ok: bool = ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '_') || (ch == '-');
        if (!ok || (i >= 32)) {
            return false;
        }
    }
    return true;
}

# An empty or unset locale variable means "en".
frame environmentLocale(name: string) ret string {
    local value: string = Env.get(name);
    if ((value == nullptr) || (value[0] == 0)) {
        return "en";
    }
    return value;
}

frame isUpperLetter(ch: char) ret bool {
    return (ch >= 'A') && (ch <= 'Z');
}

frame isLowerLetter(ch: char) ret bool {
    return (ch >= 'a') && (ch <= 'z');
}

# Laravel's translator (Illuminate\Translation\Translator) over the
# language files in `path`: `<locale>.json` holds whole-string keys, and
# `<locale>/<group>.php` (Laravel's `return [...]` files) or
# `<locale>/<group>.json` holds a group's (possibly nested) lines, read as
# "group.key.subkey". Files load on first use and stay cached.
struct Translator {
    path: String,
    locale: String,
    fallback: String,
    files: Array<LanguageFile>,
    namespaces: Array<LanguageNamespace>,
    jsonPaths: Array<String>,

    frame new(path: string, locale: string) ret Translator {
        if ((path == nullptr) || !localeSafe(locale)) {
            throw "Invalid translator path or locale";
        }
        return Translator { path: String.new(path), locale: String.new(locale), fallback: String.new(locale), files: Array<LanguageFile>.new(4), namespaces: Array<LanguageNamespace>.new(0), jsonPaths: Array<String>.new(0) };
    }

    # A translator for APP_LOCALE and APP_FALLBACK_LOCALE (both "en" by
    # default), as config/app.php reads them.
    frame fromEnvironment(path: string) ret Translator {
        local translator: Translator = Translator.new(path, environmentLocale("APP_LOCALE"));
        try {
            translator.setFallback(environmentLocale("APP_FALLBACK_LOCALE"));
        } catch (message: string) {
            translator.destroy();
            throw message;
        }
        return translator;
    }

    frame destroy(this: *Translator) {
        this.path.destroy();
        this.locale.destroy();
        this.fallback.destroy();
        loop (local i: int = 0; i < this.files.len(); i = i + 1) {
            local file: *LanguageFile = this.files.getRef(i);
            file.namespace.destroy();
            file.locale.destroy();
            file.group.destroy();
            if (file.value != nullptr) {
                file.value.destroy();
            }
        }
        this.files.destroy();
        loop (local i: int = 0; i < this.namespaces.len(); i = i + 1) {
            this.namespaces.getRef(i).name.destroy();
            this.namespaces.getRef(i).hint.destroy();
        }
        this.namespaces.destroy();
        loop (local i: int = 0; i < this.jsonPaths.len(); i = i + 1) {
            this.jsonPaths.getRef(i).destroy();
        }
        this.jsonPaths.destroy();
    }

    # Translator::addNamespace: "name::group.key" reads `hint`'s
    # <locale>/<group>.php, with lang/vendor/<name>/<locale>/<group>.php
    # replacing its lines recursively.
    frame addNamespace(this: *Translator, name: string, hint: string) {
        if ((name == nullptr) || (name[0] == 0) || (hint == nullptr)) {
            throw "Invalid translation namespace";
        }
        loop (local i: int = 0; name[i] != 0; i = i + 1) {
            if (!languageNameChar(name[i]) && (name[i] != '.')) {
                throw "Invalid translation namespace";
            }
        }
        loop (local i: int = 0; i < this.namespaces.len(); i = i + 1) {
            local existing: *LanguageNamespace = this.namespaces.getRef(i);
            if (strcmp(existing.name.data, name) == 0) {
                existing.hint.destroy();
                existing.hint = String.new(hint);
                this.flush();
                return;
            }
        }
        this.namespaces.push(LanguageNamespace { name: String.new(name), hint: String.new(hint) });
        this.flush();
    }

    # Translator::addJsonPath: a package's <locale>.json strings, which
    # the application's own file overrides.
    frame addJsonPath(this: *Translator, path: string) {
        if (path == nullptr) {
            throw "Invalid translation path";
        }
        this.jsonPaths.push(String.new(path));
        this.flush();
    }

    # The registered namespace hints, as getLoader()->namespaces().
    frame namespaceHint(this: *Translator, name: string) ret string {
        loop (local i: int = 0; i < this.namespaces.len(); i = i + 1) {
            if (strcmp(this.namespaces.getRef(i).name.data, name) == 0) {
                return this.namespaces.getRef(i).hint.data;
            }
        }
        return nullptr;
    }

    frame setLocale(this: *Translator, locale: string) {
        if (!localeSafe(locale)) {
            throw "Invalid locale";
        }
        this.locale.destroy();
        this.locale = String.new(locale);
    }

    frame getLocale(this: *Translator) ret string {
        return this.locale.data;
    }

    frame setFallback(this: *Translator, locale: string) {
        if (!localeSafe(locale)) {
            throw "Invalid locale";
        }
        this.fallback.destroy();
        this.fallback = String.new(locale);
    }

    frame getFallback(this: *Translator) ret string {
        return this.fallback.data;
    }

    # Drops the cached files so edits are read again.
    frame flush(this: *Translator) {
        loop (local i: int = 0; i < this.files.len(); i = i + 1) {
            local file: *LanguageFile = this.files.getRef(i);
            file.namespace.destroy();
            file.locale.destroy();
            file.group.destroy();
            if (file.value != nullptr) {
                file.value.destroy();
            }
        }
        this.files.clear();
    }

    # FileLoader::load for the application ("*") or a package namespace.
    # An empty `group` is the JSON strings file, merged from the
    # addJsonPath directories and then the application's.
    frame load(this: *Translator, namespace: string, locale: string, group: string) ret *JsonValue {
        loop (local i: int = 0; i < this.files.len(); i = i + 1) {
            local file: *LanguageFile = this.files.getRef(i);
            if ((strcmp(file.namespace.data, namespace) == 0) && (strcmp(file.locale.data, locale) == 0) && (strcmp(file.group.data, group) == 0)) {
                return file.value;
            }
        }
        local value: *JsonValue = nullptr;
        try {
            if (group[0] == 0) {
                loop (local i: int = 0; i <= this.jsonPaths.len(); i = i + 1) {
                    local directory: string = this.path.data;
                    if (i < this.jsonPaths.len()) {
                        directory = this.jsonPaths.getRef(i).data;
                    }
                    local strings: *JsonValue = languageRead(directory, locale, "");
                    if (strings != nullptr) {
                        if (value == nullptr) {
                            value = strings;
                        } else {
                            # array_merge: later files replace whole lines.
                            loop (local k: int = 0; k < strings.len(); k = k + 1) {
                                value.set(strings.keyAt(k), strings.at(k).clone());
                            }
                            strings.destroy();
                        }
                    }
                }
            } else if (strcmp(namespace, "*") == 0) {
                value = languageRead(this.path.data, locale, group);
            } else {
                local hint: string = this.namespaceHint(namespace);
                if (hint != nullptr) {
                    value = languageRead(hint, locale, group);
                    local vendor: StringBuilder = StringBuilder.new(64);
                    vendor.append(this.path.data);
                    vendor.append("/vendor/");
                    vendor.append(namespace);
                    local override: *JsonValue = nullptr;
                    try {
                        override = languageRead(vendor.toString(), locale, group);
                    } catch (message: string) {
                        vendor.destroy();
                        throw message;
                    }
                    vendor.destroy();
                    if (override != nullptr) {
                        if (value == nullptr) {
                            value = override;
                        } else {
                            languageReplace(value, override);
                            override.destroy();
                        }
                    }
                }
            }
        } catch (message: string) {
            if (value != nullptr) {
                value.destroy();
            }
            throw message;
        }
        this.files.push(LanguageFile { namespace: String.new(namespace), locale: String.new(locale), group: String.new(group), value: value });
        return value;
    }

    # The raw line for `key` in `locale`, or nullptr.
    frame groupLine(this: *Translator, key: string, locale: string) ret string {
        # NamespacedItemResolver::parseKey: "namespace::group.item".
        local namespace: StringBuilder = StringBuilder.new(16);
        local namespaceOwner: *StringBuilder = &namespace;
        defer namespaceOwner.destroy();
        local start: int = 0;
        loop (local i: int = 0; key[i] != 0; i = i + 1) {
            if ((key[i] == ':') && (key[i + 1] == ':')) {
                if (i == 0) {
                    return nullptr;
                }
                loop (local j: int = 0; j < i; j = j + 1) {
                    if (!languageNameChar(key[j]) && (key[j] != '.')) {
                        return nullptr;
                    }
                    namespace.appendChar(key[j]);
                }
                start = i + 2;
                break;
            }
        }
        if (namespace.len() == 0) {
            namespace.appendChar('*');
        }
        local dot: int = -1;
        loop (local i: int = start; key[i] != 0; i = i + 1) {
            if (key[i] == '.') {
                dot = i;
                break;
            }
        }
        if (dot <= start) {
            return nullptr;
        }
        local group: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &group;
        defer owner.destroy();
        loop (local i: int = start; i < dot; i = i + 1) {
            if (!languageNameChar(key[i])) {
                return nullptr;
            }
            group.appendChar(key[i]);
        }
        local values: *JsonValue = this.load(namespace.toString(), locale, group.toString());
        if (values == nullptr) {
            return nullptr;
        }
        local line: *JsonValue = values.path(&key[dot + 1]);
        if ((line == nullptr) || !line.isString()) {
            return nullptr;
        }
        return line.asString(nullptr);
    }

    # The untranslated line for `key`: the locale's JSON file, then its
    # group files, then the fallback locale's group files. nullptr when no
    # string line exists.
    frame lineFor(this: *Translator, key: string, locale: string, fallback: bool) ret string {
        if (key == nullptr) {
            throw "Missing translation key";
        }
        local strings: *JsonValue = this.load("*", locale, "");
        if (strings != nullptr) {
            local direct: *JsonValue = strings.get(key);
            if ((direct != nullptr) && direct.isString()) {
                return direct.asString(nullptr);
            }
        }
        local line: string = this.groupLine(key, locale);
        if ((line == nullptr) && fallback && (strcmp(locale, this.fallback.data) != 0)) {
            line = this.groupLine(key, this.fallback.data);
        }
        return line;
    }

    # Whether `key` has a translation in the current or fallback locale.
    frame has(this: *Translator, key: string) ret bool {
        return this.lineFor(key, this.locale.data, true) != nullptr;
    }

    frame hasForLocale(this: *Translator, key: string, locale: string) ret bool {
        if (!localeSafe(locale)) {
            throw "Invalid locale";
        }
        return this.lineFor(key, locale, false) != nullptr;
    }

    # Translates `key` with :placeholder replacements (nullptr for none),
    # as __(). A missing key comes back as the key itself. The caller
    # destroys the String.
    frame get(this: *Translator, key: string, replace: *Replacements) ret String {
        return this.getForLocale(key, replace, this.locale.data);
    }

    frame getForLocale(this: *Translator, key: string, replace: *Replacements, locale: string) ret String {
        if (!localeSafe(locale)) {
            throw "Invalid locale";
        }
        local line: string = this.lineFor(key, locale, true);
        if (line == nullptr) {
            line = key;
        }
        return makeReplacements(line, replace, nullptr);
    }

    # Picks the plural form of `key` for `count`, as trans_choice(). Lines
    # separate forms with '|' and may mark them with {n}, [a,b], [a,*] or
    # [*,b]; otherwise the locale's plural rule chooses. :count is replaced
    # with the number. The caller destroys the String.
    frame choice(this: *Translator, key: string, count: long, replace: *Replacements) ret String {
        local line: string = this.lineFor(key, this.locale.data, true);
        if (line == nullptr) {
            line = key;
        }
        # Laravel's localeForChoice: plural rules follow the locale the
        # line came from.
        local rules: string = this.locale.data;
        if (!this.hasForLocale(key, rules)) {
            rules = this.fallback.data;
        }
        local selected: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &selected;
        defer owner.destroy();
        selectPlural(line, count, rules, &selected);
        local number: StringBuilder = StringBuilder.new(24);
        local numberOwner: *StringBuilder = &number;
        defer numberOwner.destroy();
        number.appendLong(count);
        return makeReplacements(selected.toString(), replace, number.toString());
    }
}

# Replaces :name, :Name and :NAME with the value as given, with its first
# letter uppercased, and uppercased, choosing the longest name that
# matches at each colon, as Laravel's makeReplacements and strtr do.
frame makeReplacements(line: string, replace: *Replacements, count: string) ret String {
    local out: StringBuilder = StringBuilder.new(cast<int>(strlen(line)) + 16);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    local i: int = 0;
    loop (line[i] != 0) {
        if (line[i] != ':') {
            out.appendChar(line[i]);
            i = i + 1;
            continue;
        }
        local best: int = -1;
        local bestLength: int = 0;
        local bestCase: int = 0;
        local total: int = 0;
        if (replace != nullptr) {
            total = replace.names.len();
        }
        loop (local r: int = 0; r <= total; r = r + 1) {
            local name: string = nullptr;
            if (r < total) {
                name = replace.names.get(r);
            } else if (count != nullptr) {
                name = "count";
            }
            # trans_choice() sets :count itself, replacing any given value.
            if ((r < total) && (count != nullptr) && (strcmp(name, "count") == 0)) {
                name = nullptr;
            }
            if (name == nullptr) {
                continue;
            }
            local length: int = cast<int>(strlen(name));
            if (length <= bestLength) {
                continue;
            }
            local variant: int = matchName(&line[i + 1], name, length);
            if (variant >= 0) {
                best = r;
                bestLength = length;
                bestCase = variant;
            }
        }
        if (best < 0) {
            out.appendChar(':');
            i = i + 1;
            continue;
        }
        local value: string = count;
        if (best < total) {
            value = replace.values.get(best);
        }
        appendCased(&out, value, bestCase);
        i = i + 1 + bestLength;
    }
    return String.new(out.toString());
}

# 0 when `text` starts with `name` as written, 1 for its ucfirst form,
# 2 for its uppercase form, -1 otherwise.
frame matchName(text: string, name: string, length: int) ret int {
    if (strncmp(text, name, cast<long>(length)) == 0) {
        return 0;
    }
    local first: bool = true;
    local upper: bool = true;
    loop (local i: int = 0; i < length; i = i + 1) {
        if (text[i] == 0) {
            return -1;
        }
        local wanted: char = name[i];
        local upperWanted: char = wanted;
        if (isLowerLetter(wanted)) {
            upperWanted = wanted - cast<char>(32);
        }
        if (text[i] != upperWanted) {
            upper = false;
        }
        if ((i == 0) && (text[i] != upperWanted)) {
            first = false;
        }
        if ((i > 0) && (text[i] != wanted)) {
            first = false;
        }
    }
    if (first) {
        return 1;
    }
    if (upper) {
        return 2;
    }
    return -1;
}

frame appendCased(out: *StringBuilder, value: string, variant: int) {
    loop (local i: int = 0; value[i] != 0; i = i + 1) {
        local ch: char = value[i];
        if (((variant == 2) || ((variant == 1) && (i == 0))) && isLowerLetter(ch)) {
            ch = ch - cast<char>(32);
        }
        out.appendChar(ch);
    }
}

# Parses a trimmed integer bound from text[start, end); '*' sets `star`.
frame parseBound(text: string, start: int, end: int, star: *bool, ok: *bool) ret long {
    local first: int = start;
    local last: int = end;
    loop ((first < last) && (text[first] == ' ')) {
        first = first + 1;
    }
    loop ((last > first) && (text[last - 1] == ' ')) {
        last = last - 1;
    }
    star[0] = false;
    if (((last - first) == 1) && (text[first] == '*')) {
        star[0] = true;
        return 0;
    }
    local negative: bool = false;
    if ((first < last) && (text[first] == '-')) {
        negative = true;
        first = first + 1;
    }
    if (first >= last) {
        ok[0] = false;
        return 0;
    }
    local value: long = 0;
    loop (local i: int = first; i < last; i = i + 1) {
        if ((text[i] < '0') || (text[i] > '9')) {
            ok[0] = false;
            return 0;
        }
        value = (value * 10) + cast<long>(text[i] - '0');
    }
    if (negative) {
        return -value;
    }
    return value;
}

# Laravel's MessageSelector::extractFromString: a segment starting with
# {condition} or [condition]. "a,b" is an inclusive range where '*' leaves
# a side open; otherwise the condition must equal `count`. `body` receives
# where the text after the condition starts, or -1 without a condition.
frame conditionMatches(segment: string, count: long, body: *int) ret bool {
    body[0] = -1;
    if ((segment[0] != '{') && (segment[0] != '[')) {
        return false;
    }
    local close: int = 1;
    local comma: int = -1;
    loop ((segment[close] != '}') && (segment[close] != ']')) {
        local ch: char = segment[close];
        if ((ch == 0) || (ch == '{') || (ch == '[')) {
            return false;
        }
        if ((ch == ',') && (comma < 0)) {
            comma = close;
        }
        close = close + 1;
    }
    body[0] = close + 1;
    local ok: bool = true;
    local fromStar: bool = false;
    local toStar: bool = false;
    if (comma < 0) {
        local value: long = parseBound(segment, 1, close, &fromStar, &ok);
        return ok && !fromStar && (value == count);
    }
    local lower: long = parseBound(segment, 1, comma, &fromStar, &ok);
    local upper: long = parseBound(segment, comma + 1, close, &toStar, &ok);
    if (!ok) {
        return false;
    }
    if (toStar && !fromStar) {
        return count >= lower;
    }
    if (fromStar && !toStar) {
        return count <= upper;
    }
    if (fromStar || toStar) {
        return false;
    }
    return (count >= lower) && (count <= upper);
}

frame appendTrimmed(out: *StringBuilder, text: string, start: int, end: int) {
    local first: int = start;
    local last: int = end;
    loop ((first < last) && ((text[first] == ' ') || (text[first] == '\n') || (text[first] == '\t'))) {
        first = first + 1;
    }
    loop ((last > first) && ((text[last - 1] == ' ') || (text[last - 1] == '\n') || (text[last - 1] == '\t'))) {
        last = last - 1;
    }
    loop (local i: int = first; i < last; i = i + 1) {
        out.appendChar(text[i]);
    }
}

# Laravel's MessageSelector::choose.
frame selectPlural(line: string, count: long, locale: string, out: *StringBuilder) {
    local starts: Array<int> = Array<int>.new(4);
    local ends: Array<int> = Array<int>.new(4);
    local owner: *Array<int> = &starts;
    local endsOwner: *Array<int> = &ends;
    defer {
        owner.destroy();
        endsOwner.destroy();
    }
    local start: int = 0;
    local i: int = 0;
    loop {
        if ((line[i] == '|') || (line[i] == 0)) {
            starts.push(start);
            ends.push(i);
            if (line[i] == 0) {
                break;
            }
            start = i + 1;
        }
        i = i + 1;
    }
    local segment: StringBuilder = StringBuilder.new(64);
    local segmentOwner: *StringBuilder = &segment;
    defer segmentOwner.destroy();
    # An explicit condition wins.
    loop (local s: int = 0; s < starts.len(); s = s + 1) {
        segment.clear();
        loop (local k: int = starts.get(s); k < ends.get(s); k = k + 1) {
            segment.appendChar(line[k]);
        }
        local body: int = -1;
        if (conditionMatches(segment.toString(), count, &body)) {
            appendTrimmed(out, segment.toString(), body, segment.len());
            return;
        }
    }
    # Otherwise strip the conditions and use the plural rule.
    local index: int = pluralIndex(locale, count);
    if ((index >= starts.len()) || (index < 0)) {
        index = 0;
    }
    segment.clear();
    loop (local k: int = starts.get(index); k < ends.get(index); k = k + 1) {
        segment.appendChar(line[k]);
    }
    # Laravel strips the condition but does not trim this form.
    local body: int = -1;
    conditionMatches(segment.toString(), count, &body);
    if (body < 0) {
        body = 0;
    }
    local text: string = segment.toString();
    loop (local k: int = body; k < segment.len(); k = k + 1) {
        out.appendChar(text[k]);
    }
}

frame localeIs(locale: string, names: string) ret bool {
    # Compare the language part, and the full locale for pt_BR.
    local length: int = 0;
    loop ((locale[length] != 0) && (locale[length] != '_') && (locale[length] != '-')) {
        length = length + 1;
    }
    local i: int = 0;
    loop {
        local start: int = i;
        loop ((names[i] != 0) && (names[i] != ',')) {
            i = i + 1;
        }
        local candidate: int = i - start;
        if ((candidate == length) && (strncmp(&names[start], locale, cast<long>(length)) == 0)) {
            return true;
        }
        if ((candidate == cast<int>(strlen(locale))) && (strncmp(&names[start], locale, cast<long>(candidate)) == 0)) {
            return true;
        }
        if (names[i] == 0) {
            return false;
        }
        i = i + 1;
    }
    return false;
}

# Laravel's MessageSelector::getPluralIndex (from Symfony's rules).
frame pluralIndex(locale: string, number: long) ret int {
    local n: long = number;
    if (n < 0) {
        n = -n;
    }
    if ((strcmp(locale, "pt_BR") == 0) || (strcmp(locale, "pt-BR") == 0)) {
        if (n > 1) {
            return 1;
        }
        return 0;
    }
    if (localeIs(locale, "az,bo,dz,id,ja,jv,ka,km,kn,ko,ms,th,tr,vi,zh")) {
        return 0;
    }
    if (localeIs(locale, "af,bn,bg,ca,da,de,el,en,eo,es,et,eu,fa,fi,fo,fur,fy,gl,gu,ha,he,hu,is,it,ku,lb,ml,mn,mr,nah,nb,ne,nl,nn,no,om,or,pa,pap,ps,pt,so,sq,sv,sw,ta,te,tk,ur,zu")) {
        if (n == 1) {
            return 0;
        }
        return 1;
    }
    if (localeIs(locale, "am,bh,fil,fr,gun,hi,hy,ln,mg,nso,xbr,ti,wa")) {
        if ((n == 0) || (n == 1)) {
            return 0;
        }
        return 1;
    }
    if (localeIs(locale, "be,bs,hr,ru,sh,sr,uk")) {
        if (((n % 10) == 1) && ((n % 100) != 11)) {
            return 0;
        }
        if (((n % 10) >= 2) && ((n % 10) <= 4) && (((n % 100) < 10) || ((n % 100) >= 20))) {
            return 1;
        }
        return 2;
    }
    if (localeIs(locale, "cs,sk")) {
        if (n == 1) {
            return 0;
        }
        if ((n >= 2) && (n <= 4)) {
            return 1;
        }
        return 2;
    }
    if (localeIs(locale, "ga")) {
        if (n == 1) {
            return 0;
        }
        if (n == 2) {
            return 1;
        }
        return 2;
    }
    if (localeIs(locale, "lt")) {
        if (((n % 10) == 1) && ((n % 100) != 11)) {
            return 0;
        }
        if (((n % 10) >= 2) && (((n % 100) < 10) || ((n % 100) >= 20))) {
            return 1;
        }
        return 2;
    }
    if (localeIs(locale, "sl")) {
        if ((n % 100) == 1) {
            return 0;
        }
        if ((n % 100) == 2) {
            return 1;
        }
        if (((n % 100) == 3) || ((n % 100) == 4)) {
            return 2;
        }
        return 3;
    }
    if (localeIs(locale, "mk")) {
        if ((n % 10) == 1) {
            return 0;
        }
        return 1;
    }
    if (localeIs(locale, "mt")) {
        if (n == 1) {
            return 0;
        }
        if ((n == 0) || (((n % 100) > 1) && ((n % 100) < 11))) {
            return 1;
        }
        if (((n % 100) > 10) && ((n % 100) < 20)) {
            return 2;
        }
        return 3;
    }
    if (localeIs(locale, "lv")) {
        if (n == 0) {
            return 0;
        }
        if (((n % 10) == 1) && ((n % 100) != 11)) {
            return 1;
        }
        return 2;
    }
    if (localeIs(locale, "pl")) {
        if (n == 1) {
            return 0;
        }
        if (((n % 10) >= 2) && ((n % 10) <= 4) && (((n % 100) < 12) || ((n % 100) > 14))) {
            return 1;
        }
        return 2;
    }
    if (localeIs(locale, "cy")) {
        if (n == 1) {
            return 0;
        }
        if (n == 2) {
            return 1;
        }
        if ((n == 8) || (n == 11)) {
            return 2;
        }
        return 3;
    }
    if (localeIs(locale, "ro")) {
        if (n == 1) {
            return 0;
        }
        if ((n == 0) || (((n % 100) > 0) && ((n % 100) < 20))) {
            return 1;
        }
        return 2;
    }
    if (localeIs(locale, "ar")) {
        if (n == 0) {
            return 0;
        }
        if (n == 1) {
            return 1;
        }
        if (n == 2) {
            return 2;
        }
        if (((n % 100) >= 3) && ((n % 100) <= 10)) {
            return 3;
        }
        if (((n % 100) >= 11) && ((n % 100) <= 99)) {
            return 4;
        }
        return 5;
    }
    return 0;
}

global langTranslator: *Translator = nullptr;

# The application translator behind __(), transChoice() and Lang, as
# app('translator'). Lang.use() borrows it.
struct Lang {
    frame use(translator: *Translator) {
        langTranslator = translator;
    }

    frame translator() ret *Translator {
        if (langTranslator == nullptr) {
            throw "No translator: call Lang.use() first";
        }
        return langTranslator;
    }

    frame get(key: string, replace: *Replacements) ret String {
        return Lang.translator().get(key, replace);
    }

    frame choice(key: string, count: long, replace: *Replacements) ret String {
        return Lang.translator().choice(key, count, replace);
    }

    frame has(key: string) ret bool {
        return Lang.translator().has(key);
    }

    frame setLocale(locale: string) {
        Lang.translator().setLocale(locale);
    }

    frame getLocale() ret string {
        return Lang.translator().getLocale();
    }
}

# Laravel's __() helper; the caller destroys the String.
frame __(key: string, replace: *Replacements) ret String {
    return Lang.get(key, replace);
}

# Laravel's trans_choice() helper; the caller destroys the String.
frame transChoice(key: string, count: long, replace: *Replacements) ret String {
    return Lang.choice(key, count, replace);
}
