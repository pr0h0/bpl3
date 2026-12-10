# CSS inlining for HTML email, following tijsverkoyen/CssToInlineStyles
# (which Laravel's Markdown mail uses): the rules of the page's <style>
# tags and of an extra stylesheet are written into each matching element's
# style attribute.
#
# - CSS is cleaned up as the PHP library does: comments, @charset and
#   @media blocks are removed, `"` becomes `'` and whitespace collapses.
# - Specificity is counted with the library's patterns (ids; classes,
#   attributes and the listed pseudo-classes; element names after a
#   combinator), and rules apply in specificity order, then source order.
# - A later property replaces an earlier one unless only the earlier one
#   is !important. The element's own style declarations are kept and come
#   last.
# - Selectors: type, `*`, classes, ids, [attr] and [attr=value], :not()
#   of one simple selector, :first-child, :last-child, :only-child,
#   :first-of-type, :last-of-type and the descendant and child
#   combinators. Rules with other selectors are skipped, as Symfony's
#   CssSelector rejects them.
#
# The markup is kept as written: only style attributes change, where the
# PHP library re-serializes the whole document through DOMDocument.

import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strlen, strncmp from "std/c.bpl";

export [CssInliner];

struct CssProperty {
    name: String,
    value: String,
    important: bool,
    # Specificity as a*10000 + b*100 + c.
    specificity: int,
}

struct CssRule {
    selector: String,
    properties: Array<CssProperty>,
    specificity: int,
    order: int,
}

struct CssElement {
    name: String,
    parent: int,
    classes: String,
    id: String,
    # The attribute names and values, for [attr] selectors.
    attributes: Array<String>,
    # The style attribute's value span in the source, or -1.
    styleStart: int,
    styleEnd: int,
    # Where a new attribute goes: after the last attribute.
    insertAt: int,
    # The properties to inline, in order (owned copies).
    applied: Array<CssProperty>,
}

frame cssIsSpace(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == cast<char>(12));
}

frame cssIsWord(ch: char) ret bool {
    return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '_');
}

frame cssIsNameChar(ch: char) ret bool {
    return cssIsWord(ch) || (ch == '-') || ((cast<int>(ch) & 128) != 0);
}

frame cssLower(ch: char) ret char {
    if ((ch >= 'A') && (ch <= 'Z')) {
        return cast<char>(ch + 32);
    }
    return ch;
}

# Processor::doCleanup and RuleProcessor::cleanup: no comments, @charset
# or @media blocks, no line breaks, `"` as `'`, single spaces.
frame cssCleanup(out: *StringBuilder, css: string) {
    local stripped: StringBuilder = StringBuilder.new(256);
    local strippedOwner: *StringBuilder = &stripped;
    defer strippedOwner.destroy();
    local i: int = 0;
    loop (css[i] != 0) {
        if ((css[i] == '/') && (css[i + 1] == '*')) {
            i = i + 2;
            loop ((css[i] != 0) && !((css[i] == '*') && (css[i + 1] == '/'))) {
                i = i + 1;
            }
            if (css[i] != 0) {
                i = i + 2;
            }
            continue;
        }
        if ((css[i] == '@') && ((strncmp(&css[i], "@media", 6) == 0) || (strncmp(&css[i], "@charset", 8) == 0))) {
            if (strncmp(&css[i], "@charset", 8) == 0) {
                loop ((css[i] != 0) && (css[i] != ';')) {
                    i = i + 1;
                }
                if (css[i] != 0) {
                    i = i + 1;
                }
                continue;
            }
            loop ((css[i] != 0) && (css[i] != '{')) {
                i = i + 1;
            }
            local depth: int = 0;
            loop (css[i] != 0) {
                if (css[i] == '{') {
                    depth = depth + 1;
                } else if (css[i] == '}') {
                    depth = depth - 1;
                    if (depth == 0) {
                        i = i + 1;
                        break;
                    }
                }
                i = i + 1;
            }
            continue;
        }
        local ch: char = css[i];
        if ((ch == '\r') || (ch == '\n')) {
            i = i + 1;
            continue;
        }
        if (ch == '\t') {
            ch = ' ';
        } else if (ch == '"') {
            ch = '\'';
        }
        stripped.appendChar(ch);
        i = i + 1;
    }
    local text: string = stripped.toString();
    local start: int = 0;
    loop (cssIsSpace(text[start])) {
        start = start + 1;
    }
    local end: int = cast<int>(strlen(text));
    loop ((end > start) && cssIsSpace(text[end - 1])) {
        end = end - 1;
    }
    # preg_replace('/\s\s+/', ' '): runs of two or more become one space.
    local k: int = start;
    loop (k < end) {
        if (cssIsSpace(text[k])) {
            local run: int = k;
            loop ((run < end) && cssIsSpace(text[run])) {
                run = run + 1;
            }
            if ((run - k) >= 2) {
                out.appendChar(' ');
            } else {
                out.appendChar(text[k]);
            }
            k = run;
            continue;
        }
        out.appendChar(text[k]);
        k = k + 1;
    }
}

