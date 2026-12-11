/**
 * Handles match expression and pattern matching code generation.
 *
 * Generates code for:
 * - Pattern matching compilation
 * - Enum variant destructuring
 * - Tuple pattern matching
 * - Literal patterns (int, string, bool)
 * - Guard clause evaluation
 * - Wildcard and catch-all patterns
 *
 * @extends CallExpressionGenerator
 * @see ARCHITECTURE.md for the full inheritance hierarchy
 */
import * as AST from "../../common/AST";
import type { SourceLocation } from "../../common/CompilerError";
import { formatFloatingPointLiteral } from "./FloatingPointLiteral";
import { RTTI } from "../../middleend/RTTI";
import { getPrimitiveType } from "../../common/PrimitiveTypes";
import { applyAliasValueModifiers } from "../../common/TypeAliasModifiers";
import { CallExpressionGenerator } from "./CallExpressionGenerator";
import { isAggregateType } from "./utils";

type EnumPattern =
  AST.PatternEnum | AST.PatternEnumTuple | AST.PatternEnumStruct;

/** A value that a pattern is compared with. */
interface MatchedValue {
  readonly value: string;
  readonly llvmType: string;
  readonly typeNode: AST.TypeNode;
}

/** An enum value in memory. */
interface StoredEnum {
  readonly pointer: string;
  /** The name of the concrete enum, such as `Option_i32`. */
  readonly enumName: string;
  readonly variants: ReadonlyMap<
    string,
    { index: number; dataType?: AST.EnumVariantData }
  >;
}

export abstract class MatchExpressionGenerator extends CallExpressionGenerator {
  protected abstract generateBlock(block: AST.BlockStmt): void;
  protected abstract generateExpression(expr: AST.Expression): string;
  protected abstract generateCast(expr: AST.CastExpr): string;
  protected abstract withTemporaries<T>(run: () => T): T;

  protected getCurrentLabel(): string {
    // Find the last emitted label by scanning backwards
    for (let i = this.output.length - 1; i >= 0; i--) {
      const line = this.output[i]!.trim();
      if (line.endsWith(":") && !line.includes(" ")) {
        return line.slice(0, -1); // Remove the ':'
      }
    }
    return "entry"; // fallback
  }

  private getRuntimeEnumName(type: AST.TypeNode): string | undefined {
    const substituted = this.substituteType(
      type,
      this.currentTypeMap,
    ) as AST.TypeNode;
    if (substituted.kind !== "BasicType") return undefined;

    if (substituted.genericArgs.length > 0) {
      return this.instantiateGenericEnum(
        substituted.name,
        substituted.genericArgs,
      );
    }

    return substituted.name;
  }

  /** Declares a variable that a pattern binds, for the rest of the arm. */
  private bindPatternLocal(
    name: string,
    value: string,
    llvmType: string,
    type: AST.TypeNode,
    location: SourceLocation,
  ): void {
    const address = this.allocateStack(name, llvmType);
    this.localTypes.set(name, type);
    this.emit(`  store ${llvmType} ${value}, ${llvmType}* ${address}`);
    this.describeLocal({ name, llvmType, address, type, location });
  }

  /** Binds the variables of a pattern that is known to match the value. */
  private bindPatternValue(
    pattern: AST.Pattern,
    { value, llvmType, typeNode }: MatchedValue,
  ): void {
    switch (pattern.kind) {
      case "PatternIdentifier":
        this.bindPatternLocal(
          pattern.name,
          value,
          llvmType,
          typeNode,
          pattern.location,
        );
        return;
      case "PatternTuple":
        this.getTupleElementValues(pattern, { value, llvmType, typeNode })
          // A wildcard's element needs no value, literals bind nothing.
          ?.forEach((element, index) =>
            this.bindPatternValue(pattern.patterns[index]!, element),
          );
        return;
      case "PatternEnumTuple":
      case "PatternEnumStruct": {
        const stored = this.storeEnumValue({ value, llvmType, typeNode });
        if (stored) this.bindEnumPayload(pattern, stored);
        return;
      }
    }
  }

  private bindEnumPayload(pattern: EnumPattern, matched: StoredEnum): void {
    for (const entry of this.getEnumPayloadValues(pattern, matched))
      this.bindPatternValue(entry.pattern, entry);
  }

  /** The elements of a tuple value, or nothing for a pattern of another size. */
  private getTupleElementValues(
    pattern: AST.PatternTuple,
    { value, llvmType, typeNode }: MatchedValue,
  ): MatchedValue[] | undefined {
    const tuple = this.resolveCanonicalType(typeNode);
    if (
      tuple.kind !== "TupleType" ||
      tuple.types.length !== pattern.patterns.length
    )
      return undefined;
    return tuple.types.map((type, index) => {
      const element = this.newRegister();
      this.emit(`  ${element} = extractvalue ${llvmType} ${value}, ${index}`);
      return {
        value: element,
        llvmType: this.resolveType(type),
        typeNode: type,
      };
    });
  }

