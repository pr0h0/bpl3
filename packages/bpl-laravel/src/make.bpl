import [Console] from "./console.bpl";
import langStubCount, langStubName, langStubSource from "./lang_stubs.bpl";
import [FS] from "std/fs.bpl";
import [DateTime] from "std/date.bpl";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf, strcmp, strlen, strncmp from "std/c.bpl";

export [MakeCommands];

# Generator stubs. stub() replaces %N with the class name, %S with its
# snake_case form, %K with its kebab-case form, %C with the command
# signature, %O with the related class, %o with that class in snake_case,
# %c with it in camelCase, and %I with extra imports.
global STUB_EVENT: string = "export [%N];\n\n# The %N event. Add the data its listeners need, then dispatch it with\n# events.dispatch<%N>(&event).\nstruct %N {\n}\n";
global STUB_LISTENER: string = "import [Events] from \"bpl-laravel/events\";\nimport [%O] from \"../events/%o.bpl\";\n\nexport handle;\nexport register;\n\n# Handle the event.\nframe handle(_event: *%O) {\n}\n\n# Attaches the listener under its Laravel class name.\nframe register(events: *Events) {\n    events.listenAs<%O>(\"App\\\\Listeners\\\\%N\", handle);\n}\n";
global STUB_QUEUED_LISTENER: string = "import [Events] from \"bpl-laravel/events\";\nimport [JobOptions], [Queue] from \"bpl-laravel/queue\";\nimport [%O] from \"../events/%o.bpl\";\n\nexport handle;\nexport register;\n\n# Handle the event on a queue worker.\nframe handle(_event: *%O) {\n}\n\n# The listener implements ShouldQueue: dispatching the event pushes a job\n# that a queue worker runs. Workers must register it the same way.\nframe register(events: *Events, queue: *Queue) {\n    local options: JobOptions = JobOptions.defaults();\n    events.listenQueued<%O>(queue, \"App\\\\Listeners\\\\%N\", handle, &options);\n}\n";
global STUB_COMMAND: string = "import [Console] from \"bpl-laravel\";\n\nexport handle;\nexport register;\n\n# Execute the console command. argv holds the arguments after the command\n# name, and the return value is the exit code.\nframe handle(_argc: int, _argv: *string) ret int {\n    return 0;\n}\n\nframe register(console: *Console) {\n    console.register(\"%C\", \"Command description\", handle);\n}\n";
global STUB_POLICY: string = "import [Authorization], [Gate] from \"bpl-laravel/authorization\";\n%I\nexport [%N];\n\n# The %O policy. Its abilities deny until you implement them. Register\n# them with policy.register(&gate) on a Gate<User, %O>, and keep the\n# policy alive while the gate is used.\nstruct %N {\n    # Determine whether the user can view any models.\n    frame viewAny(this: *%N, _user: *User, _%c: *%O) ret Authorization {\n        return Authorization.deny(nullptr);\n    }\n\n    # Determine whether the user can view the model.\n    frame view(this: *%N, _user: *User, _%c: *%O) ret Authorization {\n        return Authorization.deny(nullptr);\n    }\n\n    # Determine whether the user can create models.\n    frame create(this: *%N, _user: *User, _%c: *%O) ret Authorization {\n        return Authorization.deny(nullptr);\n    }\n\n    # Determine whether the user can update the model.\n    frame update(this: *%N, _user: *User, _%c: *%O) ret Authorization {\n        return Authorization.deny(nullptr);\n    }\n\n    # Determine whether the user can delete the model.\n    frame delete(this: *%N, _user: *User, _%c: *%O) ret Authorization {\n        return Authorization.deny(nullptr);\n    }\n\n    # Determine whether the user can restore the model.\n    frame restore(this: *%N, _user: *User, _%c: *%O) ret Authorization {\n        return Authorization.deny(nullptr);\n    }\n\n    # Determine whether the user can permanently delete the model.\n    frame forceDelete(this: *%N, _user: *User, _%c: *%O) ret Authorization {\n        return Authorization.deny(nullptr);\n    }\n\n    frame register(this: *%N, gate: *Gate<User, %O>) {\n        gate.define(\"viewAny\", this.viewAny);\n        gate.define(\"view\", this.view);\n        gate.define(\"create\", this.create);\n        gate.define(\"update\", this.update);\n        gate.define(\"delete\", this.delete);\n        gate.define(\"restore\", this.restore);\n        gate.define(\"forceDelete\", this.forceDelete);\n    }\n}\n";
global STUB_RULE: string = "import [JsonValue] from \"bpl-json\";\n\nexport validate;\n\n# Run the validation rule: return nullptr to pass, or the failure message,\n# which may use :attribute. Attach it with validator.ruleUsing(attribute,\n# validate).\nframe validate(_attribute: string, _value: *JsonValue) ret string {\n    return nullptr;\n}\n";
global STUB_CAST: string = "import [CastsAttributes] from \"bpl-laravel/casts\";\nimport [SqlValue] from \"bpl-laravel/sqlite\";\nimport [Statement] from \"bpl-sqlite\";\nimport [String] from \"std/string.bpl\";\n\nexport [%N];\n\n# A custom cast (CastsAttributes): get() turns the stored column into the\n# attribute's value and set() turns the value back into the stored one.\n# Text that set() returns must outlive the write that borrows it.\nstruct %N: CastsAttributes<String> {\n    # Cast the given value.\n    frame get(this: *%N, row: *Statement, column: int) ret String {\n        return String.new(row.text(column));\n    }\n\n    # Prepare the given value for storage.\n    frame set(this: *%N, value: *String) ret SqlValue {\n        return SqlValue.Text(value.data);\n    }\n}\n";
global STUB_COMPONENT: string = "import [Views] from \"bpl-laravel/view\";\n\nexport [%N];\nexport register;\n\n# The <x-%K> component's public properties, which its attributes fill.\nstruct %N {\n}\n\n# Registers <x-%K>, rendered by resources/views/components/%K.\nframe register(views: *Views) {\n    views.component<%N>(\"%K\", \"components.%K\", %N {});\n}\n";
global STUB_ENUM: string = "export [%N];\n\n# The %N enum.\nenum %N {\n    # Replace this case with the enum's cases.\n    Example,\n}\n";
global STUB_BACKED_ENUM: string = "export [%N];\n\n# The %N enum, backed by %S values: list one per case, in order, with\n# EnumCast<%N>.backedBy(\"...\") to store it.\nenum %N {\n    # Replace this case with the enum's cases.\n    Example,\n}\n";
global STUB_CLASS: string = "export [%N];\n\nstruct %N {\n    # Create a new class instance.\n    frame new() ret %N {\n        return %N {};\n    }\n}\n";
global STUB_INVOKABLE_CLASS: string = "export [%N];\n\nstruct %N {\n    # Create a new class instance.\n    frame new() ret %N {\n        return %N {};\n    }\n\n    # Invoke the class instance.\n    frame invoke(this: *%N) {\n    }\n}\n";
global STUB_INTERFACE: string = "export [%N];\n\nspec %N {\n}\n";
global STUB_EXCEPTION: string = "import strcmp, strncmp, strlen from \"std/c.bpl\";\n\nexport raise;\nexport matches;\n\n# The App\\Exceptions\\%N exception. Exceptions are thrown strings: the\n# message is the class name, optionally followed by \": \" and details.\nframe raise() {\n    throw \"App\\\\Exceptions\\\\%N\";\n}\n\n# Whether a thrown message is this exception.\nframe matches(message: string) ret bool {\n    local name: string = \"App\\\\Exceptions\\\\%N\";\n    local length: ulong = strlen(name);\n    return (message != nullptr) && ((strcmp(message, name) == 0) || ((strncmp(message, name, length) == 0) && (message[length] == ':')));\n}\n%I";
global STUB_EXCEPTION_REPORT: string = "\n# Report the exception. Returning false stops the default logging, as a\n# report() method does.\nframe report(message: string) ret bool {\n    if (!matches(message)) {\n        return true;\n    }\n    return false;\n}\n";
global STUB_EXCEPTION_RENDER: string = "\n# Render the exception into an HTTP response. Return true once the\n# response is sent; false falls back to the default rendering.\nframe render(_req: *Request, _res: *Response, _status: int, message: string) ret bool {\n    if (!matches(message)) {\n        return false;\n    }\n    return false;\n}\n";
global STUB_TEST: string = "import [Application], [RouteGroup], [Request], [Response] from \"bpl-laravel\";\nimport [TestClient], [TestResponse] from \"bpl-laravel/testing\";\n\n# The route under test. Register your application's routes instead, as\n# bootstrap/app.bpl does.\nframe welcome(_req: *Request, res: *Response) {\n    res.text(\"ok\");\n}\n\n# A basic feature test example.\nframe testExample() {\n    local app: Application = Application.new();\n    local appOwner: *Application = &app;\n    defer appOwner.destroy();\n    local web: RouteGroup = app.group(\"\");\n    web.get(\"/\", \"welcome\", welcome);\n    local client: TestClient = TestClient.new(&app);\n    local clientOwner: *TestClient = &client;\n    defer clientOwner.destroy();\n    local response: TestResponse = client.get(\"/\");\n    local responseOwner: *TestResponse = &response;\n    defer responseOwner.destroy();\n    response.assertStatus(200);\n}\n";
global STUB_UNIT_TEST: string = "import [Assert] from \"std/assert.bpl\";\n\n# A basic unit test example.\nframe testThatTrueIsTrue() {\n    Assert.isTrue(true, \"Failed asserting that false is true.\");\n}\n";
global STUB_COMPONENT_VIEW: string = "<div>\n    <!-- Simplicity is the essence of happiness. - Cedric Bledsoe -->\n</div>\n";

