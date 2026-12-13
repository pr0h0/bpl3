import { OWNING_VALUE_COPIED_CODE, owningCopyError } from "./OwningCopyError";
import { formatDiagnosticType } from "./DiagnosticTypeFormatter";
import {
  applyAliasValueModifiers,
  TYPE_ALIAS_POINTER_UNSUPPORTED_CODE,
} from "../common/TypeAliasModifiers";
/**
 * TypeCheckerBase - Base class with shared state and utility methods for type checking
 * This class provides the foundation for modular type checking with separate
 * expression and statement checkers.
 */

import * as AST from "../common/AST";
import { PRIMITIVE_NAMES } from "../common/PrimitiveTypes";
import { CompilerError, type SourceLocation } from "../common/CompilerError";
import { TokenType } from "../frontend/TokenType";
import { LinkerSymbolTable } from "./LinkerSymbolTable";
import { type Symbol, type SymbolKind, SymbolTable } from "./SymbolTable";
import {
  initializeBuiltinsInScope,
  PRIMITIVE_STRUCT_MAP,
} from "./BuiltinTypes";
import {
  TypeUtils,
  arrayCastAllowance,
  namesDeclaration,
  namesSameType,
  TypeSubstitution,
  NUMERIC_TYPES,
  TYPE_ALIASES,
} from "./TypeUtils";
import {
  areArrayDimensionsAssignable,
  areArrayDimensionsExactlyEqual,
  isImplicitIntegerToBool,
  lowerImplicitConversion,
} from "./lowering/ImplicitConversions";
import { getArrayAliasPointer } from "../common/ArrayAliasPointer";
import { isConstantArrayStorage } from "../common/ArrayElementStorage";

function formatSymbolKind(kind: SymbolKind): string {
  return kind === "TypeAlias" ? "type alias" : kind.toLowerCase();
}

export const SYMBOL_ALREADY_DEFINED_CODE = "BPL_SYMBOL_ALREADY_DEFINED";
export const TYPE_RECURSION_CYCLE_CODE = "BPL_TYPE_RECURSION_CYCLE";
export const UNUSED_VARIABLE_CODE = "BPL_UNUSED_VARIABLE";
export const SWITCH_CASE_DUPLICATE_CODE = "BPL_SWITCH_CASE_DUPLICATE";
export const SWITCH_CASE_TERMINATOR_MISSING_CODE =
  "BPL_SWITCH_CASE_TERMINATOR_MISSING";
export const ASM_FLAVOR_UNKNOWN_CODE = "BPL_ASM_FLAVOR_UNKNOWN";
export const INCREMENT_OPERAND_TYPE_MISMATCH_CODE =
  "BPL_INCREMENT_OPERAND_TYPE_MISMATCH";
export const GENERIC_ARITY_MISMATCH_CODE = "BPL_GENERIC_ARITY_MISMATCH";
export const TYPE_NOT_FOUND_CODE = "BPL_TYPE_NOT_FOUND";
export const CAPTURED_VALUE_ASSIGNED_CODE = "BPL_CAPTURED_VALUE_ASSIGNED";
export const AUTO_DESTROY_ENUM_PAYLOAD_CODE = "BPL_AUTO_DESTROY_ENUM_PAYLOAD";
export const SYMBOL_NOT_FOUND_CODE = "BPL_SYMBOL_NOT_FOUND";
export const VOID_TYPE_INVALID_CODE = "BPL_VOID_TYPE_INVALID";
export const GLOBAL_INITIALIZER_NOT_CONSTANT_CODE =
  "BPL_GLOBAL_INITIALIZER_NOT_CONSTANT";
export const VARIADIC_METHOD_UNSUPPORTED_CODE =
  "BPL_VARIADIC_METHOD_UNSUPPORTED";
export const VARIADIC_ELEMENT_TYPE_UNSUPPORTED_CODE =
  "BPL_VARIADIC_ELEMENT_TYPE_UNSUPPORTED";
export const BUILTIN_TYPE_REDEFINITION_CODE = "BPL_BUILTIN_TYPE_REDEFINITION";
export const ARRAY_SIZE_INVALID_CODE = "BPL_ARRAY_SIZE_INVALID";
export const RETURN_TYPE_MISMATCH_CODE = "BPL_RETURN_TYPE_MISMATCH";
export const RETURN_ARRAY_VIEW_ESCAPES_CODE = "BPL_RETURN_ARRAY_VIEW_ESCAPES";
export const ASSIGNMENT_TYPE_MISMATCH_CODE = "BPL_ASSIGNMENT_TYPE_MISMATCH";
export const VARIABLE_TYPE_ANNOTATION_MISSING_CODE =
  "BPL_VARIABLE_TYPE_ANNOTATION_MISSING";
export const VARIABLE_REDECLARATION_CODE = "BPL_VARIABLE_REDECLARATION";
export const INTEGER_LITERAL_OVERFLOW_CODE = "BPL_INTEGER_LITERAL_OVERFLOW";
export const ASSIGNMENT_TARGET_CONSTANT_CODE = "BPL_ASSIGNMENT_TARGET_CONSTANT";
export const ASSIGNMENT_TARGET_INVALID_CODE = "BPL_ASSIGNMENT_TARGET_INVALID";
export const TUPLE_DESTRUCTURE_TARGET_INVALID_CODE =
  "BPL_TUPLE_DESTRUCTURE_TARGET_INVALID";
export const CONDITION_TYPE_MISMATCH_CODE = "BPL_CONDITION_TYPE_MISMATCH";
export const TERNARY_BRANCH_TYPE_MISMATCH_CODE =
  "BPL_TERNARY_BRANCH_TYPE_MISMATCH";
export const SWITCH_VALUE_TYPE_MISMATCH_CODE = "BPL_SWITCH_VALUE_TYPE_MISMATCH";
export const SWITCH_CASE_TYPE_MISMATCH_CODE = "BPL_SWITCH_CASE_TYPE_MISMATCH";
export const SWITCH_CASE_VALUE_NOT_CONSTANT_CODE =
  "BPL_SWITCH_CASE_VALUE_NOT_CONSTANT";
export const CALL_TARGET_NOT_CALLABLE_CODE = "BPL_CALL_TARGET_NOT_CALLABLE";
export const CALL_ARGUMENT_COUNT_MISMATCH_CODE =
  "BPL_CALL_ARGUMENT_COUNT_MISMATCH";
export const CALL_ARGUMENT_TYPE_MISMATCH_CODE =
  "BPL_CALL_ARGUMENT_TYPE_MISMATCH";
export const ENUM_VARIANT_ARGUMENT_COUNT_MISMATCH_CODE =
  "BPL_ENUM_VARIANT_ARGUMENT_COUNT_MISMATCH";
export const ENUM_VARIANT_ARGUMENT_TYPE_MISMATCH_CODE =
  "BPL_ENUM_VARIANT_ARGUMENT_TYPE_MISMATCH";
export const ENUM_VARIANT_FIELD_UNKNOWN_CODE = "BPL_ENUM_VARIANT_FIELD_UNKNOWN";
export const ENUM_VARIANT_FIELD_TYPE_MISMATCH_CODE =
  "BPL_ENUM_VARIANT_FIELD_TYPE_MISMATCH";
export const INTRINSIC_GENERIC_ARITY_MISMATCH_CODE =
  "BPL_INTRINSIC_GENERIC_ARITY_MISMATCH";
export const INTRINSIC_ARGUMENT_COUNT_MISMATCH_CODE =
  "BPL_INTRINSIC_ARGUMENT_COUNT_MISMATCH";
export const MATCH_EXHAUSTIVENESS_MISMATCH_CODE =
  "BPL_MATCH_EXHAUSTIVENESS_MISMATCH";
export const MATCH_TUPLE_PATTERN_TYPE_MISMATCH_CODE =
  "BPL_MATCH_TUPLE_PATTERN_TYPE_MISMATCH";
export const MATCH_TUPLE_PATTERN_ARITY_MISMATCH_CODE =
  "BPL_MATCH_TUPLE_PATTERN_ARITY_MISMATCH";
export const MATCH_LITERAL_PATTERN_TYPE_MISMATCH_CODE =
  "BPL_MATCH_LITERAL_PATTERN_TYPE_MISMATCH";
export const TYPE_QUERY_ENUM_NOT_FOUND_CODE = "BPL_TYPE_QUERY_ENUM_NOT_FOUND";
export const TYPE_QUERY_TYPE_NOT_FOUND_CODE = "BPL_TYPE_QUERY_TYPE_NOT_FOUND";
export const BREAK_OUTSIDE_CONTEXT_CODE = "BPL_BREAK_OUTSIDE_CONTEXT";
export const CONTINUE_OUTSIDE_LOOP_CODE = "BPL_CONTINUE_OUTSIDE_LOOP";
export const FALLTHROUGH_OUTSIDE_SWITCH_CODE = "BPL_FALLTHROUGH_OUTSIDE_SWITCH";
export const DEFER_RETURN_VALUE_INVALID_CODE = "BPL_DEFER_RETURN_VALUE_INVALID";
export const POINTER_ARITHMETIC_VOID_CODE = "BPL_POINTER_ARITHMETIC_VOID";
export const POINTER_DIFFERENCE_TYPE_MISMATCH_CODE =
  "BPL_POINTER_DIFFERENCE_TYPE_MISMATCH";
export const DIVISION_BY_ZERO_CODE = "BPL_DIVISION_BY_ZERO";
export const SHIFT_COUNT_INVALID_CODE = "BPL_SHIFT_COUNT_INVALID";
export const STRING_CONCAT_UNSUPPORTED_CODE = "BPL_STRING_CONCAT_UNSUPPORTED";
export const LOGICAL_OPERAND_TYPE_MISMATCH_CODE =
  "BPL_LOGICAL_OPERAND_TYPE_MISMATCH";
export const COMPARISON_TYPE_MISMATCH_CODE = "BPL_COMPARISON_TYPE_MISMATCH";
export const BITWISE_OPERAND_TYPE_MISMATCH_CODE =
  "BPL_BITWISE_OPERAND_TYPE_MISMATCH";
export const MODULO_OPERAND_TYPE_MISMATCH_CODE =
  "BPL_MODULO_OPERAND_TYPE_MISMATCH";
export const BINARY_OPERAND_TYPE_MISMATCH_CODE =
  "BPL_BINARY_OPERAND_TYPE_MISMATCH";
export const ARITHMETIC_OPERAND_TYPE_MISMATCH_CODE =
  "BPL_ARITHMETIC_OPERAND_TYPE_MISMATCH";
export const DEREFERENCE_TARGET_INVALID_CODE = "BPL_DEREFERENCE_TARGET_INVALID";
export const ADDRESS_OF_CONSTANT_CODE = "BPL_ADDRESS_OF_CONSTANT";
export const ADDRESS_OF_TARGET_INVALID_CODE = "BPL_ADDRESS_OF_TARGET_INVALID";
export const LOGICAL_NOT_OPERAND_TYPE_MISMATCH_CODE =
  "BPL_LOGICAL_NOT_OPERAND_TYPE_MISMATCH";
export const EXCEPTION_TYPE_UNSUPPORTED_CODE = "BPL_EXCEPTION_TYPE_UNSUPPORTED";
export const METHOD_RECEIVER_TYPE_MISMATCH_CODE =
  "BPL_METHOD_RECEIVER_TYPE_MISMATCH";
export const BITWISE_NOT_OPERAND_TYPE_MISMATCH_CODE =
  "BPL_BITWISE_NOT_OPERAND_TYPE_MISMATCH";
export const UNARY_NEGATION_OPERAND_TYPE_MISMATCH_CODE =
  "BPL_UNARY_NEGATION_OPERAND_TYPE_MISMATCH";
export const UNARY_PLUS_UNSUPPORTED_CODE = "BPL_UNARY_PLUS_UNSUPPORTED";
export const ARRAY_INDEX_TYPE_MISMATCH_CODE = "BPL_ARRAY_INDEX_TYPE_MISMATCH";
export const POINTER_INDEX_TYPE_MISMATCH_CODE =
  "BPL_POINTER_INDEX_TYPE_MISMATCH";
export const INDEX_TARGET_NOT_INDEXABLE_CODE = "BPL_INDEX_TARGET_NOT_INDEXABLE";
export const ARRAY_LITERAL_TYPE_MISMATCH_CODE =
  "BPL_ARRAY_LITERAL_TYPE_MISMATCH";
export const CAST_INTEGER_TO_STRING_CODE = "BPL_CAST_INTEGER_TO_STRING";
export const CAST_INVALID_CODE = "BPL_CAST_INVALID";
export const SIZEOF_VOID_INVALID_CODE = "BPL_SIZEOF_VOID_INVALID";
export const STATIC_MEMBER_NOT_FOUND_CODE = "BPL_STATIC_MEMBER_NOT_FOUND";
export const INSTANCE_METHOD_NOT_COMPATIBLE_CODE =
  "BPL_INSTANCE_METHOD_NOT_COMPATIBLE";
export const TUPLE_INDEX_INVALID_CODE = "BPL_TUPLE_INDEX_INVALID";
export const MEMBER_NOT_FOUND_CODE = "BPL_MEMBER_NOT_FOUND";
export const STRUCT_LITERAL_UNKNOWN_STRUCT_CODE =
  "BPL_STRUCT_LITERAL_UNKNOWN_STRUCT";
export const STRUCT_LITERAL_FIELD_MISSING_CODE =
  "BPL_STRUCT_LITERAL_FIELD_MISSING";
export const STRUCT_LITERAL_FIELD_DUPLICATE_CODE =
  "BPL_STRUCT_LITERAL_FIELD_DUPLICATE";
export const STRUCT_LITERAL_FIELD_UNKNOWN_CODE =
  "BPL_STRUCT_LITERAL_FIELD_UNKNOWN";
export const STRUCT_LITERAL_FIELD_TYPE_MISMATCH_CODE =
  "BPL_STRUCT_LITERAL_FIELD_TYPE_MISMATCH";
export const FUNCTION_ATTRIBUTE_UNKNOWN_CODE = "BPL_FUNCTION_ATTRIBUTE_UNKNOWN";
export const FUNCTION_ATTRIBUTE_DUPLICATE_CODE =
  "BPL_FUNCTION_ATTRIBUTE_DUPLICATE";
export const FUNCTION_ATTRIBUTE_CONFLICT_CODE =
  "BPL_FUNCTION_ATTRIBUTE_CONFLICT";
export const FUNCTION_ATTRIBUTE_PARAMETER_INVALID_CODE =
  "BPL_FUNCTION_ATTRIBUTE_PARAMETER_INVALID";
export const FUNCTION_ATTRIBUTE_NORETURN_RETURN_TYPE_MISMATCH_CODE =
  "BPL_FUNCTION_ATTRIBUTE_NORETURN_RETURN_TYPE_MISMATCH";
export const FUNCTION_ATTRIBUTE_AUTO_DESTROY_CONTEXT_INVALID_CODE =
  "BPL_FUNCTION_ATTRIBUTE_AUTO_DESTROY_CONTEXT_INVALID";
export const FUNCTION_ATTRIBUTE_AUTO_DESTROY_NAME_MISMATCH_CODE =
  "BPL_FUNCTION_ATTRIBUTE_AUTO_DESTROY_NAME_MISMATCH";
export const FUNCTION_ATTRIBUTE_AUTO_DESTROY_RECEIVER_MISSING_CODE =
  "BPL_FUNCTION_ATTRIBUTE_AUTO_DESTROY_RECEIVER_MISSING";
export const FUNCTION_ATTRIBUTE_AUTO_DESTROY_RECEIVER_TYPE_MISMATCH_CODE =
  "BPL_FUNCTION_ATTRIBUTE_AUTO_DESTROY_RECEIVER_TYPE_MISMATCH";
export const FUNCTION_ATTRIBUTE_AUTO_DESTROY_RETURN_TYPE_MISMATCH_CODE =
  "BPL_FUNCTION_ATTRIBUTE_AUTO_DESTROY_RETURN_TYPE_MISMATCH";

