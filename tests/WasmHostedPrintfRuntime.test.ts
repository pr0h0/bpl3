import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { getCompilerDriver } from "../compiler/common/CompilerDriver";
import { hasWasmCompilerTarget } from "./helpers/wasmCompiler";

const WASM_TARGET = "wasm32-unknown-unknown";
const RUNTIME_WASM_HOST = resolve(
  import.meta.dir,
  "../lib/runtime_wasm_host.ll",
);
const COMPILER_OPTIONS_DOC = resolve(
  import.meta.dir,
  "../docs/39-compiler-options.md",
);

describe("Hosted wasm printf runtime IR", () => {
  const wasmCompilerTest = hasWasmCompilerTarget() ? test : test.skip;
  test("formats through the shared wasm formatter", () => {
    const runtime = readFileSync(RUNTIME_WASM_HOST, "utf8");

    expect(runtime).toContain("define internal i32 @__bpl_host_vformat");
    expect(runtime).toContain("declare i32 @__bpl_vformat(");
    expect(runtime).toContain("define internal i32 @__bpl_host_write_cstr");
    expect(runtime).toContain("declare void @llvm.va_start(i8*)");
    expect(runtime).toContain("declare void @llvm.va_end(i8*)");
  });

  wasmCompilerTest("compiles the hosted runtime IR to a wasm object", () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-hosted-runtime-ir-"));
    const objectPath = join(dir, "runtime_wasm_host.o");

    try {
      const result = spawnSync(
        getCompilerDriver(WASM_TARGET),
        [`--target=${WASM_TARGET}`, "-c", RUNTIME_WASM_HOST, "-o", objectPath],
        {
          encoding: "utf8",
          maxBuffer: 1024 * 1024 * 8,
        },
      );

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(readFileSync(objectPath).subarray(0, 4).toString("binary")).toBe(
        "\0asm",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("documents hosted formatting edge-case behavior", () => {
    const docs = readFileSync(COMPILER_OPTIONS_DOC, "utf8").replace(
      /\s+/g,
      " ",
    );

    expect(docs).toContain("null `%s` arguments print `(null)`");
    expect(docs).toContain("a dangling `%` prints as `%`");
    expect(docs).toContain("Any other specifier is printed literally");
    expect(docs).toContain("reads no argument");
  });
});
