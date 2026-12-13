/**
 * Handles exception handling code generation (try/catch/throw/defer).
 *
 * Generates code for:
 * - try/catch block compilation with LLVM landingpad
 * - throw statement code generation
 * - Exception type matching and dispatch
 * - catch-all handling (catch { })
 * - defer statement cleanup handlers
 * - Stack unwinding support
 *
 * @extends ExpressionGenerator
 * @see ARCHITECTURE.md for the full inheritance hierarchy
 */
import * as AST from "../../common/AST";
import { ExpressionGenerator } from "./ExpressionGenerator";
import { BOXED_EXCEPTION_TYPE } from "./TypeGenerator";

export abstract class ExceptionGenerator extends ExpressionGenerator {
  protected abstract generateBlock(
    block: AST.BlockStmt,
    isLoop?: boolean,
    isFunction?: boolean,
    isSwitch?: boolean,
    previousExceptionFrame?: string,
    ownedStorage?: readonly {
      name: string;
      address: string;
      type: AST.TypeNode;
    }[],
  ): void;
  protected abstract getDestroyThunk(
    type: AST.TypeNode,
    location: AST.ASTNode["location"],
  ): { thunk: string; llvmType: string };
  protected abstract generateStatement(stmt: AST.Statement): void;
  protected abstract releaseThrownLocal(movedAddress?: string): void;
  protected abstract getThrownAutoDestroyAddress(
    expr: AST.Expression,
    destTypeNode: AST.TypeNode,
  ): string | undefined;

