# String format checks behind Laravel's validation rules: letters (alpha,
# alpha_num, alpha_dash), case, email, url, ip, mac_address, uuid, ulid,
# hex_color, and PHP-delimited regular expressions.

import [Regex] from "std/regex.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import [String] from "std/string.bpl";
import strcmp, strlen, strncmp from "std/c.bpl";

export utf8Length;
export utf8Decode;
export lettersMatch;
export textHasCase;
export passwordClasses;
export validEmail;
export validUrl;
export validIpv4;
export validIpv6;
export validMacAddress;
export validUuid;
export validUlid;
export validHexColor;
export compilePhpRegex;

# mb_strlen(): every byte that does not continue a UTF-8 sequence starts a
# character.
frame utf8Length(text: string) ret long {
    local count: long = 0;
    loop (local i: long = 0; text[i] != 0; i = i + 1) {
        if ((cast<int>(cast<u8>(text[i])) & 192) != 128) {
            count = count + 1;
        }
    }
    return count;
}

# Decodes the UTF-8 sequence at `*at`, advancing past it. Malformed bytes
# decode to -1 and advance by one.
frame utf8Decode(text: string, at: *int) ret int {
    local byte: int = cast<int>(cast<u8>(text[*at]));
    local extra: int = 0;
    local point: int = 0;
    if (byte < 128) {
        *at = *at + 1;
        return byte;
    }
    if ((byte & 224) == 192) {
        extra = 1;
        point = byte & 31;
    } else if ((byte & 240) == 224) {
        extra = 2;
        point = byte & 15;
    } else if ((byte & 248) == 240) {
        extra = 3;
        point = byte & 7;
    } else {
        *at = *at + 1;
        return -1;
    }
    loop (local k: int = 1; k <= extra; k = k + 1) {
        local next: int = cast<int>(cast<u8>(text[*at + k]));
        if ((next & 192) != 128) {
            *at = *at + 1;
            return -1;
        }
        point = (point << 6) | (next & 63);
    }
    *at = *at + extra + 1;
    return point;
}

frame isAsciiLetter(point: int) ret bool {
    return ((point >= 65) && (point <= 90)) || ((point >= 97) && (point <= 122));
}

frame isAsciiDigit(point: int) ret bool {
    return (point >= 48) && (point <= 57);
}

# An approximation of \pL\pM for characters outside ASCII: everything except
# the Latin-1 symbols, general punctuation, currency, arrows and math
# operators, box drawing and other symbol blocks, CJK punctuation and emoji.
frame isUnicodeLetter(point: int) ret bool {
    if (point < 128) {
        return isAsciiLetter(point);
    }
    if (point < 192) {
        return (point == 170) || (point == 181) || (point == 186);
    }
    if ((point == 215) || (point == 247)) {
        return false;
    }
    if ((point >= 8192) && (point <= 11263)) {
        return false;
    }
    if ((point >= 12288) && (point <= 12351)) {
        return false;
    }
    if ((point >= 65280) && (point <= 65295)) {
        return false;
    }
    if (point >= 126976) {
        return false;
    }
    return true;
}

# Unicode decimal digits outside ASCII that \pN accepts: Arabic-Indic,
# Devanagari and fullwidth digits.
frame isUnicodeDigit(point: int) ret bool {
    if (point < 128) {
        return isAsciiDigit(point);
    }
    return ((point >= 1632) && (point <= 1641)) || ((point >= 1776) && (point <= 1785)) || ((point >= 2406) && (point <= 2415)) || ((point >= 65296) && (point <= 65305));
}

# alpha (digits false, dash false), alpha_num (digits) and alpha_dash
# (digits and dash). `ascii` restricts letters and digits to ASCII.
frame lettersMatch(text: string, digits: bool, dash: bool, ascii: bool) ret bool {
    if (text[0] == 0) {
        return false;
    }
    local at: int = 0;
    loop (text[at] != 0) {
        local point: int = utf8Decode(text, &at);
        if (point < 0) {
            return false;
        }
        if (dash && ((point == 45) || (point == 95))) {
            continue;
        }
        if (ascii) {
            if (isAsciiLetter(point) || (digits && isAsciiDigit(point))) {
                continue;
            }
            return false;
        }
        if (isUnicodeDigit(point)) {
            if (digits) {
                continue;
            }
            return false;
        }
        if (!isUnicodeLetter(point)) {
            return false;
        }
    }
    return true;
}

