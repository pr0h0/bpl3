# Laravel's cache repository over the database, array and file stores. The
# file store keeps Illuminate\Cache\FileStore's layout: each item in
# <directory>/<sha1[0:2]>/<sha1[2:4]>/<sha1 of key>, holding a 10-digit
# expiration timestamp followed by the serialized value. The others use
# Laravel's `cache` and `cache_locks` tables: the database store in the
# application's SQLite database, the array store in a private in-memory one,
# which gives the same per-process lifetime as Laravel's ArrayStore. Values
# are stored PHP-serialized (s:N:"..."; and i:N; for counters) like
# Illuminate\Cache\DatabaseStore, so a PHP application sharing the table
# reads them.

import [SQLite], [Statement] from "bpl-sqlite";
import configText, configTextOr from "./src/config_store.bpl";
import [Console] from "./src/console.bpl";
import [Array] from "std/array.bpl";
import [Entropy] from "std/entropy.bpl";
import [FS], [FileInfo] from "std/fs.bpl";
import [Sha1] from "std/sha1.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, printf, strlen, strncmp from "std/c.bpl";

extern time(out: *long) ret long;
extern usleep(microseconds: uint) ret int;
extern unlink(path: string) ret int;

export [Cache];
export [CacheLock];
export [TaggedCache];
export [CacheCommands];
export [RateLimiter];
export [Limit];

# FileStore's expiration for items kept forever.
global FILE_FOREVER: long = 9999999999;
# DatabaseStore::forever stores items for ten years.
global FOREVER_SECONDS: long = 315360000;
# DatabaseLock's default timeout for a lock without one: one day.
global LOCK_DEFAULT_SECONDS: long = 86400;

frame systemClock() ret long {
    return time(nullptr);
}

frame serializeString(value: string, out: *StringBuilder) {
    out.clear();
    out.append("s:");
    out.appendLong(strlen(value));
    out.append(":\"");
    out.append(value);
    out.append("\";");
}

frame serializeInteger(value: long, out: *StringBuilder) {
    out.clear();
    out.append("i:");
    out.appendLong(value);
    out.appendChar(';');
}

frame isDigit(ch: char) ret bool {
    return (ch >= '0') && (ch <= '9');
}

# The string a stored value represents: s:N:"..."; gives its text, i:N; and
# d:N; their digits, b:1;/b:0; "1" and "". Anything else (another PHP type)
# is returned as stored.
frame unserialize(stored: string) ret String {
    local length: long = strlen(stored);
    if ((length >= 4) && ((stored[0] == 'i') || (stored[0] == 'd') || (stored[0] == 'b')) && (stored[1] == ':') && (stored[length - cast<long>(1)] == ';')) {
        if (stored[0] == 'b') {
            if (stored[2] == '1') {
                return String.new("1");
            }
            return String.new("");
        }
        local whole: String = String.new(stored);
        local digits: String = whole.substring(2, cast<int>(length) - 3);
        whole.destroy();
        return digits;
    }
    if ((length >= 7) && (strncmp(stored, "s:", 2) == 0)) {
        local i: int = 2;
        local size: long = 0;
        loop (isDigit(stored[i]) && (i < 12)) {
            size = (size * cast<long>(10)) + cast<long>(cast<int>(stored[i]) - 48);
            i = i + 1;
        }
        local start: int = i + 2;
        if ((i > 2) && (stored[i] == ':') && (stored[i + 1] == '"') && (length == (cast<long>(start) + size + cast<long>(2))) && (stored[start + cast<int>(size)] == '"')) {
            local text: String = String.new(stored);
            local value: String = text.substring(start, cast<int>(size));
            text.destroy();
            return value;
        }
    }
    return String.new(stored);
}

# An integer from a stored value, as PHP's (int) cast reads its leading
# digits; non-numeric values count as 0.
frame storedInteger(stored: string) ret long {
    local value: String = unserialize(stored);
    defer value.destroy();
    local text: string = value.toString();
    local i: int = 0;
    loop ((text[i] == ' ') || (text[i] == '\t') || (text[i] == '\n')) {
        i = i + 1;
    }
    local negative: bool = false;
    if ((text[i] == '-') || (text[i] == '+')) {
        negative = text[i] == '-';
        i = i + 1;
    }
    local result: long = 0;
    loop (isDigit(text[i])) {
        result = (result * cast<long>(10)) + cast<long>(cast<int>(text[i]) - 48);
        i = i + 1;
    }
    if (negative) {
        return -result;
    }
    return result;
}

# Str::slug($value, '_') for ASCII names: letters and digits are kept
# (lowercased), every other run becomes one separator, trimmed at the ends.
frame appendSlug(out: *StringBuilder, value: string) {
    local pending: bool = false;
    local i: int = 0;
    loop (value[i] != 0) {
        local ch: char = value[i];
        if ((ch >= 'A') && (ch <= 'Z')) {
            ch = cast<char>(cast<int>(ch) + 32);
        }
        if (((ch >= 'a') && (ch <= 'z')) || isDigit(ch)) {
            if (pending && (out.len() > 0)) {
                out.appendChar('_');
            }
            pending = false;
            out.appendChar(ch);
        } else {
            pending = true;
        }
        i = i + 1;
    }
}

frame cachePathKind(path: string) ret int {
    local kind: int = 0;
    try {
        local info: FileInfo = FS.lstat(path);
        if (info.isDir && !info.isSymlink) {
            kind = 2;
        } else {
            kind = 1;
        }
    } catch {
        kind = 0;
    }
    return kind;
}

