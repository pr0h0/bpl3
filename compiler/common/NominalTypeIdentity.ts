import type * as AST from "./AST";

/** Nominal declarations can be reparsed by separate import graphs. Compare
 * their source identity as well as object identity, rather than a bare name.
 */
function areDistinctDeclarations(a: AST.ASTNode, b: AST.ASTNode): boolean {
  if (a === b) return false;
  const nominal = (node: AST.ASTNode) =>
    node.kind === "StructDecl" ||
    node.kind === "EnumDecl" ||
    node.kind === "SpecDecl";
  if (!nominal(a) || !nominal(b)) return false;
  return (
    a.kind !== b.kind ||
    a.location.file !== b.location.file ||
    a.location.startLine !== b.location.startLine ||
    a.location.startColumn !== b.location.startColumn
  );
}

export function haveDistinctNominalDeclarations(
  left: AST.BasicTypeNode,
  right: AST.BasicTypeNode,
): boolean {
  const a = left.resolvedDeclaration;
  const b = right.resolvedDeclaration;
  return a !== undefined && b !== undefined && areDistinctDeclarations(a, b);
}

/**
 * Whether both types name one declaration. Modules may declare different types
 * under one name, so the name alone decides only for types without one.
 */
export function namesSameType(
  left: AST.BasicTypeNode,
  right: AST.BasicTypeNode,
): boolean {
  return (
    left.name === right.name && !haveDistinctNominalDeclarations(left, right)
  );
}

/** Whether a resolved type is the one `declaration` declares. */
export function namesDeclaration(
  type: AST.BasicTypeNode,
  declaration: AST.StructDecl | AST.EnumDecl | AST.SpecDecl,
): boolean {
  return (
    type.name === declaration.name &&
    (type.resolvedDeclaration === undefined ||
      !areDistinctDeclarations(type.resolvedDeclaration, declaration))
  );
}

/** The type `declaration` declares, whatever name an expression used for it. */
export function nominalType(
  declaration: AST.StructDecl | AST.EnumDecl | AST.SpecDecl,
  genericArgs: AST.TypeNode[],
  location: AST.ASTNode["location"],
): AST.BasicTypeNode {
  return {
    kind: "BasicType",
    name: declaration.name,
    genericArgs,
    pointerDepth: 0,
    arrayDimensions: [],
    location,
    resolvedDeclaration: declaration,
  };
}