frame cssTrimmed(text: string, start: int, end: int) ret String {
    loop ((start < end) && cssIsSpace(text[start])) {
        start = start + 1;
    }
    loop ((end > start) && cssIsSpace(text[end - 1])) {
        end = end - 1;
    }
    local out: StringBuilder = StringBuilder.new((end - start) + 1);
    loop (local i: int = start; i < end; i = i + 1) {
        out.appendChar(text[i]);
    }
    local result: String = String.new(out.toString());
    out.destroy();
    return result;
}

# RuleProcessor::calculateSpecificityBasedOnASelector, with its patterns.
frame cssSpecificity(selector: string) ret int {
    local ids: int = 0;
    local classes: int = 0;
    local types: int = 0;
    local pseudo: string[24] = ["link", "visited", "active", "hover", "focus", "lang", "target", "enabled", "disabled", "checked", "indeterminate", "root", "nth-child", "nth-last-child", "nth-of-type", "nth-last-of-type", "first-child", "last-child", "first-of-type", "last-of-type", "only-child", "only-of-type", "empty", "contains"];
    local elements: string[5] = ["after", "before", "first-letter", "first-line", "selection"];
    local i: int = 0;
    loop (selector[i] != 0) {
        if (selector[i] == '#') {
            ids = ids + 1;
        }
        i = i + 1;
    }
    i = 0;
    loop (selector[i] != 0) {
        local ch: char = selector[i];
        if ((ch == '.') && cssIsWord(selector[i + 1])) {
            classes = classes + 1;
            i = i + 1;
            loop (cssIsWord(selector[i])) {
                i = i + 1;
            }
            continue;
        }
        if ((ch == '[') && cssIsWord(selector[i + 1])) {
            classes = classes + 1;
            i = i + 1;
            loop (cssIsWord(selector[i])) {
                i = i + 1;
            }
            continue;
        }
        if (ch == ':') {
            local matched: int = 0;
            loop (local k: int = 0; (k < 24) && (matched == 0); k = k + 1) {
                local word: string = pseudo[k];
                local length: int = cast<int>(strlen(word));
                local same: bool = true;
                loop (local j: int = 0; same && (j < length); j = j + 1) {
                    if (cssLower(selector[(i + 1) + j]) != word[j]) {
                        same = false;
                    }
                }
                if (same) {
                    matched = length;
                }
            }
            if (matched > 0) {
                classes = classes + 1;
                i = (i + 1) + matched;
                continue;
            }
        }
        i = i + 1;
    }
    # ((^|[\s\+\>\~]+)[\w]+ | \:{1,2}(after|before|...)), non-overlapping.
    i = 0;
    loop (selector[i] != 0) {
        local atStart: bool = i == 0;
        local j: int = i;
        loop ((selector[j] == ' ') || (selector[j] == '+') || (selector[j] == '>') || (selector[j] == '~') || (selector[j] == '\t')) {
            j = j + 1;
        }
        if ((atStart || (j > i)) && cssIsWord(selector[j])) {
            types = types + 1;
            loop (cssIsWord(selector[j])) {
                j = j + 1;
            }
            i = j;
            continue;
        }
        if (selector[i] == ':') {
            local colon: int = i + 1;
            if (selector[colon] == ':') {
                colon = colon + 1;
            }
            local found: int = 0;
            loop (local k: int = 0; (k < 5) && (found == 0); k = k + 1) {
                local word: string = elements[k];
                local length: int = cast<int>(strlen(word));
                local same: bool = true;
                loop (local m: int = 0; same && (m < length); m = m + 1) {
                    if (cssLower(selector[colon + m]) != word[m]) {
                        same = false;
                    }
                }
                if (same) {
                    found = length;
                }
            }
            if (found > 0) {
                types = types + 1;
                i = colon + found;
                continue;
            }
        }
        i = i + 1;
    }
    return (ids * 10000) + (classes * 100) + types;
}