frame removeCacheTree(path: string) ret bool {
    if (cachePathKind(path) != 2) {
        return unlink(path) == 0;
    }
    local names: Array<String> = FS.listDir(path);
    local ok: bool = true;
    loop (local i: int = 0; i < names.len(); i = i + 1) {
        local child: StringBuilder = StringBuilder.new(96);
        child.append(path);
        child.appendChar('/');
        child.append(names.getRef(i).data);
        if (!removeCacheTree(child.toString())) {
            ok = false;
        }
        child.destroy();
        names.getRef(i).destroy();
    }
    names.destroy();
    return FS.remove(path) && ok;
}

struct Cache {
    db: *SQLite,
    owned: bool,
    prefix: String,
    clock: Func<long>(),
    directory: String,

    # Creates Laravel's cache tables when they do not exist, as the
    # create_cache_table migration does.
    frame install(db: *SQLite) {
        db.exec("CREATE TABLE IF NOT EXISTS \"cache\" (\"key\" varchar NOT NULL PRIMARY KEY, \"value\" text NOT NULL, \"expiration\" integer NOT NULL)");
        db.exec("CREATE INDEX IF NOT EXISTS \"cache_expiration_index\" ON \"cache\" (\"expiration\")");
        db.exec("CREATE TABLE IF NOT EXISTS \"cache_locks\" (\"key\" varchar NOT NULL PRIMARY KEY, \"owner\" varchar NOT NULL, \"expiration\" integer NOT NULL)");
        db.exec("CREATE INDEX IF NOT EXISTS \"cache_locks_expiration_index\" ON \"cache_locks\" (\"expiration\")");
    }

    # config('cache.prefix'): CACHE_PREFIX, else the snake slug of APP_NAME
    # (default "laravel") followed by "_cache_".
    frame defaultPrefix() ret String {
        local configured: string = configText("cache.prefix", "CACHE_PREFIX");
        if (configured != nullptr) {
            return String.new(configured);
        }
        local out: StringBuilder = StringBuilder.new(32);
        appendSlug(&out, configTextOr("app.name", "APP_NAME", "laravel"));
        out.append("_cache_");
        local prefix: String = String.new(out.toString());
        out.destroy();
        return prefix;
    }

    # The database store on `db`, which it borrows; the tables must exist
    # (run the cache migration or Cache.install). Keys are prefixed with
    # `prefix`.
    frame database(db: *SQLite, prefix: string) ret Cache {
        if ((db == nullptr) || (prefix == nullptr)) {
            throw "Invalid cache store";
        }
        return Cache { db: db, owned: false, prefix: String.new(prefix), clock: systemClock, directory: String.new(nullptr) };
    }

    # The array store: entries last as long as this repository.
    frame array() ret Cache {
        local db: *SQLite = cast<*SQLite>(malloc(cast<long>(sizeof(SQLite))));
        if (db == nullptr) {
            throw "Out of memory";
        }
        *db = SQLite.open(":memory:");
        Cache.install(db);
        return Cache { db: db, owned: true, prefix: String.new(""), clock: systemClock, directory: String.new(nullptr) };
    }

    # The file store under `directory`, such as storage/framework/cache/data
    # (config('cache.stores.file.path')). As FileStore, keys are not
    # prefixed; directories are created on first write.
    frame file(directory: string) ret Cache {
        if ((directory == nullptr) || (directory[0] == 0)) {
            throw "Invalid cache store";
        }
        return Cache { db: nullptr, owned: false, prefix: String.new(""), clock: systemClock, directory: String.new(directory) };
    }

    # The store CACHE_STORE names (database by default): "file" opens the
    # file store at storage/framework/cache/data under `base`, "array" the
    # array store; the database store uses `db` and the default prefix.
    frame fromEnvironment(db: *SQLite, base: string) ret Cache {
        local store: string = configTextOr("cache.default", "CACHE_STORE", "database");
        if (strncmp(store, "file", 5) == 0) {
            local path: StringBuilder = StringBuilder.new(64);
            if ((base != nullptr) && (base[0] != 0)) {
                path.append(base);
                path.appendChar('/');
            }
            path.append("storage/framework/cache/data");
            local cache: Cache = Cache.file(path.toString());
            path.destroy();
            return cache;
        }
        if (strncmp(store, "array", 6) == 0) {
            return Cache.array();
        }
        if (strncmp(store, "database", 9) != 0) {
            throw "Unsupported cache store: use database, file or array";
        }
        local prefix: String = Cache.defaultPrefix();
        local cache: Cache = Cache.database(db, prefix.toString());
        prefix.destroy();
        return cache;
    }

    frame isFile(this: *Cache) ret bool {
        return this.directory.data != nullptr;
    }

    # FileStore::path: two directory levels from the key's SHA-1.
    frame filePath(this: *Cache, name: string, out: *StringBuilder) {
        local hash: string = Sha1.hex(name);
        if (hash == nullptr) {
            throw "Out of memory";
        }
        out.clear();
        out.append(this.directory.data);
        out.appendChar('/');
        out.appendChar(hash[0]);
        out.appendChar(hash[1]);
        out.appendChar('/');
        out.appendChar(hash[2]);
        out.appendChar(hash[3]);
        out.appendChar('/');
        out.append(hash);
        free(cast<*void>(hash));
    }

    # The file's expiration and serialized value; an expired item is
    # deleted. Returns -1 when the item is missing or expired.
    frame fileRead(this: *Cache, name: string, value: *StringBuilder) ret long {
        local path: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &path;
        defer owner.destroy();
        this.filePath(name, &path);
        if (cachePathKind(path.toString()) != 1) {
            return -1;
        }
        local contents: String = FS.readFile(path.toString());
        local text: string = contents.data;
        local expire: long = 0;
        local valid: bool = contents.length >= 10;
        loop (local i: int = 0; valid && (i < 10); i = i + 1) {
            if (!isDigit(text[i])) {
                valid = false;
            } else {
                expire = (expire * cast<long>(10)) + cast<long>(cast<int>(text[i]) - 48);
            }
        }
        if (!valid || (this.now() >= expire)) {
            contents.destroy();
            unlink(path.toString());
            return -1;
        }
        value.clear();
        value.append(&text[10]);
        contents.destroy();
        return expire;
    }

