# Laravel's Storage facade over local disks. Paths are normalized as
# Flysystem's WhitespacePathNormalizer does: backslashes become slashes,
# "." and empty segments drop, ".." pops a segment, and climbing above the
# disk root or using control characters throws.

import [Console] from "./src/console.bpl";
import configText, configTextOr from "./src/config_store.bpl";
import [App], [Request], [Response] from "bpl-express";
import [RouteGroup] from "./src/routes.bpl";
import [UrlGenerator] from "./url.bpl";
import [Array] from "std/array.bpl";
import [Map] from "std/map.bpl";
import [FS], [FileInfo] from "std/fs.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, printf, strcmp, strlen, strncmp from "std/c.bpl";

extern open(path: string, flags: int) ret int;
extern close(fd: int) ret int;
extern symlink(target: string, path: string) ret int;
extern unlink(path: string) ret int;
extern mkdir(path: string, mode: int) ret int;

# Flysystem's PortableVisibilityConverter permissions.
global FILE_PUBLIC: int = 420;
global FILE_PRIVATE: int = 384;
global DIRECTORY_PUBLIC: int = 493;
global DIRECTORY_PRIVATE: int = 448;
extern __bpl_file_modified(fd: int, seconds: *long) ret int;

export [Disk];
export [Storage];
export [StorageCommands];

frame validVisibility(visibility: string) ret bool {
    return (visibility != nullptr) && ((strcmp(visibility, "public") == 0) || (strcmp(visibility, "private") == 0));
}

# Creates every missing directory of `full` with `mode` (subject to the
# umask, as PHP's mkdir). False when a component is a file or cannot be
# created.
frame makeTree(full: string, mode: int) ret bool {
    local prefix: StringBuilder = StringBuilder.new(128);
    local owner: *StringBuilder = &prefix;
    defer owner.destroy();
    local i: int = 0;
    loop {
        local c: char = full[i];
        if (((c == '/') || (c == 0)) && (i > 0)) {
            local kind: int = kindOf(prefix.toString());
            if (kind == 0) {
                if ((mkdir(prefix.toString(), mode) != 0) && (kindOf(prefix.toString()) != 2)) {
                    return false;
                }
            } else if (kind == 1) {
                return false;
            }
        }
        if (c == 0) {
            break;
        }
        prefix.appendChar(c);
        i = i + 1;
    }
    return true;
}

frame storageFail(prefix: string, path: string, suffix: string) {
    local message: StringBuilder = StringBuilder.new(96);
    message.append(prefix);
    message.append(path);
    message.append(suffix);
    local text: String = String.new(message.toString());
    message.destroy();
    throw text.data;
}

# Symfony's HeaderUtils::quote: a token stays bare, anything else is quoted
# with backslash escapes.
frame appendHeaderValue(out: *StringBuilder, value: string) {
    local token: bool = value[0] != 0;
    loop (local i: int = 0; value[i] != 0; i = i + 1) {
        local c: char = value[i];
        local plain: bool = ((c >= 'a') && (c <= 'z')) || ((c >= 'A') && (c <= 'Z')) || ((c >= '0') && (c <= '9'));
        if (!plain) {
            local extra: string = "!#$%&'*.^_`|~-";
            plain = false;
            loop (local j: int = 0; extra[j] != 0; j = j + 1) {
                if (extra[j] == c) {
                    plain = true;
                }
            }
        }
        if (!plain) {
            token = false;
        }
    }
    if (token) {
        out.append(value);
        return;
    }
    out.appendChar('"');
    loop (local i: int = 0; value[i] != 0; i = i + 1) {
        if ((value[i] == '"') || (value[i] == '\\')) {
            out.appendChar('\\');
        }
        out.appendChar(value[i]);
    }
    out.appendChar('"');
}

# FilesystemAdapter::response's Content-Disposition (Symfony's
# makeDisposition): the ASCII fallback name without "%", plus filename*
# with the UTF-8 name when they differ. The fallback transliterates
# Latin-1 letters as Str::ascii does (é is e, ß is ss) and drops other
# non-ASCII characters.
frame contentDisposition(disposition: string, filename: string) ret String {
    local latin: string[64] = ["A", "A", "A", "A", "A", "A", "AE", "C", "E", "E", "E", "E", "I", "I", "I", "I", "D", "N", "O", "O", "O", "O", "O", "x", "O", "U", "U", "U", "U", "Y", "TH", "ss", "a", "a", "a", "a", "a", "a", "ae", "c", "e", "e", "e", "e", "i", "i", "i", "i", "d", "n", "o", "o", "o", "o", "o", "", "o", "u", "u", "u", "u", "y", "th", "y"];
    local fallback: StringBuilder = StringBuilder.new(64);
    local fallbackOwner: *StringBuilder = &fallback;
    defer fallbackOwner.destroy();
    loop (local i: int = 0; filename[i] != 0; i = i + 1) {
        local byte: int = cast<int>(cast<u8>(filename[i]));
        local next: int = cast<int>(cast<u8>(filename[i + 1]));
        if ((byte == 195) && (next >= 128) && (next < 192)) {
            fallback.append(latin[next - 128]);
            i = i + 1;
        } else if ((byte >= 32) && (byte < 127) && (filename[i] != '%')) {
            fallback.appendChar(filename[i]);
        }
    }
    local out: StringBuilder = StringBuilder.new(96);
    local outOwner: *StringBuilder = &out;
    defer outOwner.destroy();
    out.append(disposition);
    out.append("; filename=");
    appendHeaderValue(&out, fallback.toString());
    if (strcmp(fallback.toString(), filename) != 0) {
        local encoded: StringBuilder = StringBuilder.new(96);
        local encodedOwner: *StringBuilder = &encoded;
        defer encodedOwner.destroy();
        encoded.append("utf-8''");
        local digits: string = "0123456789ABCDEF";
        loop (local i: int = 0; filename[i] != 0; i = i + 1) {
            local c: char = filename[i];
            if (((c >= 'a') && (c <= 'z')) || ((c >= 'A') && (c <= 'Z')) || ((c >= '0') && (c <= '9')) || (c == '-') || (c == '.') || (c == '_') || (c == '~')) {
                encoded.appendChar(c);
            } else {
                local byte: int = cast<int>(cast<u8>(c));
                encoded.appendChar('%');
                encoded.appendChar(digits[byte >> 4]);
                encoded.appendChar(digits[byte & 15]);
            }
        }
        out.append("; filename*=");
        appendHeaderValue(&out, encoded.toString());
    }
    return String.new(out.toString());
}

