/**
 * Call, Member, and Index expression checkers - extracted from TypeChecker
 */
import * as AST from "../common/AST";
import { CompilerError } from "../common/CompilerError";
import { isConstantArrayStorage } from "../common/ArrayElementStorage";
import { lowerImplicitConversion } from "./lowering/ImplicitConversions";
import {
  TypeUtils,
  implicitlyAddressesConstant,
  nominalType,
} from "./TypeUtils";
import {
  rejectConstantOperatorAddress,
  type OperatorOverloadRejections,
} from "./OverloadResolver";
import { PRIMITIVE_STRUCT_MAP } from "./BuiltinTypes";
import type { CheckerContext } from "./CheckerContext";
import { owningCopyError } from "./OwningCopyError";
import { aliasMetaType } from "./AliasedAggregate";
import { SymbolTable } from "./SymbolTable";
import {
  applyTypeArguments,
  bindMethod,
  constraintViolation,
  namedFunction,
  selectFunctionReference,
} from "./FunctionReferences";
import { validateExternVariadicArguments } from "./validators/ExternAbiValidator";
import {
  ADDRESS_OF_CONSTANT_CODE,
  ARRAY_INDEX_TYPE_MISMATCH_CODE,
  CALL_ARGUMENT_COUNT_MISMATCH_CODE,
  CALL_ARGUMENT_TYPE_MISMATCH_CODE,
  CALL_TARGET_NOT_CALLABLE_CODE,
  ENUM_VARIANT_ARGUMENT_COUNT_MISMATCH_CODE,
  ENUM_VARIANT_ARGUMENT_TYPE_MISMATCH_CODE,
  INDEX_TARGET_NOT_INDEXABLE_CODE,
  INSTANCE_METHOD_NOT_COMPATIBLE_CODE,
  INTRINSIC_ARGUMENT_COUNT_MISMATCH_CODE,
  INTRINSIC_GENERIC_ARITY_MISMATCH_CODE,
  MEMBER_NOT_FOUND_CODE,
  POINTER_INDEX_TYPE_MISMATCH_CODE,
  STATIC_MEMBER_NOT_FOUND_CODE,
  TUPLE_INDEX_INVALID_CODE,
} from "./TypeCheckerBase";
import { formatDiagnosticTypePair } from "./DiagnosticTypeFormatter";

function withoutAliasShape(type: AST.BasicTypeNode): AST.BasicTypeNode {
  const result = { ...type };
  delete result.aliasDeclaration;
  delete result.aliasTarget;
  delete result.variableDeclaration;
  return result;
}

function getPointerToAliasedArrayElementType(
  context: CheckerContext,
  type: AST.BasicTypeNode,
): AST.BasicTypeNode | undefined {
  if (!type.aliasDeclaration || type.pointerDepth === 0) return undefined;

  const aliasedType = context.resolveType(
    type.aliasTarget ?? type.aliasDeclaration.type,
  );
  if (aliasedType.kind !== "BasicType") return undefined;
  // An outer array must be indexed before any pointer inside its element.
  if (type.arrayDimensions.length !== aliasedType.arrayDimensions.length)
    return undefined;
  if (type.pointerDepth === aliasedType.pointerDepth)
    return getPointerToAliasedArrayElementType(context, {
      ...aliasedType,
      isConst: type.isConst || aliasedType.isConst,
    });
  const pointsToAliasedArray =
    aliasedType.arrayDimensions.length > 0 &&
    type.pointerDepth > aliasedType.pointerDepth;

  if (!pointsToAliasedArray) return undefined;

  if (type.pointerDepth > aliasedType.pointerDepth + 1) {
    const pointerElement = { ...type, pointerDepth: type.pointerDepth - 1 };
    delete pointerElement.variableDeclaration;
    return pointerElement;
  }

  return {
    ...getAliasedArrayElementType(context, aliasedType),
    location: type.location,
  };
}

function getAliasedArrayElementType(
  context: CheckerContext,
  type: AST.BasicTypeNode,
): AST.BasicTypeNode {
  if (type.aliasDeclaration) {
    const target = context.resolveType(
      type.aliasTarget ?? type.aliasDeclaration.type,
    );
    if (target.kind === "BasicType") {
      const outerDimensions =
        type.arrayDimensions.length - target.arrayDimensions.length;
      if (outerDimensions === 0 && type.pointerDepth === target.pointerDepth)
        return getAliasedArrayElementType(context, {
          ...target,
          isConst: type.isConst || target.isConst,
        });
      if (outerDimensions > 0) {
        // Preserve the element's alias: it may itself be a pointer to an array.
        if (outerDimensions === 1 && type.pointerDepth === target.pointerDepth)
          return { ...target, isConst: type.isConst || target.isConst };
        return { ...type, arrayDimensions: type.arrayDimensions.slice(1) };
      }
    }
  }
  return withoutAliasShape({
    ...type,
    arrayDimensions: type.arrayDimensions.slice(1),
  });
}

/**
 * Check a call expression
 */

/** Members checked as the callee of a call (`x.m()`), not as values (`x.m`). */
const CALLEE_MEMBERS = new WeakSet<AST.Expression>();
/** `case Enum.Variant:` labels name a data-carrying variant without its data. */
export const ENUM_VARIANT_LABELS = new WeakSet<AST.Expression>();

/** Whether a spec method names `Self` in a parameter after `this` or its result. */
function mentionsSelf(method: AST.SpecMethod): boolean {
  const mentions = (type: AST.TypeNode | undefined): boolean => {
    if (!type) return false;
    switch (type.kind) {
      case "BasicType":
        return type.name === "Self" || type.genericArgs.some(mentions);
      case "TupleType":
        return type.types.some(mentions);
      case "FunctionType":
      case "LambdaType":
        return mentions(type.returnType) || type.paramTypes.some(mentions);
      default:
        return false;
    }
  };
  const params =
    method.params[0]?.name === "this" ? method.params.slice(1) : method.params;
  return (
    params.some((parameter) => mentions(parameter.type)) ||
    mentions(method.returnType)
  );
}

/**
 * A value receiver takes the object like any value parameter does, so an
 * owning one has to be a fresh value. A bound method would take it again on
 * every call.
 */
function rejectOwningValueReceiver(
  context: CheckerContext,
  member: AST.MemberExpr,
  method: AST.ASTNode | undefined,
  bound: boolean,
  use: AST.ASTNode = member,
): void {
  if (method?.kind !== "FunctionDecl") return;
  const receiver = (method as AST.FunctionDecl).params[0];
  const object = member.object.resolvedType;
  if (
    receiver?.name !== "this" ||
    receiver.type.kind !== "BasicType" ||
    receiver.type.pointerDepth > 0 ||
    object?.kind !== "BasicType"
  ) {
    return;
  }
  const value = { ...object, pointerDepth: 0 };
  if (
    !bound &&
    object.pointerDepth === 0 &&
    !context.isPlaceExpression(member.object)
  ) {
    context.rejectOwningSlice(
      member.object,
      receiver.resolvedType ?? receiver.type,
    );
    return;
  }
  const position = `into the value receiver of '${member.property}'`;
  const owner = context.findAutoDestroyOwner(value);
  if (owner) {
    context.addError(
      owningCopyError(owner.name, position, false, member.location),
    );
  } else if (context.namesTypeParameter(value)) {
    use.genericCopy = { type: value, position, replaces: false };
  }
}

export function rejectOwningReceiverCopy(
  context: CheckerContext,
  expr: AST.CallExpr,
): void {
  const callee =
    expr.callee.kind === "GenericInstantiation"
      ? expr.callee.base
      : expr.callee;
  if (callee.kind !== "Member") return;
  rejectOwningValueReceiver(
    context,
    callee,
    expr.resolvedDeclaration ?? callee.resolvedDeclaration,
    false,
    expr,
  );
}

