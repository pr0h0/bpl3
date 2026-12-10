# AES-128 and AES-256 in CBC (PKCS#7 padding) and GCM modes over OpenSSL 3's
# EVP interface. libcrypto.so.3 is loaded on first use, the way bpl-tls loads
# libssl, so programs need no link flags.

import [Option] from "std/option.bpl";
import [StringUtils] from "std/string_utils.bpl";

extern dlopen(path: string, flags: int) ret *void;
extern dlsym(handle: *void, name: string) ret *void;

export [AesCipher];
export [Aes];

enum AesCipher {
    Aes128Cbc,
    Aes256Cbc,
    Aes128Gcm,
    Aes256Gcm,
}

global AES_LIBRARY: *void = nullptr;
global AES_CTX_NEW: Func<*void>();
global AES_CTX_FREE: Func<void>(*void);
global AES_CTX_CTRL: Func<int>(*void, int, int, *void);
global AES_128_CBC: Func<*void>();
global AES_256_CBC: Func<*void>();
global AES_128_GCM: Func<*void>();
global AES_256_GCM: Func<*void>();
global AES_ENCRYPT_INIT: Func<int>(*void, *void, *void, *u8, *u8);
global AES_ENCRYPT_UPDATE: Func<int>(*void, *u8, *int, *u8, int);
global AES_ENCRYPT_FINAL: Func<int>(*void, *u8, *int);
global AES_DECRYPT_INIT: Func<int>(*void, *void, *void, *u8, *u8);
global AES_DECRYPT_UPDATE: Func<int>(*void, *u8, *int, *u8, int);
global AES_DECRYPT_FINAL: Func<int>(*void, *u8, *int);
# EVP_CTRL_GCM_GET_TAG and EVP_CTRL_GCM_SET_TAG.
global AES_GCM_GET_TAG: int = 16;
global AES_GCM_SET_TAG: int = 17;

frame aesSymbol(handle: *void, name: string) ret *void {
    local value: *void = dlsym(handle, name);
    if (value == nullptr) {
        throw "OpenSSL 3 is missing a required cipher symbol";
    }
    return value;
}

struct Aes {
    # Loads libcrypto.so.3 once. Throws when OpenSSL 3 is not installed.
    frame load() {
        if (AES_LIBRARY != nullptr) {
            return;
        }
        local handle: *void = dlopen("libcrypto.so.3", 2);
        if (handle == nullptr) {
            throw "AES requires OpenSSL 3 (libcrypto.so.3)";
        }
        AES_CTX_NEW = cast<Func<*void>()>(aesSymbol(handle, "EVP_CIPHER_CTX_new"));
        AES_CTX_FREE = cast<Func<void>(*void)>(aesSymbol(handle, "EVP_CIPHER_CTX_free"));
        AES_CTX_CTRL = cast<Func<int>(*void, int, int, *void)>(aesSymbol(handle, "EVP_CIPHER_CTX_ctrl"));
        AES_128_CBC = cast<Func<*void>()>(aesSymbol(handle, "EVP_aes_128_cbc"));
        AES_256_CBC = cast<Func<*void>()>(aesSymbol(handle, "EVP_aes_256_cbc"));
        AES_128_GCM = cast<Func<*void>()>(aesSymbol(handle, "EVP_aes_128_gcm"));
        AES_256_GCM = cast<Func<*void>()>(aesSymbol(handle, "EVP_aes_256_gcm"));
        AES_ENCRYPT_INIT = cast<Func<int>(*void, *void, *void, *u8, *u8)>(aesSymbol(handle, "EVP_EncryptInit_ex"));
        AES_ENCRYPT_UPDATE = cast<Func<int>(*void, *u8, *int, *u8, int)>(aesSymbol(handle, "EVP_EncryptUpdate"));
        AES_ENCRYPT_FINAL = cast<Func<int>(*void, *u8, *int)>(aesSymbol(handle, "EVP_EncryptFinal_ex"));
        AES_DECRYPT_INIT = cast<Func<int>(*void, *void, *void, *u8, *u8)>(aesSymbol(handle, "EVP_DecryptInit_ex"));
        AES_DECRYPT_UPDATE = cast<Func<int>(*void, *u8, *int, *u8, int)>(aesSymbol(handle, "EVP_DecryptUpdate"));
        AES_DECRYPT_FINAL = cast<Func<int>(*void, *u8, *int)>(aesSymbol(handle, "EVP_DecryptFinal_ex"));
        AES_LIBRARY = handle;
    }

