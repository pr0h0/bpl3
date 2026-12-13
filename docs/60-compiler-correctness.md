# Compiler Correctness and Fuzz Triage

BPL treats compiler correctness as a release gate. The dedicated correctness
suite compares runtime behavior at `-O0` and `-O3`, validates emitted LLVM IR
with the strongest available verifier, runs promoted fuzz regressions, and
exercises representative programs with sanitizer-backed native binaries when the
host toolchain supports them. Checked runtime failures such as null access,
division by zero, signed integer division overflow, bounds errors, and stack
overflow are part of the correctness surface; optimized builds must preserve the
same BPL-level failure category as debug builds.

## Cross-Platform CI

The `Compiler Correctness` GitHub Actions workflow runs a toolchain matrix:

- Ubuntu 24.04 with the system `clang` and a release runtime build.
- Ubuntu 24.04 with `clang-18` selected as `clang` and a debug runtime build.
- macOS 15 with Apple `clang` and a release runtime build.
- macOS 15 with Homebrew LLVM first on `PATH` and a debug runtime build.

The same workflow also has a Windows runner lane that runs
`bun run test:codegen-cross-platform`. That lane is intentionally limited to
parser, typechecker, codegen, and golden LLVM shape coverage. It validates
documented target triples, including `x86_64-pc-windows-gnu`, without requiring
Windows runtime linking or native execution support. The codegen lane also
guards optimizer-sensitive IR contracts such as preserving signed arithmetic
wrap semantics and avoiding `inbounds` assumptions for unchecked raw pointer
arithmetic.

The broad `bun run test:ci` suite runs only on the primary Ubuntu release leg.
It delegates to the typed runner in `tools/test_ci.ts`, which keeps the suite
order and heavyweight exclusions out of `package.json`. Use
`bun tools/test_ci.ts --list` or `bun tools/test_ci.ts --dry-run` to inspect the
planned commands without executing them; use `bun tools/test_ci.ts --json` when
automation needs the versioned plan. `bun tools/test_ci.ts --help` prints usage
on stdout. Unknown test_ci options exit with status 2 on stderr while stdout
stays empty. `test:ci` rejects `--json=true`, `--list=true`, `--dry-run=true`,
and `--help=true` before planning or running the CI-safe suite. Packed
`test:ci --list` and `test:ci --json` planning does not require a
source-checkout `tests/` directory. The runner builds runtime support first,
runs `tests/PlaygroundExampleContracts.test.ts`,
`tests/Integration.test.ts`, and `tests/PlaygroundExamples.test.ts`, runs the
VS Code extension suite, checks the generated `bpl-v3/cli` registry shim with
`bun run release:cli-registry`, then runs discovered top-level CI-safe unit
tests in sequential batches of at most 50 files. Each batch gets its own step
budget, so adding tests does not force the entire unit suite into one 20-minute
process; the slowest batch of 100 had reached 19 minutes on CI. The
correctness jobs allow 120 minutes, because the CI-safe suite alone takes
about 75 minutes on the Ubuntu runner. Batch discovery preserves sorted coverage without duplicates or skips.
The suite intentionally excludes the full correctness corpora, long fuzz
runners, sanitizer runtime suite, golden LLVM shape suite, and full release
smoke suite because those have dedicated scripts and CI jobs. Each delegated
step is bounded by `BPL_TEST_CI_STEP_TIMEOUT_MS`, which defaults to 1200000
milliseconds; invalid values fall back to that default with an `expected a
positive integer` warning.
CI-safe unit discovery includes `tests/CiTriage.test.ts`, so offline jobs-json
diagnostics run in the broad suite. Focus that path directly with:

```bash
bun test tests/CiTriage.test.ts -t "unreadable and malformed jobs-json"
```

Every matrix leg still runs `bun run check`, `bun run test:correctness`,
`bun run fuzz:validate-artifacts`, and `bun run test:sanitizers`.
`test:correctness` includes standalone wasm runtime execution and the wasm
compatibility sweep, so examples that are declared wasm-compatible must build,
instantiate, and execute under `wasm32-unknown-unknown` when `wasm-ld` is
available. CI sets `BPL_REQUIRE_WASM_LD=1` and configures `WASM_LD`, so wasm
coverage is a required gate instead of an optional skip. The compatibility
matrix in `tests/helpers/wasmCompatibilityMatrix.ts` records whether each
tracked example is `wasm-freestanding`, `wasm-hosted`, `blocked-by-host-api`,
or `native-only`.

To reproduce a matrix runtime build locally:

```bash
CC=clang BPL_RUNTIME_BUILD=release bun run build:runtime
CC=clang-18 BPL_RUNTIME_BUILD=debug bun run build:runtime
```

To reproduce the Windows-safe lane locally:

```bash
bun run test:codegen-cross-platform
```