# 1 for an uppercase letter, 2 for a lowercase one, 0 otherwise. Covers
# ASCII, Latin-1, Latin Extended-A, Greek and Cyrillic.
frame letterCase(point: int) ret int {
    if ((point >= 65) && (point <= 90)) {
        return 1;
    }
    if ((point >= 97) && (point <= 122)) {
        return 2;
    }
    if ((point >= 192) && (point <= 222) && (point != 215)) {
        return 1;
    }
    if ((point >= 223) && (point <= 255) && (point != 247)) {
        return 2;
    }
    if ((point >= 256) && (point <= 311)) {
        if ((point % 2) == 0) {
            return 1;
        }
        return 2;
    }
    if ((point >= 313) && (point <= 328)) {
        if ((point % 2) == 1) {
            return 1;
        }
        return 2;
    }
    if ((point >= 330) && (point <= 375)) {
        if ((point % 2) == 0) {
            return 1;
        }
        return 2;
    }
    if (point == 376) {
        return 1;
    }
    if ((point >= 377) && (point <= 382)) {
        if ((point % 2) == 1) {
            return 1;
        }
        return 2;
    }
    if (((point >= 913) && (point <= 939)) || ((point >= 1024) && (point <= 1071))) {
        return 1;
    }
    if (((point >= 945) && (point <= 974)) || ((point >= 1072) && (point <= 1119))) {
        return 2;
    }
    return 0;
}

# Whether `text` holds a letter of the given case (1 upper, 2 lower), so
# lowercase passes when no uppercase letter is present and vice versa.
frame textHasCase(text: string, wanted: int) ret bool {
    local at: int = 0;
    loop (text[at] != 0) {
        local point: int = utf8Decode(text, &at);
        if ((point >= 0) && (letterCase(point) == wanted)) {
            return true;
        }
    }
    return false;
}

# \pN outside the decimal digits: superscripts, Latin-1 fractions,
# super- and subscript digits, number forms (Roman numerals) and the
# enclosed and dingbat circled numbers.
frame isUnicodeNumber(point: int) ret bool {
    if (isUnicodeDigit(point)) {
        return true;
    }
    if ((point == 178) || (point == 179) || (point == 185) || ((point >= 188) && (point <= 190))) {
        return true;
    }
    return ((point >= 8304) && (point <= 8329)) || ((point >= 8528) && (point <= 8584)) || ((point >= 9312) && (point <= 9471)) || ((point >= 10102) && (point <= 10131));
}

# Password rule character classes of `text`: 1 when one line holds both a
# lowercase and an uppercase letter (/(\p{Ll}+.*\p{Lu})|(\p{Lu}+.*\p{Ll})/u,
# where "." stops at a newline), 2 a letter (\pL), 4 a number (\pN) and 8
# a separator, symbol or punctuation character (\p{Z}|\p{S}|\p{P}).
# Invalid UTF-8 matches nothing, as preg_match fails on it.
frame passwordClasses(text: string) ret int {
    local classes: int = 0;
    local lower: bool = false;
    local upper: bool = false;
    local at: int = 0;
    loop (text[at] != 0) {
        local point: int = utf8Decode(text, &at);
        if (point < 0) {
            return 0;
        }
        if (point == 10) {
            lower = false;
            upper = false;
            continue;
        }
        local letterKind: int = letterCase(point);
        if (letterKind == 1) {
            upper = true;
        } else if (letterKind == 2) {
            lower = true;
        }
        if (lower && upper) {
            classes = classes | 1;
        }
        if (point < 128) {
            if (isAsciiLetter(point)) {
                classes = classes | 2;
            } else if (isAsciiDigit(point)) {
                classes = classes | 4;
            } else if ((point >= 32) && (point < 127)) {
                classes = classes | 8;
            }
        } else if (isUnicodeNumber(point)) {
            classes = classes | 4;
        } else if (point >= 160) {
            if (isUnicodeLetter(point)) {
                classes = classes | 2;
            } else {
                classes = classes | 8;
            }
        }
    }
    return classes;
}

