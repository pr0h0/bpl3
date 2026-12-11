export [TypeKind];
export [SemanticType];

import [String] from "std/string.bpl";
import [Array] from "std/array.bpl";

enum TypeKind {
    Void,
    Int,
    Float,
    Bool,
    Char,
    Pointer,
    Array,
    Struct,
    Function,
    Tuple,
    Enum,
}

struct SemanticType {
    kind: TypeKind,
    name: String,
    size: int,
    align: int,

    # For Pointer/Array
    base: *SemanticType,

    # For Struct/Enum
    # We might reference the AST Symbol
    symbol: *void,

    frame isInteger(this: *SemanticType) ret bool {
        return this.kind == TypeKind.Int; # Simplification
    }
}