export function checkCall(
  this: CheckerContext,
  expr: AST.CallExpr,
): AST.TypeNode | undefined {
  let genericArgs: AST.TypeNode[] = expr.genericArgs || [];

  // Handle direct function calls or generic instantiation calls
  let callee = expr.callee;
  if (callee.kind === "GenericInstantiation") {
    if (genericArgs.length === 0) genericArgs = callee.genericArgs;
    callee = callee.base;
  }
  const name = callee.kind === "Identifier" ? callee.name : undefined;

  if (name) {
    // Handle intrinsics
    if (name === "__type_id") {
      if (genericArgs.length !== 1) {
        throw new CompilerError(
          "Intrinsic __type_id requires exactly 1 generic argument",
          "Use __type_id<T>() with exactly one type argument.",
          expr.location,
          INTRINSIC_GENERIC_ARITY_MISMATCH_CODE,
        );
      }
      if (expr.args.length !== 0) {
        throw new CompilerError(
          "Intrinsic __type_id accepts no arguments",
          "Call __type_id<T>() without value arguments.",
          expr.location,
          INTRINSIC_ARGUMENT_COUNT_MISMATCH_CODE,
        );
      }
      // Resolve the type to ensure it exists and is valid
      this.resolveType(genericArgs[0]!);

      // Return u64 type
      return {
        kind: "BasicType",
        name: "u64",
        genericArgs: [],
        pointerDepth: 0,
        arrayDimensions: [],
        location: expr.location,
      };
    }

    if (name === "__type_info") {
      if (genericArgs.length !== 1) {
        throw new CompilerError(
          "Intrinsic __type_info requires exactly 1 generic argument",
          "Use __type_info<T>() with exactly one type argument.",
          expr.location,
          INTRINSIC_GENERIC_ARITY_MISMATCH_CODE,
        );
      }
      if (expr.args.length !== 0) {
        throw new CompilerError(
          "Intrinsic __type_info accepts no arguments",
          "Call __type_info<T>() without value arguments.",
          expr.location,
          INTRINSIC_ARGUMENT_COUNT_MISMATCH_CODE,
        );
      }
      // Resolve the type to ensure it exists and is valid
      this.resolveType(genericArgs[0]!);

      // Return *TypeInfo type
      return {
        kind: "BasicType",
        name: "TypeInfo",
        genericArgs: [],
        pointerDepth: 1,
        arrayDimensions: [],
        location: expr.location,
      };
    }
  }

  const symbol = namedFunction(this, callee);
  if (symbol) {
    const candidates = [symbol, ...(symbol.overloads || [])];
    // With one candidate, an array-literal argument may convert its
    // elements to the parameter's spec-pointer element type.
    const only = candidates.length === 1 ? symbol.type : undefined;
    if (
      only?.kind === "FunctionType" &&
      !(symbol.declaration as AST.FunctionDecl | undefined)?.genericParams
        ?.length
    )
      expr.args.forEach((arg, index) => {
        const parameter = only.paramTypes[index];
        if (parameter) this.noteValueTarget(arg, parameter);
      });
    const argTypes = expr.args.map((arg) => this.checkExpression(arg));

    const match = this.resolveOverload(
      name ?? symbol.name,
      candidates,
      argTypes,
      genericArgs,
      expr.location,
      expr.args,
    );

    expr.resolvedDeclaration = match.declaration as
      AST.FunctionDecl | AST.ExternDecl;
    expr.callee.resolvedType = match.type;

    // Passing a value by value copies it into the callee's own storage.
    const variadicIndex =
      match.declaration.kind === "FunctionDecl"
        ? (match.declaration as AST.FunctionDecl).params.findIndex(
            (parameter) => parameter.isVariadic,
          )
        : -1;
    const fixedParamCount =
      variadicIndex >= 0 ? variadicIndex : match.type.paramTypes.length;
    expr.args.forEach((argument, index) => {
      const parameterType = match.type.paramTypes[index];
      if (parameterType && index < fixedParamCount) {
        argTypes[index] = this.settleEnumValue(
          argument,
          argTypes[index],
          parameterType,
        );
        argTypes[index] =
          this.contextualizeArrayLiteral(argument, parameterType) ??
          argTypes[index];
        this.checkIntegerConstantRange(argument, parameterType);
      }
      this.rejectOwningCopy(
        argument,
        match.type.paramTypes[index] ?? argTypes[index],
        "into an argument",
        argument.location,
      );
    });

    if (match.declaration.kind === "Extern") {
      validateExternVariadicArguments(
        argTypes,
        expr.args,
        match.type.paramTypes.length,
      );
    }

    // Handle Variadic Argument Packing
    if (match.type.isVariadic && match.declaration.kind === "FunctionDecl") {
      packVariadicArguments.call(
        this,
        expr,
        match.declaration as AST.FunctionDecl,
        match.type,
      );
    }

    // The code generator reads the function from the named expression, also
    // inside a generic instantiation.
    callee.resolvedType = match.type;
    if (callee.kind === "Member")
      callee.resolvedDeclaration = match.declaration as
        AST.FunctionDecl | AST.ExternDecl;

    if (match.genericArgs) {
      expr.genericArgs = match.genericArgs;
    }

    return (match.type as AST.FunctionTypeNode).returnType;
  }

  if (expr.callee.kind === "Member") CALLEE_MEMBERS.add(expr.callee);
  // A called generic function infers its type arguments from the call.
  this.instantiatedGenericReferences.add(expr.callee);
  const calleeType = this.checkExpression(expr.callee);
  noteArgumentTargets(this, expr, calleeType);
  const argTypes = expr.args.map((arg) => this.checkExpression(arg));

  // Handle enum variant constructor
  if (expr.callee.kind === "Member") {
    const memberExpr = expr.callee as AST.MemberExpr;
    const enumVariantInfo = (memberExpr as any).enumVariantInfo;

    if (enumVariantInfo) {
      return handleEnumVariantCall.call(
        this,
        expr,
        enumVariantInfo,
        argTypes,
        calleeType,
      );
    }
  }

  if (
    calleeType &&
    (calleeType.kind === "FunctionType" || calleeType.kind === "LambdaType") &&
    (calleeType.arrayDimensions?.length ?? 0) > 0
  ) {
    throw new CompilerError(
      "Cannot call an array or slice of callbacks",
      "Index the array or slice to select one callback before calling it.",
      expr.location,
      CALL_TARGET_NOT_CALLABLE_CODE,
    );
  }

  // Try __call__ operator overload
  if (
    calleeType &&
    calleeType.kind !== "FunctionType" &&
    calleeType.kind !== "LambdaType"
  ) {
    const rejections: OperatorOverloadRejections = {};
    const selected = this.resolveOperator(
      calleeType,
      "__call__",
      argTypes.filter((t): t is AST.TypeNode => t !== undefined),
      rejections,
    );
    if (!selected) rejectConstantOperatorAddress(rejections, expr.location);

    if (selected) {
      const { declaration, signature } = selected;
      for (let i = 0; i < expr.args.length; i++) {
        const parameterType = signature.paramTypes[i + 1];
        if (parameterType)
          this.checkIntegerConstantRange(expr.args[i]!, parameterType);
      }
      expr.operatorOverload = {
        methodName: "__call__",
        targetType: calleeType,
        methodDeclaration: declaration,
        methodType: signature,
      };
      return signature.returnType;
    }

    throw new CompilerError(
      `Type '${this.formatDiagnosticType(calleeType)}' is not callable`,
      "Only functions or types with __call__ operator can be called.",
      expr.location,
      CALL_TARGET_NOT_CALLABLE_CODE,
    );
  }

  if (
    calleeType &&
    (calleeType.kind === "FunctionType" || calleeType.kind === "LambdaType")
  ) {
    const funcType = calleeType as AST.FunctionTypeNode | AST.LambdaTypeNode;
    const overloads = (funcType as any).overloads as AST.FunctionTypeNode[];

    if (overloads && overloads.length > 0) {
      let bestMatch: AST.FunctionTypeNode | undefined;

      // Keep existing matches ahead of newly eligible literal conversions.
      for (const allowContextual of [false, true]) {
        for (const candidate of overloads) {
          if (
            !candidate.isVariadic &&
            candidate.paramTypes.length !== argTypes.length
          )
            continue;

          let match = true;
          let variadicElementType: AST.TypeNode | undefined;

          for (let i = 0; i < candidate.paramTypes.length; i++) {
            const paramType = candidate.paramTypes[i]!;
            const argType = argTypes[i];

            let checkType = paramType;

            // Check if this param is variadic
            if (candidate.declaration) {
              const decl = candidate.declaration as AST.FunctionDecl;
              if (i < decl.params.length && decl.params[i]!.isVariadic) {
                // Unwrap pointer for variadic param
                if (
                  paramType.kind === "BasicType" &&
                  paramType.pointerDepth > 0
                ) {
                  checkType = {
                    ...paramType,
                    pointerDepth: paramType.pointerDepth - 1,
                  };
                }
                variadicElementType = checkType;
              }
            }

            if (argType) {
              // Special handling for Any in variadic
              const isAny =
                checkType.kind === "BasicType" && checkType.name === "Any";
              if (
                !isAny &&
                !this.areTypesCompatible(checkType, argType) &&
                (!allowContextual ||
                  variadicElementType !== undefined ||
                  !this.contextualizeArrayLiteral(
                    expr.args[i]!,
                    checkType,
                    false,
                  ))
              ) {
                match = false;
                break;
              }
            }
          }

          // Check remaining args against variadicElementType
          if (
            match &&
            variadicElementType &&
            argTypes.length > candidate.paramTypes.length
          ) {
            const isAny =
              variadicElementType.kind === "BasicType" &&
              variadicElementType.name === "Any";
            if (!isAny) {
              for (
                let j = candidate.paramTypes.length;
                j < argTypes.length;
                j++
              ) {
                // Check against variadic element type
                if (
                  !this.areTypesCompatible(variadicElementType, argTypes[j]!)
                ) {
                  match = false;
                  break;
                }
              }
            }
          }

          if (match) {
            bestMatch = candidate;
            break;
          }
        }
        if (bestMatch) break;
      }

      if (bestMatch) {
        expr.callee.resolvedType = bestMatch;
        if (bestMatch.declaration) {
          expr.resolvedDeclaration = bestMatch.declaration as AST.FunctionDecl;
        }
        return validateFunctionCall.call(this, expr, bestMatch, argTypes);
      }
    }

    let effectiveFuncType = calleeType as AST.FunctionTypeNode;
    const decl = effectiveFuncType.declaration as AST.FunctionDecl;

    // Handle generic method inference
    if (
      decl &&
      decl.genericParams &&
      decl.genericParams.length > 0 &&
      expr.callee.kind !== "GenericInstantiation"
    ) {
      // GenericInstantiation already substituted the signature. Inferring
      // again can treat a forwarded *T as T and add its pointer level twice.
      // Check if we have explicit generics in the call
      if (expr.genericArgs && expr.genericArgs.length > 0) {
        // Explicit generics provided - substitute them
        const typeMap = new Map<string, AST.TypeNode>();
        for (
          let i = 0;
          i < decl.genericParams.length && i < expr.genericArgs.length;
          i++
        ) {
          typeMap.set(decl.genericParams[i]!.name, expr.genericArgs[i]!);
        }
        effectiveFuncType = applyTypeArguments(
          this,
          effectiveFuncType,
          typeMap,
        );
      } else {
        // Infer generics from arguments
        const typeMap = new Map<string, AST.TypeNode>();
        const { paramTypes } =
          effectiveFuncType.methodBinding ?? effectiveFuncType;
        for (let i = 0; i < paramTypes.length && i < argTypes.length; i++) {
          const paramType = paramTypes[i]!;
          const argType = argTypes[i];
          if (argType) {
            inferGenericArgs(paramType, argType, decl.genericParams, typeMap);
          }
        }

        if (typeMap.size > 0) {
          effectiveFuncType = applyTypeArguments(
            this,
            effectiveFuncType,
            typeMap,
          );
          // Store inferred generics for code generation
          expr.genericArgs = decl.genericParams.map(
            (p) =>
              typeMap.get(p.name) ||
              ({
                kind: "BasicType",
                name: "void", // Default to void if not inferred?
                genericArgs: [],
                pointerDepth: 0,
                arrayDimensions: [],
                location: expr.location,
              } as AST.TypeNode),
          );
        }
      }
    }

    if (
      decl?.genericParams?.length &&
      expr.genericArgs?.length &&
      expr.callee.kind !== "GenericInstantiation"
    ) {
      const violation = constraintViolation(
        this,
        decl.genericParams,
        expr.genericArgs,
        expr.location,
        funcType.methodBinding?.typeArguments,
      );
      if (violation) throw violation;
    }

    if (effectiveFuncType.declaration) {
      expr.resolvedDeclaration =
        effectiveFuncType.declaration as AST.FunctionDecl;
    }

    // Update resolvedType on callee to point to specialized type
    expr.callee.resolvedType = effectiveFuncType;

    // Handle Variadic Argument Packing (Explicit or Implicit)
    if (
      effectiveFuncType.declaration &&
      effectiveFuncType.declaration.kind === "FunctionDecl"
    ) {
      const funcDecl = effectiveFuncType.declaration as AST.FunctionDecl;

      // Check if explicit variadic pattern
      let isExplicitVariadic = false;
      if (!effectiveFuncType.isVariadic) {
        const len = effectiveFuncType.paramTypes.length;
        if (len >= 2) {
          const lastParam = effectiveFuncType.paramTypes[len - 1]!;
          const secondLastParam = effectiveFuncType.paramTypes[len - 2]!;

          // Check types
          const isInt =
            lastParam.kind === "BasicType" &&
            (lastParam.name === "int" ||
              lastParam.name === "i32" ||
              lastParam.name === "i64") &&
            lastParam.pointerDepth === 0;
          const isPtrAny =
            secondLastParam.kind === "BasicType" &&
            secondLastParam.name === "Any" &&
            secondLastParam.pointerDepth === 1;

          if (isInt && isPtrAny && argTypes.length >= len - 2) {
            isExplicitVariadic = true;
          }
        }
      }

      if (effectiveFuncType.isVariadic || isExplicitVariadic) {
        // If explicit, we need to temporarily set isVariadic=true for packVariadicArguments to work
        const typeForPacking = isExplicitVariadic
          ? { ...effectiveFuncType, isVariadic: true }
          : effectiveFuncType;

        packVariadicArguments.call(this, expr, funcDecl, typeForPacking);

        // Update validation type to reflect the variadic packing (T -> *T)
        // This is necessary because packVariadicArguments transforms the arguments list
        // to pass a pointer to the array, but the original function signature expects T (in the variadic definition).
        const validationType = {
          ...typeForPacking,
          paramTypes: [...typeForPacking.paramTypes],
        } as AST.FunctionTypeNode;
        if (validationType.declaration) {
          const innerDecl = validationType.declaration as AST.FunctionDecl;
          const paramCount = innerDecl.params.length;
          let variadicIndex = paramCount - 1;
          // Handle (args, count) pattern where count is last
          if (paramCount > 0 && !innerDecl.params[paramCount - 1]!.isVariadic) {
            variadicIndex = paramCount - 2;
          }

          if (
            variadicIndex >= 0 &&
            variadicIndex < validationType.paramTypes.length
          ) {
            const variadicType = validationType.paramTypes[variadicIndex]!;
            const paramDecl = innerDecl.params[variadicIndex];

            // Only increment pointer depth if it is a standard variadic parameter (...T)
            // Explicit variadics (*Any param) already have the correct pointer type
            if (paramDecl && paramDecl.isVariadic) {
              // Increment pointer depth
              if (variadicType.kind === "BasicType") {
                const pointerType = { ...variadicType } as AST.BasicTypeNode;
                pointerType.pointerDepth += 1;
                validationType.paramTypes[variadicIndex] = pointerType;
              }
            }
          }
        }

        // Re-compute argTypes
        const newArgTypes = expr.args.map((arg) => this.checkExpression(arg));
        return validateFunctionCall.call(
          this,
          expr,
          validationType,
          newArgTypes,
        );
      }
    }

    return validateFunctionCall.call(this, expr, effectiveFuncType, argTypes);
  }

  return undefined;
}

