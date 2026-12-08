import [Request], [Response], [MiddlewareNext] from "./index.bpl";
import [Array] from "std/array.bpl";
import [Map] from "std/map.bpl";
import [Option] from "std/option.bpl";
import [JSON] from "std/json.bpl";
import [String] from "std/string.bpl";

export [Authorization];
export [Gate];
export [GateCheck];

struct AuthorizationError {
    message: string,
}

# The message is borrowed. Keep it alive while inspecting or sending the decision.
struct Authorization {
    allowed: bool,
    status: int,
    message: string,

    frame allow() ret Authorization {
        return Authorization { allowed: true, status: 200, message: nullptr };
    }

    frame deny(message: string) ret Authorization {
        return Authorization.denyWithStatus(403, message);
    }

    frame denyAsNotFound() ret Authorization {
        return Authorization.denyWithStatus(404, "Not found.");
    }

    frame denyWithStatus(status: int, message: string) ret Authorization {
        if ((status < 400) || (status > 499)) {
            throw "Authorization denials require an HTTP 4xx status";
        }
        return Authorization { allowed: false, status: status, message: message };
    }

    # Returns false after writing the denial. Allowed decisions leave the
    # response available to the caller.
    frame authorize(this: *Authorization, res: *Response) ret bool {
        if (this.allowed) {
            return true;
        }
        local message: string = this.message;
        if (message == nullptr) {
            message = "This action is unauthorized.";
        }
        local denied: AuthorizationError = AuthorizationError { message: message };
        local body: String = JSON.stringify<AuthorizationError>(&denied);
        local owner: *String = &body;
        defer owner.destroy();
        res.status(this.status).json(body.data);
        return false;
    }
}

struct GateAbility<TActor, TResource> {
    decide: Lambda<Authorization>(*TActor, *TResource),
    guests: bool,
}

struct GateBefore<TActor, TResource> {
    run: Lambda<Option<Authorization>>(*TActor, string, *TResource),
}

struct GateAfter<TActor, TResource> {
    run: Lambda<Option<Authorization>>(*TActor, string, *TResource, Option<Authorization>),
}

# Ability names and bound callbacks borrow their storage for the gate's lifetime.
struct Gate<TActor, TResource> {
    abilities: Map<string, GateAbility<TActor, TResource>>,
    before_checks: Array<GateBefore<TActor, TResource>>,
    after_checks: Array<GateAfter<TActor, TResource>>,

    frame new() ret Gate<TActor, TResource> {
        return Gate<TActor, TResource> { abilities: Map<string, GateAbility<TActor, TResource>>.new(), before_checks: Array<GateBefore<TActor, TResource>>.new(0), after_checks: Array<GateAfter<TActor, TResource>>.new(0) };
    }

    frame destroy(this: *Gate<TActor, TResource>) {
        this.abilities.destroy();
        this.before_checks.destroy();
        this.after_checks.destroy();
    }

    frame define(this: *Gate<TActor, TResource>, ability: string, decide: Lambda<Authorization>(*TActor, *TResource)) {
        this.register(ability, decide, false);
    }

    # The callback accepts a null actor when there is no authenticated user.
    frame defineForGuests(this: *Gate<TActor, TResource>, ability: string, decide: Lambda<Authorization>(*TActor, *TResource)) {
        this.register(ability, decide, true);
    }

    frame register(this: *Gate<TActor, TResource>, ability: string, decide: Lambda<Authorization>(*TActor, *TResource), guests: bool) {
        if ((ability == nullptr) || (ability[0] == 0)) {
            throw "Gate requires an ability name";
        }
        this.abilities.set(ability, GateAbility<TActor, TResource> { decide: decide, guests: guests });
    }

    frame before(this: *Gate<TActor, TResource>, check: Lambda<Option<Authorization>>(*TActor, string, *TResource)) {
        this.before_checks.push(GateBefore<TActor, TResource> { run: check });
    }

    frame after(this: *Gate<TActor, TResource>, check: Lambda<Option<Authorization>>(*TActor, string, *TResource, Option<Authorization>)) {
        this.after_checks.push(GateAfter<TActor, TResource> { run: check });
    }

    frame decide(this: *Gate<TActor, TResource>, ability: string, actor: *TActor, resource: *TResource) ret Option<Authorization> {
        if (actor != nullptr) {
            loop (local i: int = 0; i < this.before_checks.len(); i = i + 1) {
                local check: GateBefore<TActor, TResource> = this.before_checks.get(i);
                local result: Option<Authorization> = check.run(actor, ability, resource);
                if (result.isSome()) {
                    return result;
                }
            }
        }
        local found: Option<GateAbility<TActor, TResource>> = this.abilities.get(ability);
        if (found.isSome()) {
            local rule: GateAbility<TActor, TResource> = found.unwrap();
            if ((actor != nullptr) || rule.guests) {
                return Option<Authorization>.Some(rule.decide(actor, resource));
            }
        }
        return Option<Authorization>.None;
    }

    frame inspect(this: *Gate<TActor, TResource>, ability: string, actor: *TActor, resource: *TResource) ret Authorization {
        if (ability == nullptr) {
            return Authorization.deny(nullptr);
        }
        local result: Option<Authorization> = this.decide(ability, actor, resource);
        if (actor != nullptr) {
            loop (local i: int = 0; i < this.after_checks.len(); i = i + 1) {
                local check: GateAfter<TActor, TResource> = this.after_checks.get(i);
                local answer: Option<Authorization> = check.run(actor, ability, resource, result);
                if (!result.isSome()) {
                    result = answer;
                }
            }
        }
        return result.unwrapOr(Authorization.deny(nullptr));
    }

    frame allows(this: *Gate<TActor, TResource>, ability: string, actor: *TActor, resource: *TResource) ret bool {
        local decision: Authorization = this.inspect(ability, actor, resource);
        return decision.allowed;
    }

    frame denies(this: *Gate<TActor, TResource>, ability: string, actor: *TActor, resource: *TResource) ret bool {
        return !this.allows(ability, actor, resource);
    }
}

# Resolves an owned actor for the check. Both the gate and a present resource
# are borrowed. The request may represent a guest.
struct GateCheck<TActor, TResource> {
    gate: *Gate<TActor, TResource>,
    ability: string,
    resolve: Lambda<Option<TActor>>(*Request),
    release: Func<void>(*TActor),

    frame new(gate: *Gate<TActor, TResource>, ability: string, resolve: Lambda<Option<TActor>>(*Request), release: Func<void>(*TActor)) ret GateCheck<TActor, TResource> {
        if ((gate == nullptr) || (ability == nullptr) || (ability[0] == 0)) {
            throw "Gate check requires a gate and ability name";
        }
        return GateCheck<TActor, TResource> { gate: gate, ability: ability, resolve: resolve, release: release };
    }

    frame authorize(this: *GateCheck<TActor, TResource>, resource: *TResource, req: *Request, res: *Response) ret bool {
        local found: Option<TActor> = this.resolve(req);
        if (!found.isSome()) {
            local guest: Authorization = this.gate.inspect(this.ability, nullptr, resource);
            return guest.authorize(res);
        }
        local actor: TActor = found.unwrap();
        local release: Func<void>(*TActor) = this.release;
        defer release(&actor);
        local decision: Authorization = this.gate.inspect(this.ability, &actor, resource);
        return decision.authorize(res);
    }

    # Middleware for abilities that take no resource, such as create.
    frame handle(this: *GateCheck<TActor, TResource>, req: *Request, res: *Response, next: MiddlewareNext) {
        if (this.authorize(nullptr, req, res)) {
            next();
        }
    }
}
