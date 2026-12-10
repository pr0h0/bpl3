# Laravel's Illuminate\Encryption\Encrypter. Payloads are byte-for-byte the
# format Laravel reads and writes: base64 of the JSON object
# {"iv":...,"value":...,"mac":...,"tag":...}, where `value` is the base64
# ciphertext, `mac` the hex HMAC-SHA256 of iv.value for CBC ciphers and `tag`
# the base64 GCM tag. AES comes from OpenSSL 3 (libcrypto.so.3), loaded at
# run time like bpl-tls loads libssl, so programs need no extra link flags.

import [Array] from "std/array.bpl";
import configText, configTextOr from "./src/config_store.bpl";
import [Base64] from "std/base64.bpl";
import [Entropy] from "std/entropy.bpl";
import [Hmac], [HmacSha1] from "std/hmac.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import [Option] from "std/option.bpl";
import [Request], [Response], [Cookies] from "bpl-express";
import [MiddlewareNext] from "./src/routes.bpl";
import free, malloc, memcpy, memset, strcmp, strlen, strncmp from "std/c.bpl";

extern dlopen(path: string, flags: int) ret *void;
extern dlsym(handle: *void, name: string) ret *void;
extern dlclose(handle: *void) ret int;

export [Encrypter];
export [Crypt];
export [EncryptCookies];

global CIPHER_AES_128_CBC: int = 0;
global CIPHER_AES_256_CBC: int = 1;
global CIPHER_AES_128_GCM: int = 2;
global CIPHER_AES_256_GCM: int = 3;
global EVP_CTRL_GCM_GET_TAG: int = 16;
global EVP_CTRL_GCM_SET_TAG: int = 17;

frame lowerChar(ch: char) ret char {
    if ((ch >= 'A') && (ch <= 'Z')) {
        return cast<char>(cast<int>(ch) + 32);
    }
    return ch;
}

frame sameIgnoringCase(a: string, b: string) ret bool {
    local i: int = 0;
    loop ((a[i] != 0) && (b[i] != 0)) {
        if (lowerChar(a[i]) != lowerChar(b[i])) {
            return false;
        }
        i = i + 1;
    }
    return (a[i] == 0) && (b[i] == 0);
}

# Index of a supported cipher name (case-insensitive), or -1.
frame cipherIndex(name: string) ret int {
    if (name == nullptr) {
        return -1;
    }
    if (sameIgnoringCase(name, "aes-128-cbc")) {
        return CIPHER_AES_128_CBC;
    }
    if (sameIgnoringCase(name, "aes-256-cbc")) {
        return CIPHER_AES_256_CBC;
    }
    if (sameIgnoringCase(name, "aes-128-gcm")) {
        return CIPHER_AES_128_GCM;
    }
    if (sameIgnoringCase(name, "aes-256-gcm")) {
        return CIPHER_AES_256_GCM;
    }
    return -1;
}

frame cipherKeyLength(cipher: int) ret int {
    if ((cipher == CIPHER_AES_128_CBC) || (cipher == CIPHER_AES_128_GCM)) {
        return 16;
    }
    return 32;
}

frame cipherIvLength(cipher: int) ret int {
    if (cipherAead(cipher)) {
        return 12;
    }
    return 16;
}

frame cipherAead(cipher: int) ret bool {
    return (cipher == CIPHER_AES_128_GCM) || (cipher == CIPHER_AES_256_GCM);
}

frame unsupportedCipher() {
    throw "Unsupported cipher or incorrect key length. Supported ciphers are: aes-128-cbc, aes-256-cbc, aes-128-gcm, aes-256-gcm.";
}

struct CryptoApi {
    handle: *void,
    EVP_CIPHER_CTX_new: Func<*void>(),
    EVP_CIPHER_CTX_free: Func<void>(*void),
    EVP_CIPHER_CTX_ctrl: Func<int>(*void, int, int, *void),
    EVP_aes_128_cbc: Func<*void>(),
    EVP_aes_256_cbc: Func<*void>(),
    EVP_aes_128_gcm: Func<*void>(),
    EVP_aes_256_gcm: Func<*void>(),
    EVP_EncryptInit_ex: Func<int>(*void, *void, *void, *u8, *u8),
    EVP_EncryptUpdate: Func<int>(*void, *u8, *int, *u8, int),
    EVP_EncryptFinal_ex: Func<int>(*void, *u8, *int),
    EVP_DecryptInit_ex: Func<int>(*void, *void, *void, *u8, *u8),
    EVP_DecryptUpdate: Func<int>(*void, *u8, *int, *u8, int),
    EVP_DecryptFinal_ex: Func<int>(*void, *u8, *int),

    frame symbol(this: *CryptoApi, name: string) ret *void {
        local value: *void = dlsym(this.handle, name);
        if (value == nullptr) {
            dlclose(this.handle);
            this.handle = nullptr;
            throw "OpenSSL 3 is missing a required cipher symbol";
        }
        return value;
    }

    frame open() ret CryptoApi {
        local api: CryptoApi;
        api.handle = dlopen("libcrypto.so.3", 2);
        if (api.handle == nullptr) {
            throw "Encryption requires OpenSSL 3 (libcrypto.so.3)";
        }
        api.bind();
        return api;
    }

