/**
 * StatementChecker - Handles type checking of statements
 * These methods are designed to be bound to a TypeChecker instance using .call()
 */

import * as AST from "../common/AST";
import { ENUM_VARIANT_LABELS } from "./CallChecker";
import { CompilerError, DiagnosticSeverity } from "../common/CompilerError";
import { INTEGER_TYPES, TypeUtils } from "./TypeUtils";
import {
  isImplicitIntegerToBool,
  lowerImplicitConversion,
} from "./lowering/ImplicitConversions";
import type { CheckerContext } from "./CheckerContext";
import type { Symbol, SymbolTable } from "./SymbolTable";
import { CaptureAnalyzer } from "./CaptureAnalyzer";
import { evaluateConstantInitializer } from "../common/ConstantInitializer";
import {
  ASSIGNMENT_TARGET_CONSTANT_CODE,
  SYMBOL_NOT_FOUND_CODE,
  UNUSED_VARIABLE_CODE,
  SWITCH_CASE_DUPLICATE_CODE,
  SWITCH_CASE_TERMINATOR_MISSING_CODE,
  ASM_FLAVOR_UNKNOWN_CODE,
  CAPTURED_VALUE_ASSIGNED_CODE,
  BREAK_OUTSIDE_CONTEXT_CODE,
  CONDITION_TYPE_MISMATCH_CODE,
  CONTINUE_OUTSIDE_LOOP_CODE,
  DEFER_RETURN_VALUE_INVALID_CODE,
  FALLTHROUGH_OUTSIDE_SWITCH_CODE,
  GLOBAL_INITIALIZER_NOT_CONSTANT_CODE,
  RETURN_TYPE_MISMATCH_CODE,
  RETURN_ARRAY_VIEW_ESCAPES_CODE,
  SWITCH_CASE_TYPE_MISMATCH_CODE,
  SWITCH_CASE_VALUE_NOT_CONSTANT_CODE,
  SWITCH_VALUE_TYPE_MISMATCH_CODE,
  TUPLE_DESTRUCTURE_TARGET_INVALID_CODE,
  VARIABLE_REDECLARATION_CODE,
  EXCEPTION_TYPE_UNSUPPORTED_CODE,
  VARIABLE_TYPE_ANNOTATION_MISSING_CODE,
  VOID_TYPE_INVALID_CODE,
} from "./TypeCheckerBase";

function isUnsafeStackAddressSymbol(symbol: Symbol | undefined): boolean {
  if (!symbol || (symbol.kind !== "Variable" && symbol.kind !== "Parameter")) {
    return false;
  }

  if (symbol.kind === "Parameter") {
    return true;
  }

  const decl = symbol.declaration as AST.VariableDecl;
  return !decl.isGlobal && !decl.isConst;
}

/**
 * The variable whose storage an address-of expression refers to. A field or
 * element belongs to the variable that holds it, so `&local.field` and
 * `&local[0]` point into that variable's frame storage.
 *
 * A pointer stops the walk, because what it refers to is not this frame's to
 * begin with. A slice does not stop it: the descriptor is local but the
 * elements may not be, so the walk continues and reports that it passed
 * through one, leaving the decision to the root it reaches.
 */
function rootStackOperand(
  expr: AST.Expression | undefined,
): { root: AST.IdentifierExpr; throughSlice: boolean } | undefined {
  let current: AST.Expression | undefined = expr;
  let throughSlice = false;

  while (current) {
    switch (current.kind) {
      case "Identifier":
        return { root: current as AST.IdentifierExpr, throughSlice };
      case "Group":
        current = (current as AST.GroupExpr).expression;
        continue;
      case "Member": {
        const object: AST.Expression = (current as AST.MemberExpr).object;
        if (TypeUtils.isPointerExpression(object)) return undefined;
        if (TypeUtils.isSliceExpression(object)) throughSlice = true;
        current = object;
        continue;
      }
      case "Index": {
        const object: AST.Expression = (current as AST.IndexExpr).object;
        if (TypeUtils.isPointerExpression(object)) return undefined;
        if (TypeUtils.isSliceExpression(object)) throughSlice = true;
        current = object;
        continue;
      }
      default:
        return undefined;
    }
  }

  return undefined;
}

function findReturnedStackAddress(
  context: CheckerContext,
  expr: AST.Expression | undefined,
): string | undefined {
  if (!expr) return undefined;

  if (expr.kind === "Unary" && expr.operator.type === "Ampersand") {
    const operand = rootStackOperand(expr.operand);
    if (operand) {
      const symbol = context.currentScope.resolve(operand.root.name);
      // A slice parameter views storage the caller owns, so an address into
      // its elements outlives this frame. A slice held in a local may view
      // this frame's own array, so it is treated as frame storage.
      // A slice parameter views storage the caller owns, unless this frame
      // rebound it, in which case it may view the frame's own array.
      const borrowedFromCaller =
        operand.throughSlice &&
        !!symbol &&
        (symbol.kind === "Parameter" ||
          symbol.declaration?.kind === "Parameter") &&
        !context.reboundParameters.has(operand.root.name);
      if (
        isUnsafeStackAddressSymbol(symbol) &&
        !borrowedFromCaller &&
        !operand.root.name.startsWith("_")
      ) {
        return operand.root.name;
      }
    }
  }

  switch (expr.kind) {
    case "StructLiteral":
      for (const field of (expr as AST.StructLiteralExpr).fields) {
        const name = findReturnedStackAddress(context, field.value);
        if (name) return name;
      }
      break;
    case "TupleLiteral":
      for (const element of (expr as AST.TupleLiteralExpr).elements) {
        const name = findReturnedStackAddress(context, element);
        if (name) return name;
      }
      break;
    case "ArrayLiteral":
      for (const element of (expr as AST.ArrayLiteralExpr).elements) {
        const name = findReturnedStackAddress(context, element);
        if (name) return name;
      }
      break;
    case "EnumStructVariant":
      for (const field of (expr as AST.EnumStructVariantExpr).fields) {
        const name = findReturnedStackAddress(context, field.value);
        if (name) return name;
      }
      break;
    case "Cast":
      return findReturnedStackAddress(
        context,
        (expr as AST.CastExpr).expression,
      );
    case "Group":
      return findReturnedStackAddress(
        context,
        (expr as AST.GroupExpr).expression,
      );
    case "Ternary": {
      const ternary = expr as AST.TernaryExpr;
      return (
        findReturnedStackAddress(context, ternary.trueExpr) ||
        findReturnedStackAddress(context, ternary.falseExpr)
      );
    }
  }

  return undefined;
}

/** Without interprocedural provenance, a borrowed result may retain an argument. */
function mayReturnBorrowedStorage(
  context: CheckerContext,
  type: AST.TypeNode | undefined,
  depth = 0,
): boolean {
  if (!type || depth > 64) return true;
  const resolved = context.resolveType(type);
  if ("arrayDimensions" in resolved && resolved.arrayDimensions?.includes(null))
    return true;
  if (resolved.kind === "TupleType") {
    return resolved.types.some((element) =>
      mayReturnBorrowedStorage(context, element, depth + 1),
    );
  }
  if (resolved.kind !== "BasicType") return true;
  if (resolved.pointerDepth > 0 || resolved.name === "string") return true;
  const element = { ...resolved, arrayDimensions: [] };
  if (
    TypeUtils.isNumericType(element) ||
    resolved.name === "void" ||
    resolved.name === "nullptr"
  )
    return false;
  const decl = resolved.resolvedDeclaration;
  if (decl?.kind !== "StructDecl" && decl?.kind !== "EnumDecl") return true;
  const map = new Map<string, AST.TypeNode>();
  for (let i = 0; i < decl.genericParams.length; i++) {
    const argument = resolved.genericArgs[i];
    if (argument) map.set(decl.genericParams[i]!.name, argument);
  }
  const contains = (member: AST.TypeNode) =>
    mayReturnBorrowedStorage(
      context,
      context.substituteType(member, map),
      depth + 1,
    );
  if (decl.kind === "StructDecl") {
    return (
      decl.inheritanceList.some(contains) ||
      decl.members.some(
        (member) => member.kind === "StructField" && contains(member.type),
      )
    );
  }
  return decl.variants.some((variant) => {
    const data = variant.dataType;
    if (data?.kind === "EnumVariantTuple") return data.types.some(contains);
    if (data?.kind === "EnumVariantStruct")
      return data.fields.some((field) => contains(field.type));
    return false;
  });
}

