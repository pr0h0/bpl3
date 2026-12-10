import { lowerImplicitConversion } from "./lowering/ImplicitConversions";
import {
  isTemporaryArrayElement,
  isConstantArrayStorage,
} from "../common/ArrayElementStorage";
import { formatDiagnosticType } from "./DiagnosticTypeFormatter";
/**
 * ExpressionChecker - Handles type checking of expressions
 * These methods are designed to be bound to a TypeChecker instance using .call()
 */

import * as AST from "../common/AST";
import { lowerStringInterpolation } from "./lowering/StringInterpolation";
import { getPrimitiveType } from "../common/PrimitiveTypes";
import { CompilerError, DiagnosticSeverity } from "../common/CompilerError";
import { typeCheckerLog } from "../common/Logger";
import { TokenType } from "../frontend/TokenType";
import { type Symbol, SymbolTable } from "./SymbolTable";
import { TypeUtils, KNOWN_TYPES } from "./TypeUtils";
import {
  OPERATOR_METHOD_MAP,
  rejectConstantOperatorAddress,
  type OperatorOverloadRejections,
} from "./OverloadResolver";
import { CaptureAnalyzer } from "./CaptureAnalyzer";
import type { CheckerContext } from "./CheckerContext";
import { checkAllPathsReturn } from "./StatementChecker";
import {
  ADDRESS_OF_CONSTANT_CODE,
  CAPTURED_VALUE_ASSIGNED_CODE,
  ADDRESS_OF_TARGET_INVALID_CODE,
  ASSIGNMENT_TARGET_INVALID_CODE,
  ARITHMETIC_OPERAND_TYPE_MISMATCH_CODE,
  ARRAY_LITERAL_TYPE_MISMATCH_CODE,
  INCREMENT_OPERAND_TYPE_MISMATCH_CODE,
  BINARY_OPERAND_TYPE_MISMATCH_CODE,
  BITWISE_OPERAND_TYPE_MISMATCH_CODE,
  BITWISE_NOT_OPERAND_TYPE_MISMATCH_CODE,
  CAST_INTEGER_TO_STRING_CODE,
  CAST_INVALID_CODE,
  COMPARISON_TYPE_MISMATCH_CODE,
  CONDITION_TYPE_MISMATCH_CODE,
  DEREFERENCE_TARGET_INVALID_CODE,
  DIVISION_BY_ZERO_CODE,
  GENERIC_ARITY_MISMATCH_CODE,
  INTEGER_LITERAL_OVERFLOW_CODE,
  LOGICAL_NOT_OPERAND_TYPE_MISMATCH_CODE,
  LOGICAL_OPERAND_TYPE_MISMATCH_CODE,
  MODULO_OPERAND_TYPE_MISMATCH_CODE,
  POINTER_ARITHMETIC_VOID_CODE,
  POINTER_DIFFERENCE_TYPE_MISMATCH_CODE,
  SHIFT_COUNT_INVALID_CODE,
  SIZEOF_VOID_INVALID_CODE,
  STRUCT_LITERAL_FIELD_MISSING_CODE,
  STRUCT_LITERAL_FIELD_TYPE_MISMATCH_CODE,
  STRUCT_LITERAL_FIELD_DUPLICATE_CODE,
  STRUCT_LITERAL_FIELD_UNKNOWN_CODE,
  STRUCT_LITERAL_UNKNOWN_STRUCT_CODE,
  SYMBOL_NOT_FOUND_CODE,
  STRING_CONCAT_UNSUPPORTED_CODE,
  TERNARY_BRANCH_TYPE_MISMATCH_CODE,
  TYPE_QUERY_ENUM_NOT_FOUND_CODE,
  TYPE_QUERY_TYPE_NOT_FOUND_CODE,
  UNARY_NEGATION_OPERAND_TYPE_MISMATCH_CODE,
  UNARY_PLUS_UNSUPPORTED_CODE,
} from "./TypeCheckerBase";

const STRUCT_LITERAL_FIELD_SET_THRESHOLD = 4;

/** Apply normal no-copy rules to the selected operator's receiver and arguments. */
function rejectOperatorOwningCopies(
  context: CheckerContext,
  method: AST.FunctionDecl,
  bindings: Map<string, AST.TypeNode>,
  operands: readonly AST.Expression[],
): void {
  operands.forEach((operand, index) => {
    const parameter =
      method.resolvedType?.kind === "FunctionType"
        ? method.resolvedType.paramTypes[index]
        : method.params[index]?.type;
    if (!parameter) return;
    context.rejectOwningCopy(
      operand,
      context.substituteType(parameter, bindings),
      index === 0
        ? "into an operator value receiver"
        : "into an operator argument",
      operand.location,
    );
  });
}

function isGenericParameterType(
  context: CheckerContext,
  type: AST.TypeNode,
): boolean {
  if (type.kind !== "BasicType") return false;
  if (
    type.pointerDepth > 0 ||
    type.arrayDimensions.length > 0 ||
    type.genericArgs.length > 0
  ) {
    return false;
  }

  const declaration =
    (type.resolvedDeclaration as any) ??
    context.currentScope.resolve(type.name)?.declaration;
  return declaration?.kind === "GenericParam";
}

function isArithmeticOperandType(
  context: CheckerContext,
  type: AST.TypeNode,
): boolean {
  return TypeUtils.isNumericType(type) || isGenericParameterType(context, type);
}

function isOperatorOverloadFreeBasicTypeName(name: string): boolean {
  return (
    getPrimitiveType(name) !== undefined ||
    name === "void" ||
    name === "string" ||
    name === "null" ||
    name === "nullptr"
  );
}

function canHaveOperatorOverload(type: AST.TypeNode): boolean {
  if (type.kind !== "BasicType") return false;
  if (type.arrayDimensions.length > 0) return false;
  if (type.resolvedDeclaration) return true;
  if (type.genericArgs.length > 0) return true;
  return !isOperatorOverloadFreeBasicTypeName(type.name);
}

function isNullptrType(type: AST.TypeNode): boolean {
  return (
    type.kind === "BasicType" &&
    (type.name === "nullptr" || type.name === "null")
  );
}

function isPointerType(type: AST.TypeNode): boolean {
  return type.kind === "BasicType" && type.pointerDepth > 0;
}

function isBoolType(type: AST.TypeNode): boolean {
  return (
    type.kind === "BasicType" && (type.name === "bool" || type.name === "i1")
  );
}

/**
 * Check a literal expression and return its type
 */
export function checkLiteral(
  this: CheckerContext,
  expr: AST.LiteralExpr,
): AST.TypeNode {
  let name = "void";
  if (expr.type === "number") {
    const raw = expr.raw;
    const rawLength = raw.length;
    let isSmallDecimalInteger = rawLength > 0 && rawLength <= 9;
    for (let i = 0; isSmallDecimalInteger && i < rawLength; i++) {
      const code = raw.charCodeAt(i);
      if (code < 48 || code > 57) {
        isSmallDecimalInteger = false;
      }
    }

    if (isSmallDecimalInteger) {
      name = "int";
    } else if (
      !raw.startsWith("0x") &&
      !raw.startsWith("0X") &&
      (raw.includes(".") || raw.includes("e") || raw.includes("E"))
    ) {
      name = "float";
    } else {
      let val: bigint;
      try {
        // Remove underscores which are allowed in BPL but not in JS BigInt constructor
        const cleanRaw =
          expr.raw.indexOf("_") === -1 ? expr.raw : expr.raw.replace(/_/g, "");
        val = BigInt(cleanRaw);
      } catch (_e) {
        // Fallback or error if BigInt parsing fails (shouldn't happen with valid grammar, but good for fuzzing)
        throw new CompilerError(
          `Invalid integer literal: ${expr.raw}`,
          "Could not parse integer value.",
          expr.location,
        );
      }
      if (val < -9223372036854775808n || val > 18446744073709551615n) {
        throw new CompilerError(
          `Integer literal is outside the supported 64-bit range: ${expr.raw}`,
          "Use a value between -9223372036854775808 and 18446744073709551615.",
          expr.location,
          INTEGER_LITERAL_OVERFLOW_CODE,
        );
      }
      if (val >= -2147483648n && val <= 2147483647n) {
        name = "int";
      } else if (val <= 9223372036854775807n) {
        name = "long";
      } else {
        name = "u64";
      }
    }
  } else if (expr.type === "string") {
    name = "string";
  } else if (expr.type === "bool") {
    name = "bool";
  } else if (expr.type === "char") {
    name = "char";
  } else if (expr.type === "nullptr") {
    name = "nullptr";
  } else if (expr.type === "null") {
    name = "null";
  }

  return {
    kind: "BasicType",
    name,
    genericArgs: [],
    pointerDepth: 0,
    arrayDimensions: [],
    location: expr.location,
  };
}

