# Uploaded files for the validator: Symfony's UploadedFile as far as the
# file rules see it. The MIME type is sniffed from the content as PHP's
# finfo does for common formats, guessExtension() maps it to Symfony's
# first extension, and imageSize() reads dimensions as getimagesize().
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strcmp, strncmp, malloc, free from "std/c.bpl";

export [UploadedFile];
export sniffMime;
export guessExtension;
export imageSize;
export fileLower;

# An uploaded file. `name` is the attribute's dotted path, and the
# content is an owned copy.
struct UploadedFile {
    name: String,
    clientName: String,
    clientType: String,
    data: string,
    size: long,

    frame create(name: string, clientName: string, clientType: string, data: string, size: long) ret UploadedFile {
        local copy: string = cast<string>(malloc(cast<ulong>(size + 1)));
        if (copy == nullptr) {
            throw "Uploaded file allocation failed";
        }
        loop (local i: long = 0; i < size; i = i + 1) {
            copy[i] = data[i];
        }
        copy[size] = 0;
        local mediaType: string = clientType;
        if (mediaType == nullptr) {
            mediaType = "application/octet-stream";
        }
        return UploadedFile { name: String.new(name), clientName: String.new(clientName), clientType: String.new(mediaType), data: copy, size: size };
    }

    frame destroy(this: *UploadedFile) {
        this.name.destroy();
        this.clientName.destroy();
        this.clientType.destroy();
        free(this.data);
    }

    # getMimeType(): the type sniffed from the content.
    frame mimeType(this: *UploadedFile) ret string {
        return sniffMime(this.data, this.size);
    }

    # getClientOriginalExtension(): the text after the client name's last
    # dot, or "".
    frame clientExtension(this: *UploadedFile) ret string {
        local name: string = this.clientName.data;
        local dot: int = -1;
        loop (local i: int = 0; name[i] != 0; i = i + 1) {
            if (name[i] == '.') {
                dot = i;
            }
        }
        if (dot < 0) {
            return "";
        }
        return &name[dot + 1];
    }
}

frame fileLower(ch: char) ret char {
    if ((ch >= 'A') && (ch <= 'Z')) {
        return cast<char>(ch + 32);
    }
    return ch;
}

frame startsWithBytes(data: string, size: long, offset: long, prefix: string) ret bool {
    local i: long = 0;
    loop (prefix[i] != 0) {
        if (((offset + i) >= size) || (data[offset + i] != prefix[i])) {
            return false;
        }
        i = i + 1;
    }
    return true;
}

frame byteAt(data: string, size: long, offset: long) ret int {
    if (offset >= size) {
        return -1;
    }
    return cast<int>(cast<uchar>(data[offset]));
}

# Whether the content reads as text: no NUL or other C0 control bytes but
# tab, line feeds, form feed and escape, and valid UTF-8.
frame looksLikeText(data: string, size: long) ret bool {
    local i: long = 0;
    loop (i < size) {
        local lead: int = byteAt(data, size, i);
        if (lead < 32) {
            if ((lead != 9) && (lead != 10) && (lead != 12) && (lead != 13) && (lead != 27)) {
                return false;
            }
            i = i + 1;
            continue;
        }
        if (lead < 128) {
            i = i + 1;
            continue;
        }
        local need: long = 0;
        if ((lead >= 194) && (lead <= 223)) {
            need = 1;
        } else if ((lead >= 224) && (lead <= 239)) {
            need = 2;
        } else if ((lead >= 240) && (lead <= 244)) {
            need = 3;
        } else {
            return false;
        }
        loop (local k: long = 1; k <= need; k = k + 1) {
            local next: int = byteAt(data, size, i + k);
            if ((next < 128) || (next > 191)) {
                return false;
            }
        }
        i = i + need + 1;
    }
    return true;
}

# Whether `word` occurs case-insensitively in the first `limit` bytes.
frame containsFolded(data: string, size: long, word: string, limit: long) ret bool {
    local end: long = size;
    if (end > limit) {
        end = limit;
    }
    local length: long = 0;
    loop (word[length] != 0) {
        length = length + 1;
    }
    loop (local i: long = 0; (i + length) <= end; i = i + 1) {
        local matched: bool = true;
        loop (local k: long = 0; k < length; k = k + 1) {
            if (fileLower(data[i + k]) != word[k]) {
                matched = false;
                break;
            }
        }
        if (matched) {
            return true;
        }
    }
    return false;
}

