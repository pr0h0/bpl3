/**
 * Random programs around generics, with an exact output oracle.
 *
 * Generic structs (`Box<T>`, `Pair<A, B>`), a generic enum (`Opt<T>`) and
 * generic aliases (`Twin<T>`) are instantiated with scalars and with each
 * other, nested a few levels deep. Values flow through generic functions that
 * call other generic functions, generic static and instance methods, a method
 * with its own type parameter (with explicit and inferred type arguments),
 * functions constrained by a spec (`<T: Combine>`), a generic struct with a
 * constrained parameter, generic functions used as `Func` values, and bound
 * methods of generic structs. `sizeof` of instantiations is checked against
 * C layout. A wrong instantiation, a layout mix-up between instantiations or
 * a value copied the wrong way changes the output.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

type Ty =
  | { readonly k: "int" | "long" | "short" | "bool" | "iw" | "lw" }
  | { readonly k: "box" | "opt" | "base" | "der" | "vec"; readonly t: Ty }
  | { readonly k: "pair"; readonly a: Ty; readonly b: Ty };

type Val =
  | bigint
  | boolean
  | { v: Val }
  | { a: Val; b: Val }
  | { v: Val; w: Val }
  | { x: Val; y: Val }
  | { some: boolean; v: Val };

interface Expr {
  readonly text: string;
  /** Evaluated when the expression runs; reads current variable values. */
  readonly run: () => Val;
}

const INT: Ty = { k: "int" };
const LONG: Ty = { k: "long" };
const SHORT: Ty = { k: "short" };
const BOOL: Ty = { k: "bool" };
const SCALARS: readonly Ty[] = [INT, LONG, SHORT, BOOL];

const BITS = { int: 32, long: 64, short: 16 } as const;

function spell(ty: Ty): string {
  switch (ty.k) {
    case "box":
      return `Box<${spell(ty.t)}>`;
    case "base":
      return `Base<${spell(ty.t)}>`;
    case "der":
      return `Derived<${spell(ty.t)}>`;
    case "vec":
      return `Vec2<${spell(ty.t)}>`;
    case "opt":
      return `Opt<${spell(ty.t)}>`;
    case "pair":
      return `Pair<${spell(ty.a)}, ${spell(ty.b)}>`;
    case "iw":
      return "IntW";
    case "lw":
      return "LongW";
    default:
      return ty.k;
  }
}

function same(x: Ty, y: Ty): boolean {
  return spell(x) === spell(y);
}

function clone(value: Val): Val {
  if (typeof value !== "object") return value;
  if ("some" in value) return { some: value.some, v: clone(value.v) };
  if ("a" in value) return { a: clone(value.a), b: clone(value.b) };
  if ("w" in value) return { v: clone(value.v), w: clone(value.w) };
  if ("x" in value) return { x: clone(value.x), y: clone(value.y) };
  return { v: clone(value.v) };
}

function zeroValue(ty: Ty): Val {
  switch (ty.k) {
    case "bool":
      return false;
    case "box":
    case "base":
      return { v: zeroValue(ty.t) };
    case "der":
      return { v: zeroValue(ty.t), w: zeroValue(ty.t) };
    case "vec":
      return { x: 0n, y: 0n };
    case "opt":
      return { some: false, v: zeroValue(ty.t) };
    case "pair":
      return { a: zeroValue(ty.a), b: zeroValue(ty.b) };
    case "iw":
    case "lw":
      return { v: 0n };
    default:
      return 0n;
  }
}

/** `[size, align]` in bytes; undefined when the layout is not C's. */
function layout(ty: Ty, pointer: number): [number, number] | undefined {
  const struct = (fields: [number, number][]): [number, number] => {
    let size = 0;
    let align = 1;
    for (const [fieldSize, fieldAlign] of fields) {
      size = Math.ceil(size / fieldAlign) * fieldAlign + fieldSize;
      align = Math.max(align, fieldAlign);
    }
    return [Math.ceil(size / align) * align, align];
  };
  switch (ty.k) {
    case "int":
      return [4, 4];
    case "long":
      return [8, 8];
    case "short":
      return [2, 2];
    case "bool":
      return [1, 1];
    case "iw":
      return struct([
        [pointer, pointer],
        [4, 4],
      ]);
    case "lw":
      return struct([
        [pointer, pointer],
        [8, 8],
      ]);
    case "box": {
      // Box declares methods, so it starts with the hidden vtable pointer.
      const inner = layout(ty.t, pointer);
      return inner && struct([[pointer, pointer], inner]);
    }
    case "pair": {
      const a = layout(ty.a, pointer);
      const b = layout(ty.b, pointer);
      return a && b && struct([a, b]);
    }
    case "base":
    case "der":
    case "vec": {
      const inner = layout(ty.t, pointer);
      const fields: [number, number][] = [[pointer, pointer]];
      if (inner) fields.push(...(ty.k === "base" ? [inner] : [inner, inner]));
      return inner && struct(fields);
    }
    case "opt":
      return undefined;
  }
}