# The last segment of a normalized path.
frame baseName(path: string) ret string {
    local start: int = 0;
    loop (local i: int = 0; path[i] != 0; i = i + 1) {
        if (path[i] == '/') {
            start = i + 1;
        }
    }
    return cast<string>(&path[start]);
}

# Flysystem's path normalization; the result is relative to the root.
frame normalizeStoragePath(path: string) ret String {
    if (path == nullptr) {
        throw "Path is required";
    }
    loop (local i: int = 0; path[i] != 0; i = i + 1) {
        local ch: int = cast<int>(cast<u8>(path[i]));
        if ((ch < 32) || (ch == 127)) {
            storageFail("Corrupted path detected: ", path, "");
        }
    }
    local parts: Array<String> = Array<String>.new(4);
    local partsOwner: *Array<String> = &parts;
    defer {
        loop (local k: int = 0; k < partsOwner.len(); k = k + 1) {
            partsOwner.getRef(k).destroy();
        }
        partsOwner.destroy();
    }
    local segment: StringBuilder = StringBuilder.new(32);
    local segmentOwner: *StringBuilder = &segment;
    defer segmentOwner.destroy();
    local i: int = 0;
    loop {
        local ch: char = path[i];
        if ((ch == 0) || (ch == '/') || (ch == '\\')) {
            local text: string = segment.toString();
            if ((segment.len() == 0) || (strcmp(text, ".") == 0)) {
                # skipped
            } else if (strcmp(text, "..") == 0) {
                if (parts.len() == 0) {
                    storageFail("Path traversal detected: ", path, "");
                }
                local last: String = parts.pop();
                last.destroy();
            } else {
                parts.push(String.new(text));
            }
            segment.clear();
            if (ch == 0) {
                break;
            }
        } else {
            segment.appendChar(ch);
        }
        i = i + 1;
    }
    local out: StringBuilder = StringBuilder.new(64);
    loop (local k: int = 0; k < parts.len(); k = k + 1) {
        if (k > 0) {
            out.appendChar('/');
        }
        out.append(parts.getRef(k).data);
    }
    local result: String = String.new(out.toString());
    out.destroy();
    return result;
}

frame kindOf(path: string) ret int {
    local kind: int = 0;
    try {
        local info: FileInfo = FS.lstat(path);
        if (info.isSymlink) {
            kind = 3;
        } else if (info.isDir) {
            kind = 2;
        } else if (info.isFile) {
            kind = 1;
        }
    } catch {
        kind = 0;
    }
    return kind;
}

frame removeTree(path: string) ret bool {
    if (kindOf(path) != 2) {
        return FS.remove(path);
    }
    local names: Array<String> = FS.listDir(path);
    local ok: bool = true;
    loop (local i: int = 0; i < names.len(); i = i + 1) {
        local child: StringBuilder = StringBuilder.new(64);
        child.append(path);
        child.appendChar('/');
        child.append(names.getRef(i).data);
        if (!removeTree(child.toString())) {
            ok = false;
        }
        child.destroy();
        names.getRef(i).destroy();
    }
    names.destroy();
    return FS.remove(path) && ok;
}

frame sortStrings(list: *Array<String>) {
    loop (local i: int = 1; i < list.len(); i = i + 1) {
        local k: int = i;
        loop ((k > 0) && (strcmp(list.getRef(k - 1).data, list.getRef(k).data) > 0)) {
            local swap: String = list.get(k);
            list.set(k, list.get(k - 1));
            list.set(k - 1, swap);
            k = k - 1;
        }
    }
}

# A local disk: files under `root`, with public URLs under `url` when set.
struct Disk {
    name: String,
    root: String,
    baseUrl: String,
    # The disk's `visibility` option ("" when unset: files keep the umask's
    # permissions) and `directory_visibility` ("" follows `visibility`,
    # else private), as config/filesystems.php.
    visibility: String,
    directoryVisibility: String,
    # The disk's `serve` option: Storage.serveFiles registers its
    # storage.<name> route, which temporaryUrl signs. `urls` is set then.
    serves: bool,
    urls: *UrlGenerator,

