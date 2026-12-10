import [MimeMessage], [MimeAddress], [MimeAttachment], [Mime] from "bpl-mime";
import [SmtpClient] from "bpl-smtp";
import configText, configTextOr from "./src/config_store.bpl";
import [Environment] from "./src/environment.bpl";
import [Queue], [JobOptions] from "./queue.bpl";
import [JSON] from "std/json.bpl";
import [Array] from "std/array.bpl";
import [Base64] from "std/base64.bpl";
import [DateTime] from "std/date.bpl";
import [Entropy] from "std/entropy.bpl";
import [FS] from "std/fs.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, memset, strcmp, strlen from "std/c.bpl";

extern time(ptr: *long) ret long;

export [MailAddress];
export [MailMessage];
export [Mailer];

# An address with an optional display name (bpl-mime's MimeAddress).
type MailAddress = MimeAddress;

# The queued form of a MailMessage (SendQueuedMailable's payload data).
# Optional strings carry a flag because JSON stores nullptr as "".
struct WireAddress {
    address: string,
    name: string,
}

struct WireAttachment {
    name: string,
    mime: string,
    content: string,
}

struct WireHeader {
    name: string,
    value: string,
}

struct WireMessage {
    mailable: string,
    hasMailable: bool,
    sender: WireAddress,
    hasSender: bool,
    recipients: Array<WireAddress>,
    cc: Array<WireAddress>,
    bcc: Array<WireAddress>,
    replyTo: Array<WireAddress>,
    subject: string,
    hasSubject: bool,
    text: string,
    hasText: bool,
    html: string,
    hasHtml: bool,
    attachments: Array<WireAttachment>,
    headers: Array<WireHeader>,
}

frame wireAddresses(list: *Array<MimeAddress>) ret Array<WireAddress> {
    local out: Array<WireAddress> = Array<WireAddress>.new(list.len() + 1);
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        local name: string = list.getRef(i).name.data;
        if (name == nullptr) {
            name = "";
        }
        out.push(WireAddress { address: list.getRef(i).address.data, name: name });
    }
    return out;
}

frame optionalText(text: string, present: bool) ret string {
    if (!present || (text == nullptr) || (text[0] == 0)) {
        return nullptr;
    }
    return text;
}

frame orEmpty(text: string) ret string {
    if (text == nullptr) {
        return "";
    }
    return text;
}

# An email, as a Laravel Mailable's envelope, content and attachments: a
# bpl-mime MimeMessage plus `mailable`, which names the kind of mail for
# the array mailer's assertions, as a Mailable class name does. Every
# string is copied.
struct MailMessage {
    kind: String,
    mime: MimeMessage,

    frame new() ret MailMessage {
        return MailMessage { kind: String.new(nullptr), mime: MimeMessage.new() };
    }

    frame destroy(this: *MailMessage) {
        this.kind.destroy();
        this.mime.destroy();
    }

    frame clone(this: *MailMessage) ret MailMessage {
        return MailMessage { kind: String.new(this.kind.data), mime: this.mime.clone() };
    }

    # The message as JSON, for a queued job; attachments are Base64.
    frame toJson(this: *MailMessage) ret String {
        local contents: Array<string> = Array<string>.new(this.mime.attachments.len() + 1);
        local wire: WireMessage = WireMessage { mailable: orEmpty(this.kind.data), hasMailable: this.kind.data != nullptr, sender: WireAddress { address: orEmpty(this.mime.origin.address.data), name: orEmpty(this.mime.origin.name.data) }, hasSender: this.mime.hasSender, recipients: wireAddresses(&this.mime.recipients), cc: wireAddresses(&this.mime.copies), bcc: wireAddresses(&this.mime.blindCopies), replyTo: wireAddresses(&this.mime.replies), subject: orEmpty(this.mime.title.data), hasSubject: this.mime.title.data != nullptr, text: orEmpty(this.mime.plain.data), hasText: this.mime.plain.data != nullptr, html: orEmpty(this.mime.markup.data), hasHtml: this.mime.markup.data != nullptr, attachments: Array<WireAttachment>.new(this.mime.attachments.len() + 1), headers: Array<WireHeader>.new(this.mime.headers.len() + 1) };
        loop (local i: int = 0; i < this.mime.attachments.len(); i = i + 1) {
            local attachment: *MimeAttachment = this.mime.attachments.getRef(i);
            local encoded: string = Base64.encode(attachment.data, attachment.length);
            contents.push(encoded);
            wire.attachments.push(WireAttachment { name: attachment.name.data, mime: attachment.mime.data, content: encoded });
        }
        loop (local i: int = 0; i < this.mime.headers.len(); i = i + 1) {
            wire.headers.push(WireHeader { name: this.mime.headers.getRef(i).name.data, value: this.mime.headers.getRef(i).value.data });
        }
        local json: String = JSON.stringify<WireMessage>(&wire);
        local compact: string = JSON.minify(json.toString());
        json.destroy();
        local result: String = String.new(compact);
        free(cast<*void>(compact));
        loop (local i: int = 0; i < contents.len(); i = i + 1) {
            free(cast<*void>(contents.get(i)));
        }
        contents.destroy();
        wire.recipients.destroy();
        wire.cc.destroy();
        wire.bcc.destroy();
        wire.replyTo.destroy();
        wire.attachments.destroy();
        wire.headers.destroy();
        return result;
    }

