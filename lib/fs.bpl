# Filesystem

export [FS];
export [File];
export [FileInfo];

import [String] from "std/string.bpl";
import [Array] from "std/array.bpl";
import [IOError] from "std/errors.bpl";
extern fopen(path: string, mode: string) ret *void;
extern fclose(file: *void) ret int;
extern __bpl_read_file(path: string, data: *string, length: *int) ret int;
extern __bpl_write_file(path: string, data: *void, length: long) ret int;
extern __bpl_file_write(file: *void, data: *void, length: long) ret int;
extern __bpl_file_read(file: *void, data: *void, length: int, count: *int) ret int;
extern __bpl_list_dir(path: string, names: **string, count: *int) ret int;
extern __bpl_free_dir_names(names: *string, count: int);
extern __bpl_fs_allocate_entries(count: int, width: long, data: **void) ret int;
extern strlen(s: string) ret long;
extern fgets(str: string, n: int, stream: *void) ret string;
extern mkdir(path: string, mode: int) ret int;
extern __bpl_mkdirp(path: string) ret int;
extern __bpl_path_exists(path: string) ret int;
extern __bpl_file_info(path: string, followLinks: int, size: *long, kind: *int) ret int;
extern __bpl_file_mode(path: string, mode: *int) ret int;
extern __bpl_set_file_mode(path: string, mode: int) ret int;
extern remove(path: string) ret int;
extern rename(oldPath: string, newPath: string) ret int;
extern fread(buffer: *void, size: long, count: long, stream: *void) ret long;
extern fwrite(buffer: *void, size: long, count: long, stream: *void) ret long;
extern ferror(stream: *void) ret int;
extern realpath(path: string, resolved: string) ret string;
extern free(ptr: *void);
extern strcmp(a: string, b: string) ret int;

# Metadata value with no owned resources. Size is the native st_size.
struct FileInfo {
    size: long,
    isFile: bool,
    isDir: bool,
    isSymlink: bool,
}

frame readFileInfo(path: string, followLinks: int) ret FileInfo {
    local size: long = 0;
    local kind: int = 0;
    local error: int = __bpl_file_info(path, followLinks, &size, &kind);
    if (error != 0) {
        throw IOError { code: error, message: "Cannot read file metadata" };
    }
    return FileInfo { size: size, isFile: kind == 1, isDir: kind == 2, isSymlink: kind == 3 };
}

struct File {
    handle: *void,
    frame open(path: string, mode: string) ret File {
        local f: File;
        f.handle = nullptr;
        if ((path == nullptr) || (mode == nullptr)) {
            return f;
        }
        f.handle = fopen(path, mode);
        return f;
    }

    # Closing consumes the handle even when buffered writes fail.
    frame close(this: *File) ret bool {
        if (this.handle == nullptr) {
            return true;
        }
        local result: int = fclose(this.handle);
        this.handle = nullptr;
        return result == 0;
    }

    frame write(this: *File, data: string) ret bool {
        if (data == nullptr) {
            return false;
        }
        return __bpl_file_write(this.handle, cast<*void>(data), cast<long>(strlen(data))) == 0;
    }

    frame writeBytes(this: *File, data: *u8, length: int) ret bool {
        return __bpl_file_write(this.handle, cast<*void>(data), cast<long>(length)) == 0;
    }

    # Read up to length bytes into caller-owned storage; zero indicates EOF
    # for positive length. Errors throw IOError; the buffer may be partly filled.
    frame readBytes(this: *File, data: *u8, length: int) ret int {
        local count: int = 0;
        local error: int = __bpl_file_read(this.handle, cast<*void>(data), length, &count);
        if (error != 0) {
            throw IOError { code: error, message: "Cannot read from file" };
        }
        return count;
    }

    frame readLine(this: *File, buf: string, max_len: int) ret bool {
        if ((this.handle == nullptr) || (buf == nullptr) || (max_len <= 1))
            return false;
        local res: string = fgets(buf, max_len, this.handle);
        return res != nullptr;
    }
}

struct FS {
    frame exists(path: string) ret bool {
        return __bpl_path_exists(path) != 0;
    }

    # Follow symlinks; throw IOError if metadata cannot be read.
    frame stat(path: string) ret FileInfo {
        return readFileInfo(path, 1);
    }

    # Inspect the final symlink itself using native lstat semantics.
    frame lstat(path: string) ret FileInfo {
        return readFileInfo(path, 0);
    }

    # The permission bits (0 to 07777, as 0o644 = 420) of `path`, following
    # symlinks. Throws IOError when they cannot be read.
    frame mode(path: string) ret int {
        local bits: int = 0;
        local error: int = __bpl_file_mode(path, &bits);
        if (error != 0) {
            throw IOError { code: error, message: "Cannot read file permissions" };
        }
        return bits;
    }

    # Sets the permission bits (0 to 07777) of `path`, as chmod. Returns
    # false when they cannot be changed.
    frame chmod(path: string, mode: int) ret bool {
        return __bpl_set_file_mode(path, mode) == 0;
    }

    frame writeFile(path: string, data: string) ret bool {
        if (data == nullptr) {
            return false;
        }
        return __bpl_write_file(path, cast<*void>(data), cast<long>(strlen(data))) == 0;
    }

