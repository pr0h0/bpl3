/**
 * Random programs around functions as values, with an exact output oracle.
 *
 * Lambdas capture copies of what they use, deferred blocks use the variables
 * themselves, and bound methods borrow their receiver. The programs keep such
 * values in locals, struct fields, arrays, tuples and enums, pass them to and
 * return them from functions, and reuse a few names everywhere, so that a
 * capture of the wrong variable, or of the right one at the wrong time,
 * changes the output.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

/**
 * `F0` and `F1` are lambdas without and with a `long` parameter, `FP` takes a
 * point, and `FF` returns an `F1`.
 */
type Kind =
  | "long"
  | "int"
  | "point"
  | "F0"
  | "F1"
  | "FP"
  | "FF"
  | "holder"
  | "maybe"
  | "pair"
  | "array"
  | "pointer";

const TYPES: Record<Kind, string> = {
  long: "long",
  int: "int",
  point: "Point",
  F0: "Lambda<long>()",
  F1: "Lambda<long>(long)",
  FP: "Lambda<long>(Point)",
  FF: "Lambda<Lambda<long>(long)>(long)",
  holder: "Holder",
  maybe: "Maybe<Lambda<long>(long)>",
  pair: "(Lambda<long>(long), long)",
  array: "Lambda<long>(long)[2]",
  pointer: "*long",
};

interface Cell {
  value: Value;
}
interface Point {
  x: bigint;
  y: bigint;
}
type Callable = (...args: Value[]) => Value;
type Value = bigint | Point | Callable | Cell | readonly Value[] | undefined;

interface Code<T = void> {
  readonly text: string;
  readonly run: (cells: Map<string, Cell>) => T;
}
type Expression = Code<Value>;
/** Runs a statement; a value means that the function returned it. */
type Statement = Code<Value | undefined>;

interface Variable {
  readonly kind: Kind;
  /** Captured variables cannot be assigned. */
  readonly writable: boolean;
  /** It refers to storage of this function, so it must not leave it. */
  readonly borrowed: boolean;
}
type Scope = ReadonlyMap<string, Variable>;

const NAMES = ["_a", "_b", "_c", "_d", "_e"];
const MAX_STEPS = 20000;

const wrap = (value: bigint) => BigInt.asIntN(64, value);
const wrapInt = (value: bigint) => BigInt.asIntN(32, value);
/** Structs are values: storing one copies it. */
const copy = (value: Value): Value =>
  value !== undefined && typeof value === "object" && "x" in value
    ? { x: value.x, y: value.y }
    : value;

class TooLong extends Error {}
class Thrown extends Error {
  constructor(readonly value: bigint) {
    super("thrown");
  }
}

export function generateClosureProgram(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean } = {},
): GeneratedProgram {
  for (;;) {
    try {
      return generateOnce(rng, options);
    } catch (error) {
      if (!(error instanceof TooLong)) throw error;
    }
  }
}

