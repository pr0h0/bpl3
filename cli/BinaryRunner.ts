import {
  hasAddressSanitizer,
  prepareLLVMForAddressSanitizer,
} from "../compiler/common/LLVMAddressSanitizer";
/**
 * Binary Runner
 * Handles compilation of LLVM IR to executable and execution
 */

import { spawnSync } from "child_process";
import * as path from "path";
import * as fs from "fs";
import type { CompileOptions, HostDefaults } from "./types";
import {
  assertWritableFileOutputPath,
  getHostDefaults,
  getNativeLinkerFlags,
  normalizeArrayOption,
} from "./utils";
import {
  getCompilerDriver,
  getCompilerDriverTimeoutMs,
  isWasmTarget as isCompilerDriverWasmTarget,
} from "../compiler/common/CompilerDriver";
import { getOptionalPositiveIntegerEnv } from "../compiler/common/Env";
import { Logger } from "../compiler/common/Logger";
import { getBplHome } from "../compiler/common/PathResolver";
import { findSymlinkedParentPath } from "../compiler/common/PathSafety";
import { hasHostedWasmRuntimeComponent } from "../compiler/common/TargetTriple";
import {
  formatCommandSpawnFailure,
  getProcessErrorCode,
} from "../compiler/common/ProcessErrors";
import {
  findWasmLinker,
  formatRequiredWasmLinkerError,
  formatUnlinkedWasmWarning,
  getWasmLinkerCandidates,
  getWasmLinkerProbeTimeoutMs,
  supportsWasmExceptions,
} from "./WasmToolchain";
import { resolveNativeRuntimeFiles } from "./NativeRuntimeFiles";
import { splitLlvmModule } from "./IrSplitter";
import * as os from "os";

const log = new Logger("BinaryRunner");

/**
 * The exception tag `__c_longjmp` thrown by the runtime's `__wasm_longjmp`.
 * LLVM 22 and newer leave it undefined, and earlier versions emit it in every
 * module that uses it, so it is defined weakly in a module of its own, which
 * clang reads from stdin.
 */
const WASM_EH_TAG_ASSEMBLY = `.globl __c_longjmp
.weak __c_longjmp
.tagtype __c_longjmp i32
__c_longjmp:
`;
const WASM_EH_TAG_STDIN_ARG = "-";

export function isWasmTarget(target?: string): boolean {
  return isCompilerDriverWasmTarget(target);
}

export function getWasmRuntimeMode(
  options: CompileOptions,
  target?: string,
): "freestanding" | "host" {
  if (
    options.wasmRuntime &&
    options.wasmRuntime !== "host" &&
    options.wasmRuntime !== "freestanding"
  ) {
    throw new Error(
      `Unsupported wasm runtime mode "${options.wasmRuntime}". Use "freestanding" or "host".`,
    );
  }

  if (options.wasmRuntime === "host") {
    return "host";
  }
  if (options.wasmRuntime === "freestanding") {
    return "freestanding";
  }

  if (hasHostedWasmRuntimeComponent(target)) {
    return "host";
  }

  return "freestanding";
}