  protected generateTry(stmt: AST.TryStmt) {
    this.currentFunctionHasExceptionHandler = true;
    const catchLabel = this.newLabel("try.catch");
    const endLabel = this.newLabel("try.end");
    let hasContinuation = false;

    // 1. Allocate ExceptionFrame
    const framePtr = this.allocateStack(
      "exception_frame",
      "%struct.__bpl_ExceptionFrame",
    );

    // 2. Link previous frame
    const prevFramePtrReg = this.newRegister();
    this.emit(
      `  ${prevFramePtrReg} = load %struct.__bpl_ExceptionFrame*, %struct.__bpl_ExceptionFrame** @exception_top`,
    );

    const prevFieldPtr = this.newRegister();
    this.emit(
      `  ${prevFieldPtr} = getelementptr inbounds %struct.__bpl_ExceptionFrame, %struct.__bpl_ExceptionFrame* ${framePtr}, i32 0, i32 1`,
    );
    this.emit(
      `  store %struct.__bpl_ExceptionFrame* ${prevFramePtrReg}, %struct.__bpl_ExceptionFrame** ${prevFieldPtr}`,
    );

    // Save current defer_top
    const currentDeferTop = this.newRegister();
    this.emit(
      `  ${currentDeferTop} = load %struct.__bpl_DeferNode*, %struct.__bpl_DeferNode** @defer_top`,
    );
    const deferFieldPtr = this.newRegister();
    this.emit(
      `  ${deferFieldPtr} = getelementptr inbounds %struct.__bpl_ExceptionFrame, %struct.__bpl_ExceptionFrame* ${framePtr}, i32 0, i32 2`,
    );
    this.emit(
      `  store %struct.__bpl_DeferNode* ${currentDeferTop}, %struct.__bpl_DeferNode** ${deferFieldPtr}`,
    );

    // 3. Set new top
    this.emit(
      `  store %struct.__bpl_ExceptionFrame* ${framePtr}, %struct.__bpl_ExceptionFrame** @exception_top`,
    );

    // A nonlocal return skips the exit hooks of every unwound function. Save
    // this handler's depth before setjmp and restore it on the catch path.
    const savedStackDepth = this.newRegister();
    this.emit(`  ${savedStackDepth} = load i32, i32* @__bpl_stack_depth`);

    // 4. Call setjmp on buf
    const bufFieldPtr = this.newRegister();
    this.emit(
      `  ${bufFieldPtr} = getelementptr inbounds %struct.__bpl_ExceptionFrame, %struct.__bpl_ExceptionFrame* ${framePtr}, i32 0, i32 0`,
    );

    // Cast to i8* for setjmp
    const bufVoidPtr = this.newRegister();
    this.emit(`  ${bufVoidPtr} = bitcast [32 x i64]* ${bufFieldPtr} to i8*`);

    const setjmpResult = this.newRegister();
    this.emit(`  ${setjmpResult} = call i32 @setjmp(i8* ${bufVoidPtr})`);

    // 5. Check result
    const isException = this.newRegister();
    this.emit(`  ${isException} = icmp ne i32 ${setjmpResult}, 0`);

    const tryBodyLabel = this.newLabel("try.body");
    this.emit(
      `  br i1 ${isException}, label %${catchLabel}, label %${tryBodyLabel}`,
    );

    // Try Body
    this.emit(`${tryBodyLabel}:`);
    this.generateBlock(stmt.tryBlock, false, false, false, prevFramePtrReg);

    // Block cleanup restores the previous handler on all normal scope exits.
    if (!this.isTerminator(this.output[this.output.length - 1] || "")) {
      hasContinuation = true;
      this.emit(`  br label %${endLabel}`);
    }

    // Catch Block
    this.emit(`${catchLabel}:`);
    this.emit(`  store i32 ${savedStackDepth}, i32* @__bpl_stack_depth`);
    // NOTE: setjmp returning != 0 means we are back here.
    // The exception_top is still pointing to our frame because longjmp unwound to here.
    // We must restore exception_top to prev before executing catch block (so catching doesn't loop?)
    // Or we keep it if we want to rethrow?
    // Standard practice: pop it.
    this.emit(
      `  store %struct.__bpl_ExceptionFrame* ${prevFramePtrReg}, %struct.__bpl_ExceptionFrame** @exception_top`,
    );

    // Dispatch based on type
    const exceptionTypeReg = this.newRegister();
    this.emit(`  ${exceptionTypeReg} = load i32, i32* @exception_type`);

    // Generate checks for each catch clause
    // catch (e: int) checks if @exception_type == 1
    // catch { } (no type) is a catch-all

    // Find if there's a catch-all clause (clause with null type)
    const hasCatchAll = stmt.catchClauses.some((c) => c.type === null);
    const rethrowLabel = hasCatchAll
      ? endLabel
      : this.newLabel("catch.rethrow");

    // Let's gather labels first.
    const clauseLabels = stmt.catchClauses.map((_, i) => ({
      check: this.newLabel(`catch.check.${i}`),
      body: this.newLabel(`catch.body.${i}`),
    }));

    // Jump to first check or end
    if (stmt.catchClauses.length > 0) {
      this.emit(`  br label %${clauseLabels[0]!.check}`);
    } else {
      this.emit(`  br label %${rethrowLabel}`);
    }

    for (let i = 0; i < stmt.catchClauses.length; i++) {
      const clause = stmt.catchClauses[i]!;
      const labels = clauseLabels[i]!;
      const isCatchAll = clause.type === null;

      let nextTarget: string;
      if (i < stmt.catchClauses.length - 1) {
        nextTarget = clauseLabels[i + 1]!.check;
      } else {
        nextTarget = rethrowLabel;
      }

      this.emit(`${labels.check}:`);

      if (isCatchAll) {
        // Catch-all: unconditionally jump to body
        this.emit(`  br label %${labels.body}`);
      } else {
        const targetTypeId = this.getTypeIdFromNode(clause.type!);
        const typeMatch = this.newRegister();
        this.emit(
          `  ${typeMatch} = icmp eq i32 ${exceptionTypeReg}, ${targetTypeId}`,
        );
        this.emit(
          `  br i1 ${typeMatch}, label %${labels.body}, label %${nextTarget}`,
        );
      }

      this.emit(`${labels.body}:`);

      this.withDebugScope(clause.location, () =>
        this.generateCatchBody(clause, exceptionTypeReg, i),
      );
      if (!this.isTerminator(this.output[this.output.length - 1] || "")) {
        hasContinuation = true;
        this.emit(`  br label %${endLabel}`);
      }
    }

    if (!hasCatchAll) {
      this.emit(`${rethrowLabel}:`);
      // The current handler was already popped. Keep the original payload
      // and unwind to the next enclosing handler instead of swallowing it.
      const pending = this.newRegister();
      this.emit(`  ${pending} = load i64, i64* @exception_value`);
      this.emitExceptionTransfer(exceptionTypeReg, pending);
    }

    this.emit(`${endLabel}:`);
    if (!hasContinuation) {
      this.emit(`  unreachable`);
    }
  }

