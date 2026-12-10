/**
 * Import and module handling for the BPL type checker
 * Handles import resolution, module loading, and symbol importing
 */

import * as fs from "fs";
import * as path from "path";

import * as AST from "../common/AST";
import { CompilerError, type SourceLocation } from "../common/CompilerError";

import { Parser } from "../frontend/Parser";
import { type Symbol, type SymbolKind, SymbolTable } from "./SymbolTable";
import { initializeBuiltinsInScope } from "./BuiltinTypes";
import { getLibPath } from "../common/PathResolver";
import {
  IMPORT_STD_PATH_UNSAFE_CODE,
  IMPORT_STD_PATH_UNSAFE_HINT,
  isSafeStandardLibraryImportPath,
  ModuleResolver,
  IMPORT_CYCLE_CODE,
} from "./ModuleResolver";

import {
  EXPORT_SYMBOL_NOT_FOUND_CODE,
  validateModuleExports,
} from "./validators/ExportValidator";

export const IMPORT_EXPORT_NOT_FOUND_CODE = "BPL_IMPORT_EXPORT_NOT_FOUND";

export const IMPORT_HANDLER_FAILURE_CODES = [
  IMPORT_EXPORT_NOT_FOUND_CODE,
  EXPORT_SYMBOL_NOT_FOUND_CODE,
] as const;

/**
 * Import handler context
 */
export interface ImportHandlerContext {
  modules: Map<string, SymbolTable>;
  preLoadedModules: Map<string, AST.Program>;
  skipImportResolution: boolean;
  currentScope: SymbolTable;
  globalScope: SymbolTable;
  currentModulePath: string;
  hoistDeclaration: (stmt: AST.Statement) => void;
  checkStatement: (stmt: AST.Statement) => void;
  /** Records a diagnostic, or throws it when errors are not collected. */
  addError: (error: CompilerError) => void;
  /** Remembers the names of an import that failed, to avoid cascades. */
  recordFailedImportSymbols: (stmt: AST.ImportStmt) => void;
  shouldSuppressUndefinedIdentifier: (
    name: string,
    location: SourceLocation,
  ) => boolean;
  /** Keeps an error that only repeats an earlier failure out of reports. */
  markImportCascade: (error: CompilerError) => void;
  defineSymbol: (
    name: string,
    kind: SymbolKind,
    type: AST.TypeNode | undefined,
    declaration: AST.ASTNode,
    moduleScope?: SymbolTable,
    isConst?: boolean,
  ) => void;
}

/**
 * Handles import statement processing
 */
export class ImportHandler {
  private ctx: ImportHandlerContext;
  private moduleResolver: ModuleResolver;
  private exportedNamesByAst = new WeakMap<AST.Program, ReadonlySet<string>>();
  /** Modules whose loading is in progress, outermost first. */
  private readonly loading: string[] = [];

  constructor(context: ImportHandlerContext) {
    this.ctx = context;
    // Create single ModuleResolver instance for all imports in this handler
    this.moduleResolver = new ModuleResolver();
  }

  /** Runs one module statement, recording its compiler error. */
  private recover(statement: AST.Statement, step: () => void): void {
    try {
      step();
    } catch (error) {
      if (!(error instanceof CompilerError)) throw error;
      this.ctx.addError(error);
      if (statement.kind === "Import") {
        this.ctx.recordFailedImportSymbols(statement as AST.ImportStmt);
      }
    }
  }

  /**
   * Define an imported symbol in the current scope
   */
  defineImportedSymbol(
    name: string,
    symbol: Symbol,
    scope?: SymbolTable,
  ): void {
    const targetScope = scope ?? this.ctx.currentScope;

    // Define primary symbol
    if (this.hasImportedSymbol(targetScope, name, symbol)) {
      return;
    }

    if (scope) {
      scope.define({
        name,
        kind: symbol.kind,
        type: symbol.type,
        declaration: symbol.declaration,
        moduleScope: symbol.moduleScope,
        isConst: symbol.isConst,
      });
    } else {
      this.ctx.defineSymbol(
        name,
        symbol.kind,
        symbol.type,
        symbol.declaration!,
        symbol.moduleScope,
        symbol.isConst,
      );
    }

    // Define overloads
    if (symbol.overloads) {
      for (const overload of symbol.overloads) {
        if (this.hasImportedSymbol(targetScope, name, overload)) {
          continue;
        }

        if (scope) {
          scope.define({
            name,
            kind: overload.kind,
            type: overload.type,
            declaration: overload.declaration,
            moduleScope: overload.moduleScope,
            isConst: overload.isConst,
          });
        } else {
          this.ctx.defineSymbol(
            name,
            overload.kind,
            overload.type,
            overload.declaration!,
            overload.moduleScope,
            overload.isConst,
          );
        }
      }
    }
  }

