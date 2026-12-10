# IPv4 and IPv6 addresses: PHP's FILTER_VALIDATE_IP syntax, CIDR ranges as
# Symfony's IpUtils checks them, the private and reserved subnets, and the
# text form inet_ntop writes.

import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strlen from "std/c.bpl";

export [IpAddress];
export [Ip];
export IP_PRIVATE_SUBNETS;

# Symfony's IpUtils::PRIVATE_SUBNETS: loopback, RFC 1918, link-local,
# "this network", reserved, unique local, IPv4-mapped and unspecified.
global IP_PRIVATE_SUBNETS: string = "127.0.0.0/8,10.0.0.0/8,192.168.0.0/16,172.16.0.0/12,169.254.0.0/16,0.0.0.0/8,240.0.0.0/4,::1/128,fc00::/7,fe80::/10,::ffff:0:0/96,::/128";

frame ipHexValue(ch: char) ret int {
    if ((ch >= '0') && (ch <= '9')) {
        return cast<int>(ch - '0');
    }
    if ((ch >= 'a') && (ch <= 'f')) {
        return cast<int>(ch - 'a') + 10;
    }
    if ((ch >= 'A') && (ch <= 'F')) {
        return cast<int>(ch - 'A') + 10;
    }
    return -1;
}

frame ipAppendHex(out: *StringBuilder, value: int) {
    local digits: string = "0123456789abcdef";
    local started: bool = false;
    loop (local shift: int = 12; shift >= 0; shift = shift - 4) {
        local digit: int = (value >> shift) & 15;
        if (started || (digit != 0) || (shift == 0)) {
            out.appendChar(digits[digit]);
            started = true;
        }
    }
}

# A parsed address: `size` is 4 (IPv4) or 16 (IPv6), and `bytes` holds the
# address in network order.
struct IpAddress {
    size: int,
    bytes: u8[16],

    frame isV4(this: *IpAddress) ret bool {
        return this.size == 4;
    }

    frame isV6(this: *IpAddress) ret bool {
        return this.size == 16;
    }

    # Whether the first `bits` bits equal those of `other`, which must be
    # the same family. `bits` past the address length compares everything.
    frame samePrefix(this: *IpAddress, other: *IpAddress, bits: int) ret bool {
        if (this.size != other.size) {
            return false;
        }
        loop (local i: int = 0; i < this.size; i = i + 1) {
            local keep: int = bits - (i * 8);
            if (keep <= 0) {
                return true;
            }
            local mask: int = 255;
            if (keep < 8) {
                mask = (255 << (8 - keep)) & 255;
            }
            if ((cast<int>(this.bytes[i]) & mask) != (cast<int>(other.bytes[i]) & mask)) {
                return false;
            }
        }
        return true;
    }

    # IpUtils::checkIp for one entry: an address or a CIDR range
    # ("10.0.0.0/8", "fe80::/10") of the same family. A malformed entry, a
    # prefix past the address length or another family never matches.
    frame inRange(this: *IpAddress, range: string) ret bool {
        if (range == nullptr) {
            return false;
        }
        return this.inRangeBytes(range, cast<int>(strlen(range)));
    }

    # inRange for the first `length` bytes of `range`.
    frame inRangeBytes(this: *IpAddress, range: string, length: int) ret bool {
        local slash: int = -1;
        loop (local i: int = 0; i < length; i = i + 1) {
            if (range[i] == '/') {
                slash = i;
            }
        }
        local addressLength: int = length;
        local bits: int = this.size * 8;
        if (slash >= 0) {
            addressLength = slash;
            if (slash == (length - 1)) {
                return false;
            }
            bits = 0;
            loop (local i: int = slash + 1; i < length; i = i + 1) {
                if ((range[i] < '0') || (range[i] > '9') || (bits > 1000)) {
                    return false;
                }
                bits = (bits * 10) + cast<int>(range[i] - '0');
            }
            if (bits > (this.size * 8)) {
                return false;
            }
        }
        local network: IpAddress;
        if (!Ip.parseBytes(range, addressLength, &network)) {
            return false;
        }
        return this.samePrefix(&network, bits);
    }

    # Whether the address is in any entry of a comma-separated list of
    # addresses and ranges. Spaces around entries are ignored.
    frame inRanges(this: *IpAddress, list: string) ret bool {
        if (list == nullptr) {
            return false;
        }
        local start: int = 0;
        loop (local i: int = 0; ; i = i + 1) {
            if ((list[i] == ',') || (list[i] == 0)) {
                local first: int = start;
                local to: int = i;
                loop ((first < to) && (list[first] == ' ')) {
                    first = first + 1;
                }
                loop ((to > first) && (list[to - 1] == ' ')) {
                    to = to - 1;
                }
                if ((to > first) && this.inRangeBytes(cast<string>(cast<*u8>(list) + first), to - first)) {
                    return true;
                }
                start = i + 1;
                if (list[i] == 0) {
                    break;
                }
            }
        }
        return false;
    }

