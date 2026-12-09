import [Request], [Response], [HttpMethod], [MiddlewareNext] from "./index.bpl";
import [Cookies], [CookieOptions] from "bpl-express";
import [Entropy] from "std/entropy.bpl";
import [Session], session, previousUrl from "./session.bpl";
import localRedirectPath, prefersJson from "./src/responses.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import [Events] from "./events.bpl";
import free, malloc, memcpy, strlen from "std/c.bpl";

export [UserProvider];
export [SessionGuard];
export [Attempting];
export [Validated];
export [Failed];
export [Login];
export [Authenticated];
export [Logout];
export redirectIntended;

# Laravel's authentication events (Illuminate\Auth\Events), dispatched by
# a guard given an event dispatcher with setDispatcher. `guard` is the
# guard's name; users and credentials are borrowed for the dispatch.
struct Attempting<TCredentials> {
    guard: string,
    credentials: *TCredentials,
    remember: bool,
}

struct Validated<TUser> {
    guard: string,
    user: *TUser,
}

struct Failed<TCredentials> {
    guard: string,
    credentials: *TCredentials,
}

struct Login<TUser> {
    guard: string,
    user: *TUser,
    remember: bool,
}

struct Authenticated<TUser> {
    guard: string,
    user: *TUser,
}

# `user` is nullptr when nobody was logged in.
struct Logout<TUser> {
    guard: string,
    user: *TUser,
}

# sha1('Illuminate\Auth\SessionGuard'), the suffix of Laravel's
# remember-me cookie name: remember_{guard}_{sha1(SessionGuard::class)}.
global RECALLER_SUFFIX: string = "_59ba36addc2b2f9401580f014c7f58ea4e30989d";

# The provider transfers ownership of resolved users. Their identifiers are
# borrowed from the model while the guard writes the authenticated session.
struct UserProvider<TUser, TCredentials> {
    authenticate: Lambda<Option<TUser>>(*TCredentials),
    retrieve: Lambda<Option<TUser>>(string),
    identify: Func<string>(*TUser),
    release: Func<void>(*TUser),
    # Remember-me support (rememberUsing).
    remembers: bool,
    retrieveByToken: Lambda<Option<TUser>>(string, string),
    rememberToken: Func<string>(*TUser),
    updateRememberToken: Lambda<void>(*TUser, string),

    frame new(authenticate: Lambda<Option<TUser>>(*TCredentials), retrieve: Lambda<Option<TUser>>(string), identify: Func<string>(*TUser), release: Func<void>(*TUser)) ret UserProvider<TUser, TCredentials> {
        local provider: UserProvider<TUser, TCredentials>;
        provider.authenticate = authenticate;
        provider.retrieve = retrieve;
        provider.identify = identify;
        provider.release = release;
        provider.remembers = false;
        return provider;
    }

    # Enables "remember me", as Laravel's UserProvider retrieveByToken and
    # updateRememberToken with the user's getRememberToken:
    # - `retrieveByToken(id, token)` returns the user `id` whose
    #   remember_token is `token`;
    # - `rememberToken(user)` reads the user's token (borrowed; "" or
    #   nullptr when unset);
    # - `updateRememberToken(user, token)` stores a new token.
    # Call it before passing the provider to a SessionGuard.
    frame rememberUsing(this: *UserProvider<TUser, TCredentials>, retrieveByToken: Lambda<Option<TUser>>(string, string), rememberToken: Func<string>(*TUser), updateRememberToken: Lambda<void>(*TUser, string)) ret *UserProvider<TUser, TCredentials> {
        this.remembers = true;
        this.retrieveByToken = retrieveByToken;
        this.rememberToken = rememberToken;
        this.updateRememberToken = updateRememberToken;
        return this;
    }
}

# Str::random(60): a new remember token. The caller frees it.
frame randomToken(length: int) ret string {
    local alphabet: string = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    local out: StringBuilder = StringBuilder.new(length + 1);
    loop (local i: int = 0; i < length; i = i + 1) {
        out.appendChar(alphabet[cast<int>(Entropy.below(62))]);
    }
    local text: string = copyText(out.toString());
    out.destroy();
    return text;
}

frame copyText(text: string) ret string {
    local length: long = cast<long>(strlen(text));
    local copy: string = cast<string>(malloc(length + cast<long>(1)));
    if (copy == nullptr) {
        throw "Out of memory";
    }
    memcpy(cast<*void>(copy), cast<*void>(text), cast<ulong>(length + cast<long>(1)));
    return copy;
}

struct SessionGuard<TUser, TCredentials> {
    key: String,
    login_path: string,
    provider: UserProvider<TUser, TCredentials>,
    recaller: String,
    viaRememberKey: String,
    rememberOptions: CookieOptions,
    name: String,
    authenticatedKey: String,
    events: *Events,

