/**
 * Random programs around `match`, with an exact output oracle.
 *
 * Values are scalars, tuples and enums nested in each other. Patterns compare
 * only with a few known literals, so a small set of values stands for all
 * others: it decides exactly which arms can run and whether a match is
 * exhaustive. Guards print their number, which shows the order in which arms
 * are tried, and arm bodies use their bindings directly, in lambdas, in
 * deferred blocks and in further matches.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

type Type =
  | { readonly kind: "scalar"; readonly name: string }
  | { readonly kind: "tuple"; readonly items: readonly Type[] }
  | { readonly kind: "enum"; readonly of: Enum; readonly argument?: Type }
  /** The type parameter of a generic enum. */
  | { readonly kind: "parameter" };

interface Variant {
  readonly name: string;
  readonly form: "unit" | "tuple" | "struct";
  readonly payload: readonly Type[];
}

interface Enum {
  readonly name: string;
  readonly generic: boolean;
  readonly variants: readonly Variant[];
}

interface EnumValue {
  readonly variant: Variant;
  readonly payload: readonly Value[];
}
/** A scalar, the elements of a tuple, or an enum value. */
type Value = bigint | boolean | string | readonly Value[] | EnumValue;

type Pattern =
  | { readonly kind: "any" }
  | { readonly kind: "name"; readonly name: string; readonly type: Type }
  | { readonly kind: "literal"; readonly type: Type; readonly value: Value }
  | { readonly kind: "tuple"; readonly items: readonly Pattern[] }
  | {
      readonly kind: "variant";
      readonly of: Enum;
      readonly variant: Variant;
      readonly items: readonly Pattern[];
    };

type Bindings = ReadonlyMap<string, Value>;
type Scope = ReadonlyMap<string, Type>;

/** Code together with what it does in the generated program's model. */
interface Code<T> {
  readonly text: string;
  readonly run: (values: Bindings) => T;
}
/** How a statement ends: normally, with a `return`, or with a jump. */
type Outcome = { readonly returned: bigint } | "next" | "break" | "continue";

const SCALARS: Record<string, readonly Value[]> = {
  // The last value of each list is never written in a pattern.
  int: [0n, 1n, 7n, 23n],
  long: [2n, 5n, 4_000_000_000n],
  u8: [3n, 200n, 9n],
  bool: [true, false],
  char: ["a", "b", "q"],
  string: ["", "ab", "x", "zz"],
};
const FIELDS = ["x", "y", "z"];
const NAMES = ["a", "b", "c", "d", "e"];
const MAX_VALUES = 250;

const scalar = (name: string): Type => ({ kind: "scalar", name });

const substitute = (type: Type, argument: Type | undefined): Type => {
  switch (type.kind) {
    case "parameter":
      return argument!;
    case "tuple":
      return {
        kind: "tuple",
        items: type.items.map((item) => substitute(item, argument)),
      };
    case "enum":
      return type.argument
        ? { ...type, argument: substitute(type.argument, argument) }
        : type;
    default:
      return type;
  }
};

const payloadTypes = (
  type: Type & { kind: "enum" },
  variant: Variant,
): Type[] => variant.payload.map((item) => substitute(item, type.argument));

const typeText = (type: Type): string => {
  switch (type.kind) {
    case "scalar":
      return type.name;
    case "parameter":
      return "T";
    case "tuple":
      return `(${type.items.map(typeText).join(", ")})`;
    case "enum":
      return type.argument
        ? `${type.of.name}<${typeText(type.argument)}>`
        : type.of.name;
  }
};

const literalText = (type: Type, value: Value): string => {
  const name = type.kind === "scalar" ? type.name : "";
  if (name === "char") return `'${value as string}'`;
  if (name === "string") return `"${value as string}"`;
  return String(value);
};

