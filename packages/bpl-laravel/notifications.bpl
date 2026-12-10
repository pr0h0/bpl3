# Laravel notifications with the mail and database channels. A
# Notification names its type (Laravel's class name), the channels it goes
# through (`via`), the simple mail message Laravel's MailMessage builds
# (greeting, lines, action button and salutation) and the JSON `data` the
# database channel stores in Laravel's `notifications` table.

import [SQLite], [Statement] from "bpl-sqlite";
import configTextOr from "./src/config_store.bpl";
import [Mailer], [MailMessage] from "./mail.bpl";
import [Queue], [JobOptions] from "./queue.bpl";
import [Array] from "std/array.bpl";
import [DateTime] from "std/date.bpl";
import [Entropy] from "std/entropy.bpl";
import [JSON] from "std/json.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, strcmp from "std/c.bpl";

extern time(out: *long) ret long;

export [Notifiable];
export [Notification];
export [DatabaseNotification];
export [Notifier];

global VIA_MAIL: int = 1;
global VIA_DATABASE: int = 2;
global ANONYMOUS_NOTIFIABLE: string = "Illuminate\\Notifications\\AnonymousNotifiable";
global QUEUED_NOTIFICATION_JOB: string = "Illuminate\\Notifications\\SendQueuedNotifications";

# The data of a SendQueuedNotifications job: one notifiable, one channel
# and the notification. Optional strings carry a flag because JSON stores
# nullptr as "".
struct WireNotifiable {
    morphType: string,
    id: long,
    email: string,
    hasEmail: bool,
    name: string,
    hasName: bool,
}

struct WireNotification {
    kind: string,
    level: string,
    title: string,
    hasTitle: bool,
    greet: string,
    hasGreet: bool,
    salute: string,
    hasSalute: bool,
    introLines: Array<string>,
    outroLines: Array<string>,
    actionText: string,
    actionUrl: string,
    hasAction: bool,
    custom: string,
    hasCustom: bool,
    payload: string,
    hasPayload: bool,
    view: string,
    hasView: bool,
    theme: string,
    hasTheme: bool,
}

struct QueuedNotification {
    id: string,
    channel: int,
    notifiable: WireNotifiable,
    notification: WireNotification,
}

frame present(text: string, flag: bool) ret string {
    if (!flag) {
        return nullptr;
    }
    return text;
}

frame blank(text: string) ret string {
    if (text == nullptr) {
        return "";
    }
    return text;
}

frame borrowedStrings(list: *Array<String>) ret Array<string> {
    local out: Array<string> = Array<string>.new(list.len() + 1);
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        out.push(list.getRef(i).data);
    }
    return out;
}

frame notificationUuid() ret String {
    local bytes: u8[16];
    Entropy.bytes(&bytes[0], 16);
    bytes[6] = (bytes[6] & cast<u8>(15)) | cast<u8>(64);
    bytes[8] = (bytes[8] & cast<u8>(63)) | cast<u8>(128);
    local digits: string = "0123456789abcdef";
    local out: StringBuilder = StringBuilder.new(40);
    loop (local i: int = 0; i < 16; i = i + 1) {
        if ((i == 4) || (i == 6) || (i == 8) || (i == 10)) {
            out.appendChar('-');
        }
        local byte: int = cast<int>(bytes[i]);
        out.appendChar(digits[byte >> 4]);
        out.appendChar(digits[byte & 15]);
    }
    local uuid: String = String.new(out.toString());
    out.destroy();
    return uuid;
}

frame appendEscaped(out: *StringBuilder, text: string) {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: char = text[i];
        if (ch == '&') {
            out.append("&amp;");
        } else if (ch == '<') {
            out.append("&lt;");
        } else if (ch == '>') {
            out.append("&gt;");
        } else if (ch == '"') {
            out.append("&quot;");
        } else if (ch == '\'') {
            out.append("&#039;");
        } else {
            out.appendChar(ch);
        }
    }
}

frame destroyStrings(list: *Array<String>) {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        list.getRef(i).destroy();
    }
    list.destroy();
}

frame same(left: string, right: string) ret bool {
    if ((left == nullptr) || (right == nullptr)) {
        return left == right;
    }
    return strcmp(left, right) == 0;
}

frame lineBlank(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == cast<char>(11)) || (ch == cast<char>(0));
}

