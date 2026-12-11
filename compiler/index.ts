/**
 * BPL3 Compiler Main Entry Point
 *
 * This file orchestrates the compilation pipeline:
 * 1. Frontend: Lexing and Parsing
 * 2. Middleend: Type Checking and Semantic Analysis
 * 3. Backend: Code Generation (LLVM IR)
 * 4. Linking: Link LLVM IR with object files
 */

import { traceMemory } from "./common/MemoryTrace";
import {
  getNativeRuntimeSupportObjectPath,
  irNeedsNativeRuntime,
} from "./common/NativeRuntime";
import { uniqueModuleSymbols } from "./middleend/ModuleSymbolUniquer";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { resolveBplPath } from "./common/PathResolver";
import { getHostTargetTriple } from "./common/HostTarget";
import { CodeGenerator } from "./backend/CodeGenerator";
import { splitLlvmModule } from "./backend/LlvmModuleSplitter";
import {
  getUnsupportedCodegenTargetMessage,
  isSupportedCodegenTarget,
} from "./backend/codegen/BaseCodeGenerator";
import { ASTPrinter } from "./common/ASTPrinter";
import { CompilerError } from "./common/CompilerError";
import { compilerLog } from "./common/Logger";
import { Formatter } from "./formatter/Formatter";
import type { FormatterOptions } from "./formatter/FormatterOptions";
import { lexWithGrammar } from "./frontend/GrammarLexer";
import { Parser } from "./frontend/Parser";
import { Linker } from "./middleend/Linker";
import { ModuleCache, type ModuleCacheStats } from "./middleend/ModuleCache";
import { ModuleResolver } from "./middleend/ModuleResolver";
import { TypeChecker } from "./middleend/TypeChecker";

import type * as AST from "./common/AST";

/**
 * Configuration options for the BPL compiler.
 *
 * @example
 * ```typescript
 * const options: CompilerOptions = {
 *   filePath: "main.bpl",
 *   emitType: "llvm",
 *   resolveImports: true,
 *   target: "x86_64-linux-gnu"
 * };
 * ```
 */
export interface CompilerOptions {
  /** Path to the source file being compiled */
  filePath: string;
  /** Output path for the compiled binary/IR */
  outputPath?: string;
  /** Type of output to generate: 'llvm' (IR), 'ast' (JSON), 'tokens' (JSON), 'formatted' (BPL source) */
  emitType?: "llvm" | "ast" | "tokens" | "formatted";
  /** Explicit preferences for formatted output; no filesystem discovery in the API. */
  formatterOptions?: FormatterOptions;
  /** Enable verbose logging during compilation */
  verbose?: boolean;
  /** Enable full module resolution for imports */
  resolveImports?: boolean;
  /** Enable incremental compilation with caching */
  useCache?: boolean;
  /** Object files to link with the compiled binary */
  objectFiles?: string[];
  /** Libraries to link (-l flags) */
  libraries?: string[];
  /** Library search paths (-L flags) */
  libraryPaths?: string[];
  /** Target triple (e.g., 'x86_64-linux-gnu', 'aarch64-apple-darwin') */
  target?: string;
  /** Sysroot path for cross-compilation */
  sysroot?: string;
  /** Additional clang flags for linking */
  clangFlags?: string[];
  /** Generate DWARF debug information */
  dwarf?: boolean;
  /** Write generated LLVM IR to a diagnostic file; false disables BPL_DEBUG_IR */
  debugIrPath?: string | false;
  /** Continue scanning and report all errors (don't stop at first error) */
  collectAllErrors?: boolean;
  /** Optimization level (0-3, where 0=none, 3=aggressive) */
  optimizationLevel?: number;
  /** Omit unreachable ordinary top-level free functions during codegen */
  treeShakeTopLevelFunctions?: boolean;
  /** Parallel module compilation jobs for cached builds */
  jobs?: number;
  /** Require the compiled program to provide an executable main entry point */
  requireEntryPoint?: boolean;
}

/**
 * Result of a compilation operation.
 */
export interface CompilationResult {
  /** Whether compilation succeeded */
  success: boolean;
  /** Output content (LLVM IR, formatted source, AST JSON, etc.) */
  output?: string;
  /** Compilation errors if any */
  errors?: CompilerError[];
  /** Checker warnings (never fail the compilation) */
  warnings?: CompilerError[];
  /** Parsed AST if available */
  ast?: AST.Program;
  /** Optional structured performance and tooling metadata */
  stats?: {
    cache?: ModuleCacheStats;
  };
}

