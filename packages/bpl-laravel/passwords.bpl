# Laravel's password reset broker (Illuminate\Auth\Passwords): reset tokens
# in the password_reset_tokens table, stored as bcrypt hashes, with expiry
# and throttling, the PasswordBroker's sendResetLink/reset flow and status
# keys, the ResetPassword notification and `auth:clear-resets`.

import configLookup, configTextOr from "./src/config_store.bpl";
import [Console] from "./src/console.bpl";
import [Hash] from "./hashing.bpl";
import [Notification] from "./notifications.bpl";
import [SQLite], [Statement] from "bpl-sqlite";
import [JsonKind], [JsonValue] from "bpl-json";
import [Base64] from "std/base64.bpl";
import [DateTime] from "std/date.bpl";
import [Entropy] from "std/entropy.bpl";
import [Hmac] from "std/hmac.bpl";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, memset, printf, strcmp, strlen, strncmp from "std/c.bpl";

extern time(out: *long) ret long;
extern gettimeofday(tv: *long, tz: *void) ret int;
extern usleep(microseconds: uint) ret int;

export [PasswordBroker];
export [ResetPassword];

# PasswordBroker's status keys, translated by lang/en/passwords.json.
global PASSWORD_RESET_LINK_SENT: string = "passwords.sent";
global PASSWORD_RESET: string = "passwords.reset";
global PASSWORD_INVALID_USER: string = "passwords.user";
global PASSWORD_INVALID_TOKEN: string = "passwords.token";
global PASSWORD_RESET_THROTTLED: string = "passwords.throttled";

frame passwordsNow() ret long {
    return time(nullptr);
}

frame passwordsMicros() ret long {
    local tv: long[2];
    gettimeofday(&tv[0], nullptr);
    return (tv[0] * 1000000) + tv[1];
}

# An integer setting from the bound configuration, or `fallback`.
frame passwordsConfigInt(key: string, fallback: long) ret long {
    local value: *JsonValue = configLookup(key);
    if ((value == nullptr) || (value.kind == JsonKind.Null)) {
        return fallback;
    }
    if (value.kind == JsonKind.Number) {
        return value.integer;
    }
    if (value.kind == JsonKind.String) {
        local text: string = value.text;
        local result: long = 0;
        loop (local i: int = 0; text[i] != 0; i = i + 1) {
            if ((text[i] < '0') || (text[i] > '9')) {
                return fallback;
            }
            result = (result * 10) + cast<long>(text[i] - '0');
        }
        return result;
    }
    return fallback;
}

# "Y-m-d H:i:s" in UTC, as Carbon stores created_at.
frame passwordsStamp(timestamp: long) ret String {
    local date: DateTime = DateTime.fromTimestamp(timestamp);
    local text: string = date.format();
    local result: String = String.new(text);
    free(cast<*void>(text));
    return result;
}

# Laravel's TokenRepository and PasswordBroker for users of type TUser.
# `retrieve` finds a user by email (retrieveByCredentials), `email` reads
# getEmailForPasswordReset() and `release` frees a retrieved user.
struct PasswordBroker<TUser> {
    db: *SQLite,
    table: String,
    # The HMAC key: app.key, base64-decoded when it starts with "base64:".
    key: *u8,
    keyLength: int,
    # Seconds a token stays valid, and seconds before another may be made.
    expires: long,
    throttle: long,
    # Timebox: the least microseconds sendResetLink and a failed reset take.
    timebox: long,
    retrieve: Lambda<Option<TUser>>(string),
    email: Func<string>(*TUser),
    release: Func<void>(*TUser),
    clock: Func<long>(),