/**
 * Tell the arguments of a call their parameter types, where the callee alone
 * determines them: one signature without type parameters left to infer.
 */
function noteArgumentTargets(
  context: CheckerContext,
  expr: AST.CallExpr,
  calleeType: AST.TypeNode | undefined,
): void {
  const info =
    expr.callee.kind === "Member"
      ? (expr.callee as AST.MemberExpr & { enumVariantInfo?: any })
          .enumVariantInfo
      : undefined;
  if (info) {
    const enumDecl = info.enumDecl as AST.EnumDecl;
    const payload = (info.variant as AST.EnumVariant).dataType;
    if (payload?.kind !== "EnumVariantTuple") return;
    const typeArguments: readonly AST.TypeNode[] = info.genericArgs?.length
      ? info.genericArgs
      : (context.enumTargetArguments(expr, enumDecl) ?? []);
    if (typeArguments.length !== enumDecl.genericParams.length) return;
    const typeMap = new Map(
      enumDecl.genericParams.map((param, i) => [param.name, typeArguments[i]!]),
    );
    expr.args.forEach((arg, index) => {
      const type = payload.types[index];
      if (type)
        context.noteValueTarget(arg, context.substituteType(type, typeMap));
    });
    return;
  }
  if (calleeType?.kind !== "FunctionType" && calleeType?.kind !== "LambdaType")
    return;
  const signature = calleeType as AST.FunctionTypeNode;
  const declaration = signature.declaration as AST.FunctionDecl | undefined;
  if (
    signature.overloads?.length ||
    signature.isVariadic ||
    (declaration?.genericParams?.length &&
      expr.callee.kind !== "GenericInstantiation")
  )
    return;
  expr.args.forEach((arg, index) => {
    const parameter = signature.paramTypes[index];
    if (parameter) context.noteValueTarget(arg, parameter);
  });
}