    frame bind(this: *CryptoApi) {
        this.EVP_CIPHER_CTX_new = cast<Func<*void>()>(this.symbol("EVP_CIPHER_CTX_new"));
        this.EVP_CIPHER_CTX_free = cast<Func<void>(*void)>(this.symbol("EVP_CIPHER_CTX_free"));
        this.EVP_CIPHER_CTX_ctrl = cast<Func<int>(*void, int, int, *void)>(this.symbol("EVP_CIPHER_CTX_ctrl"));
        this.EVP_aes_128_cbc = cast<Func<*void>()>(this.symbol("EVP_aes_128_cbc"));
        this.EVP_aes_256_cbc = cast<Func<*void>()>(this.symbol("EVP_aes_256_cbc"));
        this.EVP_aes_128_gcm = cast<Func<*void>()>(this.symbol("EVP_aes_128_gcm"));
        this.EVP_aes_256_gcm = cast<Func<*void>()>(this.symbol("EVP_aes_256_gcm"));
        this.EVP_EncryptInit_ex = cast<Func<int>(*void, *void, *void, *u8, *u8)>(this.symbol("EVP_EncryptInit_ex"));
        this.EVP_EncryptUpdate = cast<Func<int>(*void, *u8, *int, *u8, int)>(this.symbol("EVP_EncryptUpdate"));
        this.EVP_EncryptFinal_ex = cast<Func<int>(*void, *u8, *int)>(this.symbol("EVP_EncryptFinal_ex"));
        this.EVP_DecryptInit_ex = cast<Func<int>(*void, *void, *void, *u8, *u8)>(this.symbol("EVP_DecryptInit_ex"));
        this.EVP_DecryptUpdate = cast<Func<int>(*void, *u8, *int, *u8, int)>(this.symbol("EVP_DecryptUpdate"));
        this.EVP_DecryptFinal_ex = cast<Func<int>(*void, *u8, *int)>(this.symbol("EVP_DecryptFinal_ex"));
    }

    frame cipher(this: *CryptoApi, index: int) ret *void {
        if (index == CIPHER_AES_128_CBC) {
            return this.EVP_aes_128_cbc();
        }
        if (index == CIPHER_AES_256_CBC) {
            return this.EVP_aes_256_cbc();
        }
        if (index == CIPHER_AES_128_GCM) {
            return this.EVP_aes_128_gcm();
        }
        return this.EVP_aes_256_gcm();
    }

    # Encrypts `length` bytes into `out` (room for length + 16 bytes) and, for
    # GCM, writes the 16-byte tag. Returns the ciphertext length or -1.
    frame encrypt(this: *CryptoApi, cipher: int, key: *u8, iv: *u8, data: *u8, length: int, out: *u8, tag: *u8) ret int {
        local context: *void = this.EVP_CIPHER_CTX_new();
        if (context == nullptr) {
            return -1;
        }
        local written: int = 0;
        local tail: int = 0;
        local ok: bool = this.EVP_EncryptInit_ex(context, this.cipher(cipher), nullptr, key, iv) == 1;
        ok = ok && (this.EVP_EncryptUpdate(context, out, &written, data, length) == 1);
        ok = ok && (this.EVP_EncryptFinal_ex(context, out + written, &tail) == 1);
        if (ok && cipherAead(cipher)) {
            ok = this.EVP_CIPHER_CTX_ctrl(context, EVP_CTRL_GCM_GET_TAG, 16, cast<*void>(tag)) == 1;
        }
        this.EVP_CIPHER_CTX_free(context);
        if (!ok) {
            return -1;
        }
        return written + tail;
    }

    # Decrypts into `out` (room for `length` bytes plus one block). Returns the
    # plaintext length, or -1 when the padding or GCM tag does not verify.
    frame decrypt(this: *CryptoApi, cipher: int, key: *u8, iv: *u8, data: *u8, length: int, out: *u8, tag: *u8) ret int {
        local context: *void = this.EVP_CIPHER_CTX_new();
        if (context == nullptr) {
            return -1;
        }
        local written: int = 0;
        local tail: int = 0;
        local ok: bool = this.EVP_DecryptInit_ex(context, this.cipher(cipher), nullptr, key, iv) == 1;
        ok = ok && (this.EVP_DecryptUpdate(context, out, &written, data, length) == 1);
        if (ok && cipherAead(cipher)) {
            ok = this.EVP_CIPHER_CTX_ctrl(context, EVP_CTRL_GCM_SET_TAG, 16, cast<*void>(tag)) == 1;
        }
        ok = ok && (this.EVP_DecryptFinal_ex(context, out + written, &tail) == 1);
        this.EVP_CIPHER_CTX_free(context);
        if (!ok) {
            return -1;
        }
        return written + tail;
    }
}

# Decoded fields of a payload. Strings are owned and freed by `destroy`.
struct Payload {
    iv: string,
    value: string,
    mac: string,
    tag: string,

    frame destroy(this: *Payload) {
        if (this.iv != nullptr) {
            free(cast<*void>(this.iv));
        }
        if (this.value != nullptr) {
            free(cast<*void>(this.value));
        }
        if (this.mac != nullptr) {
            free(cast<*void>(this.mac));
        }
        if (this.tag != nullptr) {
            free(cast<*void>(this.tag));
        }
    }
}

frame skipJsonSpace(text: string, at: int) ret int {
    local i: int = at;
    loop ((text[i] == ' ') || (text[i] == '\n') || (text[i] == '\r') || (text[i] == '\t')) {
        i = i + 1;
    }
    return i;
}

