# Laravel's email verification (Illuminate\Auth\MustVerifyEmail and
# friends): the `verified` middleware (EnsureEmailIsVerified), the
# VerifyEmail notification and its temporary signed URL, the
# EmailVerificationRequest's authorize/fulfill, the Verified event, and
# the SendEmailVerificationNotification listener's check.

import [Request], [Response], [HttpMethod], [MiddlewareNext], [MiddlewareArguments] from "./index.bpl";
import [Session], previousUrl from "./session.bpl";
import localRedirectPath, prefersJson from "./src/responses.bpl";
import configLookup from "./src/config_store.bpl";
import [Events] from "./events.bpl";
import [Notification] from "./notifications.bpl";
import [UrlGenerator] from "./url.bpl";
import [JsonKind], [JsonValue] from "bpl-json";
import [Map] from "std/map.bpl";
import [Option] from "std/option.bpl";
import [Sha1] from "std/sha1.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, strcmp from "std/c.bpl";

export [EmailVerification];
export [Verified];

# Illuminate\Auth\Events\Verified.
struct Verified<TUser> {
    user: *TUser,
}

# hash_equals: equal length and bytes, compared without an early exit.
frame verificationEquals(known: string, given: string) ret bool {
    if ((known == nullptr) || (given == nullptr)) {
        return false;
    }
    local i: int = 0;
    local difference: int = 0;
    loop ((known[i] != 0) && (given[i] != 0)) {
        difference = difference | (cast<int>(known[i]) ^ cast<int>(given[i]));
        i = i + 1;
    }
    return (difference == 0) && (known[i] == 0) && (given[i] == 0);
}

# config('auth.verification.expire', 60).
frame verificationExpireMinutes() ret long {
    local value: *JsonValue = configLookup("auth.verification.expire");
    if ((value != nullptr) && (value.kind == JsonKind.Number)) {
        return value.integer;
    }
    return 60;
}

frame verificationUnauthorized(req: *Request, res: *Response, message: string) {
    if (prefersJson(req)) {
        local body: StringBuilder = StringBuilder.new(64);
        body.append("{\"message\":\"");
        body.append(message);
        body.append("\"}");
        res.status(403).json(body.toString());
        body.destroy();
    } else {
        res.status(403).html(message);
    }
}

# Email verification for users of type TUser (MustVerifyEmail). `user`
# resolves the request's user, such as a SessionGuard's bound `user`;
# `key` is getKey(), `email` getEmailForVerification(), `verified`
# hasVerifiedEmail(), `markVerified` markEmailAsVerified() and `release`
# frees a resolved user. `urls` is borrowed.
struct EmailVerification<TUser> {
    urls: *UrlGenerator,
    user: Lambda<Option<TUser>>(*Request),
    key: Func<string>(*TUser),
    email: Func<string>(*TUser),
    verified: Func<bool>(*TUser),
    markVerified: Lambda<void>(*TUser),
    release: Func<void>(*TUser),
    events: *Events,
    # Minutes a verification link stays valid (auth.verification.expire).
    expire: long,

    frame new(urls: *UrlGenerator, user: Lambda<Option<TUser>>(*Request), key: Func<string>(*TUser), email: Func<string>(*TUser), verified: Func<bool>(*TUser), markVerified: Lambda<void>(*TUser), release: Func<void>(*TUser)) ret EmailVerification<TUser> {
        return EmailVerification<TUser> { urls: urls, user: user, key: key, email: email, verified: verified, markVerified: markVerified, release: release, events: nullptr, expire: verificationExpireMinutes() };
    }

    # Dispatches Verified when fulfill() marks a user verified.
    frame setDispatcher(this: *EmailVerification<TUser>, events: *Events) {
        this.events = events;
    }

    frame setExpire(this: *EmailVerification<TUser>, minutes: long) {
        this.expire = minutes;
    }

    # VerifyEmail::verificationUrl: the temporary signed
    # `verification.verify` route with `id` (the key) and `hash`
    # (sha1 of the email), valid for the expire minutes.
    frame verificationUrl(this: *EmailVerification<TUser>, user: *TUser) ret String {
        local hash: string = Sha1.hex(this.email(user));
        local parameters: Map<string, string> = Map<string, string>.new();
        parameters.set("id", this.key(user));
        parameters.set("hash", hash);
        try {
            local url: String = this.urls.temporarySignedRoute("verification.verify", this.expire * 60, &parameters, true);
            parameters.destroy();
            free(cast<*void>(hash));
            return url;
        } catch (message: string) {
            parameters.destroy();
            free(cast<*void>(hash));
            throw message;
        }
        return String.new(nullptr);
    }

