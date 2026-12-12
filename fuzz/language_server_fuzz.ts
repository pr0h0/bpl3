/**
 * Runs the language services over generated programs and damaged copies of
 * them, at random positions. These must hold:
 * - no request throws (handlers catch their own errors and log them, so logged
 *   errors count as well);
 * - renaming a symbol leaves the program compiling and printing the same output;
 * - the call hierarchy is symmetric: each outgoing call from F to G is one of
 *   G's incoming calls from F;
 * - the unused-variable quick fix keeps the program's output, and a typo quick
 *   fix that restores the misspelled name does too;
 * - the linter and the documentation generator accept whatever parses, and
 *   `bpl lint --fix` removes exactly the unused imports added to a program.
 *
 *   bun fuzz/language_server_fuzz.ts [from] [to] [renamesPerProgram] [outDir]
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";
import type { Position, Range } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";

import { DocumentationGenerator } from "../compiler/docs/DocumentationGenerator";
import { Parser } from "../compiler/frontend/Parser";
import { fixUnusedImports } from "../compiler/linter/LintFixes";
import { Linter } from "../compiler/linter/Linter";
import { ASTCompletionHandler } from "../vscode-ext/src/services/ASTCompletionHandler";
import { ASTDefinitionHandler } from "../vscode-ext/src/services/ASTDefinitionHandler";
import { ASTHoverHandler } from "../vscode-ext/src/services/ASTHoverHandler";
import { ASTRenameHandler } from "../vscode-ext/src/services/ASTRenameHandler";
import { ASTResolver } from "../vscode-ext/src/services/ASTResolver";
import { CallHierarchyProvider } from "../vscode-ext/src/services/CallHierarchyProvider";
import { CodeLensProvider } from "../vscode-ext/src/services/CodeLensProvider";
import { compilerTypoEdit } from "../vscode-ext/src/services/CompilerTypoCodeAction";
import { DiagnosticsProvider } from "../vscode-ext/src/services/DiagnosticsProvider";
import { DocumentHighlightProvider } from "../vscode-ext/src/services/DocumentHighlightProvider";
import { DocumentSymbolProvider } from "../vscode-ext/src/services/DocumentSymbolProvider";
import { FoldingRangeProvider } from "../vscode-ext/src/services/FoldingRangeProvider";
import { InlayHintProvider } from "../vscode-ext/src/services/InlayHintProvider";
import { SelectionRangeProvider } from "../vscode-ext/src/services/SelectionRangeProvider";
import { SemanticTokenProvider } from "../vscode-ext/src/services/SemanticTokenProvider";
import { SignatureHelpProvider } from "../vscode-ext/src/services/SignatureHelpProvider";
import { SymbolIndex } from "../vscode-ext/src/services/SymbolIndex";
import { TypeHierarchyProvider } from "../vscode-ext/src/services/TypeHierarchyProvider";
import { unusedVariableEdit } from "../vscode-ext/src/services/UnusedVariableCodeAction";
import { createSeededRandom, runBplOraclePipeline } from "./compilerFuzz";
import {
  MODULE_MARKER,
  composeFuzzModules,
  generateModuleProgram,
  readFuzzModules,
} from "./moduleProgramGenerator";
import { generateSpecProgram } from "./specProgramGenerator";
import { generateEnumProgram } from "./enumProgramGenerator";
import { generateOwnershipProgram } from "./ownershipProgramGenerator";
import { generateMatchProgram } from "./matchProgramGenerator";
import { generateClosureProgram } from "./closureProgramGenerator";
import { generateAnyProgram } from "./anyProgramGenerator";
import { generateGenericProgram } from "./genericProgramGenerator";
import { generateAsmProgram } from "./asmProgramGenerator";
import { generateVariadicProgram } from "./variadicProgramGenerator";
import { generateNumericProgram } from "./numericProgramGenerator";
import { generateTupleProgram } from "./tupleProgramGenerator";
import { generateInterpolationProgram } from "./interpolationProgramGenerator";
import { generateInheritanceProgram } from "./inheritanceProgramGenerator";
import { EXPECT_MARKER, generateOracleProgram } from "./programGenerator";
import { mutateProgramTypes } from "./typeMutation";

const POSITIONS_PER_DOCUMENT = 25;
const NEW_NAME = "renamedByFuzzer";
const JUNK = ["(", "{", "}", ".", '"', "<", "frame ", "local x: ", "match ("];
// An extern's name is its link symbol, so renaming one rightly breaks the link;
// `main` is the entry point, and `_` marks a parameter as unused.
const NOT_RENAMED = /^(printf|snprintf|malloc|free|main|_.*)$/;

const [from, to, renames, outDir] = [
  Number(process.argv[2] ?? 0),
  Number(process.argv[3] ?? 100),
  Number(process.argv[4] ?? 3),
  process.argv[5] ?? join(tmpdir(), "bpl-ls-fuzz-failures"),
];
const workDir = mkdtempSync(join(tmpdir(), "bpl-ls-fuzz-"));
mkdirSync(outDir, { recursive: true });

const failures = new Map<string, number>();
let current = { seed: 0, source: "" };

function report(kind: string, detail = ""): void {
  const key = kind.replace(/\d+/g, "N").slice(0, 160);
  const count = failures.get(key) ?? 0;
  failures.set(key, count + 1);
  if (count > 0) return;
  const name = join(outDir, `failure-${failures.size}-${current.seed}.bpl`);
  writeFileSync(name, current.source);
  if (detail) writeFileSync(`${name}.txt`, detail);
  console.log(`${current.seed}: ${kind.slice(0, 240)}`);
}

function describeError(error: unknown): string {
  const lines = String((error as Error)?.stack ?? error).split("\n");
  const frame = lines.find((line) => line.includes("services/"));
  return `${lines[0]!.slice(0, 90)} @ ${frame?.replace(/^.*services\//, "").replace(/\).*$/, "") ?? "?"}`;
}

// Handlers log what they catch. A failed parse of damaged source is expected.
console.error = (...args: unknown[]) => {
  if (/Failed to parse/.test(String(args[0]))) return;
  const error = args.find((arg) => arg instanceof Error) ?? args.at(-1);
  report(`logged ${String(args[0]).slice(0, 40)} ${describeError(error)}`);
};

function attempt<T>(name: string, request: () => T): T | undefined {
  try {
    return request();
  } catch (error) {
    report(`${name} ${describeError(error)}`);
    return undefined;
  }
}

async function attemptAsync<T>(
  name: string,
  request: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await request();
  } catch (error) {
    report(`${name} ${describeError(error)}`);
    return undefined;
  }
}

const sameRange = (a: Range, b: Range) =>
  a.start.line === b.start.line &&
  a.start.character === b.start.character &&
  a.end.line === b.end.line &&
  a.end.character === b.end.character;

/** Outgoing calls of each function must reappear as incoming calls. */
async function checkCallHierarchy(
  calls: CallHierarchyProvider,
  types: TypeHierarchyProvider,
  document: TextDocument,
  positions: Position[],
): Promise<void> {
  const textDocument = { uri: document.uri };
  for (const position of positions) {
    const params = { textDocument, position };
    for (const item of attempt("callPrepare", () =>
      calls.prepare(params, document),
    ) ?? []) {
      const outgoing =
        (await attemptAsync("outgoingCalls", () =>
          calls.getOutgoingCalls(item),
        )) ?? [];
      for (const call of outgoing) {
        const incoming =
          (await attemptAsync("incomingCalls", () =>
            calls.getIncomingCalls(call.to),
          )) ?? [];
        const back = incoming.find(
          (entry) =>
            entry.from.name === item.name &&
            sameRange(entry.from.selectionRange, item.selectionRange),
        );
        const missing = call.fromRanges.filter(
          (range) => !back?.fromRanges.some((other) => sameRange(other, range)),
        );
        if (missing.length > 0)
          report(
            `call hierarchy: ${item.name} -> ${call.to.name} is not an incoming call`,
            JSON.stringify({ item, call, incoming }, null, 1),
          );
      }
    }
    for (const item of attempt("typePrepare", () =>
      types.prepare(params, document),
    ) ?? []) {
      await attemptAsync("supertypes", () => types.getSupertypes(item));
      await attemptAsync("subtypes", () => types.getSubtypes(item));
    }
  }
}

