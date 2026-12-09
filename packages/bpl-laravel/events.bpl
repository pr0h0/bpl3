# Laravel's event dispatcher. Typed events are structs: listeners are
# registered for a struct type and receive a borrowed pointer to the
# dispatched value, as Laravel listeners receive the event object. Named
# events (Event::dispatch('user.login', ...)) carry a string payload, and
# their listeners may use `*` wildcards. fake() records events instead of
# running listeners, with Laravel's assertions. listenQueued registers a
# ShouldQueue listener that runs on a queue worker.

import [Queue], [JobOptions] from "./queue.bpl";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import [TypeInfo] from "std/reflection.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, memcpy, strcmp from "std/c.bpl";

export [Events];

struct EventListener {
    # The event struct type, or nullptr for a named listener.
    info: *TypeInfo,
    # The event name or wildcard pattern of a named listener.
    pattern: String,
    # The listener's name (its Laravel class), or "" for an anonymous one.
    name: String,
    typed: Lambda<bool>(ulong),
    named: Lambda<void>(string, string),
    release: Lambda<void>(),
}

struct RecordedEvent {
    info: *TypeInfo,
    name: String,
}

struct ListenerAdapter<T> {
    handler: Lambda<void>(*T),

    frame call(this: *ListenerAdapter<T>, address: ulong) ret bool {
        this.handler(cast<*T>(address));
        return true;
    }

    frame release(this: *ListenerAdapter<T>) {
        free(cast<*void>(this));
    }
}

struct StoppableAdapter<T> {
    handler: Lambda<bool>(*T),

    frame call(this: *StoppableAdapter<T>, address: ulong) ret bool {
        return this.handler(cast<*T>(address));
    }

    frame release(this: *StoppableAdapter<T>) {
        free(cast<*void>(this));
    }
}

# A ShouldQueue listener: dispatching the event pushes a job named after
# the listener carrying the event as JSON, and the queue's worker runs
# the handler registered under that name.
struct QueuedListenerAdapter<T> {
    queue: *Queue,
    name: String,
    queueName: String,
    options: JobOptions,

    frame call(this: *QueuedListenerAdapter<T>, address: ulong) ret bool {
        local options: JobOptions = this.options;
        if (!this.queueName.isEmpty()) {
            options.queue = this.queueName.toString();
        }
        local id: String = this.queue.dispatch<T>(this.name.toString(), cast<*T>(address), &options);
        id.destroy();
        return true;
    }

    frame release(this: *QueuedListenerAdapter<T>) {
        this.name.destroy();
        this.queueName.destroy();
        free(cast<*void>(this));
    }
}

frame noTyped(_address: ulong) ret bool {
    return true;
}

frame noNamed(_name: string, _payload: string) {
}

frame noRelease() {
}

frame sameEventType(left: *TypeInfo, right: *TypeInfo) ret bool {
    if ((left == nullptr) || (right == nullptr)) {
        return left == right;
    }
    return (left == right) || (strcmp(left.name, right.name) == 0);
}

# Str::is: `*` matches any run of characters, everything else literally.
frame wildcardMatches(pattern: string, value: string) ret bool {
    local p: int = 0;
    local v: int = 0;
    local star: int = -1;
    local resume: int = 0;
    loop (value[v] != 0) {
        if ((pattern[p] != 0) && (pattern[p] != '*') && (pattern[p] == value[v])) {
            p = p + 1;
            v = v + 1;
        } else if (pattern[p] == '*') {
            star = p;
            resume = v;
            p = p + 1;
        } else if (star >= 0) {
            p = star + 1;
            resume = resume + 1;
            v = resume;
        } else {
            return false;
        }
    }
    loop (pattern[p] == '*') {
        p = p + 1;
    }
    return pattern[p] == 0;
}

struct Events {
    listeners: Array<EventListener>,
    recorded: Array<RecordedEvent>,
    faked: Array<*TypeInfo>,
    fakedNames: Array<String>,
    fakeAll: bool,
    dispatching: int,

    frame new() ret Events {
        return Events { listeners: Array<EventListener>.new(4), recorded: Array<RecordedEvent>.new(0), faked: Array<*TypeInfo>.new(0), fakedNames: Array<String>.new(0), fakeAll: false, dispatching: 0 };
    }

    frame destroy(this: *Events) {
        loop (local i: int = 0; i < this.listeners.len(); i = i + 1) {
            local listener: EventListener = this.listeners.get(i);
            listener.release();
            listener.pattern.destroy();
            listener.name.destroy();
        }
        this.listeners.destroy();
        this.clearRecorded();
        this.recorded.destroy();
        this.faked.destroy();
        loop (local k: int = 0; k < this.fakedNames.len(); k = k + 1) {
            this.fakedNames.getRef(k).destroy();
        }
        this.fakedNames.destroy();
    }