# PropertyProcessor::splitIntoSeparateProperties and convertToObject:
# declarations split on `;` (a following `base64,` part rejoins), named
# and valued, without empty values.
frame cssProperties(declarations: string, specificity: int, into: *Array<CssProperty>) {
    local cleaned: StringBuilder = StringBuilder.new(64);
    local cleanedOwner: *StringBuilder = &cleaned;
    defer cleanedOwner.destroy();
    cssCleanup(&cleaned, declarations);
    local text: string = cleaned.toString();
    local pieces: Array<String> = Array<String>.new(8);
    local piecesOwner: *Array<String> = &pieces;
    defer {
        loop (local i: int = 0; i < piecesOwner.len(); i = i + 1) {
            piecesOwner.getRef(i).destroy();
        }
        piecesOwner.destroy();
    }
    local start: int = 0;
    loop (local i: int = 0; ; i = i + 1) {
        if ((text[i] == ';') || (text[i] == 0)) {
            pieces.push(cssTrimmed(text, start, i));
            start = i + 1;
            if (text[i] == 0) {
                break;
            }
        }
    }
    loop (local i: int = 0; i < pieces.len(); i = i + 1) {
        local piece: String = String.new(pieces.getRef(i).data);
        loop (((i + 1) < pieces.len()) && (strncmp(pieces.getRef(i + 1).data, "base64,", 7) == 0)) {
            local joined: StringBuilder = StringBuilder.new(64);
            joined.append(piece.data);
            joined.appendChar(';');
            joined.append(pieces.getRef(i + 1).data);
            piece.destroy();
            piece = String.new(joined.toString());
            joined.destroy();
            i = i + 1;
        }
        local colon: int = -1;
        loop (local k: int = 0; piece.data[k] != 0; k = k + 1) {
            if (piece.data[k] == ':') {
                colon = k;
                break;
            }
        }
        if (colon >= 0) {
            local name: String = cssTrimmed(piece.data, 0, colon);
            local value: String = cssTrimmed(piece.data, colon + 1, cast<int>(strlen(piece.data)));
            if (value.data[0] == 0) {
                name.destroy();
                value.destroy();
            } else {
                local important: bool = false;
                loop (local k: int = 0; value.data[k] != 0; k = k + 1) {
                    if (value.data[k] == '!') {
                        local word: string = "important";
                        local same: bool = true;
                        loop (local m: int = 0; same && (m < 9); m = m + 1) {
                            if (cssLower(value.data[(k + 1) + m]) != word[m]) {
                                same = false;
                            }
                        }
                        if (same) {
                            important = true;
                        }
                    }
                }
                into.push(CssProperty { name: name, value: value, important: important, specificity: specificity });
            }
        }
        piece.destroy();
    }
}

frame cssFreeProperties(list: *Array<CssProperty>) {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        list.getRef(i).name.destroy();
        list.getRef(i).value.destroy();
    }
    list.destroy();
}

frame cssCopyProperty(property: *CssProperty) ret CssProperty {
    return CssProperty { name: String.new(property.name.data), value: String.new(property.value.data), important: property.important, specificity: property.specificity };
}

# Processor::getRules: the rules of `css`, numbered from 1 in source
# order (each selector of a group shares its rule's number).
frame cssRules(css: string, rules: *Array<CssRule>) {
    local cleaned: StringBuilder = StringBuilder.new(256);
    local cleanedOwner: *StringBuilder = &cleaned;
    defer cleanedOwner.destroy();
    cssCleanup(&cleaned, css);
    local text: string = cleaned.toString();
    local order: int = 1;
    local start: int = 0;
    loop (local i: int = 0; ; i = i + 1) {
        if ((text[i] != '}') && (text[i] != 0)) {
            continue;
        }
        local brace: int = -1;
        loop (local k: int = start; k < i; k = k + 1) {
            if (text[k] == '{') {
                brace = k;
                break;
            }
        }
        if (brace >= 0) {
            local selectors: String = cssTrimmed(text, start, brace);
            local declarations: String = cssTrimmed(text, brace + 1, i);
            local pieceStart: int = 0;
            loop (local k: int = 0; ; k = k + 1) {
                if ((selectors.data[k] == ',') || (selectors.data[k] == 0)) {
                    local selector: String = cssTrimmed(selectors.data, pieceStart, k);
                    local specificity: int = cssSpecificity(selector.data);
                    local properties: Array<CssProperty> = Array<CssProperty>.new(4);
                    cssProperties(declarations.data, specificity, &properties);
                    rules.push(CssRule { selector: selector, properties: properties, specificity: specificity, order: order });
                    pieceStart = k + 1;
                    if (selectors.data[k] == 0) {
                        break;
                    }
                }
            }
            selectors.destroy();
            declarations.destroy();
        }
        order = order + 1;
        start = i + 1;
        if (text[i] == 0) {
            break;
        }
    }
}

frame cssIsVoid(name: string) ret bool {
    local names: string[14] = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"];
    loop (local i: int = 0; i < 14; i = i + 1) {
        if (strcmp(names[i], name) == 0) {
            return true;
        }
    }
    return false;
}