function isEnvFlagEnabled(value: string | undefined): boolean {
  if (!value) return false;
  return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutablePath(command: string): string | undefined {
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    const resolved = path.resolve(command);
    return isExecutableFile(resolved) ? resolved : undefined;
  }

  const pathEnv = process.env.PATH;
  if (!pathEnv) return undefined;

  for (const entry of pathEnv.split(path.delimiter)) {
    if (!entry) continue;
    const candidate = path.join(entry, command);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

function getWasmClangFuseLdArg(
  wasmLinker: string | undefined,
): string | undefined {
  if (!wasmLinker) return undefined;
  if (wasmLinker === "ld.lld") return "-fuse-ld=lld";

  const resolvedLinker = resolveExecutablePath(wasmLinker);
  if (resolvedLinker) return `-fuse-ld=${resolvedLinker}`;

  return "-fuse-ld=lld";
}

/**
 * Result of binary compilation
 */
export interface CompileResult {
  success: boolean;
  executablePath?: string;
  error?: string;
}

/**
 * Result of program execution
 */
export interface RunResult {
  success: boolean;
  exitCode: number;
  error?: string;
}

export interface CompileBinaryAndRunResult {
  compile: CompileResult;
  run?: RunResult;
}

/**
 * Compile LLVM IR to a native executable using an LLVM-capable compiler driver.
 */
export function compileToBinary(
  irPath: string,
  options: CompileOptions,
): CompileResult {
  const execPath = getExecutableOutputPath(irPath, options);
  let tempExecPath: string;
  let clangArgs: string[];
  let sanitizedIR: string | undefined;
  let splitDirectory: string | undefined;
  try {
    assertReadableCompileInput(irPath, "LLVM IR input");
    assertWritableFileOutputPath(execPath);
    for (const objectPath of normalizeArrayOption(options.object)) {
      assertReadableCompileInput(objectPath, "Link object input");
    }
    if (options.sysroot) {
      assertReadableDirectoryInput(options.sysroot, "Sysroot input");
    }
    for (const libPath of normalizeArrayOption(options.libPath)) {
      assertReadableDirectoryInput(libPath, "Library search path input");
    }
    const hostDefaults = getHostDefaults();
    tempExecPath = createTemporaryOutputPath(execPath);
    let compileIR = irPath;
    const flags = normalizeArrayOption(options.clangFlag);
    if (hasAddressSanitizer(flags)) {
      const sanitizedPath = tempExecPath + ".ll";
      const prepared = prepareLLVMForAddressSanitizer(
        fs.readFileSync(irPath, "utf8"),
        flags,
      );
      const descriptor = fs.openSync(sanitizedPath, "wx", 0o600);
      sanitizedIR = sanitizedPath;
      try {
        fs.writeFileSync(descriptor, prepared);
      } finally {
        fs.closeSync(descriptor);
      }
      compileIR = sanitizedIR;
    }
    const parallel = compileInParallelParts(compileIR, options, hostDefaults);
    if (parallel && "error" in parallel) {
      if (sanitizedIR) removeBestEffort(sanitizedIR);
      return { success: false, error: parallel.error };
    }
    splitDirectory = parallel?.directory;
    clangArgs = buildClangArgs(
      compileIR,
      tempExecPath,
      options,
      hostDefaults,
      parallel ? parallel.objects : [compileIR],
      execPath,
    );
  } catch (error) {
    if (sanitizedIR) removeBestEffort(sanitizedIR);
    if (splitDirectory)
      fs.rmSync(splitDirectory, { recursive: true, force: true });
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const hostDefaults = getHostDefaults();
  const target = options.target ?? hostDefaults.target;
  const clangCommand = getCompilerDriver(target);

  if (options.verbose) {
    log.info("---------------------------------------------");
    log.info("Compiling LLVM IR to executable with compiler driver...");
    log.info("---------------------------------------------");
    log.debug(`${clangCommand} ${clangArgs.join(" ")}`);
  }

  let compileResult: ReturnType<typeof spawnSync>;
  try {
    const readsStdin = clangArgs.includes(WASM_EH_TAG_STDIN_ARG);
    const verboseStdin = readsStdin ? "pipe" : "inherit";
    compileResult = spawnSync(clangCommand, clangArgs, {
      stdio: options.verbose ? [verboseStdin, "inherit", "inherit"] : "pipe",
      input: readsStdin ? WASM_EH_TAG_ASSEMBLY : undefined,
      timeout: getCompilerDriverTimeoutMs(),
    });
  } finally {
    if (sanitizedIR) removeBestEffort(sanitizedIR);
    if (splitDirectory)
      fs.rmSync(splitDirectory, { recursive: true, force: true });
  }

  if (compileResult.status !== 0) {
    const stderr = compileResult.stderr?.toString() ?? "";
    const spawnError = compileResult.error
      ? formatCompileSpawnError(compileResult.error, clangCommand)
      : "";
    removeBestEffort(tempExecPath);
    return {
      success: false,
      error: `Failed to compile LLVM IR with ${clangCommand}${stderr || spawnError ? `\n${stderr || spawnError}` : ""}`,
    };
  }

  const tempExecStats = tryLstat(tempExecPath);
  if (!tempExecStats?.isFile()) {
    removeBestEffort(tempExecPath);
    return {
      success: false,
      error: `Compiler driver did not create executable output: ${execPath}`,
    };
  }

  try {
    const existingExecStats = tryLstat(execPath);
    if (existingExecStats?.isFile()) {
      fs.chmodSync(tempExecPath, existingExecStats.mode & 0o777);
    }
    fs.renameSync(tempExecPath, execPath);
  } catch (error) {
    removeBestEffort(tempExecPath);
    return {
      success: false,
      error: `Failed to finalize executable output ${execPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (options.verbose) {
    log.info(`Executable created: ${execPath}`);
  }

  return {
    success: true,
    executablePath: execPath,
  };
}

export function getExecutableOutputPath(
  irPath: string,
  options: CompileOptions,
): string {
  const hostDefaults = getHostDefaults();
  const target = options.target ?? hostDefaults.target;
  let execPathBase: string;
  if (isWasmTarget(target)) {
    execPathBase = irPath.endsWith(".wasm.ll")
      ? irPath.replace(/\.ll$/, "")
      : irPath.replace(/\.ll$/, ".wasm");
  } else {
    execPathBase = irPath.replace(/\.ll$/, "");
  }

  return path.isAbsolute(execPathBase)
    ? execPathBase
    : path.resolve(execPathBase);
}

/**
 * Run a compiled executable
 */
export function runExecutable(
  execPath: string,
  programArgs: string[] = [],
  verbose: boolean = false,
): RunResult {
  if (verbose) {
    log.info("---------------------------------------------");
    log.info(`Running executable: ${execPath}`);
    log.info("---------------------------------------------");
  }

  const runResult = spawnSync(execPath, programArgs, {
    stdio: "inherit",
    ...getRunTimeoutOption(),
  });

  if (runResult.error) {
    const error = formatRunSpawnError(runResult.error, execPath);
    return {
      success: false,
      exitCode: 1,
      error,
    };
  }

  const exitCode = runResult.status ?? 1;

  if (verbose) {
    log.info("---------------------------------------------");
    if (exitCode !== 0) {
      log.error(`Program exited with code ${exitCode}`);
    }
  }

  return {
    success: exitCode === 0,
    exitCode,
  };
}

/**
 * Compile and optionally run in one step
 */
export function compileBinaryAndRun(
  irPath: string,
  options: CompileOptions,
  programArgs?: string[],
): CompileBinaryAndRunResult {
  const compileResult = compileToBinary(irPath, options);

  if (!compileResult.success) {
    if (options.json || options.watch) {
      throw new Error(compileResult.error || "Compilation failed");
    }
    log.error(compileResult.error || "Compilation failed");
    process.exit(1);
  }

  let runResult: RunResult | undefined;
  if (options.run && compileResult.executablePath) {
    runResult = runExecutable(
      compileResult.executablePath,
      programArgs,
      options.verbose,
    );

    if (!runResult.success) {
      if (options.watch) {
        throw new Error(
          runResult.error || `Program exited with code ${runResult.exitCode}`,
        );
      }
      if (options.json && runResult.error) {
        throw new Error(runResult.error);
      }
      if (runResult.error) {
        log.error(runResult.error);
      }
      process.exit(runResult.exitCode);
    }
  }

  return {
    compile: compileResult,
    run: runResult,
  };
}

/**
 * Build clang command line arguments
 */
/** IR below this size compiles quickly enough as one module. */
const PARALLEL_SPLIT_MIN_IR_BYTES = 4 * 1024 * 1024;
/** Roughly the IR each parallel part should hold. */
const PARALLEL_SPLIT_PART_BYTES = 2 * 1024 * 1024;

/**
 * Compiles a large native module as several parts in parallel (see
 * IrSplitter.ts) and returns their object files, or undefined to compile the
 * module whole. `BPL_SPLIT_IR=0` disables it; `BPL_SPLIT_IR=force` splits
 * any module that the splitter accepts, for testing.
 */
function compileInParallelParts(
  irPath: string,
  options: CompileOptions,
  hostDefaults: HostDefaults,
): { directory: string; objects: string[] } | { error: string } | undefined {
  const mode = process.env.BPL_SPLIT_IR;
  if (mode === "0") return undefined;
  const target = options.target ?? hostDefaults.target;
  const flags = normalizeArrayOption(options.clangFlag);
  if (
    process.platform === "win32" ||
    isWasmTarget(target) ||
    options.dwarf ||
    options.shared ||
    // A bare argument is an extra input (a C file or object) or the value of
    // the previous flag; either way the parts must not receive it.
    flags.some((flag) => !flag.startsWith("-")) ||
    flags.some((flag) =>
      /^-f(no-)?lto|^-flto|^-save-temps|^-S$|^-c$|^-E$/.test(flag),
    )
  )
    return undefined;
  const size = fs.statSync(irPath).size;
  if (mode !== "force" && size < PARALLEL_SPLIT_MIN_IR_BYTES) return undefined;
  const cpus =
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length;
  const parts = Math.min(
    8,
    Math.max(cpus, mode === "force" ? 2 : 1),
    mode === "force"
      ? Math.max(2, cpus)
      : Math.floor(size / PARALLEL_SPLIT_PART_BYTES),
  );
  if (parts < 2) return undefined;
  const modules = splitLlvmModule(fs.readFileSync(irPath, "utf8"), parts);
  if (!modules) return undefined;

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bpl-split-"));
  const compileArgs = [
    "-Wno-override-module",
    "-Wno-unused-command-line-argument",
  ];
  if (options.O) compileArgs.push(`-O${options.O}`);
  if (target) compileArgs.push("-target", target);
  if (options.sysroot) compileArgs.push("--sysroot", options.sysroot);
  if (options.cpu) compileArgs.push(`-mcpu=${options.cpu}`);
  if (options.march) compileArgs.push(`-march=${options.march}`);
  compileArgs.push(...flags.filter((flag) => !/^-l|^-L|^-Wl,/.test(flag)));
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const driver = quote(getCompilerDriver(target));
  const objects: string[] = [];
  const commands: string[] = [];
  modules.forEach((module, index) => {
    const source = path.join(directory, `part${index}.ll`);
    const object = path.join(directory, `part${index}.o`);
    fs.writeFileSync(source, module);
    objects.push(object);
    commands.push(
      `( ${driver} ${[...compileArgs, "-c", source, "-o", object].map(quote).join(" ")} > ${quote(`${object}.log`)} 2>&1; echo $? > ${quote(`${object}.status`)} ) &`,
    );
  });
  const result = spawnSync("sh", ["-c", `${commands.join("\n")}\nwait`], {
    stdio: "pipe",
    timeout: getCompilerDriverTimeoutMs(),
  });
  const failures = objects.filter((object) => {
    try {
      return fs.readFileSync(`${object}.status`, "utf8").trim() !== "0";
    } catch {
      return true;
    }
  });
  if (result.error || failures.length > 0) {
    const logs = failures
      .map((object) => {
        try {
          return fs.readFileSync(`${object}.log`, "utf8");
        } catch {
          return "";
        }
      })
      .join("\n");
    fs.rmSync(directory, { recursive: true, force: true });
    return {
      error: `Failed to compile LLVM IR with ${getCompilerDriver(target)}${logs || result.error ? `\n${logs || String(result.error)}` : ""}`,
    };
  }
  if (options.verbose) {
    log.info(`Compiled the module as ${parts} parallel parts`);
  }
  return { directory, objects };
}

function buildClangArgs(
  irPath: string,
  execPath: string,
  options: CompileOptions,
  hostDefaults: HostDefaults,
  inputs: string[] = [irPath],
  /** Where the output ends up; `execPath` may be a temporary name. */
  outputPath = execPath,
): string[] {
  const args: string[] = ["-Wno-override-module"];
  const target = options.target ?? hostDefaults.target;
  const wasmTarget = isWasmTarget(target);
  const wasmRuntimeMode = getWasmRuntimeMode(options, target);
  const wasmLinkerCandidates = getWasmLinkerCandidates();
  const wasmLinkerProbeTimeoutMs = getWasmLinkerProbeTimeoutMs(
    process.env,
    (message) => log.warn(message),
  );
  const wasmLinker = wasmTarget
    ? findWasmLinker(wasmLinkerCandidates, wasmLinkerProbeTimeoutMs)
    : undefined;
  const linkWasm = Boolean(wasmLinker);

  if (
    wasmTarget &&
    !wasmLinker &&
    isEnvFlagEnabled(process.env.BPL_REQUIRE_WASM_LD)
  ) {
    throw new Error(formatRequiredWasmLinkerError(wasmLinkerCandidates));
  }
  if (wasmTarget && !wasmLinker) {
    // Without a linker the driver can only compile (`-c`); say so, since the
    // output is an object that imports its memory and cannot be instantiated.
    log.warn(formatUnlinkedWasmWarning(outputPath, wasmLinkerCandidates));
  }

  // Debug info
  if (options.dwarf) {
    args.push("-g");
  }

  // Optimization level
  if (options.O) {
    args.push(`-O${options.O}`);
  }

  // Target triple
  if (target) {
    args.push("-target", target);
  }

  const wasmFuseLdArg = getWasmClangFuseLdArg(wasmLinker);
  if (wasmFuseLdArg) {
    args.push(wasmFuseLdArg);
  }

  if (wasmTarget) {
    // try/catch lowers to setjmp/longjmp, which WebAssembly implements with
    // its exception-handling instructions (see lib/runtime_wasm.ll). The
    // runtime uses those instructions, so the feature is always enabled.
    args.push("-fwasm-exceptions", "-mexception-handling");
    // For runtime_wasm_format.c; the LLVM IR carries the attribute itself.
    args.push("-fno-builtin");
    if (supportsWasmExceptions(getCompilerDriver(target))) {
      args.push("-mllvm", "-wasm-enable-sjlj");
    }
    if (linkWasm) {
      args.push(
        "-nostdlib",
        "-Wl,--no-entry",
        "-Wl,--export-all",
        "-Wl,--export-memory",
      );
      if (wasmRuntimeMode === "host") {
        args.push("-Wl,--allow-undefined");
      }
    } else {
      args.push("-c");
    }
  }

  // Sysroot for cross-compilation
  if (options.sysroot) {
    args.push("--sysroot", options.sysroot);
  }

  // CPU options
  if (options.cpu) {
    args.push(`-mcpu=${options.cpu}`);
  }

  if (options.march) {
    args.push(`-march=${options.march}`);
  }

  // Library paths
  for (const p of normalizeArrayOption(options.libPath)) {
    args.push(`-L${p}`);
  }

  // Additional clang flags
  for (const flag of normalizeArrayOption(options.clangFlag)) {
    args.push(flag);
  }

  // Explicitly link object files provided in options
  if (options.object) {
    const objs = normalizeArrayOption(options.object);
    objs.forEach((obj) => args.push(obj));
  }

  // Link runtime logic unless skipped
  if (!options.skipRuntime && !wasmTarget) {
    for (const runtimeFile of resolveNativeRuntimeFiles({ irPath })) {
      const alreadyLinkedSupport =
        (options.object &&
          normalizeArrayOption(options.object).includes(runtimeFile)) ||
        args.includes(runtimeFile);

      if (!alreadyLinkedSupport) {
        args.push(runtimeFile);
      }
    }
  }

  if (!options.skipRuntime && wasmTarget) {
    const runtimeWasmPath = path.join(getBplHome(), "lib", "runtime_wasm.ll");
    assertReadableRuntimeInput(runtimeWasmPath, "WebAssembly runtime IR");
    const runtimeWasmFormatPath = path.join(
      getBplHome(),
      "lib",
      "runtime_wasm_format.c",
    );
    assertReadableRuntimeInput(
      runtimeWasmFormatPath,
      "WebAssembly formatting runtime",
    );
    const alreadyLinked =
      (options.object &&
        normalizeArrayOption(options.object).includes(runtimeWasmPath)) ||
      args.includes(runtimeWasmPath);

    if (linkWasm && !alreadyLinked) {
      args.push(runtimeWasmPath, runtimeWasmFormatPath);
      if (supportsWasmExceptions(getCompilerDriver(target))) {
        args.push("-x", "assembler", WASM_EH_TAG_STDIN_ARG, "-x", "none");
      }
    }

    if (wasmRuntimeMode === "host") {
      const runtimeWasmHostPath = path.join(
        getBplHome(),
        "lib",
        "runtime_wasm_host.ll",
      );
      assertReadableRuntimeInput(
        runtimeWasmHostPath,
        "Hosted WebAssembly runtime IR",
      );
      const alreadyLinkedHostRuntime =
        (options.object &&
          normalizeArrayOption(options.object).includes(runtimeWasmHostPath)) ||
        args.includes(runtimeWasmHostPath);

      if (linkWasm && !alreadyLinkedHostRuntime) {
        args.push(runtimeWasmHostPath);
      }
    }
  }

  args.push(...inputs);

  // Libraries follow every input: a linker reads a static archive once, in
  // order, and takes only the members that earlier inputs need.
  for (const l of normalizeArrayOption(options.lib)) {
    args.push(`-l${l}`);
  }
  if (!wasmTarget) {
    args.push(...getNativeLinkerFlags(hostDefaults.os));
  }

  args.push("-o", execPath);

  return args;
}

function assertReadableRuntimeInput(filePath: string, label: string): void {
  const linkStats = tryLstat(filePath);
  if (!linkStats) {
    throw new Error(
      `${label} not found: ${filePath}. Run 'bun run build:runtime' or 'bpl doctor'.`,
    );
  }

  if (linkStats.isSymbolicLink() && !fs.existsSync(filePath)) {
    throw new Error(
      `${label} is a broken symbolic link: ${filePath}. Run 'bun run build:runtime' or 'bpl doctor'.`,
    );
  }

  const symlinkedParent = findSymlinkedParentPath(filePath);
  if (symlinkedParent) {
    throw new Error(
      `${label} parent path contains a symbolic link: ${symlinkedParent}. Run 'bun run build:runtime' or 'bpl doctor'.`,
    );
  }

  if (!fs.statSync(filePath).isFile()) {
    throw new Error(
      `${label} is not a file: ${filePath}. Run 'bun run build:runtime' or 'bpl doctor'.`,
    );
  }
}

function assertReadableCompileInput(filePath: string, label: string): void {
  const linkStats = tryLstat(filePath);
  if (!linkStats) {
    throw new Error(`${label} not found: ${filePath}.`);
  }

  if (linkStats.isSymbolicLink() && !fs.existsSync(filePath)) {
    throw new Error(`${label} is a broken symbolic link: ${filePath}.`);
  }

  if (!fs.statSync(filePath).isFile()) {
    throw new Error(`${label} is not a file: ${filePath}.`);
  }
}

function assertReadableDirectoryInput(filePath: string, label: string): void {
  const linkStats = tryLstat(filePath);
  if (!linkStats) {
    throw new Error(`${label} not found: ${filePath}.`);
  }

  if (linkStats.isSymbolicLink() && !fs.existsSync(filePath)) {
    throw new Error(`${label} is a broken symbolic link: ${filePath}.`);
  }

  if (!fs.statSync(filePath).isDirectory()) {
    throw new Error(`${label} is not a directory: ${filePath}.`);
  }
}

function createTemporaryOutputPath(outputPath: string): string {
  for (let attempt = 0; attempt < 10; attempt++) {
    const tempPath = path.join(
      path.dirname(path.resolve(outputPath)),
      `.${path.basename(outputPath)}.${process.pid}-${Date.now()}-${Math.random()
        .toString(16)
        .slice(2)}-${attempt}.tmp`,
    );
    if (tryLstat(tempPath)) {
      continue;
    }
    assertWritableFileOutputPath(tempPath);
    return tempPath;
  }

  throw new Error(
    `Failed to create temporary executable output for ${outputPath}`,
  );
}

function removeBestEffort(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true, recursive: true });
  } catch {
    // Best-effort cleanup only.
  }
}

function formatRunSpawnError(error: Error, execPath: string): string {
  const code = getProcessErrorCode(error);
  if (code === "ENOENT") {
    return `Executable not found: ${execPath}`;
  }
  if (code === "EACCES") {
    return `Executable is not runnable: ${execPath} (permission denied)`;
  }
  if (code === "ENOEXEC") {
    return `Executable format is not runnable on this host: ${execPath}`;
  }
  if (code === "ETIMEDOUT") {
    return `Executable timed out: ${execPath}`;
  }

  return `Failed to run executable ${execPath}: ${error.message}`;
}

function getRunTimeoutOption(): { timeout?: number } {
  const timeout = getOptionalPositiveIntegerEnv("BPL_RUN_TIMEOUT_MS", {
    warn: (message) => log.warn(message),
    fallbackAction: "running without timeout",
  });

  return timeout === undefined ? {} : { timeout };
}

function formatCompileSpawnError(error: Error, command: string): string {
  return (
    formatCommandSpawnFailure(command, error) ?? `${command}: ${error.message}`
  );
}

function tryLstat(filePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return null;
    }

    throw error;
  }
}