frame isAtext(ch: char) ret bool {
    local point: int = cast<int>(cast<u8>(ch));
    if ((point >= 128) || isAsciiLetter(point) || isAsciiDigit(point)) {
        return true;
    }
    local specials: string = "!#$%&'*+-/=?^_`{|}~";
    loop (local i: int = 0; specials[i] != 0; i = i + 1) {
        if (specials[i] == ch) {
            return true;
        }
    }
    return false;
}

# Local part: a dot-atom or a quoted string. `ascii` rejects bytes outside
# ASCII, as FILTER_VALIDATE_EMAIL does without FILTER_FLAG_EMAIL_UNICODE.
frame validLocalPart(text: string, start: int, end: int, ascii: bool) ret bool {
    if (end <= start) {
        return false;
    }
    if (text[start] == '"') {
        if (((end - start) < 2) || (text[end - 1] != '"')) {
            return false;
        }
        local i: int = start + 1;
        loop (i < (end - 1)) {
            local ch: char = text[i];
            if (ascii && (cast<int>(cast<u8>(ch)) >= 128)) {
                return false;
            }
            if (ch == '\\') {
                if ((i + 1) >= (end - 1)) {
                    return false;
                }
                i = i + 2;
                continue;
            }
            if ((ch == '"') || (ch == '\r') || (ch == '\n')) {
                return false;
            }
            i = i + 1;
        }
        return true;
    }
    if ((text[start] == '.') || (text[end - 1] == '.')) {
        return false;
    }
    loop (local i: int = start; i < end; i = i + 1) {
        local ch: char = text[i];
        if (ch == '.') {
            if (text[i + 1] == '.') {
                return false;
            }
            continue;
        }
        if (ascii && (cast<int>(cast<u8>(ch)) >= 128)) {
            return false;
        }
        if (!isAtext(ch)) {
            return false;
        }
    }
    return true;
}

frame validIpRange(text: string, start: int, end: int, six: bool) ret bool {
    local copy: StringBuilder = StringBuilder.new(64);
    local owner: *StringBuilder = &copy;
    defer owner.destroy();
    copy.appendBytes(&text[start], cast<long>(end - start));
    if (six) {
        return validIpv6(copy.toString());
    }
    return validIpv4(copy.toString());
}

# Domain labels separated by dots, each 1 to 63 bytes of letters, digits,
# hyphens (not at either end) or UTF-8, or an address literal in brackets.
# `dotted` requires a dot and a top-level label that starts with a letter.
frame validDomain(text: string, start: int, end: int, ascii: bool, dotted: bool) ret bool {
    if ((end <= start) || ((end - start) > 253)) {
        return false;
    }
    if (text[start] == '[') {
        if (text[end - 1] != ']') {
            return false;
        }
        if (strncmp(&text[start + 1], "IPv6:", 5) == 0) {
            return validIpRange(text, start + 6, end - 1, true);
        }
        return validIpRange(text, start + 1, end - 1, false);
    }
    local labelStart: int = start;
    local labels: int = 0;
    loop (local i: int = start; i <= end; i = i + 1) {
        if ((i < end) && (text[i] != '.')) {
            local point: int = cast<int>(cast<u8>(text[i]));
            if (point >= 128) {
                if (ascii) {
                    return false;
                }
                continue;
            }
            if (!(isAsciiLetter(point) || isAsciiDigit(point) || (point == 45))) {
                return false;
            }
            continue;
        }
        local length: int = i - labelStart;
        if ((length == 0) || (length > 63)) {
            return false;
        }
        if ((text[labelStart] == '-') || (text[i - 1] == '-')) {
            return false;
        }
        labels = labels + 1;
        if ((i == end) && dotted) {
            if ((labels < 2) || !isAsciiLetter(cast<int>(cast<u8>(text[labelStart])))) {
                return false;
            }
        }
        labelStart = i + 1;
    }
    return true;
}

# Email modes: "rfc" (the default) and "strict" follow RFC 5322 dot-atoms
# and quoted local parts with UTF-8 allowed; strict also rejects a local
# part over 64 bytes. "filter" and "filter_unicode" model
# FILTER_VALIDATE_EMAIL, which needs a dotted domain.
frame validEmail(text: string, mode: string) ret bool {
    local length: int = cast<int>(strlen(text));
    local at: int = -1;
    loop (local i: int = length - 1; i >= 0; i = i - 1) {
        if (text[i] == '@') {
            at = i;
            break;
        }
    }
    if ((at <= 0) || (at == (length - 1))) {
        return false;
    }
    local filter: bool = (strcmp(mode, "filter") == 0) || (strcmp(mode, "filter_unicode") == 0);
    local asciiLocal: bool = strcmp(mode, "filter") == 0;
    if ((filter || (strcmp(mode, "strict") == 0)) && (at > 64)) {
        return false;
    }
    if (filter && (length > 320)) {
        return false;
    }
    if (!validLocalPart(text, 0, at, asciiLocal)) {
        return false;
    }
    return validDomain(text, at + 1, length, filter, filter);
}