# The style text of every <style> element, for the inline rules.
frame cssStyleTags(html: string, out: *StringBuilder) {
    local i: int = 0;
    loop (html[i] != 0) {
        if ((html[i] == '<') && (cssLower(html[i + 1]) == 's') && (cssLower(html[i + 2]) == 't') && (cssLower(html[i + 3]) == 'y') && (cssLower(html[i + 4]) == 'l') && (cssLower(html[i + 5]) == 'e') && !cssIsNameChar(html[i + 6])) {
            loop ((html[i] != 0) && (html[i] != '>')) {
                i = i + 1;
            }
            if (html[i] == 0) {
                return;
            }
            i = i + 1;
            loop ((html[i] != 0) && !((html[i] == '<') && (html[i + 1] == '/') && (cssLower(html[i + 2]) == 's') && (cssLower(html[i + 3]) == 't'))) {
                out.appendChar(html[i]);
                i = i + 1;
            }
            out.appendChar('\n');
            continue;
        }
        i = i + 1;
    }
}

struct CssDocument {
    html: string,
    elements: Array<CssElement>,

    # Parses the elements of the page: names, parents, classes, ids,
    # attributes and the style attribute's position. Comments, doctypes
    # and the contents of script, style, textarea and title are skipped.
    frame parse(this: *CssDocument) {
        local html: string = this.html;
        local stack: Array<int> = Array<int>.new(16);
        local stackOwner: *Array<int> = &stack;
        defer stackOwner.destroy();
        local i: int = 0;
        loop (html[i] != 0) {
            if (html[i] != '<') {
                i = i + 1;
                continue;
            }
            if (strncmp(&html[i], "<!--", 4) == 0) {
                local end: int = i + 4;
                loop ((html[end] != 0) && (strncmp(&html[end], "-->", 3) != 0)) {
                    end = end + 1;
                }
                if (html[end] == 0) {
                    return;
                }
                i = end + 3;
                continue;
            }
            if ((html[i + 1] == '!') || (html[i + 1] == '?')) {
                loop ((html[i] != 0) && (html[i] != '>')) {
                    i = i + 1;
                }
                continue;
            }
            if (html[i + 1] == '/') {
                local k: int = i + 2;
                local name: StringBuilder = StringBuilder.new(16);
                loop (cssIsNameChar(html[k])) {
                    name.appendChar(cssLower(html[k]));
                    k = k + 1;
                }
                loop (local depth: int = stack.len() - 1; depth >= 0; depth = depth - 1) {
                    if (strcmp(this.elements.getRef(stack.get(depth)).name.data, name.toString()) == 0) {
                        loop (stack.len() > depth) {
                            stack.pop();
                        }
                        break;
                    }
                }
                name.destroy();
                loop ((html[k] != 0) && (html[k] != '>')) {
                    k = k + 1;
                }
                i = k;
                continue;
            }
            if (!(((html[i + 1] >= 'a') && (html[i + 1] <= 'z')) || ((html[i + 1] >= 'A') && (html[i + 1] <= 'Z')))) {
                i = i + 1;
                continue;
            }
            local k: int = i + 1;
            local name: StringBuilder = StringBuilder.new(16);
            loop (cssIsNameChar(html[k])) {
                name.appendChar(cssLower(html[k]));
                k = k + 1;
            }
            local parent: int = -1;
            if (stack.len() > 0) {
                parent = stack.get(stack.len() - 1);
            }
            local element: CssElement = CssElement { name: String.new(name.toString()), parent: parent, classes: String.new(""), id: String.new(""), attributes: Array<String>.new(4), styleStart: -1, styleEnd: -1, insertAt: k, applied: Array<CssProperty>.new(0) };
            name.destroy();
            local selfClosing: bool = false;
            loop {
                loop (cssIsSpace(html[k])) {
                    k = k + 1;
                }
                if ((html[k] == 0) || (html[k] == '>')) {
                    break;
                }
                if ((html[k] == '/') && (html[k + 1] == '>')) {
                    selfClosing = true;
                    break;
                }
                local attributeStart: int = k;
                loop ((html[k] != 0) && !cssIsSpace(html[k]) && (html[k] != '=') && (html[k] != '>') && !((html[k] == '/') && (html[k + 1] == '>'))) {
                    k = k + 1;
                }
                if (k == attributeStart) {
                    k = k + 1;
                    continue;
                }
                local attribute: StringBuilder = StringBuilder.new(16);
                loop (local m: int = attributeStart; m < k; m = m + 1) {
                    attribute.appendChar(cssLower(html[m]));
                }
                local valueStart: int = -1;
                local valueEnd: int = -1;
                local after: int = k;
                loop (cssIsSpace(html[after])) {
                    after = after + 1;
                }
                if (html[after] == '=') {
                    k = after + 1;
                    loop (cssIsSpace(html[k])) {
                        k = k + 1;
                    }
                    if ((html[k] == '"') || (html[k] == '\'')) {
                        local quote: char = html[k];
                        valueStart = k + 1;
                        k = k + 1;
                        loop ((html[k] != 0) && (html[k] != quote)) {
                            k = k + 1;
                        }
                        valueEnd = k;
                        if (html[k] != 0) {
                            k = k + 1;
                        }
                    } else {
                        valueStart = k;
                        loop ((html[k] != 0) && !cssIsSpace(html[k]) && (html[k] != '>')) {
                            k = k + 1;
                        }
                        valueEnd = k;
                    }
                }
                element.insertAt = k;
                local value: StringBuilder = StringBuilder.new(16);
                loop (local m: int = valueStart; (valueStart >= 0) && (m < valueEnd); m = m + 1) {
                    value.appendChar(html[m]);
                }
                if (strcmp(attribute.toString(), "class") == 0) {
                    element.classes.destroy();
                    element.classes = String.new(value.toString());
                } else if (strcmp(attribute.toString(), "id") == 0) {
                    element.id.destroy();
                    element.id = String.new(value.toString());
                } else if ((strcmp(attribute.toString(), "style") == 0) && (valueStart >= 0)) {
                    element.styleStart = valueStart;
                    element.styleEnd = valueEnd;
                }
                element.attributes.push(String.new(attribute.toString()));
                element.attributes.push(String.new(value.toString()));
                attribute.destroy();
                value.destroy();
            }
            local index: int = this.elements.len();
            local raw: bool = (strcmp(element.name.data, "script") == 0) || (strcmp(element.name.data, "style") == 0) || (strcmp(element.name.data, "textarea") == 0) || (strcmp(element.name.data, "title") == 0);
            local isVoid: bool = cssIsVoid(element.name.data);
            local closingName: String = String.new(element.name.data);
            this.elements.push(element);
            if (html[k] == 0) {
                closingName.destroy();
                return;
            }
            if (selfClosing) {
                k = k + 1;
            }
            i = k + 1;
            if (raw && !selfClosing) {
                local length: int = cast<int>(strlen(closingName.data));
                loop (html[i] != 0) {
                    if ((html[i] == '<') && (html[i + 1] == '/')) {
                        local same: bool = true;
                        loop (local m: int = 0; same && (m < length); m = m + 1) {
                            if (cssLower(html[(i + 2) + m]) != closingName.data[m]) {
                                same = false;
                            }
                        }
                        if (same) {
                            break;
                        }
                    }
                    i = i + 1;
                }
            } else if (!isVoid && !selfClosing) {
                stack.push(index);
            }
            closingName.destroy();
        }
    }

