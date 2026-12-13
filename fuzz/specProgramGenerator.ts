/**
 * Random programs over generic specs, with an exact output oracle.
 *
 * Specs extend other specs with type arguments that rename, swap or fix their
 * parameters; structs implement them directly, through a parent struct or as
 * generic structs. Every method is then reached in each way the language
 * offers: directly, through `*Spec` values and their first parents, and from
 * generic functions and structs constrained by any spec in the hierarchy,
 * whose type argument is a struct or a spec.
 *
 * All declarations share a small pool of type parameter names, so a name
 * resolved in the wrong declaration gives a wrong type rather than an error.
 */
import { splitIntoModules } from "./moduleSplitter";
import {
  EXPECT_MARKER,
  type GeneratedProgram,
  WASM_MARKER,
} from "./programGenerator";

/** A type by its source name: an integer type or a type parameter in scope. */
type TypeName = string;
type Bindings = ReadonlyMap<string, TypeName>;

const WIDTHS: Record<string, readonly [bits: number, signed: boolean]> = {
  int: [32, true],
  long: [64, true],
  short: [16, true],
  u8: [8, false],
  uint: [32, false],
};
const INTEGERS = Object.keys(WIDTHS);
const PARAMETER_NAMES = ["A", "B", "T", "V"];

interface Method {
  name: string;
  param: TypeName;
  result: TypeName;
}

interface Spec {
  name: string;
  params: string[];
  parents: SpecUse[];
  methods: Method[];
}

/** `Spec<args>`, with arguments in the scope that names it. */
interface SpecUse {
  spec: Spec;
  args: TypeName[];
}

interface Implementation {
  method: Method;
  factor: bigint;
  scale: bigint;
  offset: bigint;
}

interface Struct {
  name: string;
  params: string[];
  parent?: { struct: Struct; args: TypeName[] };
  specs: SpecUse[];
  field: string;
  implementations: Implementation[];
  operators: Implementation[];
}

/** A local of `main`: its struct, concrete type arguments and field values. */
interface Instance {
  name: string;
  struct: Struct;
  args: TypeName[];
  fields: ReadonlyMap<string, bigint>;
}

const bind = (params: readonly string[], args: readonly TypeName[]): Bindings =>
  new Map(params.map((param, index) => [param, args[index]!]));
const apply = (type: TypeName, bindings: Bindings): TypeName =>
  bindings.get(type) ?? type;
const applied = (name: string, args: readonly TypeName[]): string =>
  args.length > 0 ? `${name}<${args.join(", ")}>` : name;
const useText = (use: SpecUse): string => applied(use.spec.name, use.args);
const instantiate = (use: SpecUse, bindings: Bindings): SpecUse => ({
  spec: use.spec,
  args: use.args.map((arg) => apply(arg, bindings)),
});

/** `use` and every spec it extends, parents in declaration order. */
function ancestry(use: SpecUse): SpecUse[] {
  const bindings = bind(use.spec.params, use.args);
  return [
    use,
    ...use.spec.parents.flatMap((parent) =>
      ancestry(instantiate(parent, bindings)),
    ),
  ];
}

/** The specs a `*Spec` converts to: itself and its first parents (R-SPEC-4). */
function firstParents(use: SpecUse): SpecUse[] {
  const [first] = use.spec.parents;
  return first
    ? [
        use,
        ...firstParents(instantiate(first, bind(use.spec.params, use.args))),
      ]
    : [use];
}

function ownMethods(use: SpecUse): Method[] {
  const bindings = bind(use.spec.params, use.args);
  return use.spec.methods.map((method) => ({
    name: method.name,
    param: apply(method.param, bindings),
    result: apply(method.result, bindings),
  }));
}

const allMethods = (use: SpecUse): Method[] =>
  ancestry(use).flatMap((ancestor) => ownMethods(ancestor));

/** One spec reached with two argument lists would need a method twice. */
function consistent(uses: readonly SpecUse[]): boolean {
  const seen = new Map<Spec, string>();
  return uses.flatMap(ancestry).every((use) => {
    const args = use.args.join();
    const known = seen.get(use.spec);
    seen.set(use.spec, args);
    return known === undefined || known === args;
  });
}

/** Every spec a struct implements, in terms of its own type parameters. */
function implemented(struct: Struct): SpecUse[] {
  const inherited = struct.parent
    ? implemented(struct.parent.struct).map((use) =>
        instantiate(
          use,
          bind(struct.parent!.struct.params, struct.parent!.args),
        ),
      )
    : [];
  return [...inherited, ...struct.specs.flatMap(ancestry)];
}

