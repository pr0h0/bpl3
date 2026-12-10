import { describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type * as AST from "../compiler/common/AST";
import { CompilerError } from "../compiler/common/CompilerError";
import {
  type ImportHandlerContext,
  ImportHandler,
} from "../compiler/middleend/ImportHandler";
import { Parser } from "../compiler/frontend/Parser";
import { SymbolTable } from "../compiler/middleend/SymbolTable";

interface ImportHandlerInternals {
  moduleResolver: {
    resolveModulePath(importSource: string, fromFile: string): string;
  };
  resolveImportPath(stmt: AST.ImportStmt): { importPath: string };
  checkImport(stmt: AST.ImportStmt): void;
}

function makeLocation(file: string) {
  return {
    file,
    startLine: 1,
    startColumn: 1,
    endLine: 1,
    endColumn: 1,
  };
}

function makeImport(source: string, file: string): AST.ImportStmt {
  return {
    kind: "Import",
    items: [],
    source,
    location: makeLocation(file),
  };
}

function makeProgram(statements: AST.Statement[], file: string): AST.Program {
  return {
    kind: "Program",
    statements,
    location: makeLocation(file),
  };
}

function makeHandlerWithFallbackResolver(): ImportHandlerInternals {
  const globalScope = new SymbolTable();
  const context: ImportHandlerContext = {
    modules: new Map(),
    preLoadedModules: new Map(),
    skipImportResolution: false,
    currentModulePath: "test.bpl",
    currentScope: globalScope,
    globalScope,
    hoistDeclaration: () => {},
    checkStatement: () => {},
    addError: (error: unknown) => {
      throw error;
    },
    recordFailedImportSymbols: () => {},
    shouldSuppressUndefinedIdentifier: () => false,
    markImportCascade: () => {},
    defineSymbol: () => {},
  };
  const handler = new ImportHandler(
    context,
  ) as unknown as ImportHandlerInternals;
  handler.moduleResolver = {
    resolveModulePath: () => {
      throw new Error("synthetic resolver failure");
    },
  };
  return handler;
}

function makeHandlerWithPreloadedModule(
  modulePath: string,
  moduleAst: AST.Program,
): ImportHandlerInternals {
  const globalScope = new SymbolTable();
  const context: ImportHandlerContext = {
    modules: new Map(),
    preLoadedModules: new Map([[modulePath, moduleAst]]),
    skipImportResolution: true,
    currentModulePath: "test.bpl",
    currentScope: globalScope,
    globalScope,
    hoistDeclaration: (statement) => {
      if (statement.kind === "FunctionDecl") {
        context.currentScope.define({
          name: statement.name,
          kind: "Function",
          declaration: statement,
        });
      }
    },
    checkStatement: () => {},
    addError: (error: unknown) => {
      throw error;
    },
    recordFailedImportSymbols: () => {},
    shouldSuppressUndefinedIdentifier: () => false,
    markImportCascade: () => {},
    defineSymbol: () => {},
  };
  return new ImportHandler(context) as unknown as ImportHandlerInternals;
}

function withTemporaryBplHome<T>(bplHome: string, fn: () => T): T {
  const previousBplHome = process.env.BPL_HOME;
  process.env.BPL_HOME = bplHome;
  try {
    return fn();
  } finally {
    if (previousBplHome === undefined) {
      delete process.env.BPL_HOME;
    } else {
      process.env.BPL_HOME = previousBplHome;
    }
  }
}

describe("ImportHandler", () => {
  it("resolves exported names once for repeated named imports", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "compiler", "middleend", "ImportHandler.ts"),
      "utf8",
    );
    const checkImportStart = source.indexOf("  checkImport(");
    const implicitImportsStart = source.indexOf(
      "  public loadImplicitImports(",
      checkImportStart,
    );
    const checkImportSource = source.slice(
      checkImportStart,
      implicitImportsStart,
    );
    const importItemStart = source.indexOf("  private importItem(");
    const hintStart = source.indexOf(
      "  private createMissingExportHint(",
      importItemStart,
    );
    const importItemSource = source.slice(importItemStart, hintStart);

    expect(source).toContain("private exportedNamesByAst");
    expect(source).toContain("private getExportedNames(");
    expect(checkImportSource).toContain("this.getExportedNames(moduleAst)");
    expect(importItemSource).not.toContain("this.getExportedNames(ast)");
    expect(importItemSource).not.toContain("for (const s of ast.statements)");
  });

  it("resolves safe backslash explicit std imports during defensive fallback", () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "import-handler-fallback-"),
    );
    const libDir = path.join(root, "lib");
    fs.mkdirSync(path.join(libDir, "collections"), { recursive: true });

    try {
      withTemporaryBplHome(root, () => {
        const handler = makeHandlerWithFallbackResolver();
        const mainPath = path.join(root, "src", "main.bpl");
        const resolved = handler.resolveImportPath(
          makeImport("std\\collections\\array.bpl", mainPath),
        );

        expect(resolved.importPath).toBe(
          path.join(libDir, "collections", "array.bpl"),
        );
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects unsafe backslash explicit std imports during defensive fallback", () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "import-handler-fallback-"),
    );
    fs.mkdirSync(path.join(root, "lib"), { recursive: true });

    try {
      withTemporaryBplHome(root, () => {
        const handler = makeHandlerWithFallbackResolver();
        const mainPath = path.join(root, "src", "main.bpl");
        let caught: unknown;

        try {
          handler.resolveImportPath(
            makeImport("std\\..\\outside-std-lib.bpl", mainPath),
          );
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(CompilerError);
        const compilerError = caught as CompilerError;
        expect(compilerError.message).toContain(
          "Unsafe standard library import: std\\..\\outside-std-lib.bpl",
        );
        expect(compilerError.hint).toBe(
          "Use std/<path> or std\\<path> without empty, '.', or '..' path segments.",
        );
        expect(compilerError.code).toBe("BPL_IMPORT_STD_PATH_UNSAFE");
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a stable code and available exports when a named import is not exported", () => {
    const sourceFile = path.join(os.tmpdir(), "import-handler-main.bpl");
    const modulePath = path.join(os.tmpdir(), "import-handler-module.bpl");
    const moduleAst = new Parser(
      "frame zeta() {} frame available() {} export zeta; export available;",
      modulePath,
    ).parse();
    const importStmt = makeImport("./import-handler-module.bpl", sourceFile);
    importStmt.items = [{ name: "missing", isType: false }];

    const handler = makeHandlerWithPreloadedModule(modulePath, moduleAst);
    let caught: unknown;

    try {
      handler.checkImport(importStmt);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CompilerError);
    const compilerError = caught as CompilerError;
    expect(compilerError.message).toBe(
      "Module './import-handler-module.bpl' does not export 'missing'",
    );
    expect(compilerError.hint).toContain(
      "Ensure the symbol is exported (or defined) in the module.",
    );
    expect(compilerError.hint).toContain("Available exports: available, zeta.");
    expect(compilerError.code).toBe("BPL_IMPORT_EXPORT_NOT_FOUND");
  });

  it("omits available exports when a missing import has no export list", () => {
    const sourceFile = path.join(
      os.tmpdir(),
      "import-handler-no-exports-main.bpl",
    );
    const modulePath = path.join(
      os.tmpdir(),
      "import-handler-no-exports-module.bpl",
    );
    const moduleAst = makeProgram([], modulePath);
    const importStmt = makeImport(
      "./import-handler-no-exports-module.bpl",
      sourceFile,
    );
    importStmt.items = [{ name: "missing", isType: false }];

    const handler = makeHandlerWithPreloadedModule(modulePath, moduleAst);
    let caught: unknown;

    try {
      handler.checkImport(importStmt);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CompilerError);
    const compilerError = caught as CompilerError;
    expect(compilerError.hint).toBe(
      "Ensure the symbol is exported (or defined) in the module.",
    );
    expect(compilerError.hint).not.toContain("Available exports:");
    expect(compilerError.code).toBe("BPL_IMPORT_EXPORT_NOT_FOUND");
  });
});