# Reads the JSON string starting at the quote at `*at`. Only the escapes a
# base64 or hex field can need (\" \\ \/) are accepted. Returns an owned
# string, or nullptr when the text is not such a string.
frame readJsonString(text: string, at: *int) ret string {
    local i: int = *at;
    if (text[i] != '"') {
        return cast<string>(nullptr);
    }
    i = i + 1;
    local out: StringBuilder = StringBuilder.new(32);
    loop (text[i] != '"') {
        local ch: char = text[i];
        if ((ch == 0) || (cast<int>(ch) < 32)) {
            out.destroy();
            return cast<string>(nullptr);
        }
        if (ch == '\\') {
            local escaped: char = text[i + 1];
            if ((escaped != '"') && (escaped != '\\') && (escaped != '/')) {
                out.destroy();
                return cast<string>(nullptr);
            }
            out.appendChar(escaped);
            i = i + 2;
        } else {
            out.appendChar(ch);
            i = i + 1;
        }
    }
    *at = i + 1;
    local result: string = out.toString();
    local copy: string = cast<string>(malloc(strlen(result) + cast<long>(1)));
    memcpy(cast<*void>(copy), cast<*void>(result), strlen(result) + cast<long>(1));
    out.destroy();
    return copy;
}

# Laravel's getJsonPayload: base64 JSON whose iv, value and mac members are
# strings (tag optional). Members other than these must also be strings.
frame parsePayload(encoded: string, payload: *Payload) ret bool {
    payload.iv = nullptr;
    payload.value = nullptr;
    payload.mac = nullptr;
    payload.tag = nullptr;
    if (encoded == nullptr) {
        return false;
    }
    local needed: int = Base64.decodedLength(encoded);
    if (needed <= 0) {
        return false;
    }
    local text: string = Base64.decodeToString(encoded);
    if (text == nullptr) {
        return false;
    }
    defer free(cast<*void>(text));
    if (strlen(text) != cast<long>(needed)) {
        return false;
    }
    local i: int = skipJsonSpace(text, 0);
    if (text[i] != '{') {
        return false;
    }
    i = skipJsonSpace(text, i + 1);
    if (text[i] == '}') {
        return false;
    }
    loop {
        local key: string = readJsonString(text, &i);
        if (key == nullptr) {
            return false;
        }
        i = skipJsonSpace(text, i);
        if (text[i] != ':') {
            free(cast<*void>(key));
            return false;
        }
        i = skipJsonSpace(text, i + 1);
        local value: string = readJsonString(text, &i);
        if (value == nullptr) {
            free(cast<*void>(key));
            return false;
        }
        local slot: *string = nullptr;
        if (strncmp(key, "iv", 3) == 0) {
            slot = &payload.iv;
        } else if (strncmp(key, "value", 6) == 0) {
            slot = &payload.value;
        } else if (strncmp(key, "mac", 4) == 0) {
            slot = &payload.mac;
        } else if (strncmp(key, "tag", 4) == 0) {
            slot = &payload.tag;
        }
        free(cast<*void>(key));
        if (slot == nullptr) {
            free(cast<*void>(value));
        } else {
            # PHP keeps the last duplicate member.
            if (*slot != nullptr) {
                free(cast<*void>(*slot));
            }
            *slot = value;
        }
        i = skipJsonSpace(text, i);
        if (text[i] == '}') {
            i = skipJsonSpace(text, i + 1);
            break;
        }
        if (text[i] != ',') {
            return false;
        }
        i = skipJsonSpace(text, i + 1);
    }
    return (text[i] == 0) && (payload.iv != nullptr) && (payload.value != nullptr) && (payload.mac != nullptr);
}

frame appendHex(out: *StringBuilder, bytes: *u8, length: int) {
    local digits: string = "0123456789abcdef";
    loop (local i: int = 0; i < length; i = i + 1) {
        local byte: int = cast<int>(*(bytes + i));
        out.appendChar(digits[byte >> 4]);
        out.appendChar(digits[byte & 15]);
    }
}

# Lowercase hex HMAC-SHA256 of iv.value under `key`, as Laravel's hash().
frame payloadMac(key: *u8, keyLength: int, iv: string, value: string, out: *StringBuilder) {
    local context: Hmac = Hmac.sha256(key, cast<long>(keyLength));
    context.update(cast<*u8>(iv), strlen(iv));
    context.update(cast<*u8>(value), strlen(value));
    local raw: u8[32];
    context.finish(&raw[0]);
    out.clear();
    appendHex(out, &raw[0], 32);
}

# Copies raw key bytes into an owned buffer.
frame copyKey(key: *u8, length: int) ret *u8 {
    local copy: *u8 = cast<*u8>(malloc(cast<long>(length)));
    if (copy == nullptr) {
        throw "Out of memory";
    }
    memcpy(cast<*void>(copy), cast<*void>(key), cast<long>(length));
    return copy;
}