# SimpleMessage::formatLine: trim(implode(' ', array_map('trim',
# preg_split('/\r\n|\r|\n/', $line)))).
frame formatLine(text: string) ret String {
    local out: StringBuilder = StringBuilder.new(64);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    local start: int = 0;
    local first: bool = true;
    loop {
        local end: int = start;
        loop ((text[end] != 0) && (text[end] != '\n') && (text[end] != '\r')) {
            end = end + 1;
        }
        local left: int = start;
        local right: int = end;
        loop ((left < right) && lineBlank(text[left])) {
            left = left + 1;
        }
        loop ((right > left) && lineBlank(text[right - 1])) {
            right = right - 1;
        }
        if (!first) {
            out.appendChar(' ');
        }
        first = false;
        loop (local i: int = left; i < right; i = i + 1) {
            out.appendChar(text[i]);
        }
        if (text[end] == 0) {
            break;
        }
        if ((text[end] == '\r') && (text[end + 1] == '\n')) {
            end = end + 1;
        }
        start = end + 1;
    }
    # The outer trim removes the spaces that empty lines leave at the ends.
    local joined: string = out.toString();
    local head: int = 0;
    local tail: int = out.len();
    loop ((head < tail) && (joined[head] == ' ')) {
        head = head + 1;
    }
    loop ((tail > head) && (joined[tail - 1] == ' ')) {
        tail = tail - 1;
    }
    local trimmed: StringBuilder = StringBuilder.new((tail - head) + 1);
    loop (local i: int = head; i < tail; i = i + 1) {
        trimmed.appendChar(joined[i]);
    }
    local result: String = String.new(trimmed.toString());
    trimmed.destroy();
    return result;
}

# Who receives a notification: Laravel's notifiable model, named by its
# morph type and key, with the address the mail channel routes to.
struct Notifiable {
    morphType: String,
    id: long,
    email: String,
    name: String,

    frame new(morphType: string, id: long, email: string, name: string) ret Notifiable {
        if ((morphType == nullptr) || (morphType[0] == 0)) {
            throw "Notifiable type is required";
        }
        return Notifiable { morphType: String.new(morphType), id: id, email: String.new(email), name: String.new(name) };
    }

    # An on-demand notifiable, as Notification::route('mail', address).
    frame route(email: string, name: string) ret Notifiable {
        return Notifiable { morphType: String.new(ANONYMOUS_NOTIFIABLE), id: 0, email: String.new(email), name: String.new(name) };
    }

    frame destroy(this: *Notifiable) {
        this.morphType.destroy();
        this.email.destroy();
        this.name.destroy();
    }

    frame isAnonymous(this: *Notifiable) ret bool {
        return strcmp(this.morphType.data, ANONYMOUS_NOTIFIABLE) == 0;
    }
}

struct Notification {
    kind: String,
    channels: int,
    level: String,
    title: String,
    greet: String,
    salute: String,
    introLines: Array<String>,
    outroLines: Array<String>,
    actionText: String,
    actionUrl: String,
    custom: *MailMessage,
    payload: String,
    # The Markdown view MailMessage::markdown() names, or nullptr for
    # notifications::email.
    view: String,
    # The mail theme MailMessage::theme() names, or nullptr for the
    # renderer's theme.
    mailTheme: String,

    # `kind` is the notification's type, such as "App\\Notifications\\InvoicePaid"
    # or "InvoicePaid"; assertions match it.
    frame new(kind: string) ret Notification {
        if ((kind == nullptr) || (kind[0] == 0)) {
            throw "Notification type is required";
        }
        return Notification { kind: String.new(kind), channels: 0, level: String.new("info"), title: String.new(nullptr), greet: String.new(nullptr), salute: String.new(nullptr), introLines: Array<String>.new(2), outroLines: Array<String>.new(2), actionText: String.new(nullptr), actionUrl: String.new(nullptr), custom: nullptr, payload: String.new(nullptr), view: String.new(nullptr), mailTheme: String.new(nullptr) };
    }

    frame destroy(this: *Notification) {
        this.kind.destroy();
        this.level.destroy();
        this.title.destroy();
        this.greet.destroy();
        this.salute.destroy();
        destroyStrings(&this.introLines);
        destroyStrings(&this.outroLines);
        this.actionText.destroy();
        this.actionUrl.destroy();
        this.clearCustom();
        this.payload.destroy();
        this.view.destroy();
        this.mailTheme.destroy();
    }

    frame clearCustom(this: *Notification) {
        if (this.custom != nullptr) {
            this.custom.destroy();
            free(cast<*void>(this.custom));
            this.custom = nullptr;
        }
    }

    frame getType(this: *Notification) ret string {
        return this.kind.data;
    }

    # Adds a channel: "mail" or "database". Other drivers throw Laravel's
    # "Driver [x] not supported.".
    frame via(this: *Notification, channel: string) ret *Notification {
        if (same(channel, "mail")) {
            this.channels = this.channels | VIA_MAIL;
        } else if (same(channel, "database")) {
            this.channels = this.channels | VIA_DATABASE;
        } else {
            local message: StringBuilder = StringBuilder.new(48);
            message.append("Driver [");
            if (channel != nullptr) {
                message.append(channel);
            }
            message.append("] not supported.");
            local text: String = String.new(message.toString());
            message.destroy();
            throw text.data;
        }
        return this;
    }

    frame viaMail(this: *Notification) ret bool {
        return (this.channels & VIA_MAIL) != 0;
    }

    frame viaDatabase(this: *Notification) ret bool {
        return (this.channels & VIA_DATABASE) != 0;
    }

    frame replace(this: *Notification, slot: *String, text: string) ret *Notification {
        slot.destroy();
        slot[0] = String.new(text);
        return this;
    }

    frame subject(this: *Notification, text: string) ret *Notification {
        return this.replace(&this.title, text);
    }