export const TYPE_CHECKER_FAILURE_CODES = [
  TYPE_ALIAS_POINTER_UNSUPPORTED_CODE,
  GLOBAL_INITIALIZER_NOT_CONSTANT_CODE,
  VARIADIC_METHOD_UNSUPPORTED_CODE,
  SYMBOL_ALREADY_DEFINED_CODE,
  TYPE_RECURSION_CYCLE_CODE,
  GENERIC_ARITY_MISMATCH_CODE,
  TYPE_NOT_FOUND_CODE,
  SYMBOL_NOT_FOUND_CODE,
  VOID_TYPE_INVALID_CODE,
  BUILTIN_TYPE_REDEFINITION_CODE,
  ARRAY_SIZE_INVALID_CODE,
  RETURN_TYPE_MISMATCH_CODE,
  RETURN_ARRAY_VIEW_ESCAPES_CODE,
  ASSIGNMENT_TYPE_MISMATCH_CODE,
  VARIABLE_TYPE_ANNOTATION_MISSING_CODE,
  VARIABLE_REDECLARATION_CODE,
  INTEGER_LITERAL_OVERFLOW_CODE,
  ASSIGNMENT_TARGET_CONSTANT_CODE,
  ASSIGNMENT_TARGET_INVALID_CODE,
  TUPLE_DESTRUCTURE_TARGET_INVALID_CODE,
  CONDITION_TYPE_MISMATCH_CODE,
  TERNARY_BRANCH_TYPE_MISMATCH_CODE,
  SWITCH_VALUE_TYPE_MISMATCH_CODE,
  SWITCH_CASE_TYPE_MISMATCH_CODE,
  SWITCH_CASE_VALUE_NOT_CONSTANT_CODE,
  CALL_TARGET_NOT_CALLABLE_CODE,
  CALL_ARGUMENT_COUNT_MISMATCH_CODE,
  CALL_ARGUMENT_TYPE_MISMATCH_CODE,
  ENUM_VARIANT_ARGUMENT_COUNT_MISMATCH_CODE,
  ENUM_VARIANT_ARGUMENT_TYPE_MISMATCH_CODE,
  ENUM_VARIANT_FIELD_UNKNOWN_CODE,
  ENUM_VARIANT_FIELD_TYPE_MISMATCH_CODE,
  INTRINSIC_GENERIC_ARITY_MISMATCH_CODE,
  INTRINSIC_ARGUMENT_COUNT_MISMATCH_CODE,
  MATCH_EXHAUSTIVENESS_MISMATCH_CODE,
  MATCH_TUPLE_PATTERN_TYPE_MISMATCH_CODE,
  MATCH_TUPLE_PATTERN_ARITY_MISMATCH_CODE,
  MATCH_LITERAL_PATTERN_TYPE_MISMATCH_CODE,
  TYPE_QUERY_ENUM_NOT_FOUND_CODE,
  TYPE_QUERY_TYPE_NOT_FOUND_CODE,
  BREAK_OUTSIDE_CONTEXT_CODE,
  CONTINUE_OUTSIDE_LOOP_CODE,
  FALLTHROUGH_OUTSIDE_SWITCH_CODE,
  DEFER_RETURN_VALUE_INVALID_CODE,
  POINTER_ARITHMETIC_VOID_CODE,
  POINTER_DIFFERENCE_TYPE_MISMATCH_CODE,
  DIVISION_BY_ZERO_CODE,
  SHIFT_COUNT_INVALID_CODE,
  STRING_CONCAT_UNSUPPORTED_CODE,
  LOGICAL_OPERAND_TYPE_MISMATCH_CODE,
  COMPARISON_TYPE_MISMATCH_CODE,
  BITWISE_OPERAND_TYPE_MISMATCH_CODE,
  MODULO_OPERAND_TYPE_MISMATCH_CODE,
  BINARY_OPERAND_TYPE_MISMATCH_CODE,
  ARITHMETIC_OPERAND_TYPE_MISMATCH_CODE,
  DEREFERENCE_TARGET_INVALID_CODE,
  ADDRESS_OF_CONSTANT_CODE,
  ADDRESS_OF_TARGET_INVALID_CODE,
  LOGICAL_NOT_OPERAND_TYPE_MISMATCH_CODE,
  BITWISE_NOT_OPERAND_TYPE_MISMATCH_CODE,
  METHOD_RECEIVER_TYPE_MISMATCH_CODE,
  EXCEPTION_TYPE_UNSUPPORTED_CODE,
  UNARY_NEGATION_OPERAND_TYPE_MISMATCH_CODE,
  UNARY_PLUS_UNSUPPORTED_CODE,
  ARRAY_INDEX_TYPE_MISMATCH_CODE,
  POINTER_INDEX_TYPE_MISMATCH_CODE,
  INDEX_TARGET_NOT_INDEXABLE_CODE,
  ARRAY_LITERAL_TYPE_MISMATCH_CODE,
  CAST_INTEGER_TO_STRING_CODE,
  CAST_INVALID_CODE,
  SIZEOF_VOID_INVALID_CODE,
  STATIC_MEMBER_NOT_FOUND_CODE,
  INSTANCE_METHOD_NOT_COMPATIBLE_CODE,
  TUPLE_INDEX_INVALID_CODE,
  MEMBER_NOT_FOUND_CODE,
  STRUCT_LITERAL_UNKNOWN_STRUCT_CODE,
  STRUCT_LITERAL_FIELD_MISSING_CODE,
  STRUCT_LITERAL_FIELD_DUPLICATE_CODE,
  STRUCT_LITERAL_FIELD_UNKNOWN_CODE,
  STRUCT_LITERAL_FIELD_TYPE_MISMATCH_CODE,
  FUNCTION_ATTRIBUTE_UNKNOWN_CODE,
  FUNCTION_ATTRIBUTE_DUPLICATE_CODE,
  FUNCTION_ATTRIBUTE_CONFLICT_CODE,
  FUNCTION_ATTRIBUTE_PARAMETER_INVALID_CODE,
  FUNCTION_ATTRIBUTE_NORETURN_RETURN_TYPE_MISMATCH_CODE,
  FUNCTION_ATTRIBUTE_AUTO_DESTROY_CONTEXT_INVALID_CODE,
  FUNCTION_ATTRIBUTE_AUTO_DESTROY_NAME_MISMATCH_CODE,
  FUNCTION_ATTRIBUTE_AUTO_DESTROY_RECEIVER_MISSING_CODE,
  FUNCTION_ATTRIBUTE_AUTO_DESTROY_RECEIVER_TYPE_MISMATCH_CODE,
  FUNCTION_ATTRIBUTE_AUTO_DESTROY_RETURN_TYPE_MISMATCH_CODE,
] as const;

export const RESERVED_BUILTIN_TYPE_NAMES = new Set([
  ...PRIMITIVE_NAMES,
  "void",
  "null",
  "nullptr",
  "string",
  "Self",
  "TypeInfo",
  "Any",
  // The parent of every struct that has methods and names no parent.
  "Type",
]);

const STANDARD_LIBRARY_RUNTIME_ERROR_TYPES = new Set([
  "NullAccessError",
  "IndexOutOfBoundsError",
  "DivisionByZeroError",
]);

const STANDARD_LIBRARY_PRIMITIVE_WRAPPER_TYPES = new Set(
  Object.values(PRIMITIVE_STRUCT_MAP),
);

function isBplStandardLibraryModuleFile(
  filePath: string,
  moduleName: string,
): boolean {
  const sourceFile =
    filePath.indexOf("\\") === -1 ? filePath : filePath.replace(/\\/g, "/");
  const suffix = `/lib/${moduleName}.bpl`;
  return sourceFile.endsWith(suffix) || sourceFile === suffix.slice(1);
}

function cloneSimpleBuiltinAliasType(
  type: AST.BasicTypeNode,
  canonicalName: string,
): AST.BasicTypeNode {
  const cached = type.resolvedType;
  if (cached !== undefined) {
    if (cached.kind === "BasicType" && hasSameBasicShape(type, cached)) {
      return cached;
    }

    return {
      ...type,
      name: canonicalName,
      genericArgs: [],
    };
  }

  if (
    type.documentation !== undefined ||
    type.resolvedDeclaration !== undefined ||
    type.aliasDeclaration !== undefined ||
    type.variableDeclaration !== undefined ||
    type.isConst !== undefined ||
    type.isPointerToArray !== undefined
  ) {
    return {
      ...type,
      name: canonicalName,
      genericArgs: [],
    };
  }

  const resolved: AST.BasicTypeNode = {
    kind: "BasicType",
    name: canonicalName,
    genericArgs: type.genericArgs,
    pointerDepth: type.pointerDepth,
    arrayDimensions: type.arrayDimensions,
    location: type.location,
  };
  type.resolvedType = resolved;
  return resolved;
}

function hasSameBasicShape(
  type: AST.BasicTypeNode,
  resolved: AST.BasicTypeNode,
): boolean {
  if (type.pointerDepth !== resolved.pointerDepth) {
    return false;
  }

  if (type.arrayDimensions === resolved.arrayDimensions) {
    return true;
  }

  const dimensionCount = type.arrayDimensions.length;
  if (dimensionCount === 0) {
    return resolved.arrayDimensions.length === 0;
  }

  if (dimensionCount !== resolved.arrayDimensions.length) {
    return false;
  }

  for (let i = 0; i < dimensionCount; i++) {
    if (type.arrayDimensions[i] !== resolved.arrayDimensions[i]) {
      return false;
    }
  }

  return true;
}

function resolveSimpleBuiltinTypeName(name: string): string | true | undefined {
  switch (name.length) {
    case 2: {
      const c0 = name.charCodeAt(0);
      const c1 = name.charCodeAt(1);
      if (c0 === 105) {
        return c1 === 49 || c1 === 56 ? true : undefined;
      }
      return c0 === 117 && c1 === 56 ? true : undefined;
    }
    case 3: {
      const c0 = name.charCodeAt(0);
      const c1 = name.charCodeAt(1);
      const c2 = name.charCodeAt(2);
      if (c0 === 105) {
        if (c1 === 110 && c2 === 116) {
          return "i32";
        }
        return (c1 === 49 && c2 === 54) ||
          (c1 === 51 && c2 === 50) ||
          (c1 === 54 && c2 === 52)
          ? true
          : undefined;
      }
      return c0 === 117 &&
        ((c1 === 49 && c2 === 54) ||
          (c1 === 51 && c2 === 50) ||
          (c1 === 54 && c2 === 52))
        ? true
        : undefined;
    }
    case 4: {
      switch (name.charCodeAt(0)) {
        case 98:
          return name.charCodeAt(1) === 111 &&
            name.charCodeAt(2) === 111 &&
            name.charCodeAt(3) === 108
            ? "i1"
            : undefined;
        case 99:
          return name.charCodeAt(1) === 104 &&
            name.charCodeAt(2) === 97 &&
            name.charCodeAt(3) === 114
            ? "i8"
            : undefined;
        case 108:
          return name.charCodeAt(1) === 111 &&
            name.charCodeAt(2) === 110 &&
            name.charCodeAt(3) === 103
            ? "i64"
            : undefined;
        case 110:
          return name.charCodeAt(1) === 117 &&
            name.charCodeAt(2) === 108 &&
            name.charCodeAt(3) === 108
            ? true
            : undefined;
        case 117:
          return name.charCodeAt(1) === 105 &&
            name.charCodeAt(2) === 110 &&
            name.charCodeAt(3) === 116
            ? "u32"
            : undefined;
        case 118:
          return name.charCodeAt(1) === 111 &&
            name.charCodeAt(2) === 105 &&
            name.charCodeAt(3) === 100
            ? true
            : undefined;
        default:
          return undefined;
      }
    }
    case 5: {
      switch (name.charCodeAt(0)) {
        case 115:
          return name.charCodeAt(1) === 104 &&
            name.charCodeAt(2) === 111 &&
            name.charCodeAt(3) === 114 &&
            name.charCodeAt(4) === 116
            ? "i16"
            : undefined;
        case 117: {
          const c1 = name.charCodeAt(1);
          if (c1 === 99) {
            return name.charCodeAt(2) === 104 &&
              name.charCodeAt(3) === 97 &&
              name.charCodeAt(4) === 114
              ? "u8"
              : undefined;
          }
          return c1 === 108 &&
            name.charCodeAt(2) === 111 &&
            name.charCodeAt(3) === 110 &&
            name.charCodeAt(4) === 103
            ? "u64"
            : undefined;
        }
        default:
          return undefined;
      }
    }
    case 6: {
      switch (name.charCodeAt(0)) {
        case 100:
          return name.charCodeAt(1) === 111 &&
            name.charCodeAt(2) === 117 &&
            name.charCodeAt(3) === 98 &&
            name.charCodeAt(4) === 108 &&
            name.charCodeAt(5) === 101
            ? true
            : undefined;
        case 117:
          return name.charCodeAt(1) === 115 &&
            name.charCodeAt(2) === 104 &&
            name.charCodeAt(3) === 111 &&
            name.charCodeAt(4) === 114 &&
            name.charCodeAt(5) === 116
            ? "u16"
            : undefined;
        default:
          return undefined;
      }
    }
    case 7:
      return name.charCodeAt(0) === 110 &&
        name.charCodeAt(1) === 117 &&
        name.charCodeAt(2) === 108 &&
        name.charCodeAt(3) === 108 &&
        name.charCodeAt(4) === 112 &&
        name.charCodeAt(5) === 116 &&
        name.charCodeAt(6) === 114
        ? true
        : undefined;
    default:
      return undefined;
  }
}

function resolveSimpleBuiltinBasicType(
  type: AST.BasicTypeNode,
): AST.BasicTypeNode | undefined {
  if (type.genericArgs.length !== 0) {
    return undefined;
  }

  const name = type.name;
  const firstCode = name.charCodeAt(0);
  if (firstCode < 97 || firstCode > 122) {
    return undefined;
  }

  if (
    name.length === 3 &&
    firstCode === 105 &&
    name.charCodeAt(1) === 51 &&
    name.charCodeAt(2) === 50
  ) {
    return type;
  }
  if (
    name.length === 3 &&
    firstCode === 105 &&
    name.charCodeAt(1) === 110 &&
    name.charCodeAt(2) === 116
  ) {
    return cloneSimpleBuiltinAliasType(type, "i32");
  }

  const resolvedName = resolveSimpleBuiltinTypeName(name);
  if (resolvedName === undefined) {
    return undefined;
  }

  if (resolvedName !== true) {
    return cloneSimpleBuiltinAliasType(type, resolvedName);
  }

  return type;
}

/** Symbol for the declaration a type node already resolved to, if any. */
function recordedDeclarationSymbol(
  type: AST.BasicTypeNode,
): Symbol | undefined {
  const decl = type.resolvedDeclaration;
  if (!decl) return undefined;
  const kindByDeclaration: Record<string, SymbolKind> = {
    StructDecl: "Struct",
    EnumDecl: "Enum",
    SpecDecl: "Spec",
  };
  const kind = kindByDeclaration[decl.kind];
  if (!kind) return undefined;
  const declaredName = (decl as { name?: unknown }).name;
  if (typeof declaredName !== "string") return undefined;
  // Only when the node still names this declaration. `Message.Quit` records
  // the enum but names a variant, and must keep resolving by name.
  const lastPart = type.name.slice(type.name.lastIndexOf(".") + 1);
  if (lastPart !== declaredName) return undefined;
  return { name: declaredName, kind, declaration: decl } as Symbol;
}

/**
 * Alias symbols by declaration, as their own module defines them. A node
 * renamed to an alias's declared name is resolved through this wherever it is
 * read again, as `recordedDeclarationSymbol` does for structs.
 */
const aliasSymbols = new WeakMap<AST.TypeAliasDecl, Symbol>();

export function recordAliasSymbol(decl: AST.TypeAliasDecl, symbol: Symbol) {
  aliasSymbols.set(decl, symbol);
}