# Laravel's parseKey: "base64:..." is decoded, anything else is the raw key.
# Returns an owned buffer and stores its length.
frame parseAppKey(appKey: string, length: *int) ret *u8 {
    if ((appKey == nullptr) || (appKey[0] == 0)) {
        throw "No application encryption key has been specified.";
    }
    if (strncmp(appKey, "base64:", 7) == 0) {
        local encoded: string = cast<string>(cast<*u8>(appKey) + 7);
        local needed: int = Base64.decodedLength(encoded);
        if (needed <= 0) {
            unsupportedCipher();
        }
        local key: *u8 = cast<*u8>(malloc(cast<long>(needed)));
        if (key == nullptr) {
            throw "Out of memory";
        }
        *length = Base64.decode(encoded, key);
        return key;
    }
    *length = cast<int>(strlen(appKey));
    return copyKey(cast<*u8>(appKey), *length);
}

frame wipe(key: *u8, length: int) {
    if (key != nullptr) {
        memset(cast<*void>(key), 0, cast<long>(length));
        free(cast<*void>(key));
    }
}

# PHP serialize() of a string: s:<bytes>:"<value>";
frame serializeString(value: string, out: *StringBuilder) {
    out.append("s:");
    out.appendLong(strlen(value));
    out.append(":\"");
    out.append(value);
    out.append("\";");
}

struct Encrypter {
    key: *u8,
    keyLength: int,
    cipher: int,
    previous: Array<*u8>,
    api: CryptoApi,

    # An encrypter for `keyLength` raw key bytes and a cipher name
    # ("AES-256-CBC", the Laravel default, "AES-128-CBC", "AES-128-GCM" or
    # "AES-256-GCM", in any case). The key is copied. Throws Laravel's
    # message when the cipher is unknown or the key has the wrong length.
    frame new(key: *u8, keyLength: int, cipher: string) ret Encrypter {
        if (!Encrypter.supported(keyLength, cipher)) {
            unsupportedCipher();
        }
        local api: CryptoApi = CryptoApi.open();
        return Encrypter { key: copyKey(key, keyLength), keyLength: keyLength, cipher: cipherIndex(cipher), previous: Array<*u8>.new(0), api: api };
    }

    # An encrypter for an APP_KEY value ("base64:..." or the raw key).
    frame fromKey(appKey: string, cipher: string) ret Encrypter {
        local length: int = 0;
        local key: *u8 = parseAppKey(appKey, &length);
        defer wipe(key, length);
        return Encrypter.new(key, length, cipher);
    }

    # The application encrypter: APP_KEY, APP_CIPHER (default AES-256-CBC)
    # and the comma-separated APP_PREVIOUS_KEYS, as config/app.php reads them.
    frame fromEnvironment() ret Encrypter {
        local encrypter: Encrypter = Encrypter.fromKey(configText("app.key", "APP_KEY"), configTextOr("app.cipher", "APP_CIPHER", "AES-256-CBC"));
        local previous: string = configText("app.previous_keys", "APP_PREVIOUS_KEYS");
        if ((previous != nullptr) && (previous[0] != 0)) {
            try {
                encrypter.previousKeys(previous);
            } catch (message: string) {
                encrypter.destroy();
                throw message;
            }
        }
        return encrypter;
    }

    frame supported(keyLength: int, cipher: string) ret bool {
        local index: int = cipherIndex(cipher);
        return (index >= 0) && (cipherKeyLength(index) == keyLength);
    }

    # A new random key for `cipher` in APP_KEY form ("base64:...").
    frame generateKey(cipher: string) ret String {
        local index: int = cipherIndex(cipher);
        if (index < 0) {
            unsupportedCipher();
        }
        local raw: u8[32];
        Entropy.bytes(&raw[0], cast<long>(cipherKeyLength(index)));
        local encoded: string = Base64.encode(&raw[0], cipherKeyLength(index));
        memset(cast<*void>(&raw[0]), 0, 32);
        local result: StringBuilder = StringBuilder.new(64);
        result.append("base64:");
        result.append(encoded);
        free(cast<*void>(encoded));
        local key: String = String.new(result.toString());
        result.destroy();
        return key;
    }

    # Adds the comma-separated APP_KEY values in `keys` as previous keys,
    # which decrypt but never encrypt (Laravel's previousKeys).
    frame previousKeys(this: *Encrypter, keys: string) {
        local list: String = String.new(keys);
        defer list.destroy();
        local parts: Array<String> = list.split(',');
        local failure: string = nullptr;
        loop (local i: int = 0; i < parts.len(); i = i + 1) {
            local part: String = parts.get(i);
            local trimmed: String = part.trim();
            if ((failure == nullptr) && (trimmed.length > 0)) {
                try {
                    local length: int = 0;
                    local key: *u8 = parseAppKey(trimmed.toString(), &length);
                    if (length != this.keyLength) {
                        wipe(key, length);
                        failure = "Unsupported cipher or incorrect key length. Supported ciphers are: aes-128-cbc, aes-256-cbc, aes-128-gcm, aes-256-gcm.";
                    } else {
                        this.previous.push(key);
                    }
                } catch (message: string) {
                    failure = message;
                }
            }
            trimmed.destroy();
            part.destroy();
        }
        parts.destroy();
        if (failure != nullptr) {
            throw failure;
        }
    }

    frame destroy(this: *Encrypter) {
        wipe(this.key, this.keyLength);
        this.key = nullptr;
        loop (local i: int = 0; i < this.previous.len(); i = i + 1) {
            wipe(this.previous.get(i), this.keyLength);
        }
        this.previous.destroy();
        if (this.api.handle != nullptr) {
            dlclose(this.api.handle);
            this.api.handle = nullptr;
        }
    }

