# bpl-auth

Optional authentication for the Linux BPL web stack. Passwords are Argon2id
hashes from [bpl-argon2](../bpl-argon2/README.md) with libsodium's interactive
settings (64 MiB and two passes per hash); bpl-argon2 loads libsodium at run
time, so it is not a link dependency. Random 256-bit session tokens come from
`std/entropy.bpl`, are stored as SHA-256 digests (`std/sha256.bpl`) and are
compared in constant time (`Hmac.equal`).

Link SQLite when building an app that uses this package, and install
libsodium (`libsodium.so.23`) on the machine that runs it:

```bash
bun index.ts build app.bpl -l sqlite3 -o app
# Linux versioned runtime library, when development symlinks are absent:
bun index.ts build app.bpl --clang-flag=-l:libsqlite3.so.0 -o app
```

`Auth.new(&database, "https://your-app.example", true)` initializes the schema
and returns an owner. The database must outlive Auth. Destroy Auth before closing
its database. Create services separately in each process worker after fork;
never inherit a live SQLite connection. This package is tested on Linux x86-64.

Call `register(req,res)`, `login(req,res)`, `me(req,res)`, and `logout(req,res)`
from normal handlers. Add a JSON media-type middleware for writes. Registration
accepts `{username,password}`: usernames use 3–32 lowercase ASCII letters,
digits, or underscores; passwords require 12–256 bytes. Login accepts passwords
of 1–256 bytes and uses the same generic failure for unknown/wrong credentials.
Registration is public and duplicate usernames return 409. There is no email
verification, password reset, MFA, invitation flow, or account administration.

`require(req,res)` validates a session and returns false after sending a rejection.
On success it copies `auth.id`, `auth.username`, and `auth.csrf` into `req.state`.
`Auth.userId(req)` reads this server-created identity. Ownership checks must still
bind this identity in every application query. Client headers/query/body fields
cannot initialize request state.

Cookies are `bpl_session`, HttpOnly, SameSite=Strict, Path=/, with a two-hour
Max-Age. HTTPS origins automatically enable Secure cookies; `secure=true` also enables
them explicitly. False is for local HTTP development only.
The configured origin must exactly match the browser's origin, including port.
Login/register require an Origin header matching it. Authenticated mutations
(including logout) also require `X-CSRF-Token` matching the session's random
CSRF value. `me` returns the current user and CSRF value, so a browser can recover
a session after reload without reading the HttpOnly cookie. Keep CSRF in memory.
Do not enable permissive credentialed CORS around these routes.

Only SHA-256 token digests are stored in SQLite. Password verification strings
contain their salts and hashing parameters. CSRF values are stored in plaintext
in session rows, so database files/backups remain private. Expiry is enforced
by the server on every request. Login creates a fresh token and atomically
replaces the user's previous session; there is one active session per account.
Authentication appends its Set-Cookie field, preserving other application cookies.
Logout deletes the session and expires the cookie. Invalid/duplicate session
cookies are rejected.

Limits use the optional [bpl-rate-limit](../bpl-rate-limit/README.md) middleware
store and are shared across workers: 40 login/register attempts per socket peer
per minute, and 10 login attempts per peer/username pair per minute, including
successful attempts. They return 429 with Retry-After. A single peer cannot consume
an app-wide login budget or lock a username for every other peer. Peers sharing
NAT still share the peer budget. Requests behind a proxy share that proxy's socket
address; choose a separately validated identity policy before using this default
there. Forwarded-IP headers are ignored. SQLite 3.35+ is required. Old auth_limits
rows are no longer used and are preserved in existing databases. Request credentials are bounded to 2 KiB. Recognized
password buffers are overwritten before release; this is not a guarantee that
all allocator/browser copies are erased, and memory is not locked.

The app example shows registration, login, logout, expiry, CSRF, and task ownership:
[College web app](../../examples/college_web/README.md). HTTPS and deployment
configuration are still required before handling private data publicly.

Login uses [bpl-passport](../bpl-passport/README.md) and the
[bpl-passport-local](../bpl-passport-local/README.md) strategy internally.
The strategy decodes and consumes the JSON credentials; Auth's verifier retains
the username policy, per-peer/username throttle, prepared SQLite lookup, Argon2id
verification and dummy hash for unknown users. Only a positive verified ID can
issue a fresh cookie/session. The existing `login(req,res)` API and response
shape are unchanged, so the college app uses Passport through that call.
Registration shares the local credential decoder. Existing databases need no
schema migration for this integration.

For another user store, install the local strategy directly and supply a
`LocalVerifier` callback. That callback/application must implement its own hash
verification, throttling, Origin/CSRF rules and session policy; the generic
registry does not inherit Auth's protections automatically.