function recordedAliasSymbol(type: AST.BasicTypeNode): Symbol | undefined {
  const decl = type.resolvedDeclaration;
  if (decl?.kind !== "TypeAlias" || decl.name !== type.name) return undefined;
  return aliasSymbols.get(decl);
}

function canReuseResolvedBasicType(type: AST.BasicTypeNode): boolean {
  const decl = type.resolvedDeclaration;
  if (!decl) {
    return false;
  }

  if (
    type.genericArgs.length !== 0 ||
    type.aliasDeclaration ||
    type.variableDeclaration
  ) {
    return false;
  }

  if (
    decl.kind !== "StructDecl" &&
    decl.kind !== "EnumDecl" &&
    decl.kind !== "SpecDecl"
  ) {
    return false;
  }

  return type.name === decl.name && decl.genericParams.length === 0;
}

export function resolveQualifiedTypeSymbol(
  scope: SymbolTable,
  name: string,
): Symbol | undefined {
  const parts = name.split(".");
  let currentScope = scope;
  let currentSymbol: Symbol | undefined;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    currentSymbol = currentScope.resolve(part);
    if (!currentSymbol) {
      return undefined;
    }

    if (i < parts.length - 1) {
      if (!currentSymbol.moduleScope) {
        return undefined;
      }
      currentScope = currentSymbol.moduleScope;
    }
  }

  return currentSymbol;
}

/** The dotted name of an identifier or a chain of member accesses on one. */
function qualifiedExpressionName(expr: AST.Expression): string | undefined {
  if (expr.kind === "Identifier") return (expr as AST.IdentifierExpr).name;
  if (expr.kind === "Member") {
    const member = expr as AST.MemberExpr;
    const objectName = qualifiedExpressionName(member.object);
    return objectName === undefined
      ? undefined
      : `${objectName}.${member.property}`;
  }
  return undefined;
}

const EMPTY_DIRECT_STRUCT_MEMBERS: (AST.StructField | AST.FunctionDecl)[] = [];

/**
 * Base class for TypeChecker with shared state and utility methods
 */
export abstract class TypeCheckerBase {
  // ========== State ==========
  public globalScope: SymbolTable;
  public currentScope: SymbolTable;
  public currentFunctionReturnType: AST.TypeNode | undefined;
  /** Value-producing match block returns, excluding independent lambda bodies. */
  public matchYieldValues = new WeakMap<AST.BlockStmt, AST.Expression[]>();
  /** Element types for array literals stored into arrays of spec pointers. */
  public specArrayLiteralTargets = new WeakMap<
    AST.ArrayLiteralExpr,
    AST.BasicTypeNode
  >();

  /** Types that the context expects of an enum variant expression. */
  private enumValueTargets = new WeakMap<AST.Expression, AST.TypeNode>();
  /** Types that the context expects a match arm's block to yield. */
  public matchBlockTargets = new WeakMap<AST.BlockStmt, AST.TypeNode>();
  /**
   * Variants of generic enums in the current statement whose type arguments
   * neither the source, the expected type nor the payload has supplied yet.
   */
  protected openEnumValues = new Set<AST.Expression>();
  /** Matches whose arms already supplied type arguments to each other. */
  private settledMatches = new WeakSet<AST.MatchExpr>();

  /** Type arguments the expected type supplies to a variant of `enumDecl`. */
  public enumTargetArguments(
    value: AST.Expression,
    enumDecl: AST.EnumDecl,
  ): AST.TypeNode[] | undefined {
    const noted = this.enumValueTargets.get(value);
    if (!noted || enumDecl.genericParams.length === 0) return undefined;
    const target = this.resolveType(noted);
    return target.kind === "BasicType" &&
      target.pointerDepth === 0 &&
      target.arrayDimensions.length === 0 &&
      target.genericArgs.length === enumDecl.genericParams.length &&
      namesDeclaration(target, enumDecl)
      ? target.genericArgs
      : undefined;
  }

  /**
   * Record whether a variant expression knows its type arguments. One that
   * does not must get them from its context before the statement ends.
   */
  public noteEnumArguments(
    value: AST.Expression,
    enumDecl: AST.EnumDecl,
    known: boolean,
  ): void {
    if (known || enumDecl.genericParams.length === 0)
      this.openEnumValues.delete(value);
    else this.openEnumValues.add(value);
  }

  /** Variants `value` may yield that still lack type arguments. */
  private openEnumYields(value: AST.Expression): AST.Expression[] {
    if (this.openEnumValues.size === 0) return [];
    const among = (values: readonly AST.Expression[]) =>
      values.flatMap((inner) => this.openEnumYields(inner));
    switch (value.kind) {
      case "Group":
        return this.openEnumYields(value.expression);
      case "Ternary":
        return among([value.trueExpr, value.falseExpr]);
      case "ArrayLiteral":
      case "TupleLiteral":
        return among(value.elements);
      case "Match":
        return value.arms.flatMap(({ body }) =>
          among(
            body.kind === "Block"
              ? (this.matchYieldValues.get(body) ?? [])
              : [body],
          ),
        );
      default:
        return this.openEnumValues.has(value) ? [value] : [];
    }
  }

  private yieldsOpenEnum(value: AST.Expression): boolean {
    return this.openEnumYields(value).length > 0;
  }

  /**
   * Once the context of an already checked value is known, supply it to the
   * variants that lack type arguments. Returns the value's type.
   */
  public settleEnumValue(
    value: AST.Expression,
    type: AST.TypeNode | undefined,
    target: AST.TypeNode | undefined,
  ): AST.TypeNode | undefined {
    if (!target) return type;
    const open = this.openEnumYields(value);
    if (open.length === 0) return type;
    for (const variant of open) this.openEnumValues.delete(variant);
    this.noteValueTarget(value, target);
    return this.checkExpression(value);
  }

  /**
   * The arms of a match supply type arguments to each other. Returns the
   * match's type when it had to be checked again.
   */
  public settleMatchArms(
    match: AST.MatchExpr,
    yielded: readonly AST.Expression[],
  ): AST.TypeNode | undefined {
    if (this.settledMatches.has(match) || !this.yieldsOpenEnum(match)) return;
    const known = yielded.find(
      (value) => value.resolvedType && !this.yieldsOpenEnum(value),
    );
    if (!known) return;
    this.settledMatches.add(match);
    return this.settleEnumValue(match, undefined, known.resolvedType);
  }

  /**
   * Values that share one type, such as the branches of a conditional or the
   * operands of `==`, supply type arguments to each other.
   */
  public settleEnumSiblings(
    values: readonly AST.Expression[],
    types: (AST.TypeNode | undefined)[],
  ): void {
    if (this.openEnumValues.size === 0) return;
    const known = types.find(
      (type, index) => type && !this.yieldsOpenEnum(values[index]!),
    );
    values.forEach((value, index) => {
      types[index] = this.settleEnumValue(value, types[index], known);
    });
  }

  /** Generic function names that a call or `<...>` instantiates. */
  public instantiatedGenericReferences = new WeakSet<AST.Expression>();
  /** Declared function types for expressions naming overloaded functions. */
  public functionValueTargets = new WeakMap<
    AST.Expression,
    AST.FunctionTypeNode | AST.LambdaTypeNode
  >();

  /**
   * Before `value` is checked against a declared `target`, record what the
   * target tells the value: an array literal converts each element to a
   * `*Spec` element type, so its elements may point at different structs
   * (R-SPEC-4), an overloaded function name picks the overload whose
   * signature the target names (R-FN-7), and an enum variant written without
   * type arguments takes them from the target (R-ENUM-1).
   */
  public noteValueTarget(value: AST.Expression, target: AST.TypeNode): void {
    while (value.kind === "Group") value = value.expression;
    if (value.kind === "Ternary") {
      this.noteValueTarget(value.trueExpr, target);
      this.noteValueTarget(value.falseExpr, target);
      return;
    }
    if (value.kind === "Match") {
      for (const { body } of value.arms) {
        if (body.kind === "Block") this.matchBlockTargets.set(body, target);
        else this.noteValueTarget(body, target);
      }
      return;
    }
    if (value.kind === "TupleLiteral") {
      const tuple = this.resolveType(target);
      if (tuple.kind === "TupleType" && !tuple.arrayDimensions?.length)
        value.elements.forEach((element, index) => {
          const type = tuple.types[index];
          if (type) this.noteValueTarget(element, type);
        });
      return;
    }
    if (value.kind === "Call" || value.kind === "EnumStructVariant") {
      this.enumValueTargets.set(value, target);
      return;
    }
    if (value.kind === "Member") this.enumValueTargets.set(value, target);
    if (
      value.kind === "Identifier" ||
      value.kind === "Member" ||
      value.kind === "GenericInstantiation"
    ) {
      const resolvedTarget = this.resolveType(target);
      if (
        resolvedTarget.kind === "FunctionType" ||
        resolvedTarget.kind === "LambdaType"
      )
        this.functionValueTargets.set(value, resolvedTarget);
      return;
    }
    if (value.kind !== "ArrayLiteral") return;
    const resolved = this.resolveType(target);
    if (
      resolved.kind !== "BasicType" ||
      resolved.arrayDimensions.length === 0 ||
      (resolved.arrayDimensions[0] !== null &&
        resolved.arrayDimensions[0] !== value.elements.length)
    )
      return;
    const element: AST.BasicTypeNode = {
      ...resolved,
      arrayDimensions: resolved.arrayDimensions.slice(1),
      location: value.location,
    };
    if (element.arrayDimensions.length > 0 || element.genericArgs.length > 0)
      for (const inner of value.elements) this.noteValueTarget(inner, element);
    if (element.arrayDimensions.length > 0) return;
    // Elements of a `*Spec` array, or of a `*Parent` array (R-STRUCT-8),
    // each convert to the element type, so they need not share one type.
    if (this.isSpecPointerType(element) || this.isStructPointerType(element))
      this.specArrayLiteralTargets.set(value, element);
  }
  public modules: Map<string, SymbolTable> = new Map();
  public skipImportResolution: boolean;
  public preLoadedModules: Map<string, AST.Program> = new Map();
  public linkerSymbolTable: LinkerSymbolTable;
  public currentModulePath: string = "unknown";
  public errors: CompilerError[] = [];
  public warnings: CompilerError[] = [];
  public collectAllErrors: boolean = true;
  public loopDepth: number = 0;
  public readonly tryScopes: SymbolTable[] = [];
  public switchDepth: number = 0;
  public inDefer: boolean = false;
  /** Parameters the frame being checked assigns to; see CheckerContext. */
  public reboundParameters: Set<string> = new Set();
  private failedImportSymbolsByFile: Map<string, Set<string>> = new Map();
  /**
   * Errors that only repeat a failed import, such as an undefined type
   * named by it. They still stop the statement but are not reported.
   */
  private importCascadeErrors: Set<CompilerError> = new Set();
  private structFieldLookupCache: Map<
    AST.StructDecl,
    Map<string, AST.StructField>
  > = new Map();
  private structMemberLookupCache: Map<
    AST.StructDecl,
    Map<string, (AST.StructField | AST.FunctionDecl)[]>
  > = new Map();

  // Track type alias resolution to detect cycles
  private typeAliasResolutionStack: Set<string> = new Set();

  constructor(
    options: {
      skipImportResolution?: boolean;
      collectAllErrors?: boolean;
    } = {},
  ) {
    this.globalScope = new SymbolTable();
    this.currentScope = this.globalScope;
    this.skipImportResolution = options.skipImportResolution || false;
    this.linkerSymbolTable = new LinkerSymbolTable();
    this.collectAllErrors = options.collectAllErrors ?? true;
    this.initializeBuiltins();
  }

  private getDirectStructField(
    decl: AST.StructDecl,
    fieldName: string,
  ): AST.StructField | undefined {
    let fields = this.structFieldLookupCache.get(decl);
    if (!fields) {
      fields = new Map<string, AST.StructField>();
      for (const member of decl.members) {
        if (member.kind === "StructField" && !fields.has(member.name)) {
          fields.set(member.name, member);
        }
      }
      this.structFieldLookupCache.set(decl, fields);
    }

    return fields.get(fieldName);
  }

  private getDirectStructMembers(
    decl: AST.StructDecl,
    memberName: string,
  ): (AST.StructField | AST.FunctionDecl)[] {
    let membersByName = this.structMemberLookupCache.get(decl);
    if (!membersByName) {
      membersByName = new Map<string, (AST.StructField | AST.FunctionDecl)[]>();
      for (const member of decl.members) {
        if (member.kind !== "StructField" && member.kind !== "FunctionDecl") {
          continue;
        }

        const existing = membersByName.get(member.name);
        if (existing) {
          existing.push(member);
        } else {
          membersByName.set(member.name, [member]);
        }
      }
      this.structMemberLookupCache.set(decl, membersByName);
    }

    return membersByName.get(memberName) ?? EMPTY_DIRECT_STRUCT_MEMBERS;
  }

  public getCurrentScope(): SymbolTable {
    return this.currentScope;
  }

  /** Check known-type rules for each named component of an annotation. */
  public ensureKnownType(type: AST.TypeNode): void {
    if (type.kind === "TupleType") {
      for (const element of type.types) this.ensureKnownType(element);
      return;
    }
    if (type.kind === "FunctionType" || type.kind === "LambdaType") {
      this.ensureKnownType(type.returnType);
      for (const parameter of type.paramTypes) this.ensureKnownType(parameter);
      return;
    }
    if (type.kind !== "BasicType") {
      return;
    }

    for (const genericArg of type.genericArgs) {
      this.ensureKnownType(genericArg);
    }

    const typeName = type.name;
    this.ensureImplicitPrimitiveWrappersLoaded(typeName);

    if (RESERVED_BUILTIN_TYPE_NAMES.has(typeName)) {
      return;
    }

    const symbol = this.typeSymbol(type);
    if (
      symbol?.kind === "Struct" ||
      symbol?.kind === "Enum" ||
      symbol?.kind === "Spec" ||
      symbol?.kind === "TypeAlias"
    ) {
      return;
    }

    if (symbol) {
      throw new CompilerError(
        `Symbol '${typeName}' is a ${formatSymbolKind(symbol.kind)}, not a type`,
        "Use a struct, enum, spec, type alias, or generic type parameter in a type annotation.",
        type.location,
        TYPE_NOT_FOUND_CODE,
      );
    }

    const error = new CompilerError(
      `Undefined type '${typeName}'`,
      "The type is not defined. Make sure it's declared as a struct, enum, type alias, or imported from another module.",
      type.location,
      TYPE_NOT_FOUND_CODE,
    );
    if (this.shouldSuppressUndefinedIdentifier(typeName, type.location)) {
      this.importCascadeErrors.add(error);
    }
    throw error;
  }

  private resolveTypeSymbol(typeName: string): Symbol | undefined {
    const symbol = this.currentScope.resolve(typeName);
    if (symbol || !typeName.includes(".")) {
      return symbol;
    }

    const parts = typeName.split(".");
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

    return currentSymbol;
  }

  // ========== Abstract methods - implemented by checker modules ==========
  abstract checkExpression(expr: AST.Expression): AST.TypeNode | undefined;
  abstract checkStatement(stmt: AST.Statement): void;

  protected canUseResolvedBasicTypeCache(
    type: AST.BasicTypeNode,
    resolved: AST.BasicTypeNode,
  ): boolean {
    return hasSameBasicShape(type, resolved);
  }

  // ========== Type Resolution ==========