    # IpUtils::isPrivateIp: in one of IP_PRIVATE_SUBNETS.
    frame isPrivate(this: *IpAddress) ret bool {
        return this.inRanges(IP_PRIVATE_SUBNETS);
    }

    # The text inet_ntop writes: dotted decimal, or lowercase IPv6 with the
    # longest run of two or more zero groups (the first of equal runs) as
    # "::". IPv4-mapped ("::ffff:1.2.3.4") and IPv4-compatible
    # ("::1.2.3.4") addresses end in dotted decimal, as glibc writes them.
    frame toString(this: *IpAddress) ret String {
        local out: StringBuilder = StringBuilder.new(48);
        this.appendTo(&out);
        local text: String = String.new(out.toString());
        out.destroy();
        return text;
    }

    frame appendTo(this: *IpAddress, out: *StringBuilder) {
        if (this.size == 4) {
            this.appendDotted(out, 0);
            return;
        }
        local words: int[8];
        loop (local i: int = 0; i < 8; i = i + 1) {
            words[i] = (cast<int>(this.bytes[i * 2]) << 8) | cast<int>(this.bytes[(i * 2) + 1]);
        }
        local best: int = -1;
        local bestLength: int = 0;
        local scan: int = 0;
        loop (scan < 8) {
            if (words[scan] != 0) {
                scan = scan + 1;
                continue;
            }
            local run: int = scan;
            loop ((run < 8) && (words[run] == 0)) {
                run = run + 1;
            }
            if (((run - scan) >= 2) && ((run - scan) > bestLength)) {
                best = scan;
                bestLength = run - scan;
            }
            scan = run;
        }
        local i: int = 0;
        loop (i < 8) {
            if (i == best) {
                out.append("::");
                i = i + bestLength;
                continue;
            }
            if ((i > 0) && (i != (best + bestLength))) {
                out.appendChar(':');
            }
            if ((i == 6) && (best == 0) && ((bestLength == 6) || ((bestLength == 5) && (words[5] == 65535)))) {
                this.appendDotted(out, 12);
                return;
            }
            ipAppendHex(out, words[i]);
            i = i + 1;
        }
    }

    frame appendDotted(this: *IpAddress, out: *StringBuilder, offset: int) {
        loop (local i: int = 0; i < 4; i = i + 1) {
            if (i > 0) {
                out.appendChar('.');
            }
            out.appendLong(cast<long>(this.bytes[offset + i]));
        }
    }
}

struct Ip {
    # Parses an IPv4 or IPv6 address in FILTER_VALIDATE_IP's syntax.
    frame parse(text: string, out: *IpAddress) ret bool {
        if (text == nullptr) {
            return false;
        }
        return Ip.parseBytes(text, cast<int>(strlen(text)), out);
    }

    # parse for the first `length` bytes of `text`.
    frame parseBytes(text: string, length: int, out: *IpAddress) ret bool {
        if (Ip.parseV4(text, length, &out.bytes[0])) {
            out.size = 4;
            return true;
        }
        if (Ip.parseV6(text, length, &out.bytes[0])) {
            out.size = 16;
            return true;
        }
        return false;
    }

    # FILTER_FLAG_IPV4: four decimal octets of one to three digits, 0-255,
    # without leading zeros. Writes four bytes to `out`.
    frame parseV4(text: string, length: int, out: *u8) ret bool {
        local at: int = 0;
        loop (local part: int = 0; part < 4; part = part + 1) {
            if (part > 0) {
                if ((at >= length) || (text[at] != '.')) {
                    return false;
                }
                at = at + 1;
            }
            local start: int = at;
            local value: int = 0;
            loop ((at < length) && (text[at] >= '0') && (text[at] <= '9') && ((at - start) < 4)) {
                value = (value * 10) + cast<int>(text[at] - '0');
                at = at + 1;
            }
            local digits: int = at - start;
            if ((digits == 0) || (digits > 3) || (value > 255) || ((digits > 1) && (text[start] == '0'))) {
                return false;
            }
            out[part] = cast<u8>(value);
        }
        return at == length;
    }

