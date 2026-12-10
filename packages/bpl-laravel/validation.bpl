# Laravel's Validator: rule strings ("required|string|max:255") checked
# against JSON-shaped input with Laravel's semantics and English messages.
#
#     local v: Validator = Validator.fromRequest(req);
#     v.rule("title", "required|string|max:255").rule("tags.*", "distinct");
#     if (v.fails()) {
#         v.sendErrors(res);   # 422 {"message": ..., "errors": {...}}
#     }
#
# Data is copied when the validator is made. Wildcard attributes expand
# over the data, implicit rules (required, present, accepted, ...) run on
# missing and empty values, `sometimes`, `nullable` and `bail` behave as in
# Laravel, and messages come from custom messages, the translator's
# validation.* lines, or the built-in English lines.

import [Request], [Response] from "bpl-express";
import [Json], [JsonValue], [JsonKind] from "bpl-json";
import [Array] from "std/array.bpl";
import [Regex] from "std/regex.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strlen, strncmp, malloc, free, atoi from "std/c.bpl";
import [Translator], [Replacements] from "./translation.bpl";
import phpIsNull, phpIsArray, phpIsList, phpIsString, phpIsBool, phpIsNumber, phpCount, phpAppendKey, phpAppendString, phpIsNumericText, phpIsNumeric, phpNumber, phpNumberText, phpTruthy, phpLooseEqualsText, phpLooseEquals, phpIdentical, phpIsBlank, phpIsIntegerText, phpFilterInt, phpCompareNumericTexts from "./src/php_value.bpl";
import utf8Length, lettersMatch, textHasCase, passwordClasses, validEmail, validUrl, validIpv4, validIpv6, validMacAddress, validUuid, validUlid, validHexColor, compilePhpRegex from "./src/validation_formats.bpl";
import parsePhpDate, parseDateWithFormat from "./src/validation_dates.bpl";
import defaultValidationMessage, appendStudly, appendSnake, appendUpper, appendUcfirst from "./src/validation_messages.bpl";
import requestInput, parseQueryString, registerValue, mergeReplace, isMultipart from "./src/request_input.bpl";
import [UploadedFile], guessExtension, imageSize, fileLower from "./src/uploaded_files.bpl";
import [Multipart], [MultipartPart] from "bpl-web-middleware";
import timezoneGroup, timezoneListed from "./src/timezones.bpl";
import [Rule], [DatabaseRule], [DateRule], [NumericRule], [EnumRule], [AnyOf], [FileRule], [DimensionsRule] from "./src/rule_builders.bpl";

export [Validator];
export [MessageBag];
export [PresenceQuery];
export [Password];
export [Rule];
export [DatabaseRule];
export [DateRule];
export [NumericRule];
export [EnumRule];
export [AnyOf];
export [UploadedFile];
export [FileRule];
export [DimensionsRule];
export requestInput;
export parseQueryString;

global IMPLICIT_RULES: string = "accepted,acceptedif,declined,declinedif,filled,missing,missingif,missingunless,missingwith,missingwithall,present,presentif,presentunless,presentwith,presentwithall,required,requiredif,requiredifaccepted,requiredifdeclined,requiredunless,requiredwith,requiredwithall,requiredwithout,requiredwithoutall";
global DEPENDENT_RULES: string = "after,afterorequal,before,beforeorequal,confirmed,different,excludeif,excludeunless,excludewith,excludewithout,gt,gte,lt,lte,acceptedif,declinedif,requiredif,requiredifaccepted,requiredifdeclined,requiredunless,requiredwith,requiredwithall,requiredwithout,requiredwithoutall,presentif,presentunless,presentwith,presentwithall,prohibited,prohibitedif,prohibitedifaccepted,prohibitedifdeclined,prohibitedunless,prohibits,missingif,missingunless,missingwith,missingwithall,same,unique";
global EXCLUDE_RULES: string = "exclude,excludeif,excludeunless,excludewith,excludewithout";
global SIZE_RULES: string = "size,between,min,max,gt,lt,gte,lte";
global NUMERIC_RULES: string = "numeric,integer,decimal";
global FILE_RULES: string = "file,image,mimes,mimetypes,extensions,dimensions";
# Rules that see an uploaded file as its placeholder value: presence,
# prohibition and exclusion rules, and the size rules (in kilobytes).
global FILE_PASSTHROUGH_RULES: string = "prohibited,prohibitedif,prohibitedifaccepted,prohibitedifdeclined,prohibitedunless,prohibits,exclude,excludeif,excludeunless,excludewith,excludewithout,size,between,min,max,gt,gte,lt,lte";
global PHP_EXTENSIONS: string = "php,php3,php4,php5,php7,php8,phtml,phar";
global POSITION_WORDS: string[10] = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

# Whether `name` is an entry of the comma-separated `list`.
frame inRuleList(list: string, name: string) ret bool {
    local length: int = cast<int>(strlen(name));
    local start: int = 0;
    loop (local i: int = 0; true; i = i + 1) {
        if ((list[i] == ',') || (list[i] == 0)) {
            if (((i - start) == length) && (strncmp(&list[start], name, cast<long>(length)) == 0)) {
                return true;
            }
            if (list[i] == 0) {
                return false;
            }
            start = i + 1;
        }
    }
    return false;
}

# Glob match where "*" matches any run of characters, or of characters
# other than "." when `dots` is false (Str::is and Laravel's [^.]* keys).
frame starMatch(pattern: string, text: string, dots: bool) ret bool {
    if (pattern[0] == 0) {
        return text[0] == 0;
    }
    if (pattern[0] == '*') {
        local i: int = 0;
        loop (true) {
            if (starMatch(&pattern[1], &text[i], dots)) {
                return true;
            }
            if ((text[i] == 0) || (!dots && (text[i] == '.'))) {
                return false;
            }
            i = i + 1;
        }
    }
    if (text[0] != pattern[0]) {
        return false;
    }
    return starMatch(&pattern[1], &text[1], dots);
}

frame hasStar(text: string) ret bool {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if (text[i] == '*') {
            return true;
        }
    }
    return false;
}

frame lowerAscii(ch: char) ret char {
    if ((ch >= 'A') && (ch <= 'Z')) {
        return ch + 32;
    }
    return ch;
}

# Loose equality of two strings as PHP compares them: numerically when both
# are numeric strings.
frame looseTextEquals(left: string, right: string) ret bool {
    if (phpIsNumericText(left) && phpIsNumericText(right)) {
        return phpCompareNumericTexts(left, right) == 0;
    }
    return strcmp(left, right) == 0;
}

# A copy of `text` with every `needle` replaced (case-insensitively for
# ASCII when `caseless`).
frame replacedText(text: string, needle: string, replacement: string, caseless: bool) ret String {
    local out: StringBuilder = StringBuilder.new(64);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    local length: int = cast<int>(strlen(needle));
    local i: int = 0;
    loop (text[i] != 0) {
        local same: bool = length > 0;
        loop (local k: int = 0; k < length; k = k + 1) {
            local a: char = text[i + k];
            local b: char = needle[k];
            if (caseless) {
                a = lowerAscii(a);
                b = lowerAscii(b);
            }
            if ((a != b) || (text[i + k] == 0)) {
                same = false;
                break;
            }
        }
        if (same) {
            out.append(replacement);
            i = i + length;
            continue;
        }
        out.appendChar(text[i]);
        i = i + 1;
    }
    return String.new(out.toString());
}

frame swapText(message: *String, needle: string, replacement: string) {
    local next: String = replacedText(message.data, needle, replacement, false);
    message.destroy();
    *message = next;
}

frame swapCaseless(message: *String, needle: string, replacement: string) {
    local next: String = replacedText(message.data, needle, replacement, true);
    message.destroy();
    *message = next;
}

frame copyText(text: string) ret string {
    local length: long = strlen(text);
    local copy: string = cast<string>(malloc(length + 1));
    if (copy == nullptr) {
        throw "Validator allocation failed";
    }
    loop (local i: long = 0; i <= length; i = i + 1) {
        copy[i] = text[i];
    }
    return copy;
}

# Turns a JSON array into an object keyed "0", "1", ... in place, so keys
# survive unset() and Arr::set() the way PHP array keys do.
frame ensureObject(node: *JsonValue) {
    if (node.kind != JsonKind.Array) {
        return;
    }
    local key: StringBuilder = StringBuilder.new(16);
    local owner: *StringBuilder = &key;
    defer owner.destroy();
    node.kind = JsonKind.Object;
    loop (local i: int = 0; i < node.items.len(); i = i + 1) {
        key.clear();
        key.appendInt(i);
        node.keys.push(copyText(key.toString()));
    }
}

# A member of an array or object by its key text; nullptr when missing.
frame childOf(node: *JsonValue, key: string) ret *JsonValue {
    if (node == nullptr) {
        return nullptr;
    }
    if (node.kind == JsonKind.Object) {
        return node.get(key);
    }
    if (node.kind != JsonKind.Array) {
        return nullptr;
    }
    local index: long = 0;
    if ((key[0] == '-') || ((key[0] == '0') && (key[1] != 0)) || !phpIsIntegerText(key, &index) || (key[0] == '+') || (key[0] == ' ')) {
        return nullptr;
    }
    if (index >= cast<long>(node.items.len())) {
        return nullptr;
    }
    return node.items.get(cast<int>(index));
}

# The value at a dotted path as Arr::get() reads it: a literal top-level
# key first, then segment by segment. `found` distinguishes a null value
# from a missing key.
frame lookupPath(root: *JsonValue, name: string, found: *bool) ret *JsonValue {
    *found = false;
    if ((root == nullptr) || (name == nullptr)) {
        return nullptr;
    }
    if ((root.kind == JsonKind.Object) && root.has(name)) {
        *found = true;
        return root.get(name);
    }
    local segment: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &segment;
    defer owner.destroy();
    local node: *JsonValue = root;
    local at: int = 0;
    loop (true) {
        segment.clear();
        loop ((name[at] != 0) && (name[at] != '.')) {
            segment.appendChar(name[at]);
            at = at + 1;
        }
        node = childOf(node, segment.toString());
        if (node == nullptr) {
            return nullptr;
        }
        if (name[at] == 0) {
            *found = true;
            return node;
        }
        at = at + 1;
    }
    return nullptr;
}

# Arr::forget() for one dotted key.
frame forgetPath(root: *JsonValue, name: string) {
    if ((root.kind == JsonKind.Object) && root.has(name)) {
        root.remove(name);
        return;
    }
    local segment: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &segment;
    defer owner.destroy();
    local node: *JsonValue = root;
    local at: int = 0;
    loop (true) {
        segment.clear();
        loop ((name[at] != 0) && (name[at] != '.')) {
            segment.appendChar(name[at]);
            at = at + 1;
        }
        if (name[at] == 0) {
            if (phpIsArray(node)) {
                ensureObject(node);
                node.remove(segment.toString());
            }
            return;
        }
        node = childOf(node, segment.toString());
        if (!phpIsArray(node)) {
            return;
        }
        at = at + 1;
    }
}

# Arr::set(): intermediate keys that are missing or not arrays become
# empty arrays; `value` is adopted.
frame setPath(root: *JsonValue, name: string, value: *JsonValue) {
    local segment: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &segment;
    defer owner.destroy();
    local node: *JsonValue = root;
    local at: int = 0;
    loop (true) {
        segment.clear();
        loop ((name[at] != 0) && (name[at] != '.')) {
            segment.appendChar(name[at]);
            at = at + 1;
        }
        ensureObject(node);
        if (name[at] == 0) {
            node.set(segment.toString(), value);
            return;
        }
        local child: *JsonValue = node.get(segment.toString());
        if (!phpIsArray(child)) {
            child = JsonValue.newObject();
            node.set(segment.toString(), child);
        }
        node = child;
        at = at + 1;
    }
}

# A leaf of Arr::dot(): its dotted key and borrowed value.
struct DotLeaf {
    key: String,
    value: *JsonValue,
}

# Arr::dot(): scalars and empty arrays keyed by their dotted path.
frame collectLeaves(node: *JsonValue, prefix: *StringBuilder, out: *Array<DotLeaf>) {
    if (!phpIsArray(node) || (node.items.len() == 0)) {
        out.push(DotLeaf { key: String.new(prefix.toString()), value: node });
        return;
    }
    local length: int = prefix.len();
    loop (local i: int = 0; i < node.items.len(); i = i + 1) {
        prefix.truncate(length);
        if (length > 0) {
            prefix.appendChar('.');
        }
        phpAppendKey(prefix, node, i);
        collectLeaves(node.items.get(i), prefix, out);
    }
    prefix.truncate(length);
}

frame releaseLeaves(leaves: *Array<DotLeaf>) {
    loop (local i: int = 0; i < leaves.len(); i = i + 1) {
        leaves.getRef(i).key.destroy();
    }
    leaves.destroy();
}

frame releaseStrings(items: *Array<String>) {
    loop (local i: int = 0; i < items.len(); i = i + 1) {
        items.getRef(i).destroy();
    }
    items.destroy();
}

# Splits a rule's parameter text as str_getcsv($text, escape: '\\') does:
# commas separate fields, and double-quoted fields may contain commas and
# "" for a quote. Inside quotes a backslash keeps itself and the next
# character, so \" does not end the field.
frame splitParameters(text: string, out: *Array<String>) {
    local field: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &field;
    defer owner.destroy();
    local at: int = 0;
    loop (true) {
        field.clear();
        if (text[at] == '"') {
            at = at + 1;
            loop (text[at] != 0) {
                if ((text[at] == '\\') && (text[at + 1] != 0)) {
                    field.appendChar(text[at]);
                    field.appendChar(text[at + 1]);
                    at = at + 2;
                    continue;
                }
                if (text[at] == '"') {
                    if (text[at + 1] == '"') {
                        field.appendChar('"');
                        at = at + 2;
                        continue;
                    }
                    at = at + 1;
                    break;
                }
                field.appendChar(text[at]);
                at = at + 1;
            }
            loop ((text[at] != 0) && (text[at] != ',')) {
                field.appendChar(text[at]);
                at = at + 1;
            }
        } else {
            loop ((text[at] != 0) && (text[at] != ',')) {
                field.appendChar(text[at]);
                at = at + 1;
            }
        }
        out.push(String.new(field.toString()));
        if (text[at] == 0) {
            return;
        }
        at = at + 1;
    }
}

# One parsed rule: its Str::studly() name, the snake_case message key, a
# lowercase name rules dispatch on, and its parameters. Closure rules keep
# an index into the validator's closures.
struct ValidationRule {
    name: String,
    key: String,
    canonical: String,
    parameters: Array<String>,
    closure: int,

    frame destroy(this: *ValidationRule) {
        this.name.destroy();
        this.key.destroy();
        this.canonical.destroy();
        releaseStrings(&this.parameters);
    }
}

# Parses "name:param,param" into a rule (regex parameters are kept whole).
frame parseRule(text: string, length: int) ret ValidationRule {
    local start: int = 0;
    loop ((start < length) && ((text[start] == ' ') || (text[start] == '\t'))) {
        start = start + 1;
    }
    local colon: int = start;
    loop ((colon < length) && (text[colon] != ':')) {
        colon = colon + 1;
    }
    local end: int = colon;
    loop ((end > start) && ((text[end - 1] == ' ') || (text[end - 1] == '\t'))) {
        end = end - 1;
    }
    local raw: StringBuilder = StringBuilder.new(32);
    local rawOwner: *StringBuilder = &raw;
    defer rawOwner.destroy();
    raw.appendBytes(&text[start], cast<long>(end - start));
    local studly: StringBuilder = StringBuilder.new(32);
    local studlyOwner: *StringBuilder = &studly;
    defer studlyOwner.destroy();
    appendStudly(&studly, raw.toString());
    if (strcmp(studly.toString(), "Int") == 0) {
        studly.clear();
        studly.append("Integer");
    } else if (strcmp(studly.toString(), "Bool") == 0) {
        studly.clear();
        studly.append("Boolean");
    }
    local snake: StringBuilder = StringBuilder.new(32);
    local snakeOwner: *StringBuilder = &snake;
    defer snakeOwner.destroy();
    appendSnake(&snake, studly.toString());
    local canonical: StringBuilder = StringBuilder.new(32);
    local canonicalOwner: *StringBuilder = &canonical;
    defer canonicalOwner.destroy();
    local name: string = studly.toString();
    loop (local i: int = 0; name[i] != 0; i = i + 1) {
        canonical.appendChar(lowerAscii(name[i]));
    }
    local rule: ValidationRule = ValidationRule { name: String.new(name), key: String.new(snake.toString()), canonical: String.new(canonical.toString()), parameters: Array<String>.new(0), closure: -1 };
    if (colon < length) {
        local params: StringBuilder = StringBuilder.new(32);
        local paramsOwner: *StringBuilder = &params;
        defer paramsOwner.destroy();
        params.appendBytes(&text[colon + 1], cast<long>(length - colon - 1));
        if ((strcmp(rule.canonical.data, "regex") == 0) || (strcmp(rule.canonical.data, "notregex") == 0)) {
            rule.parameters.push(String.new(params.toString()));
        } else {
            splitParameters(params.toString(), &rule.parameters);
        }
    }
    return rule;
}

# Rules written for one attribute (which may contain "*").
struct AttributeRules {
    attribute: String,
    rules: Array<ValidationRule>,

    frame destroy(this: *AttributeRules) {
        this.attribute.destroy();
        loop (local i: int = 0; i < this.rules.len(); i = i + 1) {
            this.rules.getRef(i).destroy();
        }
        this.rules.destroy();
    }
}

# A concrete attribute after wildcard expansion, with the pattern it came
# from, the keys its asterisks matched, and borrowed rules.
struct ExpandedAttribute {
    name: String,
    primary: String,
    keys: Array<String>,
    implicit: bool,
    removed: bool,
    rules: Array<*ValidationRule>,

    frame destroy(this: *ExpandedAttribute) {
        this.name.destroy();
        this.primary.destroy();
        releaseStrings(&this.keys);
        this.rules.destroy();
    }
}

struct WildcardMatch {
    name: String,
    keys: Array<String>,
    leaf: bool,
}

struct TextPair {
    key: String,
    value: String,
}

struct ValueName {
    attribute: String,
    value: String,
    display: String,
}

struct FailedRule {
    attribute: String,
    rule: String,
}

struct ValidationExtension {
    name: String,
    implicit: bool,
    check: Lambda<bool>(string, *JsonValue, *Array<String>),
}

# A closure rule returns nullptr to pass or a failure message, which may
# use :attribute and the other placeholders.
struct ValidationClosure {
    check: Lambda<string>(string, *JsonValue),
}

struct ValidationAfterHook {
    run: Lambda<void>(*Validator),
}

# A presence check from exists or unique, handed to the verifier, which
# returns the number of matching rows: getCount (`value`, optionally
# excluding the row whose `idColumn` equals `excludeId`) or getMultiCount
# (`values`, for an array). `extra` holds column/value pairs of further
# conditions ("NULL", "NOT_NULL" and "!value" as in Laravel).
struct PresenceQuery {
    table: string,
    column: string,
    value: string,
    values: *Array<String>,
    excludeId: string,
    idColumn: string,
    extra: *Array<String>,
}

struct PresenceVerifier {
    count: Lambda<long>(*PresenceQuery),
}

struct MessageList {
    key: String,
    messages: Array<String>,
}

# Validation errors keyed by attribute, in the order they were added.
struct MessageBag {
    lists: Array<MessageList>,

    frame new() ret MessageBag {
        return MessageBag { lists: Array<MessageList>.new(0) };
    }

    frame destroy(this: *MessageBag) {
        loop (local i: int = 0; i < this.lists.len(); i = i + 1) {
            local list: *MessageList = this.lists.getRef(i);
            list.key.destroy();
            releaseStrings(&list.messages);
        }
        this.lists.destroy();
    }