  /** Puts an enum value in memory, where its payload can be read. */
  private storeEnumValue({
    value,
    typeNode,
  }: MatchedValue): StoredEnum | undefined {
    const type = this.resolveCanonicalType(typeNode);
    if (
      type.kind !== "BasicType" ||
      type.pointerDepth > 0 ||
      type.arrayDimensions.length > 0
    )
      return undefined;
    const enumName = this.getRuntimeEnumName(type);
    const variants = enumName ? this.enumVariants.get(enumName) : undefined;
    if (!enumName || !variants) return undefined;
    const enumType = `%enum.${enumName}`;
    const pointer = this.allocateStackSlot(enumType);
    this.emit(`  store ${enumType} ${value}, ${enumType}* ${pointer}`);
    return { pointer, enumName, variants };
  }

  private loadEnumTag({ pointer, enumName }: StoredEnum): string {
    const enumType = `%enum.${enumName}`;
    const tagPtr = this.newRegister();
    this.emit(
      `  ${tagPtr} = getelementptr inbounds ${enumType}, ${enumType}* ${pointer}, i32 0, i32 0`,
    );
    const tag = this.newRegister();
    this.emit(`  ${tag} = load i32, i32* ${tagPtr}`);
    return tag;
  }

  /** The payload values an enum pattern looks at, each with its pattern. */
  private getEnumPayloadValues(
    pattern: EnumPattern,
    { pointer, enumName, variants }: StoredEnum,
  ): (MatchedValue & { pattern: AST.Pattern })[] {
    const data = variants.get(pattern.variantName)?.dataType;
    let types: readonly AST.TypeNode[];
    let used: { index: number; pattern: AST.Pattern }[];
    if (
      pattern.kind === "PatternEnumTuple" &&
      data?.kind === "EnumVariantTuple"
    ) {
      types = data.types;
      used = pattern.bindings.map((binding, index) => ({
        index,
        pattern: binding,
      }));
    } else if (
      pattern.kind === "PatternEnumStruct" &&
      data?.kind === "EnumVariantStruct"
    ) {
      types = data.fields.map((field) => field.type);
      used = pattern.fields.map((field) => ({
        index: data.fields.findIndex(({ name }) => name === field.fieldName),
        pattern: field.pattern ?? {
          kind: "PatternIdentifier",
          name: field.binding,
          location: pattern.location,
        },
      }));
    } else {
      return [];
    }
    used = used.filter(
      (entry) =>
        entry.index !== -1 &&
        entry.pattern.kind !== "PatternWildcard" &&
        !(
          entry.pattern.kind === "PatternIdentifier" &&
          entry.pattern.name === "_"
        ),
    );
    if (used.length === 0) return [];

    const enumType = `%enum.${enumName}`;
    const dataPtr = this.newRegister();
    this.emit(
      `  ${dataPtr} = getelementptr inbounds ${enumType}, ${enumType}* ${pointer}, i32 0, i32 1`,
    );
    const bytePtr = this.newRegister();
    this.emit(
      `  ${bytePtr} = bitcast ${this.getEnumDataType(enumName)}* ${dataPtr} to i8*`,
    );
    return used.map(({ index, pattern: nested }) => {
      const typeNode = types[index]!;
      const llvmType = this.resolveType(typeNode);
      const offset = this.getEnumDataFieldByteOffset([...types], index);
      let fieldBytes = bytePtr;
      if (offset > 0) {
        fieldBytes = this.newRegister();
        this.emit(
          `  ${fieldBytes} = getelementptr i8, i8* ${bytePtr}, i32 ${offset}`,
        );
      }
      const fieldPtr = this.newRegister();
      this.emit(`  ${fieldPtr} = bitcast i8* ${fieldBytes} to ${llvmType}*`);
      const value = this.newRegister();
      this.emit(
        `  ${value} = load ${llvmType}, ${llvmType}* ${fieldPtr}, align 1`,
      );
      return { pattern: nested, value, llvmType, typeNode };
    });
  }

  /**
   * Continues at `failLabel` unless the value matches the pattern; code
   * emitted afterwards runs only for a match.
   */
  private emitPatternCheck(
    pattern: AST.Pattern,
    matched: MatchedValue,
    failLabel: string,
  ): void {
    const { value, llvmType } = matched;
    const fail = (): void => {
      this.emit(`  br label %${failLabel}`);
      this.emit(`${this.newLabel("match_never")}:`);
    };
    switch (pattern.kind) {
      case "PatternWildcard":
      case "PatternIdentifier":
        return;
      case "PatternLiteral":
        this.emitPatternBranch(
          this.emitLiteralComparison(pattern.value, value, llvmType),
          failLabel,
        );
        return;
      case "PatternTuple": {
        const elements = this.getTupleElementValues(pattern, matched);
        if (!elements) return fail();
        elements.forEach((element, index) =>
          this.emitPatternCheck(pattern.patterns[index]!, element, failLabel),
        );
        return;
      }
      default: {
        const stored = this.storeEnumValue(matched);
        const variant = stored?.variants.get(pattern.variantName);
        if (!stored || !variant) return fail();
        const tag = this.loadEnumTag(stored);
        const matches = this.newRegister();
        this.emit(`  ${matches} = icmp eq i32 ${tag}, ${variant.index}`);
        this.emitPatternBranch(matches, failLabel);
        this.emitEnumPayloadCheck(pattern, stored, failLabel);
      }
    }
  }

