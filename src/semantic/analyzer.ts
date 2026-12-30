// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Semantic Analyzer
 *
 * Coordinates semantic analysis passes over the AST.
 * Builds symbol tables, performs type checking, and validates IEC semantics.
 */

import { checkSharedGlobalLockOrder } from "./shared-global-locks.js";
import type {
  ArrayLiteralExpression,
  AssertCall,
  CompilationUnit,
  ElementaryType,
  EnumType,
  Expression,
  FunctionBlockDeclaration,
  InterfaceDeclaration,
  PropertyDeclaration,
  FunctionCallExpression,
  MethodCallExpression,
  LiteralExpression,
  MethodDeclaration,
  MockFunctionStatement,
  TypeDeclaration,
  TypeDefinition,
  TypeReference,
  VarBlock,
  VarDeclaration,
  VariableExpression,
  Statement,
  TestFile,
  TestStatement,
  Visibility,
} from "../frontend/ast.js";
import type { CompileError, SourceSpan } from "../types.js";
import { describeInlineType } from "../frontend/lower-inline-types.js";
import { isQualifiedOnly } from "../frontend/attributes.js";
import { StdFunctionRegistry } from "./std-function-registry.js";
import { Scope, SymbolTables } from "./symbol-table.js";
import { TypeChecker } from "./type-checker.js";
import { testBuildContextOf } from "../testing/build-context.js";
import {
  resolveInstancePaths,
  type InstancePathEntry,
} from "./instance-paths.js";
import {
  fbLineage,
  fbLineageNames,
  functionBlockLookup,
  type FunctionBlockLookup,
} from "./fb-lineage.js";
import {
  getBitAccessWidth,
  resolveFieldType,
  resolveArrayElementType,
  buildEnumMemberMap,
  unqualifiedEnumDescriptors,
  isEnumType,
  typeName,
  describeType,
  resolveArrayShape,
  resolveArrayShapeByName,
  arrayDimSize,
  arrayTotalSize,
  type ArrayShape,
  type EnumMemberEntry,
} from "./type-utils.js";
import {
  externalTypeMismatch,
  declaredTypeOf,
  formatDeclaredType,
  typeDeclarationMap,
} from "./declared-type.js";
import {
  bareVariableNames,
  isEnArgument,
  isEnoArgument,
  lineageMembers,
  stripEnEno,
  walkAST,
} from "../ast-utils.js";
import {
  exactIntegerLiteralValue,
  IEC_INTEGER_MAX,
  IEC_INTEGER_MIN,
} from "../literal-utils.js";

// =============================================================================
// Located Variable Address Parsing
// =============================================================================

/**
 * Parsed components of a located variable address.
 */
/** What a method call is made on: the caller itself, its base, or an instance of `type`. */
/** What an access names: a method or a property. */
type MemberKind = "method" | "property";

type CallReceiver =
  | { kind: "self" }
  | { kind: "super" }
  | { kind: "instance"; type: string };
const SELF: CallReceiver = { kind: "self" };
const SUPER: CallReceiver = { kind: "super" };

interface ParsedAddress {
  area: "I" | "Q" | "M"; // Input, Output, Memory
  size: "X" | "B" | "W" | "D" | "L"; // Bit, Byte, Word, DWord, LWord
  byteIndex: number;
  bitIndex: number;
}

/**
 * Parse a located variable address string.
 * @param address Address string like "%IX0.0" or "%QW10"
 * @returns Parsed address components or null if invalid
 */
function parseAddress(address: string): ParsedAddress | null {
  // Pattern: %<area><size><byte_index>.<bit_index>
  // Examples: %IX0.0, %QX2.3, %IW10, %QW5, %MW100, %MD50
  const match = address.match(/^%([IQM])([XBWDL]?)(\d+)(?:\.(\d+))?$/i);
  if (!match) {
    return null;
  }

  const area = match[1]!.toUpperCase() as "I" | "Q" | "M";
  let size = match[2]?.toUpperCase() as "X" | "B" | "W" | "D" | "L" | undefined;
  const byteIndex = parseInt(match[3]!, 10);
  const bitIndex = match[4] ? parseInt(match[4], 10) : 0;

  // Default size to X (bit) if not specified and bit index is present
  if (!size) {
    size = "X";
  }

  return { area, size, byteIndex, bitIndex };
}

/** IEC operators CODESYS refuses as method names; type conversions are checked through the registry. */
const OPERATOR_NAMES: ReadonlySet<string> = new Set([
  ...["ADD", "SUB", "MUL", "DIV", "MOD", "EXPT", "MOVE"],
  ...["SEL", "MAX", "MIN", "LIMIT", "MUX"],
  ...["GT", "GE", "EQ", "LE", "LT", "NE", "AND", "OR", "XOR", "NOT"],
  ...["SHL", "SHR", "ROL", "ROR", "ABS", "SQRT", "LN", "LOG", "EXP"],
  ...["SIN", "COS", "TAN", "ASIN", "ACOS", "ATAN", "TRUNC", "TRUNC_INT"],
  ...["ADR", "BITADR", "SIZEOF", "INDEXOF", "LOWER_BOUND", "UPPER_BOUND"],
]);

/**
 * Variable-block kinds that may carry a physical location ("AT %...").
 *
 * IEC 61131-3 allows located declarations in VAR and VAR_GLOBAL only — interface
 * sections describe a call contract, not hardware. The editor enforces the same
 * set at edit and load time (DISALLOWED_LOCATION_CLASSES, GitHub issue #904), so
 * enforcing it here keeps hand-written and editor-authored ST consistent.
 *
 * VAR_EXTERNAL is the sharpest case: it references storage a CONFIGURATION
 * VAR_GLOBAL owns, codegen emits it as `GlobalVar<T>*` and collects located
 * variables from local declarations only, so an address written there is silently
 * dropped while also duplicating the address the global legitimately claims.
 */
const LOCATABLE_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "VAR",
  "VAR_GLOBAL",
]);

/**
 * The bank a located address lives in: its area and its size class.
 *
 * Two addresses can only collide within one bank. The image is not flat memory
 * -- each size class has its own array in the runtime (bool_memory[][],
 * int_memory[], dint_memory[], lint_memory[]) and the index selects an element
 * of THAT array -- so %MW0 and %MD0 name unrelated storage rather than
 * overlapping bytes.
 */
function bankKey(parsed: ParsedAddress): string {
  return `${parsed.area}${parsed.size}`;
}

/**
 * The first slot a located address names, as a linear index into its bank.
 *
 * Bit addresses linearise as `byte*8 + bit` so that consecutive bits are
 * consecutive slots across a byte boundary (%IX0.7 and %IX1.0 are slots 7 and
 * 8). Every other size class indexes its array directly.
 */
function firstSlot(parsed: ParsedAddress): number {
  return parsed.size === "X"
    ? parsed.byteIndex * 8 + parsed.bitIndex
    : parsed.byteIndex;
}

/**
 * Elementary types that may sit at an address of the given size.
 *
 * For an array, this is checked against the ELEMENT type: `ARRAY [0..66] OF
 * WORD AT %MW60` occupies 67 consecutive WORD slots, so what has to fit the
 * `W` size class is WORD, not the array as a whole.
 */
function getCompatibleTypes(size: "X" | "B" | "W" | "D" | "L"): string[] {
  switch (size) {
    case "X":
      return ["BOOL"];
    case "B":
      return ["BYTE", "USINT", "SINT"];
    case "W":
      return ["WORD", "INT", "UINT"];
    case "D":
      return ["DWORD", "DINT", "UDINT", "REAL"];
    case "L":
      return ["LWORD", "LINT", "ULINT", "LREAL"];
  }
}

/**
 * What a located declaration actually occupies in the process image.
 *
 * A plain variable takes one slot and must itself fit the size class. An array
 * takes one slot PER ELEMENT, laid out consecutively from the declared address,
 * and it is the element type that must fit -- `HR AT %MW60 : ARRAY [0..66] OF
 * WORD` means %MW60 through %MW126, each a WORD (openplc-editor#565).
 *
 * Arrays are supported here because nothing in the descriptor table stands in
 * the way: it is flat, one `{area, size, index, pointer}` row per slot, so an
 * array is N rows rather than a new mechanism. (The pre-strucpp toolchain
 * refused these because MatIEC could not express them at all; that constraint
 * left with MatIEC.)
 *
 * Returns a `reason` instead of a shape for the array forms that have no
 * meaningful linear layout. Each is rejected with its own sentence rather than
 * falling through to the type-compatibility error, which would otherwise
 * report the compiler's internal `__INLINE_ARRAY_<T>` spelling at the user.
 */
type LocatedShape =
  | { elementTypeName: string; slotCount: number; reason?: undefined }
  | { reason: string; elementTypeName?: undefined; slotCount?: undefined };

function resolveLocatedShape(
  type: TypeReference,
  ast: CompilationUnit,
): LocatedShape {
  // A variable-length array carries no bounds anywhere — the AST builder
  // records only its rank, in the synthetic `__VLA_<rank>_<T>` name — so
  // `resolveArrayShape` cannot see it and it would otherwise fall through to
  // the scalar branch and be reported as an incompatible type named
  // `__VLA_1D_WORD`. Catch it here so the message says what is actually wrong.
  if (type.name.toUpperCase().startsWith("__VLA_")) {
    return {
      reason: `its length is not known at compile time. A located array needs constant bounds, because each element is bound to a fixed address before the program runs`,
    };
  }

  const shape: ArrayShape | undefined = resolveArrayShape(type, ast);
  if (!shape) {
    // Not an array: the declaration is the slot, and its own type is what
    // has to fit the size class.
    return { elementTypeName: type.name, slotCount: 1 };
  }

  if (shape.dims.length !== 1) {
    return {
      reason: `a ${shape.dims.length}-dimensional array has no single linear run of addresses to occupy. Declare it unlocated, or use a one-dimensional array`,
    };
  }

  const dim = shape.dims[0];
  if (!dim) {
    // `ARRAY [*]` or a bound that isn't a compile-time constant. The runtime
    // binds each element to a fixed address, so the count has to be known
    // when the descriptor table is emitted -- not when the program runs.
    return {
      reason: `its length is not known at compile time. A located array needs constant bounds, because each element is bound to a fixed address before the program runs`,
    };
  }

  const slotCount = arrayDimSize(dim);
  if (slotCount === undefined || slotCount <= 0) {
    return { reason: `its declared bounds are empty` };
  }

  return { elementTypeName: shape.elementTypeName, slotCount };
}

// =============================================================================
// Analysis Result
// =============================================================================

/**
 * Result of semantic analysis.
 */
export interface SemanticAnalysisResult {
  /** Whether analysis was successful (no errors) */
  success: boolean;

  /** Symbol tables built during analysis */
  symbolTables: SymbolTables;

  /** Errors found during analysis */
  errors: CompileError[];

  /** Warnings found during analysis */
  warnings: CompileError[];

  /** Distinct instance paths and globals reached from `instance_paths` POUs; filled with `externalInstancePaths`. */
  instancePaths: InstancePathEntry[];
}

/** Options of {@link SemanticAnalyzer.analyze}. */
export interface SemanticAnalysisOptions {
  /** Compile instance paths and globals of `instance_paths` POUs as host calls. */
  externalInstancePaths?: boolean;
  /** Source files whose programs, configurations and top-level globals the host owns (all when undefined). */
  externalSources?: readonly string[];
  /** Top-level VAR_GLOBALs stay plain storage instead of shared `GlobalVar<V>` objects (a library build). */
  plainTopLevelGlobals?: boolean;
}

// =============================================================================
// Semantic Analyzer
// =============================================================================

/**
 * Semantic analyzer for IEC 61131-3 programs.
 *
 * Performs the following passes:
 * 1. Symbol table building - Index all declarations
 * 2. Type checking - Verify type correctness
 * 3. Semantic validation - Check IEC semantic rules
 */
/**
 * Why an `AT` operand cannot be compiled, in the words the user needs.
 *
 * Every place that reads an `AT` operand — POU-local `VAR`, top-level
 * `VAR_GLOBAL`, `CONFIGURATION VAR_GLOBAL` — reaches the same two dead ends, so
 * the wording lives here rather than three times over. An alias reported as an
 * "invalid address format" sends the user looking for a typo in something that
 * is spelled correctly, and that is exactly what happened in the CONFIGURATION
 * path while the POU path had already been taught better.
 */
export function unusableAddressMessage(decl: VarDeclaration): string {
  if (decl.addressKind === "alias") {
    // The parser accepts `AT Motor_Start` so the OpenPLC Editor can read its own
    // declarations with this parser. A compile is a different matter: an alias
    // names an I/O channel the editor knows about and the compiler does not, so
    // it has to have been resolved to a real address before we get here.
    return (
      `'${decl.address}' is an I/O alias, not an address, and it was not resolved before compiling. ` +
      `Check that '${decl.address}' still names a channel in the device configuration; ` +
      `a variable bound to an alias that no longer exists is left unlocated.`
    );
  }
  return `Invalid address format: ${decl.address}`;
}

/**
 * Information about a located variable for validation.
 */
interface LocatedVarInfo {
  name: string;
  address: string;
  parsed: ParsedAddress;
  typeName: string;
  /** "configuration" covers CONFIGURATION VAR_GLOBAL ... AT. Those live in
   *  ast.configurations[].varBlocks rather than ast.globalVarBlocks, so they are
   *  gathered during validation (collectConfigurationLocatedVars) instead of
   *  during symbol building. */
  scopeType: "program" | "function" | "functionBlock" | "configuration";
  scopeName: string;
  declaration: VarDeclaration;
}

/**
 * Context for undeclared variable checking within a POU scope.
 */
interface UndeclaredVarContext {
  functionName?: string;
  fbName?: string;
  methodName?: string;
  propertyName?: string;
}

export class SemanticAnalyzer {
  private symbolTables: SymbolTables;
  /** Methods of the block whose bodies are being validated: an unqualified call to one is not a standard function. */
  private ownMethodNames: ReadonlySet<string> = new Set();
  private typeChecker: TypeChecker;
  private stdRegistry = new StdFunctionRegistry();
  private enumMemberMap: Map<string, EnumMemberEntry> = new Map();
  /** Uppercase names of the TYPEs hoisted from the test file being analyzed. */
  private testTypeNames = new Set<string>();
  private errors: CompileError[] = [];
  private warnings: CompileError[] = [];

  /** Track all located variables for duplicate detection */
  private locatedVars: LocatedVarInfo[] = [];

  constructor() {
    this.symbolTables = new SymbolTables();
    this.typeChecker = new TypeChecker(this.symbolTables, this.stdRegistry);
  }

  /**
   * Analyze a compilation unit.
   * @param ast The compilation unit to analyze
   * @param existingSymbolTables Optional pre-populated symbol tables (e.g., with library symbols)
   */
  analyze(
    ast: CompilationUnit,
    existingSymbolTables?: SymbolTables,
    options: SemanticAnalysisOptions = {},
  ): SemanticAnalysisResult {
    this.errors = [];
    this.warnings = [];
    this.locatedVars = [];

    // Use provided symbol tables (with library symbols pre-registered) or create new ones
    if (existingSymbolTables) {
      this.symbolTables = existingSymbolTables;
      this.typeChecker = new TypeChecker(this.symbolTables, this.stdRegistry);
    }

    // Pass 1: Build symbol tables
    this.buildSymbolTables(ast);

    // Reported before the gates below so a type error in any merged source cannot hide
    // an undefined type — and excluded from them, so the reverse cannot happen either.
    const errorsBeforeTypeReferences = this.errors.length;
    this.validateTypeReferences(ast);
    const typeReferenceErrors = this.errors.length - errorsBeforeTypeReferences;

    const paths = resolveInstancePaths(ast, this.symbolTables, {
      external: options.externalInstancePaths === true,
      ...(options.externalSources !== undefined
        ? { externalSources: options.externalSources }
        : {}),
    });
    this.errors.push(...paths.errors);

    // Pass 2: Type checking
    if (this.errors.length - typeReferenceErrors === 0) {
      const typeResult = this.typeChecker.check(ast);
      this.errors.push(...typeResult.errors);
      this.warnings.push(...typeResult.warnings);
    }

    // Pass 3: Semantic validation
    if (this.errors.length - typeReferenceErrors === 0) {
      this.validateSemantics(ast);
      this.errors.push(
        ...checkSharedGlobalLockOrder(ast, {
          plainTopLevelGlobals: options.plainTopLevelGlobals === true,
          instancePaths: {
            external: options.externalInstancePaths === true,
            ...(options.externalSources !== undefined
              ? { externalSources: options.externalSources }
              : {}),
          },
          isLibraryFBType: (name) =>
            this.symbolTables.lookupFunctionBlock(name) !== undefined,
        }),
      );
    }

    return {
      success: this.errors.length === 0,
      symbolTables: this.symbolTables,
      errors: this.errors,
      warnings: this.warnings,
      instancePaths: paths.entries,
    };
  }

  /**
   * Resolve a type name to its registered type (preserves enum typeKind)
   * or fall back to a generic elementary type for unknown/user-defined types.
   */
  private resolveVarType(typeName: string): EnumType | ElementaryType {
    const typeSymbol = this.symbolTables.globalScope.lookup(typeName);
    return typeSymbol?.kind === "type" && typeSymbol.resolvedType
      ? (typeSymbol.resolvedType as EnumType | ElementaryType)
      : { typeKind: "elementary" as const, name: typeName, sizeBits: 0 };
  }