Integration/example concurrency can be limited with `BPL_INTEGRATION_JOBS`.
`BPL_INTEGRATION_JOBS` must be a positive integer; malformed values are ignored
with a warning and the auto-detected integration job count is used. The focused
contract for that parsing is:

```bash
bun test tests/IntegrationRunner.test.ts
```

ci:triage maps `BPL_INTEGRATION_JOBS` and integration concurrency failures to
that helper test, a bounded `BPL_INTEGRATION_JOBS=4 bun run test:ci` repro, and
the full `bun run test:ci` suite.

Playground example JSON contracts are validated before the full playground
compile/run pass. This keeps bad `args`, `input`, `expectedOutput`, or wasm
metadata from surfacing as noisy compiler/runtime failures. Focus playground
contract failures with:

```bash
bun test tests/PlaygroundExampleContracts.test.ts
bun test tests/PlaygroundWasmExamples.test.ts
bun test tests/PlaygroundExamples.test.ts -t "Example 70|includes advanced"
```

Integration examples use `examples/**/test_config.json` to declare expected
runtime behavior. The harness validates these files before running examples.
Unsupported keys fail with the config file path instead of being silently
ignored. Supported execution fields are:

- `expectedOutput`: string or string array. Each listed line must appear in the
  combined stdout/stderr stream.
- `exitCode`: expected process exit status. Omit it for the default `0`.
- `args`: string array appended after the example path.
- `env`: object of string environment overrides.
- `input`: stdin string passed to the example.
- `timeout`: positive integer timeout in milliseconds.
- `skip_compilation`: boolean that skips the example in the integration suite.

Use canonical camelCase keys. Legacy `expected_output` is rejected because older
configs with that key were ignored by the harness and skipped their output
assertions. Focused config validation commands:

```bash
bun test tests/IntegrationConfig.test.ts
bun test tests/Integration.test.ts -t "valid for the integration harness"
```

To reproduce just the wasm toolchain, runtime, playground linker, and
compatibility coverage (the script builds the native runtime object first,
because some wasm tests compare their output with a native build):

```bash
bun run test:wasm
# Match CI: require a usable wasm linker instead of skipping linker-backed tests.
BPL_REQUIRE_WASM_LD=1 bun run test:wasm
```

When a GitHub Actions run fails, ask the CI triage helper to summarize failed
steps and print focused local commands:

```bash
bun run ci:triage -- https://github.com/pr0h0/bpl3/actions/runs/<run-id>
```

Accepted run locators are a numeric run ID, a GitHub Actions run URL, or a
GitHub Actions job URL:

```bash
bun run ci:triage -- <run-id>
bun run ci:triage -- https://github.com/pr0h0/bpl3/actions/runs/<run-id>/job/<job-id>
```

Malformed run IDs, malformed URLs, non-GitHub URLs, non-actions URLs, and
invalid job URL IDs report usage errors before any GitHub API request. Common
local validation diagnostics include `Invalid GitHub Actions run id: <value>`,
`Expected a numeric GitHub Actions run id or github.com Actions run URL, got <value>`,
and `Invalid GitHub Actions job id in <url>`. Focus that validation path with:

```bash
bun test tests/CiTriage.test.ts -t "invalid run locators"
```

`--repo` must be `owner/name` when triaging a repository other than the
default. Invalid repository values report
`Expected --repo as owner/name, got <value>`. Repository validation is a usage
error before any GitHub API request, so it is different from authentication,
rate-limit, or missing-run failures from GitHub.

Text output uses stable labels for the run summary, failed jobs, failed steps,
and local repro commands:

```text
GitHub Actions triage: pr0h0/bpl3 run <run-id>

Failed jobs:
- Ubuntu system clang release (job <job-id>)
  failed steps:
  - Run CI-safe test suite
  local repro:
  - bun run test:ci
```

Use `--json` for automation. The JSON report is versioned with
`schemaVersion: 1`, `check: "ci-triage"`, `success`, `locator`, `run`,
`checkout`, and `summary`. Use `run.headSha` to identify the exact commit that
failed and `checkout.status` to tell whether the local checkout is `current`,
`stale`, or `unknown` relative to that run. If `checkout.status` is `stale`,
reproduce on the run SHA or confirm current HEAD already fixes it before
patching. For offline triage or tests, pass a saved GitHub jobs API response
instead of calling the network:

```bash
bun run ci:triage -- --json --jobs-json jobs.json <run-id>
```

`--jobs-json` diagnostics are usage errors reported before any GitHub API
request. Missing offline jobs files report
`Unable to read --jobs-json file <path>: file does not exist.` Malformed
offline jobs files report `Unable to parse --jobs-json file <path>:` followed
by the parser reason. Wrong-shape offline jobs fixtures report
`Expected --jobs-json file <path> to contain a GitHub jobs API response with a jobs array.`

`ci:triage` also accepts inline values for automation:

```bash
bun run ci:triage -- --json --jobs-json=jobs.json --run=<run-id> --repo=owner/repo
```

