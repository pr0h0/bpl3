# An SMTP client: EHLO (falling back to HELO), STARTTLS when offered or
# implicit TLS (smtps), AUTH PLAIN or LOGIN, MAIL FROM, RCPT TO and a
# dot-stuffed DATA, with Symfony Mailer's error messages. Messages are
# sent as given, so build them with CRLF line endings (bpl-mime's
# MimeMessage.render() does).

import [TlsContext], [TlsConnection] from "bpl-tls";
import connect, gethostbyname, [hostent], [sockaddr_in] from "bpl-http-client/src/libc.bpl";
import [Array] from "std/array.bpl";
import [Base64] from "std/base64.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import free, malloc, memcpy, memset, strlen from "std/c.bpl";

extern socket(domain: int, kind: int, protocol: int) ret int;
extern close(fd: int) ret int;
extern send(fd: int, data: string, length: ulong, flags: int) ret long;
extern recv(fd: int, data: string, length: ulong, flags: int) ret long;
extern __errno_location() ret *int;
extern strncasecmp(left: string, right: string, length: ulong) ret int;

export [SmtpClient];

frame smtpPort(value: int) ret ushort {
    local port: ushort = cast<ushort>(value);
    return ((port & 0xFF) << cast<ushort>(8)) | ((port & 0xFF00) >> cast<ushort>(8));
}

# Rejects CR and LF, which would let a value inject commands.
frame smtpCheckLine(text: string, what: string) {
    if (text == nullptr) {
        throw what;
    }
    loop (local i: int = 0; text[i] != 0; i = i + 1) {
        if ((text[i] == '\r') || (text[i] == '\n')) {
            throw what;
        }
    }
}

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
        local server: *hostent = gethostbyname(host);
        if ((server == nullptr) || (server.h_addrtype != 2) || (server.h_length != 4)) {
            throw "Connection could not be established with host: DNS resolution failed";
        }
        local fd: int = socket(2, 1, 0);
        if (fd < 0) {
            throw "Connection could not be established with host: socket creation failed";
        }
        local address: sockaddr_in;
        memset(cast<*void>(&address), 0, sizeof<sockaddr_in>());
        address.sin_family = 2;
        address.sin_port = smtpPort(port);
        memcpy(cast<*void>(&address.sin_addr), cast<*void>(server.h_addr_list[0]), 4);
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
    local encoded: string = Base64.encodeString(text);
    local result: String = String.new(encoded);
    free(cast<*void>(encoded));
    return result;
}

# Connection settings and the last reply error. Strings are copied;
# destroy() frees them.
struct SmtpClient {
    host: String,
    port: int,
    username: String,
    password: String,
    implicitTls: bool,
    timeout: int,
    localDomain: String,
    # The message of the last SMTP reply error, which the thrown string
    # points to until the next error or destroy().
    lastError: String,

    # A client for `host` and `port` (1 to 65535), announcing itself as
    # "localhost" with a 30-second deadline per message.
    frame new(host: string, port: int) ret SmtpClient {
        if ((host == nullptr) || (host[0] == 0) || (port < 1) || (port > 65535)) {
            throw "Invalid SMTP host or port";
        }
        smtpCheckLine(host, "Invalid SMTP host or port");
        local client: SmtpClient = SmtpClient.empty();
        client.host = String.new(host);
        client.port = port;
        return client;
    }

    # A client with no host, for a placeholder; send() throws.
    frame empty() ret SmtpClient {
        return SmtpClient { host: String.new(nullptr), port: 0, username: String.new(nullptr), password: String.new(nullptr), implicitTls: false, timeout: 30, localDomain: String.new("localhost"), lastError: String.new(nullptr) };
    }

    frame destroy(this: *SmtpClient) {
        this.host.destroy();
        this.username.destroy();
        this.password.destroy();
        this.localDomain.destroy();
        this.lastError.destroy();
    }

    # Authenticates after EHLO when `username` is not null or empty; a
    # null password is sent as "".
    frame credentials(this: *SmtpClient, username: string, password: string) ret *SmtpClient {
        this.username.destroy();
        this.password.destroy();
        if ((username == nullptr) || (username[0] == 0)) {
            this.username = String.new(nullptr);
            this.password = String.new(nullptr);
            return this;
        }
        this.username = String.new(username);
        this.password = String.new(password);
        return this;
    }

    # TLS from the first byte (smtps, usually port 465) instead of
    # STARTTLS.
    frame useImplicitTls(this: *SmtpClient, enabled: bool) ret *SmtpClient {
        this.implicitTls = enabled;
        return this;
    }

    # The name sent with EHLO/HELO.
    frame localDomainName(this: *SmtpClient, domain: string) ret *SmtpClient {
        smtpCheckLine(domain, "Invalid SMTP local domain");
        if (domain[0] == 0) {
            throw "Invalid SMTP local domain";
        }
        this.localDomain.destroy();
        this.localDomain = String.new(domain);
        return this;
    }

    # Seconds allowed for the whole conversation.
    frame timeoutSeconds(this: *SmtpClient, seconds: int) ret *SmtpClient {
        if (seconds < 1) {
            throw "Invalid SMTP timeout";
        }
        this.timeout = seconds;
        return this;
    }

    # Sends `data` (a message with CRLF line endings) from `sender` to every
    # address in `recipients`. Lines starting with "." are dot-stuffed.
    # Throws on connection, TLS and reply errors; a reply error reads
    # 'Expected response code "250" but got code "550", with message
    # "...".'
    frame send(this: *SmtpClient, sender: string, recipients: *Array<string>, data: string) {
        if (this.host.data == nullptr) {
            throw "Invalid SMTP host or port";
        }
        smtpCheckLine(sender, "Invalid SMTP sender");
        if ((recipients == nullptr) || (recipients.len() == 0)) {
            throw "An SMTP message needs at least one recipient";
        }
        loop (local i: int = 0; i < recipients.len(); i = i + 1) {
            smtpCheckLine(recipients.get(i), "Invalid SMTP recipient");
        }
        if (data == nullptr) {
            throw "Invalid SMTP message";
        }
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
        line.append(sender);
        line.appendChar('>');
        connection.command(line.toString(), 250, 0, &reply);
        loop (local i: int = 0; i < recipients.len(); i = i + 1) {
            line.clear();
            line.append("RCPT TO:<");
            line.append(recipients.get(i));
            line.appendChar('>');
            connection.command(line.toString(), 250, 251, &reply);
        }
        connection.command("DATA", 354, 0, &reply);
        local body: StringBuilder = StringBuilder.new(cast<int>(strlen(data)) + 16);
        local bodyOwner: *StringBuilder = &body;
        defer bodyOwner.destroy();
        local lineStart: bool = true;
        loop (local i: int = 0; data[i] != 0; i = i + 1) {
            if (lineStart && (data[i] == '.')) {
                body.appendChar('.');
            }
            body.appendChar(data[i]);
            lineStart = data[i] == '\n';
        }
        if (!lineStart) {
            body.append("\r\n");
        }
        body.append(".\r\n");
        connection.write(body.toString(), cast<long>(body.len()));
        connection.command(nullptr, 250, 0, &reply);
        connection.command("QUIT", 221, 0, &reply);
    }

    # AUTH PLAIN when advertised (or when no mechanism is), else AUTH LOGIN.
    frame authenticate(this: *SmtpClient, connection: *SmtpConnection, capabilities: string) {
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
}
