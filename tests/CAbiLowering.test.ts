import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { getDataLayoutForTarget } from "../compiler/backend/codegen/BaseCodeGenerator";
import { LLVMTypeLayout } from "../compiler/backend/codegen/LLVMTypeLayout";
import { runFfiProgram } from "../fuzz/c_abi_fuzz";
import {
  C_ABI_TARGETS,
  type CShape,
  type CSignature,
  compareWithClang,
  createCAbiLowering,
  generateCSignatures,
} from "../fuzz/cAbiDeclarations";
import { createSeededRandom } from "../fuzz/compilerFuzz";
import { generateFfiProgram } from "../fuzz/ffiProgramGenerator";

// C struct shapes with the LLVM types BPL emits for the equivalent structs.
const SHAPES: Record<string, CShape> = {
  I2: { c: "int x, y;", llvm: "{ i32, i32 }" },
  C3: { c: "char a, b, c;", llvm: "{ i8, i8, i8 }" },
  D2: { c: "double a, b;", llvm: "{ double, double }" },
  F4: { c: "float a, b, c, d;", llvm: "{ float, float, float, float }" },
  LD: { c: "long long a; double b;", llvm: "{ i64, double }" },
  DI: { c: "double a; int b;", llvm: "{ double, i32 }" },
  IF: { c: "int a; float b;", llvm: "{ i32, float }" },
  L4: { c: "long long a, b, c, d;", llvm: "{ i64, i64, i64, i64 }" },
  N: { c: "struct I2 p; double d;", llvm: "{ %struct.I2, double }" },
  A: { c: "char s[3]; int n;", llvm: "{ [3 x i8], i32 }" },
  F1: { c: "float f;", llvm: "{ float }" },
  F5: { c: "float v[5];", llvm: "{ [5 x float] }" },
  B17: { c: "char v[17];", llvm: "{ [17 x i8] }" },
  D3: { c: "double a, b, c;", llvm: "{ double, double, double }" },
  L3: { c: "long long a, b, c;", llvm: "{ i64, i64, i64 }" },
  I3: { c: "int a, b, c;", llvm: "{ i32, i32, i32 }" },
  PB: { c: "void *p; _Bool b;", llvm: "{ i8*, i1 }" },
  FA: { c: "float v[3];", llvm: "{ [3 x float] }" },
  C1: { c: "char c;", llvm: "{ i8 }" },
  IP: { c: "int a; void *p;", llvm: "{ i32, i8* }" },
  FC2: { c: "float f; char c[2];", llvm: "{ float, [2 x i8] }" },
  C4SC: { c: "char c[4]; short s; char tail;", llvm: "{ [4 x i8], i16, i8 }" },
  C4L: { c: "char c[4]; long long n;", llvm: "{ [4 x i8], i64 }" },
  // A float array element followed by padding pairs with a phantom float
  // (Clang's getFPTypeAtOffset reduces array offsets modulo the element).
  DFA1: { c: "double d; float f[1];", llvm: "{ double, [1 x float] }" },
  DFAA: {
    c: "double d; float f[1][1];",
    llvm: "{ double, [1 x [1 x float]] }",
  },
  FA1D: { c: "float f[1]; double d;", llvm: "{ [1 x float], double }" },
  FD: { c: "float f; double d;", llvm: "{ float, double }" },
  DF: { c: "double d; float f;", llvm: "{ double, float }" },
  FA1: { c: "float f[1];", llvm: "{ [1 x float] }" },
};

// Signatures beyond `struct S f_s(struct S)`, covering register exhaustion
// and mixed scalar/aggregate parameter lists.
const EXTRA: CSignature[] = [
  {
    c: "long long many(long long, long long, long long, long long, long long, struct I2, struct I2);",
    name: "many",
    returnType: "i64",
    paramTypes: ["i64", "i64", "i64", "i64", "i64", "%struct.I2", "%struct.I2"],
  },
  {
    c: "double fp(double, double, double, double, double, double, double, struct D2, struct IF);",
    name: "fp",
    returnType: "double",
    paramTypes: [
      "double",
      "double",
      "double",
      "double",
      "double",
      "double",
      "double",
      "%struct.D2",
      "%struct.IF",
    ],
  },
  {
    c: "void sink(int, struct L4, float, struct F1);",
    name: "sink",
    returnType: "void",
    paramTypes: ["i32", "%struct.L4", "float", "%struct.F1"],
  },
  {
    c: "struct PB mixed(void*, struct C3, double);",
    name: "mixed",
    returnType: "%struct.PB",
    paramTypes: ["i8*", "%struct.C3", "double"],
  },
];

const hasClang = spawnSync("clang", ["--version"]).status === 0;

const SIGNATURES: CSignature[] = [
  ...Object.keys(SHAPES).map((name) => ({
    c: `struct ${name} f_${name}(struct ${name});`,
    name: `f_${name}`,
    returnType: `%struct.${name}`,
    paramTypes: [`%struct.${name}`],
  })),
  ...EXTRA,
];

describe.skipIf(!hasClang)("C ABI lowering matches clang", () => {
  for (const target of C_ABI_TARGETS) {
    test(target, () => {
      expect(compareWithClang(SHAPES, SIGNATURES, target)).toEqual([]);
      const { shapes, signatures } = generateCSignatures(createSeededRandom(1));
      expect(compareWithClang(shapes, signatures, target)).toEqual([]);
      if (!target.startsWith("x86_64") || target.includes("windows")) return;
      const lowering = createCAbiLowering(SHAPES, target);
      for (const signature of SIGNATURES)
        if (["f_F5", "f_B17"].includes(signature.name))
          expect(lowering.lower(signature).wrapper.join("\n")).toMatch(
            /alloca %struct\.(F5|B17), align 8/,
          );
    });
  }
});

// spec: R-EXTERN-1, R-EXTERN-6
test("generated BPL and C programs exchange every value unchanged", () => {
  const programs = Array.from({ length: 40 }, (_, seed) =>
    generateFfiProgram(createSeededRandom(seed)),
  );
  for (const feature of [
    /^extern c\d+\(.*S\d.*\) ret S\d;$/m,
    /^extern p\d+\(p: \*S\d\);$/m,
    /^@\[c_export\]$/m,
    /\(f: Func<\w+>\(/,
    /^struct S\d \{.*: \w+\[\d\]/m,
  ])
    expect({
      feature,
      found: programs.some(({ bpl }) => feature.test(bpl)),
    }).toEqual({ feature, found: true });
  for (const program of programs.slice(0, 3))
    expect(runFfiProgram(program) ?? "").toBe("");
}, 180_000);

test("x32 preserves a lone pointer and packs two pointers in one SysV eightbyte", () => {
  const target = "x86_64-unknown-linux-gnux32";
  const layout = new LLVMTypeLayout(getDataLayoutForTarget(target), () => "");
  const lowering = createCAbiLowering(
    {
      Pointer: { c: "void *p;", llvm: "{ i8* }" },
      Pointers: { c: "void *p, *q;", llvm: "{ i8*, i8* }" },
    },
    target,
  );
  expect(layout.get("i8*").size).toBe(4);
  expect(
    lowering.lower({
      name: "pointer",
      returnType: "%struct.Pointer",
      paramTypes: ["%struct.Pointer"],
    }).declaration,
  ).toBe("declare i8* @pointer(i8*)");
  expect(
    lowering.lower({
      name: "pointers",
      returnType: "%struct.Pointers",
      paramTypes: ["%struct.Pointers"],
    }).declaration,
  ).toBe("declare i64 @pointers(i64)");
});