  public resolveType(
    type: AST.TypeNode,
    checkConstraints: boolean = true,
  ): AST.TypeNode {
    // Composite types also carry outer array dimensions.
    if (type.kind !== "BasicType" && "arrayDimensions" in type) {
      for (const dimension of type.arrayDimensions ?? []) {
        if (dimension !== null && dimension <= 0) {
          throw new CompilerError(
            "Array size must be greater than zero.",
            "Arrays cannot have zero or negative size.",
            type.location,
            ARRAY_SIZE_INVALID_CODE,
          );
        }
      }
    }
    if (type.kind === "BasicType") {
      if (
        type.name === "i32" &&
        type.genericArgs.length === 0 &&
        type.arrayDimensions.length === 0
      ) {
        return type;
      }

      if (type.arrayDimensions.length !== 0) {
        for (const dim of type.arrayDimensions) {
          if (dim !== null && dim <= 0) {
            throw new CompilerError(
              "Array size must be greater than zero.",
              "Arrays cannot have zero or negative size.",
              type.location,
              ARRAY_SIZE_INVALID_CODE,
            );
          }
        }
      }

      if (type.name === "i32" && type.genericArgs.length === 0) {
        return type;
      }

      const cachedResolvedType = type.resolvedType;
      if (
        cachedResolvedType !== undefined &&
        cachedResolvedType.kind === "BasicType" &&
        hasSameBasicShape(type, cachedResolvedType)
      ) {
        return cachedResolvedType;
      }

      const simpleBuiltin = resolveSimpleBuiltinBasicType(type);
      if (simpleBuiltin) {
        return simpleBuiltin;
      }

      if (canReuseResolvedBasicType(type)) {
        return type;
      }

      const name = type.name;
      // A node that already records its declaration keeps it. Re-resolving the
      // bare name can find another module's type of the same name, which is
      // how `ns.Type` lost its module after the qualifier was dropped.
      let resolvedSymbol =
        recordedDeclarationSymbol(type) ??
        recordedAliasSymbol(type) ??
        this.currentScope.resolve(name);

      let isQualifiedTypeName = false;
      let constraintResolvedArgs: AST.TypeNode[] | undefined;

      if (!resolvedSymbol) {
        isQualifiedTypeName = name.includes(".");
        if (isQualifiedTypeName) {
          resolvedSymbol = resolveQualifiedTypeSymbol(this.currentScope, name);
        }
      }

      if (!resolvedSymbol) {
        this.ensureImplicitPrimitiveWrappersLoaded(name);
        resolvedSymbol = this.currentScope.resolve(name);
        if (!resolvedSymbol && isQualifiedTypeName) {
          resolvedSymbol = resolveQualifiedTypeSymbol(this.currentScope, name);
        }
      }

      if (
        checkConstraints &&
        resolvedSymbol &&
        (resolvedSymbol.kind === "Struct" ||
          resolvedSymbol.kind === "Enum" ||
          resolvedSymbol.kind === "TypeAlias" ||
          resolvedSymbol.kind === "Spec")
      ) {
        const decl = resolvedSymbol.declaration as
          AST.StructDecl | AST.EnumDecl | AST.TypeAliasDecl | AST.SpecDecl;

        const genericParams = decl.genericParams || [];

        if (type.genericArgs.length !== genericParams.length) {
          // Special case for Option.Some(42) where generic args are inferred later.
          // If we are resolving the type of the Enum SYMBOL used as a value (e.g. Option.Some), it might not have args yet.

          // Let's check if we are in a context where inference is possible?
          // No, resolveType doesn't know context.

          // Revert to strict check but allow 0 args if it's an Enum (to support Option.Some syntax)
          // The StatementChecker will patch it up later.
          if (resolvedSymbol.kind === "Enum" && type.genericArgs.length === 0) {
            // Allow raw enum type for now, assuming it will be inferred or is used as namespace
          } else {
            throw new CompilerError(
              `Generic type '${name}' expects ${genericParams.length} type arguments, but got ${type.genericArgs.length}.`,
              "Check generic argument count.",
              type.location,
              GENERIC_ARITY_MISMATCH_CODE,
            );
          }
        }

        if (genericParams.length > 0) {
          if (type.genericArgs.length === genericParams.length) {
            const resolvedArgs = (constraintResolvedArgs = type.genericArgs.map(
              (t) => this.resolveType(t, true),
            ));

            const mapping = new Map<string, AST.TypeNode>();
            for (let i = 0; i < genericParams.length; i++) {
              mapping.set(genericParams[i]!.name, resolvedArgs[i]!);
            }

            if (resolvedSymbol.kind === "Enum") {
              this.recordEnumInstantiation(
                name,
                decl as AST.EnumDecl,
                resolvedArgs,
                type.location,
              );
            }

            for (let i = 0; i < genericParams.length; i++) {
              const param = genericParams[i]!;
              const arg = resolvedArgs[i]!;

              // Check for void type argument
              if (
                arg.kind === "BasicType" &&
                arg.name === "void" &&
                arg.pointerDepth === 0
              ) {
                this.addError(
                  new CompilerError(
                    `Generic type argument cannot be 'void'.`,
                    "Use '*void' for void pointers.",
                    type.location,
                    VOID_TYPE_INVALID_CODE,
                  ),
                );
              }

              // The type parameter of a signature seen from outside its
              // function, or a type declared later, is not visible here. The
              // declaration's own check covers both.
              if (param.constraint && !this.namesUnseenType(arg)) {
                const substitutedConstraint = this.substituteType(
                  param.constraint,
                  mapping,
                );
                if (
                  !this.areTypesCompatible(substitutedConstraint, arg, false)
                ) {
                  throw new CompilerError(
                    `Type '${this.formatDiagnosticType(
                      arg,
                    )}' does not satisfy constraint '${this.formatDiagnosticType(substitutedConstraint)}'`,
                    `Ensure the type argument satisfies the constraint.`,
                    type.location,
                  );
                }
              }
            }
          }
        }
      }

      if (
        resolvedSymbol &&
        (resolvedSymbol.kind === "Struct" ||
          resolvedSymbol.kind === "Enum" ||
          resolvedSymbol.kind === "Spec")
      ) {
        const declaration = resolvedSymbol.declaration as
          AST.StructDecl | AST.EnumDecl | AST.SpecDecl;
        // Recorded on the node itself: whoever reads it later, in another
        // module or in code generation, may know the type by another name.
        type.name = declaration.name;
        type.resolvedDeclaration = declaration;
        if (
          type.genericArgs.length === 0 &&
          declaration.genericParams.length === 0
        )
          return type;

        return {
          ...type,
          genericArgs:
            constraintResolvedArgs ??
            type.genericArgs.map((t) => this.resolveType(t, checkConstraints)),
        };
      }

      if (
        resolvedSymbol &&
        resolvedSymbol.kind === "TypeAlias" &&
        resolvedSymbol.type
      ) {
        // If the alias points to itself (base type definition), return it
        if (
          resolvedSymbol.type.kind === "BasicType" &&
          resolvedSymbol.type.name === name
        ) {
          // Attach declaration if available (e.g. for GenericParam)
          if (resolvedSymbol.declaration) {
            const res = { ...type } as AST.BasicTypeNode;
            res.resolvedDeclaration = resolvedSymbol.declaration as
              AST.StructDecl | AST.EnumDecl | AST.SpecDecl;
            return res;
          }
          return type;
        }

        const decl = resolvedSymbol.declaration as AST.TypeAliasDecl;
        // Like a struct, an alias imported under another name or through a
        // namespace is recorded under its declared name: a generic
        // instantiation and code generation look it up by that name.
        if (decl?.kind === "TypeAlias" && decl.name !== name) {
          if (!aliasSymbols.has(decl)) recordAliasSymbol(decl, resolvedSymbol);
          type.name = decl.name;
          type.resolvedDeclaration = decl;
        }
        const isGenericAlias = !!(
          decl &&
          decl.genericParams &&
          decl.genericParams.length > 0
        );

        // A generic argument is a type in its own right, so it is resolved
        // before this alias joins the cycle stack. `Identity<Identity<int>>`
        // expands finitely; naming the alias inside its own argument is not a
        // cycle, while naming it in its body still is.
        let aliasTypeMap: Map<string, AST.TypeNode> | undefined;
        if (isGenericAlias) {
          if (type.genericArgs.length !== decl.genericParams.length) {
            throw new CompilerError(
              `Generic alias '${name}' expects ${decl.genericParams.length} type arguments, but got ${type.genericArgs.length}.`,
              "Check generic argument count.",
              type.location,
              GENERIC_ARITY_MISMATCH_CODE,
            );
          }

          aliasTypeMap = new Map<string, AST.TypeNode>();
          for (let i = 0; i < decl.genericParams.length; i++) {
            aliasTypeMap.set(
              decl.genericParams[i]!.name,
              this.resolveType(type.genericArgs[i]!, checkConstraints),
            );
          }
        }

        // Detect recursive type alias cycles
        if (this.typeAliasResolutionStack.has(name)) {
          const cycle = Array.from(this.typeAliasResolutionStack).join(" -> ");
          throw new CompilerError(
            `Recursive type alias '${name}' detected`,
            `Cycle: ${cycle} -> ${name}. Type aliases cannot reference themselves directly or indirectly without a pointer indirection.`,
            type.location,
          );
        }

        this.typeAliasResolutionStack.add(name);
        try {
          if (isGenericAlias) {
            const typeMap = aliasTypeMap!;
            const substituted = this.substituteType(
              resolvedSymbol.type,
              typeMap,
            );
            const resolvedSubstituted = this.resolveType(
              substituted,
              checkConstraints,
            );

            if (resolvedSubstituted.kind === "BasicType") {
              return applyAliasValueModifiers(
                {
                  ...resolvedSubstituted,
                  pointerDepth:
                    resolvedSubstituted.pointerDepth + type.pointerDepth,
                  arrayDimensions: [
                    ...type.arrayDimensions,
                    ...resolvedSubstituted.arrayDimensions,
                  ],
                  location: type.location,
                  aliasDeclaration: decl,
                  aliasTarget: resolvedSubstituted,
                },
                type,
              );
            }
            return applyAliasValueModifiers(resolvedSubstituted, type);
          }

          const resolvedBase = this.resolveType(
            resolvedSymbol.type,
            checkConstraints,
          );

          if (resolvedBase.kind === "BasicType") {
            const result: AST.BasicTypeNode = {
              ...resolvedBase,
              genericArgs: [
                ...resolvedBase.genericArgs,
                ...type.genericArgs.map((t) =>
                  this.resolveType(t, checkConstraints),
                ),
              ],
              pointerDepth: resolvedBase.pointerDepth + type.pointerDepth,
              arrayDimensions: [
                ...type.arrayDimensions,
                ...resolvedBase.arrayDimensions,
              ],
              location: type.location,
              isConst: type.isConst || resolvedBase.isConst,
              aliasDeclaration: decl,
              aliasTarget: resolvedBase,
            };
            return applyAliasValueModifiers(result, type);
          }

          return applyAliasValueModifiers(resolvedBase, type);
        } finally {
          this.typeAliasResolutionStack.delete(name);
        }
      }

      // Note: BUG-125 undefined type check is done in checkVariableDecl instead of here
      // because resolveType is called in many contexts (imports, generic params, etc.)
      // where forward references or module-scoped types might not yet be visible
    } else if (type.kind === "FunctionType") {
      return {
        ...type,
        returnType: this.resolveType(type.returnType, checkConstraints),
        paramTypes: type.paramTypes.map((p) =>
          this.resolveType(p, checkConstraints),
        ),
      };
    } else if (type.kind === "TupleType") {
      return {
        ...type,
        types: type.types.map((t) => this.resolveType(t, checkConstraints)),
      };
    } else if (type.kind === "LambdaType") {
      return {
        ...type,
        returnType: this.resolveType(type.returnType, checkConstraints),
        paramTypes: type.paramTypes.map((p) =>
          this.resolveType(p, checkConstraints),
        ),
      };
    }
    return type;
  }

  public substituteType(
    type: AST.TypeNode,
    map: Map<string, AST.TypeNode>,
  ): AST.TypeNode {
    return TypeSubstitution.substituteType(type, map);
  }

  // ========== Public API ==========

  registerModule(modulePath: string, ast: AST.Program): void {
    this.preLoadedModules.set(modulePath, ast);
  }

  setCurrentModulePath(modulePath: string): void {
    this.currentModulePath = modulePath;
  }

  getLinkerSymbolTable(): LinkerSymbolTable {
    return this.linkerSymbolTable;
  }

  getErrors(): CompilerError[] {
    if (this.importCascadeErrors.size === 0) return this.errors;
    return this.errors.filter((error) => !this.importCascadeErrors.has(error));
  }

  getWarnings(): CompilerError[] {
    return this.warnings;
  }

  protected isStandardLibraryRuntimeTypeDeclaration(
    name: string,
    location?: SourceLocation,
  ): boolean {
    if (!location) return false;

    switch (name) {
      case "TypeInfo":
        return isBplStandardLibraryModuleFile(location.file, "reflection");
      case "Type":
      case "Any":
        return isBplStandardLibraryModuleFile(location.file, "type");
      default:
        if (STANDARD_LIBRARY_RUNTIME_ERROR_TYPES.has(name)) {
          return isBplStandardLibraryModuleFile(location.file, "errors");
        }
        if (STANDARD_LIBRARY_PRIMITIVE_WRAPPER_TYPES.has(name)) {
          return isBplStandardLibraryModuleFile(location.file, "primitives");
        }
        return false;
    }
  }

  // ========== Initialization ==========

  protected initializeBuiltins(): void {
    initializeBuiltinsInScope(this.globalScope);
  }

  protected ensureImplicitPrimitiveWrappersLoaded(_typeName: string): void {}

  // ========== Linker Symbol Registration ==========

  protected registerLinkerSymbol(
    name: string,
    kind: "function" | "variable" | "type",
    type?: AST.TypeNode,
    declaration?: AST.ASTNode,
    isExtern: boolean = false,
  ): void {
    this.linkerSymbolTable.defineSymbol({
      name,
      kind,
      module: this.currentModulePath,
      isExported: false,
      type,
      declaration,
      isExtern,
      location: declaration?.location,
    });
  }

  // ========== Type Utilities ==========

  public formatDiagnosticType(type: AST.TypeNode | undefined): string {
    return formatDiagnosticType(type);
  }

  public typeToString(type: AST.TypeNode | undefined): string {
    return TypeUtils.typeToString(type);
  }

  public isIntegerType(type: AST.TypeNode): boolean {
    return TypeUtils.isIntegerType(type);
  }

  public isComparisonOperator(op: TokenType): boolean {
    return TypeUtils.isComparisonOperator(op);
  }

  public isBoolType(type: AST.TypeNode): boolean {
    return TypeUtils.isBoolType(type);
  }

  public makeVoidType(): AST.TypeNode {
    return TypeUtils.makeVoidType();
  }

  public getIntegerConstantValue(expr: AST.Expression): bigint | undefined {
    const val = TypeUtils.getIntegerConstantValue(expr);
    if (val !== undefined) return val;

    // Handle Enum variants: Enum.Variant
    // Removed to enforce strict type checking for enums

    return undefined;
  }

  public getEnumVariantIndex(expr: AST.Expression): number | undefined {
    if (expr.kind === "Member") {
      const memberExpr = expr as AST.MemberExpr;
      // The enum is named directly (Shade.Light) or through module
      // namespaces (shapes.Shade.Light).
      const enumName = qualifiedExpressionName(memberExpr.object);
      if (enumName !== undefined) {
        const symbol = resolveQualifiedTypeSymbol(this.currentScope, enumName);
        if (symbol && symbol.kind === "Enum") {
          const enumDecl = symbol.declaration as AST.EnumDecl;
          const variantName = memberExpr.property;
          const index = enumDecl.variants.findIndex(
            (v) => v.name === variantName,
          );
          if (index !== -1) {
            return index;
          }
        }
      }
    }
    return undefined;
  }

  public isIntegerTypeCompatible(
    val: bigint,
    targetType: AST.TypeNode,
  ): boolean {
    return TypeUtils.isIntegerTypeCompatible(val, targetType, (t) =>
      this.resolveType(t),
    );
  }