/** A compiled program with what splitting it into objects needs to know. */
interface ProgramResult extends CompilationResult {
  /** Source file of each generated function and global, by symbol name. */
  definitionFiles?: ReadonlyMap<string, string>;
  /** Every module of the program, dependencies first. */
  moduleFiles?: string[];
}

/**
 * Main BPL compiler class.
 *
 * Orchestrates the full compilation pipeline from source code to executable:
 * 1. Lexical analysis (tokenization)
 * 2. Syntax analysis (parsing to AST)
 * 3. Semantic analysis (type checking)
 * 4. Code generation (LLVM IR)
 * 5. Linking (via clang)
 *
 * @example
 * ```typescript
 * import { Compiler } from 'bpl3/compiler';
 *
 * const compiler = new Compiler({
 *   filePath: "main.bpl",
 *   resolveImports: true
 * });
 *
 * const result = compiler.compile(sourceCode);
 * if (result.success) {
 *   console.log(result.output); // LLVM IR
 * } else {
 *   console.error(result.errors);
 * }
 * ```
 */
export class Compiler {
  private options: CompilerOptions;

  constructor(options: CompilerOptions) {
    this.options = {
      ...options,
      target: options.target ?? getHostTargetTriple(),
    };
  }

  /**
   * Main compilation function
   */
  compile(sourceCode: string): CompilationResult {
    try {
      const optionError = this.validateOptions();
      if (optionError) {
        return {
          success: false,
          errors: [optionError],
        };
      }

      // Check if we should use cached compilation
      if (this.options.useCache) {
        return this.compileWithCache(sourceCode);
      }

      // Check if we should use full module resolution
      if (this.options.resolveImports) {
        return this.compileWithModuleResolution(sourceCode);
      }

      if (this.options.emitType === "tokens") {
        // 1. Frontend: Lexing
        if (this.options.verbose) {
          compilerLog.info("Lexical Analysis...");
        }
        const tokens = lexWithGrammar(sourceCode, this.options.filePath);

        return {
          success: true,
          output: JSON.stringify(tokens, null, 2),
        };
      }

      // 2. Frontend: Parsing
      if (this.options.verbose) {
        compilerLog.info("Syntax Analysis...");
      }
      const parser = new Parser(sourceCode, this.options.filePath);
      const ast = parser.parse(true, !this.options.collectAllErrors);

      // Check for parser errors
      if (ast.errors && ast.errors.length > 0) {
        const errors = ast.errors;
        if (this.options.collectAllErrors) {
          return {
            success: false,
            errors: errors,
            ast: ast,
          };
        }
        throw errors[0];
      }

      if (this.options.emitType === "ast") {
        return {
          success: true,
          output: JSON.stringify(ast, null, 2),
          ast,
        };
      }

      if (this.options.emitType === "formatted") {
        const formatter = new Formatter(this.options.formatterOptions);
        return {
          success: true,
          output: formatter.format(ast),
          ast,
        };
      }

      // 3. Middleend: Type Checking
      if (this.options.verbose) {
        compilerLog.info("Semantic Analysis...");
      }
      const typeChecker = new TypeChecker({
        collectAllErrors: this.options.collectAllErrors,
      });
      typeChecker.checkProgram(ast, undefined, {
        isEntryPoint: Boolean(this.options.requireEntryPoint),
      });
      const typeErrors = typeChecker.getErrors();
      if (typeErrors.length > 0) {
        return { success: false, errors: typeErrors, ast };
      }

      // 4. Backend: Code Generation
      if (this.options.verbose) {
        compilerLog.info("Code Generation...");
      }
      const codeGenerator = new CodeGenerator({
        target: this.options.target,
        dwarf: this.options.dwarf,
        debugIrPath: this.options.debugIrPath,
        optimizationLevel: this.options.optimizationLevel,
        treeShakeTopLevelFunctions: this.options.treeShakeTopLevelFunctions,
        clangFlags: this.options.clangFlags,
      });
      const llvmIR = codeGenerator.generate(ast, this.options.filePath);

      // 5. Linking (if object files provided)
      if (
        this.options.objectFiles ||
        this.options.libraries ||
        this.options.libraryPaths
      ) {
        if (this.options.verbose) {
          compilerLog.info("Linking with object files...");
        }

        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bpl-link-ir-"));
        const irFile = path.join(tempDir, "input.ll");
        let linkSuccess = false;

        try {
          fs.writeFileSync(irFile, llvmIR);

          const linker = new Linker();
          linkSuccess = linker.link({
            irFiles: [irFile],
            objectFiles: this.options.objectFiles,
            libraries: this.options.libraries,
            libraryPaths: this.options.libraryPaths,
            outputPath:
              this.options.outputPath?.replace(/\.ll$/, "") ||
              this.options.filePath.replace(/\.[^/.]+$/, ""),
            target: this.options.target,
            sysroot: this.options.sysroot,
            optimizationLevel: this.options.optimizationLevel,
            clangFlags: this.options.clangFlags,
            verbose: this.options.verbose,
          });
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }

        if (!linkSuccess) {
          return {
            success: false,
            errors: [
              new CompilerError("Linking failed", "See error messages above", {
                file: this.options.filePath,
                startLine: 0,
                startColumn: 0,
                endLine: 0,
                endColumn: 0,
              }),
            ],
          };
        }
      }

      return {
        success: true,
        output: llvmIR,
        ast,
        warnings: typeChecker.getWarnings(),
      };
    } catch (error) {
      if (error instanceof CompilerError) {
        return {
          success: false,
          errors: [error],
        };
      }
      throw error;
    }
  }

