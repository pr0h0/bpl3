# BPL Notes

This starter uses BPL Laravel's application layout to expose a small, persistent
notes API. The application starts on loopback, and anyone who can reach it can
read or create notes.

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

`APP_HOST` defaults to `127.0.0.1`, `APP_PORT` to `8080`, and
`DB_DATABASE` to `notes.sqlite` in the working directory. Use the same
`DB_DATABASE` for migration and serving. `route:list` runs without a database.

```sh
curl -i http://127.0.0.1:8080/
curl -i -H 'Content-Type: application/json' \
  -d '{"title":"My first note"}' http://127.0.0.1:8080/api/notes
curl -i http://127.0.0.1:8080/api/notes/1
```

The create route returns a 201 response and a `Location` header generated
from the `notes.show` route. A title is required and must fit in 120 bytes.
The migration records its fingerprint so running it again is safe.

- `bootstrap/app.bpl` registers application providers.
- `config/app.bpl` reads environment settings.
- `routes/web.bpl` and `routes/api.bpl` declare the HTTP route groups.
- `routes/console.bpl` declares the commands shown by `./notes --help`.
- `app/http/controllers/notes.bpl` receives a loaded note or validated JSON and writes the response.
- `app/http/requests/store_note.bpl` defines the typed input and validation rules for note creation.
- `app/models/note.bpl` queries SQLite with prepared statements.
- `database/migrations/` owns schema changes.
