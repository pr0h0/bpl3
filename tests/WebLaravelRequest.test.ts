import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's request inspection over Symfony's Request: the client IP
// chain through trusted proxies ("*", "**", CIDR ranges in IPv4 and IPv6,
// PRIVATE_SUBNETS, the trusted header set), isSecure, host/port/httpHost
// with X-Forwarded-Host/Port/Prefix, root/url/fullUrl with the normalized
// query string, path/decodedPath/segment/is/fullUrlIs, the ajax, pjax,
// prefetch, isJson, wantsJson and expectsJson flags, bearerToken, and
// Symfony's "Invalid Host" check.
const source = String.raw`import [Application], [Request] from "bpl-laravel";
import [RequestInfo], [TrustProxies] from "bpl-laravel/request";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf from "std/c.bpl";

frame show(app: *Application, label: string, peer: string, target: string, headers: string) {
    local raw: StringBuilder = StringBuilder.new(256);
    raw.append("GET ");
    raw.append(target);
    raw.append(" HTTP/1.1\r\n");
    raw.append(headers);
    raw.append("\r\n");
    local req: Request = app.http.parseRequest(raw.toString());
    raw.destroy();
    loop (local i: int = 0; i < 16; i = i + 1) {
        req.peer_ip[i] = peer[i];
        if (peer[i] == 0) {
            break;
        }
    }
    printf("== %s\n", label);
    local ips: Array<String> = RequestInfo.ips(&req);
    printf("ips:");
    loop (local i: int = 0; i < ips.len(); i = i + 1) {
        printf(" %s", ips.getRef(i).toString());
        ips.getRef(i).destroy();
    }
    ips.destroy();
    local ip: String = RequestInfo.ip(&req);
    printf("\nip=%s trusted=%d secure=%d scheme=%s\n", ip.toString(), cast<int>(RequestInfo.isFromTrustedProxy(&req)), cast<int>(RequestInfo.isSecure(&req)), RequestInfo.scheme(&req));
    ip.destroy();
    local valid: bool = true;
    try {
        local host: String = RequestInfo.host(&req);
        local httpHost: String = RequestInfo.httpHost(&req);
        local root: String = RequestInfo.root(&req);
        local url: String = RequestInfo.url(&req);
        local full: String = RequestInfo.fullUrl(&req);
        printf("host=%s port=%d httpHost=%s\nroot=%s\nurl=%s\nfull=%s\n", host.toString(), RequestInfo.port(&req), httpHost.toString(), root.toString(), url.toString(), full.toString());
        host.destroy();
        httpHost.destroy();
        root.destroy();
        url.destroy();
        full.destroy();
    } catch (message: string) {
        printf("error: %s\n", message);
        valid = false;
    }
    if (!valid) {
        req.destroy();
        return;
    }
    try {
        local path: String = RequestInfo.path(&req);
        local decoded: String = RequestInfo.decodedPath(&req);
        local second: String = RequestInfo.segment(&req, 2, "none");
        local fifth: String = RequestInfo.segment(&req, 5, "none");
        local query: String = RequestInfo.queryString(&req);
        local bearer: String = RequestInfo.bearerToken(&req);
        printf("path=%s decoded=%s seg2=%s seg5=%s query=%s\n", path.toString(), decoded.toString(), second.toString(), fifth.toString(), query.toString());
        printf("is(a/*)=%d is(x,b*)=%d fullUrlIs(*?*)=%d ajax=%d pjax=%d prefetch=%d isJson=%d wantsJson=%d any=%d expectsJson=%d bearer=[%s]\n", cast<int>(RequestInfo.pathIs(&req, "a/*")), cast<int>(RequestInfo.pathIs(&req, "x, b*")), cast<int>(RequestInfo.fullUrlIs(&req, "*?*")), cast<int>(RequestInfo.ajax(&req)), cast<int>(RequestInfo.pjax(&req)), cast<int>(RequestInfo.prefetch(&req)), cast<int>(RequestInfo.isJson(&req)), cast<int>(RequestInfo.wantsJson(&req)), cast<int>(RequestInfo.acceptsAnyContentType(&req)), cast<int>(RequestInfo.expectsJson(&req)), bearer.toString());
        path.destroy();
        decoded.destroy();
        second.destroy();
        fifth.destroy();
        query.destroy();
        bearer.destroy();
    } catch (message: string) {
        printf("error: %s\n", message);
    }
    req.destroy();
}

frame main() ret int {
    local app: Application = Application.new();
    show(&app, "untrusted", "10.0.0.5", "/a/b%20c/?z=1&a=2+3&a=4&b&10=x&9=y&k%5B%5D=v&k[]=w", "Host: Example.COM:8080\r\nX-Forwarded-For: 1.2.3.4\r\nX-Forwarded-Proto: https\r\nAccept: text/html;q=0.9, application/json\r\nAuthorization: Basic x, Bearer abc.def, more\r\n");
    TrustProxies.at("*");
    show(&app, "star", "10.0.0.5", "/", "Host: internal:9000\r\nX-Forwarded-For: 203.0.113.7, 198.51.100.2\r\nX-Forwarded-Proto: https\r\nX-Forwarded-Host: Shop.Example.com, other\r\nX-Forwarded-Port: 8443\r\nX-Forwarded-Prefix: /app/\r\nX-Requested-With: XMLHttpRequest\r\nContent-Type: application/vnd.api+json\r\n");
    show(&app, "star root query", "10.0.0.5", "/?b=2&a=1", "Host: internal\r\nX-Forwarded-Proto: on\r\nX-Requested-With: XMLHttpRequest\r\nX-PJAX: true\r\nPurpose: Prefetch\r\n");
    TrustProxies.at("10.0.0.0/8");
    show(&app, "cidr", "10.0.0.5", "/x", "Host: h\r\nX-Forwarded-For: 1.1.1.1, 10.0.0.9\r\n");
    show(&app, "cidr untrusted peer", "8.8.8.8", "/x", "Host: h\r\nX-Forwarded-For: 1.1.1.1\r\nX-Forwarded-Proto: https\r\n");
    TrustProxies.at("PRIVATE_SUBNETS");
    show(&app, "private", "192.168.1.1", "/x", "Host: [::1]:8080\r\nX-Forwarded-For: [2001:db8::1]:443, 172.16.5.5:80, bogus\r\n");
    TrustProxies.at("**");
    show(&app, "all trusted", "10.0.0.5", "/x", "Host: h\r\nX-Forwarded-For: 10.0.0.1\r\n");
    TrustProxies.at("10.0.0.5, 2001:db8::/32");
    show(&app, "ipv6 cidr", "10.0.0.5", "/x", "Host: h\r\nX-Forwarded-For: 2001:db8:1::2, 2606:4700::1111\r\n");
    TrustProxies.at("*");
    TrustProxies.withHeaders(TrustProxies.forFor());
    show(&app, "for only", "10.0.0.5", "/x", "Host: h\r\nX-Forwarded-For: 5.5.5.5\r\nX-Forwarded-Proto: https\r\n");
    TrustProxies.reset();
    show(&app, "bad host", "10.0.0.5", "/x", "Host: bad host\r\n");
    app.destroy();
    return 0;
}
`;