    frame create(name: string, root: string, url: string) ret Disk {
        if ((root == nullptr) || (root[0] == 0)) {
            throw "Disk root is required";
        }
        local trimmed: StringBuilder = StringBuilder.new(64);
        trimmed.append(root);
        local text: string = trimmed.toString();
        local length: int = trimmed.len();
        loop ((length > 1) && (text[length - 1] == '/')) {
            length = length - 1;
        }
        local rootText: StringBuilder = StringBuilder.new(64);
        loop (local i: int = 0; i < length; i = i + 1) {
            rootText.appendChar(text[i]);
        }
        trimmed.destroy();
        local disk: Disk = Disk { name: String.new(name), root: String.new(rootText.toString()), baseUrl: String.new(nullptr), visibility: String.new(""), directoryVisibility: String.new(""), serves: false, urls: nullptr };
        rootText.destroy();
        if ((url != nullptr) && (url[0] != 0)) {
            local base: StringBuilder = StringBuilder.new(64);
            base.append(url);
            local value: string = base.toString();
            local end: int = base.len();
            loop ((end > 0) && (value[end - 1] == '/')) {
                end = end - 1;
            }
            local cut: StringBuilder = StringBuilder.new(64);
            loop (local i: int = 0; i < end; i = i + 1) {
                cut.appendChar(value[i]);
            }
            disk.baseUrl.destroy();
            disk.baseUrl = String.new(cut.toString());
            cut.destroy();
            base.destroy();
        }
        return disk;
    }

    frame atRoot(root: string) ret Disk {
        return Disk.create("local", root, nullptr);
    }

    frame destroy(this: *Disk) {
        this.name.destroy();
        this.root.destroy();
        this.baseUrl.destroy();
        this.visibility.destroy();
        this.directoryVisibility.destroy();
    }

    # The disk's `visibility` option: files it writes get these
    # permissions (public 0644, private 0600), and so do new directories
    # unless `directory_visibility` is set (public 0755, private 0700).
    frame withVisibility(this: *Disk, visibility: string) ret *Disk {
        if (!validVisibility(visibility)) {
            throw "Invalid visibility";
        }
        this.visibility.destroy();
        this.visibility = String.new(visibility);
        return this;
    }

    # The disk's `serve` option (config/filesystems.php serves the local
    # disk): Storage.serveFiles exposes its files through signed URLs.
    frame serving(this: *Disk, enabled: bool) ret *Disk {
        this.serves = enabled;
        return this;
    }

    # The disk's `directory_visibility` option.
    frame withDirectoryVisibility(this: *Disk, visibility: string) ret *Disk {
        if (!validVisibility(visibility)) {
            throw "Invalid visibility";
        }
        this.directoryVisibility.destroy();
        this.directoryVisibility = String.new(visibility);
        return this;
    }

    # Permissions for new directories: directory_visibility, else
    # visibility, else private (0700), as FilesystemManager configures
    # Flysystem's local adapter.
    frame directoryMode(this: *Disk) ret int {
        local visibility: string = this.directoryVisibility.toString();
        if (this.directoryVisibility.length == 0) {
            visibility = this.visibility.toString();
        }
        if ((visibility != nullptr) && (strcmp(visibility, "public") == 0)) {
            return DIRECTORY_PUBLIC;
        }
        return DIRECTORY_PRIVATE;
    }

    # Storage::setVisibility(): "public" or "private" (0644/0600 for files,
    # 0755/0700 for directories). False when the path is missing or its
    # permissions cannot be changed.
    frame setVisibility(this: *Disk, path: string, visibility: string) ret bool {
        if (!validVisibility(visibility)) {
            throw "Invalid visibility";
        }
        local full: String = this.path(path);
        local owner: *String = &full;
        defer owner.destroy();
        local kind: int = kindOf(full.data);
        local publicMode: bool = strcmp(visibility, "public") == 0;
        if (kind == 1) {
            if (publicMode) {
                return FS.chmod(full.data, FILE_PUBLIC);
            }
            return FS.chmod(full.data, FILE_PRIVATE);
        }
        if (kind == 2) {
            if (publicMode) {
                return FS.chmod(full.data, DIRECTORY_PUBLIC);
            }
            return FS.chmod(full.data, DIRECTORY_PRIVATE);
        }
        return false;
    }

    # Storage::getVisibility(): "private" for 0600 files and 0700
    # directories, otherwise "public", as Flysystem's inverseForFile and
    # inverseForDirectory. Throws Flysystem's message when it is missing.
    frame getVisibility(this: *Disk, path: string) ret string {
        local full: String = this.path(path);
        local owner: *String = &full;
        defer owner.destroy();
        local kind: int = kindOf(full.data);
        if ((kind != 1) && (kind != 2)) {
            storageFail("Unable to retrieve the visibility for file at location: ", path, ".");
        }
        local mode: int = FS.mode(full.data) & 511;
        if (((kind == 1) && (mode == FILE_PRIVATE)) || ((kind == 2) && (mode == DIRECTORY_PRIVATE))) {
            return "private";
        }
        return "public";
    }

    frame getRoot(this: *Disk) ret string {
        return this.root.data;
    }

