/**
 * AST-based Rename Handler
 * Provides scope-aware symbol renaming
 */

import {
  WorkspaceEdit,
  TextEdit,
  type RenameParams,
  type PrepareRenameParams,
  Range,
  Location,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { fileURLToPath } from "url";
import * as AST from "../../../compiler/common/AST";
import { lexWithGrammar } from "../../../compiler/frontend/GrammarLexer";
import { TokenType } from "../../../compiler/frontend/TokenType";
import {
  findMemberReferences,
  findSpecMethodImplementations,
} from "./MemberReferences";
import { ASTResolver } from "./ASTResolver";
import {
  collectGlobalValueReferences,
  collectUnshadowedValueReferences,
} from "./GlobalValueReferences";
import { SymbolIndex } from "./SymbolIndex";
import { debugLog, filePathToUri } from "./utils";

export class ASTRenameHandler {
  private static readonly reservedIdentifiers = new Set([
    "global",
    "local",
    "const",
    "type",
    "frame",
    "static",
    "ret",
    "struct",
    "enum",
    "spec",
    "import",
    "from",
    "export",
    "extern",
    "asm",
    "as",
    "this",
    "self",
    "loop",
    "if",
    "else",
    "break",
    "continue",
    "try",
    "catch",
    "return",
    "throw",
    "switch",
    "case",
    "default",
    "fallthrough",
    "cast",
    "sizeof",
    "typeof",
    "offsetof",
    "match",
    "defer",
    "Func",
    "Lambda",
    "null",
    "nullptr",
    "true",
    "false",
  ]);

  constructor(
    private astResolver: ASTResolver,
    private symbolIndex: SymbolIndex,
  ) {}

  /**
   * Prepare rename - validate that the symbol can be renamed
   */
  prepareRename(
    params: PrepareRenameParams,
    document: TextDocument,
  ): Range | null {
    try {
      const filePath = fileURLToPath(params.textDocument.uri);
      const line = params.position.line + 1;
      const character = params.position.character;

      // Parse document content
      const content = document.getText();
      const ast = this.astResolver.parseDocumentContent(filePath, content);
      if (!ast || (ast.errors?.length ?? 0) > 0) return null;

      // Find the node at the cursor position
      const node = this.findNodeAtPosition(filePath, line, character);
      if (!node) {
        debugLog("[ASTRename] No node found at position");
        return null;
      }

      if (this.isExportedRenameTarget(node, filePath)) return null;
      debugLog(`[ASTRename] prepareRename found node kind: ${node.kind}`);

      // Check if the node is renameable
      if (this.isRenameableNode(node)) {
        if (
          node.kind === "FunctionDecl" &&
          !this.astResolver
            .getCachedAST(filePath)
            ?.statements.includes(node as AST.FunctionDecl)
        )
          return null;
        if (
          (node.kind === "BasicType" ||
            node.kind === "Identifier" ||
            node.kind === "PatternIdentifier") &&
          !this.analyzeSymbol(node, filePath)
        ) {
          return null;
        }

        debugLog(`[ASTRename] Node is renameable, getting range...`);
        const range = this.getRenameRangeAtPosition(
          node,
          document,
          params.position,
        );
        if (range) {
          debugLog(
            `[ASTRename] Range: line ${range.start.line}, char ${range.start.character} to ${range.end.character}`,
          );
        } else {
          debugLog(
            `[ASTRename] WARNING: getNodeRange returned null for ${node.kind}`,
          );
        }
        return range;
      }

      debugLog(`[ASTRename] Node kind ${node.kind} is not renameable`);
      return null;
    } catch (error) {
      console.error("[ASTRename] Error in prepareRename:", error);
      return null;
    }
  }

  /**
   * Execute rename - find all references and create edits
   */
  rename(params: RenameParams, document: TextDocument): WorkspaceEdit | null {
    try {
      if (!this.isValidRenameIdentifier(params.newName)) {
        return null;
      }

      const filePath = fileURLToPath(params.textDocument.uri);
      const line = params.position.line + 1;
      const character = params.position.character;

      // Parse document content
      const content = document.getText();
      const ast = this.astResolver.parseDocumentContent(filePath, content);
      if (!ast || (ast.errors?.length ?? 0) > 0) return null;

      // Find the node at the cursor position
      const node = this.findNodeAtPosition(filePath, line, character);
      if (
        !node ||
        !this.getRenameRangeAtPosition(node, document, params.position)
      ) {
        return null;
      }

      if (this.isExportedRenameTarget(node, filePath)) return null;
      // Find all references based on the node type
      const references = this.findReferences(node, filePath, document);
      if (references.length === 0) return null;

      // Create workspace edit
      const changes: { [uri: string]: TextEdit[] } = {};
      for (const ref of references) {
        if (!changes[ref.uri]) {
          changes[ref.uri] = [];
        }
        const edits = changes[ref.uri];
        if (edits) {
          edits.push(TextEdit.replace(ref.range, params.newName));
        }
      }

      return { changes };
    } catch (error) {
      console.error("[ASTRename] Error in rename:", error);
      return null;
    }
  }

  /**
   * Find all references to the symbol at a given position (for Find All References)
   * This is the same as rename but without creating edits
   */
  findAllReferences(
    position: { line: number; character: number },
    document: TextDocument,
  ): Location[] | null {
    try {
      const filePath = fileURLToPath(document.uri);
      const line = position.line + 1; // Convert to 1-based
      const character = position.character;

      // Parse document content
      const content = document.getText();
      const ast = this.astResolver.parseDocumentContent(filePath, content);
      if (!ast || (ast.errors?.length ?? 0) > 0) return null;

      // Find the node at the cursor position
      const node = this.findNodeAtPosition(filePath, line, character);
      if (!node) return null;
      const offset = document.offsetAt(position);

      // Struct fields and methods: declaration, accesses and literal keys.
      const memberRanges = findMemberReferences(
        ast,
        node,
        document,
        (expr) => this.astResolver.resolveType(expr, filePath),
        offset,
      );
      if (memberRanges) {
        const onReference = memberRanges.some(
          (memberRange) =>
            offset >= document.offsetAt(memberRange.start) &&
            offset <= document.offsetAt(memberRange.end),
        );
        return onReference
          ? memberRanges.map((memberRange) =>
              Location.create(document.uri, memberRange),
            )
          : null;
      }

      const range = this.getNodeRange(node, document);
      if (
        !range ||
        offset < document.offsetAt(range.start) ||
        offset > document.offsetAt(range.end)
      )
        return null;

      // Find all references based on the node type
      const references = this.findReferences(node, filePath, document);
      if (
        references.length === 0 &&
        node.kind === "Identifier" &&
        ast &&
        collectGlobalValueReferences(
          ast,
          (node as AST.IdentifierExpr).name,
        ).includes(node)
      ) {
        return this.findImportedSymbolReferences(
          (node as AST.IdentifierExpr).name,
          document,
        );
      }
      return references;
    } catch (error) {
      console.error("[ASTReferences] Error finding references:", error);
      return null;
    }
  }

  /** Accept the symbol name, including its trailing editor cursor boundary. */
  private getRenameRangeAtPosition(
    node: AST.ASTNode,
    document: TextDocument,
    position: { line: number; character: number },
  ): Range | null {
    if (!this.isRenameableNode(node)) return null;
    if (
      (node.kind === "BasicType" ||
        node.kind === "Identifier" ||
        node.kind === "PatternIdentifier") &&
      !this.analyzeSymbol(node, fileURLToPath(document.uri))
    )
      return null;
    const range = this.getNodeRange(node, document);
    if (!range) return null;
    const offset = document.offsetAt(position);
    return offset >= document.offsetAt(range.start) &&
      offset <= document.offsetAt(range.end)
      ? range
      : null;
  }

  /** Preserve read-only defining-file references without permitting partial edits. */
  private findImportedSymbolReferences(
    name: string,
    document: TextDocument,
  ): Location[] {
    const filePath = fileURLToPath(document.uri);
    const imported = this.symbolIndex
      .getImportedSymbolsFromContent(filePath, document.getText())
      .filter((symbol) => symbol.name === name);
    const files = new Set(imported.map((symbol) => symbol.filePath));
    if (files.size !== 1) return [];
    const definingFile = imported[0]!.filePath;
    if (definingFile === filePath) return [];
    // getSource preserves a cached live buffer rather than reloading disk over it.
    const source = this.astResolver.getSource(definingFile);
    if (source === null) return [];
    const definingDocument = TextDocument.create(
      filePathToUri(definingFile),
      "bpl",
      0,
      source,
    );
    return this.findCurrentDocumentSymbolReferences(name, definingDocument);
  }

  /** Exported names need workspace-wide edits, even from their defining file. */
  private isExportedRenameTarget(node: AST.ASTNode, filePath: string): boolean {
    const symbol = this.analyzeSymbol(node, filePath);
    if (symbol?.type === "spec-method")
      return this.isSpecReachableFromExports(
        symbol.node as AST.SpecMethod,
        filePath,
      );
    if (!symbol || symbol.scope !== "global") return false;
    const name = this.getSymbolName(symbol.node);
    return (
      !!name &&
      !!this.astResolver
        .getCachedAST(filePath)
        ?.statements.some(
          (statement) =>
            statement.kind === "Export" &&
            statement.items.some((item) => item.name === name),
        )
    );
  }

  /**
   * Whether an exported declaration names the spec of `method`, directly or
   * through other declarations of the file. Another module may then implement
   * the method or call it, also when the spec itself is not exported.
   */
  private isSpecReachableFromExports(
    method: AST.SpecMethod,
    filePath: string,
  ): boolean {
    const statements =
      this.astResolver.getCachedAST(filePath)?.statements ?? [];
    const spec = statements.find(
      (statement): statement is AST.SpecDecl =>
        statement.kind === "SpecDecl" &&
        (statement as AST.SpecDecl).methods.includes(method),
    );
    const source = this.astResolver.getSource(filePath);
    if (!spec || source === null) return true;
    const document = TextDocument.create(filePath, "bpl", 0, source);
    const declarations = new Map<string, AST.ASTNode[]>();
    const reached = new Set<string>();
    for (const statement of statements) {
      if (statement.kind === "Export") {
        for (const item of statement.items) reached.add(item.name);
      } else if ("name" in statement && typeof statement.name === "string") {
        const same = declarations.get(statement.name) ?? [];
        declarations.set(statement.name, [...same, statement]);
      }
    }
    // A set visits the names added while it is iterated.
    for (const name of reached) {
      for (const { location } of declarations.get(name) ?? []) {
        const text = document.getText(
          Range.create(
            location.startLine - 1,
            location.startColumn - 1,
            location.endLine - 1,
            location.endColumn - 1,
          ),
        );
        for (const [word] of text.matchAll(/[A-Za-z_]\w*/g))
          if (declarations.has(word)) reached.add(word);
      }
    }
    return reached.has(spec.name);
  }

  private isValidRenameIdentifier(name: string): boolean {
    return (
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
      !ASTRenameHandler.reservedIdentifiers.has(name)
    );
  }

  /** Map declarations and uses to their match-arm binding or lambda parameter. */
  private bindingOwners(
    ast: AST.ASTNode,
    name: string,
  ): Map<AST.ASTNode, AST.Pattern | AST.LambdaParameter> {
    const owners = new Map<AST.ASTNode, AST.Pattern | AST.LambdaParameter>();
    const visit = (node: AST.ASTNode): void => {
      if (node.kind === "LambdaExpression") {
        const lambda = node as AST.LambdaExpr;
        const parameter = lambda.params.find((param) => param.name === name);
        if (parameter) {
          owners.set(parameter, parameter);
          for (const reference of collectUnshadowedValueReferences(
            lambda.body,
            name,
          ))
            owners.set(reference, parameter);
        }
      }
      if (node.kind === "Match") {
        for (const arm of (node as AST.MatchExpr).arms) {
          const bindings: AST.Pattern[] = [];
          const findBindings = (pattern: AST.Pattern): void => {
            if (pattern.kind === "PatternIdentifier" && pattern.name === name)
              bindings.push(pattern);
            else if (pattern.kind === "PatternTuple")
              pattern.patterns.forEach(findBindings);
            else if (pattern.kind === "PatternEnumTuple")
              pattern.bindings.forEach(findBindings);
            else if (
              pattern.kind === "PatternEnumStruct" &&
              pattern.fields.some((field) => field.binding === name)
            )
              bindings.push(pattern);
          };
          findBindings(arm.pattern);
          // Duplicate bindings and struct-pattern strings have no unambiguous
          // declaration token. Track their uses, but decline their rename.
          let binding = bindings[0];
          if (bindings.length > 1) binding = arm.pattern;
          if (binding) {
            for (const declaration of bindings)
              owners.set(declaration, binding);
            for (const root of [arm.guard, arm.body]) {
              for (const reference of collectUnshadowedValueReferences(
                root,
                name,
              ))
                owners.set(reference, binding);
            }
          }
        }
      }
      this.traverseNode(node, visit);
    };
    if (ast.kind === "Program") {
      for (const statement of (ast as AST.Program).statements) visit(statement);
    } else visit(ast);
    return owners;
  }

  private findReferences(
    node: AST.ASTNode,
    filePath: string,
    document: TextDocument,
  ): Location[] {
    const ast = this.astResolver.getCachedAST(filePath);
    const name = this.getSymbolName(node);
    if (!ast || !name) return [];
    const owners = this.bindingOwners(ast, name);
    const owner = owners.get(node);
    if (owner) {
      if (
        owner.kind !== "PatternIdentifier" &&
        owner.kind !== "LambdaParameter"
      )
        return [];
      return [...owners].flatMap(([reference, binding]) => {
        const range =
          binding === owner ? this.getNodeRange(reference, document) : null;
        return range ? [Location.create(document.uri, range)] : [];
      });
    }
    // Legacy collectors must never attribute these declarations or uses to an
    // outer local, parameter or catch binding with the same spelling.
    const key = (range: Range): string =>
      `${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}`;
    const patternRanges = new Set(
      [...owners.keys()].flatMap((reference) => {
        const range = this.getNodeRange(reference, document);
        return range ? [key(range)] : [];
      }),
    );
    return this.findScopedReferences(node, filePath, document).filter(
      (reference) =>
        reference.uri !== document.uri ||
        !patternRanges.has(key(reference.range)),
    );
  }

  /**
   * Find all references to a symbol based on its scope
   */
  private findScopedReferences(
    node: AST.ASTNode,
    filePath: string,
    document: TextDocument,
  ): Location[] {
    const references: Location[] = [];

    // Get the symbol name
    const symbolName = this.getSymbolName(node);
    if (!symbolName) return references;

    debugLog(`[ASTRename] Finding references for symbol: ${symbolName}`);

    // Determine the scope and type of the symbol
    const symbolInfo = this.analyzeSymbol(node, filePath);
    if (!symbolInfo) {
      debugLog(
        `[ASTRename] Could not analyze symbol for node kind: ${node.kind}`,
      );
      return references;
    }

    debugLog(
      `[ASTRename] Symbol type: ${symbolInfo.type}, scope: ${symbolInfo.scope}`,
    );

    // Find references based on scope
    switch (symbolInfo.type) {
      case "local-variable":
        // Only rename within the current function
        return this.findLocalVariableReferences(
          symbolName,
          symbolInfo.functionNode!,
          symbolInfo.node,
          document,
        );

      case "parameter":
      case "pattern-binding":
      case "catch-parameter":
      case "spec-parameter":
        // Only rename within the current function or catch scope
        if (symbolInfo.type === "catch-parameter") {
          const catchClause = this.findContainingCatchClause(
            node,
            (this.astResolver.getCachedAST(filePath) ??
              this.astResolver.getAST(filePath))!,
          );
          return this.findCatchParameterReferences(
            symbolName,
            catchClause,
            document,
          );
        }
        if (symbolInfo.type === "spec-parameter") {
          return this.findSpecParameterReferences(
            symbolName,
            symbolInfo.specMethodNode!,
            document,
          );
        }
        return this.findParameterReferences(
          symbolName,
          symbolInfo.functionNode!,
          document,
        );

      case "struct-field":
        // Rename all accesses to this field across all files
        return this.findStructFieldReferences(
          symbolName,
          symbolInfo.structName!,
        );

      case "struct-method":
        // Rename all calls to this method across all files
        return this.findStructMethodReferences(
          symbolName,
          symbolInfo.structName!,
        );

      case "spec-method":
        return this.findSpecMethodReferences(
          symbolName,
          symbolInfo.node as AST.SpecMethod,
          document,
        );

      case "function":
        if (symbolInfo.node.kind === "Extern") {
          return this.findCurrentDocumentSymbolReferences(symbolName, document);
        }
        return this.findGlobalSymbolReferences(
          symbolName,
          document,
          symbolInfo.node,
        );

      case "type-alias":
        if (symbolInfo.node.kind === "TypeAlias") {
          return this.findCurrentDocumentSymbolReferences(symbolName, document);
        }
        return this.findGlobalSymbolReferences(
          symbolName,
          document,
          symbolInfo.node,
        );

      case "struct":
      case "enum":
      case "global-variable":
        // Global symbols currently search their defining file.
        return this.findGlobalSymbolReferences(
          symbolName,
          document,
          symbolInfo.node,
        );

      default:
        return references;
    }
  }

  /**
   * Find references to a local variable within its function scope
   * Handles shadowing by tracking scope boundaries
   */
  private findLocalVariableReferences(
    name: string,
    functionNode: AST.FunctionDecl,
    targetDecl: AST.ASTNode,
    document: TextDocument,
  ): Location[] {
    const references: Location[] = [];

    // Find all VariableDecls with this name
    const allDecls: { decl: AST.VariableDecl; parent: AST.ASTNode }[] = [];

    // Helper to find all declarations
    const findAllDecls = (node: AST.ASTNode, parent: AST.ASTNode | null) => {
      if (
        node.kind === "VariableDecl" &&
        typeof (node as AST.VariableDecl).name === "string" &&
        (node as AST.VariableDecl).name === name
      ) {
        allDecls.push({ decl: node as AST.VariableDecl, parent: parent! });
      }
      this.traverseNode(node, (child) => findAllDecls(child, node));
    };

    if (functionNode.body) {
      findAllDecls(functionNode.body, functionNode);
    }

    // Find the innermost declaration that contains a reference
    // The key insight: we need to find which Block contains both the declaration and the reference
    const getDeclarationForReference = (
      refNode: AST.ASTNode,
    ): AST.VariableDecl | null => {
      if (!refNode.location) return allDecls[0]?.decl || null;

      // Find declarations that occur before this reference
      const candidateDecls = allDecls.filter((d) => {
        if (!d.decl.location || this.isWithinDeclarationHeader(refNode, d.decl))
          return false;
        // Declaration must be before or at the reference position
        if (d.decl.location.startLine < refNode.location!.startLine)
          return true;
        if (
          d.decl.location.startLine === refNode.location!.startLine &&
          d.decl.location.startColumn <= refNode.location!.startColumn
        ) {
          return true;
        }
        return false;
      });

      if (candidateDecls.length === 0) {
        // No declaration before this reference - this means the reference
        // is before all local variable declarations, so it can't be a reference
        // to any local variable. Return null to exclude it.
        return null;
      }

      // Helper: find if a node is contained within a Block node
      const isNodeInBlock = (
        node: AST.ASTNode,
        block: AST.ASTNode,
      ): boolean => {
        let found = false;
        const search = (n: AST.ASTNode) => {
          if (n === node) {
            found = true;
            return;
          }
          this.traverseNode(n, search);
        };
        search(block);
        return found;
      };

      // Helper: find the smallest local scope that contains a decl
      // Start from function body and traverse to find innermost containing block/loop
      const findSmallestContainingBlock = (
        decl: AST.VariableDecl,
      ): AST.ASTNode => {
        let smallestBlock: AST.ASTNode = functionNode.body!;

        const searchBlocks = (node: AST.ASTNode) => {
          if (this.isLocalRenameScope(node, functionNode.body!)) {
            if (isNodeInBlock(decl, node)) {
              // Enclosing scopes are visited before their children, including
              // when all declarations and blocks share one source line.
              smallestBlock = node;
            }
          }
          this.traverseNode(node, searchBlocks);
        };

        searchBlocks(functionNode.body!);
        return smallestBlock;
      };

      // For each candidate (most recent first), check if the reference is in its scope
      for (let i = candidateDecls.length - 1; i >= 0; i--) {
        const candidate = candidateDecls[i];
        if (!candidate) continue;

        // Find the Block that contains this declaration
        const declBlock = findSmallestContainingBlock(candidate.decl);

        // Check if the reference is in the same block
        if (isNodeInBlock(refNode, declBlock)) {
          return candidate.decl;
        }
      }

      // No local variable declaration found for this reference
      // This means the reference is either:
      // 1. Outside all local variable scopes (might refer to parameter)
      // 2. Invalid/unreachable code
      // Return null to exclude it from local variable references
      return null;
    };

    // Now collect references, but group them by which declaration they belong to
    const referencesByDecl = new Map<AST.VariableDecl, Location[]>();

    const traverse = (node: AST.ASTNode) => {
      // Find VariableDecl and add it as a reference
      if (
        node.kind === "VariableDecl" &&
        typeof (node as AST.VariableDecl).name === "string" &&
        (node as AST.VariableDecl).name === name
      ) {
        const varDecl = node as AST.VariableDecl;
        const range = this.getNodeRange(varDecl, document);
        if (range) {
          const refs = referencesByDecl.get(varDecl) || [];
          refs.push(Location.create(document.uri, range));
          referencesByDecl.set(varDecl, refs);
        }
      }

      // Find all Identifier references
      if (
        node.kind === "Identifier" &&
        (node as AST.IdentifierExpr).name === name
      ) {
        const decl = getDeclarationForReference(node);
        if (decl) {
          const range = this.getNodeRange(node, document);
          if (range) {
            const refs = referencesByDecl.get(decl) || [];
            refs.push(Location.create(document.uri, range));
            referencesByDecl.set(decl, refs);
          }
        }
      }

      // Find PatternIdentifier bindings
      if (
        node.kind === "PatternIdentifier" &&
        (node as AST.PatternIdentifier).name === name
      ) {
        const decl = getDeclarationForReference(node);
        if (decl) {
          const range = this.getNodeRange(node, document);
          if (range) {
            const refs = referencesByDecl.get(decl) || [];
            refs.push(Location.create(document.uri, range));
            referencesByDecl.set(decl, refs);
          }
        }
      }

      // Traverse children
      this.traverseNode(node, traverse);
    };

    if (functionNode.body) {
      traverse(functionNode.body);
    }

    // Return references for the target declaration (the one the user clicked on)
    // Find which declaration matches the target node
    let targetDeclNode: AST.VariableDecl | null = null;
    if (targetDecl.kind === "VariableDecl") {
      targetDeclNode = targetDecl as AST.VariableDecl;
      debugLog(
        `[ASTRename] Target is VariableDecl at line ${targetDeclNode.location?.startLine}`,
      );
    } else {
      // If the target is an Identifier, find the declaration it refers to
      targetDeclNode = getDeclarationForReference(targetDecl);
      debugLog(
        `[ASTRename] Target is ${targetDecl.kind}, resolved to declaration at line ${targetDeclNode?.location?.startLine}`,
      );
    }

    debugLog(
      `[ASTRename] Found ${allDecls.length} declarations with name "${name}"`,
    );
    for (let i = 0; i < allDecls.length; i++) {
      const d = allDecls[i];
      if (d) {
        debugLog(`[ASTRename]   Decl ${i}: line ${d.decl.location?.startLine}`);
      }
    }

    debugLog(
      `[ASTRename] referencesByDecl has ${referencesByDecl.size} entries`,
    );
    referencesByDecl.forEach((refs, decl) => {
      debugLog(
        `[ASTRename]   Decl at line ${decl.location?.startLine}: ${refs.length} references`,
      );
      refs.forEach((ref, idx) => {
        debugLog(
          `[ASTRename]     Ref ${idx}: line ${ref.range.start.line + 1}, char ${ref.range.start.character} to ${ref.range.end.character}`,
        );
      });
    });

    if (targetDeclNode) {
      const result = referencesByDecl.get(targetDeclNode) || [];
      debugLog(
        `[ASTRename] Returning ${result.length} references for target declaration`,
      );
      return result;
    }

    debugLog(`[ASTRename] No target declaration found, returning empty`);
    return references;
  }

  /**
   * Find references to a parameter within its function scope
   */
  private findParameterReferences(
    name: string,
    functionNode: AST.FunctionDecl,
    document: TextDocument,
  ): Location[] {
    const references: Location[] = [];

    // Add the parameter declaration itself
    const param = functionNode.params.find((p) => p.name === name);
    debugLog(
      `[ASTRename] findParameterReferences for "${name}", param found: ${!!param}, has location: ${!!param?.location}`,
    );
    if (param && param.location) {
      debugLog(
        `[ASTRename] Calling getNodeRange for Parameter "${param.name}"`,
      );
      const range = this.getNodeRange(param, document);
      debugLog(
        `[ASTRename] getNodeRange returned: ${range ? `line ${range.start.line}, char ${range.start.character}-${range.end.character}` : "null"}`,
      );
      if (range) {
        references.push(Location.create(document.uri, range));
      }
    }

    // Find all uses in function body
    // We traverse the function body and collect all Identifier references
    // BUT exclude references that are actually to shadow variables

    // First pass: find all shadow variable declarations with their locations
    const shadowDeclarations: AST.VariableDecl[] = [];
    const shadowCatchClauses: AST.CatchClause[] = [];

    const findShadowDecls = (node: AST.ASTNode) => {
      if (
        node.kind === "VariableDecl" &&
        typeof (node as AST.VariableDecl).name === "string" &&
        (node as AST.VariableDecl).name === name
      ) {
        shadowDeclarations.push(node as AST.VariableDecl);
      }
      // Also find catch clauses with matching parameter name
      if (node.kind === "Try") {
        const tryNode = node as AST.TryStmt;
        for (const catchClause of tryNode.catchClauses) {
          if (catchClause.variable === name) {
            shadowCatchClauses.push(catchClause);
          }
        }
      }
      this.traverseNode(node, findShadowDecls);
    };

    if (functionNode.body) {
      findShadowDecls(functionNode.body);
    }

    // Helper: check if an identifier reference is shadowed by a local variable or catch parameter
    const isShadowedReference = (refNode: AST.IdentifierExpr): boolean => {
      if (!refNode.location) return false;

      // Check if shadowed by catch clause
      for (const catchClause of shadowCatchClauses) {
        if (!catchClause.location) continue;

        // Check if the reference is within this catch clause's body
        const isInCatchBlock = (
          node: AST.ASTNode,
          block: AST.ASTNode,
        ): boolean => {
          let found = false;
          const search = (n: AST.ASTNode) => {
            if (n === node) {
              found = true;
              return;
            }
            this.traverseNode(n, search);
          };
          search(block);
          return found;
        };

        if (isInCatchBlock(refNode, catchClause.body)) {
          return true; // Shadowed by catch parameter
        }
      }

      // For each shadow declaration, check if this reference is within its scope
      for (const shadowDecl of shadowDeclarations) {
        if (!shadowDecl.location) continue;

        // Shadow declaration must come before or at the reference position
        const isDeclBefore =
          shadowDecl.location.startLine < refNode.location.startLine ||
          (shadowDecl.location.startLine === refNode.location.startLine &&
            shadowDecl.location.startColumn <= refNode.location.startColumn);

        if (
          !isDeclBefore ||
          this.isWithinDeclarationHeader(refNode, shadowDecl)
        )
          continue;

        // Find the block or loop that contains this shadow declaration
        const findContainingBlock = (
          node: AST.ASTNode,
          target: AST.VariableDecl,
        ): AST.ASTNode | null => {
          // Check if this node is a Block or Loop and contains the target
          if (node.kind === "Block" || node.kind === "Loop") {
            // For Block, check direct statements
            if (node.kind === "Block") {
              const block = node as AST.BlockStmt;
              if (block.statements.includes(target)) {
                return block;
              }
              // Recursively search in child blocks
              for (const stmt of block.statements) {
                const found = findContainingBlock(stmt, target);
                if (found) return found;
              }
            }
            // For Loop, check if target is in init/condition/step/body
            if (node.kind === "Loop") {
              const loop = node as AST.LoopStmt;
              // Check if target is the init statement
              if (loop.init === target) {
                return loop;
              }
              // Check if target is in the loop (recursive check)
              let foundInLoop = false;
              const checkInLoop = (n: AST.ASTNode) => {
                if (n === target) {
                  foundInLoop = true;
                  return;
                }
                this.traverseNode(n, checkInLoop);
              };
              if (loop.body) checkInLoop(loop.body);
              if (foundInLoop) {
                const foundInBody = findContainingBlock(loop.body, target);
                return foundInBody || loop;
              }
            }
          }
          // Check in child nodes
          let found: AST.ASTNode | null = null;
          this.traverseNode(node, (child) => {
            if (!found) {
              const result = findContainingBlock(child, target);
              if (result) found = result;
            }
          });
          return found;
        };

        const shadowBlock = findContainingBlock(functionNode.body!, shadowDecl);
        if (!shadowBlock) continue;

        // Check if the reference is in the same block
        const isInBlock = (node: AST.ASTNode, block: AST.ASTNode): boolean => {
          let found = false;
          const search = (n: AST.ASTNode) => {
            if (n === node) {
              found = true;
              return;
            }
            this.traverseNode(n, search);
          };
          search(block);
          return found;
        };

        if (isInBlock(refNode, shadowBlock)) {
          return true; // This reference is shadowed
        }
      }

      return false; // Not shadowed, refers to parameter
    };

    // Second pass: collect identifier references that refer to the parameter
    const traverse = (node: AST.ASTNode) => {
      // Find Identifier references
      if (
        node.kind === "Identifier" &&
        (node as AST.IdentifierExpr).name === name
      ) {
        const identNode = node as AST.IdentifierExpr;
        // Only include if not shadowed
        if (!isShadowedReference(identNode)) {
          const range = this.getNodeRange(node, document);
          if (range) {
            references.push(Location.create(document.uri, range));
          }
        }
      }

      // Traverse children
      this.traverseNode(node, traverse);
    };

    if (functionNode.body) {
      traverse(functionNode.body);
    }

    return references;
  }

  /**
   * Find references to a struct field across all files
   */
  private findStructFieldReferences(
    fieldName: string,
    structName: string,
  ): Location[] {
    const references: Location[] = [];

    // Find the struct symbol
    const structSymbols = this.symbolIndex.findSymbol(structName);
    if (structSymbols.length === 0) return references;

    const structSymbol = structSymbols[0];
    if (!structSymbol) return references;

    // Add the field declaration
    if (structSymbol.fields) {
      const field = structSymbol.fields.find((f) => f.name === fieldName);
      if (field) {
        // Field location is embedded in the struct declaration
        // We need to find it in the source
        references.push(
          Location.create(
            filePathToUri(structSymbol.filePath),
            Range.create(
              {
                line: structSymbol.location.startLine - 1,
                character: structSymbol.location.startColumn - 1,
              },
              {
                line: structSymbol.location.endLine - 1,
                character: structSymbol.location.endColumn - 1,
              },
            ),
          ),
        );
      }
    }

    // Find all member accesses: obj.fieldName
    // For simplicity, just search in the file where the struct is defined
    const files = [structSymbol.filePath];
    for (const file of files) {
      // Search for .fieldName pattern
      try {
        const content = require("fs").readFileSync(file, "utf-8");
        const lines = content.split(/\r\n|\r|\n/);

        let match;
        for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
          const line = lines[lineIdx];
          if (!line) continue;

          const lineRegex = new RegExp(`\\.${fieldName}\\b`, "g");
          while ((match = lineRegex.exec(line)) !== null) {
            references.push(
              Location.create(
                filePathToUri(file),
                Range.create(
                  { line: lineIdx, character: match.index + 1 }, // +1 to skip the dot
                  {
                    line: lineIdx,
                    character: match.index + 1 + fieldName.length,
                  },
                ),
              ),
            );
          }
        }
      } catch (error) {
        console.error(`[ASTRename] Error reading file ${file}:`, error);
      }
    }

    return references;
  }

  /**
   * Find references to a struct method across all files
   */
  private findStructMethodReferences(
    methodName: string,
    structName: string,
  ): Location[] {
    const references: Location[] = [];

    // Find the struct symbol
    const structSymbols = this.symbolIndex.findSymbol(structName);
    if (structSymbols.length === 0) return references;

    const structSymbol = structSymbols[0];
    if (!structSymbol) return references;

    // Add the method declaration
    if (structSymbol.methods) {
      const method = structSymbol.methods.find((m) => m.name === methodName);
      if (method) {
        references.push(
          Location.create(
            filePathToUri(structSymbol.filePath),
            Range.create(
              {
                line: method.location.startLine - 1,
                character: method.location.startColumn - 1,
              },
              {
                line: method.location.endLine - 1,
                character: method.location.endColumn - 1,
              },
            ),
          ),
        );
      }
    }

    // Find all method calls: obj.methodName(
    // For simplicity, just search in the file where the struct is defined
    const files = [structSymbol.filePath];
    for (const file of files) {
      try {
        const content = require("fs").readFileSync(file, "utf-8");
        const lines = content.split(/\r\n|\r|\n/);

        for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
          const line = lines[lineIdx];
          if (!line) continue;

          const lineRegex = new RegExp(`\\.${methodName}\\s*\\(`, "g");
          let match;
          while ((match = lineRegex.exec(line)) !== null) {
            references.push(
              Location.create(
                filePathToUri(file),
                Range.create(
                  { line: lineIdx, character: match.index + 1 }, // +1 to skip the dot
                  {
                    line: lineIdx,
                    character: match.index + 1 + methodName.length,
                  },
                ),
              ),
            );
          }
        }
      } catch (error) {
        console.error(`[ASTRename] Error reading file ${file}:`, error);
      }
    }

    return references;
  }

  /**
   * Find references to a spec method in the current document
   */
  private findSpecMethodReferences(
    methodName: string,
    methodNode: AST.SpecMethod,
    document: TextDocument,
  ): Location[] {
    const references: Location[] = [];

    const declarationRange = this.getNodeRange(methodNode, document);
    if (declarationRange) {
      references.push(Location.create(document.uri, declarationRange));
    }

    const filePath = fileURLToPath(document.uri);
    const ast = this.astResolver.getCachedAST(filePath);
    const spec = ast?.statements.find(
      (statement): statement is AST.SpecDecl =>
        statement.kind === "SpecDecl" &&
        (statement as AST.SpecDecl).methods.includes(methodNode),
    );
    if (ast && spec) {
      for (const range of findSpecMethodImplementations(
        ast,
        spec,
        methodName,
        document,
        (expr) => this.astResolver.resolveType(expr, filePath),
      )) {
        references.push(Location.create(document.uri, range));
      }
    }

    return references;
  }

  /**
   * Find references to a spec method parameter
   */
  private findSpecParameterReferences(
    name: string,
    methodNode: AST.SpecMethod,
    document: TextDocument,
  ): Location[] {
    const references: Location[] = [];
    const param = methodNode.params.find((p) => p.name === name);
    if (!param) return references;

    const range = this.getNodeRange(param, document);
    if (range) {
      references.push(Location.create(document.uri, range));
    }

    return references;
  }

  /** Collect identifier tokens, preserving comments and literal payloads. */
  private findCurrentDocumentSymbolReferences(
    symbolName: string,
    document: TextDocument,
  ): Location[] {
    const offsets = new Set<number>();
    const filePath = fileURLToPath(document.uri);
    const addTokens = (source: string, baseOffset: number) => {
      const fragment = TextDocument.create(document.uri, "bpl", 0, source);
      for (const token of lexWithGrammar(source, filePath)) {
        if (
          token.type === TokenType.Identifier &&
          token.lexeme === symbolName
        ) {
          offsets.add(
            baseOffset +
              fragment.offsetAt({
                line: token.line - 1,
                character: token.column - 1,
              }),
          );
        }
      }
    };
    addTokens(document.getText(), 0);

    // Interpolated strings are opaque lexer tokens. Their parsed expression
    // parts have real source locations, so scan those separately from text.
    const ast =
      this.astResolver.getSource(filePath) === document.getText()
        ? this.astResolver.getCachedAST(filePath)
        : this.astResolver.parseDocumentContent(filePath, document.getText());
    const visited = new Set<object>();
    const visit = (value: unknown): void => {
      if (!value || typeof value !== "object" || visited.has(value)) return;
      visited.add(value);
      if (Array.isArray(value)) {
        value.forEach(visit);
        return;
      }
      const node = value as AST.ASTNode;
      if (node.kind === "InterpolatedString") {
        for (const part of (node as AST.InterpolatedStringExpr).parts) {
          if (part.kind === "Literal" || !part.location) continue;
          const loc = part.location;
          const range = Range.create(
            loc.startLine - 1,
            loc.startColumn - 1,
            loc.endLine - 1,
            loc.endColumn - 1,
          );
          addTokens(document.getText(range), document.offsetAt(range.start));
        }
      }
      for (const [key, child] of Object.entries(value)) {
        if (
          key === "resolvedType" ||
          key === "resolvedDeclaration" ||
          key === "desugared"
        )
          continue;
        visit(child);
      }
    };
    visit(ast);
    const declaration = ast?.statements.find(
      (statement) => this.getSymbolName(statement) === symbolName,
    );
    if (!ast || (ast.errors?.length ?? 0) > 0 || !declaration) return [];
    if (
      ast &&
      declaration &&
      (declaration.kind === "FunctionDecl" ||
        declaration.kind === "Extern" ||
        declaration.kind === "VariableDecl")
    ) {
      const nodes = collectGlobalValueReferences(ast, symbolName);
      const allowedStarts = new Set<number>();
      const exportRanges: Range[] = [];
      // Overloads share the name, so they are renamed together.
      const declarations = ast.statements.filter(
        (statement) => this.getSymbolName(statement) === symbolName,
      );
      for (const node of [...declarations, ...nodes]) {
        if (node.kind === "Export") {
          const loc = node.location;
          exportRanges.push(
            Range.create(
              loc.startLine - 1,
              loc.startColumn - 1,
              loc.endLine - 1,
              loc.endColumn - 1,
            ),
          );
          continue;
        }
        const range = this.getNodeRange(node, document);
        if (range) allowedStarts.add(document.offsetAt(range.start));
      }
      for (const offset of offsets) {
        if (
          !allowedStarts.has(offset) &&
          !exportRanges.some(
            (range) =>
              offset >= document.offsetAt(range.start) &&
              offset < document.offsetAt(range.end),
          )
        )
          offsets.delete(offset);
      }
    }
    return [...offsets]
      .sort((a, b) => a - b)
      .map((offset) =>
        Location.create(
          document.uri,
          Range.create(
            document.positionAt(offset),
            document.positionAt(offset + symbolName.length),
          ),
        ),
      );
  }

  /**
   * Search the defining file, preferring its current editor contents.
   * Workspace-wide import/reference resolution is not implemented here.
   */
  private findGlobalSymbolReferences(
    symbolName: string,
    currentDocument: TextDocument,
    declarationNode: AST.ASTNode,
  ): Location[] {
    const filePath = fileURLToPath(currentDocument.uri);
    const ast = this.astResolver.getCachedAST(filePath);
    const isLiveDeclaration = ast?.statements.some(
      (statement) =>
        statement === declarationNode &&
        this.getSymbolName(statement) === symbolName,
    );
    if (isLiveDeclaration) {
      return this.findCurrentDocumentSymbolReferences(
        symbolName,
        currentDocument,
      );
    }

    // Partial cross-file edits leave importing documents inconsistent. Decline
    // until workspace-wide binding resolution and live documents are available.
    return [];
  }

  /**
   * Analyze a symbol to determine its type and scope
   */
  private analyzeSymbol(
    node: AST.ASTNode,
    filePath: string,
  ): {
    type: string;
    scope: string;
    node: AST.ASTNode;
    functionNode?: AST.FunctionDecl;
    specMethodNode?: AST.SpecMethod;
    structName?: string;
  } | null {
    const ast =
      this.astResolver.getCachedAST(filePath) ??
      this.astResolver.getAST(filePath);
    if (!ast) return null;

    // Find the containing function or struct
    const containingFunction = this.findContainingFunction(node, ast);
    const containingSpecMethod = this.findContainingSpecMethod(node, ast);
    const containingStruct = this.findContainingStruct(node, ast);

    // Handle VariableDecl directly - treat as local variable
    if (node.kind === "VariableDecl") {
      const varDecl = node as AST.VariableDecl;
      if (varDecl.isGlobal) {
        return {
          type: "global-variable",
          scope: "global",
          node,
        };
      } else if (containingFunction) {
        return {
          type: "local-variable",
          scope: "function",
          node,
          functionNode: containingFunction,
        };
      }
    }

    // Handle Parameter directly (even if kind is undefined due to parser bug)
    const isParameter =
      node.kind === "Parameter" ||
      (!node.kind &&
        (node as any).name &&
        (node as any).type &&
        ("isConst" in (node as any) || "isVariadic" in (node as any)));

    if (isParameter) {
      if (containingFunction) {
        return {
          type: "parameter",
          scope: "function",
          node,
          functionNode: containingFunction,
        };
      } else if (containingSpecMethod) {
        return {
          type: "spec-parameter",
          scope: "spec-method",
          node,
          specMethodNode: containingSpecMethod,
        };
      }
    }

    const patternName = this.getSymbolName(node);
    const patternOwner = patternName
      ? this.bindingOwners(ast, patternName).get(node)
      : undefined;
    if (patternOwner) {
      return patternOwner.kind === "PatternIdentifier" ||
        patternOwner.kind === "LambdaParameter"
        ? {
            type: "pattern-binding",
            scope: "function",
            node: patternOwner,
            functionNode: containingFunction || undefined,
          }
        : null;
    }

    // Handle catch clause parameter
    const containingCatch = this.findContainingCatchClause(node, ast);
    if (containingCatch) {
      // Check if the node is the catch parameter itself (by variable name)
      const catchVarName = containingCatch.variable;
      const symbolName = this.getSymbolName(node);
      if (symbolName === catchVarName) {
        return {
          type: "catch-parameter",
          scope: "catch",
          node,
          functionNode: containingFunction || undefined,
        };
      }
    }

    // Handle FunctionDecl
    if (node.kind === "FunctionDecl") {
      return {
        type: "function",
        scope: containingStruct ? "struct" : "global",
        node,
        structName: containingStruct?.name,
      };
    }

    if (node.kind === "Extern") {
      return {
        type: "function",
        scope: "global",
        node,
      };
    }

    if (node.kind === "TypeAlias") {
      return {
        type: "type-alias",
        scope: "global",
        node,
      };
    }

    if (node.kind === "BasicType") {
      const typeNode = node as AST.BasicTypeNode;
      const typeAlias = ast.statements.find(
        (stmt): stmt is AST.TypeAliasDecl =>
          stmt.kind === "TypeAlias" && stmt.name === typeNode.name,
      );

      if (typeAlias) {
        return {
          type: "type-alias",
          scope: "global",
          node: typeAlias,
        };
      }
    }

    if (node.kind === "SpecMethod") {
      return {
        type: "spec-method",
        scope: "spec",
        node,
      };
    }

    // Handle StructDecl
    if (node.kind === "StructDecl") {
      return {
        type: "struct",
        scope: "global",
        node,
      };
    }

    // Handle EnumDecl
    if (node.kind === "EnumDecl") {
      return {
        type: "enum",
        scope: "global",
        node,
      };
    }

    if (node.kind === "Identifier") {
      const name = (node as AST.IdentifierExpr).name;

      // Check if it's a local variable FIRST (to handle shadowing)
      // BUT only if the identifier is actually in scope of the local variable
      // Local variables should take precedence over parameters when shadowed
      if (containingFunction) {
        const localVarInScope = this.isLocalVariableInScope(
          name,
          node,
          containingFunction,
        );
        if (localVarInScope) {
          return {
            type: "local-variable",
            scope: "function",
            node,
            functionNode: containingFunction,
          };
        }

        // Check if it's a parameter
        const isParam = containingFunction.params.some((p) => p.name === name);
        if (isParam) {
          return {
            type: "parameter",
            scope: "function",
            node,
            functionNode: containingFunction,
          };
        }
      }

      // The live AST is authoritative for newly added/renamed declarations.
      const declaration = ast.statements.find(
        (statement) => this.getSymbolName(statement) === name,
      );
      if (declaration && declaration !== node) {
        if (
          (declaration.kind === "FunctionDecl" ||
            declaration.kind === "Extern" ||
            declaration.kind === "VariableDecl") &&
          !collectGlobalValueReferences(ast, name).includes(node)
        )
          return null;
        return this.analyzeSymbol(declaration, filePath);
      }

      // Imported symbols require a complete workspace rename, not edits in
      // only the declaring file. Unsupported cross-file requests fail closed.
      return null;
    }

    // Check if it's a member access (field or method)
    if (node.kind === "Member") {
      const memberNode = node as AST.MemberExpr;
      const memberName = memberNode.property;

      if (containingStruct) {
        // Check if it's a field
        const isField = containingStruct.members.some(
          (m) =>
            m.kind === "StructField" &&
            (m as AST.StructField).name === memberName,
        );
        if (isField) {
          return {
            type: "struct-field",
            scope: "struct",
            node,
            structName: containingStruct.name,
          };
        }

        // Check if it's a method
        const isMethod = containingStruct.members.some(
          (m) =>
            m.kind === "FunctionDecl" &&
            (m as AST.FunctionDecl).name === memberName,
        );
        if (isMethod) {
          return {
            type: "struct-method",
            scope: "struct",
            node,
            structName: containingStruct.name,
          };
        }
      }
    }

    return null;
  }

  /**
   * Check if a local variable with the given name is in scope at the position of the given node
   */
  private isLocalVariableInScope(
    name: string,
    refNode: AST.ASTNode,
    functionNode: AST.FunctionDecl,
  ): boolean {
    if (!refNode.location) return false;

    // Find all local variable declarations with this name
    const declarations: { decl: AST.VariableDecl; parent: AST.ASTNode }[] = [];

    const findDecls = (node: AST.ASTNode, parent: AST.ASTNode | null) => {
      if (node.kind === "VariableDecl") {
        const varDecl = node as AST.VariableDecl;
        if (varDecl.name === name && parent) {
          declarations.push({ decl: varDecl, parent });
        }
      }
      this.traverseNode(node, (child) => findDecls(child, node));
    };

    if (functionNode.body) {
      findDecls(functionNode.body, null);
    }

    // Helper: check if a node is contained within a block
    const isNodeInBlock = (node: AST.ASTNode, block: AST.ASTNode): boolean => {
      let found = false;
      const search = (n: AST.ASTNode) => {
        if (n === node) {
          found = true;
          return;
        }
        this.traverseNode(n, search);
      };
      search(block);
      return found;
    };

    // Helper: find the smallest local scope that contains a declaration
    const findSmallestContainingBlock = (
      decl: AST.VariableDecl,
    ): AST.ASTNode => {
      let smallestBlock: AST.ASTNode = functionNode.body!;

      const searchBlocks = (node: AST.ASTNode) => {
        if (this.isLocalRenameScope(node, functionNode.body!)) {
          if (isNodeInBlock(decl, node)) {
            // Enclosing scopes are visited before their children, including
            // when all declarations and blocks share one source line.
            smallestBlock = node;
          }
        }
        this.traverseNode(node, searchBlocks);
      };

      searchBlocks(functionNode.body!);
      return smallestBlock;
    };

    // Check if any declaration is before this reference AND the reference is in its scope
    for (const { decl } of declarations) {
      if (!decl.location) continue;

      // Declaration must be before or at the reference position
      const isDeclBefore =
        decl.location.startLine < refNode.location.startLine ||
        (decl.location.startLine === refNode.location.startLine &&
          decl.location.startColumn <= refNode.location.startColumn);

      if (isDeclBefore && !this.isWithinDeclarationHeader(refNode, decl)) {
        // Also check if the reference is within the scope (block) of this declaration
        const declBlock = findSmallestContainingBlock(decl);
        if (isNodeInBlock(refNode, declBlock)) {
          return true;
        }
      }
    }

    return false;
  }

  /** A local binding starts after its type and initializer have been evaluated. */
  private isWithinDeclarationHeader(
    reference: AST.ASTNode,
    declaration: AST.VariableDecl,
  ): boolean {
    const location = reference.location;
    if (!location) return false;
    return [declaration.typeAnnotation, declaration.initializer].some(
      (header) => {
        const range = header?.location;
        if (!range) return false;
        const startsInside =
          location.startLine > range.startLine ||
          (location.startLine === range.startLine &&
            location.startColumn >= range.startColumn);
        const endsInside =
          location.endLine < range.endLine ||
          (location.endLine === range.endLine &&
            location.endColumn <= range.endColumn);
        return startsInside && endsInside;
      },
    );
  }

  private isLocalRenameScope(
    node: AST.ASTNode,
    functionBody: AST.BlockStmt,
  ): boolean {
    return (
      (node.kind === "Block" && node !== functionBody) ||
      node.kind === "Loop" ||
      node.kind === "Switch" ||
      node.kind === "Case"
    );
  }

  /**
   * Find the containing function of a node
   */
  private findContainingFunction(
    node: AST.ASTNode,
    ast: AST.Program,
  ): AST.FunctionDecl | null {
    if (!node.location) return null;

    // Find a function that contains this node
    const findFunc = (statements: AST.ASTNode[]): AST.FunctionDecl | null => {
      for (const stmt of statements) {
        if (stmt.kind === "FunctionDecl") {
          const func = stmt as AST.FunctionDecl;
          if (func.location && node.location) {
            // Check if node is inside this function
            const nodeInFunc =
              (node.location.startLine > func.location.startLine ||
                (node.location.startLine === func.location.startLine &&
                  node.location.startColumn >= func.location.startColumn)) &&
              (node.location.endLine < func.location.endLine ||
                (node.location.endLine === func.location.endLine &&
                  node.location.endColumn <= func.location.endColumn));

            if (nodeInFunc && node !== func) {
              return func;
            }
          }
        }

        // Check structs for method functions
        if (stmt.kind === "StructDecl") {
          const struct = stmt as AST.StructDecl;
          for (const member of struct.members) {
            if (member.kind === "FunctionDecl") {
              const func = member as AST.FunctionDecl;
              if (func.location && node.location) {
                const nodeInFunc =
                  (node.location.startLine > func.location.startLine ||
                    (node.location.startLine === func.location.startLine &&
                      node.location.startColumn >=
                        func.location.startColumn)) &&
                  (node.location.endLine < func.location.endLine ||
                    (node.location.endLine === func.location.endLine &&
                      node.location.endColumn <= func.location.endColumn));

                if (nodeInFunc && node !== func) {
                  return func;
                }
              }
            }
          }
        }

        if (stmt.kind === "EnumDecl") {
          const enumDecl = stmt as AST.EnumDecl;
          for (const func of enumDecl.methods) {
            if (func.location && node.location) {
              const nodeInFunc =
                (node.location.startLine > func.location.startLine ||
                  (node.location.startLine === func.location.startLine &&
                    node.location.startColumn >= func.location.startColumn)) &&
                (node.location.endLine < func.location.endLine ||
                  (node.location.endLine === func.location.endLine &&
                    node.location.endColumn <= func.location.endColumn));

              if (nodeInFunc && node !== func) {
                return func;
              }
            }
          }
        }
      }
      return null;
    };

    return findFunc(ast.statements);
  }

  /**
   * Find the containing spec method of a node
   */
  private findContainingSpecMethod(
    node: AST.ASTNode,
    ast: AST.Program,
  ): AST.SpecMethod | null {
    if (!node.location) return null;

    for (const stmt of ast.statements) {
      if (stmt.kind !== "SpecDecl") continue;

      for (const method of (stmt as AST.SpecDecl).methods) {
        if (!method.location) continue;

        const nodeInMethod =
          (node.location.startLine > method.location.startLine ||
            (node.location.startLine === method.location.startLine &&
              node.location.startColumn >= method.location.startColumn)) &&
          (node.location.endLine < method.location.endLine ||
            (node.location.endLine === method.location.endLine &&
              node.location.endColumn <= method.location.endColumn));

        if (nodeInMethod && node !== method) {
          return method;
        }
      }
    }

    return null;
  }

  /**
   * Find the containing struct of a node
   */
  private findContainingStruct(
    _node: AST.ASTNode,
    _ast: AST.Program,
  ): AST.StructDecl | null {
    // This is a simplified implementation
    return null;
  }

  /**
   * Find the containing catch clause of a node
   */
  private findContainingCatchClause(
    node: AST.ASTNode,
    ast: AST.Program,
  ): AST.CatchClause | null {
    if (!node.location) return null;

    let foundCatch: AST.CatchClause | null = null;

    const searchForCatch = (n: AST.ASTNode) => {
      if (n.kind === "Try") {
        const tryNode = n as AST.TryStmt;
        for (const catchClause of tryNode.catchClauses) {
          if (catchClause.location && node.location) {
            // Check if node is inside this catch clause
            const nodeInCatch =
              (node.location.startLine > catchClause.location.startLine ||
                (node.location.startLine === catchClause.location.startLine &&
                  node.location.startColumn >=
                    catchClause.location.startColumn)) &&
              (node.location.endLine < catchClause.location.endLine ||
                (node.location.endLine === catchClause.location.endLine &&
                  node.location.endColumn <= catchClause.location.endColumn));

            if (nodeInCatch && node !== catchClause) {
              foundCatch = catchClause;
              return;
            }
          }
        }
      }
      this.traverseNode(n, searchForCatch);
    };

    for (const stmt of ast.statements) {
      searchForCatch(stmt);
      if (foundCatch) break;
    }

    return foundCatch;
  }

  /**
   * Find references to a catch parameter within its catch clause scope
   */
  private findCatchParameterReferences(
    name: string,
    catchClause: AST.CatchClause | null,
    document: TextDocument,
  ): Location[] {
    const references: Location[] = [];
    if (!catchClause) return references;

    // Add the catch parameter declaration itself if it has a location
    if (catchClause.location) {
      // Find the position of the parameter name in the catch clause
      // catch (e: int) - the parameter name 'e' starts after "catch ("
      const catchLine = document.getText().split(/\r\n|\r|\n/)[
        catchClause.location.startLine - 1
      ];
      if (catchLine) {
        const catchMatch = catchLine.match(/catch\s*\(\s*(\w+)/);
        if (catchMatch && catchMatch[1] === name) {
          const paramStartCol = catchLine.indexOf(
            catchMatch[1],
            catchMatch.index!,
          );
          const range: Range = {
            start: {
              line: catchClause.location.startLine - 1,
              character: paramStartCol,
            },
            end: {
              line: catchClause.location.startLine - 1,
              character: paramStartCol + name.length,
            },
          };
          references.push(Location.create(document.uri, range));
        }
      }
    }

    // Search within THIS specific catch clause's body
    const traverseCatch = (n: AST.ASTNode) => {
      if (n.kind === "Identifier" && (n as AST.IdentifierExpr).name === name) {
        const range = this.getNodeRange(n, document);
        if (range) {
          references.push(Location.create(document.uri, range));
        }
      }
      this.traverseNode(n, traverseCatch);
    };

    traverseCatch(catchClause.body);

    return references;
  }

  /**
   * Check if a node can be renamed
   */
  private isRenameableNode(node: AST.ASTNode): boolean {
    // Check for Parameter even if kind is undefined (parser bug workaround)
    // A Parameter has name (string), type, and isConst/isVariadic properties
    if (!node.kind && (node as any).name && (node as any).type) {
      const maybeParam = node as any;
      if (
        typeof maybeParam.name === "string" &&
        maybeParam.type &&
        ("isConst" in maybeParam || "isVariadic" in maybeParam)
      ) {
        return true; // It's a Parameter with missing kind
      }
    }

    return (
      node.kind === "Identifier" ||
      node.kind === "FunctionDecl" ||
      node.kind === "Extern" ||
      node.kind === "SpecMethod" ||
      node.kind === "TypeAlias" ||
      node.kind === "BasicType" ||
      node.kind === "StructDecl" ||
      node.kind === "EnumDecl" ||
      node.kind === "VariableDecl" ||
      node.kind === "Parameter" ||
      node.kind === "LambdaParameter" ||
      node.kind === "PatternIdentifier"
    );
  }

  /**
   * Find the AST node at a specific position
   */
  private findNodeAtPosition(
    filePath: string,
    line: number,
    character: number,
  ): AST.ASTNode | null {
    const ast =
      this.astResolver.getCachedAST(filePath) ??
      this.astResolver.getAST(filePath);
    if (!ast) return null;

    let targetNode: AST.ASTNode | null = null;

    const traverse = (node: AST.ASTNode, depth: number = 0) => {
      const loc = node.location;
      const inRange =
        !!loc &&
        (line > loc.startLine ||
          (line === loc.startLine && character >= loc.startColumn - 1)) &&
        (line < loc.endLine ||
          (line === loc.endLine && character <= loc.endColumn - 1));

      if (inRange && loc) {
        const currentSize =
          (loc.endLine - loc.startLine) * 1000 +
          (loc.endColumn - loc.startColumn);

        // Select the smallest (most specific) node
        // Compare by range size: smaller range = more specific
        if (!targetNode || !targetNode.location) {
          targetNode = node;
        } else {
          const targetSize =
            (targetNode.location.endLine - targetNode.location.startLine) *
              1000 +
            (targetNode.location.endColumn - targetNode.location.startColumn);

          // If current node is smaller, it's more specific
          if (currentSize <= targetSize) {
            targetNode = node;
          }
        }

        // Special handling for FunctionDecl parameters
        if (node.kind === "FunctionDecl") {
          const funcDecl = node as AST.FunctionDecl;
          debugLog(
            `[ASTRename] Checking FunctionDecl params, count: ${funcDecl.params.length}`,
          );
          for (const param of funcDecl.params) {
            debugLog(
              `[ASTRename] Param: name="${param.name}", kind="${param.kind}", has location: ${!!param.location}`,
            );
            if (param.location) {
              const paramLoc = param.location;
              const paramNameStart = paramLoc.startColumn - 1;
              const paramNameEnd = paramNameStart + param.name.length;
              const inParamRange =
                line === paramLoc.startLine &&
                character >= paramNameStart &&
                character <= paramNameEnd;

              debugLog(
                `[ASTRename] Param "${param.name}" range check: line ${line} char ${character} in (${paramLoc.startLine}:${paramLoc.startColumn}-${paramLoc.endLine}:${paramLoc.endColumn})? ${inParamRange}`,
              );

              if (inParamRange) {
                const paramSize =
                  (paramLoc.endLine - paramLoc.startLine) * 1000 +
                  (paramLoc.endColumn - paramLoc.startColumn);

                if (
                  !targetNode ||
                  !targetNode.location ||
                  paramSize < currentSize
                ) {
                  debugLog(
                    `[ASTRename] Setting targetNode to Parameter "${param.name}"`,
                  );
                  targetNode = param;
                }
              }
            }
          }
        }
      }

      // Always continue searching children for more specific nodes. Aggregate
      // expression ranges can be stale or narrower than their children, but the
      // child token locations are still precise enough for rename.
      this.traverseNode(node, (child) => traverse(child, depth + 1));
    };

    for (const stmt of ast.statements) {
      traverse(stmt, 0);
    }

    return targetNode;
  }

  /**
   * Get the range of a node in the document
   */
  private getNodeRange(
    node: AST.ASTNode,
    document: TextDocument,
  ): Range | null {
    debugLog(`[ASTRename] getNodeRange called for node kind: ${node.kind}`);
    if (!node.location) return null;

    const name = this.getSymbolName(node);
    if (!name) return null;

    const keyword = (() => {
      switch (node.kind) {
        case "FunctionDecl":
        case "SpecMethod":
          return TokenType.Frame;
        case "StructDecl":
          return TokenType.Struct;
        case "EnumDecl":
          return TokenType.Enum;
        case "TypeAlias":
          return TokenType.Type;
        case "Extern":
          return TokenType.Extern;
        case "VariableDecl":
          return (node as AST.VariableDecl).isGlobal
            ? TokenType.Global
            : TokenType.Local;
        default:
          return undefined;
      }
    })();
    const location = node.location;
    const text = document.getText(
      Range.create(
        location.startLine - 1,
        location.startColumn - 1,
        location.endLine - 1,
        location.endColumn - 1,
      ),
    );
    try {
      const tokens = lexWithGrammar(text, fileURLToPath(document.uri));
      const anchor =
        keyword === undefined
          ? -1
          : tokens.findIndex((token) => token.type === keyword);
      if (keyword !== undefined && anchor < 0) return null;
      // Comments, attributes and declaration modifiers are not name tokens.
      // An attribute list such as `@[noalias]` before a parameter holds
      // identifiers of its own, so skip each `@[ ... ]` group.
      let nameToken: (typeof tokens)[number] | undefined;
      for (let at = anchor + 1; at < tokens.length; at++) {
        const candidate = tokens[at]!;
        if (
          candidate.lexeme === "@" &&
          tokens[at + 1]?.type === TokenType.LeftBracket
        ) {
          let depth = 0;
          for (at++; at < tokens.length; at++) {
            if (tokens[at]!.type === TokenType.LeftBracket) depth++;
            if (tokens[at]!.type === TokenType.RightBracket && --depth === 0)
              break;
          }
          continue;
        }
        if (candidate.type === TokenType.Identifier) {
          nameToken = candidate;
          break;
        }
      }
      if (!nameToken || nameToken.lexeme !== name) return null;
      const line = location.startLine + nameToken.line - 2;
      const character =
        nameToken.column -
        1 +
        (nameToken.line === 1 ? location.startColumn - 1 : 0);
      return Range.create(line, character, line, character + name.length);
    } catch (error) {
      debugLog(
        "[ASTRename] Cannot locate declaration name in incomplete source:",
        error,
      );
      return null;
    }
  }

  /**
   * Get the name of a symbol from a node
   */
  private getSymbolName(node: AST.ASTNode): string | null {
    // Handle Parameter even if kind is undefined
    if (
      !node.kind &&
      (node as any).name &&
      (node as any).type &&
      ("isConst" in (node as any) || "isVariadic" in (node as any))
    ) {
      return (node as any).name;
    }

    switch (node.kind) {
      case "Identifier":
        return (node as AST.IdentifierExpr).name;
      case "FunctionDecl":
        return (node as AST.FunctionDecl).name;
      case "Extern":
        return (node as AST.ExternDecl).name;
      case "TypeAlias":
        return (node as AST.TypeAliasDecl).name;
      case "BasicType":
        return (node as AST.BasicTypeNode).name;
      case "SpecMethod":
        return (node as AST.SpecMethod).name;
      case "StructDecl":
        return (node as AST.StructDecl).name;
      case "EnumDecl":
        return (node as AST.EnumDecl).name;
      case "VariableDecl": {
        const varDecl = node as AST.VariableDecl;
        return typeof varDecl.name === "string" ? varDecl.name : null;
      }
      case "Parameter":
        return (node as AST.Parameter).name;
      case "LambdaParameter":
        return (node as AST.LambdaParameter).name;
      case "PatternIdentifier":
        return (node as AST.PatternIdentifier).name;
      default:
        return null;
    }
  }

  /**
   * Traverse an AST node and its children
   */
  private traverseNode(
    node: AST.ASTNode,
    callback: (node: AST.ASTNode) => void,
  ) {
    // Traverse based on node type
    switch (node.kind) {
      case "FunctionDecl":
        const funcNode = node as AST.FunctionDecl;
        // Traverse parameters
        funcNode.params.forEach(callback);
        // Traverse body
        if (funcNode.body) callback(funcNode.body);
        break;
      case "SpecMethod":
        (node as AST.SpecMethod).params.forEach(callback);
        break;
      case "Parameter":
        callback((node as AST.Parameter).type);
        break;
      case "LambdaParameter": {
        const lambdaParam = node as AST.LambdaParameter;
        if (lambdaParam.type) callback(lambdaParam.type);
        break;
      }
      case "StructDecl":
        (node as AST.StructDecl).members.forEach(callback);
        break;
      case "EnumDecl":
        (node as AST.EnumDecl).methods.forEach(callback);
        break;
      case "SpecDecl":
        (node as AST.SpecDecl).methods.forEach(callback);
        break;
      case "Block":
        (node as AST.BlockStmt).statements.forEach(callback);
        break;
      case "Asm":
        (node as AST.AsmBlockStmt).operands?.forEach(callback);
        break;
      case "ExpressionStmt":
        const exprStmt = node as AST.ExpressionStmt;
        callback(exprStmt.expression);
        break;
      case "If":
        const ifNode = node as AST.IfStmt;
        callback(ifNode.condition);
        callback(ifNode.thenBranch);
        if (ifNode.elseBranch) callback(ifNode.elseBranch);
        break;
      case "Loop":
        const loopNode = node as AST.LoopStmt;
        if (loopNode.init) callback(loopNode.init);
        if (loopNode.condition) callback(loopNode.condition);
        if (loopNode.step) callback(loopNode.step);
        callback(loopNode.body);
        break;
      case "Try":
        const tryNode = node as AST.TryStmt;
        callback(tryNode.tryBlock);
        tryNode.catchClauses.forEach(callback);
        break;
      case "CatchClause":
        const catchNode = node as AST.CatchClause;
        callback(catchNode.body);
        break;
      case "Defer":
        const deferNode = node as AST.DeferStmt;
        callback(deferNode.statement);
        break;
      case "Switch":
        const switchNode = node as AST.SwitchStmt;
        callback(switchNode.expression);
        switchNode.cases.forEach((c) => {
          callback(c.value);
          callback(c.body);
        });
        if (switchNode.defaultCase) callback(switchNode.defaultCase);
        break;
      case "Return":
        const retNode = node as AST.ReturnStmt;
        if (retNode.value) callback(retNode.value);
        break;
      case "Throw":
        callback((node as AST.ThrowStmt).expression);
        break;
      case "VariableDecl":
        const varNode = node as AST.VariableDecl;
        // Note: varNode.name is a string, not a node, so don't traverse it
        // Only traverse the initializer which may contain Identifier expressions
        if (varNode.initializer) callback(varNode.initializer);
        break;
      case "Assignment":
        const assignNode = node as AST.AssignmentExpr;
        callback(assignNode.assignee);
        callback(assignNode.value);
        break;
      case "Binary":
        const binNode = node as AST.BinaryExpr;
        callback(binNode.left);
        callback(binNode.right);
        break;
      case "Ternary":
        const ternaryNode = node as AST.TernaryExpr;
        callback(ternaryNode.condition);
        callback(ternaryNode.trueExpr);
        callback(ternaryNode.falseExpr);
        break;
      case "Unary":
        const unaryNode = node as AST.UnaryExpr;
        callback(unaryNode.operand);
        break;
      case "Is":
        callback((node as AST.IsExpr).expression);
        break;
      case "As":
        callback((node as AST.AsExpr).expression);
        break;
      case "Cast":
        const castNode = node as AST.CastExpr;
        callback(castNode.expression);
        break;
      case "Sizeof": {
        const target = (node as AST.SizeofExpr).target;
        if ((target as AST.ASTNode).kind) callback(target as AST.ASTNode);
        break;
      }
      case "TypeOf": {
        const target = (node as AST.TypeOfExpr).target;
        if ((target as AST.ASTNode).kind) callback(target as AST.ASTNode);
        break;
      }
      case "TypeMatch": {
        const typeMatch = node as AST.TypeMatchExpr;
        callback(typeMatch.targetType);
        const value = typeMatch.value;
        if ((value as AST.ASTNode).kind) callback(value as AST.ASTNode);
        break;
      }
      case "Group":
      case "Grouped":
        const groupedNode = node as AST.GroupExpr;
        callback(groupedNode.expression);
        break;
      case "ArrayLiteral":
        (node as AST.ArrayLiteralExpr).elements.forEach(callback);
        break;
      case "TupleLiteral":
        (node as AST.TupleLiteralExpr).elements.forEach(callback);
        break;
      case "StructLiteral":
        (node as AST.StructLiteralExpr).fields.forEach((field) =>
          callback(field.value),
        );
        break;
      case "EnumStructVariant":
        (node as AST.EnumStructVariantExpr).fields.forEach((field) =>
          callback(field.value),
        );
        break;
      case "InterpolatedString":
        (node as AST.InterpolatedStringExpr).parts.forEach(callback);
        break;
      case "GenericInstantiation":
        callback((node as AST.GenericInstantiationExpr).base);
        break;
      case "LambdaExpression":
        (node as AST.LambdaExpr).params.forEach(callback);
        callback((node as AST.LambdaExpr).body);
        break;
      case "Index":
        const indexNode = node as AST.IndexExpr;
        callback(indexNode.object);
        callback(indexNode.index);
        break;
      case "Call":
        const callNode = node as AST.CallExpr;
        callback(callNode.callee);
        callNode.args.forEach(callback);
        break;
      case "Member":
        const memberNode = node as AST.MemberExpr;
        callback(memberNode.object);
        break;
      case "Match":
        const matchNode = node as AST.MatchExpr;
        callback(matchNode.value);
        matchNode.arms.forEach((arm: AST.MatchArm) => {
          // Traverse the pattern to find PatternIdentifier bindings
          callback(arm.pattern);
          if (arm.guard) callback(arm.guard);
          callback(arm.body);
        });
        break;
      case "MatchArm":
        const armNode = node as AST.MatchArm;
        callback(armNode.pattern);
        if (armNode.guard) callback(armNode.guard);
        callback(armNode.body);
        break;
      case "PatternEnum":
        // Enum variant patterns don't contain nested renameable expressions.
        break;
      case "PatternLiteral":
        callback((node as AST.PatternLiteral).value);
        break;
      case "PatternWildcard":
        // These patterns don't have bindings
        break;
      case "PatternTuple":
        (node as AST.PatternTuple).patterns.forEach(callback);
        break;
      case "PatternEnumTuple":
        // PatternEnumTuple now has Pattern[] bindings (PatternIdentifier or PatternWildcard)
        const enumTuple = node as AST.PatternEnumTuple;
        enumTuple.bindings.forEach(callback);
        break;
      case "PatternEnumStruct":
        // PatternEnumStruct has fields with bindings
        const enumStruct = node as AST.PatternEnumStruct;
        enumStruct.fields.forEach((_field) => {
          // Field bindings are strings (variable names), not Pattern nodes
          // We don't need to traverse them since they're just names
        });
        break;
      case "PatternIdentifier":
        // This is a leaf node (the binding itself)
        break;
      // Add more cases as needed
    }
  }
}