  /**
   * Build symbol tables from the AST.
   */
  private buildSymbolTables(ast: CompilationUnit): void {
    // Register type declarations
    for (const typeDecl of ast.types) {
      try {
        // Use enum typeKind for EnumDefinition so CASE and type checks work correctly
        const resolvedType: EnumType | ElementaryType =
          typeDecl.definition.kind === "EnumDefinition"
            ? {
                typeKind: "enum" as const,
                name: typeDecl.name,
                values: typeDecl.definition.members.map((m) => m.name),
              }
            : {
                typeKind: "elementary" as const,
                name: typeDecl.name,
                sizeBits: 0,
              };
        this.symbolTables.globalScope.defineOrReplace({
          name: typeDecl.name,
          kind: "type",
          declaration: typeDecl,
          resolvedType,
        });

        // Surface each enum member as a separate `EnumValueSymbol`
        // in the global scope.  Type-checking uses the
        // `enumMemberMap` built below for resolution, but
        // autocomplete walks `scope.getAllSymbols()` — without
        // these entries, bare enum values (`Stopped`, `Running`, …)
        // never appear in the suggestion list even though the
        // language accepts them.  Skip names already claimed by a
        // real symbol (e.g. a global variable with the same
        // identifier) to avoid silently shadowing them.
        // An inline enumeration's members belong to its POU, not the global scope.
        if (
          typeDecl.definition.kind === "EnumDefinition" &&
          typeDecl.inline?.owner === undefined &&
          !isQualifiedOnly(typeDecl.attributes)
        ) {
          typeDecl.definition.members.forEach((member, index) => {
            if (this.symbolTables.globalScope.hasLocal(member.name)) return;
            this.symbolTables.globalScope.defineOrReplace({
              name: member.name,
              kind: "enumValue",
              enumType: typeDecl.name,
              // Ordinal default; explicit values (`MEMBER := 5`) are
              // resolved by the analyzer's expression pass elsewhere
              // and not consumed by autocomplete.
              value: index,
            });
          });
        }
      } catch (err) {
        if (err instanceof Error) {
          this.addError(
            err.message,
            typeDecl.sourceSpan.startLine,
            typeDecl.sourceSpan.startCol,
            typeDecl.sourceSpan.file,
          );
        }
      }
    }

    // Build reverse lookup map: enum member name → owning enum type
    this.enumMemberMap = buildEnumMemberMap(
      unqualifiedEnumDescriptors(this.symbolTables.globalScope.getAllSymbols()),
    );

    // Register function declarations
    for (const funcDecl of ast.functions) {
      try {
        const returnType = this.resolveVarType(
          funcDecl.returnType.name.toUpperCase(),
        );
        this.symbolTables.globalScope.defineOrReplace({
          name: funcDecl.name,
          kind: "function",
          declaration: funcDecl,
          returnType,
          parameters: [],
        });

        // Create local scope for function
        const scope = this.symbolTables.createFunctionScope(funcDecl.name);
        this.buildVarBlockSymbols(
          funcDecl.varBlocks,
          scope,
          "function",
          funcDecl.name,
          false,
        );
      } catch (err) {
        if (err instanceof Error) {
          this.addError(
            err.message,
            funcDecl.sourceSpan.startLine,
            funcDecl.sourceSpan.startCol,
            funcDecl.sourceSpan.file,
          );
        }
      }
    }

    // Register function block declarations
    for (const fbDecl of ast.functionBlocks) {
      try {
        this.symbolTables.globalScope.defineOrReplace({
          name: fbDecl.name,
          kind: "functionBlock",
          declaration: fbDecl,
          inputs: [],
          outputs: [],
          inouts: [],
          locals: [],
        });

        // Create local scope for function block
        const scope = this.symbolTables.createFBScope(fbDecl.name);
        this.buildVarBlockSymbols(
          fbDecl.varBlocks,
          scope,
          "functionBlock",
          fbDecl.name,
          true,
        );

        // Create method scopes (parent = FB scope for correct lookup chain)
        for (const method of fbDecl.methods) {
          try {
            const methodScope = this.symbolTables.createMethodScope(
              fbDecl.name,
              method.name,
            );
            this.buildVarBlockSymbols(
              method.varBlocks,
              methodScope,
              "functionBlock",
              fbDecl.name,
              false,
            );
            // Register method return variable (MethodName := value)
            if (method.returnType) {
              const retType = this.resolveVarType(method.returnType.name);
              methodScope.define({
                name: method.name,
                kind: "variable",
                type: retType,
                declaration: undefined as unknown as VarDeclaration,
                isInput: false,
                isOutput: false,
                isInOut: false,
                isExternal: false,
                isGlobal: false,
                isRetain: false,
              });
            }
          } catch (methodErr) {
            if (methodErr instanceof Error) {
              this.addError(
                methodErr.message,
                method.sourceSpan.startLine,
                method.sourceSpan.startCol,
                method.sourceSpan.file,
              );
            }
          }
        }
      } catch (err) {
        if (err instanceof Error) {
          this.addError(
            err.message,
            fbDecl.sourceSpan.startLine,
            fbDecl.sourceSpan.startCol,
            fbDecl.sourceSpan.file,
          );
        }
      }
    }

    // Register interface declarations as types (so they can be used in IMPLEMENTS and var types)
    for (const ifaceDecl of ast.interfaces) {
      try {
        const resolvedType: ElementaryType = {
          typeKind: "elementary",
          name: ifaceDecl.name,
          sizeBits: 0,
        };
        this.symbolTables.globalScope.defineOrReplace({
          name: ifaceDecl.name,
          kind: "type",
          declaration:
            undefined as unknown as import("../frontend/ast.js").TypeDeclaration,
          resolvedType,
        });
      } catch (err) {
        if (err instanceof Error) {
          this.addError(
            err.message,
            ifaceDecl.sourceSpan.startLine,
            ifaceDecl.sourceSpan.startCol,
            ifaceDecl.sourceSpan.file,
          );
        }
      }
    }

    // Register program declarations
    for (const progDecl of ast.programs) {
      try {
        this.symbolTables.globalScope.defineOrReplace({
          name: progDecl.name,
          kind: "program",
          declaration: progDecl,
          variables: [],
        });

        // Create local scope for program
        const scope = this.symbolTables.createProgramScope(progDecl.name);
        this.buildVarBlockSymbols(
          progDecl.varBlocks,
          scope,
          "program",
          progDecl.name,
          true,
        );
      } catch (err) {
        if (err instanceof Error) {
          this.addError(
            err.message,
            progDecl.sourceSpan.startLine,
            progDecl.sourceSpan.startCol,
            progDecl.sourceSpan.file,
          );
        }
      }
    }

    // Register global variable declarations
    for (const block of ast.globalVarBlocks) {
      for (const decl of block.declarations) {
        // An `AT` operand on a TOP-LEVEL global is checked here, per
        // declaration, because nothing downstream looks at it: codegen emits
        // these as plain `inline` storage and only CONFIGURATION VAR_GLOBALs
        // reach `locatedVars[]` / `locatedGlobals[]`.
        //
        // The two cases part company on whether the source can be compiled at
        // all. An unresolved alias cannot: no address exists for it, so it is
        // an error, exactly as it is in a POU — left unchecked it compiled
        // clean and produced an unlocated variable, the silent failure the
        // alias diagnostic exists to prevent, newly reachable because this
        // grammar now accepts an identifier wherever it accepts an address. A
        // well-formed `%` address is a compilable program whose address this
        // compiler cannot bind, so it warns and carries on: the variable is
        // built, unlocated, and the user is told where to move it rather than
        // having a build refused over something that used to pass.
        if (decl.address) {
          if (parseAddress(decl.address)) {
            this.addWarning(
              `Located variable '${decl.names[0] ?? ""}' at ${decl.address} is declared in a top-level VAR_GLOBAL, ` +
                `where the compiler cannot bind it, so the address is ignored. ` +
                `Move it to CONFIGURATION VAR_GLOBAL to have it located.`,
              decl.sourceSpan.startLine,
              decl.sourceSpan.startCol,
              decl.sourceSpan.file,
            );
          } else {
            this.addError(
              unusableAddressMessage(decl),
              decl.sourceSpan.startLine,
              decl.sourceSpan.startCol,
              decl.sourceSpan.file,
            );
          }
        }
        for (const name of decl.names) {
          try {
            const varType = this.resolveVarType(decl.type.name);
            if (block.isConstant) {
              this.symbolTables.globalScope.define({
                name,
                kind: "constant",
                declaration: decl,
                type: varType,
              });
            } else {
              this.symbolTables.globalScope.define({
                name,
                kind: "variable",
                declaration: decl,
                type: varType,
                isInput: false,
                isOutput: false,
                isInOut: false,
                isExternal: false,
                isGlobal: true,
                isRetain: block.isRetain,
                address: decl.address,
              });
            }
          } catch (err) {
            if (err instanceof Error) {
              this.addError(
                err.message,
                decl.sourceSpan.startLine,
                decl.sourceSpan.startCol,
                decl.sourceSpan.file,
              );
            }
          }
        }
      }
    }
  }

  /**
   * Build symbols from variable blocks.
   */
  private buildVarBlockSymbols(
    varBlocks: CompilationUnit["programs"][0]["varBlocks"],
    scope: ReturnType<typeof this.symbolTables.createProgramScope>,
    scopeType: "program" | "function" | "functionBlock",
    scopeName: string,
    /**
     * Whether declarations here belong to something with instance storage.
     *
     * False for a FUNCTION and for a METHOD: neither has an instance, their
     * locals are stack temporaries, and RETAIN over a stack slot is
     * meaningless. `scopeType` cannot answer this — a method reports
     * "functionBlock" so its located variables are rejected the same way an
     * FB's are, and overloading it would change that unrelated rule.
     */
    hasInstanceState: boolean,
  ): void {
    for (const block of varBlocks) {
      this.validateVarModifiers(block, hasInstanceState);

      for (const decl of block.declarations) {
        for (const name of decl.names) {
          try {
            const varType = this.resolveVarType(decl.type.name);
            if (block.isConstant) {
              scope.define({
                name,
                kind: "constant",
                declaration: decl,
                type: varType,
              });
            } else {
              scope.define({
                name,
                kind: "variable",
                declaration: decl,
                type: varType,
                isInput: block.blockType === "VAR_INPUT",
                isOutput: block.blockType === "VAR_OUTPUT",
                isInOut: block.blockType === "VAR_IN_OUT",
                isExternal: block.blockType === "VAR_EXTERNAL",
                isGlobal: block.blockType === "VAR_GLOBAL",
                isRetain: block.isRetain,
                address: decl.address,
              });

              // Track located variables for validation.
              //
              // Only VAR and VAR_GLOBAL may own an address (see
              // LOCATABLE_BLOCK_TYPES). Report and do NOT record the declaration,
              // so a located VAR_EXTERNAL cannot also collide with the global that
              // legitimately claims the address.
              if (decl.address && !LOCATABLE_BLOCK_TYPES.has(block.blockType)) {
                this.addError(
                  `Variable '${name}' in ${block.blockType} cannot have a location ('AT ${decl.address}'). Only VAR and VAR_GLOBAL declarations may be located.` +
                    (block.blockType === "VAR_EXTERNAL"
                      ? ` A VAR_EXTERNAL references storage owned by a CONFIGURATION VAR_GLOBAL — declare the address on that VAR_GLOBAL and drop it here.`
                      : ` Move '${name}' to a VAR block, or to CONFIGURATION VAR_GLOBAL if other POUs need it.`),
                  decl.sourceSpan.startLine,
                  decl.sourceSpan.startCol,
                  decl.sourceSpan.file,
                );
              } else if (decl.address) {
                const parsed = parseAddress(decl.address);
                if (parsed) {
                  this.locatedVars.push({
                    name,
                    address: decl.address,
                    parsed,
                    typeName: decl.type.name,
                    scopeType,
                    scopeName,
                    declaration: decl,
                  });
                } else {
                  this.addError(
                    unusableAddressMessage(decl),
                    decl.sourceSpan.startLine,
                    decl.sourceSpan.startCol,
                    decl.sourceSpan.file,
                  );
                }
              }
            }
          } catch (err) {
            if (err instanceof Error) {
              this.addError(
                err.message,
                decl.sourceSpan.startLine,
                decl.sourceSpan.startCol,
                decl.sourceSpan.file,
              );
            }
          }
        }
      }
    }
  }

  /**
   * Validate IEC 61131-3 semantic rules.
   */
  private validateSemantics(ast: CompilationUnit): void {
    // Validate undeclared variable usage
    this.validateUndeclaredVariables(ast);

    // Validate located variables
    this.validateLocatedVariables(ast);

    // Validate CONSTANT assignment restrictions
    this.validateConstantAssignments(ast);

    // Validate OOP property/member name collisions
    this.validatePropertyNameCollisions(ast);

    this.validateMethodNameCollisions(ast);

    this.validateInterfaceProperties(ast);

    // Validate OOP modifier contradictions
    this.validateOOPModifiers(ast);

    // Validate abstract FB instantiation
    this.validateAbstractInstantiation(ast);

    // Validate property write access (read-only check)
    this.validatePropertyAccess(ast);

    // Validate access modifier enforcement
    this.validateAccessModifiers(ast);

    // Validate bit access bounds and ADR l-value targets
    this.validateExpressions(ast);

    // Validate array initializer shape/size and subscript counts
    this.validateArrayShapes(ast);

    // Validate that structure initializers only appear where IEC allows them
    this.validateStructInitializerPlacement(ast);

    // Validate that integer literals fit an IEC integer type
    this.validateIntegerLiteralRange(ast);

    // TODO: Implement additional semantic validation
    // - Check CASE statement coverage
    // - Validate reference operations
    // - Check for unreachable code
  }

  /**
   * Validate array declarations and array accesses against the declared shape:
   *
   *   - an initializer's nesting must match the array's rank
   *   - an initializer must not supply more values than the array (or a row) holds
   *   - a subscript must supply one index per dimension
   *
   * All three were previously invisible here: a nesting or rank mistake surfaced
   * as a C++ error against generated code, and an over-long initializer was
   * silently truncated by the runtime container's constructor.
   *
   * Every check is skipped rather than guessed at when the shape isn't statically
   * known (variable-length `ARRAY[*]`, non-constant bounds, a type that doesn't
   * resolve), so this can only ever add diagnostics for definite mistakes.
   */
  private validateArrayShapes(ast: CompilationUnit): void {
    // Globals are visible to every POU, and are the fallback when a name isn't
    // one of the POU's own variables.
    const globals = new Map<string, TypeReference>();
    const addDecls = (
      blocks: VarBlock[],
      into: Map<string, TypeReference>,
    ): void => {
      for (const block of blocks) {
        for (const decl of block.declarations) {
          for (const name of decl.names)
            into.set(name.toUpperCase(), decl.type);
        }
      }
    };
    addDecls(ast.globalVarBlocks, globals);
    for (const config of ast.configurations)
      addDecls(config.varBlocks, globals);

    // Declaration initializers, everywhere a declaration can appear.
    for (const block of ast.globalVarBlocks) {
      this.checkVarBlockInitializers(block, ast);
    }
    for (const config of ast.configurations) {
      for (const block of config.varBlocks) {
        this.checkVarBlockInitializers(block, ast);
      }
    }
    for (const typeDecl of ast.types) {
      if (typeDecl.definition.kind !== "StructDefinition") continue;
      for (const field of typeDecl.definition.fields) {
        this.checkDeclarationInitializer(field, ast);
      }
    }

    // Per-POU: initializers plus the subscript counts in its body.
    const checkPou = (blocks: VarBlock[], bodies: Statement[][]): void => {
      const scope = new Map(globals);
      addDecls(blocks, scope);
      for (const block of blocks) this.checkVarBlockInitializers(block, ast);
      for (const body of bodies) this.checkSubscriptCounts(body, scope, ast);
    };

    for (const prog of ast.programs) checkPou(prog.varBlocks, [prog.body]);
    for (const func of ast.functions) checkPou(func.varBlocks, [func.body]);
    for (const fb of ast.functionBlocks) {
      checkPou(fb.varBlocks, [fb.body]);
      for (const method of fb.methods) {
        // A method sees its own locals plus the FB's members.
        checkPou([...fb.varBlocks, ...method.varBlocks], [method.body]);
      }
    }
  }

  /** Check every declaration in a VAR block. */
  private checkVarBlockInitializers(
    block: VarBlock,
    ast: CompilationUnit,
  ): void {
    for (const decl of block.declarations) {
      this.checkDeclarationInitializer(decl, ast);
    }
  }

  /**
   * Check one declaration's initializer against its declared array shape.
   *
   * Only array literals are examined. A scalar initializer on an array is left
   * alone: it is meaningful for a STRUCT element (`data : ARRAY[…] OF INT := 0`
   * value-initialises), so rejecting it here would flag working code.
   */
  private checkDeclarationInitializer(
    decl: VarDeclaration,
    ast: CompilationUnit,
  ): void {
    if (!decl.initialValue) return;
    if (decl.initialValue.kind !== "ArrayLiteralExpression") return;
    const shape = resolveArrayShape(decl.type, ast);
    if (!shape) return;
    this.checkArrayLiteralShape(
      decl.initialValue,
      shape,
      decl.names.join(", "),
      ast,
      0,
    );
  }