Malformed inline values such as `--json=true` and `--jobs-json=` fail with
status 2 before any GitHub API request. Focus that parser contract with:

```bash
bun test tests/CiTriage.test.ts -t "inline option values|malformed inline option values"
bun test tests/TestCiRunner.test.ts
```

When text triage output says `No focused local repro command matched this job`:
Inspect the failed step logs first, and add a ci:triage mapping when the failure
pattern is recurring so future runs print a focused local command.

Package import casing failures map to focused resolver and JSON diagnostic
checks. This includes package search directories, package roots, entrypoints,
subpaths, and case-mismatched global versioned package directories. Focus that
triage mapping with:

```bash
bun test tests/CiTriage.test.ts -t "package import casing"
```

Exported package subpath fallback regressions also have a focused triage
mapping, so failures mentioning exported candidates point directly at the
resolver repro:

```bash
bun test tests/PackageResolver.test.ts -t "exported candidates"
bun test tests/CiTriage.test.ts -t "package source-safety JSON failures"
```

Package manifest parity regressions around unsafe legacy `entry` metadata or
manifest diagnostic ordering also map to a focused resolver repro:

```bash
bun test tests/PackageResolver.test.ts -t "legacy entry|metadata failures before later manifest fields"
bun test tests/CiTriage.test.ts -t "package manifest parity failures"
```

When a wasm/toolchain step fails, the triage helper prints the optional wasm
suite, the CI-required linker mode, and the local doctor report command. When
no linker is installed, optional local runs report an optional prerequisite
skip, not a successful wasm execution. Direct `WasmRuntime.test` failures also
include the focused runtime test file:

```bash
bun test tests/WasmRuntime.test.ts
bun run test:wasm
BPL_REQUIRE_WASM_LD=1 bun run test:wasm
bun index.ts doctor --json
```

Use this order for wasm CI failures: run `bun run ci:triage`, inspect
`bpl doctor --json`, then reproduce with
`BPL_REQUIRE_WASM_LD=1 bun run test:wasm`. `BPL_WASM_LINKER_UNAVAILABLE` in the
doctor report means the local optional linker probe failed; CI makes that
condition required through `BPL_REQUIRE_WASM_LD=1`.

Playground browser wasm failures are separate from wasm linker failures. When
the failing step mentions `PlaygroundBrowserWasmRuntime.test`,
`BplWasmHostAdapter.runHostedWasmInBrowser`, or the browser-only compiler hook,
triage should point at the browser-facing contracts first:

```bash
bun test tests/PlaygroundBrowserWasmRuntime.test.ts tests/PlaygroundWasmHostAdapter.test.ts tests/PlaygroundStaticAssets.test.ts tests/WasmHostImportContract.test.ts
bun run test:wasm
bun run check
```

`BplBrowserCompiler.compileToHostedWasm` is a browser compiler-bundle hook, not
a `wasm-ld` prerequisite. Missing it means the playground can still execute
hosted wasm in the browser after the backend `/wasm` endpoint compiles the
module.

The hook contract is intentionally small. The playground calls
`BplBrowserCompiler.compileToHostedWasm({ code, args })`, then sends the
returned `wasmBase64` to
`BplWasmHostAdapter.runHostedWasmInBrowser(wasmBase64, args)`. See
`playground/README.md` for the documented request and response fields.

Timeout failures in CI triage map to the same focused repro commands and
timeout knobs shown by `bpl doctor --json`. Use the focused command first, then
increase only the relevant timeout when the local host is known to be slower:

```bash
BPL_COMPILE_DRIVER_TIMEOUT_MS=600000 bun run test:ci
BPL_PACKAGE_TOOL_TIMEOUT_MS=300000 bun test tests/PackageManager.test.ts
BPL_OBJECT_SYMBOL_TIMEOUT_MS=30000 bun test tests/ObjectFileParser.test.ts
BPL_WASM_LINKER_PROBE_TIMEOUT_MS=5000 bun run test:wasm
BPL_RUN_TIMEOUT_MS=30000 bun test tests/BinaryRunner.test.ts
SANITIZER_RUNTIME_TEST_TIMEOUT_MS=30000 bun test tests/CompilerSanitizerRuntime.test.ts
```

Sanitizer-backed runtime failures are separate from BPL runtime execution
timeouts. `bun run test:sanitizers` compiles representative safe programs and
checked failure paths with `-fsanitize=address,undefined`; the focused file is
also available when a CI log points at the sanitizer suite directly:

```bash
bpl doctor sanitizer --json
bun run test:sanitizers
bun test tests/CompilerSanitizerRuntime.test.ts
```

