/**
 * Random programs over struct inheritance, with an exact output oracle.
 *
 * A forest of structs, up to four levels deep, adds `int` and `long` fields
 * at each level and declares, overrides and inherits instance methods. A
 * method body may change a field, read an inherited one, call another method
 * through `this` (dispatched on the object's dynamic type, R-STRUCT-7) and
 * call an ancestor's implementation by name (`Parent.m(this, a)`). Programs
 * call methods on values, through pointers of every ancestor type, through
 * helper functions, arrays of parent pointers, bound methods taken from a
 * parent pointer or a value, and lambdas capturing a pointer or a copy; copy a child into a parent value (slicing, R-CONV-7) and
 * call on the copy; build values with literals that omit inherited fields
 * (zero-initialized, R-STRUCT-3) and with static methods inherited from a
 * parent; test and convert dynamic types with `is` and `as` (R-EXPR-12);
 * and compare `sizeof` and `offsetof` with the C layout behind the hidden
 * vtable pointer (R-STRUCT-4, R-STRUCT-5). Some structs are generic over
 * `T`, with fields of type `T`, and are always used with one type argument;
 * inside their bodies they name themselves, and ancestors with the same
 * argument, through `T`. The model dispatches every call the same way.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

interface Field {
  readonly name: string;
  readonly type: "int" | "long";
  /** Declared as the struct's type parameter `T`. */
  readonly generic?: boolean;
}

/** What a method implementation does, in order. */
interface Body {
  readonly mutate?: { readonly field: Field; readonly delta: bigint };
  /** Absent when the body sees only fields of an opaque type `T`. */
  readonly read?: Field;
  readonly mul: bigint;
  readonly add: bigint;
  readonly callOther?: { readonly method: number; readonly delta: bigint };
  /** The ancestor whose implementation is called, and the name used. */
  readonly superCall?: { readonly owner: number; readonly named: number };
}

interface Cls {
  readonly index: number;
  readonly name: string;
  readonly parent?: number;
  readonly fields: readonly Field[];
  readonly impls: Map<number, Body>;
  /** The one type argument a generic struct `C<i><T>` is used with. */
  readonly generic?: "int" | "long";
  /** A static `make(v: int)` returning this struct. */
  make?: { readonly add: bigint };
}

interface Obj {
  cls: number;
  readonly fields: Map<string, bigint>;
}

const wrap32 = (v: bigint) => BigInt.asIntN(32, v);
const wrapField = (field: Field, v: bigint) =>
  field.type === "int" ? BigInt.asIntN(32, v) : BigInt.asIntN(64, v);

