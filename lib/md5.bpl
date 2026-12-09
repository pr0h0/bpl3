# MD5 message digests (RFC 1321)
#
# MD5 is broken for collision resistance; do not use it for signatures,
# passwords or new security designs. It remains in use for checksums and for
# keys and identifiers that existing formats define with it, such as PHP's
# md5().

export [Md5];

extern malloc(size: long) ret *void;
extern strlen(str: string) ret long;

# Streaming MD5: create a context with `Md5.new()`, call `update` any number
# of times, then `finish` to write the 16-byte digest. The static helpers
# `digest`, `hexBytes` and `hex` hash in one call.
struct Md5 {
    state: u32[4],
    block: u8[64],
    blockLength: int,
    totalLength: ulong,

    # A context ready for `update`.
    frame new() ret Md5 {
        local context: Md5;
        context.init();
        return context;
    }

    # Reset to the initial state, discarding any data added so far.
    frame init(this: *Md5) {
        this.state[0] = 0x67452301;
        this.state[1] = 0xefcdab89;
        this.state[2] = 0x98badcfe;
        this.state[3] = 0x10325476;
        this.blockLength = 0;
        this.totalLength = 0;
    }

    # Add `length` bytes from `data` to the message.
    frame update(this: *Md5, data: *u8, length: long) {
        if ((data == nullptr) || (length <= 0)) {
            return;
        }
        local i: long = 0;
        loop (i < length) {
            this.block[this.blockLength] = *(data + i);
            this.blockLength = this.blockLength + 1;
            if (this.blockLength == 64) {
                this.compress();
                this.blockLength = 0;
            }
            i = i + 1;
        }
        this.totalLength = this.totalLength + cast<ulong>(length);
    }

    # Pad the message and write the 16-byte digest to `digest`. Call `init`
    # before reusing the context.
    frame finish(this: *Md5, digest: *u8) {
        local bitLength: ulong = this.totalLength * cast<ulong>(8);
        this.block[this.blockLength] = cast<u8>(0x80);
        this.blockLength = this.blockLength + 1;
        if (this.blockLength > 56) {
            loop (this.blockLength < 64) {
                this.block[this.blockLength] = cast<u8>(0);
                this.blockLength = this.blockLength + 1;
            }
            this.compress();
            this.blockLength = 0;
        }
        loop (this.blockLength < 56) {
            this.block[this.blockLength] = cast<u8>(0);
            this.blockLength = this.blockLength + 1;
        }
        # The bit length, little-endian.
        local index: int = 0;
        loop (index < 8) {
            this.block[56 + index] = cast<u8>((bitLength >> cast<ulong>(8 * index)) & cast<ulong>(0xff));
            index = index + 1;
        }
        this.compress();

        local word: int = 0;
        loop (word < 4) {
            local value: u32 = this.state[word];
            *(digest + (word * 4)) = cast<u8>(value & cast<u32>(0xff));
            *(digest + (word * 4) + 1) = cast<u8>((value >> cast<u32>(8)) & cast<u32>(0xff));
            *(digest + (word * 4) + 2) = cast<u8>((value >> cast<u32>(16)) & cast<u32>(0xff));
            *(digest + (word * 4) + 3) = cast<u8>(value >> cast<u32>(24));
            word = word + 1;
        }
    }

    frame compress(this: *Md5) {
        local m: u32[16];
        local t: int = 0;
        loop (t < 16) {
            m[t] = cast<u32>(this.block[t * 4]) | (cast<u32>(this.block[(t * 4) + 1]) << cast<u32>(8)) | (cast<u32>(this.block[(t * 4) + 2]) << cast<u32>(16)) | (cast<u32>(this.block[(t * 4) + 3]) << cast<u32>(24));
            t = t + 1;
        }

        local a: u32 = this.state[0];
        local b: u32 = this.state[1];
        local c: u32 = this.state[2];
        local d: u32 = this.state[3];

        t = 0;
        loop (t < 64) {
            local f: u32 = 0;
            local g: int = 0;
            if (t < 16) {
                f = (b & c) | ((~b) & d);
                g = t;
            } else if (t < 32) {
                f = (d & b) | ((~d) & c);
                g = ((5 * t) + 1) % 16;
            } else if (t < 48) {
                f = b ^ c ^ d;
                g = ((3 * t) + 5) % 16;
            } else {
                f = c ^ (b | (~d));
                g = (7 * t) % 16;
            }
            local sum: u32 = a + f + Md5.constant(t) + m[g];
            a = d;
            d = c;
            c = b;
            b = b + Md5.rotl(sum, Md5.shift(t));
            t = t + 1;
        }

        this.state[0] = this.state[0] + a;
        this.state[1] = this.state[1] + b;
        this.state[2] = this.state[2] + c;
        this.state[3] = this.state[3] + d;
    }

    # The per-round rotation amounts.
    frame shift(round: int) ret int {
        local column: int = round % 4;
        if (round < 16) {
            if (column == 0) {
                return 7;
            }
            if (column == 1) {
                return 12;
            }
            if (column == 2) {
                return 17;
            }
            return 22;
        }
        if (round < 32) {
            if (column == 0) {
                return 5;
            }
            if (column == 1) {
                return 9;
            }
            if (column == 2) {
                return 14;
            }
            return 20;
        }
        if (round < 48) {
            if (column == 0) {
                return 4;
            }
            if (column == 1) {
                return 11;
            }
            if (column == 2) {
                return 16;
            }
            return 23;
        }
        if (column == 0) {
            return 6;
        }
        if (column == 1) {
            return 10;
        }
        if (column == 2) {
            return 15;
        }
        return 21;
    }

    # floor(abs(sin(round + 1)) * 2^32), RFC 1321's table T.
    frame constant(round: int) ret u32 {
        local table: u32[64] = [0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391];
        return table[round];
    }

    frame rotl(value: u32, bits: int) ret u32 {
        return (value << cast<u32>(bits)) | (value >> cast<u32>(32 - bits));
    }

    # Write the 16-byte digest of `length` bytes at `data` to `digest`.
    frame digest(data: *u8, length: long, digest: *u8) {
        local context: Md5 = Md5.new();
        context.update(data, length);
        context.finish(digest);
    }

    # Lowercase hex digest of the bytes at `data`. Returns a newly allocated
    # 32-character string (caller must free), or nullptr if allocation fails.
    frame hexBytes(data: *u8, length: long) ret string {
        local raw: u8[16];
        Md5.digest(data, length, &raw[0]);
        local output: *u8 = cast<*u8>(malloc(33));
        if (output == nullptr) {
            return cast<string>(nullptr);
        }
        local hexChars: *u8 = cast<*u8>("0123456789abcdef");
        local i: int = 0;
        loop (i < 16) {
            *(output + (i * 2)) = *(hexChars + cast<int>(raw[i] >> cast<u8>(4)));
            *(output + (i * 2) + 1) = *(hexChars + cast<int>(raw[i] & cast<u8>(0x0f)));
            i = i + 1;
        }
        *(output + 32) = cast<u8>(0);
        return cast<string>(output);
    }

    # Lowercase hex digest of a null-terminated string (caller must free),
    # as PHP's md5().
    frame hex(text: string) ret string {
        if (text == nullptr) {
            return Md5.hexBytes(nullptr, 0);
        }
        return Md5.hexBytes(cast<*u8>(text), strlen(text));
    }
}
