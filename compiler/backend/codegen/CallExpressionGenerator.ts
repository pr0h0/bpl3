/**
 * Handles function call code generation including method dispatch.
 *
 * Generates code for:
 * - Direct function calls
 * - Indirect calls (function pointers)
 * - Method calls with vtable dispatch
 * - Lambda invocation
 * - Variadic function argument passing
 * - Constructor calls
 * - Builtin function handling (print, malloc, etc.)
 *
 * @extends BinaryExpressionGenerator
 * @see ARCHITECTURE.md for the full inheritance hierarchy
 */
import * as AST from "../../common/AST";
import { resolve } from "path";
import { CompilerError } from "../../common/CompilerError";
import { getLibPath } from "../../common/PathResolver";
import { formatFloatingPointLiteral } from "./FloatingPointLiteral";
import { codeGenLog } from "../../common/Logger";
import { PRIMITIVE_STRUCT_MAP } from "../../middleend/BuiltinTypes";
import { lowerImplicitConversion } from "../../middleend/lowering/ImplicitConversions";
import { BinaryExpressionGenerator } from "./BinaryExpressionGenerator";
import {
  CAbiLowering,
  CAbiUnsupportedError,
  getCAbiKind,
  needsCAbiLowering,
} from "./abi/CAbi";
import {
  EXTERN_ABI_UNSUPPORTED_CODE,
  validateExternVariadicArguments,
} from "../../middleend/validators/ExternAbiValidator";
import { RTTI } from "../../middleend/RTTI";
import {
  emitVirtualCall,
  type VirtualCallHost,
} from "./calls/VirtualCallEmitter";
import {
  emitSpecMethodCall,
  type SpecMethodCallHost,
} from "./calls/SpecMethodCallEmitter";

export abstract class CallExpressionGenerator extends BinaryExpressionGenerator {
  protected abstract generateBlock(block: AST.BlockStmt): void;
  protected abstract generateExpression(expr: AST.Expression): string;
  protected abstract generateLiteral(expr: AST.LiteralExpr): string;
  protected abstract generateIdentifier(expr: AST.IdentifierExpr): string;
  protected abstract generateLambda(expr: AST.LambdaExpr): string;
  protected abstract generateMember(expr: AST.MemberExpr): string;
  protected abstract generateAnyConstruction(
    val: string,
    srcType: string,
    srcTypeNode: AST.TypeNode,
  ): string;
  protected abstract getAllSpecMethods(
    specDecl: AST.SpecDecl,
  ): AST.SpecMethod[];
  protected abstract getOrGenerateSpecVTable(
    structType: AST.BasicTypeNode,
    specType: AST.BasicTypeNode,
  ): string;
  protected abstract emitSpecFatPointer(
    structPointer: string,
    structPointerType: string,
    structTypeNode: AST.BasicTypeNode,
    specTypeNode: AST.BasicTypeNode,
    specDecl: AST.SpecDecl,
  ): string;
  protected abstract generateTupleLiteralForTarget(
    expr: AST.TupleLiteralExpr,
    targetTypeNode: AST.TupleTypeNode,
  ): string;

  protected noteDirectFunctionCall(_name: string): void {}

  private descendantBaseNames: Set<string> | undefined;
  private descendantBaseNamesSize = -1;

  /** Whether any struct lists `name` (a struct or generic base name) as a parent. */
  protected structHasDescendants(name: string): boolean {
    if (
      !this.descendantBaseNames ||
      this.descendantBaseNamesSize !== this.structMap.size
    ) {
      const names = new Set<string>();
      for (const decl of this.structMap.values()) {
        for (const parent of decl.inheritanceList ?? []) {
          if (parent.kind !== "BasicType") continue;
          names.add(parent.name);
          // A concrete generic parent (`struct C : Box<int>`) is also known
          // by its instantiated name; a generic child's parent mentions the
          // child's own parameters, and its base name above covers it.
          if (
            parent.genericArgs.length > 0 &&
            (decl.genericParams ?? []).length === 0
          ) {
            try {
              const resolved = this.resolveType({
                ...parent,
                pointerDepth: 0,
                arrayDimensions: [],
              });
              if (resolved.startsWith("%struct."))
                names.add(resolved.slice("%struct.".length));
            } catch {
              // An unresolvable parent cannot have been instantiated.
            }
          }
        }
      }
      this.descendantBaseNames = names;
      this.descendantBaseNamesSize = this.structMap.size;
    }
    return this.descendantBaseNames.has(name);
  }

  protected staticVTableFor(
    structName: string,
    typeName?: string,
  ): { global: string; type: string } | undefined {
    if (this.structHasDescendants(structName)) return undefined;
    if (typeName && this.structHasDescendants(typeName)) return undefined;
    const global = this.vtableGlobalNames.get(structName);
    const methods = this.vtableLayouts.get(structName);
    if (!global || !methods || methods.length === 0) return undefined;
    return { global, type: `[${methods.length} x i8*]` };
  }

  /**
   * Lowers one argument to its parameter's type, as `type value`. Every kind
   * of call uses it, so each borrows arrays and structs the same way.
   * `castReceiver` handles a method's receiver when it needs a cast.
   */
  protected generateArgument(
    arg: AST.Expression,
    targetTypeNode: AST.TypeNode,
    castReceiver?: (srcType: string, destType: string) => string | undefined,
  ): string {
    const destType = this.resolveType(targetTypeNode);

    // Treat function identifiers as FunctionType even if TypeChecker resolved them to BasicType (e.g. implicitly)
    let resolvedArgType = arg.resolvedType!;

    if (
      arg.kind === "Identifier" &&
      arg.resolvedDeclaration &&
      arg.resolvedDeclaration.kind === "FunctionDecl"
    ) {
      const fnDecl = arg.resolvedDeclaration as AST.FunctionDecl;
      resolvedArgType = {
        kind: "FunctionType",
        returnType: fnDecl.returnType,
        paramTypes: fnDecl.params.map((p) => p.type),
        declaration: fnDecl,
        isVariadic: false,
        location: arg.location,
      };
    }

    const srcType = this.resolveType(resolvedArgType);

    if (
      targetTypeNode &&
      targetTypeNode.kind === "LambdaType" &&
      resolvedArgType.kind === "FunctionType"
    ) {
      const val = this.generateExpression(arg);
      const adapted = this.emitCast(
        val,
        srcType,
        destType,
        resolvedArgType,
        targetTypeNode,
      );
      return `${destType} ${adapted}`;
    }

    const conversion = lowerImplicitConversion(targetTypeNode, resolvedArgType);

    if (
      conversion.kind === "array-to-slice" &&
      this.isSliceTypeNode(targetTypeNode) &&
      this.isFixedArrayTypeNode(resolvedArgType)
    ) {
      let sliceVal: string;
      try {
        const sourceAddr = this.generateAddress(arg);
        sliceVal = this.emitSliceFromArrayAddress(
          sourceAddr,
          resolvedArgType,
          targetTypeNode,
        );
      } catch {
        const val = this.generateExpression(arg);
        sliceVal = this.emitSliceFromArrayValue(
          val,
          resolvedArgType,
          targetTypeNode,
        );
      }
      return `${destType} ${sliceVal}`;
    }

    // Check for Struct* -> Spec* cast
    if (targetTypeNode.kind === "BasicType") {
      let specDecl = this.specMap.get(targetTypeNode.name);
      if (
        !specDecl &&
        targetTypeNode.resolvedDeclaration &&
        targetTypeNode.resolvedDeclaration.kind === "SpecDecl"
      ) {
        specDecl = targetTypeNode.resolvedDeclaration as AST.SpecDecl;
      }

      if (specDecl) {
        // It is a spec!
        // Check if arg is a struct pointer
        const argType =
          this.currentTypeMap.size > 0
            ? this.substituteType(resolvedArgType, this.currentTypeMap)
            : resolvedArgType;
        if (argType.kind === "BasicType" && argType.pointerDepth === 1) {
          // Check if it's a struct
          let structDecl = this.structMap.get(argType.name);
          if (
            !structDecl &&
            argType.resolvedDeclaration &&
            argType.resolvedDeclaration.kind === "StructDecl"
          ) {
            structDecl = argType.resolvedDeclaration as AST.StructDecl;
          }

          if (structDecl) {
            // Generate fat pointer
            const structType = { ...argType, pointerDepth: 0 };
            const srcVal = this.generateExpression(arg);
            const pair = this.emitSpecFatPointer(
              srcVal,
              srcType,
              structType,
              targetTypeNode,
              specDecl,
            );
            return `{ i8*, i8* } ${pair}`;
          }
        }
      }
    }

    const receiver = castReceiver?.(srcType, destType);
    if (receiver !== undefined) return receiver;

    // Optimize for L-values passing to pointer: take address directly (T -> *T)
    if (destType === srcType + "*") {
      try {
        const addr = this.generateAddress(arg as any);
        return `${destType} ${addr}`;
      } catch {
        // R-value passed where pointer expected: spill to stack
        const val = this.generateExpression(arg);
        const spill = this.allocateStack(
          `arg_spill_${this.labelCount++}`,
          srcType,
        );
        this.emit(`  store ${srcType} ${val}, ${srcType}* ${spill}`);
        this.adoptTemporary(spill, val, arg.resolvedType);
        return `${destType} ${spill}`;
      }
    }

    if (
      srcType.startsWith("[") &&
      !srcType.endsWith("*") &&
      destType.endsWith("*")
    ) {
      if (
        arg.kind === "Identifier" ||
        arg.kind === "Member" ||
        arg.kind === "Index"
      ) {
        const addr = this.generateAddress(arg as any);

        const decayReg = this.newRegister();
        this.emit(
          `  ${decayReg} = getelementptr inbounds ${srcType}, ${srcType}* ${addr}, i64 0, i64 0`,
        );
        return `${destType} ${decayReg}`;
      }
      // Handle R-value arrays (ArrayLiteral) by spilling to stack
      const val = this.generateExpression(arg);
      const spill = this.allocateStack(
        `array_lit_${this.labelCount++}`,
        srcType,
      );
      this.emit(`  store ${srcType} ${val}, ${srcType}* ${spill}`);
      this.adoptTemporary(spill, val, arg.resolvedType);

      const decayReg = this.newRegister();
      this.emit(
        `  ${decayReg} = getelementptr inbounds ${srcType}, ${srcType}* ${spill}, i64 0, i64 0`,
      );
      return `${destType} ${decayReg}`;
    }

    const castVal =
      arg.kind === "TupleLiteral" && targetTypeNode.kind === "TupleType"
        ? this.generateTupleLiteralForTarget(
            arg as AST.TupleLiteralExpr,
            targetTypeNode,
          )
        : this.emitCast(
            this.generateExpression(arg),
            srcType,
            destType,
            resolvedArgType,
            targetTypeNode,
          );
    const extension = this.getCAbiParameterExtension(targetTypeNode);
    return `${destType} ${extension}${castVal}`;
  }

