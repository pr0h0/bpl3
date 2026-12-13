import * as path from "path";
import { spawnSync } from "child_process";
import { getCompilerDriver } from "../../common/CompilerDriver";

/** Cached compiler driver version strings keyed by selected command. */
const cachedCompilerVersions = new Map<string, string>();

/**
 * Get the selected compiler driver version for DWARF producer strings.
 * Caches the result for subsequent calls.
 */
function getCompilerDriverVersion(target?: string): string {
  const compilerCommand = getCompilerDriver(target);
  const cached = cachedCompilerVersions.get(compilerCommand);
  if (cached) {
    return cached;
  }

  try {
    const result = spawnSync(compilerCommand, ["--version"], {
      encoding: "utf-8",
      timeout: 5000,
    });
    if (result.status === 0 && result.stdout) {
      // Parse output like "clang version 17.0.6 (Fedora 17.0.6-2.fc39)" or "Debian clang version 21.1.6 (3)"
      const match = result.stdout.match(
        /(?:clang|Debian clang|Apple clang)\s+version\s+([^\s]+)/i,
      );
      if (match) {
        const version = `clang version ${match[1]}`;
        cachedCompilerVersions.set(compilerCommand, version);
        return version;
      }
      // Fallback: use first line
      const firstLine = result.stdout.split("\n")[0]?.trim();
      if (firstLine) {
        cachedCompilerVersions.set(compilerCommand, firstLine);
        return firstLine;
      }
    }
  } catch {
    // Ignore errors, fallback to default
  }

  const fallback = "BPL compiler";
  cachedCompilerVersions.set(compilerCommand, fallback);
  return fallback;
}