Use this order for sanitizer CI failures: run `bun run ci:triage`, inspect
`bpl doctor sanitizer --json`, then reproduce with `bun run test:sanitizers`.
`BPL_SANITIZER_RUNTIME_UNAVAILABLE` in the doctor report means the local
compiler could not link ASan/UBSan with compiler-rt/libclang_rt. A BPL runtime
error under sanitizers is different from missing compiler-rt support: runtime
errors mean the sanitizer-backed binary ran and exposed a compiler/runtime
behavior issue, while missing compiler-rt means the local toolchain cannot build
the sanitizer binary yet.
When compiler-rt is unavailable, `CompilerSanitizerRuntime.test` reports Bun
skipped tests instead of counting the sanitizer runtime assertions as successful
execution. That skip is an optional prerequisite skip, not a successful
sanitizer-backed runtime run.

A Bun test timeout in `CompilerSanitizerRuntime.test` means the sanitizer
harness exceeded its test budget; it is not fixed by `BPL_RUN_TIMEOUT_MS`.
`SANITIZER_RUNTIME_TEST_TIMEOUT_MS` must be a positive integer; invalid values
are ignored with a warning and the 30000ms default is used. Use
`BPL_RUN_TIMEOUT_MS` only for BPL executable runtime timeouts reported by
`BinaryRunner` or `runExecutable`.

When package JSON contract, install JSON, or `BPL_LOCKFILE_*` diagnostics fail,
the triage helper points at the focused package automation checks:

```bash
bun test tests/CLIJsonParseability.test.ts -t "package install JSON"
bun test tests/PackageJsonFailureContracts.test.ts
bun test tests/PackageManagerCLI.test.ts -t "install command|doctor packages command"
```

Stale package lock doctor failures map to focused package doctor checks. If CI
mentions `stale-lock-entry`, `lockVerificationKind: "missing-package"`, or a
stale `bpl.lock` entry whose installed package directory is gone, reproduce with:

```bash
bun test tests/PackageManagerCLI.test.ts -t "stale lock entries"
bun test tests/PackageManager.test.ts -t "stale lock entries"
bun index.ts doctor packages --json
```

Untracked package lock doctor failures use the same package doctor entrypoint.
If CI mentions `untracked-package`,
`lockVerificationKind: "untracked-package"`, or an installed package that is
missing from `bpl.lock`, reproduce with:

```bash
bun test tests/PackageManagerCLI.test.ts -t "lock verification drift"
bun test tests/PackageManager.test.ts -t "missing from bpl.lock"
bun index.ts doctor packages --json
```

Duplicate installed package failures map to package manager CLI and API checks
that cover duplicate locked package identities and duplicate untracked package
identities. If CI mentions `duplicate-installed-package`,
`BPL_PACKAGE_DUPLICATE_INSTALLED`, or multiple installed directories declaring
the same package, reproduce with:

```bash
bun test tests/PackageManagerCLI.test.ts -t "duplicate installed package names|duplicate untracked package names"
bun test tests/PackageManager.test.ts -t "duplicate installed package names|duplicate untracked package names"
bun index.ts doctor packages --json
bun index.ts list --tree --json
```

Package docs smoke failures map to the focused package/import docs examples and
package documentation checks. Use the JSON smoke when the failure mentions
`CLIJsonParseability.test` or `package/import docs examples`; use the
MarkdownDocs smoke when the failure mentions package docs smoke snippets:

```bash
bun test tests/CLIJsonParseability.test.ts -t "package/import docs examples"
bun test tests/MarkdownDocs.test.ts -t "package docs document package/import docs smoke fixtures"
```

Release registry sync failures map to `bun run release:cli-registry`. Use
`bun run release:cli-registry` before broader release smoke when `ci:triage`
reports a stale CLI registry shim, because it checks the generated packed
`bpl-v3/cli` shim and declaration files against the implementation registry.
Use `bun tools/cli_json_registry_shim.ts --help` to print direct helper usage
and `bun tools/cli_json_registry_shim.ts --write` to refresh the checked-in
shim files. `release:cli-registry` rejects `--check=true` and `--write=true`
with status 2 before checking or writing generated files. The helper refuses
symlinked shim files or symlinked shim parent paths before reading or writing
the generated files. Focus that helper contract with:

```bash
bun test tests/JsonErrorCodeLists.test.ts
```

The triage mapping is also guarded against the exported JSON error-code
inventory. New `BPL_*` codes in the CLI registry must map to at least one local
repro command, including package install option conflicts, direct archive path
validation, package resolver diagnostics, and wasm linker diagnostics.
Each registry group also has an explicit triage coverage decision, so a new
group must either be mapped to focused repro commands or be deliberately
excluded with a reason in the triage helper tests.

`BPL_RUNTIME_BUILD=debug` compiles `runtime_support.c` with `-O0 -g3`.
`BPL_RUNTIME_BUILD=release` compiles it with `-O2 -g`.

## Fuzz Input Lanes

Each campaign iteration picks one input lane:

- **tokens**: random token streams, which stress the lexer and parser error paths.
- **mutated**: token mutations of valid templates.
- **structured**: valid templates. Their IR must also pass the LLVM verifier.
- **generated** (`fuzz/programGenerator.ts`): random well-typed programs with
  globals, structs with methods and copies, by-value struct parameters,
  struct-returning functions (assigned to struct locals and thrown as
  exceptions),
  functions with statement bodies (early returns out of loops, `switch` and
  `try`, `defer`, writes to globals, parameters and a pointer argument, and
  exceptions that escape to the caller),
  inheritance with virtual dispatch (direct, through `*Parent`, and on a sliced
  copy), tuples returned and destructured, pointers and pointer-writing
  helpers, arrays (copied when passed by value, written through slices,
  read with pointer arithmetic), struct `==`/`!=`, chained assignment,
  nested structs (a struct and an array as fields, a static constructor,
  whole-value copies and assignments), `sizeof` of primitives, `is *Child` on parent pointers, lambdas passed as
  arguments, shifts by up to the operand width, negative divisors,
  enums with payloads and `match`, generic functions and
  structs, a generic function constrained by a spec that some structs
  implement, capturing lambdas (also created inside blocks and loops, with
  shadowing names, locals and early returns), recursion, while, C-style and infinite loops
  with `break`/`continue` and `defer`, `switch` on integers, enum values
  and strings with `fallthrough`, `match` on integers (negative literals and
  guards), `bool`, `double` and tuples, locals declared inside blocks (half of
  them shadowing an outer local or global that their initializer may read),
  interpolated strings (oracle programs only, as they import `String`),
  `defer` blocks writing through pointers
  and to globals, lambdas writing through captured pointers, global arrays, nested `try`/`catch` with exceptions thrown directly
  or from a called function, through intermediate functions that run a
  `defer` or rethrow as another type (including typed clauses that do not
  match and rethrows from a catch body), calls through `Func` pointer
  locals, overloaded functions selected by argument type, `++`/`--` inside
  expressions (on counters nothing else reads, so their final values show
  how often short-circuit operands, ternary branches, `match` arms and
  guards, and `switch` subjects ran), mixed-width integer arithmetic, and `double`/`f32` arithmetic, conversions and comparisons (printed as IEEE bit patterns). They
  are valid by construction, so each one must type-check, produce IR that
  passes the LLVM verifier, and survive a formatter round trip (same meaning,
  idempotent output). A rejection or a formatter defect is reported as a crash.