  /**
   * Async compilation entry point for backends that can run parallel work.
   */
  async compileAsync(sourceCode: string): Promise<CompilationResult> {
    const optionError = this.validateOptions();
    if (optionError) {
      return {
        success: false,
        errors: [optionError],
      };
    }

    if (this.options.useCache && this.normalizeJobs(this.options.jobs) > 1) {
      return await this.compileWithCacheAsync(sourceCode);
    }

    return this.compile(sourceCode);
  }

  /**
   * Compile with full module resolution (two-phase compilation)
   */
  /** Renames colliding private declarations before modules are merged. */
  private uniqueModuleSymbols(
    modules: { path: string; ast: AST.Program }[],
    typeChecker: TypeChecker,
  ): void {
    const stdLibPath = path.resolve(resolveBplPath("lib")) + path.sep;
    const entryPath = modules[modules.length - 1]?.path;
    uniqueModuleSymbols(
      modules.map((module) => ({
        path: module.path,
        ast: module.ast,
        scope: typeChecker.modules.get(module.path),
        isStandardLibrary: path.resolve(module.path).startsWith(stdLibPath),
        isEntry: module.path === entryPath,
      })),
    );
  }

  /**
   * Cached builds link objects directly, so the runtime object is added here
   * once the IR exists rather than up front by the CLI.
   */
  private linkNativeRuntimeIfNeeded(llvmModules: string[]): void {
    if (this.options.target?.toLowerCase().includes("wasm")) return;
    if (!llvmModules.some((llvmIr) => irNeedsNativeRuntime(llvmIr))) return;
    const runtimeObject = getNativeRuntimeSupportObjectPath();
    const objectFiles = this.options.objectFiles ?? [];
    if (!objectFiles.includes(runtimeObject)) {
      this.options.objectFiles = [...objectFiles, runtimeObject];
    }
  }