const DECLARATIONS: readonly string[] = [
  `spec Getter<T> {
    frame fetch(this: *Self) ret T;
}`,
  `struct Box<T> : Getter<T> {
    v: T,
    frame get(this: *Box<T>) ret T {
        return this.v;
    }
    frame fetch(this: *Box<T>) ret T {
        return this.v;
    }
    frame make(v: T) ret Box<T> {
        return Box<T> { v: v };
    }
    frame with<U>(this: *Box<T>, u: U) ret Pair<T, U> {
        return Pair<T, U> { a: this.v, b: u };
    }
}`,
  `struct Base<T> {
    v: T,
    frame show(this: *Base<T>) ret T {
        return this.v;
    }
}`,
  `struct Derived<T> : Base<T>, Getter<T> {
    w: T,
    frame show(this: *Derived<T>) ret T {
        return this.w;
    }
    frame fetch(this: *Derived<T>) ret T {
        return this.v;
    }
}`,
  `frame viaBase<T>(b: *Base<T>) ret T {
    return b.show();
}`,
  `frame viaSpec<T, G: Getter<T>>(g: G) ret T {
    local h: G = g;
    return h.fetch();
}`,
  `struct Vec2<T> {
    x: T,
    y: T,
    frame __add__(this: *Vec2<T>, o: *Vec2<T>) ret Vec2<T> {
        return Vec2<T> { x: this.x + o.x, y: this.y + o.y };
    }
    frame __sub__(this: Vec2<T>, o: Vec2<T>) ret Vec2<T> {
        return Vec2<T> { x: this.x - o.x, y: this.y - o.y };
    }
    frame __eq__(this: *Vec2<T>, o: *Vec2<T>) ret bool {
        return this.x == o.x && this.y == o.y;
    }
    frame __ne__(this: *Vec2<T>, o: *Vec2<T>) ret bool {
        return this.x != o.x || this.y != o.y;
    }
    frame __get__(this: *Vec2<T>, i: int) ret T {
        if (i == 0) {
            return this.x;
        }
        return this.y;
    }
    frame __set__(this: *Vec2<T>, i: int, v: T) {
        if (i == 0) {
            this.x = v;
        } else {
            this.y = v;
        }
    }
}`,
  `frame sum3<T>(a: Vec2<T>, b: Vec2<T>, c: Vec2<T>) ret Vec2<T> {
    local ab: Vec2<T> = a + b;
    return ab + c;
}`,
  `struct Pair<A, B> {
    a: A,
    b: B,
}`,
  `enum Opt<T> {
    Some(T),
    None,
}`,
  "type Twin<T> = Pair<T, T>;",
  "type IntBox = Box<int>;",
  `spec Combine {
    frame combine(this: *Self, o: Self) ret Self;
}`,
  `struct IntW : Combine {
    v: int,
    frame combine(this: *IntW, o: IntW) ret IntW {
        return IntW { v: this.v * 3 + o.v };
    }
}`,
  `struct LongW : Combine {
    v: long,
    frame combine(this: *LongW, o: LongW) ret LongW {
        return LongW { v: this.v - o.v * 2 };
    }
}`,
  `struct Folder<T: Combine> {
    acc: T,
    frame push(this: *Folder<T>, x: T) {
        this.acc = this.acc.combine(x);
    }
}`,
  `frame id<T>(x: T) ret T {
    local kept: T = x;
    return kept;
}`,
  `frame pick<T>(c: bool, x: T, y: T) ret T {
    if (c) {
        return x;
    }
    return y;
}`,
  `frame first<A, B>(p: Pair<A, B>) ret A {
    return p.a;
}`,
  `frame second<A, B>(p: Pair<A, B>) ret B {
    return p.b;
}`,
  `frame swap<A, B>(p: Pair<A, B>) ret Pair<B, A> {
    return Pair<B, A> { a: p.b, b: p.a };
}`,
  `frame dup<T>(x: T) ret Twin<T> {
    return Pair<T, T> { a: x, b: x };
}`,
  `frame deep<T>(x: T) ret T {
    return first<T, T>(dup<T>(id<T>(x)));
}`,
  `frame nest<A, B>(a: A, b: B) ret Box<Pair<A, B>> {
    return Box<Pair<A, B>>.make(Pair<A, B> { a: a, b: b });
}`,
  `frame wrap2<T>(x: T) ret Box<Box<T>> {
    return Box<Box<T>> { v: Box<T>.make(x) };
}`,
  `frame unwrapOr<T>(o: Opt<T>, d: T) ret T {
    return match (o) {
        Opt.Some(v) => v,
        Opt.None => d,
    };
}`,
  `frame isSome<T>(o: Opt<T>) ret bool {
    return match (o) {
        Opt.Some(_) => true,
        Opt.None => false,
    };
}`,
  `frame someIf<T>(c: bool, x: T) ret Opt<T> {
    if (c) {
        return Opt<T>.Some(x);
    }
    return Opt<T>.None;
}`,
  `frame apply<T>(f: Func<T>(T), x: T) ret T {
    return f(x);
}`,
  `frame twice<T>(f: Func<T>(T), x: T) ret T {
    return f(f(x));
}`,
  `frame fold3<T: Combine>(a: T, b: T, c: T) ret T {
    local x: T = a;
    local y: T = x.combine(b);
    return y.combine(c);
}`,
  `frame incInt(x: int) ret int {
    return x + 1;
}`,
  `frame dblLong(x: long) ret long {
    return x * 2;
}`,
  `frame negShort(x: short) ret short {
    return cast<short>(0) - x;
}`,
  `frame notBool(x: bool) ret bool {
    return !x;
}`,
  `frame bumpBox(b: Box<int>) ret Box<int> {
    return Box<int> { v: b.v + 10 };
}`,
];