- **oracle** (with `--differential`): the same generated programs, also run at
  `-O0` and `-O3`. The generator evaluates each program with the language's
  integer semantics (wrapping, R-CONV-2 operand conversion, truncating
  division, low-bit `bool` casts, by-value capture), and records the output in
  `# fuzz-expect:` comments. Both runs must print exactly that output. This
  catches miscompiles and wrong constant folds that are identical at both
  levels, which O0/O3 comparison alone misses. Oracle and generated artifacts
  are not token-minimized, because minimizing would drop the expectation.
  They also exercise operator methods, tuple assignment, bound methods, a
  generic enum, arrays of structs, byte reads of UTF-8 strings, type aliases,
  `T[2][2]` arrays, global structs, nested generics, `Func` fields, closures
  returned from closures, spec dispatch through pointers (including spec pointers returned from functions and kept in struct fields), three-level
  inheritance, nested enums, arrays of tuples, slices, heap lists, automatic
  destructors and implicit `new` constructors. Every sixth `--oracle-only`
  iteration is a multi-file program from `fuzz/moduleProgramGenerator.ts`: a
  diamond of modules sharing globals, with private names repeated across
  modules. Its companion files are `# fuzz-module:` comments in the main source,
  so a saved failure stays one replayable file. Another sixth comes from
  `fuzz/stdlibProgramGenerator.ts`, which checks strings, collections
  (including the ordered `TreeMap` with floor, ceiling and range queries and
  the `LruCache` eviction order, `RingBuffer` at both ends and when full,
  `UnionFind` set sizes and `Trie` prefix queries), `BigInt`, `Decimal`
  (against exact BigInt arithmetic up to the 64-bit limits), `Csv` (RFC 4180
  formatting that must parse back, and malformed quoting),
  `Rational`, `Parse`, dates, paths, URLs, UTF-8, regular expressions, JSON
  (including `JSON.stringify<T>`, `JSON.parse<T>` and `TypeInfo` on random
  structs), the codecs (Ascii85 and Z85 too, with malformed input), `UUID`
  parsing, ordering and v7 creation order, `std/compress` (raw, zlib and gzip
  streams from Node's zlib at random levels, window sizes and strategies, damaged
  zlib streams rejected exactly when Node rejects them, and its own compression
  round-tripped), `Ini` lookups and the text `toText` writes, which must parse
  back to the same entries, `Table` rendering in all three styles with UTF-8 and
  ANSI-coloured cells, `Graph` traversals, shortest paths, Bellman-Ford,
  topological order, components, strongly connected components, spanning
  forests and bipartiteness on graphs with loops and parallel edges, `Bits`
  (and the integer intrinsics behind it), `ByteReader`/`ByteWriter` cursors,
  `ArgParser` on random command lines with subcommands, defaults and errors,
  the `StringUtils` search, trim, split, case-conversion, layout and escaping
  helpers, `Range` lengths, membership, indexing and reversal at the `int`
  extremes, `std/iter` pipelines (ranges, arrays, counters, repeats and
  successors through map, filter, take, skip, the while adapters, stepBy,
  chain, scan, dedupBy, fuse, filterMap, flatMap, enumerate, zip and chunks
  into every consumer and `Peekable`), `SemVer` parsing, precedence, bumps
  and npm ranges (against a node-semver style desugaring), the integer
  `std/math` functions (number theory, floor division, checked arithmetic and
  Miller-Rabin primality) against BigInt, `Result` combinator chains and
  `ScopeStack` scoping, `Ansi` colour and cursor sequences, `paint`, and
  `strip`/`visibleWidth` on text mixing UTF-8, CSI, OSC, lone and
  unterminated escapes, `Duration` parsing of Go-style and ISO 8601 text
  and reading back `format`/`formatIso` up to the limits, `Matrix`
  arithmetic, determinant, rank, adjugate, norm and printing on integer
  matrices against exact BigInt models, Gaussian-integer `Complex` and
  integer `Vec2`/`Vec3` arithmetic with integral lengths, the MD5, SHA-1, SHA-2 and HMAC hashes, the `std/hash` checksums
  (FNV-1a, CRC-32, Adler-32) and `std/otp` codes against exact JavaScript and
  Node models; its optional second argument names the blocks to use (such as
  `["csvBlock"]`) for a targeted run. A third comes from
  `fuzz/specProgramGenerator.ts`: random
  hierarchies of generic specs and structs whose declarations reuse a few type
  parameter names, called directly, through `*Spec` and parent pointers, and
  from constrained generic functions, methods and structs, with `is` and `as`
  tests on the way. Half of these are split over several modules by
  `fuzz/moduleSplitter.ts`, which mixes every import form and lets modules
  declare different things under one name; globals move between modules too
  and are written through their imports. These take turns with programs from
  `fuzz/enumProgramGenerator.ts` (generic enums with unit, tuple and struct
  variants that nest in each other, built with and without type arguments and
  through aliases, matched with nested patterns, compared, switched on, thrown
  and caught), from `fuzz/matchProgramGenerator.ts` (matches on nested tuples,
  enums and scalars whose guards print when they are tried, with arms that use
  their bindings in lambdas, `defer` blocks and further matches), from
  `fuzz/closureProgramGenerator.ts` (lambdas, bound methods and functions kept in
  locals, struct fields, arrays, tuples and enums, nested in each other,
  called after the captured variables changed, from `defer` blocks and from
  `catch` clauses, and hiding variables of the same name), from
  `fuzz/anyProgramGenerator.ts` (values of every kind passed as `Any`, told
  apart by type-pattern arms with guards, `is`, `match<T>` and read back with
  `as` and `cast`, with types named through primitive, user and import
  aliases), from `fuzz/genericProgramGenerator.ts` (generic structs, enums
  and aliases instantiated with each other, passed through generic functions
  that call generic functions, generic static and instance methods, a method
  with its own type parameter, spec-constrained functions and structs,
  a generic spec implemented by two generic structs, a generic parent whose
  method a generic child overrides (called through a parent pointer, on a
  value, and after converting the child to the parent), a generic struct
  with overloaded `+`, `-`, `==`, `!=`, `[]` and `[]=` operators used on
  temporaries, variables and inside a generic function,
  generic functions as `Func` values and bound methods of generic structs,
  with `sizeof` of instantiations checked against C layout), from
  `fuzz/asmProgramGenerator.ts` (`intel`, `att` and `llvm` blocks computing on
  locals, parameters, globals, captured variables and `catch` and `match`
  bindings through inputs, outputs and addresses, with pinned registers and
  with and without clobber lists; WebAssembly rounds skip it), from
  `fuzz/variadicProgramGenerator.ts` (native `...T` parameters of every
  element kind called with none to several arguments, forwarded between
  variadic functions and through generic variadics), from
  `fuzz/numericProgramGenerator.ts` (all eight integer types under every
  alias, `double` and `f32`: wrapping arithmetic, division and remainder,
  constant and runtime-masked shifts, right operands of other types, casts
  that truncate, extend, round and saturate, NaN and infinities, implicit
  conversions in initializers, arguments, returns and chained assignments,
  compound assignments and `++`/`--` on locals, fields, array elements,
  pointer targets and globals whose constant initializers the compiler
  folds, `local const` and `global const` values, loop bodies whose `defer`
  runs after every iteration, also one a `switch` case ends with
  `continue`, helpers updating two
  distinct locations through `@[noalias]` pointers, helpers carrying random
  valid function attributes, `if` statements on target constants whose
  branch no target takes calls a function that does not exist, `switch` statements whose
  bodies fall through, break or continue a loop, with floats printed by
  their bits), from
  `fuzz/tupleProgramGenerator.ts` (tuples nested two levels deep holding
  integers, `bool`, `double`, strings, a struct and an array, named directly
  or through aliases, stored in locals, struct fields and arrays, read and
  assigned through element paths, destructured with nested patterns and `_`,
  swapped by tuple assignment, chosen by ternaries, passed by value to
  functions that change their copy and captured by lambdas that return
  them after the original changed), from
  `fuzz/interpolationProgramGenerator.ts` (interpolated strings with
  escapes and printf-like text, holes of every primitive kind at their
  extremes, `-0.0` and infinities, owned and borrowed strings, structs with
  owning and borrowed `toString`, calls, nested interpolations, made in
  loops and helpers and destroyed directly or by `defer`), from
  `fuzz/inheritanceProgramGenerator.ts` (struct hierarchies up to four levels
  deep, some generic over `T` with `T` fields and generic parents, whose
  methods take `this` by pointer or by value, override, read
  inherited fields, call through `this` and call ancestors by name, reached
  on values, through pointers of every
  ancestor type, helpers, arrays of parent pointers and bound methods taken
  from pointers or values and called again after the object changes,
  lambdas capturing a parent pointer or a copy of a value, with
  slicing, inherited static methods, `is`/`as`, `sizeof` and `offsetof`
  checked) and from
  `fuzz/ownershipProgramGenerator.ts`: structs with
  destructors, inherited, nested in structs, arrays, tuples and generic boxes,
  made as locals and temporaries, passed, returned, thrown and caught, also by
  lambdas, between loops, branches, `defer` blocks and early exits. Every value
  prints when it is made and when it is destroyed, so a missing, repeated or
  misplaced destructor changes the output. One round in three of these programs
  also has `fuzz/attributeMutation.ts` mark random functions `@[inline]`,
  `@[noinline]`, `@[always_inline]`, `@[hot]`, `@[cold]`, `@[optsize]`,
  `@[minsize]`, `@[optnone]` or `@[unchecked]`, which must not change their
  output, and another third has `fuzz/targetMutation.ts` put `printf`
  statements under conditions on the target constants, with a call to an
  undefined `extern` in the branch that does not run: only the running branch
  may be compiled, so the program must still link and print the same. A further sixth comes from
  `fuzz/typeMutation.ts`, which damages valid programs: the checker must reject
  the result, or it must compile to valid IR, so an error from code generation is
  a bug, except for an owning value copied by generic code.
  Each oracle program is also compiled with debug information, and
  `fuzz/debugInfoCheck.ts` compares the debug type of every variable with the
  LLVM type it is stored as, and reports two variables with the same name in one
  debugger scope.
  `--oracle-only` (or `FUZZ_ORACLE_ONLY=1`) makes every iteration an oracle
  program, for a local campaign aimed at miscompiles:
  `bun run fuzz -- --oracle-only --iterations 2000 --seeds 0x1,0x2`.
  `--wasm` (or `FUZZ_WASM=1`) marks the programs with `# fuzz-target: wasm`
  and also builds them for `wasm32-unknown-unknown` with the hosted runtime,
  at `-O0` and `-O3`, and runs them with the playground's host adapter; that output must match
  too. It needs `wasm-ld`, and stops with an error without it.
