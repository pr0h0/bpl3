/**
 * Random programs over generic enums, with an exact output oracle.
 *
 * Enums mix unit, tuple and struct variants whose payloads are integers, type
 * parameters or earlier enums with their own arguments. Values are built in
 * each way the language offers (explicit or inferred type arguments, aliases,
 * generic functions), then matched, compared, copied and passed around.
 * Enums share variant, field and type parameter names, so a name looked up in
 * the wrong declaration gives a wrong result.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

const WIDTHS: Record<string, readonly [bits: number, signed: boolean]> = {
  int: [32, true],
  long: [64, true],
  short: [16, true],
  u8: [8, false],
  uint: [32, false],
};
const INTEGERS = Object.keys(WIDTHS);
const PARAMETER_NAMES = ["A", "B", "T", "V"];

/** An integer type or type parameter by name, or an enum with arguments. */
type Type = string | EnumUse;
interface EnumUse {
  readonly of: Enum;
  readonly args: readonly Type[];
}

interface Variant {
  readonly name: string;
  readonly form: "unit" | "tuple" | "struct";
  readonly payload: readonly Type[];
  /** What `total` adds for this variant and multiplies each payload by. */
  readonly base: bigint;
  readonly factors: readonly bigint[];
}

interface Enum {
  readonly name: string;
  readonly params: readonly string[];
  readonly variants: Variant[];
}

interface Value {
  readonly type: EnumUse;
  readonly variant: Variant;
  readonly payload: readonly (bigint | Value)[];
}

const wrap = (value: bigint, type: string): bigint => {
  const [bits, signed] = WIDTHS[type]!;
  return signed ? BigInt.asIntN(bits, value) : BigInt.asUintN(bits, value);
};
const text = (type: Type): string =>
  typeof type === "string"
    ? type
    : type.args.length > 0
      ? `${type.of.name}<${type.args.map(text).join(", ")}>`
      : type.of.name;
const apply = (type: Type, bindings: ReadonlyMap<string, Type>): Type =>
  typeof type === "string"
    ? (bindings.get(type) ?? type)
    : { of: type.of, args: type.args.map((arg) => apply(arg, bindings)) };
const bindingsOf = (type: EnumUse): ReadonlyMap<string, Type> =>
  new Map(type.of.params.map((param, index) => [param, type.args[index]!]));
const payloadTypes = (type: EnumUse, variant: Variant): Type[] =>
  variant.payload.map((item) => apply(item, bindingsOf(type)));
const FIELDS = ["x", "y", "z"];
const lit = (value: bigint) => (value < 0n ? `(${value})` : `${value}`);

/** What the generated `total` method returns. */
function total(value: Value, k: bigint): bigint {
  const { variant, payload } = value;
  return BigInt.asIntN(
    64,
    payload.reduce<bigint>(
      (sum, item, index) =>
        sum +
        (typeof item === "bigint" ? item : total(item, k)) *
          variant.factors[index]!,
      variant.base + k,
    ),
  );
}

const equal = (a: Value, b: Value): boolean =>
  a.variant === b.variant &&
  a.payload.every((item, index) => {
    const other = b.payload[index]!;
    return typeof item === "bigint"
      ? item === other
      : equal(item, other as Value);
  });

/** Whether a pattern written with `_` for bindings matches all that `b` does. */
function covers(a: string, b: string): boolean {
  if (a === "_") return true;
  const parts = (shape: string) => {
    const open = /^([\w.]+)(?:\((.*)\)| \{ (.*) \})?$/s.exec(shape);
    if (!open) return undefined;
    const items: string[] = [];
    let depth = 0;
    let item = "";
    for (const char of open[2] ?? open[3] ?? "") {
      if (char === "," && depth === 0) {
        items.push(item);
        item = "";
        continue;
      }
      if (char === "(" || char === "{") depth++;
      if (char === ")" || char === "}") depth--;
      item += char;
    }
    if (item) items.push(item);
    return {
      head: open[1],
      items: items.map((text) =>
        open[3] === undefined ? text.trim() : text.trim().replace(/^\w: /, ""),
      ),
    };
  };
  const [left, right] = [parts(a), parts(b)];
  return (
    left !== undefined &&
    right !== undefined &&
    left.head === right.head &&
    left.items.every((item, index) => covers(item, right.items[index]!))
  );
}