  /** Choose a match representation without narrowing an earlier or later yield. */
  public unifyMatchResultTypes(
    first: AST.TypeNode,
    next: AST.TypeNode,
    previousValues: readonly AST.Expression[] = [],
    nextValues: readonly AST.Expression[] = [],
  ): AST.TypeNode | undefined {
    const left = this.resolveType(first);
    const right = this.resolveType(next);
    if (this.areTypesExactMatch(left, right)) return left;
    if (
      left.kind === "BasicType" &&
      right.kind === "BasicType" &&
      left.pointerDepth === 0 &&
      right.pointerDepth === 0 &&
      left.arrayDimensions.length > 0 &&
      right.arrayDimensions.length > 0 &&
      left.arrayDimensions.every((dimension) => dimension !== null) &&
      right.arrayDimensions.every((dimension) => dimension !== null)
    ) {
      const literalsMatch = (
        values: readonly AST.Expression[],
        target: AST.TypeNode,
      ) =>
        values.length > 0 &&
        values.every((value) => {
          const planned = this.contextualizeArrayLiteral(value, target, false);
          return (
            planned !== undefined && this.areTypesExactMatch(target, planned)
          );
        });
      if (literalsMatch(nextValues, left)) return left;
      if (literalsMatch(previousValues, right)) return right;
    }
    if (
      left.kind === "TupleType" &&
      right.kind === "TupleType" &&
      !left.arrayDimensions?.length &&
      !right.arrayDimensions?.length &&
      left.types.length === right.types.length
    ) {
      const tupleElements = (
        values: readonly AST.Expression[],
        index: number,
      ): AST.Expression[] => {
        const elements: AST.Expression[] = [];
        const project = (value: AST.Expression): boolean => {
          if (value.kind === "Group") return project(value.expression);
          if (value.kind === "TupleLiteral") {
            const element = value.elements[index];
            if (!element) return false;
            elements.push(element);
            return true;
          }
          if (value.kind === "Ternary")
            return project(value.trueExpr) && project(value.falseExpr);
          if (value.kind === "Match") {
            return value.arms.every((arm) => {
              const yields =
                arm.body.kind === "Block"
                  ? (this.matchYieldValues.get(arm.body) ?? [])
                  : [arm.body];
              return yields.every(project);
            });
          }
          return false;
        };
        return values.every(project) ? elements : [];
      };
      const types: AST.TypeNode[] = [];
      for (let index = 0; index < left.types.length; index++) {
        const common = this.unifyMatchResultTypes(
          left.types[index]!,
          right.types[index]!,
          tupleElements(previousValues, index),
          tupleElements(nextValues, index),
        );
        if (!common) return;
        types.push(common);
      }
      return { ...left, types };
    }
    if (
      left.kind === "BasicType" &&
      right.kind === "BasicType" &&
      left.pointerDepth === 0 &&
      right.pointerDepth === 0 &&
      !left.arrayDimensions.length &&
      !right.arrayDimensions.length &&
      TypeUtils.isIntegerType(left) &&
      TypeUtils.isIntegerType(right) &&
      !this.isBoolType(left) &&
      !this.isBoolType(right)
    ) {
      if (this.isImplicitWideningAllowed(right, left)) return left;
      if (this.isImplicitWideningAllowed(left, right)) return right;
      const literalsFit = (
        values: readonly AST.Expression[],
        target: AST.TypeNode,
      ) =>
        values.length > 0 &&
        values.every((expression) => {
          let value = expression;
          while (value.kind === "Group") value = value.expression;
          while (
            value.kind === "Unary" &&
            (value.operator.type === TokenType.Plus ||
              value.operator.type === TokenType.Minus)
          ) {
            value = value.operand;
            while (value.kind === "Group") value = value.expression;
          }
          // Explicitly typed casts and runtime arithmetic retain their types.
          if (value.kind !== "Literal") return false;
          const constant = this.getIntegerConstantValue(expression);
          return (
            constant !== undefined &&
            this.isIntegerTypeCompatible(constant, target)
          );
        });
      if (literalsFit(nextValues, left)) return left;
      if (literalsFit(previousValues, right)) return right;
      return;
    }
    return this.areTypesCompatible(left, right) ? left : undefined;
  }

  /** Plan literal array conversions without changing overload candidates' ASTs. */
  public contextualizeArrayLiteral(
    expr: AST.Expression,
    targetType: AST.TypeNode,
    apply: boolean = true,
  ): AST.TypeNode | undefined {
    if (
      expr.kind !== "ArrayLiteral" &&
      expr.kind !== "TupleLiteral" &&
      expr.kind !== "Group" &&
      expr.kind !== "Ternary" &&
      expr.kind !== "Match"
    )
      return;
    const rootTarget = this.resolveType(targetType);
    if (!(
      (rootTarget.kind === "BasicType" && rootTarget.arrayDimensions.length) ||
      (rootTarget.kind === "TupleType" && !rootTarget.arrayDimensions?.length)
    ))
      return;
    const updates = new Map<AST.Expression, AST.TypeNode>();
    let hasArray = false;
    const visit = (
      value: AST.Expression,
      expected: AST.TypeNode,
    ): AST.TypeNode | undefined => {
      const target = this.resolveType(expected);
      if (value.kind === "Group") {
        const type = visit(value.expression, target);
        if (type && updates.has(value.expression)) updates.set(value, type);
        return type;
      }
      if (
        value.kind === "Match" &&
        ((target.kind === "BasicType" && target.arrayDimensions.length) ||
          (target.kind === "TupleType" && !target.arrayDimensions?.length))
      ) {
        let result: AST.TypeNode | undefined;
        for (const arm of value.arms) {
          const yields =
            arm.body.kind === "Block"
              ? (this.matchYieldValues.get(arm.body) ?? [])
              : [arm.body];
          // A checked value match may also have diverging block arms.
          for (const yielded of yields) {
            const type = visit(yielded, target);
            if (!type || (result && !this.areTypesExactMatch(result, type)))
              return;
            result = type;
          }
        }
        if (result) updates.set(value, result);
        return result;
      }
      if (
        value.kind === "Ternary" &&
        ((target.kind === "BasicType" && target.arrayDimensions.length) ||
          (target.kind === "TupleType" && !target.arrayDimensions?.length))
      ) {
        const left = visit(value.trueExpr, target);
        const right = visit(value.falseExpr, target);
        if (!left || !right || !this.areTypesExactMatch(left, right)) return;
        updates.set(value, left);
        return left;
      }
      if (value.kind === "TupleLiteral") {
        if (
          target.kind !== "TupleType" ||
          target.arrayDimensions?.length ||
          target.types.length !== value.elements.length
        )
          return;
        const types: AST.TypeNode[] = [];
        for (let index = 0; index < value.elements.length; index++) {
          const element = value.elements[index]!;
          const expectedElement = target.types[index]!;
          const planned = visit(element, expectedElement);
          const actual = element.resolvedType;
          if (
            !planned &&
            (!actual || !this.areTypesCompatible(expectedElement, actual))
          )
            return;
          // Tuple lowering converts each element; scalar expression annotations
          // keep the original types emitted by their operators.
          types.push(this.resolveType(expectedElement));
        }
        const type: AST.TupleTypeNode = {
          kind: "TupleType",
          types,
          location: value.location,
        };
        updates.set(value, type);
        return type;
      }
      if (value.kind === "ArrayLiteral") {
        // Keep this conversion specific to integer literal arrays. In particular,
        // do not reinterpret existing array storage or infer callback signatures.
        if (
          target.kind !== "BasicType" ||
          target.pointerDepth !== 0 ||
          !target.arrayDimensions.length ||
          !TypeUtils.isIntegerType({
            ...target,
            arrayDimensions: [],
          }) ||
          value.elements.length === 0 ||
          (target.arrayDimensions[0] !== null &&
            target.arrayDimensions[0] !== value.elements.length)
        )
          return;
        hasArray = true;
        // A new literal has its own canonical shape. Alias provenance describes
        // the destination storage and would reopen consumed dimensions in codegen.
        const literalType: AST.BasicTypeNode = {
          kind: "BasicType",
          name: target.name,
          genericArgs: [],
          pointerDepth: 0,
          arrayDimensions: target.arrayDimensions,
          location: value.location,
        };
        const elementType = {
          ...literalType,
          arrayDimensions: target.arrayDimensions.slice(1),
        };
        for (const element of value.elements) {
          if (!visit(element, elementType)) return;
        }
        const type = {
          ...literalType,
          arrayDimensions: [
            value.elements.length,
            ...target.arrayDimensions.slice(1),
          ],
        };
        updates.set(value, type);
        return type;
      }
      const actual = value.resolvedType;
      if (target.kind === "TupleType" && actual?.kind === "TupleType") {
        const common = this.unifyMatchResultTypes(target, actual);
        if (common && this.areTypesExactMatch(target, common)) return target;
      }
      if (
        actual &&
        (this.areTypesExactMatch(target, actual) ||
          this.isImplicitWideningAllowed(actual, target))
      )
        return actual;
      // A scalar constant cannot stand in for a remaining array dimension.
      if (
        target.kind !== "BasicType" ||
        target.pointerDepth !== 0 ||
        target.arrayDimensions.length !== 0
      )
        return;
      const constant = this.getIntegerConstantValue(value);
      if (
        constant !== undefined &&
        this.isIntegerTypeCompatible(constant, target)
      ) {
        return target;
      }
      return undefined;
    };
    // Scalar expressions retain their usual typing and overload priority.
    if (apply) this.checkIntegerConstantRange(expr, targetType);
    const type = visit(expr, targetType);
    if (!type || !hasArray) return;
    if (apply) {
      for (const [value, contextualType] of updates) {
        // Scalar leaf annotations must keep the type their operators generate;
        // array lowering performs the checked element conversion itself.
        if (
          value.kind === "ArrayLiteral" ||
          value.kind === "TupleLiteral" ||
          (value.kind === "Group" && updates.has(value.expression)) ||
          value.kind === "Ternary" ||
          value.kind === "Match"
        )
          value.resolvedType = contextualType;
      }
    }
    return type;
  }

  public checkIntegerConstantRange(
    expr: AST.Expression,
    targetType: AST.TypeNode,
    location: SourceLocation = expr.location,
  ): void {
    // Every destination-typed value passes through here.
    this.rejectConstantArrayView(expr, targetType, location);
    while (expr.kind === "Group") expr = expr.expression;
    if (expr.kind === "Match") {
      for (const arm of expr.arms) {
        if (arm.body.kind === "Block") {
          for (const value of this.matchYieldValues.get(arm.body) ?? []) {
            this.checkIntegerConstantRange(value, targetType);
          }
        } else {
          this.checkIntegerConstantRange(arm.body, targetType);
        }
      }
      return;
    }
    if (expr.kind === "Ternary") {
      this.checkIntegerConstantRange(expr.trueExpr, targetType);
      this.checkIntegerConstantRange(expr.falseExpr, targetType);
      return;
    }
    if (expr.kind === "TupleLiteral" || expr.kind === "ArrayLiteral") {
      const resolved = this.resolveType(targetType);
      if (
        expr.kind === "TupleLiteral" &&
        resolved.kind === "TupleType" &&
        !resolved.arrayDimensions?.length &&
        expr.elements.length === resolved.types.length
      ) {
        expr.elements.forEach((element, index) => {
          this.checkIntegerConstantRange(element, resolved.types[index]!);
        });
      } else if (
        expr.kind === "ArrayLiteral" &&
        "arrayDimensions" in resolved &&
        resolved.arrayDimensions?.length
      ) {
        const elementType = {
          ...resolved,
          arrayDimensions: resolved.arrayDimensions.slice(1),
        };
        for (const element of expr.elements) {
          this.checkIntegerConstantRange(element, elementType);
        }
      }
      return;
    }
    const value = this.getIntegerConstantValue(expr);
    if (value === undefined) return;
    const resolved = this.resolveType(targetType);
    if (
      resolved.kind !== "BasicType" ||
      resolved.arrayDimensions.length > 0 ||
      !TypeUtils.isIntegerType(resolved) ||
      this.isIntegerTypeCompatible(value, resolved)
    )
      return;
    throw new CompilerError(
      `Integer overflow: value ${value} does not fit in type ${this.formatDiagnosticType(resolved)}`,
      `Ensure the value is within the range of ${this.formatDiagnosticType(resolved)}. Use an explicit cast for intentional truncation.`,
      location,
      INTEGER_LITERAL_OVERFLOW_CODE,
    );
  }

  /**
   * A constant array converts to a pointer or slice only through which it
   * could be written, so the implicit conversion is rejected, as `&arr[0]`
   * is (R-DECL-7).
   */
  private rejectConstantArrayView(
    expr: AST.Expression,
    targetType: AST.TypeNode,
    location: SourceLocation,
  ): void {
    if (!expr.resolvedType) return;
    let conversion;
    try {
      conversion = lowerImplicitConversion(
        this.resolveType(targetType),
        this.resolveType(expr.resolvedType),
      );
    } catch {
      return;
    }
    if (
      (conversion.kind === "array-to-pointer" ||
        conversion.kind === "array-to-slice") &&
      isConstantArrayStorage(expr, (type) => this.resolveType(type))
    ) {
      throw new CompilerError(
        "Cannot convert a constant array to a mutable pointer or slice",
        "Writes through the view would change the constant. Copy the array to mutable storage first.",
        location,
        ADDRESS_OF_CONSTANT_CODE,
      );
    }
  }

  public getIntegerSize(type: AST.TypeNode): number {
    return TypeUtils.getIntegerSize(type);
  }

  // ========== Symbol Management ==========

  public defineSymbol(
    name: string,
    kind: SymbolKind,
    type: AST.TypeNode | undefined,
    node: AST.ASTNode,
    moduleScope?: SymbolTable,
    isConst?: boolean,
  ): void {
    const existing = this.currentScope.getInCurrentScope(name);

    const isFunctionOverload =
      existing &&
      existing.kind === "Function" &&
      kind === "Function" &&
      type &&
      type.kind === "FunctionType";

    if (existing && !isFunctionOverload) {
      const isDeclarationScope =
        this.currentScope === this.globalScope ||
        this.currentScope.getParent() === this.globalScope;
      if (
        isDeclarationScope &&
        !this.isStandardLibraryRuntimeTypeDeclaration(name, node.location)
      ) {
        throw new CompilerError(
          `Symbol '${name}' is already defined in this scope`,
          `Rename this ${formatSymbolKind(kind)} or remove the earlier ${formatSymbolKind(existing.kind)} declaration.`,
          node.location,
          SYMBOL_ALREADY_DEFINED_CODE,
        );
      }
    }

    if (isFunctionOverload && type && type.kind === "FunctionType") {
      const candidates = [existing, ...(existing.overloads || [])];
      for (const cand of candidates) {
        if (cand.type && cand.type.kind === "FunctionType") {
          if (
            this.areSignaturesEqual(
              cand.type as AST.FunctionTypeNode,
              type as AST.FunctionTypeNode,
            )
          ) {
            throw new CompilerError(
              `Function '${name}' with this signature is already defined.`,
              "Overloads must have different parameter types.",
              node.location,
              SYMBOL_ALREADY_DEFINED_CODE,
            );
          }
        }
      }
    }

    const symbol: Symbol = {
      name,
      kind,
      type,
      declaration: node,
      moduleScope,
      isConst,
    };
    if (existing) {
      this.currentScope.define(symbol);
    } else {
      this.currentScope.defineNew(symbol);
    }
  }

  public defineImportedSymbol(
    name: string,
    symbol: Symbol,
    scope?: SymbolTable,
  ): void {
    const targetScope = scope || this.currentScope;

    targetScope.define({
      name,
      kind: symbol.kind,
      type: symbol.type,
      declaration: symbol.declaration,
      moduleScope: symbol.moduleScope,
      isConst: symbol.isConst,
    });

    if (symbol.overloads) {
      for (const overload of symbol.overloads) {
        targetScope.define({
          name,
          kind: overload.kind,
          type: overload.type,
          declaration: overload.declaration,
          moduleScope: overload.moduleScope,
          isConst: overload.isConst,
        });
      }
    }
  }