    # The "users" broker of config/auth.php: auth.passwords.users.table
    # (password_reset_tokens), expire (60 minutes) and throttle (60
    # seconds), app.key, and auth.timebox_duration (200000 microseconds).
    # `db` is borrowed.
    frame new(db: *SQLite, retrieve: Lambda<Option<TUser>>(string), email: Func<string>(*TUser), release: Func<void>(*TUser)) ret PasswordBroker<TUser> {
        local appKey: string = configTextOr("app.key", "APP_KEY", "");
        local keyLength: int = 0;
        local key: *u8 = nullptr;
        if (strncmp(appKey, "base64:", 7) == 0) {
            local encoded: string = cast<string>(cast<*u8>(appKey) + 7);
            local needed: int = Base64.decodedLength(encoded);
            if (needed > 0) {
                key = cast<*u8>(malloc(cast<long>(needed)));
                keyLength = Base64.decode(encoded, key);
            }
        } else {
            keyLength = cast<int>(strlen(appKey));
            key = cast<*u8>(malloc(cast<long>(keyLength) + 1));
            loop (local i: int = 0; i < keyLength; i = i + 1) {
                key[i] = cast<u8>(appKey[i]);
            }
        }
        if (key == nullptr) {
            key = cast<*u8>(malloc(1));
        }
        local table: string = configTextOr("auth.passwords.users.table", "AUTH_PASSWORD_RESET_TOKEN_TABLE", "password_reset_tokens");
        return PasswordBroker<TUser> { db: db, table: String.new(table), key: key, keyLength: keyLength, expires: passwordsConfigInt("auth.passwords.users.expire", 60) * 60, throttle: passwordsConfigInt("auth.passwords.users.throttle", 60), timebox: passwordsConfigInt("auth.timebox_duration", 200000), retrieve: retrieve, email: email, release: release, clock: passwordsNow };
    }

    frame destroy(this: *PasswordBroker<TUser>) {
        memset(cast<*void>(this.key), 0, cast<long>(this.keyLength));
        free(cast<*void>(this.key));
        this.key = nullptr;
        this.table.destroy();
    }

    frame useClock(this: *PasswordBroker<TUser>, clock: Func<long>()) {
        this.clock = clock;
    }

    # Token lifetime in minutes (config expire).
    frame expireMinutes(this: *PasswordBroker<TUser>) ret long {
        return this.expires / 60;
    }

    frame setExpire(this: *PasswordBroker<TUser>, minutes: long) {
        this.expires = minutes * 60;
    }

    frame setThrottle(this: *PasswordBroker<TUser>, seconds: long) {
        this.throttle = seconds;
    }

    frame setTimebox(this: *PasswordBroker<TUser>, microseconds: long) {
        this.timebox = microseconds;
    }

    frame sql(this: *PasswordBroker<TUser>, before: string, after: string) ret String {
        local out: StringBuilder = StringBuilder.new(96);
        out.append(before);
        out.appendChar('"');
        out.append(this.table.toString());
        out.appendChar('"');
        out.append(after);
        local result: String = String.new(out.toString());
        out.destroy();
        return result;
    }

    # hash_hmac('sha256', Str::random(40), key).
    frame createNewToken(this: *PasswordBroker<TUser>) ret String {
        local alphabet: string = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
        local random: u8[40];
        loop (local i: int = 0; i < 40; i = i + 1) {
            random[i] = cast<u8>(alphabet[cast<int>(Entropy.below(62))]);
        }
        local mac: u8[32];
        Hmac.digest(this.key, cast<long>(this.keyLength), &random[0], 40, &mac[0]);
        local out: StringBuilder = StringBuilder.new(65);
        local digits: string = "0123456789abcdef";
        loop (local i: int = 0; i < 32; i = i + 1) {
            out.appendChar(digits[cast<int>(mac[i]) >> 4]);
            out.appendChar(digits[cast<int>(mac[i]) & 15]);
        }
        local token: String = String.new(out.toString());
        out.destroy();
        return token;
    }

