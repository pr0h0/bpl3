import { mutateProgramTypes } from "../fuzz/typeMutation";
import { generateEnumProgram } from "../fuzz/enumProgramGenerator";
import { generateMatchProgram } from "../fuzz/matchProgramGenerator";
import { generateClosureProgram } from "../fuzz/closureProgramGenerator";
import { generateAnyProgram } from "../fuzz/anyProgramGenerator";
import { generateGenericProgram } from "../fuzz/genericProgramGenerator";
import { generateAsmProgram } from "../fuzz/asmProgramGenerator";
import { generateVariadicProgram } from "../fuzz/variadicProgramGenerator";
import { generateNumericProgram } from "../fuzz/numericProgramGenerator";
import { generateTupleProgram } from "../fuzz/tupleProgramGenerator";
import { generateInterpolationProgram } from "../fuzz/interpolationProgramGenerator";
import { generateInheritanceProgram } from "../fuzz/inheritanceProgramGenerator";
import { mutateFunctionAttributes } from "../fuzz/attributeMutation";
import { mutateTargetConditions } from "../fuzz/targetMutation";
import { generateOwnershipProgram } from "../fuzz/ownershipProgramGenerator";
import { generateSpecProgram } from "../fuzz/specProgramGenerator";
import { generateStdlibProgram } from "../fuzz/stdlibProgramGenerator";
import {
  generateModuleProgram,
  readFuzzModules,
} from "../fuzz/moduleProgramGenerator";
import { describe, expect, test } from "bun:test";
import {
  createSeededRandom,
  generateFuzzInput,
  generateOracleSource,
  runBplOraclePipeline,
  runGeneratedPipeline,
} from "../fuzz/compilerFuzz";
import {
  EXPECT_MARKER,
  WASM_MARKER,
  generateOracleProgram,
  readExpectedStdout,
} from "../fuzz/programGenerator";

describe("type-mutated programs", () => {
  test("change the program and are classified", () => {
    const { source } = generateOracleProgram(createSeededRandom(11));
    const damaged = mutateProgramTypes(source, createSeededRandom(12));
    expect(damaged).not.toBe(source);
    expect(damaged).not.toContain("# fuzz-expect:");
    const kinds = Array.from(
      { length: 10 },
      (_, iteration) =>
        generateFuzzInput(1, iteration, { oracleOnly: true }).kind,
    );
    expect(kinds).toContain("typeMutated");
  });
});