    frame greeting(this: *Notification, text: string) ret *Notification {
        return this.replace(&this.greet, text);
    }

    frame salutation(this: *Notification, text: string) ret *Notification {
        return this.replace(&this.salute, text);
    }

    # Laravel's message levels: "Whoops!" replaces the default greeting for
    # error, and the button takes the level's color.
    frame success(this: *Notification) ret *Notification {
        return this.replace(&this.level, "success");
    }

    frame error(this: *Notification) ret *Notification {
        return this.replace(&this.level, "error");
    }

    # A paragraph: before the action button it is an intro line, after it
    # an outro line, as in Laravel's SimpleMessage.
    # Adds a line as SimpleMessage::formatLine does: each of its lines is
    # trimmed and they are joined with spaces.
    frame line(this: *Notification, text: string) ret *Notification {
        if (text == nullptr) {
            return this;
        }
        local formatted: String = formatLine(text);
        if (this.actionText.data == nullptr) {
            this.introLines.push(formatted);
        } else {
            this.outroLines.push(formatted);
        }
        return this;
    }

    # MailMessage::markdown($view): renders `view` instead of
    # notifications::email when the notifier renders Markdown mail
    # (MailMarkdown.forNotifications). The view reads the same data.
    frame markdown(this: *Notification, view: string) ret *Notification {
        if ((view == nullptr) || (view[0] == 0)) {
            throw "Notification markdown view is required";
        }
        return this.replace(&this.view, view);
    }

    frame markdownView(this: *Notification) ret string {
        return this.view.data;
    }

    # MailMessage::theme($theme): the Markdown mail theme for this
    # notification, in place of the renderer's (mail.markdown.theme).
    frame theme(this: *Notification, name: string) ret *Notification {
        if ((name == nullptr) || (name[0] == 0)) {
            throw "Notification mail theme is required";
        }
        return this.replace(&this.mailTheme, name);
    }

    frame themeName(this: *Notification) ret string {
        return this.mailTheme.data;
    }

    frame lineIf(this: *Notification, condition: bool, text: string) ret *Notification {
        if (condition) {
            this.line(text);
        }
        return this;
    }

    frame action(this: *Notification, text: string, url: string) ret *Notification {
        if ((text == nullptr) || (url == nullptr)) {
            throw "Notification action needs text and a URL";
        }
        this.replace(&this.actionText, text);
        return this.replace(&this.actionUrl, url);
    }

    # Sends `message` (copied) instead of the simple layout, as toMail()
    # returning a Mailable; it keeps its own recipients when it has any.
    frame mailUsing(this: *Notification, message: *MailMessage) ret *Notification {
        local copy: *MailMessage = cast<*MailMessage>(malloc(sizeof(MailMessage)));
        if (copy == nullptr) {
            throw "Out of memory";
        }
        copy[0] = message.clone();
        this.clearCustom();
        this.custom = copy;
        return this;
    }

    # The JSON the database channel stores, as toArray()/toDatabase().
    frame data(this: *Notification, json: string) ret *Notification {
        return this.replace(&this.payload, json);
    }

    frame dataFrom<T>(this: *Notification, value: *T) ret *Notification {
        # Compact, as json_encode() writes it.
        local json: String = JSON.stringify<T>(value);
        local compact: string = JSON.minify(json.data);
        json.destroy();
        if (compact == nullptr) {
            throw "Cannot encode notification data";
        }
        this.payload.destroy();
        this.payload = String.new(compact);
        free(cast<*void>(compact));
        return this;
    }

    frame getData(this: *Notification) ret string {
        return this.payload.data;
    }

    # The default subject: the type's base name as title-case words
    # ("App\\Notifications\\InvoicePaid" becomes "Invoice Paid").
    frame appendSubject(this: *Notification, out: *StringBuilder) {
        if (this.title.data != nullptr) {
            out.append(this.title.data);
            return;
        }
        local name: string = this.kind.data;
        loop (local i: int = 0; this.kind.data[i] != 0; i = i + 1) {
            if (this.kind.data[i] == '\\') {
                name = &this.kind.data[i + 1];
            }
        }
        loop (local i: int = 0; name[i] != 0; i = i + 1) {
            local ch: char = name[i];
            local upper: bool = (ch >= 'A') && (ch <= 'Z');
            if ((i > 0) && upper && !((name[i - 1] >= 'A') && (name[i - 1] <= 'Z'))) {
                out.appendChar(' ');
            }
            if ((ch == '_') || (ch == '-')) {
                out.appendChar(' ');
            } else if ((i == 0) && (ch >= 'a') && (ch <= 'z')) {
                out.appendChar(cast<char>(ch - 32));
            } else {
                out.appendChar(ch);
            }
        }
    }

    frame greetingText(this: *Notification) ret string {
        if ((this.greet.data != nullptr) && (this.greet.data[0] != 0)) {
            return this.greet.data;
        }
        if (same(this.level.data, "error")) {
            return "Whoops!";
        }
        return "Hello!";
    }