    # Rebuilds a message from toJson().
    frame fromJson(json: string) ret MailMessage {
        local wire: *WireMessage = JSON.parse<WireMessage>(json);
        if (wire == nullptr) {
            throw "The queued mail could not be decoded.";
        }
        local message: MailMessage = MailMessage.new();
        try {
            if (wire.hasMailable) {
                message.mailable(wire.mailable);
            }
            if (wire.hasSender) {
                message.sender(wire.sender.address, optionalText(wire.sender.name, true));
            }
            loop (local i: int = 0; i < wire.recipients.len(); i = i + 1) {
                message.recipient(wire.recipients.getRef(i).address, optionalText(wire.recipients.getRef(i).name, true));
            }
            loop (local i: int = 0; i < wire.cc.len(); i = i + 1) {
                message.cc(wire.cc.getRef(i).address, optionalText(wire.cc.getRef(i).name, true));
            }
            loop (local i: int = 0; i < wire.bcc.len(); i = i + 1) {
                message.bcc(wire.bcc.getRef(i).address, optionalText(wire.bcc.getRef(i).name, true));
            }
            loop (local i: int = 0; i < wire.replyTo.len(); i = i + 1) {
                message.replyTo(wire.replyTo.getRef(i).address, optionalText(wire.replyTo.getRef(i).name, true));
            }
            if (wire.hasSubject) {
                message.subject(wire.subject);
            }
            if (wire.hasText) {
                message.text(wire.text);
            }
            if (wire.hasHtml) {
                message.html(wire.html);
            }
            loop (local i: int = 0; i < wire.attachments.len(); i = i + 1) {
                local attachment: *WireAttachment = wire.attachments.getRef(i);
                local length: int = Base64.decodedLength(attachment.content);
                local bytes: *u8 = cast<*u8>(malloc(cast<long>(length) + cast<long>(1)));
                if (bytes == nullptr) {
                    throw "Out of memory";
                }
                local written: int = Base64.decode(attachment.content, bytes);
                if (written < 0) {
                    free(cast<*void>(bytes));
                    throw "The queued mail could not be decoded.";
                }
                message.attachData(attachment.name, bytes, written, attachment.mime);
                free(cast<*void>(bytes));
            }
            loop (local i: int = 0; i < wire.headers.len(); i = i + 1) {
                message.header(wire.headers.getRef(i).name, wire.headers.getRef(i).value);
            }
        } catch (problem: string) {
            message.destroy();
            JSON.free<WireMessage>(wire);
            throw problem;
        }
        JSON.free<WireMessage>(wire);
        return message;
    }

    # The kind of mail, such as "OrderShipped", for assertions.
    frame mailable(this: *MailMessage, name: string) ret *MailMessage {
        this.kind.destroy();
        this.kind = String.new(name);
        return this;
    }

    # The kind of mail, such as "OrderShipped", for assertions.
    frame mailable(this: *MailMessage, name: string) ret *MailMessage {
        this.kind.destroy();
        this.kind = String.new(name);
        return this;
    }

    # The From address; `from` is reserved in BPL.
    frame sender(this: *MailMessage, address: string, name: string) ret *MailMessage {
        this.mime.sender(address, name);
        return this;
    }

    # Adds a To address; `to` is reserved in BPL.
    frame recipient(this: *MailMessage, address: string, name: string) ret *MailMessage {
        this.mime.recipient(address, name);
        return this;
    }

