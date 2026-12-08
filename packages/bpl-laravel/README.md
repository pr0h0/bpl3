# BPL Laravel

BPL Laravel is a Laravel-inspired application framework built on bpl-express.
It brings a provider lifecycle, explicit service wiring, named routes, and
scoped middleware, and an extensible command console to native BPL web apps.

## Start an application

Run this from a checkout to copy the Notes starter and install its package
archives into a new application directory:

```sh
bun tools/create_laravel_app.ts /tmp/my-notes
cd /tmp/my-notes
bpl run-script build
./notes migrate
./notes route:list
./notes serve
```

The starter requires Linux, Clang, and the SQLite 3 runtime. Its [README](../../examples/laravel_notes/README.md)
shows the HTTP requests and application layout. For an existing project,
install only the framework with
`bpl install /absolute/path/to/packages/bpl-laravel/bpl-laravel-0.1.0.tgz`.
Keep the checkout's sibling package archives available for transitive installs.

## Application and routing

```bpl
import [Application], [RouteGroup], [Request], [Response] from "bpl-laravel";

frame showHealth(_req: *Request, res: *Response) {
    res.text("ok");
}

frame main() {
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    local web: RouteGroup = app.group("");
    web.get("/health", "health.show", showHealth);
    app.listen("127.0.0.1", 8080);
}
```

A group prefixes the paths of its registered routes. Use `""` for the web
root and prefixes such as `"/api"` for other groups. The local route path
`"/"` maps to the group prefix itself. `group.use(handler)` sets the
middleware for routes registered subsequently through that group. Group
middleware runs after a route matches and can send a response to stop the
handler. `app.middleware(handler)` registers application-wide middleware in
order. For other HTTP methods, use `group.on(method, path, name, handler)`.

Routes have unique names and use whole-segment parameters such as
`"/notes/{note}"`. Literal segments use URL-unreserved characters. Omit
trailing slashes except for the root. Routes with the same method and shape
are rejected even if their parameter names differ. Otherwise matching uses
registration order, with explicit HEAD routes taking priority over the GET
fallback. Register specific paths before overlapping parameterized paths.

`app.routes.url("notes.show", &parameters)` returns a caller-owned `String`
that percent-encodes each parameter. Supply a `Map<string, string>` with
exactly the named parameters, or `nullptr` for a static route. Destroy the
returned string after using it. Route listings and the request state key
`route.name` expose the same registration names.

## Providers and ownership

Define a typed services struct for the dependencies your application uses.
Each `Provider<T>` supplies a `register: Func<void>(*T)` hook and a
`start: Func<void>(*T, *Application)` hook. Put them in an
`Array<Provider<T>>` and call `boot<T>(&app, &services, &providers)`.
All registration hooks run before any start hook. Use start hooks to register
routes and middleware or to connect services. A failed boot leaves cleanup
to the owning bootstrap frame. Create a fresh application before retrying.

Route paths and names are copied when registered. Bound controllers and
middleware borrow their original storage. Keep the application, services,
and referenced values in place until the server stops. Destroy the
application before destroying any state its handlers borrow.

## Console commands

Create a `Console` with the program name, call `register(name, description,
handler)` for each command, and return `console.run(argc, argv)` from
`main`. The console prints registered commands for `--help`. Each handler
receives the argument count and array after the command name, and returns
the process exit code. The console borrows command names, descriptions, and
captured handler state for its lifetime.

The Notes starter declares its commands in `routes/console.bpl`. Run
`./notes --help` to see them.

## Design sources and scope

The provider ordering and directory layout come from Laravel PHP. First-party
Laravel Go and Laravel Rust both keep route files and a command workflow while
using native typed handlers. Goravel illustrates explicit startup around
Go's HTTP layer. BPL follows those conventions with typed service structs and
bound frames, and uses the existing BPL packages for storage and validation.

- [Laravel request lifecycle](https://laravel.com/php/docs/lifecycle)
- [Laravel service providers](https://laravel.com/php/docs/providers)
- [Laravel Go](https://laravel.com/blog/introducing-laravel-for-go)
- [Laravel Rust](https://laravel.com/blog/introducing-laravel-for-rust)
- [Goravel request lifecycle](https://docs.goravel.dev/architecture-concepts/request-lifecycle.html)

This first implementation covers bootstrap, routing, middleware, a command
registry, and the starter's build and migration workflow. It uses bpl-express's Linux
HTTP implementation. ORM conventions, request model binding, sessions and
authentication integration, templates, queues, and Laravel's remaining
Artisan commands are outside this implementation.
