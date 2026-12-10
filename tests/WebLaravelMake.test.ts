import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";

// Exercises every generated file: the model queries SQLite, the controller
// actions bind as route handlers, the middleware is a Middleware value and
// the request plugs into FormRequest.
const probe = String.raw`
import [Category], [Categories], decodeCategory, releaseCategory from "./app/models/category.bpl";
import [PostController] from "./app/http/controllers/post_controller.bpl";
import [ApiPhotoController] from "./app/http/controllers/api_photo_controller.bpl";
import [StorePostRequest], validateStorePostRequest, decodeStorePostRequest from "./app/http/requests/store_post_request.bpl";
import ensureTokenIsValid from "./app/http/middleware/ensure_token_is_valid.bpl";
import [Middleware], [RouteHandler], [FormRequest], [Request], [Response], allowAnyone from "bpl-laravel";
import [SQLite], [Statement] from "bpl-sqlite";
import [ModelQuery], [ModelCollection] from "bpl-laravel/sqlite";
import [Factory] from "bpl-laravel/factory";
import * as categoryFactory from "./database/factories/category_factory.bpl";
import * as orderShipped from "./app/mail/order_shipped.bpl";
import * as welcomeMail from "./app/mail/welcome_mail.bpl";
import [Views] from "bpl-laravel/view";
import [MailMarkdown] from "bpl-laravel/mail_markdown";
import * as invoicePaid from "./app/notifications/invoice_paid.bpl";
import [CategoryObserver] from "./app/observers/category_observer.bpl";
import [ModelEvents] from "bpl-laravel/sqlite";
import [Notifiable], [Notification], [Notifier] from "bpl-laravel/notifications";
import [Mailer], [MailMessage] from "bpl-laravel/mail";
import [Translator], [Replacements] from "bpl-laravel/translation";
import [OrderShipped] from "./app/events/order_shipped.bpl";
import * as shipmentListener from "./app/listeners/send_shipment_notification.bpl";
import * as queuedListener from "./app/listeners/queue_shipment.bpl";
import defineCommands from "./app/console/commands.bpl";
import [Console] from "bpl-laravel";
import [CategoryPolicy] from "./app/policies/category_policy.bpl";
import [UserPolicy] from "./app/policies/user_policy.bpl";
import [User] from "./app/models/user.bpl";
import [Gate] from "bpl-laravel/authorization";
import * as uppercase from "./app/rules/uppercase.bpl";
import [AsSlug] from "./app/casts/as_slug.bpl";
import [SqlValue] from "bpl-laravel/sqlite";
import * as alert from "./app/view/components/alert.bpl";
import [Events] from "bpl-laravel/events";
import [Status] from "./app/enums/status.bpl";
import [Priority] from "./app/priority.bpl";
import [Slugger] from "./app/slugger.bpl";
import [Shape] from "./app/contracts/shape.bpl";
import * as notFound from "./app/exceptions/not_found_exception.bpl";
import * as plain from "./app/exceptions/plain_exception.bpl";
import [Exceptions] from "bpl-laravel/exceptions";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

struct Square: Shape {
}

frame accept(_input: *StorePostRequest, _req: *Request, _res: *Response) {
}

struct Empty {
}

frame main() ret int {
    local db: SQLite = SQLite.open(":memory:");
    db.exec("CREATE TABLE categories (id INTEGER PRIMARY KEY)");
    db.exec("INSERT INTO categories DEFAULT VALUES");
    local repo: Categories = Categories { database: &db };
    local query: ModelQuery<Category> = repo.query();
    printf("categories=%d\n", cast<int>(query.count()));
    local factory: Factory<Category> = categoryFactory.factory(&repo);
    local made: ModelCollection<Category> = factory.count(2).create();
    printf("factory=%d count=%d\n", made.len(), cast<int>(query.count()));
    made.destroy();
    factory.destroy();
    query.destroy();
    local mailer: Mailer = Mailer.array();
    mailer.alwaysFrom("hello@example.com", nullptr);
    local mail: MailMessage = MailMessage.new();
    orderShipped.build(&mail);
    mail.recipient("taylor@example.com", nullptr).text("Shipped");
    mailer.send(&mail);
    mailer.assertSent("OrderShipped");
    printf("mail=%s\n", mailer.sent().get(0).getSubject());
    mail.destroy();
    local views: Views = Views.new("resources/views");
    local markdown: MailMarkdown = MailMarkdown.new(&views);
    local welcome: MailMessage = MailMessage.new();
    welcomeMail.build(&welcome, &markdown);
    printf("markdown=%s|%s\n", welcome.getSubject(), welcome.getText());
    local translator: Translator = Translator.new("lang", "en");
    local replace: Replacements = Replacements.new();
    replace.set("attribute", "email");
    replace.set("max", "5");
    local required: String = translator.get("validation.required", &replace);
    local maxString: String = translator.get("validation.max.string", &replace);
    local failed: String = translator.get("auth.failed", &replace);
    printf("lang=%s|%s|%s\n", required.data, maxString.data, failed.data);
    required.destroy();
    maxString.destroy();
    failed.destroy();
    replace.destroy();
    translator.destroy();
    welcome.destroy();
    markdown.destroy();
    views.destroy();
    local notifier: Notifier = Notifier.new(&mailer, &db);
    local user: Notifiable = Notifiable.new("App\\Models\\User", 1, "taylor@example.com", nullptr);
    local notification: Notification = invoicePaid.create();
    local notificationId: String = notifier.send(&user, &notification);
    notificationId.destroy();
    printf("notification=%s\n", mailer.sent().get(1).getSubject());
    notification.destroy();
    user.destroy();
    notifier.destroy();
    mailer.destroy();
    local events: ModelEvents<Category> = ModelEvents<Category>.new();
    local observer: CategoryObserver = CategoryObserver {};
    events.observe(&observer);
    printf("observer=%d\n", events.createdHooks.len());
    events.destroy();
    local posts: PostController = PostController { status: 200 };
    local _web: RouteHandler[7] = [posts.index, posts.create, posts.store, posts.show, posts.edit, posts.update, posts.destroy];
    local photos: ApiPhotoController = ApiPhotoController { status: 200 };
    local _api: RouteHandler[5] = [photos.index, photos.store, photos.show, photos.update, photos.destroy];
    local _middleware: Middleware = ensureTokenIsValid;
    local form: FormRequest<StorePostRequest> = FormRequest<StorePostRequest>.new(4096, allowAnyone, validateStorePostRequest, accept);
    form.acceptForm(decodeStorePostRequest);
    local _decode: Func<Category>(*Statement) = decodeCategory;
    local _release: Func<void>(*Category) = releaseCategory;
    local dispatcher: Events = Events.new();
    shipmentListener.register(&dispatcher);
    local shipped: OrderShipped = OrderShipped {};
    dispatcher.dispatch<OrderShipped>(&shipped);
    queuedListener.handle(&shipped);
    printf("listeners=%d\n", cast<int>(dispatcher.hasListeners<OrderShipped>()));
    dispatcher.destroy();
    local console: Console = Console.new("probe");
    defineCommands(&console);
    local commandArgs: string[3] = ["probe", "app:send-emails", "notes:prune"];
    printf("commands=%d %d\n", console.run(2, &commandArgs[0]), console.run(2, &commandArgs[1]));
    console.destroy();
    local gate: Gate<User, Category> = Gate<User, Category>.new();
    local categoryPolicy: CategoryPolicy = CategoryPolicy {};
    categoryPolicy.register(&gate);
    local member: User = User { id: 1 };
    local category: Category = Category { id: 1 };
    printf("policy=%d\n", cast<int>(gate.allows("update", &member, &category)));
    gate.destroy();
    local userGate: Gate<User, User> = Gate<User, User>.new();
    local userPolicy: UserPolicy = UserPolicy {};
    userPolicy.register(&userGate);
    userGate.destroy();
    local failure: string = uppercase.validate("name", nullptr);
    printf("rule=%d\n", cast<int>(failure == nullptr));
    local slug: AsSlug = AsSlug {};
    local slugText: String = String.new("hello-world");
    match (slug.set(&slugText)) {
        SqlValue.Text(text) => printf("cast=%s\n", text),
        _ => printf("cast=?\n"),
    }
    slugText.destroy();
    local componentViews: Views = Views.new("resources/views");
    alert.register(&componentViews);
    componentViews.addTemplate("probe.components", "<x-alert/>|<x-badge/>");
    local empty: Empty = Empty {};
    local rendered: String = componentViews.render<Empty>("probe.components", &empty);
    printf("components=%s\n", rendered.data);
    rendered.destroy();
    componentViews.destroy();
    local status: Status = Status.Example;
    local priority: Priority = Priority.Example;
    local slugger: Slugger = Slugger.new();
    slugger.invoke();
    local _square: Square = Square {};
    try {
        plain.raise();
    } catch (message: string) {
        printf("exception=%s %d %d %d\n", message, cast<int>(plain.matches(message)), cast<int>(notFound.matches("App\\Exceptions\\NotFoundException: gone")), cast<int>(notFound.matches("App\\Exceptions\\NotFoundExceptionX")));
    }
    local handler: Exceptions = Exceptions.new();
    notFound.register(&handler);
    printf("exception callbacks=%d %d report=%d %d\n", handler.reporters.len(), handler.renderers.len(), cast<int>(notFound.report("App\\Exceptions\\NotFoundException")), cast<int>(notFound.report("other")));
    handler.destroy();
    printf("enums=%d %d\n", cast<int>(status == Status.Example), cast<int>(priority == Priority.Example));
    db.close();
    return 0;
}
`;

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "Laravel make:* generators write files that build, format and migrate",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-make-"));
    const app = join(dir, "app");
    try {
      const create = spawnSync(
        "bun",
        [resolve("scripts/create_laravel_app.ts"), app],
        { encoding: "utf8", timeout: 90_000 },
      );
      expect(create.status, create.stdout + create.stderr).toBe(0);
      const build = () => {
        const result = spawnSync(
          "bun",
          [
            resolve("index.ts"),
            "build",
            "--project",
            "--clang-flag=-l:libsqlite3.so.0",
            "-o",
            "notes",
          ],
          { cwd: app, encoding: "utf8", timeout: 90_000 },
        );
        expect(result.status, result.stdout + result.stderr).toBe(0);
      };
      build();
      const env = { ...process.env, DB_DATABASE: join(dir, "db.sqlite") };
      const run = (...args: string[]) =>
        spawnSync(join(app, "notes"), args, {
          cwd: app,
          env,
          encoding: "utf8",
          timeout: 10_000,
        });
      const ok = (...args: string[]) => {
        const result = run(...args);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        return result.stdout;
      };

      expect(ok("--help")).toContain("make:migration");
      const registry = join(app, "database", "migrations.bpl");
      const starterRegistry = readFileSync(registry, "utf8");

      const model = ok("make:model", "Category", "-m");
      expect(model).toContain(
        "Model [app/models/category.bpl] created successfully.",
      );
      expect(model).toMatch(
        /Migration \[database\/migrations\/\d{4}_\d{2}_\d{2}_\d{6}_create_categories_table\.bpl\] created successfully\./,
      );
      expect(ok("make:controller", "PostController", "--resource")).toContain(
        "Controller [app/http/controllers/post_controller.bpl] created successfully.",
      );
      ok("make:controller", "ApiPhotoController", "--api");
      ok("make:request", "StorePostRequest");
      expect(ok("make:middleware", "EnsureTokenIsValid")).toContain(
        "app/http/middleware/ensure_token_is_valid.bpl",
      );
      expect(ok("make:view", "posts.index")).toContain(
        "View [resources/views/posts/index.blade.html] created successfully.",
      );
      ok("make:migration", "add_flag_to_notes_table");
      // The generated job and the app/jobs.bpl registry build with the
      // starter's queue commands.
      expect(ok("make:job", "SendWelcomeEmail")).toBe(
        "Job [app/jobs/send_welcome_email.bpl] created successfully.\n",
      );
      expect(ok("make:factory", "CategoryFactory")).toBe(
        "Factory [database/factories/category_factory.bpl] created successfully.\n",
      );
      expect(run("make:factory", "Category").status).toBe(2);
      expect(ok("make:event", "OrderShipped")).toBe(
        "Event [app/events/order_shipped.bpl] created successfully.\n",
      );
      expect(
        ok("make:listener", "SendShipmentNotification", "--event=OrderShipped"),
      ).toBe(
        "Listener [app/listeners/send_shipment_notification.bpl] created successfully.\n",
      );
      ok("make:listener", "QueueShipment", "--event=OrderShipped", "--queued");
      expect(run("make:listener", "Missing").status).toBe(2);
      expect(run("make:listener", "Bad", "--event=x").status).toBe(2);
      expect(ok("make:command", "SendEmails")).toBe(
        "Console command [app/console/commands/send_emails.bpl] created successfully.\n",
      );
      ok("make:command", "PruneNotes", "--command=notes:prune");
      expect(run("make:command", "Bad", "--command=a b").status).toBe(2);
      ok("make:model", "User");
      expect(ok("make:policy", "CategoryPolicy")).toBe(
        "Policy [app/policies/category_policy.bpl] created successfully.\n",
      );
      ok("make:policy", "UserPolicy", "--model=User");
      expect(run("make:policy", "Policy").status).toBe(2);
      expect(ok("make:rule", "Uppercase")).toBe(
        "Rule [app/rules/uppercase.bpl] created successfully.\n",
      );
      expect(ok("make:cast", "AsSlug")).toBe(
        "Cast [app/casts/as_slug.bpl] created successfully.\n",
      );
      expect(ok("make:component", "Alert")).toBe(
        "Component [app/view/components/alert.bpl] created successfully.\nView [resources/views/components/alert.blade.html] created successfully.\n",
      );
      expect(ok("make:component", "Badge", "--view")).toBe(
        "View [resources/views/components/badge.blade.html] created successfully.\n",
      );
      expect(run("make:component", "Alert").status).toBe(1);
      // make:enum, make:interface: app/enums and app/contracts when they
      // exist, else app/; make:class goes to app/.
      expect(ok("make:enum", "Priority", "--int")).toBe(
        "Enum [app/priority.bpl] created successfully.\n",
      );
      mkdirSync(join(app, "app", "enums"));
      expect(ok("make:enum", "Status", "--string")).toBe(
        "Enum [app/enums/status.bpl] created successfully.\n",
      );
      expect(run("make:enum", "Both", "--string", "--int").status).toBe(2);
      expect(ok("make:class", "Slugger", "--invokable")).toBe(
        "Class [app/slugger.bpl] created successfully.\n",
      );
      mkdirSync(join(app, "app", "contracts"));
      expect(ok("make:interface", "Shape")).toBe(
        "Interface [app/contracts/shape.bpl] created successfully.\n",
      );
      expect(
        ok("make:exception", "NotFoundException", "--render", "--report"),
      ).toBe(
        "Exception [app/exceptions/not_found_exception.bpl] created successfully.\n",
      );
      ok("make:exception", "PlainException");
      expect(run("make:exception", "Bad", "--other").status).toBe(2);
      // make:test writes bpl test files; both stubs pass under bpl test.
      expect(ok("make:test", "UserTest")).toBe(
        "Test [tests/feature/user_test.bpl] created successfully.\n",
      );
      expect(ok("make:test", "MathTest", "--unit")).toBe(
        "Test [tests/unit/math_test.bpl] created successfully.\n",
      );
      expect(run("make:test", "UserTest").status).toBe(1);
      expect(run("make:test", "Other", "--pest").status).toBe(2);
      const tested = spawnSync(
        "bun",
        [resolve("index.ts"), "test", "tests", "--json"],
        { cwd: app, encoding: "utf8", timeout: 180_000 },
      );
      expect(tested.status, tested.stdout + tested.stderr).toBe(0);
      const summary = JSON.parse(tested.stdout) as {
        passed: number;
        failed: number;
      };
      expect([summary.passed, summary.failed]).toEqual([2, 0]);
      expect(ok("make:observer", "CategoryObserver")).toBe(
        "Observer [app/observers/category_observer.bpl] created successfully.\n",
      );
      expect(run("make:observer", "Category").status).toBe(2);
      expect(ok("make:notification", "InvoicePaid")).toBe(
        "Notification [app/notifications/invoice_paid.bpl] created successfully.\n",
      );
      ok("make:notifications-table");
      expect(ok("make:mail", "OrderShipped")).toBe(
        "Mail [app/mail/order_shipped.bpl] created successfully.\n",
      );
      expect(ok("make:mail", "WelcomeMail", "--markdown=mail.welcome")).toBe(
        "View [resources/views/mail/welcome.blade.html] created successfully.\nMail [app/mail/welcome_mail.bpl] created successfully.\n",
      );
      expect(run("make:mail", "Other", "--markdown=../x").status).toBe(2);
      // lang:publish copies Laravel's lang/en files, keeps edits unless
      // --force, and --existing touches only files already published.
      const published = "Language files published successfully.\n";
      expect(ok("lang:publish")).toBe(published);
      const langFile = (name: string) => join(app, "lang", "en", name);
      const auth = readFileSync(langFile("auth.php"), "utf8");
      expect(auth).toContain(
        "'failed' => 'These credentials do not match our records.',",
      );
      expect(readFileSync(langFile("validation.php"), "utf8")).toContain(
        "'required' => 'The :attribute field is required.',",
      );
      writeFileSync(
        langFile("auth.php"),
        "<?php\nreturn ['failed' => 'Edited'];\n",
      );
      ok("lang:publish");
      expect(readFileSync(langFile("auth.php"), "utf8")).toContain("Edited");
      rmSync(langFile("pagination.php"));
      ok("lang:publish", "--existing", "--force");
      expect(existsSync(langFile("pagination.php"))).toBe(false);
      expect(readFileSync(langFile("auth.php"), "utf8")).toBe(auth);
      ok("lang:publish", "--force");
      expect(existsSync(langFile("pagination.php"))).toBe(true);
      expect(run("lang:publish", "--bogus").status).toBe(2);
      expect(ok("make:seeder", "CategorySeeder")).toBe(
        "Seeder [database/seeders/category_seeder.bpl] created successfully.\n",
      );
      expect(
        readFileSync(join(app, "database", "seeders.bpl"), "utf8"),
      ).toContain(
        'import * as seeder1 from "./seeders/category_seeder.bpl";\nimport * as seeder2 from "./seeders/database_seeder.bpl";',
      );

      // Existing files and repeated migration names are refused.
      const again = run("make:controller", "PostController");
      expect(again.status).toBe(1);
      expect(again.stdout).toContain("already exists.");
      const repeated = run("make:migration", "add_flag_to_notes_table");
      expect(repeated.status).toBe(1);
      expect(repeated.stdout).toContain(
        "A add_flag_to_notes_table migration already exists.",
      );
      for (const bad of [
        ["make:model", "category"],
        ["make:migration", "Bad"],
        ["make:migration", "trailing_"],
        ["make:view", "../escape"],
        ["make:controller", "X", "--other"],
      ]) {
        const result = run(...bad);
        expect(result.status, bad.join(" ")).toBe(2);
        expect(result.stdout).toContain("Usage: ");
      }

      const migrations = readdirSync(join(app, "database", "migrations"));
      const created = migrations.find((name) =>
        name.endsWith("_create_categories_table.bpl"),
      )!;
      expect(
        readFileSync(join(app, "database", "migrations", created), "utf8"),
      ).toContain('schema.create("categories", columns);');
      const changed = migrations.find((name) =>
        name.endsWith("_add_flag_to_notes_table.bpl"),
      )!;
      expect(
        readFileSync(join(app, "database", "migrations", changed), "utf8"),
      ).toContain('schema.table("notes", change);');

      // The registry keeps the starter entry and adds the new files in
      // file-name order.
      const regenerated = readFileSync(registry, "utf8");
      expect(
        regenerated.startsWith(
          starterRegistry.split("\n").slice(0, 4).join("\n"),
        ),
      ).toBe(true);
      const order = [...regenerated.matchAll(/migrator\.add\("([^"]+)"/g)].map(
        (match) => match[1],
      );
      expect(order).toEqual(migrations.map((name) => name.slice(0, -4)).sort());
      expect(
        existsSync(
          join(app, "resources", "views", "posts", "index.blade.html"),
        ),
      ).toBe(true);

      // Generated BPL is already in formatter style.
      const generated = [
        registry,
        join(app, "database", "migrations", created),
        join(app, "database", "migrations", changed),
        join(app, "app", "models", "category.bpl"),
        join(app, "app", "http", "controllers", "post_controller.bpl"),
        join(app, "app", "http", "controllers", "api_photo_controller.bpl"),
        join(app, "app", "http", "requests", "store_post_request.bpl"),
        join(app, "app", "http", "middleware", "ensure_token_is_valid.bpl"),
        join(app, "database", "seeders.bpl"),
        join(app, "database", "seeders", "category_seeder.bpl"),
        join(app, "database", "factories", "category_factory.bpl"),
        join(app, "app", "mail", "order_shipped.bpl"),
        join(app, "app", "mail", "welcome_mail.bpl"),
        join(app, "app", "events", "order_shipped.bpl"),
        join(app, "app", "listeners", "send_shipment_notification.bpl"),
        join(app, "app", "listeners", "queue_shipment.bpl"),
        join(app, "app", "console", "commands", "send_emails.bpl"),
        join(app, "app", "console", "commands.bpl"),
        join(app, "app", "policies", "category_policy.bpl"),
        join(app, "app", "policies", "user_policy.bpl"),
        join(app, "app", "rules", "uppercase.bpl"),
        join(app, "app", "casts", "as_slug.bpl"),
        join(app, "app", "view", "components", "alert.bpl"),
        join(app, "app", "notifications", "invoice_paid.bpl"),
        join(app, "app", "observers", "category_observer.bpl"),
        join(app, "app", "priority.bpl"),
        join(app, "app", "enums", "status.bpl"),
        join(app, "app", "slugger.bpl"),
        join(app, "app", "contracts", "shape.bpl"),
        join(app, "app", "exceptions", "not_found_exception.bpl"),
        join(app, "app", "exceptions", "plain_exception.bpl"),
        join(app, "tests", "feature", "user_test.bpl"),
        join(app, "tests", "unit", "math_test.bpl"),
      ];
      const format = spawnSync(
        "bun",
        [resolve("index.ts"), "format", "--check", ...generated],
        { encoding: "utf8", timeout: 60_000 },
      );
      expect(format.status, format.stdout + format.stderr).toBe(0);

      // The regenerated registry builds and runs every migration.
      build();
      const migrated = ok("migrate");
      expect(migrated).toContain(created.slice(0, -4));
      expect(migrated).toContain(changed.slice(0, -4));
      expect(migrated).toContain("_create_notifications_table");
      expect(ok("migrate:status")).toContain(created.slice(0, -4));
      expect(ok("db:seed", "--class=CategorySeeder")).toBe(
        "Seeding database.\n",
      );
      expect(ok("db:seed")).toBe("Seeding database.\n");

      writeFileSync(join(app, "probe.bpl"), probe);
      const probeBuild = spawnSync(
        "bun",
        [resolve("index.ts"), "probe.bpl", "--clang-flag=-l:libsqlite3.so.0"],
        { cwd: app, encoding: "utf8", timeout: 90_000 },
      );
      expect(probeBuild.status, probeBuild.stdout + probeBuild.stderr).toBe(0);
      const probeRun = spawnSync(join(app, "probe"), [], {
        cwd: app,
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(probeRun.status, probeRun.stderr).toBe(0);
      expect(probeRun.stdout).toBe(
        // The probe loads no config, so app.name renders empty.
        "categories=1\nfactory=2 count=3\nmail=Order Shipped\n" +
          "markdown=Welcome Mail|:\n\n# Introduction\n\nThe body of your message.\n\nButton Text: \n\nThanks,\n\n" +
          `© ${new Date().getUTCFullYear()} . All rights reserved.\n\n` +
          "lang=The email field is required.|The email field must not be greater than 5 characters.|These credentials do not match our records.\n" +
          "notification=Invoice Paid\nobserver=1\nlisteners=1\ncommands=0 0\npolicy=0\nrule=1\ncast=hello-world\n" +
          "components=<div>\n    <!-- Simplicity is the essence of happiness. - Cedric Bledsoe -->\n</div>\n|<div>\n    <!-- Simplicity is the essence of happiness. - Cedric Bledsoe -->\n</div>\n\n" +
          "exception=App\\Exceptions\\PlainException 1 1 0\n" +
          "exception callbacks=1 1 report=0 1\n" +
          "enums=1 1\n",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  300_000,
);