frame isUpper(ch: char) ret bool {
    return (ch >= 'A') && (ch <= 'Z');
}

frame isLower(ch: char) ret bool {
    return (ch >= 'a') && (ch <= 'z');
}

frame isDigitChar(ch: char) ret bool {
    return (ch >= '0') && (ch <= '9');
}

# StudlyCase class names such as PostController.
frame validStudly(name: string) ret bool {
    if ((name == nullptr) || !isUpper(name[0]) || (strlen(name) > 64)) {
        return false;
    }
    local i: int = 1;
    loop (name[i] != 0) {
        if (!isUpper(name[i]) && !isLower(name[i]) && !isDigitChar(name[i])) {
            return false;
        }
        i = i + 1;
    }
    return true;
}

# snake_case names such as create_posts_table.
frame validSnake(name: string) ret bool {
    if ((name == nullptr) || !isLower(name[0]) || (strlen(name) > 100)) {
        return false;
    }
    local i: int = 1;
    loop (name[i] != 0) {
        if (!isLower(name[i]) && !isDigitChar(name[i]) && (name[i] != '_')) {
            return false;
        }
        i = i + 1;
    }
    return name[i - 1] != '_';
}

frame validViewName(name: string) ret bool {
    if ((name == nullptr) || !isLower(name[0]) || (strlen(name) > 100)) {
        return false;
    }
    local i: int = 0;
    loop (name[i] != 0) {
        local ch: char = name[i];
        if (ch == '.') {
            if ((name[i + 1] == '.') || (name[i + 1] == 0)) {
                return false;
            }
        } else if (!isLower(ch) && !isDigitChar(ch) && (ch != '_') && (ch != '-')) {
            return false;
        }
        i = i + 1;
    }
    return true;
}

# PostController -> post_controller
frame appendSnake(out: *StringBuilder, studly: string) {
    local i: int = 0;
    loop (studly[i] != 0) {
        local ch: char = studly[i];
        if (isUpper(ch)) {
            if ((i > 0) && (isLower(studly[i - 1]) || isDigitChar(studly[i - 1]) || isLower(studly[i + 1]))) {
                out.appendChar('_');
            }
            out.appendChar(cast<char>(ch + 32));
        } else {
            out.appendChar(ch);
        }
        i = i + 1;
    }
}

# PostController -> postController
frame appendCamel(out: *StringBuilder, studly: string) {
    out.appendChar(cast<char>(studly[0] + 32));
    out.append(&studly[1]);
}

# English plural of a lower-case word, following the common Laravel cases.
frame appendPlural(out: *StringBuilder, word: string) {
    local length: int = cast<int>(strlen(word));
    local last: char = word[length - 1];
    local previous: char = cast<char>(0);
    if (length > 1) {
        previous = word[length - 2];
    }
    local vowel: bool = (previous == 'a') || (previous == 'e') || (previous == 'i') || (previous == 'o') || (previous == 'u');
    if ((last == 'y') && !vowel && (length > 1)) {
        loop (local i: int = 0; i < (length - 1); i = i + 1) {
            out.appendChar(word[i]);
        }
        out.append("ies");
        return;
    }
    out.append(word);
    if ((last == 's') || (last == 'x') || (last == 'z') || (((last == 'h') && ((previous == 'c') || (previous == 's'))))) {
        out.append("es");
    } else {
        out.appendChar('s');
    }
}

frame startsWith(text: string, prefix: string) ret bool {
    return strncmp(text, prefix, strlen(prefix)) == 0;
}

frame endsWith(text: string, suffix: string) ret bool {
    local length: long = strlen(text);
    local suffixLength: long = strlen(suffix);
    return (length >= suffixLength) && (strcmp(&text[length - suffixLength], suffix) == 0);
}

# The table a migration name refers to: create_posts_table -> posts,
# add_votes_to_users_table -> users. Returns false when no table is implied.
frame migrationTable(name: string, out: *StringBuilder, creating: *bool) ret bool {
    if (!endsWith(name, "_table")) {
        return false;
    }
    local end: int = cast<int>(strlen(name)) - 6;
    local start: int = -1;
    if (startsWith(name, "create_")) {
        start = 7;
        creating[0] = true;
    } else {
        local i: int = end - 4;
        loop (i > 0) {
            if ((strncmp(&name[i], "_to_", 4) == 0) || (strncmp(&name[i], "_in_", 4) == 0)) {
                start = i + 4;
                break;
            }
            i = i - 1;
        }
        local fromStart: int = end - 6;
        loop ((start < 0) && (fromStart > 0)) {
            if (strncmp(&name[fromStart], "_from_", 6) == 0) {
                start = fromStart + 6;
            }
            fromStart = fromStart - 1;
        }
        creating[0] = false;
    }
    if ((start < 0) || (start >= end)) {
        return false;
    }
    loop (local j: int = start; j < end; j = j + 1) {
        out.appendChar(name[j]);
    }
    return true;
}

frame appendKebab(out: *StringBuilder, studly: string) {
    local snake: StringBuilder = StringBuilder.new(32);
    appendSnake(&snake, studly);
    local text: string = snake.toString();
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if (text[i] == '_') {
            out.appendChar('-');
        } else {
            out.appendChar(text[i]);
        }
    }
    snake.destroy();
}

# Expands a generator stub; see STUB_EVENT.
frame stub(out: *StringBuilder, template: string, name: string, other: string, signature: string, imports: string) {
    local i: int = 0;
    loop (template[i] != 0) {
        local ch: char = template[i];
        local next: char = template[i + 1];
        if (ch != '%') {
            out.appendChar(ch);
            i = i + 1;
            continue;
        }
        if (next == 'N') {
            out.append(name);
        } else if (next == 'S') {
            appendSnake(out, name);
        } else if (next == 'K') {
            appendKebab(out, name);
        } else if (next == 'C') {
            out.append(signature);
        } else if (next == 'O') {
            out.append(other);
        } else if (next == 'o') {
            appendSnake(out, other);
        } else if (next == 'c') {
            appendCamel(out, other);
        } else if (next == 'I') {
            out.append(imports);
        } else {
            out.appendChar(ch);
            i = i + 1;
            continue;
        }
        i = i + 2;
    }
}

# The value of `--option=value` in argv[first..argc), or nullptr.
frame optionValue(argc: int, argv: *string, first: int, option: string) ret string {
    local length: long = strlen(option);
    loop (local i: int = first; i < argc; i = i + 1) {
        if ((strncmp(argv[i], option, length) == 0) && (argv[i][length] == '=')) {
            return &argv[i][length + 1];
        }
    }
    return nullptr;
}

frame hasFlag(argc: int, argv: *string, first: int, flag: string) ret bool {
    loop (local i: int = first; i < argc; i = i + 1) {
        if (strcmp(argv[i], flag) == 0) {
            return true;
        }
    }
    return false;
}

# Every argument after the name is one of the allowed options (each
# "--name" or "--name=" prefix in the space-separated `allowed`).
frame onlyOptions(argc: int, argv: *string, allowed: string) ret bool {
    loop (local i: int = 1; i < argc; i = i + 1) {
        local argument: string = argv[i];
        local known: bool = false;
        local start: int = 0;
        loop ((allowed[start] != 0) && !known) {
            local end: int = start;
            loop ((allowed[end] != 0) && (allowed[end] != ' ')) {
                end = end + 1;
            }
            local length: long = cast<long>(end - start);
            if (strncmp(argument, &allowed[start], length) == 0) {
                if (allowed[end - 1] == '=') {
                    known = argument[length] != 0;
                } else {
                    known = argument[length] == 0;
                }
            }
            start = end;
            if (allowed[start] == ' ') {
                start = start + 1;
            }
        }
        if (!known) {
            return false;
        }
    }
    return true;
}

frame line(out: *StringBuilder, text: string) {
    out.append(text);
    out.appendChar('\n');
}

# Artisan `make:*` generators for a Laravel-style BPL project rooted at
# `base`. Generated files follow the Notes starter layout. Existing files
# are never overwritten. The console borrows this value.
struct MakeCommands {
    base: string,

    frame new(base: string) ret MakeCommands {
        if ((base == nullptr) || (base[0] == 0)) {
            throw "Missing project directory";
        }
        return MakeCommands { base: base };
    }

