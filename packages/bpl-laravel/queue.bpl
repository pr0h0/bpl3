# Laravel's queue with the database and sync connections. Jobs live in
# Laravel's `jobs` table and failures in `failed_jobs`. A job is a name and
# a data string; dispatch<T>/handle<T> carry a struct as JSON, the typed
# counterpart of a serialized job class. The payload column holds JSON with
# Laravel's uuid, displayName, job, maxTries, backoff and data members,
# plus the jobs chained after this one and the job's unique lock key.

import [Cache], [CacheLock], [RateLimiter], [Limit] from "./cache.bpl";
import [Md5] from "std/md5.bpl";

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
extern strchr(text: string, character: int) ret string;

export [Queue];
export [JobOptions];
export [Worker];
export [QueueCommands];
export [PendingChain];
export [PushedJob];
export [Batch];
export [PendingBatch];
export [JobMiddleware];

# A job waiting in a chain (Bus::chain): the jobs after the current one
# travel in its payload and are dispatched one at a time as each succeeds.
struct ChainedJob {
    job: string,
    data: string,
    queue: string,
    delay: long,
    tries: int,
    backoff: long,
}

# A job recorded by a faked queue (Queue::fake): its name, data, the queue
# it was pushed on (empty for the default), its delay and the names of the
# jobs chained after it, comma-separated.
struct PushedJob {
    job: String,
    data: String,
    queue: String,
    delay: long,
    chain: String,

    frame destroy(this: *PushedJob) {
        this.job.destroy();
        this.data.destroy();
        this.queue.destroy();
        this.chain.destroy();
    }
}

struct JobPayload {
    uuid: string,
    displayName: string,
    job: string,
    maxTries: int,
    backoff: long,
    data: string,
    chained: Array<ChainedJob>,
    uniqueKey: string,
    uniqueUntilProcessing: bool,
    batchId: string,
    # The chain's catch callbacks, comma-separated names.
    chainCatch: string,
}

# The options column of job_batches, as JSON.
struct BatchOptions {
    allowFailures: bool,
    queue: string,
    thenCallbacks: string,
    catchCallbacks: string,
    finallyCallbacks: string,
}

# Job middleware kinds.
global MIDDLEWARE_WITHOUT_OVERLAPPING: int = 0;
global MIDDLEWARE_RATE_LIMITED: int = 1;
global MIDDLEWARE_THROTTLES_EXCEPTIONS: int = 2;

# What running a job through its middleware did.
global OUTCOME_RAN: int = 0;
global OUTCOME_RELEASED: int = 1;
global OUTCOME_DELETED: int = 2;
global OUTCOME_RELEASED_AFTER_EXCEPTION: int = 3;

frame dataAsKey(data: string) ret String {
    return String.new(data);
}

# Laravel's job middleware, registered for a job name with
# Queue.middleware(name, ...): WithoutOverlapping, RateLimited and
# ThrottlesExceptions.
struct JobMiddleware {
    kind: int,
    key: String,
    keyFromData: bool,
    sharedKey: bool,
    releaseSeconds: long,
    expireSeconds: long,
    limiterName: String,
    maxAttempts: long,
    decaySeconds: long,
    backoffSeconds: long,

    frame make(kind: int) ret JobMiddleware {
        return JobMiddleware { kind: kind, key: String.new(""), keyFromData: false, sharedKey: false, releaseSeconds: 0, expireSeconds: 0, limiterName: String.new(""), maxAttempts: 0, decaySeconds: 0, backoffSeconds: 0 };
    }

    # WithoutOverlapping($key): holds the cache lock
    # laravel-queue-overlap:<job>:<key> while the job runs; an overlapping
    # job is released again at once (see releaseAfter and dontRelease).
    frame withoutOverlapping(key: string) ret JobMiddleware {
        local middleware: JobMiddleware = JobMiddleware.make(MIDDLEWARE_WITHOUT_OVERLAPPING);
        middleware.key.destroy();
        middleware.key = String.new(key);
        return middleware;
    }

    # RateLimited($limiter): the job runs within the limit that the queue's
    # rateLimiter(name, ...) returns for its data, or is released until the
    # window ends.
    frame rateLimited(limiter: string) ret JobMiddleware {
        local middleware: JobMiddleware = JobMiddleware.make(MIDDLEWARE_RATE_LIMITED);
        middleware.limiterName.destroy();
        middleware.limiterName = String.new(limiter);
        return middleware;
    }

    # ThrottlesExceptions($maxAttempts, $decaySeconds): after maxAttempts
    # exceptions within decaySeconds the job is released until the window
    # ends; each exception releases the job after the backoff instead of
    # failing it.
    frame throttlesExceptions(maxAttempts: long, decaySeconds: long) ret JobMiddleware {
        local middleware: JobMiddleware = JobMiddleware.make(MIDDLEWARE_THROTTLES_EXCEPTIONS);
        middleware.maxAttempts = maxAttempts;
        middleware.decaySeconds = decaySeconds;
        return middleware;
    }

    # Seconds before an overlapping job is retried.
    frame releaseAfter(this: *JobMiddleware, seconds: long) ret JobMiddleware {
        this.releaseSeconds = seconds;
        return *this;
    }

    # Deletes the overlapping or rate-limited job instead of releasing it.
    frame dontRelease(this: *JobMiddleware) ret JobMiddleware {
        this.releaseSeconds = -1;
        return *this;
    }

    # The overlap lock's lifetime (0: until released).
    frame expireAfter(this: *JobMiddleware, seconds: long) ret JobMiddleware {
        this.expireSeconds = seconds;
        return *this;
    }

    # Shares the overlap lock with other jobs using the same key.
    frame shared(this: *JobMiddleware) ret JobMiddleware {
        this.sharedKey = true;
        return *this;
    }

    # Uses the job's data string as the key (overlap) or throttle key.
    frame byData(this: *JobMiddleware) ret JobMiddleware {
        this.keyFromData = true;
        return *this;
    }

    # ThrottlesExceptions: the key shared by the jobs it throttles.
    frame by(this: *JobMiddleware, key: string) ret JobMiddleware {
        this.key.destroy();
        this.key = String.new(key);
        return *this;
    }

    # ThrottlesExceptions: minutes before a job that threw is retried.
    frame backoff(this: *JobMiddleware, minutes: long) ret JobMiddleware {
        this.backoffSeconds = minutes * 60;
        return *this;
    }

    frame destroy(this: *JobMiddleware) {
        this.key.destroy();
        this.limiterName.destroy();
    }
}

struct MiddlewareEntry {
    job: String,
    middleware: JobMiddleware,
}

struct JobLimiter {
    name: String,
    resolve: Lambda<Limit>(string),
}

struct BatchCallback {
    name: String,
    run: Lambda<void>(*Batch, string),
}

# A named chain catch callback, called with the failed job's exception.
struct ChainCallback {
    name: String,
    run: Lambda<void>(string),
}

# Per-dispatch settings: the queue name (nullptr for "default"), a delay,
# the maximum attempts (0: the worker's --tries) and the seconds to wait
# before a failed attempt is retried. `unique` makes it a ShouldBeUnique
# job: it is not queued while another job with the same name and uniqueId
# holds the lock, kept for `uniqueFor` seconds (0: until released) and
# released when the job succeeds or fails for good, or as it starts with
# `uniqueUntilProcessing` (ShouldBeUniqueUntilProcessing).
struct JobOptions {
    queue: string,
    delay: long,
    tries: int,
    backoff: long,
    unique: bool,
    uniqueId: string,
    uniqueFor: long,
    uniqueUntilProcessing: bool,

    frame defaults() ret JobOptions {
        return JobOptions { queue: nullptr, delay: 0, tries: 0, backoff: 0, unique: false, uniqueId: nullptr, uniqueFor: 0, uniqueUntilProcessing: false };
    }
}

struct JobHandler {
    name: String,
    run: Lambda<void>(string),
    release: Lambda<void>(),
    # The job's failed() method: called with its data and exception when
    # it fails for good.
    failed: Lambda<void>(string, string),
}

# The job a handler is running, for InteractsWithQueue's attempts(),
# release(), delete() and fail().
struct JobContext {
    active: bool,
    uuid: String,
    attempts: long,
    released: bool,
    releaseDelay: long,
    deleted: bool,
    failed: bool,
    failure: String,
    batchId: String,

    frame idle() ret JobContext {
        return JobContext { active: false, uuid: String.new(nullptr), attempts: 0, released: false, releaseDelay: 0, deleted: false, failed: false, failure: String.new(nullptr), batchId: String.new(nullptr) };
    }

