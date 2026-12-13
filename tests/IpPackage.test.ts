import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;
const hasPython =
  spawnSync("python3", ["--version"], { timeout: 10_000 }).status === 0;

// Prints, for each argument: valid, v4, v6, private, then the normalized
// text (empty when invalid).
const PROGRAM = String.raw`import [Ip], [IpAddress] from "bpl-ip";
import [StringBuilder] from "std/string_builder.bpl";
import printf from "std/c.bpl";

frame main(argc: int, argv: *string) ret int {
    loop (local i: int = 1; i < argc; i = i + 1) {
        local out: StringBuilder = StringBuilder.new(64);
        local ok: bool = Ip.normalize(argv[i], &out);
        printf("%d%d%d%d %s\n", cast<int>(ok), cast<int>(Ip.isV4(argv[i])), cast<int>(Ip.isV6(argv[i])), cast<int>(Ip.isPrivate(argv[i])), out.toString());
        out.destroy();
    }
    local parsed: IpAddress;
    if (Ip.parse("10.1.2.3", &parsed)) {
        printf("ranges %d %d %d %d %d %d\n", cast<int>(parsed.inRange("10.0.0.0/8")), cast<int>(parsed.inRange("10.1.2.3")), cast<int>(parsed.inRange("10.0.0.0/33")), cast<int>(parsed.inRange("10.0.0.0/")), cast<int>(parsed.inRange("::/0")), cast<int>(parsed.inRanges(" 1.2.3.4 , 10.1.0.0/16")));
    }
    printf("v6 ranges %d %d %d\n", cast<int>(Ip.inRange("2001:db8::5", "2001:db8::/32")), cast<int>(Ip.inRange("2001:db9::5", "2001:db8::/32")), cast<int>(Ip.inRanges("fe80::1", "127.0.0.1,fe80::/10")));
    return 0;
}
`;

function run(args: string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "bpl-ip-package-"));
  try {
    const exe = buildNative(PROGRAM, dir, ["--clang-flag=-fsanitize=address"]);
    const result = spawnSync(exe, args, {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return result.stdout.trimEnd().split("\n");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

test.skipIf(skip)(
  "bpl-ip follows FILTER_VALIDATE_IP, IpUtils ranges and inet_ntop",
  () => {
    const cases: [string, string][] = [
      ["192.168.1.10", "1101 192.168.1.10"],
      ["8.8.8.8", "1100 8.8.8.8"],
      ["0.0.0.0", "1101 0.0.0.0"],
      ["255.255.255.255", "1101 255.255.255.255"],
      ["01.2.3.4", "0000 "],
      ["256.1.1.1", "0000 "],
      ["1.2.3", "0000 "],
      ["1.2.3.4.", "0000 "],
      [" 1.2.3.4", "0000 "],
      ["::", "1011 ::"],
      ["::1", "1011 ::1"],
      ["2001:0DB8:0000:0000:0000:0000:0000:0001", "1010 2001:db8::1"],
      ["2001:db8:0:0:1:0:0:1", "1010 2001:db8::1:0:0:1"],
      ["1:2:3:4:5:6:1.2.3.4", "1010 1:2:3:4:5:6:102:304"],
      // "::" stands for at least one group, so this is nine groups.
      ["1:2:3:4:5:6::1.2.3.4", "0000 "],
      ["1:2:3:4:5:6:7::", "1010 1:2:3:4:5:6:7:0"],
      ["::2:3:4:5:6:7:8", "1010 0:2:3:4:5:6:7:8"],
      ["::ffff:10.0.0.1", "1011 ::ffff:10.0.0.1"],
      ["::1.2.3.4", "1010 ::1.2.3.4"],
      ["fe80::1", "1011 fe80::1"],
      ["fd00::abcd", "1011 fd00::abcd"],
      [":1::", "0000 "],
      ["1::2::3", "0000 "],
      ["12345::", "0000 "],
      ["1:2:3:4:5:6:7:8:9", "0000 "],
      ["[::1]", "0000 "],
      ["fe80::1%eth0", "0000 "],
      ["", "0000 "],
    ];
    const lines = run(cases.map(([input]) => input));
    expect(lines.slice(0, cases.length)).toEqual(cases.map(([, out]) => out));
    expect(lines.slice(cases.length)).toEqual([
      "ranges 1 1 0 0 0 1",
      "v6 ranges 1 0 1",
    ]);
  },
);

test.skipIf(skip || !hasPython)(
  "bpl-ip writes IPv6 addresses as glibc's inet_ntop does",
  () => {
    // Addresses with runs of zero groups in every position, in their
    // uncompressed form, checked against Python's socket.inet_ntop.
    let seed = 12345;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    const inputs: string[] = [];
    for (let i = 0; i < 300; i++) {
      const words: number[] = [];
      for (let w = 0; w < 8; w++) {
        const roll = next() % 10;
        words.push(roll < 5 ? 0 : roll === 5 ? 0xffff : next() & 0xffff);
      }
      inputs.push(words.map((w) => w.toString(16)).join(":"));
    }
    inputs.push("0:0:0:0:0:ffff:102:304", "0:0:0:0:0:0:102:304");
    const oracle = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        "import socket,sys\nfor a in sys.argv[1:]:\n print(socket.inet_ntop(socket.AF_INET6, socket.inet_pton(socket.AF_INET6, a)))",
        ...inputs,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(oracle.status).toBe(0);
    const expected = oracle.stdout.trimEnd().split("\n");
    const lines = run(inputs).slice(0, inputs.length);
    expect(lines.map((line) => line.slice(5))).toEqual(expected);
  },
);
