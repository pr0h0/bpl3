import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Compiler } from "../compiler";
import { checkDebugInfo } from "../fuzz/debugInfoCheck";

function debugIr(source: string, filePath = "debug.bpl", target?: string) {
  const result = new Compiler({
    filePath,
    resolveImports: true,
    dwarf: true,
    target: target ?? "x86_64-unknown-linux-gnu",
    requireEntryPoint: true,
  }).compile(source);
  expect(result.errors ?? []).toEqual([]);
  return result.output!;
}

/** Reads metadata nodes, following references by field name. */
class Metadata {
  private readonly nodes = new Map<string, string>();

  constructor(llvmIR: string) {
    for (const match of llvmIR.matchAll(/^(!\d+) = (?:distinct )?(.*)$/gm))
      this.nodes.set(match[1]!, match[2]!);
  }

  private follow(node: string, field: string): string {
    return this.nodes.get(
      new RegExp(`\\b${field}: (!\\d+)`).exec(node)?.[1] ?? "",
    )!;
  }

  variable(name: string): string {
    const node = [...this.nodes.values()].find((text) =>
      text.startsWith(`!DILocalVariable(name: "_${name}"`),
    )!;
    return this.follow(node, "type");
  }

  /** Each local variable on a line as `name: type`, with its scope's kind. */
  locals(line: number): string[] {
    return [...this.nodes.values()]
      .filter(
        (text) =>
          text.startsWith("!DILocalVariable") &&
          text.includes(` line: ${line}, `),
      )
      .map((text) => {
        const name = /name: "([^"]*)"/.exec(text)![1];
        const type = /name: "([^"]*)"/.exec(this.follow(text, "type"))?.[1];
        const block = this.follow(text, "scope").startsWith("!DILexicalBlock");
        return `${name}: ${type}${block ? " in a block" : ""}`;
      });
  }

  base(type: string): string {
    return this.follow(type, "baseType");
  }

  elements(type: string): string[] {
    return [...this.follow(type, "elements").matchAll(/!\d+/g)].map((match) =>
      this.nodes.get(match[0])!,
    );
  }

  member(type: string, name: string): string {
    return this.base(
      this.elements(type).find((node) => node.includes(`name: "${name}"`))!,
    );
  }
}

const KINDS = `
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
extern printf(fmt: string, ...);

type Number = int;
type Place = *Node;
type Row = int[3];
type Maybe<T> = Opt<T>;

enum Shape { Circle(u8, double), Rect { w: int, h: long }, Empty }
enum Color { Red, Green }
enum Opt<T> { Some(T), None }
spec Area { frame area(this: *Self) ret int; }
struct Plain { a: u8, b: long, c: bool, d: ushort, e: f32, }
struct Node { value: int, next: *Node, list: Opt<*Node>, }
struct Box<T> { v: T, n: int, frame get(this: *Box<T>) ret T { return this.v; } }
struct All : Area {
    a: u8, shape: Shape, o: Opt<int>, color: Color, t: (int, u8, long),
    f: Lambda<int>(int), g: Func<int>(int), v: int[], w: int[3],
    p: *Plain, q: Plain, area_: *Area, m: int[2][3],
    frame area(this: *All) ret int { return 1; }
}
struct Child : All { z: u8, frame more(this: *Child) ret int { return 2; } }

global total: ulong = 4;

frame show<T>(value: T, count: int) ret T {
    local pair: (T, bool) = (value, count > 0);
    local boxed: Box<T> = Box<T> { v: value, n: count };
    return pair.1 ? boxed.get() : value;
}
frame all(_args: ...string, count: int) ret int { return count; }
frame pick(_names: string[], count: int) ret int { return count; }

frame main() ret int {
    local _child: Child;
    local _words: Array<String> = Array<String>.new(3);
    local _opt: Maybe<long> = Opt<long>.Some(4);
    local _first: (u8, double, Plain);
    local _second: (int, u8, long) = (1, 2, 3);
    local _third: (int, bool)[3];
    local _shapes: Shape[2] = [Shape.Empty, Shape.Circle(1, 2.0)];
    local _number: Number = 3;
    local _row: Row = [1, 2, 3];
    local _rows: Row[2];
    local _node: Node;
    local _place: Place = &_node;
    local _slice: int[] = [1, 2];
    local _text: string = "x";
    local _raw: *void = nullptr;
    local _callback: Func<int>(string[], int) = pick;
    local _color: Color = Color.Green;
    printf("%d %d\\n", show<int>(1, 2), all("a", "b"));
    return show<(int, bool)>((1, true), 0).0 - 1;
}
`;

const PLACES = `extern printf(fmt: string, ...);
enum Opt { Some(int, long), Pair { x: u8, y: bool }, None }
frame f(o: Opt, text: string) ret int {
    local base: int = 2;
    match (o) {
        Opt.Some(first, second) => printf("%d %ld\\n", first, second),
        Opt.Pair { x: left, y: right } => printf("%d %d\\n", left, right),
        Opt.None => printf("none\\n"),
    }
    match (base) { n if n > 1 => printf("%d\\n", n), _ => printf("no\\n"), }
    try { throw 4; } catch (err: int) { printf("%d\\n", err); }
    loop (local i: int = 0; i < 2; i = i + 1) { printf("%d\\n", i); }
    loop (local i: long = 0; i < 2; i = i + 1) { printf("%ld\\n", i); }
    local add: Lambda<int>(int) = |given: int| ret int { return given + base; };
    defer { printf("%s\\n", text); }
    if (base > 1) {
        local shadow: int = 1;
        {
            local shadow: long = 9;
            printf("%ld\\n", shadow);
        }
        printf("%d\\n", shadow);
    }
    return add(2);
}
frame main() ret int { return f(Opt.None, "late") - 4; }
`;