export function generateInheritanceProgram(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean } = {},
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  const lit = (v: bigint) => (v < 0n ? `(${v})` : `${v}`);

  const METHODS = 4;
  // Each method takes `this` one way in every struct, since an override
  // keeps the receiver mode of the method it replaces (R-STRUCT-4). A
  // value receiver works on a copy sliced to the implementing struct.
  const byValue = Array.from({ length: METHODS }, () => chance(0.3));
  const classes: Cls[] = [];
  let fieldCounter = 0;

  const ancestors = (index: number): number[] => {
    const out: number[] = [];
    for (let c: number | undefined = index; c !== undefined;) {
      out.push(c);
      c = classes[c]!.parent;
    }
    return out;
  };
  const allFields = (index: number): Field[] =>
    ancestors(index)
      .reverse()
      .flatMap((c) => classes[c]!.fields);
  /** The implementation a call on `index` reaches, and where it is. */
  const implOf = (index: number, method: number): number | undefined =>
    ancestors(index).find((c) => classes[c]!.impls.has(method));
  const descendants = (index: number): number[] =>
    classes
      .filter((c) => ancestors(c.index).includes(index))
      .map((c) => c.index);

  // The hierarchy: a struct's parent is an earlier struct, at most four
  // levels deep.
  const count = int(3, 6);
  for (let i = 0; i < count; i++) {
    const candidates = classes.filter((c) => ancestors(c.index).length < 4);
    const parent =
      i > 0 && candidates.length > 0 && chance(0.75)
        ? pick(candidates).index
        : undefined;
    const generic = chance(0.3)
      ? chance(0.6)
        ? ("int" as const)
        : ("long" as const)
      : undefined;
    const fields = Array.from(
      { length: int(parent === undefined ? 1 : 0, 2) },
      () => {
        const type = chance(0.7) ? ("int" as const) : ("long" as const);
        return {
          name: `f${fieldCounter++}`,
          type,
          generic: type === generic && chance(0.7),
        };
      },
    );
    const cls: Cls = {
      index: i,
      name: `C${i}`,
      parent,
      fields,
      impls: new Map(),
      generic,
    };
    classes.push(cls);
    // Inside a generic body, `T` fields of this struct and of ancestors
    // named through `T` have an opaque type and support no arithmetic.
    const visible = allFields(i).filter(
      (field) =>
        !(
          field.generic &&
          generic !== undefined &&
          classes.find((c) => c.fields.includes(field))!.generic === generic
        ),
    );
    // A root declares at least one method; others override or add some.
    const methods = Array.from({ length: METHODS }, (_, m) => m).filter(() =>
      chance(parent === undefined ? 0.6 : 0.45),
    );
    if (parent === undefined && methods.length === 0) methods.push(0);
    for (const m of methods) {
      const callable = Array.from({ length: m }, (_, j) => j).filter(
        (j) =>
          j < m && (cls.impls.has(j) || implOf(parent ?? i, j) !== undefined),
      );
      const inherited = parent === undefined ? undefined : implOf(parent, m);
      const body: Body = {
        mutate:
          visible.length > 0 && chance(0.4)
            ? { field: pick(visible), delta: BigInt(int(-5, 9)) }
            : undefined,
        read: visible.length > 0 ? pick(visible) : undefined,
        mul: BigInt(int(-4, 6)),
        add: BigInt(int(-50, 50)),
        callOther:
          callable.length > 0 && chance(0.45)
            ? { method: pick(callable), delta: BigInt(int(-3, 3)) }
            : undefined,
        superCall:
          inherited !== undefined && chance(0.5)
            ? {
                owner: inherited,
                // Named by its owner, or by the direct parent inheriting it.
                named: chance(0.7) ? inherited : parent!,
              }
            : undefined,
      };
      cls.impls.set(m, body);
    }
    // `make(v)` sets the struct's own fields from `v`.
    // Not for `T` fields, which `v` cannot initialize in a generic body.
    if (
      fields.length > 0 &&
      !fields.some((field) => field.generic) &&
      chance(0.4)
    ) {
      cls.make = { add: BigInt(int(-20, 20)) };
    }
  }

  /** Runs `method` on `obj` starting from the implementation in `owner`. */
  const run = (
    target: Obj,
    owner: number,
    method: number,
    a: bigint,
  ): bigint => {
    // A value receiver gets a copy of the owner's part; calls on it use the
    // owner's implementations and its changes are lost on return.
    const obj: Obj = byValue[method]
      ? { cls: owner, fields: new Map(target.fields) }
      : target;
    const body = classes[owner]!.impls.get(method)!;
    if (body.mutate) {
      const { field, delta } = body.mutate;
      obj.fields.set(
        field.name,
        wrapField(field, obj.fields.get(field.name)! + delta),
      );
    }
    let r = wrap32(
      wrap32(
        wrap32(a * body.mul) +
          (body.read ? wrap32(obj.fields.get(body.read.name)!) : 0n),
      ) + body.add,
    );
    if (body.callOther) {
      const next = implOf(obj.cls, body.callOther.method)!;
      r = wrap32(
        r +
          run(
            obj,
            next,
            body.callOther.method,
            wrap32(a + body.callOther.delta),
          ),
      );
    }
    if (body.superCall) {
      r = wrap32(r + run(obj, body.superCall.owner, method, a));
    }
    return r;
  };
  /** A virtual call: the implementation of the object's dynamic type. */
  const call = (obj: Obj, method: number, a: bigint) =>
    run(obj, implOf(obj.cls, method)!, method, a);

  /**
   * How struct `c` is written: in `main` with its type argument, and inside
   * the body of struct `inside` through `T` when it is that struct or an
   * ancestor reached through generic structs that all pass `T` on.
   */
  const ref = (c: number, inside?: number): string => {
    const cls = classes[c]!;
    if (!cls.generic) return cls.name;
    // `T` reaches an ancestor only when every struct from `inside` up to
    // it is generic with the same argument and so passes `T` on.
    const chain = inside === undefined ? [] : ancestors(inside);
    const at = chain.indexOf(c);
    const throughT =
      at >= 0 &&
      chain.slice(0, at + 1).every((x) => classes[x]!.generic === cls.generic);
    return `${cls.name}<${throughT ? "T" : cls.generic}>`;
  };

  const declarations: string[] = classes.map((cls) => {
    const self = ref(cls.index, cls.index);
    const members: string[] = cls.fields.map(
      (field) => `    ${field.name}: ${field.generic ? "T" : field.type},`,
    );
    for (const [m, body] of cls.impls) {
      const lines: string[] = [];
      if (body.mutate) {
        lines.push(
          `this.${body.mutate.field.name} += ${lit(body.mutate.delta)};`,
        );
      }
      const read = !body.read
        ? ""
        : body.read.type === "int"
          ? ` + this.${body.read.name}`
          : ` + cast<int>(this.${body.read.name})`;
      lines.push(
        `local r: int = a * ${lit(body.mul)}${read} + ${lit(body.add)};`,
      );
      if (body.callOther) {
        lines.push(
          `r += this.m${body.callOther.method}(a + ${lit(body.callOther.delta)});`,
        );
      }
      if (body.superCall) {
        lines.push(
          `r += ${ref(body.superCall.named, cls.index)}.m${m}(this, a);`,
        );
      }
      lines.push("return r;");
      members.push(
        `    frame m${m}(this: ${byValue[m] ? "" : "*"}${self}, a: int) ret int {\n${lines
          .map((line) => `        ${line}\n`)
          .join("")}    }`,
      );
    }
    if (cls.make) {
      const init = cls.fields
        .map((field) =>
          field.type === "int"
            ? `${field.name}: v + ${lit(cls.make!.add)}`
            : `${field.name}: cast<long>(v) * 3`,
        )
        .join(", ");
      members.push(
        `    frame make(v: int) ret ${self} {\n        return ${self} { ${init} };\n    }`,
      );
    }
    const header =
      cls.parent === undefined ? "" : ` : ${ref(cls.parent, cls.index)}`;
    return `struct ${cls.name}${cls.generic ? "<T>" : ""}${header} {\n${members.join("\n")}\n}`;
  });

  const statements: string[] = [];
  const output: string[] = [];
  let counter = 0;

  interface Value {
    readonly name: string;
    readonly cls: number;
    readonly obj: Obj;
  }
  interface Pointer {
    readonly name: string;
    /** The static type. */
    readonly cls: number;
    readonly obj: Obj;
  }
  const values: Value[] = [];
  const pointers: Pointer[] = [];
  /** Bound methods: each calls `m` on the object it was taken from. */
  const bounds: {
    readonly name: string;
    readonly obj: Obj;
    readonly m: number;
  }[] = [];

  const methodsOf = (index: number) =>
    Array.from({ length: METHODS }, (_, m) => m).filter(
      (m) => implOf(index, m) !== undefined,
    );

  const makeValue = (cls: number) => {
    const fields = new Map<string, bigint>();
    const parts: string[] = [];
    for (const field of allFields(cls)) {
      const own = classes[cls]!.fields.includes(field);
      // Inherited fields may be omitted and are then zero.
      if (!own && chance(0.4)) {
        fields.set(field.name, 0n);
        continue;
      }
      const v =
        BigInt(int(-100, 100)) * (field.type === "long" ? 100000007n : 1n);
      fields.set(field.name, v);
      parts.push(
        `${field.name}: ${field.type === "long" ? `cast<long>(${lit(v)})` : lit(v)}`,
      );
    }
    const name = `o${counter++}`;
    statements.push(
      `local ${name}: ${ref(cls)} = ${ref(cls)} { ${parts.join(", ")} };`,
    );
    values.push({ name, cls, obj: { cls, fields } });
  };

  const show = (text: string, v: bigint) => {
    statements.push(`printf("%d\\n", ${text});`);
    output.push(`${v}`);
  };

  // Helpers calling through a parent pointer.
  const helpers = new Map<string, string>();
  const helper = (cls: number, method: number): string => {
    const key = `${cls}:${method}`;
    if (!helpers.has(key)) {
      const name = `via${helpers.size}`;
      helpers.set(key, name);
      declarations.push(
        `frame ${name}(p: *${ref(cls)}, a: int) ret int {\n    return p.m${method}(a);\n}`,
      );
    }
    return helpers.get(key)!;
  };

  /** The C layout size behind a vtable pointer of `ptrSize` bytes. */
  const sizeFor = (cls: number, ptrSize: bigint): bigint => {
    let offset = ptrSize;
    let alignment = ptrSize;
    for (const field of allFields(cls)) {
      const size = field.type === "int" ? 4n : 8n;
      offset = ((offset + size - 1n) / size) * size + size;
      if (size > alignment) alignment = size;
    }
    return ((offset + alignment - 1n) / alignment) * alignment;
  };
  /** The offset of `name` in `cls` behind a vtable pointer of `ptrSize`. */
  const offsetFor = (cls: number, name: string, ptrSize: bigint): bigint => {
    let offset = ptrSize;
    for (const field of allFields(cls)) {
      const size = field.type === "int" ? 4n : 8n;
      offset = ((offset + size - 1n) / size) * size;
      if (field.name === name) return offset;
      offset += size;
    }
    throw new Error(`no field ${name}`);
  };
  /** Checks `sizeof` for 64-bit and 32-bit targets alike: prints 1. */
  const showSize = (text: string, cls: number) => {
    statements.push(
      `printf("%d\\n", cast<int>(sizeof(${text})) == (__TARGET_POINTER_BITS__ == 64 ? ${sizeFor(cls, 8n)} : ${sizeFor(cls, 4n)}) ? 1 : 0);`,
    );
    output.push("1");
  };

  for (let i = 0; i < Math.min(classes.length, 3); i++) makeValue(i);

  const steps = int(10, 24);
  for (let step = 0; step < steps; step++) {
    const roll = int(0, 19);
    const value = pick(values);
    if (roll <= 1) {
      makeValue(pick(classes).index);
    } else if (roll <= 3) {
      // A call on a value uses its static type, which is its dynamic type.
      const methods = methodsOf(value.cls);
      if (methods.length === 0) continue;
      const m = pick(methods);
      const a = BigInt(int(-20, 20));
      show(`${value.name}.m${m}(${lit(a)})`, call(value.obj, m, a));
    } else if (roll <= 6) {
      // A pointer of an ancestor type dispatches to the dynamic type.
      const target = pick(ancestors(value.cls));
      const name = `q${counter++}`;
      statements.push(`local ${name}: *${ref(target)} = &${value.name};`);
      pointers.push({ name, cls: target, obj: value.obj });
      const methods = methodsOf(target);
      if (methods.length > 0) {
        const m = pick(methods);
        const a = BigInt(int(-20, 20));
        show(`${name}.m${m}(${lit(a)})`, call(value.obj, m, a));
      }
    } else if (roll === 7 && pointers.length > 0) {
      // Through a helper taking a parent pointer.
      const pointer = pick(pointers);
      const target = pick(ancestors(pointer.cls));
      const methods = methodsOf(target);
      if (methods.length === 0) continue;
      const m = pick(methods);
      const a = BigInt(int(-20, 20));
      show(
        `${helper(target, m)}(${pointer.name}, ${lit(a)})`,
        call(pointer.obj, m, a),
      );
    } else if (roll === 8) {
      // Slicing: a parent value copies the parent part, and calls on it use
      // the parent's implementations.
      const chain = ancestors(value.cls).slice(1);
      if (chain.length === 0) continue;
      const target = pick(chain);
      const name = `s${counter++}`;
      statements.push(`local ${name}: ${ref(target)} = ${value.name};`);
      const fields = new Map<string, bigint>();
      for (const field of allFields(target)) {
        fields.set(field.name, value.obj.fields.get(field.name)!);
      }
      values.push({ name, cls: target, obj: { cls: target, fields } });
    } else if (roll === 9 && chance(0.35)) {
      // A lambda capturing a pointer calls through it: the call dispatches
      // on the object's dynamic type and changes it. One capturing a value
      // holds a copy made now (R-LAMBDA-2) and calls value-receiver methods
      // on it, which do not depend on how writes to captures behave.
      const byPointer = pointers.length > 0 && chance(0.6);
      const source: Pointer | Value = byPointer ? pick(pointers) : value;
      const methods = methodsOf(source.cls).filter(
        (m) => byPointer || byValue[m],
      );
      if (methods.length === 0) continue;
      const m = pick(methods);
      const name = `l${counter++}`;
      statements.push(
        `local ${name}: Lambda<int>(int) = |a: int| ret int { return ${source.name}.m${m}(a); };`,
      );
      const obj: Obj = byPointer
        ? source.obj
        : { cls: source.obj.cls, fields: new Map(source.obj.fields) };
      bounds.push({ name, obj, m });
      if (chance(0.5)) {
        const a = BigInt(int(-20, 20));
        show(`${name}(${lit(a)})`, call(obj, m, a));
      }
    } else if (roll === 9) {
      // A bound method taken through a parent pointer keeps the override;
      // one taken from a value uses its type. Both borrow the object, so
      // later calls see its changes.
      const source: Pointer | Value =
        pointers.length > 0 && chance(0.6) ? pick(pointers) : value;
      const methods = methodsOf(source.cls);
      if (methods.length === 0) continue;
      const m = pick(methods);
      const name = `b${counter++}`;
      statements.push(
        `local ${name}: Lambda<int>(int) = ${source.name}.m${m};`,
      );
      bounds.push({ name, obj: source.obj, m });
      for (let k = 0, n = int(0, 2); k < n; k++) {
        const a = BigInt(int(-20, 20));
        show(`${name}(${lit(a)})`, call(source.obj, m, a));
      }
    } else if (roll === 10 && pointers.length > 0) {
      // `is` tests the exact dynamic type, except for the static type and
      // its ancestors, which always pass.
      const pointer = pick(pointers);
      const targets = [...ancestors(pointer.cls), ...descendants(pointer.cls)];
      const target = pick(targets);
      const passes =
        ancestors(pointer.cls).includes(target) || pointer.obj.cls === target;
      statements.push(
        `printf("%d\\n", (${pointer.name} is *${ref(target)}) ? 1 : 0);`,
      );
      output.push(passes ? "1" : "0");
    } else if (roll === 11 && pointers.length > 0) {
      // `as` gives the pointer when `is` holds, and null otherwise.
      const pointer = pick(pointers);
      const below = descendants(pointer.cls);
      const target = pick(below);
      const passes = pointer.obj.cls === target || target === pointer.cls;
      const name = `d${counter++}`;
      statements.push(
        `local ${name}: *${ref(target)} = ${pointer.name} as *${ref(target)};`,
      );
      statements.push(`printf("%d\\n", ${name} == nullptr ? 1 : 0);`);
      output.push(passes ? "0" : "1");
      if (passes) pointers.push({ name, cls: target, obj: pointer.obj });
    } else if (roll === 12) {
      // A static method, possibly inherited: it builds its owner's type.
      const owners = classes.filter((c) => c.make);
      if (owners.length === 0) continue;
      const owner = pick(owners);
      const via = pick(
        descendants(owner.index).filter(
          (c) => ancestors(c).find((x) => classes[x]!.make) === owner.index,
        ),
      );
      const v = BigInt(int(-50, 50));
      const fields = new Map<string, bigint>();
      for (const field of allFields(owner.index)) {
        fields.set(
          field.name,
          owner.fields.includes(field)
            ? field.type === "int"
              ? wrap32(v + owner.make!.add)
              : v * 3n
            : 0n,
        );
      }
      const name = `o${counter++}`;
      statements.push(
        `local ${name}: ${ref(owner.index)} = ${ref(via)}.make(${lit(v)});`,
      );
      values.push({
        name,
        cls: owner.index,
        obj: { cls: owner.index, fields },
      });
    } else if (roll === 13) {
      const fields = allFields(value.cls);
      if (fields.length > 0 && chance(0.5)) {
        // `offsetof` names the declaring struct; a descendant keeps the
        // offset, so it is computed in the value's layout.
        const field = pick(fields);
        const owner = ref(classes.find((c) => c.fields.includes(field))!.index);
        statements.push(
          `printf("%d\\n", cast<int>(offsetof(${owner}, ${field.name})) == (__TARGET_POINTER_BITS__ == 64 ? ${offsetFor(value.cls, field.name, 8n)} : ${offsetFor(value.cls, field.name, 4n)}) ? 1 : 0);`,
        );
        output.push("1");
      } else {
        showSize(ref(value.cls), value.cls);
      }
    } else if (roll === 14 && pointers.length > 0) {
      // A field written through a pointer of an ancestor type.
      const pointer = pick(pointers);
      const fields = allFields(pointer.cls);
      if (fields.length === 0) continue;
      const field = pick(fields);
      const v = BigInt(int(-500, 500));
      statements.push(
        `${pointer.name}.${field.name} = ${field.type === "long" ? `cast<long>(${lit(v)})` : lit(v)};`,
      );
      pointer.obj.fields.set(field.name, v);
    } else if (roll === 15) {
      // An array of root pointers, called in a loop.
      const root = ancestors(value.cls).at(-1)!;
      const members = values.filter((v) => ancestors(v.cls).includes(root));
      const chosen = Array.from({ length: int(1, 3) }, () => pick(members));
      const methods = methodsOf(root);
      if (methods.length === 0) continue;
      const m = pick(methods);
      const name = `arr${counter++}`;
      statements.push(
        `local ${name}: *${ref(root)}[${chosen.length}] = [${chosen.map((v) => `&${v.name}`).join(", ")}];`,
      );
      const index = `i${counter++}`;
      statements.push(
        `loop (local ${index}: int = 0; ${index} < ${chosen.length}; ${index} += 1) { printf("%d\\n", ${name}[${index}].m${m}(${index})); }`,
      );
      chosen.forEach((v, k) => output.push(`${call(v.obj, m, BigInt(k))}`));
    } else if (bounds.length > 0 && chance(0.3)) {
      // A bound method made earlier, after the object may have changed.
      const bound = pick(bounds);
      const a = BigInt(int(-20, 20));
      show(`${bound.name}(${lit(a)})`, call(bound.obj, bound.m, a));
    } else {
      // Read a field of a value.
      const fields = allFields(value.cls);
      if (fields.length === 0) continue;
      const field = pick(fields);
      const v = value.obj.fields.get(field.name)!;
      show(
        field.type === "int"
          ? `${value.name}.${field.name}`
          : `cast<int>(${value.name}.${field.name} % 1000000)`,
        field.type === "int" ? v : v % 1000000n,
      );
    }
  }

  // The final state of every value; this also uses every local.
  for (const value of values) {
    for (const field of allFields(value.cls)) {
      const v = value.obj.fields.get(field.name)!;
      statements.push(
        field.type === "int"
          ? `printf("%d\\n", ${value.name}.${field.name});`
          : `printf("%ld\\n", ${value.name}.${field.name});`,
      );
      output.push(`${v}`);
    }
    if (allFields(value.cls).length === 0) {
      showSize(value.name, value.cls);
    }
  }
  // Every bound method is used at least once.
  for (const bound of bounds) {
    const a = BigInt(int(-20, 20));
    show(`${bound.name}(${lit(a)})`, call(bound.obj, bound.m, a));
  }
  for (const pointer of pointers) {
    statements.push(`printf("%d\\n", ${pointer.name} == nullptr ? 1 : 0);`);
    output.push("0");
  }

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    "extern printf(fmt: string, ...);",
  ];
  const texts = [
    ...declarations,
    `frame main() ret int {\n${statements.map((line) => `    ${line}\n`).join("")}    return 0;\n}`,
  ];
  const expectations = output.map((line) => `${EXPECT_MARKER}${line}`);
  return {
    source: options.modules
      ? splitIntoModules(texts, expectations.join("\n"), rng, header)
      : `${[...header, ...texts, ...expectations].join("\n")}\n`,
    expectedStdout: output.map((line) => `${line}\n`).join(""),
  };
}