    frame hasClass(this: *CssDocument, index: int, name: string, length: int) ret bool {
        local classes: string = this.elements.getRef(index).classes.data;
        local i: int = 0;
        loop (classes[i] != 0) {
            loop (cssIsSpace(classes[i])) {
                i = i + 1;
            }
            local start: int = i;
            loop ((classes[i] != 0) && !cssIsSpace(classes[i])) {
                i = i + 1;
            }
            if (((i - start) == length) && (strncmp(&classes[start], name, cast<long>(length)) == 0)) {
                return true;
            }
        }
        return false;
    }

    frame attributeValue(this: *CssDocument, index: int, name: string) ret string {
        local attributes: *Array<String> = &this.elements.getRef(index).attributes;
        loop (local i: int = 0; (i + 1) < attributes.len(); i = i + 2) {
            if (strcmp(attributes.getRef(i).data, name) == 0) {
                return attributes.getRef(i + 1).data;
            }
        }
        return nullptr;
    }

    # Whether the element is the first or last (`last`) child, optionally
    # among siblings of its own type (`typed`).
    frame edgeChild(this: *CssDocument, index: int, last: bool, typed: bool) ret bool {
        local parent: int = this.elements.getRef(index).parent;
        local name: string = this.elements.getRef(index).name.data;
        if (last) {
            loop (local i: int = index + 1; i < this.elements.len(); i = i + 1) {
                if ((this.elements.getRef(i).parent == parent) && (!typed || (strcmp(this.elements.getRef(i).name.data, name) == 0))) {
                    return false;
                }
            }
            return true;
        }
        loop (local i: int = index - 1; i >= 0; i = i - 1) {
            if ((this.elements.getRef(i).parent == parent) && (!typed || (strcmp(this.elements.getRef(i).name.data, name) == 0))) {
                return false;
            }
        }
        return true;
    }