  private emitEnumPayloadCheck(
    pattern: EnumPattern,
    stored: StoredEnum,
    failLabel: string,
  ): void {
    const needsValue = (nested: AST.Pattern | undefined): boolean =>
      nested !== undefined &&
      nested.kind !== "PatternWildcard" &&
      nested.kind !== "PatternIdentifier";
    const hasCheck =
      pattern.kind === "PatternEnumTuple"
        ? pattern.bindings.some(needsValue)
        : pattern.kind === "PatternEnumStruct" &&
          pattern.fields.some((field) => needsValue(field.pattern));
    if (!hasCheck) return;
    for (const entry of this.getEnumPayloadValues(pattern, stored))
      this.emitPatternCheck(entry.pattern, entry, failLabel);
  }

  private emitPatternBranch(condition: string, failLabel: string): void {
    const matchedLabel = this.newLabel("match_next_check");
    this.emit(
      `  br i1 ${condition}, label %${matchedLabel}, label %${failLabel}`,
    );
    this.emit(`${matchedLabel}:`);
  }

  private emitLiteralComparison(
    literal: AST.LiteralExpr,
    value: string,
    llvmType: string,
  ): string {
    const expected =
      llvmType === "double" || llvmType === "float"
        ? formatFloatingPointLiteral(Number(literal.value), llvmType)
        : this.generateLiteral(literal);
    let comparison = `icmp eq ${llvmType} ${value}, ${expected}`;
    if (llvmType === "double" || llvmType === "float") {
      comparison = `fcmp oeq ${llvmType} ${value}, ${expected}`;
    } else if (llvmType === "i8*") {
      const order = this.newRegister();
      this.emit(`  ${order} = call i32 @strcmp(i8* ${value}, i8* ${expected})`);
      comparison = `icmp eq i32 ${order}, 0`;
    }
    const matches = this.newRegister();
    this.emit(`  ${matches} = ${comparison}`);
    return matches;
  }

  protected generateMatchExpr(expr: AST.MatchExpr): string {
    const value = this.generateExpression(expr.value);
    const declaredType = expr.value.resolvedType;
    this.spillUnowned(value, declaredType);
    if (!declaredType) {
      throw this.createError(
        "Match expression value must have a resolved type",
        expr.value,
      );
    }

    const typeNode = this.resolveCanonicalType(declaredType);
    const matched = {
      value,
      llvmType: this.resolveType(declaredType),
      typeNode,
    };
    if (typeNode.kind === "TupleType") {
      return this.generateMatch(expr, () =>
        this.generateArmsInOrder(expr.arms, matched),
      );
    }
    if (typeNode.kind !== "BasicType") {
      throw this.createError(
        "Match expression value must have a basic or tuple type",
        expr.value,
      );
    }
    const stored = this.storeEnumValue(matched);
    if (stored) {
      return this.generateMatch(expr, () =>
        this.generateEnumArms(expr.arms, stored),
      );
    }
    if (typeNode.name === "Any") {
      return this.generateMatch(expr, () =>
        this.generateAnyArms(expr.arms, matched),
      );
    }
    if (!getPrimitiveType(typeNode.name) && typeNode.name !== "string") {
      throw this.createError(
        `Cannot match on non-enum type '${typeNode.name}'`,
        expr.value,
      );
    }
    return this.generateMatch(expr, () =>
      this.generateArmsInOrder(expr.arms, matched),
    );
  }

  /** Generates a match around its arms and returns the value it yields. */
  private generateMatch(expr: AST.MatchExpr, generateArms: () => void): string {
    const mergeLabel = this.newLabel("match_merge");
    const resultType = this.resolveType(expr.resolvedType!);
    this.matchStack.push({
      retainedScopeDepth: this.scopeStack.length,
      mergeLabel,
      resultType,
      resultTypeNode: expr.resolvedType!,
      results: [],
      isStatementPosition: expr.isStatementPosition === true,
    });
    generateArms();
    const { results } = this.matchStack.pop()!;
    this.emit(`${mergeLabel}:`);

    if (resultType === "void") return "";
    // Every arm leaves the function, so nothing reads the value.
    if (results.length === 0) return "undef";
    const result = this.newRegister();
    const entries = results.map(
      ({ value, label }) => `[ ${value}, %${label} ]`,
    );
    this.emit(`  ${result} = phi ${resultType} ${entries.join(", ")}`);
    return result;
  }

  /** Tries each arm in turn on a value that is not an enum. */
  private generateArmsInOrder(
    arms: readonly AST.MatchArm[],
    matched: MatchedValue,
  ): void {
    for (const arm of arms) {
      const nextLabel = this.newLabel("match_next_arm");
      this.generateArm(arm, nextLabel, () => {
        this.emitPatternCheck(arm.pattern, matched, nextLabel);
        this.bindPatternValue(arm.pattern, matched);
      });
      this.emit(`${nextLabel}:`);
    }
    // The type checker has made sure that some arm always matches.
    this.emit(`  unreachable`);
  }

