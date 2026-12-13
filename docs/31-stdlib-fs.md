# Standard Library: File System

`std/fs.bpl` exports `FS`, `File`, and `FileInfo`. These wrap C/POSIX file
operations on the native Linux/macOS runtime.

```bpl
import [FS], [File] from "std/fs.bpl";
```

## Available filesystem helpers

| Method                                                   | Current behavior                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `FS.exists(path: string) ret bool`                       | Checks native metadata without opening the file; follows symlinks                   |
| `FS.stat(path: string) ret FileInfo`                     | Checked metadata for the resolved target; follows symlinks                          |
| `FS.lstat(path: string) ret FileInfo`                    | Checked metadata using native `lstat`; can inspect a symlink itself                 |
| `FS.mode(path: string) ret int`                          | Permission bits (`0`–`07777`) of the resolved target; throws `IOError` on failure   |
| `FS.chmod(path: string, mode: int) ret bool`             | Sets the permission bits, as POSIX `chmod`; false on failure                        |
| `FS.writeFile(path: string, data: string) ret bool`      | Opens with `"wb"`, writes NUL-terminated text, then closes                          |
| `FS.readFile(path: string) ret String`                   | Reads a stream into an owned String; native failures throw `IOError`                |
| `FS.mkdir(path: string) ret bool`                        | Calls POSIX `mkdir(path, 511)`; false includes already-existing directories         |
| `FS.mkdirp(path: string) ret bool`                       | Creates missing directories; checks errors and existing directory types             |
| `FS.listDir(path: string) ret Array<String>`             | Owned entry names excluding `.` and `..`; empty array on failure                    |
| `FS.listDirChecked(path: string) ret Array<String>`      | Same names; throws `IOError` on open, read, close, size, or allocation failure      |
| `FS.appendFile(path: string, data: string) ret bool`     | Opens with `"ab"` (creating the file), appends the text, checks the write and close |
| `FS.copyFile(fromPath: string, toPath: string) ret bool` | Copies the bytes, replacing `toPath`; false for the same file or any I/O failure    |
| `FS.rename(fromPath: string, toPath: string) ret bool`   | C `rename`: moves within a file system, replacing an existing file                  |
| `FS.remove(path: string) ret bool`                       | C `remove`: deletes a file or an empty directory                                    |

There are no `isDir` or `fileSize` methods: inspect `FS.stat(path).isDir` and
`.size` for directory classification and native file size.

`copyFile` refuses to copy a file onto itself, even through a different path,
because opening the destination truncates it; it compares both paths with
`realpath`. A failed copy can leave part of the data at `toPath`. `rename` fails
across file systems; copy and remove instead. `remove` does not delete
directories that still contain entries. Null paths make all four return false.

`exists` checks metadata with POSIX `stat` without opening or reading the file.
It recognizes directories and special files, including named pipes without a
writer, and does not require read permission on the file itself. False can mean
missing, an inaccessible path component, a broken symlink, or another metadata
error. Success does not guarantee that a later open will succeed.

## File metadata

`FS.stat` and `FS.lstat` return a `FileInfo` value without opening the file or
allocating an owned resource. No `destroy` or `close` is needed for the result.
Native errors, null/empty paths, and sizes outside the supported nonnegative
signed 64-bit range throw `IOError` with a nonzero native error code.

| Field             | Meaning                                                                          |
| ----------------- | -------------------------------------------------------------------------------- |
| `size: long`      | Native `st_size`; regular-file logical length in bytes, including sparse regions |
| `isFile: bool`    | True for a regular file                                                          |
| `isDir: bool`     | True for a directory                                                             |
| `isSymlink: bool` | True for a symbolic link returned by `lstat`                                     |

Other kinds, such as FIFOs, sockets, and devices, have all three flags false.
Their size and directory sizes are platform metadata, not a count of bytes that
can necessarily be read. Even a regular procfs file can report size zero while
producing data, so do not use metadata size as an EOF test. The size field supports
files larger than the whole-file read limit; inspect it without loading file data.

`stat` follows symlinks and fails on dangling links or symlink loops. `lstat`
can inspect the final symlink even when its target is missing or loops; its size
is the stored target path's byte length. Parent components and trailing slashes
follow normal native path-resolution rules. These are observations at the time
of the call, not guarantees about later filesystem operations.

```bpl
import [FS], [FileInfo] from "std/fs.bpl";
import [IOError] from "std/errors.bpl";
import printf from "std/c.bpl";

frame main() ret int {
    try {
        local info: FileInfo = FS.stat(".");
        if (info.isDir) { printf("The current path is a directory\n"); }
    } catch (error: IOError) {
        printf("Metadata failed: %s (code %d)\n", error.message, error.code);
        return 1;
    }
    return 0;
}
```

