/**
 * Random programs about `@[auto_destroy]` values, with an exact output oracle.
 *
 * Structs print when they are made and destroyed. They nest, inherit, sit in
 * arrays, tuples and generic structs, and are created everywhere a value can
 * be: locals, arguments, receivers, conditions, literals, exceptions, lambdas
 * and expressions nobody keeps. Scopes end normally or through `return`, `break`,
 * `continue` and `throw`. Each construct is generated together with a model
 * of what it does, so the order of every creation and destruction is known.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

interface Struct {
  readonly name: string;
  readonly parent?: Struct;
  /** Fields it declares itself; `T` stands for a generic struct's argument. */
  readonly fields: readonly { name: string; type: Type | "T" }[];
  /** Letter its destructor prints, if it declares one. */
  readonly tag?: string;
  /** The destructor also throws and catches an exception of its own. */
  readonly noisy?: boolean;
  readonly generic?: boolean;
}
type Type =
  | "int"
  | { readonly struct: Struct; readonly arg?: Type }
  | { readonly element: Type; readonly length: number }
  | { readonly tuple: readonly Type[] };

/** A struct, array or tuple: fields (the parent's first) or elements. */
interface Aggregate {
  readonly type: Exclude<Type, "int">;
  readonly items: Value[];
}
type Value = number | Aggregate;

interface Expr<V extends Value | boolean = Value> {
  readonly text: string;
  readonly run: (frame: Frame) => V;
}
interface Stmt {
  readonly text: string;
  readonly run: (frame: Frame) => void;
}
interface Cell {
  value: Value;
  moved: boolean;
}
interface Frame {
  readonly vars: Map<string, Cell>;
  /** What each open scope has to clean up, outermost first. */
  readonly scopes: (() => void)[][];
}
interface Variable {
  readonly name: string;
  readonly type: Type;
  /** `*T`, or a slice, whose storage belongs to something else. */
  readonly kind: "value" | "pointer" | "slice";
  readonly scope: number;
}
interface Context {
  readonly vars: Variable[];
  readonly depth: number;
  readonly inLoop: boolean;
  /** What `return` yields here; undefined where it is not allowed. */
  readonly returns?: Type | "void";
  readonly canThrow: boolean;
}
interface Callee {
  readonly name: string;
  readonly params: readonly { type: Type; kind: "value" | "pointer" }[];
  readonly returns: Type;
  readonly run: (args: readonly Value[]) => Value;
}

class Thrown {
  constructor(
    readonly value: Value,
    readonly type: Type,
  ) {}
}
class Returned {
  constructor(readonly value: Value) {}
}
class Yielded extends Returned {}
class Break {}
class Continue {}
class TooLong {}

const typeText = (type: Type): string => {
  if (type === "int") return "int";
  if ("struct" in type)
    return type.arg
      ? `${type.struct.name}<${typeText(type.arg)}>`
      : type.struct.name;
  if ("tuple" in type) return `(${type.tuple.map(typeText).join(", ")})`;
  return `${typeText(type.element)}[${type.length}]`;
};
const sameType = (a: Type, b: Type) => typeText(a) === typeText(b);
const fieldsOf = (type: {
  struct: Struct;
  arg?: Type;
}): { name: string; type: Type }[] => [
  ...(type.struct.parent ? fieldsOf({ struct: type.struct.parent }) : []),
  ...type.struct.fields.map((field) => ({
    name: field.name,
    type: field.type === "T" ? type.arg! : field.type,
  })),
];
const owns = (type: Type): boolean => {
  if (type === "int") return false;
  if ("element" in type) return owns(type.element);
  if ("tuple" in type) return type.tuple.some(owns);
  for (let at: Struct | undefined = type.struct; at; at = at.parent)
    if (at.tag) return true;
  return fieldsOf(type).some((field) => owns(field.type));
};

export function generateOwnershipProgram(
  rng: () => number,
  options: { wasm?: boolean; modules?: boolean } = {},
): GeneratedProgram {
  for (;;) {
    try {
      return generateProgram(rng, options);
    } catch (error) {
      // The program would print too much; the next one differs.
      if (!(error instanceof TooLong)) throw error;
    }
  }
}