/** How an expression applies each operator method to `object`. */
const OPERATORS: Record<string, (object: string, argument: string) => string> =
  {
    __call__: (object, argument) => `${object}(${argument})`,
    __get__: (object, argument) => `${object}[${argument}]`,
    __add__: (object, argument) => `${object} + ${argument}`,
    __neg__: (object) => `-${object}`,
  };

/** The operators of a struct and its parents, in its own type parameters. */
function operatorMethods(struct: Struct): Method[] {
  const inherited = struct.parent
    ? operatorMethods(struct.parent.struct).map((method) => {
        const bindings = bind(
          struct.parent!.struct.params,
          struct.parent!.args,
        );
        return {
          name: method.name,
          param: apply(method.param, bindings),
          result: apply(method.result, bindings),
        };
      })
    : [];
  return [...struct.operators.map(({ method }) => method), ...inherited];
}

const chain = (struct: Struct): Struct[] =>
  struct.parent ? [struct, ...chain(struct.parent.struct)] : [struct];

/** `struct<args>` and its parent structs, as type names. */
function structTypes(struct: Struct, args: readonly TypeName[]): string[] {
  const { parent } = struct;
  const bindings = bind(struct.params, args);
  return [
    applied(struct.name, args),
    ...(parent
      ? structTypes(
          parent.struct,
          parent.args.map((arg) => apply(arg, bindings)),
        )
      : []),
  ];
}

const wrap = (value: bigint, type: TypeName): bigint => {
  const [bits, signed] = WIDTHS[type]!;
  return signed ? BigInt.asIntN(bits, value) : BigInt.asUintN(bits, value);
};