/** Conversions in returned aggregates can create the same spills as return decay.
 * Calls with borrowed results may retain arguments; scalar results cannot.
 */
function findReturnedArrayViewCast(
  context: CheckerContext,
  expr: AST.Expression | undefined,
  expectedType?: AST.TypeNode,
): AST.Expression | undefined {
  if (!expr) return undefined;
  const destination = expectedType && context.resolveType(expectedType);
  if (destination && expr.resolvedType) {
    const conversion = lowerImplicitConversion(
      destination,
      context.resolveType(expr.resolvedType),
    );
    if (
      conversion.kind === "array-to-slice" ||
      conversion.kind === "array-to-pointer"
    )
      return expr;
  }
  // Aggregate literals lower each member using its destination type. Follow
  // those implicit conversions as well as explicit casts in the expression.
  const aggregateType =
    destination ??
    (expr.resolvedType && context.resolveType(expr.resolvedType));
  const variantInfo =
    expr.kind === "Call" || expr.kind === "EnumStructVariant"
      ? expr.enumVariantInfo
      : undefined;
  const variantGenerics = new Map<string, AST.TypeNode>();
  if (variantInfo) {
    const contextualGenericArgs =
      aggregateType?.kind === "BasicType" &&
      aggregateType.genericArgs.length > 0 &&
      (aggregateType.resolvedDeclaration === variantInfo.enumDecl ||
        (aggregateType.resolvedDeclaration?.kind !== "EnumDecl" &&
          aggregateType.name === variantInfo.enumDecl.name))
        ? aggregateType.genericArgs
        : variantInfo.genericArgs;
    variantInfo.enumDecl.genericParams.forEach((parameter, index) => {
      const argument = contextualGenericArgs[index];
      if (argument) variantGenerics.set(parameter.name, argument);
    });
  }
  switch (expr.kind) {
    case "Cast":
    case "As": {
      const source = expr.expression.resolvedType;
      if (source) {
        const conversion = lowerImplicitConversion(
          context.resolveType(
            expr.resolvedType ??
              (expr.kind === "Cast" ? expr.targetType : expr.type),
          ),
          context.resolveType(source),
        );
        if (
          conversion.kind === "array-to-slice" ||
          conversion.kind === "array-to-pointer"
        ) {
          return expr;
        }
      }
      return findReturnedArrayViewCast(context, expr.expression);
    }
    case "Group":
      return findReturnedArrayViewCast(context, expr.expression, destination);
    case "Ternary":
      return (
        findReturnedArrayViewCast(context, expr.trueExpr, destination) ??
        findReturnedArrayViewCast(context, expr.falseExpr, destination)
      );
    case "StructLiteral":
    case "EnumStructVariant":
      for (const field of expr.fields) {
        let fieldType: AST.TypeNode | undefined;
        if (
          expr.kind === "StructLiteral" &&
          aggregateType?.kind === "BasicType"
        ) {
          const member = context.resolveMemberWithContext(
            aggregateType,
            field.name,
          );
          const declaration = member?.members.find(
            (candidate): candidate is AST.StructField =>
              candidate.kind === "StructField",
          );
          if (declaration) {
            fieldType = context.substituteType(
              declaration.type,
              member?.genericMap ?? new Map(),
            );
          }
        } else if (
          variantInfo?.variant.dataType?.kind === "EnumVariantStruct"
        ) {
          const declaration = variantInfo.variant.dataType.fields.find(
            (candidate) => candidate.name === field.name,
          );
          if (declaration)
            fieldType = context.substituteType(
              declaration.type,
              variantGenerics,
            );
        }
        const cast = findReturnedArrayViewCast(context, field.value, fieldType);
        if (cast) return cast;
      }
      break;
    case "Match":
      for (const arm of expr.arms) {
        const values =
          arm.body.kind === "Block"
            ? (context.matchYieldValues.get(arm.body) ?? [])
            : [arm.body];
        for (const value of values) {
          const cast = findReturnedArrayViewCast(context, value, destination);
          if (cast) return cast;
        }
      }
      break;
    case "Call":
      // Constructors store their payloads. Other calls may return a borrowed
      // argument, unless their result cannot carry borrowed storage.
      if (
        expr.enumVariantInfo ||
        mayReturnBorrowedStorage(context, expr.resolvedType)
      ) {
        const receiverCast = findReturnedArrayViewCast(context, expr.callee);
        if (receiverCast) return receiverCast;
        const signature =
          expr.callee.resolvedType &&
          context.resolveType(expr.callee.resolvedType);
        const overload = expr.operatorOverload;
        const overloadContext =
          overload?.targetType.kind === "BasicType"
            ? context.resolveMemberWithContext(
                overload.targetType,
                overload.methodName,
              )
            : undefined;
        for (const [index, argument] of expr.args.entries()) {
          const payload = variantInfo?.variant.dataType;
          let fieldType =
            payload?.kind === "EnumVariantTuple" && payload.types[index]
              ? context.substituteType(payload.types[index]!, variantGenerics)
              : undefined;
          if (
            signature?.kind === "FunctionType" ||
            signature?.kind === "LambdaType"
          ) {
            fieldType = signature.paramTypes[index];
          } else if (overload?.methodDeclaration.params[index + 1]) {
            fieldType = context.substituteType(
              overload.methodDeclaration.params[index + 1]!.type,
              overloadContext?.genericMap ?? new Map(),
            );
          }
          const cast = findReturnedArrayViewCast(context, argument, fieldType);
          if (cast) return cast;
        }
      }
      break;
    case "Member":
    case "Index": {
      if (!mayReturnBorrowedStorage(context, expr.resolvedType)) break;
      let object = expr.object;
      while (object.kind === "Group") object = object.expression;
      // Literal projections can select exactly one value. Do not reject an
      // unrelated temporary borrow that is discarded with the aggregate.
      if (expr.kind === "Member" && object.kind === "StructLiteral") {
        const field = object.fields.find(
          (candidate) => candidate.name === expr.property,
        );
        if (field)
          return findReturnedArrayViewCast(
            context,
            field.value,
            expr.resolvedType,
          );
      }
      if (
        expr.kind === "Index" &&
        object.kind === "ArrayLiteral" &&
        expr.index.kind === "Literal" &&
        typeof expr.index.value === "number" &&
        Number.isInteger(expr.index.value)
      ) {
        const element = object.elements[expr.index.value];
        if (element)
          return findReturnedArrayViewCast(context, element, expr.resolvedType);
      }
      return findReturnedArrayViewCast(context, object);
    }
    case "Unary":
      if (mayReturnBorrowedStorage(context, expr.resolvedType)) {
        return findReturnedArrayViewCast(context, expr.operand);
      }
      break;
    case "Binary":
      if (mayReturnBorrowedStorage(context, expr.resolvedType)) {
        return (
          findReturnedArrayViewCast(context, expr.left) ??
          findReturnedArrayViewCast(context, expr.right)
        );
      }
      break;
    case "Assignment":
      if (mayReturnBorrowedStorage(context, expr.resolvedType)) {
        return findReturnedArrayViewCast(context, expr.value);
      }
      break;
    case "GenericInstantiation":
      return findReturnedArrayViewCast(context, expr.base);
    case "TupleLiteral":
    case "ArrayLiteral":
      for (const [index, element] of expr.elements.entries()) {
        let elementType: AST.TypeNode | undefined;
        if (
          expr.kind === "TupleLiteral" &&
          aggregateType?.kind === "TupleType"
        ) {
          elementType = aggregateType.types[index];
        } else if (
          expr.kind === "ArrayLiteral" &&
          aggregateType?.kind === "BasicType" &&
          aggregateType.arrayDimensions.length
        ) {
          elementType = {
            ...aggregateType,
            arrayDimensions: aggregateType.arrayDimensions.slice(1),
          };
        }
        const cast = findReturnedArrayViewCast(context, element, elementType);
        if (cast) return cast;
      }
      break;
  }
  return undefined;
}