describe("debug scopes", () => {
  const ir = debugIr(PLACES);
  const metadata = new Metadata(ir);

  test.each([
    [6, ["first: int in a block", "second: long in a block"]],
    [7, ["left: unsigned char in a block", "right: bool in a block"]],
    [10, ["n: int in a block"]],
    [11, ["err: int in a block"]],
    [12, ["i: int in a block"]],
    [13, ["i: long in a block"]],
    [17, ["shadow: int in a block"]],
    [19, ["shadow: long in a block"]],
    // The lambda's copy of `base` is a local of the lambda.
    [4, ["base: int", "base: int"]],
  ])("line %d", (line, variables) => {
    expect(metadata.locals(line).sort()).toEqual(variables);
  });

  test("a deferred block reaches the variable through its address", () => {
    expect(ir).toMatch(
      /dbg\.declare\(metadata i8\*\*\* %captured_ptr\.\d+, metadata !\d+, metadata !DIExpression\(DW_OP_deref\)\)/,
    );
    expect(checkDebugInfo(ir)).toEqual([]);
  });

  test("a destructuring `_` discards without a debug variable (BUG-945)", () => {
    const discards = debugIr(`extern printf(fmt: string, ...);
frame main() ret int {
    local t: (int, (bool, int), int) = (1, (true, 2), 3);
    local (_, (_, b: int), _) = t;
    printf("%d\\n", b);
    return 0;
}
`);
    expect(new Metadata(discards).locals(4)).toEqual(["b: int"]);
    expect(checkDebugInfo(discards)).toEqual([]);
  });

  test("the check notices two variables in one scope", () => {
    const twice = ir.replace(
      /(name: "second", scope: )/,
      'name: "first", scope: ',
    );
    expect(checkDebugInfo(twice)).toContain(
      "first: declared twice in one debugger scope",
    );
  });
});

describe("debug types", () => {
  const ir = debugIr(KINDS);
  const metadata = new Metadata(ir);

  test("every variable is described the way it is stored", () => {
    expect(checkDebugInfo(ir)).toEqual([]);
  });

  test("tuples of the same length are different types", () => {
    const first = metadata.variable("first");
    const second = metadata.variable("second");
    expect(metadata.member(first, "_0")).toContain('name: "unsigned char"');
    expect(metadata.member(first, "_2")).toContain('name: "Plain"');
    expect(metadata.member(second, "_0")).toContain('name: "int"');
    expect(metadata.member(second, "_2")).toContain('name: "long"');
  });

  test("an enum shows its variants and their fields", () => {
    const color = metadata.variable("color");
    expect(metadata.elements(metadata.member(color, "tag")).join("\n")).toBe(
      '!DIEnumerator(name: "Red", value: 0)\n!DIEnumerator(name: "Green", value: 1)',
    );
    const shape = metadata.base(metadata.variable("shapes"));
    const payload = metadata.member(shape, "payload");
    const circle = metadata.member(payload, "Circle");
    expect(metadata.member(circle, "_1")).toContain('name: "double"');
    const rect = metadata.member(payload, "Rect");
    expect(metadata.member(rect, "h")).toContain('name: "long"');
    expect(metadata.elements(payload)).toHaveLength(2);
  });

  test("a recursive struct refers to its full description", () => {
    const node = metadata.variable("node");
    const next = metadata.base(metadata.member(node, "next"));
    expect(next).toBe(node);
    expect(metadata.base(metadata.variable("place"))).toBe(node);
  });

  test("a pointer to a spec shows the object and its method table", () => {
    const area = metadata.member(metadata.variable("child"), "area_");
    expect(area).toContain('name: "Area"');
    expect(metadata.elements(area)).toHaveLength(2);
  });

  test("text points to characters and `*void` to nothing", () => {
    expect(metadata.base(metadata.variable("text"))).toContain('name: "char"');
    expect(metadata.variable("raw")).toContain("baseType: null");
    expect(metadata.base(metadata.variable("args"))).toContain(
      "DW_TAG_pointer_type",
    );
  });

  test("32-bit targets are described with their own pointer size", () => {
    const wasm = new Metadata(
      debugIr(KINDS, "debug.bpl", "wasm32-unknown-unknown"),
    );
    expect(wasm.variable("place")).toContain("size: 32");
    expect(wasm.variable("slice")).toContain("size: 128");
  });

  test.each([
    "aliased_literals",
    "bug_044_generic_recursion",
    "process_run",
    "struct_empty",
    "variadic_any_match",
    "variadic_syntax",
  ])("examples/%s", (name) => {
    const main = resolve(
      import.meta.dir,
      join("..", "examples", name, "main.bpl"),
    );
    expect(checkDebugInfo(debugIr(readFileSync(main, "utf8"), main))).toEqual(
      [],
    );
  });

  test("the check notices a wrong description", () => {
    const wrong = ir.replace(
      /(name: "c", .* offset: )\d+/,
      (_, start: string) => `${start}8`,
    );
    expect(wrong).not.toBe(ir);
    expect(checkDebugInfo(wrong).length).toBeGreaterThan(0);
  });
});