  /**
   * Generate virtual method call through vtable
   */
  protected generateVirtualCall(
    callExpr: AST.CallExpr,
    memberExpr: AST.MemberExpr,
    structName: string,
    methodIndex: number,
    argsToGenerate: AST.Expression[],
  ): string {
    return emitVirtualCall(
      this as unknown as VirtualCallHost,
      callExpr,
      memberExpr,
      structName,
      methodIndex,
      argsToGenerate,
    );
  }

  /**
   * Generate spec (interface) method call
   */
  protected generateSpecMethodCall(
    callExpr: AST.CallExpr,
    memberExpr: AST.MemberExpr,
    specDecl: AST.SpecDecl,
    receiverType: AST.BasicTypeNode,
  ): string {
    return emitSpecMethodCall(
      this as unknown as SpecMethodCallHost,
      callExpr,
      memberExpr,
      specDecl,
      receiverType,
    );
  }

  // findInstantiatedParentType is inherited from TypeGenerator

  /**
   * Handle __type_id intrinsic
   */
  protected handleTypeIdIntrinsic(expr: AST.CallExpr): string | null {
    let calleeName = "";
    if (expr.callee.kind === "Identifier") {
      calleeName = (expr.callee as AST.IdentifierExpr).name;
    } else if (expr.callee.kind === "GenericInstantiation") {
      const genExpr = expr.callee as AST.GenericInstantiationExpr;
      if (genExpr.base.kind === "Identifier") {
        calleeName = (genExpr.base as AST.IdentifierExpr).name;
      }
    }

    if (calleeName !== "__type_id") return null;

    let genericArgs = expr.genericArgs || [];
    if (
      genericArgs.length === 0 &&
      expr.callee.kind === "GenericInstantiation"
    ) {
      genericArgs = (expr.callee as AST.GenericInstantiationExpr).genericArgs;
    }

    if (genericArgs.length === 1) {
      let typeArg = genericArgs[0]!;
      if (this.currentTypeMap.size > 0) {
        typeArg = this.substituteType(typeArg, this.currentTypeMap);
      }
      const typeId = RTTI.getTypeId(typeArg);
      return `${typeId}`;
    }
    return null;
  }

  /**
   * Handle operator overload (__call__)
   */
  protected handleCallOperatorOverload(expr: AST.CallExpr): string | null {
    if (!expr.operatorOverload) return null;

    const { methodDeclaration: method, methodType } = expr.operatorOverload;
    // Use ordinary method lowering for specialization, ABI conversions, receiver
    // evaluation and void returns rather than a second, incomplete call path.
    return this.generateCall({
      ...expr,
      operatorOverload: undefined,
      resolvedDeclaration: method,
      callee: {
        kind: "Member",
        object: expr.callee,
        property: method.name,
        // The type of a bound method: without the receiver parameter.
        resolvedType: {
          kind: "LambdaType",
          returnType: methodType.returnType,
          paramTypes: methodType.paramTypes.slice(1),
          declaration: method,
          location: method.location,
        } as AST.LambdaTypeNode,
        location: expr.callee.location,
      },
    });
  }

  protected generateCall(expr: AST.CallExpr): string {
    // What an argument borrows ends with the statement.
    const storesViews = this.storesViews;
    this.storesViews = false;
    try {
      return this.lowerCall(expr);
    } finally {
      this.storesViews = storesViews;
    }
  }

