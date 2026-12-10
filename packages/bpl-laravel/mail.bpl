import [TlsContext], [TlsConnection] from "bpl-tls";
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
import free, malloc, memcpy, memset, strcmp, strlen, strncmp from "std/c.bpl";

extern socket(domain: int, kind: int, protocol: int) ret int;
extern connect(fd: int, address: *MailSocketAddress, length: uint) ret int;
extern close(fd: int) ret int;
extern send(fd: int, data: string, length: ulong, flags: int) ret long;
extern recv(fd: int, data: string, length: ulong, flags: int) ret long;
extern gethostbyname(name: string) ret *MailHostEntry;
extern __errno_location() ret *int;
extern time(ptr: *long) ret long;
extern strncasecmp(left: string, right: string, length: ulong) ret int;

export [MailAddress];
export [MailMessage];
export [Mailer];

struct MailSocketAddress {
    family: short,
    port: ushort,
    address: uint,
    zero: ulong,
}

struct MailHostEntry {
    name: string,
    aliases: **char,
    addressType: int,
    length: int,
    addresses: **char,
}

frame mailPort(value: int) ret ushort {
    local port: ushort = cast<ushort>(value);
    return ((port & 0xFF) << cast<ushort>(8)) | ((port & 0xFF00) >> cast<ushort>(8));
}

# Rejects CR and LF, which would let a value inject headers or commands.
frame checkHeaderText(text: string, what: string) {
    if (text == nullptr) {
        throw what;
    }
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if ((text[i] == '\r') || (text[i] == '\n')) {
            throw what;
        }
    }
}

# A minimal addr-spec check: one '@' with text on both sides and no
# spaces, angle brackets, quotes or control characters.
frame validAddress(address: string) ret bool {
    if ((address == nullptr) || (address[0] == 0)) {
        return false;
    }
    local at: int = -1;
    loop (local i: int = 0; address[i] != 0; i = i + 1) {
        local ch: char = address[i];
        if ((cast<int>(ch) >= 0) && (cast<int>(ch) <= 32)) {
            return false;
        }
        if ((ch == '<') || (ch == '>') || (ch == '"') || (ch == ',') || (ch == '(') || (ch == ')') || (ch == ';') || (ch == '\\')) {
            return false;
        }
        if (ch == '@') {
            if (at >= 0) {
                return false;
            }
            at = i;
        }
    }
    return (at > 0) && (address[at + 1] != 0);
}

frame isAscii(text: string) ret bool {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if ((cast<int>(text[i]) < 32) || (cast<int>(text[i]) > 126)) {
            return false;
        }
    }
    return true;
}

global MAIL_HEX: string = "0123456789ABCDEF";

frame appendHexByte(out: *StringBuilder, value: int) {
    out.appendChar('=');
    out.appendChar(MAIL_HEX[(value >> 4) & 15]);
    out.appendChar(MAIL_HEX[value & 15]);
}

# RFC 2047 encoded words ("=?utf-8?Q?...?=") for non-ASCII header text,
# split so each word stays within 75 characters.
frame appendEncodedWords(out: *StringBuilder, text: string) {
    local word: int = 0;
    out.append("=?utf-8?Q?");
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: int = cast<int>(cast<u8>(text[i]));
        # Keep UTF-8 sequences in one word: start a new word only before a
        # leading byte.
        if ((word >= 60) && ((ch & 0xC0) != 0x80)) {
            out.append("?= =?utf-8?Q?");
            word = 0;
        }
        local plain: bool = ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '!') || (ch == '*') || (ch == '+') || (ch == '-') || (ch == '/');
        if (ch == ' ') {
            out.appendChar('_');
            word = word + 1;
        } else if (plain) {
            out.appendChar(cast<char>(ch));
            word = word + 1;
        } else {
            appendHexByte(out, ch);
            word = word + 3;
        }
    }
    out.append("?=");
}

frame appendHeaderText(out: *StringBuilder, text: string) {
    if (isAscii(text)) {
        out.append(text);
    } else {
        appendEncodedWords(out, text);
    }
}

# Quoted-printable body encoding with CRLF lines of at most 76 characters.
frame appendQuotedPrintable(out: *StringBuilder, text: string) {
    local column: int = 0;
    local i: int = 0;
    loop (text[i] != 0) {
        local ch: int = cast<int>(cast<u8>(text[i]));
        if ((ch == '\r') && (text[i + 1] == '\n')) {
            i = i + 1;
            continue;
        }
        if (ch == '\n') {
            out.append("\r\n");
            column = 0;
            i = i + 1;
            continue;
        }
        local atLineEnd: bool = (text[i + 1] == 0) || (text[i + 1] == '\n') || (text[i + 1] == '\r');
        local encode: bool = (ch == '=') || (ch < 32) || (ch > 126);
        if (((ch == ' ') || (ch == '\t')) && atLineEnd) {
            encode = true;
        }
        local width: int = 1;
        if (encode) {
            width = 3;
        }
        if ((column + width) > 75) {
            out.append("=\r\n");
            column = 0;
        }
        if (encode) {
            appendHexByte(out, ch);
        } else {
            out.appendChar(cast<char>(ch));
        }
        column = column + width;
        i = i + 1;
    }
}

