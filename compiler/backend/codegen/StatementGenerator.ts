/**
 * Handles control flow statement code generation.
 *
 * Generates code for:
 * - If/else statements
 * - Loop statements (for, while, infinite loop)
 * - Switch/case statements
 * - Return statements
 * - Variable declarations (local)
 * - Block statements with scope management
 * - Break/continue statements
 * - Expression statements
 *
 * @extends AsmGenerator
 * @see ARCHITECTURE.md for the full inheritance hierarchy
 */
import { evaluateTargetCondition } from "../../common/TargetConstants";
import { findLoopGlobalSnapshots } from "./LoopGlobalSnapshots";
import { isRuntimeHelperName } from "./TypeGenerator";
import * as AST from "../../common/AST";
import { CompilerError } from "../../common/CompilerError";
import { codeGenLog } from "../../common/Logger";
import { TokenType } from "../../frontend/TokenType";
import { lowerImplicitConversion } from "../../middleend/lowering/ImplicitConversions";
import { AsmGenerator } from "./AsmGenerator";
import type { CodegenScope } from "./BaseCodeGenerator";
import type { LambdaCaptures } from "./StructEnumGenerator";

const LLVM_STACKSAVE_INTRINSIC = "llvm.stacksave";
const EMPTY_POINTER_EXPRESSION_PROOFS: readonly string[] = [];

type NullGuardProof = {
  expressionKey: string;
  nonNullWhenCondition: boolean;
};

/** Whether evaluating this operand runs no code that could throw. */
function cannotThrow(expr: AST.Expression): boolean {
  switch (expr.kind) {
    case "Literal":
    case "Identifier":
    case "Sizeof":
    case "LambdaExpression":
      return true;
    case "Group":
      return cannotThrow(expr.expression);
    case "StructLiteral":
      return expr.fields.every((field) => cannotThrow(field.value));
    case "ArrayLiteral":
    case "TupleLiteral":
      return expr.elements.every(cannotThrow);
    default:
      return false;
  }
}

export abstract class StatementGenerator extends AsmGenerator {
  protected switchStack: { labels: string[]; activeIndex: number }[] = [];
  protected currentFunctionEmitsStackFrameHooks = true;
  protected currentFunctionUsesAllocaStackLimitProbe = false;
  private currentFunctionIsCExport = false;
  private structDefaultInitializationRequiredCache: Map<string, boolean> =
    new Map();
  private destroyMethodCache: Map<AST.StructDecl, AST.FunctionDecl | null> =
    new Map();

  protected clearDefaultValueCaches(): void {
    this.structDefaultInitializationRequiredCache.clear();
    this.destroyMethodCache.clear();
  }

  protected noteGeneratedMainArgcStore(): void {}

  protected noteGeneratedMainArgvStore(): void {}

  private getStructDeclForAutoDestroy(
    typeNode: AST.TypeNode | undefined,
  ): AST.StructDecl | undefined {
    if (!typeNode || typeNode.kind !== "BasicType") return undefined;
    if (typeNode.pointerDepth !== 0 || typeNode.arrayDimensions.length > 0) {
      return undefined;
    }

    if (
      typeNode.resolvedDeclaration &&
      typeNode.resolvedDeclaration.kind === "StructDecl"
    ) {
      return typeNode.resolvedDeclaration as AST.StructDecl;
    }

    return this.structMap.get(typeNode.name);
  }

  /**
   * The destructor that destroying a value of this type runs, and the struct
   * that declares it: its own `destroy`, or the nearest one it inherits. An
   * override of an `@[auto_destroy]` method runs automatically too.
   */
  private findAutoDestroyMethod(
    typeNode: AST.TypeNode | undefined,
  ): { method: AST.FunctionDecl; owner: AST.TypeNode } | undefined {
    let destructor: ReturnType<typeof this.findAutoDestroyMethod>;
    for (
      let current = typeNode;
      current;
      current = this.getParentStructType(current)
    ) {
      const method = this.getDestroyMethod(
        this.getStructDeclForAutoDestroy(current),
      );
      if (!method) continue;
      destructor ??= { method, owner: current };
      if (method.attributes.some((attr) => attr.name === "auto_destroy")) {
        return destructor;
      }
    }
    return undefined;
  }

  private getDestroyMethod(
    structDecl: AST.StructDecl | undefined,
  ): AST.FunctionDecl | undefined {
    // The root struct's `destroy` does nothing.
    if (!structDecl || structDecl.name === "Type") return undefined;
    const cached = this.destroyMethodCache.get(structDecl);
    if (cached !== undefined) return cached ?? undefined;

    const method = structDecl.members.find(
      (member): member is AST.FunctionDecl => {
        if (member.kind !== "FunctionDecl" || member.name !== "destroy") {
          return false;
        }
        const thisParam = member.params[0];
        return (
          member.params.length === 1 &&
          thisParam?.name === "this" &&
          thisParam.type.kind === "BasicType" &&
          thisParam.type.name === structDecl.name &&
          thisParam.type.pointerDepth === 1
        );
      },
    );
    this.destroyMethodCache.set(structDecl, method ?? null);
    return method;
  }

  private findInheritedDestructor(
    structDecl: AST.StructDecl,
  ): { method: AST.FunctionDecl; owner: AST.TypeNode } | undefined {
    let owner = this.concreteAutoDestroyType(
      structDecl.inheritanceList.find((inherited) =>
        this.getStructDeclForAutoDestroy(inherited),
      ),
    );
    while (owner) {
      const method = this.getDestroyMethod(
        this.getStructDeclForAutoDestroy(owner),
      );
      if (method) return { method, owner };
      owner = this.getParentStructType(owner);
    }
    return undefined;
  }

  private emitParentDestroy(
    inherited: { method: AST.FunctionDecl; owner: AST.TypeNode },
    destroy: AST.FunctionDecl,
  ): void {
    const { method, owner } = inherited;
    const thisType = this.resolveType(
      (destroy.resolvedType as AST.FunctionTypeNode).paramTypes[0]!,
    );
    const thisPointer = this.newRegister();
    this.emit(
      `  ${thisPointer} = load ${thisType}, ${thisType}* ${this.localPointers.get(destroy.params[0]!.name)!}`,
    );
    const receiver = this.newRegister();
    this.emit(
      `  ${receiver} = bitcast ${thisType} ${thisPointer} to ${this.resolveType(owner)}*`,
    );
    this.generateAutoDestroy({
      kind: "AutoDestroy",
      name: "parent",
      address: receiver,
      ownerAddress: receiver,
      type: owner,
      method,
      location: destroy.location,
    } as AST.AutoDestroyStmt);
  }

  /** The parent struct of this use of a struct type, with its arguments. */
  private getParentStructType(
    typeNode: AST.TypeNode,
  ): AST.TypeNode | undefined {
    const structDecl = this.getStructDeclForAutoDestroy(typeNode);
    if (!structDecl || typeNode.kind !== "BasicType") return undefined;
    const parent = structDecl.inheritanceList.find((inherited) =>
      this.getStructDeclForAutoDestroy(inherited),
    );
    if (!parent || structDecl.genericParams.length === 0) return parent;
    const typeMap = new Map<string, AST.TypeNode>();
    structDecl.genericParams.forEach((parameter, index) => {
      const argument = typeNode.genericArgs[index];
      if (argument) typeMap.set(parameter.name, argument);
    });
    return this.substituteType(parent, typeMap);
  }

  private getAutoDestroyMethodType(
    method: AST.FunctionDecl,
    typeNode: AST.TypeNode,
  ): AST.FunctionTypeNode {
    let methodType = method.resolvedType as AST.FunctionTypeNode;
    const structDecl = this.getStructDeclForAutoDestroy(typeNode);

    if (
      structDecl &&
      typeNode.kind === "BasicType" &&
      structDecl.genericParams.length > 0 &&
      typeNode.genericArgs.length > 0
    ) {
      const typeMap = new Map<string, AST.TypeNode>();
      for (let i = 0; i < structDecl.genericParams.length; i++) {
        const arg = typeNode.genericArgs[i];
        if (arg) {
          typeMap.set(structDecl.genericParams[i]!.name, arg);
        }
      }
      methodType = this.substituteType(
        methodType,
        typeMap,
      ) as AST.FunctionTypeNode;
    }

    return methodType;
  }

  /**
   * The fields of a struct type as seen at this use, with the type arguments
   * of a generic instantiation substituted into the field types.
   */
  private getAutoDestroyFields(
    typeNode: AST.BasicTypeNode,
    structDecl: AST.StructDecl,
  ): { name: string; type: AST.TypeNode | undefined }[] {
    const typeMap = new Map<string, AST.TypeNode>();
    for (let i = 0; i < structDecl.genericParams.length; i++) {
      const arg = typeNode.genericArgs[i];
      if (arg) typeMap.set(structDecl.genericParams[i]!.name, arg);
    }

    return this.getAllStructFields(structDecl).map((field) => {
      const fieldType = this.getStructFieldStorageType(field);
      return {
        name: field.name,
        type:
          typeMap.size > 0 && fieldType
            ? this.substituteType(fieldType, typeMap)
            : fieldType,
      };
    });
  }

  /**
   * Identifies one instantiation exactly, so the cycle guard is per-use. The
   * arguments are rendered at every depth: a key built from argument names
   * alone gives `Box<Box<Resource>>` and its own field the same identity, and
   * the guard then mistakes the field for a cycle and skips its destructor.
   */
  private autoDestroyVisitKey(typeNode: AST.TypeNode | undefined): string {
    if (!typeNode) return "?";
    if (typeNode.kind === "TupleType") {
      return `(${(typeNode as AST.TupleTypeNode).types
        .map((element) => this.autoDestroyVisitKey(element))
        .join(",")})`;
    }
    if (typeNode.kind !== "BasicType") return typeNode.kind;

    const basic = typeNode as AST.BasicTypeNode;
    const args = (basic.genericArgs ?? []).length
      ? `<${(basic.genericArgs ?? [])
          .map((arg) => this.autoDestroyVisitKey(arg))
          .join(",")}>`
      : "";
    const dimensions = (basic.arrayDimensions ?? [])
      .map((dimension) => (dimension === null ? "[]" : `[${dimension}]`))
      .join("");
    return `${"*".repeat(basic.pointerDepth)}${basic.name}${args}${dimensions}`;
  }

  /**
   * Resolves a type parameter to the argument of the instantiation being
   * generated, so a local declared as `T` in a generic function is destroyed
   * when the `T` of this instance owns a destructor.
   */
  private concreteAutoDestroyType(
    typeNode: AST.TypeNode | undefined,
  ): AST.TypeNode | undefined {
    if (!typeNode || this.currentTypeMap.size === 0) return typeNode;
    return this.substituteType(typeNode, this.currentTypeMap);
  }

  /**
   * True when destroying a value of this type runs anything: its own
   * `@[auto_destroy]` method, or one belonging to something it owns.
   */
  private destructorScan = { structs: -1, found: false };

  /** Whether any struct in the program has an `@[auto_destroy]` method. */
  protected hasDestructors(): boolean {
    const scan = this.destructorScan;
    if (!scan.found && scan.structs !== this.structMap.size) {
      scan.structs = this.structMap.size;
      scan.found = [...this.structMap.values()].some((declaration) =>
        declaration.members.some(
          (member) =>
            member.kind === "FunctionDecl" &&
            member.attributes.some((attr) => attr.name === "auto_destroy"),
        ),
      );
    }
    return scan.found;
  }

  /**
   * Runs `run`, which evaluates one full expression, and then destroys the
   * temporaries it created, last one first. Control that leaves the
   * expression early destroys the ones created so far.
   */
  protected withTemporaries<T>(run: () => T): T {
    if (!this.hasDestructors()) return run();
    const scope: CodegenScope = {
      deferred: [],
      isLoop: false,
      isFunction: false,
    };
    const storesViews = this.storesViews;
    this.storesViews = false;
    this.scopeStack.push(scope);
    let result: T;
    try {
      result = run();
    } finally {
      this.scopeStack.pop();
      this.storesViews = storesViews;
    }
    if (
      scope.deferred.length === 0 ||
      this.isTerminator(this.output[this.output.length - 1] || "")
    ) {
      return result;
    }
    const block = this.scopeStack[this.scopeStack.length - 1];
    if (scope.outlivesStatement && block) {
      block.deferred.push(...scope.deferred);
    } else {
      this.emitScopeCleanup(scope);
    }
    return result;
  }

  protected override adoptTemporary(
    address: string,
    value: string,
    type: AST.TypeNode | undefined,
    isView = false,
  ): void {
    if (!type || !this.unownedValues.delete(value)) return;
    const scope = this.scopeStack[this.scopeStack.length - 1];
    if (!scope || !this.currentFunctionStackAllocations) return;
    const location = type.location;
    const { node, thunk } = this.pushUnwindNode(address, type, location);
    // The temporary may belong to a branch that does not run, so its node
    // tells whether it is live: the last field is 0 until it is pushed.
    this.currentFunctionStackAllocations.push(
      `  ${node}.live = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* ${node}, i32 0, i32 3`,
      `  store i64 0, i64* ${node}.live`,
    );
    scope.deferred.push({
      kind: "TemporaryCleanup",
      node,
      thunk,
      released: false,
      location,
    } as unknown as AST.Statement);
    if (isView && this.storesViews) scope.outlivesStatement = true;
  }

  protected override holdUnowned(
    held: AST.TemporaryCleanupStmt[],
    operands: readonly AST.Expression[],
    index: number,
  ): void {
    const newest = this.newestUnowned;
    let operand = operands[index]!;
    while (operand.kind === "Group") operand = operand.expression;
    if (
      newest?.expr !== operand ||
      !this.unownedValues.has(newest.value) ||
      operands.slice(index + 1).every(cannotThrow)
    ) {
      return;
    }
    const deferred = this.scopeStack.at(-1)?.deferred ?? [];
    const registered = deferred.length;
    this.spillUnowned(newest.value, newest.type);
    if (deferred.length > registered) {
      held.push(deferred.at(-1) as unknown as AST.TemporaryCleanupStmt);
    }
  }

  protected override releaseHeld(
    held: readonly AST.TemporaryCleanupStmt[],
  ): void {
    for (const cleanup of held) {
      cleanup.released = true;
      this.disableUnwindNode(cleanup.node);
    }
  }

  protected generateTemporaryCleanup(stmt: AST.TemporaryCleanupStmt): void {
    const live = this.newRegister();
    this.emit(`  ${live} = load i64, i64* ${stmt.node}.live`);
    const created = this.newRegister();
    this.emit(`  ${created} = icmp ne i64 ${live}, 0`);
    const destroyLabel = this.newLabel("temporary.destroy");
    const endLabel = this.newLabel("temporary.end");
    this.emit(`  br i1 ${created}, label %${destroyLabel}, label %${endLabel}`);
    this.emit(`${destroyLabel}:`);
    this.popUnwindNode(stmt.node);
    this.emit(`  store i64 0, i64* ${stmt.node}.live`);
    if (!stmt.released) {
      const contextPointer = this.newRegister();
      this.emit(
        `  ${contextPointer} = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* ${stmt.node}, i32 0, i32 1`,
      );
      const context = this.newRegister();
      this.emit(`  ${context} = load i8*, i8** ${contextPointer}`);
      this.emit(`  call void @${stmt.thunk}(i8* ${context})`);
    }
    this.emit(`  br label %${endLabel}`);
    this.emit(`${endLabel}:`);
  }

  protected ownsAutoDestroy(
    type: AST.TypeNode | undefined,
    visiting: Set<string> = new Set(),
  ): boolean {
    const typeNode = this.concreteAutoDestroyType(type);
    if (typeNode && typeNode.kind === "TupleType") {
      return (typeNode as AST.TupleTypeNode).types.some((element) =>
        this.ownsAutoDestroy(element, visiting),
      );
    }
    if (!typeNode || typeNode.kind !== "BasicType") return false;
    if (typeNode.pointerDepth > 0) return false;
    if (typeNode.arrayDimensions.length > 0) {
      // A slice borrows its elements, so it owns nothing to destroy; a fixed
      // array is storage of its own.
      if (typeNode.arrayDimensions[0] === null) return false;
      return this.ownsAutoDestroy(
        { ...typeNode, arrayDimensions: [] },
        visiting,
      );
    }
    if (this.findAutoDestroyMethod(typeNode)) return true;

    const structDecl = this.getStructDeclForAutoDestroy(typeNode);
    if (!structDecl) return false;
    const key = this.autoDestroyVisitKey(typeNode);
    if (visiting.has(key)) return false;
    visiting.add(key);
    const owns = this.getAutoDestroyFields(typeNode, structDecl).some((field) =>
      this.ownsAutoDestroy(field.type, visiting),
    );
    visiting.delete(key);
    return owns;
  }

  /**
   * Registers cleanup for a value local: its own destructor, then the
   * destructors of the array elements and fields it owns. Element and field
   * addresses are computed here, where the storage is in scope.
   */
  private registerAutoDestroy(
    name: string,
    address: string,
    declaredType: AST.TypeNode | undefined,
    location: AST.ASTNode["location"],
  ): void {
    const scope = this.scopeStack[this.scopeStack.length - 1];
    if (!scope) return;
    const before = scope.deferred.length;
    this.registerAutoDestroyEntries(name, address, declaredType, location);
    if (scope.deferred.length === before) return;
    this.registerUnwindNode(address, declaredType!, location);
  }

  /** Thunks that destroy a local of one type during unwinding, by name. */
  private unwindThunks = new Map<string, string>();
  protected pendingUnwindThunks: {
    name: string;
    type: AST.TypeNode;
    llvmType: string;
    typeMap: Map<string, AST.TypeNode>;
    location: AST.ASTNode["location"];
  }[] = [];
  private unwindNoopEmitted = false;

  /**
   * A throw in a called function cannot see this frame's static cleanup, so
   * each owning local also gets a defer node on the runtime stack, like
   * `defer`. Its callback is a thunk that destroys the local in place. The
   * node lives in this frame's entry block; normal exits pop it before the
   * static cleanup runs, and the unwinder skips freeing it (flag 1).
   */
  private registerUnwindNode(
    address: string,
    declaredType: AST.TypeNode,
    location: AST.ASTNode["location"],
  ): void {
    const { node } = this.pushUnwindNode(address, declaredType, location);
    this.scopeStack[this.scopeStack.length - 1]!.deferred.push({
      kind: "UnwindNodePop",
      node,
      ownerAddress: address,
      location,
    } as unknown as AST.Statement);
  }

  /** A function that destroys a value of this type through an `i8*`. */
  protected getDestroyThunk(
    declaredType: AST.TypeNode,
    location: AST.ASTNode["location"],
  ): { thunk: string; llvmType: string } {
    const typeNode = this.concreteAutoDestroyType(declaredType)!;
    const llvmType = this.resolveType(typeNode);
    let thunk = this.unwindThunks.get(llvmType);
    if (!thunk) {
      thunk = `__bpl_unwind_destroy.${this.unwindThunks.size}.${llvmType.replace(/[^A-Za-z0-9_.]/g, "_")}`;
      this.unwindThunks.set(llvmType, thunk);
      this.pendingUnwindThunks.push({
        name: thunk,
        type: typeNode,
        llvmType,
        typeMap: new Map(this.currentTypeMap),
        location,
      });
    }
    return { thunk, llvmType };
  }