    frame indexOf(this: *MessageBag, key: string) ret int {
        loop (local i: int = 0; i < this.lists.len(); i = i + 1) {
            if (strcmp(this.lists.getRef(i).key.data, key) == 0) {
                return i;
            }
        }
        return -1;
    }

    # Adds a message unless the key already holds the same one.
    frame add(this: *MessageBag, key: string, message: string) ret *MessageBag {
        local index: int = this.indexOf(key);
        if (index < 0) {
            this.lists.push(MessageList { key: String.new(key), messages: Array<String>.new(1) });
            index = this.lists.len() - 1;
        }
        local list: *MessageList = this.lists.getRef(index);
        loop (local i: int = 0; i < list.messages.len(); i = i + 1) {
            if (strcmp(list.messages.getRef(i).data, message) == 0) {
                return this;
            }
        }
        list.messages.push(String.new(message));
        return this;
    }

    # Messages for `key` exactly; nullptr when it has none. Borrowed.
    frame get(this: *MessageBag, key: string) ret *Array<String> {
        local index: int = this.indexOf(key);
        if (index < 0) {
            return nullptr;
        }
        return &this.lists.getRef(index).messages;
    }

    # The first message for `key` ("*" matches any characters), or "".
    frame first(this: *MessageBag, key: string) ret string {
        loop (local i: int = 0; i < this.lists.len(); i = i + 1) {
            local list: *MessageList = this.lists.getRef(i);
            if (starMatch(key, list.key.data, true) && (list.messages.len() > 0)) {
                return list.messages.getRef(0).data;
            }
        }
        return "";
    }

    frame has(this: *MessageBag, key: string) ret bool {
        local message: string = this.first(key);
        return message[0] != 0;
    }

    frame missing(this: *MessageBag, key: string) ret bool {
        return !this.has(key);
    }

    # The total number of messages.
    frame count(this: *MessageBag) ret int {
        local total: int = 0;
        loop (local i: int = 0; i < this.lists.len(); i = i + 1) {
            total = total + this.lists.getRef(i).messages.len();
        }
        return total;
    }

    frame isEmpty(this: *MessageBag) ret bool {
        return this.lists.len() == 0;
    }

    frame isNotEmpty(this: *MessageBag) ret bool {
        return this.lists.len() > 0;
    }

    frame size(this: *MessageBag) ret int {
        return this.lists.len();
    }

    frame keyAt(this: *MessageBag, index: int) ret string {
        return this.lists.getRef(index).key.data;
    }

    # Every message in order; the strings are borrowed and the caller
    # destroys the array.
    frame all(this: *MessageBag) ret Array<string> {
        local out: Array<string> = Array<string>.new(this.count());
        loop (local i: int = 0; i < this.lists.len(); i = i + 1) {
            local list: *MessageList = this.lists.getRef(i);
            loop (local k: int = 0; k < list.messages.len(); k = k + 1) {
                out.push(list.messages.getRef(k).data);
            }
        }
        return out;
    }

    frame writeJson(this: *MessageBag, out: *StringBuilder) {
        local tree: *JsonValue = JsonValue.newObject();
        loop (local i: int = 0; i < this.lists.len(); i = i + 1) {
            local list: *MessageList = this.lists.getRef(i);
            local messages: *JsonValue = JsonValue.newArray();
            loop (local k: int = 0; k < list.messages.len(); k = k + 1) {
                messages.push(JsonValue.newString(list.messages.getRef(k).data));
            }
            tree.appendMember(copyText(list.key.data), messages);
        }
        local text: String = tree.stringify();
        out.append(text.data);
        text.destroy();
        tree.destroy();
    }

    # {"field":["message", ...]} as json_encode() writes it. The caller
    # destroys the String.
    frame toJson(this: *MessageBag) ret String {
        local out: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        this.writeJson(&out);
        return String.new(out.toString());
    }
}

global PASSWORD_RULE_CLASS: string = "Illuminate\\Validation\\Rules\\Password";
global ENUM_RULE_CLASS: string = "Illuminate\\Validation\\Rules\\Enum";
global ANY_OF_RULE_CLASS: string = "Illuminate\\Validation\\Rules\\AnyOf";
global CAN_RULE_CLASS: string = "Illuminate\\Validation\\Rules\\Can";

# Laravel's Illuminate\Validation\Rules\Password rule object, built as
# Password.min(8).letters().mixedCase().numbers().symbols() and added with
# Validator.rulePassword. `rules()` text is borrowed until then.
global PASSWORD_DEFAULT_SET: bool = false;
global PASSWORD_DEFAULT: Password;

struct Password {
    minimum: int,
    maximum: int,
    needLetters: bool,
    needMixed: bool,
    needNumbers: bool,
    needSymbols: bool,
    extra: string,
    # uncompromised($threshold): -1 when not checked.
    threshold: int,

    # Password::min($size); sizes below 1 become 1.
    frame min(size: int) ret Password {
        local minimum: int = size;
        if (minimum < 1) {
            minimum = 1;
        }
        return Password { minimum: minimum, maximum: 0, needLetters: false, needMixed: false, needNumbers: false, needSymbols: false, extra: nullptr, threshold: -1 };
    }

    # ->max($size): at most `size` characters.
    frame max(this: Password, size: int) ret Password {
        local copy: Password = this;
        copy.maximum = size;
        return copy;
    }

    # ->letters(): at least one letter (\pL).
    frame letters(this: Password) ret Password {
        local copy: Password = this;
        copy.needLetters = true;
        return copy;
    }

    # ->mixedCase(): an uppercase and a lowercase letter.
    frame mixedCase(this: Password) ret Password {
        local copy: Password = this;
        copy.needMixed = true;
        return copy;
    }

    # ->numbers(): at least one number (\pN).
    frame numbers(this: Password) ret Password {
        local copy: Password = this;
        copy.needNumbers = true;
        return copy;
    }

    # ->symbols(): a separator, symbol or punctuation character.
    frame symbols(this: Password) ret Password {
        local copy: Password = this;
        copy.needSymbols = true;
        return copy;
    }

    # ->rules([...]): further rules, as a rule string, checked with the
    # length rules.
    frame rules(this: Password, rules: string) ret Password {
        local copy: Password = this;
        copy.extra = rules;
        return copy;
    }

    # ->uncompromised($threshold = 0): after the other checks pass, the
    # validator's uncompromised verifier must report the password as seen
    # in at most `threshold` leaks.
    frame uncompromised(this: Password, threshold: int) ret Password {
        local copy: Password = this;
        copy.threshold = threshold;
        if (copy.threshold < 0) {
            copy.threshold = 0;
        }
        return copy;
    }

    # Password::defaults($rule): the rule defaults() returns from now on.
    frame useDefaults(rule: Password) {
        PASSWORD_DEFAULT = rule;
        PASSWORD_DEFAULT_SET = true;
    }

    # Password::defaults(): the rule set with useDefaults, or min(8).
    frame defaults() ret Password {
        if (PASSWORD_DEFAULT_SET) {
            return PASSWORD_DEFAULT;
        }
        return Password.min(8);
    }

    # Forgets the useDefaults rule.
    frame forgetDefaults() {
        PASSWORD_DEFAULT_SET = false;
    }
}

# The placeholder an uploaded file leaves in the data.
frame filePlaceholder(clientName: string) ret string {
    if ((clientName == nullptr) || (clientName[0] == 0)) {
        return "file";
    }
    return clientName;
}

frame stringListHas(values: *Array<String>, name: string) ret bool {
    loop (local i: int = 0; i < values.len(); i = i + 1) {
        if (strcmp(values.getRef(i).data, name) == 0) {
            return true;
        }
    }
    return false;
}

# trim(strtolower($text)). The caller destroys the builder.
frame lowerTrimmed(text: string) ret StringBuilder {
    local out: StringBuilder = StringBuilder.new(16);
    local start: int = 0;
    loop ((text[start] == ' ') || (text[start] == '\t') || (text[start] == '\n') || (text[start] == '\r')) {
        start = start + 1;
    }
    local end: int = cast<int>(strlen(text));
    loop ((end > start) && ((text[end - 1] == ' ') || (text[end - 1] == '\t') || (text[end - 1] == '\n') || (text[end - 1] == '\r'))) {
        end = end - 1;
    }
    loop (local i: int = start; i < end; i = i + 1) {
        out.appendChar(fileLower(text[i]));
    }
    return out;
}

frame maxDouble(left: double, right: double) ret double {
    if (left > right) {
        return left;
    }
    return right;
}

# sscanf($ratio, '%f/%d') with missing or zero parts read as 1, as
# array_replace([1, 1], array_filter(...)) gives.
frame ratioOf(text: string) ret double {
    local numerator: double = phpNumberText(text);
    if (numerator == 0.0) {
        numerator = 1.0;
    }
    local denominator: double = 1.0;
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if (text[i] == '/') {
            local value: long = 0;
            local at: int = i + 1;
            loop ((text[at] >= '0') && (text[at] <= '9')) {
                value = (value * 10) + cast<long>(text[at] - '0');
                at = at + 1;
            }
            if (value != 0) {
                denominator = cast<double>(value);
            }
            break;
        }
    }
    return numerator / denominator;
}

frame noPasswordCheck(_guard: string, _value: string) ret bool {
    return false;
}

frame noUncompromisedCheck(_value: string, _threshold: int) ret bool {
    return true;
}

frame noValidationGate(_ability: string, _arguments: *Array<String>, _value: *JsonValue) ret bool {
    return false;
}

# 0 UTF-8, 1 ASCII, 2 any byte; -1 an unknown encoding, -2 an mbstring
# encoding BPL does not check.
frame encodingMode(name: string) ret int {
    local lowered: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &lowered;
    defer owner.destroy();
    loop (local i: int = 0; name[i] != 0; i = i + 1) {
        lowered.appendChar(lowerAscii(name[i]));
    }
    local text: string = lowered.toString();
    if (strcmp(text, "utf-8") == 0) {
        return 0;
    }
    if (strcmp(text, "ascii") == 0) {
        return 1;
    }
    if (inRuleList("iso-8859-1,8bit,pass", text)) {
        return 2;
    }
    local known: string = "base64,uuencode,html-entities,quoted-printable,7bit,ucs-4,ucs-4be,ucs-4le,ucs-2,ucs-2be,ucs-2le,utf-32,utf-32be,utf-32le,utf-16,utf-16be,utf-16le,utf-7,utf7-imap,euc-jp,sjis,eucjp-win,euc-jp-2004,sjis-win,sjis-mobile#docomo,sjis-mobile#kddi,sjis-mobile#softbank,sjis-mac,sjis-2004,utf-8-mobile#docomo,utf-8-mobile#kddi-a,utf-8-mobile#kddi-b,utf-8-mobile#softbank,cp932,sjis-win,cp51932,jis,iso-2022-jp,iso-2022-jp-ms,gb18030,windows-1252,windows-1254,iso-8859-2,iso-8859-3,iso-8859-4,iso-8859-5,iso-8859-6,iso-8859-7,iso-8859-8,iso-8859-9,iso-8859-10,iso-8859-13,iso-8859-14,iso-8859-15,iso-8859-16,euc-cn,cp936,hz,euc-tw,big-5,cp950,euc-kr,uhc,iso-2022-kr,windows-1251,cp866,koi8-r,koi8-u,armscii-8,cp850,iso-2022-jp-2004,iso-2022-jp-mobile#kddi,cp50220,cp50221,cp50222";
    if (inRuleList(known, text)) {
        return -2;
    }
    return -1;
}

frame encodingTextValid(text: string, mode: int) ret bool {
    if (mode == 2) {
        return true;
    }
    local i: int = 0;
    loop (text[i] != 0) {
        local lead: int = cast<int>(cast<uchar>(text[i]));
        if (lead < 128) {
            i = i + 1;
            continue;
        }
        if (mode == 1) {
            return false;
        }
        local need: int = 0;
        local minimum: int = 0;
        local codepoint: int = 0;
        if ((lead >= 194) && (lead <= 223)) {
            need = 1;
            minimum = 128;
            codepoint = lead & 31;
        } else if ((lead >= 224) && (lead <= 239)) {
            need = 2;
            minimum = 2048;
            codepoint = lead & 15;
        } else if ((lead >= 240) && (lead <= 244)) {
            need = 3;
            minimum = 65536;
            codepoint = lead & 7;
        } else {
            return false;
        }
        loop (local k: int = 1; k <= need; k = k + 1) {
            local next: int = cast<int>(cast<uchar>(text[i + k]));
            if ((next & 192) != 128) {
                return false;
            }
            codepoint = (codepoint << 6) | (next & 63);
        }
        if ((codepoint < minimum) || (codepoint > 1114111) || ((codepoint >= 55296) && (codepoint <= 57343))) {
            return false;
        }
        i = i + need + 1;
    }
    return true;
}

frame encodingValid(value: *JsonValue, mode: int) ret bool {
    if (value == nullptr) {
        return true;
    }
    if (value.kind == JsonKind.String) {
        return encodingTextValid(value.text, mode);
    }
    if (value.kind == JsonKind.Object) {
        loop (local i: int = 0; i < value.keys.len(); i = i + 1) {
            if (!encodingTextValid(value.keys.get(i), mode) || !encodingValid(value.items.get(i), mode)) {
                return false;
            }
        }
        return true;
    }
    if (value.kind == JsonKind.Array) {
        loop (local i: int = 0; i < value.items.len(); i = i + 1) {
            if (!encodingValid(value.items.get(i), mode)) {
                return false;
            }
        }
    }
    return true;
}

# PHP arrays whose keys run 0, 1, 2, ... are lists: turns such objects in
# the validated data (built by dotted keys such as "photos.0") into JSON
# arrays, in place.
frame validationListify(value: *JsonValue) {
    if (value == nullptr) {
        return;
    }
    loop (local i: int = 0; i < value.items.len(); i = i + 1) {
        validationListify(value.items.get(i));
    }
    if ((value.kind != JsonKind.Object) || (value.keys.len() == 0)) {
        return;
    }
    loop (local i: int = 0; i < value.keys.len(); i = i + 1) {
        local key: long = 0;
        if (!phpIsIntegerText(value.keys.get(i), &key) || (key != cast<long>(i))) {
            return;
        }
    }
    loop (value.keys.len() > 0) {
        free(value.keys.pop());
    }
    value.kind = JsonKind.Array;
}

struct Validator {
    data: *JsonValue,
    attributeRules: Array<AttributeRules>,
    expanded: Array<ExpandedAttribute>,
    customMessages: Array<TextPair>,
    fallbackMessages: Array<TextPair>,
    customAttributes: Array<TextPair>,
    customValues: Array<ValueName>,
    extensions: Array<ValidationExtension>,
    closures: Array<ValidationClosure>,
    afterHooks: Array<ValidationAfterHook>,
    verifier: PresenceVerifier,
    hasVerifier: bool,
    # current_password: (guard or nullptr, value) -> whether it matches the
    # guard's authenticated user's password.
    passwordCheck: Lambda<bool>(string, string),
    hasPasswordCheck: bool,
    # Rule::can: (ability, arguments, value) -> Gate::allows.
    gate: Lambda<bool>(string, *Array<String>, *JsonValue),
    hasGate: bool,
    # Password::uncompromised(): (password, threshold) -> whether it is
    # not compromised.
    uncompromisedCheck: Lambda<bool>(string, int),
    hasUncompromisedCheck: bool,
    # Uploaded files by dotted attribute path; the data holds a placeholder
    # (the client file name) at each path.
    files: Array<UploadedFile>,
    translator: *Translator,
    stopFirst: bool,
    evaluated: bool,
    passed: bool,
    messages: MessageBag,
    failedRules: Array<FailedRule>,
    excluded: Array<String>,
    currentRule: *ValidationRule,
    extraNumeric: bool,
    # The text of the last thrown error, kept until the next one or
    # destroy so a catch block can read it.
    failure: String,

    # A validator over a copy of `data` (nullptr validates an empty object).
    frame make(data: *JsonValue) ret Validator {
        local copy: *JsonValue = nullptr;
        if (data == nullptr) {
            copy = JsonValue.newObject();
        } else {
            copy = data.clone();
        }
        return Validator.adopt(copy);
    }

    # A validator over parsed JSON text; invalid JSON throws.
    frame fromJson(text: string) ret Validator {
        local parsed: *JsonValue = Json.parse(text);
        if (parsed == nullptr) {
            throw "Validator input is not valid JSON";
        }
        return Validator.adopt(parsed);
    }

    # A validator over $request->all(): see requestInput. The files of a
    # multipart/form-data body are added as uploaded files under their
    # field names ("photos[]" becomes photos.0, photos.1, ...); a file
    # input left empty is null.
    frame fromRequest(req: *Request) ret Validator {
        local validator: Validator = Validator.adopt(requestInput(req));
        if (!isMultipart(req)) {
            return validator;
        }
        local filesRoot: *JsonValue = JsonValue.newObject();
        local path: StringBuilder = StringBuilder.new(32);
        local pathOwner: *StringBuilder = &path;
        defer pathOwner.destroy();
        try {
            local form: Multipart = Multipart.fromRequest(req);
            local formOwner: *Multipart = &form;
            defer formOwner.destroy();
            loop (local i: int = 0; i < form.count(); i = i + 1) {
                local part: *MultipartPart = form.get(i);
                if (part.filename == nullptr) {
                    continue;
                }
                path.clear();
                if ((part.filename[0] == 0) && (part.size == 0)) {
                    registerValue(filesRoot, part.name, JsonValue.newNull(), &path);
                    continue;
                }
                registerValue(filesRoot, part.name, JsonValue.newString(filePlaceholder(part.filename)), &path);
                if (path.len() > 0) {
                    validator.files.push(UploadedFile.create(path.toString(), part.filename, part.content_type, part.data, part.size));
                }
            }
        } catch {
            # A malformed body has no files.
        }
        mergeReplace(validator.data, filesRoot);
        filesRoot.destroy();
        return validator;
    }

    frame adopt(data: *JsonValue) ret Validator {
        local unset: Lambda<long>(*PresenceQuery) = noPresenceVerifier;
        local noCheck: Lambda<bool>(string, string) = noPasswordCheck;
        local noGate: Lambda<bool>(string, *Array<String>, *JsonValue) = noValidationGate;
        local noUncompromised: Lambda<bool>(string, int) = noUncompromisedCheck;
        return Validator { data: data, attributeRules: Array<AttributeRules>.new(0), expanded: Array<ExpandedAttribute>.new(0), customMessages: Array<TextPair>.new(0), fallbackMessages: Array<TextPair>.new(0), customAttributes: Array<TextPair>.new(0), customValues: Array<ValueName>.new(0), extensions: Array<ValidationExtension>.new(0), closures: Array<ValidationClosure>.new(0), afterHooks: Array<ValidationAfterHook>.new(0), verifier: PresenceVerifier { count: unset }, hasVerifier: false, passwordCheck: noCheck, hasPasswordCheck: false, gate: noGate, hasGate: false, uncompromisedCheck: noUncompromised, hasUncompromisedCheck: false, files: Array<UploadedFile>.new(0), translator: nullptr, stopFirst: false, evaluated: false, passed: false, messages: MessageBag.new(), failedRules: Array<FailedRule>.new(0), excluded: Array<String>.new(0), currentRule: nullptr, extraNumeric: false, failure: String.new("") };
    }