  // ========== Type Resolution ==========

  // ========== Type Compatibility ==========

  public getIntegerBits(typeName: string): number {
    return TypeUtils.getIntegerBits(typeName);
  }

  public areTypesCompatible(
    t1: AST.TypeNode,
    t2: AST.TypeNode,
    checkConstraints: boolean = true,
  ): boolean {
    if (
      t1.kind === "BasicType" &&
      t2.kind === "BasicType" &&
      t1.name === "i32" &&
      t2.name === "i32" &&
      t1.pointerDepth === 0 &&
      t2.pointerDepth === 0 &&
      t1.arrayDimensions.length === 0 &&
      t2.arrayDimensions.length === 0 &&
      t1.genericArgs.length === 0 &&
      t2.genericArgs.length === 0
    ) {
      return true;
    }

    const rt1 = this.resolveType(t1, checkConstraints);
    const rt2 = this.resolveType(t2, checkConstraints);
    if (isImplicitIntegerToBool(rt1, rt2)) return false;

    if (rt1.kind !== rt2.kind) {
      // Allow FunctionType vs LambdaType
      const isFuncOrLambda1 =
        rt1.kind === "FunctionType" || rt1.kind === "LambdaType";
      const isFuncOrLambda2 =
        rt2.kind === "FunctionType" || rt2.kind === "LambdaType";

      if (!isFuncOrLambda1 || !isFuncOrLambda2) {
        return false;
      }
    }

    if (rt1.kind === "BasicType" && rt2.kind === "BasicType") {
      const sameName = namesSameType(rt1, rt2);
      if (
        sameName &&
        rt1.name !== "null" &&
        rt1.pointerDepth === 0 &&
        rt2.pointerDepth === 0 &&
        rt1.arrayDimensions.length === 0 &&
        rt2.arrayDimensions.length === 0 &&
        rt1.genericArgs.length === 0 &&
        rt2.genericArgs.length === 0
      ) {
        return true;
      }

      // nullptr handling
      if (rt1.name === "nullptr" && rt2.name === "nullptr") return true;
      if (rt2.name === "nullptr") return rt1.pointerDepth > 0;
      if (rt1.name === "nullptr") return rt2.pointerDepth > 0;

      // null handling
      if (rt1.name === "null" || rt2.name === "null") {
        const other = rt1.name === "null" ? rt2 : rt1;
        if (other.pointerDepth > 0) return true;
        return other.pointerDepth === 0 && this.isStructType(other.name);
      }

      // Void handling
      if (rt1.name === "void" && rt2.name === "void") return true;

      // void* compatibility
      if (
        (rt1.name === "void" || rt2.name === "void") &&
        rt1.pointerDepth > 0 &&
        rt2.pointerDepth > 0
      ) {
        return true;
      }

      // Check integer compatibility (implicit casts)
      const size1 = this.getIntegerBits(rt1.name);
      const size2 = this.getIntegerBits(rt2.name);

      if (
        size1 > 0 &&
        size2 > 0 &&
        rt1.pointerDepth === 0 &&
        rt2.pointerDepth === 0 &&
        rt1.arrayDimensions.length === 0 &&
        rt2.arrayDimensions.length === 0
      ) {
        return true;
      }

      // Exact name match or inheritance
      if (!sameName) {
        // Check aliases
        const n1 = TYPE_ALIASES[rt1.name] || rt1.name;
        const n2 = TYPE_ALIASES[rt2.name] || rt2.name;
        const isAlias = rt1.name !== rt2.name && n1 === n2;

        if (
          !isAlias &&
          !this.isSubtype(rt2 as AST.BasicTypeNode, rt1 as AST.BasicTypeNode)
        ) {
          return false;
        }
        // Subtyping applies to a value or a single pointer level only. Through
        // `**Child` or `Child[]` an `Animal` could be written where a `Dog` is
        // stored, so deeper pointers and arrays need identical types (BUG-424).
        if (
          !isAlias &&
          (rt1.pointerDepth !== rt2.pointerDepth ||
            rt1.pointerDepth > 1 ||
            rt1.arrayDimensions.length > 0 ||
            rt2.arrayDimensions.length > 0)
        ) {
          return false;
        }

        // If subtype, check against the instantiated super type
        if (!isAlias) {
          const superTypes = this.superTypes(rt2, rt1);
          if (superTypes.length > 0) {
            return superTypes.some((superType) =>
              this.areTypesCompatible(
                rt1,
                // Keep the pointer depth and dimensions of the child type.
                {
                  ...superType,
                  pointerDepth: superType.pointerDepth + rt2.pointerDepth,
                  arrayDimensions: [
                    ...superType.arrayDimensions,
                    ...rt2.arrayDimensions,
                  ],
                },
                checkConstraints,
              ),
            );
          }
        }
      }

      // Check generic arguments compatibility
      const symbol1 = this.typeSymbol(rt1);
      let isWildcard = false;
      if (symbol1 && (symbol1.kind === "Struct" || symbol1.kind === "Enum")) {
        const decl = symbol1.declaration as AST.StructDecl | AST.EnumDecl;
        if (decl.genericParams && decl.genericParams.length > 0) {
          if (rt1.genericArgs.length === 0 || rt2.genericArgs.length === 0) {
            isWildcard = true;
          }
        }
      }

      // `*int[2]` is an array of pointers; `&row` is a pointer to an array.
      // Their modifiers match, but the layouts do not.
      if (
        rt1.pointerDepth > 0 &&
        rt2.pointerDepth > 0 &&
        rt1.arrayDimensions.length > 0 &&
        rt2.arrayDimensions.length > 0 &&
        (rt1.isPointerToArray === true ||
          getArrayAliasPointer(rt1) !== undefined) !==
          (rt2.isPointerToArray === true ||
            getArrayAliasPointer(rt2) !== undefined)
      ) {
        return false;
      }

      if (
        rt1.pointerDepth !== rt2.pointerDepth ||
        !areArrayDimensionsAssignable(rt1.arrayDimensions, rt2.arrayDimensions)
      ) {
        const conversion = lowerImplicitConversion(rt1, rt2);
        if (conversion.kind === "unsupported") return false;
      }

      // Generic storage is invariant: argument conversions do not convert fields.
      if (!isWildcard) {
        if (rt1.genericArgs.length !== rt2.genericArgs.length) {
          return false;
        }
        for (let i = 0; i < rt1.genericArgs.length; i++) {
          if (
            !this.areTypesExactMatch(rt1.genericArgs[i]!, rt2.genericArgs[i]!)
          ) {
            return false;
          }
        }
      }

      return true;
    } else if (
      (rt1.kind === "FunctionType" || rt1.kind === "LambdaType") &&
      (rt2.kind === "FunctionType" || rt2.kind === "LambdaType")
    ) {
      // Func <- Lambda : Error (unless stateless, but that's handled by checkLambda returning Func)
      if (rt1.kind === "FunctionType" && rt2.kind === "LambdaType") {
        return false;
      }

      if (
        (rt1.arrayDimensions?.length ?? 0) > 0 ||
        (rt2.arrayDimensions?.length ?? 0) > 0
      ) {
        const conversion = lowerImplicitConversion(rt1, rt2);
        return (
          conversion.kind === "identity" || conversion.kind === "array-to-slice"
        );
      }

      const f1 = rt1 as AST.FunctionTypeNode | AST.LambdaTypeNode;
      const f2 = rt2 as AST.FunctionTypeNode | AST.LambdaTypeNode;

      if (!!f1.isVariadic !== !!f2.isVariadic) return false;

      if (!this.areTypesExactMatch(f1.returnType, f2.returnType)) return false;
      if (f1.paramTypes.length !== f2.paramTypes.length) return false;
      for (let i = 0; i < f1.paramTypes.length; i++) {
        if (!this.areTypesExactMatch(f1.paramTypes[i]!, f2.paramTypes[i]!))
          return false;
      }
      return true;
    } else if (rt1.kind === "TupleType" && rt2.kind === "TupleType") {
      if (
        (rt1.arrayDimensions?.length ?? 0) > 0 ||
        (rt2.arrayDimensions?.length ?? 0) > 0
      ) {
        const conversion = lowerImplicitConversion(rt1, rt2);
        return (
          conversion.kind === "identity" || conversion.kind === "array-to-slice"
        );
      }

      if (rt1.types.length !== rt2.types.length) return false;
      for (let i = 0; i < rt1.types.length; i++) {
        if (!this.areTypesCompatible(rt1.types[i]!, rt2.types[i]!))
          return false;
      }
      return true;
    }

    return false;
  }

  public areTypesExactMatch(t1: AST.TypeNode, t2: AST.TypeNode): boolean {
    const rt1 = this.resolveType(t1, false);
    const rt2 = this.resolveType(t2, false);

    if (rt1.kind !== rt2.kind) return false;
    if (
      !areArrayDimensionsExactlyEqual(
        "arrayDimensions" in rt1 ? (rt1.arrayDimensions ?? []) : [],
        "arrayDimensions" in rt2 ? (rt2.arrayDimensions ?? []) : [],
      )
    ) {
      return false;
    }

    if (rt1.kind === "BasicType" && rt2.kind === "BasicType") {
      if (!namesSameType(rt1, rt2)) return false;
      if (rt1.pointerDepth !== rt2.pointerDepth) return false;
      if (rt1.arrayDimensions.length !== rt2.arrayDimensions.length)
        return false;
      for (let i = 0; i < rt1.arrayDimensions.length; i++) {
        if (rt1.arrayDimensions[i] !== rt2.arrayDimensions[i]) return false;
      }
      if (rt1.genericArgs.length !== rt2.genericArgs.length) return false;
      for (let i = 0; i < rt1.genericArgs.length; i++) {
        if (!this.areTypesExactMatch(rt1.genericArgs[i]!, rt2.genericArgs[i]!))
          return false;
      }
      return true;
    } else if (
      (rt1.kind === "FunctionType" || rt1.kind === "LambdaType") &&
      (rt2.kind === "FunctionType" || rt2.kind === "LambdaType")
    ) {
      if (!!rt1.isVariadic !== !!rt2.isVariadic) return false;
      if (!this.areTypesExactMatch(rt1.returnType, rt2.returnType))
        return false;
      if (rt1.paramTypes.length !== rt2.paramTypes.length) return false;
      for (let i = 0; i < rt1.paramTypes.length; i++) {
        if (!this.areTypesExactMatch(rt1.paramTypes[i]!, rt2.paramTypes[i]!))
          return false;
      }
      return true;
    } else if (rt1.kind === "TupleType" && rt2.kind === "TupleType") {
      if (rt1.types.length !== rt2.types.length) return false;
      for (let i = 0; i < rt1.types.length; i++) {
        if (!this.areTypesExactMatch(rt1.types[i]!, rt2.types[i]!))
          return false;
      }
      return true;
    }

    return false;
  }

  public areSignaturesEqual(
    f1: AST.FunctionTypeNode,
    f2: AST.FunctionTypeNode,
  ): boolean {
    if (f1.paramTypes.length !== f2.paramTypes.length) return false;
    for (let i = 0; i < f1.paramTypes.length; i++) {
      if (!this.areTypesExactMatch(f1.paramTypes[i]!, f2.paramTypes[i]!))
        return false;
    }
    return true;
  }

  // ========== Struct/Type Helpers ==========

  /**
   * The declaration `type` names: the one recorded on it, or else a lookup of
   * its possibly qualified name. A resolved type keeps only the last part of
   * `module.Type`, which need not be visible in the current scope.
   */
  public typeSymbol(type: AST.BasicTypeNode): Symbol | undefined {
    return (
      recordedDeclarationSymbol(type) ??
      recordedAliasSymbol(type) ??
      this.resolveTypeSymbol(type.name)
    );
  }

  private namesUnseenType(type: AST.TypeNode): boolean {
    return (
      type.kind === "BasicType" &&
      !RESERVED_BUILTIN_TYPE_NAMES.has(type.name) &&
      this.typeSymbol(type) === undefined
    );
  }

  public isStructType(typeName: string): boolean {
    const symbol = this.currentScope.resolve(typeName);
    return symbol !== undefined && symbol.kind === "Struct";
  }

  /**
   * Every way `child` is a `parent`, with the type arguments that reach it:
   * through parent structs, all listed specs and the specs those extend, and
   * the constraint of a type parameter. A struct may implement one generic
   * spec for several types.
   */
  private superTypes(
    child: AST.BasicTypeNode,
    parent: AST.BasicTypeNode,
    visited: ReadonlySet<AST.ASTNode> = new Set(),
  ): AST.BasicTypeNode[] {
    if (namesSameType(child, parent)) return [child];

    const declaration = this.typeSymbol(child)?.declaration;
    if (!declaration || visited.has(declaration)) return [];

    let entries: readonly (AST.TypeNode | undefined)[] = [];
    let params: readonly AST.GenericParam[] = [];
    if (declaration.kind === "StructDecl") {
      const struct = declaration as AST.StructDecl;
      [entries, params] = [struct.inheritanceList, struct.genericParams];
    } else if (declaration.kind === "SpecDecl") {
      const spec = declaration as AST.SpecDecl;
      [entries, params] = [spec.extends, spec.genericParams];
    } else if ((declaration.kind as string) === "GenericParam") {
      entries = [(declaration as unknown as AST.GenericParam).constraint];
    }
    const typeMap = new Map(
      params.flatMap((param, index) => {
        const argument = child.genericArgs[index];
        return argument ? [[param.name, argument] as const] : [];
      }),
    );
    const seen = new Set(visited).add(declaration);
    return entries.flatMap((entry) => {
      if (entry?.kind !== "BasicType") return [];
      const resolved = this.resolveType(
        typeMap.size > 0 ? this.substituteType(entry, typeMap) : entry,
        false,
      );
      return resolved.kind === "BasicType"
        ? this.superTypes(resolved, parent, seen)
        : [];
    });
  }

  public isSubtype(
    child: AST.BasicTypeNode,
    parent: AST.BasicTypeNode,
  ): boolean {
    if (namesSameType(child, parent)) return true;

    const childSymbol = this.typeSymbol(child);
    if (!childSymbol) return false;

    if (childSymbol.kind === "TypeAlias") {
      const aliasDecl = childSymbol.declaration;
      if (
        (aliasDecl.kind === "GenericParam" || !aliasDecl.kind) &&
        "constraint" in aliasDecl
      ) {
        const gp = aliasDecl as unknown as AST.GenericParam;
        if (gp.constraint && gp.constraint.kind === "BasicType") {
          // As a type argument, `T` meets every constraint its own constraint
          // implies. A `*T` converts only as far as a `*Spec` does, because
          // `T` may be that spec.
          if (child.pointerDepth === 0)
            return this.superTypes(gp.constraint, parent).length > 0;
          return this.isSubtype(gp.constraint as AST.BasicTypeNode, parent);
        }
      }
    }

    // A `*Spec` lists its first parent's methods first in its method table,
    // so it converts to that parent, and to the parent's first parent, as is
    // (R-SPEC-4). Other parents would need a different table.
    if (childSymbol.kind === "Spec") {
      const seen = new Set<AST.SpecDecl>();
      let spec = childSymbol.declaration as AST.SpecDecl;
      while (!seen.has(spec)) {
        seen.add(spec);
        const first = spec.extends?.[0];
        if (!first || first.kind !== "BasicType") return false;
        const resolved = this.resolveType(first, false);
        if (resolved.kind !== "BasicType") return false;
        if (namesSameType(resolved, parent)) return true;
        const next = this.typeSymbol(resolved);
        if (next?.kind !== "Spec") return false;
        spec = next.declaration as AST.SpecDecl;
      }
      return false;
    }

    if (childSymbol.kind !== "Struct") return false;

    // Check implicit inheritance from Type
    if (parent.name === "Type" && child.name !== "Type") {
      return true;
    }

    return this.inheritsFrom(
      childSymbol.declaration as AST.StructDecl,
      parent,
      new Set(),
    );
  }

