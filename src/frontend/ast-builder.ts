// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ CST to AST Builder
 *
 * This module converts the Chevrotain Concrete Syntax Tree (CST) produced by
 * the parser into the Abstract Syntax Tree (AST) defined in ast.ts.
 */

import type { CstNode, IToken } from "chevrotain";
import type {
  CompilationUnit,
  ProgramDeclaration,
  SfcBlockDeclaration,
  FunctionDeclaration,
  FunctionBlockDeclaration,
  InterfaceDeclaration,
  MethodDeclaration,
  PropertyDeclaration,
  Visibility,
  TypeDeclaration,
  TypeDefinition,
  StructDefinition,
  EnumDefinition,
  EnumMember,
  ArrayDefinition,
  ArrayDimension,
  SubrangeDefinition,
  ConfigurationDeclaration,
  ResourceDeclaration,
  TaskDeclaration,
  ProgramInstance,
  VarBlock,
  VarBlockType,
  VarDeclaration,
  TypeReference,
  ReferenceKind,
  Statement,
  Expression,
  LiteralExpression,
  VariableExpression,
  AccessStep,
  AssignmentStatement,
  RefAssignStatement,
  RefExpression,
  DrefExpression,
  NewExpression,
  DeleteStatement,
  ArrayLiteralExpression,
  StructInitializerExpression,
  StructElementInitializer,
  FunctionCallExpression,
  MethodCallExpression,
  FunctionCallStatement,
  Argument,
  IfStatement,
  ElsifClause,
  ForStatement,
  WhileStatement,
  RepeatStatement,
  CaseStatement,
  CaseElement,
  CaseLabel,
  ExitStatement,
  ContinueStatement,
  ReturnStatement,
  ExternalCodePragma,
  BinaryOperator,
  UnaryOperator,
} from "./ast.js";
import { applyTypeDefaults, expandStringAliases } from "./type-defaults.js";
import { contextualKeywordTokens } from "./lexer.js";
import type { SourceSpan } from "../types.js";

// =============================================================================
// CST Node Types (from Chevrotain parser)
// =============================================================================

interface CstChildren {
  [key: string]: (CstNode | IToken)[];
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Create a source span from a token.
 */
function tokenToSourceSpan(token: IToken): SourceSpan {
  return {
    file: "",
    startLine: token.startLine ?? 0,
    endLine: token.endLine ?? 0,
    startCol: token.startColumn ?? 0,
    endCol: token.endColumn ?? 0,
  };
}

/**
 * Create a source span from a CST node.
 */
function nodeToSourceSpan(node: CstNode): SourceSpan {
  return { ...cstSpan(node) };
}

/** Spans already computed, by CST node; callers get copies, since spans are changed later. */
const cstSpans = new WeakMap<CstNode, SourceSpan>();

/** The span of a CST node, computed once per node. */
function cstSpan(node: CstNode): SourceSpan {
  const known = cstSpans.get(node);
  if (known) return known;
  const span = computeCstSpan(node);
  cstSpans.set(node, span);
  return span;
}

function computeCstSpan(node: CstNode): SourceSpan {
  const children = node.children as CstChildren;
  let startLine = Number.MAX_SAFE_INTEGER;
  let endLine = 0;
  let startCol = Number.MAX_SAFE_INTEGER;
  let endCol = 0;

  for (const key of Object.keys(children)) {
    const childArray = children[key];
    if (!childArray) continue;
    for (const child of childArray) {
      if ("image" in child) {
        // It's a token
        const sl = child.startLine;
        const sc = child.startColumn ?? 0;
        if (
          sl !== undefined &&
          (sl < startLine || (sl === startLine && sc < startCol))
        ) {
          startLine = sl;
          startCol = sc;
        }
        const el = child.endLine;
        const ec = child.endColumn ?? 0;
        if (
          el !== undefined &&
          (el > endLine || (el === endLine && ec > endCol))
        ) {
          endLine = el;
          endCol = ec;
        }
      } else {
        // It's a CstNode — recurse to find nested tokens
        const subSpan = cstSpan(child);
        if (
          subSpan.startLine > 0 &&
          (subSpan.startLine < startLine ||
            (subSpan.startLine === startLine && subSpan.startCol < startCol))
        ) {
          startLine = subSpan.startLine;
          startCol = subSpan.startCol;
        }
        if (
          subSpan.endLine > endLine ||
          (subSpan.endLine === endLine && subSpan.endCol > endCol)
        ) {
          endLine = subSpan.endLine;
          endCol = subSpan.endCol;
        }
      }
    }
  }

  return {
    file: "",
    startLine: startLine === Number.MAX_SAFE_INTEGER ? 0 : startLine,
    endLine,
    startCol: startCol === Number.MAX_SAFE_INTEGER ? 0 : startCol,
    endCol,
  };
}

/** Type name of an anonymous enumeration until `lowerInlineTypes` names it. */
export const INLINE_ENUM_PLACEHOLDER = "__INLINE_ENUM";

/**
 * Widen a span so it starts at `token`.
 *
 * A type's prefix keywords (`POINTER TO`) are consumed by the enclosing rule,
 * not by the type's own rule, so the span built from the type's CST node alone
 * starts after them. Consumers slice the source by this span to read the type
 * as written, so the prefix must be inside it.
 */
function spanStartingAt(token: IToken, span: SourceSpan): SourceSpan {
  const line = token.startLine ?? 0;
  const col = token.startColumn ?? 0;
  const tokenFirst =
    line < span.startLine || (line === span.startLine && col < span.startCol);
  return tokenFirst ? { ...span, startLine: line, startCol: col } : span;
}

/**
 * Get the first token from a CST node children array.
 */
function getFirstToken(
  items: (CstNode | IToken)[] | undefined,
): IToken | undefined {
  if (!items || items.length === 0) return undefined;
  const first = items[0];
  if (first && "image" in first) return first;
  return undefined;
}

/**
 * Get the first CST node from a children array.
 */
function getFirstNode(
  items: (CstNode | IToken)[] | undefined,
): CstNode | undefined {
  if (!items || items.length === 0) return undefined;
  const first = items[0];
  if (first && "children" in first) return first;
  return undefined;
}

/**
 * Get all CST nodes from a children array.
 */
function getAllNodes(items: (CstNode | IToken)[] | undefined): CstNode[] {
  if (!items) return [];
  return items.filter((item): item is CstNode => "children" in item);
}

/**
 * Get all tokens from a children array.
 */
function getAllTokens(items: (CstNode | IToken)[] | undefined): IToken[] {
  if (!items) return [];
  return items.filter((item): item is IToken => "image" in item);
}

/**
 * Get the start offset of a CST node by finding its earliest token.
 */
function getNodeStartOffset(node: CstNode): number {
  const children = node.children as CstChildren;
  let minOffset = Number.MAX_SAFE_INTEGER;
  for (const key of Object.keys(children)) {
    const childArray = children[key];
    if (!childArray) continue;
    for (const child of childArray) {
      if ("image" in child) {
        // It's a token
        if (child.startOffset < minOffset) minOffset = child.startOffset;
      } else if ("children" in child) {
        // It's a CST node — recurse
        const childOffset = getNodeStartOffset(child);
        if (childOffset < minOffset) minOffset = childOffset;
      }
    }
  }
  return minOffset;
}

/**
 * Extract the identifier string from an identifierOrKeyword CST node.
 * The node contains either an Identifier token or one of `contextualKeywordTokens`.
 */
function getIdentifierOrKeywordImage(node: CstNode): string {
  const children = node.children as CstChildren;
  // Check Identifier first (most common case)
  const identToken = getFirstToken(children.Identifier);
  if (identToken) return identToken.image;
  // Check each contextual keyword token
  for (const key of contextualKeywordTokens.map((t) => t.name)) {
    const kwToken = getFirstToken(children[key]);
    if (kwToken) return kwToken.image;
  }
  return "";
}

/** The type name of a `dataType` CST node, without its reference prefixes or length. */
function dataTypeName(node: CstNode): string | undefined {
  const nameNode = getFirstNode(
    (node.children as CstChildren).identifierOrKeyword,
  );
  return nameNode ? getIdentifierOrKeywordImage(nameNode) : undefined;
}

/**
 * Extract all identifier strings from an array of identifierOrKeyword CST nodes.
 */
function getAllIdentifierOrKeywordImages(
  items: (CstNode | IToken)[] | undefined,
): string[] {
  if (!items) return [];
  const nodes = items.filter((item): item is CstNode => "children" in item);
  return nodes.map(getIdentifierOrKeywordImage);
}

/**
 * Span of every `identifierOrKeyword` node, positionally matching
 * {@link getAllIdentifierOrKeywordImages}.
 *
 * The lexer folds identifier case, so the AST's name is not the spelling the
 * user typed. A consumer that writes the declaration back out — the OpenPLC
 * Editor does — needs the span to read the original from the source.
 */
function getAllIdentifierOrKeywordSpans(
  items: (CstNode | IToken)[] | undefined,
): SourceSpan[] {
  if (!items) return [];
  return items
    .filter((item): item is CstNode => "children" in item)
    .map(nodeToSourceSpan);
}

/**
 * Upper bound on an array repetition count (`[N(value)]`).
 *
 * Repetition groups are expanded element by element, so the count directly sizes
 * the AST and the generated initialiser list. The limit is far above any
 * practical PLC array and exists only so a typo cannot exhaust memory.
 */
const MAX_ARRAY_REPETITION = 65536;

/**
 * True when an `arrayInitialElements` node is a repetition group `count(value)`
 * rather than a single value.
 */
function isRepetitionGroup(entry: CstNode): boolean {
  return (
    getFirstToken((entry.children as CstChildren).IntegerLiteral) !== undefined
  );
}

/**
 * Parse an IEC 61131-3 integer literal that may use based notation (16#FF, 8#77, 2#1010).
 */
function parseIECInteger(raw: string): number {
  const upper = raw.toUpperCase().replace(/_/g, "");
  if (upper.startsWith("16#")) return parseInt(upper.slice(3), 16);
  if (upper.startsWith("8#")) return parseInt(upper.slice(2), 8);
  if (upper.startsWith("2#")) return parseInt(upper.slice(2), 2);
  return parseInt(upper, 10);
}

/**
 * Parse an IEC 61131-3 numeric literal (integer or real) that may use based notation.
 * Handles 16#FF, 8#77, 2#1010, plain integers, and real literals (1.5, 1.5E10).
 */
function parseIECNumeric(raw: string): number {
  if (raw.includes(".") || /[eE]/.test(raw)) {
    return parseFloat(raw.replace(/_/g, ""));
  }
  return parseIECInteger(raw);
}

// =============================================================================
// AST Builder Class
// =============================================================================

/**
 * Builds an AST from a Chevrotain CST.
 */
export class ASTBuilder {
  /**
   * Map of constant names to their integer values, populated per POU.
   * Used by extractIntegerFromExpression to resolve array dimension bounds
   * that reference VAR CONSTANT declarations (e.g., ARRAY[0..n] where n is a constant).
   * Global constants (from compile options) are seeded first and persist across POUs.
   */
  private currentConstantMap: Map<string, number> = new Map();

  /** Global constants that persist across POU scans (never cleared). */
  private globalConstantMap: Map<string, number> = new Map();

  /** Seed a global constant for dimension resolution. */
  setGlobalConstant(name: string, value: number): void {
    this.globalConstantMap.set(name.toUpperCase(), value);
  }

  /**
   * Scan raw CST varBlock nodes for CONSTANT declarations and populate
   * currentConstantMap with their integer values.
   */
  private scanVarBlocksForConstants(varBlockNodes: CstNode[]): void {
    this.currentConstantMap.clear();
    // Seed with global constants so they're always available
    for (const [name, value] of this.globalConstantMap) {
      this.currentConstantMap.set(name, value);
    }
    for (const vbNode of varBlockNodes) {
      const vbChildren = vbNode.children as CstChildren;
      if (!vbChildren.CONSTANT) continue;
      for (const declNode of getAllNodes(vbChildren.varDeclaration)) {
        const declChildren = declNode.children as CstChildren;
        const names = getAllIdentifierOrKeywordImages(
          declChildren.identifierOrKeyword,
        );
        const initExprNode = getFirstNode(declChildren.initializerExpression);
        if (!initExprNode || names.length === 0) continue;
        const initChildren = initExprNode.children as CstChildren;
        // Only a lone scalar initialiser can be a dimension constant; a list or
        // a repetition group is an array initialiser.
        const entryNodes = getAllNodes(initChildren.arrayInitialElements);
        if (entryNodes.length !== 1 || isRepetitionGroup(entryNodes[0]!)) {
          continue;
        }
        const valueNode = getFirstNode(
          (entryNodes[0]!.children as CstChildren).expression,
        );
        if (!valueNode) continue;
        try {
          const expr = this.buildExpression(valueNode);
          if (!expr) continue;
          let val: number | undefined;
          if (expr.kind === "LiteralExpression") {
            const n = Number(expr.value);
            if (!isNaN(n) && Number.isInteger(n)) val = n;
          } else if (
            expr.kind === "UnaryExpression" &&
            expr.operator === "-" &&
            expr.operand.kind === "LiteralExpression"
          ) {
            const n = -Number(expr.operand.value);
            if (!isNaN(n) && Number.isInteger(n)) val = n;
          }
          if (val !== undefined) {
            for (const name of names) {
              this.currentConstantMap.set(name.toUpperCase(), val);
            }
          }
        } catch {
          // Skip unparseable initializers
        }
      }
    }
  }

  /** SFC blocks met so far in this unit, at top level or inside a POU. */
  private sfcBlocks: SfcBlockDeclaration[] = [];

  /** Collect the ACTION and TRANSITION blocks under `children`; `parent` is the POU they were written inside. */
  private collectSfcBlocks(children: CstChildren, parent?: string): void {
    const kinds = [
      ["action", children.actionBlockDeclaration],
      ["transition", children.transitionBlockDeclaration],
    ] as const;
    for (const [blockKind, nodes] of kinds) {
      for (const node of getAllNodes(nodes)) {
        const blockChildren = node.children as CstChildren;
        const nameNode = getFirstNode(blockChildren.identifierOrKeyword);
        const body: Statement[] = [];
        const stmtListNode = getFirstNode(blockChildren.statementList);
        if (stmtListNode) {
          const stmtListChildren = stmtListNode.children as CstChildren;
          for (const stmtNode of getAllNodes(stmtListChildren.statement)) {
            const stmt = this.buildStatement(stmtNode);
            if (stmt) body.push(...(Array.isArray(stmt) ? stmt : [stmt]));
          }
        }
        const varBlocks = getAllNodes(blockChildren.varBlock).map((v) =>
          this.buildVarBlock(v),
        );
        this.sfcBlocks.push({
          kind: "SfcBlockDeclaration",
          sourceSpan: nodeToSourceSpan(node),
          blockKind,
          name: nameNode ? getIdentifierOrKeywordImage(nameNode) : "",
          ...(varBlocks.length > 0 ? { varBlocks } : {}),
          body,
          ...(parent !== undefined ? { parentPou: parent } : {}),
        });
      }
    }
  }

