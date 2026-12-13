# bpl-mime

MIME email messages for BPL. A message has addresses with display names,
RFC 2047 encoded headers, quoted-printable text and HTML bodies,
`multipart/alternative` and `multipart/mixed` parts, and base64
attachments. Every header value is checked for CR/LF injection. The
package has no native dependencies. Send the rendered text with
[bpl-smtp](../bpl-smtp/README.md).

```bpl
import [MimeMessage] from "bpl-mime";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame main() ret int {
    local message: MimeMessage = MimeMessage.new();
    message.sender("ana@example.com", "Ana Šimić").recipient("bob@example.com", nullptr);
    message.subject("Grüße").text("Hello Bob").html("<p>Hello <b>Bob</b></p>");
    local mime: String = message.render(1704067200);
    printf("%s", mime.data);
    mime.destroy();
    message.destroy();
    return 0;
}
```

## Building a message

`MimeMessage.new()` starts an empty message, and `destroy()` frees it.
Every string is copied, and every setter returns the message so calls
chain.

- **Addresses.** `sender(address, name)` sets From (`from` is reserved in
  BPL). `recipient`, `cc`, `bcc` and `replyTo` add addresses. A name may be
  `nullptr`.
  - An address needs exactly one `@` with text on both sides, and no
    whitespace, controls, `<>`, quotes, commas, parentheses, semicolons or
    backslashes. Anything else throws "Invalid email address".
  - A display name with CR or LF throws "Invalid email display name".
- **Subject and bodies.** `subject(text)` sets the subject; CR or LF throws
  "Invalid email subject". `text(body)` and `html(body)` set the bodies.
- **Attachments.**
  - `attachData(name, data, length, mime)` copies `length` bytes; `mime`
    defaults to `application/octet-stream`.
  - `attach(path, name, mime)` reads a file, and `name` defaults to the
    file's base name.
- **Custom headers.** `header(name, value)` adds one. Names have 1 to 76
  characters and no `:` or spaces.
- **Queries.**
  - `hasTo`, `hasCc`, `hasBcc` and `hasReplyTo` compare addresses ignoring
    case. `hasFrom`, `hasSubject` and `hasAttachment` also check the
    message.
  - `hasRecipients()` is true when any To, Cc or Bcc address is set.
  - `getSubject`, `getText` and `getHtml` return the stored text, or null.

## Rendering

`render(now)` runs `validate()` and returns the message text. The caller
destroys the result.

- `validate()` applies Symfony Mailer's checks. A message needs a body or
  an attachment, a To, Cc or Bcc address, and a From address.
- The output has CRLF line endings. Bcc addresses are left out of the
  headers.
- `Date` comes from `now` (UTC), and `Message-ID` is random at the sender's
  domain.
- One body is a single `text/plain` or `text/html` part. Both bodies form a
  `multipart/alternative`. Attachments wrap the body in a
  `multipart/mixed`.
- Bodies are quoted-printable in UTF-8, with lines of at most 76
  characters.
- Header text outside printable ASCII becomes RFC 2047 "Q" encoded words.
  Each word is at most 66 characters, never splits a UTF-8 sequence, and
  further words fold onto continuation lines. Attachment file names use
  the same words, joined by spaces, because a quoted parameter cannot be
  folded.
- Display names with special characters are quoted and escaped.

## Encoders

`Mime` exposes the encoders for building other MIME text:

- `Mime.appendHeaderText(&builder, text)`
- `Mime.appendEncodedWords(&builder, text)`
- `Mime.appendQuotedPrintable(&builder, text)`
- `Mime.appendBase64Lines(&builder, data, length)`
- `Mime.checkHeaderText(text, error)` throws `error` when the text is null
  or holds CR or LF.
- `Mime.isValidAddress(address)` applies the address check above.

`MimeAddress.new(address, name)` and `address.format(&builder)` write
`Name <address>`.