  /** Binds the caught value, if the clause names it, and runs the clause. */
  private generateCatchBody(
    clause: AST.CatchClause,
    exceptionTypeReg: string,
    i: number,
  ): void {
    const isCatchAll = clause.type === null;
    let caughtStorage:
      { name: string; address: string; type: AST.TypeNode }[] | undefined;
    const binding =
      !isCatchAll && clause.variable
        ? {
            name: clause.variable,
            hadLocal: this.locals.has(clause.variable),
            pointer: this.localPointers.get(clause.variable),
            type: this.localTypes.get(clause.variable),
          }
        : undefined;
    if (!isCatchAll) {
      // Bind variable for typed catch
      const targetTypeStr = this.resolveType(clause.type!);
      const valI64 = this.newRegister();
      this.emit(`  ${valI64} = load i64, i64* @exception_value`);

      // Floating payloads are transported as bits, never numeric integers.
      if (targetTypeStr === "double" || targetTypeStr === "float") {
        let bits = valI64;
        const bitsType = targetTypeStr === "float" ? "i32" : "i64";
        if (bitsType === "i32") {
          bits = this.newRegister();
          this.emit(`  ${bits} = trunc i64 ${valI64} to i32`);
        }
        const value = this.newRegister();
        this.emit(
          `  ${value} = bitcast ${bitsType} ${bits} to ${targetTypeStr}`,
        );
        const localVar = this.allocateStack(clause.variable!, targetTypeStr);
        this.emit(
          `  store ${targetTypeStr} ${value}, ${targetTypeStr}* ${localVar}`,
        );
      } else if (this.isBoxedException(targetTypeStr)) {
        // Convert i64 back to a pointer to the heap box
        const structPtr = this.newRegister();
        this.emit(
          `  ${structPtr} = inttoptr i64 ${valI64} to ${targetTypeStr}*`,
        );

        // Load the value from the heap
        const structVal = this.newRegister();
        this.emit(
          `  ${structVal} = load ${targetTypeStr}, ${targetTypeStr}* ${structPtr}`,
        );

        // Allocate local and store
        const localVar = this.allocateStack(clause.variable!, targetTypeStr);
        this.emit(
          `  store ${targetTypeStr} ${structVal}, ${targetTypeStr}* ${localVar}`,
        );
        // The binding holds the value now; release the throw's heap box.
        const boxVoid = this.newRegister();
        this.emit(
          `  ${boxVoid} = bitcast ${targetTypeStr}* ${structPtr} to i8*`,
        );
        this.emit(`  call void @free(i8* ${boxVoid})`);

        // The handler holds the only copy of the caught value once the
        // exception storage is released, so the binding owns it.
        if (this.ownsAutoDestroy(clause.type!)) {
          caughtStorage = [
            {
              name: clause.variable!,
              address: localVar,
              type: clause.type!,
            },
          ];
        }
      } else {
        // For primitive types, cast to i64
        const convertedVal = this.emitCast(
          valI64,
          "i64",
          targetTypeStr,
          {
            kind: "BasicType",
            name: "i64",
            genericArgs: [],
            pointerDepth: 0,
            arrayDimensions: [],
            location: clause.location,
          } as AST.BasicTypeNode,
          clause.type!,
        );

        // Allocate local
        const localVar = this.allocateStack(clause.variable!, targetTypeStr);
        this.emit(
          `  store ${targetTypeStr} ${convertedVal}, ${targetTypeStr}* ${localVar}`,
        );
      }
      // Deferred code and lambdas in the clause capture locals by their
      // recorded type, so the binding needs one like any other local.
      this.localTypes.set(clause.variable!, clause.type!);
      this.describeLocal({
        name: clause.variable!,
        llvmType: targetTypeStr,
        address: this.localPointers.get(clause.variable!)!,
        type: clause.type!,
        location: clause.location,
      });
    }
    // A catch-all binds nothing; release a boxed payload.
    if (isCatchAll) {
      const tagged = this.newRegister();
      const boxed = this.newRegister();
      const freeLabel = this.newLabel(`catch.free.${i}`);
      const keepLabel = this.newLabel(`catch.freed.${i}`);
      this.emit(
        `  ${tagged} = and i32 ${exceptionTypeReg}, ${BOXED_EXCEPTION_TYPE}`,
      );
      this.emit(`  ${boxed} = icmp ne i32 ${tagged}, 0`);
      this.emit(`  br i1 ${boxed}, label %${freeLabel}, label %${keepLabel}`);
      this.emit(`${freeLabel}:`);
      const boxBits = this.newRegister();
      const boxVoid = this.newRegister();
      this.emit(`  ${boxBits} = load i64, i64* @exception_value`);
      this.emit(`  ${boxVoid} = inttoptr i64 ${boxBits} to i8*`);
      if (this.hasDestructors()) {
        this.needsDropHelper = true;
        this.emit(
          `  call void @__bpl_drop_exception(i32 ${exceptionTypeReg}, i8* ${boxVoid})`,
        );
      } else {
        this.emit(`  call void @free(i8* ${boxVoid})`);
      }
      this.emit(`  br label %${keepLabel}`);
      this.emit(`${keepLabel}:`);
    }

    this.generateBlock(
      clause.body,
      false,
      false,
      false,
      undefined,
      caughtStorage,
    );
    if (binding) {
      // The binding is scoped to the clause; restore any outer local of
      // the same name.
      if (binding.hadLocal) this.locals.add(binding.name);
      else this.locals.delete(binding.name);
      if (binding.pointer !== undefined) {
        this.localPointers.set(binding.name, binding.pointer);
      } else {
        this.localPointers.delete(binding.name);
      }
      if (binding.type !== undefined) {
        this.localTypes.set(binding.name, binding.type);
      } else {
        this.localTypes.delete(binding.name);
      }
    }
  }

