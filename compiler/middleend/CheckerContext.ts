import * as AST from "../common/AST";
import { CompilerError, type SourceLocation } from "../common/CompilerError";
import { type Symbol, type SymbolKind, SymbolTable } from "./SymbolTable";

/**
 * Unified context interface for all checker modules.
 * This interface defines the methods and properties that must be available
 * on the TypeChecker instance when bound to checker functions.
 */
export interface CheckerContext {
  // State
  currentScope: SymbolTable;
  globalScope: SymbolTable;
  currentFunctionReturnType: AST.TypeNode | undefined;
  matchYieldValues: WeakMap<AST.BlockStmt, AST.Expression[]>;
  specArrayLiteralTargets: WeakMap<AST.ArrayLiteralExpr, AST.BasicTypeNode>;
  noteValueTarget(value: AST.Expression, target: AST.TypeNode): void;
  matchBlockTargets: WeakMap<AST.BlockStmt, AST.TypeNode>;
  enumTargetArguments(
    value: AST.Expression,
    enumDecl: AST.EnumDecl,
  ): AST.TypeNode[] | undefined;
  noteEnumArguments(
    value: AST.Expression,
    enumDecl: AST.EnumDecl,
    known: boolean,
  ): void;
  settleEnumValue(
    value: AST.Expression,
    type: AST.TypeNode | undefined,
    target: AST.TypeNode | undefined,
  ): AST.TypeNode | undefined;
  settleMatchArms(
    match: AST.MatchExpr,
    yielded: readonly AST.Expression[],
  ): AST.TypeNode | undefined;
  settleEnumSiblings(
    values: readonly AST.Expression[],
    types: (AST.TypeNode | undefined)[],
  ): void;
  instantiatedGenericReferences: WeakSet<AST.Expression>;
  functionValueTargets: WeakMap<
    AST.Expression,
    AST.FunctionTypeNode | AST.LambdaTypeNode
  >;
  /** The scope around each `try` whose body is being checked. */
  readonly tryScopes: SymbolTable[];
  loopDepth: number;
  switchDepth: number;
  inDefer: boolean;
  /**
   * Parameters the current frame assigns to. A slice parameter normally views
   * the caller's storage, but one that is rebound may view this frame's own.
   */
  reboundParameters: Set<string>;
  errors: CompilerError[];
  warnings: CompilerError[];
  collectAllErrors: boolean;
  matchContext: {
    expectedType?: AST.TypeNode;
    inferredTypes: AST.TypeNode[];
    inferredValues?: AST.Expression[];
    retainedScope?: SymbolTable;
  }[];
  modules: Map<string, SymbolTable>;

  // Core Checking
  checkExpression(expr: AST.Expression): AST.TypeNode | undefined;
  checkStatement(stmt: AST.Statement): void;
  checkBlock(stmt: AST.BlockStmt, newScope?: boolean): void;

  // Type Resolution & Compatibility
  resolveType(type: AST.TypeNode, checkConstraints?: boolean): AST.TypeNode;
  ensureKnownType(type: AST.TypeNode): void;
  ensureImplicitPrimitiveWrappersLoaded(typeName: string): void;
  areTypesCompatible(
    t1: AST.TypeNode,
    t2: AST.TypeNode,
    checkConstraints?: boolean,
  ): boolean;
  areTypesExactMatch(t1: AST.TypeNode, t2: AST.TypeNode): boolean;
  unifyMatchResultTypes(
    first: AST.TypeNode,
    next: AST.TypeNode,
    previousValues?: readonly AST.Expression[],
    nextValues?: readonly AST.Expression[],
  ): AST.TypeNode | undefined;
  typeToString(type: AST.TypeNode | undefined): string;
  formatDiagnosticType(type: AST.TypeNode | undefined): string;
  substituteType(
    type: AST.TypeNode,
    map: Map<string, AST.TypeNode>,
  ): AST.TypeNode;
  isCastAllowed(source: AST.TypeNode, target: AST.TypeNode): boolean;

  // Error Handling
  addError(error: CompilerError): void;
  addWarning(warning: CompilerError): void;
  shouldSuppressUndefinedIdentifier(
    name: string,
    location: SourceLocation,
  ): boolean;

  // Symbol Management
  defineSymbol(
    name: string,
    kind: SymbolKind,
    type: AST.TypeNode | undefined,
    node: AST.ASTNode,
    moduleScope?: SymbolTable,
    isConst?: boolean,
  ): void;
  hoistDeclaration(stmt: AST.Statement): void;

  // Type Helpers
  isBoolType(type: AST.TypeNode): boolean;
  checkIsMutable(expr: AST.Expression): void;
  makeVoidType(): AST.TypeNode;
  isIntegerTypeCompatible(val: bigint, targetType: AST.TypeNode): boolean;
  getIntegerConstantValue(expr: AST.Expression): bigint | undefined;
  contextualizeArrayLiteral(
    expr: AST.Expression,
    targetType: AST.TypeNode,
    apply?: boolean,
  ): AST.TypeNode | undefined;
  checkIntegerConstantRange(
    expr: AST.Expression,
    targetType: AST.TypeNode,
    location?: SourceLocation,
  ): void;
  getEnumVariantIndex(expr: AST.Expression): number | undefined;

  // Overload & Member Resolution
  resolveOperator(
    targetType: AST.TypeNode,
    methodName: string,
    paramTypes: AST.TypeNode[],
    rejections?: { constantAddress?: boolean },
  ):
    | { declaration: AST.FunctionDecl; signature: AST.FunctionTypeNode }
    | undefined;
  resolveOverload(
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
  };
  findAutoDestroyOwner(
    type: AST.TypeNode | undefined,
  ): AST.StructDecl | undefined;
  isPlaceExpression(expr: AST.Expression): boolean;
  namesTypeParameter(type: AST.TypeNode | undefined): boolean;
  rejectOwningSlice(
    expr: AST.Expression,
    target: AST.TypeNode | undefined,
  ): void;
  rejectOwningCopy(
    expr: AST.Expression | undefined,
    type: AST.TypeNode | undefined,
    position: string,
    location: AST.ASTNode["location"],
    allowFreshValues?: boolean,
  ): void;
  resolveMemberWithContext(
    baseType: AST.BasicTypeNode,
    memberName: string,
  ):
    | {
        decl: AST.StructDecl | AST.SpecDecl | AST.EnumDecl;
        members: (AST.FunctionDecl | AST.StructField | AST.SpecMethod)[];
        genericMap?: Map<string, AST.TypeNode>;
      }
    | undefined;
  resolveStructField(
    decl: AST.StructDecl,
    fieldName: string,
  ): { field: AST.StructField; type: AST.TypeNode } | undefined;

  // Pattern Matching
  checkMatchExhaustiveness(
    expr: AST.MatchExpr,
    enumDecl: AST.EnumDecl | undefined,
    valueType?: AST.TypeNode,
  ): void;
  checkPattern(
    pattern: AST.Pattern,
    enumType: AST.TypeNode,
    enumDecl: AST.EnumDecl | undefined,
  ): void;
  checkMatchArmBody(
    body: AST.Expression | AST.BlockStmt,
    isStatementPosition?: boolean,
  ): AST.TypeNode | undefined;
}