frame isUrlChar(ch: char, extra: string) ret bool {
    local point: int = cast<int>(cast<u8>(ch));
    if ((point >= 128) || isAsciiLetter(point) || isAsciiDigit(point)) {
        return true;
    }
    local common: string = "-._~!$&'()*+,;=:@";
    loop (local i: int = 0; common[i] != 0; i = i + 1) {
        if (common[i] == ch) {
            return true;
        }
    }
    loop (local i: int = 0; extra[i] != 0; i = i + 1) {
        if (extra[i] == ch) {
            return true;
        }
    }
    return false;
}

frame isHexDigit(ch: char) ret bool {
    return ((ch >= '0') && (ch <= '9')) || ((ch >= 'a') && (ch <= 'f')) || ((ch >= 'A') && (ch <= 'F'));
}

# Consumes URL characters (or %XX escapes) from `*at` while allowed.
frame skipUrlChars(text: string, at: *int, extra: string) ret bool {
    loop (text[*at] != 0) {
        local ch: char = text[*at];
        if (ch == '%') {
            if (!isHexDigit(text[*at + 1]) || !isHexDigit(text[*at + 2])) {
                return false;
            }
            *at = *at + 3;
            continue;
        }
        if (!isUrlChar(ch, extra)) {
            return true;
        }
        *at = *at + 1;
    }
    return true;
}

global URL_PROTOCOLS: string = "aaa,aaas,about,acap,acct,acd,acr,adiumxtra,adt,afp,afs,aim,amss,android,appdata,apt,ar,ark,attachment,aw,barion,beshare,bitcoin,bitcoincash,blob,bolo,browserext,calculator,callto,cap,cast,casts,chrome,chrome-extension,cid,coap,coap+tcp,coap+ws,coaps,coaps+tcp,coaps+ws,com-eventbrite-attendee,content,conti,crid,cvs,dab,data,dav,diaspora,dict,did,dis,dlna-playcontainer,dlna-playsingle,dns,dntp,dpp,drm,drop,dtn,dvb,ed2k,elsi,example,facetime,fax,feed,feedready,file,filesystem,finger,first-run-pen-experience,fish,fm,ftp,fuchsia-pkg,geo,gg,git,gizmoproject,go,gopher,graph,gtalk,h323,ham,hcap,hcp,http,https,hxxp,hxxps,hydrazone,iax,icap,icon,im,imap,info,iotdisco,ipn,ipp,ipps,irc,irc6,ircs,iris,iris.beep,iris.lwz,iris.xpc,iris.xpcs,isostore,itms,jabber,jar,jms,keyparc,lastfm,ldap,ldaps,leaptofrogans,lorawan,lvlt,magnet,mailserver,mailto,maps,market,message,mid,mms,modem,mongodb,moz,ms-access,ms-browser-extension,ms-calculator,ms-drive-to,ms-enrollment,ms-excel,ms-eyecontrolspeech,ms-gamebarservices,ms-gamingoverlay,ms-getoffice,ms-help,ms-infopath,ms-inputapp,ms-lockscreencomponent-config,ms-media-stream-id,ms-mixedrealitycapture,ms-mobileplans,ms-officeapp,ms-people,ms-project,ms-powerpoint,ms-publisher,ms-restoretabcompanion,ms-screenclip,ms-screensketch,ms-search,ms-search-repair,ms-secondary-screen-controller,ms-secondary-screen-setup,ms-settings,ms-settings-airplanemode,ms-settings-bluetooth,ms-settings-camera,ms-settings-cellular,ms-settings-cloudstorage,ms-settings-connectabledevices,ms-settings-displays-topology,ms-settings-emailandaccounts,ms-settings-language,ms-settings-location,ms-settings-lock,ms-settings-nfctransactions,ms-settings-notifications,ms-settings-power,ms-settings-privacy,ms-settings-proximity,ms-settings-screenrotation,ms-settings-wifi,ms-settings-workplace,ms-spd,ms-sttoverlay,ms-transit-to,ms-useractivityset,ms-virtualtouchpad,ms-visio,ms-walk-to,ms-whiteboard,ms-whiteboard-cmd,ms-word,msnim,msrp,msrps,mss,mtqp,mumble,mupdate,mvn,news,nfs,ni,nih,nntp,notes,ocf,oid,onenote,onenote-cmd,opaquelocktoken,openpgp4fpr,pack,palm,paparazzi,payto,pkcs11,platform,pop,pres,prospero,proxy,pwid,psyc,pttp,qb,query,redis,rediss,reload,res,resource,rmi,rsync,rtmfp,rtmp,rtsp,rtsps,rtspu,s3,secondlife,service,session,sftp,sgn,shttp,sieve,simpleledger,sip,sips,skype,smb,sms,smtp,snews,snmp,soap.beep,soap.beeps,soldat,spiffe,spotify,ssh,steam,stun,stuns,submit,svn,tag,teamspeak,tel,teliaeid,telnet,tftp,tg,things,thismessage,tip,tn3270,tool,ts3server,turn,turns,tv,udp,unreal,urn,ut2004,v-event,vemmi,ventrilo,videotex,vnc,view-source,wais,webcal,wpid,ws,wss,wtai,wyciwyg,xcon,xcon-userid,xfire,xmlrpc.beep,xmlrpc.beeps,xmpp,xri,ymsgr,z39.50,z39.50r,z39.50s";