  private pushUnwindNode(
    address: string,
    declaredType: AST.TypeNode,
    location: AST.ASTNode["location"],
  ): { node: string; thunk: string } {
    const { thunk, llvmType } = this.getDestroyThunk(declaredType, location);
    const node = this.allocateStackSlot(
      "%struct.__bpl_DeferNode",
      "unwind_node",
    );
    const field = (index: number) => {
      const pointer = this.newRegister();
      this.emit(
        `  ${pointer} = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* ${node}, i32 0, i32 ${index}`,
      );
      return pointer;
    };
    this.emit(
      `  store i8* bitcast (void (i8*)* @${thunk} to i8*), i8** ${field(0)}`,
    );
    const context = this.newRegister();
    this.emit(`  ${context} = bitcast ${llvmType}* ${address} to i8*`);
    this.emit(`  store i8* ${context}, i8** ${field(1)}`);
    const top = this.newRegister();
    this.emit(
      `  ${top} = load %struct.__bpl_DeferNode*, %struct.__bpl_DeferNode** @defer_top`,
    );
    this.emit(
      `  store %struct.__bpl_DeferNode* ${top}, %struct.__bpl_DeferNode** ${field(2)}`,
    );
    this.emit(`  store i64 1, i64* ${field(3)}`);
    this.emit(
      `  store %struct.__bpl_DeferNode* ${node}, %struct.__bpl_DeferNode** @defer_top`,
    );
    return { node, thunk };
  }

  protected generateUnwindNodePop(stmt: AST.UnwindNodePopStmt): void {
    this.popUnwindNode(stmt.node);
  }

  private popUnwindNode(node: string): void {
    const nextPointer = this.newRegister();
    this.emit(
      `  ${nextPointer} = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* ${node}, i32 0, i32 2`,
    );
    const next = this.newRegister();
    this.emit(
      `  ${next} = load %struct.__bpl_DeferNode*, %struct.__bpl_DeferNode** ${nextPointer}`,
    );
    this.emit(
      `  store %struct.__bpl_DeferNode* ${next}, %struct.__bpl_DeferNode** @defer_top`,
    );
  }

  /** Keeps a node on the stack but makes the unwinder's call do nothing. */
  private disableUnwindNode(node: string): void {
    if (!this.unwindNoopEmitted) {
      this.unwindNoopEmitted = true;
      this.emitDeclaration(
        "define internal void @__bpl_unwind_noop(i8* %ctx) {\nentry:\n  ret void\n}",
      );
    }
    const funcPointer = this.newRegister();
    this.emit(
      `  ${funcPointer} = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* ${node}, i32 0, i32 0`,
    );
    this.emit(
      `  store i8* bitcast (void (i8*)* @__bpl_unwind_noop to i8*), i8** ${funcPointer}`,
    );
  }

  /** Emits the thunks requested by `registerUnwindNode`. */
  protected generatePendingUnwindThunks(): void {
    while (this.pendingUnwindThunks.length > 0) {
      const thunk = this.pendingUnwindThunks.shift()!;
      const saved = {
        registerCount: this.registerCount,
        labelCount: this.labelCount,
        stackAllocCount: this.stackAllocCount,
        stackAllocations: this.currentFunctionStackAllocations,
        typeMap: this.currentTypeMap,
        scopeStack: this.scopeStack,
        subprogram: this.currentSubprogramId,
        debugScope: this.currentDebugScopeId,
        handler: this.currentFunctionHasExceptionHandler,
        unownedValues: this.unownedValues,
      };
      try {
        this.registerCount = 0;
        this.labelCount = 0;
        this.stackAllocCount = 0;
        this.currentFunctionStackAllocations = [];
        this.currentFunctionHasExceptionHandler = false;
        this.currentTypeMap = thunk.typeMap;
        this.unownedValues = new Set();
        this.currentSubprogramId = -1;
        this.scopeStack = [{ deferred: [], isLoop: false, isFunction: true }];
        this.emit(`define internal void @${thunk.name}(i8* %ctx) {`);
        this.emit("entry:");
        const allocationIndex = this.output.length;
        this.emit("");
        const address = this.newRegister();
        this.emit(`  ${address} = bitcast i8* %ctx to ${thunk.llvmType}*`);
        this.registerAutoDestroyEntries(
          "unwind",
          address,
          thunk.type,
          thunk.location,
        );
        this.emitDeferredStatements(this.scopeStack[0]!.deferred);
        this.emit("  ret void");
        this.output[allocationIndex] =
          this.currentFunctionStackAllocations.join("\n");
        this.emit("}");
        this.emit("");
      } finally {
        this.registerCount = saved.registerCount;
        this.labelCount = saved.labelCount;
        this.stackAllocCount = saved.stackAllocCount;
        this.currentFunctionStackAllocations = saved.stackAllocations;
        this.currentTypeMap = saved.typeMap;
        this.scopeStack = saved.scopeStack;
        this.currentSubprogramId = saved.subprogram;
        this.currentDebugScopeId = saved.debugScope;
        this.currentFunctionHasExceptionHandler = saved.handler;
        this.unownedValues = saved.unownedValues;
      }
    }
  }

  /** Registers the destructors of a value and of everything it owns. */
  private registerAutoDestroyEntries(
    name: string,
    address: string,
    declaredType: AST.TypeNode | undefined,
    location: AST.ASTNode["location"],
    ownerAddress: string = address,
  ): void {
    const typeNode = this.concreteAutoDestroyType(declaredType);
    if (this.scopeStack.length === 0 || !typeNode) return;
    if (!this.ownsAutoDestroy(typeNode)) return;

    if (
      typeNode.kind === "BasicType" &&
      typeNode.arrayDimensions.length > 0 &&
      typeNode.pointerDepth === 0
    ) {
      this.registerArrayElementAutoDestroy(
        name,
        address,
        typeNode,
        location,
        ownerAddress,
      );
      return;
    }

    // A tuple lowers to a plain aggregate, so its elements are reached the same
    // way a struct's fields are.
    if (typeNode.kind === "TupleType") {
      const tupleType = this.resolveType(typeNode);
      (typeNode as AST.TupleTypeNode).types.forEach((elementType, index) => {
        if (!this.ownsAutoDestroy(elementType)) return;
        const elementAddress = this.newRegister();
        this.emit(
          `  ${elementAddress} = getelementptr inbounds ${tupleType}, ${tupleType}* ${address}, i32 0, i32 ${index}`,
        );
        this.registerAutoDestroyEntries(
          `${name}.${index}`,
          elementAddress,
          elementType,
          location,
          ownerAddress,
        );
      });
      return;
    }

    // Cleanup runs in reverse registration order, so the owned fields are
    // registered first: the value's own destructor observes its fields intact,
    // and the fields are then destroyed in reverse declaration order.
    const structDecl = this.getStructDeclForAutoDestroy(typeNode);
    if (structDecl && typeNode.kind === "BasicType") {
      const structType = this.resolveType(typeNode);
      const layout = this.structLayouts.get(
        structType.slice("%struct.".length),
      );
      this.getAutoDestroyFields(typeNode, structDecl).forEach(
        (field, index) => {
          const fieldType = field.type;
          if (!this.ownsAutoDestroy(fieldType)) return;
          const fieldIndex = layout?.get(field.name) ?? index;
          const fieldAddress = this.newRegister();
          this.emit(
            `  ${fieldAddress} = getelementptr inbounds ${structType}, ${structType}* ${address}, i32 0, i32 ${fieldIndex}`,
          );
          this.registerAutoDestroyEntries(
            `${name}.${field.name}`,
            fieldAddress,
            fieldType,
            location,
            ownerAddress,
          );
        },
      );
    }

    const destructor = this.findAutoDestroyMethod(typeNode);
    if (destructor) {
      const { method, owner } = destructor;
      const ownerType = this.resolveType(owner);
      const valueType = this.resolveType(typeNode);
      let receiver = address;
      if (ownerType !== valueType) {
        receiver = this.newRegister();
        this.emit(
          `  ${receiver} = bitcast ${valueType}* ${address} to ${ownerType}*`,
        );
      }
      this.scopeStack[this.scopeStack.length - 1]!.deferred.push({
        kind: "AutoDestroy",
        name,
        address: receiver,
        ownerAddress,
        type: owner,
        method,
        location,
      } as AST.AutoDestroyStmt);
    }
  }

  /** Every variable name a declaration introduces, including destructuring. */
  private collectDeclaredNames(decl: AST.VariableDecl): string[] {
    if (typeof decl.name === "string") return [decl.name];

    const names: string[] = [];
    const collect = (target: unknown): void => {
      if (Array.isArray(target)) {
        for (const item of target) collect(item);
        return;
      }
      const named = target as { name?: string } | undefined;
      if (named?.name) names.push(named.name);
    };
    collect(decl.name);
    return names;
  }

  /** Registers cleanup for each element of a fixed-size array local. */
  private registerArrayElementAutoDestroy(
    name: string,
    address: string,
    typeNode: AST.BasicTypeNode,
    location: AST.ASTNode["location"],
    ownerAddress: string,
  ): void {
    const dimension = typeNode.arrayDimensions[0];
    const elementType: AST.BasicTypeNode = {
      ...typeNode,
      arrayDimensions: typeNode.arrayDimensions.slice(1),
    };
    if (typeof dimension !== "number" || dimension <= 0) return;
    const arrayType = this.resolveType(typeNode);
    for (let index = 0; index < dimension; index++) {
      const elementAddress = this.newRegister();
      this.emit(
        `  ${elementAddress} = getelementptr inbounds ${arrayType}, ${arrayType}* ${address}, i32 0, i32 ${index}`,
      );
      this.registerAutoDestroyEntries(
        `${name}[${index}]`,
        elementAddress,
        elementType,
        location,
        ownerAddress,
      );
    }
  }

  /** A thrown local is moved into the exception, so it is not destroyed. */
  protected getThrownAutoDestroyAddress(
    expr: AST.Expression,
    destTypeNode: AST.TypeNode,
  ): string | undefined {
    return this.getMovedAutoDestroyAddress(expr, destTypeNode);
  }

  private getMovedAutoDestroyAddress(
    expr: AST.Expression | undefined,
    destTypeNode: AST.TypeNode,
  ): string | undefined {
    if (!expr) return undefined;
    if (expr.kind === "Group") {
      return this.getMovedAutoDestroyAddress(
        (expr as AST.GroupExpr).expression,
        destTypeNode,
      );
    }
    if (expr.kind !== "Identifier") return undefined;

    const identifier = expr as AST.IdentifierExpr;
    const address = this.localPointers.get(identifier.name);
    const localType = this.localTypes.get(identifier.name);
    if (!address || !localType || !this.ownsAutoDestroy(localType)) {
      return undefined;
    }

    if (this.resolveType(localType) !== this.resolveType(destTypeNode)) {
      return undefined;
    }

    return address;
  }

  private shouldEmitStackFrameHooksForFunction(
    decl: AST.FunctionDecl,
    emittedName: string,
  ): boolean {
    if (decl.name === "main" || emittedName === "main") {
      return !this.isRuntimeFreeNativeMain(decl);
    }
    // Runtime helpers and the builtin Type methods must not recurse into the
    // stack-depth check they support.
    if (isRuntimeHelperName(decl.name) || emittedName.startsWith("Type_")) {
      return false;
    }
    if (this.currentFunctionUnchecked) return false;

    return (
      !this.isTrivialLeafReturnFunction(decl) &&
      !this.isBoundedCallFreeStackHookElisionCandidate(decl) &&
      !this.isOptimizedNativeExternOnlyLeafStackHookElisionCandidate(decl)
    );
  }

  private isRuntimeFreeNativeMain(decl: AST.FunctionDecl): boolean {
    if (this.generateDwarf || this.target?.toLowerCase().includes("wasm")) {
      return false;
    }

    return decl.body.statements.every((stmt) =>
      this.isRuntimeFreeMainStatement(stmt),
    );
  }

  private isRuntimeFreeMainStatement(stmt: AST.Statement): boolean {
    if (stmt.kind === "Return") {
      const value = (stmt as AST.ReturnStmt).value;
      return !value || this.isLeafExpression(value);
    }

    if (stmt.kind === "ExpressionStmt") {
      return this.isRuntimeFreeExternCallExpression(
        (stmt as AST.ExpressionStmt).expression,
      );
    }

    return false;
  }

  private isRuntimeFreeExternCallExpression(expr: AST.Expression): boolean {
    if (expr.kind === "Group") {
      return this.isRuntimeFreeExternCallExpression(
        (expr as AST.GroupExpr).expression,
      );
    }
    if (expr.kind !== "Call") return false;

    const call = expr as AST.CallExpr;
    if (call.operatorOverload) return false;
    if (call.resolvedDeclaration?.kind !== "Extern") return false;
    return call.args.every((arg) => this.isLeafExpression(arg));
  }

  private shouldInlineStackFrameChecks(): boolean {
    if (this.generateDwarf || this.optimizationLevel < 2) return false;
    return !this.target?.toLowerCase().includes("wasm");
  }

  private shouldUseStackLimitProbe(): boolean {
    return this.shouldInlineStackFrameChecks() && this.optimizationLevel >= 3;
  }

  private emitStackFrameEnter(): void {
    if (!this.currentFunctionEmitsStackFrameHooks) return;

    if (this.shouldUseStackLimitProbe()) {
      this.emitStackLimitProbe();
      return;
    }

    if (!this.shouldInlineStackFrameChecks()) {
      const overflow = this.newRegister();
      const overflowLabel = this.newLabel("stack.check.overflow");
      const continueLabel = this.newLabel("stack.check.cont");
      this.emit(`  ${overflow} = call i1 @__bpl_enter_stack_frame()`);
      this.emit(
        `  br i1 ${overflow}, label %${overflowLabel}, label %${continueLabel}`,
      );
      this.emit(`${overflowLabel}:`);
      this.emit(`  call void @__bpl_throw_stack_overflow()`);
      this.emit(`  unreachable`);
      this.emit(`${continueLabel}:`);
      return;
    }

    // O2 retains depth accounting, but foreign stacks also need a byte bound.
    this.emitStackLimitProbe();
    const depth = this.newRegister();
    const nextDepth = this.newRegister();
    const overflow = this.newRegister();
    const overflowLabel = this.newLabel("stack.check.overflow");
    const continueLabel = this.newLabel("stack.check.cont");
    this.emit(`  ${depth} = load i32, i32* @__bpl_stack_depth`);
    this.emit(`  ${nextDepth} = add i32 ${depth}, 1`);
    this.emit(`  store i32 ${nextDepth}, i32* @__bpl_stack_depth`);
    this.emit(`  ${overflow} = icmp ugt i32 ${nextDepth}, 10000`);
    this.emit(
      `  br i1 ${overflow}, label %${overflowLabel}, label %${continueLabel}`,
    );
    this.emit(`${overflowLabel}:`);
    this.emit(`  call void @__bpl_throw_stack_overflow()`);
    this.emit(`  unreachable`);
    this.emit(`${continueLabel}:`);
  }

  private emitStackLimitProbe(): void {
    const probe = this.newRegister();
    const limit = this.newRegister();
    const checkLabel = this.newLabel("stack.limit.check");
    const overflowLabel = this.newLabel("stack.limit.overflow");
    const continueLabel = this.newLabel("stack.limit.cont");

    if (this.currentFunctionUsesAllocaStackLimitProbe) {
      this.emit(`  ${probe} = alloca i8`);
    } else {
      if (!this.declaredFunctions.has(LLVM_STACKSAVE_INTRINSIC)) {
        this.emitDeclaration(`declare i8* @${LLVM_STACKSAVE_INTRINSIC}()`);
        this.declaredFunctions.add(LLVM_STACKSAVE_INTRINSIC);
      }
      this.emit(`  ${probe} = call i8* @${LLVM_STACKSAVE_INTRINSIC}()`);
    }
    this.emit(`  ${limit} = load i8*, i8** @__bpl_stack_limit`);

    let effectiveLimit = limit;
    // A private Func callback can be the first BPL call on a foreign thread,
    // so every guarded entry initializes an unset thread-local limit.
    {
      const limitUnset = this.newRegister();
      const computedLimit = this.newRegister();
      const initLimitLabel = this.newLabel("stack.limit.init");
      effectiveLimit = this.newRegister();
      if (!this.declaredFunctions.has("__bpl_initialize_stack_limit")) {
        this.emitDeclaration("declare i8* @__bpl_initialize_stack_limit(i8*)");
        this.declaredFunctions.add("__bpl_initialize_stack_limit");
      }
      this.emit(`  ${limitUnset} = icmp eq i8* ${limit}, null`);
      this.emit(
        `  br i1 ${limitUnset}, label %${initLimitLabel}, label %${checkLabel}`,
      );
      this.emit(`${initLimitLabel}:`);
      this.emit(
        `  ${computedLimit} = call i8* @__bpl_initialize_stack_limit(i8* ${probe})`,
      );
      this.emit(`  store i8* ${computedLimit}, i8** @__bpl_stack_limit`);
      this.emit(`  br label %${checkLabel}`);
      this.emit(`${checkLabel}:`);
      this.emit(`  ${effectiveLimit} = load i8*, i8** @__bpl_stack_limit`);
    }

    // Supported native targets use downward-growing stacks, so crossing the
    // cached lower-limit pointer means the stack guard has been exhausted.
    const overflow = this.newRegister();
    this.emit(`  ${overflow} = icmp ult i8* ${probe}, ${effectiveLimit}`);
    this.emit(
      `  br i1 ${overflow}, label %${overflowLabel}, label %${continueLabel}`,
    );
    this.emit(`${overflowLabel}:`);
    this.emit(`  call void @__bpl_throw_stack_overflow()`);
    this.emit(`  unreachable`);
    this.emit(`${continueLabel}:`);
  }

  private emitStackFrameExit(): void {
    if (!this.currentFunctionEmitsStackFrameHooks) return;

    if (this.shouldUseStackLimitProbe()) return;

    if (!this.shouldInlineStackFrameChecks()) {
      this.emit(`  call void @__bpl_exit_stack_frame()`);
      return;
    }

    const depth = this.newRegister();
    const nextDepth = this.newRegister();
    this.emit(`  ${depth} = load i32, i32* @__bpl_stack_depth`);
    this.emit(`  ${nextDepth} = sub i32 ${depth}, 1`);
    this.emit(`  store i32 ${nextDepth}, i32* @__bpl_stack_depth`);
  }

  private isTrivialLeafReturnFunction(decl: AST.FunctionDecl): boolean {
    if (decl.body.statements.length !== 1) return false;

    const stmt = decl.body.statements[0]!;
    if (stmt.kind !== "Return") return false;

    const value = (stmt as AST.ReturnStmt).value;
    return (
      !value ||
      (this.isLeafExpression(value) &&
        !this.expressionBlocksStackHookElision(value))
    );
  }

  private isBoundedCallFreeStackHookElisionCandidate(
    decl: AST.FunctionDecl,
  ): boolean {
    if (!this.canElideBoundedCallFreeStackHooks()) return false;

    return decl.body.statements.every((stmt) =>
      this.isBoundedCallFreeStatement(stmt),
    );
  }

  private canElideBoundedCallFreeStackHooks(): boolean {
    if (this.generateDwarf) return false;
    return !this.target?.toLowerCase().includes("wasm");
  }

  private isOptimizedNativeExternOnlyLeafStackHookElisionCandidate(
    decl: AST.FunctionDecl,
  ): boolean {
    if (!this.shouldUseStackLimitProbe()) return false;
    return decl.body.statements.every((stmt) =>
      this.isExternOnlyLeafStatement(stmt),
    );
  }

