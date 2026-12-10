import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

const source = String.raw`import [Mailer], [MailMessage] from "bpl-laravel/mail";
import [String] from "std/string.bpl";
import atoi, printf, strcmp from "std/c.bpl";

frame fixedClock() ret long {
    return 1700000000;
}

frame welcome(message: *MailMessage) {
    message.mailable("Welcome").recipient("taylor@example.com", "Taylor Otwell").cc("abigail@example.com", nullptr).bcc("audit@example.com", nullptr).replyTo("support@example.com", "Support").subject("Welcome aboard").text("Hello Taylor,\n.leading dot\nBye").html("<p>Hello Taylor</p>");
    local data: string = "report";
    message.attachData("report.txt", cast<*u8>(data), 6, "text/plain");
}

frame trySend(mailer: *Mailer, message: *MailMessage) {
    try {
        mailer.send(message);
        printf("sent\n");
    } catch (error: string) {
        printf("error: %s\n", error);
    }
}

frame expectError(label: string, mailer: *Mailer, message: *MailMessage) {
    try {
        mailer.send(message);
        printf("%s: no error\n", label);
    } catch (error: string) {
        printf("%s: %s\n", label, error);
    }
}

frame check(label: string, run: Lambda<void>()) {
    try {
        run();
        printf("%s: ok\n", label);
    } catch (error: string) {
        printf("%s: %s\n", label, error);
    }
}

frame main(argc: int, argv: *string) ret int {
    if (argc < 2) {
        return 2;
    }
    local mode: string = argv[1];
    if (strcmp(mode, "smtp") == 0) {
        local mailer: Mailer = Mailer.smtp("127.0.0.1", atoi(argv[2]), argv[3], argv[4], "smtp");
        mailer.alwaysFrom("hello@example.com", "Example App");
        mailer.useClock(fixedClock);
        local message: MailMessage = MailMessage.new();
        welcome(&message);
        trySend(&mailer, &message);
        message.destroy();
        mailer.destroy();
        return 0;
    }
    if (strcmp(mode, "reject") == 0) {
        local mailer: Mailer = Mailer.smtp("127.0.0.1", atoi(argv[2]), nullptr, nullptr, nullptr);
        local message: MailMessage = MailMessage.new();
        message.sender("app@example.com", nullptr).recipient("nobody@example.com", nullptr).text("x");
        trySend(&mailer, &message);
        message.destroy();
        mailer.destroy();
        return 0;
    }
    if (strcmp(mode, "env") == 0) {
        local mailer: Mailer = Mailer.empty();
        try {
            mailer = Mailer.fromEnvironment();
        } catch (error: string) {
            printf("error: %s\n", error);
            return 0;
        }
        mailer.useClock(fixedClock);
        local message: MailMessage = MailMessage.new();
        message.recipient("taylor@example.com", nullptr).subject("Logged").text("Body line");
        trySend(&mailer, &message);
        message.destroy();
        mailer.destroy();
        return 0;
    }
    # The array mailer and validation.
    local mailer: Mailer = Mailer.array();
    local fake: *Mailer = &mailer;
    check("nothing", || { fake.assertNothingSent(); });
    local message: MailMessage = MailMessage.new();
    welcome(&message);
    expectError("no from", &mailer, &message);
    mailer.alwaysFrom("hello@example.com", nullptr);
    trySend(&mailer, &message);
    trySend(&mailer, &message);
    local other: MailMessage = MailMessage.new();
    other.mailable("Invoice").recipient("billing@example.com", nullptr).html("<p>Invoice</p>");
    trySend(&mailer, &other);
    check("sent", || { fake.assertSent("Welcome"); });
    check("times", || { fake.assertSentTimes("Welcome", 2); });
    check("times wrong", || { fake.assertSentTimes("Invoice", 3); });
    check("not sent", || { fake.assertNotSent("Welcome"); });
    check("missing", || { fake.assertSent("Shipped"); });
    check("count", || { fake.assertSentCount(3); });
    check("count wrong", || { fake.assertSentCount(1); });
    check("nothing wrong", || { fake.assertNothingSent(); });
    local first: *MailMessage = mailer.sent().get(0);
    printf("kept: to=%d cc=%d bcc=%d reply=%d from=%d subject=%d attachment=%d\n", cast<int>(first.hasTo("TAYLOR@example.com")), cast<int>(first.hasCc("abigail@example.com")), cast<int>(first.hasBcc("audit@example.com")), cast<int>(first.hasReplyTo("support@example.com")), cast<int>(first.hasFrom("hello@example.com")), cast<int>(first.hasSubject("Welcome aboard")), cast<int>(first.hasAttachment("report.txt")));
    local empty: MailMessage = MailMessage.new();
    expectError("no body", &mailer, &empty);
    empty.text("x");
    expectError("no recipient", &mailer, &empty);
    check("bad address", || {
        local bad: MailMessage = MailMessage.new();
        bad.recipient("not-an-address", nullptr);
        bad.destroy();
    });
    check("header injection", || {
        local bad: MailMessage = MailMessage.new();
        bad.subject("Hi\r\nBcc: victim@example.com");
        bad.destroy();
    });
    check("header name", || {
        local bad: MailMessage = MailMessage.new();
        bad.header("X Bad", "value");
        bad.destroy();
    });
    mailer.fake();
    check("faked", || { fake.assertNothingSent(); });
    empty.destroy();
    other.destroy();
    message.destroy();
    mailer.destroy();
    return 0;
}
`;

