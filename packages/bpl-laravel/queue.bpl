# Laravel's queue with the database and sync connections. Jobs live in
# Laravel's `jobs` table and failures in `failed_jobs`. A job is a name and
# a data string; dispatch<T>/handle<T> carry a struct as JSON, the typed
# counterpart of a serialized job class. The payload column holds JSON with
# Laravel's uuid, displayName, job, maxTries, backoff and data members.

import [SQLite], [Statement] from "bpl-sqlite";
import [Console] from "./src/console.bpl";
import [Array] from "std/array.bpl";
import [DateTime] from "std/date.bpl";
import [Entropy] from "std/entropy.bpl";
import [JSON] from "std/json.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import atoi, free, malloc, printf, strcmp, strlen, strncmp from "std/c.bpl";

extern time(out: *long) ret long;
extern usleep(microseconds: uint) ret int;

export [Queue];
export [JobOptions];
export [Worker];
export [QueueCommands];

struct JobPayload {
    uuid: string,
    displayName: string,
    job: string,
    maxTries: int,
    backoff: long,
    data: string,
}

# Per-dispatch settings: the queue name (nullptr for "default"), a delay,
# the maximum attempts (0: the worker's --tries) and the seconds to wait
# before a failed attempt is retried.
struct JobOptions {
    queue: string,
    delay: long,
    tries: int,
    backoff: long,

    frame defaults() ret JobOptions {
        return JobOptions { queue: nullptr, delay: 0, tries: 0, backoff: 0 };
    }
}

struct JobHandler {
    name: String,
    run: Lambda<void>(string),
    release: Lambda<void>(),
}

struct TypedJob<T> {
    handler: Lambda<void>(*T),

    frame call(this: *TypedJob<T>, data: string) {
        local value: *T = JSON.parse<T>(data);
        if (value == nullptr) {
            throw "The job data could not be decoded.";
        }
        try {
            this.handler(value);
        } catch (message: string) {
            JSON.free<T>(value);
            throw message;
        }
        JSON.free<T>(value);
    }

    frame release(this: *TypedJob<T>) {
        free(cast<*void>(this));
    }
}

frame noRelease() {
}

frame systemClock() ret long {
    return time(nullptr);
}

frame ownedCopy(text: string) ret string {
    local length: long = strlen(text);
    local copy: string = cast<string>(malloc(length + cast<long>(1)));
    if (copy == nullptr) {
        throw "Out of memory";
    }
    loop (local i: long = 0; i <= length; i = i + 1) {
        copy[i] = text[i];
    }
    return copy;
}

# A random (version 4) UUID, as Str::uuid() gives each job.
frame newUuid() ret String {
    local bytes: u8[16];
    Entropy.bytes(&bytes[0], 16);
    bytes[6] = (bytes[6] & cast<u8>(15)) | cast<u8>(64);
    bytes[8] = (bytes[8] & cast<u8>(63)) | cast<u8>(128);
    local digits: string = "0123456789abcdef";
    local out: StringBuilder = StringBuilder.new(40);
    loop (local i: int = 0; i < 16; i = i + 1) {
        if ((i == 4) || (i == 6) || (i == 8) || (i == 10)) {
            out.appendChar('-');
        }
        local byte: int = cast<int>(bytes[i]);
        out.appendChar(digits[byte >> 4]);
        out.appendChar(digits[byte & 15]);
    }
    local uuid: String = String.new(out.toString());
    out.destroy();
    return uuid;
}

frame validName(name: string) ret bool {
    return (name != nullptr) && (name[0] != 0) && (strlen(name) <= cast<long>(255));
}

struct Queue {
    db: *SQLite,
    sync: bool,
    connection: String,
    retryAfter: long,
    handlers: Array<JobHandler>,
    clock: Func<long>(),

