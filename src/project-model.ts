// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Project Model
 *
 * This module defines the project model interfaces and provides a builder
 * that constructs the project model from the AST. It also performs validation
 * of the project structure, including VAR_GLOBAL and VAR_EXTERNAL resolution.
 */

import type {
  ReferenceKind,
  CompilationUnit,
  ConfigurationDeclaration,
  ResourceDeclaration,
  TaskDeclaration,
  ProgramInstance,
  ProgramDeclaration,
  FunctionDeclaration,
  FunctionBlockDeclaration,
  VarBlock,
  VarDeclaration,
  Expression,
  TypeDeclaration,
} from "./frontend/ast.js";
import type { CompileError, SourceSpan } from "./types.js";
import {
  externalTypeMismatch,
  typeDeclarationMap,
} from "./semantic/declared-type.js";

// =============================================================================
// Project Model Interfaces
// =============================================================================

/**
 * Library reference with namespace information.
 */
export interface LibraryReference {
  /** Library name */
  name: string;
  /** Namespace identifier for the library */
  namespace: string;
  /** Optional path to library files */
  path?: string;
}

/**
 * Project configuration for namespace and library management.
 */
export interface ProjectConfig {
  /** Project name */
  name: string;
  /** Namespace identifier (defaults to project name if not specified) */
  namespace?: string;
  /** Referenced libraries */
  libraries: LibraryReference[];
}

/**
 * Time value representation for task intervals.
 */
export interface TimeValue {
  /** Time in nanoseconds */
  nanoseconds: number;
  /** Original string representation */
  rawValue: string;
}

/**
 * Variable declaration in the project model.
 */
export interface ProjectVarDeclaration {
  name: string;
  typeName: string;
  maxLength?: number | string; // For STRING(n) / WSTRING(n) parameterized length; string for constant names
  /**
   * Declared initialiser, kept as the AST expression.
   *
   * Codegen lowers it with the same expression emitter it uses for statement
   * bodies. An earlier version flattened this to a string here, which silently
   * dropped every composite initialiser (array literals, structure
   * initializers) — `expressionToString` had no case for them — and forced
   * codegen to re-implement literal lowering for the string form.
   */
  initialValue?: Expression;
  isConstant: boolean;
  isRetain: boolean;
  address?: string;
  /** For inline ARRAY types (typeName like __INLINE_ARRAY_<T>) — bounds carried
   *  through so codegen can reconstruct Array1D<T, L, U>. Without this, a
   *  variable typed __INLINE_ARRAY_DINT emits as IEC___INLINE_ARRAY_DINT
   *  (an undefined type) because the bounds were dropped. */
  arrayDimensions?: Array<{ start: number; end: number }>;
  /** Element type for inline arrays (e.g. "DINT"). */
  elementTypeName?: string;
  /** Element length of an inline ARRAY OF STRING[n] / WSTRING[n]. */
  elementMaxLength?: number | string;
  /** Element reference levels for an inline array of pointers or references. */
  elementReferenceChain?: ReferenceKind[];
  /** Pointer/reference qualifier carried through from the AST TypeReference. */
  referenceKind?: string;
  /** Every reference level, outermost first, when there is more than one. */
  referenceChain?: ReferenceKind[];
}

/**
 * External variable declaration (reference to global).
 *
 * Carries the same type-shape metadata as ProjectVarDeclaration so codegen
 * can reconstruct Array1D<...> / IEC_Ptr<...> for VAR_EXTERNAL references
 * to inline-array or pointer globals. Without these, codegen falls through
 * to mapVarTypeToCpp's IEC_${name} default and emits broken types like
 * IEC___INLINE_ARRAY_DINT.
 */
export interface VarExternalDeclaration {
  name: string;
  typeName: string;
  maxLength?: number | string;
  arrayDimensions?: Array<{ start: number; end: number }>;
  elementTypeName?: string;
  elementMaxLength?: number | string;
  elementReferenceChain?: ReferenceKind[];
  referenceKind?: string;
  referenceChain?: ReferenceKind[];
  /** Location of the declaration, so a "no matching VAR_GLOBAL" diagnostic can
   *  point at the offending line instead of being emitted file-less. */
  sourceSpan?: SourceSpan;
}

