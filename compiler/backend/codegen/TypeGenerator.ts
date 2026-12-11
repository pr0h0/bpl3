import { PRIMITIVE_TYPES, getPrimitiveType } from "../../common/PrimitiveTypes";
import type { AST } from "../..";
import { CompilerError } from "../../common/CompilerError";
import { codeGenLog } from "../../common/Logger";
import { StructEnumGenerator } from "./StructEnumGenerator";
import { getCAbiKind } from "./abi/CAbi";
import { TypeSubstitution } from "../../middleend/TypeUtils";
import {
  type ArrayTypeNode,
  isFixedArrayTypeNode as isLoweredFixedArrayTypeNode,
  isSliceTypeNode as isLoweredSliceTypeNode,
} from "../../middleend/lowering/ImplicitConversions";
import {
  isSigned as isSignedTypeName,
  isIntegerType as isLLVMIntegerType,
} from "./utils";

/** Exception type id bit marking a heap-boxed (struct) payload. */
export const BOXED_EXCEPTION_TYPE = 0x40000000;

/**
 * DWARF basic type information: [displayName, sizeInBits, encoding]
 * Encoding values: 2=boolean, 4=float, 5=signed, 6=signed_char, 7=unsigned, 8=unsigned_char
 */
const DWARF_BASIC_TYPES: Record<string, [string, number, number]> =
  Object.fromEntries(
    Object.entries(PRIMITIVE_TYPES).map(([name, info]) => [
      name,
      [
        info.debugName,
        info.kind === "boolean" ? 8 : info.bits,
        info.debugEncoding,
      ],
    ]),
  );
const SIMPLE_BUILTIN_LLVM_TYPES: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(PRIMITIVE_TYPES).map(([name, info]) => [
      name,
      info.llvmType,
    ]),
  ),
  void: "void",
  string: "i8*",
  null: "i8*",
  nullptr: "i8*",
};

function resolveSimpleBuiltinLlvmType(
  type: AST.BasicTypeNode,
): string | undefined {
  const basicType = type;
  if (
    basicType.pointerDepth !== 0 ||
    basicType.arrayDimensions.length !== 0 ||
    basicType.genericArgs.length !== 0 ||
    basicType.variableDeclaration ||
    basicType.aliasDeclaration ||
    basicType.isPointerToArray
  ) {
    return undefined;
  }

  const name = basicType.name;
  if (
    name.length === 3 &&
    name.charCodeAt(0) === 105 &&
    name.charCodeAt(1) === 51 &&
    name.charCodeAt(2) === 50
  ) {
    return "i32";
  }
  return SIMPLE_BUILTIN_LLVM_TYPES[name];
}

/**
 * Handles AST TypeNode to LLVM type conversions.
 *
 * Provides type resolution, name mangling, function type generation,
 * and DWARF debug type information emission.
 *
 * @extends StructEnumGenerator
 * @see ARCHITECTURE.md for the full inheritance hierarchy
 */
/**
 * Runtime check helpers defined in lib/errors.bpl. They keep their symbol
 * names, skip stack-depth hooks, and are emitted only when referenced.
 */
export function isRuntimeHelperName(name: string): boolean {
  return name.startsWith("__bpl_");
}

export abstract class TypeGenerator extends StructEnumGenerator {
  /** Whether a type is a `*Spec`, held by value as `{ data, vtable }`. */
  protected isSpecPointerType(type: AST.TypeNode | undefined): boolean {
    if (type && this.currentTypeMap.size > 0)
      type = this.substituteType(type, this.currentTypeMap);
    return (
      type?.kind === "BasicType" &&
      type.pointerDepth === 1 &&
      this.namesBareSpec({ ...type, pointerDepth: 0 })
    );
  }

  /** Whether a type names a spec itself, also as an alias or parameter. */
  private namesBareSpec(type: AST.TypeNode): boolean {
    if (
      type.kind !== "BasicType" ||
      type.pointerDepth > 0 ||
      type.arrayDimensions.length > 0
    )
      return false;
    const mapped = this.currentTypeMap.get(type.name);
    if (mapped)
      return (
        !(mapped.kind === "BasicType" && mapped.name === type.name) &&
        this.namesBareSpec(mapped)
      );
    if (this.getSpecDeclarationForType(type)) return true;
    const alias = this.typeAliasMap.get(type.name);
    return alias !== undefined && this.namesBareSpec(alias.type);
  }

  /**
   * The LLVM type of `levels` pointers to `type`. A `*Spec` is the pair that
   * stands for the spec itself, so its first level adds nothing (R-SPEC-4).
   */
  private addPointerLevels(
    llvmType: string,
    type: AST.TypeNode,
    levels: number,
  ): string {
    const added = levels > 0 && this.namesBareSpec(type) ? levels - 1 : levels;
    return llvmType + "*".repeat(added);
  }

  /** The spec declaration a type node denotes, if it denotes one. */
  /**
   * Finds the declaration that implements a spec method for this struct,
   * following the inheritance chain, and the mangled name of the struct that
   * owns it. An inherited method's symbol belongs to the ancestor, not to the
   * struct being converted.
   */
  protected findSpecMethodImplementation(
    structDecl: AST.StructDecl,
    structMangledName: string,
    methodName: string,
    bindings: Map<string, AST.TypeNode> = new Map(),
  ):
    | {
        method: AST.FunctionDecl;
        owner: string;
        bindings: Map<string, AST.TypeNode>;
      }
    | undefined {
    const declared = structDecl.members.find(
      (member) =>
        member.kind === "FunctionDecl" &&
        (member as AST.FunctionDecl).name === methodName,
    ) as AST.FunctionDecl | undefined;
    if (declared) {
      return { method: declared, owner: structMangledName, bindings };
    }

    for (const parent of structDecl.inheritanceList ?? []) {
      if (parent.kind !== "BasicType") continue;
      const parentDecl =
        (parent.resolvedDeclaration as AST.StructDecl | undefined) ??
        this.structMap.get(parent.name);
      if (!parentDecl || parentDecl.kind !== "StructDecl") continue;

      // The parent's own type parameters are bound to the arguments this
      // child supplies, resolved through the bindings gathered so far, so a
      // method inherited from `Base<T>` is emitted for the concrete `Base<int>`.
      const parentArgs = (parent.genericArgs ?? []).map((arg) =>
        bindings.size > 0 ? this.substituteType(arg, bindings) : arg,
      );
      const parentBindings = new Map<string, AST.TypeNode>();
      (parentDecl.genericParams ?? []).forEach((param, index) => {
        const arg = parentArgs[index];
        if (arg) parentBindings.set(param.name, arg);
      });

      let parentMangled = parentDecl.name;
      if (parentArgs.length > 0) {
        const resolved = this.resolveMonomorphizedType(parentDecl, parentArgs);
        parentMangled = resolved.startsWith("%struct.")
          ? resolved.slice("%struct.".length)
          : resolved;
      }

      const inherited = this.findSpecMethodImplementation(
        parentDecl,
        parentMangled,
        methodName,
        parentBindings,
      );
      if (inherited) return inherited;
    }

    return undefined;
  }

  protected getSpecDeclarationForType(
    typeNode: AST.TypeNode,
  ): AST.SpecDecl | undefined {
    if (typeNode.kind !== "BasicType") return undefined;
    const byName = this.specMap.get(typeNode.name);
    if (byName) return byName;
    if (typeNode.resolvedDeclaration?.kind === "SpecDecl") {
      return typeNode.resolvedDeclaration as AST.SpecDecl;
    }
    return undefined;
  }

  protected abstract allocateStack(name: string, type: string): string;

  protected applyArrayDimensions(
    llvmType: string,
    dimensions?: (number | null)[],
  ): string {
    if (!dimensions || dimensions.length === 0) return llvmType;
    const [outer, ...innerDimensions] = dimensions;
    const innerType = this.applyArrayDimensions(llvmType, innerDimensions);
    if (outer === null) return `{ ${innerType}*, i64 }`;
    return `[${outer} x ${innerType}]`;
  }

  protected isSliceTypeNode(
    type: AST.TypeNode | undefined,
  ): type is ArrayTypeNode {
    return isLoweredSliceTypeNode(type);
  }

  protected isFixedArrayTypeNode(
    type: AST.TypeNode | undefined,
  ): type is ArrayTypeNode {
    return isLoweredFixedArrayTypeNode(type);
  }

  protected getArrayElementTypeNode(type: ArrayTypeNode): ArrayTypeNode {
    const element = {
      ...type,
      arrayDimensions: type.arrayDimensions.slice(1),
    };
    if (
      type.kind === "BasicType" &&
      element.kind === "BasicType" &&
      type.aliasDeclaration
    ) {
      const alias = type.aliasTarget ?? type.aliasDeclaration.type;
      const aliasDimensions = this.getEffectiveModifiers(alias).arrayDimensions;
      if (type.arrayDimensions.length <= aliasDimensions.length) {
        // Indexing inside the alias consumes part of its own shape. Reopening
        // the original alias would incorrectly restore the removed dimension.
        delete element.aliasDeclaration;
        delete element.aliasTarget;
        delete element.variableDeclaration;
      }
    }
    return element;
  }

  protected emitSliceFromArrayAddress(
    arrayAddr: string,
    sourceArrayType: ArrayTypeNode,
    destSliceType: ArrayTypeNode,
  ): string {
    const length = sourceArrayType.arrayDimensions[0];
    if (length === null || length === undefined) {
      throw new CompilerError(
        "Cannot build slice from dynamic array",
        "Slice conversion requires a fixed-size source array.",
        sourceArrayType.location,
      );
    }

    const sourceType = this.resolveType(sourceArrayType);
    const elementType = this.resolveType(
      this.getArrayElementTypeNode(sourceArrayType),
    );
    const destType = this.resolveType(destSliceType);

    const dataPtr = this.newRegister();
    this.emit(
      `  ${dataPtr} = getelementptr inbounds ${sourceType}, ${sourceType}* ${arrayAddr}, i64 0, i64 0`,
    );

    const withData = this.newRegister();
    this.emit(
      `  ${withData} = insertvalue ${destType} undef, ${elementType}* ${dataPtr}, 0`,
    );

    const withLength = this.newRegister();
    this.emit(
      `  ${withLength} = insertvalue ${destType} ${withData}, i64 ${length}, 1`,
    );
    return withLength;
  }

  protected emitPointerFromArrayAddress(
    arrayAddr: string,
    sourceArrayType: ArrayTypeNode,
  ): string {
    const sourceType = this.resolveType(sourceArrayType);
    const elementPtr = this.newRegister();
    this.emit(
      `  ${elementPtr} = getelementptr inbounds ${sourceType}, ${sourceType}* ${arrayAddr}, i64 0, i64 0`,
    );
    return elementPtr;
  }