  private isExternOnlyLeafStatement(stmt: AST.Statement): boolean {
    switch (stmt.kind) {
      case "VariableDecl": {
        const decl = stmt as AST.VariableDecl;
        return (
          !this.variableDeclMayEmitAutoDestroy(decl) &&
          this.isExternOnlyLeafExpression(decl.initializer)
        );
      }
      case "Block":
        return (stmt as AST.BlockStmt).statements.every((child) =>
          this.isExternOnlyLeafStatement(child),
        );
      case "If": {
        const ifStmt = stmt as AST.IfStmt;
        return (
          this.isExternOnlyLeafExpression(ifStmt.condition) &&
          this.isExternOnlyLeafStatement(ifStmt.thenBranch) &&
          (!ifStmt.elseBranch ||
            this.isExternOnlyLeafStatement(ifStmt.elseBranch))
        );
      }
      case "Return":
        return this.isExternOnlyLeafExpression((stmt as AST.ReturnStmt).value);
      case "ExpressionStmt":
        return this.isExternOnlyLeafExpression(
          (stmt as AST.ExpressionStmt).expression,
        );
      default:
        return false;
    }
  }

  private isExternOnlyLeafExpression(
    expr: AST.Expression | AST.TypeNode | undefined,
  ): boolean {
    if (!expr) return true;

    switch (expr.kind) {
      case "Call": {
        const call = expr as AST.CallExpr;
        return (
          !call.operatorOverload &&
          call.resolvedDeclaration?.kind === "Extern" &&
          call.args.every((arg) => this.isExternOnlyLeafExpression(arg))
        );
      }
      case "Binary": {
        const binary = expr as AST.BinaryExpr;
        return (
          !binary.operatorOverload &&
          this.isExternOnlyLeafExpression(binary.left) &&
          this.isExternOnlyLeafExpression(binary.right)
        );
      }
      case "Unary": {
        const unary = expr as AST.UnaryExpr;
        return (
          !unary.operatorOverload &&
          this.isExternOnlyLeafExpression(unary.operand)
        );
      }
      case "Member":
        return this.isExternOnlyLeafExpression((expr as AST.MemberExpr).object);
      case "Index": {
        const index = expr as AST.IndexExpr;
        return (
          !index.operatorOverload &&
          this.isExternOnlyLeafExpression(index.object) &&
          this.isExternOnlyLeafExpression(index.index)
        );
      }
      case "ArrayLiteral":
        return (expr as AST.ArrayLiteralExpr).elements.every((element) =>
          this.isExternOnlyLeafExpression(element),
        );
      case "StructLiteral":
        return (expr as AST.StructLiteralExpr).fields.every((field) =>
          this.isExternOnlyLeafExpression(field.value),
        );
      case "TupleLiteral":
        return (expr as AST.TupleLiteralExpr).elements.every((element) =>
          this.isExternOnlyLeafExpression(element),
        );
      case "EnumStructVariant":
        return (expr as AST.EnumStructVariantExpr).fields.every((field) =>
          this.isExternOnlyLeafExpression(field.value),
        );
      case "Cast":
        return this.isExternOnlyLeafExpression(
          (expr as AST.CastExpr).expression,
        );
      case "Sizeof":
        return this.isExternOnlyLeafExpression((expr as AST.SizeofExpr).target);
      case "TypeOf":
        return this.isExternOnlyLeafExpression((expr as AST.TypeOfExpr).target);
      case "Assignment": {
        const assignment = expr as AST.AssignmentExpr;
        return (
          this.isExternOnlyLeafExpression(assignment.assignee) &&
          this.isExternOnlyLeafExpression(assignment.value)
        );
      }
      case "Ternary": {
        const ternary = expr as AST.TernaryExpr;
        return (
          this.isExternOnlyLeafExpression(ternary.condition) &&
          this.isExternOnlyLeafExpression(ternary.trueExpr) &&
          this.isExternOnlyLeafExpression(ternary.falseExpr)
        );
      }
      case "GenericInstantiation":
        return this.isExternOnlyLeafExpression(
          (expr as AST.GenericInstantiationExpr).base,
        );
      case "Is":
        return this.isExternOnlyLeafExpression((expr as AST.IsExpr).expression);
      case "Group":
        return this.isExternOnlyLeafExpression(
          (expr as AST.GroupExpr).expression,
        );
      case "InterpolatedString":
      case "LambdaExpression":
      case "Match":
      case "As":
      case "TypeMatch":
        return false;
      case "Literal":
      case "Identifier":
      case "OffsetOf":
      case "BasicType":
      case "TupleType":
      case "FunctionType":
      case "LambdaType":
      case "MetaType":
        return true;
      default:
        return false;
    }
  }

  private isBoundedCallFreeBlock(block: AST.BlockStmt): boolean {
    return block.statements.every((stmt) =>
      this.isBoundedCallFreeStatement(stmt),
    );
  }

  private isBoundedCallFreeStatement(stmt: AST.Statement): boolean {
    switch (stmt.kind) {
      case "VariableDecl": {
        const decl = stmt as AST.VariableDecl;
        if (this.variableDeclMayEmitAutoDestroy(decl)) return false;
        return !this.expressionBlocksStackHookElision(decl.initializer);
      }
      case "Block":
        return this.isBoundedCallFreeBlock(stmt as AST.BlockStmt);
      case "If": {
        const ifStmt = stmt as AST.IfStmt;
        return (
          !this.expressionBlocksStackHookElision(ifStmt.condition) &&
          this.isBoundedCallFreeStatement(ifStmt.thenBranch) &&
          (!ifStmt.elseBranch ||
            this.isBoundedCallFreeStatement(ifStmt.elseBranch))
        );
      }
      case "Return":
        return !this.expressionBlocksStackHookElision(
          (stmt as AST.ReturnStmt).value,
        );
      case "ExpressionStmt":
        return !this.expressionBlocksStackHookElision(
          (stmt as AST.ExpressionStmt).expression,
        );
      // A loop without calls cannot deepen the stack, so it needs no guard
      // (BUG-822); its parts are held to the same rules as straight-line code.
      case "Loop": {
        const loop = stmt as AST.LoopStmt;
        return (
          (!loop.init || this.isBoundedCallFreeStatement(loop.init)) &&
          !this.expressionBlocksStackHookElision(loop.condition) &&
          !this.expressionBlocksStackHookElision(loop.step) &&
          this.isBoundedCallFreeStatement(loop.body)
        );
      }
      case "Break":
      case "Continue":
        return true;
      default:
        return false;
    }
  }

  private variableDeclMayEmitAutoDestroy(decl: AST.VariableDecl): boolean {
    const typeNode =
      decl.resolvedType ||
      decl.typeAnnotation ||
      decl.initializer?.resolvedType;
    return this.ownsAutoDestroy(typeNode);
  }

  /**
   * From -O2 a trivial leaf function that only reads through pointers skips
   * the stack-depth hooks, so accessors such as `return this.data[i];` can
   * be inlined (BUG-801). A crash inside one then omits that innermost frame
   * from the BPL stack trace; -O0 and -O1 keep it.
   */
  private optimizedPointerReadsElideStackHooks(): boolean {
    return (
      this.optimizationLevel >= 2 && this.canElideBoundedCallFreeStackHooks()
    );
  }

  private expressionBlocksStackHookElision(
    expr: AST.Expression | AST.TypeNode | undefined,
  ): boolean {
    if (!expr) return false;

    switch (expr.kind) {
      case "Call":
      case "LambdaExpression":
      case "InterpolatedString":
      case "Match":
      case "As":
        return true;
      case "Binary": {
        const binary = expr as AST.BinaryExpr;
        return (
          !!binary.operatorOverload ||
          binary.operator.type === TokenType.Slash ||
          binary.operator.type === TokenType.Percent ||
          this.expressionBlocksStackHookElision(binary.left) ||
          this.expressionBlocksStackHookElision(binary.right)
        );
      }
      case "Unary": {
        const unary = expr as AST.UnaryExpr;
        return (
          !!unary.operatorOverload ||
          (unary.operator.type === TokenType.Star &&
            !this.optimizedPointerReadsElideStackHooks()) ||
          this.expressionBlocksStackHookElision(unary.operand)
        );
      }
      case "Member": {
        const member = expr as AST.MemberExpr;
        if (this.expressionBlocksStackHookElision(member.object)) return true;
        const objectType = member.object.resolvedType;
        return (
          objectType?.kind === "BasicType" &&
          (objectType as AST.BasicTypeNode).pointerDepth > 0 &&
          !this.optimizedPointerReadsElideStackHooks()
        );
      }
      case "Index": {
        // Indexing a raw pointer has no bounds check that could throw.
        const index = expr as AST.IndexExpr;
        const objectType = index.object.resolvedType;
        return !(
          this.optimizedPointerReadsElideStackHooks() &&
          !index.operatorOverload &&
          objectType?.kind === "BasicType" &&
          objectType.pointerDepth > 0 &&
          objectType.arrayDimensions.length === 0 &&
          !this.expressionBlocksStackHookElision(index.object) &&
          !this.expressionBlocksStackHookElision(index.index)
        );
      }
      case "ArrayLiteral":
        return (expr as AST.ArrayLiteralExpr).elements.some((element) =>
          this.expressionBlocksStackHookElision(element),
        );
      case "StructLiteral":
        for (const field of (expr as AST.StructLiteralExpr).fields) {
          if (this.expressionBlocksStackHookElision(field.value)) return true;
        }
        return false;
      case "TupleLiteral":
        return (expr as AST.TupleLiteralExpr).elements.some((element) =>
          this.expressionBlocksStackHookElision(element),
        );
      case "EnumStructVariant":
        return (expr as AST.EnumStructVariantExpr).fields.some((field) =>
          this.expressionBlocksStackHookElision(field.value),
        );
      case "Cast":
        return this.expressionBlocksStackHookElision(
          (expr as AST.CastExpr).expression,
        );
      case "Sizeof":
        return this.expressionBlocksStackHookElision(
          (expr as AST.SizeofExpr).target,
        );
      case "TypeOf":
        return this.expressionBlocksStackHookElision(
          (expr as AST.TypeOfExpr).target,
        );
      case "TypeMatch":
        return this.expressionBlocksStackHookElision(
          (expr as AST.TypeMatchExpr).value,
        );
      case "Assignment": {
        const assignment = expr as AST.AssignmentExpr;
        return (
          this.expressionBlocksStackHookElision(assignment.assignee) ||
          this.expressionBlocksStackHookElision(assignment.value)
        );
      }
      case "Ternary": {
        const ternary = expr as AST.TernaryExpr;
        return (
          this.expressionBlocksStackHookElision(ternary.condition) ||
          this.expressionBlocksStackHookElision(ternary.trueExpr) ||
          this.expressionBlocksStackHookElision(ternary.falseExpr)
        );
      }
      case "GenericInstantiation":
        return this.expressionBlocksStackHookElision(
          (expr as AST.GenericInstantiationExpr).base,
        );
      case "Is":
        return this.expressionBlocksStackHookElision(
          (expr as AST.IsExpr).expression,
        );
      case "Group":
        return this.expressionBlocksStackHookElision(
          (expr as AST.GroupExpr).expression,
        );
      default:
        return false;
    }
  }

  private hasDirectTailRecursiveReturn(decl: AST.FunctionDecl): boolean {
    const scanStatement = (stmt: AST.Statement): boolean => {
      switch (stmt.kind) {
        case "Return":
          return this.isDirectSelfCallExpression(
            (stmt as AST.ReturnStmt).value,
            decl,
          );
        case "Block":
          return (stmt as AST.BlockStmt).statements.some(scanStatement);
        case "If": {
          const ifStmt = stmt as AST.IfStmt;
          return (
            scanStatement(ifStmt.thenBranch) ||
            (ifStmt.elseBranch ? scanStatement(ifStmt.elseBranch) : false)
          );
        }
        case "Loop": {
          const loop = stmt as AST.LoopStmt;
          return (
            (loop.init ? scanStatement(loop.init) : false) ||
            scanStatement(loop.body)
          );
        }
        case "Defer":
          return scanStatement((stmt as AST.DeferStmt).statement);
        case "Try": {
          const tryStmt = stmt as AST.TryStmt;
          return (
            scanStatement(tryStmt.tryBlock) ||
            tryStmt.catchClauses.some((clause) => scanStatement(clause.body))
          );
        }
        case "Switch": {
          const switchStmt = stmt as AST.SwitchStmt;
          return (
            switchStmt.cases.some((switchCase) =>
              scanStatement(switchCase.body),
            ) ||
            (switchStmt.defaultCase
              ? scanStatement(switchStmt.defaultCase)
              : false)
          );
        }
        default:
          return false;
      }
    };

    return decl.body.statements.some(scanStatement);
  }

  private hasDirectRecursiveCall(decl: AST.FunctionDecl): boolean {
    return this.blockContainsDirectSelfCall(decl.body, decl);
  }

  private getPreStackLimitBaseCase(
    decl: AST.FunctionDecl,
    parentStruct?: AST.StructDecl | AST.EnumDecl,
    captureInfo?: LambdaCaptures,
  ): AST.IfStmt | undefined {
    if (!this.currentFunctionEmitsStackFrameHooks) return undefined;
    if (!this.shouldUseStackLimitProbe()) return undefined;
    if (this.currentFunctionUsesAllocaStackLimitProbe) return undefined;
    if (decl.name === "main") return undefined;
    if (parentStruct || captureInfo) return undefined;
    if (decl.genericParams.length > 0) return undefined;

    const firstStatement = decl.body.statements[0];
    if (!firstStatement || firstStatement.kind !== "If") return undefined;

    const ifStmt = firstStatement as AST.IfStmt;
    if (ifStmt.elseBranch) return undefined;
    if (this.expressionBlocksStackHookElision(ifStmt.condition)) {
      return undefined;
    }
    if (this.expressionContainsDirectSelfCall(ifStmt.condition, decl)) {
      return undefined;
    }
    if (!this.isPreStackLimitReturnBranch(ifStmt.thenBranch, decl)) {
      return undefined;
    }

    return ifStmt;
  }

  private isPreStackLimitReturnBranch(
    stmt: AST.Statement,
    decl: AST.FunctionDecl,
  ): boolean {
    if (stmt.kind === "Block") {
      const statements = (stmt as AST.BlockStmt).statements;
      return (
        statements.length === 1 &&
        this.isPreStackLimitReturnBranch(statements[0]!, decl)
      );
    }
    if (stmt.kind !== "Return") return false;

    const value = (stmt as AST.ReturnStmt).value;
    return (
      !this.expressionBlocksStackHookElision(value) &&
      !this.expressionContainsDirectSelfCall(value, decl)
    );
  }

  private blockContainsDirectSelfCall(
    block: AST.BlockStmt,
    decl: AST.FunctionDecl,
  ): boolean {
    return block.statements.some((stmt) =>
      this.statementContainsDirectSelfCall(stmt, decl),
    );
  }

  private statementContainsDirectSelfCall(
    stmt: AST.Statement,
    decl: AST.FunctionDecl,
  ): boolean {
    switch (stmt.kind) {
      case "VariableDecl":
        return this.expressionContainsDirectSelfCall(
          (stmt as AST.VariableDecl).initializer,
          decl,
        );
      case "Block":
        return this.blockContainsDirectSelfCall(stmt as AST.BlockStmt, decl);
      case "If": {
        const ifStmt = stmt as AST.IfStmt;
        return (
          this.expressionContainsDirectSelfCall(ifStmt.condition, decl) ||
          this.statementContainsDirectSelfCall(ifStmt.thenBranch, decl) ||
          (ifStmt.elseBranch
            ? this.statementContainsDirectSelfCall(ifStmt.elseBranch, decl)
            : false)
        );
      }
      case "Loop": {
        const loop = stmt as AST.LoopStmt;
        return (
          (loop.init
            ? this.statementContainsDirectSelfCall(loop.init, decl)
            : false) ||
          this.expressionContainsDirectSelfCall(loop.condition, decl) ||
          this.expressionContainsDirectSelfCall(loop.step, decl) ||
          this.statementContainsDirectSelfCall(loop.body, decl)
        );
      }
      case "Return":
        return this.expressionContainsDirectSelfCall(
          (stmt as AST.ReturnStmt).value,
          decl,
        );
      case "Defer":
        return this.statementContainsDirectSelfCall(
          (stmt as AST.DeferStmt).statement,
          decl,
        );
      case "ExpressionStmt":
        return this.expressionContainsDirectSelfCall(
          (stmt as AST.ExpressionStmt).expression,
          decl,
        );
      case "Try": {
        const tryStmt = stmt as AST.TryStmt;
        return (
          this.blockContainsDirectSelfCall(tryStmt.tryBlock, decl) ||
          tryStmt.catchClauses.some((clause) =>
            this.blockContainsDirectSelfCall(clause.body, decl),
          )
        );
      }
      case "Throw":
        return this.expressionContainsDirectSelfCall(
          (stmt as AST.ThrowStmt).expression,
          decl,
        );
      case "Switch": {
        const switchStmt = stmt as AST.SwitchStmt;
        return (
          this.expressionContainsDirectSelfCall(switchStmt.expression, decl) ||
          switchStmt.cases.some(
            (switchCase) =>
              this.expressionContainsDirectSelfCall(switchCase.value, decl) ||
              this.blockContainsDirectSelfCall(switchCase.body, decl),
          ) ||
          (switchStmt.defaultCase
            ? this.blockContainsDirectSelfCall(switchStmt.defaultCase, decl)
            : false)
        );
      }
      default:
        return false;
    }
  }

  private expressionContainsDirectSelfCall(
    expr: AST.Expression | AST.TypeNode | undefined,
    decl: AST.FunctionDecl,
  ): boolean {
    if (!expr) return false;

    switch (expr.kind) {
      case "Call": {
        const call = expr as AST.CallExpr;
        return (
          this.isDirectSelfCallExpression(call, decl) ||
          this.expressionContainsDirectSelfCall(call.callee, decl) ||
          call.args.some((arg) =>
            this.expressionContainsDirectSelfCall(arg, decl),
          )
        );
      }
      case "InterpolatedString":
        return (expr as AST.InterpolatedStringExpr).parts.some((part) =>
          this.expressionContainsDirectSelfCall(part, decl),
        );
      case "Binary": {
        const binary = expr as AST.BinaryExpr;
        return (
          this.expressionContainsDirectSelfCall(binary.left, decl) ||
          this.expressionContainsDirectSelfCall(binary.right, decl)
        );
      }
      case "Unary":
        return this.expressionContainsDirectSelfCall(
          (expr as AST.UnaryExpr).operand,
          decl,
        );
      case "Member":
        return this.expressionContainsDirectSelfCall(
          (expr as AST.MemberExpr).object,
          decl,
        );
      case "Index": {
        const index = expr as AST.IndexExpr;
        return (
          this.expressionContainsDirectSelfCall(index.object, decl) ||
          this.expressionContainsDirectSelfCall(index.index, decl)
        );
      }
      case "ArrayLiteral":
        return (expr as AST.ArrayLiteralExpr).elements.some((element) =>
          this.expressionContainsDirectSelfCall(element, decl),
        );
      case "StructLiteral":
        return (expr as AST.StructLiteralExpr).fields.some((field) =>
          this.expressionContainsDirectSelfCall(field.value, decl),
        );
      case "TupleLiteral":
        return (expr as AST.TupleLiteralExpr).elements.some((element) =>
          this.expressionContainsDirectSelfCall(element, decl),
        );
      case "EnumStructVariant":
        return (expr as AST.EnumStructVariantExpr).fields.some((field) =>
          this.expressionContainsDirectSelfCall(field.value, decl),
        );
      case "Cast":
        return this.expressionContainsDirectSelfCall(
          (expr as AST.CastExpr).expression,
          decl,
        );
      case "Sizeof":
        return this.expressionContainsDirectSelfCall(
          (expr as AST.SizeofExpr).target,
          decl,
        );
      case "TypeOf":
        return this.expressionContainsDirectSelfCall(
          (expr as AST.TypeOfExpr).target,
          decl,
        );
      case "TypeMatch":
        return this.expressionContainsDirectSelfCall(
          (expr as AST.TypeMatchExpr).value,
          decl,
        );
      case "Match": {
        const match = expr as AST.MatchExpr;
        return (
          this.expressionContainsDirectSelfCall(match.value, decl) ||
          match.arms.some(
            (arm) =>
              this.expressionContainsDirectSelfCall(arm.guard, decl) ||
              (arm.body.kind === "Block"
                ? this.blockContainsDirectSelfCall(arm.body, decl)
                : this.expressionContainsDirectSelfCall(arm.body, decl)),
          )
        );
      }
      case "Assignment": {
        const assignment = expr as AST.AssignmentExpr;
        return (
          this.expressionContainsDirectSelfCall(assignment.assignee, decl) ||
          this.expressionContainsDirectSelfCall(assignment.value, decl)
        );
      }
      case "Ternary": {
        const ternary = expr as AST.TernaryExpr;
        return (
          this.expressionContainsDirectSelfCall(ternary.condition, decl) ||
          this.expressionContainsDirectSelfCall(ternary.trueExpr, decl) ||
          this.expressionContainsDirectSelfCall(ternary.falseExpr, decl)
        );
      }
      case "GenericInstantiation":
        return this.expressionContainsDirectSelfCall(
          (expr as AST.GenericInstantiationExpr).base,
          decl,
        );
      case "Is":
        return this.expressionContainsDirectSelfCall(
          (expr as AST.IsExpr).expression,
          decl,
        );
      case "As":
        return this.expressionContainsDirectSelfCall(
          (expr as AST.AsExpr).expression,
          decl,
        );
      case "Group":
        return this.expressionContainsDirectSelfCall(
          (expr as AST.GroupExpr).expression,
          decl,
        );
      default:
        return false;
    }
  }

