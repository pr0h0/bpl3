import [Application], [Provider] from "bpl-laravel";
import [SQLite] from "bpl-sqlite";
import [Notes] from "../models/note.bpl";
import [NotesController] from "../http/controllers/notes.bpl";
import registerWeb from "../../routes/web.bpl";
import registerApi from "../../routes/api.bpl";
import securityHeaders from "bpl-web-middleware";

export [Services];
export provideApplication;

struct Services {
    database: *SQLite,
    notes: NotesController,
}

frame registerServices(services: *Services) {
    local repository: Notes = Notes { database: services.database };
    services.notes = NotesController { notes: repository, routes: nullptr };
}

frame startApplication(services: *Services, app: *Application) {
    services.notes.routes = &app.routes;
    app.middleware(securityHeaders);
    registerWeb(app);
    registerApi(app, &services.notes);
}

frame provideApplication() ret Provider<Services> {
    return Provider<Services> { register: registerServices, start: startApplication };
}