frame textMime(data: string, size: long) ret string {
    local start: long = 0;
    if (startsWithBytes(data, size, 0, "\xEF\xBB\xBF")) {
        start = 3;
    }
    loop ((start < size) && ((data[start] == ' ') || (data[start] == '\t') || (data[start] == '\n') || (data[start] == '\r'))) {
        start = start + 1;
    }
    if (startsWithBytes(data, size, start, "<?xml")) {
        if (containsFolded(data, size, "<svg", 4096)) {
            return "image/svg+xml";
        }
        return "text/xml";
    }
    if (startsWithBytes(data, size, start, "<svg")) {
        return "image/svg+xml";
    }
    if (containsFolded(&data[start], size - start, "<!doctype html", 14) || containsFolded(&data[start], size - start, "<html", 5)) {
        return "text/html";
    }
    if (startsWithBytes(data, size, start, "{\\rtf")) {
        return "text/rtf";
    }
    return "text/plain";
}

# finfo's MIME type for the content's signature, text/plain for other
# text, application/x-empty when empty, else application/octet-stream.
frame sniffMime(data: string, size: long) ret string {
    if (size == 0) {
        return "application/x-empty";
    }
    if ((byteAt(data, size, 0) == 255) && (byteAt(data, size, 1) == 216) && (byteAt(data, size, 2) == 255)) {
        return "image/jpeg";
    }
    if (startsWithBytes(data, size, 0, "\x89PNG\r\n\x1A\n")) {
        return "image/png";
    }
    if (startsWithBytes(data, size, 0, "GIF87a") || startsWithBytes(data, size, 0, "GIF89a")) {
        return "image/gif";
    }
    if (startsWithBytes(data, size, 0, "BM") && (size >= 26)) {
        return "image/bmp";
    }
    if (startsWithBytes(data, size, 0, "RIFF") && startsWithBytes(data, size, 8, "WEBP")) {
        return "image/webp";
    }
    if (startsWithBytes(data, size, 0, "RIFF") && startsWithBytes(data, size, 8, "WAVE")) {
        return "audio/x-wav";
    }
    if (startsWithBytes(data, size, 0, "II*") && (byteAt(data, size, 3) == 0)) {
        return "image/tiff";
    }
    if (startsWithBytes(data, size, 0, "MM") && (byteAt(data, size, 2) == 0) && (byteAt(data, size, 3) == 42)) {
        return "image/tiff";
    }
    if ((size >= 6) && (byteAt(data, size, 0) == 0) && (byteAt(data, size, 1) == 0) && (byteAt(data, size, 2) == 1) && (byteAt(data, size, 3) == 0)) {
        return "image/vnd.microsoft.icon";
    }
    if (startsWithBytes(data, size, 4, "ftyp")) {
        if (startsWithBytes(data, size, 8, "heic") || startsWithBytes(data, size, 8, "heix")) {
            return "image/heic";
        }
        if (startsWithBytes(data, size, 8, "qt  ")) {
            return "video/quicktime";
        }
        if (startsWithBytes(data, size, 8, "M4A ")) {
            return "audio/x-m4a";
        }
        return "video/mp4";
    }
    if (startsWithBytes(data, size, 0, "%PDF-")) {
        return "application/pdf";
    }
    if (startsWithBytes(data, size, 0, "PK\x03\x04")) {
        return "application/zip";
    }
    if ((byteAt(data, size, 0) == 31) && (byteAt(data, size, 1) == 139)) {
        return "application/gzip";
    }
    if (startsWithBytes(data, size, 0, "7z") && (byteAt(data, size, 2) == 188) && (byteAt(data, size, 3) == 175)) {
        return "application/x-7z-compressed";
    }
    if (startsWithBytes(data, size, 0, "Rar!")) {
        return "application/x-rar";
    }
    if (startsWithBytes(data, size, 0, "ID3") || ((byteAt(data, size, 0) == 255) && ((byteAt(data, size, 1) & 224) == 224))) {
        return "audio/mpeg";
    }
    if (startsWithBytes(data, size, 0, "OggS")) {
        return "audio/ogg";
    }
    if ((byteAt(data, size, 0) == 26) && (byteAt(data, size, 1) == 69) && (byteAt(data, size, 2) == 223) && (byteAt(data, size, 3) == 163)) {
        return "video/webm";
    }
    if (looksLikeText(data, size)) {
        return textMime(data, size);
    }
    return "application/octet-stream";
}