  /**
   * Switches on the variant to the first arm that can match it. An arm that
   * turns the value down continues at the next arm for the same variant.
   */
  private generateEnumArms(
    arms: readonly AST.MatchArm[],
    stored: StoredEnum,
  ): void {
    const armLabels = arms.map((_, index) =>
      this.newLabel(`match_arm${index}`),
    );
    const impossible = this.newLabel("match_impossible");
    /** The first arm from `start` on that can match the variant. */
    const armFor = (variantName: string | undefined, start: number): string => {
      const index = arms.findIndex(
        ({ pattern }, position) =>
          position >= start &&
          (pattern.kind === "PatternWildcard" ||
            ("variantName" in pattern && pattern.variantName === variantName)),
      );
      return armLabels[index] ?? impossible;
    };
    const tag = this.loadEnumTag(stored);
    const dispatch = (start: number): void => {
      const otherwise = armFor(undefined, start);
      const cases = [...stored.variants]
        .map(([name, { index }]) => ({ index, label: armFor(name, start) }))
        .filter(({ label }) => label !== otherwise)
        .map(({ index, label }) => `i32 ${index}, label %${label}`);
      this.emit(
        `  switch i32 ${tag}, label %${otherwise} [${cases.join("\n    ")}]`,
      );
    };

    dispatch(0);
    for (const [index, arm] of arms.entries()) {
      const { pattern } = arm;
      this.emit(`${armLabels[index]}:`);
      if (pattern.kind === "PatternWildcard") {
        // Any variant can get here, so a false guard has to look again.
        const nextLabel = this.newLabel("match_next_arm");
        this.generateArm(arm, nextLabel);
        if (arm.guard) {
          this.emit(`${nextLabel}:`);
          dispatch(index + 1);
        }
      } else if ("variantName" in pattern) {
        const nextLabel = armFor(pattern.variantName, index + 1);
        this.generateArm(arm, nextLabel, () => {
          this.emitEnumPayloadCheck(pattern, stored, nextLabel);
          this.bindEnumPayload(pattern, stored);
        });
      }
    }
    this.emit(`${impossible}:`);
    this.emit(`  unreachable`);
  }

  /** Tries each `Type(value)` arm on the type that an `Any` holds. */
  private generateAnyArms(
    arms: readonly AST.MatchArm[],
    matched: MatchedValue,
  ): void {
    const { value, llvmType } = matched;
    const typeInfo = this.newRegister();
    this.emit(`  ${typeInfo} = extractvalue ${llvmType} ${value}, 0`);
    const data = this.newRegister();
    this.emit(`  ${data} = extractvalue ${llvmType} ${value}, 1`);

    for (const arm of arms) {
      const { pattern } = arm;
      const nextLabel = this.newLabel("match_next_arm");
      this.generateArm(arm, nextLabel, () => {
        if (pattern.kind !== "PatternEnumTuple") {
          this.bindPatternValue(pattern, matched);
          return;
        }
        const named: AST.TypeNode = pattern.heldType ?? {
          kind: "BasicType",
          name: pattern.variantName,
          genericArgs: [],
          pointerDepth: 0,
          arrayDimensions: [],
          location: pattern.location,
        };
        const type =
          this.currentTypeMap.size > 0
            ? this.substituteType(named, this.currentTypeMap)
            : named;
        const matches = this.newRegister();
        this.emit(
          `  ${matches} = icmp eq %struct.TypeInfo* ${typeInfo}, ${this.getOrCreateTypeInfo(type)}`,
        );
        this.emitPatternBranch(matches, nextLabel);
        const held = {
          value: this.decodeAnyData(data, this.resolveType(type)),
          llvmType: this.resolveType(type),
          typeNode: type,
        };
        for (const binding of pattern.bindings) {
          this.emitPatternCheck(binding, held, nextLabel);
          this.bindPatternValue(binding, held);
        }
      });
      this.emit(`${nextLabel}:`);
    }
    this.emit(`  unreachable`);
  }

  /** The value that the 64 data bits of an `Any` stand for. */
  protected decodeAnyData(data: string, llvmType: string): string {
    const value = this.newRegister();
    if (llvmType === "i64") {
      this.emit(`  ${value} = bitcast i64 ${data} to i64`);
    } else if (llvmType === "double") {
      this.emit(`  ${value} = bitcast i64 ${data} to double`);
    } else if (llvmType === "float") {
      const decoded = this.newRegister();
      this.emit(`  ${value} = trunc i64 ${data} to i32`);
      this.emit(`  ${decoded} = bitcast i32 ${value} to float`);
      return decoded;
    } else if (llvmType.endsWith("*")) {
      this.emit(`  ${value} = inttoptr i64 ${data} to ${llvmType}`);
    } else if (isAggregateType(llvmType)) {
      const decoded = this.newRegister();
      this.emit(`  ${value} = inttoptr i64 ${data} to ${llvmType}*`);
      this.emit(`  ${decoded} = load ${llvmType}, ${llvmType}* ${value}`);
      return decoded;
    } else {
      this.emit(`  ${value} = trunc i64 ${data} to ${llvmType}`);
    }
    return value;
  }