function handleEnumVariantCall(
  this: CheckerContext,
  expr: AST.CallExpr,
  enumVariantInfo: any,
  argTypes: (AST.TypeNode | undefined)[],
  calleeType: AST.TypeNode | undefined,
): AST.TypeNode | undefined {
  const variant = enumVariantInfo.variant as AST.EnumVariant;
  const typeMap = new Map<string, AST.TypeNode>();
  const enumDecl = enumVariantInfo.enumDecl as AST.EnumDecl;
  const genericArgs = enumVariantInfo.genericArgs?.length
    ? enumVariantInfo.genericArgs
    : (this.enumTargetArguments(expr, enumDecl) ?? []);

  if (enumDecl.genericParams && genericArgs.length > 0) {
    for (
      let i = 0;
      i < enumDecl.genericParams.length && i < genericArgs.length;
      i++
    ) {
      typeMap.set(enumDecl.genericParams[i]!.name, genericArgs[i]!);
    }
  } else if (enumDecl.genericParams && genericArgs.length === 0) {
    // Try to infer generic arguments from arguments
    if (variant.dataType && variant.dataType.kind === "EnumVariantTuple") {
      const expectedTypes = variant.dataType.types;
      for (let i = 0; i < expectedTypes.length && i < argTypes.length; i++) {
        const paramType = expectedTypes[i]!;
        const argType = argTypes[i];
        if (!argType) continue;

        // Use recursive inference
        inferGenericArgs(paramType, argType, enumDecl.genericParams, typeMap);
      }
    }
  }

  if (variant.dataType) {
    if (variant.dataType.kind === "EnumVariantTuple") {
      const expectedTypes = variant.dataType.types;

      if (argTypes.length !== expectedTypes.length) {
        throw new CompilerError(
          `Enum variant '${variant.name}' expects ${expectedTypes.length} arguments, but got ${argTypes.length}`,
          `Usage: ${enumDecl.name}.${variant.name}(${expectedTypes
            .map((t: AST.TypeNode) => this.formatDiagnosticType(t))
            .join(", ")})`,
          expr.location,
          ENUM_VARIANT_ARGUMENT_COUNT_MISMATCH_CODE,
        );
      }

      for (let i = 0; i < expectedTypes.length; i++) {
        let expectedType = expectedTypes[i]!;
        if (typeMap.size > 0) {
          expectedType = this.substituteType(expectedType, typeMap);
        }
        expectedType = this.resolveType(expectedType);
        const actualType =
          this.contextualizeArrayLiteral(expr.args[i]!, expectedType) ??
          argTypes[i];
        argTypes[i] = actualType;
        if (actualType)
          this.checkIntegerConstantRange(expr.args[i]!, expectedType);
        if (actualType && !this.areTypesCompatible(expectedType, actualType)) {
          throw new CompilerError(
            `Type mismatch for argument ${i + 1} of '${variant.name}': expected ${this.formatDiagnosticType(
              expectedType,
            )}, got ${this.formatDiagnosticType(actualType)}`,
            "Check the variant definition and argument types.",
            expr.location,
            ENUM_VARIANT_ARGUMENT_TYPE_MISMATCH_CODE,
          );
        }
      }
    }
  } else if (argTypes.length > 0) {
    throw new CompilerError(
      `Unit variant '${variant.name}' does not take any arguments`,
      `Use: ${enumDecl.name}.${variant.name}`,
      expr.location,
      ENUM_VARIANT_ARGUMENT_COUNT_MISMATCH_CODE,
    );
  }

  (expr as any).enumVariantInfo = enumVariantInfo;

  const known = typeMap.size === enumDecl.genericParams.length;
  this.noteEnumArguments(expr, enumDecl, known);
  // Return specialized type if generics were inferred
  if (known && typeMap.size > 0) {
    return nominalType(
      enumDecl,
      enumDecl.genericParams.map((param) => typeMap.get(param.name)!),
      expr.location,
    );
  }

  return calleeType;
}

function validateFunctionCall(
  this: CheckerContext,
  expr: AST.CallExpr,
  funcType: AST.FunctionTypeNode | AST.LambdaTypeNode,
  argTypes: (AST.TypeNode | undefined)[],
): AST.TypeNode {
  if (expr.resolvedDeclaration?.kind === "Extern") {
    validateExternVariadicArguments(
      argTypes,
      expr.args,
      funcType.paramTypes.length,
    );
  }
  if (funcType.paramTypes.length !== expr.args.length && !funcType.isVariadic) {
    throw new CompilerError(
      `Expected ${funcType.paramTypes.length} arguments, got ${expr.args.length}`,
      "Argument count mismatch.",
      expr.location,
      CALL_ARGUMENT_COUNT_MISMATCH_CODE,
    );
  }

  for (let i = 0; i < funcType.paramTypes.length; i++) {
    if (expr.args[i])
      argTypes[i] = this.settleEnumValue(
        expr.args[i]!,
        argTypes[i],
        funcType.paramTypes[i],
      );
    const paramType = funcType.paramTypes[i]!;
    let argType = argTypes[i];
    const argument = expr.args[i];
    if (argument) {
      argType = this.contextualizeArrayLiteral(argument, paramType) ?? argType;
      argTypes[i] = argType;
      this.checkIntegerConstantRange(argument, paramType);
      this.rejectOwningCopy(
        argument,
        paramType ?? argType,
        "into an argument",
        argument.location,
      );
    }
    if (argType && !this.areTypesCompatible(paramType, argType)) {
      const [expected, actual] = formatDiagnosticTypePair(paramType, argType);
      throw new CompilerError(
        `Argument ${i + 1} type mismatch: expected ${expected}, got ${actual}`,
        "Ensure argument types match.",
        expr.args[i]!.location,
        CALL_ARGUMENT_TYPE_MISMATCH_CODE,
      );
    }
  }

  return funcType.returnType;
}