    # Creates Laravel's jobs and failed_jobs tables when missing, as the
    # create_jobs_table migration does.
    frame install(db: *SQLite) {
        db.exec("CREATE TABLE IF NOT EXISTS \"jobs\" (\"id\" integer NOT NULL PRIMARY KEY AUTOINCREMENT, \"queue\" varchar NOT NULL, \"payload\" text NOT NULL, \"attempts\" integer NOT NULL, \"reserved_at\" integer, \"available_at\" integer NOT NULL, \"created_at\" integer NOT NULL)");
        db.exec("CREATE INDEX IF NOT EXISTS \"jobs_queue_index\" ON \"jobs\" (\"queue\")");
        db.exec("CREATE TABLE IF NOT EXISTS \"failed_jobs\" (\"id\" integer NOT NULL PRIMARY KEY AUTOINCREMENT, \"uuid\" varchar NOT NULL, \"connection\" text NOT NULL, \"queue\" text NOT NULL, \"payload\" text NOT NULL, \"exception\" text NOT NULL, \"failed_at\" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP)");
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS \"failed_jobs_uuid_unique\" ON \"failed_jobs\" (\"uuid\")");
    }

    # The database connection on `db` (borrowed); the tables must exist.
    # Reserved jobs whose worker died are retried after `retryAfter` seconds
    # (Laravel's retry_after, 90 by default).
    frame database(db: *SQLite) ret Queue {
        if (db == nullptr) {
            throw "Invalid queue connection";
        }
        return Queue { db: db, sync: false, connection: String.new("database"), retryAfter: 90, handlers: Array<JobHandler>.new(4), clock: systemClock };
    }

    # The sync connection: dispatching runs the job at once and its
    # exception propagates to the dispatcher.
    frame syncConnection() ret Queue {
        return Queue { db: nullptr, sync: true, connection: String.new("sync"), retryAfter: 90, handlers: Array<JobHandler>.new(4), clock: systemClock };
    }

    frame destroy(this: *Queue) {
        loop (local i: int = 0; i < this.handlers.len(); i = i + 1) {
            local handler: JobHandler = this.handlers.get(i);
            handler.release();
            handler.name.destroy();
        }
        this.handlers.destroy();
        this.connection.destroy();
    }

    frame useClock(this: *Queue, clock: Func<long>()) {
        this.clock = clock;
    }

    frame setRetryAfter(this: *Queue, seconds: long) {
        if (seconds <= 0) {
            throw "retry_after must be positive";
        }
        this.retryAfter = seconds;
    }

    frame addHandler(this: *Queue, name: string, run: Lambda<void>(string), release: Lambda<void>()) {
        if (!validName(name) || (this.find(name) >= 0)) {
            release();
            throw "Invalid or duplicate job name";
        }
        this.handlers.push(JobHandler { name: String.new(name), run: run, release: release });
    }

    # Registers the job `name` with a handler for its data string.
    frame handleRaw(this: *Queue, name: string, handler: Lambda<void>(string)) {
        this.addHandler(name, handler, noRelease);
    }

    # Registers the job `name` whose data is a T, decoded from JSON for
    # each attempt and released after the handler returns.
    frame handle<T>(this: *Queue, name: string, handler: Lambda<void>(*T)) {
        local adapter: *TypedJob<T> = cast<*TypedJob<T>>(malloc(sizeof<TypedJob<T>>()));
        if (adapter == nullptr) {
            throw "Out of memory";
        }
        *adapter = TypedJob<T> { handler: handler };
        this.addHandler(name, adapter.call, adapter.release);
    }

    frame find(this: *Queue, name: string) ret int {
        loop (local i: int = 0; i < this.handlers.len(); i = i + 1) {
            if (strcmp(this.handlers.getRef(i).name.toString(), name) == 0) {
                return i;
            }
        }
        return -1;
    }

    # Runs the registered handler for `name`; throws when there is none.
    frame run(this: *Queue, name: string, data: string) {
        local index: int = this.find(name);
        if (index < 0) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Job [");
            message.append(name);
            message.append("] is not registered.");
            local text: string = ownedCopy(message.toString());
            message.destroy();
            throw text;
        }
        local handler: JobHandler = this.handlers.get(index);
        handler.run(data);
    }

    # Queues the job `name` with `data`; returns its UUID.
    frame pushRaw(this: *Queue, name: string, data: string, options: *JobOptions) ret String {
        if (!validName(name) || (data == nullptr) || (options.delay < 0) || (options.tries < 0) || (options.backoff < 0)) {
            throw "Invalid job";
        }
        local uuid: String = newUuid();
        if (this.sync) {
            try {
                this.run(name, data);
            } catch (message: string) {
                uuid.destroy();
                throw message;
            }
            return uuid;
        }
        local payload: JobPayload = JobPayload { uuid: uuid.toString(), displayName: name, job: name, maxTries: options.tries, backoff: options.backoff, data: data };
        local json: String = JSON.stringify<JobPayload>(&payload);
        local jsonOwner: *String = &json;
        defer jsonOwner.destroy();
        local queueName: string = options.queue;
        if (queueName == nullptr) {
            queueName = "default";
        }
        local now: long = this.clock();
        local row: Statement = this.db.prepare("INSERT INTO jobs (queue, payload, attempts, reserved_at, available_at, created_at) VALUES (?, ?, 0, NULL, ?, ?)");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, queueName).bindText(2, json.toString()).bindInt(3, now + options.delay).bindInt(4, now);
        row.step();
        return uuid;
    }

    frame push(this: *Queue, name: string, data: string) ret String {
        local options: JobOptions = JobOptions.defaults();
        return this.pushRaw(name, data, &options);
    }

    # Queues a T job, serialized as JSON, for the handler registered with
    # handle<T>(name, ...).
    frame dispatch<T>(this: *Queue, name: string, job: *T, options: *JobOptions) ret String {
        local json: String = JSON.stringify<T>(job);
        local owner: *String = &json;
        defer owner.destroy();
        return this.pushRaw(name, json.toString(), options);
    }

    # Pending jobs on a queue, reserved ones included (Queue::size).
    frame size(this: *Queue, queue: string) ret long {
        local row: Statement = this.db.prepare("SELECT count(*) FROM jobs WHERE queue = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, queue);
        row.step();
        return row.integer(0);
    }

    # Deletes every job on a queue and returns how many there were.
    frame clear(this: *Queue, queue: string) ret long {
        local row: Statement = this.db.prepare("DELETE FROM jobs WHERE queue = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, queue);
        row.step();
        return cast<long>(this.db.changes());
    }
}

# What a worker did with one job.
struct WorkResult {
    found: bool,
    failed: bool,
}

# Laravel's queue worker for the database connection.
struct Worker {
    queue: *Queue,
    tries: int,
    backoff: long,
    sleep: long,
    quiet: bool,

    frame new(queue: *Queue) ret Worker {
        if ((queue == nullptr) || queue.sync) {
            throw "A worker needs a database queue";
        }
        return Worker { queue: queue, tries: 1, backoff: 0, sleep: 3, quiet: false };
    }

    frame log(this: *Worker, name: string, status: string) {
        if (this.quiet) {
            return;
        }
        local now: DateTime = DateTime.fromTimestamp(this.queue.clock());
        local stamp: String = now.formatPattern("%Y-%m-%d %H:%M:%S");
        printf("  %s %s %s\n", stamp.toString(), name, status);
        stamp.destroy();
    }

    # Reserves the next available job on `queueName`: the oldest whose
    # delay has passed, or whose reservation is older than retry_after.
    frame reserve(this: *Worker, queueName: string, id: *long, attempts: *long, payload: *String) ret bool {
        local db: *SQLite = this.queue.db;
        local now: long = this.queue.clock();
        db.exec("BEGIN IMMEDIATE");
        local found: bool = false;
        try {
            local row: Statement = db.prepare("SELECT id, attempts, payload FROM jobs WHERE queue = ? AND ((reserved_at IS NULL AND available_at <= ?) OR reserved_at <= ?) ORDER BY id LIMIT 1");
            local owner: *Statement = &row;
            defer owner.close();
            row.bindText(1, queueName).bindInt(2, now).bindInt(3, now - this.queue.retryAfter);
            if (row.step()) {
                *id = row.integer(0);
                *attempts = row.integer(1) + cast<long>(1);
                payload.destroy();
                *payload = String.new(row.text(2));
                local claim: Statement = db.prepare("UPDATE jobs SET reserved_at = ?, attempts = ? WHERE id = ?");
                local claimOwner: *Statement = &claim;
                defer claimOwner.close();
                claim.bindInt(1, now).bindInt(2, *attempts).bindInt(3, *id);
                claim.step();
                found = true;
            }
        } catch (message: string) {
            db.exec("ROLLBACK");
            throw message;
        }
        db.exec("COMMIT");
        return found;
    }

    frame deleteJob(this: *Worker, id: long) {
        local row: Statement = this.queue.db.prepare("DELETE FROM jobs WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindInt(1, id);
        row.step();
    }

    frame releaseJob(this: *Worker, id: long, delay: long) {
        local row: Statement = this.queue.db.prepare("UPDATE jobs SET reserved_at = NULL, available_at = ? WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindInt(1, this.queue.clock() + delay).bindInt(2, id);
        row.step();
    }

    frame failJob(this: *Worker, id: long, queueName: string, payload: string, uuid: string, exception: string) {
        local db: *SQLite = this.queue.db;
        db.exec("SAVEPOINT queue_fail");
        try {
            local row: Statement = db.prepare("INSERT INTO failed_jobs (uuid, connection, queue, payload, exception, failed_at) VALUES (?, ?, ?, ?, ?, datetime(?, 'unixepoch')) ON CONFLICT (uuid) DO UPDATE SET payload = excluded.payload, exception = excluded.exception, failed_at = excluded.failed_at");
            local owner: *Statement = &row;
            defer owner.close();
            row.bindText(1, uuid).bindText(2, this.queue.connection.toString()).bindText(3, queueName).bindText(4, payload).bindText(5, exception).bindInt(6, this.queue.clock());
            row.step();
            this.deleteJob(id);
        } catch (message: string) {
            db.exec("ROLLBACK TO queue_fail");
            db.exec("RELEASE queue_fail");
            throw message;
        }
        db.exec("RELEASE queue_fail");
    }

    # Processes at most one job from `queueName`.
    frame runNext(this: *Worker, queueName: string) ret WorkResult {
        local id: long = 0;
        local attempts: long = 0;
        local payload: String = String.new(nullptr);
        local payloadOwner: *String = &payload;
        defer payloadOwner.destroy();
        if (!this.reserve(queueName, &id, &attempts, &payload)) {
            return WorkResult { found: false, failed: false };
        }
        local job: *JobPayload = JSON.parse<JobPayload>(payload.toString());
        if ((job == nullptr) || (job.job == nullptr) || (job.uuid == nullptr) || (job.data == nullptr)) {
            if (job != nullptr) {
                JSON.free<JobPayload>(job);
            }
            local uuid: String = newUuid();
            this.failJob(id, queueName, payload.toString(), uuid.toString(), "The job payload is invalid.");
            uuid.destroy();
            this.log("(invalid payload)", "FAIL");
            return WorkResult { found: true, failed: true };
        }
        this.log(job.displayName, "RUNNING");
        local failure: string = nullptr;
        local unknown: StringBuilder = StringBuilder.new(64);
        local unknownOwner: *StringBuilder = &unknown;
        defer unknownOwner.destroy();
        if (this.queue.find(job.job) < 0) {
            unknown.append("Job [");
            unknown.append(job.job);
            unknown.append("] is not registered.");
            failure = unknown.toString();
        } else {
            try {
                this.queue.run(job.job, job.data);
            } catch (message: string) {
                failure = message;
            } catch {
                failure = "The job threw a non-string exception.";
            }
        }
        local failed: bool = false;
        if (failure == nullptr) {
            this.deleteJob(id);
            this.log(job.displayName, "DONE");
        } else {
            local maxTries: long = cast<long>(job.maxTries);
            if (maxTries <= 0) {
                maxTries = cast<long>(this.tries);
            }
            local backoff: long = job.backoff;
            if (backoff <= 0) {
                backoff = this.backoff;
            }
            if ((maxTries > 0) && (attempts >= maxTries)) {
                this.failJob(id, queueName, payload.toString(), job.uuid, failure);
                failed = true;
            } else {
                this.releaseJob(id, backoff);
            }
            this.log(job.displayName, "FAIL");
        }
        JSON.free<JobPayload>(job);
        return WorkResult { found: true, failed: failed };
    }

    # Processes one job from the first of the comma-separated queues that
    # has one available, in priority order. Returns false when all are empty.
    frame runOnce(this: *Worker, queues: string) ret bool {
        local list: String = String.new(queues);
        local parts: Array<String> = list.split(',');
        list.destroy();
        local found: bool = false;
        local failure: string = nullptr;
        loop (local i: int = 0; i < parts.len(); i = i + 1) {
            local part: String = parts.get(i);
            if (!found && (failure == nullptr) && (part.length > 0)) {
                try {
                    local result: WorkResult = this.runNext(part.toString());
                    found = result.found;
                } catch (message: string) {
                    failure = message;
                }
            }
            part.destroy();
        }
        parts.destroy();
        if (failure != nullptr) {
            throw failure;
        }
        return found;
    }

    # queue:work. Runs until `maxJobs` jobs (0: no limit) or `maxSeconds`
    # (0: no limit) are reached, or, with `stopWhenEmpty`, until no job is
    # available; otherwise sleeps `sleep` seconds when idle. Returns the
    # number of jobs processed.
    frame work(this: *Worker, queues: string, maxJobs: int, maxSeconds: long, stopWhenEmpty: bool) ret int {
        local started: long = time(nullptr);
        local processed: int = 0;
        loop {
            if ((maxJobs > 0) && (processed >= maxJobs)) {
                break;
            }
            if ((maxSeconds > 0) && ((time(nullptr) - started) >= maxSeconds)) {
                break;
            }
            if (this.runOnce(queues)) {
                processed = processed + 1;
            } else if (stopWhenEmpty) {
                break;
            } else {
                usleep(cast<uint>(this.sleep * cast<long>(1000000)));
            }
        }
        return processed;
    }
}

frame optionValue(argument: string, name: string) ret string {
    local length: long = strlen(name);
    if ((strncmp(argument, name, length) == 0) && (argument[length] == '=')) {
        return cast<string>(cast<*u8>(argument) + length + cast<long>(1));
    }
    return nullptr;
}

frame positiveNumber(text: string) ret bool {
    if ((text == nullptr) || (text[0] == 0) || (strlen(text) > cast<long>(9))) {
        return false;
    }
    local i: int = 0;
    loop (text[i] != 0) {
        if ((text[i] < '0') || (text[i] > '9')) {
            return false;
        }
        i = i + 1;
    }
    return true;
}

# queue:work and the failed-job commands for the database connection. The
# database is opened through `connect` for each command and `define`
# registers the job handlers on the queue.
struct QueueCommands {
    connect: Lambda<SQLite>(),
    define: Lambda<void>(*Queue),

    frame new(connect: Lambda<SQLite>(), define: Lambda<void>(*Queue)) ret QueueCommands {
        return QueueCommands { connect: connect, define: define };
    }

    frame register(this: *QueueCommands, console: *Console) {
        console.register("queue:work", "Process jobs [--queue=a,b] [--once] [--stop-when-empty] [--tries=N] [--backoff=S] [--sleep=S] [--max-jobs=N] [--max-time=S]", this.work);
        console.register("queue:failed", "List all of the failed queue jobs", this.failed);
        console.register("queue:retry", "Retry a failed queue job <uuid|all>", this.retry);
        console.register("queue:forget", "Delete a failed queue job <uuid>", this.forget);
        console.register("queue:flush", "Flush all of the failed queue jobs", this.flush);
        console.register("queue:clear", "Delete all of the jobs from a queue [queue]", this.clear);
    }

    frame work(this: *QueueCommands, argc: int, argv: *string) ret int {
        local queues: string = "default";
        local once: bool = false;
        local stopWhenEmpty: bool = false;
        local tries: int = 1;
        local backoff: long = 0;
        local sleep: long = 3;
        local maxJobs: int = 0;
        local maxSeconds: long = 0;
        loop (local i: int = 0; i < argc; i = i + 1) {
            local argument: string = argv[i];
            local value: string = nullptr;
            if (strcmp(argument, "--once") == 0) {
                once = true;
            } else if (strcmp(argument, "--stop-when-empty") == 0) {
                stopWhenEmpty = true;
            } else if (optionValue(argument, "--queue") != nullptr) {
                queues = optionValue(argument, "--queue");
            } else {
                value = optionValue(argument, "--tries");
                local numeric: string = value;
                if (numeric == nullptr) {
                    numeric = optionValue(argument, "--backoff");
                }
                if (numeric == nullptr) {
                    numeric = optionValue(argument, "--sleep");
                }
                if (numeric == nullptr) {
                    numeric = optionValue(argument, "--max-jobs");
                }
                if (numeric == nullptr) {
                    numeric = optionValue(argument, "--max-time");
                }
                if (!positiveNumber(numeric)) {
                    printf("Usage: queue:work [--queue=a,b] [--once] [--stop-when-empty] [--tries=N] [--backoff=S] [--sleep=S] [--max-jobs=N] [--max-time=S]\n");
                    return 2;
                }
                local number: int = atoi(numeric);
                if (value != nullptr) {
                    tries = number;
                } else if (optionValue(argument, "--backoff") != nullptr) {
                    backoff = cast<long>(number);
                } else if (optionValue(argument, "--sleep") != nullptr) {
                    sleep = cast<long>(number);
                } else if (optionValue(argument, "--max-jobs") != nullptr) {
                    maxJobs = number;
                } else {
                    maxSeconds = cast<long>(number);
                }
            }
        }
        if (once) {
            maxJobs = 1;
            stopWhenEmpty = true;
        }
        local db: SQLite = this.connect();
        local dbOwner: *SQLite = &db;
        defer dbOwner.close();
        local queue: Queue = Queue.database(&db);
        local queueOwner: *Queue = &queue;
        defer queueOwner.destroy();
        this.define(&queue);
        local worker: Worker = Worker.new(&queue);
        worker.tries = tries;
        worker.backoff = backoff;
        worker.sleep = sleep;
        worker.work(queues, maxJobs, maxSeconds, stopWhenEmpty);
        return 0;
    }

    frame failed(this: *QueueCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            printf("Usage: queue:failed\n");
            return 2;
        }
        local db: SQLite = this.connect();
        local dbOwner: *SQLite = &db;
        defer dbOwner.close();
        local row: Statement = db.prepare("SELECT failed_at, uuid, connection, queue, payload FROM failed_jobs ORDER BY id DESC");
        local owner: *Statement = &row;
        defer owner.close();
        local count: int = 0;
        loop (row.step()) {
            local job: *JobPayload = JSON.parse<JobPayload>(row.text(4));
            local name: string = "(invalid payload)";
            if ((job != nullptr) && (job.displayName != nullptr)) {
                name = job.displayName;
            }
            printf("  %s %s %s@%s %s\n", row.text(0), row.text(1), row.text(2), row.text(3), name);
            if (job != nullptr) {
                JSON.free<JobPayload>(job);
            }
            count = count + 1;
        }
        if (count == 0) {
            printf("No failed jobs found.\n");
        }
        return 0;
    }

    # Moves one failed job (or all) back onto its queue with no attempts.
    frame retryOne(this: *QueueCommands, db: *SQLite, uuid: string) ret bool {
        local row: Statement = db.prepare("SELECT queue, payload FROM failed_jobs WHERE uuid = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, uuid);
        if (!row.step()) {
            return false;
        }
        local now: long = time(nullptr);
        local insert: Statement = db.prepare("INSERT INTO jobs (queue, payload, attempts, reserved_at, available_at, created_at) VALUES (?, ?, 0, NULL, ?, ?)");
        local insertOwner: *Statement = &insert;
        defer insertOwner.close();
        insert.bindText(1, row.text(0)).bindText(2, row.text(1)).bindInt(3, now).bindInt(4, now);
        insert.step();
        local drop: Statement = db.prepare("DELETE FROM failed_jobs WHERE uuid = ?");
        local dropOwner: *Statement = &drop;
        defer dropOwner.close();
        drop.bindText(1, uuid);
        drop.step();
        return true;
    }

    frame retry(this: *QueueCommands, argc: int, argv: *string) ret int {
        if (argc != 1) {
            printf("Usage: queue:retry <uuid|all>\n");
            return 2;
        }
        local db: SQLite = this.connect();
        local dbOwner: *SQLite = &db;
        defer dbOwner.close();
        local ids: Array<String> = Array<String>.new(4);
        if (strcmp(argv[0], "all") == 0) {
            local row: Statement = db.prepare("SELECT uuid FROM failed_jobs ORDER BY id");
            loop (row.step()) {
                ids.push(String.new(row.text(0)));
            }
            row.close();
            if (ids.len() == 0) {
                printf("No retryable jobs found.\n");
            }
        } else {
            ids.push(String.new(argv[0]));
        }
        local code: int = 0;
        db.exec("BEGIN IMMEDIATE");
        loop (local i: int = 0; i < ids.len(); i = i + 1) {
            local uuid: string = ids.getRef(i).toString();
            if (this.retryOne(&db, uuid)) {
                printf("The failed job [%s] has been pushed back onto the queue.\n", uuid);
            } else {
                printf("Unable to find failed job with ID [%s].\n", uuid);
                code = 1;
            }
            ids.getRef(i).destroy();
        }
        db.exec("COMMIT");
        ids.destroy();
        return code;
    }

    frame forget(this: *QueueCommands, argc: int, argv: *string) ret int {
        if (argc != 1) {
            printf("Usage: queue:forget <uuid>\n");
            return 2;
        }
        local db: SQLite = this.connect();
        local dbOwner: *SQLite = &db;
        defer dbOwner.close();
        local row: Statement = db.prepare("DELETE FROM failed_jobs WHERE uuid = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, argv[0]);
        row.step();
        if (db.changes() == 0) {
            printf("No failed job matches the given ID.\n");
            return 1;
        }
        printf("Failed job deleted successfully.\n");
        return 0;
    }

    frame flush(this: *QueueCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            printf("Usage: queue:flush\n");
            return 2;
        }
        local db: SQLite = this.connect();
        local dbOwner: *SQLite = &db;
        defer dbOwner.close();
        db.exec("DELETE FROM failed_jobs");
        printf("All failed jobs deleted successfully.\n");
        return 0;
    }

    frame clear(this: *QueueCommands, argc: int, argv: *string) ret int {
        if (argc > 1) {
            printf("Usage: queue:clear [queue]\n");
            return 2;
        }
        local name: string = "default";
        if (argc == 1) {
            name = argv[0];
        }
        local db: SQLite = this.connect();
        local dbOwner: *SQLite = &db;
        defer dbOwner.close();
        local queue: Queue = Queue.database(&db);
        local queueOwner: *Queue = &queue;
        defer queueOwner.destroy();
        local count: long = queue.clear(name);
        printf("Cleared %ld jobs from the [%s] queue.\n", count, name);
        return 0;
    }
}
