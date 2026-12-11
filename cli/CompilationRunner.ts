import { traceMemory } from "../compiler/common/MemoryTrace";
import { isCompiledExecutable } from "../compiler/common/PathResolver";
import type * as AST from "../compiler/common/AST";
import { generateCExportHeader } from "../compiler/common/CExports";
/**
 * Compilation Runner
 * Orchestrates the compilation pipeline for BPL source code
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  Compiler,
  Parser,
  TypeChecker,
  CodeGenerator,
  Formatter,
  CompilerError,
  lexWithGrammar,
  SourceManager,
  TokenType,
  type CompilationResult,
} from "../compiler";
import { loadFormatterConfig } from "../compiler/formatter/FormatterConfig";
import { diagnosticFormatter, warningsForFile } from "./DiagnosticFormatter";
import {
  compileBinaryAndRun,
  compileToBinary,
  type CompileBinaryAndRunResult,
  getExecutableOutputPath,
  isWasmTarget,
  runExecutable,
} from "./BinaryRunner";
import {
  assertWritableFileOutputPath,
  assertWritableInputFilePath,
  getInputFilePathError,
  getHostDefaults,
  writeFileAtomically,
} from "./utils";
import {
  getUnsupportedCodegenTargetMessage,
  isSupportedCodegenTarget,
} from "../compiler/backend/codegen/BaseCodeGenerator";
import type { CompileOptions } from "./types";
import {
  CLI_JSON_CHECKS,
  createJsonReport,
} from "../compiler/common/JsonContracts";
import { Logger, LogLevel, setLogLevel } from "../compiler/common/Logger";
import { updateConfig } from "../compiler/common/Config";
import {
  BUILD_CONFLICTING_INPUTS_CODE,
  BUILD_INPUT_NOT_FOUND_CODE,
  BUILD_NO_INPUTS_CODE,
  BUILD_OUTPUT_IS_SOURCE_CODE,
  BUILD_PROJECT_ENTRY_INVALID_CODE,
} from "./BuildErrorCodes";

export {
  BUILD_CONFLICTING_INPUTS_CODE,
  BUILD_INPUT_NOT_FOUND_CODE,
  BUILD_NO_INPUTS_CODE,
  BUILD_OUTPUT_IS_SOURCE_CODE,
  BUILD_PROJECT_ENTRY_INVALID_CODE,
};

const log = new Logger("CompilationRunner");

type CliOptimizationLevel = "0" | "1" | "2" | "3";
type CliEmitType = NonNullable<CompileOptions["emit"]>;
type BuildJsonOutput = {
  llvm?: string;
  inlineLlvm?: string;
  executable?: string;
};

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export const BUILD_INVALID_SHARED_OPTIONS_CODE =
  "BPL_BUILD_INVALID_SHARED_OPTIONS";
export const BUILD_INVALID_OPTIMIZATION_CODE = "BPL_BUILD_INVALID_OPTIMIZATION";
export const BUILD_INVALID_EMIT_CODE = "BPL_BUILD_INVALID_EMIT";
export const BUILD_INVALID_WASM_RUNTIME_CODE = "BPL_BUILD_INVALID_WASM_RUNTIME";
export const BUILD_INVALID_JOBS_CODE = "BPL_BUILD_INVALID_JOBS";
export const BUILD_UNSUPPORTED_TARGET_CODE = "BPL_BUILD_UNSUPPORTED_TARGET";
export const BUILD_INPUT_SYMLINK_CODE = "BPL_BUILD_INPUT_SYMLINK";
export const BUILD_INPUT_NOT_FILE_CODE = "BPL_BUILD_INPUT_NOT_FILE";
export const BUILD_OUTPUT_SYMLINK_CODE = "BPL_BUILD_OUTPUT_SYMLINK";
export const BUILD_OUTPUT_DIRECTORY_CODE = "BPL_BUILD_OUTPUT_DIRECTORY";
export const BUILD_OUTPUT_NOT_FILE_CODE = "BPL_BUILD_OUTPUT_NOT_FILE";
export const BUILD_OUTPUT_PARENT_NOT_FOUND_CODE =
  "BPL_BUILD_OUTPUT_PARENT_NOT_FOUND";
export const BUILD_OUTPUT_PARENT_SYMLINK_CODE =
  "BPL_BUILD_OUTPUT_PARENT_SYMLINK";
export const BUILD_OUTPUT_PARENT_NOT_DIRECTORY_CODE =
  "BPL_BUILD_OUTPUT_PARENT_NOT_DIRECTORY";
export const BUILD_JSON_ERROR_CODES = [
  BUILD_INVALID_SHARED_OPTIONS_CODE,
  BUILD_NO_INPUTS_CODE,
  BUILD_CONFLICTING_INPUTS_CODE,
  BUILD_INVALID_OPTIMIZATION_CODE,
  BUILD_INVALID_EMIT_CODE,
  BUILD_INVALID_WASM_RUNTIME_CODE,
  BUILD_INVALID_JOBS_CODE,
  BUILD_UNSUPPORTED_TARGET_CODE,
  BUILD_INPUT_NOT_FOUND_CODE,
  BUILD_INPUT_SYMLINK_CODE,
  BUILD_INPUT_NOT_FILE_CODE,
  BUILD_OUTPUT_SYMLINK_CODE,
  BUILD_OUTPUT_DIRECTORY_CODE,
  BUILD_OUTPUT_NOT_FILE_CODE,
  BUILD_OUTPUT_PARENT_NOT_FOUND_CODE,
  BUILD_OUTPUT_PARENT_SYMLINK_CODE,
  BUILD_OUTPUT_PARENT_NOT_DIRECTORY_CODE,
  BUILD_OUTPUT_IS_SOURCE_CODE,
  BUILD_PROJECT_ENTRY_INVALID_CODE,
] as const;

class CompilationDiagnosticsError extends Error {
  constructor(public readonly errors: CompilerError[]) {
    super(diagnosticFormatter.formatErrors(errors));
    this.name = "CompilationDiagnosticsError";
  }
}

class BuildValidationError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = "BuildValidationError";
  }
}

/**
 * Apply CLI options to global configuration
 */