  private hasImportedSymbol(
    scope: SymbolTable,
    name: string,
    symbol: Symbol,
  ): boolean {
    const existing = scope.getInCurrentScope(name);
    if (!existing) {
      return false;
    }

    return [existing, ...(existing.overloads || [])].some((candidate) =>
      this.isSameImportedSymbol(candidate, symbol),
    );
  }

  private isSameImportedSymbol(left: Symbol, right: Symbol): boolean {
    return (
      left.kind === right.kind &&
      left.declaration === right.declaration &&
      left.moduleScope === right.moduleScope
    );
  }

  private isSameNamespaceScope(
    leftScope: SymbolTable,
    rightScope: SymbolTable,
  ): boolean {
    const leftNames = new Set(leftScope.getAllSymbols());
    const rightNames = new Set(rightScope.getAllSymbols());

    if (leftNames.size !== rightNames.size) {
      return false;
    }

    for (const name of leftNames) {
      if (!rightNames.has(name)) {
        return false;
      }

      const left = leftScope.getInCurrentScope(name);
      const right = rightScope.getInCurrentScope(name);
      if (!left || !right || !this.isSameSymbolGroup(left, right)) {
        return false;
      }
    }

    return true;
  }

  private isSameSymbolGroup(left: Symbol, right: Symbol): boolean {
    const leftSymbols = [left, ...(left.overloads || [])];
    const rightSymbols = [right, ...(right.overloads || [])];

    return (
      leftSymbols.length === rightSymbols.length &&
      leftSymbols.every((leftSymbol) =>
        rightSymbols.some((rightSymbol) =>
          this.isSameImportedSymbol(leftSymbol, rightSymbol),
        ),
      )
    );
  }

  /**
   * Resolve the import path from an import statement
   */
  private resolveImportPath(stmt: AST.ImportStmt): {
    importPath: string;
    ast?: AST.Program;
  } {
    const currentFile = stmt.location.file;
    let importPath: string | undefined;
    let ast: AST.Program | undefined;
    let resolutionError: unknown;

    // Always use ModuleResolver to get the canonical path
    try {
      importPath = this.moduleResolver.resolveModulePath(
        stmt.source,
        currentFile,
      );
    } catch (error) {
      // Module resolution may fail for various reasons (missing file, invalid path)
      // This will be handled below when checking for undefined importPath
      resolutionError = error;
    }

    if (this.ctx.skipImportResolution) {
      // Try to find AST in pre-loaded modules using the resolved path
      if (importPath && this.ctx.preLoadedModules.has(importPath)) {
        ast = this.ctx.preLoadedModules.get(importPath);
      } else {
        // Fallback to heuristic if ModuleResolver failed or path not in preLoadedModules
        for (const [modulePath, moduleAst] of this.ctx.preLoadedModules) {
          if (
            modulePath.includes(stmt.source) ||
            modulePath.includes(stmt.source.replace(/^[./]+/, ""))
          ) {
            importPath = modulePath;
            ast = moduleAst;
            break;
          }
        }
      }

      if (!importPath) {
        throw new CompilerError(
          `Module not found: ${stmt.source}`,
          "Module resolution failed",
          stmt.location,
        );
      }
    } else if (!importPath) {
      if (resolutionError instanceof CompilerError) {
        throw new CompilerError(
          resolutionError.message,
          resolutionError.hint,
          stmt.location,
          resolutionError.code,
        );
      }

      // If not skipping, use the resolved path or fallback to simple resolution
      if (stmt.source === "std") {
        const stdLibPath = getLibPath();
        importPath = path.join(stdLibPath, "std.bpl");
      } else if (
        stmt.source.startsWith("std/") ||
        stmt.source.startsWith("std\\")
      ) {
        const stdLibPath = getLibPath();
        const relativePath = stmt.source.substring(4);
        if (!isSafeStandardLibraryImportPath(relativePath)) {
          throw new CompilerError(
            `Unsafe standard library import: ${stmt.source}`,
            IMPORT_STD_PATH_UNSAFE_HINT,
            stmt.location,
            IMPORT_STD_PATH_UNSAFE_CODE,
          );
        }
        importPath = path.join(stdLibPath, ...relativePath.split(/[\\/]/));
      } else {
        const currentDir = path.dirname(currentFile);
        importPath = path.resolve(currentDir, stmt.source);
      }
    }

    return { importPath: importPath!, ast };
  }