    frame register(this: *MakeCommands, console: *Console) {
        console.register("make:migration", "Create a migration file <name>", this.makeMigration);
        console.register("make:model", "Create a model <Name> [-m]", this.makeModel);
        console.register("make:controller", "Create a controller <Name> [--resource|--api]", this.makeController);
        console.register("make:request", "Create a form request <Name>", this.makeRequest);
        console.register("make:middleware", "Create a middleware <Name>", this.makeMiddleware);
        console.register("make:view", "Create a Blade view <name.path>", this.makeView);
        console.register("make:cache-table", "Create a migration for the cache database tables", this.makeCacheTable);
        console.register("make:job", "Create a queued job <Name>", this.makeJob);
        console.register("make:seeder", "Create a seeder <Name>", this.makeSeeder);
        console.register("make:mail", "Create a mailable <Name>", this.makeMail);
        console.register("make:notification", "Create a notification <Name>", this.makeNotification);
        console.register("make:notifications-table", "Create a migration for the notifications table", this.makeNotificationsTable);
        console.register("make:factory", "Create a model factory <Name>Factory [--model=Name]", this.makeFactory);
        console.register("make:observer", "Create an observer <Name>Observer [--model=Name]", this.makeObserver);
        console.register("make:queue-table", "Create a migration for the queue jobs database table", this.makeQueueTable);
        console.register("make:queue-failed-table", "Create a migration for the failed queue jobs database table", this.makeQueueFailedTable);
        console.register("make:queue-batches-table", "Create a migration for the batches database table", this.makeQueueBatchesTable);
        console.register("make:event", "Create a new event struct <Name>", this.makeEvent);
        console.register("make:listener", "Create a new event listener <Name> --event=Event [--queued]", this.makeListener);
        console.register("make:command", "Create a new Artisan command <Name> [--command=signature]", this.makeCommand);
        console.register("make:policy", "Create a new policy <Name>Policy [--model=Name]", this.makePolicy);
        console.register("make:rule", "Create a new validation rule <Name>", this.makeRule);
        console.register("make:cast", "Create a new custom Eloquent cast <Name>", this.makeCast);
        console.register("make:component", "Create a new view component <Name> [--view]", this.makeComponent);
        console.register("make:enum", "Create a new enum <Name> [--string|--int]", this.makeEnum);
        console.register("make:class", "Create a new class <Name> [--invokable]", this.makeClass);
        console.register("make:interface", "Create a new interface (spec) <Name>", this.makeInterface);
        console.register("make:exception", "Create a new custom exception <Name> [--render] [--report]", this.makeException);
        console.register("make:test", "Create a new test file <Name> [--unit]", this.makeTest);
        console.register("lang:publish", "Publish all language files that are available for customization [--existing] [--force]", this.langPublish);
    }

    # Writes `template` for `name` as <directory>/<snake>.bpl.
    frame generate(this: *MakeCommands, directory: string, kind: string, template: string, name: string, other: string, signature: string, imports: string) ret bool {
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        appendSnake(&file, name);
        file.append(".bpl");
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        stub(&out, template, name, other, signature, imports);
        return this.create(directory, &file, &out, kind);
    }