function generateProgram(
  rng: () => number,
  options: { wasm?: boolean; modules?: boolean },
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;

  // ---- The machine -------------------------------------------------------

  const output: string[] = [];
  let steps = 0;
  const emit = (line: string) => {
    output.push(line);
    if (output.length > 700) throw new TooLong();
  };
  const destroy = (value: Value): void => {
    if (typeof value === "number") return;
    const { type, items } = value;
    if ("struct" in type) {
      for (let at: Struct | undefined = type.struct; at; at = at.parent) {
        if (!at.tag) continue;
        if (at.noisy) emit(`n${items[0] as number}`);
        emit(`-${at.tag}${items[0] as number}`);
      }
    }
    for (const item of [...items].reverse()) destroy(item);
  };

  /** Temporaries of the full expressions being evaluated, innermost last. */
  const temporaries: { value: Aggregate; released: boolean }[][] = [];
  const borrow = (value: Aggregate) => {
    const entry = { value, released: false };
    temporaries.at(-1)!.push(entry);
    return entry;
  };
  /** Runs one full expression; `keep` takes its temporaries if it succeeds. */
  const full = <V>(
    run: () => V,
    keep?: (cleanups: (() => void)[]) => void,
  ): V => {
    const own: (typeof temporaries)[number] = [];
    const clean = own.map.bind(own);
    temporaries.push(own);
    let kept = false;
    try {
      const result = run();
      kept = keep !== undefined;
      return result;
    } finally {
      temporaries.pop();
      const cleanups = clean((entry) => () => {
        if (!entry.released) destroy(entry.value);
      });
      if (kept) keep!(cleanups);
      else for (const cleanup of cleanups.reverse()) cleanup();
    }
  };
  /** Evaluates operands in order; earlier ones are safe if a later throws. */
  const operands = (frame: Frame, exprs: readonly Expr[]): Value[] => {
    const held: { released: boolean }[] = [];
    const values = exprs.map((expr) => {
      const value = expr.run(frame);
      if (typeof value !== "number" && FRESH.has(expr))
        held.push(borrow(value));
      return value;
    });
    for (const entry of held) entry.released = true;
    return values;
  };
  const bind = (frame: Frame, name: string, value: Value): Cell => {
    const cell = { value, moved: false };
    frame.vars.set(name, cell);
    frame.scopes.at(-1)!.push(() => {
      if (!cell.moved) destroy(cell.value);
    });
    return cell;
  };
  const initialize = (frame: Frame, name: string, source: Expr): void => {
    const value = full(() => source.run(frame));
    bind(frame, name, value);
  };
  const runBlock = (
    frame: Frame,
    body: readonly Stmt[],
    enter?: () => void,
  ): void => {
    const scope: (() => void)[] = [];
    frame.scopes.push(scope);
    let leaving: { signal: unknown } | undefined;
    const attempt = (run: () => void) => {
      try {
        run();
      } catch (signal) {
        if (signal instanceof TooLong) throw signal;
        leaving = { signal };
      }
    };
    attempt(() => {
      enter?.();
      for (const statement of body) {
        if (++steps > 4000) throw new TooLong();
        statement.run(frame);
      }
    });
    // A `defer` that throws replaces the pending exit; the rest still runs.
    for (const cleanup of scope.reverse()) attempt(cleanup);
    frame.scopes.pop();
    if (leaving) throw leaving.signal;
  };

  // ---- Declarations ------------------------------------------------------

  /** Expressions that make a new value, which somebody has to destroy. */
  const FRESH = new WeakSet<object>();
  const fresh = (
    text: string,
    run: (frame: Frame) => Aggregate,
  ): Expr<Aggregate> => {
    const expr = { text, run };
    FRESH.add(expr);
    return expr;
  };
  const declarations: string[] = [];
  const callees: Callee[] = [];
  let names = 0;
  const unique = (prefix: string) => `${prefix}${names++}`;

  const leaves: Struct[] = [];
  const structs: Struct[] = [];
  const addLeaf = (parent?: Struct) => {
    const index = structs.length;
    const declares = !parent || chance(0.6);
    const struct: Struct = {
      name: `R${index}`,
      parent,
      fields: parent
        ? [{ name: `x${index}`, type: "int" }]
        : [{ name: "id", type: "int" }],
      tag: declares ? "abcdefgh"[index] : undefined,
      noisy: declares && chance(0.2),
    };
    structs.push(struct);
    leaves.push(struct);
    const self = struct.name;
    const marked = parent && chance(0.3) ? "" : "    @[auto_destroy]\n";
    const body = [
      ...(struct.noisy
        ? [
            `try { throw this.id; } catch (inner: int) { printf("n%d\\n", inner); }`,
          ]
        : []),
      `printf("-${struct.tag}%d\\n", this.id);`,
    ];
    const literal = (id: string) =>
      `${self} { ${fieldsOf({ struct })
        .map((field, i) => `${field.name}: ${i === 0 ? id : `${id} + ${i}`}`)
        .join(", ")} }`;
    declarations.push(
      `struct ${self}${parent ? ` : ${parent.name}` : ""} {\n${struct.fields
        .map((field) => `    ${field.name}: int,\n`)
        .join(
          "",
        )}${struct.tag ? `${marked}    frame destroy(this: *${self}) {\n${body.map((line) => `        ${line}\n`).join("")}    }\n` : ""}${
        parent
          ? ""
          : `    frame get(this: *${self}) ret int {\n        return this.id;\n    }\n    frame poke(this: *${self}, k: int) ret int {\n        this.id = this.id + k;\n        return this.id;\n    }\n`
      }    frame take${index}(this: ${self}, k: int) ret int {\n        return this.id + k;\n    }\n    frame next${index}(this: *${self}) ret ${self} {\n        return make${index}(this.id + 1);\n    }\n}`,
      `frame make${index}(id: int) ret ${self} {\n    printf("+${index}:%d\\n", id);\n    return ${literal("id")};\n}`,
    );
  };
  const make = (struct: Struct, id: number): Aggregate => ({
    type: { struct },
    items: fieldsOf({ struct }).map((_, i) => (id + i) | 0),
  });
  const indexOf = (struct: Struct) => structs.indexOf(struct);
  addLeaf();
  for (let i = int(0, 2); i > 0; i--)
    addLeaf(chance(0.5) ? pick(leaves) : undefined);
  const box: Struct = {
    name: "Box",
    generic: true,
    fields: [
      { name: "v", type: "T" },
      { name: "n", type: "int" },
    ],
  };
  declarations.push(
    "struct Box<T> {\n    v: T,\n    n: int,\n    frame ref(this: *Box<T>) ret *T {\n        return &this.v;\n    }\n    frame num(this: *Box<T>) ret int {\n        return this.n;\n    }\n}",
    "frame pass<T>(value: T) ret T {\n    return value;\n}",
    "frame apply<T>(make: Lambda<T>(int), value: int) ret T {\n    return make(value);\n}",
  );
  const leafType = (): Type => ({ struct: pick(leaves) });
  const ownedType = (depth = 2): Type => {
    const roll = rng();
    if (depth === 0 || roll < 0.45) return leafType();
    if (roll < 0.7 && structs.length > leaves.length)
      return { struct: pick(structs.filter((s) => !leaves.includes(s))) };
    if (roll < 0.8) {
      const arg = ownedType(depth - 1);
      // `ref` returns a `*T`, and a pointer to a tuple does not exist.
      return "tuple" in (arg as object) ? arg : { struct: box, arg };
    }
    if (roll < 0.93) return { element: ownedType(0), length: int(1, 3) };
    return { tuple: [ownedType(0), "int"] };
  };
  for (let i = int(1, 2); i > 0; i--) {
    const index = structs.length;
    const tag = chance(0.5) ? "abcdefgh"[index] : undefined;
    const fields = [
      { name: "id", type: "int" as Type },
      ...Array.from({ length: int(1, 2) }, (_, f) => ({
        name: `f${f}`,
        type: ownedType(1),
      })),
    ];
    const struct: Struct = { name: `H${index}`, fields, tag };
    declarations.push(
      `struct ${struct.name} {\n${fields.map((field) => `    ${field.name}: ${typeText(field.type)},\n`).join("")}${
        tag
          ? `    @[auto_destroy]\n    frame destroy(this: *${struct.name}) {\n        printf("-${tag}%d\\n", this.id);\n    }\n`
          : ""
      }    frame peek(this: *${struct.name}, k: int) ret int {\n        return this.id * k;\n    }\n}`,
    );
    structs.push(struct);
  }

  // ---- Expressions -------------------------------------------------------

  const literal = (value: number): Expr<number> => ({
    text: value < 0 ? `(${value})` : `${value}`,
    run: () => value,
  });
  const asNumber = (expr: Expr): Expr<number> => expr as Expr<number>;

  /** A place inside `type` at `text`: itself, a field or an element. */
  const descend = (
    type: Type,
    text: string,
    run: (frame: Frame) => Value,
    stop = 0.4,
  ): { type: Type; text: string; run: (frame: Frame) => Value } => {
    if (type === "int" || chance(stop)) return { type, text, run };
    const choices: { type: Type; text: string; index: number }[] =
      "struct" in type
        ? fieldsOf(type).map((field, index) => ({
            type: field.type,
            text: `${text}.${field.name}`,
            index,
          }))
        : "tuple" in type
          ? type.tuple.map((item, index) => ({
              type: item,
              text: `${text}.${index}`,
              index,
            }))
          : Array.from({ length: type.length }, (_, index) => ({
              type: type.element,
              text: `${text}[${index}]`,
              index,
            }));
    const next = pick(choices);
    return descend(
      next.type,
      next.text,
      (frame) => (run(frame) as Aggregate).items[next.index]!,
      stop,
    );
  };
  /** Existing storage reachable from a variable, of a kind `accept` takes. */
  const place = (
    context: Context,
    accept: (type: Type) => boolean,
  ): { type: Type; expr: Expr } | undefined => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const candidates = context.vars.filter(
        (variable) => variable.type !== "int" || accept("int"),
      );
      if (candidates.length === 0) return undefined;
      const variable = pick(candidates);
      const read = (frame: Frame) => frame.vars.get(variable.name)!.value;
      let found: ReturnType<typeof descend>;
      if (variable.kind === "slice") {
        const { element, length } = variable.type as {
          element: Type;
          length: number;
        };
        const index = int(0, length - 1);
        found = descend(
          element,
          `${variable.name}[${index}]`,
          (frame) => (read(frame) as Aggregate).items[index]!,
        );
      } else if (variable.kind === "pointer") {
        // The pointer itself is not a value of the type it points to.
        found = descend(variable.type, variable.name, read, 0);
      } else found = descend(variable.type, variable.name, read);
      if (accept(found.type))
        return {
          type: found.type,
          expr: { text: found.text, run: found.run },
        };
    }
    return undefined;
  };

  const deeper = (context: Context): Context => ({
    ...context,
    depth: context.depth - 1,
  });
  const call = (
    context: Context,
    callee: Callee,
  ): Expr & { callee: Callee } => {
    const args = callee.params.map((param): Expr => {
      if (param.kind === "pointer") {
        const target = place(context, (type) => sameType(type, param.type));
        if (
          target &&
          !context.vars.some(
            ({ kind, name }) => kind === "pointer" && target.expr.text === name,
          )
        )
          return { text: `&${target.expr.text}`, run: target.expr.run };
        const { name } = pick(
          context.vars.filter(
            (variable) =>
              variable.kind === "value" && sameType(variable.type, param.type),
          ),
        );
        return {
          text: `&${name}`,
          run: (frame) => frame.vars.get(name)!.value,
        };
      }
      return valueOf(context, param.type);
    });
    const expr = {
      text: `${callee.name}(${args.map((arg) => arg.text).join(", ")})`,
      run: (frame: Frame) => callee.run(operands(frame, args)),
      callee,
    };
    if (callee.returns !== "int") FRESH.add(expr);
    return expr;
  };
  const callable = (context: Context, returns: (type: Type) => boolean) =>
    callees.filter(
      (callee) =>
        returns(callee.returns) &&
        callee.params.every(
          (param) =>
            param.kind === "value" ||
            context.vars.some(
              (variable) =>
                variable.kind === "value" &&
                sameType(variable.type, param.type),
            ),
        ),
    );

  /** A match or conditional choosing between values of one type. */
  const choose = (
    context: Context,
    value: (context: Context) => Expr,
  ): Expr => {
    const inner = deeper(context);
    if (chance(0.5)) {
      const test = condition(inner);
      const [yes, no] = [value(inner), value(inner)];
      return {
        text: `(${test.text} ? ${yes.text} : ${no.text})`,
        run: (frame) => (test.run(frame) ? yes : no).run(frame),
      };
    }
    const subject = integer(inner);
    const arms = Array.from({ length: int(1, 2) }, (_, index) => ({
      pattern: index + int(0, 2) * 3,
      arm: matchArm(context, value),
    }));
    const last = matchArm(context, value);
    return {
      text: `match (${subject.text}) { ${arms
        .map(({ pattern, arm }) => `${pattern} => ${arm.text}, `)
        .join("")}_ => ${last.text} }`,
      run: (frame) => {
        const key = subject.run(frame);
        const taken = arms.find(({ pattern }) => pattern === key)?.arm ?? last;
        return taken.run(frame);
      },
    };
  };
  /** An arm's value, or a block that returns it. */
  const matchArm = (
    context: Context,
    value: (context: Context) => Expr,
  ): Expr => {
    const inner = deeper(context);
    if (inner.depth <= 0 || chance(0.6)) return value(inner);
    const scoped: Context = {
      ...inner,
      vars: [...inner.vars],
      returns: undefined,
    };
    const body = statements(scoped, int(0, 2));
    const result = value(scoped);
    const statement: Stmt = {
      text: `return ${result.text};`,
      run: (frame) => {
        throw new Yielded(full(() => result.run(frame)));
      },
    };
    const last = body.at(-1);
    const all = last && JUMPS.has(last) ? body : [...body, statement];
    return {
      text: `{\n${all.map((item) => item.text).join("\n")}\n}`,
      run: (frame) => {
        try {
          runBlock(frame, all);
        } catch (signal) {
          if (signal instanceof Yielded) return signal.value;
          throw signal;
        }
        throw new Error("match arm without a value");
      },
    };
  };

  const integer = (context: Context): Expr<number> => {
    const inner = deeper(context);
    if (context.depth <= 0 || chance(0.2)) {
      const found = chance(0.6)
        ? place(context, (type) => type === "int")
        : undefined;
      return found ? asNumber(found.expr) : literal(int(0, 9));
    }
    if (chance(0.06)) return asNumber(lambda(context, "int"));
    switch (int(0, 9)) {
      case 0: {
        const found = place(context, (type) => type === "int");
        return found ? asNumber(found.expr) : literal(int(0, 9));
      }
      case 1: {
        const [a, b] = [integer(inner), integer(inner)];
        const sign = pick(["+", "-"] as const);
        return {
          text: `(${a.text} ${sign} ${b.text})`,
          run: (frame) => {
            const left = a.run(frame);
            const right = b.run(frame);
            return (sign === "+" ? left + right : left - right) | 0;
          },
        };
      }
      case 2:
      case 3:
        return method(inner, borrowed(inner));
      case 4: {
        // A part of something nobody keeps.
        const type = ownedType();
        const source = owned(inner, type);
        const part = descend(
          type,
          "",
          (frame) => {
            const value = source.run(frame);
            borrow(value);
            return value;
          },
          0,
        );
        const text =
          source.text.startsWith("match") || source.text.includes(" { ")
            ? `(${source.text})`
            : source.text;
        return { text: `${text}${part.text}`, run: part.run as never };
      }
      case 5: {
        const struct = pick(leaves);
        const source = owned(inner, { struct });
        const k = integer(inner);
        return {
          text: `${receiver(source.text)}.take${indexOf(struct)}(${k.text})`,
          run: (frame) => {
            const [value, amount] = operands(frame, [source, k]);
            const result =
              ((value as Aggregate).items[0] as number) + (amount as number);
            destroy(value!);
            return result | 0;
          },
        };
      }
      case 6: {
        const functions = callable(context, (type) => type === "int");
        if (functions.length === 0) return literal(int(0, 9));
        return asNumber(call(inner, pick(functions)));
      }
      case 7:
      case 8:
        return asNumber(choose(inner, integer));
      default:
        return method(inner, borrowed(inner));
    }
  };
  const receiver = (text: string) =>
    /^[\w.[\]]+(\(.*\))?$/s.test(text) && !text.startsWith("match")
      ? text
      : `(${text})`;
  /** A place, or a new value that is destroyed with the statement. */
  const borrowed = (context: Context): { type: Type; expr: Expr } => {
    const accept = (type: Type) => type !== "int" && "struct" in type;
    const found = chance(0.5) ? place(context, accept) : undefined;
    if (found) return found;
    let type = ownedType();
    while (!accept(type)) type = ownedType();
    const source = owned(context, type);
    return {
      type,
      expr: {
        text: receiver(source.text),
        run: (frame) => {
          const value = source.run(frame);
          borrow(value);
          return value;
        },
      },
    };
  };
  /** A method call with a pointer receiver that gives an integer. */
  const method = (
    context: Context,
    { type, expr }: { type: Type; expr: Expr },
  ): Expr<number> => {
    const { struct, arg } = type as { struct: Struct; arg?: Type };
    if (struct === box) {
      if (arg !== "int" && "struct" in arg! && chance(0.6))
        return method(context, {
          type: arg,
          expr: {
            text: `${expr.text}.ref()`,
            run: (frame) => (expr.run(frame) as Aggregate).items[0]!,
          },
        });
      return {
        text: `${expr.text}.num()`,
        run: (frame) => (expr.run(frame) as Aggregate).items[1] as number,
      };
    }
    if (leaves.includes(struct) && chance(0.4))
      return {
        text: `${expr.text}.get()`,
        run: (frame) => (expr.run(frame) as Aggregate).items[0] as number,
      };
    const k = integer(deeper(context));
    const pokes = leaves.includes(struct);
    return {
      text: `${expr.text}.${pokes ? "poke" : "peek"}(${k.text})`,
      run: (frame) => {
        const target = expr.run(frame) as Aggregate;
        const amount = k.run(frame);
        const id = target.items[0] as number;
        if (!pokes) return Math.imul(id, amount);
        target.items[0] = (id + amount) | 0;
        return target.items[0];
      },
    };
  };

  const condition = (context: Context): Expr<boolean> => {
    const inner = deeper(context);
    if (context.depth > 0 && chance(0.25)) {
      const [a, b] = [condition(inner), condition(inner)];
      const and = chance(0.5);
      return {
        text: `(${a.text} ${and ? "&&" : "||"} ${b.text})`,
        run: (frame) =>
          and ? a.run(frame) && b.run(frame) : a.run(frame) || b.run(frame),
      };
    }
    const operator = pick(["<", ">", "==", "!="] as const);
    const [a, b] = [integer(inner), integer(inner)];
    return {
      text: `(${a.text} ${operator} ${b.text})`,
      run: (frame) => {
        const left = a.run(frame);
        const right = b.run(frame);
        return operator === "<"
          ? left < right
          : operator === ">"
            ? left > right
            : (left === right) === (operator === "==");
      },
    };
  };

  /**
   * A lambda that is called where it is written, or by `apply`. It captures the
   * integers and pointers around it; capturing an owning value would copy it.
   */
  const lambda = (context: Context, returns: Type): Expr => {
    const applied = chance(0.3);
    const params = Array.from({ length: applied ? 1 : int(0, 2) }, () => ({
      name: unique("_q"),
      type: applied || chance(0.4) ? ("int" as const) : ownedType(1),
      kind: "value" as const,
      scope: scopeDepth + 1,
    }));
    const captured = context.vars
      .filter(({ type, kind }) => type === "int" || kind === "pointer")
      .map((variable) => ({ ...variable, scope: -1 }));
    const inside: Context = {
      vars: [...captured, ...params],
      depth: Math.min(1, context.depth - 1),
      inLoop: false,
      returns,
      canThrow: context.canThrow,
    };
    const body = statements(inside, int(0, 2));
    if (body.length === 0 || !JUMPS.has(body.at(-1)!))
      body.push(returnStatement(inside, returns));
    const args = params.map(({ type }) => valueOf(deeper(context), type));
    const text = `|${params
      .map(({ name, type }) => `${name}: ${typeText(type)}`)
      .join(", ")}| ret ${typeText(returns)} ${blockText(body)}`;
    const list = args.map((arg) => arg.text).join(", ");
    return {
      text: applied
        ? `apply<${typeText(returns)}>(${text}, ${list})`
        : `(${text})(${list})`,
      run: (frame) => {
        const values = operands(frame, args);
        return runFunction((own) => {
          for (const { name } of captured)
            own.vars.set(name, frame.vars.get(name)!);
          params.forEach(({ name }, index) => bind(own, name, values[index]!));
        }, body);
      },
    };
  };

  /** A new value of an owning type. */
  const owned = (context: Context, type: Type): Expr<Aggregate> => {
    const inner = deeper(context);
    if (context.depth > 0) {
      if (chance(0.12)) {
        const choice = choose(context, (at) => owned(at, type));
        return fresh(choice.text, choice.run as never);
      }
      const functions = callable(context, (returns) => sameType(returns, type));
      if (functions.length > 0 && chance(0.4))
        return call(inner, pick(functions)) as never;
      if (chance(0.1)) {
        const source = owned(inner, type);
        return fresh(`pass<${typeText(type)}>(${source.text})`, source.run);
      }
      if (chance(0.08)) {
        const made = lambda(context, type);
        return fresh(made.text, made.run as never);
      }
    }
    if (type === "int") throw new Error("an integer owns nothing");
    if ("struct" in type && leaves.includes(type.struct)) {
      const { struct } = type;
      const index = indexOf(struct);
      if (context.depth > 0 && chance(0.15)) {
        // Made by a method of a borrowed value.
        const from = place(context, (found) => sameType(found, type))?.expr;
        const source = from ?? owned(inner, type);
        return fresh(
          `${from ? from.text : receiver(source.text)}.next${index}()`,
          (frame) => {
            const value = source.run(frame) as Aggregate;
            if (!from) borrow(value);
            const id = ((value.items[0] as number) + 1) | 0;
            emit(`+${index}:${id}`);
            return make(struct, id);
          },
        );
      }
      const id = integer(inner);
      return fresh(`make${index}(${id.text})`, (frame) => {
        const value = id.run(frame);
        emit(`+${index}:${value}`);
        return make(struct, value);
      });
    }
    const types =
      "struct" in type
        ? fieldsOf(type).map((field) => field.type)
        : "tuple" in type
          ? type.tuple
          : Array.from({ length: type.length }, () => type.element);
    const items = types.map((item) => valueOf(inner, item));
    const texts = items.map((item) => item.text);
    return fresh(
      "struct" in type
        ? `${typeText(type)} { ${fieldsOf(type)
            .map((field, index) => `${field.name}: ${texts[index]}`)
            .join(", ")} }`
        : "tuple" in type
          ? `(${texts.join(", ")})`
          : `[${texts.join(", ")}]`,
      (frame) => ({ type, items: operands(frame, items) }),
    );
  };
  const valueOf = (context: Context, type: Type): Expr =>
    type === "int" ? integer(context) : owned(context, type);

  // ---- Statements --------------------------------------------------------

  const block = (
    context: Context,
    count: number,
    extra: Partial<Context> = {},
  ): Stmt[] =>
    statements(
      {
        ...context,
        depth: context.depth - 1,
        vars: [...context.vars],
        ...extra,
      },
      count,
    );
  const blockText = (body: readonly Stmt[]) =>
    `{\n${body.map((statement) => statement.text).join("\n")}\n}`;
  let scopeDepth = 0;
  const statements = (context: Context, count: number): Stmt[] => {
    scopeDepth++;
    const result: Stmt[] = [];
    while (result.length < count) {
      result.push(statement(context));
      if (leaves.length > 0 && JUMPS.has(result.at(-1)!)) break;
    }
    scopeDepth--;
    return result;
  };
  /** Statements after which control never continues. */
  const JUMPS = new WeakSet<Stmt>();
  const jump = (text: string, run: (frame: Frame) => void): Stmt => {
    const result = { text, run };
    JUMPS.add(result);
    return result;
  };

  const statement = (context: Context): Stmt => {
    const { vars, depth } = context;
    const addLocal = (type: Type, kind: Variable["kind"] = "value") => {
      const name = unique("_v");
      vars.push({ name, type, kind, scope: scopeDepth });
      return name;
    };
    const roll = int(0, depth > 0 ? 25 : 9);
    switch (roll) {
      case 0:
      case 1:
      case 2: {
        const value = integer(context);
        return {
          text: `printf("=%d\\n", ${value.text});`,
          run: (frame) => {
            // `printf` has returned before the temporaries are destroyed.
            full(() => emit(`=${value.run(frame)}`));
          },
        };
      }
      case 3:
      case 4:
      case 5:
      case 6: {
        const type = ownedType();
        const value = owned(context, type);
        const name = addLocal(type);
        return {
          text: `local ${name}: ${typeText(type)} = ${value.text};`,
          run: (frame) => initialize(frame, name, value),
        };
      }
      case 7: {
        const value = integer(context);
        const name = addLocal("int");
        return {
          text: `local ${name}: int = ${value.text};`,
          run: (frame) => initialize(frame, name, value),
        };
      }
      case 8: {
        // Nobody keeps this value.
        let value = owned(context, ownedType());
        while (!/^\w+(<.*>)?\(/s.test(value.text))
          value = owned({ ...context, depth: 1 }, leafType());
        return {
          text: `${value.text};`,
          run: (frame) => {
            full(() => borrow(value.run(frame)));
          },
        };
      }
      case 9: {
        const targets = vars.filter(
          (variable) =>
            variable.type !== "int" &&
            variable.kind === "value" &&
            "struct" in variable.type &&
            variable.type.struct !== box,
        );
        if (targets.length === 0) return statement(context);
        const { name } = pick(targets);
        const value = integer(context);
        return {
          text: `${name}.id = ${value.text};`,
          run: (frame) => {
            const amount = full(() => value.run(frame));
            (frame.vars.get(name)!.value as Aggregate).items[0] = amount;
          },
        };
      }
      case 10:
      case 11: {
        const test = condition(context);
        const yes = block(context, int(1, 3));
        const no = chance(0.5) ? block(context, int(1, 3)) : undefined;
        return {
          text: `if (${test.text}) ${blockText(yes)}${no ? ` else ${blockText(no)}` : ""}`,
          run: (frame) => {
            if (full(() => test.run(frame))) runBlock(frame, yes);
            else if (no) runBlock(frame, no);
          },
        };
      }
      case 12:
      case 13: {
        const name = unique("_i");
        const count = int(1, 3);
        const test = chance(0.4) ? condition(context) : undefined;
        const step = chance(0.2) ? integer(deeper(context)) : undefined;
        const body = block(
          {
            ...context,
            // The counter is only read, so the loop ends.
            vars: context.vars,
          },
          int(1, 3),
          { inLoop: true },
        );
        return {
          text: `loop (local ${name}: int = 0; ${name} < ${count}${test ? ` && ${test.text}` : ""}; ${name} = ${name} + 1${step ? ` + (${step.text}) * 0` : ""}) ${blockText(body)}`,
          run: (frame) => {
            for (let i = 0; ; i++) {
              if (!full(() => i < count && (!test || test.run(frame)))) break;
              try {
                runBlock(frame, body);
              } catch (signal) {
                if (signal instanceof Break) break;
                if (!(signal instanceof Continue)) throw signal;
              }
              if (step) full(() => step.run(frame));
            }
          },
        };
      }
      case 14: {
        const subject = integer(context);
        const cases = Array.from({ length: int(1, 2) }, (_, index) => ({
          value: index + int(0, 2) * 3,
          body: block(context, int(1, 2), { inLoop: false }),
        }));
        const other = block(context, int(1, 2), { inLoop: false });
        const bodyText = (body: readonly Stmt[]) =>
          `{\n${body.map((item) => item.text).join("\n")}\n${
            body.length > 0 && JUMPS.has(body.at(-1)!) ? "" : "break;\n"
          }}`;
        return {
          text: `switch (${subject.text}) {\n${cases
            .map((item) => `case ${item.value}: ${bodyText(item.body)}\n`)
            .join("")}default: ${bodyText(other)}\n}`,
          run: (frame) => {
            const key = full(() => subject.run(frame));
            runBlock(
              frame,
              cases.find((item) => item.value === key)?.body ?? other,
            );
          },
        };
      }
      case 15:
      case 16:
      case 17:
        return tryStatement(context);
      case 18: {
        if (!context.canThrow) return statement(context);
        const moved = vars.filter(
          (variable) =>
            variable.kind === "value" &&
            variable.type !== "int" &&
            "struct" in variable.type &&
            variable.scope === scopeDepth,
        );
        if (moved.length > 0 && chance(0.4)) {
          const { name, type } = pick(moved);
          return jump(`throw ${name};`, (frame) => {
            const cell = frame.vars.get(name)!;
            cell.moved = true;
            throw new Thrown(cell.value, type);
          });
        }
        const type: Type = chance(0.5) ? "int" : leafType();
        const value = valueOf(context, type);
        return jump(`throw ${value.text};`, (frame) => {
          const thrown = full(() => value.run(frame));
          throw new Thrown(thrown, type);
        });
      }
      case 19: {
        if (!context.inLoop) return statement(context);
        return chance(0.5)
          ? jump("break;", () => {
              throw new Break();
            })
          : jump("continue;", () => {
              throw new Continue();
            });
      }
      case 20:
      case 21: {
        const { returns } = context;
        if (returns === undefined || returns === "void")
          return statement(context);
        return returnStatement(context, returns);
      }
      case 22: {
        const body = [
          ...(chance(0.5)
            ? block(context, 1, {
                depth: 0,
                inLoop: false,
                returns: undefined,
                canThrow: false,
              })
            : []),
          {
            text: `printf("defer\\n");`,
            run: () => emit("defer"),
          },
        ];
        return {
          text: `defer ${blockText(body)}`,
          run: (frame) => {
            frame.scopes.at(-1)!.push(() => runBlock(frame, body));
          },
        };
      }
      case 23: {
        // A slice of a new array lives as long as the block.
        const type: Type = { element: leafType(), length: int(1, 3) };
        const items = Array.from({ length: type.length }, () =>
          owned(deeper(context), type.element),
        );
        const name = addLocal(type, "slice");
        return {
          text: `local ${name}: ${typeText(type.element)}[] = [${items.map((item) => item.text).join(", ")}];`,
          run: (frame) => {
            full(
              () => {
                const value = { type, items: operands(frame, items) };
                borrow(value);
                frame.vars.set(name, { value, moved: true });
              },
              (cleanups) => frame.scopes.at(-1)!.push(...cleanups),
            );
          },
        };
      }
      case 24: {
        const subject = integer(context);
        const arms = Array.from({ length: int(1, 2) }, (_, index) => ({
          pattern: index + int(0, 2) * 3,
          body: block(context, int(1, 2)),
        }));
        const other = block(context, int(0, 2));
        return {
          text: `match (${subject.text}) {\n${arms
            .map(({ pattern, body }) => `${pattern} => ${blockText(body)},\n`)
            .join("")}_ => ${blockText(other)},\n};`,
          run: (frame) => {
            full(() => {
              const key = subject.run(frame);
              runBlock(
                frame,
                arms.find(({ pattern }) => pattern === key)?.body ?? other,
              );
            });
          },
        };
      }
      default: {
        const body = block(context, int(1, 3));
        return { text: blockText(body), run: (frame) => runBlock(frame, body) };
      }
    }
  };
  const returnStatement = (context: Context, returns: Type): Stmt => {
    const moved = context.vars.filter(
      (variable) =>
        variable.kind === "value" && sameType(variable.type, returns),
    );
    if (returns !== "int" && moved.length > 0 && chance(0.5)) {
      const { name } = pick(moved);
      return jump(`return ${name};`, (frame) => {
        const cell = frame.vars.get(name)!;
        cell.moved = true;
        throw new Returned(cell.value);
      });
    }
    const value = valueOf(context, returns);
    return jump(`return ${value.text};`, (frame) => {
      throw new Returned(full(() => value.run(frame)));
    });
  };
  const tryStatement = (context: Context): Stmt => {
    const body = block(context, int(1, 4), { canThrow: true });
    const types: (Type | undefined)[] = [
      ...(chance(0.8) ? ["int" as const] : []),
      ...leaves.filter(() => chance(0.6)).map((struct): Type => ({ struct })),
      ...(context.canThrow && chance(0.3) ? [] : [undefined]),
    ];
    if (types.length === 0) types.push(undefined);
    const clauses = types.map((type) => {
      const name = unique("_e");
      const vars = [
        ...context.vars,
        ...(type ? [{ name, type, kind: "value" as const, scope: -1 }] : []),
      ];
      return { type, name, body: block(context, int(0, 2), { vars }) };
    });
    return {
      text: `try ${blockText(body)}${clauses
        .map(
          ({ type, name, body: handler }) =>
            ` catch ${type ? `(${name}: ${typeText(type)}) ` : ""}${blockText([
              { text: `printf("caught\\n");`, run: () => {} },
              ...handler,
            ])}`,
        )
        .join("")}`,
      run: (frame) => {
        try {
          runBlock(frame, body);
        } catch (signal) {
          if (!(signal instanceof Thrown)) throw signal;
          const clause = clauses.find(
            ({ type }) => !type || sameType(type, signal.type),
          );
          if (!clause) throw signal;
          const { name, type, body: handler } = clause;
          // Nothing can use a value the clause does not name.
          if (!type) destroy(signal.value);
          runBlock(
            frame,
            [{ text: "", run: () => emit("caught") }, ...handler],
            type ? () => void bind(frame, name, signal.value) : undefined,
          );
        }
      },
    };
  };

  // ---- Functions and main ------------------------------------------------

  const runFunction = (
    enter: (frame: Frame) => void,
    body: readonly Stmt[],
  ) => {
    const frame: Frame = { vars: new Map(), scopes: [] };
    try {
      runBlock(frame, body, () => enter(frame));
    } catch (signal) {
      if (signal instanceof Returned) return signal.value;
      throw signal;
    }
    return 0;
  };
  for (let count = int(2, 4); count > 0; count--) {
    const name = unique("fun");
    const params = Array.from({ length: int(0, 3) }, () => {
      const kind = chance(0.3) ? ("pointer" as const) : ("value" as const);
      const type: Type = kind === "value" && chance(0.4) ? "int" : ownedType(1);
      return { name: unique("_p"), type, kind };
    }).filter(
      ({ kind, type }) =>
        kind === "value" || (type !== "int" && "struct" in type),
    );
    const returns = chance(0.5) ? "int" : ownedType();
    const context: Context = {
      vars: params.map((param) => ({ ...param, scope: scopeDepth + 1 })),
      depth: 2,
      inLoop: false,
      returns,
      canThrow: chance(0.7),
    };
    const body = statements(context, int(1, 4));
    if (!JUMPS.has(body.at(-1)!)) body.push(returnStatement(context, returns));
    declarations.push(
      `frame ${name}(${params
        .map(
          (param) =>
            `${param.name}: ${param.kind === "pointer" ? "*" : ""}${typeText(param.type)}`,
        )
        .join(", ")}) ret ${typeText(returns)} ${blockText(body)}`,
    );
    callees.push({
      name,
      params,
      returns,
      run: (args) =>
        runFunction(
          (frame) =>
            params.forEach((param, index) => {
              const cell = bind(frame, param.name, args[index]!);
              if (param.kind === "pointer") cell.moved = true;
            }),
          body,
        ),
    });
  }

  const context: Context = {
    vars: [],
    depth: 3,
    inLoop: false,
    canThrow: false,
  };
  const body: Stmt[] = [];
  for (let count = int(3, 6); count > 0; count--) {
    const guarded = block(context, int(2, 5), { canThrow: true, depth: 3 });
    body.push({
      text: `try ${blockText(guarded)} catch {\nprintf("lost\\n");\n}`,
      run: (frame) => {
        try {
          runBlock(frame, guarded);
        } catch (signal) {
          if (!(signal instanceof Thrown)) throw signal;
          destroy(signal.value);
          emit("lost");
        }
      },
    });
  }
  runFunction(() => {}, body);

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    "extern printf(fmt: string, ...);",
  ];
  const texts = [
    ...declarations,
    `frame main() ret int {\n${body.map((item) => item.text).join("\n")}\nreturn 0;\n}`,
  ];
  const expectations = output.map((line) => `${EXPECT_MARKER}${line}`);
  return {
    source: options.modules
      ? splitIntoModules(texts, expectations.join("\n"), rng, header)
      : `${[...header, ...texts, ...expectations].join("\n")}\n`,
    expectedStdout: output.map((line) => `${line}\n`).join(""),
  };
}
