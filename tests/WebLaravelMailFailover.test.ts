import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// The failover and roundrobin mailers (Symfony's FailoverTransport and
// RoundRobinTransport): sticking to a working mailer, skipping a failed one
// for retry_after seconds, "All transports failed.", round-robin spread,
// and MAIL_MAILER=failover (smtp, then log).
const source = String.raw`import [Mailer], [MailMessage] from "bpl-laravel/mail";
import [Array] from "std/array.bpl";
import printf, atoi from "std/c.bpl";

global NOW: long = 1700000000;
global DOWN: int = 0;
global UP: int = 0;

frame clock() ret long {
    return NOW;
}

frame message(subject: string) ret MailMessage {
    local mail: MailMessage = MailMessage.new();
    mail.sender("app@example.com", "App").recipient("user@example.com", "User").subject(subject).text("Hello");
    return mail;
}

frame attempt(mailer: *Mailer, label: string) {
    local mail: MailMessage = message(label);
    try {
        mailer.send(&mail);
        printf("%s sent\n", label);
    } catch (error: string) {
        printf("%s: %s\n", label, error);
    }
    mail.destroy();
}

frame main(argc: int, argv: *string) ret int {
    if (argc == 2) {
        # MAIL_MAILER=failover from the environment.
        local configured: Mailer = Mailer.fromEnvironment();
        configured.useClock(clock);
        attempt(&configured, "configured");
        configured.destroy();
        return 0;
    }
    if (argc != 3) {
        return 2;
    }
    DOWN = atoi(argv[1]);
    UP = atoi(argv[2]);

    local pair: Array<Mailer> = Array<Mailer>.new(2);
    pair.push(Mailer.smtp("127.0.0.1", DOWN, nullptr, nullptr, "smtp"));
    pair.push(Mailer.array());
    local failover: Mailer = Mailer.failover(&pair);
    pair.destroy();
    failover.useClock(clock);
    attempt(&failover, "first");
    attempt(&failover, "second");
    NOW = NOW + 61;
    attempt(&failover, "third");
    printf("array mailer has %d\n", failover.mailer(1).sent().len());
    failover.destroy();

    local downs: Array<Mailer> = Array<Mailer>.new(2);
    downs.push(Mailer.smtp("127.0.0.1", DOWN, nullptr, nullptr, "smtp"));
    downs.push(Mailer.smtp("127.0.0.1", DOWN, nullptr, nullptr, "smtp"));
    local dead: Mailer = Mailer.failover(&downs);
    downs.destroy();
    dead.useClock(clock);
    attempt(&dead, "all down");
    attempt(&dead, "still down");
    NOW = NOW + 61;
    attempt(&dead, "retried");
    dead.destroy();

    local working: Array<Mailer> = Array<Mailer>.new(2);
    working.push(Mailer.smtp("127.0.0.1", UP, nullptr, nullptr, "smtp"));
    working.push(Mailer.array());
    local primary: Mailer = Mailer.failover(&working);
    working.destroy();
    attempt(&primary, "primary");
    printf("fallback unused %d\n", primary.mailer(1).sent().len());
    primary.destroy();

    local spread: Array<Mailer> = Array<Mailer>.new(2);
    spread.push(Mailer.array());
    spread.push(Mailer.array());
    local robin: Mailer = Mailer.roundRobin(&spread);
    spread.destroy();
    loop (local i: int = 0; i < 4; i = i + 1) {
        local mail: MailMessage = message("spread");
        robin.send(&mail);
        mail.destroy();
    }
    printf("round robin %d %d\n", robin.mailer(0).sent().len(), robin.mailer(1).sent().len());
    robin.destroy();

    local empty: Array<Mailer> = Array<Mailer>.new(0);
    try {
        local none: Mailer = Mailer.failover(&empty);
        none.destroy();
    } catch (error: string) {
        printf("empty: %s\n", error);
    }
    empty.destroy();
    return 0;
}
`;

interface Counter {
  server: Server;
  port: number;
  connections: () => number;
  delivered: () => string[];
}

async function listen(accept: boolean): Promise<Counter> {
  let connections = 0;
  const delivered: string[] = [];
  const server = createServer((socket: Socket) => {
    connections += 1;
    if (!accept) {
      socket.end("554 5.3.2 Service unavailable\r\n");
      return;
    }
    let buffer = "";
    let inData = false;
    let body = "";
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
            delivered.push(body);
            socket.write("250 2.0.0 Ok\r\n");
          } else {
            body += line + "\n";
          }
        } else if (line.startsWith("EHLO")) {
          socket.write("250-smtp.test\r\n250 8BITMIME\r\n");
        } else if (line === "DATA") {
          inData = true;
          body = "";
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (line === "QUIT") {
          socket.end("221 2.0.0 Bye\r\n");
        } else {
          socket.write("250 2.1.0 Ok\r\n");
        }
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    port,
    connections: () => connections,
    delivered: () => delivered,
  };
}

test.skipIf(skip)(
  "Laravel failover and roundrobin mailers",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-mail-failover-"));
    const down = await listen(false);
    const up = await listen(true);
    try {
      const exe = buildNative(source, dir, [
        // bpl-laravel/mail reaches the database queue (BUG-853).
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const env = { ...process.env, ASAN_OPTIONS: "detect_leaks=1" };
      const run = Bun.spawn([exe, String(down.port), String(up.port)], {
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(run.stdout).text(),
        new Response(run.stderr).text(),
        run.exited,
      ]);
      expect(status, stdout + stderr).toBe(0);
      expect(stdout).toBe(
        [
          "first sent",
          "second sent",
          "third sent",
          "array mailer has 3",
          "all down: All transports failed.",
          "still down: All transports failed.",
          "retried: All transports failed.",
          "primary sent",
          "fallback unused 0",
          "round robin 2 2",
          "empty: A failover or roundrobin mailer needs at least one mailer",
          "",
        ].join("\n"),
      );
      // The failed smtp mailer was tried once by the first failover mailer
      // (it then kept the array mailer), twice for "all down", not for
      // "still down", and twice again once retry_after passed.
      expect(down.connections()).toBe(5);
      expect(up.delivered().length).toBe(1);

      const log = join(dir, "mail.log");
      const configured = Bun.spawn([exe, "env"], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...env,
          MAIL_MAILER: "failover",
          MAIL_HOST: "127.0.0.1",
          MAIL_PORT: String(down.port),
          MAIL_LOG_PATH: log,
        },
      });
      const [envOut, envErr, envStatus] = await Promise.all([
        new Response(configured.stdout).text(),
        new Response(configured.stderr).text(),
        configured.exited,
      ]);
      expect(envStatus, envOut + envErr).toBe(0);
      expect(envOut).toBe("configured sent\n");
      expect(down.connections()).toBe(6);
      expect(readFileSync(log, "utf8")).toContain("Subject: configured");
    } finally {
      down.server.close();
      up.server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