export function checkInterpolatedString(
  this: CheckerContext,
  expr: AST.InterpolatedStringExpr,
): AST.TypeNode {
  const ownedParts = new Set<AST.Expression>();
  // Desugar to String concatenation: String.new("") + part1 + part2 ...

  // Initial: String.new("")
  let currentExpr: AST.Expression = {
    kind: "Call",
    callee: {
      kind: "Member",
      object: { kind: "Identifier", name: "String", location: expr.location },
      property: "new",
      location: expr.location,
    },
    args: [
      {
        kind: "Literal",
        value: "",
        raw: '""',
        type: "string",
        location: expr.location,
      },
    ],
    genericArgs: [],
    location: expr.location,
  };

  for (const part of expr.parts) {
    if (!part) {
      continue;
    }
    let rhs: AST.Expression;

    if (part.kind === "Literal" && part.type === "string") {
      rhs = part;
    } else {
      // Check if the expression is already a string
      // We need to check the type of the expression, but checkExpression might have side effects or report errors
      // if we call it multiple times. However, we need the type to decide how to wrap it.
      // The issue is that `checkExpression` is called inside the loop, and then again when checking `currentExpr`.
      // But `currentExpr` is constructed using `part` which is AST node.
      // If we modify `part` or wrap it, we should use the wrapped version.

      // Let's try to determine type without full check if possible, or just rely on checkExpression result.
      // The error "No compatible instance method 'toString' found on type '*i8'" suggests that
      // for `string` (which is `*i8`), it tries to call `.toString()` because `partType.name` check failed or something.

      // Wait, `string` type name is "string" (lowercase).
      // In BPL `string` is alias for `*char` (or `*i8`).

      const partType = this.checkExpression(part);

      // Check for "string" (primitive string)
      // Note: In BPL, 'string' is often an alias for '*char' or '*i8'
      // We need to check if it's a pointer to char/i8 or explicitly named "string"
      const isPrimitiveString =
        (partType &&
          partType.kind === "BasicType" &&
          partType.name === "string") ||
        (partType &&
          partType.kind === "BasicType" &&
          (partType.name === "char" || partType.name === "i8") &&
          partType.pointerDepth === 1);

      if (isPrimitiveString) {
        // It is a primitive string, wrap in String.new()
        rhs = {
          kind: "Call",
          callee: {
            kind: "Member",
            object: {
              kind: "Identifier",
              name: "String",
              location: part.location,
            },
            property: "new",
            location: part.location,
          },
          args: [part],
          genericArgs: [],
          location: part.location,
        };
      }
      // Check for "String" (std.String struct)
      else if (
        partType &&
        partType.kind === "BasicType" &&
        partType.name === "String"
      ) {
        rhs = part;
      }
      // Check for pointers (e.g. *int)
      else if (
        partType &&
        partType.kind === "BasicType" &&
        partType.pointerDepth > 0
      ) {
        // For pointers, we always print the address unless it's a primitive string (handled above).
        // We cast the pointer to 'long' and call String.fromAddress(long).

        rhs = {
          kind: "Call",
          callee: {
            kind: "Member",
            object: {
              kind: "Identifier",
              name: "String",
              location: part.location,
            },
            property: "fromAddress",
            location: part.location,
          },
          args: [
            {
              kind: "Cast",
              expression: part,
              targetType: {
                kind: "BasicType",
                name: "long",
                pointerDepth: 0,
                genericArgs: [],
                arrayDimensions: [],
                location: part.location,
              },
              location: part.location,
            },
          ],
          genericArgs: [],
          location: part.location,
        };
      }

      // Check for Array Literals or Arrays
      else if (
        partType &&
        partType.kind === "BasicType" &&
        partType.arrayDimensions.length > 0
      ) {
        // Arrays and pointers don't automatically have a toString method.
        // We check if one exists (e.g. for Array<T> struct), otherwise we disallow it.
        // Implementing generic array printing here would be complex.

        // Let's check for `toString` method.
        const hasToString =
          partType.kind === "BasicType" &&
          this.resolveMemberWithContext(partType, "toString");

        if (hasToString) {
          rhs = {
            kind: "Call",
            callee: {
              kind: "Member",
              object: part,
              property: "toString",
              location: part.location,
            },
            args: [],
            genericArgs: [],
            location: part.location,
          };
        } else {
          // No toString method found.
          // For arrays without toString, we will report an error.
          // This fulfills "rule it that it's not allowed".
          throw new CompilerError(
            `Array type '${this.formatDiagnosticType(partType)}' cannot be interpolated directly. Please implement a 'toString' method or convert it to a string manually.`,
            "Array interpolation requires a 'toString' method.",
            part.location,
          );
        }
      }
      // Check for other types that might need toString()
      else {
        // Call .toString() on the expression
        rhs = {
          kind: "Call",
          callee: {
            kind: "Member",
            object: part,
            property: "toString",
            location: part.location,
          },
          args: [],
          genericArgs: [],
          location: part.location,
        };
      }
    }

    let sourcePart = part;
    while (sourcePart.kind === "Group") sourcePart = sourcePart.expression;
    if (rhs !== part || sourcePart.kind === "InterpolatedString")
      ownedParts.add(rhs);

    // currentExpr = currentExpr + rhs
    currentExpr = {
      kind: "Binary",
      left: currentExpr,
      operator: {
        type: TokenType.Plus,
        lexeme: "+",
        literal: "+",
        line: 0,
        column: 0,
        file: expr.location.file,
      },
      right: rhs,
      location: expr.location,
    };
  }

  expr.desugared = currentExpr;

  // Check the desugared expression
  // This will resolve types, operators, and ensure String is available
  const type = this.checkExpression(currentExpr);

  if (!type) {
    // Should not happen if String is available
    return {
      kind: "BasicType",
      name: "string",
      genericArgs: [],
      pointerDepth: 0,
      arrayDimensions: [],
      location: expr.location,
    };
  }

  expr.desugared = lowerStringInterpolation(this, currentExpr, ownedParts);
  return this.checkExpression(expr.desugared) ?? type;
}

/**
 * Check an identifier expression
 */
export function checkIdentifier(
  this: CheckerContext,
  expr: AST.IdentifierExpr,
): AST.TypeNode | undefined {
  let symbol = this.currentScope.resolve(expr.name);
  // An overloaded name used as a value means the overload whose signature
  // the destination declares (R-FN-6).
  const wanted = this.functionValueTargets.get(expr);
  if (symbol?.kind === "Function" && symbol.overloads?.length && wanted) {
    const chosen = [symbol, ...symbol.overloads].find((candidate) => {
      if (candidate.type?.kind !== "FunctionType") return false;
      const type = this.resolveType(candidate.type, false) as
        AST.FunctionTypeNode | undefined;
      return (
        type?.kind === "FunctionType" &&
        type.paramTypes.length === wanted.paramTypes.length &&
        type.paramTypes.every((param, index) =>
          this.areTypesExactMatch(param, wanted.paramTypes[index]!),
        ) &&
        this.areTypesExactMatch(type.returnType, wanted.returnType)
      );
    });
    if (chosen) symbol = chosen;
  }
  const genericDeclaration =
    symbol?.kind === "Function" && symbol.declaration?.kind === "FunctionDecl"
      ? (symbol.declaration as AST.FunctionDecl)
      : undefined;
  if (
    genericDeclaration?.genericParams?.length &&
    !this.instantiatedGenericReferences.has(expr)
  ) {
    // Nothing would instantiate it, so there is no function to point at.
    throw new CompilerError(
      `Generic function '${expr.name}' needs type arguments to be used as a value`,
      `Instantiate it explicitly, for example '${expr.name}<${genericDeclaration.genericParams
        .map(() => "int")
        .join(", ")}>'.`,
      expr.location,
      GENERIC_ARITY_MISMATCH_CODE,
    );
  }
  if (!symbol) {
    if (this.shouldSuppressUndefinedIdentifier(expr.name, expr.location)) {
      return undefined;
    }

    const similar = this.currentScope.findSimilar(expr.name);
    const hint = similar
      ? `Did you mean '${similar}'?`
      : "Ensure the variable or function is declared before use.";
    throw new CompilerError(
      `Undefined symbol '${expr.name}'`,
      hint,
      expr.location,
      SYMBOL_NOT_FOUND_CODE,
    );
  }

  if (symbol.declaration) {
    expr.resolvedDeclaration = symbol.declaration as any;
  }

  if (symbol.kind === "Module") {
    return {
      kind: "ModuleType",
      name: expr.name,
      moduleScope: symbol.moduleScope,
      location: expr.location,
    } as any;
  }
  if (symbol.kind === "Struct") {
    return {
      kind: "MetaType",
      type: {
        kind: "BasicType",
        name: expr.name,
        genericArgs: [],
        pointerDepth: 0,
        arrayDimensions: [],
        location: expr.location,
      },
      location: expr.location,
    } as any;
  }
  if (symbol.kind === "TypeAlias") {
    // An alias is interchangeable with its type (R-DECL-4): a non-generic
    // alias of a struct or enum reaches the aliased type's static members
    // and variants (BUG-857).
    const aliasDecl = symbol.declaration as AST.TypeAliasDecl | undefined;
    if (
      aliasDecl?.kind === "TypeAlias" &&
      aliasDecl.type !== undefined &&
      (aliasDecl.genericParams?.length ?? 0) === 0
    ) {
      const resolved = this.resolveType(aliasDecl.type, false);
      if (
        resolved.kind === "BasicType" &&
        resolved.pointerDepth === 0 &&
        resolved.arrayDimensions.length === 0
      ) {
        const target =
          resolved.resolvedDeclaration ??
          (symbol.moduleScope ?? this.currentScope).resolve(resolved.name)
            ?.declaration;
        if (
          target &&
          (target.kind === "StructDecl" || target.kind === "EnumDecl")
        ) {
          return {
            kind: "MetaType",
            type: { ...resolved, resolvedDeclaration: target },
            location: expr.location,
          } as any;
        }
      }
    }
  }
  if (symbol.kind === "Enum" || symbol.kind === "TypeAlias") {
    return {
      kind: "MetaType",
      type: {
        kind: "BasicType",
        name: expr.name,
        genericArgs: [],
        pointerDepth: 0,
        arrayDimensions: [],
        location: expr.location,
      },
      location: expr.location,
    } as any;
  }

  if (symbol.type) {
    const type = this.resolveType(symbol.type, false);
    if (symbol.isConst && type.kind === "BasicType") {
      const constType = { ...type, isConst: true };
      expr.resolvedType = constType;
      return constType;
    }
    expr.resolvedType = type;
    return type;
  }

  typeCheckerLog.debug(`Symbol '${expr.name}' has no type!`, {
    kind: symbol.kind,
  });
  return symbol.type;
}

/**
 * Check a binary expression
 */