  /**
   * Walk every inheritance entry: the parent struct chain and every
   * implemented spec (including specs implemented after a parent struct and
   * specs extended by those specs).
   */
  private inheritsFrom(
    decl: AST.StructDecl | AST.SpecDecl,
    parent: AST.BasicTypeNode,
    visited: Set<AST.StructDecl | AST.SpecDecl>,
  ): boolean {
    if (visited.has(decl)) return false;
    visited.add(decl);

    const entries =
      decl.kind === "StructDecl" ? decl.inheritanceList : decl.extends;
    for (const entry of entries ?? []) {
      if (entry.kind !== "BasicType") continue;
      const resolvedEntry = this.resolveType(entry, false);
      if (resolvedEntry.kind !== "BasicType") continue;
      if (namesSameType(resolvedEntry, parent)) return true;
      const entrySymbol = this.typeSymbol(resolvedEntry);
      if (
        entrySymbol &&
        (entrySymbol.kind === "Struct" || entrySymbol.kind === "Spec") &&
        this.inheritsFrom(
          entrySymbol.declaration as AST.StructDecl | AST.SpecDecl,
          parent,
          visited,
        )
      ) {
        return true;
      }
    }

    return false;
  }

  public resolveStructField(
    decl: AST.StructDecl,
    fieldName: string,
    substitutionMap?: Map<string, AST.TypeNode>,
  ): { field: AST.StructField; type: AST.TypeNode } | undefined {
    let currentDecl = decl;
    let currentSubstitutionMap = substitutionMap;

    while (true) {
      const member = this.getDirectStructField(currentDecl, fieldName);
      if (member) {
        const fieldType = member.resolvedType ?? member.type;
        return {
          field: member,
          type:
            currentSubstitutionMap && currentSubstitutionMap.size > 0
              ? this.substituteType(fieldType, currentSubstitutionMap)
              : fieldType,
        };
      }

      const parentType = currentDecl.inheritanceList?.[0];
      if (!parentType || parentType.kind !== "BasicType") {
        return undefined;
      }

      const parentSymbol = this.typeSymbol(parentType);
      if (!parentSymbol || parentSymbol.kind !== "Struct") {
        return undefined;
      }

      const parentDecl = parentSymbol.declaration as AST.StructDecl;
      if (
        parentDecl.genericParams &&
        parentType.genericArgs &&
        parentType.genericArgs.length > 0
      ) {
        const newMap = currentSubstitutionMap
          ? new Map(currentSubstitutionMap)
          : new Map<string, AST.TypeNode>();
        for (let i = 0; i < parentDecl.genericParams.length; i++) {
          if (i < parentType.genericArgs.length) {
            const paramName = parentDecl.genericParams[i]!.name;
            const argType = parentType.genericArgs[i]!;
            const substitutedArg =
              currentSubstitutionMap && currentSubstitutionMap.size > 0
                ? this.substituteType(argType, currentSubstitutionMap)
                : argType;
            newMap.set(paramName, substitutedArg);
          }
        }
        currentSubstitutionMap = newMap;
      }

      currentDecl = parentDecl;
    }
  }

  /** Whether `type` is `*Spec`, which holds `{ data, vtable }` by value. */
  /** A single pointer to a struct, which children's pointers convert to. */
  public isStructPointerType(type: AST.TypeNode | undefined): boolean {
    if (!type || type.kind !== "BasicType" || type.pointerDepth !== 1) {
      return false;
    }
    const declaration =
      type.resolvedDeclaration ??
      this.currentScope.resolve(type.name)?.declaration;
    return declaration?.kind === "StructDecl";
  }

  public isSpecPointerType(type: AST.TypeNode | undefined): boolean {
    if (!type || type.kind !== "BasicType" || type.pointerDepth < 1) {
      return false;
    }
    const declaration =
      type.resolvedDeclaration ??
      this.currentScope.resolve(type.name)?.declaration;
    return declaration?.kind === "SpecDecl";
  }

  public resolveMemberWithContext(
    baseType: AST.BasicTypeNode,
    memberName: string,
  ):
    | {
        decl: AST.StructDecl | AST.SpecDecl | AST.EnumDecl;
        members: (AST.StructField | AST.FunctionDecl | AST.SpecMethod)[];
        genericMap: Map<string, AST.TypeNode>;
      }
    | undefined {
    let decl: AST.StructDecl | AST.SpecDecl | AST.EnumDecl | undefined;

    if (
      baseType.resolvedDeclaration &&
      ((baseType.resolvedDeclaration as any).kind === "StructDecl" ||
        (baseType.resolvedDeclaration as any).kind === "SpecDecl" ||
        (baseType.resolvedDeclaration as any).kind === "EnumDecl")
    ) {
      decl = baseType.resolvedDeclaration as
        AST.StructDecl | AST.SpecDecl | AST.EnumDecl;
    } else {
      const symbol = this.currentScope.resolve(baseType.name);
      if (symbol) {
        if (symbol.kind === "Struct") {
          decl = symbol.declaration as AST.StructDecl;
        } else if (symbol.kind === "Enum") {
          decl = symbol.declaration as AST.EnumDecl;
        } else if (symbol.kind === "Spec") {
          decl = symbol.declaration as AST.SpecDecl;
        } else if (symbol.kind === "TypeAlias") {
          // Check if it's a generic parameter with a constraint
          const aliasDecl = symbol.declaration;
          // GenericParam interface doesn't have 'kind' property, so we check for constraint existence
          // or if it happens to have kind="GenericParam" (future proofing)
          if (
            (aliasDecl.kind === "GenericParam" || !aliasDecl.kind) &&
            "constraint" in aliasDecl
          ) {
            const gp = aliasDecl as unknown as AST.GenericParam;
            if (gp.constraint && gp.constraint.kind === "BasicType") {
              const resolved = this.resolveMemberWithContext(
                gp.constraint as AST.BasicTypeNode,
                memberName,
              );
              // Through `T: Spec<...>`, `Self` is `T`, not the spec: the
              // receiver `*T` must match `this: *Self` (BUG-435).
              if (resolved?.decl.kind === "SpecDecl") {
                resolved.genericMap.set("Self", baseType);
              }
              return resolved;
            }
          }
        }
      }

      // Check if it's a primitive type that maps to a struct
      if (!decl && PRIMITIVE_STRUCT_MAP[baseType.name]) {
        const structName = PRIMITIVE_STRUCT_MAP[baseType.name]!;
        const primitiveSymbol = this.currentScope.resolve(structName);
        if (primitiveSymbol && primitiveSymbol.kind === "Struct") {
          decl = primitiveSymbol.declaration as AST.StructDecl;
        }
      }
    }

    if (!decl) {
      return undefined;
    }

    let members: (AST.StructField | AST.FunctionDecl | AST.SpecMethod)[] = [];

    if (decl.kind === "StructDecl") {
      members = this.getDirectStructMembers(decl as AST.StructDecl, memberName);
    } else if (decl.kind === "EnumDecl") {
      members = (decl as AST.EnumDecl).methods.filter(
        (m) => m.name === memberName,
      );
    } else {
      members = (decl as AST.SpecDecl).methods.filter(
        (m) => m.name === memberName,
      );
    }

    if (members.length > 0) {
      const genericMap = new Map<string, AST.TypeNode>();
      if (decl.genericParams.length > 0 && baseType.genericArgs.length > 0) {
        for (let i = 0; i < decl.genericParams.length; i++) {
          genericMap.set(decl.genericParams[i]!.name, baseType.genericArgs[i]!);
        }
      }

      if (decl.kind === "SpecDecl") {
        // Map Self to the spec type itself when accessing members on the spec type
        genericMap.set("Self", baseType);
      }

      return { decl, members, genericMap };
    }

    // A spec has the methods of the specs it extends.
    if (decl.kind === "SpecDecl") {
      const specGenerics = new Map<string, AST.TypeNode>();
      decl.genericParams.forEach((parameter, index) => {
        const argument = baseType.genericArgs[index];
        if (argument) specGenerics.set(parameter.name, argument);
      });
      for (const parent of (decl as AST.SpecDecl).extends) {
        if (
          parent.kind !== "BasicType" ||
          (parent.resolvedDeclaration ??
            this.typeSymbol(parent)?.declaration) === decl
        )
          continue;
        const parentType =
          specGenerics.size > 0
            ? (this.substituteType(parent, specGenerics) as AST.BasicTypeNode)
            : parent;
        const found = this.resolveMemberWithContext(parentType, memberName);
        // `Self` stays the spec the member is reached through.
        if (found)
          return {
            ...found,
            genericMap: new Map(found.genericMap).set("Self", baseType),
          };
      }
    }

    // Check parent struct via inheritanceList
    if (
      decl.kind === "StructDecl" &&
      decl.inheritanceList &&
      decl.inheritanceList.length > 0
    ) {
      let parentType = decl.inheritanceList[0];
      if (parentType && parentType.kind === "BasicType") {
        // Substitute generics in parent type if we have a map
        const currentGenericMap = new Map<string, AST.TypeNode>();
        if (decl.genericParams.length > 0 && baseType.genericArgs.length > 0) {
          for (let i = 0; i < decl.genericParams.length; i++) {
            currentGenericMap.set(
              decl.genericParams[i]!.name,
              baseType.genericArgs[i]!,
            );
          }
        }

        if (currentGenericMap.size > 0) {
          parentType = this.substituteType(
            parentType,
            currentGenericMap,
          ) as AST.BasicTypeNode;
        }

        return this.resolveMemberWithContext(
          parentType as AST.BasicTypeNode,
          memberName,
        );
      }
    }

    // Check implicit inheritance from Type
    if (decl.kind === "StructDecl" && decl.name !== "Type") {
      const typeSymbol = this.globalScope.resolve("Type");
      if (typeSymbol && typeSymbol.kind === "Struct") {
        const typeDecl = typeSymbol.declaration as AST.StructDecl;
        const typeMembers = typeDecl.members.filter(
          (m) => m.kind === "FunctionDecl" && m.name === memberName,
        );
        if (typeMembers.length > 0) {
          return {
            decl: typeDecl,
            members: typeMembers,
            genericMap: new Map(),
          };
        }
      }
    }

    return undefined;
  }

  // ========== Cast Checking ==========

  /**
   * Generic enum instantiations seen while resolving types, examined after
   * checking rather than during it. Type resolution is hot and re-entrant, so
   * the ownership walk runs once per distinct instantiation, in a later pass.
   */
  private pendingEnumInstantiations = new Map<
    string,
    {
      declaration: AST.EnumDecl;
      args: AST.TypeNode[];
      location: AST.ASTNode["location"];
    }
  >();

  /**
   * A string that identifies a type exactly, including pointer depth, array
   * and slice dimensions, and generic arguments at every depth. Keys built
   * from a name alone conflate `Resource` with `*Resource` and `Box<int>`
   * with `Box<Resource>`, which lets a safe instantiation stand in for an
   * unsafe one.
   */
  protected typeIdentityKey(type: AST.TypeNode | undefined): string {
    if (!type) return "?";

    if (type.kind === "TupleType") {
      return `(${(type as AST.TupleTypeNode).types
        .map((element) => this.typeIdentityKey(element))
        .join(",")})`;
    }
    if (type.kind !== "BasicType") return type.kind;

    const basic = type as AST.BasicTypeNode;
    const args = (basic.genericArgs ?? []).length
      ? `<${(basic.genericArgs ?? [])
          .map((arg) => this.typeIdentityKey(arg))
          .join(",")}>`
      : "";
    const dimensions = (basic.arrayDimensions ?? [])
      .map((dimension) => (dimension === null ? "[]" : `[${dimension}]`))
      .join("");
    return `${"*".repeat(basic.pointerDepth)}${basic.name}${args}${dimensions}`;
  }

  /** Notes a generic enum use for the deferred payload-ownership check. */
  protected recordEnumInstantiation(
    name: string,
    declaration: AST.EnumDecl,
    args: AST.TypeNode[],
    location: AST.ASTNode["location"],
  ): void {
    if (
      declaration.kind !== "EnumDecl" ||
      args.length === 0 ||
      (declaration.genericParams?.length ?? 0) === 0
    ) {
      return;
    }
    const key = `${name}<${args
      .map((arg) => this.typeIdentityKey(arg))
      .join(",")}>`;
    if (this.pendingEnumInstantiations.has(key)) return;
    this.pendingEnumInstantiations.set(key, { declaration, args, location });
  }

  /**
   * Runs the payload-ownership check for every generic enum instantiation seen
   * while checking. A type parameter hides an owning payload from the
   * declaration, so the arguments have to be known for the walk to see it.
   */
  protected checkRecordedEnumInstantiations(): void {
    const pending = Array.from(this.pendingEnumInstantiations.values());
    this.pendingEnumInstantiations.clear();
    for (const { declaration, args, location } of pending) {
      this.checkEnumPayloadOwnership(
        declaration,
        this.bindGenericArguments(declaration.genericParams, args, new Map()),
        location,
      );
    }
  }

  /**
   * Binds a declaration's type parameters to the arguments at a use. An
   * argument that names an outer parameter is resolved through the enclosing
   * bindings first, so a nested use such as `Box<U>` inside `Outer<U>` sees the
   * concrete type rather than the parameter name.
   */
  protected bindGenericArguments(
    params: AST.GenericParam[] | undefined,
    args: AST.TypeNode[] | undefined,
    outer: Map<string, AST.TypeNode>,
  ): Map<string, AST.TypeNode> {
    const bindings = new Map<string, AST.TypeNode>();
    const names = params ?? [];
    const values = args ?? [];
    for (let i = 0; i < names.length; i++) {
      const arg = values[i];
      if (!arg) continue;
      // Substitute rather than look the argument up by name: an argument can
      // be a wrapper such as `Box<Box<T>>` whose parameters sit at any depth.
      bindings.set(
        names[i]!.name,
        outer.size > 0 ? this.substituteType(arg, outer) : arg,
      );
    }
    return bindings;
  }

  /**
   * Finds the struct whose `@[auto_destroy]` method a value of this type would
   * run, following owned fields, array elements, tuple elements, and inherited
   * fields, through type aliases and generic arguments. Pointers stop the
   * walk, since a pointer does not own its target.
   */
  public findAutoDestroyOwner(
    type: AST.TypeNode | undefined,
    bindings: Map<string, AST.TypeNode> = new Map(),
    visiting: Set<string> = new Set(),
  ): AST.StructDecl | undefined {
    if (!type) return undefined;

    if (type.kind === "TupleType") {
      for (const element of (type as AST.TupleTypeNode).types) {
        const owner = this.findAutoDestroyOwner(element, bindings, visiting);
        if (owner) return owner;
      }
      return undefined;
    }

    if (type.kind !== "BasicType") return undefined;
    const basic = type as AST.BasicTypeNode;
    if (basic.pointerDepth > 0) return undefined;

    // A slice borrows its elements (R-ARR-3), so holding one owns nothing. A
    // fixed array is storage of its own, so the walk continues into it.
    if ((basic.arrayDimensions ?? [])[0] === null) return undefined;

    // A type parameter stands for whatever this use supplies for it.
    const bound = bindings.get(basic.name);
    if (bound) {
      const inner = new Map(bindings);
      inner.delete(basic.name);
      return this.findAutoDestroyOwner(bound, inner, visiting);
    }

    const declaration =
      basic.resolvedDeclaration ??
      (this.currentScope.resolve(basic.name)?.declaration as
        AST.ASTNode | undefined);
    if (!declaration) return undefined;

    // An alias names another type; follow it with its own arguments bound. A
    // generic parameter is registered as an alias of itself, so the name is
    // marked before recursing to keep that from looping.
    if (declaration.kind === "TypeAlias") {
      const alias = declaration as AST.TypeAliasDecl;
      const aliasKey = `alias:${alias.name}`;
      if (visiting.has(aliasKey)) return undefined;
      visiting.add(aliasKey);
      try {
        return this.findAutoDestroyOwner(
          alias.type,
          this.bindGenericArguments(
            alias.genericParams,
            basic.genericArgs,
            bindings,
          ),
          visiting,
        );
      } finally {
        visiting.delete(aliasKey);
      }
    }

    if (declaration.kind !== "StructDecl") return undefined;
    const structDecl = declaration as AST.StructDecl;

    const key = this.typeIdentityKey(basic);
    if (visiting.has(key)) return undefined;
    visiting.add(key);

    const fieldBindings = this.bindGenericArguments(
      structDecl.genericParams,
      basic.genericArgs,
      bindings,
    );

    try {
      const declaresAutoDestroy = structDecl.members.some(
        (member) =>
          member.kind === "FunctionDecl" &&
          (member as AST.FunctionDecl).name === "destroy" &&
          ((member as AST.FunctionDecl).attributes ?? []).some(
            (attribute) => attribute.name === "auto_destroy",
          ),
      );
      if (declaresAutoDestroy) return structDecl;

      for (const member of structDecl.members) {
        if (member.kind !== "StructField") continue;
        const owner = this.findAutoDestroyOwner(
          (member as AST.StructField).type,
          fieldBindings,
          visiting,
        );
        if (owner) return owner;
      }

      for (const parent of structDecl.inheritanceList ?? []) {
        const owner = this.findAutoDestroyOwner(
          parent,
          fieldBindings,
          visiting,
        );
        if (owner) return owner;
      }
    } finally {
      visiting.delete(key);
    }

    return undefined;
  }