  private isDirectSelfCallExpression(
    expr: AST.Expression | undefined,
    decl: AST.FunctionDecl,
  ): boolean {
    if (!expr) return false;
    if (expr.kind === "Group") {
      return this.isDirectSelfCallExpression(
        (expr as AST.GroupExpr).expression,
        decl,
      );
    }
    if (expr.kind !== "Call") return false;

    const call = expr as AST.CallExpr;
    if (call.operatorOverload) return false;
    if (call.resolvedDeclaration === decl) return true;
    return (
      call.callee.kind === "Identifier" &&
      (call.callee as AST.IdentifierExpr).name === decl.name
    );
  }

  private isLeafExpression(expr: AST.Expression): boolean {
    switch (expr.kind) {
      case "Literal":
      case "Identifier":
      case "OffsetOf":
        return true;
      case "Group":
        return this.isLeafExpression((expr as AST.GroupExpr).expression);
      case "Binary": {
        const binary = expr as AST.BinaryExpr;
        return (
          !binary.operatorOverload &&
          this.isLeafExpression(binary.left) &&
          this.isLeafExpression(binary.right)
        );
      }
      case "Unary": {
        const unary = expr as AST.UnaryExpr;
        return !unary.operatorOverload && this.isLeafExpression(unary.operand);
      }
      case "Cast":
        return this.isLeafExpression((expr as AST.CastExpr).expression);
      case "Is":
        return this.isLeafExpression((expr as AST.IsExpr).expression);
      case "As":
        return this.isLeafExpression((expr as AST.AsExpr).expression);
      case "Member":
        return this.isLeafExpression((expr as AST.MemberExpr).object);
      case "Index": {
        const index = expr as AST.IndexExpr;
        return (
          !index.operatorOverload &&
          this.isLeafExpression(index.object) &&
          this.isLeafExpression(index.index)
        );
      }
      case "ArrayLiteral":
        return (expr as AST.ArrayLiteralExpr).elements.every((element) =>
          this.isLeafExpression(element),
        );
      case "TupleLiteral":
        return (expr as AST.TupleLiteralExpr).elements.every((element) =>
          this.isLeafExpression(element),
        );
      case "Ternary": {
        const ternary = expr as AST.TernaryExpr;
        return (
          this.isLeafExpression(ternary.condition) &&
          this.isLeafExpression(ternary.trueExpr) &&
          this.isLeafExpression(ternary.falseExpr)
        );
      }
      case "Sizeof":
      case "TypeOf":
        return true;
      default:
        return false;
    }
  }

  private getConstrainedGenericParamName(
    type: AST.TypeNode,
    constrainedNames: Set<string>,
  ): string | undefined {
    if (type.kind !== "BasicType") return undefined;

    const basic = type as AST.BasicTypeNode;
    if (!constrainedNames.has(basic.name)) return undefined;
    if (basic.genericArgs.length > 0) return undefined;
    if (basic.arrayDimensions.length > 0) return undefined;

    return basic.name;
  }

  private getRuntimeStructCheckInfo(
    type: AST.TypeNode,
  ): { llvmType: string; structName: string; isPointer: boolean } | undefined {
    const llvmType = this.resolveType(type);
    const pointerMatch = llvmType.match(/\*+$/);
    const pointerDepth = pointerMatch ? pointerMatch[0].length : 0;
    if (pointerDepth > 1) return undefined;

    const baseType =
      pointerDepth === 0 ? llvmType : llvmType.slice(0, -pointerDepth);
    if (!baseType.startsWith("%struct.")) return undefined;

    const structName = baseType.slice("%struct.".length);
    if (!this.hasRuntimeVTable(structName)) return undefined;

    return {
      llvmType,
      structName,
      isPointer: pointerDepth === 1,
    };
  }

  private hasRuntimeVTable(structName: string): boolean {
    const layout = this.vtableLayouts.get(structName);
    if (!layout || layout.length === 0) return false;

    if (!this.vtableGlobalNames.has(structName)) {
      this.vtableGlobalNames.set(structName, `@${structName}_vtable`);
    }

    return true;
  }

  private getAllowedRuntimeStructNames(expectedStructName: string): string[] {
    const names = new Set<string>();
    names.add(expectedStructName);

    for (const candidateName of this.structMap.keys()) {
      if (this.checkInheritance(candidateName, expectedStructName)) {
        names.add(candidateName);
      }
    }

    return Array.from(names).filter((name) => this.hasRuntimeVTable(name));
  }

  private emitRuntimeGenericConstraintChecks(
    decl: AST.FunctionDecl,
    effectiveFuncType: AST.FunctionTypeNode,
  ): void {
    if (decl.genericParams.length === 0) return;

    const constrainedNames = new Set(
      decl.genericParams
        .filter((param) => param.constraint)
        .map((param) => param.name),
    );
    if (constrainedNames.size === 0) return;

    for (let i = 0; i < decl.params.length; i++) {
      const param = decl.params[i]!;
      if (param.isVariadic) continue;

      const genericName = this.getConstrainedGenericParamName(
        param.type,
        constrainedNames,
      );
      if (!genericName) continue;
      if (!this.currentTypeMap.has(genericName)) continue;

      const concreteParamType = effectiveFuncType.paramTypes[i];
      if (!concreteParamType) continue;

      const checkInfo = this.getRuntimeStructCheckInfo(concreteParamType);
      if (!checkInfo) continue;

      const stackAddr = this.localPointers.get(param.name);
      if (!stackAddr) continue;

      const allowedStructNames = this.getAllowedRuntimeStructNames(
        checkInfo.structName,
      );
      if (allowedStructNames.length === 0) continue;

      this.emitRuntimeGenericConstraintCheck(
        decl.name,
        param.name,
        stackAddr,
        checkInfo,
        allowedStructNames,
      );
    }
  }

  private emitRuntimeGenericConstraintCheck(
    functionName: string,
    parameterName: string,
    stackAddr: string,
    checkInfo: { llvmType: string; structName: string; isPointer: boolean },
    allowedStructNames: string[],
  ): void {
    const okLabel = this.newLabel(`generic_constraint_ok_${parameterName}`);
    const failLabel = this.newLabel(`generic_constraint_fail_${parameterName}`);
    const checkLabel = this.newLabel(
      `generic_constraint_check_${parameterName}`,
    );

    let objectPtr = stackAddr;

    if (checkInfo.isPointer) {
      objectPtr = this.newRegister();
      this.emit(
        `  ${objectPtr} = load ${checkInfo.llvmType}, ${checkInfo.llvmType}* ${stackAddr}`,
      );

      const isNull = this.newRegister();
      this.emit(
        `  ${isNull} = icmp eq ${checkInfo.llvmType} ${objectPtr}, null`,
      );
      this.emit(`  br i1 ${isNull}, label %${okLabel}, label %${checkLabel}`);
      this.emit(`${checkLabel}:`);
    }

    const vtablePtrPtr = this.newRegister();
    const structPtrType = `%struct.${checkInfo.structName}*`;
    this.emit(
      `  ${vtablePtrPtr} = bitcast ${structPtrType} ${objectPtr} to i8**`,
    );

    const actualVtable = this.newRegister();
    this.emit(`  ${actualVtable} = load i8*, i8** ${vtablePtrPtr}`);

    let aggregateMatch: string | undefined;
    for (const allowedStructName of allowedStructNames) {
      const vtableGlobal = this.vtableGlobalNames.get(allowedStructName);
      const vtableLayout = this.vtableLayouts.get(allowedStructName);
      if (!vtableGlobal || !vtableLayout || vtableLayout.length === 0) {
        continue;
      }

      const expectedVtable = this.newRegister();
      const vtableType = `[${vtableLayout.length} x i8*]`;
      this.emit(
        `  ${expectedVtable} = bitcast ${vtableType}* ${vtableGlobal} to i8*`,
      );

      const matchesThisType = this.newRegister();
      this.emit(
        `  ${matchesThisType} = icmp eq i8* ${actualVtable}, ${expectedVtable}`,
      );

      if (!aggregateMatch) {
        aggregateMatch = matchesThisType;
      } else {
        const combined = this.newRegister();
        this.emit(
          `  ${combined} = or i1 ${aggregateMatch}, ${matchesThisType}`,
        );
        aggregateMatch = combined;
      }
    }

    if (!aggregateMatch) {
      this.emit(`  br label %${okLabel}`);
    } else {
      this.emit(
        `  br i1 ${aggregateMatch}, label %${okLabel}, label %${failLabel}`,
      );
    }

    this.emit(`${failLabel}:`);
    const message =
      "\n*** GENERIC CONSTRAINT CHECK FAILED ***\n" +
      `Function: ${functionName}\n` +
      `Parameter: ${parameterName}\n` +
      `Expected runtime type: ${checkInfo.structName}\n\n`;
    const messagePtr = this.getStringLiteralPtr(message);
    this.emit(`  call void @__bpl_write_stderr(i8* ${messagePtr})`);
    this.emit("  call void @exit(i32 1)");
    this.emit("  unreachable");

    this.emit(`${okLabel}:`);
  }

  protected generateBlock(
    block: AST.BlockStmt,
    isLoop: boolean = false,
    isFunction: boolean = false,
    isSwitch: boolean = false,
    previousExceptionFrame?: string,
    /**
     * Storage that belongs to this scope although it was allocated before the
     * scope was pushed: by-value parameters and a catch clause's binding.
     */
    ownedStorage?: readonly {
      name: string;
      address: string;
      type: AST.TypeNode;
    }[],
  ) {
    // Scope management:
    // We need to track variables declared in this block so we can restore their previous state (if any)
    // or remove them (if they were new) when the block exits.
    // This ensures that variables declared inside the block don't leak out or permanently shadow outer variables.

    // Push scope for defer
    this.scopeStack.push({
      deferred: [],
      isLoop,
      isFunction,
      isSwitch,
      previousExceptionFrame,
    });

    // Storage owned by this scope but allocated before it was pushed is
    // registered first, so it is destroyed when the scope exits like a local
    // declared at the top of the block.
    for (const owned of ownedStorage ?? []) {
      this.registerAutoDestroy(
        owned.name,
        owned.address,
        owned.type,
        block.location,
      );
    }

    const declaredNames = block.statements.flatMap((stmt) =>
      stmt.kind === "VariableDecl"
        ? this.collectDeclaredNames(stmt as AST.VariableDecl)
        : [],
    );
    // Like C, a function's own locals share the scope of its parameters,
    // unless one of them hides a parameter.
    const needsScope = isFunction
      ? declaredNames.some((name) => this.locals.has(name))
      : declaredNames.length > 0;
    const restoreBindings = this.saveBindings(declaredNames);

    const generateStatements = (): void => {
      for (const stmt of block.statements) {
        this.generateStatement(stmt);
        // If we hit a terminator, stop generating for this block (dead code elimination)
        if (
          this.output.length > 0 &&
          this.isTerminator(this.output[this.output.length - 1] || "")
        ) {
          break;
        }
      }
    };
    if (needsScope) this.withDebugScope(block.location, generateStatements);
    else generateStatements();

    restoreBindings();

    // Generate deferred statements (LIFO)
    const scope = this.scopeStack.pop()!;
    // Skip empty cleanup, but restore try frames even when there are no defers.
    if (
      (scope.deferred.length > 0 ||
        scope.previousExceptionFrame !== undefined) &&
      (this.output.length === 0 ||
        !this.isTerminator(this.output[this.output.length - 1] || ""))
    ) {
      this.emitScopeCleanup(scope);
    }
  }

  private emitDeferredStatements(
    deferred: readonly AST.Statement[],
    movedAddress?: string,
  ): void {
    for (let i = deferred.length - 1; i >= 0; i--) {
      const statement = deferred[i]!;
      if (
        statement.kind === "AutoDestroy" &&
        (statement as AST.AutoDestroyStmt).ownerAddress === movedAddress
      ) {
        continue;
      }
      this.generateStatement(statement);
    }
  }

  /**
   * The unwinder destroys this function's live `@[auto_destroy]` locals along
   * with its `defer` blocks. A local moved into the exception belongs to the
   * handler, so its node must not destroy it.
   */
  protected releaseThrownLocal(movedAddress?: string): void {
    if (movedAddress === undefined) return;
    for (const scope of this.scopeStack) {
      for (const statement of scope.deferred) {
        if ((statement.kind as string) !== "UnwindNodePop") continue;
        const { node, ownerAddress } =
          statement as unknown as AST.UnwindNodePopStmt;
        if (ownerAddress === movedAddress) this.disableUnwindNode(node);
      }
    }
  }

  /** Emit cleanup for scopes exited by this edge, retaining the outer depth. */
  protected emitScopeExitCleanup(
    retainedDepth: number,
    movedAddress?: string,
  ): void {
    for (let i = this.scopeStack.length - 1; i >= retainedDepth; i--) {
      this.emitScopeCleanup(this.scopeStack[i]!, movedAddress);
    }
  }

  private emitScopeCleanup(scope: CodegenScope, movedAddress?: string): void {
    this.emitDeferredStatements(scope.deferred, movedAddress);
    if (scope.previousExceptionFrame !== undefined) {
      this.emit(
        `  store %struct.__bpl_ExceptionFrame* ${scope.previousExceptionFrame}, %struct.__bpl_ExceptionFrame** @exception_top`,
      );
    }
  }

  private findEnclosingScopeDepth(kind: "isFunction" | "isSwitch"): number {
    for (let i = this.scopeStack.length - 1; i >= 0; i--) {
      if (this.scopeStack[i]![kind]) return i;
    }
    return -1;
  }

  protected generateStatement(stmt: AST.Statement) {
    // Attach debug info for the statement start
    if (this.generateDwarf && this.currentSubprogramId !== -1) {
      this.currentStatementLocation = stmt.location;
    } else {
      this.currentStatementLocation = null;
    }

    switch (stmt.kind as string) {
      case "VariableDecl":
        this.generateVariableDecl(stmt as AST.VariableDecl);
        break;
      case "TypeAlias":
        // Local type alias - add to map for resolution
        const aliasDecl = stmt as AST.TypeAliasDecl;
        this.typeAliasMap.set(aliasDecl.name, aliasDecl);
        break;
      case "Return":
        this.generateReturn(stmt as AST.ReturnStmt);
        break;
      case "ExpressionStmt":
        this.withTemporaries(() => {
          const { expression } = stmt as AST.ExpressionStmt;
          const value = this.generateExpression(expression);
          this.spillUnowned(value, expression.resolvedType);
        });
        break;
      case "If":
        this.generateIf(stmt as AST.IfStmt);
        break;
      case "Loop":
        this.generateLoop(stmt as AST.LoopStmt);
        break;
      case "Block":
        this.generateBlock(stmt as AST.BlockStmt);
        break;
      case "Break":
        this.generateBreak(stmt as AST.BreakStmt);
        break;
      case "Continue":
        this.generateContinue(stmt as AST.ContinueStmt);
        break;
      case "Switch":
        this.generateSwitch(stmt as AST.SwitchStmt);
        break;
      case "Fallthrough":
        this.generateFallthrough(stmt as AST.FallthroughStmt);
        break;
      case "Try":
        this.generateTry(stmt as AST.TryStmt);
        break;
      case "Throw":
        this.generateThrow(stmt as AST.ThrowStmt);
        break;
      case "Asm":
        this.generateAsm(stmt as AST.AsmBlockStmt);
        break;
      case "Defer":
        this.generateDefer(stmt as AST.DeferStmt);
        break;
      case "RuntimeDeferCleanup":
        this.generateRuntimeDeferCleanup(
          stmt as unknown as AST.RuntimeDeferCleanupStmt,
        );
        break;
      case "AutoDestroy":
        this.generateAutoDestroy(stmt as AST.AutoDestroyStmt);
        break;
      case "TemporaryCleanup":
        this.generateTemporaryCleanup(
          stmt as unknown as AST.TemporaryCleanupStmt,
        );
        break;
      case "UnwindNodePop":
        this.generateUnwindNodePop(stmt as unknown as AST.UnwindNodePopStmt);
        break;
      case "LambdaCall":
        this.generateLambdaCall(stmt as any);
        break;
      case "FreeCaptureStruct":
        this.generateFreeCaptureStruct(stmt as any);
        break;
      case "Extern":
        // Just to remove warning since its handled elsewhere
        break;
      default:
        codeGenLog.warn(`Unhandled statement kind: ${stmt.kind}`);
        break;
    }
  }

  protected generateRuntimeDeferCleanup(_stmt: AST.RuntimeDeferCleanupStmt) {
    const curr = this.newRegister();
    this.emit(
      `  ${curr} = load %struct.__bpl_DeferNode*, %struct.__bpl_DeferNode** @defer_top`,
    );

    const nextPtrPtr = this.newRegister();
    this.emit(
      `  ${nextPtrPtr} = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* ${curr}, i32 0, i32 2`,
    );

    const next = this.newRegister();
    this.emit(
      `  ${next} = load %struct.__bpl_DeferNode*, %struct.__bpl_DeferNode** ${nextPtrPtr}`,
    );

    this.emit(
      `  store %struct.__bpl_DeferNode* ${next}, %struct.__bpl_DeferNode** @defer_top`,
    );

    const currVoid = this.newRegister();
    this.emit(
      `  ${currVoid} = bitcast %struct.__bpl_DeferNode* ${curr} to i8*`,
    );

    this.emit(`  call void @free(i8* ${currVoid})`);
  }