export function checkBinary(
  this: CheckerContext,
  expr: AST.BinaryExpr,
): AST.TypeNode | undefined {
  const leftType = this.checkExpression(expr.left);
  const rightType = this.checkExpression(expr.right);

  if (!leftType || !rightType) return undefined;

  const op = expr.operator.type;

  // Skip operator overloads for ALL pointer comparisons (use direct pointer identity comparison)
  // When comparing pointers, we always want pointer identity, not dereferenced value equality
  // Users should dereference explicitly if they want value comparison: *ptr1 == *ptr2
  const isPointerComparison =
    (op === TokenType.EqualEqual || op === TokenType.BangEqual) &&
    (isPointerType(leftType) || isNullptrType(leftType)) &&
    (isPointerType(rightType) || isNullptrType(rightType));

  // Try operator overload first (for user-defined types), but not for pointer comparisons
  const methodName = OPERATOR_METHOD_MAP[expr.operator.lexeme];
  const rejections: OperatorOverloadRejections = {};
  if (methodName && !isPointerComparison) {
    let method = canHaveOperatorOverload(leftType)
      ? this.findOperatorOverload(leftType, methodName, [rightType], rejections)
      : undefined;
    let swapOperands = false;
    let negateResult = false;
    let targetType = leftType;

    // Synthesis logic for missing operators
    if (!method) {
      if (op === TokenType.BangEqual && canHaveOperatorOverload(leftType)) {
        // != -> !(__eq__)
        method = this.findOperatorOverload(
          leftType,
          "__eq__",
          [rightType],
          rejections,
        );
        if (method) negateResult = true;
      } else if (
        op === TokenType.Greater &&
        canHaveOperatorOverload(rightType)
      ) {
        // > -> < (swapped)
        method = this.findOperatorOverload(
          rightType,
          "__lt__",
          [leftType],
          rejections,
        );
        if (method) {
          swapOperands = true;
          targetType = rightType;
        }
      }
    }

    if (method) {
      // Build type substitution map for return type resolution (for generics)
      const typeSubstitutionMap = new Map<string, AST.TypeNode>();
      if (
        targetType.kind === "BasicType" &&
        targetType.genericArgs.length > 0
      ) {
        // Locals and earlier operator results may carry only the name, so
        // fall back to scope lookup; otherwise the result keeps unbound
        // parameters (`*Stack<T>`) and a chained operator fails (BUG-464).
        const decl =
          targetType.resolvedDeclaration ??
          (this.currentScope.resolve(targetType.name)?.declaration as
            typeof targetType.resolvedDeclaration | undefined);
        if (
          decl &&
          (decl.kind === "StructDecl" ||
            decl.kind === "EnumDecl" ||
            decl.kind === "SpecDecl" ||
            decl.kind === "TypeAlias") &&
          decl.genericParams &&
          decl.genericParams.length > 0
        ) {
          for (let i = 0; i < decl.genericParams.length; i++) {
            typeSubstitutionMap.set(
              decl.genericParams[i]!.name,
              targetType.genericArgs[i]!,
            );
          }
        }
      }

      rejectOperatorOwningCopies(
        this,
        method,
        typeSubstitutionMap,
        swapOperands ? [expr.right, expr.left] : [expr.left, expr.right],
      );

      // Found operator overload! Annotate the node
      expr.operatorOverload = {
        methodName: method.name,
        targetType,
        methodDeclaration: method,
        swapOperands,
        negateResult,
      };

      // Return the method's return type with generic substitution if needed
      return typeSubstitutionMap.size > 0
        ? this.substituteType(method.returnType, typeSubstitutionMap)
        : method.returnType;
    }
  }

  // Pointer arithmetic: pointer +/- integer. A fixed array decays to a
  // pointer only into a `*T` destination (R-CONV-4), so `arr + 1` is not
  // pointer arithmetic; `&arr[1]` is.
  if (
    leftType.kind === "BasicType" &&
    leftType.pointerDepth > 0 &&
    (op === TokenType.Plus || op === TokenType.Minus)
  ) {
    // BUG-127: Check for void pointer arithmetic
    if (leftType.name === "void" && leftType.pointerDepth > 0) {
      throw new CompilerError(
        "Cannot perform pointer arithmetic on void pointer",
        "Void pointers have no size, so pointer arithmetic is undefined. Cast to a sized pointer type first (e.g., *u8).",
        expr.location,
        POINTER_ARITHMETIC_VOID_CODE,
      );
    }

    if (rightType.kind === "BasicType" && TypeUtils.isIntegerType(rightType)) {
      // pointer + int = pointer
      return leftType;
    }
    // pointer - pointer = int (for same pointer type)
    if (
      op === TokenType.Minus &&
      rightType.kind === "BasicType" &&
      rightType.pointerDepth > 0
    ) {
      if (!this.areTypesCompatible(leftType, rightType)) {
        throw new CompilerError(
          `Cannot compare pointer difference between ${this.formatDiagnosticType(
            leftType,
          )} and ${this.formatDiagnosticType(rightType)}`,
          "Pointer subtraction requires compatible pointee types.",
          expr.location,
          POINTER_DIFFERENCE_TYPE_MISMATCH_CODE,
        );
      }

      return {
        kind: "BasicType",
        name: "i64",
        genericArgs: [],
        pointerDepth: 0,
        arrayDimensions: [],
        location: expr.location,
      };
    }
  }

  // A rejected overload must not suppress valid built-in pointer arithmetic.
  rejectConstantOperatorAddress(rejections, expr.location);

  // String concatenation
  const isLeftString =
    leftType.kind === "BasicType" &&
    (leftType.name === "string" ||
      ((leftType.name === "char" ||
        leftType.name === "i8" ||
        leftType.name === "u8") &&
        leftType.pointerDepth === 1));
  const isRightString =
    rightType.kind === "BasicType" &&
    (rightType.name === "string" ||
      ((rightType.name === "char" ||
        rightType.name === "i8" ||
        rightType.name === "u8") &&
        rightType.pointerDepth === 1));

  if (isLeftString && isRightString && op === TokenType.Plus) {
    throw new CompilerError(
      "String concatenation with '+' is not supported.",
      "Use 'string_concat(a, b)' or similar helper functions.",
      expr.location,
      STRING_CONCAT_UNSUPPORTED_CODE,
    );
  }

  // Boolean operators
  if (op === TokenType.AndAnd || op === TokenType.OrOr) {
    if (!isBoolType(leftType) || !isBoolType(rightType)) {
      throw new CompilerError(
        `Logical operators require boolean operands, got ${this.formatDiagnosticType(
          leftType,
        )} and ${this.formatDiagnosticType(rightType)}`,
        "Ensure both operands are boolean expressions.",
        expr.location,
        LOGICAL_OPERAND_TYPE_MISMATCH_CODE,
      );
    }
    return leftType;
  }

  // Comparison operators
  if (TypeUtils.isComparisonOperator(op)) {
    // Allow comparison between compatible types
    if (!this.areTypesCompatible(leftType, rightType)) {
      throw new CompilerError(
        `Cannot compare ${this.formatDiagnosticType(leftType)} and ${this.formatDiagnosticType(rightType)}`,
        "Operands must be of compatible types.",
        expr.location,
        COMPARISON_TYPE_MISMATCH_CODE,
      );
    }
    if (op !== TokenType.EqualEqual && op !== TokenType.BangEqual) {
      for (const operand of [leftType, rightType]) {
        const symbol =
          operand.kind === "BasicType"
            ? this.currentScope.resolve(operand.name)
            : undefined;
        if (
          operand.kind !== "BasicType" ||
          operand.arrayDimensions.length > 0 ||
          (operand.pointerDepth === 0 &&
            (symbol?.kind === "Struct" || symbol?.kind === "Enum"))
        ) {
          throw new CompilerError(
            `Cannot order values of type ${this.formatDiagnosticType(operand)}`,
            "Ordering works on numbers and pointers; a struct can declare '__lt__' and the other comparison methods.",
            expr.location,
            COMPARISON_TYPE_MISMATCH_CODE,
          );
        }
      }
    }
    return {
      kind: "BasicType",
      name: "bool",
      genericArgs: [],
      pointerDepth: 0,
      arrayDimensions: [],
      location: expr.location,
    };
  }

  // Bitwise operators on integers
  if (
    op === TokenType.Ampersand ||
    op === TokenType.Pipe ||
    op === TokenType.Caret ||
    op === TokenType.LessLess ||
    op === TokenType.GreaterGreater
  ) {
    if (
      !TypeUtils.isIntegerType(leftType) ||
      !TypeUtils.isIntegerType(rightType)
    ) {
      throw new CompilerError(
        `Bitwise operators require integer operands, got ${this.formatDiagnosticType(
          leftType,
        )} and ${this.formatDiagnosticType(rightType)}`,
        "Ensure both operands are integers.",
        expr.location,
        BITWISE_OPERAND_TYPE_MISMATCH_CODE,
      );
    }
    if (op === TokenType.LessLess || op === TokenType.GreaterGreater) {
      const shiftCount = this.getIntegerConstantValue(expr.right);
      if (shiftCount !== undefined) {
        if (shiftCount < 0n) {
          throw new CompilerError(
            "Negative shift count",
            "Shift counts must be zero or greater.",
            expr.right.location,
            SHIFT_COUNT_INVALID_CODE,
          );
        }

        const bitWidth =
          leftType.kind === "BasicType"
            ? TypeUtils.getIntegerBits(leftType.name)
            : 0;
        if (bitWidth > 0 && shiftCount >= BigInt(bitWidth)) {
          throw new CompilerError(
            `Shift count ${shiftCount.toString()} is out of range for ${bitWidth}-bit ${this.formatDiagnosticType(
              leftType,
            )}`,
            "Use a shift count smaller than the width of the left operand.",
            expr.right.location,
            SHIFT_COUNT_INVALID_CODE,
          );
        }
      }
    }
    return leftType;
  }

  // Modulo operator
  if (op === TokenType.Percent) {
    if (
      !TypeUtils.isIntegerType(leftType) ||
      !TypeUtils.isIntegerType(rightType)
    ) {
      throw new CompilerError(
        `Modulo operator requires integer operands, got ${this.formatDiagnosticType(
          leftType,
        )} and ${this.formatDiagnosticType(rightType)}`,
        "Ensure both operands are integers.",
        expr.location,
        MODULO_OPERAND_TYPE_MISMATCH_CODE,
      );
    }

    const rightVal = this.getIntegerConstantValue(expr.right);
    if (rightVal === 0n) {
      throw new CompilerError(
        "Division by zero",
        "The divisor in a modulo operation cannot be zero.",
        expr.right.location,
        DIVISION_BY_ZERO_CODE,
      );
    }
  }

  // Arithmetic operators
  if (!this.areTypesCompatible(leftType, rightType)) {
    throw new CompilerError(
      `Type mismatch: ${this.formatDiagnosticType(leftType)} and ${this.formatDiagnosticType(rightType)}`,
      "Ensure operands have compatible types.",
      expr.location,
      BINARY_OPERAND_TYPE_MISMATCH_CODE,
    );
  }

  // Ensure arithmetic operators are only applied to numeric types (unless overloaded)
  if (
    op === TokenType.Plus ||
    op === TokenType.Minus ||
    op === TokenType.Star ||
    op === TokenType.Slash
  ) {
    if (
      !isArithmeticOperandType(this, leftType) ||
      !isArithmeticOperandType(this, rightType)
    ) {
      throw new CompilerError(
        `Operator '${expr.operator.lexeme}' cannot be applied to types '${this.formatDiagnosticType(
          leftType,
        )}' and '${this.formatDiagnosticType(rightType)}'`,
        "Arithmetic operators require numeric types.",
        expr.location,
        ARITHMETIC_OPERAND_TYPE_MISMATCH_CODE,
      );
    }

    // Check for division by zero
    if (op === TokenType.Slash) {
      const rightVal = this.getIntegerConstantValue(expr.right);
      if (rightVal === 0n) {
        throw new CompilerError(
          "Division by zero",
          "The divisor in a division operation cannot be zero.",
          expr.right.location,
          DIVISION_BY_ZERO_CODE,
        );
      }
    }
  }

  return leftType;
}