    # Laravel's make:event: an event struct in app/events/.
    frame makeEvent(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validStudly(argv[0])) {
            return this.usage("make:event <StudlyName>");
        }
        if (!this.generate("app/events", "Event", STUB_EVENT, argv[0], "", "", "")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:listener: handle and register frames in app/listeners/
    # for the --event struct; --queued registers a ShouldQueue listener.
    frame makeListener(this: *MakeCommands, argc: int, argv: *string) ret int {
        local event: string = optionValue(argc, argv, 1, "--event");
        if ((argc < 2) || !validStudly(argv[0]) || (event == nullptr) || !validStudly(event) || !onlyOptions(argc, argv, "--event= --queued")) {
            return this.usage("make:listener <StudlyName> --event=<Event> [--queued]");
        }
        local template: string = STUB_LISTENER;
        if (hasFlag(argc, argv, 1, "--queued")) {
            template = STUB_QUEUED_LISTENER;
        }
        if (!this.generate("app/listeners", "Listener", template, argv[0], event, "", "")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:command: a command in app/console/commands/ named
    # app:<kebab-name> (or --command), then the app/console/commands.bpl
    # registry whose defineCommands(console) registers them all.
    frame makeCommand(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc < 1) || !validStudly(argv[0]) || !onlyOptions(argc, argv, "--command=")) {
            return this.usage("make:command <StudlyName> [--command=signature]");
        }
        local signature: StringBuilder = StringBuilder.new(32);
        local signatureOwner: *StringBuilder = &signature;
        defer signatureOwner.destroy();
        local given: string = optionValue(argc, argv, 1, "--command");
        if (given != nullptr) {
            loop (local i: int = 0; given[i] != 0; i = i + 1) {
                local ch: char = given[i];
                if (!isLower(ch) && !isUpper(ch) && !isDigitChar(ch) && (ch != ':') && (ch != '-') && (ch != '_')) {
                    return this.usage("make:command <StudlyName> [--command=signature]");
                }
            }
            signature.append(given);
        } else {
            signature.append("app:");
            appendKebab(&signature, argv[0]);
        }
        if (!this.generate("app/console/commands", "Console command", STUB_COMMAND, argv[0], "", signature.toString(), "")) {
            return 1;
        }
        if (!this.writeIndex("app/console/commands", "app/console/commands.bpl", "# Generated by `make:command` from app/console/commands/. Each command exports `register`.", "import [Console] from \"bpl-laravel\";", "command", "defineCommands", "console: *Console")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:policy: a policy struct with the model abilities for
    # --model (or the name without "Policy") and the User model.
    frame makePolicy(this: *MakeCommands, argc: int, argv: *string) ret int {
        local model: StringBuilder = StringBuilder.new(32);
        local modelOwner: *StringBuilder = &model;
        defer modelOwner.destroy();
        if (argc >= 1) {
            local given: string = optionValue(argc, argv, 1, "--model");
            if (given != nullptr) {
                model.append(given);
            } else if (endsWith(argv[0], "Policy") && (strlen(argv[0]) > 6)) {
                loop (local i: int = 0; i < (cast<int>(strlen(argv[0])) - 6); i = i + 1) {
                    model.appendChar(argv[0][i]);
                }
            }
        }
        if ((argc < 1) || !validStudly(argv[0]) || !onlyOptions(argc, argv, "--model=") || (model.len() == 0) || !validStudly(model.toString())) {
            return this.usage("make:policy <StudlyName>Policy [--model=Name]");
        }
        local imports: StringBuilder = StringBuilder.new(128);
        local importsOwner: *StringBuilder = &imports;
        defer importsOwner.destroy();
        local isUser: bool = strcmp(model.toString(), "User") == 0;
        if (!isUser) {
            imports.append("import [");
            imports.append(model.toString());
            imports.append("] from \"../models/");
            appendSnake(&imports, model.toString());
            imports.append(".bpl\";\n");
        }
        imports.append("import [User] from \"../models/user.bpl\";\n");
        local template: StringBuilder = StringBuilder.new(2048);
        local templateOwner: *StringBuilder = &template;
        defer templateOwner.destroy();
        # A User policy names its resource parameter `model`, as Laravel's
        # stub does.
        local text: string = STUB_POLICY;
        loop (local i: int = 0; text[i] != 0; i = i + 1) {
            if (isUser && (text[i] == '%') && (text[i + 1] == 'c')) {
                template.append("model");
                i = i + 1;
            } else {
                template.appendChar(text[i]);
            }
        }
        if (!this.generate("app/policies", "Policy", template.toString(), argv[0], model.toString(), "", imports.toString())) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:rule: a closure rule for validator.ruleUsing.
    frame makeRule(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validStudly(argv[0])) {
            return this.usage("make:rule <StudlyName>");
        }
        if (!this.generate("app/rules", "Rule", STUB_RULE, argv[0], "", "", "")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:cast: a CastsAttributes<String> struct in app/casts/.
    frame makeCast(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validStudly(argv[0])) {
            return this.usage("make:cast <StudlyName>");
        }
        if (!this.generate("app/casts", "Cast", STUB_CAST, argv[0], "", "", "")) {
            return 1;
        }
        return 0;
    }

    # GeneratorCommand's default namespace for enums, classes and
    # interfaces: `preferred` when the application has that directory,
    # otherwise app/.
    frame appDirectory(this: *MakeCommands, preferred: string, second: string) ret string {
        local folder: StringBuilder = StringBuilder.new(64);
        this.path(&folder, preferred);
        local found: bool = FS.exists(folder.toString());
        folder.clear();
        this.path(&folder, second);
        local foundSecond: bool = FS.exists(folder.toString());
        folder.destroy();
        if (found) {
            return preferred;
        }
        if (foundSecond) {
            return second;
        }
        return "app";
    }

    # Laravel's make:enum: an enum in app/enums/ (or app/enumerations/, or
    # app/). --string and --int describe a backed enum, whose values
    # EnumCast.backedBy lists.
    frame makeEnum(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc < 1) || !validStudly(argv[0]) || !onlyOptions(argc, argv, "--string --int") || (hasFlag(argc, argv, 1, "--string") && hasFlag(argc, argv, 1, "--int"))) {
            return this.usage("make:enum <StudlyName> [--string|--int]");
        }
        local template: string = STUB_ENUM;
        local backing: string = "";
        if (hasFlag(argc, argv, 1, "--string")) {
            template = STUB_BACKED_ENUM;
            backing = "string";
        } else if (hasFlag(argc, argv, 1, "--int")) {
            template = STUB_BACKED_ENUM;
            backing = "integer";
        }
        if (!this.generate(this.appDirectory("app/enums", "app/enumerations"), "Enum", template, argv[0], "", backing, "")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:class: a struct with a constructor in app/;
    # --invokable adds invoke().
    frame makeClass(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc < 1) || !validStudly(argv[0]) || !onlyOptions(argc, argv, "--invokable")) {
            return this.usage("make:class <StudlyName> [--invokable]");
        }
        local template: string = STUB_CLASS;
        if (hasFlag(argc, argv, 1, "--invokable")) {
            template = STUB_INVOKABLE_CLASS;
        }
        if (!this.generate("app", "Class", template, argv[0], "", "", "")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:interface: a spec in app/contracts/ (or
    # app/interfaces/, or app/).
    frame makeInterface(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validStudly(argv[0])) {
            return this.usage("make:interface <StudlyName>");
        }
        if (!this.generate(this.appDirectory("app/contracts", "app/interfaces"), "Interface", STUB_INTERFACE, argv[0], "", "", "")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:test: a `bpl test` file of test frames,
    # tests/feature/<snake>.bpl (a TestClient request against an
    # application) or, with --unit, tests/unit/<snake>.bpl. Names ending
    # in Test give the *_test.bpl files `bpl test` discovers.
    frame makeTest(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc < 1) || !validStudly(argv[0]) || !onlyOptions(argc, argv, "--unit")) {
            return this.usage("make:test <StudlyName> [--unit]");
        }
        local directory: string = "tests/feature";
        local template: string = STUB_TEST;
        if (hasFlag(argc, argv, 1, "--unit")) {
            directory = "tests/unit";
            template = STUB_UNIT_TEST;
        }
        if (!this.generate(directory, "Test", template, argv[0], "", "", "")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:exception in app/exceptions/: raise() and matches()
    # for the thrown message, plus --report and --render callbacks and a
    # register(exceptions) that installs them.
    frame makeException(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc < 1) || !validStudly(argv[0]) || !onlyOptions(argc, argv, "--render --report")) {
            return this.usage("make:exception <StudlyName> [--render] [--report]");
        }
        local report: bool = hasFlag(argc, argv, 1, "--report");
        local render: bool = hasFlag(argc, argv, 1, "--render");
        local extra: StringBuilder = StringBuilder.new(512);
        local extraOwner: *StringBuilder = &extra;
        defer extraOwner.destroy();
        if (report) {
            extra.append(STUB_EXCEPTION_REPORT);
        }
        if (render) {
            extra.append(STUB_EXCEPTION_RENDER);
        }
        if (report || render) {
            extra.append("\n# Installs the exception's callbacks on the handler.\nframe register(exceptions: *Exceptions) {\n");
            if (report) {
                extra.append("    exceptions.reportable(report);\n");
            }
            if (render) {
                extra.append("    exceptions.renderable(render);\n");
            }
            extra.append("}\n");
        }
        local template: StringBuilder = StringBuilder.new(1024);
        local templateOwner: *StringBuilder = &template;
        defer templateOwner.destroy();
        if (render) {
            template.append("import [Request], [Response] from \"bpl-laravel\";\n");
        }
        if (report || render) {
            template.append("import [Exceptions] from \"bpl-laravel/exceptions\";\n");
        }
        template.append(STUB_EXCEPTION);
        if (report) {
            template.append("export report;\n");
        }
        if (render) {
            template.append("export render;\n");
        }
        if (report || render) {
            template.append("export register;\n");
        }
        if (!this.generate("app/exceptions", "Exception", template.toString(), argv[0], "", "", extra.toString())) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:component: a class-based component struct in
    # app/view/components/ and its view; --view writes only the view, an
    # anonymous component.
    frame makeComponent(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc < 1) || !validStudly(argv[0]) || !onlyOptions(argc, argv, "--view")) {
            return this.usage("make:component <StudlyName> [--view]");
        }
        if (!hasFlag(argc, argv, 1, "--view") && !this.generate("app/view/components", "Component", STUB_COMPONENT, argv[0], "", "", "")) {
            return 1;
        }
        local view: StringBuilder = StringBuilder.new(32);
        local viewOwner: *StringBuilder = &view;
        defer viewOwner.destroy();
        appendKebab(&view, argv[0]);
        view.append(".blade.html");
        local contents: StringBuilder = StringBuilder.new(128);
        local contentsOwner: *StringBuilder = &contents;
        defer contentsOwner.destroy();
        contents.append(STUB_COMPONENT_VIEW);
        if (!this.create("resources/views/components", &view, &contents, "View")) {
            return 1;
        }
        return 0;
    }

    # Laravel's lang:publish: copies the framework's auth, pagination,
    # passwords and validation files to lang/en. Existing files are kept
    # unless --force; --existing overwrites only the files already there.
    frame langPublish(this: *MakeCommands, argc: int, argv: *string) ret int {
        local existing: bool = false;
        local force: bool = false;
        loop (local i: int = 0; i < argc; i = i + 1) {
            if (strcmp(argv[i], "--existing") == 0) {
                existing = true;
            } else if (strcmp(argv[i], "--force") == 0) {
                force = true;
            } else {
                return this.usage("lang:publish [--existing] [--force]");
            }
        }
        local folder: StringBuilder = StringBuilder.new(64);
        local folderOwner: *StringBuilder = &folder;
        defer folderOwner.destroy();
        this.path(&folder, "lang/en");
        if (!FS.mkdirp(folder.toString())) {
            printf("Cannot create %s\n", folder.toString());
            return 1;
        }
        loop (local index: int = 0; index < langStubCount(); index = index + 1) {
            local target: StringBuilder = StringBuilder.new(96);
            local targetOwner: *StringBuilder = &target;
            defer targetOwner.destroy();
            target.append(folder.toString());
            target.appendChar('/');
            target.append(langStubName(index));
            local present: bool = FS.exists(target.toString());
            if ((!existing && (!present || force)) || (existing && present)) {
                if (!FS.writeFile(target.toString(), langStubSource(index))) {
                    printf("Cannot write %s\n", target.toString());
                    return 1;
                }
            }
        }
        printf("Language files published successfully.\n");
        return 0;
    }

    frame path(this: *MakeCommands, out: *StringBuilder, directory: string) {
        out.append(this.base);
        out.appendChar('/');
        out.append(directory);
    }

    # Writes a new file, creating parent directories. Returns false and
    # prints a message when the file already exists or cannot be written.
    frame create(this: *MakeCommands, directory: string, file: *StringBuilder, contents: *StringBuilder, kind: string) ret bool {
        local folder: StringBuilder = StringBuilder.new(64);
        local folderOwner: *StringBuilder = &folder;
        defer folderOwner.destroy();
        this.path(&folder, directory);
        local target: StringBuilder = StringBuilder.new(96);
        local targetOwner: *StringBuilder = &target;
        defer targetOwner.destroy();
        target.append(folder.toString());
        target.appendChar('/');
        target.append(file.toString());
        if (FS.exists(target.toString())) {
            printf("%s [%s/%s] already exists.\n", kind, directory, file.toString());
            return false;
        }
        # The parent of a nested view may be deeper than `directory`.
        local parent: StringBuilder = StringBuilder.new(96);
        local parentOwner: *StringBuilder = &parent;
        defer parentOwner.destroy();
        local text: string = target.toString();
        local slash: int = -1;
        local i: int = 0;
        loop (text[i] != 0) {
            if (text[i] == '/') {
                slash = i;
            }
            i = i + 1;
        }
        loop (local j: int = 0; j < slash; j = j + 1) {
            parent.appendChar(text[j]);
        }
        if (!FS.mkdirp(parent.toString()) || !FS.writeFile(text, contents.toString())) {
            printf("Cannot write %s\n", text);
            return false;
        }
        printf("%s [%s/%s] created successfully.\n", kind, directory, file.toString());
        return true;
    }

    frame usage(this: *MakeCommands, text: string) ret int {
        printf("Usage: %s\n", text);
        return 2;
    }

    # -------------------------------------------------------------------
    # Migrations
    # -------------------------------------------------------------------

    # Writes the migration `<timestamp>_<name>.bpl`: `contents` when given,
    # otherwise a stub chosen from the name, and rewrites the registry.
    frame migration(this: *MakeCommands, name: string, contents: *StringBuilder) ret bool {
        local now: DateTime = DateTime.now();
        local stamp: String = now.formatPattern("%Y_%m_%d_%H%M%S");
        local stampOwner: *String = &stamp;
        defer stampOwner.destroy();
        # Refuse a second migration with the same name, like Laravel.
        local folder: StringBuilder = StringBuilder.new(64);
        local folderOwner: *StringBuilder = &folder;
        defer folderOwner.destroy();
        this.path(&folder, "database/migrations");
        local existing: Array<String> = FS.listDir(folder.toString());
        local suffix: StringBuilder = StringBuilder.new(64);
        suffix.appendChar('_');
        suffix.append(name);
        suffix.append(".bpl");
        local duplicate: bool = false;
        loop (local i: int = 0; i < existing.len(); i = i + 1) {
            if (endsWith(existing.getRef(i).data, suffix.toString()) && (strlen(existing.getRef(i).data) == (strlen(name) + 22))) {
                duplicate = true;
            }
            existing.getRef(i).destroy();
        }
        existing.destroy();
        suffix.destroy();
        if (duplicate) {
            printf("A %s migration already exists.\n", name);
            return false;
        }
        local file: StringBuilder = StringBuilder.new(64);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        file.append(stamp.data);
        file.appendChar('_');
        file.append(name);
        file.append(".bpl");
        local table: StringBuilder = StringBuilder.new(32);
        local tableOwner: *StringBuilder = &table;
        defer tableOwner.destroy();
        local creating: bool = false;
        local known: bool = migrationTable(name, &table, &creating);
        local out: StringBuilder = StringBuilder.new(512);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [Schema], [Blueprint] from \"bpl-laravel/database\";");
        line(&out, "");
        line(&out, "export up;");
        line(&out, "export down;");
        line(&out, "");
        if (contents != nullptr) {
            out.append(contents.toString());
        } else if (known && creating) {
            line(&out, "frame columns(table: *Blueprint) {");
            line(&out, "    table.id();");
            line(&out, "    table.timestamps();");
            line(&out, "}");
            line(&out, "");
            line(&out, "frame up(schema: *Schema) {");
            out.append("    schema.create(\"");
            out.append(table.toString());
            line(&out, "\", columns);");
            line(&out, "}");
            line(&out, "");
            line(&out, "frame down(schema: *Schema) {");
            out.append("    schema.dropIfExists(\"");
            out.append(table.toString());
            line(&out, "\");");
            line(&out, "}");
        } else if (known) {
            line(&out, "frame change(_table: *Blueprint) {");
            line(&out, "}");
            line(&out, "");
            line(&out, "frame revert(_table: *Blueprint) {");
            line(&out, "}");
            line(&out, "");
            line(&out, "frame up(schema: *Schema) {");
            out.append("    schema.table(\"");
            out.append(table.toString());
            line(&out, "\", change);");
            line(&out, "}");
            line(&out, "");
            line(&out, "frame down(schema: *Schema) {");
            out.append("    schema.table(\"");
            out.append(table.toString());
            line(&out, "\", revert);");
            line(&out, "}");
        } else {
            line(&out, "frame up(_schema: *Schema) {");
            line(&out, "}");
            line(&out, "");
            line(&out, "frame down(_schema: *Schema) {");
            line(&out, "}");
        }
        if (!this.create("database/migrations", &file, &out, "Migration")) {
            return false;
        }
        return this.writeRegistry();
    }

    # Regenerates database/migrations.bpl from the migration files, ordered by
    # file name, so the timestamp prefixes give the run order.
    frame writeRegistry(this: *MakeCommands) ret bool {
        local folder: StringBuilder = StringBuilder.new(64);
        local folderOwner: *StringBuilder = &folder;
        defer folderOwner.destroy();
        this.path(&folder, "database/migrations");
        local names: Array<String> = FS.listDir(folder.toString());
        local namesOwner: *Array<String> = &names;
        defer {
            loop (local k: int = 0; k < namesOwner.len(); k = k + 1) {
                namesOwner.getRef(k).destroy();
            }
            namesOwner.destroy();
        }
        # Insertion sort keeps this dependency-free; directories are small.
        loop (local i: int = 1; i < names.len(); i = i + 1) {
            local j: int = i;
            loop ((j > 0) && (strcmp(names.getRef(j - 1).data, names.getRef(j).data) > 0)) {
                names.swap(j - 1, j);
                j = j - 1;
            }
        }
        local imports: StringBuilder = StringBuilder.new(512);
        local importsOwner: *StringBuilder = &imports;
        defer importsOwner.destroy();
        local body: StringBuilder = StringBuilder.new(512);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        local count: int = 0;
        loop (local i: int = 0; i < names.len(); i = i + 1) {
            local file: string = names.getRef(i).data;
            if (!endsWith(file, ".bpl") || (file[0] == '.')) {
                continue;
            }
            count = count + 1;
            imports.append("import * as migration");
            imports.appendInt(count);
            imports.append(" from \"./migrations/");
            imports.append(file);
            line(&imports, "\";");
            body.append("    migrator.add(\"");
            loop (local c: int = 0; c < (cast<int>(strlen(file)) - 4); c = c + 1) {
                body.appendChar(file[c]);
            }
            body.append("\", migration");
            body.appendInt(count);
            body.append(".up, migration");
            body.appendInt(count);
            line(&body, ".down);");
        }
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "# Generated by `make:migration` from database/migrations/. Each migration");
        line(&out, "# exports `up` and `down`; the file names give the run order.");
        line(&out, "import [Migrator] from \"bpl-laravel/database\";");
        out.append(imports.toString());
        line(&out, "");
        line(&out, "export defineMigrations;");
        line(&out, "");
        if (count == 0) {
            line(&out, "frame defineMigrations(_migrator: *Migrator) {");
        } else {
            line(&out, "frame defineMigrations(migrator: *Migrator) {");
        }
        out.append(body.toString());
        line(&out, "}");
        local target: StringBuilder = StringBuilder.new(64);
        local targetOwner: *StringBuilder = &target;
        defer targetOwner.destroy();
        this.path(&target, "database/migrations.bpl");
        if (!FS.writeFile(target.toString(), out.toString())) {
            printf("Cannot write %s\n", target.toString());
            return false;
        }
        return true;
    }

    # Laravel's make:cache-table: the cache and cache_locks tables the
    # database cache store and its locks use.
    frame makeCacheTable(this: *MakeCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            return this.usage("make:cache-table");
        }
        local body: StringBuilder = StringBuilder.new(768);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        line(&body, "frame cache(table: *Blueprint) {");
        line(&body, "    table.string(\"key\", 255).primary();");
        line(&body, "    table.mediumText(\"value\");");
        line(&body, "    table.integer(\"expiration\").index();");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame cacheLocks(table: *Blueprint) {");
        line(&body, "    table.string(\"key\", 255).primary();");
        line(&body, "    table.string(\"owner\", 255);");
        line(&body, "    table.integer(\"expiration\").index();");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame up(schema: *Schema) {");
        line(&body, "    schema.create(\"cache\", cache);");
        line(&body, "    schema.create(\"cache_locks\", cacheLocks);");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame down(schema: *Schema) {");
        line(&body, "    schema.dropIfExists(\"cache\");");
        line(&body, "    schema.dropIfExists(\"cache_locks\");");
        line(&body, "}");
        if (this.migration("create_cache_table", &body)) {
            return 0;
        }
        return 1;
    }

    # Laravel's make:job: a job struct, its handler and a register frame in
    # app/jobs/, then the app/jobs.bpl registry the queue worker uses.
    frame makeJob(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validStudly(argv[0])) {
            return this.usage("make:job <StudlyName>");
        }
        local name: string = argv[0];
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        appendSnake(&file, name);
        file.append(".bpl");
        local out: StringBuilder = StringBuilder.new(512);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [Queue] from \"bpl-laravel/queue\";");
        line(&out, "");
        out.append("export [");
        out.append(name);
        line(&out, "];");
        line(&out, "export register;");
        line(&out, "");
        line(&out, "# The job's data, stored as JSON in the jobs table.");
        out.append("struct ");
        out.append(name);
        line(&out, " {");
        line(&out, "    id: int,");
        line(&out, "}");
        line(&out, "");
        line(&out, "# Runs on the queue worker; throw to retry or fail the job.");
        out.append("frame handle(_job: *");
        out.append(name);
        line(&out, ") {");
        line(&out, "}");
        line(&out, "");
        line(&out, "# Dispatch with queue.dispatch<...>(\"<Name>\", &job, &options).");
        line(&out, "frame register(queue: *Queue) {");
        out.append("    queue.handle<");
        out.append(name);
        out.append(">(\"");
        out.append(name);
        line(&out, "\", handle);");
        line(&out, "}");
        if (!this.create("app/jobs", &file, &out, "Job")) {
            return 1;
        }
        if (!this.writeJobRegistry()) {
            return 1;
        }
        return 0;
    }

    # Regenerates app/jobs.bpl from app/jobs/, ordered by file name.
    frame writeJobRegistry(this: *MakeCommands) ret bool {
        return this.writeIndex("app/jobs", "app/jobs.bpl", "# Generated by `make:job` from app/jobs/. Each job exports `register`.", "import [Queue] from \"bpl-laravel/queue\";", "job", "defineJobs", "queue: *Queue");
    }

    # Regenerates database/seeders.bpl from database/seeders/.
    frame writeSeederRegistry(this: *MakeCommands) ret bool {
        return this.writeIndex("database/seeders", "database/seeders.bpl", "# Generated by `make:seeder` from database/seeders/. Each seeder exports\n# `register`.", "import [Seeders] from \"bpl-laravel/database\";", "seeder", "defineSeeders", "seeders: *Seeders");
    }

    # Writes `target`, a registry whose `define` frame calls `register` from
    # every module in `directory`, ordered by file name. `parameter` is the
    # frame's single parameter, such as "queue: *Queue".
    frame writeIndex(this: *MakeCommands, directory: string, target: string, header: string, imported: string, alias: string, define: string, parameter: string) ret bool {
        local folder: StringBuilder = StringBuilder.new(64);
        local folderOwner: *StringBuilder = &folder;
        defer folderOwner.destroy();
        this.path(&folder, directory);
        local names: Array<String> = FS.listDir(folder.toString());
        local namesOwner: *Array<String> = &names;
        defer {
            loop (local k: int = 0; k < namesOwner.len(); k = k + 1) {
                namesOwner.getRef(k).destroy();
            }
            namesOwner.destroy();
        }
        loop (local i: int = 1; i < names.len(); i = i + 1) {
            local j: int = i;
            loop ((j > 0) && (strcmp(names.getRef(j - 1).data, names.getRef(j).data) > 0)) {
                names.swap(j - 1, j);
                j = j - 1;
            }
        }
        # The parameter name is the text before ':'.
        local argument: StringBuilder = StringBuilder.new(16);
        local argumentOwner: *StringBuilder = &argument;
        defer argumentOwner.destroy();
        loop (local i: int = 0; (parameter[i] != 0) && (parameter[i] != ':'); i = i + 1) {
            argument.appendChar(parameter[i]);
        }
        local relative: string = directory;
        loop (local i: int = 0; directory[i] != 0; i = i + 1) {
            if (directory[i] == '/') {
                relative = &directory[i + 1];
            }
        }
        local imports: StringBuilder = StringBuilder.new(256);
        local importsOwner: *StringBuilder = &imports;
        defer importsOwner.destroy();
        local body: StringBuilder = StringBuilder.new(256);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        local count: int = 0;
        loop (local i: int = 0; i < names.len(); i = i + 1) {
            local entry: string = names.getRef(i).data;
            if (!endsWith(entry, ".bpl") || (entry[0] == '.')) {
                continue;
            }
            count = count + 1;
            imports.append("import * as ");
            imports.append(alias);
            imports.appendInt(count);
            imports.append(" from \"./");
            imports.append(relative);
            imports.appendChar('/');
            imports.append(entry);
            line(&imports, "\";");
            body.append("    ");
            body.append(alias);
            body.appendInt(count);
            body.append(".register(");
            body.append(argument.toString());
            line(&body, ");");
        }
        local out: StringBuilder = StringBuilder.new(512);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, header);
        line(&out, imported);
        out.append(imports.toString());
        line(&out, "");
        out.append("export ");
        out.append(define);
        line(&out, ";");
        line(&out, "");
        out.append("frame ");
        out.append(define);
        out.appendChar('(');
        if (count == 0) {
            out.appendChar('_');
        }
        out.append(parameter);
        line(&out, ") {");
        out.append(body.toString());
        line(&out, "}");
        local path: StringBuilder = StringBuilder.new(64);
        local pathOwner: *StringBuilder = &path;
        defer pathOwner.destroy();
        this.path(&path, target);
        if (!FS.writeFile(path.toString(), out.toString())) {
            printf("Cannot write %s\n", path.toString());
            return false;
        }
        return true;
    }