    frame fileWriteAt(this: *Cache, name: string, serialized: string, expire: long) {
        local path: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &path;
        defer owner.destroy();
        this.filePath(name, &path);
        local folder: StringBuilder = StringBuilder.new(96);
        local text: string = path.toString();
        loop (local i: int = 0; i < (path.len() - 41); i = i + 1) {
            folder.appendChar(text[i]);
        }
        FS.mkdirp(folder.toString());
        folder.destroy();
        local body: StringBuilder = StringBuilder.new(cast<int>(strlen(serialized)) + 16);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        local digits: StringBuilder = StringBuilder.new(16);
        digits.appendLong(expire);
        loop (local i: int = digits.len(); i < 10; i = i + 1) {
            body.appendChar('0');
        }
        body.append(digits.toString());
        digits.destroy();
        body.append(serialized);
        if (!FS.writeFile(path.toString(), body.toString())) {
            throw "Unable to write the cache file";
        }
    }

    # FileStore::expiration: zero seconds (or past the 10-digit limit)
    # means forever.
    frame fileWrite(this: *Cache, name: string, serialized: string, seconds: long) {
        local expire: long = FILE_FOREVER;
        if (seconds > 0) {
            expire = this.now() + seconds;
            if (expire > FILE_FOREVER) {
                expire = FILE_FOREVER;
            }
        }
        this.fileWriteAt(name, serialized, expire);
    }

    frame fileForget(this: *Cache, name: string) ret bool {
        local path: StringBuilder = StringBuilder.new(96);
        local owner: *StringBuilder = &path;
        defer owner.destroy();
        this.filePath(name, &path);
        if (cachePathKind(path.toString()) != 1) {
            return false;
        }
        return unlink(path.toString()) == 0;
    }

    frame destroy(this: *Cache) {
        this.prefix.destroy();
        this.directory.destroy();
        if (this.owned) {
            this.db.close();
            free(cast<*void>(this.db));
            this.owned = false;
        }
        this.db = nullptr;
    }

    # Replaces the clock (Unix seconds), for tests that travel in time.
    frame useClock(this: *Cache, clock: Func<long>()) {
        this.clock = clock;
    }

    frame now(this: *Cache) ret long {
        return this.clock();
    }

    frame key(this: *Cache, key: string, out: *StringBuilder) {
        if ((key == nullptr) || (key[0] == 0)) {
            throw "Invalid cache key";
        }
        out.clear();
        out.append(this.prefix.toString());
        out.append(key);
    }

    # The stored (serialized) value of an unexpired item; an expired item
    # is deleted, as DatabaseStore::get does.
    frame stored(this: *Cache, key: string) ret Option<String> {
        local name: StringBuilder = StringBuilder.new(64);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        this.key(key, &name);
        if (this.isFile()) {
            local value: StringBuilder = StringBuilder.new(64);
            local found: bool = this.fileRead(name.toString(), &value) >= 0;
            local result: String = String.new(value.toString());
            value.destroy();
            if (!found) {
                result.destroy();
                return Option<String>.None;
            }
            return Option<String>.Some(result);
        }
        local row: Statement = this.db.prepare("SELECT value, expiration FROM cache WHERE key = ?");
        local rowOwner: *Statement = &row;
        defer rowOwner.close();
        row.bindText(1, name.toString());
        if (!row.step()) {
            return Option<String>.None;
        }
        if (row.integer(1) <= this.now()) {
            local drop: Statement = this.db.prepare("DELETE FROM cache WHERE key = ? AND expiration <= ?");
            local dropOwner: *Statement = &drop;
            defer dropOwner.close();
            drop.bindText(1, name.toString()).bindInt(2, this.now());
            drop.step();
            return Option<String>.None;
        }
        return Option<String>.Some(String.new(row.text(0)));
    }

    frame get(this: *Cache, key: string) ret Option<String> {
        local stored: Option<String> = this.stored(key);
        if (!stored.isSome()) {
            return Option<String>.None;
        }
        local raw: String = stored.unwrap();
        local value: String = unserialize(raw.toString());
        raw.destroy();
        return Option<String>.Some(value);
    }

    frame getOr(this: *Cache, key: string, fallback: string) ret String {
        local value: Option<String> = this.get(key);
        if (value.isSome()) {
            return value.unwrap();
        }
        return String.new(fallback);
    }

    frame has(this: *Cache, key: string) ret bool {
        local stored: Option<String> = this.stored(key);
        if (stored.isSome()) {
            local raw: String = stored.unwrap();
            raw.destroy();
            return true;
        }
        return false;
    }

    frame missing(this: *Cache, key: string) ret bool {
        return !this.has(key);
    }

    frame write(this: *Cache, key: string, serialized: string, seconds: long) {
        local name: StringBuilder = StringBuilder.new(64);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        this.key(key, &name);
        if (this.isFile()) {
            this.fileWrite(name.toString(), serialized, seconds);
            return;
        }
        local row: Statement = this.db.prepare("INSERT INTO cache (key, value, expiration) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, expiration = excluded.expiration");
        local rowOwner: *Statement = &row;
        defer rowOwner.close();
        row.bindText(1, name.toString()).bindText(2, serialized).bindInt(3, this.now() + seconds);
        row.step();
    }

