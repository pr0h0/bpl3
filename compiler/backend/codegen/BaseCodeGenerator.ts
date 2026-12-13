import {
  type TargetConstantName,
  targetConstantValue,
} from "../../common/TargetConstants";
import { wasmTargetFeatures } from "./attributes/WasmTargetFeatures";
import { CompilerError, type SourceLocation } from "../../common/CompilerError";
import type * as AST from "../../common/AST";
import { DebugInfoGenerator } from "./DebugInfoGenerator";
import { getHostTargetTriple } from "../../common/HostTarget";

import { FunctionAttributeGroups } from "./attributes/FunctionAttributeGroups";
import {} from "../../middleend/BuiltinTypes";
import {
  parseTargetTriple,
  isWasmTargetArch,
  targetHasAnyComponent,
  targetHasComponent,
  type ParsedTargetTriple,
} from "../../common/TargetTriple";
import { encodeStringLiteral } from "../../common/StringEncoding";

export const EXTERN_SIGNATURE_CONFLICT_CODE = "BPL_EXTERN_SIGNATURE_CONFLICT";

export interface CodegenScope {
  deferred: AST.Statement[];
  isLoop: boolean;
  isFunction: boolean;
  isSwitch?: boolean;
  previousExceptionFrame?: string;
  /** A declaration keeps a view of a temporary: its block cleans up. */
  outlivesStatement?: boolean;
}

/**
 * Get the LLVM datalayout string for a given target triple.
 * Rejects unknown target triples instead of silently using the host layout.
 */
type TargetDataLayout = {
  family: string;
  matches: (target: ParsedTargetTriple) => boolean;
  layout: string;
};

const X86_64_LINUX_DATA_LAYOUT =
  "e-m:e-p270:32:32-p271:32:32-p272:64:64-i64:64-i128:128-f80:128-n8:16:32:64-S128";

const SUPPORTED_TARGET_DATA_LAYOUTS: TargetDataLayout[] = [
  {
    family: "x86_64 Linux x32",
    matches: (target) =>
      target.arch === "x86_64" &&
      targetHasComponent(target, "linux") &&
      targetHasComponent(target, "gnux32"),
    layout:
      "e-m:e-p:32:32-p270:32:32-p271:32:32-p272:64:64-i64:64-i128:128-f80:128-n8:16:32:64-S128",
  },
  {
    family: "x86_64 Linux",
    matches: (target) =>
      target.arch === "x86_64" && targetHasComponent(target, "linux"),
    layout: X86_64_LINUX_DATA_LAYOUT,
  },
  {
    family: "x86_64 macOS",
    matches: (target) =>
      target.arch === "x86_64" &&
      targetHasAnyComponent(target, ["darwin", "macos"]),
    layout:
      "e-m:o-p270:32:32-p271:32:32-p272:64:64-i64:64-f80:128-n8:16:32:64-S128",
  },
  {
    family: "AArch64 Linux",
    matches: (target) =>
      (target.arch === "aarch64" || target.arch === "arm64") &&
      targetHasComponent(target, "linux"),
    layout: "e-m:e-i8:8:32-i16:16:32-i64:64-i128:128-n32:64-S128",
  },
  {
    family: "AArch64 macOS",
    matches: (target) =>
      (target.arch === "aarch64" || target.arch === "arm64") &&
      targetHasAnyComponent(target, ["darwin", "macos"]),
    layout: "e-m:o-i64:64-i128:128-n32:64-S128",
  },
  {
    family: "i686 Linux",
    matches: (target) =>
      target.arch === "i686" && targetHasComponent(target, "linux"),
    layout:
      "e-m:e-p:32:32-p270:32:32-p271:32:32-p272:64:64-f64:32:64-f80:32-n8:16:32-S128",
  },
  {
    family: "x86_64 Windows",
    matches: (target) =>
      target.arch === "x86_64" && targetHasComponent(target, "windows"),
    layout:
      "e-m:w-p270:32:32-p271:32:32-p272:64:64-i64:64-f80:128-n8:16:32:64-S128",
  },
  {
    family: "wasm32",
    matches: (target) => target.arch === "wasm32",
    layout: "e-m:e-p:32:32-i64:64-n32:64-S128",
  },
  {
    family: "wasm64",
    matches: (target) => target.arch === "wasm64",
    layout: "e-m:e-p:64:64-i64:64-n32:64-S128",
  },
];

export function getSupportedCodegenTargetFamilies(): string[] {
  return SUPPORTED_TARGET_DATA_LAYOUTS.map((entry) => entry.family);
}

export function getSupportedCodegenTargetSummary(): string {
  return getSupportedCodegenTargetFamilies().join(", ");
}

