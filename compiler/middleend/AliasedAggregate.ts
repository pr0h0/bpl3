import type * as AST from "../common/AST";
import { CompilerError } from "../common/CompilerError";
import { nominalType } from "./TypeUtils";
import type { CheckerContext } from "./CheckerContext";
import type { Symbol } from "./SymbolTable";
import { GENERIC_ARITY_MISMATCH_CODE } from "./TypeCheckerBase";

/** The type an alias name stands for in an expression such as `Alias.make`. */
interface AliasMetaType {
  readonly kind: "MetaType";
  readonly type: AST.BasicTypeNode;
  /** A generic alias, which `Alias<int>` still has to instantiate. */
  readonly genericAlias?: Symbol;
  readonly location: AST.ASTNode["location"];
}

/**
 * What an alias of a struct or enum names in an expression. A generic alias
 * without type arguments names the bare type, whose arguments the context
 * supplies.
 */
export function aliasMetaType(
  this: CheckerContext,
  symbol: Symbol,
  location: AST.ASTNode["location"],
): AliasMetaType | undefined {
  const aggregate = resolveAliasedAggregate.call(this, symbol);
  if (aggregate)
    return {
      kind: "MetaType",
      type: { ...aggregate.type, location },
      location,
    };
  const alias = symbol.declaration as AST.TypeAliasDecl | undefined;
  if (symbol.kind !== "TypeAlias" || !alias?.genericParams?.length)
    return undefined;
  const type = symbol.type ?? alias.type;
  const declaration =
    type.kind === "BasicType" && type.pointerDepth === 0
      ? aggregateDeclaration.call(this, symbol, type)
      : undefined;
  return (
    declaration && {
      kind: "MetaType",
      type: nominalType(declaration, [], location),
      genericAlias: symbol,
      location,
    }
  );
}

function aggregateDeclaration(
  this: CheckerContext,
  symbol: Symbol,
  type: AST.BasicTypeNode,
): AST.StructDecl | AST.EnumDecl | undefined {
  if (type.arrayDimensions.length !== 0) return undefined;
  const declaration: AST.ASTNode | undefined =
    type.resolvedDeclaration ??
    (symbol.moduleScope ?? this.currentScope).resolve(type.name)?.declaration;
  return declaration?.kind === "StructDecl" || declaration?.kind === "EnumDecl"
    ? (declaration as AST.StructDecl | AST.EnumDecl)
    : undefined;
}

/**
 * The struct or enum an alias stands for, with the type arguments the alias
 * gives it (`type Ints = Box<int>;`), or undefined. A generic alias needs its
 * own arguments; without any it stands for no particular type.
 */
export function resolveAliasedAggregate(
  this: CheckerContext,
  symbol: Symbol,
  typeArguments: readonly AST.TypeNode[] = [],
  location?: AST.ASTNode["location"],
):
  | { type: AST.BasicTypeNode; declaration: AST.StructDecl | AST.EnumDecl }
  | undefined {
  const alias = symbol.declaration as AST.TypeAliasDecl | undefined;
  if (
    symbol.kind !== "TypeAlias" ||
    alias?.kind !== "TypeAlias" ||
    alias.type === undefined
  )
    return undefined;
  const parameters = alias.genericParams ?? [];
  if (parameters.length !== typeArguments.length) {
    if (typeArguments.length === 0) return undefined;
    throw new CompilerError(
      `Type alias '${alias.name}' expects ${parameters.length} type arguments, but got ${typeArguments.length}`,
      parameters.length === 0
        ? "Remove the type arguments."
        : "Provide one argument for each type parameter of the alias.",
      location ?? alias.location,
      GENERIC_ARITY_MISMATCH_CODE,
    );
  }
  // The symbol's type was resolved where the alias is declared, so it knows
  // its declaration even when this module does not import the aliased name.
  let target = symbol.type ?? alias.type;
  for (const argument of typeArguments) this.ensureKnownType(argument);
  if (parameters.length > 0)
    target = this.substituteType(
      target,
      new Map(
        parameters.map((param, index) => [param.name, typeArguments[index]!]),
      ),
    );
  const resolved = this.resolveType(target, parameters.length > 0);
  if (resolved.kind !== "BasicType" || resolved.pointerDepth !== 0)
    return undefined;
  const aggregate = aggregateDeclaration.call(this, symbol, resolved);
  if (!aggregate) return undefined;
  return {
    type: { ...resolved, resolvedDeclaration: aggregate },
    declaration: aggregate,
  };
}