  private compileWithModuleResolution(sourceCode: string): ProgramResult {
    try {
      if (this.options.verbose) {
        compilerLog.info("Resolving dependencies...");
      }

      // 1. Resolve all modules
      const resolver = new ModuleResolver();
      const modules = resolver.resolveModules(
        this.options.filePath,
        sourceCode,
      );

      traceMemory(`parsed ${modules.length} modules`);
      if (this.options.verbose) {
        compilerLog.info(`Found ${modules.length} modules`);
        for (const mod of modules) {
          compilerLog.debug(`  - ${mod.path}`);
        }
      }

      // 2. Type check all modules in dependency order
      if (this.options.verbose) {
        compilerLog.info("Type checking modules...");
      }

      const typeChecker = new TypeChecker({
        skipImportResolution: true,
        collectAllErrors: this.options.collectAllErrors,
      });

      // Pre-register all modules with TypeChecker
      for (const module of modules) {
        typeChecker.registerModule(module.path, module.ast);
      }

      const entryModulePath = modules[modules.length - 1]?.path;

      for (const module of modules) {
        if (this.options.verbose) {
          compilerLog.debug(`Checking: ${path.basename(module.path)}`);
        }
        typeChecker.setCurrentModulePath(module.path);
        typeChecker.checkProgram(module.ast, module.path, {
          isEntryPoint:
            Boolean(this.options.requireEntryPoint) &&
            module.path === entryModulePath,
        });
        module.checked = true;

        // Inject primitives into global scope if we just checked primitives.bpl
        if (module.path.endsWith("primitives.bpl")) {
          typeChecker.injectPrimitivesFromModule(module.path);
        }
      }

      // Check for undefined symbols (linker verification)
      if (this.options.verbose) {
        compilerLog.info("Verifying symbols...");
      }
      const linkerSymbolTable = typeChecker.getLinkerSymbolTable();
      const linkerErrors = linkerSymbolTable.verifySymbols();
      const typeErrors = typeChecker.getErrors();
      if (linkerErrors.length > 0 || typeErrors.length > 0) {
        return {
          success: false,
          errors: [...typeErrors, ...linkerErrors],
        };
      }

      // 3. Merge all module ASTs into a single program for code generation
      const entryModule = modules[modules.length - 1]; // Last in topo order is entry point
      this.uniqueModuleSymbols(modules, typeChecker);

      if (!entryModule) {
        throw new CompilerError(
          "No entry module found",
          "Ensure the project has a valid entry point.",
          {
            file: this.options.filePath,
            startLine: 0,
            startColumn: 0,
            endLine: 0,
            endColumn: 0,
          },
        );
      }

      // Create a combined AST with all declarations from all modules
      const combinedStatements: AST.Statement[] = [];
      const seenDeclarations = new Set<string>(); // Avoid duplicate declarations

      // Add declarations from all modules in dependency order
      for (const module of modules) {
        for (const stmt of module.ast.statements) {
          // Skip imports as they're already resolved
          if (stmt.kind === "Import") {
            continue;
          }

          // Skip exports
          if (stmt.kind === "Export") {
            continue;
          }

          // Generate a unique key for declarations to avoid duplicates
          let key: string | null = null;
          if (stmt.kind === "StructDecl") {
            key = `struct:${(stmt as AST.StructDecl).name}`;
          } else if (stmt.kind === "Extern") {
            key = `extern:${(stmt as AST.ExternDecl).name}`;
          } else if (stmt.kind === "TypeAlias") {
            key = `type:${(stmt as AST.TypeAliasDecl).name}`;
          } else if (stmt.kind === "VariableDecl") {
            key = `global:${(stmt as AST.VariableDecl).name}`;
          }
          // FunctionDecl is not deduplicated here to allow overloads.
          // CodeGenerator handles duplicate definitions if they occur.

          // Add statement if we haven't seen this declaration before
          if (!key || !seenDeclarations.has(key)) {
            if (key) seenDeclarations.add(key);
            combinedStatements.push(stmt);
          }
        }
      }

      const combinedAST: AST.Program = {
        kind: "Program",
        statements: combinedStatements,
        location: entryModule.ast.location, // Use entry module's location
      };
      traceMemory("checked");

      if (this.options.verbose) {
        compilerLog.info("Generating code...");
      }

      const stdLibPath = path.resolve(resolveBplPath("lib"));
      const isLinkingBpl = this.options.libraries?.includes("bpl");

      const codeGenerator = new CodeGenerator({
        stdLibPath,
        useLinkOnceOdrForStdLib: isLinkingBpl,
        target: this.options.target,
        dwarf: this.options.dwarf,
        debugIrPath: this.options.debugIrPath,
        optimizationLevel: this.options.optimizationLevel,
        treeShakeTopLevelFunctions: this.options.treeShakeTopLevelFunctions,
        clangFlags: this.options.clangFlags,
      });

      const llvmIR = codeGenerator.generate(combinedAST, this.options.filePath);
      traceMemory(`generated ${(llvmIR.length / 1048576).toFixed(0)} MB of IR`);

      return {
        success: true,
        output: llvmIR,
        ast: combinedAST,
        warnings: typeChecker.getWarnings(),
        definitionFiles: codeGenerator.definitionFiles,
        moduleFiles: modules.map((module) => module.path),
      };
    } catch (error) {
      if (error instanceof CompilerError) {
        return {
          success: false,
          errors: [error],
        };
      }
      throw error;
    }
  }