  private lowerCall(expr: AST.CallExpr): string {
    let calleeName = "";
    if (expr.callee.kind === "Identifier") {
      calleeName = (expr.callee as AST.IdentifierExpr).name;
    } else if (expr.callee.kind === "GenericInstantiation") {
      const genExpr = expr.callee as AST.GenericInstantiationExpr;
      if (genExpr.base.kind === "Identifier") {
        calleeName = (genExpr.base as AST.IdentifierExpr).name;
      }
    }

    if (calleeName === "__type_id") {
      let genericArgs = expr.genericArgs || [];
      if (
        genericArgs.length === 0 &&
        expr.callee.kind === "GenericInstantiation"
      ) {
        genericArgs = (expr.callee as AST.GenericInstantiationExpr).genericArgs;
      }

      if (genericArgs.length === 1) {
        let typeArg = genericArgs[0]!;
        if (this.currentTypeMap.size > 0) {
          typeArg = this.substituteType(typeArg, this.currentTypeMap);
        }
        const typeId = RTTI.getTypeId(typeArg);
        return `${typeId}`;
      }
    }

    if (calleeName === "__type_info") {
      let genericArgs = expr.genericArgs || [];
      if (
        genericArgs.length === 0 &&
        expr.callee.kind === "GenericInstantiation"
      ) {
        genericArgs = (expr.callee as AST.GenericInstantiationExpr).genericArgs;
      }

      if (genericArgs.length === 1) {
        let typeArg = genericArgs[0]!;

        if (this.currentTypeMap.size > 0) {
          typeArg = this.substituteType(typeArg, this.currentTypeMap);
        }
        // Return the global pointer to TypeInfo
        return this.getOrCreateTypeInfo(typeArg);
      }
    }

    let decl: any;
    // Check for enum variant constructor
    const enumVariantInfo = (expr as any).enumVariantInfo;
    if (enumVariantInfo) {
      // This is an enum variant constructor call
      const _enumDecl = enumVariantInfo.enumDecl as AST.EnumDecl;
      const variant = enumVariantInfo.variant as AST.EnumVariant;
      const variantIndex = enumVariantInfo.variantIndex as number;

      // Generate code to construct the enum value
      const enumType = this.resolveType(expr.resolvedType!);

      // Allocate space on stack to build the enum value
      const enumPtr = this.allocateStackSlot(enumType);

      // Get pointer to tag field and store the discriminant
      const tagPtr = this.newRegister();
      this.emit(
        `  ${tagPtr} = getelementptr inbounds ${enumType}, ${enumType}* ${enumPtr}, i32 0, i32 0`,
      );
      this.emit(`  store i32 ${variantIndex}, i32* ${tagPtr}`);

      // Handle tuple/struct data if present
      if (variant.dataType && expr.args.length > 0) {
        // Get pointer to data field
        const dataPtr = this.newRegister();
        this.emit(
          `  ${dataPtr} = getelementptr inbounds ${enumType}, ${enumType}* ${enumPtr}, i32 0, i32 1`,
        );

        if (variant.dataType.kind === "EnumVariantTuple") {
          // Get enum name from type (strip "%enum." prefix)
          const enumName = enumType.substring(6);
          const dataSize = this.enumDataSizes.get(enumName) || 64;

          // Store each argument in sequence in the data array with proper byte offsets
          const bytePtr = this.newRegister();
          this.emit(
            `  ${bytePtr} = bitcast ${this.getEnumDataType(enumName)}* ${dataPtr} to i8*`,
          );
          this.usedLlvmMemIntrinsics.add("memset");
          this.emit(
            `  call void @llvm.memset.p0i8.i64(i8* ${bytePtr}, i8 0, i64 ${dataSize}, i1 false)`,
          );

          const tupleVariant = variant.dataType as AST.EnumVariantTuple;
          const fieldTypeNodes = tupleVariant.types.map((typeNode) => {
            let fieldTypeNode = typeNode;

            if (expr.resolvedType && expr.resolvedType.kind === "BasicType") {
              const enumTypeNode = expr.resolvedType as AST.BasicTypeNode;
              if (
                enumTypeNode.genericArgs &&
                enumTypeNode.genericArgs.length > 0 &&
                _enumDecl.genericParams &&
                _enumDecl.genericParams.length > 0
              ) {
                const contextMap = new Map<string, AST.TypeNode>();
                for (let j = 0; j < _enumDecl.genericParams.length; j++) {
                  contextMap.set(
                    _enumDecl.genericParams[j]!.name,
                    enumTypeNode.genericArgs[j]!,
                  );
                }
                fieldTypeNode = this.substituteType(fieldTypeNode, contextMap);
              }
            }

            return fieldTypeNode;
          });

          for (let i = 0; i < expr.args.length; i++) {
            const arg = expr.args[i]!;
            const argValue = this.generateExpression(arg);
            const argTypeNode = arg.resolvedType!;
            const argType = this.resolveType(argTypeNode);
            const fieldTypeNode = fieldTypeNodes[i]!;
            const expectedFieldType = this.resolveType(fieldTypeNode);
            const storeValue = this.emitCast(
              argValue,
              argType,
              expectedFieldType,
              argTypeNode,
              fieldTypeNode,
            );

            // Use the expected field type for storage
            const storeType = expectedFieldType;
            const byteOffset = this.getEnumDataFieldByteOffset(
              fieldTypeNodes,
              i,
            );

            // Get pointer at the correct byte offset
            let storePtr: string;
            if (byteOffset === 0) {
              storePtr = this.newRegister();
              this.emit(
                `  ${storePtr} = bitcast i8* ${bytePtr} to ${storeType}*`,
              );
            } else {
              const offsetPtr = this.newRegister();
              this.emit(
                `  ${offsetPtr} = getelementptr i8, i8* ${bytePtr}, i32 ${byteOffset}`,
              );
              storePtr = this.newRegister();
              this.emit(
                `  ${storePtr} = bitcast i8* ${offsetPtr} to ${storeType}*`,
              );
            }

            // Store the value
            this.emit(
              `  store ${storeType} ${storeValue}, ${storeType}* ${storePtr}, align 1`,
            );
          }
        }
        // EnumVariantStruct is handled via StructLiteral path in ExpressionGenerator.ts
      }

      // Load the constructed enum value
      const result = this.newRegister();
      this.emit(`  ${result} = load ${enumType}, ${enumType}* ${enumPtr}`);

      return result;
    }

    // Check for operator overload (__call__)
    if (expr.operatorOverload) {
      return this.handleCallOperatorOverload(expr)!;
    }

    let funcName = "";

    let argsToGenerate = expr.args;
    let isInstanceCall = false;
    let targetThisType: string | undefined;

    let callee = expr.callee;
    let genericArgs = expr.genericArgs || [];
    const callSubstitutionMap = new Map<string, AST.TypeNode>();

    // Handle generic instantiation expression
    if (callee.kind === "GenericInstantiation") {
      const genExpr = callee as AST.GenericInstantiationExpr;
      callee = genExpr.base;
      genericArgs = genExpr.genericArgs;
    }

    // A tuple element is a value, never a method: `pair.0(x)` calls the
    // callable the element holds (BUG-929).
    const isMethodCallee =
      callee.kind === "Member" &&
      callee.object.resolvedType?.kind !== "TupleType";

    if (callee.kind === "Identifier") {
      const ident = callee as AST.IdentifierExpr;
      funcName = ident.name;

      // Only resolved extern declarations name intrinsics. User frames and
      // local callable values must retain normal call semantics.
      const intrinsicName =
        expr.resolvedDeclaration?.kind === "Extern"
          ? expr.resolvedDeclaration.name
          : "";
      // Native base-log accuracy must not add new Wasm host imports. Only
      // these private stdlib calls retain the previous natural-log provider;
      // an ordinary user extern keeps its explicitly requested symbol.
      if (
        this.target?.toLowerCase().includes("wasm") &&
        (intrinsicName === "log10" || intrinsicName === "log2") &&
        expr.resolvedDeclaration?.location?.file &&
        resolve(expr.resolvedDeclaration.location.file) ===
          resolve(this.stdLibPath ?? getLibPath(), "math.bpl")
      ) {
        const arg = this.generateExpression(expr.args[0]!);
        const natural = this.newRegister();
        this.emit(`  ${natural} = call double @llvm.log.f64(double ${arg})`);
        const divisor =
          intrinsicName === "log10"
            ? 2.30258509299404568402
            : 0.69314718055994530942;
        const result = this.newRegister();
        this.emit(
          `  ${result} = fdiv double ${natural}, ${formatFloatingPointLiteral(divisor, "double")}`,
        );
        return result;
      }
      // Handle intrinsics
      if (intrinsicName === "likely" || intrinsicName === "unlikely") {
        const cond = this.generateExpression(expr.args[0]!);
        const expected = intrinsicName === "likely" ? "1" : "0";
        const reg = this.newRegister();
        this.emit(
          `  ${reg} = call i1 @llvm.expect.i1(i1 ${cond}, i1 ${expected})`,
        );
        return reg;
      } else if (intrinsicName === "prefetch") {
        const ptr = this.generateExpression(expr.args[0]!);
        const rw = this.generateExpression(expr.args[1]!);
        const locality = this.generateExpression(expr.args[2]!);
        const ptrType = this.resolveType(expr.args[0]!.resolvedType!);

        // Cast to i8* if needed
        let ptrI8 = ptr;
        if (ptrType !== "i8*") {
          ptrI8 = this.newRegister();
          this.emit(`  ${ptrI8} = bitcast ${ptrType} ${ptr} to i8*`);
        }

        this.emit(
          `  call void @llvm.prefetch(i8* ${ptrI8}, i32 ${rw}, i32 ${locality}, i32 1)`,
        );
        return "0"; // void
      } else if (intrinsicName === "trap") {
        this.emit(`  call void @llvm.trap()`);
        this.emit(`  unreachable`);
        return "0";
      } else if (intrinsicName === "debugtrap") {
        this.emit(`  call void @llvm.debugtrap()`);
        return "0";
      } else if (
        [
          "sqrt",
          "sin",
          "cos",
          "exp",
          "log",
          "floor",
          "ceil",
          "round",
          "fabs",
        ].includes(intrinsicName)
      ) {
        const arg = this.generateExpression(expr.args[0]!);
        const reg = this.newRegister();
        this.emit(
          `  ${reg} = call double @llvm.${intrinsicName}.f64(double ${arg})`,
        );
        return reg;
      } else if (
        ["pow", "minnum", "maxnum", "copysign"].includes(intrinsicName)
      ) {
        const arg1 = this.generateExpression(expr.args[0]!);
        const arg2 = this.generateExpression(expr.args[1]!);
        const reg = this.newRegister();
        this.emit(
          `  ${reg} = call double @llvm.${intrinsicName}.f64(double ${arg1}, double ${arg2})`,
        );
        return reg;
      } else if (intrinsicName === "fma") {
        const arg1 = this.generateExpression(expr.args[0]!);
        const arg2 = this.generateExpression(expr.args[1]!);
        const arg3 = this.generateExpression(expr.args[2]!);
        const reg = this.newRegister();
        this.emit(
          `  ${reg} = call double @llvm.fma.f64(double ${arg1}, double ${arg2}, double ${arg3})`,
        );
        return reg;
      } else if (
        intrinsicName === "frameaddress" ||
        intrinsicName === "returnaddress"
      ) {
        const level = this.generateExpression(expr.args[0]!);
        const reg = this.newRegister();
        this.emit(`  ${reg} = call i8* @llvm.${intrinsicName}(i32 ${level})`);
        return reg;
      } else if (intrinsicName === "stacksave") {
        const reg = this.newRegister();
        this.emit(`  ${reg} = call i8* @llvm.stacksave()`);
        return reg;
      } else if (intrinsicName === "stackrestore") {
        const ptr = this.generateExpression(expr.args[0]!);
        const ptrType = this.resolveType(expr.args[0]!.resolvedType!);
        let finalPtr = ptr;
        if (ptrType !== "i8*") {
          finalPtr = this.newRegister();
          this.emit(`  ${finalPtr} = bitcast ${ptrType} ${ptr} to i8*`);
        }
        this.emit(`  call void @llvm.stackrestore(i8* ${finalPtr})`);
        return "0";
      } else if (
        ["ctpop", "ctlz", "cttz", "bswap", "bitreverse"].includes(intrinsicName)
      ) {
        const arg = this.generateExpression(expr.args[0]!);
        const reg = this.newRegister();
        // For ctlz and cttz, the second argument is is_zero_undef (i1). We set it to false (0) to be safe (return bit width if zero).
        if (intrinsicName === "ctlz" || intrinsicName === "cttz") {
          this.emit(
            `  ${reg} = call i32 @llvm.${intrinsicName}.i32(i32 ${arg}, i1 0)`,
          );
        } else {
          this.emit(
            `  ${reg} = call i32 @llvm.${intrinsicName}.i32(i32 ${arg})`,
          );
        }
        return reg;
      } else if (
        intrinsicName === "strlen" &&
        this.target?.toLowerCase().includes("wasm")
      ) {
        const arg = this.generateExpression(expr.args[0]!);
        const argType = this.resolveType(expr.args[0]!.resolvedType!);
        let finalArg = arg;
        if (argType !== "i8*") {
          finalArg = this.newRegister();
          this.emit(`  ${finalArg} = bitcast ${argType} ${arg} to i8*`);
        }

        const len64 = this.newRegister();
        this.emit(`  ${len64} = call i64 @__bpl_strlen(i8* ${finalArg})`);
        const resultType = this.resolveType(expr.resolvedType!);
        if (resultType === "i64") {
          return len64;
        }
        if (resultType === "i32") {
          const len32 = this.newRegister();
          this.emit(`  ${len32} = trunc i64 ${len64} to i32`);
          return len32;
        }
        return len64;
      } else if (intrinsicName === "memcpy" || intrinsicName === "memmove") {
        this.usedLlvmMemIntrinsics.add(intrinsicName);
        const dest = this.generateExpression(expr.args[0]!);
        const src = this.generateExpression(expr.args[1]!);
        let len = this.generateExpression(expr.args[2]!);
        let isVolatile = "0";
        if (expr.args.length > 3 && expr.args[3]) {
          isVolatile = this.generateExpression(expr.args[3]!);
        }

        const destType = this.resolveType(expr.args[0]!.resolvedType!);
        const srcType = this.resolveType(expr.args[1]!.resolvedType!);
        const lenType = this.resolveType(expr.args[2]!.resolvedType!);

        let finalDest = dest;
        if (destType !== "i8*") {
          finalDest = this.newRegister();
          this.emit(`  ${finalDest} = bitcast ${destType} ${dest} to i8*`);
        }

        let finalSrc = src;
        if (srcType !== "i8*") {
          finalSrc = this.newRegister();
          this.emit(`  ${finalSrc} = bitcast ${srcType} ${src} to i8*`);
        }

        if (lenType !== "i64") {
          const widenedLen = this.newRegister();
          this.emit(`  ${widenedLen} = zext ${lenType} ${len} to i64`);
          len = widenedLen;
        }

        this.emit(
          `  call void @llvm.${intrinsicName}.p0i8.p0i8.i64(i8* ${finalDest}, i8* ${finalSrc}, i64 ${len}, i1 ${isVolatile})`,
        );
        const resultType = this.resolveType(expr.resolvedType!);
        if (resultType === "void") {
          return "0";
        }
        if (resultType === "i8*") {
          return finalDest;
        }
        if (resultType.endsWith("*")) {
          const castResult = this.newRegister();
          this.emit(
            `  ${castResult} = bitcast i8* ${finalDest} to ${resultType}`,
          );
          return castResult;
        }
        throw this.createError(
          `Unsupported return type '${resultType}' for ${intrinsicName} intrinsic lowering`,
          expr,
          "Declare memcpy/memmove as returning void or a pointer type, or rename the extern if it is not the standard memory intrinsic.",
        );
      } else if (intrinsicName === "memset") {
        this.usedLlvmMemIntrinsics.add("memset");
        const dest = this.generateExpression(expr.args[0]!);
        let val = this.generateExpression(expr.args[1]!);
        let len = this.generateExpression(expr.args[2]!);
        let isVolatile = "0";
        if (expr.args.length > 3 && expr.args[3]) {
          isVolatile = this.generateExpression(expr.args[3]!);
        }

        const destType = this.resolveType(expr.args[0]!.resolvedType!);
        const valType = this.resolveType(expr.args[1]!.resolvedType!);
        const lenType = this.resolveType(expr.args[2]!.resolvedType!);
        let finalDest = dest;
        if (destType !== "i8*") {
          finalDest = this.newRegister();
          this.emit(`  ${finalDest} = bitcast ${destType} ${dest} to i8*`);
        }

        if (valType !== "i8") {
          const narrowedVal = this.newRegister();
          this.emit(`  ${narrowedVal} = trunc ${valType} ${val} to i8`);
          val = narrowedVal;
        }
        if (lenType !== "i64") {
          const widenedLen = this.newRegister();
          this.emit(`  ${widenedLen} = zext ${lenType} ${len} to i64`);
          len = widenedLen;
        }

        this.emit(
          `  call void @llvm.memset.p0i8.i64(i8* ${finalDest}, i8 ${val}, i64 ${len}, i1 ${isVolatile})`,
        );
        const resultType = this.resolveType(expr.resolvedType!);
        if (resultType === "void") {
          return "0";
        }
        if (resultType === "i8*") {
          return finalDest;
        }
        if (resultType.endsWith("*")) {
          const castResult = this.newRegister();
          this.emit(
            `  ${castResult} = bitcast i8* ${finalDest} to ${resultType}`,
          );
          return castResult;
        }
        throw this.createError(
          `Unsupported return type '${resultType}' for memset intrinsic lowering`,
          expr,
          "Declare memset as returning void or a pointer type, or rename the extern if it is not the standard memory intrinsic.",
        );
      }

      // Handle generic function call
      if (genericArgs.length > 0) {
        // Find declaration
        // We rely on resolvedType having the declaration
        const funcType = ident.resolvedType as AST.FunctionTypeNode;
        if (funcType && funcType.declaration) {
          funcName = this.resolveMonomorphizedFunction(
            funcType.declaration,
            genericArgs,
          );
          if (
            funcType.declaration.genericParams.length === genericArgs.length
          ) {
            for (let k = 0; k < genericArgs.length; k++) {
              callSubstitutionMap.set(
                funcType.declaration.genericParams[k]!.name,
                genericArgs[k]!,
              );
            }
          }
        } else {
          // Maybe it's a struct constructor?
          // If 'resolvedType' is null or no declaration, we can't morph.
          // But let's assume valid typed AST.
        }
      } else if (expr.resolvedDeclaration) {
        const resolvedDecl = expr.resolvedDeclaration;
        if (resolvedDecl.kind === "Extern") {
          funcName = resolvedDecl.name;
        } else if (
          resolvedDecl.resolvedType &&
          resolvedDecl.resolvedType.kind === "FunctionType"
        ) {
          funcName = this.getMangledName(
            resolvedDecl.name,
            resolvedDecl.resolvedType as AST.FunctionTypeNode,
          );
        } else {
          funcName = decl.name;
        }
      }
    } else if (isMethodCallee) {
      const memberExpr = callee as AST.MemberExpr;
      const objType = memberExpr.object.resolvedType;

      if (!objType)
        throw new CompilerError(
          "Member access on unresolved type",
          "The type of the object could not be resolved.",
          memberExpr.location,
        );

      // Handle Bit Manipulation Intrinsics on primitive integers
      if (objType.kind === "BasicType") {
        const resolvedType = this.resolveType(objType);
        if (this.isIntegerType(resolvedType)) {
          const method = memberExpr.property;

          const bitIntrinsics: Record<string, string> = {
            popCount: "ctpop",
            leadingZeros: "ctlz",
            trailingZeros: "cttz",
            byteSwap: "bswap",
            reverseBits: "bitreverse",
          };
          const intrinsic = Object.hasOwn(bitIntrinsics, method)
            ? bitIntrinsics[method]
            : undefined;
          if (intrinsic) {
            const val = this.generateExpression(memberExpr.object);
            const width = this.getBitWidth(resolvedType);
            const reg = this.newRegister();
            const zeroFlag =
              intrinsic === "ctlz" || intrinsic === "cttz" ? ", i1 false" : "";
            this.emit(
              `  ${reg} = call ${resolvedType} @llvm.${intrinsic}.i${width}(${resolvedType} ${val}${zeroFlag})`,
            );
            const resultType = this.resolveType(expr.resolvedType!);
            if (resultType === resolvedType) return reg;
            // Narrow integer methods inherit a uint return type from their
            // wrappers. Their intrinsic result is an unsigned bit pattern,
            // even when the receiver is signed (e.g. short.reverseBits()).
            const result = this.newRegister();
            const cast =
              this.getBitWidth(resultType) > width ? "zext" : "trunc";
            this.emit(
              `  ${result} = ${cast} ${resolvedType} ${reg} to ${resultType}`,
            );
            return result;
          }
        }
      }

      if ((objType as any).kind === "ModuleType") {
        // Module function call (namespace import)
        // Use mangled name based on function signature
        if (
          expr.resolvedDeclaration &&
          expr.resolvedDeclaration.kind === "FunctionDecl"
        ) {
          const funcDecl = expr.resolvedDeclaration as AST.FunctionDecl;
          if (funcDecl.genericParams.length > 0) {
            funcName = this.resolveMonomorphizedFunction(funcDecl, genericArgs);
            funcDecl.genericParams.forEach((param, index) =>
              callSubstitutionMap.set(param.name, genericArgs[index]!),
            );
          } else {
            funcName = this.getMangledName(
              funcDecl.name,
              funcDecl.resolvedType as AST.FunctionTypeNode,
            );
          }
        } else if (expr.resolvedDeclaration?.kind === "Extern") {
          funcName = expr.resolvedDeclaration.name;
        } else {
          funcName = memberExpr.property;
        }
      } else {
        let structName = "";
        let ownerDecl: AST.StructDecl | null = null;
        let contextMap: Map<string, AST.TypeNode> | undefined;
        let prefix: string | undefined;

        if (objType.kind === "BasicType") {
          // A type parameter may itself stand for a spec.
          const receiverType = this.substituteType(
            objType,
            this.currentTypeMap,
          ) as AST.BasicTypeNode;
          const specDecl = this.getSpecDeclarationForType(receiverType);
          if (specDecl) {
            return this.generateSpecMethodCall(
              expr,
              memberExpr,
              specDecl,
              receiverType,
            );
          }

          // Use resolved type name to handle monomorphization
          const typeStr = this.resolveType(objType);
          // typeStr is %struct.Box_i32 or %struct.Box
          // we need the clean name

          let cleanType = typeStr;
          // Strip pointers
          while (cleanType.endsWith("*")) {
            cleanType = cleanType.slice(0, -1);
          }
          // Strip arrays [N x ...]
          while (cleanType.startsWith("[")) {
            // Extract inner type "x Inner]"
            const match = cleanType.match(/^\[\d+ x (.+)\]$/);
            if (match) {
              cleanType = match[1]!;
            } else {
              break;
            }
          }

          if (cleanType.startsWith("%struct.")) {
            structName = cleanType.substring(8);
          } else if (cleanType.startsWith("%enum.")) {
            structName = cleanType.substring(6);
          } else if (PRIMITIVE_STRUCT_MAP[objType.name]) {
            structName = PRIMITIVE_STRUCT_MAP[objType.name]!;
            targetThisType = `%struct.${structName}*`;
          } else if (PRIMITIVE_STRUCT_MAP[cleanType]) {
            structName = PRIMITIVE_STRUCT_MAP[cleanType]!;
            targetThisType = `%struct.${structName}*`;
          } else {
            structName = objType.name;
          }

          // Materialize generic receivers before selecting inherited or virtual calls.
          const structDecl =
            this.structMap.get(objType.name) ??
            this.enumDeclMap.get(objType.name);

          if (
            structDecl &&
            structDecl.genericParams.length > 0 &&
            objType.genericArgs.length > 0
          ) {
            // Force generation of the monomorphized struct and its methods
            // This is crucial if the struct was only used as a pointer before (e.g. *Array<int>)
            // and thus skipped generation, but now we are calling a method on it.
            if (structDecl.kind === "StructDecl") {
              const substitutedArgs = objType.genericArgs.map((arg) =>
                this.substituteType(arg, this.currentTypeMap),
              );
              // We pass undefined for skipGeneration to let it auto-detect placeholders.
              // If args are concrete, it will generate the struct and methods.
              this.resolveMonomorphizedType(structDecl, substitutedArgs);
            }

            contextMap = new Map();
            for (let i = 0; i < structDecl.genericParams.length; i++) {
              if (i < objType.genericArgs.length) {
                let genericArg = objType.genericArgs[i]!;
                // Substitute any generic parameters in the argument using currentTypeMap
                // This handles cases like Array<Pair<K, V>> where K, V need to be resolved
                if (this.currentTypeMap.size > 0) {
                  genericArg = this.substituteType(
                    genericArg,
                    this.currentTypeMap,
                  );
                }
                contextMap.set(structDecl.genericParams[i]!.name, genericArg);
                callSubstitutionMap.set(
                  structDecl.genericParams[i]!.name,
                  genericArg,
                );
              }
            }
          }

          // Check for inherited method
          ownerDecl = this.findMethodOwner(structName, memberExpr.property);

          if (
            ownerDecl &&
            ownerDecl.name !== (objType as AST.BasicTypeNode).name
          ) {
            // Inherited method
            if (ownerDecl.genericParams.length === 0) {
              // Parent is not generic, use its name directly
              structName = ownerDecl.name;
              targetThisType = `%struct.${structName}*`;
            } else {
              // Generic parent inheritance
              const childDecl = this.structMap.get(
                (objType as AST.BasicTypeNode).name,
              );
              if (childDecl) {
                const parentType = this.findInstantiatedParentType(
                  childDecl,
                  objType as AST.BasicTypeNode,
                  ownerDecl.name,
                );

                if (parentType) {
                  const llvmType = this.resolveMonomorphizedType(
                    ownerDecl,
                    parentType.genericArgs,
                  );
                  structName = llvmType.substring(8); // Strip %struct.
                  targetThisType = `${llvmType}*`;

                  // Populate callSubstitutionMap for generic parent
                  if (ownerDecl.genericParams.length > 0) {
                    for (let i = 0; i < ownerDecl.genericParams.length; i++) {
                      if (i < parentType.genericArgs.length) {
                        callSubstitutionMap.set(
                          ownerDecl.genericParams[i]!.name,
                          parentType.genericArgs[i]!,
                        );
                        // Also populate contextMap for mangling
                        if (!contextMap) contextMap = new Map();
                        contextMap.set(
                          ownerDecl.genericParams[i]!.name,
                          parentType.genericArgs[i]!,
                        );
                      }
                    }
                  }
                }
              }
            }
          }

          decl = expr.resolvedDeclaration;

          // If we found a concrete owner, try to find the method declaration there
          if (ownerDecl) {
            const isDeclaredInOwner =
              decl && ownerDecl.members.includes(decl as any);

            if (!isDeclaredInOwner) {
              const candidates = ownerDecl.members.filter(
                (m) =>
                  m.kind === "FunctionDecl" && m.name === memberExpr.property,
              ) as AST.FunctionDecl[];

              if (candidates.length === 1) {
                decl = candidates[0];
              } else if (
                candidates.length > 1 &&
                decl &&
                decl.kind === "FunctionDecl"
              ) {
                const targetParams = (decl as AST.FunctionDecl).params;
                const targetParamTypes = targetParams
                  .slice(1)
                  .map((p) => p.type);

                const match = candidates.find((c) => {
                  if (
                    c.genericParams.length !==
                    (decl as AST.FunctionDecl).genericParams.length
                  )
                    return false;

                  const cParams = c.params.slice(1).map((p) => p.type);
                  if (cParams.length !== targetParamTypes.length) return false;
                  return cParams.every(
                    (t, i) =>
                      this.resolveType(t) ===
                      this.resolveType(targetParamTypes[i]!),
                  );
                });

                if (match) {
                  decl = match;
                }
              }
            }
          }

          // Check for virtual method dispatch
          // Only for instance calls (not static calls like Struct.new())
          // And only if the struct has a vtable

          if (this.vtableLayouts.has(structName)) {
            const layout = this.vtableLayouts.get(structName)!;

            let lookupName = memberExpr.property;
            // Try to resolve specific overload using resolvedDeclaration
            // Use 'decl' if available (it might be the concrete implementation found in owner)
            let targetDecl =
              (decl as AST.FunctionDecl) ||
              (expr.resolvedDeclaration as AST.FunctionDecl);
            const selectedDecl = expr.resolvedDeclaration as
              AST.FunctionDecl | undefined;
            const selectedReceiver = selectedDecl?.params?.[0]?.type;
            const guessedReceiver = targetDecl?.params?.[0]?.type;
            if (
              selectedReceiver?.kind === "BasicType" &&
              guessedReceiver?.kind === "BasicType" &&
              selectedReceiver.pointerDepth !== guessedReceiver.pointerDepth
            ) {
              targetDecl = selectedDecl!;
            }

            if (targetDecl && targetDecl.kind === "FunctionDecl") {
              if (
                targetDecl.resolvedType &&
                targetDecl.resolvedType.kind === "FunctionType"
              ) {
                let typeToMangle =
                  targetDecl.resolvedType as AST.FunctionTypeNode;
                if (callSubstitutionMap.size > 0) {
                  typeToMangle = this.substituteType(
                    typeToMangle,
                    callSubstitutionMap,
                  ) as AST.FunctionTypeNode;
                }
                // Use VTable naming convention (skip 'this' parameter).
                // The VTable keys are generated using `getVTableMethodName` in TypeGenerator,
                // which explicitly skips the first parameter (this) to create a consistent key
                // regardless of the specific 'this' type (e.g. Parent* vs Child*).
                const paramTypes = typeToMangle.paramTypes.slice(1);
                const mangledParams = paramTypes
                  .map((t) => this.mangleType(t))
                  .join("_");
                const receiver = typeToMangle.paramTypes[0];
                const valueReceiver =
                  targetDecl.params[0]?.name === "this" &&
                  receiver &&
                  !this.resolveType(receiver).endsWith("*");
                lookupName = `${targetDecl.name}_${mangledParams}${valueReceiver ? "#value" : ""}`;
              }
            }

            const methodIndex = layout.indexOf(lookupName);

            if (methodIndex !== -1) {
              // Method exists in vtable - but only use virtual dispatch when necessary.
              // Virtual dispatch is needed when:
              // 1. The method might be overridden in a derived class
              // 2. We're calling through a base class pointer
              //
              // However, constructor/destructor methods should ALWAYS use direct dispatch
              // because:
              // 1. Constructors need to work before the vtable is set up (heap-allocated memory)
              // 2. Destructors should destroy the actual type, not a base type
              //
              // This fixes BUG-136: Method calls on heap-allocated struct arrays crash
              // because vtable is not initialized when calling init/new methods.
              const isConstructor =
                memberExpr.property === "new" || memberExpr.property === "init";
              const isDestructor =
                memberExpr.property === "destroy" ||
                memberExpr.property === "cleanup";

              if (!isConstructor && !isDestructor) {
                // Use virtual dispatch (through vtable) for non-constructor methods
                return this.generateVirtualCall(
                  expr,
                  memberExpr,
                  structName,
                  methodIndex,
                  expr.args,
                );
              }
              // Fall through to direct call generation for constructors/destructors
            }
          }

          prefix = structName; // e.g. Box_double

          // Instance call: pass object as first argument
          argsToGenerate = [memberExpr.object, ...expr.args];
          isInstanceCall = true;
        } else if (objType.kind === "MetaType") {
          const inner = (objType as any).type;
          if (inner.kind === "BasicType") {
            structName = inner.name;

            // Handle generic static calls - need monomorphized name
            if (inner.genericArgs && inner.genericArgs.length > 0) {
              // Resolve the monomorphized struct name
              let structDecl = this.structMap.get(inner.name);
              if (!structDecl) {
                // Check enum map
                const enumDecl = this.enumDeclMap.get(inner.name);
                if (enumDecl) {
                  // Treat enum as struct for generic param lookup
                  structDecl = enumDecl as any;
                }
              }

              if (structDecl && structDecl.genericParams.length > 0) {
                // Build contextMap for generic substitution
                contextMap = new Map();
                for (let i = 0; i < structDecl.genericParams.length; i++) {
                  if (i < inner.genericArgs.length) {
                    let genericArg = inner.genericArgs[i]!;
                    // Substitute any generic parameters in the argument using currentTypeMap
                    // This handles cases like Option<V> where V needs to be resolved to concrete type
                    if (this.currentTypeMap.size > 0) {
                      genericArg = this.substituteType(
                        genericArg,
                        this.currentTypeMap,
                      );
                    }
                    contextMap.set(
                      structDecl.genericParams[i]!.name,
                      genericArg,
                    );
                    callSubstitutionMap.set(
                      structDecl.genericParams[i]!.name,
                      genericArg,
                    );
                  }
                }

                // Mangle the struct name using the same approach as resolveMonomorphizedType
                // But first substitute any generic parameters
                const substitutedArgs = inner.genericArgs.map(
                  (arg: AST.TypeNode) =>
                    this.substituteType(arg, this.currentTypeMap),
                );
                const argNames = substitutedArgs
                  .map((arg: AST.TypeNode) => this.mangleType(arg))
                  .join("_");
                structName = `${inner.name}_${argNames}`;
                prefix = structName;
                // Instantiate the struct now: the owner lookup below reads
                // the specialization, which a program that names it only in
                // this call has not produced yet (BUG-950).
                if (structDecl.kind === "StructDecl") {
                  this.resolveMonomorphizedType(structDecl, substitutedArgs);
                }
              }
            }

            ownerDecl = this.findMethodOwner(structName, memberExpr.property);
            // A static inherited from a parent is emitted only under the
            // declaring struct's name (BUG-431). The owner may be a generic
            // parent's specialization, whose arguments come from the
            // child's inheritance chain.
            if (ownerDecl && ownerDecl.name !== inner.name) {
              structName = ownerDecl.name;
              prefix = structName;
              let current = this.structMap.get(inner.name);
              // Each parent's arguments are written in terms of the type
              // parameters of the struct that lists it (`H<U> : G<U>`), so
              // they are substituted level by level (BUG-950).
              let levelMap = new Map<string, AST.TypeNode>();
              current?.genericParams.forEach((param, index) => {
                const arg = inner.genericArgs?.[index];
                if (arg) {
                  levelMap.set(
                    param.name,
                    this.substituteType(arg, this.currentTypeMap),
                  );
                }
              });
              while (current) {
                const parent = current.inheritanceList[0];
                if (!parent || parent.kind !== "BasicType") break;
                const template = this.structMap.get(parent.name);
                if (!template) break;
                const parentArgs = parent.genericArgs.map((arg) =>
                  this.substituteType(arg, levelMap),
                );
                if (
                  template.genericParams.length > 0 &&
                  this.resolveMonomorphizedType(template, parentArgs).substring(
                    8,
                  ) === ownerDecl.name
                ) {
                  contextMap ??= new Map();
                  template.genericParams.forEach((param, index) => {
                    const arg = parentArgs[index];
                    if (!arg) return;
                    contextMap!.set(param.name, arg);
                    callSubstitutionMap.set(param.name, arg);
                  });
                  break;
                }
                const nextMap = new Map<string, AST.TypeNode>();
                template.genericParams.forEach((param, index) => {
                  const arg = parentArgs[index];
                  if (arg) nextMap.set(param.name, arg);
                });
                levelMap = nextMap;
                current = template;
              }
            }
            if (!ownerDecl && memberExpr.property.includes("toString")) {
              codeGenLog.debug(
                `DEBUG: findMethodOwner failed for ${structName}.${memberExpr.property}. Try looking for Type.`,
              );
            }

            // Static call: no extra argument
          } else {
            throw new CompilerError(
              "Static member access on non-struct type",
              "Static members can only be accessed on struct types.",
              memberExpr.location,
            );
          }
        } else {
          throw new CompilerError(
            "Member access on non-struct type",
            "Members can only be accessed on struct types.",
            memberExpr.location,
          );
        }

        funcName = `${structName}_${memberExpr.property}`;

        if (
          !decl &&
          callee.resolvedType &&
          (callee.resolvedType as any).declaration
        ) {
          decl = (callee.resolvedType as any).declaration;
        }

        if (decl) {
          if (decl.resolvedType && decl.resolvedType.kind === "FunctionType") {
            let funcTypeToMangle = decl.resolvedType as AST.FunctionTypeNode;
            // Substitute generic types before mangling
            // Merge currentTypeMap and contextMap to handle nested generics
            // e.g., calling Array<Pair<K, V>>.destroy() needs both T->Pair and K,V mappings
            const substitutionMap = new Map<string, AST.TypeNode>();
            if (this.currentTypeMap.size > 0) {
              for (const [k, v] of this.currentTypeMap) {
                substitutionMap.set(k, v);
              }
            }
            if (contextMap) {
              for (const [k, v] of contextMap) {
                // contextMap takes precedence for the target type's generics
                substitutionMap.set(k, v);
              }
            }
            if (substitutionMap.size > 0) {
              funcTypeToMangle = this.substituteType(
                funcTypeToMangle,
                substitutionMap,
              ) as AST.FunctionTypeNode;
            }
            funcName = this.getMangledName(funcName, funcTypeToMangle);
          }
        }

        // Handle generic method call
        if (genericArgs.length > 0) {
          const funcType = expr.callee.resolvedType as AST.FunctionTypeNode;
          if (funcType && funcType.declaration) {
            funcName = this.resolveMonomorphizedFunction(
              funcType.declaration,
              genericArgs,
              contextMap,
              prefix,
            );
            if (
              funcType.declaration.genericParams.length === genericArgs.length
            ) {
              for (let k = 0; k < genericArgs.length; k++) {
                callSubstitutionMap.set(
                  funcType.declaration.genericParams[k]!.name,
                  genericArgs[k]!,
                );
              }
            }
          }
        }
      }
    }
    let callTarget = "";
    let closureCtx = "null";
    let isClosureCall = false; // Track if we need to pass context argument

    // Imports and namespace members can expose a callable global under a
    // different spelling. Load its value through the resolved declaration.
    const isGlobalCallable =
      "resolvedDeclaration" in callee &&
      callee.resolvedDeclaration?.kind === "VariableDecl" &&
      callee.resolvedDeclaration.isGlobal;
    if (callee.kind === "Identifier" || isGlobalCallable) {
      if (
        isGlobalCallable ||
        (callee.kind === "Identifier" && this.locals.has(callee.name))
      ) {
        // Indirect call
        const type = callee.resolvedType!;

        if (type.kind === "FunctionType" || type.kind === "LambdaType") {
          // Fat function pointer / Closure or Raw Function Variable
          const valType = this.resolveType(type);
          const val = this.generateExpression(callee);

          if (type.kind === "LambdaType") {
            const funcPtr = this.newRegister();
            this.emit(`  ${funcPtr} = extractvalue ${valType} ${val}, 0`);
            callTarget = funcPtr;

            const ctxPtr = this.newRegister();
            this.emit(`  ${ctxPtr} = extractvalue ${valType} ${val}, 1`);
            closureCtx = ctxPtr;
            isClosureCall = true;
          } else {
            // FunctionType is raw pointer
            callTarget = val;
            isClosureCall = false;
          }
        }
      } else {
        callTarget = `@${funcName}`;
      }
    } else if (isMethodCallee) {
      const memberExpr = callee as AST.MemberExpr;
      const objType = memberExpr.object.resolvedType as AST.BasicTypeNode;
      if (objType && objType.kind === "BasicType") {
        let structName = objType.name;
        // Layouts are keyed by the instantiated name (`Holder_i32`), so a
        // generic receiver such as `*Holder<T>` is resolved first (BUG-600).
        if (
          this.currentTypeMap.has(structName) ||
          objType.genericArgs.length > 0
        ) {
          const typeStr = this.resolveType(objType); // %struct.Name
          if (typeStr.startsWith("%struct.")) {
            structName = typeStr.substring(8);
            while (structName.endsWith("*"))
              structName = structName.slice(0, -1);
          }
        }

        // Check layout
        const layout = this.structLayouts.get(structName);
        if (layout && layout.has(memberExpr.property)) {
          // It IS a field! Indirect call.
          const type = memberExpr.resolvedType!;

          if (type.kind === "FunctionType" || type.kind === "LambdaType") {
            // Fat function / Closure field or Raw Function field
            const val = this.generateMember(memberExpr); // Get value
            const valType = this.resolveType(memberExpr.resolvedType!);

            if (type.kind === "LambdaType") {
              const funcPtr = this.newRegister();
              this.emit(`  ${funcPtr} = extractvalue ${valType} ${val}, 0`);
              callTarget = funcPtr;

              const ctxPtr = this.newRegister();
              this.emit(`  ${ctxPtr} = extractvalue ${valType} ${val}, 1`);
              closureCtx = ctxPtr;
              isClosureCall = true;
            } else {
              // FunctionType is a raw pointer
              callTarget = val;
              isClosureCall = false;
            }
          }

          // Reset args (remove "this" injection done for methods)
          if (isInstanceCall) {
            argsToGenerate = expr.args; // Revert to original args
            isInstanceCall = false;
          }
        } else {
          // Method call
          const useVirtualCall = false;

          if (useVirtualCall) {
            // Generate indirect call via vtable
            const objExpr = argsToGenerate[0]!;
            let objPtr: string;
            const objTypeStr = this.resolveType(objExpr.resolvedType!);
            if (objTypeStr.endsWith("*")) {
              objPtr = this.generateExpression(objExpr);
            } else {
              try {
                objPtr = this.generateAddress(objExpr);
              } catch {
                // Spill to stack
                const val = this.generateExpression(objExpr);
                const spill = this.allocateStack(
                  `vcall_spill_${this.labelCount++}`,
                  objTypeStr,
                );
                this.emit(
                  `  store ${objTypeStr} ${val}, ${objTypeStr}* ${spill}`,
                );
                objPtr = spill;
              }
            }

            const vtableIndex = this.structLayouts
              .get(structName)
              ?.get("__vtable__");

            if (vtableIndex !== undefined) {
              const vptrPtr = this.newRegister();
              const structType = objTypeStr.endsWith("*")
                ? objTypeStr.slice(0, -1)
                : objTypeStr;

              this.emit(
                `  ${vptrPtr} = getelementptr inbounds ${structType}, ${structType}* ${objPtr}, i32 0, i32 ${vtableIndex}`,
              );

              const vptr = this.newRegister();
              this.emit(`  ${vptr} = load i8*, i8** ${vptrPtr}`);

              const vtableArrayPtr = this.newRegister();
              this.emit(`  ${vtableArrayPtr} = bitcast i8* ${vptr} to i8**`);

              const vtableMethods = this.vtableLayouts.get(structName)!;
              const methodIndex = vtableMethods.indexOf(memberExpr.property);
              const funcPtrPtr = this.newRegister();
              this.emit(
                `  ${funcPtrPtr} = getelementptr inbounds i8*, i8** ${vtableArrayPtr}, i64 ${methodIndex}`,
              );

              const funcPtrI8 = this.newRegister();
              this.emit(`  ${funcPtrI8} = load i8*, i8** ${funcPtrPtr}`);

              const funcType = expr.callee.resolvedType as AST.FunctionTypeNode;
              // We need the raw function pointer type, not the closure struct type
              const retType = this.resolveType(funcType.returnType);
              const paramTypes = funcType.paramTypes.map((p) =>
                this.resolveType(p),
              );
              const paramsStr =
                paramTypes.length > 0 ? `, ${paramTypes.join(", ")}` : "";
              const targetFuncType = `${retType} (i8*${paramsStr})*`;

              const funcPtr = this.newRegister();
              this.emit(
                `  ${funcPtr} = bitcast i8* ${funcPtrI8} to ${targetFuncType}`,
              );

              callTarget = funcPtr;
            } else {
              callTarget = `@${funcName}`;
            }
          } else {
            callTarget = `@${funcName}`;
          }
        }
      } else {
        callTarget = `@${funcName}`;
      }
    } else {
      // Other expressions (Index, Call, etc) evaluating to closure struct or func ptr
      // e.g. arr[0]()
      const type = callee.resolvedType!;

      if (type.kind === "FunctionType" || type.kind === "LambdaType") {
        const valType = this.resolveType(callee.resolvedType!);
        const val = this.generateExpression(callee);

        if (type.kind === "LambdaType") {
          const funcPtr = this.newRegister();
          this.emit(`  ${funcPtr} = extractvalue ${valType} ${val}, 0`);
          callTarget = funcPtr;

          const ctxPtr = this.newRegister();
          this.emit(`  ${ctxPtr} = extractvalue ${valType} ${val}, 1`);
          closureCtx = ctxPtr;
          isClosureCall = true;
        } else {
          callTarget = val;
          isClosureCall = false;
        }
      }
    }

    const funcType = expr.callee.resolvedType as AST.FunctionTypeNode;
    if (!funcType) {
      throw new CompilerError(
        `Function call '${funcName}' has no resolved type`,
        "Internal compiler error: function type not resolved.",
        expr.location,
      );
    }
    // The checker's callee type is already instantiated, in the names of the
    // calling function (`id<Wrap<T>>` has parameter `Wrap<T>`), so only the
    // caller's bindings apply to it. `callSubstitutionMap` binds the callee's
    // parameters and is for types taken from its declaration: applied here it
    // would give `Wrap<Wrap<T>>` when both name a parameter T (BUG-603).
    const callerBindings = new Map(this.currentTypeMap);
    const receiver =
      isInstanceCall && callee.kind === "Member"
        ? callee.object.resolvedType
        : undefined;
    if (
      receiver &&
      (funcType.declaration as AST.ASTNode | undefined)?.kind === "SpecMethod"
    ) {
      const self = this.substituteType(receiver, this.currentTypeMap);
      callerBindings.set("Self", self);
      callSubstitutionMap.set("Self", self);
    }
    const signature =
      callerBindings.size > 0
        ? (this.substituteType(
            funcType,
            callerBindings,
          ) as AST.FunctionTypeNode)
        : funcType;

    // Try to find the actual method declaration in the owner struct (for inheritance)
    let targetMethodDecl: AST.FunctionDecl | undefined;
    if (callee.kind === "Member") {
      const memberExpr = callee as AST.MemberExpr;
      const objType = memberExpr.object.resolvedType;
      if (objType && objType.kind === "BasicType") {
        let structName = objType.name;
        // Handle monomorphized name resolution if needed
        if (this.currentTypeMap.has(structName)) {
          const typeStr = this.resolveType(objType);
          if (typeStr.startsWith("%struct.")) {
            structName = typeStr.substring(8);
            while (structName.endsWith("*"))
              structName = structName.slice(0, -1);
          }
        }

        const ownerDecl = this.findMethodOwner(structName, memberExpr.property);
        if (ownerDecl) {
          const member = ownerDecl.members.find(
            (mem) =>
              mem.kind === "FunctionDecl" && mem.name === memberExpr.property,
          );
          if (member) targetMethodDecl = member as AST.FunctionDecl;
        }
      }
    }

    const generateArg = (arg: AST.Expression, i: number): string => {
      let targetTypeNode: AST.TypeNode | undefined;
      // The receiver's type comes from the declaration.
      const isReceiver = isInstanceCall && i === 0;

      if (isInstanceCall) {
        if (isReceiver) {
          if (targetMethodDecl && targetMethodDecl.params.length > 0) {
            targetTypeNode = targetMethodDecl.params[0]!.type;
          } else if (
            funcType.declaration &&
            funcType.declaration.params.length > 0
          ) {
            targetTypeNode = funcType.declaration.params[0]!.type;
          } else {
            targetTypeNode = arg.resolvedType;
          }
        } else if (i - 1 < signature.paramTypes.length) {
          targetTypeNode = signature.paramTypes[i - 1];
        }
      } else if (i < signature.paramTypes.length) {
        targetTypeNode = signature.paramTypes[i];
      }

      if (targetTypeNode) {
        // Apply substitution
        if (isReceiver && callSubstitutionMap.size > 0) {
          targetTypeNode = this.substituteType(
            targetTypeNode,
            callSubstitutionMap,
          );
        }

        // Handle 'this' pointer cast for inherited methods
        const castReceiver = (
          srcType: string,
          destType: string,
        ): string | undefined => {
          if (!targetThisType || srcType === targetThisType) return undefined;
          // Check if we are casting a primitive to its wrapper struct
          // e.g. i32 -> %struct.Int*
          let wrapperStructName = "";
          if (
            targetThisType.startsWith("%struct.") &&
            targetThisType.endsWith("*")
          ) {
            wrapperStructName = targetThisType.substring(
              8,
              targetThisType.length - 1,
            );
          }

          // Check if this is a primitive wrapper cast
          let isMatch = false;
          if (wrapperStructName) {
            if (PRIMITIVE_STRUCT_MAP[srcType] === wrapperStructName) {
              isMatch = true;
            } else {
              // Check reverse mapping for unsigned types etc.
              for (const [key, val] of Object.entries(PRIMITIVE_STRUCT_MAP)) {
                if (val === wrapperStructName) {
                  let keyLLVM = "";
                  switch (key) {
                    case "i8":
                    case "u8":
                    case "char":
                    case "uchar":
                      keyLLVM = "i8";
                      break;
                    case "i16":
                    case "u16":
                    case "short":
                    case "ushort":
                      keyLLVM = "i16";
                      break;
                    case "i32":
                    case "u32":
                    case "int":
                    case "uint":
                      keyLLVM = "i32";
                      break;
                    case "i64":
                    case "u64":
                    case "long":
                    case "ulong":
                      keyLLVM = "i64";
                      break;
                    case "float":
                    case "double":
                      keyLLVM = "double";
                      break;
                    case "bool":
                    case "i1":
                      keyLLVM = "i1";
                      break;
                  }
                  if (keyLLVM === srcType) {
                    isMatch = true;
                    break;
                  }
                }
              }
            }
          }

          if (isMatch) {
            // Construct temporary wrapper struct
            const structType = `%struct.${wrapperStructName}`;
            const tempStructPtr = this.allocateStack(
              `primitive_wrapper_${this.labelCount++}`,
              structType,
            );

            // Initialize struct
            const layout = this.structLayouts.get(wrapperStructName);
            if (layout) {
              // Set value
              const valueIndex = layout.get("value");
              if (valueIndex !== undefined) {
                const val = this.generateExpression(arg);
                const valPtr = this.newRegister();
                this.emit(
                  `  ${valPtr} = getelementptr inbounds ${structType}, ${structType}* ${tempStructPtr}, i32 0, i32 ${valueIndex}`,
                );
                this.emit(`  store ${srcType} ${val}, ${srcType}* ${valPtr}`);
              }

              // Set vtable if needed
              const vtableIndex = layout.get("__vtable__");
              if (vtableIndex !== undefined) {
                const vtableGlobal =
                  this.vtableGlobalNames.get(wrapperStructName);
                if (vtableGlobal) {
                  const methods = this.vtableLayouts.get(wrapperStructName)!;
                  const arrayType = `[${methods.length} x i8*]`;

                  const vtablePtr = this.newRegister();
                  this.emit(
                    `  ${vtablePtr} = getelementptr inbounds ${structType}, ${structType}* ${tempStructPtr}, i32 0, i32 ${vtableIndex}`,
                  );

                  const vtableCast = this.newRegister();
                  this.emit(
                    `  ${vtableCast} = bitcast ${arrayType}* ${vtableGlobal} to i8*`,
                  );
                  this.emit(`  store i8* ${vtableCast}, i8** ${vtablePtr}`);
                }
              }
            }

            return `${targetThisType} ${tempStructPtr}`;
          }

          let ptrVal: string;
          let ptrType: string;

          if (srcType.endsWith("*")) {
            ptrVal = this.generateExpression(arg);
            ptrType = srcType;
          } else {
            // Try to get address
            try {
              ptrVal = this.generateAddress(arg);
              ptrType = srcType + "*";
            } catch {
              // Spill to stack
              const val = this.generateExpression(arg);
              const spill = this.allocateStack(
                `spill_${this.labelCount++}`,
                srcType,
              );
              this.emit(`  store ${srcType} ${val}, ${srcType}* ${spill}`);
              // A value receiver is handed over instead of borrowed.
              if (destType === targetThisType) {
                this.adoptTemporary(spill, val, arg.resolvedType);
              }
              ptrVal = spill;
              ptrType = srcType + "*";
            }
          }

          const castReg = this.newRegister();
          this.emit(
            `  ${castReg} = bitcast ${ptrType} ${ptrVal} to ${targetThisType}`,
          );

          // Check if the function expects a value or a pointer
          if (destType === targetThisType) {
            return `${targetThisType} ${castReg}`;
          } else if (targetThisType === destType + "*") {
            // Function expects value, load it from the casted pointer
            const loaded = this.newRegister();
            this.emit(
              `  ${loaded} = load ${destType}, ${targetThisType} ${castReg}`,
            );
            return `${destType} ${loaded}`;
          }
          // Fallback: return casted pointer (might be wrong if types don't match, but better than nothing)
          return `${targetThisType} ${castReg}`;
        };

        return this.generateArgument(
          arg,
          targetTypeNode,
          isReceiver ? castReceiver : undefined,
        );
      }

      const isExternVariadic =
        funcType.isVariadic && expr.resolvedDeclaration?.kind === "Extern";
      const resolvedArgType = isExternVariadic
        ? this.resolveInstantiatedValueType(arg.resolvedType!)
        : arg.resolvedType!;
      if (isExternVariadic) {
        // The frontend defers generic values; once instantiated they must
        // satisfy the same scalar-only boundary as direct C varargs.
        validateExternVariadicArguments([resolvedArgType], [arg], 0);
      }
      const val = this.generateExpression(arg);
      const srcType = this.resolveType(resolvedArgType);

      // Special handling for String passed to variadic function (like printf)
      if (funcType.isVariadic && srcType === "%struct.String") {
        const strData = this.newRegister();
        // Spec-implementing structs place their vtable before `data`.
        const dataIndex = this.structLayouts.get("String")?.get("data") ?? 0;
        this.emit(
          `  ${strData} = extractvalue %struct.String ${val}, ${dataIndex}`,
        );
        return `i8* ${strData}`;
      }

      // For extern variadic calls, apply C default argument promotions.
      if (srcType === "float" && isExternVariadic) {
        const promoted = this.newRegister();
        this.emit(`  ${promoted} = fpext float ${val} to double`);
        return `double ${promoted}`;
      }

      if (srcType === "i1" && isExternVariadic) {
        const promoted = this.newRegister();
        this.emit(`  ${promoted} = zext i1 ${val} to i32`);
        return `i32 ${promoted}`;
      }

      // Payload-free enums are `{ i32 }`; C varargs receive the tag itself.
      if (
        isExternVariadic &&
        srcType.startsWith("%enum.") &&
        (this.enumDataSizes.get(srcType.slice("%enum.".length)) ?? 1) === 0
      ) {
        const tag = this.newRegister();
        this.emit(`  ${tag} = extractvalue ${srcType} ${val}, 0`);
        return `i32 ${tag}`;
      }

      if ((srcType === "i8" || srcType === "i16") && isExternVariadic) {
        const promoted = this.newRegister();
        // A generic argument may still be named T here; resolve signedness
        // through the current instantiation rather than its source spelling.
        const op = this.isSigned(resolvedArgType) ? "sext" : "zext";
        this.emit(`  ${promoted} = ${op} ${srcType} ${val} to i32`);
        return `i32 ${promoted}`;
      }

      return `${srcType} ${val}`;
    };

    let args: string;
    const isVariadic = funcType.isVariadic === true;
    const isExtern = expr.resolvedDeclaration?.kind === "Extern";

    // Check if this is a module function call (namespace import)
    const isModuleFunction =
      callee.kind === "Member" &&
      (callee as AST.MemberExpr).object.resolvedType &&
      ((callee as AST.MemberExpr).object.resolvedType as any).kind ===
        "ModuleType";

    if (isVariadic && !isExtern && !(expr as any).variadicPacked) {
      // BPL Variadic Logic
      let fixedCount = 0;
      let variadicParamType: AST.TypeNode | undefined;

      if (funcType.declaration && (funcType.declaration as any).params) {
        const params = (funcType.declaration as any).params;
        const variadicIndex = params.findIndex((p: any) => p.isVariadic);
        if (variadicIndex !== -1) {
          fixedCount = variadicIndex;
          variadicParamType = params[variadicIndex].type;
        } else {
          // Fallback if isVariadic is true but no param marked (shouldn't happen)
          fixedCount = funcType.paramTypes.length - 1;
        }
      } else if (funcType.paramTypes.length >= 2) {
        // Fallback for function pointers etc.
        // Assume standard BPL variadic: (...args, count) -> 2 extra params in signature compared to fixed args
        // If signature is (a, b, ...args, count), paramTypes is [a, b, args, count].
        // fixedCount should be 2. Length is 4. So length - 2.
        fixedCount = funcType.paramTypes.length - 2;
        variadicParamType = funcType.paramTypes[fixedCount];
      } else {
        fixedCount = 0;
      }

      const fixedArgs = argsToGenerate.slice(0, fixedCount);
      const varArgs = argsToGenerate.slice(fixedCount);

      const held: AST.TemporaryCleanupStmt[] = [];
      const fixedArgStrs = fixedArgs.map((arg, i) => {
        const lowered = generateArg(arg, i);
        this.holdUnowned(held, argsToGenerate, i);
        return lowered;
      });

      // Determine if homogeneous
      let isHomogeneous = false;
      let elementType = "%struct.Any";

      if (variadicParamType) {
        if (
          variadicParamType.kind === "BasicType" &&
          variadicParamType.name === "Any"
        ) {
          isHomogeneous = false;
        } else {
          isHomogeneous = true;
          elementType = this.resolveType(variadicParamType);
        }
      }

      // Ensure Any struct is defined before we use it in variadic arrays
      if (!isHomogeneous && !this.generatedStructs.has("Any")) {
        this.declarationsOutput.push(
          `%struct.Any = type { %struct.TypeInfo*, i64 }`,
        );
        this.generatedStructs.add("Any");
      }

      // Pack varArgs
      const count = varArgs.length;
      const arrayType = `[${count} x ${elementType}]`;
      const arrayPtr = this.allocateStack(
        `varargs_${this.labelCount++}`,
        arrayType,
      );

      for (let i = 0; i < count; i++) {
        const arg = varArgs[i]!;

        const val = this.generateExpression(arg);
        const srcType = this.resolveType(arg.resolvedType!);
        // The callee reads variadic arguments from this frame's array.
        this.spillUnowned(val, arg.resolvedType);

        if (!isHomogeneous) {
          const anyVal = this.generateAnyConstruction(
            val,
            srcType,
            arg.resolvedType!,
          );

          const elemPtr = this.newRegister();
          this.emit(
            `  ${elemPtr} = getelementptr inbounds ${arrayType}, ${arrayType}* ${arrayPtr}, i32 0, i32 ${i}`,
          );
          this.emit(`  store %struct.Any ${anyVal}, %struct.Any* ${elemPtr}`);
        } else {
          // Homogeneous packing
          // Use proper cast generation logic if types differ
          let finalVal = val;
          if (srcType !== elementType) {
            finalVal = this.emitCast(
              val,
              srcType,
              elementType,
              arg.resolvedType!,
              variadicParamType!,
            );
          }

          const elemPtr = this.newRegister();
          this.emit(
            `  ${elemPtr} = getelementptr inbounds ${arrayType}, ${arrayType}* ${arrayPtr}, i32 0, i32 ${i}`,
          );
          this.emit(
            `  store ${elementType} ${finalVal}, ${elementType}* ${elemPtr}`,
          );
        }
      }

      const anyPtr = this.newRegister();
      this.emit(
        `  ${anyPtr} = getelementptr inbounds ${arrayType}, ${arrayType}* ${arrayPtr}, i32 0, i32 0`,
      );

      this.releaseHeld(held);
      fixedArgStrs.push(`${elementType}* ${anyPtr}`);
      fixedArgStrs.push(`i64 ${count}`);

      args = fixedArgStrs.join(", ");
    } else {
      const held: AST.TemporaryCleanupStmt[] = [];
      args = argsToGenerate
        .map((arg, i) => {
          const lowered = generateArg(arg, i);
          this.holdUnowned(held, argsToGenerate, i);
          return lowered;
        })
        .join(", ");
      this.releaseHeld(held);
    }

    if (
      isExtern &&
      callTarget === `@${(expr.resolvedDeclaration as AST.ExternDecl).name}`
    ) {
      const wrapper = this.getCAbiExternWrapper(
        expr.resolvedDeclaration as AST.ExternDecl,
      );
      if (wrapper) callTarget = `@${wrapper}`;
    }

    // Prepend closure context if needed
    let finalArgs = args;
    const isMain = funcName === "main";

    if (!isExtern && !isMain && isClosureCall) {
      if (finalArgs.length > 0) {
        finalArgs = `i8* ${closureCtx}, ${finalArgs}`;
      } else {
        finalArgs = `i8* ${closureCtx}`;
      }
    }

    const retType = this.resolveType(expr.resolvedType!);

    if (!callTarget.startsWith("@")) {
      let pointerType = this.resolveType(funcType);
      if (isClosureCall) {
        pointerType = pointerType
          .substring(pointerType.indexOf("{") + 1, pointerType.lastIndexOf(","))
          .trim();
      }
      this.emitNullPointerCheck(
        callTarget,
        pointerType,
        expr.location,
        this.exprToDescription(expr.callee),
        "Attempted to invoke null callback",
      );
    }

    if (callTarget.startsWith("@")) {
      this.noteDirectFunctionCall(callTarget.substring(1));
    }

    if (callTarget.startsWith("@") && (isExtern || isModuleFunction)) {
      const targetName = callTarget.substring(1);
      const shadowed =
        this.globals.has(targetName) || this.locals.has(targetName);
      const alreadyKnown =
        this.declaredFunctions.has(targetName) ||
        this.definedFunctions.has(targetName) ||
        shadowed;
      // An extern's signature is worked out on every call, not just the one
      // that emits the declaration, so that a second module describing the
      // same symbol differently is caught rather than silently calling
      // through the first module's declaration.
      if (!alreadyKnown || (isExtern && !shadowed)) {
        // Emit declaration
        const paramTypes: string[] = [];

        if (isInstanceCall) {
          const memberExpr = callee as AST.MemberExpr;
          const objType = memberExpr.object.resolvedType!;
          let thisType = this.resolveType(objType);

          // Check if the function expects a pointer or value for 'this'
          const funcDecl = expr.resolvedDeclaration as AST.FunctionDecl;
          let expectsPointer = true; // Default to pointer

          if (
            funcDecl &&
            funcDecl.params.length > 0 &&
            funcDecl.params[0]!.name === "this"
          ) {
            let thisParamType = funcDecl.params[0]!.type;
            if (callSubstitutionMap.size > 0) {
              thisParamType = this.substituteType(
                thisParamType,
                callSubstitutionMap,
              );
            }
            const resolvedThisParamType = this.resolveType(thisParamType);
            expectsPointer = resolvedThisParamType.endsWith("*");
          }

          if (expectsPointer) {
            // Pass struct by pointer
            if (!thisType.endsWith("*")) {
              thisType += "*";
            }
          }
          paramTypes.push(thisType);
        }

        paramTypes.push(
          ...signature.paramTypes.map((resolved) => {
            if (
              resolved.kind === "BasicType" &&
              resolved.genericArgs.length > 0
            ) {
              const structDecl = this.structMap.get(resolved.name);
              if (structDecl) {
                let ret = this.resolveMonomorphizedType(
                  structDecl,
                  resolved.genericArgs,
                );
                for (let i = 0; i < resolved.pointerDepth; i++) ret += "*";

                // Handle BPL variadic signature
                if (funcType.isVariadic && !isExtern) {
                  return `${ret}*, i32`;
                }
                return ret;
              }
            }

            const typeStr = this.resolveType(resolved);
            // Handle BPL variadic signature
            if (funcType.isVariadic && !isExtern) {
              return `${typeStr}*, i32`;
            }
            return typeStr;
          }),
        );

        const substitutedRet = signature.returnType;

        let retTypeStr: string;
        if (
          substitutedRet.kind === "BasicType" &&
          substitutedRet.genericArgs.length > 0
        ) {
          // Try to resolve monomorphized type directly to avoid resolveType issues with empty map
          const structDecl = this.structMap.get(substitutedRet.name);
          if (structDecl) {
            retTypeStr = this.resolveMonomorphizedType(
              structDecl,
              substitutedRet.genericArgs,
            );
            // Add pointer depth
            for (let i = 0; i < substitutedRet.pointerDepth; i++)
              retTypeStr += "*";
          } else {
            retTypeStr = this.resolveType(substitutedRet);
          }
        } else {
          retTypeStr = this.resolveType(substitutedRet);
        }

        const declarationParams = this.formatFunctionDeclarationParameters(
          paramTypes,
          funcType.isVariadic === true && isExtern,
        );

        // Every module that calls this symbol must describe it the same way,
        // whether or not this is the call that emits the declaration.
        if (isExtern && !targetName.startsWith("Type_")) {
          this.recordExternSignature(
            targetName,
            retTypeStr,
            this.formatFunctionDeclarationParameters(
              paramTypes.map((type, index) =>
                `${type} ${this.getCAbiParameterExtension(
                  funcType.paramTypes[index]!,
                )}`.trim(),
              ),
              funcType.isVariadic === true,
            ),
            expr.location,
          );
        }

        // Check if function is already declared or defined
        if (
          !this.declaredFunctions.has(targetName) &&
          !this.definedFunctions.has(targetName)
        ) {
          const returnAttributes = this.getKnownExternReturnAttributes(
            targetName,
            retTypeStr,
            paramTypes,
            funcType,
            isExtern,
          );
          const functionAttributes = this.getKnownExternFunctionAttributes(
            targetName,
            retTypeStr,
            paramTypes,
            funcType,
            isExtern,
          );
          const funcDecl = `declare ${returnAttributes}${retTypeStr} @${targetName}(${declarationParams})${functionAttributes}`;

          // Check if this is a method of Type struct, which is defined internally
          if (!targetName.startsWith("Type_")) {
            this.emitDeclaration(funcDecl);
            this.declaredFunctions.add(targetName);
          }
        }
      }
    }

    if (retType === "void") {
      if (isVariadic) {
        // Build the full signature for variadic functions
        let paramTypesStr = funcType.paramTypes
          .map((t) => this.resolveType(t))
          .join(", ");

        if (!isExtern && !isMain && isClosureCall) {
          if (paramTypesStr.length > 0) {
            paramTypesStr = `i8*, ${paramTypesStr}`;
          } else {
            paramTypesStr = `i8*`;
          }
        }

        if (isExtern) {
          this.emit(
            `  call void (${paramTypesStr}, ...) ${callTarget}(${finalArgs})`,
          );
        } else {
          this.emit(
            `  call void (${paramTypesStr}) ${callTarget}(${finalArgs})`,
          );
        }
      } else {
        this.emit(`  call void ${callTarget}(${finalArgs})`);
      }
      return "";
    }
    const reg = this.newRegister();
    if (isVariadic) {
      // Build the full signature for variadic functions
      let paramTypesStr = funcType.paramTypes
        .map((t) => this.resolveType(t))
        .join(", ");

      if (!isExtern && !isMain && isClosureCall) {
        if (paramTypesStr.length > 0) {
          paramTypesStr = `i8*, ${paramTypesStr}`;
        } else {
          paramTypesStr = `i8*`;
        }
      }

      if (isExtern) {
        this.emit(
          `  ${reg} = call ${retType} (${paramTypesStr}, ...) ${callTarget}(${finalArgs})`,
        );
      } else {
        this.emit(
          `  ${reg} = call ${retType} (${paramTypesStr}) ${callTarget}(${finalArgs})`,
        );
      }
    } else {
      this.emit(`  ${reg} = call ${retType} ${callTarget}(${finalArgs})`);
    }
    return reg;
  }