    frame cc(this: *MailMessage, address: string, name: string) ret *MailMessage {
        this.mime.cc(address, name);
        return this;
    }

    frame bcc(this: *MailMessage, address: string, name: string) ret *MailMessage {
        this.mime.bcc(address, name);
        return this;
    }

    frame replyTo(this: *MailMessage, address: string, name: string) ret *MailMessage {
        this.mime.replyTo(address, name);
        return this;
    }

    frame subject(this: *MailMessage, text: string) ret *MailMessage {
        this.mime.subject(text);
        return this;
    }

    # The plain-text body, as a Mailable's text view.
    frame text(this: *MailMessage, body: string) ret *MailMessage {
        this.mime.text(body);
        return this;
    }

    # The HTML body, such as a rendered Blade view.
    frame html(this: *MailMessage, body: string) ret *MailMessage {
        this.mime.html(body);
        return this;
    }

    # Attaches `length` bytes, as Attachment::fromData().
    frame attachData(this: *MailMessage, name: string, data: *u8, length: int, mime: string) ret *MailMessage {
        this.mime.attachData(name, data, length, mime);
        return this;
    }

    # Attaches a file, as Attachment::fromPath(); `name` defaults to the
    # file's base name.
    frame attach(this: *MailMessage, path: string, name: string, mime: string) ret *MailMessage {
        this.mime.attach(path, name, mime);
        return this;
    }

    # Adds a custom header, as a Mailable's headers().
    frame header(this: *MailMessage, name: string, value: string) ret *MailMessage {
        this.mime.header(name, value);
        return this;
    }

    # Whether any To, Cc or Bcc address is set.
    frame hasRecipients(this: *MailMessage) ret bool {
        return this.mime.hasRecipients();
    }

    frame hasTo(this: *MailMessage, address: string) ret bool {
        return this.mime.hasTo(address);
    }

    frame hasCc(this: *MailMessage, address: string) ret bool {
        return this.mime.hasCc(address);
    }

    frame hasBcc(this: *MailMessage, address: string) ret bool {
        return this.mime.hasBcc(address);
    }

    frame hasReplyTo(this: *MailMessage, address: string) ret bool {
        return this.mime.hasReplyTo(address);
    }

    frame hasFrom(this: *MailMessage, address: string) ret bool {
        return this.mime.hasFrom(address);
    }

    frame hasSubject(this: *MailMessage, text: string) ret bool {
        return this.mime.hasSubject(text);
    }

    frame hasAttachment(this: *MailMessage, name: string) ret bool {
        return this.mime.hasAttachment(name);
    }

    frame getSubject(this: *MailMessage) ret string {
        return this.mime.getSubject();
    }

    frame getText(this: *MailMessage) ret string {
        return this.mime.getText();
    }

    frame getHtml(this: *MailMessage) ret string {
        return this.mime.getHtml();
    }

    # Symfony Mailer's checks before sending.
    frame validate(this: *MailMessage) {
        this.mime.validate();
    }

    # The message as MIME with CRLF line endings, including its Message-ID
    # and Date. The caller destroys the String.
    frame render(this: *MailMessage, now: long) ret String {
        return this.mime.render(now);
    }
}

# ---------------------------------------------------------------------------
# Mailer
# ---------------------------------------------------------------------------

global MAILER_SMTP: int = 0;
global MAILER_LOG: int = 1;
global MAILER_ARRAY: int = 2;
global MAILER_FAILOVER: int = 3;
global MAILER_ROUNDROBIN: int = 4;
# config('mail.mailers.failover.retry_after'): how long a failed transport
# is skipped.
global MAIL_RETRY_AFTER: long = 60;

frame mailSystemClock() ret long {
    return time(nullptr);
}

# Laravel's mailer with the smtp, log and array transports. The array
# transport keeps sent messages for assertions, as Mail::fake() does.
global QUEUED_MAIL_JOB: string = "Illuminate\\Mail\\SendQueuedMailable";

struct Mailer {
    transport: int,
    # The smtp transport's client (bpl-smtp), which keeps the last reply
    # error the thrown string points to.
    client: SmtpClient,
    logPath: String,
    fromAddress: String,
    fromName: String,
    sentMessages: Array<*MailMessage>,
    clock: Func<long>(),
    queuedMessages: Array<*MailMessage>,
    # The failover and roundrobin transports: the mailers they own, when
    # each one failed (0 while alive), the next position to try, the
    # failover transport's current mailer (-1 for none), and how long a
    # failed mailer is skipped.
    children: Array<*Mailer>,
    deadSince: Array<long>,
    cursor: int,
    current: int,
    retryAfter: long,

