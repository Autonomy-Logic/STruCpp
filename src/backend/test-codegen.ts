// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * TestCodeGenerator — subclass of CodeGenerator for test main generation.
 *
 * Delegates all ST→C++ translation to the production codegen, adding only:
 * - "s." prefix for SETUP variables
 * - ".run()" invocation for program POUs
 * - POU type resolution from POUInfo metadata
 * - AST-aware type/signature generation via initFromAST()
 */

import type {
  Statement,
  Expression,
  FunctionCallExpression,
  CompilationUnit,
  FunctionDeclaration,
  TypeReference,
} from "../frontend/ast.js";
import type { POUInfo } from "./test-main-gen.js";
import { CodeGenerator } from "./codegen.js";
import type { CodeGenOptions } from "./codegen.js";

/** Emits a test-only statement; returns false to let the production generator handle it. */
export type TestStatementHandler = (stmt: Statement, indent: string) => boolean;

export class TestCodeGenerator extends CodeGenerator {
  private pouMap: Map<string, POUInfo>;
  private testStatementHandler: TestStatementHandler | undefined;
  private setupVarNames = new Set<string>();
  /** User-defined function names (upper case) — skip std registry for these */
  private userFunctionNames = new Set<string>();

  constructor(pous: POUInfo[], options: Partial<CodeGenOptions> = {}) {
    super(undefined, options);

    this.pouMap = new Map<string, POUInfo>();
    for (const pou of pous) {
      this.pouMap.set(pou.name.toUpperCase(), pou);
      if (pou.kind === "functionBlock") {
        this.knownFBTypes.add(pou.name.toUpperCase());
      }
      if (pou.kind === "program") {
        this.knownProgramTypes.add(pou.name.toUpperCase());
      }
      if (pou.kind === "function") {
        this.userFunctionNames.add(pou.name.toUpperCase());
      }
    }
  }

  /**
   * Populate known type sets from the AST, as CodeGenerator.generate() does
   * before emitting, so isUserDefinedType(), mapVarTypeToCpp(), in-out
   * write-back and shared-global access work in a TEST body. Call
   * setProjectModel() and registerLibraryArchives() first.
   */
  initFromAST(ast: CompilationUnit): void {
    this.prepareUnit(ast);
    for (const func of ast.functions) {
      this.userFunctionNames.add(func.name.toUpperCase());
    }
  }

  /**
   * Generate a function signature using production codegen methods.
   * Returns the C++ return type and parameter strings.
   */
  generateFunctionSignature(func: FunctionDeclaration): {
    returnType: string;
    params: string[];
  } {
    return {
      returnType: this.mapTypeRefToCpp(func.returnType),
      params: this.generateFunctionParams(func),
    };
  }

  /** Set names of SETUP variables that need "s." prefix. */
  setSetupVars(names: Iterable<string>): void {
    this.setupVarNames = new Set(names);
  }

  /** Clear SETUP variable tracking. */
  clearSetupVars(): void {
    this.setupVarNames.clear();
  }

  /**
   * Populate the scope's variable→type map for POU invocation detection. A
   * CONFIGURATION global not hidden by a test variable enters the scope as a
   * POU's VAR_EXTERNAL does: typed, and accessed through its GlobalVar.
   */
  setScopeFromVarTypes(varTypes: Map<string, string>): void {
    this.currentScopeVarTypes.clear();
    for (const [name, typeName] of varTypes) {
      this.currentScopeVarTypes.set(name.toUpperCase(), typeName);
    }
    this.currentScopeExternals.clear();
    for (const [name, typeName] of this.configurationGlobalTypes()) {
      if (!this.currentScopeVarTypes.has(name)) {
        this.currentScopeExternals.add(name);
        this.currentScopeVarTypes.set(name, typeName);
      }
    }
  }

  /** Brace initializer of an instance of `typeName`: the global pointers a PROGRAM with VAR_EXTERNAL takes, or "". */
  instanceInitializer(typeName: string): string {
    if (!this.knownProgramTypes.has(typeName.toUpperCase())) return "";
    const args = this.programInstanceArguments(typeName);
    return args.length > 0 ? `{${args.join(", ")}}` : "";
  }

  /** Statements that put every shared global back to its initial value. */
  globalResetStatements(): string[] {
    return this.sharedGlobalResetStatements();
  }