/** An expression that creates the value. */
const valueText = (type: Type, value: Value): string => {
  switch (type.kind) {
    case "tuple":
      return `(${type.items.map((item, index) => valueText(item, (value as readonly Value[])[index]!)).join(", ")})`;
    case "enum": {
      const { variant, payload } = value as EnumValue;
      const items = payloadTypes(type, variant).map((item, index) =>
        valueText(item, payload[index]!),
      );
      return `${typeText(type)}.${variant.name}${composite(variant, items)}`;
    }
    default: {
      const literal = literalText(type, value);
      const name = typeText(type);
      return name === "long" || name === "u8"
        ? `cast<${name}>(${literal})`
        : literal;
    }
  }
};

const composite = (variant: Variant, items: readonly string[]): string => {
  switch (variant.form) {
    case "unit":
      return "";
    case "tuple":
      return `(${items.join(", ")})`;
    case "struct":
      return ` { ${items.map((item, index) => `${FIELDS[index]}: ${item}`).join(", ")} }`;
  }
};

const product = (lists: readonly (readonly Value[])[]): Value[][] =>
  lists.reduce<Value[][]>(
    (rows, list) => rows.flatMap((row) => list.map((item) => [...row, item])),
    [[]],
  );

/** Values that between them match every pattern any value can match. */
const valuesOf = (type: Type): Value[] => {
  switch (type.kind) {
    case "scalar":
      return [...SCALARS[type.name]!];
    case "parameter":
      return [];
    case "tuple":
      return product(type.items.map(valuesOf));
    case "enum":
      return type.of.variants.flatMap((variant) =>
        product(payloadTypes(type, variant).map(valuesOf)).map((payload) => ({
          variant,
          payload,
        })),
      );
  }
};

const valueCount = (type: Type): number => {
  switch (type.kind) {
    case "scalar":
      return SCALARS[type.name]!.length;
    case "parameter":
      return 1;
    case "tuple":
      return type.items.reduce((count, item) => count * valueCount(item), 1);
    case "enum":
      return type.of.variants.reduce(
        (sum, variant) =>
          sum +
          payloadTypes(type, variant).reduce(
            (count, item) => count * valueCount(item),
            1,
          ),
        0,
      );
  }
};

/** What the generated program computes from a value. */
const digest = (type: Type, value: Value): bigint => {
  switch (type.kind) {
    case "tuple":
      return type.items.reduce(
        (sum, item, index) =>
          sum * 3n + digest(item, (value as readonly Value[])[index]!),
        0n,
      );
    case "enum": {
      const { variant, payload } = value as EnumValue;
      return payloadTypes(type, variant).reduce(
        (sum, item, index) => sum * 3n + digest(item, payload[index]!),
        BigInt(type.of.variants.indexOf(variant)) + 1n,
      );
    }
    default:
      if (typeof value === "bigint") return value;
      if (typeof value === "boolean") return value ? 1n : 0n;
      return typeText(type) === "char"
        ? BigInt((value as string).charCodeAt(0))
        : [...(value as string)].reduce(
            (sum, char) => sum * 7n + BigInt(char.charCodeAt(0)),
            0n,
          );
  }
};

/** Adds the pattern's bindings to `bindings` if it matches. */
const matches = (
  pattern: Pattern,
  value: Value,
  bindings: Map<string, Value>,
): boolean => {
  switch (pattern.kind) {
    case "any":
      return true;
    case "name":
      bindings.set(pattern.name, value);
      return true;
    case "literal":
      return pattern.value === value;
    case "tuple":
      return pattern.items.every((item, index) =>
        matches(item, (value as readonly Value[])[index]!, bindings),
      );
    case "variant": {
      const { variant, payload } = value as EnumValue;
      return (
        pattern.variant === variant &&
        pattern.items.every((item, index) =>
          matches(item, payload[index]!, bindings),
        )
      );
    }
  }
};

const patternText = (pattern: Pattern): string => {
  switch (pattern.kind) {
    case "any":
      return "_";
    case "name":
      return pattern.name;
    case "literal":
      return literalText(pattern.type, pattern.value);
    case "tuple":
      return `(${pattern.items.map(patternText).join(", ")})`;
    case "variant":
      return `${pattern.of.name}.${pattern.variant.name}${composite(pattern.variant, pattern.items.map(patternText))}`;
  }
};