export function generateSpecProgram(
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
  const lit = (value: bigint) => (value < 0n ? `(${value})` : `${value}`);
  const typeNames = (count: number) =>
    shuffled(PARAMETER_NAMES).slice(0, count);
  const typeIn = (scope: readonly string[]): TypeName =>
    scope.length > 0 && chance(0.7) ? pick(scope) : pick(INTEGERS);

  const specs: Spec[] = [];
  const useOf = (spec: Spec, scope: readonly string[]): SpecUse => ({
    spec,
    args: spec.params.map(() => typeIn(scope)),
  });
  for (let index = 0, count = int(2, 6); index < count; index++) {
    const params = typeNames(int(0, 2));
    const parents: SpecUse[] = [];
    for (let i = specs.length > 0 ? int(0, 2) : 0; i > 0; i--) {
      const candidate = useOf(pick(specs), params);
      if (
        parents.every((parent) => parent.spec !== candidate.spec) &&
        consistent([...parents, candidate])
      )
        parents.push(candidate);
    }
    specs.push({
      name: `S${index}`,
      params,
      parents,
      methods: Array.from({ length: int(1, 2) }, (_, i) => ({
        name: `m${index}${"ab"[i]}`,
        param: typeIn(params),
        result: typeIn(params),
      })),
    });
  }

  const structs: Struct[] = [];
  for (let index = 0, count = int(1, 4); index < count; index++) {
    const params = typeNames(chance(0.5) ? 1 : 0);
    const parentStruct =
      structs.length > 0 && chance(0.5) ? pick(structs) : undefined;
    const struct: Struct = {
      name: `C${index}`,
      params,
      parent: parentStruct && {
        struct: parentStruct,
        args: parentStruct.params.map(() => typeIn(params)),
      },
      specs: [],
      field: `f${index}`,
      implementations: [],
      operators: [],
    };
    for (let i = int(parentStruct ? 0 : 1, 2); i > 0; i--) {
      const candidate = useOf(pick(specs), params);
      if (
        struct.specs.every((use) => use.spec !== candidate.spec) &&
        consistent([...implemented(struct), candidate])
      )
        struct.specs.push(candidate);
    }
    const inherited = new Set(
      chain(struct).flatMap((owner) =>
        owner.implementations.map(({ method }) => method.name),
      ),
    );
    // A struct declares every method of the specs it lists (R-SPEC-2), also
    // those it inherits; the other inherited ones may be overridden.
    const required = new Set(
      struct.specs.flatMap(allMethods).map((method) => method.name),
    );
    const implementation = (method: Method): Implementation => ({
      method,
      factor: BigInt(int(-9, 9)),
      scale: BigInt(int(-9, 9)),
      offset: BigInt(int(-99, 99)),
    });
    const operators = new Set(
      operatorMethods(struct).map((method) => method.name),
    );
    for (const name of Object.keys(OPERATORS))
      if (!operators.has(name) && chance(0.2))
        struct.operators.push(
          implementation({
            name,
            param: typeIn(params),
            result: typeIn(params),
          }),
        );
    const declared = new Set<string>();
    for (const method of implemented(struct).flatMap(ownMethods)) {
      if (declared.has(method.name)) continue;
      if (
        inherited.has(method.name) &&
        !required.has(method.name) &&
        !chance(0.3)
      )
        continue;
      declared.add(method.name);
      struct.implementations.push(implementation(method));
    }
    structs.push(struct);
  }

  const instances = Array.from({ length: int(1, 4) }, (_, index): Instance => {
    const struct = pick(structs);
    return {
      name: `_o${index}`,
      struct,
      args: struct.params.map(() => pick(INTEGERS)),
      fields: new Map(
        chain(struct).map((owner) => [owner.field, BigInt(int(-50, 50))]),
      ),
    };
  });

  /** What `method` returns on `instance`, as the `long` that is printed. */
  const evaluate = (
    instance: Instance,
    method: Method,
    argument: bigint,
  ): bigint => {
    const [owner, { factor, scale, offset }] = chain(instance.struct)
      .flatMap((struct) =>
        [...struct.implementations, ...struct.operators].map(
          (own) => [struct, own] as const,
        ),
      )
      .find(([, own]) => own.method.name === method.name)!;
    const field = instance.fields.get(owner.field)!;
    return wrap(field * factor + argument * scale + offset, method.result);
  };

  const declarations: string[] = [
    ...specs.map(
      (spec) =>
        `spec ${applied(spec.name, spec.params)}${spec.parents.length > 0 ? `: ${spec.parents.map(useText).join(", ")}` : ""} {\n${spec.methods
          .map(
            (method) =>
              `    frame ${method.name}(this: *Self, x: ${method.param}) ret ${method.result};\n`,
          )
          .join("")}}`,
    ),
    ...structs.map((struct) => {
      const bases = [
        ...(struct.parent
          ? [applied(struct.parent.struct.name, struct.parent.args)]
          : []),
        ...struct.specs.map(useText),
      ];
      const type = applied(struct.name, struct.params);
      return `struct ${type}${bases.length > 0 ? `: ${bases.join(", ")}` : ""} {\n    ${struct.field}: long,\n${[
        ...struct.implementations,
        ...struct.operators,
      ]
        .map(
          ({ method, factor, scale, offset }) =>
            `    frame ${method.name}(this: *${type}${method.name === "__neg__" ? "" : `, x: ${method.param}`}) ret ${method.result} {\n        return cast<${method.result}>(this.${struct.field} * ${lit(factor)} ${method.name === "__neg__" ? "" : ` + cast<long>(x) * ${lit(scale)}`} + ${lit(offset)});\n    }\n`,
        )
        .join("")}}`;
    }),
  ];

  let helpers = 0;
  /**
   * A generic function or struct that calls `method` of `wanted` on a pointer
   * to its type parameter. Returns the call for the given type argument.
   */
  const helper = (
    wanted: SpecUse,
    method: Method,
    depth: number,
  ): ((typeArgument: string, pointer: string, argument: string) => string) => {
    const name = `h${helpers++}`;
    const [self, ...free] = shuffled(PARAMETER_NAMES) as [string, ...string[]];
    // A spec argument may become a type parameter of the helper itself, and
    // has to when it is a type parameter of the calling helper.
    const opened: { name: string; argument: TypeName }[] = [];
    const constraint: SpecUse = {
      spec: wanted.spec,
      args: wanted.args.map((argument) => {
        if (INTEGERS.includes(argument) && !chance(0.3)) return argument;
        const name = free.pop()!;
        opened.push({ name, argument });
        return name;
      }),
    };
    const { param, result } = allMethods(constraint).find(
      (own) => own.name === method.name,
    )!;
    const spec = useText(constraint);
    const openNames = opened.map(({ name }) => `${name}, `).join("");
    const params = `${openNames}${self}: ${spec}`;
    const call = `.${method.name}(x)`;
    const outer = (typeArgument: string) =>
      `${name}<${opened.map(({ argument }) => `${argument}, `).join("")}${typeArgument}>`;

    if (chance(0.2)) {
      const convert = chance(0.5);
      declarations.push(
        `struct ${name}<${params}> {\n    p: *${self},\n    frame run(this: *${name}<${openNames}${self}>, x: ${param}) ret ${result} {\n${
          convert
            ? `        local q: *${spec} = this.p;\n        return q${call};\n`
            : `        return this.p${call};\n`
        }    }\n}`,
      );
      return (typeArgument, pointer, argument) =>
        `${outer(typeArgument)} { p: ${pointer} }.run(${argument})`;
    }
    if (chance(0.25)) {
      // A generic method, of a generic struct when an argument is open: the
      // receiver binds that one and the call the others.
      const [outerParam] = opened;
      const own = opened.slice(1);
      const struct = outerParam ? `${name}<${outerParam.name}>` : name;
      const ownParams = own.map((param) => `${param.name}, `).join("");
      declarations.push(
        `struct ${struct} {\n    k: int,\n    frame run<${ownParams}${self}: ${spec}>(this: *${struct}, p: *${self}, x: ${param}) ret ${result} {\n        return p${call};\n    }\n}`,
      );
      const inferred = own.length === 0 && chance(0.4);
      return (typeArgument, pointer, argument) => {
        const receiver = outerParam ? `${name}<${outerParam.argument}>` : name;
        const typeArguments = inferred
          ? ""
          : `<${own.map((param) => `${param.argument}, `).join("")}${typeArgument}>`;
        return `${receiver} { k: 0 }.run${typeArguments}(${pointer}, ${argument})`;
      };
    }
    if (chance(0.15)) {
      declarations.push(
        `frame ${name}<${params}>(p: *${self}) ret *${spec} {\n    return p;\n}`,
      );
      return (typeArgument, pointer, argument) =>
        `${outer(typeArgument)}(${pointer}).${method.name}(${argument})`;
    }
    const bodies: (() => string)[] = [
      () => `return p${call};`,
      () => `local q: *${spec} = p;\n    return q${call};`,
      () => `return cast<*${spec}>(p)${call};`,
      () =>
        `local f: Lambda<${result}>(${param}) = |y: ${param}| ret ${result} {\n        return p.${method.name}(y);\n    };\n    return f(x);`,
      () => `local qs: *${spec}[2] = [p, p];\n    return qs[1]${call};`,
      () =>
        `local o: Maybe<*${spec}> = Maybe<*${spec}>.Some(p);\n    return match (o) {\n        Maybe.Some(q) => q${call},\n        Maybe.None => cast<${result}>(0),\n    };`,
      () =>
        `local pair: (*${spec}, *${self}) = (p, p);\n    return pair.${int(0, 1)}${call};`,
      () =>
        `try {\n        throw p${call};\n    } catch (e: ${result}) {\n        return e;\n    }\n    return p${call};`,
      () => `local pp: **${self} = &p;\n    return (*pp)${call};`,
    ];
    if (depth > 0) {
      // Only first parents: the type argument may be a spec.
      const targets = firstParents(constraint).filter((use) =>
        allMethods(use).some((own) => own.name === method.name),
      );
      bodies.push(() => {
        const target = pick(targets);
        const inner = helper(
          target,
          allMethods(target).find((own) => own.name === method.name)!,
          depth - 1,
        );
        return `return ${inner(self, "p", "x")};`;
      });
    }
    const body = pick(bodies)();
    declarations.push(
      `frame ${name}<${params}>(p: *${self}, x: ${param}) ret ${result} {\n    ${body}\n}`,
    );
    return (typeArgument, pointer, argument) =>
      `${outer(typeArgument)}(${pointer}, ${argument})`;
  };

  const output: string[] = [];
  const statements = instances.map(
    ({ name, struct, args, fields }) =>
      `local ${name}: ${applied(struct.name, args)} = ${applied(struct.name, args)} { ${[...fields].map(([field, value]) => `${field}: ${lit(value)}`).join(", ")} };`,
  );
  for (let index = 0, count = int(6, 24); index < count; index++) {
    const instance = pick(instances);
    const operators = operatorMethods(instance.struct);
    if (operators.length > 0 && chance(0.25)) {
      // Directly, or from a function generic over the struct's arguments.
      const { struct, args } = instance;
      const { name, param, result } = pick(operators);
      const argument = name === "__neg__" ? 0n : BigInt(int(0, 100));
      const value = `cast<${apply(param, bind(struct.params, args))}>(${argument})`;
      let call = OPERATORS[name]!(instance.name, value);
      if (chance(0.5)) {
        const outer = shuffled(PARAMETER_NAMES).slice(0, args.length);
        const bindings = bind(struct.params, outer);
        const helperName = `h${helpers++}`;
        declarations.push(
          `frame ${applied(helperName, outer)}(o: *${applied(struct.name, outer)}, ${name === "__neg__" ? "_x" : "x"}: ${apply(param, bindings)}) ret ${apply(result, bindings)} {\n    return ${OPERATORS[name]!("(*o)", "x")};\n}`,
        );
        call = `${applied(helperName, args)}(&${instance.name}, ${value})`;
      }
      statements.push(`printf("r${index}=%lld\\n", cast<long>(${call}));`);
      output.push(
        `r${index}=${evaluate(
          instance,
          {
            name,
            param,
            result: apply(result, bind(struct.params, args)),
          },
          argument,
        )}`,
      );
      continue;
    }
    const uses = implemented(instance.struct).map((use) =>
      instantiate(use, bind(instance.struct.params, instance.args)),
    );
    const use = pick(uses);
    const method = pick(allMethods(use));
    const argument = BigInt(int(0, 100));
    const text = `cast<${method.param}>(${argument})`;
    const type = applied(instance.struct.name, instance.args);
    const address = `&${instance.name}`;
    let call: string;
    switch (int(0, 7)) {
      case 0:
        call = `${instance.name}.${method.name}(${text})`;
        break;
      case 1: {
        // Through a parent struct pointer: the override still runs.
        let base = type;
        let baseStruct = instance.struct;
        let baseArgs = instance.args;
        for (const owner of chain(instance.struct)) {
          if (!owner.parent || !chance(0.6)) break;
          const parentArgs = owner.parent.args.map((arg) =>
            apply(arg, bind(baseStruct.params, baseArgs)),
          );
          const parent = owner.parent.struct;
          if (
            !implemented(parent)
              .flatMap(ownMethods)
              .some((own) => own.name === method.name)
          )
            break;
          base = applied(parent.name, parentArgs);
          baseStruct = parent;
          baseArgs = parentArgs;
        }
        statements.push(`local b${index}: *${base} = ${address};`);
        const other = pick(instances);
        const otherType = applied(other.struct.name, other.args);
        // True for the exact type and for parents of the declared one.
        const matches =
          otherType === type ||
          structTypes(baseStruct, baseArgs).includes(otherType);
        const tested = chance(0.5)
          ? `b${index} is *${otherType}`
          : `(b${index} as *${otherType}) != nullptr`;
        statements.push(`printf("u${index}=%d\\n", ${tested});`);
        output.push(`u${index}=${matches ? 1 : 0}`);
        call = chance(0.5)
          ? `b${index}.${method.name}(${text})`
          : `(b${index} as *${type}).${method.name}(${text})`;
        break;
      }
      case 2: {
        statements.push(`local p${index}: *${useText(use)} = ${address};`);
        const parents = firstParents(use).filter((parent) =>
          allMethods(parent).some((own) => own.name === method.name),
        );
        statements.push(
          `local q${index}: *${useText(pick(parents))} = p${index};`,
        );
        call = `q${index}.${method.name}(${text})`;
        break;
      }
      case 6: {
        // The exact struct type is recovered from a `*Spec`.
        const other = pick(instances);
        const otherType = applied(other.struct.name, other.args);
        statements.push(
          `local p${index}: *${useText(use)} = ${address};`,
          `printf("t${index}=%d\\n", p${index} is ${otherType});`,
        );
        output.push(`t${index}=${otherType === type ? 1 : 0}`);
        call = `(p${index} as *${type}).${method.name}(${text})`;
        break;
      }
      case 7: {
        // One table per struct: every implementation of `use` in one array.
        const items = instances.filter((candidate) =>
          implemented(candidate.struct)
            .map((own) =>
              instantiate(own, bind(candidate.struct.params, candidate.args)),
            )
            .some((own) => useText(own) === useText(use)),
        );
        statements.push(
          `local a${index}: *${useText(use)}[${items.length}] = [${items.map((item) => `&${item.name}`).join(", ")}];`,
        );
        call = `a${index}[${items.indexOf(instance)}].${method.name}(${text})`;
        break;
      }
      case 3: {
        // The type argument is a spec, reached by its first parents.
        statements.push(`local p${index}: *${useText(use)} = ${address};`);
        const parents = firstParents(use).filter((parent) =>
          allMethods(parent).some((own) => own.name === method.name),
        );
        call = helper(pick(parents), method, 2)(
          useText(use),
          `p${index}`,
          text,
        );
        break;
      }
      default:
        call = helper(use, method, 2)(type, address, text);
    }
    statements.push(`printf("r${index}=%lld\\n", cast<long>(${call}));`);
    output.push(`r${index}=${evaluate(instance, method, argument)}`);
  }

  const header = [
    ...(options.wasm ? [WASM_MARKER] : []),
    "extern printf(fmt: string, ...);",
  ];
  const texts = shuffled([
    "enum Maybe<T> {\n    Some(T),\n    None,\n}",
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