/** Concrete functions of type `T -> T`, with what they compute. */
const STEPPERS: readonly { name: string; ty: Ty; run: (v: Val) => Val }[] = [
  {
    name: "incInt",
    ty: INT,
    run: (v) => BigInt.asIntN(32, (v as bigint) + 1n),
  },
  {
    name: "dblLong",
    ty: LONG,
    run: (v) => BigInt.asIntN(64, (v as bigint) * 2n),
  },
  {
    name: "negShort",
    ty: SHORT,
    run: (v) => BigInt.asIntN(16, -(v as bigint)),
  },
  { name: "notBool", ty: BOOL, run: (v) => !(v as boolean) },
  {
    name: "bumpBox",
    ty: { k: "box", t: INT },
    run: (v) => ({
      v: BigInt.asIntN(32, ((v as { v: Val }).v as bigint) + 10n),
    }),
  },
];

export function generateGenericProgram(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean } = {},
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;

  const randomType = (depth: number): Ty => {
    if (depth <= 0 || chance(0.4)) {
      return chance(0.12) ? { k: pick(["iw", "lw"] as const) } : pick(SCALARS);
    }
    const shape = int(0, 3);
    if (shape === 3) {
      if (chance(0.35)) return { k: "vec", t: pick([INT, LONG, SHORT]) };
      return { k: chance(0.5) ? "base" : "der", t: randomType(depth - 1) };
    }
    if (shape === 0) return { k: "box", t: randomType(depth - 1) };
    if (shape === 1) return { k: "opt", t: randomType(depth - 1) };
    return { k: "pair", a: randomType(depth - 1), b: randomType(depth - 1) };
  };

  /** Spelled through an alias when one names the type. */
  const write = (ty: Ty): string => {
    if (ty.k === "pair" && same(ty.a, ty.b) && chance(0.4))
      return `Twin<${write(ty.a)}>`;
    if (ty.k === "box" && ty.t.k === "int" && chance(0.4)) return "IntBox";
    switch (ty.k) {
      case "box":
        return `Box<${write(ty.t)}>`;
      case "base":
        return `Base<${write(ty.t)}>`;
      case "der":
        return `Derived<${write(ty.t)}>`;
      case "vec":
        return `Vec2<${write(ty.t)}>`;
      case "opt":
        return `Opt<${write(ty.t)}>`;
      case "pair":
        return `Pair<${write(ty.a)}, ${write(ty.b)}>`;
      default:
        return spell(ty);
    }
  };

  interface Variable {
    readonly ty: Ty;
    value: Val;
  }
  const variables = new Map<string, Variable>();
  /** Bound `get` methods: name to the box variable they read. */
  const getters = new Map<string, { box: string; ty: Ty }>();
  let counter = 0;

  const literal = (ty: Ty): Expr => {
    switch (ty.k) {
      case "bool": {
        const value = chance(0.5);
        return { text: `${value}`, run: () => value };
      }
      case "short": {
        const value = BigInt(int(-300, 300));
        return {
          text: chance(0.5) ? `cast<short>(${value})` : `${value}`,
          run: () => value,
        };
      }
      case "long": {
        const value = chance(0.2)
          ? BigInt(int(-9, 9)) * 1000000000000n + BigInt(int(0, 999))
          : BigInt(int(-500, 500));
        return { text: `${value}`, run: () => value };
      }
      default: {
        const value = BigInt(int(-500, 500));
        return { text: `${value}`, run: () => value };
      }
    }
  };

  const zero = (ty: Ty): string => {
    switch (ty.k) {
      case "bool":
        return "false";
      case "box":
        return `Box<${write(ty.t)}> { v: ${zero(ty.t)} }`;
      case "base":
        return `Base<${write(ty.t)}> { v: ${zero(ty.t)} }`;
      case "der":
        return `Derived<${write(ty.t)}> { v: ${zero(ty.t)}, w: ${zero(ty.t)} }`;
      case "vec":
        return `Vec2<${write(ty.t)}> { x: ${zero(ty.t)}, y: ${zero(ty.t)} }`;
      case "opt":
        return `Opt<${write(ty.t)}>.None`;
      case "pair":
        return `Pair<${write(ty.a)}, ${write(ty.b)}> { a: ${zero(ty.a)}, b: ${zero(ty.b)} }`;
      case "iw":
        return "IntW { v: 0 }";
      case "lw":
        return "LongW { v: 0 }";
      default:
        return "0";
    }
  };

  /** A bare literal on the left of an operator would be an `int`. */
  const typedLeft = (ty: Ty, text: string) =>
    /^-?\d/.test(text) ? `cast<${spell(ty)}>(${text})` : text;

  const variablesOf = (ty: Ty) =>
    [...variables.entries()].filter(([, variable]) => same(variable.ty, ty));

  const expr = (ty: Ty, depth: number): Expr => {
    const options: (() => Expr | undefined)[] = [];
    const candidates = variablesOf(ty);
    if (candidates.length > 0) {
      options.push(() => {
        const [name, variable] = pick(candidates);
        return { text: name, run: () => clone(variable.value) };
      });
    }
    // Through the parent's method, which dispatches on the object, and
    // through the generic spec both Box and Derived implement.
    const holders = [
      ...variablesOf({ k: "der", t: ty }),
      ...variablesOf({ k: "base", t: ty }),
    ];
    if (holders.length > 0) {
      options.push(() => {
        const [name, variable] = pick(holders);
        const derived = variable.ty.k === "der";
        const read = () =>
          clone(
            derived
              ? (variable.value as { w: Val }).w
              : (variable.value as { v: Val }).v,
          );
        const form = int(0, 2);
        if (form === 0)
          return { text: `viaBase<${write(ty)}>(&${name})`, run: read };
        if (form === 1) return { text: `${name}.show()`, run: read };
        if (!derived) return { text: `${name}.v`, run: read };
        return {
          text: `${name}.fetch()`,
          run: () => clone((variable.value as { v: Val }).v),
        };
      });
    }
    if (depth > 0) {
      options.push(() => {
        const holder: Ty = { k: chance(0.5) ? "box" : "der", t: ty };
        const g = expr(holder, depth - 1);
        return {
          text: `viaSpec<${write(ty)}, ${write(holder)}>(${g.text})`,
          run: () => (g.run() as { v: Val }).v,
        };
      });
    }
    const boxesOf = variablesOf({ k: "box", t: ty });
    if (boxesOf.length > 0) {
      options.push(() => {
        const [name, variable] = pick(boxesOf);
        return {
          text: `${name}.get()`,
          run: () => clone((variable.value as { v: Val }).v),
        };
      });
    }
    const getterNames = [...getters.entries()].filter(([, g]) =>
      same(g.ty, ty),
    );
    if (getterNames.length > 0) {
      options.push(() => {
        const [name, getter] = pick(getterNames);
        return {
          text: `${name}()`,
          run: () => clone((variables.get(getter.box)!.value as { v: Val }).v),
        };
      });
    }
    if (depth > 0) {
      const sub = depth - 1;
      options.push(() => {
        const inner = expr(ty, sub);
        const name = pick(["id", "deep"]);
        return { text: `${name}<${write(ty)}>(${inner.text})`, run: inner.run };
      });
      options.push(() => {
        const c = expr(BOOL, sub);
        const x = expr(ty, sub);
        const y = expr(ty, sub);
        return {
          text: `pick<${write(ty)}>(${c.text}, ${x.text}, ${y.text})`,
          run: () => {
            const cv = c.run();
            const xv = x.run();
            const yv = y.run();
            return cv ? xv : yv;
          },
        };
      });
      options.push(() => {
        // A field of a box or pair, or what a generic function reads out.
        const other = randomType(1);
        const form = int(0, 4);
        if (form === 0) {
          const box = expr({ k: "box", t: ty }, sub);
          return {
            text: `${box.text}.v`,
            run: () => (box.run() as { v: Val }).v,
          };
        }
        const left = chance(0.5);
        const pairTy: Ty = left
          ? { k: "pair", a: ty, b: other }
          : { k: "pair", a: other, b: ty };
        const pair = expr(pairTy, sub);
        const field = left ? "a" : "b";
        const read = (value: Val) => (value as { a: Val; b: Val })[field];
        if (form === 1)
          return { text: `${pair.text}.${field}`, run: () => read(pair.run()) };
        if (form === 2 || form === 3) {
          const fn = left ? "first" : "second";
          return {
            text: `${fn}<${write(pairTy.a)}, ${write(pairTy.b)}>(${pair.text})`,
            run: () => read(pair.run()),
          };
        }
        const opt = expr({ k: "opt", t: ty }, sub);
        const fallback = expr(ty, sub);
        return {
          text: `unwrapOr<${write(ty)}>(${opt.text}, ${fallback.text})`,
          run: () => {
            const o = opt.run() as { some: boolean; v: Val };
            const d = fallback.run();
            return o.some ? o.v : d;
          },
        };
      });
      const steppers = STEPPERS.filter((s) => same(s.ty, ty));
      if (steppers.length > 0) {
        options.push(() => {
          const stepper = pick(steppers);
          const inner = expr(ty, sub);
          const times = chance(0.5) ? 1 : 2;
          return {
            text: `${times === 1 ? "apply" : "twice"}<${write(ty)}>(${stepper.name}, ${inner.text})`,
            run: () => {
              let value = inner.run();
              for (let i = 0; i < times; i++) value = stepper.run(value);
              return value;
            },
          };
        });
      }
      options.push(() => {
        // A generic function passed as a value.
        const inner = expr(ty, sub);
        return {
          text: `apply<${write(ty)}>(id<${write(ty)}>, ${inner.text})`,
          run: inner.run,
        };
      });
    }
    switch (ty.k) {
      case "int":
      case "long":
      case "short": {
        const bits = BITS[ty.k];
        options.push(() => literal(ty));
        if (depth > 0) {
          options.push(() => {
            const op = pick(["+", "-", "*"]);
            const x = expr(ty, depth - 1);
            const y = expr(ty, depth - 1);
            return {
              text: `(${typedLeft(ty, x.text)} ${op} ${y.text})`,
              run: () => {
                const xv = x.run() as bigint;
                const yv = y.run() as bigint;
                const result =
                  op === "+" ? xv + yv : op === "-" ? xv - yv : xv * yv;
                return BigInt.asIntN(bits, result);
              },
            };
          });
          options.push(() => {
            // Through the overloaded index operator, or a field.
            const v = expr({ k: "vec", t: ty }, depth - 1);
            const index = int(0, 1);
            const read = () => {
              const value = v.run() as { x: Val; y: Val };
              return index === 0 ? value.x : value.y;
            };
            return chance(0.7)
              ? { text: `${v.text}[${index}]`, run: read }
              : { text: `${v.text}.${index === 0 ? "x" : "y"}`, run: read };
          });
          if (ty.k !== "short") {
            options.push(() => {
              const wrapper: Ty = { k: ty.k === "int" ? "iw" : "lw" };
              const w = expr(wrapper, depth - 1);
              return {
                text: `${w.text}.v`,
                run: () => (w.run() as { v: Val }).v,
              };
            });
          }
        }
        break;
      }
      case "bool":
        options.push(() => literal(ty));
        if (depth > 0) {
          options.push(() => {
            const t = pick([INT, LONG, SHORT]);
            const x = expr(t, depth - 1);
            const y = expr(t, depth - 1);
            return {
              text: `(${typedLeft(t, x.text)} < ${y.text})`,
              run: () => {
                const xv = x.run() as bigint;
                const yv = y.run() as bigint;
                return xv < yv;
              },
            };
          });
          options.push(() => {
            const vec: Ty = { k: "vec", t: pick([INT, LONG, SHORT]) };
            const a = expr(vec, depth - 1);
            const b = expr(vec, depth - 1);
            const equal = chance(0.5);
            return {
              text: `(${a.text} ${equal ? "==" : "!="} ${b.text})`,
              run: () => {
                const av = a.run() as { x: bigint; y: bigint };
                const bv = b.run() as { x: bigint; y: bigint };
                const same = av.x === bv.x && av.y === bv.y;
                return equal ? same : !same;
              },
            };
          });
          options.push(() => {
            const t = randomType(1);
            const opt = expr({ k: "opt", t }, depth - 1);
            return {
              text: `isSome<${write(t)}>(${opt.text})`,
              run: () => (opt.run() as { some: boolean }).some,
            };
          });
        }
        break;
      case "iw":
      case "lw": {
        const name = ty.k === "iw" ? "IntW" : "LongW";
        const bits = ty.k === "iw" ? 32 : 64;
        const fieldTy = ty.k === "iw" ? INT : LONG;
        const combine = (x: bigint, y: bigint) =>
          BigInt.asIntN(bits, ty.k === "iw" ? x * 3n + y : x - y * 2n);
        options.push(() => {
          const v = expr(fieldTy, Math.max(0, depth - 1));
          return {
            text: `${name} { v: ${v.text} }`,
            run: () => ({ v: v.run() }),
          };
        });
        if (depth > 0) {
          options.push(() => {
            const [a, b, c] = [0, 1, 2].map(() => expr(ty, depth - 1)) as [
              Expr,
              Expr,
              Expr,
            ];
            return {
              text: `fold3<${name}>(${a.text}, ${b.text}, ${c.text})`,
              run: () => {
                const av = (a.run() as { v: Val }).v as bigint;
                const bv = (b.run() as { v: Val }).v as bigint;
                const cv = (c.run() as { v: Val }).v as bigint;
                return { v: combine(combine(av, bv), cv) };
              },
            };
          });
        }
        break;
      }
      case "box": {
        const inner = ty.t;
        options.push(() => {
          const v = expr(inner, Math.max(0, depth - 1));
          const form = int(0, 2);
          return {
            text:
              form === 0
                ? `Box<${write(inner)}> { v: ${v.text} }`
                : form === 1
                  ? `Box<${write(inner)}>.make(${v.text})`
                  : `id<${write(ty)}>(Box<${write(inner)}> { v: ${v.text} })`,
            run: () => ({ v: v.run() }),
          };
        });
        if (depth > 0 && inner.k === "box") {
          options.push(() => {
            const v = expr(inner.t, depth - 1);
            return {
              text: `wrap2<${write(inner.t)}>(${v.text})`,
              run: () => ({ v: { v: v.run() } }),
            };
          });
        }
        if (depth > 0 && inner.k === "pair") {
          options.push(() => {
            const a = expr(inner.a, depth - 1);
            const b = expr(inner.b, depth - 1);
            return {
              text: `nest<${write(inner.a)}, ${write(inner.b)}>(${a.text}, ${b.text})`,
              run: () => {
                const av = a.run();
                const bv = b.run();
                return { v: { a: av, b: bv } };
              },
            };
          });
        }
        break;
      }
      case "vec": {
        const inner = ty.t;
        const bits = BITS[inner.k as keyof typeof BITS];
        const combine = (
          a: { x: Val; y: Val },
          b: { x: Val; y: Val },
          sign: bigint,
        ) => ({
          x: BigInt.asIntN(bits, (a.x as bigint) + sign * (b.x as bigint)),
          y: BigInt.asIntN(bits, (a.y as bigint) + sign * (b.y as bigint)),
        });
        options.push(() => {
          const x = expr(inner, Math.max(0, depth - 1));
          const y = expr(inner, Math.max(0, depth - 1));
          return {
            text: `Vec2<${write(inner)}> { x: ${x.text}, y: ${y.text} }`,
            run: () => {
              const xv = x.run();
              const yv = y.run();
              return { x: xv, y: yv };
            },
          };
        });
        if (depth > 0) {
          options.push(() => {
            const a = expr(ty, depth - 1);
            const b = expr(ty, depth - 1);
            const plus = chance(0.5);
            return {
              text: `(${a.text} ${plus ? "+" : "-"} ${b.text})`,
              run: () => {
                const av = a.run() as { x: Val; y: Val };
                const bv = b.run() as { x: Val; y: Val };
                return combine(av, bv, plus ? 1n : -1n);
              },
            };
          });
          options.push(() => {
            const [a, b, c] = [0, 1, 2].map(() => expr(ty, depth - 1)) as [
              Expr,
              Expr,
              Expr,
            ];
            return {
              text: `sum3<${write(inner)}>(${a.text}, ${b.text}, ${c.text})`,
              run: () => {
                const av = a.run() as { x: Val; y: Val };
                const bv = b.run() as { x: Val; y: Val };
                const cv = c.run() as { x: Val; y: Val };
                return combine(combine(av, bv, 1n), cv, 1n);
              },
            };
          });
        }
        break;
      }
      case "base": {
        const inner = ty.t;
        options.push(() => {
          const v = expr(inner, Math.max(0, depth - 1));
          return {
            text: `Base<${write(inner)}> { v: ${v.text} }`,
            run: () => ({ v: v.run() }),
          };
        });
        if (depth > 0) {
          // A Derived value converted to its parent keeps the parent part.
          options.push(() => {
            const d = expr({ k: "der", t: inner }, depth - 1);
            return {
              text: `id<${write(ty)}>(${d.text})`,
              run: () => ({ v: (d.run() as { v: Val }).v }),
            };
          });
        }
        break;
      }
      case "der": {
        const inner = ty.t;
        options.push(() => {
          const v = expr(inner, Math.max(0, depth - 1));
          const w = expr(inner, Math.max(0, depth - 1));
          return {
            text: `Derived<${write(inner)}> { v: ${v.text}, w: ${w.text} }`,
            run: () => {
              const vv = v.run();
              const wv = w.run();
              return { v: vv, w: wv };
            },
          };
        });
        break;
      }
      case "opt": {
        const inner = ty.t;
        options.push(() => ({
          text: `Opt<${write(inner)}>.None`,
          run: () => ({ some: false, v: zeroValue(inner) }),
        }));
        options.push(() => {
          const v = expr(inner, Math.max(0, depth - 1));
          return {
            text: `Opt<${write(inner)}>.Some(${v.text})`,
            run: () => ({ some: true, v: v.run() }),
          };
        });
        if (depth > 0) {
          options.push(() => {
            const c = expr(BOOL, depth - 1);
            const v = expr(inner, depth - 1);
            return {
              text: `someIf<${write(inner)}>(${c.text}, ${v.text})`,
              run: () => {
                const cv = c.run() as boolean;
                const vv = v.run();
                return cv
                  ? { some: true, v: vv }
                  : { some: false, v: zeroValue(inner) };
              },
            };
          });
        }
        break;
      }
      case "pair": {
        const { a: aTy, b: bTy } = ty;
        options.push(() => {
          const a = expr(aTy, Math.max(0, depth - 1));
          const b = expr(bTy, Math.max(0, depth - 1));
          return {
            text: `Pair<${write(aTy)}, ${write(bTy)}> { a: ${a.text}, b: ${b.text} }`,
            run: () => {
              const av = a.run();
              const bv = b.run();
              return { a: av, b: bv };
            },
          };
        });
        if (depth > 0) {
          options.push(() => {
            const swapped: Ty = { k: "pair", a: bTy, b: aTy };
            const p = expr(swapped, depth - 1);
            return {
              text: `swap<${write(bTy)}, ${write(aTy)}>(${p.text})`,
              run: () => {
                const pv = p.run() as { a: Val; b: Val };
                return { a: pv.b, b: pv.a };
              },
            };
          });
          if (same(aTy, bTy)) {
            options.push(() => {
              const v = expr(aTy, depth - 1);
              return {
                text: `dup<${write(aTy)}>(${v.text})`,
                run: () => {
                  const vv = v.run();
                  return { a: vv, b: clone(vv) };
                },
              };
            });
          }
          // `with` reads a box variable; its type argument is written out,
          // or inferred from a variable argument.
          const boxes = variablesOf({ k: "box", t: aTy });
          if (boxes.length > 0) {
            options.push(() => {
              const [box, variable] = pick(boxes);
              const others = variablesOf(bTy);
              if (others.length > 0 && chance(0.5)) {
                const [other, otherVariable] = pick(others);
                return {
                  text: `${box}.with(${other})`,
                  run: () => ({
                    a: clone((variable.value as { v: Val }).v),
                    b: clone(otherVariable.value),
                  }),
                };
              }
              const u = expr(bTy, depth - 1);
              return {
                text: `${box}.with<${write(bTy)}>(${u.text})`,
                run: () => ({
                  a: clone((variable.value as { v: Val }).v),
                  b: u.run(),
                }),
              };
            });
          }
        }
        break;
      }
    }
    for (;;) {
      const made = pick(options)();
      if (made) return made;
    }
  };

  const output: string[] = [];
  const statements: string[] = [];

  const render = (ty: Ty, value: Val): string => {
    if (ty.k === "bool") return value ? "1" : "0";
    return `${value as bigint}`;
  };

  const leaves = (
    ty: Ty,
    text: string,
    value: () => Val,
  ): { format: string; arg: string; value: () => string }[] => {
    switch (ty.k) {
      case "int":
        return [{ format: "%d", arg: text, value: () => render(ty, value()) }];
      case "long":
        // A bare literal is an `int`, which `%ld` would read wrongly.
        return [
          {
            format: "%ld",
            arg: /^-?\d+$/.test(text) ? `cast<long>(${text})` : text,
            value: () => render(ty, value()),
          },
        ];
      case "short":
      case "bool":
        return [
          {
            format: "%d",
            arg: `cast<int>(${text})`,
            value: () => render(ty, value()),
          },
        ];
      case "iw":
        return leaves(INT, `${text}.v`, () => (value() as { v: Val }).v);
      case "lw":
        return leaves(LONG, `${text}.v`, () => (value() as { v: Val }).v);
      case "box":
      case "base":
        return leaves(ty.t, `${text}.v`, () => (value() as { v: Val }).v);
      case "der":
        return [
          ...leaves(ty.t, `${text}.v`, () => (value() as { v: Val }).v),
          ...leaves(ty.t, `${text}.w`, () => (value() as { w: Val }).w),
        ];
      case "vec":
        return [
          ...leaves(ty.t, `${text}.x`, () => (value() as { x: Val }).x),
          ...leaves(ty.t, `${text}.y`, () => (value() as { y: Val }).y),
        ];
      case "pair":
        return [
          ...leaves(ty.a, `${text}.a`, () => (value() as { a: Val }).a),
          ...leaves(ty.b, `${text}.b`, () => (value() as { b: Val }).b),
        ];
      case "opt": {
        const inner = ty.t;
        const read = () => value() as { some: boolean; v: Val };
        return [
          ...leaves(
            BOOL,
            `isSome<${write(inner)}>(${text})`,
            () => read().some,
          ),
          ...leaves(
            inner,
            `unwrapOr<${write(inner)}>(${text}, ${zero(inner)})`,
            () => (read().some ? read().v : zeroValue(inner)),
          ),
        ];
      }
    }
  };

  const print = (ty: Ty, text: string, value: () => Val) => {
    const parts = leaves(ty, text, value);
    statements.push(
      `printf("${parts.map((p) => p.format).join(" ")}\\n", ${parts.map((p) => p.arg).join(", ")});`,
    );
    output.push(parts.map((p) => p.value()).join(" "));
  };

  /** Paths through boxes and pairs to a part that can be assigned. */
  const parts = (ty: Ty, path: string[]): { ty: Ty; path: string[] }[] => {
    const found = path.length > 0 ? [{ ty, path }] : [];
    if (ty.k === "box" || ty.k === "base")
      found.push(...parts(ty.t, [...path, "v"]));
    if (ty.k === "vec")
      found.push(
        { ty: ty.t, path: [...path, "x"] },
        { ty: ty.t, path: [...path, "y"] },
      );
    if (ty.k === "der")
      found.push(
        ...parts(ty.t, [...path, "v"]),
        ...parts(ty.t, [...path, "w"]),
      );
    if (ty.k === "pair")
      found.push(
        ...parts(ty.a, [...path, "a"]),
        ...parts(ty.b, [...path, "b"]),
      );
    if (ty.k === "iw" || ty.k === "lw")
      found.push({ ty: ty.k === "iw" ? INT : LONG, path: [...path, "v"] });
    return found;
  };

  const folders: { name: string; ty: Ty; acc: bigint }[] = [];
  const steps = int(8, 18);
  for (let step = 0; step < steps; step++) {
    const roll = int(0, 9);
    if (roll <= 3 || variables.size === 0) {
      const ty = randomType(2);
      const name = `x${counter++}`;
      const init = expr(ty, int(1, 3));
      statements.push(`local ${name}: ${write(ty)} = ${init.text};`);
      variables.set(name, { ty, value: init.run() });
      // Every local is read, as unused locals are errors.
      print(ty, name, () => variables.get(name)!.value);
    } else if (roll <= 5) {
      // Assign a part of a variable.
      const assignable = [...variables.entries()].flatMap(([name, variable]) =>
        parts(variable.ty, []).map((part) => ({ name, ...part })),
      );
      if (assignable.length === 0) continue;
      const target = pick(assignable);
      const value = expr(target.ty, int(0, 2));
      statements.push(
        `${[target.name, ...target.path].join(".")} = ${value.text};`,
      );
      const computed = value.run();
      const variable = variables.get(target.name)!;
      let holder = variable.value as Record<string, Val>;
      for (const key of target.path.slice(0, -1))
        holder = holder[key] as unknown as Record<string, Val>;
      holder[target.path[target.path.length - 1]!] = computed;
      if (chance(0.7))
        print(
          variable.ty,
          target.name,
          () => variables.get(target.name)!.value,
        );
    } else if (roll === 6) {
      const vectors = [...variables.entries()].filter(
        ([, variable]) => variable.ty.k === "vec",
      );
      if (vectors.length > 0 && chance(0.4)) {
        // Through the overloaded index assignment.
        const [name, variable] = pick(vectors);
        const inner = (variable.ty as { t: Ty }).t;
        const index = int(0, 1);
        const value = expr(inner, int(0, 2));
        statements.push(`${name}[${index}] = ${value.text};`);
        const computed = value.run();
        (variable.value as Record<string, Val>)[index === 0 ? "x" : "y"] =
          computed;
        print(variable.ty, name, () => variables.get(name)!.value);
        continue;
      }
      const ty = randomType(2);
      const e = expr(ty, int(1, 3));
      print(ty, e.text, e.run);
    } else if (roll === 7) {
      // A bound `get` of a generic box, which reads the box when called.
      const boxes = [...variables.entries()].filter(
        ([, variable]) => variable.ty.k === "box",
      );
      if (boxes.length === 0) continue;
      const [box, variable] = pick(boxes);
      const inner = (variable.ty as { t: Ty }).t;
      if (chance(0.5)) {
        // The box's method with its own type parameter, `with<U>`.
        const otherTy = randomType(1);
        const others = variablesOf(otherTy);
        const name = `x${counter++}`;
        const pairTy: Ty = { k: "pair", a: inner, b: otherTy };
        let text: string;
        let other: Val;
        if (others.length > 0 && chance(0.5)) {
          const [otherName, otherVariable] = pick(others);
          text = `${box}.with(${otherName})`;
          other = clone(otherVariable.value);
        } else {
          const u = expr(otherTy, 1);
          text = `${box}.with<${write(otherTy)}>(${u.text})`;
          other = u.run();
        }
        statements.push(`local ${name}: ${write(pairTy)} = ${text};`);
        variables.set(name, {
          ty: pairTy,
          value: { a: clone((variable.value as { v: Val }).v), b: other },
        });
        print(pairTy, name, () => variables.get(name)!.value);
        continue;
      }
      const name = `get${counter++}`;
      statements.push(`local ${name}: Lambda<${write(inner)}>() = ${box}.get;`);
      getters.set(name, { box, ty: inner });
      print(
        inner,
        `${name}()`,
        () => (variables.get(box)!.value as { v: Val }).v,
      );
    } else if (roll === 8) {
      // A generic struct whose parameter is constrained by a spec.
      const ty: Ty = { k: chance(0.5) ? "iw" : "lw" };
      const existing = folders.filter((f) => same(f.ty, ty));
      if (existing.length === 0 || chance(0.3)) {
        const name = `folder${counter++}`;
        const start = expr(ty, 1);
        statements.push(
          `local ${name}: Folder<${spell(ty)}> = Folder<${spell(ty)}> { acc: ${start.text} };`,
        );
        const acc = (start.run() as { v: Val }).v as bigint;
        folders.push({ name, ty, acc });
        statements.push(`printf("%ld\\n", cast<long>(${name}.acc.v));`);
        output.push(`${acc}`);
      } else {
        const folder = pick(existing);
        const item = expr(ty, 1);
        statements.push(`${folder.name}.push(${item.text});`);
        const x = (item.run() as { v: Val }).v as bigint;
        folder.acc =
          ty.k === "iw"
            ? BigInt.asIntN(32, folder.acc * 3n + x)
            : BigInt.asIntN(64, folder.acc - x * 2n);
        statements.push(`printf("%ld\\n", cast<long>(${folder.name}.acc.v));`);
        output.push(`${folder.acc}`);
      }
    } else {
      const ty = randomType(2);
      const size = layout(ty, options.wasm ? 4 : 8);
      // Wasm-marked programs also run natively, where pointers are wider.
      if (
        !size ||
        (options.wasm && spell(ty).match(/Box|IntW|LongW|Base|Derived|Vec2/))
      )
        continue;
      statements.push(`printf("%d\\n", cast<int>(sizeof<${write(ty)}>()));`);
      output.push(`${size[0]}`);
    }
  }

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    "extern printf(fmt: string, ...);",
  ];
  const texts = [
    ...DECLARATIONS,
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
