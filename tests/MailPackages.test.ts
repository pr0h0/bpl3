import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;
const hasPython =
  spawnSync("python3", ["--version"], { timeout: 10_000 }).status === 0;

const MIME_PROGRAM = String.raw`import [MimeMessage], [Mime] from "bpl-mime";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf from "std/c.bpl";

frame attempt(label: string, message: *MimeMessage, step: int) {
    try {
        if (step == 0) {
            message.subject("Hi\r\nBcc: evil@example.com");
        } else if (step == 1) {
            message.recipient("not an address", nullptr);
        } else if (step == 2) {
            message.header("X Bad", "value");
        } else {
            message.validate();
        }
        printf("%s: accepted\n", label);
    } catch (error: string) {
        printf("%s: %s\n", label, error);
    }
}

frame main() ret int {
    local message: MimeMessage = MimeMessage.new();
    attempt("subject", &message, 0);
    attempt("address", &message, 1);
    attempt("header", &message, 2);
    attempt("empty", &message, 3);
    local bytes: u8[5] = [0, 1, 2, 255, 10];
    message.sender("ana@example.com", "Ana Šimić").recipient("bob@example.com", "Bob \"The Builder\", Jr.").cc("cy@example.com", nullptr).replyTo("help@example.com", "Help Desk");
    message.subject("Grüße aus Zürich — a subject long enough to need more than one encoded word");
    message.text("Total = 5 €\nA line that is long enough that quoted-printable has to wrap it with a soft line break somewhere.\nTrailing space \n.starts with a dot");
    message.html("<p>Hello <b>Bob</b></p>");
    message.attachData("data.bin", &bytes[0], 5, nullptr).header("X-Mailer-Test", "yes");
    local rendered: String = message.render(1704067200);
    printf("%s", rendered.data);
    rendered.destroy();
    local out: StringBuilder = StringBuilder.new(64);
    Mime.appendHeaderText(&out, "plain");
    out.append(" | ");
    Mime.appendHeaderText(&out, "naïve");
    printf("@@ %s %d %d\n", out.toString(), cast<int>(Mime.isValidAddress("a@b")), cast<int>(Mime.isValidAddress("a b@c")));
    out.destroy();
    message.destroy();
    return 0;
}
`;

// Reads the MIME from stdin with Python's email package and prints what a
// mail client would show, as JSON.
const PARSE = `
import base64, email, json, sys
from email import policy
raw = sys.stdin.buffer.read()
msg = email.message_from_bytes(raw, policy=policy.default)
out = {
  "subject": str(msg["subject"]),
  "from": str(msg["from"]),
  "to": [(a.display_name, a.addr_spec) for a in msg["to"].addresses],
  "cc": str(msg["cc"]),
  "replyTo": str(msg["reply-to"]),
  "custom": str(msg["x-mailer-test"]),
  "date": str(msg["date"]),
  "type": msg.get_content_type(),
  "text": msg.get_body(("plain",)).get_content(),
  "html": msg.get_body(("html",)).get_content(),
  "attachments": [(p.get_filename(), p.get_content_type(), base64.b64encode(p.get_content()).decode()) for p in msg.iter_attachments()],
  "longest": max(len(l) for l in raw.split(b"\\r\\n")),
  "bareLf": raw.replace(b"\\r\\n", b"").count(b"\\n"),
}
print(json.dumps(out))
`;

function build(source: string): { exe: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "bpl-mail-packages-"));
  const exe = buildNative(source, dir, ["--clang-flag=-fsanitize=address"]);
  return { exe, dir };
}