/**
 * Program declaration in the project model.
 */
export interface ProgramDecl {
  name: string;
  varDeclarations: ProjectVarDeclaration[];
  varExternal: VarExternalDeclaration[];
  hasBody: boolean;
}

/**
 * Program instance declaration.
 */
export interface ProgramInstanceDecl {
  instanceName: string;
  programType: string;
  taskName?: string;
}

/**
 * Task declaration in the project model.
 */
export interface TaskDecl {
  name: string;
  interval?: TimeValue;
  priority?: number;
  programInstances: ProgramInstanceDecl[];
}

/**
 * Resource declaration in the project model.
 */
export interface ResourceDecl {
  name: string;
  processor: string;
  tasks: TaskDecl[];
}

/**
 * Configuration declaration in the project model.
 */
export interface ConfigurationDecl {
  name: string;
  globalVars: ProjectVarDeclaration[];
  resources: ResourceDecl[];
}

/**
 * Function declaration in the project model.
 */
export interface FunctionDecl {
  name: string;
  returnType: string;
  parameters: ProjectVarDeclaration[];
}

/**
 * Function block declaration in the project model.
 */
export interface FunctionBlockDecl {
  name: string;
  inputs: ProjectVarDeclaration[];
  outputs: ProjectVarDeclaration[];
  inouts: ProjectVarDeclaration[];
  locals: ProjectVarDeclaration[];
  /** VAR_EXTERNAL references to configuration globals. IEC 61131-3 permits a
   *  function block (unlike a function) to access globals via VAR_EXTERNAL. */
  varExternal: VarExternalDeclaration[];
}

/**
 * The complete project model.
 */
export interface ProjectModel {
  configurations: ConfigurationDecl[];
  programs: Map<string, ProgramDecl>;
  functions: Map<string, FunctionDecl>;
  functionBlocks: Map<string, FunctionBlockDecl>;

  /** Project configuration (optional, for namespace support) */
  config?: ProjectConfig;
}

/**
 * Get the effective namespace for a project model.
 * Returns the configured namespace, or the project name, or "strucpp" as fallback.
 */
export function getProjectNamespace(model: ProjectModel): string {
  if (model.config?.namespace) {
    return model.config.namespace;
  }
  if (model.config?.name) {
    return model.config.name;
  }
  return "strucpp";
}

/**
 * Resolve a qualified name to its namespace and local name.
 * Returns undefined if the name is not qualified.
 */
export function resolveQualifiedName(
  name: string,
): { namespace: string; localName: string } | undefined {
  const dotIndex = name.indexOf(".");
  if (dotIndex === -1) {
    return undefined;
  }
  return {
    namespace: name.substring(0, dotIndex),
    localName: name.substring(dotIndex + 1),
  };
}

/**
 * Convert an IEC qualified name to C++ qualified name.
 * Replaces dots with double colons.
 */
export function toQualifiedCppName(name: string): string {
  return name.replace(/\./g, "::");
}

/**
 * Convert an AST VarDeclaration to a ProjectVarDeclaration.
 *
 * Module-level so both the project-model builder and
 * {@link collectFileScopeGlobals} produce identical records.
 */
export function toProjectVarDeclaration(
  name: string,
  decl: VarDeclaration,
  block: VarBlock,
): ProjectVarDeclaration {
  // Use conditional spreading for optional properties to comply with exactOptionalPropertyTypes
  return {
    name,
    typeName: decl.type.name,
    isConstant: block.isConstant,
    isRetain: block.isRetain,
    ...(decl.initialValue !== undefined
      ? { initialValue: decl.initialValue }
      : {}),
    ...(decl.address !== undefined ? { address: decl.address } : {}),
    ...(decl.type.maxLength !== undefined
      ? { maxLength: decl.type.maxLength }
      : {}),
    // Carry inline-array metadata through so codegen can rebuild
    // Array1D<T, L, U> instead of falling through to mapVarTypeToCpp's
    // IEC_${name} branch (which produces IEC___INLINE_ARRAY_<T>).
    ...(decl.type.arrayDimensions !== undefined
      ? { arrayDimensions: decl.type.arrayDimensions }
      : {}),
    ...(decl.type.elementTypeName !== undefined
      ? { elementTypeName: decl.type.elementTypeName }
      : {}),
    ...(decl.type.elementMaxLength !== undefined
      ? { elementMaxLength: decl.type.elementMaxLength }
      : {}),
    ...(decl.type.elementReferenceChain !== undefined
      ? { elementReferenceChain: decl.type.elementReferenceChain }
      : {}),
    ...(decl.type.referenceKind !== undefined &&
    decl.type.referenceKind !== "none"
      ? { referenceKind: decl.type.referenceKind }
      : {}),
    ...(decl.type.referenceChain !== undefined
      ? { referenceChain: decl.type.referenceChain }
      : {}),
  };
}

