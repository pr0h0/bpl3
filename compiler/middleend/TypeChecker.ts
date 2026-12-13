import { findInstantiationCycle } from "./InstantiationCycles";
import {
  isConstantArrayStorage,
  isTemporaryArrayElement,
} from "../common/ArrayElementStorage";
import {
  isSliceTypeNode,
  lowerImplicitConversion,
} from "./lowering/ImplicitConversions";
/**
 * TypeChecker - Main type checking class for BPL
 * Extends TypeCheckerBase and uses modular checker functions
 */

import * as AST from "../common/AST";
import {
  CompilerError,
  DiagnosticSeverity,
  type SourceLocation,
} from "../common/CompilerError";
import { TokenType } from "../frontend/TokenType";
import { walkAST } from "../common/ASTTraversal";
import { type Symbol, SymbolTable } from "./SymbolTable";
import {
  ADDRESS_OF_CONSTANT_CODE,
  ASSIGNMENT_TARGET_CONSTANT_CODE,
  ASSIGNMENT_TARGET_INVALID_CODE,
  ARITHMETIC_OPERAND_TYPE_MISMATCH_CODE,
  ASSIGNMENT_TYPE_MISMATCH_CODE,
  BITWISE_OPERAND_TYPE_MISMATCH_CODE,
  CALL_ARGUMENT_TYPE_MISMATCH_CODE,
  MODULO_OPERAND_TYPE_MISMATCH_CODE,
  BUILTIN_TYPE_REDEFINITION_CODE,
  ENUM_VARIANT_FIELD_TYPE_MISMATCH_CODE,
  ENUM_VARIANT_FIELD_UNKNOWN_CODE,
  GENERIC_ARITY_MISMATCH_CODE,
  MATCH_EXHAUSTIVENESS_MISMATCH_CODE,
  MATCH_TUPLE_PATTERN_ARITY_MISMATCH_CODE,
  MATCH_TUPLE_PATTERN_TYPE_MISMATCH_CODE,
  MATCH_LITERAL_PATTERN_TYPE_MISMATCH_CODE,
  POINTER_ARITHMETIC_VOID_CODE,
  RESERVED_BUILTIN_TYPE_NAMES,
  STRUCT_LITERAL_UNKNOWN_STRUCT_CODE,
  SYMBOL_ALREADY_DEFINED_CODE,
  TUPLE_DESTRUCTURE_TARGET_INVALID_CODE,
  TYPE_NOT_FOUND_CODE,
  TYPE_RECURSION_CYCLE_CODE,
  TypeCheckerBase,
  recordAliasSymbol,
  resolveQualifiedTypeSymbol,
  VOID_TYPE_INVALID_CODE,
  VARIADIC_METHOD_UNSUPPORTED_CODE,
  VARIADIC_ELEMENT_TYPE_UNSUPPORTED_CODE,
  METHOD_RECEIVER_TYPE_MISMATCH_CODE,
  UNUSED_VARIABLE_CODE,
} from "./TypeCheckerBase";
import {
  KNOWN_TYPES,
  TypeUtils,
  namesDeclaration,
  nominalType,
} from "./TypeUtils";
import {
  OverloadResolver,
  rejectConstantOperatorAddress,
} from "./OverloadResolver";
import { ImportHandler } from "./ImportHandler";
import { PRIMITIVE_STRUCT_MAP } from "./BuiltinTypes";
import type { CheckerContext } from "./CheckerContext";
import { validateModuleExports } from "./validators/ExportValidator";
import { validateExternSignature } from "./validators/ExternAbiValidator";
import {
  validateFunctionAttributes,
  validateParameterAttributes,
} from "./validators/FunctionAttributeValidator";

// Import checker functions
import { aliasMetaType, resolveAliasedAggregate } from "./AliasedAggregate";
import {
  applyTypeArguments,
  constraintViolation,
  matchesFunctionTarget,
  namedFunction,
} from "./FunctionReferences";
import * as ExprChecker from "./ExpressionChecker";
import * as StmtChecker from "./StatementChecker";
import * as CallChecker from "./CallChecker";
import { formatDiagnosticTypePair } from "./DiagnosticTypeFormatter";

const PRIMITIVE_WRAPPER_TYPE_NAMES = new Set(
  Object.values(PRIMITIVE_STRUCT_MAP),
);

function inferEnumGenericArgsFromType(
  paramType: AST.TypeNode,
  argType: AST.TypeNode,
  genericParams: AST.GenericParam[],
  typeMap: Map<string, AST.TypeNode>,
): void {
  if (paramType.kind === "BasicType") {
    if (genericParams.some((p) => p.name === paramType.name)) {
      if (!typeMap.has(paramType.name)) {
        typeMap.set(paramType.name, argType);
      }
      return;
    }

    if (argType.kind === "BasicType" && paramType.name === argType.name) {
      for (
        let i = 0;
        i < paramType.genericArgs.length && i < argType.genericArgs.length;
        i++
      ) {
        inferEnumGenericArgsFromType(
          paramType.genericArgs[i]!,
          argType.genericArgs[i]!,
          genericParams,
          typeMap,
        );
      }
    }
  } else if (paramType.kind === "TupleType" && argType.kind === "TupleType") {
    for (
      let i = 0;
      i < paramType.types.length && i < argType.types.length;
      i++
    ) {
      inferEnumGenericArgsFromType(
        paramType.types[i]!,
        argType.types[i]!,
        genericParams,
        typeMap,
      );
    }
  } else if (
    paramType.kind === "FunctionType" &&
    argType.kind === "FunctionType"
  ) {
    inferEnumGenericArgsFromType(
      paramType.returnType,
      argType.returnType,
      genericParams,
      typeMap,
    );
    for (
      let i = 0;
      i < paramType.paramTypes.length && i < argType.paramTypes.length;
      i++
    ) {
      inferEnumGenericArgsFromType(
        paramType.paramTypes[i]!,
        argType.paramTypes[i]!,
        genericParams,
        typeMap,
      );
    }
  }
}

/**
 * TypeChecker implementation that uses modular checker functions
 */

/**
 * Parameter names the function assigns to as a whole. Writing through a
 * parameter (`xs[0] = v`) does not rebind it; replacing it (`xs = items`) does,
 * and a slice rebound to this frame's array no longer views the caller's.
 *
 * The walk follows lexical scope: an inner declaration of the same name
 * shadows the parameter, so assigning that local says nothing about the
 * parameter. A lambda body cannot rebind an enclosing parameter, because
 * writing to a captured variable is rejected, so those bodies are skipped.
 */
function collectReboundParameters(decl: AST.FunctionDecl): Set<string> {
  const parameterNames = new Set(
    decl.params.map((param) => param.name).filter((name) => name !== "_"),
  );
  const rebound = new Set<string>();
  if (parameterNames.size === 0) return rebound;

  const shadowCounts = new Map<string, number>();
  const isShadowed = (name: string): boolean =>
    (shadowCounts.get(name) ?? 0) > 0;

  const shadow = (names: string[]): string[] => {
    const added: string[] = [];
    for (const name of names) {
      if (!parameterNames.has(name)) continue;
      shadowCounts.set(name, (shadowCounts.get(name) ?? 0) + 1);
      added.push(name);
    }
    return added;
  };

  const unshadow = (names: string[]): void => {
    for (const name of names) {
      const count = shadowCounts.get(name) ?? 0;
      if (count <= 1) shadowCounts.delete(name);
      else shadowCounts.set(name, count - 1);
    }
  };

  const declaredNames = (declaration: AST.VariableDecl): string[] => {
    if (typeof declaration.name === "string") {
      return declaration.name === "_" ? [] : [declaration.name];
    }
    const names: string[] = [];
    const collect = (target: unknown): void => {
      if (Array.isArray(target)) {
        for (const item of target) collect(item);
        return;
      }
      const named = target as { name?: string } | undefined;
      if (named?.name && named.name !== "_") names.push(named.name);
    };
    collect(declaration.name);
    return names;
  };

  const patternNames = (pattern: AST.Pattern | undefined): string[] => {
    if (!pattern) return [];
    switch (pattern.kind) {
      case "PatternIdentifier":
        return [(pattern as AST.PatternIdentifier).name];
      case "PatternEnumTuple":
        return (pattern as AST.PatternEnumTuple).bindings.flatMap((binding) =>
          patternNames(binding),
        );
      case "PatternEnumStruct":
        return (pattern as AST.PatternEnumStruct).fields.flatMap((field) => {
          if (field.pattern) return patternNames(field.pattern);
          return field.binding ? [field.binding] : [];
        });
      case "PatternTuple":
        return (pattern as AST.PatternTuple).patterns.flatMap((subPattern) =>
          patternNames(subPattern),
        );
      default:
        return [];
    }
  };

  const seen = new WeakSet<object>();
  const skippedKeys = new Set([
    "resolvedDeclaration",
    "resolvedType",
    "declaration",
    "aliasDeclaration",
    "capturedVariables",
  ]);

  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (seen.has(node as object)) return;
    seen.add(node as object);

    const candidate = node as {
      kind?: string;
      [key: string]: unknown;
    };

    switch (candidate.kind) {
      // A lambda holds copies of what it captures, and writing to a captured
      // variable is rejected, so nothing inside can rebind a parameter.
      case "LambdaExpression":
        return;

      case "Assignment": {
        let target = candidate.assignee as AST.Expression | undefined;
        while (target && target.kind === "Group") {
          target = (target as AST.GroupExpr).expression;
        }
        if (target && target.kind === "Identifier") {
          const name = (target as AST.IdentifierExpr).name;
          if (parameterNames.has(name) && !isShadowed(name)) rebound.add(name);
        }
        visit(candidate.assignee);
        visit(candidate.value);
        return;
      }

      case "Block": {
        const added: string[] = [];
        for (const statement of (candidate.statements ??
          []) as AST.Statement[]) {
          if (statement.kind === "VariableDecl") {
            const declaration = statement as AST.VariableDecl;
            // The initializer is evaluated before the name comes into scope.
            visit(declaration.initializer);
            added.push(...shadow(declaredNames(declaration)));
            continue;
          }
          visit(statement);
        }
        unshadow(added);
        return;
      }

      case "Loop": {
        const loop = candidate as unknown as AST.LoopStmt;
        const added: string[] = [];
        if (loop.init) {
          if (loop.init.kind === "VariableDecl") {
            const declaration = loop.init as AST.VariableDecl;
            visit(declaration.initializer);
            added.push(...shadow(declaredNames(declaration)));
          } else {
            visit(loop.init);
          }
        }
        visit(loop.condition);
        visit(loop.step);
        visit(loop.body);
        unshadow(added);
        return;
      }

      case "Try": {
        const tryStmt = candidate as unknown as AST.TryStmt;
        visit(tryStmt.tryBlock);
        for (const clause of tryStmt.catchClauses) {
          const added = shadow(clause.variable ? [clause.variable] : []);
          visit(clause.body);
          unshadow(added);
        }
        return;
      }

      case "Match": {
        const match = candidate as unknown as AST.MatchExpr;
        visit(match.value);
        for (const arm of match.arms) {
          const added = shadow(patternNames(arm.pattern));
          visit(arm.guard);
          visit(arm.body);
          unshadow(added);
        }
        return;
      }
    }

    for (const [key, value] of Object.entries(candidate)) {
      if (skippedKeys.has(key)) continue;
      visit(value);
    }
  };

  visit(decl.body);
  return rebound;
}

/** C library functions whose return type is `int`. */
const C_INT_RETURNING_FUNCTIONS = new Set([
  "printf",
  "fprintf",
  "dprintf",
  "sprintf",
  "snprintf",
  "puts",
  "putchar",
  "scanf",
  "sscanf",
]);

export class TypeChecker extends TypeCheckerBase implements CheckerContext {
  private importHandler: ImportHandler;
  private overloadResolver: OverloadResolver;
  private implicitPrimitiveWrappersLoaded = false;
  /** Structs that another struct lists as its parent. */
  private readonly inheritedStructs = new Set<AST.ASTNode>();
  /** Externs awaiting the whole-program parent-struct check. */
  private readonly checkedExterns: AST.ExternDecl[] = [];
  private implicitPrimitiveWrappersLoading = false;
  public matchContext: {
    expectedType?: AST.TypeNode;
    inferredTypes: AST.TypeNode[];
    inferredValues?: AST.Expression[];
    retainedScope?: SymbolTable;
  }[] = [];

  constructor(
    options: {
      skipImportResolution?: boolean;
      collectAllErrors?: boolean;
    } = {},
  ) {
    super(options);
    this.importHandler = new ImportHandler(this);
    this.overloadResolver = new OverloadResolver(this);
  }

  public ensureImplicitPrimitiveWrappersLoaded(typeName: string): void {
    if (
      this.skipImportResolution ||
      this.implicitPrimitiveWrappersLoaded ||
      this.implicitPrimitiveWrappersLoading ||
      !PRIMITIVE_WRAPPER_TYPE_NAMES.has(typeName)
    ) {
      return;
    }

    this.implicitPrimitiveWrappersLoading = true;
    try {
      this.importHandler.loadImplicitImports();
      this.implicitPrimitiveWrappersLoaded = true;
    } finally {
      this.implicitPrimitiveWrappersLoading = false;
    }
  }

