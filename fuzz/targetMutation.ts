/**
 * Puts statements of a valid generated program under `if` conditions on the
 * target constants (R-DECL-11) without changing what it does. The statement
 * stays in the branch that runs on the program's target, and the other
 * branch calls an `extern` function that no library defines: only the branch
 * that runs may be compiled, so the program still links and prints the same
 * output. A wrong constant, a condition folded the wrong way, or a dead
 * branch that is compiled anyway shows up as different output or a link
 * error.
 */
import { WASM_MARKER } from "./programGenerator";

interface Target {
  readonly wasm: boolean;
  readonly linux: boolean;
  readonly macos: boolean;
  readonly windows: boolean;
  readonly pointerBits: number;
}

const HOST: Target = {
  wasm: false,
  linux: process.platform === "linux",
  macos: process.platform === "darwin",
  windows: process.platform === "win32",
  pointerBits: 64,
};
const WASM32: Target = {
  wasm: true,
  linux: false,
  macos: false,
  windows: false,
  pointerBits: 32,
};

export function mutateTargetConditions(
  source: string,
  rng: () => number,
): string {
  // A program marked for WebAssembly also runs on the host, and both must
  // print the same: its conditions take one value on both targets.
  const targets = source.startsWith(WASM_MARKER) ? [HOST, WASM32] : [HOST];
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;

  /** A condition on the target constants, and its value on each target. */
  const condition = (depth: number): { text: string; values: boolean[] } => {
    const on = (value: (target: Target) => boolean) => targets.map(value);
    switch (depth > 0 ? int(0, 5) : int(0, 2)) {
      case 0: {
        const [text, value] = pick([
          ["__TARGET_WASM__", (target: Target) => target.wasm],
          ["__TARGET_LINUX__", (target: Target) => target.linux],
          ["__TARGET_MACOS__", (target: Target) => target.macos],
          ["__TARGET_WINDOWS__", (target: Target) => target.windows],
        ] as const);
        return { text, values: on(value) };
      }
      case 1: {
        const bits = pick([16, 32, 64]);
        const op = pick(["==", "!=", "<", ">=", ">"] as const);
        const compare = ({ pointerBits }: Target) =>
          ({
            "==": pointerBits === bits,
            "!=": pointerBits !== bits,
            "<": pointerBits < bits,
            ">=": pointerBits >= bits,
            ">": pointerBits > bits,
          })[op];
        return {
          text: `__TARGET_POINTER_BITS__ ${op} ${bits}`,
          values: on(compare),
        };
      }
      case 2: {
        const value = rng() < 0.5;
        return { text: `${value}`, values: on(() => value) };
      }
      case 3: {
        const inner = condition(depth - 1);
        return {
          text: `!(${inner.text})`,
          values: inner.values.map((value) => !value),
        };
      }
      default: {
        const left = condition(depth - 1);
        const right = condition(depth - 1);
        const and = rng() < 0.5;
        return {
          text: `(${left.text}) ${and ? "&&" : "||"} (${right.text})`,
          values: left.values.map((value, index) =>
            and ? value && right.values[index]! : value || right.values[index]!,
          ),
        };
      }
    }
  };

  let missing = 0;
  const lines = source.split("\n").map((line) => {
    // A whole statement on one line that declares nothing.
    const statement = /^(\s+)(printf\(.*\);)$/.exec(line);
    if (!statement || rng() >= 0.3) return line;
    const [, indent, text] = statement;
    // Only a condition that names a target constant decides what is
    // compiled; `if (true)` compiles both branches.
    let { text: test, values } = condition(2);
    while (
      !test.includes("__TARGET_") ||
      values.some((value) => value !== values[0])
    )
      ({ text: test, values } = condition(2));
    const value = values[0]!;
    const absent = `bplMissing${missing++}();`;
    const [then, otherwise] = value ? [text, absent] : [absent, text];
    return `${indent}if (${test}) {\n${indent}    ${then}\n${indent}} else {\n${indent}    ${otherwise}\n${indent}}`;
  });
  if (missing === 0) return source;
  const externs = Array.from(
    { length: missing },
    (_, index) => `extern bplMissing${index}();`,
  );
  // After the target marker, which must stay on the first line.
  const first = lines[0] === WASM_MARKER ? 1 : 0;
  lines.splice(first, 0, ...externs);
  return lines.join("\n");
}