function resolveDataLayoutForTarget(target?: string): string | undefined {
  const parsedTarget = parseTargetTriple(target ?? getHostTargetTriple());
  if (!parsedTarget) return undefined;

  return SUPPORTED_TARGET_DATA_LAYOUTS.find((entry) =>
    entry.matches(parsedTarget),
  )?.layout;
}

export function isSupportedCodegenTarget(target?: string): boolean {
  return resolveDataLayoutForTarget(target) !== undefined;
}

export function getUnsupportedCodegenTargetMessage(target: string): string {
  return `Unsupported target triple "${target}". Supported target families: ${getSupportedCodegenTargetSummary()}.`;
}

export function getDataLayoutForTarget(target?: string): string {
  const layout = resolveDataLayoutForTarget(target);
  if (layout !== undefined) return layout;
  return raiseUnsupportedTarget(target!);
}

function raiseUnsupportedTarget(target: string): never {
  throw new Error(getUnsupportedCodegenTargetMessage(target));
}

/**
 * Base class for the LLVM IR code generator hierarchy.
 *
 * Provides core LLVM infrastructure including module/builder management,
 * struct field layouts, VTable tracking, and target-specific configuration.
 *
 * @see ARCHITECTURE.md for the full inheritance hierarchy documentation
 *
 * @remarks
 * This is the root of a 14-level inheritance chain. Each subclass adds
 * code generation capabilities for different AST node types:
 * - StructEnumGenerator: struct/enum types
 * - TypeGenerator: type conversions
 * - ReflectionGenerator: typeof/sizeof operators
 * - ...up to StatementGenerator and CodeGenerator
 */
export class BaseCodeGenerator {
  protected stdLibPath?: string;
  protected useLinkOnceOdrForStdLib: boolean = false;
  protected target?: string;
  protected generateDwarf: boolean = false;
  protected skipRuntime: boolean = false;
  protected optimizationLevel: number = 0;
  protected treeShakeTopLevelFunctions: boolean = false;
  protected debugIrPath: string | false = false;
  protected debugInfoGenerator: DebugInfoGenerator;

  constructor(
    options: {
      stdLibPath?: string;
      useLinkOnceOdrForStdLib?: boolean;
      target?: string;
      dwarf?: boolean;
      skipRuntime?: boolean;
      optimizationLevel?: number;
      treeShakeTopLevelFunctions?: boolean;
      debugIrPath?: string | false;
      /** Clang flags of the build; wasm feature flags reach function attributes. */
      clangFlags?: readonly string[];
    } = {},
  ) {
    this.stdLibPath = options.stdLibPath;
    this.useLinkOnceOdrForStdLib = options.useLinkOnceOdrForStdLib || false;
    this.target = options.target ?? getHostTargetTriple();
    if (this.target !== undefined && !isSupportedCodegenTarget(this.target)) {
      raiseUnsupportedTarget(this.target);
    }
    this.generateDwarf = options.dwarf || false;
    this.skipRuntime = options.skipRuntime || false;
    const optimizationLevel = options.optimizationLevel ?? 0;
    if (![0, 1, 2, 3].includes(optimizationLevel)) {
      throw new Error(
        `Invalid optimization level "${optimizationLevel}". Use one of: 0, 1, 2, 3.`,
      );
    }
    this.optimizationLevel = optimizationLevel;
    this.treeShakeTopLevelFunctions =
      options.treeShakeTopLevelFunctions ?? false;
    this.debugIrPath =
      options.debugIrPath !== undefined
        ? options.debugIrPath
        : this.getDebugIrPathFromEnv();
    this.functionAttributeGroups = new FunctionAttributeGroups({
      preserveFramePointer: this.shouldPreserveFramePointers(),
      wasmTargetFeatures: isWasmTargetArch(this.target)
        ? wasmTargetFeatures(options.clangFlags)
        : [],
    });
    this.debugInfoGenerator = new DebugInfoGenerator(
      "unknown.bpl",
      this.target,
    );

    // Register built-in struct layouts
    this.registerBuiltinLayouts();
  }

  private getDebugIrPathFromEnv(): string | false {
    const value = process.env.BPL_DEBUG_IR;
    if (value === undefined) {
      return false;
    }
    const normalized = value.trim().toLowerCase();
    if (normalized === "0" || normalized === "false") {
      return false;
    }
    if (normalized === "1" || normalized === "true") {
      return "ir.ll";
    }
    return value;
  }

  protected shouldPreserveFramePointers(): boolean {
    return this.generateDwarf || this.optimizationLevel < 2;
  }

  protected registerBuiltinLayouts() {
    // Error layouts come from lib/errors.bpl through the implicit prelude.
  }