    # The absolute (root-joined) path of `path`, as Storage::path().
    frame path(this: *Disk, path: string) ret String {
        local relative: String = normalizeStoragePath(path);
        local out: StringBuilder = StringBuilder.new(128);
        out.append(this.root.data);
        if (relative.length > 0) {
            out.appendChar('/');
            out.append(relative.data);
        }
        relative.destroy();
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    frame ensureParent(this: *Disk, full: string) {
        local slash: int = -1;
        loop (local i: int = 0; full[i] != 0; i = i + 1) {
            if (full[i] == '/') {
                slash = i;
            }
        }
        if (slash <= 0) {
            return;
        }
        local folder: StringBuilder = StringBuilder.new(64);
        loop (local i: int = 0; i < slash; i = i + 1) {
            folder.appendChar(full[i]);
        }
        makeTree(folder.toString(), this.directoryMode());
        folder.destroy();
    }

    frame exists(this: *Disk, path: string) ret bool {
        local full: String = this.path(path);
        local found: bool = kindOf(full.data) != 0;
        full.destroy();
        return found;
    }

    frame missing(this: *Disk, path: string) ret bool {
        return !this.exists(path);
    }

    frame fileExists(this: *Disk, path: string) ret bool {
        local full: String = this.path(path);
        local found: bool = kindOf(full.data) == 1;
        full.destroy();
        return found;
    }

    frame directoryExists(this: *Disk, path: string) ret bool {
        local full: String = this.path(path);
        local found: bool = kindOf(full.data) == 2;
        full.destroy();
        return found;
    }

    # Writes `contents`, creating parent directories. Returns false when
    # the file cannot be written, as put() does.
    frame put(this: *Disk, path: string, contents: string) ret bool {
        if (contents == nullptr) {
            return false;
        }
        return this.putBytes(path, cast<*u8>(contents), cast<int>(strlen(contents)));
    }

    # Storage::put($path, $contents, 'public'|'private').
    frame putWithVisibility(this: *Disk, path: string, contents: string, visibility: string) ret bool {
        if (!validVisibility(visibility)) {
            throw "Invalid visibility";
        }
        return this.put(path, contents) && this.setVisibility(path, visibility);
    }

    # Writes the bytes; with the disk's visibility option set, the file
    # then gets its permissions.
    frame putBytes(this: *Disk, path: string, data: *u8, length: int) ret bool {
        local full: String = this.path(path);
        local owner: *String = &full;
        defer owner.destroy();
        if ((full.length == this.root.length) || (kindOf(full.data) == 2)) {
            return false;
        }
        this.ensureParent(full.data);
        if (!FS.writeBytes(full.data, data, length)) {
            return false;
        }
        if (this.visibility.length > 0) {
            return this.setVisibility(path, this.visibility.toString());
        }
        return true;
    }

    # The file's text, or a String with null data when it is missing, as
    # get() with the disk's `throw` option off.
    frame get(this: *Disk, path: string) ret String {
        local full: String = this.path(path);
        local owner: *String = &full;
        defer owner.destroy();
        if (kindOf(full.data) != 1) {
            return String.new(nullptr);
        }
        local bytes: Array<u8> = FS.readBytes(full.data);
        local text: StringBuilder = StringBuilder.new(bytes.len() + 1);
        loop (local i: int = 0; i < bytes.len(); i = i + 1) {
            text.appendChar(cast<char>(bytes.get(i)));
        }
        bytes.destroy();
        local result: String = String.new(text.toString());
        text.destroy();
        return result;
    }

    # The file's bytes; throws when it is missing.
    frame getBytes(this: *Disk, path: string) ret Array<u8> {
        local full: String = this.path(path);
        local owner: *String = &full;
        defer owner.destroy();
        if (kindOf(full.data) != 1) {
            storageFail("Unable to read file from location: ", path, ".");
        }
        return FS.readBytes(full.data);
    }

    # Laravel's append(): existing contents, the separator, then `data`.
    frame append(this: *Disk, path: string, data: string, separator: string) ret bool {
        local current: String = this.get(path);
        if (current.data == nullptr) {
            return this.put(path, data);
        }
        local out: StringBuilder = StringBuilder.new(current.length + 64);
        out.append(current.data);
        if (separator != nullptr) {
            out.append(separator);
        }
        out.append(data);
        current.destroy();
        local ok: bool = this.put(path, out.toString());
        out.destroy();
        return ok;
    }

    frame prepend(this: *Disk, path: string, data: string, separator: string) ret bool {
        local current: String = this.get(path);
        if (current.data == nullptr) {
            return this.put(path, data);
        }
        local out: StringBuilder = StringBuilder.new(current.length + 64);
        out.append(data);
        if (separator != nullptr) {
            out.append(separator);
        }
        out.append(current.data);
        current.destroy();
        local ok: bool = this.put(path, out.toString());
        out.destroy();
        return ok;
    }

    # Deletes a file; a missing file counts as deleted, as Flysystem's
    # local adapter does.
    frame delete(this: *Disk, path: string) ret bool {
        local full: String = this.path(path);
        local owner: *String = &full;
        defer owner.destroy();
        local kind: int = kindOf(full.data);
        if (kind == 0) {
            return true;
        }
        if (kind == 2) {
            return false;
        }
        return unlink(full.data) == 0;
    }

    frame copy(this: *Disk, fromPath: string, toPath: string) ret bool {
        local source: String = this.path(fromPath);
        local sourceOwner: *String = &source;
        defer sourceOwner.destroy();
        local target: String = this.path(toPath);
        local targetOwner: *String = &target;
        defer targetOwner.destroy();
        if ((kindOf(source.data) != 1) || (target.length == this.root.length)) {
            return false;
        }
        this.ensureParent(target.data);
        if (!FS.copyFile(source.data, target.data)) {
            return false;
        }
        # The copy keeps the source's visibility (Flysystem's
        # retain_visibility).
        return this.setVisibility(toPath, this.getVisibility(fromPath));
    }

    frame move(this: *Disk, fromPath: string, toPath: string) ret bool {
        local source: String = this.path(fromPath);
        local sourceOwner: *String = &source;
        defer sourceOwner.destroy();
        local target: String = this.path(toPath);
        local targetOwner: *String = &target;
        defer targetOwner.destroy();
        if ((kindOf(source.data) == 0) || (target.length == this.root.length) || (source.length == this.root.length)) {
            return false;
        }
        this.ensureParent(target.data);
        return FS.rename(source.data, target.data);
    }

    # The file size in bytes; throws Flysystem's message when it is missing.
    frame size(this: *Disk, path: string) ret long {
        local full: String = this.path(path);
        local owner: *String = &full;
        defer owner.destroy();
        if (kindOf(full.data) != 1) {
            storageFail("Unable to retrieve the file_size for file at location: ", path, ".");
        }
        local info: FileInfo = FS.stat(full.data);
        return info.size;
    }

    # The modification time as a Unix timestamp.
    frame lastModified(this: *Disk, path: string) ret long {
        local full: String = this.path(path);
        local owner: *String = &full;
        defer owner.destroy();
        local fd: int = -1;
        if (kindOf(full.data) != 0) {
            fd = open(full.data, 0);
        }
        if (fd < 0) {
            storageFail("Unable to retrieve the last_modified for file at location: ", path, ".");
        }
        local seconds: long = 0;
        local error: int = __bpl_file_modified(fd, &seconds);
        close(fd);
        if (error != 0) {
            storageFail("Unable to retrieve the last_modified for file at location: ", path, ".");
        }
        return seconds;
    }

    # The public URL: the disk's url, a slash, then the path. Without a url
    # it is "/storage/<path>" (with "/storage/public/" shortened to
    # "/storage/"), as FilesystemAdapter::getLocalUrl.
    frame url(this: *Disk, path: string) ret String {
        local relative: String = normalizeStoragePath(path);
        local out: StringBuilder = StringBuilder.new(128);
        if (this.baseUrl.data != nullptr) {
            out.append(this.baseUrl.data);
            out.appendChar('/');
            out.append(relative.data);
        } else if (strncmp(relative.data, "public/", 7) == 0) {
            out.append("/storage/");
            out.append(&relative.data[7]);
        } else {
            out.append("/storage/");
            out.append(relative.data);
        }
        relative.destroy();
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # Whether temporaryUrl works: the disk serves files and serveFiles has
    # registered its route.
    frame providesTemporaryUrls(this: *Disk) ret bool {
        return this.serves && (this.urls != nullptr);
    }

    # Storage::temporaryUrl($path, now()->addSeconds($seconds)) on a local
    # disk: a temporary signed storage.<disk> route, signed relative to the
    # root and returned absolute.
    frame temporaryUrl(this: *Disk, path: string, seconds: long) ret String {
        if (!this.providesTemporaryUrls()) {
            throw "This driver does not support creating temporary URLs.";
        }
        local relative: String = normalizeStoragePath(path);
        local relativeOwner: *String = &relative;
        defer relativeOwner.destroy();
        local route: StringBuilder = StringBuilder.new(32);
        local routeOwner: *StringBuilder = &route;
        defer routeOwner.destroy();
        route.append("storage.");
        route.append(this.name.data);
        local parameters: Map<string, string> = Map<string, string>.new();
        local parametersOwner: *Map<string, string> = &parameters;
        defer parametersOwner.destroy();
        parameters.set("path", relative.data);
        local signed: String = this.urls.temporarySignedRoute(route.toString(), seconds, &parameters, false);
        local signedOwner: *String = &signed;
        defer signedOwner.destroy();
        local out: StringBuilder = StringBuilder.new(160);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        out.append(this.urls.root.data);
        out.append(signed.data);
        return String.new(out.toString());
    }

    # Storage::response($path, $name): sends the file inline with its
    # Content-Type, Content-Length and Content-Disposition. `name` (or
    # null for the file's own name) is the client's file name.
    frame response(this: *Disk, res: *Response, path: string, name: string) {
        this.sendFile(res, path, name, "inline");
    }

    # Storage::download($path, $name): the file as an attachment.
    frame download(this: *Disk, res: *Response, path: string, name: string) {
        this.sendFile(res, path, name, "attachment");
    }

    frame sendFile(this: *Disk, res: *Response, path: string, name: string, disposition: string) {
        local relative: String = normalizeStoragePath(path);
        local relativeOwner: *String = &relative;
        defer relativeOwner.destroy();
        local bytes: Array<u8> = this.getBytes(path);
        local bytesOwner: *Array<u8> = &bytes;
        defer bytesOwner.destroy();
        local filename: string = name;
        if ((filename == nullptr) || (filename[0] == 0)) {
            filename = baseName(relative.data);
        }
        local header: String = contentDisposition(disposition, filename);
        local headerOwner: *String = &header;
        defer headerOwner.destroy();
        if (!res.headers.has("Content-Type")) {
            res.setHeader("Content-Type", App.mimeType(relative.data));
        }
        res.setHeader("Content-Disposition", header.data);
        res.sendBytes(cast<string>(bytes.data), cast<long>(bytes.len()));
    }

    # ServeFile: the storage.<disk> route. Private disks need a valid
    # relative signature (else 403, or 404 when APP_ENV is production);
    # missing files and path traversal are 404s. Responses are not cached
    # and carry a sandboxing Content-Security-Policy.
    frame serveFile(this: *Disk, req: *Request, res: *Response) {
        local publicDisk: bool = strcmp(this.visibility.toString(), "public") == 0;
        if (!publicDisk && ((this.urls == nullptr) || !this.urls.hasValidRelativeSignature(req))) {
            local production: bool = strcmp(configTextOr("app.env", "APP_ENV", "production"), "production") == 0;
            if (production) {
                res.status(404).html("Not Found");
            } else {
                res.status(403).html("Forbidden");
            }
            return;
        }
        local path: string = req.getParam("path").unwrapOr("");
        local relative: String = String.new(nullptr);
        try {
            relative = normalizeStoragePath(path);
        } catch (error: string) {
            free(cast<*void>(error));
            res.status(404).html("Not Found");
            return;
        }
        local relativeOwner: *String = &relative;
        defer relativeOwner.destroy();
        if ((relative.length == 0) || !this.fileExists(relative.data)) {
            res.status(404).html("Not Found");
            return;
        }
        # Symfony sorts the directives and adds "private".
        res.setHeader("Cache-Control", "max-age=0, must-revalidate, no-cache, no-store, private");
        res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        this.response(res, relative.data, nullptr);
    }

    frame makeDirectory(this: *Disk, path: string) ret bool {
        local full: String = this.path(path);
        local ok: bool = makeTree(full.data, this.directoryMode());
        full.destroy();
        return ok;
    }

    # Deletes a directory and everything in it; a missing one counts as
    # deleted. The root itself is kept.
    frame deleteDirectory(this: *Disk, path: string) ret bool {
        local full: String = this.path(path);
        local owner: *String = &full;
        defer owner.destroy();
        if (full.length == this.root.length) {
            return false;
        }
        local kind: int = kindOf(full.data);
        if (kind == 0) {
            return true;
        }
        if (kind != 2) {
            return false;
        }
        return removeTree(full.data);
    }

    # Paths relative to the root under `directory`: files (wantFiles) or
    # directories, recursively when `recursive`. Symbolic links are skipped.
    frame collect(this: *Disk, directory: string, recursive: bool, wantFiles: bool, out: *Array<String>) {
        local relative: String = normalizeStoragePath(directory);
        local owner: *String = &relative;
        defer owner.destroy();
        local full: String = this.path(directory);
        local fullOwner: *String = &full;
        defer fullOwner.destroy();
        if (kindOf(full.data) != 2) {
            return;
        }
        local names: Array<String> = FS.listDir(full.data);
        loop (local i: int = 0; i < names.len(); i = i + 1) {
            local child: StringBuilder = StringBuilder.new(64);
            if (relative.length > 0) {
                child.append(relative.data);
                child.appendChar('/');
            }
            child.append(names.getRef(i).data);
            local absolute: StringBuilder = StringBuilder.new(128);
            absolute.append(full.data);
            absolute.appendChar('/');
            absolute.append(names.getRef(i).data);
            local kind: int = kindOf(absolute.toString());
            if ((kind == 1) && wantFiles) {
                out.push(String.new(child.toString()));
            } else if ((kind == 2) && !wantFiles) {
                out.push(String.new(child.toString()));
            }
            if ((kind == 2) && recursive) {
                this.collect(child.toString(), true, wantFiles, out);
            }
            absolute.destroy();
            child.destroy();
            names.getRef(i).destroy();
        }
        names.destroy();
    }

    # Files in `directory`, sorted by path. Destroy each entry and the array.
    frame files(this: *Disk, directory: string, recursive: bool) ret Array<String> {
        local list: Array<String> = Array<String>.new(4);
        this.collect(directory, recursive, true, &list);
        sortStrings(&list);
        return list;
    }

    frame allFiles(this: *Disk, directory: string) ret Array<String> {
        return this.files(directory, true);
    }

    frame directories(this: *Disk, directory: string, recursive: bool) ret Array<String> {
        local list: Array<String> = Array<String>.new(4);
        this.collect(directory, recursive, false, &list);
        sortStrings(&list);
        return list;
    }

    frame allDirectories(this: *Disk, directory: string) ret Array<String> {
        return this.directories(directory, true);
    }

    frame countFiles(this: *Disk, directory: string, recursive: bool) ret int {
        local list: Array<String> = this.files(directory, recursive);
        local count: int = list.len();
        loop (local i: int = 0; i < list.len(); i = i + 1) {
            list.getRef(i).destroy();
        }
        list.destroy();
        return count;
    }

    # The assertions of a faked disk, with Laravel's messages.
    frame assertExists(this: *Disk, path: string) {
        if (!this.exists(path)) {
            storageFail("Unable to find a file or directory at path [", path, "].");
        }
    }

    frame assertExistsWith(this: *Disk, path: string, content: string) {
        this.assertExists(path);
        local actual: String = this.get(path);
        local actualText: string = actual.data;
        if (actualText == nullptr) {
            actualText = "";
        }
        if (strcmp(actualText, content) != 0) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("File or directory [");
            message.append(path);
            message.append("] was found, but content [");
            message.append(actualText);
            message.append("] does not match [");
            message.append(content);
            message.append("].");
            local text: String = String.new(message.toString());
            message.destroy();
            actual.destroy();
            throw text.data;
        }
        actual.destroy();
    }

    frame assertMissing(this: *Disk, path: string) {
        if (this.exists(path)) {
            storageFail("Found unexpected file or directory at path [", path, "].");
        }
    }

    frame assertCount(this: *Disk, path: string, count: int, recursive: bool) {
        local actual: int = this.countFiles(path, recursive);
        if (actual != count) {
            local message: StringBuilder = StringBuilder.new(96);
            message.append("Expected [");
            message.appendInt(count);
            message.append("] files at [");
            message.append(path);
            message.append("], but found [");
            message.appendInt(actual);
            message.append("].");
            local text: String = String.new(message.toString());
            message.destroy();
            throw text.data;
        }
    }

    frame assertDirectoryEmpty(this: *Disk, path: string) {
        if (this.countFiles(path, true) > 0) {
            storageFail("Directory [", path, "] is not empty.");
        }
    }
}

# The configured disks, as config/filesystems.php and the Storage facade.
struct Storage {
    base: String,
    disks: Array<*Disk>,
    fallback: String,