    frame new(name: string, loginPath: string, provider: UserProvider<TUser, TCredentials>) ret SessionGuard<TUser, TCredentials> {
        if ((name == nullptr) || (name[0] == 0) || !localRedirectPath(loginPath)) {
            throw "Session guard requires a name and a local login path";
        }
        local key: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &key;
        defer owner.destroy();
        key.append("_auth.");
        key.append(name);
        local recaller: StringBuilder = StringBuilder.new(64);
        local recallerOwner: *StringBuilder = &recaller;
        defer recallerOwner.destroy();
        recaller.append("remember_");
        recaller.append(name);
        recaller.append(RECALLER_SUFFIX);
        local via: StringBuilder = StringBuilder.new(32);
        local viaOwner: *StringBuilder = &via;
        defer viaOwner.destroy();
        via.append("auth.via_remember.");
        via.append(name);
        local options: CookieOptions = CookieOptions.defaults();
        # Laravel's $rememberDuration: 576000 minutes (400 days).
        options.max_age = cast<long>(576000) * cast<long>(60);
        local authenticated: StringBuilder = StringBuilder.new(32);
        local authenticatedOwner: *StringBuilder = &authenticated;
        defer authenticatedOwner.destroy();
        authenticated.append("auth.authenticated.");
        authenticated.append(name);
        return SessionGuard<TUser, TCredentials> { key: String.new(key.toString()), login_path: loginPath, provider: provider, recaller: String.new(recaller.toString()), viaRememberKey: String.new(via.toString()), rememberOptions: options, name: String.new(name), authenticatedKey: String.new(authenticated.toString()), events: nullptr };
    }

    frame destroy(this: *SessionGuard<TUser, TCredentials>) {
        this.key.destroy();
        this.recaller.destroy();
        this.viaRememberKey.destroy();
        this.name.destroy();
        this.authenticatedKey.destroy();
    }

    # setDispatcher(): the guard dispatches Attempting, Validated, Failed,
    # Login, Authenticated and Logout on `events` (borrowed; it must
    # outlive the guard).
    frame setDispatcher(this: *SessionGuard<TUser, TCredentials>, events: *Events) {
        this.events = events;
    }

    frame getName(this: *SessionGuard<TUser, TCredentials>) ret string {
        return this.name.toString();
    }

    # Authenticated fires once per request, when the user is first set.
    frame fireAuthenticated(this: *SessionGuard<TUser, TCredentials>, req: *Request, user: *TUser) {
        if ((this.events == nullptr) || req.state.get(this.authenticatedKey.toString()).isSome()) {
            return;
        }
        req.setState(this.authenticatedKey.toString(), "1");
        local event: Authenticated<TUser> = Authenticated<TUser> { guard: this.name.toString(), user: user };
        this.events.dispatch<Authenticated<TUser>>(&event);
    }

    frame fireLogin(this: *SessionGuard<TUser, TCredentials>, user: *TUser, remember: bool) {
        if (this.events != nullptr) {
            local event: Login<TUser> = Login<TUser> { guard: this.name.toString(), user: user, remember: remember };
            this.events.dispatch<Login<TUser>>(&event);
        }
    }

    # The remember-me cookie's name: remember_{guard}_{sha1}.
    frame getRecallerName(this: *SessionGuard<TUser, TCredentials>) ret string {
        return this.recaller.toString();
    }

    # setRememberDuration(minutes): the remember-me cookie's lifetime.
    frame setRememberDuration(this: *SessionGuard<TUser, TCredentials>, minutes: long) {
        if (minutes <= 0) {
            throw "Invalid remember duration";
        }
        this.rememberOptions.max_age = minutes * cast<long>(60);
    }

    # The remember-me cookie's path, domain, Secure and SameSite settings
    # (the session cookie's, in Laravel). Its lifetime is kept.
    frame rememberCookie(this: *SessionGuard<TUser, TCredentials>, options: *CookieOptions) {
        local lifetime: long = this.rememberOptions.max_age;
        this.rememberOptions = *options;
        this.rememberOptions.max_age = lifetime;
    }

    # Auth::viaRemember(): whether this request's user was authenticated
    # from the remember-me cookie.
    frame viaRemember(this: *SessionGuard<TUser, TCredentials>, req: *Request) ret bool {
        return req.state.get(this.viaRememberKey.toString()).isSome();
    }