function applyOptions(options: CompileOptions): void {
  normalizeCompileOptions(options);

  // Handle quiet mode
  if (options.json) {
    setLogLevel(LogLevel.SILENT);
  } else if (options.quiet) {
    setLogLevel(LogLevel.ERROR);
  } else if (options.verbose) {
    setLogLevel(LogLevel.DEBUG);
  }

  // Handle color override
  if (options.color !== undefined) {
    updateConfig({
      features: { colorize: options.color },
    });
    diagnosticFormatter.setConfig({ colorize: options.color });
  }

  // Handle debug flag (alias for dwarf)
  if (options.debug) {
    options.dwarf = true;
  }

  // Handle optimization level
  if (options.O) {
    updateConfig({
      defaults: { optimization: parseOptimizationLevel(options.O) },
    });
  }
}

/**
 * Process a source file and compile it
 */
export function processFile(
  filePath: string,
  options: CompileOptions,
  programArgs?: string[],
): void {
  try {
    applyOptions(options);

    const content = readInputSourceFile(filePath);
    processCodeInternal(content, filePath, options, programArgs);
  } catch (e) {
    // If in watch mode, don't exit on error - just log it
    if (options.watch) {
      if (e instanceof CompilerError) {
        console.error(diagnosticFormatter.formatError(e));
      } else {
        log.error(describeError(e));
        if (e instanceof Error && e.stack && options.verbose) {
          log.error(e.stack);
        }
      }
      throw e; // Re-throw for watch mode to handle
    }
    handleCompilationError(e, options, filePath);
  }
}

/**
 * Process a source file and compile it, using async compiler backends when requested.
 */
export async function processFileAsync(
  filePath: string,
  options: CompileOptions,
  programArgs?: string[],
): Promise<void> {
  if (shouldCompileInWorker(filePath, options)) {
    const build = await compileInWorker(filePath, options, programArgs);
    try {
      applyOptions(options);
      runDeferredBuild(build, options);
    } catch (e) {
      handleCompilationError(e, options, filePath);
    }
    return;
  }
  try {
    applyOptions(options);

    const content = readInputSourceFile(filePath);
    await processCodeInternalAsync(content, filePath, options, programArgs);
  } catch (e) {
    if (options.watch) {
      if (e instanceof CompilerError) {
        console.error(diagnosticFormatter.formatError(e));
      } else {
        log.error(describeError(e));
        if (e instanceof Error && e.stack && options.verbose) {
          log.error(e.stack);
        }
      }
      throw e;
    }
    handleCompilationError(e, options, filePath);
  }
}

/**
 * A native build compiles to IR in a worker. Terminating the worker returns
 * the parser's, checker's and code generator's memory to the system before
 * clang runs; in one process, the few objects that survive a compile pin
 * most of those pages, so the two peaks added up. `BPL_COMPILE_IN_PROCESS=1`
 * keeps everything in one thread.
 */
function shouldCompileInWorker(
  filePath: string,
  options: CompileOptions,
): boolean {
  if (
    !workerConstructor() ||
    process.env.BPL_COMPILE_IN_PROCESS === "1" ||
    options.watch ||
    isVirtualSourceLabel(filePath) ||
    !shouldCompileExecutable(options)
  )
    return false;
  // Starting a worker costs about 150 ms, which only pays off for projects
  // whose compile needs hundreds of megabytes.
  return (
    process.env.BPL_COMPILE_IN_WORKER === "1" ||
    projectSourceBytesAtLeast(path.dirname(path.resolve(filePath)), 256 * 1024)
  );
}

/**
 * Whether the `.bpl` files under `root` (skipping hidden, dependency and
 * build directories) total at least `limit` bytes. Stops early either way.
 */
function projectSourceBytesAtLeast(root: string, limit: number): boolean {
  let total = 0;
  let visited = 0;
  const walk = (directory: string, depth: number): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (++visited > 5000) return false;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (depth < 6 && walk(full, depth + 1)) return true;
      } else if (entry.isFile() && entry.name.endsWith(".bpl")) {
        try {
          total += fs.statSync(full).size;
        } catch {
          continue;
        }
        if (total >= limit) return true;
      }
    }
    return false;
  };
  return walk(root, 0);
}

/** The parts of a Bun Worker this file uses (no DOM types here). */
interface CompileWorkerHandle {
  postMessage(message: unknown): void;
  terminate(): void;
  addEventListener(
    type: "message" | "error" | "close",
    listener: (event: {
      data?: unknown;
      message?: string;
      code?: number;
    }) => void,
  ): void;
}