  /**
   * Build a CompilationUnit from the root CST node.
   */
  buildCompilationUnit(cst: CstNode): CompilationUnit {
    const children = cst.children as CstChildren;
    const programs: ProgramDeclaration[] = [];
    const functions: FunctionDeclaration[] = [];
    const functionBlocks: FunctionBlockDeclaration[] = [];
    const interfaces: InterfaceDeclaration[] = [];
    const types: TypeDeclaration[] = [];
    const configurations: ConfigurationDeclaration[] = [];

    // Process program declarations
    for (const node of getAllNodes(children.programDeclaration)) {
      programs.push(this.buildProgramDeclaration(node));
    }

    // Process function declarations
    for (const node of getAllNodes(children.functionDeclaration)) {
      functions.push(this.buildFunctionDeclaration(node));
    }

    // Process function block declarations
    for (const node of getAllNodes(children.functionBlockDeclaration)) {
      functionBlocks.push(this.buildFunctionBlockDeclaration(node));
    }

    // Process interface declarations
    for (const node of getAllNodes(children.interfaceDeclaration)) {
      interfaces.push(this.buildInterfaceDeclaration(node));
    }

    // Process type declarations (TYPE...END_TYPE blocks can contain multiple types)
    for (const node of getAllNodes(children.typeDeclaration)) {
      types.push(...this.buildTypeDeclarationBlock(node));
    }

    // Process configuration declarations
    for (const node of getAllNodes(children.configurationDeclaration)) {
      configurations.push(this.buildConfigurationDeclaration(node));
    }

    // Process top-level VAR_GLOBAL blocks (GVL files)
    const globalVarBlocks: VarBlock[] = [];
    for (const node of getAllNodes(children.varBlock)) {
      globalVarBlocks.push(this.buildVarBlock(node));
    }

    this.collectSfcBlocks(children);
    const sfcBlocks = this.sfcBlocks;
    this.sfcBlocks = [];

    const unit: CompilationUnit = {
      kind: "CompilationUnit",
      sourceSpan: nodeToSourceSpan(cst),
      programs,
      functions,
      functionBlocks,
      interfaces,
      types,
      configurations,
      globalVarBlocks,
      ...(sfcBlocks.length > 0 ? { sfcBlocks } : {}),
    };
    applyTypeDefaults(unit);
    expandStringAliases(unit);
    return unit;
  }

  /**
   * Build a ProgramDeclaration from a CST node.
   */
  buildProgramDeclaration(node: CstNode): ProgramDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.Identifier)[0];
    const name = nameToken?.image ?? "";