  protected registerBuiltinLayout(decl: AST.StructDecl) {
    const layout = new Map<string, number>();
    let index = 0;
    decl.members.forEach((m) => {
      if (m.kind === "StructField") {
        layout.set(m.name, index++);
      }
    });
    this.structLayouts.set(decl.name, layout);
    this.structMap.set(decl.name, decl);
  }

  protected output: string[] = [];
  protected declarationsOutput: string[] = []; // declarations like struct definitions
  protected currentFilePath: string = "unknown"; // Track current file for error reporting
  protected registerCount: number = 0;
  protected labelCount: number = 0;
  protected stackAllocCount: number = 0;
  protected stringLiterals: Map<string, string> = new Map(); // content -> global var name
  protected currentFunctionReturnType: AST.TypeNode | null = null;
  protected currentFunctionName: string | null = null;
  protected isMainWithVoidReturn: boolean = false;
  protected structLayouts: Map<string, Map<string, number>> = new Map();
  protected structMap: Map<string, AST.StructDecl> = new Map();
  protected structFieldListCache: Map<AST.StructDecl, AST.StructField[]> =
    new Map();
  protected sortedStructLayoutEntriesCache: Map<string, [string, number][]> =
    new Map();
  protected structFieldByNameCache: Map<
    AST.StructDecl,
    Map<string, AST.StructField>
  > = new Map();
  protected specMap: Map<string, AST.SpecDecl> = new Map();
  protected thunks: Set<string> = new Set();
  protected loopStack: { continueLabel: string; breakLabel: string }[] = [];
  protected scopeStack: CodegenScope[] = [];

  /** Values in registers that own a destructor and have no owner yet. */
  protected unownedValues = new Set<string>();
  /** The newest of them, with the expression that produced it. */
  protected newestUnowned?: {
    expr: AST.Expression;
    value: string;
    type: AST.TypeNode;
  };
  /** True while generating a value that a variable will keep. */
  protected storesViews = false;

  /**
   * `value` was spilled to `address` to be borrowed. If it is a fresh owning
   * value, nothing else will destroy it, so its statement has to.
   */
  protected adoptTemporary(
    _address: string,
    _value: string,
    _type: AST.TypeNode | undefined,
    _isView = false,
  ): void {}

  /**
   * The operand at `index` was evaluated and its new owner takes it once the
   * operands after it are. If it owns a destructor and one of those can throw,
   * it is kept as a temporary until `releaseHeld(held)`.
   */
  protected holdUnowned(
    _held: AST.TemporaryCleanupStmt[],
    _operands: readonly AST.Expression[],
    _index: number,
  ): void {}

  /** The held operands now belong to the value or call that uses them. */
  protected releaseHeld(_held: readonly AST.TemporaryCleanupStmt[]): void {}
  protected declaredFunctions: Set<string> = new Set();
  // The LLVM signature each external symbol was first declared with. A module
  // only sees its own `extern` line, so two modules can describe the same C
  // function differently; the first declaration is the one emitted, and a call
  // from the other module would then be made against a signature the callee
  // does not have. Recorded here so the mismatch is caught instead.
  protected externSignatures: Map<
    string,
    { returnType: string; parameters: string; location?: SourceLocation }
  > = new Map();
  protected globals: Set<string> = new Set();
  protected locals: Set<string> = new Set();
  protected localPointers: Map<string, string> = new Map(); // Track variable name -> pointer name mapping
  protected localTypes: Map<string, AST.TypeNode> = new Map(); // Track variable name -> declared type
  protected basicBlockNonNullPointers: Map<string, number> = new Map();
  protected basicBlockNonNullPointerExpressions: Map<string, number> =
    new Map();
  protected basicBlockCallStableNonNullPointerExpressions: Map<string, number> =
    new Map();
  protected basicBlockNonZeroIntegerExpressions?: Map<string, number>;
  protected currentFunctionAddressEscapedLocals: Set<string> = new Set();
  protected generatedStructs: Set<string> = new Set(); // Track generated monomorphized structs
  protected skippedStructs: Set<string> = new Set(); // Track structs that were skipped during generation (e.g. pointers)
  protected onReturn?: () => void;
  protected typeIdMap: Map<string, number> = new Map(); // Type name -> Type ID
  protected nextTypeId: number = 10; // Start user types at 10
  protected currentTypeMap: Map<string, AST.TypeNode> = new Map(); // For generic function instantiation
  protected pendingGenerations: (() => void)[] = [];
  protected emittedMemIsZero: boolean = false;
  /**
   * True while emitting a function marked `@[unchecked]`: bounds, null-pointer
   * and stack-depth checks are omitted from its body (BUG-822).
   */
  protected currentFunctionUnchecked = false;
  /**
   * True while emitting a function marked `@[nsw]`: signed integer `+`, `-`,
   * `*`, `<<`, `++`, `--` and negation carry LLVM `nsw`, so overflow there is
   * undefined instead of wrapping (BUG-967).
   */
  protected currentFunctionNoSignedWrap = false;

