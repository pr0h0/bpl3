import type * as AST from "../../common/AST";
import {
  PRIMITIVE_TYPES,
  type PrimitiveTypeInfo,
} from "../../common/PrimitiveTypes";
import type { DebugInfoGenerator } from "./DebugInfoGenerator";
import { splitLlvmAggregateFields, type TypeLayout } from "./LLVMTypeLayout";

/** What the debug types need to know about the program being generated. */
export interface DebugTypeSource {
  readonly alias: (name: string) => AST.TypeAliasDecl | undefined;
  readonly struct: (name: string) => AST.StructDecl | undefined;
  readonly enum: (name: string) => AST.EnumDecl | undefined;
  readonly currentFile: () => string;
  readonly llvmType: (type: AST.TypeNode) => string;
  /** The fields of a named LLVM type, or undefined when it is opaque. */
  readonly llvmBody: (name: string) => string | undefined;
  readonly layout: (llvmType: string) => TypeLayout;
  readonly structFields: (decl: AST.StructDecl) => readonly AST.StructField[];
  readonly substitute: (
    type: AST.TypeNode,
    typeMap: Map<string, AST.TypeNode>,
  ) => AST.TypeNode;
  readonly mangle: (types: AST.TypeNode[]) => string;
}

interface Member {
  readonly name: string;
  /** The LLVM type, whose layout decides the member's size. */
  readonly llvmType: string;
  readonly type: number;
  readonly offset: number;
  readonly line?: number;
}

/** LLVM scalar types by name, for values whose source type says no more. */
const SCALAR_TYPES: Record<string, PrimitiveTypeInfo> = {
  ...Object.fromEntries(
    ["i1", "i8", "i16", "i32", "i64"].map((name) => [
      name,
      PRIMITIVE_TYPES[name]!,
    ]),
  ),
  float: PRIMITIVE_TYPES.f32!,
  double: PRIMITIVE_TYPES.double!,
};

/**
 * Describes types to debuggers.
 *
 * The LLVM type decides the structure, so a description always matches how a
 * value is stored; the source type adds what LLVM forgets, which is names and
 * signs. Both are taken apart together, layer by layer.
 */
export class DebugTypes {
  /** Named types by LLVM name, with the ones still to be described. */
  private readonly named = new Map<string, number>();
  private pending: { id: number; llvmName: string; type?: AST.TypeNode }[] = [];

  constructor(
    private readonly info: DebugInfoGenerator,
    private readonly source: DebugTypeSource,
  ) {}

  /** The metadata node of a type; 0 stands for `void`. */
  describe(type: AST.TypeNode): number {
    return this.build(this.source.llvmType(type), type);
  }

  /**
   * Describes the named types mentioned so far, once the program has defined
   * them. A type that nothing defined is only ever pointed to; describing one
   * could go on forever, as with `struct Node<T> { next: *Node<Box<T>>, }`.
   * Returns whether there was anything to describe.
   */
  complete(): boolean {
    if (this.pending.length === 0) return false;
    while (this.pending.length > 0) {
      const { id, llvmName, type } = this.pending.shift()!;
      this.info.setNode(id, this.define(llvmName, type));
    }
    return true;
  }

  private build(llvmType: string, sourceType?: AST.TypeNode): number {
    const type = sourceType && this.expandAlias(sourceType);
    if (llvmType.endsWith("*"))
      return this.pointer(llvmType.slice(0, -1), type && pointeeOf(type));
    // What a function pointer points to has no description of its own.
    if (llvmType === "void" || llvmType.endsWith(")")) return 0;
    const array = /^\[(\d+) x (.*)\]$/.exec(llvmType);
    if (array)
      return this.array(
        Number(array[1]),
        array[2]!,
        llvmType,
        type && elementOf(type),
      );
    if (llvmType.startsWith("%")) return this.reference(llvmType, type);
    if (llvmType.startsWith("{")) return this.aggregate(llvmType, type);
    return this.scalar(scalarType(llvmType, type) ?? SCALAR_TYPES[llvmType]!);
  }