  /**
   * Generates one arm in a scope of its own, where the variables its pattern
   * binds hide outer ones. `matchPattern` continues at `nextLabel` when the
   * pattern does not match and binds its variables when it does; a false
   * guard continues there too.
   */
  private generateArm(
    arm: AST.MatchArm,
    nextLabel: string,
    matchPattern: () => void = () => {},
  ): void {
    const { locals, localPointers, localTypes } = this;
    this.locals = new Set(locals);
    this.localPointers = new Map(localPointers);
    this.localTypes = new Map(localTypes);
    let value: string | null;
    try {
      value = this.withDebugScope(arm.location, () => {
        matchPattern();
        const { guard } = arm;
        if (guard) {
          this.emitPatternBranch(
            this.withTemporaries(() => this.generateExpression(guard)),
            nextLabel,
          );
        }
        return this.generateMatchArmBody(arm.body);
      });
    } finally {
      this.locals = locals;
      this.localPointers = localPointers;
      this.localTypes = localTypes;
    }

    const { results, resultType, mergeLabel } =
      this.matchStack[this.matchStack.length - 1]!;
    if (value !== null) {
      results.push({ value, label: this.getCurrentLabel(), type: resultType });
      this.emit(`  br label %${mergeLabel}`);
    } else if (!this.isTerminator(this.output[this.output.length - 1] || "")) {
      if (resultType !== "void") {
        throw this.createError(
          "Value-producing match arm can finish without returning a value",
          arm.body,
          "Return a value on every path, or use a void match arm for side effects.",
        );
      }
      this.emit(`  br label %${mergeLabel}`);
    }
  }

  protected generateMatchArmBody(
    body: AST.Expression | AST.BlockStmt,
  ): string | null {
    if (body.kind === "Block") {
      // Generate block. Returns are handled by generateReturn via matchStack.
      const blockStmt = body as AST.BlockStmt;
      this.generateBlock(blockStmt);
      // Implicit return from block is not yet supported in AST
      return null;
    }
    // Expression arms join the same result representation as block yields.
    const value = this.generateExpression(body);
    const match = this.matchStack[this.matchStack.length - 1];
    if (!match || match.isStatementPosition || !body.resolvedType) return value;
    return this.emitCast(
      value,
      this.resolveType(body.resolvedType),
      match.resultType,
      body.resolvedType,
      match.resultTypeNode,
    );
  }

  // Helper to get type ID (hash of type name)
  // This should match how Any is constructed
  protected getRttiTypeId(typeName: string): string {
    return RTTI.getTypeIdFromName(typeName).toString();
  }

  protected generateTypeMatch(expr: AST.TypeMatchExpr): string {
    // Generate code for match<Type>(value)
    // This checks:
    // 1. If enum value is of a specific variant: match<Option.Some>(opt)
    // 2. If value matches a specific type: match<int>(arg) in generic context

    // The value should be an expression
    if (!("kind" in expr.value) || (expr.value as any).kind === "BasicType") {
      throw this.createError(
        "TypeMatch value must be an expression",
        expr as any,
      );
    }

    const valueExpr = expr.value as AST.Expression;
    const specCheck = this.emitSpecExactTypeCheck(valueExpr, expr.targetType);
    if (specCheck) return specCheck.matches;
    const matchValue = this.generateExpression(valueExpr);
    const valueType = valueExpr.resolvedType;
    this.spillUnowned(matchValue, valueType);

    if (!valueType) {
      throw this.createError("TypeMatch value has no resolved type", valueExpr);
    }

    const targetType = expr.targetType;

    // Only a named target can identify an enum variant.
    if (targetType.kind === "BasicType" && targetType.name.includes(".")) {
      return this.generateEnumVariantTypeMatch(
        matchValue,
        valueType,
        targetType.name,
        expr,
      );
    }
    // Regular type checking for non-enum types
    return this.generateRegularTypeMatch(
      matchValue,
      valueType,
      targetType,
      expr,
    );
  }

  protected generateEnumVariantTypeMatch(
    matchValue: string,
    valueType: AST.TypeNode,
    fullTypeName: string,
    expr: AST.TypeMatchExpr,
  ): string {
    // Split enum name and variant name
    const parts = fullTypeName.split(".");
    const enumName = parts[0]!;
    const variantName = parts.slice(1).join("."); // Handle nested dots if any

    // Only a scalar value of this enum has the queried variant tag.
    const substitutedValueType = this.resolveCanonicalType(valueType);
    if (
      substitutedValueType.kind !== "BasicType" ||
      substitutedValueType.name !== enumName ||
      substitutedValueType.pointerDepth !== 0 ||
      substitutedValueType.arrayDimensions.length !== 0
    ) {
      const result = this.newRegister();
      this.emit(`  ${result} = icmp eq i1 0, 1`);
      return result;
    }

    // Get enum information - handle generic instantiation
    let resolvedEnumName = enumName;
    if (
      substitutedValueType.genericArgs &&
      substitutedValueType.genericArgs.length > 0
    ) {
      resolvedEnumName = this.instantiateGenericEnum(
        enumName,
        substitutedValueType.genericArgs,
      );
    }

    const variantInfo = this.enumVariants.get(resolvedEnumName);
    if (!variantInfo) {
      throw this.createError(`Cannot find enum '${enumName}'`, expr as any);
    }

    const variant = variantInfo.get(variantName);
    if (!variant) {
      throw this.createError(
        `Cannot find variant '${variantName}' in enum '${enumName}'`,
        expr as any,
      );
    }

    // Allocate space for the enum value and extract discriminant
    const enumType = `%enum.${resolvedEnumName}`;
    const matchPtr = this.allocateStackSlot(enumType);
    this.emit(`  store ${enumType} ${matchValue}, ${enumType}* ${matchPtr}`);

    const tagPtr = this.newRegister();
    this.emit(
      `  ${tagPtr} = getelementptr inbounds ${enumType}, ${enumType}* ${matchPtr}, i32 0, i32 0`,
    );
    const tag = this.newRegister();
    this.emit(`  ${tag} = load i32, i32* ${tagPtr}`);

    // Compare tag with variant index
    const result = this.newRegister();
    this.emit(`  ${result} = icmp eq i32 ${tag}, ${variant.index}`);

    return result;
  }

