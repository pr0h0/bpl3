import [Request], [Response], [HttpMethod], [MiddlewareNext] from "./index.bpl";
import [Session], session, previousUrl from "./session.bpl";
import localRedirectPath, prefersJson from "./src/responses.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";

export [UserProvider];
export [SessionGuard];
export redirectIntended;

# The provider transfers ownership of resolved users. Their identifiers are
# borrowed from the model while the guard writes the authenticated session.
struct UserProvider<TUser, TCredentials> {
    authenticate: Lambda<Option<TUser>>(*TCredentials),
    retrieve: Lambda<Option<TUser>>(string),
    identify: Func<string>(*TUser),
    release: Func<void>(*TUser),

    frame new(authenticate: Lambda<Option<TUser>>(*TCredentials), retrieve: Lambda<Option<TUser>>(string), identify: Func<string>(*TUser), release: Func<void>(*TUser)) ret UserProvider<TUser, TCredentials> {
        return UserProvider<TUser, TCredentials> { authenticate: authenticate, retrieve: retrieve, identify: identify, release: release };
    }
}

struct SessionGuard<TUser, TCredentials> {
    key: String,
    login_path: string,
    provider: UserProvider<TUser, TCredentials>,

    frame new(name: string, loginPath: string, provider: UserProvider<TUser, TCredentials>) ret SessionGuard<TUser, TCredentials> {
        if ((name == nullptr) || (name[0] == 0) || !localRedirectPath(loginPath)) {
            throw "Session guard requires a name and a local login path";
        }
        local key: StringBuilder = StringBuilder.new(32);
        local owner: *StringBuilder = &key;
        defer owner.destroy();
        key.append("_auth.");
        key.append(name);
        return SessionGuard<TUser, TCredentials> { key: String.new(key.toString()), login_path: loginPath, provider: provider };
    }

    frame destroy(this: *SessionGuard<TUser, TCredentials>) {
        this.key.destroy();
    }

    # The caller releases a returned user using the provider's release hook.
    frame user(this: *SessionGuard<TUser, TCredentials>, req: *Request) ret Option<TUser> {
        local data: *Session = session(req);
        local stored: Option<String> = data.get(this.key.data);
        if (!stored.isSome()) {
            return Option<TUser>.None;
        }
        local identifier: String = stored.unwrap();
        local owner: *String = &identifier;
        defer owner.destroy();
        return this.provider.retrieve(identifier.data);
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

    frame login(this: *SessionGuard<TUser, TCredentials>, req: *Request, user: *TUser) {
        if (user == nullptr) {
            throw "Session guard requires a user";
        }
        local identifier: string = this.provider.identify(user);
        if ((identifier == nullptr) || (identifier[0] == 0)) {
            throw "Session guard requires a user identifier";
        }
        local data: *Session = session(req);
        # Rotate before writing the identity so the previous ID never sees it.
        data.regenerate();
        data.put(this.key.data, identifier);
    }

    frame attempt(this: *SessionGuard<TUser, TCredentials>, req: *Request, credentials: *TCredentials) ret bool {
        local found: Option<TUser> = this.provider.authenticate(credentials);
        if (!found.isSome()) {
            return false;
        }
        local user: TUser = found.unwrap();
        local release: Func<void>(*TUser) = this.provider.release;
        defer release(&user);
        this.login(req, &user);
        return true;
    }

    # Clear this guard. A controller can invalidate the whole session at logout.
    frame logout(this: *SessionGuard<TUser, TCredentials>, req: *Request) {
        session(req).forget(this.key.data);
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