  private readonly cAbiWrappers = new Map<string, string | undefined>();

  /**
   * Returns the internal wrapper that adapts an extern with by-value struct
   * parameters or results to the target C ABI, emitting it on first use.
   * Externs with only scalar signatures are called directly.
   */
  protected getCAbiExternWrapper(decl: AST.ExternDecl): string | undefined {
    const funcType = decl.resolvedType as AST.FunctionTypeNode;
    const signature = {
      name: decl.name,
      returnType: this.resolveType(funcType.returnType),
      paramTypes: funcType.paramTypes.map((type) => this.resolveType(type)),
      paramExtensions: funcType.paramTypes.map((type) =>
        this.getCAbiParameterExtension(type),
      ),
    };
    // Address-taking reaches this path without a direct call. Validate each
    // source signature before consulting the cache, including scalar externs.
    this.recordExternSignature(
      decl.name,
      signature.returnType,
      this.formatFunctionDeclarationParameters(
        signature.paramTypes.map((type, index) =>
          `${type} ${signature.paramExtensions[index]}`.trim(),
        ),
        funcType.isVariadic === true,
      ),
      decl.location,
    );
    if (this.cAbiWrappers.has(decl.name)) {
      return this.cAbiWrappers.get(decl.name);
    }
    if (!needsCAbiLowering(signature)) {
      this.cAbiWrappers.set(decl.name, undefined);
      return undefined;
    }
    const lowering = new CAbiLowering(
      getCAbiKind(this.target),
      this.getLayoutCalculator(),
      (name) => {
        if (name.startsWith("%struct.")) {
          const structName = name.slice("%struct.".length);
          if (this.computeVTableLayout(structName).length > 0) {
            throw new CompilerError(
              `Struct '${structName}' is not C-compatible`,
              "Structs with methods or inheritance carry a hidden vtable pointer and cannot cross the C ABI by value.",
              decl.location,
              EXTERN_ABI_UNSUPPORTED_CODE,
            );
          }
        }
        return this.resolveLlvmTypeBody(name);
      },
    );
    let lowered;
    try {
      lowered = lowering.lower(signature);
    } catch (error) {
      if (!(error instanceof CAbiUnsupportedError)) throw error;
      throw new CompilerError(
        error.message,
        "Use scalar values or pointers and a C wrapper for this signature.",
        decl.location,
        EXTERN_ABI_UNSUPPORTED_CODE,
      );
    }
    this.emitDeclaration(lowered.declaration);
    this.emitDeclaration("");
    for (const line of lowered.wrapper) this.emitDeclaration(line);
    this.emitDeclaration("");
    this.declaredFunctions.add(decl.name);
    this.definedFunctions.add(lowered.wrapperName);
    this.cAbiWrappers.set(decl.name, lowered.wrapperName);
    return lowered.wrapperName;
  }
}