  /**
   * Load a module and get its symbol table
   */
  private loadModule(
    importPath: string,
    ast: AST.Program | undefined,
    location: SourceLocation,
  ): SymbolTable {
    // A module still loading has no exports yet; importing it again is a
    // cycle, which `bpl build` rejects as well.
    const importer = this.ctx.currentModulePath;
    let chain: string[] = this.loading;
    if (chain.length === 0) chain = importer ? [path.resolve(importer)] : [];
    const start = chain.indexOf(path.resolve(importPath));
    if (start !== -1) {
      throw new CompilerError(
        `Circular dependency detected: ${[
          ...chain.slice(start),
          path.resolve(importPath),
        ]
          .map((file) => path.basename(file))
          .join(" -> ")}`,
        "Refactor code to avoid circular imports.",
        location,
        IMPORT_CYCLE_CODE,
      );
    }

    const existingScope = this.ctx.modules.get(importPath);

    if (existingScope) {
      return existingScope;
    }

    // Load module if not already available
    let moduleAst = ast;
    if (!moduleAst) {
      if (!fs.existsSync(importPath)) {
        throw new CompilerError(
          `Module not found: ${importPath}`,
          "Ensure the file exists and the path is correct.",
          location,
        );
      }

      const content = fs.readFileSync(importPath, "utf-8");
      const parser = new Parser(content, importPath);
      moduleAst = parser.parse(true);
      this.ctx.preLoadedModules.set(importPath, moduleAst);
    }

    const moduleScope = new SymbolTable();
    this.ctx.modules.set(importPath, moduleScope);
    initializeBuiltinsInScope(moduleScope);

    // Context switch
    const prevGlobal = this.ctx.globalScope;
    const prevCurrent = this.ctx.currentScope;

    // Temporarily switch scopes and the module that owns new linker symbols
    const prevModulePath = this.ctx.currentModulePath;
    this.ctx.globalScope = moduleScope;
    this.ctx.currentScope = moduleScope;
    this.ctx.currentModulePath = importPath;

    if (this.loading.length === 0 && importer)
      this.loading.push(path.resolve(importer));
    const depth = this.loading.length;
    this.loading.push(path.resolve(importPath));
    try {
      // Exports may precede globals, so validate after both checking passes.
      // Recover per statement, as the entry module does, so one bad
      // declaration does not hide the module's other exports.
      for (const statement of moduleAst.statements) {
        this.recover(statement, () => this.ctx.hoistDeclaration(statement));
      }
      for (const statement of moduleAst.statements) {
        this.recover(statement, () => this.ctx.checkStatement(statement));
      }
      validateModuleExports(
        moduleAst,
        moduleScope,
        (error) => this.ctx.addError(error),
        (name, location) =>
          this.ctx.shouldSuppressUndefinedIdentifier(name, location),
      );
      return moduleScope;
    } catch (error) {
      // A failed load must not leave a cached, partially checked module.
      this.ctx.modules.delete(importPath);
      throw error;
    } finally {
      this.loading.length = depth === 1 ? 0 : depth;
      this.ctx.globalScope = prevGlobal;
      this.ctx.currentScope = prevCurrent;
      this.ctx.currentModulePath = prevModulePath;
    }
  }

  /**
   * Process an import statement
   */
  checkImport(stmt: AST.ImportStmt): void {
    const { importPath, ast } = this.resolveImportPath(stmt);
    const moduleScope = this.loadModule(importPath, ast, stmt.location);

    // Get AST for export checking
    let moduleAst = ast;
    if (!moduleAst) {
      moduleAst = this.ctx.preLoadedModules.get(importPath);
    }

    // Import items
    if (stmt.namespace) {
      // Import as namespace
      this.importAsNamespace(stmt, moduleScope, moduleAst, importPath);
    } else if (stmt.importAll) {
      // Import all exported symbols
      this.importAllSymbols(moduleScope, moduleAst, importPath);
    }

    // Import specific items
    const exportedNames =
      moduleAst && stmt.items.length > 0
        ? this.getExportedNames(moduleAst)
        : undefined;
    for (const item of stmt.items) {
      this.importItem(item, stmt, moduleScope, moduleAst, exportedNames);
    }
  }

  /**
   * Load implicit imports (primitives) into the global scope
   */
  public loadImplicitImports(): void {
    const stdLibPath = getLibPath();
    const primitivesPath = path.join(stdLibPath, "primitives.bpl");

    // Check if file exists to avoid crashing if stdlib is missing
    if (!fs.existsSync(primitivesPath)) {
      return;
    }

    const location: SourceLocation = {
      file: "internal",
      startLine: 0,
      startColumn: 0,
      endLine: 0,
      endColumn: 0,
    };

    try {
      const moduleScope = this.loadModule(primitivesPath, undefined, location);

      // Export specific symbols to global scope
      const symbolsToExport = [
        "Int",
        "Bool",
        "Double",
        "Long",
        "Char",
        "UChar",
        "Short",
        "UShort",
        "UInt",
        "ULong",
        "Float32",
      ];
      for (const name of symbolsToExport) {
        const symbol = moduleScope.resolve(name);
        if (symbol) {
          this.defineImportedSymbol(name, symbol, this.ctx.globalScope);
        }
      }
    } catch {
      // Loading implicit primitives may fail in some configurations (e.g., missing std lib)
      // This is non-fatal as primitives are also defined in BuiltinTypes
    }
  }