    # Writes exactly length bytes, including embedded NULs. Checks close errors.
    frame writeBytes(path: string, data: *u8, length: int) ret bool {
        return __bpl_write_file(path, cast<*void>(data), cast<long>(length)) == 0;
    }

    # Caller owns the returned Array; destroy it after use.
    frame readBytes(path: string) ret Array<u8> {
        local buffer: string = nullptr;
        local length: int = 0;
        local error: int = __bpl_read_file(path, &buffer, &length);
        if (error != 0) {
            throw IOError { code: error, message: "Cannot read file" };
        }
        local result: Array<u8>;
        result.data = cast<*u8>(buffer);
        result.length = length;
        result.capacity = length;
        return result;
    }

    # Text retains the historical first-NUL termination behavior.
    frame readFile(path: string) ret String {
        local buffer: string = nullptr;
        local length: int = 0;
        local error: int = __bpl_read_file(path, &buffer, &length);
        if (error != 0) {
            throw IOError { code: error, message: "Cannot read file" };
        }
        local result: String;
        result.data = buffer;
        result.length = strlen(buffer);
        return result;
    }

    frame mkdir(path: string) ret bool {
        if (path == nullptr) {
            return false;
        }
        # 0777 octal = 511 decimal
        return mkdir(path, 511) == 0;
    }

    # Deletes a file or an empty directory. Returns false if it does not
    # exist, is a non-empty directory, or cannot be removed.
    frame remove(path: string) ret bool {
        if (path == nullptr) {
            return false;
        }
        return remove(path) == 0;
    }

    # Moves or renames `fromPath` to `toPath`, replacing an existing file
    # there.
    # Returns false on failure, for example across file systems.
    frame rename(fromPath: string, toPath: string) ret bool {
        if ((fromPath == nullptr) || (toPath == nullptr)) {
            return false;
        }
        return rename(fromPath, toPath) == 0;
    }

    # Appends `data` to the file at `path`, creating it if needed.
    frame appendFile(path: string, data: string) ret bool {
        if ((path == nullptr) || (data == nullptr)) {
            return false;
        }
        local file: *void = fopen(path, "ab");
        if (file == nullptr) {
            return false;
        }
        local length: long = strlen(data);
        local written: long = fwrite(cast<*void>(data), 1, length, file);
        local closed: bool = fclose(file) == 0;
        return (written == length) && closed;
    }

    # Copies the bytes of the file at `fromPath` to `toPath`, replacing it.
    # Returns false if either cannot be opened, if they are the same file, or
    # if reading or writing fails; `toPath` may then hold part of the data.
    frame copyFile(fromPath: string, toPath: string) ret bool {
        if ((fromPath == nullptr) || (toPath == nullptr)) {
            return false;
        }
        # Opening the destination truncates it, which would destroy a source
        # reached through the same path.
        local source: string = realpath(fromPath, nullptr);
        if (source == nullptr) {
            return false;
        }
        local target: string = realpath(toPath, nullptr);
        local same: bool = (target != nullptr) && (strcmp(source, target) == 0);
        free(cast<*void>(source));
        if (target != nullptr) {
            free(cast<*void>(target));
        }
        if (same) {
            return false;
        }
        local input: *void = fopen(fromPath, "rb");
        if (input == nullptr) {
            return false;
        }
        local output: *void = fopen(toPath, "wb");
        if (output == nullptr) {
            fclose(input);
            return false;
        }
        local buffer: u8[8192];
        local ok: bool = true;
        loop {
            local count: long = fread(cast<*void>(&buffer[0]), 1, 8192, input);
            if (count > 0) {
                if (fwrite(cast<*void>(&buffer[0]), 1, count, output) != count) {
                    ok = false;
                    break;
                }
            }
            if (count < 8192) {
                if (ferror(input) != 0) {
                    ok = false;
                }
                break;
            }
        }
        fclose(input);
        if (fclose(output) != 0) {
            ok = false;
        }
        return ok;
    }

    # Create missing path components, preserving roots and checking existing directories.
    frame mkdirp(path: string) ret bool {
        return __bpl_mkdirp(path) == 0;
    }

    frame listDir(path: string) ret Array<String> {
        local result: Array<String>;
        result.data = nullptr;
        result.length = 0;
        result.capacity = 0;
        try {
            result = FS.listDirChecked(path);
        } catch (error: IOError) {
            # Preserve the legacy empty-on-error result.
        }
        return result;
    }

    # Owned names excluding . and ..; failures throw without partial results.
    frame listDirChecked(path: string) ret Array<String> {
        local names: *string = nullptr;
        local count: int = 0;
        local error: int = __bpl_list_dir(path, &names, &count);
        if (error != 0) {
            throw IOError { code: error, message: "Cannot list directory" };
        }
        defer {
            __bpl_free_dir_names(names, count);
        }
        local storage: *void = nullptr;
        error = __bpl_fs_allocate_entries(count, cast<long>(sizeof<String>()), &storage);
        if (error != 0) {
            throw IOError { code: error, message: "Cannot allocate directory entries" };
        }
        local result: Array<String>;
        result.data = cast<*String>(storage);
        result.length = count;
        result.capacity = count;
        loop (local i: int = 0; i < count; i = i + 1) {
            local name: String;
            name.data = names[i];
            name.length = strlen(names[i]);
            result.data[i] = name;
            names[i] = nullptr;
        }
        return result;
    }
}