frame appendBase64Lines(out: *StringBuilder, data: *u8, length: int) {
    local encoded: string = Base64.encode(data, length);
    local total: int = cast<int>(strlen(encoded));
    loop (local i: int = 0; i < total; i = i + 76) {
        local end: int = i + 76;
        if (end > total) {
            end = total;
        }
        loop (local k: int = i; k < end; k = k + 1) {
            out.appendChar(encoded[k]);
        }
        out.append("\r\n");
    }
    free(cast<*void>(encoded));
}

# An address with an optional display name.
struct MailAddress {
    address: String,
    name: String,

    frame new(address: string, name: string) ret MailAddress {
        if (!validAddress(address)) {
            throw "Invalid email address";
        }
        if (name != nullptr) {
            checkHeaderText(name, "Invalid email display name");
        }
        return MailAddress { address: String.new(address), name: String.new(name) };
    }

    frame destroy(this: *MailAddress) {
        this.address.destroy();
        this.name.destroy();
    }

    frame clone(this: *MailAddress) ret MailAddress {
        return MailAddress { address: String.new(this.address.data), name: String.new(this.name.data) };
    }

    # `Name <address>`, quoting or encoding the name as needed.
    frame format(this: *MailAddress, out: *StringBuilder) {
        local name: string = this.name.data;
        if ((name == nullptr) || (name[0] == 0)) {
            out.append(this.address.data);
            return;
        }
        if (!isAscii(name)) {
            appendEncodedWords(out, name);
        } else {
            local special: bool = false;
            loop (local i: int = 0; name[i] != 0; i = i + 1) {
                local ch: char = name[i];
                if ((ch == '(') || (ch == ')') || (ch == '<') || (ch == '>') || (ch == '[') || (ch == ']') || (ch == ':') || (ch == ';') || (ch == '@') || (ch == '\\') || (ch == ',') || (ch == '.') || (ch == '"')) {
                    special = true;
                }
            }
            if (special) {
                out.appendChar('"');
                loop (local i: int = 0; name[i] != 0; i = i + 1) {
                    if ((name[i] == '"') || (name[i] == '\\')) {
                        out.appendChar('\\');
                    }
                    out.appendChar(name[i]);
                }
                out.appendChar('"');
            } else {
                out.append(name);
            }
        }
        out.append(" <");
        out.append(this.address.data);
        out.appendChar('>');
    }
}

struct MailAttachment {
    name: String,
    mime: String,
    data: *u8,
    length: int,
}

struct MailHeader {
    name: String,
    value: String,
}

frame destroyAddresses(list: *Array<MailAddress>) {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        list.getRef(i).destroy();
    }
    list.destroy();
}

frame cloneAddresses(list: *Array<MailAddress>) ret Array<MailAddress> {
    local copy: Array<MailAddress> = Array<MailAddress>.new(list.len());
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        copy.push(list.getRef(i).clone());
    }
    return copy;
}

frame listHas(list: *Array<MailAddress>, address: string) ret bool {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        local candidate: string = list.getRef(i).address.data;
        if ((strlen(candidate) == strlen(address)) && (strncasecmp(candidate, address, strlen(address)) == 0)) {
            return true;
        }
    }
    return false;
}

# An email, as a Laravel Mailable's envelope, content and attachments.
# Every string is copied. `mailable` names the kind of mail for the array
# mailer's assertions, as a Mailable class name does.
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