type CompileWorkerConstructor = new (
  specifier: string,
  options?: { smol?: boolean },
) => CompileWorkerHandle;

function workerConstructor(): CompileWorkerConstructor | undefined {
  return (globalThis as { Worker?: CompileWorkerConstructor }).Worker;
}

/**
 * A compiled `bpl` bundles the worker as an entry point that is addressed
 * by its path from the bundle root; from source it is a file beside this one.
 */
function compileWorkerSpecifier(): string {
  return isCompiledExecutable()
    ? "./cli/CompileWorker.ts"
    : path.join(__dirname, "CompileWorker.ts");
}

interface CompileWorkerRequest {
  filePath: string;
  options: CompileOptions;
  programArgs: string[] | undefined;
}

/**
 * Runs the compile phase of `filePath` in a worker and returns the build it
 * describes. Diagnostics are printed by the worker; when it exits without a
 * result, this process exits with the worker's status.
 */
async function compileInWorker(
  filePath: string,
  options: CompileOptions,
  programArgs: string[] | undefined,
): Promise<DeferredBuild> {
  const WorkerClass = workerConstructor()!;
  const worker = new WorkerClass(compileWorkerSpecifier());
  const outcome = await new Promise<
    { build: DeferredBuild } | { exitCode: number } | { failed: string }
  >((resolve) => {
    let settled = false;
    worker.addEventListener("message", (event) => {
      settled = true;
      resolve({ build: (event.data as { build?: NativeBuildStep }).build });
    });
    // A worker that cannot start or throws outside the compile's own error
    // handling falls back to compiling in this process.
    worker.addEventListener("error", (event) => {
      if (settled) return;
      settled = true;
      resolve({ failed: event.message || "Compilation worker failed" });
    });
    worker.addEventListener("close", (event) => {
      if (settled) return;
      settled = true;
      const code = event.code;
      resolve({ exitCode: code === undefined || code === 0 ? 1 : code });
    });
    const request: CompileWorkerRequest = { filePath, options, programArgs };
    worker.postMessage(request);
  });
  worker.terminate();
  if ("exitCode" in outcome) process.exit(outcome.exitCode);
  if ("failed" in outcome) {
    if (options.verbose) {
      log.warn(`Compiling in process: ${outcome.failed}`);
    }
    return compileFileForWorker({ filePath, options, programArgs });
  }
  return outcome.build;
}

/** The worker side of compileInWorker. */
export async function compileFileForWorker(
  request: CompileWorkerRequest,
): Promise<DeferredBuild> {
  const { filePath, options, programArgs } = request;
  try {
    applyOptions(options);
    const content = readInputSourceFile(filePath);
    return await compileToDeferredBuildAsync(
      content,
      filePath,
      options,
      programArgs,
    );
  } catch (e) {
    handleCompilationError(e, options, filePath);
    return undefined;
  }
}

/**
 * Process code from a string (stdin or eval)
 */
export function processCode(
  code: string,
  sourceLabel: string,
  options: CompileOptions,
  programArgs?: string[],
): void {
  try {
    applyOptions(options);

    // Register source for error reporting
    SourceManager.setSource(sourceLabel, code);
    processCodeInternal(code, sourceLabel, options, programArgs);
  } catch (e) {
    handleCompilationError(e, options, sourceLabel);
  }
}

/**
 * Handle compilation errors uniformly
 */
function handleCompilationError(
  e: unknown,
  options: CompileOptions,
  sourceLabel?: string,
): never {
  if (shouldEmitBuildJsonReport(options)) {
    const diagnostics = getCompilationDiagnostics(e);
    const payload = {
      ...(sourceLabel ? { file: sourceLabel } : {}),
      error: formatCompilationErrorMessage(e),
      ...formatBuildJsonErrorCode(e),
      ...(diagnostics
        ? {
            diagnostics:
              diagnosticFormatter.formatDiagnosticObjects(diagnostics),
          }
        : {}),
    };
    console.log(
      JSON.stringify(
        createJsonReport(CLI_JSON_CHECKS.build, false, payload),
        null,
        2,
      ),
    );
    process.exit(1);
  }

  if (e instanceof CompilerError) {
    console.error(diagnosticFormatter.formatError(e));
  } else if (options.json) {
    // Raw artifact emit modes do not use the JSON build-report envelope.
    console.error(describeError(e));
  } else {
    log.error(describeError(e));
    if (e instanceof Error && e.stack && options.verbose) {
      log.error(e.stack);
    }
  }
  process.exit(1);
}

function getCompilationDiagnostics(
  error: unknown,
): CompilerError[] | undefined {
  if (error instanceof CompilerError) {
    return [error];
  }
  if (error instanceof CompilationDiagnosticsError) {
    return error.errors;
  }
  return undefined;
}

function formatBuildJsonErrorCode(
  error: unknown,
): { errorCode: string } | Record<string, never> {
  if (error instanceof BuildValidationError) {
    return { errorCode: error.code };
  }

  const diagnosticCode = getCompilationDiagnostics(error)?.find(
    (diagnostic) => diagnostic.code,
  )?.code;
  if (diagnosticCode) {
    return { errorCode: diagnosticCode };
  }

  return {};
}