  protected generateThrow(stmt: AST.ThrowStmt) {
    // 1. Evaluate
    const val = this.withTemporaries(() =>
      this.generateExpression(stmt.expression),
    );
    const movedAddress = stmt.expression.resolvedType
      ? this.getThrownAutoDestroyAddress(
          stmt.expression,
          stmt.expression.resolvedType,
        )
      : undefined;
    if (!stmt.expression.resolvedType) {
      throw this.createError(
        "Throw expression has no resolved type",
        stmt.expression,
        "This is likely an internal compiler error - type checking should have caught this",
      );
    }
    const type = stmt.expression.resolvedType;
    const typeStr = this.resolveType(type);

    const typeId = this.getTypeIdFromNode(type);
    if (this.hasDestructors() && this.ownsAutoDestroy(type)) {
      const { thunk } = this.getDestroyThunk(type, stmt.location);
      this.owningExceptions.set(`${typeId}`, thunk);
    }
    let payload: string;

    // 2. Encode the value in 64 bits.
    // Aggregates go into a heap box, stored by pointer. Scalars are stored directly as i64.
    if (typeStr === "double" || typeStr === "float") {
      const bitsType = typeStr === "float" ? "i32" : "i64";
      let bits = this.newRegister();
      this.emit(`  ${bits} = bitcast ${typeStr} ${val} to ${bitsType}`);
      if (bitsType === "i32") {
        const extended = this.newRegister();
        this.emit(`  ${extended} = zext i32 ${bits} to i64`);
        bits = extended;
      }
      payload = bits;
    } else if (this.isBoxedException(typeStr)) {
      // Calculate size of the value
      // Create sizePtrReg first so it gets a lower register number
      const sizePtrReg = this.newRegister();
      const sizeReg = this.newRegister();
      this.emit(
        `  ${sizePtrReg} = getelementptr ${typeStr}, ${typeStr}* null, i32 1`,
      );
      this.emit(`  ${sizeReg} = ptrtoint ${typeStr}* ${sizePtrReg} to i64`);

      // Allocate on heap
      const heapPtrVoid = this.newRegister();
      this.emit(`  ${heapPtrVoid} = call i8* @malloc(i64 ${sizeReg})`);

      // Cast to a pointer to the value
      const heapPtr = this.newRegister();
      this.emit(`  ${heapPtr} = bitcast i8* ${heapPtrVoid} to ${typeStr}*`);

      // Store the value directly to the heap
      this.emit(`  store ${typeStr} ${val}, ${typeStr}* ${heapPtr}`);

      // Store pointer as i64 in exception_value
      const ptrAsI64 = this.newRegister();
      this.emit(`  ${ptrAsI64} = ptrtoint ${typeStr}* ${heapPtr} to i64`);
      payload = ptrAsI64;
    } else {
      // For primitive types, cast to i64 and store directly
      payload = this.emitCast(val, typeStr, "i64", type, {
        kind: "BasicType",
        name: "i64",
        genericArgs: [],
        pointerDepth: 0,
        arrayDimensions: [],
        location: stmt.location,
      } as AST.BasicTypeNode);
    }

    this.releaseThrownLocal(movedAddress);
    this.emitExceptionTransfer(`${typeId}`, payload, type);
  }

  private needsUnwindHelper = false;
  private needsDropHelper = false;
  /** Destroy function of each thrown type that owns a destructor, by id. */
  private readonly owningExceptions = new Map<string, string>();

  /**
   * `@__bpl_drop_exception(type, box)` releases a boxed exception that a
   * catch-all clause swallowed. It runs the destructor of the value, which
   * only the type id tells.
   */
  private emitDropHelper(): void {
    if (!this.needsDropHelper) return;
    this.needsDropHelper = false;
    const group = this.functionAttributeGroups.defaultReference();
    const cases = [...this.owningExceptions].map(([typeId, thunk], index) => ({
      target: `    i32 ${typeId}, label %drop.${index}`,
      body: `drop.${index}:\n  call void @${thunk}(i8* %box)\n  br label %release`,
    }));
    this
      .emit(`define internal void @__bpl_drop_exception(i32 %type, i8* %box) noinline cold${group} {
entry:
  switch i32 %type, label %release [
${cases.map(({ target }) => target).join("\n")}
  ]
${cases.map(({ body }) => body).join("\n")}
release:
  call void @free(i8* %box)
  ret void
}`);
  }