    # Laravel's encryptString: the value is encrypted without serialization.
    frame encryptString(this: *Encrypter, value: string) ret String {
        if (value == nullptr) {
            throw "Could not encrypt the data.";
        }
        return this.encryptBytes(cast<*u8>(value), cast<int>(strlen(value)));
    }

    # Laravel's encrypt($value): the string is PHP-serialized first, so PHP
    # applications decrypt() it back to the same string.
    frame encrypt(this: *Encrypter, value: string) ret String {
        if (value == nullptr) {
            throw "Could not encrypt the data.";
        }
        local serialized: StringBuilder = StringBuilder.new(cast<int>(strlen(value)) + 16);
        serializeString(value, &serialized);
        local result: String = this.encryptBytes(cast<*u8>(serialized.toString()), serialized.len());
        serialized.destroy();
        return result;
    }

    frame encryptBytes(this: *Encrypter, data: *u8, length: int) ret String {
        local iv: u8[16];
        local tag: u8[16];
        local ivLength: int = cipherIvLength(this.cipher);
        Entropy.bytes(&iv[0], cast<long>(ivLength));
        local out: *u8 = cast<*u8>(malloc(cast<long>(length) + cast<long>(32)));
        if (out == nullptr) {
            throw "Out of memory";
        }
        local produced: int = this.api.encrypt(this.cipher, this.key, &iv[0], data, length, out, &tag[0]);
        if (produced < 0) {
            free(cast<*void>(out));
            throw "Could not encrypt the data.";
        }
        local value: string = Base64.encode(out, produced);
        free(cast<*void>(out));
        local ivText: string = Base64.encode(&iv[0], ivLength);
        local tagText: string = nullptr;
        if (cipherAead(this.cipher)) {
            tagText = Base64.encode(&tag[0], 16);
        } else {
            tagText = Base64.encode(&tag[0], 0);
        }
        local mac: StringBuilder = StringBuilder.new(64);
        if (!cipherAead(this.cipher)) {
            payloadMac(this.key, this.keyLength, ivText, value, &mac);
        }
        local json: StringBuilder = StringBuilder.new(cast<int>(strlen(value)) + 160);
        json.append("{\"iv\":\"");
        json.append(ivText);
        json.append("\",\"value\":\"");
        json.append(value);
        json.append("\",\"mac\":\"");
        json.append(mac.toString());
        json.append("\",\"tag\":\"");
        json.append(tagText);
        json.append("\"}");
        local encoded: string = Base64.encode(cast<*u8>(json.toString()), json.len());
        local result: String = String.new(encoded);
        free(cast<*void>(encoded));
        free(cast<*void>(value));
        free(cast<*void>(ivText));
        free(cast<*void>(tagText));
        mac.destroy();
        json.destroy();
        return result;
    }

    # Laravel's decryptString. Throws "The payload is invalid.", "The MAC is
    # invalid." or "Could not decrypt the data." as DecryptException does.
    # Plaintext containing a NUL byte cannot be represented and is rejected.
    frame decryptString(this: *Encrypter, payload: string) ret String {
        return this.decryptPayload(payload);
    }

    # Laravel's decrypt($payload) for a value PHP serialized as a string.
    frame decrypt(this: *Encrypter, payload: string) ret String {
        local serialized: String = this.decryptPayload(payload);
        defer serialized.destroy();
        local text: string = serialized.toString();
        if (strncmp(text, "s:", 2) != 0) {
            throw "Only serialized strings can be decrypted.";
        }
        local i: int = 2;
        local length: long = 0;
        loop ((text[i] >= '0') && (text[i] <= '9') && (i < 12)) {
            length = (length * cast<long>(10)) + cast<long>(cast<int>(text[i]) - 48);
            i = i + 1;
        }
        if ((i == 2) || (text[i] != ':') || (text[i + 1] != '"')) {
            throw "Only serialized strings can be decrypted.";
        }
        local start: int = i + 2;
        if ((serialized.length != (cast<int>(length) + start + 2)) || (text[start + cast<int>(length)] != '"') || (text[start + cast<int>(length) + 1] != ';')) {
            throw "Only serialized strings can be decrypted.";
        }
        return serialized.substring(start, cast<int>(length));
    }