function escapeLlvmMetadataString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export class DebugInfoGenerator {
  private nextId: number = 1;
  private metadataNodes: Map<number, string> = new Map();
  private fileNodes: Map<string, number> = new Map(); // filePath -> node ID
  private subprograms: number[] = [];
  private compileUnitId: number = -1;
  private uniqueNodes: Map<string, number> = new Map();
  private locationCache: Map<string, number> = new Map();

  constructor(
    private filename: string,
    private target?: string,
  ) {}

  public reset() {
    this.nextId = 1;
    this.metadataNodes.clear();
    this.fileNodes.clear();
    this.subprograms = [];
    this.compileUnitId = -1;
    this.uniqueNodes.clear();
    this.locationCache.clear();
  }

  public getNextId(): number {
    return this.nextId++;
  }

  public addNode(content: string): number {
    const id = this.getNextId();
    this.metadataNodes.set(id, content);
    return id;
  }

  /** The node with this content, added unless it already exists. */
  public uniqueNode(content: string): number {
    const existing = this.uniqueNodes.get(content);
    if (existing !== undefined) return existing;
    const id = this.addNode(content);
    this.uniqueNodes.set(content, id);
    return id;
  }

  /** An id for a node that other nodes refer to before it is complete. */
  public reserveNode(): number {
    return this.addNode("!{}");
  }

  public setNode(id: number, content: string): void {
    this.metadataNodes.set(id, content);
  }

  public getFileNodeId(filePath: string): number {
    if (this.fileNodes.has(filePath)) {
      return this.fileNodes.get(filePath)!;
    }

    // Create new DIFile node
    // !1 = !DIFile(filename: "main.bpl", directory: "/path/to/dir")
    const filename = path.basename(filePath);
    const directory = path.dirname(path.resolve(filePath));

    const content = `!DIFile(filename: "${filename}", directory: "${directory}", checksumkind: CSK_MD5, checksum: "00000000000000000000000000000000")`;
    const id = this.addNode(content);
    this.fileNodes.set(filePath, id);
    return id;
  }

  public createCompileUnit(producer?: string): number {
    // !0 = distinct !DICompileUnit(language: DW_LANG_C99, file: !1, producer: "BPL", isOptimized: false, runtimeVersion: 0, emissionKind: FullDebug, enums: !2)
    // We'll use DW_LANG_C99 (12) as a placeholder or similar.

    const actualProducer = escapeLlvmMetadataString(
      producer || getCompilerDriverVersion(this.target),
    );
    const fileId = this.getFileNodeId(this.filename);

    const content = `distinct !DICompileUnit(language: DW_LANG_C, file: !${fileId}, producer: "${actualProducer}", isOptimized: false, runtimeVersion: 0, emissionKind: FullDebug, splitDebugInlining: false, nameTableKind: None)`;

    this.compileUnitId = this.addNode(content);
    return this.compileUnitId;
  }

  public createLocation(line: number, column: number, scopeId: number): number {
    const key = `${line}:${column}:${scopeId}`;
    if (this.locationCache.has(key)) {
      return this.locationCache.get(key)!;
    }

    // !10 = !DILocation(line: 1, column: 1, scope: !5)
    const content = `!DILocation(line: ${line}, column: ${column}, scope: !${scopeId})`;
    const id = this.addNode(content);
    this.locationCache.set(key, id);
    return id;
  }

  /** A block with variables of its own inside a function or another block. */
  public createLexicalBlock(
    scopeId: number,
    fileId: number,
    line: number,
    column: number,
  ): number {
    return this.addNode(
      `distinct !DILexicalBlock(scope: !${scopeId}, file: !${fileId}, line: ${line}, column: ${column})`,
    );
  }

  public createSubroutineType(
    returnTypeId: number,
    paramTypeIds: number[],
  ): number {
    // !6 = !DISubroutineType(types: !{!4, !4, !4})
    // types: !{returnType, arg1, arg2, ...}
    // If returnType is void (0), use null.

    const typesList = [returnTypeId, ...paramTypeIds];
    const typesStr = typesList
      .map((id) => (id === 0 ? "null" : `!${id}`))
      .join(", ");

    const content = `!DISubroutineType(types: !{${typesStr}})`;
    return this.addNode(content);
  }

  public createSubprogram(
    name: string,
    line: number,
    filePath: string,
    typeId: number,
  ): number {
    // !5 = distinct !DISubprogram(name: "main", scope: !1, file: !1, line: 1, type: !6, isLocal: false, isDefinition: true, scopeLine: 1, flags: DIFlagPrototyped, isOptimized: false, unit: !0, retainedNodes: !2)
    const fileId = this.getFileNodeId(filePath);

    const content = `distinct !DISubprogram(name: "${name}", scope: !${fileId}, file: !${fileId}, line: ${line}, type: !${typeId}, scopeLine: ${line}, spFlags: DISPFlagDefinition, unit: !${this.compileUnitId})`;

    const id = this.addNode(content);
    this.subprograms.push(id);
    return id;
  }

  public createGlobalVariable(options: {
    name: string;
    linkageName: string;
    fileId: number;
    line: number;
    typeId: number;
    isLocal: boolean;
    isDefinition: boolean;
  }): number {
    const { name, linkageName, fileId, line, typeId, isLocal, isDefinition } =
      options;
    const type = typeId === 0 ? "null" : `!${typeId}`;
    // Use the file node as scope if available, otherwise compile unit
    const scopeId = this.compileUnitId;

    const varContent = `distinct !DIGlobalVariable(name: "${name}", linkageName: "${linkageName}", scope: !${scopeId}, file: !${fileId}, line: ${line}, type: ${type}, isLocal: ${isLocal}, isDefinition: ${isDefinition})`;
    const varId = this.addNode(varContent);

    const exprContent = `!DIGlobalVariableExpression(var: !${varId}, expr: !DIExpression())`;
    return this.addNode(exprContent);
  }

  /** A local variable, or a parameter when it has an argument number. */
  public createLocalVariable(options: {
    name: string;
    argument?: number;
    fileId: number;
    line: number;
    typeId: number;
    scopeId: number;
  }): number {
    const { name, argument, fileId, line, typeId, scopeId } = options;
    const type = typeId === 0 ? "null" : `!${typeId}`;
    const arg = argument === undefined ? "" : ` arg: ${argument},`;
    return this.addNode(
      `!DILocalVariable(name: "${name}",${arg} scope: !${scopeId}, file: !${fileId}, line: ${line}, type: ${type})`,
    );
  }

  public generateMetadataOutput(): string[] {
    const output: string[] = [];

    // Emit named metadata
    if (this.compileUnitId !== -1) {
      output.push(`!llvm.dbg.cu = !{!${this.compileUnitId}}`);
    }

    // Module flags
    // !llvm.module.flags = !{!3, !4}
    // !3 = !{i32 2, !"Debug Info Version", i32 3}
    // !4 = !{i32 1, !"wchar_size", i32 4}

    const debugInfoVersionId = this.addNode(
      `!{i32 2, !"Debug Info Version", i32 3}`,
    );
    const wcharSizeId = this.addNode(`!{i32 1, !"wchar_size", i32 4}`);
    const dwarfVersionId = this.addNode(`!{i32 7, !"Dwarf Version", i32 5}`);
    const picLevelId = this.addNode(`!{i32 8, !"PIC Level", i32 2}`);
    const pieLevelId = this.addNode(`!{i32 7, !"PIE Level", i32 2}`);
    const uwtableId = this.addNode(`!{i32 7, !"uwtable", i32 2}`);
    const framePointerId = this.addNode(`!{i32 7, !"frame-pointer", i32 2}`);

    output.push(
      `!llvm.module.flags = !{!${debugInfoVersionId}, !${wcharSizeId}, !${dwarfVersionId}, !${picLevelId}, !${pieLevelId}, !${uwtableId}, !${framePointerId}}`,
    );

    const ident = escapeLlvmMetadataString(
      getCompilerDriverVersion(this.target),
    );
    const identId = this.addNode(`!{!"${ident}"}`);
    output.push(`!llvm.ident = !{!${identId}}`);

    // Emit all nodes
    // Sort by ID to be nice
    const sortedIds = Array.from(this.metadataNodes.keys()).sort(
      (a, b) => a - b,
    );
    for (const id of sortedIds) {
      output.push(`!${id} = ${this.metadataNodes.get(id)}`);
    }

    return output;
  }
}