    frame clearRecorded(this: *Events) {
        loop (local i: int = 0; i < this.recorded.len(); i = i + 1) {
            this.recorded.getRef(i).name.destroy();
        }
        this.recorded.clear();
    }

    frame add(this: *Events, listener: EventListener) {
        if (this.dispatching > 0) {
            listener.release();
            listener.pattern.destroy();
            listener.name.destroy();
            throw "Cannot change listeners while an event is dispatched";
        }
        this.listeners.push(listener);
    }

    # Runs `handler` for every dispatched T, in registration order.
    frame listen<T>(this: *Events, handler: Lambda<void>(*T)) {
        local adapter: *ListenerAdapter<T> = cast<*ListenerAdapter<T>>(malloc(sizeof<ListenerAdapter<T>>()));
        if (adapter == nullptr) {
            throw "Cannot allocate event listener";
        }
        *adapter = ListenerAdapter<T> { handler: handler };
        this.add(EventListener { info: typeof<T>(), pattern: String.new(""), name: String.new(""), typed: adapter.call, named: noNamed, release: adapter.release });
    }

    # Like listen, but returning false stops later listeners from running,
    # as a Laravel listener returning false stops propagation.
    frame listenStoppable<T>(this: *Events, handler: Lambda<bool>(*T)) {
        local adapter: *StoppableAdapter<T> = cast<*StoppableAdapter<T>>(malloc(sizeof<StoppableAdapter<T>>()));
        if (adapter == nullptr) {
            throw "Cannot allocate event listener";
        }
        *adapter = StoppableAdapter<T> { handler: handler };
        this.add(EventListener { info: typeof<T>(), pattern: String.new(""), name: String.new(""), typed: adapter.call, named: noNamed, release: adapter.release });
    }

    # Like listen, under a name (the listener's Laravel class) that
    # assertListening can check.
    frame listenAs<T>(this: *Events, name: string, handler: Lambda<void>(*T)) {
        local adapter: *ListenerAdapter<T> = cast<*ListenerAdapter<T>>(malloc(sizeof<ListenerAdapter<T>>()));
        if (adapter == nullptr) {
            throw "Cannot allocate event listener";
        }
        *adapter = ListenerAdapter<T> { handler: handler };
        this.add(EventListener { info: typeof<T>(), pattern: String.new(""), name: String.new(name), typed: adapter.call, named: noNamed, release: adapter.release });
    }

    # A queued (ShouldQueue) listener named `name`. Dispatching a T pushes
    # a `name` job with the event serialized as JSON onto `queue` (with
    # `options`: queue name, delay, tries, backoff), and `queue`'s workers
    # run `handler` with the decoded event, as Laravel's CallQueuedListener
    # does. `queue` is borrowed and must outlive these events; the queue
    # name is copied and the other option strings are borrowed. A faked
    # dispatcher records the event without queueing the listener.
    frame listenQueued<T>(this: *Events, queue: *Queue, name: string, handler: Lambda<void>(*T), options: *JobOptions) {
        if ((name == nullptr) || (name[0] == 0)) {
            throw "Invalid listener name";
        }
        local adapter: *QueuedListenerAdapter<T> = cast<*QueuedListenerAdapter<T>>(malloc(sizeof<QueuedListenerAdapter<T>>()));
        if (adapter == nullptr) {
            throw "Cannot allocate event listener";
        }
        local queueName: string = "";
        if (options.queue != nullptr) {
            queueName = options.queue;
        }
        *adapter = QueuedListenerAdapter<T> { queue: queue, name: String.new(name), queueName: String.new(queueName), options: *options };
        adapter.options.queue = nullptr;
        queue.handle<T>(name, handler);
        this.add(EventListener { info: typeof<T>(), pattern: String.new(""), name: String.new(name), typed: adapter.call, named: noNamed, release: adapter.release });
    }

    # Runs `handler(name, payload)` for named events matching `pattern`,
    # which may contain `*` wildcards ("user.*").
    frame listenNamed(this: *Events, pattern: string, handler: Lambda<void>(string, string)) {
        if ((pattern == nullptr) || (pattern[0] == 0)) {
            throw "Invalid event name";
        }
        this.add(EventListener { info: nullptr, pattern: String.new(pattern), name: String.new(""), typed: noTyped, named: handler, release: noRelease });
    }