    # The token row's hash and created_at for `user`, or false.
    frame record(this: *PasswordBroker<TUser>, user: *TUser, hashed: *String, createdAt: *long) ret bool {
        local query: String = this.sql("SELECT \"token\", \"created_at\" FROM ", " WHERE \"email\" = ? LIMIT 1");
        local queryOwner: *String = &query;
        defer queryOwner.destroy();
        local row: Statement = this.db.prepare(query.toString());
        local rowOwner: *Statement = &row;
        defer rowOwner.close();
        row.bindText(1, this.email(user));
        if (!row.step()) {
            return false;
        }
        hashed[0] = String.new(row.text(0));
        local stamp: DateTime = DateTime.fromTimestamp(0);
        if (!DateTime.tryParse(row.text(1), &stamp)) {
            *createdAt = 0;
        } else {
            *createdAt = stamp.toTimestamp();
        }
        return true;
    }

    # TokenRepository::create: deletes the user's tokens, stores a new one
    # (bcrypt-hashed) and returns it in plain text.
    frame createToken(this: *PasswordBroker<TUser>, user: *TUser) ret String {
        this.deleteToken(user);
        local token: String = this.createNewToken();
        local hashed: String = Hash.make(token.toString());
        local hashedOwner: *String = &hashed;
        defer hashedOwner.destroy();
        local now: String = passwordsStamp(this.clock());
        local nowOwner: *String = &now;
        defer nowOwner.destroy();
        local query: String = this.sql("INSERT INTO ", " (\"email\", \"token\", \"created_at\") VALUES (?, ?, ?)");
        local queryOwner: *String = &query;
        defer queryOwner.destroy();
        local row: Statement = this.db.prepare(query.toString());
        local rowOwner: *Statement = &row;
        defer rowOwner.close();
        row.bindText(1, this.email(user)).bindText(2, hashed.toString()).bindText(3, now.toString());
        row.step();
        return token;
    }

    # TokenRepository::exists: a stored, unexpired token whose hash checks.
    frame tokenExists(this: *PasswordBroker<TUser>, user: *TUser, token: string) ret bool {
        local hashed: String = String.new(nullptr);
        local hashedOwner: *String = &hashed;
        defer hashedOwner.destroy();
        local createdAt: long = 0;
        if (!this.record(user, &hashed, &createdAt)) {
            return false;
        }
        # Carbon's isPast(): valid through the expiry second itself.
        if ((createdAt + this.expires) < this.clock()) {
            return false;
        }
        return Hash.check(token, hashed.toString());
    }

    # TokenRepository::recentlyCreatedToken: within the throttle window.
    frame recentlyCreatedToken(this: *PasswordBroker<TUser>, user: *TUser) ret bool {
        if (this.throttle <= 0) {
            return false;
        }
        local hashed: String = String.new(nullptr);
        local hashedOwner: *String = &hashed;
        defer hashedOwner.destroy();
        local createdAt: long = 0;
        if (!this.record(user, &hashed, &createdAt)) {
            return false;
        }
        return (createdAt + this.throttle) > this.clock();
    }

    frame deleteToken(this: *PasswordBroker<TUser>, user: *TUser) {
        local query: String = this.sql("DELETE FROM ", " WHERE \"email\" = ?");
        local queryOwner: *String = &query;
        defer queryOwner.destroy();
        local row: Statement = this.db.prepare(query.toString());
        local rowOwner: *Statement = &row;
        defer rowOwner.close();
        row.bindText(1, this.email(user));
        row.step();
    }

    # TokenRepository::deleteExpired: rows created before now - expire.
    frame deleteExpired(this: *PasswordBroker<TUser>) {
        local cutoff: String = passwordsStamp(this.clock() - this.expires);
        local cutoffOwner: *String = &cutoff;
        defer cutoffOwner.destroy();
        local query: String = this.sql("DELETE FROM ", " WHERE \"created_at\" < ?");
        local queryOwner: *String = &query;
        defer queryOwner.destroy();
        local row: Statement = this.db.prepare(query.toString());
        local rowOwner: *Statement = &row;
        defer rowOwner.close();
        row.bindText(1, cutoff.toString());
        row.step();
    }

