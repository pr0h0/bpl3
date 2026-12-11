# Escapes in the text of an interpolated string match those of a string
# literal, plus \` and \$ (BUG-865). Character literals and comments inside
# ${...} may hold quotes, braces and backticks (BUG-864).
import [String] from "std/string.bpl";
import printf, strlen from "std/c.bpl";

frame kind(c: char) ret int {
    return match (c) {
        '"' => 1,
        '}' => 2,
        '{' => 3,
        '`' => 4,
        _ => 0,
    };
}

frame main() ret int {
    local text: String = `hex=\x41 unicode=\u0042 single=\' double=\" "plain" tab=\t| \` \${x} $x \q`;
    printf("%s\n", text.data);
    text.destroy();

    local bytes: String = `\xC3\xA9 ${1}`;
    printf("%s %d\n", bytes.data, cast<int>(strlen(bytes.data)));
    bytes.destroy();

    local kinds: String = `${kind('"')}${kind('}')}${kind('{')}${kind('`')}`;
    printf("%s\n", kinds.data);
    kinds.destroy();

    local lines: String = `first
second ${
        1 + # not the end: }`
        2}`;
    printf("%s\n", lines.data);
    lines.destroy();
    return 0;
}