    # The cipher named "aes-128-cbc", "aes-256-cbc", "aes-128-gcm" or
    # "aes-256-gcm", in any case.
    frame parse(name: string) ret Option<AesCipher> {
        if (name == nullptr) {
            return Option<AesCipher>.None;
        }
        if (StringUtils.equalsIgnoreCase(name, "aes-128-cbc")) {
            return Option<AesCipher>.Some(AesCipher.Aes128Cbc);
        }
        if (StringUtils.equalsIgnoreCase(name, "aes-256-cbc")) {
            return Option<AesCipher>.Some(AesCipher.Aes256Cbc);
        }
        if (StringUtils.equalsIgnoreCase(name, "aes-128-gcm")) {
            return Option<AesCipher>.Some(AesCipher.Aes128Gcm);
        }
        if (StringUtils.equalsIgnoreCase(name, "aes-256-gcm")) {
            return Option<AesCipher>.Some(AesCipher.Aes256Gcm);
        }
        return Option<AesCipher>.None;
    }

    # The lowercase name parse() accepts.
    frame name(cipher: AesCipher) ret string {
        return match (cipher) {
            AesCipher.Aes128Cbc => "aes-128-cbc",
            AesCipher.Aes256Cbc => "aes-256-cbc",
            AesCipher.Aes128Gcm => "aes-128-gcm",
            AesCipher.Aes256Gcm => "aes-256-gcm",
        };
    }

    # Key bytes: 16 for AES-128, 32 for AES-256.
    frame keyLength(cipher: AesCipher) ret int {
        if ((cipher == AesCipher.Aes128Cbc) || (cipher == AesCipher.Aes128Gcm)) {
            return 16;
        }
        return 32;
    }

    # IV bytes: 16 for CBC, the recommended 12 for GCM.
    frame ivLength(cipher: AesCipher) ret int {
        if (Aes.isAead(cipher)) {
            return 12;
        }
        return 16;
    }

    # Whether the cipher authenticates (GCM, with a 16-byte tag).
    frame isAead(cipher: AesCipher) ret bool {
        return (cipher == AesCipher.Aes128Gcm) || (cipher == AesCipher.Aes256Gcm);
    }

    frame evp(cipher: AesCipher) ret *void {
        return match (cipher) {
            AesCipher.Aes128Cbc => AES_128_CBC(),
            AesCipher.Aes256Cbc => AES_256_CBC(),
            AesCipher.Aes128Gcm => AES_128_GCM(),
            AesCipher.Aes256Gcm => AES_256_GCM(),
        };
    }

    # Encrypts `length` bytes with a keyLength() key and an ivLength() IV
    # into `out`, which needs room for length + 16 bytes. GCM writes its
    # 16-byte tag to `tag`; CBC ignores it (it may be nullptr). Returns the
    # ciphertext length, or -1 when OpenSSL fails.
    frame encrypt(cipher: AesCipher, key: *u8, iv: *u8, data: *u8, length: int, out: *u8, tag: *u8) ret int {
        Aes.load();
        local context: *void = AES_CTX_NEW();
        if (context == nullptr) {
            return -1;
        }
        local written: int = 0;
        local tail: int = 0;
        local ok: bool = AES_ENCRYPT_INIT(context, Aes.evp(cipher), nullptr, key, iv) == 1;
        ok = ok && (AES_ENCRYPT_UPDATE(context, out, &written, data, length) == 1);
        ok = ok && (AES_ENCRYPT_FINAL(context, out + written, &tail) == 1);
        if (ok && Aes.isAead(cipher)) {
            ok = AES_CTX_CTRL(context, AES_GCM_GET_TAG, 16, cast<*void>(tag)) == 1;
        }
        AES_CTX_FREE(context);
        if (!ok) {
            return -1;
        }
        return written + tail;
    }

    # Decrypts `length` bytes into `out` (room for length + 16 bytes). GCM
    # checks the 16-byte `tag`. Returns the plaintext length, or -1 when the
    # padding or the tag does not verify.
    frame decrypt(cipher: AesCipher, key: *u8, iv: *u8, data: *u8, length: int, out: *u8, tag: *u8) ret int {
        Aes.load();
        local context: *void = AES_CTX_NEW();
        if (context == nullptr) {
            return -1;
        }
        local written: int = 0;
        local tail: int = 0;
        local ok: bool = AES_DECRYPT_INIT(context, Aes.evp(cipher), nullptr, key, iv) == 1;
        ok = ok && (AES_DECRYPT_UPDATE(context, out, &written, data, length) == 1);
        if (ok && Aes.isAead(cipher)) {
            ok = AES_CTX_CTRL(context, AES_GCM_SET_TAG, 16, cast<*void>(tag)) == 1;
        }
        ok = ok && (AES_DECRYPT_FINAL(context, out + written, &tail) == 1);
        AES_CTX_FREE(context);
        if (!ok) {
            return -1;
        }
        return written + tail;
    }
}