  protected emitSliceFromArrayValue(
    val: string,
    sourceArrayType: ArrayTypeNode,
    destSliceType: ArrayTypeNode,
  ): string {
    const sourceType = this.resolveType(sourceArrayType);
    const spill = this.allocateStack(
      `slice_array_${this.labelCount++}`,
      sourceType,
    );
    this.emit(`  store ${sourceType} ${val}, ${sourceType}* ${spill}`);
    return this.emitSliceFromArrayAddress(
      spill,
      sourceArrayType,
      destSliceType,
    );
  }

  protected emitPointerFromArrayValue(
    val: string,
    sourceArrayType: ArrayTypeNode,
  ): string {
    const sourceType = this.resolveType(sourceArrayType);
    const spill = this.allocateStack(
      `array_decay_${this.labelCount++}`,
      sourceType,
    );
    this.emit(`  store ${sourceType} ${val}, ${sourceType}* ${spill}`);
    return this.emitPointerFromArrayAddress(spill, sourceArrayType);
  }

  protected getMangledName(
    name: string,
    type: AST.FunctionTypeNode,
    isExtern: boolean = false,
    genericArgs: AST.TypeNode[] = [],
  ): string {
    if (name === "main" || isExtern || isRuntimeHelperName(name)) return name;
    let mangled = `${name}_${this.mangleTypeList(type.paramTypes)}`;
    if (genericArgs.length > 0) {
      mangled += "_" + this.mangleTypeList(genericArgs);
    }
    return mangled;
  }

  private mangleTypeList(
    types: AST.TypeNode[],
    emptyValue: string = "",
  ): string {
    if (types.length === 0) return emptyValue;

    let result = this.mangleType(types[0]!);
    for (let i = 1; i < types.length; i++) {
      result += "_" + this.mangleType(types[i]!);
    }
    return result;
  }

  protected getDwarfTypeId(type: AST.TypeNode, depth: number = 0): number {
    if (!this.generateDwarf) return 0;
    if (depth > 50) {
      // Avoid infinite recursion for deeply nested generic types
      return 0; // void
    }

    // Inside a monomorphized body, `T` must describe the concrete type; an
    // unsubstituted parameter has no DWARF type and crashes clang (BUG-429).
    if (depth === 0 && this.currentTypeMap.size > 0) {
      type = this.substituteType(type, this.currentTypeMap);
    }

    const resolvedName = this.resolveType(type);
    const pointerBits = this.getLayoutCalculator().get("i8*").size * 8;

    // Pointers
    if (resolvedName.endsWith("*")) {
      // We need to find the pointee type.
      // This is tricky because resolveType returns a string.
      // We need to inspect the AST node.
      if (type.kind === "BasicType") {
        if (type.pointerDepth > 0) {
          // Create a copy of the type with one less pointer depth
          const pointeeType: AST.BasicTypeNode = {
            ...type,
            pointerDepth: type.pointerDepth - 1,
          };
          const pointeeId = this.getDwarfTypeId(pointeeType, depth + 1);
          return this.debugInfoGenerator.createPointerType(
            pointeeId,
            pointerBits,
          );
        }
      }
      // Fallback for other pointer types (e.g. function pointers, or if we can't deduce)
      // Just use void*
      const voidId = 0;
      return this.debugInfoGenerator.createPointerType(voidId, pointerBits);
    }

    // Basic Types
    let primitiveName = "";
    if (type.kind === "BasicType") {
      // Check for type aliases
      if (this.typeAliasMap.has(type.name)) {
        const aliasDecl = this.typeAliasMap.get(type.name)!;

        // If it's a generic alias, we need to substitute args
        if (aliasDecl.genericParams && aliasDecl.genericParams.length > 0) {
          if (type.genericArgs && type.genericArgs.length > 0) {
            const typeMap = new Map<string, AST.TypeNode>();
            for (let i = 0; i < aliasDecl.genericParams.length; i++) {
              if (i < type.genericArgs.length) {
                typeMap.set(
                  aliasDecl.genericParams[i]!.name,
                  type.genericArgs[i]!,
                );
              }
            }
            const substituted = this.substituteType(aliasDecl.type, typeMap);
            return this.getDwarfTypeId(substituted, depth + 1);
          }
        }

        // Non-generic alias or generic alias used without args
        return this.getDwarfTypeId(aliasDecl.type, depth + 1);
      }

      primitiveName = type.name;
    }

    // Check primitive type using lookup table
    if (
      primitiveName &&
      type.kind === "BasicType" &&
      type.arrayDimensions.length === 0
    ) {
      const dwarfInfo = DWARF_BASIC_TYPES[primitiveName];
      if (dwarfInfo) {
        return this.debugInfoGenerator.createBasicType(
          dwarfInfo[0],
          dwarfInfo[1],
          dwarfInfo[2],
        );
      }
      if (primitiveName === "void") {
        return 0;
      }
    }

    // Fallback using resolvedName (for non-BasicTypes or unresolved aliases)
    const resolvedDwarfInfo = DWARF_BASIC_TYPES[resolvedName];
    if (resolvedDwarfInfo) {
      return this.debugInfoGenerator.createBasicType(
        resolvedDwarfInfo[0],
        resolvedDwarfInfo[1],
        resolvedDwarfInfo[2],
      );
    }
    if (resolvedName === "void") {
      return 0;
    }

    // Function Types (Raw Pointers)
    if (type.kind === "FunctionType") {
      // Treat as void* for now in debug info
      return this.debugInfoGenerator.createPointerType(0, pointerBits);
    }

    // Lambda Types (Closures)
    if (type.kind === "LambdaType") {
      const voidPtrId = this.debugInfoGenerator.createPointerType(
        0,
        pointerBits,
      );
      const fileId = this.debugInfoGenerator.getFileNodeId(
        this.currentFilePath,
      );

      // Create members for { i8*, i8* }
      const funcMember = this.debugInfoGenerator.createMemberType(
        "func_ptr",
        fileId,
        0,
        pointerBits,
        0,
        voidPtrId,
      );
      const envMember = this.debugInfoGenerator.createMemberType(
        "env_ptr",
        fileId,
        0,
        pointerBits,
        pointerBits,
        voidPtrId,
      );

      const lambdaType = type as AST.LambdaTypeNode;
      const retName = this.resolveType(lambdaType.returnType);
      const paramNames = lambdaType.paramTypes
        .map((p) => this.resolveType(p))
        .join("_");
      const closureName = `Closure_${retName}_${paramNames}`.replace(
        /[^a-zA-Z0-9_]/g,
        "_",
      );

      return this.debugInfoGenerator.createStructType(
        closureName,
        pointerBits * 2,
        fileId,
        0,
        [funcMember, envMember],
      );
    }

    // Arrays
    if (
      type.kind === "BasicType" &&
      type.arrayDimensions &&
      type.arrayDimensions.length > 0
    ) {
      const size = type.arrayDimensions[0];
      if (size === null) {
        // Dynamic array / Slice
        // Struct { data: T*, len: i64 }

        // Element type (rest of dimensions)
        let elementTypeNode: AST.BasicTypeNode;
        if (type.arrayDimensions.length > 1) {
          elementTypeNode = {
            ...type,
            arrayDimensions: type.arrayDimensions.slice(1),
          };
        } else {
          elementTypeNode = {
            ...type,
            arrayDimensions: [],
          };
        }

        const elementTypeId = this.getDwarfTypeId(elementTypeNode, depth + 1);
        const ptrTypeId = this.debugInfoGenerator.createPointerType(
          elementTypeId,
          pointerBits,
        );
        const i64TypeId = this.debugInfoGenerator.createBasicType(
          "long",
          64,
          5,
        );

        const fileId = this.debugInfoGenerator.getFileNodeId(
          this.currentFilePath,
        );

        const sliceLayout = this.getTypeLayout(type);
        // Create members
        const dataMember = this.debugInfoGenerator.createMemberType(
          "data",
          fileId,
          0,
          pointerBits,
          0,
          ptrTypeId,
        );
        const lenMember = this.debugInfoGenerator.createMemberType(
          "len",
          fileId,
          0,
          64,
          sliceLayout.offsets![1]! * 8,
          i64TypeId,
        );

        // Use a safe name for the slice type
        const elementTypeName = this.resolveType(elementTypeNode).replace(
          /[^a-zA-Z0-9_]/g,
          "_",
        );

        return this.debugInfoGenerator.createStructType(
          `slice_${elementTypeName}`,
          sliceLayout.size * 8,
          fileId,
          0,
          [dataMember, lenMember],
        );
      }

      // Element type
      let elementTypeNode: AST.BasicTypeNode;
      if (type.arrayDimensions.length > 1) {
        elementTypeNode = {
          ...type,
          arrayDimensions: type.arrayDimensions.slice(1),
        };
      } else {
        elementTypeNode = {
          ...type,
          arrayDimensions: [],
        };
      }

      const elementTypeId = this.getDwarfTypeId(elementTypeNode, depth + 1);
      const elementSizeInBits = this.getTypeSizeInBits(elementTypeNode);
      const sizeInBits = size! * elementSizeInBits;
      const alignInBits = this.getTypeLayout(elementTypeNode).alignment * 8;

      return this.debugInfoGenerator.createArrayType(
        size!,
        elementTypeId,
        sizeInBits,
        alignInBits,
      );
    }

    // Structs
    if (type.kind === "BasicType") {
      const structDecl = this.structMap.get(type.name);
      if (structDecl) {
        // Check if we already created this struct type to avoid recursion
        // DebugInfoGenerator caches by name, but we need to compute elements.
        // We can use a placeholder or forward declaration if needed, but for now let's just compute.

        // We need to compute fields.
        let fields = this.getAllStructFields(structDecl);
        let structName = structDecl.name;

        // Handle generics
        if (
          type.genericArgs &&
          type.genericArgs.length > 0 &&
          structDecl.genericParams
        ) {
          const typeMap = new Map<string, AST.TypeNode>();
          for (let i = 0; i < structDecl.genericParams.length; i++) {
            if (i < type.genericArgs.length) {
              typeMap.set(
                structDecl.genericParams[i]!.name,
                type.genericArgs[i]!,
              );
            }
          }

          fields = fields.map((field) => ({
            ...field,
            type: this.substituteType(field.type, typeMap),
          }));

          // Update struct name for DWARF to avoid collision with generic template
          const argNames = type.genericArgs
            .map((arg) => this.mangleType(arg))
            .join("_");
          structName = `${structDecl.name}_${argNames}`;
        }

        // Check cache to avoid recursion
        if (this.debugInfoGenerator.hasType(`struct:${structName}`)) {
          return this.debugInfoGenerator.getType(`struct:${structName}`)!;
        }

        const fileId = this.debugInfoGenerator.getFileNodeId(
          structDecl.location.file,
        );

        // Create Forward Declaration to handle recursion
        this.debugInfoGenerator.createForwardDecl(
          "DW_TAG_structure_type",
          structName,
          fileId,
          structDecl.location?.startLine || 0,
        );

        const elements: number[] = [];
        let offset = 0;

        const layout = this.getTypeLayout(type);
        const hiddenFields =
          (layout.offsets?.length ?? fields.length) - fields.length;
        for (let i = 0; i < fields.length; i++) {
          const field = fields[i]!;
          const fieldTypeId = this.getDwarfTypeId(field.type, depth + 1);
          const size = this.getTypeSizeInBits(field.type);
          offset = layout.offsets![i + hiddenFields]! * 8;

          const memberId = this.debugInfoGenerator.createMemberType(
            field.name,
            fileId,
            field.location?.startLine || 0,
            size,
            offset,
            fieldTypeId,
          );
          elements.push(memberId);
        }

        return this.debugInfoGenerator.createStructType(
          structName,
          layout.size * 8, // Includes tail padding and the hidden vtable.
          fileId,
          structDecl.location?.startLine || 0,
          elements,
          true, // Force update
        );
      }
    }

    // Tuples
    if (type.kind === "TupleType") {
      const tupleType = type as AST.TupleTypeNode;
      const elements: number[] = [];
      const layout = this.getTypeLayout(type);
      const fileId = this.debugInfoGenerator.getFileNodeId(
        this.currentFilePath,
      );

      for (let i = 0; i < tupleType.types.length; i++) {
        const fieldType = tupleType.types[i]!;
        const fieldTypeId = this.getDwarfTypeId(fieldType, depth + 1);
        const fieldSize = this.getTypeSizeInBits(fieldType);

        const memberId = this.debugInfoGenerator.createMemberType(
          `_${i}`,
          fileId,
          0,
          fieldSize,
          layout.offsets![i]! * 8,
          fieldTypeId,
        );
        elements.push(memberId);
      }

      return this.debugInfoGenerator.createStructType(
        `tuple_${elements.length}`, // Simplified name
        layout.size * 8,
        fileId,
        0,
        elements,
      );
    }

    // Enums
    if (type.kind === "BasicType") {
      let enumDecl = this.enumDeclMap.get(type.name);

      // Try to use resolved declaration if name lookup failed
      if (
        !enumDecl &&
        type.resolvedDeclaration &&
        type.resolvedDeclaration.kind === "EnumDecl"
      ) {
        enumDecl = type.resolvedDeclaration as AST.EnumDecl;
      }

      // Fallback: try stripping namespace
      if (!enumDecl && type.name.includes(".")) {
        const parts = type.name.split(".");
        const simpleName = parts[parts.length - 1]!;
        enumDecl = this.enumDeclMap.get(simpleName);
      }

      if (enumDecl) {
        const fileId = this.debugInfoGenerator.getFileNodeId(
          enumDecl.location.file,
        );

        let enumName = enumDecl.name;
        let maxSize = 0;

        // Handle generics
        if (
          type.genericArgs &&
          type.genericArgs.length > 0 &&
          enumDecl.genericParams
        ) {
          const argNames = type.genericArgs
            .map((arg) => this.mangleType(arg))
            .join("_");
          enumName = `${enumDecl.name}_${argNames}`;

          // Check cache to avoid recursion
          if (this.debugInfoGenerator.hasType(`struct:${enumName}`)) {
            return this.debugInfoGenerator.getType(`struct:${enumName}`)!;
          }

          // No forward declaration needed for Enums as we erase payload to bytes
          // and don't reference the type recursively in the DWARF structure.

          const i32TypeId = this.debugInfoGenerator.createBasicType(
            "int",
            32,
            5,
          );
          const i8TypeId = this.debugInfoGenerator.createBasicType(
            "char",
            8,
            8,
          );

          // Calculate payload size
          let payloadSize = 0;
          if (this.enumDataSizes.has(enumName)) {
            payloadSize = this.enumDataSizes.get(enumName)!;
          } else {
            // Substitute types to calculate size
            const typeMap = new Map<string, AST.TypeNode>();
            const basicType = type as AST.BasicTypeNode;
            for (let i = 0; i < enumDecl.genericParams.length; i++) {
              if (i < basicType.genericArgs.length) {
                typeMap.set(
                  enumDecl.genericParams[i]!.name,
                  basicType.genericArgs[i]!,
                );
              }
            }

            const substitutedDecl: AST.EnumDecl = {
              ...enumDecl,
              variants: enumDecl.variants.map((v) => {
                if (!v.dataType) return v;
                if (v.dataType.kind === "EnumVariantTuple") {
                  return {
                    ...v,
                    dataType: {
                      ...v.dataType,
                      types: v.dataType.types.map((t) =>
                        this.substituteType(t, typeMap),
                      ),
                    },
                  };
                } else if (v.dataType.kind === "EnumVariantStruct") {
                  return {
                    ...v,
                    dataType: {
                      ...v.dataType,
                      fields: v.dataType.fields.map((f) => ({
                        ...f,
                        type: this.substituteType(f.type, typeMap),
                      })),
                    },
                  };
                }
                return v;
              }),
            };

            payloadSize = this.calculateEnumMaxSize(substitutedDecl);
            this.enumDataSizes.set(enumName, payloadSize);
          }

          const elements: number[] = [];
          const tagMember = this.debugInfoGenerator.createMemberType(
            "tag",
            fileId,
            enumDecl.location.startLine,
            32,
            0,
            i32TypeId,
          );
          elements.push(tagMember);

          if (payloadSize > 0) {
            const payloadArrayTypeId = this.debugInfoGenerator.createArrayType(
              payloadSize,
              i8TypeId,
              payloadSize * 8,
              8,
            );

            // Payload offset includes padding required by its alignment.
            const payloadMember = this.debugInfoGenerator.createMemberType(
              "payload",
              fileId,
              enumDecl.location.startLine,
              payloadSize * 8,
              this.getTypeLayout(type).offsets![1]! * 8,
              payloadArrayTypeId,
            );
            elements.push(payloadMember);
          }

          return this.debugInfoGenerator.createStructType(
            enumName,
            this.getTypeSizeInBits(type),
            fileId,
            enumDecl.location.startLine,
            elements,
          );
        }
        // Non-generic
        if (this.debugInfoGenerator.hasType(`struct:${enumName}`)) {
          return this.debugInfoGenerator.getType(`struct:${enumName}`)!;
        }

        // No forward declaration needed for Enums

        let size = this.enumDataSizes.get(type.name);
        if (size === undefined) {
          size = this.calculateEnumMaxSize(enumDecl);
          this.enumDataSizes.set(type.name, size);
        }
        maxSize = size;

        // Create DWARF struct
        // Tag plus aligned payload storage; expose payload bytes in DWARF.
        const elements: number[] = [];

        // Tag (i32)
        const intTypeId = this.debugInfoGenerator.createBasicType("int", 32, 5);
        const tagMember = this.debugInfoGenerator.createMemberType(
          "tag",
          fileId,
          enumDecl.location.startLine,
          32,
          0,
          intTypeId,
        );
        elements.push(tagMember);

        // Data (array of i8) - only if maxSize > 0
        if (maxSize > 0) {
          const u8TypeId = this.debugInfoGenerator.createBasicType(
            "unsigned char",
            8,
            8,
          );
          const arrayTypeId = this.debugInfoGenerator.createArrayType(
            maxSize,
            u8TypeId,
            maxSize * 8,
            8,
          );

          const dataMember = this.debugInfoGenerator.createMemberType(
            "data",
            fileId,
            enumDecl.location.startLine,
            maxSize * 8,
            this.getTypeLayout(type).offsets![1]! * 8,
            arrayTypeId,
          );
          elements.push(dataMember);
        }

        const totalSize = this.getTypeSizeInBits(type);

        return this.debugInfoGenerator.createStructType(
          enumName,
          totalSize,
          fileId,
          enumDecl.location.startLine,
          elements,
          false, // No forward declaration to overwrite
        );
      }
    }

    // Anything else (e.g. built-in structs such as `Any`) gets an opaque
    // type of the right size: a variable typed `null` crashes clang.
    let sizeInBits = 0;
    try {
      sizeInBits = this.getTypeSizeInBits(type);
    } catch {
      sizeInBits = 0;
    }
    return this.debugInfoGenerator.createStructType(
      resolvedName.replace(/^%struct\./, "").replace(/[^a-zA-Z0-9_]/g, "_"),
      sizeInBits,
      this.debugInfoGenerator.getFileNodeId(this.currentFilePath),
      0,
      [],
    );
  }