    # The caller releases a returned user using the provider's release hook.
    # With no user in the session, a valid remember-me cookie logs its user
    # back in (userFromRecaller), as Laravel's SessionGuard::user does.
    frame user(this: *SessionGuard<TUser, TCredentials>, req: *Request) ret Option<TUser> {
        local data: *Session = session(req);
        local stored: Option<String> = data.get(this.key.data);
        if (!stored.isSome()) {
            return this.userFromRecaller(req);
        }
        local identifier: String = stored.unwrap();
        local owner: *String = &identifier;
        defer owner.destroy();
        local found: Option<TUser> = this.provider.retrieve(identifier.data);
        if (found.isSome() && (this.events != nullptr)) {
            local user: TUser = found.unwrap();
            try {
                this.fireAuthenticated(req, &user);
            } catch (message: string) {
                this.provider.release(&user);
                throw message;
            }
            return Option<TUser>.Some(user);
        }
        return found;
    }

    # Auth::id(): the authenticated user's identifier from the session,
    # without loading the user. The caller owns the returned string.
    frame id(this: *SessionGuard<TUser, TCredentials>, req: *Request) ret Option<String> {
        return session(req).get(this.key.data);
    }

    frame check(this: *SessionGuard<TUser, TCredentials>, req: *Request) ret bool {
        local found: Option<TUser> = this.user(req);
        if (!found.isSome()) {
            return false;
        }
        local user: TUser = found.unwrap();
        this.provider.release(&user);
        return true;
    }

    frame guest(this: *SessionGuard<TUser, TCredentials>, req: *Request) ret bool {
        return !this.check(req);
    }

    # Recaller: "id|token|hash". The id and token must not be blank.
    frame userFromRecaller(this: *SessionGuard<TUser, TCredentials>, req: *Request) ret Option<TUser> {
        if (!this.provider.remembers) {
            return Option<TUser>.None;
        }
        local cookie: Option<String> = Cookies.get(req, this.recaller.toString());
        if (!cookie.isSome()) {
            return Option<TUser>.None;
        }
        local value: String = cookie.unwrap();
        local valueOwner: *String = &value;
        defer valueOwner.destroy();
        local text: string = value.toString();
        local first: int = -1;
        local second: int = -1;
        loop (local i: int = 0; text[i] != 0; i = i + 1) {
            if (text[i] == '|') {
                if (first < 0) {
                    first = i;
                } else if (second < 0) {
                    second = i;
                }
            }
        }
        if ((first <= 0) || (second <= (first + 1))) {
            return Option<TUser>.None;
        }
        text[first] = 0;
        text[second] = 0;
        local id: string = text;
        local token: string = cast<string>(&text[first + 1]);
        local found: Option<TUser> = this.provider.retrieveByToken(id, token);
        if (!found.isSome()) {
            return found;
        }
        local user: TUser = found.unwrap();
        try {
            this.updateSession(req, &user);
            req.setState(this.viaRememberKey.toString(), "1");
            this.fireLogin(&user, true);
            this.fireAuthenticated(req, &user);
        } catch (message: string) {
            this.provider.release(&user);
            throw message;
        }
        return Option<TUser>.Some(user);
    }

    frame updateSession(this: *SessionGuard<TUser, TCredentials>, req: *Request, user: *TUser) {
        local identifier: string = this.provider.identify(user);
        if ((identifier == nullptr) || (identifier[0] == 0)) {
            throw "Session guard requires a user identifier";
        }
        local data: *Session = session(req);
        # Rotate before writing the identity so the previous ID never sees it.
        data.regenerate();
        data.put(this.key.data, identifier);
    }

    # Auth::login($user, $remember). With `remember`, the user gets a
    # remember token if they have none, and the response carries the
    # remember-me cookie "id|token|" for the remember duration. Register
    # EncryptCookies (as Laravel's web group does) so it is encrypted.
    frame login(this: *SessionGuard<TUser, TCredentials>, req: *Request, user: *TUser, remember: bool) {
        if (user == nullptr) {
            throw "Session guard requires a user";
        }
        if (remember && !this.provider.remembers) {
            throw "The user provider does not support remember tokens";
        }
        this.updateSession(req, user);
        if (remember) {
            local token: string = this.provider.rememberToken(user);
            if ((token == nullptr) || (token[0] == 0)) {
                this.cycleRememberToken(user);
                token = this.provider.rememberToken(user);
            }
            local value: StringBuilder = StringBuilder.new(96);
            local valueOwner: *StringBuilder = &value;
            defer valueOwner.destroy();
            value.append(this.provider.identify(user));
            value.appendChar('|');
            value.append(token);
            value.appendChar('|');
            Cookies.set(session(req).response, this.recaller.toString(), value.toString(), &this.rememberOptions);
        }
        this.fireLogin(user, remember);
        this.fireAuthenticated(req, user);
    }