# Whether `scheme` (length bytes, compared without case) is in the
# comma-separated `list`.
frame schemeListed(list: string, scheme: string, length: int) ret bool {
    local start: int = 0;
    loop (local i: int = 0; ; i = i + 1) {
        if ((list[i] == ',') || (list[i] == 0)) {
            if ((i - start) == length) {
                local same: bool = true;
                loop (local k: int = 0; k < length; k = k + 1) {
                    local ch: char = scheme[k];
                    if ((ch >= 'A') && (ch <= 'Z')) {
                        ch = ch + 32;
                    }
                    if (list[start + k] != ch) {
                        same = false;
                        break;
                    }
                }
                if (same) {
                    return true;
                }
            }
            if (list[i] == 0) {
                return false;
            }
            start = i + 1;
        }
    }
    return false;
}

frame isHostChar(ch: char) ret bool {
    local point: int = cast<int>(cast<u8>(ch));
    if ((point >= 128) || isAsciiLetter(point) || isAsciiDigit(point)) {
        return true;
    }
    local symbols: string = "-_.$+<=>^`|~";
    loop (local i: int = 0; symbols[i] != 0; i = i + 1) {
        if (symbols[i] == ch) {
            return true;
        }
    }
    return false;
}

# Str::isUrl(): a listed protocol (or one of `protocols`, comma-separated,
# when given), "://", optional user info, a host name, IPv4 or bracketed
# IPv6 address, an optional port, then path, query and fragment characters.
frame validUrl(text: string, protocols: string) ret bool {
    local colon: int = 0;
    loop ((text[colon] != 0) && (text[colon] != ':')) {
        colon = colon + 1;
    }
    if ((colon == 0) || (text[colon] != ':') || (text[colon + 1] != '/') || (text[colon + 2] != '/')) {
        return false;
    }
    local list: string = URL_PROTOCOLS;
    if ((protocols != nullptr) && (protocols[0] != 0)) {
        list = protocols;
    }
    if (!schemeListed(list, text, colon)) {
        return false;
    }
    local at: int = colon + 3;
    local hostStart: int = at;
    local scan: int = at;
    loop ((text[scan] != 0) && (text[scan] != '/') && (text[scan] != '?') && (text[scan] != '#')) {
        if (text[scan] == '@') {
            hostStart = scan + 1;
        }
        scan = scan + 1;
    }
    if (hostStart != at) {
        loop (local i: int = at; i < (hostStart - 1); i = i + 1) {
            local ch: char = text[i];
            if (ch == '%') {
                if (!isHexDigit(text[i + 1]) || !isHexDigit(text[i + 2])) {
                    return false;
                }
                i = i + 2;
                continue;
            }
            local point: int = cast<int>(cast<u8>(ch));
            if (!((point >= 128) || isAsciiLetter(point) || isAsciiDigit(point) || (ch == '_') || (ch == '.') || (ch == '-') || (ch == ':'))) {
                return false;
            }
        }
    }
    at = hostStart;
    if (text[at] == '[') {
        local close: int = at + 1;
        loop ((text[close] != 0) && (text[close] != ']')) {
            close = close + 1;
        }
        if ((text[close] != ']') || !validIpRange(text, at + 1, close, true)) {
            return false;
        }
        at = close + 1;
    } else {
        local start: int = at;
        loop (isHostChar(text[at])) {
            at = at + 1;
        }
        local end: int = at;
        if ((end > start) && (text[end - 1] == '.')) {
            end = end - 1;
        }
        if ((end - start) < 2) {
            return false;
        }
        local last: int = cast<int>(cast<u8>(text[end - 1]));
        if (!((last >= 128) || isAsciiLetter(last) || isAsciiDigit(last))) {
            return false;
        }
    }
    if (text[at] == ':') {
        at = at + 1;
        local digits: int = 0;
        loop ((text[at] >= '0') && (text[at] <= '9')) {
            at = at + 1;
            digits = digits + 1;
        }
        if (digits == 0) {
            return false;
        }
    }
    loop (text[at] == '/') {
        at = at + 1;
        if (!skipUrlChars(text, &at, "")) {
            return false;
        }
    }
    if (text[at] == '?') {
        at = at + 1;
        if (!skipUrlChars(text, &at, "[]/?")) {
            return false;
        }
    }
    if (text[at] == '#') {
        at = at + 1;
        if (!skipUrlChars(text, &at, "/?")) {
            return false;
        }
    }
    return text[at] == 0;
}