function getBuildInputErrorCode(inputError: string): string {
  switch (inputError) {
    case "File not found":
      return BUILD_INPUT_NOT_FOUND_CODE;
    case "Input path is a symbolic link":
      return BUILD_INPUT_SYMLINK_CODE;
    case "Input path is not a file":
      return BUILD_INPUT_NOT_FILE_CODE;
    default:
      return "BPL_BUILD_INPUT_INVALID";
  }
}

function readInputSourceFile(filePath: string): string {
  const inputError = getInputFilePathError(filePath);
  if (inputError) {
    throw new BuildValidationError(
      `${inputError}: ${filePath}`,
      getBuildInputErrorCode(inputError),
    );
  }

  return fs.readFileSync(filePath, "utf-8");
}

function normalizeCompileOptions(options: CompileOptions): void {
  options.O = parseOptimizationLevel(options.O);
  if (options.header && !options.shared) {
    throw new BuildValidationError(
      "--header requires --shared",
      BUILD_INVALID_SHARED_OPTIONS_CODE,
    );
  }
  if (options.shared) {
    if (
      !options.output ||
      options.run ||
      options.cache ||
      options.watch ||
      options.emit ||
      isWasmTarget(options.target)
    ) {
      throw new BuildValidationError(
        "Shared libraries require -o and cannot use --run, --cache, --watch, --emit, or a WebAssembly target.",
        BUILD_INVALID_SHARED_OPTIONS_CODE,
      );
    }
    const target = options.target || getHostDefaults().target;
    const sharedFlag = /apple|darwin/.test(target) ? "-dynamiclib" : "-shared";
    options.clangFlag = [
      ...new Set([...normalizeArray(options.clangFlag), sharedFlag, "-fPIC"]),
    ];
  }

  // The cache links objects for a native program; wasm has its own linker step.
  if (isWasmTarget(options.target)) options.cache = false;

  if (options.emit !== undefined) {
    options.emit = parseEmitType(String(options.emit));
  }

  if (options.wasmRuntime !== undefined) {
    options.wasmRuntime = parseWasmRuntime(String(options.wasmRuntime));
  }

  if (options.target !== undefined) {
    validateTargetTriple(options.target);
  }

  if (options.jobs !== undefined) {
    options.jobs = parseJobs(options.jobs);
  }
}

function parseOptimizationLevel(
  value: string | undefined,
): CliOptimizationLevel {
  const raw = value ?? "0";
  if (/^[0-3]$/.test(raw)) {
    return raw as CliOptimizationLevel;
  }

  throw new BuildValidationError(
    `Invalid optimization level "${raw}". Use one of: 0, 1, 2, 3.`,
    BUILD_INVALID_OPTIMIZATION_CODE,
  );
}

function parseEmitType(value: string): CliEmitType {
  switch (value) {
    case "llvm":
    case "ast":
    case "tokens":
    case "formatted":
      return value;
    default:
      throw new BuildValidationError(
        `Invalid emit type "${value}". Use one of: llvm, ast, tokens, formatted.`,
        BUILD_INVALID_EMIT_CODE,
      );
  }
}

function parseWasmRuntime(
  value: string,
): NonNullable<CompileOptions["wasmRuntime"]> {
  switch (value) {
    case "freestanding":
    case "host":
      return value;
    default:
      throw new BuildValidationError(
        `Invalid wasm runtime mode "${value}". Use one of: freestanding, host.`,
        BUILD_INVALID_WASM_RUNTIME_CODE,
      );
  }
}

function validateTargetTriple(value: string): void {
  if (isSupportedCodegenTarget(value)) return;

  throw new BuildValidationError(
    getUnsupportedCodegenTargetMessage(value),
    BUILD_UNSUPPORTED_TARGET_CODE,
  );
}

function parseJobs(value: string | number): number {
  const raw = String(value);
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new BuildValidationError(
      `Invalid jobs count "${raw}". Use a positive integer greater than zero.`,
      BUILD_INVALID_JOBS_CODE,
    );
  }

  const jobs = Number(raw);
  if (!Number.isSafeInteger(jobs)) {
    throw new BuildValidationError(
      `Invalid jobs count "${raw}". Use a safe positive integer.`,
      BUILD_INVALID_JOBS_CODE,
    );
  }

  return jobs;
}

/**
 * Internal compilation implementation
 */
function processCodeInternal(
  content: string,
  filePath: string,
  options: CompileOptions,
  programArgs?: string[],
): void {
  // Every build resolves modules: the implicit Error prelude provides the
  // runtime check helpers that generated code calls.
  const hasImports = shouldResolveImportsForCompilation(options);

  runDeferredBuild(
    hasImports
      ? compileWithModules(content, filePath, options, programArgs)
      : compileSingleFile(content, filePath, options, programArgs),
    options,
  );
}

/**
 * Builds the executable once the compiler's frames have returned. Clang runs
 * for most of a large build; with the AST, checker and IR unreachable by then
 * and collected, the runtime returns their pages to the system, so the
 * compiler's memory and clang's do not add up.
 */
export type DeferredBuild = NativeBuildStep | undefined;

/** The clang step of a build: paths and arguments only, never the IR. */
export interface NativeBuildStep {
  filePath: string;
  outputPath: string;
  programArgs: string[] | undefined;
}