    # Timebox::call: waits until `started` + the timebox has passed.
    frame finishTimebox(this: *PasswordBroker<TUser>, started: long) {
        local remaining: long = (started + this.timebox) - passwordsMicros();
        if (remaining > 0) {
            usleep(cast<uint>(remaining));
        }
    }

    # Password::sendResetLink(['email' => $email]): passwords.user when no
    # user matches, passwords.throttled within the throttle window, else a
    # new token goes to `send` (the user's sendPasswordResetNotification)
    # and passwords.sent is returned. Always takes the timebox.
    frame sendResetLink(this: *PasswordBroker<TUser>, email: string, send: Lambda<void>(*TUser, string)) ret string {
        local started: long = passwordsMicros();
        local found: Option<TUser> = this.retrieve(email);
        local status: string = PASSWORD_INVALID_USER;
        match (found) {
            Option<TUser>.Some(user) => {
                local current: TUser = user;
                try {
                    if (this.recentlyCreatedToken(&current)) {
                        status = PASSWORD_RESET_THROTTLED;
                    } else {
                        local token: String = this.createToken(&current);
                        try {
                            send(&current, token.toString());
                        } catch (message: string) {
                            token.destroy();
                            throw message;
                        }
                        token.destroy();
                        status = PASSWORD_RESET_LINK_SENT;
                    }
                } catch (message: string) {
                    this.release(&current);
                    throw message;
                }
                this.release(&current);
            },
            Option<TUser>.None => {
            },
        };
        this.finishTimebox(started);
        return status;
    }

    # Password::reset($credentials, $callback): passwords.user or
    # passwords.token when the user or token is invalid; otherwise `apply`
    # receives the user and new password, the token is deleted and
    # passwords.reset is returned without waiting for the timebox.
    frame reset(this: *PasswordBroker<TUser>, email: string, token: string, password: string, apply: Lambda<void>(*TUser, string)) ret string {
        local started: long = passwordsMicros();
        local found: Option<TUser> = this.retrieve(email);
        local status: string = PASSWORD_INVALID_USER;
        match (found) {
            Option<TUser>.Some(user) => {
                local current: TUser = user;
                try {
                    if (!this.tokenExists(&current, token)) {
                        status = PASSWORD_INVALID_TOKEN;
                    } else {
                        apply(&current, password);
                        this.deleteToken(&current);
                        status = PASSWORD_RESET;
                    }
                } catch (message: string) {
                    this.release(&current);
                    throw message;
                }
                this.release(&current);
            },
            Option<TUser>.None => {
            },
        };
        if (strcmp(status, PASSWORD_RESET) != 0) {
            this.finishTimebox(started);
        }
        return status;
    }

    # Adds `auth:clear-resets`, which flushes expired tokens.
    frame register(this: *PasswordBroker<TUser>, console: *Console) {
        console.register("auth:clear-resets", "Flush expired password reset tokens", this.clearResets);
    }

    frame clearResets(this: *PasswordBroker<TUser>, argc: int, _argv: *string) ret int {
        if (argc > 1) {
            printf("Usage: auth:clear-resets [name]\n");
            return 2;
        }
        this.deleteExpired();
        printf("Expired password reset tokens cleared successfully.\n");
        return 0;
    }
}

# Laravel's ResetPassword notification.
struct ResetPassword {
    # The mail message ResetPassword::toMail builds: the subject, the
    # request line, the "Reset Password" action to `url`, the expiry line
    # with `expireMinutes`, and the closing line.
    frame notification(url: string, expireMinutes: long) ret Notification {
        local notification: Notification = Notification.new("Illuminate\\Auth\\Notifications\\ResetPassword");
        local expiry: StringBuilder = StringBuilder.new(64);
        expiry.append("This password reset link will expire in ");
        expiry.appendLong(expireMinutes);
        expiry.append(" minutes.");
        notification.via("mail").subject("Reset your password").line("You are receiving this email because we received a password reset request for your account.").action("Reset Password", url).line(expiry.toString()).line("If you did not request a password reset, no further action is required.");
        expiry.destroy();
        return notification;
    }
}