export function generateMatchProgram(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean } = {},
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

  const output: string[] = [];
  const enums: Enum[] = [];
  const declarations: string[] = [
    'frame check(id: int, pass: bool) ret bool {\n    printf("?%d\\n", id);\n    return pass;\n}',
    "frame textDigest(text: string) ret long {\n    local sum: long = 0;\n    loop (local i: int = 0; text[i] != '\\0'; i = i + 1) {\n        sum = sum * 7 + cast<long>(text[i]);\n    }\n    return sum;\n}",
  ];
  let helperCount = 0;
  let checkCount = 0;

  const randomType = (depth: number, inGeneric = false): Type => {
    const roll = rng();
    if (inGeneric && roll < 0.35) return { kind: "parameter" };
    if (depth > 0 && roll < 0.6) {
      return {
        kind: "tuple",
        items: Array.from({ length: int(2, 3) }, () =>
          randomType(depth - 1, inGeneric),
        ),
      };
    }
    if (depth > 0 && enums.length > 0 && roll < 0.95) {
      const of = pick(enums);
      return {
        kind: "enum",
        of,
        argument: of.generic ? randomType(0) : undefined,
      };
    }
    return scalar(pick(Object.keys(SCALARS)));
  };
  const typeWithin = (
    limit: number,
    make: () => Type,
    fallback: Type,
  ): Type => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const type = make();
      if (valueCount(type) <= limit) return type;
    }
    return fallback;
  };

  for (let index = int(1, 3); index > 0; index--) {
    const generic = chance(0.4);
    const of: Enum = {
      name: `E${enums.length}`,
      generic,
      variants: Array.from({ length: int(2, 4) }, (_, number) => {
        const form = pick(["unit", "tuple", "struct"] as const);
        return {
          name: `V${number}`,
          form,
          payload:
            form === "unit"
              ? []
              : Array.from({ length: int(1, 2) }, () =>
                  typeWithin(12, () => randomType(1, generic), scalar("bool")),
                ),
        };
      }),
    };
    enums.push(of);
    declarations.push(
      `enum ${of.name}${generic ? "<T>" : ""} {\n${of.variants
        .map(
          ({ name, form, payload }) =>
            `    ${name}${composite({ name, form, payload }, payload.map(typeText))},\n`,
        )
        .join("")}}`,
    );
  }

  // Digest functions of the enums are matches themselves, without guards.
  const digestFunctions = new Map<string, string>();
  const digestText = (type: Type, code: string): string => {
    switch (type.kind) {
      case "tuple":
        return type.items.reduce((sum, item, index) => {
          const part = digestText(item, `${code}.${index}`);
          return sum ? `(${sum} * 3 + ${part})` : part;
        }, "");
      case "enum": {
        const name = typeText(type);
        let called = digestFunctions.get(name);
        if (!called) {
          called = `digest${digestFunctions.size}`;
          digestFunctions.set(name, called);
          const arms = type.of.variants.map((variant, number) => {
            const types = payloadTypes(type, variant);
            const sum = types.reduce(
              (text, item, index) =>
                `(${text} * 3 + ${digestText(item, `p${index}`)})`,
              `cast<long>(${number + 1})`,
            );
            return `        ${type.of.name}.${variant.name}${composite(
              variant,
              types.map((_, index) => `p${index}`),
            )} => ${sum},\n`;
          });
          declarations.push(
            `frame ${called}(e: ${name}) ret long {\n    return match (e) {\n${arms.join("")}    };\n}`,
          );
        }
        return `${called}(${code})`;
      }
      default:
        return typeText(type) === "string"
          ? `textDigest(${code})`
          : `cast<long>(${code})`;
    }
  };

  const randomPattern = (
    type: Type,
    names: string[],
    top: boolean,
  ): Pattern => {
    const roll = rng();
    if (roll < (top ? 0.08 : 0.2)) return { kind: "any" };
    const bind = (): Pattern => {
      const name = names.pop();
      return name ? { kind: "name", name, type } : { kind: "any" };
    };
    switch (type.kind) {
      case "tuple":
        if (roll < (top ? 0.15 : 0.35)) return bind();
        return {
          kind: "tuple",
          items: type.items.map((item) => randomPattern(item, names, false)),
        };
      case "enum": {
        if (!top && roll < 0.35) return bind();
        const variant = pick(type.of.variants);
        return {
          kind: "variant",
          of: type.of,
          variant,
          items: payloadTypes(type, variant).map((item) =>
            randomPattern(item, names, false),
          ),
        };
      }
      default: {
        if (roll < 0.55) return bind();
        const values = SCALARS[typeText(type)]!;
        return {
          kind: "literal",
          type,
          value: pick(typeText(type) === "bool" ? values : values.slice(0, -1)),
        };
      }
    }
  };
  const boundTypes = (pattern: Pattern): [string, Type][] => {
    if (pattern.kind === "name") return [[pattern.name, pattern.type]];
    return "items" in pattern ? pattern.items.flatMap(boundTypes) : [];
  };

  /** A number made of everything the arm binds and one outer variable. */
  const randomSum = (bound: Scope, scope: Scope): Code<bigint> => {
    const used = [...bound.keys()];
    const outer = [...scope.keys()].filter((name) => !bound.has(name));
    if (outer.length > 0 && chance(0.4)) used.push(pick(outer));
    const base = BigInt(int(1, 999));
    const parts = used.map((name) => ({
      name,
      type: scope.get(name)!,
      factor: BigInt(int(1, 9)),
    }));
    return {
      text: parts.reduce(
        (sum, { name, type, factor }) =>
          `${sum} + ${digestText(type, name)} * ${factor}`,
        `cast<long>(${base})`,
      ),
      run: (values) =>
        parts.reduce(
          (sum, { name, type, factor }) =>
            sum + digest(type, values.get(name)!) * factor,
          base,
        ),
    };
  };

  const randomGuard = (bound: Scope, scope: Scope): Code<boolean> => {
    const id = ++checkCount;
    const tested = pick([...(bound.size > 0 ? bound : scope).keys()]);
    const type = scope.get(tested)!;
    const modulus = BigInt(int(2, 4));
    const wanted = BigInt(int(0, Number(modulus) - 1));
    const equal = chance(0.5);
    const condition = `${digestText(type, tested)} % ${modulus} ${equal ? "==" : "!="} ${wanted}`;
    const holds = (values: Bindings) =>
      (digest(type, values.get(tested)!) % modulus === wanted) === equal;
    const quiet = chance(0.2);
    return {
      text: quiet ? condition : `check(${id}, ${condition})`,
      run: (values) => {
        if (!quiet) output.push(`?${id}`);
        return holds(values);
      },
    };
  };

  /** The arms of a match; `body` makes what one of them does. */
  const randomArms = <T>(
    type: Type,
    scope: Scope,
    body: (bound: Scope, scope: Scope) => Code<T>,
  ): { text: string[]; run: (value: Value, values: Bindings) => T } => {
    const domain = valuesOf(type);
    let uncovered = domain;
    const arms: {
      pattern: Pattern;
      guard: Code<boolean> | undefined;
      body: Code<T>;
    }[] = [];
    const add = (pattern: Pattern, guarded: boolean): void => {
      const reached = uncovered.filter((value) =>
        matches(pattern, value, new Map()),
      );
      // Arms that can never run are rejected.
      if (reached.length === 0) return;
      const bound = new Map(boundTypes(pattern));
      const inner = new Map([...scope, ...bound]);
      arms.push({
        pattern,
        guard: guarded ? randomGuard(bound, inner) : undefined,
        body: body(bound, inner),
      });
      if (!guarded) {
        const left = new Set(reached);
        uncovered = uncovered.filter((value) => !left.has(value));
      }
    };
    for (let count = int(1, 6); count > 0 && uncovered.length > 0; count--) {
      add(randomPattern(type, shuffled(NAMES), true), chance(0.5));
    }
    if (uncovered.length > 0) {
      add(
        type.kind !== "enum" && chance(0.5)
          ? { kind: "name", name: pick(NAMES), type }
          : { kind: "any" },
        false,
      );
    }
    return {
      text: arms.map(
        (arm) =>
          `${patternText(arm.pattern)}${arm.guard ? ` if ${arm.guard.text}` : ""} => ${arm.body.text}`,
      ),
      run: (value, values) => {
        for (const arm of arms) {
          const bound = new Map<string, Value>();
          if (!matches(arm.pattern, value, bound)) continue;
          const inner = new Map([...values, ...bound]);
          if (!arm.guard || arm.guard.run(inner)) return arm.body.run(inner);
        }
        throw new Error("No arm matches");
      },
    };
  };

  const indent = (text: string): string => text.replaceAll("\n", "\n    ");
  const armsText = (arms: readonly string[]): string =>
    arms.map((arm) => `\n    ${indent(arm)},`).join("");

  /** The arm of a match that is used as a value. */
  const valueBody =
    (depth: number) =>
    (bound: Scope, scope: Scope): Code<bigint> => {
      const sum = randomSum(bound, scope);
      const nested = [...bound].filter(
        ([, type]) => valueCount(type) > 1 && type.kind !== "scalar",
      );
      if (depth > 0 && nested.length > 0 && chance(0.6)) {
        const [name, type] = pick(nested);
        const inner = matchValue(type, scope, name, depth - 1);
        return chance(0.5)
          ? inner
          : {
              text: `{\n    return ${indent(inner.text)};\n}`,
              run: inner.run,
            };
      }
      switch (int(0, 5)) {
        case 0:
        case 1:
          return sum;
        case 2:
          return { ...sum, text: `{\n    return ${sum.text};\n}` };
        case 3:
          return {
            ...sum,
            text: `{\n    local _f: Lambda<long>() = || ret long {\n        return ${sum.text};\n    };\n    return _f();\n}`,
          };
        case 4: {
          const late = randomSum(bound, scope);
          return {
            text: `{\n    defer {\n        printf("~%lld\\n", ${late.text});\n    }\n    return ${sum.text};\n}`,
            run: (values) => {
              const result = sum.run(values);
              output.push(`~${late.run(values)}`);
              return result;
            },
          };
        }
        default: {
          const limit = BigInt(int(0, 1500));
          return {
            text: `{\n    local _n: long = ${sum.text};\n    if (_n > ${limit}) {\n        return _n;\n    }\n    return _n + 10000;\n}`,
            run: (values) => {
              const result = sum.run(values);
              return result > limit ? result : result + 10000n;
            },
          };
        }
      }
    };

  const matchValue = (
    type: Type,
    scope: Scope,
    subject: string,
    depth: number,
  ): Code<bigint> => {
    const arms = randomArms(type, scope, valueBody(depth));
    return {
      text: `match (${subject}) {${armsText(arms.text)}\n}`,
      run: (values) => arms.run(values.get(subject)!, values),
    };
  };

  /** The arm of a match that is a statement; it may add to `total`. */
  const statementBody =
    (total: { value: bigint }, inLoop: boolean) =>
    (bound: Scope, scope: Scope): Code<Outcome> => {
      const sum = randomSum(bound, scope);
      const add = `total = total + ${sum.text};`;
      const run = (values: Bindings) => {
        total.value += sum.run(values);
      };
      switch (int(0, inLoop ? 5 : 3)) {
        case 0:
          return {
            text: `{\n    return ${sum.text};\n}`,
            run: (values) => ({ returned: sum.run(values) }),
          };
        case 1:
          return {
            text: `{\n    defer {\n        ${add}\n    }\n    printf("!\\n");\n}`,
            run: (values) => {
              output.push("!");
              run(values);
              return "next";
            },
          };
        case 4:
        case 5: {
          const jump = chance(0.5) ? "break" : "continue";
          return {
            text: `{\n    ${add}\n    ${jump};\n}`,
            run: (values) => {
              run(values);
              return jump;
            },
          };
        }
        default:
          return {
            text: `{\n    ${add}\n}`,
            run: (values) => {
              run(values);
              return "next";
            },
          };
      }
    };

  const calls: (() => void)[] = [];
  const statements: string[] = [];
  for (let count = int(3, 6); count > 0; count--) {
    const type = typeWithin(
      MAX_VALUES,
      () => randomType(2),
      scalar(pick(Object.keys(SCALARS))),
    );
    const name = `match${helperCount++}`;
    // A name that patterns bind too, so they hide the parameter.
    const extra = pick(["k", ...NAMES]);
    const extraType = scalar(pick(["int", "string", "bool"]));
    const scope: Scope = new Map([
      ["v", type],
      [extra, extraType],
    ]);
    const signature = `frame ${name}(v: ${typeText(type)}, ${extra}: ${typeText(extraType)}) ret long`;
    /** Keeps both parameters used whatever the arms do. */
    const uses = `    if (check(0, false)) {\n        return ${digestText(type, "v")} + ${digestText(extraType, extra)};\n    }\n`;
    let code: Code<bigint>;
    switch (int(0, 4)) {
      case 0: {
        const value = matchValue(type, scope, "v", 2);
        code = {
          text: `    local _f: Lambda<long>() = || ret long {\n        return ${indent(indent(value.text))};\n    };\n    return _f();\n`,
          run: value.run,
        };
        break;
      }
      case 1: {
        const total = { value: 0n };
        const arms = randomArms(type, scope, statementBody(total, true));
        code = {
          text: `    local total: long = 0;\n    loop (local _i: int = 0; _i < 3; _i = _i + 1) {\n        match (v) {${indent(indent(armsText(arms.text)))}\n        }\n        total = total + 100;\n    }\n    return total;\n`,
          run: (values) => {
            total.value = 0n;
            for (let i = 0; i < 3; i++) {
              const outcome = arms.run(values.get("v")!, values);
              if (typeof outcome === "object") return outcome.returned;
              if (outcome === "break") break;
              if (outcome === "next") total.value += 100n;
            }
            return total.value;
          },
        };
        break;
      }
      case 2: {
        const total = { value: 0n };
        const arms = randomArms(type, scope, statementBody(total, false));
        code = {
          text: `    local total: long = 5;\n    match (v) {${indent(armsText(arms.text))}\n    }\n    return total;\n`,
          run: (values) => {
            total.value = 5n;
            const outcome = arms.run(values.get("v")!, values);
            return typeof outcome === "object" ? outcome.returned : total.value;
          },
        };
        break;
      }
      default: {
        const value = matchValue(type, scope, "v", 2);
        code = {
          text: chance(0.5)
            ? `    return ${indent(value.text)};\n`
            : `    local _r: long = ${indent(value.text)};\n    return _r;\n`,
          run: value.run,
        };
      }
    }
    declarations.push(`${signature} {\n${uses}${code.text}}`);

    for (const value of shuffled(valuesOf(type)).slice(0, int(3, 9))) {
      const extraValue = pick(valuesOf(extraType));
      calls.push(() => {
        statements.push(
          `printf("%lld\\n", ${name}(${valueText(type, value)}, ${valueText(extraType, extraValue)}));`,
        );
        output.push("?0");
        output.push(
          `${code.run(
            new Map([
              ["v", value],
              [extra, extraValue],
            ]),
          )}`,
        );
      });
    }
  }
  for (const call of shuffled(calls)) call();

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    "extern printf(fmt: string, ...);",
  ];
  const texts = shuffled([
    ...declarations,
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