  /**
   * `@__bpl_unwind(type, value)` runs the `defer` blocks and destructors
   * between the throw and its handler, innermost first, and jumps to the
   * handler. Code that runs on the way may throw and catch exceptions of its
   * own, so the pending one is passed in registers and published last. With no
   * handler it unwinds everything and returns.
   */
  protected emitUnwindHelper(): void {
    this.emitDropHelper();
    if (!this.needsUnwindHelper) return;
    this.needsUnwindHelper = false;
    const group = this.functionAttributeGroups.defaultReference();
    this
      .emit(`define internal void @__bpl_unwind(i32 %type, i64 %value) noinline cold${group} {
entry:
  %frame = load %struct.__bpl_ExceptionFrame*, %struct.__bpl_ExceptionFrame** @exception_top
  %uncaught = icmp eq %struct.__bpl_ExceptionFrame* %frame, null
  br i1 %uncaught, label %next, label %handled
handled:
  %limit.ptr = getelementptr inbounds %struct.__bpl_ExceptionFrame, %struct.__bpl_ExceptionFrame* %frame, i32 0, i32 2
  %handler.limit = load %struct.__bpl_DeferNode*, %struct.__bpl_DeferNode** %limit.ptr
  br label %next
next:
  %limit = phi %struct.__bpl_DeferNode* [ null, %entry ], [ %handler.limit, %handled ], [ %limit, %run ]
  %node = load %struct.__bpl_DeferNode*, %struct.__bpl_DeferNode** @defer_top
  %done = icmp eq %struct.__bpl_DeferNode* %node, %limit
  br i1 %done, label %finish, label %unlink
unlink:
  %callback.ptr = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* %node, i32 0, i32 0
  %callback.raw = load i8*, i8** %callback.ptr
  %callback = bitcast i8* %callback.raw to void (i8*)*
  %context.ptr = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* %node, i32 0, i32 1
  %context = load i8*, i8** %context.ptr
  ; Unlink and release the node first: a callback that throws must not run it
  ; again. Nodes of \`@[auto_destroy]\` locals are stack slots (flag 1).
  %next.ptr = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* %node, i32 0, i32 2
  %next.node = load %struct.__bpl_DeferNode*, %struct.__bpl_DeferNode** %next.ptr
  store %struct.__bpl_DeferNode* %next.node, %struct.__bpl_DeferNode** @defer_top
  %flag.ptr = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* %node, i32 0, i32 3
  %flag = load i64, i64* %flag.ptr
  %on.heap = icmp eq i64 %flag, 0
  br i1 %on.heap, label %release, label %run
release:
  %node.raw = bitcast %struct.__bpl_DeferNode* %node to i8*
  call void @free(i8* %node.raw)
  br label %run
run:
  call void %callback(i8* %context)
  br label %next
finish:
  store i32 %type, i32* @exception_type
  store i64 %value, i64* @exception_value
  br i1 %uncaught, label %report, label %jump
jump:
  %buffer.ptr = getelementptr inbounds %struct.__bpl_ExceptionFrame, %struct.__bpl_ExceptionFrame* %frame, i32 0, i32 0
  %buffer = bitcast [32 x i64]* %buffer.ptr to i8*
  call void @longjmp(i8* %buffer, i32 1)
  unreachable
report:
  ret void
}`);
  }

  /** Transfer control to the handler, or report that there is none. */
  private emitExceptionTransfer(
    typeId: string,
    payload: string,
    type?: AST.TypeNode,
  ): void {
    const typeStr = type ? this.resolveType(type) : undefined;
    this.needsUnwindHelper = true;
    this.emit(`  call void @__bpl_unwind(i32 ${typeId}, i64 ${payload})`);

    // Check if it is an Error type (or inherits from it)
    let isError = false;
    if (type?.kind === "BasicType" && type.pointerDepth === 0) {
      const structName = type.name;

      const checkInheritance = (name: string): boolean => {
        if (name === "Error") return true;
        const decl = this.structMap.get(name);
        if (!decl) return false;
        for (const parentType of decl.inheritanceList) {
          if (parentType.kind === "BasicType") {
            if (checkInheritance((parentType as AST.BasicTypeNode).name))
              return true;
          }
        }
        return false;
      };

      isError = checkInheritance(structName);
    }

    if (isError) {
      // The value travels in a heap box.
      const exPtr = this.newRegister();
      this.emit(`  ${exPtr} = inttoptr i64 ${payload} to ${typeStr}*`);

      // Cast to Error*
      const errorPtr = this.newRegister();
      this.emit(
        `  ${errorPtr} = bitcast ${typeStr}* ${exPtr} to %struct.Error*`,
      );

      // Call printStack
      // Find mangled name
      let printStackName = "@Error_printStack_Error_ptr";
      const errorDecl = this.structMap.get("Error");
      if (errorDecl) {
        const method = errorDecl.members.find(
          (m) => m.kind === "FunctionDecl" && m.name === "printStack",
        );
        if (
          method &&
          method.resolvedType &&
          method.resolvedType.kind === "FunctionType"
        ) {
          printStackName =
            "@" +
            this.getMangledName(
              "Error_printStack",
              method.resolvedType as AST.FunctionTypeNode,
            );
        }
      }

      // Note: BPL functions do not take a closure context as first argument unless they are lambdas.
      // printStack is a struct method (frame), so it's a raw function pointer.
      this.emit(`  call void ${printStackName}(%struct.Error* ${errorPtr})`);

      // Exit
      this.emit(`  call void @exit(i32 1)`);
      this.emit(`  unreachable`);
    } else {
      const msgPtr = this.getStringLiteralPtr("Uncaught exception\n");
      this.emit(`  call void @__bpl_write_stderr(i8* ${msgPtr})`);
      this.emit(`  call void @exit(i32 1)`);
      this.emit(`  unreachable`);
    }
  }