    # A placeholder that owns no memory; overwrite it without destroying.
    frame empty() ret Mailer {
        local mailer: Mailer;
        memset(cast<*void>(&mailer), 0, sizeof<Mailer>());
        return mailer;
    }

    frame create(transport: int) ret Mailer {
        return Mailer { transport: transport, client: SmtpClient.empty(), logPath: String.new(nullptr), fromAddress: String.new(nullptr), fromName: String.new(nullptr), sentMessages: Array<*MailMessage>.new(0), clock: mailSystemClock, queuedMessages: Array<*MailMessage>.new(0), children: Array<*Mailer>.new(0), deadSince: Array<long>.new(0), cursor: -1, current: -1, retryAfter: MAIL_RETRY_AFTER };
    }

    # Moves `mailers` into a new mailer of `transport`; each one becomes
    # the composite's (destroy only the composite).
    frame compose(transport: int, mailers: *Array<Mailer>) ret Mailer {
        if ((mailers == nullptr) || (mailers.len() == 0)) {
            throw "A failover or roundrobin mailer needs at least one mailer";
        }
        local mailer: Mailer = Mailer.create(transport);
        loop (local i: int = 0; i < mailers.len(); i = i + 1) {
            local child: *Mailer = cast<*Mailer>(malloc(sizeof(Mailer)));
            if (child == nullptr) {
                throw "Out of memory";
            }
            child[0] = mailers.get(i);
            mailer.children.push(child);
            mailer.deadSince.push(cast<long>(0));
        }
        mailers.clear();
        return mailer;
    }

    # The failover mailer (Symfony's FailoverTransport): sends with the
    # first mailer until it fails, then with the next one alive. A failed
    # mailer is skipped for `retryAfter` seconds (60). When every mailer
    # fails, sending throws "All transports failed.". Takes the mailers out
    # of `mailers`.
    frame failover(mailers: *Array<Mailer>) ret Mailer {
        local mailer: Mailer = Mailer.compose(MAILER_FAILOVER, mailers);
        mailer.cursor = 0;
        return mailer;
    }

    # The roundrobin mailer (Symfony's RoundRobinTransport): spreads
    # messages over the mailers, starting at a random one, and skips
    # failed ones like failover.
    frame roundRobin(mailers: *Array<Mailer>) ret Mailer {
        local mailer: Mailer = Mailer.compose(MAILER_ROUNDROBIN, mailers);
        mailer.cursor = cast<int>(Entropy.below(cast<ulong>(mailer.children.len())));
        return mailer;
    }

    # One of a failover or roundrobin mailer's mailers.
    frame mailer(this: *Mailer, index: int) ret *Mailer {
        return this.children.get(index);
    }

    frame setRetryAfter(this: *Mailer, seconds: long) {
        this.retryAfter = seconds;
    }

    frame isDead(this: *Mailer, index: int) ret bool {
        return this.deadSince.get(index) != cast<long>(0);
    }

    # RoundRobinTransport::getNextTransport: the mailer at the cursor, or
    # the next alive one (reviving those dead past retryAfter); -1 when
    # all are dead. The cursor then moves past it.
    frame nextAlive(this: *Mailer) ret int {
        local count: int = this.children.len();
        local position: int = this.cursor;
        loop {
            if (!this.isDead(position)) {
                break;
            }
            if ((this.clock() - this.deadSince.get(position)) > this.retryAfter) {
                this.deadSince.set(position, cast<long>(0));
                break;
            }
            position = (position + 1) % count;
            if (position == this.cursor) {
                return -1;
            }
        }
        this.cursor = (position + 1) % count;
        return position;
    }

    # FailoverTransport::getNextTransport keeps the current mailer while
    # it is alive.
    frame nextTransport(this: *Mailer) ret int {
        if (this.transport == MAILER_FAILOVER) {
            if ((this.current < 0) || this.isDead(this.current)) {
                this.current = this.nextAlive();
            }
            return this.current;
        }
        return this.nextAlive();
    }