  protected generateAutoDestroy(stmt: AST.AutoDestroyStmt) {
    const type = this.resolveType(stmt.type);
    if (!type.startsWith("%struct.") || type.endsWith("*")) {
      return;
    }

    const methodType = this.getAutoDestroyMethodType(stmt.method, stmt.type);
    const returnType = this.resolveType(methodType.returnType);
    const thisType = this.resolveType(methodType.paramTypes[0]!);
    let structName = type.substring(8);
    while (structName.endsWith("*")) {
      structName = structName.slice(0, -1);
    }

    const methodName = `${structName}_${stmt.method.name}`;
    const destroyName = this.getMangledName(methodName, methodType);

    if (returnType === "void") {
      this.emit(`  call void @${destroyName}(${thisType} ${stmt.address})`);
    } else {
      const result = this.newRegister();
      this.emit(
        `  ${result} = call ${returnType} @${destroyName}(${thisType} ${stmt.address})`,
      );
    }
  }

  protected generateFreeCaptureStruct(stmt: { ctxVal: string }) {
    this.emit(`  call void @free(i8* ${stmt.ctxVal})`);
  }

  protected generateLambdaCall(stmt: { funcVal: string; ctxVal: string }) {
    this.emit(`  call void ${stmt.funcVal}(i8* ${stmt.ctxVal})`);
  }

  protected generateBreak(stmt: AST.BreakStmt) {
    let targetLabel = "";
    let found = false;

    // Unwind scopes until loop or switch
    for (let i = this.scopeStack.length - 1; i >= 0; i--) {
      const scope = this.scopeStack[i]!;
      this.emitScopeCleanup(scope);

      if (scope.isLoop) {
        if (this.loopStack.length === 0) {
          throw this.createError(
            "Internal error: Loop scope without loop stack",
            stmt,
          );
        }
        targetLabel = this.loopStack[this.loopStack.length - 1]!.breakLabel;
        found = true;
        break;
      }

      if (scope.isSwitch) {
        if (this.switchStack.length === 0) {
          throw this.createError(
            "Internal error: Switch scope without switch stack",
            stmt,
          );
        }
        const ctx = this.switchStack[this.switchStack.length - 1]!;
        // The last label in fallthroughLabels is the end label
        targetLabel = ctx.labels[ctx.labels.length - 1]!;
        found = true;
        break;
      }
    }

    if (!found) {
      throw this.createError(
        "Break statement outside of loop or switch",
        stmt,
        "Break statements can only be used inside loops or switch statements",
      );
    }

    this.emit(`  br label %${targetLabel}`);
  }

  protected generateContinue(stmt: AST.ContinueStmt) {
    if (this.loopStack.length === 0) {
      throw this.createError(
        "Continue statement outside of loop",
        stmt,
        "Continue statements can only be used inside loops (for, while, do-while)",
      );
    }

    // Unwind scopes until loop
    for (let i = this.scopeStack.length - 1; i >= 0; i--) {
      const scope = this.scopeStack[i]!;
      this.emitScopeCleanup(scope);
      if (scope.isLoop) break;
    }

    const { continueLabel } = this.loopStack[this.loopStack.length - 1]!;
    this.emit(`  br label %${continueLabel}`);
  }

  private structNeedsDefaultInitialization(
    structName: string,
    seen: Set<string> = new Set(),
  ): boolean {
    const cached =
      this.structDefaultInitializationRequiredCache.get(structName);
    if (cached !== undefined) return cached;

    const layout = this.structLayouts.get(structName);
    if (!layout) return false;

    if (layout.has("__vtable__")) {
      this.structDefaultInitializationRequiredCache.set(structName, true);
      return true;
    }

    if (seen.has(structName)) return false;

    const decl = this.structMap.get(structName);
    if (!decl) return false;

    seen.add(structName);
    for (const field of this.getAllStructFields(decl)) {
      const fieldType = this.getStructFieldStorageType(field);
      const fieldLlvmType = this.resolveType(fieldType);

      if (fieldLlvmType.startsWith("%enum.") && !fieldLlvmType.endsWith("*")) {
        seen.delete(structName);
        this.structDefaultInitializationRequiredCache.set(structName, true);
        return true;
      }

      // Array elements hold their own hidden vtable pointers.
      const elementLlvmType = fieldLlvmType
        .replace(/^(\[\d+ x )+/, "")
        .replace(/\]+$/, "");
      if (
        elementLlvmType.startsWith("%struct.") &&
        !elementLlvmType.endsWith("*") &&
        this.structNeedsDefaultInitialization(
          elementLlvmType.substring(8),
          seen,
        )
      ) {
        seen.delete(structName);
        this.structDefaultInitializationRequiredCache.set(structName, true);
        return true;
      }
    }
    seen.delete(structName);

    this.structDefaultInitializationRequiredCache.set(structName, false);
    return false;
  }

  /**
   * The all-zero value of an LLVM type as a constant, with every hidden vtable
   * pointer set, including those of nested structs and array elements. A
   * value whose hidden pointer is null crashes on its first method call.
   * Returns undefined when plain zero is already correct.
   */
  protected zeroConstantWithVTables(llvmType: string): string | undefined {
    const array = /^\[(\d+) x (.+)\]$/.exec(llvmType);
    if (array) {
      const elementType = array[2]!;
      const element = this.zeroConstantWithVTables(elementType);
      if (!element) return undefined;
      const items = Array.from(
        { length: Number(array[1]) },
        () => `${elementType} ${element}`,
      );
      return `[${items.join(", ")}]`;
    }
    if (!llvmType.startsWith("%struct.") || llvmType.endsWith("*")) {
      return undefined;
    }
    const structName = llvmType.substring(8);
    const layout = this.structLayouts.get(structName);
    const decl = this.structMap.get(structName);
    if (!layout || !decl) return undefined;

    let needed = false;
    const fields = Array.from(layout.entries())
      .sort((a, b) => a[1] - b[1])
      .map(([fieldName]) => {
        if (fieldName === "__vtable__") {
          const vtableGlobal = this.vtableGlobalNames.get(structName);
          if (!vtableGlobal) return "i8* null";
          needed = true;
          const methods = this.vtableLayouts.get(structName)!;
          return `i8* bitcast ([${methods.length} x i8*]* ${vtableGlobal} to i8*)`;
        }
        const field = this.getAllStructFields(decl).find(
          (candidate) => candidate.name === fieldName,
        );
        if (!field) return undefined;
        const fieldType = this.resolveType(field.type);
        const nested = this.zeroConstantWithVTables(fieldType);
        if (nested) needed = true;
        return `${fieldType} ${nested ?? "zeroinitializer"}`;
      });
    if (!needed || fields.some((field) => field === undefined)) {
      return undefined;
    }
    return `{ ${fields.join(", ")} }`;
  }

  protected generateDefaultValue(type: AST.TypeNode): string {
    const llvmType = this.resolveType(type);

    if (llvmType.startsWith("[")) {
      return this.zeroConstantWithVTables(llvmType) ?? "undef";
    }

    if (llvmType.startsWith("%struct.") && !llvmType.endsWith("*")) {
      const structName = llvmType.substring(8);
      const layout = this.structLayouts.get(structName);
      if (!layout) return "undef";
      if (!this.structNeedsDefaultInitialization(structName)) return "undef";

      let val = "undef";
      let hasInit = false;
      const sortedFields = Array.from(layout.entries()).sort(
        (a, b) => a[1] - b[1],
      );

      for (const [fieldName, index] of sortedFields) {
        if (fieldName === "__vtable__") {
          const nextVal = this.newRegister();
          const vtableGlobal = this.vtableGlobalNames.get(structName);
          if (vtableGlobal) {
            const methods = this.vtableLayouts.get(structName)!;
            const arrayType = `[${methods.length} x i8*]`;
            this.emit(
              `  ${nextVal} = insertvalue ${llvmType} ${val}, i8* bitcast (${arrayType}* ${vtableGlobal} to i8*), ${index}`,
            );
          } else {
            this.emit(
              `  ${nextVal} = insertvalue ${llvmType} ${val}, i8* null, ${index}`,
            );
          }
          val = nextVal;
          hasInit = true;
        } else {
          // Find field type
          const decl = this.structMap.get(structName);
          if (decl) {
            const field = this.getAllStructFields(decl).find(
              (f) => f.name === fieldName,
            );
            if (field) {
              const fieldDefault = this.generateDefaultValue(field.type);
              // Only insert if the field needs initialization (i.e., it's not undef)
              if (fieldDefault !== "undef") {
                const nextVal = this.newRegister();
                const fieldType = this.resolveType(field.type);
                this.emit(
                  `  ${nextVal} = insertvalue ${llvmType} ${val}, ${fieldType} ${fieldDefault}, ${index}`,
                );
                val = nextVal;
                hasInit = true;
              }
            }
          }
        }
      }
      return hasInit ? val : "undef";
    }

    if (llvmType.startsWith("%enum.") && !llvmType.endsWith("*")) {
      return "zeroinitializer";
    }

    // For primitives and pointers, return undef to represent junk data
    return "undef";
  }

  /**
   * A local's declared type with the current generic instantiation applied,
   * so `local x: T` with `T = K` finds K's constructor and vtable.
   */
  private instantiatedLocalType(type: AST.TypeNode): AST.TypeNode {
    if (this.currentTypeMap.size === 0) return type;
    const concrete = this.substituteType(type, this.currentTypeMap);
    if (
      concrete.kind === "BasicType" &&
      concrete.resolvedDeclaration === undefined
    ) {
      const declaration = this.structMap.get(concrete.name);
      if (declaration) return { ...concrete, resolvedDeclaration: declaration };
    }
    return concrete;
  }

  protected generateVariableDecl(decl: AST.VariableDecl) {
    if (typeof decl.name !== "string") {
      // Tuple destructuring: local (a, b, c) = expr;
      const targets = decl.name as
        { name: string; type?: AST.TypeNode }[] | any[];

      if (!decl.initializer) {
        throw this.createError(
          "Tuple destructuring requires an initializer",
          decl,
          "Provide a value to destructure, e.g.: let (a, b) = getTuple();",
        );
      }

      // Generate the tuple value
      const initializer = decl.initializer;
      const tupleVal = this.withTemporaries(() =>
        this.generateExpression(initializer),
      );
      const tupleType = this.resolveType(decl.initializer.resolvedType!);

      // Helper to recursively extract nested tuples
      const extractTargets = (
        nestedTargets: any[],
        nestedTupleVal: string,
        nestedTupleType: string,
        indexPath: number[] = [],
      ) => {
        for (let i = 0; i < nestedTargets.length; i++) {
          const target = nestedTargets[i];

          if (Array.isArray(target)) {
            // Nested tuple destructuring - extract the nested tuple first
            const nestedVal = this.newRegister();

            // Extract the nested tuple from the current level (single index)
            this.emit(
              `  ${nestedVal} = extractvalue ${nestedTupleType} ${nestedTupleVal}, ${i}`,
            );

            // Determine the nested tuple type
            let nestedType = decl.initializer!.resolvedType!;
            for (const idx of indexPath) {
              if (nestedType.kind === "TupleType") {
                nestedType = (nestedType as AST.TupleTypeNode).types[idx]!;
              }
            }
            if (nestedType.kind === "TupleType") {
              nestedType = (nestedType as AST.TupleTypeNode).types[i]!;
            }
            const nestedTypeStr = this.resolveType(nestedType);

            // Recursively extract from the nested tuple value
            extractTargets(target, nestedVal, nestedTypeStr, [...indexPath, i]);
          } else {
            // Simple target
            this.locals.add(target.name);

            const sourceTypeNode = this.getTargetTypeNodeFromTuple(
              decl.initializer!.resolvedType!,
              [...indexPath, i],
            );
            const targetTypeNode = target.type || sourceTypeNode;
            const targetType = targetTypeNode
              ? this.resolveType(targetTypeNode)
              : this.getTargetTypeFromTuple(decl.initializer!.resolvedType!, [
                  ...indexPath,
                  i,
                ]);
            if (targetTypeNode) {
              this.localTypes.set(target.name, targetTypeNode);
            }

            const addr = this.allocateStack(target.name, targetType);

            // Extract the i-th element from the current tuple level (single index)
            const elemPtr = this.newRegister();
            this.emit(
              `  ${elemPtr} = extractvalue ${nestedTupleType} ${nestedTupleVal}, ${i}`,
            );

            const storeVal =
              sourceTypeNode && targetTypeNode
                ? this.emitCast(
                    elemPtr,
                    this.resolveType(sourceTypeNode),
                    targetType,
                    sourceTypeNode,
                    targetTypeNode,
                  )
                : elemPtr;

            // Store to the target variable
            this.emit(
              `  store ${targetType} ${storeVal}, ${targetType}* ${addr}`,
            );

            // `_` discards its element: it still holds the value until the
            // scope ends (and is cleaned up then), but it names nothing a
            // debugger could show, and several may share one scope.
            if (targetTypeNode && target.name !== "_") {
              this.describeLocal({
                name: target.name,
                llvmType: targetType,
                address: addr,
                type: targetTypeNode,
                location: decl.location,
              });
            }

            // A destructured target is an ordinary local and owns what it
            // holds, so it takes part in cleanup like any other.
            this.registerAutoDestroy(
              target.name,
              addr,
              targetTypeNode,
              decl.location,
            );
          }
        }
      };

      extractTargets(targets, tupleVal, tupleType);
      return;
    }

    // A declaration may shadow a local of an enclosing block, whose value
    // its own initializer can read (`local value: int = value + 1;`).
    // Remember that binding so the initializer is generated against it.
    const shadowed = {
      isLocal: this.locals.has(decl.name),
      pointer: this.localPointers.get(decl.name),
      type: this.localTypes.get(decl.name),
    };

    this.locals.add(decl.name);

    const typeNode =
      decl.resolvedType ||
      decl.typeAnnotation ||
      decl.initializer?.resolvedType;
    if (typeNode) {
      this.localTypes.set(decl.name as string, typeNode);
    }

    if (!decl.typeAnnotation && !decl.initializer?.resolvedType) {
      // If type inference is working, resolvedType should be on the initializer or we need to infer it.
      // But VariableDecl doesn't have resolvedType on itself usually, it relies on typeAnnotation or initializer.
      // Let's assume typeAnnotation is present or we can get it from initializer.
    }

    let type: string;
    if (decl.resolvedType) {
      type = this.resolveType(decl.resolvedType);
    } else if (decl.typeAnnotation) {
      type = this.resolveType(decl.typeAnnotation);
    } else {
      type = this.resolveType(decl.initializer!.resolvedType!);
    }
    const addr = this.allocateStack(decl.name as string, type);

    // The annotation keeps names such as `char` and `string`, but an alias
    // from another module only has its meaning in the resolved type.
    const annotation = decl.typeAnnotation;
    const describedType =
      annotation && this.resolveType(annotation) === type
        ? annotation
        : decl.resolvedType || decl.initializer?.resolvedType;
    if (describedType) {
      this.describeLocal({
        name: decl.name as string,
        llvmType: type,
        address: addr,
        type: describedType,
        location: decl.location,
      });
    }

    // A destructor must never observe uninitialized storage. Locals are
    // otherwise left undefined, so zero the ones whose cleanup will read them
    // before any default value, vtable, or constructor writes to the storage.
    const zeroed =
      !decl.initializer &&
      !type.endsWith("*") &&
      this.ownsAutoDestroy(decl.resolvedType || decl.typeAnnotation);
    if (zeroed) {
      this.emit(`  store ${type} zeroinitializer, ${type}* ${addr}`);
    }

    // Initialize uninitialized struct variables with default values (only if needed, e.g. vtables)
    if (
      !decl.initializer &&
      type.startsWith("%struct.") &&
      !type.endsWith("*")
    ) {
      const structTypeNode = this.instantiatedLocalType(
        decl.resolvedType || decl.typeAnnotation!,
      );
      // Storage already zeroed keeps its zero fields; only vtables are added.
      const defaultVal = zeroed
        ? (this.zeroConstantWithVTables(type) ?? "undef")
        : this.generateDefaultValue(structTypeNode);
      if (defaultVal !== "undef") {
        this.emit(`  store ${type} ${defaultVal}, ${type}* ${addr}`);
      }

      // Implicit constructor call
      // Check if the struct has a 'new(this)' method
      if (
        structTypeNode.kind === "BasicType" &&
        structTypeNode.resolvedDeclaration &&
        structTypeNode.resolvedDeclaration.kind === "StructDecl"
      ) {
        const structDecl = structTypeNode.resolvedDeclaration as AST.StructDecl;
        const newMethod = structDecl.members.find(
          (m) => m.kind === "FunctionDecl" && m.name === "new",
        ) as AST.FunctionDecl | undefined;

        if (
          newMethod &&
          newMethod.params.length === 1 &&
          newMethod.params[0]!.name === "this"
        ) {
          let structName = structDecl.name;
          let methodType = newMethod.resolvedType as AST.FunctionTypeNode;

          // Handle generics
          if (
            structTypeNode.kind === "BasicType" &&
            (structTypeNode as AST.BasicTypeNode).genericArgs.length > 0
          ) {
            // 1. Get mangled struct name from 'type' string
            // type is like "%struct.Point_i32"
            const match = type.match(/%struct\.([a-zA-Z0-9_]+)/);
            if (match) {
              structName = match[1]!;
            }

            // 2. Substitute types in method signature
            const typeMap = new Map<string, AST.TypeNode>();
            const basicStructTypeNode = structTypeNode as AST.BasicTypeNode;
            for (let i = 0; i < structDecl.genericParams.length; i++) {
              if (i < basicStructTypeNode.genericArgs.length) {
                typeMap.set(
                  structDecl.genericParams[i]!.name,
                  basicStructTypeNode.genericArgs[i]!,
                );
              }
            }
            methodType = this.substituteType(
              methodType,
              typeMap,
            ) as AST.FunctionTypeNode;
          }

          const methodName = `${structName}_new`;
          const ctorName = this.getMangledName(methodName, methodType);

          // Generate call
          // Constructors are definitionally Func type (raw ptr) so no context arg
          this.emit(`  call void @${ctorName}(${type}* ${addr})`);
        }
      }
    }

    // Initialize uninitialized array variables if elements need construction or vtable initialization
    if (!decl.initializer && type.startsWith("[")) {
      const arrayTypeNode = this.instantiatedLocalType(
        decl.resolvedType || decl.typeAnnotation!,
      );
      if (
        arrayTypeNode.kind === "BasicType" &&
        arrayTypeNode.arrayDimensions.length > 0 &&
        arrayTypeNode.resolvedDeclaration &&
        arrayTypeNode.resolvedDeclaration.kind === "StructDecl"
      ) {
        const structDecl = arrayTypeNode.resolvedDeclaration as AST.StructDecl;
        const newMethods = structDecl.members.filter(
          (m) => m.kind === "FunctionDecl" && m.name === "new",
        ) as AST.FunctionDecl[];

        const matchingNew = newMethods.find((newMethod) => {
          if (
            newMethod &&
            ((newMethod.params.length === 1 &&
              newMethod.params[0]!.name === "this") ||
              newMethod.params.length === 0)
          ) {
            return newMethod;
          }
        });
        if (matchingNew) {
          this.generateArrayInitialization(
            addr,
            type,
            arrayTypeNode as AST.BasicTypeNode,
            structDecl,
            matchingNew,
          );
        } else {
          // No new() method, but a struct with a vtable (from methods or
          // inheritance) still needs it in every element. This returns early
          // when the struct has none.
          this.generateArrayVTableInitialization(
            addr,
            type,
            arrayTypeNode as AST.BasicTypeNode,
            structDecl,
          );
        }
      } else {
        // An element type from a generic parameter (`T[2]`) has no resolved
        // declaration; its instantiated LLVM type still names the struct.
        const vtables = this.zeroConstantWithVTables(type);
        if (vtables) this.emit(`  store ${type} ${vtables}, ${type}* ${addr}`);
      }
    }

    if (decl.initializer) {
      // The new variable is not in scope in its own initializer: generate
      // it against the binding the name had before, then bind the new one.
      const name = decl.name as string;
      const restoreName = (
        isLocal: boolean,
        pointer: string | undefined,
        varType: AST.TypeNode | undefined,
      ) => {
        if (isLocal) this.locals.add(name);
        else this.locals.delete(name);
        if (pointer !== undefined) this.localPointers.set(name, pointer);
        else this.localPointers.delete(name);
        if (varType !== undefined) this.localTypes.set(name, varType);
        else this.localTypes.delete(name);
      };
      const declared = {
        pointer: this.localPointers.get(name),
        type: this.localTypes.get(name),
      };
      restoreName(shadowed.isLocal, shadowed.pointer, shadowed.type);
      try {
        this.withTemporaries(() => {
          this.storesViews = true;
          this.generateVariableInitializer(decl, type, addr);
        });
      } finally {
        restoreName(true, declared.pointer, declared.type);
      }
    }

    this.registerAutoDestroy(
      decl.name as string,
      addr,
      typeNode,
      decl.location,
    );
  }