    frame begin(uuid: string, attempts: long, batchId: string) ret JobContext {
        local context: JobContext = JobContext.idle();
        context.active = true;
        context.uuid.assign(uuid);
        context.attempts = attempts;
        if (batchId != nullptr) {
            context.batchId.assign(batchId);
        }
        return context;
    }

    frame destroy(this: *JobContext) {
        this.uuid.destroy();
        this.failure.destroy();
        this.batchId.destroy();
    }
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

frame noFailed(_data: string, _exception: string) {
}

global MANUALLY_FAILED: string = "Illuminate\\Queue\\ManuallyFailedException";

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
    cache: *Cache,
    faked: bool,
    pushed: Array<PushedJob>,
    batchDb: *SQLite,
    batchCallbacks: Array<BatchCallback>,
    middlewares: Array<MiddlewareEntry>,
    jobLimiters: Array<JobLimiter>,
    current: JobContext,
    chainCallbacks: Array<ChainCallback>,

    # Creates Laravel's jobs and failed_jobs tables when missing, as the
    # create_jobs_table migration does.
    frame install(db: *SQLite) {
        db.exec("CREATE TABLE IF NOT EXISTS \"jobs\" (\"id\" integer NOT NULL PRIMARY KEY AUTOINCREMENT, \"queue\" varchar NOT NULL, \"payload\" text NOT NULL, \"attempts\" integer NOT NULL, \"reserved_at\" integer, \"available_at\" integer NOT NULL, \"created_at\" integer NOT NULL)");
        db.exec("CREATE INDEX IF NOT EXISTS \"jobs_queue_index\" ON \"jobs\" (\"queue\")");
        db.exec("CREATE TABLE IF NOT EXISTS \"failed_jobs\" (\"id\" integer NOT NULL PRIMARY KEY AUTOINCREMENT, \"uuid\" varchar NOT NULL, \"connection\" text NOT NULL, \"queue\" text NOT NULL, \"payload\" text NOT NULL, \"exception\" text NOT NULL, \"failed_at\" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP)");
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS \"failed_jobs_uuid_unique\" ON \"failed_jobs\" (\"uuid\")");
        db.exec("CREATE TABLE IF NOT EXISTS \"job_batches\" (\"id\" varchar NOT NULL, \"name\" varchar NOT NULL, \"total_jobs\" integer NOT NULL, \"pending_jobs\" integer NOT NULL, \"failed_jobs\" integer NOT NULL, \"failed_job_ids\" text NOT NULL, \"options\" text, \"cancelled_at\" integer, \"created_at\" integer NOT NULL, \"finished_at\" integer, PRIMARY KEY (\"id\"))");
    }

    # The database connection on `db` (borrowed); the tables must exist.
    # Reserved jobs whose worker died are retried after `retryAfter` seconds
    # (Laravel's retry_after, 90 by default).
    frame database(db: *SQLite) ret Queue {
        if (db == nullptr) {
            throw "Invalid queue connection";
        }
        return Queue { db: db, sync: false, connection: String.new("database"), retryAfter: 90, handlers: Array<JobHandler>.new(4), clock: systemClock, cache: nullptr, faked: false, pushed: Array<PushedJob>.new(1), batchDb: db, batchCallbacks: Array<BatchCallback>.new(1), middlewares: Array<MiddlewareEntry>.new(1), jobLimiters: Array<JobLimiter>.new(1), current: JobContext.idle(), chainCallbacks: Array<ChainCallback>.new(1) };
    }

    # The sync connection: dispatching runs the job at once and its
    # exception propagates to the dispatcher.
    frame syncConnection() ret Queue {
        return Queue { db: nullptr, sync: true, connection: String.new("sync"), retryAfter: 90, handlers: Array<JobHandler>.new(4), clock: systemClock, cache: nullptr, faked: false, pushed: Array<PushedJob>.new(1), batchDb: nullptr, batchCallbacks: Array<BatchCallback>.new(1), middlewares: Array<MiddlewareEntry>.new(1), jobLimiters: Array<JobLimiter>.new(1), current: JobContext.idle(), chainCallbacks: Array<ChainCallback>.new(1) };
    }

    frame destroy(this: *Queue) {
        loop (local i: int = 0; i < this.handlers.len(); i = i + 1) {
            local handler: JobHandler = this.handlers.get(i);
            handler.release();
            handler.name.destroy();
        }
        this.handlers.destroy();
        this.connection.destroy();
        this.clearPushed();
        this.pushed.destroy();
        loop (local i: int = 0; i < this.batchCallbacks.len(); i = i + 1) {
            this.batchCallbacks.getRef(i).name.destroy();
        }
        this.batchCallbacks.destroy();
        loop (local i: int = 0; i < this.middlewares.len(); i = i + 1) {
            local entry: *MiddlewareEntry = this.middlewares.getRef(i);
            entry.job.destroy();
            entry.middleware.destroy();
        }
        this.middlewares.destroy();
        loop (local i: int = 0; i < this.jobLimiters.len(); i = i + 1) {
            this.jobLimiters.getRef(i).name.destroy();
        }
        this.jobLimiters.destroy();
        this.current.destroy();
        loop (local i: int = 0; i < this.chainCallbacks.len(); i = i + 1) {
            this.chainCallbacks.getRef(i).name.destroy();
        }
        this.chainCallbacks.destroy();
    }

    # Registers the chain catch callback `name` (Bus::chain()->catch()),
    # called with the exception of the chain's job that failed for good.
    # Chains name their callbacks with catchUsing, since closures cannot
    # be stored in a payload.
    frame chainCallback(this: *Queue, name: string, run: Lambda<void>(string)) {
        if (!validName(name) || (strchr(name, cast<int>(',')) != nullptr) || (this.findChainCallback(name) >= 0)) {
            throw "Invalid or duplicate chain callback name";
        }
        this.chainCallbacks.push(ChainCallback { name: String.new(name), run: run });
    }

    frame findChainCallback(this: *Queue, name: string) ret int {
        loop (local i: int = 0; i < this.chainCallbacks.len(); i = i + 1) {
            if (strcmp(this.chainCallbacks.getRef(i).name.toString(), name) == 0) {
                return i;
            }
        }
        return -1;
    }

    # Runs a failed chain's catch callbacks; their exceptions are ignored,
    # as with failed().
    frame runChainCallbacks(this: *Queue, names: string, error: string) {
        if ((names == nullptr) || (names[0] == 0)) {
            return;
        }
        local list: String = String.new(names);
        local parts: Array<String> = list.split(',');
        list.destroy();
        loop (local i: int = 0; i < parts.len(); i = i + 1) {
            local index: int = this.findChainCallback(parts.getRef(i).toString());
            if (index >= 0) {
                local callback: ChainCallback = this.chainCallbacks.get(index);
                try {
                    callback.run(error);
                } catch {
                }
            }
            parts.getRef(i).destroy();
        }
        parts.destroy();
    }

    # Adds middleware to the job `name` (the job class's middleware()),
    # outermost first. The queue takes the middleware.
    frame middleware(this: *Queue, name: string, middleware: JobMiddleware) {
        if (!validName(name)) {
            local owned: JobMiddleware = middleware;
            owned.destroy();
            throw "Invalid job name";
        }
        this.middlewares.push(MiddlewareEntry { job: String.new(name), middleware: middleware });
    }

    # RateLimiter::for(name, ...) for RateLimited job middleware: the
    # callback returns the Limit for a job's data.
    frame rateLimiter(this: *Queue, name: string, resolve: Lambda<Limit>(string)) {
        if (!validName(name)) {
            throw "Invalid rate limiter name";
        }
        this.jobLimiters.push(JobLimiter { name: String.new(name), resolve: resolve });
    }

    frame findJobLimiter(this: *Queue, name: string) ret int {
        loop (local i: int = 0; i < this.jobLimiters.len(); i = i + 1) {
            if (strcmp(this.jobLimiters.getRef(i).name.toString(), name) == 0) {
                return i;
            }
        }
        return -1;
    }

    frame middlewareCache(this: *Queue) ret *Cache {
        if (this.cache == nullptr) {
            throw "Job middleware needs a cache: call useCache() first";
        }
        return this.cache;
    }

    # Runs the job `name` through its middleware from `index` on. Returns
    # an OUTCOME_* value; `delay` receives a release delay.
    frame runThrough(this: *Queue, name: string, data: string, index: int, delay: *long) ret int {
        local position: int = index;
        loop ((position < this.middlewares.len()) && (strcmp(this.middlewares.getRef(position).job.toString(), name) != 0)) {
            position = position + 1;
        }
        if (position >= this.middlewares.len()) {
            this.run(name, data);
            return OUTCOME_RAN;
        }
        local middleware: *JobMiddleware = &this.middlewares.getRef(position).middleware;
        local key: StringBuilder = StringBuilder.new(64);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        if (middleware.kind == MIDDLEWARE_WITHOUT_OVERLAPPING) {
            key.append("laravel-queue-overlap:");
            if (!middleware.sharedKey) {
                key.append(name);
                key.append(":");
            }
            if (middleware.keyFromData) {
                key.append(data);
            } else {
                key.append(middleware.key.toString());
            }
            local lock: CacheLock = this.middlewareCache().lock(key.toString(), middleware.expireSeconds);
            local lockOwner: *CacheLock = &lock;
            defer lockOwner.destroy();
            if (!lock.get()) {
                if (middleware.releaseSeconds < 0) {
                    return OUTCOME_DELETED;
                }
                *delay = middleware.releaseSeconds;
                return OUTCOME_RELEASED;
            }
            local outcome: int = OUTCOME_RAN;
            try {
                outcome = this.runThrough(name, data, position + 1, delay);
            } catch (message: string) {
                lock.release();
                throw message;
            }
            lock.release();
            return outcome;
        }
        local limiter: RateLimiter = RateLimiter.new(this.middlewareCache());
        if (middleware.kind == MIDDLEWARE_RATE_LIMITED) {
            local found: int = this.findJobLimiter(middleware.limiterName.toString());
            if (found < 0) {
                return this.runThrough(name, data, position + 1, delay);
            }
            local resolve: JobLimiter = this.jobLimiters.get(found);
            local limit: Limit = resolve.resolve(data);
            local limitOwner: *Limit = &limit;
            defer limitOwner.destroy();
            if (limit.unlimited) {
                return this.runThrough(name, data, position + 1, delay);
            }
            local source: StringBuilder = StringBuilder.new(64);
            source.append(middleware.limiterName.toString());
            source.append(limit.key.toString());
            local digest: string = Md5.hex(source.toString());
            source.destroy();
            key.append(digest);
            free(cast<*void>(digest));
            if (limiter.tooManyAttempts(key.toString(), limit.maxAttempts)) {
                if (middleware.releaseSeconds < 0) {
                    return OUTCOME_DELETED;
                }
                *delay = limiter.availableIn(key.toString()) + 3;
                return OUTCOME_RELEASED;
            }
            limiter.hit(key.toString(), limit.decaySeconds);
            return this.runThrough(name, data, position + 1, delay);
        }
        key.append("laravel_throttles_exceptions:");
        if (middleware.keyFromData) {
            key.append(data);
        } else if (middleware.key.length > 0) {
            key.append(middleware.key.toString());
        } else {
            local digest: string = Md5.hex(name);
            key.append(digest);
            free(cast<*void>(digest));
        }
        if (limiter.tooManyAttempts(key.toString(), middleware.maxAttempts)) {
            *delay = limiter.availableIn(key.toString()) + 3;
            return OUTCOME_RELEASED;
        }
        local result: int = OUTCOME_RAN;
        try {
            result = this.runThrough(name, data, position + 1, delay);
        } catch (_message: string) {
            limiter.hit(key.toString(), middleware.decaySeconds);
            *delay = middleware.backoffSeconds;
            return OUTCOME_RELEASED_AFTER_EXCEPTION;
        }
        if (result == OUTCOME_RAN) {
            limiter.clear(key.toString());
        }
        return result;
    }

    # The database (borrowed) holding job_batches; the database connection
    # uses its own. Needed to batch jobs on the sync connection.
    frame useBatchDatabase(this: *Queue, db: *SQLite) {
        this.batchDb = db;
    }

    frame batchDatabase(this: *Queue) ret *SQLite {
        if (this.batchDb == nullptr) {
            throw "Job batching needs a database: call useBatchDatabase() first";
        }
        return this.batchDb;
    }

    # Registers a batch callback that PendingBatch.then, catchUsing and
    # finally name; it receives the batch and, for catch callbacks, the
    # first failure's exception message (otherwise "").
    frame batchCallback(this: *Queue, name: string, run: Lambda<void>(*Batch, string)) {
        if (!validName(name) || (strchr(name, cast<int>(',')) != nullptr) || (this.findBatchCallback(name) >= 0)) {
            throw "Invalid or duplicate batch callback name";
        }
        this.batchCallbacks.push(BatchCallback { name: String.new(name), run: run });
    }

    frame findBatchCallback(this: *Queue, name: string) ret int {
        loop (local i: int = 0; i < this.batchCallbacks.len(); i = i + 1) {
            if (strcmp(this.batchCallbacks.getRef(i).name.toString(), name) == 0) {
                return i;
            }
        }
        return -1;
    }

    # Bus::batch(): jobs that run in parallel and are tracked together in
    # job_batches.
    frame batch(this: *Queue) ret PendingBatch {
        return PendingBatch { queue: this, jobs: Array<ChainedJob>.new(4), batchName: String.new(""), chainQueue: String.new(nullptr), allowsFailures: false, thenNames: String.new(""), catchNames: String.new(""), finallyNames: String.new("") };
    }

    # Bus::findBatch(): loads the batch `id` into `out`, which holds a
    # Batch such as Batch.empty(&queue) (destroy it after); false when
    # there is none.
    frame findBatch(this: *Queue, id: string, out: *Batch) ret bool {
        local db: *SQLite = this.batchDatabase();
        local row: Statement = db.prepare("SELECT id, name, total_jobs, pending_jobs, failed_jobs, coalesce(options, '{}'), coalesce(cancelled_at, 0), created_at, coalesce(finished_at, 0) FROM job_batches WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id);
        if (!row.step()) {
            return false;
        }
        local batch: Batch = Batch { queue: this, id: String.new(row.text(0)), name: String.new(row.text(1)), totalJobs: row.integer(2), pendingJobs: row.integer(3), failedJobs: row.integer(4), failedJobIds: Array<String>.new(1), allowsFailures: false, cancelledAt: row.integer(6), createdAt: row.integer(7), finishedAt: row.integer(8) };
        local options: *BatchOptions = JSON.parse<BatchOptions>(row.text(5));
        if (options != nullptr) {
            batch.allowsFailures = options.allowFailures;
            JSON.free<BatchOptions>(options);
        }
        local ids: Statement = db.prepare("SELECT value FROM job_batches, json_each(job_batches.failed_job_ids) WHERE job_batches.id = ?");
        local idsOwner: *Statement = &ids;
        defer idsOwner.close();
        ids.bindText(1, id);
        loop (ids.step()) {
            batch.failedJobIds.push(String.new(ids.text(0)));
        }
        out.destroy();
        *out = batch;
        return true;
    }

    frame loadBatch(this: *Queue, id: string) ret Batch {
        local batch: Batch = Batch.empty(this);
        if (!this.findBatch(id, &batch)) {
            throw "The batch no longer exists";
        }
        return batch;
    }

    frame batchCancelled(this: *Queue, id: string) ret bool {
        local row: Statement = this.batchDatabase().prepare("SELECT cancelled_at IS NOT NULL FROM job_batches WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id);
        return row.step() && (row.integer(0) != 0);
    }

    frame cancelBatch(this: *Queue, id: string) {
        local row: Statement = this.batchDatabase().prepare("UPDATE job_batches SET cancelled_at = ?, finished_at = ? WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        local now: long = this.clock();
        row.bindInt(1, now).bindInt(2, now).bindText(3, id);
        row.step();
    }

    frame batchOptions(this: *Queue, id: string) ret *BatchOptions {
        local row: Statement = this.batchDatabase().prepare("SELECT coalesce(options, '{}') FROM job_batches WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id);
        if (!row.step()) {
            return nullptr;
        }
        return JSON.parse<BatchOptions>(row.text(0));
    }

    # Runs each registered callback named in the comma-separated `names`.
    frame runBatchCallbacks(this: *Queue, names: string, batch: *Batch, error: string) {
        if ((names == nullptr) || (names[0] == 0)) {
            return;
        }
        local list: String = String.new(names);
        local parts: Array<String> = list.split(',');
        list.destroy();
        local failure: string = nullptr;
        loop (local i: int = 0; i < parts.len(); i = i + 1) {
            local index: int = this.findBatchCallback(parts.getRef(i).toString());
            if ((failure == nullptr) && (index >= 0)) {
                local callback: BatchCallback = this.batchCallbacks.get(index);
                try {
                    callback.run(batch, error);
                } catch (message: string) {
                    failure = message;
                }
            }
            parts.getRef(i).destroy();
        }
        parts.destroy();
        if (failure != nullptr) {
            throw failure;
        }
    }

    # Batch::recordSuccessfulJob: one fewer pending job; the batch finishes
    # and its then callbacks run when none are left, and its finally
    # callbacks run once every job has run exactly once.
    frame recordSuccessfulJob(this: *Queue, id: string, jobUuid: string) {
        local db: *SQLite = this.batchDatabase();
        local row: Statement = db.prepare("UPDATE job_batches SET pending_jobs = pending_jobs - 1, failed_job_ids = (SELECT json_group_array(value) FROM json_each(job_batches.failed_job_ids) WHERE value <> ?) WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, jobUuid).bindText(2, id);
        row.step();
        local batch: Batch = Batch.empty(this);
        local batchOwner: *Batch = &batch;
        defer batchOwner.destroy();
        if (!this.findBatch(id, &batch)) {
            return;
        }
        if (batch.pendingJobs == 0) {
            local finish: Statement = db.prepare("UPDATE job_batches SET finished_at = ? WHERE id = ?");
            local finishOwner: *Statement = &finish;
            defer finishOwner.close();
            finish.bindInt(1, this.clock()).bindText(2, id);
            finish.step();
            batch.finishedAt = this.clock();
        }
        local options: *BatchOptions = this.batchOptions(id);
        if (options == nullptr) {
            return;
        }
        try {
            if (batch.pendingJobs == 0) {
                this.runBatchCallbacks(options.thenCallbacks, &batch, "");
            }
            if ((batch.pendingJobs - batch.failedJobs) == 0) {
                this.runBatchCallbacks(options.finallyCallbacks, &batch, "");
            }
        } catch (message: string) {
            JSON.free<BatchOptions>(options);
            throw message;
        }
        JSON.free<BatchOptions>(options);
    }

    # Batch::recordFailedJob: the first failure cancels a batch that does
    # not allow failures and runs the catch callbacks; finally callbacks run
    # once every job has run exactly once.
    frame recordFailedJob(this: *Queue, id: string, jobUuid: string, error: string) {
        local db: *SQLite = this.batchDatabase();
        local row: Statement = db.prepare("UPDATE job_batches SET failed_jobs = failed_jobs + 1, failed_job_ids = CASE WHEN EXISTS (SELECT 1 FROM json_each(job_batches.failed_job_ids) WHERE value = ?) THEN failed_job_ids ELSE json_insert(failed_job_ids, '$[#]', ?) END WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, jobUuid).bindText(2, jobUuid).bindText(3, id);
        row.step();
        local options: *BatchOptions = this.batchOptions(id);
        if (options == nullptr) {
            return;
        }
        local batch: Batch = Batch.empty(this);
        local batchOwner: *Batch = &batch;
        defer batchOwner.destroy();
        try {
            if (this.findBatch(id, &batch)) {
                if ((batch.failedJobs == 1) && !options.allowFailures) {
                    this.cancelBatch(id);
                    batch.cancelledAt = this.clock();
                    batch.finishedAt = batch.cancelledAt;
                }
                if (batch.failedJobs == 1) {
                    this.runBatchCallbacks(options.catchCallbacks, &batch, error);
                }
                if ((batch.pendingJobs - batch.failedJobs) == 0) {
                    this.runBatchCallbacks(options.finallyCallbacks, &batch, "");
                }
            }
        } catch (message: string) {
            JSON.free<BatchOptions>(options);
            throw message;
        }
        JSON.free<BatchOptions>(options);
    }

    frame clearPushed(this: *Queue) {
        loop (local i: int = 0; i < this.pushed.len(); i = i + 1) {
            this.pushed.getRef(i).destroy();
        }
        this.pushed.clear();
    }

    # Queue::fake(): jobs are recorded instead of queued or run, for the
    # assertions below. Faking again forgets the recorded jobs.
    frame fake(this: *Queue) {
        this.faked = true;
        this.clearPushed();
    }

    # The recorded jobs (Queue::pushed()); borrowed.
    frame pushedJobs(this: *Queue) ret *Array<PushedJob> {
        return &this.pushed;
    }

    frame pushedCount(this: *Queue, name: string) ret int {
        local count: int = 0;
        loop (local i: int = 0; i < this.pushed.len(); i = i + 1) {
            if (strcmp(this.pushed.getRef(i).job.toString(), name) == 0) {
                count = count + 1;
            }
        }
        return count;
    }

    frame failAssertion(this: *Queue, prefix: string, name: string, suffix: string) {
        local message: StringBuilder = StringBuilder.new(96);
        message.append(prefix);
        message.append(name);
        message.append(suffix);
        local text: string = ownedCopy(message.toString());
        message.destroy();
        throw text;
    }

    frame assertPushed(this: *Queue, name: string) {
        if (this.pushedCount(name) == 0) {
            this.failAssertion("The expected [", name, "] job was not pushed.");
        }
    }

    # assertPushed with a callback: some `name` job must satisfy `matches`.
    frame assertPushedWhere(this: *Queue, name: string, matches: Lambda<bool>(*PushedJob)) {
        loop (local i: int = 0; i < this.pushed.len(); i = i + 1) {
            local job: *PushedJob = this.pushed.getRef(i);
            if ((strcmp(job.job.toString(), name) == 0) && matches(job)) {
                return;
            }
        }
        this.failAssertion("The expected [", name, "] job was not pushed.");
    }

    # As in Laravel, a job pushed without a queue name does not match
    # "default" here.
    frame assertPushedOn(this: *Queue, queue: string, name: string) {
        loop (local i: int = 0; i < this.pushed.len(); i = i + 1) {
            local job: *PushedJob = this.pushed.getRef(i);
            if ((strcmp(job.job.toString(), name) == 0) && (strcmp(job.queue.toString(), queue) == 0)) {
                return;
            }
        }
        this.failAssertion("The expected [", name, "] job was not pushed.");
    }

    frame assertPushedTimes(this: *Queue, name: string, times: int) {
        local count: int = this.pushedCount(name);
        if (count != times) {
            local suffix: StringBuilder = StringBuilder.new(64);
            suffix.append("] job was pushed ");
            suffix.appendInt(count);
            suffix.append(" times instead of ");
            suffix.appendInt(times);
            suffix.append(" times.");
            local text: String = String.new(suffix.toString());
            suffix.destroy();
            local owner: *String = &text;
            defer owner.destroy();
            this.failAssertion("The expected [", name, text.toString());
        }
    }

    frame assertNotPushed(this: *Queue, name: string) {
        if (this.pushedCount(name) > 0) {
            this.failAssertion("The unexpected [", name, "] job was pushed.");
        }
    }

    frame assertNothingPushed(this: *Queue) {
        if (this.pushed.len() == 0) {
            return;
        }
        local message: StringBuilder = StringBuilder.new(96);
        message.append("The following jobs were pushed unexpectedly:\n\n- ");
        loop (local i: int = 0; i < this.pushed.len(); i = i + 1) {
            local name: string = this.pushed.getRef(i).job.toString();
            local seen: bool = false;
            loop (local j: int = 0; j < i; j = j + 1) {
                if (strcmp(this.pushed.getRef(j).job.toString(), name) == 0) {
                    seen = true;
                }
            }
            if (!seen) {
                if (i > 0) {
                    message.append("\n- ");
                }
                message.append(name);
            }
        }
        message.append("\n");
        local text: string = ownedCopy(message.toString());
        message.destroy();
        throw text;
    }

    frame assertCount(this: *Queue, expected: int) {
        if (this.pushed.len() != expected) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Expected ");
            message.appendInt(expected);
            message.append(" jobs to be pushed, but found ");
            message.appendInt(this.pushed.len());
            message.append(" instead.");
            local text: string = ownedCopy(message.toString());
            message.destroy();
            throw text;
        }
    }

    # `chain` lists the job names chained after `name`, comma-separated.
    frame assertPushedWithChain(this: *Queue, name: string, chain: string) {
        this.assertPushed(name);
        loop (local i: int = 0; i < this.pushed.len(); i = i + 1) {
            local job: *PushedJob = this.pushed.getRef(i);
            if ((strcmp(job.job.toString(), name) == 0) && (strcmp(job.chain.toString(), chain) == 0)) {
                return;
            }
        }
        throw "The expected chain was not pushed.";
    }

    frame assertPushedWithoutChain(this: *Queue, name: string) {
        this.assertPushedWithChain(name, "");
    }

    frame record(this: *Queue, name: string, data: string, options: *JobOptions, chained: *Array<ChainedJob>) {
        local chain: StringBuilder = StringBuilder.new(32);
        if (chained != nullptr) {
            loop (local i: int = 0; i < chained.len(); i = i + 1) {
                if (i > 0) {
                    chain.appendChar(',');
                }
                chain.append(chained.getRef(i).job);
            }
        }
        local queueName: string = options.queue;
        if (queueName == nullptr) {
            queueName = "";
        }
        this.pushed.push(PushedJob { job: String.new(name), data: String.new(data), queue: String.new(queueName), delay: options.delay, chain: String.new(chain.toString()) });
        chain.destroy();
    }

    frame useClock(this: *Queue, clock: Func<long>()) {
        this.clock = clock;
    }

    # The cache (borrowed) whose locks keep unique jobs unique, as the
    # default cache store does in Laravel.
    frame useCache(this: *Queue, cache: *Cache) {
        this.cache = cache;
    }

    frame uniqueCache(this: *Queue) ret *Cache {
        if (this.cache == nullptr) {
            throw "Unique jobs need a cache: call useCache() first";
        }
        return this.cache;
    }

    # Force-releases the unique lock `key` (UniqueLock::release).
    frame releaseUnique(this: *Queue, key: string) {
        local lock: CacheLock = this.uniqueCache().lock(key, 0);
        local owner: *CacheLock = &lock;
        defer owner.destroy();
        lock.forceRelease();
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
        this.handlers.push(JobHandler { name: String.new(name), run: run, release: release, failed: noFailed });
    }

    # The job's failed() method: `handler(data, exception)` runs when the
    # registered job `name` fails for good (out of tries, or fail()). An
    # exception it throws is ignored, so the worker keeps going.
    frame onFailure(this: *Queue, name: string, handler: Lambda<void>(string, string)) {
        local index: int = this.find(name);
        if (index < 0) {
            throw "The job is not registered";
        }
        this.handlers.getRef(index).failed = handler;
    }

    frame runFailedHandler(this: *Queue, name: string, data: string, exception: string) {
        local index: int = this.find(name);
        if (index < 0) {
            return;
        }
        local handler: Lambda<void>(string, string) = this.handlers.get(index).failed;
        try {
            handler(data, exception);
        } catch {
        }
    }

    # Starts the running job's context, returning the one it replaces (a
    # job may dispatch sync jobs).
    frame enterJob(this: *Queue, uuid: string, attempts: long, batchId: string) ret JobContext {
        local saved: JobContext = this.current;
        this.current = JobContext.begin(uuid, attempts, batchId);
        return saved;
    }

    # Ends the running job's context and returns it; the caller destroys it.
    frame leaveJob(this: *Queue, saved: JobContext) ret JobContext {
        local finished: JobContext = this.current;
        this.current = saved;
        return finished;
    }

    # InteractsWithQueue::attempts(): the running job's attempt, 1 when
    # no job is running.
    frame attempts(this: *Queue) ret long {
        if (!this.current.active) {
            return 1;
        }
        return this.current.attempts;
    }

    # The running job's uuid, or "" when no job is running.
    frame jobId(this: *Queue) ret string {
        if (!this.current.active) {
            return "";
        }
        return this.current.uuid.toString();
    }

    # InteractsWithQueue::release(): once the handler returns, the running
    # job goes back on its queue for `delay` seconds. Its chain, batch and
    # unique lock wait for the next attempt. On the sync connection the
    # job is not run again.
    frame release(this: *Queue, delay: long) {
        if (this.current.active) {
            this.current.released = true;
            this.current.releaseDelay = delay;
        }
    }

    # InteractsWithQueue::delete(): the running job is removed when the
    # handler returns, as a successful job is.
    frame delete(this: *Queue) {
        if (this.current.active) {
            this.current.deleted = true;
        }
    }

    # InteractsWithQueue::fail(): once the handler returns, the running job
    # fails for good whatever tries remain, with `message` (nullptr: a
    # ManuallyFailedException). Its chain stops and its batch records the
    # failure.
    frame fail(this: *Queue, message: string) {
        if (!this.current.active) {
            return;
        }
        this.current.failed = true;
        if (message == nullptr) {
            this.current.failure.assign(MANUALLY_FAILED);
        } else {
            this.current.failure.assign(message);
        }
    }

    # Batchable::batch(): loads the running job's batch into `out` (a Batch
    # such as Batch.empty(&queue); destroy it after). False when no batched
    # job is running or its batch no longer exists.
    frame currentBatch(this: *Queue, out: *Batch) ret bool {
        if (!this.current.active || (this.current.batchId.length == 0)) {
            return false;
        }
        local id: String = this.current.batchId.clone();
        local owner: *String = &id;
        defer owner.destroy();
        return this.findBatch(id.toString(), out);
    }

    # InteractsWithQueue: whether the running job was released, deleted or
    # failed.
    frame isReleased(this: *Queue) ret bool {
        return this.current.active && this.current.released;
    }

    frame isDeleted(this: *Queue) ret bool {
        return this.current.active && this.current.deleted;
    }

    frame hasFailed(this: *Queue) ret bool {
        return this.current.active && this.current.failed;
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

    # Queues the job `name` with `data`; returns its UUID, or an empty
    # string when a unique job's lock is already held and nothing was queued.
    frame pushRaw(this: *Queue, name: string, data: string, options: *JobOptions) ret String {
        return this.pushJob(name, data, options, nullptr, nullptr, nullptr);
    }

    frame pushJob(this: *Queue, name: string, data: string, options: *JobOptions, chained: *Array<ChainedJob>, batchId: string, chainCatch: string) ret String {
        if (!validName(name) || (data == nullptr) || (options.delay < 0) || (options.tries < 0) || (options.backoff < 0) || (options.uniqueFor < 0)) {
            throw "Invalid job";
        }
        local uniqueKey: StringBuilder = StringBuilder.new(64);
        local keyOwner: *StringBuilder = &uniqueKey;
        defer keyOwner.destroy();
        if (options.unique && (!this.faked || (this.cache != nullptr))) {
            uniqueKey.append("laravel_unique_job:");
            uniqueKey.append(name);
            uniqueKey.append(":");
            if (options.uniqueId != nullptr) {
                uniqueKey.append(options.uniqueId);
            }
            local lock: CacheLock = this.uniqueCache().lock(uniqueKey.toString(), options.uniqueFor);
            local acquired: bool = lock.get();
            lock.destroy();
            if (!acquired) {
                return String.new("");
            }
        }
        local uuid: String = newUuid();
        if (this.faked) {
            this.record(name, data, options, chained);
            return uuid;
        }
        if (this.sync) {
            local batched: bool = (batchId != nullptr) && (batchId[0] != 0);
            try {
                if (options.unique && options.uniqueUntilProcessing) {
                    this.releaseUnique(uniqueKey.toString());
                }
                if (!batched || !this.batchCancelled(batchId)) {
                    local delay: long = 0;
                    local saved: JobContext = this.enterJob(uuid.toString(), 1, batchId);
                    local outcome: int = OUTCOME_RAN;
                    try {
                        outcome = this.runThrough(name, data, 0, &delay);
                    } catch (problem: string) {
                        local abandoned: JobContext = this.leaveJob(saved);
                        abandoned.destroy();
                        throw problem;
                    }
                    local state: JobContext = this.leaveJob(saved);
                    local stateOwner: *JobContext = &state;
                    defer stateOwner.destroy();
                    if (state.failed) {
                        # fail(): the job's failed() runs and its chain stops,
                        # without an exception for the dispatcher.
                        if (options.unique) {
                            this.releaseUnique(uniqueKey.toString());
                        }
                        if (batched) {
                            this.recordFailedJob(batchId, uuid.toString(), state.failure.toString());
                        }
                        this.runFailedHandler(name, data, state.failure.toString());
                        this.runChainCallbacks(chainCatch, state.failure.toString());
                        return uuid;
                    }
                    if (state.released || (outcome == OUTCOME_RELEASED) || (outcome == OUTCOME_RELEASED_AFTER_EXCEPTION)) {
                        # A released sync job is not run again.
                        return uuid;
                    }
                }
            } catch (message: string) {
                if (options.unique) {
                    this.releaseUnique(uniqueKey.toString());
                }
                if (batched) {
                    this.recordFailedJob(batchId, uuid.toString(), message);
                }
                this.runFailedHandler(name, data, message);
                this.runChainCallbacks(chainCatch, message);
                uuid.destroy();
                throw message;
            }
            if (batched) {
                this.recordSuccessfulJob(batchId, uuid.toString());
            }
            if (options.unique && !options.uniqueUntilProcessing) {
                this.releaseUnique(uniqueKey.toString());
            }
            if ((chained != nullptr) && (chained.len() > 0)) {
                try {
                    this.dispatchNext(chained, chainCatch);
                } catch (message: string) {
                    uuid.destroy();
                    throw message;
                }
            }
            return uuid;
        }
        local none: Array<ChainedJob> = Array<ChainedJob>.new(1);
        local noneOwner: *Array<ChainedJob> = &none;
        defer noneOwner.destroy();
        local rest: *Array<ChainedJob> = &none;
        if (chained != nullptr) {
            rest = chained;
        }
        local payload: JobPayload = JobPayload { uuid: uuid.toString(), displayName: name, job: name, maxTries: options.tries, backoff: options.backoff, data: data, chained: *rest, uniqueKey: uniqueKey.toString(), uniqueUntilProcessing: options.uniqueUntilProcessing, batchId: batchId, chainCatch: chainCatch };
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

    # Dispatches the first job of `chained` carrying the rest of the chain
    # (dispatchNextJobInChain).
    frame dispatchNext(this: *Queue, chained: *Array<ChainedJob>, chainCatch: string) {
        local next: ChainedJob = chained.get(0);
        local rest: Array<ChainedJob> = Array<ChainedJob>.new(chained.len());
        local restOwner: *Array<ChainedJob> = &rest;
        defer restOwner.destroy();
        loop (local i: int = 1; i < chained.len(); i = i + 1) {
            rest.push(chained.get(i));
        }
        local options: JobOptions = JobOptions.defaults();
        if ((next.queue != nullptr) && (next.queue[0] != 0)) {
            options.queue = next.queue;
        }
        options.delay = next.delay;
        options.tries = next.tries;
        options.backoff = next.backoff;
        local uuid: String = this.pushJob(next.job, next.data, &options, &rest, nullptr, chainCatch);
        uuid.destroy();
    }

    # Bus::chain(): jobs that run one after another, each queued when the
    # one before it succeeds. A job that fails for good ends the chain.
    frame chain(this: *Queue) ret PendingChain {
        return PendingChain { queue: this, jobs: Array<ChainedJob>.new(4), chainQueue: String.new(nullptr), firstDelay: 0, catchNames: String.new("") };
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
        local compact: string = JSON.minify(json.toString());
        defer free(cast<*void>(compact));
        return this.pushRaw(name, compact, options);
    }

    # Pending jobs on a queue, reserved ones included (Queue::size).
    frame size(this: *Queue, queue: string) ret long {
        if (this.faked) {
            local count: long = 0;
            loop (local i: int = 0; i < this.pushed.len(); i = i + 1) {
                local pushedOn: string = this.pushed.getRef(i).queue.toString();
                if ((strcmp(pushedOn, queue) == 0) || ((pushedOn[0] == 0) && (strcmp(queue, "default") == 0))) {
                    count = count + 1;
                }
            }
            return count;
        }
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

# A chain being built by Queue.chain(); destroy it after dispatch().
struct PendingChain {
    queue: *Queue,
    jobs: Array<ChainedJob>,
    chainQueue: String,
    firstDelay: long,
    catchNames: String,

    # Appends the job `name` with `data`.
    frame add(this: *PendingChain, name: string, data: string) ret *PendingChain {
        local options: JobOptions = JobOptions.defaults();
        return this.addWith(name, data, &options);
    }

    # Appends the job `name` with its own queue, delay, tries and backoff.
    frame addWith(this: *PendingChain, name: string, data: string, options: *JobOptions) ret *PendingChain {
        if (!validName(name) || (data == nullptr) || (options.delay < 0) || (options.tries < 0) || (options.backoff < 0)) {
            throw "Invalid job";
        }
        local queueName: string = nullptr;
        if (options.queue != nullptr) {
            queueName = ownedCopy(options.queue);
        }
        this.jobs.push(ChainedJob { job: ownedCopy(name), data: ownedCopy(data), queue: queueName, delay: options.delay, tries: options.tries, backoff: options.backoff });
        return this;
    }

    # Appends a T job serialized as JSON, for a handle<T>(name, ...) handler.
    frame addJob<T>(this: *PendingChain, name: string, job: *T) ret *PendingChain {
        local json: String = JSON.stringify<T>(job);
        local owner: *String = &json;
        defer owner.destroy();
        return this.add(name, json.toString());
    }

    # The queue for every job in the chain that does not name its own.
    frame onQueue(this: *PendingChain, name: string) ret *PendingChain {
        this.chainQueue.destroy();
        this.chainQueue = String.new(name);
        return this;
    }

    # Bus::chain()->catch(): the registered chain callback `callback` runs
    # with the exception of a job in the chain that fails for good.
    frame catchUsing(this: *PendingChain, callback: string) ret *PendingChain {
        if (this.queue.findChainCallback(callback) < 0) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Chain callback [");
            message.append(callback);
            message.append("] is not registered.");
            local text: string = ownedCopy(message.toString());
            message.destroy();
            throw text;
        }
        appendName(&this.catchNames, callback);
        return this;
    }

    # Delays the first job of the chain.
    frame delay(this: *PendingChain, seconds: long) ret *PendingChain {
        if (seconds < 0) {
            throw "Invalid job";
        }
        this.firstDelay = seconds;
        return this;
    }

    # Queues the first job; returns its UUID.
    frame dispatch(this: *PendingChain) ret String {
        if (this.jobs.len() == 0) {
            throw "A chain needs at least one job";
        }
        if (this.chainQueue.length > 0) {
            loop (local i: int = 0; i < this.jobs.len(); i = i + 1) {
                local entry: *ChainedJob = this.jobs.getRef(i);
                if (entry.queue == nullptr) {
                    entry.queue = ownedCopy(this.chainQueue.toString());
                }
            }
        }
        local first: ChainedJob = this.jobs.get(0);
        local rest: Array<ChainedJob> = Array<ChainedJob>.new(this.jobs.len());
        local restOwner: *Array<ChainedJob> = &rest;
        defer restOwner.destroy();
        loop (local i: int = 1; i < this.jobs.len(); i = i + 1) {
            rest.push(this.jobs.get(i));
        }
        local options: JobOptions = JobOptions.defaults();
        options.queue = first.queue;
        options.delay = first.delay + this.firstDelay;
        options.tries = first.tries;
        options.backoff = first.backoff;
        return this.queue.pushJob(first.job, first.data, &options, &rest, nullptr, this.catchNames.toString());
    }

    frame destroy(this: *PendingChain) {
        loop (local i: int = 0; i < this.jobs.len(); i = i + 1) {
            local entry: ChainedJob = this.jobs.get(i);
            free(cast<*void>(entry.job));
            free(cast<*void>(entry.data));
            if (entry.queue != nullptr) {
                free(cast<*void>(entry.queue));
            }
        }
        this.jobs.destroy();
        this.chainQueue.destroy();
        this.catchNames.destroy();
    }
}

# A job batch as stored in job_batches (Illuminate\Bus\Batch). Timestamps
# are 0 when unset. Destroy it after use.
struct Batch {
    queue: *Queue,
    id: String,
    name: String,
    totalJobs: long,
    pendingJobs: long,
    failedJobs: long,
    failedJobIds: Array<String>,
    allowsFailures: bool,
    cancelledAt: long,
    createdAt: long,
    finishedAt: long,

    frame empty(queue: *Queue) ret Batch {
        return Batch { queue: queue, id: String.new(""), name: String.new(""), totalJobs: 0, pendingJobs: 0, failedJobs: 0, failedJobIds: Array<String>.new(1), allowsFailures: false, cancelledAt: 0, createdAt: 0, finishedAt: 0 };
    }

    frame processedJobs(this: *Batch) ret long {
        return this.totalJobs - this.pendingJobs;
    }

    # The percentage of processed jobs, rounded.
    frame progress(this: *Batch) ret int {
        if (this.totalJobs <= 0) {
            return 0;
        }
        return cast<int>(((this.processedJobs() * 200) + this.totalJobs) / (this.totalJobs * 2));
    }

    frame finished(this: *Batch) ret bool {
        return this.finishedAt != 0;
    }

    frame cancelled(this: *Batch) ret bool {
        return this.cancelledAt != 0;
    }

    frame hasFailures(this: *Batch) ret bool {
        return this.failedJobs > 0;
    }

    # Cancels the batch: its remaining jobs are skipped.
    frame cancel(this: *Batch) {
        this.queue.cancelBatch(this.id.toString());
        this.cancelledAt = this.queue.clock();
        this.finishedAt = this.cancelledAt;
    }

    # Batch::add(): adds the job `name` with `data` to the batch, which
    # gains a pending job (and is no longer finished), queues it on the
    # batch's queue, and reloads the batch. A batched job adds jobs to its
    # own batch through Queue.currentBatch.
    frame add(this: *Batch, name: string, data: string) {
        local options: JobOptions = JobOptions.defaults();
        this.addWith(name, data, &options);
    }

    # Batch::add() for one job with its own queue, delay, tries and backoff.
    frame addWith(this: *Batch, name: string, data: string, options: *JobOptions) {
        if (!validName(name) || (data == nullptr) || (options.delay < 0) || (options.tries < 0) || (options.backoff < 0)) {
            throw "Invalid job";
        }
        if (this.queue.faked) {
            this.queue.record(name, data, options, nullptr);
            this.totalJobs = this.totalJobs + 1;
            this.pendingJobs = this.pendingJobs + 1;
            this.finishedAt = 0;
            return;
        }
        local settings: *BatchOptions = this.queue.batchOptions(this.id.toString());
        if (settings == nullptr) {
            throw "The batch no longer exists";
        }
        local job: JobOptions = *options;
        local queueName: String = String.new(settings.queue);
        local queueOwner: *String = &queueName;
        defer queueOwner.destroy();
        JSON.free<BatchOptions>(settings);
        if ((job.queue == nullptr) && (queueName.length > 0)) {
            job.queue = queueName.toString();
        }
        local row: Statement = this.queue.batchDatabase().prepare("UPDATE job_batches SET total_jobs = total_jobs + 1, pending_jobs = pending_jobs + 1, finished_at = NULL WHERE id = ?");
        row.bindText(1, this.id.toString());
        row.step();
        row.close();
        this.queue.pushJob(name, data, &job, nullptr, this.id.toString(), nullptr).destroy();
        this.fresh();
    }

    # Batch::add() for a T job serialized as JSON.
    frame addJob<T>(this: *Batch, name: string, job: *T) {
        local json: String = JSON.stringify<T>(job);
        local owner: *String = &json;
        defer owner.destroy();
        local compact: string = JSON.minify(json.toString());
        defer free(cast<*void>(compact));
        this.add(name, compact);
    }

    # Reloads the counts from job_batches.
    frame fresh(this: *Batch) {
        local id: String = String.new(this.id.toString());
        local owner: *String = &id;
        defer owner.destroy();
        local reloaded: Batch = this.queue.loadBatch(id.toString());
        this.destroy();
        *this = reloaded;
    }

    # Deletes the batch record.
    frame delete(this: *Batch) {
        local row: Statement = this.queue.batchDatabase().prepare("DELETE FROM job_batches WHERE id = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, this.id.toString());
        row.step();
    }

    frame destroy(this: *Batch) {
        this.id.destroy();
        this.name.destroy();
        loop (local i: int = 0; i < this.failedJobIds.len(); i = i + 1) {
            this.failedJobIds.getRef(i).destroy();
        }
        this.failedJobIds.destroy();
    }
}

frame appendName(list: *String, name: string) {
    local out: StringBuilder = StringBuilder.new(32);
    out.append(list.toString());
    if (list.length > 0) {
        out.appendChar(',');
    }
    out.append(name);
    list.destroy();
    *list = String.new(out.toString());
    out.destroy();
}

# A batch being built by Queue.batch(); destroy it after dispatch().
# Callbacks are named: register them with Queue.batchCallback.
struct PendingBatch {
    queue: *Queue,
    jobs: Array<ChainedJob>,
    batchName: String,
    chainQueue: String,
    allowsFailures: bool,
    thenNames: String,
    catchNames: String,
    finallyNames: String,

    frame add(this: *PendingBatch, name: string, data: string) ret *PendingBatch {
        local options: JobOptions = JobOptions.defaults();
        return this.addWith(name, data, &options);
    }

    frame addWith(this: *PendingBatch, name: string, data: string, options: *JobOptions) ret *PendingBatch {
        if (!validName(name) || (data == nullptr) || (options.delay < 0) || (options.tries < 0) || (options.backoff < 0)) {
            throw "Invalid job";
        }
        local queueName: string = nullptr;
        if (options.queue != nullptr) {
            queueName = ownedCopy(options.queue);
        }
        this.jobs.push(ChainedJob { job: ownedCopy(name), data: ownedCopy(data), queue: queueName, delay: options.delay, tries: options.tries, backoff: options.backoff });
        return this;
    }

    frame addJob<T>(this: *PendingBatch, name: string, job: *T) ret *PendingBatch {
        local json: String = JSON.stringify<T>(job);
        local owner: *String = &json;
        defer owner.destroy();
        return this.add(name, json.toString());
    }

    frame name(this: *PendingBatch, name: string) ret *PendingBatch {
        this.batchName.destroy();
        this.batchName = String.new(name);
        return this;
    }

    frame onQueue(this: *PendingBatch, name: string) ret *PendingBatch {
        this.chainQueue.destroy();
        this.chainQueue = String.new(name);
        return this;
    }

    # A failed job neither cancels the batch nor stops the others.
    frame allowFailures(this: *PendingBatch) ret *PendingBatch {
        this.allowsFailures = true;
        return this;
    }

    frame checkCallback(this: *PendingBatch, name: string) {
        if (this.queue.findBatchCallback(name) < 0) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("Batch callback [");
            message.append(name);
            message.append("] is not registered.");
            local text: string = ownedCopy(message.toString());
            message.destroy();
            throw text;
        }
    }

    # Runs when every job has succeeded.
    frame then(this: *PendingBatch, callback: string) ret *PendingBatch {
        this.checkCallback(callback);
        appendName(&this.thenNames, callback);
        return this;
    }

    # Runs on the first failure, with its exception message.
    frame catchUsing(this: *PendingBatch, callback: string) ret *PendingBatch {
        this.checkCallback(callback);
        appendName(&this.catchNames, callback);
        return this;
    }

    # Runs once every job has run, whether or not some failed.
    frame finally(this: *PendingBatch, callback: string) ret *PendingBatch {
        this.checkCallback(callback);
        appendName(&this.finallyNames, callback);
        return this;
    }

    # Stores the batch, queues its jobs and returns the batch.
    frame dispatch(this: *PendingBatch) ret Batch {
        local count: long = cast<long>(this.jobs.len());
        local queueName: string = nullptr;
        if (this.chainQueue.length > 0) {
            queueName = this.chainQueue.toString();
        }
        local id: String = newUuid();
        local idOwner: *String = &id;
        defer idOwner.destroy();
        if (this.queue.faked) {
            loop (local i: int = 0; i < this.jobs.len(); i = i + 1) {
                local job: ChainedJob = this.jobs.get(i);
                local options: JobOptions = JobOptions.defaults();
                options.queue = job.queue;
                if (options.queue == nullptr) {
                    options.queue = queueName;
                }
                options.delay = job.delay;
                this.queue.record(job.job, job.data, &options, nullptr);
            }
            local fakeBatch: Batch = Batch.empty(this.queue);
            fakeBatch.id.destroy();
            fakeBatch.id = String.new(id.toString());
            fakeBatch.name.destroy();
            fakeBatch.name = String.new(this.batchName.toString());
            fakeBatch.totalJobs = count;
            fakeBatch.pendingJobs = count;
            fakeBatch.allowsFailures = this.allowsFailures;
            fakeBatch.createdAt = this.queue.clock();
            return fakeBatch;
        }
        local db: *SQLite = this.queue.batchDatabase();
        local settings: BatchOptions = BatchOptions { allowFailures: this.allowsFailures, queue: queueName, thenCallbacks: this.thenNames.toString(), catchCallbacks: this.catchNames.toString(), finallyCallbacks: this.finallyNames.toString() };
        local json: String = JSON.stringify<BatchOptions>(&settings);
        local compact: string = JSON.minify(json.toString());
        json.destroy();
        local now: long = this.queue.clock();
        local row: Statement = db.prepare("INSERT INTO job_batches (id, name, total_jobs, pending_jobs, failed_jobs, failed_job_ids, options, cancelled_at, created_at, finished_at) VALUES (?, ?, ?, ?, 0, '[]', ?, NULL, ?, NULL)");
        row.bindText(1, id.toString()).bindText(2, this.batchName.toString()).bindInt(3, count).bindInt(4, count).bindText(5, compact).bindInt(6, now);
        row.step();
        row.close();
        free(cast<*void>(compact));
        if (count == 0) {
            # An empty batch finishes at once.
            local finish: Statement = db.prepare("UPDATE job_batches SET finished_at = ? WHERE id = ?");
            finish.bindInt(1, now).bindText(2, id.toString());
            finish.step();
            finish.close();
            local done: Batch = this.queue.loadBatch(id.toString());
            try {
                this.queue.runBatchCallbacks(this.thenNames.toString(), &done, "");
                this.queue.runBatchCallbacks(this.finallyNames.toString(), &done, "");
            } catch (message: string) {
                done.destroy();
                throw message;
            }
            return done;
        }
        loop (local i: int = 0; i < this.jobs.len(); i = i + 1) {
            local job: ChainedJob = this.jobs.get(i);
            local options: JobOptions = JobOptions.defaults();
            options.queue = job.queue;
            if (options.queue == nullptr) {
                options.queue = queueName;
            }
            options.delay = job.delay;
            options.tries = job.tries;
            options.backoff = job.backoff;
            this.queue.pushJob(job.job, job.data, &options, nullptr, id.toString(), nullptr).destroy();
        }
        return this.queue.loadBatch(id.toString());
    }

    frame destroy(this: *PendingBatch) {
        loop (local i: int = 0; i < this.jobs.len(); i = i + 1) {
            local entry: ChainedJob = this.jobs.get(i);
            free(cast<*void>(entry.job));
            free(cast<*void>(entry.data));
            if (entry.queue != nullptr) {
                free(cast<*void>(entry.queue));
            }
        }
        this.jobs.destroy();
        this.batchName.destroy();
        this.chainQueue.destroy();
        this.thenNames.destroy();
        this.catchNames.destroy();
        this.finallyNames.destroy();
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
        local unique: bool = (job.uniqueKey != nullptr) && (job.uniqueKey[0] != 0);
        if (unique && job.uniqueUntilProcessing) {
            this.queue.releaseUnique(job.uniqueKey);
        }
        local failure: string = nullptr;
        local unknown: StringBuilder = StringBuilder.new(64);
        local unknownOwner: *StringBuilder = &unknown;
        defer unknownOwner.destroy();
        local batched: bool = (job.batchId != nullptr) && (job.batchId[0] != 0);
        local maxTries: long = cast<long>(job.maxTries);
        if (maxTries <= 0) {
            maxTries = cast<long>(this.tries);
        }
        local outcome: int = OUTCOME_RAN;
        local delay: long = 0;
        local manual: bool = false;
        if ((maxTries > 0) && (attempts > maxTries)) {
            # A job released by middleware can run out of tries without
            # failing (MaxAttemptsExceededException).
            unknown.append(job.displayName);
            unknown.append(" has been attempted too many times.");
            failure = unknown.toString();
        } else if (batched && this.queue.batchCancelled(job.batchId)) {
            # A job of a cancelled batch is skipped, as SkipIfBatchCancelled
            # does, and counts as processed.
        } else if (this.queue.find(job.job) < 0) {
            unknown.append("Job [");
            unknown.append(job.job);
            unknown.append("] is not registered.");
            failure = unknown.toString();
        } else {
            local saved: JobContext = this.queue.enterJob(job.uuid, attempts, job.batchId);
            try {
                outcome = this.queue.runThrough(job.job, job.data, 0, &delay);
            } catch (message: string) {
                failure = message;
            } catch {
                failure = "The job threw a non-string exception.";
            }
            local state: JobContext = this.queue.leaveJob(saved);
            if (state.failed) {
                # fail() fails the job for good, even after an exception.
                unknown.clear();
                unknown.append(state.failure.toString());
                failure = unknown.toString();
                manual = true;
            } else if (state.released) {
                # release() wins over an exception thrown afterwards.
                failure = nullptr;
                outcome = OUTCOME_RELEASED;
                delay = state.releaseDelay;
            }
            state.destroy();
        }
        local failed: bool = false;
        if ((failure == nullptr) && ((outcome == OUTCOME_RELEASED) || (outcome == OUTCOME_RELEASED_AFTER_EXCEPTION))) {
            # Released by middleware: the job stays queued with its chain,
            # batch and unique lock.
            this.releaseJob(id, delay);
            if (outcome == OUTCOME_RELEASED) {
                this.log(job.displayName, "DONE");
            } else {
                this.log(job.displayName, "FAIL");
            }
        } else if (failure == nullptr) {
            this.deleteJob(id);
            this.log(job.displayName, "DONE");
            if (unique && !job.uniqueUntilProcessing) {
                this.queue.releaseUnique(job.uniqueKey);
            }
            if (batched) {
                this.queue.recordSuccessfulJob(job.batchId, job.uuid);
            }
            if (job.chained.len() > 0) {
                this.queue.dispatchNext(&job.chained, job.chainCatch);
            }
        } else {
            local backoff: long = job.backoff;
            if (backoff <= 0) {
                backoff = this.backoff;
            }
            if (manual || ((maxTries > 0) && (attempts >= maxTries))) {
                this.failJob(id, queueName, payload.toString(), job.uuid, failure);
                failed = true;
                if (unique) {
                    this.queue.releaseUnique(job.uniqueKey);
                }
                if (batched) {
                    this.queue.recordFailedJob(job.batchId, job.uuid, failure);
                }
                this.queue.runFailedHandler(job.job, job.data, failure);
                this.queue.runChainCallbacks(job.chainCatch, failure);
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

# Deletes the job_batches rows matching `condition` (one ? for `before`).
frame pruneWhere(db: *SQLite, condition: string, before: long) ret long {
    local sql: StringBuilder = StringBuilder.new(96);
    sql.append("DELETE FROM job_batches WHERE ");
    sql.append(condition);
    local row: Statement = db.prepare(sql.toString());
    sql.destroy();
    local owner: *Statement = &row;
    defer owner.close();
    row.bindInt(1, before);
    row.step();
    return cast<long>(db.changes());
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
        console.register("queue:retry-batch", "Retry the failed jobs for a batch <id>", this.retryBatch);
        console.register("queue:prune-batches", "Prune stale entries from the batches database [--hours=24] [--unfinished=H] [--cancelled=H]", this.pruneBatches);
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

    frame retryBatch(this: *QueueCommands, argc: int, argv: *string) ret int {
        if (argc != 1) {
            printf("Usage: queue:retry-batch <id>\n");
            return 2;
        }
        local db: SQLite = this.connect();
        local dbOwner: *SQLite = &db;
        defer dbOwner.close();
        local queue: Queue = Queue.database(&db);
        local queueOwner: *Queue = &queue;
        defer queueOwner.destroy();
        local batch: Batch = Batch.empty(&queue);
        local batchOwner: *Batch = &batch;
        defer batchOwner.destroy();
        if (!queue.findBatch(argv[0], &batch)) {
            printf("Unable to find a batch with ID [%s].\n", argv[0]);
            return 1;
        }
        if (batch.failedJobIds.len() == 0) {
            printf("The given batch does not contain any failed jobs.\n");
            return 1;
        }
        printf("Pushing failed queue jobs of the batch [%s] back onto the queue.\n", argv[0]);
        local code: int = 0;
        db.exec("BEGIN IMMEDIATE");
        loop (local i: int = 0; i < batch.failedJobIds.len(); i = i + 1) {
            local uuid: string = batch.failedJobIds.getRef(i).toString();
            if (this.retryOne(&db, uuid)) {
                printf("  %s DONE\n", uuid);
            } else {
                printf("  %s FAIL\n", uuid);
                code = 1;
            }
        }
        db.exec("COMMIT");
        return code;
    }

    frame pruneBatches(this: *QueueCommands, argc: int, argv: *string) ret int {
        local hours: string = "24";
        local unfinished: string = nullptr;
        local cancelled: string = nullptr;
        loop (local i: int = 0; i < argc; i = i + 1) {
            local value: string = optionValue(argv[i], "--hours");
            if (value != nullptr) {
                hours = value;
                continue;
            }
            value = optionValue(argv[i], "--unfinished");
            if (value != nullptr) {
                unfinished = value;
                continue;
            }
            value = optionValue(argv[i], "--cancelled");
            if (value != nullptr) {
                cancelled = value;
                continue;
            }
            printf("Usage: queue:prune-batches [--hours=24] [--unfinished=H] [--cancelled=H]\n");
            return 2;
        }
        if (!positiveNumber(hours) || ((unfinished != nullptr) && !positiveNumber(unfinished)) || ((cancelled != nullptr) && !positiveNumber(cancelled))) {
            printf("Usage: queue:prune-batches [--hours=24] [--unfinished=H] [--cancelled=H]\n");
            return 2;
        }
        local db: SQLite = this.connect();
        local dbOwner: *SQLite = &db;
        defer dbOwner.close();
        local now: long = time(nullptr);
        printf("%ld entries deleted.\n", pruneWhere(&db, "finished_at IS NOT NULL AND finished_at < ?", now - (cast<long>(atoi(hours)) * 3600)));
        if (unfinished != nullptr) {
            printf("%ld unfinished entries deleted.\n", pruneWhere(&db, "finished_at IS NULL AND created_at < ?", now - (cast<long>(atoi(unfinished)) * 3600)));
        }
        if (cancelled != nullptr) {
            printf("%ld cancelled entries deleted.\n", pruneWhere(&db, "cancelled_at IS NOT NULL AND created_at < ?", now - (cast<long>(atoi(cancelled)) * 3600)));
        }
        return 0;
    }
}