function getShadowedValueKind(symbol: Symbol): "parameter" | "variable" {
  return symbol.kind === "Parameter" || symbol.declaration.kind === "Parameter"
    ? "parameter"
    : "variable";
}

type BranchNarrowing = {
  name: string;
  type: AST.TypeNode;
  declaration: AST.ASTNode;
  isConst?: boolean;
};

function unwrapCondition(condition: AST.Expression): AST.Expression {
  if (condition.kind === "Group") {
    return unwrapCondition((condition as AST.GroupExpr).expression);
  }
  return condition;
}

function isObjectNarrowingTarget(type: AST.TypeNode): boolean {
  if (type.kind !== "BasicType" || !type.resolvedDeclaration) {
    return false;
  }

  return (
    type.resolvedDeclaration.kind === "StructDecl" ||
    type.resolvedDeclaration.kind === "SpecDecl"
  );
}

function isAnyRuntimeContainer(type: AST.TypeNode): boolean {
  return type.kind === "BasicType" && type.name === "Any";
}

function getNarrowingForIdentifier(
  context: CheckerContext,
  identifier: AST.IdentifierExpr,
  targetType: AST.TypeNode,
): BranchNarrowing | undefined {
  const original = context.currentScope.resolve(identifier.name);
  if (!original || !original.type) return undefined;

  const originalType = context.resolveType(original.type);
  const resolvedTarget = context.resolveType(targetType);
  let narrowedType = resolvedTarget;

  if (isAnyRuntimeContainer(originalType)) {
    return undefined;
  }

  if (!isObjectNarrowingTarget(resolvedTarget)) {
    return undefined;
  }

  if (
    originalType.kind === "BasicType" &&
    resolvedTarget.kind === "BasicType" &&
    originalType.pointerDepth > 0 &&
    resolvedTarget.pointerDepth === 0
  ) {
    narrowedType = {
      ...resolvedTarget,
      pointerDepth: originalType.pointerDepth,
    };
  }

  if (!context.isCastAllowed(originalType, narrowedType)) {
    return undefined;
  }

  return {
    name: identifier.name,
    type: narrowedType,
    declaration: original.declaration,
    isConst: original.isConst,
  };
}

function getTypeGuardNarrowing(
  context: CheckerContext,
  condition: AST.Expression,
): BranchNarrowing | undefined {
  const unwrapped = unwrapCondition(condition);

  if (unwrapped.kind === "Is") {
    const isExpr = unwrapped as AST.IsExpr;
    if (isExpr.expression.kind !== "Identifier") return undefined;
    return getNarrowingForIdentifier(
      context,
      isExpr.expression as AST.IdentifierExpr,
      isExpr.type,
    );
  }

  if (unwrapped.kind === "TypeMatch") {
    const matchExpr = unwrapped as AST.TypeMatchExpr;
    if (
      !("kind" in matchExpr.value) ||
      (matchExpr.value as AST.ASTNode).kind !== "Identifier"
    ) {
      return undefined;
    }
    return getNarrowingForIdentifier(
      context,
      matchExpr.value as AST.IdentifierExpr,
      matchExpr.targetType,
    );
  }

  return undefined;
}

function checkThenBranchWithNarrowing(
  context: CheckerContext,
  branch: AST.Statement,
  narrowing: BranchNarrowing | undefined,
): void {
  const previousScope = context.currentScope;
  context.currentScope = previousScope.enterScope();
  try {
    if (narrowing) {
      context.defineSymbol(
        narrowing.name,
        "Variable",
        narrowing.type,
        narrowing.declaration,
        undefined,
        narrowing.isConst,
      );
    }

    if (branch.kind === "Block") {
      checkBlock.call(context, branch as AST.BlockStmt, true);
    } else {
      context.checkStatement(branch);
    }
  } finally {
    context.currentScope = previousScope;
  }
}

/**
 * Check a block statement
 */