/**
 * Damages the program in a way a quick fix repairs: an unused local, or a
 * misspelled reference. The fix must leave a program with the same output.
 */
function checkQuickFixes(
  path: string,
  source: string,
  rng: () => number,
): void {
  const int = (max: number) => Math.floor(rng() * (max + 1));
  const lines = source.split("\n");
  const diagnose = (text: string) => {
    writeFileSync(path, text);
    const document = TextDocument.create(
      pathToFileURL(path).toString(),
      "bpl",
      1,
      text,
    );
    const diagnostics =
      attempt("diagnostics", () =>
        new DiagnosticsProvider(new SymbolIndex()).validate(document),
      ) ?? [];
    return { document, diagnostics };
  };
  const verify = (label: string, text: string) => {
    const outcome = runBplOraclePipeline(text, "fixed.bpl");
    // The program's expected output is part of its source.
    if (!outcome.ok)
      report(
        `${label} changed the program: ${String(outcome.message ?? "").split("\n")[0]}`,
        text,
      );
  };

  // An unused local at the start of a function body.
  const bodies = lines.flatMap((line, index) =>
    /^frame .*\{$/.test(line) ? [index] : [],
  );
  if (bodies.length > 0) {
    const at = bodies[int(bodies.length - 1)]! + 1;
    const damaged = [
      ...lines.slice(0, at),
      "    local unusedByFuzzer: int = 1;",
      ...lines.slice(at),
    ].join("\n");
    const { document, diagnostics } = diagnose(damaged);
    const edits = diagnostics.flatMap((diagnostic) => {
      const edit = attempt("unusedFix", () =>
        unusedVariableEdit(document, diagnostic),
      );
      return edit ? [edit] : [];
    });
    if (edits.length === 0)
      report("no unused-variable fix for an unused local", damaged);
    else
      verify("unused-variable fix", TextDocument.applyEdits(document, edits));
  }

  // A reference with one character dropped.
  const references = lines.flatMap((line, index) =>
    line.startsWith("    ") && !/^\s*frame /.test(line)
      ? [...line.matchAll(/(?<![\w.])([a-z]\w{3,})(?=\()/g)]
          .filter(
            (match) =>
              !/^(sizeof|printf|snprintf|malloc|free)$/.test(match[1]!),
          )
          .map((match) => ({ index, match }))
      : [],
  );
  if (references.length === 0) return;
  const { index, match } = references[int(references.length - 1)]!;
  const name = match[1]!;
  const drop = 1 + int(name.length - 2);
  const typo = name.slice(0, drop) + name.slice(drop + 1);
  const line = lines[index]!;
  const damaged = [
    ...lines.slice(0, index),
    line.slice(0, match.index) + typo + line.slice(match.index! + name.length),
    ...lines.slice(index + 1),
  ].join("\n");
  const { document, diagnostics } = diagnose(damaged);
  for (const diagnostic of diagnostics) {
    const edit = attempt("typoFix", () =>
      compilerTypoEdit(document, diagnostic),
    );
    if (edit?.newText === name)
      verify("typo fix", TextDocument.applyEdits(document, [edit]));
  }
}

const UNUSED_IMPORTS = [
  'import [FuzzA] from "./fuzz_a.bpl";',
  'import fuzzA, # kept nowhere\n    [FuzzB] from "./fuzz_a.bpl";',
  'import * as fuzzA from "./fuzz_a.bpl"; ',
  '    import fuzzA as fuzzB, {FUZZ_C} from "./fuzz_a.bpl";\t',
];

/** Lint and document a program, and add imports for `--fix` to remove. */
function checkSourceTools(
  path: string,
  source: string,
  rng: () => number,
): void {
  const int = (max: number) => Math.floor(rng() * (max + 1));
  const parse = (text: string) => {
    try {
      return new Parser(text, path).parse(false);
    } catch {
      return undefined; // Damaged source need not parse.
    }
  };
  const program = parse(source);
  if (!program) return;
  attempt("lint", () => new Linter().lint(program, source));
  writeFileSync(path, source);
  attempt("docs", () => new DocumentationGenerator().generate(path));
  const clean = attempt("lintFix", () => fixUnusedImports(program, source));
  if (clean !== undefined) {
    const again = parse(clean);
    if (!again) report("lint fix left source that does not parse", clean);
    else if (fixUnusedImports(again, clean) !== undefined)
      report("lint fix is not idempotent", clean);
  }

  // A top-level declaration starts in the first column of a line.
  const base = clean ?? source;
  const starts = [
    ...base.matchAll(/^(?:import|frame|struct|enum|global) /gm),
  ].map((match) => match.index);
  if (starts.length === 0) return;
  let added = base;
  const picked = new Set(
    Array.from({ length: 1 + int(2) }, () => starts[int(starts.length - 1)]!),
  );
  for (const at of [...picked].sort((a, b) => b - a)) {
    const text = UNUSED_IMPORTS[int(UNUSED_IMPORTS.length - 1)]!;
    added = `${added.slice(0, at)}${text}\n${added.slice(at)}`;
  }
  const extended = parse(added);
  // In damaged source the line may be inside a string or a comment.
  if (!extended) return;
  const fixed = attempt("lintFix", () => fixUnusedImports(extended, added));
  if (fixed !== base && extended.statements.length > program.statements.length)
    report("lint fix did not restore the program", `${added}\n\n${fixed}`);
}

async function checkDocument(
  label: string,
  source: string,
  rng: () => number,
): Promise<void> {
  const int = (max: number) => Math.floor(rng() * (max + 1));
  current.source = source;
  const path = join(workDir, `${current.seed}-${label}.bpl`);
  writeFileSync(path, source);
  const uri = pathToFileURL(path).toString();
  const document = TextDocument.create(uri, "bpl", 1, source);
  const textDocument = { uri };
  const index = new SymbolIndex();
  attempt("index", () => index.indexFile(path, false));
  const resolver = new ASTResolver(index);
  const hover = new ASTHoverHandler(resolver, index);
  const definition = new ASTDefinitionHandler(resolver, index);
  const completion = new ASTCompletionHandler(resolver, index);
  const rename = new ASTRenameHandler(resolver, index);
  const selection = new SelectionRangeProvider(resolver);
  const highlight = new DocumentHighlightProvider(resolver);
  const signature = new SignatureHelpProvider(resolver, index);
  const calls = new CallHierarchyProvider(resolver, index);
  const types = new TypeHierarchyProvider(resolver, index);
  const positions: Position[] = [];

  const lines = source.split("\n");
  const whole = {
    start: { line: 0, character: 0 },
    end: { line: lines.length, character: 0 },
  };
  attempt("symbols", () =>
    new DocumentSymbolProvider(resolver).handle({ textDocument }, document),
  );
  attempt("folding", () =>
    new FoldingRangeProvider(resolver).handle({ textDocument }, document),
  );
  attempt("tokens", () =>
    new SemanticTokenProvider(resolver).provideSemanticTokens(path, source),
  );
  attempt("inlay", () =>
    new InlayHintProvider(resolver, index).handle(
      { textDocument, range: whole },
      document,
    ),
  );
  attempt("lens", () =>
    new CodeLensProvider(resolver).provide({ textDocument }, document),
  );

  for (let round = 0; round < POSITIONS_PER_DOCUMENT; round++) {
    const line = int(Math.max(0, lines.length - 1));
    const position = { line, character: int(lines[line]!.length) };
    positions.push(position);
    const params = { textDocument, position };
    attempt("hover", () => hover.handle(params, document));
    attempt("definition", () => definition.handle(params, document));
    attempt("completion", () => completion.handle(params, document));
    attempt("signature", () => signature.handle(params, document));
    attempt("highlight", () => highlight.handle(params, document));
    attempt("selection", () =>
      selection.handle({ textDocument, positions: [position] }, document),
    );
    attempt("prepareRename", () => rename.prepareRename(params, document));
  }

  await checkCallHierarchy(calls, types, document, positions);

  if (label !== "original") return;
  let done = 0;
  for (let round = 0; round < 300 && done < renames; round++) {
    const line = int(lines.length - 1);
    const text = lines[line]!;
    if (text.startsWith("#")) continue;
    const names = [...text.matchAll(/[A-Za-z_]\w*/g)];
    if (names.length === 0) continue;
    const chosen = names[int(names.length - 1)]!;
    if (NOT_RENAMED.test(chosen[0])) continue;
    const params = {
      textDocument,
      position: { line, character: chosen.index },
    };
    if (!attempt("prepareRename", () => rename.prepareRename(params, document)))
      continue;
    done++;
    const edit = attempt("rename", () =>
      rename.rename({ ...params, newName: NEW_NAME }, document),
    );
    const edits = edit?.changes?.[uri];
    if (!edits || edits.length === 0) continue;
    const result = TextDocument.applyEdits(document, edits);
    const outcome = runBplOraclePipeline(result, "renamed.bpl");
    if (!outcome.ok) {
      const message = String(outcome.message ?? "");
      report(
        `rename of ${chosen[0]} broke the program: ${message.split("\n")[0]}`,
        `line ${line + 1}: ${text}\n${message.slice(0, 600)}\n\n${result}`,
      );
    }
  }
}

/**
 * Renames symbols of a program split over several modules, starting from any
 * file. Private names repeat across the modules, and only the chosen module's
 * may change. The server declines imported and exported names, which would
 * need edits across files; this checks such renames as soon as it offers them.
 */
function checkModuleRenames(rng: () => number): void {
  const int = (max: number) => Math.floor(rng() * (max + 1));
  const { source } = [
    () => generateSpecProgram(rng, { modules: true }),
    () => generateEnumProgram(rng, { modules: true }),
    () => generateOwnershipProgram(rng, { modules: true }),
    () => generateModuleProgram(rng),
    () => generateMatchProgram(rng, { modules: true }),
    () => generateClosureProgram(rng, { modules: true }),
    () => generateAnyProgram(rng, { modules: true }),
    () => generateGenericProgram(rng, { modules: true }),
    () => generateAsmProgram(rng, { modules: true }),
    () => generateVariadicProgram(rng, { modules: true }),
    () => generateNumericProgram(rng, { modules: true }),
    () => generateTupleProgram(rng, { modules: true }),
    () => generateInterpolationProgram(rng, { modules: true }),
    () => generateInheritanceProgram(rng, { modules: true }),
  ][int(13)]!();
  current.source = source;
  const directory = mkdtempSync(join(workDir, "modules-"));
  const main = source.slice(0, source.indexOf(MODULE_MARKER));
  const expectations = source
    .split("\n")
    .filter((line) => line.startsWith(EXPECT_MARKER))
    .join("\n");
  const documents = [
    ["main.bpl", main] as const,
    ...readFuzzModules(source),
  ].map(([name, text]) => {
    const path = join(directory, name);
    writeFileSync(path, text);
    return {
      name,
      path,
      document: TextDocument.create(pathToFileURL(path).href, "bpl", 1, text),
    };
  });
  const index = new SymbolIndex();
  for (const { path } of documents)
    attempt("index", () => index.indexFile(path, true));
  const rename = new ASTRenameHandler(new ASTResolver(index), index);

  for (let done = 0, round = 0; round < 100 && done < renames; round++) {
    const { document, name: file } = documents[int(documents.length - 1)]!;
    const words = [...document.getText().matchAll(/(?<![\w"./])[A-Za-z_]\w*/g)];
    const word = words[int(words.length - 1)]!;
    if (!word || NOT_RENAMED.test(word[0])) continue;
    const position = document.positionAt(word.index);
    const params = { textDocument: { uri: document.uri }, position };
    if (!attempt("prepareRename", () => rename.prepareRename(params, document)))
      continue;
    const edit = attempt("rename", () =>
      rename.rename({ ...params, newName: NEW_NAME }, document),
    );
    const changes = edit?.changes ?? {};
    if (Object.keys(changes).length === 0) continue;
    done++;
    const texts = documents.map(
      (entry) =>
        [
          entry.name,
          TextDocument.applyEdits(
            entry.document,
            changes[entry.document.uri] ?? [],
          ),
        ] as const,
    );
    const renamed = composeFuzzModules(texts, expectations);
    const outcome = runBplOraclePipeline(renamed, "main.bpl");
    if (!outcome.ok) {
      const message = String(outcome.message ?? "");
      report(
        `module rename of ${word[0]} broke the program: ${message.split("\n")[0]}`,
        `${file}:${position.line + 1}:${position.character + 1} ${word[0]}\n${message.slice(0, 900)}\n\n${renamed}`,
      );
    }
  }
}

for (let seed = from; seed < to; seed++) {
  // The last line names the seed that a campaign was stopped in.
  console.log(`seed ${seed} at ${Math.round(performance.now() / 1000)}s`);
  current = { seed, source: "" };
  const rng = createSeededRandom(seed);
  const int = (max: number) => Math.floor(rng() * (max + 1));
  const { source } = generateOracleProgram(rng, { interpolation: true });
  const at = int(source.length);
  await checkDocument("original", source, rng);
  checkQuickFixes(join(workDir, `${seed}-fix.bpl`), source, rng);
  const mutated = mutateProgramTypes(source, rng);
  checkModuleRenames(rng);
  current.source = source;
  const toolPath = join(workDir, `${seed}-tools.bpl`);
  checkSourceTools(toolPath, source, rng);
  checkSourceTools(toolPath, mutated, rng);
  await checkDocument("mutated", mutated, rng);
  await checkDocument("truncated", source.slice(0, at), rng);
  await checkDocument(
    "gap",
    source.slice(0, at) + source.slice(at + 1 + int(29)),
    rng,
  );
  await checkDocument(
    "junk",
    source.slice(0, at) + JUNK[int(JUNK.length - 1)]! + source.slice(at),
    rng,
  );
}

console.log(`checked seeds ${from}..${to}: ${failures.size} kinds of failure`);
for (const [kind, count] of failures) console.log(`${count}x ${kind}`);
process.exit(failures.size === 0 ? 0 : 1);