    # Laravel's default disks under `base` (the application root): "local"
    # at storage/app/private and "public" at storage/app/public, served
    # from APP_URL/storage. FILESYSTEM_DISK names the default disk.
    frame fromEnvironment(base: string) ret Storage {
        local storage: Storage = Storage.empty(base);
        local root: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &root;
        defer owner.destroy();
        storage.appendBase(&root, "storage/app/private");
        storage.addDisk("local", root.toString(), nullptr).serving(true);
        root.clear();
        storage.appendBase(&root, "storage/app/public");
        local url: StringBuilder = StringBuilder.new(64);
        local urlOwner: *StringBuilder = &url;
        defer urlOwner.destroy();
        url.append(configTextOr("app.url", "APP_URL", "http://localhost"));
        local text: string = url.toString();
        local end: int = url.len();
        loop ((end > 0) && (text[end - 1] == '/')) {
            end = end - 1;
        }
        local trimmed: StringBuilder = StringBuilder.new(64);
        loop (local i: int = 0; i < end; i = i + 1) {
            trimmed.appendChar(text[i]);
        }
        trimmed.append("/storage");
        storage.addDisk("public", root.toString(), trimmed.toString()).withVisibility("public");
        trimmed.destroy();
        local name: string = configText("filesystems.default", "FILESYSTEM_DISK");
        if ((name != nullptr) && (name[0] != 0)) {
            storage.fallback.destroy();
            storage.fallback = String.new(name);
        }
        return storage;
    }

