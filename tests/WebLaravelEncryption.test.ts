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
        // encrypt() PHP-serializes strings (byte length, not characters).
        const serialized = ok(["encs", appKey, cipher, text]);
        const bytes = Buffer.byteLength(text);
        expect(laravelDecrypt(appKey, cipher, serialized)).toBe(
          `s:${bytes}:"${text}";`,
        );
        const php = laravelEncrypt(appKey, cipher, `s:${bytes}:"${text}";`);
        expect(ok(["decs", appKey, cipher, php])).toBe(text);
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
