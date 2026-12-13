import type * as AST from "../common/AST";

function isStringAlias(type: AST.BasicTypeNode): boolean {
  const seen = new Set<AST.TypeNode>();
  let current: AST.TypeNode | undefined = type;
  while (current?.kind === "BasicType" && !seen.has(current)) {
    if (current.aliasDeclaration?.name === "string") return true;
    seen.add(current);
    current = current.aliasTarget;
  }
  return false;
}

/** User-facing spelling only; never use this for type identity or runtime IDs. */
export function formatDiagnosticType(type: AST.TypeNode | undefined): string {
  if (!type) return "unknown";
  if (type.kind === "MetaType")
    return `type of ${formatDiagnosticType(type.type)}`;

  const dimensions = (type.arrayDimensions ?? [])
    .map((dimension) => `[${dimension === null ? "" : dimension}]`)
    .join("");
  const qualifier = type.isConst ? "const " : "";
  let body: string;
  switch (type.kind) {
    case "BasicType": {
      let name = type.name === "i1" ? "bool" : type.name;
      let pointers = type.pointerDepth;
      // The checker resolves string to a pointer to signed 8-bit characters.
      if (
        name === "i8" &&
        isStringAlias(type) &&
        pointers > 0 &&
        !type.isPointerToArray
      ) {
        name = "string";
        pointers--;
      }
      body = "*".repeat(pointers) + name;
      if (type.genericArgs.length)
        body += `<${type.genericArgs.map(formatDiagnosticType).join(", ")}>`;
      if (type.isPointerToArray && pointers > 0) body = `(${body})`;
      break;
    }
    case "FunctionType":
    case "LambdaType": {
      const kind = type.kind === "FunctionType" ? "Func" : "Lambda";
      const params = type.paramTypes.map(formatDiagnosticType);
      // A variadic function value differs from the same non-variadic
      // signature; show it, or the mismatch reads "Func<..> to Func<..>".
      if (type.kind === "FunctionType" && type.isVariadic) params.push("...");
      body = `${kind}<${formatDiagnosticType(type.returnType)}>(${params.join(", ")})`;
      break;
    }
    case "TupleType":
      body = `(${type.types.map(formatDiagnosticType).join(", ")})`;
      break;
    default:
      body = "unknown";
  }
  return qualifier + body + dimensions;
}

/** Declaration sites of the named types in `type`, in spelling order. */
function declarationSites(
  type: AST.TypeNode | undefined,
): (AST.ASTNode["location"] | undefined)[] {
  if (!type) return [];
  switch (type.kind) {
    case "BasicType":
      return [
        type.resolvedDeclaration?.location,
        ...type.genericArgs.flatMap(declarationSites),
      ];
    case "FunctionType":
    case "LambdaType":
      return [
        ...declarationSites(type.returnType),
        ...type.paramTypes.flatMap(declarationSites),
      ];
    case "TupleType":
      return type.types.flatMap(declarationSites);
    case "MetaType":
      return declarationSites(type.type);
    default:
      return [];
  }
}

/**
 * Spell two types for one diagnostic. Different types that spell the same,
 * such as same-named structs from two modules, also name where the first
 * differing type is declared.
 */
export function formatDiagnosticTypePair(
  first: AST.TypeNode | undefined,
  second: AST.TypeNode | undefined,
): [string, string] {
  const left = formatDiagnosticType(first);
  const right = formatDiagnosticType(second);
  if (left !== right) return [left, right];
  const firstSites = declarationSites(first);
  const secondSites = declarationSites(second);
  for (let i = 0; i < Math.min(firstSites.length, secondSites.length); i++) {
    const a = firstSites[i];
    const b = secondSites[i];
    if (
      a &&
      b &&
      (a.file !== b.file ||
        a.startLine !== b.startLine ||
        a.startColumn !== b.startColumn)
    ) {
      // The file name, as diagnostic headers show it.
      const site = (at: NonNullable<typeof a>) =>
        `${at.file.split(/[\\/]/).pop()}:${at.startLine}:${at.startColumn}`;
      return [
        `${left} (declared at ${site(a)})`,
        `${right} (declared at ${site(b)})`,
      ];
    }
  }
  return [left, right];
}