  /**
   * True when this expression names existing storage rather than producing a
   * fresh value. Reading one copies what is there; a call or a literal hands
   * over something new instead, and so does an overloaded operator.
   */
  public isPlaceExpression(expr: AST.Expression): boolean {
    switch (expr.kind) {
      case "Identifier":
      case "Member":
        return true;
      case "Index":
        return expr.operatorOverload?.methodName !== "__get__";
      case "Group":
        return this.isPlaceExpression((expr as AST.GroupExpr).expression);
      case "Unary":
        // Computing a pointer does not produce a fresh pointee value.
        return (
          (expr as AST.UnaryExpr).operator.type === TokenType.Star &&
          !expr.operatorOverload
        );
      default:
        return false;
    }
  }

  /**
   * Rejects copying a value that owns a destructor. Aggregates are copied
   * bitwise and there are no move semantics, so a copy leaves two owners and
   * the resource is released twice. Producing a value fresh, and returning or
   * throwing a local, hand ownership over instead of duplicating it. Callers
   * can also reject fresh values where replacement cleanup is unsupported.
   */
  public rejectOwningCopy(
    expr: AST.Expression | undefined,
    type: AST.TypeNode | undefined,
    position: string,
    location: AST.ASTNode["location"],
    allowFreshValues = true,
  ): void {
    if (!expr) return;
    if (allowFreshValues && !this.isPlaceExpression(expr)) {
      this.rejectOwningSlice(expr, type);
      return;
    }
    const owner = this.findAutoDestroyOwner(type ?? expr.resolvedType);
    if (!owner) {
      // In generic code the answer depends on the type arguments; code
      // generation asks again for each instance.
      const copied = type ?? expr.resolvedType;
      if (copied && this.namesTypeParameter(copied)) {
        expr.genericCopy = {
          type: copied,
          position,
          replaces: !allowFreshValues,
        };
      }
      return;
    }

    this.addError(
      owningCopyError(owner.name, position, !allowFreshValues, location),
    );
  }

  public namesTypeParameter(type: AST.TypeNode | undefined): boolean {
    if (type?.kind === "TupleType") {
      return type.types.some((element) => this.namesTypeParameter(element));
    }
    if (type?.kind !== "BasicType" || type.pointerDepth > 0) return false;
    const declaration = (type.resolvedDeclaration ??
      this.currentScope.resolve(type.name)?.declaration) as
      { kind: string } | undefined;
    return (
      declaration?.kind === "GenericParam" ||
      type.genericArgs.some((argument) => this.namesTypeParameter(argument))
    );
  }

  /**
   * Converting a child struct value to its parent keeps the parent part only.
   * When the child part owns something, nothing is left to destroy it.
   */
  public rejectOwningSlice(
    expr: AST.Expression,
    target: AST.TypeNode | undefined,
  ): void {
    if (!target || !expr.resolvedType) return;
    const sliced = this.findOwningSlice(expr.resolvedType, target);
    if (!sliced) return;
    this.addError(
      new CompilerError(
        `Cannot convert '${sliced.child}' to its parent '${sliced.parent}' by value: the part that is cut off owns a destructor`,
        "Nothing would destroy that part. Use a pointer to the parent, or keep the whole value.",
        expr.location,
        OWNING_VALUE_COPIED_CODE,
      ),
    );
  }

  private findOwningSlice(
    source: AST.TypeNode,
    target: AST.TypeNode,
  ): { child: string; parent: string } | undefined {
    const child = this.resolveType(source, false);
    const parent = this.resolveType(target, false);
    if (child.kind === "TupleType" && parent.kind === "TupleType") {
      for (const [index, element] of child.types.entries()) {
        const expected = parent.types[index];
        const sliced = expected && this.findOwningSlice(element, expected);
        if (sliced) return sliced;
      }
      return undefined;
    }
    if (
      child.kind !== "BasicType" ||
      parent.kind !== "BasicType" ||
      child.pointerDepth > 0 ||
      parent.pointerDepth > 0 ||
      child.arrayDimensions.length > 0 ||
      parent.arrayDimensions.length > 0 ||
      namesSameType(child, parent) ||
      this.typeSymbol(parent)?.kind !== "Struct" ||
      !this.findAutoDestroyOwner(child)
    ) {
      return undefined;
    }

    let current: AST.TypeNode | undefined = child;
    while (current?.kind === "BasicType" && !namesSameType(current, parent)) {
      const declaration: AST.ASTNode | undefined =
        this.typeSymbol(current)?.declaration;
      if (declaration?.kind !== "StructDecl") return undefined;
      const struct = declaration as AST.StructDecl;
      const bindings = this.bindGenericArguments(
        struct.genericParams,
        current.genericArgs,
        new Map(),
      );
      const ownsMore = struct.members.some((member) =>
        member.kind === "StructField"
          ? this.findAutoDestroyOwner(member.type, bindings) !== undefined
          : member.kind === "FunctionDecl" && member.name === "destroy",
      );
      if (ownsMore) return { child: child.name, parent: parent.name };
      const next: AST.TypeNode | undefined = struct.inheritanceList[0];
      current = next
        ? this.resolveType(this.substituteType(next, bindings), false)
        : undefined;
    }
    return undefined;
  }

  /**
   * An enum payload is only valid for the variant that is active, so cleanup
   * would have to select a destructor from the tag at run time. That is not
   * implemented, and silently skipping it would leak, so the declaration is
   * rejected instead. Generic payloads are checked again at each
   * instantiation, where the arguments are known.
   */
  protected checkEnumPayloadOwnership(
    decl: AST.EnumDecl,
    bindings: Map<string, AST.TypeNode>,
    location: AST.ASTNode["location"],
  ): void {
    for (const variant of decl.variants) {
      const payloadTypes: AST.TypeNode[] = [];
      const data = variant.dataType;
      if (data?.kind === "EnumVariantTuple") {
        payloadTypes.push(...(data as AST.EnumVariantTuple).types);
      } else if (data?.kind === "EnumVariantStruct") {
        payloadTypes.push(
          ...(data as AST.EnumVariantStruct).fields.map((field) => field.type),
        );
      }

      for (const payloadType of payloadTypes) {
        const owner = this.findAutoDestroyOwner(payloadType, bindings);
        if (!owner) continue;
        this.addError(
          new CompilerError(
            `Enum variant '${decl.name}.${variant.name}' cannot hold '${owner.name}', which has an '@[auto_destroy]' destructor`,
            "Which payload is present is only known at run time, so the destructor would not run and the value would leak. Hold a pointer to the value and free it explicitly, or remove the '@[auto_destroy]' attribute and call 'destroy' yourself.",
            variant.location ?? location,
            AUTO_DESTROY_ENUM_PAYLOAD_CODE,
          ),
        );
      }
    }
  }

  public isCastAllowed(source: AST.TypeNode, target: AST.TypeNode): boolean {
    const resolvedSource = this.resolveType(source);
    const resolvedTarget = this.resolveType(target);

    // Allow casting TO Any from anything, arrays included (R-CONV-11).
    if (
      resolvedTarget.kind === "BasicType" &&
      resolvedTarget.name === "Any" &&
      resolvedTarget.pointerDepth === 0 &&
      !resolvedTarget.arrayDimensions?.length
    ) {
      return true;
    }

    const arrayAllowance = arrayCastAllowance(resolvedSource, resolvedTarget);
    if (arrayAllowance !== undefined) return arrayAllowance;

    // Allow casting FROM Any to anything (unsafe cast)
    if (
      resolvedSource.kind === "BasicType" &&
      resolvedSource.name === "Any" &&
      resolvedSource.pointerDepth === 0
    ) {
      return true;
    }

    if (this.areTypesCompatible(resolvedSource, resolvedTarget)) {
      return true;
    }

    // Allow Func -> Lambda cast
    // We check compatibility in the correct assignment direction (Target <- Source)
    if (
      resolvedSource.kind === "FunctionType" &&
      resolvedTarget.kind === "LambdaType"
    ) {
      if (this.areTypesCompatible(resolvedTarget, resolvedSource)) {
        return true;
      }
    }

    // Allow casting if source or target is a generic parameter
    if (
      (resolvedSource.kind === "BasicType" &&
        resolvedSource.resolvedDeclaration &&
        (resolvedSource.resolvedDeclaration as any).kind === "GenericParam") ||
      (resolvedTarget.kind === "BasicType" &&
        resolvedTarget.resolvedDeclaration &&
        (resolvedTarget.resolvedDeclaration as any).kind === "GenericParam")
    ) {
      return true;
    }

    // Allow casting between function pointers and void pointers (or any pointer)
    if (
      (resolvedSource.kind === "FunctionType" &&
        resolvedTarget.kind === "BasicType" &&
        resolvedTarget.pointerDepth > 0) ||
      (resolvedSource.kind === "BasicType" &&
        resolvedSource.pointerDepth > 0 &&
        resolvedTarget.kind === "FunctionType")
    ) {
      return true;
    }

    if (
      resolvedSource.kind === "BasicType" &&
      resolvedTarget.kind === "BasicType"
    ) {
      // Numeric casts
      if (
        NUMERIC_TYPES.includes(resolvedSource.name) &&
        NUMERIC_TYPES.includes(resolvedTarget.name) &&
        resolvedSource.pointerDepth === 0 &&
        resolvedTarget.pointerDepth === 0
      ) {
        return true;
      }

      // Struct upcasting
      if (
        resolvedSource.pointerDepth === 0 &&
        resolvedTarget.pointerDepth === 0 &&
        resolvedSource.resolvedDeclaration &&
        resolvedSource.resolvedDeclaration.kind === "StructDecl" &&
        resolvedTarget.resolvedDeclaration &&
        resolvedTarget.resolvedDeclaration.kind === "StructDecl"
      ) {
        if (this.isSubtype(resolvedSource, resolvedTarget)) {
          return true;
        }
      }

      // Struct <-> Primitive inheritance
      if (
        resolvedSource.pointerDepth === 0 &&
        resolvedTarget.pointerDepth === 0
      ) {
        // Case 1: Struct -> Primitive (e.g. MyInt -> int)
        if (
          resolvedSource.kind === "BasicType" &&
          resolvedSource.resolvedDeclaration &&
          resolvedSource.resolvedDeclaration.kind === "StructDecl" &&
          resolvedTarget.kind === "BasicType"
        ) {
          const structDecl =
            resolvedSource.resolvedDeclaration as AST.StructDecl;
          if (
            structDecl.inheritanceList &&
            structDecl.inheritanceList.length > 0
          ) {
            // Check if the first inherited type is the target primitive
            const parent = structDecl.inheritanceList[0]!;
            const resolvedParent = this.resolveType(parent);

            // Fix: Ensure parent is not a struct (to avoid matching implicit 'Type' inheritance)
            if (
              resolvedParent.kind === "BasicType" &&
              !this.isStructType(resolvedParent.name) &&
              this.areTypesCompatible(resolvedParent, resolvedTarget)
            ) {
              return true;
            }
          }
        }

        // Case 2: Primitive -> Struct (e.g. int -> MyInt)
        if (
          resolvedTarget.kind === "BasicType" &&
          resolvedTarget.resolvedDeclaration &&
          resolvedTarget.resolvedDeclaration.kind === "StructDecl" &&
          resolvedSource.kind === "BasicType"
        ) {
          const structDecl =
            resolvedTarget.resolvedDeclaration as AST.StructDecl;
          if (
            structDecl.inheritanceList &&
            structDecl.inheritanceList.length > 0
          ) {
            // Check if the first inherited type is the source primitive
            const parent = structDecl.inheritanceList[0]!;
            const resolvedParent = this.resolveType(parent);

            // Fix: Ensure parent is not a struct
            if (
              resolvedParent.kind === "BasicType" &&
              !this.isStructType(resolvedParent.name) &&
              this.areTypesCompatible(resolvedParent, resolvedSource)
            ) {
              return true;
            }
          }
        }
      }

      // Pointer casts
      if (resolvedSource.pointerDepth > 0 && resolvedTarget.pointerDepth > 0) {
        return true;
      }

      // Pointer to int / int to pointer
      if (
        (resolvedSource.pointerDepth > 0 &&
          ["i64", "u64", "long", "ulong", "int", "uint", "i32", "u32"].includes(
            resolvedTarget.name,
          )) ||
        (resolvedTarget.pointerDepth > 0 &&
          ["i64", "u64", "long", "ulong", "int", "uint", "i32", "u32"].includes(
            resolvedSource.name,
          ))
      ) {
        return true;
      }
    }

    return false;
  }

  public isImplicitWideningAllowed(
    source: AST.TypeNode,
    target: AST.TypeNode,
  ): boolean {
    return TypeUtils.isImplicitWideningAllowed(source, target, (t) =>
      this.resolveType(t),
    );
  }

  // ========== Scope Management ==========

  public enterScope(): void {
    this.currentScope = this.currentScope.enterScope();
  }

  public exitScope(): void {
    this.currentScope = this.currentScope.exitScope();
  }

  public addError(error: CompilerError): void {
    if (this.collectAllErrors) {
      this.errors.push(error);
    } else {
      throw error;
    }
  }

  public addWarning(warning: CompilerError): void {
    this.warnings.push(warning);
  }

  public recordFailedImportSymbols(stmt: AST.ImportStmt): void {
    const failedNames = new Set<string>();
    if (stmt.namespace) {
      failedNames.add(stmt.namespace);
    }
    for (const item of stmt.items) {
      failedNames.add(item.alias || item.name);
    }
    if (failedNames.size === 0) {
      return;
    }

    const file = stmt.location.file;
    const existing = this.failedImportSymbolsByFile.get(file) ?? new Set();
    for (const name of failedNames) {
      existing.add(name);
    }
    this.failedImportSymbolsByFile.set(file, existing);
  }

  public clearFailedImportSymbolsForProgram(program: AST.Program): void {
    if (this.failedImportSymbolsByFile.size === 0) {
      return;
    }

    const files = new Set<string>();
    for (const stmt of program.statements) {
      files.add(stmt.location.file);
    }
    for (const file of files) {
      this.failedImportSymbolsByFile.delete(file);
    }
  }

  /** Keeps an error that only repeats an earlier failure out of reports. */
  public markImportCascade(error: CompilerError): void {
    this.importCascadeErrors.add(error);
  }

  public shouldSuppressUndefinedIdentifier(
    name: string,
    location: SourceLocation,
  ): boolean {
    return (
      this.failedImportSymbolsByFile.get(location.file)?.has(name) ?? false
    );
  }
}