/**
 * Check a unary expression
 */
export function checkUnary(
  this: CheckerContext,
  expr: AST.UnaryExpr,
): AST.TypeNode | undefined {
  const operandType = this.checkExpression(expr.operand);
  if (!operandType) return undefined;

  const op = expr.operator.type;

  // Try operator overload for user-defined types
  let lookupKey = expr.operator.lexeme;
  // Special handling for unary operators that share lexeme with binary operators or are defined with prefix in map
  if (["-", "+", "~"].includes(lookupKey)) {
    lookupKey = "unary" + lookupKey;
  }
  const methodName = OPERATOR_METHOD_MAP[lookupKey];
  if (methodName && canHaveOperatorOverload(operandType)) {
    const rejections: OperatorOverloadRejections = {};
    const method = this.findOperatorOverload(
      operandType,
      methodName,
      [],
      rejections,
    );
    if (!method) rejectConstantOperatorAddress(rejections, expr.location);

    if (method) {
      // Build type substitution map for return type resolution (for generics)
      const typeSubstitutionMap = new Map<string, AST.TypeNode>();
      if (
        operandType.kind === "BasicType" &&
        operandType.genericArgs.length > 0
      ) {
        const decl = operandType.resolvedDeclaration;
        if (
          decl &&
          (decl.kind === "StructDecl" ||
            decl.kind === "EnumDecl" ||
            decl.kind === "SpecDecl" ||
            decl.kind === "TypeAlias") &&
          decl.genericParams &&
          decl.genericParams.length > 0
        ) {
          for (let i = 0; i < decl.genericParams.length; i++) {
            typeSubstitutionMap.set(
              decl.genericParams[i]!.name,
              operandType.genericArgs[i]!,
            );
          }
        }
      }

      rejectOperatorOwningCopies(this, method, typeSubstitutionMap, [
        expr.operand,
      ]);

      // Found operator overload! Annotate the node
      expr.operatorOverload = {
        methodName,
        targetType: operandType,
        methodDeclaration: method,
      };

      return typeSubstitutionMap.size > 0
        ? this.substituteType(method.returnType, typeSubstitutionMap)
        : method.returnType;
    }
  }

  // Address-of operator (&)
  if (op === TokenType.Ampersand) {
    if (
      isTemporaryArrayElement(expr.operand, (type) => this.resolveType(type))
    ) {
      throw new CompilerError(
        "Cannot take the address of an element of a temporary array",
        "Store the array in a local variable before taking an element address.",
        expr.location,
        ADDRESS_OF_TARGET_INVALID_CODE,
      );
    }
    if (!isAddressableOperand(expr.operand)) {
      throw new CompilerError(
        "Cannot take the address of a temporary value",
        "Address-of requires a variable, field, element, or dereferenced pointer; store the value in a local first.",
        expr.location,
        ADDRESS_OF_TARGET_INVALID_CODE,
      );
    }
    if (operandType.kind === "BasicType") {
      if (operandType.isConst) {
        throw new CompilerError(
          "Cannot take address of constant expression.",
          "BPL does not support pointers to constants yet. Taking the address would allow modification of the constant.",
          expr.location,
          ADDRESS_OF_CONSTANT_CODE,
        );
      }

      if (!operandType)
        typeCheckerLog.debug("operandType is undefined in Ampersand check");

      const result: AST.BasicTypeNode = {
        ...operandType,
        pointerDepth: operandType.pointerDepth + 1,
      };
      if (operandType.arrayDimensions.length > 0) {
        result.isPointerToArray = true;
      }

      // Attach resolvedDeclaration if operand is a variable/parameter
      // This helps TypeGenerator reconstruct complex types like pointer-to-array
      if (expr.operand.kind === "Identifier") {
        const id = expr.operand as AST.IdentifierExpr;
        if (
          id.resolvedDeclaration &&
          (id.resolvedDeclaration.kind === "VariableDecl" ||
            id.resolvedDeclaration.kind === "Parameter")
        ) {
          result.variableDeclaration = id.resolvedDeclaration as
            AST.VariableDecl | AST.Parameter;
        }
      }

      return result;
    }

    throw new CompilerError(
      `Cannot take address of ${this.formatDiagnosticType(operandType)}`,
      "Address-of requires an lvalue.",
      expr.location,
      ADDRESS_OF_TARGET_INVALID_CODE,
    );
  }

  // Dereference operator (*)
  if (op === TokenType.Star) {
    if (operandType.kind === "BasicType") {
      if (operandType.pointerDepth > 0) {
        if (!operandType)
          typeCheckerLog.debug("operandType is undefined in Star check 1");
        return {
          ...operandType,
          pointerDepth: operandType.pointerDepth - 1,
        };
      }
    }

    throw new CompilerError(
      `Cannot dereference non-pointer type ${this.formatDiagnosticType(operandType)}`,
      "Dereference requires a pointer type.",
      expr.location,
      DEREFERENCE_TARGET_INVALID_CODE,
    );
  }

  // Logical not (!)
  if (op === TokenType.Bang) {
    if (!this.isBoolType(operandType)) {
      throw new CompilerError(
        `Logical not requires boolean operand, got ${this.formatDiagnosticType(operandType)}`,
        "Ensure the operand is a boolean expression.",
        expr.location,
        LOGICAL_NOT_OPERAND_TYPE_MISMATCH_CODE,
      );
    }
    return operandType;
  }

  // Bitwise not (~)
  if (op === TokenType.Tilde) {
    if (!TypeUtils.isIntegerType(operandType)) {
      throw new CompilerError(
        `Bitwise not requires integer operand, got ${this.formatDiagnosticType(operandType)}`,
        "Ensure the operand is an integer.",
        expr.location,
        BITWISE_NOT_OPERAND_TYPE_MISMATCH_CODE,
      );
    }
    return operandType;
  }

  // Numeric negation (-)
  if (op === TokenType.Minus) {
    if (
      operandType.kind !== "BasicType" ||
      (!TypeUtils.isNumericType(operandType) &&
        operandType.name !== "float" &&
        operandType.name !== "double")
    ) {
      throw new CompilerError(
        `Unary operator '-' cannot be applied to type '${this.formatDiagnosticType(operandType)}'`,
        "Negation requires a numeric type.",
        expr.location,
        UNARY_NEGATION_OPERAND_TYPE_MISMATCH_CODE,
      );
    }
    // The magnitude of LONG_MIN needs unsigned storage on its own, but the
    // directly negated literal is the signed minimum, including grouped forms.
    let literal = expr.operand;
    while (literal.kind === "Group") literal = literal.expression;
    if (
      operandType.name === "u64" &&
      literal.kind === "Literal" &&
      literal.type === "number" &&
      BigInt(literal.raw.replace(/_/g, "")) === 9223372036854775808n
    ) {
      return { ...operandType, name: "long" };
    }
    return operandType;
  }

  // Increment/decrement (prefix and postfix ++/--)
  if (op === TokenType.PlusPlus || op === TokenType.MinusMinus) {
    let operand = expr.operand;
    while (operand.kind === "Group") {
      operand = (operand as AST.GroupExpr).expression;
    }
    const isLvalue =
      operand.kind === "Identifier" ||
      operand.kind === "Member" ||
      operand.kind === "Index" ||
      (operand.kind === "Unary" &&
        (operand as AST.UnaryExpr).operator.type === TokenType.Star);
    if (!isLvalue) {
      throw new CompilerError(
        `Operator '${expr.operator.lexeme}' requires an assignable operand`,
        "Increment and decrement apply to a variable, member, array element, or pointer dereference.",
        operand.location,
        ASSIGNMENT_TARGET_INVALID_CODE,
      );
    }
    if (operand.kind === "Index" && operand.operatorOverload) {
      throw new CompilerError(
        `Operator '${expr.operator.lexeme}' through overloaded indexing is not supported`,
        "Read the element, change it and assign it back with '[]='.",
        operand.location,
        ASSIGNMENT_TARGET_INVALID_CODE,
      );
    }
    if (!TypeUtils.isNumericType(operandType) || this.isBoolType(operandType)) {
      throw new CompilerError(
        `Operator '${expr.operator.lexeme}' cannot be applied to type '${this.formatDiagnosticType(operandType)}'`,
        "Increment and decrement require an integer or floating-point operand. Use explicit arithmetic for pointers.",
        expr.location,
        INCREMENT_OPERAND_TYPE_MISMATCH_CODE,
      );
    }
    this.checkIsMutable(operand);
    return operandType;
  }

  // Unary plus (+) - not supported, it's a no-op
  if (op === TokenType.Plus) {
    throw new CompilerError(
      "Unary plus operator '+' is not supported",
      "The unary plus operator is a no-op and has been intentionally excluded. Simply remove the '+' prefix.",
      expr.location,
      UNARY_PLUS_UNSUPPORTED_CODE,
    );
  }

  return operandType;
}

/**
 * Check an array literal expression
 */
export function checkArrayLiteral(
  this: CheckerContext,
  expr: AST.ArrayLiteralExpr,
): AST.TypeNode | undefined {
  if (expr.elements.length === 0) {
    throw new CompilerError(
      "Empty array literals are not supported",
      "Provide at least one element. Fixed arrays may also be declared without an initializer.",
      expr.location,
      ARRAY_LITERAL_TYPE_MISMATCH_CODE,
    );
  }

  // A literal declared as an array of spec pointers converts each element
  // (R-SPEC-4), so `[&circle, &square]` need not share one struct type.
  const specElement = this.specArrayLiteralTargets.get(expr);

  const firstType = this.checkExpression(expr.elements[0]!);
  this.rejectOwningCopy(
    expr.elements[0]!,
    firstType,
    "into an array element",
    expr.elements[0]!.location,
  );
  for (let i = 1; i < expr.elements.length; i++) {
    const elemType = this.checkExpression(expr.elements[i]!);
    this.rejectOwningCopy(
      expr.elements[i]!,
      elemType,
      "into an array element",
      expr.elements[i]!.location,
    );
    if (
      firstType &&
      elemType &&
      !this.areTypesCompatible(firstType, elemType) &&
      !(specElement && this.areTypesCompatible(specElement, elemType))
    ) {
      throw new CompilerError(
        `Array literal has inconsistent element types: ${this.formatDiagnosticType(
          firstType,
        )} vs ${this.formatDiagnosticType(elemType)}`,
        "All elements in an array literal must have the same type.",
        expr.elements[i]!.location,
        ARRAY_LITERAL_TYPE_MISMATCH_CODE,
      );
    }
  }

  if (
    specElement &&
    expr.elements.every(
      (element) =>
        element.resolvedType &&
        this.areTypesCompatible(specElement, element.resolvedType),
    )
  ) {
    return {
      ...specElement,
      arrayDimensions: [expr.elements.length, ...specElement.arrayDimensions],
    };
  }

  if (
    firstType &&
    (firstType.kind === "BasicType" ||
      firstType.kind === "FunctionType" ||
      firstType.kind === "LambdaType" ||
      firstType.kind === "TupleType")
  ) {
    return {
      ...firstType,
      // The literal owns an outer array; any pointer belongs to its elements.
      ...(firstType.kind === "BasicType" && firstType.isPointerToArray
        ? { isPointerToArray: false }
        : {}),
      arrayDimensions: [
        expr.elements.length,
        ...(firstType.arrayDimensions ?? []),
      ],
    };
  }
  return undefined;
}