    frame destroy(this: *Validator) {
        this.data.destroy();
        loop (local i: int = 0; i < this.files.len(); i = i + 1) {
            this.files.getRef(i).destroy();
        }
        this.files.destroy();
        loop (local i: int = 0; i < this.attributeRules.len(); i = i + 1) {
            this.attributeRules.getRef(i).destroy();
        }
        this.attributeRules.destroy();
        this.clearExpanded();
        this.expanded.destroy();
        releasePairs(&this.customMessages);
        releasePairs(&this.fallbackMessages);
        releasePairs(&this.customAttributes);
        loop (local i: int = 0; i < this.customValues.len(); i = i + 1) {
            local entry: *ValueName = this.customValues.getRef(i);
            entry.attribute.destroy();
            entry.value.destroy();
            entry.display.destroy();
        }
        this.customValues.destroy();
        loop (local i: int = 0; i < this.extensions.len(); i = i + 1) {
            this.extensions.getRef(i).name.destroy();
        }
        this.extensions.destroy();
        this.closures.destroy();
        this.afterHooks.destroy();
        this.messages.destroy();
        this.clearFailures();
        this.failedRules.destroy();
        this.excluded.destroy();
        this.failure.destroy();
    }

    # Throws `text`, which stays readable until the next error or destroy.
    frame raise(this: *Validator, text: string) {
        this.failure.destroy();
        this.failure = String.new(text);
        throw this.failure.data;
    }

    frame clearExpanded(this: *Validator) {
        loop (local i: int = 0; i < this.expanded.len(); i = i + 1) {
            this.expanded.getRef(i).destroy();
        }
        this.expanded.clear();
    }

    frame clearFailures(this: *Validator) {
        loop (local i: int = 0; i < this.failedRules.len(); i = i + 1) {
            local failed: *FailedRule = this.failedRules.getRef(i);
            failed.attribute.destroy();
            failed.rule.destroy();
        }
        this.failedRules.clear();
        loop (local i: int = 0; i < this.excluded.len(); i = i + 1) {
            this.excluded.getRef(i).destroy();
        }
        this.excluded.clear();
    }

    frame rulesFor(this: *Validator, attribute: string) ret *AttributeRules {
        loop (local i: int = 0; i < this.attributeRules.len(); i = i + 1) {
            if (strcmp(this.attributeRules.getRef(i).attribute.data, attribute) == 0) {
                return this.attributeRules.getRef(i);
            }
        }
        this.attributeRules.push(AttributeRules { attribute: String.new(attribute), rules: Array<ValidationRule>.new(1) });
        return this.attributeRules.getRef(this.attributeRules.len() - 1);
    }

    frame changed(this: *Validator) {
        this.evaluated = false;
    }

    # Adds "|"-separated rules ("required|string|max:255") for `attribute`,
    # which may use "*" wildcards ("items.*.name").
    frame rule(this: *Validator, attribute: string, rules: string) ret *Validator {
        local target: *AttributeRules = this.rulesFor(attribute);
        local start: int = 0;
        loop (local i: int = 0; true; i = i + 1) {
            if ((rules[i] == '|') || (rules[i] == 0)) {
                if (i > start) {
                    local parsed: ValidationRule = parseRule(&rules[start], i - start);
                    if (parsed.name.length > 0) {
                        target.rules.push(parsed);
                    } else {
                        parsed.destroy();
                    }
                }
                if (rules[i] == 0) {
                    break;
                }
                start = i + 1;
            }
        }
        this.changed();
        return this;
    }

    # Adds rules given one per element, as Laravel's array form, so a
    # regex parameter may contain "|".
    frame ruleList(this: *Validator, attribute: string, rules: *Array<string>) ret *Validator {
        local target: *AttributeRules = this.rulesFor(attribute);
        loop (local i: int = 0; i < rules.len(); i = i + 1) {
            local text: string = rules.get(i);
            local parsed: ValidationRule = parseRule(text, cast<int>(strlen(text)));
            if (parsed.name.length > 0) {
                target.rules.push(parsed);
            } else {
                parsed.destroy();
            }
        }
        this.changed();
        return this;
    }

    # One rule object's text, such as Rule.in or DatabaseRule.toString:
    # added whole, so its quoted parameters may contain "|". An empty
    # text (Rule.requiredIf(false)) adds nothing.
    frame ruleObject(this: *Validator, attribute: string, text: string) ret *Validator {
        local target: *AttributeRules = this.rulesFor(attribute);
        local parsed: ValidationRule = parseRule(text, cast<int>(strlen(text)));
        if (parsed.name.length > 0) {
            target.rules.push(parsed);
        } else {
            parsed.destroy();
        }
        this.changed();
        return this;
    }

    # A closure rule, as function ($attribute, $value, $fail): return
    # nullptr to pass or the failure message (a translation key is
    # translated). It runs where it was added in the rule order.
    frame ruleUsing(this: *Validator, attribute: string, check: Lambda<string>(string, *JsonValue)) ret *Validator {
        local target: *AttributeRules = this.rulesFor(attribute);
        this.closures.push(ValidationClosure { check: check });
        target.rules.push(ValidationRule { name: String.new("Closure"), key: String.new("closure"), canonical: String.new("closure"), parameters: Array<String>.new(0), closure: this.closures.len() - 1 });
        this.changed();
        return this;
    }

    # A Password rule object, run where it was added in the rule order.
    frame rulePassword(this: *Validator, attribute: string, password: Password) ret *Validator {
        local target: *AttributeRules = this.rulesFor(attribute);
        local parameters: Array<String> = Array<String>.new(4);
        local number: StringBuilder = StringBuilder.new(16);
        local numberOwner: *StringBuilder = &number;
        defer numberOwner.destroy();
        number.appendInt(password.minimum);
        parameters.push(String.new(number.toString()));
        number.clear();
        number.appendInt(password.maximum);
        parameters.push(String.new(number.toString()));
        local flags: int = 0;
        if (password.needMixed) {
            flags = flags | 1;
        }
        if (password.needLetters) {
            flags = flags | 2;
        }
        if (password.needSymbols) {
            flags = flags | 8;
        }
        if (password.needNumbers) {
            flags = flags | 4;
        }
        number.clear();
        number.appendInt(flags);
        parameters.push(String.new(number.toString()));
        if (password.extra != nullptr) {
            parameters.push(String.new(password.extra));
        } else {
            parameters.push(String.new(""));
        }
        number.clear();
        number.appendInt(password.threshold);
        parameters.push(String.new(number.toString()));
        target.rules.push(ValidationRule { name: String.new(PASSWORD_RULE_CLASS), key: String.new(PASSWORD_RULE_CLASS), canonical: String.new("password"), parameters: parameters, closure: -2 });
        this.changed();
        return this;
    }

    # Password::passes(): an inner validator over the same data, custom
    # messages and attributes runs string, min, max and the extra rules,
    # then adds password.mixed, password.letters, password.symbols and
    # password.numbers failures in that order. Its messages become this
    # attribute's errors, unless a custom message for the attribute and
    # the rule class replaces them.
    frame validatePassword(this: *Validator, entry: *ExpandedAttribute, rule: *ValidationRule) {
        local name: string = entry.name.data;
        local inner: Validator = Validator.make(this.data);
        local innerOwner: *Validator = &inner;
        defer innerOwner.destroy();
        inner.translator = this.translator;
        loop (local i: int = 0; i < this.customMessages.len(); i = i + 1) {
            setPair(&inner.customMessages, this.customMessages.getRef(i).key.data, this.customMessages.getRef(i).value.data);
        }
        loop (local i: int = 0; i < this.customAttributes.len(); i = i + 1) {
            setPair(&inner.customAttributes, this.customAttributes.getRef(i).key.data, this.customAttributes.getRef(i).value.data);
        }
        local rules: StringBuilder = StringBuilder.new(64);
        local rulesOwner: *StringBuilder = &rules;
        defer rulesOwner.destroy();
        rules.append("string|min:");
        rules.append(rule.parameters.getRef(0).data);
        if (strcmp(rule.parameters.getRef(1).data, "0") != 0) {
            rules.append("|max:");
            rules.append(rule.parameters.getRef(1).data);
        }
        if (rule.parameters.getRef(3).length > 0) {
            rules.appendChar('|');
            rules.append(rule.parameters.getRef(3).data);
        }
        inner.rule(name, rules.toString());
        local flags: int = atoi(rule.parameters.getRef(2).data);
        local target: *AttributeRules = inner.rulesFor(name);
        local checks: string[4] = ["password.mixed", "password.letters", "password.symbols", "password.numbers"];
        local bits: int[4] = [1, 2, 8, 4];
        loop (local c: int = 0; c < 4; c = c + 1) {
            if ((flags & bits[c]) != 0) {
                target.rules.push(ValidationRule { name: String.new(checks[c]), key: String.new(checks[c]), canonical: String.new(checks[c]), parameters: Array<String>.new(0), closure: -1 });
            }
        }
        if (inner.passes()) {
            local threshold: int = atoi(rule.parameters.getRef(4).data);
            if (threshold < 0) {
                return;
            }
            if (!this.hasUncompromisedCheck) {
                throw "Password::uncompromised() needs Validator.useUncompromisedVerifier.";
            }
            local value: *JsonValue = this.value(name);
            local text: StringBuilder = StringBuilder.new(32);
            local textOwner: *StringBuilder = &text;
            defer textOwner.destroy();
            phpAppendString(&text, value);
            local verify: Lambda<bool>(string, int) = this.uncompromisedCheck;
            if (verify(text.toString(), threshold)) {
                return;
            }
            this.failRuleObject(entry, rule, "password.uncompromised", "The given :attribute has appeared in a data leak. Please choose a different :attribute.");
            return;
        }
        local empty: Array<String> = Array<String>.new(0);
        local emptyOwner: *Array<String> = &empty;
        defer emptyOwner.destroy();
        local custom: string = this.localMessage(&this.customMessages, name, PASSWORD_RULE_CLASS, nullptr);
        if (custom != nullptr) {
            local message: String = String.new(custom);
            local messageOwner: *String = &message;
            defer messageOwner.destroy();
            this.makeReplacements(&message, entry, rule, &empty);
            this.messages.add(name, message.data);
        } else {
            local failures: *Array<String> = inner.messages.get(name);
            if (failures != nullptr) {
                loop (local i: int = 0; i < failures.len(); i = i + 1) {
                    local message: String = String.new(failures.getRef(i).data);
                    local messageOwner: *String = &message;
                    defer messageOwner.destroy();
                    this.makeReplacements(&message, entry, rule, &empty);
                    this.messages.add(name, message.data);
                }
            }
        }
        this.failedRules.push(FailedRule { attribute: String.new(name), rule: String.new("password") });
    }

    # $validator->sometimes(): adds `rules` when `condition` holds for the
    # current data.
    frame sometimesWhen(this: *Validator, attribute: string, rules: string, condition: Lambda<bool>(*JsonValue)) ret *Validator {
        if (condition(this.data)) {
            this.rule(attribute, rules);
        }
        return this;
    }

    # A custom message for "attribute.rule", "rule" or "attribute" (keys
    # may use "*"; size rules accept "max.string"-style keys).
    frame message(this: *Validator, key: string, text: string) ret *Validator {
        setPair(&this.customMessages, key, text);
        this.changed();
        return this;
    }

    # A display name for :attribute and :other (names may use "*").
    frame attribute(this: *Validator, name: string, display: string) ret *Validator {
        setPair(&this.customAttributes, name, display);
        this.changed();
        return this;
    }

    # A display name for one value of an attribute in :value, :values and
    # :input, as the validator's custom values.
    frame valueName(this: *Validator, attribute: string, value: string, display: string) ret *Validator {
        this.customValues.push(ValueName { attribute: String.new(attribute), value: String.new(value), display: String.new(display) });
        this.changed();
        return this;
    }

    # Validator::extend(): a named rule with an optional default message.
    frame extend(this: *Validator, name: string, check: Lambda<bool>(string, *JsonValue, *Array<String>), message: string) ret *Validator {
        return this.addExtension(name, check, message, false);
    }

    # Validator::extendImplicit(): the rule also runs on missing and empty
    # values.
    frame extendImplicit(this: *Validator, name: string, check: Lambda<bool>(string, *JsonValue, *Array<String>), message: string) ret *Validator {
        return this.addExtension(name, check, message, true);
    }

    frame addExtension(this: *Validator, name: string, check: Lambda<bool>(string, *JsonValue, *Array<String>), message: string, implicit: bool) ret *Validator {
        local parsed: ValidationRule = parseRule(name, cast<int>(strlen(name)));
        defer parsed.destroy();
        this.extensions.push(ValidationExtension { name: String.new(parsed.canonical.data), implicit: implicit, check: check });
        if (message != nullptr) {
            setPair(&this.fallbackMessages, parsed.key.data, message);
        }
        this.changed();
        return this;
    }

    # The counter exists and unique query (see PresenceQuery).
    frame usePresenceVerifier(this: *Validator, count: Lambda<long>(*PresenceQuery)) ret *Validator {
        this.verifier = PresenceVerifier { count: count };
        this.hasVerifier = true;
        this.changed();
        return this;
    }

    # UploadedFile::fake()-style: an uploaded file at the dotted
    # `attribute` with the client's name and type and a copy of `size`
    # bytes of content.
    frame withFile(this: *Validator, attribute: string, clientName: string, clientType: string, data: string, size: long) ret *Validator {
        this.files.push(UploadedFile.create(attribute, clientName, clientType, data, size));
        setPath(this.data, attribute, JsonValue.newString(filePlaceholder(clientName)));
        this.changed();
        return this;
    }

    # The uploaded file at `name`, or nullptr. The last one added wins.
    frame fileFor(this: *Validator, name: string) ret *UploadedFile {
        local i: int = this.files.len() - 1;
        loop (i >= 0) {
            if (strcmp(this.files.getRef(i).name.data, name) == 0) {
                return this.files.getRef(i);
            }
            i = i - 1;
        }
        return nullptr;
    }

    # shouldBlockPhpUpload(): a PHP client extension, unless the rule
    # lists "php".
    frame blocksPhpUpload(this: *Validator, file: *UploadedFile, parameters: *Array<String>) ret bool {
        if (stringListHas(parameters, "php")) {
            return false;
        }
        local extension: StringBuilder = lowerTrimmed(file.clientExtension());
        local owner: *StringBuilder = &extension;
        defer owner.destroy();
        return inRuleList(PHP_EXTENSIONS, extension.toString());
    }

    # validateMimes(): the extension guessed from the sniffed type is
    # listed (jpg and jpeg count as each other).
    frame fileMimes(this: *Validator, file: *UploadedFile, parameters: *Array<String>) ret bool {
        if (this.blocksPhpUpload(file, parameters)) {
            return false;
        }
        local guessed: string = guessExtension(file.mimeType());
        if (guessed == nullptr) {
            return false;
        }
        if (stringListHas(parameters, guessed)) {
            return true;
        }
        local jpeg: bool = stringListHas(parameters, "jpg") || stringListHas(parameters, "jpeg");
        return jpeg && ((strcmp(guessed, "jpg") == 0) || (strcmp(guessed, "jpeg") == 0));
    }

    frame checkFile(this: *Validator, file: *UploadedFile, kind: string, parameters: *Array<String>) ret bool {
        if (strcmp(kind, "file") == 0) {
            return true;
        }
        if (strcmp(kind, "mimes") == 0) {
            return this.fileMimes(file, parameters);
        }
        if (strcmp(kind, "image") == 0) {
            local mimes: Array<String> = Array<String>.new(7);
            local mimesOwner: *Array<String> = &mimes;
            defer releaseStrings(mimesOwner);
            local allowed: string[7] = ["jpg", "jpeg", "png", "gif", "bmp", "webp", "svg"];
            local count: int = 6;
            if (stringListHas(parameters, "allow_svg")) {
                count = 7;
            }
            loop (local i: int = 0; i < count; i = i + 1) {
                mimes.push(String.new(allowed[i]));
            }
            return this.fileMimes(file, &mimes);
        }
        if (strcmp(kind, "mimetypes") == 0) {
            if (this.blocksPhpUpload(file, parameters)) {
                return false;
            }
            local mime: string = file.mimeType();
            if (stringListHas(parameters, mime)) {
                return true;
            }
            local family: StringBuilder = StringBuilder.new(32);
            local familyOwner: *StringBuilder = &family;
            defer familyOwner.destroy();
            loop (local i: int = 0; (mime[i] != 0) && (mime[i] != '/'); i = i + 1) {
                family.appendChar(mime[i]);
            }
            family.append("/*");
            return stringListHas(parameters, family.toString());
        }
        if (strcmp(kind, "extensions") == 0) {
            this.need(parameters, 1, "extensions");
            if (this.blocksPhpUpload(file, parameters)) {
                return false;
            }
            local extension: StringBuilder = StringBuilder.new(16);
            local extensionOwner: *StringBuilder = &extension;
            defer extensionOwner.destroy();
            local raw: string = file.clientExtension();
            loop (local i: int = 0; raw[i] != 0; i = i + 1) {
                extension.appendChar(fileLower(raw[i]));
            }
            return stringListHas(parameters, extension.toString());
        }
        return this.fileDimensions(file, parameters);
    }

    # validateDimensions(): SVG passes; other files need getimagesize()
    # dimensions within width, height, min_/max_ bounds and the ratio,
    # min_ratio and max_ratio limits.
    frame fileDimensions(this: *Validator, file: *UploadedFile, parameters: *Array<String>) ret bool {
        if (strcmp(file.mimeType(), "image/svg+xml") == 0) {
            return true;
        }
        local width: long = 0;
        local height: long = 0;
        if (!imageSize(file.data, file.size, &width, &height) || (height == 0)) {
            return false;
        }
        local w: double = cast<double>(width);
        local h: double = cast<double>(height);
        loop (local i: int = 0; i < parameters.len(); i = i + 1) {
            local text: string = parameters.getRef(i).data;
            local equals: int = 0;
            loop ((text[equals] != 0) && (text[equals] != '=')) {
                equals = equals + 1;
            }
            if (text[equals] == 0) {
                continue;
            }
            local keyText: StringBuilder = StringBuilder.new(16);
            local keyOwner: *StringBuilder = &keyText;
            defer keyOwner.destroy();
            keyText.appendBytes(text, cast<long>(equals));
            local name: string = keyText.toString();
            local value: string = &text[equals + 1];
            if (strcmp(name, "width") == 0) {
                if (phpNumberText(value) != w) {
                    return false;
                }
            } else if (strcmp(name, "height") == 0) {
                if (phpNumberText(value) != h) {
                    return false;
                }
            } else if (strcmp(name, "min_width") == 0) {
                if (phpNumberText(value) > w) {
                    return false;
                }
            } else if (strcmp(name, "max_width") == 0) {
                if (phpNumberText(value) < w) {
                    return false;
                }
            } else if (strcmp(name, "min_height") == 0) {
                if (phpNumberText(value) > h) {
                    return false;
                }
            } else if (strcmp(name, "max_height") == 0) {
                if (phpNumberText(value) < h) {
                    return false;
                }
            } else if (strcmp(name, "ratio") == 0) {
                local precision: double = 1.0 / (maxDouble((w + h) / 2.0, h) + 1.0);
                local difference: double = ratioOf(value) - (w / h);
                if (difference < 0.0) {
                    difference = 0.0 - difference;
                }
                if (difference > precision) {
                    return false;
                }
            } else if (strcmp(name, "min_ratio") == 0) {
                if ((w / h) > ratioOf(value)) {
                    return false;
                }
            } else if (strcmp(name, "max_ratio") == 0) {
                if ((w / h) < ratioOf(value)) {
                    return false;
                }
            }
        }
        return true;
    }

    # current_password[:guard]: `check(guard, value)` reports whether the
    # value is the password of the guard's authenticated user (nullptr is
    # the default guard), as Hash::check($value, $user->getAuthPassword())
    # does; it returns false when no user is authenticated.
    frame useCurrentPassword(this: *Validator, check: Lambda<bool>(string, string)) ret *Validator {
        this.passwordCheck = check;
        this.hasPasswordCheck = true;
        this.changed();
        return this;
    }