    frame decryptPayload(this: *Encrypter, encoded: string) ret String {
        local payload: Payload;
        if (!parsePayload(encoded, &payload)) {
            payload.destroy();
            throw "The payload is invalid.";
        }
        defer payload.destroy();
        local ivLength: int = cipherIvLength(this.cipher);
        if (Base64.decodedLength(payload.iv) != ivLength) {
            throw "The payload is invalid.";
        }
        local iv: u8[16];
        Base64.decode(payload.iv, &iv[0]);
        local tag: u8[16];
        local aead: bool = cipherAead(this.cipher);
        local hasTag: bool = (payload.tag != nullptr) && (payload.tag[0] != 0);
        if (aead) {
            if (!hasTag || (Base64.decodedLength(payload.tag) != 16)) {
                throw "Could not decrypt the data.";
            }
            Base64.decode(payload.tag, &tag[0]);
        } else if (hasTag) {
            throw "Unable to use tag because the cipher algorithm does not support AEAD.";
        }
        local cipherLength: int = Base64.decodedLength(payload.value);
        if (cipherLength < 0) {
            throw "Could not decrypt the data.";
        }
        local data: *u8 = cast<*u8>(malloc(cast<long>(cipherLength) + cast<long>(1)));
        local out: *u8 = cast<*u8>(malloc(cast<long>(cipherLength) + cast<long>(33)));
        if ((data == nullptr) || (out == nullptr)) {
            free(cast<*void>(data));
            free(cast<*void>(out));
            throw "Out of memory";
        }
        defer free(cast<*void>(data));
        defer free(cast<*void>(out));
        Base64.decode(payload.value, data);
        local expected: StringBuilder = StringBuilder.new(64);
        # defer copies its values when it is reached, so it must destroy the
        # builder through a pointer to see the buffer appends reallocate.
        local expectedOwner: *StringBuilder = &expected;
        defer expectedOwner.destroy();
        local foundMac: bool = false;
        local produced: int = -1;
        local count: int = this.previous.len() + 1;
        loop (local k: int = 0; k < count; k = k + 1) {
            local key: *u8 = this.key;
            if (k > 0) {
                key = this.previous.get(k - 1);
            }
            local tryKey: bool = true;
            if (!aead) {
                if (!foundMac) {
                    payloadMac(key, this.keyLength, payload.iv, payload.value, &expected);
                    foundMac = (strlen(payload.mac) == cast<long>(64)) && Hmac.equal(cast<*u8>(expected.toString()), cast<*u8>(payload.mac), 64);
                }
                tryKey = foundMac;
            }
            if (tryKey) {
                produced = this.api.decrypt(this.cipher, key, &iv[0], data, cipherLength, out, &tag[0]);
                if (produced >= 0) {
                    break;
                }
            }
        }
        if (!aead && !foundMac) {
            throw "The MAC is invalid.";
        }
        if (produced < 0) {
            throw "Could not decrypt the data.";
        }
        loop (local b: int = 0; b < produced; b = b + 1) {
            if (*(out + b) == cast<u8>(0)) {
                throw "Could not decrypt the data.";
            }
        }
        *(out + produced) = cast<u8>(0);
        return String.new(cast<string>(out));
    }

    # Laravel's CookieValuePrefix::create: hex HMAC-SHA1 of name."v2" under
    # the key, followed by "|". Encrypted cookies carry this prefix inside the
    # ciphertext so a value cannot be moved to another cookie name.
    frame cookiePrefix(this: *Encrypter, name: string, out: *StringBuilder) {
        cookiePrefixFor(this.key, this.keyLength, name, out);
    }

    # A cookie value as EncryptCookies writes it: the prefixed value
    # encrypted, then rawurlencoded.
    frame encryptCookie(this: *Encrypter, name: string, value: string) ret String {
        local plain: StringBuilder = StringBuilder.new(64);
        local plainOwner: *StringBuilder = &plain;
        defer plainOwner.destroy();
        this.cookiePrefix(name, &plain);
        plain.append(value);
        local sealed: String = this.encryptString(plain.toString());
        local sealedOwner: *String = &sealed;
        defer sealedOwner.destroy();
        local encoded: StringBuilder = StringBuilder.new(sealed.length + 16);
        appendRawUrlEncoded(&encoded, sealed.toString());
        local result: String = String.new(encoded.toString());
        encoded.destroy();
        return result;
    }

    # The plaintext of an encrypted cookie value, or None. Previous keys
    # decrypt too, and the prefix may have been made with any of the keys.
    frame decryptCookie(this: *Encrypter, name: string, value: string) ret Option<String> {
        local decoded: StringBuilder = StringBuilder.new(cast<int>(strlen(value)));
        local decodedOwner: *StringBuilder = &decoded;
        defer decodedOwner.destroy();
        appendPercentDecoded(&decoded, value, 0, cast<int>(strlen(value)));
        local plain: String = String.new("");
        try {
            plain.destroy();
            plain = this.decryptString(decoded.toString());
        } catch {
            return Option<String>.None;
        }
        local plainOwner: *String = &plain;
        defer plainOwner.destroy();
        local prefix: StringBuilder = StringBuilder.new(48);
        local prefixOwner: *StringBuilder = &prefix;
        defer prefixOwner.destroy();
        local count: int = this.previous.len() + 1;
        loop (local k: int = 0; k < count; k = k + 1) {
            local key: *u8 = this.key;
            if (k > 0) {
                key = this.previous.get(k - 1);
            }
            cookiePrefixFor(key, this.keyLength, name, &prefix);
            if ((plain.length >= prefix.len()) && (strncmp(plain.toString(), prefix.toString(), cast<long>(prefix.len())) == 0)) {
                local rest: String = plain.substring(prefix.len(), plain.length - prefix.len());
                if (!cookieOctets(rest.toString())) {
                    rest.destroy();
                    return Option<String>.None;
                }
                return Option<String>.Some(rest);
            }
        }
        return Option<String>.None;
    }
}

frame cookiePrefixFor(key: *u8, keyLength: int, name: string, out: *StringBuilder) {
    local context: HmacSha1 = HmacSha1.new(key, cast<long>(keyLength));
    context.update(cast<*u8>(name), strlen(name));
    context.update(cast<*u8>("v2"), 2);
    local raw: u8[20];
    context.finish(&raw[0]);
    out.clear();
    appendHex(out, &raw[0], 20);
    out.appendChar('|');
}