interface SmtpServer {
  server: Server;
  port: number;
  transcript: string[];
  data: string[];
}

// A minimal ESMTP server that records each command and message body.
async function startSmtp(options: {
  auth?: string;
  reject?: string;
  helo?: boolean;
}): Promise<SmtpServer> {
  const transcript: string[] = [];
  const data: string[] = [];
  const server = createServer((socket: Socket) => {
    let buffer = "";
    let inData = false;
    let body = "";
    let loginStep = 0;
    socket.write("220 smtp.test ESMTP ready\r\n");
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
            socket.write("250 2.0.0 Ok: queued as 1234\r\n");
          } else {
            body += line + "\r\n";
          }
          continue;
        }
        transcript.push(line);
        if (loginStep === 1) {
          loginStep = 2;
          socket.write("334 UGFzc3dvcmQ6\r\n");
        } else if (loginStep === 2) {
          loginStep = 0;
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (line.startsWith("EHLO") && options.helo) {
          socket.write("502 5.5.2 Error: command not recognized\r\n");
        } else if (line.startsWith("HELO")) {
          socket.write("250 smtp.test\r\n");
        } else if (line.startsWith("EHLO")) {
          const lines = [
            "250-smtp.test",
            "250-PIPELINING",
            "250-SIZE 10240000",
          ];
          if (options.auth) lines.push(`250-AUTH ${options.auth}`);
          lines.push("250 8BITMIME");
          socket.write(lines.join("\r\n") + "\r\n");
        } else if (line.startsWith("AUTH PLAIN")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (line === "AUTH LOGIN") {
          loginStep = 1;
          socket.write("334 VXNlcm5hbWU6\r\n");
        } else if (line.startsWith("MAIL FROM")) {
          socket.write("250 2.1.0 Ok\r\n");
        } else if (line.startsWith("RCPT TO")) {
          if (options.reject && line.includes(options.reject)) {
            socket.write(
              "550 5.1.1 <nobody@example.com>: Recipient rejected\r\n",
            );
          } else {
            socket.write("250 2.1.5 Ok\r\n");
          }
        } else if (line === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (line === "QUIT") {
          socket.end("221 2.0.0 Bye\r\n");
        } else if (line === "RSET") {
          socket.write("250 2.0.0 Ok\r\n");
        } else {
          socket.write("502 5.5.2 Error: command not recognized\r\n");
        }
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, port, transcript, data };
}

function run(
  exe: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0", ...env },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (output += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`exit ${code}: ${output}`));
      else resolve(output);
    });
  });
}