    # The VerifyEmail notification's mail message for `user`.
    frame notification(this: *EmailVerification<TUser>, user: *TUser) ret Notification {
        local url: String = this.verificationUrl(user);
        local notification: Notification = Notification.new("Illuminate\\Auth\\Notifications\\VerifyEmail");
        notification.via("mail").subject("Verify Email Address").line("Please click the button below to verify your email address.").action("Verify Email Address", url.toString()).line("If you did not create an account, no further action is required.");
        url.destroy();
        return notification;
    }

    # SendEmailVerificationNotification: true when a newly registered
    # user should receive the VerifyEmail notification.
    frame shouldSendNotification(this: *EmailVerification<TUser>, user: *TUser) ret bool {
        return !this.verified(user);
    }

    # EnsureEmailIsVerified, aliased as `verified`: a guest or an
    # unverified user gets a 403 "Your email address is not verified." as
    # JSON, otherwise Redirect::guest to the `verification.notice` route
    # (or the route named by the middleware argument, `verified:name`).
    frame ensureVerified(this: *EmailVerification<TUser>, req: *Request, res: *Response, next: MiddlewareNext, args: *MiddlewareArguments) {
        local found: Option<TUser> = this.user(req);
        local passes: bool = false;
        match (found) {
            Option<TUser>.Some(current) => {
                local user: TUser = current;
                try {
                    passes = this.verified(&user);
                } catch (message: string) {
                    this.release(&user);
                    throw message;
                }
                this.release(&user);
            },
            Option<TUser>.None => {
            },
        };
        if (passes) {
            next();
            return;
        }
        if (prefersJson(req)) {
            res.status(403).json("{\"message\":\"Your email address is not verified.\"}");
            return;
        }
        local routeName: string = "verification.notice";
        if ((args != nullptr) && (args.len() > 0) && (args.get(0)[0] != 0)) {
            routeName = args.get(0);
        }
        local target: String = this.urls.route(routeName, nullptr, true);
        local targetOwner: *String = &target;
        defer targetOwner.destroy();
        # Redirector::guest remembers where the user was going.
        local current: *Session = cast<*Session>(req.session_context);
        if (current != nullptr) {
            local requested: string = req.requestTarget();
            if ((req.method == HttpMethod.GET) && localRedirectPath(requested)) {
                current.put("url.intended", requested);
            } else {
                local previous: String = previousUrl(req, res, "/");
                current.put("url.intended", previous.toString());
                previous.destroy();
            }
        }
        res.redirect(target.toString());
    }

    # EmailVerificationRequest::authorize: the route's `id` is the user's
    # key and its `hash` the sha1 of the user's email.
    frame authorize(this: *EmailVerification<TUser>, req: *Request, user: *TUser) ret bool {
        local id: string = req.getParam("id").unwrapOr("");
        local hash: string = req.getParam("hash").unwrapOr("");
        if (!verificationEquals(this.key(user), id)) {
            return false;
        }
        local expected: string = Sha1.hex(this.email(user));
        local matches: bool = verificationEquals(expected, hash);
        free(cast<*void>(expected));
        return matches;
    }

    # The `verification.verify` route's EmailVerificationRequest: a guest
    # or a request that fails authorize() gets the 403 "This action is
    # unauthorized." and false. Otherwise fulfill() marks an unverified
    # user verified, dispatches Verified, and true is returned so the
    # route can redirect. Pair the route with the `auth` and `signed`
    # middleware, as Laravel does.
    frame fulfill(this: *EmailVerification<TUser>, req: *Request, res: *Response) ret bool {
        local found: Option<TUser> = this.user(req);
        local fulfilled: bool = false;
        match (found) {
            Option<TUser>.Some(current) => {
                local user: TUser = current;
                try {
                    if (this.authorize(req, &user)) {
                        fulfilled = true;
                        if (!this.verified(&user)) {
                            this.markVerified(&user);
                            if (this.events != nullptr) {
                                local event: Verified<TUser> = Verified<TUser> { user: &user };
                                this.events.dispatch<Verified<TUser>>(&event);
                            }
                        }
                    }
                } catch (message: string) {
                    this.release(&user);
                    throw message;
                }
                this.release(&user);
            },
            Option<TUser>.None => {
            },
        };
        if (!fulfilled) {
            verificationUnauthorized(req, res, "This action is unauthorized.");
        }
        return fulfilled;
    }
}
