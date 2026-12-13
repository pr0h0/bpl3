/**
 * Fuzzes cached builds.
 *
 * bun fuzz/cached_build_fuzz.ts [from] [to] [failure directory]
 *
 * Every seed makes two multi-module programs and builds them in the same
 * directory as A, A, B, A, the way a project changes between builds. Each build
 * must behave as its own source says, whatever the cache holds, and building an
 * unchanged program must compile nothing. Seeds take turns with the generators,
 * optimization levels, debug information and the number of jobs.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSeededRandom } from "./compilerFuzz";
import { generateEnumProgram } from "./enumProgramGenerator";
import {
  generateModuleProgram,
  readFuzzModules,
} from "./moduleProgramGenerator";
import { generateOwnershipProgram } from "./ownershipProgramGenerator";
import { readExpectedStdout } from "./programGenerator";
import { generateSpecProgram } from "./specProgramGenerator";

const GENERATORS: ((seed: number) => string)[] = [
  (seed) => generateModuleProgram(createSeededRandom(seed)).source,
  (seed) =>
    generateSpecProgram(createSeededRandom(seed), { modules: true }).source,
  (seed) =>
    generateEnumProgram(createSeededRandom(seed), { modules: true }).source,
  (seed) =>
    generateOwnershipProgram(createSeededRandom(seed), { modules: true })
      .source,
];

const CLI = resolve(import.meta.dir, "../index.ts");

/** Replaces the program in a directory, leaving the build cache alone. */
function writeProgram(directory: string, source: string): void {
  for (const name of readdirSync(directory))
    if (name.endsWith(".bpl")) rmSync(join(directory, name));
  writeFileSync(join(directory, "main.bpl"), source);
  for (const [name, text] of readFuzzModules(source))
    writeFileSync(join(directory, name), text);
}

/** Builds and runs the program in a directory; a description of any problem. */
function buildAndRun(
  directory: string,
  source: string,
  flags: readonly string[],
  unchanged: boolean,
): string | undefined {
  const program = join(directory, "program");
  const build = spawnSync(
    "bun",
    [
      CLI,
      "build",
      join(directory, "main.bpl"),
      "--cache",
      "--cache-stats",
      "-o",
      program,
      ...flags,
    ],
    { encoding: "utf8", timeout: 300_000 },
  );
  if (build.status !== 0)
    return `build: ${build.signal ?? build.status}\n${build.stderr}`;
  const misses = /\bmisses=(\d+)/.exec(build.stdout)?.[1];
  if (unchanged && misses !== "0")
    return `building the same program again compiled ${misses} objects`;

  const run = spawnSync(program, [], { encoding: "utf8", timeout: 60_000 });
  if (run.status !== 0)
    return `program: ${run.signal ?? run.status}\n${run.stderr}`;
  const wanted = readExpectedStdout(source) ?? "";
  if (run.stdout === wanted) return undefined;
  const printed = run.stdout.split("\n");
  const expected = wanted.split("\n");
  const at = expected.findIndex((text, index) => text !== printed[index]);
  return `output, line ${at + 1}\n  printed:  ${printed[at]}\n  expected: ${expected[at]}`;
}

/** Runs one seed; a description of what went wrong, if anything did. */
export function fuzzCachedBuild(
  seed: number,
  failureDirectory?: string,
): string | undefined {
  const generate = GENERATORS[seed % GENERATORS.length]!;
  const flags = [
    "-O",
    seed % 3 === 0 ? "0" : "3",
    ...(seed % 5 === 0 ? ["--debug"] : []),
    // One seed in four, from each generator in turn, makes a single object.
    ...(seed % 4 === Math.floor(seed / 4) % 4 ? [] : ["--jobs", "3"]),
  ];
  const sources = [generate(seed * 2), generate(seed * 2 + 1)];
  const directory = mkdtempSync(join(tmpdir(), "bpl-cached-fuzz-"));
  try {
    for (const [step, which] of [0, 0, 1, 0].entries()) {
      const source = sources[which]!;
      writeProgram(directory, source);
      const problem = buildAndRun(directory, source, flags, step === 1);
      if (!problem) continue;
      if (failureDirectory)
        cpSync(directory, join(failureDirectory, `cached_${seed}`), {
          recursive: true,
        });
      return `build ${step + 1} with ${flags.join(" ")}: ${problem}`;
    }
    return undefined;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const from = Number(process.argv[2] ?? 0);
  const to = Number(process.argv[3] ?? from + 20);
  const outDir = process.argv[4] ?? join(tmpdir(), "bpl-cached-failures");
  let failures = 0;
  for (let seed = from; seed < to; seed++) {
    const problem = fuzzCachedBuild(seed, outDir);
    if (!problem) continue;
    failures++;
    console.log(
      `seed ${seed}: ${problem}\n  saved as ${outDir}/cached_${seed}`,
    );
  }
  console.log(`checked seeds ${from}..${to}: ${failures} failures`);
  process.exit(failures === 0 ? 0 : 1);
}