test.skipIf(skip)(
  "Laravel mailer sends over SMTP, logs and fakes messages",
  async () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-mail-"));
    try {
      const exe = buildNative(source, out, [
        // bpl-laravel/mail reaches the database queue (BUG-853).
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);

      const plain = await startSmtp({ auth: "PLAIN LOGIN" });
      try {
        expect(
          await run(exe, ["smtp", String(plain.port), "user", "secret"]),
        ).toBe("sent\n");
      } finally {
        plain.server.close();
      }
      const credentials = Buffer.from("\0user\0secret").toString("base64");
      expect(plain.transcript).toEqual([
        "EHLO localhost",
        `AUTH PLAIN ${credentials}`,
        "MAIL FROM:<hello@example.com>",
        "RCPT TO:<taylor@example.com>",
        "RCPT TO:<abigail@example.com>",
        "RCPT TO:<audit@example.com>",
        "DATA",
        "QUIT",
      ]);
      expect(plain.data).toHaveLength(1);
      const mime = plain.data[0]!;
      expect(mime).toContain(
        "From: Example App <hello@example.com>\r\nReply-To: Support <support@example.com>\r\nTo: Taylor Otwell <taylor@example.com>\r\nCc: abigail@example.com\r\nSubject: Welcome aboard\r\nDate: Tue, 14 Nov 2023 22:13:20 +0000\r\n",
      );
      expect(mime).toMatch(/Message-ID: <[0-9a-f]{32}@example\.com>\r\n/);
      expect(mime).not.toContain("audit@example.com");
      expect(mime).toContain("MIME-Version: 1.0\r\n");
      expect(mime).toContain("Content-Type: multipart/mixed; boundary=");
      expect(mime).toContain("Content-Type: multipart/alternative; boundary=");
      // The server sees the dot-stuffed line.
      expect(mime).toContain("Hello Taylor,\r\n..leading dot\r\nBye\r\n");
      expect(mime).toContain("<p>Hello Taylor</p>\r\n");
      expect(mime).toContain(
        'Content-Type: text/plain; name="report.txt"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="report.txt"\r\n\r\ncmVwb3J0\r\n',
      );

      const login = await startSmtp({ auth: "LOGIN" });
      try {
        expect(
          await run(exe, ["smtp", String(login.port), "user", "secret"]),
        ).toBe("sent\n");
      } finally {
        login.server.close();
      }
      expect(login.transcript.slice(1, 4)).toEqual([
        "AUTH LOGIN",
        Buffer.from("user").toString("base64"),
        Buffer.from("secret").toString("base64"),
      ]);

      const rejecting = await startSmtp({ reject: "nobody@", helo: true });
      try {
        expect(await run(exe, ["reject", String(rejecting.port)])).toBe(
          'error: Expected response code "250/251" but got code "550", with message "550 5.1.1 <nobody@example.com>: Recipient rejected".\n',
        );
      } finally {
        rejecting.server.close();
      }
      expect(rejecting.transcript).toEqual([
        "EHLO localhost",
        "HELO localhost",
        "MAIL FROM:<app@example.com>",
        "RCPT TO:<nobody@example.com>",
      ]);

      const logPath = join(out, "logs", "mail.log");
      expect(
        await run(exe, ["env"], {
          MAIL_MAILER: "log",
          MAIL_LOG_PATH: logPath,
          MAIL_FROM_ADDRESS: "noreply@example.com",
          MAIL_FROM_NAME: "",
          APP_NAME: "Laravel",
          APP_ENV: "testing",
        }),
      ).toBe("sent\n");
      const log = readFileSync(logPath, "utf8");
      expect(log).toStartWith(
        "[2023-11-14 22:13:20] testing.DEBUG: From: Laravel <noreply@example.com>\nTo: taylor@example.com\nSubject: Logged\n",
      );
      expect(log).toContain(
        "Content-Type: text/plain; charset=utf-8\nContent-Transfer-Encoding: quoted-printable\n\nBody line\n",
      );
      expect(log).not.toContain("\r");

      expect(await run(exe, ["env"], { MAIL_MAILER: "sendmail" })).toBe(
        "error: Unsupported mailer: use smtp, log, array or failover\n",
      );

      expect(await run(exe, ["array"])).toBe(
        [
          "nothing: ok",
          'no from: An email must have a "From" or a "Sender" header.',
          "sent",
          "sent",
          "sent",
          "sent: ok",
          "times: ok",
          "times wrong: The expected [Invoice] mailable was sent 1 times instead of 3 times.",
          "not sent: The unexpected [Welcome] mailable was sent.",
          "missing: The expected [Shipped] mailable was not sent.",
          "count: ok",
          "count wrong: The total number of mailables sent was 3 instead of 1.",
          "nothing wrong: The following mailables were sent unexpectedly: Welcome, Welcome, Invoice",
          "kept: to=1 cc=1 bcc=1 reply=1 from=1 subject=1 attachment=1",
          "no body: A message must have a text or an HTML part or attachments.",
          'no recipient: An email must have a "To", "Cc", or "Bcc" header.',
          "bad address: Invalid email address",
          "header injection: Invalid email subject",
          "header name: Invalid email header",
          "faked: ok",
          "",
        ].join("\n"),
      );
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  240_000,
);
