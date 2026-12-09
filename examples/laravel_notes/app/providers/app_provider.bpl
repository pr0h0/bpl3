import [Application], [Provider], [ModelBinding], [FormRequest], allowAnyone from "bpl-laravel";
import [SQLite] from "bpl-sqlite";
import [Views] from "bpl-laravel/view";
import [HomeController] from "../http/controllers/home.bpl";
import [Notes], [Note], releaseNote from "../models/note.bpl";
import [NotesController], showNote, missingNote from "../http/controllers/notes.bpl";
import [StoreNote], validateStoreNote, decodeStoreNote from "../http/requests/store_note.bpl";
import registerWeb from "../../routes/web.bpl";
import registerApi from "../../routes/api.bpl";
import securityHeaders from "bpl-web-middleware";

export [Services];
export provideApplication;

struct Services {
    database: *SQLite,
    views: *Views,
    home: HomeController,
    notes: NotesController,
    show_note: ModelBinding<Note>,
    store_note: FormRequest<StoreNote>,
    update_note: FormRequest<StoreNote>,
}

frame registerServices(services: *Services) {
    local repository: Notes = Notes { database: services.database };
    services.notes = NotesController { repository: repository, routes: nullptr };
    services.home = HomeController { repository: repository, views: services.views };
}

frame startApplication(services: *Services, app: *Application) {
    services.notes.routes = &app.routes;
    if (services.views != nullptr) {
        services.views.useRoutes(&app.routes);
    }
    app.middleware(securityHeaders);
    registerWeb(app, &services.home);
    services.show_note = ModelBinding<Note>.new("note", services.notes.repository.resolve, showNote, releaseNote);
    services.show_note.missing = missingNote;
    services.store_note = FormRequest<StoreNote>.new(4096, allowAnyone, validateStoreNote, services.notes.store);
    services.update_note = FormRequest<StoreNote>.new(4096, allowAnyone, validateStoreNote, services.notes.update);
    services.store_note.acceptForm(decodeStoreNote);
    services.update_note.acceptForm(decodeStoreNote);
    registerApi(app, &services.notes, services.show_note.handle, services.store_note.handle, services.update_note.handle);
}

frame provideApplication() ret Provider<Services> {
    return Provider<Services> { register: registerServices, start: startApplication };
}