    # The plain-text body of Laravel's notification email template.
    frame renderText(this: *Notification, appName: string) ret String {
        local out: StringBuilder = StringBuilder.new(512);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        out.append(this.greetingText());
        out.append("\n\n");
        loop (local i: int = 0; i < this.introLines.len(); i = i + 1) {
            out.append(this.introLines.getRef(i).data);
            out.append("\n\n");
        }
        if (this.actionText.data != nullptr) {
            out.append(this.actionText.data);
            out.append(": ");
            out.append(this.actionUrl.data);
            out.append("\n\n");
        }
        loop (local i: int = 0; i < this.outroLines.len(); i = i + 1) {
            out.append(this.outroLines.getRef(i).data);
            out.append("\n\n");
        }
        if ((this.salute.data != nullptr) && (this.salute.data[0] != 0)) {
            out.append(this.salute.data);
        } else {
            out.append("Regards,\n");
            out.append(appName);
        }
        out.append("\n");
        if (this.actionText.data != nullptr) {
            out.append("\nIf you're having trouble clicking the \"");
            out.append(this.actionText.data);
            out.append("\" button, copy and paste the URL below\ninto your web browser: ");
            out.append(this.actionUrl.data);
            out.append("\n");
        }
        return String.new(out.toString());
    }

    # The HTML body: the same template with escaped text and a button link
    # colored by level (primary, success or error).
    frame renderHtml(this: *Notification, appName: string) ret String {
        local out: StringBuilder = StringBuilder.new(1024);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        out.append("<!DOCTYPE html>\n<html>\n<body>\n<h1>");
        appendEscaped(&out, this.greetingText());
        out.append("</h1>\n");
        loop (local i: int = 0; i < this.introLines.len(); i = i + 1) {
            out.append("<p>");
            appendEscaped(&out, this.introLines.getRef(i).data);
            out.append("</p>\n");
        }
        if (this.actionText.data != nullptr) {
            local color: string = "primary";
            if (same(this.level.data, "success") || same(this.level.data, "error")) {
                color = this.level.data;
            }
            out.append("<p><a href=\"");
            appendEscaped(&out, this.actionUrl.data);
            out.append("\" class=\"button button-");
            out.append(color);
            out.append("\" target=\"_blank\" rel=\"noopener\">");
            appendEscaped(&out, this.actionText.data);
            out.append("</a></p>\n");
        }
        loop (local i: int = 0; i < this.outroLines.len(); i = i + 1) {
            out.append("<p>");
            appendEscaped(&out, this.outroLines.getRef(i).data);
            out.append("</p>\n");
        }
        out.append("<p>");
        if ((this.salute.data != nullptr) && (this.salute.data[0] != 0)) {
            appendEscaped(&out, this.salute.data);
        } else {
            out.append("Regards,<br>\n");
            appendEscaped(&out, appName);
        }
        out.append("</p>\n");
        if (this.actionText.data != nullptr) {
            out.append("<p class=\"subcopy\">If you're having trouble clicking the \"");
            appendEscaped(&out, this.actionText.data);
            out.append("\" button, copy and paste the URL below into your web browser: <a href=\"");
            appendEscaped(&out, this.actionUrl.data);
            out.append("\">");
            appendEscaped(&out, this.actionUrl.data);
            out.append("</a></p>\n");
        }
        out.append("</body>\n</html>\n");
        return String.new(out.toString());
    }

    # The mail the mail channel sends to `notifiable`, owned by the caller.
    frame toMail(this: *Notification, notifiable: *Notifiable, appName: string) ret MailMessage {
        if (this.custom != nullptr) {
            local message: MailMessage = this.custom.clone();
            if (!message.hasRecipients() && (notifiable.email.data != nullptr)) {
                message.recipient(notifiable.email.data, notifiable.name.data);
            }
            return message;
        }
        local message: MailMessage = MailMessage.new();
        try {
            message.mailable(this.kind.data);
            if (notifiable.email.data != nullptr) {
                message.recipient(notifiable.email.data, notifiable.name.data);
            }
            local subject: StringBuilder = StringBuilder.new(48);
            this.appendSubject(&subject);
            local subjectText: String = String.new(subject.toString());
            subject.destroy();
            message.subject(subjectText.data);
            subjectText.destroy();
            local text: String = this.renderText(appName);
            message.text(text.data);
            text.destroy();
            local html: String = this.renderHtml(appName);
            message.html(html.data);
            html.destroy();
        } catch (error: string) {
            message.destroy();
            throw error;
        }
        return message;
    }
}

# A row of the notifications table.
struct DatabaseNotification {
    id: String,
    kind: String,
    data: String,
    readAt: String,
    createdAt: String,

    frame destroy(this: *DatabaseNotification) {
        this.id.destroy();
        this.kind.destroy();
        this.data.destroy();
        this.readAt.destroy();
        this.createdAt.destroy();
    }

    frame read(this: *DatabaseNotification) ret bool {
        return this.readAt.data != nullptr;
    }

    frame unread(this: *DatabaseNotification) ret bool {
        return this.readAt.data == nullptr;
    }
}

struct SentNotification {
    notifiableType: String,
    notifiableId: long,
    kind: String,
    channels: int,
}

