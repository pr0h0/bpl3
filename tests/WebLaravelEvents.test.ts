import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

// Typed listeners (bound methods and frames), a stoppable listener, named
// and wildcard listeners, forgetting, partial and full fakes, and every
// assertion's Laravel message.
const probe = String.raw`import [Events] from "bpl-laravel/events";
import printf from "std/c.bpl";

struct OrderShipped {
    id: int,
}

struct UserRegistered {
    name: string,
}

struct Mailer {
    sent: int,

    frame onShipped(this: *Mailer, event: *OrderShipped) {
        this.sent = this.sent + event.id;
        printf("mail order %d\n", event.id);
    }
}

frame audit(event: *OrderShipped) ret bool {
    printf("audit %d\n", event.id);
    return event.id != 2;
}

frame late(event: *OrderShipped) {
    printf("late %d\n", event.id);
}

frame welcome(event: *UserRegistered) {
    printf("welcome %s\n", event.name);
}

frame logNamed(name: string, payload: string) {
    printf("named %s %s\n", name, payload);
}

frame expect(events: *Events, label: string, check: Lambda<void>(*Events)) {
    try {
        check(events);
        printf("%s: ok\n", label);
    } catch (message: string) {
        printf("%s: %s\n", label, message);
    }
}

frame assertShipped(events: *Events) {
    events.assertDispatched<OrderShipped>();
}
frame assertShippedTwice(events: *Events) {
    events.assertDispatchedTimes<OrderShipped>(2);
}
frame assertNoUser(events: *Events) {
    events.assertNotDispatched<UserRegistered>();
}
frame assertNothing(events: *Events) {
    events.assertNothingDispatched();
}
frame assertNamed(events: *Events) {
    events.assertDispatchedNamed("user.login");
}

frame main() ret int {
    local events: Events = Events.new();
    local mailer: Mailer = Mailer { sent: 0 };
    events.listen<OrderShipped>(mailer.onShipped);
    events.listenStoppable<OrderShipped>(audit);
    events.listen<OrderShipped>(late);
    events.listen<UserRegistered>(welcome);
    events.listenNamed("user.*", logNamed);
    events.listenNamed("user.login", logNamed);
    local one: OrderShipped = OrderShipped { id: 1 };
    local two: OrderShipped = OrderShipped { id: 2 };
    printf("completed=%d\n", cast<int>(events.dispatch<OrderShipped>(&one)));
    printf("completed=%d\n", cast<int>(events.dispatch<OrderShipped>(&two)));
    printf("sent=%d\n", mailer.sent);
    local user: UserRegistered = UserRegistered { name: "ada" };
    events.dispatch<UserRegistered>(&user);
    events.dispatchNamed("user.login", "42");
    events.dispatchNamed("order.paid", "7");
    printf("has=%d,%d,%d\n", cast<int>(events.hasListeners<OrderShipped>()), cast<int>(events.hasNamedListeners("user.logout")), cast<int>(events.hasNamedListeners("order.paid")));
    events.forget<OrderShipped>();
    events.forgetNamed("user.*");
    printf("after forget=%d,%d\n", cast<int>(events.hasListeners<OrderShipped>()), cast<int>(events.hasNamedListeners("user.logout")));
    events.dispatch<OrderShipped>(&one);

    events.fakeOnly<UserRegistered>();
    events.listen<OrderShipped>(late);
    events.dispatch<OrderShipped>(&one);
    events.dispatch<UserRegistered>(&user);
    printf("faked users=%d orders=%d\n", events.dispatched<UserRegistered>(), events.dispatched<OrderShipped>());
    events.unfake();
    events.fake();
    expect(&events, "nothing", assertNothing);
    events.dispatch<OrderShipped>(&one);
    events.dispatch<OrderShipped>(&two);
    events.dispatchNamed("user.login", "1");
    expect(&events, "shipped", assertShipped);
    expect(&events, "twice", assertShippedTwice);
    events.dispatch<OrderShipped>(&two);
    expect(&events, "twice", assertShippedTwice);
    expect(&events, "no user", assertNoUser);
    events.dispatch<UserRegistered>(&user);
    expect(&events, "no user", assertNoUser);
    expect(&events, "named", assertNamed);
    expect(&events, "nothing", assertNothing);
    events.unfake();
    expect(&events, "shipped", assertShipped);
    events.destroy();
    return 0;
}
`;

const expected = `mail order 1
audit 1
late 1
completed=1
mail order 2
audit 2
completed=0
sent=3
welcome ada
named user.login 42
named user.login 42
has=1,1,0
after forget=0,0
late 1
faked users=1 orders=0
nothing: ok
shipped: ok
twice: ok
twice: The expected [OrderShipped] event was dispatched 3 times instead of 2 times.
no user: ok
no user: The unexpected [UserRegistered] event was dispatched.
named: ok
nothing: 5 unexpected events were dispatched.
shipped: The expected [OrderShipped] event was not dispatched.
`;

test("Laravel event dispatcher, named events and fakes", () => {
  const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-events-"));
  try {
    const exe = buildNative(probe, dir);
    const run = spawnSync(exe, [], { encoding: "utf8", timeout: 10_000 });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toBe(expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