  protected generateDefer(stmt: AST.DeferStmt) {
    if (this.scopeStack.length === 0) {
      throw this.createError(
        "Defer statement outside of scope",
        stmt,
        "Defer statements must be inside a block or function",
      );
    }

    // 1. Create Lambda AST from body
    // We wrap the body in a lambda to capture variables and create a function pointer
    // Modify location to ensure unique lambda name if multiple defers on same line (or if location is reused)
    const uniqueLoc = {
      ...stmt.location,
      startColumn: stmt.location.startColumn + this.registerCount,
    };

    // Analyze captures
    const captures = new Map<string, AST.TypeNode>();
    const visited = new Set<any>();
    const shadowedCaptureNames = new Set<string>();
    const addShadowedCaptureNames = (names: string[]) => {
      const added: string[] = [];
      for (const name of names) {
        if (!shadowedCaptureNames.has(name)) {
          shadowedCaptureNames.add(name);
          added.push(name);
        }
      }
      return added;
    };
    const removeShadowedCaptureNames = (names: string[]) => {
      for (const name of names) {
        shadowedCaptureNames.delete(name);
      }
    };
    const withShadowedCaptureNames = (
      names: string[],
      visitBody: () => void,
    ) => {
      const added = addShadowedCaptureNames(names);
      try {
        visitBody();
      } finally {
        removeShadowedCaptureNames(added);
      }
    };
    const collectVariableDeclarationNames = (
      declaration: AST.VariableDecl,
    ): string[] => {
      if (typeof declaration.name === "string") {
        return declaration.name === "_" ? [] : [declaration.name];
      }

      const names: string[] = [];
      const collect = (target: AST.DestructuringPattern) => {
        if (Array.isArray(target)) {
          for (const item of target) {
            collect(item);
          }
          return;
        }
        if (target.name !== "_") {
          names.push(target.name);
        }
      };
      collect(declaration.name);
      return names;
    };
    const collectPatternBindingNames = (pattern: AST.Pattern): string[] => {
      switch (pattern.kind) {
        case "PatternIdentifier":
          return pattern.name === "_" ? [] : [pattern.name];
        case "PatternEnumTuple":
          return pattern.bindings.flatMap((binding) =>
            collectPatternBindingNames(binding),
          );
        case "PatternEnumStruct":
          return pattern.fields.flatMap((field) => {
            if (field.pattern) return collectPatternBindingNames(field.pattern);
            return field.binding === "_" ? [] : [field.binding];
          });
        case "PatternTuple":
          return pattern.patterns.flatMap((subPattern) =>
            collectPatternBindingNames(subPattern),
          );
        default:
          return [];
      }
    };
    const collectCaptures = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (visited.has(node)) return;
      visited.add(node);

      if (node.kind === "Identifier") {
        const name = node.name;
        if (shadowedCaptureNames.has(name)) return;
        if (this.locals.has(name) && !captures.has(name)) {
          // Match bindings and a lambda's own captures are not in
          // localTypes; the checked identifier always knows its type.
          captures.set(name, node.resolvedType ?? this.localTypes.get(name)!);
        }
      }

      // Explicitly traverse known AST properties to avoid walking into unknown/circular structures
      if (Array.isArray(node)) {
        for (const item of node) collectCaptures(item);
        return;
      }

      // Handle field objects that are not ASTNodes but contain expressions.
      if (typeof node.value === "object" && (node.fieldName || node.name)) {
        collectCaptures(node.value);
        return;
      }

      switch (node.kind) {
        case "Block":
          {
            const added: string[] = [];
            try {
              for (const statement of (node as AST.BlockStmt).statements) {
                if (statement.kind === "VariableDecl") {
                  const declaration = statement as AST.VariableDecl;
                  collectCaptures(declaration.initializer);
                  added.push(
                    ...addShadowedCaptureNames(
                      collectVariableDeclarationNames(declaration),
                    ),
                  );
                  continue;
                }
                collectCaptures(statement);
              }
            } finally {
              removeShadowedCaptureNames(added);
            }
          }
          break;
        case "VariableDecl":
          collectCaptures((node as AST.VariableDecl).initializer);
          break;
        case "Return":
          collectCaptures((node as AST.ReturnStmt).value);
          break;
        case "If":
          collectCaptures((node as AST.IfStmt).condition);
          collectCaptures((node as AST.IfStmt).thenBranch);
          collectCaptures((node as AST.IfStmt).elseBranch);
          break;
        case "Loop":
          {
            const loop = node as AST.LoopStmt;
            if (loop.init?.kind === "VariableDecl") {
              const declaration = loop.init as AST.VariableDecl;
              collectCaptures(declaration.initializer);
              withShadowedCaptureNames(
                collectVariableDeclarationNames(declaration),
                () => {
                  collectCaptures(loop.condition);
                  collectCaptures(loop.step);
                  collectCaptures(loop.body);
                },
              );
            } else {
              collectCaptures(loop.init);
              collectCaptures(loop.condition);
              collectCaptures(loop.step);
              collectCaptures(loop.body);
            }
          }
          break;
        case "Throw":
          collectCaptures((node as AST.ThrowStmt).expression);
          break;
        case "Try":
          collectCaptures((node as AST.TryStmt).tryBlock);
          for (const clause of (node as AST.TryStmt).catchClauses) {
            if (clause.variable && clause.type) {
              withShadowedCaptureNames([clause.variable], () => {
                collectCaptures(clause.body);
              });
            } else {
              collectCaptures(clause.body);
            }
          }
          break;
        case "Switch":
          collectCaptures((node as AST.SwitchStmt).expression);
          for (const switchCase of (node as AST.SwitchStmt).cases) {
            collectCaptures(switchCase.value);
            collectCaptures(switchCase.body);
          }
          collectCaptures((node as AST.SwitchStmt).defaultCase);
          break;
        case "ExpressionStmt":
          collectCaptures((node as AST.ExpressionStmt).expression);
          break;
        case "Defer":
          collectCaptures((node as AST.DeferStmt).statement);
          break;
        case "Binary":
          collectCaptures((node as AST.BinaryExpr).left);
          collectCaptures((node as AST.BinaryExpr).right);
          break;
        case "Unary":
          collectCaptures((node as AST.UnaryExpr).operand);
          break;
        case "InterpolatedString":
          collectCaptures((node as AST.InterpolatedStringExpr).parts);
          collectCaptures((node as AST.InterpolatedStringExpr).desugared);
          break;
        case "Call":
          collectCaptures((node as AST.CallExpr).callee);
          collectCaptures((node as AST.CallExpr).args);
          break;
        case "Member":
          collectCaptures((node as AST.MemberExpr).object);
          break;
        case "Index":
          collectCaptures((node as AST.IndexExpr).object);
          collectCaptures((node as AST.IndexExpr).index);
          break;
        case "Assignment":
          collectCaptures((node as AST.AssignmentExpr).assignee);
          collectCaptures((node as AST.AssignmentExpr).value);
          break;
        case "Cast":
          collectCaptures((node as AST.CastExpr).expression);
          break;
        case "Group":
          collectCaptures((node as AST.GroupExpr).expression);
          break;
        case "Is":
          collectCaptures((node as AST.IsExpr).expression);
          break;
        case "As":
          collectCaptures((node as AST.AsExpr).expression);
          break;
        case "Ternary":
          collectCaptures((node as AST.TernaryExpr).condition);
          collectCaptures((node as AST.TernaryExpr).trueExpr);
          collectCaptures((node as AST.TernaryExpr).falseExpr);
          break;
        case "GenericInstantiation":
          collectCaptures((node as AST.GenericInstantiationExpr).base);
          break;
        case "StructLiteral":
          collectCaptures((node as AST.StructLiteralExpr).fields);
          break;
        case "ArrayLiteral":
          collectCaptures((node as AST.ArrayLiteralExpr).elements);
          break;
        case "TupleLiteral":
          collectCaptures((node as AST.TupleLiteralExpr).elements);
          break;
        case "EnumStructVariant":
          collectCaptures((node as AST.EnumStructVariantExpr).fields);
          break;
        case "Sizeof":
          collectCaptures((node as AST.SizeofExpr).target);
          break;
        case "TypeOf":
          collectCaptures((node as AST.TypeOfExpr).target);
          break;
        case "OffsetOf":
          break;
        case "TypeMatch":
          collectCaptures((node as AST.TypeMatchExpr).value);
          break;
        case "Match":
          collectCaptures((node as AST.MatchExpr).value);
          collectCaptures((node as AST.MatchExpr).arms);
          break;
        case "MatchArm":
          withShadowedCaptureNames(
            collectPatternBindingNames((node as AST.MatchArm).pattern),
            () => {
              collectCaptures((node as AST.MatchArm).guard);
              collectCaptures((node as AST.MatchArm).body);
            },
          );
          break;
        case "Asm":
          collectCaptures((node as AST.AsmBlockStmt).operands);
          break;
        case "LambdaExpression":
          {
            const lambda = node as AST.LambdaExpr;
            for (const declaration of lambda.capturedVariables ?? []) {
              const name = declaration.name as string;
              if (shadowedCaptureNames.has(name)) continue;
              if (this.locals.has(name) && !captures.has(name)) {
                captures.set(
                  name,
                  ("typeAnnotation" in declaration
                    ? declaration.typeAnnotation
                    : undefined) ??
                    ("type" in declaration ? declaration.type : undefined) ??
                    declaration.resolvedType ??
                    this.localTypes.get(name)!,
                );
              }
            }
          }
          break;
        // Add other nodes as needed
      }
    };
    collectCaptures(stmt.statement);