frame notificationClock() ret long {
    return time(nullptr);
}

frame noMailRenderer(_notification: *Notification, _message: *MailMessage) {
}

# Laravel's notification sender (Notification::send and $user->notify) with
# the database notification queries of the Notifiable trait.
struct Notifier {
    mailer: *Mailer,
    db: *SQLite,
    appName: String,
    faking: bool,
    records: Array<SentNotification>,
    clock: Func<long>(),
    # Renders the mail channel's simple messages as Markdown mail
    # (MailMarkdown.forNotifications); rendersMail says whether it is set.
    mailRenderer: Lambda<void>(*Notification, *MailMessage),
    rendersMail: bool,

    # `mailer` and `db` are borrowed and may be null when the channel that
    # needs them is not used. The app name signs the default salutation.
    frame new(mailer: *Mailer, db: *SQLite) ret Notifier {
        return Notifier { mailer: mailer, db: db, appName: String.new(configTextOr("app.name", "APP_NAME", "Laravel")), faking: false, records: Array<SentNotification>.new(0), clock: notificationClock, mailRenderer: cast<Lambda<void>(*Notification, *MailMessage)>(noMailRenderer), rendersMail: false };
    }

    frame destroy(this: *Notifier) {
        this.appName.destroy();
        this.clearRecords();
        this.records.destroy();
    }

    frame clearRecords(this: *Notifier) {
        loop (local i: int = 0; i < this.records.len(); i = i + 1) {
            this.records.getRef(i).notifiableType.destroy();
            this.records.getRef(i).kind.destroy();
        }
        this.records.clear();
    }

    frame useClock(this: *Notifier, clock: Func<long>()) {
        this.clock = clock;
    }

    # Renders each simple mail message with `renderer`, which sets its HTML
    # and text bodies, as Laravel's MailChannel renders notifications::email.
    frame renderMailWith(this: *Notifier, renderer: Lambda<void>(*Notification, *MailMessage)) {
        this.mailRenderer = renderer;
        this.rendersMail = true;
    }

    frame useAppName(this: *Notifier, name: string) {
        this.appName.destroy();
        this.appName = String.new(name);
    }

    # Records notifications instead of sending them, as Notification::fake().
    frame fake(this: *Notifier) {
        this.faking = true;
        this.clearRecords();
    }

    # Sends `notification` to `notifiable` through each of its channels.
    # Returns the notification id the database channel stores.
    frame send(this: *Notifier, notifiable: *Notifiable, notification: *Notification) ret String {
        if (notification.channels == 0) {
            return String.new(nullptr);
        }
        if (notification.viaDatabase() && notifiable.isAnonymous()) {
            throw "On-demand notifications cannot use the database channel";
        }
        local id: String = notificationUuid();
        if (this.faking) {
            this.records.push(SentNotification { notifiableType: String.new(notifiable.morphType.data), notifiableId: notifiable.id, kind: String.new(notification.kind.data), channels: notification.channels });
            return id;
        }
        try {
            this.deliver(id.data, notifiable, notification, notification.channels);
        } catch (error: string) {
            id.destroy();
            throw error;
        }
        return id;
    }

    frame deliver(this: *Notifier, id: string, notifiable: *Notifiable, notification: *Notification, channels: int) {
        if ((channels & VIA_MAIL) != 0) {
            this.sendMail(notifiable, notification);
        }
        if ((channels & VIA_DATABASE) != 0) {
            this.store(id, notifiable, notification);
        }
    }

    # A ShouldQueue notification: one SendQueuedNotifications job per
    # channel, sharing the returned notification id. A faked notifier
    # records it as sent, as NotificationFake does.
    frame queue(this: *Notifier, notifiable: *Notifiable, notification: *Notification, queue: *Queue, options: *JobOptions) ret String {
        if (this.faking || (notification.channels == 0)) {
            return this.send(notifiable, notification);
        }
        if (notification.viaDatabase() && notifiable.isAnonymous()) {
            throw "On-demand notifications cannot use the database channel";
        }
        local id: String = notificationUuid();
        try {
            if (notification.viaMail()) {
                this.pushChannel(id.data, VIA_MAIL, notifiable, notification, queue, options);
            }
            if (notification.viaDatabase()) {
                this.pushChannel(id.data, VIA_DATABASE, notifiable, notification, queue, options);
            }
        } catch (error: string) {
            id.destroy();
            throw error;
        }
        return id;
    }