/**
 * Collect the file-level VAR_GLOBAL blocks of a compilation unit, keyed by
 * upper-case name.
 *
 * These are a different animal from CONFIGURATION VAR_GLOBALs: they are emitted
 * as plain file-scope storage that every POU already reaches by name, with no
 * `GlobalVar<V>` wrapper and no mutex. A VAR_EXTERNAL that names one therefore
 * needs no pointer member and no pointer threading — the declaration only
 * documents the access, and the body resolves straight to the global. Both the
 * project model (which drops such externals from a POU's pointer-plumbing list)
 * and codegen (same, for function blocks) use this to tell the two apart.
 */
export function collectFileScopeGlobals(
  ast: CompilationUnit,
): Map<string, ProjectVarDeclaration> {
  const globals = new Map<string, ProjectVarDeclaration>();
  for (const block of ast.globalVarBlocks) {
    for (const decl of block.declarations) {
      for (const name of decl.names) {
        globals.set(
          name.toUpperCase(),
          toProjectVarDeclaration(name, decl, block),
        );
      }
    }
  }
  return globals;
}

/**
 * Result of building the project model.
 */
export interface ProjectModelResult {
  success: boolean;
  model: ProjectModel;
  errors: CompileError[];
  warnings: CompileError[];
}

// =============================================================================
// Time Literal Parsing
// =============================================================================

/**
 * Parse a TIME literal string to nanoseconds.
 * Supports formats like T#20ms, T#1s, T#100us, TIME#1h2m3s, etc.
 */
/**
 * Parse an IEC 61131-3 DATE literal (`D#YYYY-MM-DD` /
 * `DATE#YYYY-MM-DD`) into **days since the Unix epoch (UTC)**.
 *
 * Why days and not nanoseconds: `iec_date.hpp` stores `IEC_DATE` as
 * signed days, and helpers like `DT_FROM_DATE_AND_TOD` multiply the
 * raw stored value by `DT_NS_PER_DAY` to compose a DT — that math
 * only works if DATE is days.  An earlier version of this helper
 * lowered to nanoseconds, which silently broke `DATE_TO_DAYS`,
 * `DT_FROM_DATE_AND_TOD`, and every `TO_<int>(DATE)` conversion
 * (they'd return the raw ns count instead of the day count).
 *
 * Returns `0n` (Unix epoch) for any unparsable input rather than
 * throwing, mirroring `parseTimeLiteral`.
 */
