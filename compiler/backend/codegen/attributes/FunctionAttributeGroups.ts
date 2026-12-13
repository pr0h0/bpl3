import * as AST from "../../../common/AST";

const FRAME_POINTER_ATTRIBUTE = `"frame-pointer"="all"`;

/**
 * LLVM may rewrite code into calls to other C functions: `printf("x\\n")` to
 * `puts`, or a chain of comparisons to `memcmp`. The wasm runtime has only some
 * of them, and takes 64-bit sizes where C on wasm32 takes 32 bits, so such a
 * call does not link or traps.
 */
const NO_BUILTINS_ATTRIBUTE = `"no-builtins"`;

const LLVM_FUNCTION_ATTRIBUTE_MAP = new Map([
  ["inline", "inlinehint"],
  ["always_inline", "alwaysinline"],
  ["noinline", "noinline"],
  ["cold", "cold"],
  ["hot", "hot"],
  ["noreturn", "noreturn"],
  ["nounwind", "nounwind"],
  ["optnone", "optnone"],
  ["optsize", "optsize"],
  ["minsize", "minsize"],
]);

interface FunctionAttributeGroupOptions {
  preserveFramePointer?: boolean;
  /**
   * The `target-features` of every function on WebAssembly. try/catch lowers
   * to exception-handling instructions, and LLVM 23 requires that feature on
   * each function that uses setjmp/longjmp; the attribute replaces the clang
   * command-line features, so it also lists those (see WasmTargetFeatures).
   */
  wasmTargetFeatures?: readonly string[];
}

export class FunctionAttributeGroups {
  private groupIds: Map<string, number> = new Map();
  private groups: Map<number, string[]> = new Map();
  private preserveFramePointer: boolean;
  private wasmTargetFeatures: readonly string[];
  private defaultGroupId: number | undefined;

  constructor(options: FunctionAttributeGroupOptions = {}) {
    this.preserveFramePointer = options.preserveFramePointer ?? true;
    this.wasmTargetFeatures = options.wasmTargetFeatures ?? [];
    this.reset();
  }

  reset(): void {
    this.groupIds.clear();
    this.groups.clear();
    this.defaultGroupId = undefined;
    const defaults = this.getDefaultAttributes();
    if (defaults.length > 0) {
      this.defaultGroupId = this.register(defaults);
    }
  }

  /** The attributes of a function the compiler writes itself, as ` #0`. */
  defaultReference(): string {
    return this.defaultGroupId === undefined ? "" : ` #${this.defaultGroupId}`;
  }

  getFunctionGroupId(decl: AST.FunctionDecl): number | undefined {
    if (!decl.attributes || decl.attributes?.length === 0) {
      return this.defaultGroupId;
    }

    const attrs = this.getLlvmFunctionAttributes(decl);
    if (attrs.length === 0) return undefined;
    return this.register(attrs);
  }

  render(): string {
    return Array.from(this.groups.entries())
      .sort(([a], [b]) => a - b)
      .map(([id, attrs]) => `attributes #${id} = { ${attrs.join(" ")} }`)
      .join("\n");
  }

  private register(attrs: string[]): number {
    const key = attrs.join("\0");
    const existing = this.groupIds.get(key);
    if (existing !== undefined) return existing;

    const id = this.groupIds.size;
    this.groupIds.set(key, id);
    this.groups.set(id, attrs);
    return id;
  }

  private getLlvmFunctionAttributes(decl: AST.FunctionDecl): string[] {
    const attrs = Array.from(
      new Set(
        (decl.attributes ?? [])
          .map((attr) => LLVM_FUNCTION_ATTRIBUTE_MAP.get(attr.name))
          .filter((attr): attr is string => !!attr)
          // LLVM rejects `optnone` without `noinline`; a function that is
          // not optimized is not inlined either (BUG-935).
          .flatMap((attr) =>
            attr === "optnone" ? [attr, "noinline"] : [attr],
          ),
      ),
    ).sort();

    return [...attrs, ...this.getDefaultAttributes()];
  }

  private getDefaultAttributes(): string[] {
    return [
      ...(this.preserveFramePointer ? [FRAME_POINTER_ATTRIBUTE] : []),
      ...(this.wasmTargetFeatures.length > 0
        ? [
            `"target-features"="${this.wasmTargetFeatures.join(",")}"`,
            NO_BUILTINS_ATTRIBUTE,
          ]
        : []),
    ];
  }
}
