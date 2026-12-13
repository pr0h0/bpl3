import { Token } from "../frontend/Token";

import type { SourceLocation } from "./CompilerError";

// Re-export Token for convenience
export { Token };

export interface ASTNode {
  kind: string;
  location: SourceLocation;
  resolvedType?: TypeNode;
  documentation?: string;
  genericCopy?: GenericCopy;
}

/**
 * A copy in generic code of a value whose type names a type parameter. Each
 * instance checks that the concrete type owns no destructor.
 */
export interface GenericCopy {
  type: TypeNode;
  position: string;
  /** An assignment, which would drop the previous value undestroyed. */
  replaces: boolean;
}

export interface GenericParam {
  name: string;
  constraint?: TypeNode;
  location?: SourceLocation;
}

// --- Types ---

export type TypeNode =
  BasicTypeNode | TupleTypeNode | FunctionTypeNode | LambdaTypeNode | MetaType;

export interface BasicTypeNode extends ASTNode {
  kind: "BasicType";
  name: string;
  genericArgs: TypeNode[];
  pointerDepth: number;
  arrayDimensions: (number | null)[];
  resolvedDeclaration?:
    StructDecl | EnumDecl | SpecDecl | TypeAliasDecl | VariableDecl | Parameter;
  aliasDeclaration?: TypeAliasDecl;
  // Instantiated alias target, before modifiers added at the use site.
  aliasTarget?: TypeNode;
  variableDeclaration?: VariableDecl | Parameter;
  isConst?: boolean;
  isPointerToArray?: boolean;
}

export interface TupleTypeNode extends ASTNode {
  kind: "TupleType";
  types: TypeNode[];
  isConst?: boolean;
  arrayDimensions?: (number | null)[];
}

/**
 * The declared types of a generic method and the type arguments of its
 * receiver. The method's own type arguments are applied together with them:
 * one after the other, a receiver argument naming a caller's type parameter
 * `T` would be taken for the method's `T`.
 */
export interface MethodBinding {
  readonly returnType: TypeNode;
  readonly paramTypes: readonly TypeNode[];
  readonly typeArguments: ReadonlyMap<string, TypeNode>;
}

export interface FunctionTypeNode extends ASTNode {
  kind: "FunctionType";
  returnType: TypeNode;
  paramTypes: TypeNode[];
  isVariadic?: boolean;
  declaration?: FunctionDecl;
  isConst?: boolean;
  overloads?: FunctionTypeNode[];
  methodBinding?: MethodBinding;
  arrayDimensions?: (number | null)[];
}

export interface LambdaTypeNode extends ASTNode {
  kind: "LambdaType";
  returnType: TypeNode;
  paramTypes: TypeNode[];
  isVariadic?: boolean;
  isConst?: boolean;
  captures?: (VariableDecl | Parameter | LambdaParameter)[];
  methodBinding?: MethodBinding;
  arrayDimensions?: (number | null)[];
}

// --- Expressions ---

export type Expression =
  | LiteralExpr
  | InterpolatedStringExpr
  | IdentifierExpr
  | BinaryExpr
  | UnaryExpr
  | CallExpr
  | MemberExpr
  | IndexExpr
  | ArrayLiteralExpr
  | StructLiteralExpr
  | TupleLiteralExpr
  | EnumStructVariantExpr
  | CastExpr
  | SizeofExpr
  | TypeOfExpr
  | OffsetOfExpr
  | TypeMatchExpr
  | MatchExpr
  | AssignmentExpr
  | TernaryExpr
  | GenericInstantiationExpr
  | LambdaExpr
  | IsExpr
  | AsExpr
  | GroupExpr;

export interface GroupExpr extends ASTNode {
  kind: "Group";
  expression: Expression;
}

export interface IsExpr extends ASTNode {
  kind: "Is";
  expression: Expression;
  type: TypeNode;
}

export interface AsExpr extends ASTNode {
  kind: "As";
  expression: Expression;
  type: TypeNode;
}

export interface LiteralExpr extends ASTNode {
  kind: "Literal";
  value: string | number | boolean | bigint | null;
  raw: string;
  type: "string" | "number" | "bool" | "char" | "null" | "nullptr" | "unit";
  /**
   * Set on the text between the holes of an interpolated string, whose raw
   * spelling has no quotes; a string literal inside a hole lacks it.
   */
  interpolationText?: boolean;
}