# FILTER_VALIDATE_IP with FILTER_FLAG_IPV4: four decimal octets without
# leading zeros.
frame validIpv4(text: string) ret bool {
    local at: int = 0;
    loop (local part: int = 0; part < 4; part = part + 1) {
        if (part > 0) {
            if (text[at] != '.') {
                return false;
            }
            at = at + 1;
        }
        local digits: int = 0;
        local value: int = 0;
        local first: char = text[at];
        loop ((text[at] >= '0') && (text[at] <= '9')) {
            value = (value * 10) + cast<int>(text[at] - '0');
            at = at + 1;
            digits = digits + 1;
            if (digits > 3) {
                return false;
            }
        }
        if ((digits == 0) || (value > 255) || ((first == '0') && (digits > 1))) {
            return false;
        }
    }
    return text[at] == 0;
}

# FILTER_VALIDATE_IP with FILTER_FLAG_IPV6: eight groups of up to four hex
# digits, one "::" for a run of zero groups, and an optional trailing IPv4.
frame validIpv6(text: string) ret bool {
    local length: int = cast<int>(strlen(text));
    if (length < 2) {
        return false;
    }
    local groups: int = 0;
    local compressed: bool = false;
    local at: int = 0;
    if ((text[0] == ':') && (text[1] == ':')) {
        compressed = true;
        at = 2;
        if (text[at] == 0) {
            return true;
        }
    } else if (text[0] == ':') {
        return false;
    }
    loop (text[at] != 0) {
        local start: int = at;
        loop (isHexDigit(text[at])) {
            at = at + 1;
        }
        local digits: int = at - start;
        if (text[at] == '.') {
            if ((groups > 6) || (!compressed && (groups != 6))) {
                return false;
            }
            return validIpv4(&text[start]);
        }
        if ((digits == 0) || (digits > 4)) {
            return false;
        }
        groups = groups + 1;
        if (text[at] == 0) {
            break;
        }
        if (text[at] != ':') {
            return false;
        }
        at = at + 1;
        if (text[at] == ':') {
            if (compressed) {
                return false;
            }
            compressed = true;
            at = at + 1;
            if (text[at] == 0) {
                break;
            }
        } else if (text[at] == 0) {
            return false;
        }
    }
    if (compressed) {
        return groups <= 7;
    }
    return groups == 8;
}

