import type * as AST from "../common/AST";
import type { CheckerContext } from "./CheckerContext";
import type { Symbol } from "./SymbolTable";

/**
 * The struct or enum a non-generic alias stands for, with the type arguments
 * the alias gives it (`type Ints = Box<int>;`), or undefined.
 */
export function resolveAliasedAggregate(
  this: CheckerContext,
  symbol: Symbol,
):
  | { type: AST.BasicTypeNode; declaration: AST.StructDecl | AST.EnumDecl }
  | undefined {
  const alias = symbol.declaration as AST.TypeAliasDecl | undefined;
  if (
    symbol.kind !== "TypeAlias" ||
    alias?.kind !== "TypeAlias" ||
    alias.type === undefined ||
    (alias.genericParams?.length ?? 0) > 0
  )
    return undefined;
  // The symbol's type was resolved where the alias is declared, so it knows
  // its declaration even when this module does not import the aliased name.
  const resolved = this.resolveType(symbol.type ?? alias.type, false);
  if (
    resolved.kind !== "BasicType" ||
    resolved.pointerDepth !== 0 ||
    resolved.arrayDimensions.length !== 0
  )
    return undefined;
  const declaration: AST.ASTNode | undefined =
    resolved.resolvedDeclaration ??
    (symbol.moduleScope ?? this.currentScope).resolve(resolved.name)
      ?.declaration;
  if (declaration?.kind !== "StructDecl" && declaration?.kind !== "EnumDecl")
    return undefined;
  const aggregate = declaration as AST.StructDecl | AST.EnumDecl;
  return {
    type: { ...resolved, resolvedDeclaration: aggregate },
    declaration: aggregate,
  };
}