    # No disks; add them with addDisk.
    frame empty(base: string) ret Storage {
        local root: string = base;
        if ((root == nullptr) || (root[0] == 0)) {
            root = ".";
        }
        return Storage { base: String.new(root), disks: Array<*Disk>.new(2), fallback: String.new("local") };
    }

    frame destroy(this: *Storage) {
        loop (local i: int = 0; i < this.disks.len(); i = i + 1) {
            local disk: *Disk = this.disks.get(i);
            disk.destroy();
            free(cast<*void>(disk));
        }
        this.disks.destroy();
        this.base.destroy();
        this.fallback.destroy();
    }

    frame appendBase(this: *Storage, out: *StringBuilder, relative: string) {
        out.append(this.base.data);
        out.appendChar('/');
        out.append(relative);
    }

    frame find(this: *Storage, name: string) ret int {
        loop (local i: int = 0; i < this.disks.len(); i = i + 1) {
            if (strcmp(this.disks.get(i).name.data, name) == 0) {
                return i;
            }
        }
        return -1;
    }

    # Adds or replaces a local disk; `url` may be null.
    frame addDisk(this: *Storage, name: string, root: string, url: string) ret *Disk {
        if ((name == nullptr) || (name[0] == 0)) {
            throw "Disk name is required";
        }
        local disk: *Disk = cast<*Disk>(malloc(sizeof(Disk)));
        if (disk == nullptr) {
            throw "Out of memory";
        }
        try {
            disk[0] = Disk.create(name, root, url);
        } catch (error: string) {
            free(cast<*void>(disk));
            throw error;
        }
        local index: int = this.find(name);
        if (index >= 0) {
            local old: *Disk = this.disks.get(index);
            old.destroy();
            free(cast<*void>(old));
            this.disks.set(index, disk);
        } else {
            this.disks.push(disk);
        }
        return disk;
    }