    # Whether element `index` matches the simple selectors of
    # selector[start..end). Returns -1 for an unsupported selector.
    frame matchesCompound(this: *CssDocument, index: int, selector: string, start: int, end: int) ret int {
        local i: int = start;
        local name: string = this.elements.getRef(index).name.data;
        local matched: bool = true;
        if (selector[i] == '*') {
            i = i + 1;
        } else if (cssIsNameChar(selector[i])) {
            local typeStart: int = i;
            loop ((i < end) && cssIsNameChar(selector[i])) {
                i = i + 1;
            }
            local length: int = i - typeStart;
            local same: bool = (cast<int>(strlen(name)) == length);
            loop (local k: int = 0; same && (k < length); k = k + 1) {
                if (cssLower(selector[typeStart + k]) != name[k]) {
                    same = false;
                }
            }
            if (!same) {
                matched = false;
            }
        }
        local typed: bool = i > start;
        loop (i < end) {
            local ch: char = selector[i];
            if ((ch == '.') || (ch == '#')) {
                i = i + 1;
                local partStart: int = i;
                loop ((i < end) && cssIsNameChar(selector[i])) {
                    i = i + 1;
                }
                if (i == partStart) {
                    return -1;
                }
                if (ch == '.') {
                    if (!this.hasClass(index, &selector[partStart], i - partStart)) {
                        matched = false;
                    }
                } else {
                    local id: string = this.elements.getRef(index).id.data;
                    if ((cast<int>(strlen(id)) != (i - partStart)) || (strncmp(id, &selector[partStart], cast<long>(i - partStart)) != 0)) {
                        matched = false;
                    }
                }
                continue;
            }
            if (ch == '[') {
                local close: int = i + 1;
                loop ((close < end) && (selector[close] != ']')) {
                    close = close + 1;
                }
                if (close >= end) {
                    return -1;
                }
                local equals: int = -1;
                loop (local k: int = i + 1; k < close; k = k + 1) {
                    if (selector[k] == '=') {
                        equals = k;
                        break;
                    }
                }
                local nameEnd: int = close;
                if (equals >= 0) {
                    nameEnd = equals;
                    if ((selector[equals - 1] == '~') || (selector[equals - 1] == '|') || (selector[equals - 1] == '^') || (selector[equals - 1] == '$') || (selector[equals - 1] == '*')) {
                        return -1;
                    }
                }
                local attribute: String = cssTrimmed(selector, i + 1, nameEnd);
                loop (local k: int = 0; attribute.data[k] != 0; k = k + 1) {
                    attribute.data[k] = cssLower(attribute.data[k]);
                }
                local value: string = this.attributeValue(index, attribute.data);
                attribute.destroy();
                if (value == nullptr) {
                    matched = false;
                } else if (equals >= 0) {
                    local wanted: String = cssTrimmed(selector, equals + 1, close);
                    local text: string = wanted.data;
                    local length: int = cast<int>(strlen(text));
                    local offset: int = 0;
                    if ((length >= 2) && ((text[0] == '\'') || (text[0] == '"')) && (text[length - 1] == text[0])) {
                        offset = 1;
                        length = length - 2;
                    }
                    if ((cast<int>(strlen(value)) != length) || (strncmp(value, &text[offset], cast<long>(length)) != 0)) {
                        matched = false;
                    }
                    wanted.destroy();
                }
                i = close + 1;
                continue;
            }
            if (ch == ':') {
                if (selector[i + 1] == ':') {
                    return -1;
                }
                local pseudoStart: int = i + 1;
                local k: int = pseudoStart;
                loop ((k < end) && cssIsNameChar(selector[k])) {
                    k = k + 1;
                }
                local length: int = k - pseudoStart;
                if ((length == 3) && (strncmp(&selector[pseudoStart], "not", 3) == 0) && (selector[k] == '(')) {
                    local close: int = k + 1;
                    loop ((close < end) && (selector[close] != ')')) {
                        close = close + 1;
                    }
                    if (close >= end) {
                        return -1;
                    }
                    local inner: int = this.matchesCompound(index, selector, k + 1, close);
                    if (inner < 0) {
                        return -1;
                    }
                    if (inner == 1) {
                        matched = false;
                    }
                    i = close + 1;
                    continue;
                }
                local word: String = cssTrimmed(selector, pseudoStart, k);
                local result: int = -1;
                local first: bool = strcmp(word.data, "first-child") == 0;
                local lastChild: bool = strcmp(word.data, "last-child") == 0;
                local only: bool = strcmp(word.data, "only-child") == 0;
                local firstType: bool = strcmp(word.data, "first-of-type") == 0;
                local lastType: bool = strcmp(word.data, "last-of-type") == 0;
                word.destroy();
                if (first || lastChild) {
                    result = cast<int>(this.edgeChild(index, lastChild, false));
                } else if (only) {
                    result = cast<int>(this.edgeChild(index, false, false) && this.edgeChild(index, true, false));
                } else if (firstType || lastType) {
                    # Symfony implements *-of-type only with an element name.
                    if (!typed) {
                        return -1;
                    }
                    result = cast<int>(this.edgeChild(index, lastType, true));
                }
                if (result < 0) {
                    return -1;
                }
                if (result == 0) {
                    matched = false;
                }
                i = k;
                continue;
            }
            return -1;
        }
        return cast<int>(matched);
    }