## Reading, writing, and directories

`writeFile` checks writes and close, returning false on failure. This includes
buffered errors reported only when closing, but does not guarantee disk durability.
`readFile` checks allocation, size, read, and close results without requiring seeks.
Failures throw `IOError` with a nonzero native error code. Embedded NUL truncates
the text view, preserving the existing text API behavior.

`FS.readBytes(path) ret Array<u8>` preserves every byte, including NUL. Destroy the
returned Array after use. `FS.writeBytes(path, data: *u8, length: int) ret bool`
writes exactly the supplied byte count. Null data is accepted only for zero length;
negative lengths fail. Callers must supply a readable buffer of the stated length.
Whole-file reads are limited to 2,147,483,646 bytes to leave room for a terminator
within the stdlib's int-sized storage. Allocation failure may impose a lower limit.
Read failure frees the temporary buffer. Failed writes can leave a partial file.

Null paths make `exists`, `mkdir`, and writes return false; `listDir` returns an
empty array. Whole-file reads and `listDirChecked` throw `IOError` for null paths.

`mkdirp` preserves absolute roots and accepts relative paths, repeated separators,
and trailing slashes. It succeeds for existing directories (including symlinks to
directories), but rejects file collisions, null/empty paths, and native failures.
It creates with mode 0777 subject to the process umask. Components created before
a later failure remain in place. It follows normal filesystem path resolution,
including symlinks and `..`; it does not confine paths to a directory. This helper
uses the native Linux/macOS runtime; rebuild runtime support after updating it.

Both listing methods use the native platform's `dirent` layout. Entry order is
unspecified; hidden entries other than `.` and `..` are included. Names are owned
copies and remain valid after the directory closes. Destroy each returned String
before destroying the Array that stores them.

Use `listDirChecked` when an empty directory must be distinguishable from a failed
listing. It throws `IOError` with a nonzero native error code and releases temporary
names and storage on failure. The legacy `listDir` catches these errors and returns
an empty array. Neither method returns a partial listing after a reported failure.
Listings are not atomic snapshots: concurrent directory changes follow the native
filesystem's enumeration behavior. Counts and name lengths must fit the stdlib's
int-sized storage, and available memory can impose a lower limit.

```bpl
import [FS] from "std/fs.bpl";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import [IOError] from "std/errors.bpl";
import printf from "std/c.bpl";

frame main() ret int {
    try {
        local names: Array<String> = FS.listDirChecked(".");
        defer {
            loop (local i: int = 0; i < names.length; i = i + 1) {
                names.data[i].destroy();
            }
            names.destroy();
        }
        loop (local i: int = 0; i < names.length; i = i + 1) {
            printf("%s\n", names.data[i].data);
        }
    } catch (error: IOError) {
        printf("Listing failed: %s (code %d)\n", error.message, error.code);
        return 1;
    }
    return 0;
}
```

## File handles

- `File.open(path, mode)` returns a `File`; inspect `handle != nullptr` for success.
  A null path or mode returns a closed handle.
- `file.write(data) ret bool` writes text; false indicates an invalid handle/data or write failure.
- `file.writeBytes(data: *u8, length: int) ret bool` writes binary data with the same buffer contract as `FS.writeBytes`.
- `file.readBytes(data: *u8, length: int) ret int` reads into caller-owned storage
  and returns the actual byte count. With a positive length, zero means EOF.
  It preserves embedded NULs, requires no seeking, and allocates no buffer.
  Invalid arguments, a closed handle, or native read failure throw `IOError`.
  A failure may consume input and partially modify the buffer. A zero-length
  request on an open handle succeeds without consuming input, including when
  data is null. Negative lengths and null data with positive lengths fail.
- `file.readLine(buf, max_len)` uses `fgets`, retains the newline when present,
  and returns false for EOF, read failure, or a closed handle. Provide a writable
  buffer with at least `max_len` bytes and a limit greater than one. Null buffers
  and smaller limits return false.
- `file.close() ret bool` closes and resets the handle, returning false on close
  failure. Closing an already closed handle succeeds. Always check close after
  writing: successful buffered writes can still fail when flushed.

Use `"r"` to read, `"w"` to create/truncate, and `"a"` to append. Binary modes
`"rb"`/`"wb"` are accepted by the underlying C library, but `File.write` still
uses NUL-terminated text. File values shallow-copy the handle; close each opened
handle once and do not use copies after closing it.

