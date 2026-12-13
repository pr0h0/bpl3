import { describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import {
  findWasmLinker,
  formatOptionalWasmRuntimeSkipMessage,
  formatRequiredWasmLinkerError,
  getWasmLinkerCandidates,
  supportsWasmExceptions,
} from "../cli/WasmToolchain";
import {
  WASM_FREESTANDING_EXAMPLES,
  WASM_HOSTED_EXAMPLES,
} from "./helpers/wasmCompatibilityMatrix";

const BPL_CLI = resolve(__dirname, "../index.ts");

type MainExport = (argc: number, argv: number) => number;
type WasmExports = Record<string, unknown>;
type WasmImportObject = Record<string, Record<string, unknown>>;
interface WasmExampleCase {
  file: string;
  expectedReturn: number;
}
interface HostedWasmExampleCase extends WasmExampleCase {
  argv: string[];
  expectedStdout: string;
  expectedStderr: string;
}
interface CompileWasmOptions {
  target?: string;
  wasmRuntime?: "freestanding" | "host";
  imports?: WasmImportObject;
  optimize?: string;
}

const WASM_EXAMPLE_CORPUS: WasmExampleCase[] = WASM_FREESTANDING_EXAMPLES.map(
  (entry) => ({
    file: entry.file,
    expectedReturn: entry.expectedReturn,
  }),
);
const HOSTED_WASM_EXAMPLE_CORPUS: HostedWasmExampleCase[] =
  WASM_HOSTED_EXAMPLES.map((entry) => ({
    file: entry.file,
    expectedReturn: entry.expectedReturn,
    argv: entry.argv,
    expectedStdout: entry.expectedStdout,
    expectedStderr: entry.expectedStderr,
  }));
const REQUIRE_WASM_LINKER = /^(1|true)$/i.test(
  process.env.BPL_REQUIRE_WASM_LD ?? "",
);

const standaloneWasmLinker = findWasmLinker();
const wasmIt = standaloneWasmLinker ? it : it.skip;
// Exceptions need clang 19 or newer; older clang keeps trapping on `throw`.
const wasmExceptionsIt =
  standaloneWasmLinker && supportsWasmExceptions() ? it : it.skip;

async function compileWasmSource(
  source: string,
  options: CompileWasmOptions = {},
): Promise<WasmExports> {
  const dir = mkdtempSync(join(tmpdir(), "bpl-wasm-runtime-"));
  const sourcePath = join(dir, "main.bpl");
  writeFileSync(sourcePath, source);

  try {
    return await compileWasmFile(sourcePath, options);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function compileWasmFile(
  sourcePath: string,
  options: CompileWasmOptions = {},
): Promise<WasmExports> {
  const dir = mkdtempSync(join(tmpdir(), "bpl-wasm-output-"));
  const wasmPath = join(dir, "main.wasm");
  const buildArgs = [
    BPL_CLI,
    "build",
    sourcePath,
    "--target",
    options.target ?? "wasm32-unknown-unknown",
    "-o",
    wasmPath,
  ];

  if (options.optimize) buildArgs.push("-O", options.optimize);
  if (options.wasmRuntime) {
    buildArgs.push("--wasm-runtime", options.wasmRuntime);
  }

  try {
    const result = spawnSync("bun", buildArgs, {
      cwd: process.cwd(),
      encoding: "utf-8",
      env: { ...process.env, NO_COLOR: "1" },
      maxBuffer: 1024 * 1024 * 16,
    });

    if (result.status !== 0) {
      throw new Error(
        [
          "Expected wasm build to succeed.",
          `status: ${result.status}`,
          result.stdout ? `stdout:\n${result.stdout}` : "",
          result.stderr ? `stderr:\n${result.stderr}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    expect(existsSync(wasmPath)).toBe(true);
    const bytes = readFileSync(wasmPath);
    expect(bytes.subarray(0, 4).toString("binary")).toBe("\0asm");

    const instantiated: any = await WebAssembly.instantiate(
      bytes,
      (options.imports ?? {}) as any,
    );
    const instance =
      instantiated instanceof WebAssembly.Instance
        ? instantiated
        : instantiated.instance;
    return instance.exports as WasmExports;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

class WasmExit extends Error {
  constructor(readonly code: number) {
    super(`wasm exit(${code})`);
  }
}

function createHostImports(argv: string[] = []) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const encodedArgs = argv.map((arg) => encoder.encode(arg));
  const errors: Array<{
    code: number;
    detail: string | null;
    func: string | null;
    line: number;
    col: number;
  }> = [];
  let exports: WasmExports | undefined;
  let stdout = "";
  let stderr = "";

  function getMemory(): WebAssembly.Memory {
    const memory = exports?.memory;
    if (!(memory instanceof WebAssembly.Memory)) {
      throw new Error("Hosted wasm module did not export memory.");
    }
    return memory;
  }

  function readBytes(ptr: number, len: number): Uint8Array {
    return new Uint8Array(getMemory().buffer, ptr, len);
  }

  function readString(ptr: number): string | null {
    if (ptr === 0) {
      return null;
    }
    const memory = new Uint8Array(getMemory().buffer);
    let end = ptr;
    while (end < memory.length && memory[end] !== 0) {
      end++;
    }
    return decoder.decode(memory.subarray(ptr, end));
  }

  const imports: WasmImportObject = {
    env: {
      __bpl_host_write(fd: number, ptr: number, len: number) {
        const text = decoder.decode(readBytes(ptr, len));
        if (fd === 2) {
          stderr += text;
        } else {
          stdout += text;
        }
      },
      __bpl_host_exit(code: number) {
        throw new WasmExit(code);
      },
      __bpl_host_argc() {
        return encodedArgs.length;
      },
      __bpl_host_argv_len(index: number) {
        return encodedArgs[index]?.length ?? -1;
      },
      __bpl_host_argv_copy(index: number, ptr: number) {
        const arg = encodedArgs[index];
        if (!arg) {
          return;
        }
        readBytes(ptr, arg.length).set(arg);
      },
      __bpl_host_error(
        code: number,
        detailPtr: number,
        funcPtr: number,
        line: number,
        col: number,
      ) {
        errors.push({
          code,
          detail: readString(detailPtr),
          func: readString(funcPtr),
          line,
          col,
        });
      },
    },
  };

  return {
    imports,
    attach(moduleExports: WasmExports) {
      exports = moduleExports;
    },
    stdout: () => stdout,
    stderr: () => stderr,
    errors,
  };
}

function getMain(exports: WasmExports): MainExport {
  const main = exports.main;
  if (typeof main !== "function") {
    throw new Error("Standalone wasm module did not export main.");
  }
  return main as MainExport;
}

describe("WebAssembly runtime execution", () => {
  it("has a standalone wasm linker when required by CI", () => {
    if (REQUIRE_WASM_LINKER && !standaloneWasmLinker) {
      throw new Error(formatRequiredWasmLinkerError(getWasmLinkerCandidates()));
    }
  });

  it("reports optional wasm runtime skip prerequisites", () => {
    if (standaloneWasmLinker) {
      expect(standaloneWasmLinker).toBeString();
      return;
    }

    const message = formatOptionalWasmRuntimeSkipMessage(
      getWasmLinkerCandidates(),
    );
    console.warn(message);
    expect(message).toContain("Skipping wasm runtime execution");
    expect(message).toContain("Checked candidates:");
    expect(message).toContain("BPL_REQUIRE_WASM_LD=1");
  });

  wasmIt("executes exported main from a standalone wasm artifact", async () => {
    const exports = await compileWasmSource(`
frame main() ret int {
    local total: int = 0;
    loop (local i: int = 0; i < 7; i = i + 1) {
        total = total + i;
    }
    return total * 2;
}
`);

    expect(getMain(exports)(0, 0)).toBe(42);
  });

  wasmIt("executes a mixed feature program as standalone wasm", async () => {
    const exports = await compileWasmSource(`
extern malloc(size: long) ret *void;
extern free(ptr: *void) ret void;
extern strlen(value: string) ret long;

struct Pair {
    left: int,
    right: int,

    frame sum(this: *Pair) ret int {
        return this.left + this.right;
    }
}

struct Box<T> {
    value: T,
}

enum Step {
    Add(int),
    Scale { factor: int },
    Stop,
}

frame fib(n: int) ret int {
    if (n < 2) {
        return n;
    }
    return fib(n - 1) + fib(n - 2);
}

frame apply(step: Step, value: int) ret int {
    return match (step) {
        Step.Add(amount) => value + amount,
        Step.Scale { factor: f } => value * f,
        Step.Stop => value,
    };
}

frame main() ret int {
    local pair: Pair = Pair { left: 8, right: 13 };
    local boxed: Box<int> = Box<int> { value: pair.sum() };
    local transform: Lambda<int>(int) = |x: int| {
        return x * 2 + 1;
    };
    local values: int[4] = [1, 2, 3, 4];
    local total: int = 0;

    loop (local i: int = 0; i < 4; i = i + 1) {
        total = total + values[i];
    }

    local raw: *i8 = cast<*i8>(malloc(4));
    raw[0] = cast<i8>(5);
    raw[1] = cast<i8>(7);
    local bytes: int = cast<int>(raw[0]) + cast<int>(raw[1]);
    free(cast<*void>(raw));

    local stepped: int = apply(Step.Scale { factor: 3 }, boxed.value);
    local added: int = apply(Step.Add(4), stepped);
    local stopped: int = apply(Step.Stop, added);

    return transform(total) + stopped + fib(6) + bytes + cast<int>(strlen("wasm"));
}
`);

    expect(getMain(exports)(0, 0)).toBe(112);
  });

  // BUG-821: malloc grows linear memory, returns null when it cannot, and
  // free makes blocks reusable.
  wasmIt("grows memory in malloc and reuses freed blocks", async () => {
    const exports = await compileWasmSource(`
extern malloc(size: long) ret *void;
extern free(ptr: *void) ret void;

frame main() ret int {
    local size: int = 64 * 1024 * 1024;
    local big: *u8 = cast<*u8>(malloc(cast<long>(size)));
    if (big == nullptr) {
        return 1;
    }
    big[size - 1] = cast<u8>(7);
    loop (local i: int = 0; i < 20000; i = i + 1) {
        local small: *u8 = cast<*u8>(malloc(cast<long>(1000)));
        small[999] = cast<u8>(1);
        free(cast<*void>(small));
        local large: *u8 = cast<*u8>(malloc(cast<long>(200000)));
        large[199999] = cast<u8>(1);
        free(cast<*void>(large));
    }
    # A second free of the same block is ignored.
    local twice: *void = malloc(cast<long>(100));
    free(twice);
    free(twice);
    local a: *void = malloc(cast<long>(100));
    local b: *void = malloc(cast<long>(100));
    if (a == b) {
        return 2;
    }
    # Freeing pointers malloc never returned is ignored.
    free(nullptr);
    free(cast<*void>(&size));
    return cast<int>(big[size - 1]);
}
`);
    const memory = exports.memory as WebAssembly.Memory;
    const malloc = exports.malloc as (size: bigint) => number;
    const free = exports.free as (ptr: number) => void;

    expect(getMain(exports)(0, 0)).toBe(7);
    // 64 MiB plus a few pages: the allocate/free loop reused its blocks.
    const afterMain = memory.buffer.byteLength;
    expect(afterMain).toBeGreaterThanOrEqual(64 * 1024 * 1024);
    expect(afterMain).toBeLessThan(66 * 1024 * 1024);

    expect(malloc(1n << 40n)).toBe(0);
    expect(malloc(3n << 30n)).toBe(0);
    expect(memory.buffer.byteLength).toBe(afterMain);

    const block = malloc(5000n);
    expect(block).not.toBe(0);
    expect(block % 8).toBe(0);
    free(block);
    expect(malloc(6000n)).toBe(block);
  });

  wasmIt("runs freestanding string helpers through runtime_wasm", async () => {
    const exports = await compileWasmSource(`
extern strlen(value: string) ret long;
extern strcmp(left: string, right: string) ret int;
extern strcpy(dest: string, src: string) ret string;
extern strcat(dest: string, src: string) ret string;
extern strncmp(left: string, right: string, count: long) ret int;
extern atoi(value: string) ret int;
extern malloc(size: long) ret *void;
extern free(ptr: *void) ret void;

frame main() ret int {
    local buffer: string = cast<string>(malloc(32));
    strcpy(buffer, "bp");
    strcat(buffer, "l");

    if (strlen(buffer) != 3) {
        free(cast<*void>(buffer));
        return 1000;
    }
    if (strcmp(buffer, "bpl") != 0) {
        free(cast<*void>(buffer));
        return 2000;
    }
    if (strncmp(buffer, "bpm", 2) != 0) {
        free(cast<*void>(buffer));
        return 3000;
    }
    if (strncmp(buffer, "bpa", 3) <= 0) {
        free(cast<*void>(buffer));
        return 4000;
    }
    if (atoi(" -42xyz") != -42) {
        free(cast<*void>(buffer));
        return 5000;
    }

    free(cast<*void>(buffer));
    return 3;
}
`);

    expect(getMain(exports)(0, 0)).toBe(3);
  });

  wasmIt(
    "runs freestanding allocation helpers through runtime_wasm",
    async () => {
      const exports = await compileWasmSource(`
extern malloc(size: long) ret *void;
extern free(ptr: *void) ret void;

frame main() ret int {
    local raw: *i8 = cast<*i8>(malloc(8));
    raw[0] = cast<i8>(40);
    raw[1] = cast<i8>(2);
    local total: int = cast<int>(raw[0]) + cast<int>(raw[1]);
    free(cast<*void>(raw));
    return total;
}
`);

      expect(getMain(exports)(0, 0)).toBe(42);
    },
  );

  wasmIt(
    "runs freestanding memory intrinsics through wasm lowering",
    async () => {
      const exports = await compileWasmSource(`
extern malloc(size: long) ret *void;
extern free(ptr: *void) ret void;
extern memset(dest: *void, value: int, size: int) ret *void;
extern memcpy(dest: *void, src: *void, size: int) ret *void;
extern memmove(dest: *void, src: *void, size: int) ret *void;

frame main() ret int {
    local buffer: *i8 = cast<*i8>(malloc(16));
    local copy: *i8 = cast<*i8>(malloc(16));
    local fill: int = 65;
    local size: int = 8;

    if (memset(cast<*void>(buffer), fill, size) != cast<*void>(buffer)) {
        return 1;
    }
    buffer[1] = cast<i8>(66);
    buffer[2] = cast<i8>(67);

    if (memcpy(cast<*void>(copy), cast<*void>(buffer), size) != cast<*void>(copy)) {
        return 2;
    }
    memmove(cast<*void>(copy + 2), cast<*void>(copy), 4);

    local result: int = cast<int>(copy[0]) + cast<int>(copy[1]) + cast<int>(copy[2]) + cast<int>(copy[3]);
    free(cast<*void>(buffer));
    free(cast<*void>(copy));

    if (result != 262) {
        return result;
    }
    return 0;
}
`);

      expect(getMain(exports)(0, 0)).toBe(0);
    },
  );

  wasmIt(
    "routes hosted wasm stdout and exit through host imports",
    async () => {
      const host = createHostImports();
      const exports = await compileWasmSource(
        `
extern printf(fmt: string, ...) ret int;
extern puts(value: string) ret int;
extern putchar(value: int) ret int;
extern exit(code: int) ret void;

frame main() ret int {
    printf("hello ");
    puts("wasm");
    putchar(33);
    exit(7);
    return 99;
}
`,
        { wasmRuntime: "host", imports: host.imports },
      );
      host.attach(exports);

      let exitCode: number | undefined;
      try {
        getMain(exports)(0, 0);
      } catch (error) {
        expect(error).toBeInstanceOf(WasmExit);
        exitCode = (error as WasmExit).code;
      }
      expect(exitCode).toBe(7);
      expect(host.stdout()).toBe("hello wasm\n!");
    },
  );

  wasmIt(
    "routes hosted wasm stdout and stderr through fd-based imports",
    async () => {
      const host = createHostImports();
      const exports = await compileWasmSource(
        `
extern dprintf(fd: int, fmt: string, ...) ret int;
extern write(fd: int, buf: *char, count: int) ret int;

frame main() ret int {
    local bang: char = '!';
    local outLen: int = dprintf(1, "stdout line\\n");
    local errLen: int = dprintf(2, "stderr line\\n");
    write(1, &bang, 1);
    if (outLen != 12) {
        return 1;
    }
    if (errLen != 12) {
        return 2;
    }
    return 0;
}
`,
        { wasmRuntime: "host", imports: host.imports },
      );
      host.attach(exports);

      expect(getMain(exports)(0, 0)).toBe(0);
      expect(host.stdout()).toBe("stdout line\n!");
      expect(host.stderr()).toBe("stderr line\n");
    },
  );

  wasmIt(
    "handles uncaught string throws in freestanding and hosted wasm",
    async () => {
      const source = 'frame main() ret int { throw "problem"; }';
      const standalone = await compileWasmSource(source);
      expect(() => getMain(standalone)(0, 0)).toThrow(WebAssembly.RuntimeError);
      const host = createHostImports();
      const hosted = await compileWasmSource(source, {
        wasmRuntime: "host",
        imports: host.imports,
      });
      host.attach(hosted);
      let code: number | undefined;
      try {
        getMain(hosted)(0, 0);
      } catch (error) {
        expect(error).toBeInstanceOf(WasmExit);
        code = (error as WasmExit).code;
      }
      expect(code).toBe(1);
      expect(host.stdout()).toBe("");
      expect(host.stderr()).toBe("Uncaught exception\n");
    },
  );

  wasmIt(
    "uses portable write counts and rejects invalid hosted descriptors and ranges",
    async () => {
      const host = createHostImports();
      const exports = await compileWasmSource(
        `
import write from "std/c.bpl";
frame main() ret int {
    local text:string="write";
    if(write(1,text,5)!=5 || write(2,text,5)!=5) {return 1;}
    if(write(3,text,5)!=-1 || write(1,text,-1)!=-1) {return 2;}
    if(write(1,text,4294967296)!=-1 || write(1,nullptr,1)!=-1) {return 3;}
    if(write(1,nullptr,0)!=0) {return 4;}
    local invalid:*char=cast<*char>(4294967295 as long);
    if(write(1,invalid,0)!=0 || write(1,invalid,1)!=-1) {return 5;}
    return 0;
}
`,
        { wasmRuntime: "host", imports: host.imports },
      );
      host.attach(exports);
      expect(getMain(exports)(0, 0)).toBe(0);
      expect(host.stdout()).toBe("write");
      expect(host.stderr()).toBe("write");
    },
  );

  wasmIt(
    "promotes generic narrow arguments in hosted wasm printf",
    async () => {
      const host = createHostImports();
      const exports = await compileWasmSource(
        `
extern printf(format:string,...) ret int;
frame emit<T>(value:T) {printf("%d\\n",value);}
frame relay<U>(value:U) {emit<U>(value);}
frame floating<T>(value:T) {printf("%.2f\\n",value);}
frame main() ret int {
    emit<u8>(255 as u8); relay<ushort>(65535 as ushort);
    relay<i8>(-128 as i8); floating<f32>(1.25 as f32);
    return 0;
}
`,
        { wasmRuntime: "host", imports: host.imports },
      );
      host.attach(exports);
      expect(getMain(exports)(0, 0)).toBe(0);
      expect(host.stdout()).toBe("255\n65535\n-128\n1.25\n");
    },
  );

  wasmIt(
    "formats hosted wasm printf and dprintf dynamic arguments",
    async () => {
      const host = createHostImports();
      const exports = await compileWasmSource(
        `
extern printf(fmt: string, ...) ret int;
extern dprintf(fd: int, fmt: string, ...) ret int;

frame main() ret int {
    local name: string = "wasm";
    local marker: char = 'A';
    local outLen: int = printf("%s=%d%c\\n", name, 42, 33);
    local errLen: int = dprintf(2, "err:%d:%s%c\\n", -7, "ok", 63);
    local percentLen: int = printf("literal %% %c\\n", marker);

    if (outLen != 9) {
        return outLen;
    }
    if (errLen != 11) {
        return errLen;
    }
    if (percentLen != 12) {
        return percentLen;
    }
    return 0;
}
`,
        { wasmRuntime: "host", imports: host.imports },
      );
      host.attach(exports);

      expect(getMain(exports)(0, 0)).toBe(0);
      expect(host.stdout()).toBe("wasm=42!\nliteral % A\n");
      expect(host.stderr()).toBe("err:-7:ok?\n");
    },
  );

  wasmIt("formats hosted wasm printf fixed-point float arguments", async () => {
    const host = createHostImports();
    const exports = await compileWasmSource(
      `
extern printf(fmt: string, ...) ret int;

frame main() ret int {
    local height: float = 5.6;
    local delta: float = -3.25;
    printf("Height: %.1f value=%.2f\\n", height, delta);
    return 0;
}
`,
      { wasmRuntime: "host", imports: host.imports },
    );
    host.attach(exports);

    expect(getMain(exports)(0, 0)).toBe(0);
    expect(host.stdout()).toBe("Height: 5.6 value=-3.25\n");
    expect(host.stderr()).toBe("");
  });

  wasmIt(
    "formats hosted wasm printf hex and integer width arguments",
    async () => {
      const host = createHostImports();
      const exports = await compileWasmSource(
        `
extern printf(fmt: string, ...) ret int;

frame main() ret int {
    local len: int = printf("hex=%x upper=%X zero=%04d wide=%5d\\n", 48879, 48879, 7, 42);
    if (len != 41) {
        return len;
    }
    return 0;
}
`,
        { wasmRuntime: "host", imports: host.imports },
      );
      host.attach(exports);

      expect(getMain(exports)(0, 0)).toBe(0);
      expect(host.stdout()).toBe("hex=beef upper=BEEF zero=0007 wide=   42\n");
      expect(host.stderr()).toBe("");
    },
  );

  wasmExceptionsIt("catches exceptions across frames with defers", async () => {
    const host = createHostImports();
    const exports = await compileWasmSource(
      `
extern printf(fmt: string, ...) ret int;

struct Err {
    code: int,
}

frame thrower(x: int) ret int {
    defer printf("unwind %d\\n", x);
    if (x > 2) {
        throw Err { code: x * 10 };
    }
    return x;
}

frame relay(x: int) ret int {
    try {
        return thrower(x);
    } catch (e: long) {
        return cast<int>(e);
    }
}

frame main() ret int {
    local kept: int = 1;
    try {
        kept = relay(1) + 4;
        kept = relay(3);
    } catch (e: Err) {
        printf("caught %d kept %d\\n", e.code, kept);
    }
    try {
        throw 7;
    } catch (e: int) {
        return e - 7;
    }
    return 1;
}
`,
      { wasmRuntime: "host", imports: host.imports },
    );
    host.attach(exports);

    expect(getMain(exports)(0, 0)).toBe(0);
    expect(host.stdout()).toBe("unwind 1\nunwind 3\ncaught 30 kept 5\n");
  });

  wasmExceptionsIt("catches checked runtime errors inside a try", async () => {
    const host = createHostImports();
    const exports = await compileWasmSource(
      `
extern printf(fmt: string, ...) ret int;

struct P {
    x: int,
}

frame main() ret int {
    local zero: int = 0;
    local a: int[2] = [1, 2];
    try {
        printf("%d\\n", a[zero + 5]);
    } catch (e: IndexOutOfBoundsError) {
        printf("index\\n");
    }
    try {
        local p: *P = cast<*P>(nullptr);
        printf("%d\\n", p.x);
    } catch (e: NullAccessError) {
        printf("null\\n");
    }
    try {
        printf("%d\\n", 10 / zero);
    } catch (e: DivisionByZeroError) {
        printf("division\\n");
    }
    return 0;
}
`,
      { wasmRuntime: "host", imports: host.imports },
    );
    host.attach(exports);

    expect(getMain(exports)(0, 0)).toBe(0);
    expect(host.stdout()).toBe("index\nnull\ndivision\n");
  });

  // BUG-486: at -O0 LLVM selected a 64-bit address for a global array indexed
  // with an i64, so the module failed WebAssembly validation.
  wasmIt("indexes global arrays in unoptimized wasm32 builds", async () => {
    const host = createHostImports();
    const exports = await compileWasmSource(
      `
extern printf(fmt: string, ...) ret int;

global bytes: u8[4] = [cast<u8>(1), cast<u8>(2), cast<u8>(3), cast<u8>(4)];
global longs: long[2] = [cast<long>(5), cast<long>(6)];

frame main() ret int {
    local i: int = 2;
    bytes[i & 3] = bytes[(i + 1) & 3] + cast<u8>(1);
    longs[i & 1] = longs[(i + 1) & 1] * cast<long>(2);
    printf("%d %lld\\n", cast<int>(bytes[2]), longs[0]);
    return 0;
}
`,
      { wasmRuntime: "host", imports: host.imports },
    );
    host.attach(exports);

    expect(getMain(exports)(0, 0)).toBe(0);
    expect(host.stdout()).toBe("5 12\n");
  });

  // Hosted printf reads `%i`, `%u` and 64-bit `%l`/`%ll` conversions; it
  // used to print them literally without consuming their arguments.
  wasmIt(
    "formats hosted wasm printf 64-bit, unsigned and %i arguments",
    async () => {
      const host = createHostImports();
      const exports = await compileWasmSource(
        `
extern printf(fmt: string, ...) ret int;

frame main() ret int {
    local minLong: long = cast<long>(-9223372036854775807) - cast<long>(1);
    local len: int = printf("%lld %llu %llx %llX %ld %lu %u %i|%lld %d\\n", minLong, cast<ulong>(18446744073709551615), cast<ulong>(3735928559), cast<ulong>(255), cast<long>(-42), cast<ulong>(42), cast<uint>(4294967295), -7, cast<long>(0), 9);
    if (len != 79) {
        return len;
    }
    return 0;
}
`,
        { wasmRuntime: "host", imports: host.imports },
      );
      host.attach(exports);

      expect(getMain(exports)(0, 0)).toBe(0);
      expect(host.stdout()).toBe(
        "-9223372036854775808 18446744073709551615 deadbeef FF -42 42 4294967295 -7|0 9\n",
      );
      expect(host.stderr()).toBe("");
    },
  );

  // BUG-485: an extern declared without its C return type (`extern
  // printf(fmt: string, ...);`) was called as `void`, which does not match
  // the runtime's `i32` definition, so hosted wasm printed garbage or
  // trapped. Known C functions keep their `int` return type (R-EXTERN-8).
  wasmIt("calls printf declared without a return type", async () => {
    const host = createHostImports();
    const exports = await compileWasmSource(
      `
extern printf(fmt: string, ...);

frame main() ret int {
    printf("%d %s\\n", 5, "ok");
    local n: int = printf("ab\\n");
    return n - 3;
}
`,
      { wasmRuntime: "host", imports: host.imports },
    );
    host.attach(exports);

    expect(getMain(exports)(0, 0)).toBe(0);
    expect(host.stdout()).toBe("5 ok\nab\n");
  });

  // BUG-867: LLVM turned the runtime's strlen into a call to itself.
  for (const optimize of ["1", "3"]) {
    wasmIt(`runs string functions at -O${optimize}`, async () => {
      const exports = await compileWasmSource(
        `
import [String] from "std/string.bpl";
import strlen, strcpy, strcat from "std/c.bpl";

frame main() ret int {
    local buffer: char[16];
    local text: string = cast<string>(&buffer[0]);
    strcpy(text, "ab");
    strcat(text, "cde");
    local copy: String = String.new(text);
    defer copy.destroy();
    return (cast<int>(strlen(text)) * 1000) + (copy.length * 100) + cast<int>(copy.data[4]);
}
`,
        { optimize },
      );
      expect(getMain(exports)(0, 0)).toBe(5601);
    });
  }

  // BUG-868: LLVM rewrote these into memcmp, puts, fwrite and stpcpy calls.
  wasmIt(
    "keeps optimized code off C functions wasm does not have",
    async () => {
      const source = `
import printf, fprintf, sprintf, strcmp from "std/c.bpl";

struct Triple {
    a: int,
    b: int,
    c: long,
}

frame same(left: *Triple, right: *Triple) ret bool {
    return (left.a == right.a) && (left.b == right.b) && (left.c == right.c);
}

global other: string = "hello";

frame main(argc: int, _argv: **char) ret int {
    local buffer: char[32];
    local text: string = cast<string>(&buffer[0]);
    sprintf(text, "%s", other);
    printf("%s\\n", text);
    printf("done\\n");
    fprintf(nullptr, "error\\n");
    local left: Triple = Triple { a: argc, b: 2, c: 3 };
    local right: Triple = Triple { a: argc, b: 2, c: 3 };
    if (!same(&left, &right) || !(left == right)) {
        return 1;
    }
    right.c = 4;
    if (same(&left, &right) || (left == right)) {
        return 2;
    }
    return strcmp(text, "hello");
}
`;
      const freestanding = await compileWasmSource(source, { optimize: "3" });
      expect(getMain(freestanding)(7, 0)).toBe(0);

      const host = createHostImports();
      const hosted = await compileWasmSource(source, {
        wasmRuntime: "host",
        imports: host.imports,
        optimize: "3",
      });
      host.attach(hosted);
      expect(getMain(hosted)(7, 0)).toBe(0);
      expect(host.stdout()).toBe("hello\ndone\n");
      expect(host.stderr()).toBe("error\n");
    },
  );

  // BUG-866: snprintf wrote an empty string, so numbers printed as nothing.
  wasmIt(
    "formats numbers and interpolated strings like the native build",
    async () => {
      const doubles = [
        "0.0",
        "-0.0",
        "0.5",
        "2.5",
        "9.995",
        "0.0001234",
        "999999.5",
        "123456789012345.678",
        "-98765432109876543210.0",
      ];
      const formats = ["%f", "%.0f", "%12.3f|", "%-10.1e|", "%g", "%+.3G"];
      const source = `
import [String] from "std/string.bpl";
import printf, snprintf from "std/c.bpl";

frame main() ret int {
    local text: String = \`\${-42} \${cast<ulong>(18446744073709551615)} \${cast<short>(-7)} \${2.5} \${true} \${'q'}\`;
    printf("%s\\n", text.data);
    text.destroy();
    local buffer: char[8];
    local cut: int = snprintf(cast<string>(&buffer[0]), 8, "%d-%s", 12345, "abcdef");
    printf("%s %d\\n", cast<string>(&buffer[0]), cut);
    printf("%+d|% d|%05d|%-5d|%.3d|%x|%#X|%#o\\n", 5, 5, -42, 42, 7, 255, 255, 8);
    printf("%lld|%llu|%lx|%hd|%hhu\\n", cast<long>(-9), cast<ulong>(9), cast<long>(255), 65535, 257);
    printf("%10s|%-10s|%.2s|%*d|%c|%%\\n", "right", "left", "cut", 6, 42, 33);
${doubles.map((value) => formats.map((format) => `    printf("${format} ", ${value});`).join("\n")).join("\n")}
    return 0;
}
`;
      const dir = mkdtempSync(join(tmpdir(), "bpl-wasm-format-"));
      let native: string;
      try {
        const sourcePath = join(dir, "main.bpl");
        writeFileSync(sourcePath, source);
        const run = spawnSync("bun", [BPL_CLI, "run", sourcePath], {
          encoding: "utf-8",
        });
        expect(run.stderr).toBe("");
        native = run.stdout;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      expect(native).toStartWith(
        "-42 18446744073709551615 -7 2.500000 true q\n12345-a 12\n",
      );

      for (const optimize of ["0", "3"]) {
        const host = createHostImports();
        const exports = await compileWasmSource(source, {
          wasmRuntime: "host",
          imports: host.imports,
          optimize,
        });
        host.attach(exports);
        expect(getMain(exports)(0, 0)).toBe(0);
        expect(host.stdout()).toBe(native);
      }
    },
    60000,
  );

  wasmIt("keeps hosted wasm printf edge cases predictable", async () => {
    const host = createHostImports();
    const exports = await compileWasmSource(
      `
extern printf(fmt: string, ...) ret int;

frame main() ret int {
    local missing: string = cast<string>(nullptr);
    local minValue: int = -2147483647 - 1;
    local nullLen: int = printf("null=%s\\n", missing);
    local intLen: int = printf("zero=%d min=%d\\n", 0, minValue);
    local danglingLen: int = printf("dangling:%");
    local unsupportedLen: int = printf(" unsupported=%q next=%d\\n", 123, 7);

    if (nullLen != 12) {
        return nullLen;
    }
    if (intLen != 23) {
        return intLen;
    }
    if (danglingLen != 10) {
        return danglingLen;
    }
    if (unsupportedLen != 25) {
        return unsupportedLen;
    }
    return 0;
}
`,
      { wasmRuntime: "host", imports: host.imports },
    );
    host.attach(exports);

    expect(getMain(exports)(0, 0)).toBe(0);
    expect(host.stdout()).toBe(
      "null=(null)\nzero=0 min=-2147483648\ndangling:% unsupported=%q next=123\n",
    );
    expect(host.stderr()).toBe("");
  });

  wasmIt("routes hosted wasm args through host imports", async () => {
    const host = createHostImports(["program", "left", "right"]);
    const exports = await compileWasmSource(
      `
extern __bpl_argc() ret int;
extern __bpl_argv_get(index: int) ret string;
extern strcmp(left: string, right: string) ret int;

frame main() ret int {
    if (__bpl_argc() != 3) {
        return 1;
    }
    if (strcmp(__bpl_argv_get(1), "left") != 0) {
        return 2;
    }
    if (strcmp(__bpl_argv_get(2), "right") != 0) {
        return 3;
    }
    return 0;
}
`,
      { wasmRuntime: "host", imports: host.imports },
    );
    host.attach(exports);

    expect(getMain(exports)(0, 0)).toBe(0);
  });

  wasmIt("runs hosted wasm argv through stdlib String helpers", async () => {
    const host = createHostImports(["program", "alpha", "beta"]);
    const exports = await compileWasmSource(
      `
import [String] from "std/string.bpl";

extern __bpl_argc() ret int;
extern __bpl_argv_get(index: int) ret string;

frame main() ret int {
    if (__bpl_argc() != 3) {
        return 10;
    }

    local first: String = String.new(__bpl_argv_get(1));
    local second: String = String.new(__bpl_argv_get(2));
    local result: int = first.length * 10 + second.length;
    first.destroy();
    second.destroy();
    return result;
}
`,
      { wasmRuntime: "host", imports: host.imports },
    );
    host.attach(exports);

    expect(getMain(exports)(0, 0)).toBe(54);
  });

  wasmIt("routes checked runtime failures to wasm traps", async () => {
    const exports = await compileWasmSource(`
frame main() ret int {
    local zero: int = 0;
    return 10 / zero;
}
`);

    expect(() => getMain(exports)(0, 0)).toThrow(WebAssembly.RuntimeError);
  });

  wasmIt(
    "reports checked runtime failures through hosted wasm error hooks",
    async () => {
      const host = createHostImports();
      const exports = await compileWasmSource(
        `
frame main() ret int {
    local zero: int = 0;
    return 10 / zero;
}
`,
        { wasmRuntime: "host", imports: host.imports },
      );
      host.attach(exports);

      expect(() => getMain(exports)(0, 0)).toThrow(WebAssembly.RuntimeError);
      expect(host.errors[0]?.code).toBe(3);
      expect(host.errors[0]?.func).toBe("main");
    },
  );

  for (const testCase of [
    {
      name: "null access",
      code: 2,
      source: `
struct Pair {
    left: int,
}

frame main() ret int {
    local pair: *Pair = nullptr;
    return pair.left;
}
`,
    },
    {
      name: "index out of bounds",
      code: 5,
      source: `
frame main() ret int {
    local values: int[2] = [10, 20];
    return values[2];
}
`,
    },
  ]) {
    wasmIt(`reports hosted wasm checked ${testCase.name} errors`, async () => {
      const host = createHostImports();
      const exports = await compileWasmSource(testCase.source, {
        wasmRuntime: "host",
        imports: host.imports,
      });
      host.attach(exports);

      expect(() => getMain(exports)(0, 0)).toThrow(WebAssembly.RuntimeError);
      expect(host.errors[0]?.code).toBe(testCase.code);
      expect([host.errors[0]?.detail, host.errors[0]?.func]).toContain(
        testCase.name === "null access" ? "pair.left" : "main",
      );
    });
  }

  for (const testCase of HOSTED_WASM_EXAMPLE_CORPUS) {
    wasmIt(
      `executes hosted wasm-compatible example: ${testCase.file}`,
      async () => {
        const host = createHostImports(testCase.argv);
        const exports = await compileWasmFile(
          resolve(process.cwd(), testCase.file),
          {
            wasmRuntime: "host",
            imports: host.imports,
          },
        );
        host.attach(exports);

        expect(getMain(exports)(0, 0)).toBe(testCase.expectedReturn);
        expect(host.stdout()).toBe(testCase.expectedStdout);
        expect(host.stderr()).toBe(testCase.expectedStderr);
      },
    );
  }

  for (const testCase of WASM_EXAMPLE_CORPUS) {
    wasmIt(`executes wasm-compatible example: ${testCase.file}`, async () => {
      const exports = await compileWasmFile(
        resolve(process.cwd(), testCase.file),
      );
      expect(getMain(exports)(0, 0)).toBe(testCase.expectedReturn);
    });
  }
});