  /**
   * Import a module as a namespace
   */
  private importAsNamespace(
    stmt: AST.ImportStmt,
    moduleScope: SymbolTable,
    ast: AST.Program | undefined,
    importPath: string,
  ): void {
    // Create a restricted scope that only contains exported items
    const exportedScope = new SymbolTable();

    if (ast) {
      for (const s of ast.statements) {
        if (s.kind === "Export") {
          const exportStmt = s as AST.ExportStmt;
          for (const item of exportStmt.items) {
            const symbol = moduleScope.resolve(item.name);
            if (symbol) {
              this.defineImportedSymbol(symbol.name, symbol, exportedScope);
            }
          }
        }
      }
    } else if (this.ctx.skipImportResolution) {
      // Try to find AST from preLoadedModules
      const moduleAst = this.ctx.preLoadedModules.get(importPath);
      if (moduleAst) {
        for (const s of moduleAst.statements) {
          if (s.kind === "Export") {
            const exportStmt = s as AST.ExportStmt;
            for (const item of exportStmt.items) {
              const symbol = moduleScope.resolve(item.name);
              if (symbol) {
                this.defineImportedSymbol(symbol.name, symbol, exportedScope);
              }
            }
          }
        }
      }
    }

    const existingNamespace = this.ctx.currentScope.getInCurrentScope(
      stmt.namespace!,
    );
    if (
      existingNamespace?.kind === "Module" &&
      existingNamespace.moduleScope &&
      this.isSameNamespaceScope(existingNamespace.moduleScope, exportedScope)
    ) {
      return;
    }

    this.ctx.defineSymbol(
      stmt.namespace!,
      "Module",
      {
        kind: "ModuleType",
        name: stmt.namespace!,
        moduleScope: exportedScope,
        location: stmt.location,
      } as any,
      stmt,
      exportedScope,
    );
  }

  /**
   * Import all exported symbols from a module
   */
  private importAllSymbols(
    moduleScope: SymbolTable,
    ast: AST.Program | undefined,
    importPath: string,
  ): void {
    let moduleAst = ast;

    // If AST is not available, try to get from preLoadedModules
    if (!moduleAst && this.ctx.skipImportResolution) {
      moduleAst = this.ctx.preLoadedModules.get(importPath);
    }

    if (moduleAst) {
      for (const s of moduleAst.statements) {
        if (s.kind === "Export") {
          const exportStmt = s as AST.ExportStmt;
          for (const item of exportStmt.items) {
            const symbol = moduleScope.resolve(item.name);
            if (symbol) {
              this.defineImportedSymbol(symbol.name, symbol);
            }
          }
        }
      }
    }
  }

  /**
   * Import a specific item from a module
   */
  private importItem(
    item: { name: string; alias?: string },
    stmt: AST.ImportStmt,
    moduleScope: SymbolTable,
    ast: AST.Program | undefined,
    exportedNames: ReadonlySet<string> | undefined,
  ): void {
    const isExported = exportedNames?.has(item.name) ?? false;
    const exportedSymbol = isExported
      ? moduleScope.resolve(item.name)
      : undefined;

    if (!isExported || !exportedSymbol) {
      const error = new CompilerError(
        `Module '${stmt.source}' does not export '${item.name}'`,
        this.createMissingExportHint(ast),
        stmt.location,
        IMPORT_EXPORT_NOT_FOUND_CODE,
      );
      // The module lists the export but could not define it, and has
      // already reported why.
      if (isExported) this.ctx.markImportCascade(error);
      throw error;
    }

    // Define in current scope
    this.defineImportedSymbol(item.alias || item.name, exportedSymbol);
  }

  private createMissingExportHint(ast: AST.Program | undefined): string {
    const baseHint =
      "Ensure the symbol is exported (or defined) in the module.";
    const exportedNames = this.collectExportedNames(ast);
    if (exportedNames.length === 0) return baseHint;

    return `${baseHint}\nAvailable exports: ${exportedNames.join(", ")}.`;
  }

  private collectExportedNames(ast: AST.Program | undefined): string[] {
    if (!ast) return [];

    return [...this.getExportedNames(ast)].sort((left, right) =>
      left.localeCompare(right),
    );
  }

  private getExportedNames(ast: AST.Program): ReadonlySet<string> {
    const cached = this.exportedNamesByAst.get(ast);
    if (cached) return cached;

    const names = new Set<string>();
    for (const statement of ast.statements) {
      if (statement.kind !== "Export") continue;
      const exportStmt = statement as AST.ExportStmt;
      for (const item of exportStmt.items) {
        names.add(item.name);
      }
    }
    this.exportedNamesByAst.set(ast, names);
    return names;
  }
}