global MIME_EXTENSIONS: string[50] = ["image/jpeg", "jpg", "image/png", "png", "image/gif", "gif", "image/bmp", "bmp", "image/webp", "webp", "audio/x-wav", "wav", "image/tiff", "tiff", "image/vnd.microsoft.icon", "ico", "image/heic", "heic", "video/quicktime", "mov", "audio/x-m4a", "m4a", "video/mp4", "mp4", "application/pdf", "pdf", "application/zip", "zip", "application/gzip", "gz", "application/x-7z-compressed", "7z", "application/x-rar", "rar", "audio/mpeg", "mpga", "audio/ogg", "oga", "video/webm", "webm", "image/svg+xml", "svg", "text/xml", "xml", "text/html", "html", "text/rtf", "rtf", "text/plain", "txt"];

# guessExtension(): Symfony MimeTypes' first extension for the sniffed
# type (so MP3 audio is "mpga"), or nullptr.
frame guessExtension(mime: string) ret string {
    loop (local i: int = 0; i < 50; i = i + 2) {
        if (strcmp(MIME_EXTENSIONS[i], mime) == 0) {
            return MIME_EXTENSIONS[i + 1];
        }
    }
    if (strcmp(mime, "application/octet-stream") == 0) {
        return "bin";
    }
    return nullptr;
}

frame readBig16(data: string, size: long, offset: long) ret long {
    return cast<long>((byteAt(data, size, offset) << 8) | byteAt(data, size, offset + 1));
}

frame readLittle16(data: string, size: long, offset: long) ret long {
    return cast<long>(byteAt(data, size, offset) | (byteAt(data, size, offset + 1) << 8));
}

frame readBig32(data: string, size: long, offset: long) ret long {
    return (readBig16(data, size, offset) << 16) | readBig16(data, size, offset + 2);
}

frame readLittle32(data: string, size: long, offset: long) ret long {
    return readLittle16(data, size, offset) | (readLittle16(data, size, offset + 2) << 16);
}

frame readLittle24(data: string, size: long, offset: long) ret long {
    return cast<long>(byteAt(data, size, offset) | (byteAt(data, size, offset + 1) << 8) | (byteAt(data, size, offset + 2) << 16));
}

# getimagesize(): stores the width and height of a JPEG, PNG, GIF, BMP or
# WebP image and returns true, or returns false.
frame imageSize(data: string, size: long, width: *long, height: *long) ret bool {
    local mime: string = sniffMime(data, size);
    if (strcmp(mime, "image/png") == 0) {
        if ((size < 24) || !startsWithBytes(data, size, 12, "IHDR")) {
            return false;
        }
        *width = readBig32(data, size, 16);
        *height = readBig32(data, size, 20);
        return true;
    }
    if (strcmp(mime, "image/gif") == 0) {
        if (size < 10) {
            return false;
        }
        *width = readLittle16(data, size, 6);
        *height = readLittle16(data, size, 8);
        return true;
    }
    if (strcmp(mime, "image/bmp") == 0) {
        local rawHeight: long = readLittle32(data, size, 22);
        if (rawHeight >= 2147483648) {
            rawHeight = 4294967296 - rawHeight;
        }
        *width = readLittle32(data, size, 18);
        *height = rawHeight;
        return true;
    }
    if (strcmp(mime, "image/webp") == 0) {
        if (startsWithBytes(data, size, 12, "VP8X") && (size >= 30)) {
            *width = readLittle24(data, size, 24) + 1;
            *height = readLittle24(data, size, 27) + 1;
            return true;
        }
        if (startsWithBytes(data, size, 12, "VP8L") && (size >= 25)) {
            local bits: long = readLittle32(data, size, 21);
            *width = (bits & 16383) + 1;
            *height = ((bits >> 14) & 16383) + 1;
            return true;
        }
        if (startsWithBytes(data, size, 12, "VP8 ") && (size >= 30)) {
            *width = readLittle16(data, size, 26) & 16383;
            *height = readLittle16(data, size, 28) & 16383;
            return true;
        }
        return false;
    }
    if (strcmp(mime, "image/jpeg") == 0) {
        local at: long = 2;
        loop ((at + 9) < size) {
            if (byteAt(data, size, at) != 255) {
                return false;
            }
            local marker: int = byteAt(data, size, at + 1);
            if (marker == 255) {
                at = at + 1;
                continue;
            }
            if ((marker == 216) || (marker == 1) || ((marker >= 208) && (marker <= 215))) {
                at = at + 2;
                continue;
            }
            local length: long = readBig16(data, size, at + 2);
            if ((marker >= 192) && (marker <= 207) && (marker != 196) && (marker != 200) && (marker != 204)) {
                *height = readBig16(data, size, at + 5);
                *width = readBig16(data, size, at + 7);
                return true;
            }
            if (length < 2) {
                return false;
            }
            at = at + 2 + length;
        }
        return false;
    }
    return false;
}