  protected resolveCanonicalType(type: AST.TypeNode): AST.TypeNode {
    const substituted = this.substituteType(type, this.currentTypeMap);
    if (substituted.kind !== "BasicType") return substituted;

    const alias = this.typeAliasMap.get(substituted.name);
    if (!alias) return substituted;
    const parameters = alias.genericParams ?? [];
    if (parameters.length !== substituted.genericArgs.length)
      return substituted;

    const bindings = new Map<string, AST.TypeNode>();
    parameters.forEach((parameter, index) => {
      bindings.set(parameter.name, substituted.genericArgs[index]!);
    });
    const target = this.resolveCanonicalType(
      this.substituteType(alias.type, bindings),
    );
    if (target.kind !== "BasicType") {
      return applyAliasValueModifiers(target, substituted);
    }
    return applyAliasValueModifiers(
      {
        ...target,
        pointerDepth: target.pointerDepth + substituted.pointerDepth,
        arrayDimensions: [
          ...substituted.arrayDimensions,
          ...target.arrayDimensions,
        ],
        isConst: substituted.isConst || target.isConst,
        aliasDeclaration: alias,
        aliasTarget: target,
        location: substituted.location,
      },
      substituted,
    );
  }

  protected getCanonicalPrimitiveName(name: string): string {
    return getPrimitiveType(name)?.canonicalName ?? name;
  }

  protected areTypesSemanticallyEqual(
    t1: AST.TypeNode,
    t2: AST.TypeNode,
  ): boolean {
    const ct1 = this.resolveCanonicalType(t1);
    const ct2 = this.resolveCanonicalType(t2);

    if (ct1.kind !== ct2.kind) return false;

    const dimensions1 =
      "arrayDimensions" in ct1 ? (ct1.arrayDimensions ?? []) : [];
    const dimensions2 =
      "arrayDimensions" in ct2 ? (ct2.arrayDimensions ?? []) : [];
    if (dimensions1.length !== dimensions2.length) return false;
    if (
      dimensions1.some((dimension, index) => dimension !== dimensions2[index])
    )
      return false;

    if (ct1.kind === "BasicType" && ct2.kind === "BasicType") {
      const name1 = this.getCanonicalPrimitiveName(ct1.name);
      const name2 = this.getCanonicalPrimitiveName(ct2.name);
      if (name1 !== name2) return false;
      if (ct1.pointerDepth !== ct2.pointerDepth) return false;
      if (ct1.genericArgs.length !== ct2.genericArgs.length) return false;
      for (let i = 0; i < ct1.genericArgs.length; i++) {
        if (
          !this.areTypesSemanticallyEqual(
            ct1.genericArgs[i]!,
            ct2.genericArgs[i]!,
          )
        )
          return false;
      }
      return true;
    }

    if (
      (ct1.kind === "FunctionType" && ct2.kind === "FunctionType") ||
      (ct1.kind === "LambdaType" && ct2.kind === "LambdaType")
    ) {
      if (!!ct1.isVariadic !== !!ct2.isVariadic) return false;
      if (!this.areTypesSemanticallyEqual(ct1.returnType, ct2.returnType))
        return false;
      if (ct1.paramTypes.length !== ct2.paramTypes.length) return false;
      for (let i = 0; i < ct1.paramTypes.length; i++) {
        if (
          !this.areTypesSemanticallyEqual(
            ct1.paramTypes[i]!,
            ct2.paramTypes[i]!,
          )
        )
          return false;
      }
      return true;
    }

    if (ct1.kind === "TupleType" && ct2.kind === "TupleType") {
      if (ct1.types.length !== ct2.types.length) return false;
      for (let i = 0; i < ct1.types.length; i++) {
        if (!this.areTypesSemanticallyEqual(ct1.types[i]!, ct2.types[i]!))
          return false;
      }
      return true;
    }

    return false;
  }