    # Stores `value` for `seconds`. As in Laravel, a TTL of zero or less
    # removes the item instead.
    frame put(this: *Cache, key: string, value: string, seconds: long) ret bool {
        if (value == nullptr) {
            throw "Invalid cache value";
        }
        if (seconds <= 0) {
            return this.forget(key);
        }
        local serialized: StringBuilder = StringBuilder.new(cast<int>(strlen(value)) + 16);
        local owner: *StringBuilder = &serialized;
        defer owner.destroy();
        serializeString(value, &serialized);
        this.write(key, serialized.toString(), seconds);
        return true;
    }

    frame forever(this: *Cache, key: string, value: string) ret bool {
        return this.put(key, value, FOREVER_SECONDS);
    }

    # Stores the item only when it is missing (or expired). Returns whether
    # it was stored.
    frame add(this: *Cache, key: string, value: string, seconds: long) ret bool {
        if (value == nullptr) {
            throw "Invalid cache value";
        }
        local serialized: StringBuilder = StringBuilder.new(cast<int>(strlen(value)) + 16);
        local owner: *StringBuilder = &serialized;
        defer owner.destroy();
        serializeString(value, &serialized);
        return this.addSerialized(key, serialized.toString(), seconds);
    }

    # add() for an integer, stored as PHP's i:N; so increment() reads it.
    frame addInteger(this: *Cache, key: string, value: long, seconds: long) ret bool {
        local serialized: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &serialized;
        defer owner.destroy();
        serializeInteger(value, &serialized);
        return this.addSerialized(key, serialized.toString(), seconds);
    }

    # put() for an integer.
    frame putInteger(this: *Cache, key: string, value: long, seconds: long) ret bool {
        if (seconds <= 0) {
            return this.forget(key);
        }
        local serialized: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &serialized;
        defer owner.destroy();
        serializeInteger(value, &serialized);
        this.write(key, serialized.toString(), seconds);
        return true;
    }

    # The integer value of an item, or `fallback` when it is missing.
    frame getInteger(this: *Cache, key: string, fallback: long) ret long {
        local stored: Option<String> = this.stored(key);
        if (!stored.isSome()) {
            return fallback;
        }
        local raw: String = stored.unwrap();
        local value: long = storedInteger(raw.toString());
        raw.destroy();
        return value;
    }

    frame addSerialized(this: *Cache, key: string, serialized: string, seconds: long) ret bool {
        if (seconds <= 0) {
            return false;
        }
        local name: StringBuilder = StringBuilder.new(64);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        this.key(key, &name);
        if (this.isFile()) {
            local existing: StringBuilder = StringBuilder.new(32);
            local held: bool = this.fileRead(name.toString(), &existing) >= 0;
            existing.destroy();
            if (held) {
                return false;
            }
            this.fileWrite(name.toString(), serialized, seconds);
            return true;
        }
        local row: Statement = this.db.prepare("INSERT INTO cache (key, value, expiration) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, expiration = excluded.expiration WHERE cache.expiration <= ?");
        local rowOwner: *Statement = &row;
        defer rowOwner.close();
        local now: long = this.now();
        row.bindText(1, name.toString()).bindText(2, serialized).bindInt(3, now + seconds).bindInt(4, now);
        row.step();
        return this.db.changes() > 0;
    }

    # Adds `amount` to the integer value and returns the result. A missing
    # item starts from zero and is kept forever, as the array, file and
    # Redis stores do; an existing item keeps its expiration.
    frame increment(this: *Cache, key: string, amount: long) ret long {
        local name: StringBuilder = StringBuilder.new(64);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        this.key(key, &name);
        local serialized: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &serialized;
        defer owner.destroy();
        if (this.isFile()) {
            # FileStore::increment keeps the item's remaining time.
            local current: StringBuilder = StringBuilder.new(32);
            local currentOwner: *StringBuilder = &current;
            defer currentOwner.destroy();
            local expire: long = this.fileRead(name.toString(), &current);
            local total: long = amount;
            if (expire >= 0) {
                total = storedInteger(current.toString()) + amount;
            } else {
                expire = FILE_FOREVER;
            }
            serializeInteger(total, &serialized);
            this.fileWriteAt(name.toString(), serialized.toString(), expire);
            return total;
        }
        this.db.exec("SAVEPOINT cache_increment");
        local result: long = 0;
        try {
            local current: Option<String> = this.stored(key);
            if (current.isSome()) {
                local raw: String = current.unwrap();
                result = storedInteger(raw.toString()) + amount;
                raw.destroy();
                serializeInteger(result, &serialized);
                local row: Statement = this.db.prepare("UPDATE cache SET value = ? WHERE key = ?");
                local rowOwner: *Statement = &row;
                defer rowOwner.close();
                row.bindText(1, serialized.toString()).bindText(2, name.toString());
                row.step();
            } else {
                result = amount;
                serializeInteger(result, &serialized);
                this.write(key, serialized.toString(), FOREVER_SECONDS);
            }
        } catch (message: string) {
            this.db.exec("ROLLBACK TO cache_increment");
            this.db.exec("RELEASE cache_increment");
            throw message;
        }
        this.db.exec("RELEASE cache_increment");
        return result;
    }

    frame decrement(this: *Cache, key: string, amount: long) ret long {
        return this.increment(key, -amount);
    }

    # The cached value, or the callback's result stored for `seconds`.
    frame remember(this: *Cache, key: string, seconds: long, callback: Lambda<String>()) ret String {
        local existing: Option<String> = this.get(key);
        if (existing.isSome()) {
            return existing.unwrap();
        }
        local value: String = callback();
        try {
            this.put(key, value.toString(), seconds);
        } catch (message: string) {
            value.destroy();
            throw message;
        }
        return value;
    }

    frame rememberForever(this: *Cache, key: string, callback: Lambda<String>()) ret String {
        return this.remember(key, FOREVER_SECONDS, callback);
    }