- **differential**: templates whose O0 and O3 behavior must match.
- **C boundary**: `bun run fuzz:c-abi [from] [to] [directory]` lowers random
  signatures with by-value structs for every supported target and compares the
  declarations with clang's. It then builds random programs that are half BPL
  and half C (`fuzz/ffiProgramGenerator.ts`): either side calls the other with
  scalars, enums, structs, struct pointers, exports and callbacks, and the
  receiver prints every field it got. It needs `clang`.
- **cached builds**: `bun run fuzz:cached-build [from] [to] [directory]` builds
  two random multi-module programs in one directory as A, A, B, A with `--cache`,
  with and without `--jobs` and `--debug`. Each build must print what its own
  source says, and building an unchanged program again must compile nothing.
- **language server**: `bun run fuzz:language-server [from] [to] [renames]`
  sends hover, definition, completion, signature help and the other requests
  to generated programs and damaged copies of them. No request may throw, and
  renaming a symbol must leave the program compiling and printing the same
  output, also in multi-module programs whose modules repeat private names
  (renames of imported and exported names are declined). The lane also lints and documents the programs, and checks that
  `bpl lint --fix` removes exactly the unused imports it adds.

To find which statement of a failing generated program diverges, regenerate it
with tracing, which prints every value after each top-level statement. Use the
artifact's seed and pass:
`generateOracleSource(seed, pass, { trace: true })` from `fuzz/compilerFuzz.ts`.

## Fuzz Failure Artifacts

Fuzz campaigns can save both the original failing source and a minimized repro:

```bash
FUZZ_MINIMIZE=1 FUZZ_MINIMIZE_PASSES=8 bun run fuzz:differential
```