  /**
   * Resolve a dot-separated member access path, applying name mangling
   * where a member name collides with its type name in a class context.
   * E.g., ["CTRL", "SENSOR"] → "CTRL.SENSOR_" when SENSOR is type Sensor in Controller.
   */
  resolveMemberPath(path: string[], prefix: string): string {
    if (path.length === 0) return prefix;
    const parts: string[] = [];
    // First element is the root variable
    const rootName = path[0]!;
    parts.push(prefix + rootName);
    let currentType = this.currentScopeVarTypes.get(rootName.toUpperCase());

    for (let i = 1; i < path.length; i++) {
      const field = path[i]!;
      if (currentType && this.ast) {
        const memberType = this.resolveMemberType(currentType, field);
        // One rule, shared with the class definition and the debug table —
        // see member-mangling.ts.
        parts.push(
          this.needsFieldMangling(field, memberType, currentType)
            ? `${field}_`
            : field,
        );
        currentType = memberType;
      } else {
        parts.push(field);
      }
    }
    return parts.join(".");
  }

  /** Generate a C++ expression string from an AST Expression. */
  emitExpression(expr: Expression): string {
    return this.generateExpression(expr);
  }

  /** Generate a C++ expression and the declarations of the output temporaries it needs, to emit before it. */
  emitExpressionWithTemps(expr: Expression): { code: string; temps: string[] } {
    return this.generateCapturingTemps(expr);
  }

  /**
   * Generate C++ for a declaration's initial value, which unlike a plain
   * expression may be a structure initializer — that form needs the target's
   * C++ type to lower (see `generateInitializer`).
   */
  emitInitializer(
    expr: Expression,
    cppType: string,
    stTypeName: string | undefined,
  ): string {
    return this.generateInitializer(expr, cppType, stTypeName);
  }

  /** Generate C++ statement(s) and append to output buffer. */
  emitStatement(stmt: Statement, indent: string): void {
    this.generateStatement(stmt, indent);
  }

  /**
   * Set the handler for statements only a test body has (ASSERT_*, RETURN of the test function). It runs at any
   * nesting depth; returning true means it emitted the statement.
   */
  setTestStatementHandler(handler: TestStatementHandler | undefined): void {
    this.testStatementHandler = handler;
  }

  /** Append one line to the output buffer. */
  emitLine(line: string): void {
    this.emit(line);
  }

  protected override generateStatement(
    stmt: Statement,
    indent: string = "    ",
  ): void {
    if (this.testStatementHandler?.(stmt, indent) === true) return;
    super.generateStatement(stmt, indent);
  }

  /** Get the accumulated output lines. */
  getOutput(): string[] {
    return this.output;
  }

  /** Clear the accumulated output buffer. */
  clearOutput(): void {
    this.output.length = 0;
  }

  /**
   * Resolve a type to its C++ equivalent.
   * Accepts either a string type name or a TypeReference (preserving maxLength).
   * For POUs, maps to the C++ class name. For elementary types, delegates to base.
   */
  resolveType(typeOrName: TypeReference | string): string {
    if (typeof typeOrName === "string") {
      const pou = this.pouMap.get(typeOrName.toUpperCase());
      if (pou) return pou.cppClassName;
      return this.mapVarTypeToCpp(typeOrName);
    }
    const pou = this.pouMap.get(typeOrName.name.toUpperCase());
    if (pou) return pou.cppClassName;
    // Use mapTypeRefToCpp to handle inline array types (__INLINE_ARRAY_*)
    // with arrayDimensions and elementTypeName
    return this.mapTypeRefToCpp(typeOrName);
  }

  // --- Hook overrides ---

  protected override resolveVariableBaseName(name: string): string {
    if (this.setupVarNames.has(name)) {
      return `s.${name}`;
    }
    return name;
  }

  /**
   * Override function call generation to skip std registry for user-defined functions.
   * In test context, user-defined functions like Add() should not be mapped to standard
   * library ADD() because the std library templates expect IECVar-wrapped arguments.
   */
  protected override generateFunctionCallExpression(
    expr: FunctionCallExpression,
  ): string {
    if (this.userFunctionNames.has(expr.functionName.toUpperCase())) {
      const declared = this.generateDeclaredFunctionCall(expr);
      if (declared !== undefined) return declared;
      const args = expr.arguments
        .map((arg) => this.generateExpression(arg.value))
        .join(", ");
      return `${expr.functionName}(${args})`;
    }
    return super.generateFunctionCallExpression(expr);
  }

  protected override emitPOUCallLine(
    instanceName: string,
    rawName: string,
    indent: string,
  ): void {
    const varType = this.currentScopeVarTypes.get(rawName.toUpperCase());
    if (varType && this.knownProgramTypes.has(varType.toUpperCase())) {
      this.emit(`${indent}${instanceName}.run();`);
    } else {
      this.emit(`${indent}${instanceName}();`);
    }
  }
}
