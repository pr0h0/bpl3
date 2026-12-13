import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Each case is html and css (empty for none); the program prints one
// inlined page per line.
const PROGRAM = String.raw`import [CssInliner] from "bpl-css-inliner";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame main(argc: int, argv: *string) ret int {
    loop (local i: int = 1; (i + 1) < argc; i = i + 2) {
        local css: string = argv[i + 1];
        if (css[0] == 0) {
            css = nullptr;
        }
        local out: String = CssInliner.inline(argv[i], css);
        printf("%s\n", out.data);
        out.destroy();
    }
    return 0;
}
`;

test.skipIf(skip)(
  "bpl-css-inliner applies rules as CssToInlineStyles does",
  () => {
    const cases: [string, string, string][] = [
      // Specificity order: the id wins.
      [
        '<p class="a" id="x">t</p>',
        "p { color: red; } .a { color: blue; } #x { color: green; }",
        '<p class="a" id="x" style="color: green;">t</p>',
      ],
      // An earlier !important property survives a more specific rule.
      [
        '<p class="a">t</p>',
        "p { color: red !important; } .a { color: blue; }",
        '<p class="a" style="color: red !important;">t</p>',
      ],
      // The element's own declarations are kept and come last.
      [
        '<p class="a" style="color: black">t</p>',
        ".a { color: blue; margin: 0 }",
        '<p class="a" style="margin: 0; color: black;">t</p>',
      ],
      // <style> rules apply; @media blocks are dropped; markup is kept.
      [
        "<html><head><style>td { padding: 4px } @media (max-width: 600px) { td { padding: 0 } }</style></head><body><table><tr><td>a</td></tr></table></body></html>",
        "",
        '<html><head><style>td { padding: 4px } @media (max-width: 600px) { td { padding: 0 } }</style></head><body><table><tr><td style="padding: 4px;">a</td></tr></table></body></html>',
      ],
      // Structural pseudo-classes and the child combinator; pseudo-elements
      // are skipped.
      [
        "<ul><li>1</li><li>2</li></ul>",
        "li:first-child { font-weight: bold } li:last-child { color: gray } ul > li { margin: 0 } li::before { content: 'x' }",
        '<ul><li style="margin: 0; font-weight: bold;">1</li><li style="margin: 0; color: gray;">2</li></ul>',
      ],
      // Attribute selectors; double quotes in values become single quotes.
      [
        '<a href="#">x</a><input type="text">',
        'a[href] { color: red } input[type=text] { border: 0 } a { font-family: "Helvetica Neue", Arial }',
        '<a href="#" style="font-family: \'Helvetica Neue\', Arial; color: red;">x</a><input type="text" style="border: 0;">',
      ],
      // :not(), descendants, `*` and comments.
      [
        '<div><p class="note">x</p><p>y</p></div>',
        "div p:not(.note) { color: red } /* comment */ * { box-sizing: border-box }",
        '<div style="box-sizing: border-box;"><p class="note" style="box-sizing: border-box;">x</p><p style="box-sizing: border-box; color: red;">y</p></div>',
      ],
      // Attribute values are escaped.
      [
        "<b>x</b>",
        'b { font-family: "A&B" }',
        "<b style=\"font-family: 'A&amp;B';\">x</b>",
      ],
    ];
    const dir = mkdtempSync(join(tmpdir(), "bpl-css-inliner-"));
    try {
      const exe = buildNative(PROGRAM, dir, [
        "--clang-flag=-fsanitize=address",
      ]);
      const result = spawnSync(
        exe,
        cases.flatMap(([html, css]) => [html, css]),
        {
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1" },
        },
      );
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout.trimEnd().split("\n")).toEqual(
        cases.map(([, , expected]) => expected),
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
);