  /**
   * Recursively check an array literal against the dimensions it initialises.
   *
   * `depth` counts nesting levels already consumed. Returns true once something
   * has been reported, so one mistaken declaration yields one diagnostic rather
   * than one per row.
   */
  private checkArrayLiteralShape(
    literal: ArrayLiteralExpression,
    shape: ArrayShape,
    declName: string,
    ast: CompilationUnit,
    depth: number,
  ): boolean {
    const span = literal.sourceSpan;
    const where = depth === 0 ? "" : ` at nesting level ${depth + 1}`;
    const nestedCount = literal.elements.filter(
      (e) => e.kind === "ArrayLiteralExpression",
    ).length;

    if (nestedCount > 0 && nestedCount !== literal.elements.length) {
      this.addError(
        `Initializer for '${declName}' mixes nested and flat values${where}. ` +
          `Either give every element its own list, or write the whole array flat.`,
        span.startLine,
        span.startCol,
        span.file,
      );
      return true;
    }

    if (nestedCount === 0) {
      // A flat list at the outermost level fills the whole array row-major,
      // which IEC allows for any rank. Once nesting has started, though, each
      // level descends exactly one dimension — a flat list part-way down leaves
      // dimensions unaccounted for and no container constructor matches it.
      if (depth > 0 && shape.dims.length > 1) {
        this.addError(
          `Initializer for '${declName}' stops nesting at level ${depth + 1}, ` +
            `but ${shape.dims.length} dimensions remain. Nest one level per ` +
            `dimension, or write the whole array as a single flat list.`,
          span.startLine,
          span.startCol,
          span.file,
        );
        return true;
      }
      const total = arrayTotalSize(shape.dims);
      if (total !== undefined && literal.elements.length > total) {
        this.addError(
          `Initializer for '${declName}' has ${literal.elements.length} values ` +
            `but the array holds ${total}. The extra values would be discarded.`,
          span.startLine,
          span.startCol,
          span.file,
        );
        return true;
      }
      return false;
    }

    // Nested list — the outer level fills the first dimension. When only one
    // dimension remains, the nesting can only be meant for an element type that
    // is itself an array.
    const outerSize = arrayDimSize(shape.dims[0] ?? null);
    if (outerSize !== undefined && literal.elements.length > outerSize) {
      this.addError(
        `Initializer for '${declName}' has ${literal.elements.length} entries` +
          `${where} but that dimension holds ${outerSize}. ` +
          `The extra entries would be discarded.`,
        span.startLine,
        span.startCol,
        span.file,
      );
      return true;
    }

    let innerShape: ArrayShape;
    if (shape.dims.length > 1) {
      innerShape = {
        dims: shape.dims.slice(1),
        elementTypeName: shape.elementTypeName,
      };
    } else {
      const elementShape = resolveArrayShapeByName(shape.elementTypeName, ast);
      if (!elementShape) {
        this.addError(
          `Initializer for '${declName}' is nested ${depth + 2} levels deep, but ` +
            `the array has ${depth + 1} dimension${depth === 0 ? "" : "s"} and its ` +
            `elements are not arrays. Write the values at one level per dimension.`,
          span.startLine,
          span.startCol,
          span.file,
        );
        return true;
      }
      innerShape = elementShape;
    }

    for (const element of literal.elements) {
      if (
        this.checkArrayLiteralShape(
          element as ArrayLiteralExpression,
          innerShape,
          declName,
          ast,
          depth + 1,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Walk statements and check that every array subscript supplies one index per
   * dimension. `arr[i, j]` on a 1-dimensional array and `arr[i]` on a
   * 2-dimensional one are both static mistakes that used to reach g++ as
   * "no matching member function for call to 'at'".
   */
  private checkSubscriptCounts(
    statements: Statement[],
    scope: Map<string, TypeReference>,
    ast: CompilationUnit,
  ): void {
    const seen = new Set<Expression>();
    for (const stmt of statements) {
      walkAST(stmt, (node) => {
        if (node.kind !== "VariableExpression") return;
        const expr = node as VariableExpression;
        if (seen.has(expr)) return;
        seen.add(expr);
        this.checkVariableSubscripts(expr, scope, ast);
      });
    }
  }

  /**
   * Check one variable reference's subscripts, walking its access chain so that
   * `a[0][1]` (two single-index steps into an array of arrays) is not confused
   * with `a[0, 1]` (one two-index step into a 2D array).
   */
  private checkVariableSubscripts(
    expr: VariableExpression,
    scope: Map<string, TypeReference>,
    ast: CompilationUnit,
  ): void {
    const declared = scope.get(expr.name.toUpperCase());
    if (!declared) return;

    // Only the ordered chain distinguishes the two spellings above; without it
    // the flat `subscripts` list is ambiguous, so there is nothing safe to check.
    const chain = expr.accessChain;
    if (!chain || chain.length === 0) return;

    let currentTypeName: string | undefined = declared.name;
    let currentShape = resolveArrayShape(declared, ast);

    for (const step of chain) {
      if (step.kind === "subscript") {
        if (!currentShape) return; // not a known array — nothing to check
        if (step.indices.length !== currentShape.dims.length) {
          this.addError(
            `'${expr.name}' has ${currentShape.dims.length} dimension` +
              `${currentShape.dims.length === 1 ? "" : "s"} but is indexed with ` +
              `${step.indices.length} ` +
              `${step.indices.length === 1 ? "index" : "indices"}.`,
            expr.sourceSpan.startLine,
            expr.sourceSpan.startCol,
            expr.sourceSpan.file,
          );
          return;
        }
        currentTypeName = currentShape.elementTypeName;
        currentShape = currentTypeName
          ? resolveArrayShapeByName(currentTypeName, ast)
          : undefined;
      } else if (step.kind === "field") {
        if (!currentTypeName) return;
        const fieldType = resolveFieldType(currentTypeName, step.name, ast);
        if (!fieldType) return;
        currentTypeName = fieldType;
        currentShape = resolveArrayShapeByName(fieldType, ast);
      } else {
        // Dereference — pointer semantics are out of scope for this check.
        return;
      }
    }
  }

  /**
   * Reject a structure initializer written anywhere but a declaration's initial
   * value.
   *
   * `structure_initialization` (Annex B.1.4.3) belongs to `var_init_decl`; it is
   * not an expression, so IEC has no position for it inside a statement. The
   * lowering needs the target's C++ type, which only a declaration supplies —
   * reaching codegen without one used to value-initialise silently, so
   *
   *     arr := [(x := 1.0), (x := 2.0)];   ->  ARR = {{}, {}};
   *     f(P := (x := 3.0));                ->  F.P = {};
   *
   * compiled clean and ran with every written element discarded, the members
   * left at their declared defaults. Reported here instead, against the source.
   *
   * The walk prunes at every initial value a declaration can carry — a variable
   * or STRUCT element's (`VarDeclaration.initialValue`) and a type-level default's
   * (`TypeDeclaration.defaultValue`, Annex B.1.3.3) — so the legal forms, including
   * a structure initializer nested inside an array literal, are never visited.
   */
  private validateStructInitializerPlacement(ast: CompilationUnit): void {
    // Identity set rather than a node-kind test: only the initializer's own root
    // is legal, and pruning there covers everything beneath it.
    const declarationInitializers = new Set<Expression>();
    walkAST(ast, (node) => {
      if (node.kind === "VarDeclaration") {
        const decl = node as VarDeclaration;
        if (decl.initialValue) declarationInitializers.add(decl.initialValue);
      } else if (node.kind === "TypeDeclaration") {
        const type = node as TypeDeclaration;
        if (type.defaultValue) declarationInitializers.add(type.defaultValue);
      }
    });

    walkAST(ast, (node) => {
      if (declarationInitializers.has(node as Expression)) return false;
      if (node.kind !== "StructInitializerExpression") return;
      const span = node.sourceSpan;
      this.addError(
        "A structure initializer '(NAME := value, ...)' is only valid as a " +
          "variable's initial value in a declaration, not inside a statement. " +
          "Assign the elements individually instead.",
        span.startLine,
        span.startCol,
        span.file,
      );
      // One diagnostic per initializer, not one per nesting level.
      return false;
    });
  }

  /**
   * Reject an integer literal that no IEC 61131-3 integer type can hold.
   *
   * The widest are LINT (signed 64-bit) and ULINT (unsigned 64-bit), so a value
   * outside `[LINT_MIN, ULINT_MAX]` is a mistake against *every* declared type
   * and can be reported without knowing which one it initialises — the same
   * conservative rule the array-shape checks follow. In range but wrong for the
   * specific type (`INT := 70000`) is left to the type checker.
   *
   * Checked on the exact value rather than the parsed `number`, which rounds
   * above 2^53; codegen lowers from the same exact value (see
   * `formatIntegerLiteral`), so the two agree on what is representable.
   */
  private validateIntegerLiteralRange(ast: CompilationUnit): void {
    walkAST(ast, (node) => {
      if (node.kind !== "LiteralExpression") return;
      const literal = node as LiteralExpression;
      if (literal.literalType !== "INT") return;
      const exact = exactIntegerLiteralValue(literal.rawValue);
      if (exact === undefined) return;
      // A negative literal parses as unary minus over a positive one, so the
      // magnitude LINT_MIN needs the unsigned bound to stay accepted here.
      if (exact <= IEC_INTEGER_MAX && exact >= IEC_INTEGER_MIN) return;
      const span = literal.sourceSpan;
      this.addError(
        `Integer literal '${literal.rawValue}' is outside the range of every ` +
          `IEC 61131-3 integer type (LINT holds ${IEC_INTEGER_MIN} to ` +
          `${-IEC_INTEGER_MIN - 1n}, ULINT holds 0 to ${IEC_INTEGER_MAX}).`,
        span.startLine,
        span.startCol,
        span.file,
      );
    });
  }

  /**
   * Validate that no assignments target CONSTANT variables.
   */
  private validateConstantAssignments(ast: CompilationUnit): void {
    for (const prog of ast.programs) {
      const scope = this.symbolTables.getProgramScope(prog.name);
      if (scope) {
        this.validateStatementsForConstantAssignment(prog.body, scope);
      }
    }
    for (const func of ast.functions) {
      const scope = this.symbolTables.getFunctionScope(func.name);
      if (scope) {
        this.validateStatementsForConstantAssignment(func.body, scope);
      }
    }
    for (const fb of ast.functionBlocks) {
      const scope = this.symbolTables.getFBScope(fb.name);
      if (scope) {
        this.validateStatementsForConstantAssignment(fb.body, scope);
      }
    }
  }

  /**
   * Walk statements and check for assignments to CONSTANT variables.
   */
  private validateStatementsForConstantAssignment(
    stmts: Statement[],
    scope: ReturnType<typeof this.symbolTables.createProgramScope>,
  ): void {
    for (const stmt of stmts) {
      if (stmt.kind === "AssignmentStatement") {
        if (stmt.target.kind === "VariableExpression") {
          const varName = stmt.target.name;
          const symbol = scope.lookup(varName);
          if (symbol && symbol.kind === "constant") {
            this.addError(
              `Cannot assign to CONSTANT variable '${varName}'`,
              stmt.sourceSpan.startLine,
              stmt.sourceSpan.startCol,
              stmt.sourceSpan.file,
            );
          }
        }
      }
      // Recurse into control flow statements
      if (stmt.kind === "IfStatement") {
        const ifStmt = stmt as {
          thenStatements: Statement[];
          elsifClauses: Array<{ statements: Statement[] }>;
          elseStatements: Statement[];
        };
        this.validateStatementsForConstantAssignment(
          ifStmt.thenStatements,
          scope,
        );
        for (const clause of ifStmt.elsifClauses) {
          this.validateStatementsForConstantAssignment(
            clause.statements,
            scope,
          );
        }
        this.validateStatementsForConstantAssignment(
          ifStmt.elseStatements,
          scope,
        );
      }
      if (stmt.kind === "ForStatement") {
        const forStmt = stmt as { body: Statement[] };
        this.validateStatementsForConstantAssignment(forStmt.body, scope);
      }
      if (stmt.kind === "WhileStatement") {
        const whileStmt = stmt as { body: Statement[] };
        this.validateStatementsForConstantAssignment(whileStmt.body, scope);
      }
      if (stmt.kind === "RepeatStatement") {
        const repeatStmt = stmt as { body: Statement[] };
        this.validateStatementsForConstantAssignment(repeatStmt.body, scope);
      }
      if (stmt.kind === "CaseStatement") {
        const caseStmt = stmt as {
          cases: Array<{ statements: Statement[] }>;
          elseStatements: Statement[];
        };
        for (const c of caseStmt.cases) {
          this.validateStatementsForConstantAssignment(c.statements, scope);
        }
        this.validateStatementsForConstantAssignment(
          caseStmt.elseStatements,
          scope,
        );
      }
    }
  }

  /**
   * Collect located CONFIGURATION VAR_GLOBALs.
   *
   * These are NOT gathered by buildVarBlockSymbols: that runs per POU scope
   * (program / function / functionBlock) over ast.programs et al, while
   * configuration globals live in ast.configurations[].varBlocks. Without this
   * they escaped every located-variable rule, so a POU-local `VAR ... AT %MX0.0`
   * and a `VAR_GLOBAL ... AT %MX0.0` could both claim the same image slot — and
   * they are serviced by different paths (the owning task vs. the dispatcher at
   * the quiescent frame boundary), which makes the outcome nondeterministic.
   *
   * Globals sharing a name across configurations are one canonical global (codegen
   * emits a single file-scope singleton, deduping by name), so dedupe here too —
   * otherwise a project declaring the same global in two configurations would
   * report a spurious duplicate-address error against itself.
   */
  private collectConfigurationLocatedVars(
    ast: CompilationUnit,
  ): LocatedVarInfo[] {
    const collected: LocatedVarInfo[] = [];
    const seen = new Set<string>();

    for (const config of ast.configurations) {
      for (const block of config.varBlocks) {
        if (block.blockType !== "VAR_GLOBAL") continue;
        for (const decl of block.declarations) {
          if (!decl.address) continue;
          for (const name of decl.names) {
            const key = name.toUpperCase();
            if (seen.has(key)) continue;
            seen.add(key);

            const parsed = parseAddress(decl.address);
            if (!parsed) {
              this.addError(
                unusableAddressMessage(decl),
                decl.sourceSpan.startLine,
                decl.sourceSpan.startCol,
                decl.sourceSpan.file,
              );
              continue;
            }
            collected.push({
              name,
              address: decl.address,
              parsed,
              typeName: decl.type.name,
              scopeType: "configuration",
              scopeName: config.name,
              declaration: decl,
            });
          }
        }
      }
    }
    return collected;
  }

  /**
   * How many times each PROGRAM type is instantiated across all configurations.
   * Keyed by upper-cased program type name.
   */
  private countProgramInstantiations(
    ast: CompilationUnit,
  ): Map<string, number> {
    const counts = new Map<string, number>();
    for (const config of ast.configurations) {
      for (const resource of config.resources) {
        for (const instance of resource.programInstances) {
          const key = instance.programType.toUpperCase();
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
    }
    return counts;
  }

  /**
   * Validate located variables for IEC 61131-3 compliance.
   * Checks:
   * - Located variables not allowed in function blocks
   * - Located variables not allowed in a PROGRAM instantiated more than once
   * - No duplicate addresses (POU-local and configuration globals together)
   * - Type must be compatible with address size
   * - Bit index must be 0-7 for bit addresses
   */
  private validateLocatedVariables(ast: CompilationUnit): void {
    /** Slot ranges already claimed, keyed by bank (`area + size`). */
    const claimedSlots = new Map<
      string,
      Array<{ start: number; end: number; owner: LocatedVarInfo }>
    >();
    const instanceCounts = this.countProgramInstantiations(ast);

    // Configuration globals participate in every rule below, above all in the
    // duplicate-address check they were previously invisible to.
    const allLocatedVars = [
      ...this.locatedVars,
      ...this.collectConfigurationLocatedVars(ast),
    ];

    for (const locVar of allLocatedVars) {
      const decl = locVar.declaration;

      // Rule 1: Located variables not allowed in function blocks
      if (locVar.scopeType === "functionBlock") {
        this.addError(
          `Located variable '${locVar.name}' at ${locVar.address} not allowed in FUNCTION_BLOCK '${locVar.scopeName}'. Located variables can only be declared in PROGRAM or VAR_GLOBAL scope.`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
        continue;
      }

      // Rule 1b: a fully specified address cannot live in a PROGRAM that is
      // instantiated more than once. Same reasoning as Rule 1 for function
      // blocks: a physical address belongs to exactly one point of hardware, so
      // several instances of one POU type cannot each own it. IEC 61131-3 permits
      // multiple program instances, and its answer for per-instance addressing is
      // a partly specified location (`AT %I*`) resolved by VAR_CONFIG — which is
      // not supported here, so the fully specified form must be rejected.
      //
      // Left unchecked this fails silently rather than loudly: codegen allocates
      // one locatedVars[] slot per *declaration*, and each instance's constructor
      // overwrites its pointer, so the last instance constructed wins and the
      // other instances' copies of the variable are never serviced at all.
      if (locVar.scopeType === "program") {
        const instances =
          instanceCounts.get(locVar.scopeName.toUpperCase()) ?? 0;
        if (instances > 1) {
          this.addError(
            `Located variable '${locVar.name}' at ${locVar.address} not allowed in PROGRAM '${locVar.scopeName}': the program is instantiated ${instances} times, and a physical address cannot be shared by several instances. Declare the variable in CONFIGURATION VAR_GLOBAL and access it with VAR_EXTERNAL, or instantiate '${locVar.scopeName}' only once.`,
            decl.sourceSpan.startLine,
            decl.sourceSpan.startCol,
            decl.sourceSpan.file,
          );
          continue;
        }
      }

      // Rule 2: the type must fit the address size, and (for an array) the
      // array must have a linear run of addresses to occupy at all.
      const shape = resolveLocatedShape(decl.type, ast);
      if (shape.reason !== undefined) {
        this.addError(
          `Located variable '${locVar.name}' at ${locVar.address} cannot be placed: ${shape.reason}.`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
        continue;
      }

      const compatibleTypes = getCompatibleTypes(locVar.parsed.size);
      if (!compatibleTypes.includes(shape.elementTypeName.toUpperCase())) {
        // For an array the mismatch is in the ELEMENT type, so say so —
        // "Type 'ARRAY [0..66] OF STRING'" would point at the wrong half of
        // the declaration.
        const subject =
          shape.slotCount > 1
            ? `Array element type '${shape.elementTypeName}'`
            : `Type '${shape.elementTypeName}'`;
        this.addError(
          `${subject} is not compatible with address size '${locVar.parsed.size}' in '${locVar.address}'. Expected one of: ${compatibleTypes.join(", ")}`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
      }

      // Rule 3: Validate bit index is 0-7 for bit addresses
      if (
        locVar.parsed.size === "X" &&
        (locVar.parsed.bitIndex < 0 || locVar.parsed.bitIndex > 7)
      ) {
        this.addError(
          `Bit index ${locVar.parsed.bitIndex} out of range (0-7) in address '${locVar.address}'`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
      }

      // Rule 4: no two declarations may claim the same slot.
      //
      // Overlap, not equality: an array occupies `slotCount` consecutive
      // slots, so `x AT %MW60 : ARRAY [0..66] OF WORD` collides with a plain
      // `y AT %MW61 : WORD` even though the two addresses differ. Comparing
      // addresses for equality (which is all that was needed while every
      // declaration took exactly one slot) would let the second variable
      // silently share storage with an element of the first.
      const bank = bankKey(locVar.parsed);
      const start = firstSlot(locVar.parsed);
      const end = start + shape.slotCount - 1;

      const claimsInBank = claimedSlots.get(bank) ?? [];
      const clash = claimsInBank.find((c) => start <= c.end && c.start <= end);
      if (clash) {
        this.addError(
          `Duplicate address ${locVar.address}: variable '${locVar.name}' conflicts with '${clash.owner.name}'${
            clash.end > clash.start || end > start
              ? ` (${clash.owner.name} occupies ${clash.owner.address} onwards)`
              : ""
          }`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
      } else {
        claimsInBank.push({ start, end, owner: locVar });
        claimedSlots.set(bank, claimsInBank);
      }
    }
  }

  /**
   * Validate variable block modifiers (CONSTANT, RETAIN).
   * Checks:
   * - RETAIN + CONSTANT mutual exclusion
   * - CONSTANT requires initializer
   * - Block type restrictions for CONSTANT
   * - Block type restrictions for RETAIN
   */
  /**
   * Validate variable block modifiers (CONSTANT, RETAIN, NON_RETAIN,
   * PERSISTENT).
   *
   * PERSISTENT has already folded into `isRetain` by the time it gets here (see
   * `VarBlock.isRetain`), so there is nothing PERSISTENT-specific to check.
   * NON_RETAIN is the default spelled out, so it is accepted wherever a plain
   * `VAR` would be — including on `VAR_TEMP`, where it is redundant but true,
   * and rejecting a correct statement would fail a CODESYS import for no gain.
   */
  private validateVarModifiers(
    block: VarBlock,
    hasInstanceState: boolean,
  ): void {
    const blockType = block.blockType;

    // ---- Contradictions, checked first: once two qualifiers disagree there is
    // no single intent left to validate the rest against. ------------------
    if (block.isRetain && block.isConstant) {
      this.addError(
        "Variable cannot be both RETAIN and CONSTANT",
        block.sourceSpan.startLine,
        block.sourceSpan.startCol,
        block.sourceSpan.file,
      );
      return;
    }

    if (block.isNonRetain && block.isRetain) {
      this.addError(
        "Variable cannot be both RETAIN and NON_RETAIN",
        block.sourceSpan.startLine,
        block.sourceSpan.startCol,
        block.sourceSpan.file,
      );
      return;
    }

    if (block.isNonRetain && block.isConstant) {
      this.addError(
        "Variable cannot be both CONSTANT and NON_RETAIN",
        block.sourceSpan.startLine,
        block.sourceSpan.startCol,
        block.sourceSpan.file,
      );
      return;
    }

    // ---- CONSTANT ---------------------------------------------------------
    if (block.isConstant) {
      // CONSTANT requires initializer (except VAR_INPUT — caller provides value)
      if (blockType !== "VAR_INPUT") {
        for (const decl of block.declarations) {
          if (!decl.initialValue) {
            const names = decl.names.join(", ");
            this.addError(
              `CONSTANT variable '${names}' must have an initializer`,
              decl.sourceSpan.startLine,
              decl.sourceSpan.startCol,
              decl.sourceSpan.file,
            );
          }
        }
      }

      if (blockType === "VAR_OUTPUT") {
        this.addError(
          "VAR_OUTPUT cannot be CONSTANT",
          block.sourceSpan.startLine,
          block.sourceSpan.startCol,
          block.sourceSpan.file,
        );
      } else if (blockType === "VAR_IN_OUT") {
        this.addError(
          "VAR_IN_OUT cannot be CONSTANT",
          block.sourceSpan.startLine,
          block.sourceSpan.startCol,
          block.sourceSpan.file,
        );
      }
    }

    // ---- RETAIN -----------------------------------------------------------
    if (block.isRetain) {
      // No instance, no state to retain. A FUNCTION is re-entered from scratch
      // on every call and a METHOD's locals live on the stack, so RETAIN there
      // is not a restriction we are imposing — it has nothing to describe.
      // Previously accepted in silence, which is the worst outcome: the user
      // believes a value survives a power cycle and it never did.
      if (!hasInstanceState) {
        this.addError(
          // Deliberately unnamed: the only scope name in reach here is the
          // owning FB's, and a method-level RETAIN reported against the FB
          // name reads as a lie — RETAIN on the FB's own VAR is legal. The
          // source span points at the offending block.
          "RETAIN is not allowed in a FUNCTION or METHOD: there is no instance, so the variables have nothing to retain",
          block.sourceSpan.startLine,
          block.sourceSpan.startCol,
          block.sourceSpan.file,
        );
        return;
      }

      // VAR_INPUT and VAR_OUTPUT are deliberately absent: IEC 61131-3 permits
      // RETAIN on VAR, VAR_INPUT, VAR_OUTPUT and VAR_GLOBAL, and CODESYS
      // accepts all four. Refusing the first two rejected function blocks that
      // are valid everywhere else.
      //
      // The three below have no retainable storage of their own:
      //   VAR_IN_OUT   — a reference; the retention belongs to whatever it
      //                  points at.
      //   VAR_TEMP     — transient by definition, re-initialised every
      //                  invocation.
      //   VAR_EXTERNAL — a view onto a VAR_GLOBAL; that declaration is where
      //                  RETAIN belongs, and putting it here would suggest two
      //                  independent answers for one storage location.
      const invalidRetainTypes = ["VAR_IN_OUT", "VAR_TEMP", "VAR_EXTERNAL"];

      if (invalidRetainTypes.includes(blockType)) {
        this.addError(
          `${blockType} cannot be RETAIN`,
          block.sourceSpan.startLine,
          block.sourceSpan.startCol,
          block.sourceSpan.file,
        );
      }
    }
  }

  /**
   * Add an error message.
   */
  private addError(
    message: string,
    line: number,
    column: number,
    file?: string,
    endColumn?: number,
  ): void {
    this.errors.push({
      message,
      line,
      column,
      ...(endColumn !== undefined ? { endLine: line, endColumn } : {}),
      severity: "error",
      ...(file ? { file } : {}),
    });
  }

  /**
   * Validate that property names don't collide with member variable names
   * within the same function block. A collision causes the setter parameter
   * to silently shadow the member variable.
   */
  private validatePropertyNameCollisions(ast: CompilationUnit): void {
    for (const fb of ast.functionBlocks) {
      if (fb.properties.length === 0) continue;

      // Collect all declared member variable names (case-insensitive)
      const memberNames = new Set<string>();
      for (const block of fb.varBlocks) {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            memberNames.add(name.toUpperCase());
          }
        }
      }

      // Check each property name against member names
      for (const prop of fb.properties) {
        if (memberNames.has(prop.name.toUpperCase())) {
          this.addWarning(
            `Property '${prop.name}' in FUNCTION_BLOCK '${fb.name}' has the same name as a member variable. ` +
              `The setter parameter will shadow the member variable.`,
            prop.sourceSpan.startLine,
            prop.sourceSpan.startCol,
            prop.sourceSpan.file,
          );
        }
      }
    }
  }

  /**
   * Interface properties: a signature lists GET, SET or both, with empty bodies and no access modifier. A non-abstract
   * function block implementing the interface (directly, through EXTENDS of the interface, or through a base block)
   * must have, in its lineage, a property of the same name and type with every accessor the signature lists.
   */
  private validateInterfaceProperties(ast: CompilationUnit): void {
    const ifaces = new Map(
      ast.interfaces.map((i) => [i.name.toUpperCase(), i]),
    );
    for (const iface of ast.interfaces) {
      for (const prop of iface.properties) {
        const at = prop.sourceSpan;
        if (prop.visibility !== "PUBLIC")
          this.addError(
            `PROPERTY '${prop.name}' of INTERFACE '${iface.name}' cannot have an access modifier.`,
            at.startLine,
            at.startCol,
            at.file,
          );
        if (!prop.getter && !prop.setter)
          this.addError(
            `PROPERTY '${prop.name}' of INTERFACE '${iface.name}' must declare GET, SET or both.`,
            at.startLine,
            at.startCol,
            at.file,
          );
        if ((prop.getter?.length ?? 0) > 0 || (prop.setter?.length ?? 0) > 0)
          this.addError(
            `PROPERTY '${prop.name}' of INTERFACE '${iface.name}' cannot have a body.`,
            at.startLine,
            at.startCol,
            at.file,
          );
      }
    }
    /** Properties required by `name` and the interfaces it extends. */
    const required = (
      name: string,
      seen: Set<string>,
    ): Array<{ iface: InterfaceDeclaration; prop: PropertyDeclaration }> => {
      const iface = ifaces.get(name.toUpperCase());
      if (!iface || seen.has(name.toUpperCase())) return [];
      seen.add(name.toUpperCase());
      return [
        ...iface.properties.map((prop) => ({ iface, prop })),
        ...(iface.extends ?? []).flatMap((e) => required(e, seen)),
      ];
    };
    const lookup = functionBlockLookup(ast, this.symbolTables);
    for (const fb of ast.functionBlocks) {
      if (fb.isAbstract) continue;
      const lineage = fbLineage(fb.name, lookup);
      const seen = new Set<string>();
      const needs = lineage.flatMap((owner) =>
        (owner.implements ?? []).flatMap((i) => required(i, seen)),
      );
      for (const { iface, prop } of needs) {
        const upper = prop.name.toUpperCase();
        const impl = lineage
          .flatMap((owner) => owner.properties)
          .find((p) => p.name.toUpperCase() === upper);
        const where = `FUNCTION_BLOCK '${fb.name}' implements '${iface.name}' but`;
        let problem: string | undefined;
        if (!impl) problem = `does not provide PROPERTY '${prop.name}'`;
        else if (impl.type.name.toUpperCase() !== prop.type.name.toUpperCase())
          problem = `its PROPERTY '${prop.name}' is ${impl.type.name}, not ${prop.type.name}`;
        else if (prop.getter && !impl.getter)
          problem = `its PROPERTY '${prop.name}' has no GET`;
        else if (prop.setter && !impl.setter)
          problem = `its PROPERTY '${prop.name}' has no SET`;
        else if (impl.visibility !== "PUBLIC")
          problem = `its PROPERTY '${prop.name}' is ${impl.visibility}; interface members must be implemented PUBLIC`;
        if (problem !== undefined)
          this.addError(
            `${where} ${problem}.`,
            fb.sourceSpan.startLine,
            fb.sourceSpan.startCol,
            fb.sourceSpan.file,
          );
      }
    }
  }

  /**
   * Reports a variable and a method of one class hierarchy that share a name.
   *
   * - A variable named like a method of its block or of a base: warning. The generated C++ renames the variable.
   * - A method named like a variable inherited from a base: warning when the base is in this unit (the variable is
   *   renamed), error when the base comes from a library, whose member names are fixed in its compiled code.
   */
  private validateMethodNameCollisions(ast: CompilationUnit): void {
    const lookup = functionBlockLookup(ast, this.symbolTables);
    const localFBs = new Set(ast.functionBlocks);
    const variableNames = (fb: FunctionBlockDeclaration): string[] => {
      if (localFBs.has(fb))
        return fb.varBlocks.flatMap((b) =>
          b.declarations.flatMap((d) => d.names),
        );
      const sym = this.symbolTables.lookupFunctionBlock(fb.name.toUpperCase());
      if (!sym) return [];
      return [...sym.inputs, ...sym.outputs, ...sym.inouts, ...sym.locals].map(
        (v) => v.name,
      );
    };
    for (const fb of ast.functionBlocks) {
      const lineage = fbLineage(fb.name, lookup);
      const methodOwner = new Map<string, FunctionBlockDeclaration>();
      for (const owner of [...lineage].reverse())
        for (const m of owner.methods)
          methodOwner.set(m.name.toUpperCase(), owner);
      for (const block of fb.varBlocks)
        for (const decl of block.declarations)
          for (const name of decl.names) {
            const owner = methodOwner.get(name.toUpperCase());
            if (!owner) continue;
            this.addWarning(
              `Variable '${name}' in FUNCTION_BLOCK '${fb.name}' has the same name as METHOD '${name}' of '${owner.name}'; ` +
                `it is renamed in the generated C++`,
              decl.sourceSpan.startLine,
              decl.sourceSpan.startCol,
              decl.sourceSpan.file,
            );
          }
      for (const base of lineage.slice(1)) {
        const inherited = new Map(
          variableNames(base).map((n) => [n.toUpperCase(), n]),
        );
        const fromLibrary = !localFBs.has(base);
        for (const m of fb.methods) {
          const variable = inherited.get(m.name.toUpperCase());
          if (variable === undefined) continue;
          const where = `METHOD '${m.name}' in FUNCTION_BLOCK '${fb.name}' has the same name as variable '${variable}' inherited from`;
          if (fromLibrary)
            this.addError(
              `${where} library FUNCTION_BLOCK '${base.name}'; rename the method`,
              m.sourceSpan.startLine,
              m.sourceSpan.startCol,
              m.sourceSpan.file,
            );
          else
            this.addWarning(
              `${where} '${base.name}'; the variable is renamed in the generated C++`,
              m.sourceSpan.startLine,
              m.sourceSpan.startCol,
              m.sourceSpan.file,
            );
        }
      }
    }
  }

  /**
   * A method cannot take the name of an IEC operator (`ADD`, `MAX`, `SIN`, a type conversion...), as in CODESYS.
   * Standard functions that are not operators (`LEN`, `ROUND`, `MEMCPY`...) remain valid method names.
   */
  private validateMethodName(method: MethodDeclaration, owner: string): void {
    const upper = method.name.toUpperCase();
    if (
      !OPERATOR_NAMES.has(upper) &&
      this.stdRegistry.lookup(upper)?.category !== "conversion" &&
      this.stdRegistry.resolveConversion(upper) === undefined
    )
      return;
    this.addError(
      `Method '${method.name}' in '${owner}' is named like the operator ${upper}; rename it.`,
      method.sourceSpan.startLine,
      method.sourceSpan.startCol,
      method.sourceSpan.file,
    );
  }

  /** A method input default that reads a variable of its block is not constant: CODESYS warns, and callers must pass it. */
  private validateMethodDefaults(
    method: MethodDeclaration,
    lineage: readonly FunctionBlockDeclaration[],
  ): void {
    const members = lineageMembers(lineage).variables;
    for (const block of method.varBlocks) {
      if (block.blockType !== "VAR_INPUT") continue;
      for (const decl of block.declarations) {
        if (decl.initialValue === undefined) continue;
        const read = [...bareVariableNames(decl.initialValue)].filter((v) =>
          members.has(v),
        );
        if (read.length === 0) continue;
        this.addWarning(
          `The default of '${decl.names.join(", ")}' in method '${method.name}' reads ${read.join(", ")}, which is not constant; callers must pass it.`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
      }
    }
  }

  /**
   * Validate OOP modifier contradictions on function blocks and methods.
   */
  private validateOOPModifiers(ast: CompilationUnit): void {
    for (const iface of ast.interfaces) {
      if (iface.library !== undefined) continue;
      for (const method of iface.methods) {
        this.validateMethodName(method, iface.name);
      }
    }
    const lookup = functionBlockLookup(ast, this.symbolTables);

    // Build interface lookup map
    const ifaceMap = new Map<string, Set<string>>();
    for (const iface of ast.interfaces) {
      const methodNames = new Set<string>();
      for (const m of iface.methods) {
        methodNames.add(m.name.toUpperCase());
      }
      ifaceMap.set(iface.name.toUpperCase(), methodNames);
    }

    for (const fb of ast.functionBlocks) {
      // ABSTRACT + FINAL on same FB is contradictory
      if (fb.isAbstract && fb.isFinal) {
        this.addError(
          `FUNCTION_BLOCK '${fb.name}' cannot be both ABSTRACT and FINAL.`,
          fb.sourceSpan.startLine,
          fb.sourceSpan.startCol,
          fb.sourceSpan.file,
        );
      }

      // Collect parent methods for OVERRIDE / FINAL validation
      const parentMethods = this.collectParentMethods(fb, lookup);

      // Cannot extend a FINAL FB
      if (fb.extends) {
        const parentFB = lookup(fb.extends);
        if (parentFB && parentFB.isFinal) {
          this.addError(
            `Cannot extend FINAL FUNCTION_BLOCK '${fb.extends}'.`,
            fb.sourceSpan.startLine,
            fb.sourceSpan.startCol,
            fb.sourceSpan.file,
          );
        }
      }

      for (const method of fb.methods) {
        this.validateOverrideAccess(fb, method, parentMethods, lookup, ast);
        const overridden = [
          ...[parentMethods.get(method.name.toUpperCase())].map((m) =>
            m === undefined
              ? undefined
              : { method: m, owner: fb.extends ?? "" },
          ),
          ...interfaceMethods(fb.implements ?? [], method.name, ast),
        ];
        for (const base of overridden) {
          if (base !== undefined)
            this.validateStringParamWindows(
              method,
              fb.name,
              base.method,
              base.owner,
            );
        }
        this.validateMethodName(method, fb.name);
        this.validateMethodDefaults(method, fbLineage(fb.name, lookup));

        // ABSTRACT method in non-abstract FB is an error
        if (method.isAbstract && !fb.isAbstract) {
          this.addError(
            `Method '${method.name}' is ABSTRACT but FUNCTION_BLOCK '${fb.name}' is not ABSTRACT. ` +
              `ABSTRACT methods can only appear in ABSTRACT function blocks.`,
            method.sourceSpan.startLine,
            method.sourceSpan.startCol,
            method.sourceSpan.file,
          );
        }

        // ABSTRACT + FINAL on same method is contradictory
        if (method.isAbstract && method.isFinal) {
          this.addError(
            `Method '${method.name}' in '${fb.name}' cannot be both ABSTRACT and FINAL.`,
            method.sourceSpan.startLine,
            method.sourceSpan.startCol,
            method.sourceSpan.file,
          );
        }

        // OVERRIDE validation
        if (method.isOverride) {
          if (!fb.extends) {
            this.addError(
              `Method '${method.name}' in '${fb.name}' is marked OVERRIDE but '${fb.name}' does not extend any function block.`,
              method.sourceSpan.startLine,
              method.sourceSpan.startCol,
              method.sourceSpan.file,
            );
          } else {
            const parentMethod = parentMethods.get(method.name.toUpperCase());
            if (!parentMethod) {
              this.addError(
                `Method '${method.name}' in '${fb.name}' is marked OVERRIDE but no method '${method.name}' exists in parent '${fb.extends}'.`,
                method.sourceSpan.startLine,
                method.sourceSpan.startCol,
                method.sourceSpan.file,
              );
            } else {
              // Cannot override a FINAL method
              if (parentMethod.isFinal) {
                this.addError(
                  `Cannot override FINAL method '${method.name}' from '${fb.extends}'.`,
                  method.sourceSpan.startLine,
                  method.sourceSpan.startCol,
                  method.sourceSpan.file,
                );
              }
              // Signature must match parent
              this.validateOverrideSignature(
                method,
                parentMethod,
                fb.name,
                fb.extends,
              );
            }
          }
        }
      }

      // IMPLEMENTS contract validation: check all interface methods are provided
      if (fb.implements && !fb.isAbstract) {
        const fbMethodNames = new Set<string>();
        for (const m of fb.methods) {
          fbMethodNames.add(m.name.toUpperCase());
        }
        // Include inherited methods
        for (const name of parentMethods.keys()) {
          fbMethodNames.add(name);
        }

        for (const ifaceName of fb.implements) {
          const requiredMethods = ifaceMap.get(ifaceName.toUpperCase());
          if (requiredMethods) {
            for (const reqMethod of requiredMethods) {
              if (!fbMethodNames.has(reqMethod)) {
                this.addError(
                  `FUNCTION_BLOCK '${fb.name}' implements '${ifaceName}' but does not provide method '${reqMethod}'.`,
                  fb.sourceSpan.startLine,
                  fb.sourceSpan.startCol,
                  fb.sourceSpan.file,
                );
                continue;
              }
              const impl =
                fb.methods.find((m) => m.name.toUpperCase() === reqMethod) ??
                parentMethods.get(reqMethod);
              if (impl !== undefined && impl.visibility !== "PUBLIC") {
                this.addError(
                  `FUNCTION_BLOCK '${fb.name}' implements '${ifaceName}' but its method '${reqMethod}' is ${impl.visibility}; interface members must be implemented PUBLIC.`,
                  fb.sourceSpan.startLine,
                  fb.sourceSpan.startCol,
                  fb.sourceSpan.file,
                );
              }
            }
          }
        }
      }
    }
  }

  /**
   * A STRING / WSTRING VAR_IN_OUT or VAR_OUTPUT is passed as a reference whose C++ type depends only on
   * max(length, 254), so an override may change a length up to 254 but not one above it: report the parameters
   * whose type would differ from the overridden or implemented method's.
   */
  private validateStringParamWindows(
    method: MethodDeclaration,
    fbName: string,
    base: MethodDeclaration,
    baseOwner: string,
  ): void {
    const own = referenceParamTypes(method);
    const theirs = referenceParamTypes(base);
    if (own.length !== theirs.length) return;
    own.forEach((param, i) => {
      const other = theirs[i];
      if (other === undefined || !param.inOut || !other.inOut) return;
      const a = stringParamWindow(param.type);
      const b = stringParamWindow(other.type);
      if (a === undefined || b === undefined || a === b) return;
      this.addError(
        `Method '${method.name}' in '${fbName}' overrides '${base.name}' of '${baseOwner}' but its parameter '${param.name}' is ` +
          `${formatDeclaredType(declaredTypeOf(param.type))} where '${baseOwner}' declares ${formatDeclaredType(declaredTypeOf(other.type))}: ` +
          `a STRING or WSTRING VAR_IN_OUT or VAR_OUTPUT longer than 254 characters must keep the same length in an override.`,
        param.span.startLine,
        param.span.startCol,
        param.span.file,
      );
    });
  }

  /**
   * Collect all methods from the parent chain of a function block.
   * Returns a map of uppercase method name → nearest parent MethodDeclaration.
   */
  private collectParentMethods(
    fb: FunctionBlockDeclaration,
    lookup: FunctionBlockLookup,
  ): Map<string, MethodDeclaration> {
    const methods = new Map<string, MethodDeclaration>();
    if (fb.extends === undefined) return methods;
    for (const parent of fbLineage(fb.extends, lookup)) {
      for (const m of parent.methods) {
        const key = m.name.toUpperCase();
        if (!methods.has(key)) methods.set(key, m);
      }
    }
    return methods;
  }

  /**
   * Validate that an OVERRIDE method has the same signature as the parent method.
   */
  private validateOverrideSignature(
    method: MethodDeclaration,
    parentMethod: MethodDeclaration,
    fbName: string,
    parentFBName: string,
  ): void {
    // Extract VAR_INPUT parameters from both methods
    const childParams = this.extractMethodParams(method);
    const parentParams = this.extractMethodParams(parentMethod);

    // Compare parameter count and types
    const childSig = childParams.map((p) => p.type).join(", ") || "void";
    const parentSig = parentParams.map((p) => p.type).join(", ") || "void";

    let mismatch = false;
    if (childParams.length !== parentParams.length) {
      mismatch = true;
    } else {
      for (let i = 0; i < childParams.length; i++) {
        if (
          childParams[i]!.type.toUpperCase() !==
          parentParams[i]!.type.toUpperCase()
        ) {
          mismatch = true;
          break;
        }
      }
    }

    // Compare return types
    const childReturn = method.returnType?.name?.toUpperCase() ?? "";
    const parentReturn = parentMethod.returnType?.name?.toUpperCase() ?? "";
    if (childReturn !== parentReturn) {
      mismatch = true;
    }

    if (mismatch) {
      const childRetStr = method.returnType?.name ?? "void";
      const parentRetStr = parentMethod.returnType?.name ?? "void";
      this.addError(
        `Method '${method.name}' in '${fbName}' has different signature than parent method in '${parentFBName}'. ` +
          `Expected: (${parentSig}) : ${parentRetStr}, got: (${childSig}) : ${childRetStr}.`,
        method.sourceSpan.startLine,
        method.sourceSpan.startCol,
        method.sourceSpan.file,
      );
    }
  }

  /**
   * Extract VAR_INPUT parameter names and types from a method declaration.
   */
  private extractMethodParams(
    method: MethodDeclaration,
  ): Array<{ name: string; type: string }> {
    const params: Array<{ name: string; type: string }> = [];
    for (const block of method.varBlocks) {
      if (block.blockType === "VAR_INPUT") {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            params.push({ name, type: decl.type.name });
          }
        }
      }
    }
    return params;
  }

  /**
   * Access rules for a method named like one of a base block, with or without OVERRIDE (as CODESYS checks them).
   * A PRIVATE method, or an INTERNAL one of a library base, cannot be overridden: in C++ virtual dispatch the base's
   * own calls would run the derived code. Any other override keeps the base method's access modifier.
   */
  private validateOverrideAccess(
    fb: FunctionBlockDeclaration,
    method: MethodDeclaration,
    parentMethods: Map<string, MethodDeclaration>,
    lookup: FunctionBlockLookup,
    ast: CompilationUnit,
  ): void {
    const base = parentMethods.get(method.name.toUpperCase());
    if (base === undefined || fb.extends === undefined) return;
    const owner = fbLineage(fb.extends, lookup).find((p) =>
      p.methods.includes(base),
    );
    if (owner === undefined) return;
    const fromLibrary = !ast.functionBlocks.includes(owner);
    if (
      base.visibility !== "PRIVATE" &&
      !(base.visibility === "INTERNAL" && fromLibrary)
    ) {
      if (method.visibility !== base.visibility) {
        this.addError(
          `Method '${method.name}' in '${fb.name}' cannot change the access modifier ${base.visibility} of method '${base.name}' of '${owner.name}' it overrides.`,
          method.sourceSpan.startLine,
          method.sourceSpan.startCol,
          method.sourceSpan.file,
        );
      }
      return;
    }
    const where =
      base.visibility === "INTERNAL" ? " from outside its library" : "";
    this.addError(
      `Method '${method.name}' in '${fb.name}' cannot override ${base.visibility} method '${base.name}' of '${owner.name}'${where}.`,
      method.sourceSpan.startLine,
      method.sourceSpan.startCol,
      method.sourceSpan.file,
    );
  }

  /**
   * Validate that abstract function blocks, the unit's own or a library's, are not instantiated directly.
   * A pointer or reference to one is allowed.
   */
  private validateAbstractInstantiation(ast: CompilationUnit): void {
    const lookup = functionBlockLookup(ast, this.symbolTables);
    const pous = [...ast.programs, ...ast.functionBlocks, ...ast.functions];
    for (const pou of pous) {
      for (const block of pou.varBlocks) {
        for (const decl of block.declarations) {
          if (
            decl.type.referenceKind === "none" &&
            lookup(decl.type.name)?.isAbstract === true
          ) {
            this.addError(
              `Cannot instantiate ABSTRACT FUNCTION_BLOCK '${decl.type.name}'.`,
              decl.sourceSpan.startLine,
              decl.sourceSpan.startCol,
              decl.sourceSpan.file,
            );
          }
        }
      }
    }
  }

  /**
   * Validate that properties without setters are not written to.
   * Best-effort check for direct `x.Property := value;` assignments.
   */
  private validatePropertyAccess(ast: CompilationUnit): void {
    // Build property info map: "FBNAME.PROPNAME" → { hasSetter }
    const propertyInfo = new Map<string, { hasSetter: boolean }>();
    for (const fb of ast.functionBlocks) {
      for (const prop of fb.properties) {
        const key = `${fb.name.toUpperCase()}.${prop.name.toUpperCase()}`;
        propertyInfo.set(key, { hasSetter: prop.setter !== undefined });
      }
    }
    const ifaces = new Map(
      ast.interfaces.map((i) => [i.name.toUpperCase(), i]),
    );
    for (const iface of ast.interfaces) {
      const pending = [iface.name.toUpperCase()];
      const seen = new Set<string>();
      for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
        const current = ifaces.get(name);
        if (!current || seen.has(name)) continue;
        seen.add(name);
        for (const prop of current.properties) {
          const key = `${iface.name.toUpperCase()}.${prop.name.toUpperCase()}`;
          if (!propertyInfo.has(key))
            propertyInfo.set(key, { hasSetter: prop.setter !== undefined });
        }
        pending.push(...(current.extends ?? []).map((e) => e.toUpperCase()));
      }
    }
    if (propertyInfo.size === 0) return;

    // Build a map of variable name (uppercase) → FB type name (uppercase) for each scope
    const checkStatementsInScope = (
      stmts: Statement[],
      varTypeMap: Map<string, string>,
    ) => {
      this.walkStatementsForPropertyWrites(stmts, varTypeMap, propertyInfo);
    };

    // Check programs
    for (const prog of ast.programs) {
      const varTypeMap = this.buildVarTypeMap(prog.varBlocks);
      checkStatementsInScope(prog.body, varTypeMap);
    }

    // Check function blocks (body and method bodies)
    for (const fb of ast.functionBlocks) {
      const varTypeMap = this.buildVarTypeMap(fb.varBlocks);
      checkStatementsInScope(fb.body, varTypeMap);
      for (const method of fb.methods) {
        const methodVarMap = new Map(varTypeMap);
        // Add method-local vars
        for (const [k, v] of this.buildVarTypeMap(method.varBlocks)) {
          methodVarMap.set(k, v);
        }
        checkStatementsInScope(method.body, methodVarMap);
      }
    }

    // Check functions
    for (const func of ast.functions) {
      const varTypeMap = this.buildVarTypeMap(func.varBlocks);
      checkStatementsInScope(func.body, varTypeMap);
    }
  }

  /**
   * Build a map of variable name (uppercase) → type name (uppercase) from var blocks.
   */
  private buildVarTypeMap(varBlocks: VarBlock[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const block of varBlocks) {
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          map.set(name.toUpperCase(), decl.type.name.toUpperCase());
        }
      }
    }
    return map;
  }

  /**
   * Walk statements looking for assignments to read-only properties.
   */
  private walkStatementsForPropertyWrites(
    stmts: Statement[],
    varTypeMap: Map<string, string>,
    propertyInfo: Map<string, { hasSetter: boolean }>,
  ): void {
    for (const stmt of stmts) {
      if (stmt.kind === "AssignmentStatement") {
        const target = stmt.target;
        // Check for x.Property := value pattern
        if (
          target.kind === "VariableExpression" &&
          target.fieldAccess.length === 1
        ) {
          const varType = varTypeMap.get(target.name.toUpperCase());
          if (varType) {
            const fieldName = target.fieldAccess[0]!;
            const propKey = `${varType}.${fieldName.toUpperCase()}`;
            const info = propertyInfo.get(propKey);
            if (info && !info.hasSetter) {
              this.addError(
                `Property '${fieldName}' of '${varType}' is read-only (no SET accessor).`,
                stmt.sourceSpan.startLine,
                stmt.sourceSpan.startCol,
                stmt.sourceSpan.file,
              );
            }
          }
        }
      }
      // Recurse into control flow
      this.recurseStatementsForPropertyWrites(stmt, varTypeMap, propertyInfo);
    }
  }

  /**
   * Recurse into control flow statements for property write checks.
   */
  private recurseStatementsForPropertyWrites(
    stmt: Statement,
    varTypeMap: Map<string, string>,
    propertyInfo: Map<string, { hasSetter: boolean }>,
  ): void {
    if (stmt.kind === "IfStatement") {
      const s = stmt as unknown as {
        thenStatements: Statement[];
        elsifClauses: Array<{ statements: Statement[] }>;
        elseStatements: Statement[];
      };
      this.walkStatementsForPropertyWrites(
        s.thenStatements,
        varTypeMap,
        propertyInfo,
      );
      for (const clause of s.elsifClauses) {
        this.walkStatementsForPropertyWrites(
          clause.statements,
          varTypeMap,
          propertyInfo,
        );
      }
      this.walkStatementsForPropertyWrites(
        s.elseStatements,
        varTypeMap,
        propertyInfo,
      );
    } else if (stmt.kind === "ForStatement") {
      const s = stmt as unknown as { body: Statement[] };
      this.walkStatementsForPropertyWrites(s.body, varTypeMap, propertyInfo);
    } else if (stmt.kind === "WhileStatement") {
      const s = stmt as unknown as { body: Statement[] };
      this.walkStatementsForPropertyWrites(s.body, varTypeMap, propertyInfo);
    } else if (stmt.kind === "RepeatStatement") {
      const s = stmt as unknown as { body: Statement[] };
      this.walkStatementsForPropertyWrites(s.body, varTypeMap, propertyInfo);
    } else if (stmt.kind === "CaseStatement") {
      const s = stmt as unknown as {
        cases: Array<{ statements: Statement[] }>;
        elseStatements: Statement[];
      };
      for (const c of s.cases) {
        this.walkStatementsForPropertyWrites(
          c.statements,
          varTypeMap,
          propertyInfo,
        );
      }
      this.walkStatementsForPropertyWrites(
        s.elseStatements,
        varTypeMap,
        propertyInfo,
      );
    }
  }

  // =============================================================================
  // Bit Access & ADR Expression Validation
  // =============================================================================

  // IEC_TYPE_BITS removed — use getTypeBits() from type-utils.ts

  /**
   * Validate expressions across all programs, functions, and FBs.
   * Checks std function argument counts, bit access bounds, and ADR l-value targets.
   */
  private validateExpressions(ast: CompilationUnit): void {
    for (const prog of ast.programs) {
      const varTypeMap = this.buildVarTypeMap(prog.varBlocks);
      this.walkStatementsForExpressionValidation(prog.body, varTypeMap, ast);
    }
    for (const func of ast.functions) {
      const varTypeMap = this.buildVarTypeMap(func.varBlocks);
      this.walkStatementsForExpressionValidation(func.body, varTypeMap, ast);
    }
    const lookup = functionBlockLookup(ast, this.symbolTables);
    for (const fb of ast.functionBlocks) {
      const varTypeMap = this.buildVarTypeMap(fb.varBlocks);
      this.ownMethodNames = new Set(
        fbLineage(fb.name, lookup).flatMap((b) =>
          b.methods.map((m) => m.name.toUpperCase()),
        ),
      );
      this.walkStatementsForExpressionValidation(fb.body, varTypeMap, ast);
      for (const method of fb.methods) {
        const methodVarTypeMap = this.buildVarTypeMap(method.varBlocks);
        // Merge FB vars into method scope (method can access FB members)
        for (const [k, v] of varTypeMap) {
          if (!methodVarTypeMap.has(k)) methodVarTypeMap.set(k, v);
        }
        this.walkStatementsForExpressionValidation(
          method.body,
          methodVarTypeMap,
          ast,
        );
      }
      this.ownMethodNames = new Set();
    }
  }

  /**
   * Walk statements checking expressions for bit access bounds and ADR l-value issues.
   */
  private walkStatementsForExpressionValidation(
    stmts: Statement[],
    varTypeMap: Map<string, string>,
    ast: CompilationUnit,
  ): void {
    for (const stmt of stmts) {
      // Check expressions in assignments
      if (stmt.kind === "AssignmentStatement") {
        this.validateExpression(stmt.target, varTypeMap, ast);
        this.validateExpression(stmt.value, varTypeMap, ast);
      } else if (stmt.kind === "RefAssignStatement") {
        this.validateExpression(stmt.target, varTypeMap, ast);
        this.validateExpression(stmt.source, varTypeMap, ast);
      } else if (stmt.kind === "FunctionCallStatement") {
        this.validateExpression(stmt.call, varTypeMap, ast);
      }
      // Recurse into control flow
      this.recurseStatementsForExpressionValidation(stmt, varTypeMap, ast);
    }
  }

  /**
   * Recurse into control flow statements for expression validation.
   */
  private recurseStatementsForExpressionValidation(
    stmt: Statement,
    varTypeMap: Map<string, string>,
    ast: CompilationUnit,
  ): void {
    if (stmt.kind === "IfStatement") {
      this.validateExpression(stmt.condition, varTypeMap, ast);
      this.walkStatementsForExpressionValidation(
        stmt.thenStatements,
        varTypeMap,
        ast,
      );
      for (const clause of stmt.elsifClauses) {
        this.validateExpression(clause.condition, varTypeMap, ast);
        this.walkStatementsForExpressionValidation(
          clause.statements,
          varTypeMap,
          ast,
        );
      }
      this.walkStatementsForExpressionValidation(
        stmt.elseStatements,
        varTypeMap,
        ast,
      );
    } else if (stmt.kind === "ForStatement") {
      this.validateExpression(stmt.start, varTypeMap, ast);
      this.validateExpression(stmt.end, varTypeMap, ast);
      if (stmt.step) this.validateExpression(stmt.step, varTypeMap, ast);
      this.walkStatementsForExpressionValidation(stmt.body, varTypeMap, ast);
    } else if (stmt.kind === "WhileStatement") {
      this.validateExpression(stmt.condition, varTypeMap, ast);
      this.walkStatementsForExpressionValidation(stmt.body, varTypeMap, ast);
    } else if (stmt.kind === "RepeatStatement") {
      this.walkStatementsForExpressionValidation(stmt.body, varTypeMap, ast);
      this.validateExpression(stmt.condition, varTypeMap, ast);
    } else if (stmt.kind === "CaseStatement") {
      this.validateExpression(stmt.selector, varTypeMap, ast);
      for (const c of stmt.cases) {
        this.walkStatementsForExpressionValidation(
          c.statements,
          varTypeMap,
          ast,
        );
      }
      this.walkStatementsForExpressionValidation(
        stmt.elseStatements,
        varTypeMap,
        ast,
      );
    }
  }

  /**
   * Validate a single expression recursively for std function args, bit access, and ADR issues.
   */
  private validateExpression(
    expr: Expression,
    varTypeMap: Map<string, string>,
    ast: CompilationUnit,
  ): void {
    // Check bit access bounds on variable expressions
    if (expr.kind === "VariableExpression") {
      this.checkBitAccess(expr, varTypeMap, ast, expr.subscripts.length > 0);
    }

    // Validate standard function argument counts and ADR l-value requirement
    if (
      expr.kind === "FunctionCallExpression" &&
      !expr.functionName.includes(".") &&
      !this.ownMethodNames.has(expr.functionName.toUpperCase())
    ) {
      this.checkStdFunctionArgs(expr);
    }

    // Recurse into sub-expressions
    if (expr.kind === "BinaryExpression") {
      this.validateExpression(expr.left, varTypeMap, ast);
      this.validateExpression(expr.right, varTypeMap, ast);
    } else if (expr.kind === "UnaryExpression") {
      this.validateExpression(expr.operand, varTypeMap, ast);
    } else if (expr.kind === "FunctionCallExpression") {
      for (const arg of expr.arguments) {
        this.validateExpression(arg.value, varTypeMap, ast);
      }
    } else if (expr.kind === "MethodCallExpression") {
      this.validateExpression(expr.object, varTypeMap, ast);
      for (const arg of expr.arguments) {
        this.validateExpression(arg.value, varTypeMap, ast);
      }
    } else if (expr.kind === "ParenthesizedExpression") {
      this.validateExpression(expr.expression, varTypeMap, ast);
    }
  }

  /**
   * Check if an expression is a valid l-value (can have its address taken).
   */
  private isLValue(expr: Expression): boolean {
    return (
      expr.kind === "VariableExpression" ||
      (expr.kind === "ParenthesizedExpression" &&
        this.isLValue(expr.expression))
    );
  }

  /**
   * Validate the argument count of a *_TO_* conversion and special constraints (ADR l-value, EN/ENO types). The type
   * checker binds and checks the arguments of standard functions, functions and methods.
   *
   * EN and ENO are implicit IEC 61131-3 pins — they gate execution and signal
   * success around the call site, but they are not part of any function's
   * declared signature. Strip them before counting.
   */
  private checkStdFunctionArgs(expr: FunctionCallExpression): void {
    const nameUpper = expr.functionName.toUpperCase();
    const userArgs = stripEnEno(expr.arguments);
    const argCount = userArgs.length;

    if (
      this.stdRegistry.lookup(nameUpper) === undefined &&
      this.stdRegistry.resolveConversion(nameUpper)
    ) {
      // *_TO_* conversion functions always take exactly 1 argument
      if (argCount !== 1) {
        this.addError(
          `'${nameUpper}' requires 1 argument, got ${argCount}`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
    }

    // Additional ADR / REF_LINK constraint: argument must be an l-value
    // (you can only take the address of / a reference to a variable).
    if ((nameUpper === "ADR" || nameUpper === "REF_LINK") && argCount > 0) {
      const arg = userArgs[0]!.value;
      if (!this.isLValue(arg)) {
        this.addError(
          `${nameUpper}() requires a variable reference, not an expression`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
    }

    // EN/ENO type sanity. The codegen wrapper expects EN to evaluate to a
    // boolean and ENO to bind to a boolean l-value; bail early with a clear
    // message rather than letting the C++ compiler explode downstream.
    for (const arg of expr.arguments) {
      if (isEnArgument(arg)) {
        const t = arg.value.resolvedType;
        if (t) {
          const isBool =
            t.typeKind === "elementary" &&
            (t as ElementaryType).name.toUpperCase() === "BOOL";
          if (!isBool) {
            this.addError(
              `'EN' input must be a BOOL expression, got ${describeType(t)}`,
              arg.value.sourceSpan.startLine,
              arg.value.sourceSpan.startCol,
              arg.value.sourceSpan.file,
            );
          }
        }
      } else if (isEnoArgument(arg)) {
        if (!this.isLValue(arg.value)) {
          this.addError(
            "'ENO' output must be bound to a variable",
            arg.value.sourceSpan.startLine,
            arg.value.sourceSpan.startCol,
            arg.value.sourceSpan.file,
          );
        }
      }
    }
  }

  /**
   * Check bit access bounds on a variable expression.
   * Detects patterns like `var.31` where 31 exceeds the bit width of var's type.
   */
  private checkBitAccess(
    expr: {
      name: string;
      fieldAccess: string[];
      sourceSpan: { startLine: number; startCol: number; file?: string };
    },
    varTypeMap: Map<string, string>,
    ast: CompilationUnit,
    hasSubscripts: boolean,
  ): void {
    if (expr.fieldAccess.length === 0) return;

    // Find the first numeric field access (bit index)
    for (let i = 0; i < expr.fieldAccess.length; i++) {
      const field = expr.fieldAccess[i]!;
      if (!/^\d+$/.test(field)) continue;

      const bitIndex = parseInt(field, 10);

      // Resolve the type of the field chain up to (but not including) the bit index
      let typeName = varTypeMap.get(expr.name.toUpperCase());
      if (!typeName) return;

      // If the variable has subscripts (array indexing), resolve to the element type
      if (i === 0 && hasSubscripts) {
        const elemType = resolveArrayElementType(typeName, ast);
        if (elemType) {
          typeName = elemType;
        } else {
          return; // Can't resolve element type — skip validation
        }
      }

      // Walk intermediate fields to resolve the type
      for (let j = 0; j < i; j++) {
        const intermediateField = expr.fieldAccess[j]!;
        if (/^\d+$/.test(intermediateField)) return; // Earlier bit access — skip
        typeName = resolveFieldType(typeName, intermediateField, ast);
        if (!typeName) return;
      }

      const typeUpper = typeName.toUpperCase();
      const bits = getBitAccessWidth(typeUpper);
      if (bits === undefined) {
        // Type doesn't support bit access (REAL, STRING, user-defined, etc.)
        this.addError(
          `Bit access is not valid on type ${typeName}`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
        return;
      }
      if (bitIndex >= bits) {
        this.addError(
          `Bit index ${bitIndex} is out of range for type ${typeName} (0..${bits - 1})`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
      return; // Only check the first bit access
    }
  }

  // resolveStructFieldType and resolveArrayElementType removed
  // — use resolveFieldType() and resolveArrayElementType() from type-utils.ts

  /**
   * Enforce method access specifiers on every call form (`obj.M()`, member
   * paths, `THIS^.M()`, `SUPER^.M()`, unqualified calls inside an FB), and
   * the same rules for property reads and writes (`obj.P`, `THIS^.P`, `SUPER^.P`):
   * PRIVATE only from the declaring FB; PROTECTED from the declaring FB or a
   * derived one, through itself or an instance of its own lineage; INTERNAL
   * only from the compilation unit that declares it (not across a library).
   */
  private validateAccessModifiers(ast: CompilationUnit): void {
    const lookup = functionBlockLookup(ast, this.symbolTables);
    const localFBs = new Set(ast.functionBlocks);
    /** The nearest method or property named `upper` in the lineage of `typeName`. */
    const findMember = (
      typeName: string,
      upper: string,
      kind: MemberKind,
    ):
      | { owner: FunctionBlockDeclaration; visibility: Visibility }
      | undefined => {
      for (const owner of fbLineage(typeName, lookup)) {
        const members = kind === "method" ? owner.methods : owner.properties;
        const m = members.find((x) => x.name.toUpperCase() === upper);
        if (m) return { owner, visibility: m.visibility };
      }
      return undefined;
    };
    /** The block whose methods `receiver` reaches, for a call made from `callerFB`. */
    const lookupStart = (
      callerFB: string | null,
      receiver: CallReceiver,
    ): string | undefined => {
      switch (receiver.kind) {
        case "instance":
          return receiver.type;
        case "self":
          return callerFB ?? undefined;
        case "super":
          return callerFB === null ? undefined : lookup(callerFB)?.extends;
        default: {
          const unreachable: never = receiver;
          return unreachable;
        }
      }
    };

    const check = (
      callerFB: string | null,
      receiver: CallReceiver,
      memberName: string,
      span: SourceSpan,
      kind: MemberKind = "method",
    ): void => {
      const start = lookupStart(callerFB, receiver);
      if (start === undefined) return;
      const found = findMember(start, memberName.toUpperCase(), kind);
      if (!found) return;
      const owner = found.owner.name.toUpperCase();
      const callerLineage =
        callerFB === null ? [] : fbLineageNames(callerFB, lookup);
      let allowed: boolean;
      let where: string;
      switch (found.visibility) {
        case "PUBLIC":
          return;
        case "PRIVATE":
          allowed = callerFB === owner;
          where = `from outside '${owner}'`;
          break;
        case "PROTECTED":
          allowed =
            callerLineage.includes(owner) &&
            (receiver.kind !== "instance" ||
              (callerFB !== null &&
                fbLineageNames(receiver.type, lookup).includes(callerFB)));
          where = `from '${callerFB ?? "PROGRAM"}'`;
          break;
        case "INTERNAL":
          allowed = localFBs.has(found.owner);
          where = "from outside its library";
          break;
        default: {
          const unreachable: never = found.visibility;
          return unreachable;
        }
      }
      if (allowed) return;
      this.addError(
        kind === "method"
          ? `Cannot call ${found.visibility} method '${memberName}' of '${owner}' ${where}.`
          : `Cannot access ${found.visibility} property '${memberName}' of '${owner}' ${where}.`,
        span.startLine,
        span.startCol,
        span.file,
      );
    };

    /** Receiver of `obj.M()`: its resolved type, else a declared variable's type. */
    const receiverOf = (
      call: MethodCallExpression,
      varTypes: Map<string, string>,
    ): CallReceiver | undefined => {
      const obj = call.object;
      if (obj.resolvedType) {
        return { kind: "instance", type: typeName(obj.resolvedType) };
      }
      if (obj.kind !== "VariableExpression") return undefined;
      const declared = varTypes.get(obj.name.toUpperCase());
      return declared === undefined
        ? undefined
        : { kind: "instance", type: declared };
    };

    const scanBody = (
      body: Statement[] | undefined,
      varTypes: Map<string, string>,
      callerFB: string | null,
    ): void => {
      for (const stmt of body ?? []) {
        walkAST(stmt, (node) => {
          if (node.kind === "MethodCallExpression") {
            const call = node as MethodCallExpression;
            const receiver = receiverOf(call, varTypes);
            if (receiver !== undefined) {
              check(callerFB, receiver, call.methodName, call.sourceSpan);
            }
          } else if (node.kind === "FunctionCallExpression") {
            const call = node as FunctionCallExpression;
            const dot = call.functionName.indexOf(".");
            if (dot < 0) {
              check(callerFB, SELF, call.functionName, call.sourceSpan);
              return;
            }
            const prefix = call.functionName.substring(0, dot).toUpperCase();
            const method = call.functionName.substring(dot + 1);
            if (prefix === "THIS") {
              check(callerFB, SELF, method, call.sourceSpan);
            } else if (prefix === "SUPER") {
              check(callerFB, SUPER, method, call.sourceSpan);
            } else {
              const objType = varTypes.get(prefix);
              if (objType !== undefined) {
                check(
                  callerFB,
                  { kind: "instance", type: objType },
                  method,
                  call.sourceSpan,
                );
              }
            }
          } else if (node.kind === "VariableExpression") {
            const v = node as VariableExpression;
            const nameUpper = v.name.toUpperCase();
            const first = v.fieldAccess[0];
            if (first === undefined) return;
            if (
              v.subscripts.length > 0 ||
              (v.accessChain && v.accessChain[0]?.kind !== "field")
            )
              return;
            if (nameUpper === "THIS") {
              check(callerFB, SELF, first, v.sourceSpan, "property");
            } else if (nameUpper === "SUPER") {
              check(callerFB, SUPER, first, v.sourceSpan, "property");
            } else {
              const objType = varTypes.get(nameUpper);
              if (objType !== undefined)
                check(
                  callerFB,
                  { kind: "instance", type: objType },
                  first,
                  v.sourceSpan,
                  "property",
                );
            }
          }
        });
      }
    };

    for (const prog of ast.programs) {
      scanBody(prog.body, this.buildVarTypeMap(prog.varBlocks), null);
    }
    for (const func of ast.functions) {
      scanBody(func.body, this.buildVarTypeMap(func.varBlocks), null);
    }
    for (const fb of ast.functionBlocks) {
      const fbVars = this.buildVarTypeMap(fb.varBlocks);
      const self = fb.name.toUpperCase();
      scanBody(fb.body, fbVars, self);
      for (const method of fb.methods) {
        const vars = new Map(fbVars);
        for (const [k, v] of this.buildVarTypeMap(method.varBlocks)) {
          vars.set(k, v);
        }
        scanBody(method.body, vars, self);
      }
      for (const prop of fb.properties) {
        scanBody(prop.getter, fbVars, self);
        scanBody(prop.setter, fbVars, self);
      }
    }
  }

  // =============================================================================
  // Undefined Type Validation
  // =============================================================================

  /**
   * Check if a type name is known (registered in symbol tables or a synthetic internal type).
   */
  private isKnownType(name: string): boolean {
    const upper = name.toUpperCase();
    // Whitelist synthetic internal types
    if (upper.startsWith("__VLA_") || upper.startsWith("__INLINE_ARRAY_")) {
      return true;
    }
    if (this.testTypeNames.has(upper)) return true;
    const sym = this.symbolTables.globalScope.lookup(upper);
    if (!sym) return false;
    return (
      sym.kind === "type" ||
      sym.kind === "functionBlock" ||
      sym.kind === "program"
    );
  }

  /** REFERENCE TO is an alias with no storage of its own, so it cannot be stacked with other levels. */
  private validateReferenceLevels(
    typeRef: TypeReference,
    context: string,
  ): void {
    const stacked = [
      typeRef.referenceChain,
      typeRef.elementReferenceChain,
    ].some(
      (chain) =>
        chain !== undefined &&
        chain.length > 1 &&
        chain.includes("reference_to"),
    );
    if (!stacked) return;
    this.addError(
      `REFERENCE TO cannot be combined with other reference levels${context ? " in " + context : ""}`,
      typeRef.sourceSpan.startLine,
      typeRef.sourceSpan.startCol,
      typeRef.sourceSpan.file,
    );
  }

  /**
   * Validate a single TypeReference node. Reports an error if the referenced type is unknown.
   */
  private validateSingleTypeReference(
    typeRef: TypeReference,
    context: string,
  ): void {
    this.validateReferenceLevels(typeRef, context);

    // Skip empty or VOID type names
    if (!typeRef.name || typeRef.name.toUpperCase() === "VOID") return;

    // For inline arrays, validate the element type instead
    const nameToCheck = typeRef.elementTypeName ?? typeRef.name;

    if (!this.isKnownType(nameToCheck)) {
      this.addError(
        `Undefined type '${nameToCheck}'${context ? " in " + context : ""}`,
        typeRef.sourceSpan.startLine,
        typeRef.sourceSpan.startCol,
        typeRef.sourceSpan.file,
      );
    }
  }

  /**
   * Validate all type references in the AST.
   * Walks variable declarations, return types, EXTENDS/IMPLEMENTS clauses,
   * method parameters, properties, global var blocks, and type definitions.
   */
  private validateTypeReferences(ast: CompilationUnit): void {
    // Helper to validate var blocks
    const validateVarBlocks = (varBlocks: VarBlock[], context: string) => {
      for (const block of varBlocks) {
        for (const decl of block.declarations) {
          this.validateSingleTypeReference(decl.type, context);
        }
      }
    };

    // Programs
    for (const prog of ast.programs) {
      validateVarBlocks(prog.varBlocks, `PROGRAM '${prog.name}'`);
    }

    // Functions — var blocks + return type
    for (const func of ast.functions) {
      validateVarBlocks(func.varBlocks, `FUNCTION '${func.name}'`);
      this.validateSingleTypeReference(
        func.returnType,
        `FUNCTION '${func.name}' return type`,
      );
    }

    // Function blocks — var blocks, methods, properties, EXTENDS, IMPLEMENTS
    for (const fb of ast.functionBlocks) {
      validateVarBlocks(fb.varBlocks, `FUNCTION_BLOCK '${fb.name}'`);

      // EXTENDS clause
      if (fb.extends) {
        if (!this.isKnownType(fb.extends)) {
          this.addError(
            `Undefined type '${fb.extends}' in EXTENDS clause of FUNCTION_BLOCK '${fb.name}'`,
            fb.sourceSpan.startLine,
            fb.sourceSpan.startCol,
            fb.sourceSpan.file,
          );
        }
      }

      // IMPLEMENTS clause
      if (fb.implements) {
        for (const ifaceName of fb.implements) {
          if (!this.isKnownType(ifaceName)) {
            this.addError(
              `Undefined type '${ifaceName}' in IMPLEMENTS clause of FUNCTION_BLOCK '${fb.name}'`,
              fb.sourceSpan.startLine,
              fb.sourceSpan.startCol,
              fb.sourceSpan.file,
            );
          }
        }
      }

      // Methods — return type + var blocks (parameters)
      for (const method of fb.methods) {
        if (method.returnType) {
          this.validateSingleTypeReference(
            method.returnType,
            `METHOD '${method.name}' of '${fb.name}' return type`,
          );
        }
        validateVarBlocks(
          method.varBlocks,
          `METHOD '${method.name}' of '${fb.name}'`,
        );
      }

      // Properties
      for (const prop of fb.properties) {
        this.validateSingleTypeReference(
          prop.type,
          `PROPERTY '${prop.name}' of '${fb.name}'`,
        );
      }
    }

    // Interfaces — methods (return type + parameters), EXTENDS
    for (const iface of ast.interfaces) {
      if (iface.extends) {
        for (const baseName of iface.extends) {
          if (!this.isKnownType(baseName)) {
            this.addError(
              `Undefined type '${baseName}' in EXTENDS clause of INTERFACE '${iface.name}'`,
              iface.sourceSpan.startLine,
              iface.sourceSpan.startCol,
              iface.sourceSpan.file,
            );
          }
        }
      }
      for (const method of iface.methods) {
        if (method.returnType) {
          this.validateSingleTypeReference(
            method.returnType,
            `METHOD '${method.name}' of INTERFACE '${iface.name}' return type`,
          );
        }
        validateVarBlocks(
          method.varBlocks,
          `METHOD '${method.name}' of INTERFACE '${iface.name}'`,
        );
      }
    }

    // Global var blocks
    for (const block of ast.globalVarBlocks) {
      for (const decl of block.declarations) {
        this.validateSingleTypeReference(decl.type, "VAR_GLOBAL");
      }
    }

    // Type definitions (struct fields, array element types, subrange base types, etc.)
    for (const typeDecl of ast.types) {
      this.validateTypeDefinitionReferences(typeDecl.name, typeDecl.definition);
    }
  }

  /**
   * Validate type references within a type definition (struct fields, array elements, etc.).
   */
  private validateTypeDefinitionReferences(
    typeName: string,
    def: TypeDefinition,
  ): void {
    switch (def.kind) {
      case "StructDefinition":
        for (const field of def.fields) {
          this.validateSingleTypeReference(field.type, `STRUCT '${typeName}'`);
        }
        break;
      case "ArrayDefinition":
        this.validateSingleTypeReference(
          def.elementType,
          `ARRAY type '${typeName}'`,
        );
        break;
      case "SubrangeDefinition":
        this.validateSingleTypeReference(
          def.baseType,
          `subrange type '${typeName}'`,
        );
        break;
      case "EnumDefinition":
        if (def.baseType) {
          this.validateSingleTypeReference(def.baseType, `ENUM '${typeName}'`);
        }
        break;
      case "TypeReference":
        // Type alias — validate the target type
        this.validateSingleTypeReference(def, `type alias '${typeName}'`);
        break;
    }
  }

  // =============================================================================
  // Undeclared Variable Validation
  // =============================================================================

  /**
   * Validate that all variable references in POU bodies refer to declared variables.
   */
  private validateUndeclaredVariables(ast: CompilationUnit): void {
    // Programs
    for (const prog of ast.programs) {
      const scope = this.symbolTables.getProgramScope(prog.name);
      if (scope) {
        this.walkStatementsForUndeclaredVars(prog.body, scope, {});
      }
    }

    // Functions
    for (const func of ast.functions) {
      const scope = this.symbolTables.getFunctionScope(func.name);
      if (scope) {
        this.walkStatementsForUndeclaredVars(func.body, scope, {
          functionName: func.name,
        });
      }
    }

    // Function blocks
    for (const fb of ast.functionBlocks) {
      const scope = this.symbolTables.getFBScope(fb.name);
      if (scope) {
        this.walkStatementsForUndeclaredVars(fb.body, scope, {
          fbName: fb.name,
        });
        for (const method of fb.methods) {
          const methodScope = this.symbolTables.getMethodScope(
            fb.name,
            method.name,
          );
          this.walkStatementsForUndeclaredVars(
            method.body,
            methodScope ?? scope,
            {
              fbName: fb.name,
              methodName: method.name,
            },
          );
        }
        for (const prop of fb.properties) {
          if (prop.getter) {
            this.walkStatementsForUndeclaredVars(prop.getter, scope, {
              fbName: fb.name,
              propertyName: prop.name,
            });
          }
          if (prop.setter) {
            this.walkStatementsForUndeclaredVars(prop.setter, scope, {
              fbName: fb.name,
              propertyName: prop.name,
            });
          }
        }
      }
    }
  }

  /**
   * Walk statements checking for undeclared variable usage.
   */
  private walkStatementsForUndeclaredVars(
    stmts: Statement[],
    scope: Scope,
    ctx: UndeclaredVarContext,
  ): void {
    for (const stmt of stmts) {
      switch (stmt.kind) {
        case "AssignmentStatement":
          this.checkExpressionForUndeclaredVars(stmt.target, scope, ctx);
          this.checkExpressionForUndeclaredVars(stmt.value, scope, ctx);
          break;
        case "RefAssignStatement":
          this.checkExpressionForUndeclaredVars(stmt.target, scope, ctx);
          this.checkExpressionForUndeclaredVars(stmt.source, scope, ctx);
          break;
        case "FunctionCallStatement":
          this.checkExpressionForUndeclaredVars(stmt.call, scope, ctx);
          break;
        case "DeleteStatement":
          this.checkExpressionForUndeclaredVars(stmt.pointer, scope, ctx);
          break;
        case "ForStatement":
          this.checkNameDeclared(
            stmt.controlVariable,
            scope,
            ctx,
            stmt.sourceSpan,
            false,
          );
          this.checkExpressionForUndeclaredVars(stmt.start, scope, ctx);
          this.checkExpressionForUndeclaredVars(stmt.end, scope, ctx);
          if (stmt.step) {
            this.checkExpressionForUndeclaredVars(stmt.step, scope, ctx);
          }
          this.walkStatementsForUndeclaredVars(stmt.body, scope, ctx);
          break;
        case "IfStatement":
          this.checkExpressionForUndeclaredVars(stmt.condition, scope, ctx);
          this.walkStatementsForUndeclaredVars(stmt.thenStatements, scope, ctx);
          for (const clause of stmt.elsifClauses) {
            this.checkExpressionForUndeclaredVars(clause.condition, scope, ctx);
            this.walkStatementsForUndeclaredVars(clause.statements, scope, ctx);
          }
          this.walkStatementsForUndeclaredVars(stmt.elseStatements, scope, ctx);
          break;
        case "WhileStatement":
          this.checkExpressionForUndeclaredVars(stmt.condition, scope, ctx);
          this.walkStatementsForUndeclaredVars(stmt.body, scope, ctx);
          break;
        case "RepeatStatement":
          this.walkStatementsForUndeclaredVars(stmt.body, scope, ctx);
          this.checkExpressionForUndeclaredVars(stmt.condition, scope, ctx);
          break;
        case "CaseStatement":
          this.checkExpressionForUndeclaredVars(stmt.selector, scope, ctx);
          for (const c of stmt.cases) {
            for (const label of c.labels) {
              this.checkExpressionForUndeclaredVars(label.start, scope, ctx);
              if (label.end) {
                this.checkExpressionForUndeclaredVars(label.end, scope, ctx);
              }
            }
            this.walkStatementsForUndeclaredVars(c.statements, scope, ctx);
          }
          this.walkStatementsForUndeclaredVars(stmt.elseStatements, scope, ctx);
          break;
      }
    }
  }

  /**
   * Recursively check an expression for undeclared variable usage.
   */
  private checkExpressionForUndeclaredVars(
    expr: Expression,
    scope: Scope,
    ctx: UndeclaredVarContext,
  ): void {
    switch (expr.kind) {
      case "VariableExpression":
        if (expr.instancePath !== undefined) {
          for (const step of expr.accessChain ?? []) {
            if (step.kind !== "subscript") continue;
            for (const idx of step.indices)
              this.checkExpressionForUndeclaredVars(idx, scope, ctx);
          }
          break;
        }
        this.checkNameDeclared(expr.name, scope, ctx, expr.sourceSpan);
        // Reject member access on a type-level symbol (FB / program / type).
        // Resolves the bug where `RED_YELLOW_GREEN.GREENTIME := …` is
        // silently accepted by the analyzer but blows up at C++
        // compile time as `expected unqualified-id before '.' token`,
        // because strucpp's codegen emits the FB name as a struct
        // type, not a struct instance.  Locally-shadowed names (a
        // `VAR foo : Foo;` declaration of the same identifier) are
        // honoured because `scope.lookup` walks the chain — the
        // shadowing variable wins.
        this.checkInstanceAccess(expr, scope);
        if (expr.accessChain) {
          // accessChain is the authoritative ordered chain — walk its subscripts
          for (const step of expr.accessChain) {
            if (step.kind === "subscript") {
              for (const idx of step.indices) {
                this.checkExpressionForUndeclaredVars(idx, scope, ctx);
              }
            }
          }
        } else {
          // Legacy path: no accessChain, use subscripts directly
          for (const sub of expr.subscripts) {
            this.checkExpressionForUndeclaredVars(sub, scope, ctx);
          }
        }
        break;
      case "FunctionCallExpression":
        // For dotted names (fb.method), check only the object part
        if (expr.functionName.includes(".")) {
          const objName = expr.functionName.substring(
            0,
            expr.functionName.indexOf("."),
          );
          this.checkNameDeclared(objName, scope, ctx, expr.sourceSpan);
        }
        // An FB instance reached through an expression (`units[0]()`) — check
        // the instance and its subscripts, which are ordinary variables.
        if (expr.instance) {
          this.checkExpressionForUndeclaredVars(expr.instance, scope, ctx);
        }
        // Don't check non-dotted function names — they're function/FB symbols
        for (const arg of expr.arguments) {
          this.checkExpressionForUndeclaredVars(arg.value, scope, ctx);
        }
        break;
      case "MethodCallExpression":
        this.checkExpressionForUndeclaredVars(expr.object, scope, ctx);
        for (const arg of expr.arguments) {
          this.checkExpressionForUndeclaredVars(arg.value, scope, ctx);
        }
        break;
      case "BinaryExpression":
        this.checkExpressionForUndeclaredVars(expr.left, scope, ctx);
        this.checkExpressionForUndeclaredVars(expr.right, scope, ctx);
        break;
      case "UnaryExpression":
        this.checkExpressionForUndeclaredVars(expr.operand, scope, ctx);
        break;
      case "ParenthesizedExpression":
        this.checkExpressionForUndeclaredVars(expr.expression, scope, ctx);
        break;
      case "RefExpression":
        this.checkExpressionForUndeclaredVars(expr.operand, scope, ctx);
        break;
      case "DrefExpression":
        this.checkExpressionForUndeclaredVars(expr.operand, scope, ctx);
        break;
      case "ArrayLiteralExpression":
        for (const elem of expr.elements) {
          this.checkExpressionForUndeclaredVars(elem, scope, ctx);
        }
        break;
      case "NewExpression":
        if (expr.arraySize) {
          this.checkExpressionForUndeclaredVars(expr.arraySize, scope, ctx);
        }
        break;
    }
  }

  /**
   * Reject `Type.member` patterns where `Type` is a type-level
   * symbol (function block, program, or user-defined TYPE) rather
   * than an instance.  In IEC 61131-3 a function block can only be
   * accessed through an instance variable — `VAR x : MyFB;` then
   * `x.member` — never via the FB name directly.  Strucpp's codegen
   * emits the FB name as a C++ struct type, so `MyFB.member` lands
   * in g++ as `expected unqualified-id before '.' token`; catching
   * it here lets the diagnostic point at the actual ST line.
   *
   * Locally-shadowed names (a `VAR foo : Foo;` declaration of the
   * same identifier) are honoured because `scope.lookup` walks the
   * chain — the shadowing variable wins and no error fires.
   *
   * `enumValue` symbols also live in the global scope (for
   * autocomplete) but they're values, not types; member access on
   * them is rejected by the type system elsewhere, so we skip them
   * here.
   */
  private checkInstanceAccess(expr: VariableExpression, scope: Scope): void {
    const hasFieldAccess =
      expr.fieldAccess.length > 0 ||
      (expr.accessChain?.some((step) => step.kind === "field") ?? false);
    if (!hasFieldAccess) return;

    const sym = scope.lookup(expr.name);
    if (!sym) return; // undeclared — separate diagnostic from checkNameDeclared

    if (expr.typedLiteral) {
      const member = expr.fieldAccess[0] ?? "";
      if (sym.kind === "type" && isEnumType(sym.resolvedType)) {
        const upper = member.toUpperCase();
        if (sym.resolvedType.values.some((v) => v.toUpperCase() === upper))
          return;
        this.addError(
          `'${expr.name}#${member}' is not a valid literal: '${expr.name}' has no member '${member}'.`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
        return;
      }
      const hint = /^[0-9A-F_]+$/i.test(member)
        ? `; did you mean '16#${member}' or '${expr.name}#16#${member}'?`
        : ".";
      this.addError(
        `'${expr.name}#${member}' is not a valid literal: '${expr.name}' is not an enumeration${hint}`,
        expr.sourceSpan.startLine,
        expr.sourceSpan.startCol,
        expr.sourceSpan.file,
      );
      return;
    }

    let noun: string | null = null;
    if (sym.kind === "functionBlock") noun = "function block";
    else if (sym.kind === "program") noun = "program";
    // Enum TYPEs intentionally allow `EnumType.Member` qualified
    // access — that's how the language disambiguates a member
    // shared between two enums.  Only flag non-enum type symbols
    // (STRUCT, ARRAY, SUBRANGE, …) where bare `.member` is
    // genuinely invalid.
    else if (sym.kind === "type" && sym.resolvedType?.typeKind !== "enum")
      noun = "type";
    if (noun === null) return;

    this.addError(
      `Cannot access members of ${noun} '${expr.name}' directly — declare a variable of type '${expr.name}' first.`,
      expr.sourceSpan.startLine,
      expr.sourceSpan.startCol,
      expr.sourceSpan.file,
    );
  }

  /**
   * Check whether a name is declared in the current scope chain or context.
   * When `nameAtStart`, the name begins at the span's start and an error covers it.
   */
  private checkNameDeclared(
    name: string,
    scope: Scope,
    ctx: UndeclaredVarContext,
    sourceSpan: { startLine: number; startCol: number; file?: string },
    nameAtStart = true,
  ): void {
    const upper = name.toUpperCase();

    // 1. Scope chain lookup (local → parent → globalScope).
    //    `enumValue` hits are deliberately ignored here — the symbol
    //    table only carries them for autocomplete; the ambiguity-
    //    aware resolution path at step 6 (via `enumMemberMap`) is
    //    the source of truth for bare enum references.  Letting an
    //    enumValue match short-circuit here would swallow the
    //    "Ambiguous enum member" diagnostic.
    const scopeHit = scope.lookup(upper);
    if (scopeHit && scopeHit.kind !== "enumValue") return;

    // 1b. Inherited FB member variables (walk EXTENDS chain)
    if (ctx.fbName) {
      const fbSym = this.symbolTables.globalScope.lookup(ctx.fbName);
      if (fbSym?.kind === "functionBlock") {
        let parentName = fbSym.declaration.extends;
        const visited = new Set<string>();
        while (parentName) {
          const parentUpper = parentName.toUpperCase();
          if (visited.has(parentUpper)) break;
          visited.add(parentUpper);
          const parentScope = this.symbolTables.getFBScope(parentName);
          if (parentScope?.lookupLocal(upper)) return;
          const parentSym = this.symbolTables.globalScope.lookup(parentUpper);
          if (parentSym?.kind !== "functionBlock") break;
          const parentVars = [
            ...parentSym.inputs,
            ...parentSym.outputs,
            ...parentSym.inouts,
            ...parentSym.locals,
          ];
          if (parentVars.some((v) => v.name.toUpperCase() === upper)) return;
          parentName = parentSym.declaration.extends;
        }
      }
    }

    // 2. Function return variable (FuncName := value)
    if (ctx.functionName && upper === ctx.functionName.toUpperCase()) return;

    // 3. Method/property return variable
    if (ctx.methodName && upper === ctx.methodName.toUpperCase()) return;
    if (ctx.propertyName && upper === ctx.propertyName.toUpperCase()) return;

    // 4. THIS / SUPER keywords (valid in FB/method/property context)
    if ((upper === "THIS" || upper === "SUPER") && ctx.fbName) return;

    // 5. Standard functions (safety net)
    if (this.stdRegistry.isStandardFunction(name)) return;

    // 6. Enum member names (bare enum values like Stopped, Running, Manual)
    const enumEntry = this.enumMemberMap.get(upper);
    if (enumEntry) {
      if (enumEntry.typeName === null) {
        // Ambiguous — member exists in multiple enum types
        const types = enumEntry.conflictingTypes.join("' or '");
        this.addError(
          `Ambiguous enum member '${name}' — qualify as '${types}'`,
          sourceSpan.startLine,
          sourceSpan.startCol,
          sourceSpan.file,
        );
      }
      return;
    }

    // 7. Not found
    this.addError(
      `Undeclared variable '${name}'`,
      sourceSpan.startLine,
      sourceSpan.startCol,
      sourceSpan.file,
      nameAtStart ? sourceSpan.startCol + name.length : undefined,
    );
  }

  // =============================================================================
  // Test File Analysis
  // =============================================================================

  /**
   * Analyze a parsed test file against source symbol tables.
   * Validates type references in var blocks and undeclared variable usage
   * in SETUP, TEARDOWN, and TEST bodies.
   */
  /** Report a test's VAR_EXTERNAL whose declared type is not the type of the program's global of that name. */
  private validateTestExternals(
    varBlocks: readonly VarBlock[],
    label: string,
    ast: CompilationUnit | undefined,
  ): void {
    if (ast === undefined) return;
    const globals = new Map<string, TypeReference>();
    for (const block of [
      ...ast.configurations.flatMap((c) => c.varBlocks),
      ...ast.globalVarBlocks,
    ]) {
      if (block.blockType !== "VAR_GLOBAL") continue;
      for (const decl of block.declarations)
        for (const name of decl.names)
          globals.set(name.toUpperCase(), decl.type);
    }
    const types = typeDeclarationMap(ast.types);
    for (const block of varBlocks) {
      if (block.blockType !== "VAR_EXTERNAL") continue;
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          const global = globals.get(name.toUpperCase());
          if (global === undefined) continue;
          const message = externalTypeMismatch(
            name,
            label,
            declaredTypeOf(decl.type),
            declaredTypeOf(global),
            types,
          );
          if (message !== undefined)
            this.addError(
              message,
              decl.sourceSpan.startLine,
              decl.sourceSpan.startCol,
              decl.sourceSpan.file,
            );
        }
      }
    }
  }

  analyzeTestFile(
    testFile: TestFile,
    sourceSymbolTables: SymbolTables,
  ): { errors: CompileError[]; warnings: CompileError[] } {
    this.errors = [];
    this.warnings = [];
    this.symbolTables = sourceSymbolTables;
    this.typeChecker = new TypeChecker(this.symbolTables, this.stdRegistry);

    // Build enum member map from source symbol tables for bare enum resolution
    this.enumMemberMap = buildEnumMemberMap(
      unqualifiedEnumDescriptors(
        sourceSymbolTables.globalScope.getAllSymbols(),
      ),
    );

    const context = testBuildContextOf(sourceSymbolTables);
    const typeScope = this.buildTestTypeScope(testFile);
    const globalsScope = this.buildTestScope(
      (context?.ast.configurations ?? []).flatMap((c) =>
        c.varBlocks.filter((b) => b.blockType === "VAR_GLOBAL"),
      ),
      typeScope,
      true,
    );

    // Validate type references in SETUP and TEST var blocks
    if (testFile.setup) {
      this.validateTestVarBlocks(testFile.setup.varBlocks, "SETUP");
      this.validateTestExternals(
        testFile.setup.varBlocks,
        "SETUP",
        context?.ast,
      );
    }
    for (const tc of testFile.testCases) {
      this.validateTestVarBlocks(tc.varBlocks, `TEST '${tc.name}'`);
      this.validateTestExternals(
        tc.varBlocks,
        `TEST '${tc.name}'`,
        context?.ast,
      );
    }

    // Build SETUP scope (parented to the test file's own types)
    const setupScope = this.buildTestScope(
      testFile.setup?.varBlocks ?? [],
      globalsScope,
    );

    // Walk SETUP body
    if (testFile.setup) {
      this.walkTestStatementsForUndeclaredVars(testFile.setup.body, setupScope);
    }

    // Walk TEARDOWN body (runs in setup context)
    if (testFile.teardown) {
      this.walkTestStatementsForUndeclaredVars(
        testFile.teardown.body,
        setupScope,
      );
    }

    // Walk each TEST body with scope = SETUP vars + TEST-local vars
    const bodies: Array<{ body: TestStatement[]; scope: Scope }> = [];
    if (testFile.setup) {
      bodies.push({ body: testFile.setup.body, scope: setupScope });
    }
    if (testFile.teardown) {
      bodies.push({ body: testFile.teardown.body, scope: setupScope });
    }
    for (const tc of testFile.testCases) {
      const testScope = this.buildTestScope(tc.varBlocks, setupScope);
      this.walkTestStatementsForUndeclaredVars(tc.body, testScope);
      bodies.push({ body: tc.body, scope: testScope });
    }

    if (!this.errors.some((e) => e.severity === "error")) {
      for (const { body, scope } of bodies) {
        this.typeCheckTestBody(body, scope, context?.ast);
      }
    }

    this.testTypeNames.clear();
    const inFile = (d: CompileError): CompileError =>
      d.file !== undefined ? d : { ...d, file: testFile.fileName };
    return {
      errors: this.errors.map(inFile),
      warnings: this.warnings.map(inFile),
    };
  }

  /** Runs the type checker over a test body's statements and the expressions of its test-only statements. */
  private typeCheckTestBody(
    body: TestStatement[],
    scope: Scope,
    ast: CompilationUnit | undefined,
  ): void {
    const statements: Statement[] = [];
    for (const stmt of body) {
      switch (stmt.kind) {
        case "AdvanceTimeStatement":
          statements.push(testExpressionProbe(stmt.duration, stmt.sourceSpan));
          break;
        case "MockFunctionStatement":
          break;
        case "MockVerifyCallCountStatement":
          statements.push(
            testExpressionProbe(stmt.expectedCount, stmt.sourceSpan),
          );
          break;
        case "MockFBStatement":
        case "MockVerifyCalledStatement":
          break;
        default:
          statements.push(stmt);
      }
    }
    const result = this.typeChecker.checkTestBody(statements, scope, ast);
    this.errors.push(...result.errors);
    this.warnings.push(...result.warnings);
  }

  /** Scope holding the TYPEs hoisted from a test file's inline enumerations and subranges. */
  private buildTestTypeScope(testFile: TestFile): Scope {
    const scope = new Scope("testTypes", this.symbolTables.globalScope);
    this.testTypeNames.clear();
    for (const typeDecl of testFile.inlineTypes ?? []) {
      if (this.symbolTables.globalScope.lookup(typeDecl.name)) {
        this.addError(
          `The ${describeInlineType(typeDecl)} uses the type name '${typeDecl.name}', ` +
            `which the program already declares; rename one of them.`,
          typeDecl.sourceSpan.startLine,
          typeDecl.sourceSpan.startCol,
          testFile.fileName,
        );
        continue;
      }
      const resolvedType: EnumType | ElementaryType =
        typeDecl.definition.kind === "EnumDefinition"
          ? {
              typeKind: "enum" as const,
              name: typeDecl.name,
              values: typeDecl.definition.members.map((m) => m.name),
            }
          : {
              typeKind: "elementary" as const,
              name: typeDecl.name,
              sizeBits: 0,
            };
      scope.define({
        name: typeDecl.name,
        kind: "type",
        declaration: typeDecl,
        resolvedType,
      });
      this.testTypeNames.add(typeDecl.name.toUpperCase());
    }
    return scope;
  }

  /**
   * Validate type references in test var blocks.
   */
  private validateTestVarBlocks(varBlocks: VarBlock[], context: string): void {
    for (const block of varBlocks) {
      for (const decl of block.declarations) {
        this.validateSingleTypeReference(decl.type, context);
      }
    }
  }

  /**
   * Build a Scope from test var blocks, parented to the given parent scope.
   */
  private buildTestScope(
    varBlocks: VarBlock[],
    parent: Scope,
    isGlobal = false,
  ): Scope {
    const scope = new Scope("test", parent);
    for (const block of varBlocks) {
      for (const decl of block.declarations) {
        const typeSymbol = parent.lookup(decl.type.name);
        const type: EnumType | ElementaryType =
          typeSymbol?.kind === "type" && typeSymbol.resolvedType
            ? (typeSymbol.resolvedType as EnumType | ElementaryType)
            : this.resolveVarType(decl.type.name);
        for (const varName of decl.names) {
          try {
            scope.define({
              name: varName,
              kind: "variable",
              declaration: decl,
              type,
              isInput: false,
              isOutput: false,
              isInOut: false,
              isExternal: false,
              isGlobal,
              isRetain: false,
            });
          } catch {
            // Ignore duplicates within test blocks
          }
        }
      }
    }
    return scope;
  }

  /**
   * Walk test statements checking for undeclared variable usage.
   * Handles test-specific statement kinds (AssertCall, AdvanceTime, Mock*).
   */
  private walkTestStatementsForUndeclaredVars(
    stmts: TestStatement[],
    scope: Scope,
  ): void {
    const ctx: UndeclaredVarContext = {};
    for (const stmt of stmts) {
      switch (stmt.kind) {
        case "AssertCall":
          this.validateAssertArgCount(stmt);
          for (const arg of stmt.args) {
            this.checkExpressionForUndeclaredVars(arg, scope, ctx);
          }
          break;
        case "AdvanceTimeStatement":
          this.checkExpressionForUndeclaredVars(stmt.duration, scope, ctx);
          break;
        case "MockFunctionStatement":
          this.validateMockFunction(stmt);
          this.checkExpressionForUndeclaredVars(stmt.returnValue, scope, ctx);
          break;
        case "MockVerifyCallCountStatement":
          this.validateMockInstancePath(
            stmt.instancePath,
            stmt.sourceSpan,
            scope,
          );
          this.checkExpressionForUndeclaredVars(stmt.expectedCount, scope, ctx);
          break;
        case "MockFBStatement":
          this.validateMockInstancePath(
            stmt.instancePath,
            stmt.sourceSpan,
            scope,
          );
          break;
        case "MockVerifyCalledStatement":
          this.validateMockInstancePath(
            stmt.instancePath,
            stmt.sourceSpan,
            scope,
          );
          break;
        default:
          // Regular Statement — delegate to existing walker
          this.walkStatementsForUndeclaredVars([stmt as Statement], scope, ctx);
          break;
      }
    }
  }

  /**
   * Validate assert call argument count matches the expected count for each assert type.
   */
  private validateAssertArgCount(assert: AssertCall): void {
    const expectedArgCounts: Record<string, number> = {
      ASSERT_TRUE: 1,
      ASSERT_FALSE: 1,
      ASSERT_EQ: 2,
      ASSERT_NEQ: 2,
      ASSERT_GT: 2,
      ASSERT_LT: 2,
      ASSERT_GE: 2,
      ASSERT_LE: 2,
      ASSERT_NEAR: 3,
    };
    const expected = expectedArgCounts[assert.assertType];
    if (expected !== undefined && assert.args.length !== expected) {
      this.addError(
        `${assert.assertType} expects ${expected} argument${expected !== 1 ? "s" : ""}, got ${assert.args.length}`,
        assert.sourceSpan.startLine,
        assert.sourceSpan.startCol,
      );
    }
  }

  /**
   * Validate MOCK_FUNCTION target exists in global scope or std function registry.
   */
  private validateMockFunction(stmt: MockFunctionStatement): void {
    const name = stmt.functionName.toUpperCase();
    const inGlobal = this.symbolTables.globalScope.lookup(name);
    const inStd = this.stdRegistry.isStandardFunction(name);
    if (!inGlobal && !inStd) {
      this.addWarning(
        `Unknown function '${stmt.functionName}' in MOCK_FUNCTION statement`,
        stmt.sourceSpan.startLine,
        stmt.sourceSpan.startCol,
      );
    }
  }

  /**
   * Validate that the first segment of a MOCK/MOCK_VERIFY instance path is a declared variable.
   */
  private validateMockInstancePath(
    instancePath: string[],
    span: SourceSpan,
    scope: Scope,
  ): void {
    if (instancePath.length === 0) return;
    const rootName = instancePath[0]!.toUpperCase();
    const found = scope.lookup(rootName);
    if (!found) {
      this.addWarning(
        `Unknown variable '${instancePath[0]}' in MOCK statement`,
        span.startLine,
        span.startCol,
      );
    }
  }

  /**
   * Add a warning message.
   * Used in Phase 3+ for semantic validation warnings.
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

/**
 * Analyze a compilation unit.
 * Convenience function that creates an analyzer and runs analysis.
 */
export function analyze(
  ast: CompilationUnit,
  existingSymbolTables?: SymbolTables,
): SemanticAnalysisResult {
  const analyzer = new SemanticAnalyzer();
  return analyzer.analyze(ast, existingSymbolTables);
}

/**
 * Analyze a test file against source symbol tables.
 * Convenience function that creates an analyzer and runs test file analysis.
 */
export function analyzeTestFile(
  testFile: TestFile,
  sourceSymbolTables: SymbolTables,
): { errors: CompileError[]; warnings: CompileError[] } {
  const analyzer = new SemanticAnalyzer();
  return analyzer.analyzeTestFile(testFile, sourceSymbolTables);
}

/** An expression of a test-only statement, wrapped so the type checker resolves it like a statement's. */
function testExpressionProbe(
  expression: Expression,
  sourceSpan: SourceSpan,
): Statement {
  return {
    kind: "AssertCall",
    assertType: "ASSERT_TRUE",
    args: [expression],
    sourceSpan,
  };
}

/** Parameters of a method in C++ signature order (VAR_INPUT, VAR_IN_OUT and VAR_OUTPUT as declared). */
function referenceParamTypes(method: MethodDeclaration): Array<{
  name: string;
  type: TypeReference;
  inOut: boolean;
  span: SourceSpan;
}> {
  const params: Array<{
    name: string;
    type: TypeReference;
    inOut: boolean;
    span: SourceSpan;
  }> = [];
  for (const block of method.varBlocks) {
    const inOut =
      block.blockType === "VAR_IN_OUT" || block.blockType === "VAR_OUTPUT";
    if (!inOut && block.blockType !== "VAR_INPUT") continue;
    for (const decl of block.declarations)
      for (const name of decl.names)
        params.push({ name, type: decl.type, inOut, span: decl.sourceSpan });
  }
  return params;
}

/**
 * The read window max(n, 254) of a STRING[n] / WSTRING[n] VAR_IN_OUT or VAR_OUTPUT reference; undefined for any
 * other type, or a length given by a constant.
 */
function stringParamWindow(type: TypeReference): string | undefined {
  if (
    !/^W?STRING$/i.test(type.name) ||
    type.arrayDimensions !== undefined ||
    type.referenceKind !== "none"
  )
    return undefined;
  const length = type.maxLength ?? 254;
  if (typeof length !== "number") return undefined;
  return `${type.name.toUpperCase()}[${Math.max(length, 254)}]`;
}

/** The method of that name each listed interface (or an interface it extends) declares, with the interface's name. */
function interfaceMethods(
  names: readonly string[],
  methodName: string,
  ast: CompilationUnit,
): Array<{ method: MethodDeclaration; owner: string }> {
  const found: Array<{ method: MethodDeclaration; owner: string }> = [];
  const pending = names.map((n) => n.toUpperCase());
  const seen = new Set<string>();
  while (pending.length > 0) {
    const name = pending.pop() ?? "";
    if (seen.has(name)) continue;
    seen.add(name);
    const iface = ast.interfaces.find((i) => i.name.toUpperCase() === name);
    if (iface === undefined) continue;
    const method = iface.methods.find(
      (m) => m.name.toUpperCase() === methodName.toUpperCase(),
    );
    if (method !== undefined) found.push({ method, owner: iface.name });
    pending.push(...(iface.extends ?? []).map((e) => e.toUpperCase()));
  }
  return found;
}