    frame isFaked(this: *Events, info: *TypeInfo, name: string) ret bool {
        if (this.fakeAll) {
            return true;
        }
        if (info != nullptr) {
            loop (local i: int = 0; i < this.faked.len(); i = i + 1) {
                if (sameEventType(this.faked.get(i), info)) {
                    return true;
                }
            }
            return false;
        }
        loop (local k: int = 0; k < this.fakedNames.len(); k = k + 1) {
            if (wildcardMatches(this.fakedNames.getRef(k).toString(), name)) {
                return true;
            }
        }
        return false;
    }

    frame record(this: *Events, info: *TypeInfo, name: string) {
        this.recorded.push(RecordedEvent { info: info, name: String.new(name) });
    }

    # Dispatches `event` (borrowed for the call) to the listeners of T.
    # Returns false when a stoppable listener stopped propagation. A
    # listener's exception propagates to the caller, as in Laravel.
    frame dispatch<T>(this: *Events, event: *T) ret bool {
        local info: *TypeInfo = typeof<T>();
        if (this.isFaked(info, info.name)) {
            this.record(info, info.name);
            return true;
        }
        local address: ulong = cast<ulong>(event);
        this.dispatching = this.dispatching + 1;
        local completed: bool = true;
        try {
            loop (local i: int = 0; i < this.listeners.len(); i = i + 1) {
                local listener: EventListener = this.listeners.get(i);
                if ((listener.info != nullptr) && sameEventType(listener.info, info)) {
                    if (!listener.typed(address)) {
                        completed = false;
                        break;
                    }
                }
            }
        } catch (message: string) {
            this.dispatching = this.dispatching - 1;
            throw message;
        }
        this.dispatching = this.dispatching - 1;
        return completed;
    }

    # Dispatches a named event to every matching named listener.
    frame dispatchNamed(this: *Events, name: string, payload: string) {
        if ((name == nullptr) || (name[0] == 0)) {
            throw "Invalid event name";
        }
        if (this.isFaked(nullptr, name)) {
            this.record(nullptr, name);
            return;
        }
        this.dispatching = this.dispatching + 1;
        try {
            loop (local i: int = 0; i < this.listeners.len(); i = i + 1) {
                local listener: EventListener = this.listeners.get(i);
                if ((listener.info == nullptr) && wildcardMatches(listener.pattern.toString(), name)) {
                    listener.named(name, payload);
                }
            }
        } catch (message: string) {
            this.dispatching = this.dispatching - 1;
            throw message;
        }
        this.dispatching = this.dispatching - 1;
    }

    frame hasListeners<T>(this: *Events) ret bool {
        local info: *TypeInfo = typeof<T>();
        loop (local i: int = 0; i < this.listeners.len(); i = i + 1) {
            local listener: EventListener = this.listeners.get(i);
            if ((listener.info != nullptr) && sameEventType(listener.info, info)) {
                return true;
            }
        }
        return false;
    }

    frame hasNamedListeners(this: *Events, name: string) ret bool {
        loop (local i: int = 0; i < this.listeners.len(); i = i + 1) {
            local listener: EventListener = this.listeners.get(i);
            if ((listener.info == nullptr) && wildcardMatches(listener.pattern.toString(), name)) {
                return true;
            }
        }
        return false;
    }

    frame removeWhere(this: *Events, info: *TypeInfo, pattern: string) {
        if (this.dispatching > 0) {
            throw "Cannot change listeners while an event is dispatched";
        }
        local i: int = 0;
        loop (i < this.listeners.len()) {
            local listener: EventListener = this.listeners.get(i);
            local matches: bool = false;
            if (info != nullptr) {
                matches = (listener.info != nullptr) && sameEventType(listener.info, info);
            } else {
                matches = (listener.info == nullptr) && (strcmp(listener.pattern.toString(), pattern) == 0);
            }
            if (matches) {
                listener.release();
                listener.pattern.destroy();
                listener.name.destroy();
                this.listeners.removeAt(i);
            } else {
                i = i + 1;
            }
        }
    }

    # Removes every listener of T.
    frame forget<T>(this: *Events) {
        this.removeWhere(typeof<T>(), nullptr);
    }

    # Removes the listeners registered for exactly `pattern`.
    frame forgetNamed(this: *Events, pattern: string) {
        this.removeWhere(nullptr, pattern);
    }

    # Event::fake(): later dispatches are recorded instead of run.
    frame fake(this: *Events) {
        this.fakeAll = true;
    }