test.skipIf(skip)(
  "bpl-laravel request: Laravel's request helpers and TrustProxies",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-request-"));
    try {
      mkdirSync(join(dir, "main"));
      const exe = buildNative(source, join(dir, "main"), [
        "--clang-flag=-fsanitize=address",
        "--clang-flag=-l:libsqlite3.so.0",
      ]);
      const result = spawnSync(exe, [], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ASAN_OPTIONS: "detect_leaks=1",
        },
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(
        "== untrusted\n" +
          "ips: 10.0.0.5\n" +
          "ip=10.0.0.5 trusted=0 secure=0 scheme=http\n" +
          "host=example.com port=8080 httpHost=example.com:8080\n" +
          "root=http://example.com:8080\n" +
          "url=http://example.com:8080/a/b%20c\n" +
          "full=http://example.com:8080/a/b%20c?9=y&10=x&a=4&b=&k%5B0%5D=v&k%5B1%5D=w&z=1\n" +
          "path=a/b%20c decoded=a/b c seg2=b c seg5=none query=9=y&10=x&a=4&b=&k%5B0%5D=v&k%5B1%5D=w&z=1\n" +
          "is(a/*)=1 is(x,b*)=0 fullUrlIs(*?*)=1 ajax=0 pjax=0 prefetch=0 isJson=0 wantsJson=1 any=0 expectsJson=1 bearer=[abc.def]\n" +
          "== star\n" +
          "ips: 198.51.100.2 203.0.113.7\n" +
          "ip=198.51.100.2 trusted=1 secure=1 scheme=https\n" +
          "host=shop.example.com port=8443 httpHost=shop.example.com:8443\n" +
          "root=https://shop.example.com:8443/app\n" +
          "url=https://shop.example.com:8443/app\n" +
          "full=https://shop.example.com:8443/app\n" +
          "path=/ decoded=/ seg2=none seg5=none query=\n" +
          "is(a/*)=0 is(x,b*)=0 fullUrlIs(*?*)=0 ajax=1 pjax=0 prefetch=0 isJson=1 wantsJson=0 any=1 expectsJson=1 bearer=[]\n" +
          "== star root query\n" +
          "ips: 10.0.0.5\n" +
          "ip=10.0.0.5 trusted=1 secure=1 scheme=https\n" +
          "host=internal port=443 httpHost=internal\n" +
          "root=https://internal\n" +
          "url=https://internal\n" +
          "full=https://internal/?a=1&b=2\n" +
          "path=/ decoded=/ seg2=none seg5=none query=a=1&b=2\n" +
          "is(a/*)=0 is(x,b*)=0 fullUrlIs(*?*)=1 ajax=1 pjax=1 prefetch=1 isJson=0 wantsJson=0 any=1 expectsJson=0 bearer=[]\n" +
          "== cidr\n" +
          "ips: 1.1.1.1\n" +
          "ip=1.1.1.1 trusted=1 secure=0 scheme=http\n" +
          "host=h port=80 httpHost=h\n" +
          "root=http://h\n" +
          "url=http://h/x\n" +
          "full=http://h/x\n" +
          "path=x decoded=x seg2=none seg5=none query=\n" +
          "is(a/*)=0 is(x,b*)=1 fullUrlIs(*?*)=0 ajax=0 pjax=0 prefetch=0 isJson=0 wantsJson=0 any=1 expectsJson=0 bearer=[]\n" +
          "== cidr untrusted peer\n" +
          "ips: 8.8.8.8\n" +
          "ip=8.8.8.8 trusted=0 secure=0 scheme=http\n" +
          "host=h port=80 httpHost=h\n" +
          "root=http://h\n" +
          "url=http://h/x\n" +
          "full=http://h/x\n" +
          "path=x decoded=x seg2=none seg5=none query=\n" +
          "is(a/*)=0 is(x,b*)=1 fullUrlIs(*?*)=0 ajax=0 pjax=0 prefetch=0 isJson=0 wantsJson=0 any=1 expectsJson=0 bearer=[]\n" +
          "== private\n" +
          "ips: 2001:db8::1\n" +
          "ip=2001:db8::1 trusted=1 secure=0 scheme=http\n" +
          "host=[::1] port=8080 httpHost=[::1]:8080\n" +
          "root=http://[::1]:8080\n" +
          "url=http://[::1]:8080/x\n" +
          "full=http://[::1]:8080/x\n" +
          "path=x decoded=x seg2=none seg5=none query=\n" +
          "is(a/*)=0 is(x,b*)=1 fullUrlIs(*?*)=0 ajax=0 pjax=0 prefetch=0 isJson=0 wantsJson=0 any=1 expectsJson=0 bearer=[]\n" +
          "== all trusted\n" +
          "ips: 10.0.0.1\n" +
          "ip=10.0.0.1 trusted=1 secure=0 scheme=http\n" +
          "host=h port=80 httpHost=h\n" +
          "root=http://h\n" +
          "url=http://h/x\n" +
          "full=http://h/x\n" +
          "path=x decoded=x seg2=none seg5=none query=\n" +
          "is(a/*)=0 is(x,b*)=1 fullUrlIs(*?*)=0 ajax=0 pjax=0 prefetch=0 isJson=0 wantsJson=0 any=1 expectsJson=0 bearer=[]\n" +
          "== ipv6 cidr\n" +
          "ips: 2606:4700::1111\n" +
          "ip=2606:4700::1111 trusted=1 secure=0 scheme=http\n" +
          "host=h port=80 httpHost=h\n" +
          "root=http://h\n" +
          "url=http://h/x\n" +
          "full=http://h/x\n" +
          "path=x decoded=x seg2=none seg5=none query=\n" +
          "is(a/*)=0 is(x,b*)=1 fullUrlIs(*?*)=0 ajax=0 pjax=0 prefetch=0 isJson=0 wantsJson=0 any=1 expectsJson=0 bearer=[]\n" +
          "== for only\n" +
          "ips: 5.5.5.5\n" +
          "ip=5.5.5.5 trusted=1 secure=0 scheme=http\n" +
          "host=h port=80 httpHost=h\n" +
          "root=http://h\n" +
          "url=http://h/x\n" +
          "full=http://h/x\n" +
          "path=x decoded=x seg2=none seg5=none query=\n" +
          "is(a/*)=0 is(x,b*)=1 fullUrlIs(*?*)=0 ajax=0 pjax=0 prefetch=0 isJson=0 wantsJson=0 any=1 expectsJson=0 bearer=[]\n" +
          "== bad host\n" +
          "ips: 10.0.0.5\n" +
          "ip=10.0.0.5 trusted=0 secure=0 scheme=http\n" +
          'error: Invalid Host "bad host".\n',
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
