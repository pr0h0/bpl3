# bpl-ip

IPv4 and IPv6 addresses for BPL. Parsing follows PHP's `FILTER_VALIDATE_IP`.
Range checks follow Symfony's `IpUtils::checkIp`, and private subnets follow
`IpUtils::isPrivateIp`. Text output matches glibc's `inet_ntop`. The package
has no native dependencies.

```bpl
import [Ip], [IpAddress] from "bpl-ip";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame main() ret int {
    local address: IpAddress;
    if (!Ip.parse("2001:0DB8:0:0:0:0:0:1", &address)) {
        return 1;
    }
    local text: String = address.toString();
    printf("%s v6=%d documentation=%d private=%d\n", text.data, cast<int>(address.isV6()), cast<int>(address.inRange("2001:db8::/32")), cast<int>(address.isPrivate()));
    text.destroy();
    printf("trusted=%d\n", cast<int>(Ip.inRanges("10.1.2.3", "192.168.0.0/16, 10.0.0.0/8")));
    return 0;
}
```

The example prints:

```text
2001:db8::1 v6=1 documentation=1 private=0
trusted=1
```

## Parsing

- `Ip.parse(text, &address)` accepts either family. `Ip.parseBytes(text,
length, &address)` parses the first `length` bytes.
- `IpAddress` has a `size` of 4 or 16 and keeps its `bytes` in network order.
- IPv4 is four decimal octets from 0 to 255. Each octet has one to three
  digits, and leading zeros are rejected (`01.2.3.4` is invalid).
- IPv6 is eight groups of one to four hex digits. A single `::` stands for
  one or more zero groups, and the last two groups may be written as dotted
  IPv4 (`::ffff:10.0.0.1`).
- Brackets, zone IDs (`%eth0`), prefixes and whitespace are rejected, as in
  PHP.
- `Ip.parseV4(text, length, out)` and `Ip.parseV6(text, length, out)` write
  4 or 16 bytes to `out`.
- `Ip.isValid`, `Ip.isV4` and `Ip.isV6` check a string, like
  `FILTER_VALIDATE_IP` with no flag, `FILTER_FLAG_IPV4` and
  `FILTER_FLAG_IPV6`.

## Ranges

- `address.inRange(range)` checks one address (`10.1.2.3`) or CIDR range
  (`10.0.0.0/8`, `fe80::/10`).
- An entry of the other family never matches. Neither does a prefix longer
  than the address or an empty prefix (`10.0.0.0/`).
- `address.inRanges(list)` checks a comma-separated list, ignoring spaces
  around entries.
- `Ip.inRange(text, range)` and `Ip.inRanges(text, list)` parse the address
  first and return false when it is invalid.
- `address.isPrivate()` and `Ip.isPrivate(text)` check `IP_PRIVATE_SUBNETS`,
  Symfony's list of private subnets: loopback, RFC 1918, link-local,
  `0.0.0.0/8`, `240.0.0.0/4`, `fc00::/7`, IPv4-mapped and `::`.

## Text

- `address.toString()` returns a new `String`.
- `address.appendTo(&builder)` appends to a `StringBuilder`.
- `Ip.normalize(text, &builder)` parses and appends in one step; it returns
  false, appending nothing, for an invalid address.
- IPv4 is written in dotted decimal.
- IPv6 is written in lowercase hex without leading zeros. The longest run of
  two or more zero groups becomes `::`; when runs tie, the first one wins.
- IPv4-mapped (`::ffff:1.2.3.4`) and IPv4-compatible (`::1.2.3.4`)
  addresses end in dotted decimal, as glibc writes them.