    # Laravel's sear: rememberForever.
    frame sear(this: *Cache, key: string, callback: Lambda<String>()) ret String {
        return this.rememberForever(key, callback);
    }

    # Returns the value and removes the item.
    frame pull(this: *Cache, key: string) ret Option<String> {
        local value: Option<String> = this.get(key);
        this.forget(key);
        return value;
    }

    # Removes the item. Returns true, as Laravel's DatabaseStore does,
    # whether or not it existed; the file store returns whether a file was
    # deleted, as FileStore does.
    frame forget(this: *Cache, key: string) ret bool {
        local name: StringBuilder = StringBuilder.new(64);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        this.key(key, &name);
        if (this.isFile()) {
            return this.fileForget(name.toString());
        }
        local row: Statement = this.db.prepare("DELETE FROM cache WHERE key = ?");
        local rowOwner: *Statement = &row;
        defer rowOwner.close();
        row.bindText(1, name.toString());
        row.step();
        return true;
    }

    # Removes every item of every prefix, like DatabaseStore::flush; locks
    # are kept.
    frame flush(this: *Cache) ret bool {
        if (this.isFile()) {
            # FileStore::flush deletes every directory under the cache path.
            if (cachePathKind(this.directory.data) != 2) {
                return true;
            }
            local names: Array<String> = FS.listDir(this.directory.data);
            local ok: bool = true;
            loop (local i: int = 0; i < names.len(); i = i + 1) {
                local child: StringBuilder = StringBuilder.new(96);
                child.append(this.directory.data);
                child.appendChar('/');
                child.append(names.getRef(i).data);
                if ((cachePathKind(child.toString()) == 2) && !removeCacheTree(child.toString())) {
                    ok = false;
                }
                child.destroy();
                names.getRef(i).destroy();
            }
            names.destroy();
            return ok;
        }
        this.db.exec("DELETE FROM cache");
        return true;
    }

    # An atomic lock named `name` held for `seconds` (zero: one day).
    # Acquire it with get() or block(); the lock borrows this repository.
    frame lock(this: *Cache, name: string, seconds: long) ret CacheLock {
        local owner: string = Entropy.hexToken(16);
        local lock: CacheLock = CacheLock.restore(this, name, owner, seconds);
        free(cast<*void>(owner));
        return lock;
    }

    # Laravel's restoreLock: a handle on a lock acquired elsewhere with
    # the given owner token, for example by an earlier request.
    frame restoreLock(this: *Cache, name: string, owner: string) ret CacheLock {
        return CacheLock.restore(this, name, owner, 0);
    }

    # Cache::tags([...]): a tagged repository over this one, which it
    # borrows. As in Laravel, only the array store supports tags; the
    # database and file stores throw.
    frame tags(this: *Cache, names: *Array<string>) ret TaggedCache {
        if (!this.owned) {
            throw "This cache store does not support tagging.";
        }
        if ((names == nullptr) || (names.len() == 0)) {
            throw "At least one cache tag is required";
        }
        local tagged: TaggedCache = TaggedCache { cache: this, names: Array<String>.new(names.len()) };
        loop (local i: int = 0; i < names.len(); i = i + 1) {
            tagged.names.push(String.new(names.get(i)));
        }
        return tagged;
    }

    # Cache::tags('name'): a single tag.
    frame tag(this: *Cache, name: string) ret TaggedCache {
        local names: Array<string> = Array<string>.new(1);
        names.push(name);
        local owner: *Array<string> = &names;
        defer owner.destroy();
        return this.tags(&names);
    }
}

# A tag's id: uniqid('', true) without its dot, as TagSet::resetTag
# stores it (13 hexadecimal digits of the time, then 8 more digits).
frame newTagId() ret String {
    local out: StringBuilder = StringBuilder.new(24);
    local seconds: long = time(nullptr);
    local hex: string = "0123456789abcdef";
    loop (local shift: int = 28; shift >= 0; shift = shift - 4) {
        out.appendChar(hex[cast<int>((seconds >> cast<long>(shift)) & cast<long>(15))]);
    }
    local random: string = Entropy.hexToken(8);
    loop (local i: int = 0; i < 5; i = i + 1) {
        out.appendChar(random[i]);
    }
    loop (local i: int = 5; i < 13; i = i + 1) {
        local digit: int = cast<int>(random[i]) % 10;
        out.appendChar(cast<char>(48 + digit));
    }
    free(cast<*void>(random));
    local id: String = String.new(out.toString());
    out.destroy();
    return id;
}

# Illuminate\Cache\TaggedCache with its TagSet. Each tag has an id stored
# forever under "tag:{name}:key"; items live under sha1 of the ids joined
# by "|", then ":" and the key. flush() gives every tag a new id, so items
# stored under any of the tags (in any combination) become unreachable
# and expire in place.
struct TaggedCache {
    cache: *Cache,
    names: Array<String>,

    frame destroy(this: *TaggedCache) {
        loop (local i: int = 0; i < this.names.len(); i = i + 1) {
            this.names.getRef(i).destroy();
        }
        this.names.destroy();
    }

    frame tagKey(name: string) ret String {
        local out: StringBuilder = StringBuilder.new(32);
        out.append("tag:");
        out.append(name);
        out.append(":key");
        local key: String = String.new(out.toString());
        out.destroy();
        return key;
    }

    # TagSet::resetTag: a new id for the tag, stored forever.
    frame resetTag(this: *TaggedCache, name: string) ret String {
        local key: String = TaggedCache.tagKey(name);
        local id: String = newTagId();
        this.cache.forever(key.data, id.data);
        key.destroy();
        return id;
    }