    // Deferred code runs while the enclosing frame is still live (at scope
    // exit, or during a throw before the jump to the handler), so it captures
    // each local's address and works on the variable itself rather than on a
    // copy taken when the defer statement ran.
    const capturedVariables: AST.VariableDecl[] = [];
    for (const [name, type] of captures) {
      capturedVariables.push({
        kind: "VariableDecl",
        isGlobal: false,
        isConst: false,
        name: name,
        typeAnnotation: type,
        location: uniqueLoc,
        initializer: undefined,
        captureByReference: this.localPointers.has(name),
      } as AST.VariableDecl);
    }

    const lambdaExpr: AST.LambdaExpr = {
      kind: "LambdaExpression",
      isDeferred: true,
      params: [],
      returnType: {
        kind: "BasicType",
        name: "void",
        genericArgs: [],
        pointerDepth: 0,
        arrayDimensions: [],
        location: uniqueLoc,
      },
      body:
        stmt.statement.kind === "Block"
          ? (stmt.statement as AST.BlockStmt)
          : {
              kind: "Block",
              statements: [stmt.statement],
              location: uniqueLoc,
            },
      location: uniqueLoc,
      resolvedType: {
        kind: "LambdaType",
        returnType: {
          kind: "BasicType",
          name: "void",
          genericArgs: [],
          pointerDepth: 0,
          arrayDimensions: [],
          location: uniqueLoc,
        },
        paramTypes: [],
        location: uniqueLoc,
      },
      capturedVariables: capturedVariables,
      captureStructName:
        capturedVariables.length > 0
          ? `struct.lambda_capture_${this.nextTypeId++}`
          : undefined,
    };