    frame pushChannel(this: *Notifier, id: string, channel: int, notifiable: *Notifiable, notification: *Notification, queue: *Queue, options: *JobOptions) {
        local custom: String = String.new(nullptr);
        local customOwner: *String = &custom;
        defer customOwner.destroy();
        if (notification.custom != nullptr) {
            custom = notification.custom.toJson();
        }
        local job: QueuedNotification = QueuedNotification { id: id, channel: channel, notifiable: WireNotifiable { morphType: notifiable.morphType.data, id: notifiable.id, email: blank(notifiable.email.data), hasEmail: notifiable.email.data != nullptr, name: blank(notifiable.name.data), hasName: notifiable.name.data != nullptr }, notification: WireNotification { kind: notification.kind.data, level: notification.level.data, title: blank(notification.title.data), hasTitle: notification.title.data != nullptr, greet: blank(notification.greet.data), hasGreet: notification.greet.data != nullptr, salute: blank(notification.salute.data), hasSalute: notification.salute.data != nullptr, introLines: borrowedStrings(&notification.introLines), outroLines: borrowedStrings(&notification.outroLines), actionText: blank(notification.actionText.data), actionUrl: blank(notification.actionUrl.data), hasAction: notification.actionText.data != nullptr, custom: blank(custom.data), hasCustom: custom.data != nullptr, payload: blank(notification.payload.data), hasPayload: notification.payload.data != nullptr, view: blank(notification.view.data), hasView: notification.view.data != nullptr, theme: blank(notification.mailTheme.data), hasTheme: notification.mailTheme.data != nullptr } };
        local json: String = JSON.stringify<QueuedNotification>(&job);
        job.notification.introLines.destroy();
        job.notification.outroLines.destroy();
        local compact: string = JSON.minify(json.data);
        json.destroy();
        local uuid: String = String.new(nullptr);
        try {
            uuid = queue.pushRaw(QUEUED_NOTIFICATION_JOB, compact, options);
        } catch (error: string) {
            free(cast<*void>(compact));
            throw error;
        }
        free(cast<*void>(compact));
        uuid.destroy();
    }

    # Registers the SendQueuedNotifications handler that delivers queued
    # notifications through this notifier (borrowed) on `queue`'s workers.
    frame handleQueued(this: *Notifier, queue: *Queue) {
        queue.handleRaw(QUEUED_NOTIFICATION_JOB, this.sendQueued);
    }

    frame sendQueued(this: *Notifier, data: string) {
        local job: *QueuedNotification = JSON.parse<QueuedNotification>(data);
        if (job == nullptr) {
            throw "The queued notification could not be decoded.";
        }
        local wire: *WireNotification = &job.notification;
        local notifiable: Notifiable = Notifiable { morphType: String.new(job.notifiable.morphType), id: job.notifiable.id, email: String.new(present(job.notifiable.email, job.notifiable.hasEmail)), name: String.new(present(job.notifiable.name, job.notifiable.hasName)) };
        local notification: Notification = Notification { kind: String.new(wire.kind), channels: job.channel, level: String.new(wire.level), title: String.new(present(wire.title, wire.hasTitle)), greet: String.new(present(wire.greet, wire.hasGreet)), salute: String.new(present(wire.salute, wire.hasSalute)), introLines: Array<String>.new(wire.introLines.len() + 1), outroLines: Array<String>.new(wire.outroLines.len() + 1), actionText: String.new(present(wire.actionText, wire.hasAction)), actionUrl: String.new(present(wire.actionUrl, wire.hasAction)), custom: nullptr, payload: String.new(present(wire.payload, wire.hasPayload)), view: String.new(present(wire.view, wire.hasView)), mailTheme: String.new(present(wire.theme, wire.hasTheme)) };
        loop (local i: int = 0; i < wire.introLines.len(); i = i + 1) {
            notification.introLines.push(String.new(wire.introLines.get(i)));
        }
        loop (local i: int = 0; i < wire.outroLines.len(); i = i + 1) {
            notification.outroLines.push(String.new(wire.outroLines.get(i)));
        }
        try {
            if (wire.hasCustom) {
                local custom: MailMessage = MailMessage.fromJson(wire.custom);
                notification.mailUsing(&custom);
                custom.destroy();
            }
            this.deliver(job.id, &notifiable, &notification, job.channel);
        } catch (error: string) {
            notification.destroy();
            notifiable.destroy();
            JSON.free<QueuedNotification>(job);
            throw error;
        }
        notification.destroy();
        notifiable.destroy();
        JSON.free<QueuedNotification>(job);
    }

    frame sendMail(this: *Notifier, notifiable: *Notifiable, notification: *Notification) {
        if (this.mailer == nullptr) {
            throw "The mail channel needs a mailer";
        }
        # As Laravel's MailChannel, skip notifiables without an address.
        if (((notifiable.email.data == nullptr) || (notifiable.email.data[0] == 0)) && (notification.custom == nullptr)) {
            return;
        }
        local message: MailMessage = notification.toMail(notifiable, this.appName.data);
        local owner: *MailMessage = &message;
        defer owner.destroy();
        if (notification.custom == nullptr) {
            if (this.rendersMail) {
                this.mailRenderer(notification, &message);
            } else if (notification.view.data != nullptr) {
                throw "Markdown notification views need MailMarkdown.forNotifications";
            }
        }
        this.mailer.send(&message);
    }

    frame timestamp(this: *Notifier) ret String {
        local stamp: DateTime = DateTime.fromTimestamp(this.clock());
        local text: string = stamp.format();
        local result: String = String.new(text);
        free(cast<*void>(text));
        return result;
    }

    frame database(this: *Notifier) ret *SQLite {
        if (this.db == nullptr) {
            throw "The database channel needs a database";
        }
        return this.db;
    }