    // Scan for constants before building var blocks (for array dimension resolution)
    this.scanVarBlocksForConstants(getAllNodes(children.varBlock));

    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.varBlock)) {
      varBlocks.push(this.buildVarBlock(varBlockNode));
    }

    const body: Statement[] = [];
    // Statements are wrapped in a statementList node
    const stmtListNode = getFirstNode(children.statementList);
    if (stmtListNode) {
      const stmtListChildren = stmtListNode.children as CstChildren;
      for (const stmtNode of getAllNodes(stmtListChildren.statement)) {
        const stmt = this.buildStatement(stmtNode);
        if (stmt) body.push(...(Array.isArray(stmt) ? stmt : [stmt]));
      }
    }

    this.collectSfcBlocks(children, name);

    return {
      kind: "ProgramDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      varBlocks,
      body,
    };
  }

  /**
   * Build a FunctionDeclaration from a CST node.
   */
  buildFunctionDeclaration(node: CstNode): FunctionDeclaration {
    const children = node.children as CstChildren;
    // Function name comes from identifierOrKeyword (allows OVERRIDE etc. as names)
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const name = idOrKwNodes[0]
      ? getIdentifierOrKeywordImage(idOrKwNodes[0])
      : "";

    // Get return type from the dataType subrule
    const dataTypeNode = getFirstNode(children.dataType);
    let returnType: TypeReference;
    if (dataTypeNode) {
      returnType = this.buildTypeReference(dataTypeNode);
    } else {
      // Fallback to VOID if no return type specified
      returnType = {
        kind: "TypeReference",
        sourceSpan: nodeToSourceSpan(node),
        name: "VOID",
        isReference: false,
        referenceKind: "none",
      };
    }

    // Scan for constants before building var blocks (for array dimension resolution)
    this.scanVarBlocksForConstants(getAllNodes(children.varBlock));

    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.varBlock)) {
      varBlocks.push(this.buildVarBlock(varBlockNode));
    }

    const body: Statement[] = [];
    // Statements are wrapped in a statementList node
    const stmtListNode = getFirstNode(children.statementList);
    if (stmtListNode) {
      const stmtListChildren = stmtListNode.children as CstChildren;
      for (const stmtNode of getAllNodes(stmtListChildren.statement)) {
        const stmt = this.buildStatement(stmtNode);
        if (stmt) body.push(...(Array.isArray(stmt) ? stmt : [stmt]));
      }
    }

    return {
      kind: "FunctionDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      returnType,
      varBlocks,
      body,
    };
  }

  /**
   * Build a FunctionBlockDeclaration from a CST node.
   */
  buildFunctionBlockDeclaration(node: CstNode): FunctionBlockDeclaration {
    const children = node.children as CstChildren;

    // FB name comes from identifierOrKeyword subrule (allows contextual keywords as names)
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const name = idOrKwNodes[0]
      ? getIdentifierOrKeywordImage(idOrKwNodes[0])
      : "";

    // Check for ABSTRACT/FINAL modifiers
    const isAbstract = !!children.ABSTRACT;
    const isFinal = !!children.FINAL;

    // Remaining Identifier tokens are for EXTENDS and IMPLEMENTS clauses
    const allIdentifiers = getAllTokens(children.Identifier);

    // Check for EXTENDS clause
    let extendsName: string | undefined;
    if (children.EXTENDS) {
      // The identifier after EXTENDS is the first Identifier token
      extendsName = allIdentifiers[0]?.image;
    }

    // Check for IMPLEMENTS clause (identifiers after IMPLEMENTS keyword)
    let implementsList: string[] | undefined;
    if (children.IMPLEMENTS) {
      // Skip the EXTENDS identifier if present
      const startIdx = extendsName ? 1 : 0;
      const implNames = allIdentifiers.slice(startIdx).map((t) => t.image);
      if (implNames.length > 0) {
        implementsList = implNames;
      }
    }

    // Scan for constants before building var blocks (for array dimension resolution)
    this.scanVarBlocksForConstants(getAllNodes(children.varBlock));

    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.varBlock)) {
      varBlocks.push(this.buildVarBlock(varBlockNode));
    }

    const methods: MethodDeclaration[] = [];
    for (const methodNode of getAllNodes(children.methodDeclaration)) {
      methods.push(this.buildMethodDeclaration(methodNode));
    }

    const properties: PropertyDeclaration[] = [];
    for (const propNode of getAllNodes(children.propertyDeclaration)) {
      properties.push(this.buildPropertyDeclaration(propNode));
    }

    const body: Statement[] = [];
    // Statements are wrapped in a statementList node
    const stmtListNode = getFirstNode(children.statementList);
    if (stmtListNode) {
      const stmtListChildren = stmtListNode.children as CstChildren;
      for (const stmtNode of getAllNodes(stmtListChildren.statement)) {
        const stmt = this.buildStatement(stmtNode);
        if (stmt) body.push(...(Array.isArray(stmt) ? stmt : [stmt]));
      }
    }

    this.collectSfcBlocks(children, name);

    return {
      kind: "FunctionBlockDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      isAbstract,
      isFinal,
      varBlocks,
      methods,
      properties,
      body,
      ...(extendsName !== undefined ? { extends: extendsName } : {}),
      ...(implementsList !== undefined ? { implements: implementsList } : {}),
    };
  }

  /**
   * Build an InterfaceDeclaration from a CST node.
   */
  buildInterfaceDeclaration(node: CstNode): InterfaceDeclaration {
    const children = node.children as CstChildren;
    const allIdentifiers = getAllTokens(children.Identifier);
    const name = allIdentifiers[0]?.image ?? "";

    // Check for EXTENDS clause
    let extendsList: string[] | undefined;
    if (children.EXTENDS) {
      const extNames = allIdentifiers.slice(1).map((t) => t.image);
      if (extNames.length > 0) {
        extendsList = extNames;
      }
    }

    // Build interface methods
    const methods: MethodDeclaration[] = [];
    for (const methodNode of getAllNodes(children.interfaceMethodDeclaration)) {
      methods.push(this.buildInterfaceMethodDeclaration(methodNode));
    }
    const properties = getAllNodes(children.propertyDeclaration).map((n) =>
      this.buildPropertyDeclaration(n),
    );

    return {
      kind: "InterfaceDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      methods,
      properties,
      ...(extendsList !== undefined ? { extends: extendsList } : {}),
    };
  }

  /**
   * Build a MethodDeclaration from an interface method CST node.
   * Interface methods are implicitly public and abstract.
   */
  buildInterfaceMethodDeclaration(node: CstNode): MethodDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.Identifier)[0];
    const name = nameToken?.image ?? "";

    // Optional return type
    let returnType: TypeReference | undefined;
    const dataTypeNode = getFirstNode(children.dataType);
    if (dataTypeNode) {
      returnType = this.buildTypeReference(dataTypeNode);
    }

    // VAR blocks (VAR_INPUT)
    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.varBlock)) {
      varBlocks.push(this.buildVarBlock(varBlockNode));
    }

    return {
      kind: "MethodDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      visibility: "PUBLIC",
      isAbstract: true,
      isFinal: false,
      isOverride: false,
      varBlocks,
      body: [],
      ...(returnType !== undefined ? { returnType } : {}),
    };
  }

  /**
   * Build a MethodDeclaration from a methodDeclaration CST node.
   */
  buildMethodDeclaration(node: CstNode): MethodDeclaration {
    const children = node.children as CstChildren;
    const nameNode = getFirstNode(children.identifierOrKeyword);
    const name = nameNode ? getIdentifierOrKeywordImage(nameNode) : "";

    // Visibility modifier
    let visibility: Visibility = "PUBLIC";
    if (children.PRIVATE) visibility = "PRIVATE";
    else if (children.PROTECTED) visibility = "PROTECTED";
    else if (children.INTERNAL) visibility = "INTERNAL";

    // Modifiers
    const isAbstract = !!children.ABSTRACT;
    const isFinal = !!children.FINAL;
    const isOverride = !!children.OVERRIDE;

    // Optional return type
    let returnType: TypeReference | undefined;
    const dataTypeNode = getFirstNode(children.dataType);
    if (dataTypeNode) {
      returnType = this.buildTypeReference(dataTypeNode);
    }

    // VAR blocks (uses methodVarBlock which supports VAR_INST)
    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.methodVarBlock)) {
      varBlocks.push(this.buildMethodVarBlock(varBlockNode));
    }

    // Method body
    const body: Statement[] = [];
    const stmtListNode = getFirstNode(children.statementList);
    if (stmtListNode) {
      const stmtListChildren = stmtListNode.children as CstChildren;
      for (const stmtNode of getAllNodes(stmtListChildren.statement)) {
        const stmt = this.buildStatement(stmtNode);
        if (stmt) body.push(...(Array.isArray(stmt) ? stmt : [stmt]));
      }
    }

    return {
      kind: "MethodDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      visibility,
      isAbstract,
      isFinal,
      isOverride,
      varBlocks,
      body,
      ...(returnType !== undefined ? { returnType } : {}),
    };
  }

  /**
   * Build a VarBlock from a methodVarBlock CST node (supports VAR_INST).
   */
  buildMethodVarBlock(node: CstNode): VarBlock {
    const children = node.children as CstChildren;

    let blockType: VarBlockType = "VAR";
    if (children.VAR_INPUT) blockType = "VAR_INPUT";
    else if (children.VAR_OUTPUT) blockType = "VAR_OUTPUT";
    else if (children.VAR_IN_OUT) blockType = "VAR_IN_OUT";
    else if (children.VAR_TEMP) blockType = "VAR_TEMP";
    else if (children.VAR_INST) blockType = "VAR_INST";

    const isConstant = !!children.CONSTANT;
    // PERSISTENT is RETAIN here — see the note on `VarBlock.isRetain`.
    const isRetain = !!children.RETAIN || !!children.PERSISTENT;
    const isNonRetain = !!children.NON_RETAIN;

    const declarations: VarDeclaration[] = [];
    for (const declNode of getAllNodes(children.varDeclaration)) {
      declarations.push(this.buildVarDeclaration(declNode));
    }

    return {
      kind: "VarBlock",
      sourceSpan: nodeToSourceSpan(node),
      blockType,
      isConstant,
      isRetain,
      isNonRetain,
      declarations,
    };
  }

  /**
   * Build a PropertyDeclaration from a propertyDeclaration CST node.
   */
  buildPropertyDeclaration(node: CstNode): PropertyDeclaration {
    const children = node.children as CstChildren;
    const nameNode = getFirstNode(children.identifierOrKeyword);
    const name = nameNode ? getIdentifierOrKeywordImage(nameNode) : "";

    // Visibility modifier
    let visibility: Visibility = "PUBLIC";
    if (children.PRIVATE) visibility = "PRIVATE";
    else if (children.PROTECTED) visibility = "PROTECTED";
    else if (children.INTERNAL) visibility = "INTERNAL";

    // Property type
    const dataTypeNode = getFirstNode(children.dataType);
    const type: TypeReference = dataTypeNode
      ? this.buildTypeReference(dataTypeNode)
      : {
          kind: "TypeReference",
          sourceSpan: nodeToSourceSpan(node),
          name: "INT",
          isReference: false,
          referenceKind: "none",
        };

    // GET block
    let getter: Statement[] | undefined;
    const getterNode = getFirstNode(children.propertyGetter);
    if (getterNode) {
      const getterChildren = getterNode.children as CstChildren;
      const getterStmtList = getFirstNode(getterChildren.statementList);
      getter = this.extractStatementsFromList(getterStmtList);
    }

    // SET block
    let setter: Statement[] | undefined;
    const setterNode = getFirstNode(children.propertySetter);
    if (setterNode) {
      const setterChildren = setterNode.children as CstChildren;
      const setterStmtList = getFirstNode(setterChildren.statementList);
      setter = this.extractStatementsFromList(setterStmtList);
    }

    return {
      kind: "PropertyDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      type,
      visibility,
      ...(getter !== undefined ? { getter } : {}),
      ...(setter !== undefined ? { setter } : {}),
    };
  }

  /**
   * Build TypeDeclarations from a TYPE...END_TYPE block CST node.
   * A single TYPE block can contain multiple type declarations.
   */
  buildTypeDeclarationBlock(node: CstNode): TypeDeclaration[] {
    const children = node.children as CstChildren;
    const types: TypeDeclaration[] = [];

    for (const singleTypeNode of getAllNodes(children.singleTypeDeclaration)) {
      types.push(this.buildSingleTypeDeclaration(singleTypeNode));
    }

    return types;
  }

  /**
   * Build a single TypeDeclaration from a singleTypeDeclaration CST node.
   */
  buildSingleTypeDeclaration(node: CstNode): TypeDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.Identifier)[0];
    const name = nameToken?.image ?? "";

    const definition = this.buildTypeDefinition(node);

    // Default value carried by the type itself (IEC 61131-3 Annex B.1.3.3
    // `initialized_*_type_declaration`). Simple enums keep their `:= MEMBER`
    // default inside the simpleEnumType rule, so look there too.
    const defaultValue =
      this.buildInitializerExpression(
        getFirstNode(children.initializerExpression),
      ) ?? this.buildSimpleEnumDefault(getFirstNode(children.simpleEnumType));

    return {
      kind: "TypeDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      definition,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
  }

  /**
   * Extract the `:= MEMBER` default of a simple enum type, if any.
   * `TYPE Light : (RED, GREEN) := GREEN; END_TYPE`
   */
  private buildSimpleEnumDefault(
    simpleEnumNode: CstNode | undefined,
  ): Expression | undefined {
    if (!simpleEnumNode) return undefined;
    const children = simpleEnumNode.children as CstChildren;
    if (!children.Assign) return undefined;
    // The enum members are Identifier tokens too; the default is the last one,
    // the only Identifier that follows the Assign token.
    const assign = getFirstToken(children.Assign);
    const idents = getAllTokens(children.Identifier);
    const defaultToken = assign
      ? idents.find((t) => t.startOffset > assign.startOffset)
      : undefined;
    if (!defaultToken) return undefined;
    return {
      kind: "VariableExpression",
      sourceSpan: tokenToSourceSpan(defaultToken),
      name: defaultToken.image,
      subscripts: [],
      fieldAccess: [],
      isDereference: false,
    };
  }

  /**
   * Build a TypeDefinition from a singleTypeDeclaration CST node.
   * Handles struct, enum (simple or typed), array, subrange, and alias types.
   */
  buildTypeDefinition(node: CstNode): TypeDefinition {
    const children = node.children as CstChildren;

    // Check for struct type
    const structNode = getFirstNode(children.structType);
    if (structNode) {
      return this.buildStructDefinition(structNode);
    }

    // Check for simple enum type: (RED, YELLOW, GREEN)
    const simpleEnumNode = getFirstNode(children.simpleEnumType);
    if (simpleEnumNode) {
      return this.buildSimpleEnumDefinition(simpleEnumNode);
    }

    // Check for array type (may include POINTER TO prefix from singleTypeDeclaration)
    const arrayNode = getFirstNode(children.arrayType);
    if (arrayNode) {
      // If POINTER TO prefix present, represent as TypeReference with arrayDimensions
      const pointerToken = getFirstToken(children.POINTER);
      if (pointerToken) {
        const pointerType = this.buildPointerToArrayTypeReference(arrayNode);
        pointerType.sourceSpan = spanStartingAt(
          pointerToken,
          pointerType.sourceSpan,
        );
        return pointerType;
      }
      return this.buildArrayDefinition(arrayNode);
    }

    // Check for typed enum, subrange, or alias
    const typedEnumOrSubrangeNode = getFirstNode(
      children.typedEnumOrSubrangeOrAlias,
    );
    if (typedEnumOrSubrangeNode) {
      return this.buildTypedEnumOrSubrangeOrAlias(typedEnumOrSubrangeNode);
    }

    // Fallback to a simple type reference
    return {
      kind: "TypeReference",
      sourceSpan: nodeToSourceSpan(node),
      name: "INT",
      isReference: false,
      referenceKind: "none",
    };
  }

  /**
   * Build a StructDefinition from a structType CST node.
   */
  buildStructDefinition(node: CstNode): StructDefinition {
    const children = node.children as CstChildren;
    const fields: VarDeclaration[] = [];

    for (const varDeclNode of getAllNodes(children.varDeclaration)) {
      fields.push(this.buildVarDeclaration(varDeclNode));
    }

    return {
      kind: "StructDefinition",
      sourceSpan: nodeToSourceSpan(node),
      fields,
    };
  }

  /**
   * Build an EnumDefinition from a simpleEnumType CST node.
   * Handles: (RED, YELLOW, GREEN) or (A := 0, B := 1)
   */
  buildSimpleEnumDefinition(node: CstNode): EnumDefinition {
    const children = node.children as CstChildren;
    const members: EnumMember[] = [];

    for (const memberNode of getAllNodes(children.enumMember)) {
      members.push(this.buildEnumMember(memberNode));
    }

    // Check for default value: := DefaultValue
    let defaultValue: string | undefined;
    const identifiers = getAllTokens(children.Identifier);
    if (identifiers.length > 0) {
      defaultValue = identifiers[0]?.image;
    }

    return {
      kind: "EnumDefinition",
      sourceSpan: nodeToSourceSpan(node),
      members,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
  }

  /**
   * Build an EnumMember from an enumMember CST node.
   */
  buildEnumMember(node: CstNode): EnumMember {
    const children = node.children as CstChildren;
    const nameNode = getFirstNode(children.identifierOrKeyword);
    const name = nameNode ? getIdentifierOrKeywordImage(nameNode) : "";

    // Check for explicit value: := expression
    let value: Expression | undefined;
    const exprNode = getFirstNode(children.expression);
    if (exprNode) {
      const expr = this.buildExpression(exprNode);
      if (expr) {
        value = expr;
      }
    }

    return {
      kind: "EnumMember",
      sourceSpan: nodeToSourceSpan(node),
      name,
      ...(value !== undefined ? { value } : {}),
    };
  }

  /**
   * Build an ArrayDefinition from an arrayType CST node.
   */
  buildArrayDefinition(node: CstNode): ArrayDefinition {
    const children = node.children as CstChildren;
    const dimensions: ArrayDimension[] = [];

    for (const dimNode of getAllNodes(children.arrayDimension)) {
      dimensions.push(this.buildArrayDimension(dimNode));
    }

    // Get element type from dataType
    const dataTypeNode = getFirstNode(children.dataType);
    const elementType: TypeReference = dataTypeNode
      ? this.buildTypeReference(dataTypeNode)
      : {
          kind: "TypeReference",
          sourceSpan: nodeToSourceSpan(node),
          name: "INT",
          isReference: false,
          referenceKind: "none",
        };

    return {
      kind: "ArrayDefinition",
      sourceSpan: nodeToSourceSpan(node),
      dimensions,
      elementType,
    };
  }

  /**
   * Build a TypeReference for POINTER TO ARRAY[...] OF T in TYPE declarations.
   * Represents the pointer-to-array as a TypeReference with arrayDimensions,
   * matching the representation used by varDeclaration for inline array types.
   */
  buildPointerToArrayTypeReference(arrayNode: CstNode): TypeReference {
    const arrayChildren = arrayNode.children as CstChildren;

    // Get element type from nested dataType
    const elementTypeNode = getFirstNode(arrayChildren.dataType);
    let elementTypeName = "INT";
    if (elementTypeNode) {
      elementTypeName = dataTypeName(elementTypeNode) ?? elementTypeName;
    }

    // Extract integer bounds from dimensions
    const dimNodes = getAllNodes(arrayChildren.arrayDimension);
    const arrayDimensions: Array<{ start: number; end: number }> = [];
    for (const dimNode of dimNodes) {
      const dimChildren = dimNode.children as CstChildren;
      const exprNodes = getAllNodes(dimChildren.expression);
      if (exprNodes.length >= 2) {
        const startVal = this.extractIntegerFromExpression(exprNodes[0]!);
        const endVal = this.extractIntegerFromExpression(exprNodes[1]!);
        if (startVal !== undefined && endVal !== undefined) {
          arrayDimensions.push({ start: startVal, end: endVal });
        }
      }
    }

    const result: TypeReference = {
      kind: "TypeReference",
      sourceSpan: nodeToSourceSpan(arrayNode),
      name: elementTypeName,
      isReference: true,
      referenceKind: "pointer_to",
    };
    if (arrayDimensions.length > 0) {
      result.arrayDimensions = arrayDimensions;
      result.elementTypeName = elementTypeName;
      const elementChain = this.elementReferenceChain(elementTypeNode);
      if (elementChain) result.elementReferenceChain = elementChain;
    }
    return result;
  }

  /**
   * Build an ArrayDimension from an arrayDimension CST node.
   */
  buildArrayDimension(node: CstNode): ArrayDimension {
    const children = node.children as CstChildren;

    // Check for variable-length dimension: ARRAY[*]
    const starTokens = getAllTokens(children.Star);
    if (starTokens.length > 0) {
      return {
        kind: "ArrayDimension",
        sourceSpan: nodeToSourceSpan(node),
        isVariableLength: true,
      };
    }

    // Fixed bounds: start..end
    const expressions = getAllNodes(children.expression);
    const startExpr = expressions[0]
      ? this.buildExpression(expressions[0])
      : undefined;
    const endExpr = expressions[1]
      ? this.buildExpression(expressions[1])
      : undefined;

    return {
      kind: "ArrayDimension",
      sourceSpan: nodeToSourceSpan(node),
      isVariableLength: false,
      start: startExpr ?? this.createDummyLiteral(node),
      end: endExpr ?? this.createDummyLiteral(node),
    };
  }

  /**
   * Build a TypeDefinition from a typedEnumOrSubrangeOrAlias CST node.
   * Handles:
   * - Typed enum: INT (IDLE := 0, RUNNING := 1)
   * - Subrange: INT(0..100)
   * - Alias: INT
   */
  buildTypedEnumOrSubrangeOrAlias(node: CstNode): TypeDefinition {
    const children = node.children as CstChildren;

    // Get the base type
    const dataTypeNode = getFirstNode(children.dataType);
    const baseType: TypeReference = dataTypeNode
      ? this.buildTypeReference(dataTypeNode)
      : {
          kind: "TypeReference",
          sourceSpan: nodeToSourceSpan(node),
          name: "INT",
          isReference: false,
          referenceKind: "none",
        };

    // Check for subrange bounds
    const subrangeBoundsNode = getFirstNode(children.subrangeBounds);
    if (subrangeBoundsNode) {
      // The definition is `INT (0..100)`, base type included, not only the
      // bounds the helper builds from.
      const subrange = this.buildSubrangeDefinition(
        subrangeBoundsNode,
        baseType,
      );
      subrange.sourceSpan = nodeToSourceSpan(node);
      return subrange;
    }

    // Check for typed enum members
    const enumMemberNodes = getAllNodes(children.enumMember);
    if (enumMemberNodes.length > 0) {
      const members: EnumMember[] = [];
      for (const memberNode of enumMemberNodes) {
        members.push(this.buildEnumMember(memberNode));
      }

      return {
        kind: "EnumDefinition",
        sourceSpan: nodeToSourceSpan(node),
        baseType,
        members,
      };
    }

    // Simple alias - just return the type reference
    return baseType;
  }

  /**
   * Build a SubrangeDefinition from a subrangeBounds CST node.
   */
  buildSubrangeDefinition(
    node: CstNode,
    baseType: TypeReference,
  ): SubrangeDefinition {
    const children = node.children as CstChildren;
    const expressions = getAllNodes(children.expression);

    const lowerExpr = expressions[0]
      ? this.buildExpression(expressions[0])
      : undefined;
    const upperExpr = expressions[1]
      ? this.buildExpression(expressions[1])
      : undefined;

    const lowerBound = lowerExpr ?? this.createDummyLiteral(node);
    const upperBound = upperExpr ?? this.createDummyLiteral(node);

    return {
      kind: "SubrangeDefinition",
      sourceSpan: nodeToSourceSpan(node),
      baseType,
      lowerBound,
      upperBound,
    };
  }

  /**
   * Build a ConfigurationDeclaration from a CST node.
   */
  buildConfigurationDeclaration(node: CstNode): ConfigurationDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.Identifier)[0];
    const name = nameToken?.image ?? "";

    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.varBlock)) {
      varBlocks.push(this.buildVarBlock(varBlockNode));
    }

    const resources: ResourceDeclaration[] = [];
    for (const resourceNode of getAllNodes(children.resourceDeclaration)) {
      resources.push(this.buildResourceDeclaration(resourceNode));
    }

    return {
      kind: "ConfigurationDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      varBlocks,
      resources,
    };
  }

  /**
   * Build a ResourceDeclaration from a CST node.
   */
  buildResourceDeclaration(node: CstNode): ResourceDeclaration {
    const children = node.children as CstChildren;
    const identifiers = getAllTokens(children.Identifier);
    const name = identifiers[0]?.image ?? "";
    const onType = identifiers[1]?.image ?? "PLC";

    const tasks: TaskDeclaration[] = [];
    for (const taskNode of getAllNodes(children.taskDeclaration)) {
      tasks.push(this.buildTaskDeclaration(taskNode));
    }

    const programInstances: ProgramInstance[] = [];
    for (const instanceNode of getAllNodes(children.programInstance)) {
      programInstances.push(this.buildProgramInstance(instanceNode));
    }

    return {
      kind: "ResourceDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      onType,
      tasks,
      programInstances,
    };
  }

  /**
   * Build a TaskDeclaration from a CST node.
   */
  buildTaskDeclaration(node: CstNode): TaskDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.Identifier)[0];
    const name = nameToken?.image ?? "";

    // Parse task properties (INTERVAL, PRIORITY, etc.)
    const properties = new Map<string, Expression>();
    const propIdentifiers = getAllTokens(children.Identifier);
    const expressions = getAllNodes(children.expression);

    // Skip the first identifier (task name), then pair remaining identifiers with expressions
    for (
      let i = 1;
      i < propIdentifiers.length && i - 1 < expressions.length;
      i++
    ) {
      const propToken = propIdentifiers[i];
      const exprNode = expressions[i - 1];
      if (propToken && exprNode) {
        const propName = propToken.image;
        const expr = this.buildExpression(exprNode);
        if (expr) {
          properties.set(propName, expr);
        }
      }
    }

    return {
      kind: "TaskDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      properties,
    };
  }

  /**
   * Build a ProgramInstance from a CST node.
   */
  buildProgramInstance(node: CstNode): ProgramInstance {
    const children = node.children as CstChildren;
    const identifiers = getAllTokens(children.Identifier);

    // PROGRAM instanceName WITH taskName : programType
    // or PROGRAM instanceName : programType (no task)
    const instanceName = identifiers[0]?.image ?? "";
    let taskName: string | undefined;
    let programType: string;

    if (identifiers.length >= 3) {
      // Has WITH clause
      taskName = identifiers[1]?.image;
      programType = identifiers[2]?.image ?? "";
    } else {
      // No WITH clause
      programType = identifiers[1]?.image ?? "";
    }

    // Use conditional spreading for optional taskName to comply with exactOptionalPropertyTypes
    return {
      kind: "ProgramInstance",
      sourceSpan: nodeToSourceSpan(node),
      instanceName,
      programType,
      ...(taskName !== undefined ? { taskName } : {}),
    };
  }

  /**
   * Build a VarBlock from a CST node.
   */
  buildVarBlock(node: CstNode): VarBlock {
    const children = node.children as CstChildren;

    // Determine block type from keywords
    let blockType: VarBlockType = "VAR";
    if (children.VAR_INPUT) blockType = "VAR_INPUT";
    else if (children.VAR_OUTPUT) blockType = "VAR_OUTPUT";
    else if (children.VAR_IN_OUT) blockType = "VAR_IN_OUT";
    else if (children.VAR_EXTERNAL) blockType = "VAR_EXTERNAL";
    else if (children.VAR_GLOBAL) blockType = "VAR_GLOBAL";
    else if (children.VAR_TEMP) blockType = "VAR_TEMP";

    const isConstant = !!children.CONSTANT;
    // PERSISTENT is RETAIN here — see the note on `VarBlock.isRetain`.
    const isRetain = !!children.RETAIN || !!children.PERSISTENT;
    const isNonRetain = !!children.NON_RETAIN;

    const declarations: VarDeclaration[] = [];
    for (const declNode of getAllNodes(children.varDeclaration)) {
      declarations.push(this.buildVarDeclaration(declNode));
    }

    return {
      kind: "VarBlock",
      sourceSpan: nodeToSourceSpan(node),
      blockType,
      isConstant,
      isRetain,
      isNonRetain,
      declarations,
    };
  }

  /**
   * Build the expression behind an `initializerExpression` CST node.
   *
   * A single value is used as-is; the bracket-less comma-separated form
   * (`arr : ARRAY[0..3] OF INT := 0, 31, 59, 90;`) collapses into an
   * ArrayLiteralExpression, as does a lone repetition group (`:= 4(0)`).
   * Structure initializers need no special handling here — they are ordinary
   * primary expressions.
   *
   * Returns undefined when there is no initialiser.
   */
  private buildInitializerExpression(
    initExprNode: CstNode | undefined,
  ): Expression | undefined {
    if (!initExprNode) return undefined;
    const initChildren = initExprNode.children as CstChildren;
    const entryNodes = getAllNodes(initChildren.arrayInitialElements);
    const elements = this.buildArrayInitialElements(entryNodes);
    // A single plain value is the variable's initialiser, not a one-element
    // array. A repetition group always means an array, even on its own.
    if (
      elements.length === 1 &&
      entryNodes.length === 1 &&
      !isRepetitionGroup(entryNodes[0]!)
    ) {
      return elements[0];
    }
    if (elements.length === 0) return undefined;
    return {
      kind: "ArrayLiteralExpression",
      sourceSpan: nodeToSourceSpan(initExprNode),
      elements,
    };
  }

  /**
   * Expand a list of `arrayInitialElements` CST nodes into the element values
   * they stand for.
   *
   * A repetition group `count(value)` (IEC 61131-3 Annex B.1.4.3) contributes
   * `count` copies of the value. Expanding here keeps every consumer —
   * semantic analysis, the project model, codegen — working on a plain list of
   * element expressions, so the repetition form needs no support of its own
   * downstream.
   */
  private buildArrayInitialElements(entryNodes: CstNode[]): Expression[] {
    const elements: Expression[] = [];
    for (const entry of entryNodes) {
      const entryChildren = entry.children as CstChildren;
      const valueNode = getFirstNode(entryChildren.expression);
      if (!valueNode) continue;
      const value = this.buildExpression(valueNode);
      if (!value) continue;

      const countToken = getFirstToken(entryChildren.IntegerLiteral);
      if (!countToken) {
        elements.push(value);
        continue;
      }
      const count = parseIECInteger(countToken.image);
      if (!Number.isFinite(count) || count < 0) continue;
      if (count > MAX_ARRAY_REPETITION) {
        // Expansion is linear in the count, so a runaway count would exhaust
        // memory. Fail loudly rather than silently dropping the tail — the
        // compile driver turns this into a reported error.
        throw new Error(
          `Array repetition count ${count} exceeds the supported maximum of ${MAX_ARRAY_REPETITION}`,
        );
      }
      for (let i = 0; i < count; i++) {
        // Each repeat gets its own node: consumers may annotate elements
        // (resolvedType, and codegen's per-element lowering), and sharing one
        // object across positions would make those annotations collide.
        elements.push(i === 0 ? value : this.buildExpression(valueNode)!);
      }
    }
    return elements;
  }

  /**
   * Build a VarDeclaration from a CST node.
   */
  buildVarDeclaration(node: CstNode): VarDeclaration {
    const children = node.children as CstChildren;
    // Variable names come from identifierOrKeyword subrule nodes (allows SET, ON, etc. as names)
    const names = getAllIdentifierOrKeywordImages(children.identifierOrKeyword);
    const nameSpans = getAllIdentifierOrKeywordSpans(
      children.identifierOrKeyword,
    );

    // Check for POINTER TO prefix at varDeclaration level (handles POINTER TO ARRAY[...] OF T)
    const hasPointerTo = !!children.POINTER;

    // Check for inline array type first (ARRAY[...] OF type)
    const arrayTypeNode = getFirstNode(children.arrayType);
    const inlineEnumNode = getFirstNode(children.inlineEnumType);
    let type: TypeReference;
    if (arrayTypeNode) {
      type = this.buildInlineArrayTypeReference(arrayTypeNode);
    } else if (inlineEnumNode) {
      type = this.buildInlineEnumTypeReference(inlineEnumNode);
    } else {
      // Get type reference from the dataType subrule
      const dataTypeNode = getFirstNode(children.dataType);
      if (dataTypeNode) {
        type = this.buildTypeReference(dataTypeNode);
      } else {
        // Fallback: default to INT if no type found
        type = {
          kind: "TypeReference",
          sourceSpan: nodeToSourceSpan(node),
          name: "INT",
          isReference: false,
          referenceKind: "none",
        };
      }
      const boundsNode = getFirstNode(children.subrangeBounds);
      const closeParen = getAllTokens(children.RParen).at(-1);
      if (boundsNode && closeParen) {
        type = this.buildInlineSubrangeTypeReference(
          type,
          boundsNode,
          closeParen,
        );
      }
    }

    // This POINTER TO is the outermost level, wrapping any the type rule read.
    // The span starts at POINTER so it covers the type as written.
    const pointerToken = getFirstToken(children.POINTER);
    if (hasPointerTo && pointerToken) {
      if (type.referenceKind !== "none") {
        type.referenceChain = [
          "pointer_to",
          ...(type.referenceChain ?? [type.referenceKind]),
        ];
      }
      type.referenceKind = "pointer_to";
      type.isReference = true;
      type.sourceSpan = spanStartingAt(pointerToken, type.sourceSpan);
    }

    // Get initial value if present (from initializerExpression rule)
    const initialValue = this.buildInitializerExpression(
      getFirstNode(children.initializerExpression),
    );

    // Get address if present (AT %IX0.0, or AT Motor_Start for an editor alias)
    let address: string | undefined;
    let addressKind: "direct" | "alias" | undefined;
    let addressSpan: SourceSpan | undefined;
    const atToken = getFirstToken(children.AT);
    if (atToken) {
      const directAddrToken = getFirstToken(children.DirectAddress);
      if (directAddrToken) {
        address = directAddrToken.image;
        addressKind = "direct";
        addressSpan = tokenToSourceSpan(directAddrToken);
      } else {
        // The alias form. `children.Identifier` also holds the declaration's
        // own name(s) when they were lexed as plain identifiers, so take the
        // LAST one: the names are consumed before the AT clause, so the alias
        // is always the most recent identifier in this rule.
        const identifierTokens = children.Identifier;
        if (Array.isArray(identifierTokens) && identifierTokens.length > 0) {
          const aliasToken = identifierTokens[identifierTokens.length - 1];
          if (aliasToken && "image" in aliasToken) {
            address = aliasToken.image;
            addressKind = "alias";
            addressSpan = tokenToSourceSpan(aliasToken);
          }
        }
      }
    }

    // Use conditional spreading for optional properties to comply with exactOptionalPropertyTypes
    return {
      kind: "VarDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      names,
      type,
      ...(initialValue !== undefined ? { initialValue } : {}),
      ...(address !== undefined ? { address } : {}),
      ...(addressKind !== undefined ? { addressKind } : {}),
      ...(addressSpan !== undefined ? { addressSpan } : {}),
      ...(nameSpans.length > 0 ? { nameSpans } : {}),
    };
  }

  /**
   * `(Idle, Running := 5)` written as a declaration's type. `name` is a
   * placeholder until `lowerInlineTypes` declares the enumeration and names it.
   */
  private buildInlineEnumTypeReference(node: CstNode): TypeReference {
    const children = node.children as CstChildren;
    const sourceSpan = nodeToSourceSpan(node);
    return {
      kind: "TypeReference",
      sourceSpan,
      name: INLINE_ENUM_PLACEHOLDER,
      isReference: false,
      referenceKind: "none",
      inlineDefinition: {
        kind: "EnumDefinition",
        sourceSpan,
        members: getAllNodes(children.enumMember).map((m) =>
          this.buildEnumMember(m),
        ),
      },
    };
  }

  /**
   * `INT(0..100)` written as a declaration's type. The reference keeps the
   * base type's name until `lowerInlineTypes` declares the subrange, and its
   * span covers the base type and the bounds.
   */
  private buildInlineSubrangeTypeReference(
    baseType: TypeReference,
    boundsNode: CstNode,
    closeParen: IToken,
  ): TypeReference {
    const sourceSpan: SourceSpan = {
      ...baseType.sourceSpan,
      endLine: closeParen.endLine ?? baseType.sourceSpan.endLine,
      endCol: closeParen.endColumn ?? baseType.sourceSpan.endCol,
    };
    const subrange = this.buildSubrangeDefinition(boundsNode, { ...baseType });
    subrange.sourceSpan = sourceSpan;
    return { ...baseType, sourceSpan, inlineDefinition: subrange };
  }

  /**
   * Build a TypeReference from a CST node.
   */
  buildTypeReference(node: CstNode): TypeReference {
    const children = node.children as CstChildren;

    const name = dataTypeName(node) ?? "INT";

    // The prefixes in source order: CST children are grouped by token type,
    // so their relative order comes from the offsets.
    const prefixKinds: Array<[number, ReferenceKind]> = [
      ...getAllTokens(children.REF_TO).map((t): [number, ReferenceKind] => [
        t.startOffset,
        "ref_to",
      ]),
      ...getAllTokens(children.REFERENCE_TO).map(
        (t): [number, ReferenceKind] => [t.startOffset, "reference_to"],
      ),
      ...getAllTokens(children.POINTER).map((t): [number, ReferenceKind] => [
        t.startOffset,
        "pointer_to",
      ]),
    ];
    prefixKinds.sort((a, b) => a[0] - b[0]);
    const chain = prefixKinds.map(([, kind]) => kind);
    const referenceKind: ReferenceKind = chain[0] ?? "none";
    const isReference = referenceKind !== "none";

    // Extract optional parameterized length: STRING(n) / WSTRING(n) / STRING(CONSTANT)
    let maxLength: number | string | undefined;
    const lengthToken = getFirstToken(children.IntegerLiteral);
    if (lengthToken) {
      maxLength = parseInt(lengthToken.image, 10);
    } else {
      const lengthName = getFirstToken(children.Identifier);
      if (lengthName) maxLength = lengthName.image;
    }

    const result: TypeReference = {
      kind: "TypeReference",
      sourceSpan: nodeToSourceSpan(node),
      name,
      isReference,
      referenceKind,
    };
    if (chain.length > 1) {
      result.referenceChain = chain;
    }
    if (maxLength !== undefined) {
      result.maxLength = maxLength;
    }
    return result;
  }

  /**
   * Build a TypeReference for an inline ARRAY type.
   * For VLA: ARRAY[*] OF INT → name "__VLA_1D_INT"
   * For fixed: ARRAY[1..10] OF INT → name "__INLINE_ARRAY_INT"
   */
  private buildInlineArrayTypeReference(arrayTypeNode: CstNode): TypeReference {
    const arrayChildren = arrayTypeNode.children as CstChildren;

    // Get dimensions to check for variable-length
    const dimNodes = getAllNodes(arrayChildren.arrayDimension);
    const ndims = dimNodes.length;
    let isVLA = false;
    for (const dimNode of dimNodes) {
      const dimChildren = dimNode.children as CstChildren;
      if (getAllTokens(dimChildren.Star).length > 0) {
        isVLA = true;
      }
    }

    // Get element type from nested dataType
    const elementTypeNode = getFirstNode(arrayChildren.dataType);
    let elementTypeName = "INT";
    if (elementTypeNode) {
      elementTypeName = dataTypeName(elementTypeNode) ?? elementTypeName;
    }

    // Create synthetic name based on whether it's VLA or fixed
    const dimSuffix = ndims > 1 ? `${ndims}D` : "1D";
    const name = isVLA
      ? `__VLA_${dimSuffix}_${elementTypeName}`
      : `__INLINE_ARRAY_${elementTypeName}`;

    // For fixed arrays, extract integer bounds from dimension expressions
    let arrayDimensions: Array<{ start: number; end: number }> | undefined;
    if (!isVLA) {
      arrayDimensions = [];
      for (const dimNode of dimNodes) {
        const dimChildren = dimNode.children as CstChildren;
        const exprNodes = getAllNodes(dimChildren.expression);
        if (exprNodes.length >= 2) {
          const startVal = this.extractIntegerFromExpression(exprNodes[0]!);
          const endVal = this.extractIntegerFromExpression(exprNodes[1]!);
          if (startVal !== undefined && endVal !== undefined) {
            arrayDimensions.push({ start: startVal, end: endVal });
          }
        }
      }
      if (arrayDimensions.length === 0) {
        arrayDimensions = undefined;
      }
    }

    const result: TypeReference = {
      kind: "TypeReference",
      // The ARRAY type's own span, not the declaration's. It used to take the
      // parent, so `a : ARRAY [0..3] OF INT;` reported a type spanning the
      // whole line — a caller slicing the source by this span got back the
      // declaration instead of the type. Every other TypeReference spans just
      // the type, so this was also inconsistent with itself.
      sourceSpan: nodeToSourceSpan(arrayTypeNode),
      name,
      isReference: false,
      referenceKind: "none",
    };
    if (arrayDimensions) {
      result.arrayDimensions = arrayDimensions;
      result.elementTypeName = elementTypeName;
      const elementLength = elementTypeNode
        ? this.buildTypeReference(elementTypeNode).maxLength
        : undefined;
      if (elementLength !== undefined) result.elementMaxLength = elementLength;
    }
    // Also on an ARRAY[*], whose element type is otherwise only in its name.
    const elementChain = this.elementReferenceChain(elementTypeNode);
    if (elementChain) result.elementReferenceChain = elementChain;
    return result;
  }

  /**
   * The reference levels of an array's element type (`POINTER TO INT` in
   * `ARRAY[0..3] OF POINTER TO INT`), or undefined for a plain element.
   */
  private elementReferenceChain(
    elementTypeNode: CstNode | undefined,
  ): ReferenceKind[] | undefined {
    if (!elementTypeNode) return undefined;
    const element = this.buildTypeReference(elementTypeNode);
    if (element.referenceKind === "none") return undefined;
    return element.referenceChain ?? [element.referenceKind];
  }

  /**
   * Build a Statement from a CST node.
   */
  buildStatement(node: CstNode): Statement | Statement[] | undefined {
    const children = node.children as CstChildren;

    // Check for different statement types
    if (children.refAssignStatement) {
      return this.buildRefAssignStatement(
        getFirstNode(children.refAssignStatement)!,
      );
    }
    if (children.assignmentStatement) {
      // A chained assignment desugars into multiple statements; a plain one
      // returns a single node so existing single-statement callers still work.
      const stmts = this.buildAssignmentStatement(
        getFirstNode(children.assignmentStatement)!,
      );
      return stmts.length === 1 ? stmts[0] : stmts;
    }
    if (children.ifStatement) {
      return this.buildIfStatement(getFirstNode(children.ifStatement)!);
    }
    if (children.forStatement) {
      return this.buildForStatement(getFirstNode(children.forStatement)!);
    }
    if (children.whileStatement) {
      return this.buildWhileStatement(getFirstNode(children.whileStatement)!);
    }
    if (children.repeatStatement) {
      return this.buildRepeatStatement(getFirstNode(children.repeatStatement)!);
    }
    if (children.caseStatement) {
      return this.buildCaseStatement(getFirstNode(children.caseStatement)!);
    }
    if (children.continueStatement) {
      return {
        kind: "ContinueStatement",
        sourceSpan: nodeToSourceSpan(getFirstNode(children.continueStatement)!),
      } satisfies ContinueStatement;
    }
    if (children.exitStatement) {
      return this.buildExitStatement(getFirstNode(children.exitStatement)!);
    }
    if (children.returnStatement) {
      return this.buildReturnStatement(getFirstNode(children.returnStatement)!);
    }
    if (children.externalCodePragma) {
      return this.buildExternalCodePragma(
        getFirstNode(children.externalCodePragma)!,
      );
    }
    if (children.deleteStatement) {
      return this.buildDeleteStatement(getFirstNode(children.deleteStatement)!);
    }
    if (children.functionCallStatement) {
      return this.buildFunctionCallStatement(
        getFirstNode(children.functionCallStatement)!,
      );
    }
    if (children.instanceCallStatement) {
      return this.buildInstanceCallStatement(
        getFirstNode(children.instanceCallStatement)!,
      );
    }
    if (children.memberMethodCallStatement) {
      const stmtNode = getFirstNode(children.memberMethodCallStatement)!;
      const callNode = getFirstNode(
        (stmtNode.children as CstChildren).memberMethodCall,
      )!;
      return {
        kind: "FunctionCallStatement",
        sourceSpan: nodeToSourceSpan(stmtNode),
        call: this.buildMemberMethodCall(callNode),
      };
    }
    if (children.methodCallStatement) {
      return this.buildMethodCallStatement(
        getFirstNode(children.methodCallStatement)!,
      );
    }
    if (children.thisStatement) {
      return this.buildThisStatement(getFirstNode(children.thisStatement)!);
    }
    if (children.superCallStatement) {
      return this.buildSuperCallStatement(
        getFirstNode(children.superCallStatement)!,
      );
    }
    if (children.assertCall) {
      return this.buildAssertCall(getFirstNode(children.assertCall)!);
    }

    return undefined;
  }

  /**
   * Build a RefAssignStatement from a CST node.
   */
  buildRefAssignStatement(node: CstNode): RefAssignStatement {
    const children = node.children as CstChildren;
    const variableNodes = getAllNodes(children.variable);

    const target = variableNodes[0]
      ? this.buildVariableExpression(variableNodes[0])
      : this.createDummyVariable(node);
    const source = variableNodes[1]
      ? this.buildVariableExpression(variableNodes[1])
      : this.createDummyVariable(node);

    return {
      kind: "RefAssignStatement",
      sourceSpan: nodeToSourceSpan(node),
      target,
      source,
    };
  }

  /**
   * Build an AssignmentStatement from a CST node.
   */
  buildAssignmentStatement(node: CstNode): AssignmentStatement[] {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const value =
      (exprNode ? this.buildExpression(exprNode) : undefined) ??
      this.createDummyLiteral(node);

    // Targets in source order: the leading `variable`, then each chained
    // `assignTargetTail`'s `variable` (CODESYS `a := b := expr;`).
    const firstVar = getFirstNode(children.variable);
    const targetNodes: (CstNode | undefined)[] = [firstVar];
    for (const tail of getAllNodes(children.assignTargetTail)) {
      targetNodes.push(getFirstNode((tail.children as CstChildren).variable));
    }
    const buildTarget = (n: CstNode | undefined): Expression =>
      (n ? this.buildVariableExpression(n) : undefined) ??
      this.createDummyVariable(node);

    // Single (non-chained) assignment — the common case.
    if (targetNodes.length === 1) {
      return [
        {
          kind: "AssignmentStatement",
          sourceSpan: nodeToSourceSpan(node),
          target: buildTarget(targetNodes[0]),
          value,
        },
      ];
    }

    // Desugar `t0 := t1 := … := tn := expr;` into sequential assignments,
    // evaluated right-to-left so every target ends up holding `expr`'s value:
    //   tn := expr;  t(n-1) := tn;  …  t0 := t1;
    // (each later target is read fresh as the RHS of the next-left assignment).
    const out: AssignmentStatement[] = [];
    for (let i = targetNodes.length - 1; i >= 0; i--) {
      out.push({
        kind: "AssignmentStatement",
        sourceSpan: nodeToSourceSpan(node),
        target: buildTarget(targetNodes[i]),
        value:
          i === targetNodes.length - 1
            ? value
            : buildTarget(targetNodes[i + 1]),
      });
    }
    return out;
  }

  /**
   * Build an IfStatement from a CST node.
   */
  buildIfStatement(node: CstNode): IfStatement {
    const children = node.children as CstChildren;

    // expressions: [0] = IF condition, [1..] = ELSIF conditions
    const expressions = getAllNodes(children.expression);
    const condition = expressions[0]
      ? this.buildExpression(expressions[0])
      : this.createDummyLiteral(node);

    // statementLists: [0] = THEN body, [1..n] = ELSIF bodies, [n+1] = ELSE body (if present)
    const statementLists = getAllNodes(children.statementList);
    const thenStatements = this.extractStatementsFromList(statementLists[0]);

    // ELSIF clauses
    const elsifTokens = getAllTokens(children.ELSIF);
    const elsifClauses: ElsifClause[] = [];
    for (let i = 0; i < elsifTokens.length; i++) {
      const elsifCondition =
        (expressions[i + 1]
          ? this.buildExpression(expressions[i + 1]!)
          : undefined) ?? this.createDummyLiteral(node);
      const elsifStatements = this.extractStatementsFromList(
        statementLists[i + 1],
      );
      elsifClauses.push({
        kind: "ElsifClause",
        sourceSpan: tokenToSourceSpan(elsifTokens[i]!),
        condition: elsifCondition,
        statements: elsifStatements,
      });
    }

    // ELSE body (last statementList if ELSE token is present)
    const elseTokens = getAllTokens(children.ELSE);
    const elseStatements =
      elseTokens.length > 0
        ? this.extractStatementsFromList(statementLists[elsifTokens.length + 1])
        : [];

    return {
      kind: "IfStatement",
      sourceSpan: nodeToSourceSpan(node),
      condition: condition!,
      thenStatements,
      elsifClauses,
      elseStatements,
    };
  }

  /**
   * Build a ForStatement from a CST node.
   */
  buildForStatement(node: CstNode): ForStatement {
    const children = node.children as CstChildren;
    const identifiers = getAllTokens(children.Identifier);
    const controlVariable = identifiers[0]?.image ?? "i";

    const expressions = getAllNodes(children.expression);
    const startExpr = expressions[0]
      ? this.buildExpression(expressions[0])
      : undefined;
    const endExpr = expressions[1]
      ? this.buildExpression(expressions[1])
      : undefined;
    const stepExpr = expressions[2]
      ? this.buildExpression(expressions[2])
      : undefined;

    const stmtListNode = getFirstNode(children.statementList);
    const body = this.extractStatementsFromList(stmtListNode);

    // Use conditional spreading for optional step to comply with exactOptionalPropertyTypes
    return {
      kind: "ForStatement",
      sourceSpan: nodeToSourceSpan(node),
      controlVariable,
      start: startExpr ?? this.createDummyLiteral(node),
      end: endExpr ?? this.createDummyLiteral(node),
      body,
      ...(stepExpr !== undefined ? { step: stepExpr } : {}),
    };
  }

  /**
   * Build a WhileStatement from a CST node.
   */
  buildWhileStatement(node: CstNode): WhileStatement {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const condition = exprNode
      ? this.buildExpression(exprNode)
      : this.createDummyLiteral(node);

    const stmtListNode = getFirstNode(children.statementList);
    const body = this.extractStatementsFromList(stmtListNode);

    return {
      kind: "WhileStatement",
      sourceSpan: nodeToSourceSpan(node),
      condition: condition!,
      body,
    };
  }

  /**
   * Build a RepeatStatement from a CST node.
   */
  buildRepeatStatement(node: CstNode): RepeatStatement {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const condition = exprNode
      ? this.buildExpression(exprNode)
      : this.createDummyLiteral(node);

    const stmtListNode = getFirstNode(children.statementList);
    const body = this.extractStatementsFromList(stmtListNode);

    return {
      kind: "RepeatStatement",
      sourceSpan: nodeToSourceSpan(node),
      body,
      condition: condition!,
    };
  }

  /**
   * Build a CaseStatement from a CST node.
   */
  buildCaseStatement(node: CstNode): CaseStatement {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const selector = exprNode
      ? this.buildExpression(exprNode)
      : this.createDummyLiteral(node);

    // Case elements
    const cases: CaseElement[] = [];
    for (const caseNode of getAllNodes(children.caseElement)) {
      cases.push(this.buildCaseElement(caseNode));
    }

    // ELSE body
    const elseTokens = getAllTokens(children.ELSE);
    let elseStatements: Statement[] = [];
    if (elseTokens.length > 0) {
      const stmtListNode = getFirstNode(children.statementList);
      elseStatements = this.extractStatementsFromList(stmtListNode);
    }

    return {
      kind: "CaseStatement",
      sourceSpan: nodeToSourceSpan(node),
      selector: selector!,
      cases,
      elseStatements,
    };
  }

  /**
   * Build a CaseElement from a CST node.
   */
  buildCaseElement(node: CstNode): CaseElement {
    const children = node.children as CstChildren;

    // Labels
    const labels: CaseLabel[] = [];
    for (const labelNode of getAllNodes(children.caseLabel)) {
      labels.push(this.buildCaseLabel(labelNode));
    }

    // Statements (uses caseStatementList rule which has GATE to stop at case labels)
    const stmtListNode =
      getFirstNode(children.caseStatementList) ??
      getFirstNode(children.statementList);
    const statements = this.extractStatementsFromList(stmtListNode);

    return {
      kind: "CaseElement",
      sourceSpan: nodeToSourceSpan(node),
      labels,
      statements,
    };
  }

  /**
   * Build a CaseLabel from a CST node.
   */
  buildCaseLabel(node: CstNode): CaseLabel {
    const children = node.children as CstChildren;
    const expressions = getAllNodes(children.expression);
    const start = expressions[0]
      ? this.buildExpression(expressions[0])
      : this.createDummyLiteral(node);
    const end = expressions[1]
      ? this.buildExpression(expressions[1])
      : undefined;

    return {
      kind: "CaseLabel",
      sourceSpan: nodeToSourceSpan(node),
      start: start!,
      ...(end !== undefined ? { end } : {}),
    };
  }

  /**
   * Build an ExitStatement from a CST node.
   */
  buildExitStatement(node: CstNode): ExitStatement {
    return {
      kind: "ExitStatement",
      sourceSpan: nodeToSourceSpan(node),
    };
  }

  /**
   * Build a ReturnStatement from a CST node.
   */
  buildReturnStatement(node: CstNode): ReturnStatement {
    return {
      kind: "ReturnStatement",
      sourceSpan: nodeToSourceSpan(node),
    };
  }

  /**
   * Build an ExternalCodePragma from a CST node.
   * Extracts the raw C/C++ code from the {external ...} pragma.
   */
  buildExternalCodePragma(node: CstNode): ExternalCodePragma {
    const children = node.children as CstChildren;
    const token = getFirstToken(children.ExternalPragma);

    // Extract code content from the pragma token
    // Token format: {external ... }
    let code = "";
    if (token) {
      const raw = token.image;
      // Find the position after "external" keyword and skip whitespace
      const externalKeywordEnd = raw.toLowerCase().indexOf("external") + 8;
      // Remove opening {external and closing }
      code = raw.substring(externalKeywordEnd, raw.length - 1).trim();
    }

    return {
      kind: "ExternalCodePragma",
      sourceSpan: token ? tokenToSourceSpan(token) : nodeToSourceSpan(node),
      code,
    };
  }

  /**
   * Build an Expression from a CST node.
   */
  buildExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    // Check for different expression types
    if (children.orExpression) {
      return this.buildOrExpression(getFirstNode(children.orExpression)!);
    }
    if (children.literal) {
      return this.buildLiteralExpression(getFirstNode(children.literal)!);
    }
    if (children.variable) {
      return this.buildVariableExpression(getFirstNode(children.variable)!);
    }

    // Try to build from the node itself
    return this.buildOrExpression(node);
  }

  /**
   * Build an OR expression (handles binary operators).
   */
  buildOrExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    // Check for XOR expressions
    const xorExprs = getAllNodes(children.xorExpression);
    if (xorExprs.length === 0) {
      // Try other expression types
      return this.buildXorExpression(node);
    }

    const firstXorExpr = xorExprs[0];
    if (!firstXorExpr) return undefined;
    let left = this.buildXorExpression(firstXorExpr);
    if (!left) return undefined;

    for (let i = 1; i < xorExprs.length; i++) {
      const xorExpr = xorExprs[i];
      if (!xorExpr) continue;
      const right = this.buildXorExpression(xorExpr);
      if (!right) continue;

      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: "OR" as BinaryOperator,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build an XOR expression.
   */
  buildXorExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const andExprs = getAllNodes(children.andExpression);
    if (andExprs.length === 0) {
      return this.buildAndExpression(node);
    }

    const firstAndExpr = andExprs[0];
    if (!firstAndExpr) return undefined;
    let left = this.buildAndExpression(firstAndExpr);
    if (!left) return undefined;

    for (let i = 1; i < andExprs.length; i++) {
      const andExpr = andExprs[i];
      if (!andExpr) continue;
      const right = this.buildAndExpression(andExpr);
      if (!right) continue;

      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: "XOR" as BinaryOperator,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build an AND expression.
   */
  buildAndExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const compExprs = getAllNodes(children.comparisonExpression);
    if (compExprs.length === 0) {
      return this.buildComparisonExpression(node);
    }

    const firstCompExpr = compExprs[0];
    if (!firstCompExpr) return undefined;
    let left = this.buildComparisonExpression(firstCompExpr);
    if (!left) return undefined;

    for (let i = 1; i < compExprs.length; i++) {
      const compExpr = compExprs[i];
      if (!compExpr) continue;
      const right = this.buildComparisonExpression(compExpr);
      if (!right) continue;

      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: "AND" as BinaryOperator,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build a comparison expression.
   */
  buildComparisonExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const addExprs = getAllNodes(children.addExpression);
    if (addExprs.length === 0) {
      return this.buildAddExpression(node);
    }

    const firstAddExpr = addExprs[0];
    if (!firstAddExpr) return undefined;
    let left = this.buildAddExpression(firstAddExpr);
    if (!left) return undefined;

    // Collect all comparison operator tokens with their operators, sorted by position
    const opTokens: Array<{ offset: number; op: BinaryOperator }> = [];
    for (const tok of getAllTokens(children.Equal)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "=" });
    }
    for (const tok of getAllTokens(children.NotEqual)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "<>" });
    }
    for (const tok of getAllTokens(children.Less)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "<" });
    }
    for (const tok of getAllTokens(children.Greater)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: ">" });
    }
    for (const tok of getAllTokens(children.LessEqual)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "<=" });
    }
    for (const tok of getAllTokens(children.GreaterEqual)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: ">=" });
    }
    opTokens.sort((a, b) => a.offset - b.offset);

    for (let i = 1; i < addExprs.length; i++) {
      const addExpr = addExprs[i];
      if (!addExpr) continue;
      const right = this.buildAddExpression(addExpr);
      if (!right) continue;

      const op = opTokens[i - 1]?.op ?? "=";
      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: op,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build an addition expression.
   */
  buildAddExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const mulExprs = getAllNodes(children.mulExpression);
    if (mulExprs.length === 0) {
      return this.buildMulExpression(node);
    }

    const firstMulExpr = mulExprs[0];
    if (!firstMulExpr) return undefined;
    let left = this.buildMulExpression(firstMulExpr);
    if (!left) return undefined;

    // Collect all add/sub operator tokens, sorted by position
    const opTokens: Array<{ offset: number; op: BinaryOperator }> = [];
    for (const tok of getAllTokens(children.Plus)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "+" });
    }
    for (const tok of getAllTokens(children.Minus)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "-" });
    }
    opTokens.sort((a, b) => a.offset - b.offset);

    for (let i = 1; i < mulExprs.length; i++) {
      const mulExpr = mulExprs[i];
      if (!mulExpr) continue;
      const right = this.buildMulExpression(mulExpr);
      if (!right) continue;

      const op = opTokens[i - 1]?.op ?? "+";
      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: op,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build a multiplication expression.
   */
  buildMulExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const powerExprs = getAllNodes(children.powerExpression);
    if (powerExprs.length === 0) {
      return this.buildPowerExpression(node);
    }

    const firstPowerExpr = powerExprs[0];
    if (!firstPowerExpr) return undefined;
    let left = this.buildPowerExpression(firstPowerExpr);
    if (!left) return undefined;

    // Collect all mul/div/mod operator tokens, sorted by position
    const opTokens: Array<{ offset: number; op: BinaryOperator }> = [];
    for (const tok of getAllTokens(children.Star)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "*" });
    }
    for (const tok of getAllTokens(children.Slash)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "/" });
    }
    for (const tok of getAllTokens(children.MOD)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "MOD" });
    }
    opTokens.sort((a, b) => a.offset - b.offset);

    for (let i = 1; i < powerExprs.length; i++) {
      const powerExpr = powerExprs[i];
      if (!powerExpr) continue;
      const right = this.buildPowerExpression(powerExpr);
      if (!right) continue;

      const op = opTokens[i - 1]?.op ?? "*";
      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: op,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build a power expression.
   */
  buildPowerExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const unaryExprs = getAllNodes(children.unaryExpression);
    if (unaryExprs.length === 0) {
      return this.buildUnaryExpression(node);
    }

    const firstUnaryExpr = unaryExprs[0];
    if (!firstUnaryExpr) return undefined;
    let left = this.buildUnaryExpression(firstUnaryExpr);
    if (!left) return undefined;

    for (let i = 1; i < unaryExprs.length; i++) {
      const unaryExpr = unaryExprs[i];
      if (!unaryExpr) continue;
      const right = this.buildUnaryExpression(unaryExpr);
      if (!right) continue;

      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: "**" as BinaryOperator,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build a unary expression.
   */
  buildUnaryExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    // Check for unary operators
    if (children.NOT) {
      const operand = this.buildPrimaryExpression(node);
      if (operand) {
        return {
          kind: "UnaryExpression",
          sourceSpan: nodeToSourceSpan(node),
          operator: "NOT" as UnaryOperator,
          operand,
        };
      }
    }

    if (children.Minus) {
      const operand = this.buildPrimaryExpression(node);
      if (operand) {
        return {
          kind: "UnaryExpression",
          sourceSpan: nodeToSourceSpan(node),
          operator: "-" as UnaryOperator,
          operand,
        };
      }
    }

    if (children.Plus) {
      const operand = this.buildPrimaryExpression(node);
      if (operand) {
        return {
          kind: "UnaryExpression",
          sourceSpan: nodeToSourceSpan(node),
          operator: "+" as UnaryOperator,
          operand,
        };
      }
    }

    return this.buildPrimaryExpression(node);
  }

  /**
   * Build a primary expression.
   */
  buildPrimaryExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const enumToken = getFirstToken(children.EnumLiteral);
    if (enumToken) {
      return this.buildEnumLiteralExpression(enumToken);
    }

    // Check for literal
    if (children.literal) {
      return this.buildLiteralExpression(getFirstNode(children.literal)!);
    }

    // Check for REF(variable) expression
    if (children.refExpression) {
      return this.buildRefExpression(getFirstNode(children.refExpression)!);
    }

    // Check for DREF(expression) expression
    if (children.drefExpression) {
      return this.buildDrefExpression(getFirstNode(children.drefExpression)!);
    }

    // Check for array literal [expr, expr, ...]
    if (children.arrayLiteral) {
      const litNode = getFirstNode(children.arrayLiteral)!;
      const litChildren = litNode.children as CstChildren;
      return {
        kind: "ArrayLiteralExpression",
        sourceSpan: nodeToSourceSpan(litNode),
        elements: this.buildArrayInitialElements(
          getAllNodes(litChildren.arrayInitialElements),
        ),
      } as ArrayLiteralExpression;
    }

    // Check for structure initializer (field := value, ...)
    if (children.structInitializer) {
      return this.buildStructInitializerExpression(
        getFirstNode(children.structInitializer)!,
      );
    }

    // Check for __NEW(type) or __NEW(type, size) expression
    if (children.newExpression) {
      return this.buildNewExpression(getFirstNode(children.newExpression)!);
    }

    // Check for THIS access expression
    if (children.thisAccess) {
      return this.buildThisAccessExpression(getFirstNode(children.thisAccess)!);
    }

    // Check for SUPER access expression
    if (children.superAccess) {
      return this.buildSuperAccessExpression(
        getFirstNode(children.superAccess)!,
      );
    }

    if (children.memberMethodCall) {
      return this.buildMemberMethodCall(
        getFirstNode(children.memberMethodCall)!,
      );
    }

    // Check for method call expression: instance.method(args)
    if (children.methodCall) {
      return this.buildMethodCallExpression(getFirstNode(children.methodCall)!);
    }

    // Check for function call (before variable - both start with Identifier, parser disambiguates)
    if (children.functionCall) {
      return this.buildFunctionCallExpression(
        getFirstNode(children.functionCall)!,
      );
    }

    // Check for variable
    if (children.variable) {
      return this.buildVariableExpression(getFirstNode(children.variable)!);
    }

    // Check for parenthesized expression
    if (children.expression) {
      const innerExpr = this.buildExpression(
        getFirstNode(children.expression)!,
      );
      if (innerExpr) {
        return {
          kind: "ParenthesizedExpression",
          sourceSpan: nodeToSourceSpan(node),
          expression: innerExpr,
        } as Expression;
      }
    }

    // Check for primary expression
    if (children.primaryExpression) {
      return this.buildPrimaryExpression(
        getFirstNode(children.primaryExpression)!,
      );
    }

    // Try to extract a literal or variable directly
    return this.tryBuildDirectExpression(node);
  }

  /**
   * Build a StructInitializerExpression from a structInitializer CST node.
   * Element order is preserved as written; codegen assigns element by element.
   */
  buildStructInitializerExpression(node: CstNode): StructInitializerExpression {
    const children = node.children as CstChildren;
    const elements: StructElementInitializer[] = [];

    for (const elemNode of getAllNodes(children.structElementInitializer)) {
      const elemChildren = elemNode.children as CstChildren;
      const nameNode = getFirstNode(elemChildren.identifierOrKeyword);
      const valueNode = getFirstNode(elemChildren.expression);
      if (!nameNode || !valueNode) continue;
      const value = this.buildExpression(valueNode);
      if (!value) continue;
      elements.push({
        kind: "StructElementInitializer",
        sourceSpan: nodeToSourceSpan(elemNode),
        name: getIdentifierOrKeywordImage(nameNode),
        value,
      });
    }

    return {
      kind: "StructInitializerExpression",
      sourceSpan: nodeToSourceSpan(node),
      elements,
    };
  }

  /**
   * Build a RefExpression from a CST node.
   */
  buildRefExpression(node: CstNode): RefExpression {
    const children = node.children as CstChildren;
    const variableNode = getFirstNode(children.variable);
    const operand = variableNode
      ? this.buildVariableExpression(variableNode)
      : this.createDummyVariable(node);

    return {
      kind: "RefExpression",
      sourceSpan: nodeToSourceSpan(node),
      operand,
    };
  }

  /**
   * Build a DrefExpression from a CST node.
   */
  buildDrefExpression(node: CstNode): DrefExpression {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const operand = exprNode
      ? this.buildExpression(exprNode)
      : this.createDummyVariable(node);

    return {
      kind: "DrefExpression",
      sourceSpan: nodeToSourceSpan(node),
      operand: operand!,
    };
  }

  /**
   * Build a NewExpression from a CST node.
   * Handles: __NEW(dataType) or __NEW(dataType, expression)
   */
  buildNewExpression(node: CstNode): NewExpression {
    const children = node.children as CstChildren;

    // Get the allocation type from dataType
    const dataTypeNode = getFirstNode(children.dataType);
    const allocationType: TypeReference = dataTypeNode
      ? this.buildTypeReference(dataTypeNode)
      : {
          kind: "TypeReference",
          sourceSpan: nodeToSourceSpan(node),
          name: "INT",
          isReference: false,
          referenceKind: "none",
        };

    // Get optional array size from expression
    let arraySize: Expression | undefined;
    const exprNode = getFirstNode(children.expression);
    if (exprNode) {
      const expr = this.buildExpression(exprNode);
      if (expr) {
        arraySize = expr;
      }
    }

    return {
      kind: "NewExpression",
      sourceSpan: nodeToSourceSpan(node),
      allocationType,
      ...(arraySize !== undefined ? { arraySize } : {}),
    };
  }

  /**
   * Build a DeleteStatement from a CST node.
   * Handles: __DELETE(expression)
   */
  buildDeleteStatement(node: CstNode): DeleteStatement {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const pointer = exprNode
      ? this.buildExpression(exprNode)
      : this.createDummyVariable(node);

    return {
      kind: "DeleteStatement",
      sourceSpan: nodeToSourceSpan(node),
      pointer: pointer!,
    };
  }

  /**
   * Try to build an expression directly from tokens.
   */
  tryBuildDirectExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    // Check for integer literal
    if (children.IntegerLiteral) {
      const token = getFirstToken(children.IntegerLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "INT",
        value: parseIECInteger(token.image),
        rawValue: token.image,
      };
    }

    // Check for real literal
    if (children.RealLiteral) {
      const token = getFirstToken(children.RealLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "REAL",
        value: parseFloat(token.image),
        rawValue: token.image,
      };
    }

    // Check for boolean literals
    if (children.TRUE) {
      const token = getFirstToken(children.TRUE)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "BOOL",
        value: true,
        rawValue: "TRUE",
      };
    }

    if (children.FALSE) {
      const token = getFirstToken(children.FALSE)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "BOOL",
        value: false,
        rawValue: "FALSE",
      };
    }

    // Check for time literal
    if (children.TimeLiteral) {
      const token = getFirstToken(children.TimeLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "TIME",
        value: token.image,
        rawValue: token.image,
      };
    }

    // Check for identifier (variable reference)
    if (children.Identifier) {
      const token = getFirstToken(children.Identifier)!;
      return {
        kind: "VariableExpression",
        sourceSpan: tokenToSourceSpan(token),
        name: token.image,
        subscripts: [],
        fieldAccess: [],
        isDereference: false,
      };
    }

    return undefined;
  }

  /**
   * Build a LiteralExpression from a CST node.
   */
  buildLiteralExpression(node: CstNode): LiteralExpression {
    const children = node.children as CstChildren;

    // Check for different literal types

    // Typed literal: BYTE#255, DWORD#16#FF, INT#0, etc.
    if (children.TypedLiteral) {
      const token = getFirstToken(children.TypedLiteral)!;
      const raw = token.image;
      const hashIdx = raw.indexOf("#");
      const typePrefix = raw.substring(0, hashIdx).toUpperCase();
      const valuePart = raw.substring(hashIdx + 1);
      const numValue = parseIECNumeric(valuePart);
      const litType =
        typePrefix === "REAL" || typePrefix === "LREAL" ? "REAL" : "INT";
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: litType,
        value: numValue,
        rawValue: raw,
        typePrefix,
      };
    }

    if (children.IntegerLiteral) {
      const token = getFirstToken(children.IntegerLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "INT",
        value: parseIECInteger(token.image),
        rawValue: token.image,
      };
    }

    if (children.RealLiteral) {
      const token = getFirstToken(children.RealLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "REAL",
        value: parseFloat(token.image),
        rawValue: token.image,
      };
    }

    if (children.TRUE) {
      const token = getFirstToken(children.TRUE)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "BOOL",
        value: true,
        rawValue: "TRUE",
      };
    }

    if (children.FALSE) {
      const token = getFirstToken(children.FALSE)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "BOOL",
        value: false,
        rawValue: "FALSE",
      };
    }

    if (children.StringLiteral) {
      const token = getFirstToken(children.StringLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "STRING",
        value: token.image,
        rawValue: token.image,
      };
    }

    if (children.WideStringLiteral) {
      const token = getFirstToken(children.WideStringLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "WSTRING",
        value: token.image,
        rawValue: token.image,
      };
    }

    if (children.TimeLiteral) {
      const token = getFirstToken(children.TimeLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "TIME",
        value: token.image,
        rawValue: token.image,
      };
    }

    if (children.DateLiteral) {
      const token = getFirstToken(children.DateLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "DATE",
        value: token.image,
        rawValue: token.image,
      };
    }

    if (children.TimeOfDayLiteral) {
      const token = getFirstToken(children.TimeOfDayLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "TIME_OF_DAY",
        value: token.image,
        rawValue: token.image,
      };
    }

    if (children.DateTimeLiteral) {
      const token = getFirstToken(children.DateTimeLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "DATE_AND_TIME",
        value: token.image,
        rawValue: token.image,
      };
    }

    if (children.NULL) {
      const token = getFirstToken(children.NULL)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "NULL",
        value: "NULL",
        rawValue: "NULL",
      };
    }

    // Default fallback
    return {
      kind: "LiteralExpression",
      sourceSpan: nodeToSourceSpan(node),
      literalType: "INT",
      value: 0,
      rawValue: "0",
    };
  }

  /**
   * `E_State#Idle`, the IEC type-qualified enumeration value, is the same
   * value as `E_State.Idle`, which semantics and codegen already resolve, so
   * it is built as that expression. `BOOL#TRUE` / `BOOL#FALSE` share the token
   * and are the boolean literals.
   */
  private buildEnumLiteralExpression(
    token: IToken,
  ): VariableExpression | LiteralExpression {
    const sourceSpan = tokenToSourceSpan(token);
    const hash = token.image.indexOf("#");
    const typeName = token.image.substring(0, hash);
    const member = token.image.substring(hash + 1);
    const upperMember = member.toUpperCase();
    if (
      typeName.toUpperCase() === "BOOL" &&
      (upperMember === "TRUE" || upperMember === "FALSE")
    ) {
      return {
        kind: "LiteralExpression",
        sourceSpan,
        literalType: "BOOL",
        value: upperMember === "TRUE",
        rawValue: upperMember,
      };
    }
    return {
      kind: "VariableExpression",
      sourceSpan,
      name: typeName,
      subscripts: [],
      fieldAccess: [member],
      isDereference: false,
      accessChain: [{ kind: "field", name: member }],
      typedLiteral: true,
    };
  }

  /**
   * Build a VariableExpression from a CST node.
   */
  buildVariableExpression(node: CstNode): VariableExpression {
    const children = node.children as CstChildren;
    // identifierOrKeyword subrule nodes: first is the variable name, rest are field accessors
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const name = idOrKwNodes[0]
      ? getIdentifierOrKeywordImage(idOrKwNodes[0])
      : "";

    // Check for dereference operator (^)
    const isDereference = !!children.Caret;

    // Get additional field access from identifierOrKeyword nodes (index 1+)
    // Also include IntegerLiteral tokens for bit access (var.0, var.31)
    const allIntLiterals = getAllTokens(children.IntegerLiteral);
    const fieldAccess: string[] = [];
    for (let i = 1; i < idOrKwNodes.length; i++) {
      const node = idOrKwNodes[i];
      if (node) fieldAccess.push(getIdentifierOrKeywordImage(node));
    }
    // Bit access indices appear as IntegerLiteral tokens after Dot
    for (const intToken of allIntLiterals) {
      fieldAccess.push(intToken.image);
    }

    // Extract subscript expressions from array access: arr[i], arr[i,j], etc.
    const subscripts: Expression[] = [];
    for (const exprNode of getAllNodes(children.expression)) {
      const expr = this.buildExpression(exprNode);
      if (expr) subscripts.push(expr);
    }

    // Build ordered access chain by sorting markers by source position.
    // This preserves the interleaving of field accesses, subscripts, and dereferences.
    const accessChain = this.buildAccessChain(children);

    const varExpr: VariableExpression = {
      kind: "VariableExpression",
      sourceSpan: nodeToSourceSpan(node),
      name,
      subscripts,
      fieldAccess,
      isDereference,
    };
    if (accessChain.length > 0) {
      varExpr.accessChain = accessChain;
    }
    return varExpr;
  }

  /**
   * Build an ordered access chain from variable CST children.
   * Sorts Dot tokens, LBracket tokens, and Caret tokens by source offset
   * to reconstruct the correct interleaving order.
   */
  private buildAccessChain(children: CstChildren): AccessStep[] {
    type Marker =
      | { kind: "field"; offset: number; name: string }
      | { kind: "subscript"; offset: number; indices: Expression[] }
      | { kind: "dereference"; offset: number };

    const markers: Marker[] = [];

    // Collect field access markers (Dot tokens followed by identifierOrKeyword or IntegerLiteral)
    const dotTokens = getAllTokens(children.Dot);
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const intLiteralTokens = getAllTokens(children.IntegerLiteral);

    // Build a list of field targets sorted by offset: identifier and integer literal tokens after dots
    const fieldTargets: Array<{ offset: number; name: string }> = [];
    for (let i = 1; i < idOrKwNodes.length; i++) {
      const n = idOrKwNodes[i]!;
      fieldTargets.push({
        offset: getNodeStartOffset(n),
        name: getIdentifierOrKeywordImage(n),
      });
    }
    for (const t of intLiteralTokens) {
      fieldTargets.push({ offset: t.startOffset, name: t.image });
    }
    fieldTargets.sort((a, b) => a.offset - b.offset);

    // Each dot token corresponds to one field target (in order)
    const sortedDots = [...dotTokens].sort(
      (a, b) => a.startOffset - b.startOffset,
    );
    for (let i = 0; i < sortedDots.length && i < fieldTargets.length; i++) {
      markers.push({
        kind: "field",
        offset: sortedDots[i]!.startOffset,
        name: fieldTargets[i]!.name,
      });
    }

    // Collect subscript markers (LBracket tokens with their associated expressions)
    const lBracketTokens = getAllTokens(children.LBracket);
    const rBracketTokens = getAllTokens(children.RBracket);
    const exprNodes = getAllNodes(children.expression);
    const sortedLBrackets = [...lBracketTokens].sort(
      (a, b) => a.startOffset - b.startOffset,
    );
    const sortedRBrackets = [...rBracketTokens].sort(
      (a, b) => a.startOffset - b.startOffset,
    );

    // Build subscript groups: each [..] pair contains the expressions between them
    let exprIdx = 0;
    for (
      let bracketIdx = 0;
      bracketIdx < sortedLBrackets.length;
      bracketIdx++
    ) {
      const lb = sortedLBrackets[bracketIdx]!;
      const rb = sortedRBrackets[bracketIdx];
      const rbOffset = rb ? rb.startOffset : Infinity;

      const indices: Expression[] = [];
      while (exprIdx < exprNodes.length) {
        const exprOffset = getNodeStartOffset(exprNodes[exprIdx]!);
        if (exprOffset > rbOffset) break;
        if (exprOffset > lb.startOffset) {
          const expr = this.buildExpression(exprNodes[exprIdx]!);
          if (expr) indices.push(expr);
        }
        exprIdx++;
      }
      markers.push({
        kind: "subscript",
        offset: lb.startOffset,
        indices,
      });
    }

    // Collect dereference markers (Caret tokens)
    const caretTokens = getAllTokens(children.Caret);
    for (const c of caretTokens) {
      markers.push({ kind: "dereference", offset: c.startOffset });
    }

    // Sort all markers by source offset
    markers.sort((a, b) => a.offset - b.offset);

    // Convert to AccessStep array
    return markers.map((m): AccessStep => {
      switch (m.kind) {
        case "field":
          return { kind: "field", name: m.name };
        case "subscript":
          return { kind: "subscript", indices: m.indices };
        case "dereference":
          return { kind: "dereference" };
      }
    });
  }

  /**
   * Build a THIS access expression from a thisAccess CST node:
   * - `THIS^` alone: VariableExpression { name: "THIS", isDereference: true };
   * - `THIS^.path`: VariableExpression rooted at THIS, the path in `accessChain`;
   * - `THIS^.M(args)`: FunctionCallExpression { functionName: "THIS.M" };
   * - `THIS^.path.M(args)`: MethodCallExpression on the path;
   * - `THIS^.arr[i](args)`: FunctionCallExpression { functionName: "arr" } with the path as `instance`.
   */
  buildThisAccessExpression(node: CstNode): Expression {
    const tail = getFirstNode((node.children as CstChildren).thisPathTail);
    if (!tail) {
      return {
        kind: "VariableExpression",
        sourceSpan: nodeToSourceSpan(node),
        name: "THIS",
        subscripts: [],
        fieldAccess: [],
        isDereference: true,
      };
    }
    const tailChildren = tail.children as CstChildren;
    return this.buildThisPath(
      node,
      getFirstNode(tailChildren.variable)!,
      tailChildren.LParen ? getFirstNode(tailChildren.argumentList) : undefined,
      tailChildren.LParen !== undefined,
    );
  }

  /** The THIS path of `variableNode` re-rooted at THIS; with `isCall`, the call it ends in (see buildThisAccessExpression). */
  private buildThisPath(
    node: CstNode,
    variableNode: CstNode,
    argListNode: CstNode | undefined,
    isCall: boolean,
  ): Expression {
    const span = nodeToSourceSpan(node);
    const tail = this.buildVariableExpression(variableNode);
    const steps: AccessStep[] = [
      { kind: "field", name: tail.name },
      ...(tail.accessChain ?? []),
    ];
    const rooted = (chain: AccessStep[]): VariableExpression => ({
      kind: "VariableExpression",
      sourceSpan: span,
      name: "THIS",
      subscripts: [],
      fieldAccess: chain.flatMap((step) =>
        step.kind === "field" ? [step.name] : [],
      ),
      isDereference: false,
      ...(chain.length > 1 || chain[0]?.kind !== "field"
        ? { accessChain: chain }
        : {}),
    });
    if (!isCall) return rooted(steps);
    const args: Argument[] = [];
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }
    const last = steps[steps.length - 1]!;
    if (last.kind !== "field") {
      return {
        kind: "FunctionCallExpression",
        sourceSpan: span,
        functionName: tail.name,
        arguments: args,
        instance: rooted(steps),
      };
    }
    if (steps.length === 1) {
      return {
        kind: "FunctionCallExpression",
        sourceSpan: span,
        functionName: `THIS.${last.name}`,
        arguments: args,
      };
    }
    return {
      kind: "MethodCallExpression",
      sourceSpan: span,
      object: rooted(steps.slice(0, -1)),
      methodName: last.name,
      arguments: args,
    };
  }

  /**
   * Build a SUPER access expression from a superAccess CST node.
   * SUPER.method(args) -> FunctionCallExpression { functionName: "SUPER.method", ... }
   * SUPER.member -> VariableExpression { name: "SUPER", fieldAccess: ["member"] }
   */
  buildSuperAccessExpression(node: CstNode): Expression {
    const children = node.children as CstChildren;
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);

    // SUPER^() — parent body call (no method name)
    if (idOrKwNodes.length === 0) {
      const args: Argument[] = [];
      const argListNode = getFirstNode(children.argumentList);
      if (argListNode) {
        const argListChildren = argListNode.children as CstChildren;
        for (const argNode of getAllNodes(argListChildren.argument)) {
          args.push(this.buildArgument(argNode));
        }
      }
      return {
        kind: "FunctionCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        functionName: "SUPER",
        arguments: args,
      };
    }

    const memberName = getIdentifierOrKeywordImage(idOrKwNodes[0]!);

    // SUPER^.method(args) — parent method call
    if (children.LParen) {
      const args: Argument[] = [];
      const argListNode = getFirstNode(children.argumentList);
      if (argListNode) {
        const argListChildren = argListNode.children as CstChildren;
        for (const argNode of getAllNodes(argListChildren.argument)) {
          args.push(this.buildArgument(argNode));
        }
      }
      return {
        kind: "FunctionCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        functionName: `SUPER.${memberName}`,
        arguments: args,
      };
    }

    // SUPER^.member — parent member access
    return {
      kind: "VariableExpression",
      sourceSpan: nodeToSourceSpan(node),
      name: "SUPER",
      subscripts: [],
      fieldAccess: [memberName],
      isDereference: false,
    };
  }

  /**
   * Build a method call expression: instance.method(args)
   * Maps to FunctionCallExpression with functionName = "instance.method"
   */
  buildMethodCallExpression(
    node: CstNode,
  ): FunctionCallExpression | MethodCallExpression {
    const children = node.children as CstChildren;
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const instanceName = idOrKwNodes[0]
      ? getIdentifierOrKeywordImage(idOrKwNodes[0])
      : "";
    const methodName = idOrKwNodes[1]
      ? getIdentifierOrKeywordImage(idOrKwNodes[1])
      : "";

    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }

    // Build the base method call as a FunctionCallExpression
    let result: FunctionCallExpression | MethodCallExpression = {
      kind: "FunctionCallExpression",
      sourceSpan: nodeToSourceSpan(node),
      functionName: `${instanceName}.${methodName}`,
      arguments: args,
    };

    // Build chained method calls as nested MethodCallExpression nodes
    const chainedCalls = getAllNodes(children.chainedMethodCall);
    for (const chainNode of chainedCalls) {
      result = this.buildChainedCall(chainNode, result, node);
    }

    return result;
  }

  /**
   * Build a method call on a variable path (`arr[i].m()`, `p^.m()`, `a.b.m()`):
   * the path's last field is the method, the rest is the object.
   */
  buildMemberMethodCall(node: CstNode): MethodCallExpression {
    const children = node.children as CstChildren;
    const v = this.buildVariableExpression(getFirstNode(children.variable)!);
    const chain = v.accessChain ?? [];
    const last = chain[chain.length - 1];
    if (!last || last.kind !== "field") {
      throw new Error(
        `Method call target must end in a method name (line ${nodeToSourceSpan(node).startLine})`,
      );
    }
    const methodName = last.name;
    const rest = chain.slice(0, -1);
    const object: VariableExpression = {
      ...v,
      fieldAccess: v.fieldAccess.slice(0, -1),
      isDereference: rest.some((step) => step.kind === "dereference"),
    };
    if (rest.length > 0) {
      object.accessChain = rest;
    } else {
      delete object.accessChain;
    }
    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }
    return {
      kind: "MethodCallExpression",
      sourceSpan: nodeToSourceSpan(node),
      object,
      methodName,
      arguments: args,
    };
  }

  /**
   * Build a FunctionCallExpression from a functionCall CST node.
   */
  buildFunctionCallExpression(node: CstNode): FunctionCallExpression {
    const children = node.children as CstChildren;
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const functionName = idOrKwNodes[0]
      ? getIdentifierOrKeywordImage(idOrKwNodes[0])
      : "";

    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }

    return {
      kind: "FunctionCallExpression",
      sourceSpan: nodeToSourceSpan(node),
      functionName,
      arguments: args,
    };
  }

  /**
   * Build a MethodCallExpression from a chainedMethodCall CST node.
   * Wraps the previous expression as the object of the chained call.
   */
  private buildChainedCall(
    chainNode: CstNode,
    objectExpr: Expression,
    parentNode: CstNode,
  ): MethodCallExpression {
    const chainChildren = chainNode.children as CstChildren;
    const chainIdOrKw = getAllNodes(chainChildren.identifierOrKeyword);
    const chainMethodName = chainIdOrKw[0]
      ? getIdentifierOrKeywordImage(chainIdOrKw[0])
      : "";

    const chainArgs: Argument[] = [];
    const chainArgList = getFirstNode(chainChildren.argumentList);
    if (chainArgList) {
      const chainArgListChildren = chainArgList.children as CstChildren;
      for (const argNode of getAllNodes(chainArgListChildren.argument)) {
        chainArgs.push(this.buildArgument(argNode));
      }
    }

    return {
      kind: "MethodCallExpression",
      sourceSpan: nodeToSourceSpan(parentNode),
      object: objectExpr,
      methodName: chainMethodName,
      arguments: chainArgs,
    };
  }

  /**
   * Build an Argument from an argument CST node.
   */
  buildArgument(node: CstNode): Argument {
    const children = node.children as CstChildren;

    let name: string | undefined;
    let isOutput = false;

    // Check for named argument: identifierOrKeyword (Assign | OutputAssign)
    // Named params can use contextual keywords like SET := TRUE
    const idOrKwNode = getFirstNode(children.identifierOrKeyword);
    if (idOrKwNode) {
      // Named argument - check if it's input (:=) or output (=>)
      if (children.Assign || children.OutputAssign) {
        name = getIdentifierOrKeywordImage(idOrKwNode);
        isOutput = !!children.OutputAssign;
      }
    }

    // Build the value expression
    const exprNode = getFirstNode(children.expression);
    const value = exprNode
      ? (this.buildExpression(exprNode) ?? this.createDummyLiteral(node))
      : this.createDummyLiteral(node);

    return {
      kind: "Argument",
      sourceSpan: nodeToSourceSpan(node),
      isOutput,
      value,
      ...(name !== undefined ? { name } : {}),
    };
  }

  /**
   * Build a FunctionCallStatement from a functionCallStatement CST node.
   */
  buildFunctionCallStatement(node: CstNode): FunctionCallStatement {
    const children = node.children as CstChildren;
    const callNode = getFirstNode(children.functionCall);
    const call = callNode
      ? this.buildFunctionCallExpression(callNode)
      : {
          kind: "FunctionCallExpression" as const,
          sourceSpan: nodeToSourceSpan(node),
          functionName: "",
          arguments: [] as Argument[],
        };

    return {
      kind: "FunctionCallStatement",
      sourceSpan: nodeToSourceSpan(node),
      call,
    };
  }

  /**
   * Build `units[0](args);` — invoking a function block instance held in an
   * array element.
   *
   * Reuses FunctionCallStatement: `functionName` is the base variable name, so
   * the declared type still resolves the usual way, and `instance` carries the
   * subscripted expression the invocation is emitted against.
   */
  buildInstanceCallStatement(node: CstNode): FunctionCallStatement {
    const children = node.children as CstChildren;
    const variableNode = getFirstNode(children.variable);
    const instance = variableNode
      ? this.buildVariableExpression(variableNode)
      : undefined;
    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }

    return {
      kind: "FunctionCallStatement",
      sourceSpan: nodeToSourceSpan(node),
      call: {
        kind: "FunctionCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        functionName: instance?.name ?? "",
        arguments: args,
        ...(instance !== undefined ? { instance } : {}),
      },
    };
  }

  /**
   * Build a method call statement: instance.method(args);
   * Maps to FunctionCallStatement with functionName = "instance.method"
   */
  buildMethodCallStatement(node: CstNode): FunctionCallStatement {
    const children = node.children as CstChildren;
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const instanceName = idOrKwNodes[0]
      ? getIdentifierOrKeywordImage(idOrKwNodes[0])
      : "";
    const methodName = idOrKwNodes[1]
      ? getIdentifierOrKeywordImage(idOrKwNodes[1])
      : "";

    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }

    // Build the base method call
    let callExpr: FunctionCallExpression | MethodCallExpression = {
      kind: "FunctionCallExpression",
      sourceSpan: nodeToSourceSpan(node),
      functionName: `${instanceName}.${methodName}`,
      arguments: args,
    };

    // Build chained method calls as nested MethodCallExpression nodes
    const chainedCalls = getAllNodes(children.chainedMethodCall);
    for (const chainNode of chainedCalls) {
      callExpr = this.buildChainedCall(chainNode, callExpr, node);
    }

    return {
      kind: "FunctionCallStatement",
      sourceSpan: nodeToSourceSpan(node),
      call: callExpr,
    };
  }

  /**
   * Build a THIS statement: `THIS^.path := expr;` maps to an AssignmentStatement; `THIS^.path(args);` and
   * `THIS^.path;` (a call without arguments) map to a FunctionCallStatement (see buildThisPath).
   */
  buildThisStatement(node: CstNode): Statement {
    const children = node.children as CstChildren;
    const variableNode = getFirstNode(children.variable)!;
    if (children.Assign) {
      const exprNode = getFirstNode(children.expression);
      const value = exprNode
        ? (this.buildExpression(exprNode) ?? this.createDummyLiteral(node))
        : this.createDummyLiteral(node);
      return {
        kind: "AssignmentStatement",
        sourceSpan: nodeToSourceSpan(node),
        target: this.buildThisPath(node, variableNode, undefined, false),
        value,
      } as AssignmentStatement;
    }
    const call = this.buildThisPath(
      node,
      variableNode,
      getFirstNode(children.argumentList),
      true,
    );
    return {
      kind: "FunctionCallStatement",
      sourceSpan: nodeToSourceSpan(node),
      call,
    } as FunctionCallStatement;
  }

  /**
   * Build a SUPER call statement: SUPER^(); or SUPER^.method(args);
   * Body call → functionName = "SUPER"; method call → functionName = "SUPER.method"
   */
  buildSuperCallStatement(node: CstNode): FunctionCallStatement {
    const children = node.children as CstChildren;
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);

    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }

    // SUPER^() — parent body call (no method name)
    if (idOrKwNodes.length === 0) {
      return {
        kind: "FunctionCallStatement",
        sourceSpan: nodeToSourceSpan(node),
        call: {
          kind: "FunctionCallExpression",
          sourceSpan: nodeToSourceSpan(node),
          functionName: "SUPER",
          arguments: args,
        },
      };
    }

    // SUPER^.method(args) — parent method call
    const methodName = getIdentifierOrKeywordImage(idOrKwNodes[0]!);
    return {
      kind: "FunctionCallStatement",
      sourceSpan: nodeToSourceSpan(node),
      call: {
        kind: "FunctionCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        functionName: `SUPER.${methodName}`,
        arguments: args,
      },
    };
  }

  /**
   * Create a dummy variable expression for error recovery.
   */
  private createDummyVariable(node: CstNode): VariableExpression {
    return {
      kind: "VariableExpression",
      sourceSpan: nodeToSourceSpan(node),
      name: "_dummy",
      subscripts: [],
      fieldAccess: [],
      isDereference: false,
    };
  }

  /**
   * Try to extract an integer value from a simple expression CST node.
   * Handles integer literals and unary minus on integer literals.
   */
  private extractIntegerFromExpression(exprNode: CstNode): number | undefined {
    // Walk down expression → orExpression → xorExpression → ... → unaryExpression → primaryExpression → literal
    // Rather than tracing through every level, build the expression AST and check if it's a literal
    try {
      const expr = this.buildExpression(exprNode);
      if (!expr) return undefined;
      if (expr.kind === "LiteralExpression") {
        const val = Number(expr.value);
        if (!isNaN(val) && Number.isInteger(val)) return val;
      }
      if (
        expr.kind === "UnaryExpression" &&
        expr.operator === "-" &&
        expr.operand.kind === "LiteralExpression"
      ) {
        const val = -Number(expr.operand.value);
        if (!isNaN(val) && Number.isInteger(val)) return val;
      }
      // Resolve constant references (e.g., ARRAY[0..n] where n is VAR CONSTANT)
      if (
        expr.kind === "VariableExpression" &&
        expr.fieldAccess.length === 0 &&
        expr.subscripts.length === 0
      ) {
        const constVal = this.currentConstantMap.get(expr.name.toUpperCase());
        if (constVal !== undefined) return constVal;
      }
      // Handle expressions like "constant - 1" (e.g., ARRAY[0..n-1])
      if (expr.kind === "BinaryExpression") {
        const leftVal = this.evaluateConstantExpr(expr);
        if (leftVal !== undefined) return leftVal;
      }
    } catch {
      // Fall through
    }
    return undefined;
  }

  /**
   * Evaluate a constant expression that may reference VAR CONSTANT values.
   * Supports basic integer arithmetic (+, -, *).
   */
  private evaluateConstantExpr(expr: Expression): number | undefined {
    if (expr.kind === "LiteralExpression") {
      const val = Number(expr.value);
      if (!isNaN(val) && Number.isInteger(val)) return val;
      return undefined;
    }
    if (
      expr.kind === "VariableExpression" &&
      expr.fieldAccess.length === 0 &&
      expr.subscripts.length === 0
    ) {
      return this.currentConstantMap.get(expr.name.toUpperCase());
    }
    if (expr.kind === "UnaryExpression" && expr.operator === "-") {
      const val = this.evaluateConstantExpr(expr.operand);
      return val !== undefined ? -val : undefined;
    }
    if (expr.kind === "BinaryExpression") {
      const left = this.evaluateConstantExpr(expr.left);
      const right = this.evaluateConstantExpr(expr.right);
      if (left === undefined || right === undefined) return undefined;
      switch (expr.operator) {
        case "+":
          return left + right;
        case "-":
          return left - right;
        case "*":
          return left * right;
        default:
          return undefined;
      }
    }
    return undefined;
  }

  /**
   * Extract statements from a statementList CST node.
   */
  private extractStatementsFromList(listNode?: CstNode): Statement[] {
    const stmts: Statement[] = [];
    if (listNode) {
      const listChildren = listNode.children as CstChildren;
      for (const stmtNode of getAllNodes(listChildren.statement)) {
        const stmt = this.buildStatement(stmtNode);
        if (stmt) stmts.push(...(Array.isArray(stmt) ? stmt : [stmt]));
      }
    }
    return stmts;
  }

  private createDummyLiteral(node: CstNode): LiteralExpression {
    return {
      kind: "LiteralExpression",
      sourceSpan: nodeToSourceSpan(node),
      literalType: "INT",
      value: 0,
      rawValue: "0",
    };
  }

  // ===========================================================================
  // Test File AST Building
  // ===========================================================================

  /**
   * Build a TestFile from the testFile CST node.
   */
  buildTestFile(cst: CstNode): import("./ast.js").TestFile {
    const children = cst.children as CstChildren;
    const testCases = getAllNodes(children.testCase).map((tc) =>
      this.buildTestCase(tc),
    );
    const result: import("./ast.js").TestFile = { fileName: "", testCases };
    const setupNode = getFirstNode(children.setupBlock);
    if (setupNode) {
      result.setup = this.buildSetupBlock(setupNode);
    }
    const teardownNode = getFirstNode(children.teardownBlock);
    if (teardownNode) {
      result.teardown = this.buildTeardownBlock(teardownNode);
    }
    return result;
  }

  /**
   * Build a SetupBlock from a setupBlock CST node.
   */
  buildSetupBlock(cst: CstNode): import("./ast.js").SetupBlock {
    const children = cst.children as CstChildren;
    const varBlocks = getAllNodes(children.varBlock).map((vb) =>
      this.buildVarBlock(vb),
    );
    const body = this.buildTestStatementList(
      getFirstNode(children.testStatementList)!,
    );
    return { varBlocks, body, sourceSpan: nodeToSourceSpan(cst) };
  }

  /**
   * Build a TeardownBlock from a teardownBlock CST node.
   */
  buildTeardownBlock(cst: CstNode): import("./ast.js").TeardownBlock {
    const children = cst.children as CstChildren;
    const body = this.buildTestStatementList(
      getFirstNode(children.testStatementList)!,
    );
    return { body, sourceSpan: nodeToSourceSpan(cst) };
  }

  /**
   * Build a TestCase from a testCase CST node.
   */
  buildTestCase(cst: CstNode): import("./ast.js").TestCase {
    const children = cst.children as CstChildren;
    const nameToken = getFirstToken(children.StringLiteral);
    // Remove surrounding quotes from test name
    const name = nameToken ? nameToken.image.slice(1, -1) : "";
    const varBlocks = getAllNodes(children.varBlock).map((vb) =>
      this.buildVarBlock(vb),
    );
    const body = this.buildTestStatementList(
      getFirstNode(children.testStatementList)!,
    );
    return {
      name,
      varBlocks,
      body,
      sourceSpan: nodeToSourceSpan(cst),
    };
  }

  /**
   * Build a list of test statements from a testStatementList CST node.
   */
  buildTestStatementList(cst: CstNode): import("./ast.js").TestStatement[] {
    const children = cst.children as CstChildren;
    const stmts: import("./ast.js").TestStatement[] = [];
    for (const node of getAllNodes(children.testStatement)) {
      stmts.push(this.buildTestStatement(node));
    }
    return stmts;
  }

  /**
   * Build a single test statement (assert call, mock statement, or regular statement).
   */
  buildTestStatement(cst: CstNode): import("./ast.js").TestStatement {
    const children = cst.children as CstChildren;
    const assertNode = getFirstNode(children.assertCall);
    if (assertNode) {
      return this.buildAssertCall(assertNode);
    }
    const advanceTimeNode = getFirstNode(children.advanceTimeStatement);
    if (advanceTimeNode) {
      return this.buildAdvanceTimeStatement(advanceTimeNode);
    }
    const mockNode = getFirstNode(children.mockStatement);
    if (mockNode) {
      return this.buildMockStatement(mockNode);
    }
    const mockVerifyNode = getFirstNode(children.mockVerifyStatement);
    if (mockVerifyNode) {
      return this.buildMockVerifyStatement(mockVerifyNode);
    }
    const stmtNode = getFirstNode(children.statement);
    if (stmtNode) {
      const stmt = this.buildStatement(stmtNode);
      // A test statement is a single assertion/action — if a chained assignment
      // ever desugars to several, the effective (last) one is what it asserts.
      if (stmt) return Array.isArray(stmt) ? stmt[stmt.length - 1]! : stmt;
    }
    throw new Error("Empty test statement");
  }

  /**
   * Build an AdvanceTimeStatement from an advanceTimeStatement CST node.
   */
  buildAdvanceTimeStatement(
    cst: CstNode,
  ): import("./ast.js").AdvanceTimeStatement {
    const children = cst.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const duration = exprNode
      ? (this.buildExpression(exprNode) ?? this.createDummyLiteral(cst))
      : this.createDummyLiteral(cst);
    return {
      kind: "AdvanceTimeStatement",
      duration,
      sourceSpan: nodeToSourceSpan(cst),
    };
  }

  /**
   * Extract a qualified identifier path (Identifier.Identifier...) from a qualifiedIdentifier CST node.
   */
  private buildQualifiedIdentifier(cst: CstNode): string[] {
    const children = cst.children as CstChildren;
    return getAllTokens(children.Identifier).map((t) => t.image);
  }

  /**
   * Build a MockFBStatement or MockFunctionStatement from a mockStatement CST node.
   */
  buildMockStatement(
    cst: CstNode,
  ):
    | import("./ast.js").MockFBStatement
    | import("./ast.js").MockFunctionStatement {
    const children = cst.children as CstChildren;

    // MOCK_FUNCTION FuncName RETURNS expression ;
    if (children.MOCK_FUNCTION) {
      const nameToken = getFirstToken(children.Identifier);
      const functionName = nameToken?.image ?? "";
      const exprNode = getFirstNode(children.expression);
      const returnValue = exprNode
        ? (this.buildExpression(exprNode) ?? this.createDummyLiteral(cst))
        : this.createDummyLiteral(cst);
      return {
        kind: "MockFunctionStatement",
        functionName,
        returnValue,
        sourceSpan: nodeToSourceSpan(cst),
      };
    }

    // MOCK instance.path ;
    const qidNode = getFirstNode(children.qualifiedIdentifier);
    const instancePath = qidNode ? this.buildQualifiedIdentifier(qidNode) : [];
    return {
      kind: "MockFBStatement",
      instancePath,
      sourceSpan: nodeToSourceSpan(cst),
    };
  }

  /**
   * Build a MockVerifyCalledStatement or MockVerifyCallCountStatement.
   */
  buildMockVerifyStatement(
    cst: CstNode,
  ):
    | import("./ast.js").MockVerifyCalledStatement
    | import("./ast.js").MockVerifyCallCountStatement {
    const children = cst.children as CstChildren;

    // MOCK_VERIFY_CALL_COUNT(instance.path, count)
    if (children.MOCK_VERIFY_CALL_COUNT) {
      const qidNode = getFirstNode(children.qualifiedIdentifier);
      const instancePath = qidNode
        ? this.buildQualifiedIdentifier(qidNode)
        : [];
      const exprNode = getFirstNode(children.expression);
      const expectedCount = exprNode
        ? (this.buildExpression(exprNode) ?? this.createDummyLiteral(cst))
        : this.createDummyLiteral(cst);
      return {
        kind: "MockVerifyCallCountStatement",
        instancePath,
        expectedCount,
        sourceSpan: nodeToSourceSpan(cst),
      };
    }

    // MOCK_VERIFY_CALLED(instance.path)
    const qidNode = getFirstNode(children.qualifiedIdentifier);
    const instancePath = qidNode ? this.buildQualifiedIdentifier(qidNode) : [];
    return {
      kind: "MockVerifyCalledStatement",
      instancePath,
      sourceSpan: nodeToSourceSpan(cst),
    };
  }

  /**
   * Build an AssertCall from an assertCall CST node.
   */
  buildAssertCall(cst: CstNode): import("./ast.js").AssertCall {
    const children = cst.children as CstChildren;

    // Determine assert type from which token was consumed
    let assertType: import("./ast.js").AssertType;
    const tokenNames: Array<[string, import("./ast.js").AssertType]> = [
      ["ASSERT_EQ", "ASSERT_EQ"],
      ["ASSERT_NEQ", "ASSERT_NEQ"],
      ["ASSERT_TRUE", "ASSERT_TRUE"],
      ["ASSERT_FALSE", "ASSERT_FALSE"],
      ["ASSERT_GT", "ASSERT_GT"],
      ["ASSERT_LT", "ASSERT_LT"],
      ["ASSERT_GE", "ASSERT_GE"],
      ["ASSERT_LE", "ASSERT_LE"],
      ["ASSERT_NEAR", "ASSERT_NEAR"],
    ];
    let found = false;
    assertType = "ASSERT_EQ"; // default, overridden below
    for (const [tokenName, type] of tokenNames) {
      if (getFirstToken(children[tokenName])) {
        assertType = type;
        found = true;
        break;
      }
    }
    if (!found) {
      throw new Error("Unknown assert type");
    }

    // Collect all expression arguments
    const allArgs = getAllNodes(children.expression)
      .map((e) => this.buildExpression(e))
      .filter((e): e is import("./ast.js").Expression => e !== undefined);

    // Check for optional message (last STRING literal argument)
    let message: string | undefined;
    const lastArg = allArgs[allArgs.length - 1];
    const minArgs = this.getMinAssertArgs(assertType);
    if (
      lastArg &&
      allArgs.length > minArgs &&
      lastArg.kind === "LiteralExpression" &&
      lastArg.literalType === "STRING"
    ) {
      message = lastArg.rawValue.replace(/^'|'$/g, "");
      allArgs.pop();
    }

    const result: import("./ast.js").AssertCall = {
      kind: "AssertCall",
      assertType,
      args: allArgs,
      sourceSpan: nodeToSourceSpan(cst),
    };
    if (message !== undefined) {
      result.message = message;
    }
    return result;
  }

  /**
   * Returns the minimum required argument count for an assert type.
   */
  private getMinAssertArgs(assertType: import("./ast.js").AssertType): number {
    switch (assertType) {
      case "ASSERT_TRUE":
      case "ASSERT_FALSE":
        return 1;
      case "ASSERT_EQ":
      case "ASSERT_NEQ":
      case "ASSERT_GT":
      case "ASSERT_LT":
      case "ASSERT_GE":
      case "ASSERT_LE":
        return 2;
      case "ASSERT_NEAR":
        return 3;
    }
  }
}