  /** Replaces an alias by its target, keeping the modifiers of both. */
  private expandAlias(type: AST.TypeNode): AST.TypeNode {
    let current = type;
    while (current.kind === "BasicType") {
      const alias = this.source.alias(current.name);
      if (!alias) break;
      const args = current.genericArgs ?? [];
      const target = args.length
        ? this.source.substitute(
            alias.type,
            typeArguments(alias.genericParams ?? [], args),
          )
        : alias.type;
      if (target.kind === "MetaType") break;
      current = {
        ...target,
        pointerDepth: modifiers(target).pointers + modifiers(current).pointers,
        arrayDimensions: [
          ...modifiers(current).dimensions,
          ...modifiers(target).dimensions,
        ],
      } as AST.TypeNode;
    }
    return current;
  }

  private scalar(info: PrimitiveTypeInfo): number {
    const bits = info.kind === "boolean" ? 8 : info.bits;
    return this.info.uniqueNode(
      `!DIBasicType(name: "${info.debugName}", size: ${bits}, encoding: ${info.debugEncoding})`,
    );
  }

  private pointer(llvmPointee: string, pointee?: AST.TypeNode): number {
    // `i8*` also stands for a pointer to anything, which has no known pointee.
    const erased = llvmPointee === "i8" && !scalarType("i8", pointee);
    const base = erased ? 0 : this.build(llvmPointee, pointee);
    return this.info.uniqueNode(
      `!DIDerivedType(tag: DW_TAG_pointer_type, baseType: ${reference(base)}, size: ${this.bits("i8*")})`,
    );
  }

  private array(
    count: number,
    llvmElement: string,
    llvmType: string,
    element?: AST.TypeNode,
  ): number {
    const base = this.build(llvmElement, element);
    const alignment = this.source.layout(llvmElement).alignment * 8;
    const range = this.info.uniqueNode(`!DISubrange(count: ${count})`);
    return this.info.uniqueNode(
      `!DICompositeType(tag: DW_TAG_array_type, baseType: ${reference(base)}, size: ${this.bits(llvmType)}, align: ${alignment}, elements: ${this.list([range])})`,
    );
  }

  private reference(llvmName: string, type?: AST.TypeNode): number {
    const known = this.named.get(llvmName);
    if (known !== undefined) return known;
    const id = this.info.reserveNode();
    this.named.set(llvmName, id);
    this.pending.push({ id, llvmName, type });
    return id;
  }

  private define(llvmName: string, type?: AST.TypeNode): string {
    const isEnum = llvmName.startsWith("%enum.");
    const name = llvmName.slice(llvmName.indexOf(".") + 1);
    const basic = type?.kind === "BasicType" ? type : undefined;
    const lookup = isEnum ? this.source.enum : this.source.struct;
    const resolved = basic?.resolvedDeclaration;
    const decl =
      resolved?.kind === (isEnum ? "EnumDecl" : "StructDecl")
        ? (resolved as AST.StructDecl | AST.EnumDecl)
        : ((basic && lookup(basic.name)) ?? lookup(name));
    const body = this.source.llvmBody(llvmName);
    if (body === undefined) {
      const file = decl?.location.file ?? this.source.currentFile();
      return `!DICompositeType(tag: DW_TAG_structure_type, name: "${name}", file: !${this.info.getFileNodeId(file)}, line: ${decl?.location.startLine ?? 0}, flags: DIFlagFwdDecl)`;
    }
    const llvmFields = splitLlvmAggregateFields(body);
    const args = basic?.genericArgs ?? [];
    return decl?.kind === "EnumDecl"
      ? this.enum(llvmName, name, llvmFields, decl, args)
      : this.struct(llvmName, name, llvmFields, decl, args);
  }

