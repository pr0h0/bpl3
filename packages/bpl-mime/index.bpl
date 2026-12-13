# MIME email messages: addresses with display names, RFC 2047 encoded
# headers, quoted-printable text and HTML bodies, multipart/alternative
# and multipart/mixed with base64 attachments, and CR/LF header-injection
# checks. render() writes the message with CRLF line endings, ready for
# SMTP's DATA command.

import [Array] from "std/array.bpl";
import [Base64] from "std/base64.bpl";
import [DateTime] from "std/date.bpl";
import [Entropy] from "std/entropy.bpl";
import [FS] from "std/fs.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, memcpy, strcmp, strlen from "std/c.bpl";

extern strncasecmp(left: string, right: string, length: ulong) ret int;

export [Mime];
export [MimeAddress];
export [MimeAttachment];
export [MimeHeader];
export [MimeMessage];

# Rejects CR and LF, which would let a value inject headers or commands.
frame mimeCheckHeaderText(text: string, what: string) {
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
frame mimeValidAddress(address: string) ret bool {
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

frame mimeIsAscii(text: string) ret bool {
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if ((cast<int>(text[i]) < 32) || (cast<int>(text[i]) > 126)) {
            return false;
        }
    }
    return true;
}

global MIME_HEX: string = "0123456789ABCDEF";

frame mimeAppendHexByte(out: *StringBuilder, value: int) {
    out.appendChar('=');
    out.appendChar(MIME_HEX[(value >> 4) & 15]);
    out.appendChar(MIME_HEX[value & 15]);
}

# RFC 2047 "Q" encoded words ("=?utf-8?Q?...?=") for non-ASCII header
# text. Each word holds at most 54 encoded characters (66 with its
# delimiters), so a header name and the first word fit in 78 columns, and a
# UTF-8 sequence is never split between words. `fold` puts each further
# word on a continuation line, as Symfony Mime does; without it words are
# separated by a space (for quoted parameters, which cannot be folded).
frame mimeAppendEncodedWords(out: *StringBuilder, text: string, fold: bool) {
    local word: int = 0;
    out.append("=?utf-8?Q?");
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        local ch: int = cast<int>(cast<u8>(text[i]));
        local plain: bool = ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '!') || (ch == '*') || (ch == '+') || (ch == '-') || (ch == '/') || (ch == ' ');
        if ((ch & 0xC0) != 0x80) {
            # The encoded width of the whole character starting here.
            local width: int = 3;
            if (plain) {
                width = 1;
            } else if ((ch & 0xE0) == 0xC0) {
                width = 6;
            } else if ((ch & 0xF0) == 0xE0) {
                width = 9;
            } else if ((ch & 0xF8) == 0xF0) {
                width = 12;
            }
            if ((word > 0) && ((word + width) > 54)) {
                if (fold) {
                    out.append("?=\r\n =?utf-8?Q?");
                } else {
                    out.append("?= =?utf-8?Q?");
                }
                word = 0;
            }
        }
        if (ch == ' ') {
            out.appendChar('_');
            word = word + 1;
        } else if (plain) {
            out.appendChar(cast<char>(ch));
            word = word + 1;
        } else {
            mimeAppendHexByte(out, ch);
            word = word + 3;
        }
    }
    out.append("?=");
}

frame mimeAppendHeaderText(out: *StringBuilder, text: string, fold: bool) {
    if (mimeIsAscii(text)) {
        out.append(text);
    } else {
        mimeAppendEncodedWords(out, text, fold);
    }
}

# Quoted-printable body encoding with CRLF lines of at most 76 characters.
frame mimeAppendQuotedPrintable(out: *StringBuilder, text: string) {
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
            mimeAppendHexByte(out, ch);
        } else {
            out.appendChar(cast<char>(ch));
        }
        column = column + width;
        i = i + 1;
    }
}