    # Stores a new random 60-character remember token for `user`.
    frame cycleRememberToken(this: *SessionGuard<TUser, TCredentials>, user: *TUser) {
        local token: string = randomToken(60);
        defer free(cast<*void>(token));
        this.provider.updateRememberToken(user, token);
    }

    # Auth::attempt($credentials, $remember).
    # Dispatches Attempting, then Validated and Login on success or Failed.
    frame attempt(this: *SessionGuard<TUser, TCredentials>, req: *Request, credentials: *TCredentials, remember: bool) ret bool {
        if (this.events != nullptr) {
            local attempting: Attempting<TCredentials> = Attempting<TCredentials> { guard: this.name.toString(), credentials: credentials, remember: remember };
            this.events.dispatch<Attempting<TCredentials>>(&attempting);
        }
        local found: Option<TUser> = this.provider.authenticate(credentials);
        if (!found.isSome()) {
            if (this.events != nullptr) {
                local failed: Failed<TCredentials> = Failed<TCredentials> { guard: this.name.toString(), credentials: credentials };
                this.events.dispatch<Failed<TCredentials>>(&failed);
            }
            return false;
        }
        local user: TUser = found.unwrap();
        local release: Func<void>(*TUser) = this.provider.release;
        # Deferred code runs on copies (R-DEFER-5): release through a
        # pointer, since login may give the user a new remember token.
        local userOwner: *TUser = &user;
        defer release(userOwner);
        if (this.events != nullptr) {
            local validated: Validated<TUser> = Validated<TUser> { guard: this.name.toString(), user: &user };
            this.events.dispatch<Validated<TUser>>(&validated);
        }
        this.login(req, &user, remember);
        return true;
    }

    # Clears this guard; a controller can invalidate the whole session at
    # logout. As in Laravel, the remember-me cookie is expired and a user
    # with a remember token gets a new one, so other remembered devices
    # are signed out too.
    # Dispatches Logout with the user (nullptr when nobody was logged in).
    frame logout(this: *SessionGuard<TUser, TCredentials>, req: *Request) {
        if (!this.provider.remembers && (this.events == nullptr)) {
            session(req).forget(this.key.data);
            return;
        }
        local found: Option<TUser> = this.user(req);
        local hasUser: bool = found.isSome();
        local user: TUser;
        if (hasUser) {
            user = found.unwrap();
        }
        local release: Func<void>(*TUser) = this.provider.release;
        try {
            session(req).forget(this.key.data);
            if (this.provider.remembers) {
                local cookie: Option<String> = Cookies.get(req, this.recaller.toString());
                if (cookie.isSome()) {
                    local value: String = cookie.unwrap();
                    value.destroy();
                    Cookies.clear(session(req).response, this.recaller.toString(), &this.rememberOptions);
                }
                if (hasUser) {
                    local token: string = this.provider.rememberToken(&user);
                    if ((token != nullptr) && (token[0] != 0)) {
                        this.cycleRememberToken(&user);
                    }
                }
            }
            if (this.events != nullptr) {
                local subject: *TUser = nullptr;
                if (hasUser) {
                    subject = &user;
                }
                local event: Logout<TUser> = Logout<TUser> { guard: this.name.toString(), user: subject };
                this.events.dispatch<Logout<TUser>>(&event);
            }
        } catch (message: string) {
            if (hasUser) {
                release(&user);
            }
            throw message;
        }
        if (hasUser) {
            release(&user);
        }
    }

    frame requireAuth(this: *SessionGuard<TUser, TCredentials>, req: *Request, res: *Response, next: MiddlewareNext) {
        if (this.check(req)) {
            next();
            return;
        }
        if (prefersJson(req)) {
            res.status(401).json("{\"message\":\"Unauthenticated.\"}");
            return;
        }
        local data: *Session = session(req);
        local target: string = req.requestTarget();
        if ((req.method == HttpMethod.GET) && localRedirectPath(target)) {
            data.put("url.intended", target);
        } else {
            local previous: String = previousUrl(req, res, "/");
            local owner: *String = &previous;
            defer owner.destroy();
            data.put("url.intended", previous.data);
        }
        res.redirect(this.login_path);
    }
}

frame redirectIntended(req: *Request, res: *Response, fallback: string) {
    if (!localRedirectPath(fallback)) {
        throw "Intended redirect fallback requires a local path";
    }
    local stored: Option<String> = session(req).pull("url.intended");
    if (stored.isSome()) {
        local location: String = stored.unwrap();
        local owner: *String = &location;
        defer owner.destroy();
        if (localRedirectPath(location.data)) {
            res.redirect(location.data);
            return;
        }
    }
    res.redirect(fallback);
}