export interface InterpolatedStringExpr extends ASTNode {
  kind: "InterpolatedString";
  parts: Expression[];
  desugared?: Expression;
}

export interface IdentifierExpr extends ASTNode {
  kind: "Identifier";
  name: string;
  resolvedDeclaration?:
    | FunctionDecl
    | ExternDecl
    | VariableDecl
    | StructDecl
    | Parameter
    | LambdaParameter;
}

/** The method an operator expression calls. */
export interface OperatorOverload {
  methodName: string;
  targetType: TypeNode;
  methodDeclaration: FunctionDecl;
  /**
   * Its signature for the operand's type, receiver first. An inherited method
   * has its parent's receiver.
   */
  methodType: FunctionTypeNode;
}

export interface BinaryExpr extends ASTNode {
  kind: "Binary";
  left: Expression;
  operator: Token;
  right: Expression;
  operatorOverload?: OperatorOverload & {
    swapOperands?: boolean;
    negateResult?: boolean;
  };
}

export interface UnaryExpr extends ASTNode {
  kind: "Unary";
  operator: Token;
  operand: Expression;
  isPrefix: boolean;
  operatorOverload?: OperatorOverload;
}

export interface CallExpr extends ASTNode {
  kind: "Call";
  callee: Expression;
  args: Expression[];
  genericArgs: TypeNode[];
  resolvedDeclaration?: FunctionDecl | ExternDecl;
  /** Enum tuple construction stores arguments in the resulting value. */
  enumVariantInfo?: EnumStructVariantExpr["enumVariantInfo"];
  variadicPacked?: boolean;
  /** `__call__` */
  operatorOverload?: OperatorOverload;
}

export interface MemberExpr extends ASTNode {
  kind: "Member";
  object: Expression;
  property: string;
  /** Defining global or function for namespace member access, including re-exports. */
  resolvedDeclaration?: VariableDecl | FunctionDecl | ExternDecl;
}

export interface IndexExpr extends ASTNode {
  kind: "Index";
  object: Expression;
  index: Expression;
  /** `__get__` or `__set__` */
  operatorOverload?: OperatorOverload;
}

export interface ArrayLiteralExpr extends ASTNode {
  kind: "ArrayLiteral";
  elements: Expression[];
}

export interface StructLiteralExpr extends ASTNode {
  kind: "StructLiteral";
  structName: string; // Added
  fields: { name: string; value: Expression }[];
  genericArgs?: TypeNode[];
}

export interface TupleLiteralExpr extends ASTNode {
  kind: "TupleLiteral";
  elements: Expression[];
}

export interface EnumStructVariantExpr extends ASTNode {
  kind: "EnumStructVariant";
  enumName: string;
  /** Written type arguments (`Result<int, string>.Err { ... }`). */
  genericArgs?: TypeNode[];
  variantName: string;
  fields: { name: string; value: Expression }[];
  /** Type checker metadata for code generation */
  enumVariantInfo?: {
    enumDecl: EnumDecl;
    variant: EnumVariant;
    variantIndex: number;
    genericArgs: TypeNode[];
  };
}

export interface CastExpr extends ASTNode {
  kind: "Cast";
  targetType: TypeNode;
  expression: Expression;
}

export interface SizeofExpr extends ASTNode {
  kind: "Sizeof";
  target: Expression | TypeNode;
}

export interface TypeOfExpr extends ASTNode {
  kind: "TypeOf";
  target: Expression | TypeNode;
}

export interface OffsetOfExpr extends ASTNode {
  kind: "OffsetOf";
  targetType: TypeNode;
  member: string;
  resolvedOffset?: number; // Calculated by TypeChecker
}

// Type match expression: match<Type>(value)
export interface TypeMatchExpr extends ASTNode {
  kind: "TypeMatch";
  targetType: TypeNode;
  value: Expression | TypeNode;
}

// Pattern matching expression: match (value) { Pattern => Expr, ... }
export interface MatchExpr extends ASTNode {
  kind: "Match";
  value: Expression;
  arms: MatchArm[];
  /**
   * Set when the match is a statement rather than a value. `return` in an arm
   * then returns from the enclosing function instead of yielding an arm value.
   */
  isStatementPosition?: boolean;
}