frame mimeAppendBase64Lines(out: *StringBuilder, data: *u8, length: int) {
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
struct MimeAddress {
    address: String,
    name: String,

    frame new(address: string, name: string) ret MimeAddress {
        if (!mimeValidAddress(address)) {
            throw "Invalid email address";
        }
        if (name != nullptr) {
            mimeCheckHeaderText(name, "Invalid email display name");
        }
        return MimeAddress { address: String.new(address), name: String.new(name) };
    }

    frame destroy(this: *MimeAddress) {
        this.address.destroy();
        this.name.destroy();
    }

    frame clone(this: *MimeAddress) ret MimeAddress {
        return MimeAddress { address: String.new(this.address.data), name: String.new(this.name.data) };
    }

    # `Name <address>`, quoting or encoding the name as needed.
    frame format(this: *MimeAddress, out: *StringBuilder) {
        local name: string = this.name.data;
        if ((name == nullptr) || (name[0] == 0)) {
            out.append(this.address.data);
            return;
        }
        if (!mimeIsAscii(name)) {
            mimeAppendEncodedWords(out, name, true);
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

# An attachment's bytes (owned), file name and media type.
struct MimeAttachment {
    name: String,
    mime: String,
    data: *u8,
    length: int,
}

# A custom header.
struct MimeHeader {
    name: String,
    value: String,
}

frame mimeDestroyAddresses(list: *Array<MimeAddress>) {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        list.getRef(i).destroy();
    }
    list.destroy();
}

frame mimeCloneAddresses(list: *Array<MimeAddress>) ret Array<MimeAddress> {
    local copy: Array<MimeAddress> = Array<MimeAddress>.new(list.len());
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        copy.push(list.getRef(i).clone());
    }
    return copy;
}

frame mimeListHas(list: *Array<MimeAddress>, address: string) ret bool {
    loop (local i: int = 0; i < list.len(); i = i + 1) {
        local candidate: string = list.getRef(i).address.data;
        if ((strlen(candidate) == strlen(address)) && (strncasecmp(candidate, address, strlen(address)) == 0)) {
            return true;
        }
    }
    return false;
}

# A message's envelope, bodies, attachments and custom headers. Every
# string is copied; destroy() frees them.
struct MimeMessage {
    origin: MimeAddress,
    hasSender: bool,
    recipients: Array<MimeAddress>,
    copies: Array<MimeAddress>,
    blindCopies: Array<MimeAddress>,
    replies: Array<MimeAddress>,
    title: String,
    plain: String,
    markup: String,
    attachments: Array<MimeAttachment>,
    headers: Array<MimeHeader>,

    frame new() ret MimeMessage {
        return MimeMessage { origin: MimeAddress { address: String.new(nullptr), name: String.new(nullptr) }, hasSender: false, recipients: Array<MimeAddress>.new(1), copies: Array<MimeAddress>.new(0), blindCopies: Array<MimeAddress>.new(0), replies: Array<MimeAddress>.new(0), title: String.new(nullptr), plain: String.new(nullptr), markup: String.new(nullptr), attachments: Array<MimeAttachment>.new(0), headers: Array<MimeHeader>.new(0) };
    }

    frame destroy(this: *MimeMessage) {
        this.origin.destroy();
        mimeDestroyAddresses(&this.recipients);
        mimeDestroyAddresses(&this.copies);
        mimeDestroyAddresses(&this.blindCopies);
        mimeDestroyAddresses(&this.replies);
        this.title.destroy();
        this.plain.destroy();
        this.markup.destroy();
        loop (local i: int = 0; i < this.attachments.len(); i = i + 1) {
            local attachment: *MimeAttachment = this.attachments.getRef(i);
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

    frame clone(this: *MimeMessage) ret MimeMessage {
        local copy: MimeMessage = MimeMessage.new();
        copy.origin.destroy();
        copy.origin = this.origin.clone();
        copy.hasSender = this.hasSender;
        copy.recipients.destroy();
        copy.recipients = mimeCloneAddresses(&this.recipients);
        copy.copies.destroy();
        copy.copies = mimeCloneAddresses(&this.copies);
        copy.blindCopies.destroy();
        copy.blindCopies = mimeCloneAddresses(&this.blindCopies);
        copy.replies.destroy();
        copy.replies = mimeCloneAddresses(&this.replies);
        copy.title.destroy();
        copy.title = String.new(this.title.data);
        copy.plain.destroy();
        copy.plain = String.new(this.plain.data);
        copy.markup.destroy();
        copy.markup = String.new(this.markup.data);
        loop (local i: int = 0; i < this.attachments.len(); i = i + 1) {
            local source: *MimeAttachment = this.attachments.getRef(i);
            copy.attachData(source.name.data, source.data, source.length, source.mime.data);
        }
        loop (local i: int = 0; i < this.headers.len(); i = i + 1) {
            copy.header(this.headers.getRef(i).name.data, this.headers.getRef(i).value.data);
        }
        return copy;
    }

    # The From address (`from` is reserved in BPL).
    frame sender(this: *MimeMessage, address: string, name: string) ret *MimeMessage {
        local parsed: MimeAddress = MimeAddress.new(address, name);
        this.origin.destroy();
        this.origin = parsed;
        this.hasSender = true;
        return this;
    }

    # Adds a To address (`to` is reserved in BPL).
    frame recipient(this: *MimeMessage, address: string, name: string) ret *MimeMessage {
        this.recipients.push(MimeAddress.new(address, name));
        return this;
    }

    frame cc(this: *MimeMessage, address: string, name: string) ret *MimeMessage {
        this.copies.push(MimeAddress.new(address, name));
        return this;
    }

    frame bcc(this: *MimeMessage, address: string, name: string) ret *MimeMessage {
        this.blindCopies.push(MimeAddress.new(address, name));
        return this;
    }

    frame replyTo(this: *MimeMessage, address: string, name: string) ret *MimeMessage {
        this.replies.push(MimeAddress.new(address, name));
        return this;
    }

    frame subject(this: *MimeMessage, text: string) ret *MimeMessage {
        mimeCheckHeaderText(text, "Invalid email subject");
        this.title.destroy();
        this.title = String.new(text);
        return this;
    }

    # The plain-text body.
    frame text(this: *MimeMessage, body: string) ret *MimeMessage {
        this.plain.destroy();
        this.plain = String.new(body);
        return this;
    }

    # The HTML body.
    frame html(this: *MimeMessage, body: string) ret *MimeMessage {
        this.markup.destroy();
        this.markup = String.new(body);
        return this;
    }

    # Attaches a copy of `length` bytes; `mime` defaults to
    # application/octet-stream.
    frame attachData(this: *MimeMessage, name: string, data: *u8, length: int, mime: string) ret *MimeMessage {
        mimeCheckHeaderText(name, "Invalid attachment name");
        local mediaType: string = mime;
        if (mediaType == nullptr) {
            mediaType = "application/octet-stream";
        }
        mimeCheckHeaderText(mediaType, "Invalid attachment type");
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
        this.attachments.push(MimeAttachment { name: String.new(name), mime: String.new(mediaType), data: copy, length: length });
        return this;
    }

    # Attaches a file; `name` defaults to the file's base name.
    frame attach(this: *MimeMessage, path: string, name: string, mime: string) ret *MimeMessage {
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

    # Adds a custom header. Names are 1 to 76 characters without ":" or
    # spaces; CR and LF are rejected in names and values.
    frame header(this: *MimeMessage, name: string, value: string) ret *MimeMessage {
        mimeCheckHeaderText(name, "Invalid email header");
        mimeCheckHeaderText(value, "Invalid email header");
        if ((name[0] == 0) || (strlen(name) > 76)) {
            throw "Invalid email header";
        }
        loop (local i: int = 0; name[i] != 0; i = i + 1) {
            if ((name[i] == ':') || (name[i] == ' ')) {
                throw "Invalid email header";
            }
        }
        this.headers.push(MimeHeader { name: String.new(name), value: String.new(value) });
        return this;
    }

    # Whether any To, Cc or Bcc address is set.
    frame hasRecipients(this: *MimeMessage) ret bool {
        return (this.recipients.len() + this.copies.len() + this.blindCopies.len()) > 0;
    }

    frame hasTo(this: *MimeMessage, address: string) ret bool {
        return mimeListHas(&this.recipients, address);
    }

    frame hasCc(this: *MimeMessage, address: string) ret bool {
        return mimeListHas(&this.copies, address);
    }

    frame hasBcc(this: *MimeMessage, address: string) ret bool {
        return mimeListHas(&this.blindCopies, address);
    }

    frame hasReplyTo(this: *MimeMessage, address: string) ret bool {
        return mimeListHas(&this.replies, address);
    }

    frame hasFrom(this: *MimeMessage, address: string) ret bool {
        return this.hasSender && (strcmp(this.origin.address.data, address) == 0);
    }

    frame hasSubject(this: *MimeMessage, text: string) ret bool {
        return (this.title.data != nullptr) && (strcmp(this.title.data, text) == 0);
    }

    frame hasAttachment(this: *MimeMessage, name: string) ret bool {
        loop (local i: int = 0; i < this.attachments.len(); i = i + 1) {
            if (strcmp(this.attachments.getRef(i).name.data, name) == 0) {
                return true;
            }
        }
        return false;
    }

    frame getSubject(this: *MimeMessage) ret string {
        return this.title.data;
    }

    frame getText(this: *MimeMessage) ret string {
        return this.plain.data;
    }

    frame getHtml(this: *MimeMessage) ret string {
        return this.markup.data;
    }

    # Symfony Mailer's checks before sending: a body or attachment, a
    # recipient and a From address.
    frame validate(this: *MimeMessage) {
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

    frame appendAddressHeader(this: *MimeMessage, out: *StringBuilder, name: string, list: *Array<MimeAddress>) {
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

    frame appendTextPart(this: *MimeMessage, out: *StringBuilder, mediaType: string, body: string) {
        out.append("Content-Type: ");
        out.append(mediaType);
        out.append("; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n");
        mimeAppendQuotedPrintable(out, body);
        out.append("\r\n");
    }

    frame appendBody(this: *MimeMessage, out: *StringBuilder) {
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
    frame render(this: *MimeMessage, now: long) ret String {
        this.validate();
        local out: StringBuilder = StringBuilder.new(1024);
        local owner: *StringBuilder = &out;
        defer owner.destroy();
        local single: Array<MimeAddress> = Array<MimeAddress>.new(1);
        single.push(this.origin.clone());
        this.appendAddressHeader(&out, "From", &single);
        mimeDestroyAddresses(&single);
        this.appendAddressHeader(&out, "Reply-To", &this.replies);
        this.appendAddressHeader(&out, "To", &this.recipients);
        this.appendAddressHeader(&out, "Cc", &this.copies);
        if (this.title.data != nullptr) {
            out.append("Subject: ");
            mimeAppendHeaderText(&out, this.title.data, true);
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
            mimeAppendHeaderText(&out, this.headers.getRef(i).value.data, true);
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
                local attachment: *MimeAttachment = this.attachments.getRef(i);
                out.append("--");
                out.append(boundary);
                out.append("\r\nContent-Type: ");
                out.append(attachment.mime.data);
                out.append("; name=\"");
                mimeAppendHeaderText(&out, attachment.name.data, false);
                out.append("\"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename=\"");
                mimeAppendHeaderText(&out, attachment.name.data, false);
                out.append("\"\r\n\r\n");
                mimeAppendBase64Lines(&out, attachment.data, attachment.length);
            }
            out.append("--");
            out.append(boundary);
            out.append("--\r\n");
            free(cast<*void>(boundary));
        }
        return String.new(out.toString());
    }
}

# The encoders MimeMessage uses, for building other MIME text.
struct Mime {
    # Throws `what` when `text` is null or holds CR or LF.
    frame checkHeaderText(text: string, what: string) {
        mimeCheckHeaderText(text, what);
    }

    # A minimal addr-spec check: one "@" with text on both sides and no
    # whitespace, controls, angle brackets, quotes, commas, parentheses,
    # semicolons or backslashes.
    frame isValidAddress(address: string) ret bool {
        return mimeValidAddress(address);
    }

    # Header text as is when it is printable ASCII, else as folded RFC 2047
    # encoded words.
    frame appendHeaderText(out: *StringBuilder, text: string) {
        mimeAppendHeaderText(out, text, true);
    }

    # RFC 2047 "Q" encoded words ("=?utf-8?Q?...?="), at most 66
    # characters each, folded onto continuation lines and never splitting a
    # UTF-8 sequence.
    frame appendEncodedWords(out: *StringBuilder, text: string) {
        mimeAppendEncodedWords(out, text, true);
    }

    # Quoted-printable with CRLF line endings and lines of at most 76
    # characters.
    frame appendQuotedPrintable(out: *StringBuilder, text: string) {
        mimeAppendQuotedPrintable(out, text);
    }

    # Base64 in CRLF-terminated lines of 76 characters.
    frame appendBase64Lines(out: *StringBuilder, data: *u8, length: int) {
        mimeAppendBase64Lines(out, data, length);
    }
}