/**
 * Check a struct literal expression
 */
export function checkStructLiteral(
  this: CheckerContext,
  expr: AST.StructLiteralExpr,
): AST.TypeNode | undefined {
  let symbol = this.currentScope.resolve(expr.structName);

  // Handle qualified names (e.g., "Lib.Point", "std.Array")
  if (!symbol && expr.structName.includes(".")) {
    const parts = expr.structName.split(".");
    let currentScope = this.currentScope;
    let currentSymbol: Symbol | undefined;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      currentSymbol = currentScope.resolve(part);
      if (!currentSymbol) {
        break;
      }

      if (i < parts.length - 1) {
        if (currentSymbol.moduleScope) {
          currentScope = currentSymbol.moduleScope;
        } else {
          currentSymbol = undefined;
          break;
        }
      }
    }
    symbol = currentSymbol;
  }

  // Special handling for 'Any' struct used in variadics
  if (!symbol && expr.structName === "Any") {
    if (this.modules) {
      for (const scope of this.modules.values()) {
        const s = scope.resolve("Any");
        if (s && s.kind === "Struct") {
          symbol = s;
          break;
        }
      }
    }
  }

  if (!symbol || symbol.kind !== "Struct") {
    throw new CompilerError(
      `Unknown struct '${expr.structName}'`,
      "Ensure the struct is defined.",
      expr.location,
      STRUCT_LITERAL_UNKNOWN_STRUCT_CODE,
    );
  }

  const decl = symbol.declaration as AST.StructDecl;

  // Handle generics
  let genericMap: Map<string, AST.TypeNode> | undefined;
  if (decl.genericParams.length > 0) {
    const providedArgs = expr.genericArgs || [];
    // If args are provided, check count
    if (providedArgs.length > 0) {
      if (providedArgs.length !== decl.genericParams.length) {
        throw new CompilerError(
          `Generic type '${expr.structName}' expects ${decl.genericParams.length} arguments, but got ${providedArgs.length}`,
          "Provide the correct number of generic arguments.",
          expr.location,
          GENERIC_ARITY_MISMATCH_CODE,
        );
      }
      genericMap = new Map<string, AST.TypeNode>();
      for (let i = 0; i < decl.genericParams.length; i++) {
        genericMap.set(decl.genericParams[i]!.name, providedArgs[i]!);
      }
    }
  }

  // Check for missing fields
  let providedFields: Set<string> | undefined;
  if (expr.fields.length > STRUCT_LITERAL_FIELD_SET_THRESHOLD) {
    providedFields = new Set<string>();
    for (const field of expr.fields) {
      providedFields.add(field.name);
    }
  }
  for (const member of decl.members) {
    if (member.kind === "StructField") {
      let hasField = providedFields?.has(member.name) ?? false;
      if (!providedFields) {
        for (const field of expr.fields) {
          if (field.name === member.name) {
            hasField = true;
            break;
          }
        }
      }
      if (!hasField) {
        throw new CompilerError(
          `Missing field '${member.name}' in struct literal for '${expr.structName}'`,
          `Field '${member.name}' is required.`,
          expr.location,
          STRUCT_LITERAL_FIELD_MISSING_CODE,
        );
      }
    }
  }

  const seenFields = new Set<string>();
  for (const field of expr.fields) {
    if (seenFields.has(field.name)) {
      throw new CompilerError(
        `Field '${field.name}' is set more than once`,
        "Give each field one value in a struct literal.",
        field.value.location,
        STRUCT_LITERAL_FIELD_DUPLICATE_CODE,
      );
    }
    seenFields.add(field.name);
    const memberResult = this.resolveStructField(decl, field.name);
    if (!memberResult) {
      throw new CompilerError(
        `Unknown field '${field.name}' in struct '${expr.structName}'`,
        "Check the struct definition for valid fields.",
        field.value.location,
        STRUCT_LITERAL_FIELD_UNKNOWN_CODE,
      );
    }

    const { type: memberType } = memberResult;

    if (memberType) this.noteValueTarget(field.value, memberType);
    const valueType = this.checkExpression(field.value);
    this.rejectOwningCopy(
      field.value,
      memberType ?? valueType,
      "into a struct field",
      field.value.location,
    );
    if (valueType) {
      let resolvedMemberType = this.resolveType(memberType);
      if (genericMap) {
        resolvedMemberType = this.substituteType(
          resolvedMemberType,
          genericMap,
        );
      }
      const resolvedValueType =
        this.contextualizeArrayLiteral(field.value, resolvedMemberType) ??
        this.resolveType(valueType);
      this.checkIntegerConstantRange(field.value, resolvedMemberType);

      if (!this.areTypesCompatible(resolvedMemberType, resolvedValueType)) {
        throw new CompilerError(
          `Type mismatch for field '${field.name}': expected ${this.formatDiagnosticType(
            memberType,
          )}, got ${this.formatDiagnosticType(valueType)}`,
          "Field value must match the declared type.",
          field.value.location,
          STRUCT_LITERAL_FIELD_TYPE_MISMATCH_CODE,
        );
      }
    }
  }

  return {
    kind: "BasicType",
    name: expr.structName,
    genericArgs: expr.genericArgs || [],
    pointerDepth: 0,
    arrayDimensions: [],
    location: expr.location,
  };
}

/**
 * Check a tuple literal expression
 */
export function checkTupleLiteral(
  this: CheckerContext,
  expr: AST.TupleLiteralExpr,
): AST.TypeNode {
  const types: AST.TypeNode[] = [];

  for (const elem of expr.elements) {
    const elemType = this.checkExpression(elem);
    this.rejectOwningCopy(
      elem,
      elemType,
      "into a tuple element",
      elem.location,
    );
    if (elemType) {
      types.push(elemType);
    } else {
      types.push(this.makeVoidType());
    }
  }

  return {
    kind: "TupleType",
    types,
    location: expr.location,
  };
}

/**
 * Check a ternary expression
 */
export function checkTernary(
  this: CheckerContext,
  expr: AST.TernaryExpr,
): AST.TypeNode | undefined {
  const condType = this.checkExpression(expr.condition);
  if (condType && !this.isBoolType(condType)) {
    throw new CompilerError(
      `Ternary condition must be boolean, got ${this.formatDiagnosticType(condType)}`,
      "Ensure the condition evaluates to a boolean.",
      expr.condition.location,
      CONDITION_TYPE_MISMATCH_CODE,
    );
  }

  const thenType = this.checkExpression(expr.trueExpr);
  const elseType = this.checkExpression(expr.falseExpr);

  // Like match arms, the branches join in one representation; codegen
  // converts each branch to it (BUG-425).
  const resultType =
    thenType && elseType
      ? this.unifyMatchResultTypes(
          thenType,
          elseType,
          [expr.trueExpr],
          [expr.falseExpr],
        )
      : thenType;
  if (thenType && elseType && !resultType) {
    throw new CompilerError(
      `Ternary branches must have compatible types: ${this.formatDiagnosticType(
        thenType,
      )} vs ${this.formatDiagnosticType(elseType)}`,
      "Both branches must return the same type.",
      expr.location,
      TERNARY_BRANCH_TYPE_MISMATCH_CODE,
    );
  }

  this.rejectOwningCopy(
    expr.trueExpr,
    thenType,
    "out of a conditional branch",
    expr.trueExpr.location,
  );
  this.rejectOwningCopy(
    expr.falseExpr,
    elseType,
    "out of a conditional branch",
    expr.falseExpr.location,
  );
  if (resultType) this.contextualizeArrayLiteral(expr, resultType);
  return resultType;
}

/**
 * Whether `&operand` names storage (BUG-432). Fields and elements are
 * addressable when reached through a pointer, slice or addressable object;
 * calls, literals, arithmetic, casts and overloaded `__get__` results are
 * temporaries.
 */
function isAddressableOperand(operand: AST.Expression): boolean {
  switch (operand.kind) {
    case "Group":
      return isAddressableOperand(operand.expression);
    case "Identifier":
      return true;
    case "Unary":
      return operand.operator.type === TokenType.Star;
    case "Member":
    case "Index": {
      if (operand.kind === "Index" && operand.operatorOverload) return false;
      const objectType = operand.object.resolvedType;
      if (
        objectType?.kind === "BasicType" &&
        (objectType.pointerDepth > 0 || objectType.arrayDimensions[0] === null)
      ) {
        return true;
      }
      return isAddressableOperand(operand.object);
    }
    default:
      return false;
  }
}

/** String aliases retain the direct spelling's integer conversion restriction. */
/**
 * `cast<bool>(n)` of an integer keeps only its low bit (R-CONV-10), so
 * `cast<bool>(2)` is false; that is rarely what a nonzero test means. Warn,
 * except for the literals 0 and 1, whose low bit is their value.
 */
function warnIntegerToBool(
  context: CheckerContext,
  expr: AST.CastExpr | AST.AsExpr,
  source: AST.TypeNode,
  target: AST.TypeNode,
): void {
  if (
    source.kind !== "BasicType" ||
    source.pointerDepth !== 0 ||
    source.arrayDimensions.length !== 0 ||
    !TypeUtils.isIntegerType(source) ||
    TypeUtils.isBoolType(source) ||
    !TypeUtils.isBoolType(target)
  )
    return;
  const value = expr.expression;
  if (
    value.kind === "Literal" &&
    (value as AST.LiteralExpr).type === "number" &&
    ["0", "1"].includes(String((value as AST.LiteralExpr).value))
  )
    return;
  context.addWarning(
    new CompilerError(
      `Converting ${context.formatDiagnosticType(source)} to bool keeps only its lowest bit`,
      "Compare with != 0 to test for a nonzero value, or with (value & 1) != 0 if the low bit is intended.",
      expr.location,
    ).setSeverity(DiagnosticSeverity.Warning),
  );
}