    # Whether element `index` matches the compounds of `selector` up to
    # compound `last` (compound bounds in `bounds`, combinators in
    # `combinators`). Returns -1 for an unsupported selector.
    frame matchesFrom(this: *CssDocument, index: int, selector: string, bounds: *Array<int>, combinators: *Array<char>, last: int) ret int {
        local own: int = this.matchesCompound(index, selector, bounds.get(last * 2), bounds.get((last * 2) + 1));
        if (own <= 0) {
            return own;
        }
        if (last == 0) {
            return 1;
        }
        local combinator: char = combinators.get(last - 1);
        local ancestor: int = this.elements.getRef(index).parent;
        if (combinator == '>') {
            if (ancestor < 0) {
                return 0;
            }
            return this.matchesFrom(ancestor, selector, bounds, combinators, last - 1);
        }
        loop (ancestor >= 0) {
            local result: int = this.matchesFrom(ancestor, selector, bounds, combinators, last - 1);
            if (result != 0) {
                return result;
            }
            ancestor = this.elements.getRef(ancestor).parent;
        }
        return 0;
    }

    # Applies a rule's properties to the elements it matches, as
    # calculatePropertiesToBeApplied does.
    frame apply(this: *CssDocument, rule: *CssRule) {
        local selector: string = rule.selector.data;
        if (selector[0] == 0) {
            return;
        }
        local bounds: Array<int> = Array<int>.new(8);
        local boundsOwner: *Array<int> = &bounds;
        defer boundsOwner.destroy();
        local combinators: Array<char> = Array<char>.new(4);
        local combinatorsOwner: *Array<char> = &combinators;
        defer combinatorsOwner.destroy();
        local i: int = 0;
        loop (selector[i] != 0) {
            local start: int = i;
            local depth: int = 0;
            loop ((selector[i] != 0) && ((depth > 0) || (!cssIsSpace(selector[i]) && (selector[i] != '>') && (selector[i] != '+') && (selector[i] != '~')))) {
                if (selector[i] == '(') {
                    depth = depth + 1;
                } else if (selector[i] == ')') {
                    depth = depth - 1;
                }
                i = i + 1;
            }
            if (i == start) {
                return;
            }
            bounds.push(start);
            bounds.push(i);
            local combinator: char = ' ';
            loop (cssIsSpace(selector[i]) || (selector[i] == '>') || (selector[i] == '+') || (selector[i] == '~')) {
                if (!cssIsSpace(selector[i])) {
                    combinator = selector[i];
                }
                i = i + 1;
            }
            if (selector[i] != 0) {
                if ((combinator == '+') || (combinator == '~')) {
                    return;
                }
                combinators.push(combinator);
            }
        }
        local last: int = (bounds.len() / 2) - 1;
        loop (local e: int = 0; e < this.elements.len(); e = e + 1) {
            local result: int = this.matchesFrom(e, selector, &bounds, &combinators, last);
            if (result < 0) {
                return;
            }
            if (result == 0) {
                continue;
            }
            local applied: *Array<CssProperty> = &this.elements.getRef(e).applied;
            loop (local p: int = 0; p < rule.properties.len(); p = p + 1) {
                local property: *CssProperty = rule.properties.getRef(p);
                local existing: int = -1;
                loop (local k: int = 0; k < applied.len(); k = k + 1) {
                    if (strcmp(applied.getRef(k).name.data, property.name.data) == 0) {
                        existing = k;
                        break;
                    }
                }
                if (existing >= 0) {
                    local current: *CssProperty = applied.getRef(existing);
                    if (current.important && !property.important) {
                        continue;
                    }
                    local overrule: bool = !current.important && property.important;
                    if (!overrule) {
                        overrule = property.specificity >= current.specificity;
                    }
                    if (!overrule) {
                        continue;
                    }
                    current.name.destroy();
                    current.value.destroy();
                    applied.removeAt(existing);
                }
                applied.push(cssCopyProperty(property));
            }
        }
    }

    frame destroy(this: *CssDocument) {
        loop (local i: int = 0; i < this.elements.len(); i = i + 1) {
            local element: *CssElement = this.elements.getRef(i);
            element.name.destroy();
            element.classes.destroy();
            element.id.destroy();
            loop (local k: int = 0; k < element.attributes.len(); k = k + 1) {
                element.attributes.getRef(k).destroy();
            }
            element.attributes.destroy();
            cssFreeProperties(&element.applied);
        }
        this.elements.destroy();
    }
}

