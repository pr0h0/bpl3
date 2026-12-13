# Laravel's default English validation lines (lang/en/validation.php) and
# the Str helpers the validator formats rule and attribute names with.

import [StringBuilder] from "std/string_builder.bpl";
import strcmp from "std/c.bpl";

export defaultValidationMessage;
export appendStudly;
export appendSnake;
export appendUpper;
export appendUcfirst;

global VALIDATION_LINE_COUNT: int = 270;
global VALIDATION_LINES: string[270] = ["accepted", "The :attribute field must be accepted.", "accepted_if", "The :attribute field must be accepted when :other is :value.", "active_url", "The :attribute field must be a valid URL.", "after", "The :attribute field must be a date after :date.", "after_or_equal", "The :attribute field must be a date after or equal to :date.", "alpha", "The :attribute field must only contain letters.", "alpha_dash", "The :attribute field must only contain letters, numbers, dashes, and underscores.", "alpha_num", "The :attribute field must only contain letters and numbers.", "any_of", "The :attribute field is invalid.", "array", "The :attribute field must be an array.", "ascii", "The :attribute field must only contain single-byte alphanumeric characters and symbols.", "before", "The :attribute field must be a date before :date.", "before_or_equal", "The :attribute field must be a date before or equal to :date.", "between.array", "The :attribute field must have between :min and :max items.", "between.file", "The :attribute field must be between :min and :max kilobytes.", "between.numeric", "The :attribute field must be between :min and :max.", "between.string", "The :attribute field must be between :min and :max characters.", "boolean", "The :attribute field must be true or false.", "can", "The :attribute field contains an unauthorized value.", "confirmed", "The :attribute field confirmation does not match.", "contains", "The :attribute field is missing a required value.", "current_password", "The password is incorrect.", "date", "The :attribute field must be a valid date.", "date_equals", "The :attribute field must be a date equal to :date.", "date_format", "The :attribute field must match the format :format.", "decimal", "The :attribute field must have :decimal decimal places.", "declined", "The :attribute field must be declined.", "declined_if", "The :attribute field must be declined when :other is :value.", "different", "The :attribute field and :other must be different.", "digits", "The :attribute field must be :digits digits.", "digits_between", "The :attribute field must be between :min and :max digits.", "dimensions", "The :attribute field has invalid image dimensions.", "distinct", "The :attribute field has a duplicate value.", "doesnt_contain", "The :attribute field must not contain any of the following: :values.", "doesnt_end_with", "The :attribute field must not end with one of the following: :values.", "doesnt_start_with", "The :attribute field must not start with one of the following: :values.", "email", "The :attribute field must be a valid email address.", "encoding", "The :attribute field must be encoded in :encoding.", "ends_with", "The :attribute field must end with one of the following: :values.", "enum", "The selected :attribute is invalid.", "exists", "The selected :attribute is invalid.", "extensions", "The :attribute field must have one of the following extensions: :values.", "file", "The :attribute field must be a file.", "filled", "The :attribute field must have a value.", "gt.array", "The :attribute field must have more than :value items.", "gt.file", "The :attribute field must be greater than :value kilobytes.", "gt.numeric", "The :attribute field must be greater than :value.", "gt.string", "The :attribute field must be greater than :value characters.", "gte.array", "The :attribute field must have :value items or more.", "gte.file", "The :attribute field must be greater than or equal to :value kilobytes.", "gte.numeric", "The :attribute field must be greater than or equal to :value.", "gte.string", "The :attribute field must be greater than or equal to :value characters.", "hex_color", "The :attribute field must be a valid hexadecimal color.", "image", "The :attribute field must be an image.", "in", "The selected :attribute is invalid.", "in_array", "The :attribute field must exist in :other.", "in_array_keys", "The :attribute field must contain at least one of the following keys: :values.", "integer", "The :attribute field must be an integer.", "ip", "The :attribute field must be a valid IP address.", "ipv4", "The :attribute field must be a valid IPv4 address.", "ipv6", "The :attribute field must be a valid IPv6 address.", "json", "The :attribute field must be a valid JSON string.", "list", "The :attribute field must be a list.", "lowercase", "The :attribute field must be lowercase.", "lt.array", "The :attribute field must have less than :value items.", "lt.file", "The :attribute field must be less than :value kilobytes.", "lt.numeric", "The :attribute field must be less than :value.", "lt.string", "The :attribute field must be less than :value characters.", "lte.array", "The :attribute field must not have more than :value items.", "lte.file", "The :attribute field must be less than or equal to :value kilobytes.", "lte.numeric", "The :attribute field must be less than or equal to :value.", "lte.string", "The :attribute field must be less than or equal to :value characters.", "mac_address", "The :attribute field must be a valid MAC address.", "max.array", "The :attribute field must not have more than :max items.", "max.file", "The :attribute field must not be greater than :max kilobytes.", "max.numeric", "The :attribute field must not be greater than :max.", "max.string", "The :attribute field must not be greater than :max characters.", "max_digits", "The :attribute field must not have more than :max digits.", "mimes", "The :attribute field must be a file of type: :values.", "mimetypes", "The :attribute field must be a file of type: :values.", "min.array", "The :attribute field must have at least :min items.", "min.file", "The :attribute field must be at least :min kilobytes.", "min.numeric", "The :attribute field must be at least :min.", "min.string", "The :attribute field must be at least :min characters.", "min_digits", "The :attribute field must have at least :min digits.", "missing", "The :attribute field must be missing.", "missing_if", "The :attribute field must be missing when :other is :value.", "missing_unless", "The :attribute field must be missing unless :other is :value.", "missing_with", "The :attribute field must be missing when :values is present.", "missing_with_all", "The :attribute field must be missing when :values are present.", "multiple_of", "The :attribute field must be a multiple of :value.", "not_in", "The selected :attribute is invalid.", "not_regex", "The :attribute field format is invalid.", "numeric", "The :attribute field must be a number.", "password.letters", "The :attribute field must contain at least one letter.", "password.mixed", "The :attribute field must contain at least one uppercase and one lowercase letter.", "password.numbers", "The :attribute field must contain at least one number.", "password.symbols", "The :attribute field must contain at least one symbol.", "password.uncompromised", "The given :attribute has appeared in a data leak. Please choose a different :attribute.", "present", "The :attribute field must be present.", "present_if", "The :attribute field must be present when :other is :value.", "present_unless", "The :attribute field must be present unless :other is :value.", "present_with", "The :attribute field must be present when :values is present.", "present_with_all", "The :attribute field must be present when :values are present.", "prohibited", "The :attribute field is prohibited.", "prohibited_if", "The :attribute field is prohibited when :other is :value.", "prohibited_if_accepted", "The :attribute field is prohibited when :other is accepted.", "prohibited_if_declined", "The :attribute field is prohibited when :other is declined.", "prohibited_unless", "The :attribute field is prohibited unless :other is in :values.", "prohibits", "The :attribute field prohibits :other from being present.", "regex", "The :attribute field format is invalid.", "required", "The :attribute field is required.", "required_array_keys", "The :attribute field must contain entries for: :values.", "required_if", "The :attribute field is required when :other is :value.", "required_if_accepted", "The :attribute field is required when :other is accepted.", "required_if_declined", "The :attribute field is required when :other is declined.", "required_unless", "The :attribute field is required unless :other is in :values.", "required_with", "The :attribute field is required when :values is present.", "required_with_all", "The :attribute field is required when :values are present.", "required_without", "The :attribute field is required when :values is not present.", "required_without_all", "The :attribute field is required when none of :values are present.", "same", "The :attribute field must match :other.", "size.array", "The :attribute field must contain :size items.", "size.file", "The :attribute field must be :size kilobytes.", "size.numeric", "The :attribute field must be :size.", "size.string", "The :attribute field must be :size characters.", "starts_with", "The :attribute field must start with one of the following: :values.", "string", "The :attribute field must be a string.", "timezone", "The :attribute field must be a valid timezone.", "unique", "The :attribute has already been taken.", "uploaded", "The :attribute failed to upload.", "uppercase", "The :attribute field must be uppercase.", "url", "The :attribute field must be a valid URL.", "ulid", "The :attribute field must be a valid ULID.", "uuid", "The :attribute field must be a valid UUID."];