function rejectIntegerToString(
  context: CheckerContext,
  expr: AST.CastExpr | AST.AsExpr,
  source: AST.TypeNode,
  target: AST.TypeNode,
): void {
  if (
    source.kind !== "BasicType" ||
    source.pointerDepth !== 0 ||
    source.arrayDimensions.length !== 0 ||
    !TypeUtils.isIntegerType(source)
  )
    return;

  const declaredTarget = expr.kind === "Cast" ? expr.targetType : expr.type;
  let isString =
    declaredTarget.kind === "BasicType" &&
    declaredTarget.name === "string" &&
    declaredTarget.pointerDepth === 0 &&
    declaredTarget.arrayDimensions.length === 0;
  // Resolution records string's builtin alias separately from ordinary *char.
  if (
    target.kind === "BasicType" &&
    target.name === "i8" &&
    target.pointerDepth === 1 &&
    target.arrayDimensions.length === 0 &&
    !target.isPointerToArray
  ) {
    const seen = new Set<AST.TypeNode>();
    let current: AST.TypeNode | undefined = target;
    while (current?.kind === "BasicType" && !seen.has(current)) {
      if (current.aliasDeclaration?.name === "string") {
        isString = true;
        break;
      }
      seen.add(current);
      current = current.aliasTarget;
    }
  }
  if (isString) {
    throw new CompilerError(
      `Cannot cast integer type '${context.formatDiagnosticType(source)}' to 'string'`,
      "Casting integers to string is not allowed. Use .toString() or similar conversion methods.",
      expr.location,
      CAST_INTEGER_TO_STRING_CODE,
    );
  }
}

/** Both cast syntaxes must preserve constant array storage protections. */
function rejectConstantArrayView(
  context: CheckerContext,
  expr: AST.CastExpr | AST.AsExpr,
  source: AST.TypeNode,
  target: AST.TypeNode,
): void {
  const conversion = lowerImplicitConversion(target, source);
  if (
    isConstantArrayStorage(expr.expression, (type) =>
      context.resolveType(type),
    ) &&
    (conversion.kind === "array-to-pointer" ||
      conversion.kind === "array-to-slice")
  ) {
    throw new CompilerError(
      "Cannot cast a constant array to a mutable view",
      "BPL does not support views of constant elements. Copy the array to mutable storage first.",
      expr.location,
      CAST_INVALID_CODE,
    );
  }
}

/**
 * Check a cast expression
 */
/**
 * Code generation cannot drop a lambda's context, so `cast` and `as` from a
 * Lambda to a Func are rejected here, where `bpl check` sees them, at the
 * conversion's own location.
 */
function rejectLambdaToFunc(
  expr: AST.CastExpr | AST.AsExpr,
  resolved: AST.TypeNode | undefined,
  target: AST.TypeNode | undefined,
): void {
  if (resolved?.kind === "LambdaType" && target?.kind === "FunctionType") {
    throw new CompilerError(
      "Cannot cast Lambda to Func",
      "A lambda carries a context that a raw function pointer cannot hold. Keep the Lambda type, or cast a Func to a Lambda instead.",
      expr.location,
      CAST_INVALID_CODE,
    );
  }
}

export function checkCast(
  this: CheckerContext,
  expr: AST.CastExpr,
): AST.TypeNode {
  const exprType = this.checkExpression(expr.expression);

  if (exprType) {
    const resolved = this.resolveType(exprType);
    const target = this.resolveType(expr.targetType);

    rejectIntegerToString(this, expr, resolved, target);
    rejectConstantArrayView(this, expr, resolved, target);
    rejectLambdaToFunc(expr, resolved, target);
    warnIntegerToBool(this, expr, resolved, target);

    // Check if cast is allowed
    if (!this.isCastAllowed(resolved, target)) {
      throw new CompilerError(
        `Cannot cast ${this.formatDiagnosticType(resolved)} to ${this.formatDiagnosticType(target)}`,
        "This cast is not allowed.",
        expr.location,
        CAST_INVALID_CODE,
      );
    }
    this.rejectOwningCopy(
      expr.expression,
      target,
      "through a cast",
      expr.expression.location,
    );
  }

  // The resolved target: `cast<Byte>(x)` for `type Byte = u8` is a `u8`
  // operand for arithmetic and constant folding, as aliases are
  // interchangeable (R-DECL-4).
  return this.resolveType(expr.targetType) ?? expr.targetType;
}

/**
 * Check a sizeof expression
 */
/**
 * The type an expression spells when its root identifier names a type rather
 * than a value: `int[5]`, `*int`, `**Point[2]`.
 */
function sizeofExpressionAsType(
  checker: CheckerContext,
  expr: AST.Expression,
): AST.BasicTypeNode | undefined {
  const dimensions: number[] = [];
  let pointerDepth = 0;
  let current = expr;
  while (current.kind === "Unary" && current.operator.type === TokenType.Star) {
    pointerDepth++;
    current = current.operand;
  }
  while (current.kind === "Index") {
    const size = TypeUtils.getIntegerConstantValue(current.index);
    if (size === undefined || size <= 0n) return undefined;
    dimensions.unshift(Number(size));
    current = current.object;
  }
  if (current.kind !== "Identifier") return undefined;
  if (pointerDepth === 0 && dimensions.length === 0) return undefined;
  const symbol = checker.currentScope.resolve(current.name);
  const isType =
    symbol === undefined
      ? getPrimitiveType(current.name) !== undefined ||
        current.name === "string"
      : symbol.kind === "Struct" ||
        symbol.kind === "Enum" ||
        symbol.kind === "Spec" ||
        symbol.kind === "TypeAlias";
  if (!isType) return undefined;
  return {
    kind: "BasicType",
    name: current.name,
    genericArgs: [],
    pointerDepth,
    arrayDimensions: dimensions,
    location: expr.location,
  };
}

export function checkSizeof(
  this: CheckerContext,
  expr: AST.SizeofExpr,
): AST.TypeNode {
  let targetType: AST.TypeNode | undefined;
  const target = expr.target as AST.ASTNode;

  if (
    target.kind === "BasicType" ||
    target.kind === "TupleType" ||
    target.kind === "FunctionType" ||
    target.kind === "LambdaType" ||
    target.kind === "MetaType"
  ) {
    // Check if it's a BasicType that is actually a variable
    let isVariable = false;
    if (target.kind === "BasicType") {
      const basicTarget = target as AST.BasicTypeNode;
      const symbol = this.currentScope.resolve(basicTarget.name);
      if (
        symbol &&
        (symbol.kind === "Variable" || symbol.kind === "Parameter")
      ) {
        isVariable = true;
      }
    }

    if (isVariable && target.kind === "BasicType") {
      const basicTarget = target as AST.BasicTypeNode;
      // Treat as expression
      const idExpr: AST.IdentifierExpr = {
        kind: "Identifier",
        name: basicTarget.name,
        location: target.location,
      };
      expr.target = idExpr; // Update AST
      targetType = this.checkExpression(idExpr);
    } else {
      targetType = this.resolveType(target as AST.TypeNode);
    }
  } else {
    // `sizeof(int[5])` and `sizeof(*int)` parse as indexing and dereferencing
    // a value named `int`; when the name is a type, they are that type.
    const asType = sizeofExpressionAsType(this, target as AST.Expression);
    if (asType) {
      expr.target = asType;
      targetType = this.resolveType(asType);
    } else {
      targetType = this.checkExpression(target as AST.Expression);
    }
  }

  // `sizeof(void)` reaches here as the type name `void`.
  const sized =
    targetType?.kind === "MetaType"
      ? (targetType as AST.MetaType).type
      : targetType;
  if (
    sized &&
    sized.kind === "BasicType" &&
    sized.name === "void" &&
    sized.pointerDepth === 0
  ) {
    throw new CompilerError(
      "Cannot take size of void",
      "Void type has no size.",
      expr.location,
      SIZEOF_VOID_INVALID_CODE,
    );
  }

  return {
    kind: "BasicType",
    name: "i64",
    genericArgs: [],
    pointerDepth: 0,
    arrayDimensions: [],
    location: expr.location,
  };
}

/**
 * Check offsetof expression
 */
export function checkTypeOf(
  this: CheckerContext,
  expr: AST.TypeOfExpr,
): AST.TypeNode {
  const target = expr.target as AST.ASTNode;

  if (
    target.kind === "BasicType" ||
    target.kind === "TupleType" ||
    target.kind === "FunctionType" ||
    target.kind === "LambdaType" ||
    target.kind === "MetaType"
  ) {
    // Check if it's a BasicType that is actually a variable
    let isVariable = false;
    if (target.kind === "BasicType") {
      const basicTarget = target as AST.BasicTypeNode;
      const symbol = this.currentScope.resolve(basicTarget.name);
      if (
        symbol &&
        (symbol.kind === "Variable" || symbol.kind === "Parameter")
      ) {
        isVariable = true;
      }
    }

    if (isVariable && target.kind === "BasicType") {
      const basicTarget = target as AST.BasicTypeNode;
      // Treat as expression
      // Reconstitute identifier expression
      const idExpr: AST.IdentifierExpr = {
        kind: "Identifier",
        name: basicTarget.name,
        location: basicTarget.location,
      };
      const type = this.checkExpression(idExpr);
      if (!type) {
        throw new CompilerError(
          "Could not determine type for typeof",
          "Expression failed type check",
          expr.location,
        );
      }
      // targetType is the type of the expression
    } else {
      // It is a type
      this.resolveType(target as AST.TypeNode);
    }
  } else {
    // It is an expression
    const type = this.checkExpression(target as AST.Expression);
    if (!type) {
      throw new CompilerError(
        "Could not determine type for typeof",
        "Expression failed type check",
        expr.location,
      );
    }
  }

  // Return *TypeInfo
  return {
    kind: "BasicType",
    name: "TypeInfo",
    pointerDepth: 1,
    genericArgs: [],
    arrayDimensions: [],
    location: expr.location,
  };
}