export interface MatchArm extends ASTNode {
  kind: "MatchArm";
  pattern: Pattern;
  guard?: Expression;
  body: Expression | BlockStmt;
}

// Pattern types for pattern matching
export type Pattern =
  | PatternWildcard
  | PatternLiteral
  | PatternIdentifier
  | PatternEnum
  | PatternEnumTuple
  | PatternEnumStruct
  | PatternTuple;

export interface PatternWildcard extends ASTNode {
  kind: "PatternWildcard";
}

export interface PatternLiteral extends ASTNode {
  kind: "PatternLiteral";
  value: LiteralExpr;
}

export interface PatternIdentifier extends ASTNode {
  kind: "PatternIdentifier";
  name: string;
  type?: TypeNode;
  bindingDeclaration?: VariableDecl;
}

export interface PatternTuple extends ASTNode {
  kind: "PatternTuple";
  patterns: Pattern[];
}

export interface PatternEnum extends ASTNode {
  kind: "PatternEnum";
  enumName: string;
  variantName: string;
  /** Set by the type checker; used for exhaustiveness analysis. */
  resolvedEnum?: EnumDecl;
  genericArgs?: TypeNode[];
}

export interface PatternEnumTuple extends ASTNode {
  kind: "PatternEnumTuple";
  enumName: string;
  variantName: string;
  /** Set by the type checker; used for exhaustiveness analysis. */
  resolvedEnum?: EnumDecl;
  /**
   * Set by the type checker for a `Type(value)` pattern on an `Any`: the
   * type it names, resolved through import aliases and module names.
   */
  heldType?: TypeNode;
  bindings: Pattern[];
  genericArgs?: TypeNode[];
}

export interface PatternEnumStruct extends ASTNode {
  kind: "PatternEnumStruct";
  enumName: string;
  variantName: string;
  /** Set by the type checker; used for exhaustiveness analysis. */
  resolvedEnum?: EnumDecl;
  fields: {
    fieldName: string;
    /** The name the field binds, or `_` when it binds none. */
    binding: string;
    bindingDeclaration?: VariableDecl;
    /** A nested pattern the field must match (its `binding` is then `_`). */
    pattern?: Pattern;
  }[];
  genericArgs?: TypeNode[];
}

export interface AssignmentExpr extends ASTNode {
  kind: "Assignment";
  assignee: Expression;
  operator: Token;
  value: Expression;
}

export interface TernaryExpr extends ASTNode {
  kind: "Ternary";
  condition: Expression;
  trueExpr: Expression;
  falseExpr: Expression;
}

export interface GenericInstantiationExpr extends ASTNode {
  kind: "GenericInstantiation";
  base: Expression;
  genericArgs: TypeNode[];
}

export interface LambdaParameter extends ASTNode {
  kind: "LambdaParameter";
  name: string;
  type: TypeNode | null;
}

export interface LambdaExpr extends ASTNode {
  kind: "LambdaExpression";
  params: LambdaParameter[];
  returnType: TypeNode | null;
  body: BlockStmt;
  // For semantic analysis
  capturedVariables?: (VariableDecl | Parameter | LambdaParameter)[];
  closureStructType?: BasicTypeNode;
  captureStructName?: string;
  // Compiler-generated defer callbacks consume their capture storage on entry.
  isDeferred?: boolean;
}

// --- Statements ---

export type Statement =
  | VariableDecl
  | FunctionDecl
  | StructDecl
  | SpecDecl
  | EnumDecl
  | TypeAliasDecl
  | BlockStmt
  | IfStmt
  | LoopStmt
  | ReturnStmt
  | BreakStmt
  | ContinueStmt
  | FallthroughStmt
  | DeferStmt
  | ExpressionStmt
  | ImportStmt
  | ExportStmt
  | ExternDecl
  | AsmBlockStmt
  | TryStmt
  | ThrowStmt
  | SwitchStmt
  | AutoDestroyStmt;

export interface Parameter extends ASTNode {
  kind: "Parameter";
  name: string;
  type: TypeNode;
  isConst?: boolean;
  isVariadic?: boolean;
  /** `@[noalias]` and other attributes written before the parameter. */
  attributes?: FunctionAttribute[];
}

