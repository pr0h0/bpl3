import [Console] from "./console.bpl";
import configTextOr from "./config_store.bpl";
import [Environment] from "./environment.bpl";
import [Encrypter] from "../encryption.bpl";
import [Env] from "std/env.bpl";
import [FS] from "std/fs.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf, strcmp, strlen, strncmp from "std/c.bpl";

export [KeyCommands];

# Laravel's key:generate. The command borrows `base`, the project directory
# whose environment file it rewrites.
struct KeyCommands {
    base: string,

    frame new(base: string) ret KeyCommands {
        if ((base == nullptr) || (base[0] == 0)) {
            throw "Missing project directory";
        }
        return KeyCommands { base: base };
    }

    frame register(this: *KeyCommands, console: *Console) {
        console.register("key:generate", "Set the application key [--show] [--force]", this.generate);
    }

    # Generates a key for APP_CIPHER (default AES-256-CBC). --show prints it
    # without writing. Otherwise the line `APP_KEY=<current key>` in the
    # environment file becomes `APP_KEY=<new key>`, where the current key is
    # the APP_KEY the application booted with, exactly as Laravel's
    # replacement pattern matches it; the process environment is updated too.
    # Replacing an existing key in production needs --force. Exit codes: 0 on
    # success, 1 when the key cannot be set, 2 for usage errors.
    frame generate(this: *KeyCommands, argc: int, argv: *string) ret int {
        local show: bool = false;
        local force: bool = false;
        loop (local i: int = 0; i < argc; i = i + 1) {
            if (strcmp(argv[i], "--show") == 0) {
                show = true;
            } else if (strcmp(argv[i], "--force") == 0) {
                force = true;
            } else {
                printf("Usage: key:generate [--show] [--force]\n");
                return 2;
            }
        }
        local key: String = String.new("");
        try {
            key.destroy();
            key = Encrypter.generateKey(configTextOr("app.cipher", "APP_CIPHER", "AES-256-CBC"));
        } catch (message: string) {
            printf("%s\n", message);
            return 1;
        }
        local keyOwner: *String = &key;
        defer keyOwner.destroy();
        if (show) {
            printf("%s\n", key.toString());
            return 0;
        }
        local current: string = configTextOr("app.key", "APP_KEY", "");
        if ((current[0] != 0) && Environment.isProduction() && !force) {
            printf("APPLICATION IN PRODUCTION.\nCommand cancelled.\n");
            return 1;
        }
        local path: String = Environment.path(this.base);
        local pathOwner: *String = &path;
        defer pathOwner.destroy();
        local contents: String = String.new("");
        local readable: bool = true;
        try {
            contents.destroy();
            contents = FS.readFile(path.toString());
        } catch {
            readable = false;
        }
        local contentsOwner: *String = &contents;
        defer contentsOwner.destroy();
        local updated: StringBuilder = StringBuilder.new(contents.length + 64);
        local updatedOwner: *StringBuilder = &updated;
        defer updatedOwner.destroy();
        local replaced: bool = false;
        if (readable) {
            replaced = replaceKey(contents.toString(), current, key.toString(), &updated);
        }
        if (!replaced) {
            printf("Unable to set application key. No APP_KEY variable was found in the .env file.\n");
            return 1;
        }
        if (!FS.writeFile(path.toString(), updated.toString())) {
            printf("Cannot write %s\n", path.toString());
            return 1;
        }
        Env.set("APP_KEY", key.toString());
        printf("Application key set successfully.\n");
        return 0;
    }
}

# preg_replace('/^APP_KEY=<current>/m', 'APP_KEY=<key>', $text): every line
# that starts with `APP_KEY=<current>` has that prefix replaced and keeps
# the rest. Returns false when no line matches.
frame replaceKey(text: string, current: string, key: string, out: *StringBuilder) ret bool {
    local prefix: StringBuilder = StringBuilder.new(64);
    local prefixOwner: *StringBuilder = &prefix;
    defer prefixOwner.destroy();
    prefix.append("APP_KEY=");
    prefix.append(current);
    local needle: string = prefix.toString();
    local needleLength: long = strlen(needle);
    local replaced: bool = false;
    local i: int = 0;
    loop (text[i] != 0) {
        if (((i == 0) || (text[i - 1] == '\n')) && (strncmp(cast<string>(cast<*u8>(text) + i), needle, needleLength) == 0)) {
            out.append("APP_KEY=");
            out.append(key);
            i = i + cast<int>(needleLength);
            replaced = true;
        } else {
            out.appendChar(text[i]);
            i = i + 1;
        }
    }
    return replaced;
}