export function runDeferredBuild(
  build: DeferredBuild,
  options: CompileOptions,
): void {
  if (!build) return;
  (globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc(true);
  traceMemory("before clang");
  const binaryResult: CompileBinaryAndRunResult = compileBinaryAndRun(
    build.outputPath,
    options,
    build.programArgs,
  );
  if (shouldEmitBuildJsonReport(options)) {
    emitBuildJsonSuccess(build.filePath, options, {
      llvm: build.outputPath,
      executable: binaryResult.compile.executablePath,
    });
  }
}

/**
 * Internal async compilation implementation.
 */
async function processCodeInternalAsync(
  content: string,
  filePath: string,
  options: CompileOptions,
  programArgs?: string[],
): Promise<void> {
  runDeferredBuild(
    await compileToDeferredBuildAsync(content, filePath, options, programArgs),
    options,
  );
}

/** The async compile phase alone: writes the IR and describes the build. */
export async function compileToDeferredBuildAsync(
  content: string,
  filePath: string,
  options: CompileOptions,
  programArgs?: string[],
): Promise<DeferredBuild> {
  return shouldResolveImportsForCompilation(options)
    ? await compileWithModulesAsync(content, filePath, options, programArgs)
    : compileSingleFile(content, filePath, options, programArgs);
}

export function needsNativeRuntimeObjects(options: CompileOptions): boolean {
  if (options.skipRuntime || isWasmTarget(options.target)) {
    return false;
  }

  return (
    options.emit !== "ast" &&
    options.emit !== "tokens" &&
    options.emit !== "formatted"
  );
}

function shouldResolveImportsForCompilation(options: CompileOptions): boolean {
  return (
    options.emit !== "ast" &&
    options.emit !== "tokens" &&
    options.emit !== "formatted"
  );
}

const IMPORT_DECLARATION_CANDIDATE = /\bimport\b/;

export function sourceStartsWithImportDeclaration(content: string): boolean {
  let index = 0;
  while (index < content.length) {
    const code = content.charCodeAt(index);
    if (code !== 9 && code !== 10 && code !== 13 && code !== 32) break;
    index++;
  }

  if (!content.startsWith("import", index)) return false;

  const boundary = content.charCodeAt(index + 6);
  return !(
    boundary === 95 ||
    (boundary >= 48 && boundary <= 57) ||
    (boundary >= 65 && boundary <= 90) ||
    (boundary >= 97 && boundary <= 122)
  );
}

export function sourceMightContainImportDeclaration(content: string): boolean {
  return IMPORT_DECLARATION_CANDIDATE.test(content);
}

export function sourceContainsImportDeclaration(
  content: string,
  filePath: string,
): boolean {
  if (sourceStartsWithImportDeclaration(content)) return true;
  if (!sourceMightContainImportDeclaration(content)) {
    return false;
  }

  try {
    return lexWithGrammar(content, filePath).some(
      (token) => token.type === TokenType.Import,
    );
  } catch {
    // Preserve the old conservative route for lexically invalid code so parser
    // diagnostics still decide the final error.
    return content.includes("import ");
  }
}

/**
 * Compile with module resolution (for files with imports)
 */
/** The module compiler for a file, configured from the CLI options. */
function createModuleCompiler(
  filePath: string,
  options: CompileOptions,
): Compiler {
  const hostDefaults = getHostDefaults();
  return new Compiler({
    filePath,
    outputPath: options.output,
    emitType: options.emit,
    formatterOptions:
      options.emit === "formatted"
        ? loadFormatterConfig(filePath).options
        : undefined,
    verbose: options.verbose,
    resolveImports: !options.cache,
    useCache: options.cache,
    objectFiles: options.object ? normalizeArray(options.object) : undefined,
    libraries: options.lib ? normalizeArray(options.lib) : undefined,
    libraryPaths: options.libPath ? normalizeArray(options.libPath) : undefined,
    target: options.target || hostDefaults.target,
    sysroot: options.sysroot,
    clangFlags: getCompilerDriverFlags(options),
    dwarf: options.dwarf,
    debugIrPath: options.debugIrPath,
    optimizationLevel: options.O ? parseInt(options.O) : 0,
    treeShakeTopLevelFunctions: shouldTreeShakeTopLevelFunctions(options),
    jobs: options.jobs ? parseInt(String(options.jobs)) : undefined,
    requireEntryPoint: !options.shared,
  });
}

/** Report a module compilation result and write, build or run its output. */
function finishModuleCompilation(
  result: CompilationResult,
  filePath: string,
  options: CompileOptions,
  programArgs?: string[],
): DeferredBuild {
  if (!result.success) {
    if (result.errors) {
      if (shouldEmitBuildJsonReport(options)) {
        throw new CompilationDiagnosticsError(result.errors);
      }
      console.error(diagnosticFormatter.formatErrors(result.errors));
    }
    if (options.watch) {
      throw new Error("Compilation failed");
    }
    process.exit(1);
  }

  printBuildWarnings(result.warnings ?? [], filePath, options);
  if (result.ast) writeCHeader(result.ast, filePath, options);

  // Handle different emit types
  if (options.emit === "ast" && result.ast) {
    console.log(JSON.stringify(result.ast, null, 2));
    return;
  }

  if (options.emit === "formatted" && result.output) {
    if (options.write) {
      assertWritableInputFilePath(filePath);
      writeFileAtomically(filePath, result.output);
      if (options.verbose) log.info(`Formatted ${filePath}`);
    } else {
      process.stdout.write(result.output);
    }
    return;
  }

  // For cached compilation, the executable is already created
  if (options.cache) {
    if (shouldEmitBuildJsonReport(options)) {
      emitBuildJsonSuccess(filePath, options, {
        executable: getCachedExecutablePath(filePath, options),
      });
      return;
    }

    // `run` leaves stdout to the program.
    if (result.output && (!options.run || options.verbose)) {
      console.log(result.output);
    }
    printCacheStatsIfRequested(result, options);

    if (options.run) {
      runCachedExecutable(filePath, options, programArgs);
    }
    return;
  }

  // Write LLVM IR and optionally compile/run
  if (result.output) {
    return writeLlvmOutputAndMaybeBuild(
      filePath,
      options,
      result.output,
      programArgs,
    );
  }
  return undefined;
}

function compileWithModules(
  content: string,
  filePath: string,
  options: CompileOptions,
  programArgs?: string[],
): DeferredBuild {
  const compiler = createModuleCompiler(filePath, options);
  const endCompilation = startPhaseTimer("Compilation", options);
  const result = compiler.compile(content);
  endCompilation();
  return finishModuleCompilation(result, filePath, options, programArgs);
}

/**
 * Compile imports with module resolution using async backends when available.
 */
async function compileWithModulesAsync(
  content: string,
  filePath: string,
  options: CompileOptions,
  programArgs?: string[],
): Promise<DeferredBuild> {
  const compiler = createModuleCompiler(filePath, options);
  const endCompilation = startPhaseTimer("Compilation", options);
  const result = await compiler.compileAsync(content);
  endCompilation();
  return finishModuleCompilation(result, filePath, options, programArgs);
}

/**
 * Single-file compilation (no imports)
 */
function compileSingleFile(
  content: string,
  filePath: string,
  options: CompileOptions,
  programArgs?: string[],
): DeferredBuild {
  // 1. Lexing
  const endLexing = startPhaseTimer("Lexing", options);
  let tokens: ReturnType<typeof lexWithGrammar> = [];
  if (options.emit === "tokens") {
    try {
      tokens = lexWithGrammar(content, filePath);
    } catch {
      // Lexer might fail on new syntax not yet in grammar.bpl
    }
  }
  endLexing();

  if (options.emit === "tokens") {
    console.log(JSON.stringify(tokens, null, 2));
    return undefined;
  }

  // 2. Parsing
  const endParsing = startPhaseTimer("Parsing", options);
  const parser = new Parser(content, filePath, tokens);
  const ast = parser.parse(true);
  endParsing();

  if (options.emit === "ast") {
    console.log(JSON.stringify(ast, null, 2));
    return undefined;
  }

  if (options.emit === "formatted") {
    const formatter = new Formatter(loadFormatterConfig(filePath).options);
    const formatted = formatter.format(ast, content);
    if (options.write) {
      assertWritableInputFilePath(filePath);
      writeFileAtomically(filePath, formatted);
      if (options.verbose) log.info(`Formatted ${filePath}`);
    } else {
      process.stdout.write(formatted);
    }
    return undefined;
  }

  // 3. Type Checking
  const endTypeChecking = startPhaseTimer("TypeChecking", options);
  const typeChecker = new TypeChecker({
    skipImportResolution: options.prelude === false,
  });
  // BUG-128: Check for main function in entry point files
  typeChecker.checkProgram(ast, undefined, { isEntryPoint: !options.shared });
  endTypeChecking();

  const typeErrors = typeChecker.getErrors();
  if (typeErrors.length > 0) {
    if (shouldEmitBuildJsonReport(options)) {
      throw new CompilationDiagnosticsError(typeErrors);
    }
    console.error(diagnosticFormatter.formatErrors(typeErrors));
    if (options.watch) {
      throw new Error("Type checking failed");
    }
    process.exit(1);
  }

  printBuildWarnings(typeChecker.getWarnings(), filePath, options);

  if (options.verbose) {
    log.info("Semantic analysis completed successfully.");
  }

  // 4. Code Generation
  const endCodeGeneration = startPhaseTimer("CodeGeneration", options);
  const hostDefaults = getHostDefaults();
  const generator = new CodeGenerator({
    target: options.target || hostDefaults.target,
    dwarf: options.dwarf,
    debugIrPath: options.debugIrPath,
    optimizationLevel: options.O ? parseInt(options.O) : 0,
    treeShakeTopLevelFunctions: shouldTreeShakeTopLevelFunctions(options),
    clangFlags: getCompilerDriverFlags(options),
  });
  const ir = generator.generate(ast, filePath);
  endCodeGeneration();

  writeCHeader(ast, filePath, options);
  return writeLlvmOutputAndMaybeBuild(filePath, options, ir, programArgs);
}

/**
 * Warnings never fail a build. Show the entry file's on stderr, as `check`
 * does; JSON reports keep stdout parseable and stay quiet.
 */
function printBuildWarnings(
  allWarnings: CompilerError[],
  filePath: string,
  options: CompileOptions,
): void {
  if (shouldEmitBuildJsonReport(options)) return;
  const warnings = warningsForFile(allWarnings, filePath);
  if (warnings.length > 0) {
    console.error(diagnosticFormatter.formatErrors(warnings));
  }
}

/**
 * Normalize string or string array to array
 */
function normalizeArray(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function writeCHeader(
  program: AST.Program,
  filePath: string,
  options: CompileOptions,
): void {
  if (!options.header) return;
  const headerPath = path.resolve(options.header);
  if (
    [filePath, options.output!, getLlvmOutputPath(filePath, options)].some(
      (candidate) => path.resolve(candidate) === headerPath,
    )
  ) {
    throw new BuildValidationError(
      "Header output must differ from source, library, and LLVM output paths",
      BUILD_INVALID_SHARED_OPTIONS_CODE,
    );
  }
  const content = generateCExportHeader(program);
  assertWritableBuildOutputPath(headerPath);
  writeFileAtomically(headerPath, content);
}

function getCompilerDriverFlags(options: CompileOptions): string[] | undefined {
  const flags = normalizeArray(options.clangFlag);
  if (options.cpu) {
    flags.push(`-mcpu=${options.cpu}`);
  }
  if (options.march) {
    flags.push(`-march=${options.march}`);
  }
  return flags.length > 0 ? flags : undefined;
}

function startPhaseTimer(label: string, options: CompileOptions): () => void {
  if (options.verbose) {
    return log.time(label);
  }
  if (!options.time) {
    return () => {};
  }

  const start = performance.now();
  return () => {
    log.info(`${label}: ${(performance.now() - start).toFixed(2)}ms`);
  };
}

function getLlvmOutputPath(filePath: string, options: CompileOptions): string {
  if (!options.output) {
    return filePath.replace(/\.[^/.]+$/, "") + ".ll";
  }

  return options.output.endsWith(".ll")
    ? options.output
    : `${options.output}.ll`;
}

function isSameFile(outputPath: string, sourcePath: string): boolean {
  if (path.resolve(outputPath) === path.resolve(sourcePath)) return true;
  // Hard links and case-insensitive file systems reach the same file through
  // a different path (symlinked outputs are refused separately).
  try {
    // BigInt stats: large inode numbers lose precision as JS numbers.
    const output = fs.statSync(outputPath, { bigint: true });
    const source = fs.statSync(sourcePath, { bigint: true });
    return output.dev === source.dev && output.ino === source.ino;
  } catch {
    return false;
  }
}

function assertOutputIsNotSource(outputPath: string, sourcePath: string): void {
  if (!isSameFile(outputPath, sourcePath)) return;
  throw new BuildValidationError(
    `Output path would overwrite the source file: ${sourcePath}. Pass -o with a different path.`,
    BUILD_OUTPUT_IS_SOURCE_CODE,
  );
}

function assertWritableBuildOutputPath(outputPath: string): void {
  try {
    assertWritableFileOutputPath(outputPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = getBuildOutputErrorCode(message);
    if (code) {
      throw new BuildValidationError(message, code);
    }
    throw error;
  }
}

function getBuildOutputErrorCode(message: string): string | undefined {
  if (message.startsWith("Output path is a symbolic link:")) {
    return BUILD_OUTPUT_SYMLINK_CODE;
  }
  if (message.startsWith("Output path is a directory:")) {
    return BUILD_OUTPUT_DIRECTORY_CODE;
  }
  if (message.startsWith("Output path is not a regular file:")) {
    return BUILD_OUTPUT_NOT_FILE_CODE;
  }
  if (message.startsWith("Output directory not found:")) {
    return BUILD_OUTPUT_PARENT_NOT_FOUND_CODE;
  }
  if (
    message.startsWith("Output parent path is a symbolic link:") ||
    message.startsWith("Output parent path contains a symbolic link:")
  ) {
    return BUILD_OUTPUT_PARENT_SYMLINK_CODE;
  }
  if (message.startsWith("Output parent path is not a directory:")) {
    return BUILD_OUTPUT_PARENT_NOT_DIRECTORY_CODE;
  }

  return undefined;
}

function writeLlvmOutputAndMaybeBuild(
  filePath: string,
  options: CompileOptions,
  ir: string,
  programArgs?: string[],
): DeferredBuild {
  if (isVirtualSourceLabel(filePath) && !options.output) {
    writeVirtualLlvmOutputAndMaybeBuild(filePath, options, ir, programArgs);
    return undefined;
  }

  const outputPath = getLlvmOutputPath(filePath, options);
  assertWritableBuildOutputPath(outputPath);
  assertOutputIsNotSource(outputPath, filePath);

  if (shouldCompileExecutable(options)) {
    const executablePath = getExecutableOutputPath(outputPath, options);
    assertWritableBuildOutputPath(executablePath);
    // An extensionless source (e.g. a bpl.json entry "app") would otherwise
    // be replaced by its own executable.
    assertOutputIsNotSource(executablePath, filePath);
  }

  writeFileAtomically(outputPath, ir);

  if (
    !shouldEmitBuildJsonReport(options) &&
    (options.verbose || (!options.run && options.emit === "llvm"))
  ) {
    log.info(`LLVM IR written to ${outputPath}`);
  }

  if (shouldCompileExecutable(options)) {
    return { filePath, outputPath, programArgs };
  }
  if (shouldEmitBuildJsonReport(options)) {
    emitBuildJsonSuccess(filePath, options, { llvm: outputPath });
  }
  return undefined;
}

function isVirtualSourceLabel(filePath: string): boolean {
  return filePath === "<eval>" || filePath === "<stdin>";
}

function writeVirtualLlvmOutputAndMaybeBuild(
  filePath: string,
  options: CompileOptions,
  ir: string,
  programArgs?: string[],
): void {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bpl-virtual-build-"));
  const outputPath = path.join(
    tempDir,
    filePath === "<stdin>" ? "stdin.ll" : "eval.ll",
  );

  // `bpl -e` and `bpl --stdin` run the program like `bpl run`; an explicit
  // `--emit llvm` (or a JSON report) prints the IR instead.
  const runProgram =
    options.run === true ||
    (options.emitDefaulted === true && !shouldEmitBuildJsonReport(options));
  let exitCode = 0;
  try {
    writeFileAtomically(outputPath, ir);

    if (shouldCompileExecutable(options) || runProgram) {
      const compileResult = compileToBinary(outputPath, options);
      if (!compileResult.success) {
        throw new Error(compileResult.error || "Compilation failed");
      }

      if (runProgram && compileResult.executablePath) {
        const runResult = runExecutable(
          compileResult.executablePath,
          programArgs || [],
          options.verbose,
        );
        if (runResult.error) {
          throw new Error(runResult.error);
        }
        exitCode = runResult.exitCode;
      }
    }

    if (shouldEmitBuildJsonReport(options)) {
      emitBuildJsonSuccess(filePath, options, { inlineLlvm: ir });
    } else if (!runProgram) {
      console.log(ir);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  // The program's own status, as `bpl run` reports it.
  if (exitCode !== 0) process.exit(exitCode);
}

function runCachedExecutable(
  filePath: string,
  options: CompileOptions,
  programArgs?: string[],
): void {
  const execPathBase = options.output || filePath.replace(/\.[^/.]+$/, "");
  const execPath = path.isAbsolute(execPathBase)
    ? execPathBase
    : path.resolve(execPathBase);

  const runResult = runExecutable(execPath, programArgs || [], options.verbose);

  if (!runResult.success) {
    if (runResult.error) {
      log.error(runResult.error);
    }
    process.exit(runResult.exitCode);
  }
}

/** Output of a successful file build, shared with the dev process lifecycle. */
export function getCompiledExecutablePath(
  filePath: string,
  options: CompileOptions,
): string | undefined {
  if (isWasmTarget(options.target)) return undefined;
  if (["ast", "tokens", "formatted"].includes(options.emit ?? ""))
    return undefined;
  if (!shouldCompileExecutable(options)) return undefined;
  return options.cache
    ? getCachedExecutablePath(filePath, options)
    : getExecutableOutputPath(getLlvmOutputPath(filePath, options), options);
}

function getCachedExecutablePath(
  filePath: string,
  options: CompileOptions,
): string {
  const execPathBase = options.output || filePath.replace(/\.[^/.]+$/, "");
  return path.isAbsolute(execPathBase)
    ? execPathBase
    : path.resolve(execPathBase);
}

function shouldEmitBuildJsonReport(options: CompileOptions): boolean {
  return (
    Boolean(options.json) &&
    (options.shared ||
      Boolean(options.header) ||
      (options.emit !== "ast" &&
        options.emit !== "tokens" &&
        options.emit !== "formatted"))
  );
}

function emitBuildJsonSuccess(
  filePath: string,
  options: CompileOptions,
  output: BuildJsonOutput,
): void {
  const hostDefaults = getHostDefaults();
  console.log(
    JSON.stringify(
      createJsonReport(CLI_JSON_CHECKS.build, true, {
        file: filePath,
        emit: options.emit ?? "binary",
        target: options.target || hostDefaults.target,
        cache: Boolean(options.cache),
        output: {
          ...output,
          ...(options.header ? { header: path.resolve(options.header) } : {}),
        },
      }),
      null,
      2,
    ),
  );
}

/** User-facing text for an error: its message, without the internal class name. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatCompilationErrorMessage(error: unknown): string {
  if (error instanceof CompilerError) {
    return stripAnsi(diagnosticFormatter.formatError(error));
  }
  if (error instanceof Error) {
    return stripAnsi(error.message);
  }
  return stripAnsi(String(error));
}

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_PATTERN, "");
}

function shouldCompileExecutable(options: CompileOptions): boolean {
  return options.emit === "llvm" || Boolean(options.run) || !options.emit;
}

function shouldTreeShakeTopLevelFunctions(options: CompileOptions): boolean {
  return (
    !options.shared &&
    shouldCompileExecutable(options) &&
    (options.emit !== "llvm" || options.emitDefaulted === true) &&
    !options.cache &&
    !options.debug &&
    !options.dwarf
  );
}

function printCacheStatsIfRequested(
  result: { stats?: { cache?: CacheStatsForOutput } },
  options: CompileOptions,
): void {
  if (!options.cacheStats || !result.stats?.cache) {
    return;
  }

  const stats = result.stats.cache;
  console.log(
    [
      "Cache stats:",
      `modules=${stats.totalModules}`,
      `hits=${stats.hits}`,
      `misses=${stats.misses}`,
      `compiled=${stats.compiled}`,
      `reused=${stats.reused}`,
      `jobs=${stats.jobs}`,
      `sizeKb=${(stats.cacheSize / 1024).toFixed(2)}`,
    ].join(" "),
  );
}

interface CacheStatsForOutput {
  totalModules: number;
  cacheSize: number;
  hits: number;
  misses: number;
  compiled: number;
  reused: number;
  jobs: number;
}