test.skipIf(skip || !hasPython)(
  "bpl-mime messages parse back with Python's email package",
  () => {
    const { exe, dir } = build(MIME_PROGRAM);
    try {
      const result = spawnSync(exe, [], {
        timeout: 60_000,
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
      });
      expect(result.stderr.toString()).toBe("");
      expect(result.status).toBe(0);
      const stdout = result.stdout.toString("utf8");
      const lines = stdout.split("\n");
      expect(lines.slice(0, 4)).toEqual([
        "subject: Invalid email subject",
        "address: Invalid email address",
        "header: Invalid email header",
        "empty: A message must have a text or an HTML part or attachments.",
      ]);
      expect(lines.at(-2)).toBe("@@ plain | =?utf-8?Q?na=C3=AFve?= 1 0");
      const mime = lines.slice(4, -2).join("\n");
      const parsed = spawnSync("python3", ["-I", "-c", PARSE], {
        input: mime,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(parsed.stderr).toBe("");
      const shown = JSON.parse(parsed.stdout);
      expect(shown).toEqual({
        subject:
          "Grüße aus Zürich — a subject long enough to need more than one encoded word",
        from: "Ana Šimić <ana@example.com>",
        to: [['Bob "The Builder", Jr.', "bob@example.com"]],
        cc: "cy@example.com",
        replyTo: "Help Desk <help@example.com>",
        custom: "yes",
        date: "Mon, 01 Jan 2024 00:00:00 +0000",
        type: "multipart/mixed",
        text: "Total = 5 €\r\nA line that is long enough that quoted-printable has to wrap it with a soft line break somewhere.\r\nTrailing space \r\n.starts with a dot",
        html: "<p>Hello <b>Bob</b></p>",
        attachments: [
          [
            "data.bin",
            "application/octet-stream",
            Buffer.from([0, 1, 2, 255, 10]).toString("base64"),
          ],
        ],
        longest: shown.longest,
        bareLf: 0,
      });
      expect(shown.longest).toBeLessThanOrEqual(78);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
);

const SMTP_PROGRAM = String.raw`import [SmtpClient] from "bpl-smtp";
import [Array] from "std/array.bpl";
import printf from "std/c.bpl";

extern atoi(text: string) ret int;

frame main(_argc: int, argv: *string) ret int {
    local client: SmtpClient = SmtpClient.new("127.0.0.1", atoi(argv[1]));
    client.credentials("user", "secret").localDomainName("app.test");
    local recipients: Array<string> = Array<string>.new(2);
    recipients.push("bob@example.com");
    recipients.push(argv[2]);
    try {
        client.send("ana@example.com", &recipients, "Subject: Hi\r\n\r\n.leading dot\r\nbody");
        printf("sent\n");
    } catch (error: string) {
        printf("error: %s\n", error);
    }
    try {
        client.send("evil@example.com>\r\nRSET", &recipients, "x");
    } catch (error: string) {
        printf("error: %s\n", error);
    }
    recipients.destroy();
    client.destroy();
    return 0;
}
`;

interface Smtp {
  port: number;
  transcript: string[];
  data: string[];
  close: () => void;
}

async function startSmtp(): Promise<Smtp> {
  const transcript: string[] = [];
  const data: string[] = [];
  const server = createServer((socket: Socket) => {
    let buffer = "";
    let inData = false;
    let body = "";
    socket.write("220 smtp.test ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            data.push(body);
            body = "";
            socket.write("250 2.0.0 Ok\r\n");
          } else {
            body += line + "\r\n";
          }
          continue;
        }
        transcript.push(line);
        if (line.startsWith("EHLO")) {
          socket.write(
            "250-smtp.test\r\n250-AUTH LOGIN PLAIN\r\n250 8BITMIME\r\n",
          );
        } else if (line.startsWith("AUTH PLAIN")) {
          socket.write("235 2.7.0 Ok\r\n");
        } else if (line.startsWith("MAIL FROM")) {
          socket.write("250 2.1.0 Ok\r\n");
        } else if (line.startsWith("RCPT TO")) {
          socket.write(
            line.includes("nobody")
              ? "550 5.1.1 Recipient rejected\r\n"
              : "250 2.1.5 Ok\r\n",
          );
        } else if (line === "DATA") {
          inData = true;
          socket.write("354 Go ahead\r\n");
        } else if (line === "QUIT") {
          socket.end("221 2.0.0 Bye\r\n");
        } else {
          socket.write("502 5.5.2 Error\r\n");
        }
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { port, transcript, data, close: () => server.close() };
}

function runAsync(exe: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0" },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk.toString()));
    child.stderr.on("data", (chunk) => (err += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 && err === ""
        ? resolve(out)
        : reject(new Error(`exit ${code}: ${err}`)),
    );
  });
}

test.skipIf(skip)(
  "bpl-smtp authenticates, dot-stuffs and reports Symfony's errors",
  async () => {
    const { exe, dir } = build(SMTP_PROGRAM);
    const smtp = await startSmtp();
    try {
      expect(await runAsync(exe, [String(smtp.port), "cy@example.com"])).toBe(
        "sent\nerror: Invalid SMTP sender\n",
      );
      const plain = Buffer.from("\0user\0secret").toString("base64");
      expect(smtp.transcript).toEqual([
        "EHLO app.test",
        `AUTH PLAIN ${plain}`,
        "MAIL FROM:<ana@example.com>",
        "RCPT TO:<bob@example.com>",
        "RCPT TO:<cy@example.com>",
        "DATA",
        "QUIT",
      ]);
      expect(smtp.data).toEqual([
        "Subject: Hi\r\n\r\n..leading dot\r\nbody\r\n",
      ]);
      smtp.transcript.length = 0;
      expect(
        await runAsync(exe, [String(smtp.port), "nobody@example.com"]),
      ).toBe(
        'error: Expected response code "250/251" but got code "550", with message "550 5.1.1 Recipient rejected".\nerror: Invalid SMTP sender\n',
      );
    } finally {
      smtp.close();
      rmSync(dir, { force: true, recursive: true });
    }
  },
);
