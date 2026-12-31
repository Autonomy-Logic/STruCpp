// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Type Checker
 *
 * Performs type checking and type inference on the AST.
 * Validates IEC 61131-3 type rules and resolves types for expressions.
 *
 * Sub-Phase B: Walks all POUs and resolves every expression's type (sets resolvedType on AST nodes).
 * Sub-Phase C: Validates type rules (assignment compatibility, conditions, FOR vars, function args).
 */

import type {
  Expression,
  BinaryExpression,
  UnaryExpression,
  LiteralExpression,
  VariableExpression,
  Argument,
  FunctionCallExpression,
  MethodCallExpression,
  MethodDeclaration,
  PropertyDeclaration,
  IECType,
  ElementaryType,
  ReferenceType,
  StructType,
  CompilationUnit,
  FunctionBlockDeclaration,
  VarBlockType,
  FunctionDeclaration,
  Statement,
  VarBlock,
  VarDeclaration,
} from "../frontend/ast.js";
import type { SymbolTables, Scope } from "./symbol-table.js";
import type { StdFunctionRegistry } from "./std-function-registry.js";
import type { CompileError } from "../types.js";
import {
  ELEMENTARY_TYPES,
  isTypeInCategory as _isTypeInCategory,
  isAssignable as _isAssignable,
  isNarrowingConversion,
  matchesConstraint,
  getCommonType,
  resolveFieldType,
  resolveArrayElementType,
  typeName as typeNameUtil,
  isGenericGroupType,
  canonicalElementaryName,
  resolveAccessType,
  resolveArrayElementAccessType,
  resolveFieldDeclaration,
  parseConversionName,
  type AccessLookup,
  type AccessType,
} from "./type-utils.js";
import { bareVariableNames, lineageMembers, stripEnEno } from "../ast-utils.js";
import {
  bindCallArguments,
  declaredCallParams,
  functionParamRequired,
  instanceSignature,
  stdFunctionBinding,
  variadicAfterLastParam,
  type BindResult,
  type CallParamDirection,
  type DeclaredCallParam,
} from "./call-binding.js";
import {
  fbLineage,
  fbLineageNames,
  functionBlockLookup,
  type FunctionBlockLookup,
} from "./fb-lineage.js";

// Re-export from type-utils for backward compatibility
export { ELEMENTARY_TYPES, TYPE_CATEGORIES } from "./type-utils.js";
export type { TypeCategory } from "./type-utils.js";

// =============================================================================
// IEC 61131-3 date/time arithmetic helpers
// =============================================================================

/** Typed-literal prefixes that cannot carry a negative value. */
const UNSIGNED_LITERAL_TYPES: ReadonlySet<string> = new Set([
  "USINT",
  "UINT",
  "UDINT",
  "ULINT",
  "BYTE",
  "WORD",
  "DWORD",
  "LWORD",
]);

/** True when the operand type is one of the absolute-time types. */
function isInstantType(t: IECType): boolean {
  if (t.typeKind !== "elementary") return false;
  const name = canonicalElementaryName((t as ElementaryType).name);
  return name === "DT" || name === "DATE" || name === "TOD";
}

/** True when the operand type is the duration type (TIME). */
function isDurationType(t: IECType): boolean {
  if (t.typeKind !== "elementary") return false;
  return (t as ElementaryType).name === "TIME";
}

/** True when the operand pair maps to a recognised date/time arithmetic
 *  rule from IEC 61131-3 §6.6.2.2 — instant minus instant, or instant
 *  ± duration. Anything else (DT * 2, TIME / DT, …) falls through to
 *  the normal arithmetic path so we don't widen the rule beyond what
 *  the standard sanctions. */
function isDateTimeArithmetic(
  left: IECType,
  right: IECType,
  op: string,
): boolean {
  const leftIsInstant = isInstantType(left);
  const rightIsInstant = isInstantType(right);
  const leftIsTime = isDurationType(left);
  const rightIsTime = isDurationType(right);

  // instant - instant → TIME (duration). Both must be the same instant
  // type per the standard (DT - TOD is meaningless).
  if (op === "-" && leftIsInstant && rightIsInstant) {
    return (
      canonicalElementaryName((left as ElementaryType).name) ===
      canonicalElementaryName((right as ElementaryType).name)
    );
  }
  // instant ± duration → instant (offset)
  if (leftIsInstant && rightIsTime) return true;
  // duration + instant → instant (commutative addition only)
  if (op === "+" && leftIsTime && rightIsInstant) return true;
  return false;
}

/** Resolves the result type for a recognised date/time arithmetic pair.
 *  Pre-condition: isDateTimeArithmetic returned true for the same args. */
function resolveDateTimeArithmetic(
  left: IECType,
  right: IECType,
  op: string,
): IECType | undefined {
  const leftIsInstant = isInstantType(left);
  const rightIsInstant = isInstantType(right);

  if (op === "-" && leftIsInstant && rightIsInstant) {
    return ELEMENTARY_TYPES["TIME"];
  }
  // instant ± duration: result keeps the instant type.
  if (leftIsInstant) return left;
  // duration + instant (commutative): result is the instant type.
  if (rightIsInstant) return right;
  return undefined;
}

// =============================================================================
// Type Checker
// =============================================================================

const REFERENCE_LEVEL_TEXT: Record<string, string> = {
  ref_to: "REF_TO",
  reference_to: "REFERENCE TO",
  pointer_to: "POINTER TO",
};

/** `REF_TO REF_TO INT` for a declared reference shape. */
function describeReferenceShape(shape: {
  chain: string[];
  base: string;
}): string {
  return [...shape.chain.map((k) => REFERENCE_LEVEL_TEXT[k] ?? k), shape.base]
    .join(" ")
    .toUpperCase();
}

/**
 * Type checker for IEC 61131-3 programs.
 */
/** `NULL` or `0`: the only initializers a pointer or reference keeps (it starts null anyway). */
function isNullInitializer(expr: Expression): boolean {
  return (
    expr.kind === "LiteralExpression" &&
    (expr.literalType === "NULL" || expr.value === 0)
  );
}

/** The reference levels and target type of a declared type; undefined for an array. */
function referenceShapeOf(
  type: AccessType,
): { chain: string[]; base: string } | undefined {
  if (type.arrayDimensions) return undefined;
  const chain =
    type.referenceChain ??
    (type.referenceKind !== undefined && type.referenceKind !== "none"
      ? [type.referenceKind]
      : []);
  return { chain, base: type.name };
}

/**
 * A call bound to its callee's parameters: the declared type of each input and in-out the checker knows, and the
 * wording of the diagnostics a callee kind words its own way.
 */
interface BoundCall {
  result: BindResult;
  types: ReadonlyMap<string, AccessType>;
  missingMessage?: (name: string) => string;
  unknownMessage?: (name: string) => string;
}

/** Declared types of the inputs and in-outs among `params`, by upper-cased name. */
function parameterTypes(
  params: readonly DeclaredCallParam[],
): Map<string, AccessType> {
  return new Map(
    params
      .filter((p) => p.direction !== "output")
      .map((p) => [p.name, p.declaration.type]),
  );
}

/** What {@link TypeChecker.declaredMembers} found for a type. */
interface DeclaredMembers {
  kind: "functionBlock" | "struct" | "interface";
  vars: Map<string, VarBlockType>;
  callables: Set<string>;
  /** False when some members are unknown, so a missing one is not an error. */
  complete: boolean;
}

export class TypeChecker {
  private errors: CompileError[] = [];
  private warnings: CompileError[] = [];
  private ast: CompilationUnit | undefined;
  private fbLookup: FunctionBlockLookup = () => undefined;
  /** The function block whose body, method or property is being checked. */
  private currentFB: FunctionBlockDeclaration | undefined;

  constructor(
    private symbolTables: SymbolTables,
    private stdRegistry?: StdFunctionRegistry,
  ) {}

  /**
   * Check types for a complete compilation unit.
   * Walks all POUs, resolves expression types, and validates type rules.
   */
  check(ast: CompilationUnit): {
    errors: CompileError[];
    warnings: CompileError[];
  } {
    this.errors = [];
    this.warnings = [];
    this.ast = ast;
    this.fbLookup = functionBlockLookup(ast, this.symbolTables);

    // Walk all programs
    for (const prog of ast.programs) {
      const scope = this.symbolTables.getProgramScope(prog.name);
      if (scope) {
        this.checkVarBlocks(prog.varBlocks, scope);
        this.checkStatements(prog.body, scope);
      }
    }

    // Walk all functions
    for (const func of ast.functions) {
      const scope = this.symbolTables.getFunctionScope(func.name);
      if (scope) {
        this.checkVarBlocks(func.varBlocks, scope);
        this.checkStatements(func.body, scope);
      }
    }

    // Walk all function blocks
    for (const fb of ast.functionBlocks) {
      const scope = this.symbolTables.getFBScope(fb.name);
      this.currentFB = fb;
      if (scope) {
        // FB body
        this.checkVarBlocks(fb.varBlocks, scope);
        this.checkStatements(fb.body, scope);

        // Method bodies (use method scope for local variable resolution)
        for (const method of fb.methods) {
          const methodScope = this.symbolTables.getMethodScope(
            fb.name,
            method.name,
          );
          this.checkVarBlocks(method.varBlocks, methodScope ?? scope);
          this.checkStatements(method.body, methodScope ?? scope);
        }

        // Property getter/setter bodies
        for (const prop of fb.properties) {
          if (prop.getter) this.checkStatements(prop.getter, scope);
          if (prop.setter) this.checkStatements(prop.setter, scope);
        }
      }
    }
    this.currentFB = undefined;

    return {
      errors: this.errors,
      warnings: this.warnings,
    };
  }