  private struct(
    llvmName: string,
    name: string,
    llvmFields: readonly string[],
    decl: AST.StructDecl | undefined,
    args: readonly AST.TypeNode[],
  ): string {
    const typeMap = typeArguments(decl?.genericParams ?? [], args);
    const declared = decl ? this.source.structFields(decl) : [];
    const offsets = this.source.layout(llvmName).offsets!;
    // The method table comes first and is the compiler's own. Any other
    // difference means that the program does not declare the fields.
    const isDeclared = llvmFields.length - declared.length <= 1;
    const fields: readonly Partial<AST.StructField>[] = isDeclared
      ? declared
      : llvmFields.map(() => ({}));
    const hidden = llvmFields.length - fields.length;
    const members = fields.map((field, index): Member => {
      const llvmType = llvmFields[index + hidden]!;
      return {
        name: field.name ?? `_${index}`,
        llvmType,
        type: this.build(
          llvmType,
          field.type && this.source.substitute(field.type, typeMap),
        ),
        offset: offsets[index + hidden]!,
        line: field.location?.startLine,
      };
    });
    return this.composite(
      "structure",
      name,
      this.bits(llvmName),
      members,
      decl?.location.file,
      decl?.location.startLine,
    );
  }

  /** A tag with named values and a union with the fields of each variant. */
  private enum(
    llvmName: string,
    name: string,
    llvmFields: readonly string[],
    { variants, genericParams, location }: AST.EnumDecl,
    args: readonly AST.TypeNode[],
  ): string {
    const { file, startLine: line } = location;
    const typeMap = typeArguments(genericParams, args);
    const tags = variants.map((variant, value) =>
      this.info.uniqueNode(
        `!DIEnumerator(name: "${variant.name}", value: ${value})`,
      ),
    );
    const members: Member[] = [
      {
        name: "tag",
        llvmType: "i32",
        type: this.info.uniqueNode(
          `!DICompositeType(tag: DW_TAG_enumeration_type, name: "${name}.tag", file: !${this.info.getFileNodeId(file)}, line: ${line}, baseType: !${this.scalar(SCALAR_TYPES.i32!)}, size: 32, elements: ${this.list(tags)})`,
        ),
        offset: 0,
        line,
      },
    ];
    const payload = llvmFields[1];
    if (payload) {
      const cases = variants.flatMap((variant): Member[] => {
        const fields = variantFields(variant).map((field) => ({
          ...field,
          type: this.source.substitute(field.type, typeMap),
        }));
        if (fields.length === 0) return [];
        const llvmType = `{ ${fields.map((field) => this.source.llvmType(field.type)).join(", ")} }`;
        const described = this.namedAggregate(
          `${name}.${variant.name}`,
          llvmType,
          fields,
          file,
        );
        return [{ name: variant.name, llvmType, type: described, offset: 0 }];
      });
      members.push({
        name: "payload",
        llvmType: payload,
        type: this.info.uniqueNode(
          this.composite(
            "union",
            `${name}.payload`,
            this.bits(payload),
            cases,
            file,
            line,
          ),
        ),
        offset: this.source.layout(llvmName).offsets![1]!,
        line,
      });
    }
    return this.composite(
      "structure",
      name,
      this.bits(llvmName),
      members,
      file,
      line,
    );
  }

  /** Tuples, slices, lambdas and pointers to specs have no LLVM name. */
  private aggregate(llvmType: string, type?: AST.TypeNode): number {
    const parts = splitLlvmAggregateFields(llvmType);
    let name = "aggregate";
    let fields: { name: string; type?: AST.TypeNode }[] = parts.map(
      (_, index) => ({ name: `_${index}` }),
    );
    if (type && modifiers(type).dimensions.length > 0) {
      const element = elementOf(type);
      name = `slice_${this.source.mangle([element])}`;
      fields = [{ name: "data", type: pointerTo(element) }, { name: "len" }];
    } else if (type?.kind === "TupleType") {
      name = `tuple_${this.source.mangle(type.types)}`;
      fields = type.types.map((part, index) => ({
        name: `_${index}`,
        type: part,
      }));
    } else if (type?.kind === "LambdaType") {
      name = `Closure_${this.source.mangle([type.returnType, ...type.paramTypes])}`;
      fields = [{ name: "func_ptr" }, { name: "env_ptr" }];
    } else if (type?.kind === "BasicType" && parts.length === 2) {
      name = type.name;
      fields = [{ name: "data" }, { name: "vtable" }];
    }
    return this.namedAggregate(name, llvmType, fields);
  }