    # The named disk; unknown names throw Laravel's message. Pointers stay
    # valid until the disk is replaced or the storage destroyed.
    frame disk(this: *Storage, name: string) ret *Disk {
        local index: int = this.find(name);
        if (index < 0) {
            storageFail("Disk [", name, "] does not have a configured driver.");
        }
        return this.disks.get(index);
    }

    # The default disk (FILESYSTEM_DISK, else "local").
    frame defaultDisk(this: *Storage) ret *Disk {
        return this.disk(this.fallback.data);
    }

    # Storage::fake(name): replaces the disk with an emptied directory at
    # storage/framework/testing/disks/<name>, keeping its URL.
    frame fake(this: *Storage, name: string) ret *Disk {
        local segment: String = normalizeStoragePath(name);
        local segmentOwner: *String = &segment;
        defer segmentOwner.destroy();
        if ((segment.length == 0) || (strcmp(segment.data, name) != 0)) {
            throw "Invalid disk name";
        }
        local root: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &root;
        defer owner.destroy();
        this.appendBase(&root, "storage/framework/testing/disks/");
        root.append(name);
        removeTree(root.toString());
        FS.mkdirp(root.toString());
        local url: String = String.new(nullptr);
        local visibility: String = String.new("");
        local directoryVisibility: String = String.new("");
        local serves: bool = false;
        local urls: *UrlGenerator = nullptr;
        local index: int = this.find(name);
        if (index >= 0) {
            local current: *Disk = this.disks.get(index);
            serves = current.serves;
            urls = current.urls;
            url.destroy();
            url = String.new(current.baseUrl.data);
            visibility.assign(current.visibility.toString());
            directoryVisibility.assign(current.directoryVisibility.toString());
        }
        local disk: *Disk = this.addDisk(name, root.toString(), url.data);
        # The fake keeps the disk's visibility options.
        disk.visibility.destroy();
        disk.visibility = visibility;
        disk.directoryVisibility.destroy();
        disk.directoryVisibility = directoryVisibility;
        disk.serves = serves;
        disk.urls = urls;
        url.destroy();
        return disk;
    }