export function generateEnumProgram(
  rng: () => number,
  options: { wasm?: boolean; modules?: boolean } = {},
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  const shuffled = <T>(items: readonly T[]): T[] => {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i--) {
      const j = int(0, i);
      [result[i], result[j]] = [result[j]!, result[i]!];
    }
    return result;
  };
  const integerIn = (scope: readonly string[]): string =>
    scope.length > 0 && chance(0.6) ? pick(scope) : pick(INTEGERS);

  const enums: Enum[] = [];
  /** The type parameter whose payloads an enum's `with` method replaces. */
  const replacedBy = new Map<Enum, string>();
  const declarations: string[] = [];
  for (let index = 0, count = int(2, 4); index < count; index++) {
    const params = shuffled(PARAMETER_NAMES).slice(0, int(0, 2));
    const typeIn = (): Type => {
      if (enums.length === 0 || !chance(0.35)) return integerIn(params);
      const of = pick(enums);
      return { of, args: of.params.map(() => integerIn(params)) };
    };
    const variants = Array.from({ length: int(2, 4) }, (_, i): Variant => {
      const form = pick(["unit", "tuple", "tuple", "struct"] as const);
      const payload =
        form === "unit" ? [] : Array.from({ length: int(1, 3) }, typeIn);
      return {
        name: `V${i}`,
        form,
        payload,
        base: BigInt(int(-99, 99)),
        factors: payload.map(() => BigInt(int(-9, 9))),
      };
    });
    const own: Enum = { name: `E${index}`, params, variants };
    enums.push(own);
    const self = text({ of: own, args: params });
    const arms = (
      body: (variant: Variant, names: readonly string[]) => string,
    ) =>
      variants
        .map((variant) => {
          const names = variant.payload.map((_, i) => `p${i}`);
          const used = body(variant, names);
          const bound = names.map((name) =>
            new RegExp(`\\b${name}\\b`).test(used) ? name : `_${name}`,
          );
          const pattern =
            variant.form === "unit"
              ? ""
              : variant.form === "tuple"
                ? `(${bound.join(", ")})`
                : ` { ${bound.map((name, i) => `${FIELDS[i]}: ${name}`).join(", ")} }`;
          return `            ${own.name}.${variant.name}${pattern} => ${used},\n`;
        })
        .join("");
    const replaced = params.length > 0 ? pick(params) : undefined;
    const methods = [
      `    frame total(this: *${self}, k: long) ret long {\n        return match (*this) {\n${arms(
        (variant, names) =>
          [
            `${lit(variant.base)} + k`,
            ...names.map((name, i) => {
              const factor = lit(variant.factors[i]!);
              return typeof variant.payload[i] === "string"
                ? `cast<long>(${name}) * ${factor}`
                : `${name}.total(k) * ${factor}`;
            }),
          ].join(" + "),
      ).replace(/=> (\(?-?\d+\)?)/g, "=> cast<long>($1)")}        };\n    }\n`,
      // A copy in which every payload of one parameter's type is `x`.
      ...(replaced
        ? [
            `    frame with(this: *${self}, ${variants.some(({ payload }) => payload.includes(replaced)) ? "x" : "_x"}: ${replaced}) ret ${self} {\n        return match (*this) {\n${arms(
              (variant, names) => {
                const items = names.map((name, i) =>
                  variant.payload[i] === replaced ? "x" : name,
                );
                const head = `${self}.${variant.name}`;
                return variant.form === "unit"
                  ? head
                  : variant.form === "tuple"
                    ? `${head}(${items.join(", ")})`
                    : `${head} { ${items.map((item, i) => `${FIELDS[i]}: ${item}`).join(", ")} }`;
              },
            )}        };\n    }\n`,
          ]
        : []),
    ];
    if (replaced) replacedBy.set(own, replaced);
    declarations.push(
      `enum ${self} {\n${variants
        .map(({ name, form, payload }) =>
          form === "unit"
            ? `    ${name},\n`
            : form === "tuple"
              ? `    ${name}(${payload.map(text).join(", ")}),\n`
              : `    ${name} { ${payload.map((type, i) => `${FIELDS[i]}: ${text(type)}`).join(", ")} },\n`,
        )
        .join("")}${methods.join("")}}`,
    );
  }

  const makeValue = (type: EnumUse): Value => {
    const variant = pick(type.of.variants);
    return {
      type,
      variant,
      payload: payloadTypes(type, variant).map((item) =>
        typeof item === "string"
          ? wrap(BigInt(int(-200, 200)), item)
          : makeValue(item),
      ),
    };
  };
  const concreteUse = (of: Enum = pick(enums)): EnumUse => ({
    of,
    args: of.params.map(() => pick(INTEGERS)),
  });

  let helpers = 0;
  const helper = (code: (name: string) => string): string => {
    const name = `h${helpers++}`;
    declarations.push(code(name));
    return name;
  };
  /** Fresh type parameters for a generic function over `of`. */
  const opened = (of: Enum) => {
    const params = shuffled(PARAMETER_NAMES).slice(0, of.params.length);
    const type: EnumUse = { of, args: params };
    return { type, list: params.length > 0 ? `<${params.join(", ")}>` : "" };
  };
  const argumentsOf = (type: EnumUse) =>
    type.args.length > 0 ? `<${type.args.map(text).join(", ")}>` : "";

  const build = (head: string, variant: Variant, items: readonly string[]) =>
    variant.form === "unit"
      ? `${head}.${variant.name}`
      : variant.form === "tuple"
        ? `${head}.${variant.name}(${items.join(", ")})`
        : `${head}.${variant.name} { ${items.map((item, i) => `${FIELDS[i]}: ${item}`).join(", ")} }`;

  /** An expression for `value`; `known` when its context supplies the type. */
  const expression = (value: Value, known: boolean): string => {
    const { type, variant, payload } = value;
    const types = payloadTypes(type, variant);
    const items = payload.map((item, index) =>
      typeof item === "bigint"
        ? types[index] === "int"
          ? lit(item)
          : `cast<${text(types[index]!)}>(${lit(item)})`
        : expression(item, false),
    );
    switch (int(0, 5)) {
      case 0:
        if (known) return build(type.of.name, variant, items);
        break;
      case 1: {
        const alias = `A${helpers++}`;
        declarations.push(`type ${alias} = ${text(type)};`);
        return build(alias, variant, items);
      }
      case 2: {
        if (type.args.length === 0) break;
        const alias = `A${helpers++}`;
        const params = shuffled(PARAMETER_NAMES).slice(0, type.args.length);
        const order = shuffled(params.map((_, index) => index));
        declarations.push(
          `type ${alias}<${params.join(", ")}> = ${type.of.name}<${order.map((slot) => params[slot]).join(", ")}>;`,
        );
        const args = params.map((_, slot) => type.args[order.indexOf(slot)]!);
        return build(`${alias}<${args.map(text).join(", ")}>`, variant, items);
      }
      case 3: {
        // A generic function that receives the payload and builds the variant.
        const { type: open, list } = opened(type.of);
        const name = helper(
          (name) =>
            `frame ${name}${list}(${payloadTypes(open, variant)
              .map((item, i) => `p${i}: ${text(item)}`)
              .join(", ")}) ret ${text(open)} {\n    return ${build(
              chance(0.5) ? text(open) : type.of.name,
              variant,
              variant.payload.map((_, i) => `p${i}`),
            )};\n}`,
        );
        return `${name}${argumentsOf(type)}(${items.join(", ")})`;
      }
    }
    return build(text(type), variant, items);
  };

  const output: string[] = [];
  const statements: string[] = [];
  interface Local {
    name: string;
    value: Value;
  }
  const locals: Local[] = [];
  const addLocal = (value: Value, code = expression(value, true)): Local => {
    const local = { name: `_v${locals.length}`, value };
    statements.push(`local ${local.name}: ${text(value.type)} = ${code};`);
    locals.push(local);
    return local;
  };
  for (let i = int(2, 4); i > 0; i--) addLocal(makeValue(concreteUse()));

  const print = (value: bigint, code: string) => {
    const label = `r${output.length}`;
    statements.push(`printf("${label}=%lld\\n", cast<long>(${code}));`);
    output.push(`${label}=${value}`);
  };
  const printTotal = (value: Value, code: (k: string) => string) => {
    const k = BigInt(int(-20, 20));
    print(total(value, k), code(`cast<long>(${k})`));
  };

  /** A pattern that matches `like`, and the payload sum it binds. */
  const pattern = (
    like: Value,
    names: string[],
  ): { code: string; sum: (value: Value) => bigint } => {
    const { type, variant } = like;
    const parts = like.payload.map((item) => {
      if (chance(0.25))
        return { code: "_", matches: () => true, sum: () => 0n };
      if (typeof item !== "bigint") {
        const inner = pattern(item, names);
        return {
          code: inner.code,
          matches: (other: bigint | Value) => matches(inner, other as Value),
          sum: (other: bigint | Value) => inner.sum(other as Value),
        };
      }
      const name = `b${names.length}`;
      names.push(name);
      return {
        code: name,
        matches: () => true,
        sum: (other: bigint | Value) => other as bigint,
      };
    });
    const result = {
      code: build(
        type.of.name,
        variant,
        parts.map(({ code }) => code),
      ),
      sum: (value: Value) =>
        value.payload.reduce<bigint>(
          (sum, item, index) => sum + parts[index]!.sum(item),
          0n,
        ),
    };
    tests.set(
      result,
      (value) =>
        value.variant === variant &&
        value.payload.every((item, index) => parts[index]!.matches(item)),
    );
    return result;
  };
  const tests = new WeakMap<object, (value: Value) => boolean>();
  const matches = (tested: object, value: Value) => tests.get(tested)!(value);

  for (let i = int(6, 20); i > 0; i--) {
    const local = pick(locals);
    const { name, value } = local;
    const { type } = value;
    switch (int(0, 11)) {
      case 0:
        printTotal(value, (k) => `${name}.total(${k})`);
        break;
      case 1: {
        const { type: open, list } = opened(type.of);
        const pointer = chance(0.5);
        const called = helper(
          (own) =>
            `frame ${own}${list}(e: ${pointer ? "*" : ""}${text(open)}, k: long) ret long {\n    return e.total(k);\n}`,
        );
        const args = argumentsOf(type);
        printTotal(
          value,
          (k) => `${called}${args}(${pointer ? "&" : ""}${name}, ${k})`,
        );
        break;
      }
      case 2: {
        const param = replacedBy.get(type.of);
        if (!param) break;
        const target = bindingsOf(type).get(param) as string;
        const x = wrap(BigInt(int(-200, 200)), target);
        const changed: Value = {
          ...value,
          payload: value.payload.map((item, index) =>
            value.variant.payload[index] === param ? x : item,
          ),
        };
        addLocal(changed, `${name}.with(cast<${target}>(${lit(x)}))`);
        break;
      }
      case 3: {
        // Equality with a rebuilt, possibly different value.
        const other = chance(0.5) ? value : makeValue(type);
        const negated = chance(0.3);
        const rebuilt = expression(other, false);
        print(
          equal(value, other) !== negated ? 1n : 0n,
          `${name} ${negated ? "!=" : "=="} ${rebuilt} ? 1 : 0`,
        );
        break;
      }
      case 4: {
        // Nested patterns, the first match wins.
        const tried = Array.from({ length: int(1, 3) }, (_, index) => {
          const names: string[] = [];
          const result = pattern(
            index === 0 && chance(0.5) ? value : makeValue(type),
            names,
          );
          const guard = names.length > 0 && chance(0.3);
          return { ...result, names, key: result, guard };
        });
        const limit = BigInt(int(-50, 50));
        const seen = new Set<string>();
        const distinct = tried.filter(({ code, guard }) => {
          const shape = code.replace(/\bb\d+\b/g, "_");
          // An arm covered by an earlier one is an error.
          if (guard || ![...seen].some((other) => covers(other, shape))) {
            if (!guard) seen.add(shape);
            return !guard || ![...seen].some((other) => covers(other, shape));
          }
          return false;
        });
        const sumOf = (names: readonly string[]) =>
          names.map((bound) => `cast<long>(${bound})`).join(" + ");
        const body = distinct
          .map(({ code, names, guard }, index) =>
            names.length === 0
              ? `        ${code} => cast<long>(${index}),\n`
              : `        ${code}${guard ? ` if ${sumOf(names)} > ${limit}` : ""} => ${sumOf(names)} + ${index},\n`,
          )
          .join("");
        const called = helper(
          (own) =>
            `frame ${own}(e: ${text(type)}) ret long {\n    return match (e) {\n${body}        _ => cast<long>(-777),\n    };\n}`,
        );
        const hit = distinct.findIndex(
          ({ key, sum, guard }) =>
            matches(key, value) && (!guard || sum(value) > limit),
        );
        print(
          hit < 0 ? -777n : distinct[hit]!.sum(value) + BigInt(hit),
          `${called}(${name})`,
        );
        break;
      }
      case 5: {
        const other = makeValue(type);
        statements.push(`${name} = ${expression(other, true)};`);
        local.value = other;
        printTotal(other, (k) => `${name}.total(${k})`);
        break;
      }
      case 6: {
        const other = makeValue(type);
        const items = [`${name}`, expression(other, false)];
        const slot = int(0, 1);
        const list = `_a${output.length}`;
        statements.push(
          `local ${list}: ${text(type)}[2] = [${items.join(", ")}];`,
        );
        printTotal(
          slot === 0 ? value : other,
          (k) => `${list}[${slot}].total(${k})`,
        );
        break;
      }
      case 7: {
        // Thrown and caught by its exact instance.
        const called = helper(
          (own) =>
            `frame ${own}(e: ${text(type)}, k: long) ret long {\n    try {\n        throw e;\n    } catch (caught: ${text(type)}) {\n        return caught.total(k);\n    }\n    return k;\n}`,
        );
        printTotal(value, (k) => `${called}(${name}, ${k})`);
        break;
      }
      case 8: {
        const held = `_f${output.length}`;
        statements.push(
          `local ${held}: Lambda<long>(long) = |k: long| ret long {\n        return ${name}.total(k);\n    };`,
        );
        printTotal(value, (k) => `${held}(${k})`);
        break;
      }
      case 9: {
        // The variant alone, by `switch` in a generic function.
        const { type: open, list } = opened(type.of);
        const called = helper(
          (own) =>
            `frame ${own}${list}(e: ${text(open)}) ret int {\n    switch (e) {\n${type.of.variants
              .map(
                ({ name: variant }, index) =>
                  `        case ${type.of.name}.${variant}: {\n            return ${index * 10};\n        }\n`,
              )
              .join(
                "",
              )}        default: {\n            return -1;\n        }\n    }\n}`,
        );
        print(
          BigInt(type.of.variants.indexOf(value.variant) * 10),
          `${called}${argumentsOf(type)}(${name})`,
        );
        break;
      }
      case 10: {
        // Kept in a generic struct and returned from its method.
        printTotal(value, (k) => {
          const kept = `_s${output.length}`;
          statements.push(
            `local ${kept}: Keep<${text(type)}> = Keep<${text(type)}> { item: ${name}, n: 1 };`,
            `local ${kept}_: ${text(type)} = ${kept}.get();`,
          );
          return `${kept}_.total(${k})`;
        });
        break;
      }
      default:
        addLocal(makeValue(concreteUse()));
    }
  }

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    "extern printf(fmt: string, ...);",
  ];
  const texts = shuffled([
    ...declarations,
    "struct Keep<T> {\n    item: T,\n    n: int,\n    frame get(this: *Keep<T>) ret T {\n        return this.item;\n    }\n}",
    `frame main() ret int {\n${statements.map((line) => `    ${line}\n`).join("")}    return 0;\n}`,
  ]);
  const expectations = output.map((line) => `${EXPECT_MARKER}${line}`);
  return {
    source: options.modules
      ? splitIntoModules(texts, expectations.join("\n"), rng, header)
      : `${[...header, ...texts, ...expectations].join("\n")}\n`,
    expectedStdout: output.map((line) => `${line}\n`).join(""),
  };
}