# The Crypt facade over the application encrypter built from the environment
# (APP_KEY, APP_CIPHER, APP_PREVIOUS_KEYS) for each call.
struct Crypt {
    frame encryptString(value: string) ret String {
        local encrypter: Encrypter = Encrypter.fromEnvironment();
        defer encrypter.destroy();
        return encrypter.encryptString(value);
    }

    frame decryptString(payload: string) ret String {
        local encrypter: Encrypter = Encrypter.fromEnvironment();
        defer encrypter.destroy();
        return encrypter.decryptString(payload);
    }

    frame encrypt(value: string) ret String {
        local encrypter: Encrypter = Encrypter.fromEnvironment();
        defer encrypter.destroy();
        return encrypter.encrypt(value);
    }

    frame decrypt(payload: string) ret String {
        local encrypter: Encrypter = Encrypter.fromEnvironment();
        defer encrypter.destroy();
        return encrypter.decrypt(payload);
    }
}

frame hexValue(ch: char) ret int {
    if ((ch >= '0') && (ch <= '9')) {
        return cast<int>(ch) - 48;
    }
    if ((ch >= 'a') && (ch <= 'f')) {
        return (cast<int>(ch) - 97) + 10;
    }
    if ((ch >= 'A') && (ch <= 'F')) {
        return (cast<int>(ch) - 65) + 10;
    }
    return -1;
}

# Decodes %XX escapes in `text[start..end)` (PHP decodes cookie values).
frame appendPercentDecoded(out: *StringBuilder, text: string, start: int, end: int) {
    local i: int = start;
    loop (i < end) {
        if ((text[i] == '%') && ((i + 2) < end) && (hexValue(text[i + 1]) >= 0) && (hexValue(text[i + 2]) >= 0)) {
            local byte: int = (hexValue(text[i + 1]) * 16) + hexValue(text[i + 2]);
            if (byte == 0) {
                out.append("%00");
            } else {
                out.appendChar(cast<char>(byte));
            }
            i = i + 3;
        } else {
            out.appendChar(text[i]);
            i = i + 1;
        }
    }
}

# PHP's rawurlencode, as Symfony writes cookie values: everything except
# letters, digits and -_.~ becomes %XX.
frame appendRawUrlEncoded(out: *StringBuilder, text: string) {
    local digits: string = "0123456789ABCDEF";
    local i: int = 0;
    loop (text[i] != 0) {
        local ch: char = text[i];
        local plain: bool = ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z')) || ((ch >= '0') && (ch <= '9')) || (ch == '-') || (ch == '_') || (ch == '.') || (ch == '~');
        if (plain) {
            out.appendChar(ch);
        } else {
            local byte: int = cast<int>(cast<u8>(ch));
            out.appendChar('%');
            out.appendChar(digits[byte >> 4]);
            out.appendChar(digits[byte & 15]);
        }
        i = i + 1;
    }
}

# RFC 6265 cookie-octets, which bpl-express requires of cookie values.
frame cookieOctets(text: string) ret bool {
    local i: int = 0;
    loop (text[i] != 0) {
        local code: int = cast<int>(cast<u8>(text[i]));
        if ((code <= 32) || (code >= 127) || (code == 34) || (code == 44) || (code == 59) || (code == 92)) {
            return false;
        }
        i = i + 1;
    }
    return true;
}

frame cookieSpace(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t');
}

# Laravel's EncryptCookies middleware. Incoming cookies are decrypted (a
# cookie that does not decrypt, or whose name prefix does not match, is
# dropped) before later middleware read them; outgoing Set-Cookie values
# are encrypted just before the headers are written. Values carry
# Laravel's CookieValuePrefix and are rawurlencoded as Symfony writes them,
# so a PHP application sharing APP_KEY reads these cookies and BPL reads
# PHP's. The middleware borrows the encrypter and excepted names and must
# outlive every response it handles. Register it before the session.
struct EncryptCookies {
    encrypter: *Encrypter,
    excepted: Array<string>,

    frame new(encrypter: *Encrypter) ret EncryptCookies {
        if (encrypter == nullptr) {
            throw "Missing encrypter";
        }
        return EncryptCookies { encrypter: encrypter, excepted: Array<string>.new(0) };
    }

    frame destroy(this: *EncryptCookies) {
        this.excepted.destroy();
    }

    # Leaves the named cookie unencrypted, like `$except` and
    # encryptCookies(except: [...]). The name is borrowed.
    frame except(this: *EncryptCookies, name: string) ret *EncryptCookies {
        if ((name == nullptr) || (name[0] == 0)) {
            throw "Invalid cookie name";
        }
        this.excepted.push(name);
        return this;
    }

    frame isDisabled(this: *EncryptCookies, name: string) ret bool {
        loop (local i: int = 0; i < this.excepted.len(); i = i + 1) {
            if (strcmp(this.excepted.get(i), name) == 0) {
                return true;
            }
        }
        return false;
    }

    frame handle(this: *EncryptCookies, req: *Request, res: *Response, next: MiddlewareNext) {
        this.decryptRequest(req);
        res.beforeHeaders(req, this.encryptResponse);
        next();
    }

    # The plaintext of one cookie value, or None (Encrypter.decryptCookie).
    frame decryptCookie(this: *EncryptCookies, name: string, value: string) ret Option<String> {
        return this.encrypter.decryptCookie(name, value);
    }