export function parseDateLiteralToDays(literal: string): bigint {
  const stripped = literal.replace(/^(D|DATE)#/i, "");
  const m = stripped.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return 0n;
  const MS_PER_DAY = 86_400_000n;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return BigInt(ms) / MS_PER_DAY;
}

/**
 * Parse an IEC TIME_OF_DAY literal (`TOD#HH:MM:SS[.fff]` /
 * `TIME_OF_DAY#…`) into nanoseconds since midnight. The optional
 * fractional-seconds tail is treated as a decimal fraction of a
 * second, capped at sub-nanosecond precision (extra digits beyond
 * 9 are truncated, not rounded — there's no IEC-standardised
 * rounding mode). Returns 0 for unparsable input.
 */
export function parseTodLiteralToNs(literal: string): bigint {
  const stripped = literal.replace(/^(TOD|TIME_OF_DAY)#/i, "");
  const m = stripped.match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?$/);
  if (!m) return 0n;
  const hh = m[1] ?? "0";
  const mm = m[2] ?? "0";
  const ss = m[3] ?? "0";
  const frac = m[4] ?? "";
  const NS_PER_SEC = 1_000_000_000n;
  const NS_PER_MIN = 60n * NS_PER_SEC;
  const NS_PER_HOUR = 60n * NS_PER_MIN;
  const fracPadded = (frac + "000000000").slice(0, 9);
  return (
    BigInt(hh) * NS_PER_HOUR +
    BigInt(mm) * NS_PER_MIN +
    BigInt(ss) * NS_PER_SEC +
    BigInt(fracPadded || "0")
  );
}

/**
 * Parse an IEC DATE_AND_TIME literal (`DT#YYYY-MM-DD-HH:MM:SS[.fff]`
 * / `DATE_AND_TIME#…`) into nanoseconds since the Unix epoch (UTC).
 * Returns 0 for unparsable input.
 */
export function parseDtLiteralToNs(literal: string): bigint {
  const stripped = literal.replace(/^(DT|DATE_AND_TIME)#/i, "");
  const m = stripped.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})-(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?$/,
  );
  if (!m) return 0n;
  const y = m[1] ?? "0";
  const mo = m[2] ?? "0";
  const d = m[3] ?? "0";
  const hh = m[4] ?? "0";
  const mm = m[5] ?? "0";
  const ss = m[6] ?? "0";
  const frac = m[7] ?? "";
  const ms = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(hh),
    Number(mm),
    Number(ss),
  );
  const fracPadded = (frac + "000000000").slice(0, 9);
  return BigInt(ms) * 1_000_000n + BigInt(fracPadded || "0");
}