frame cssAppendAttribute(out: *StringBuilder, text: string) {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if (text[i] == '&') {
            out.append("&amp;");
        } else if (text[i] == '"') {
            out.append("&quot;");
        } else {
            out.appendChar(text[i]);
        }
    }
}

# CssToInlineStyles::convert($html, $css): the page with the rules of its
# <style> tags and of `css` inlined. Returns an owned String.
frame cssInline(html: string, css: string) ret String {
    local rules: Array<CssRule> = Array<CssRule>.new(32);
    local rulesOwner: *Array<CssRule> = &rules;
    defer {
        loop (local i: int = 0; i < rulesOwner.len(); i = i + 1) {
            rulesOwner.getRef(i).selector.destroy();
            cssFreeProperties(&rulesOwner.getRef(i).properties);
        }
        rulesOwner.destroy();
    }
    local tags: StringBuilder = StringBuilder.new(64);
    cssStyleTags(html, &tags);
    cssRules(tags.toString(), &rules);
    tags.destroy();
    if (css != nullptr) {
        cssRules(css, &rules);
    }
    # A stable insertion sort on (specificity, order), as usort keeps
    # equal elements in place.
    loop (local i: int = 1; i < rules.len(); i = i + 1) {
        local j: int = i;
        loop (j > 0) {
            local before: *CssRule = rules.getRef(j - 1);
            local after: *CssRule = rules.getRef(j);
            local greater: bool = (before.specificity > after.specificity) || ((before.specificity == after.specificity) && (before.order > after.order));
            if (!greater) {
                break;
            }
            local swap: CssRule = rules.get(j);
            rules.set(j, rules.get(j - 1));
            rules.set(j - 1, swap);
            j = j - 1;
        }
    }
    local document: CssDocument = CssDocument { html: html, elements: Array<CssElement>.new(64) };
    local documentOwner: *CssDocument = &document;
    defer documentOwner.destroy();
    document.parse();
    loop (local i: int = 0; i < rules.len(); i = i + 1) {
        document.apply(rules.getRef(i));
    }
    local out: StringBuilder = StringBuilder.new(cast<int>(strlen(html)) + 1024);
    local outOwner: *StringBuilder = &out;
    defer outOwner.destroy();
    local copied: int = 0;
    loop (local e: int = 0; e < document.elements.len(); e = e + 1) {
        local element: *CssElement = document.elements.getRef(e);
        if (element.applied.len() == 0) {
            continue;
        }
        local declared: Array<CssProperty> = Array<CssProperty>.new(4);
        local declaredOwner: *Array<CssProperty> = &declared;
        defer cssFreeProperties(declaredOwner);
        if (element.styleStart >= 0) {
            local styleText: String = cssTrimmed(html, element.styleStart, element.styleEnd);
            cssProperties(styleText.data, 0, &declared);
            styleText.destroy();
        }
        local style: StringBuilder = StringBuilder.new(128);
        local styleOwner: *StringBuilder = &style;
        defer styleOwner.destroy();
        loop (local k: int = 0; k < element.applied.len(); k = k + 1) {
            local property: *CssProperty = element.applied.getRef(k);
            local overridden: bool = false;
            loop (local m: int = 0; m < declared.len(); m = m + 1) {
                if (strcmp(declared.getRef(m).name.data, property.name.data) == 0) {
                    overridden = true;
                }
            }
            if (overridden) {
                continue;
            }
            if (style.len() > 0) {
                style.appendChar(' ');
            }
            style.append(property.name.data);
            style.append(": ");
            style.append(property.value.data);
            style.appendChar(';');
        }
        loop (local m: int = 0; m < declared.len(); m = m + 1) {
            if (style.len() > 0) {
                style.appendChar(' ');
            }
            style.append(declared.getRef(m).name.data);
            style.append(": ");
            style.append(declared.getRef(m).value.data);
            style.appendChar(';');
        }
        if (element.styleStart >= 0) {
            loop (copied < element.styleStart) {
                out.appendChar(html[copied]);
                copied = copied + 1;
            }
            cssAppendAttribute(&out, style.toString());
            copied = element.styleEnd;
        } else {
            loop (copied < element.insertAt) {
                out.appendChar(html[copied]);
                copied = copied + 1;
            }
            out.append(" style=\"");
            cssAppendAttribute(&out, style.toString());
            out.appendChar('"');
        }
    }
    out.append(&html[copied]);
    return String.new(out.toString());
}

struct CssInliner {
    # CssToInlineStyles::convert($html, $css): `html` with the rules of its
    # <style> tags and of `css` (which may be null) inlined. Returns an
    # owned String.
    frame inline(html: string, css: string) ret String {
        return cssInline(html, css);
    }
}