    frame sendThroughChildren(this: *Mailer, message: *MailMessage) {
        loop {
            local index: int = this.nextTransport();
            if (index < 0) {
                throw "All transports failed.";
            }
            try {
                this.children.get(index).send(message);
                return;
            } catch {
                this.deadSince.set(index, this.clock());
                if (this.deadSince.get(index) == cast<long>(0)) {
                    this.deadSince.set(index, cast<long>(1));
                }
            }
        }
    }

    # An SMTP mailer. `scheme` is "smtp" (STARTTLS when the server offers
    # it) or "smtps" (TLS from the start); empty credentials skip AUTH.
    frame smtp(host: string, port: int, username: string, password: string, scheme: string) ret Mailer {
        if ((host == nullptr) || (host[0] == 0) || (port < 1) || (port > 65535)) {
            throw "Invalid SMTP host or port";
        }
        local secure: bool = false;
        if ((scheme != nullptr) && (strcmp(scheme, "smtps") == 0)) {
            secure = true;
        } else if ((scheme != nullptr) && (scheme[0] != 0) && (strcmp(scheme, "smtp") != 0)) {
            throw "The mail scheme must be \"smtp\" or \"smtps\"";
        }
        local client: SmtpClient = SmtpClient.new(host, port);
        client.credentials(username, password);
        client.useImplicitTls(secure);
        local mailer: Mailer = Mailer.create(MAILER_SMTP);
        mailer.client.destroy();
        mailer.client = client;
        return mailer;
    }

    # Writes each message to `path` as a log entry, as the log mailer does.
    frame log(path: string) ret Mailer {
        if ((path == nullptr) || (path[0] == 0)) {
            throw "Missing mail log path";
        }
        local mailer: Mailer = Mailer.create(MAILER_LOG);
        mailer.logPath = String.new(path);
        return mailer;
    }

    frame array() ret Mailer {
        return Mailer.create(MAILER_ARRAY);
    }

    # The mailer config/mail.php describes: MAIL_MAILER (smtp, log, array
    # or failover, which tries smtp then log; default log), MAIL_HOST
    # (127.0.0.1), MAIL_PORT (2525), MAIL_USERNAME, MAIL_PASSWORD, MAIL_SCHEME, MAIL_EHLO_DOMAIN,
    # MAIL_LOG_PATH (storage/logs/laravel.log), MAIL_FROM_ADDRESS
    # (hello@example.com) and MAIL_FROM_NAME (APP_NAME, else "Example").
    frame fromEnvironment() ret Mailer {
        local kind: string = configTextOr("mail.default", "MAIL_MAILER", "log");
        local mailer: Mailer = Mailer.empty();
        if (strcmp(kind, "smtp") == 0) {
            mailer = Mailer.smtpFromEnvironment();
        } else if (strcmp(kind, "log") == 0) {
            mailer = Mailer.log(configTextOr("mail.mailers.log.path", "MAIL_LOG_PATH", "storage/logs/laravel.log"));
        } else if (strcmp(kind, "array") == 0) {
            mailer = Mailer.array();
        } else if (strcmp(kind, "failover") == 0) {
            # config/mail.php's failover mailer: smtp, then log.
            local mailers: Array<Mailer> = Array<Mailer>.new(2);
            mailers.push(Mailer.smtpFromEnvironment());
            mailers.push(Mailer.log(configTextOr("mail.mailers.log.path", "MAIL_LOG_PATH", "storage/logs/laravel.log")));
            mailer = Mailer.failover(&mailers);
            mailers.destroy();
        } else {
            throw "Unsupported mailer: use smtp, log, array or failover";
        }
        local name: string = configText("mail.from.name", "MAIL_FROM_NAME");
        if ((name == nullptr) || (name[0] == 0)) {
            name = configTextOr("app.name", "APP_NAME", "Example");
        }
        try {
            mailer.alwaysFrom(configTextOr("mail.from.address", "MAIL_FROM_ADDRESS", "hello@example.com"), name);
        } catch (message: string) {
            mailer.destroy();
            throw message;
        }
        return mailer;
    }

