/**
 * Random programs around tuples, with an exact output oracle.
 *
 * Tuples of two or three elements nest up to two levels and hold integers of
 * three widths, `bool`, `double`, strings, a struct and a fixed array. They
 * are made from literals, copies, ternaries and function results, stored in
 * locals, struct fields and arrays, and named directly or through type
 * aliases. Statements read and assign elements and whole sub-tuples through
 * paths such as `t3.1.0`, `h2.t.0.x` and `a1[1].2[0]`, destructure tuples
 * with nested patterns and `_`, swap elements with tuple assignment
 * (R-DECL-5, R-DECL-6), and pass tuples by value to functions that change
 * their copy before returning elements in a new order. Lambdas capture a
 * tuple, or the struct or array holding it, by value when they are made
 * (R-LAMBDA-2) and return it later, after the original changed. A tuple is a value,
 * so the model copies it on every assignment, argument and return; a lost
 * copy, misplaced element or wrong layout changes the output.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

type LeafKind =
  "int" | "long" | "u8" | "bool" | "double" | "str" | "pt" | "arr";
const LEAVES: readonly LeafKind[] = [
  "int",
  "long",
  "u8",
  "bool",
  "double",
  "str",
  "pt",
  "arr",
];

type Ty =
  | { readonly k: "leaf"; readonly leaf: LeafKind }
  | { readonly k: "tuple"; readonly elems: readonly Ty[] };

type Value =
  bigint | boolean | number | string | { x: bigint; y: bigint } | Value[];

const STRINGS = ["ab", "Zed", "", "x y", "tuple", "@7"];

/** A path step: tuple element, struct field or array index. */
type Step =
  | { readonly k: "elem"; readonly i: number }
  | { readonly k: "field"; readonly name: "x" | "y" }
  | { readonly k: "index"; readonly i: number };

const stepText = (step: Step) =>
  step.k === "elem"
    ? `.${step.i}`
    : step.k === "field"
      ? `.${step.name}`
      : `[${step.i}]`;

const sameType = (a: Ty, b: Ty): boolean =>
  a.k === "leaf"
    ? b.k === "leaf" && a.leaf === b.leaf
    : b.k === "tuple" &&
      a.elems.length === b.elems.length &&
      a.elems.every((elem, i) => sameType(elem, b.elems[i]!));

const clone = (value: Value): Value =>
  Array.isArray(value)
    ? value.map(clone)
    : typeof value === "object"
      ? { ...value }
      : value;

/** A place: a root variable and the value it holds. */
interface Root {
  readonly text: string;
  readonly ty: Ty;
  value: Value;
}