export function parseTimeLiteral(literal: string): TimeValue {
  const rawValue = literal;
  let nanoseconds = 0;

  // Remove T# or TIME# prefix (case insensitive)
  let value = literal.replace(/^(T|TIME)#/i, "");

  // Parse components: d (days), h (hours), m (minutes), s (seconds), ms (milliseconds), us (microseconds), ns (nanoseconds)
  const patterns = [
    { regex: /(\d+(?:\.\d+)?)d/i, multiplier: 24 * 60 * 60 * 1_000_000_000 },
    { regex: /(\d+(?:\.\d+)?)h/i, multiplier: 60 * 60 * 1_000_000_000 },
    { regex: /(\d+(?:\.\d+)?)m(?!s)/i, multiplier: 60 * 1_000_000_000 },
    { regex: /(\d+(?:\.\d+)?)s(?!$)/i, multiplier: 1_000_000_000 },
    { regex: /(\d+(?:\.\d+)?)ms/i, multiplier: 1_000_000 },
    { regex: /(\d+(?:\.\d+)?)us/i, multiplier: 1_000 },
    { regex: /(\d+(?:\.\d+)?)ns/i, multiplier: 1 },
    // Handle bare seconds at the end (e.g., T#1s)
    { regex: /(\d+(?:\.\d+)?)s$/i, multiplier: 1_000_000_000 },
  ];

  for (const { regex, multiplier } of patterns) {
    const match = value.match(regex);
    if (match && match[1] !== undefined) {
      nanoseconds += parseFloat(match[1]) * multiplier;
      value = value.replace(regex, "");
    }
  }

  return { nanoseconds, rawValue };
}

// =============================================================================
// Project Model Builder
// =============================================================================

/**
 * Builds a ProjectModel from a CompilationUnit AST.
 */
export class ProjectModelBuilder {
  private errors: CompileError[] = [];
  private warnings: CompileError[] = [];
  private programs: Map<string, ProgramDecl> = new Map();
  private functions: Map<string, FunctionDecl> = new Map();
  private functionBlocks: Map<string, FunctionBlockDecl> = new Map();
  private configurations: ConfigurationDecl[] = [];

  /** File-level VAR_GLOBALs by upper-case name — see collectFileScopeGlobals. */
  private fileScopeGlobals: Map<string, ProjectVarDeclaration> = new Map();

  /** The unit's type declarations by upper-case name, to compare declared types through aliases. */
  private typeDeclarations: Map<string, TypeDeclaration> = new Map();

  /** FUNCTION VAR_EXTERNALs that refer to no file-level global, checked against configuration globals. */
  private functionExternals: Array<{
    ext: VarExternalDeclaration;
    ownerLabel: string;
  }> = [];

  /**
   * Build the project model from an AST.
   */
  build(ast: CompilationUnit): ProjectModelResult {
    this.errors = [];
    this.warnings = [];
    this.programs = new Map();
    this.functions = new Map();
    this.functionBlocks = new Map();
    this.configurations = [];
    this.fileScopeGlobals = collectFileScopeGlobals(ast);
    this.typeDeclarations = typeDeclarationMap(ast.types);
    this.functionExternals = [];

    // First pass: collect all program, function, and function block declarations
    for (const prog of ast.programs) {
      this.processProgram(prog);
    }

    for (const func of ast.functions) {
      this.processFunction(func);
    }

    for (const fb of ast.functionBlocks) {
      this.processFunctionBlock(fb);
    }

    // Second pass: process configurations and validate references
    for (const config of ast.configurations) {
      this.processConfiguration(config);
    }

    // Third pass: validate VAR_EXTERNAL references
    this.validateExternalReferences();

    return {
      success: this.errors.length === 0,
      model: {
        configurations: this.configurations,
        programs: this.programs,
        functions: this.functions,
        functionBlocks: this.functionBlocks,
      },
      errors: this.errors,
      warnings: this.warnings,
    };
  }

  /**
   * Process a program declaration.
   */
  private processProgram(prog: ProgramDeclaration): void {
    const name = prog.name.toUpperCase();

    if (this.programs.has(name)) {
      this.addError(
        `Duplicate program declaration: ${prog.name}`,
        prog.sourceSpan.startLine,
        prog.sourceSpan.startCol,
      );
      return;
    }

    const varDeclarations: ProjectVarDeclaration[] = [];
    const varExternal: VarExternalDeclaration[] = [];

    for (const block of prog.varBlocks) {
      if (block.blockType === "VAR_EXTERNAL") {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            // Carry type-shape metadata through so codegen can rebuild
            // Array1D<...> / IEC_Ptr<...> instead of falling through to
            // mapVarTypeToCpp's IEC_${name} default.
            this.addVarExternal(
              varExternal,
              this.convertVarExternal(varName, decl),
              `program '${prog.name}'`,
            );
          }
        }
      } else {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            varDeclarations.push(toProjectVarDeclaration(varName, decl, block));
          }
        }
      }
    }

    this.programs.set(name, {
      name: prog.name,
      varDeclarations,
      varExternal,
      hasBody: prog.body.length > 0,
    });
  }

  /**
   * Process a function declaration.
   */
  private processFunction(func: FunctionDeclaration): void {
    const name = func.name.toUpperCase();

    if (this.functions.has(name)) {
      this.addError(
        `Duplicate function declaration: ${func.name}`,
        func.sourceSpan.startLine,
        func.sourceSpan.startCol,
      );
      return;
    }

    const parameters: ProjectVarDeclaration[] = [];

    for (const block of func.varBlocks) {
      if (block.blockType === "VAR_EXTERNAL") {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            this.checkFunctionExternal(
              this.convertVarExternal(varName, decl),
              `function '${func.name}'`,
            );
          }
        }
      }
      if (block.blockType === "VAR_INPUT") {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            parameters.push(toProjectVarDeclaration(varName, decl, block));
          }
        }
      }
    }

    this.functions.set(name, {
      name: func.name,
      returnType: func.returnType.name,
      parameters,
    });
  }

  /**
   * Process a function block declaration.
   */
  private processFunctionBlock(fb: FunctionBlockDeclaration): void {
    const name = fb.name.toUpperCase();

    if (this.functionBlocks.has(name)) {
      this.addError(
        `Duplicate function block declaration: ${fb.name}`,
        fb.sourceSpan.startLine,
        fb.sourceSpan.startCol,
      );
      return;
    }

    const inputs: ProjectVarDeclaration[] = [];
    const outputs: ProjectVarDeclaration[] = [];
    const inouts: ProjectVarDeclaration[] = [];
    const locals: ProjectVarDeclaration[] = [];
    const varExternal: VarExternalDeclaration[] = [];

    for (const block of fb.varBlocks) {
      // VAR_EXTERNAL references a configuration global — captured separately so
      // it's validated (and code-generated) as a global reference, not lumped
      // in with the FB's own locals.
      if (block.blockType === "VAR_EXTERNAL") {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            this.addVarExternal(
              varExternal,
              this.convertVarExternal(varName, decl),
              `function block '${fb.name}'`,
            );
          }
        }
        continue;
      }

      const target =
        block.blockType === "VAR_INPUT"
          ? inputs
          : block.blockType === "VAR_OUTPUT"
            ? outputs
            : block.blockType === "VAR_IN_OUT"
              ? inouts
              : locals;

      for (const decl of block.declarations) {
        for (const varName of decl.names) {
          target.push(toProjectVarDeclaration(varName, decl, block));
        }
      }
    }

    this.functionBlocks.set(name, {
      name: fb.name,
      inputs,
      outputs,
      inouts,
      locals,
      varExternal,
    });
  }

  /**
   * Process a configuration declaration.
   */
  private processConfiguration(config: ConfigurationDeclaration): void {
    const globalVars: ProjectVarDeclaration[] = [];

    // Collect VAR_GLOBAL declarations
    for (const block of config.varBlocks) {
      if (block.blockType === "VAR_GLOBAL") {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            globalVars.push(toProjectVarDeclaration(varName, decl, block));
          }
        }
      }
    }

    const resources: ResourceDecl[] = [];

    for (const resource of config.resources) {
      resources.push(this.processResource(resource, config.name));
    }

    this.configurations.push({
      name: config.name,
      globalVars,
      resources,
    });
  }

  /**
   * Process a resource declaration.
   */
  private processResource(
    resource: ResourceDeclaration,
    configName: string,
  ): ResourceDecl {
    const tasks: TaskDecl[] = [];

    // First, collect all tasks
    const taskMap = new Map<string, TaskDecl>();
    for (const task of resource.tasks) {
      const taskDecl = this.processTask(task);
      taskMap.set(task.name.toUpperCase(), taskDecl);
      tasks.push(taskDecl);
    }

    // Then, assign program instances to tasks
    for (const instance of resource.programInstances) {
      const instanceDecl = this.processProgramInstance(instance, configName);

      // Validate program type exists
      if (!this.programs.has(instance.programType.toUpperCase())) {
        this.addError(
          `Unknown program type '${instance.programType}' in program instance '${instance.instanceName}'`,
          instance.sourceSpan.startLine,
          instance.sourceSpan.startCol,
        );
      }

      // Add to appropriate task
      if (instance.taskName) {
        const task = taskMap.get(instance.taskName.toUpperCase());
        if (task) {
          task.programInstances.push(instanceDecl);
        } else {
          this.addError(
            `Unknown task '${instance.taskName}' in program instance '${instance.instanceName}'`,
            instance.sourceSpan.startLine,
            instance.sourceSpan.startCol,
          );
        }
      } else {
        // Program instance without task - add to first task or create warning
        const firstTask = tasks[0];
        if (firstTask !== undefined) {
          firstTask.programInstances.push(instanceDecl);
          this.addWarning(
            `Program instance '${instance.instanceName}' has no task assignment, assigned to '${firstTask.name}'`,
            instance.sourceSpan.startLine,
            instance.sourceSpan.startCol,
          );
        }
      }
    }

    return {
      name: resource.name,
      processor: resource.onType,
      tasks,
    };
  }

  /**
   * Process a task declaration.
   */
  private processTask(task: TaskDeclaration): TaskDecl {
    let interval: TimeValue | undefined;
    let priority: number | undefined;

    // Extract INTERVAL and PRIORITY from properties
    for (const [propName, expr] of task.properties) {
      const upperName = propName.toUpperCase();
      if (upperName === "INTERVAL") {
        interval = this.extractTimeValue(expr);
      } else if (upperName === "PRIORITY") {
        priority = this.extractIntValue(expr);
      }
    }

    // Use conditional spreading for optional properties to comply with exactOptionalPropertyTypes
    return {
      name: task.name,
      programInstances: [],
      ...(interval !== undefined ? { interval } : {}),
      ...(priority !== undefined ? { priority } : {}),
    };
  }

  /**
   * Process a program instance.
   */
  private processProgramInstance(
    instance: ProgramInstance,
    _configName: string,
  ): ProgramInstanceDecl {
    // Use conditional spreading for optional taskName to comply with exactOptionalPropertyTypes
    return {
      instanceName: instance.instanceName,
      programType: instance.programType,
      ...(instance.taskName !== undefined
        ? { taskName: instance.taskName }
        : {}),
    };
  }

  /**
   * Record a POU's VAR_EXTERNAL reference.
   *
   * A reference to a **file-level** VAR_GLOBAL is validated here and then
   * dropped: those globals are plain file-scope storage that the POU body
   * already resolves to by name, so keeping them would make codegen add a
   * `GlobalVar<V>*` member and shadow the very global being referenced. A
   * reference to a CONFIGURATION VAR_GLOBAL is kept for the pointer plumbing and
   * validated later by {@link validateExternalReferences}, once every
   * configuration has been processed.
   */
  private addVarExternal(
    varExternal: VarExternalDeclaration[],
    ext: VarExternalDeclaration,
    ownerLabel: string,
  ): void {
    const fileScope = this.fileScopeGlobals.get(ext.name.toUpperCase());
    if (!fileScope) {
      varExternal.push(ext);
      return;
    }
    this.checkExternalType(ext, ownerLabel, fileScope);
  }

  /**
   * A FUNCTION's VAR_EXTERNAL: its type is checked against the file-level global of its name here, or against the
   * configuration global once every configuration is known. A function's reference to no global is left as it was.
   */
  private checkFunctionExternal(
    ext: VarExternalDeclaration,
    ownerLabel: string,
  ): void {
    const fileScope = this.fileScopeGlobals.get(ext.name.toUpperCase());
    if (fileScope) this.checkExternalType(ext, ownerLabel, fileScope);
    else this.functionExternals.push({ ext, ownerLabel });
  }

  /** Report a VAR_EXTERNAL whose declared type is not the type of the global it refers to. */
  private checkExternalType(
    ext: VarExternalDeclaration,
    ownerLabel: string,
    global: ProjectVarDeclaration,
  ): void {
    const message = externalTypeMismatch(
      ext.name,
      ownerLabel,
      ext,
      global,
      this.typeDeclarations,
    );
    if (message === undefined) return;
    this.addError(
      message,
      ext.sourceSpan?.startLine ?? 0,
      ext.sourceSpan?.startCol ?? 0,
      ext.sourceSpan?.file,
    );
  }

  /**
   * Validate VAR_EXTERNAL references against VAR_GLOBAL declarations.
   */
  private validateExternalReferences(): void {
    // Build a map of all global variables across all configurations
    const globalVarMap = new Map<
      string,
      {
        typeName: string;
        configName: string;
        declaration: ProjectVarDeclaration;
      }
    >();

    for (const config of this.configurations) {
      for (const globalVar of config.globalVars) {
        const key = globalVar.name.toUpperCase();
        if (globalVarMap.has(key)) {
          // Global variable defined in multiple configurations - this is allowed
          // but we should check type consistency
          const existing = globalVarMap.get(key)!;
          if (
            existing.typeName.toUpperCase() !== globalVar.typeName.toUpperCase()
          ) {
            this.addWarning(
              `Global variable '${globalVar.name}' has different types in configurations '${existing.configName}' (${existing.typeName}) and '${config.name}' (${globalVar.typeName})`,
              0,
              0,
            );
          }
        } else {
          globalVarMap.set(key, {
            typeName: globalVar.typeName,
            configName: config.name,
            declaration: globalVar,
          });
        }
      }
    }

    // Check every POU that may declare VAR_EXTERNAL. IEC 61131-3 allows both
    // PROGRAMs and FUNCTION_BLOCKs to access globals this way (functions may
    // not, so they're intentionally not checked here).
    for (const prog of this.programs.values()) {
      this.checkVarExternalReferences(
        prog.varExternal,
        `program '${prog.name}'`,
        globalVarMap,
      );
    }
    for (const fb of this.functionBlocks.values()) {
      this.checkVarExternalReferences(
        fb.varExternal,
        `function block '${fb.name}'`,
        globalVarMap,
      );
    }
    for (const { ext, ownerLabel } of this.functionExternals) {
      const globalVar = globalVarMap.get(ext.name.toUpperCase());
      if (globalVar)
        this.checkExternalType(ext, ownerLabel, globalVar.declaration);
    }
  }

  /**
   * Validate a POU's VAR_EXTERNAL references against the project's globals,
   * emitting a diagnostic anchored at each declaration (so the editor can flag
   * the offending line) when a global is missing or its type disagrees.
   */
  private checkVarExternalReferences(
    externals: VarExternalDeclaration[],
    ownerLabel: string,
    globalVarMap: Map<
      string,
      {
        typeName: string;
        configName: string;
        declaration: ProjectVarDeclaration;
      }
    >,
  ): void {
    for (const ext of externals) {
      const globalVar = globalVarMap.get(ext.name.toUpperCase());
      const span = ext.sourceSpan;

      if (!globalVar) {
        this.addError(
          `VAR_EXTERNAL '${ext.name}' in ${ownerLabel} has no matching VAR_GLOBAL declaration`,
          span?.startLine ?? 0,
          span?.startCol ?? 0,
          span?.file,
        );
      } else {
        this.checkExternalType(ext, ownerLabel, globalVar.declaration);
      }
    }
  }

  /**
   * Build a VarExternalDeclaration from a VAR_EXTERNAL entry, carrying the
   * type-shape metadata codegen needs plus the source location so a
   * "no matching VAR_GLOBAL" diagnostic can point at the declaration.
   */
  private convertVarExternal(
    name: string,
    decl: VarDeclaration,
  ): VarExternalDeclaration {
    return {
      name,
      typeName: decl.type.name,
      sourceSpan: decl.sourceSpan,
      ...(decl.type.maxLength !== undefined
        ? { maxLength: decl.type.maxLength }
        : {}),
      ...(decl.type.arrayDimensions !== undefined
        ? { arrayDimensions: decl.type.arrayDimensions }
        : {}),
      ...(decl.type.elementTypeName !== undefined
        ? { elementTypeName: decl.type.elementTypeName }
        : {}),
      ...(decl.type.elementMaxLength !== undefined
        ? { elementMaxLength: decl.type.elementMaxLength }
        : {}),
      ...(decl.type.elementReferenceChain !== undefined
        ? { elementReferenceChain: decl.type.elementReferenceChain }
        : {}),
      ...(decl.type.referenceKind !== undefined &&
      decl.type.referenceKind !== "none"
        ? { referenceKind: decl.type.referenceKind }
        : {}),
      ...(decl.type.referenceChain !== undefined
        ? { referenceChain: decl.type.referenceChain }
        : {}),
    };
  }

  /**
   * Extract a TIME value from an expression.
   */
  private extractTimeValue(expr: Expression): TimeValue | undefined {
    if (expr.kind === "LiteralExpression") {
      const lit = expr;
      if (lit.literalType === "TIME" && typeof lit.value === "string") {
        return parseTimeLiteral(lit.value);
      }
      // Handle raw string that might be a time literal
      if (
        typeof lit.rawValue === "string" &&
        lit.rawValue.match(/^T#|^TIME#/i)
      ) {
        return parseTimeLiteral(lit.rawValue);
      }
    }
    return undefined;
  }

  /**
   * Extract an integer value from an expression.
   */
  private extractIntValue(expr: Expression): number | undefined {
    if (expr.kind === "LiteralExpression") {
      const lit = expr;
      if (typeof lit.value === "number") {
        return Math.floor(lit.value);
      }
    }
    return undefined;
  }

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
      ...(file !== undefined ? { file } : {}),
    });
  }

  /**
   * Add a warning message.
   */
  private addWarning(message: string, line: number, column: number): void {
    this.warnings.push({
      message,
      line,
      column,
      severity: "warning",
    });
  }
}

/**
 * Build a project model from an AST.
 * Convenience function that creates a builder and builds the model.
 */
export function buildProjectModel(ast: CompilationUnit): ProjectModelResult {
  const builder = new ProjectModelBuilder();
  return builder.build(ast);
}