    # FilesystemServiceProvider::serveFiles: for each disk with `serve`, a
    # GET <path of its url, or /storage>/{path} route named
    # storage.<disk>, whose path parameter spans segments. `urls` signs and
    # checks the temporary URLs. The routes borrow the disks, so keep the
    # storage alive and do not replace a served disk afterwards.
    frame serveFiles(this: *Storage, routes: *RouteGroup, urls: *UrlGenerator) {
        loop (local i: int = 0; i < this.disks.len(); i = i + 1) {
            local disk: *Disk = this.disks.get(i);
            if (!disk.serves) {
                continue;
            }
            disk.urls = urls;
            local uri: StringBuilder = StringBuilder.new(64);
            local uriOwner: *StringBuilder = &uri;
            defer uriOwner.destroy();
            appendUrlPath(&uri, disk.baseUrl.data);
            uri.append("/{path}");
            local name: StringBuilder = StringBuilder.new(32);
            local nameOwner: *StringBuilder = &name;
            defer nameOwner.destroy();
            name.append("storage.");
            name.append(disk.name.data);
            routes.get(uri.toString(), name.toString(), disk.serveFile).where("path", ".*");
        }
    }
}

# The path of a disk URL without its trailing slash ("/storage" when the
# disk has no URL).
frame appendUrlPath(out: *StringBuilder, url: string) {
    if (url == nullptr) {
        out.append("/storage");
        return;
    }
    local start: int = 0;
    local scheme: int = -1;
    loop (local i: int = 0; (url[i] != 0) && (url[i] != '/'); i = i + 1) {
        if (url[i] == ':') {
            scheme = i;
        }
    }
    if ((scheme >= 0) && (url[scheme + 1] == '/') && (url[scheme + 2] == '/')) {
        start = scheme + 3;
        loop ((url[start] != 0) && (url[start] != '/')) {
            start = start + 1;
        }
    }
    local length: int = cast<int>(strlen(url));
    loop ((length > start) && (url[length - 1] == '/')) {
        length = length - 1;
    }
    loop (local i: int = start; i < length; i = i + 1) {
        out.appendChar(url[i]);
    }
}

# `storage:link` and `storage:unlink`: the public/storage symbolic link to
# storage/app/public.
struct StorageCommands {
    base: String,

    frame new(base: string) ret StorageCommands {
        return StorageCommands { base: String.new(base) };
    }

    frame destroy(this: *StorageCommands) {
        this.base.destroy();
    }

    frame register(this: *StorageCommands, console: *Console) {
        console.register("storage:link", "Create the symbolic links configured for the application [--force]", this.link);
        console.register("storage:unlink", "Delete existing symbolic links configured for the application", this.unlinkCommand);
    }

    frame joined(this: *StorageCommands, out: *StringBuilder, relative: string) {
        out.append(this.base.data);
        out.appendChar('/');
        out.append(relative);
    }

    frame link(this: *StorageCommands, argc: int, argv: *string) ret int {
        local force: bool = false;
        loop (local i: int = 0; i < argc; i = i + 1) {
            if (strcmp(argv[i], "--force") == 0) {
                force = true;
            } else {
                printf("Usage: storage:link [--force]\n");
                return 2;
            }
        }
        local linkPath: StringBuilder = StringBuilder.new(128);
        local linkOwner: *StringBuilder = &linkPath;
        defer linkOwner.destroy();
        this.joined(&linkPath, "public/storage");
        local target: StringBuilder = StringBuilder.new(128);
        local targetOwner: *StringBuilder = &target;
        defer targetOwner.destroy();
        this.joined(&target, "storage/app/public");
        local kind: int = kindOf(linkPath.toString());
        if (kind != 0) {
            if (!force || (kind == 2)) {
                printf("  ERROR  The [public/storage] link already exists.\n");
                return 0;
            }
            unlink(linkPath.toString());
        }
        FS.mkdirp(target.toString());
        local publicDir: StringBuilder = StringBuilder.new(128);
        this.joined(&publicDir, "public");
        FS.mkdirp(publicDir.toString());
        publicDir.destroy();
        # A relative target keeps the link valid when the project moves.
        if (symlink("../storage/app/public", linkPath.toString()) != 0) {
            printf("  ERROR  The [public/storage] link could not be created.\n");
            return 1;
        }
        printf("  INFO  The [public/storage] link has been connected to [storage/app/public].\n");
        return 0;
    }

    frame unlinkCommand(this: *StorageCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            printf("Usage: storage:unlink\n");
            return 2;
        }
        local linkPath: StringBuilder = StringBuilder.new(128);
        local linkOwner: *StringBuilder = &linkPath;
        defer linkOwner.destroy();
        this.joined(&linkPath, "public/storage");
        if (kindOf(linkPath.toString()) != 3) {
            return 0;
        }
        unlink(linkPath.toString());
        printf("  INFO  The [public/storage] link has been deleted.\n");
        return 0;
    }
}