  protected generateRegularTypeMatch(
    matchValue: string,
    valueType: AST.TypeNode,
    targetType: AST.TypeNode,
    _expr: AST.TypeMatchExpr,
  ): string {
    // Check if valueType is Any or *Any
    const canonVal = this.resolveCanonicalType(valueType);
    let isAny = false;
    let isPtrAny = false;

    if (
      canonVal.kind === "BasicType" &&
      canonVal.name === "Any" &&
      canonVal.arrayDimensions.length === 0
    ) {
      if (canonVal.pointerDepth === 0) isAny = true;
      else if (canonVal.pointerDepth === 1) isPtrAny = true;
    }

    if (isAny || isPtrAny) {
      // Generate runtime check
      // 1. Get TypeInfo pointer from Any
      let typeInfoVal = "";
      if (isAny) {
        // Extract from struct
        // Any layout: { type_info, data } -> index 0
        const typeInfoReg = this.newRegister();
        this.emit(
          `  ${typeInfoReg} = extractvalue %struct.Any ${matchValue}, 0`,
        );
        typeInfoVal = typeInfoReg;
      } else {
        // Load from pointer
        // getelementptr %struct.Any, %struct.Any* %ptr, i32 0, i32 0
        const typeInfoPtr = this.newRegister();
        this.emit(
          `  ${typeInfoPtr} = getelementptr inbounds %struct.Any, %struct.Any* ${matchValue}, i32 0, i32 0`,
        );
        const typeInfoReg = this.newRegister();
        this.emit(
          `  ${typeInfoReg} = load %struct.TypeInfo*, %struct.TypeInfo** ${typeInfoPtr}`,
        );
        typeInfoVal = typeInfoReg;
      }

      // 2. Get target type Info Global
      const targetTypeInfo = this.getOrCreateTypeInfo(targetType);

      // 3. Compare pointers
      const result = this.newRegister();
      this.emit(
        `  ${result} = icmp eq %struct.TypeInfo* ${typeInfoVal}, ${targetTypeInfo}`,
      );
      return result;
    }

    // For regular type matching, compare the resolved LLVM types
    // Since generics are monomorphized, we know the concrete types at compile time.

    // Check semantic equality instead of LLVM type equality
    if (this.areTypesSemanticallyEqual(valueType, targetType)) {
      const result = this.newRegister();
      this.emit(`  ${result} = icmp eq i1 1, 1`);
      return result;
    }

    const value = this.resolveCanonicalType(valueType);
    const target = this.resolveCanonicalType(targetType);
    if (
      value.kind === "BasicType" &&
      target.kind === "BasicType" &&
      value.arrayDimensions.length === 0 &&
      target.arrayDimensions.length === 0
    ) {
      // The object behind a pointer, and a value copied from one, may be a
      // subtype of its declared struct: its own vtable tells.
      const isObject =
        value.pointerDepth === 0
          ? target.pointerDepth === 0
          : value.pointerDepth === 1 && target.pointerDepth <= 1;
      if (isObject && this.isSubtypeOf(target, value)) {
        const struct = this.structWithVTable(target);
        if (struct && this.structWithVTable(value)) {
          const structType = this.resolveType({ ...value, pointerDepth: 0 });
          let object = matchValue;
          if (value.pointerDepth === 0) {
            object = this.allocateStack(
              `is_temp_${this.labelCount++}`,
              structType,
            );
            this.emit(
              `  store ${structType} ${matchValue}, ${structType}* ${object}`,
            );
          }
          const data = this.newRegister();
          this.emit(`  ${data} = bitcast ${structType}* ${object} to i8*`);
          return this.emitExactStructCheck(data, struct);
        }
      }

      if (
        value.pointerDepth === target.pointerDepth &&
        this.isSubtypeOf(value, target)
      ) {
        const result = this.newRegister();
        this.emit(`  ${result} = icmp eq i1 1, 1`);
        return result;
      }
    }

    const result = this.newRegister();
    this.emit(`  ${result} = icmp eq i1 0, 1`);
    return result;
  }

  /**
   * Whether `child` is `parent` or reaches it through parent structs and
   * specs, with type arguments applied. Pointer depths are ignored.
   */
  private isSubtypeOf(
    child: AST.BasicTypeNode,
    parent: AST.BasicTypeNode,
  ): boolean {
    if (
      this.areTypesSemanticallyEqual(
        { ...child, pointerDepth: 0 },
        { ...parent, pointerDepth: 0 },
      )
    )
      return true;
    const declaration =
      this.structMap.get(child.name) ?? this.specMap.get(child.name);
    if (!declaration) return false;
    const bindings = new Map(
      declaration.genericParams.flatMap((param, index) => {
        const argument = child.genericArgs[index];
        return argument ? [[param.name, argument] as const] : [];
      }),
    );
    const parents =
      declaration.kind === "SpecDecl"
        ? declaration.extends
        : declaration.inheritanceList;
    return parents.some((entry) => {
      const type = this.resolveCanonicalType(
        this.substituteType(entry, bindings),
      );
      return type.kind === "BasicType" && this.isSubtypeOf(type, parent);
    });
  }