    # The smtp mailer from MAIL_HOST, MAIL_PORT, MAIL_USERNAME,
    # MAIL_PASSWORD, MAIL_SCHEME and MAIL_EHLO_DOMAIN.
    frame smtpFromEnvironment() ret Mailer {
        local port: int = 0;
        local text: string = configTextOr("mail.mailers.smtp.port", "MAIL_PORT", "2525");
        loop (local i: int = 0; text[i] != 0; i = i + 1) {
            if ((text[i] < '0') || (text[i] > '9') || (port > 65535)) {
                throw "Invalid MAIL_PORT";
            }
            port = (port * 10) + cast<int>(text[i] - '0');
        }
        local domain: string = configText("mail.mailers.smtp.local_domain", "MAIL_EHLO_DOMAIN");
        if ((domain != nullptr) && (domain[0] != 0)) {
            Mime.checkHeaderText(domain, "Invalid MAIL_EHLO_DOMAIN");
        }
        local mailer: Mailer = Mailer.smtp(configTextOr("mail.mailers.smtp.host", "MAIL_HOST", "127.0.0.1"), port, configText("mail.mailers.smtp.username", "MAIL_USERNAME"), configTextOr("mail.mailers.smtp.password", "MAIL_PASSWORD", ""), configTextOr("mail.mailers.smtp.scheme", "MAIL_SCHEME", "smtp"));
        if ((domain != nullptr) && (domain[0] != 0)) {
            mailer.client.localDomainName(domain);
        }
        return mailer;
    }

    frame destroy(this: *Mailer) {
        this.client.destroy();
        this.logPath.destroy();
        this.fromAddress.destroy();
        this.fromName.destroy();
        this.clearSent();
        this.sentMessages.destroy();
        this.queuedMessages.destroy();
        loop (local i: int = 0; i < this.children.len(); i = i + 1) {
            local child: *Mailer = this.children.get(i);
            child.destroy();
            free(cast<*void>(child));
        }
        this.children.destroy();
        this.deadSince.destroy();
    }

    frame clearSent(this: *Mailer) {
        loop (local i: int = 0; i < this.sentMessages.len(); i = i + 1) {
            local message: *MailMessage = this.sentMessages.get(i);
            message.destroy();
            free(cast<*void>(message));
        }
        this.sentMessages.clear();
        loop (local i: int = 0; i < this.queuedMessages.len(); i = i + 1) {
            local queued: *MailMessage = this.queuedMessages.get(i);
            queued.destroy();
            free(cast<*void>(queued));
        }
        this.queuedMessages.clear();
    }

    # Mail::queue(): pushes the message as a SendQueuedMailable job with
    # `options` (queue name, delay); returns the job's UUID. A faked mailer
    # records it for assertQueued instead.
    frame queue(this: *Mailer, message: *MailMessage, queue: *Queue, options: *JobOptions) ret String {
        if (this.transport == MAILER_ARRAY) {
            local copy: *MailMessage = cast<*MailMessage>(malloc(sizeof(MailMessage)));
            if (copy == nullptr) {
                throw "Out of memory";
            }
            copy[0] = message.clone();
            this.queuedMessages.push(copy);
            return String.new("");
        }
        local json: String = message.toJson();
        local owner: *String = &json;
        defer owner.destroy();
        return queue.pushRaw(QUEUED_MAIL_JOB, json.toString(), options);
    }

    # Mail::later(): queue() with a delay in seconds.
    frame later(this: *Mailer, seconds: long, message: *MailMessage, queue: *Queue) ret String {
        local options: JobOptions = JobOptions.defaults();
        options.delay = seconds;
        return this.queue(message, queue, &options);
    }

    # Registers the SendQueuedMailable handler that sends queued messages
    # with this mailer (borrowed) on `queue`'s workers.
    frame handleQueued(this: *Mailer, queue: *Queue) {
        queue.handleRaw(QUEUED_MAIL_JOB, this.sendQueued);
    }

    frame sendQueued(this: *Mailer, data: string) {
        local message: MailMessage = MailMessage.fromJson(data);
        local owner: *MailMessage = &message;
        defer owner.destroy();
        this.send(&message);
    }

    frame queuedCount(this: *Mailer, kind: string) ret int {
        local count: int = 0;
        loop (local i: int = 0; i < this.queuedMessages.len(); i = i + 1) {
            local name: string = this.queuedMessages.get(i).kind.data;
            if ((name != nullptr) && (strcmp(name, kind) == 0)) {
                count = count + 1;
            }
        }
        return count;
    }

    # Messages a faked mailer queued, oldest first.
    frame queued(this: *Mailer) ret *Array<*MailMessage> {
        return &this.queuedMessages;
    }

    frame assertQueued(this: *Mailer, kind: string) {
        if (this.queuedCount(kind) == 0) {
            this.fail("The expected [", kind, "] mailable was not queued.");
        }
    }

