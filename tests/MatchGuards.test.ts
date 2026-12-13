import { describe, expect, test } from "bun:test";
import { expectCheckDiagnostics, runSpecModules } from "./helpers/languageSpec";

const PRELUDE = `extern printf(fmt: string, ...);
enum Option<T> { Some(T), None }
enum Color { Red, Green(int), Named { id: int, label: string } }

frame check(id: int, pass: bool) ret bool {
    printf("?%d ", id);
    return pass;
}
`;

function expectOutput(source: string, output: string): void {
  for (const level of [0, 3] as const) {
    const result = runSpecModules(
      { "main.bpl": PRELUDE + source },
      "main.bpl",
      level,
    );
    expect(result).toEqual({
      stdout: output,
      stderr: result.stderr,
      exitCode: 0,
    });
  }
}

describe("match guards", () => {
  // spec: R-MATCH-1
  test("literals, tuples and `_` run their guards in order", () => {
    expectOutput(
      `frame number(n: int, yes: bool) {
    match (n) {
        5 if check(1, yes) => printf("five\\n"),
        _ if check(2, n > 8) => printf("large\\n"),
        v if check(3, v > 6) => printf("middle\\n"),
        _ => printf("rest\\n"),
    }
}
frame pair(p: (int, int)) {
    match (p) {
        (5, y) if check(4, y > 9) => printf("first %d\\n", y),
        (5, 7) if check(5, false) => printf("wrong\\n"),
        (x, y) if check(6, x > y) => printf("falling\\n"),
        t if check(7, t.0 == 0) => printf("whole %d\\n", t.1),
        _ => printf("rest\\n"),
    }
}
frame text(s: string) ret int {
    return match (s) { "a" if check(8, s[1] == 'x') => 1, "a" => 2, _ if check(9, s[0] == 'b') => 3, _ => 4, };
}
frame main() ret int {
    number(5, true); number(5, false); number(7, true); number(9, true);
    pair((5, 10)); pair((5, 7)); pair((3, 2)); pair((0, 1));
    printf("%d\\n", text("a")); printf("%d\\n", text("b")); printf("%d\\n", text("c"));
    return 0;
}
`,
      [
        "?1 five",
        "?1 ?2 ?3 rest",
        "?2 ?3 middle",
        "?2 large",
        "?4 first 10",
        "?4 ?5 ?6 ?7 rest",
        "?6 falling",
        "?6 ?7 whole 1",
        "?8 2",
        "?9 3",
        "?9 4",
        "",
      ].join("\n"),
    );
  }, 120_000);

  // spec: R-MATCH-1
  test("an enum match tries a guarded `_` in its turn and goes on", () => {
    expectOutput(
      `frame show(c: Color, yes: bool) {
    match (c) {
        _ if check(1, yes) => printf("any\\n"),
        Color.Green(5) if check(2, false) => printf("wrong\\n"),
        Color.Green(n) if check(3, n > 5) => printf("green %d\\n", n),
        _ if check(4, false) => printf("wrong\\n"),
        Color.Named { id: 3, label: l } if check(5, l[0] == 'x') => printf("%s\\n", l),
        Color.Red => printf("red\\n"),
        _ => printf("rest\\n"),
    }
}
frame main() ret int {
    show(Color.Red, true); show(Color.Red, false);
    show(Color.Green(5), false); show(Color.Green(8), false);
    show(Color.Named { id: 3, label: "xyz" }, false);
    show(Color.Named { id: 4, label: "xyz" }, false);
    return 0;
}
`,
      [
        "?1 any",
        "?1 ?4 red",
        "?1 ?2 ?3 ?4 rest",
        "?1 ?3 green 8",
        "?1 ?4 ?5 xyz",
        "?1 ?4 rest",
        "",
      ].join("\n"),
    );
  }, 120_000);

  test("type patterns of an `Any` have guards and nested literals", () => {
    expectOutput(
      `frame show(a: Any) {
    match (a) {
        int(v) if check(1, v > 10) => printf("large %d\\n", v),
        int(5) => printf("five\\n"),
        int(v) => printf("int %d\\n", v),
        x if check(2, x is double) => printf("double\\n"),
        _ => printf("other\\n"),
    }
}
frame main() ret int {
    show(cast<Any>(11)); show(cast<Any>(5)); show(cast<Any>(6)); show(cast<Any>(1.5)); show(cast<Any>("s"));
    return 0;
}
`,
      "?1 large 11\n?1 five\n?1 int 6\n?2 double\n?2 other\n",
    );
  }, 120_000);
});

