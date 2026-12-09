import [Request], [Response] from "bpl-laravel";
import [ModelPage] from "bpl-laravel/sqlite";
import [Views] from "bpl-laravel/view";
import [Array] from "std/array.bpl";
import [Notes], [Note] from "../../models/note.bpl";

export [HomeController];

struct HomePage {
    notes: Array<Note>,
}

struct HomeController {
    repository: Notes,
    views: *Views,

    # Renders resources/views/home.blade.html with the ten newest notes.
    frame show(this: *HomeController, req: *Request, res: *Response) {
        local latest: ModelPage<Note> = this.repository.paginate(1, 10);
        local owner: *ModelPage<Note> = &latest;
        defer owner.destroy();
        local page: HomePage = HomePage { notes: latest.items };
        this.views.respond<HomePage>(req, res, "home", &page);
    }
}