  private namedAggregate(
    name: string,
    llvmType: string,
    fields: readonly { name: string; type?: AST.TypeNode }[],
    file?: string,
  ): number {
    const layout = this.source.layout(llvmType);
    const members = splitLlvmAggregateFields(llvmType).map(
      (part, index): Member => ({
        name: fields[index]!.name,
        llvmType: part,
        type: this.build(part, fields[index]!.type),
        offset: layout.offsets![index]!,
      }),
    );
    return this.info.uniqueNode(
      this.composite("structure", name, layout.size * 8, members, file),
    );
  }

  private composite(
    kind: "structure" | "union",
    name: string,
    bits: number,
    members: readonly Member[],
    file = this.source.currentFile(),
    line = 0,
  ): string {
    const fileId = this.info.getFileNodeId(file);
    const elements = members.map((member) =>
      this.info.uniqueNode(
        `!DIDerivedType(tag: DW_TAG_member, name: "${member.name}", file: !${fileId}, line: ${member.line ?? 0}, baseType: ${reference(member.type)}, size: ${this.bits(member.llvmType)}, offset: ${member.offset * 8})`,
      ),
    );
    return `!DICompositeType(tag: DW_TAG_${kind}_type, name: "${name}", file: !${fileId}, line: ${line}, size: ${bits}, elements: ${this.list(elements)})`;
  }

  private list(nodes: readonly number[]): string {
    return `!${this.info.uniqueNode(`!{${nodes.map((id) => `!${id}`).join(", ")}}`)}`;
  }

  private bits(llvmType: string): number {
    return this.source.layout(llvmType).size * 8;
  }
}

function reference(id: number): string {
  return id === 0 ? "null" : `!${id}`;
}

function modifiers(type: AST.TypeNode): {
  pointers: number;
  dimensions: (number | null)[];
} {
  const node = type as Partial<AST.BasicTypeNode>;
  return {
    pointers: node.pointerDepth ?? 0,
    dimensions: node.arrayDimensions ?? [],
  };
}

/** The same type with other modifiers, no longer spelled through an alias. */
function withModifiers(
  type: AST.TypeNode,
  pointerDepth: number,
  arrayDimensions: (number | null)[],
): AST.TypeNode {
  return {
    ...type,
    pointerDepth,
    arrayDimensions,
    aliasDeclaration: undefined,
    aliasTarget: undefined,
    variableDeclaration: undefined,
    isPointerToArray: undefined,
  } as AST.TypeNode;
}

function pointerTo(type: AST.TypeNode): AST.TypeNode {
  const { pointers, dimensions } = modifiers(type);
  return withModifiers(type, pointers + 1, dimensions);
}

function elementOf(type: AST.TypeNode): AST.TypeNode {
  const { pointers, dimensions } = modifiers(type);
  return withModifiers(type, pointers, dimensions.slice(1));
}

/** What a pointer points to; undefined when its type does not say. */
function pointeeOf(type: AST.TypeNode): AST.TypeNode | undefined {
  const { pointers, dimensions } = modifiers(type);
  if (pointers > 0) return withModifiers(type, pointers - 1, dimensions);
  return type.kind === "BasicType" && type.name === "string"
    ? ({ ...type, name: "char" } as AST.TypeNode)
    : undefined;
}

/** The primitive a source type names, if it is stored as this LLVM type. */
function scalarType(
  llvmType: string,
  type: AST.TypeNode | undefined,
): PrimitiveTypeInfo | undefined {
  if (type?.kind !== "BasicType") return undefined;
  const info = PRIMITIVE_TYPES[type.name];
  return info?.llvmType === llvmType ? info : undefined;
}

function typeArguments(
  params: readonly AST.GenericParam[],
  args: readonly AST.TypeNode[],
): Map<string, AST.TypeNode> {
  return new Map(
    params.flatMap((param, index) =>
      args[index] ? [[param.name, args[index]]] : [],
    ),
  );
}

function variantFields(
  variant: AST.EnumVariant,
): { name: string; type: AST.TypeNode }[] {
  const data = variant.dataType;
  if (data?.kind === "EnumVariantTuple")
    return data.types.map((type, index) => ({ name: `_${index}`, type }));
  return data?.kind === "EnumVariantStruct" ? data.fields : [];
}