export function generateTupleProgram(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean } = {},
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;

  const declarations: string[] = ["struct Pt {\n    x: int,\n    y: int,\n}"];
  const statements: string[] = [];
  const output: string[] = [];
  const roots: Root[] = [];
  let counter = 0;

  const aliases: { readonly name: string; readonly ty: Ty }[] = [];

  const leafText = (leaf: LeafKind): string =>
    ({
      int: "int",
      long: "long",
      u8: "u8",
      bool: "bool",
      double: "double",
      str: "string",
      pt: "Pt",
      arr: "int[2]",
    })[leaf];

  /** The type's spelling, sometimes through an alias of it. */
  const typeText = (ty: Ty, allowAlias = true): string => {
    if (ty.k === "leaf") return leafText(ty.leaf);
    if (allowAlias && chance(0.4)) {
      const alias = aliases.find((a) => sameType(a.ty, ty));
      if (alias) return alias.name;
    }
    return `(${ty.elems.map((elem) => typeText(elem, allowAlias)).join(", ")})`;
  };

  const randomType = (depth: number): Ty => {
    const size = int(2, 3);
    return {
      k: "tuple",
      elems: Array.from({ length: size }, () =>
        depth > 0 && chance(0.3)
          ? randomType(depth - 1)
          : { k: "leaf", leaf: pick(LEAVES) },
      ),
    };
  };

  /** Every path below `ty`, with the type it reaches. */
  const paths = (ty: Ty, prefix: Step[] = []): [Step[], Ty][] => {
    const out: [Step[], Ty][] = [[prefix, ty]];
    if (ty.k === "tuple") {
      ty.elems.forEach((elem, i) =>
        out.push(...paths(elem, [...prefix, { k: "elem", i }])),
      );
    }
    return out;
  };

  const getAt = (value: Value, path: readonly Step[]): Value => {
    let current = value;
    for (const step of path) {
      if (step.k === "field") {
        current = (current as { x: bigint; y: bigint })[step.name];
      } else {
        current = (current as Value[])[step.i]!;
      }
    }
    return current;
  };

  const setAt = (value: Value, path: readonly Step[], next: Value): Value => {
    if (path.length === 0) return next;
    const [step, ...rest] = path;
    if (step!.k === "field") {
      const point = value as { x: bigint; y: bigint };
      point[step!.name] = setAt(point[step!.name], rest, next) as bigint;
    } else {
      const list = value as Value[];
      list[step!.i] = setAt(list[step!.i]!, rest, next);
    }
    return value;
  };

  /** A leaf of the kind, as text and value: a literal or a read. */
  const leafExpr = (leaf: LeafKind): { text: string; value: Value } => {
    const reads = roots.flatMap((root) =>
      paths(root.ty)
        .filter(([, ty]) => ty.k === "leaf" && ty.leaf === leaf)
        .map(([path]) => ({
          text: `${root.text}${path.map(stepText).join("")}`,
          value: clone(getAt(root.value, path)),
        })),
    );
    if (reads.length > 0 && chance(0.3)) return pick(reads);
    switch (leaf) {
      case "int": {
        const v = BigInt(int(-1000, 1000));
        return { text: `${v}`, value: v };
      }
      case "long": {
        const v = BigInt(int(-1000, 1000)) * 1000003n;
        return { text: `cast<long>(${v})`, value: v };
      }
      case "u8": {
        const v = BigInt(int(0, 255));
        return { text: `cast<u8>(${v})`, value: v };
      }
      case "bool": {
        const v = chance(0.5);
        return { text: `${v}`, value: v };
      }
      case "double": {
        const v = int(-800, 800) / 8;
        const text = Number.isInteger(v) ? `${v}.0` : `${v}`;
        return { text: v < 0 ? `(${text})` : text, value: v };
      }
      case "str": {
        const v = pick(STRINGS);
        return { text: JSON.stringify(v), value: v };
      }
      case "pt": {
        const x = BigInt(int(-50, 50));
        const y = BigInt(int(-50, 50));
        return { text: `Pt { x: ${x}, y: ${y} }`, value: { x, y } };
      }
      case "arr": {
        const a = BigInt(int(-50, 50));
        const b = BigInt(int(-50, 50));
        return { text: `[${a}, ${b}]`, value: [a, b] };
      }
    }
  };

  /** A tuple-typed expression: a literal, a read, a copy or a ternary. */
  const tupleExpr = (ty: Ty, depth = 2): { text: string; value: Value } => {
    if (ty.k === "leaf") return leafExpr(ty.leaf);
    const reads = roots.flatMap((root) =>
      paths(root.ty)
        .filter(([, found]) => sameType(found, ty))
        .map(([path]) => ({
          text: `${root.text}${path.map(stepText).join("")}`,
          value: clone(getAt(root.value, path)),
        })),
    );
    if (reads.length > 0 && chance(0.35)) return pick(reads);
    if (depth > 0 && chance(0.15)) {
      const a = tupleExpr(ty, depth - 1);
      const b = tupleExpr(ty, depth - 1);
      const left = int(-5, 5);
      const right = int(-5, 5);
      return {
        text: `(${left} < ${right} ? ${a.text} : ${b.text})`,
        value: left < right ? a.value : b.value,
      };
    }
    const parts = ty.elems.map((elem) => tupleExpr(elem, depth - 1));
    return {
      text: `(${parts.map((part) => part.text).join(", ")})`,
      value: parts.map((part) => part.value),
    };
  };

  /** printf lines showing the leaves of `value` at `text`. */
  const show = (text: string, ty: Ty, value: Value) => {
    if (ty.k === "tuple") {
      ty.elems.forEach((elem, i) =>
        show(`${text}.${i}`, elem, (value as Value[])[i]!),
      );
      return;
    }
    switch (ty.leaf) {
      case "int":
      case "u8":
        statements.push(`printf("%d\\n", cast<int>(${text}));`);
        output.push(`${value as bigint}`);
        break;
      case "long":
        statements.push(`printf("%ld\\n", ${text});`);
        output.push(`${value as bigint}`);
        break;
      case "bool":
        statements.push(`printf("%d\\n", ${text} ? 1 : 0);`);
        output.push(value ? "1" : "0");
        break;
      case "double":
        statements.push(`printf("%.3f\\n", ${text});`);
        output.push((value as number).toFixed(3));
        break;
      case "str":
        statements.push(`printf("[%s]\\n", ${text});`);
        output.push(`[${value as string}]`);
        break;
      case "pt": {
        const point = value as { x: bigint; y: bigint };
        statements.push(`printf("%d %d\\n", ${text}.x, ${text}.y);`);
        output.push(`${point.x} ${point.y}`);
        break;
      }
      case "arr": {
        const list = value as bigint[];
        statements.push(`printf("%d %d\\n", ${text}[0], ${text}[1]);`);
        output.push(`${list[0]} ${list[1]}`);
        break;
      }
    }
  };

  // Functions taking a tuple by value: they change their copy, then return
  // some of its parts in a new order.
  interface Fn {
    readonly name: string;
    readonly param: Ty;
    readonly result: Ty;
    readonly apply: (argument: Value) => Value;
  }
  const functions: Fn[] = [];
  const makeFunction = (param: Ty): Fn => {
    const name = `fn${functions.length}`;
    const inner = paths(param).filter(([path]) => path.length > 0);
    const intPaths = inner.filter(
      ([, ty]) => ty.k === "leaf" && ty.leaf === "int",
    );
    const change = intPaths.length > 0 ? pick(intPaths)[0] : undefined;
    const delta = BigInt(int(1, 9));
    const picked = Array.from({ length: int(2, 3) }, () => pick(inner));
    const result: Ty = { k: "tuple", elems: picked.map(([, ty]) => ty) };
    const changeLine = change
      ? `    p${change.map(stepText).join("")} += ${delta};\n`
      : "";
    declarations.push(
      `frame ${name}(p: ${typeText(param)}) ret ${typeText(result)} {\n${changeLine}    return (${picked
        .map(([path]) => `p${path.map(stepText).join("")}`)
        .join(", ")});\n}`,
    );
    const fn: Fn = {
      name,
      param,
      result,
      apply: (argument) => {
        let copy = clone(argument);
        if (change) {
          copy = setAt(
            copy,
            change,
            BigInt.asIntN(32, (getAt(copy, change) as bigint) + delta),
          );
        }
        return picked.map(([path]) => clone(getAt(copy, path)));
      },
    };
    functions.push(fn);
    return fn;
  };

  const types = Array.from({ length: int(2, 4) }, () => randomType(1));
  for (const ty of types) {
    if (chance(0.5)) {
      const name = `Tup${aliases.length}`;
      declarations.push(`type ${name} = ${typeText(ty, false)};`);
      aliases.push({ name, ty });
    }
  }
  const holders: { readonly name: string; readonly ty: Ty }[] = [];
  /** Lambdas returning a root as it was when they captured it. */
  const lambdas: {
    readonly name: string;
    readonly ty: Ty;
    readonly value: Value;
  }[] = [];
  const callLambda = (lambda: (typeof lambdas)[number]) => {
    const [path, ty] = pick(paths(lambda.ty));
    show(
      `${lambda.name}()${path.map(stepText).join("")}`,
      ty,
      getAt(lambda.value, path),
    );
  };

  const declareLocal = (ty: Ty, init: { text: string; value: Value }) => {
    const name = `t${counter++}`;
    statements.push(`local ${name}: ${typeText(ty)} = ${init.text};`);
    roots.push({ text: name, ty, value: clone(init.value) });
  };

  for (const ty of types) declareLocal(ty, tupleExpr(ty));

  const steps = int(10, 24);
  for (let step = 0; step < steps; step++) {
    const roll = int(0, 19);
    // Destructured bindings may be leaves; some steps need a whole tuple.
    const root = pick(roots);
    const allPaths = paths(root.ty);
    const tupleRoot = pick(roots.filter((r) => r.ty.k === "tuple"));
    if (roll <= 2) {
      const ty = pick(types);
      declareLocal(ty, tupleExpr(ty));
    } else if (roll <= 5) {
      // Print a leaf or a sub-tuple.
      const [path, ty] = pick(allPaths);
      show(
        `${root.text}${path.map(stepText).join("")}`,
        ty,
        getAt(root.value, path),
      );
    } else if (roll <= 8) {
      // Assign a leaf, a sub-tuple, an array element or a struct field.
      const [path, ty] = pick(
        allPaths.filter(([p]) => p.length > 0 || root.ty.k === "leaf"),
      );
      let fullPath = path;
      let targetTy = ty;
      if (ty.k === "leaf" && ty.leaf === "arr" && chance(0.5)) {
        fullPath = [...path, { k: "index", i: int(0, 1) }];
        targetTy = { k: "leaf", leaf: "int" };
      } else if (ty.k === "leaf" && ty.leaf === "pt" && chance(0.5)) {
        fullPath = [...path, { k: "field", name: pick(["x", "y"] as const) }];
        targetTy = { k: "leaf", leaf: "int" };
      }
      const e = tupleExpr(targetTy);
      statements.push(
        `${root.text}${fullPath.map(stepText).join("")} = ${e.text};`,
      );
      root.value = setAt(root.value, fullPath, clone(e.value));
    } else if (roll === 9) {
      // Compound assignment on an int leaf.
      const ints = allPaths.filter(
        ([, ty]) => ty.k === "leaf" && ty.leaf === "int",
      );
      if (ints.length === 0) continue;
      const [path] = pick(ints);
      const delta = BigInt(int(-20, 20));
      statements.push(
        `${root.text}${path.map(stepText).join("")} += ${delta < 0n ? `(${delta})` : delta};`,
      );
      root.value = setAt(
        root.value,
        path,
        BigInt.asIntN(32, (getAt(root.value, path) as bigint) + delta),
      );
    } else if (roll <= 11) {
      // Destructure a tuple with a nested pattern; bindings become roots.
      const tuples = paths(tupleRoot.ty).filter(([, ty]) => ty.k === "tuple");
      const [path, ty] = pick(tuples);
      const source = getAt(tupleRoot.value, path);
      const bound: Root[] = [];
      const pattern = (sub: Ty, value: Value, depth: number): string => {
        if (sub.k === "tuple" && depth > 0 && chance(0.4)) {
          return `(${sub.elems
            .map((elem, i) => pattern(elem, (value as Value[])[i]!, depth - 1))
            .join(", ")})`;
        }
        if (chance(0.25)) return "_";
        const name = `b${counter++}`;
        bound.push({ text: name, ty: sub, value: clone(value) });
        return `${name}: ${typeText(sub)}`;
      };
      const elems = (ty as { elems: readonly Ty[] }).elems;
      const text = `(${elems
        .map((elem, i) => pattern(elem, (source as Value[])[i]!, 1))
        .join(", ")})`;
      if (bound.length === 0) continue;
      statements.push(
        `local ${text} = ${tupleRoot.text}${path.map(stepText).join("")};`,
      );
      roots.push(...bound);
    } else if (roll === 12) {
      // Tuple assignment: both right-hand values are read before storing.
      const leaves = roots.flatMap((r) =>
        paths(r.ty)
          .filter(([p, ty]) => p.length > 0 && ty.k === "leaf")
          .map(([p, ty]) => ({ root: r, path: p, ty })),
      );
      if (leaves.length < 2) continue;
      const a = pick(leaves);
      const same = leaves.filter(
        (l) =>
          sameType(l.ty, a.ty) &&
          !(l.root === a.root && l.path.join() === a.path.join()) &&
          `${l.root.text}${l.path.map(stepText).join("")}` !==
            `${a.root.text}${a.path.map(stepText).join("")}`,
      );
      if (same.length === 0) continue;
      const b = pick(same);
      const aText = `${a.root.text}${a.path.map(stepText).join("")}`;
      const bText = `${b.root.text}${b.path.map(stepText).join("")}`;
      const aValue = clone(getAt(a.root.value, a.path));
      const bValue = clone(getAt(b.root.value, b.path));
      statements.push(`(${aText}, ${bText}) = (${bText}, ${aText});`);
      a.root.value = setAt(a.root.value, a.path, bValue);
      b.root.value = setAt(b.root.value, b.path, aValue);
    } else if (roll <= 14) {
      // A call: its result is stored or read through a path directly.
      const fn =
        functions.find((f) => sameType(f.param, tupleRoot.ty) && chance(0.6)) ??
        makeFunction(tupleRoot.ty);
      const argument = tupleExpr(fn.param);
      const result = fn.apply(argument.value);
      if (chance(0.5)) {
        declareLocal(fn.result, {
          text: `${fn.name}(${argument.text})`,
          value: result,
        });
      } else {
        const [path, ty] = pick(paths(fn.result).filter(([p]) => p.length > 0));
        show(
          `${fn.name}(${argument.text})${path.map(stepText).join("")}`,
          ty,
          getAt(result, path),
        );
      }
    } else if (roll === 15) {
      // A struct with a tuple field.
      let holder = holders.find((h) => sameType(h.ty, tupleRoot.ty));
      if (!holder || chance(0.3)) {
        holder = { name: `Holder${holders.length}`, ty: tupleRoot.ty };
        declarations.push(
          `struct ${holder.name} {\n    t: ${typeText(tupleRoot.ty)},\n    n: int,\n}`,
        );
        holders.push(holder);
      }
      const init = tupleExpr(tupleRoot.ty);
      const n = int(-9, 9);
      const name = `h${counter++}`;
      statements.push(
        `local ${name}: ${holder.name} = ${holder.name} { t: ${init.text}, n: ${n} };`,
      );
      roots.push({
        text: `${name}.t`,
        ty: tupleRoot.ty,
        value: clone(init.value),
      });
      output.push(`${n}`);
      statements.push(`printf("%d\\n", ${name}.n);`);
    } else if (roll === 16) {
      // An array of tuples.
      const first = tupleExpr(tupleRoot.ty);
      const second = tupleExpr(tupleRoot.ty);
      const name = `a${counter++}`;
      statements.push(
        `local ${name}: ${typeText(tupleRoot.ty)}[2] = [${first.text}, ${second.text}];`,
      );
      roots.push({
        text: `${name}[0]`,
        ty: tupleRoot.ty,
        value: clone(first.value),
      });
      roots.push({
        text: `${name}[1]`,
        ty: tupleRoot.ty,
        value: clone(second.value),
      });
    } else if (roll === 17 && chance(0.6)) {
      // A lambda captures by value now; a later call sees this state.
      if (lambdas.length > 0 && chance(0.5)) {
        callLambda(pick(lambdas));
        continue;
      }
      const name = `f${counter++}`;
      statements.push(
        `local ${name}: Lambda<${typeText(root.ty)}>() = || ret ${typeText(root.ty)} { return ${root.text}; };`,
      );
      const lambda = { name, ty: root.ty, value: clone(root.value) };
      lambdas.push(lambda);
      if (chance(0.4)) callLambda(lambda);
    } else {
      // Copy a whole root; the copy is independent.
      const name = `t${counter++}`;
      statements.push(
        `local ${name}: ${typeText(tupleRoot.ty)} = ${tupleRoot.text};`,
      );
      roots.push({
        text: name,
        ty: tupleRoot.ty,
        value: clone(tupleRoot.value),
      });
    }
  }

  // The final state of every place; this also uses every local.
  for (const root of roots) show(root.text, root.ty, root.value);
  for (const lambda of lambdas) callLambda(lambda);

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