  /**
   * Inject primitive symbols from a loaded module into the global scope
   * Used when running with module resolution to ensure primitives are available globally
   */
  public injectPrimitivesFromModule(modulePath: string): void {
    const moduleScope = this.modules.get(modulePath);
    if (!moduleScope) return;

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
        // Replace internal fallback declarations with the checked stdlib type.
        const existing = this.globalScope.resolve(name);
        if (!existing || existing.declaration?.location.file === "internal") {
          this.globalScope.define({
            name,
            kind: symbol.kind,
            type: symbol.type,
            declaration: symbol.declaration,
          });
        }
      }
    }
  }

  // ========== Program Checking ==========

  public checkProgram(
    program: AST.Program,
    modulePath?: string,
    options?: { isEntryPoint?: boolean },
  ): void {
    this.clearFailedImportSymbolsForProgram(program);

    const moduleScope = new SymbolTable(this.globalScope);
    this.currentScope = moduleScope;

    if (modulePath) {
      this.modules.set(modulePath, moduleScope);
    }

    // Pass 0: Process imports
    for (const stmt of program.statements) {
      if (stmt.kind === "Import") {
        try {
          this.checkImport(stmt as AST.ImportStmt);
        } catch (e) {
          if (this.collectAllErrors && e instanceof CompilerError) {
            this.recordFailedImportSymbols(stmt as AST.ImportStmt);
            this.errors.push(e);
            continue;
          }
          throw e;
        }
      }
    }

    this.bindDeclarationNames(program);

    // Pass 1: Hoist declarations
    let invalidTopLevelStatements: Set<AST.Statement> | undefined;
    for (const stmt of program.statements) {
      if (!isAllowedTopLevelStatement(stmt)) {
        invalidTopLevelStatements ??= new Set<AST.Statement>();
        invalidTopLevelStatements.add(stmt);
        this.addError(
          new CompilerError(
            `Statement '${stmt.kind}' is not allowed at the top level`,
            "Move executable statements inside a function body.",
            stmt.location,
          ),
        );
        continue;
      }

      if (stmt.kind === "Import") continue;
      try {
        this.hoistDeclaration(stmt);
      } catch (e) {
        if (this.collectAllErrors && e instanceof CompilerError) {
          this.errors.push(e);
          continue;
        }
        throw e;
      }
    }

    // Pass 2: Check bodies
    for (const stmt of program.statements) {
      if (
        stmt.kind === "Import" ||
        invalidTopLevelStatements?.has(stmt) === true
      ) {
        continue;
      }
      try {
        this.checkStatement(stmt);
      } catch (e) {
        if (this.collectAllErrors && e instanceof CompilerError) {
          this.errors.push(e);
          continue;
        }
        throw e;
      }
    }

    validateModuleExports(
      program,
      moduleScope,
      (error) => this.addError(error),
      (name, location) =>
        this.shouldSuppressUndefinedIdentifier(name, location),
    );

    const instantiationCycle = findInstantiationCycle(program.statements);
    if (instantiationCycle) this.addError(instantiationCycle);

    // A struct gains a vtable when any struct in the program inherits from
    // it, so by-value externs are checked again once every struct is known.
    for (const extern of this.checkedExterns.splice(0)) {
      try {
        validateExternSignature(
          extern,
          (type) => this.resolveType(type),
          this.inheritedStructs,
        );
      } catch (e) {
        if (e instanceof CompilerError) this.addError(e);
        else throw e;
      }
    }

    // Generic enum payloads are checked once the arguments of every use are
    // known, which the declaration alone cannot show.
    this.checkRecordedEnumInstantiations();

    // BUG-128: Check for main function in entry point
    if (options?.isEntryPoint) {
      this.checkEntryPoint(program);
    }
  }

  /**
   * Parents and constraints are bound to their declarations before anything
   * uses them. A signature or body that comes before the declaration, or in a
   * module that calls the type something else, then sees the same type.
   */
  private bindDeclarationNames(program: AST.Program): void {
    const own = new Map<string, AST.ASTNode>();
    for (const stmt of program.statements)
      if (
        (stmt.kind === "StructDecl" || stmt.kind === "SpecDecl") &&
        !own.has(stmt.name)
      )
        own.set(stmt.name, stmt);
    const bind = (
      type: AST.TypeNode | undefined,
      params: readonly AST.GenericParam[],
    ): void => {
      if (type?.kind !== "BasicType" || type.resolvedDeclaration) return;
      if (params.some((param) => param.name === type.name)) return;
      const declaration =
        own.get(type.name) ??
        resolveQualifiedTypeSymbol(this.currentScope, type.name)?.declaration;
      if (
        declaration?.kind !== "StructDecl" &&
        declaration?.kind !== "SpecDecl"
      )
        return;
      const nominal = declaration as AST.StructDecl | AST.SpecDecl;
      type.name = nominal.name;
      type.resolvedDeclaration = nominal;
    };
    const bindConstraints = (
      params: readonly AST.GenericParam[],
      outer: readonly AST.GenericParam[] = [],
    ): void =>
      params.forEach((param) => bind(param.constraint, [...params, ...outer]));

    for (const stmt of program.statements) {
      switch (stmt.kind) {
        case "StructDecl":
          stmt.inheritanceList.forEach((type) =>
            bind(type, stmt.genericParams),
          );
          for (const member of stmt.members)
            if (member.kind === "FunctionDecl")
              bindConstraints(member.genericParams, stmt.genericParams);
          break;
        case "SpecDecl":
          stmt.extends.forEach((type) => bind(type, stmt.genericParams));
          break;
        case "EnumDecl":
          for (const method of stmt.methods)
            bindConstraints(method.genericParams, stmt.genericParams);
          break;
        case "FunctionDecl":
        case "TypeAlias":
          break;
        default:
          continue;
      }
      bindConstraints(stmt.genericParams);
    }
  }

  // BUG-128: Validate that an entry point (main function) exists
  private checkEntryPoint(program: AST.Program): void {
    const mainSymbol = this.currentScope.resolve("main");
    if (!mainSymbol) {
      // Find a good location for the error (use program start or first statement)
      // Skip synthesized statements such as the implicit prelude import,
      // which sit at line 0 and would report `file:0:0`.
      let location = program.statements.find(
        (statement) => (statement.location?.startLine ?? 0) > 0,
      )?.location;
      if (!location) {
        location = {
          file:
            program.location?.file ??
            program.statements[0]?.location?.file ??
            "unknown",
          startLine: 1,
          startColumn: 1,
          endLine: 1,
          endColumn: 1,
        };
      }
      this.addError(
        new CompilerError(
          "Missing entry point function 'main'",
          "Every executable must have a 'main' function. Add: frame main() ret int { return 0; }",
          location,
        ),
      );
      return;
    }

    if (mainSymbol.kind !== "Function") {
      this.addError(
        new CompilerError(
          "'main' must be a function",
          `Found '${mainSymbol.kind}' named 'main', but expected a function declaration.`,
          mainSymbol.declaration?.location || program.statements[0]?.location,
        ),
      );
      return;
    }

    // Check main function signature
    const mainType = mainSymbol.type as AST.FunctionTypeNode;
    if (mainType.kind === "FunctionType") {
      // Main should return int (or void)
      if (mainType.returnType) {
        const retType = mainType.returnType;
        if (retType.kind === "BasicType") {
          const validReturnTypes = ["int", "i32", "void"];
          if (
            !validReturnTypes.includes(retType.name) ||
            retType.pointerDepth > 0
          ) {
            this.addError(
              new CompilerError(
                "Invalid return type for 'main' function",
                `'main' should return 'int' or 'void', but returns '${retType.name}'`,
                mainSymbol.declaration?.location,
              ),
            );
          }
        }
      }

      // Main should take no parameters (or argc/argv)
      if (mainType.paramTypes && mainType.paramTypes.length > 0) {
        // Allow argc: int, argv: **char or similar
        if (mainType.paramTypes.length > 2) {
          this.addError(
            new CompilerError(
              "Too many parameters for 'main' function",
              "'main' should take no parameters or (argc: int, argv: **char)",
              mainSymbol.declaration?.location,
            ),
          );
        }
      }
    }
  }

  // ========== Declaration Hoisting ==========

  public hoistDeclaration(stmt: AST.Statement): void {
    switch (stmt.kind) {
      case "StructDecl":
        for (const parent of stmt.inheritanceList) {
          if (parent.kind === "BasicType" && parent.resolvedDeclaration)
            this.inheritedStructs.add(parent.resolvedDeclaration);
        }
        this.ensureNotBuiltinTypeRedefinition(stmt.name, stmt.location);
        const structType: AST.TypeNode = {
          kind: "MetaType",
          type: {
            kind: "BasicType",
            name: stmt.name,
            genericArgs: [],
            pointerDepth: 0,
            arrayDimensions: [],
            location: stmt.location,
            resolvedDeclaration: stmt,
          },
          location: stmt.location,
        };
        this.defineSymbol(stmt.name, "Struct", structType, stmt);
        this.registerLinkerSymbol(stmt.name, "type", structType, stmt);
        stmt.resolvedType = structType.type;
        break;
      case "EnumDecl":
        this.ensureNotBuiltinTypeRedefinition(stmt.name, stmt.location);
        const enumType: AST.TypeNode = {
          kind: "MetaType",
          type: {
            kind: "BasicType",
            name: stmt.name,
            genericArgs: [],
            pointerDepth: 0,
            arrayDimensions: [],
            location: stmt.location,
            resolvedDeclaration: stmt,
          },
          location: stmt.location,
        };
        this.defineSymbol(stmt.name, "Enum", enumType, stmt);
        this.registerLinkerSymbol(stmt.name, "type", enumType, stmt);
        stmt.resolvedType = enumType.type;
        break;
      case "SpecDecl":
        this.ensureNotBuiltinTypeRedefinition(stmt.name, stmt.location);
        this.defineSymbol(stmt.name, "Spec", undefined, stmt);
        this.registerLinkerSymbol(stmt.name, "type", undefined, stmt);
        break;
      case "FunctionDecl":
        const paramTypes: AST.TypeNode[] = new Array(stmt.params.length);
        let isVariadic = false;
        for (let i = 0; i < stmt.params.length; i++) {
          const param = stmt.params[i]!;
          const resolved = this.resolveType(param.type);
          if (param.isVariadic) {
            isVariadic = true;
            if (resolved.kind === "BasicType") {
              paramTypes[i] = {
                ...resolved,
                pointerDepth: resolved.pointerDepth + 1,
              };
              continue;
            }
          }
          paramTypes[i] = resolved;
        }

        const functionType: AST.FunctionTypeNode = {
          kind: "FunctionType",
          returnType: this.resolveType(stmt.returnType),
          paramTypes,
          isVariadic: isVariadic,
          location: stmt.location,
          declaration: stmt,
        };
        this.defineSymbol(stmt.name, "Function", functionType, stmt);
        this.registerLinkerSymbol(stmt.name, "function", functionType, stmt);
        stmt.resolvedType = functionType;
        break;
      case "TypeAlias":
        // Don't check constraints during symbol collection - forward refs might not be defined yet
        this.defineSymbol(
          stmt.name,
          "TypeAlias",
          this.resolveType(stmt.type, false),
          stmt,
        );
        break;
      case "Extern":
        const externType: AST.FunctionTypeNode = {
          kind: "FunctionType",
          returnType: stmt.returnType
            ? this.resolveType(stmt.returnType)
            : {
                kind: "BasicType",
                // A C function that returns `int` keeps that type when the
                // declaration omits it: WebAssembly calls must match the
                // definition's signature exactly (R-FFI-1).
                name: C_INT_RETURNING_FUNCTIONS.has(stmt.name) ? "int" : "void",
                genericArgs: [],
                pointerDepth: 0,
                arrayDimensions: [],
                location: stmt.location,
              },
          paramTypes: stmt.params.map((p) => this.resolveType(p.type)),
          isVariadic: stmt.isVariadic,
          location: stmt.location,
        };
        this.defineSymbol(stmt.name, "Function", externType, stmt);
        this.registerLinkerSymbol(
          stmt.name,
          "function",
          externType,
          stmt,
          true,
        );
        stmt.resolvedType = externType;
        break;
      case "Import":
        this.checkImport(stmt);
        break;
    }
  }

  private ensureNotBuiltinTypeRedefinition(
    name: string,
    location: SourceLocation,
  ): void {
    if (!RESERVED_BUILTIN_TYPE_NAMES.has(name)) {
      return;
    }

    if (this.isStandardLibraryRuntimeTypeDeclaration(name, location)) {
      return;
    }

    throw new CompilerError(
      `Cannot redefine builtin type '${name}'`,
      "Builtin type names are reserved. Choose a different name for this type declaration.",
      location,
      BUILTIN_TYPE_REDEFINITION_CODE,
    );
  }

  // ========== Statement Checking ==========

  public checkStatement(stmt: AST.Statement): void {
    if (!stmt) return;
    const enclosing = this.openEnumValues;
    this.openEnumValues = new Set();
    try {
      this.checkStatementKind(stmt);
      const [open] = this.openEnumValues;
      if (!open) return;
      if (stmt.kind === "Return" && this.matchContext.length > 0) {
        // The arm yields this value; the match's own context may settle it.
        for (const value of this.openEnumValues) enclosing.add(value);
        return;
      }
      throw new CompilerError(
        "Cannot determine the type arguments of this enum value",
        "Write them, as in `Option<int>.None`, or use the value where its type is declared.",
        open.location,
        GENERIC_ARITY_MISMATCH_CODE,
      );
    } finally {
      this.openEnumValues = enclosing;
    }
  }

  private checkStatementKind(stmt: AST.Statement): void {
    switch (stmt.kind) {
      case "VariableDecl":
        this.checkVariableDecl(stmt);
        break;
      case "FunctionDecl":
        this.checkFunctionBody(stmt);
        break;
      case "StructDecl":
        this.checkStructBody(stmt);
        break;
      case "EnumDecl":
        this.checkEnumBody(stmt);
        break;
      case "SpecDecl":
        for (const method of stmt.methods) {
          validateParameterAttributes(
            this,
            method.params,
            "spec method declarations",
          );
        }
        this.checkSpecBody(stmt);
        break;
      case "TypeAlias":
        this.checkTypeAlias(stmt);
        break;
      case "ExpressionStmt":
        if (stmt.expression.kind === "Match") {
          // A match used as a statement has no value to yield, so `return`
          // inside an arm returns from the enclosing function.
          (stmt.expression as AST.MatchExpr).isStatementPosition = true;
        }
        this.checkExpression(stmt.expression);
        break;
      case "Block":
        StmtChecker.checkBlock.call(this, stmt);
        break;
      case "If":
        StmtChecker.checkIf.call(this, stmt);
        break;
      case "Loop":
        StmtChecker.checkLoop.call(this, stmt);
        break;
      case "Return":
        StmtChecker.checkReturn.call(this, stmt);
        break;
      case "Break":
        StmtChecker.checkBreak.call(this, stmt);
        break;
      case "Continue":
        StmtChecker.checkContinue.call(this, stmt);
        break;
      case "Try":
        StmtChecker.checkTry.call(this, stmt);
        break;
      case "Throw":
        StmtChecker.checkThrow.call(this, stmt);
        break;
      case "Switch":
        StmtChecker.checkSwitch.call(this, stmt);
        break;
      case "Fallthrough":
        StmtChecker.checkFallthrough.call(this, stmt as AST.FallthroughStmt);
        break;
      case "Asm":
        StmtChecker.checkAsm.call(this, stmt as AST.AsmBlockStmt);
        break;
      case "Defer":
        StmtChecker.checkDefer.call(this, stmt as AST.DeferStmt);
        break;
      case "Import":
      case "Export":
        // Already handled in hoisting phase
        break;
      case "Extern":
        validateParameterAttributes(this, stmt.params, "extern declarations");
        validateExternSignature(stmt, (type) => this.resolveType(type));
        this.checkedExterns.push(stmt);
        break;
    }
  }

  // ========== Expression Checking ==========

  public checkExpression(
    expr: AST.Expression,
    indexAssignmentTarget = false,
  ): AST.TypeNode | undefined {
    const previousResolvedType = expr.resolvedType;
    let type: AST.TypeNode | undefined;
    switch (expr.kind) {
      case "Literal":
        type = ExprChecker.checkLiteral.call(this, expr);
        break;
      case "InterpolatedString":
        type = ExprChecker.checkInterpolatedString.call(this, expr);
        break;
      case "Identifier":
        type = ExprChecker.checkIdentifier.call(this, expr);
        break;
      case "Binary":
        type = ExprChecker.checkBinary.call(this, expr);
        break;
      case "Unary":
        type = ExprChecker.checkUnary.call(this, expr);
        break;
      case "Assignment":
        type = this.checkAssignment(expr);
        break;
      case "Call":
        try {
          type = CallChecker.checkCall.call(this, expr);
          CallChecker.rejectOwningReceiverCopy(this, expr);
        } catch (error) {
          if (error instanceof CompilerError) this.markCallNamesUsed(expr);
          throw error;
        }
        break;
      case "Member":
        type = CallChecker.checkMember.call(this, expr);
        break;
      case "Index":
        type = CallChecker.checkIndex.call(this, expr, !indexAssignmentTarget);
        break;
      case "Ternary":
        type = ExprChecker.checkTernary.call(this, expr);
        break;
      case "Cast":
        type = ExprChecker.checkCast.call(this, expr);
        break;
      case "Sizeof":
        type = ExprChecker.checkSizeof.call(this, expr);
        break;
      case "TypeOf":
        type = ExprChecker.checkTypeOf.call(this, expr);
        break;
      case "OffsetOf":
        type = ExprChecker.checkOffsetOf.call(this, expr);
        break;
      case "TypeMatch":
        type = ExprChecker.checkTypeMatch.call(this, expr);
        break;
      case "Is":
        type = ExprChecker.checkIs.call(this, expr);
        break;
      case "As":
        type = ExprChecker.checkAs.call(this, expr);
        break;
      case "Match":
        type = ExprChecker.checkMatchExpr.call(this, expr);
        break;
      case "ArrayLiteral":
        type = ExprChecker.checkArrayLiteral.call(this, expr);
        break;
      case "StructLiteral":
        type = ExprChecker.checkStructLiteral.call(this, expr);
        break;
      case "TupleLiteral":
        type = ExprChecker.checkTupleLiteral.call(this, expr);
        break;
      case "EnumStructVariant":
        type = this.checkEnumStructVariant(expr as AST.EnumStructVariantExpr);
        break;
      case "GenericInstantiation":
        type = this.checkGenericInstantiation(expr);
        break;
      case "LambdaExpression":
        type = ExprChecker.checkLambda.call(this, expr);
        break;
      case "Group":
        type = this.checkExpression(expr.expression);
        break;
    }

    if (type) {
      const directResolvedType = expr.resolvedType;
      let resolved: AST.TypeNode;
      if (
        directResolvedType !== undefined &&
        directResolvedType !== previousResolvedType
      ) {
        resolved = directResolvedType;
      } else if (type.kind === "BasicType") {
        const cachedResolvedType = type.resolvedType;
        resolved =
          cachedResolvedType !== undefined &&
          cachedResolvedType.kind === "BasicType" &&
          this.canUseResolvedBasicTypeCache(type, cachedResolvedType)
            ? cachedResolvedType
            : this.resolveType(type);
      } else {
        resolved = this.resolveType(type);
      }
      expr.resolvedType = resolved;
    }
    return type;
  }

  // ========== Variable Declaration ==========

  private checkVariableDecl(decl: AST.VariableDecl): void {
    const scope = this.currentScope;
    try {
      StmtChecker.checkVariableDecl.call(this, decl);
    } catch (error) {
      // A known declared type remains useful after an invalid initializer.
      // Keep that binding during diagnostic collection, without inventing a
      // type for unknown declarations or replacing an existing declaration.
      if (
        this.collectAllErrors &&
        error instanceof CompilerError &&
        typeof decl.name === "string" &&
        decl.resolvedType &&
        !scope.getInCurrentScope(decl.name)
      ) {
        scope.define({
          name: decl.name,
          kind: "Variable",
          type: decl.resolvedType,
          declaration: decl,
          isConst: decl.isConst,
          used: true,
        });
      }
      if (
        this.collectAllErrors &&
        error instanceof CompilerError &&
        Array.isArray(decl.name)
      ) {
        const recoverTarget = (target: AST.DestructuringPattern): void => {
          if (Array.isArray(target)) {
            for (const nested of target) recoverTarget(nested);
            return;
          }
          if (target.name === "_" || !target.type) return;

          const existing = scope.getInCurrentScope(target.name);
          if (existing) {
            // Suppress secondary unused errors only for this declaration.
            if (existing.declaration === target.bindingDeclaration) {
              existing.used = true;
            }
            return;
          }

          let type: AST.TypeNode;
          try {
            this.ensureKnownType(target.type);
            type = this.resolveType(target.type);
          } catch (secondary) {
            if (!(secondary instanceof CompilerError)) throw secondary;
            return; // No usable type: preserve the original diagnostic.
          }
          const binding: AST.VariableDecl = {
            kind: "VariableDecl",
            name: target.name,
            typeAnnotation: target.type,
            resolvedType: type,
            isGlobal: decl.isGlobal,
            isConst: decl.isConst,
            location: decl.location,
          };
          target.bindingDeclaration = binding;
          scope.define({
            name: target.name,
            kind: "Variable",
            type,
            declaration: binding,
            isConst: decl.isConst,
            used: true,
          });
        };
        for (const target of decl.name) recoverTarget(target);
      }
      throw error;
    }
  }

  // ========== Function Body Checking ==========

  private checkFunctionAttributes(
    decl: AST.FunctionDecl,
    parentType?: AST.StructDecl | AST.EnumDecl,
  ): void {
    validateParameterAttributes(this, decl.params);
    if (decl.attributes.length === 0) return;
    validateFunctionAttributes(this, decl, { parentType });
  }

  private checkFunctionBody(
    decl: AST.FunctionDecl,
    parentStruct?: AST.StructDecl | AST.EnumDecl,
  ): void {
    const previousScope = this.currentScope;
    const previousReturnType = this.currentFunctionReturnType;
    try {
      this.checkFunctionBodyInScope(decl, parentStruct);
    } finally {
      // Recovery must not expose a failed function's parameters or return type
      // to subsequent declarations, including failures before body checking.
      this.currentScope = previousScope;
      this.currentFunctionReturnType = previousReturnType;
    }
  }

  private checkFunctionBodyInScope(
    decl: AST.FunctionDecl,
    parentStruct?: AST.StructDecl | AST.EnumDecl,
  ): void {
    this.currentScope = this.currentScope.enterScope();

    if (parentStruct) {
      // Check for shadowing of generic parameters
      for (const gp of decl.genericParams) {
        if (parentStruct.genericParams.some((p) => p.name === gp.name)) {
          throw new CompilerError(
            `Shadowing of generic parameter '${gp.name}'`,
            `The generic parameter '${gp.name}' is already defined in the parent ${
              parentStruct.kind === "StructDecl" ? "struct" : "enum"
            } '${parentStruct.name}'. Please use a different name.`,
            decl.location,
          );
        }
      }

      // Define 'this'
      const thisType: AST.BasicTypeNode = {
        kind: "BasicType",
        name: parentStruct.name,
        genericArgs: parentStruct.genericParams.map((p) => ({
          kind: "BasicType",
          name: p.name,
          genericArgs: [],
          pointerDepth: 0,
          arrayDimensions: [],
          location: decl.location,
        })),
        pointerDepth: 1,
        arrayDimensions: [],
        location: decl.location,
      };

      // Resolve 'this' type to ensure resolvedDeclaration is set
      // This is crucial for match expressions on 'this' to find the EnumDecl
      const resolvedThisType = this.resolveType(thisType);

      // A static method has no receiver, so `this` must not resolve in it.
      if (decl.params[0]?.name === "this") {
        this.defineSymbol(
          "this",
          "Parameter",
          resolvedThisType,
          decl,
          undefined,
          true, // 'this' is const
        );
      }
    }

    // Check for duplicate generic parameter names
    if (decl.genericParams.length > 1) {
      const genericParamNames = new Set<string>();
      for (const gp of decl.genericParams) {
        if (genericParamNames.has(gp.name)) {
          this.addError(
            new CompilerError(
              `Duplicate generic type parameter '${gp.name}'`,
              `The generic type parameter '${gp.name}' is declared multiple times in function '${decl.name}'.`,
              gp.location || decl.location,
              SYMBOL_ALREADY_DEFINED_CODE,
            ),
          );
        }
        genericParamNames.add(gp.name);
      }
    }

    // Add generic params to scope
    for (const gp of decl.genericParams) {
      this.defineSymbol(
        gp.name,
        "TypeAlias",
        {
          kind: "BasicType",
          name: gp.name,
          genericArgs: [],
          pointerDepth: 0,
          arrayDimensions: [],
          location: decl.location,
        },
        {
          kind: "GenericParam",
          location: decl.location,
          ...gp,
        } as AST.ASTNode,
      );
    }

    this.checkGenericConstraints(decl.genericParams, decl.location);
    this.checkFunctionAttributes(decl, parentStruct);

    // Validate signature names before value parameters can shadow type names.
    for (const param of decl.params) this.ensureKnownType(param.type);
    this.ensureKnownType(decl.returnType);
    const parameterTypes = decl.params.map((param) =>
      this.resolveType(param.type),
    );
    const returnType = this.resolveType(decl.returnType);
    const returnsVoid = TypeUtils.isVoidType(returnType);

    // Add params to scope
    const paramNames = decl.params.length > 1 ? new Set<string>() : undefined;
    for (let i = 0; i < decl.params.length; i++) {
      const param = decl.params[i]!;
      if (paramNames !== undefined) {
        if (paramNames.has(param.name)) {
          this.addError(
            new CompilerError(
              `Duplicate parameter name '${param.name}'`,
              `The parameter '${param.name}' is declared multiple times in function '${decl.name}'.`,
              param.location,
              SYMBOL_ALREADY_DEFINED_CODE,
            ),
          );
        }
        paramNames.add(param.name);
      }

      let paramType = parameterTypes[i]!;

      if (
        paramType.kind === "BasicType" &&
        paramType.name === "void" &&
        paramType.pointerDepth === 0
      ) {
        this.addError(
          new CompilerError(
            `Parameter '${param.name}' cannot be of type 'void'`,
            "Parameters cannot be void. Use '*void' for void pointers.",
            param.location,
            VOID_TYPE_INVALID_CODE,
          ),
        );
      }

      if (param.isVariadic && parentStruct) {
        // Methods are called and bound without argument packing, so a
        // `...T` parameter would receive raw arguments (BUG-430).
        throw new CompilerError(
          `Method '${decl.name}' cannot have a native variadic parameter`,
          "Native variadics (`...T`) are supported on free functions only. Take a slice (`xs: T[]`) or a pointer and count instead.",
          param.location,
          VARIADIC_METHOD_UNSUPPORTED_CODE,
        );
      }

      if (param.isVariadic) {
        // Enforce variadic structure: (..., variadic, count)
        // The variadic parameter must be the second to last parameter
        if (i !== decl.params.length - 2) {
          throw new CompilerError(
            "Variadic parameter must be followed by exactly one parameter (the count)",
            "BPL requires variadic functions to have an explicit count parameter: frame foo(...args: T, count: int)",
            param.location,
          );
        }

        // The following parameter must be of type int
        const countParam = decl.params[i + 1]!;
        const countType = parameterTypes[i + 1]!;
        if (
          countType.kind !== "BasicType" ||
          (countType.name !== "int" && countType.name !== "i32") ||
          countType.pointerDepth > 0
        ) {
          throw new CompilerError(
            "Variadic count parameter must be of type 'int'",
            "The parameter following the variadic argument must be an integer count.",
            countParam.location,
          );
        }

        // The body reads the arguments through a pointer to the first one,
        // and a tuple or function type has no pointer type (BUG-941).
        if (paramType.kind !== "BasicType") {
          throw new CompilerError(
            `Variadic parameter '${param.name}' cannot take ${paramType.kind === "TupleType" ? "tuples" : "functions or lambdas"}`,
            "Wrap the element in a struct, or pass an array or slice.",
            param.location,
            VARIADIC_ELEMENT_TYPE_UNSUPPORTED_CODE,
          );
        }
        paramType = {
          ...paramType,
          pointerDepth: paramType.pointerDepth + 1,
        };
      }

      this.defineSymbol(
        param.name,
        "Variable",
        paramType,
        param,
        undefined,
        param.isConst,
      );

      // Note: We used to define implicit _count variable here, but now we require
      // an explicit count parameter for native variadics.
    }

    this.currentFunctionReturnType = returnType;
    const prevReboundParameters = this.reboundParameters;
    this.reboundParameters = collectReboundParameters(decl);

    const bodyDiagnosticStart = this.errors.length;
    try {
      StmtChecker.checkBlock.call(this, decl.body, false);
    } finally {
      this.reboundParameters = prevReboundParameters;
    }

    // Invalid statements do not supply trustworthy control-flow facts. Keep
    // their primary diagnostic instead of cascading into a missing return.
    let bodyHasErrors = false;
    for (let i = bodyDiagnosticStart; i < this.errors.length; i++) {
      if (
        this.errors[i]!.toDiagnostic().severity === DiagnosticSeverity.Error
      ) {
        bodyHasErrors = true;
        break;
      }
    }
    // Warnings alone must not suppress a real missing-return error.
    if (!bodyHasErrors && !returnsVoid) {
      if (!StmtChecker.checkAllPathsReturn.call(this, decl.body)) {
        throw new CompilerError(
          `Function '${decl.name}' may not return a value on all code paths`,
          "Ensure all paths return a value.",
          decl.location,
        );
      }
    }

    // Check for unused variables in function scope
    const unused = this.currentScope.getUnusedVariables();
    for (const symbol of unused) {
      if (symbol.name === "this") continue;
      if (symbol.name.startsWith("_")) continue;
      const error = new CompilerError(
        `Unused variable '${symbol.name}'`,
        "Variable is declared but never used.",
        symbol.declaration.location,
        UNUSED_VARIABLE_CODE,
      );
      if (this.collectAllErrors) {
        this.errors.push(error);
      } else {
        throw error;
      }
    }
  }

  // ========== Struct Body Checking ==========

  /**
   * Whether an implementation or override type can stand in for the declared
   * one. Dispatch through a spec or parent uses the declared signature, so a
   * scalar (number, bool, char) must match exactly: `ret bool` behind
   * `ret long` leaves garbage in the upper bits (BUG-423). Other types keep
   * the existing compatibility rule (e.g. a concrete iterator for a spec).
   */
  private isSignatureTypeSubstitutable(
    declared: AST.TypeNode,
    actual: AST.TypeNode,
  ): boolean {
    if (this.areTypesExactMatch(declared, actual)) return true;
    const isScalar = (type: AST.TypeNode) => {
      const resolved = this.resolveType(type, false);
      return (
        TypeUtils.isNumericType(resolved) || TypeUtils.isBoolType(resolved)
      );
    };
    if (isScalar(declared) || isScalar(actual)) return false;
    return this.areTypesCompatible(declared, actual);
  }

  private checkSpecImplementation(
    structDecl: AST.StructDecl,
    specDecl: AST.SpecDecl,
    specType: AST.BasicTypeNode,
    visited = new Set<AST.SpecDecl>(),
  ): void {
    if (visited.has(specDecl)) return;
    visited.add(specDecl);
    const genericMap = new Map<string, AST.TypeNode>();
    if (specDecl.genericParams.length > 0 && specType.genericArgs.length > 0) {
      for (let i = 0; i < specDecl.genericParams.length; i++) {
        genericMap.set(
          specDecl.genericParams[i]!.name,
          specType.genericArgs[i]!,
        );
      }
    }

    const structType: AST.BasicTypeNode = {
      kind: "BasicType",
      name: structDecl.name,
      genericArgs: structDecl.genericParams.map((p) => ({
        kind: "BasicType",
        name: p.name,
        genericArgs: [],
        pointerDepth: 0,
        arrayDimensions: [],
        location: p.location || structDecl.location,
      })),
      pointerDepth: 0,
      arrayDimensions: [],
      location: structDecl.location,
    };
    genericMap.set("Self", structType);

    for (const method of specDecl.methods) {
      const structMethod = structDecl.members.find(
        (m) => m.kind === "FunctionDecl" && m.name === method.name,
      ) as AST.FunctionDecl | undefined;

      if (!structMethod) {
        throw new CompilerError(
          `Struct '${structDecl.name}' does not implement method '${method.name}' from spec '${specDecl.name}'`,
          `Missing implementation of: ${method.name}`,
          structDecl.location,
        );
      }

      const expectedReturnType = method.returnType
        ? this.substituteType(method.returnType, genericMap)
        : this.makeVoidType();
      const resolvedActualReturnType = this.resolveType(
        structMethod.returnType,
      );

      if (
        !this.isSignatureTypeSubstitutable(
          expectedReturnType,
          resolvedActualReturnType,
        )
      ) {
        throw new CompilerError(
          `Method '${method.name}' in struct '${structDecl.name}' has incorrect return type`,
          `Expected '${this.formatDiagnosticType(expectedReturnType)}', got '${this.formatDiagnosticType(resolvedActualReturnType)}'`,
          structMethod.location,
        );
      }

      if (method.params.length !== structMethod.params.length) {
        throw new CompilerError(
          `Method '${method.name}' in struct '${structDecl.name}' has incorrect parameter count`,
          `Expected ${method.params.length}, got ${structMethod.params.length}`,
          structMethod.location,
        );
      }

      for (let i = 0; i < method.params.length; i++) {
        const expectedParamType = this.substituteType(
          method.params[i]!.type,
          genericMap,
        );
        const actualParamType = this.resolveType(structMethod.params[i]!.type);

        // The receiver may be declared as the spec or Self; it only has to
        // accept the implementing struct.
        const isReceiver = i === 0 && method.params[i]!.name === "this";
        if (
          isReceiver
            ? !this.areTypesCompatible(expectedParamType, actualParamType)
            : !this.isSignatureTypeSubstitutable(
                expectedParamType,
                actualParamType,
              )
        ) {
          throw new CompilerError(
            `Parameter '${method.params[i]!.name}' of method '${method.name}' has incorrect type`,
            `Expected '${this.formatDiagnosticType(expectedParamType)}', got '${this.formatDiagnosticType(actualParamType)}'`,
            structMethod.params[i]!.type.location,
          );
        }
      }
    }

    // Implementing a spec implements the specs it extends.
    for (const parent of specDecl.extends) {
      if (parent.kind !== "BasicType") continue;
      const parentType =
        genericMap.size > 0
          ? (this.substituteType(parent, genericMap) as AST.BasicTypeNode)
          : parent;
      const parentDecl =
        parent.resolvedDeclaration ?? this.typeSymbol(parent)?.declaration;
      if (parentDecl?.kind === "SpecDecl")
        this.checkSpecImplementation(
          structDecl,
          parentDecl as AST.SpecDecl,
          parentType,
          visited,
        );
    }
  }

  /**
   * `make().x = 1` writes to a value that is gone after the statement. A field
   * or element reached through a pointer or slice is real storage.
   */
  private rejectTemporaryAssignmentTarget(target: AST.Expression): void {
    let current = target;
    while (current.kind === "Member" || current.kind === "Index") {
      if (current.kind === "Index" && current.operatorOverload) return;
      let base = (current as AST.MemberExpr | AST.IndexExpr).object;
      while (base.kind === "Group") {
        base = (base as AST.GroupExpr).expression;
      }
      // A pointer or slice refers to storage that outlives the expression.
      const baseType = base.resolvedType as
        | { pointerDepth?: number; arrayDimensions?: (number | null)[] }
        | undefined;
      if (
        (baseType?.pointerDepth ?? 0) > 0 ||
        baseType?.arrayDimensions?.includes(null)
      ) {
        return;
      }
      current = base;
    }
    if (current !== target && current.kind === "Call") {
      throw new CompilerError(
        "Cannot assign to part of a temporary value",
        "Store the value in a local first, then assign to its field or element.",
        target.location,
        ASSIGNMENT_TARGET_INVALID_CODE,
      );
    }
  }

  /** A `this` parameter must be the struct itself or a pointer to it. */
  private checkMethodReceiver(
    decl: AST.StructDecl,
    method: AST.FunctionDecl,
  ): void {
    const receiver = method.params[0];
    if (receiver?.name !== "this") return;
    const type = this.resolveType(receiver.type, false);
    if (
      type.kind === "BasicType" &&
      type.pointerDepth <= 1 &&
      type.arrayDimensions.length === 0 &&
      (namesDeclaration(type, decl) || type.name === "Self")
    ) {
      return;
    }
    this.errors.push(
      new CompilerError(
        `Receiver of method '${method.name}' must be '${decl.name}' or '*${decl.name}', got '${this.formatDiagnosticType(type)}'`,
        `Declare it as 'this: *${decl.name}', or rename the parameter to make the method static.`,
        receiver.type.location,
        METHOD_RECEIVER_TYPE_MISMATCH_CODE,
      ),
    );
  }

  /**
   * Detect circular inheritance chains that would cause infinite recursion.
   * This must be called BEFORE resolving inheritance to prevent stack overflow.
   */
  private detectInheritanceCycle(
    decl: AST.StructDecl,
    visited: Set<AST.StructDecl> = new Set(),
    path: string[] = [],
  ): void {
    // Check for self-inheritance
    for (const parent of decl.inheritanceList) {
      if (
        parent.kind === "BasicType" &&
        this.typeSymbol(parent)?.declaration === decl
      ) {
        throw new CompilerError(
          `Struct '${decl.name}' cannot inherit from itself`,
          "Self-inheritance is not allowed. Remove the inheritance or use a different parent type.",
          parent.location || decl.location,
          TYPE_RECURSION_CYCLE_CODE,
        );
      }
    }

    if (visited.has(decl)) {
      // Found a cycle
      const cyclePath = [...path, decl.name].join(" -> ");
      throw new CompilerError(
        `Circular inheritance detected`,
        `Inheritance cycle: ${cyclePath}. Break the cycle by removing one inheritance relationship.`,
        decl.location,
        TYPE_RECURSION_CYCLE_CODE,
      );
    }

    visited.add(decl);
    path.push(decl.name);

    for (const parent of decl.inheritanceList) {
      if (parent.kind === "BasicType") {
        // Try to resolve the parent struct WITHOUT calling resolveType (which could cause recursion)
        const symbol = this.typeSymbol(parent);
        if (symbol && symbol.kind === "Struct") {
          const parentDecl = symbol.declaration as AST.StructDecl;
          this.detectInheritanceCycle(parentDecl, new Set(visited), [...path]);
        }
      }
    }
  }

  /**
   * Detect a struct or enum that contains itself by value, which would need
   * infinite storage. Containment follows struct fields (and the parent
   * struct), enum payloads, fixed-size arrays, tuples, type aliases and generic
   * arguments a declaration stores by value; pointers, slices and callables
   * break a cycle (BUG-427).
   */
  private detectValueCycle(start: AST.StructDecl | AST.EnumDecl): void {
    const label = start.kind === "StructDecl" ? "Struct" : "Enum";
    // Keyed by declaration and generic arguments: `Box<int>` and `Box<S>` are
    // different expansions of `Box`.
    const visiting = new Set<string>();
    const nodeIds = new Map<AST.ASTNode, number>();
    const visitKey = (
      node: AST.ASTNode,
      substitutions: Map<string, AST.TypeNode>,
    ): string => {
      let id = nodeIds.get(node);
      if (id === undefined) {
        id = nodeIds.size;
        nodeIds.set(node, id);
      }
      const args = [...substitutions]
        .map(([name, type]) => `${name}=${this.typeToString(type)}`)
        .join(",");
      return `${id}<${args}>`;
    };
    const path: string[] = [];
    // Each nesting adds a level, so a generic that grows its own arguments
    // (`G<T> { x: G<Box<T>> }`) cannot expand forever.
    const MAX_DEPTH = 64;

    const visitDecl = (
      decl: AST.StructDecl | AST.EnumDecl,
      substitutions: Map<string, AST.TypeNode>,
    ): void => {
      if (decl === start && path.length > 0) {
        const cyclePath = [...path, decl.name].join(" -> ");
        throw new CompilerError(
          `${label} '${start.name}' has infinite size due to recursive ${
            label === "Struct" ? "field" : "variant"
          } types`,
          `Recursive cycle detected: ${cyclePath}. Use pointers (*${start.name}) to break the cycle.`,
          start.location,
          TYPE_RECURSION_CYCLE_CODE,
        );
      }
      // Each declaration is expanded once per walk; other cycles are reported
      // when their own declaration is checked.
      const key = visitKey(decl, substitutions);
      if (visiting.has(key) || path.length >= MAX_DEPTH) return;
      visiting.add(key);
      path.push(decl.name);

      const contained: AST.TypeNode[] = [];
      if (decl.kind === "StructDecl") {
        const parent = decl.inheritanceList[0];
        if (parent) contained.push(parent);
        for (const member of decl.members) {
          if (member.kind === "StructField") contained.push(member.type);
        }
      } else {
        for (const variant of decl.variants) {
          const data = variant.dataType;
          if (data?.kind === "EnumVariantTuple") contained.push(...data.types);
          else if (data?.kind === "EnumVariantStruct")
            contained.push(...data.fields.map((field) => field.type));
        }
      }
      for (const type of contained) visitType(type, substitutions);
      path.pop();
    };

    const visitType = (
      type: AST.TypeNode,
      substitutions: Map<string, AST.TypeNode>,
    ): void => {
      const dimensions =
        "arrayDimensions" in type ? (type.arrayDimensions ?? []) : [];
      // A slice is a pointer and length; fixed arrays store elements inline.
      if (dimensions.some((dimension) => dimension === null)) return;
      if (type.kind === "TupleType") {
        for (const element of type.types) visitType(element, substitutions);
        return;
      }
      if (type.kind !== "BasicType" || type.pointerDepth > 0) return;

      const substituted = substitutions.get(type.name);
      if (substituted && type.genericArgs.length === 0) {
        visitType(substituted, new Map());
        return;
      }
      const symbol = this.typeSymbol(type);
      if (!symbol) return;
      const declaration = symbol.declaration;
      const argumentsFor = (params: AST.GenericParam[] | undefined) => {
        const map = new Map<string, AST.TypeNode>();
        (params ?? []).forEach((param, index) => {
          const arg = type.genericArgs[index];
          if (arg) map.set(param.name, substituteArgs(arg, substitutions));
        });
        return map;
      };
      if (symbol.kind === "TypeAlias" && declaration.kind === "TypeAlias") {
        const alias = declaration as AST.TypeAliasDecl;
        const aliasArguments = argumentsFor(alias.genericParams);
        const key = visitKey(alias, aliasArguments);
        if (visiting.has(key)) return;
        visiting.add(key);
        visitType(alias.type, aliasArguments);
        visiting.delete(key);
      } else if (
        (symbol.kind === "Struct" && declaration.kind === "StructDecl") ||
        (symbol.kind === "Enum" && declaration.kind === "EnumDecl")
      ) {
        const decl = declaration as AST.StructDecl | AST.EnumDecl;
        visitDecl(decl, argumentsFor(decl.genericParams));
      }
    };

    // Generic arguments are resolved in the scope that wrote them, including
    // nested ones such as the `T` in `Box<Pair<T>>`.
    const substituteArgs = (
      type: AST.TypeNode,
      substitutions: Map<string, AST.TypeNode>,
    ): AST.TypeNode =>
      substitutions.size > 0 ? this.substituteType(type, substitutions) : type;

    visitDecl(start, new Map());
  }

  /** Collect inherited headers with class arguments applied, preserving templates. */
  private getInheritedMethodsByName(
    decl: AST.StructDecl,
    methodName: string,
  ): AST.FunctionDecl[] {
    const methods: AST.FunctionDecl[] = [];
    const visited = new Set<AST.StructDecl>();

    const visitParent = (parentType: AST.TypeNode): void => {
      if (
        parentType.kind === "BasicType" &&
        (parentType.name === "Type" ||
          parentType.resolvedDeclaration?.kind === "SpecDecl")
      ) {
        return;
      }

      const resolvedParent = this.resolveType(parentType, false);
      if (
        resolvedParent.kind !== "BasicType" ||
        resolvedParent.name === "Type" ||
        !resolvedParent.resolvedDeclaration ||
        resolvedParent.resolvedDeclaration.kind !== "StructDecl"
      ) {
        return;
      }

      const parentDecl = resolvedParent.resolvedDeclaration as AST.StructDecl;
      if (visited.has(parentDecl)) return;
      visited.add(parentDecl);

      const genericMap = new Map<string, AST.TypeNode>();
      for (let i = 0; i < parentDecl.genericParams.length; i++) {
        const argument = resolvedParent.genericArgs[i];
        if (argument) {
          genericMap.set(parentDecl.genericParams[i]!.name, argument);
        }
      }

      for (const member of parentDecl.members) {
        if (member.kind === "FunctionDecl" && member.name === methodName) {
          // Compare instantiated headers without changing the shared template.
          // A method's own parameters shadow equally named class parameters.
          const methodMap = new Map(genericMap);
          for (const parameter of member.genericParams) {
            methodMap.delete(parameter.name);
          }
          methods.push({
            ...member,
            params: member.params.map((parameter) => ({
              ...parameter,
              type: this.substituteType(parameter.type, methodMap),
            })),
            returnType: this.substituteType(member.returnType, methodMap),
          });
        }
      }

      for (const grandParent of parentDecl.inheritanceList) {
        visitParent(this.substituteType(grandParent, genericMap));
      }
    };

    for (const parent of decl.inheritanceList) {
      visitParent(parent);
    }

    return methods;
  }

  /** Whether two instance methods take `this` differently (value vs pointer). */
  private receiverModesDiffer(
    childMethod: AST.FunctionDecl,
    parentMethod: AST.FunctionDecl,
  ): boolean {
    const childReceiver = childMethod.params[0]?.type;
    const parentReceiver = parentMethod.params[0]?.type;
    if (!childReceiver || !parentReceiver) return false;
    const childType = this.resolveType(childReceiver, false);
    const parentType = this.resolveType(parentReceiver, false);
    return (
      childType.kind === "BasicType" &&
      parentType.kind === "BasicType" &&
      childType.pointerDepth > 0 !== parentType.pointerDepth > 0
    );
  }

  /** Match override parameters after the receiver. */
  private methodParamsMatchIgnoringThis(
    childMethod: AST.FunctionDecl,
    parentMethod: AST.FunctionDecl,
  ): boolean {
    const childParams = childMethod.params.slice(1);
    const parentParams = parentMethod.params.slice(1);

    if (childParams.length !== parentParams.length) return false;

    for (let i = 0; i < childParams.length; i++) {
      const childType = childParams[i]!.type;
      const parentType = parentParams[i]!.type;
      if (
        !this.areTypesCompatible(parentType, childType) ||
        !this.areTypesCompatible(childType, parentType)
      ) {
        return false;
      }
    }

    return true;
  }

  private checkMethodOverrideSignature(
    decl: AST.StructDecl,
    method: AST.FunctionDecl,
  ): void {
    if (method.isStatic) return;

    const inheritedMethods = this.getInheritedMethodsByName(decl, method.name);
    for (const parentMethod of inheritedMethods) {
      if (parentMethod.isStatic) continue;

      if (!this.methodParamsMatchIgnoringThis(method, parentMethod)) {
        continue;
      }
      // Same parameters but another receiver mode would hide the inherited
      // method on the child while calls through a parent pointer still
      // reach the parent's implementation.
      if (this.receiverModesDiffer(method, parentMethod)) {
        const parentReceiver = this.resolveType(
          parentMethod.params[0]!.type,
          false,
        );
        const byPointer =
          parentReceiver.kind === "BasicType" &&
          parentReceiver.pointerDepth > 0;
        this.errors.push(
          new CompilerError(
            `Override of method '${method.name}' in struct '${decl.name}' must take 'this' ${byPointer ? "by pointer" : "by value"} like the inherited method`,
            `Declare it as 'this: ${byPointer ? "*" : ""}${decl.name}', or give the method another name.`,
            method.params[0]!.type.location,
            METHOD_RECEIVER_TYPE_MISMATCH_CODE,
          ),
        );
        return;
      }

      if (
        !this.isSignatureTypeSubstitutable(
          parentMethod.returnType,
          method.returnType,
        ) ||
        !this.areTypesCompatible(method.returnType, parentMethod.returnType)
      ) {
        this.addError(
          new CompilerError(
            `Invalid override of method '${method.name}' in struct '${decl.name}'`,
            `Override return type '${this.formatDiagnosticType(
              method.returnType,
            )}' must match inherited return type '${this.formatDiagnosticType(
              parentMethod.returnType,
            )}'.`,
            method.location,
          ),
        );
      }

      return;
    }
  }

  private replaceResolvedInheritanceParent(
    decl: AST.StructDecl,
    parent: AST.TypeNode,
    resolved: AST.BasicTypeNode,
  ): void {
    const parentIndex = decl.inheritanceList.indexOf(parent);
    if (parentIndex >= 0) {
      decl.inheritanceList[parentIndex] = resolved;
    }
  }

  /**
   * A call whose callee fails is abandoned before its arguments are
   * checked. Resolving the names it mentions keeps the variables they
   * name from also being reported as unused.
   */
  private markCallNamesUsed(expr: AST.CallExpr): void {
    const visit = (node: AST.ASTNode): void => {
      if (node.kind === "Identifier") {
        this.currentScope.resolve((node as AST.IdentifierExpr).name);
      }
    };
    walkAST(expr.callee, visit, { trackPath: false });
    for (const arg of expr.args) walkAST(arg, visit, { trackPath: false });
  }

  private checkStructBody(decl: AST.StructDecl): void {
    const previousScope = this.currentScope;
    try {
      this.checkStructBodyInScope(decl);
    } finally {
      this.currentScope = previousScope;
    }
  }

  /** A constraint (`<T: Shape>`) must name a declared spec or type. */
  private checkGenericConstraints(
    params: readonly AST.GenericParam[],
    location: AST.ASTNode["location"],
  ): void {
    for (const param of params) {
      const constraint = param.constraint;
      if (constraint?.kind !== "BasicType") continue;
      if (this.typeSymbol(constraint)) {
        // Recorded in place: the bodies and callers that use the constraint
        // may not see the names it uses.
        const resolved = this.resolveType(constraint, false);
        if (resolved.kind === "BasicType") Object.assign(constraint, resolved);
      } else {
        this.addError(
          new CompilerError(
            `Unknown constraint '${constraint.name}' on generic parameter '${param.name}'`,
            "A constraint names a spec the type argument must implement, or a type it must match.",
            constraint.location ?? location,
            TYPE_NOT_FOUND_CODE,
          ),
        );
      }
    }
  }

  /**
   * A child's field cannot reuse a name its ancestors declare, and a child
   * method cannot reuse an inherited field's name: either would leave two
   * members behind one name. A method may override an inherited method.
   */
  private checkInheritedMemberNames(decl: AST.StructDecl): void {
    const inherited = new Map<string, { kind: string; owner: string }>();
    const visited = new Set<AST.StructDecl>([decl]);
    let parent = this.parentStructOf(decl);
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      for (const member of parent.members) {
        if (!inherited.has(member.name))
          inherited.set(member.name, {
            kind: member.kind === "FunctionDecl" ? "method" : "field",
            owner: parent.name,
          });
      }
      parent = this.parentStructOf(parent);
    }
    for (const member of decl.members) {
      const previous = inherited.get(member.name);
      if (!previous) continue;
      const kind = member.kind === "FunctionDecl" ? "method" : "field";
      if (kind === "method" && previous.kind === "method") continue;
      this.addError(
        new CompilerError(
          `${kind === "field" ? "Field" : "Method"} '${member.name}' of struct '${decl.name}' reuses the name of a ${previous.kind} inherited from '${previous.owner}'`,
          "Rename it; a child struct cannot hide an inherited member.",
          member.location ?? decl.location,
          SYMBOL_ALREADY_DEFINED_CODE,
        ),
      );
    }
  }

  private parentStructOf(decl: AST.StructDecl): AST.StructDecl | undefined {
    for (const parent of decl.inheritanceList) {
      if (parent.kind !== "BasicType") continue;
      const declaration =
        parent.resolvedDeclaration ?? this.typeSymbol(parent)?.declaration;
      if (declaration?.kind === "StructDecl")
        return declaration as AST.StructDecl;
    }
    return undefined;
  }

  private checkStructBodyInScope(decl: AST.StructDecl): void {
    this.currentScope = this.currentScope.enterScope();

    // Check for circular inheritance FIRST, before any type resolution
    // This prevents stack overflow from infinite recursion
    if (decl.inheritanceList.length > 0) {
      this.detectInheritanceCycle(decl);
    }

    // Check for duplicate member names
    const fieldNames = new Set<string>();
    const methodNames = new Set<string>();

    for (const member of decl.members) {
      if (member.kind === "FunctionDecl") {
        if (fieldNames.has(member.name)) {
          throw new CompilerError(
            `Method '${member.name}' conflicts with field in struct '${decl.name}'`,
            `The method '${member.name}' shares a name with a field in struct '${decl.name}'.`,
            member.location,
          );
        }
        methodNames.add(member.name);
      } else {
        // Field
        if (fieldNames.has(member.name)) {
          // If member has no location (implicit or bug), try to use struct location
          const loc = member.location ||
            decl.location || {
              file: "unknown",
              startLine: 0,
              startColumn: 0,
              endLine: 0,
              endColumn: 0,
            };
          throw new CompilerError(
            `Duplicate field '${member.name}' in struct '${decl.name}'`,
            `The field '${member.name}' is defined multiple times in struct '${decl.name}'.`,
            loc,
            SYMBOL_ALREADY_DEFINED_CODE,
          );
        }
        if (methodNames.has(member.name)) {
          const loc = member.location ||
            decl.location || {
              file: "unknown",
              startLine: 0,
              startColumn: 0,
              endLine: 0,
              endColumn: 0,
            };
          throw new CompilerError(
            `Field '${member.name}' conflicts with method in struct '${decl.name}'`,
            `The field '${member.name}' shares a name with a method in struct '${decl.name}'.`,
            loc,
          );
        }
        fieldNames.add(member.name);
      }
    }

    this.checkInheritedMemberNames(decl);

    // Check for infinite size cycles in struct fields
    this.detectValueCycle(decl);

    // Check for duplicate generic parameter names
    const genericParamNames = new Set<string>();
    for (const gp of decl.genericParams) {
      if (genericParamNames.has(gp.name)) {
        this.addError(
          new CompilerError(
            `Duplicate generic type parameter '${gp.name}'`,
            `The generic type parameter '${gp.name}' is declared multiple times in struct '${decl.name}'.`,
            gp.location || decl.location,
            SYMBOL_ALREADY_DEFINED_CODE,
          ),
        );
      }
      genericParamNames.add(gp.name);
    }

    // Add generic params
    for (const gp of decl.genericParams) {
      this.defineSymbol(
        gp.name,
        "TypeAlias",
        {
          kind: "BasicType",
          name: gp.name,
          genericArgs: [],
          pointerDepth: 0,
          arrayDimensions: [],
          location: decl.location,
        },
        {
          kind: "GenericParam",
          location: decl.location,
          ...gp,
        } as AST.ASTNode,
      );
    }

    this.checkGenericConstraints(decl.genericParams, decl.location);

    // Check inheritance
    // Inject implicit inheritance from Type
    if (decl.name !== "Type") {
      let hasStructParent = false;
      for (const parent of decl.inheritanceList) {
        const resolved = this.resolveType(parent);
        if (resolved.kind === "BasicType" && resolved !== parent) {
          this.replaceResolvedInheritanceParent(decl, parent, resolved);
        }
        if (
          resolved.kind === "BasicType" &&
          resolved.resolvedDeclaration &&
          resolved.resolvedDeclaration.kind === "StructDecl"
        ) {
          hasStructParent = true;
          break;
        }
      }

      if (!hasStructParent && decl.name !== "Type") {
        // Only add Type as parent if the struct has methods
        // This avoids adding vtable pointer overhead to POD structs
        const hasMethods = decl.members.some((m) => m.kind === "FunctionDecl");

        if (hasMethods) {
          // Add Type as parent
          const root = this.globalScope.resolve("Type");
          if (root?.kind === "Struct") {
            decl.inheritanceList.push({
              kind: "BasicType",
              name: "Type",
              genericArgs: [],
              pointerDepth: 0,
              arrayDimensions: [],
              location: decl.location,
              resolvedDeclaration: root.declaration as AST.StructDecl,
            });
          }
        }
      }
    }

    let explicitStructParentCount = 0;
    for (let i = 0; i < decl.inheritanceList.length; i++) {
      const parentType = decl.inheritanceList[i]!;
      const resolvedParent = this.resolveType(parentType);

      // Update inheritance list with resolved type to ensure resolvedDeclaration is available
      if (resolvedParent.kind === "BasicType") {
        decl.inheritanceList[i] = resolvedParent as AST.BasicTypeNode;
      }

      // Member lookup, layout, and subtyping treat the first inheritance entry
      // as the parent struct, so a parent struct must be unique and first.
      // The implicit root `Type` is exempt because it is injected after specs.
      if (
        resolvedParent.kind === "BasicType" &&
        resolvedParent.name !== "Type" &&
        resolvedParent.resolvedDeclaration?.kind === "StructDecl"
      ) {
        explicitStructParentCount++;
        if (explicitStructParentCount > 1) {
          throw new CompilerError(
            `Struct '${decl.name}' cannot inherit from more than one struct`,
            "A struct may inherit from one parent struct and implement any number of specs.",
            parentType.location || decl.location,
          );
        }
        if (i !== 0) {
          throw new CompilerError(
            `Parent struct '${resolvedParent.name}' must be listed first in the inheritance list of '${decl.name}'`,
            "List the parent struct before any specs, for example: struct Circle : Shape, Drawable { ... }",
            parentType.location || decl.location,
          );
        }
      }

      if (
        resolvedParent.kind === "BasicType" &&
        resolvedParent.resolvedDeclaration &&
        resolvedParent.resolvedDeclaration.kind === "SpecDecl"
      ) {
        this.checkSpecImplementation(
          decl,
          resolvedParent.resolvedDeclaration as AST.SpecDecl,
          resolvedParent as AST.BasicTypeNode,
        );
      }
    }

    // Check member methods and fields
    for (const member of decl.members) {
      if (member.kind === "StructField") {
        this.ensureKnownType(member.type);
        const fieldType = this.resolveType(member.type);
        // Preserve all field types in their declaration context, including
        // generic containers and private aliases used by imported structs.
        member.resolvedType = fieldType;
        if (
          fieldType.kind === "BasicType" &&
          fieldType.name === "void" &&
          fieldType.pointerDepth === 0
        ) {
          this.addError(
            new CompilerError(
              `Struct field '${member.name}' cannot be void.`,
              "Struct fields cannot have type 'void'. Use '*void' for void pointers.",
              member.location,
              VOID_TYPE_INVALID_CODE,
            ),
          );
        }

        // Check for recursive struct definition without pointer
        if (
          fieldType.kind === "BasicType" &&
          namesDeclaration(fieldType, decl) &&
          fieldType.pointerDepth === 0 &&
          fieldType.arrayDimensions.length === 0
        ) {
          this.addError(
            new CompilerError(
              `Recursive struct '${decl.name}' contains field '${member.name}' of type '${decl.name}' without pointer`,
              "Recursive structs must use pointers for self-reference (e.g., *Node instead of Node) to have finite size.",
              member.location,
            ),
          );
        }
      } else if (member.kind === "FunctionDecl") {
        // Set resolvedType for struct methods so CodeGenerator can use it
        const functionType: AST.FunctionTypeNode = {
          kind: "FunctionType",
          returnType: this.resolveType(member.returnType),
          paramTypes: member.params.map((p) => this.resolveType(p.type)),
          location: member.location,
          declaration: member,
        };
        member.resolvedType = functionType;
        this.checkMethodReceiver(decl, member);
        this.checkMethodOverrideSignature(decl, member);

        // Validate destructor signature
        if (member.name === "destroy") {
          // Check if first parameter (this) is a pointer
          if (member.params.length > 0) {
            const thisParam = member.params[0]!;
            const thisType = this.resolveType(thisParam.type);
            if (thisType.kind === "BasicType" && thisType.pointerDepth === 0) {
              this.addError(
                new CompilerError(
                  `Destructor 'destroy' must take a pointer receiver, not a value`,
                  `Change parameter type from '${thisParam.name}: ${decl.name}' to '${thisParam.name}: *${decl.name}'`,
                  thisParam.location,
                ),
              );
            }
          }
        }

        this.checkFunctionBody(member, decl);
      }
    }

    this.currentScope = this.currentScope.exitScope();
  }

  // ========== Enum Body Checking ==========

  private checkEnumBody(decl: AST.EnumDecl): void {
    const previousScope = this.currentScope;
    try {
      this.checkEnumBodyInScope(decl);
    } finally {
      this.currentScope = previousScope;
    }
  }

  private checkEnumBodyInScope(decl: AST.EnumDecl): void {
    this.currentScope = this.currentScope.enterScope();

    // Check for empty enum
    if (decl.variants.length === 0) {
      this.addError(
        new CompilerError(
          `Enum '${decl.name}' must have at least one variant`,
          "Empty enums are not allowed. Add at least one variant to the enum.",
          decl.location,
        ),
      );
    }

    // Check for duplicate variants
    const variantNames = new Set<string>();
    let hasVariantPayload = false;
    for (const variant of decl.variants) {
      if (variantNames.has(variant.name)) {
        this.addError(
          new CompilerError(
            `Duplicate enum variant '${variant.name}' in enum '${decl.name}'`,
            "Enum variants must be unique.",
            variant.location,
            SYMBOL_ALREADY_DEFINED_CODE,
          ),
        );
      }
      variantNames.add(variant.name);
      if (variant.dataType) hasVariantPayload = true;
    }

    // Check for infinite size cycles in enum variants
    if (hasVariantPayload) {
      this.detectValueCycle(decl);
      this.checkEnumPayloadOwnership(decl, new Map(), decl.location);
    }

    // Check for duplicate generic parameter names
    const genericParamNames = new Set<string>();
    for (const gp of decl.genericParams) {
      if (genericParamNames.has(gp.name)) {
        this.addError(
          new CompilerError(
            `Duplicate generic type parameter '${gp.name}'`,
            `The generic type parameter '${gp.name}' is declared multiple times in enum '${decl.name}'.`,
            gp.location || decl.location,
            SYMBOL_ALREADY_DEFINED_CODE,
          ),
        );
      }
      genericParamNames.add(gp.name);
    }

    // Add generic params
    for (const gp of decl.genericParams) {
      this.defineSymbol(
        gp.name,
        "TypeAlias",
        {
          kind: "BasicType",
          name: gp.name,
          genericArgs: [],
          pointerDepth: 0,
          arrayDimensions: [],
          location: decl.location,
        },
        {
          kind: "GenericParam",
          location: decl.location,
          ...gp,
        } as AST.ASTNode,
      );
    }
    this.checkGenericConstraints(decl.genericParams, decl.location);

    // Validate variants
    for (const variant of decl.variants) {
      if (variant.dataType) {
        if (variant.dataType.kind === "EnumVariantTuple") {
          for (const type of variant.dataType.types) {
            this.ensureKnownType(type);
            this.resolveType(type);
          }
        } else if (variant.dataType.kind === "EnumVariantStruct") {
          for (const field of variant.dataType.fields) {
            this.ensureKnownType(field.type);
            this.resolveType(field.type);
          }
        }
      }
    }

    // Check member methods
    if (decl.methods) {
      for (const method of decl.methods) {
        // Set resolvedType for enum methods so CodeGenerator can use it
        const functionType: AST.FunctionTypeNode = {
          kind: "FunctionType",
          returnType: this.resolveType(method.returnType),
          paramTypes: method.params.map((p) => this.resolveType(p.type)),
          location: method.location,
          declaration: method,
        };
        method.resolvedType = functionType;

        this.checkFunctionBody(method, decl);
      }
    }

    this.currentScope = this.currentScope.exitScope();
  }

  // ========== Spec Body Checking ==========

  private checkSpecBody(decl: AST.SpecDecl): void {
    // `spec A : B` and `spec B : A` would each require the other's methods.
    // Naming itself directly is reported where parents are resolved.
    const pending = decl.extends.filter(
      (parent) =>
        parent.kind !== "BasicType" ||
        this.typeSymbol(parent)?.declaration !== decl,
    );
    const seen = new Set<AST.SpecDecl>();
    while (pending.length > 0) {
      const parent = pending.pop()!;
      if (parent.kind !== "BasicType") continue;
      const parentDecl =
        parent.resolvedDeclaration ?? this.typeSymbol(parent)?.declaration;
      if (
        parentDecl?.kind !== "SpecDecl" ||
        seen.has(parentDecl as AST.SpecDecl)
      )
        continue;
      if (parentDecl === decl) {
        throw new CompilerError(
          `Spec '${decl.name}' cannot extend itself`,
          "Remove the cycle from the specs' extends lists.",
          decl.location,
          TYPE_RECURSION_CYCLE_CODE,
        );
      }
      seen.add(parentDecl as AST.SpecDecl);
      pending.push(...(parentDecl as AST.SpecDecl).extends);
    }

    this.checkGenericConstraints(decl.genericParams, decl.location);

    // Spec dispatch (vtable slots, thunks, conformance) is keyed by method
    // name, so overloads would silently share or collide (BUG-470).
    const seenMethods = new Set<string>();
    for (const method of decl.methods) {
      if (seenMethods.has(method.name)) {
        throw new CompilerError(
          `Duplicate method '${method.name}' in spec '${decl.name}'`,
          "Spec methods cannot be overloaded; give each method a distinct name.",
          method.location,
          SYMBOL_ALREADY_DEFINED_CODE,
        );
      }
      seenMethods.add(method.name);
    }
    for (const method of decl.methods) {
      const variadic = method.params.find((param) => param.isVariadic);
      if (variadic) {
        throw new CompilerError(
          `Method '${method.name}' cannot have a native variadic parameter`,
          "Native variadics (`...T`) are supported on free functions only. Take a slice (`xs: T[]`) or a pointer and count instead.",
          variadic.location,
          VARIADIC_METHOD_UNSUPPORTED_CODE,
        );
      }
    }
    // Validate inheritance list
    if (decl.extends) {
      for (const parentType of decl.extends) {
        if (
          parentType.kind !== "BasicType" ||
          parentType.pointerDepth !== 0 ||
          parentType.arrayDimensions.length > 0
        ) {
          throw new CompilerError(
            "Spec inheritance requires a named spec type",
            "Use a named spec without tuple, callable, pointer or array wrappers.",
            parentType.location || decl.location,
          );
        }
        // Check for self-extension
        if (this.typeSymbol(parentType)?.declaration === decl) {
          throw new CompilerError(
            `Spec '${decl.name}' cannot extend itself`,
            "Self-extension is not allowed. Remove the extension or use a different spec.",
            parentType.location || decl.location,
          );
        }

        if (parentType.kind === "BasicType") {
          const symbol = this.typeSymbol(parentType);
          if (!symbol) {
            throw new CompilerError(
              `Undefined spec '${parentType.name}' in inheritance list`,
              "Ensure the spec is defined.",
              parentType.location,
            );
          }
          if (symbol.kind !== "Spec") {
            throw new CompilerError(
              `Type '${parentType.name}' is not a spec`,
              "Only specs can be inherited by other specs.",
              parentType.location,
            );
          }
        }
        // Don't check constraints - generic params like T aren't in scope yet
        const resolved = this.resolveType(parentType, false);
        // Recorded in place: a module that uses the spec may not see its
        // parents, or the types they are applied to.
        if (resolved.kind === "BasicType") Object.assign(parentType, resolved);
      }
    }

    this.validateSpecTypes(decl);

    // BUG-129: Check for duplicate method signatures
    const methodSignatures =
      decl.methods.length > 1 ? new Set<string>() : undefined;
    for (const method of decl.methods) {
      if (methodSignatures) {
        // Build a signature string: name + param types
        // Use safe type stringification
        let paramSig: string;
        try {
          paramSig = method.params
            .map((p) => (p.type ? this.typeToString(p.type) : "unknown"))
            .join(",");
        } catch {
          paramSig = method.params
            .map((p) =>
              p.type?.kind === "BasicType" ? (p.type as any).name : "unknown",
            )
            .join(",");
        }
        const signature = `${method.name}(${paramSig})`;

        if (methodSignatures.has(signature)) {
          // Ensure we have a valid location
          const errorLocation = (method.location?.file
            ? method.location
            : decl.location) || {
            file: this.currentModulePath,
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 1,
          };
          throw new CompilerError(
            `Duplicate method '${method.name}' in spec '${decl.name}'`,
            "Spec methods must have unique signatures. Remove the duplicate method definition.",
            errorLocation,
          );
        }
        methodSignatures.add(signature);
      }

      // Resolve types but don't check constraints (generic params like T aren't in scope)
      for (const param of method.params) {
        this.resolveType(param.type, false);
      }
      if (method.returnType) {
        this.resolveType(method.returnType, false);
      }
    }
  }

  private validateSpecTypes(decl: AST.SpecDecl): void {
    const defineParameters = (parameters: AST.GenericParam[]): void => {
      const parameterNames =
        parameters.length > 1 ? new Set<string>() : undefined;
      for (const parameter of parameters) {
        if (parameterNames?.has(parameter.name)) {
          throw new CompilerError(
            `Duplicate generic type parameter '${parameter.name}'`,
            "Each spec or method generic parameter list must contain unique names.",
            parameter.location || decl.location,
            SYMBOL_ALREADY_DEFINED_CODE,
          );
        }
        parameterNames?.add(parameter.name);
        this.defineSymbol(
          parameter.name,
          "TypeAlias",
          {
            kind: "BasicType",
            name: parameter.name,
            genericArgs: [],
            pointerDepth: 0,
            arrayDimensions: [],
            location: parameter.location || decl.location,
          },
          {
            kind: "GenericParam",
            location: decl.location,
            ...parameter,
          } as AST.ASTNode,
        );
      }
    };

    const declarationScope = this.currentScope;
    try {
      if (decl.genericParams.length > 0) {
        this.currentScope = this.currentScope.enterScope();
        defineParameters(decl.genericParams);
      }
      for (const parent of decl.extends) {
        if (parent.kind === "BasicType") {
          for (const argument of parent.genericArgs)
            this.ensureKnownType(argument);
        }
      }
      for (const method of decl.methods) {
        const specScope = this.currentScope;
        try {
          if (method.genericParams.length > 0) {
            this.currentScope = this.currentScope.enterScope();
            defineParameters(method.genericParams);
          }
          for (const parameter of method.params) {
            this.ensureKnownType(parameter.type);
          }
          if (method.returnType) this.ensureKnownType(method.returnType);
        } finally {
          this.currentScope = specScope;
        }
      }
    } finally {
      this.currentScope = declarationScope;
    }
  }

  // ========== Type Alias Checking ==========

  private checkTypeAlias(decl: AST.TypeAliasDecl): void {
    this.ensureNotBuiltinTypeRedefinition(decl.name, decl.location);

    // `type A = B; type B = A;` names no type. Hoisting resolves `A` before
    // `B` exists, so the chain of plain renames is followed here.
    const chain = [decl.name];
    let target: AST.TypeNode = decl.type;
    while (
      target.kind === "BasicType" &&
      target.pointerDepth === 0 &&
      target.arrayDimensions.length === 0 &&
      target.genericArgs.length === 0
    ) {
      const next = this.currentScope.resolve(target.name)?.declaration;
      if (next?.kind !== "TypeAlias") break;
      const alias = next as AST.TypeAliasDecl;
      if (alias.name === decl.name) {
        throw new CompilerError(
          `Recursive type alias '${decl.name}' detected`,
          `Cycle: ${[...chain, decl.name].join(" -> ")}. Type aliases cannot reference themselves directly or indirectly without a pointer indirection.`,
          decl.location,
          TYPE_RECURSION_CYCLE_CODE,
        );
      }
      if (chain.includes(alias.name)) break;
      chain.push(alias.name);
      target = alias.type;
    }

    const previousScope = this.currentScope;
    try {
      if (decl.genericParams.length > 0) {
        this.currentScope = this.currentScope.enterScope();
        const parameterNames =
          decl.genericParams.length > 1 ? new Set<string>() : undefined;
        for (const parameter of decl.genericParams) {
          if (parameterNames?.has(parameter.name)) {
            throw new CompilerError(
              `Duplicate generic type parameter '${parameter.name}'`,
              `The generic type parameter '${parameter.name}' is declared multiple times in type alias '${decl.name}'.`,
              parameter.location || decl.location,
              SYMBOL_ALREADY_DEFINED_CODE,
            );
          }
          parameterNames?.add(parameter.name);
          this.defineSymbol(
            parameter.name,
            "TypeAlias",
            {
              kind: "BasicType",
              name: parameter.name,
              genericArgs: [],
              pointerDepth: 0,
              arrayDimensions: [],
              location: parameter.location || decl.location,
            },
            {
              kind: "GenericParam",
              location: decl.location,
              ...parameter,
            } as AST.ASTNode,
          );
        }
        this.checkGenericConstraints(decl.genericParams, decl.location);
      }
      this.ensureKnownType(decl.type);
    } finally {
      this.currentScope = previousScope;
    }

    const resolved = this.resolveType(decl.type);
    if (!this.currentScope.getInCurrentScope(decl.name)) {
      this.defineSymbol(decl.name, "TypeAlias", resolved, decl);
    }
    const symbol = this.currentScope.getInCurrentScope(decl.name);
    if (symbol?.declaration === decl) recordAliasSymbol(decl, symbol);
  }

  // ========== Import Handling ==========

  private checkImport(stmt: AST.ImportStmt): void {
    this.importHandler.checkImport(stmt);
  }

  // ========== Complex Expression Checkers ==========
  // These need to remain in the main class due to complexity

  public checkIsMutable(expr: AST.Expression): void {
    if (isTemporaryArrayElement(expr, (type) => this.resolveType(type))) {
      throw new CompilerError(
        "Cannot assign to an element of a temporary array",
        "Store the array in a local variable before modifying its elements.",
        expr.location,
        ASSIGNMENT_TARGET_INVALID_CODE,
      );
    }
    if (expr.kind === "Group") {
      this.checkIsMutable(expr.expression);
      return;
    }
    if (
      (expr.kind === "Identifier" || expr.kind === "Member") &&
      expr.resolvedDeclaration?.kind === "VariableDecl" &&
      expr.resolvedDeclaration.isConst
    ) {
      throw new CompilerError(
        `Cannot assign to constant '${expr.kind === "Identifier" ? expr.name : expr.property}'`,
        "Constants cannot be modified.",
        expr.location,
        ASSIGNMENT_TARGET_CONSTANT_CODE,
      );
    }
    if (expr.kind === "Identifier") {
      if (
        expr.resolvedType?.kind === "BasicType" &&
        expr.resolvedType.isConst !== true
      ) {
        return;
      }
      const id = expr as AST.IdentifierExpr;
      const symbol = this.currentScope.resolve(id.name);
      if (symbol && symbol.isConst) {
        throw new CompilerError(
          `Cannot assign to constant '${id.name}'`,
          "Constants cannot be modified.",
          expr.location,
          ASSIGNMENT_TARGET_CONSTANT_CODE,
        );
      }
    } else if (expr.kind === "Member") {
      const member = expr as AST.MemberExpr;
      const objType = this.checkExpression(member.object);
      if (objType && (objType as AST.BasicTypeNode).pointerDepth > 0) {
        return;
      }
      this.checkIsMutable(member.object);
    } else if (expr.kind === "Index") {
      const index = expr as AST.IndexExpr;
      const objType = this.checkExpression(index.object);
      if (objType && (objType as AST.BasicTypeNode).pointerDepth > 0) {
        return;
      }
      if (
        objType &&
        isSliceTypeNode(objType) &&
        isTemporaryArrayElement(index.object, (type) =>
          this.resolveType(type),
        ) &&
        !isConstantArrayStorage(index.object, (type) => this.resolveType(type))
      ) {
        // Modifying borrowed elements reads the temporary slice descriptor;
        // it does not modify the temporary array that contained it.
        return;
      }
      this.checkIsMutable(index.object);
    } else if (expr.kind === "TupleLiteral") {
      const tuple = expr as AST.TupleLiteralExpr;
      for (const elem of tuple.elements) {
        this.checkIsMutable(elem);
      }
    } else if (expr.kind === "Assignment") {
      // For assignment chaining, check the final assignee
      const assignment = expr as AST.AssignmentExpr;
      this.checkIsMutable(assignment.assignee);
    }
  }

  /** `p += n` and `p -= n` step a pointer by an integer number of elements. */
  private checkPointerCompoundAssignment(
    expr: AST.AssignmentExpr,
    targetType: AST.BasicTypeNode,
    valueType: AST.TypeNode,
  ): void {
    const op = expr.operator.type;
    if (op !== TokenType.PlusEqual && op !== TokenType.MinusEqual) {
      throw new CompilerError(
        `Operator '${expr.operator.lexeme}' is not supported on pointers`,
        "Only '+=' and '-=' with an integer offset apply to pointers.",
        expr.location,
        ARITHMETIC_OPERAND_TYPE_MISMATCH_CODE,
      );
    }
    if (targetType.name === "void" && targetType.pointerDepth === 1) {
      throw new CompilerError(
        "Cannot perform pointer arithmetic on void pointer",
        "Void pointers have no size, so pointer arithmetic is undefined. Cast to a sized pointer type first (e.g., *u8).",
        expr.location,
        POINTER_ARITHMETIC_VOID_CODE,
      );
    }
    if (!TypeUtils.isIntegerType(valueType)) {
      throw new CompilerError(
        `Pointer offset must be an integer, got ${this.formatDiagnosticType(valueType)}`,
        "Use an integer number of elements to step the pointer.",
        expr.value.location,
        ARITHMETIC_OPERAND_TYPE_MISMATCH_CODE,
      );
    }
  }

  /** Validate assignment targets and select the setter invoked by an index store. */
  private checkAssignment(expr: AST.AssignmentExpr): AST.TypeNode | undefined {
    // A parenthesized target is the same lvalue (`(*p) = 1`, `(v) += 2`), as
    // for `(*p)++`. Unwrap it here so code generation sees the plain target.
    while (expr.assignee.kind === "Group") {
      expr.assignee = (expr.assignee as AST.GroupExpr).expression;
    }
    // Check if assignee is an l-value
    if (
      expr.assignee.kind !== "Identifier" &&
      expr.assignee.kind !== "Member" &&
      expr.assignee.kind !== "Index" &&
      expr.assignee.kind !== "TupleLiteral" &&
      (expr.assignee.kind !== "Unary" ||
        (expr.assignee as AST.UnaryExpr).operator.type !== TokenType.Star)
    ) {
      throw new CompilerError(
        "Invalid assignment target",
        "Left-hand side of assignment must be a variable, member, array element, pointer dereference, or tuple destructuring.",
        expr.assignee.location,
        ASSIGNMENT_TARGET_INVALID_CODE,
      );
    }

    // For tuple destructuring, verify all elements are l-values
    if (expr.assignee.kind === "TupleLiteral") {
      const tupleLit = expr.assignee as AST.TupleLiteralExpr;
      tupleLit.elements = tupleLit.elements.map((target) => {
        let elem = target;
        while (elem.kind === "Group") {
          elem = (elem as AST.GroupExpr).expression;
        }
        return elem;
      });
      for (const elem of tupleLit.elements) {
        if (
          elem.kind !== "Identifier" &&
          elem.kind !== "Member" &&
          elem.kind !== "Index" &&
          (elem.kind !== "Unary" ||
            (elem as AST.UnaryExpr).operator.type !== TokenType.Star)
        ) {
          throw new CompilerError(
            "Invalid assignment target in tuple destructuring",
            "Tuple elements in assignment must be valid l-values (variable, member, array element, or pointer dereference).",
            elem.location,
            TUPLE_DESTRUCTURE_TARGET_INVALID_CODE,
          );
        }
      }
    }

    // A simple indexed store invokes only its setter, so validate getter-call
    // argument rules only for actual reads, including reads nested in the target.
    const targetType = this.checkExpression(
      expr.assignee,
      expr.assignee.kind === "Index" && expr.operator.type === TokenType.Equal,
    );

    for (const target of expr.assignee.kind === "TupleLiteral"
      ? (expr.assignee as AST.TupleLiteralExpr).elements
      : [expr.assignee]) {
      this.rejectTemporaryAssignmentTarget(target);
    }

    // Check const correctness
    this.checkIsMutable(expr.assignee);

    if (targetType && expr.operator.type === TokenType.Equal)
      this.noteValueTarget(expr.value, targetType);
    const initialValueType = this.checkExpression(expr.value);
    const valueType =
      targetType && expr.operator.type === TokenType.Equal
        ? (this.contextualizeArrayLiteral(expr.value, targetType) ??
          initialValueType)
        : initialValueType;
    this.rejectOwningCopy(
      expr.value,
      valueType,
      "on the right of an assignment",
      expr.value.location,
      // Replacement cleanup is unavailable for owning assignments, even when
      // the RHS is a fresh call, conditional, match or aggregate value.
      false,
    );

    if (targetType && valueType) {
      if (expr.operator.type === TokenType.Equal) {
        this.checkIntegerConstantRange(expr.value, targetType);
      }
      const isBitwiseCompound =
        expr.operator.type === TokenType.AmpersandEqual ||
        expr.operator.type === TokenType.PipeEqual ||
        expr.operator.type === TokenType.CaretEqual;
      if (
        isBitwiseCompound &&
        (!TypeUtils.isIntegerType(targetType) ||
          !TypeUtils.isIntegerType(valueType))
      ) {
        throw new CompilerError(
          "Bitwise operators require integer operands",
          "Ensure both operands are integers.",
          expr.location,
          BITWISE_OPERAND_TYPE_MISMATCH_CODE,
        );
      }
      // `a %= b` is `a = a % b`, which needs integers like `%` does.
      if (
        expr.operator.type === TokenType.PercentEqual &&
        [targetType, valueType].some((type) => {
          const resolved = this.resolveType(type);
          return (
            TypeUtils.isNumericType(resolved) &&
            !TypeUtils.isIntegerType(resolved)
          );
        })
      ) {
        throw new CompilerError(
          `Modulo operator requires integer operands, got ${this.formatDiagnosticType(
            targetType,
          )} and ${this.formatDiagnosticType(valueType)}`,
          "Ensure both operands are integers.",
          expr.location,
          MODULO_OPERAND_TYPE_MISMATCH_CODE,
        );
      }
      if (
        expr.operator.type !== TokenType.Equal &&
        targetType.kind === "BasicType" &&
        targetType.pointerDepth > 0 &&
        targetType.arrayDimensions.length === 0
      ) {
        this.checkPointerCompoundAssignment(expr, targetType, valueType);
      } else {
        let compatible = this.areTypesCompatible(targetType, valueType);
        if (!compatible) {
          const val = this.getIntegerConstantValue(expr.value);
          if (val !== undefined) {
            compatible = this.isIntegerTypeCompatible(val, targetType);
          }
        }

        if (!compatible) {
          const [from, to] = formatDiagnosticTypePair(valueType, targetType);
          throw new CompilerError(
            `Type mismatch in assignment: cannot assign ${from} to ${to}`,
            "The assigned value is not compatible with the target variable's type.",
            expr.location,
            ASSIGNMENT_TYPE_MISMATCH_CODE,
          );
        }
      }
    }
    if (
      targetType &&
      valueType &&
      expr.assignee.kind === "Index" &&
      expr.assignee.operatorOverload
    ) {
      const index = expr.assignee;
      if (expr.operator.type !== TokenType.Equal) {
        throw new CompilerError(
          "Compound assignment through overloaded indexing is not supported",
          "Use a simple indexed assignment to invoke __set__.",
          expr.location,
          ASSIGNMENT_TARGET_INVALID_CODE,
        );
      }
      const objectType = index.object.resolvedType!;
      const rejections: { constantAddress?: boolean } = {};
      const selected = this.resolveOperator(
        objectType,
        "__set__",
        [index.index.resolvedType!, valueType],
        rejections,
      );
      const setter = selected?.declaration;
      if (!setter || setter.params.some((parameter) => parameter.isVariadic)) {
        rejectConstantOperatorAddress(rejections, expr.location);
        throw new CompilerError(
          "No compatible __set__ index setter",
          "Define an instance __set__ method accepting this index and assigned value.",
          expr.location,
          CALL_ARGUMENT_TYPE_MISMATCH_CODE,
        );
      }
      const methodType = selected!.signature;
      const result = methodType.returnType;
      const returnsVoid =
        result.kind === "BasicType" &&
        result.name === "void" &&
        result.pointerDepth === 0 &&
        result.arrayDimensions.length === 0;
      for (const [argument, expected] of [
        [index.index, methodType.paramTypes[1]!],
        [expr.value, methodType.paramTypes[2]!],
      ] as const) {
        const actual = this.resolveType(argument.resolvedType!);
        const conversion = lowerImplicitConversion(expected, actual);
        const takesAddress =
          expected.kind === "BasicType" &&
          actual.kind === "BasicType" &&
          expected.pointerDepth === actual.pointerDepth + 1 &&
          this.areTypesExactMatch(
            { ...expected, pointerDepth: expected.pointerDepth - 1 },
            actual,
          );
        if (
          (takesAddress ||
            conversion.kind === "array-to-slice" ||
            conversion.kind === "array-to-pointer") &&
          isConstantArrayStorage(argument, (type) => this.resolveType(type))
        ) {
          throw new CompilerError(
            "Cannot borrow constant storage for an index setter argument",
            "Pass mutable storage or use a setter accepting a value.",
            argument.location,
            ADDRESS_OF_CONSTANT_CODE,
          );
        }
      }
      this.rejectOwningCopy(
        index.index,
        methodType.paramTypes[1],
        "into an index setter argument",
        index.index.location,
      );
      this.checkIntegerConstantRange(index.index, methodType.paramTypes[1]!);
      this.checkIntegerConstantRange(expr.value, methodType.paramTypes[2]!);
      const receiver = methodType.paramTypes[0]!;
      if (receiver.kind !== "BasicType" || receiver.pointerDepth === 0) {
        this.rejectOwningCopy(
          index.object,
          objectType,
          "into an index setter value receiver",
          index.object.location,
        );
      }
      index.operatorOverload = {
        methodName: "__set__",
        methodDeclaration: setter,
        targetType: objectType,
        methodType,
      };
      return returnsVoid ? targetType : result;
    }
    return targetType;
  }

  private checkEnumStructVariant(
    expr: AST.EnumStructVariantExpr,
  ): AST.TypeNode | undefined {
    // A module-qualified name such as shapes.Shape resolves through the
    // module's scope.
    const symbol = expr.enumName.includes(".")
      ? resolveQualifiedTypeSymbol(this.currentScope, expr.enumName)
      : this.currentScope.resolve(expr.enumName);

    // Handle namespace.Struct { ... } pattern (e.g., Lib.Point { x: 10, y: 20 })
    if (symbol && symbol.kind === "Module" && symbol.moduleScope) {
      const structSymbol = symbol.moduleScope.resolve(expr.variantName);
      if (
        structSymbol &&
        (structSymbol.kind === "Struct" ||
          resolveAliasedAggregate.call(this, structSymbol)?.declaration.kind ===
            "StructDecl")
      ) {
        // This is a namespaced struct literal, not an enum variant
        // Transform the AST node in place from EnumStructVariant to StructLiteral
        const structLiteralExpr = expr as unknown as AST.StructLiteralExpr;
        structLiteralExpr.kind = "StructLiteral";
        structLiteralExpr.structName = `${expr.enumName}.${expr.variantName}`;
        // fields and location are already set

        return ExprChecker.checkStructLiteral.call(this, structLiteralExpr);
      }
    }

    let aliased = symbol && resolveAliasedAggregate.call(this, symbol);
    if (expr.genericArgs) {
      // `Result<int, string>.Err { ... }`, also for a generic alias.
      const written: AST.BasicTypeNode = {
        kind: "BasicType",
        name: expr.enumName,
        genericArgs: expr.genericArgs,
        pointerDepth: 0,
        arrayDimensions: [],
        location: expr.location,
      };
      this.ensureKnownType(written);
      const type = this.resolveType(written);
      if (
        type.kind === "BasicType" &&
        type.resolvedDeclaration?.kind === "EnumDecl"
      )
        aliased = {
          type,
          declaration: type.resolvedDeclaration as AST.EnumDecl,
        };
    }
    const enumDecl =
      aliased?.declaration ??
      (symbol?.kind === "Enum"
        ? (symbol.declaration as AST.EnumDecl)
        : symbol &&
          (aliasMetaType.call(this, symbol, expr.location)?.type
            .resolvedDeclaration as AST.EnumDecl | undefined));
    if (enumDecl?.kind !== "EnumDecl") {
      if (symbol?.kind === "Module")
        throw new CompilerError(
          `Unknown struct '${expr.enumName}.${expr.variantName}'`,
          "Ensure the module exports the struct.",
          expr.location,
          STRUCT_LITERAL_UNKNOWN_STRUCT_CODE,
        );
      throw new CompilerError(
        `Unknown enum '${expr.enumName}'`,
        "Ensure the enum is defined.",
        expr.location,
      );
    }
    const variant = enumDecl.variants.find((v) => v.name === expr.variantName);

    if (!variant) {
      throw new CompilerError(
        `Unknown variant '${expr.variantName}' in enum '${expr.enumName}'`,
        "Check the enum definition.",
        expr.location,
      );
    }

    if (!variant.dataType || variant.dataType.kind !== "EnumVariantStruct") {
      throw new CompilerError(
        `Variant '${expr.variantName}' is not a struct variant`,
        "Use tuple syntax for tuple variants.",
        expr.location,
      );
    }

    // Store variant info for code generation
    expr.enumVariantInfo = {
      enumDecl,
      variant,
      variantIndex: enumDecl.variants.indexOf(variant),
      genericArgs: [],
    };

    const typeMap = new Map<string, AST.TypeNode>();
    aliased?.type.genericArgs.forEach((argument, index) =>
      typeMap.set(enumDecl.genericParams[index]!.name, argument),
    );
    if (typeMap.size === 0)
      this.enumTargetArguments(expr, enumDecl)?.forEach((argument, index) =>
        typeMap.set(enumDecl.genericParams[index]!.name, argument),
      );
    const contextual = typeMap.size === enumDecl.genericParams.length;

    // Validate fields
    const expectedFields = new Map(
      variant.dataType.fields.map((f) => [f.name, f.type]),
    );
    const checkedFields: {
      field: { name: string; value: AST.Expression };
      expectedType: AST.TypeNode;
      valueType: AST.TypeNode | undefined;
    }[] = [];
    for (const field of expr.fields) {
      if (!expectedFields.has(field.name)) {
        throw new CompilerError(
          `Unknown field '${field.name}' in variant '${expr.variantName}'`,
          "Check the variant definition.",
          field.value.location,
          ENUM_VARIANT_FIELD_UNKNOWN_CODE,
        );
      }

      const expectedType = expectedFields.get(field.name)!;
      if (contextual)
        this.noteValueTarget(
          field.value,
          this.substituteType(expectedType, typeMap),
        );
      const valueType = this.checkExpression(field.value);
      if (valueType && enumDecl.genericParams.length > 0) {
        inferEnumGenericArgsFromType(
          expectedType,
          valueType,
          enumDecl.genericParams,
          typeMap,
        );
      }
      checkedFields.push({ field, expectedType, valueType });
    }

    const known = typeMap.size === enumDecl.genericParams.length;
    this.noteEnumArguments(expr, enumDecl, known);
    const genericArgs = known
      ? enumDecl.genericParams.map((param) => typeMap.get(param.name)!)
      : [];
    expr.enumVariantInfo.genericArgs = genericArgs;

    for (const {
      field,
      expectedType: rawExpectedType,
      valueType,
    } of checkedFields) {
      let expectedType = rawExpectedType;
      if (typeMap.size > 0) {
        expectedType = this.substituteType(expectedType, typeMap);
      }
      const resolvedExpectedType = this.resolveType(expectedType);
      if (valueType)
        this.checkIntegerConstantRange(field.value, resolvedExpectedType);
      if (
        valueType &&
        !this.areTypesCompatible(resolvedExpectedType, valueType)
      ) {
        throw new CompilerError(
          `Type mismatch for field '${field.name}': expected ${this.formatDiagnosticType(
            expectedType,
          )}, got ${this.formatDiagnosticType(valueType)}`,
          "Field value must match the declared type.",
          field.value.location,
          ENUM_VARIANT_FIELD_TYPE_MISMATCH_CODE,
        );
      }
    }

    if (aliased)
      return { ...aliased.type, genericArgs, location: expr.location };
    return nominalType(enumDecl, genericArgs, expr.location);
  }

  private checkGenericInstantiation(
    expr: AST.GenericInstantiationExpr,
  ): AST.TypeNode | undefined {
    this.instantiatedGenericReferences.add(expr.base);
    const baseType = this.checkExpression(expr.base);
    if (!baseType) return undefined;
    for (const argument of expr.genericArgs) this.ensureKnownType(argument);

    if (baseType.kind === "MetaType") {
      const innerType = baseType.type as AST.BasicTypeNode;
      const { genericAlias } = baseType as { genericAlias?: Symbol };
      if (genericAlias) {
        const aggregate = resolveAliasedAggregate.call(
          this,
          genericAlias,
          expr.genericArgs,
          expr.location,
        );
        if (aggregate)
          return {
            kind: "MetaType",
            type: { ...aggregate.type, location: expr.location },
            location: expr.location,
          };
      }
      // Return MetaType with genericArgs applied
      return {
        kind: "MetaType",
        type: this.resolveType({
          ...innerType,
          genericArgs: expr.genericArgs,
          // Validate this instantiation rather than reusing a raw meta type.
          resolvedType: undefined,
        }),
        location: expr.location,
      };
    }

    // Handle generic lambda instantiation (bound methods)
    if (baseType.kind === "LambdaType" && (baseType as any).declaration) {
      const lambdaType = baseType as AST.LambdaTypeNode;
      const decl = (baseType as any).declaration as AST.FunctionDecl;

      if (
        decl &&
        decl.genericParams &&
        decl.genericParams.length === expr.genericArgs.length
      ) {
        const args = expr.genericArgs.map((arg) => this.resolveType(arg));
        const violation = constraintViolation(
          this,
          decl.genericParams,
          args,
          expr.location,
          lambdaType.methodBinding?.typeArguments,
        );
        if (violation) throw violation;
        const typeMap = new Map(
          decl.genericParams.map((param, i) => [param.name, args[i]!]),
        );

        return applyTypeArguments(this, lambdaType, typeMap);
      }
    }

    // Handle generic function instantiation
    if (baseType.kind === "FunctionType") {
      const funcType = baseType as AST.FunctionTypeNode;
      const named = namedFunction(this, expr.base);
      const candidates = named
        ? [named, ...(named.overloads ?? [])].flatMap((symbol) =>
            symbol.type?.kind === "FunctionType" ? [symbol.type] : [],
          )
        : [funcType, ...(funcType.overloads || [])];
      const validCandidates: AST.FunctionTypeNode[] = [];
      let violation: CompilerError | undefined;

      for (const candidate of candidates) {
        const decl = candidate.declaration as AST.FunctionDecl;
        if (
          decl &&
          decl.genericParams &&
          decl.genericParams.length === expr.genericArgs.length
        ) {
          const args = expr.genericArgs.map((arg) => this.resolveType(arg));
          const broken = constraintViolation(
            this,
            decl.genericParams,
            args,
            expr.location,
            candidate.methodBinding?.typeArguments,
          );
          if (broken) {
            violation ??= broken;
            continue;
          }
          const typeMap = new Map(
            decl.genericParams.map((param, i) => [param.name, args[i]!]),
          );

          validCandidates.push({
            ...applyTypeArguments(this, candidate, typeMap),
            // Remove overloads from the candidate itself to avoid recursion/confusion
            overloads: undefined,
          });
        }
      }

      if (validCandidates.length === 0) {
        if (violation) throw violation;
        // No matching generic overload found
        const anyGeneric = candidates.some((c) => {
          const d = c.declaration as AST.FunctionDecl;
          return d && d.genericParams && d.genericParams.length > 0;
        });

        if (anyGeneric) {
          throw new CompilerError(
            `No overload of '${funcType.declaration?.name || "function"}' accepts ${
              expr.genericArgs.length
            } generic arguments`,
            "Check generic argument count.",
            expr.location,
          );
        } else {
          throw new CompilerError(
            `Type '${funcType.declaration?.name || "function"}' is not generic`,
            "Cannot provide generic arguments to non-generic function.",
            expr.location,
          );
        }
      }

      const wanted = this.functionValueTargets.get(expr);
      const selected =
        validCandidates.length === 1
          ? validCandidates[0]
          : wanted &&
            validCandidates.find((candidate) =>
              matchesFunctionTarget(this, candidate, wanted),
            );
      if (selected) {
        // The generator instantiates the declaration recorded on the name.
        if (named && expr.base.kind !== "GenericInstantiation")
          (expr.base as AST.IdentifierExpr).resolvedDeclaration =
            selected.declaration as AST.FunctionDecl;
        return selected;
      }

      // Multiple matches
      const result = validCandidates[0]!;
      result.overloads = validCandidates;
      return result;
    }

    throw new CompilerError(
      `Cannot apply ${expr.genericArgs.length} generic arguments to '${this.formatDiagnosticType(baseType)}'`,
      "Use a generic type or a function with a matching number of generic parameters.",
      expr.location,
      "BPL_GENERIC_INSTANTIATION_INVALID",
    );
  }

  // ========== Overload Resolution ==========

  public resolveOverload(
    name: string,
    candidates: Symbol[],
    argTypes: (AST.TypeNode | undefined)[],
    genericArgs: AST.TypeNode[],
    location: SourceLocation,
    arguments_?: AST.Expression[],
  ): {
    symbol: Symbol;
    type: AST.FunctionTypeNode;
    declaration: AST.ASTNode;
    genericArgs?: AST.TypeNode[];
  } {
    return this.overloadResolver.resolveOverload(
      name,
      candidates,
      argTypes,
      genericArgs,
      location,
      arguments_,
    );
  }

  // ========== Operator Overload Resolution ==========

  /**
   * The operator method of `targetType` for these operands, with its signature
   * resolved in its defining module and for the type's arguments.
   */
  public resolveOperator(
    targetType: AST.TypeNode,
    methodName: string,
    paramTypes: AST.TypeNode[],
    rejections?: { constantAddress?: boolean },
  ):
    | { declaration: AST.FunctionDecl; signature: AST.FunctionTypeNode }
    | undefined {
    const declarations = new Map<AST.FunctionDecl, AST.FunctionDecl>();
    const selected = this.overloadResolver.findOperatorOverload(
      targetType,
      methodName,
      paramTypes,
      (type, name) => {
        const context = this.resolveMemberWithContext(type, name);
        if (!context) return undefined;
        return {
          ...context,
          members: context.members.map((member) => {
            if (member.kind !== "FunctionDecl") return member;
            const signature = CallChecker.resolveMethodTypesInModuleContext(
              this,
              member,
              context.decl.genericParams,
            );
            const resolved: AST.FunctionDecl = {
              ...member,
              params: member.params.map((parameter, parameterIndex) => ({
                ...parameter,
                type: signature.paramTypes[parameterIndex]!,
              })),
              returnType: signature.returnType,
            };
            declarations.set(resolved, member);
            return resolved;
          }),
        };
      },
      rejections,
    );
    const declaration = selected ? declarations.get(selected) : undefined;
    if (!declaration) return undefined;
    const context = this.resolveMemberWithContext(
      targetType as AST.BasicTypeNode,
      methodName,
    );
    const signature = CallChecker.resolveMethodTypesInModuleContext(
      this,
      declaration,
      context?.decl.genericParams,
    );
    const resolve = (type: AST.TypeNode): AST.TypeNode =>
      this.resolveType(
        context?.genericMap?.size
          ? this.substituteType(type, context.genericMap)
          : type,
        false,
      );
    return {
      declaration,
      signature: {
        kind: "FunctionType",
        paramTypes: signature.paramTypes.map(resolve),
        returnType: resolve(signature.returnType),
        location: declaration.location,
      },
    };
  }

  // ========== Match Pattern Checking ==========

  /**
   * An arm is never selected when one earlier unguarded arm matches every
   * value it matches: `_` or a binding, the same literal, or a tuple whose
   * elements each do so (`(x, y)` before `(0, 0)`).
   */
  private checkNonEnumArmsReachable(expr: AST.MatchExpr): void {
    const literalKey = (pattern: AST.Pattern) =>
      pattern.kind === "PatternLiteral"
        ? `${pattern.value.type}:${String(pattern.value.value)}`
        : undefined;
    const irrefutable = (pattern: AST.Pattern): boolean =>
      pattern.kind === "PatternWildcard" ||
      pattern.kind === "PatternIdentifier" ||
      (pattern.kind === "PatternTuple" && pattern.patterns.every(irrefutable));
    const subsumes = (earlier: AST.Pattern, later: AST.Pattern): boolean => {
      if (irrefutable(earlier)) return true;
      if (earlier.kind === "PatternTuple" && later.kind === "PatternTuple") {
        return (
          earlier.patterns.length === later.patterns.length &&
          earlier.patterns.every((element, index) =>
            subsumes(element, later.patterns[index]!),
          )
        );
      }
      if (earlier.kind === "PatternEnum") {
        return (
          later.kind === "PatternEnum" &&
          earlier.variantName === later.variantName
        );
      }
      if (
        earlier.kind === "PatternEnumTuple" &&
        later.kind === "PatternEnumTuple"
      ) {
        // `Type(v)` arms on an `Any` name the same type however it is
        // written: `int` and `i32`, an import alias and the original
        // (BUG-933).
        if (earlier.heldType && later.heldType) {
          const declaration = (type: AST.TypeNode) =>
            type.kind === "BasicType" ? type.resolvedDeclaration : undefined;
          return (
            this.typeToString(earlier.heldType) ===
              this.typeToString(later.heldType) &&
            declaration(earlier.heldType) === declaration(later.heldType) &&
            earlier.bindings.length === later.bindings.length &&
            earlier.bindings.every((binding, index) =>
              subsumes(binding, later.bindings[index]!),
            )
          );
        }
        return (
          earlier.variantName === later.variantName &&
          earlier.bindings.length === later.bindings.length &&
          earlier.bindings.every((binding, index) =>
            subsumes(binding, later.bindings[index]!),
          )
        );
      }
      if (
        earlier.kind === "PatternEnumStruct" &&
        later.kind === "PatternEnumStruct"
      ) {
        // A field the pattern leaves out, or binds by name, always matches.
        return (
          earlier.variantName === later.variantName &&
          earlier.fields.every(({ fieldName, pattern }) => {
            if (!pattern || irrefutable(pattern)) return true;
            const other = later.fields.find(
              (field) => field.fieldName === fieldName,
            )?.pattern;
            return other !== undefined && subsumes(pattern, other);
          })
        );
      }
      const key = literalKey(earlier);
      return key !== undefined && key === literalKey(later);
    };
    const earlier: AST.Pattern[] = [];
    for (const arm of expr.arms) {
      const pattern = arm.pattern;
      const covering = earlier.find((candidate) =>
        subsumes(candidate, pattern),
      );
      if (covering) {
        throw new CompilerError(
          irrefutable(covering)
            ? "Unreachable match arm: an earlier arm matches every value"
            : `Unreachable match arm: ${pattern.kind === "PatternLiteral" ? pattern.value.raw : "this value"} is already matched by an earlier arm`,
          "Remove the arm, or move it before the arm that already matches its values.",
          pattern.location ?? arm.location,
          MATCH_EXHAUSTIVENESS_MISMATCH_CODE,
        );
      }
      if (!arm.guard) earlier.push(pattern);
    }
  }

  /**
   * A literal pattern must have a type the matched value can be compared
   * with, and an integer literal must fit the matched integer type.
   */
  private checkLiteralPattern(
    pattern: AST.PatternLiteral,
    matchedType: AST.TypeNode,
  ): void {
    const checkedType = this.checkExpression(pattern.value);
    // Resolved like the matched type, so both read the same way (`i32`).
    const literalType = checkedType ? this.resolveType(checkedType) : undefined;
    const resolved = this.resolveType(matchedType);
    const isFloat =
      resolved.kind === "BasicType" &&
      resolved.pointerDepth === 0 &&
      resolved.arrayDimensions.length === 0 &&
      ["double", "float", "f32", "f64"].includes(resolved.name);
    const fractional =
      pattern.value.type === "number" &&
      typeof pattern.value.value === "number" &&
      !Number.isInteger(pattern.value.value);
    // A floating-point literal never compares with an integer value, even
    // when its value is whole (`1.0`), because the comparison is integral.
    const floatLiteralOnInteger =
      TypeUtils.isIntegerType(resolved) &&
      pattern.value.type === "number" &&
      (fractional || /[.eE]/.test(pattern.value.raw)) &&
      !/^-?0[xXbBoO]/.test(pattern.value.raw);
    // `bool` converts to integers, but `true` is not an integer pattern.
    const boolMismatch =
      (pattern.value.type === "bool") !== TypeUtils.isBoolType(resolved);
    if (
      !literalType ||
      floatLiteralOnInteger ||
      boolMismatch ||
      (!isFloat && !this.areTypesCompatible(resolved, literalType))
    ) {
      throw new CompilerError(
        `Literal pattern ${pattern.value.raw} of type ${literalType ? this.formatDiagnosticType(literalType) : "unknown"} cannot match a value of type ${this.formatDiagnosticType(resolved)}`,
        "Use a literal of the matched value's type.",
        pattern.location,
        MATCH_LITERAL_PATTERN_TYPE_MISMATCH_CODE,
      );
    }
    if (isFloat && pattern.value.type !== "number") {
      throw new CompilerError(
        `Literal pattern ${pattern.value.raw} of type ${this.formatDiagnosticType(literalType)} cannot match a value of type ${this.formatDiagnosticType(resolved)}`,
        "Use a literal of the matched value's type.",
        pattern.location,
        MATCH_LITERAL_PATTERN_TYPE_MISMATCH_CODE,
      );
    }
    this.checkIntegerConstantRange(pattern.value, resolved, pattern.location);
  }

  public checkMatchExhaustiveness(
    expr: AST.MatchExpr,
    enumDecl: AST.EnumDecl | undefined,
  ): void {
    // Non-enum matches need an unguarded catch-all or provable finite coverage.
    if (!enumDecl) {
      this.checkNonEnumArmsReachable(expr);
      const rows = expr.arms
        .filter((arm) => !arm.guard)
        .map((arm) => [arm.pattern]);
      if (!this.patternRowsExhaustive(rows)) {
        throw new CompilerError(
          "Non-exhaustive match: missing default case (_)",
          "Type matching requires a default case.",
          expr.location,
          MATCH_EXHAUSTIVENESS_MISMATCH_CODE,
        );
      }
      return;
    }

    // Sub-patterns that always match: `Move(x, _)` covers Move, but
    // `Move(1, y)` alone does not.
    const irrefutable = (pattern: AST.Pattern): boolean =>
      pattern.kind === "PatternWildcard" ||
      pattern.kind === "PatternIdentifier" ||
      (pattern.kind === "PatternTuple" && pattern.patterns.every(irrefutable));

    const coveredVariants = new Set<string>();
    let hasWildcard = false;

    for (let armIndex = 0; armIndex < expr.arms.length; armIndex++) {
      const arm = expr.arms[armIndex]!;
      const pattern = arm.pattern;
      const variant =
        pattern.kind === "PatternEnum" ||
        pattern.kind === "PatternEnumTuple" ||
        pattern.kind === "PatternEnumStruct"
          ? pattern.variantName
          : undefined;
      // An arm after an unguarded `_`, or after an arm that already matches
      // every value of its variant, can never be selected.
      if (hasWildcard || (variant && coveredVariants.has(variant))) {
        throw new CompilerError(
          variant && !hasWildcard
            ? `Unreachable match arm: variant '${variant}' is already matched by earlier arms`
            : "Unreachable match arm: an earlier '_' arm matches every value",
          "Remove the arm, or move it before the arm that already matches its values.",
          pattern.location ?? arm.location,
          MATCH_EXHAUSTIVENESS_MISMATCH_CODE,
        );
      }
      // Guarded arms cover nothing.
      if (arm.guard) continue;
      if (pattern.kind === "PatternWildcard") {
        hasWildcard = true;
      } else if (variant) {
        // Covered by this arm alone, or together with earlier unguarded
        // arms (`On(true)` then `On(false)`): later arms for it are dead.
        const enumVariant = enumDecl.variants.find((v) => v.name === variant);
        let payload: AST.Pattern[] = [];
        if (pattern.kind === "PatternEnumTuple") payload = pattern.bindings;
        else if (pattern.kind === "PatternEnumStruct") {
          payload = pattern.fields.flatMap((field) =>
            field.pattern ? [field.pattern] : [],
          );
        }
        if (
          payload.every(irrefutable) ||
          (enumVariant !== undefined &&
            this.patternRowsExhaustive(
              this.specializeEnumRows(
                expr.arms
                  .slice(0, armIndex + 1)
                  .filter((candidate) => !candidate.guard)
                  .map((candidate) => [candidate.pattern]),
                enumVariant,
              ),
            ))
        ) {
          coveredVariants.add(variant);
        }
      }
    }

    if (!hasWildcard) {
      // Arms may cover a variant together: `Some(Ok(x))` and `Some(Err(e))`
      // cover `Some`, while `Move(1, y)` alone does not cover `Move`.
      const rows = expr.arms
        .filter((arm) => !arm.guard)
        .map((arm) => [arm.pattern]);
      const missingVariants = enumDecl.variants
        .filter(
          (v) =>
            !coveredVariants.has(v.name) &&
            !this.patternRowsExhaustive(this.specializeEnumRows(rows, v)),
        )
        .map((v) => v.name);

      if (missingVariants.length > 0) {
        throw new CompilerError(
          `Non-exhaustive match: missing variants: ${missingVariants.join(", ")}`,
          "Match expressions must handle all enum variants or include a wildcard (_) pattern. Note: Guarded arms do not contribute to exhaustiveness.",
          expr.location,
          MATCH_EXHAUSTIVENESS_MISMATCH_CODE,
        );
      }
    }
  }

  /** Rows whose first pattern can match variant `v`, with its payload expanded. */
  private specializeEnumRows(
    rows: AST.Pattern[][],
    variant: AST.EnumVariant,
  ): AST.Pattern[][] {
    // Struct variants get one column per field, in declaration order.
    let arity = 0;
    if (variant.dataType?.kind === "EnumVariantTuple") {
      arity = variant.dataType.types.length;
    } else if (variant.dataType?.kind === "EnumVariantStruct") {
      arity = variant.dataType.fields.length;
    }
    const wildcard: AST.Pattern = {
      kind: "PatternWildcard",
      location: variant.location,
    };
    const specialized: AST.Pattern[][] = [];
    for (const row of rows) {
      const head = row[0]!;
      const rest = row.slice(1);
      if (
        head.kind === "PatternWildcard" ||
        head.kind === "PatternIdentifier"
      ) {
        specialized.push([
          ...Array<AST.Pattern>(arity).fill(wildcard),
          ...rest,
        ]);
      } else if (
        (head.kind === "PatternEnum" ||
          head.kind === "PatternEnumTuple" ||
          head.kind === "PatternEnumStruct") &&
        head.variantName === variant.name
      ) {
        // A struct variant field matches its nested pattern, if it has one,
        // and otherwise every value.
        let payload: AST.Pattern[] = Array<AST.Pattern>(arity).fill(wildcard);
        if (head.kind === "PatternEnumTuple") {
          payload = head.bindings;
        } else if (
          head.kind === "PatternEnumStruct" &&
          variant.dataType?.kind === "EnumVariantStruct"
        ) {
          payload = variant.dataType.fields.map(
            (variantField) =>
              head.fields.find((field) => field.fieldName === variantField.name)
                ?.pattern ?? wildcard,
          );
        }
        specialized.push([...payload, ...rest]);
      }
    }
    return specialized;
  }

  /**
   * Whether the rows of patterns match every value (standard pattern-matrix
   * exhaustiveness). Enum and tuple columns are split by constructor and bool
   * literals by value; other literal columns need a binding or `_`.
   */
  private patternRowsExhaustive(rows: AST.Pattern[][]): boolean {
    if (rows.length === 0) return false;
    if (rows[0]!.length === 0) return true;
    const isWildcard = (pattern: AST.Pattern) =>
      pattern.kind === "PatternWildcard" ||
      pattern.kind === "PatternIdentifier";
    const irrefutable = (pattern: AST.Pattern): boolean =>
      isWildcard(pattern) ||
      (pattern.kind === "PatternTuple" && pattern.patterns.every(irrefutable));
    // A row that matches everything settles it; without this, splitting on
    // other rows' literals is exponential in the number of columns.
    if (rows.some((row) => row.every(irrefutable))) return true;
    const column = rows.map((row) => row[0]!);
    const rest = (row: AST.Pattern[]) => row.slice(1);

    const enumPattern = column.find(
      (pattern) =>
        (pattern.kind === "PatternEnum" ||
          pattern.kind === "PatternEnumTuple" ||
          pattern.kind === "PatternEnumStruct") &&
        pattern.resolvedEnum,
    ) as AST.PatternEnum | undefined;
    if (enumPattern?.resolvedEnum) {
      return enumPattern.resolvedEnum.variants.every((variant) =>
        this.patternRowsExhaustive(this.specializeEnumRows(rows, variant)),
      );
    }

    const tuplePattern = column.find(
      (pattern) => pattern.kind === "PatternTuple",
    ) as AST.PatternTuple | undefined;
    if (tuplePattern) {
      const arity = tuplePattern.patterns.length;
      const wildcard: AST.Pattern = {
        kind: "PatternWildcard",
        location: tuplePattern.location,
      };
      return this.patternRowsExhaustive(
        rows.flatMap((row) => {
          const head = row[0]!;
          if (head.kind === "PatternTuple")
            return [[...head.patterns, ...rest(row)]];
          if (isWildcard(head))
            return [
              [...Array<AST.Pattern>(arity).fill(wildcard), ...rest(row)],
            ];
          return [];
        }),
      );
    }

    const boolValues = new Set(
      column.flatMap((pattern) =>
        pattern.kind === "PatternLiteral" &&
        typeof pattern.value.value === "boolean"
          ? [pattern.value.value]
          : [],
      ),
    );
    if (boolValues.size > 0) {
      return [true, false].every((value) =>
        this.patternRowsExhaustive(
          rows.flatMap((row) => {
            const head = row[0]!;
            return isWildcard(head) ||
              (head.kind === "PatternLiteral" && head.value.value === value)
              ? [rest(row)]
              : [];
          }),
        ),
      );
    }

    return this.patternRowsExhaustive(
      rows.filter((row) => isWildcard(row[0]!)).map(rest),
    );
  }

  /**
   * The enum declaration a nested pattern is checked against. A payload or
   * field type may name an enum declared in another module, so the type's
   * resolved declaration is preferred over a lookup in the current scope.
   */
  private patternEnumDecl(type: AST.TypeNode): AST.EnumDecl | undefined {
    if (type.kind !== "BasicType") return undefined;
    // An enum pattern does not match an array of, or pointer to, that enum.
    if (type.pointerDepth > 0 || type.arrayDimensions.length > 0) {
      return undefined;
    }
    if (type.resolvedDeclaration?.kind === "EnumDecl") {
      return type.resolvedDeclaration;
    }
    const symbol = type.name.includes(".")
      ? resolveQualifiedTypeSymbol(this.currentScope, type.name)
      : this.currentScope.resolve(type.name);
    return symbol?.kind === "Enum"
      ? (symbol.declaration as AST.EnumDecl)
      : undefined;
  }

  /**
   * Defines the variable that a pattern binds. Its declaration carries the
   * type, which lambdas and deferred blocks that capture it need.
   */
  private bindPatternIdentifier(
    pattern: AST.PatternIdentifier,
    type: AST.TypeNode,
  ): void {
    const declaration: AST.VariableDecl = {
      kind: "VariableDecl",
      name: pattern.name,
      typeAnnotation: type,
      resolvedType: type,
      location: pattern.location,
      isGlobal: false,
      isConst: false,
    };
    pattern.bindingDeclaration = declaration;
    this.defineSymbol(pattern.name, "Variable", type, declaration);
  }

  public checkPattern(
    pattern: AST.Pattern,
    enumType: AST.TypeNode,
    enumDecl: AST.EnumDecl | undefined,
  ): void {
    if (pattern.kind === "PatternWildcard") return;

    // Handle Primitive Type Matching (when enumDecl is undefined)
    if (!enumDecl) {
      // Allow literals on primitive types
      if (pattern.kind === "PatternLiteral") {
        this.checkLiteralPattern(pattern, enumType);
        return;
      }

      // Allow identifier patterns on primitive types
      if (pattern.kind === "PatternIdentifier") {
        // Pattern like: x if x == 5
        this.bindPatternIdentifier(pattern, enumType);
        return;
      }

      // Allow tuple patterns
      if (pattern.kind === "PatternTuple") {
        // Check that the matched type is a tuple
        if (enumType.kind !== "TupleType") {
          throw new CompilerError(
            "Tuple pattern used on non-tuple type",
            `Expected tuple type, got ${enumType.kind}`,
            pattern.location,
            MATCH_TUPLE_PATTERN_TYPE_MISMATCH_CODE,
          );
        }

        // Check pattern count matches tuple size
        if (pattern.patterns.length !== enumType.types.length) {
          throw new CompilerError(
            `Tuple pattern has ${pattern.patterns.length} elements, but type has ${enumType.types.length}`,
            "Pattern and type must have the same number of elements",
            pattern.location,
            MATCH_TUPLE_PATTERN_ARITY_MISMATCH_CODE,
          );
        }

        // Recursively check each element pattern
        for (let i = 0; i < pattern.patterns.length; i++) {
          const subPattern = pattern.patterns[i]!;
          const subType = enumType.types[i]!;

          if (subPattern.kind === "PatternIdentifier") {
            this.bindPatternIdentifier(subPattern, subType);
          } else {
            this.checkPattern(
              subPattern,
              subType,
              this.patternEnumDecl(subType),
            );
          }
        }

        return;
      }

      // Handle Type(binding) pattern for type matching
      if (pattern.kind === "PatternEnumTuple") {
        // Treat as Type(binding)
        // e.g. int(i)
        // pattern.variantName is the type name
        // pattern.bindings is [i]

        if (pattern.bindings.length !== 1) {
          throw new CompilerError(
            "Type pattern must have exactly one binding",
            "Usage: Type(variable)",
            pattern.location,
          );
        }

        // Resolve the type; `module.Type(v)` names a type of an imported
        // module (BUG-932).
        const typeName = pattern.enumName
          ? `${pattern.enumName}.${pattern.variantName}`
          : pattern.variantName;
        const typeSymbol = pattern.enumName
          ? resolveQualifiedTypeSymbol(this.currentScope, typeName)
          : this.currentScope.resolve(typeName);

        // Allow primitives
        let isValidType = false;
        if (KNOWN_TYPES.includes(typeName) || typeName === "string") {
          isValidType = true;
        } else if (
          typeSymbol &&
          (typeSymbol.kind === "Struct" ||
            typeSymbol.kind === "Enum" ||
            // An alias names whatever type it stands for, also a tuple,
            // lambda or pointer that has no pattern of its own (BUG-934).
            typeSymbol.kind === "TypeAlias")
        ) {
          isValidType = true;
        }

        if (!isValidType) {
          throw new CompilerError(
            `Unknown type '${typeName}' in match pattern`,
            "Ensure the type is defined.",
            pattern.location,
          );
        }

        // Define the binding variable(s)
        const binding = pattern.bindings[0]!;

        // We need to construct the type node for the binding
        const bindingType: AST.TypeNode = {
          kind: "BasicType",
          name: typeName,
          genericArgs: [], // Generic enums are matched via their specialized types
          pointerDepth: 0,
          arrayDimensions: [],
          location: pattern.location,
        };

        // Resolve it properly. Code generation uses this type: the name in
        // the pattern may be an import alias or qualified (BUG-932).
        const resolvedBindingType = this.resolveType(bindingType);
        pattern.heldType = resolvedBindingType;

        // For nested patterns, recursively check inner patterns
        if (
          binding.kind !== "PatternWildcard" &&
          binding.kind !== "PatternIdentifier"
        ) {
          // Nested pattern - need to check it recursively
          // For type matching, the inner pattern should match the same type
          this.checkPattern(binding, resolvedBindingType, undefined);
        } else if (binding.kind === "PatternIdentifier") {
          this.bindPatternIdentifier(binding, resolvedBindingType);
        }

        return;
      }

      throw new CompilerError(
        "Invalid pattern for primitive type matching",
        'Use literals (5, "text"), identifiers (x), or Type(variable) patterns.',
        pattern.location,
      );
    }

    // Enum matches dispatch on the variant tag; a top-level identifier arm
    // was never selected (the value silently fell through to later arms).
    if (enumDecl && pattern.kind === "PatternIdentifier") {
      throw new CompilerError(
        `An enum match cannot bind the whole value to '${pattern.name}'`,
        "Use '_' for the remaining variants and refer to the matched value directly.",
        pattern.location,
        MATCH_EXHAUSTIVENESS_MISMATCH_CODE,
      );
    }

    if (
      enumDecl &&
      (pattern.kind === "PatternEnum" ||
        pattern.kind === "PatternEnumTuple" ||
        pattern.kind === "PatternEnumStruct")
    ) {
      pattern.resolvedEnum = enumDecl;
    }

    // Handle enum patterns (enumDecl is defined)
    if (pattern.kind === "PatternEnum") {
      const variant = enumDecl!.variants.find(
        (v) => v.name === pattern.variantName,
      );
      if (!variant) {
        throw new CompilerError(
          `Unknown variant '${pattern.variantName}' in enum '${enumDecl!.name}'`,
          "Check the enum definition.",
          pattern.location,
        );
      }
      if (variant.dataType) {
        throw new CompilerError(
          `Variant '${pattern.variantName}' has associated data, use tuple or struct pattern`,
          "This variant requires destructuring.",
          pattern.location,
        );
      }
    }

    if (pattern.kind === "PatternEnumTuple") {
      const variant = enumDecl!.variants.find(
        (v) => v.name === pattern.variantName,
      );
      if (!variant || variant.dataType?.kind !== "EnumVariantTuple") {
        throw new CompilerError(
          `Variant '${pattern.variantName}' is not a tuple variant`,
          "Use the correct pattern syntax.",
          pattern.location,
        );
      }

      if (pattern.bindings.length !== variant.dataType.types.length) {
        throw new CompilerError(
          `Expected ${variant.dataType.types.length} bindings, got ${pattern.bindings.length}`,
          `Variant '${pattern.variantName}' requires ${variant.dataType.types.length} values.`,
          pattern.location,
        );
      }

      // Build type substitution for generic enums
      let typeMap: Map<string, AST.TypeNode> | undefined;
      if (
        enumType.kind === "BasicType" &&
        enumType.genericArgs.length > 0 &&
        enumDecl!.genericParams.length > 0
      ) {
        const genericArgs = enumType.genericArgs;
        typeMap = new Map();
        for (
          let i = 0;
          i < enumDecl!.genericParams.length && i < genericArgs.length;
          i++
        ) {
          typeMap.set(enumDecl!.genericParams[i]!.name, genericArgs[i]!);
        }
      }

      // Bind variables (supporting nested patterns)
      for (let i = 0; i < pattern.bindings.length; i++) {
        const binding = pattern.bindings[i]!;
        if (binding.kind === "PatternWildcard") continue;

        let bindingType = variant.dataType.types[i]!;
        if (typeMap) {
          bindingType = this.substituteType(bindingType, typeMap);
        }

        // Check if this is a nested pattern
        if (binding.kind !== "PatternIdentifier") {
          // Nested pattern - recursively check it
          // Find the enum declaration for the binding type
          const nestedEnumDecl = this.patternEnumDecl(bindingType);
          this.checkPattern(binding, bindingType, nestedEnumDecl);
        } else {
          this.bindPatternIdentifier(binding, bindingType);
        }
      }
    }

    if (pattern.kind === "PatternEnumStruct") {
      const variant = enumDecl!.variants.find(
        (v) => v.name === pattern.variantName,
      );
      if (!variant) {
        // Usually a nested pattern for another enum than the field's type.
        throw new CompilerError(
          `Enum '${enumDecl!.name}' has no variant '${pattern.variantName}'`,
          `The value matched here is a ${enumDecl!.name}; use one of its variants.`,
          pattern.location,
        );
      }
      if (variant.dataType?.kind !== "EnumVariantStruct") {
        throw new CompilerError(
          `Variant '${pattern.variantName}' is not a struct variant`,
          "Use the correct pattern syntax.",
          pattern.location,
        );
      }

      const typeMap = new Map<string, AST.TypeNode>();
      if (enumType.kind === "BasicType" && enumDecl!.genericParams) {
        const genericArgs = enumType.genericArgs || [];
        for (
          let i = 0;
          i < enumDecl!.genericParams.length && i < genericArgs.length;
          i++
        ) {
          typeMap.set(enumDecl!.genericParams[i]!.name, genericArgs[i]!);
        }
      }

      const expectedFields = new Map(
        variant.dataType.fields.map((f) => [f.name, f.type]),
      );
      for (const field of pattern.fields) {
        if (!expectedFields.has(field.fieldName)) {
          throw new CompilerError(
            `Unknown field '${field.fieldName}' in variant '${pattern.variantName}'`,
            "Check the variant definition.",
            pattern.location,
            ENUM_VARIANT_FIELD_UNKNOWN_CODE,
          );
        }

        let bindingType = expectedFields.get(field.fieldName)!;
        if (typeMap.size > 0) {
          bindingType = this.substituteType(bindingType, typeMap);
        }

        // A nested pattern is checked against the field's type, like the
        // payload patterns of a tuple variant.
        if (field.pattern) {
          const nestedEnumDecl = this.patternEnumDecl(bindingType);
          this.checkPattern(field.pattern, bindingType, nestedEnumDecl);
          continue;
        }

        const bindingName = field.binding;
        if (bindingName === "_") continue;

        // Create a synthetic VariableDecl for the binding so it can be captured correctly
        const bindingDecl: AST.VariableDecl = {
          kind: "VariableDecl",
          name: bindingName,
          typeAnnotation: bindingType,
          resolvedType: bindingType,
          location: pattern.location,
          isGlobal: false,
          isConst: false,
        };

        field.bindingDeclaration = bindingDecl;
        this.defineSymbol(bindingName, "Variable", bindingType, bindingDecl);
      }
    }
  }

  /** Check an arm, unifying every value-producing block yield without narrowing. */
  public checkMatchArmBody(
    body: AST.Expression | AST.BlockStmt,
    isStatementPosition: boolean = false,
  ): AST.TypeNode | undefined {
    if (body.kind === "Block") {
      if (isStatementPosition) {
        // No arm value to yield: `return` belongs to the enclosing function.
        StmtChecker.checkBlock.call(this, body);
        return this.makeVoidType();
      }
      // Push context for collecting return types
      this.matchContext.push({
        expectedType: this.matchBlockTargets.get(body),
        inferredTypes: [],
        inferredValues: [],
        retainedScope: this.currentScope,
      });
      try {
        StmtChecker.checkBlock.call(this, body);
        // If we have collected return types, unify them
        const context = this.matchContext[this.matchContext.length - 1]!;
        this.matchYieldValues.set(body, context.inferredValues!);
        if (context.inferredTypes.length > 0) {
          let resultType = context.inferredTypes[0]!;
          for (let index = 1; index < context.inferredTypes.length; index++) {
            const yieldedType = context.inferredTypes[index]!;
            const value = context.inferredValues?.[index];
            const commonType = this.unifyMatchResultTypes(
              resultType,
              yieldedType,
              context.inferredValues?.slice(0, index),
              value ? [value] : [],
            );
            if (!commonType) {
              throw new CompilerError(
                `Match block yields must have compatible types: ${this.formatDiagnosticType(resultType)} vs ${this.formatDiagnosticType(yieldedType)}`,
                "All returns that yield a match block value must have compatible types.",
                body.location,
              );
            }
            resultType = commonType;
          }
          return resultType;
        }

        // Check if the block diverges (ends with Throw, Break, or Continue)
        if (body.statements.length > 0) {
          const lastStmt = body.statements[body.statements.length - 1]!;
          if (
            lastStmt.kind === "Throw" ||
            lastStmt.kind === "Break" ||
            lastStmt.kind === "Continue"
          ) {
            return undefined; // Diverges, compatible with any type
          }
        }

        return this.makeVoidType();
      } finally {
        this.matchContext.pop();
      }
    } else {
      const type = this.checkExpression(body);
      if (!isStatementPosition) {
        this.rejectOwningCopy(
          body,
          type,
          "out of a match expression arm",
          body.location,
        );
      }
      return type;
    }
  }

  // ========== Scope access for checkers ==========

  public checkBlock(stmt: AST.BlockStmt, newScope: boolean = true): void {
    StmtChecker.checkBlock.call(this, stmt, newScope);
  }
}

function isAllowedTopLevelStatement(stmt: AST.Statement): boolean {
  switch (stmt.kind) {
    case "VariableDecl":
    case "FunctionDecl":
    case "StructDecl":
    case "SpecDecl":
    case "EnumDecl":
    case "TypeAlias":
    case "Import":
    case "Export":
    case "Extern":
    case "Asm":
      return true;
    default:
      return false;
  }
}
