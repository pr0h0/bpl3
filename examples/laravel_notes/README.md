# BPL Notes

This starter uses BPL Laravel's application layout to expose a small, persistent
notes API. The application starts on loopback, and anyone who can reach it can
list, read, create, update, and delete notes.

From this directory, with `bpl`, Clang and the Linux SQLite runtime available:

```sh
bpl run-script build
./notes route:list
./notes migrate
./notes serve
```

From the BPL checkout root without an installed compiler:

```sh
bun index.ts build examples/laravel_notes/main.bpl --clang-flag=-l:libsqlite3.so.0 -o /tmp/bpl-notes
/tmp/bpl-notes migrate
/tmp/bpl-notes serve
```

Each command first loads `.env` from the working directory (or
`.env.<APP_ENV>` when that file exists), then runs `config/app.bpl`'s
`defineConfig`. Variables already set in the environment take precedence.
`./notes config:cache` writes the resulting configuration to
`bootstrap/cache/config.json`; later commands read it and skip `.env`
until `./notes config:clear` removes it. `./notes config:show app` lists
the values. The scaffolder creates `.env` from
`.env.example` with a new `APP_KEY`; run `./notes key:generate` to replace
it (add `--force` in production). `APP_HOST` defaults to `127.0.0.1`, `APP_PORT` to `8080`, and
`DB_DATABASE` to `notes.sqlite` in the working directory. Use the same
`DB_DATABASE` for migration and serving. `route:list` runs without a database.

`./notes migrate` applies pending migrations as one batch, including the
cache tables used by `bpl-laravel/cache` (`./notes cache:clear` empties
them), and the `jobs` and `failed_jobs` tables processed by
`./notes queue:work`. Create jobs with `./notes make:job SendReminder`; the
command also rewrites `app/jobs.bpl`, which registers every job with the
worker. `./notes make:command SendReminders` likewise adds a console
command and rewrites `app/console/commands.bpl`, which registers every
generated command. Use `migrate:status` to list them, `migrate:rollback` to revert
the last batch, and `migrate:fresh` to drop every table and migrate again.
`./notes db:seed` (or `migrate --seed`) runs `DatabaseSeeder` from
`database/seeders/`, which adds a welcome note through the note factory in
`database/factories/`; `./notes make:seeder
UserSeeder` adds a seeder and rewrites `database/seeders.bpl`. Schema and
seed commands need `--force` when `APP_ENV` is `production`.
`routes/console.bpl` defines the task schedule; run `./notes schedule:run`
from cron every minute (or keep `./notes schedule:work` running) and list it
with `./notes schedule:list`. `./notes storage:link` links `public/storage` to
`storage/app/public` for the public disk. Run `./notes --help` for the
complete list.

Generate application files with the `make:*` commands, then rebuild:

```sh
./notes make:model Post -m
./notes make:controller PostController --resource
./notes make:view posts.index
bpl build --project --clang-flag=-l:libsqlite3.so.0 -o notes
./notes migrate
```

```sh
curl -i http://127.0.0.1:8080/
curl -i -H 'Content-Type: application/json' \
  -d '{"title":"My first note"}' http://127.0.0.1:8080/api/notes
curl -i http://127.0.0.1:8080/api/notes/1
```

List notes newest first with `GET /api/notes?page=1&per_page=20`. The response
is Laravel's simple paginator JSON (`current_page`, `current_page_url`, `data`,
`first_page_url`, `from`, `next_page_url`, `path`, `per_page`, `prev_page_url`
and `to`), built by `bpl-laravel/pagination` with the query string kept. A
missing or invalid page is page 1. Page size defaults to 20 and accepts values
from 1 to 100. Replace a title with `PUT /api/notes/{id}` or `PATCH /api/notes/{id}` and a
JSON body containing `title`. Delete a note with `DELETE /api/notes/{id}`, which
returns 204. Update and delete return 404 for missing notes.

The create and update actions also accept browser forms. A form can send a
POST to an existing note with `_method=PATCH&title=Edited` to update it, or
`_method=DELETE` to delete it.

The create route returns a 201 response and a `Location` header generated
from the `notes.show` route. A title is required and must fit in 120 bytes.

- `bootstrap/app.bpl` registers application providers.
- `config/app.bpl` defines the configuration from the environment and the
  typed `Settings` the server reads from it.
- `routes/web.bpl` and `routes/api.bpl` declare the HTTP route groups.
- `resources/views/` holds the Blade templates. The home page lists the ten
  newest notes through the `<x-note-link>` component in
  `resources/views/components/`. Set `VIEW_PATH` to load them from
  another directory. `resources/views/errors/404.blade.html` renders
  missing pages through the exception handler `serve` registers, and
  requests that expect JSON get `{"message": ...}`.
- `routes/console.bpl` declares the commands shown by `./notes --help`.
- `app/http/controllers/notes.bpl` receives a loaded note or validated JSON and writes the response.
- `app/http/requests/store_note.bpl` defines the typed input and validation rules for note creation.
- `app/models/note.bpl` uses the typed query builder for reads and writes.
- `database/migrations/` defines reversible schema changes with the schema
  builder. Each file exports `up` and `down`. `make:migration` regenerates
  `database/migrations.bpl`, which registers them in file-name order.