    // 2. Generate Lambda construction
    // This emits the function and returns the struct value (as a register string)
    const lambdaVal = this.generateExpression(lambdaExpr);
    this.emit(`; Lambda Value: ${lambdaVal}`);
    const lambdaType = this.resolveType(lambdaExpr.resolvedType!);

    // 3. Extract func and ctx
    const funcVal = this.newRegister();
    this.emit(`  ${funcVal} = extractvalue ${lambdaType} ${lambdaVal}, 0`);
    const ctxVal = this.newRegister();
    this.emit(`  ${ctxVal} = extractvalue ${lambdaType} ${lambdaVal}, 1`);

    // 4. Allocate DeferNode
    // func, ctx, next, and a flag that is 0 for heap nodes like this one.
    const nodeSize = 32;
    const nodeVoidPtr = this.newRegister();
    this.emit(`  ${nodeVoidPtr} = call i8* @malloc(i64 ${nodeSize})`);
    this.guardAllocation(
      nodeVoidPtr,
      stmt,
      "Cannot allocate defer node",
      ctxVal,
    );
    const nodePtr = this.newRegister();
    this.emit(
      `  ${nodePtr} = bitcast i8* ${nodeVoidPtr} to %struct.__bpl_DeferNode*`,
    );

    // 5. Fill DeferNode
    // func (cast to i8*)
    const funcVoid = this.newRegister();
    this.emit(`  ${funcVoid} = bitcast void (i8*)* ${funcVal} to i8*`);
    const funcField = this.newRegister();
    this.emit(
      `  ${funcField} = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* ${nodePtr}, i32 0, i32 0`,
    );
    this.emit(`  store i8* ${funcVoid}, i8** ${funcField}`);

    // ctx
    const ctxField = this.newRegister();
    this.emit(
      `  ${ctxField} = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* ${nodePtr}, i32 0, i32 1`,
    );
    this.emit(`  store i8* ${ctxVal}, i8** ${ctxField}`);

    const heapField = this.newRegister();
    this.emit(
      `  ${heapField} = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* ${nodePtr}, i32 0, i32 3`,
    );
    this.emit(`  store i64 0, i64* ${heapField}`);

    // next
    const currentTop = this.newRegister();
    this.emit(
      `  ${currentTop} = load %struct.__bpl_DeferNode*, %struct.__bpl_DeferNode** @defer_top`,
    );
    const nextField = this.newRegister();
    this.emit(
      `  ${nextField} = getelementptr inbounds %struct.__bpl_DeferNode, %struct.__bpl_DeferNode* ${nodePtr}, i32 0, i32 2`,
    );
    this.emit(
      `  store %struct.__bpl_DeferNode* ${currentTop}, %struct.__bpl_DeferNode** ${nextField}`,
    );

    // Update top
    this.emit(
      `  store %struct.__bpl_DeferNode* ${nodePtr}, %struct.__bpl_DeferNode** @defer_top`,
    );

    // 6. Push cleanup to scope.deferred
    // We push a block that pops the runtime node, frees it, and then executes the body via lambda call.
    // Using a lambda call ensures correct semantics (return in defer returns from lambda, not outer function).
    this.scopeStack[this.scopeStack.length - 1]!.deferred.push({
      kind: "Block",
      statements: [
        {
          kind: "RuntimeDeferCleanup",
          ctxVal: ctxVal,
          location: stmt.location,
        } as AST.RuntimeDeferCleanupStmt,
        {
          kind: "LambdaCall",
          funcVal: funcVal,
          ctxVal: ctxVal,
          location: stmt.location,
        } as any,
      ],
      location: stmt.location,
    });
  }
}
