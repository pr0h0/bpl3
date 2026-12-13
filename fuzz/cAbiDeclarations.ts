/**
 * Compares the C calling-convention lowering of by-value structs with clang's,
 * declaration by declaration, for every supported target.
 */
import { spawnSync } from "node:child_process";
import { getDataLayoutForTarget } from "../compiler/backend/codegen/BaseCodeGenerator";
import { LLVMTypeLayout } from "../compiler/backend/codegen/LLVMTypeLayout";
import {
  CAbiLowering,
  type CAbiSignature,
  getCAbiKind,
} from "../compiler/backend/codegen/abi/CAbi";

export const C_ABI_TARGETS = [
  "x86_64-unknown-linux-gnu",
  "x86_64-unknown-linux-gnux32",
  "x86_64-apple-darwin",
  "aarch64-unknown-linux-gnu",
  "arm64-apple-darwin",
  "x86_64-pc-windows-msvc",
  "i686-unknown-linux-gnu",
  "wasm32-unknown-unknown",
];

/** A C struct's members, and the LLVM type BPL emits for the same struct. */
export interface CShape {
  c: string;
  llvm: string;
}

export interface CSignature extends CAbiSignature {
  /** The C prototype. */
  c: string;
}

/** Canonical form: opaque pointers and ABI-relevant attributes only. */
export function normalizeDeclaration(declaration: string): string {
  return (
    declaration
      .replace(/%struct\.\w+\*/g, "ptr")
      .replace(/i8\*/g, "ptr")
      .replace(
        /\b(noundef|dead_on_unwind|writable|dso_local|zeroext|signext)\s*/g,
        "",
      )
      .replace(/\s+#\d+/g, "")
      .replace(/\s+/g, " ")
      .replace(/ ,/g, ",")
      .replace(/ \)/g, ")")
      // clang spells i1 struct members as i8.
      .replace(/\bi1\b/g, "i8")
      .trim()
  );
}

function clangDeclarations(
  shapes: Readonly<Record<string, CShape>>,
  signatures: readonly CSignature[],
  target: string,
): Map<string, string> {
  const source = [
    ...Object.entries(shapes).map(
      ([name, { c }]) => `struct ${name} { ${c} };`,
    ),
    ...signatures.map(({ c }) => c),
    // Taking each address makes clang emit every declaration.
    `void *table[] = { ${signatures.map(({ name }) => name).join(", ")} };`,
  ].join("\n");
  const { stdout, stderr } = spawnSync(
    "clang",
    `--target=${target} -x c -S -emit-llvm -O0 - -o -`.split(" "),
    { input: source, encoding: "utf8", maxBuffer: 1 << 28 },
  );
  if (stderr) throw new Error(`clang for ${target}: ${stderr}`);
  const declarations = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const match = /^declare .*?@(\w+)\(/.exec(line);
    if (match) declarations.set(match[1]!, normalizeDeclaration(line));
  }
  return declarations;
}

export function createCAbiLowering(
  shapes: Readonly<Record<string, CShape>>,
  target: string,
): CAbiLowering {
  const resolve = (name: string): string => {
    const shape = shapes[name.replace("%struct.", "")];
    if (!shape) throw new Error(`unknown ${name}`);
    return shape.llvm;
  };
  return new CAbiLowering(
    getCAbiKind(target),
    new LLVMTypeLayout(getDataLayoutForTarget(target), resolve),
    resolve,
  );
}

/**
 * Newer clangs pass an ARM64 struct of pointers as `ptr`, older ones and BPL as
 * `i64`: the same register, so the calling convention is the same.
 */
function sameConvention(actual: string, want: string, target: string) {
  if (actual === want) return true;
  if (!/^(aarch64|arm64)/.test(target)) return false;
  const [mine, theirs] = [actual, want].map((text) => text.split(/([ ,()]+)/));
  return (
    mine!.length === theirs!.length &&
    mine!.every(
      (token, index) =>
        token === theirs![index] ||
        (token === "i64" && theirs![index] === "ptr") ||
        (token === "i64]" && theirs![index] === "ptr]"),
    )
  );
}

/** Descriptions of the signatures that clang lowers differently. */
export function compareWithClang(
  shapes: Readonly<Record<string, CShape>>,
  signatures: readonly CSignature[],
  target: string,
): string[] {
  const lowering = createCAbiLowering(shapes, target);
  const expected = clangDeclarations(shapes, signatures, target);
  return signatures.flatMap((signature) => {
    const actual = normalizeDeclaration(lowering.lower(signature).declaration);
    const want = expected.get(signature.name);
    return want !== undefined && sameConvention(actual, want, target)
      ? []
      : [`${signature.c}\n  bpl:   ${actual}\n  clang: ${want}`];
  });
}

const SCALARS: readonly (readonly [c: string, llvm: string])[] = [
  ["signed char", "i8"],
  ["_Bool", "i1"],
  ["short", "i16"],
  ["int", "i32"],
  ["long long", "i64"],
  ["float", "float"],
  ["double", "double"],
  ["void *", "i8*"],
];

/** Random structs, and signatures that pass and return them. */
export function generateCSignatures(rng: () => number): {
  shapes: Record<string, CShape>;
  signatures: CSignature[];
} {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  const shapes: Record<string, CShape> = {};
  const names: string[] = [];
  for (let index = 0; index < 30; index++) {
    // A few kinds per struct: uniform and nearly uniform ones are special.
    const kinds = Array.from({ length: int(1, 3) }, () => pick(SCALARS));
    const members = Array.from({ length: int(1, 5) }, (_, field) => {
      const nested = names.length > 0 && rng() < 0.2 ? pick(names) : undefined;
      const [c, llvm] = nested
        ? [`struct ${nested}`, `%struct.${nested}`]
        : pick(kinds);
      const dimensions = Array.from(
        { length: rng() < 0.2 ? int(1, 2) : 0 },
        () => int(1, 4),
      );
      return {
        c: `${c} m${field}${dimensions.map((size) => `[${size}]`).join("")};`,
        llvm: dimensions.reduceRight<string>(
          (element, size) => `[${size} x ${element}]`,
          llvm,
        ),
      };
    });
    const name = `S${index}`;
    names.push(name);
    shapes[name] = {
      c: members.map(({ c }) => c).join(" "),
      llvm: `{ ${members.map(({ llvm }) => llvm).join(", ")} }`,
    };
  }
  const type = (): readonly [c: string, llvm: string] => {
    if (rng() < 0.5) return pick(SCALARS);
    const name = pick(names);
    return [`struct ${name}`, `%struct.${name}`];
  };
  const signatures = Array.from({ length: 80 }, (_, index): CSignature => {
    const result = rng() < 0.1 ? (["void", "void"] as const) : type();
    const params = Array.from({ length: int(0, 10) }, type);
    const name = `f${index}`;
    return {
      name,
      returnType: result[1],
      paramTypes: params.map(([, llvm]) => llvm),
      c: `${result[0]} ${name}(${params.map(([c]) => c).join(", ") || "void"});`,
    };
  });
  return { shapes, signatures };
}