    # Laravel's make:seeder: a seeder in database/seeders/ with its run and
    # register frames, then the database/seeders.bpl registry db:seed uses.
    frame makeSeeder(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validStudly(argv[0])) {
            return this.usage("make:seeder <StudlyName>");
        }
        local name: string = argv[0];
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        appendSnake(&file, name);
        file.append(".bpl");
        local out: StringBuilder = StringBuilder.new(512);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [Seeder], [Seeders] from \"bpl-laravel/database\";");
        line(&out, "");
        line(&out, "export register;");
        line(&out, "");
        line(&out, "# Runs the database seeds: write through seeder.db or call other seeders");
        line(&out, "# with seeder.call(\"Name\").");
        line(&out, "frame run(_seeder: *Seeder) {");
        line(&out, "}");
        line(&out, "");
        line(&out, "frame register(seeders: *Seeders) {");
        out.append("    seeders.add(\"");
        out.append(name);
        line(&out, "\", run);");
        line(&out, "}");
        if (!this.create("database/seeders", &file, &out, "Seeder")) {
            return 1;
        }
        if (!this.writeSeederRegistry()) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:mail: app/mail/<snake>.bpl with a build frame that
    # names the mailable and sets its default subject, the class name as a
    # headline ("OrderShipped" becomes "Order Shipped").
    # Laravel's make:mail: app/mail/<snake>.bpl with a build frame that
    # names the mailable and sets its subject. --markdown=<view> also writes
    # the view with Laravel's Markdown stub, which build renders through
    # MailMarkdown.
    frame makeMail(this: *MakeCommands, argc: int, argv: *string) ret int {
        local view: string = nullptr;
        if ((argc == 2) && (strncmp(argv[1], "--markdown=", 11) == 0)) {
            view = &argv[1][11];
        }
        if (((argc != 1) && (view == nullptr)) || (argc < 1) || !validStudly(argv[0]) || ((view != nullptr) && !validViewName(view))) {
            return this.usage("make:mail <StudlyName> [--markdown=view.name]");
        }
        local name: string = argv[0];
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        appendSnake(&file, name);
        file.append(".bpl");
        local out: StringBuilder = StringBuilder.new(512);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [MailMessage] from \"bpl-laravel/mail\";");
        if (view != nullptr) {
            line(&out, "import [MailMarkdown] from \"bpl-laravel/mail_markdown\";");
        }
        line(&out, "");
        line(&out, "export build;");
        line(&out, "");
        if (view != nullptr) {
            out.append("# The data the ");
            out.append(view);
            line(&out, " view reads.");
            out.append("struct ");
            out.append(name);
            line(&out, "Content {");
            line(&out, "    url: string,");
            line(&out, "}");
            line(&out, "");
            out.append("# The ");
            out.append(name);
            line(&out, " mailable. Add the recipients, then send it with");
            line(&out, "# mailer.send(message).");
            line(&out, "frame build(message: *MailMessage, markdown: *MailMarkdown) {");
        } else {
            out.append("# The ");
            out.append(name);
            line(&out, " mailable. Add the recipients and content, such as");
            line(&out, "# message.recipient(address, name).html(views.render(...)), then send it");
            line(&out, "# with mailer.send(message).");
            line(&out, "frame build(message: *MailMessage) {");
        }
        out.append("    message.mailable(\"");
        out.append(name);
        out.append("\").subject(\"");
        loop (local i: int = 0; name[i] != 0; i = i + 1) {
            if ((i > 0) && isUpper(name[i]) && !isUpper(name[i - 1])) {
                out.appendChar(' ');
            }
            out.appendChar(name[i]);
        }
        line(&out, "\");");
        if (view != nullptr) {
            out.append("    local content: ");
            out.append(name);
            out.append("Content = ");
            out.append(name);
            line(&out, "Content { url: \"\" };");
            out.append("    markdown.build<");
            out.append(name);
            out.append("Content>(message, \"");
            out.append(view);
            line(&out, "\", &content);");
        }
        line(&out, "}");
        if (view != nullptr) {
            local viewFile: StringBuilder = StringBuilder.new(48);
            local viewFileOwner: *StringBuilder = &viewFile;
            defer viewFileOwner.destroy();
            loop (local i: int = 0; view[i] != 0; i = i + 1) {
                if (view[i] == '.') {
                    viewFile.appendChar('/');
                } else {
                    viewFile.appendChar(view[i]);
                }
            }
            viewFile.append(".blade.html");
            local stub: StringBuilder = StringBuilder.new(256);
            local stubOwner: *StringBuilder = &stub;
            defer stubOwner.destroy();
            line(&stub, "<x-mail::message>");
            line(&stub, "# Introduction");
            line(&stub, "");
            line(&stub, "The body of your message.");
            line(&stub, "");
            line(&stub, "<x-mail::button :url=\"$url\">");
            line(&stub, "Button Text");
            line(&stub, "</x-mail::button>");
            line(&stub, "");
            line(&stub, "Thanks,<br>");
            line(&stub, "{{ config('app.name') }}");
            line(&stub, "</x-mail::message>");
            if (!this.create("resources/views", &viewFile, &stub, "View")) {
                return 1;
            }
        }
        if (!this.create("app/mail", &file, &out, "Mail")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:notification: app/notifications/<snake>.bpl with a
    # create frame holding the stub's mail channel, lines and action.
    frame makeNotification(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validStudly(argv[0])) {
            return this.usage("make:notification <StudlyName>");
        }
        local name: string = argv[0];
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        appendSnake(&file, name);
        file.append(".bpl");
        local out: StringBuilder = StringBuilder.new(768);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [Notification] from \"bpl-laravel/notifications\";");
        line(&out, "");
        line(&out, "export create;");
        line(&out, "");
        out.append("# The ");
        out.append(name);
        line(&out, " notification. Choose channels with via(\"mail\") and");
        line(&out, "# via(\"database\"), describe the mail with greeting, line, action and");
        line(&out, "# subject, and the stored row with data(json) or dataFrom<T>(&value).");
        line(&out, "# Send it with notifier.send(&notifiable, &notification), then destroy it.");
        line(&out, "frame create() ret Notification {");
        out.append("    local notification: Notification = Notification.new(\"");
        out.append(name);
        line(&out, "\");");
        line(&out, "    notification.via(\"mail\");");
        line(&out, "    notification.line(\"The introduction to the notification.\").action(\"Notification Action\", \"https://laravel.com\").line(\"Thank you for using our application!\");");
        line(&out, "    return notification;");
        line(&out, "}");
        if (!this.create("app/notifications", &file, &out, "Notification")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:notifications-table: the database channel's table.
    frame makeNotificationsTable(this: *MakeCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            return this.usage("make:notifications-table");
        }
        local body: StringBuilder = StringBuilder.new(768);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        line(&body, "frame notifications(table: *Blueprint) {");
        line(&body, "    table.uuid(\"id\").primary();");
        line(&body, "    table.string(\"type\", 255);");
        line(&body, "    table.morphs(\"notifiable\");");
        line(&body, "    table.text(\"data\");");
        line(&body, "    table.timestamp(\"read_at\").nullable();");
        line(&body, "    table.timestamps();");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame up(schema: *Schema) {");
        line(&body, "    schema.create(\"notifications\", notifications);");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame down(schema: *Schema) {");
        line(&body, "    schema.dropIfExists(\"notifications\");");
        line(&body, "}");
        if (this.migration("create_notifications_table", &body)) {
            return 0;
        }
        return 1;
    }

    # Laravel's make:factory: database/factories/<snake>.bpl with a
    # definition and a factory frame for the model, guessed from the name
    # without its "Factory" suffix unless --model=Name is given.
    frame makeFactory(this: *MakeCommands, argc: int, argv: *string) ret int {
        local model: StringBuilder = StringBuilder.new(32);
        local modelOwner: *StringBuilder = &model;
        defer modelOwner.destroy();
        if ((argc == 2) && (strncmp(argv[1], "--model=", 8) == 0)) {
            model.append(&argv[1][8]);
        } else if ((argc == 1) && endsWith(argv[0], "Factory") && (strlen(argv[0]) > 7)) {
            local length: int = cast<int>(strlen(argv[0])) - 7;
            loop (local i: int = 0; i < length; i = i + 1) {
                model.appendChar(argv[0][i]);
            }
        }
        if ((argc < 1) || (argc > 2) || !validStudly(argv[0]) || (model.len() == 0) || !validStudly(model.toString())) {
            return this.usage("make:factory <StudlyName>Factory [--model=Name]");
        }
        local name: string = model.toString();
        local snake: StringBuilder = StringBuilder.new(32);
        local snakeOwner: *StringBuilder = &snake;
        defer snakeOwner.destroy();
        appendSnake(&snake, name);
        local table: StringBuilder = StringBuilder.new(32);
        local tableOwner: *StringBuilder = &table;
        defer tableOwner.destroy();
        appendPlural(&table, snake.toString());
        local repository: StringBuilder = StringBuilder.new(32);
        local repositoryOwner: *StringBuilder = &repository;
        defer repositoryOwner.destroy();
        local plural: string = table.toString();
        local upper: bool = true;
        loop (local i: int = 0; plural[i] != 0; i = i + 1) {
            if (plural[i] == '_') {
                upper = true;
            } else if (upper) {
                repository.appendChar(cast<char>(plural[i] - 32));
                upper = false;
            } else {
                repository.appendChar(plural[i]);
            }
        }
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        appendSnake(&file, argv[0]);
        file.append(".bpl");
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [SqlRow] from \"bpl-laravel/sqlite\";");
        line(&out, "import [Factory], [Faker] from \"bpl-laravel/factory\";");
        out.append("import [");
        out.append(name);
        out.append("], [");
        out.append(repository.toString());
        out.append("] from \"../../app/models/");
        out.append(snake.toString());
        line(&out, ".bpl\";");
        line(&out, "");
        line(&out, "export definition;");
        line(&out, "export factory;");
        line(&out, "");
        line(&out, "# The model's default attributes, such as");
        line(&out, "# row.set(\"name\", SqlValue.Text(fake.name())).");
        line(&out, "frame definition(_row: *SqlRow, _fake: *Faker) {");
        line(&out, "}");
        line(&out, "");
        line(&out, "# Use count(), state(), set(), has() and for(), then create(). The");
        line(&out, "# repository must outlive the factory; destroy the factory afterwards.");
        out.append("frame factory(repository: *");
        out.append(repository.toString());
        out.append(") ret Factory<");
        out.append(name);
        line(&out, "> {");
        out.append("    return Factory<");
        out.append(name);
        line(&out, ">.new(repository.query, definition);");
        line(&out, "}");
        if (!this.create("database/factories", &file, &out, "Factory")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:observer with --model: app/observers/<snake>.bpl with a
    # ModelObserver<Model> subclass handling created, updated, deleted,
    # restored and forceDeleted. The model is --model, or the name without
    # "Observer".
    frame makeObserver(this: *MakeCommands, argc: int, argv: *string) ret int {
        local model: StringBuilder = StringBuilder.new(32);
        local modelOwner: *StringBuilder = &model;
        defer modelOwner.destroy();
        if ((argc == 2) && (strncmp(argv[1], "--model=", 8) == 0)) {
            model.append(&argv[1][8]);
        } else if ((argc == 1) && endsWith(argv[0], "Observer") && (strlen(argv[0]) > 8)) {
            local length: int = cast<int>(strlen(argv[0])) - 8;
            loop (local i: int = 0; i < length; i = i + 1) {
                model.appendChar(argv[0][i]);
            }
        }
        if ((argc < 1) || (argc > 2) || !validStudly(argv[0]) || (model.len() == 0) || !validStudly(model.toString())) {
            return this.usage("make:observer <StudlyName>Observer [--model=Name]");
        }
        local name: string = argv[0];
        local modelName: string = model.toString();
        local snake: StringBuilder = StringBuilder.new(32);
        local snakeOwner: *StringBuilder = &snake;
        defer snakeOwner.destroy();
        appendSnake(&snake, modelName);
        # The parameter is the model name in camelCase, unused in the stub.
        local parameter: StringBuilder = StringBuilder.new(32);
        local parameterOwner: *StringBuilder = &parameter;
        defer parameterOwner.destroy();
        parameter.appendChar('_');
        parameter.appendChar(cast<char>(modelName[0] + 32));
        parameter.append(&modelName[1]);
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        appendSnake(&file, name);
        file.append(".bpl");
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [ModelObserver] from \"bpl-laravel/sqlite\";");
        out.append("import [");
        out.append(modelName);
        out.append("] from \"../models/");
        out.append(snake.toString());
        line(&out, ".bpl\";");
        line(&out, "");
        out.append("export [");
        out.append(name);
        line(&out, "];");
        line(&out, "");
        line(&out, "# Register it with events.observe(&observer) on the model's ModelEvents.");
        line(&out, "# Override any other ModelObserver event the same way.");
        out.append("struct ");
        out.append(name);
        out.append(": ModelObserver<");
        out.append(modelName);
        line(&out, "> {");
        local events: string[5] = ["created", "updated", "deleted", "restored", "forceDeleted"];
        local labels: string[5] = ["created", "updated", "deleted", "restored", "force deleted"];
        loop (local i: int = 0; i < 5; i = i + 1) {
            if (i > 0) {
                line(&out, "");
            }
            out.append("    # Handle the ");
            out.append(modelName);
            out.append(" \"");
            out.append(labels[i]);
            line(&out, "\" event.");
            out.append("    frame ");
            out.append(events[i]);
            out.append("(this: *");
            out.append(name);
            out.append(", ");
            out.append(parameter.toString());
            out.append(": *");
            out.append(modelName);
            line(&out, ") {");
            line(&out, "    }");
        }
        line(&out, "}");
        if (!this.create("app/observers", &file, &out, "Observer")) {
            return 1;
        }
        return 0;
    }

    # Laravel's make:queue-table: the jobs table of the database queue.
    frame makeQueueTable(this: *MakeCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            return this.usage("make:queue-table");
        }
        local body: StringBuilder = StringBuilder.new(768);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        line(&body, "frame jobs(table: *Blueprint) {");
        line(&body, "    table.id();");
        line(&body, "    table.string(\"queue\", 255).index();");
        line(&body, "    table.longText(\"payload\");");
        line(&body, "    table.integer(\"attempts\");");
        line(&body, "    table.integer(\"reserved_at\").nullable();");
        line(&body, "    table.integer(\"available_at\");");
        line(&body, "    table.integer(\"created_at\");");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame up(schema: *Schema) {");
        line(&body, "    schema.create(\"jobs\", jobs);");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame down(schema: *Schema) {");
        line(&body, "    schema.dropIfExists(\"jobs\");");
        line(&body, "}");
        if (this.migration("create_jobs_table", &body)) {
            return 0;
        }
        return 1;
    }

    # Laravel's make:queue-failed-table: the failed_jobs table.
    frame makeQueueFailedTable(this: *MakeCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            return this.usage("make:queue-failed-table");
        }
        local body: StringBuilder = StringBuilder.new(768);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        line(&body, "frame failedJobs(table: *Blueprint) {");
        line(&body, "    table.id();");
        line(&body, "    table.string(\"uuid\", 255).unique();");
        line(&body, "    table.text(\"connection\");");
        line(&body, "    table.text(\"queue\");");
        line(&body, "    table.longText(\"payload\");");
        line(&body, "    table.longText(\"exception\");");
        line(&body, "    table.timestamp(\"failed_at\").useCurrent();");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame up(schema: *Schema) {");
        line(&body, "    schema.create(\"failed_jobs\", failedJobs);");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame down(schema: *Schema) {");
        line(&body, "    schema.dropIfExists(\"failed_jobs\");");
        line(&body, "}");
        if (this.migration("create_failed_jobs_table", &body)) {
            return 0;
        }
        return 1;
    }

    # Laravel's make:queue-batches-table: the job_batches table.
    frame makeQueueBatchesTable(this: *MakeCommands, argc: int, _argv: *string) ret int {
        if (argc != 0) {
            return this.usage("make:queue-batches-table");
        }
        local body: StringBuilder = StringBuilder.new(768);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        line(&body, "frame jobBatches(table: *Blueprint) {");
        line(&body, "    table.string(\"id\", 255).primary();");
        line(&body, "    table.string(\"name\", 255);");
        line(&body, "    table.integer(\"total_jobs\");");
        line(&body, "    table.integer(\"pending_jobs\");");
        line(&body, "    table.integer(\"failed_jobs\");");
        line(&body, "    table.longText(\"failed_job_ids\");");
        line(&body, "    table.mediumText(\"options\").nullable();");
        line(&body, "    table.integer(\"cancelled_at\").nullable();");
        line(&body, "    table.integer(\"created_at\");");
        line(&body, "    table.integer(\"finished_at\").nullable();");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame up(schema: *Schema) {");
        line(&body, "    schema.create(\"job_batches\", jobBatches);");
        line(&body, "}");
        line(&body, "");
        line(&body, "frame down(schema: *Schema) {");
        line(&body, "    schema.dropIfExists(\"job_batches\");");
        line(&body, "}");
        if (this.migration("create_job_batches_table", &body)) {
            return 0;
        }
        return 1;
    }

    frame makeMigration(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validSnake(argv[0])) {
            return this.usage("make:migration <snake_case_name>");
        }
        if (this.migration(argv[0], nullptr)) {
            return 0;
        }
        return 1;
    }

    # -------------------------------------------------------------------
    # Models
    # -------------------------------------------------------------------

    frame makeModel(this: *MakeCommands, argc: int, argv: *string) ret int {
        local withMigration: bool = (argc == 2) && ((strcmp(argv[1], "-m") == 0) || (strcmp(argv[1], "--migration") == 0));
        if (((argc != 1) && !withMigration) || !validStudly(argv[0])) {
            return this.usage("make:model <StudlyName> [-m]");
        }
        local model: string = argv[0];
        local snake: StringBuilder = StringBuilder.new(32);
        local snakeOwner: *StringBuilder = &snake;
        defer snakeOwner.destroy();
        appendSnake(&snake, model);
        local table: StringBuilder = StringBuilder.new(32);
        local tableOwner: *StringBuilder = &table;
        defer tableOwner.destroy();
        appendPlural(&table, snake.toString());
        local collection: StringBuilder = StringBuilder.new(32);
        local collectionOwner: *StringBuilder = &collection;
        defer collectionOwner.destroy();
        # The repository type is the plural model name, e.g. Posts.
        local i: int = 0;
        local pluralSnake: string = table.toString();
        local upper: bool = true;
        loop (pluralSnake[i] != 0) {
            if (pluralSnake[i] == '_') {
                upper = true;
            } else if (upper) {
                collection.appendChar(cast<char>(pluralSnake[i] - 32));
                upper = false;
            } else {
                collection.appendChar(pluralSnake[i]);
            }
            i = i + 1;
        }
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        file.append(snake.toString());
        file.append(".bpl");
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [SQLite], [Statement] from \"bpl-sqlite\";");
        line(&out, "import [ModelQuery] from \"bpl-laravel/sqlite\";");
        line(&out, "");
        out.append("export [");
        out.append(model);
        line(&out, "];");
        out.append("export [");
        out.append(collection.toString());
        line(&out, "];");
        out.append("export decode");
        out.append(model);
        line(&out, ";");
        out.append("export release");
        out.append(model);
        line(&out, ";");
        line(&out, "");
        out.append("struct ");
        out.append(model);
        line(&out, " {");
        line(&out, "    id: long,");
        line(&out, "}");
        line(&out, "");
        line(&out, "# Column indices follow the projection passed to ModelQuery.");
        out.append("frame decode");
        out.append(model);
        out.append("(row: *Statement) ret ");
        out.append(model);
        line(&out, " {");
        out.append("    return ");
        out.append(model);
        line(&out, " { id: row.integer(0) };");
        line(&out, "}");
        line(&out, "");
        line(&out, "# Free any strings the decoder copied.");
        out.append("frame release");
        out.append(model);
        out.append("(_model: *");
        out.append(model);
        line(&out, ") {");
        line(&out, "}");
        line(&out, "");
        out.append("struct ");
        out.append(collection.toString());
        line(&out, " {");
        line(&out, "    database: *SQLite,");
        line(&out, "");
        out.append("    frame query(this: *");
        out.append(collection.toString());
        out.append(") ret ModelQuery<");
        out.append(model);
        line(&out, "> {");
        out.append("        return ModelQuery<");
        out.append(model);
        out.append(">.new(this.database, \"");
        out.append(table.toString());
        out.append("\", \"id\", decode");
        out.append(model);
        out.append(", release");
        out.append(model);
        line(&out, ");");
        line(&out, "    }");
        line(&out, "}");
        if (!this.create("app/models", &file, &out, "Model")) {
            return 1;
        }
        if (withMigration) {
            local migration: StringBuilder = StringBuilder.new(48);
            local migrationOwner: *StringBuilder = &migration;
            defer migrationOwner.destroy();
            migration.append("create_");
            migration.append(table.toString());
            migration.append("_table");
            if (!this.migration(migration.toString(), nullptr)) {
                return 1;
            }
        }
        return 0;
    }

    # -------------------------------------------------------------------
    # Controllers, requests, middleware and views
    # -------------------------------------------------------------------

    frame action(this: *MakeCommands, out: *StringBuilder, controller: string, name: string) {
        out.append("\n    frame ");
        out.append(name);
        out.append("(this: *");
        out.append(controller);
        line(out, ", _req: *Request, res: *Response) {");
        out.append("        res.status(this.status).text(\"");
        out.append(controller);
        out.appendChar('.');
        out.append(name);
        line(out, "\");");
        line(out, "    }");
    }

    frame makeController(this: *MakeCommands, argc: int, argv: *string) ret int {
        local resource: bool = (argc == 2) && (strcmp(argv[1], "--resource") == 0);
        local api: bool = (argc == 2) && (strcmp(argv[1], "--api") == 0);
        if (((argc != 1) && !resource && !api) || !validStudly(argv[0])) {
            return this.usage("make:controller <StudlyName> [--resource|--api]");
        }
        local controller: string = argv[0];
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        appendSnake(&file, controller);
        file.append(".bpl");
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [Request], [Response] from \"bpl-laravel\";");
        line(&out, "");
        out.append("export [");
        out.append(controller);
        line(&out, "];");
        line(&out, "");
        line(&out, "# Register bound actions in a route file, for example");
        out.append("# `web.get(\"/path\", \"name\", controller.");
        if (resource || api) {
            line(&out, "index)`.");
        } else {
            line(&out, "show)`.");
        }
        out.append("struct ");
        out.append(controller);
        line(&out, " {");
        line(&out, "    status: int,");
        if (resource || api) {
            this.action(&out, controller, "index");
            if (resource) {
                this.action(&out, controller, "create");
            }
            this.action(&out, controller, "store");
            this.action(&out, controller, "show");
            if (resource) {
                this.action(&out, controller, "edit");
            }
            this.action(&out, controller, "update");
            this.action(&out, controller, "destroy");
        } else {
            this.action(&out, controller, "show");
        }
        line(&out, "}");
        if (this.create("app/http/controllers", &file, &out, "Controller")) {
            return 0;
        }
        return 1;
    }

    frame makeRequest(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validStudly(argv[0])) {
            return this.usage("make:request <StudlyName>");
        }
        local request: string = argv[0];
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        appendSnake(&file, request);
        file.append(".bpl");
        local out: StringBuilder = StringBuilder.new(1024);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [Form] from \"bpl-laravel\";");
        line(&out, "import [Validator] from \"bpl-validation\";");
        line(&out, "");
        out.append("export [");
        out.append(request);
        line(&out, "];");
        out.append("export validate");
        out.append(request);
        line(&out, ";");
        out.append("export decode");
        out.append(request);
        line(&out, ";");
        line(&out, "");
        line(&out, "# Pass these to FormRequest.new and acceptForm.");
        out.append("struct ");
        out.append(request);
        line(&out, " {");
        line(&out, "    name: string,");
        line(&out, "}");
        line(&out, "");
        out.append("frame validate");
        out.append(request);
        out.append("(input: *");
        out.append(request);
        line(&out, ", validator: *Validator) {");
        line(&out, "    validator.required(\"name\", input.name);");
        line(&out, "}");
        line(&out, "");
        out.append("frame decode");
        out.append(request);
        out.append("(form: *Form) ret ");
        out.append(request);
        line(&out, " {");
        out.append("    return ");
        out.append(request);
        line(&out, " { name: form.get(\"name\").unwrapOr(nullptr) };");
        line(&out, "}");
        if (this.create("app/http/requests", &file, &out, "Request")) {
            return 0;
        }
        return 1;
    }

    frame makeMiddleware(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validStudly(argv[0])) {
            return this.usage("make:middleware <StudlyName>");
        }
        local file: StringBuilder = StringBuilder.new(32);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        appendSnake(&file, argv[0]);
        file.append(".bpl");
        local handler: StringBuilder = StringBuilder.new(32);
        local handlerOwner: *StringBuilder = &handler;
        defer handlerOwner.destroy();
        appendCamel(&handler, argv[0]);
        local out: StringBuilder = StringBuilder.new(512);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "import [Request], [Response], [MiddlewareNext] from \"bpl-laravel\";");
        line(&out, "");
        out.append("export ");
        out.append(handler.toString());
        line(&out, ";");
        line(&out, "");
        line(&out, "# Attach with group.appendMiddleware(...) or app.aliasMiddleware(...).");
        line(&out, "# Call next() to continue, or send a response to stop the request.");
        out.append("frame ");
        out.append(handler.toString());
        line(&out, "(_req: *Request, _res: *Response, next: MiddlewareNext) {");
        line(&out, "    next();");
        line(&out, "}");
        if (this.create("app/http/middleware", &file, &out, "Middleware")) {
            return 0;
        }
        return 1;
    }

    frame makeView(this: *MakeCommands, argc: int, argv: *string) ret int {
        if ((argc != 1) || !validViewName(argv[0])) {
            return this.usage("make:view <name.path>");
        }
        local file: StringBuilder = StringBuilder.new(48);
        local fileOwner: *StringBuilder = &file;
        defer fileOwner.destroy();
        local i: int = 0;
        loop (argv[0][i] != 0) {
            if (argv[0][i] == '.') {
                file.appendChar('/');
            } else {
                file.appendChar(argv[0][i]);
            }
            i = i + 1;
        }
        file.append(".blade.html");
        local out: StringBuilder = StringBuilder.new(64);
        local outOwner: *StringBuilder = &out;
        defer outOwner.destroy();
        line(&out, "<div>");
        line(&out, "    {{-- Render this view with views.respond<T>(req, res, name, &data). --}}");
        line(&out, "</div>");
        if (this.create("resources/views", &file, &out, "View")) {
            return 0;
        }
        return 1;
    }
}