# FILTER_VALIDATE_MAC: six pairs of hex digits joined by ":" or "-", or
# three groups of four joined by ".", with one separator throughout.
frame validMacAddress(text: string) ret bool {
    local length: int = cast<int>(strlen(text));
    if (length == 14) {
        loop (local i: int = 0; i < 14; i = i + 1) {
            if ((i == 4) || (i == 9)) {
                if (text[i] != '.') {
                    return false;
                }
            } else if (!isHexDigit(text[i])) {
                return false;
            }
        }
        return true;
    }
    if (length != 17) {
        return false;
    }
    local separator: char = text[2];
    if ((separator != ':') && (separator != '-')) {
        return false;
    }
    loop (local i: int = 0; i < 17; i = i + 1) {
        if ((i % 3) == 2) {
            if (text[i] != separator) {
                return false;
            }
        } else if (!isHexDigit(text[i])) {
            return false;
        }
    }
    return true;
}

# Str::isUuid(): canonical 8-4-4-4-12 hex. `version` 0 to 8 checks the
# version digit (0 means the nil UUID), -2 requires the max UUID and -1
# accepts any version.
frame validUuid(text: string, version: int) ret bool {
    if (strlen(text) != 36) {
        return false;
    }
    loop (local i: int = 0; i < 36; i = i + 1) {
        if ((i == 8) || (i == 13) || (i == 18) || (i == 23)) {
            if (text[i] != '-') {
                return false;
            }
        } else if (!isHexDigit(text[i])) {
            return false;
        }
    }
    if (version == -1) {
        return true;
    }
    if ((version == -2) || (version == 0)) {
        local wanted: char = '0';
        if (version == -2) {
            wanted = 'f';
        }
        loop (local i: int = 0; i < 36; i = i + 1) {
            local ch: char = text[i];
            if ((ch >= 'A') && (ch <= 'F')) {
                ch = ch + 32;
            }
            if ((ch != '-') && (ch != wanted)) {
                return false;
            }
        }
        return true;
    }
    return cast<int>(text[14] - '0') == version;
}

# Str::isUlid(): 26 Crockford base32 characters, the first at most "7".
frame validUlid(text: string) ret bool {
    if (strlen(text) != 26) {
        return false;
    }
    if ((text[0] < '0') || (text[0] > '7')) {
        return false;
    }
    loop (local i: int = 0; i < 26; i = i + 1) {
        local ch: char = text[i];
        if ((ch >= 'a') && (ch <= 'z')) {
            ch = ch - 32;
        }
        local ok: bool = ((ch >= '0') && (ch <= '9')) || ((ch >= 'A') && (ch <= 'Z') && (ch != 'I') && (ch != 'L') && (ch != 'O') && (ch != 'U'));
        if (!ok) {
            return false;
        }
    }
    return true;
}

# "#" followed by 3, 4, 6 or 8 hex digits.
frame validHexColor(text: string) ret bool {
    if (text[0] != '#') {
        return false;
    }
    local length: int = cast<int>(strlen(text)) - 1;
    if ((length != 3) && (length != 4) && (length != 6) && (length != 8)) {
        return false;
    }
    loop (local i: int = 1; i <= length; i = i + 1) {
        if (!isHexDigit(text[i])) {
            return false;
        }
    }
    return true;
}

frame closingDelimiter(open: char) ret char {
    if (open == '(') {
        return ')';
    }
    if (open == '[') {
        return ']';
    }
    if (open == '{') {
        return '}';
    }
    if (open == '<') {
        return '>';
    }
    return open;
}

frame appendBothCases(out: *StringBuilder, ch: char) {
    out.appendChar(ch);
    if ((ch >= 'a') && (ch <= 'z')) {
        out.appendChar(ch - 32);
    } else if ((ch >= 'A') && (ch <= 'Z')) {
        out.appendChar(ch + 32);
    }
}

frame isLetterChar(ch: char) ret bool {
    return ((ch >= 'a') && (ch <= 'z')) || ((ch >= 'A') && (ch <= 'Z'));
}

frame otherCase(ch: char) ret char {
    if ((ch >= 'a') && (ch <= 'z')) {
        return ch - 32;
    }
    return ch + 32;
}