  /** The value of a target constant such as __TARGET_WASM__ (BUG-827). */
  protected targetConstantValue(name: TargetConstantName): boolean | number {
    const layout = getDataLayoutForTarget(this.target);
    const pointerBits = Number(/(?:^|-)p:(\d+):/.exec(layout)?.[1] ?? 64);
    return targetConstantValue(
      name,
      this.target ?? getHostTargetTriple(),
      pointerBits,
    );
  }
  /** Globals a loop may not read through a local copy (BUG-824). */
  protected unsnapshottableGlobals = new Set<AST.VariableDecl>();
  /** Local copies of globals that the loops being generated read. */
  protected loopGlobalSnapshots = new Map<AST.VariableDecl, string>();
  protected generatingFunctionBody: boolean = false; // Track if we're currently generating a function body
  protected deferMethodGeneration: boolean = false; // Defer method generation to avoid recursion
  protected resolvingMonomorphizedTypes: Set<string> = new Set(); // Track types currently being resolved to prevent re-entry
  protected enumVariants: Map<
    string,
    Map<string, { index: number; dataType?: AST.EnumVariantData }>
  > = new Map(); // Track enum variant info
  protected generatedEnums: Set<string> = new Set(); // Track generated monomorphized enums
  protected enumDeclMap: Map<string, AST.EnumDecl> = new Map(); // Track enum declarations
  protected enumDataSizes: Map<string, number> = new Map(); // Track enum data array sizes
  protected definedFunctions: Set<string> = new Set(); // Track functions defined in the current module
  /** Source file of each generated function and global, by symbol name. */
  readonly definitionFiles = new Map<string, string>();
  protected emittedFunctions: Set<string> = new Set(); // Track functions actually emitted to LLVM
  protected typeAliasMap: Map<string, AST.TypeAliasDecl> = new Map(); // Track type aliases
  protected vtableLayouts: Map<string, string[]> = new Map(); // StructName -> [MethodName]
  protected vtableEntrySimpleNameCache: Map<string, string | null> = new Map();
  protected vtableEntrySimpleNameCacheStructCount: number = -1;
  protected vtableGlobalNames: Map<string, string> = new Map(); // StructName -> @StructName_vtable
  protected functionAttributeGroups = new FunctionAttributeGroups();
  protected usedLlvmMemIntrinsics: Set<"memcpy" | "memmove" | "memset"> =
    new Set();

  protected resetLlvmAttributeGroups(): void {
    this.functionAttributeGroups.reset();
  }

  protected getFunctionAttributeGroupId(
    decl: AST.FunctionDecl,
  ): number | undefined {
    return this.functionAttributeGroups.getFunctionGroupId(decl);
  }

  protected getLlvmAttributeGroupOutput(): string {
    return this.functionAttributeGroups.render();
  }

  protected getStringLiteralPtr(content: string): string {
    if (!this.stringLiterals.has(content)) {
      const varName = `@.str.${this.stringLiterals.size}`;
      this.stringLiterals.set(content, varName);
    }
    const varName = this.stringLiterals.get(content)!;
    // The constant holds UTF-8 bytes (BUG-118); reference it with the same type.
    const len = this.getUtf8ByteLength(content) + 1;
    return `getelementptr inbounds ([${len} x i8], [${len} x i8]* ${varName}, i64 0, i64 0)`;
  }

  protected matchStack: {
    mergeLabel: string;
    retainedScopeDepth: number;
    resultType: string;
    resultTypeNode: AST.TypeNode;
    results: { value: string; label: string; type: string }[];
    /** A match statement yields nothing, so `return` leaves the function. */
    isStatementPosition: boolean;
  }[] = [];
  protected pendingLambdas: {
    name: string;
    expr: AST.LambdaExpr;
    typeMap: Map<string, AST.TypeNode>;
  }[] = [];
  /** Per-file ordinal that keeps lambda names unique across modules. */
  protected lambdaFileOrdinals = new Map<string, number>();

  /**
   * Create a CompilerError with proper location information
   */
  protected createError(
    message: string,
    node?: AST.ASTNode,
    hint?: string,
  ): CompilerError {
    const location = node?.location || {
      file: this.currentFilePath,
      startLine: 0,
      startColumn: 0,
      endLine: 0,
      endColumn: 0,
    };

    return new CompilerError(message, hint || "", location);
  }