    frame store(this: *Notifier, id: string, notifiable: *Notifiable, notification: *Notification) {
        local data: string = notification.payload.data;
        if (data == nullptr) {
            data = "[]";
        }
        local now: String = this.timestamp();
        local nowOwner: *String = &now;
        defer nowOwner.destroy();
        local row: Statement = this.database().prepare("INSERT INTO \"notifications\" (\"id\", \"type\", \"notifiable_type\", \"notifiable_id\", \"data\", \"read_at\", \"created_at\", \"updated_at\") VALUES (?, ?, ?, ?, ?, NULL, ?, ?)");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id).bindText(2, notification.kind.data).bindText(3, notifiable.morphType.data).bindInt(4, notifiable.id).bindText(5, data).bindText(6, now.data).bindText(7, now.data);
        row.step();
    }

    frame collect(this: *Notifier, notifiable: *Notifiable, unreadOnly: bool) ret Array<DatabaseNotification> {
        local sql: string = "SELECT \"id\", \"type\", \"data\", \"read_at\", \"created_at\" FROM \"notifications\" WHERE \"notifiable_type\" = ? AND \"notifiable_id\" = ? ORDER BY \"created_at\" DESC, rowid DESC";
        if (unreadOnly) {
            sql = "SELECT \"id\", \"type\", \"data\", \"read_at\", \"created_at\" FROM \"notifications\" WHERE \"notifiable_type\" = ? AND \"notifiable_id\" = ? AND \"read_at\" IS NULL ORDER BY \"created_at\" DESC, rowid DESC";
        }
        local row: Statement = this.database().prepare(sql);
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, notifiable.morphType.data).bindInt(2, notifiable.id);
        local list: Array<DatabaseNotification> = Array<DatabaseNotification>.new(4);
        loop (row.step()) {
            local readAt: string = nullptr;
            if (!row.isNull(3)) {
                readAt = row.text(3);
            }
            list.push(DatabaseNotification { id: String.new(row.text(0)), kind: String.new(row.text(1)), data: String.new(row.text(2)), readAt: String.new(readAt), createdAt: String.new(row.text(4)) });
        }
        return list;
    }

    # The notifiable's notifications, newest first, as $user->notifications.
    # Destroy each entry and the array.
    frame notifications(this: *Notifier, notifiable: *Notifiable) ret Array<DatabaseNotification> {
        return this.collect(notifiable, false);
    }

    frame unreadNotifications(this: *Notifier, notifiable: *Notifiable) ret Array<DatabaseNotification> {
        return this.collect(notifiable, true);
    }

    frame count(this: *Notifier, notifiable: *Notifiable, unreadOnly: bool) ret int {
        local sql: string = "SELECT count(*) FROM \"notifications\" WHERE \"notifiable_type\" = ? AND \"notifiable_id\" = ?";
        if (unreadOnly) {
            sql = "SELECT count(*) FROM \"notifications\" WHERE \"notifiable_type\" = ? AND \"notifiable_id\" = ? AND \"read_at\" IS NULL";
        }
        local row: Statement = this.database().prepare(sql);
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, notifiable.morphType.data).bindInt(2, notifiable.id);
        row.step();
        return cast<int>(row.integer(0));
    }

    frame unreadCount(this: *Notifier, notifiable: *Notifiable) ret int {
        return this.count(notifiable, true);
    }

    frame update(this: *Notifier, sql: string, id: string, stamp: bool) ret int {
        local now: String = this.timestamp();
        local nowOwner: *String = &now;
        defer nowOwner.destroy();
        local row: Statement = this.database().prepare(sql);
        local owner: *Statement = &row;
        defer owner.close();
        if (stamp) {
            row.bindText(1, now.data).bindText(2, now.data).bindText(3, id);
        } else {
            row.bindText(1, now.data).bindText(2, id);
        }
        row.step();
        return this.database().changes();
    }

    # DatabaseNotification::markAsRead(): sets read_at unless already read.
    frame markAsRead(this: *Notifier, id: string) ret bool {
        return this.update("UPDATE \"notifications\" SET \"read_at\" = ?, \"updated_at\" = ? WHERE \"id\" = ? AND \"read_at\" IS NULL", id, true) > 0;
    }

    frame markAsUnread(this: *Notifier, id: string) ret bool {
        return this.update("UPDATE \"notifications\" SET \"read_at\" = NULL, \"updated_at\" = ? WHERE \"id\" = ? AND \"read_at\" IS NOT NULL", id, false) > 0;
    }

    # $user->unreadNotifications->markAsRead(): returns the rows changed.
    frame markAllAsRead(this: *Notifier, notifiable: *Notifiable) ret int {
        local now: String = this.timestamp();
        local nowOwner: *String = &now;
        defer nowOwner.destroy();
        local row: Statement = this.database().prepare("UPDATE \"notifications\" SET \"read_at\" = ?, \"updated_at\" = ? WHERE \"notifiable_type\" = ? AND \"notifiable_id\" = ? AND \"read_at\" IS NULL");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, now.data).bindText(2, now.data).bindText(3, notifiable.morphType.data).bindInt(4, notifiable.id);
        row.step();
        return this.database().changes();
    }

    frame deleteNotification(this: *Notifier, id: string) ret bool {
        local row: Statement = this.database().prepare("DELETE FROM \"notifications\" WHERE \"id\" = ?");
        local owner: *Statement = &row;
        defer owner.close();
        row.bindText(1, id);
        row.step();
        return this.database().changes() > 0;
    }

    # How many recorded sends of `kind` went to `notifiable` (any notifiable
    # when it is null).
    frame sentCount(this: *Notifier, notifiable: *Notifiable, kind: string) ret int {
        local count: int = 0;
        loop (local i: int = 0; i < this.records.len(); i = i + 1) {
            local record: *SentNotification = this.records.getRef(i);
            if (!same(record.kind.data, kind)) {
                continue;
            }
            if ((notifiable != nullptr) && (!same(record.notifiableType.data, notifiable.morphType.data) || (record.notifiableId != notifiable.id))) {
                continue;
            }
            count = count + 1;
        }
        return count;
    }

    # Whether a recorded `kind` notification to `notifiable` used `channel`.
    frame sentVia(this: *Notifier, notifiable: *Notifiable, kind: string, channel: string) ret bool {
        local bit: int = 0;
        if (same(channel, "mail")) {
            bit = VIA_MAIL;
        } else if (same(channel, "database")) {
            bit = VIA_DATABASE;
        }
        loop (local i: int = 0; i < this.records.len(); i = i + 1) {
            local record: *SentNotification = this.records.getRef(i);
            if (same(record.kind.data, kind) && same(record.notifiableType.data, notifiable.morphType.data) && (record.notifiableId == notifiable.id) && ((record.channels & bit) != 0)) {
                return true;
            }
        }
        return false;
    }

    frame fail(this: *Notifier, prefix: string, kind: string, suffix: string) {
        local message: StringBuilder = StringBuilder.new(96);
        message.append(prefix);
        message.append(kind);
        message.append(suffix);
        local text: String = String.new(message.toString());
        message.destroy();
        throw text.data;
    }

    frame failTimes(this: *Notifier, kind: string, expected: int, actual: int) {
        local message: StringBuilder = StringBuilder.new(96);
        message.append("Expected [");
        message.append(kind);
        message.append("] to be sent ");
        message.appendInt(expected);
        message.append(" times, but was sent ");
        message.appendInt(actual);
        message.append(" times.");
        local text: String = String.new(message.toString());
        message.destroy();
        throw text.data;
    }

    # NotificationFake's assertions, with Laravel's failure messages.
    frame assertSentTo(this: *Notifier, notifiable: *Notifiable, kind: string) {
        if (this.sentCount(notifiable, kind) == 0) {
            this.fail("The expected [", kind, "] notification was not sent.");
        }
    }

    frame assertSentToTimes(this: *Notifier, notifiable: *Notifiable, kind: string, times: int) {
        local actual: int = this.sentCount(notifiable, kind);
        if (actual != times) {
            this.failTimes(kind, times, actual);
        }
    }

    frame assertNotSentTo(this: *Notifier, notifiable: *Notifiable, kind: string) {
        if (this.sentCount(notifiable, kind) > 0) {
            this.fail("The unexpected [", kind, "] notification was sent.");
        }
    }

    # Notification::route(...) sends, as assertSentOnDemand().
    frame assertSentOnDemand(this: *Notifier, kind: string) {
        local count: int = 0;
        loop (local i: int = 0; i < this.records.len(); i = i + 1) {
            local record: *SentNotification = this.records.getRef(i);
            if (same(record.kind.data, kind) && same(record.notifiableType.data, ANONYMOUS_NOTIFIABLE)) {
                count = count + 1;
            }
        }
        if (count == 0) {
            this.fail("The expected [", kind, "] notification was not sent.");
        }
    }

    frame assertSentTimes(this: *Notifier, kind: string, times: int) {
        local actual: int = this.sentCount(nullptr, kind);
        if (actual != times) {
            this.failTimes(kind, times, actual);
        }
    }

    frame assertNothingSent(this: *Notifier) {
        if (this.records.len() > 0) {
            throw "Notifications were sent unexpectedly.";
        }
    }

    frame assertNothingSentTo(this: *Notifier, notifiable: *Notifiable) {
        loop (local i: int = 0; i < this.records.len(); i = i + 1) {
            local record: *SentNotification = this.records.getRef(i);
            if (same(record.notifiableType.data, notifiable.morphType.data) && (record.notifiableId == notifiable.id)) {
                throw "Notifications were sent unexpectedly.";
            }
        }
    }

    frame assertCount(this: *Notifier, count: int) {
        if (this.records.len() != count) {
            local message: StringBuilder = StringBuilder.new(80);
            message.append("Expected ");
            message.appendInt(count);
            message.append(" notifications to be sent, but ");
            message.appendInt(this.records.len());
            message.append(" were sent.");
            local text: String = String.new(message.toString());
            message.destroy();
            throw text.data;
        }
    }
}