    frame assertQueuedTimes(this: *Mailer, kind: string, times: int) {
        local count: int = this.queuedCount(kind);
        if (count != times) {
            local suffix: StringBuilder = StringBuilder.new(64);
            suffix.append("] mailable was queued ");
            suffix.appendInt(count);
            suffix.append(" times instead of ");
            suffix.appendInt(times);
            suffix.append(" times.");
            local text: String = String.new(suffix.toString());
            suffix.destroy();
            local textOwner: *String = &text;
            defer textOwner.destroy();
            this.fail("The expected [", kind, text.data);
        }
    }

    frame assertNotQueued(this: *Mailer, kind: string) {
        if (this.queuedCount(kind) > 0) {
            this.fail("The unexpected [", kind, "] mailable was queued.");
        }
    }

    frame assertNothingQueued(this: *Mailer) {
        if (this.queuedMessages.len() == 0) {
            return;
        }
        local names: StringBuilder = StringBuilder.new(64);
        loop (local i: int = 0; i < this.queuedMessages.len(); i = i + 1) {
            if (i > 0) {
                names.append(", ");
            }
            local name: string = this.queuedMessages.get(i).kind.data;
            if (name == nullptr) {
                name = "(unnamed)";
            }
            names.append(name);
        }
        local text: String = String.new(names.toString());
        names.destroy();
        local textOwner: *String = &text;
        defer textOwner.destroy();
        this.fail("The following mailables were queued unexpectedly: ", text.data, "");
    }