    # Rewrites the request's Cookie header with decrypted values.
    frame decryptRequest(this: *EncryptCookies, req: *Request) {
        local header: Option<string> = req.header("cookie");
        if (!header.isSome()) {
            return;
        }
        local text: string = header.unwrap();
        local rebuilt: StringBuilder = StringBuilder.new(cast<int>(strlen(text)));
        local rebuiltOwner: *StringBuilder = &rebuilt;
        defer rebuiltOwner.destroy();
        local name: StringBuilder = StringBuilder.new(32);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        local value: StringBuilder = StringBuilder.new(64);
        local valueOwner: *StringBuilder = &value;
        defer valueOwner.destroy();
        local size: int = cast<int>(strlen(text));
        local pos: int = 0;
        loop (pos < size) {
            loop ((pos < size) && (cookieSpace(text[pos]) || (text[pos] == ';'))) {
                pos = pos + 1;
            }
            local end: int = pos;
            loop ((end < size) && (text[end] != ';')) {
                end = end + 1;
            }
            local equals: int = pos;
            loop ((equals < end) && (text[equals] != '=')) {
                equals = equals + 1;
            }
            if ((equals < end) && (equals > pos)) {
                local nameEnd: int = equals;
                loop ((nameEnd > pos) && cookieSpace(text[nameEnd - 1])) {
                    nameEnd = nameEnd - 1;
                }
                local valueStart: int = equals + 1;
                loop ((valueStart < end) && cookieSpace(text[valueStart])) {
                    valueStart = valueStart + 1;
                }
                local valueEnd: int = end;
                loop ((valueEnd > valueStart) && cookieSpace(text[valueEnd - 1])) {
                    valueEnd = valueEnd - 1;
                }
                name.clear();
                value.clear();
                loop (local i: int = pos; i < nameEnd; i = i + 1) {
                    name.appendChar(text[i]);
                }
                loop (local j: int = valueStart; j < valueEnd; j = j + 1) {
                    value.appendChar(text[j]);
                }
                if (this.isDisabled(name.toString())) {
                    this.appendPair(&rebuilt, name.toString(), value.toString());
                } else {
                    local plain: Option<String> = this.decryptCookie(name.toString(), value.toString());
                    if (plain.isSome()) {
                        local decrypted: String = plain.unwrap();
                        this.appendPair(&rebuilt, name.toString(), decrypted.toString());
                        decrypted.destroy();
                    }
                }
            }
            pos = end + 1;
        }
        if (rebuilt.len() == 0) {
            req.headers.remove("cookie");
        } else {
            req.headers.set("cookie", rebuilt.toString());
        }
    }

    frame appendPair(this: *EncryptCookies, out: *StringBuilder, name: string, value: string) {
        if (out.len() > 0) {
            out.append("; ");
        }
        out.append(name);
        out.appendChar('=');
        out.append(value);
    }

    # Encrypts the value of each queued Set-Cookie header in place. Empty
    # values (cookies being cleared) and excepted names are left as set.
    frame encryptResponse(this: *EncryptCookies, _req: *Request, res: *Response) {
        local queued: Array<string> = res.headers.getAll("set-cookie");
        local originals: Array<String> = Array<String>.new(queued.len());
        loop (local i: int = 0; i < queued.len(); i = i + 1) {
            originals.push(String.new(queued.get(i)));
        }
        queued.destroy();
        local failure: string = nullptr;
        loop (local k: int = 0; k < originals.len(); k = k + 1) {
            local original: String = originals.get(k);
            if (failure == nullptr) {
                try {
                    this.encryptHeader(res, original.toString());
                } catch (message: string) {
                    failure = message;
                }
            }
            original.destroy();
        }
        originals.destroy();
        if (failure != nullptr) {
            throw failure;
        }
    }

    frame encryptHeader(this: *EncryptCookies, res: *Response, header: string) {
        local equals: int = 0;
        loop ((header[equals] != 0) && (header[equals] != '=')) {
            equals = equals + 1;
        }
        if (header[equals] != '=') {
            return;
        }
        local valueEnd: int = equals + 1;
        loop ((header[valueEnd] != 0) && (header[valueEnd] != ';')) {
            valueEnd = valueEnd + 1;
        }
        if (valueEnd == (equals + 1)) {
            return;
        }
        local name: StringBuilder = StringBuilder.new(32);
        local nameOwner: *StringBuilder = &name;
        defer nameOwner.destroy();
        loop (local i: int = 0; i < equals; i = i + 1) {
            name.appendChar(header[i]);
        }
        if (this.isDisabled(name.toString())) {
            return;
        }
        local plain: StringBuilder = StringBuilder.new(64);
        local plainOwner: *StringBuilder = &plain;
        defer plainOwner.destroy();
        this.encrypter.cookiePrefix(name.toString(), &plain);
        loop (local j: int = equals + 1; j < valueEnd; j = j + 1) {
            plain.appendChar(header[j]);
        }
        local sealed: String = this.encrypter.encryptString(plain.toString());
        local sealedOwner: *String = &sealed;
        defer sealedOwner.destroy();
        local replacement: StringBuilder = StringBuilder.new(sealed.length + 128);
        local replacementOwner: *StringBuilder = &replacement;
        defer replacementOwner.destroy();
        replacement.append(name.toString());
        replacement.appendChar('=');
        appendRawUrlEncoded(&replacement, sealed.toString());
        replacement.append(cast<string>(cast<*u8>(header) + valueEnd));
        Cookies.queue(res, replacement.toString(), header);
    }
}
