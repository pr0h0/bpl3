import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * Bun's TypeScript transpiler treats a statement that starts with
 * `declare(` as an ambient declaration and drops it, so a helper named
 * `declare` silently never runs (the interpolation fuzz generator lost its
 * variables this way, and a stdlib fuzz block emptied its values). Keep the
 * name out of the repository's TypeScript.
 */
const ROOT = join(import.meta.dir, "..");
const DIRECTORIES = [
  "cli",
  "compiler",
  "fuzz",
  "scripts",
  "tests",
  "tools",
  "vscode-ext/src",
];
// A statement that starts with `declare(`: at the start of a line, or after
// `;`, a brace, `)` (as in `if (x) declare(y);`) or `else`. Method
// definitions and `this.declare(...)` calls are unaffected.
const CALL = /(?:^|[;{})]|\belse)\s*declare\s*\(/;

function typeScriptFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...typeScriptFiles(path));
    else if (path.endsWith(".ts")) files.push(path);
  }
  return files;
}

describe("Bun transpiler pitfalls", () => {
  test("no TypeScript calls a function named declare", () => {
    const offenders: string[] = [];
    for (const directory of DIRECTORIES) {
      for (const file of typeScriptFiles(join(ROOT, directory))) {
        if (file === import.meta.path) continue;
        readFileSync(file, "utf8")
          .split("\n")
          .forEach((line, index) => {
            if (CALL.test(line.replace(/\/\/.*$/, ""))) {
              offenders.push(`${relative(ROOT, file)}:${index + 1}`);
            }
          });
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Bun still drops a declare() call statement", () => {
    // If this starts failing, Bun fixed the bug and the check above may go.
    const transpiled = new Bun.Transpiler({ loader: "ts" }).transformSync(
      "const declare = (x: number) => x;\ndeclare(1);\nexport {};\n",
    );
    expect(transpiled).not.toContain("declare(1)");
  });
});