    # FILTER_FLAG_IPV6: eight groups of one to four hex digits, one "::"
    # standing for one or more zero groups, and an optional trailing IPv4
    # address for the last two groups. Writes sixteen bytes to `out`.
    frame parseV6(text: string, length: int, out: *u8) ret bool {
        local groups: int[8];
        local count: int = 0;
        local gap: int = -1;
        local at: int = 0;
        if ((length >= 2) && (text[0] == ':') && (text[1] == ':')) {
            gap = 0;
            at = 2;
            if (at == length) {
                loop (local i: int = 0; i < 16; i = i + 1) {
                    out[i] = 0;
                }
                return true;
            }
        } else if ((length > 0) && (text[0] == ':')) {
            return false;
        }
        loop (at < length) {
            local dotted: bool = false;
            loop (local scan: int = at; (scan < length) && (text[scan] != ':'); scan = scan + 1) {
                if (text[scan] == '.') {
                    dotted = true;
                }
            }
            if (dotted) {
                local four: u8[4];
                if ((count > 6) || !Ip.parseV4(cast<string>(cast<*u8>(text) + at), length - at, &four[0])) {
                    return false;
                }
                groups[count] = (cast<int>(four[0]) << 8) | cast<int>(four[1]);
                groups[count + 1] = (cast<int>(four[2]) << 8) | cast<int>(four[3]);
                count = count + 2;
                at = length;
                break;
            }
            local value: int = 0;
            local digits: int = 0;
            loop ((at < length) && (ipHexValue(text[at]) >= 0)) {
                value = (value * 16) + ipHexValue(text[at]);
                digits = digits + 1;
                at = at + 1;
            }
            if ((digits == 0) || (digits > 4) || (count >= 8)) {
                return false;
            }
            groups[count] = value;
            count = count + 1;
            if (at == length) {
                break;
            }
            if (text[at] != ':') {
                return false;
            }
            at = at + 1;
            if ((at < length) && (text[at] == ':')) {
                if (gap >= 0) {
                    return false;
                }
                gap = count;
                at = at + 1;
                if (at == length) {
                    break;
                }
            } else if (at == length) {
                return false;
            }
        }
        if (((gap < 0) && (count != 8)) || ((gap >= 0) && (count > 7))) {
            return false;
        }
        local full: int[8];
        local missing: int = 8 - count;
        local target: int = 0;
        loop (local i: int = 0; i < count; i = i + 1) {
            if (i == gap) {
                loop (local z: int = 0; z < missing; z = z + 1) {
                    full[target] = 0;
                    target = target + 1;
                }
            }
            full[target] = groups[i];
            target = target + 1;
        }
        if (gap == count) {
            loop (local z: int = 0; z < missing; z = z + 1) {
                full[target] = 0;
                target = target + 1;
            }
        }
        loop (local i: int = 0; i < 8; i = i + 1) {
            out[i * 2] = cast<u8>(full[i] >> 8);
            out[(i * 2) + 1] = cast<u8>(full[i] & 255);
        }
        return true;
    }

    # FILTER_VALIDATE_IP without flags.
    frame isValid(text: string) ret bool {
        local address: IpAddress;
        return Ip.parse(text, &address);
    }

    # FILTER_VALIDATE_IP with FILTER_FLAG_IPV4.
    frame isV4(text: string) ret bool {
        if (text == nullptr) {
            return false;
        }
        local bytes: u8[4];
        return Ip.parseV4(text, cast<int>(strlen(text)), &bytes[0]);
    }

    # FILTER_VALIDATE_IP with FILTER_FLAG_IPV6.
    frame isV6(text: string) ret bool {
        if (text == nullptr) {
            return false;
        }
        local bytes: u8[16];
        return Ip.parseV6(text, cast<int>(strlen(text)), &bytes[0]);
    }

    # IpUtils::checkIp($address, $range) for one address or CIDR range.
    frame inRange(address: string, range: string) ret bool {
        local parsed: IpAddress;
        return Ip.parse(address, &parsed) && parsed.inRange(range);
    }

    # IpUtils::checkIp($address, $ranges) for a comma-separated list.
    frame inRanges(address: string, list: string) ret bool {
        local parsed: IpAddress;
        return Ip.parse(address, &parsed) && parsed.inRanges(list);
    }

    # IpUtils::isPrivateIp.
    frame isPrivate(address: string) ret bool {
        local parsed: IpAddress;
        return Ip.parse(address, &parsed) && parsed.isPrivate();
    }

    # Appends the address in inet_ntop's form ("2001:db8::1"). Returns false,
    # appending nothing, when `text` is not an address.
    frame normalize(text: string, out: *StringBuilder) ret bool {
        local parsed: IpAddress;
        if (!Ip.parse(text, &parsed)) {
            return false;
        }
        parsed.appendTo(out);
        return true;
    }
}