## Reading binary data in chunks

Provide a writable buffer with at least the requested number of bytes. Reads may
block until the requested count, EOF, or an error; this is buffered file I/O, not
a nonblocking socket API. Only the returned prefix is valid after a successful
short read. Unlike `FS.readBytes`, the method takes a buffer and returns a count,
so callers can process files larger than the whole-file read limit with bounded
memory. Close the File on every exit path, including exceptions.

```bpl
import [File] from "std/fs.bpl";
import printf from "std/c.bpl";

frame main() ret int {
    local file: File = File.open("input.bin", "rb");
    if (file.handle == nullptr) { return 1; }
    defer { file.close(); }
    local buffer: u8[4096];
    loop {
        local count: int = file.readBytes(&buffer[0], 4096);
        if (count == 0) { break; }
        printf("Read %d bytes\n", count);
    }
    return 0;
}
```

## Checked-open example

```bpl
import [FS], [File] from "std/fs.bpl";
import [String] from "std/string.bpl";
import [IOError] from "std/errors.bpl";
import printf from "std/c.bpl";

frame main() ret int {
    if (!FS.writeFile("notes.txt", "first line\n")) {
        return 1;
    }
    local file: File = File.open("notes.txt", "a");
    if (file.handle == nullptr) { return 2; }
    local written: bool = file.write("second line\n");
    local closed: bool = file.close();
    if (!written || !closed) { return 4; }
    try {
        local content: String = FS.readFile("notes.txt");
        printf("%s", content.toString());
        content.destroy();
    } catch (error: IOError) {
        printf("%s\n", error.message);
        return 3;
    }
    return 0;
}
```

The example leaves `notes.txt` in the working directory. Open success alone is
not a guarantee that all data reached persistent storage.

## Higher-level helpers (`std/files.bpl`)

`Files` adds native-only helpers on top of `FS`. Paths returned in Strings or
arrays are owned by the caller (`StringUtils.destroyAll(&paths)`).

| Function                                  | Behaviour                                                             |
| ----------------------------------------- | --------------------------------------------------------------------- |
| `isFile`, `isDir`, `isSymlink`            | Type checks; false when the path cannot be inspected                  |
| `fileSize(path)`                          | Size in bytes, or -1                                                  |
| `readLines(path)`                         | Lines split on LF, CRLF or CR; throws `IOError` when unreadable       |
| `writeLines(path, &lines)`, `touch(path)` | Write lines with `\n`; create an empty file if missing                |
| `walk(root)`, `walkFiles(root)`           | Depth-first, sorted, paths joined onto `root`; links are not followed |
| `copyTree(source, target)`                | Copies files and directories recursively                              |
| `removeAll(path)`                         | Removes a file, link or tree; true when nothing remains               |
| `tempFile(prefix)`, `tempDir(prefix)`     | Create in `$TMPDIR` or `/tmp` with a random suffix                    |
| `cwd()`, `chdir(path)`                    | Working directory                                                     |

## Buffered I/O (`std/bufio.bpl`)

`BufferedReader` (`open(path)`, `stdin()`, `fromFd(fd)`) reads lines of any
length with `readLine` (LF or CRLF removed; `None` at the end), bytes with
`readByte`/`peekByte`/`readBytes`, delimited chunks with `readUntil`, and the
remainder with `readAll`. `BufferedWriter` (`create`, `append`, `stdout`,
`stderr`, `fromFd`) collects `write`, `writeLine`, `writeByte`, `writeBytes`
and `writeLong` output in a 64 KiB buffer. `flush` writes it, and `close`
flushes, frees the buffer and closes files it opened; both return false after
a write error. Writers on stdout and stderr flush C stdio first, so their
output stays ordered with `printf`.

```bpl
import [BufferedWriter], [BufferedReader] from "std/bufio.bpl";
import [Files] from "std/files.bpl";
import [String] from "std/string.bpl";
import [Option] from "std/option.bpl";
extern printf(fmt: string, ...);

frame main() ret int {
    local path: String = Files.tempFile("bufio-");
    local writer: BufferedWriter = BufferedWriter.create(path.data);
    writer.writeLine("first");
    writer.writeLine("second");
    writer.close();
    local reader: BufferedReader = BufferedReader.open(path.data);
    loop {
        local line: Option<String> = reader.readLine();
        if (line.isNone()) {
            break;
        }
        local text: String = line.unwrap();
        printf("%s\n", text.cstr());
        text.destroy();
    }
    reader.close();
    Files.removeAll(path.data);
    path.destroy();
    return 0;
}
```