    frame assertQueuedCount(this: *Mailer, count: int) {
        if (this.queuedMessages.len() != count) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("The total number of mailables queued was ");
            message.appendInt(this.queuedMessages.len());
            message.append(" instead of ");
            message.appendInt(count);
            message.append(".");
            local text: String = String.new(message.toString());
            message.destroy();
            throw text.data;
        }
    }

    # The default sender for messages without one, as mail.from.
    frame alwaysFrom(this: *Mailer, address: string, name: string) {
        if (!Mime.isValidAddress(address)) {
            throw "Invalid email address";
        }
        if (name != nullptr) {
            Mime.checkHeaderText(name, "Invalid email display name");
        }
        this.fromAddress.destroy();
        this.fromAddress = String.new(address);
        this.fromName.destroy();
        this.fromName = String.new(name);
    }

    frame useClock(this: *Mailer, clock: Func<long>()) {
        this.clock = clock;
    }

    # Switches to the array transport and forgets earlier messages, as
    # Mail::fake().
    frame fake(this: *Mailer) {
        this.transport = MAILER_ARRAY;
        this.clearSent();
    }

    # Sends `message`, filling in the default sender. Throws when the
    # message is incomplete or the transport fails.
    frame send(this: *Mailer, message: *MailMessage) {
        if (!message.mime.hasSender && (this.fromAddress.data != nullptr)) {
            message.sender(this.fromAddress.data, this.fromName.data);
        }
        message.validate();
        if (this.transport == MAILER_ARRAY) {
            local copy: *MailMessage = cast<*MailMessage>(malloc(sizeof(MailMessage)));
            if (copy == nullptr) {
                throw "Out of memory";
            }
            copy[0] = message.clone();
            this.sentMessages.push(copy);
            return;
        }
        if ((this.transport == MAILER_FAILOVER) || (this.transport == MAILER_ROUNDROBIN)) {
            this.sendThroughChildren(message);
            return;
        }
        local mime: String = message.render(this.clock());
        local owner: *String = &mime;
        defer owner.destroy();
        if (this.transport == MAILER_LOG) {
            this.writeLog(mime.data);
            return;
        }
        this.deliver(message, mime.data);
    }

    frame writeLog(this: *Mailer, mime: string) {
        local entry: StringBuilder = StringBuilder.new(cast<int>(strlen(mime)) + 64);
        local owner: *StringBuilder = &entry;
        defer owner.destroy();
        local stamp: DateTime = DateTime.fromTimestamp(this.clock());
        local formatted: string = stamp.format();
        entry.appendChar('[');
        entry.append(formatted);
        entry.append("] ");
        entry.append(Environment.name());
        entry.append(".DEBUG: ");
        free(cast<*void>(formatted));
        loop (local i: int = 0; mime[i] != 0; i = i + 1) {
            if (mime[i] != '\r') {
                entry.appendChar(mime[i]);
            }
        }
        entry.appendChar('\n');
        local path: string = this.logPath.data;
        local slash: int = -1;
        loop (local i: int = 0; path[i] != 0; i = i + 1) {
            if (path[i] == '/') {
                slash = i;
            }
        }
        if (slash > 0) {
            local folder: StringBuilder = StringBuilder.new(64);
            loop (local i: int = 0; i < slash; i = i + 1) {
                folder.appendChar(path[i]);
            }
            FS.mkdirp(folder.toString());
            folder.destroy();
        }
        if (!FS.appendFile(path, entry.toString())) {
            throw "Unable to write the mail log";
        }
    }

    # Sends the rendered message to every To, Cc and Bcc address.
    frame deliver(this: *Mailer, message: *MailMessage, mime: string) {
        local recipients: Array<string> = Array<string>.new(4);
        local owner: *Array<string> = &recipients;
        defer owner.destroy();
        local lists: Array<*Array<MimeAddress>> = Array<*Array<MimeAddress>>.new(3);
        local listsOwner: *Array<*Array<MimeAddress>> = &lists;
        defer listsOwner.destroy();
        lists.push(&message.mime.recipients);
        lists.push(&message.mime.copies);
        lists.push(&message.mime.blindCopies);
        loop (local l: int = 0; l < lists.len(); l = l + 1) {
            local list: *Array<MimeAddress> = lists.get(l);
            loop (local i: int = 0; i < list.len(); i = i + 1) {
                recipients.push(list.getRef(i).address.data);
            }
        }
        this.client.send(message.mime.origin.address.data, &recipients, mime);
    }

    # Messages the array transport kept, oldest first.
    frame sent(this: *Mailer) ret *Array<*MailMessage> {
        return &this.sentMessages;
    }

    # How many kept messages have the mailable name `kind`.
    frame sentCount(this: *Mailer, kind: string) ret int {
        local count: int = 0;
        loop (local i: int = 0; i < this.sentMessages.len(); i = i + 1) {
            local name: string = this.sentMessages.get(i).kind.data;
            if ((name != nullptr) && (strcmp(name, kind) == 0)) {
                count = count + 1;
            }
        }
        return count;
    }

    frame fail(this: *Mailer, prefix: string, kind: string, suffix: string) {
        local message: StringBuilder = StringBuilder.new(96);
        message.append(prefix);
        message.append(kind);
        message.append(suffix);
        local text: String = String.new(message.toString());
        message.destroy();
        throw text.data;
    }

    # MailFake's assertions over the array transport's messages.
    frame assertSent(this: *Mailer, kind: string) {
        if (this.sentCount(kind) == 0) {
            this.fail("The expected [", kind, "] mailable was not sent.");
        }
    }

    frame assertSentTimes(this: *Mailer, kind: string, times: int) {
        local count: int = this.sentCount(kind);
        if (count != times) {
            local suffix: StringBuilder = StringBuilder.new(64);
            suffix.append("] mailable was sent ");
            suffix.appendInt(count);
            suffix.append(" times instead of ");
            suffix.appendInt(times);
            suffix.append(" times.");
            local text: String = String.new(suffix.toString());
            suffix.destroy();
            this.fail("The expected [", kind, text.data);
        }
    }

    frame assertNotSent(this: *Mailer, kind: string) {
        if (this.sentCount(kind) > 0) {
            this.fail("The unexpected [", kind, "] mailable was sent.");
        }
    }

    frame assertNothingSent(this: *Mailer) {
        if (this.sentMessages.len() == 0) {
            return;
        }
        local names: StringBuilder = StringBuilder.new(64);
        loop (local i: int = 0; i < this.sentMessages.len(); i = i + 1) {
            if (i > 0) {
                names.append(", ");
            }
            local name: string = this.sentMessages.get(i).kind.data;
            if (name == nullptr) {
                name = "(unnamed)";
            }
            names.append(name);
        }
        local text: String = String.new(names.toString());
        names.destroy();
        this.fail("The following mailables were sent unexpectedly: ", text.data, "");
    }

    frame assertSentCount(this: *Mailer, count: int) {
        if (this.sentMessages.len() != count) {
            local message: StringBuilder = StringBuilder.new(64);
            message.append("The total number of mailables sent was ");
            message.appendInt(this.sentMessages.len());
            message.append(" instead of ");
            message.appendInt(count);
            message.append(".");
            local text: String = String.new(message.toString());
            message.destroy();
            throw text.data;
        }
    }
}