/** A single destructuring target with name and optional type */
export interface DestructuringTarget {
  name: string;
  type?: TypeNode;
  bindingDeclaration?: VariableDecl;
}

/** Recursive type for nested destructuring patterns */
export type DestructuringPattern = DestructuringTarget | DestructuringPattern[];

/** The targets of a destructuring pattern, in source order. */
export function flattenDestructuringPattern(
  pattern: DestructuringPattern,
): DestructuringTarget[] {
  return Array.isArray(pattern)
    ? pattern.flatMap(flattenDestructuringPattern)
    : [pattern];
}

export interface VariableDecl extends ASTNode {
  kind: "VariableDecl";
  isGlobal: boolean;
  isConst: boolean;
  name: string | DestructuringPattern[]; // Simple name or (possibly nested) destructuring
  typeAnnotation?: TypeNode;
  initializer?: Expression;
  /**
   * A defer callback's capture of an enclosing local: the capture holds the
   * local's address, so deferred code reads and writes the variable itself.
   */
  captureByReference?: boolean;
}

export interface FunctionAttribute extends ASTNode {
  kind: "FunctionAttribute";
  name: string;
}

export interface FunctionDecl extends ASTNode {
  /** Stable public symbol requested by c_export, before module uniquing. */
  cExportName?: string;
  kind: "FunctionDecl";
  isFrame: boolean; // frame vs static
  isStatic: boolean;
  name: string;
  attributes: FunctionAttribute[];
  genericParams: GenericParam[];
  params: Parameter[];
  returnType: TypeNode;
  body: BlockStmt;
}

export interface StructDecl extends ASTNode {
  kind: "StructDecl";
  name: string;
  /** Name written in source when module uniquing renamed the declaration. */
  sourceName?: string;
  genericParams: GenericParam[];
  inheritanceList: TypeNode[]; // First element (if struct) is parent, rest are specs
  members: (StructField | FunctionDecl)[];
}

export interface StructField extends ASTNode {
  kind: "StructField";
  name: string;
  type: TypeNode;
}

export interface SpecDecl extends ASTNode {
  kind: "SpecDecl";
  name: string;
  genericParams: GenericParam[];
  extends: TypeNode[]; // Parent specs
  methods: SpecMethod[];
}

export interface SpecMethod extends ASTNode {
  kind: "SpecMethod";
  name: string;
  genericParams: GenericParam[];
  params: Parameter[];
  returnType?: TypeNode;
}

export interface EnumDecl extends ASTNode {
  kind: "EnumDecl";
  name: string;
  /** Name written in source when module uniquing renamed the declaration. */
  sourceName?: string;
  genericParams: GenericParam[];
  implements: TypeNode[];
  variants: EnumVariant[];
  methods: FunctionDecl[];
}

export interface EnumVariant extends ASTNode {
  kind: "EnumVariant";
  name: string;
  dataType?: EnumVariantData;
}

export type EnumVariantData =
  EnumVariantUnit | EnumVariantTuple | EnumVariantStruct;

export interface EnumVariantUnit extends ASTNode {
  kind: "EnumVariantUnit";
}

export interface EnumVariantTuple extends ASTNode {
  kind: "EnumVariantTuple";
  types: TypeNode[];
}

export interface EnumVariantStruct extends ASTNode {
  kind: "EnumVariantStruct";
  fields: { name: string; type: TypeNode }[];
}

export interface TypeAliasDecl extends ASTNode {
  kind: "TypeAlias";
  name: string;
  genericParams: GenericParam[];
  type: TypeNode;
}

export interface BlockStmt extends ASTNode {
  kind: "Block";
  statements: Statement[];
  synthesized?: boolean; // True if this block was implicitly created (e.g. switch case wrapper)
}

export interface IfStmt extends ASTNode {
  kind: "If";
  condition: Expression;
  thenBranch: Statement;
  elseBranch?: Statement; // Block or IfStmt
}

export interface LoopStmt extends ASTNode {
  kind: "Loop";
  init?: Statement;
  condition?: Expression;
  step?: Expression;
  body: Statement;
  isCStyle?: boolean; // true if loop(init; cond; step) syntax was used
}