    # Event::fake([T::class]): only T is recorded; other events still run.
    frame fakeOnly<T>(this: *Events) {
        this.faked.push(typeof<T>());
    }

    # Event::fake(['user.*']) for named events.
    frame fakeNamed(this: *Events, pattern: string) {
        this.fakedNames.push(String.new(pattern));
    }

    # Stops faking and forgets the recorded events.
    frame unfake(this: *Events) {
        this.fakeAll = false;
        this.faked.clear();
        loop (local k: int = 0; k < this.fakedNames.len(); k = k + 1) {
            this.fakedNames.getRef(k).destroy();
        }
        this.fakedNames.clear();
        this.clearRecorded();
    }

    frame countRecorded(this: *Events, info: *TypeInfo, name: string) ret int {
        local count: int = 0;
        loop (local i: int = 0; i < this.recorded.len(); i = i + 1) {
            local event: RecordedEvent = this.recorded.get(i);
            if (info != nullptr) {
                if ((event.info != nullptr) && sameEventType(event.info, info)) {
                    count = count + 1;
                }
            } else if ((event.info == nullptr) && (strcmp(event.name.toString(), name) == 0)) {
                count = count + 1;
            }
        }
        return count;
    }

    # How many faked T events were dispatched.
    frame dispatched<T>(this: *Events) ret int {
        return this.countRecorded(typeof<T>(), nullptr);
    }

    frame dispatchedNamed(this: *Events, name: string) ret int {
        return this.countRecorded(nullptr, name);
    }

    frame assertDispatched<T>(this: *Events) {
        if (this.dispatched<T>() == 0) {
            throw this.message("The expected [", typeof<T>().name, "] event was not dispatched.");
        }
    }

    frame assertDispatchedTimes<T>(this: *Events, times: int) {
        local count: int = this.dispatched<T>();
        if (count != times) {
            local text: StringBuilder = StringBuilder.new(96);
            text.append("The expected [");
            text.append(typeof<T>().name);
            text.append("] event was dispatched ");
            text.appendInt(count);
            text.append(" times instead of ");
            text.appendInt(times);
            text.append(" times.");
            throw ownedMessage(&text);
        }
    }

    frame assertNotDispatched<T>(this: *Events) {
        if (this.dispatched<T>() > 0) {
            throw this.message("The unexpected [", typeof<T>().name, "] event was dispatched.");
        }
    }

    frame assertDispatchedNamed(this: *Events, name: string) {
        if (this.dispatchedNamed(name) == 0) {
            throw this.message("The expected [", name, "] event was not dispatched.");
        }
    }

    frame assertNotDispatchedNamed(this: *Events, name: string) {
        if (this.dispatchedNamed(name) > 0) {
            throw this.message("The unexpected [", name, "] event was dispatched.");
        }
    }

    # Event::assertListening(T::class, Listener::class): a listener named
    # `name` (listenAs or listenQueued) is registered for T.
    frame assertListening<T>(this: *Events, name: string) {
        local info: *TypeInfo = typeof<T>();
        loop (local i: int = 0; i < this.listeners.len(); i = i + 1) {
            local listener: EventListener = this.listeners.get(i);
            if ((listener.info != nullptr) && sameEventType(listener.info, info) && (strcmp(listener.name.toString(), name) == 0)) {
                return;
            }
        }
        local text: StringBuilder = StringBuilder.new(96);
        text.append("Event [");
        text.append(info.name);
        text.append("] does not have the [");
        text.append(name);
        text.append("] listener attached to it");
        throw ownedMessage(&text);
    }

    frame assertNothingDispatched(this: *Events) {
        if (this.recorded.len() > 0) {
            local text: StringBuilder = StringBuilder.new(64);
            text.appendInt(this.recorded.len());
            text.append(" unexpected events were dispatched.");
            throw ownedMessage(&text);
        }
    }

    frame message(this: *Events, before: string, name: string, after: string) ret string {
        local text: StringBuilder = StringBuilder.new(96);
        text.append(before);
        text.append(name);
        text.append(after);
        return ownedMessage(&text);
    }
}

# Copies a builder into a string for `throw` and destroys the builder.
# Thrown messages are not freed, as elsewhere in the package.
frame ownedMessage(text: *StringBuilder) ret string {
    local length: long = cast<long>(text.len());
    local copy: string = cast<string>(malloc(length + cast<long>(1)));
    if (copy == nullptr) {
        text.destroy();
        return "Assertion failed";
    }
    memcpy(cast<*void>(copy), cast<*void>(text.toString()), length + cast<long>(1));
    text.destroy();
    return copy;
}