    # TagSet::tagId: the tag's current id, created when missing.
    frame tagId(this: *TaggedCache, name: string) ret String {
        local key: String = TaggedCache.tagKey(name);
        local stored: Option<String> = this.cache.get(key.data);
        key.destroy();
        if (stored.isSome()) {
            return stored.unwrap();
        }
        return this.resetTag(name);
    }

    # TagSet::getNamespace: the tags' ids joined by "|".
    frame getNamespace(this: *TaggedCache) ret String {
        local out: StringBuilder = StringBuilder.new(64);
        loop (local i: int = 0; i < this.names.len(); i = i + 1) {
            if (i > 0) {
                out.appendChar('|');
            }
            local id: String = this.tagId(this.names.getRef(i).data);
            out.append(id.data);
            id.destroy();
        }
        local namespace: String = String.new(out.toString());
        out.destroy();
        return namespace;
    }

    # TaggedCache::taggedItemKey: sha1 of the namespace, ":" and the key.
    frame itemKey(this: *TaggedCache, key: string) ret String {
        local namespace: String = this.getNamespace();
        local hash: string = Sha1.hex(namespace.data);
        namespace.destroy();
        if (hash == nullptr) {
            throw "Out of memory";
        }
        local out: StringBuilder = StringBuilder.new(64);
        out.append(hash);
        out.appendChar(':');
        out.append(key);
        free(cast<*void>(hash));
        local item: String = String.new(out.toString());
        out.destroy();
        return item;
    }

    frame get(this: *TaggedCache, key: string) ret Option<String> {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.get(item.data);
    }

    frame getOr(this: *TaggedCache, key: string, fallback: string) ret String {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.getOr(item.data, fallback);
    }

    frame has(this: *TaggedCache, key: string) ret bool {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.has(item.data);
    }

    frame missing(this: *TaggedCache, key: string) ret bool {
        return !this.has(key);
    }

    frame put(this: *TaggedCache, key: string, value: string, seconds: long) ret bool {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.put(item.data, value, seconds);
    }

    frame forever(this: *TaggedCache, key: string, value: string) ret bool {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.forever(item.data, value);
    }

    frame add(this: *TaggedCache, key: string, value: string, seconds: long) ret bool {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.add(item.data, value, seconds);
    }

    frame putInteger(this: *TaggedCache, key: string, value: long, seconds: long) ret bool {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.putInteger(item.data, value, seconds);
    }

    frame getInteger(this: *TaggedCache, key: string, fallback: long) ret long {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.getInteger(item.data, fallback);
    }

    frame increment(this: *TaggedCache, key: string, amount: long) ret long {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.increment(item.data, amount);
    }

    frame decrement(this: *TaggedCache, key: string, amount: long) ret long {
        return this.increment(key, -amount);
    }

    frame remember(this: *TaggedCache, key: string, seconds: long, callback: Lambda<String>()) ret String {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.remember(item.data, seconds, callback);
    }

    frame rememberForever(this: *TaggedCache, key: string, callback: Lambda<String>()) ret String {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.rememberForever(item.data, callback);
    }

    frame pull(this: *TaggedCache, key: string) ret Option<String> {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.pull(item.data);
    }

    frame forget(this: *TaggedCache, key: string) ret bool {
        local item: String = this.itemKey(key);
        local itemOwner: *String = &item;
        defer itemOwner.destroy();
        return this.cache.forget(item.data);
    }

    # TaggedCache::flush: resets every tag of this set.
    frame flush(this: *TaggedCache) ret bool {
        loop (local i: int = 0; i < this.names.len(); i = i + 1) {
            local id: String = this.resetTag(this.names.getRef(i).data);
            id.destroy();
        }
        return true;
    }
}

# Illuminate\Cache\DatabaseLock over the cache_locks table.
struct CacheLock {
    cache: *Cache,
    name: String,
    holder: String,
    seconds: long,

    frame restore(cache: *Cache, name: string, owner: string, seconds: long) ret CacheLock {
        if ((name == nullptr) || (name[0] == 0) || (owner == nullptr) || (owner[0] == 0) || (seconds < 0)) {
            throw "Invalid cache lock";
        }
        local prefixed: StringBuilder = StringBuilder.new(64);
        cache.key(name, &prefixed);
        local lock: CacheLock = CacheLock { cache: cache, name: String.new(prefixed.toString()), holder: String.new(owner), seconds: seconds };
        prefixed.destroy();
        return lock;
    }

    frame destroy(this: *CacheLock) {
        this.name.destroy();
        this.holder.destroy();
    }

    # The owner token, to restore the lock later.
    frame owner(this: *CacheLock) ret string {
        return this.holder.toString();
    }

    frame expiresAt(this: *CacheLock) ret long {
        local timeout: long = this.seconds;
        if (timeout <= 0) {
            timeout = LOCK_DEFAULT_SECONDS;
        }
        return this.cache.now() + timeout;
    }