/**
 * Build an AST from a CST.
 * Convenience function that creates a builder and builds the AST.
 * @param cst - The Chevrotain CST root node
 * @param fileName - Optional source file name to set on all sourceSpan.file fields
 */
export function buildAST(
  cst: CstNode,
  fileName?: string,
  globalConstants?: Record<string, number>,
): CompilationUnit {
  const builder = new ASTBuilder();
  // Seed the constant map with global constants (e.g., STRING_LENGTH, LIST_LENGTH)
  // so inline array dimensions like ARRAY[0..STRING_LENGTH] resolve correctly.
  if (globalConstants) {
    for (const [name, value] of Object.entries(globalConstants)) {
      builder.setGlobalConstant(name, value);
    }
  }
  const ast = builder.buildCompilationUnit(cst);
  if (fileName) {
    setFileOnSpans(ast, fileName);
  }
  return ast;
}

/**
 * Build a TestFile AST from a test file CST.
 * Convenience function that creates a builder and builds the test AST.
 * @param cst - The Chevrotain CST root node from parseTestSource()
 * @param fileName - The test file name
 */
export function buildTestAST(
  cst: CstNode,
  fileName: string,
): import("./ast.js").TestFile {
  const builder = new ASTBuilder();
  const testFile = builder.buildTestFile(cst);
  testFile.fileName = fileName;
  // Set file on all sourceSpan objects
  setFileOnSpans(testFile, fileName);
  return testFile;
}

/**
 * Recursively set the file field on every span in an AST: each node's sourceSpan and the bare spans some nodes keep,
 * such as a declaration's nameSpans and addressSpan.
 */
function setFileOnSpans(node: unknown, fileName: string): void {
  if (node === null || node === undefined || typeof node !== "object") return;

  const obj = node as Record<string, unknown>;
  if ("startLine" in obj && "file" in obj) {
    obj.file = fileName;
    return;
  }
  if (
    obj.sourceSpan &&
    typeof obj.sourceSpan === "object" &&
    "file" in (obj.sourceSpan as Record<string, unknown>)
  ) {
    (obj.sourceSpan as Record<string, unknown>).file = fileName;
  }

  for (const value of Object.values(obj)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        setFileOnSpans(item, fileName);
      }
    } else if (typeof value === "object" && value !== null) {
      setFileOnSpans(value, fileName);
    }
  }
}