export function checkBlock(
  this: CheckerContext,
  stmt: AST.BlockStmt,
  newScope: boolean = true,
): void {
  const previousScope = this.currentScope;
  try {
    if (newScope) {
      this.currentScope = this.currentScope.enterScope();
    }

    let terminated = false;
    let reportedUnreachable = false;
    for (const s of stmt.statements) {
      // One warning per block, at the first statement that cannot run.
      if (terminated && !reportedUnreachable) {
        reportedUnreachable = true;
        const error = new CompilerError(
          "Unreachable code detected.",
          "This statement follows a return, break, continue, or throw statement and will never be executed.",
          s.location,
        ).setSeverity(DiagnosticSeverity.Warning);
        this.addWarning(error);
      }

      try {
        this.checkStatement(s);
      } catch (e) {
        if (this.collectAllErrors && e instanceof CompilerError) {
          this.errors.push(e);
          declareFailedLocal.call(this, s);
          continue;
        }
        throw e;
      }

      if (
        s.kind === "Return" ||
        s.kind === "Break" ||
        s.kind === "Continue" ||
        s.kind === "Throw" ||
        s.kind === "Fallthrough"
      ) {
        terminated = true;
      }
    }

    if (newScope) {
      const unused = this.currentScope.getUnusedVariables();
      for (const symbol of unused) {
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
  } finally {
    if (newScope) this.currentScope = previousScope;
  }
}

/**
 * Check an if statement
 */
export function checkIf(this: CheckerContext, stmt: AST.IfStmt): void {
  const condType = this.checkExpression(stmt.condition);
  if (condType && !this.isBoolType(condType)) {
    throw new CompilerError(
      `If condition must be boolean, got ${this.formatDiagnosticType(condType)}`,
      "Ensure the condition evaluates to a boolean.",
      stmt.condition.location,
      CONDITION_TYPE_MISMATCH_CODE,
    );
  }

  const narrowing = getTypeGuardNarrowing(this, stmt.condition);

  // Check then branch
  if (stmt.thenBranch) {
    checkThenBranchWithNarrowing(this, stmt.thenBranch, narrowing);
  }

  // Check else branch
  if (stmt.elseBranch) {
    if (stmt.elseBranch.kind === "Block") {
      checkBlock.call(this, stmt.elseBranch as AST.BlockStmt, true);
    } else if (stmt.elseBranch.kind === "If") {
      // Else if - no new scope needed for the 'if' itself as it handles its own scopes
      this.checkStatement(stmt.elseBranch);
    } else {
      const previousScope = this.currentScope;
      this.currentScope = previousScope.enterScope();
      try {
        this.checkStatement(stmt.elseBranch);
      } finally {
        this.currentScope = previousScope;
      }
    }
  }
}

/**
 * Check a loop statement (for/while)
 */
export function checkLoop(this: CheckerContext, stmt: AST.LoopStmt): void {
  const previousScope = this.currentScope;
  const previousLoopDepth = this.loopDepth;
  try {
    this.loopDepth = previousLoopDepth + 1;

    // Enter loop scope for init variable
    this.currentScope = this.currentScope.enterScope();

    if (stmt.init) {
      this.checkStatement(stmt.init);
    }

    if (stmt.condition) {
      const condType = this.checkExpression(stmt.condition);
      if (condType && !this.isBoolType(condType)) {
        throw new CompilerError(
          `Loop condition must be boolean, got ${this.formatDiagnosticType(condType)}`,
          "Ensure the condition evaluates to a boolean.",
          stmt.condition.location,
          CONDITION_TYPE_MISMATCH_CODE,
        );
      }
    }

    if (stmt.step) {
      this.checkExpression(stmt.step);
    }

    if (stmt.body) {
      if (stmt.body.kind === "Block") {
        checkBlock.call(this, stmt.body as AST.BlockStmt, true);
      } else {
        this.currentScope = this.currentScope.enterScope();
        this.checkStatement(stmt.body);

        // Check for unused variables in the loop body scope
        const unused = this.currentScope.getUnusedVariables();
        for (const symbol of unused) {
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
        this.currentScope = this.currentScope.exitScope();
      }
    }

    // Check for unused variables in the loop scope (init vars)
    const unused = this.currentScope.getUnusedVariables();
    for (const symbol of unused) {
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
  } finally {
    this.currentScope = previousScope;
    this.loopDepth = previousLoopDepth;
  }
}

/**
 * Check a return statement
 */
export function checkReturn(this: CheckerContext, stmt: AST.ReturnStmt): void {
  if (this.inDefer) {
    if (stmt.value) {
      throw new CompilerError(
        "Return with value not allowed in defer block",
        "Defer blocks must return void. Use 'return;' to exit the defer block early.",
        stmt.location,
        DEFER_RETURN_VALUE_INVALID_CODE,
      );
    }
    return;
  }

  if (
    stmt.value &&
    this.currentFunctionReturnType &&
    this.matchContext.length === 0
  )
    this.noteValueTarget(stmt.value, this.currentFunctionReturnType);
  let returnType = stmt.value
    ? this.checkExpression(stmt.value)
    : this.makeVoidType();

  if (stmt.value && !returnType) {
    return;
  }

  // Match yields may transfer locals whose scopes end at the arm boundary.
  const match = this.matchContext[this.matchContext.length - 1];
  if (match) {
    if (
      stmt.value &&
      !isOwnershipTransfer(this, stmt.value, match.retainedScope)
    ) {
      this.rejectOwningCopy(
        stmt.value,
        returnType,
        "out of a match arm",
        stmt.value.location,
      );
    }
    if (returnType) {
      // Preserve block-local aliases before the match arm scope is exited.
      match.inferredTypes.push(this.resolveType(returnType));
      if (stmt.value) match.inferredValues?.push(stmt.value);
    }
    return;
  }

  if (this.currentFunctionReturnType) {
    const resolvedExpected = this.resolveType(this.currentFunctionReturnType);
    if (stmt.value) {
      returnType =
        this.contextualizeArrayLiteral(stmt.value, resolvedExpected) ??
        returnType;
    }
    const resolvedActual = returnType
      ? this.resolveType(returnType)
      : this.makeVoidType();

    if (stmt.value)
      this.checkIntegerConstantRange(stmt.value, resolvedExpected);

    // Allow integer constant to match any compatible integer type
    if (stmt.value && returnType && returnType.kind === "BasicType") {
      const constVal = this.getIntegerConstantValue(stmt.value);
      if (
        constVal !== undefined &&
        this.isIntegerTypeCompatible(constVal, resolvedExpected)
      ) {
        // Annotate the literal with the target type for code generation
        if (stmt.value.kind === "Literal" || stmt.value.kind === "Unary") {
          stmt.value.resolvedType = resolvedExpected;
        }
        return; // Types are compatible
      }
    }

    if (!this.areTypesCompatible(resolvedExpected, resolvedActual)) {
      throw new CompilerError(
        `Return type mismatch: expected ${this.formatDiagnosticType(
          resolvedExpected,
        )}, got ${this.formatDiagnosticType(resolvedActual)}`,
        "Ensure the returned value matches the function's return type.",
        stmt.location,
        RETURN_TYPE_MISMATCH_CODE,
      );
    }

    // Return lowering spills a fixed-array value before creating its view.
    // That spill belongs to this frame even if the value came from a global.
    const conversion = lowerImplicitConversion(
      resolvedExpected,
      resolvedActual,
    );
    const returnedCast = findReturnedArrayViewCast(
      this,
      stmt.value,
      resolvedExpected,
    );
    if (
      conversion.kind === "array-to-slice" ||
      conversion.kind === "array-to-pointer" ||
      returnedCast
    ) {
      throw new CompilerError(
        "Cannot return a borrowed view of a fixed array by conversion",
        "Return the fixed array by value, or return an existing slice/pointer whose elements outlive the call.",
        returnedCast?.location ?? stmt.value?.location ?? stmt.location,
        RETURN_ARRAY_VIEW_ESCAPES_CODE,
      );
    }

    // Returning a local or a parameter hands ownership to the caller; any
    // other place expression copies the value and leaves two owners.
    if (stmt.value && !isOwnershipTransfer(this, stmt.value)) {
      this.rejectOwningCopy(
        stmt.value,
        this.currentFunctionReturnType,
        "out of a frame",
        stmt.value.location,
      );
    }

    // Safety check: BUG-106/BUG-143 Prevent returning stack addresses directly
    // or hidden inside aggregate literals.
    let stackAddressName: string | undefined;
    switch (stmt.value?.kind) {
      case "Unary":
        if (stmt.value.operator.type === "Ampersand") {
          stackAddressName = findReturnedStackAddress(this, stmt.value);
        }
        break;
      case "StructLiteral":
      case "TupleLiteral":
      case "ArrayLiteral":
      case "EnumStructVariant":
      case "Cast":
      case "Group":
      case "Ternary":
        stackAddressName = findReturnedStackAddress(this, stmt.value);
        break;
    }
    if (stackAddressName) {
      throw new CompilerError(
        `Potential use-after-free: returning address of stack variable '${stackAddressName}'`,
        `Variable '${stackAddressName}' is allocated on the stack and will be invalidated when the function returns. To suppress this error (unsafe), prefix the variable name with '_' (e.g., '_${stackAddressName}').`,
        stmt.location,
      );
    }
  }
}

/**
 * Check a try statement
 */
export function checkTry(this: CheckerContext, stmt: AST.TryStmt): void {
  checkBlock.call(this, stmt.tryBlock);

  // Check catch clauses
  for (const clause of stmt.catchClauses) {
    const previousScope = this.currentScope;
    this.currentScope = previousScope.enterScope();
    try {
      // Only define variable if it's a typed catch (not catch-all)
      if (clause.variable && clause.type) {
        this.ensureKnownType(clause.type);
        const caughtType = this.resolveType(clause.type);
        rejectUnsupportedExceptionType(this, caughtType, clause.type.location);
        this.defineSymbol(clause.variable, "Variable", caughtType, clause);
      }
      checkBlock.call(this, clause.body);
    } finally {
      this.currentScope = previousScope;
    }
  }
}

/**
 * Check a throw statement
 */
/** Exceptions carry scalars, pointers and structs; not arrays or tuples. */
function rejectUnsupportedExceptionType(
  context: CheckerContext,
  type: AST.TypeNode | undefined,
  location: AST.ASTNode["location"],
): void {
  if (!type) return;
  const dimensions = (type as { arrayDimensions?: unknown[] }).arrayDimensions;
  if ((dimensions?.length ?? 0) > 0 || type.kind === "TupleType") {
    throw new CompilerError(
      `A value of type ${context.formatDiagnosticType(type)} cannot be thrown or caught`,
      "Wrap the array or tuple in a struct and throw that.",
      location,
      EXCEPTION_TYPE_UNSUPPORTED_CODE,
    );
  }
}

export function checkThrow(this: CheckerContext, stmt: AST.ThrowStmt): void {
  const type = this.checkExpression(stmt.expression);
  rejectUnsupportedExceptionType(this, type, stmt.expression.location);
  // Throwing a local hands the value over; anything else copies it.
  if (!isOwnershipTransfer(this, stmt.expression)) {
    this.rejectOwningCopy(
      stmt.expression,
      type,
      "into a thrown value",
      stmt.expression.location,
    );
  }
}

/**
 * True when reading this expression hands ownership over rather than
 * duplicating it: a local or a parameter that the frame is finished with,
 * which code generation already excludes from its own cleanup.
 */
function isOwnershipTransfer(
  context: CheckerContext,
  expr: AST.Expression | undefined,
  retainedScope?: SymbolTable,
): boolean {
  let current: AST.Expression | undefined = expr;
  while (current && current.kind === "Group") {
    current = (current as AST.GroupExpr).expression;
  }
  if (!current || current.kind !== "Identifier") return false;

  const symbol = context.currentScope.resolve(
    (current as AST.IdentifierExpr).name,
  );
  if (!symbol) return false;
  if (retainedScope) {
    let scope: SymbolTable | undefined = context.currentScope;
    while (scope && scope !== retainedScope) {
      if (scope.getInCurrentScope(current.name) === symbol) break;
      scope = scope.getParent();
    }
    if (!scope || scope === retainedScope) return false;
  }
  if (symbol.kind === "Parameter" || symbol.declaration?.kind === "Parameter") {
    return true;
  }
  if (symbol.kind !== "Variable") return false;
  return !(symbol.declaration as AST.VariableDecl).isGlobal;
}

/**
 * Check a switch statement
 */
export function checkSwitch(this: CheckerContext, stmt: AST.SwitchStmt): void {
  this.switchDepth++;
  try {
    const valueType = this.checkExpression(stmt.expression);

    if (valueType) {
      const resolvedType = this.resolveType(valueType);
      let isValid = false;

      if (resolvedType.kind === "BasicType") {
        if (INTEGER_TYPES.includes(resolvedType.name)) {
          isValid = true;
        } else {
          // An enum imported through a namespace is not in scope by its
          // own name, so its resolved declaration identifies it.
          const symbol = this.currentScope.resolve(resolvedType.name);
          if (
            resolvedType.resolvedDeclaration?.kind === "EnumDecl" ||
            symbol?.kind === "Enum"
          ) {
            isValid = true;
          }
        }
      } else if (
        valueType.kind === "BasicType" &&
        valueType.name === "string"
      ) {
        isValid = true;
      }

      if (!isValid) {
        throw new CompilerError(
          `Switch value must be an integer, string or enum type, got ${this.formatDiagnosticType(
            valueType,
          )}`,
          "Ensure the switch expression evaluates to an integer, string or enum.",
          stmt.expression.location,
          SWITCH_VALUE_TYPE_MISMATCH_CODE,
        );
      }
    }

    const seenValues = new Set<string>();
    // An integer subject compares labels as values of its own type: `case 300`
    // cannot match a `u8`, and `case 'a'` is `case 97`.
    const integerSubject =
      valueType && TypeUtils.isIntegerType(this.resolveType(valueType))
        ? this.resolveType(valueType)
        : undefined;

    for (const caseItem of stmt.cases) {
      // As written, for messages: `E.A` rather than its index `0`.
      const written = caseItem.value;
      const writtenLabel =
        written.kind === "Member" && written.object.kind === "Identifier"
          ? `${written.object.name}.${written.property}`
          : undefined;
      ENUM_VARIANT_LABELS.add(caseItem.value);
      const patternType = this.checkExpression(caseItem.value);
      if (
        patternType &&
        valueType &&
        !this.areTypesCompatible(valueType, patternType)
      ) {
        throw new CompilerError(
          `Case pattern type ${this.formatDiagnosticType(
            patternType,
          )} not compatible with switch value type ${this.formatDiagnosticType(valueType)}`,
          "Ensure case patterns match the switch value type.",
          caseItem.value.location,
          SWITCH_CASE_TYPE_MISMATCH_CODE,
        );
      }

      if (integerSubject)
        this.checkIntegerConstantRange(caseItem.value, integerSubject);

      // Check for duplicate cases
      // We need to evaluate the constant value of the case expression
      let constVal = this.getIntegerConstantValue(caseItem.value);
      let valStr: string | undefined;

      if (constVal === undefined) {
        if (
          caseItem.value.kind === "Literal" &&
          caseItem.value.type === "string"
        ) {
          valStr = (caseItem.value as AST.LiteralExpr).value as string;
        } else {
          const enumIndex = this.getEnumVariantIndex(caseItem.value);
          if (enumIndex !== undefined) {
            constVal = BigInt(enumIndex);
          }
        }
      }

      if (constVal !== undefined) {
        // Replace non-literal constant expressions (like Enum variants) with Literals
        if (caseItem.value.kind !== "Literal") {
          caseItem.value = {
            kind: "Literal",
            value: Number(constVal),
            raw: constVal.toString(),
            type: "number",
            location: caseItem.value.location,
          } as AST.LiteralExpr;
        }
        valStr = constVal.toString();
      }

      // Other literals (such as characters) are constants too.
      if (valStr === undefined && caseItem.value.kind === "Literal") {
        const literal = caseItem.value as AST.LiteralExpr;
        valStr = `${literal.type}:${literal.raw ?? String(literal.value)}`;
      }
      // Code generation needs a constant per case; `case y:` with a
      // variable passed checking and failed only when building.
      if (valStr === undefined) {
        throw new CompilerError(
          "Switch case values must be constants",
          "Use a literal (optionally negated) or an enum variant. Compare other values with if/else.",
          caseItem.value.location,
          SWITCH_CASE_VALUE_NOT_CONSTANT_CODE,
        );
      }
      if (valStr !== undefined) {
        const shownLabel = valStr.replace(/^char:/, "");
        // Two spellings of one value are duplicates: `'a'` and `97`, `-1`
        // and `255` on a `u8`.
        if (integerSubject) {
          const literal = caseItem.value as AST.LiteralExpr;
          const numeric =
            constVal ??
            (caseItem.value.kind === "Literal" && literal.type === "char"
              ? BigInt(String(literal.value).charCodeAt(0))
              : undefined);
          if (numeric !== undefined)
            valStr = BigInt.asUintN(
              8 * TypeUtils.getIntegerSize(integerSubject),
              numeric,
            ).toString();
        }
        if (seenValues.has(valStr)) {
          throw new CompilerError(
            `Duplicate case value '${writtenLabel ?? shownLabel}'`,
            "Switch cases must have unique values.",
            caseItem.value.location,
            SWITCH_CASE_DUPLICATE_CODE,
          );
        }
        seenValues.add(valStr);
      }

      checkBlock.call(this, caseItem.body);

      if (!isTerminated(caseItem.body)) {
        throw new CompilerError(
          "Switch case must end with a terminator",
          "Add 'break', 'return', 'throw', 'continue', or 'fallthrough' at the end of the case block.",
          caseItem.value.location,
          SWITCH_CASE_TERMINATOR_MISSING_CODE,
        );
      }
    }

    if (stmt.defaultCase) {
      checkBlock.call(this, stmt.defaultCase);
      if (!isTerminated(stmt.defaultCase)) {
        throw new CompilerError(
          "Default case must end with a terminator",
          "Add 'break', 'return', 'throw', or 'continue' at the end of the default block.",
          stmt.defaultCase.location,
          SWITCH_CASE_TERMINATOR_MISSING_CODE,
        );
      }
    }

    // The last body has no next case for `fallthrough` to continue with.
    const lastBody = stmt.defaultCase ?? stmt.cases.at(-1)?.body;
    const stray = lastBody && findFallthrough(lastBody);
    if (stray) {
      throw new CompilerError(
        "'fallthrough' in the last case of a switch has no next case",
        "Use 'break' to leave the switch.",
        stray.location,
        FALLTHROUGH_OUTSIDE_SWITCH_CODE,
      );
    }
  } finally {
    this.switchDepth--;
  }
}

/** A `fallthrough` of this switch body, not of a nested switch or function. */
function findFallthrough(node: unknown): AST.FallthroughStmt | undefined {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findFallthrough(item);
      if (found) return found;
    }
    return undefined;
  }
  const kind = (node as { kind?: unknown }).kind;
  if (kind === "Fallthrough") return node as AST.FallthroughStmt;
  if (
    kind === "Switch" ||
    kind === "LambdaExpression" ||
    kind === "FunctionDecl"
  )
    return undefined;
  for (const [key, value] of Object.entries(node)) {
    // Checker annotations link to declarations elsewhere in the program.
    if (key === "location" || /^resolved|declaration/i.test(key)) continue;
    const found = findFallthrough(value);
    if (found) return found;
  }
  return undefined;
}

/**
 * Check a break statement
 */
export function checkBreak(this: CheckerContext, stmt: AST.BreakStmt): void {
  if (this.loopDepth === 0 && this.switchDepth === 0) {
    throw new CompilerError(
      "'break' statement outside of loop or switch",
      "Break statements can only be used inside loops or switch statements.",
      stmt.location,
      BREAK_OUTSIDE_CONTEXT_CODE,
    );
  }
}

/**
 * Check a fallthrough statement
 */
export function checkFallthrough(
  this: CheckerContext,
  stmt: AST.FallthroughStmt,
): void {
  if (this.switchDepth === 0) {
    throw new CompilerError(
      "'fallthrough' statement outside of switch",
      "Fallthrough statements can only be used inside switch statements.",
      stmt.location,
      FALLTHROUGH_OUTSIDE_SWITCH_CODE,
    );
  }
}

/**
 * Check a continue statement
 */
export function checkContinue(
  this: CheckerContext,
  stmt: AST.ContinueStmt,
): void {
  if (this.loopDepth === 0) {
    throw new CompilerError(
      "'continue' statement outside of loop",
      "Continue statements can only be used inside loops.",
      stmt.location,
      CONTINUE_OUTSIDE_LOOP_CODE,
    );
  }
}

/**
 * Check a variable declaration
 */
/**
 * A local whose declaration failed, for example because its type is
 * undefined, still declares its name, so later uses do not report it as
 * undefined or unused. Its type is the declared one when that resolved.
 */
function declareFailedLocal(this: CheckerContext, stmt: AST.Statement): void {
  if (stmt.kind !== "VariableDecl" || stmt.isGlobal) return;
  if (Array.isArray(stmt.name)) return;
  if (this.currentScope.getInCurrentScope(stmt.name)) return;
  this.currentScope.define({
    name: stmt.name,
    kind: "Variable",
    type: stmt.resolvedType,
    declaration: stmt,
    isConst: stmt.isConst,
    used: true,
  });
}

export function checkVariableDecl(
  this: CheckerContext,
  decl: AST.VariableDecl,
): void {
  if (Array.isArray(decl.name)) {
    // Destructuring - enforce explicit type annotations
    const targets = AST.flattenDestructuringPattern(decl.name);

    const defineDestructuredTarget = (
      target: AST.DestructuringTarget,
      finalType: AST.TypeNode | undefined,
    ): void => {
      if (target.name === "_" || !finalType) return;

      const resolvedType = this.resolveType(finalType);
      const bindingDecl: AST.VariableDecl = {
        kind: "VariableDecl",
        isGlobal: decl.isGlobal,
        isConst: decl.isConst,
        name: target.name,
        typeAnnotation: finalType,
        resolvedType,
        location: decl.location,
      };

      target.bindingDeclaration = bindingDecl;
      this.defineSymbol(
        target.name,
        "Variable",
        resolvedType,
        bindingDecl,
        undefined,
        decl.isConst,
      );
    };

    // Check that all non-underscore targets have explicit type annotations
    for (const target of targets) {
      if (target.name !== "_" && !target.type) {
        throw new CompilerError(
          `Missing type annotation for variable '${target.name}' in destructuring`,
          "All variables in destructuring must have explicit type annotations. Add type annotations like: local (x: int, y: int) = tuple;",
          decl.location,
        );
      }
    }

    const initType = decl.initializer
      ? this.checkExpression(decl.initializer)
      : undefined;

    // Destructuring copies each element out of the source, so a source that
    // owns a destructor would leave the parts and the whole both owning it.
    if (decl.initializer) {
      this.rejectOwningCopy(
        decl.initializer,
        initType,
        "out of a destructured value",
        decl.initializer.location,
      );
    }

    if (initType && initType.kind === "TupleType") {
      const validateAndAssignTypes = (
        nestedTargets: AST.DestructuringPattern[],
        tupleNode: AST.TypeNode,
      ): AST.TypeNode => {
        const resolvedTuple = this.resolveType(tupleNode);
        if (resolvedTuple.kind !== "TupleType") {
          throw new CompilerError(
            "Nested tuple destructuring target used on non-tuple element",
            "Nested destructuring targets require tuple elements.",
            decl.location,
            TUPLE_DESTRUCTURE_TARGET_INVALID_CODE,
          );
        }

        if (nestedTargets.length !== resolvedTuple.types.length) {
          throw new CompilerError(
            `Tuple destructuring has ${nestedTargets.length} targets, but initializer has ${resolvedTuple.types.length} elements`,
            "Destructuring target count must match tuple element count.",
            decl.location,
            TUPLE_DESTRUCTURE_TARGET_INVALID_CODE,
          );
        }

        const destinationTypes: AST.TypeNode[] = [];
        for (let i = 0; i < nestedTargets.length; i++) {
          const target = nestedTargets[i]!;
          const inferredType = resolvedTuple.types[i];

          if (Array.isArray(target)) {
            if (inferredType) {
              destinationTypes.push(
                validateAndAssignTypes(target, inferredType),
              );
            }
            continue;
          }

          const finalType = target.type || inferredType;
          if (target.type && inferredType) {
            const resolvedTarget = this.resolveType(target.type);
            const resolvedInferred = this.resolveType(inferredType);
            if (!this.areTypesCompatible(resolvedTarget, resolvedInferred)) {
              throw new CompilerError(
                `Type mismatch: cannot assign ${this.formatDiagnosticType(
                  resolvedInferred,
                )} to ${this.formatDiagnosticType(resolvedTarget)}`,
                "Ensure the destructuring target type matches the tuple element type.",
                decl.location,
                "E001",
              );
            }
          }

          defineDestructuredTarget(target, finalType);
          destinationTypes.push(this.resolveType(finalType!));
        }
        return { ...resolvedTuple, types: destinationTypes };
      };

      const destinationType = validateAndAssignTypes(
        decl.name as AST.DestructuringPattern[],
        initType,
      );
      if (decl.initializer) {
        this.checkIntegerConstantRange(decl.initializer, destinationType);
      }
    } else {
      if (initType) {
        throw new CompilerError(
          `Cannot destructure a value of type ${this.formatDiagnosticType(initType)}`,
          "Destructuring needs a tuple, such as the result of a call returning one.",
          decl.initializer!.location,
          TUPLE_DESTRUCTURE_TARGET_INVALID_CODE,
        );
      }
      for (const target of targets) {
        const finalType = target.type || initType;
        defineDestructuredTarget(target, finalType);
      }
    }

    return;
  }

  // Single variable
  // Enforce explicit type annotation (no type inference)
  if (!decl.typeAnnotation) {
    throw new CompilerError(
      `Missing type annotation for variable '${decl.name}'`,
      "Variables must have explicit type annotations. Add a type annotation like: local x: int = 1;",
      decl.location,
      VARIABLE_TYPE_ANNOTATION_MISSING_CODE,
    );
  }

  this.ensureKnownType(decl.typeAnnotation);
  const declaredType = this.resolveType(decl.typeAnnotation);

  // Check for void type (BUG-060)
  if (declaredType) {
    if (
      declaredType.kind === "BasicType" &&
      declaredType.name === "void" &&
      declaredType.pointerDepth === 0
    ) {
      this.addError(
        new CompilerError(
          `Variable '${decl.name}' cannot be void.`,
          "Variables cannot have type 'void'. Use '*void' for void pointers.",
          decl.location,
          VOID_TYPE_INVALID_CODE,
        ),
      );
    }
  }

  if (declaredType) {
    decl.resolvedType = declaredType;
  }
  let initType: AST.TypeNode | undefined;

  if (decl.initializer) {
    if (declaredType && this.matchContext) {
      this.matchContext.push({ expectedType: declaredType, inferredTypes: [] });
    }
    try {
      if (declaredType) this.noteValueTarget(decl.initializer, declaredType);
      initType = this.checkExpression(decl.initializer);
      if (declaredType) {
        initType =
          this.contextualizeArrayLiteral(decl.initializer, declaredType) ??
          initType;
      }
      this.rejectOwningCopy(
        decl.initializer,
        declaredType ?? initType,
        "into a new variable",
        decl.initializer.location,
      );
    } finally {
      if (declaredType && this.matchContext) {
        this.matchContext.pop();
      }
    }

    // Globals are emitted as constants; reject runtime initializers here
    // rather than failing in code generation (BUG-433). This runs after the
    // initializer is checked, so folding sees each operand's type.
    if (
      decl.isGlobal &&
      !evaluateConstantInitializer(decl.initializer, (type) =>
        this.resolveType(type),
      )
    ) {
      // Reported without throwing so the global is still declared and its
      // uses do not cascade into undefined-symbol errors.
      this.addError(
        new CompilerError(
          "Global initializer must be a compile-time constant",
          "Use literals, unary -, !, ~, integer arithmetic, casts of numeric constants, or array literals of these; assign other values in a function.",
          decl.initializer.location,
          GLOBAL_INITIALIZER_NOT_CONSTANT_CODE,
        ),
      );
    }

    if (initType) {
      if (declaredType) {
        // Infer generic arguments for enum variants if target type has them
        if (
          declaredType.kind === "BasicType" &&
          declaredType.genericArgs.length > 0 &&
          initType.kind === "BasicType" &&
          initType.name === declaredType.name &&
          (!initType.genericArgs || initType.genericArgs.length === 0)
        ) {
          // Check if initializer is an enum variant
          const enumVariantInfo = (decl.initializer as any).enumVariantInfo;
          if (enumVariantInfo) {
            // Update generic args
            enumVariantInfo.genericArgs = declaredType.genericArgs;
            // Also update initType to match declaredType
            initType = declaredType;
            // Update resolvedType on initializer
            decl.initializer.resolvedType = declaredType;
          }
        }

        const resolvedInit =
          decl.initializer.resolvedType ?? this.resolveType(initType);
        const resolvedDecl = declaredType;

        this.checkIntegerConstantRange(
          decl.initializer,
          resolvedDecl,
          decl.location,
        );

        // Check for integer constant compatibility
        const constVal = isImplicitIntegerToBool(resolvedDecl, resolvedInit)
          ? undefined
          : this.getIntegerConstantValue(decl.initializer);
        if (constVal !== undefined) {
          if (
            // `= 0` zero-initializes any type. Any other integer constant
            // initializes only a number (R-CONV-8).
            constVal === 0n ||
            (TypeUtils.isNumericType(resolvedDecl) &&
              (resolvedDecl as AST.BasicTypeNode).name !== "string" &&
              this.isIntegerTypeCompatible(constVal, resolvedDecl))
          ) {
            // Annotate the literal for codegen
            if (
              decl.initializer.kind === "Literal" ||
              decl.initializer.kind === "Unary"
            ) {
              decl.initializer.resolvedType = resolvedDecl;
            }
          } else if (!this.areTypesCompatible(resolvedDecl, resolvedInit)) {
            // Check for implicit pointer-to-value conversion for struct literals
            // Allow assigning StructLiteral to *Struct (allocates on stack)
            const isStructLiteralToPointer =
              resolvedDecl.kind === "BasicType" &&
              resolvedInit.kind === "BasicType" &&
              resolvedDecl.name === resolvedInit.name &&
              resolvedDecl.pointerDepth === resolvedInit.pointerDepth + 1 &&
              decl.initializer?.kind === "StructLiteral";

            if (!isStructLiteralToPointer) {
              throw new CompilerError(
                `Type mismatch: cannot assign ${this.formatDiagnosticType(
                  resolvedInit,
                )} to ${this.formatDiagnosticType(resolvedDecl)}`,
                "Ensure the initializer type matches the declared type.",
                decl.location,
                "E001",
              );
            }
          }
        } else if (!this.areTypesCompatible(resolvedDecl, resolvedInit)) {
          // Check for implicit pointer-to-value conversion for struct literals
          // Allow assigning StructLiteral to *Struct (allocates on stack)
          const isStructLiteralToPointer =
            resolvedDecl.kind === "BasicType" &&
            resolvedInit.kind === "BasicType" &&
            resolvedDecl.name === resolvedInit.name &&
            resolvedDecl.pointerDepth === resolvedInit.pointerDepth + 1 &&
            decl.initializer?.kind === "StructLiteral";

          if (!isStructLiteralToPointer) {
            throw new CompilerError(
              `Type mismatch: cannot assign ${this.formatDiagnosticType(
                resolvedInit,
              )} to ${this.formatDiagnosticType(resolvedDecl)}`,
              "Ensure the initializer type matches the declared type.",
              decl.location,
              "E001",
            );
          }
        }
        // Type annotation is required, so we already have declaredType
      } else {
        // No declared type check needed since we enforce type annotations above
      }
    }
  }

  if (!declaredType) {
    throw new CompilerError(
      `Cannot infer type for variable '${decl.name}'`,
      "Either provide a type annotation or an initializer.",
      decl.location,
    );
  }

  decl.resolvedType = declaredType;

  // Check for shadowing in current scope
  const existing = this.currentScope.getInCurrentScope(decl.name as string);
  if (existing) {
    throw new CompilerError(
      `Variable '${decl.name}' is already declared in this scope`,
      `Cannot redeclare '${decl.name}' in the same scope.`,
      decl.location,
      VARIABLE_REDECLARATION_CODE,
    );
  }

  const shadowed = this.currentScope.findInOuterScopes(decl.name as string);
  if (
    shadowed &&
    (shadowed.kind === "Variable" || shadowed.kind === "Parameter")
  ) {
    const shadowedKind = getShadowedValueKind(shadowed);
    this.addWarning(
      new CompilerError(
        `Variable '${decl.name}' shadows ${shadowedKind} from an outer scope`,
        `Rename '${decl.name}' or the outer ${shadowedKind} to make the scope relationship explicit.`,
        decl.location,
      )
        .setSeverity(DiagnosticSeverity.Warning)
        .addRelatedLocation(
          shadowed.declaration.location,
          `Outer ${shadowedKind} '${shadowed.name}' declared here`,
        ),
    );
  }

  this.defineSymbol(
    decl.name as string,
    "Variable",
    declaredType,
    decl,
    undefined,
    decl.isConst,
  );
  decl.resolvedType = declaredType;
}

// Keep control transfers separate: a break/continue/fallthrough must not be
// mistaken for a path that reaches a later return in the same block.
const enum ReturnFlow {
  Next = 1,
  Return = 2,
  Break = 4,
  Continue = 8,
  Fallthrough = 16,
}

function statementReturnFlow(stmt: AST.Statement): number {
  switch (stmt.kind) {
    case "Return":
    case "Throw":
      return ReturnFlow.Return;
    case "Break":
      return ReturnFlow.Break;
    case "Continue":
      return ReturnFlow.Continue;
    case "Fallthrough":
      return ReturnFlow.Fallthrough;
    case "Block": {
      let flow: number = ReturnFlow.Next;
      for (const statement of stmt.statements) {
        if (!(flow & ReturnFlow.Next)) break;
        flow = (flow & ~ReturnFlow.Next) | statementReturnFlow(statement);
      }
      return flow;
    }
    case "If":
      return (
        statementReturnFlow(stmt.thenBranch) |
        (stmt.elseBranch
          ? statementReturnFlow(stmt.elseBranch)
          : ReturnFlow.Next)
      );
    case "Loop": {
      const bodyFlow = statementReturnFlow(stmt.body);
      const unconditional =
        !stmt.condition ||
        (stmt.condition.kind === "Literal" && stmt.condition.value === true);
      // Break exits this loop; continue and normal iteration stay inside it.
      // Zero flow represents divergence with no reachable outward transfer.
      return (
        (bodyFlow & ReturnFlow.Return) |
        (!unconditional || bodyFlow & ReturnFlow.Break ? ReturnFlow.Next : 0)
      );
    }
    case "Try": {
      let flow = statementReturnFlow(stmt.tryBlock);
      for (const clause of stmt.catchClauses)
        flow |= statementReturnFlow(clause.body);
      return flow;
    }
    case "Switch": {
      // Missing default leaves an unmatched input path. Fallthrough follows the
      // next case (or default), whereas break resumes after this switch.
      let next: number = stmt.defaultCase
        ? statementReturnFlow(stmt.defaultCase)
        : ReturnFlow.Next;
      let flow = next;
      for (let i = stmt.cases.length - 1; i >= 0; i--) {
        const branch = statementReturnFlow(stmt.cases[i]!.body);
        next =
          (branch & ~ReturnFlow.Fallthrough) |
          (branch & ReturnFlow.Fallthrough ? next : 0);
        flow |= next;
      }
      // A fallthrough in the final/default branch also leaves the switch.
      return (
        (flow & ~(ReturnFlow.Break | ReturnFlow.Fallthrough)) |
        (flow & (ReturnFlow.Break | ReturnFlow.Fallthrough)
          ? ReturnFlow.Next
          : 0)
      );
    }
    case "ExpressionStmt": {
      const expr = stmt.expression;
      if (expr.kind !== "Match" || expr.arms.length === 0)
        return ReturnFlow.Next;
      let flow = 0;
      for (const arm of expr.arms) {
        flow |=
          arm.body.kind === "Block"
            ? statementReturnFlow(arm.body)
            : ReturnFlow.Next;
      }
      return flow;
    }
    default:
      return ReturnFlow.Next;
  }
}

/** Check whether every reachable path returns, throws, or diverges. */
export function checkAllPathsReturn(
  this: CheckerContext,
  stmt: AST.Statement,
): boolean {
  return (statementReturnFlow(stmt) & ~ReturnFlow.Return) === 0;
}

/**
 * Check an asm block statement
 */
const ASM_FLAVORS = new Set(["llvm", "raw", "intel", "x86", "att"]);

export function checkAsm(this: CheckerContext, stmt: AST.AsmBlockStmt): void {
  if (stmt.flavor !== undefined && !ASM_FLAVORS.has(stmt.flavor)) {
    throw new CompilerError(
      `Unknown asm flavor '${stmt.flavor}'`,
      'Use one of "llvm" (default), "raw", "intel", "x86", or "att".',
      stmt.location,
      ASM_FLAVOR_UNKNOWN_CODE,
    );
  }

  // Match the operand forms accepted by codegen:
  // (varName), (&varName), (=varName), and optional LLVM constraints.
  const regex = /\((=?)(&?)(\w+)(?::\s*"([^"]+)")?\)/g;
  let match;
  let operandIndex = 0;
  while ((match = regex.exec(stmt.content)) !== null) {
    const varName = match[3]!;
    const operand = stmt.operands?.[operandIndex++];
    const operandLocation =
      operand?.name === varName ? operand.location : stmt.location;
    const symbol = this.currentScope.resolve(varName);
    if (!symbol) {
      throw new CompilerError(
        `Undefined variable '${varName}' in asm block`,
        "Variables used in asm blocks must be defined in the current scope.",
        operandLocation,
        SYMBOL_NOT_FOUND_CODE,
      );
    }
    if (operand?.name === varName && symbol.declaration)
      operand.resolvedDeclaration = symbol.declaration as any;
    const declaration = symbol.declaration as AST.VariableDecl;
    const isConst =
      symbol.isConst ||
      (declaration.kind === "VariableDecl" && declaration.isConst);
    // An output operand is stored back after the block, like an assignment.
    if (isConst && match[1] === "=") {
      throw new CompilerError(
        `Cannot assign to constant '${varName}'`,
        "Constants cannot be modified, including by an asm output operand.",
        operandLocation,
        ASSIGNMENT_TARGET_CONSTANT_CODE,
      );
    }
    if (
      declaration.kind === "VariableDecl" &&
      declaration.isGlobal &&
      typeof declaration.name === "string"
    ) {
      const type = declaration.typeAnnotation ?? declaration.resolvedType;
      if (type) {
        stmt.globalOperands ??= {};
        stmt.globalOperands[varName] = {
          name: declaration.name,
          type,
          isConst: declaration.isConst === true,
        };
      }
    }
  }
}

/**
 * Check a defer statement
 */
export function checkDefer(this: CheckerContext, stmt: AST.DeferStmt): void {
  const prevInDefer = this.inDefer;
  const prevLoopDepth = this.loopDepth;
  const prevSwitchDepth = this.switchDepth;
  this.inDefer = true;
  // Deferred code runs during scope exit, so break/continue/fallthrough cannot
  // target loops or switches that enclose the defer statement.
  this.loopDepth = 0;
  this.switchDepth = 0;
  try {
    this.checkStatement(stmt.statement);
  } finally {
    this.inDefer = prevInDefer;
    this.loopDepth = prevLoopDepth;
    this.switchDepth = prevSwitchDepth;
  }

  // The block runs against copies of the values it uses, so a write that does
  // not go through a pointer is discarded rather than reaching the variable it
  // names.
  for (const write of CaptureAnalyzer.findDiscardedWrites(stmt.statement)) {
    this.addError(
      new CompilerError(
        `Cannot assign to '${write.name}' inside a defer block`,
        "A defer block runs against copies of the values it uses, so this write would be discarded. Capture a pointer to the variable and write through it.",
        write.node.location,
        CAPTURED_VALUE_ASSIGNED_CODE,
      ),
    );
  }
}

function isTerminated(block: AST.BlockStmt): boolean {
  if (block.statements.length === 0) {
    return false;
  }
  const last = block.statements[block.statements.length - 1];
  if (!last) return false;
  const kind = last.kind as string;

  return (
    kind === "Return" ||
    kind === "Break" ||
    kind === "Continue" ||
    kind === "Throw" ||
    kind === "Fallthrough"
  );
}