The default differential script sets `FUZZ_PROGRESS` from
`FUZZ_DIFFERENTIAL_PROGRESS`, falling back to 12 iterations per seed. That
keeps the short default campaign chatty enough for CI logs without changing
`fuzz:long`; use `FUZZ_DIFFERENTIAL_PROGRESS=<n> bun run fuzz:differential` to
tune the interval.

`FUZZ_SEEDS` and `--seeds` accept a comma-separated list of unsigned 32-bit
seed values. Use decimal or `0x`-prefixed hex values with no empty entries;
invalid or out-of-range seeds fail as usage errors before campaign startup.

For each crash or O0/O3 mismatch, the fuzzer writes:

- `<kind>_seed-..._iter-..._<lane>.bpl` - original repro source.
- `<kind>_seed-..._iter-..._<lane>.min.bpl` - token-minimized repro when minimization is enabled.
- `<kind>_seed-..._iter-..._<lane>.json` - metadata with seed, pass, stage, failure kind, replay command, minimization stats, and O0/O3 expected/actual output for mismatches.

The `pass` field is the fuzz iteration within the seed. For differential
artifacts, `expected` is the `-O0` result and `actual` is the `-O3` result.

When the scheduled `Compiler Fuzz` workflow fails, download the
`compiler-fuzz-crashes` artifact, unpack it so the metadata and source siblings
are in one directory, then ask the helper for deterministic local commands:

```bash
bun run fuzz:repro -- fuzz/crashes
```

The helper accepts an artifact directory, a single `.json` metadata file, or a
`.bpl` source with sibling metadata. It prints commands to replay the exact
artifact, run all explicit replay modes, minimize to the local `.min.bpl` path,
rerun the deterministic seed through the original pass, and promote the fixed
repro into the regression corpus. Paths are rewritten relative to the current
repository, so stale absolute paths from CI metadata do not leak into local
triage commands.

### Fuzz Helper Usage Diagnostics

Fuzz helper usage diagnostics are status 2 failures before artifact discovery,
campaign startup, replay, promotion, or packed source-checkout delegation.
`bun run fuzz:repro` rejects flag values such as `--json=true`, empty artifact
options such as `--input=`, and mixed positional and `--input` artifact paths.
`bun run fuzz` rejects malformed boolean values such as `--minimize maybe` and
empty required values such as `--iterations=`.

Focus those contracts directly with:

```bash
bun test tests/FuzzArtifactRepro.test.ts -t "malformed CLI option values"
bun test tests/CompilerFuzzRunner.test.ts -t "fuzz package wrappers reject malformed option values"
bun test tests/ReleaseHelperSmoke.test.ts -t "exercises packed helper usage paths"
```

## Replay Modes

Use one artifact to rerun every compiler stage that matters during triage:

```bash
bun run fuzz:replay -- --metadata fuzz/crashes/mismatch_seed-...json --mode parser,typecheck,codegen,runtime,differential,sanitizer
```

Modes:

- `parser` lexes and parses the saved source.
- `typecheck` stops after semantic checks.
- `codegen` runs LLVM generation without executing the program.
- `runtime` compiles and runs at `-O0`.
- `differential` verifies emitted LLVM IR, then compares `-O0` and `-O3`
  runtime behavior. For checked BPL runtime failures it compares the failure
  category instead of raw stack-trace text, because native addresses vary
  between runs.
- `sanitizer` compiles and runs with `-fsanitize=address,undefined`.

LLVM verification prefers `opt -passes=verify`, then `llvm-as`, then `llc`, and
falls back to clang object compilation when dedicated LLVM tools are not
available. This catches malformed generated IR before native linking hides the
problem behind a broader compile failure.

The default replay behavior still validates that an artifact reproduces its
recorded failure signature:

```bash
bun run fuzz:replay -- --metadata fuzz/crashes/crash_seed-...json
```

## Triage Loop

1. Run fuzzing with `FUZZ_MINIMIZE=1`, or download the scheduled workflow's
   `compiler-fuzz-crashes` artifact.
2. Run `bun run fuzz:repro -- fuzz/crashes` to print deterministic local
   commands for every saved artifact.
3. Replay the `.json` artifact with explicit modes to locate the failing phase.
4. Fix the compiler or runtime bug.
5. Promote the minimized repro:

```bash
bun run fuzz:promote -- --metadata fuzz/crashes/crash_seed-...json --name "bug-name"
bun run fuzz:promote -- --metadata fuzz/crashes/mismatch_seed-...json --differential --name "wrong-code-name"
```

6. Run the validation gate:

```bash
bun run fuzz:validate-artifacts
bun run test:correctness
```

If a saved failure remains active instead of being promoted, place its `.bpl`
and `.json` files under `tests/fuzz-failure-artifacts/`. The validator requires
each saved failure to still reproduce, unless its metadata has `promotedTo`
pointing at a regression corpus file.