export function checkOffsetOf(
  this: CheckerContext,
  expr: AST.OffsetOfExpr,
): AST.TypeNode {
  // offsetof(Type, member)
  const targetType = expr.targetType;

  // Resolve the type
  const resolvedType = this.resolveType(targetType);
  expr.targetType = resolvedType; // Update in place if needed, or just use strict check below

  // Must be a struct type
  if (resolvedType.kind !== "BasicType") {
    throw new CompilerError(
      "offsetof requires a struct type",
      `Got ${formatDiagnosticType(resolvedType)}`,
      expr.location,
    );
  }

  const basicType = resolvedType as AST.BasicTypeNode;
  const decl = basicType.resolvedDeclaration;

  if (!decl || decl.kind !== "StructDecl") {
    throw new CompilerError(
      "offsetof requires a struct type",
      `Got ${formatDiagnosticType(targetType)} which is not a struct`,
      expr.location,
    );
  }

  const structDecl = decl as AST.StructDecl;

  // Check if member exists
  const field = structDecl.members.find(
    (m) => m.kind === "StructField" && m.name === expr.member,
  );
  if (!field) {
    throw new CompilerError(
      `Field '${expr.member}' not found in struct '${structDecl.name}'`,
      `Available fields: ${structDecl.members
        .filter((m) => m.kind === "StructField")
        .map((f) => f.name)
        .join(", ")}`,
      expr.location,
    );
  }

  // Return i64 (size_t)
  return {
    kind: "BasicType",
    name: "i64",
    genericArgs: [],
    pointerDepth: 0,
    arrayDimensions: [],
    location: expr.location,
  };
}

/** A module-qualified type is distinct from an enum-and-variant path. */
function isQualifiedQueryType(
  context: CheckerContext,
  type: AST.BasicTypeNode,
): boolean {
  const parts = type.name.split(".");
  if (parts.length < 2) return false;
  let symbol = context.currentScope.resolve(parts[0]!);
  for (const part of parts.slice(1)) {
    symbol = symbol?.moduleScope?.getInCurrentScope(part);
    if (!symbol) return false;
  }
  return (
    symbol?.kind === "Struct" ||
    symbol?.kind === "Enum" ||
    symbol?.kind === "TypeAlias" ||
    symbol?.kind === "Spec"
  );
}

/** Reject invalid enum-variant targets before reaching code generation. */
function ensureEnumQueryVariant(
  declaration: AST.EnumDecl,
  variantName: string,
  expression: AST.TypeMatchExpr | AST.IsExpr,
): void {
  const target =
    expression.kind === "TypeMatch" ? expression.targetType : expression.type;
  if (
    target.kind === "BasicType" &&
    (target.genericArgs.length !== 0 ||
      target.pointerDepth !== 0 ||
      target.arrayDimensions.length !== 0)
  ) {
    throw new CompilerError(
      "Enum variant query targets do not support type modifiers.",
      "Use Enum.Variant without type arguments, pointer prefixes, or array suffixes. Generic enum arguments come from the queried value.",
      expression.location,
      TYPE_QUERY_TYPE_NOT_FOUND_CODE,
    );
  }
  if (!declaration.variants.some((variant) => variant.name === variantName)) {
    throw new CompilerError(
      `Cannot find variant '${variantName}' in enum '${declaration.sourceName ?? declaration.name}'`,
      `Available variants: ${declaration.variants.map((variant) => variant.name).join(", ")}`,
      expression.location,
      TYPE_QUERY_TYPE_NOT_FOUND_CODE,
    );
  }
}

/**
 * Check a type match expression (match<T>(value))
 */
export function checkTypeMatch(
  this: CheckerContext,
  expr: AST.TypeMatchExpr,
): AST.TypeNode {
  if ("kind" in expr.value && (expr.value.kind as string) !== "BasicType") {
    this.checkExpression(expr.value as AST.Expression);
  }

  const targetType = expr.targetType;
  const targetTypeName =
    targetType.kind === "BasicType" ? targetType.name : undefined;

  // Check if this is an enum variant pattern
  if (
    targetType.kind === "BasicType" &&
    isQualifiedQueryType(this, targetType)
  ) {
    this.ensureKnownType(targetType);
    expr.targetType = this.resolveType(targetType);
  } else if (targetTypeName?.includes(".")) {
    const parts = targetTypeName.split(".");
    const variantName = parts.pop()!;
    const enumPath = parts;

    let currentScope = this.currentScope;
    let symbol: Symbol | undefined;

    for (let i = 0; i < enumPath.length; i++) {
      let part = enumPath[i]!;
      const genericMatch = part.match(/^([^<]+)/);
      if (genericMatch) {
        part = genericMatch[1]!;
      }

      symbol = currentScope.resolve(part);
      if (!symbol) break;

      if (i < enumPath.length - 1) {
        if (symbol.moduleScope) {
          currentScope = symbol.moduleScope;
        } else {
          symbol = undefined;
          break;
        }
      }
    }

    if (!symbol || symbol.kind !== "Enum") {
      throw new CompilerError(
        `Cannot find enum '${enumPath.join(".")}'`,
        `The type '${enumPath.join(".")}' in match<${targetTypeName}> is not a defined enum.`,
        expr.location,
        TYPE_QUERY_ENUM_NOT_FOUND_CODE,
      );
    }

    ensureEnumQueryVariant(
      symbol.declaration as AST.EnumDecl,
      variantName,
      expr,
    );

    // Update targetType to use canonical enum name so codegen can find it
    (expr.targetType as AST.BasicTypeNode).name =
      `${symbol.name}.${variantName}`;
    (expr.targetType as AST.BasicTypeNode).resolvedDeclaration =
      symbol.declaration as AST.EnumDecl;
  } else if (targetTypeName !== undefined) {
    const isDefined =
      KNOWN_TYPES.includes(targetTypeName) ||
      this.currentScope.resolve(targetTypeName);

    if (!isDefined) {
      throw new CompilerError(
        `Unknown type '${targetTypeName}'`,
        `The type '${targetTypeName}' in match<${targetTypeName}> is not defined.`,
        expr.location,
        TYPE_QUERY_TYPE_NOT_FOUND_CODE,
      );
    }
    this.ensureKnownType(targetType);
    expr.targetType = this.resolveType(targetType);
  } else {
    this.ensureKnownType(targetType);
    expr.targetType = this.resolveType(targetType);
  }

  return {
    kind: "BasicType",
    name: "bool",
    genericArgs: [],
    pointerDepth: 0,
    arrayDimensions: [],
    location: expr.location,
  };
}

/**
 * Check an 'is' expression (expr is Type)
 */
export function checkIs(this: CheckerContext, expr: AST.IsExpr): AST.TypeNode {
  this.checkExpression(expr.expression);

  // If it's a BasicType, it might be an enum variant (e.g. Option.Some)
  if (expr.type.kind === "BasicType") {
    const targetType = expr.type as AST.BasicTypeNode;
    const targetTypeName = targetType.name;

    // Check if this is an enum variant pattern
    if (isQualifiedQueryType(this, targetType)) {
      this.ensureKnownType(targetType);
      expr.type = this.resolveType(targetType);
    } else if (targetTypeName.includes(".")) {
      const parts = targetTypeName.split(".");
      const variantName = parts.pop()!;
      const enumPath = parts;

      let currentScope = this.currentScope;
      let symbol: Symbol | undefined;

      for (let i = 0; i < enumPath.length; i++) {
        let part = enumPath[i]!;
        const genericMatch = part.match(/^([^<]+)/);
        if (genericMatch) {
          part = genericMatch[1]!;
        }

        symbol = currentScope.resolve(part);
        if (!symbol) break;

        if (i < enumPath.length - 1) {
          if (symbol.moduleScope) {
            currentScope = symbol.moduleScope;
          } else {
            symbol = undefined;
            break;
          }
        }
      }

      if (!symbol || symbol.kind !== "Enum") {
        throw new CompilerError(
          `Cannot find enum '${enumPath.join(".")}'`,
          `The type '${enumPath.join(".")}' in 'is' expression is not a defined enum.`,
          expr.location,
          TYPE_QUERY_ENUM_NOT_FOUND_CODE,
        );
      }

      ensureEnumQueryVariant(
        symbol.declaration as AST.EnumDecl,
        variantName,
        expr,
      );

      // Update targetType to use canonical enum name so codegen can find it
      (expr.type as AST.BasicTypeNode).name = `${symbol.name}.${variantName}`;
      (expr.type as AST.BasicTypeNode).resolvedDeclaration =
        symbol.declaration as AST.EnumDecl;
    } else {
      // Regular type check
      const resolved = this.resolveType(expr.type);
      if (
        resolved.kind === "BasicType" &&
        !KNOWN_TYPES.includes(resolved.name) &&
        !resolved.resolvedDeclaration
      ) {
        throw new CompilerError(
          `Unknown type: ${resolved.name}`,
          "Ensure the type is defined.",
          expr.location,
          TYPE_QUERY_TYPE_NOT_FOUND_CODE,
        );
      }
      this.ensureKnownType(expr.type);
      expr.type = resolved;
    }
  } else {
    this.ensureKnownType(expr.type);
    const resolved = this.resolveType(expr.type);
    if (
      resolved.kind === "BasicType" &&
      !KNOWN_TYPES.includes(resolved.name) &&
      !resolved.resolvedDeclaration
    ) {
      throw new CompilerError(
        `Unknown type: ${resolved.name}`,
        "Ensure the type is defined.",
        expr.location,
        TYPE_QUERY_TYPE_NOT_FOUND_CODE,
      );
    }
    expr.type = resolved;
  }

  return {
    kind: "BasicType",
    name: "bool",
    genericArgs: [],
    pointerDepth: 0,
    arrayDimensions: [],
    location: expr.location,
  };
}

/**
 * Check an 'as' expression (expr as Type)
 */
export function checkAs(this: CheckerContext, expr: AST.AsExpr): AST.TypeNode {
  const exprType = this.checkExpression(expr.expression);

  if (exprType) {
    const resolved = this.resolveType(exprType);
    const target = this.resolveType(expr.type);

    rejectIntegerToString(this, expr, resolved, target);
    rejectConstantArrayView(this, expr, resolved, target);
    rejectLambdaToFunc(expr, resolved, target);
    warnIntegerToBool(this, expr, resolved, target);

    // Check if cast is allowed
    if (!this.isCastAllowed(resolved, target)) {
      throw new CompilerError(
        `Cannot cast ${this.formatDiagnosticType(resolved)} to ${this.formatDiagnosticType(target)}`,
        "This cast is not allowed.",
        expr.location,
        CAST_INVALID_CODE,
      );
    }
    this.rejectOwningCopy(
      expr.expression,
      target,
      "through an 'as' conversion",
      expr.expression.location,
    );
    // Runtime downcast selection must see the checked target, including aliases.
    expr.type = target;
  }

  return expr.type;
}