  /** Generates `decl`'s initializer and stores it at `addr`. */
  private generateVariableInitializer(
    decl: AST.VariableDecl,
    type: string,
    addr: string,
  ) {
    if (decl.initializer) {
      const sourceTypeNode = decl.initializer.resolvedType!;
      const destTypeNode =
        decl.resolvedType || decl.typeAnnotation || sourceTypeNode;
      const srcType = this.resolveType(sourceTypeNode);
      const destType = type;
      let castVal: string;
      const conversion = lowerImplicitConversion(destTypeNode, sourceTypeNode);

      if (
        conversion.kind === "array-to-slice" &&
        this.isSliceTypeNode(destTypeNode) &&
        this.isFixedArrayTypeNode(sourceTypeNode)
      ) {
        try {
          const sourceAddr = this.generateAddress(decl.initializer);
          castVal = this.emitSliceFromArrayAddress(
            sourceAddr,
            sourceTypeNode,
            destTypeNode,
          );
        } catch {
          const val = this.generateExpression(decl.initializer);
          castVal = this.emitSliceFromArrayValue(
            val,
            sourceTypeNode,
            destTypeNode,
          );
        }
      } else if (
        conversion.kind === "array-to-pointer" &&
        this.isFixedArrayTypeNode(sourceTypeNode)
      ) {
        try {
          const sourceAddr = this.generateAddress(decl.initializer);
          castVal = this.emitPointerFromArrayAddress(
            sourceAddr,
            sourceTypeNode,
          );
        } catch {
          const val = this.generateExpression(decl.initializer);
          castVal = this.emitPointerFromArrayValue(val, sourceTypeNode);
        }
      } else if (
        decl.initializer.kind === "TupleLiteral" &&
        destTypeNode.kind === "TupleType"
      ) {
        castVal = this.generateTupleLiteralForTarget(
          decl.initializer as AST.TupleLiteralExpr,
          destTypeNode,
        );
      } else {
        const val = this.generateExpression(decl.initializer);
        castVal = this.emitCast(
          val,
          srcType,
          destType,
          sourceTypeNode,
          destTypeNode,
        );
      }
      this.emit(`  store ${type} ${castVal}, ${type}* ${addr}`);
    }
  }

  protected generateReturn(stmt: AST.ReturnStmt) {
    // Determine target type and context
    let destTypeNode = this.currentFunctionReturnType!;
    let destType = this.resolveType(destTypeNode);
    let isMatchYield = false;

    const enclosingMatch = this.matchStack[this.matchStack.length - 1];
    if (enclosingMatch && !enclosingMatch.isStatementPosition) {
      destTypeNode = enclosingMatch.resultTypeNode;
      destType = enclosingMatch.resultType;
      isMatchYield = true;
    }

    const movedAddress = this.getMovedAutoDestroyAddress(
      stmt.value,
      destTypeNode,
    );

    let retVal: string | undefined;

    const { value } = stmt;
    if (value) {
      retVal = this.withTemporaries(() =>
        value.kind === "TupleLiteral" && destTypeNode.kind === "TupleType"
          ? this.generateTupleLiteralForTarget(
              value as AST.TupleLiteralExpr,
              destTypeNode,
            )
          : this.emitCast(
              this.generateExpression(value),
              this.resolveType(value.resolvedType!),
              destType,
              value.resolvedType!,
              destTypeNode,
            ),
      );
    }

    // Only trigger function-level return hooks (like destructors) if not yielding from a match
    if (!isMatchYield) {
      const functionDepth = this.findEnclosingScopeDepth("isFunction");
      this.emitScopeExitCleanup(Math.max(0, functionDepth), movedAddress);

      // Decrement stack depth
      this.emitStackFrameExit();

      if (this.onReturn) this.onReturn();
    }

    if (isMatchYield) {
      const matchContext = this.matchStack[this.matchStack.length - 1]!;
      this.emitScopeExitCleanup(matchContext.retainedScopeDepth, movedAddress);
      if (retVal) {
        matchContext.results.push({
          value: retVal,
          label: this.getCurrentLabel(),
          type: destType,
        });
      }
      this.emit(`  br label %${matchContext.mergeLabel}`);
    } else if (retVal) {
      this.emit(`  ret ${destType} ${retVal}`);
    } else if (this.isMainWithVoidReturn) {
      this.emit("  ret i32 0");
    } else {
      this.emit("  ret void");
    }
  }

  protected generateIf(stmt: AST.IfStmt) {
    // A condition on target constants keeps only the branch that runs, so
    // the other may use functions the target lacks (BUG-827).
    const folded = evaluateTargetCondition(stmt.condition, (name) =>
      this.targetConstantValue(name),
    );
    if (folded !== undefined) {
      const taken = folded ? stmt.thenBranch : stmt.elseBranch;
      if (!taken) return;
      if (taken.kind === "If") {
        this.generateIf(taken as AST.IfStmt);
        return;
      }
      const block: AST.BlockStmt =
        taken.kind === "Block"
          ? (taken as AST.BlockStmt)
          : { kind: "Block", statements: [taken], location: taken.location };
      this.generateBlock(block);
      // Code after a branch that returns is unreachable; give it a block.
      if (this.isTerminator(this.output[this.output.length - 1] || "")) {
        this.emit(`${this.newLabel("target.after")}:`);
      }
      return;
    }
    const nullGuardProof = this.getTerminatingNullGuardProof(stmt.condition);
    const cond = this.withTemporaries(() =>
      this.generateExpression(stmt.condition),
    );
    const thenLabel = this.newLabel("then");
    const elseLabel = this.newLabel("else");
    const mergeLabel = this.newLabel("merge");
    const incomingPointerExpressionProofs =
      this.basicBlockNonNullPointerExpressions.size === 0
        ? EMPTY_POINTER_EXPRESSION_PROOFS
        : this.getValidBasicBlockPointerExpressionProofKeys();
    const tracksPointerExpressionProofs =
      incomingPointerExpressionProofs.length > 0;
    const fallthroughPointerExpressionProofs:
      (readonly string[])[] | undefined = tracksPointerExpressionProofs
      ? []
      : undefined;

    const hasElse = !!stmt.elseBranch;
    const targetElse = hasElse ? elseLabel : mergeLabel;

    this.emit(`  br i1 ${cond}, label %${thenLabel}, label %${targetElse}`);

    this.emit(`${thenLabel}:`);
    if (tracksPointerExpressionProofs) {
      this.markBasicBlockPointerExpressionsNonNull(
        incomingPointerExpressionProofs,
      );
    }
    if (stmt.thenBranch.kind === "Block") {
      this.generateBlock(stmt.thenBranch as AST.BlockStmt);
    } else {
      const block: AST.BlockStmt = {
        kind: "Block",
        statements: [stmt.thenBranch],
        location: stmt.thenBranch.location,
      };
      this.generateBlock(block);
    }

    const thenTerminates = this.isTerminator(
      this.output[this.output.length - 1] || "",
    );
    if (!thenTerminates) {
      if (tracksPointerExpressionProofs) {
        fallthroughPointerExpressionProofs!.push(
          this.getValidBasicBlockPointerExpressionProofKeys(),
        );
      }
      this.emit(`  br label %${mergeLabel}`);
    }

    let elseTerminates = false;
    if (hasElse) {
      this.emit(`${elseLabel}:`);
      if (tracksPointerExpressionProofs) {
        this.markBasicBlockPointerExpressionsNonNull(
          incomingPointerExpressionProofs,
        );
      }
      if (stmt.elseBranch!.kind === "Block") {
        this.generateBlock(stmt.elseBranch as AST.BlockStmt);
      } else if (stmt.elseBranch!.kind === "If") {
        this.generateIf(stmt.elseBranch as AST.IfStmt);
      } else {
        const block: AST.BlockStmt = {
          kind: "Block",
          statements: [stmt.elseBranch!],
          location: stmt.elseBranch!.location,
        };
        this.generateBlock(block);
      }

      elseTerminates = this.isTerminator(
        this.output[this.output.length - 1] || "",
      );
      if (!elseTerminates) {
        if (tracksPointerExpressionProofs) {
          fallthroughPointerExpressionProofs!.push(
            this.getValidBasicBlockPointerExpressionProofKeys(),
          );
        }
        this.emit(`  br label %${mergeLabel}`);
      }
    } else if (tracksPointerExpressionProofs) {
      fallthroughPointerExpressionProofs!.push(incomingPointerExpressionProofs);
    }

    this.emit(`${mergeLabel}:`);
    if (hasElse && thenTerminates && elseTerminates) {
      this.emit("  unreachable");
      return;
    }
    if (tracksPointerExpressionProofs) {
      this.markBasicBlockPointerExpressionsNonNull(
        this.intersectPointerExpressionProofs(
          fallthroughPointerExpressionProofs!,
        ),
      );
    }
    if (
      nullGuardProof &&
      this.nullGuardProvesNonNullAtMerge(
        nullGuardProof,
        thenTerminates,
        hasElse,
      )
    ) {
      this.markBasicBlockPointerExpressionNonNull(nullGuardProof.expressionKey);
    }
  }

  private intersectPointerExpressionProofs(
    proofSets: readonly (readonly string[])[],
  ): string[] {
    if (proofSets.length === 0) return [];
    if (proofSets.length === 1) return [...proofSets[0]!];

    const remainingSets = proofSets
      .slice(1)
      .map((proofSet) => new Set(proofSet));
    return proofSets[0]!.filter((proof) =>
      remainingSets.every((proofSet) => proofSet.has(proof)),
    );
  }

  private getTerminatingNullGuardProof(
    condition: AST.Expression,
  ): NullGuardProof | undefined {
    const expr = this.unwrapGroupExpression(condition);
    if (expr.kind !== "Binary") return undefined;

    const binary = expr as AST.BinaryExpr;
    if (binary.operatorOverload) return undefined;
    if (
      binary.operator.type !== TokenType.EqualEqual &&
      binary.operator.type !== TokenType.BangEqual
    ) {
      return undefined;
    }

    const leftKey = this.getGuardablePointerExpressionKey(binary.left);
    if (leftKey !== undefined && this.isNullptrLiteral(binary.right)) {
      return {
        expressionKey: leftKey,
        nonNullWhenCondition: binary.operator.type === TokenType.BangEqual,
      };
    }

    const rightKey = this.getGuardablePointerExpressionKey(binary.right);
    if (rightKey !== undefined && this.isNullptrLiteral(binary.left)) {
      return {
        expressionKey: rightKey,
        nonNullWhenCondition: binary.operator.type === TokenType.BangEqual,
      };
    }

    return undefined;
  }

  private nullGuardProvesNonNullAtMerge(
    proof: NullGuardProof,
    thenTerminates: boolean,
    hasElse: boolean,
  ): boolean {
    return !hasElse && !proof.nonNullWhenCondition && thenTerminates;
  }

  private getGuardablePointerExpressionKey(
    expr: AST.Expression,
  ): string | undefined {
    const unwrapped = this.unwrapGroupExpression(expr);
    if (unwrapped.kind !== "Identifier") return undefined;
    if (!this.isPointerTypeNode(unwrapped.resolvedType)) return undefined;
    return this.getBasicBlockPointerExpressionKey(unwrapped);
  }

  private isPointerTypeNode(type: AST.TypeNode | undefined): boolean {
    return type?.kind === "BasicType" && type.pointerDepth > 0;
  }

  private isNullptrLiteral(expr: AST.Expression): boolean {
    const unwrapped = this.unwrapGroupExpression(expr);
    return (
      unwrapped.kind === "Literal" &&
      (unwrapped as AST.LiteralExpr).type === "nullptr"
    );
  }

  private unwrapGroupExpression(expr: AST.Expression): AST.Expression {
    let current = expr;
    while (current.kind === "Group") {
      current = (current as AST.GroupExpr).expression;
    }
    return current;
  }

  /**
   * Remembers what `names` refer to before a scope declares them. The returned
   * function restores that at the scope's end, so a name is again the outer
   * local, or no local at all when it named a global or nothing.
   */
  private saveBindings(names: readonly string[]): () => void {
    const saved = names.map((name) => ({
      name,
      isLocal: this.locals.has(name),
      pointer: this.localPointers.get(name),
      type: this.localTypes.get(name),
    }));
    return () => {
      for (const { name, isLocal, pointer, type } of saved) {
        if (isLocal) this.locals.add(name);
        else this.locals.delete(name);
        if (pointer !== undefined) this.localPointers.set(name, pointer);
        else this.localPointers.delete(name);
        if (type !== undefined) this.localTypes.set(name, type);
        else this.localTypes.delete(name);
      }
    };
  }

  protected generateLoop(stmt: AST.LoopStmt) {
    if (stmt.init?.kind === "VariableDecl") {
      this.withDebugScope(stmt.location, () => this.generateScopedLoop(stmt));
    } else {
      this.generateScopedLoop(stmt);
    }
  }

  private generateScopedLoop(stmt: AST.LoopStmt) {
    // A variable declared in the init belongs to the loop, so a name it
    // shadows is restored afterwards. Without this the outer binding keeps
    // pointing at the loop's storage, and a parameter shadowed here is read
    // as the wrong type once the loop ends.
    const restoreBindings = this.saveBindings(
      stmt.init?.kind === "VariableDecl"
        ? this.collectDeclaredNames(stmt.init as AST.VariableDecl)
        : [],
    );

    const snapshotted = this.snapshotLoopGlobals(stmt);

    // Generate init
    if (stmt.init) {
      this.generateStatement(stmt.init);
    }

    const condLabel = this.newLabel("cond");
    const bodyLabel = this.newLabel("body");
    const stepLabel = this.newLabel("step");
    const endLabel = this.newLabel("end");

    // If we have a step, continue jumps to step. Otherwise it jumps to condition.
    const continueTarget = stmt.step ? stepLabel : condLabel;

    this.loopStack.push({
      continueLabel: continueTarget,
      breakLabel: endLabel,
    });

    this.emit(`  br label %${condLabel}`);
    this.emit(`${condLabel}:`);

    if (stmt.condition) {
      const { condition } = stmt;
      const cond = this.withTemporaries(() =>
        this.generateExpression(condition),
      );
      this.emit(`  br i1 ${cond}, label %${bodyLabel}, label %${endLabel}`);
    } else {
      this.emit(`  br label %${bodyLabel}`);
    }

    this.emit(`${bodyLabel}:`);
    if (stmt.body.kind === "Block") {
      this.generateBlock(stmt.body as AST.BlockStmt, true);
    } else {
      const block: AST.BlockStmt = {
        kind: "Block",
        statements: [stmt.body],
        location: stmt.body.location,
      };
      this.generateBlock(block, true);
    }

    if (!this.isTerminator(this.output[this.output.length - 1] || "")) {
      this.emit(`  br label %${continueTarget}`);
    }

    // Generate step
    if (stmt.step) {
      this.emit(`${stepLabel}:`);
      const { step } = stmt;
      this.withTemporaries(() => {
        const value = this.generateExpression(step);
        this.spillUnowned(value, step.resolvedType);
      });
      this.emit(`  br label %${condLabel}`);
    }

    this.loopStack.pop();

    restoreBindings();
    for (const global of snapshotted) this.loopGlobalSnapshots.delete(global);
    this.emit(`${endLabel}:`);
  }

  /**
   * Copies the global pointers this loop only reads into locals, which the
   * loop then reads instead (BUG-824; see LoopGlobalSnapshots). Returns the
   * globals copied here, for the caller to forget after the loop.
   */
  private snapshotLoopGlobals(stmt: AST.LoopStmt): AST.VariableDecl[] {
    if (this.optimizationLevel < 1) return [];
    const outerDeferred = this.scopeStack.flatMap((scope) => scope.deferred);
    const globals = findLoopGlobalSnapshots(
      stmt,
      this.unsnapshottableGlobals,
      outerDeferred,
      (decl) => this.variableDeclMayEmitAutoDestroy(decl),
    ).filter((global) => !this.loopGlobalSnapshots.has(global));

    for (const global of globals) {
      const type = this.resolveType(
        global.typeAnnotation ?? global.resolvedType!,
      );
      const address = this.generateIdentifierAddressForGlobal(global);
      const value = this.newRegister();
      this.emit(`  ${value} = load ${type}, ${type}* ${address}`);
      const copy = this.allocateStack(`${global.name as string}.copy`, type);
      this.emit(`  store ${type} ${value}, ${type}* ${copy}`);
      this.loopGlobalSnapshots.set(global, copy);
    }
    return globals;
  }

  protected generateSwitch(stmt: AST.SwitchStmt) {
    let cond = this.withTemporaries(() =>
      this.generateExpression(stmt.expression),
    );
    let condType = this.resolveType(stmt.expression.resolvedType!);

    // Check if we are switching on an Enum
    if (condType.startsWith("%enum.")) {
      const tagReg = this.newRegister();
      this.emit(`  ${tagReg} = extractvalue ${condType} ${cond}, 0`);
      cond = tagReg;
      condType = "i32";
    }

    // Handle string switch by converting to if-else chain with strcmp
    if (condType === "i8*") {
      this.generateStringSwitch(stmt, cond);
      return;
    }

    const endLabel = this.newLabel("switch.end");
    const defaultLabel = stmt.defaultCase
      ? this.newLabel("switch.default")
      : endLabel;

    const caseLabels: { value: string; label: string; body: AST.BlockStmt }[] =
      [];
    for (const caseStmt of stmt.cases) {
      if (caseStmt.value.kind !== "Literal") {
        throw this.createError("Switch case values must be literals", caseStmt);
      }
      const val = this.generateLiteral(caseStmt.value as AST.LiteralExpr);
      const label = this.newLabel("switch.case");
      caseLabels.push({ value: val, label, body: caseStmt.body });
    }

    // Use raw output push to avoid attaching !dbg to the middle of the instruction
    this.clearBasicBlockPointerFacts();
    this.output.push(`  switch ${condType} ${cond}, label %${defaultLabel} [`);
    for (const c of caseLabels) {
      this.output.push(`    ${condType} ${c.value}, label %${c.label}`);
    }
    // Attach debug info to the end of the switch instruction
    this.emit(`  ]`);

    // push stack
    const fallthroughLabels = caseLabels.map((c) => c.label);
    if (stmt.defaultCase) {
      fallthroughLabels.push(defaultLabel);
    }
    fallthroughLabels.push(endLabel); // Fallthrough from last case goes to end
    this.switchStack.push({ labels: fallthroughLabels, activeIndex: -1 });

    for (let i = 0; i < caseLabels.length; i++) {
      const c = caseLabels[i]!;
      this.switchStack[this.switchStack.length - 1]!.activeIndex = i;
      this.emit(`${c.label}:`);
      this.generateBlock(c.body, false, false, true);
      if (!this.isTerminator(this.output[this.output.length - 1] || "")) {
        this.emit(`  br label %${endLabel}`);
      }
    }

    if (stmt.defaultCase) {
      this.switchStack[this.switchStack.length - 1]!.activeIndex =
        caseLabels.length;
      this.emit(`${defaultLabel}:`);
      this.generateBlock(stmt.defaultCase, false, false, true);
      if (!this.isTerminator(this.output[this.output.length - 1] || "")) {
        this.emit(`  br label %${endLabel}`);
      }
    }

    this.switchStack.pop();

    this.emit(`${endLabel}:`);
  }

