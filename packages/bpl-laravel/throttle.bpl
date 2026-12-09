# Laravel's ThrottleRequests route middleware and named rate limiters
# (RateLimiter::for with Limit::perMinute(...)->by(...)), over the cache
# RateLimiter.

import [Request], [Response], [MiddlewareNext], [MiddlewareArguments] from "./index.bpl";
import [Cache], [RateLimiter] from "./cache.bpl";
import prefersJson from "./src/responses.bpl";
import [Array] from "std/array.bpl";
import [Md5] from "std/md5.bpl";
import [Option] from "std/option.bpl";
import [Sha1] from "std/sha1.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import atoi, free, strcmp from "std/c.bpl";

export [Limit];
export [ThrottleRequests];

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

struct NamedLimiter {
    name: String,
    resolve: Lambda<Limit>(*Request),
}

frame noUser(_req: *Request) ret Option<String> {
    return Option<String>.None;
}

frame appendNumber(out: *StringBuilder, value: long) {
    local digits: char[24];
    local length: int = 0;
    local rest: long = value;
    if (rest < 0) {
        out.appendChar('-');
        rest = -rest;
    }
    loop {
        digits[length] = cast<char>(48 + cast<int>(rest % 10));
        length = length + 1;
        rest = rest / 10;
        if (rest == 0) {
            break;
        }
    }
    loop (length > 0) {
        length = length - 1;
        out.appendChar(digits[length]);
    }
}

frame numeric(text: string) ret bool {
    if ((text == nullptr) || (text[0] == 0)) {
        return false;
    }
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if ((text[i] < '0') || (text[i] > '9')) {
            return false;
        }
    }
    return true;
}

# ThrottleRequests: alias it with
# app.aliasParameterizedMiddleware("throttle", throttle.handle) and use
# "throttle:60,1" (attempts, decay minutes, optional key prefix) or
# "throttle:api" for a limiter defined with define("api", ...).
struct ThrottleRequests {
    limiter: RateLimiter,
    named: Array<NamedLimiter>,
    user: Lambda<Option<String>>(*Request),

    frame new(cache: *Cache) ret ThrottleRequests {
        return ThrottleRequests { limiter: RateLimiter.new(cache), named: Array<NamedLimiter>.new(2), user: noUser };
    }

    frame destroy(this: *ThrottleRequests) {
        loop (local i: int = 0; i < this.named.len(); i = i + 1) {
            this.named.getRef(i).name.destroy();
        }
        this.named.destroy();
    }

    # RateLimiter::for(name, callback): the callback returns the Limit
    # for a request.
    frame define(this: *ThrottleRequests, name: string, resolve: Lambda<Limit>(*Request)) {
        if ((name == nullptr) || (name[0] == 0) || numeric(name) || (this.find(name) >= 0)) {
            throw "Invalid or duplicate rate limiter name";
        }
        this.named.push(NamedLimiter { name: String.new(name), resolve: resolve });
    }

    frame find(this: *ThrottleRequests, name: string) ret int {
        loop (local i: int = 0; i < this.named.len(); i = i + 1) {
            if (strcmp(this.named.getRef(i).name.toString(), name) == 0) {
                return i;
            }
        }
        return -1;
    }

    # The authenticated user's identifier for request signatures, such as
    # a SessionGuard's id; guests are limited by IP address.
    frame resolveUserUsing(this: *ThrottleRequests, user: Lambda<Option<String>>(*Request)) {
        this.user = user;
    }

    # resolveRequestSignature: sha1 of the user id, or of "|<ip>".
    frame signature(this: *ThrottleRequests, req: *Request, out: *StringBuilder) {
        local identifier: Option<String> = this.user(req);
        local digest: string = nullptr;
        if (identifier.isSome()) {
            local id: String = identifier.unwrap();
            digest = Sha1.hex(id.toString());
            id.destroy();
        } else {
            local source: StringBuilder = StringBuilder.new(48);
            source.appendChar('|');
            source.append(req.peerAddress());
            digest = Sha1.hex(source.toString());
            source.destroy();
        }
        out.append(digest);
        free(cast<*void>(digest));
    }

    frame handle(this: *ThrottleRequests, req: *Request, res: *Response, next: MiddlewareNext, args: *MiddlewareArguments) {
        local key: StringBuilder = StringBuilder.new(64);
        local keyOwner: *StringBuilder = &key;
        defer keyOwner.destroy();
        local maxAttempts: long = 60;
        local decaySeconds: long = 60;
        local first: string = nullptr;
        if (args.len() > 0) {
            first = args.get(0);
        }
        if ((args.len() == 1) && !numeric(first) && (this.find(first) >= 0)) {
            local named: NamedLimiter = this.named.get(this.find(first));
            local limit: Limit = named.resolve(req);
            local limitOwner: *Limit = &limit;
            defer limitOwner.destroy();
            if (limit.unlimited) {
                next();
                return;
            }
            local source: StringBuilder = StringBuilder.new(64);
            source.append(first);
            source.append(limit.key.toString());
            local digest: string = Md5.hex(source.toString());
            source.destroy();
            key.append(digest);
            free(cast<*void>(digest));
            maxAttempts = limit.maxAttempts;
            decaySeconds = limit.decaySeconds;
        } else {
            if ((args.len() > 3) || ((first != nullptr) && !numeric(first)) || ((args.len() > 1) && !numeric(args.get(1)))) {
                throw "Invalid throttle middleware arguments";
            }
            if (first != nullptr) {
                maxAttempts = cast<long>(atoi(first));
            }
            if (args.len() > 1) {
                decaySeconds = 60 * cast<long>(atoi(args.get(1)));
            }
            if (args.len() > 2) {
                key.append(args.get(2));
            }
            this.signature(req, &key);
        }
        local limitText: StringBuilder = StringBuilder.new(16);
        local limitOwner: *StringBuilder = &limitText;
        defer limitOwner.destroy();
        appendNumber(&limitText, maxAttempts);
        if (this.limiter.tooManyAttempts(key.toString(), maxAttempts)) {
            local retryAfter: long = this.limiter.availableIn(key.toString());
            local retry: StringBuilder = StringBuilder.new(16);
            local retryOwner: *StringBuilder = &retry;
            defer retryOwner.destroy();
            appendNumber(&retry, retryAfter);
            local reset: StringBuilder = StringBuilder.new(16);
            local resetOwner: *StringBuilder = &reset;
            defer resetOwner.destroy();
            appendNumber(&reset, this.limiter.cache.now() + retryAfter);
            res.setHeader("X-RateLimit-Limit", limitText.toString()).setHeader("X-RateLimit-Remaining", "0").setHeader("Retry-After", retry.toString()).setHeader("X-RateLimit-Reset", reset.toString());
            if (prefersJson(req)) {
                res.status(429).json("{\"message\":\"Too Many Attempts.\"}");
            } else {
                res.status(429).html("Too Many Attempts.");
            }
            return;
        }
        this.limiter.hit(key.toString(), decaySeconds);
        local remaining: StringBuilder = StringBuilder.new(16);
        local remainingOwner: *StringBuilder = &remaining;
        defer remainingOwner.destroy();
        appendNumber(&remaining, this.limiter.remaining(key.toString(), maxAttempts));
        res.setHeader("X-RateLimit-Limit", limitText.toString()).setHeader("X-RateLimit-Remaining", remaining.toString());
        next();
    }
}