    # The UncompromisedVerifier Password::uncompromised() asks:
    # `verify(password, threshold)` returns false for a password seen in
    # more than `threshold` leaks (NotPwnedVerifier in bpl-laravel/http
    # asks the Have I Been Pwned range API).
    frame useUncompromisedVerifier(this: *Validator, verify: Lambda<bool>(string, int)) ret *Validator {
        this.uncompromisedCheck = verify;
        this.hasUncompromisedCheck = true;
        this.changed();
        return this;
    }

    # The gate Rule::can asks: `allows(ability, arguments, value)` is
    # Gate::allows($ability, [...$arguments, $value]).
    frame useGate(this: *Validator, allows: Lambda<bool>(string, *Array<String>, *JsonValue)) ret *Validator {
        this.gate = allows;
        this.hasGate = true;
        this.changed();
        return this;
    }

    # Rule::can($ability, ...$arguments): the gate must allow the ability
    # for the arguments and the value.
    frame ruleCan(this: *Validator, attribute: string, ability: string, arguments: *Array<string>) ret *Validator {
        local target: *AttributeRules = this.rulesFor(attribute);
        local parameters: Array<String> = Array<String>.new(arguments.len() + 1);
        parameters.push(String.new(ability));
        loop (local i: int = 0; i < arguments.len(); i = i + 1) {
            parameters.push(String.new(arguments.get(i)));
        }
        target.rules.push(ValidationRule { name: String.new(CAN_RULE_CLASS), key: String.new(CAN_RULE_CLASS), canonical: String.new("can"), parameters: parameters, closure: -5 });
        this.changed();
        return this;
    }

    frame passesCan(this: *Validator, value: *JsonValue, rule: *ValidationRule) ret bool {
        if (!this.hasGate) {
            throw "Rule::can needs Validator.useGate.";
        }
        local arguments: Array<String> = Array<String>.new(rule.parameters.len());
        local argumentsOwner: *Array<String> = &arguments;
        defer releaseStrings(argumentsOwner);
        loop (local i: int = 1; i < rule.parameters.len(); i = i + 1) {
            arguments.push(String.new(rule.parameters.getRef(i).data));
        }
        local allows: Lambda<bool>(string, *Array<String>, *JsonValue) = this.gate;
        return allows(rule.parameters.getRef(0).data, &arguments, value);
    }

    # A Rule::enum object, run where it was added in the rule order.
    frame ruleEnum(this: *Validator, attribute: string, rule: *EnumRule) ret *Validator {
        local target: *AttributeRules = this.rulesFor(attribute);
        local parameters: Array<String> = Array<String>.new(rule.cases.len());
        loop (local i: int = 0; i < rule.cases.len(); i = i + 1) {
            if (rule.accepts(rule.cases.getRef(i).data)) {
                parameters.push(String.new(rule.cases.getRef(i).data));
            }
        }
        target.rules.push(ValidationRule { name: String.new(ENUM_RULE_CLASS), key: String.new(ENUM_RULE_CLASS), canonical: String.new("enum"), parameters: parameters, closure: -3 });
        this.changed();
        return this;
    }

    # A Rule::anyOf object, run where it was added in the rule order.
    frame ruleAnyOf(this: *Validator, attribute: string, rule: *AnyOf) ret *Validator {
        local target: *AttributeRules = this.rulesFor(attribute);
        local parameters: Array<String> = Array<String>.new(rule.encoded.len());
        loop (local i: int = 0; i < rule.encoded.len(); i = i + 1) {
            parameters.push(String.new(rule.encoded.getRef(i).data));
        }
        target.rules.push(ValidationRule { name: String.new(ANY_OF_RULE_CLASS), key: String.new(ANY_OF_RULE_CLASS), canonical: String.new("anyof"), parameters: parameters, closure: -4 });
        this.changed();
        return this;
    }

