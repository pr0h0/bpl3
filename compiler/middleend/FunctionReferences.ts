import * as AST from "../common/AST";
import { CompilerError } from "../common/CompilerError";
import { GENERIC_ARITY_MISMATCH_CODE } from "./TypeCheckerBase";
import type { CheckerContext } from "./CheckerContext";
import type { Symbol, SymbolTable } from "./SymbolTable";

/**
 * The function `lib.make` names through an imported module. The module
 * expression is checked, so its name counts as used.
 */
export function moduleFunction(
  context: CheckerContext,
  expr: AST.Expression,
): Symbol | undefined {
  if (expr.kind !== "Member") return undefined;
  let root = expr.object;
  while (root.kind === "Member") root = root.object;
  if (
    root.kind !== "Identifier" ||
    context.currentScope.resolve(root.name)?.kind !== "Module"
  )
    return undefined;
  const objectType = context.checkExpression(expr.object) as
    { kind: string; moduleScope?: SymbolTable } | undefined;
  if (objectType?.kind !== "ModuleType") return undefined;
  const symbol = objectType.moduleScope?.resolve(expr.property);
  return symbol?.kind === "Function" ? symbol : undefined;
}

/** The function an expression names directly or through a module. */
export function namedFunction(
  context: CheckerContext,
  expr: AST.Expression,
): Symbol | undefined {
  if (expr.kind !== "Identifier") return moduleFunction(context, expr);
  const symbol = context.currentScope.resolve(expr.name);
  return symbol?.kind === "Function" ? symbol : undefined;
}

/**
 * The first constraint (`<T: Spec>`) that `args` break, which are the type
 * arguments for `params` in order. Every way to instantiate a generic function
 * checks this, or its body would be generated for a type without the spec's
 * methods.
 */
export function constraintViolation(
  context: Pick<
    CheckerContext,
    "substituteType" | "areTypesCompatible" | "formatDiagnosticType"
  >,
  params: readonly AST.GenericParam[],
  args: readonly AST.TypeNode[],
  location: AST.ASTNode["location"],
): CompilerError | undefined {
  const map = new Map<string, AST.TypeNode>();
  for (const [index, param] of params.entries()) {
    const arg = args[index];
    if (!arg) return undefined;
    map.set(param.name, arg);
    if (!param.constraint) continue;
    const constraint = context.substituteType(param.constraint, map);
    if (!context.areTypesCompatible(constraint, arg, false))
      return new CompilerError(
        `Type argument '${context.formatDiagnosticType(arg)}' does not satisfy constraint '${context.formatDiagnosticType(constraint)}'`,
        "Ensure the type argument satisfies the constraint.",
        location,
      );
  }
  return undefined;
}

/** Whether `type` is the signature a destination declares for a function value. */
export function matchesFunctionTarget(
  context: CheckerContext,
  type: AST.TypeNode | undefined,
  wanted: AST.FunctionTypeNode | AST.LambdaTypeNode,
): boolean {
  if (type?.kind !== "FunctionType") return false;
  const resolved = context.resolveType(type, false);
  return (
    resolved.kind === "FunctionType" &&
    resolved.paramTypes.length === wanted.paramTypes.length &&
    resolved.paramTypes.every((param, index) =>
      context.areTypesExactMatch(param, wanted.paramTypes[index]!),
    ) &&
    context.areTypesExactMatch(resolved.returnType, wanted.returnType)
  );
}

/**
 * The function a name means where it is used: for an overloaded name used as
 * a value, the overload whose signature the destination declares (R-FN-7). A
 * generic function cannot be a value without type arguments (R-FN-8).
 */
export function selectFunctionReference(
  context: CheckerContext,
  symbol: Symbol,
  expr: AST.Expression,
  name: string,
): Symbol {
  const wanted = context.functionValueTargets.get(expr);
  const selected =
    (wanted && symbol.overloads?.length
      ? [symbol, ...symbol.overloads].find((candidate) =>
          matchesFunctionTarget(context, candidate.type, wanted),
        )
      : undefined) ?? symbol;

  const genericParams =
    selected.declaration?.kind === "FunctionDecl"
      ? (selected.declaration as AST.FunctionDecl).genericParams
      : undefined;
  if (
    genericParams?.length &&
    !context.instantiatedGenericReferences.has(expr)
  ) {
    // Nothing would instantiate it, so there is no function to point at.
    throw new CompilerError(
      `Generic function '${name}' needs type arguments to be used as a value`,
      `Instantiate it explicitly, for example '${name}<${genericParams
        .map(() => "int")
        .join(", ")}>'.`,
      expr.location,
      GENERIC_ARITY_MISMATCH_CODE,
    );
  }
  return selected;
}