  protected generateFallthrough(stmt: AST.FallthroughStmt) {
    if (this.switchStack.length === 0) {
      throw this.createError("Fallthrough statement outside of switch", stmt);
    }
    const ctx = this.switchStack[this.switchStack.length - 1]!;
    const nextIndex = ctx.activeIndex + 1;
    if (nextIndex >= ctx.labels.length) {
      // Should effectively break if there is nowhere to fall through to
      // But usually this means falling out of switch
      // In our setup, ctx.labels includes endLabel as the last element if we added it
    }
    const target = ctx.labels[nextIndex];
    if (target) {
      const caseDepth = this.findEnclosingScopeDepth("isSwitch");
      if (caseDepth < 0) {
        throw this.createError(
          "Internal error: Switch without case scope",
          stmt,
        );
      }
      this.emitScopeExitCleanup(caseDepth);
      this.emit(`  br label %${target}`);
    } else {
      // Fallback? Should exist due to endLabel
      // If activeIndex was -1 (logic error), or labels empty (impossible)
      throw this.createError("Invalid fallthrough target", stmt);
    }
  }

  /**
   * Generate string switch as if-else chain with strcmp
   */
  private generateStringSwitch(stmt: AST.SwitchStmt, cond: string) {
    const endLabel = this.newLabel("switch.end");
    const caseLabels: { value: string; label: string; body: AST.BlockStmt }[] =
      [];

    // Generate case labels and values
    for (const caseStmt of stmt.cases) {
      if (caseStmt.value.kind !== "Literal") {
        throw this.createError("Switch case values must be literals", caseStmt);
      }
      const val = this.generateLiteral(caseStmt.value as AST.LiteralExpr);
      const label = this.newLabel("switch.case");
      caseLabels.push({ value: val, label, body: caseStmt.body });
    }

    const defaultLabel = stmt.defaultCase
      ? this.newLabel("switch.default")
      : endLabel;

    // push stack
    const fallthroughLabels = caseLabels.map((c) => c.label);
    if (stmt.defaultCase) {
      fallthroughLabels.push(defaultLabel);
    }
    fallthroughLabels.push(endLabel);
    this.switchStack.push({ labels: fallthroughLabels, activeIndex: -1 });

    // A null string matches no case: go to `default` instead of passing null
    // to strcmp, which crashes.
    if (caseLabels.length > 0) {
      const isNull = this.newRegister();
      const compareLabel = this.newLabel("switch.compare");
      this.emit(`  ${isNull} = icmp eq i8* ${cond}, null`);
      this.emit(
        `  br i1 ${isNull}, label %${defaultLabel}, label %${compareLabel}`,
      );
      this.emit(`${compareLabel}:`);
    }

    // Generate if-else chain
    for (let i = 0; i < caseLabels.length; i++) {
      const c = caseLabels[i]!;
      const nextLabel =
        i < caseLabels.length - 1
          ? this.newLabel("switch.check")
          : defaultLabel;

      // Call strcmp
      const cmpReg = this.newRegister();
      this.emit(`  ${cmpReg} = call i32 @strcmp(i8* ${cond}, i8* ${c.value})`);

      // Check if equal (strcmp returns 0 for equal)
      const eqReg = this.newRegister();
      this.emit(`  ${eqReg} = icmp eq i32 ${cmpReg}, 0`);

      // Branch to case body or next check
      this.emit(`  br i1 ${eqReg}, label %${c.label}, label %${nextLabel}`);

      // Generate case body
      this.switchStack[this.switchStack.length - 1]!.activeIndex = i;
      this.emit(`${c.label}:`);
      this.generateBlock(c.body, false, false, true);
      if (!this.isTerminator(this.output[this.output.length - 1] || "")) {
        this.emit(`  br label %${endLabel}`);
      }

      // Continue with next check if not the last case
      if (i < caseLabels.length - 1) {
        this.emit(`${nextLabel}:`);
      }
    }

    // Generate default case
    if (stmt.defaultCase) {
      this.switchStack[this.switchStack.length - 1]!.activeIndex =
        caseLabels.length;
      this.emit(`${defaultLabel}:`);
      this.generateBlock(stmt.defaultCase, false, false, true);
      if (!this.isTerminator(this.output[this.output.length - 1] || "")) {
        this.emit(`  br label %${endLabel}`);
      }
    }

    this.switchStack.pop();

    this.emit(`${endLabel}:`);
  }

  private buildFunctionParameterList(
    params: AST.Parameter[],
    paramTypes: AST.TypeNode[],
  ): string {
    if (params.length === 0) return "";

    const firstParam = params[0]!;
    let result = this.formatFunctionParameter(firstParam, paramTypes[0]!);

    for (let i = 1; i < params.length; i++) {
      result += `, ${this.formatFunctionParameter(params[i]!, paramTypes[i]!)}`;
    }

    return result;
  }

  private formatFunctionParameter(
    param: AST.Parameter,
    paramType: AST.TypeNode,
  ): string {
    const type = this.resolveType(paramType);
    // BUG-825: `@[noalias]` promises that no other pointer reaches the
    // parameter's memory while the function runs.
    const noalias =
      param.attributes !== undefined &&
      type.endsWith("*") &&
      param.attributes.some((attr) => attr.name === "noalias")
        ? " noalias"
        : "";
    return `${type}${noalias} ${this.parameterRegister(param.name)}`;
  }

  /**
   * The LLVM value of a parameter. Values and blocks share one namespace, so
   * a parameter named like the `entry` block gets another name (BUG-601).
   */
  private parameterRegister(name: string): string {
    return name === "entry" ? "%param.entry" : `%${name}`;
  }

  private getMethodBaseName(functionName: string): string {
    const lastUnderscore = functionName.lastIndexOf("_");
    return lastUnderscore === -1
      ? functionName
      : functionName.slice(lastUnderscore + 1);
  }

  /**
   * A value receiver is a value of the method's struct, so it carries that
   * struct's vtable even when the caller handed over a child object's
   * storage (direct, virtual, bound and thunk calls pass it unconverted).
   * Calls on it then use the struct's implementations (R-STRUCT-7).
   */
  private stampValueReceiverVtable(llvmType: string, address: string): void {
    if (!llvmType.startsWith("%struct.")) return;
    const structName = llvmType.substring(8);
    const vtableGlobal = this.vtableGlobalNames.get(structName);
    const vtableLayout = this.vtableLayouts.get(structName);
    const vtableIndex = this.structLayouts.get(structName)?.get("__vtable__");
    if (!vtableGlobal || !vtableLayout || vtableIndex === undefined) return;
    const fieldPtr = this.newRegister();
    this.emit(
      `  ${fieldPtr} = getelementptr inbounds ${llvmType}, ${llvmType}* ${address}, i32 0, i32 ${vtableIndex}`,
    );
    const vtable = this.newRegister();
    this.emit(
      `  ${vtable} = bitcast [${vtableLayout.length} x i8*]* ${vtableGlobal} to i8*`,
    );
    this.emit(`  store i8* ${vtable}, i8** ${fieldPtr}`);
  }

  protected generateFunction(
    decl: AST.FunctionDecl,
    parentStruct?: AST.StructDecl | AST.EnumDecl,
    captureInfo?: LambdaCaptures,
  ) {
    // Skip generic templates unless we are instantiating them (map is populated)
    if (decl.genericParams.length > 0) {
      const isInstantiating = decl.genericParams.every((p) => {
        const pName = p.name.trim();
        if (!this.currentTypeMap.has(pName)) return false;
        const mapped = this.currentTypeMap.get(pName)!;
        // Check if mapped type is a placeholder (maps to itself)
        if (mapped.kind === "BasicType" && (mapped as any).name === pName) {
          return false; // Treat as not instantiated
        }
        return true;
      });
      if (!isInstantiating) return;
    }

    // Also skip methods of generic structs/enums unless instantiated
    if (parentStruct && parentStruct.genericParams.length > 0) {
      const isInstantiating = parentStruct.genericParams.every((p) => {
        const pName = p.name.trim();
        if (!this.currentTypeMap.has(pName)) {
          return false;
        }
        const mapped = this.currentTypeMap.get(pName)!;
        // Check if mapped type is a placeholder (maps to itself)
        if (mapped.kind === "BasicType" && (mapped as any).name === pName) {
          return false; // Treat as not instantiated
        }
        return true;
      });
      if (!isInstantiating) {
        return;
      }
    }

    // Save state for re-entrancy (e.g. when resolving types triggers monomorphization)
    const prevCurrentFunctionStackAllocations =
      this.currentFunctionStackAllocations;
    const prevCurrentFunctionHasExceptionHandler =
      this.currentFunctionHasExceptionHandler;
    const prevRegisterCount = this.registerCount;
    const prevLabelCount = this.labelCount;
    const prevUnownedValues = this.unownedValues;
    const prevStoresViews = this.storesViews;
    const prevStackAllocCount = this.stackAllocCount;
    const prevCurrentFunctionReturnType = this.currentFunctionReturnType;
    const prevCurrentFunctionName = this.currentFunctionName;
    const prevCurrentFunctionIsCExport = this.currentFunctionIsCExport;
    const prevLocals = this.locals;
    const prevLocalPointers = this.localPointers;
    const prevLocalTypes = this.localTypes;
    const prevBasicBlockNonNullPointers = this.basicBlockNonNullPointers;
    const prevBasicBlockNonNullPointerExpressions =
      this.basicBlockNonNullPointerExpressions;
    const prevBasicBlockCallStableNonNullPointerExpressions =
      this.basicBlockCallStableNonNullPointerExpressions;
    const prevBasicBlockNonZeroIntegerExpressions =
      this.basicBlockNonZeroIntegerExpressions;
    const prevCurrentFunctionAddressEscapedLocals =
      this.currentFunctionAddressEscapedLocals;
    const prevOnReturn = this.onReturn;
    const prevIsMainWithVoidReturn = this.isMainWithVoidReturn;
    const prevGeneratingFunctionBody = this.generatingFunctionBody;
    const prevSubprogramId = this.currentSubprogramId;
    const prevDebugScopeId = this.currentDebugScopeId;
    const prevFunctionDebugLocation = this.currentFunctionDebugLocation;
    const prevCurrentFunctionEmitsStackFrameHooks =
      this.currentFunctionEmitsStackFrameHooks;
    const prevCurrentFunctionUnchecked = this.currentFunctionUnchecked;
    const prevCurrentFunctionNoSignedWrap = this.currentFunctionNoSignedWrap;
    const prevCurrentFunctionUsesAllocaStackLimitProbe =
      this.currentFunctionUsesAllocaStackLimitProbe;

    try {
      this.currentFunctionStackAllocations = [];
      this.currentFunctionHasExceptionHandler = false;
      this.currentFunctionDebugLocation = decl.location;
      this.registerCount = 0;
      this.labelCount = 0;
      this.unownedValues = new Set();
      this.storesViews = false;
      this.stackAllocCount = 0;
      this.currentFunctionReturnType = decl.returnType;
      this.currentFunctionName = decl.name;
      this.currentFunctionIsCExport = Boolean(decl.cExportName);
      this.currentFunctionUnchecked = (decl.attributes ?? []).some(
        (attribute) => attribute.name === "unchecked",
      );
      this.currentFunctionNoSignedWrap = (decl.attributes ?? []).some(
        (attribute) => attribute.name === "nsw",
      );
      this.locals = new Set();
      this.localPointers = new Map();
      this.localTypes = new Map();
      this.basicBlockNonNullPointers = new Map();
      this.basicBlockNonNullPointerExpressions = new Map();
      this.basicBlockCallStableNonNullPointerExpressions = new Map();
      this.basicBlockNonZeroIntegerExpressions = undefined;
      this.currentFunctionAddressEscapedLocals = new Set();
      this.generatingFunctionBody = true;

      let name = decl.name;
      const funcType = decl.resolvedType as AST.FunctionTypeNode;
      let effectiveFuncType = funcType;

      if (
        decl.resolvedType &&
        (decl.resolvedType.kind === "FunctionType" ||
          decl.resolvedType.kind === "LambdaType")
      ) {
        let genericArgs: AST.TypeNode[] = [];
        if (decl.genericParams.length > 0) {
          genericArgs = decl.genericParams.map((p) =>
            this.currentTypeMap.get(p.name)!,
          );
        }
        // Substitute generic types in function signature before mangling
        const substitutedFuncType =
          decl.genericParams.length === 0 && this.currentTypeMap.size === 0
            ? funcType
            : (this.substituteType(
                funcType,
                this.currentTypeMap,
              ) as AST.FunctionTypeNode);
        effectiveFuncType = substitutedFuncType;

        name = this.getMangledName(
          decl.name,
          substitutedFuncType,
          false,
          genericArgs,
        );
      }

      // Update currentFunctionReturnType to use the resolved/substituted return type
      this.currentFunctionReturnType = effectiveFuncType.returnType;

      if (this.definedFunctions.has(name)) {
        return;
      }
      this.definedFunctions.add(name);
      this.definitionFiles.set(name, decl.location.file);

      // DWARF: Create subprogram
      if (this.generateDwarf) {
        const file = decl.location.file || this.currentFilePath;
        const returnTypeId = this.getDwarfTypeId(effectiveFuncType.returnType);
        const paramTypeIds = effectiveFuncType.paramTypes.map((t) =>
          this.getDwarfTypeId(t),
        );
        const subroutineTypeId = this.debugInfoGenerator.createSubroutineType(
          returnTypeId,
          paramTypeIds,
        );

        this.currentSubprogramId = this.debugInfoGenerator.createSubprogram(
          decl.name,
          decl.location.startLine,
          file,
          subroutineTypeId,
        );
        this.currentDebugScopeId = this.currentSubprogramId;
      }

      // A destructor also runs the nearest one its struct inherits.
      const inherited =
        parentStruct?.kind === "StructDecl" &&
        decl.name === `${parentStruct.name}_destroy`
          ? this.findInheritedDestructor(parentStruct)
          : undefined;
      this.onReturn = inherited
        ? () => this.emitParentDestroy(inherited, decl)
        : undefined;

      // Prevent duplicate generation
      if (this.emittedFunctions.has(name)) {
        return;
      }
      this.emittedFunctions.add(name);

      let retType = this.resolveType(effectiveFuncType.returnType);

      // Special case: if this is main with void return, change to i32 for exit code
      this.isMainWithVoidReturn = decl.name === "main" && retType === "void";
      if (this.isMainWithVoidReturn) {
        retType = "i32";
      }
      this.currentFunctionEmitsStackFrameHooks =
        this.shouldEmitStackFrameHooksForFunction(decl, name) ||
        // A returned callback may later enter BPL without another public call.
        (this.currentFunctionIsCExport &&
          effectiveFuncType.returnType.kind === "FunctionType");
      this.currentFunctionUsesAllocaStackLimitProbe = false;
      if (
        this.currentFunctionEmitsStackFrameHooks &&
        this.shouldUseStackLimitProbe()
      ) {
        const hasDirectRecursiveCall = this.hasDirectRecursiveCall(decl);
        this.currentFunctionUsesAllocaStackLimitProbe =
          !hasDirectRecursiveCall || this.hasDirectTailRecursiveReturn(decl);
      }
      const preStackLimitBaseCase = this.getPreStackLimitBaseCase(
        decl,
        parentStruct,
        captureInfo,
      );

      // Special handling for main function to accept argc/argv
      let params: string;
      if (decl.name === "main") {
        params = "i32 %argc, i8** %argv";
      } else {
        // Add implicit context parameter ONLY for lambdas/closures
        // Functions (Func<T>) are raw pointers and do not take extra context args
        let ctxParam = "";

        // This check detects if we are generating a lambda body (from expression)
        // vs a distinct named function (frame)
        const isLambda = !!captureInfo || /^lambda_(M\d+_)?L\d/.test(decl.name);

        if (isLambda) {
          ctxParam = "i8* %__closure_ctx";
        }

        const userParams = this.buildFunctionParameterList(
          decl.params,
          funcType.paramTypes,
        );

        if (isLambda) {
          params = userParams ? `${ctxParam}, ${userParams}` : ctxParam;
        } else {
          params = userParams;
        }
      }

      let linkage = "";
      if (name.startsWith("Type_") || isRuntimeHelperName(name)) {
        linkage += "linkonce_odr ";
      } else if (
        this.useLinkOnceOdrForStdLib &&
        this.stdLibPath &&
        decl.location &&
        decl.location.file &&
        decl.location.file.startsWith(this.stdLibPath)
      ) {
        linkage += "linkonce_odr ";
      }
      // Weak ODR definitions can be preempted in a shared library. Claiming
      // dso_local makes i386 emit direct calls requiring text relocations.
      if (this.optimizationLevel >= 2 && !linkage.includes("linkonce_odr")) {
        linkage += "dso_local ";
      }
      let dbgSuffix = "";
      if (this.generateDwarf && this.currentSubprogramId !== -1) {
        dbgSuffix = ` !dbg !${this.currentSubprogramId}`;
      }
      const attrGroupId = this.getFunctionAttributeGroupId(decl);
      const attrSuffix = attrGroupId === undefined ? "" : ` #${attrGroupId}`;
      const alignSuffix = this.optimizationLevel >= 3 ? " align 64" : "";
      const returnExtension = this.getCAbiReturnExtension(
        effectiveFuncType.returnType,
      );
      this.emit(
        `define ${linkage}${returnExtension}${retType} @${name}(${params})${attrSuffix}${alignSuffix}${dbgSuffix} {`,
      );
      this.emit("entry:");
      const stackAllocationIndex = this.output.length;
      this.emit(""); // Reserve one output entry without shifting tracked indices.
      if (name === "main") this.noteNativeMainEntryPoint();

      // Unpack closure context if present
      if (captureInfo) {
        const structType = `%struct.${captureInfo.name}`;
        const ctxPtr = this.newRegister();
        this.emit(`  ${ctxPtr} = bitcast i8* %__closure_ctx to ${structType}*`);

        captureInfo.fields.forEach((field, index) => {
          const fieldPtr = this.newRegister();
          this.emit(
            `  ${fieldPtr} = getelementptr inbounds ${structType}, ${structType}* ${ctxPtr}, i32 0, i32 ${index}`,
          );

          if (field.byReference) {
            // The capture holds the variable's address: use it as the
            // local's storage so reads and writes reach the variable.
            const address = this.newRegister();
            this.emit(
              `  ${address} = load ${field.type}*, ${field.type}** ${fieldPtr}`,
            );
            this.locals.add(field.name);
            this.localPointers.set(field.name, address);
            this.localTypes.set(field.name, field.typeNode);
            // A debugger needs a place that keeps the address.
            if (this.generateDwarf) {
              const slot = this.allocateStackSlot(`${field.type}*`, "captured");
              this.emit(
                `  store ${field.type}* ${address}, ${field.type}** ${slot}`,
              );
              this.describeLocal(
                {
                  name: field.name,
                  llvmType: `${field.type}*`,
                  address: slot,
                  type: field.typeNode,
                  location: field.location,
                },
                { indirect: true },
              );
            }
            return;
          }

          const val = this.newRegister();
          this.emit(
            `  ${val} = load ${field.type}, ${field.type}* ${fieldPtr}`,
          );

          const alloca = this.allocateStack(field.name, field.type);
          this.emit(`  store ${field.type} ${val}, ${field.type}* ${alloca}`);

          this.locals.add(field.name);
          this.localPointers.set(field.name, alloca);
          this.localTypes.set(field.name, field.typeNode);
          this.describeLocal({
            name: field.name,
            llvmType: field.type,
            address: alloca,
            type: field.typeNode,
            location: field.location,
          });
        });
        if (captureInfo.releaseOnEntry) {
          // Captures have been copied into locals. Release before user code so
          // a throw or return cannot abandon the deferred capture allocation.
          this.emit(`  call void @free(i8* %__closure_ctx)`);
        }
      }

      // Stack overflow check
      if (!preStackLimitBaseCase) {
        this.emitStackFrameEnter();
      }

      // Store argc/argv in global variables for main function
      if (name === "main") {
        this.emit(`  store i32 %argc, i32* @__bpl_argc_value`);
        this.noteGeneratedMainArgcStore();
        this.emit(`  store i8** %argv, i8*** @__bpl_argv_value`);
        this.noteGeneratedMainArgvStore();
      }

      // Allocate stack space for parameters to make them mutable
      // A by-value argument is always a transfer, because copying a value that
      // owns a destructor is rejected during checking, so the callee's storage
      // is the only owner and destroys it when the frame ends.
      const ownedParameters: {
        name: string;
        address: string;
        type: AST.TypeNode;
      }[] = [];
      for (let i = 0; i < decl.params.length; i++) {
        const param = decl.params[i]!;
        this.locals.add(param.name);
        this.localTypes.set(param.name, effectiveFuncType.paramTypes[i]!);
        const type = this.resolveType(effectiveFuncType.paramTypes[i]!);
        let paramReg = this.parameterRegister(param.name);
        if (name === "main") {
          paramReg = i === 0 ? "%argc" : "%argv";
        }
        let stackAddr: string;

        if (param.isVariadic) {
          // Variadic parameter is passed as pointer (already handled by TypeChecker)
          stackAddr = this.allocateStack(param.name, type);
          this.emit(`  store ${type} ${paramReg}, ${type}* ${stackAddr}`);

          const nameOfCountArg = decl.params[i + 1];
          if (!nameOfCountArg || i + 2 !== decl.params.length) {
            throw new CompilerError(
              "Last argument must be count:int that will contain number of variadic arguments, it's passed implicitly",
              "have ...args: Type, count: int",
              decl.params[i]?.location!,
            );
          }

          // Store the implicit count
          const countName = nameOfCountArg.name;
          const countReg = `%${countName}`;
          const countAddr = this.allocateStack(countName, "i32");
          this.emit(`  store i32 ${countReg}, i32* ${countAddr}`);

          // Register as local variable so it can be resolved
          this.locals.add(countName);
          this.localPointers.set(countName, countAddr);
        } else {
          stackAddr = this.allocateStack(param.name, type);
          this.emit(`  store ${type} ${paramReg}, ${type}* ${stackAddr}`);
          if (
            i === 0 &&
            param.name === "this" &&
            parentStruct?.kind === "StructDecl"
          ) {
            this.stampValueReceiverVtable(type, stackAddr);
          }
          const paramTypeNode = effectiveFuncType.paramTypes[i]!;
          if (this.ownsAutoDestroy(paramTypeNode)) {
            ownedParameters.push({
              name: param.name,
              address: stackAddr,
              type: paramTypeNode,
            });
          }
        }

        this.describeLocal(
          {
            name: param.name,
            llvmType: type,
            address: stackAddr,
            type: effectiveFuncType.paramTypes[i]!,
            location: decl.location,
          },
          { argument: i + 1 },
        );
      }

      this.emitRuntimeGenericConstraintChecks(decl, effectiveFuncType);

      // BUG-136 FIX: For `init` instance methods on structs with vtables,
      // inject vtable initialization at the start of the method body.
      // This ensures heap-allocated structs (via malloc) have their vtable
      // set before any other methods are called through virtual dispatch.
      //
      // Note: `init` is an instance method that takes `this: *Struct` as first param.
      // This is different from `new()` which is a static factory method.
      // When methods are generated, their name is mangled to `StructName_methodName`,
      // so we need to check if the name ends with `_init` rather than equals `init`.
      const isInitMethod =
        parentStruct &&
        parentStruct.kind === "StructDecl" &&
        decl.params.length > 0 &&
        decl.params[0]!.name === "this" &&
        this.getMethodBaseName(decl.name) === "init";

      if (isInitMethod) {
        // Get the struct name (may be mangled for generics)
        let structName = parentStruct.name;
        if (
          parentStruct.genericParams.length > 0 &&
          this.currentTypeMap.size > 0
        ) {
          const genericArgs = parentStruct.genericParams.map((p) =>
            this.currentTypeMap.get(p.name)!,
          );
          const mangledType = this.resolveMonomorphizedType(
            parentStruct,
            genericArgs,
          );
          if (mangledType.startsWith("%struct.")) {
            structName = mangledType.substring(8);
          }
        }

        // Check if struct has a vtable
        const vtableGlobal = this.vtableGlobalNames.get(structName);
        const vtableLayout = this.vtableLayouts.get(structName);
        const structLayout = this.structLayouts.get(structName);
        const vtableIndex = structLayout?.get("__vtable__");

        if (vtableGlobal && vtableLayout && vtableIndex !== undefined) {
          const structTypeStr = `%struct.${structName}`;
          const arrayType = `[${vtableLayout.length} x i8*]`;

          // Load 'this' pointer from its stack slot
          const thisAddr = this.localPointers.get("this");
          if (thisAddr) {
            const thisPtr = this.newRegister();
            this.emit(
              `  ${thisPtr} = load ${structTypeStr}*, ${structTypeStr}** ${thisAddr}`,
            );

            // Get pointer to vtable field (field 0 or at vtableIndex)
            const vtableFieldPtr = this.newRegister();
            this.emit(
              `  ${vtableFieldPtr} = getelementptr inbounds ${structTypeStr}, ${structTypeStr}* ${thisPtr}, i32 0, i32 ${vtableIndex}`,
            );

            // Store vtable pointer
            const vtableCast = this.newRegister();
            this.emit(
              `  ${vtableCast} = bitcast ${arrayType}* ${vtableGlobal} to i8*`,
            );
            this.emit(`  store i8* ${vtableCast}, i8** ${vtableFieldPtr}`);
          }
        }
      }

      if (preStackLimitBaseCase) {
        this.generateIf(preStackLimitBaseCase);
        // The probe's overflow edge terminates, so base-case facts survive.
        const nonNullPointerExpressions =
          this.getValidBasicBlockPointerExpressionProofKeys();
        this.emitStackFrameEnter();
        this.markBasicBlockPointerExpressionsNonNull(nonNullPointerExpressions);
        this.generateBlock(
          {
            ...decl.body,
            statements: decl.body.statements.slice(1),
          },
          false,
          true,
          false,
          undefined,
          ownedParameters,
        );
      } else {
        this.generateBlock(
          decl.body,
          false,
          true,
          false,
          undefined,
          ownedParameters,
        );
      }

      // Handle implicit returns based on function type
      // Don't emit implicit return if the block is already terminated
      const isTerminator = this.isTerminator(
        this.output[this.output.length - 1] || "",
      );

      if (!isTerminator) {
        // Decrement stack depth
        this.emitStackFrameExit();

        if (this.onReturn) this.onReturn();

        if (this.isMainWithVoidReturn) {
          // Main was declared void but we changed it to i32, return 0
          this.emit("  ret i32 0");
        } else if (retType === "void") {
          this.emit("  ret void");
        } else if (retType.endsWith("*")) {
          // Pointer type - return null
          this.emit(`  ret ${retType} null`);
        } else if (retType === "i32" || retType === "i64") {
          // Non-void function without explicit return, return 0 as default
          this.emit(`  ret ${retType} 0`);
        } else {
          this.emit("  unreachable");
        }
      }

      // Fixed-size slots belong to the entry block. Allocating them at their
      // use site would consume more stack on every loop iteration, especially
      // around setjmp where LLVM cannot reliably move the allocations itself.
      this.output[stackAllocationIndex] =
        this.currentFunctionStackAllocations.join("\n");
      // generateTry marks the function during normal emission. Only handler
      // functions need this pass; no eager body/semantic-graph walk is needed.
      if (this.currentFunctionHasExceptionHandler) {
        for (
          let index = stackAllocationIndex + 1;
          index < this.output.length;
          index++
        ) {
          this.output[index] = this.output[index]!.replace(
            /^(\s*(?:%[^=]+ = load|store) )(?!volatile\b|atomic\b)/gm,
            "$1volatile ",
          );
        }
      }
      this.emit("}");
      this.emit("");
    } finally {
      // Restore state
      this.currentFunctionStackAllocations =
        prevCurrentFunctionStackAllocations;
      this.currentFunctionHasExceptionHandler =
        prevCurrentFunctionHasExceptionHandler;
      this.registerCount = prevRegisterCount;
      this.unownedValues = prevUnownedValues;
      this.storesViews = prevStoresViews;
      this.labelCount = prevLabelCount;
      this.stackAllocCount = prevStackAllocCount;
      this.currentFunctionReturnType = prevCurrentFunctionReturnType;
      this.currentFunctionName = prevCurrentFunctionName;
      this.currentFunctionIsCExport = prevCurrentFunctionIsCExport;
      this.locals = prevLocals;
      this.currentSubprogramId = prevSubprogramId;
      this.currentDebugScopeId = prevDebugScopeId;
      this.currentFunctionDebugLocation = prevFunctionDebugLocation;
      this.localPointers = prevLocalPointers;
      this.localTypes = prevLocalTypes;
      this.basicBlockNonNullPointers = prevBasicBlockNonNullPointers;
      this.basicBlockNonNullPointerExpressions =
        prevBasicBlockNonNullPointerExpressions;
      this.basicBlockCallStableNonNullPointerExpressions =
        prevBasicBlockCallStableNonNullPointerExpressions;
      this.basicBlockNonZeroIntegerExpressions =
        prevBasicBlockNonZeroIntegerExpressions;
      this.currentFunctionAddressEscapedLocals =
        prevCurrentFunctionAddressEscapedLocals;
      this.onReturn = prevOnReturn;
      this.isMainWithVoidReturn = prevIsMainWithVoidReturn;
      this.generatingFunctionBody = prevGeneratingFunctionBody;
      this.currentFunctionEmitsStackFrameHooks =
        prevCurrentFunctionEmitsStackFrameHooks;
      this.currentFunctionUnchecked = prevCurrentFunctionUnchecked;
      this.currentFunctionNoSignedWrap = prevCurrentFunctionNoSignedWrap;
      this.currentFunctionUsesAllocaStackLimitProbe =
        prevCurrentFunctionUsesAllocaStackLimitProbe;
    }
  }