  /**
   * Check the statements of a TEST, SETUP or TEARDOWN body as a POU body is checked, `scope` holding its variables.
   * `ast` is the compiled source the test runs against, when known.
   */
  checkTestBody(
    stmts: Statement[],
    scope: Scope,
    ast: CompilationUnit | undefined,
  ): { errors: CompileError[]; warnings: CompileError[] } {
    this.errors = [];
    this.warnings = [];
    this.ast = ast;
    this.fbLookup = functionBlockLookup(ast, this.symbolTables);
    this.currentFB = undefined;
    this.checkStatements(stmts, scope);
    return { errors: this.errors, warnings: this.warnings };
  }

  // ===========================================================================
  // Expression Type Resolution (Sub-Phase B)
  // ===========================================================================

  /**
   * Resolve the type of an expression, setting resolvedType on the AST node.
   * Public so codegen can call it for standalone expressions.
   */
  resolveExprType(expr: Expression, scope: Scope): IECType | undefined {
    const type = this.inferType(expr, scope);
    if (type) {
      expr.resolvedType = type;
    }
    return type;
  }

  /**
   * Resolve a struct/FB/program field's declared type name, consulting the local
   * compilation unit first and then the dependency libraries' symbol entries.
   *
   * The members of an FB whose type is defined in an imported `.stlib` (e.g.
   * `rmp : _RMP_NEXT` where `_RMP_NEXT` lives in oscat-basic) are not in the local
   * AST, so the AST-only `resolveFieldType` returns undefined for `rmp.DN`. That
   * left the member access untyped, which only surfaced as a hard error when an
   * overloaded bitwise std-function (e.g. `NOT`/`OR` from the IEC functions library)
   * propagated the missing type as the generic `ANY_BIT` into a condition. Falling
   * back to the FB symbol's registered inputs/outputs/inouts/locals fixes the root
   * cause: `rmp.DN` now resolves to its real `BOOL` type.
   */
  private resolveFieldTypeAnywhere(
    typeName: string,
    fieldName: string,
  ): string | undefined {
    if (this.ast) {
      const local = resolveFieldType(typeName, fieldName, this.ast);
      if (local) return local;
    }
    const fb = this.symbolTables.lookupFunctionBlock(typeName);
    if (fb) {
      const fu = fieldName.toUpperCase();
      for (const m of [
        ...fb.inputs,
        ...fb.outputs,
        ...fb.inouts,
        ...fb.locals,
      ]) {
        if (m.name.toUpperCase() === fu) return m.declaration?.type?.name;
      }
    }
    // Dependency struct types: their member types are carried on the registered
    // StructType (e.g. CONSTANTS_MATH.PI), so `MATH.PI` resolves to REAL.
    const ty = this.symbolTables.lookupType(typeName);
    if (ty?.resolvedType?.typeKind === "struct") {
      const fu = fieldName.toUpperCase();
      for (const [fname, ftype] of (ty.resolvedType as StructType).fields) {
        if (fname.toUpperCase() === fu) {
          return (ftype as { name?: string }).name;
        }
      }
    }
    return undefined;
  }

  /**
   * Resolve a type *name* to its IECType: an elementary type, else a registered
   * type (struct/FB/enum from the local AST or a dependency library), else a
   * minimal elementary placeholder. Using the registered type (rather than always
   * wrapping the name in a placeholder elementary) keeps member/array-element
   * access consistent with how a variable's declared type resolves — otherwise
   * `event := prog[pos]` where both are a library struct would compare a real
   * StructType against a placeholder elementary and be wrongly rejected.
   */
  private resolveNamedType(name: string): IECType {
    return (
      ELEMENTARY_TYPES[name.toUpperCase()] ??
      this.symbolTables.lookupType(name)?.resolvedType ??
      ({ typeKind: "elementary", name, sizeBits: 0 } as ElementaryType)
    );
  }

  /**
   * Infer the type of an expression.
   */
  inferType(expr: Expression, scope: Scope): IECType | undefined {
    switch (expr.kind) {
      case "LiteralExpression":
        return this.inferLiteralType(expr);
      case "VariableExpression":
        return this.inferVariableType(expr, scope);
      case "BinaryExpression":
        return this.inferBinaryType(expr, scope);
      case "UnaryExpression":
        return this.inferUnaryType(expr, scope);
      case "FunctionCallExpression":
        return this.inferFunctionCallType(expr, scope);
      case "MethodCallExpression":
        return this.inferMethodCallType(expr, scope);
      case "ParenthesizedExpression": {
        const inner = this.inferType(expr.expression, scope);
        if (inner) expr.resolvedType = inner;
        return inner;
      }
      case "RefExpression": {
        const operandType = this.resolveExprType(expr.operand, scope);
        if (operandType) {
          const refType: ReferenceType = {
            typeKind: "reference",
            referencedType: operandType,
            isImplicitDeref: false,
          };
          expr.resolvedType = refType;
          return refType;
        }
        return undefined;
      }
      case "DrefExpression": {
        const operandType = this.resolveExprType(expr.operand, scope);
        if (operandType?.typeKind === "reference") {
          const derefType = (operandType as ReferenceType).referencedType;
          expr.resolvedType = derefType;
          return derefType;
        }
        return undefined;
      }
      case "NewExpression": {
        const allocType =
          ELEMENTARY_TYPES[expr.allocationType.name.toUpperCase()];
        if (allocType) {
          const refType: ReferenceType = {
            typeKind: "reference",
            referencedType: allocType,
            isImplicitDeref: false,
          };
          expr.resolvedType = refType;
          return refType;
        }
        return undefined;
      }
      case "ArrayLiteralExpression": {
        // Array literals don't have an inherent type — they get their type from the assignment target
        return undefined;
      }
      default:
        return undefined;
    }
  }

