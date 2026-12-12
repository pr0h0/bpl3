/**
 * Random programs around inline assembly, with an exact output oracle.
 *
 * `intel`, `att` and `llvm` blocks compute on `int` and `long` variables:
 * locals, parameters, globals, variables captured by lambdas, bound by
 * `catch` clauses and by `match` arms. Values go in as inputs (`(name)`, also
 * pinned to a register), come out through outputs (`(=name)`, also pinned)
 * and are changed in memory through addresses (`(&name)`), with and without
 * clobber lists. Every result is printed, so an operand bound to the wrong
 * variable, a wrong width or constraint, or a value not stored back changes
 * the output. The blocks target x86-64, so these programs never run as
 * WebAssembly.
 */
import { splitIntoModules } from "./moduleSplitter";
import { EXPECT_MARKER, type GeneratedProgram } from "./programGenerator";

type Bits = 32 | 64;

interface Slot {
  readonly name: string;
  readonly bits: Bits;
  /** Inputs only: captured, bound by a pattern or a catch clause. */
  readonly readOnly: boolean;
}

type Env = Map<string, bigint>;

const wrap = (bits: Bits, value: bigint) => BigInt.asIntN(bits, value);

/** Accumulator registers, by width; the first may be pinned by operands. */
const REGISTERS: Record<Bits, readonly string[]> = {
  32: ["eax", "ecx", "edx", "esi", "edi", "r8d", "r9d", "r10d", "r11d"],
  64: ["rax", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11"],
};
const SIXTY_FOUR: Record<string, string> = Object.fromEntries(
  REGISTERS[32].map((name, index) => [name, REGISTERS[64][index]!]),
);

interface Block {
  /** Lines of the block, indented by the caller. */
  readonly lines: readonly string[];
  readonly run: (env: Env) => void;
  /** The variables to print after the block. */
  readonly changed: readonly Slot[];
}

export function generateAsmProgram(
  rng: () => number,
  options: { readonly wasm?: boolean; readonly modules?: boolean } = {},
): GeneratedProgram {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  const type = (bits: Bits) => (bits === 32 ? "int" : "long");
  const format = (bits: Bits) => (bits === 32 ? "%d" : "%ld");
  let counter = 0;

  /** An `intel` or `att` block computing into one writable variable. */
  const arithmetic = (slots: readonly Slot[]): Block | undefined => {
    const targets = slots.filter((slot) => !slot.readOnly);
    if (targets.length === 0) return undefined;
    const target = pick(targets);
    const bits = target.bits;
    const sources = slots.filter((slot) => slot.bits === bits);
    const intel = chance(0.5);
    const suffix = bits === 32 ? "l" : "q";
    const registers = REGISTERS[bits];
    const accumulator = pick(registers);
    const reg = (name: string) => (intel ? name : `%${name}`);
    const imm = (value: number) => (intel ? `${value}` : `$${value}`);
    // An operand pinned to a register other than the accumulator.
    const pinned = registers.filter((name) => name !== accumulator);
    // Two different values cannot be pinned to one register.
    const pinnedBy = new Map<string, string>();
    const pin = (name: string): string | undefined => {
      const free = pinned.filter(
        (register) => (pinnedBy.get(register) ?? name) === name,
      );
      if (free.length === 0) return undefined;
      const register = pick(free);
      pinnedBy.set(register, name);
      return register;
    };
    const operand = (slot: Slot) => {
      const register = chance(0.2) ? pin(slot.name) : undefined;
      return register ? `(${slot.name}: "{${register}}")` : `(${slot.name})`;
    };
    const two = (op: string, source: string, dest: string) =>
      intel ? `${op} ${dest}, ${source}` : `${op}${suffix} ${source}, ${dest}`;

    const lines: string[] = [];
    const steps: ((value: bigint, env: Env) => bigint)[] = [];
    const first = sources.length > 0 && chance(0.8) ? pick(sources) : undefined;
    if (first) {
      lines.push(two("mov", operand(first), reg(accumulator)));
      steps.push((_, env) => env.get(first.name)!);
    } else {
      const value = int(-200, 200);
      lines.push(two("mov", imm(value), reg(accumulator)));
      steps.push(() => BigInt(value));
    }
    for (let index = int(1, 4); index > 0; index--) {
      const kind = pick([
        "add",
        "sub",
        "imul",
        "xor",
        "and",
        "or",
        "shl",
        "sar",
        "neg",
        "not",
        "lea",
      ] as const);
      if (kind === "neg" || kind === "not") {
        lines.push(
          intel
            ? `${kind} ${accumulator}`
            : `${kind}${suffix} ${reg(accumulator)}`,
        );
        steps.push((value) => wrap(bits, kind === "neg" ? -value : ~value));
      } else if (kind === "shl" || kind === "sar") {
        const by = int(0, 6);
        lines.push(two(kind, imm(by), reg(accumulator)));
        steps.push((value) =>
          wrap(
            bits,
            kind === "shl" ? value << BigInt(by) : value >> BigInt(by),
          ),
        );
      } else if (kind === "lea") {
        // Scaled addressing on the 64-bit register, written to the width.
        const scale = pick([2, 4, 8]);
        const wide = bits === 32 ? SIXTY_FOUR[accumulator]! : accumulator;
        lines.push(
          intel
            ? `lea ${accumulator}, [${wide} + ${scale}*${wide}]`
            : `lea${suffix} (%${wide},%${wide},${scale}), %${accumulator}`,
        );
        steps.push((value) => wrap(bits, value * BigInt(scale + 1)));
      } else {
        const fromVariable = sources.length > 0 && chance(0.6);
        const source = fromVariable ? pick(sources) : undefined;
        const value = int(-100, 100);
        lines.push(
          two(kind, source ? operand(source) : imm(value), reg(accumulator)),
        );
        steps.push((current, env) => {
          const other = source ? env.get(source.name)! : BigInt(value);
          switch (kind) {
            case "add":
              return wrap(bits, current + other);
            case "sub":
              return wrap(bits, current - other);
            case "imul":
              return wrap(bits, current * other);
            case "xor":
              return wrap(bits, current ^ other);
            case "and":
              return wrap(bits, current & other);
            default:
              return wrap(bits, current | other);
          }
        });
      }
    }
    const out = chance(0.2)
      ? `(=${target.name}: "={${pick(pinned)}}")`
      : `(=${target.name})`;
    lines.push(
      intel
        ? `mov ${out}, ${accumulator}`
        : `mov${suffix} %${accumulator}, ${out}`,
    );
    if (chance(0.5)) lines.push(`[ "${accumulator}" ]`);
    return {
      lines: [
        `asm("${intel ? pick(["intel", "x86"]) : "att"}") {`,
        ...lines.map((line) => `    ${line}`),
        "}",
      ],
      run: (env) => {
        let value = 0n;
        for (const step of steps) value = step(value, env);
        env.set(target.name, value);
      },
      changed: [target],
    };
  };

  /** A variable changed in memory through its address. */
  const memory = (slots: readonly Slot[]): Block | undefined => {
    const targets = slots.filter((slot) => !slot.readOnly);
    if (targets.length === 0) return undefined;
    const target = pick(targets);
    const bits = target.bits;
    const intel = chance(0.5);
    const ops = Array.from({ length: int(1, 3) }, () => ({
      kind: pick(["add", "sub", "xor", "shl"] as const),
      value: int(0, 50),
    }));
    const width = bits === 32 ? "dword" : "qword";
    const suffix = bits === 32 ? "l" : "q";
    const lines = ops.map(({ kind, value }) => {
      const by = kind === "shl" ? value % 5 : value;
      return intel
        ? `${kind} ${width} ptr [(&${target.name})], ${by}`
        : `${kind}${suffix} $${by}, ((&${target.name}))`;
    });
    return {
      lines: [
        `asm("${intel ? "intel" : "att"}") {`,
        ...lines.map((line) => `    ${line}`),
        "}",
      ],
      run: (env) => {
        let current = env.get(target.name)!;
        for (const { kind, value } of ops) {
          if (kind === "add") current = wrap(bits, current + BigInt(value));
          else if (kind === "sub")
            current = wrap(bits, current - BigInt(value));
          else if (kind === "xor")
            current = wrap(bits, current ^ BigInt(value));
          else current = wrap(bits, current << BigInt(value % 5));
        }
        env.set(target.name, current);
      },
      changed: [target],
    };
  };

  /** LLVM IR that loads, computes and stores back. */
  const llvm = (
    slots: readonly Slot[],
    globals: ReadonlySet<string>,
  ): Block | undefined => {
    // A global names `@name`, a typed pointer to its storage, the same way.
    const targets = slots.filter(
      (slot) => !slot.readOnly && !globals.has(slot.name),
    );
    if (targets.length === 0) return undefined;
    const target = pick(targets);
    const ir = target.bits === 32 ? "i32" : "i64";
    const lines: string[] = [];
    let run: (env: Env) => bigint;
    if (chance(0.3)) {
      const value = int(-1000, 1000);
      lines.push(`"store ${ir} ${value}, ${ir}* (${target.name})"`);
      run = () => BigInt(value);
    } else {
      const loaded = `%bplasm_${counter++}`;
      const result = `%bplasm_${counter++}`;
      const op = pick(["add", "sub", "mul", "xor"] as const);
      const value = int(-50, 50);
      lines.push(`"${loaded} = load ${ir}, ${ir}* (${target.name})"`);
      lines.push(`"${result} = ${op} ${ir} ${loaded}, ${value}"`);
      lines.push(
        `"store ${ir} ${result}, ${ir}* (${chance(0.5) ? "&" : ""}${target.name})"`,
      );
      run = (env) => {
        const current = env.get(target.name)!;
        const other = BigInt(value);
        const computed =
          op === "add"
            ? current + other
            : op === "sub"
              ? current - other
              : op === "mul"
                ? current * other
                : current ^ other;
        return wrap(target.bits, computed);
      };
    }
    return {
      lines: [
        `asm${chance(0.3) ? "" : `("${pick(["llvm", "raw"])}")`} {`,
        ...lines.map((line) => `    ${line}`),
        "}",
      ],
      run: (env) => env.set(target.name, run(env)),
      changed: [target],
    };
  };

  const globalSlots: Slot[] = [
    { name: "gInt", bits: 32, readOnly: false },
    { name: "gLong", bits: 64, readOnly: false },
  ];
  const globalNames = new Set(globalSlots.map((slot) => slot.name));
  const initialInt = BigInt(int(-50, 50));
  const initialLong = BigInt(int(-50, 50));
  const env: Env = new Map([
    ["gInt", initialInt],
    ["gLong", initialLong],
  ]);
  const output: string[] = [];

  const block = (slots: readonly Slot[]): Block => {
    for (;;) {
      const roll = int(0, 5);
      const made =
        roll <= 2
          ? arithmetic(slots)
          : roll === 3
            ? memory(slots)
            : roll === 4
              ? llvm(slots, globalNames)
              : arithmetic(slots);
      if (made) return made;
    }
  };

  const printLine = (slots: readonly Slot[]) =>
    `printf("${slots.map((slot) => format(slot.bits)).join(" ")}\\n", ${slots.map((slot) => slot.name).join(", ")});`;

  // Helper functions: parameters in, a computed long out.
  const helpers: {
    name: string;
    params: Slot[];
    run: (args: bigint[]) => bigint;
    text: string;
  }[] = [];
  for (let index = 0; index < int(1, 3); index++) {
    const name = `h${index}`;
    const params: Slot[] = [
      { name: "p", bits: 32, readOnly: false },
      { name: "q", bits: 64, readOnly: false },
    ];
    const locals: Slot[] = [
      { name: "r", bits: 64, readOnly: false },
      { name: "s", bits: 32, readOnly: false },
    ];
    const slots = [
      ...params,
      ...locals,
      ...globalSlots.filter(() => chance(0.3)),
    ];
    const blocks = Array.from({ length: int(1, 3) }, () => block(slots));
    const text = [
      `frame ${name}(p: int, q: long) ret long {`,
      "    local r: long = q;",
      "    local s: int = p;",
      ...blocks.flatMap((b) => b.lines.map((line) => `    ${line}`)),
      "    return r + cast<long>(s);",
      "}",
    ].join("\n");
    helpers.push({
      name,
      params,
      text,
      run: ([p, q]) => {
        const local: Env = new Map(env);
        local.set("p", p!);
        local.set("q", q!);
        local.set("r", q!);
        local.set("s", p!);
        for (const b of blocks) b.run(local);
        // Helpers may write globals.
        for (const g of globalNames) env.set(g, local.get(g)!);
        return wrap(64, local.get("r")! + local.get("s")!);
      },
    });
  }

  const statements: string[] = [];
  const slots: Slot[] = [...globalSlots];
  for (let index = 0; index < int(2, 4); index++) {
    const bits: Bits = chance(0.5) ? 32 : 64;
    const name = `v${index}`;
    const value = BigInt(int(-300, 300));
    statements.push(`local ${name}: ${type(bits)} = ${value};`);
    env.set(name, value);
    slots.push({ name, bits, readOnly: false });
  }

  const emit = (b: Block, indent = "") => {
    statements.push(...b.lines.map((line) => indent + line));
    b.run(env);
    statements.push(indent + printLine(b.changed));
    output.push(b.changed.map((slot) => `${env.get(slot.name)!}`).join(" "));
  };

  for (let step = int(6, 14); step > 0; step--) {
    const roll = int(0, 9);
    if (roll <= 4) {
      emit(block(slots));
    } else if (roll === 5) {
      // A call to a helper, with variables or literals as arguments.
      const helper = pick(helpers);
      const ints = slots.filter((slot) => slot.bits === 32);
      const longs = slots.filter((slot) => slot.bits === 64);
      const p =
        ints.length > 0 && chance(0.6) ? pick(ints).name : `${int(-99, 99)}`;
      const q =
        longs.length > 0 && chance(0.6)
          ? pick(longs).name
          : `cast<long>(${int(-99, 99)})`;
      const valueOf = (text: string) =>
        env.has(text)
          ? env.get(text)!
          : BigInt(text.replace(/^cast<long>\((.*)\)$/, "$1"));
      const result = helper.run([valueOf(p), valueOf(q)]);
      statements.push(`printf("%ld\\n", ${helper.name}(${p}, ${q}));`);
      output.push(`${result}`);
    } else if (roll === 6) {
      // A lambda reading captured variables as inputs.
      const captured = slots.filter((slot) => !globalNames.has(slot.name));
      if (captured.length === 0) continue;
      const name = `fn${counter++}`;
      const inner: Slot[] = [
        ...captured.map((slot) => ({ ...slot, readOnly: true })),
        { name: "k", bits: 32, readOnly: true },
        { name: "out", bits: 32, readOnly: false },
      ];
      const b = arithmetic(inner)!;
      statements.push(
        `local ${name}: Lambda<int>(int) = |k: int| ret int {`,
        "    local out: int = k;",
        ...b.lines.map((line) => `    ${line}`),
        "    return out;",
        "};",
      );
      for (let call = int(1, 2); call > 0; call--) {
        const k = BigInt(int(-20, 20));
        const local: Env = new Map(env);
        local.set("k", k);
        local.set("out", k);
        b.run(local);
        statements.push(`printf("%d\\n", ${name}(${k}));`);
        output.push(`${local.get("out")!}`);
      }
    } else if (roll === 7) {
      // A value bound by a catch clause, used as an input.
      const thrown = BigInt(int(-500, 500));
      const name = `e${counter++}`;
      const inner = [...slots, { name, bits: 32 as Bits, readOnly: true }];
      statements.push(
        `try {`,
        `    throw ${thrown};`,
        `} catch (${name}: int) {`,
      );
      env.set(name, thrown);
      emit(block(inner), "    ");
      env.delete(name);
      statements.push(`    printf("%d\\n", ${name});`, "}");
      output.push(`${thrown}`);
    } else if (roll === 8) {
      // A value bound by a match arm.
      const subjects = slots.filter((slot) => slot.bits === 32);
      if (subjects.length === 0) continue;
      const subject = pick(subjects);
      const name = `m${counter++}`;
      const inner = [...slots, { name, bits: 32 as Bits, readOnly: true }];
      const threshold = int(-100, 100);
      const value = env.get(subject.name)!;
      statements.push(
        `match (${subject.name}) {`,
        `    ${name} if ${name} > ${threshold} => {`,
      );
      if (value > BigInt(threshold)) {
        env.set(name, value);
        emit(block(inner), "        ");
        env.delete(name);
      } else {
        // The arm does not run; its block is still compiled.
        const b = block(inner);
        statements.push(...b.lines.map((line) => `        ${line}`));
      }
      statements.push("    },", `    _ => printf("skip\\n"),`, "}");
      if (value <= BigInt(threshold)) output.push("skip");
    } else {
      statements.push(printLine(slots));
      output.push(slots.map((slot) => `${env.get(slot.name)!}`).join(" "));
    }
  }

  // Every local is read at least once.
  statements.push(printLine(slots));
  output.push(slots.map((slot) => `${env.get(slot.name)!}`).join(" "));

  const header = ["extern printf(fmt: string, ...);"];
  const texts = [
    `global gInt: int = ${initialInt};`,
    `global gLong: long = ${initialLong};`,
    ...helpers.map((helper) => helper.text),
    `frame main() ret int {\n${statements.map((line) => `    ${line}\n`).join("")}    return 0;\n}`,
  ];
  void options.wasm;
  const expectations = output.map((line) => `${EXPECT_MARKER}${line}`);
  return {
    source: options.modules
      ? splitIntoModules(texts, expectations.join("\n"), rng, header)
      : `${[...header, ...texts, ...expectations].join("\n")}\n`,
    expectedStdout: output.map((line) => `${line}\n`).join(""),
  };
}