  protected currentSubprogramId: number = -1;
  /** The function, or the block inside it, that new locations belong to. */
  protected currentDebugScopeId: number = -1;
  protected currentFunctionDebugLocation: SourceLocation | null = null;

  // setjmp/longjmp adds a return path that ordinary LLVM control flow cannot
  // describe. Keep memory accesses observable in functions with handlers so
  // catch blocks read updates made by the try body or unwinding callbacks.
  // Cover indirect accesses too: aliases can refer to the same stack locals.
  protected currentFunctionHasExceptionHandler = false;
  protected currentFunctionStackAllocations: string[] | undefined;

  protected allocateStackSlot(type: string, name = "temporary"): string {
    const pointer = `%${name}_ptr.${this.stackAllocCount++}`;
    const instruction = `  ${pointer} = alloca ${type}`;
    if (this.currentFunctionStackAllocations) {
      this.currentFunctionStackAllocations.push(instruction);
    } else {
      this.emit(instruction);
    }
    return pointer;
  }

  protected emit(line: string, node?: AST.ASTNode) {
    if (this.generateDwarf && this.currentSubprogramId !== -1) {
      // Explicit attachments (such as dbg.declare) already own their location.
      if (/,\s*!dbg\s*!\d+(?:\s*,|$)/.test(line)) {
        this.output.push(line);
        return;
      }
      const location =
        node?.location ??
        this.currentStatementLocation ??
        this.currentFunctionDebugLocation;
      const locId = location
        ? this.debugInfoGenerator.createLocation(
            location.startLine,
            location.startColumn || 0,
            this.currentDebugScopeId,
          )
        : -1;

      if (locId !== -1) {
        // Only attach debug info to instructions, not labels or braces
        const trimmed = line.trim();
        if (
          trimmed.endsWith(":") ||
          trimmed.startsWith("}") ||
          trimmed.startsWith("{") ||
          trimmed.startsWith("define") ||
          trimmed === ""
        ) {
          this.output.push(line);
        } else {
          this.output.push(`${line}, !dbg !${locId}`);
        }
      } else {
        this.output.push(line);
      }
    } else {
      this.output.push(line);
    }
  }

  protected currentStatementLocation: SourceLocation | null = null;

  protected clearBasicBlockPointerFacts(): void {
    this.basicBlockNonNullPointers.clear();
    this.basicBlockNonNullPointerExpressions.clear();
    this.basicBlockCallStableNonNullPointerExpressions.clear();
    this.basicBlockNonZeroIntegerExpressions?.clear();
  }

  protected clearBasicBlockPointerExpressionFact(expressionKey: string): void {
    this.clearBasicBlockExpressionFact(
      this.basicBlockNonNullPointerExpressions,
      expressionKey,
    );
    this.clearBasicBlockExpressionFact(
      this.basicBlockCallStableNonNullPointerExpressions,
      expressionKey,
    );
  }

  protected clearBasicBlockIntegerExpressionFact(expressionKey: string): void {
    if (this.basicBlockNonZeroIntegerExpressions === undefined) return;
    this.clearBasicBlockExpressionFact(
      this.basicBlockNonZeroIntegerExpressions,
      expressionKey,
    );
  }

  private clearBasicBlockExpressionFact(
    facts: Map<string, number>,
    expressionKey: string,
  ): void {
    const prefix = `${expressionKey}.`;
    const indexPrefix = `${expressionKey}[`;
    for (const key of Array.from(facts.keys())) {
      if (
        key === expressionKey ||
        key.startsWith(prefix) ||
        key.startsWith(indexPrefix)
      ) {
        facts.delete(key);
      }
    }
  }

  protected isBasicBlockPointerProvenNonNull(
    ptrVal: string,
    expressionKey?: string,
  ): boolean {
    const ptrProofIndex = this.basicBlockNonNullPointers.get(ptrVal);
    if (
      ptrProofIndex !== undefined &&
      !this.hasBasicBlockPointerBoundarySince(ptrProofIndex)
    ) {
      return true;
    }
    if (ptrProofIndex !== undefined) {
      this.basicBlockNonNullPointers.delete(ptrVal);
    }

    if (expressionKey === undefined) return false;
    const exprProofIndex =
      this.basicBlockNonNullPointerExpressions.get(expressionKey);
    if (
      exprProofIndex !== undefined &&
      !this.hasBasicBlockPointerBoundarySince(exprProofIndex)
    ) {
      return true;
    }
    if (exprProofIndex !== undefined) {
      this.basicBlockNonNullPointerExpressions.delete(expressionKey);
    }

    const stableExprProofIndex =
      this.basicBlockCallStableNonNullPointerExpressions.get(expressionKey);
    if (
      stableExprProofIndex !== undefined &&
      !this.hasBasicBlockPointerBoundarySince(stableExprProofIndex, true)
    ) {
      return true;
    }
    if (stableExprProofIndex !== undefined) {
      this.basicBlockCallStableNonNullPointerExpressions.delete(expressionKey);
    }
    return false;
  }