frame wireAddresses(list: *Array<MailAddress>) ret Array<WireAddress> {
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

struct MailMessage {
    kind: String,
    origin: MailAddress,
    hasSender: bool,
    recipients: Array<MailAddress>,
    copies: Array<MailAddress>,
    blindCopies: Array<MailAddress>,
    replies: Array<MailAddress>,
    title: String,
    plain: String,
    markup: String,
    attachments: Array<MailAttachment>,
    headers: Array<MailHeader>,

    frame new() ret MailMessage {
        return MailMessage { kind: String.new(nullptr), origin: MailAddress { address: String.new(nullptr), name: String.new(nullptr) }, hasSender: false, recipients: Array<MailAddress>.new(1), copies: Array<MailAddress>.new(0), blindCopies: Array<MailAddress>.new(0), replies: Array<MailAddress>.new(0), title: String.new(nullptr), plain: String.new(nullptr), markup: String.new(nullptr), attachments: Array<MailAttachment>.new(0), headers: Array<MailHeader>.new(0) };
    }

    frame destroy(this: *MailMessage) {
        this.kind.destroy();
        this.origin.destroy();
        destroyAddresses(&this.recipients);
        destroyAddresses(&this.copies);
        destroyAddresses(&this.blindCopies);
        destroyAddresses(&this.replies);
        this.title.destroy();
        this.plain.destroy();
        this.markup.destroy();
        loop (local i: int = 0; i < this.attachments.len(); i = i + 1) {
            local attachment: *MailAttachment = this.attachments.getRef(i);
            attachment.name.destroy();
            attachment.mime.destroy();
            free(cast<*void>(attachment.data));
        }
        this.attachments.destroy();
        loop (local i: int = 0; i < this.headers.len(); i = i + 1) {
            this.headers.getRef(i).name.destroy();
            this.headers.getRef(i).value.destroy();
        }
        this.headers.destroy();
    }

    frame clone(this: *MailMessage) ret MailMessage {
        local copy: MailMessage = MailMessage.new();
        copy.kind = String.new(this.kind.data);
        copy.origin.destroy();
        copy.origin = this.origin.clone();
        copy.hasSender = this.hasSender;
        copy.recipients.destroy();
        copy.recipients = cloneAddresses(&this.recipients);
        copy.copies.destroy();
        copy.copies = cloneAddresses(&this.copies);
        copy.blindCopies.destroy();
        copy.blindCopies = cloneAddresses(&this.blindCopies);
        copy.replies.destroy();
        copy.replies = cloneAddresses(&this.replies);
        copy.title.destroy();
        copy.title = String.new(this.title.data);
        copy.plain.destroy();
        copy.plain = String.new(this.plain.data);
        copy.markup.destroy();
        copy.markup = String.new(this.markup.data);
        loop (local i: int = 0; i < this.attachments.len(); i = i + 1) {
            local source: *MailAttachment = this.attachments.getRef(i);
            copy.attachData(source.name.data, source.data, source.length, source.mime.data);
        }
        loop (local i: int = 0; i < this.headers.len(); i = i + 1) {
            copy.header(this.headers.getRef(i).name.data, this.headers.getRef(i).value.data);
        }
        return copy;
    }

    # The message as JSON, for a queued job; attachments are Base64.
    frame toJson(this: *MailMessage) ret String {
        local contents: Array<string> = Array<string>.new(this.attachments.len() + 1);
        local wire: WireMessage = WireMessage { mailable: orEmpty(this.kind.data), hasMailable: this.kind.data != nullptr, sender: WireAddress { address: orEmpty(this.origin.address.data), name: orEmpty(this.origin.name.data) }, hasSender: this.hasSender, recipients: wireAddresses(&this.recipients), cc: wireAddresses(&this.copies), bcc: wireAddresses(&this.blindCopies), replyTo: wireAddresses(&this.replies), subject: orEmpty(this.title.data), hasSubject: this.title.data != nullptr, text: orEmpty(this.plain.data), hasText: this.plain.data != nullptr, html: orEmpty(this.markup.data), hasHtml: this.markup.data != nullptr, attachments: Array<WireAttachment>.new(this.attachments.len() + 1), headers: Array<WireHeader>.new(this.headers.len() + 1) };
        loop (local i: int = 0; i < this.attachments.len(); i = i + 1) {
            local attachment: *MailAttachment = this.attachments.getRef(i);
            local encoded: string = Base64.encode(attachment.data, attachment.length);
            contents.push(encoded);
            wire.attachments.push(WireAttachment { name: attachment.name.data, mime: attachment.mime.data, content: encoded });
        }
        loop (local i: int = 0; i < this.headers.len(); i = i + 1) {
            wire.headers.push(WireHeader { name: this.headers.getRef(i).name.data, value: this.headers.getRef(i).value.data });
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

    # The From address; `from` is reserved in BPL.
    frame sender(this: *MailMessage, address: string, name: string) ret *MailMessage {
        local parsed: MailAddress = MailAddress.new(address, name);
        this.origin.destroy();
        this.origin = parsed;
        this.hasSender = true;
        return this;
    }

    # Adds a To address; `to` is reserved in BPL.
    frame recipient(this: *MailMessage, address: string, name: string) ret *MailMessage {
        this.recipients.push(MailAddress.new(address, name));
        return this;
    }

    frame cc(this: *MailMessage, address: string, name: string) ret *MailMessage {
        this.copies.push(MailAddress.new(address, name));
        return this;
    }

    frame bcc(this: *MailMessage, address: string, name: string) ret *MailMessage {
        this.blindCopies.push(MailAddress.new(address, name));
        return this;
    }

    frame replyTo(this: *MailMessage, address: string, name: string) ret *MailMessage {
        this.replies.push(MailAddress.new(address, name));
        return this;
    }

    frame subject(this: *MailMessage, text: string) ret *MailMessage {
        checkHeaderText(text, "Invalid email subject");
        this.title.destroy();
        this.title = String.new(text);
        return this;
    }

    # The plain-text body, as a Mailable's text view.
    frame text(this: *MailMessage, body: string) ret *MailMessage {
        this.plain.destroy();
        this.plain = String.new(body);
        return this;
    }

    # The HTML body, such as a rendered Blade view.
    frame html(this: *MailMessage, body: string) ret *MailMessage {
        this.markup.destroy();
        this.markup = String.new(body);
        return this;
    }

    # Attaches `length` bytes, as Attachment::fromData().
    frame attachData(this: *MailMessage, name: string, data: *u8, length: int, mime: string) ret *MailMessage {
        checkHeaderText(name, "Invalid attachment name");
        local mediaType: string = mime;
        if (mediaType == nullptr) {
            mediaType = "application/octet-stream";
        }
        checkHeaderText(mediaType, "Invalid attachment type");
        if ((length < 0) || ((length > 0) && (data == nullptr))) {
            throw "Invalid attachment data";
        }
        local copy: *u8 = cast<*u8>(malloc(cast<long>(length) + 1));
        if (copy == nullptr) {
            throw "Out of memory";
        }
        if (length > 0) {
            memcpy(cast<*void>(copy), cast<*void>(data), cast<long>(length));
        }
        this.attachments.push(MailAttachment { name: String.new(name), mime: String.new(mediaType), data: copy, length: length });
        return this;
    }

    # Attaches a file, as Attachment::fromPath(); `name` defaults to the
    # file's base name.
    frame attach(this: *MailMessage, path: string, name: string, mime: string) ret *MailMessage {
        if ((path == nullptr) || !FS.exists(path)) {
            throw "Attachment file not found";
        }
        local contents: Array<u8> = FS.readBytes(path);
        local label: string = name;
        if (label == nullptr) {
            label = path;
            loop (local i: int = 0; path[i] != 0; i = i + 1) {
                if (path[i] == '/') {
                    label = &path[i + 1];
                }
            }
        }
        try {
            this.attachData(label, contents.data, contents.len(), mime);
        } catch (message: string) {
            contents.destroy();
            throw message;
        }
        contents.destroy();
        return this;
    }

    # Adds a custom header, as a Mailable's headers().
    frame header(this: *MailMessage, name: string, value: string) ret *MailMessage {
        checkHeaderText(name, "Invalid email header");
        checkHeaderText(value, "Invalid email header");
        if ((name[0] == 0) || (strlen(name) > 76)) {
            throw "Invalid email header";
        }
        loop (local i: int = 0; name[i] != 0; i = i + 1) {
            if ((name[i] == ':') || (name[i] == ' ')) {
                throw "Invalid email header";
            }
        }
        this.headers.push(MailHeader { name: String.new(name), value: String.new(value) });
        return this;
    }

    # Whether any To, Cc or Bcc address is set.
    frame hasRecipients(this: *MailMessage) ret bool {
        return (this.recipients.len() + this.copies.len() + this.blindCopies.len()) > 0;
    }

    frame hasTo(this: *MailMessage, address: string) ret bool {
        return listHas(&this.recipients, address);
    }

    frame hasCc(this: *MailMessage, address: string) ret bool {
        return listHas(&this.copies, address);
    }

    frame hasBcc(this: *MailMessage, address: string) ret bool {
        return listHas(&this.blindCopies, address);
    }

    frame hasReplyTo(this: *MailMessage, address: string) ret bool {
        return listHas(&this.replies, address);
    }

    frame hasFrom(this: *MailMessage, address: string) ret bool {
        return this.hasSender && (strcmp(this.origin.address.data, address) == 0);
    }

    frame hasSubject(this: *MailMessage, text: string) ret bool {
        return (this.title.data != nullptr) && (strcmp(this.title.data, text) == 0);
    }

    frame hasAttachment(this: *MailMessage, name: string) ret bool {
        loop (local i: int = 0; i < this.attachments.len(); i = i + 1) {
            if (strcmp(this.attachments.getRef(i).name.data, name) == 0) {
                return true;
            }
        }
        return false;
    }

    frame getSubject(this: *MailMessage) ret string {
        return this.title.data;
    }

    frame getText(this: *MailMessage) ret string {
        return this.plain.data;
    }

    frame getHtml(this: *MailMessage) ret string {
        return this.markup.data;
    }

    # Symfony Mailer's checks before sending.
    frame validate(this: *MailMessage) {
        if ((this.plain.data == nullptr) && (this.markup.data == nullptr) && (this.attachments.len() == 0)) {
            throw "A message must have a text or an HTML part or attachments.";
        }
        if ((this.recipients.len() + this.copies.len() + this.blindCopies.len()) == 0) {
            throw "An email must have a \"To\", \"Cc\", or \"Bcc\" header.";
        }
        if (!this.hasSender) {
            throw "An email must have a \"From\" or a \"Sender\" header.";
        }
    }

    frame appendAddressHeader(this: *MailMessage, out: *StringBuilder, name: string, list: *Array<MailAddress>) {
        if (list.len() == 0) {
            return;
        }
        out.append(name);
        out.append(": ");
        loop (local i: int = 0; i < list.len(); i = i + 1) {
            if (i > 0) {
                out.append(",\r\n ");
            }
            list.getRef(i).format(out);
        }
        out.append("\r\n");
    }

    frame appendTextPart(this: *MailMessage, out: *StringBuilder, mediaType: string, body: string) {
        out.append("Content-Type: ");
        out.append(mediaType);
        out.append("; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n");
        appendQuotedPrintable(out, body);
        out.append("\r\n");
    }

    frame appendBody(this: *MailMessage, out: *StringBuilder) {
        local hasText: bool = this.plain.data != nullptr;
        local hasHtml: bool = this.markup.data != nullptr;
        if (hasText && hasHtml) {
            local boundary: string = Entropy.hexToken(12);
            out.append("Content-Type: multipart/alternative; boundary=");
            out.append(boundary);
            out.append("\r\n\r\n--");
            out.append(boundary);
            out.append("\r\n");
            this.appendTextPart(out, "text/plain", this.plain.data);
            out.append("--");
            out.append(boundary);
            out.append("\r\n");
            this.appendTextPart(out, "text/html", this.markup.data);
            out.append("--");
            out.append(boundary);
            out.append("--\r\n");
            free(cast<*void>(boundary));
        } else if (hasHtml) {
            this.appendTextPart(out, "text/html", this.markup.data);
        } else if (hasText) {
            this.appendTextPart(out, "text/plain", this.plain.data);
        }
    }

    # The message as MIME with CRLF line endings, including its Message-ID
    # and Date. The caller destroys the String.
    frame render(this: *MailMessage, now: long) ret String {
        this.validate();
        local out: StringBuilder = StringBuilder.new(1024);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        local single: Array<MailAddress> = Array<MailAddress>.new(1);
        single.push(this.origin.clone());
        this.appendAddressHeader(&out, "From", &single);
        destroyAddresses(&single);
        this.appendAddressHeader(&out, "Reply-To", &this.replies);
        this.appendAddressHeader(&out, "To", &this.recipients);
        this.appendAddressHeader(&out, "Cc", &this.copies);
        if (this.title.data != nullptr) {
            out.append("Subject: ");
            appendHeaderText(&out, this.title.data);
            out.append("\r\n");
        }
        local stamp: DateTime = DateTime.fromTimestamp(now);
        local date: String = stamp.formatPattern("%a, %d %b %Y %T +0000");
        out.append("Date: ");
        out.append(date.data);
        out.append("\r\n");
        date.destroy();
        local id: string = Entropy.hexToken(16);
        out.append("Message-ID: <");
        out.append(id);
        local domain: string = this.origin.address.data;
        loop (local i: int = 0; this.origin.address.data[i] != 0; i = i + 1) {
            if (this.origin.address.data[i] == '@') {
                domain = &this.origin.address.data[i];
            }
        }
        out.append(domain);
        out.append(">\r\n");
        free(cast<*void>(id));
        loop (local i: int = 0; i < this.headers.len(); i = i + 1) {
            out.append(this.headers.getRef(i).name.data);
            out.append(": ");
            appendHeaderText(&out, this.headers.getRef(i).value.data);
            out.append("\r\n");
        }
        out.append("MIME-Version: 1.0\r\n");
        if (this.attachments.len() == 0) {
            this.appendBody(&out);
        } else {
            local boundary: string = Entropy.hexToken(12);
            out.append("Content-Type: multipart/mixed; boundary=");
            out.append(boundary);
            out.append("\r\n\r\n");
            if ((this.plain.data != nullptr) || (this.markup.data != nullptr)) {
                out.append("--");
                out.append(boundary);
                out.append("\r\n");
                this.appendBody(&out);
            }
            loop (local i: int = 0; i < this.attachments.len(); i = i + 1) {
                local attachment: *MailAttachment = this.attachments.getRef(i);
                out.append("--");
                out.append(boundary);
                out.append("\r\nContent-Type: ");
                out.append(attachment.mime.data);
                out.append("; name=\"");
                appendHeaderText(&out, attachment.name.data);
                out.append("\"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename=\"");
                appendHeaderText(&out, attachment.name.data);
                out.append("\"\r\n\r\n");
                appendBase64Lines(&out, attachment.data, attachment.length);
            }
            out.append("--");
            out.append(boundary);
            out.append("--\r\n");
            free(cast<*void>(boundary));
        }
        return String.new(out.toString());
    }
}

# ---------------------------------------------------------------------------
# SMTP
# ---------------------------------------------------------------------------

# A line-oriented SMTP connection, optionally upgraded to TLS.
struct SmtpConnection {
    fd: int,
    context: TlsContext,
    tls: TlsConnection,
    pending: StringBuilder,
    deadline: long,
    transcript: *StringBuilder,
    # Where a reply error's message is kept (the mailer's lastError), so
    # the thrown string is owned like a literal; null throws a new copy.
    failure: *String,

    frame open(host: string, port: int, timeout: int) ret SmtpConnection {
        local server: *MailHostEntry = gethostbyname(host);
        if ((server == nullptr) || (server.addressType != 2) || (server.length != 4)) {
            throw "Connection could not be established with host: DNS resolution failed";
        }
        local fd: int = socket(2, 1, 0);
        if (fd < 0) {
            throw "Connection could not be established with host: socket creation failed";
        }
        local address: MailSocketAddress;
        memset(cast<*void>(&address), 0, sizeof<MailSocketAddress>());
        address.family = 2;
        address.port = mailPort(port);
        memcpy(cast<*void>(&address.address), cast<*void>(server.addresses[0]), 4);
        if (connect(fd, &address, 16) < 0) {
            close(fd);
            throw "Connection could not be established with host";
        }
        local connection: SmtpConnection = SmtpConnection { fd: fd, context: TlsContext.empty(), tls: TlsConnection.empty(), pending: StringBuilder.new(256), deadline: TlsConnection.deadline(cast<long>(timeout)), transcript: nullptr, failure: nullptr };
        connection.tls.fd = fd;
        return connection;
    }

    frame close(this: *SmtpConnection) {
        if (this.tls.ssl != nullptr) {
            this.tls.shutdown(this.deadline);
        }
        this.tls.destroy();
        this.context.destroy();
        this.pending.destroy();
        if (this.fd >= 0) {
            close(this.fd);
            this.fd = -1;
        }
    }

    frame startTls(this: *SmtpConnection, host: string) {
        this.context.initialize(false, nullptr, nullptr, nullptr);
        if (!this.tls.open(&this.context, this.fd, host, this.deadline)) {
            throw "Unable to connect with STARTTLS: TLS handshake failed";
        }
    }

    frame write(this: *SmtpConnection, data: string, length: long) {
        if (this.tls.ssl != nullptr) {
            if (!this.tls.writeAll(data, length, this.deadline)) {
                throw "Unable to write bytes on the wire";
            }
            return;
        }
        local used: long = 0;
        loop (used < length) {
            if (!this.tls.wait(4, this.deadline)) {
                throw "Connection to the SMTP server timed out";
            }
            local n: long = send(this.fd, data + used, cast<ulong>(length - used), 16384);
            if ((n < 0) && (__errno_location()[0] == 4)) {
                continue;
            }
            if (n <= 0) {
                throw "Unable to write bytes on the wire";
            }
            used = used + n;
        }
    }

    # Reads one line without its CRLF into `line`.
    frame readLine(this: *SmtpConnection, line: *StringBuilder) {
        local chunk: char[512];
        loop {
            local text: string = this.pending.toString();
            loop (local i: int = 0; i < this.pending.len(); i = i + 1) {
                if (text[i] == '\n') {
                    line.clear();
                    local end: int = i;
                    if ((end > 0) && (text[end - 1] == '\r')) {
                        end = end - 1;
                    }
                    loop (local k: int = 0; k < end; k = k + 1) {
                        line.appendChar(text[k]);
                    }
                    local rest: StringBuilder = StringBuilder.new(256);
                    loop (local k: int = i + 1; k < this.pending.len(); k = k + 1) {
                        rest.appendChar(text[k]);
                    }
                    this.pending.destroy();
                    this.pending = rest;
                    return;
                }
            }
            if (this.pending.len() > 65536) {
                throw "SMTP response line is too long";
            }
            local n: long = 0;
            if (this.tls.ssl != nullptr) {
                n = this.tls.read(&chunk[0], 511, this.deadline);
            } else {
                if (!this.tls.wait(1, this.deadline)) {
                    throw "Connection to the SMTP server timed out";
                }
                n = recv(this.fd, &chunk[0], 511, 0);
                if ((n < 0) && (__errno_location()[0] == 4)) {
                    continue;
                }
            }
            if (n <= 0) {
                throw "Connection to the SMTP server was lost";
            }
            loop (local k: long = 0; k < n; k = k + 1) {
                this.pending.appendChar(chunk[k]);
            }
        }
    }

    # Reads a possibly multi-line reply into `reply` and returns its code.
    frame reply(this: *SmtpConnection, reply: *StringBuilder) ret int {
        local line: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &line;
        defer owner.destroy();
        reply.clear();
        loop {
            this.readLine(&line);
            local text: string = line.toString();
            if ((line.len() < 3) || (text[0] < '0') || (text[0] > '9') || (text[1] < '0') || (text[1] > '9') || (text[2] < '0') || (text[2] > '9')) {
                throw "Invalid SMTP response";
            }
            if (reply.len() > 0) {
                reply.append("\r\n");
            }
            reply.append(text);
            if ((line.len() == 3) || (text[3] != '-')) {
                return (cast<int>(text[0] - '0') * 100) + (cast<int>(text[1] - '0') * 10) + cast<int>(text[2] - '0');
            }
        }
        return 0;
    }

    # Sends `command` (CRLF is added) and checks the reply code against
    # `expected` (and `alternate` when positive), throwing Symfony's
    # "Expected response code ..." message otherwise.
    frame command(this: *SmtpConnection, command: string, expected: int, alternate: int, reply: *StringBuilder) {
        if (command != nullptr) {
            this.write(command, cast<long>(strlen(command)));
            this.write("\r\n", 2);
        }
        local code: int = this.reply(reply);
        if ((code == expected) || ((alternate > 0) && (code == alternate))) {
            return;
        }
        local message: StringBuilder = StringBuilder.new(128);
        message.append("Expected response code \"");
        message.appendInt(expected);
        if (alternate > 0) {
            message.append("/");
            message.appendInt(alternate);
        }
        message.append("\" but got code \"");
        message.appendInt(code);
        message.append("\", with message \"");
        message.append(reply.toString());
        message.append("\".");
        local text: String = String.new(message.toString());
        message.destroy();
        if (this.failure != nullptr) {
            this.failure.destroy();
            this.failure[0] = text;
            throw this.failure.data;
        }
        throw text.data;
    }
}

frame replyHasLine(reply: string, keyword: string) ret bool {
    local length: ulong = strlen(keyword);
    local i: int = 0;
    loop (reply[i] != 0) {
        # Each line is "250-KEYWORD ..." or "250 KEYWORD ...".
        if ((strlen(&reply[i]) > (4 + length)) || (strlen(&reply[i]) == (4 + length))) {
            if ((strncasecmp(&reply[i + 4], keyword, length) == 0) && ((reply[i + 4 + cast<int>(length)] == 0) || (reply[i + 4 + cast<int>(length)] == ' ') || (reply[i + 4 + cast<int>(length)] == '\r') || (reply[i + 4 + cast<int>(length)] == '='))) {
                return true;
            }
        }
        loop ((reply[i] != 0) && (reply[i] != '\n')) {
            i = i + 1;
        }
        if (reply[i] == '\n') {
            i = i + 1;
        }
    }
    return false;
}

# Whether the EHLO reply's AUTH line lists `mechanism`.
frame authAllows(reply: string, mechanism: string) ret bool {
    local length: ulong = strlen(mechanism);
    local i: int = 0;
    loop (reply[i] != 0) {
        if ((strncasecmp(&reply[i + 4], "AUTH", 4) == 0) && ((reply[i + 8] == ' ') || (reply[i + 8] == '='))) {
            local k: int = i + 9;
            loop ((reply[k] != 0) && (reply[k] != '\r') && (reply[k] != '\n')) {
                local start: int = k;
                loop ((reply[k] != 0) && (reply[k] != ' ') && (reply[k] != '\r') && (reply[k] != '\n')) {
                    k = k + 1;
                }
                if ((cast<ulong>(k - start) == length) && (strncasecmp(&reply[start], mechanism, length) == 0)) {
                    return true;
                }
                loop (reply[k] == ' ') {
                    k = k + 1;
                }
            }
        }
        loop ((reply[i] != 0) && (reply[i] != '\n')) {
            i = i + 1;
        }
        if (reply[i] == '\n') {
            i = i + 1;
        }
    }
    return false;
}

frame base64Text(text: string) ret String {
    local encoded: string = Base64.encode(cast<*u8>(text), cast<int>(strlen(text)));
    local result: String = String.new(encoded);
    free(cast<*void>(encoded));
    return result;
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
    host: String,
    port: int,
    username: String,
    password: String,
    implicitTls: bool,
    timeout: int,
    localDomain: String,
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
    # The message of the last SMTP reply error, which the thrown string
    # points to until the next error or destroy().
    lastError: String,

    # A placeholder that owns no memory; overwrite it without destroying.
    frame empty() ret Mailer {
        local mailer: Mailer;
        memset(cast<*void>(&mailer), 0, sizeof<Mailer>());
        return mailer;
    }

    frame create(transport: int) ret Mailer {
        return Mailer { transport: transport, host: String.new(nullptr), port: 0, username: String.new(nullptr), password: String.new(nullptr), implicitTls: false, timeout: 30, localDomain: String.new("localhost"), logPath: String.new(nullptr), fromAddress: String.new(nullptr), fromName: String.new(nullptr), sentMessages: Array<*MailMessage>.new(0), clock: mailSystemClock, queuedMessages: Array<*MailMessage>.new(0), children: Array<*Mailer>.new(0), deadSince: Array<long>.new(0), cursor: -1, current: -1, retryAfter: MAIL_RETRY_AFTER, lastError: String.new(nullptr) };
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
        local mailer: Mailer = Mailer.create(MAILER_SMTP);
        mailer.host = String.new(host);
        mailer.port = port;
        if ((username != nullptr) && (username[0] != 0)) {
            mailer.username = String.new(username);
            mailer.password = String.new(password);
        }
        mailer.implicitTls = secure;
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
            checkHeaderText(domain, "Invalid MAIL_EHLO_DOMAIN");
        }
        local mailer: Mailer = Mailer.smtp(configTextOr("mail.mailers.smtp.host", "MAIL_HOST", "127.0.0.1"), port, configText("mail.mailers.smtp.username", "MAIL_USERNAME"), configTextOr("mail.mailers.smtp.password", "MAIL_PASSWORD", ""), configTextOr("mail.mailers.smtp.scheme", "MAIL_SCHEME", "smtp"));
        if ((domain != nullptr) && (domain[0] != 0)) {
            mailer.localDomain.destroy();
            mailer.localDomain = String.new(domain);
        }
        return mailer;
    }

    frame destroy(this: *Mailer) {
        this.host.destroy();
        this.username.destroy();
        this.password.destroy();
        this.localDomain.destroy();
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
        this.lastError.destroy();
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
        if (!validAddress(address)) {
            throw "Invalid email address";
        }
        if (name != nullptr) {
            checkHeaderText(name, "Invalid email display name");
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
        if (!message.hasSender && (this.fromAddress.data != nullptr)) {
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

    frame deliver(this: *Mailer, message: *MailMessage, mime: string) {
        local connection: SmtpConnection = SmtpConnection.open(this.host.data, this.port, this.timeout);
        connection.failure = &this.lastError;
        local owner: *SmtpConnection = &connection;
        defer owner.close();
        local reply: StringBuilder = StringBuilder.new(256);
        local replyOwner: *StringBuilder = &reply;
        defer replyOwner.destroy();
        local line: StringBuilder = StringBuilder.new(128);
        local lineOwner: *StringBuilder = &line;
        defer lineOwner.destroy();
        if (this.implicitTls) {
            connection.startTls(this.host.data);
        }
        connection.command(nullptr, 220, 0, &reply);
        line.append("EHLO ");
        line.append(this.localDomain.data);
        local extended: bool = true;
        try {
            connection.command(line.toString(), 250, 0, &reply);
        } catch {
            # As Symfony, fall back to HELO, which advertises no extensions.
            extended = false;
            line.clear();
            line.append("HELO ");
            line.append(this.localDomain.data);
            connection.command(line.toString(), 250, 0, &reply);
            reply.clear();
        }
        if (extended && !this.implicitTls && replyHasLine(reply.toString(), "STARTTLS")) {
            connection.command("STARTTLS", 220, 0, &reply);
            connection.startTls(this.host.data);
            connection.command(line.toString(), 250, 0, &reply);
        }
        if (extended && (this.username.data != nullptr)) {
            this.authenticate(&connection, reply.toString());
        }
        line.clear();
        line.append("MAIL FROM:<");
        line.append(message.origin.address.data);
        line.appendChar('>');
        connection.command(line.toString(), 250, 0, &reply);
        local lists: Array<*Array<MailAddress>> = Array<*Array<MailAddress>>.new(3);
        local listsOwner: *Array<*Array<MailAddress>> = &lists;
        defer listsOwner.destroy();
        lists.push(&message.recipients);
        lists.push(&message.copies);
        lists.push(&message.blindCopies);
        loop (local l: int = 0; l < lists.len(); l = l + 1) {
            local list: *Array<MailAddress> = lists.get(l);
            loop (local i: int = 0; i < list.len(); i = i + 1) {
                line.clear();
                line.append("RCPT TO:<");
                line.append(list.getRef(i).address.data);
                line.appendChar('>');
                connection.command(line.toString(), 250, 251, &reply);
            }
        }
        connection.command("DATA", 354, 0, &reply);
        # Dot-stuff lines that start with '.'.
        local data: StringBuilder = StringBuilder.new(cast<int>(strlen(mime)) + 16);
        local dataOwner: *StringBuilder = &data;
        defer dataOwner.destroy();
        local lineStart: bool = true;
        loop (local i: int = 0; mime[i] != 0; i = i + 1) {
            if (lineStart && (mime[i] == '.')) {
                data.appendChar('.');
            }
            data.appendChar(mime[i]);
            lineStart = mime[i] == '\n';
        }
        data.append(".\r\n");
        connection.write(data.toString(), cast<long>(data.len()));
        connection.command(nullptr, 250, 0, &reply);
        connection.command("QUIT", 221, 0, &reply);
    }

    frame authenticate(this: *Mailer, connection: *SmtpConnection, capabilities: string) {
        local reply: StringBuilder = StringBuilder.new(128);
        local owner: *StringBuilder = &reply;
        defer owner.destroy();
        local command: StringBuilder = StringBuilder.new(128);
        local commandOwner: *StringBuilder = &command;
        defer commandOwner.destroy();
        if (authAllows(capabilities, "PLAIN") || !authAllows(capabilities, "LOGIN")) {
            local user: string = this.username.data;
            local secret: string = this.password.data;
            if (secret == nullptr) {
                secret = "";
            }
            local userLength: int = cast<int>(strlen(user));
            local secretLength: int = cast<int>(strlen(secret));
            local credentials: *u8 = cast<*u8>(malloc(cast<long>(userLength + secretLength + 3)));
            if (credentials == nullptr) {
                throw "Out of memory";
            }
            credentials[0] = cast<u8>(0);
            memcpy(cast<*void>(&credentials[1]), cast<*void>(user), cast<long>(userLength));
            credentials[userLength + 1] = cast<u8>(0);
            memcpy(cast<*void>(&credentials[userLength + 2]), cast<*void>(secret), cast<long>(secretLength));
            local encoded: string = Base64.encode(credentials, userLength + secretLength + 2);
            memset(cast<*void>(credentials), 0, cast<long>(userLength + secretLength + 2));
            free(cast<*void>(credentials));
            command.append("AUTH PLAIN ");
            command.append(encoded);
            free(cast<*void>(encoded));
            connection.command(command.toString(), 235, 0, &reply);
            return;
        }
        connection.command("AUTH LOGIN", 334, 0, &reply);
        local user: String = base64Text(this.username.data);
        connection.command(user.data, 334, 0, &reply);
        user.destroy();
        local secret: string = this.password.data;
        if (secret == nullptr) {
            secret = "";
        }
        local password: String = base64Text(secret);
        try {
            connection.command(password.data, 235, 0, &reply);
        } catch (message: string) {
            password.destroy();
            throw message;
        }
        password.destroy();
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