describe("generated enum programs", () => {
  test("cover generic variants and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateEnumProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /^enum E\d<\w, \w>/m,
      /return E\d\.V\d(\(|;| \{)/,
      /\bA\d<.*>\.V\d/,
      /\bthrow \w+;/,
      /case E\d\.V\d:/,
      /E\d\.V\d.*E\d\.V\d.* => /,
    ]) {
      expect(sources.some((source) => feature.test(source))).toBe(true);
    }
    const split = generateEnumProgram(createSeededRandom(2), { modules: true });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `enums-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated match programs", () => {
  test("guard every kind of pattern and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateMatchProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /^ *\d+ if /m,
      /^ *_ if /m,
      /^ *\((\w+, )*\d+(, \w+)*\) if /m,
      /^ *E\d\.V\d\(.*\d.*\) if /m,
      /^ *E\d\.V\d \{ x: \w+.*\} if /m,
      /^ *\(.*E\d\.V\d.*\) (if .*)?=> /m,
      /=> match \(/,
      /^ *break;$/m,
      /^ *continue;$/m,
      /^ *defer \{$/m,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateMatchProgram(createSeededRandom(2), {
      modules: true,
    });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `matches-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated closure programs", () => {
  test("keep functions in every kind of value and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateClosureProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /: Holder = Holder \{ f: \|/,
      /: Maybe<.*> = Maybe<.*>\.Some\(/,
      /Lambda<long>\(long\)\[2\] = \[/,
      /: Lambda<Lambda<long>\(long\)>\(long\) = /,
      /\(Lambda<long>\(long\), long\) = \(/,
      /: \*long = &_\w;/,
      /\b_\w\.(grow|plus)[,;)]/,
      /\bcompose\(/,
      /\bapplyAny<long>\(/,
      /cast<Lambda<long>\(long\)>\(times\d\)/,
      /^ *defer \{$/m,
      /^# fuzz-expect: \d+!/m,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateClosureProgram(createSeededRandom(2), {
      modules: true,
    });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `closures-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated Any programs", () => {
  test("box every kind of value and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateAnyProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /^ *Duo\(v\)/m,
      /^ *Fn\(v\)/m,
      /^ *Trio\(v\)/m,
      /^ *Ch\(v\) if /m,
      /^ *Pt\(v\) => /m,
      /\bmatch<[^>]+>\(a\)/,
      /\ba is Box<long>/,
      /= a as \(int, long\);/,
      /= cast<(Fn|Lambda<int>\(int\))>\(a\);/,
      /: Any = cast<Any>\(numbers\);/,
      /\binspect\d\(.*Ch\.On\(/,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateAnyProgram(createSeededRandom(3), { modules: true });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `any-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated generic programs", () => {
  test("instantiate generics with each other and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateGenericProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /\bfold3<(IntW|LongW)>\(/,
      /\.push\(/,
      /: Lambda<[^>]+>\(\) = x\d+\.get;/,
      /\bx\d+\.with(<[^>]+>)?\(/,
      /\bapply<[^>]+>\(id</,
      /\b(apply|twice)<[^>]+>\((incInt|dblLong|negShort|notBool|bumpBox),/,
      /\bwrap2<|\bnest</,
      /\bTwin<|\bIntBox\b.*=/,
      /sizeof<Pair</,
      /\bOpt<[^>]+>\.Some\(/,
      /\bviaSpec<[^>]+>, Derived</,
      /\bviaBase<[^>]+>\(&x\d+\)/,
      /^ +x\d+\[[01]\] = /m,
      /\bsum3<\w+>\(/,
      /Vec2<\w+> \{[^}]*\} [+-] /,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateGenericProgram(createSeededRandom(3), {
      modules: true,
    });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `generic-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated inline assembly programs", () => {
  test("compute through asm blocks and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateAsmProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /asm\("(intel|x86)"\) \{/,
      /asm\("att"\) \{/,
      /asm(\("(llvm|raw)"\))? \{\n\s+"%bplasm_\d+ = load/,
      /\[\(&\w+\)\]/,
      /\(\(&\w+\)\)/,
      /\(\w+: "\{\w+\}"\)/,
      /\(=\w+: "=\{\w+\}"\)/,
      /\[ "\w+" \]/,
      /\|k: int\| ret int \{/,
      /\} catch \(e\d+: int\) \{\n\s+asm/,
      /m\d+ if m\d+ > -?\d+ => \{/,
      /\(=?gInt\)|\(=?gLong\)/,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateAsmProgram(createSeededRandom(3), { modules: true });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `asm-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated variadic programs", () => {
  test("pass every kind of argument and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateVariadicProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /\bfold_pt\(-?\d+, Pt \{/,
      /\bfold_ptr\(-?\d+, &cells\[/,
      /\bfold_str\(-?\d+, "/,
      /\bfold_double\(-?\d+, -?\d+\.\d/,
      /\bfold_\w+\(-?\d+\)\)/,
      /\bfwd_\w+\(\)\)/,
      /\blastOf<Box<long>>\(/,
      /\bcountOf<int>\(/,
      /\bfold_\w+\(-?\d+, v\d+/,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateVariadicProgram(createSeededRandom(3), {
      modules: true,
    });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `variadic-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated numeric programs", () => {
  test("mix integer widths, casts and floats and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateNumericProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /cast<(u8|uchar)>\(/,
      /cast<(i64|long)>\(\(?-?\d+\.\d/,
      / (<<|>>) \d+\)/,
      / (<<|>>) [a-z(]/,
      / % /,
      / \/ /,
      / as (u|i|ulong|uint|ushort|uchar|long|int|short|char)\w*\)/,
      /\bconv\d+\(/,
      /\bbits32\(/,
      /\bbits64\(/,
      /\(\*p\d+\)/,
      /^ {4}\w+(\.f\d|\[\d\])? = \w+(\.f\d|\[\d\])? = /m,
      /^ {4}\S+ [-+*\/%&|^]= /m,
      /(\+\+|--)\S*\)\);$/m,
      /^global g\d/m,
      /^global h\d/m,
      /^ {4}switch \(.*case -?\d+: /m,
      / fallthrough; (case|default)/,
      /switch \(j\d+\) \{.* continue; /,
      /^ {4}local const c\d+: /m,
      /^global const k\d/m,
      /@\[noalias\] p: \*\w+, @\[noalias\] q: /,
      /^@\[[a-z_, ]+\]\nframe (conv|upd)\d+/m,
      /\bbpl_fuzz_absent\(\d\)/,
      /^ {4}if \(.*__TARGET_.* else \{/m,
      /\+\+\) \{ defer \{ printf\("%d\\n", cast<int>\(j\d+\) \+ 200\);/,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateNumericProgram(createSeededRandom(3), {
      modules: true,
    });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `numeric-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated tuple programs", () => {
  test("nest, copy, destructure and pass tuples and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateTupleProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /^type Tup\d+ = \(/m,
      /: \(\w+, \(/,
      /\bt\d+\.\d+\.\d+/,
      /^ {4}local \(.*\b_\b.*\) = /m,
      /^ {4}local \(\(/m,
      /^ {4}\(\S+, \S+\) = \(\S+, \S+\);$/m,
      /^frame fn\d+\(p: /m,
      /\bfn\d+\(.*\)\.\d/,
      /^struct Holder\d+ \{\n {4}t: /m,
      /\ba\d+\[1\]\.\d/,
      /\? \(.*\) : /,
      /\.\d+\[[01]\] = /,
      /: Lambda<.*>\(\) = \|\| ret .* \{ return [tbha]\d+/,
      /\bf\d+\(\)\.\d/,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateTupleProgram(createSeededRandom(3), {
      modules: true,
    });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `tuple-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated interpolation programs", () => {
  test("interpolate every kind with escapes and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) =>
        generateInterpolationProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /\$\{"[^"]*"\}/,
      /\$\{cast<ulong>\(/,
      /\$\{\(-9223372036854775807 - 1\)\}/,
      /\$\{\(1\.0 \/ 0\.0\)\}/,
      /\$\{'.'\}/,
      /\$\{`/,
      /\\\$\{/,
      /\\`/,
      /\$\{label\(/,
      /\$\{Pt \{ x: -?\d+, y: -?\d+ \}\.toString\(\)\}/,
      /\$\{g\d+\}/,
      /^ {4}defer s\d+\.destroy\(\);$/m,
      /^ {4}loop \(local i\d+: int = 0;/m,
      /^frame make\d+\(x: /m,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateInterpolationProgram(createSeededRandom(3), {
      modules: true,
    });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `interpolation-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated inheritance programs", () => {
  test("dispatch, slice and convert through hierarchies and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateInheritanceProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /^struct C\d+ : C\d+ \{/m,
      /r \+= this\.m\d\(a/,
      /r \+= C\d+\.m\d\(this, a\);/,
      /^ {4}local q\d+: \*C\d+ = &o\d+;$/m,
      /\bvia\d+\(q\d+, /,
      /^ {4}local s\d+: C\d+ = o\d+;$/m,
      /: Lambda<int>\(int\) = q\d+\.m\d;/,
      / is \*C\d+\) \? 1 : 0/,
      / as \*C\d+;$/m,
      /= C\d+\.make\(/,
      /__TARGET_POINTER_BITS__ == 64/,
      /: \*C\d+\[\d\] = \[&o\d+/,
      /frame m\d\(this: C\d+, a: int\)/,
      /frame m\d\(this: \*C\d+, a: int\)/,
      /offsetof\(C\d+(<(int|long)>)?, f\d+\)/,
      /^struct C\d+<T> : C\d+<T> \{/m,
      /^ {4}f\d+: T,$/m,
      /= C\d+<(int|long)>\.make\(/,
      /: Lambda<int>\(int\) = [os]\d+\.m\d;/,
      /= \|a: int\| ret int \{ return q\d+\.m\d\(a\); \};/,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateInheritanceProgram(createSeededRandom(3), {
      modules: true,
    });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `inheritance-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("function attribute mutation", () => {
  test("marks functions without changing what programs print", () => {
    const rng = createSeededRandom(5);
    const source = mutateFunctionAttributes(
      generateClosureProgram(rng).source,
      rng,
    );
    expect(source).toMatch(/^\s*@\[[a-z_, ]+\]\n\s*frame /m);
    const outcome = runBplOraclePipeline(source, "attributes.bpl");
    expect(outcome.message ?? "").toBe("");
    expect(outcome.ok).toBe(true);
  }, 120_000);
});

describe("target condition mutation", () => {
  test("keeps statements on the branch the target runs", () => {
    for (const wasm of [false, true]) {
      const rng = createSeededRandom(4);
      const source = mutateTargetConditions(
        generateMatchProgram(rng, { wasm }).source,
        rng,
      );
      expect(source).toMatch(/^extern bplMissing0\(\);$/m);
      expect(source).toMatch(/^\s*if \(.*__TARGET_.*\) \{$/m);
      const outcome = runBplOraclePipeline(source, "targets.bpl");
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated ownership programs", () => {
  test("use each feature and match their oracle", () => {
    const sources = Array.from(
      { length: 60 },
      (_, seed) => generateOwnershipProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /^struct R\d : R\d/m,
      /^make\d\(.*\);$/m,
      /^local _v\d+: R\d\[\] = \[/m,
      /: Box<.*> = Box<.*> \{/,
      /\bthrow _v\d+;/,
      /\bthrow make\d\(/,
      /\bcatch \(_e\d+: R\d\)/,
      /\bapply<.*>\(\|_q\d+: int\| ret/,
      /\(\|_q\d+: [RHB]/,
      /^defer /m,
      /^# fuzz-expect: lost$/m,
      /^# fuzz-expect: -\w\d+$/m,
    ]) {
      expect({
        feature,
        found: sources.some((source) => feature.test(source)),
      }).toEqual({ feature, found: true });
    }
    const split = generateOwnershipProgram(createSeededRandom(2), {
      modules: true,
    });
    expect(readFuzzModules(split.source).size).toBeGreaterThan(0);
    for (const [seed, source] of [
      ...sources.slice(0, 3),
      split.source,
    ].entries()) {
      const outcome = runBplOraclePipeline(source, `ownership-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated standard library programs", () => {
  test("exercise each library and match their oracle", () => {
    const sources = Array.from(
      { length: 400 },
      (_, seed) => generateStdlibProgram(createSeededRandom(seed)).source,
    ).join("\n");
    for (const library of [
      "String",
      "Array",
      "Map",
      "Set",
      "Deque",
      "BigInt",
      "Rational",
      "Base32",
      "Base64",
      "Hex",
      "Sha1",
      "PriorityQueue",
      "LinkedList",
      "Queue",
      "BitSet",
      "Parse",
      "LruCache",
      "Md5",
      "UnionFind",
      "Trie",
      "Decimal",
      "Csv",
      "Base85",
      "UUID",
      "Deflate",
      "Ini",
      "Table",
      "Bits",
      "Range",
      "SemVer",
      "Math",
      "Result",
      "ScopeStack",
      "Ansi",
      "Duration",
      "Matrix",
      "Complex",
      "Vec3",
    ]) {
      expect(sources).toContain(`import [${library}] from "std/`);
    }
    expect(sources).toContain('import [TreeMap], compareInts from "std/');
    expect(sources).toContain(
      'import [RingBuffer], [RingBufferIterator] from "std/',
    );
    expect(sources).toContain('import [Graph], [GraphEdge] from "std/');
    expect(sources).toContain('import [ByteReader], [ByteWriter] from "std/');
    expect(sources).toContain("import [ArgParser], [Command], [Flag]");
    expect(sources).toContain("import [Iter]");
    const csvOnly = generateStdlibProgram(createSeededRandom(1), ["csvBlock"]);
    expect(csvOnly.source).toContain('import [Csv] from "std/csv.bpl";');
    expect(csvOnly.source).not.toContain("import [Decimal]");
    expect(() =>
      generateStdlibProgram(createSeededRandom(1), ["noSuchBlock"]),
    ).toThrow("no standard library blocks named noSuchBlock");
    for (let seed = 0; seed < 4; seed++) {
      const { source } = generateStdlibProgram(createSeededRandom(seed));
      const outcome = runBplOraclePipeline(source, `stdlib-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated multi-file programs", () => {
  test("embed their companion modules and match their oracle", () => {
    const program = generateModuleProgram(createSeededRandom(7));
    expect([...readFuzzModules(program.source).keys()]).toEqual([
      "base.bpl",
      "left.bpl",
      "right.bpl",
    ]);
    for (const feature of [
      /import \* as base from "\.\/base\.bpl";/,
      /import pickOne as leftPick from "\.\/left\.bpl";/,
      /viaHelper as reexported from "\.\/right\.bpl";/,
    ]) {
      expect(program.source).toMatch(feature);
    }
    for (let seed = 0; seed < 4; seed++) {
      const { source } = generateModuleProgram(createSeededRandom(seed));
      const outcome = runBplOraclePipeline(source, `modules-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);

  test("a wrong expectation is reported as a mismatch", () => {
    const { source } = generateModuleProgram(createSeededRandom(3));
    const outcome = runBplOraclePipeline(
      source.replace("# fuzz-expect: ", "# fuzz-expect: wrong "),
      "modules-tampered.bpl",
    );
    expect(outcome.ok).toBe(false);
  });
});

describe("generated spec programs", () => {
  test("reach generic specs in every way and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) => generateSpecProgram(createSeededRandom(seed)).source,
    );
    for (const feature of [
      /^spec S\d<\w, \w>: S\d<.*, S\d/m,
      /^struct C\d<\w>: C\d<\w>, S\d/m,
      /^frame h\d+<\w, \w: S\d<\w/m,
      /frame run<\w: S\d/,
      /\bis \*C\d</,
      /\bas \*C\d</,
      /return \(\*o\)\[x\];/,
      /return \(\*o\)\(x\);/,
    ]) {
      expect(sources.some((source) => feature.test(source))).toBe(true);
    }
    for (const [seed, source] of sources.slice(0, 4).entries()) {
      const outcome = runBplOraclePipeline(source, `specs-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);

  test("split over modules that repeat names and match their oracle", () => {
    const sources = Array.from(
      { length: 40 },
      (_, seed) =>
        generateSpecProgram(createSeededRandom(seed), { modules: true }).source,
    );
    for (const feature of [
      /^import \[S\d\] from/m,
      /^import S\d as OtherS\d from/m,
      /^import \* as part\d from/m,
      /^#\| import "\.\/part\d\.bpl";/m,
      /part\d\.h\d+<.*> \{ p:/,
    ])
      expect(sources.some((source) => feature.test(source))).toBe(true);
    // Two modules declare the same name.
    expect(
      sources.some((source) => {
        const files = [...readFuzzModules(source).values()];
        return files.filter((text) => /^spec S0\b/m.test(text)).length > 1;
      }),
    ).toBe(true);
    for (const [seed, source] of sources.slice(0, 4).entries()) {
      const outcome = runBplOraclePipeline(source, `split-${seed}.bpl`);
      expect(outcome.message ?? "").toBe("");
      expect(outcome.ok).toBe(true);
    }
  }, 120_000);
});

describe("generated fuzz programs", () => {
  test("declare and shadow locals in blocks and interpolate them", () => {
    const sources = Array.from({ length: 60 }, (_, iteration) =>
      generateOracleSource(7, iteration),
    );
    const some = (check: (source: string) => boolean) =>
      expect(sources.some(check)).toBe(true);
    some((source) => /: String = `b\d+=\$\{/.test(source));
    some((source) => /defer text\d+\.destroy\(\);/.test(source));
    some((source) => {
      const names = [...source.matchAll(/^ +local ([a-z]+\d+):/gm)].map(
        (match) => match[1],
      );
      return new Set(names).size < names.length;
    });
  });

  test("are deterministic and carry their expected output", () => {
    const first = generateOracleProgram(createSeededRandom(42));
    const second = generateOracleProgram(createSeededRandom(42));
    expect(second).toEqual(first);
    expect(first.source).toContain("frame main() ret int {");
    expect(readExpectedStdout(first.source)).toBe(first.expectedStdout);
    expect(first.expectedStdout.length).toBeGreaterThan(0);
  });

  test("cover the language features they are meant to exercise", () => {
    const sources = Array.from(
      { length: 800 },
      (_, seed) => generateOracleProgram(createSeededRandom(seed)).source,
    ).join("\n");
    for (const feature of [
      /match \(/,
      /\bs\d+\.m\d+\(/,
      /\bmut\d+\(/,
      /\brec\d+\(\(/,
      /gid<[a-z0-9]+>\(/,
      /\.get\(\)/,
      /\bl\d+\(/,
      /^frame bf\d+\(.*pp\d+: \*/m,
      /\bbf\d+\(.*, &/,
      /^ {8,}return .*;\n\s+\}/m,
      /^\s+local bl\d+: Lambda</m,
      /\bbl\d+\(/,
      /\bbreak;/,
      /\bcontinue;/,
      /switch \(/,
      /local ptr\d+: \*/,
      /global g\d+:/,
      /struct C\d+: P\d+/,
      /\bcallv\d+\(&/,
      /local sl\d+: P\d+ = c\d+;/,
      /local \(t\d+: /,
      /\bdefer printf\(/,
      /: f32 = /,
      /%llx/,
      /\btry \{/,
      /\} catch \(e\d+: (int|long|u8)\) \{/,
      /\} catch \{/,
      /\bthrow /,
      /\bthr\d+\(/,
      /\bfallthrough;/,
      /loop \(local i\d+: int = 0; /,
      /loop \{/,
      /\bn\d+ if \(n\d+\) /,
      /local fp\d+: Func</,
      /\bfp\d+\(/,
      /\brl\d+\(\(/,
      /defer printf\("rl\d+\\n"\);/,
      /throw cast<long>\(e\) \* cast<long>\(2\);/,
      /throw mk\d+\(/,
      /catch \(e\d+: S\d+\)/,
      /^\s+s\d+ = mk\d+\(/m,
      /switch \(e\d+\) \{/,
      /case E\d+\.V\d+: \{/,
      /case "[a-z ]*": \{/,
      /[{,] -\d+ => /,
      /\(k\d+(\+\+|--)\)/,
      /\((\+\+|--)k\d+\)/,
      /frame (ov\d+)\([^)]*\)[^]*frame \1\(/,
      /\(s\d+ (==|!=) s\d+\)/,
      /\bav\d+\(a\d+, /,
      /^\s+sl\d+\(a\d+, /m,
      /\*\(pa\d+ \+ \(\(/,
      /^\s+\S+ = \S+ = /m,
      /\(up\d+ is \*C\d+\)/,
      /local uq\d+: \*P\d+ = &/,
      /sizeof\((bool|i8|u16|int|uint|long|double|f32)\)/,
      /\bapply\d+\(l\d+, /,
      /\(-\(\(\(.*\) & 3\) \+ 2\)\)/,
      /& 63\)/,
      /\bo\d+\.inner\.f\d+/,
      /\bo\d+\.arr\[/,
      /O\d+\.mk\(/,
      /local o\d+: O\d+ = o\d+;/,
      /struct S\d+: V\d+ \{/,
      /\btot\d+<S\d+>\(&s\d+, /,
      /\{ (true|false) => /,
      /\(\d+, (true|false)\) => /,
      /\(_, _\) => /,
      /\{ -?\d+\.\d+ => /,
      /defer \{/,
      /global ga\d+: [a-z0-9]+\[4\] = \[/,
      /local cl\d+: Lambda</,
      /frame __add__\(this: /,
      /\(q\d+ [-+] q\d+\)/,
      /\(q\d+ (==|!=) q\d+\)/,
      /^\s+q\d+\[.*\] = /m,
      /^\s+\(\S+, \S+\) = \(/m,
      /local bm\d+: Lambda</,
      /local bu\d+: Lambda<void>\(int\)/,
      /frame m\d+\(this: S\d+, /,
      /\bmkOpt<[a-z0-9]+>\(/,
      /Opt<[a-z0-9]+>\.Pair\(\w+, \w+\) if /,
      /\\u[0-9a-f]{4}/,
      /\bg?str\d+\[\(\(/,
      /\{ '.{1,2}' => /,
      /local sa\d+: S\d+\[2\] = \[/,
      /\bsa\d+\[\(.*\) & 1\] = /,
      /local sp\d+: \*S\d+ = &sa\d+\[/,
      /\\x(80|C3|F0|ff)/,
      /global gs\d+: S\d+;/,
      /^type A\d+ = /m,
      /local const c\d+: /,
      /local m\d+: [a-z0-9]+\[2\]\[2\] = \[\[/,
      /\bm\d+\[\(.*\) & 1\]\[\(/,
      /\bset\d+\(&m\d+\[/,
      /\bsum\d+\(m\d+, /,
      /\bpr\d+\.swap\(\)\.first\(\)/,
      /^\s+pr\d+ = pr\d+\.swap\(\);/m,
      /Box<Box<[a-z0-9]+>>/,
      /\bbb\d+\.get\(\)\.get\(\)/,
      /f: Func<[a-z0-9]+>\(/,
      /^\s+h\d+\.f = h[fg]\d+;/m,
      /\bcur\d+\(.*\)\(/,
      /\badd\d+\(/,
      /local vo\d+: \*V\d+ = &/,
      /\bvoa\d+\[\(.*\) & 1\]\.val\(/,
      /struct ZC\d+: ZB\d+ \{/,
      /\bzp\d+ is \*ZC\d+/,
      /^\s+zp\d+ = &zo\d+;/m,
      /X \{ i: In\d+\.Q \{ a: x, b: y \}, n: nn \}/,
      /\bdg\d+\(no\d+\)/,
      /\bhd\d+\.arr\[/,
      /\bta\d+\[\(.*\) & 1\]\) \{ \(tx/,
      /^\s+vw\d+\[/m,
      /\bsv\d+\(sa\d+, /,
      /\blf\d+\[\(.*\) & 1\]\(/,
      /local \(\(nt\d+: /,
      /sumFree\(mkList\(/,
      /@\[auto_destroy\]/,
      /local _r\d+: Rs\d+ = Rs\d+ \{ id: /,
      /local _r\d+: Rs\d+ = mkRs\d+\(/,
      /local _o\d+: Own\d+ = Own\d+ \{ a: Rs\d+ \{ id: /,
      /local _a\d+: Rs\d+\[2\] = \[/,
      /\bguardRs\d+\(/,
      /local cn\d+: Cn\d+;/,
    ]) {
      expect(sources).toMatch(feature);
    }
  });

  test("type-check, verify and round-trip through the formatter", () => {
    for (let seed = 0; seed < 60; seed++) {
      const { source } = generateOracleProgram(createSeededRandom(seed));
      const outcome = runGeneratedPipeline(source, `seed-${seed}.bpl`);
      expect({ seed, ok: outcome.ok, message: outcome.message }).toEqual({
        seed,
        ok: true,
        message: undefined,
      });
    }
  }, 120000);

  test("print exactly their oracle output at -O0 and -O3", () => {
    for (const seed of [7, 8]) {
      const { source } = generateOracleProgram(createSeededRandom(seed));
      const outcome = runBplOraclePipeline(source, `seed-${seed}.bpl`);
      expect({ seed, ok: outcome.ok, message: outcome.message }).toEqual({
        seed,
        ok: true,
        message: undefined,
      });
    }
  }, 120000);

  test("report a program whose output differs from its oracle", () => {
    const { source } = generateOracleProgram(createSeededRandom(9));
    const tampered = source.replace(
      new RegExp(`^${EXPECT_MARKER}(\\w+)=.*$`, "m"),
      `${EXPECT_MARKER}$1=wrong`,
    );
    const outcome = runBplOraclePipeline(tampered, "tampered.bpl");
    expect(outcome.ok).toBe(false);
    expect(outcome.mismatch?.expectedStdout).toContain("=wrong");
    expect(outcome.message).toContain("differs from its oracle");
  }, 60000);

  test("for WebAssembly, carry the target marker and keep exceptions", () => {
    const sources = Array.from(
      { length: 60 },
      (_, seed) =>
        generateOracleProgram(createSeededRandom(seed), { wasm: true }).source,
    );
    for (const source of sources) {
      expect(source.startsWith(WASM_MARKER)).toBe(true);
    }
    expect(sources.join("\n")).toMatch(/\btry \{/);
    expect(generateFuzzInput(0xabc, 3, { wasm: true }).source).toStartWith(
      WASM_MARKER,
    );
  });

  test("deferred expressions contain no calls", () => {
    // A deferred call would run at block exit and could observe later
    // state, while the oracle evaluates the value when `defer` runs.
    const deferred = Array.from(
      // Calls reached through a float cast are rare; seed 1209 has one.
      { length: 1300 },
      (_, seed) => generateOracleProgram(createSeededRandom(seed)).source,
    )
      .flatMap((source) => source.split("\n"))
      .filter((line) => line.includes("defer printf("));
    expect(deferred.length).toBeGreaterThan(10);
    for (const line of deferred) {
      const argument = line.slice(line.indexOf(", ") + 2);
      expect({
        line,
        call: /\b(?:l|h|rec|byval|callv|m|u|ov|fp|mk|thr|rl|av|apply|tot)\d+\(|\.vf\(|\.get\(|gid</.test(
          argument,
        ),
      }).toEqual({ line, call: false });
    }
  });

  test("skip IR verification when no LLVM verifier is installed", () => {
    const { source } = generateOracleProgram(createSeededRandom(5));
    const keys = ["BPL_OPT", "BPL_LLVM_AS", "BPL_LLC", "BPL_CC"] as const;
    const saved = keys.map((key) => process.env[key]);
    for (const key of keys) process.env[key] = "/nonexistent/llvm-tool";
    try {
      expect(runGeneratedPipeline(source, "no-tools.bpl").ok).toBe(true);
    } finally {
      keys.forEach((key, index) => {
        if (saved[index] === undefined) delete process.env[key];
        else process.env[key] = saved[index];
      });
    }
  });

  test("bound array-index nesting below the parser's depth limit", () => {
    // Found by the fuzzer: each index restarted the depth budget, so
    // `a[a[a[...]]]` grew until BPL_SOURCE_COMPLEXITY_LIMIT (seed 0xa568ed5c).
    const source = generateOracleSource(0xa568ed5c, 519, {
      interpolation: false,
    });
    expect(runGeneratedPipeline(source, "nested-index.bpl").ok).toBe(true);
    for (let seed = 0; seed < 1500; seed++) {
      const longest = Math.max(
        ...generateOracleSource(seed, 3)
          .split("\n")
          .map((line) => line.length),
      );
      expect({ seed, short: longest < 4000 }).toEqual({ seed, short: true });
    }
  }, 60000);

  test("take dedicated campaign lanes, reproducible from seed and pass", () => {
    const plain = generateFuzzInput(0xabc, 3);
    expect(plain.kind).toBe("generated");
    expect(plain.source).toBe(
      generateOracleSource(0xabc, 3, { interpolation: false }),
    );
    const differential = [3, 7].map(
      (iteration) =>
        generateFuzzInput(0xabc, iteration, { enableDifferential: true }).kind,
    );
    expect(differential).toEqual(["oracle", "oracle"]);
    const traced = generateOracleSource(0xabc, 3, { trace: true });
    expect(traced).toContain('printf("after statement 0\\n");');
  });
});