  protected markBasicBlockPointerNonNull(
    ptrVal: string,
    expressionKey?: string,
  ): void {
    const proofIndex = this.output.length;
    this.basicBlockNonNullPointers.set(ptrVal, proofIndex);
    if (expressionKey !== undefined) {
      this.basicBlockNonNullPointerExpressions.set(expressionKey, proofIndex);
      this.markCallStablePointerExpressionIfEligible(expressionKey, proofIndex);
    }
  }

  protected markBasicBlockPointerExpressionNonNull(
    expressionKey: string,
  ): void {
    const proofIndex = this.output.length;
    this.basicBlockNonNullPointerExpressions.set(expressionKey, proofIndex);
    this.markCallStablePointerExpressionIfEligible(expressionKey, proofIndex);
  }

  protected markBasicBlockPointerExpressionsNonNull(
    expressionKeys: readonly string[],
  ): void {
    if (expressionKeys.length === 0) return;
    const proofIndex = this.output.length;
    for (const expressionKey of expressionKeys) {
      this.basicBlockNonNullPointerExpressions.set(expressionKey, proofIndex);
      this.markCallStablePointerExpressionIfEligible(expressionKey, proofIndex);
    }
  }

  protected getValidBasicBlockPointerExpressionProofKeys(): string[] {
    if (
      this.basicBlockNonNullPointerExpressions.size === 0 &&
      this.basicBlockCallStableNonNullPointerExpressions.size === 0
    ) {
      return [];
    }

    const validKeys: string[] = [];
    const seenKeys = new Set<string>();
    for (const [expressionKey, proofIndex] of this
      .basicBlockNonNullPointerExpressions) {
      if (!this.hasBasicBlockPointerBoundarySince(proofIndex)) {
        validKeys.push(expressionKey);
        seenKeys.add(expressionKey);
      } else {
        this.basicBlockNonNullPointerExpressions.delete(expressionKey);
      }
    }
    for (const [expressionKey, proofIndex] of this
      .basicBlockCallStableNonNullPointerExpressions) {
      if (!this.hasBasicBlockPointerBoundarySince(proofIndex, true)) {
        if (!seenKeys.has(expressionKey)) {
          validKeys.push(expressionKey);
        }
      } else {
        this.basicBlockCallStableNonNullPointerExpressions.delete(
          expressionKey,
        );
      }
    }
    return validKeys;
  }

  protected isBasicBlockIntegerExpressionProvenNonZero(
    expressionKey: string,
  ): boolean {
    const facts = this.basicBlockNonZeroIntegerExpressions;
    if (facts === undefined) return false;

    const proofIndex = facts.get(expressionKey);
    if (
      proofIndex !== undefined &&
      !this.hasBasicBlockPointerBoundarySince(proofIndex)
    ) {
      return true;
    }
    if (proofIndex !== undefined) {
      facts.delete(expressionKey);
    }
    return false;
  }

  protected markBasicBlockIntegerExpressionNonZero(
    expressionKey: string,
  ): void {
    this.basicBlockNonZeroIntegerExpressions ??= new Map();
    this.basicBlockNonZeroIntegerExpressions.set(
      expressionKey,
      this.output.length,
    );
  }