    # Enum::passes(): a scalar whose string form is an accepted case.
    frame passesEnum(this: *Validator, value: *JsonValue, rule: *ValidationRule) ret bool {
        if (phpIsNull(value) || phpIsArray(value)) {
            return false;
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        loop (local i: int = 0; i < rule.parameters.len(); i = i + 1) {
            if (strcmp(rule.parameters.getRef(i).data, text.toString()) == 0) {
                return true;
            }
        }
        return false;
    }

    # AnyOf::passes(): each alternative runs in a fresh validator over the
    # value (an object value as the data, anything else as [$value]) with
    # the alternative's rules (field rules, or the rules for key 0).
    frame passesAnyOf(this: *Validator, value: *JsonValue, rule: *ValidationRule) ret bool {
        local i: int = 0;
        loop (i < rule.parameters.len()) {
            local keyed: bool = strcmp(rule.parameters.getRef(i).data, "K") == 0;
            local data: *JsonValue = nullptr;
            if ((value != nullptr) && (value.kind == JsonKind.Object) && !phpIsList(value)) {
                data = value.clone();
            } else {
                data = JsonValue.newArray();
                if (value == nullptr) {
                    data.push(JsonValue.newNull());
                } else {
                    data.push(value.clone());
                }
            }
            local inner: Validator = Validator.adopt(data);
            local innerOwner: *Validator = &inner;
            defer innerOwner.destroy();
            inner.verifier = this.verifier;
            inner.hasVerifier = this.hasVerifier;
            inner.passwordCheck = this.passwordCheck;
            inner.hasPasswordCheck = this.hasPasswordCheck;
            inner.gate = this.gate;
            inner.hasGate = this.hasGate;
            inner.translator = this.translator;
            loop (local e: int = 0; e < this.extensions.len(); e = e + 1) {
                local extension: *ValidationExtension = this.extensions.getRef(e);
                inner.addExtension(extension.name.data, extension.check, "", extension.implicit);
            }
            if (keyed) {
                local count: int = atoi(rule.parameters.getRef(i + 1).data);
                loop (local f: int = 0; f < count; f = f + 1) {
                    inner.rule(rule.parameters.getRef(i + 2 + (f * 2)).data, rule.parameters.getRef(i + 3 + (f * 2)).data);
                }
                i = i + 2 + (count * 2);
            } else {
                inner.rule("0", rule.parameters.getRef(i + 1).data);
                i = i + 2;
            }
            if (inner.passes()) {
                return true;
            }
        }
        return false;
    }

    # A failed rule object: the custom message for the attribute and the
    # rule class, else the object's message() (validation.<line>, else
    # `fallback`). failedRule matches the rule's canonical name ("enum",
    # "anyof", "can"), as it does "password" for Password.
    frame failRuleObject(this: *Validator, entry: *ExpandedAttribute, rule: *ValidationRule, line: string, fallback: string) {
        local name: string = entry.name.data;
        local message: String = String.new("");
        local custom: string = this.localMessage(&this.customMessages, name, rule.key.data, nullptr);
        if (custom != nullptr) {
            message.destroy();
            message = String.new(custom);
        } else {
            local lineKey: StringBuilder = StringBuilder.new(32);
            local lineOwner: *StringBuilder = &lineKey;
            defer lineOwner.destroy();
            lineKey.append("validation.");
            lineKey.append(line);
            if (this.translatorLine(lineKey.toString()) != nullptr) {
                message.destroy();
                message = this.translator.get(lineKey.toString(), cast<*Replacements>(nullptr));
            } else {
                message.destroy();
                message = String.new(fallback);
            }
        }
        local messageOwner: *String = &message;
        defer messageOwner.destroy();
        local empty: Array<String> = Array<String>.new(0);
        local emptyOwner: *Array<String> = &empty;
        defer emptyOwner.destroy();
        this.makeReplacements(&message, entry, rule, &empty);
        this.messages.add(name, message.data);
        this.failedRules.push(FailedRule { attribute: String.new(name), rule: String.new(rule.canonical.data) });
    }

    # Looks up validation.custom.*, validation.* and validation.attributes.*
    # lines in `translator` (borrowed) before the built-in English lines.
    frame useTranslator(this: *Validator, translator: *Translator) ret *Validator {
        this.translator = translator;
        this.changed();
        return this;
    }

    frame stopOnFirstFailure(this: *Validator) ret *Validator {
        this.stopFirst = true;
        this.changed();
        return this;
    }

    # Runs `hook` after the rules, where it may add errors.
    frame after(this: *Validator, hook: Lambda<void>(*Validator)) ret *Validator {
        this.afterHooks.push(ValidationAfterHook { run: hook });
        this.changed();
        return this;
    }

    # The value at a dotted attribute path; nullptr when missing. Borrowed.
    frame value(this: *Validator, attribute: string) ret *JsonValue {
        local found: bool = false;
        return lookupPath(this.data, attribute, &found);
    }

    frame present(this: *Validator, attribute: string) ret bool {
        local found: bool = false;
        lookupPath(this.data, attribute, &found);
        return found;
    }

    frame entryIndex(this: *Validator, name: string) ret int {
        loop (local i: int = 0; i < this.expanded.len(); i = i + 1) {
            if (strcmp(this.expanded.getRef(i).name.data, name) == 0) {
                return i;
            }
        }
        return -1;
    }

    frame entryFor(this: *Validator, name: string, primary: string) ret *ExpandedAttribute {
        local index: int = this.entryIndex(name);
        if (index >= 0) {
            return this.expanded.getRef(index);
        }
        this.expanded.push(ExpandedAttribute { name: String.new(name), primary: String.new(primary), keys: Array<String>.new(0), implicit: false, removed: false, rules: Array<*ValidationRule>.new(1) });
        return this.expanded.getRef(this.expanded.len() - 1);
    }

    frame walkPattern(this: *Validator, node: *JsonValue, segments: *Array<String>, index: int, prefix: *StringBuilder, keys: *Array<String>, out: *Array<WildcardMatch>) {
        if (index == segments.len()) {
            local copies: Array<String> = Array<String>.new(keys.len());
            loop (local i: int = 0; i < keys.len(); i = i + 1) {
                copies.push(String.new(keys.getRef(i).data));
            }
            local leaf: bool = !phpIsArray(node) || (node.items.len() == 0);
            out.push(WildcardMatch { name: String.new(prefix.toString()), keys: copies, leaf: leaf });
            return;
        }
        local segment: string = segments.getRef(index).data;
        local length: int = prefix.len();
        if (strcmp(segment, "*") == 0) {
            if (!phpIsArray(node)) {
                return;
            }
            local key: StringBuilder = StringBuilder.new(16);
            local keyOwner: *StringBuilder = &key;
            defer keyOwner.destroy();
            loop (local i: int = 0; i < node.items.len(); i = i + 1) {
                key.clear();
                phpAppendKey(&key, node, i);
                prefix.truncate(length);
                if (length > 0) {
                    prefix.appendChar('.');
                }
                prefix.append(key.toString());
                keys.push(String.new(key.toString()));
                this.walkPattern(node.items.get(i), segments, index + 1, prefix, keys, out);
                local last: String = keys.pop();
                last.destroy();
            }
            prefix.truncate(length);
            return;
        }
        if (length > 0) {
            prefix.appendChar('.');
        }
        prefix.append(segment);
        this.walkPattern(childOf(node, segment), segments, index + 1, prefix, keys, out);
        prefix.truncate(length);
    }

    # The concrete attributes a wildcard pattern covers, in the order
    # Laravel's ValidationData produces them.
    frame expandPattern(this: *Validator, pattern: string, out: *Array<WildcardMatch>) {
        local segments: Array<String> = Array<String>.new(4);
        local segmentsOwner: *Array<String> = &segments;
        defer releaseStrings(segmentsOwner);
        local piece: StringBuilder = StringBuilder.new(32);
        local pieceOwner: *StringBuilder = &piece;
        defer pieceOwner.destroy();
        loop (local i: int = 0; true; i = i + 1) {
            if ((pattern[i] == '.') || (pattern[i] == 0)) {
                segments.push(String.new(piece.toString()));
                piece.clear();
                if (pattern[i] == 0) {
                    break;
                }
                continue;
            }
            piece.appendChar(pattern[i]);
        }
        local matches: Array<WildcardMatch> = Array<WildcardMatch>.new(4);
        local prefix: StringBuilder = StringBuilder.new(64);
        local prefixOwner: *StringBuilder = &prefix;
        defer prefixOwner.destroy();
        local keys: Array<String> = Array<String>.new(2);
        local keysOwner: *Array<String> = &keys;
        defer releaseStrings(keysOwner);
        this.walkPattern(this.data, &segments, 0, &prefix, &keys, &matches);
        local trailing: bool = strcmp(segments.getRef(segments.len() - 1).data, "*") == 0;
        loop (local pass: int = 0; pass < 2; pass = pass + 1) {
            loop (local i: int = 0; i < matches.len(); i = i + 1) {
                local hit: *WildcardMatch = matches.getRef(i);
                local leafPass: bool = !trailing || hit.leaf;
                if ((pass == 0) == leafPass) {
                    out.push(*hit);
                }
            }
        }
        matches.destroy();
    }

    # Explodes the written rules into concrete attributes: explicit names
    # in order, then wildcard expansions (merged into an existing name).
    frame expand(this: *Validator) {
        this.clearExpanded();
        loop (local i: int = 0; i < this.attributeRules.len(); i = i + 1) {
            local written: *AttributeRules = this.attributeRules.getRef(i);
            if (hasStar(written.attribute.data)) {
                continue;
            }
            local entry: *ExpandedAttribute = this.entryFor(written.attribute.data, written.attribute.data);
            loop (local k: int = 0; k < written.rules.len(); k = k + 1) {
                entry.rules.push(written.rules.getRef(k));
            }
        }
        loop (local i: int = 0; i < this.attributeRules.len(); i = i + 1) {
            local written: *AttributeRules = this.attributeRules.getRef(i);
            if (!hasStar(written.attribute.data)) {
                continue;
            }
            local matches: Array<WildcardMatch> = Array<WildcardMatch>.new(4);
            this.expandPattern(written.attribute.data, &matches);
            loop (local m: int = 0; m < matches.len(); m = m + 1) {
                local hit: *WildcardMatch = matches.getRef(m);
                local entry: *ExpandedAttribute = this.entryFor(hit.name.data, written.attribute.data);
                if (!entry.implicit) {
                    entry.implicit = true;
                    entry.primary.destroy();
                    entry.primary = String.new(written.attribute.data);
                    releaseStrings(&entry.keys);
                    entry.keys = hit.keys;
                } else {
                    releaseStrings(&hit.keys);
                }
                hit.name.destroy();
                loop (local k: int = 0; k < written.rules.len(); k = k + 1) {
                    entry.rules.push(written.rules.getRef(k));
                }
            }
            matches.destroy();
        }
    }

    frame hasRule(this: *Validator, entry: *ExpandedAttribute, canonical: string) ret bool {
        loop (local i: int = 0; i < entry.rules.len(); i = i + 1) {
            if (strcmp(entry.rules.get(i).canonical.data, canonical) == 0) {
                return true;
            }
        }
        return false;
    }

    frame hasAnyRule(this: *Validator, entry: *ExpandedAttribute, list: string) ret bool {
        loop (local i: int = 0; i < entry.rules.len(); i = i + 1) {
            if (inRuleList(list, entry.rules.get(i).canonical.data)) {
                return true;
            }
        }
        return false;
    }

    frame findRule(this: *Validator, entry: *ExpandedAttribute, canonical: string) ret *ValidationRule {
        loop (local i: int = 0; i < entry.rules.len(); i = i + 1) {
            if (strcmp(entry.rules.get(i).canonical.data, canonical) == 0) {
                return entry.rules.get(i);
            }
        }
        return nullptr;
    }

    frame isImplicit(this: *Validator, rule: *ValidationRule) ret bool {
        if (inRuleList(IMPLICIT_RULES, rule.canonical.data)) {
            return true;
        }
        loop (local i: int = 0; i < this.extensions.len(); i = i + 1) {
            local extension: *ValidationExtension = this.extensions.getRef(i);
            if (extension.implicit && (strcmp(extension.name.data, rule.canonical.data) == 0)) {
                return true;
            }
        }
        return false;
    }

    frame hasNumericRule(this: *Validator, entry: *ExpandedAttribute) ret bool {
        return this.extraNumeric || this.hasAnyRule(entry, NUMERIC_RULES);
    }

    # "numeric", "array" or "string", as getAttributeType().
    frame attributeType(this: *Validator, entry: *ExpandedAttribute) ret string {
        if (this.hasNumericRule(entry)) {
            return "numeric";
        }
        if (this.hasRule(entry, "array") || this.hasRule(entry, "list")) {
            return "array";
        }
        if (this.fileFor(entry.name.data) != nullptr) {
            return "file";
        }
        return "string";
    }

    # getSize(): the number for numeric rules, the element count of an
    # array, or the character length.
    frame sizeOf(this: *Validator, entry: *ExpandedAttribute, value: *JsonValue) ret double {
        if (phpIsNumeric(value) && this.hasNumericRule(entry)) {
            return phpNumber(value);
        }
        if (phpIsArray(value)) {
            return cast<double>(value.items.len());
        }
        local file: *UploadedFile = this.fileFor(entry.name.data);
        if (file != nullptr) {
            return cast<double>(file.size) / 1024.0;
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        return cast<double>(utf8Length(text.toString()));
    }

    frame appendSize(this: *Validator, out: *StringBuilder, entry: *ExpandedAttribute, value: *JsonValue) {
        if (phpIsNumeric(value) && this.hasNumericRule(entry)) {
            local text: StringBuilder = StringBuilder.new(32);
            local owner: *StringBuilder = &text;
            defer owner.destroy();
            phpAppendString(&text, value);
            local raw: string = text.toString();
            local start: int = 0;
            loop (isTrimByte(raw[start])) {
                start = start + 1;
            }
            local end: int = cast<int>(strlen(raw));
            loop ((end > start) && isTrimByte(raw[end - 1])) {
                end = end - 1;
            }
            out.appendBytes(&raw[start], cast<long>(end - start));
            return;
        }
        out.appendLong(cast<long>(this.sizeOf(entry, value)));
    }

    frame isValidatable(this: *Validator, entry: *ExpandedAttribute, rule: *ValidationRule, value: *JsonValue) ret bool {
        if (inRuleList(EXCLUDE_RULES, rule.canonical.data)) {
            return true;
        }
        local implicit: bool = this.isImplicit(rule);
        local found: bool = false;
        lookupPath(this.data, entry.name.data, &found);
        if (phpIsString(value) && phpIsBlank(value)) {
            if (!implicit) {
                return false;
            }
        } else if (!found && !implicit) {
            return false;
        }
        if (this.hasRule(entry, "sometimes")) {
            local literal: bool = (this.data.kind == JsonKind.Object) && this.data.has(entry.name.data);
            if (!literal && !(found && !(phpIsArray(value) && (value.items.len() > 0)))) {
                return false;
            }
        }
        if (!implicit && this.hasRule(entry, "nullable") && found && phpIsNull(value)) {
            return false;
        }
        if ((strcmp(rule.canonical.data, "unique") == 0) || (strcmp(rule.canonical.data, "exists") == 0)) {
            return this.messages.indexOf(entry.name.data) < 0;
        }
        return true;
    }

    frame isExcluded(this: *Validator, name: string) ret bool {
        loop (local i: int = 0; i < this.excluded.len(); i = i + 1) {
            local excluded: string = this.excluded.getRef(i).data;
            local length: long = strlen(excluded);
            if ((strcmp(name, excluded) == 0) || ((strncmp(name, excluded, length) == 0) && (name[length] == '.'))) {
                return true;
            }
        }
        return false;
    }

    frame removeAttribute(this: *Validator, entry: *ExpandedAttribute) {
        if (entry.removed) {
            return;
        }
        entry.removed = true;
        forgetPath(this.data, entry.name.data);
    }

    frame failedImplicit(this: *Validator, name: string) ret bool {
        loop (local i: int = 0; i < this.failedRules.len(); i = i + 1) {
            local failed: *FailedRule = this.failedRules.getRef(i);
            if ((strcmp(failed.attribute.data, name) == 0) && inRuleList(IMPLICIT_RULES, failed.rule.data)) {
                return true;
            }
        }
        return false;
    }

    frame shouldStop(this: *Validator, entry: *ExpandedAttribute) ret bool {
        if (this.hasRule(entry, "bail")) {
            return this.messages.indexOf(entry.name.data) >= 0;
        }
        return this.isImplicit(this.currentRule) && this.failedImplicit(entry.name.data);
    }

    # Runs every rule once; later calls return the cached outcome until
    # rules or messages change.
    frame passes(this: *Validator) ret bool {
        if (this.evaluated) {
            return this.passed;
        }
        this.evaluated = true;
        this.messages.destroy();
        this.messages = MessageBag.new();
        this.clearFailures();
        this.expand();
        loop (local i: int = 0; i < this.expanded.len(); i = i + 1) {
            local entry: *ExpandedAttribute = this.expanded.getRef(i);
            if (this.isExcluded(entry.name.data)) {
                this.removeAttribute(entry);
                continue;
            }
            if (this.stopFirst && this.messages.isNotEmpty()) {
                break;
            }
            loop (local r: int = 0; r < entry.rules.len(); r = r + 1) {
                this.validateRule(entry, entry.rules.get(r));
                if (this.isExcluded(entry.name.data)) {
                    break;
                }
                if (this.shouldStop(entry)) {
                    break;
                }
            }
        }
        loop (local i: int = 0; i < this.expanded.len(); i = i + 1) {
            local entry: *ExpandedAttribute = this.expanded.getRef(i);
            if (this.isExcluded(entry.name.data)) {
                this.removeAttribute(entry);
            }
        }
        loop (local i: int = 0; i < this.afterHooks.len(); i = i + 1) {
            local hook: Lambda<void>(*Validator) = this.afterHooks.getRef(i).run;
            hook(this);
        }
        this.passed = this.messages.isEmpty();
        return this.passed;
    }

    frame fails(this: *Validator) ret bool {
        return !this.passes();
    }

    # The errors, validating first when needed. Borrowed.
    frame errors(this: *Validator) ret *MessageBag {
        this.passes();
        return &this.messages;
    }

    # Records an error from an after hook.
    frame addError(this: *Validator, attribute: string, message: string) {
        this.messages.add(attribute, message);
        this.passed = false;
    }

    # Whether `rule` (any spelling, e.g. "required_if") failed for `attribute`.
    frame failedRule(this: *Validator, attribute: string, rule: string) ret bool {
        this.passes();
        local parsed: ValidationRule = parseRule(rule, cast<int>(strlen(rule)));
        defer parsed.destroy();
        loop (local i: int = 0; i < this.failedRules.len(); i = i + 1) {
            local failed: *FailedRule = this.failedRules.getRef(i);
            if ((strcmp(failed.attribute.data, attribute) == 0) && (strcmp(failed.rule.data, parsed.canonical.data) == 0)) {
                return true;
            }
        }
        return false;
    }

    # Parameters with each "*" replaced by the keys the attribute's
    # wildcards matched, for rules that name other fields.
    frame starredParameters(this: *Validator, entry: *ExpandedAttribute, parameters: *Array<String>) ret Array<String> {
        local out: Array<String> = Array<String>.new(parameters.len());
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        local next: int = 0;
        loop (local i: int = 0; i < parameters.len(); i = i + 1) {
            text.clear();
            local raw: string = parameters.getRef(i).data;
            loop (local k: int = 0; raw[k] != 0; k = k + 1) {
                if ((raw[k] == '*') && (next < entry.keys.len())) {
                    text.append(entry.keys.getRef(next).data);
                    next = next + 1;
                } else {
                    text.appendChar(raw[k]);
                }
            }
            out.push(String.new(text.toString()));
        }
        return out;
    }

    frame validateRule(this: *Validator, entry: *ExpandedAttribute, rule: *ValidationRule) {
        this.currentRule = rule;
        local value: *JsonValue = this.value(entry.name.data);
        if (rule.closure == -2) {
            if (this.isValidatable(entry, rule, value)) {
                this.validatePassword(entry, rule);
            }
            return;
        }
        if (rule.closure == -3) {
            if (this.isValidatable(entry, rule, value) && !this.passesEnum(value, rule)) {
                this.failRuleObject(entry, rule, "enum", "The selected :attribute is invalid.");
            }
            return;
        }
        if (rule.closure == -5) {
            if (this.isValidatable(entry, rule, value) && !this.passesCan(value, rule)) {
                this.failRuleObject(entry, rule, "can", "The :attribute field contains an unauthorized value.");
            }
            return;
        }
        if (rule.closure == -4) {
            if (this.isValidatable(entry, rule, value) && !this.passesAnyOf(value, rule)) {
                this.failRuleObject(entry, rule, "any_of", "The :attribute field is invalid.");
            }
            return;
        }
        if (rule.closure >= 0) {
            if (!this.isValidatable(entry, rule, value)) {
                return;
            }
            local check: Lambda<string>(string, *JsonValue) = this.closures.getRef(rule.closure).check;
            local failure: string = check(entry.name.data, value);
            if (failure != nullptr) {
                local message: String = this.translated(failure);
                local messageOwner: *String = &message;
                defer messageOwner.destroy();
                local empty: Array<String> = Array<String>.new(0);
                local emptyOwner: *Array<String> = &empty;
                defer emptyOwner.destroy();
                this.makeReplacements(&message, entry, rule, &empty);
                this.messages.add(entry.name.data, message.data);
                this.failedRules.push(FailedRule { attribute: String.new(entry.name.data), rule: String.new("closure") });
            }
            return;
        }
        local parameters: *Array<String> = &rule.parameters;
        local starred: Array<String> = Array<String>.new(0);
        local starredOwner: *Array<String> = &starred;
        defer releaseStrings(starredOwner);
        if ((entry.keys.len() > 0) && inRuleList(DEPENDENT_RULES, rule.canonical.data)) {
            releaseStrings(&starred);
            starred = this.starredParameters(entry, &rule.parameters);
            parameters = &starred;
        }
        if (!this.isValidatable(entry, rule, value)) {
            return;
        }
        this.extraNumeric = false;
        if (!this.check(entry, rule, value, parameters)) {
            this.addFailure(entry, rule, parameters);
        }
    }

    # A translation of `text` when the translator has it as a key.
    frame translated(this: *Validator, text: string) ret String {
        if ((this.translator != nullptr) && this.translator.has(text)) {
            return this.translator.get(text, cast<*Replacements>(nullptr));
        }
        return String.new(text);
    }

    frame addFailure(this: *Validator, entry: *ExpandedAttribute, rule: *ValidationRule, parameters: *Array<String>) {
        if (inRuleList(EXCLUDE_RULES, rule.canonical.data)) {
            this.excluded.push(String.new(entry.name.data));
            return;
        }
        local message: String = this.messageFor(entry, rule);
        local owner: *String = &message;
        defer owner.destroy();
        this.makeReplacements(&message, entry, rule, parameters);
        this.messages.add(entry.name.data, message.data);
        this.failedRules.push(FailedRule { attribute: String.new(entry.name.data), rule: String.new(rule.canonical.data) });
    }

    # getFromLocalArray(): "attribute.rule", "rule", then "attribute",
    # matching keys with "*" against each.
    frame localMessage(this: *Validator, source: *Array<TextPair>, attribute: string, key: string, sizeType: string) ret string {
        local candidate: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &candidate;
        defer owner.destroy();
        loop (local attempt: int = 0; attempt < 3; attempt = attempt + 1) {
            loop (local typed: int = 0; typed < 2; typed = typed + 1) {
                if ((typed == 0) && (sizeType == nullptr)) {
                    continue;
                }
                candidate.clear();
                if (attempt == 0) {
                    candidate.append(attribute);
                    candidate.appendChar('.');
                    candidate.append(key);
                } else if (attempt == 1) {
                    candidate.append(key);
                } else {
                    candidate.append(attribute);
                }
                if (typed == 0) {
                    candidate.appendChar('.');
                    candidate.append(sizeType);
                }
                loop (local i: int = 0; i < source.len(); i = i + 1) {
                    local pair: *TextPair = source.getRef(i);
                    if (starMatch(pair.key.data, candidate.toString(), false)) {
                        return pair.value.data;
                    }
                }
            }
        }
        return nullptr;
    }

    frame translatorLine(this: *Validator, key: string) ret string {
        if ((this.translator == nullptr) || !this.translator.has(key)) {
            return nullptr;
        }
        return key;
    }

    # getMessage(): custom messages, the translator's validation.custom
    # lines, then the rule's line (by attribute type for size rules), then
    # extension messages, then "validation.<rule>".
    frame messageFor(this: *Validator, entry: *ExpandedAttribute, rule: *ValidationRule) ret String {
        local size: bool = inRuleList(SIZE_RULES, rule.canonical.data);
        local sizeType: string = nullptr;
        if (size) {
            sizeType = this.attributeType(entry);
        }
        local inline: string = this.localMessage(&this.customMessages, entry.name.data, rule.key.data, sizeType);
        if (inline != nullptr) {
            return String.new(inline);
        }
        local key: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &key;
        defer owner.destroy();
        if (this.translator != nullptr) {
            loop (local typed: int = 0; typed < 2; typed = typed + 1) {
                if ((typed == 0) && !size) {
                    continue;
                }
                key.clear();
                key.append("validation.custom.");
                key.append(entry.name.data);
                key.appendChar('.');
                key.append(rule.key.data);
                if (typed == 0) {
                    key.appendChar('.');
                    key.append(sizeType);
                }
                if (this.translatorLine(key.toString()) != nullptr) {
                    return this.translator.get(key.toString(), cast<*Replacements>(nullptr));
                }
            }
        }
        key.clear();
        key.append(rule.key.data);
        if (size) {
            key.appendChar('.');
            key.append(sizeType);
        }
        local lineKey: StringBuilder = StringBuilder.new(64);
        local lineOwner: *StringBuilder = &lineKey;
        defer lineOwner.destroy();
        lineKey.append("validation.");
        lineKey.append(key.toString());
        if (this.translatorLine(lineKey.toString()) != nullptr) {
            return this.translator.get(lineKey.toString(), cast<*Replacements>(nullptr));
        }
        local builtIn: string = defaultValidationMessage(key.toString());
        if (builtIn != nullptr) {
            return String.new(builtIn);
        }
        if (size) {
            return String.new(lineKey.toString());
        }
        local fallback: string = this.localMessage(&this.fallbackMessages, entry.name.data, rule.key.data, nullptr);
        if (fallback != nullptr) {
            return String.new(fallback);
        }
        return String.new(lineKey.toString());
    }

    frame primaryOf(this: *Validator, name: string) ret string {
        local index: int = this.entryIndex(name);
        if (index < 0) {
            return name;
        }
        return this.expanded.getRef(index).primary.data;
    }

    frame isImplicitAttribute(this: *Validator, name: string) ret bool {
        local index: int = this.entryIndex(name);
        return (index >= 0) && this.expanded.getRef(index).implicit;
    }

    frame customAttribute(this: *Validator, name: string) ret string {
        loop (local i: int = 0; i < this.customAttributes.len(); i = i + 1) {
            local pair: *TextPair = this.customAttributes.getRef(i);
            if (strcmp(pair.key.data, name) == 0) {
                return pair.value.data;
            }
        }
        loop (local i: int = 0; i < this.customAttributes.len(); i = i + 1) {
            local pair: *TextPair = this.customAttributes.getRef(i);
            if (hasStar(pair.key.data) && starMatch(pair.key.data, name, false)) {
                return pair.value.data;
            }
        }
        return nullptr;
    }

    # getDisplayableAttribute(): custom names and translator lines for the
    # attribute and its wildcard pattern; wildcard attributes then keep
    # their name, and others become Str::snake with spaces.
    frame appendDisplayAttribute(this: *Validator, out: *StringBuilder, name: string) {
        local primary: string = this.primaryOf(name);
        loop (local pass: int = 0; pass < 2; pass = pass + 1) {
            local candidate: string = name;
            if (pass == 1) {
                if (strcmp(primary, name) == 0) {
                    break;
                }
                candidate = primary;
            }
            local custom: string = this.customAttribute(candidate);
            if (custom != nullptr) {
                out.append(custom);
                return;
            }
            if (this.translator != nullptr) {
                local key: StringBuilder = StringBuilder.new(64);
                local owner: *StringBuilder = &key;
                defer owner.destroy();
                key.append("validation.attributes.");
                key.append(candidate);
                if (this.translator.has(key.toString())) {
                    local line: String = this.translator.get(key.toString(), cast<*Replacements>(nullptr));
                    out.append(line.data);
                    line.destroy();
                    return;
                }
            }
        }
        if (this.isImplicitAttribute(name)) {
            out.append(name);
            return;
        }
        local snake: StringBuilder = StringBuilder.new(32);
        local snakeOwner: *StringBuilder = &snake;
        defer snakeOwner.destroy();
        appendSnake(&snake, name);
        local text: string = snake.toString();
        loop (local i: int = 0; text[i] != 0; i = i + 1) {
            if (text[i] == '_') {
                out.appendChar(' ');
            } else {
                out.appendChar(text[i]);
            }
        }
    }

    frame displayAttribute(this: *Validator, name: string) ret String {
        local out: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        this.appendDisplayAttribute(&out, name);
        return String.new(out.toString());
    }

    # getDisplayableValue() for parameter text.
    frame appendDisplayText(this: *Validator, out: *StringBuilder, attribute: string, text: string) {
        loop (local i: int = 0; i < this.customValues.len(); i = i + 1) {
            local entry: *ValueName = this.customValues.getRef(i);
            if ((strcmp(entry.attribute.data, attribute) == 0) && (strcmp(entry.value.data, text) == 0)) {
                out.append(entry.display.data);
                return;
            }
        }
        if (this.translator != nullptr) {
            local key: StringBuilder = StringBuilder.new(64);
            local owner: *StringBuilder = &key;
            defer owner.destroy();
            key.append("validation.values.");
            key.append(attribute);
            key.appendChar('.');
            key.append(text);
            if (this.translator.has(key.toString())) {
                local line: String = this.translator.get(key.toString(), cast<*Replacements>(nullptr));
                out.append(line.data);
                line.destroy();
                return;
            }
        }
        out.append(text);
    }

    # getDisplayableValue() for a data value: arrays are "array", booleans
    # "true"/"false" and null "empty" unless renamed.
    frame appendDisplayValue(this: *Validator, out: *StringBuilder, attribute: string, value: *JsonValue) {
        if (phpIsArray(value)) {
            out.append("array");
            return;
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        local renamed: StringBuilder = StringBuilder.new(32);
        local renamedOwner: *StringBuilder = &renamed;
        defer renamedOwner.destroy();
        this.appendDisplayText(&renamed, attribute, text.toString());
        if (strcmp(renamed.toString(), text.toString()) != 0) {
            out.append(renamed.toString());
            return;
        }
        if (phpIsBool(value)) {
            if (value.boolean) {
                out.append("true");
            } else {
                out.append("false");
            }
            return;
        }
        if (phpIsNull(value)) {
            out.append("empty");
            return;
        }
        out.append(text.toString());
    }

    frame swapAttribute(this: *Validator, message: *String, needle: string, name: string) {
        local display: String = this.displayAttribute(name);
        swapText(message, needle, display.data);
        display.destroy();
    }

    # Replaces `needle` with the display names of `parameters` from
    # `first`, joined by `glue`.
    frame swapAttributeList(this: *Validator, message: *String, needle: string, parameters: *Array<String>, first: int, glue: string) {
        local out: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        loop (local i: int = first; i < parameters.len(); i = i + 1) {
            if (i > first) {
                out.append(glue);
            }
            this.appendDisplayAttribute(&out, parameters.getRef(i).data);
        }
        swapText(message, needle, out.toString());
    }

    # Replaces `needle` with the display values of `parameters` from
    # `first` for `attribute`, joined by ", ".
    frame swapValueList(this: *Validator, message: *String, needle: string, attribute: string, parameters: *Array<String>, first: int) {
        local out: StringBuilder = StringBuilder.new(64);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        loop (local i: int = first; i < parameters.len(); i = i + 1) {
            if (i > first) {
                out.append(", ");
            }
            this.appendDisplayText(&out, attribute, parameters.getRef(i).data);
        }
        swapText(message, needle, out.toString());
    }

    frame swapParameter(this: *Validator, message: *String, needle: string, parameters: *Array<String>, index: int) {
        if (index < parameters.len()) {
            swapText(message, needle, parameters.getRef(index).data);
        }
    }

    # :other and :value for *_if rules: the other field's display name and
    # its current value.
    frame swapOtherValue(this: *Validator, message: *String, parameters: *Array<String>) {
        if (parameters.len() == 0) {
            return;
        }
        local other: string = parameters.getRef(0).data;
        local value: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &value;
        defer owner.destroy();
        this.appendDisplayValue(&value, other, this.value(other));
        this.swapAttribute(message, ":other", other);
        swapText(message, ":value", value.toString());
    }

    frame swapIndexes(this: *Validator, message: *String, name: string) {
        local segment: StringBuilder = StringBuilder.new(16);
        local owner: *StringBuilder = &segment;
        defer owner.destroy();
        local placeholder: StringBuilder = StringBuilder.new(32);
        local placeholderOwner: *StringBuilder = &placeholder;
        defer placeholderOwner.destroy();
        local number: StringBuilder = StringBuilder.new(16);
        local numberOwner: *StringBuilder = &number;
        defer numberOwner.destroy();
        local ordinal: int = 0;
        local at: int = 0;
        loop (true) {
            segment.clear();
            loop ((name[at] != 0) && (name[at] != '.')) {
                segment.appendChar(name[at]);
                at = at + 1;
            }
            if (phpIsNumericText(segment.toString())) {
                local index: long = cast<long>(phpNumberText(segment.toString()));
                loop (local kind: int = 0; kind < 2; kind = kind + 1) {
                    local suffix: string = "index";
                    local shown: long = index;
                    if (kind == 1) {
                        suffix = "position";
                        shown = index + 1;
                    }
                    number.clear();
                    number.appendLong(shown);
                    if (ordinal == 0) {
                        placeholder.clear();
                        placeholder.appendChar(':');
                        placeholder.append(suffix);
                        swapCaseless(message, placeholder.toString(), number.toString());
                    }
                    if (ordinal < 10) {
                        placeholder.clear();
                        placeholder.appendChar(':');
                        placeholder.append(POSITION_WORDS[ordinal]);
                        placeholder.appendChar('-');
                        placeholder.append(suffix);
                        swapCaseless(message, placeholder.toString(), number.toString());
                    }
                }
                ordinal = ordinal + 1;
            }
            if (name[at] == 0) {
                break;
            }
            at = at + 1;
        }
    }

    frame makeReplacements(this: *Validator, message: *String, entry: *ExpandedAttribute, rule: *ValidationRule, parameters: *Array<String>) {
        local name: string = entry.name.data;
        local display: String = this.displayAttribute(name);
        local displayOwner: *String = &display;
        defer displayOwner.destroy();
        local variant: StringBuilder = StringBuilder.new(32);
        local variantOwner: *StringBuilder = &variant;
        defer variantOwner.destroy();
        swapText(message, ":attribute", display.data);
        appendUpper(&variant, display.data);
        swapText(message, ":ATTRIBUTE", variant.toString());
        variant.clear();
        appendUcfirst(&variant, display.data);
        swapText(message, ":Attribute", variant.toString());
        local value: *JsonValue = this.value(name);
        if (!phpIsArray(value)) {
            variant.clear();
            this.appendDisplayValue(&variant, name, value);
            swapText(message, ":input", variant.toString());
        }
        this.swapIndexes(message, name);
        local kind: string = rule.canonical.data;
        if ((strcmp(kind, "between") == 0) || (strcmp(kind, "digitsbetween") == 0)) {
            this.swapParameter(message, ":min", parameters, 0);
            this.swapParameter(message, ":max", parameters, 1);
        } else if (strcmp(kind, "dateformat") == 0) {
            this.swapParameter(message, ":format", parameters, 0);
        } else if (strcmp(kind, "decimal") == 0) {
            if (parameters.len() > 1) {
                variant.clear();
                variant.append(parameters.getRef(0).data);
                variant.appendChar('-');
                variant.append(parameters.getRef(1).data);
                swapText(message, ":decimal", variant.toString());
            } else {
                this.swapParameter(message, ":decimal", parameters, 0);
            }
        } else if ((strcmp(kind, "different") == 0) || (strcmp(kind, "same") == 0) || (strcmp(kind, "inarray") == 0)) {
            if (parameters.len() > 0) {
                this.swapAttribute(message, ":other", parameters.getRef(0).data);
            }
        } else if (strcmp(kind, "digits") == 0) {
            this.swapParameter(message, ":digits", parameters, 0);
        } else if ((strcmp(kind, "min") == 0) || (strcmp(kind, "mindigits") == 0)) {
            this.swapParameter(message, ":min", parameters, 0);
        } else if ((strcmp(kind, "max") == 0) || (strcmp(kind, "maxdigits") == 0)) {
            this.swapParameter(message, ":max", parameters, 0);
        } else if (strcmp(kind, "multipleof") == 0) {
            this.swapParameter(message, ":value", parameters, 0);
        } else if (strcmp(kind, "size") == 0) {
            this.swapParameter(message, ":size", parameters, 0);
        } else if (strcmp(kind, "encoding") == 0) {
            this.swapParameter(message, ":encoding", parameters, 0);
        } else if (inRuleList("mimes,mimetypes,extensions", kind)) {
            local joined: StringBuilder = StringBuilder.new(64);
            local joinedOwner: *StringBuilder = &joined;
            defer joinedOwner.destroy();
            loop (local i: int = 0; i < parameters.len(); i = i + 1) {
                if (i > 0) {
                    joined.append(", ");
                }
                joined.append(parameters.getRef(i).data);
            }
            swapText(message, ":values", joined.toString());
        } else if (strcmp(kind, "dimensions") == 0) {
            local needle: StringBuilder = StringBuilder.new(16);
            local needleOwner: *StringBuilder = &needle;
            defer needleOwner.destroy();
            loop (local i: int = 0; i < parameters.len(); i = i + 1) {
                local text: string = parameters.getRef(i).data;
                local equals: int = 0;
                loop ((text[equals] != 0) && (text[equals] != '=')) {
                    equals = equals + 1;
                }
                if (text[equals] == 0) {
                    continue;
                }
                needle.clear();
                needle.appendChar(':');
                needle.appendBytes(text, cast<long>(equals));
                swapText(message, needle.toString(), &text[equals + 1]);
            }
        } else if (inRuleList("in,notin,inarraykeys,requiredarraykeys,startswith,endswith,doesntstartwith,doesntendwith,contains,doesntcontain", kind)) {
            this.swapValueList(message, ":values", name, parameters, 0);
        } else if (inRuleList("requiredwith,requiredwithall,requiredwithout,requiredwithoutall,presentwith,presentwithall,missingwith,missingwithall", kind)) {
            this.swapAttributeList(message, ":values", parameters, 0, " / ");
        } else if (strcmp(kind, "prohibits") == 0) {
            this.swapAttributeList(message, ":other", parameters, 0, " / ");
        } else if (inRuleList("gt,gte,lt,lte", kind)) {
            if (parameters.len() > 0) {
                local other: *JsonValue = this.value(parameters.getRef(0).data);
                if (phpIsNull(other)) {
                    this.swapAttribute(message, ":value", parameters.getRef(0).data);
                } else {
                    variant.clear();
                    this.appendSize(&variant, entry, other);
                    swapText(message, ":value", variant.toString());
                }
            }
        } else if (inRuleList("requiredif,acceptedif,declinedif,presentif,missingif,prohibitedif", kind)) {
            this.swapOtherValue(message, parameters);
        } else if (inRuleList("requiredifaccepted,requiredifdeclined,prohibitedifaccepted,prohibitedifdeclined", kind)) {
            if (parameters.len() > 0) {
                this.swapAttribute(message, ":other", parameters.getRef(0).data);
            }
        } else if ((strcmp(kind, "requiredunless") == 0) || (strcmp(kind, "prohibitedunless") == 0)) {
            if (parameters.len() > 0) {
                local other: string = parameters.getRef(0).data;
                this.swapAttribute(message, ":other", other);
                this.swapValueList(message, ":values", other, parameters, 1);
            }
        } else if ((strcmp(kind, "presentunless") == 0) || (strcmp(kind, "missingunless") == 0)) {
            if (parameters.len() > 1) {
                local other: string = parameters.getRef(0).data;
                variant.clear();
                this.appendDisplayText(&variant, other, parameters.getRef(1).data);
                this.swapAttribute(message, ":other", other);
                swapText(message, ":value", variant.toString());
            }
        } else if (inRuleList("before,beforeorequal,after,afterorequal,dateequals", kind)) {
            if (parameters.len() > 0) {
                local target: string = parameters.getRef(0).data;
                local stamp: long = 0;
                if (parsePhpDate(target, &stamp)) {
                    variant.clear();
                    this.appendDisplayText(&variant, name, target);
                    swapText(message, ":date", variant.toString());
                } else {
                    this.swapAttribute(message, ":date", target);
                }
            }
        }
    }

    frame need(this: *Validator, parameters: *Array<String>, count: int, rule: string) {
        if (parameters.len() < count) {
            local text: StringBuilder = StringBuilder.new(96);
            local owner: *StringBuilder = &text;
            defer owner.destroy();
            text.append("Validation rule ");
            text.append(rule);
            text.append(" requires at least ");
            text.appendInt(count);
            text.append(" parameters.");
            this.raise(text.toString());
        }
    }

    frame parameter(this: *Validator, parameters: *Array<String>, index: int) ret string {
        return parameters.getRef(index).data;
    }

    # BigNumber::of(trim($parameter)): non-numeric parameters throw.
    frame numericParameter(this: *Validator, text: string) ret double {
        if (!phpIsNumericText(text)) {
            throw "The given value does not represent a valid number.";
        }
        return phpNumberText(text);
    }

    frame hasBooleanRule(this: *Validator, attribute: string) ret bool {
        local index: int = this.entryIndex(attribute);
        if (index < 0) {
            return false;
        }
        return this.hasRule(this.expanded.getRef(index), "boolean");
    }

    # parseDependentRuleParameters() and in_array($other, $values, $strict):
    # whether the other field's value is one of the listed values, with
    # "true"/"false" as booleans for boolean fields and "null" as null.
    frame dependentMatches(this: *Validator, parameters: *Array<String>) ret bool {
        local otherName: string = parameters.getRef(0).data;
        local other: *JsonValue = this.value(otherName);
        local otherBool: bool = phpIsBool(other);
        local convert: bool = otherBool || this.hasBooleanRule(otherName);
        local isNull: bool = phpIsNull(other);
        loop (local i: int = 1; i < parameters.len(); i = i + 1) {
            local text: string = parameters.getRef(i).data;
            local isTrue: bool = convert && (strcmp(text, "true") == 0);
            local isFalse: bool = convert && (strcmp(text, "false") == 0);
            if (isNull) {
                if (strcmpCaseless(text, "null")) {
                    return true;
                }
                continue;
            }
            if (otherBool) {
                if ((isTrue && other.boolean) || (isFalse && !other.boolean)) {
                    return true;
                }
                continue;
            }
            if (isTrue || isFalse) {
                if (phpTruthy(other) == isTrue) {
                    return true;
                }
                continue;
            }
            if (phpLooseEqualsText(other, text)) {
                return true;
            }
        }
        return false;
    }

    frame failingRequired(this: *Validator, parameters: *Array<String>, all: bool) ret bool {
        loop (local i: int = 0; i < parameters.len(); i = i + 1) {
            local blank: bool = phpIsBlank(this.value(parameters.getRef(i).data));
            if (all && !blank) {
                return false;
            }
            if (!all && blank) {
                return true;
            }
        }
        return all;
    }

    frame presentCount(this: *Validator, parameters: *Array<String>) ret int {
        local count: int = 0;
        loop (local i: int = 0; i < parameters.len(); i = i + 1) {
            if (this.present(parameters.getRef(i).data)) {
                count = count + 1;
            }
        }
        return count;
    }

    frame isAccepted(this: *Validator, value: *JsonValue) ret bool {
        if (phpIsBool(value)) {
            return value.boolean;
        }
        if (phpIsNumber(value)) {
            return value.exact && (value.integer == 1);
        }
        if (phpIsString(value)) {
            local text: string = value.text;
            return (strcmp(text, "yes") == 0) || (strcmp(text, "on") == 0) || (strcmp(text, "1") == 0) || (strcmp(text, "true") == 0);
        }
        return false;
    }

    frame isDeclined(this: *Validator, value: *JsonValue) ret bool {
        if (phpIsBool(value)) {
            return !value.boolean;
        }
        if (phpIsNumber(value)) {
            return value.exact && (value.integer == 0);
        }
        if (phpIsString(value)) {
            local text: string = value.text;
            return (strcmp(text, "no") == 0) || (strcmp(text, "off") == 0) || (strcmp(text, "0") == 0) || (strcmp(text, "false") == 0);
        }
        return false;
    }

    frame compareNumbers(this: *Validator, left: double, right: double, op: string) ret bool {
        if (strcmp(op, ">") == 0) {
            return left > right;
        }
        if (strcmp(op, ">=") == 0) {
            return left >= right;
        }
        if (strcmp(op, "<") == 0) {
            return left < right;
        }
        if (strcmp(op, "<=") == 0) {
            return left <= right;
        }
        return left == right;
    }

    frame phpType(this: *Validator, value: *JsonValue) ret int {
        if (phpIsNull(value)) {
            return 0;
        }
        if (phpIsBool(value)) {
            return 1;
        }
        if (phpIsNumber(value)) {
            if (value.exact) {
                return 2;
            }
            return 3;
        }
        if (phpIsString(value)) {
            return 4;
        }
        return 5;
    }

    # gt, gte, lt and lte against another field or a number.
    frame compareSizes(this: *Validator, entry: *ExpandedAttribute, value: *JsonValue, parameters: *Array<String>, op: string, rule: string) ret bool {
        this.need(parameters, 1, rule);
        local target: string = parameters.getRef(0).data;
        local other: *JsonValue = this.value(target);
        local numeric: bool = phpIsNumeric(value);
        if (numeric) {
            this.extraNumeric = true;
        }
        local literal: bool = phpIsNumericText(target);
        if (phpIsNull(other) && numeric && literal) {
            return this.compareNumbers(this.sizeOf(entry, value), phpNumberText(target), op);
        }
        if (literal) {
            return false;
        }
        if (this.hasNumericRule(entry) && numeric && phpIsNumeric(other)) {
            return this.compareNumbers(phpNumber(value), phpNumber(other), op);
        }
        if (this.phpType(value) != this.phpType(other)) {
            return false;
        }
        return this.compareNumbers(this.sizeOf(entry, value), this.sizeOf(entry, other), op);
    }

    frame dateFormatOf(this: *Validator, entry: *ExpandedAttribute) ret string {
        local rule: *ValidationRule = this.findRule(entry, "dateformat");
        if ((rule == nullptr) || (rule.parameters.len() == 0)) {
            return nullptr;
        }
        return rule.parameters.getRef(0).data;
    }

    frame parseOptionalFormat(this: *Validator, format: string, text: string, out: *long) ret bool {
        if (parseDateWithFormat(format, text, out)) {
            return true;
        }
        return parsePhpDate(text, out);
    }

    # compareDates(): against a date parameter, or the named field's value.
    # Unparseable dates compare as PHP compares null with a timestamp.
    frame compareDates(this: *Validator, entry: *ExpandedAttribute, value: *JsonValue, parameters: *Array<String>, op: string, rule: string) ret bool {
        this.need(parameters, 1, rule);
        if (!phpIsString(value) && !phpIsNumber(value)) {
            return false;
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        local target: string = parameters.getRef(0).data;
        local first: long = 0;
        local second: long = 0;
        local format: string = this.dateFormatOf(entry);
        if (format != nullptr) {
            local firstOk: bool = this.parseOptionalFormat(format, text.toString(), &first);
            local secondOk: bool = this.parseOptionalFormat(format, target, &second);
            if (!secondOk) {
                local other: *JsonValue = this.value(target);
                if (phpIsNull(other)) {
                    return true;
                }
                local otherText: StringBuilder = StringBuilder.new(32);
                local otherOwner: *StringBuilder = &otherText;
                defer otherOwner.destroy();
                phpAppendString(&otherText, other);
                secondOk = this.parseOptionalFormat(format, otherText.toString(), &second);
            }
            return firstOk && secondOk && this.compareNumbers(cast<double>(first), cast<double>(second), op);
        }
        local secondOk: bool = parsePhpDate(target, &second);
        if (!secondOk) {
            local other: *JsonValue = this.value(target);
            if (!phpIsNull(other)) {
                local otherText: StringBuilder = StringBuilder.new(32);
                local otherOwner: *StringBuilder = &otherText;
                defer otherOwner.destroy();
                phpAppendString(&otherText, other);
                secondOk = parsePhpDate(otherText.toString(), &second);
            }
        }
        local firstOk: bool = parsePhpDate(text.toString(), &first);
        if (firstOk && secondOk) {
            return this.compareNumbers(cast<double>(first), cast<double>(second), op);
        }
        local left: double = 0.0;
        local right: double = 0.0;
        if (firstOk && (first != 0)) {
            left = 1.0;
        }
        if (secondOk && (second != 0)) {
            right = 1.0;
        }
        return this.compareNumbers(left, right, op);
    }

    frame valueText(this: *Validator, value: *JsonValue, out: *StringBuilder) ret bool {
        if (phpIsArray(value)) {
            return false;
        }
        phpAppendString(out, value);
        return true;
    }

    frame allDigits(this: *Validator, text: string) ret bool {
        loop (local i: int = 0; text[i] != 0; i = i + 1) {
            if ((text[i] < '0') || (text[i] > '9')) {
                return false;
            }
        }
        return true;
    }

    frame inParameters(this: *Validator, entry: *ExpandedAttribute, value: *JsonValue, parameters: *Array<String>, negate: bool) ret bool {
        if (phpIsArray(value) && this.hasRule(entry, "array")) {
            local element: StringBuilder = StringBuilder.new(32);
            local owner: *StringBuilder = &element;
            defer owner.destroy();
            loop (local i: int = 0; i < value.items.len(); i = i + 1) {
                local item: *JsonValue = value.items.get(i);
                if (phpIsArray(item)) {
                    return false;
                }
                element.clear();
                phpAppendString(&element, item);
                local listed: bool = false;
                loop (local k: int = 0; k < parameters.len(); k = k + 1) {
                    if (strcmp(element.toString(), parameters.getRef(k).data) == 0) {
                        listed = true;
                        break;
                    }
                }
                if (listed == negate) {
                    return false;
                }
            }
            return true;
        }
        if (phpIsArray(value)) {
            return false;
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        loop (local i: int = 0; i < parameters.len(); i = i + 1) {
            if (looseTextEquals(text.toString(), parameters.getRef(i).data)) {
                return !negate;
            }
        }
        return negate;
    }

    frame inOtherArray(this: *Validator, value: *JsonValue, pattern: string) ret bool {
        local leaves: Array<DotLeaf> = Array<DotLeaf>.new(8);
        local leavesOwner: *Array<DotLeaf> = &leaves;
        defer releaseLeaves(leavesOwner);
        local prefix: StringBuilder = StringBuilder.new(32);
        local prefixOwner: *StringBuilder = &prefix;
        defer prefixOwner.destroy();
        collectLeaves(this.data, &prefix, &leaves);
        loop (local i: int = 0; i < leaves.len(); i = i + 1) {
            local leaf: *DotLeaf = leaves.getRef(i);
            if (starMatch(pattern, leaf.key.data, true) && phpLooseEquals(value, leaf.value)) {
                return true;
            }
        }
        return false;
    }

    frame isDistinct(this: *Validator, entry: *ExpandedAttribute, value: *JsonValue, parameters: *Array<String>) ret bool {
        local strict: bool = false;
        local caseless: bool = false;
        loop (local i: int = 0; i < parameters.len(); i = i + 1) {
            if (strcmp(parameters.getRef(i).data, "strict") == 0) {
                strict = true;
            }
            if (strcmp(parameters.getRef(i).data, "ignore_case") == 0) {
                caseless = true;
            }
        }
        local leaves: Array<DotLeaf> = Array<DotLeaf>.new(8);
        local leavesOwner: *Array<DotLeaf> = &leaves;
        defer releaseLeaves(leavesOwner);
        local prefix: StringBuilder = StringBuilder.new(32);
        local prefixOwner: *StringBuilder = &prefix;
        defer prefixOwner.destroy();
        collectLeaves(this.data, &prefix, &leaves);
        local mine: StringBuilder = StringBuilder.new(32);
        local mineOwner: *StringBuilder = &mine;
        defer mineOwner.destroy();
        phpAppendString(&mine, value);
        local other: StringBuilder = StringBuilder.new(32);
        local otherOwner: *StringBuilder = &other;
        defer otherOwner.destroy();
        loop (local i: int = 0; i < leaves.len(); i = i + 1) {
            local leaf: *DotLeaf = leaves.getRef(i);
            if ((strcmp(leaf.key.data, entry.name.data) == 0) || !starMatch(entry.primary.data, leaf.key.data, false)) {
                continue;
            }
            if (caseless) {
                if (phpIsArray(value)) {
                    continue;
                }
                other.clear();
                phpAppendString(&other, leaf.value);
                if (strcmpCaseless(mine.toString(), other.toString())) {
                    return false;
                }
                continue;
            }
            if (strict) {
                if (phpIdentical(value, leaf.value)) {
                    return false;
                }
            } else if (phpLooseEquals(value, leaf.value)) {
                return false;
            }
        }
        return true;
    }

    frame isMultipleOf(this: *Validator, value: *JsonValue, divisor: string) ret bool {
        if (!phpIsNumeric(value) || !phpIsNumericText(divisor)) {
            return false;
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        local numeratorScale: int = 0;
        local denominatorScale: int = 0;
        local numerator: long = 0;
        local denominator: long = 0;
        if (decimalParts(text.toString(), &numerator, &numeratorScale) && decimalParts(divisor, &denominator, &denominatorScale)) {
            loop ((numeratorScale < denominatorScale) && (numerator < 922337203685477580) && (numerator > -922337203685477580)) {
                numerator = numerator * 10;
                numeratorScale = numeratorScale + 1;
            }
            loop ((denominatorScale < numeratorScale) && (denominator < 922337203685477580) && (denominator > -922337203685477580)) {
                denominator = denominator * 10;
                denominatorScale = denominatorScale + 1;
            }
            if (numeratorScale == denominatorScale) {
                if (denominator == 0) {
                    return false;
                }
                return (numerator % denominator) == 0;
            }
        }
        local a: double = phpNumberText(text.toString());
        local b: double = phpNumberText(divisor);
        if (b == 0.0) {
            return false;
        }
        local quotient: double = a / b;
        local whole: double = cast<double>(cast<long>(quotient));
        return (quotient - whole) == 0.0;
    }

    frame isDecimal(this: *Validator, value: *JsonValue, parameters: *Array<String>) ret bool {
        this.need(parameters, 1, "decimal");
        if (!phpIsNumeric(value)) {
            return false;
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        local raw: string = text.toString();
        local at: int = 0;
        if ((raw[at] == '+') || (raw[at] == '-')) {
            at = at + 1;
        }
        loop ((raw[at] >= '0') && (raw[at] <= '9')) {
            at = at + 1;
        }
        local places: int = 0;
        if (raw[at] == '.') {
            at = at + 1;
            loop ((raw[at] >= '0') && (raw[at] <= '9')) {
                at = at + 1;
                places = places + 1;
            }
        }
        if (raw[at] != 0) {
            return false;
        }
        local low: double = phpNumberText(parameters.getRef(0).data);
        if (parameters.len() < 2) {
            return cast<double>(places) == low;
        }
        return (cast<double>(places) >= low) && (cast<double>(places) <= phpNumberText(parameters.getRef(1).data));
    }

    frame matchesRegex(this: *Validator, value: *JsonValue, pattern: string) ret bool {
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        local regex: Regex = compilePhpRegex(pattern);
        local found: bool = regex.contains(text.toString());
        regex.destroy();
        return found;
    }

    frame guessColumn(this: *Validator, entry: *ExpandedAttribute) ret string {
        local name: string = entry.name.data;
        if (!entry.implicit) {
            return name;
        }
        local last: int = 0;
        loop (local i: int = 0; name[i] != 0; i = i + 1) {
            if (name[i] == '.') {
                last = i + 1;
            }
        }
        if (phpIsNumericText(&name[last])) {
            return name;
        }
        return &name[last];
    }

    frame verify(this: *Validator, query: *PresenceQuery) ret long {
        if (!this.hasVerifier) {
            throw "Presence verifier has not been set.";
        }
        local count: Lambda<long>(*PresenceQuery) = this.verifier.count;
        return count(query);
    }

    # The table from "connection.table" or a model-free "table" parameter.
    frame tableOf(this: *Validator, parameter: string) ret string {
        return parameter;
    }

    frame checkExists(this: *Validator, entry: *ExpandedAttribute, value: *JsonValue, parameters: *Array<String>) ret bool {
        this.need(parameters, 1, "exists");
        local column: string = this.guessColumn(entry);
        if ((parameters.len() > 1) && (strcmp(parameters.getRef(1).data, "NULL") != 0)) {
            column = parameters.getRef(1).data;
        }
        local extra: Array<String> = Array<String>.new(0);
        local extraOwner: *Array<String> = &extra;
        defer releaseStrings(extraOwner);
        loop (local i: int = 2; (i + 1) < parameters.len(); i = i + 2) {
            extra.push(String.new(parameters.getRef(i).data));
            extra.push(String.new(parameters.getRef(i + 1).data));
        }
        local query: PresenceQuery = PresenceQuery { table: this.tableOf(parameters.getRef(0).data), column: column, value: nullptr, values: nullptr, excludeId: nullptr, idColumn: nullptr, extra: &extra };
        if (phpIsArray(value)) {
            local values: Array<String> = Array<String>.new(value.items.len());
            local valuesOwner: *Array<String> = &values;
            defer releaseStrings(valuesOwner);
            local item: StringBuilder = StringBuilder.new(32);
            local itemOwner: *StringBuilder = &item;
            defer itemOwner.destroy();
            loop (local i: int = 0; i < value.items.len(); i = i + 1) {
                item.clear();
                phpAppendString(&item, value.items.get(i));
                local seen: bool = false;
                loop (local k: int = 0; k < values.len(); k = k + 1) {
                    if (strcmp(values.getRef(k).data, item.toString()) == 0) {
                        seen = true;
                        break;
                    }
                }
                if (!seen) {
                    values.push(String.new(item.toString()));
                }
            }
            if (values.len() == 0) {
                return true;
            }
            query.values = &values;
            return this.verify(&query) >= cast<long>(values.len());
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        query.value = text.toString();
        return this.verify(&query) >= 1;
    }

    frame checkUnique(this: *Validator, entry: *ExpandedAttribute, value: *JsonValue, parameters: *Array<String>) ret bool {
        this.need(parameters, 1, "unique");
        local column: string = this.guessColumn(entry);
        if ((parameters.len() > 1) && (strcmp(parameters.getRef(1).data, "NULL") != 0)) {
            column = parameters.getRef(1).data;
        }
        local idColumn: string = nullptr;
        local excludeId: string = nullptr;
        local idText: StringBuilder = StringBuilder.new(32);
        local idOwner: *StringBuilder = &idText;
        defer idOwner.destroy();
        if (parameters.len() > 2) {
            idColumn = "id";
            if (parameters.len() > 3) {
                idColumn = parameters.getRef(3).data;
            }
            local raw: string = parameters.getRef(2).data;
            local length: int = cast<int>(strlen(raw));
            if ((length > 1) && (raw[0] == '[') && (raw[length - 1] == ']')) {
                local field: StringBuilder = StringBuilder.new(32);
                local fieldOwner: *StringBuilder = &field;
                defer fieldOwner.destroy();
                field.appendBytes(&raw[1], cast<long>(length - 2));
                phpAppendString(&idText, this.value(field.toString()));
            } else {
                loop (local i: int = 0; raw[i] != 0; i = i + 1) {
                    if ((raw[i] == '\\') && (raw[i + 1] != 0)) {
                        i = i + 1;
                    }
                    idText.appendChar(raw[i]);
                }
            }
            if (!strcmpCaseless(idText.toString(), "null")) {
                excludeId = idText.toString();
            }
        }
        local extra: Array<String> = Array<String>.new(0);
        local extraOwner: *Array<String> = &extra;
        defer releaseStrings(extraOwner);
        loop (local i: int = 4; (i + 1) < parameters.len(); i = i + 2) {
            extra.push(String.new(parameters.getRef(i).data));
            extra.push(String.new(parameters.getRef(i + 1).data));
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        local query: PresenceQuery = PresenceQuery { table: this.tableOf(parameters.getRef(0).data), column: column, value: text.toString(), values: nullptr, excludeId: excludeId, idColumn: idColumn, extra: &extra };
        return this.verify(&query) == 0;
    }

    frame emailOk(this: *Validator, value: *JsonValue, parameters: *Array<String>) ret bool {
        if (!phpIsString(value)) {
            return false;
        }
        if (parameters.len() == 0) {
            return validEmail(value.text, "rfc");
        }
        loop (local i: int = 0; i < parameters.len(); i = i + 1) {
            local mode: string = parameters.getRef(i).data;
            if ((strcmp(mode, "dns") == 0) || (strcmp(mode, "spoof") == 0)) {
                throw "Email validation modes dns and spoof are not supported";
            }
            if (!validEmail(value.text, mode)) {
                return false;
            }
        }
        return true;
    }

    # in_array($value, timezone_identifiers_list(constant(DateTimeZone::GROUP),
    # COUNTRY), true): the group defaults to ALL and PER_COUNTRY needs a
    # two-letter country.
    frame timezoneOk(this: *Validator, value: *JsonValue, parameters: *Array<String>) ret bool {
        local groupName: string = "ALL";
        if (parameters.len() > 0) {
            groupName = parameters.getRef(0).data;
        }
        local group: int = timezoneGroup(groupName);
        if (group < 0) {
            local message: StringBuilder = StringBuilder.new(64);
            local messageOwner: *StringBuilder = &message;
            defer messageOwner.destroy();
            message.append("Undefined constant DateTimeZone::");
            appendUpper(&message, groupName);
            this.raise(message.toString());
        }
        local country: string = "";
        if (parameters.len() > 1) {
            country = parameters.getRef(1).data;
        }
        if ((group == 4096) && (strlen(country) != 2)) {
            this.raise("timezone_identifiers_list(): Argument #2 ($countryCode) must be a two-letter ISO 3166-1 compatible country code when argument #1 ($timezoneGroup) is DateTimeZone::PER_COUNTRY");
        }
        return phpIsString(value) && timezoneListed(value.text, group, country);
    }

    frame uuidOk(this: *Validator, value: *JsonValue, parameters: *Array<String>) ret bool {
        if (!phpIsString(value)) {
            return false;
        }
        local version: int = -1;
        if (parameters.len() == 1) {
            local wanted: string = parameters.getRef(0).data;
            if (strcmp(wanted, "max") == 0) {
                version = -2;
            } else {
                version = cast<int>(phpNumberText(wanted));
            }
        }
        return validUuid(value.text, version);
    }

    frame dateOk(this: *Validator, value: *JsonValue) ret bool {
        if (!phpIsString(value) && !phpIsNumber(value)) {
            return false;
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        local stamp: long = 0;
        return parsePhpDate(text.toString(), &stamp);
    }

    frame dateFormatOk(this: *Validator, value: *JsonValue, parameters: *Array<String>) ret bool {
        this.need(parameters, 1, "date_format");
        if (!phpIsString(value) && !phpIsNumber(value)) {
            return false;
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        local stamp: long = 0;
        loop (local i: int = 0; i < parameters.len(); i = i + 1) {
            if (parseDateWithFormat(parameters.getRef(i).data, text.toString(), &stamp)) {
                return true;
            }
        }
        return false;
    }

    frame jsonOk(this: *Validator, value: *JsonValue) ret bool {
        if (phpIsArray(value) || phpIsNull(value)) {
            return false;
        }
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        phpAppendString(&text, value);
        local parsed: *JsonValue = Json.parse(text.toString());
        if (parsed == nullptr) {
            return false;
        }
        parsed.destroy();
        return true;
    }

    frame affixOk(this: *Validator, value: *JsonValue, parameters: *Array<String>, ending: bool) ret bool {
        local text: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        if (!this.valueText(value, &text)) {
            return false;
        }
        local subject: string = text.toString();
        local length: long = strlen(subject);
        loop (local i: int = 0; i < parameters.len(); i = i + 1) {
            local needle: string = parameters.getRef(i).data;
            local size: long = strlen(needle);
            if ((size == 0) || (size > length)) {
                continue;
            }
            if (ending) {
                if (strcmp(&subject[length - size], needle) == 0) {
                    return true;
                }
            } else if (strncmp(subject, needle, size) == 0) {
                return true;
            }
        }
        return false;
    }

    frame keysAllowed(this: *Validator, value: *JsonValue, parameters: *Array<String>) ret bool {
        local key: StringBuilder = StringBuilder.new(16);
        local owner: *StringBuilder = &key;
        defer owner.destroy();
        loop (local i: int = 0; i < value.items.len(); i = i + 1) {
            key.clear();
            phpAppendKey(&key, value, i);
            local listed: bool = false;
            loop (local k: int = 0; k < parameters.len(); k = k + 1) {
                if (strcmp(parameters.getRef(k).data, key.toString()) == 0) {
                    listed = true;
                    break;
                }
            }
            if (!listed) {
                return false;
            }
        }
        return true;
    }

    frame hasKey(this: *Validator, value: *JsonValue, key: string) ret bool {
        return childOf(value, key) != nullptr;
    }

    frame containsValue(this: *Validator, value: *JsonValue, text: string) ret bool {
        loop (local i: int = 0; i < value.items.len(); i = i + 1) {
            if (phpLooseEqualsText(value.items.get(i), text)) {
                return true;
            }
        }
        return false;
    }

    frame isExtensionRule(this: *Validator, kind: string) ret bool {
        loop (local i: int = 0; i < this.extensions.len(); i = i + 1) {
            if (strcmp(this.extensions.getRef(i).name.data, kind) == 0) {
                return true;
            }
        }
        return false;
    }

    frame extensionCheck(this: *Validator, entry: *ExpandedAttribute, rule: *ValidationRule, value: *JsonValue, parameters: *Array<String>) ret bool {
        loop (local i: int = 0; i < this.extensions.len(); i = i + 1) {
            local extension: *ValidationExtension = this.extensions.getRef(i);
            if (strcmp(extension.name.data, rule.canonical.data) == 0) {
                local check: Lambda<bool>(string, *JsonValue, *Array<String>) = extension.check;
                return check(entry.name.data, value, parameters);
            }
        }
        local text: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &text;
        defer owner.destroy();
        text.append("Method Illuminate\\Validation\\Validator::validate");
        text.append(rule.name.data);
        text.append(" does not exist.");
        this.raise(text.toString());
        return false;
    }

    # Runs one rule; true when it passes.
    frame check(this: *Validator, entry: *ExpandedAttribute, rule: *ValidationRule, value: *JsonValue, parameters: *Array<String>) ret bool {
        local kind: string = rule.canonical.data;
        local key: string = rule.key.data;
        local name: string = entry.name.data;
        if (inRuleList("bail,nullable,sometimes", kind)) {
            return true;
        }
        local file: *UploadedFile = this.fileFor(name);
        if (file != nullptr) {
            if (inRuleList(FILE_RULES, kind)) {
                return this.checkFile(file, kind, parameters);
            }
            if (!inRuleList(IMPLICIT_RULES, kind) && !inRuleList(FILE_PASSTHROUGH_RULES, kind) && !this.isExtensionRule(kind)) {
                return false;
            }
        } else if (inRuleList(FILE_RULES, kind)) {
            return false;
        }
        if (strncmp(kind, "password.", 9) == 0) {
            # Password's after hook skips values that are not strings.
            if (!phpIsString(value)) {
                return true;
            }
            local classes: int = passwordClasses(value.text);
            if (strcmp(kind, "password.mixed") == 0) {
                return (classes & 1) != 0;
            }
            if (strcmp(kind, "password.letters") == 0) {
                return (classes & 2) != 0;
            }
            if (strcmp(kind, "password.numbers") == 0) {
                return (classes & 4) != 0;
            }
            return (classes & 8) != 0;
        }
        if (strcmp(kind, "required") == 0) {
            return !phpIsBlank(value);
        }
        if (strcmp(kind, "filled") == 0) {
            return !this.present(name) || !phpIsBlank(value);
        }
        if (strcmp(kind, "present") == 0) {
            return this.present(name);
        }
        if (strcmp(kind, "missing") == 0) {
            return !this.present(name);
        }
        if (strcmp(kind, "accepted") == 0) {
            return !phpIsBlank(value) && this.isAccepted(value);
        }
        if (strcmp(kind, "declined") == 0) {
            return !phpIsBlank(value) && this.isDeclined(value);
        }
        if ((strcmp(kind, "acceptedif") == 0) || (strcmp(kind, "declinedif") == 0)) {
            this.need(parameters, 2, key);
            if (!this.dependentMatches(parameters)) {
                return true;
            }
            if (strcmp(kind, "acceptedif") == 0) {
                return !phpIsBlank(value) && this.isAccepted(value);
            }
            return !phpIsBlank(value) && this.isDeclined(value);
        }
        if (strcmp(kind, "requiredif") == 0) {
            this.need(parameters, 2, key);
            if (!this.present(parameters.getRef(0).data)) {
                return true;
            }
            return !this.dependentMatches(parameters) || !phpIsBlank(value);
        }
        if ((strcmp(kind, "requiredifaccepted") == 0) || (strcmp(kind, "requiredifdeclined") == 0)) {
            this.need(parameters, 1, key);
            local other: *JsonValue = this.value(parameters.getRef(0).data);
            local triggered: bool = !phpIsBlank(other) && this.isAccepted(other);
            if (strcmp(kind, "requiredifdeclined") == 0) {
                triggered = !phpIsBlank(other) && this.isDeclined(other);
            }
            return !triggered || !phpIsBlank(value);
        }
        if (strcmp(kind, "requiredunless") == 0) {
            this.need(parameters, 2, key);
            return this.dependentMatches(parameters) || !phpIsBlank(value);
        }
        if (strcmp(kind, "requiredwith") == 0) {
            this.need(parameters, 1, key);
            return this.failingRequired(parameters, true) || !phpIsBlank(value);
        }
        if (strcmp(kind, "requiredwithall") == 0) {
            this.need(parameters, 1, key);
            return this.failingRequired(parameters, false) || !phpIsBlank(value);
        }
        if (strcmp(kind, "requiredwithout") == 0) {
            this.need(parameters, 1, key);
            return !this.failingRequired(parameters, false) || !phpIsBlank(value);
        }
        if (strcmp(kind, "requiredwithoutall") == 0) {
            this.need(parameters, 1, key);
            return !this.failingRequired(parameters, true) || !phpIsBlank(value);
        }
        if (strcmp(kind, "requiredarraykeys") == 0) {
            this.need(parameters, 1, key);
            if (!phpIsArray(value)) {
                return false;
            }
            loop (local i: int = 0; i < parameters.len(); i = i + 1) {
                if (!this.hasKey(value, parameters.getRef(i).data)) {
                    return false;
                }
            }
            return true;
        }
        if (strcmp(kind, "presentif") == 0) {
            this.need(parameters, 2, key);
            return !this.dependentMatches(parameters) || this.present(name);
        }
        if (strcmp(kind, "presentunless") == 0) {
            this.need(parameters, 2, key);
            return this.dependentMatches(parameters) || this.present(name);
        }
        if (strcmp(kind, "presentwith") == 0) {
            this.need(parameters, 1, key);
            return (this.presentCount(parameters) == 0) || this.present(name);
        }
        if (strcmp(kind, "presentwithall") == 0) {
            this.need(parameters, 1, key);
            return (this.presentCount(parameters) < parameters.len()) || this.present(name);
        }
        if (strcmp(kind, "missingif") == 0) {
            this.need(parameters, 2, key);
            return !this.dependentMatches(parameters) || !this.present(name);
        }
        if (strcmp(kind, "missingunless") == 0) {
            this.need(parameters, 2, key);
            return this.dependentMatches(parameters) || !this.present(name);
        }
        if (strcmp(kind, "missingwith") == 0) {
            this.need(parameters, 1, key);
            return (this.presentCount(parameters) == 0) || !this.present(name);
        }
        if (strcmp(kind, "missingwithall") == 0) {
            this.need(parameters, 1, key);
            return (this.presentCount(parameters) < parameters.len()) || !this.present(name);
        }
        if (strcmp(kind, "prohibited") == 0) {
            return phpIsBlank(value);
        }
        if (strcmp(kind, "prohibitedif") == 0) {
            this.need(parameters, 2, key);
            return !this.dependentMatches(parameters) || phpIsBlank(value);
        }
        if (strcmp(kind, "prohibitedunless") == 0) {
            this.need(parameters, 2, key);
            return this.dependentMatches(parameters) || phpIsBlank(value);
        }
        if ((strcmp(kind, "prohibitedifaccepted") == 0) || (strcmp(kind, "prohibitedifdeclined") == 0)) {
            this.need(parameters, 1, key);
            local other: *JsonValue = this.value(parameters.getRef(0).data);
            local triggered: bool = !phpIsBlank(other) && this.isAccepted(other);
            if (strcmp(kind, "prohibitedifdeclined") == 0) {
                triggered = !phpIsBlank(other) && this.isDeclined(other);
            }
            return !triggered || phpIsBlank(value);
        }
        if (strcmp(kind, "prohibits") == 0) {
            this.need(parameters, 1, key);
            if (phpIsBlank(value)) {
                return true;
            }
            loop (local i: int = 0; i < parameters.len(); i = i + 1) {
                if (!phpIsBlank(this.value(parameters.getRef(i).data))) {
                    return false;
                }
            }
            return true;
        }
        if (strcmp(kind, "exclude") == 0) {
            return false;
        }
        if (strcmp(kind, "excludeif") == 0) {
            this.need(parameters, 2, key);
            if (!this.present(parameters.getRef(0).data)) {
                return true;
            }
            return !this.dependentMatches(parameters);
        }
        if (strcmp(kind, "excludeunless") == 0) {
            this.need(parameters, 2, key);
            return this.dependentMatches(parameters);
        }
        if (strcmp(kind, "excludewith") == 0) {
            this.need(parameters, 1, key);
            return !this.present(parameters.getRef(0).data);
        }
        if (strcmp(kind, "excludewithout") == 0) {
            this.need(parameters, 1, key);
            return !this.failingRequired(parameters, false);
        }
        if (strcmp(kind, "array") == 0) {
            if (!phpIsArray(value)) {
                return false;
            }
            return (parameters.len() == 0) || this.keysAllowed(value, parameters);
        }
        if (strcmp(kind, "list") == 0) {
            return phpIsList(value);
        }
        if (strcmp(kind, "boolean") == 0) {
            if (phpIsBool(value)) {
                return true;
            }
            if (phpIsNumber(value)) {
                return value.exact && ((value.integer == 0) || (value.integer == 1));
            }
            return phpIsString(value) && ((strcmp(value.text, "0") == 0) || (strcmp(value.text, "1") == 0));
        }
        if (strcmp(kind, "string") == 0) {
            return phpIsString(value);
        }
        if (strcmp(kind, "integer") == 0) {
            return phpFilterInt(value);
        }
        if (strcmp(kind, "numeric") == 0) {
            return phpIsNumeric(value);
        }
        if (strcmp(kind, "decimal") == 0) {
            return this.isDecimal(value, parameters);
        }
        if (strcmp(kind, "json") == 0) {
            return this.jsonOk(value);
        }
        if (strcmp(kind, "size") == 0) {
            this.need(parameters, 1, key);
            return this.sizeOf(entry, value) == this.numericParameter(parameters.getRef(0).data);
        }
        if (strcmp(kind, "between") == 0) {
            this.need(parameters, 2, key);
            local size: double = this.sizeOf(entry, value);
            return (size >= this.numericParameter(parameters.getRef(0).data)) && (size <= this.numericParameter(parameters.getRef(1).data));
        }
        if (strcmp(kind, "min") == 0) {
            this.need(parameters, 1, key);
            return this.sizeOf(entry, value) >= this.numericParameter(parameters.getRef(0).data);
        }
        if (strcmp(kind, "max") == 0) {
            this.need(parameters, 1, key);
            return this.sizeOf(entry, value) <= this.numericParameter(parameters.getRef(0).data);
        }
        if (strcmp(kind, "gt") == 0) {
            return this.compareSizes(entry, value, parameters, ">", key);
        }
        if (strcmp(kind, "gte") == 0) {
            return this.compareSizes(entry, value, parameters, ">=", key);
        }
        if (strcmp(kind, "lt") == 0) {
            return this.compareSizes(entry, value, parameters, "<", key);
        }
        if (strcmp(kind, "lte") == 0) {
            return this.compareSizes(entry, value, parameters, "<=", key);
        }
        if (inRuleList("digits,digitsbetween,mindigits,maxdigits", kind)) {
            local count: int = 1;
            if (strcmp(kind, "digitsbetween") == 0) {
                count = 2;
            }
            this.need(parameters, count, key);
            local text: StringBuilder = StringBuilder.new(32);
            local owner: *StringBuilder = &text;
            defer owner.destroy();
            if (!this.valueText(value, &text) || !this.allDigits(text.toString())) {
                return false;
            }
            local length: double = cast<double>(text.len());
            local first: double = phpNumberText(parameters.getRef(0).data);
            if (strcmp(kind, "digits") == 0) {
                return length == first;
            }
            if (strcmp(kind, "mindigits") == 0) {
                return length >= first;
            }
            if (strcmp(kind, "maxdigits") == 0) {
                return length <= first;
            }
            return (length >= first) && (length <= phpNumberText(parameters.getRef(1).data));
        }
        if (strcmp(kind, "multipleof") == 0) {
            this.need(parameters, 1, key);
            return this.isMultipleOf(value, parameters.getRef(0).data);
        }
        if (strcmp(kind, "date") == 0) {
            return this.dateOk(value);
        }
        if (strcmp(kind, "dateformat") == 0) {
            return this.dateFormatOk(value, parameters);
        }
        if (strcmp(kind, "dateequals") == 0) {
            return this.compareDates(entry, value, parameters, "=", key);
        }
        if (strcmp(kind, "after") == 0) {
            return this.compareDates(entry, value, parameters, ">", key);
        }
        if (strcmp(kind, "afterorequal") == 0) {
            return this.compareDates(entry, value, parameters, ">=", key);
        }
        if (strcmp(kind, "before") == 0) {
            return this.compareDates(entry, value, parameters, "<", key);
        }
        if (strcmp(kind, "beforeorequal") == 0) {
            return this.compareDates(entry, value, parameters, "<=", key);
        }
        if (inRuleList("alpha,alphanum,alphadash", kind)) {
            local ascii: bool = (parameters.len() == 1) && (strcmp(parameters.getRef(0).data, "ascii") == 0);
            local digits: bool = strcmp(kind, "alpha") != 0;
            local dash: bool = strcmp(kind, "alphadash") == 0;
            if (!digits) {
                return phpIsString(value) && lettersMatch(value.text, false, false, ascii);
            }
            if (!phpIsString(value) && !phpIsNumeric(value)) {
                return false;
            }
            local text: StringBuilder = StringBuilder.new(32);
            local owner: *StringBuilder = &text;
            defer owner.destroy();
            phpAppendString(&text, value);
            return lettersMatch(text.toString(), true, dash, ascii);
        }
        if (inRuleList("ascii,lowercase,uppercase", kind)) {
            local text: StringBuilder = StringBuilder.new(32);
            local owner: *StringBuilder = &text;
            defer owner.destroy();
            if (!this.valueText(value, &text)) {
                return false;
            }
            local raw: string = text.toString();
            if (strcmp(kind, "ascii") == 0) {
                loop (local i: int = 0; raw[i] != 0; i = i + 1) {
                    if (cast<int>(cast<u8>(raw[i])) >= 128) {
                        return false;
                    }
                }
                return true;
            }
            if (strcmp(kind, "lowercase") == 0) {
                return !textHasCase(raw, 1);
            }
            return !textHasCase(raw, 2);
        }
        if (strcmp(kind, "startswith") == 0) {
            this.need(parameters, 1, key);
            return this.affixOk(value, parameters, false);
        }
        if (strcmp(kind, "endswith") == 0) {
            this.need(parameters, 1, key);
            return this.affixOk(value, parameters, true);
        }
        if (strcmp(kind, "doesntstartwith") == 0) {
            this.need(parameters, 1, key);
            return !this.affixOk(value, parameters, false);
        }
        if (strcmp(kind, "doesntendwith") == 0) {
            this.need(parameters, 1, key);
            return !this.affixOk(value, parameters, true);
        }
        if (strcmp(kind, "email") == 0) {
            return this.emailOk(value, parameters);
        }
        if ((strcmp(kind, "url") == 0) || (strcmp(kind, "activeurl") == 0)) {
            if (!phpIsString(value)) {
                return false;
            }
            local protocols: StringBuilder = StringBuilder.new(32);
            local owner: *StringBuilder = &protocols;
            defer owner.destroy();
            loop (local i: int = 0; i < parameters.len(); i = i + 1) {
                if (i > 0) {
                    protocols.appendChar(',');
                }
                local scheme: string = parameters.getRef(i).data;
                loop (local k: int = 0; scheme[k] != 0; k = k + 1) {
                    protocols.appendChar(lowerAscii(scheme[k]));
                }
            }
            return validUrl(value.text, protocols.toString());
        }
        if (strcmp(kind, "uuid") == 0) {
            return this.uuidOk(value, parameters);
        }
        if (strcmp(kind, "ulid") == 0) {
            return phpIsString(value) && validUlid(value.text);
        }
        if (strcmp(kind, "timezone") == 0) {
            return this.timezoneOk(value, parameters);
        }
        if (inRuleList("ip,ipv4,ipv6,macaddress,hexcolor", kind)) {
            local text: StringBuilder = StringBuilder.new(32);
            local owner: *StringBuilder = &text;
            defer owner.destroy();
            if (!this.valueText(value, &text)) {
                return false;
            }
            local raw: string = text.toString();
            if (strcmp(kind, "ip") == 0) {
                return validIpv4(raw) || validIpv6(raw);
            }
            if (strcmp(kind, "ipv4") == 0) {
                return validIpv4(raw);
            }
            if (strcmp(kind, "ipv6") == 0) {
                return validIpv6(raw);
            }
            if (strcmp(kind, "macaddress") == 0) {
                return validMacAddress(raw);
            }
            return validHexColor(raw);
        }
        if ((strcmp(kind, "regex") == 0) || (strcmp(kind, "notregex") == 0)) {
            this.need(parameters, 1, key);
            if (!phpIsString(value) && !phpIsNumeric(value)) {
                return false;
            }
            local found: bool = this.matchesRegex(value, parameters.getRef(0).data);
            if (strcmp(kind, "regex") == 0) {
                return found;
            }
            return !found;
        }
        if (strcmp(kind, "in") == 0) {
            return this.inParameters(entry, value, parameters, false);
        }
        if (strcmp(kind, "notin") == 0) {
            return this.inParameters(entry, value, parameters, true);
        }
        if (strcmp(kind, "inarray") == 0) {
            this.need(parameters, 1, key);
            return this.inOtherArray(value, parameters.getRef(0).data);
        }
        if (strcmp(kind, "inarraykeys") == 0) {
            this.need(parameters, 1, key);
            if (!phpIsArray(value)) {
                return false;
            }
            loop (local i: int = 0; i < parameters.len(); i = i + 1) {
                if (this.hasKey(value, parameters.getRef(i).data)) {
                    return true;
                }
            }
            return false;
        }
        if ((strcmp(kind, "contains") == 0) || (strcmp(kind, "doesntcontain") == 0)) {
            if (!phpIsArray(value)) {
                return false;
            }
            local wanted: bool = strcmp(kind, "contains") == 0;
            loop (local i: int = 0; i < parameters.len(); i = i + 1) {
                if (this.containsValue(value, parameters.getRef(i).data) != wanted) {
                    return false;
                }
            }
            return true;
        }
        if (strcmp(kind, "distinct") == 0) {
            return this.isDistinct(entry, value, parameters);
        }
        if (strcmp(kind, "confirmed") == 0) {
            local other: StringBuilder = StringBuilder.new(32);
            local owner: *StringBuilder = &other;
            defer owner.destroy();
            if (parameters.len() > 0) {
                other.append(parameters.getRef(0).data);
            } else {
                other.append(name);
                other.append("_confirmation");
            }
            return phpIdentical(value, this.value(other.toString()));
        }
        if (strcmp(kind, "same") == 0) {
            this.need(parameters, 1, key);
            return phpIdentical(value, this.value(parameters.getRef(0).data));
        }
        if (strcmp(kind, "different") == 0) {
            this.need(parameters, 1, key);
            loop (local i: int = 0; i < parameters.len(); i = i + 1) {
                local other: string = parameters.getRef(i).data;
                if (this.present(other) && phpIdentical(value, this.value(other))) {
                    return false;
                }
            }
            return true;
        }
        if (strcmp(kind, "currentpassword") == 0) {
            if (!this.hasPasswordCheck) {
                throw "The current_password rule needs Validator.useCurrentPassword.";
            }
            if (phpIsArray(value)) {
                return false;
            }
            local guard: string = nullptr;
            if ((parameters.len() > 0) && (parameters.getRef(0).length > 0)) {
                guard = parameters.getRef(0).data;
            }
            local text: StringBuilder = StringBuilder.new(32);
            local textOwner: *StringBuilder = &text;
            defer textOwner.destroy();
            phpAppendString(&text, value);
            local passwordCheck: Lambda<bool>(string, string) = this.passwordCheck;
            return passwordCheck(guard, text.toString());
        }
        if (strcmp(kind, "encoding") == 0) {
            this.need(parameters, 1, key);
            return this.checkEncoding(value, parameters.getRef(0).data);
        }
        if (strcmp(kind, "exists") == 0) {
            return this.checkExists(entry, value, parameters);
        }
        if (strcmp(kind, "unique") == 0) {
            return this.checkUnique(entry, value, parameters);
        }
        return this.extensionCheck(entry, rule, value, parameters);
    }

    # mb_check_encoding($value, $encoding) for the encodings BPL checks:
    # UTF-8, ASCII, ISO-8859-1, 8bit and pass. Arrays check every key and
    # value. Other mbstring encodings throw.
    frame checkEncoding(this: *Validator, value: *JsonValue, encoding: string) ret bool {
        local mode: int = encodingMode(encoding);
        if (mode < 0) {
            local text: StringBuilder = StringBuilder.new(96);
            local owner: *StringBuilder = &text;
            defer owner.destroy();
            text.append("Validation rule encoding parameter [");
            text.append(encoding);
            if (mode == -1) {
                text.append("] is not a valid encoding.");
            } else {
                text.append("] is not supported by bpl-laravel.");
            }
            this.raise(text.toString());
        }
        return encodingValid(value, mode);
    }

    # The validated data: attributes that have rules and are present,
    # without unvalidated keys of arrays whose elements have their own
    # rules. Throws when validation fails. The caller destroys the value.
    frame validated(this: *Validator) ret *JsonValue {
        if (!this.passes()) {
            throw "The given data was invalid.";
        }
        local results: *JsonValue = JsonValue.newObject();
        loop (local i: int = 0; i < this.expanded.len(); i = i + 1) {
            local entry: *ExpandedAttribute = this.expanded.getRef(i);
            if (entry.removed) {
                continue;
            }
            local found: bool = false;
            local value: *JsonValue = lookupPath(this.data, entry.name.data, &found);
            if (!found) {
                continue;
            }
            if ((this.hasRule(entry, "array") || this.hasRule(entry, "list")) && !phpIsNull(value) && this.hasNestedRules(entry.name.data)) {
                continue;
            }
            setPath(results, entry.name.data, value.clone());
        }
        return results;
    }

    frame hasNestedRules(this: *Validator, name: string) ret bool {
        local length: long = strlen(name);
        loop (local i: int = 0; i < this.expanded.len(); i = i + 1) {
            local entry: *ExpandedAttribute = this.expanded.getRef(i);
            if (entry.removed) {
                continue;
            }
            local other: string = entry.name.data;
            if ((strncmp(other, name, length) == 0) && (other[length] == '.')) {
                return true;
            }
        }
        return false;
    }

    # json_encode($validator->validated()). The caller destroys the String.
    frame validatedJson(this: *Validator) ret String {
        local results: *JsonValue = this.validated();
        validationListify(results);
        local out: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        local text: String = results.stringify();
        out.append(text.data);
        text.destroy();
        results.destroy();
        return String.new(out.toString());
    }

    # The errors as {"field":["message", ...]}. The caller destroys it.
    frame errorsJson(this: *Validator) ret String {
        return this.errors().toJson();
    }

    # ValidationException::summarize(): the first message, plus "(and N
    # more error(s))" for the rest.
    frame summary(this: *Validator) ret String {
        local bag: *MessageBag = this.errors();
        local total: int = bag.count();
        if (total == 0) {
            return this.translated("The given data was invalid.");
        }
        local out: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        out.append(bag.lists.getRef(0).messages.getRef(0).data);
        local rest: int = total - 1;
        if (rest > 0) {
            local key: string = "(and :count more errors)";
            if (rest == 1) {
                key = "(and :count more error)";
            }
            out.appendChar(' ');
            if ((this.translator != nullptr) && this.translator.has(key)) {
                local line: String = this.translator.choice(key, cast<long>(rest), cast<*Replacements>(nullptr));
                out.append(line.data);
                line.destroy();
            } else {
                local count: StringBuilder = StringBuilder.new(16);
                local countOwner: *StringBuilder = &count;
                defer countOwner.destroy();
                count.appendInt(rest);
                local line: String = replacedText(key, ":count", count.toString(), false);
                out.append(line.data);
                line.destroy();
            }
        }
        return String.new(out.toString());
    }

    # The 422 body Laravel renders for a ValidationException:
    # {"message":"...","errors":{...}}. The caller destroys the String.
    frame exceptionJson(this: *Validator) ret String {
        local message: String = this.summary();
        local messageOwner: *String = &message;
        defer messageOwner.destroy();
        local out: StringBuilder = StringBuilder.new(256);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        out.append("{\"message\":");
        JsonValue.quote(&out, message.data);
        out.append(",\"errors\":");
        this.errors().writeJson(&out);
        out.appendChar('}');
        return String.new(out.toString());
    }

    # Sends the exception JSON with status 422.
    frame sendErrors(this: *Validator, res: *Response) {
        local body: String = this.exceptionJson();
        local owner: *String = &body;
        defer owner.destroy();
        res.status(422).json(body.data);
    }
}

frame noPresenceVerifier(_query: *PresenceQuery) ret long {
    throw "Presence verifier has not been set.";
}

frame isTrimByte(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == '\x0B');
}

frame strcmpCaseless(left: string, right: string) ret bool {
    local i: int = 0;
    loop (true) {
        if (lowerAscii(left[i]) != lowerAscii(right[i])) {
            return false;
        }
        if (left[i] == 0) {
            return true;
        }
        i = i + 1;
    }
    return false;
}

frame setPair(pairs: *Array<TextPair>, key: string, value: string) {
    loop (local i: int = 0; i < pairs.len(); i = i + 1) {
        local pair: *TextPair = pairs.getRef(i);
        if (strcmp(pair.key.data, key) == 0) {
            pair.value.destroy();
            pair.value = String.new(value);
            return;
        }
    }
    pairs.push(TextPair { key: String.new(key), value: String.new(value) });
}

frame releasePairs(pairs: *Array<TextPair>) {
    loop (local i: int = 0; i < pairs.len(); i = i + 1) {
        local pair: *TextPair = pairs.getRef(i);
        pair.key.destroy();
        pair.value.destroy();
    }
    pairs.destroy();
}

# Splits a plain decimal ("-12.50") into an integer mantissa and its
# number of fraction digits; false for exponents or overflow.
frame decimalParts(text: string, mantissa: *long, scale: *int) ret bool {
    local at: int = 0;
    loop ((text[at] == ' ') || (text[at] == '\t') || (text[at] == '\n') || (text[at] == '\r')) {
        at = at + 1;
    }
    local negative: bool = false;
    if ((text[at] == '+') || (text[at] == '-')) {
        negative = text[at] == '-';
        at = at + 1;
    }
    local value: long = 0;
    local places: int = 0;
    local fraction: bool = false;
    local digits: int = 0;
    loop (text[at] != 0) {
        local ch: char = text[at];
        if (ch == '.') {
            if (fraction) {
                return false;
            }
            fraction = true;
            at = at + 1;
            continue;
        }
        if ((ch < '0') || (ch > '9')) {
            break;
        }
        if (value > 922337203685477579) {
            return false;
        }
        value = (value * 10) + cast<long>(ch - '0');
        digits = digits + 1;
        if (fraction) {
            places = places + 1;
        }
        at = at + 1;
    }
    loop ((text[at] == ' ') || (text[at] == '\t') || (text[at] == '\n') || (text[at] == '\r')) {
        at = at + 1;
    }
    if ((digits == 0) || (text[at] != 0)) {
        return false;
    }
    if (negative) {
        value = -value;
    }
    *mantissa = value;
    *scale = places;
    return true;
}