/**
 * Check a member access expression
 */
export function checkMember(
  this: CheckerContext,
  expr: AST.MemberExpr,
): AST.TypeNode | undefined {
  const objectType = this.checkExpression(expr.object);
  if (!objectType) return undefined;

  // Handle primitive member access - map to wrapper structs (Int, Bool, etc.)
  let effectiveObjectType = objectType;
  if (
    objectType.kind === "BasicType" &&
    objectType.resolvedDeclaration?.kind !== "StructDecl" &&
    objectType.pointerDepth === 0 &&
    objectType.arrayDimensions.length === 0
  ) {
    const structName = PRIMITIVE_STRUCT_MAP[objectType.name];

    if (structName) {
      this.ensureImplicitPrimitiveWrappersLoaded(structName);
      let symbol = this.currentScope.resolve(structName);
      if (!symbol) {
        const stdSymbol = this.currentScope.resolve("std");
        if (stdSymbol && stdSymbol.kind === "Module" && stdSymbol.moduleScope) {
          symbol = stdSymbol.moduleScope.resolve(structName);
        }
      }

      // Fallback: Try to find in any loaded module (e.g. primitives.bpl)
      // This allows primitive methods to work even if the wrapper struct isn't imported
      if (!symbol && (this as any).modules) {
        for (const moduleScope of (this as any).modules.values()) {
          const s = (moduleScope as any).resolve(structName);
          if (s && s.kind === "Struct") {
            symbol = s;
            break;
          }
        }
      }

      if (symbol && symbol.kind === "Struct") {
        effectiveObjectType = nominalType(
          symbol.declaration as AST.StructDecl,
          [],
          objectType.location,
        );
      }
    }
  }

  // Handle module member access
  if ((effectiveObjectType as any).kind === "ModuleType") {
    const moduleScope = (effectiveObjectType as any).moduleScope;
    let symbol = moduleScope?.resolve(expr.property);
    if (!symbol) {
      throw new CompilerError(
        `Module has no exported member '${expr.property}'`,
        "Check the module's exports.",
        expr.location,
        MEMBER_NOT_FOUND_CODE,
      );
    }

    if (
      symbol.kind === "Function" &&
      (symbol.declaration?.kind === "FunctionDecl" ||
        symbol.declaration?.kind === "Extern")
    ) {
      // A namespaced function used as a value needs its declaration to
      // produce the mangled symbol (BUG-838).
      symbol = selectFunctionReference(this, symbol, expr, expr.property);
      expr.resolvedDeclaration = symbol.declaration;
    }

    if (symbol.kind === "Variable") {
      expr.resolvedDeclaration = symbol.declaration as AST.VariableDecl;
      if (symbol.isConst && symbol.type?.kind === "BasicType") {
        return { ...symbol.type, isConst: true };
      }
    }

    if (symbol.kind === "Enum") {
      const enumDecl = symbol.declaration as AST.EnumDecl;
      return {
        kind: "MetaType",
        type: nominalType(enumDecl, [], expr.location),
        location: expr.location,
      } as any;
    }

    if (symbol.kind === "Module") {
      return {
        kind: "ModuleType",
        name: symbol.name,
        moduleScope: symbol.moduleScope,
        location: expr.location,
      } as any;
    }

    if (symbol.kind === "Struct") {
      return {
        kind: "MetaType",
        type: nominalType(
          symbol.declaration as AST.StructDecl,
          [],
          expr.location,
        ),
        location: expr.location,
      } as any;
    }

    // `lib.Alias.new()` and `lib.Alias.Variant`, as for an unqualified alias.
    const meta = aliasMetaType.call(this, symbol, expr.location);
    if (meta) return meta as any;

    return symbol.type;
  }

  // Handle enum variant access
  if ((effectiveObjectType as any).kind === "MetaType") {
    const innerType = (effectiveObjectType as any).type as AST.BasicTypeNode;
    const symbol = this.currentScope.resolve(innerType.name);
    let decl = innerType.resolvedDeclaration;

    if (!decl && symbol) {
      decl = symbol.declaration as any;
    }

    if (decl && decl.kind === "EnumDecl") {
      const enumDecl = decl as AST.EnumDecl;
      const variant = enumDecl.variants.find((v) => v.name === expr.property);

      if (variant) {
        // A variant with data is built by calling it; as a plain value it
        // reached code generation, which failed with a misleading message.
        if (
          variant.dataType &&
          !CALLEE_MEMBERS.has(expr) &&
          !ENUM_VARIANT_LABELS.has(expr)
        ) {
          const usage =
            variant.dataType.kind === "EnumVariantTuple"
              ? `${innerType.name}.${variant.name}(${variant.dataType.types
                  .map((t: AST.TypeNode) => this.formatDiagnosticType(t))
                  .join(", ")})`
              : `${innerType.name}.${variant.name} { ... }`;
          throw new CompilerError(
            `Enum variant '${innerType.name}.${variant.name}' carries data and must be constructed with it`,
            `Usage: ${usage}`,
            expr.location,
            ENUM_VARIANT_ARGUMENT_COUNT_MISMATCH_CODE,
          );
        }
        let genericArgs = innerType.genericArgs ?? [];
        if (!CALLEE_MEMBERS.has(expr) && !ENUM_VARIANT_LABELS.has(expr)) {
          if (genericArgs.length === 0)
            genericArgs = this.enumTargetArguments(expr, enumDecl) ?? [];
          this.noteEnumArguments(expr, enumDecl, genericArgs.length > 0);
        }
        // Store variant info for code generation
        (expr as any).enumVariantInfo = {
          enumDecl,
          variant,
          variantIndex: enumDecl.variants.indexOf(variant),
          genericArgs,
        };

        // Return the enum type - variant construction returns enum type
        return nominalType(enumDecl, genericArgs, expr.location);
      }
      // If not a variant, fall through to check for methods (handled below)
    }

    if (
      (symbol && symbol.kind === "Struct") ||
      (decl && decl.kind === "StructDecl") ||
      (decl && decl.kind === "EnumDecl")
    ) {
      const memberContext = this.resolveMemberWithContext(
        innerType,
        expr.property,
      );
      if (memberContext) {
        const { members, genericMap } = memberContext;
        if (members.length === 1 && members[0]?.kind === "FunctionDecl") {
          const singleMethod = members[0];
          return {
            kind: "FunctionType",
            ...bindMethod(
              this,
              singleMethod,
              resolveMethodTypesInModuleContext(
                this,
                singleMethod,
                memberContext.decl.genericParams,
              ),
              genericMap,
            ),
            location: expr.location,
            declaration: singleMethod,
          } as AST.FunctionTypeNode;
        }

        const methods = members.filter(
          (m) => m.kind === "FunctionDecl",
        ) as AST.FunctionDecl[];

        if (methods.length > 0) {
          const candidates = methods.map(
            (method) =>
              ({
                kind: "FunctionType",
                ...bindMethod(
                  this,
                  method,
                  resolveMethodTypesInModuleContext(
                    this,
                    method,
                    memberContext.decl.genericParams,
                  ),
                  genericMap,
                ),
                location: expr.location,
                declaration: method,
              }) as AST.FunctionTypeNode,
          );

          if (candidates.length === 1) {
            return candidates[0];
          }

          const result = candidates[0]!;
          (result as any).overloads = candidates;
          return result;
        }

        throw new CompilerError(
          `No static member '${expr.property}' found on type '${innerType.name}'`,
          "Ensure the member is static (does not take 'this').",
          expr.location,
          STATIC_MEMBER_NOT_FOUND_CODE,
        );
      }
    }
  }

  // Handle struct/enum member access
  if (effectiveObjectType.kind === "BasicType") {
    const baseType =
      effectiveObjectType.pointerDepth > 0
        ? {
            ...effectiveObjectType,
            pointerDepth: effectiveObjectType.pointerDepth - 1,
          }
        : effectiveObjectType;

    const resolvedStruct = baseType.resolvedDeclaration;
    if (
      resolvedStruct?.kind === "StructDecl" &&
      resolvedStruct.genericParams.length === 0
    ) {
      const directField = this.resolveStructField(
        resolvedStruct,
        expr.property,
      );
      // A primitive borrows only its wrapper's methods, not its fields.
      if (directField && effectiveObjectType === objectType) {
        let resultType = this.resolveType(directField.type);
        if (effectiveObjectType.isConst && resultType.kind === "BasicType") {
          resultType = { ...resultType, isConst: true };
        }
        return resultType;
      }
    }

    // Check if it's an enum and look for methods - DELEGATE TO resolveMemberWithContext
    // const symbol = this.currentScope.resolve(baseType.name);
    // if (symbol && symbol.kind === "Enum") { ... } removed

    const memberContext = this.resolveMemberWithContext(
      baseType as AST.BasicTypeNode,
      expr.property,
    );
    if (memberContext) {
      const { members, genericMap } = memberContext;
      const member = members[0];

      if (
        member &&
        member.kind === "StructField" &&
        effectiveObjectType === objectType
      ) {
        // Type parameters are replaced before resolving: here their names
        // may mean another type of this scope (BUG-938).
        const declaredType =
          member.resolvedType ?? (member as AST.StructField).type;
        let resultType = this.resolveType(
          genericMap && genericMap.size > 0
            ? this.substituteType(declaredType, genericMap)
            : declaredType,
        );

        // Propagate constness from parent object to field
        if (
          effectiveObjectType.kind === "BasicType" &&
          effectiveObjectType.isConst
        ) {
          if (resultType.kind === "BasicType") {
            resultType = { ...resultType, isConst: true };
          }
        }

        return resultType;
      }

      if (
        member &&
        (member.kind === "FunctionDecl" || member.kind === "SpecMethod")
      ) {
        // Filter out static methods and check 'this' compatibility
        let rejectedConstantReceiver = false;
        let compatibleMethod: AST.FunctionDecl | AST.SpecMethod | undefined;
        let compatibleMethods:
          (AST.FunctionDecl | AST.SpecMethod)[] | undefined;
        for (const candidate of members) {
          if (
            candidate.kind !== "FunctionDecl" &&
            candidate.kind !== "SpecMethod"
          ) {
            continue;
          }
          const method = candidate;

          // Skip static methods (no 'this' parameter)
          if (method.kind === "FunctionDecl" && method.isStatic) continue;

          // Check if method has a 'this' parameter
          if (method.params.length > 0 && method.params[0]!.name === "this") {
            // Resolve the receiver where its method was declared. A caller may
            // have imported a different struct with the same bare name.
            let thisParamType = resolveMethodTypesInModuleContext(
              this,
              method,
              memberContext.decl.genericParams,
            ).paramTypes[0]!;

            // Substitute generics if needed
            if (genericMap && genericMap.size > 0) {
              thisParamType = this.substituteType(thisParamType, genericMap);
            }

            if (
              implicitlyAddressesConstant(thisParamType, effectiveObjectType)
            ) {
              rejectedConstantReceiver = true;
              continue;
            }

            // Check compatibility of 'this' parameter type with object type
            const isThisCompatible = this.areTypesCompatible(
              thisParamType,
              effectiveObjectType,
            );

            // Also handle pointer compatibility (this: T* vs object: T)
            // We check if T is compatible with object type
            const pointerCompatible =
              thisParamType.kind === "BasicType" &&
              effectiveObjectType.kind === "BasicType" &&
              thisParamType.pointerDepth ===
                effectiveObjectType.pointerDepth + 1 &&
              this.areTypesCompatible(
                {
                  ...thisParamType,
                  pointerDepth: thisParamType.pointerDepth - 1,
                },
                effectiveObjectType,
              );

            // Also handle dereference compatibility (this: T vs object: T*)
            // We check if T is compatible with object type dereferenced
            const dereferenceCompatible =
              thisParamType.kind === "BasicType" &&
              effectiveObjectType.kind === "BasicType" &&
              thisParamType.pointerDepth ===
                effectiveObjectType.pointerDepth - 1 &&
              this.areTypesCompatible(thisParamType, {
                ...effectiveObjectType,
                pointerDepth: effectiveObjectType.pointerDepth - 1,
              });

            if (
              !isThisCompatible &&
              !pointerCompatible &&
              !dereferenceCompatible
            ) {
              continue; // Skip incompatible methods
            }
          } else {
            // Method has no 'this' parameter - this is a static method called on instance
            continue;
          }

          if (compatibleMethod) {
            compatibleMethods ??= [compatibleMethod];
            compatibleMethods.push(method);
          } else {
            compatibleMethod = method;
          }
        }

        if (!compatibleMethod) {
          if (rejectedConstantReceiver) {
            throw new CompilerError(
              "Cannot take address of constant expression for method receiver.",
              "Use a value receiver or a mutable binding; pointers to constants are not supported.",
              expr.location,
              ADDRESS_OF_CONSTANT_CODE,
            );
          }
          throw new CompilerError(
            `No compatible instance method '${expr.property}' found on type '${this.formatDiagnosticType(
              effectiveObjectType,
            )}'`,
            "Static methods must be called on the type, not an instance.",
            expr.location,
            INSTANCE_METHOD_NOT_COMPATIBLE_CODE,
          );
        }

        // Code generation binds only methods with a body; a spec method on a
        // spec or constrained receiver has none, so a value of it (single or
        // overloaded) would be accepted here and then not bound.
        const specValue = (compatibleMethods ?? [compatibleMethod]).find(
          (candidate) => candidate?.kind === "SpecMethod",
        );
        if (specValue && !CALLEE_MEMBERS.has(expr)) {
          throw new CompilerError(
            `Cannot use spec method '${specValue.name}' as a value`,
            `Call it directly (${expr.property}(...)), or wrap the call in a lambda.`,
            expr.location,
            INSTANCE_METHOD_NOT_COMPATIBLE_CODE,
          );
        }

        // Through a `*Spec` the implementing type is not known, so a method
        // that takes or returns `Self` beyond its receiver cannot be called:
        // the implementation expects its own struct there.
        if (
          compatibleMethod?.kind === "SpecMethod" &&
          this.currentScope.resolve((baseType as AST.BasicTypeNode).name)
            ?.kind === "Spec" &&
          mentionsSelf(compatibleMethod)
        ) {
          throw new CompilerError(
            `Spec method '${compatibleMethod.name}' uses 'Self' outside its receiver, so it cannot be called through a spec pointer`,
            "Call it on the implementing struct, or through a generic parameter constrained by the spec (frame f<T: Spec>(x: *T)).",
            expr.location,
            INSTANCE_METHOD_NOT_COMPATIBLE_CODE,
          );
        }

        // A bound method is a lambda without the receiver parameter.
        const boundMethodType = (
          method: AST.FunctionDecl | AST.SpecMethod,
        ): AST.LambdaTypeNode => {
          const { returnType, paramTypes } = resolveMethodTypesInModuleContext(
            this,
            method,
            memberContext.decl.genericParams,
          );
          return {
            kind: "LambdaType",
            ...bindMethod(
              this,
              method,
              { returnType, paramTypes: paramTypes.slice(1) },
              genericMap,
            ),
            location: expr.location,
            declaration: method,
          } as AST.LambdaTypeNode;
        };

        if (!CALLEE_MEMBERS.has(expr)) {
          for (const method of compatibleMethods ?? [compatibleMethod]) {
            rejectOwningValueReceiver(this, expr, method, true);
          }
        }

        if (!compatibleMethods) {
          return boundMethodType(compatibleMethod);
        }

        // Multiple overloads
        if (compatibleMethods[0]) {
          const first = compatibleMethods[0];
          // For overloads, we also need to indicate it's a bound method.
          // However, overload resolution later expects FunctionType or similar.
          // Let's attach a flag or use LambdaType.
          // The issue is if we use LambdaType, OverloadResolver needs to handle it.

          const result = {
            kind: "FunctionType", // Temporarily FunctionType for overload resolution?
            // Actually, if we return LambdaType, checkCall needs to handle it.
            // But here we are in checkMember, which is called for `c.inc`.
            // If we return LambdaType, then `c.inc()` (CallExpr) will see LambdaType as callee.
            returnType: this.resolveType(first.returnType!),
            paramTypes: [], // Dummy, filled by overloads
            location: expr.location,
            declaration: first,
          } as any;

          result.overloads = compatibleMethods.map((m) => {
            // ... construct lambda types for candidates?
            return m;
          });
          // This part is tricky. Existing overload logic works on FunctionType.
          // Let's stick to FunctionType but add a property 'isBoundMethod'.

          const candidates = compatibleMethods.map(boundMethodType);

          (result as any).overloads = candidates;
          return result;
        }
      }
    }
  }

  // Handle tuple indexing
  if (effectiveObjectType.kind === "TupleType") {
    const index = parseInt(expr.property, 10);
    if (
      !isNaN(index) &&
      index >= 0 &&
      index < effectiveObjectType.types.length
    ) {
      return effectiveObjectType.types[index];
    }
    throw new CompilerError(
      `Invalid tuple index '${expr.property}'`,
      `Valid indices are 0-${effectiveObjectType.types.length - 1}`,
      expr.location,
      TUPLE_INDEX_INVALID_CODE,
    );
  }

  // Name the type as written: a primitive was swapped for its wrapper struct
  // (`int` for `Int`) only to look up methods.
  throw new CompilerError(
    `Cannot access member '${expr.property}' on type '${this.formatDiagnosticType(objectType)}'`,
    "Check the type definition for available members.",
    expr.location,
    MEMBER_NOT_FOUND_CODE,
  );
}