  protected getTypeIdFromNode(type: AST.TypeNode): number {
    const llvmType = this.resolveType(type);
    // A clause handles exactly its own type. Named types have their own LLVM
    // name; scalars, pointers to them and callables that differ only in the
    // source language, such as int and uint, share an LLVM type.
    const key = llvmType.startsWith("%")
      ? llvmType
      : this.mangleType(this.resolveInstantiatedValueType(type));
    let id = this.typeIdMap.get(key);
    if (id === undefined) {
      id = this.nextTypeId++;
      this.typeIdMap.set(key, id);
    }
    // Thrown aggregates travel in a heap box; the tag lets every handler,
    // including catch-alls, release it.
    return this.isBoxedException(llvmType) ? id | BOXED_EXCEPTION_TYPE : id;
  }

  /**
   * Structs, enums and fat pointers do not fit the 64-bit exception slot, so
   * a throw carries them in a heap box. Pointers and scalars travel directly.
   */
  protected isBoxedException(llvmType: string): boolean {
    return /^[%{]/.test(llvmType) && !llvmType.endsWith("*");
  }

  protected getAllStructFields(decl: AST.StructDecl): AST.StructField[] {
    const canUseCache = this.canCacheStructFieldList(decl);
    if (canUseCache) {
      const cached = this.structFieldListCache.get(decl);
      if (cached) {
        return cached;
      }
    }

    let fields: AST.StructField[] = [];
    if (decl.inheritanceList) {
      for (const typeNode of decl.inheritanceList) {
        if (typeNode.kind === "BasicType") {
          // Check for generic instantiation
          if (typeNode.genericArgs && typeNode.genericArgs.length > 0) {
            const baseDecl =
              (typeNode.resolvedDeclaration as AST.StructDecl) ||
              this.structMap.get(typeNode.name);
            if (baseDecl && baseDecl.kind === "StructDecl") {
              // Check if we are in a generic template context (e.g. Child<T> inheriting Parent<T>)
              // If so, we shouldn't try to generate a monomorphized struct for Parent<T> yet,
              // as T is not a concrete type. Instead, we should just substitute the fields.
              const isTemplateContext =
                decl.genericParams.length > 0 &&
                typeNode.genericArgs.some((arg) => {
                  if (arg.kind === "BasicType") {
                    return decl.genericParams.some(
                      (p) => p.name === (arg as AST.BasicTypeNode).name,
                    );
                  }
                  return false;
                });

              if (isTemplateContext) {
                const parentFields = this.getAllStructFields(baseDecl);
                const typeMap = new Map<string, AST.TypeNode>();
                for (let i = 0; i < baseDecl.genericParams.length; i++) {
                  if (i < typeNode.genericArgs.length) {
                    typeMap.set(
                      baseDecl.genericParams[i]!.name,
                      typeNode.genericArgs[i]!,
                    );
                  }
                }
                fields = parentFields.map((f) => ({
                  ...f,
                  type: this.substituteType(f.type, typeMap),
                }));
                break;
              }

              // Resolve the monomorphized struct to ensure it exists and we get the concrete name
              const llvmType = this.resolveMonomorphizedType(
                baseDecl,
                typeNode.genericArgs,
              );
              // llvmType is like %struct.Name_Args
              let structName = llvmType;
              if (structName.startsWith("%struct.")) {
                structName = structName.substring(8);
              }
              // Strip pointer if present (shouldn't be for struct type)
              while (structName.endsWith("*")) {
                structName = structName.slice(0, -1);
              }

              const parent = this.structMap.get(structName);
              if (parent) {
                fields = this.getAllStructFields(parent);
                break; // Only one parent struct
              } else {
                // Parent is likely a monomorphized struct not in structMap
                // We need to substitute fields from baseDecl
                const parentFields = this.getAllStructFields(baseDecl);
                const typeMap = new Map<string, AST.TypeNode>();
                for (let i = 0; i < baseDecl.genericParams.length; i++) {
                  if (i < typeNode.genericArgs.length) {
                    typeMap.set(
                      baseDecl.genericParams[i]!.name,
                      typeNode.genericArgs[i]!,
                    );
                  }
                }
                fields = parentFields.map((f) => ({
                  ...f,
                  type: this.substituteType(f.type, typeMap),
                }));
                break; // Only one parent struct
              }
            }
          }

          // Try to use resolved declaration first (supports cross-module inheritance)
          if (
            typeNode.resolvedDeclaration &&
            typeNode.resolvedDeclaration.kind === "StructDecl"
          ) {
            const parent = typeNode.resolvedDeclaration as AST.StructDecl;
            fields = this.getAllStructFields(parent);
            break; // Only one parent struct
          }

          // Check for primitive inheritance
          const primitives = [
            "int",
            "uint",
            "i32",
            "u32",
            "i64",
            "u64",
            "long",
            "ulong",
            "i16",
            "u16",
            "short",
            "ushort",
            "i8",
            "u8",
            "char",
            "bool",
            "float",
            "double",
          ];
          if (
            primitives.includes(typeNode.name) &&
            typeNode.pointerDepth === 0
          ) {
            fields.push({
              kind: "StructField",
              name: "__base__",
              type: typeNode,
              location: typeNode.location,
            });
            break;
          }

          // Fallback to name lookup (local structs)
          const parent = this.structMap.get(typeNode.name);
          if (parent) {
            fields = this.getAllStructFields(parent);
            break; // Only one parent struct
          }
        }
      }
    }

    const currentFields = decl.members.filter(
      (m) => m.kind === "StructField",
    ) as AST.StructField[];

    const resultFields = [...fields];
    // VTable injection removed for POD structs

    const allFields = resultFields.concat(currentFields);
    if (canUseCache) {
      this.structFieldListCache.set(decl, allFields);
    }

    return allFields;
  }

  private canCacheStructFieldList(decl: AST.StructDecl): boolean {
    if (decl.genericParams.length > 0) {
      return false;
    }

    if (decl.members.some((member) => member.kind !== "StructField")) {
      return false;
    }

    return !decl.inheritanceList.some(
      (typeNode) =>
        typeNode.kind === "BasicType" && typeNode.genericArgs.length > 0,
    );
  }

  protected mangleType(type: AST.TypeNode): string {
    if (type.kind === "BasicType") {
      // Check for type aliases
      if (this.typeAliasMap.has(type.name)) {
        const aliasDecl = this.typeAliasMap.get(type.name)!;
        // Only resolve non-generic aliases here to avoid complexity with generic args substitution in mangling
        if (!aliasDecl.genericParams || aliasDecl.genericParams.length === 0) {
          const aliasedMangled = this.mangleType(aliasDecl.type);

          // Add pointers and arrays from the current usage
          let suffix = "";
          for (let i = 0; i < type.pointerDepth; i++) suffix += "_ptr";
          suffix += this.mangleArraySuffix(type.arrayDimensions);

          return `${aliasedMangled}${suffix}`;
        }
      }

      let name = type.name;

      // Normalize aliases to match TypeChecker and ensure consistent mangling
      switch (name) {
        case "int":
          name = "i32";
          break;
        case "uint":
          name = "u32";
          break;
        case "float":
        case "f64":
          name = "double";
          break;
        case "bool":
          name = "i1";
          break;
        case "char":
          name = "i8";
          break;
        case "uchar":
          name = "u8";
          break;
        case "short":
          name = "i16";
          break;
        case "ushort":
          name = "u16";
          break;
        case "long":
          name = "i64";
          break;
        case "ulong":
          name = "u64";
          break;
        case "string":
          name = "i8_ptr";
          break;
      }

      // Handle generic args in mangling
      if (type.genericArgs.length > 0) {
        const args = this.mangleTypeList(type.genericArgs);
        name = `${name}_${args}`;
      }

      // Cleanup name similarly to before but on AST level names
      if (name.includes(".")) name = name.replace(/\./g, "_");

      // Basic type pointers/arrays
      let suffix = "";
      for (let i = 0; i < type.pointerDepth; i++) suffix += "_ptr";
      suffix += this.mangleArraySuffix(type.arrayDimensions);

      return `${name}${suffix}`;
    } else if (type.kind === "FunctionType") {
      return this.mangleCallableType("fn", type);
    } else if (type.kind === "LambdaType") {
      return this.mangleCallableType("lambda", type);
    } else if (type.kind === "TupleType") {
      const members = this.mangleTypeList(type.types);
      return `tuple_${members}${this.mangleArraySuffix(type.arrayDimensions)}`;
    } else if (type.kind === "MetaType") {
      return `meta_${this.mangleType(type.type)}`;
    }

    throw new CompilerError(
      `Unsupported type kind during name mangling: ${(type as AST.TypeNode).kind}`,
      "This is an internal compiler error.",
      (type as AST.TypeNode).location,
    );
  }

  private mangleCallableType(
    prefix: string,
    type: AST.FunctionTypeNode | AST.LambdaTypeNode,
  ): string {
    const params = this.mangleTypeList(type.paramTypes, "void");
    const variadic = type.isVariadic ? "_variadic" : "";
    return `${prefix}_${params}_ret_${this.mangleType(type.returnType)}${variadic}${this.mangleArraySuffix(type.arrayDimensions)}`;
  }

  private mangleArraySuffix(dimensions: (number | null)[] = []): string {
    if (dimensions.length === 0) return "";

    let suffix = "";
    for (let i = 0; i < dimensions.length; i++) {
      suffix += `_arr_${dimensions[i]}_`;
    }
    return suffix;
  }

  protected checkInheritance(childName: string, parentName: string): boolean {
    if (childName === parentName) return true;

    const structDecl = this.structMap.get(childName);
    if (!structDecl) return false;

    if (structDecl.inheritanceList) {
      for (const parent of structDecl.inheritanceList) {
        if (parent.kind === "BasicType") {
          const parentBasic = parent as AST.BasicTypeNode;
          // Check direct parent
          if (parentBasic.name === parentName) return true;
          // Check recursive
          if (this.checkInheritance(parentBasic.name, parentName)) return true;
        }
      }
    }
    return false;
  }

  protected isGenericTypeParameter(name: string): boolean {
    // Check if this is a generic type parameter (usually single uppercase letter or short name)
    // This is a heuristic - better would be to track in symbol table
    return name.length <= 2 && name === name.toUpperCase();
  }

  protected isPrimitiveType(name: string): boolean {
    return (
      getPrimitiveType(name) !== undefined ||
      name === "void" ||
      name === "string"
    );
  }

  protected findMethodOwner(
    structName: string,
    methodName: string,
  ): AST.StructDecl | null {
    const decl = this.structMap.get(structName);
    if (!decl) return null;

    // Check members
    for (const m of decl.members) {
      if (m.kind === "FunctionDecl") {
        const funcDecl = m as AST.FunctionDecl;
        if (funcDecl.name === methodName) {
          return decl;
        }
        // Check mangled name (for vtable generation)
        if (
          funcDecl.resolvedType &&
          funcDecl.resolvedType.kind === "FunctionType"
        ) {
          const mangled = this.getMangledName(
            funcDecl.name,
            funcDecl.resolvedType as AST.FunctionTypeNode,
          );
          if (mangled === methodName) {
            return decl;
          }
          // Check vtable name
          const vtableName = this.getVTableMethodName(funcDecl);
          if (vtableName === methodName) {
            return decl;
          }
        }
      }
    }

    // Check parents
    for (const parent of decl.inheritanceList) {
      if (parent.kind === "BasicType") {
        // Handle generic inheritance
        if (parent.genericArgs && parent.genericArgs.length > 0) {
          const baseDecl =
            (parent.resolvedDeclaration as AST.StructDecl) ||
            this.structMap.get(parent.name);
          if (baseDecl && baseDecl.kind === "StructDecl") {
            // Resolve the monomorphized struct
            const parentLlvmType = this.resolveMonomorphizedType(
              baseDecl,
              parent.genericArgs,
            );
            let pName = parentLlvmType;
            if (pName.startsWith("%struct.")) {
              pName = pName.substring(8);
            }
            // Strip pointer if present
            while (pName.endsWith("*")) {
              pName = pName.slice(0, -1);
            }

            // If the parent is a monomorphized struct, we need to check its methods.
            // But findMethodOwner expects a struct name that exists in structMap.
            // Monomorphized structs are added to structMap during generation.
            // However, if it hasn't been generated yet, we might fail.
            // But resolveMonomorphizedType should have triggered generation.

            const owner = this.findMethodOwner(pName, methodName);
            if (owner) return owner;
          }
          continue;
        }

        let parentName = parent.name;
        // Use resolved declaration if available (handles imports)
        if (
          parent.resolvedDeclaration &&
          parent.resolvedDeclaration.kind === "StructDecl"
        ) {
          parentName = parent.resolvedDeclaration.name;
        }

        const owner = this.findMethodOwner(parentName, methodName);
        if (owner) return owner;
      }
    }

    // Implicit inheritance from Type
    if (structName !== "Type") {
      const typeDecl = this.structMap.get("Type");
      if (typeDecl) {
        // Check Type members directly
        for (const m of typeDecl.members) {
          if (m.kind === "FunctionDecl") {
            const funcDecl = m as AST.FunctionDecl;
            if (funcDecl.name === methodName) {
              return typeDecl;
            }
          }
        }
      }
    }

    return null;
  }

  protected findInstantiatedParentType(
    childDecl: AST.StructDecl,
    childType: AST.BasicTypeNode,
    parentName: string,
  ): AST.BasicTypeNode | undefined {
    if (childDecl.name === parentName) return childType;

    if (!childDecl.inheritanceList || childDecl.inheritanceList.length === 0)
      return undefined;

    const parentType = childDecl.inheritanceList[0] as AST.BasicTypeNode;

    // Substitute if child is generic
    let instantiatedParent = parentType;
    if (
      childDecl.genericParams.length > 0 &&
      childType.genericArgs.length > 0
    ) {
      const map = new Map<string, AST.TypeNode>();
      for (let i = 0; i < childDecl.genericParams.length; i++) {
        if (i < childType.genericArgs.length) {
          map.set(childDecl.genericParams[i]!.name, childType.genericArgs[i]!);
        }
      }
      instantiatedParent = this.substituteType(
        parentType,
        map,
      ) as AST.BasicTypeNode;
    }

    if (instantiatedParent.name === parentName) return instantiatedParent;

    const parentDecl = this.structMap.get(instantiatedParent.name);
    if (!parentDecl) return undefined;

    return this.findInstantiatedParentType(
      parentDecl,
      instantiatedParent,
      parentName,
    );
  }

  protected resolveTypeDepth = 0;

  protected getEffectiveModifiers(type: AST.TypeNode): {
    pointerDepth: number;
    arrayDimensions: (number | null)[];
  } {
    if (type.kind === "BasicType") {
      const basic = type as AST.BasicTypeNode;
      let ptr = basic.pointerDepth;
      let arr = [...basic.arrayDimensions];

      if (this.typeAliasMap.has(basic.name)) {
        const alias = this.typeAliasMap.get(basic.name)!;
        const parameters = alias.genericParams ?? [];
        if (parameters.length === basic.genericArgs.length) {
          const argumentsMap = new Map<string, AST.TypeNode>();
          parameters.forEach((parameter, index) => {
            argumentsMap.set(
              parameter.name,
              this.substituteType(
                basic.genericArgs[index]!,
                this.currentTypeMap,
              ),
            );
          });
          const target = this.substituteType(alias.type, argumentsMap);
          const inner = this.getEffectiveModifiers(target);
          ptr += inner.pointerDepth;
          arr = [...arr, ...inner.arrayDimensions];
        }
      }
      return { pointerDepth: ptr, arrayDimensions: arr };
    }
    if ("arrayDimensions" in type) {
      return {
        pointerDepth: 0,
        arrayDimensions: [...((type as any).arrayDimensions || [])],
      };
    }
    return { pointerDepth: 0, arrayDimensions: [] };
  }

  protected resolveType(type: AST.TypeNode): string {
    const simpleBuiltinLlvmType =
      this.currentTypeMap.size === 0 &&
      type?.kind === "BasicType" &&
      !this.typeAliasMap.has(type.name)
        ? resolveSimpleBuiltinLlvmType(type)
        : undefined;
    if (simpleBuiltinLlvmType) return simpleBuiltinLlvmType;

    if (this.resolveTypeDepth > 200) {
      throw new CompilerError(
        "resolveType recursion limit",
        "Check for circular type definitions or excessive nesting.",
        type.location,
      );
    }
    this.resolveTypeDepth++;
    try {
      if (!type) {
        throw new CompilerError(
          "Cannot resolve undefined type",
          "Internal compiler error: resolveType called with undefined.",
          {
            file: this.currentFilePath,
            startLine: 0,
            startColumn: 0,
            endLine: 0,
            endColumn: 0,
          },
        );
      }

      if (type.kind === "BasicType") {
        const basicType = type as AST.BasicTypeNode;

        // Check for variableDeclaration (from & operator)
        if (basicType.variableDeclaration) {
          const decl = basicType.variableDeclaration;
          let declType: AST.TypeNode | undefined;
          if (decl.kind === "VariableDecl") {
            declType = decl.typeAnnotation;
          } else if (decl.kind === "Parameter") {
            declType = decl.type;
          }

          if (!declType) {
            declType = decl.resolvedType!;
          }

          const baseTypeStr = this.resolveType(declType);

          const declMods = this.getEffectiveModifiers(declType);
          const totalMods = {
            pointerDepth: basicType.pointerDepth,
            arrayDimensions: basicType.arrayDimensions,
          };

          const ptrDiff = totalMods.pointerDepth - declMods.pointerDepth;
          const arrDiff = totalMods.arrayDimensions.slice(
            0,
            totalMods.arrayDimensions.length - declMods.arrayDimensions.length,
          );

          let llvmType = baseTypeStr;
          if (ptrDiff > 0) {
            for (let i = 0; i < ptrDiff; i++) {
              llvmType += "*";
            }
          } else if (ptrDiff < 0) {
            for (let i = 0; i < -ptrDiff; i++) {
              if (llvmType.endsWith("*")) {
                llvmType = llvmType.slice(0, -1);
              }
            }
          }
          return this.applyArrayDimensions(llvmType, arrDiff);
        }

        if (
          basicType.isPointerToArray &&
          basicType.pointerDepth > 0 &&
          basicType.arrayDimensions.length > 0
        ) {
          const pointeeType: AST.BasicTypeNode = {
            ...basicType,
            pointerDepth: basicType.pointerDepth - 1,
            isPointerToArray: false,
          };
          const pointeeLlvmType = this.resolveType(pointeeType);
          return `${pointeeLlvmType}*`;
        }

        // Check for aliasDeclaration (from TypeChecker) to preserve alias structure (e.g. pointer to array)
        if (
          basicType.aliasDeclaration &&
          (basicType.aliasTarget ||
            !basicType.aliasDeclaration.genericParams ||
            basicType.aliasDeclaration.genericParams.length === 0)
        ) {
          const aliasDecl = basicType.aliasDeclaration;
          // Use the instantiated target rather than reopening generic parameters.
          const aliasTarget = basicType.aliasTarget ?? aliasDecl.type;
          const baseTypeStr = this.resolveType(aliasTarget);

          // Calculate modifier diff
          const aliasMods = this.getEffectiveModifiers(aliasTarget);
          // basicType is the resolved/flattened type, so its modifiers include the alias modifiers
          const totalMods = {
            pointerDepth: basicType.pointerDepth,
            arrayDimensions: basicType.arrayDimensions,
          };

          const ptrDiff = totalMods.pointerDepth - aliasMods.pointerDepth;
          // Use-site dimensions wrap the alias, so they precede its dimensions.
          const arrDiff = totalMods.arrayDimensions.slice(
            0,
            totalMods.arrayDimensions.length - aliasMods.arrayDimensions.length,
          );

          // Apply diff to baseTypeStr
          let llvmType = baseTypeStr;
          if (ptrDiff > 0) {
            llvmType = this.addPointerLevels(llvmType, aliasTarget, ptrDiff);
          } else if (ptrDiff < 0) {
            for (let i = 0; i < -ptrDiff; i++) {
              if (llvmType.endsWith("*")) {
                llvmType = llvmType.slice(0, -1);
              }
            }
          }
          return this.applyArrayDimensions(llvmType, arrDiff);
        }

        let llvmType = "";

        // Check currentTypeMap for generic substitutions
        if (this.currentTypeMap.has(basicType.name)) {
          const mapped = this.currentTypeMap.get(basicType.name)!;

          // Prevent infinite recursion if mapped type is same as current type (T -> T)
          if (mapped.kind === "BasicType" && mapped.name === basicType.name) {
            // Fallback to struct name if T maps to T (generic template context)
            let fallbackLlvmType = `%struct.${basicType.name}`;
            for (let i = 0; i < basicType.pointerDepth; i++) {
              fallbackLlvmType += "*";
            }
            return this.applyArrayDimensions(
              fallbackLlvmType,
              basicType.arrayDimensions,
            );
          }

          return this.applyArrayDimensions(
            this.addPointerLevels(
              this.resolveType(mapped),
              mapped,
              basicType.pointerDepth,
            ),
            basicType.arrayDimensions,
          );
        }

        // Check for type aliases
        if (this.typeAliasMap.has(basicType.name)) {
          const aliasDecl = this.typeAliasMap.get(basicType.name)!;
          // If it's a generic alias, we need to substitute args
          if (aliasDecl.genericParams && aliasDecl.genericParams.length > 0) {
            // For now, just resolve the base type if no args provided (should be handled by TypeChecker)
            // If args provided, we need substitution logic similar to structs
            if (basicType.genericArgs.length > 0) {
              const typeMap = new Map<string, AST.TypeNode>();
              for (let i = 0; i < aliasDecl.genericParams.length; i++) {
                typeMap.set(
                  aliasDecl.genericParams[i]!.name,
                  basicType.genericArgs[i]!,
                );
              }
              const substituted = this.substituteType(aliasDecl.type, typeMap);
              return this.applyArrayDimensions(
                this.addPointerLevels(
                  this.resolveType(substituted),
                  substituted,
                  basicType.pointerDepth,
                ),
                basicType.arrayDimensions,
              );
            }
          }

          // Non-generic alias or generic alias used without args (if allowed/resolved)
          return this.applyArrayDimensions(
            this.addPointerLevels(
              this.resolveType(aliasDecl.type),
              aliasDecl.type,
              basicType.pointerDepth,
            ),
            basicType.arrayDimensions,
          );
        }

        // Check for generics usage
        if (basicType.genericArgs && basicType.genericArgs.length > 0) {
          // Substitute generic args first
          const instantiatedArgs = basicType.genericArgs.map((arg) =>
            this.substituteType(arg, this.currentTypeMap),
          );

          let structDecl: AST.StructDecl | undefined;
          let enumDecl: AST.EnumDecl | undefined;
          let specDecl: AST.SpecDecl | undefined;

          // FIRST: Check resolvedDeclaration from TypeChecker (highest priority)
          // This ensures that qualified names like std.Option are correctly resolved
          // even if the name was canonicalized to just "Option" by TypeChecker
          if (basicType.resolvedDeclaration) {
            if (basicType.resolvedDeclaration.kind === "StructDecl") {
              structDecl = basicType.resolvedDeclaration as AST.StructDecl;
            } else if (basicType.resolvedDeclaration.kind === "EnumDecl") {
              enumDecl = basicType.resolvedDeclaration as AST.EnumDecl;
            } else if (basicType.resolvedDeclaration.kind === "SpecDecl") {
              specDecl = basicType.resolvedDeclaration as AST.SpecDecl;
            }
          }

          // Check for variableDeclaration (from & operator)
          if (basicType.variableDeclaration) {
            codeGenLog.debug("Resolving VariableDecl/Parameter type...");
            const decl = basicType.variableDeclaration as
              AST.VariableDecl | AST.Parameter;
            let declType: AST.TypeNode | undefined;
            if (decl.kind === "VariableDecl") {
              declType = decl.typeAnnotation;
            } else if (decl.kind === "Parameter") {
              declType = decl.type;
            }

            if (!declType) {
              declType = decl.resolvedType;
            }

            if (!declType) {
              throw new CompilerError(
                "Cannot resolve declaration type",
                "Internal compiler error: address-of type resolution lost the declaration type.",
                {
                  file: this.currentFilePath,
                  startLine: 0,
                  startColumn: 0,
                  endLine: 0,
                  endColumn: 0,
                },
              );
            }

            const baseTypeStr = this.resolveType(declType);
            codeGenLog.debug("Base type: " + baseTypeStr);

            const declMods = this.getEffectiveModifiers(declType);
            const totalMods = {
              pointerDepth: basicType.pointerDepth,
              arrayDimensions: basicType.arrayDimensions,
            };

            const ptrDiff = totalMods.pointerDepth - declMods.pointerDepth;
            const arrDiff = totalMods.arrayDimensions.slice(
              0,
              totalMods.arrayDimensions.length -
                declMods.arrayDimensions.length,
            );
            codeGenLog.debug(`Diff: ptr=${ptrDiff}, arr=${arrDiff}`);

            let varDeclLlvmType = baseTypeStr;
            for (let i = 0; i < ptrDiff; i++) {
              varDeclLlvmType += "*";
            }
            codeGenLog.debug("Result: " + varDeclLlvmType);
            return this.applyArrayDimensions(varDeclLlvmType, arrDiff);
          }

          // FALLBACK: Lookup by name (for types not resolved by TypeChecker)
          if (!structDecl) structDecl = this.structMap.get(basicType.name);
          if (!enumDecl) enumDecl = this.enumDeclMap.get(basicType.name);
          if (!specDecl) specDecl = this.specMap.get(basicType.name);

          // If not found and name contains a dot (qualified name), try stripping namespace
          if (
            !structDecl &&
            !enumDecl &&
            !specDecl &&
            basicType.name.includes(".")
          ) {
            const simpleName = basicType.name.split(".").pop()!;
            if (!structDecl) structDecl = this.structMap.get(simpleName);
            if (!enumDecl) enumDecl = this.enumDeclMap.get(simpleName);
            if (!specDecl) specDecl = this.specMap.get(simpleName);
          }

          // Check for placeholders in instantiatedArgs
          const hasPlaceholders = instantiatedArgs.some((arg) => {
            if (arg.kind === "BasicType") {
              const name = (arg as AST.BasicTypeNode).name;
              if (this.currentTypeMap.has(name)) {
                const mapped = this.currentTypeMap.get(name)!;
                if (mapped.kind === "BasicType" && mapped.name === name) {
                  return true;
                }
              }
            }
            return false;
          });

          if (structDecl) {
            // Instantiate generic struct
            // If it's a pointer, we skip generation to avoid infinite recursion for recursive types
            const isPointer = basicType.pointerDepth > 0;
            llvmType = this.resolveMonomorphizedType(
              structDecl,
              instantiatedArgs,
              hasPlaceholders || isPointer,
            );
          } else if (enumDecl) {
            // Instantiate generic enum
            const mangledName = this.instantiateGenericEnum(
              enumDecl.name,
              instantiatedArgs,
              hasPlaceholders,
            );
            llvmType = `%enum.${mangledName}`;
          } else if (specDecl) {
            // Spec type is always a fat pointer { i8*, i8* }
            llvmType = "{ i8*, i8* }";
          } else {
            // Maybe a primitive like int<T>? Should not happen.
            // If basicType.name === "T" and we have a type map, we could handle it here
            llvmType = `%struct.${basicType.name}`; // Fallback
          }
        } else {
          const primitive = getPrimitiveType(basicType.name);
          if (primitive) {
            llvmType = primitive.llvmType;
          } else {
            switch (basicType.name) {
              case "void":
                llvmType = basicType.pointerDepth > 0 ? "i8" : "void";
                break;
              case "string":
                llvmType = "i8*";
                break;
              case "null":
              case "nullptr":
                llvmType = "i8*"; // Generic pointer type
                break;
              default:
                // For non-primitive types without generic args, check resolvedDeclaration first
                if (basicType.resolvedDeclaration) {
                  if (basicType.resolvedDeclaration.kind === "EnumDecl") {
                    const enumDecl =
                      basicType.resolvedDeclaration as AST.EnumDecl;
                    llvmType = `%enum.${enumDecl.name}`;
                  } else if (
                    basicType.resolvedDeclaration.kind === "StructDecl"
                  ) {
                    const structDecl =
                      basicType.resolvedDeclaration as AST.StructDecl;
                    llvmType = `%struct.${structDecl.name}`;
                  } else if (
                    basicType.resolvedDeclaration.kind === "SpecDecl"
                  ) {
                    llvmType = "{ i8*, i8* }";
                  } else {
                    llvmType = `%struct.${basicType.name}`;
                  }
                } else if (this.enumVariants.has(basicType.name)) {
                  llvmType = `%enum.${basicType.name}`;
                } else if (this.enumDeclMap.has(basicType.name)) {
                  llvmType = `%enum.${basicType.name}`;
                } else if (this.specMap.has(basicType.name)) {
                  llvmType = "{ i8*, i8* }";
                } else if (basicType.name.includes(".")) {
                  // If not found and name contains a dot (qualified name), try stripping namespace
                  const simpleName = basicType.name.split(".").pop()!;
                  if (this.enumVariants.has(simpleName)) {
                    llvmType = `%enum.${simpleName}`;
                  } else if (this.enumDeclMap.has(simpleName)) {
                    llvmType = `%enum.${simpleName}`;
                  } else if (this.specMap.has(simpleName)) {
                    llvmType = "{ i8*, i8* }";
                  } else if (this.structMap.has(simpleName)) {
                    llvmType = `%struct.${simpleName}`;
                  } else {
                    llvmType = `%struct.${basicType.name}`;
                  }
                } else {
                  llvmType = `%struct.${basicType.name}`;
                }

                break;
            }
          }
        }

        // A `*Spec` is the `{ data, vtable }` pair itself, held by value like
        // a lambda, so only further pointer levels add a `*` (R-SPEC-4).
        const pointerLevels =
          llvmType === "{ i8*, i8* }"
            ? Math.max(0, basicType.pointerDepth - 1)
            : basicType.pointerDepth;
        for (let i = 0; i < pointerLevels; i++) {
          llvmType += "*";
        }

        return this.applyArrayDimensions(llvmType, basicType.arrayDimensions);
      } else if (type.kind === "TupleType") {
        const tupleType = type as AST.TupleTypeNode;
        // Represent tuples as LLVM structs: { type0, type1, ... }
        const elementTypes = tupleType.types.map((t) => this.resolveType(t));
        const llvmType = `{ ${elementTypes.join(", ")} }`;
        return this.applyArrayDimensions(llvmType, tupleType.arrayDimensions);
      } else if (type.kind === "FunctionType") {
        const funcType = type as AST.FunctionTypeNode;
        const ret = this.resolveType(funcType.returnType);
        const params = funcType.paramTypes
          .map((p) => this.resolveType(p))
          .join(", ");

        // Raw function pointer: return_type (params)*
        const llvmType = `${ret} (${params})*`;

        return this.applyArrayDimensions(llvmType, funcType.arrayDimensions);
      } else if (type.kind === "LambdaType") {
        const lambdaType = type as AST.LambdaTypeNode;
        const ret = this.resolveType(lambdaType.returnType);
        const params = lambdaType.paramTypes
          .map((p) => this.resolveType(p))
          .join(", ");
        // Closure type: { function_ptr, context_ptr }
        // Function signature: ret (i8*, params...)
        // We use i8* for the context pointer (type erased)
        const paramsStr = params ? `, ${params}` : "";
        const llvmType = `{ ${ret} (i8*${paramsStr})*, i8* }`;
        return this.applyArrayDimensions(llvmType, lambdaType.arrayDimensions);
      }
      return "void";
    } finally {
      this.resolveTypeDepth--;
    }
  }

  /**
   * True when values of this type are signed, which decides comparison,
   * division, remainder, shift, and widening instructions.
   *
   * A type parameter names no type of its own, so asking whether `T` is a
   * signed type name answers no and the operation silently becomes unsigned:
   * inside a generic frame, `-2 < 1` was false for `T = int`. The parameter is
   * resolved to the argument of the instantiation being generated first.
   */
  protected isSigned(type: AST.TypeNode): boolean {
    if (type.kind !== "BasicType") return false;

    const basic = type as AST.BasicTypeNode;
    if (
      basic.pointerDepth === 0 &&
      (this.currentTypeMap.has(basic.name) || this.typeAliasMap.has(basic.name))
    ) {
      const resolved = this.resolveInstantiatedValueType(basic);
      return resolved.kind === "BasicType" && isSignedTypeName(resolved.name);
    }

    return isSignedTypeName(basic.name);
  }

  /** Resolve concrete aliases while preserving a value's pointer/array shape. */
  protected resolveInstantiatedValueType(
    input: AST.TypeNode,
    visiting = new Set<AST.TypeAliasDecl>(),
  ): AST.TypeNode {
    const type = this.substituteType(input, this.currentTypeMap);
    if (type.kind === "BasicType") {
      if (getPrimitiveType(type.name) || type.name === "string") return type;
      const alias =
        type.resolvedDeclaration?.kind === "TypeAlias"
          ? type.resolvedDeclaration
          : this.typeAliasMap.get(type.name);
      if (!alias) {
        if (type.genericArgs.length === 0) return type;
        return {
          ...type,
          genericArgs: type.genericArgs.map((argument) =>
            this.resolveInstantiatedValueType(argument, visiting),
          ),
        };
      }
      if (visiting.has(alias)) return type;
      const argumentsMap = new Map<string, AST.TypeNode>();
      alias.genericParams.forEach((parameter, index) => {
        const argument = type.genericArgs[index];
        if (argument) {
          argumentsMap.set(
            parameter.name,
            this.resolveInstantiatedValueType(argument, visiting),
          );
        }
      });
      const next = new Set(visiting);
      next.add(alias);
      const target = this.resolveInstantiatedValueType(
        this.substituteType(alias.type, argumentsMap),
        next,
      );
      return this.substituteType(
        { ...type, genericArgs: [] },
        new Map([[type.name, target]]),
      );
    }
    if (type.kind === "FunctionType" || type.kind === "LambdaType") {
      return {
        ...type,
        returnType: this.resolveInstantiatedValueType(
          type.returnType,
          visiting,
        ),
        paramTypes: type.paramTypes.map((parameter) =>
          this.resolveInstantiatedValueType(parameter, visiting),
        ),
      };
    }
    if (type.kind === "TupleType") {
      return {
        ...type,
        types: type.types.map((element) =>
          this.resolveInstantiatedValueType(element, visiting),
        ),
      };
    }
    return type;
  }

  /** Erase a value receiver without changing the method's aggregate ABI. */
  protected requestValueReceiverThunk(
    functionName: string,
    functionType: AST.FunctionTypeNode,
  ): string {
    const thunkName = `__bpl_value_receiver_${functionName}`;
    if (this.thunks.has(thunkName)) return thunkName;
    this.thunks.add(thunkName);
    const retType = this.resolveType(functionType.returnType);
    const returnExtension = this.getCAbiReturnExtension(
      functionType.returnType,
    );
    const receiverType = this.resolveType(functionType.paramTypes[0]!);
    const params = functionType.paramTypes
      .slice(1)
      .map(
        (type, i) =>
          `${this.resolveType(type)} ${this.getCAbiParameterExtension(type)}%p${i}`,
      );
    this.declarationsOutput.push(
      [
        `define internal ${returnExtension}${retType} @${thunkName}(i8* %ctx${params.length ? ", " + params.join(", ") : ""}) {`,
        "entry:",
        `  %receiver.ptr = bitcast i8* %ctx to ${receiverType}*`,
        `  %receiver = load ${receiverType}, ${receiverType}* %receiver.ptr`,
        `  ${retType === "void" ? "" : "%result = "}call ${returnExtension}${retType} @${functionName}(${receiverType} %receiver${params.length ? ", " + params.join(", ") : ""})`,
        retType === "void" ? "  ret void" : `  ret ${retType} %result`,
        "}",
      ].join("\n"),
    );
    return thunkName;
  }

  /** C callers extend narrow integer parameters on these target ABIs. */
  protected getCAbiParameterExtension(type: AST.TypeNode): string {
    const llvmType = this.resolveType(type);
    if (llvmType !== "i1" && llvmType !== "i8" && llvmType !== "i16") return "";
    const abi = getCAbiKind(this.target);
    if (abi === "aarch64-aapcs") return "";
    if (abi === "x86_64-win64") return llvmType === "i1" ? "zeroext " : "";
    if (type.kind === "BasicType" && type.aliasDeclaration) {
      return this.getCAbiParameterExtension(
        type.aliasTarget ?? type.aliasDeclaration.type,
      );
    }
    return this.isSigned(type) ? "signext " : "zeroext ";
  }

  /** Raw BPL frames can escape as C callbacks, so returns follow the C ABI. */
  protected getCAbiReturnExtension(type: AST.TypeNode): string {
    return this.getCAbiParameterExtension(type);
  }

  protected isIntegerType(type: string): boolean {
    return isLLVMIntegerType(type);
  }

  protected getTypeId(type: string): number {
    if (this.typeIdMap.has(type)) {
      return this.typeIdMap.get(type)!;
    }
    const id = this.nextTypeId++;
    this.typeIdMap.set(type, id);
    return id;
  }

  protected resolveMonomorphizedType(
    baseStruct: AST.StructDecl,
    genericArgs: AST.TypeNode[],
    skipGeneration?: boolean,
  ): string {
    // Auto-detect placeholders if skipGeneration is not provided
    if (skipGeneration === undefined) {
      skipGeneration = genericArgs.some((arg) => {
        if (arg.kind === "BasicType") {
          const name = (arg as AST.BasicTypeNode).name;
          if (this.currentTypeMap.has(name)) {
            const mapped = this.currentTypeMap.get(name)!;
            if (mapped.kind === "BasicType" && mapped.name === name) {
              return true;
            }
          }
        }
        return false;
      });
    }

    this.rejectSpecArgumentWithOtherTable(
      baseStruct.genericParams,
      genericArgs,
      baseStruct.location,
    );

    // 1. Mangle Name
    const argNames = genericArgs
      .map((arg) => {
        // Use lightweight mangling to avoid recursive resolveType for generic args
        return this.mangleType(arg);
      })
      .join("_");

    const mangledName = `${baseStruct.name}_${argNames}`;

    // Check if we are instantiating with the generic params themselves (Box<T> -> Box<T>)
    if (
      baseStruct.genericParams &&
      baseStruct.genericParams.length === genericArgs.length
    ) {
      const isIdentity = baseStruct.genericParams.every((p, i) => {
        const arg = genericArgs[i]!;
        return (
          arg.kind === "BasicType" &&
          (arg as AST.BasicTypeNode).name === p.name.trim()
        );
      });

      if (isIdentity) {
        return `%struct.${mangledName}`;
      }
    }

    // 2. Check if exists
    if (this.generatedStructs.has(mangledName)) {
      return `%struct.${mangledName}`;
    }

    if (skipGeneration) {
      this.skippedStructs.add(mangledName);
      return `%struct.${mangledName}`;
    }

    // Also check structMap in case it was created but not yet generated (e.g. recursive reference)
    if (this.structMap.has(mangledName)) {
      return `%struct.${mangledName}`;
    }

    // 3. Check if we're already resolving this type (prevent re-entry during method generation)
    if (this.resolvingMonomorphizedTypes.has(mangledName)) {
      // We're already resolving this type - just return the struct name
      // The struct definition and methods will be completed by the outer call
      return `%struct.${mangledName}`;
    }

    // 4. Mark that we're resolving this type to prevent re-entry
    this.resolvingMonomorphizedTypes.add(mangledName);

    try {
      // 5. Instantiate
      // Create a map of generic param names to concrete argument types
      const typeMap = new Map<string, AST.TypeNode>();
      if (baseStruct.genericParams.length !== genericArgs.length) {
        throw this.createError(
          `Generic argument mismatch for struct '${baseStruct.name}'`,
          undefined,
          `Expected ${baseStruct.genericParams.length} generic arguments, but got ${genericArgs.length}`,
        );
      }

      for (let i = 0; i < baseStruct.genericParams.length; i++) {
        typeMap.set(baseStruct.genericParams[i]!.name.trim(), genericArgs[i]!);
      }

      // Clone and substitute fields
      const instantiatedMembers = baseStruct.members.map((m) => {
        if (m.kind === "StructField") {
          const field = m as AST.StructField;
          return {
            ...field,
            type: this.substituteType(field.type, typeMap),
            resolvedType: undefined, // Force re-resolution
            typeMap,
          } as AST.StructField;
        } else if (m.kind === "FunctionDecl") {
          const func = m as AST.FunctionDecl;
          // Substitute function type for vtable generation
          let newResolvedType = func.resolvedType;
          if (newResolvedType && newResolvedType.kind === "FunctionType") {
            newResolvedType = this.substituteType(
              newResolvedType,
              typeMap,
            ) as AST.FunctionTypeNode;
          }
          return {
            ...func,
            resolvedType: newResolvedType,
            returnType: this.substituteType(func.returnType, typeMap),
            params: func.params.map((p) => {
              const newParam = {
                ...p,
                type: this.substituteType(p.type, typeMap),
              };
              return newParam;
            }),
          } as AST.FunctionDecl;
        }
        return m;
      });

      // Handle generic inheritance
      let instantiatedInheritanceList: AST.TypeNode[] = [];
      if (baseStruct.inheritanceList) {
        instantiatedInheritanceList = baseStruct.inheritanceList.map((t) => {
          let instantiatedType = this.substituteType(t, typeMap);

          // Force resolution of parent to ensure it exists and we get the concrete name
          // Only for BasicType (structs/specs)
          if (instantiatedType.kind === "BasicType") {
            const parentLlvmType = this.resolveType(instantiatedType);
            let parentName = parentLlvmType;
            if (parentName.startsWith("%struct.")) {
              parentName = parentName.substring(8);
              while (parentName.endsWith("*"))
                parentName = parentName.slice(0, -1);
            }
            instantiatedType = {
              ...instantiatedType,
              name: parentName,
              genericArgs: [], // Cleared because name is now concrete
              resolvedDeclaration: undefined, // Clear resolved declaration to force name lookup
            };
          }
          return instantiatedType;
        });
      }

      const instantiatedStruct: AST.StructDecl = {
        ...baseStruct,
        name: mangledName, // Update name
        genericParams: [], // Concrete now
        inheritanceList: instantiatedInheritanceList,
        members: instantiatedMembers, // Include all members so findMethodOwner can find them
      };

      // Register in structMap so it can be looked up by name (for inheritance etc)
      this.structMap.set(mangledName, instantiatedStruct);

      // Compute vtable layout for the instantiated struct
      // This handles generic inheritance correctly by resolving parent types
      this.computeVTableLayout(mangledName, baseStruct.name);

      this.generateStruct(instantiatedStruct, mangledName);

      // Queue generation of methods
      const methods = baseStruct.members.filter(
        (m) => m.kind === "FunctionDecl",
      ) as AST.FunctionDecl[];
      for (const method of methods) {
        // If method is not generic, generate it now (monomorphized)
        if (method.genericParams.length === 0) {
          const methodName = `${mangledName}_${method.name}`;

          const generate = () => {
            const prevMap = this.currentTypeMap;
            this.currentTypeMap = typeMap;
            try {
              this.generateFunction(
                { ...method, name: methodName },
                instantiatedStruct,
              );
            } finally {
              this.currentTypeMap = prevMap;
            }
          };
          if (this.isMethodEmitted(method.name)) {
            this.pendingGenerations.push(generate);
          } else {
            this.deferDefinition(`${methodName}_`, generate);
          }
        }
        // If method IS generic, we don't generate it here.
        // It will be generated when called, via resolveMonomorphizedFunction.
      }

      // Mark as generated (even though methods are pending) to prevent re-entry
      // The struct definition itself is complete, methods will be generated from pendingGenerations
      this.generatedStructs.add(mangledName);

      return `%struct.${mangledName}`;
    } finally {
      // Always remove from tracking set when done
      this.resolvingMonomorphizedTypes.delete(mangledName);
    }
  }

  protected instantiateGenericEnum(
    enumName: string,
    genericArgs: AST.TypeNode[],
    skipGeneration?: boolean,
  ): string {
    // Auto-detect placeholders if skipGeneration is not provided
    if (skipGeneration === undefined) {
      skipGeneration = genericArgs.some((arg) => {
        if (arg.kind === "BasicType") {
          const name = (arg as AST.BasicTypeNode).name;
          if (this.currentTypeMap.has(name)) {
            const mapped = this.currentTypeMap.get(name)!;
            if (mapped.kind === "BasicType" && mapped.name === name) {
              return true;
            }
            if (name === "T") {
              codeGenLog.debug(
                `instantiateGenericEnum: T in map but not placeholder`,
                {
                  mappedKind: mapped.kind,
                  mappedName: mapped.kind === "BasicType" ? mapped.name : "",
                },
              );
            }
          } else if (name === "T") {
            // Log when T is present but not in map
            codeGenLog.debug("T not in map - possible leak");
          }
        }
        return false;
      });
    }

    // Create mangled name for the instantiated enum
    const mangledName = this.mangleGenericTypeName(enumName, genericArgs);

    // Check if already generated
    if (this.generatedEnums.has(mangledName)) {
      return mangledName;
    }

    if (skipGeneration) {
      return mangledName;
    }

    this.generatedEnums.add(mangledName);

    // Get the generic enum declaration
    const decl = this.enumDeclMap.get(enumName);
    if (!decl) {
      const loc =
        genericArgs.length > 0
          ? genericArgs[0]!.location
          : {
              file: "unknown",
              startLine: 0,
              startColumn: 0,
              endLine: 0,
              endColumn: 0,
            };
      throw new CompilerError(
        `Generic enum ${enumName} not found`,
        "Ensure the enum is defined.",
        loc,
      );
    }

    // Check if we are instantiating with the generic params themselves (Option<T> -> Option<T>)
    if (
      decl.genericParams &&
      decl.genericParams.length === genericArgs.length
    ) {
      const isIdentity = decl.genericParams.every((p, i) => {
        const arg = genericArgs[i]!;
        return (
          arg.kind === "BasicType" &&
          (arg as AST.BasicTypeNode).name === p.name.trim()
        );
      });

      if (isIdentity) {
        return mangledName;
      }
    }

    // Build type substitution map
    const typeMap = new Map<string, AST.TypeNode>();
    if (decl.genericParams) {
      for (
        let i = 0;
        i < decl.genericParams.length && i < genericArgs.length;
        i++
      ) {
        // Ensure generic args have resolvedDeclaration for proper type resolution
        const resolvedArg = this.ensureResolvedDeclaration(genericArgs[i]!);
        typeMap.set(decl.genericParams[i]!.name.trim(), resolvedArg);
      }
    }

    // Create a copy of the enum with substituted types
    const instantiatedDecl: AST.EnumDecl = {
      ...decl,
      name: mangledName,
      genericParams: [], // Instantiated enums have no generic params
      variants: decl.variants.map((v) => ({
        ...v,
        dataType: this.substituteEnumVariantDataType(v.dataType, typeMap),
      })),
    };

    this.enumDeclMap.set(mangledName, instantiatedDecl);

    // Generate the instantiated enum
    const prevMap = this.currentTypeMap;
    this.currentTypeMap = typeMap;
    this.generateEnum(instantiatedDecl, mangledName);

    // Generate methods for instantiated enum
    if (decl.methods) {
      for (const method of decl.methods) {
        const mangledMethodName = `${mangledName}_${method.name}`;

        const queue = this.isMethodEmitted(method.name)
          ? (generate: () => void) => this.pendingGenerations.push(generate)
          : (generate: () => void) =>
              this.deferDefinition(`${mangledMethodName}_`, generate);
        queue(() => {
          const innerPrevMap = this.currentTypeMap;
          this.currentTypeMap = typeMap;

          try {
            this.generateFunction(
              { ...method, name: mangledMethodName },
              instantiatedDecl,
            );
          } finally {
            this.currentTypeMap = innerPrevMap;
          }
        });
      }
    }

    this.currentTypeMap = prevMap;

    return mangledName;
  }

  /**
   * Substitute types in enum variant data type (tuple or struct).
   * Extracted to avoid nested ternary expressions.
   */
  protected substituteEnumVariantDataType(
    dataType: AST.EnumVariantData | undefined,
    typeMap: Map<string, AST.TypeNode>,
  ): AST.EnumVariantData | undefined {
    if (!dataType) return undefined;

    if (dataType.kind === "EnumVariantTuple") {
      return {
        ...dataType,
        types: dataType.types.map((t) => {
          const substituted = this.substituteType(t, typeMap);
          return this.ensureResolvedDeclaration(substituted);
        }),
      };
    }

    if (dataType.kind === "EnumVariantStruct") {
      return {
        ...dataType,
        fields: dataType.fields.map((f) => ({
          name: f.name,
          type: this.ensureResolvedDeclaration(
            this.substituteType(f.type, typeMap),
          ),
        })),
      };
    }

    // EnumVariantUnit - no types to substitute
    return dataType;
  }

  /**
   * Ensure a type node has resolvedDeclaration attached for backend lookups.
   * If the type is a BasicType with a name that should resolve to a struct/enum,
   * but doesn't have resolvedDeclaration, look it up and attach it.
   */
  protected ensureResolvedDeclaration(type: AST.TypeNode): AST.TypeNode {
    if (type.kind !== "BasicType") return type;

    const basicType = type as AST.BasicTypeNode;

    // Already has resolvedDeclaration, no need to look up
    if (basicType.resolvedDeclaration) return type;

    // Try to find the declaration in our maps
    let decl =
      this.structMap.get(basicType.name) ||
      this.enumDeclMap.get(basicType.name);

    // Handle qualified names (e.g., "std.Option" -> look for "Option")
    if (!decl && basicType.name.includes(".")) {
      const parts = basicType.name.split(".");
      const simpleName = parts[parts.length - 1]!;
      decl = this.structMap.get(simpleName) || this.enumDeclMap.get(simpleName);
    }

    if (decl) {
      // Attach the resolved declaration and return a new node
      return {
        ...basicType,
        resolvedDeclaration: decl,
      };
    }

    // Not found, return as-is
    return type;
  }

  protected mangleGenericTypeName(
    baseName: string,
    genericArgs: AST.TypeNode[],
  ): string {
    if (genericArgs.length === 0) return baseName;

    const argNames = this.mangleTypeList(genericArgs);

    return `${baseName}_${argNames}`;
  }

  /**
   * A `*Spec` converts only to its first parents, whose methods lead its
   * table (R-SPEC-4). Code generic over `T: Parent` may convert `*T` to
   * `*Parent`, so `T` cannot be a spec that has `Parent` in another position.
   * The checker rejects that argument directly; this catches one forwarded
   * from a function constrained by the child spec.
   */
  private rejectSpecArgumentWithOtherTable(
    params: readonly AST.GenericParam[],
    args: readonly AST.TypeNode[],
    location: AST.ASTNode["location"],
  ): void {
    params.forEach((param, index) => {
      const arg = args[index];
      if (!param.constraint || arg?.kind !== "BasicType") return;
      const wanted = this.getSpecDeclarationForType(param.constraint);
      const given = this.getSpecDeclarationForType(arg);
      if (!wanted || !given || arg.pointerDepth > 0) return;
      const seen = new Set<AST.SpecDecl>();
      let spec: AST.SpecDecl | undefined = given;
      while (spec && spec !== wanted && !seen.has(spec)) {
        seen.add(spec);
        const first: AST.TypeNode | undefined = spec.extends[0];
        spec = first && this.getSpecDeclarationForType(first);
      }
      if (spec === wanted) return;
      throw new CompilerError(
        `Spec '${given.name}' cannot be the type argument '${param.name}', constrained by '${wanted.name}'`,
        `'*${given.name}' does not convert to '*${wanted.name}', which is not its first parent. Pass the implementing struct instead.`,
        location,
      );
    });
  }

  protected resolveMonomorphizedFunction(
    decl: AST.FunctionDecl,
    genericArgs: AST.TypeNode[],
    contextMap?: Map<string, AST.TypeNode>,
    namePrefix?: string,
  ): string {
    // 1. Substitute generic args in case they are also generic
    const concreteArgs = genericArgs.map((arg) =>
      this.substituteType(arg, this.currentTypeMap),
    );

    this.rejectSpecArgumentWithOtherTable(
      decl.genericParams,
      concreteArgs,
      decl.location,
    );

    // 2. Create Instance Map
    const instanceMap = new Map<string, AST.TypeNode>(this.currentTypeMap);
    if (contextMap) {
      for (const [k, v] of contextMap) {
        instanceMap.set(k, v);
      }
    }
    if (decl.genericParams.length !== concreteArgs.length) {
      throw this.createError(
        `Generic argument mismatch for function '${decl.name}'`,
        decl,
        `Expected ${decl.genericParams.length} generic arguments, but got ${concreteArgs.length}`,
      );
    }
    for (let i = 0; i < decl.genericParams.length; i++) {
      instanceMap.set(decl.genericParams[i]!.name, concreteArgs[i]!);
    }

    // 3. Substitute Function Type to get correct mangled name
    const substitutedType = this.substituteType(
      decl.resolvedType as AST.FunctionTypeNode,
      instanceMap,
    ) as AST.FunctionTypeNode;

    // 4. Calculate Mangled Name
    let mangledName = this.getMangledName(
      decl.name,
      substitutedType,
      false,
      concreteArgs,
    );
    if (namePrefix) {
      mangledName = `${namePrefix}_${this.getMangledName(
        decl.name,
        substitutedType,
        false,
        concreteArgs,
      )}`;
    }

    // 5. Check Cache
    if (this.declaredFunctions.has(mangledName)) {
      return mangledName;
    }
    this.declaredFunctions.add(mangledName);

    // 6. Queue Generation
    this.pendingGenerations.push(() => {
      // Create a specialized declaration
      const newDecl: AST.FunctionDecl = {
        ...decl,
        name: decl.name,
        resolvedType: substitutedType,
      };

      if (namePrefix) {
        newDecl.name = `${namePrefix}_${decl.name}`;
      }

      const prevMap = this.currentTypeMap;
      this.currentTypeMap = instanceMap;

      this.generateFunction(newDecl);

      this.currentTypeMap = prevMap;
    });

    return mangledName;
  }

  protected substituteType(
    type: AST.TypeNode,
    map: Map<string, AST.TypeNode>,
  ): AST.TypeNode {
    return TypeSubstitution.substituteType(type, map);
  }

  protected emitParentDestroy(
    parentStruct: AST.StructDecl,
    currentMethod: AST.FunctionDecl,
  ) {
    // Find parent type
    let parentType: AST.TypeNode | undefined;
    if (parentStruct.inheritanceList) {
      for (const t of parentStruct.inheritanceList) {
        if (t.kind === "BasicType") {
          // Check if it is a struct (skip Specs)
          if (
            this.structMap.has(t.name) ||
            (t.resolvedDeclaration &&
              t.resolvedDeclaration.kind === "StructDecl")
          ) {
            parentType = t;
            break;
          }
        }
      }
    }

    if (!parentType) return;

    // Resolve parent type name
    const parentTypeName = this.resolveType(parentType);

    // Extract struct name
    let structName = parentTypeName;
    if (structName.startsWith("%struct.")) {
      structName = structName.substring(8);
    }
    while (structName.endsWith("*")) {
      structName = structName.slice(0, -1);
    }

    const destroyMethodName = `${structName}_destroy`;

    // Get 'this' parameter (first parameter)
    const thisParamName = currentMethod.params[0]!.name;
    const thisPtrAddr = this.localPointers.get(thisParamName);

    if (!thisPtrAddr) {
      // Should not happen if generateFunction set it up
      throw new CompilerError(
        "Could not find 'this' pointer for parent destroy call",
        "Internal compiler error.",
        currentMethod.location,
      );
    }

    const thisType = this.resolveType(
      (currentMethod.resolvedType as AST.FunctionTypeNode).paramTypes[0]!,
    );
    const thisPtr = this.newRegister();
    this.emit(`  ${thisPtr} = load ${thisType}, ${thisType}* ${thisPtrAddr}`);

    // Bitcast to parent pointer type
    const parentPtrType = parentTypeName + "*";
    const casted = this.newRegister();
    this.emit(
      `  ${casted} = bitcast ${thisType} ${thisPtr} to ${parentPtrType}`,
    );

    // Call parent destroy
    let callName = destroyMethodName;
    let shouldCall = true;

    // Try to find the parent struct and its destroy method to get the correct mangled name
    const parentDecl = this.structMap.get(structName);
    if (parentDecl) {
      const destroyMethod = parentDecl.members.find(
        (m) => m.kind === "FunctionDecl" && m.name === "destroy",
      ) as AST.FunctionDecl | undefined;

      if (!destroyMethod) {
        shouldCall = false;
      } else if (
        destroyMethod.resolvedType &&
        destroyMethod.resolvedType.kind === "FunctionType"
      ) {
        callName = this.getMangledName(
          destroyMethodName,
          destroyMethod.resolvedType,
        );
      }
    }

    if (shouldCall) {
      this.emit(`  call void @${callName}(${parentPtrType} ${casted})`);
    }
  }
}
