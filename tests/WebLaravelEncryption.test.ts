import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

// One program: `key:*` arguments run the console, the other modes exercise
// Encrypter (with the key and cipher given) or the Crypt facade (with the
// environment's APP_KEY, APP_CIPHER and APP_PREVIOUS_KEYS).
const probe = String.raw`
import [Console], [KeyCommands] from "bpl-laravel";
import [Encrypter], [Crypt] from "bpl-laravel/encryption";
import [String] from "std/string.bpl";
import printf, strcmp, strncmp from "std/c.bpl";

frame transform(mode: string, encrypter: *Encrypter, value: string) ret String {
    if (strcmp(mode, "enc") == 0) {
        return encrypter.encryptString(value);
    }
    if (strcmp(mode, "encs") == 0) {
        return encrypter.encrypt(value);
    }
    if (strcmp(mode, "dec") == 0) {
        return encrypter.decryptString(value);
    }
    return encrypter.decrypt(value);
}

frame show(mode: string, encrypter: *Encrypter, value: string) {
    local out: String = transform(mode, encrypter, value);
    printf("%s\n", out.toString());
    out.destroy();
}

frame main(argc: int, argv: *string) ret int {
    if (strncmp(argv[1], "key:", 4) == 0) {
        local console: Console = Console.new("artisan");
        local keys: KeyCommands = KeyCommands.new(".");
        keys.register(&console);
        local code: int = console.run(argc, argv);
        console.destroy();
        return code;
    }
    try {
        if (strcmp(argv[1], "gen") == 0) {
            local key: String = Encrypter.generateKey(argv[2]);
            printf("%s\n", key.toString());
            key.destroy();
        } else if (strcmp(argv[1], "crypt") == 0) {
            local out: String = Crypt.decryptString(argv[2]);
            printf("%s\n", out.toString());
            out.destroy();
        } else if (strcmp(argv[1], "cryptenc") == 0) {
            local sealed: String = Crypt.encryptString(argv[2]);
            printf("%s\n", sealed.toString());
            sealed.destroy();
        } else {
            local encrypter: Encrypter = Encrypter.fromKey(argv[2], argv[3]);
            local owner: *Encrypter = &encrypter;
            defer owner.destroy();
            show(argv[1], &encrypter, argv[4]);
        }
    } catch (message: string) {
        printf("error: %s\n", message);
        return 1;
    }
    return 0;
}
`;

// Illuminate\Encryption\Encrypter, ported to node:crypto as the reference.
const keyOf = (appKey: string) =>
  appKey.startsWith("base64:")
    ? Buffer.from(appKey.slice(7), "base64")
    : Buffer.from(appKey);
const aead = (cipher: string) => cipher.toLowerCase().endsWith("gcm");
const mac = (key: Buffer, iv: string, value: string) =>
  createHmac("sha256", key)
    .update(iv + value)
    .digest("hex");

function laravelEncrypt(appKey: string, cipher: string, value: string) {
  const key = keyOf(appKey);
  const name = cipher.toLowerCase();
  const iv = randomBytes(aead(name) ? 12 : 16);
  const encryptor = createCipheriv(name, key, iv);
  const encrypted = Buffer.concat([
    encryptor.update(value, "utf8"),
    encryptor.final(),
  ]).toString("base64");
  const tag = aead(name)
    ? (encryptor as unknown as { getAuthTag(): Buffer })
        .getAuthTag()
        .toString("base64")
    : "";
  const ivText = iv.toString("base64");
  const json = JSON.stringify({
    iv: ivText,
    value: encrypted,
    mac: aead(name) ? "" : mac(key, ivText, encrypted),
    tag,
  });
  return Buffer.from(json).toString("base64");
}

function laravelDecrypt(appKey: string, cipher: string, payload: string) {
  const key = keyOf(appKey);
  const name = cipher.toLowerCase();
  const fields = JSON.parse(Buffer.from(payload, "base64").toString());
  if (!aead(name)) {
    expect(fields.mac).toBe(mac(key, fields.iv, fields.value));
    expect(fields.tag).toBe("");
  }
  const decryptor = createDecipheriv(
    name,
    key,
    Buffer.from(fields.iv, "base64"),
  );
  if (aead(name)) {
    (decryptor as unknown as { setAuthTag(tag: Buffer): void }).setAuthTag(
      Buffer.from(fields.tag, "base64"),
    );
  }
  return Buffer.concat([
    decryptor.update(Buffer.from(fields.value, "base64")),
    decryptor.final(),
  ]).toString("utf8");
}