    # Tries once to acquire the lock: a free or expired lock is taken, and
    # the current owner may take it again.
    frame get(this: *CacheLock) ret bool {
        if (this.cache.isFile()) {
            # FileLock: add() the owner; a held lock is not re-entered, and
            # a zero timeout keeps it until released.
            local existing: StringBuilder = StringBuilder.new(32);
            local held: bool = this.cache.fileRead(this.name.toString(), &existing) >= 0;
            existing.destroy();
            if (held) {
                return false;
            }
            local serialized: StringBuilder = StringBuilder.new(48);
            serializeString(this.holder.toString(), &serialized);
            this.cache.fileWrite(this.name.toString(), serialized.toString(), this.seconds);
            serialized.destroy();
            return true;
        }
        local now: long = this.cache.now();
        local row: Statement = this.cache.db.prepare("INSERT INTO cache_locks (key, owner, expiration) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET owner = excluded.owner, expiration = excluded.expiration WHERE cache_locks.owner = excluded.owner OR cache_locks.expiration <= ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.name.toString()).bindText(2, this.holder.toString()).bindInt(3, this.expiresAt()).bindInt(4, now);
        row.step();
        return this.cache.db.changes() > 0;
    }

    # Acquires the lock, runs `callback` and releases the lock. Returns
    # false without running it when the lock is held elsewhere.
    frame run(this: *CacheLock, callback: Lambda<void>()) ret bool {
        if (!this.get()) {
            return false;
        }
        try {
            callback();
        } catch (message: string) {
            this.release();
            throw message;
        }
        this.release();
        return true;
    }

    # Retries every 250 ms for up to `seconds`, then throws "Unable to
    # acquire lock." (LockTimeoutException).
    frame block(this: *CacheLock, seconds: long) {
        local deadline: long = time(nullptr) + seconds;
        loop (!this.get()) {
            if (time(nullptr) >= deadline) {
                throw "Unable to acquire lock.";
            }
            usleep(250000);
        }
    }

    frame isOwnedByCurrentProcess(this: *CacheLock) ret bool {
        if (this.cache.isFile()) {
            local stored: StringBuilder = StringBuilder.new(48);
            local found: bool = this.cache.fileRead(this.name.toString(), &stored) >= 0;
            local mine: bool = false;
            if (found) {
                local current: String = unserialize(stored.toString());
                mine = (current.length == this.holder.length) && (strncmp(current.toString(), this.holder.toString(), cast<long>(current.length + 1)) == 0);
                current.destroy();
            }
            stored.destroy();
            return mine;
        }
        local row: Statement = this.cache.db.prepare("SELECT owner FROM cache_locks WHERE key = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.name.toString());
        if (!row.step()) {
            return false;
        }
        local holder: String = String.new(row.text(0));
        local same: bool = (holder.length == this.holder.length) && (strncmp(holder.toString(), this.holder.toString(), cast<long>(holder.length + 1)) == 0);
        holder.destroy();
        return same;
    }

    # Releases the lock if this owner holds it.
    frame release(this: *CacheLock) ret bool {
        if (this.cache.isFile()) {
            if (!this.isOwnedByCurrentProcess()) {
                return false;
            }
            return this.cache.fileForget(this.name.toString());
        }
        local row: Statement = this.cache.db.prepare("DELETE FROM cache_locks WHERE key = ? AND owner = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.name.toString()).bindText(2, this.holder.toString());
        row.step();
        return this.cache.db.changes() > 0;
    }

    # Releases the lock whoever holds it.
    frame forceRelease(this: *CacheLock) {
        if (this.cache.isFile()) {
            this.cache.fileForget(this.name.toString());
            return;
        }
        local row: Statement = this.cache.db.prepare("DELETE FROM cache_locks WHERE key = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.name.toString());
        row.step();
    }
}

# Illuminate\Cache\RateLimiting\Limit: `maxAttempts` hits per
# `decaySeconds`, counted per `key`. Limit.none() is Unlimited.
struct Limit {
    key: String,
    maxAttempts: long,
    decaySeconds: long,
    unlimited: bool,

    frame perSecond(maxAttempts: long) ret Limit {
        return Limit.make(maxAttempts, 1);
    }

    frame perMinute(maxAttempts: long) ret Limit {
        return Limit.make(maxAttempts, 60);
    }

    frame perMinutes(decayMinutes: long, maxAttempts: long) ret Limit {
        return Limit.make(maxAttempts, 60 * decayMinutes);
    }

    frame perHour(maxAttempts: long) ret Limit {
        return Limit.make(maxAttempts, 3600);
    }

    frame perDay(maxAttempts: long) ret Limit {
        return Limit.make(maxAttempts, 86400);
    }

    frame none() ret Limit {
        local limit: Limit = Limit.make(0, 60);
        limit.unlimited = true;
        return limit;
    }

    frame make(maxAttempts: long, decaySeconds: long) ret Limit {
        return Limit { key: String.new(""), maxAttempts: maxAttempts, decaySeconds: decaySeconds, unlimited: false };
    }

    # Counts hits per `key`, such as a user id or an IP address.
    frame by(this: *Limit, key: string) ret Limit {
        this.key.destroy();
        this.key = String.new(key);
        return *this;
    }

    frame destroy(this: *Limit) {
        this.key.destroy();
    }
}

# Illuminate\Cache\RateLimiter over a cache repository (borrowed): hits
# are counted under the key and the window's end under "<key>:timer".
struct RateLimiter {
    cache: *Cache,

    frame new(cache: *Cache) ret RateLimiter {
        if (cache == nullptr) {
            throw "Invalid cache store";
        }
        return RateLimiter { cache: cache };
    }

    # cleanRateLimiterKey: the HTML entities htmlentities() would produce
    # for &, <, > and " collapse to their first letter, as in Laravel.
    frame clean(key: string, out: *StringBuilder) {
        if (key == nullptr) {
            throw "Invalid rate limiter key";
        }
        loop (local i: int = 0; key[i] != 0; i = i + 1) {
            local c: char = key[i];
            if (c == '&') {
                out.appendChar('a');
            } else if (c == '<') {
                out.appendChar('l');
            } else if (c == '>') {
                out.appendChar('g');
            } else if (c == '"') {
                out.appendChar('q');
            } else if (c == '\'') {
                out.append("&#039;");
            } else {
                out.appendChar(c);
            }
        }
    }

    # Counts a hit in a window of `decaySeconds` and returns the hits so far.
    frame hit(this: *RateLimiter, key: string, decaySeconds: long) ret long {
        return this.increment(key, decaySeconds, 1);
    }

    frame increment(this: *RateLimiter, key: string, decaySeconds: long, amount: long) ret long {
        local name: StringBuilder = StringBuilder.new(64);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        RateLimiter.clean(key, &name);
        local timer: StringBuilder = StringBuilder.new(72);
        local timerOwner: *StringBuilder = &timer;
        defer timerOwner.destroy();
        timer.append(name.toString());
        timer.append(":timer");
        this.cache.addInteger(timer.toString(), this.cache.now() + decaySeconds, decaySeconds);
        local added: bool = this.cache.addInteger(name.toString(), 0, decaySeconds);
        local hits: long = this.cache.increment(name.toString(), amount);
        if (!added && (hits == 1)) {
            this.cache.putInteger(name.toString(), 1, decaySeconds);
        }
        return hits;
    }

    frame decrement(this: *RateLimiter, key: string, decaySeconds: long, amount: long) ret long {
        return this.increment(key, decaySeconds, -amount);
    }

    frame attempts(this: *RateLimiter, key: string) ret long {
        local name: StringBuilder = StringBuilder.new(64);
        RateLimiter.clean(key, &name);
        local count: long = this.cache.getInteger(name.toString(), 0);
        name.destroy();
        return count;
    }

    # Whether `maxAttempts` hits were made in the current window. A count
    # left over from an expired window is reset.
    frame tooManyAttempts(this: *RateLimiter, key: string, maxAttempts: long) ret bool {
        if (this.attempts(key) >= maxAttempts) {
            local timer: StringBuilder = StringBuilder.new(72);
            RateLimiter.clean(key, &timer);
            timer.append(":timer");
            local running: bool = this.cache.has(timer.toString());
            timer.destroy();
            if (running) {
                return true;
            }
            this.resetAttempts(key);
        }
        return false;
    }

    frame resetAttempts(this: *RateLimiter, key: string) ret bool {
        local name: StringBuilder = StringBuilder.new(64);
        RateLimiter.clean(key, &name);
        local removed: bool = this.cache.forget(name.toString());
        name.destroy();
        return removed;
    }

    # The hits left in the window (remaining / retriesLeft).
    frame remaining(this: *RateLimiter, key: string, maxAttempts: long) ret long {
        local left: long = maxAttempts - this.attempts(key);
        if (left < 0) {
            return 0;
        }
        return left;
    }

    frame retriesLeft(this: *RateLimiter, key: string, maxAttempts: long) ret long {
        return this.remaining(key, maxAttempts);
    }

    # Resets the hits and the window.
    frame clear(this: *RateLimiter, key: string) {
        this.resetAttempts(key);
        local timer: StringBuilder = StringBuilder.new(72);
        RateLimiter.clean(key, &timer);
        timer.append(":timer");
        this.cache.forget(timer.toString());
        timer.destroy();
    }

    # Seconds until the window ends (availableIn).
    frame availableIn(this: *RateLimiter, key: string) ret long {
        local timer: StringBuilder = StringBuilder.new(72);
        RateLimiter.clean(key, &timer);
        timer.append(":timer");
        local endsAt: long = this.cache.getInteger(timer.toString(), 0);
        timer.destroy();
        local left: long = endsAt - this.cache.now();
        if (left < 0) {
            return 0;
        }
        return left;
    }

    # Runs `callback` and counts a hit unless the limit is reached; returns
    # whether it ran.
    frame attempt(this: *RateLimiter, key: string, maxAttempts: long, callback: Lambda<void>(), decaySeconds: long) ret bool {
        if (this.tooManyAttempts(key, maxAttempts)) {
            return false;
        }
        callback();
        this.hit(key, decaySeconds);
        return true;
    }
}

# cache:clear and cache:forget for the database store, opening the
# database through `connect` (as MigrationCommands does) for each command.
struct CacheCommands {
    connect: Lambda<SQLite>(),

    frame new(connect: Lambda<SQLite>()) ret CacheCommands {
        return CacheCommands { connect: connect };
    }

    frame register(this: *CacheCommands, console: *Console) {
        console.register("cache:clear", "Flush the application cache", this.clear);
        console.register("cache:forget", "Remove an item from the cache <key>", this.forget);
    }

    frame clear(this: *CacheCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            printf("Usage: cache:clear\n");
            return 2;
        }
        # Only the database store needs a connection.
        local opened: bool = strncmp(configTextOr("cache.default", "CACHE_STORE", "database"), "database", 9) == 0;
        local db: SQLite;
        if (opened) {
            db = this.connect();
        }
        local dbOwner: *SQLite = &db;
        local openedOwner: *bool = &opened;
        defer {
            if (openedOwner[0]) {
                dbOwner.close();
            }
        }
        local cache: Cache = Cache.fromEnvironment(&db, ".");
        local cacheOwner: *Cache = &cache;
        defer cacheOwner.destroy();
        try {
            cache.flush();
        } catch (message: string) {
            printf("Failed to clear cache. Make sure you have the appropriate permissions. (%s)\n", message);
            return 1;
        }
        printf("Application cache cleared successfully.\n");
        return 0;
    }

    frame forget(this: *CacheCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || (argv[0][0] == 0)) {
            printf("Usage: cache:forget <key>\n");
            return 2;
        }
        # Only the database store needs a connection.
        local opened: bool = strncmp(configTextOr("cache.default", "CACHE_STORE", "database"), "database", 9) == 0;
        local db: SQLite;
        if (opened) {
            db = this.connect();
        }
        local dbOwner: *SQLite = &db;
        local openedOwner: *bool = &opened;
        defer {
            if (openedOwner[0]) {
                dbOwner.close();
            }
        }
        local cache: Cache = Cache.fromEnvironment(&db, ".");
        local cacheOwner: *Cache = &cache;
        defer cacheOwner.destroy();
        cache.forget(argv[0]);
        printf("The [%s] key has been removed from the cache.\n", argv[0]);
        return 0;
    }
}