/**
 * Check an index expression
 */
export function checkIndex(
  this: CheckerContext,
  expr: AST.IndexExpr,
  validateGetterCall = true,
): AST.TypeNode | undefined {
  const objectType = this.checkExpression(expr.object);
  const indexType = this.checkExpression(expr.index);

  if (!objectType) return undefined;

  const pointerElement =
    objectType.kind === "BasicType"
      ? getPointerToAliasedArrayElementType(this, objectType)
      : undefined;
  if (pointerElement) {
    if (indexType && !TypeUtils.isIntegerType(indexType)) {
      throw new CompilerError(
        `Pointer index must be an integer, got ${this.formatDiagnosticType(indexType)}`,
        "Ensure the index expression evaluates to an integer.",
        expr.index.location,
        POINTER_INDEX_TYPE_MISMATCH_CODE,
      );
    }
    return pointerElement;
  }

  // A call's declared return type may still name a pointer alias such as
  // `string`; resolve it so `word()[0]` indexes like a `string` local.
  const pointerType =
    objectType.kind === "BasicType" &&
    objectType.pointerDepth === 0 &&
    objectType.arrayDimensions.length === 0
      ? this.resolveType(objectType)
      : objectType;

  // Handle pointer indexing before the general array-shape path
  if (
    pointerType.kind === "BasicType" &&
    pointerType.pointerDepth > 0 &&
    pointerType.arrayDimensions.length === 0
  ) {
    if (indexType && !TypeUtils.isIntegerType(indexType)) {
      throw new CompilerError(
        `Pointer index must be an integer, got ${this.formatDiagnosticType(indexType)}`,
        "Ensure the index expression evaluates to an integer.",
        expr.index.location,
        POINTER_INDEX_TYPE_MISMATCH_CODE,
      );
    }
    return {
      ...pointerType,
      pointerDepth: pointerType.pointerDepth - 1,
    };
  }

  // Handle array indexing
  if (
    "arrayDimensions" in objectType &&
    objectType.arrayDimensions &&
    objectType.arrayDimensions.length > 0
  ) {
    if (indexType && !TypeUtils.isIntegerType(indexType)) {
      throw new CompilerError(
        `Array index must be an integer, got ${this.formatDiagnosticType(indexType)}`,
        "Ensure the index expression evaluates to an integer.",
        expr.index.location,
        ARRAY_INDEX_TYPE_MISMATCH_CODE,
      );
    }
    if (objectType.kind === "BasicType") {
      return getAliasedArrayElementType(this, objectType);
    }
    const innerType = { ...objectType };
    innerType.arrayDimensions = innerType.arrayDimensions!.slice(1);
    return innerType;
  }

  // Try __get__ operator overload
  if (indexType) {
    const rejections: OperatorOverloadRejections = {};
    const selected = this.resolveOperator(
      objectType,
      "__get__",
      [indexType],
      rejections,
    );
    const method = selected?.declaration;
    if (!method) rejectConstantOperatorAddress(rejections, expr.location);
    if (method) {
      const methodType = selected!.signature;
      if (validateGetterCall) {
        const expected = methodType.paramTypes[1]!;
        const actual = this.resolveType(indexType);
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
          isConstantArrayStorage(expr.index, (type) => this.resolveType(type))
        ) {
          throw new CompilerError(
            "Cannot borrow constant storage for an index getter argument",
            "Pass mutable storage or use a getter accepting a value.",
            expr.index.location,
            ADDRESS_OF_CONSTANT_CODE,
          );
        }
        this.checkIntegerConstantRange(expr.index, expected);
        this.rejectOwningCopy(
          expr.object,
          methodType.paramTypes[0],
          "into an index getter value receiver",
          expr.object.location,
        );
        this.rejectOwningCopy(
          expr.index,
          expected,
          "into an index getter argument",
          expr.index.location,
        );
      }
      expr.operatorOverload = {
        methodName: "__get__",
        targetType: objectType,
        methodDeclaration: method,
        methodType,
      };
      return methodType.returnType;
    }
  }

  throw new CompilerError(
    `Type '${this.formatDiagnosticType(objectType)}' is not indexable`,
    "Only arrays, pointers, or types with __get__ operator can be indexed.",
    expr.location,
    INDEX_TARGET_NOT_INDEXABLE_CODE,
  );
}