/**
 * Check a match expression
 */
export function checkMatchExpr(
  this: CheckerContext,
  expr: AST.MatchExpr,
): AST.TypeNode {
  const previousScope = this.currentScope;
  try {
    return checkMatchExprBody.call(this, expr);
  } finally {
    this.currentScope = previousScope;
  }
}

function checkMatchExprBody(
  this: CheckerContext,
  expr: AST.MatchExpr,
): AST.TypeNode {
  const valueType = this.checkExpression(expr.value);
  if (!valueType) {
    throw new CompilerError(
      "Match value has no type",
      "Cannot match on values without a type.",
      expr.value.location,
    );
  }

  // We no longer restrict match to just BasicType (enums).
  // It can now match on Any, Generics, etc. via Type Matching.

  let enumDecl: AST.EnumDecl | undefined;

  // Try to resolve enum declaration if it's a BasicType
  if (valueType.kind === "BasicType") {
    if (valueType.resolvedDeclaration) {
      if (valueType.resolvedDeclaration.kind === "EnumDecl") {
        enumDecl = valueType.resolvedDeclaration as AST.EnumDecl;
      }
    } else {
      let symbol = this.currentScope.resolve(valueType.name);
      if (!symbol && valueType.name.includes(".")) {
        const parts = valueType.name.split(".");
        let current = this.currentScope.resolve(parts[0]!);
        for (let i = 1; i < parts.length; i++) {
          if (!current || !current.moduleScope) {
            current = undefined;
            break;
          }
          current = current.moduleScope.getInCurrentScope(parts[i]!);
        }
        symbol = current;
      }

      if (symbol && symbol.kind === "Enum") {
        enumDecl = symbol.declaration as AST.EnumDecl;
      }
    }
  }

  // If enumDecl is undefined, we treat it as a Type Match (or literal match)
  // checkPattern and checkMatchExhaustiveness handle undefined enumDecl now.

  let resultType: AST.TypeNode | undefined;
  const yieldedValues: AST.Expression[] = [];
  for (const arm of expr.arms) {
    this.currentScope = this.currentScope.enterScope();

    this.checkPattern(arm.pattern, valueType, enumDecl);

    if (arm.guard) {
      const guardType = this.checkExpression(arm.guard);
      if (guardType && !this.isBoolType(guardType)) {
        throw new CompilerError(
          `Match guard must be a boolean expression, got ${this.formatDiagnosticType(guardType)}`,
          "Guards must evaluate to bool.",
          arm.guard.location,
        );
      }
    }

    const armType = this.checkMatchArmBody(
      arm.body,
      expr.isStatementPosition === true,
    );

    this.currentScope = this.currentScope.exitScope();

    if (expr.isStatementPosition) {
      // A match statement discards arm values, so they need no common type.
      continue;
    }
    const armValues =
      arm.body.kind === "Block"
        ? (this.matchYieldValues.get(arm.body) ?? [])
        : [arm.body];
    if (!resultType) {
      resultType = armType;
    } else if (armType) {
      const commonType = this.unifyMatchResultTypes(
        resultType,
        armType,
        yieldedValues,
        armValues,
      );
      if (!commonType) {
        throw new CompilerError(
          `Match arms must have compatible types: ${this.formatDiagnosticType(
            resultType,
          )} vs ${this.formatDiagnosticType(armType)}`,
          "Use compatible result types or explicitly cast yields to a common type.",
          arm.location,
        );
      }
      resultType = commonType;
    }
    if (armType) yieldedValues.push(...armValues);
  }

  this.checkMatchExhaustiveness(expr, enumDecl, valueType);

  // Commit literal array plans only after every arm has a compatible result.
  if (resultType) this.contextualizeArrayLiteral(expr, resultType);
  return resultType || this.makeVoidType();
}

/**
 * Check a lambda expression
 */
export function checkLambda(
  this: CheckerContext,
  expr: AST.LambdaExpr,
): AST.TypeNode {
  const previousScope = this.currentScope;
  const previousReturnType = this.currentFunctionReturnType;
  const previousLoopDepth = this.loopDepth;
  const previousSwitchDepth = this.switchDepth;
  const previousDefer = this.inDefer;
  const previousMatchContext = this.matchContext;
  try {
    return checkLambdaBody.call(this, expr);
  } finally {
    this.currentScope = previousScope;
    this.currentFunctionReturnType = previousReturnType;
    this.loopDepth = previousLoopDepth;
    this.switchDepth = previousSwitchDepth;
    this.inDefer = previousDefer;
    this.matchContext = previousMatchContext;
  }
}

function checkLambdaBody(
  this: CheckerContext,
  expr: AST.LambdaExpr,
): AST.TypeNode {
  // Explicit signature names belong to the enclosing declaration scope.
  for (const param of expr.params) {
    if (param.type) this.ensureKnownType(param.type);
  }
  if (expr.returnType) this.ensureKnownType(expr.returnType);

  // 0. Infer types from context
  let expectedFuncType: AST.FunctionTypeNode | undefined;
  if (this.matchContext && this.matchContext.length > 0) {
    const ctx = this.matchContext[this.matchContext.length - 1]!;
    if (
      ctx.expectedType &&
      (ctx.expectedType.kind === "FunctionType" ||
        ctx.expectedType.kind === "LambdaType")
    ) {
      expectedFuncType = ctx.expectedType as AST.FunctionTypeNode;
    }
  }

  // Resolve the entire signature before value parameters can hide aliases.
  const paramTypes = expr.params.map((param, i) => {
    if (param.type) {
      return this.resolveType(param.type);
    }
    if (expectedFuncType && i < expectedFuncType.paramTypes.length) {
      return this.resolveType(expectedFuncType.paramTypes[i]!);
    }
    throw new CompilerError(
      "Lambda parameter types must be explicit or inferred from context",
      "Mark all lambda parameters with explicit types or ensure context provides function type.",
      param.location,
    );
  });
  let lambdaReturnType = this.makeVoidType();
  if (expr.returnType) {
    lambdaReturnType = this.resolveType(expr.returnType);
  } else if (expectedFuncType) {
    lambdaReturnType = this.resolveType(expectedFuncType.returnType);
  }

  // 1. Create new scope
  const lambdaScope = new SymbolTable(this.currentScope);
  const previousScope = this.currentScope;
  this.currentScope = lambdaScope;

  // 2. Define parameters
  for (let i = 0; i < expr.params.length; i++) {
    const param = expr.params[i]!;
    const resolvedType = paramTypes[i]!;

    // Define parameter in scope (skip if _)
    if (param.name !== "_") {
      const isConst = (resolvedType as any).isConst;
      this.currentScope.define({
        name: param.name,
        kind: "Parameter",
        type: resolvedType,
        declaration: param as any,
        isConst: isConst,
      });
    }
  }

  // 3. Check body
  const checker = this as any;
  const prevReturnType = checker.currentFunctionReturnType;
  const prevInDefer = checker.inDefer; // Save defer state - lambda has its own return semantics

  // Lambda body allows returns with values, even if we're inside a defer block
  checker.inDefer = false;
  // A lambda body is a separate function: break/continue/fallthrough cannot
  // target loops or switches that enclose the lambda expression.
  const prevLoopDepth = checker.loopDepth;
  const prevSwitchDepth = checker.switchDepth;
  checker.loopDepth = 0;
  checker.switchDepth = 0;

  checker.currentFunctionReturnType = lambdaReturnType;

  // Save and clear matchContext to prevent return statements from being captured by outer match/variable context
  const savedMatchContext = checker.matchContext;
  checker.matchContext = [];

  const bodyDiagnosticStart = this.errors.length;
  try {
    // Check the body
    this.checkBlock(expr.body, false); // false because we already created the scope
    const bodyHasErrors = this.errors
      .slice(bodyDiagnosticStart)
      .some(
        (error) => error.toDiagnostic().severity === DiagnosticSeverity.Error,
      );
    if (
      !bodyHasErrors &&
      !TypeUtils.isVoidType(checker.currentFunctionReturnType) &&
      !checkAllPathsReturn.call(this, expr.body)
    ) {
      throw new CompilerError(
        "Lambda may not return a value on all code paths",
        "Ensure all paths return a value.",
        expr.location,
      );
    }
  } finally {
    checker.matchContext = savedMatchContext;
    checker.inDefer = prevInDefer; // Restore defer state
    checker.loopDepth = prevLoopDepth;
    checker.switchDepth = prevSwitchDepth;
  }

  const returnType = checker.currentFunctionReturnType;

  // Restore scope and return type
  this.currentScope = previousScope;
  checker.currentFunctionReturnType = prevReturnType;

  // 4. Capture Analysis
  const analyzer = new CaptureAnalyzer(expr);
  const capturedVars = analyzer.analyze();
  expr.capturedVariables = capturedVars;

  // A capture copies the value into the lambda, which can outlive the frame
  // whose destructor frees it.
  for (const captured of capturedVars) {
    const type =
      ("typeAnnotation" in captured ? captured.typeAnnotation : undefined) ??
      ("type" in captured ? captured.type : undefined) ??
      captured.resolvedType;
    this.rejectOwningCopy(
      {
        kind: "Identifier",
        name: captured.name as string,
        location: expr.location,
      } as AST.IdentifierExpr,
      type,
      "into a lambda capture",
      expr.location,
    );
  }

  // A capture is a copy, so a write that does not go through a pointer is
  // discarded when the lambda returns. Reject it instead of losing the value.
  for (const write of analyzer.getCapturedAssignments()) {
    checker.addError(
      new CompilerError(
        `Cannot assign to captured variable '${write.name}'`,
        "A lambda captures by value, so this write would be discarded. Capture a pointer to the variable and write through it.",
        write.node.location,
        CAPTURED_VALUE_ASSIGNED_CODE,
      ),
    );
  }

  // 5. Construct Function Type
  // Always return LambdaType for consistency.
  // This ensures all lambdas are treated as closures (fat pointers)
  // and avoids issues when mixing stateful and stateless lambdas.
  // Users needing raw function pointers (e.g. for FFI) should use named functions.
  return {
    kind: "LambdaType",
    returnType: returnType,
    paramTypes: paramTypes,
    location: expr.location,
    captures: capturedVars,
  };
}