# The default line for `key` ("required", "max.string", ...), or nullptr.
frame defaultValidationMessage(key: string) ret string {
    loop (local i: int = 0; i < VALIDATION_LINE_COUNT; i = i + 2) {
        if (strcmp(VALIDATION_LINES[i], key) == 0) {
            return VALIDATION_LINES[i + 1];
        }
    }
    return nullptr;
}

frame isUpperAscii(ch: char) ret bool {
    return (ch >= 'A') && (ch <= 'Z');
}

frame isLowerAscii(ch: char) ret bool {
    return (ch >= 'a') && (ch <= 'z');
}

frame isWordSpace(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == '\x0B') || (ch == '\x0C');
}

# Str::studly(): "-" and "_" separate words, and each word's first letter
# is uppercased ("required_if" becomes "RequiredIf").
frame appendStudly(out: *StringBuilder, text: string) {
    local start: bool = true;
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if ((ch == '-') || (ch == '_') || (ch == ' ')) {
            start = true;
            continue;
        }
        if (start && isLowerAscii(ch)) {
            ch = ch - 32;
        }
        start = false;
        out.appendChar(ch);
    }
}

# Str::snake(): text that is not all lowercase letters has its words
# capitalised and joined, then an underscore inserted before each capital
# that follows another character, and the result lowercased.
frame appendSnake(out: *StringBuilder, text: string) {
    local lower: bool = text[0] != 0;
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if (!isLowerAscii(text[i])) {
            lower = false;
            break;
        }
    }
    if (lower) {
        out.append(text);
        return;
    }
    local joined: StringBuilder = StringBuilder.new(32);
    local owner: *StringBuilder = &joined;
    defer owner.destroy();
    local wordStart: bool = true;
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if (isWordSpace(ch)) {
            wordStart = true;
            continue;
        }
        if (wordStart && isLowerAscii(ch)) {
            ch = ch - 32;
        }
        wordStart = false;
        joined.appendChar(ch);
    }
    local word: string = joined.toString();
    loop (local i: int = 0; word[i] != 0; i = i + 1) {
        local ch: char = word[i];
        if ((i > 0) && isUpperAscii(ch)) {
            out.appendChar('_');
        }
        if (isUpperAscii(ch)) {
            ch = ch + 32;
        }
        out.appendChar(ch);
    }
}

# Str::upper() for ASCII and Latin-1 letters.
frame appendUpper(out: *StringBuilder, text: string) {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if (isLowerAscii(ch)) {
            ch = ch - 32;
        } else if ((cast<int>(cast<u8>(ch)) == 195) && (text[i + 1] != 0)) {
            local next: int = cast<int>(cast<u8>(text[i + 1]));
            out.appendChar(ch);
            if ((next >= 160) && (next <= 190) && (next != 183)) {
                next = next - 32;
            }
            out.appendChar(cast<char>(next));
            i = i + 1;
            continue;
        }
        out.appendChar(ch);
    }
}

# Str::ucfirst() for an ASCII first letter.
frame appendUcfirst(out: *StringBuilder, text: string) {
    if (isLowerAscii(text[0])) {
        out.appendChar(text[0] - 32);
        out.append(&text[1]);
        return;
    }
    out.append(text);
}