  /**
   * Infer type of a literal expression.
   */
  private inferLiteralType(expr: LiteralExpression): IECType | undefined {
    if (expr.typePrefix) {
      const prefixType = ELEMENTARY_TYPES[expr.typePrefix.toUpperCase()];
      const payload = expr.rawValue.substring(expr.rawValue.indexOf("#") + 1);
      if (
        payload.startsWith("-") &&
        UNSIGNED_LITERAL_TYPES.has(expr.typePrefix.toUpperCase())
      ) {
        this.addError(
          `Constant '${expr.rawValue}' is out of range for type ${expr.typePrefix.toUpperCase()}`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
      if (prefixType) {
        expr.resolvedType = prefixType;
        return prefixType;
      }
    }
    let type: IECType | undefined;
    switch (expr.literalType) {
      case "BOOL":
        type = ELEMENTARY_TYPES["BOOL"];
        break;
      case "INT":
        type = ELEMENTARY_TYPES["INT"];
        break;
      case "REAL":
        type = ELEMENTARY_TYPES["REAL"];
        break;
      case "STRING":
        type = ELEMENTARY_TYPES["STRING"];
        break;
      case "WSTRING":
        type = ELEMENTARY_TYPES["WSTRING"];
        break;
      case "TIME":
        type = ELEMENTARY_TYPES["TIME"];
        break;
      case "DATE":
        type = ELEMENTARY_TYPES["DATE"];
        break;
      case "TIME_OF_DAY":
        type = ELEMENTARY_TYPES["TIME_OF_DAY"];
        break;
      case "DATE_AND_TIME":
        type = ELEMENTARY_TYPES["DATE_AND_TIME"];
        break;
      case "NULL":
        return undefined;
      default:
        return undefined;
    }
    if (type) expr.resolvedType = type;
    return type;
  }

  /**
   * Infer type of a variable expression, including access chain resolution. An instance path or a global of an
   * `instance_paths` POU starts at its root variable's declared type.
   */
  private inferVariableType(
    expr: VariableExpression,
    scope: Scope,
  ): IECType | undefined {
    let currentType: IECType | undefined;
    let currentTypeName: string | undefined;
    let steps = expr.accessChain;
    const path = expr.instancePath;
    if (path !== undefined) {
      currentTypeName = path.rootType.name;
      currentType = this.resolveNamedType(path.rootType.name);
      steps = (expr.accessChain ?? []).slice(path.consumed);
    } else {
      const symbol = scope.lookup(expr.name);
      if (symbol === undefined) {
        // Don't report error here — Pass 3 undeclared-variable check handles this
        return undefined;
      }

      if (symbol.kind !== "variable" && symbol.kind !== "constant") {
        return undefined;
      }

      currentType = symbol.type;

      if (currentType?.typeKind === "elementary") {
        currentTypeName = (currentType as ElementaryType).name;
      } else if (currentType) {
        // For non-elementary types, use the declaration type name
        currentTypeName = symbol.declaration?.type?.name;
      }
    }

    // Resolve access chain (accessChain is the preferred path)
    if (steps && (steps.length > 0 || path !== undefined) && this.ast) {
      for (const step of steps) {
        if (!currentTypeName) break;

        if (step.kind === "field") {
          // Resolve struct/FB field (local AST + dependency-library FB members)
          const fieldType = this.resolveFieldTypeAnywhere(
            currentTypeName,
            step.name,
          );
          if (fieldType) {
            currentTypeName = fieldType;
            currentType = this.resolveNamedType(fieldType);
          } else {
            // Check if it's a numeric bit access (e.g., var.0)
            if (/^\d+$/.test(step.name)) {
              currentType = ELEMENTARY_TYPES["BOOL"];
              currentTypeName = "BOOL";
            } else {
              this.reportMissingMember(currentTypeName, step.name, expr);
              currentType = undefined;
              currentTypeName = undefined;
            }
          }
        } else if (step.kind === "subscript") {
          // Resolve array element type
          const elemType = resolveArrayElementType(currentTypeName, this.ast);
          if (elemType) {
            currentTypeName = elemType;
            currentType = this.resolveNamedType(elemType);
          } else {
            currentType = undefined;
            currentTypeName = undefined;
          }
          // Also resolve the index expressions
          for (const idx of step.indices) {
            this.resolveExprType(idx, scope);
          }
        } else if (step.kind === "dereference") {
          if (currentType?.typeKind === "reference") {
            currentType = (currentType as ReferenceType).referencedType;
            if (currentType.typeKind === "elementary") {
              currentTypeName = (currentType as ElementaryType).name;
            }
          } else {
            currentType = undefined;
            currentTypeName = undefined;
          }
        }
      }
    } else if (this.ast) {
      // Fallback: use legacy fieldAccess + subscripts
      // Resolve subscripts (array indexing on the base variable)
      if (expr.subscripts.length > 0 && currentTypeName) {
        for (const sub of expr.subscripts) {
          this.resolveExprType(sub, scope);
        }
        const elemType = resolveArrayElementType(currentTypeName, this.ast);
        if (elemType) {
          currentTypeName = elemType;
          currentType = this.resolveNamedType(elemType);
        }
      }

      // Resolve field access chain
      if (expr.fieldAccess.length > 0 && currentTypeName) {
        for (const field of expr.fieldAccess) {
          if (!currentTypeName) break;

          if (/^\d+$/.test(field)) {
            // Bit access
            currentType = ELEMENTARY_TYPES["BOOL"];
            currentTypeName = "BOOL";
          } else {
            const fieldType = this.resolveFieldTypeAnywhere(
              currentTypeName,
              field,
            );
            if (fieldType) {
              currentTypeName = fieldType;
              currentType = this.resolveNamedType(fieldType);
            } else {
              this.reportMissingMember(currentTypeName, field, expr);
              currentType = undefined;
              currentTypeName = undefined;
            }
          }
        }
      }

      // Handle dereference
      if (expr.isDereference && currentType?.typeKind === "reference") {
        currentType = (currentType as ReferenceType).referencedType;
      }
    }

    if (currentType) {
      expr.resolvedType = currentType;
    }
    return currentType;
  }

  /**
   * Infer type of a binary expression.
   */
  private inferBinaryType(
    expr: BinaryExpression,
    scope: Scope,
  ): IECType | undefined {
    const leftType = this.resolveExprType(expr.left, scope);
    const rightType = this.resolveExprType(expr.right, scope);

    if (leftType === undefined || rightType === undefined) {
      return undefined;
    }

    let type: IECType | undefined;

    // Comparison operators always return BOOL
    if (["=", "<>", "<", ">", "<=", ">="].includes(expr.operator)) {
      type = ELEMENTARY_TYPES["BOOL"];
    }
    // Logical operators return BOOL
    else if (["AND", "OR", "XOR"].includes(expr.operator)) {
      type = ELEMENTARY_TYPES["BOOL"];
    }
    // IEC 61131-3 date/time arithmetic (table 30 of the standard).
    // Date types are int64_t aliases at the C++ level so the operator-
    // overload returns IECVar<int64_t>, but the *semantic* result type
    // depends on the operands:
    //   DT/DATE/TOD - DT/DATE/TOD = TIME   (duration between two instants)
    //   DT/DATE/TOD ± TIME       = DT/DATE/TOD (instant offset)
    // Without these rules the type checker collapses DT - DT to DT,
    // which then refuses assignment to a TIME variable (the natural use
    // of the difference). This breaks RTC-style code that captures an
    // offset between two datetimes — including the Additional Function
    // Blocks library's RTC FB and any user code doing date arithmetic.
    else if (
      ["+", "-"].includes(expr.operator) &&
      isDateTimeArithmetic(leftType, rightType, expr.operator)
    ) {
      type = resolveDateTimeArithmetic(leftType, rightType, expr.operator);
    }
    // Arithmetic operators return the "wider" type
    else if (["+", "-", "*", "/", "MOD", "**"].includes(expr.operator)) {
      type = getCommonType(leftType, rightType) ?? leftType;
    } else {
      type = leftType;
    }

    if (type) expr.resolvedType = type;
    return type;
  }

  /**
   * Infer type of a unary expression.
   */
  private inferUnaryType(
    expr: UnaryExpression,
    scope: Scope,
  ): IECType | undefined {
    const operandType = this.resolveExprType(expr.operand, scope);

    if (operandType === undefined) {
      return undefined;
    }

    let type: IECType | undefined;
    if (expr.operator === "NOT") {
      // NOT preserves the operand type for bit types (NOT BYTE returns BYTE)
      type = operandType;
    } else {
      // Unary + and - preserve the operand type
      type = operandType;
    }

    if (type) expr.resolvedType = type;
    return type;
  }

  /**
   * Infer type of a function call expression.
   */
  private inferFunctionCallType(
    expr: FunctionCallExpression,
    scope: Scope,
  ): IECType | undefined {
    // Resolve argument expressions
    for (const arg of expr.arguments) {
      this.resolveExprType(arg.value, scope);
    }

    const nameUpper = expr.functionName.toUpperCase();

    const dotted = this.dottedMethodCall(expr, scope);
    if (dotted !== undefined) {
      if (dotted.returnType) expr.resolvedType = dotted.returnType;
      return dotted.returnType;
    }

    const ownMethod =
      this.currentFB !== undefined
        ? this.findMethod(this.currentFB.name, expr.functionName)
        : undefined;
    if (ownMethod !== undefined && this.currentFB !== undefined) {
      this.checkMethodArguments(this.currentFB.name, ownMethod, expr);
      const returnType = ownMethod.returnType
        ? this.resolveNamedType(ownMethod.returnType.name)
        : undefined;
      if (returnType) expr.resolvedType = returnType;
      return returnType;
    }

    const call = this.bindFunctionCall(expr, scope);
    if (call !== undefined) {
      this.validateReferenceArguments(call, scope);
      this.reportBinding(call);
      this.validateInterfaceArguments(call);
    }
    const firstArgType = call?.result.slots[0]?.value.resolvedType;

    // Check user-defined functions in symbol tables
    const funcSymbol = this.symbolTables.lookupFunction(expr.functionName);
    if (funcSymbol !== undefined) {
      let returnType = funcSymbol.returnType;
      // Overloaded standard functions are published in the builtin stdlib
      // manifest with their generic return *constraint* (e.g. NOT -> ANY_BIT,
      // ADD -> ANY_NUM). When the IEC signature says the result type matches
      // the first argument, refine that generic to the concrete operand type
      // so downstream checks see a real type — e.g. NOT(BOOL) -> BOOL, which
      // the EN-input check (and bit/num operand rules) require.
      if (returnType && isGenericGroupType(returnType) && this.stdRegistry) {
        const desc = this.stdRegistry.lookup(nameUpper);
        if (desc?.returnMatchesFirstParam === true && firstArgType) {
          returnType = firstArgType;
        }
      }
      expr.resolvedType = returnType;
      return returnType;
    }

    // Validate standard function argument types (after resolving args)
    this.validateFunctionCallArgs(expr, call);

    const enumConv = parseConversionName(nameUpper);
    if (enumConv) {
      const target = this.enumTypeOf(enumConv.target);
      if (target) {
        expr.resolvedType = target;
        return target;
      }
      const source = enumConv.source;
      const elementary = ELEMENTARY_TYPES[enumConv.target];
      if (source !== undefined && this.enumTypeOf(source) && elementary) {
        expr.resolvedType = elementary;
        return elementary;
      }
    }

    // Check standard function registry for return type
    if (this.stdRegistry) {
      // Check conversion functions (e.g., INT_TO_REAL → REAL)
      const conv = this.stdRegistry.resolveConversion(nameUpper);
      if (conv) {
        const retType = ELEMENTARY_TYPES[conv.toType.toUpperCase()];
        if (retType) {
          expr.resolvedType = retType;
          return retType;
        }
      }

      // Check standard functions
      const desc = this.stdRegistry.lookup(nameUpper);
      if (desc) {
        // Specific return type
        if (desc.specificReturnType) {
          const retType =
            ELEMENTARY_TYPES[desc.specificReturnType.toUpperCase()];
          if (retType) {
            expr.resolvedType = retType;
            return retType;
          }
        }
        if (desc.returnMatchesFirstParam && firstArgType) {
          expr.resolvedType = firstArgType;
          return firstArgType;
        }
      }
    }

    // Could be a function block invocation (treated as statement, no return)
    const fbInstance = scope.lookup(expr.functionName);
    if (fbInstance?.kind === "variable") {
      return undefined;
    }

    // Check if it's a standard function even without the registry
    // (the function might be known via the symbol table from library loading)
    const globalSymbol = this.symbolTables.globalScope.lookup(
      expr.functionName,
    );
    if (globalSymbol?.kind === "functionBlock") {
      return undefined; // FB invocation, no direct return type
    }

    // Unknown function — don't error here, the undeclared-variable pass handles this
    return undefined;
  }

  /**
   * Infer type of a method call expression (e.g., fb.method(args)).
   */
  private inferMethodCallType(
    expr: MethodCallExpression,
    scope: Scope,
  ): IECType | undefined {
    // Resolve the object expression
    const objType = this.resolveExprType(expr.object, scope);

    // Resolve argument expressions
    for (const arg of expr.arguments) {
      this.resolveExprType(arg.value, scope);
    }

    if (!objType || !this.ast) return undefined;

    // Get the type name for the object
    let objTypeName: string | undefined;
    if (objType.typeKind === "elementary") {
      objTypeName = (objType as ElementaryType).name;
    } else if (expr.object.kind === "VariableExpression") {
      const sym = scope.lookup(expr.object.name);
      if (sym?.kind === "variable") {
        objTypeName = sym.declaration?.type?.name;
      }
    }

    if (!objTypeName) return undefined;

    const returnType = this.methodReturnType(
      objTypeName,
      expr.methodName,
      expr,
    );
    if (returnType) expr.resolvedType = returnType;
    return returnType;
  }

  /**
   * `inst.M(...)`, `THIS.M(...)` or `SUPER.M(...)` parsed as a dotted call:
   * the method's return type, or undefined (inside the result) when the
   * prefix is not an instance, THIS or SUPER, so the name is not a method call.
   */
  private dottedMethodCall(
    expr: FunctionCallExpression,
    scope: Scope,
  ): { returnType: IECType | undefined } | undefined {
    const dot = expr.functionName.indexOf(".");
    if (dot <= 0) return undefined;
    const prefix = expr.functionName.substring(0, dot);
    const method = expr.functionName.substring(dot + 1);
    if (method.includes(".")) return undefined;
    let ownerType: string | undefined;
    switch (prefix.toUpperCase()) {
      case "THIS":
        ownerType = this.currentFB?.name;
        break;
      case "SUPER":
        ownerType = this.currentFB?.extends;
        break;
      default: {
        const sym = scope.lookup(prefix);
        if (sym?.kind !== "variable") return undefined;
        ownerType = sym.declaration?.type?.name;
      }
    }
    if (ownerType === undefined) return { returnType: undefined };
    return { returnType: this.methodReturnType(ownerType, method, expr) };
  }

  /** Return type of `typeName.methodName`; reports a method the type does not have. */
  private methodReturnType(
    typeName: string,
    methodName: string,
    at: Expression,
  ): IECType | undefined {
    const method = this.findMethod(typeName, methodName);
    if (method !== undefined && "arguments" in at) {
      this.checkMethodArguments(typeName, method, at);
    }
    if (method === undefined) {
      if (this.declaredMembers(typeName)?.complete === true) {
        this.addError(
          `'${typeName}' has no method '${methodName}'`,
          at.sourceSpan.startLine,
          at.sourceSpan.startCol,
          at.sourceSpan.file,
        );
      }
      return undefined;
    }
    if (!method.returnType) return undefined;
    return this.resolveNamedType(method.returnType.name);
  }

  /**
   * Binds a method call and checks it: interface-typed inputs, then the binding diagnostics. A call must supply every
   * VAR_IN_OUT (IEC 61131-3), every input whose default is not constant, and, for a method of a library block or
   * interface, every input whose declaration in the library has no initial value. A local method's input without one
   * takes its type's default.
   */
  private checkMethodArguments(
    typeName: string,
    method: MethodDeclaration,
    at: Expression & { arguments: Argument[] },
  ): void {
    const members = lineageMembers(
      fbLineage(typeName, this.fbLookup),
    ).variables;
    const constantDefault = (d: VarDeclaration): boolean =>
      d.initialValue === undefined ||
      ![...bareVariableNames(d.initialValue)].some((v) => members.has(v));
    const fromLibrary = this.isLibraryMethod(typeName, method);
    const params = declaredCallParams(
      method.varBlocks,
      (d, direction) =>
        direction === "inout" ||
        (direction === "input" &&
          (!constantDefault(d) ||
            (fromLibrary && d.initialValue === undefined))),
    );
    const byName = new Map(params.map((p) => [p.name, p]));
    const methodName = method.name.toUpperCase();
    const call: BoundCall = {
      result: bindCallArguments(
        params,
        stripEnEno(at.arguments),
        at.sourceSpan,
        { calleeLabel: `method '${methodName}'` },
      ),
      types: parameterTypes(params),
      missingMessage: (name) => {
        const p = byName.get(name);
        const what =
          p?.direction === "inout"
            ? `its in-out argument '${name}'`
            : p === undefined || constantDefault(p.declaration)
              ? `input '${name}': the library declares no default for it`
              : `input '${name}': its default is not constant`;
        return `'${methodName}' is missing ${what}`;
      },
    };
    this.validateInterfaceArguments(call);
    this.reportBinding(call);
  }

  /** Whether a method found on `typeName` is declared by a linked library rather than by this unit. */
  private isLibraryMethod(
    typeName: string,
    method: MethodDeclaration,
  ): boolean {
    const owner = fbLineage(typeName, this.fbLookup).find((fb) =>
      fb.methods.includes(method),
    );
    if (owner !== undefined) {
      return this.ast?.functionBlocks.includes(owner) !== true;
    }
    return (
      this.ast?.interfaces.find((i) => i.methods.includes(method))?.library !==
      undefined
    );
  }

  /** A method of a function block's lineage, or of an interface and the interfaces it extends. */
  private findMethod(
    typeName: string,
    methodName: string,
  ): MethodDeclaration | undefined {
    const upper = methodName.toUpperCase();
    const named = (m: MethodDeclaration): boolean =>
      m.name.toUpperCase() === upper;
    for (const fb of fbLineage(typeName, this.fbLookup)) {
      const method = fb.methods.find(named);
      if (method) return method;
    }
    const pending = [typeName.toUpperCase()];
    const seen = new Set<string>();
    for (let name = pending.pop(); name; name = pending.pop()) {
      if (seen.has(name)) continue;
      seen.add(name);
      const iface = this.ast?.interfaces.find(
        (i) => i.name.toUpperCase() === name,
      );
      const method = iface?.methods.find(named);
      if (method) return method;
      for (const e of iface?.extends ?? []) pending.push(e.toUpperCase());
    }
    return undefined;
  }

  // ===========================================================================
  // Statement Type Validation (Sub-Phase C)
  // ===========================================================================

  /**
   * Walk variable declarations and validate every initialiser against the
   * declared type. Without this pass, nonsense like `WSTRING := 'foo'`
   * (STRING literal into a WSTRING variable) reaches codegen unchecked,
   * surfacing as a confusing C++ "no matching function for call to
   * IECWStringVar(const char[N])" instead of a proper IEC type error
   * pointing at the declaration.
   *
   * The check delegates to the same `validateAssignment` used for
   * assignment statements — no separate compatibility rules — so anything
   * the standard considers an implicit assignment also passes here.
   */
  private checkVarBlocks(blocks: VarBlock[], scope: Scope): void {
    for (const block of blocks) {
      for (const decl of block.declarations) {
        if (!decl.initialValue) continue;
        const outerKind = decl.type.referenceKind;
        if (
          (outerKind === "ref_to" || outerKind === "pointer_to") &&
          !isNullInitializer(decl.initialValue)
        ) {
          const kindText = outerKind === "ref_to" ? "REF_TO" : "POINTER TO";
          this.addError(
            `${kindText} initializers are not supported; assign '${decl.names[0] ?? ""}' in the body instead`,
            decl.initialValue.sourceSpan.startLine,
            decl.initialValue.sourceSpan.startCol,
            decl.initialValue.sourceSpan.file,
          );
          continue;
        }
        const targetType = ELEMENTARY_TYPES[decl.type.name.toUpperCase()];
        if (!targetType) continue; // Non-elementary types — handled elsewhere
        const valueType = this.resolveExprType(decl.initialValue, scope);
        if (!valueType) continue;
        this.validateAssignment(
          targetType,
          valueType,
          // Synthetic VariableExpression for the diagnostic anchor: gives
          // validateAssignment a target.name to mention in the error.
          {
            kind: "VariableExpression",
            sourceSpan: decl.sourceSpan,
            name: decl.names[0] ?? "<unnamed>",
            fieldAccess: [],
            subscripts: [],
            isDereference: false,
          },
          decl.initialValue,
        );
      }
    }
  }

  /**
   * Walk statements, resolve all sub-expressions, and validate type rules.
   */
  /** Number of FOR, WHILE and REPEAT bodies enclosing the statement being checked. */
  private loopDepth = 0;

  private checkLoopBody(stmts: Statement[], scope: Scope): void {
    this.loopDepth++;
    try {
      this.checkStatements(stmts, scope);
    } finally {
      this.loopDepth--;
    }
  }

  private checkStatements(stmts: Statement[], scope: Scope): void {
    for (const stmt of stmts) {
      this.checkStatement(stmt, scope);
    }
  }

  private checkStatement(stmt: Statement, scope: Scope): void {
    switch (stmt.kind) {
      case "AssignmentStatement": {
        const targetType = this.resolveExprType(stmt.target, scope);
        const valueType = this.resolveExprType(stmt.value, scope);
        const errorsBefore = this.errors.length;
        if (this.isPointerTargetFromAddress(stmt.target, valueType, scope)) {
          this.warnUnrelatedAddress(stmt.target, stmt.value, scope);
          break;
        }
        const ifaceCheck = this.checkInterfaceAssignment(
          targetType,
          valueType,
          stmt.value,
        );
        if (ifaceCheck !== null) {
          if (!ifaceCheck.ok) {
            this.addError(
              ifaceCheck.error,
              stmt.value.sourceSpan.startLine,
              stmt.value.sourceSpan.startCol,
              stmt.value.sourceSpan.file,
            );
          }
          break;
        }
        this.validateAssignment(targetType, valueType, stmt.target, stmt.value);
        // One error per mistake: the REF_TO check only adds what the general one missed.
        if (this.errors.length === errorsBefore) {
          this.validateReferenceAssignment(stmt.target, stmt.value, scope);
        }
        break;
      }

      case "RefAssignStatement": {
        this.resolveExprType(stmt.target, scope);
        this.resolveExprType(stmt.source, scope);
        // REF= rebinds a reference, so the target must be declared
        // REF_TO / REFERENCE TO. Catch `plainVar REF= x` here with a clear
        // message rather than letting it fall through to a confusing C++
        // error (e.g. `IEC_INT` has no member `bind`).
        if (stmt.target.kind === "VariableExpression") {
          const sym = scope.lookup(stmt.target.name);
          // A member or element target is checked by its own declaration; one
          // that cannot be resolved falls back to the variable holding it.
          const base =
            sym?.kind === "variable"
              ? (sym.declaration as VarDeclaration | undefined)?.type
              : undefined;
          const declared =
            base === undefined || !this.hasMemberAccess(stmt.target)
              ? base
              : (resolveAccessType(base, stmt.target, this.accessLookup) ??
                base);
          if (declared) {
            const refKind = declared.referenceKind;
            if (refKind !== "ref_to" && refKind !== "reference_to") {
              this.addError(
                `REF= requires a REF_TO or REFERENCE TO target; '${[stmt.target.name, ...stmt.target.fieldAccess].join(".")}' is not a reference`,
                stmt.target.sourceSpan.startLine,
                stmt.target.sourceSpan.startCol,
                stmt.target.sourceSpan.file,
              );
            }
          }
        }
        break;
      }

      case "IfStatement": {
        const condType = this.resolveExprType(stmt.condition, scope);
        this.validateCondition(condType, stmt.condition);
        this.checkStatements(stmt.thenStatements, scope);
        for (const clause of stmt.elsifClauses) {
          const clauseCondType = this.resolveExprType(clause.condition, scope);
          this.validateCondition(clauseCondType, clause.condition);
          this.checkStatements(clause.statements, scope);
        }
        this.checkStatements(stmt.elseStatements, scope);
        break;
      }

      case "CaseStatement": {
        const selectorType = this.resolveExprType(stmt.selector, scope);
        if (selectorType) {
          this.validateCaseSelector(selectorType, stmt.selector);
        }
        for (const c of stmt.cases) {
          for (const label of c.labels) {
            this.resolveExprType(label.start, scope);
            if (label.end) this.resolveExprType(label.end, scope);
          }
          this.checkStatements(c.statements, scope);
        }
        this.checkStatements(stmt.elseStatements, scope);
        break;
      }

      case "ForStatement": {
        const startType = this.resolveExprType(stmt.start, scope);
        const endType = this.resolveExprType(stmt.end, scope);
        if (stmt.step) this.resolveExprType(stmt.step, scope);

        // Validate control variable type
        const controlSym = scope.lookup(stmt.controlVariable);
        if (
          controlSym?.kind === "variable" ||
          controlSym?.kind === "constant"
        ) {
          const ctrlType = controlSym.type;
          if (ctrlType && !_isTypeInCategory(ctrlType, "ANY_INT")) {
            this.addError(
              `FOR control variable '${stmt.controlVariable}' must be an integer type, got ${typeNameUtil(ctrlType)}`,
              stmt.sourceSpan.startLine,
              stmt.sourceSpan.startCol,
              stmt.sourceSpan.file,
            );
          }
          // Validate start/end compatibility with control variable
          // Use warnings instead of errors — CODESYS is lenient with FOR bounds
          if (
            ctrlType &&
            startType &&
            !this.isUntypedNumericLiteral(stmt.start)
          ) {
            if (
              ctrlType.typeKind === "elementary" &&
              startType.typeKind === "elementary" &&
              !_isAssignable(ctrlType, startType)
            ) {
              this.addWarning(
                `FOR start value type ${typeNameUtil(startType)} is not compatible with control variable type ${typeNameUtil(ctrlType)}`,
                stmt.start.sourceSpan.startLine,
                stmt.start.sourceSpan.startCol,
                stmt.start.sourceSpan.file,
              );
            }
          }
          if (ctrlType && endType && !this.isUntypedNumericLiteral(stmt.end)) {
            if (
              ctrlType.typeKind === "elementary" &&
              endType.typeKind === "elementary" &&
              !_isAssignable(ctrlType, endType)
            ) {
              this.addWarning(
                `FOR end value type ${typeNameUtil(endType)} is not compatible with control variable type ${typeNameUtil(ctrlType)}`,
                stmt.end.sourceSpan.startLine,
                stmt.end.sourceSpan.startCol,
                stmt.end.sourceSpan.file,
              );
            }
          }
        }
        this.checkLoopBody(stmt.body, scope);
        break;
      }

      case "WhileStatement": {
        const condType = this.resolveExprType(stmt.condition, scope);
        this.validateCondition(condType, stmt.condition);
        this.checkLoopBody(stmt.body, scope);
        break;
      }

      case "RepeatStatement": {
        this.checkLoopBody(stmt.body, scope);
        const condType = this.resolveExprType(stmt.condition, scope);
        this.validateCondition(condType, stmt.condition);
        break;
      }

      case "FunctionCallStatement": {
        // resolveExprType already validates function call args
        this.resolveExprType(stmt.call, scope);
        break;
      }

      case "ContinueStatement":
        if (this.loopDepth === 0) {
          this.addError(
            "CONTINUE is only allowed inside a FOR, WHILE or REPEAT loop",
            stmt.sourceSpan.startLine,
            stmt.sourceSpan.startCol,
            stmt.sourceSpan.file,
          );
        }
        break;

      case "ReturnStatement":
      case "ExitStatement":
      case "ExternalCodePragma":
        // No expressions to validate
        break;

      case "DeleteStatement": {
        this.resolveExprType(stmt.pointer, scope);
        break;
      }

      case "AssertCall": {
        for (const arg of stmt.args) this.resolveExprType(arg, scope);
        break;
      }
    }
  }

  // ===========================================================================
  // Validation Helpers
  // ===========================================================================

  private validateAssignment(
    targetType: IECType | undefined,
    valueType: IECType | undefined,
    target: Expression,
    value: Expression,
  ): void {
    if (!targetType || !valueType) return;

    // Integer/real/bool literals without explicit type prefix are polymorphic:
    // they can be assigned to any compatible numeric or bit type.
    if (this.isUntypedNumericLiteral(value)) {
      if (targetType.typeKind === "elementary") {
        // INT/REAL literals → any numeric or bit type
        if (
          _isTypeInCategory(targetType, "ANY_NUM") ||
          _isTypeInCategory(targetType, "ANY_BIT")
        ) {
          return;
        }
      }
    }

    // Check assignment compatibility
    if (!_isAssignable(targetType, valueType)) {
      // Check if it's a function name assignment (return value)
      if (target.kind === "VariableExpression") {
        const funcSym = this.symbolTables.lookupFunction(target.name);
        if (funcSym) return; // Function return assignment
      }

      // Allow reference/pointer assignments to non-reference types (CODESYS pattern)
      if (
        valueType.typeKind === "reference" ||
        targetType.typeKind === "reference"
      ) {
        return;
      }

      // For elementary types, check if this is narrowing (warning) vs truly incompatible (error)
      if (
        targetType.typeKind === "elementary" &&
        valueType.typeKind === "elementary"
      ) {
        const tName = (targetType as ElementaryType).name;
        const vName = (valueType as ElementaryType).name;

        // If either side is a FB or struct type, it's definitely incompatible
        // with a scalar type — fall through to the error report.
        // Otherwise, skip validation for user-defined type aliases we can't
        // fully resolve (e.g. MyInt := INT where MyInt is an alias for INT).
        const tIsFbOrStruct = this.isKnownCompositeType(tName);
        const vIsFbOrStruct = this.isKnownCompositeType(vName);
        if (!tIsFbOrStruct && !vIsFbOrStruct) {
          if (!ELEMENTARY_TYPES[tName] || !ELEMENTARY_TYPES[vName]) {
            return;
          }
        }

        // Narrowing conversions are warnings, not errors
        if (isNarrowingConversion(tName, vName)) {
          this.addWarning(
            `Implicit narrowing conversion from ${vName} to ${tName}`,
            value.sourceSpan.startLine,
            value.sourceSpan.startCol,
            value.sourceSpan.file,
          );
          return;
        }
      }

      this.addError(
        `Cannot assign ${typeNameUtil(valueType)} to ${typeNameUtil(targetType)}`,
        value.sourceSpan.startLine,
        value.sourceSpan.startCol,
        value.sourceSpan.file,
      );
      return;
    }
  }

  /**
   * Members a type declares: variables with their block kind (struct fields
   * as VAR), and methods and properties. Undefined when the type is not a
   * function block, structure or interface this compile knows.
   */
  private declaredMembers(typeName: string): DeclaredMembers | undefined {
    const upper = typeName.toUpperCase();
    if (this.fbLookup(upper) !== undefined) {
      return this.functionBlockMembers(upper);
    }
    return this.structMembers(upper) ?? this.interfaceMembers(upper);
  }

  /**
   * Members of a function block and its bases, plus the implicit ENO output. A lineage that reaches an unresolved
   * base, or a library block from an archive built before members were exported, is incomplete.
   */
  private functionBlockMembers(upper: string): DeclaredMembers {
    const members: DeclaredMembers = {
      kind: "functionBlock",
      vars: new Map<string, VarBlockType>([["ENO", "VAR_OUTPUT"]]),
      callables: new Set<string>(),
      complete: true,
    };
    const addVar = (name: string, kind: VarBlockType): void => {
      if (!members.vars.has(name.toUpperCase())) {
        members.vars.set(name.toUpperCase(), kind);
      }
    };
    const lineage = fbLineage(upper, this.fbLookup);
    for (const fb of lineage) {
      if (this.ast?.functionBlocks.includes(fb) !== true) {
        const library = this.symbolTables.lookupFunctionBlock(fb.name);
        for (const v of library?.inputs ?? []) addVar(v.name, "VAR_INPUT");
        for (const v of library?.outputs ?? []) addVar(v.name, "VAR_OUTPUT");
        for (const v of library?.inouts ?? []) addVar(v.name, "VAR_IN_OUT");
        for (const v of library?.locals ?? []) addVar(v.name, "VAR");
        if (library?.membersExported !== true) members.complete = false;
        for (const m of fb.methods) members.callables.add(m.name.toUpperCase());
        for (const p of fb.properties)
          members.callables.add(p.name.toUpperCase());
        continue;
      }
      for (const block of fb.varBlocks) {
        for (const decl of block.declarations) {
          for (const n of decl.names) addVar(n, block.blockType);
        }
      }
      for (const m of fb.methods) members.callables.add(m.name.toUpperCase());
      for (const p of fb.properties) {
        members.callables.add(p.name.toUpperCase());
      }
    }
    if (lineage[lineage.length - 1]?.extends !== undefined) {
      members.complete = false;
    }
    return members;
  }

  /** Fields of a structure, local or from a library. */
  private structMembers(upper: string): DeclaredMembers | undefined {
    const members: DeclaredMembers = {
      kind: "struct",
      vars: new Map<string, VarBlockType>(),
      callables: new Set<string>(),
      complete: true,
    };
    const local = this.ast?.types.find((t) => t.name.toUpperCase() === upper);
    if (local !== undefined) {
      if (local.definition.kind !== "StructDefinition") return undefined;
      for (const decl of local.definition.fields) {
        for (const n of decl.names) members.vars.set(n.toUpperCase(), "VAR");
      }
      return members;
    }
    const sym = this.symbolTables.lookupType(upper);
    if (sym?.kind !== "type" || sym.resolvedType?.typeKind !== "struct") {
      return undefined;
    }
    for (const f of (sym.resolvedType as StructType).fields.keys()) {
      members.vars.set(f.toUpperCase(), "VAR");
    }
    return members;
  }

  /** Methods of an interface and the interfaces it extends. */
  private interfaceMembers(upper: string): DeclaredMembers | undefined {
    const findInterface = (name: string) =>
      this.ast?.interfaces.find((i) => i.name.toUpperCase() === name);
    const root = findInterface(upper);
    if (root === undefined) return undefined;
    const members: DeclaredMembers = {
      kind: "interface",
      vars: new Map<string, VarBlockType>(),
      callables: new Set<string>(),
      complete: true,
    };
    const pending = [root];
    const seen = new Set<string>();
    for (let iface = pending.pop(); iface; iface = pending.pop()) {
      if (seen.has(iface.name.toUpperCase())) continue;
      seen.add(iface.name.toUpperCase());
      for (const m of iface.methods)
        members.callables.add(m.name.toUpperCase());
      for (const prop of iface.properties)
        members.vars.set(prop.name.toUpperCase(), "VAR");
      for (const e of iface.extends ?? []) {
        const base = findInterface(e.toUpperCase());
        if (base === undefined) return undefined;
        pending.push(base);
      }
    }
    return members;
  }

  /** Property `name` of interface `typeName` or of an interface it extends. */
  private interfaceProperty(
    typeName: string,
    name: string,
  ): PropertyDeclaration | undefined {
    const upper = name.toUpperCase();
    const pending = [typeName.toUpperCase()];
    const seen = new Set<string>();
    for (
      let current = pending.pop();
      current !== undefined;
      current = pending.pop()
    ) {
      if (seen.has(current)) continue;
      seen.add(current);
      const iface = this.ast?.interfaces.find(
        (i) => i.name.toUpperCase() === current,
      );
      if (!iface) continue;
      const prop = iface.properties.find((p) => p.name.toUpperCase() === upper);
      if (prop) return prop;
      pending.push(...(iface.extends ?? []).map((e) => e.toUpperCase()));
    }
    return undefined;
  }

  /** `x.name` where the type of `x` is fully known and declares no `name`. */
  private reportMissingMember(
    typeName: string,
    name: string,
    at: Expression,
  ): void {
    const members = this.declaredMembers(typeName);
    if (members?.complete !== true) return;
    const upper = name.toUpperCase();
    if (members.vars.has(upper) || members.callables.has(upper)) return;
    this.addError(
      `'${typeName}' has no member '${name}'`,
      at.sourceSpan.startLine,
      at.sourceSpan.startCol,
      at.sourceSpan.file,
    );
  }

  /**
   * Binds a call to a function block or program instance, a standard function or a function, by the callee the code
   * generator calls. Undefined for a conversion or an unknown callee, which are not bound.
   *
   * A block that declares its own EN or ENO takes them as ordinary parameters.
   */
  private bindFunctionCall(
    expr: FunctionCallExpression,
    scope: Scope,
  ): BoundCall | undefined {
    const args = stripEnEno(expr.arguments);
    const instance = this.instanceCallSignature(expr, scope);
    if (instance !== undefined) {
      const ownEnEno = instance.params.some(
        (p) => p.name === "EN" || p.name === "ENO",
      );
      return {
        result: bindCallArguments(
          instance.params,
          ownEnEno ? expr.arguments : args,
          expr.sourceSpan,
          {
            calleeLabel: instance.label,
            positionalParams: instance.positionalParams,
          },
        ),
        types: parameterTypes(instance.params),
        unknownMessage: instance.unknownMessage,
      };
    }
    const nameUpper = expr.functionName.toUpperCase();
    const desc = this.stdRegistry?.lookup(nameUpper);
    if (desc !== undefined) {
      const { params, options } = stdFunctionBinding(desc);
      return {
        result: bindCallArguments(params, args, expr.sourceSpan, options),
        types: new Map(),
      };
    }
    if (this.stdRegistry?.resolveConversion(nameUpper)) return undefined;
    const fn = this.functionCallParams(expr.functionName);
    if (fn === undefined) return undefined;
    const { params } = fn;
    const variadic = fn.variadic ? variadicAfterLastParam(params) : undefined;
    return {
      result: bindCallArguments(params, args, expr.sourceSpan, {
        calleeLabel: `function '${nameUpper}'`,
        ...(variadic !== undefined ? { variadic } : {}),
      }),
      types: parameterTypes(params),
      missingMessage: (name) =>
        params.find((p) => p.name === name)?.direction === "inout"
          ? `'${nameUpper}' is missing its in-out argument '${name}'`
          : `'${nameUpper}' is missing required input '${name}'`,
    };
  }

  /**
   * Parameters of a function declared in this unit or by a linked library, in declaration order, and whether it is
   * variadic. Every VAR_IN_OUT and every input without a default (in the source, or in the library's archive) is
   * required.
   */
  private functionCallParams(
    name: string,
  ): { params: DeclaredCallParam[]; variadic: boolean } | undefined {
    const own = this.findUserFunction(name);
    if (own !== undefined) {
      return {
        params: declaredCallParams(own.varBlocks, (d, direction) =>
          functionParamRequired(direction, d.initialValue !== undefined),
        ),
        variadic: false,
      };
    }
    const sym = this.symbolTables.lookupFunction(name);
    if (sym === undefined) return undefined;
    const params = sym.parameters.flatMap((p): DeclaredCallParam[] => {
      const direction: CallParamDirection | undefined = p.isInOut
        ? "inout"
        : p.isOutput
          ? "output"
          : p.isInput
            ? "input"
            : undefined;
      if (direction === undefined) return [];
      return [
        {
          name: p.name.toUpperCase(),
          direction,
          required: functionParamRequired(
            direction,
            p.initialValue !== undefined ||
              p.declaration.initialValue !== undefined,
          ),
          declaration: p.declaration,
        },
      ];
    });
    return { params, variadic: sym.variadic !== undefined };
  }

  /**
   * The parameters of a call to a function block or program instance (a bare instance or an array element), and how
   * an argument naming none of them is reported. Undefined when the callee is not such an instance.
   */
  private instanceCallSignature(
    expr: FunctionCallExpression,
    scope: Scope,
  ):
    | {
        label: string;
        params: DeclaredCallParam[];
        positionalParams: number;
        unknownMessage: (name: string) => string;
      }
    | undefined {
    const sym = scope.lookup(expr.functionName);
    if (sym?.kind !== "variable") return undefined;
    const declType = (sym.declaration as VarDeclaration | undefined)?.type;
    if (!declType) return undefined;
    const typeName =
      expr.instance !== undefined
        ? (declType.elementTypeName ??
          (this.ast
            ? resolveArrayElementType(declType.name, this.ast)
            : undefined))
        : declType.arrayDimensions
          ? undefined
          : declType.name;
    if (typeName === undefined) return undefined;
    const lineage = fbLineage(typeName, this.fbLookup);
    const upper = typeName.toUpperCase();
    const program =
      lineage.length === 0
        ? this.ast?.programs.find((p) => p.name.toUpperCase() === upper)
        : undefined;
    const blocks =
      lineage.length > 0
        ? lineage.map((fb) => fb.varBlocks)
        : program !== undefined
          ? [program.varBlocks]
          : undefined;
    if (blocks === undefined) return undefined;
    const signature = instanceSignature<DeclaredCallParam>(
      typeName,
      (name) => {
        const fb = this.fbLookup(name);
        return fb !== undefined
          ? { params: declaredCallParams(fb.varBlocks), extends: fb.extends }
          : undefined;
      },
      () =>
        program !== undefined
          ? declaredCallParams(program.varBlocks)
          : undefined,
    );
    if (signature === undefined) return undefined;
    const { params, positionalParams } = signature;
    const declared = (name: string): boolean =>
      lineage.length > 0
        ? this.declaredMembers(typeName)?.vars.has(name) === true
        : blocks.some((b) =>
            b.some((block) =>
              block.declarations.some((d) =>
                d.names.some((n) => n.toUpperCase() === name),
              ),
            ),
          );
    return {
      label: `${lineage.length > 0 ? "function block" : "program"} '${typeName}'`,
      params,
      positionalParams,
      unknownMessage: (name) =>
        declared(name)
          ? `'${name}' is not an input or output of '${typeName}'`
          : `'${typeName}' has no input or output '${name}'`,
    };
  }

  /** Reports the binding diagnostics of a call, in the callee's own wording where it has one. */
  private reportBinding(call: BoundCall): void {
    for (const d of call.result.diagnostics) {
      const message =
        d.kind === "missing" &&
        d.name !== undefined &&
        call.missingMessage !== undefined
          ? call.missingMessage(d.name)
          : d.kind === "unknown" &&
              d.name !== undefined &&
              call.unknownMessage !== undefined
            ? call.unknownMessage(d.name)
            : d.message;
      this.addError(message, d.span.startLine, d.span.startCol, d.span.file);
    }
  }

  /** The enumeration type named `upper`, local or from a library. */
  private enumTypeOf(upper: string): IECType | undefined {
    const sym = this.symbolTables.lookupType(upper);
    return sym?.kind === "type" && sym.resolvedType?.typeKind === "enum"
      ? sym.resolvedType
      : undefined;
  }

  /**
   * Upper-cased name of a type that resolves as a named elementary type. A
   * function block or interface variable is typed this way, carrying the
   * block or interface name.
   */
  private namedTypeOf(t: IECType | undefined): string | undefined {
    if (t?.typeKind !== "elementary") return undefined;
    return (t as ElementaryType).name.toUpperCase();
  }

  private isInterfaceName(name: string): boolean {
    const upper = name.toUpperCase();
    return (
      this.ast?.interfaces.some((i) => i.name.toUpperCase() === upper) === true
    );
  }

  /** Interfaces `name` is, directly or through EXTENDS (interfaces) / EXTENDS + IMPLEMENTS (FBs). */
  private implementedInterfaces(
    name: string,
    seen = new Set<string>(),
  ): Set<string> {
    const upper = name.toUpperCase();
    const out = new Set<string>();
    if (!this.ast || seen.has(upper)) return out;
    seen.add(upper);
    const addAll = (names: Iterable<string>): void => {
      for (const n of names) {
        for (const x of this.implementedInterfaces(n, seen)) out.add(x);
      }
    };
    const iface = this.ast.interfaces.find(
      (i) => i.name.toUpperCase() === upper,
    );
    if (iface) {
      out.add(upper);
      addAll(iface.extends ?? []);
      return out;
    }
    for (const fb of fbLineage(upper, this.fbLookup)) {
      addAll(fb.implements ?? []);
    }
    return out;
  }

  /**
   * Assignment to an interface variable (CODESYS): accepts an FB instance that
   * implements the interface (itself or through a base FB), an interface that
   * is or extends it, or the literal 0. Returns null when the target is not
   * an interface.
   */
  private checkInterfaceAssignment(
    targetType: IECType | undefined,
    valueType: IECType | undefined,
    value: Expression,
  ): { ok: true } | { ok: false; error: string } | null {
    const target = this.namedTypeOf(targetType);
    if (target === undefined) return null;
    const source = this.interfaceMismatch(target, valueType, value);
    if (source === null) return null;
    if (source === undefined) return { ok: true };
    return {
      ok: false,
      error: `Cannot assign ${source} to ${target}: ${source} does not implement ${target}`,
    };
  }

  /**
   * For a value given to interface `target` (upper case): the value's type name when it does not implement the
   * interface, undefined when it is accepted (an implementing FB, a related interface, 0), null when `target` is not
   * an interface or the value's type is unknown.
   */
  private interfaceMismatch(
    target: string,
    valueType: IECType | undefined,
    value: Expression,
  ): string | undefined | null {
    if (!this.isInterfaceName(target)) return null;
    if (
      value.kind === "LiteralExpression" &&
      (value.literalType === "NULL" ||
        (value.literalType === "INT" && Number(value.value) === 0))
    ) {
      return undefined;
    }
    const source = this.namedTypeOf(valueType);
    if (!source) return null;
    return this.implementedInterfaces(source).has(target) ? undefined : source;
  }

  /** Each argument given to an interface-typed input must implement that interface. */
  private validateInterfaceArguments(call: BoundCall): void {
    call.result.slots.forEach((arg, i) => {
      const param = call.result.params[i];
      if (arg === undefined || arg.isOutput || param === undefined) return;
      const type = call.types.get(param.name);
      if (!type || type.referenceKind !== "none") return;
      const target = type.name.toUpperCase();
      const source = this.interfaceMismatch(
        target,
        arg.value.resolvedType,
        arg.value,
      );
      if (typeof source !== "string") return;
      this.addError(
        `Cannot pass ${source} to '${param.name}' (${type.name}): ${source} does not implement ${type.name}`,
        arg.sourceSpan.startLine,
        arg.sourceSpan.startCol,
        arg.sourceSpan.file,
      );
    });
  }

  /**
   * `p := ADR(x)` where p (or the array holding it) is declared POINTER TO. ADR() yields an untyped address, so the
   * assignment is accepted for any target type.
   */
  private isPointerTargetFromAddress(
    target: Expression,
    valueType: IECType | undefined,
    scope: Scope,
  ): boolean {
    if (target.kind !== "VariableExpression") return false;
    const vName = this.namedTypeOf(valueType);
    if (vName !== "__XWORD" && valueType?.typeKind !== "reference")
      return false;
    const sym = scope.lookup(target.name);
    if (!sym || sym.kind !== "variable" || !sym.declaration?.type) return false;
    if (sym.declaration.type.referenceKind !== "pointer_to") return false;
    const chain = target.accessChain ?? [];
    return (
      chain.length === 0 ||
      (chain.length === 1 && chain[0]!.kind === "subscript")
    );
  }

  /**
   * `p := ADR(b)` with p a POINTER TO a function block or interface A: warns when b is a function block that is
   * neither A nor derived from it (nor, for an interface, implements it), since a method call through p is then
   * undefined. Pointers to other types keep CODESYS's untyped ADR.
   */
  private warnUnrelatedAddress(
    target: Expression,
    value: Expression,
    scope: Scope,
  ): void {
    if (
      target.kind !== "VariableExpression" ||
      value.kind !== "FunctionCallExpression" ||
      value.functionName.toUpperCase() !== "ADR" ||
      value.arguments.length !== 1
    )
      return;
    const sym = scope.lookup(target.name);
    if (sym?.kind !== "variable" || sym.declaration === undefined) return;
    const pointee = sym.declaration.type.name.toUpperCase();
    const isInterface = this.isInterfaceName(pointee);
    if (!isInterface && this.fbLookup(pointee) === undefined) return;
    const source = this.namedTypeOf(value.arguments[0]!.value.resolvedType);
    if (source === undefined || this.fbLookup(source) === undefined) return;
    const related = isInterface
      ? this.implementedInterfaces(source).has(pointee)
      : fbLineageNames(source, this.fbLookup).includes(pointee);
    if (related) return;
    this.addWarning(
      `ADR of an instance of ${source} assigned to POINTER TO ${sym.declaration.type.name}: ${source} is not ` +
        `${isInterface ? "an implementation of" : "derived from"} ${sym.declaration.type.name}, so a method call through the pointer is undefined`,
      value.sourceSpan.startLine,
      value.sourceSpan.startCol,
      value.sourceSpan.file,
    );
  }

  /**
   * Check if an expression is an untyped numeric literal (no explicit type prefix).
   * These are polymorphic and can be assigned to any compatible numeric type.
   */
  private isUntypedNumericLiteral(expr: Expression): boolean {
    if (expr.kind !== "LiteralExpression") return false;
    // If there's an explicit type prefix (e.g., DINT#42), it's not polymorphic
    if (expr.typePrefix) return false;
    return (
      expr.literalType === "INT" ||
      expr.literalType === "REAL" ||
      expr.literalType === "BOOL"
    );
  }

  /**
   * A REF_TO T holds only a reference to a T (IEC 61131-3), so the declared
   * reference levels and target type must match exactly.
   *
   * Only a REF_TO target is checked, and only when both sides are fully known:
   * POINTER TO keeps its CODESYS cross-type assignment, REFERENCE TO assigns
   * through the reference, and an alias or unknown type is left to the
   * general check.
   */
  private validateReferenceAssignment(
    target: Expression,
    value: Expression,
    scope: Scope,
  ): void {
    const t = this.declaredReferenceShape(target, scope);
    if (t) this.validateReferenceValue(t, value, scope);
  }

  /** Report `value` when it cannot be held by a target of shape `t`. */
  private validateReferenceValue(
    t: { chain: string[]; base: string },
    value: Expression,
    scope: Scope,
  ): void {
    if (t.chain[0] !== "ref_to") return;
    const v = this.declaredReferenceShape(value, scope);
    if (!v || v.chain.length === 0) return;
    if (!this.isExactlyKnownType(t.base) || !this.isExactlyKnownType(v.base)) {
      return;
    }
    const sameLevels =
      t.chain.length === v.chain.length &&
      t.chain.every((kind, i) => kind === v.chain[i]);
    const sameBase =
      canonicalElementaryName(t.base.toUpperCase()) ===
      canonicalElementaryName(v.base.toUpperCase());
    if (sameLevels && sameBase) return;
    this.addError(
      `Cannot assign ${describeReferenceShape(v)} to ${describeReferenceShape(t)}: a REF_TO can only hold a reference to its declared type`,
      value.sourceSpan.startLine,
      value.sourceSpan.startCol,
      value.sourceSpan.file,
    );
  }

  /**
   * The declared reference levels and target type of a plain variable, or of
   * `REF(variable)`, which adds a REF_TO level. Undefined for anything else.
   */
  private declaredReferenceShape(
    expr: Expression,
    scope: Scope,
  ): { chain: string[]; base: string } | undefined {
    if (expr.kind === "RefExpression") {
      const inner = this.declaredReferenceShape(expr.operand, scope);
      return inner
        ? { chain: ["ref_to", ...inner.chain], base: inner.base }
        : undefined;
    }
    if (expr.kind === "FunctionCallExpression") {
      const fn = this.findUserFunction(expr.functionName);
      return fn ? referenceShapeOf(fn.returnType) : undefined;
    }
    if (expr.kind !== "VariableExpression") return undefined;
    const sym = scope.lookup(expr.name);
    if (!sym || (sym.kind !== "variable" && sym.kind !== "constant")) {
      return undefined;
    }
    // A member (`s.r`) is shaped by its own declaration.
    // Some symbols (a method's return variable) carry no declaration.
    const declared = sym.declaration as VarDeclaration | undefined;
    if (!declared) return undefined;
    const type = this.hasMemberAccess(expr)
      ? resolveAccessType(declared.type, expr, this.accessLookup)
      : declared.type;
    return type ? referenceShapeOf(type) : undefined;
  }

  private findUserFunction(name: string): FunctionDeclaration | undefined {
    const upper = name.toUpperCase();
    return this.ast?.functions.find((f) => f.name.toUpperCase() === upper);
  }

  /** The REF_TO check for each argument passed to a REF_TO input. */
  private validateReferenceArguments(call: BoundCall, scope: Scope): void {
    call.result.slots.forEach((arg, i) => {
      const param = call.result.params[i];
      if (arg === undefined || arg.isOutput || param === undefined) return;
      const type = call.types.get(param.name);
      if (!type) return;
      const shape = referenceShapeOf(type);
      if (shape) this.validateReferenceValue(shape, arg.value, scope);
    });
  }

  /**
   * One member of a struct, FB or program: from this compile's AST, or from a
   * library function block, whose members the symbol tables carry.
   */
  private readonly accessLookup: AccessLookup = {
    field: (typeName, fieldName) => this.lookupMember(typeName, fieldName),
    arrayElement: (typeName) =>
      this.ast ? resolveArrayElementAccessType(typeName, this.ast) : undefined,
  };

  private readonly lookupMember = (
    typeName: string,
    fieldName: string,
  ): VarDeclaration | undefined => {
    const local = this.ast
      ? resolveFieldDeclaration(typeName, fieldName, this.ast)
      : undefined;
    if (local) return local;
    const prop = this.interfaceProperty(typeName, fieldName);
    if (prop)
      return {
        kind: "VarDeclaration",
        sourceSpan: prop.sourceSpan,
        names: [prop.name],
        type: prop.type,
      };
    const fb = this.symbolTables.lookupFunctionBlock(typeName);
    if (!fb) return undefined;
    const upper = fieldName.toUpperCase();
    return [...fb.inputs, ...fb.outputs, ...fb.inouts, ...fb.locals].find(
      (m) => m.name.toUpperCase() === upper,
    )?.declaration;
  };

  /** The expression reaches into a member: `s.r`, `a[1]`, `p^`. */
  private hasMemberAccess(expr: VariableExpression): boolean {
    return (
      expr.subscripts.length > 0 ||
      expr.fieldAccess.length > 0 ||
      expr.isDereference ||
      (expr.accessChain !== undefined && expr.accessChain.length > 0)
    );
  }

  /** An elementary type, or a struct, FB or enum this compile declares. */
  private isExactlyKnownType(name: string): boolean {
    if (ELEMENTARY_TYPES[canonicalElementaryName(name.toUpperCase())]) {
      return true;
    }
    if (this.isKnownCompositeType(name)) return true;
    const upper = name.toUpperCase();
    return (
      this.ast?.types.some(
        (td) =>
          td.name.toUpperCase() === upper &&
          td.definition.kind === "EnumDefinition",
      ) ?? false
    );
  }

  /**
   * Check if a type name refers to a known function block or struct type.
   */
  private isKnownCompositeType(name: string): boolean {
    if (!this.ast) return false;
    const upper = name.toUpperCase();
    if (this.ast.functionBlocks.some((fb) => fb.name.toUpperCase() === upper)) {
      return true;
    }
    if (
      this.ast.types.some(
        (td) =>
          td.name.toUpperCase() === upper &&
          td.definition.kind === "StructDefinition",
      )
    ) {
      return true;
    }
    // Also check library FBs via symbol tables
    if (this.symbolTables.lookupFunctionBlock(name)) {
      return true;
    }
    return false;
  }

  private validateCondition(
    condType: IECType | undefined,
    condExpr: Expression,
  ): void {
    if (!condType) return;

    // Conditions must be ANY_BIT (BOOL, BYTE, WORD, etc.)
    if (!_isTypeInCategory(condType, "ANY_BIT")) {
      this.addError(
        `Condition must be a boolean or bit type, got ${typeNameUtil(condType)}`,
        condExpr.sourceSpan.startLine,
        condExpr.sourceSpan.startCol,
        condExpr.sourceSpan.file,
      );
    }
  }

  private validateCaseSelector(
    selectorType: IECType,
    selectorExpr: Expression,
  ): void {
    // CASE selector must be ANY_INT, ANY_BIT, or enum (IEC 61131-3: ordinal types)
    if (
      !_isTypeInCategory(selectorType, "ANY_INT") &&
      !_isTypeInCategory(selectorType, "ANY_BIT") &&
      selectorType.typeKind !== "enum"
    ) {
      this.addError(
        `CASE selector must be an integer, bit, or enum type, got ${typeNameUtil(selectorType)}`,
        selectorExpr.sourceSpan.startLine,
        selectorExpr.sourceSpan.startCol,
        selectorExpr.sourceSpan.file,
      );
    }
  }

  /** Checks the argument bound to each declared parameter of a standard function call against its type constraint. */
  private validateFunctionCallArgs(
    expr: FunctionCallExpression,
    call: BoundCall | undefined,
  ): void {
    if (!this.stdRegistry || call === undefined) return;

    const nameUpper = expr.functionName.toUpperCase();
    const desc = this.stdRegistry.lookup(nameUpper);
    if (!desc) return; // User-defined or unknown — skip constraint checking

    for (let i = 0; i < desc.params.length; i++) {
      const arg = call.result.slots[i];
      const param = desc.params[i]!;
      if (arg === undefined) continue;
      const argType = arg.value.resolvedType;

      if (!argType || argType.typeKind !== "elementary") continue;

      const argTypeName = (argType as ElementaryType).name;

      // Check specific type constraint
      if (param.constraint === "specific" && param.specificType) {
        const specUpper = param.specificType.toUpperCase();
        if (argTypeName.toUpperCase() !== specUpper) {
          const specType = ELEMENTARY_TYPES[specUpper];
          // Allow implicit widening to the specific type
          if (specType && !_isAssignable(specType, argType)) {
            // Check if it's a narrowing (warning) vs truly incompatible (error)
            if (specType && isNarrowingConversion(specUpper, argTypeName)) {
              this.addWarning(
                `Argument '${param.name}' of '${nameUpper}' expects ${param.specificType}, got ${argTypeName} (narrowing)`,
                arg.value.sourceSpan.startLine,
                arg.value.sourceSpan.startCol,
                arg.value.sourceSpan.file,
              );
            } else {
              this.addError(
                `Argument '${param.name}' of '${nameUpper}' expects ${param.specificType}, got ${argTypeName}`,
                arg.value.sourceSpan.startLine,
                arg.value.sourceSpan.startCol,
                arg.value.sourceSpan.file,
              );
            }
          }
        }
      } else if (!matchesConstraint(argTypeName, param.constraint)) {
        // Allow implicit widening: INT→REAL for ANY_REAL constraints, etc.
        // Check if the argument type can be implicitly widened to a type in the constraint category
        const canWiden = this.canWidenToConstraint(
          argTypeName,
          param.constraint,
        );
        if (!canWiden) {
          this.addError(
            `Argument '${param.name}' of '${nameUpper}' expects ${param.constraint}, got ${argTypeName}`,
            arg.value.sourceSpan.startLine,
            arg.value.sourceSpan.startCol,
            arg.value.sourceSpan.file,
          );
        }
      }
    }
  }

  /**
   * Check if a type can be implicitly widened to match a constraint.
   * E.g., INT can match ANY_REAL because INT→REAL is a valid widening.
   */
  private canWidenToConstraint(
    typeName: string,
    constraint: import("./std-function-registry.js").TypeConstraint,
  ): boolean {
    const upper = typeName.toUpperCase();
    // ANY_REAL: integer types can be implicitly promoted to REAL
    if (constraint === "ANY_REAL") {
      const elemType: ElementaryType = ELEMENTARY_TYPES[upper] ?? {
        typeKind: "elementary" as const,
        name: upper,
        sizeBits: 0,
      };
      return _isTypeInCategory(elemType, "ANY_INT");
    }
    // ANY_NUM: bit types can be promoted to numeric
    if (constraint === "ANY_NUM") {
      const elemType: ElementaryType = ELEMENTARY_TYPES[upper] ?? {
        typeKind: "elementary" as const,
        name: upper,
        sizeBits: 0,
      };
      return _isTypeInCategory(elemType, "ANY_BIT");
    }
    // ANY_BIT: integer types can be used in bit operations (CODESYS compat)
    if (constraint === "ANY_BIT") {
      const elemType: ElementaryType = ELEMENTARY_TYPES[upper] ?? {
        typeKind: "elementary" as const,
        name: upper,
        sizeBits: 0,
      };
      return _isTypeInCategory(elemType, "ANY_INT");
    }
    return false;
  }

  // ===========================================================================
  // Public API (backward compatible)
  // ===========================================================================

  /**
   * Check if a type belongs to a category.
   * Delegates to type-utils.
   */
  isTypeInCategory(
    type: IECType,
    category: import("./type-utils.js").TypeCategory,
  ): boolean {
    return _isTypeInCategory(type, category);
  }

  /**
   * Check if two types are compatible for assignment.
   * Delegates to type-utils isAssignable.
   */
  areTypesCompatible(target: IECType, source: IECType): boolean {
    return _isAssignable(target, source);
  }

  // ===========================================================================
  // Error/Warning Helpers
  // ===========================================================================

  /**
   * Add an error message.
   */
  private addError(
    message: string,
    line: number,
    column: number,
    file?: string,
  ): void {
    this.errors.push({
      message,
      line,
      column,
      severity: "error",
      ...(file ? { file } : {}),
    });
  }

  /**
   * Add a warning message.
   */
  protected addWarning(
    message: string,
    line: number,
    column: number,
    file?: string,
  ): void {
    this.warnings.push({
      message,
      line,
      column,
      severity: "warning",
      ...(file ? { file } : {}),
    });
  }
}