const randomKey = () => `base64:${randomBytes(32).toString("base64")}`;

const reencode = (payload: string, change: (fields: any) => void) => {
  const fields = JSON.parse(Buffer.from(payload, "base64").toString());
  change(fields);
  return Buffer.from(JSON.stringify(fields)).toString("base64");
};

test.skipIf(process.platform !== "linux")(
  "Laravel encrypter payloads interoperate and key:generate rewrites .env",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-crypt-"));
    try {
      const exe = buildNative(probe, dir);
      const run = (args: string[], env: Record<string, string> = {}) => {
        const clean = { ...process.env };
        for (const name of [
          "APP_KEY",
          "APP_ENV",
          "APP_CIPHER",
          "APP_PREVIOUS_KEYS",
        ]) {
          delete clean[name];
        }
        return spawnSync(exe, args, {
          cwd: dir,
          env: { ...clean, ...env },
          encoding: "utf8",
          timeout: 10_000,
        });
      };
      const ok = (args: string[], env: Record<string, string> = {}) => {
        const result = run(args, env);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        return result.stdout.trimEnd();
      };
      const fails = (args: string[], env: Record<string, string> = {}) => {
        const result = run(args, env);
        expect(result.status, result.stdout + result.stderr).not.toBe(0);
        return result.stdout.trimEnd();
      };

      const text = "héllo / wörld + = ?";
      for (const cipher of [
        "AES-256-CBC",
        "aes-128-cbc",
        "AES-128-GCM",
        "aes-256-gcm",
      ]) {
        const appKey = ok(["gen", cipher]);
        expect(appKey).toMatch(/^base64:[A-Za-z0-9+/]+=*$/);
        expect(keyOf(appKey).length).toBe(cipher.includes("128") ? 16 : 32);

        const sealed = ok(["enc", appKey, cipher, text]);
        const fields = JSON.parse(Buffer.from(sealed, "base64").toString());
        expect(Object.keys(fields)).toEqual(["iv", "value", "mac", "tag"]);
        expect(laravelDecrypt(appKey, cipher, sealed)).toBe(text);
        expect(
          ok(["dec", appKey, cipher, laravelEncrypt(appKey, cipher, text)]),
        ).toBe(text);
        // encrypt() serializes strings as JSON, as Laravel's Go and Rust
        // ports do.
        const serialized = ok(["encs", appKey, cipher, text]);
        expect(JSON.parse(laravelDecrypt(appKey, cipher, serialized))).toBe(
          text,
        );
        const json = laravelEncrypt(appKey, cipher, JSON.stringify(text));
        expect(ok(["decs", appKey, cipher, json])).toBe(text);
        expect(
          fails([
            "decs",
            appKey,
            cipher,
            laravelEncrypt(appKey, cipher, "[1]"),
          ]),
        ).toBe("error: Only serialized strings can be decrypted.");
        expect(fails(["decs", appKey, cipher, sealed])).toBe(
          "error: Only serialized strings can be decrypted.",
        );
        // Empty strings round-trip.
        expect(
          laravelDecrypt(appKey, cipher, ok(["enc", appKey, cipher, ""])),
        ).toBe("");

        const other = ok(["gen", cipher]);
        const expected = aead(cipher)
          ? "error: Could not decrypt the data."
          : "error: The MAC is invalid.";
        expect(fails(["dec", other, cipher, sealed])).toBe(expected);
        const tampered = reencode(sealed, (f) => {
          f.value = laravelEncrypt(appKey, cipher, "x").slice(0, 8) + f.value;
        });
        expect(fails(["dec", appKey, cipher, tampered])).toBe(
          aead(cipher)
            ? "error: Could not decrypt the data."
            : "error: The MAC is invalid.",
        );
      }

      const appKey = ok(["gen", "AES-256-CBC"]);
      const sealed = ok(["enc", appKey, "AES-256-CBC", "secret"]);
      for (const invalid of [
        "not base64!",
        "",
        Buffer.from("[1,2]").toString("base64"),
        reencode(sealed, (f) => delete f.mac),
        reencode(sealed, (f) => (f.iv = 5)),
        reencode(sealed, (f) => (f.iv = Buffer.alloc(8).toString("base64"))),
      ]) {
        expect(fails(["dec", appKey, "AES-256-CBC", invalid])).toBe(
          "error: The payload is invalid.",
        );
      }
      expect(
        fails([
          "dec",
          appKey,
          "AES-256-CBC",
          reencode(sealed, (f) => (f.tag = "AAAA")),
        ]),
      ).toBe(
        "error: Unable to use tag because the cipher algorithm does not support AEAD.",
      );
      // A tag-less GCM payload cannot be authenticated.
      const gcmKey = ok(["gen", "aes-256-gcm"]);
      const gcm = ok(["enc", gcmKey, "aes-256-gcm", "secret"]);
      expect(
        fails([
          "dec",
          gcmKey,
          "aes-256-gcm",
          reencode(gcm, (f) => (f.tag = "")),
        ]),
      ).toBe("error: Could not decrypt the data.");
      expect(fails(["enc", "base64:AAAA", "AES-256-CBC", "x"])).toBe(
        "error: Unsupported cipher or incorrect key length. Supported ciphers are: aes-128-cbc, aes-256-cbc, aes-128-gcm, aes-256-gcm.",
      );
      expect(fails(["gen", "des-ede3"])).toContain("Unsupported cipher");
      // A raw (non-base64) APP_KEY is used as the key bytes.
      const raw = "0123456789abcdef0123456789abcdef";
      expect(
        laravelDecrypt(
          raw,
          "AES-256-CBC",
          ok(["enc", raw, "AES-256-CBC", "r"]),
        ),
      ).toBe("r");

      // The Crypt facade reads the environment and honours previous keys.
      expect(fails(["crypt", sealed])).toBe(
        "error: No application encryption key has been specified.",
      );
      expect(ok(["crypt", sealed], { APP_KEY: appKey })).toBe("secret");
      const rotated = ok(["gen", "AES-256-CBC"]);
      expect(fails(["crypt", sealed], { APP_KEY: rotated })).toBe(
        "error: The MAC is invalid.",
      );
      expect(
        ok(["crypt", sealed], {
          APP_KEY: rotated,
          APP_PREVIOUS_KEYS: `${ok(["gen", "AES-256-CBC"])}, ${appKey}`,
        }),
      ).toBe("secret");
      const fresh = ok(["cryptenc", "new"], {
        APP_KEY: rotated,
        APP_PREVIOUS_KEYS: appKey,
      });
      expect(laravelDecrypt(rotated, "AES-256-CBC", fresh)).toBe("new");
      expect(
        ok(["cryptenc", "g"], { APP_KEY: gcmKey, APP_CIPHER: "AES-256-GCM" }),
      ).toMatch(/^[A-Za-z0-9+/]+=*$/);

      // key:generate
      const envFile = join(dir, ".env");
      writeFileSync(envFile, "APP_NAME=x\nAPP_KEY=\nDB=1\n");
      expect(ok(["key:generate", "--show"])).toMatch(/^base64:/);
      expect(readFileSync(envFile, "utf8")).toBe(
        "APP_NAME=x\nAPP_KEY=\nDB=1\n",
      );
      expect(ok(["key:generate"])).toBe("Application key set successfully.");
      const currentKey = () => {
        const line = readFileSync(envFile, "utf8").match(/^APP_KEY=(.*)$/m);
        expect(line).not.toBeNull();
        return line![1] ?? "";
      };
      const first = currentKey();
      expect(keyOf(first).length).toBe(32);
      // Replacing a key needs --force in production (the default APP_ENV).
      const cancelled = fails(["key:generate"], { APP_KEY: first });
      expect(cancelled).toBe("APPLICATION IN PRODUCTION.\nCommand cancelled.");
      ok(["key:generate", "--force"], { APP_KEY: first });
      const second = currentKey();
      expect(second).not.toBe(first);
      ok(["key:generate"], { APP_KEY: second, APP_ENV: "local" });
      expect(readFileSync(envFile, "utf8")).toMatch(
        /^APP_NAME=x\nAPP_KEY=base64:[A-Za-z0-9+/]+=*\nDB=1\n$/,
      );
      // Only a line holding the booted key is replaced, as Laravel's pattern.
      const unmatched = fails(["key:generate"], {
        APP_KEY: "stale",
        APP_ENV: "local",
      });
      expect(unmatched).toBe(
        "Unable to set application key. No APP_KEY variable was found in the .env file.",
      );
      writeFileSync(envFile, "X=1\n");
      expect(fails(["key:generate"])).toContain("No APP_KEY variable");
      expect(run(["key:generate", "--other"]).status).toBe(2);
      // The APP_ENV-specific file is the one Laravel would have loaded.
      writeFileSync(join(dir, ".env.testing"), "APP_KEY=\n");
      ok(["key:generate"], { APP_ENV: "testing" });
      expect(readFileSync(join(dir, ".env.testing"), "utf8")).toMatch(
        /^APP_KEY=base64:/,
      );
      expect(readFileSync(envFile, "utf8")).toBe("X=1\n");
      expect(
        ok(["key:generate", "--show"], { APP_CIPHER: "aes-128-gcm" }).length,
      ).toBe("base64:".length + 24);
      expect(existsSync(join(dir, ".env.production"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  180_000,
);

const sqlitePath =
  spawnSync("clang", ["-print-file-name=libsqlite3.so.0"], {
    encoding: "utf8",
    timeout: 10_000,
  }).stdout?.trim() ?? "";

const cookieServer = String.raw`
import [Application], [RouteGroup], [Request], [Response] from "bpl-laravel";
import [Encrypter], [EncryptCookies] from "bpl-laravel/encryption";
import [Session], [SessionStore], [VerifyCsrfToken], session, csrfToken from "bpl-laravel/session";
import [Cookies], [CookieOptions] from "bpl-express";
import [SQLite] from "bpl-sqlite";
import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import atoi from "std/c.bpl";

frame health(_req: *Request, res: *Response) {
    res.text("ready");
}

frame setCookies(_req: *Request, res: *Response) {
    local options: CookieOptions = CookieOptions.defaults();
    Cookies.set(res, "theme", "dark", &options);
    Cookies.set(res, "plain", "raw", &options);
    Cookies.clear(res, "gone", &options);
    res.text("set");
}

frame streamCookie(_req: *Request, res: *Response) {
    local options: CookieOptions = CookieOptions.defaults();
    Cookies.set(res, "streamed", "yes", &options);
    res.write("part");
    res.end();
}

frame appendCookie(out: *StringBuilder, req: *Request, name: string) {
    local value: Option<String> = Cookies.get(req, name);
    out.append(name);
    out.appendChar('=');
    if (value.isSome()) {
        local text: String = value.unwrap();
        out.append(text.toString());
        text.destroy();
    } else {
        out.append("-");
    }
    out.appendChar(';');
}

frame echoCookies(req: *Request, res: *Response) {
    local out: StringBuilder = StringBuilder.new(64);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    appendCookie(&out, req, "theme");
    appendCookie(&out, req, "plain");
    appendCookie(&out, req, "other");
    res.text(out.toString());
}

frame count(req: *Request, res: *Response) {
    local data: *Session = session(req);
    local current: Option<String> = data.get("count");
    local next: int = 1;
    if (current.isSome()) {
        local text: String = current.unwrap();
        next = atoi(text.toString()) + 1;
        text.destroy();
    }
    local value: String = String.fromInt(cast<long>(next));
    data.put("count", value.toString());
    res.text(value.toString());
    value.destroy();
}

frame token(req: *Request, res: *Response) {
    local value: String = csrfToken(req);
    res.text(value.toString());
    value.destroy();
}

frame submit(_req: *Request, res: *Response) {
    res.text("accepted");
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 3) {
        return 1;
    }
    local encrypter: Encrypter = Encrypter.fromEnvironment();
    local encrypterOwner: *Encrypter = &encrypter;
    defer encrypterOwner.destroy();
    local cookies: EncryptCookies = EncryptCookies.new(&encrypter);
    local cookiesOwner: *EncryptCookies = &cookies;
    defer cookiesOwner.destroy();
    cookies.except("plain");
    local db: SQLite = SQLite.open(argv[1]);
    local dbOwner: *SQLite = &db;
    defer dbOwner.close();
    SessionStore.install(&db);
    local store: SessionStore = SessionStore.new(&db, "laravel_session", 3600, false);
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    local routes: RouteGroup = app.group("");
    routes.get("/health", "health", health);
    routes.appendMiddleware(cookies.handle);
    routes.get("/set", "set", setCookies);
    routes.get("/stream", "stream", streamCookie);
    routes.get("/echo", "echo", echoCookies);
    routes.appendMiddleware(store.handle);
    routes.get("/count", "count", count);
    local csrf: VerifyCsrfToken = VerifyCsrfToken.new(&encrypter, &store);
    routes.appendMiddleware(csrf.handle);
    routes.get("/token", "token", token);
    routes.post("/submit", "submit", submit);
    app.listen("127.0.0.1", atoi(argv[2]));
    return 0;
}
`;

// CookieValuePrefix::create
const cookiePrefix = (appKey: string, name: string) =>
  createHmac("sha1", keyOf(appKey))
    .update(name + "v2")
    .digest("hex") + "|";
// Symfony writes cookie values with rawurlencode.
const phpCookie = (appKey: string, name: string, value: string) =>
  encodeURIComponent(
    laravelEncrypt(appKey, "AES-256-CBC", cookiePrefix(appKey, name) + value),
  );

test.skipIf(process.platform !== "linux" || !sqlitePath.includes("/"))(
  "EncryptCookies encrypts responses and decrypts requests like Laravel",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-cookies-"));
    let server: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const exe = buildNative(cookieServer, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
      ]);
      const probe = createServer();
      await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
      const addr = probe.address();
      await new Promise<void>((done) => probe.close(() => done()));
      if (!addr || typeof addr === "string") throw new Error("No test port");
      const port = String(addr.port);
      const origin = `http://127.0.0.1:${port}`;
      const appKey = randomKey();
      const oldKey = randomKey();
      const request = (path: string, cookie?: string) =>
        fetch(origin + path, {
          keepalive: false,
          headers: cookie ? { Cookie: cookie } : {},
          signal: AbortSignal.timeout(3000),
        });
      const child = Bun.spawn([exe, join(dir, "db.sqlite"), port], {
        env: { ...process.env, APP_KEY: appKey, APP_PREVIOUS_KEYS: oldKey },
        stdout: "ignore",
        stderr: "inherit",
      });
      server = child;
      let ready = false;
      for (let attempt = 0; attempt < 100 && !ready; attempt++) {
        const health = await request("/health").catch(() => undefined);
        if (health?.ok) {
          await health.text();
          ready = true;
        } else {
          if (child.exitCode !== null) break;
          await Bun.sleep(20);
        }
      }
      expect(ready).toBe(true);

      const valueOf = (headers: string[], name: string) => {
        const line = headers.find((h) => h.startsWith(name + "="));
        expect(line, headers.join("\n")).toBeDefined();
        return line!.slice(name.length + 1).split(";")[0] ?? "";
      };
      const set = await request("/set");
      expect(await set.text()).toBe("set");
      const headers = set.headers.getSetCookie();
      expect(headers).toHaveLength(3);
      const theme = valueOf(headers, "theme");
      expect(theme).toMatch(/^[A-Za-z0-9%]+$/);
      expect(headers.find((h) => h.startsWith("theme="))).toEndWith(
        "; Path=/; HttpOnly; SameSite=Lax",
      );
      expect(
        laravelDecrypt(appKey, "AES-256-CBC", decodeURIComponent(theme)),
      ).toBe(cookiePrefix(appKey, "theme") + "dark");
      expect(valueOf(headers, "plain")).toBe("raw");
      expect(headers.find((h) => h.startsWith("gone="))).toContain(
        "gone=; Path=/; Max-Age=0",
      );

      const stream = await request("/stream");
      expect(await stream.text()).toBe("part");
      const streamed = valueOf(stream.headers.getSetCookie(), "streamed");
      expect(
        laravelDecrypt(appKey, "AES-256-CBC", decodeURIComponent(streamed)),
      ).toBe(cookiePrefix(appKey, "streamed") + "yes");

      const echo = async (cookie: string) =>
        (await request("/echo", cookie)).text();
      expect(await echo(`theme=${theme}; plain=raw`)).toBe(
        "theme=dark;plain=raw;other=-;",
      );
      // Cookies a PHP application made with the same key, and with a
      // previous key, are read.
      expect(await echo(`theme=${phpCookie(appKey, "theme", "light")}`)).toBe(
        "theme=light;plain=-;other=-;",
      );
      expect(await echo(`theme=${phpCookie(oldKey, "theme", "old")}`)).toBe(
        "theme=old;plain=-;other=-;",
      );
      // A value moved to another cookie name, a tampered value and an
      // unencrypted value are all dropped; excepted cookies stay raw.
      expect(await echo(`other=${theme}; plain=x`)).toBe(
        "theme=-;plain=x;other=-;",
      );
      expect(await echo(`theme=${theme.slice(0, -6)}; other=plain`)).toBe(
        "theme=-;plain=-;other=-;",
      );
      expect(await echo(`theme=${phpCookie(randomKey(), "theme", "x")}`)).toBe(
        "theme=-;plain=-;other=-;",
      );

      // The session cookie is encrypted and still identifies the session.
      const first = await request("/count");
      expect(await first.text()).toBe("1");
      const sessionCookie = valueOf(
        first.headers.getSetCookie(),
        "laravel_session",
      );
      expect(
        laravelDecrypt(
          appKey,
          "AES-256-CBC",
          decodeURIComponent(sessionCookie),
        ),
      ).toStartWith(cookiePrefix(appKey, "laravel_session"));
      const second = await request(
        "/count",
        `laravel_session=${sessionCookie}`,
      );
      expect(await second.text()).toBe("2");

      // VerifyCsrfToken sends the session token in an encrypted, script-
      // readable XSRF-TOKEN cookie and accepts it back as X-XSRF-TOKEN.
      const tokenResponse = await request("/token");
      const csrf = await tokenResponse.text();
      expect(csrf).toMatch(/^[0-9a-f]{64}$/);
      const tokenCookies = tokenResponse.headers.getSetCookie();
      const xsrfLine = tokenCookies.find((h) => h.startsWith("XSRF-TOKEN="));
      expect(xsrfLine).toEndWith("; Path=/; Max-Age=3600; SameSite=Lax");
      const xsrf = decodeURIComponent(valueOf(tokenCookies, "XSRF-TOKEN"));
      expect(laravelDecrypt(appKey, "AES-256-CBC", xsrf)).toBe(
        cookiePrefix(appKey, "XSRF-TOKEN") + csrf,
      );
      const browser = `laravel_session=${valueOf(tokenCookies, "laravel_session")}`;
      const post = (headers: Record<string, string>) =>
        fetch(origin + "/submit", {
          method: "POST",
          keepalive: false,
          headers: { Cookie: browser, ...headers },
          signal: AbortSignal.timeout(3000),
        });
      const accepted = await post({ "X-XSRF-TOKEN": xsrf });
      expect(accepted.status).toBe(200);
      expect(await accepted.text()).toBe("accepted");
      // A PHP-encrypted header (with Laravel's prefix) works too.
      const php = laravelEncrypt(
        appKey,
        "AES-256-CBC",
        cookiePrefix(appKey, "XSRF-TOKEN") + csrf,
      );
      expect((await post({ "X-XSRF-TOKEN": php })).status).toBe(200);
      expect((await post({ "X-CSRF-TOKEN": csrf })).status).toBe(200);
      const rejections: Record<string, string>[] = [
        {},
        { "X-XSRF-TOKEN": "garbage" },
        { "X-XSRF-TOKEN": laravelEncrypt(appKey, "AES-256-CBC", csrf) },
        { "X-XSRF-TOKEN": laravelEncrypt(randomKey(), "AES-256-CBC", csrf) },
      ];
      for (const rejected of rejections) {
        const denied = await post(rejected);
        expect(denied.status).toBe(419);
        await denied.text();
      }
    } finally {
      server?.kill();
      await server?.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  },
  180_000,
);