// spec: R-MATCH-3
test("enums inside tuples count toward exhaustiveness and reachability", () => {
  const program = (arms: string) => `enum Light { On(bool), Off }
frame both(p: (Light, bool)) ret int {
    return match (p) { ${arms} };
}
frame main() ret int { return both((Light.Off, true)); }
`;
  const wrap = (arms: string) => PRELUDE + program(arms);
  expectOutput(
    program(
      "(Light.On(true), _) => 1, (Light.On(false), x) if x => 2, (Light.On(false), _) => 3, (Light.Off, true) => 0, (Light.Off, false) => 5,",
    ),
    "",
  );
  expectCheckDiagnostics([
    {
      name: "missing-combination",
      source: wrap(
        "(Light.On(_), _) => 1, (Light.Off, true) => 0, (Light.Off, false) if check(1, true) => 5,",
      ),
      code: "BPL_MATCH_EXHAUSTIVENESS_MISMATCH",
      message: "Non-exhaustive match: missing default case (_)",
    },
    {
      name: "covered-arm",
      source: wrap(
        "(Light.On(x), _) => 1 + (x ? 1 : 0), (Light.On(true), false) => 2, _ => 3,",
      ),
      code: "BPL_MATCH_EXHAUSTIVENESS_MISMATCH",
      message:
        "Unreachable match arm: this value is already matched by an earlier arm",
    },
  ]);
}, 120_000);

describe("pattern variables", () => {
  // spec: R-MATCH-2
  test("enum patterns nest in tuple patterns", () => {
    expectOutput(
      `type Pair = (int, Option<int>);
frame pair(p: Pair) ret int {
    return match (p) {
        (1, Option.Some(2)) => 12,
        (1, Option.Some(x)) if x > 50 => x,
        (k, Option.Some(x)) => k * 100 + x,
        (_, Option.None) if p.0 == 7 => 7,
        (_, rest) => match (rest) { Option.Some(_) => 0, Option.None => -1, },
    };
}
frame same<T>(value: T, other: (T, Option<T>)) ret int {
    local first: int = match (value) { v if v == other.0 => 1, _ => 0, };
    return first + match (other) { (_, Option.Some(v)) if v == value => 10, _ => 20, };
}
frame main() ret int {
    printf("%d %d %d\\n", pair((1, Option<int>.Some(2))), pair((1, Option<int>.Some(60))), pair((2, Option<int>.Some(3))));
    printf("%d %d\\n", pair((7, Option<int>.None)), pair((8, Option<int>.None)));
    printf("%d %d\\n", same<int>(3, (3, Option<int>.Some(3))), same<long>(3, (4, Option<long>.None)));
    return 0;
}
`,
      "12 60 203\n7 -1\n11 20\n",
    );
    expectCheckDiagnostics([
      {
        name: "unknown-variant-in-tuple",
        source: `${PRELUDE}
frame main() ret int {
    return match ((1, Color.Red)) { (1, Color.Blue) => 1, _ => 0, };
}
`,
        message: "Unknown variant 'Blue' in enum 'Color'",
      },
    ]);
  }, 120_000);

  test("lambdas and deferred blocks capture them under outer names", () => {
    expectOutput(
      `frame main() ret int {
    local v: double = 1.5;
    local w: string = "outer";
    match (Option<int>.Some(7)) {
        Option.Some(v) => {
            local f: Lambda<int>() = || ret int { return v + 1; };
            defer { printf("late %d\\n", v); }
            printf("%d\\n", f());
        },
        _ => printf("none\\n"),
    }
    match ((3, 4)) {
        (v, w) if v < w => {
            local f: Lambda<int>() = || ret int { return v * w; };
            defer { printf("late %d %d\\n", v, w); }
            printf("%d\\n", f());
        },
        _ => printf("none\\n"),
    }
    match (42) {
        v => {
            local f: Lambda<int>() = || ret int { return v; };
            printf("%d\\n", f());
        },
    }
    printf("%.1f %s\\n", v, w);
    return 0;
}
`,
      "8\nlate 7\n12\nlate 3 4\n42\n1.5 outer\n",
    );
  }, 120_000);
});

// spec: R-ASM-6
test.skipIf(process.arch !== "x64")(
  "inline assembly uses pattern and captured variables",
  () => {
    const add = (from: string, to: string) =>
      `asm("intel") {\n mov eax, (${from})\n add eax, 100\n mov (=${to}), eax\n ["eax"]\n }`;
    expectOutput(
      `frame late(n: int) {
    local a: int = n;
    defer { ${add("a", "a")} printf("%d\\n", a); }
    a = a + 1;
}
frame main() ret int {
    local base: int = 40;
    local out: int = 0;
    local f: Lambda<int>() = || ret int { local sum: int = 0; ${add("base", "sum")} return sum; };
    match (Option<int>.Some(6)) { Option.Some(v) => { ${add("v", "out")} }, _ => {}, }
    printf("%d %d\\n", f(), out);
    late(5);
    return 0;
}
`,
      "140 106\n106\n",
    );
    expectCheckDiagnostics([
      {
        name: "asm-writes-capture",
        source: `${PRELUDE}
frame main() ret int {
    local a: int = 1;
    local f: Lambda<void>() = || ret void { ${add("a", "a")} };
    f();
    return a;
}
`,
        code: "BPL_CAPTURED_VALUE_ASSIGNED",
        message: "Cannot assign to captured variable 'a'",
      },
    ]);
  },
  120_000,
);