# Compiles a preg_match() pattern such as "/^[a-z]+$/i": the delimiters
# are stripped, \A, \z and \Z become anchors, the "i" modifier expands
# ASCII letters to both cases, "x" drops unescaped whitespace and comments,
# and "u" and "D" are accepted. Other modifiers throw, as do PCRE features
# std/regex lacks (lookaround, backreferences, \b, named groups).
frame compilePhpRegex(pattern: string) ret Regex {
    local at: int = 0;
    loop (phpRegexSpace(pattern[at])) {
        at = at + 1;
    }
    local open: char = pattern[at];
    if ((open == 0) || isLetterChar(open) || ((open >= '0') && (open <= '9')) || (open == '\\')) {
        throw "preg_match(): Delimiter must not be alphanumeric, backslash, or NUL";
    }
    local close: char = closingDelimiter(open);
    local end: int = cast<int>(strlen(pattern)) - 1;
    loop ((end > at) && (pattern[end] != close)) {
        end = end - 1;
    }
    if (end <= at) {
        throw "preg_match(): No ending delimiter found";
    }
    local caseless: bool = false;
    local extended: bool = false;
    loop (local i: int = end + 1; pattern[i] != 0; i = i + 1) {
        local flag: char = pattern[i];
        if (flag == 'i') {
            caseless = true;
        } else if (flag == 'x') {
            extended = true;
        } else if ((flag == 'u') || (flag == 'D') || (flag == '\n')) {
            continue;
        } else {
            throw "preg_match(): Unsupported regular expression modifier";
        }
    }
    local body: StringBuilder = StringBuilder.new(64);
    local owner: *StringBuilder = &body;
    defer owner.destroy();
    local inClass: bool = false;
    local i: int = at + 1;
    loop (i < end) {
        local ch: char = pattern[i];
        if (ch == '\\') {
            local next: char = pattern[i + 1];
            if (!inClass && (next == 'A')) {
                body.appendChar('^');
            } else if (!inClass && ((next == 'z') || (next == 'Z'))) {
                body.appendChar('$');
            } else if ((next == open) || (next == close)) {
                if (isLetterChar(next) || (next == ' ')) {
                    body.appendChar(next);
                } else {
                    body.appendChar('\\');
                    body.appendChar(next);
                }
            } else if ((next == 'b') || (next == 'B') || (next == 'G') || ((next >= '1') && (next <= '9')) || (next == 'k') || (next == 'p') || (next == 'P') || (next == 'X') || (next == 'K') || (next == 'R')) {
                throw "preg_match(): Unsupported regular expression escape";
            } else {
                body.appendChar('\\');
                body.appendChar(next);
            }
            i = i + 2;
            continue;
        }
        if (inClass) {
            if (ch == ']') {
                inClass = false;
                body.appendChar(ch);
            } else if (caseless && isLetterChar(ch) && (pattern[i + 1] == '-') && isLetterChar(pattern[i + 2])) {
                local high: char = pattern[i + 2];
                body.appendChar(ch);
                body.appendChar('-');
                body.appendChar(high);
                if ((((ch >= 'a') && (high <= 'z')) || ((ch <= 'Z') && (high >= 'A') && (high <= 'Z'))) && (ch <= high)) {
                    body.appendChar(otherCase(ch));
                    body.appendChar('-');
                    body.appendChar(otherCase(high));
                }
                i = i + 3;
                continue;
            } else if (caseless && isLetterChar(ch)) {
                appendBothCases(&body, ch);
            } else {
                body.appendChar(ch);
            }
            i = i + 1;
            continue;
        }
        if (extended && phpRegexSpace(ch)) {
            i = i + 1;
            continue;
        }
        if (extended && (ch == '#')) {
            loop ((i < end) && (pattern[i] != '\n')) {
                i = i + 1;
            }
            continue;
        }
        if (ch == '[') {
            inClass = true;
            body.appendChar(ch);
            if (pattern[i + 1] == '^') {
                body.appendChar('^');
                i = i + 1;
            }
            if (pattern[i + 1] == ']') {
                body.append("\\]");
                i = i + 1;
            }
            i = i + 1;
            continue;
        }
        if ((ch == '(') && (pattern[i + 1] == '?') && (pattern[i + 2] != ':')) {
            throw "preg_match(): Unsupported regular expression group";
        }
        if (caseless && isLetterChar(ch)) {
            body.appendChar('[');
            appendBothCases(&body, ch);
            body.appendChar(']');
        } else {
            body.appendChar(ch);
        }
        i = i + 1;
    }
    return Regex.compile(body.toString());
}

frame phpRegexSpace(ch: char) ret bool {
    return (ch == ' ') || (ch == '\t') || (ch == '\n') || (ch == '\r') || (ch == '\x0B') || (ch == '\x0C');
}