export interface ReturnStmt extends ASTNode {
  kind: "Return";
  value?: Expression;
}

export interface BreakStmt extends ASTNode {
  kind: "Break";
}

export interface ContinueStmt extends ASTNode {
  kind: "Continue";
}

export interface FallthroughStmt extends ASTNode {
  kind: "Fallthrough";
}

export interface DeferStmt extends ASTNode {
  kind: "Defer";
  statement: Statement;
}

export interface ExpressionStmt extends ASTNode {
  kind: "ExpressionStmt";
  expression: Expression;
}

export interface ImportStmt extends ASTNode {
  kind: "Import";
  items: {
    name: string;
    alias?: string;
    isType: boolean;
    isWrapped?: boolean;
  }[];
  source: string;
  importAll?: boolean; // If true, import all exported symbols
  namespace?: string; // If set, import into this namespace
  isImplicit?: boolean;
}

export interface ExportStmt extends ASTNode {
  kind: "Export";
  items: { name: string; isType: boolean; isWrapped?: boolean }[];
}

export interface ExternDecl extends ASTNode {
  kind: "Extern";
  name: string;
  params: Pick<
    Parameter,
    "name" | "type" | "isConst" | "isVariadic" | "attributes"
  >[];
  isVariadic: boolean;
  returnType?: TypeNode;
}

export interface AsmBlockStmt extends ASTNode {
  kind: "Asm";
  content: string;
  flavor?: string;
  clobbers?: string[];
  /** The variables named by operands such as `(a)` and `(=out)`, in order. */
  operands?: IdentifierExpr[];
  /**
   * Set by the checker for operands naming a global: its linker name, type
   * and constness, keyed by the name as written.
   */
  globalOperands?: Record<
    string,
    { name: string; type: TypeNode; isConst: boolean }
  >;
}

export interface TryStmt extends ASTNode {
  kind: "Try";
  tryBlock: BlockStmt;
  catchClauses: CatchClause[];
}

export interface CatchClause extends ASTNode {
  kind: "CatchClause";
  variable: string | null; // null for catch-all
  type: TypeNode | null; // null for catch-all
  /** Set by the type checker for a clause that names the caught value. */
  bindingDeclaration?: VariableDecl;
  body: BlockStmt;
}

export interface RuntimeDeferCleanupStmt extends ASTNode {
  kind: "RuntimeDeferCleanup";
  ctxVal: string; // The register holding the context pointer
}

/**
 * Pops the defer node that lets a throw from a called function destroy an
 * `@[auto_destroy]` local. The node is a stack slot of the frame, so it is
 * unlinked but not freed.
 */
export interface UnwindNodePopStmt extends ASTNode {
  kind: "UnwindNodePop";
  node: string;
  /** Address of the local that the node destroys. */
  ownerAddress: string;
}

/** Destroys a temporary at the end of its statement if it was created. */
export interface TemporaryCleanupStmt extends ASTNode {
  kind: "TemporaryCleanup";
  /** Its defer node, which also holds its address. */
  node: string;
  thunk: string;
  /** Another value took it over, so it is only unlinked. */
  released: boolean;
}

export interface AutoDestroyStmt extends ASTNode {
  kind: "AutoDestroy";
  name: string;
  address: string;
  /**
   * Address of the local this cleanup belongs to. For the local's own
   * destructor it equals `address`; for an owned element or field it is the
   * enclosing local's address, so moving that local suppresses the whole
   * subtree rather than just the outermost destructor.
   */
  ownerAddress: string;
  type: TypeNode;
  method: FunctionDecl;
}

export interface ThrowStmt extends ASTNode {
  kind: "Throw";
  expression: Expression;
}

export interface SwitchStmt extends ASTNode {
  kind: "Switch";
  expression: Expression;
  cases: SwitchCase[];
  defaultCase?: BlockStmt;
}

export interface SwitchCase extends ASTNode {
  kind: "Case";
  value: Expression;
  body: BlockStmt;
}

export interface Program extends ASTNode {
  kind: "Program";
  statements: Statement[];
  comments?: Token[];
  /** Parser errors collected during error recovery */
  errors?: import("./CompilerError").CompilerError[];
}

export interface MetaType extends ASTNode {
  kind: "MetaType";
  type: TypeNode;
}