function inferGenericArgs(
  paramType: AST.TypeNode,
  argType: AST.TypeNode,
  genericParams: AST.GenericParam[],
  typeMap: Map<string, AST.TypeNode>,
): void {
  if (paramType.kind === "BasicType") {
    // Direct match: paramType is T, or T behind pointers and array dimensions
    // that the argument has as well (`*T` for a `*int`).
    if (genericParams.some((p) => p.name === paramType.name)) {
      if (!typeMap.has(paramType.name)) {
        typeMap.set(
          paramType.name,
          argType.kind === "BasicType" &&
            argType.pointerDepth >= paramType.pointerDepth &&
            argType.arrayDimensions.length >= paramType.arrayDimensions.length
            ? {
                ...argType,
                pointerDepth: argType.pointerDepth - paramType.pointerDepth,
                arrayDimensions: argType.arrayDimensions.slice(
                  paramType.arrayDimensions.length,
                ),
              }
            : argType,
        );
      }
      return;
    }

    // Nested match: paramType is Option<T>, argType is Option<int>
    if (argType.kind === "BasicType" && paramType.name === argType.name) {
      // Check generic args
      for (
        let i = 0;
        i < paramType.genericArgs.length && i < argType.genericArgs.length;
        i++
      ) {
        inferGenericArgs(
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
      inferGenericArgs(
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
    // Return type
    inferGenericArgs(
      paramType.returnType,
      argType.returnType,
      genericParams,
      typeMap,
    );
    // Param types
    for (
      let i = 0;
      i < paramType.paramTypes.length && i < argType.paramTypes.length;
      i++
    ) {
      inferGenericArgs(
        paramType.paramTypes[i]!,
        argType.paramTypes[i]!,
        genericParams,
        typeMap,
      );
    }
  }
}

/** Resolve module aliases while optionally preserving owner type parameters. */
export function resolveMethodTypesInModuleContext(
  context: CheckerContext,
  method: AST.FunctionDecl | AST.SpecMethod,
  ownerGenericParams: readonly AST.GenericParam[] = [],
): { returnType: AST.TypeNode; paramTypes: AST.TypeNode[] } {
  const returnType: AST.TypeNode = method.returnType || {
    kind: "BasicType",
    name: "void",
    genericArgs: [],
    pointerDepth: 0,
    arrayDimensions: [],
    location: method.location,
  };

  if (method.location && context.modules) {
    const modulePath = method.location.file;
    const moduleScope = context.modules.get(modulePath);
    if (moduleScope) {
      const signatureScope = ownerGenericParams.length
        ? new SymbolTable(moduleScope)
        : moduleScope;
      for (const parameter of ownerGenericParams) {
        signatureScope.define({
          name: parameter.name,
          kind: "TypeAlias",
          type: {
            kind: "BasicType",
            name: parameter.name,
            genericArgs: [],
            pointerDepth: 0,
            arrayDimensions: [],
            location: parameter.location ?? method.location,
          },
          declaration: {
            ...parameter,
            kind: "GenericParam",
            location: parameter.location ?? method.location,
          },
        });
      }
      const oldScope = context.currentScope;
      context.currentScope = signatureScope;
      try {
        // Resolve symbolic parameters without checking instantiated constraints;
        // declarations and concrete instantiations check those.
        return {
          returnType: context.resolveType(returnType, false),
          paramTypes: method.params.map((p) =>
            context.resolveType(p.type, false),
          ),
        };
      } finally {
        context.currentScope = oldScope;
      }
    }
  }
  return {
    returnType,
    paramTypes: method.params.map((p) => p.type),
  };
}

function packVariadicArguments(
  this: CheckerContext,
  expr: AST.CallExpr,
  funcDecl: AST.FunctionDecl,
  funcType: AST.FunctionTypeNode,
): void {
  if (!funcType.isVariadic) return;
  if ((expr as any).variadicPacked) return;
  (expr as any).variadicPacked = true;

  const paramCount = funcDecl.params.length;
  // Expecting (..., variadic) - variadic is always last
  let fixedParamCount = paramCount - 1;

  // Special case for externs or functions where count is explicit in declaration
  if (paramCount > 0) {
    const lastParam = funcDecl.params[paramCount - 1];
    if (lastParam && !lastParam.isVariadic) {
      // Assume (..., variadic, count)
      fixedParamCount = paramCount - 2;
    }
  }

  if (fixedParamCount >= 0) {
    const variadicArgs = expr.args.slice(fixedParamCount);
    const fixedArgs = expr.args.slice(0, fixedParamCount);
    // Use specialized type from funcType if available, otherwise fallback to decl type
    const specializedVariadicType =
      fixedParamCount < funcType.paramTypes.length
        ? funcType.paramTypes[fixedParamCount]!
        : funcDecl.params[fixedParamCount]!.type;

    const variadicElementType =
      specializedVariadicType.kind === "BasicType" &&
      specializedVariadicType.pointerDepth > 0
        ? {
            ...specializedVariadicType,
            pointerDepth: specializedVariadicType.pointerDepth - 1,
          }
        : specializedVariadicType;
    for (const argument of variadicArgs) {
      this.checkIntegerConstantRange(argument, variadicElementType);
    }

    let packedArgs: AST.Expression[] = variadicArgs;

    // Check if Heterogeneous (Any) - Use specialized type to detect T=Any
    const specializedBasic =
      specializedVariadicType.kind === "BasicType"
        ? (specializedVariadicType as AST.BasicTypeNode)
        : undefined;

    const isVariadicAny =
      specializedBasic &&
      specializedBasic.name === "Any" &&
      // If from decl, check isVariadic. If from specialized type, isVariadic flag might be missing on TypeNode,
      // but we know we are operating on the variadic param slot.
      true;

    // Also check for explicit *Any (e.g. T=*Any or Any*)
    const isExplicitAnyPtr =
      specializedBasic &&
      specializedBasic.name === "Any" &&
      specializedBasic.pointerDepth === 1;

    if (isVariadicAny || isExplicitAnyPtr) {
      packedArgs = variadicArgs.map((arg) => {
        // Create Cast<Any>(arg) expression
        const anyType: AST.BasicTypeNode = {
          kind: "BasicType",
          name: "Any",
          genericArgs: [],
          pointerDepth: 0,
          arrayDimensions: [],
          location: arg.location,
        };

        return {
          kind: "Cast",
          targetType: anyType,
          expression: arg,
          location: arg.location,
          resolvedType: anyType,
        } as AST.CastExpr;
      });
    }

    const arrayLiteral: AST.ArrayLiteralExpr = {
      kind: "ArrayLiteral",
      elements: packedArgs,
      location: expr.location,
      resolvedType: {
        ...(specializedVariadicType as AST.BasicTypeNode), // preserve type info
        kind: "BasicType",
        name: (specializedVariadicType as AST.BasicTypeNode).name,
        genericArgs:
          (specializedVariadicType as AST.BasicTypeNode).genericArgs || [],
        pointerDepth: Math.max(
          0,
          ((specializedVariadicType as AST.BasicTypeNode).pointerDepth || 0) -
            1,
        ),
        arrayDimensions: [variadicArgs.length],
        location: expr.location,
      },
    };

    let argsPtrExpr: AST.Expression;

    // Determine the element type for the pointer
    const elementType = specializedVariadicType;
    const pointerType: AST.TypeNode = isExplicitAnyPtr
      ? specializedVariadicType
      : ({
          ...elementType,
          pointerDepth: (elementType as AST.BasicTypeNode).pointerDepth + 1,
        } as AST.TypeNode);

    if (packedArgs.length === 0) {
      // Cast 0 to *T
      argsPtrExpr = {
        kind: "Cast",
        targetType: pointerType,
        expression: {
          kind: "Literal",
          value: 0n,
          raw: "0",
          type: "number",
          location: expr.location,
          resolvedType: {
            kind: "BasicType",
            name: "int",
            genericArgs: [],
            pointerDepth: 0,
            arrayDimensions: [],
            location: expr.location,
          },
        },
        location: expr.location,
        resolvedType: pointerType,
      };
    } else {
      // Pass the owned pack through normal array-to-pointer conversion.
      // A source-level &temporary[0] is deliberately not an addressable place.
      argsPtrExpr = arrayLiteral;
    }

    // Count literal
    const countLiteral: AST.LiteralExpr = {
      kind: "Literal",
      value: BigInt(variadicArgs.length),
      raw: variadicArgs.length.toString(),
      type: "number",
      location: expr.location,
      resolvedType: {
        kind: "BasicType",
        name: "int",
        genericArgs: [],
        pointerDepth: 0,
        arrayDimensions: [],
        location: expr.location,
      },
    };

    expr.args = [...fixedArgs, argsPtrExpr, countLiteral];
    expr.variadicPacked = true;
  }
}