  /** Compile the whole program into one cached object. */
  private compileWithCache(sourceCode: string): CompilationResult {
    try {
      const program = this.compileWithModuleResolution(sourceCode);
      if (!program.success) return program;

      const llvmIR = program.output!;
      this.linkNativeRuntimeIfNeeded([llvmIR]);
      const cache = new ModuleCache(path.dirname(this.options.filePath));
      cache.resetStats(1);
      const objectFile = cache.compileModule(
        program.moduleFiles!.at(-1)!,
        llvmIR,
        llvmIR,
        this.options.verbose,
        this.options.target,
        this.options.optimizationLevel,
        {
          sysroot: this.options.sysroot,
          clangFlags: this.options.clangFlags,
        },
      );
      return this.linkCachedObjects(cache, [objectFile], program.warnings);
    } catch (error) {
      return this.compilerErrorResult(error);
    }
  }

  /**
   * Compile the program into one cached object per module, with parallel clang
   * jobs. The IR is generated for the whole program and then split, so generic
   * instances, exception type ids and thunks are the same in every object. An
   * object is reused when its own IR did not change.
   */
  private async compileWithCacheAsync(
    sourceCode: string,
  ): Promise<CompilationResult> {
    try {
      const program = this.compileWithModuleResolution(sourceCode);
      if (!program.success) return program;

      this.linkNativeRuntimeIfNeeded([program.output!]);
      const units = splitLlvmModule(program.output!, {
        definitionFiles: program.definitionFiles!,
        files: program.moduleFiles!,
        sharedKey: `${program.moduleFiles!.at(-1)}#shared`,
      });
      const jobs = this.normalizeJobs(this.options.jobs);
      if (this.options.verbose) {
        compilerLog.info(
          `Compiling ${units.length} module objects with ${jobs} jobs...`,
        );
      }

      const cache = new ModuleCache(path.dirname(this.options.filePath));
      const objectFiles = await cache.compileModules(
        units.map(({ key, llvmIR }) => ({
          modulePath: key,
          content: llvmIR,
          llvmIR,
          target: this.options.target,
          optimizationLevel: this.options.optimizationLevel,
        })),
        {
          jobs,
          verbose: this.options.verbose,
          target: this.options.target,
          sysroot: this.options.sysroot,
          clangFlags: this.options.clangFlags,
          optimizationLevel: this.options.optimizationLevel,
        },
      );
      return this.linkCachedObjects(cache, objectFiles, program.warnings);
    } catch (error) {
      return this.compilerErrorResult(error);
    }
  }

  private linkCachedObjects(
    cache: ModuleCache,
    objectFiles: string[],
    warnings: CompilerError[] | undefined,
  ): CompilationResult {
    const outputPath =
      this.options.outputPath || this.options.filePath.replace(/\.[^/.]+$/, "");
    if (this.options.verbose) {
      compilerLog.info("Linking modules...");
    }

    cache.linkModules(
      objectFiles,
      outputPath,
      this.options.verbose,
      this.options.target,
      {
        objectFiles: this.options.objectFiles,
        libraries: this.options.libraries,
        libraryPaths: this.options.libraryPaths,
        sysroot: this.options.sysroot,
        clangFlags: this.options.clangFlags,
        optimizationLevel: this.options.optimizationLevel,
      },
    );

    const stats = cache.getStats();
    if (this.options.verbose) {
      compilerLog.info(formatCacheStats(stats));
    }
    return {
      success: true,
      output: `Executable created: ${outputPath}`,
      warnings,
      stats: { cache: stats },
    };
  }

  private compilerErrorResult(error: unknown): CompilationResult {
    if (error instanceof CompilerError) {
      return { success: false, errors: [error] };
    }
    throw error;
  }

  private normalizeJobs(jobs: number | undefined): number {
    if (!Number.isInteger(jobs) || jobs === undefined || jobs <= 0) {
      return 1;
    }
    return jobs;
  }