  private hasBasicBlockPointerBoundarySince(
    startIndex: number,
    ignoreCallBoundaries = false,
  ): boolean {
    for (let i = startIndex; i < this.output.length; i++) {
      if (
        this.isBasicBlockPointerBoundaryLine(
          this.output[i]!,
          ignoreCallBoundaries,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  private isBasicBlockPointerBoundaryLine(
    line: string,
    ignoreCallBoundaries = false,
  ): boolean {
    const length = line.length;
    if (length === 0) return false;

    const first = line.charCodeAt(0);
    if (first !== 32 && first !== 9) {
      return line.charCodeAt(length - 1) === 58;
    }

    let index = 0;
    while (index < length) {
      const code = line.charCodeAt(index);
      if (code !== 32 && code !== 9) break;
      index++;
    }
    if (index >= length) return false;

    const code = line.charCodeAt(index);
    const isCallBoundary =
      (code === 99 && line.startsWith("call ", index)) ||
      (code === 37 && line.indexOf(" call ", index + 1) !== -1);
    return (
      (code === 98 && line.startsWith("br ", index)) ||
      (code === 114 && line.startsWith("ret ", index)) ||
      (code === 115 && line.startsWith("switch ", index)) ||
      (code === 117 && line.startsWith("unreachable", index)) ||
      (!ignoreCallBoundaries && isCallBoundary)
    );
  }

  private markCallStablePointerExpressionIfEligible(
    expressionKey: string,
    proofIndex: number,
  ): void {
    if (this.isCallStableLocalPointerExpressionKey(expressionKey)) {
      this.basicBlockCallStableNonNullPointerExpressions.set(
        expressionKey,
        proofIndex,
      );
    }
  }

  private isCallStableLocalPointerExpressionKey(
    expressionKey: string,
  ): boolean {
    if (!this.isSimpleIdentifierExpressionKey(expressionKey)) return false;
    if (!this.locals.has(expressionKey)) return false;
    if (this.globals.has(expressionKey)) return false;
    if (this.currentFunctionAddressEscapedLocals.has(expressionKey)) {
      return false;
    }

    const type = this.localTypes.get(expressionKey);
    return type?.kind === "BasicType" && type.pointerDepth > 0;
  }

  protected noteAddressEscapedLocalPointer(name: string): void {
    if (!this.locals.has(name)) return;

    const type = this.localTypes.get(name);
    if (type?.kind !== "BasicType" || type.pointerDepth === 0) return;

    this.currentFunctionAddressEscapedLocals.add(name);
    this.clearBasicBlockPointerExpressionFact(name);
  }

  private isSimpleIdentifierExpressionKey(expressionKey: string): boolean {
    if (expressionKey.length === 0) return false;

    const first = expressionKey.charCodeAt(0);
    if (!this.isIdentifierStartCode(first)) return false;

    for (let i = 1; i < expressionKey.length; i++) {
      if (!this.isIdentifierPartCode(expressionKey.charCodeAt(i))) {
        return false;
      }
    }
    return true;
  }

  private isIdentifierStartCode(code: number): boolean {
    return (
      code === 95 || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    );
  }

  private isIdentifierPartCode(code: number): boolean {
    return this.isIdentifierStartCode(code) || (code >= 48 && code <= 57);
  }

  protected noteNativeMainEntryPoint(): void {}

  protected emitDeclaration(line: string) {
    this.declarationsOutput.push(line);
  }

  // One symbol reaches the linker once, so every module that calls it has to
  // describe it the same way, including scalar ABI extension attributes.
  // Equivalent spellings such as `*void` and `string` still agree as i8*,
  // but signed and unsigned narrow arguments can have different C ABIs.
  protected recordExternSignature(
    name: string,
    returnType: string,
    parameters: string,
    location: SourceLocation,
  ) {
    const previous = this.externSignatures.get(name);
    if (!previous) {
      this.externSignatures.set(name, {
        returnType,
        parameters,
        location,
      });
      return;
    }

    // Preserve the legacy convention of discarding scalar C return values.
    // Aggregates may require a hidden result pointer, so treating an aggregate
    // result as void changes the call ABI rather than merely ignoring a value.
    const canDiscard = (type: string) =>
      type === "void" ||
      type.endsWith("*") ||
      /^(i\d+|float|double)$/.test(type);
    const returnsAgree =
      previous.returnType === returnType ||
      (previous.returnType === "void" && canDiscard(returnType)) ||
      (returnType === "void" && canDiscard(previous.returnType));

    if (returnsAgree && previous.parameters === parameters) {
      if (previous.returnType === "void" && returnType !== "void") {
        this.externSignatures.set(name, {
          returnType,
          parameters,
          location,
        });
      }
      return;
    }

    const where = previous.location?.file
      ? ` (first declared in ${previous.location.file})`
      : "";
    throw new CompilerError(
      `External function '${name}' is declared as '${previous.returnType} (${previous.parameters})'${where} and as '${returnType} (${parameters})' here.`,
      `Only one '${name}' reaches the linker, so a call made through the other signature would not match it. Declare this external function identically everywhere, or import the shared declaration.`,
      location,
      EXTERN_SIGNATURE_CONFLICT_CODE,
    );
  }

  protected formatFunctionDeclarationParameters(
    paramTypes: string[],
    isVariadic: boolean,
  ): string {
    if (!isVariadic) return paramTypes.join(", ");
    if (paramTypes.length === 0) return "...";
    return `${paramTypes.join(", ")}, ...`;
  }

  protected getKnownExternReturnAttributes(
    targetName: string,
    retTypeStr: string,
    paramTypes: string[],
    funcType: AST.FunctionTypeNode,
    isExtern: boolean,
  ): string {
    if (
      this.isCompatibleMallocExtern(
        targetName,
        retTypeStr,
        paramTypes,
        funcType,
        isExtern,
      )
    ) {
      return "noalias ";
    }
    return "";
  }

  protected getKnownExternFunctionAttributes(
    targetName: string,
    retTypeStr: string,
    paramTypes: string[],
    funcType: AST.FunctionTypeNode,
    isExtern: boolean,
  ): string {
    if (
      this.isCompatibleMallocExtern(
        targetName,
        retTypeStr,
        paramTypes,
        funcType,
        isExtern,
      )
    ) {
      return " allocsize(0)";
    }
    return "";
  }

  private isCompatibleMallocExtern(
    targetName: string,
    retTypeStr: string,
    paramTypes: string[],
    funcType: AST.FunctionTypeNode,
    isExtern: boolean,
  ): boolean {
    return (
      isExtern &&
      targetName === "malloc" &&
      !funcType.isVariadic &&
      retTypeStr.endsWith("*") &&
      paramTypes.length === 1 &&
      /^i\d+$/.test(paramTypes[0]!)
    );
  }

  // Add a method to register external layouts (to be called by the driver/compiler)
  public registerStructLayout(name: string, layout: Map<string, number>) {
    this.structLayouts.set(name, layout);
    this.sortedStructLayoutEntriesCache.delete(name);
  }

  protected getSortedStructLayoutEntries(
    structName: string,
    layout: Map<string, number>,
  ): [string, number][] {
    const cached = this.sortedStructLayoutEntriesCache.get(structName);
    if (cached) {
      return cached;
    }

    const sortedEntries = Array.from(layout.entries()).sort(
      (a, b) => a[1] - b[1],
    );
    this.sortedStructLayoutEntriesCache.set(structName, sortedEntries);
    return sortedEntries;
  }

  protected getStructFieldByName(
    decl: AST.StructDecl,
    fieldName: string,
  ): AST.StructField | undefined {
    let fieldByName = this.structFieldByNameCache.get(decl);
    if (!fieldByName) {
      fieldByName = new Map<string, AST.StructField>();
      for (const member of decl.members) {
        if (member.kind === "StructField") {
          fieldByName.set(member.name, member);
        }
      }
      this.structFieldByNameCache.set(decl, fieldByName);
    }

    return fieldByName.get(fieldName);
  }

  protected newRegister(): string {
    return `%${this.registerCount++}`;
  }

  protected newLabel(name: string): string {
    return `${name}.${this.labelCount++}`;
  }

  protected emitNullObjectTrap(
    trapLabel: string,
    funcName: string,
    accessExpr: string,
  ): void {
    this.emit(`${trapLabel}:`);
    const msg = `\n*** NULL OBJECT ACCESS ***\nFunction: ${funcName}\nExpression: ${accessExpr}\nAttempted to access member/index of null object\n\n`;
    if (!this.stringLiterals.has(msg)) {
      this.stringLiterals.set(
        msg,
        `@.null_err_msg.${this.stringLiterals.size}`,
      );
    }
    const msgVar = this.stringLiterals.get(msg)!;
    const msgLen = this.getUtf8ByteLength(msg) + 1;

    this.emit(
      `  call void @__bpl_write_stderr(i8* getelementptr inbounds ([${msgLen} x i8], [${msgLen} x i8]* ${msgVar}, i64 0, i64 0))`,
    );
    this.emit(`  call void @exit(i32 1)`);
    this.emit(`  unreachable`);
  }

  protected escapeString(str: string): string {
    // Encode together so UTF-16 surrogate pairs become one UTF-8 code point.
    let result = "";
    for (const byte of encodeStringLiteral(str)) {
      if (byte >= 32 && byte <= 126 && byte !== 34 && byte !== 92) {
        result += String.fromCharCode(byte);
      } else {
        result += "\\" + byte.toString(16).toUpperCase().padStart(2, "0");
      }
    }
    return result;
  }

  // BUG-118: Calculate actual UTF-8 byte length for LLVM string constants
  // This needs to match what escapeString produces
  protected getUtf8ByteLength(str: string): number {
    return encodeStringLiteral(str).length;
  }

  protected isTerminator(line: string): boolean {
    let index = 0;
    if (line.charCodeAt(0) === 32 && line.charCodeAt(1) === 32) {
      index = 2;
    }
    while (index < line.length) {
      const code = line.charCodeAt(index);
      if (code !== 32 && code !== 9 && code !== 10 && code !== 13) break;
      index++;
    }

    switch (line.charCodeAt(index)) {
      case 114:
        return line.startsWith("ret ", index);
      case 98:
        return line.startsWith("br ", index);
      case 115:
        return line.startsWith("switch ", index);
      case 117:
        return (
          line.startsWith("unreachable", index) &&
          (line.length === index + 11 || line.charCodeAt(index + 11) === 44)
        );
      default:
        return false;
    }
  }
}
