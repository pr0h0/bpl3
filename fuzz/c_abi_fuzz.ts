/**
 * Fuzzes the boundary between BPL and C.
 *
 * bun fuzz/c_abi_fuzz.ts [from] [to] [failure directory]
 *
 * Every seed compares the calling convention of random signatures with clang's
 * on each supported target, then builds and runs one program that is half BPL
 * and half C, unoptimized and optimized.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  C_ABI_TARGETS,
  compareWithClang,
  generateCSignatures,
} from "./cAbiDeclarations";
import { createSeededRandom } from "./compilerFuzz";
import { type FfiProgram, generateFfiProgram } from "./ffiProgramGenerator";

/** Builds and runs the program; a description of what went wrong, if any. */
export function runFfiProgram(program: FfiProgram): string | undefined {
  const directory = mkdtempSync(join(tmpdir(), "bpl-ffi-fuzz-"));
  try {
    const path = (name: string) => join(directory, name);
    writeFileSync(path("main.bpl"), program.bpl);
    writeFileSync(path("native.c"), program.c);
    for (const level of ["0", "3"]) {
      const commands: [label: string, command: string, args: string[]][] = [
        [
          "C compiler",
          process.env.BPL_CC || "clang",
          [`-O${level}`, "-c", path("native.c"), "-o", path("native.o")],
        ],
        [
          "bpl build",
          "bun",
          [
            resolve(import.meta.dir, "../index.ts"),
            "build",
            path("main.bpl"),
            "-O",
            level,
            "--object",
            path("native.o"),
            "-o",
            path("main"),
          ],
        ],
        ["program", path("main"), []],
      ];
      for (const [label, command, args] of commands) {
        const { status, signal, stdout, stderr } = spawnSync(command, args, {
          encoding: "utf8",
          timeout: 180_000,
        });
        if (status !== 0)
          return `${label} at -O${level}: ${signal ?? status}\n${stderr}${stdout}`;
        if (label !== "program" || stdout === program.expectedStdout) continue;
        const wanted = program.expectedStdout.split("\n");
        const at = stdout
          .split("\n")
          .findIndex((text, index) => text !== wanted[index]);
        return `output at -O${level}, line ${at + 1}\n  printed:  ${stdout.split("\n")[at]}\n  expected: ${wanted[at]}`;
      }
    }
    return undefined;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const from = Number(process.argv[2] ?? 0);
  const to = Number(process.argv[3] ?? from + 20);
  const outDir = process.argv[4] ?? join(tmpdir(), "bpl-c-abi-failures");
  let failures = 0;
  for (let seed = from; seed < to; seed++) {
    const { shapes, signatures } = generateCSignatures(
      createSeededRandom(seed),
    );
    for (const target of C_ABI_TARGETS)
      for (const mismatch of compareWithClang(shapes, signatures, target)) {
        failures++;
        console.log(`seed ${seed}, ${target}: ${mismatch}`);
      }
    const program = generateFfiProgram(createSeededRandom(seed));
    const problem = runFfiProgram(program);
    if (!problem) continue;
    failures++;
    mkdirSync(outDir, { recursive: true });
    for (const [extension, text] of [
      ["bpl", program.bpl],
      ["c", program.c],
      ["out", program.expectedStdout],
    ] as const)
      writeFileSync(join(outDir, `ffi_${seed}.${extension}`), text);
    console.log(`seed ${seed}: ${problem}\n  saved as ${outDir}/ffi_${seed}`);
  }
  console.log(`checked seeds ${from}..${to}: ${failures} failures`);
  process.exit(failures === 0 ? 0 : 1);
}