  /** The emitted struct a type or pointer names, if its objects have a vtable. */
  private structWithVTable(
    type: AST.TypeNode,
  ): { llvmType: string; vtable: string; size: number } | undefined {
    const canonical = this.resolveCanonicalType(type);
    if (
      canonical.kind !== "BasicType" ||
      canonical.pointerDepth > 1 ||
      canonical.arrayDimensions.length > 0 ||
      !this.structMap.has(canonical.name)
    )
      return undefined;
    // Resolving the type instantiates a generic struct.
    const llvmType = this.resolveType({ ...canonical, pointerDepth: 0 });
    const name = llvmType.replace(/^%struct\./, "");
    const vtable = this.vtableGlobalNames.get(name);
    if (!vtable) return undefined;
    const size = this.vtableLayouts.get(name)?.length ?? 0;
    return { llvmType, vtable, size };
  }

  /**
   * Whether the object at `data`, which starts with a vtable pointer, is
   * exactly `struct`. Null is no object.
   */
  private emitExactStructCheck(
    data: string,
    struct: { vtable: string; size: number },
  ): string {
    const entryLabel = this.newLabel("exact.entry");
    const nonNullLabel = this.newLabel("exact.nonnull");
    const doneLabel = this.newLabel("exact.done");
    this.emit(`  br label %${entryLabel}`);
    this.emit(`${entryLabel}:`);
    const isNull = this.newRegister();
    this.emit(`  ${isNull} = icmp eq i8* ${data}, null`);
    this.emit(`  br i1 ${isNull}, label %${doneLabel}, label %${nonNullLabel}`);
    this.emit(`${nonNullLabel}:`);
    const slot = this.newRegister();
    this.emit(`  ${slot} = bitcast i8* ${data} to i8**`);
    const actual = this.newRegister();
    this.emit(`  ${actual} = load i8*, i8** ${slot}`);
    const expected = this.newRegister();
    this.emit(
      `  ${expected} = bitcast [${struct.size} x i8*]* ${struct.vtable} to i8*`,
    );
    const same = this.newRegister();
    this.emit(`  ${same} = icmp eq i8* ${actual}, ${expected}`);
    this.emit(`  br label %${doneLabel}`);
    this.emit(`${doneLabel}:`);
    const matches = this.newRegister();
    this.emit(
      `  ${matches} = phi i1 [ false, %${entryLabel} ], [ ${same}, %${nonNullLabel} ]`,
    );
    return matches;
  }

  /**
   * For a `*Spec` source, whether the object it points at is exactly the
   * struct `destType` names. Returns the i1 result and the object's data
   * pointer, or undefined when the source is not a `*Spec` or the struct has
   * no vtable.
   */
  private emitSpecExactTypeCheck(
    source: AST.Expression,
    destType: AST.TypeNode,
  ): { matches: string; data: string; llvmType: string } | undefined {
    if (!this.isSpecPointerType(source.resolvedType)) return undefined;
    const struct = this.structWithVTable(destType);
    if (!struct) return undefined;
    const pair = this.generateExpression(source);
    const data = this.newRegister();
    this.emit(`  ${data} = extractvalue { i8*, i8* } ${pair}, 0`);
    return {
      matches: this.emitExactStructCheck(data, struct),
      data,
      llvmType: struct.llvmType,
    };
  }

  protected generateIs(expr: AST.IsExpr): string {
    const typeMatchExpr: AST.TypeMatchExpr = {
      kind: "TypeMatch",
      targetType: expr.type,
      value: expr.expression,
      location: expr.location,
    };
    return this.generateTypeMatch(typeMatchExpr);
  }

  /**
   * `pointer as *Struct` is a checked downcast: null unless the object is
   * exactly that struct. Conversions known to succeed, to the same type or to
   * a parent, are casts, as is a pointer to anything but a struct.
   */
  protected generateAs(expr: AST.AsExpr): string {
    const source = this.resolveCanonicalType(expr.expression.resolvedType!);
    const target = this.resolveCanonicalType(expr.type);

    let check = this.emitSpecExactTypeCheck(expr.expression, target);
    if (
      !check &&
      source.kind === "BasicType" &&
      source.pointerDepth === 1 &&
      source.arrayDimensions.length === 0 &&
      this.structMap.has(source.name) &&
      target.kind === "BasicType" &&
      target.pointerDepth === 1 &&
      !this.isSubtypeOf(source, target)
    ) {
      const struct = this.structWithVTable(target);
      if (struct) {
        const value = this.generateExpression(expr.expression);
        // An object without a vtable has nothing to check, and is not one of
        // the target's.
        if (!this.structWithVTable(source)) return "null";
        const data = this.newRegister();
        this.emit(
          `  ${data} = bitcast ${this.resolveType(source)} ${value} to i8*`,
        );
        check = {
          matches: this.emitExactStructCheck(data, struct),
          data,
          llvmType: struct.llvmType,
        };
      }
    }
    if (check) {
      const pointerType = `${check.llvmType}*`;
      const typed = this.newRegister();
      this.emit(`  ${typed} = bitcast i8* ${check.data} to ${pointerType}`);
      const result = this.newRegister();
      this.emit(
        `  ${result} = select i1 ${check.matches}, ${pointerType} ${typed}, ${pointerType} null`,
      );
      return result;
    }

    // Default: just do a regular cast
    const castExpr: AST.CastExpr = {
      kind: "Cast",
      expression: expr.expression,
      targetType: expr.type,
      resolvedType: expr.resolvedType ?? expr.type,
      location: expr.location,
    };
    return this.generateCast(castExpr);
  }
}
