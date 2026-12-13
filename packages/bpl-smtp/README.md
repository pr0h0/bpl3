# bpl-smtp

An SMTP client for BPL, following Symfony Mailer's SMTP transport. It
sends `EHLO` and falls back to `HELO`. It upgrades with `STARTTLS` when the
server offers it, or uses implicit TLS (smtps). It authenticates with
`AUTH PLAIN` or `AUTH LOGIN`, then sends `MAIL FROM`, `RCPT TO` and a
dot-stuffed `DATA`. TLS comes from [bpl-tls](../bpl-tls/README.md) (OpenSSL
3, loaded on use). Messages are sent as given; build them with
[bpl-mime](../bpl-mime/README.md).

```bpl
import [SmtpClient] from "bpl-smtp";
import [Array] from "std/array.bpl";
import printf from "std/c.bpl";

frame main() ret int {
    local client: SmtpClient = SmtpClient.new("127.0.0.1", 2525);
    client.credentials("user", "secret").localDomainName("app.example.com");
    local recipients: Array<string> = Array<string>.new(1);
    recipients.push("bob@example.com");
    try {
        client.send("ana@example.com", &recipients, "Subject: Hi\r\n\r\nHello\r\n");
    } catch (error: string) {
        printf("not sent: %s\n", error);
    }
    recipients.destroy();
    client.destroy();
    return 0;
}
```

## Settings

`SmtpClient.new(host, port)` takes a host and a port from 1 to 65535.
Anything else throws "Invalid SMTP host or port". `destroy()` frees the
client.

- `credentials(username, password)` turns on authentication after EHLO.
  A null or empty username turns it off, and a null password is sent as
  "".
  - `AUTH PLAIN` is used when the server lists it or lists no mechanism.
    Otherwise `AUTH LOGIN` is used.
- `useImplicitTls(true)` starts TLS before the greeting, for smtps on port 465. Otherwise STARTTLS is used when EHLO offers it.
- `localDomainName(domain)` sets the EHLO/HELO name, which defaults to
  "localhost".
- `timeoutSeconds(seconds)` sets the deadline for the whole conversation,
  which defaults to 30 seconds.

## Sending

`send(sender, &recipients, data)` delivers `data` to every address in
`recipients`.

- `data` should have CRLF line endings. Lines starting with "." are
  dot-stuffed, and a final CRLF is added when missing.
- The sender and recipients are checked for CR/LF, which would inject
  commands. A bad sender throws "Invalid SMTP sender", and a bad recipient
  throws "Invalid SMTP recipient".
- Connection, TLS and timeout failures throw messages such as "Connection
  could not be established with host".
- An unexpected reply throws Symfony's text, for example: `Expected response
code "250/251" but got code "550", with message "550 5.1.1 Recipient
rejected".`
- The client keeps that last error message (`lastError`). The thrown string
  stays valid until the next error or `destroy()`.

Host names are resolved with `gethostbyname` (IPv4). The socket
declarations are shared with bpl-http-client, so both packages link into
one program.