function generateOnce(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean },
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;

  const output: string[] = [];
  let steps = 0;
  const step = (): void => {
    if (++steps > MAX_STEPS) throw new TooLong();
  };
  let printCount = 0;
  const totals: Cell[] = [{ value: 1n }, { value: 2n }];

  const long = (expression: Expression, cells: Map<string, Cell>): bigint =>
    expression.run(cells) as bigint;
  const named = (scope: Scope, ...kinds: Kind[]): string[] =>
    [...scope].flatMap(([name, { kind }]) =>
      kinds.includes(kind) ? [name] : [],
    );
  const literal = (): Expression => {
    const value = BigInt(int(-20, 99));
    return { text: `cast<long>(${value})`, run: () => value };
  };
  const read = (name: string): Expression => ({
    text: name,
    run: (cells) => copy(cells.get(name)!.value),
  });

  /** What a lambda, or a block inside it, sees of the variables around it. */
  const captured = (scope: Scope, escapes: boolean): Scope =>
    new Map(
      [...scope]
        .filter(([, variable]) => !escapes || !variable.borrowed)
        .map(([name, variable]) => [name, { ...variable, writable: false }]),
    );

  /** A lambda; one that stays in this function may use borrowed variables. */
  const lambda = (
    parameters: readonly Kind[],
    result: "long" | "F1",
    scope: Scope,
    depth: number,
    escapes: boolean,
  ): Expression => {
    const names = [...NAMES].sort(() => rng() - 0.5);
    const own = parameters.map((kind) => ({ kind, name: names.pop()! }));
    const inner = new Map(captured(scope, escapes));
    for (const { kind, name } of own)
      inner.set(name, { kind, writable: true, borrowed: false });
    const body = functionBody(
      inner,
      result,
      depth - 1,
      own.map(({ name }) => name),
    );
    return {
      text: `|${own.map(({ kind, name }) => `${name}: ${TYPES[kind]}`).join(", ")}| ret ${TYPES[result]} ${body.text}`,
      run: (cells) => {
        // The copies are taken now, and every call starts from them.
        const copies = [...cells].map(
          ([name, cell]) => [name, copy(cell.value)] as const,
        );
        return (...args) => {
          step();
          const local = new Map<string, Cell>(
            copies.map(([name, value]) => [name, { value: copy(value) }]),
          );
          own.forEach(({ name }, index) =>
            local.set(name, { value: copy(args[index]) }),
          );
          return body.run(local);
        };
      },
    };
  };

  const functionBody = (
    scope: Scope,
    result: "long" | "F1",
    depth: number,
    parameters: readonly string[],
  ): Expression => {
    const block = statements(
      scope,
      int(0, depth > 1 ? 5 : 2),
      depth,
      result,
      parameters,
    );
    const value = expression(result, block.scope, Math.max(depth, 0), true);
    return {
      text: `{\n${block.code.text}    return ${indent(value.text)};\n}`,
      run: (cells) => block.run(cells, () => value.run(cells)),
    };
  };

  const call = (callee: Expression, args: readonly Expression[]) => ({
    text: `${callee.text}(${args.map(({ text }) => text).join(", ")})`,
    run: (cells: Map<string, Cell>): Value => {
      const target = callee.run(cells) as Callable;
      return target(...args.map((arg) => arg.run(cells)));
    },
  });

  const expression = (
    kind: Kind,
    scope: Scope,
    depth: number,
    /** Whether the value may outlive this function's variables. */
    escapes: boolean,
  ): Expression => {
    const usable = named(scope, kind).filter(
      (name) => !escapes || !scope.get(name)!.borrowed,
    );
    switch (kind) {
      case "long":
        return longExpression(scope, depth);
      case "int": {
        if (usable.length > 0 && chance(0.5)) return read(pick(usable));
        const value = int(0, 30);
        return { text: `${value}`, run: () => BigInt(value) };
      }
      case "point": {
        if (usable.length > 0 && chance(0.5)) return read(pick(usable));
        const x = longExpression(scope, 0);
        const y = int(0, 9);
        return {
          text: `Point { x: ${x.text}, y: ${y} }`,
          run: (cells) => ({ x: long(x, cells), y: BigInt(y) }),
        };
      }
      case "F1":
        return functionExpression(scope, depth, escapes, usable);
      case "F0":
      case "FP":
      case "FF":
        if (usable.length > 0 && (depth <= 0 || chance(0.4)))
          return read(pick(usable));
        return lambda(
          kind === "F0" ? [] : [kind === "FP" ? "point" : "long"],
          kind === "FF" ? "F1" : "long",
          scope,
          depth,
          escapes,
        );
      case "holder": {
        const f = expression("F1", scope, depth - 1, escapes);
        const k = longExpression(scope, 0);
        return {
          text: `Holder { f: ${f.text}, k: ${k.text} }`,
          run: (cells) => [f.run(cells), k.run(cells)],
        };
      }
      case "pair": {
        const f = expression("F1", scope, depth - 1, escapes);
        const k = longExpression(scope, 0);
        return {
          text: `(${f.text}, ${k.text})`,
          run: (cells) => [f.run(cells), k.run(cells)],
        };
      }
      case "maybe": {
        if (chance(0.25))
          return {
            text: `${TYPES.maybe}.None`,
            run: () => [],
          };
        const f = expression("F1", scope, depth - 1, escapes);
        return {
          text: `${TYPES.maybe}.Some(${f.text})`,
          run: (cells) => [f.run(cells)],
        };
      }
      case "array": {
        const items = [0, 1].map(() =>
          expression("F1", scope, depth - 1, escapes),
        );
        return {
          text: `[${items.map(({ text }) => text).join(", ")}]`,
          run: (cells) => items.map((item) => item.run(cells)),
        };
      }
      case "pointer": {
        const target = pick(named(scope, "long"));
        return { text: `&${target}`, run: (cells) => cells.get(target)! };
      }
    }
  };

  const functionExpression = (
    scope: Scope,
    depth: number,
    escapes: boolean,
    usable: readonly string[],
  ): Expression => {
    const fresh = () => lambda(["long"], "long", scope, depth, escapes);
    switch (depth <= 0 ? int(0, 3) : int(0, 11)) {
      case 0:
      case 1:
        return usable.length > 0 ? read(pick(usable)) : fresh();
      case 2: {
        const factor = pick([2n, 3n]);
        return {
          text: `cast<${TYPES.F1}>(times${factor})`,
          run: () => (value) => wrap((value as bigint) * factor),
        };
      }
      case 3: {
        const k = longExpression(scope, 0);
        return {
          text: `adder(${k.text})`,
          run: (cells) => {
            const added = long(k, cells);
            return (value) => wrap((value as bigint) + added);
          },
        };
      }
      case 4: {
        const points = named(scope, "point").filter(
          (name) => scope.get(name)!.writable,
        );
        if (escapes || points.length === 0) return fresh();
        // It reads the point each time it is called.
        const name = pick(points);
        const method = pick(["grow", "plus"]);
        return {
          text: `${name}.${method}`,
          run: (cells) => {
            const cell = cells.get(name)!;
            return (value) => callMethod(method, cell, value as bigint);
          },
        };
      }
      case 5: {
        const [f, g] = [0, 1].map(() =>
          expression("F1", scope, depth - 1, escapes),
        ) as [Expression, Expression];
        return {
          text: `compose(${f.text}, ${g.text})`,
          run: (cells) => {
            const [first, second] = [f.run(cells), g.run(cells)] as Callable[];
            return (value) => second!(first!(value));
          },
        };
      }
      case 6: {
        const makers = named(scope, "FF").filter(
          (name) => !escapes || !scope.get(name)!.borrowed,
        );
        return makers.length > 0
          ? call(read(pick(makers)), [longExpression(scope, depth - 1)])
          : fresh();
      }
      case 7: {
        const condition = longExpression(scope, 0);
        const [f, g] = [0, 1].map(() => {
          const value = expression("F1", scope, depth - 1, escapes);
          return { ...value, text: `(${value.text})` };
        }) as [Expression, Expression];
        return {
          text: `(${condition.text} > cast<long>(10) ? ${f.text} : ${g.text})`,
          run: (cells) => (long(condition, cells) > 10n ? f : g).run(cells),
        };
      }
      case 8: {
        const holders = named(scope, "holder", "pair").filter(
          (name) => !escapes || !scope.get(name)!.borrowed,
        );
        if (holders.length === 0) return fresh();
        const name = pick(holders);
        return {
          text: `${name}.${scope.get(name)!.kind === "pair" ? "0" : "f"}`,
          run: (cells) => (cells.get(name)!.value as readonly Value[])[0],
        };
      }
      default:
        return fresh();
    }
  };

  const callMethod = (method: string, cell: Cell, value: bigint): bigint => {
    step();
    const point = cell.value as Point;
    if (method === "plus") return wrap(point.x + point.y + value);
    cell.value = {
      x: wrap(point.x + value),
      y: wrapInt(point.y + 1n),
    };
    return wrap(point.x + value);
  };

  const longExpression = (scope: Scope, depth: number): Expression => {
    const numbers = named(scope, "long", "int", "point", "pointer");
    const simple = (): Expression => {
      if (numbers.length === 0 || chance(0.25)) {
        if (chance(0.7)) return literal();
        const index = int(0, 1);
        return {
          text: `total${index}`,
          run: () => totals[index]!.value,
        };
      }
      const name = pick(numbers);
      switch (scope.get(name)!.kind) {
        case "long":
          return read(name);
        case "int":
          return { ...read(name), text: `cast<long>(${name})` };
        case "pointer":
          return {
            text: `*${name}`,
            run: (cells) => (cells.get(name)!.value as Cell).value,
          };
        default: {
          const field = pick(["x", "y"] as const);
          return {
            text: field === "x" ? `${name}.x` : `cast<long>(${name}.y)`,
            run: (cells) => (cells.get(name)!.value as Point)[field],
          };
        }
      }
    };
    if (depth <= 0) return simple();
    const callables = named(
      scope,
      "F0",
      "F1",
      "FP",
      "holder",
      "maybe",
      "pair",
      "array",
    );
    if (callables.length > 0 && chance(0.6)) {
      const name = pick(callables);
      const { kind } = scope.get(name)!;
      const argument = longExpression(scope, depth - 1);
      switch (kind) {
        case "F0":
          return call(read(name), []);
        case "F1":
          if (chance(0.3)) {
            return call(
              {
                text: `${pick(["apply", "applyAny<long>"])}`,
                run: () => (f, value) => (f as Callable)(value!),
              },
              [read(name), argument],
            );
          }
          return call(read(name), [argument]);
        case "FP":
          return call(read(name), [expression("point", scope, 0, true)]);
        case "maybe": {
          const bound = pick(NAMES);
          // The argument sits in the arm, where the pattern's name hides
          // any outer variable of that name.
          const armScope = new Map<string, Variable>(scope);
          armScope.set(bound, { kind: "F1", writable: false, borrowed: false });
          const inArm = longExpression(armScope, depth - 1);
          return {
            text: `match (${name}) { Maybe.Some(${bound}) => ${bound}(${inArm.text}), Maybe.None => cast<long>(-1) }`,
            run: (cells) => {
              const [f] = cells.get(name)!.value as readonly Value[];
              if (!f) return -1n;
              // The argument is evaluated where the pattern's name is bound.
              const inner = new Map(cells);
              inner.set(bound, { value: f });
              return (f as Callable)(long(inArm, inner));
            },
          };
        }
        case "array": {
          const index = expression("int", scope, 0, true);
          return call(
            {
              text: `${name}[${index.text} % 2]`,
              run: (cells) =>
                (cells.get(name)!.value as readonly Value[])[
                  Number((index.run(cells) as bigint) % 2n)
                ],
            },
            [argument],
          );
        }
        default:
          return call(
            {
              text: `${name}.${kind === "pair" ? "0" : "f"}`,
              run: (cells) => (cells.get(name)!.value as readonly Value[])[0],
            },
            [argument],
          );
      }
    }
    switch (int(0, 6)) {
      case 0:
      case 1: {
        const [left, right] = [
          longExpression(scope, depth - 1),
          longExpression(scope, depth - 1),
        ];
        const operator = pick(["+", "-", "^", "*"]);
        return {
          text: `((${left.text}) ${operator} (${right.text}))`,
          run: (cells) => {
            const a = long(left, cells);
            const b = long(right, cells);
            switch (operator) {
              case "+":
                return wrap(a + b);
              case "-":
                return wrap(a - b);
              case "*":
                return wrap(a * b);
              default:
                return wrap(a ^ b);
            }
          },
        };
      }
      case 2: {
        // Called where it is written.
        const f = lambda(["long"], "long", scope, depth - 1, false);
        return call({ ...f, text: `(${f.text})` }, [
          longExpression(scope, depth - 1),
        ]);
      }
      case 3: {
        const f = expression("F1", scope, depth - 1, false);
        return call(
          {
            text: pick(["apply", "applyAny<long>"]),
            run: () => (target, value) => (target as Callable)(value!),
          },
          [f, longExpression(scope, depth - 1)],
        );
      }
      case 4: {
        const points = named(scope, "point");
        if (points.length === 0) return simple();
        const name = pick(points);
        const argument = longExpression(scope, depth - 1);
        return {
          text: `${name}.plus(${argument.text})`,
          run: (cells) =>
            callMethod("plus", cells.get(name)!, long(argument, cells)),
        };
      }
      default:
        return simple();
    }
  };

  const indent = (text: string): string => text.replaceAll("\n", "\n    ");

  interface Block {
    readonly code: Code<void>;
    /** Runs the statements, then `last`, then what they deferred. */
    readonly run: (cells: Map<string, Cell>, last: () => Value) => Value;
    readonly scope: Scope;
  }

  const statements = (
    outer: Scope,
    count: number,
    depth: number,
    result: "long" | "F1",
    /** Parameters share a function body's scope, so they cannot be redeclared. */
    reserved: readonly string[] = [],
  ): Block => {
    const scope = new Map(outer);
    /** Names this block declares; each may be declared once. */
    const own = new Set<string>(reserved);
    const items: (Statement & { deferred?: boolean })[] = [];
    const declareLocal = (
      kind: Kind,
      from: Scope,
      declared: Map<string, Variable>,
    ) => {
      const name = NAMES.find(
        (candidate) => !own.has(candidate) && chance(0.4),
      );
      if (!name) return;
      // What borrows stays here: closures over it are marked as well.
      const borrowed = kind === "pointer" || chance(0.3);
      const value = expression(kind, from, depth - 1, !borrowed);
      own.add(name);
      declared.set(name, { kind, writable: true, borrowed });
      items.push({
        text: `local ${name}: ${TYPES[kind]} = ${value.text};`,
        run: (cells) => {
          cells.set(name, { value: value.run(cells) });
          return undefined;
        },
      });
    };

    for (; count > 0; count--) {
      const writable = [...scope].filter(([, variable]) => variable.writable);
      switch (int(0, 11)) {
        case 0: {
          const targets = writable.filter(([, { kind }]) => kind === "long");
          if (targets.length === 0) break;
          const [name] = pick(targets);
          const value = longExpression(scope, depth);
          items.push({
            text: `${name} = ${value.text};`,
            run: (cells) => {
              const next = value.run(cells);
              cells.get(name)!.value = next;
              return undefined;
            },
          });
          break;
        }
        case 1: {
          const targets = writable.filter(
            ([, { kind, borrowed }]) => kind === "F1" && !borrowed,
          );
          if (targets.length === 0) break;
          const [name] = pick(targets);
          const value = expression("F1", scope, depth - 1, true);
          items.push({
            text: `${name} = ${value.text};`,
            run: (cells) => {
              const next = value.run(cells);
              cells.get(name)!.value = next;
              return undefined;
            },
          });
          break;
        }
        case 2: {
          const points = writable.filter(([, { kind }]) => kind === "point");
          if (points.length === 0) break;
          const [name] = pick(points);
          const value = longExpression(scope, 0);
          if (chance(0.5)) {
            items.push({
              text: `${name}.grow(${value.text});`,
              run: (cells) => {
                callMethod("grow", cells.get(name)!, long(value, cells));
                return undefined;
              },
            });
          } else {
            items.push({
              text: `${name}.x = ${value.text};`,
              run: (cells) => {
                const cell = cells.get(name)!;
                const next = long(value, cells);
                cell.value = { ...(cell.value as Point), x: next };
                return undefined;
              },
            });
          }
          break;
        }
        case 3: {
          const pointers = named(scope, "pointer");
          const value = longExpression(scope, depth - 1);
          const index = int(0, 1);
          const name = pointers.length > 0 ? pick(pointers) : undefined;
          items.push({
            text: `${name ? `*${name}` : `total${index}`} = ${value.text};`,
            run: (cells) => {
              const next = value.run(cells);
              const cell = name
                ? (cells.get(name)!.value as Cell)
                : totals[index]!;
              cell.value = next;
              return undefined;
            },
          });
          break;
        }
        case 4: {
          const id = ++printCount;
          const value = longExpression(scope, depth);
          items.push({
            text: `printf("${id}=%lld\\n", ${value.text});`,
            run: (cells) => {
              step();
              output.push(`${id}=${long(value, cells)}`);
              return undefined;
            },
          });
          break;
        }
        case 5: {
          if (depth <= 0) break;
          const condition = longExpression(scope, depth - 1);
          const body = statements(scope, int(1, 3), depth - 1, result);
          const value = chance(0.3)
            ? expression(result, body.scope, depth - 1, true)
            : undefined;
          items.push({
            text: `if (${condition.text} > cast<long>(5)) {\n${body.code.text}${value ? `    return ${indent(value.text)};\n` : ""}}`,
            run: (cells) => {
              if (long(condition, cells) <= 5n) return undefined;
              const inner = new Map(cells);
              return body.run(inner, () => value?.run(inner));
            },
          });
          break;
        }
        case 6: {
          if (depth <= 0) break;
          const name = pick(NAMES);
          const inner = new Map(scope);
          inner.set(name, { kind: "int", writable: false, borrowed: false });
          const body = statements(inner, int(1, 3), depth - 1, result);
          const rounds = int(1, 3);
          items.push({
            text: `loop (local ${name}: int = 0; ${name} < ${rounds}; ${name} = ${name} + 1) {\n${body.code.text}}`,
            run: (cells) => {
              for (let round = 0; round < rounds; round++) {
                const local = new Map(cells);
                local.set(name, { value: BigInt(round) });
                const returned = body.run(local, () => undefined);
                if (returned !== undefined) return returned;
              }
              return undefined;
            },
          });
          break;
        }
        case 7: {
          if (depth <= 0) break;
          // Runs when this block ends, with the variables as they are then.
          const body = statements(scope, int(1, 2), 0, "long");
          if (!body.code.text) break;
          items.push({
            text: `defer {\n${body.code.text}}`,
            run: (cells) => {
              body.run(new Map(cells), () => undefined);
              return undefined;
            },
            deferred: true,
          });
          break;
        }
        case 8: {
          if (depth <= 0) break;
          const id = ++printCount;
          const value = longExpression(scope, depth - 1);
          const thrower = lambda([], "long", scope, depth - 1, false);
          const caught = pick(NAMES);
          const inCatch = new Map(scope);
          inCatch.set(caught, {
            kind: "long",
            writable: true,
            borrowed: false,
          });
          const body = statements(inCatch, int(0, 3), depth - 1, result);
          items.push({
            text: `try {\n    failing(${indent(thrower.text)}, ${value.text});\n} catch (${caught}: long) {\n    printf("${id}!%lld\\n", ${caught});\n${body.code.text}}`,
            run: (cells) => {
              try {
                const f = thrower.run(cells) as Callable;
                const limit = long(value, cells);
                const found = f() as bigint;
                if (found > limit) throw new Thrown(found);
              } catch (error) {
                if (!(error instanceof Thrown)) throw error;
                output.push(`${id}!${error.value}`);
                const inner = new Map(cells);
                inner.set(caught, { value: error.value });
                return body.run(inner, () => undefined);
              }
              return undefined;
            },
          });
          break;
        }
        default: {
          const kinds: Kind[] = [
            "long",
            "long",
            "point",
            "F0",
            "F1",
            "F1",
            "FP",
            "FF",
            "holder",
            "maybe",
            "pair",
            "array",
          ];
          if (named(scope, "long").some((name) => scope.get(name)!.writable))
            kinds.push("pointer");
          const kind = pick(kinds);
          if (kind === "pointer") {
            // Only to a variable that can be written.
            const from = new Map(
              [...scope].filter(([, variable]) => variable.writable),
            );
            declareLocal(kind, from, scope);
          } else {
            declareLocal(kind, scope, scope);
          }
        }
      }
    }

    return {
      code: {
        text: items.map(({ text }) => `    ${indent(text)}\n`).join(""),
        run: () => {},
      },
      scope,
      run: (cells, last) => {
        // A deferred statement sees the names visible where it was
        // written, not a later declaration that hides one of them.
        const pending: [Statement, Map<string, Cell>][] = [];
        let value: Value | undefined;
        try {
          for (const item of items) {
            step();
            if (item.deferred) {
              pending.push([item, new Map(cells)]);
              continue;
            }
            value = item.run(cells);
            if (value !== undefined) return value;
          }
          return last();
        } finally {
          for (const [item, visible] of pending.reverse()) item.run(visible);
        }
      },
    };
  };

  const declarations = [
    "global total0: long = 1;",
    "global total1: long = 2;",
    "struct Point {\n    x: long,\n    y: int,\n    frame grow(this: *Point, by: long) ret long {\n        this.x = this.x + by;\n        this.y = this.y + 1;\n        return this.x;\n    }\n    frame plus(this: Point, by: long) ret long {\n        return this.x + cast<long>(this.y) + by;\n    }\n}",
    `struct Holder {\n    f: ${TYPES.F1},\n    k: long,\n}`,
    "enum Maybe<T> {\n    Some(T),\n    None,\n}",
    "frame times2(value: long) ret long {\n    return value * 2;\n}",
    "frame times3(value: long) ret long {\n    return value * 3;\n}",
    `frame adder(by: long) ret ${TYPES.F1} {\n    return |value: long| ret long { return value + by; };\n}`,
    `frame compose(first: ${TYPES.F1}, second: ${TYPES.F1}) ret ${TYPES.F1} {\n    return |value: long| ret long { return second(first(value)); };\n}`,
    `frame apply(f: ${TYPES.F1}, value: long) ret long {\n    return f(value);\n}`,
    "frame applyAny<T>(f: Lambda<T>(T), value: T) ret T {\n    local held: Lambda<T>() = || ret T { return f(value); };\n    return held();\n}",
    `frame failing(f: ${TYPES.F0}, limit: long) {\n    local found: long = f();\n    if (found > limit) {\n        throw found;\n    }\n}`,
  ];

  const calls: string[] = [];
  for (let index = 0; index < 4; index++) {
    const scope: Scope = new Map([
      ["_a", { kind: "long", writable: true, borrowed: false }],
      ["_b", { kind: "point", writable: true, borrowed: false }],
      ["_c", { kind: "F1", writable: true, borrowed: false }],
    ]);
    const block = statements(scope, int(8, 14), 4, "long", ["_a", "_b", "_c"]);
    const value = longExpression(block.scope, 2);
    declarations.push(
      `frame run${index}(_a: long, _b: Point, _c: ${TYPES.F1}) ret long {\n${block.code.text}    return ${indent(value.text)};\n}`,
    );
    for (let round = 0; round < 2; round++) {
      const a = BigInt(int(-5, 40));
      const point = { x: BigInt(int(0, 9)), y: BigInt(int(0, 9)) };
      const by = BigInt(int(1, 9));
      calls.push(
        `printf("=%lld\\n", run${index}(${a}, Point { x: ${point.x}, y: ${point.y} }, adder(${by})));`,
      );
      const cells = new Map<string, Cell>([
        ["_a", { value: a }],
        ["_b", { value: point }],
        ["_c", { value: (given) => wrap((given as bigint) + by) }],
      ]);
      const result = block.run(cells, () => value.run(cells));
      output.push(`=${result as bigint}`);
    }
  }

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    "extern printf(fmt: string, ...);",
  ];
  const texts = [
    ...declarations,
    `frame main() ret int {\n${calls.map((line) => `    ${line}\n`).join("")}    return 0;\n}`,
  ];
  const expectations = output.map((line) => `${EXPECT_MARKER}${line}`);
  return {
    source: options.modules
      ? splitIntoModules(texts, expectations.join("\n"), rng, header)
      : `${[...header, ...texts, ...expectations].join("\n")}\n`,
    expectedStdout: output.map((line) => `${line}\n`).join(""),
  };
}