  protected generateArrayInitialization(
    baseAddr: string,
    arrayTypeStr: string,
    typeNode: AST.BasicTypeNode,
    structDecl: AST.StructDecl,
    newMethod: AST.FunctionDecl,
  ) {
    // Calculate total elements
    let totalElements = 1;
    for (const dim of typeNode.arrayDimensions) {
      if (dim === null) {
        // Should not happen for stack-allocated arrays
        return;
      }
      totalElements *= dim;
    }

    // Resolve struct type and constructor name
    let structName = structDecl.name;
    let methodType = newMethod.resolvedType as AST.FunctionTypeNode;
    let structTypeStr = `%struct.${structName}`;

    // Handle generics
    if (typeNode.genericArgs.length > 0) {
      // 1. Get mangled struct name from 'type' string
      // type is like "[3 x %struct.Point_i32]"
      const match = arrayTypeStr.match(/%struct\.([a-zA-Z0-9_]+)/);
      if (match) {
        structName = match[1]!;
        structTypeStr = `%struct.${structName}`;
      }

      // 2. Substitute types in method signature
      const typeMap = new Map<string, AST.TypeNode>();
      for (let i = 0; i < structDecl.genericParams.length; i++) {
        if (i < typeNode.genericArgs.length) {
          typeMap.set(
            structDecl.genericParams[i]!.name,
            typeNode.genericArgs[i]!,
          );
        }
      }
      methodType = this.substituteType(
        methodType,
        typeMap,
      ) as AST.FunctionTypeNode;
    }

    const methodName = `${structName}_new`;
    const ctorName = this.getMangledName(methodName, methodType);

    const isInstanceInit =
      newMethod.params.length === 1 && newMethod.params[0]!.name === "this";

    // Cast array pointer to pointer to first element (flat)
    const elemPtr = this.newRegister();
    this.emit(
      `  ${elemPtr} = bitcast ${arrayTypeStr}* ${baseAddr} to ${structTypeStr}*`,
    );

    const loopHead = this.newLabel("array_init.head");
    const loopBody = this.newLabel("array_init.body");
    const loopEnd = this.newLabel("array_init.end");

    // Get vtable info for initialization before constructor call
    const vtableGlobal = this.vtableGlobalNames.get(structName);
    const vtableLayout = this.vtableLayouts.get(structName);
    const structLayout = this.structLayouts.get(structName);
    const vtableIndex = structLayout?.get("__vtable__");
    const hasVtable = vtableGlobal && vtableLayout && vtableIndex !== undefined;

    // Allocate loop counter
    const counterPtr = this.allocateStack("init_idx", "i32");
    this.emit(`  store i32 0, i32* ${counterPtr}`);

    this.emit(`  br label %${loopHead}`);
    this.emit(`${loopHead}:`);

    const counter = this.newRegister();
    this.emit(`  ${counter} = load i32, i32* ${counterPtr}`);

    const cmp = this.newRegister();
    this.emit(`  ${cmp} = icmp slt i32 ${counter}, ${totalElements}`);
    this.emit(`  br i1 ${cmp}, label %${loopBody}, label %${loopEnd}`);

    this.emit(`${loopBody}:`);

    // Get pointer to current element
    const currentElemPtr = this.newRegister();
    this.emit(
      `  ${currentElemPtr} = getelementptr ${structTypeStr}, ${structTypeStr}* ${elemPtr}, i32 ${counter}`,
    );

    // Initialize vtable BEFORE calling constructor (in case constructor uses virtual dispatch)
    if (hasVtable) {
      const vtableFieldPtr = this.newRegister();
      this.emit(
        `  ${vtableFieldPtr} = getelementptr inbounds ${structTypeStr}, ${structTypeStr}* ${currentElemPtr}, i32 0, i32 ${vtableIndex}`,
      );
      const arrayType = `[${vtableLayout!.length} x i8*]`;
      const vtableCast = this.newRegister();
      this.emit(
        `  ${vtableCast} = bitcast ${arrayType}* ${vtableGlobal} to i8*`,
      );
      this.emit(`  store i8* ${vtableCast}, i8** ${vtableFieldPtr}`);
    }

    if (isInstanceInit) {
      // Call constructor
      this.emit(
        `  call void @${ctorName}(${structTypeStr}* ${currentElemPtr})`,
      );
    } else {
      // Call static factory
      const val = this.newRegister();
      this.emit(`  ${val} = call ${structTypeStr} @${ctorName}()`);
      this.emit(
        `  store ${structTypeStr} ${val}, ${structTypeStr}* ${currentElemPtr}`,
      );
    }

    // Increment counter
    const nextCounter = this.newRegister();
    this.emit(`  ${nextCounter} = add i32 ${counter}, 1`);
    this.emit(`  store i32 ${nextCounter}, i32* ${counterPtr}`);

    this.emit(`  br label %${loopHead}`);

    this.emit(`${loopEnd}:`);
  }

  /**
   * Initialize vtables for array elements when struct has methods but no new() constructor.
   * This ensures method dispatch works correctly even without explicit construction.
   */
  protected generateArrayVTableInitialization(
    baseAddr: string,
    arrayTypeStr: string,
    typeNode: AST.BasicTypeNode,
    structDecl: AST.StructDecl,
  ) {
    // Calculate total elements
    let totalElements = 1;
    for (const dim of typeNode.arrayDimensions) {
      if (dim === null) {
        // Should not happen for stack-allocated arrays
        return;
      }
      totalElements *= dim;
    }

    // Resolve struct type
    let structName = structDecl.name;
    let structTypeStr = `%struct.${structName}`;

    // Handle generics
    if (typeNode.genericArgs.length > 0) {
      const match = arrayTypeStr.match(/%struct\.([a-zA-Z0-9_]+)/);
      if (match) {
        structName = match[1]!;
        structTypeStr = `%struct.${structName}`;
      }
    }

    // Get vtable info
    const vtableGlobal = this.vtableGlobalNames.get(structName);
    const vtableLayout = this.vtableLayouts.get(structName);
    const structLayout = this.structLayouts.get(structName);

    if (!vtableGlobal || !vtableLayout || !structLayout) {
      // No vtable for this struct
      return;
    }

    const vtableIndex = structLayout.get("__vtable__");
    if (vtableIndex === undefined) {
      return;
    }

    const arrayType = `[${vtableLayout.length} x i8*]`;

    // Cast array pointer to pointer to first element (flat)
    const elemPtr = this.newRegister();
    this.emit(
      `  ${elemPtr} = bitcast ${arrayTypeStr}* ${baseAddr} to ${structTypeStr}*`,
    );

    const loopHead = this.newLabel("vtable_init.head");
    const loopBody = this.newLabel("vtable_init.body");
    const loopEnd = this.newLabel("vtable_init.end");

    // Allocate loop counter
    const counterPtr = this.allocateStack("vtable_init_idx", "i32");
    this.emit(`  store i32 0, i32* ${counterPtr}`);

    this.emit(`  br label %${loopHead}`);
    this.emit(`${loopHead}:`);

    const counter = this.newRegister();
    this.emit(`  ${counter} = load i32, i32* ${counterPtr}`);

    const cmp = this.newRegister();
    this.emit(`  ${cmp} = icmp slt i32 ${counter}, ${totalElements}`);
    this.emit(`  br i1 ${cmp}, label %${loopBody}, label %${loopEnd}`);

    this.emit(`${loopBody}:`);

    // Get pointer to current element
    const currentElemPtr = this.newRegister();
    this.emit(
      `  ${currentElemPtr} = getelementptr ${structTypeStr}, ${structTypeStr}* ${elemPtr}, i32 ${counter}`,
    );

    // Get pointer to vtable field
    const vtableFieldPtr = this.newRegister();
    this.emit(
      `  ${vtableFieldPtr} = getelementptr inbounds ${structTypeStr}, ${structTypeStr}* ${currentElemPtr}, i32 0, i32 ${vtableIndex}`,
    );

    // Store vtable pointer
    const vtableCast = this.newRegister();
    this.emit(`  ${vtableCast} = bitcast ${arrayType}* ${vtableGlobal} to i8*`);
    this.emit(`  store i8* ${vtableCast}, i8** ${vtableFieldPtr}`);

    // Increment counter
    const nextCounter = this.newRegister();
    this.emit(`  ${nextCounter} = add i32 ${counter}, 1`);
    this.emit(`  store i32 ${nextCounter}, i32* ${counterPtr}`);

    this.emit(`  br label %${loopHead}`);

    this.emit(`${loopEnd}:`);
  }
}
