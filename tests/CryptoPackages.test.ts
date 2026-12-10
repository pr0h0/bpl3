import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Builds `source`, runs it with `args` under ASan and returns stdout.
function run(source: string, args: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "bpl-crypto-packages-"));
  try {
    const exe = buildNative(source, dir, ["--clang-flag=-fsanitize=address"]);
    const result = spawnSync(exe, args, {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return result.stdout;
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

// Verifies `hash` against `password` with Bun.password, an independent
// bcrypt and Argon2 implementation.
function bunVerifies(password: string, hash: string): boolean {
  return Bun.password.verifySync(password, hash);
}

test.skipIf(skip)(
  "bpl-bcrypt hashes verify with Bun.password and the other way round",
  () => {
    const bun2b = Bun.password.hashSync("secret", {
      algorithm: "bcrypt",
      cost: 4,
    });
    const output = run(
      String.raw`import [Bcrypt] from "bpl-bcrypt";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame main(_argc: int, argv: *string) ret int {
    local made: String = Bcrypt.hash("secret", 5);
    printf("%s\n", made.data);
    printf("verify=%d %d foreign=%d %d\n", cast<int>(Bcrypt.verify("secret", made.data)), cast<int>(Bcrypt.verify("Secret", made.data)), cast<int>(Bcrypt.verify("secret", argv[1])), cast<int>(Bcrypt.verify("nope", argv[1])));
    printf("cost=%d %d isHash=%d %d rehash=%d %d\n", Bcrypt.cost(made.data), Bcrypt.cost("$1$x$"), cast<int>(Bcrypt.isHash(made.data)), cast<int>(Bcrypt.isHash("plain")), cast<int>(Bcrypt.needsRehash(made.data, 5)), cast<int>(Bcrypt.needsRehash(made.data, 6)));
    printf("md5crypt=%d empty=%d\n", cast<int>(Bcrypt.verify("password", "$1$saltsalt$qjXMvbEw8oaL.CzflDtaK/")), cast<int>(Bcrypt.verify("x", "")));
    try {
        local _bad: String = Bcrypt.hash("x", 3);
    } catch (message: string) {
        printf("cost: %s\n", message);
    }
    made.destroy();
    return 0;
}
`,
      [bun2b],
    );
    const lines = output.split("\n");
    expect(lines[0]).toMatch(/^\$2y\$05\$[./A-Za-z0-9]{53}$/);
    expect(bunVerifies("secret", lines[0]!)).toBe(true);
    expect(lines.slice(1).join("\n")).toBe(
      "verify=1 0 foreign=1 0\n" +
        "cost=5 -1 isHash=1 0 rehash=0 1\n" +
        "md5crypt=1 empty=0\n" +
        "cost: bcrypt cost must be from 4 to 31\n",
    );
  },
  120_000,
);

test.skipIf(skip)(
  "bpl-argon2 hashes verify with Bun.password and the other way round",
  () => {
    const bunId = Bun.password.hashSync("password", {
      algorithm: "argon2id",
      memoryCost: 1024,
      timeCost: 2,
    });
    const bunI = Bun.password.hashSync("password", {
      algorithm: "argon2i",
      memoryCost: 1024,
      timeCost: 3,
    });
    const output = run(
      String.raw`import [Argon2], [Argon2Params], [Argon2Variant] from "bpl-argon2";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame show(label: string, params: Argon2Params) {
    printf("%s m=%d t=%d p=%d\n", label, params.memory, params.time, params.threads);
}

frame main(_argc: int, argv: *string) ret int {
    local id: String = Argon2.hash(Argon2Variant.Argon2id, "secret", Argon2Params.of(1024, 2, 1));
    local i: String = Argon2.hash(Argon2Variant.Argon2i, "secret", Argon2Params.of(2048, 3, 1));
    printf("%s\n%s\n", id.data, i.data);
    printf("verify=%d %d %d foreign=%d %d %d\n", cast<int>(Argon2.verify("secret", id.data)), cast<int>(Argon2.verify("secret", i.data)), cast<int>(Argon2.verify("nope", id.data)), cast<int>(Argon2.verify("password", argv[1])), cast<int>(Argon2.verify("password", argv[2])), cast<int>(Argon2.verify("password", "$2y$04$x")));
    show("id", Argon2.params(id.data, Argon2Params.of(0, 0, 0)));
    show("partial", Argon2.params("$argon2id$v=19$m=x", Argon2Params.of(65536, 4, 1)));
    printf("variant=%d %d %d\n", cast<int>(Argon2.variant(i.data).unwrap() == Argon2Variant.Argon2i), cast<int>(Argon2.variant(id.data).unwrap() == Argon2Variant.Argon2id), cast<int>(Argon2.variant("$2y$").isSome()));
    printf("rehash=%d %d %d\n", cast<int>(Argon2.needsRehash(id.data, Argon2Variant.Argon2id, Argon2Params.of(1024, 2, 1))), cast<int>(Argon2.needsRehash(id.data, Argon2Variant.Argon2id, Argon2Params.of(1024, 3, 1))), cast<int>(Argon2.needsRehash(id.data, Argon2Variant.Argon2i, Argon2Params.of(1024, 2, 1))));
    try {
        local _threads: String = Argon2.hash(Argon2Variant.Argon2id, "x", Argon2Params.of(1024, 2, 2));
    } catch (message: string) {
        printf("threads: %s\n", message);
    }
    try {
        local _passes: String = Argon2.hash(Argon2Variant.Argon2i, "x", Argon2Params.of(1024, 2, 1));
    } catch (message: string) {
        printf("passes: %s\n", message);
    }
    try {
        local _memory: String = Argon2.hash(Argon2Variant.Argon2id, "x", Argon2Params.of(4, 2, 1));
    } catch (message: string) {
        printf("memory: %s\n", message);
    }
    i.destroy();
    id.destroy();
    return 0;
}
`,
      [bunId, bunI],
    );
    const lines = output.split("\n");
    expect(lines[0]).toStartWith("$argon2id$v=19$m=1024,t=2,p=1$");
    expect(lines[1]).toStartWith("$argon2i$v=19$m=2048,t=3,p=1$");
    expect(bunVerifies("secret", lines[0]!)).toBe(true);
    expect(bunVerifies("secret", lines[1]!)).toBe(true);
    expect(lines.slice(2).join("\n")).toBe(
      "verify=1 1 0 foreign=1 1 0\n" +
        "id m=1024 t=2 p=1\n" +
        "partial m=65536 t=4 p=1\n" +
        "variant=1 1 0\n" +
        "rehash=0 1 1\n" +
        "threads: libsodium's Argon2 supports exactly one thread\n" +
        "passes: Argon2 time cost is too low (Argon2id needs 1, Argon2i 3)\n" +
        "memory: Argon2 memory cost must be at least 8 KiB\n",
    );
  },
  120_000,
);

test.skipIf(skip)(
  "bpl-aes matches Node's AES-CBC and AES-GCM",
  () => {
    const key16 = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
    const key32 = Buffer.concat([key16, key16]);
    const iv16 = Buffer.from("f0e0d0c0b0a090807060504030201000", "hex");
    const iv12 = iv16.subarray(0, 12);
    const plain = "The quick brown fox jumps over the lazy dog";
    const encrypt = (cipher: string, key: Buffer, iv: Buffer) => {
      const c = createCipheriv(cipher, key, iv);
      const data = Buffer.concat([c.update(plain), c.final()]).toString("hex");
      const tag = cipher.endsWith("gcm")
        ? (c as unknown as { getAuthTag(): Buffer })
            .getAuthTag()
            .toString("hex")
        : "";
      return `${data} ${tag}`;
    };
    const expected = [
      encrypt("aes-128-cbc", key16, iv16),
      encrypt("aes-256-cbc", key32, iv16),
      encrypt("aes-128-gcm", key16, iv12),
      encrypt("aes-256-gcm", key32, iv12),
    ];
    const output = run(String.raw`import [Aes], [AesCipher] from "bpl-aes";
import [Hex] from "std/hex.bpl";
import [Option] from "std/option.bpl";
import free, printf, strlen from "std/c.bpl";

frame hex(bytes: *u8, length: int) {
    local text: string = Hex.encode(bytes, length);
    printf("%s", text);
    free(text);
}

frame roundTrip(name: string) {
    local cipher: AesCipher = Aes.parse(name).unwrap();
    local key: u8[32];
    loop (local k: int = 0; k < 32; k = k + 1) {
        key[k] = cast<u8>(k % 16);
    }
    local iv: u8[16];
    loop (local v: int = 0; v < 16; v = v + 1) {
        iv[v] = cast<u8>(240 - (v * 16));
    }
    local plain: string = "The quick brown fox jumps over the lazy dog";
    local length: int = cast<int>(strlen(plain));
    local out: u8[96];
    local tag: u8[16];
    local produced: int = Aes.encrypt(cipher, &key[0], &iv[0], cast<*u8>(plain), length, &out[0], &tag[0]);
    hex(&out[0], produced);
    printf(" ");
    if (Aes.isAead(cipher)) {
        hex(&tag[0], 16);
    }
    local back: u8[96];
    local restored: int = Aes.decrypt(cipher, &key[0], &iv[0], &out[0], produced, &back[0], &tag[0]);
    back[restored] = cast<u8>(0);
    out[produced - 1] = cast<u8>(cast<int>(out[produced - 1]) ^ 1);
    local scratch: u8[96];
    local tampered: int = Aes.decrypt(cipher, &key[0], &iv[0], &out[0], produced, &scratch[0], &tag[0]);
    printf("\n%s key=%d iv=%d aead=%d back=%d tampered=%d\n", Aes.name(cipher), Aes.keyLength(cipher), Aes.ivLength(cipher), cast<int>(Aes.isAead(cipher)), cast<int>(restored == length), cast<int>(tampered < 0));
}

frame main() ret int {
    roundTrip("aes-128-cbc");
    roundTrip("AES-256-CBC");
    roundTrip("aes-128-gcm");
    roundTrip("Aes-256-Gcm");
    printf("unknown=%d\n", cast<int>(Aes.parse("aes-192-cbc").isSome()));
    return 0;
}
`);
    const lines = output.split("\n");
    expect([lines[0], lines[2], lines[4], lines[6]]).toEqual(expected);
    expect(lines[1]).toBe("aes-128-cbc key=16 iv=16 aead=0 back=1 tampered=1");
    expect(lines[3]).toBe("aes-256-cbc key=32 iv=16 aead=0 back=1 tampered=1");
    expect(lines[5]).toBe("aes-128-gcm key=16 iv=12 aead=1 back=1 tampered=1");
    expect(lines[7]).toBe("aes-256-gcm key=32 iv=12 aead=1 back=1 tampered=1");
    expect(lines[8]).toBe("unknown=0");
  },
  120_000,
);