  private validateOptions(): CompilerError | undefined {
    const optimizationLevel = this.options.optimizationLevel;
    if (
      optimizationLevel !== undefined &&
      ![0, 1, 2, 3].includes(optimizationLevel)
    ) {
      return this.createOptionError(
        `Invalid optimization level "${optimizationLevel}". Use one of: 0, 1, 2, 3.`,
      );
    }

    const emitType = this.options.emitType;
    if (
      emitType !== undefined &&
      !["llvm", "ast", "tokens", "formatted"].includes(emitType)
    ) {
      return this.createOptionError(
        `Invalid emit type "${emitType}". Use one of: llvm, ast, tokens, formatted.`,
      );
    }

    const target = this.options.target;
    if (target !== undefined && !isSupportedCodegenTarget(target)) {
      return this.createOptionError(getUnsupportedCodegenTargetMessage(target));
    }

    const jobs = this.options.jobs;
    if (jobs !== undefined) {
      if (!Number.isInteger(jobs) || jobs <= 0) {
        return this.createOptionError(
          `Invalid jobs count "${jobs}". Use a positive integer greater than zero.`,
        );
      }

      if (!Number.isSafeInteger(jobs)) {
        return this.createOptionError(
          `Invalid jobs count "${jobs}". Use a safe positive integer.`,
        );
      }
    }

    return undefined;
  }

  private createOptionError(message: string): CompilerError {
    return new CompilerError(
      message,
      "Adjust CompilerOptions before compiling.",
      {
        file: this.options.filePath,
        startLine: 0,
        startColumn: 0,
        endLine: 0,
        endColumn: 0,
      },
    );
  }

  /**
   * Pretty print an AST to human-readable format.
   * @param ast The program AST to print
   * @returns Formatted string representation
   */
  printAST(ast: AST.Program): string {
    const printer = new ASTPrinter();
    return printer.print(ast);
  }
}

function formatCacheStats(stats: ModuleCacheStats): string {
  return [
    "Cache stats:",
    `modules=${stats.totalModules}`,
    `hits=${stats.hits}`,
    `misses=${stats.misses}`,
    `compiled=${stats.compiled}`,
    `reused=${stats.reused}`,
    `jobs=${stats.jobs}`,
    `sizeKb=${(stats.cacheSize / 1024).toFixed(2)}`,
  ].join(" ");
}

// =============================================================================
// Public Exports
// =============================================================================
// These components can be used individually for custom compilation pipelines
// or tooling (language servers, formatters, linters, etc.)

/** Source code formatter for BPL files */
export { Formatter } from "./formatter/Formatter";
export type { FormatterOptions } from "./formatter/FormatterOptions";
/** Tokenize BPL source code using the PEG grammar */
export { lexWithGrammar } from "./frontend/GrammarLexer";
/** Parse BPL tokens into an AST */
export { Parser } from "./frontend/Parser";
/** Type check and validate BPL AST */
export { TypeChecker } from "./middleend/TypeChecker";
/** Generate LLVM IR from type-checked AST */
export { CodeGenerator } from "./backend/CodeGenerator";
/** Compiler error with source location information */
export { CompilerError } from "./common/CompilerError";
/** Pretty-print AST for debugging */
export { ASTPrinter } from "./common/ASTPrinter";
/** AST node type definitions */
export * as AST from "./common/AST";
/** AST traversal utilities (findNodeAtPosition, walkAST, etc.) */
export * as ASTTraversal from "./common/ASTTraversal";
/** Token representation */
export { Token } from "./frontend/Token";
/** Token type enumeration */
export { TokenType } from "./frontend/TokenType";
/** Symbol table for variable/function scopes */
export { SymbolTable } from "./middleend/SymbolTable";
/** Format compiler errors for display */
export { DiagnosticFormatter } from "./common/DiagnosticFormatter";
/** Lint BPL code for style issues */
export { Linter } from "./linter/Linter";
/** Manage BPL package dependencies */
export {
  getPackageArchiveTool,
  PackageInstalledNameError,
  PackageLockVerificationError,
  PackageManager,
  type PackageArchiveProvenance,
  type PackageCacheCleanResult,
  type PackageCacheEntry,
  type PackageCacheRepairResult,
  type PackageCacheVerificationIssue,
  type PackageCacheVerificationIssueKind,
  type PackageCacheVerificationReport,
  type PackageDependencyTreeNode,
  type PackageDoctorIssue,
  type PackageDoctorReport,
  type PackageInstalledNameIssue,
  type PackageLockRepairResult,
  type PackageLockVerificationIssue,
  type PackageProjectInstallResult,
} from "./middleend/PackageManager";
export {
  resolvePackageImport,
  formatPackageResolutionHint,
  type PackageResolutionDetails,
  type PackageResolutionResult,
  type PackageResolutionTrace,
} from "./middleend/PackageResolver";
/** Manage source file content and locations */
export { SourceManager } from "./common/SourceManager";
/** Resolve BPL import paths */
export { resolveBplPath } from "./common/PathResolver";
