// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Code Generator
 *
 * Generates C++ code from the typed AST or IR.
 * Produces readable, debuggable C++ that maintains line correspondence with ST source.
 */

import type {
  CompilationUnit,
  VarDeclaration,
  Statement,
  Expression,
  AssignmentStatement,
  RefAssignStatement,
  IfStatement,
  CaseStatement,
  ForStatement,
  WhileStatement,
  RepeatStatement,
  FunctionCallExpression,
  Argument,
  MethodCallExpression,
  BinaryExpression,
  UnaryExpression,
  LiteralExpression,
  VariableExpression,
  InstancePathRef,
  ASTNode,
  ReferenceKind,
  TypeReference,
  AccessStep,
  ExternalCodePragma,
  MethodDeclaration,
  InterfaceDeclaration,
  PropertyDeclaration,
  VarBlock,
  Visibility,
} from "../frontend/ast.js";
import type { SymbolTables, VariableSymbol } from "../semantic/symbol-table.js";
import type { LineMapEntry, SourceSpan } from "../types.js";
import {
  StdFunctionRegistry,
  type StdFunctionDescriptor,
} from "../semantic/std-function-registry.js";
import type {
  ProjectModel,
  ConfigurationDecl,
  ProgramDecl,
  ProjectVarDeclaration,
} from "../project-model.js";
import type {
  LibraryChunk,
  LibraryTypeEntry,
  StlibArchive,
} from "../library/library-manifest.js";
import {
  collectFileScopeGlobals,
  getProjectNamespace,
  parseDateLiteralToDays,
  parseDtLiteralToNs,
  parseTimeLiteral,
  parseTodLiteralToNs,
  toProjectVarDeclaration,
} from "../project-model.js";
import { isElementaryType, TypeRegistry } from "../semantic/type-registry.js";
import {
  fbLineage,
  functionBlockLookup,
  type FunctionBlockLookup,
} from "../semantic/fb-lineage.js";
import {
  declaresVariable,
  lineageMembers,
  stripEnEno,
  walkAST,
} from "../ast-utils.js";
import {
  bindCallArguments,
  boundParameters,
  declaredCallParams,
  instanceSignature,
  stdFunctionBinding,
  type CallParam,
  type CallParamDirection,
} from "../semantic/call-binding.js";
import { libraryFunctionVarBlocks } from "../library/library-loader.js";
import { isQualifiedOnly } from "../frontend/attributes.js";
import { isHostOwned } from "../semantic/instance-paths.js";
import {
  heldFBType,
  isSharedConfiguration,
  sharedGlobalBlocks,
  type SharedGlobalOptions,
} from "../semantic/shared-globals.js";
import { wrapReferenceChain } from "./reference-types.js";
import { TypeCodeGenerator, IEC_TO_CPP_VAR_TYPE } from "./type-codegen.js";
import {
  formatArrayType,
  formatIntegerLiteral,
  iecBaseToCppLiteral,
  translateIECString,
  CONFIG_GLOBAL_NAME,
} from "./codegen-utils.js";
import {
  mangledMemberName,
  methodNamesByBlock,
  needsMemberMangling,
} from "./member-mangling.js";
import {
  canonicalElementaryName,
  getTypeBits,
  getTypeCategory,
  isImplicitlyConvertible,
  resolveFieldType as resolveFieldTypeUtil,
  resolveAccessType,
  resolveArrayElementAccessType,
  resolveFieldDeclaration as resolveFieldDeclarationUtil,
  type AccessLookup,
  resolveArrayElementType as resolveArrayElementTypeUtil,
  MAX_TYPE_ALIAS_DEPTH,
  resolveArrayShapeByName,
  typeName as typeNameUtil,
  buildEnumMemberMap,
  parseConversionName,
  type EnumMemberEntry,
} from "../semantic/type-utils.js";
import {
  generateInitializerValue,
  isStructInitializerValue,
  type StructInitEmitter,
} from "./struct-init-codegen.js";

// =============================================================================
// Located Variable Support
// =============================================================================

/** Defined by POU units before the header: shared globals are declared extern there. */
const EXTERN_GLOBALS_MACRO = "STRUCPP_EXTERN_GLOBALS";

/** `__VLA_<rank>D_<ElementType>`, the AST builder's name for an `ARRAY [*]`. */
const VLA_TYPE_NAME = /^__VLA_(\d+)D_(.+)$/;

/** The parts of a type reference that decide its C++ type. */
interface TypeShape {
  name: string;
  maxLength?: number | string;
  referenceKind?: string;
  referenceChain?: ReferenceKind[];
  arrayDimensions?: Array<{ start: number; end: number }>;
  elementTypeName?: string;
  elementMaxLength?: number | string;
  elementReferenceChain?: ReferenceKind[];
}

/** What codegen keeps about a library FB member's type. */
interface LibraryFieldShape {
  arrayDimensions?: Array<{ start: number; end: number }>;
  elementTypeName?: string;
  elementMaxLength?: number | string;
  referenceKind?: ReferenceKind;
}

/** A library FB member as read from its manifest. */
interface LibraryField extends LibraryFieldShape {
  name: string;
  type: string;
}

/**
 * Information about a located variable for code generation.
 */
interface LocatedVarDescriptor {
  varName: string;
  address: string;
  area: "Input" | "Output" | "Memory";
  size: "Bit" | "Byte" | "Word" | "DWord" | "LWord";
  byteIndex: number;
  bitIndex: number;
  typeName: string;
  programName: string;
  /**
   * IEC index of the array element this descriptor binds, for a located
   * ARRAY. Absent for a scalar.
   *
   * A located array is emitted as one descriptor PER ELEMENT, laid out over
   * consecutive addresses -- `AT %MW60 : ARRAY [0..66] OF WORD` becomes 67
   * descriptors at %MW60..%MW126. The descriptor table is flat and carries no
   * notion of an aggregate, so the element index is what tells the pointer
   * initialiser to bind `arr[i]` rather than `arr` (openplc-editor#565).
   */
  elementIndex?: number;
}

/**
 * Parse a located variable address and return descriptor info.
 */
function parseLocatedAddress(address: string): {
  area: "Input" | "Output" | "Memory";
  size: "Bit" | "Byte" | "Word" | "DWord" | "LWord";
  byteIndex: number;
  bitIndex: number;
} | null {
  const match = address.match(/^%([IQM])([XBWDL]?)(\d+)(?:\.(\d+))?$/i);
  if (!match) return null;

  const areaChar = match[1]!.toUpperCase();
  const sizeChar = match[2]?.toUpperCase() || "X";
  const byteIndex = parseInt(match[3]!, 10);
  const bitIndex = match[4] ? parseInt(match[4], 10) : 0;

  const areaMap: Record<string, "Input" | "Output" | "Memory"> = {
    I: "Input",
    Q: "Output",
    M: "Memory",
  };

  const sizeMap: Record<string, "Bit" | "Byte" | "Word" | "DWord" | "LWord"> = {
    X: "Bit",
    B: "Byte",
    W: "Word",
    D: "DWord",
    L: "LWord",
  };

  const area = areaMap[areaChar];
  const size = sizeMap[sizeChar];

  if (!area || !size) return null;

  return {
    area,
    size,
    byteIndex,
    bitIndex,
  };
}

// =============================================================================
// Code Generation Options
// =============================================================================

/**
 * Options for code generation.
 */
export interface CodeGenOptions {
  /** Include #line directives for debugging */
  lineDirectives: boolean;

  /** Include ST source as comments */
  sourceComments: boolean;

  /** Indentation string (default: 4 spaces) */
  indent: string;

  /** Line ending (default: \n) */
  lineEnding: string;

  /** Header filename to use in #include directive (default: "generated.hpp") */
  headerFileName: string;

  /** Additional library headers to include in the generated header */
  libraryHeaders: string[];

  /** Extra `#include "..."` lines to emit at the top of every per-POU
   *  translation unit (after the shared header include). Used by the
   *  editor to plumb in `c_blocks.h` so POU bodies that reference
   *  user-defined C/C++ block structs and extern functions resolve. */
  pouIncludes: string[];

  /** Whether this is a test build (adds mock infrastructure to FB classes) */
  isTestBuild: boolean;

  /**
   * Emit linked libraries' code apart from the unit's own: their declarations in a libraries header that the unit's
   * header includes, and each library's implementation in its own translation unit that includes only that header.
   * A library's object then stays valid while the unit's own code changes.
   */
  separateLibraryFiles?: boolean;

  /**
   * Compile instance paths and globals of `instance_paths` POUs as `strucpp::external_read` / `external_write`
   * calls, and emit neither the programs, the configurations nor the globals.
   */
  externalInstancePaths?: boolean;

  /** With `externalInstancePaths`: the source files whose programs, configurations and globals the host owns. */
  externalSources?: readonly string[];

  /** Global constants injected as constexpr into the header preamble (before namespace) */
  globalConstants: Record<string, number>;

  /** ST source filename for #line directives (default: "main.st") */
  fileName: string;

  /** Override filename used in #line directives (absolute path for debugger).
   *  Falls back to fileName when not set. */
  lineDirectiveFileName?: string;

  /** Emit `//@chunk:begin/end:<kind>:<NAME>` comment markers around each
   *  top-level declaration in both header and cpp output. The library
   *  compiler uses these to slice emitted code into per-symbol chunks
   *  for function-level tree-shaking. Off by default — production
   *  compiles produce identical output regardless. */
  emitChunkMarkers?: boolean;

  /** Emit non-CONSTANT top-level VAR_GLOBALs as plain storage instead of `GlobalVar<V>`, as a library build does. */
  plainTopLevelGlobals?: boolean;
}

/**
 * How each IEC temporal type is exchanged with an integer, per CODESYS.
 *
 * `toUnit` converts our internal representation to the unit a conversion must
 * yield; `fromUnit` converts back. `undefined` means the internal
 * representation already IS that unit, so no call is emitted.
 *
 * Internally every temporal type is nanoseconds since its own zero, except
 * DATE, which is whole days. CODESYS uses 32-bit seconds for DATE and DT,
 * 32-bit milliseconds for TOD and TIME, and 64-bit nanoseconds for all four
 * `L` variants — so the `L` rows are pass-through and the rest scale.
 *
 * One table rather than a chain of `if`s because the two directions have to
 * agree: OSCAT converts out and back inside a single expression, and a unit
 * that disagreed between them would round-trip to nonsense. See DOPE-618.
 */
interface TemporalUnitInfo {
  /** internal → CODESYS unit, for a temporal source. */
  toUnit: string | undefined;
  /** CODESYS unit → internal, for a temporal target. */
  fromUnit: string | undefined;
}

const TEMPORAL_CONVERSION_UNITS = new Map<string, TemporalUnitInfo>([
  // milliseconds
  ["TIME", { toUnit: "TIME_TO_MS", fromUnit: "TIME_FROM_MS" }],
  ["TOD", { toUnit: "TOD_TO_MS", fromUnit: "TOD_FROM_MS" }],
  ["TIME_OF_DAY", { toUnit: "TOD_TO_MS", fromUnit: "TOD_FROM_MS" }],
  // seconds
  ["DT", { toUnit: "DT_TO_SECONDS", fromUnit: "DT_FROM_SECONDS" }],
  ["DATE_AND_TIME", { toUnit: "DT_TO_SECONDS", fromUnit: "DT_FROM_SECONDS" }],
  ["DATE", { toUnit: "DATE_TO_SECONDS", fromUnit: "DATE_FROM_SECONDS" }],
  ["D", { toUnit: "DATE_TO_SECONDS", fromUnit: "DATE_FROM_SECONDS" }],
  // nanoseconds — the 64-bit variants. TIME, TOD and DT are already stored in
  // nanoseconds, so those need no call at all; DATE is stored in days and
  // still has to be scaled.
  ["LTIME", { toUnit: undefined, fromUnit: undefined }],
  ["LTOD", { toUnit: undefined, fromUnit: undefined }],
  ["LTIME_OF_DAY", { toUnit: undefined, fromUnit: undefined }],
  ["LDT", { toUnit: undefined, fromUnit: undefined }],
  ["LDATE_AND_TIME", { toUnit: undefined, fromUnit: undefined }],
  ["LDATE", { toUnit: "DATE_TO_NS", fromUnit: "DATE_FROM_NS" }],
]);

/** What a date and time type holds: a duration, a time of day, an instant, or a calendar day. */
const TEMPORAL_KIND = new Map<string, "time" | "tod" | "dt" | "date">([
  ["TIME", "time"],
  ["TOD", "tod"],
  ["TIME_OF_DAY", "tod"],
  ["DT", "dt"],
  ["DATE_AND_TIME", "dt"],
  ["DATE", "date"],
  ["D", "date"],
]);

/**
 * Numeric and bit-string targets for the `TO_*` family — i.e. every elementary
 * type whose runtime representation is "just an integer or a float."
 *
 * Gates BOTH directions of the temporal scaling. A temporal source is scaled
 * only when the target is in here; a numeric source is scaled into a temporal
 * target only when the SOURCE is in here. STRING / WSTRING need a format
 * pipeline rather than a scale, and temporal types stay out so that
 * temporal→temporal conversions are left alone.
 *
 * This set and `TEMPORAL_CONVERSION_UNITS` are disjoint, which is what makes
 * the two directions mutually exclusive: no type is both a temporal type and a
 * numeric target.
 */
const NUMERIC_OR_BIT_CONVERSION_TARGETS = new Set([
  "BOOL",
  "SINT",
  "INT",
  "DINT",
  "LINT",
  "USINT",
  "UINT",
  "UDINT",
  "ULINT",
  "REAL",
  "LREAL",
  "BYTE",
  "WORD",
  "DWORD",
  "LWORD",
]);

/**
 * Default code generation options.
 */
export const defaultCodeGenOptions: CodeGenOptions = {
  lineDirectives: false,
  sourceComments: true,
  indent: "    ",
  lineEnding: "\n",
  headerFileName: "generated.hpp",
  libraryHeaders: [],
  pouIncludes: [],
  isTestBuild: false,
  globalConstants: {},
  fileName: "main.st",
};

// =============================================================================
// Code Generation Result
// =============================================================================

/**
 * Result of code generation.
 */
export interface CodeGenResult {
  /**
   * One emit bucket per output file. Always contains
   * `configuration.cpp` (library preambles, located-var defs,
   * configuration glue) plus one `pou_<NAME>.cpp` per program/FB/
   * function. The single-string `cppCode` is the legacy concatenated
   * view — derived from this map by the public `compile()` wrapper.
   */
  cppFiles: Array<{ name: string; content: string }>;

  /** Generated C++ implementation code (concatenation of cppFiles). */
  cppCode: string;

  /** Generated C++ header code */
  headerCode: string;

  /** The libraries header, written next to the unit's header, when `separateLibraryFiles` is set. */
  libraryHeader?: { name: string; content: string };

  /** Line mapping from ST to C++ implementation lines */
  lineMap: Map<number, LineMapEntry>;

  /** Line mapping from ST to C++ header lines */
  headerLineMap: Map<number, LineMapEntry>;

  /** Warnings emitted during code generation */
  warnings: Array<{
    message: string;
    line?: number;
    column?: number;
    file?: string;
  }>;
}

// =============================================================================
// Code Generator
// =============================================================================

/**
 * C++ code generator for IEC 61131-3 programs.
 */
/**
 * True when a global of this declared type is accessed whole through `read()` / `write()`; struct, array and
 * function-block globals go through `with_lock`, as for VAR_EXTERNAL.
 */
function isScalarGlobal(type: TypeReference): boolean {
  return type.arrayDimensions === undefined && isElementaryType(type.name);
}

export class CodeGenerator {
  private options: CodeGenOptions;

  /**
   * One emit bucket per output .cpp file. The codegen splits POU
   * implementations across files so the runtime build can run
   * `make -j$(nproc)` and ccache can keep .o files for unchanged
   * POUs across rebuilds. `output` always points at the bucket for
   * the currently-active file; `setOutputFile` swaps it. The
   * bucket map preserves insertion order, which determines emit
   * order for the legacy `cppCode` concatenation.
   */
  private outputFiles: Map<string, string[]> = new Map();
  protected output: string[] = []; // currently-active bucket
  private currentLine = 1; // line counter within currently-active file

  private headerOutput: string[] = [];
  /** Output temporaries declared while generating a condition that places them itself; see generateCapturingTemps. */
  private capturedTemps: string[] | undefined;
  /** The callee's constants while a method default is generated, which resolves in the callee; see calleeConstant. */
  private calleeConstants:
    | { values: ReadonlyMap<string, VarDeclaration>; active: Set<string> }
    | undefined;
  /** The libraries header, when `separateLibraryFiles` moved the libraries out of the unit's header. */
  private libraryHeader: { name: string; content: string } | undefined;
  /** Header line index of each C stdlib macro's `#ifdef`/`#undef`/`#endif` triple, by macro name. */
  private stdlibUndefLines = new Map<string, number>();
  private lineMap: Map<number, LineMapEntry> = new Map();
  private headerLineMap: Map<number, LineMapEntry> = new Map();
  private currentHeaderLine = 1;
  private projectModel?: ProjectModel;

  /** Track located variables for descriptor array generation */
  private locatedVars: LocatedVarDescriptor[] = [];

  /** UPPER(names) of the current PROGRAM's VAR_EXTERNAL globals. Non-empty only
   *  while emitting a program body; access to these is rewritten to go through
   *  the GlobalVar pointer (g->read() / g->write() / g->with_lock()). */
  private programExternals: Set<string> = new Set();

  /** UPPER(names) of the current PROGRAM's VAR_EXTERNAL globals whose type is
   *  NOT elementary (struct / array / function-block). Subset of
   *  programExternals. Scalar externals get full read()/write() codegen;
   *  composite externals can be declared + debugged but their in-body access is
   *  gated here (fail-loud) until locked field/element/call codegen lands. */
  private compositeExternals: Set<string> = new Set();

  /** Store AST for looking up program bodies when using project model */
  protected ast?: CompilationUnit;

  /** Current function name (for redirecting function name := to result variable) */
  private currentFunctionName: string | undefined;

  /** Standard function registry for name mapping and conversion resolution */
  private stdRegistry: StdFunctionRegistry;
  /** Nesting of statements being generated; expressions are sequenced only inside one. */
  private statementDepth = 0;
  /** Calls of the expression being sequenced, already evaluated into the named temporaries. */
  private readonly callTemporaries = new Map<Expression, string>();
  private sequenceCounter = 0;

  /** Warnings collected during code generation */
  private codegenWarnings: Array<{
    message: string;
    line?: number;
    column?: number;
    file?: string;
  }> = [];

  /** Counter for generating unique temporary variable names */
  private tempVarCounter = 0;

  /** Declarations of the subscript indices hoisted out of the access tail being rendered under a global's lock. */
  private lockedIndices: string[] | undefined;

  /**
   * Stack of loop exit labels for EXIT codegen. C++ `break` only escapes the
   * innermost switch/loop, so `EXIT` inside a `CASE` nested in a loop must
   * goto past the loop instead. Each loop pushes a fresh label; an inner
   * `EXIT` records `used=true` so the closing emitter only writes the label
   * when something jumps to it.
   */
  private loopExitLabelStack: Array<{ name: string; used: boolean }> = [];
  private loopExitLabelCounter = 0;

  /** Current statement indent level (set by generateStatement before expression generation) */
  private currentStatementIndent = "    ";

  /** Set of known function block type names (upper case) for FB instance detection */
  protected knownFBTypes: Set<string> = new Set();

  /** Set of known interface type names (upper case) */
  protected knownInterfaceTypes: Set<string> = new Set();

  /** Set of known struct/UDT type names (upper case) */
  protected knownStructTypes: Set<string> = new Set();

  /** Map of enum type name (upper case) → set of member names (upper case) for :: emission */
  protected enumTypeMembers: Map<string, Set<string>> = new Map();

  /** Reverse map: enum member name (upper case) → owning enum type (for bare enum qualification) */
  protected enumMemberToType: Map<string, EnumMemberEntry> = new Map();

  /** Lazily built hooks for structure-initializer lowering (see getStructInitEmitter). */
  private structInitEmitter?: StructInitEmitter;

  /** Non-CONSTANT top-level VAR_GLOBALs emitted as `GlobalVar<V>`, by upper-case name. */
  private sharedUnitGlobals = new Map<string, ProjectVarDeclaration>();

  /** CONFIGURATION VAR_GLOBALs this unit emits by upper-case name, built once per generate(). */
  private sharedConfigurationGlobals = new Map<string, ProjectVarDeclaration>();

  /** Upper-case names declared in a VAR_EXTERNAL block of the current scope. */
  protected currentScopeExternals = new Set<string>();

  /** Upper-case names of the members the current function block inherits. */
  private inheritedMemberNames = new Set<string>();

  /** Lazily built type names of the file-level VAR_GLOBALs, by upper-case name (see fileScopeGlobalTypes). */
  private fileScopeGlobalTypeCache?: Map<string, string>;

  /** Library FB field type map: "FBNAME.FIELDNAME" → type name (for field mangling in test codegen) */
  private libraryFBFieldTypes: Map<string, string> = new Map();

  /** Extended type metadata for library FB fields (array dims, reference kind) */
  private libraryFBFieldTypeRefs: Map<string, LibraryFieldShape> = new Map();

  /** Parameters of the linked libraries' functions with a concrete signature, by upper-case name. */
  private libraryFunctionBlocks: Map<string, readonly VarBlock[]> = new Map();

  /** Set of known program type names (upper case) for program invocation detection */
  protected knownProgramTypes: Set<string> = new Set();

  /** Map of variable name (upper case) → type name (original case) for current scope */
  protected currentScopeVarTypes: Map<string, string> = new Map();

  /** STRING / WSTRING VAR_IN_OUT and VAR_OUTPUT parameters of the function or method being generated: upper name → C++ name. */
  private stringRefParams: Map<string, string> = new Map();

  /** Expressions written or passed by reference (assignment targets, VAR_IN_OUT and VAR_OUTPUT arguments). */
  private readonly referenceTargets = new WeakSet<Expression>();

  /** Assigned values: a call there that may copy a string argument is evaluated before the assignment. */
  private readonly assignedValues = new WeakSet<Expression>();

  /** Map of variable name (upper case) → referenceKind ("ref_to" | "reference_to"
   *  | "pointer_to") for current scope. Only reference/pointer vars are present;
   *  used e.g. to pick the correct lowering for a REF= rebind. */
  protected currentScopeVarRefKinds: Map<string, string> = new Map();

  /** Map of variable name (upper case) → declared type, for current scope. */
  protected currentScopeVarTypeRefs: Map<string, TypeReference> = new Map();

  /** Parent class name of current FB (for SUPER resolution) */
  private currentFBExtends: string | undefined;

  /** Map of UPPER(typeName).UPPER(methodName) → declared method name for case normalization */
  protected methodNameMap: Map<string, string> = new Map();

  /** Map of UPPER(typeName).UPPER(propName) → declared property name for property access codegen */
  protected propertyNameMap: Map<string, string> = new Map();

  /** Current FB name (set during generateFBImplementation for property resolution) */
  private currentFBName: string | undefined;

  /** Mapping of VAR_INST names (upper case) to mangled class member names */
  private varInstMangledNames: Map<string, string> = new Map();

  /** Mapping of member names (upper case) that collide with their type name
   *  or a method name to mangled names (e.g., SENSOR → SENSOR_) */
  private memberMangledNames: Map<string, string> = new Map();

  /** Method names the current FB's members must not take (UPPER case), see methodNamesByBlock */
  private currentFBMethodNames: ReadonlySet<string> = new Set();

  /** UPPER(fbName) → method names its members must not take (methodNamesByBlock), for external field access */
  protected fbMemberMethodNames: Map<string, Set<string>> = new Map();

  /** Function blocks of the unit, then of the libraries; set by initMemberNaming. */
  protected fbLookup: FunctionBlockLookup = () => undefined;

  /** Current FB's var blocks, kept so method scopes can see FB member types */
  private currentFBVarBlocks: CompilationUnit["programs"][0]["varBlocks"] = [];

  /** Topologically sorted function blocks (computed once in generate(), used by header + impl) */
  private sortedFBs: CompilationUnit["functionBlocks"] = [];

  /** Per-archive reachable-chunk emission state.
   *
   *  Built by `addLibraryChunks` — one entry per library the consumer
   *  pulled at least one chunk from. The emission loop iterates this
   *  in insertion order (= the order index.ts hands archives over,
   *  which is library load order). For each library, only chunks
   *  whose name appears in `reachable` are emitted; the array order
   *  matches the library's `chunks[]` declaration order so symbol
   *  layout in the user's `generated.hpp` is stable across builds. */
  private libraryEmissions: Array<{
    archive: StlibArchive;
    reachable: Set<string>;
  }> = [];

  /** Call parameters of each linked library block (inputs, outputs, in-outs) and the block it extends, by upper-case name. */
  private libraryFBCallParams: Map<
    string,
    { params: CallParam[]; extends?: string }
  > = new Map();

  /** Map of UPPER(fbTypeName) → set of VAR_IN_OUT parameter names (UPPER case).
   *  FB inout params are stored as by-value members with copy-in at the call
   *  site; this set drives the matching copy-back after the call so a callee's
   *  mutations propagate to the caller's variable (true inout semantics).
   *  ARRAY[*] params are left out: their ArrayView member aliases the caller's array. */
  private fbInoutParams: Map<string, Set<string>> = new Map();

  // IEC_TYPE_BITS and IEC_TYPE_CAT removed — use getTypeBits()/getTypeCategory() from type-utils.ts

  constructor(
    private readonly _symbolTables?: SymbolTables,
    options: Partial<CodeGenOptions> = {},
  ) {
    this.options = { ...defaultCodeGenOptions, ...options };
    this.stdRegistry = new StdFunctionRegistry();
  }

  /** TypeCodeGenerator instance for type mapping */
  private typeCodeGen = new TypeCodeGenerator();

  /** Whether instance paths and `instance_paths` globals compile to host calls. */
  private get externalInstancePaths(): boolean {
    return this.options.externalInstancePaths === true;
  }

  /** Upper-case names of the programs the host owns under external instance paths, which are not emitted. */
  private hostPrograms = new Set<string>();

  /** Upper-case names of the configurations the host owns under external instance paths, which are not emitted. */
  private hostConfigurations = new Set<string>();

  /** A PROGRAM, CONFIGURATION or top-level VAR_GLOBAL block the host owns. */
  private isHostOwned(node: ASTNode): boolean {
    return isHostOwned(node, this.sharedGlobalOptions().instancePaths ?? {});
  }

  /** The options {@link sharedGlobalBlocks} decides this unit's shared globals with. */
  private sharedGlobalOptions(): SharedGlobalOptions {
    return {
      plainTopLevelGlobals: this.options.plainTopLevelGlobals === true,
      instancePaths: {
        external: this.externalInstancePaths,
        ...(this.options.externalSources !== undefined
          ? { externalSources: this.options.externalSources }
          : {}),
      },
    };
  }

  /** The unit has an instance path (`external`: or a global) compiled through an `InstancePathRef`. */
  private usesInstancePaths = { external: false, configuration: false };

  /** Get symbol tables (for future use in Phase 3+) */
  get symbolTables(): SymbolTables {
    if (!this._symbolTables) {
      throw new Error("SymbolTables not available (test codegen mode)");
    }
    return this._symbolTables;
  }

  /**
   * Map a variable type name to its C++ type string.
   * Handles VLA synthetic names (__VLA_1D_INT → ArrayView1D<INT_t>)
   * and regular types (INT → IEC_INT).
   */
  protected mapVarTypeToCpp(
    typeName: string,
    maxLength?: number | string,
  ): string {
    // Handle VLA synthetic names: __VLA_{ndims}D_{elementType}
    // Use IECVar-wrapped types to match concrete Array1D<IEC_T, ...> elements
    const vlaMatch = VLA_TYPE_NAME.exec(typeName);
    if (vlaMatch) {
      const ndims = vlaMatch[1];
      const elemType = this.mapVarTypeToCpp(vlaMatch[2]!);
      return `ArrayView${ndims}D<${elemType}>`;
    }
    // Handle parameterized STRING(n) / WSTRING(n) / STRING(CONSTANT_NAME)
    if (maxLength !== undefined) {
      const upper = typeName.toUpperCase();
      if (upper === "STRING") {
        return `IECStringVar<${maxLength}>`;
      }
      if (upper === "WSTRING") {
        return `IECWStringVar<${maxLength}>`;
      }
    }
    // User-defined types fall into two camps:
    //   1. FBs / interfaces / structs / arrays — fields already wrap leaves
    //      in IECVar internally, so the bare class name is used directly.
    //   2. Enums (`enum class`) — the raw C++ enum has no value_/forced_/
    //      forced_value_ layout, so the debugger's `read_impl<int16_t>`
    //      cast walks past the 2-byte enum into adjacent memory and
    //      returns garbage when nearby variables are forced. Use the
    //      `IEC_<name>` wrapper (= `IEC_ENUM<name>`) so enum-typed fields
    //      have proper IECVar shape with forcing support.
    if (this.isUserDefinedType(typeName)) {
      // Programs use Program_NAME class naming convention
      if (this.knownProgramTypes.has(typeName.toUpperCase())) {
        return `Program_${typeName}`;
      }
      if (this.enumTypeMembers.has(typeName.toUpperCase())) {
        return `IEC_${typeName}`;
      }
      return typeName;
    }
    // Elementary types: use the canonical IECVar alias map so names whose
    // wrapper isn't simply `IEC_<NAME>` (e.g. __XWORD → IEC_XWORD) resolve
    // correctly; all standard types map to `IEC_<NAME>` as before.
    return IEC_TO_CPP_VAR_TYPE[typeName.toUpperCase()] ?? `IEC_${typeName}`;
  }

  /**
   * Map a TypeReference to its C++ type string, including parameterized length
   * and pointer/reference qualifiers.
   */
  /**
   * Build a TypeReference shape suitable for emitting a parameter type.
   *
   * Preserves array/pointer metadata (so inline ARRAY parameters become
   * `Array1D<T, L, U>&` and pointer params become `IEC_Ptr<T>&`) but
   * strips STRING/WSTRING maxLength so any size string converts to a
   * by-value parameter. `keepStringLength`: keep it (the declared length of a
   * VAR_IN_OUT or VAR_OUTPUT, see `stringParamBinding`).
   */
  protected toParamTypeRef<T extends TypeShape>(
    typeRef: T,
    keepStringLength = false,
  ): TypeShape {
    const upper = typeRef.name.toUpperCase();
    const isString = upper === "STRING" || upper === "WSTRING";
    return {
      name: typeRef.name,
      ...((keepStringLength || !isString) && typeRef.maxLength !== undefined
        ? { maxLength: typeRef.maxLength }
        : {}),
      ...(typeRef.arrayDimensions !== undefined
        ? { arrayDimensions: typeRef.arrayDimensions }
        : {}),
      ...(typeRef.elementTypeName !== undefined
        ? { elementTypeName: typeRef.elementTypeName }
        : {}),
      ...(typeRef.elementMaxLength !== undefined
        ? { elementMaxLength: typeRef.elementMaxLength }
        : {}),
      ...(typeRef.elementReferenceChain !== undefined
        ? { elementReferenceChain: typeRef.elementReferenceChain }
        : {}),
      ...(typeRef.referenceKind !== undefined
        ? { referenceKind: typeRef.referenceKind }
        : {}),
      ...(typeRef.referenceChain !== undefined
        ? { referenceChain: typeRef.referenceChain }
        : {}),
    };
  }

  /** C++ value type of a VAR_EXTERNAL's GlobalVar: mapped as the global's own declaration, STRING length kept. */
  private externalCppType(
    ext: Omit<TypeShape, "name"> & { typeName: string },
  ): string {
    return this.mapTypeRefToCpp(this.projectVarToTypeRef(ext));
  }

  /**
   * Convert a project-model record (ProjectVarDeclaration /
   * VarExternalDeclaration) into a TypeReference shape suitable for
   * `mapTypeRefToCpp` / `toParamTypeRef`. Project-model records keep the
   * type name in `.typeName` and reserve `.name` for the variable name;
   * this helper rewires the fields so the shape matches what the
   * type-resolution helpers expect.
   */
  private projectVarToTypeRef(
    spec: Omit<TypeShape, "name"> & { typeName: string },
  ): TypeShape {
    return {
      name: spec.typeName,
      ...(spec.maxLength !== undefined ? { maxLength: spec.maxLength } : {}),
      ...(spec.arrayDimensions !== undefined
        ? { arrayDimensions: spec.arrayDimensions }
        : {}),
      ...(spec.elementTypeName !== undefined
        ? { elementTypeName: spec.elementTypeName }
        : {}),
      ...(spec.elementMaxLength !== undefined
        ? { elementMaxLength: spec.elementMaxLength }
        : {}),
      ...(spec.elementReferenceChain !== undefined
        ? { elementReferenceChain: spec.elementReferenceChain }
        : {}),
      ...(spec.referenceKind !== undefined
        ? { referenceKind: spec.referenceKind }
        : {}),
      ...(spec.referenceChain !== undefined
        ? { referenceChain: spec.referenceChain }
        : {}),
    };
  }

  /**
   * The type a pointer or reference wraps: the raw struct / FB / program name
   * for a user type, the raw value type (`INT_t`) for an elementary one. The
   * wrappers hold an IECVar<T> themselves.
   */
  private rawReferencedType(name: string): string {
    if (this.isUserDefinedType(name)) {
      return this.knownProgramTypes.has(name.toUpperCase())
        ? `Program_${name}`
        : name;
    }
    return this.typeCodeGen.mapTypeToCpp(name);
  }

  /** C++ type of one element of an inline array. */
  private arrayElementCpp(
    elementTypeName: string,
    referenceChain: TypeShape["elementReferenceChain"],
    maxLength?: number | string,
  ): string {
    if (referenceChain) {
      return wrapReferenceChain(
        referenceChain,
        this.rawReferencedType(elementTypeName),
      );
    }
    if (this.isInterfaceType(elementTypeName)) {
      return `IEC_INTERFACE<${elementTypeName}>`;
    }
    if (maxLength !== undefined) {
      const upper = elementTypeName.toUpperCase();
      if (upper === "STRING") return `IECStringVar<${maxLength}>`;
      if (upper === "WSTRING") return `IECWStringVar<${maxLength}>`;
    }
    if (this.isUserDefinedType(elementTypeName)) return elementTypeName;
    return this.mapVarTypeToCpp(elementTypeName);
  }

  protected mapTypeRefToCpp(typeRef: TypeShape): string {
    let baseType: string;

    // Handle inline array types with dimension info
    // Array1D stores T directly — use IECVar-wrapped types for elementary elements
    // and bare names for composites (whose fields already contain IECVar leaves)
    if (typeRef.arrayDimensions && typeRef.elementTypeName) {
      baseType = formatArrayType(
        this.arrayElementCpp(
          typeRef.elementTypeName,
          typeRef.elementReferenceChain,
          typeRef.elementMaxLength,
        ),
        typeRef.arrayDimensions,
      );
    } else if (
      typeRef.elementReferenceChain &&
      VLA_TYPE_NAME.test(typeRef.name)
    ) {
      // ARRAY[*] OF POINTER TO / REF_TO: a view over the same wrappers.
      const [, ndims, elem] = VLA_TYPE_NAME.exec(typeRef.name)!;
      const elemCpp = wrapReferenceChain(
        typeRef.elementReferenceChain,
        this.rawReferencedType(elem!),
      );
      baseType = `ArrayView${ndims}D<${elemCpp}>`;
    } else if (
      (typeRef.referenceKind === undefined ||
        typeRef.referenceKind === "none") &&
      this.isInterfaceType(typeRef.name)
    ) {
      return `IEC_INTERFACE<${typeRef.name}>`;
    } else {
      baseType = this.mapVarTypeToCpp(
        typeRef.name,
        typeof typeRef.maxLength === "number" ? typeRef.maxLength : undefined,
      );
    }

    if (
      typeRef.referenceKind === "pointer_to" ||
      typeRef.referenceKind === "ref_to" ||
      typeRef.referenceKind === "reference_to"
    ) {
      // Pointer (IEC_Ptr<T>) and reference (IEC_REF_TO<T> / IEC_REFERENCE_TO<T>)
      // wrappers all take the raw element type (not IECVar-wrapped); they wrap
      // an IECVar<T> internally.
      // Array pointer/reference: baseType is already raw (Array1D<...>)
      const elemType =
        typeRef.arrayDimensions && typeRef.elementTypeName
          ? baseType
          : this.rawReferencedType(typeRef.name);
      // Nested levels (`POINTER TO REF_TO INT`) wrap innermost first.
      return wrapReferenceChain(
        typeRef.referenceChain ?? [typeRef.referenceKind],
        elemType,
      );
    }
    // For STRING(CONSTANT_NAME), emit template with the constant name
    if (typeof typeRef.maxLength === "string") {
      const upper = typeRef.name.toUpperCase();
      if (upper === "STRING") {
        return `IECStringVar<${typeRef.maxLength}>`;
      }
      if (upper === "WSTRING") {
        return `IECWStringVar<${typeRef.maxLength}>`;
      }
    }
    return baseType;
  }

  /**
   * Set the project model for enhanced code generation.
   */
  setProjectModel(model: ProjectModel): void {
    this.projectModel = model;
  }

  /**
   * Register FB type names from libraries so codegen can distinguish
   * FB invocations from regular function calls. Private — use registerLibraryArchives().
   */
  private registerLibraryFBTypes(
    fbs: Array<{
      name: string;
      callParams: CallParam[];
      extends?: string;
      inoutNames: string[];
      fields: Array<LibraryField>;
    }>,
  ): void {
    for (const fb of fbs) {
      const fbUpper = fb.name.toUpperCase();
      this.knownFBTypes.add(fbUpper);
      this.libraryFBCallParams.set(fbUpper, {
        params: fb.callParams,
        ...(fb.extends !== undefined ? { extends: fb.extends } : {}),
      });
      if (fb.inoutNames.length > 0) {
        this.fbInoutParams.set(
          fbUpper,
          new Set(fb.inoutNames.map((n) => n.toUpperCase())),
        );
      }
      for (const f of fb.fields) {
        this.libraryFBFieldTypes.set(
          `${fbUpper}.${f.name.toUpperCase()}`,
          f.type,
        );
        // Store array metadata for inline array type reconstruction
        if (f.arrayDimensions || f.elementTypeName || f.referenceKind) {
          const ref: LibraryFieldShape = {};
          if (f.arrayDimensions) ref.arrayDimensions = f.arrayDimensions;
          if (f.elementTypeName) ref.elementTypeName = f.elementTypeName;
          if (f.elementMaxLength !== undefined)
            ref.elementMaxLength = f.elementMaxLength;
          if (f.referenceKind) ref.referenceKind = f.referenceKind;
          this.libraryFBFieldTypeRefs.set(
            `${fbUpper}.${f.name.toUpperCase()}`,
            ref,
          );
        }
      }
    }
  }

  /**
   * Register type info from library manifests (enum types for :: emission,
   * struct types for known-type detection). Private — use registerLibraryArchives().
   *
   * An ARRAY[*] in-out member of a library block is a view of the caller's array, so it has no copy-back.
   */
  private registerLibraryTypes(types: readonly LibraryTypeEntry[]): void {
    for (const t of types) {
      const nameUpper = t.name.toUpperCase();
      if (t.kind === "enum") {
        const members = (t.members ?? []).map((m) => m.name);
        if (!this.enumTypeMembers.has(nameUpper)) {
          this.enumTypeMembers.set(
            nameUpper,
            new Set(members.map((m) => m.toUpperCase())),
          );
        }
      }
      this.knownStructTypes.add(nameUpper);
    }
  }

  /**
   * Register all type and FB metadata from library archives.
   * Single entry point used by both compile() and generateTestMain().
   */
  registerLibraryArchives(archives: StlibArchive[]): void {
    for (const archive of archives) {
      this.registerLibraryFBTypes(
        archive.manifest.functionBlocks.map((fb) => {
          const mapVar = (v: LibraryField): LibraryField => {
            const entry: LibraryField = { name: v.name, type: v.type };
            if (v.arrayDimensions) entry.arrayDimensions = v.arrayDimensions;
            if (v.elementTypeName) entry.elementTypeName = v.elementTypeName;
            if (v.elementMaxLength !== undefined)
              entry.elementMaxLength = v.elementMaxLength;
            if (v.referenceKind) entry.referenceKind = v.referenceKind;
            return entry;
          };
          const param =
            (direction: CallParamDirection) =>
            (v: LibraryField): CallParam => ({
              name: v.name.toUpperCase(),
              direction,
              required: false,
            });
          return {
            name: fb.name,
            callParams: [
              ...fb.inputs.map(param("input")),
              ...fb.outputs.map(param("output")),
              ...fb.inouts.map(param("inout")),
            ],
            ...(fb.extends !== undefined ? { extends: fb.extends } : {}),
            inoutNames: fb.inouts
              .filter((i) => !VLA_TYPE_NAME.test(i.type))
              .map((i) => i.name),
            fields: [
              ...fb.inputs.map(mapVar),
              ...fb.outputs.map(mapVar),
              ...fb.inouts.map(mapVar),
            ],
          };
        }),
      );
      if (archive.manifest.types) {
        this.registerLibraryTypes(archive.manifest.types);
      }
      if (!archive.manifest.isBuiltin) {
        for (const fn of archive.manifest.functions) {
          const generic = fn.parameters.some((p) =>
            p.type.toUpperCase().startsWith("ANY"),
          );
          if (fn.variadic !== undefined || generic) continue;
          const key = fn.name.toUpperCase();
          if (!this.libraryFunctionBlocks.has(key)) {
            this.libraryFunctionBlocks.set(key, libraryFunctionVarBlocks(fn));
          }
        }
      }
    }
  }

  /**
   * Emits the GVL globals that hold function block instances (`fbInstances`), or all the others. An instance needs its
   * class defined, library classes included, so it goes after them; the others go before the classes, whose
   * constructors bind VAR_EXTERNAL pointers to them. With external instance paths only the CONSTANT host-owned blocks
   * are emitted; the others live in the host.
   */
  private emitGvlGlobals(ast: CompilationUnit, fbInstances: boolean): void {
    const holdsInstance = (decl: VarDeclaration): boolean =>
      this.isFBType(decl.type.name) ||
      (decl.type.elementTypeName !== undefined &&
        this.isFBType(decl.type.elementTypeName));
    const blocks = ast.globalVarBlocks
      .filter((block) => block.isConstant || !this.isHostOwned(block))
      .map((block) => ({
        block,
        decls: block.declarations.filter(
          (decl) =>
            holdsInstance(decl) === fbInstances &&
            !decl.names.some((n) =>
              this.sharedUnitGlobals.has(n.toUpperCase()),
            ),
        ),
      }))
      .filter((b) => b.decls.length > 0);
    if (blocks.length === 0) return;
    this.emitHeader("// Global variables");
    for (const { block, decls } of blocks) {
      const constQualifier = block.isConstant ? "const " : "";
      for (const decl of decls) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        for (const name of decl.names) {
          this.emitHeaderChunkMarker("begin", "inlineGlobal", name);
          if (decl.initialValue) {
            const initExpr = this.generateInitializer(
              decl.initialValue,
              cppType,
              decl.type.name,
            );
            this.emitHeader(
              `${constQualifier}inline ${cppType} ${name} = ${initExpr};`,
            );
          } else {
            this.emitHeader(`inline ${cppType} ${name}{};`);
          }
          this.emitHeaderChunkMarker("end", "inlineGlobal", name);
        }
      }
    }
    this.emitHeader("");
  }

  /** Parameter blocks of a function the unit declares, else of a linked library's function with a concrete signature. */
  private functionVarBlocks(
    nameUpper: string,
  ): readonly VarBlock[] | undefined {
    const own = this.ast?.functions.find(
      (f) => f.name.toUpperCase() === nameUpper,
    );
    return own?.varBlocks ?? this.libraryFunctionBlocks.get(nameUpper);
  }

  /**
   * Hand the codegen a library archive and the set of chunk names
   * the consumer determined to be reachable from the user's AST.
   * Only those chunks are emitted into the final header/cpp.
   *
   * Single per-call entry point: nothing else mutates
   * `libraryEmissions`. The caller (index.ts) computes the reachable
   * set via function-level tree-shake before invoking this method.
   */
  addLibraryChunks(archive: StlibArchive, reachable: Set<string>): void {
    this.libraryEmissions.push({ archive, reachable });
  }

  /**
   * Emit a chunk-boundary marker in the active header stream. No-op
   * when `emitChunkMarkers` is off. See `CodeGenOptions.emitChunkMarkers`
   * — the markers exist so the library compiler can slice emitted code
   * into per-symbol chunks for function-level tree-shaking.
   */
  protected emitHeaderChunkMarker(
    boundary: "begin" | "end",
    kind: "function" | "functionBlock" | "type" | "inlineGlobal",
    name: string,
  ): void {
    if (!this.options.emitChunkMarkers) return;
    this.emitHeader(`//@chunk:${boundary}:${kind}:${name}`);
  }

  /** Emit a chunk-boundary marker in the active cpp stream. */
  protected emitCppChunkMarker(
    boundary: "begin" | "end",
    kind: "function" | "functionBlock" | "type" | "inlineGlobal",
    name: string,
  ): void {
    if (!this.options.emitChunkMarkers) return;
    this.emit(`//@chunk:${boundary}:${kind}:${name}`);
  }

  /**
   * Switch the active emit bucket. Creates a new bucket if the file
   * name hasn't been seen before; otherwise resumes appending to the
   * existing one. Caller is responsible for emitting the per-TU
   * preamble (license, #include, namespace open) on the first switch
   * to a file via `startTranslationUnit`.
   *
   * `currentLine` keeps its global value across switches — lineMap
   * entries reference positions in the legacy concatenated `cppCode`,
   * which is what the REPL line-mapping display and gdb debug info
   * (via #line directives) consume. Splitting only affects which
   * physical .cpp file a line lands in; the logical numbering for
   * the source-map is end-to-end across all files.
   */
  private setOutputFile(name: string): void {
    let bucket = this.outputFiles.get(name);
    if (!bucket) {
      bucket = [];
      this.outputFiles.set(name, bucket);
    }
    this.output = bucket;
  }

  /**
   * Begin a new translation unit. Emits the standard preamble (banner,
   * #include for the shared header, opening namespace) into the file's
   * bucket. Pair with `endTranslationUnit` after emitting POU bodies.
   */
  private startTranslationUnit(name: string, pouUnit = false): void {
    this.setOutputFile(name);
    const ns = this.projectModel
      ? getProjectNamespace(this.projectModel)
      : "strucpp";
    this.emit(
      "// Generated by STruC++ - IEC 61131-3 Structured Text to C++ Compiler",
    );
    this.emit("// Do not edit this file manually.");
    this.emit("");
    if (pouUnit) this.emit(`#define ${EXTERN_GLOBALS_MACRO}`);
    this.emit(`#include "${this.options.headerFileName}"`);
    for (const extra of this.options.pouIncludes) {
      this.emit(`#include "${extra}"`);
    }
    this.emit("");
    this.emit(`namespace ${ns} {`);
    this.emit("");
  }

  /**
   * Close the namespace on the currently-active translation unit.
   * Mirrors `startTranslationUnit`.
   */
  private endTranslationUnit(): void {
    const ns = this.projectModel
      ? getProjectNamespace(this.projectModel)
      : "strucpp";
    this.emit(`}  // namespace ${ns}`);
  }

  /**
   * Build a deterministic .cpp file name for a POU. Names already
   * conform to C identifier rules (the parser enforces it), so we
   * just lowercase + prefix; per-POU uniqueness is the caller's
   * concern (multiple POUs with the same name would already be a
   * semantic error caught earlier).
   */
  private pouFileName(pouName: string): string {
    return `pou_${pouName}.cpp`;
  }

  /**
   * Records the unit's POUs, types, members and shared globals before any code is emitted. The test runner
   * generator calls it too, so a TEST body is generated with the same knowledge as a POU body.
   */
  protected prepareUnit(ast: CompilationUnit): void {
    this.ast = ast; // Store AST for looking up program bodies
    this.sharedUnitGlobals = this.collectSharedUnitGlobals(ast);
    this.sharedConfigurationGlobals = new Map();

    // Build set of known FB types from AST (library FB types already registered
    // via registerLibraryFBTypes() before generate() is called)
    for (const fb of ast.functionBlocks) {
      this.knownFBTypes.add(fb.name.toUpperCase());
      const inoutNames: string[] = [];
      for (const block of fb.varBlocks) {
        if (block.blockType === "VAR_IN_OUT") {
          for (const decl of block.declarations) {
            if (VLA_TYPE_NAME.test(decl.type.name)) continue;
            for (const name of decl.names) {
              inoutNames.push(name.toUpperCase());
            }
          }
        }
      }
      if (inoutNames.length > 0) {
        this.fbInoutParams.set(fb.name.toUpperCase(), new Set(inoutNames));
      }
    }

    const interfacesByName = new Map(
      ast.interfaces.map((i) => [i.name.toUpperCase(), i]),
    );
    for (const iface of ast.interfaces) {
      const pending = [iface.name.toUpperCase()];
      const seen = new Set<string>();
      for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
        const current = interfacesByName.get(name);
        if (!current || seen.has(name)) continue;
        seen.add(name);
        for (const prop of current.properties) {
          const key = `${iface.name.toUpperCase()}.${prop.name.toUpperCase()}`;
          if (!this.propertyNameMap.has(key))
            this.propertyNameMap.set(key, prop.name);
        }
        pending.push(...(current.extends ?? []).map((e) => e.toUpperCase()));
      }
    }
    for (const iface of ast.interfaces) {
      this.knownInterfaceTypes.add(iface.name.toUpperCase());
      for (const method of iface.methods) {
        this.methodNameMap.set(
          `${iface.name.toUpperCase()}.${method.name.toUpperCase()}`,
          method.name,
        );
      }
    }

    for (const fb of ast.functionBlocks) {
      for (const method of fb.methods) {
        this.methodNameMap.set(
          `${fb.name.toUpperCase()}.${method.name.toUpperCase()}`,
          method.name,
        );
      }
      for (const prop of fb.properties) {
        this.propertyNameMap.set(
          `${fb.name.toUpperCase()}.${prop.name.toUpperCase()}`,
          prop.name,
        );
      }
    }
    this.initMemberNaming(ast);

    // Build set of known struct/UDT types and enum member maps
    const enumDescriptors: Array<{ name: string; members: string[] }> = [];
    for (const td of ast.types) {
      this.knownStructTypes.add(td.name.toUpperCase());
      if (td.definition.kind === "EnumDefinition") {
        const memberNames = td.definition.members.map((m) => m.name);
        const members = new Set(memberNames.map((m) => m.toUpperCase()));
        this.enumTypeMembers.set(td.name.toUpperCase(), members);
        if (td.inline?.owner === undefined && !isQualifiedOnly(td.attributes)) {
          enumDescriptors.push({ name: td.name, members: memberNames });
        }
      }
    }
    this.enumMemberToType = buildEnumMemberMap(enumDescriptors);

    // Register program names as types (CODESYS allows instantiating PROGRAMs like FBs)
    for (const prog of ast.programs) {
      this.knownProgramTypes.add(prog.name.toUpperCase());
    }

    // Topologically sort FBs once (used in both header and implementation)
    this.sortedFBs = this.topologicalSortFBs(ast.functionBlocks);

    this.hostPrograms = new Set(
      ast.programs
        .filter((p) => this.isHostOwned(p))
        .map((p) => p.name.toUpperCase()),
    );
    this.hostConfigurations = new Set(
      ast.configurations
        .filter((c) => !isSharedConfiguration(c, this.sharedGlobalOptions()))
        .map((c) => c.name.toUpperCase()),
    );
    this.sharedConfigurationGlobals = this.collectConfigurationGlobals();
    this.usesInstancePaths = { external: false, configuration: false };
    walkAST(ast, (node) => {
      if (node.kind !== "VariableExpression") return;
      const ref = (node as VariableExpression).instancePath;
      if (ref === undefined) return;
      if (ref.id >= 0) this.usesInstancePaths.external = true;
      else if (ref.kind === "instance")
        this.usesInstancePaths.configuration = true;
    });
  }

  /**
   * Generate C++ code from a compilation unit.
   *
   * An ARRAY[*] in-out member is an ArrayView bound to the caller's array by the copy-in, so it has no copy-back.
   */
  generate(ast: CompilationUnit): CodeGenResult {
    this.outputFiles = new Map();
    this.output = [];
    this.headerOutput = [];
    this.libraryHeader = undefined;
    this.lineMap = new Map();
    this.headerLineMap = new Map();
    this.currentLine = 1;
    this.currentHeaderLine = 1;
    this.locatedVars = [];
    this.codegenWarnings = [];
    this.tempVarCounter = 0;
    this.prepareUnit(ast);

    // Generate header
    this.generateHeader(ast);

    // Generate implementation
    this.generateImplementation(ast);

    const eol = this.options.lineEnding;
    const cppFiles = Array.from(this.outputFiles.entries()).map(
      ([name, lines]) => ({ name, content: lines.join(eol) }),
    );
    this.pruneStdlibUndefs(cppFiles);
    return {
      cppFiles,
      // Legacy concatenation — preserves the historical single-blob
      // shape for callers (CLI single-file output, library compiler,
      // REPL preview, tests) that don't care about per-TU split. The
      // public compile() wrapper exposes this verbatim.
      cppCode: cppFiles.map((f) => f.content).join(eol),
      headerCode: this.headerOutput.join(eol),
      ...(this.libraryHeader !== undefined
        ? { libraryHeader: this.libraryHeader }
        : {}),
      lineMap: this.lineMap,
      headerLineMap: this.headerLineMap,
      warnings: this.codegenWarnings,
    };
  }

  /**
   * The global constants as `constexpr` definitions before the namespace, so they work as template parameters.
   * Guarded by a macro keyed on their names and values: two units built with the same constants (a PLC program and
   * an HMI unit) can be included in one translation unit, while different values still conflict.
   */
  private globalConstantLines(): string[] {
    const entries = Object.entries(this.options.globalConstants);
    if (entries.length === 0) return [];
    let hash = 0x811c9dc5;
    for (const ch of entries.map(([n, v]) => `${n}=${v};`).join("")) {
      hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    }
    const guard = `STRUCPP_GLOBAL_CONSTANTS_${hash.toString(16).toUpperCase()}`;
    return [
      "",
      "// Global constants",
      `#ifndef ${guard}`,
      `#define ${guard}`,
      ...entries.map(([name, value]) => `constexpr size_t ${name} = ${value};`),
      "#endif",
    ];
  }

  /** Reachable chunks of each linked library that have a `header` or a `cpp` slice, in emission order. */
  private reachableLibraryChunks(
    part: "header" | "cpp",
  ): Array<{ archive: StlibArchive; chunks: LibraryChunk[] }> {
    const out: Array<{ archive: StlibArchive; chunks: LibraryChunk[] }> = [];
    for (const { archive, reachable } of this.libraryEmissions) {
      const chunks = (archive.chunks ?? []).filter(
        (c) => c[part].length > 0 && reachable.has(c.name),
      );
      if (chunks.length > 0) out.push({ archive, chunks });
    }
    return out;
  }

  private hasLibraryChunks(part: "header" | "cpp"): boolean {
    return this.reachableLibraryChunks(part).length > 0;
  }

  /** Name of the libraries header: the unit's header name with `_libraries` before the extension. */
  private libraryHeaderName(): string {
    const header = this.options.headerFileName;
    const dot = header.lastIndexOf(".");
    return dot > 0
      ? `${header.slice(0, dot)}_libraries${header.slice(dot)}`
      : `${header}_libraries`;
  }

  /**
   * Header side of the reachable library chunks: per library, forward declarations of its function blocks (their
   * classes may refer to each other) and then each chunk's declarations, in the order the library emitted them.
   */
  private libraryHeaderChunkLines(): string[] {
    const lines: string[] = [];
    for (const { archive, chunks } of this.reachableLibraryChunks("header")) {
      lines.push(`// Library: ${archive.manifest.name}`);
      for (const chunk of chunks) {
        if (chunk.kind === "functionBlock") lines.push(`class ${chunk.name};`);
      }
      for (const chunk of chunks) lines.push(...chunk.header.split("\n"));
      lines.push("");
    }
    return lines;
  }

  /**
   * Generate the C++ header file. When instance paths reach program instances in the default mode, it ends with an
   * `extern` declaration of the configuration object the runtime defines (the one the debug table names).
   */
  /**
   * Blanks the `#undef` triple of every C stdlib macro no generated identifier uses, in the unit header and the
   * libraries header, keeping line numbers. A standard header included after them then still sees those macros.
   */
  private pruneStdlibUndefs(
    cppFiles: ReadonlyArray<{ content: string }>,
  ): void {
    const undefLines = new Set<number>();
    for (const start of this.stdlibUndefLines.values())
      for (let i = 0; i < 3; i++) undefLines.add(start + i);
    const eol = this.options.lineEnding;
    const libraryLines = this.libraryHeader?.content.split(eol) ?? [];
    const corpus = [
      ...this.headerOutput.filter((_, i) => !undefLines.has(i)),
      ...libraryLines.filter((_, i) => !undefLines.has(i)),
      ...cppFiles.map((f) => f.content),
    ].join("\n");
    for (const [macro, start] of this.stdlibUndefLines) {
      if (new RegExp(`\\b${macro}\\b`).test(corpus)) continue;
      for (let i = start; i < start + 3; i++) {
        this.headerOutput[i] = "";
        if (i < libraryLines.length) libraryLines[i] = "";
      }
    }
    if (this.libraryHeader)
      this.libraryHeader = {
        ...this.libraryHeader,
        content: libraryLines.join(eol),
      };
  }

  /** After the runtime includes, it undefines the C standard-library macros the generated code uses as identifiers (`TMP_MAX` in OSCAT's T_AVG24). Reachable library chunks come before the unit's declarations: per archive, forward declarations of its FB classes, then each chunk's header slice in chunk order. */
  private generateHeader(ast: CompilationUnit): void {
    // Determine the namespace for this project
    const ns = this.projectModel
      ? getProjectNamespace(this.projectModel)
      : "strucpp";

    this.emitHeader("#pragma once");
    this.emitHeader("");
    this.emitHeader(
      "// Generated by STruC++ - IEC 61131-3 Structured Text to C++ Compiler",
    );
    this.emitHeader("// Do not edit this file manually.");
    this.emitHeader("");
    this.emitHeader('#include "iec_types.hpp"');
    this.emitHeader('#include "iec_var.hpp"');
    this.emitHeader('#include "iec_global.hpp"');
    this.emitHeader('#include "iec_array.hpp"');
    this.emitHeader('#include "iec_located.hpp"');
    this.emitHeader('#include "iec_std_lib.hpp"');
    this.emitHeader('#include "iec_enum.hpp"');
    this.emitHeader('#include "iec_struct.hpp"');
    this.emitHeader('#include "iec_sfc.hpp"');
    this.emitHeader('#include "iec_memory.hpp"');
    this.emitHeader('#include "iec_pointer.hpp"');
    this.emitHeader('#include "iec_string.hpp"');
    this.emitHeader('#include "iec_wstring.hpp"');
    if (this.externalInstancePaths) {
      this.emitHeader('#include "iec_external.hpp"');
    }
    this.emitHeader("#include <cstddef>");

    this.stdlibUndefLines.clear();
    this.emitHeader("");
    this.emitHeader(
      "// Avoid clashes between ST identifiers and C stdlib macros",
    );
    for (const m of [
      "TMP_MAX",
      "EOF",
      "BUFSIZ",
      "FOPEN_MAX",
      "FILENAME_MAX",
      "RAND_MAX",
      "EXIT_SUCCESS",
      "EXIT_FAILURE",
    ]) {
      this.stdlibUndefLines.set(m, this.headerOutput.length);
      this.emitHeader(`#ifdef ${m}`);
      this.emitHeader(`#undef ${m}`);
      this.emitHeader(`#endif`);
    }

    // Include library headers
    if (this.options.libraryHeaders.length > 0) {
      this.emitHeader("");
      this.emitHeader("// Library headers");
      for (const header of this.options.libraryHeaders) {
        this.emitHeader(`#include "${header}"`);
      }
    }

    // Undefine macros that collide with IEC identifiers.
    //
    // `<math.h>` (transitively included via `<cmath>` in iec_std_lib.hpp)
    // defines `OVERFLOW` as a legacy SVID numeric-error constant on both
    // glibc/macOS and avr-libc. That collides with several OSCAT FB
    // struct fields named OVERFLOW, and the preprocessor expansion would
    // turn those into integer literals before the C++ parser sees them.
    // The architecturally-correct fixes — wrapping in a namespace,
    // renaming the IEC identifier — either don't help (macros expand
    // before scope resolution) or break IEC FB ABI. The `#undef` has
    // zero cost on platforms where the macro isn't defined.
    //
    // (`<avr/io.h>`'s `SP` macro used to need the same treatment, but
    // post the Arduino-glue split no TU that parses `generated.hpp`
    // also pulls in `<avr/io.h>`, so the SP undef was retired.)
    this.emitHeader("");
    this.emitHeader("#undef OVERFLOW");

    const constants = this.globalConstantLines();
    const separate =
      this.options.separateLibraryFiles === true &&
      this.hasLibraryChunks("header");
    if (!separate) {
      for (const line of constants) this.emitHeader(line);
    }

    this.emitHeader("");

    if (separate) {
      const name = this.libraryHeaderName();
      this.libraryHeader = {
        name,
        content: [
          ...this.headerOutput,
          ...constants,
          "",
          `namespace ${ns} {`,
          ...(ns !== "strucpp" ? ["using namespace strucpp;"] : []),
          "",
          ...this.libraryHeaderChunkLines(),
          `}  // namespace ${ns}`,
          "",
        ].join(this.options.lineEnding),
      };
      this.emitHeader(`#include "${name}"`);
      this.emitHeader("");
    }

    // Open namespace
    this.emitHeader(`namespace ${ns} {`);
    this.emitHeader("");

    // If using a custom namespace, import strucpp types
    if (ns !== "strucpp") {
      this.emitHeader("using namespace strucpp;  // Runtime types");
      this.emitHeader("");
    }

    if (this.options.separateLibraryFiles !== true) {
      for (const line of this.libraryHeaderChunkLines()) this.emitHeader(line);
    }

    // Forward-declare the POU classes before the user-defined types.
    //
    // A TYPE may name a function block — `AccumGrid : ARRAY[0..1,0..1] OF Accum`
    // emits `using ACCUMGRID = Array2D<ACCUM, …>`, and an alias to a class
    // template needs the argument to at least be declared. An incomplete type is
    // enough here because the alias doesn't instantiate anything; instantiation
    // happens where the alias is used as a member, by which point the full
    // definition has been emitted. Repeated below with the rest of the forward
    // declarations, which is harmless — redundant class declarations are legal.
    this.emitPouForwardDeclarations(ast);

    // Generate user-defined types (Phase 2.2)
    if (ast.types.length > 0) {
      const typeRegistry = new TypeRegistry();
      typeRegistry.registerTypes(ast.types);
      const typeCodeGen = new TypeCodeGenerator({
        indent: this.options.indent,
        lineEnding: this.options.lineEnding,
        emitChunkMarkers: this.options.emitChunkMarkers ?? false,
        // Struct fields must mangle by the same rule as everything else that
        // names them, and only codegen knows the FB / program type names.
        isUserDefinedType: (t) => this.isUserDefinedType(t),
        isInterfaceType: (t) => this.isInterfaceType(t),
      });
      const typeCode = typeCodeGen.generateFromRegistry(typeRegistry);
      for (const line of typeCode.split(this.options.lineEnding)) {
        this.emitHeader(line);
      }
    }

    this.emitGvlGlobals(ast, false);

    // Generate forward declarations
    this.emitPouForwardDeclarations(ast);

    // Generate interface declarations (before FBs since FBs may implement interfaces)
    for (const iface of ast.interfaces) {
      if (iface.library !== undefined) continue;
      this.emitHeaderChunkMarker("begin", "type", iface.name);
      this.generateInterfaceHeaderDeclaration(iface);
      this.emitHeaderChunkMarker("end", "type", iface.name);
    }

    // Configuration VAR_GLOBALs as file-scope singletons — emitted before the
    // FB/program classes so their bodies (and FB constructors that bind a
    // VAR_EXTERNAL pointer to a global) can name them.
    this.emitSharedGlobals(false);

    // Generate function block class declarations (topologically sorted by dependency)
    for (const fb of this.sortedFBs) {
      this.emitHeaderChunkMarker("begin", "functionBlock", fb.name);
      this.generateFBHeaderDeclaration(fb);
      this.emitHeaderChunkMarker("end", "functionBlock", fb.name);
    }

    this.emitGvlGlobals(ast, true);
    this.emitSharedGlobals(true);

    // Generate program class declarations
    if (this.projectModel) {
      // Use project model for enhanced generation with VAR_EXTERNAL support
      for (const prog of this.projectModel.programs.values()) {
        if (this.hostPrograms.has(prog.name.toUpperCase())) continue;
        this.emitHeaderChunkMarker(
          "begin",
          "functionBlock",
          `Program_${prog.name}`,
        );
        this.generateProgramHeaderFromModel(prog);
        this.emitHeaderChunkMarker(
          "end",
          "functionBlock",
          `Program_${prog.name}`,
        );
      }
    } else {
      // Fallback to AST-based generation
      for (const prog of ast.programs) {
        if (this.hostPrograms.has(prog.name.toUpperCase())) continue;
        this.emitHeaderChunkMarker(
          "begin",
          "functionBlock",
          `Program_${prog.name}`,
        );
        this.generateProgramHeaderDeclaration(prog);
        this.emitHeaderChunkMarker(
          "end",
          "functionBlock",
          `Program_${prog.name}`,
        );
      }
    }

    // Generate function declarations
    for (const func of ast.functions) {
      this.emitHeaderChunkMarker("begin", "function", func.name);
      this.generateFunctionHeaderDeclaration(func);
      this.emitHeaderChunkMarker("end", "function", func.name);
    }

    // Generate configuration class declarations
    if (this.projectModel) {
      for (const config of this.projectModel.configurations) {
        if (this.hostConfigurations.has(config.name.toUpperCase())) continue;
        this.generateConfigurationHeaderFromModel(config);
      }
    } else {
      for (const config of ast.configurations) {
        if (this.hostConfigurations.has(config.name.toUpperCase())) continue;
        this.generateConfigurationHeaderDeclaration(config);
      }
    }

    // Generate located variables descriptor array declaration
    this.generateLocatedVarsDeclaration();

    this.emitHeader(`}  // namespace ${ns}`);

    const config = this.projectModel?.configurations[0];
    if (
      this.usesInstancePaths.configuration &&
      !this.externalInstancePaths &&
      config !== undefined
    ) {
      this.emitHeader("");
      this.emitHeader(
        `extern ::${ns}::Configuration_${config.name} ${CONFIG_GLOBAL_NAME};`,
      );
    }
  }

  /**
   * Generate the C++ implementation files.
   *
   * Splits across multiple translation units so the runtime build can
   * run `make -j$(nproc)` and ccache can keep .o files for unchanged
   * POUs across rebuilds:
   *
   *   configuration.cpp     library preambles, located-vars definition,
   *                         configuration glue (must be exactly one TU
   *                         to avoid duplicate symbol errors at link).
   *   pou_<NAME>.cpp        one TU per program / FB / function.
   *
   * All files share `generated.hpp`, so editing a POU's *body* leaves
   * other TUs' preprocessed source unchanged → ccache reuses them.
   * Editing a declaration invalidates the header and forces a full
   * rebuild — same as any C++ project.
   */
  private generateImplementation(ast: CompilationUnit): void {
    // 1. Shared TU: library preambles, located-vars def, configurations.
    //    Anything that must have exactly one definition in the .so
    //    lives here (multiple-TU defs would link-fail with "multiple
    //    definition of …").
    this.startTranslationUnit("configuration.cpp");

    // Inject reachable library chunks (cpp side). Same per-archive
    // iteration order as the header side; only chunks whose `cpp`
    // slice is non-empty get emitted (types and inline globals are
    // header-only).
    if (this.options.separateLibraryFiles !== true) {
      for (const { archive, chunks } of this.reachableLibraryChunks("cpp")) {
        this.emit(`// Library: ${archive.manifest.name}`);
        for (const chunk of chunks) {
          for (const line of chunk.cpp.split("\n")) this.emit(line);
        }
        this.emit("");
      }
    }

    this.generateLocatedVarsDefinition();

    if (this.projectModel) {
      for (const config of this.projectModel.configurations) {
        if (this.hostConfigurations.has(config.name.toUpperCase())) continue;
        this.generateConfigurationImplementationFromModel(config);
      }
    } else {
      for (const config of ast.configurations) {
        if (this.hostConfigurations.has(config.name.toUpperCase())) continue;
        this.generateConfigurationImplementation(config);
      }
    }

    this.endTranslationUnit();

    if (
      this.options.separateLibraryFiles === true &&
      this.libraryHeader !== undefined
    ) {
      const ns = this.projectModel
        ? getProjectNamespace(this.projectModel)
        : "strucpp";
      const fileNames = new Set<string>();
      for (const { archive, chunks } of this.reachableLibraryChunks("cpp")) {
        const base = `lib_${archive.manifest.name.replace(/[^A-Za-z0-9_]/g, "_")}`;
        let fileName = `${base}.cpp`;
        for (let n = 2; fileNames.has(fileName); n++) {
          fileName = `${base}_${n}.cpp`;
        }
        fileNames.add(fileName);
        this.setOutputFile(fileName);
        this.emit(
          "// Generated by STruC++ - IEC 61131-3 Structured Text to C++ Compiler",
        );
        this.emit(`// Library: ${archive.manifest.name}`);
        this.emit(`#include "${this.libraryHeader.name}"`);
        this.emit("");
        this.emit(`namespace ${ns} {`);
        this.emit("");
        for (const chunk of chunks) {
          for (const line of chunk.cpp.split("\n")) this.emit(line);
        }
        this.emit("");
        this.emit(`}  // namespace ${ns}`);
      }
    }

    // 2. One TU per program.
    if (this.projectModel) {
      for (const prog of this.projectModel.programs.values()) {
        if (this.hostPrograms.has(prog.name.toUpperCase())) continue;
        this.startTranslationUnit(this.pouFileName(prog.name), true);
        this.emitCppChunkMarker(
          "begin",
          "functionBlock",
          `Program_${prog.name}`,
        );
        this.generateProgramImplementationFromModel(prog);
        this.emitCppChunkMarker("end", "functionBlock", `Program_${prog.name}`);
        this.endTranslationUnit();
      }
    } else {
      for (const prog of ast.programs) {
        if (this.hostPrograms.has(prog.name.toUpperCase())) continue;
        this.startTranslationUnit(this.pouFileName(prog.name), true);
        this.emitCppChunkMarker(
          "begin",
          "functionBlock",
          `Program_${prog.name}`,
        );
        this.generateProgramImplementation(prog);
        this.emitCppChunkMarker("end", "functionBlock", `Program_${prog.name}`);
        this.endTranslationUnit();
      }
    }

    // 3. One TU per function block. Topological order doesn't matter
    //    here (each impl just sees the shared header's full set of
    //    class declarations); ordering only mattered for the header.
    for (const fb of this.sortedFBs) {
      this.startTranslationUnit(this.pouFileName(fb.name), true);
      this.emitCppChunkMarker("begin", "functionBlock", fb.name);
      this.generateFBImplementation(fb);
      this.emitCppChunkMarker("end", "functionBlock", fb.name);
      this.endTranslationUnit();
    }

    // 4. One TU per function.
    for (const func of ast.functions) {
      this.startTranslationUnit(this.pouFileName(func.name), true);
      this.emitCppChunkMarker("begin", "function", func.name);
      this.generateFunctionImplementation(func);
      this.emitCppChunkMarker("end", "function", func.name);
      this.endTranslationUnit();
    }
  }

  /**
   * Collect a function block's VAR_EXTERNAL references to CONFIGURATION
   * VAR_GLOBALs. IEC 61131-3 lets an FB access globals this way; each becomes a
   * `GlobalVar<V>*` bound to the file-scope canonical.
   *
   * References to a **file-level** VAR_GLOBAL are excluded: that storage is a
   * plain file-scope object the FB body already reaches by name, so it needs no
   * pointer member — and adding one would shadow the global it references. Same
   * rule the project model applies to PROGRAMs (see `addVarExternal`).
   */
  private collectFBExternals(
    fb: CompilationUnit["functionBlocks"][0],
  ): Array<{ name: string; typeName: string; cppType: string }> {
    const fileScopeGlobals = this.fileScopeGlobalNames();
    const externals: Array<{
      name: string;
      typeName: string;
      cppType: string;
    }> = [];
    for (const block of fb.varBlocks) {
      if (block.blockType !== "VAR_EXTERNAL") continue;
      for (const decl of block.declarations) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        for (const name of decl.names) {
          if (fileScopeGlobals.has(name.toUpperCase())) continue;
          externals.push({ name, typeName: decl.type.name, cppType });
        }
      }
    }
    return externals;
  }

  /** Upper-case names of the compilation unit's file-level VAR_GLOBALs. */
  private fileScopeGlobalNames(): Set<string> {
    return new Set(this.fileScopeGlobalTypes().keys());
  }

  /** Type names of the compilation unit's file-level VAR_GLOBALs, by upper-case name. */
  private fileScopeGlobalTypes(): Map<string, string> {
    if (!this.fileScopeGlobalTypeCache) {
      this.fileScopeGlobalTypeCache = new Map(
        this.ast
          ? [...collectFileScopeGlobals(this.ast)].map(([name, decl]) => [
              name,
              decl.typeName,
            ])
          : [],
      );
    }
    return this.fileScopeGlobalTypeCache;
  }

  /**
   * Generate header declaration for a function block.
   */
  private generateFBHeaderDeclaration(
    fb: CompilationUnit["functionBlocks"][0],
  ): void {
    this.currentFBMethodNames =
      this.fbMemberMethodNames.get(fb.name.toUpperCase()) ?? new Set();

    // Build inheritance clause
    const bases: string[] = [];
    if (fb.extends) {
      bases.push(`public ${fb.extends}`);
    }
    if (fb.implements) {
      for (const iface of fb.implements) {
        bases.push(`public ${iface}`);
      }
    }
    const inheritance = bases.length > 0 ? ` : ${bases.join(", ")}` : "";
    const finalSpec = fb.isFinal ? " final" : "";

    this.emitHeaderLineDirective(fb.sourceSpan.startLine);
    const classLine = this.currentHeaderLine;
    this.emitHeader(`class ${fb.name}${finalSpec}${inheritance} {`);
    this.emitHeader("public:");
    this.recordHeaderLineMapping(fb.sourceSpan.startLine, classLine);

    // Member names in this FB — used to detect a member that shadows the type
    // of a sibling member (e.g. F_LAMP has both `ONTIME : UDINT` and
    // `RUNTIME : ONTIME`, where the FB type ONTIME also exists). C++ member
    // lookup would resolve the bare type name to the data member, so such a
    // member declaration needs an elaborated `class`/`struct` specifier.
    const fbMemberNames = new Set<string>();
    for (const block of fb.varBlocks) {
      for (const decl of block.declarations) {
        for (const n of decl.names) fbMemberNames.add(n.toUpperCase());
      }
    }

    // Generate member variables
    for (const block of fb.varBlocks) {
      // VAR_EXTERNAL is a reference to a configuration global, not a member of
      // the FB — emitted below as a GlobalVar<V>* pointing at the file-scope
      // canonical (mirrors the PROGRAM path). Handling it here as a plain member
      // would give the FB a private copy that never touches the shared global.
      if (block.blockType === "VAR_EXTERNAL") continue;

      const comment =
        block.blockType === "VAR_INPUT"
          ? "// Inputs"
          : block.blockType === "VAR_OUTPUT"
            ? "// Outputs"
            : block.blockType === "VAR_IN_OUT"
              ? "// In-Out"
              : "// Local variables";

      this.emitHeader(`    ${comment}`);
      for (const decl of block.declarations) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        const tag = this.elaboratedTagIfShadowed(decl.type.name, fbMemberNames);
        for (const name of decl.names) {
          const memberName = this.mangleMemberIfNeeded(name, decl.type.name);
          this.emitHeaderLineDirective(decl.sourceSpan.startLine);
          const memberLine = this.currentHeaderLine;
          this.emitHeader(`    ${tag}${cppType} ${memberName};`);
          this.recordHeaderLineMapping(decl.sourceSpan.startLine, memberLine);
        }
      }
    }

    // VAR_EXTERNAL members: a pointer to the file-scope canonical GlobalVar<V>
    // (same shape a PROGRAM uses). Bound in the constructor to &<ns>::<name>.
    const fbExternals = this.collectFBExternals(fb);
    if (fbExternals.length > 0) {
      this.emitHeader("    // External variables (pointers to shared globals)");
      for (const ext of fbExternals) {
        this.emitHeader(
          `    GlobalVar<${ext.cppType}>* ${ext.name} = nullptr;`,
        );
      }
    }

    // Generate VAR_INST mangled members from methods
    const varInstMembers = this.collectVarInstMembers(fb);
    if (varInstMembers.length > 0) {
      this.emitHeader("");
      this.emitHeader("    // Method instance variables (VAR_INST)");
      for (const m of varInstMembers) {
        this.emitHeader(`    ${m.cppType} ${m.mangledName};`);
      }
    }

    // IEC 61131-3 implicit ENO output. Mirrors EN at every call site, so
    // user code that does `IF inst.ENO THEN ...` after invoking the FB
    // resolves. Default is true so FBs invoked without an EN pin see ENO=1
    // (matches the standard: ENO defaults to TRUE when EN is omitted).
    // Only emitted on the leaf FB; if it extends another FB, the parent
    // already provides ENO.
    if (
      (fb.extends === undefined || fb.extends === "") &&
      !declaresVariable(fb.varBlocks, "ENO")
    ) {
      this.emitHeader("");
      this.emitHeader("    // Implicit IEC 61131-3 ENO pin (mirrors EN)");
      this.emitHeader("    IEC_BOOL ENO = true;");
    }

    this.emitHeader("");
    this.emitHeader("    // Constructor");
    this.emitHeader(`    ${fb.name}();`);
    this.emitHeader("");
    this.emitHeader("    // Execute function block");
    this.emitHeader("    void operator()();");

    // Generate method declarations (grouped by visibility)
    if (fb.methods.length > 0) {
      this.emitHeader("");
      this.generateMethodDeclarations(fb.methods);
    }

    // Generate property declarations
    if (fb.properties.length > 0) {
      this.emitHeader("");
      this.generatePropertyDeclarations(fb.properties);
    }

    // Virtual destructor (needed for classes with virtual methods)
    if (fb.methods.length > 0 || fb.properties.length > 0 || !fb.isFinal) {
      this.emitHeader("");
      this.emitHeader(`    virtual ~${fb.name}() = default;`);
    }

    // Test build: add mock infrastructure
    if (this.options.isTestBuild) {
      this.emitHeader("");
      this.emitHeader("    // Test mock infrastructure");
      this.emitHeader("    bool __mocked_ = false;");
      this.emitHeader("    struct { int call_count = 0; } __mock_state_;");
    }

    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Generate header declaration for a program.
   */
  private generateProgramHeaderDeclaration(
    prog: CompilationUnit["programs"][0],
  ): void {
    this.emitHeaderLineDirective(prog.sourceSpan.startLine);
    const classLine = this.currentHeaderLine;
    this.emitHeader(`class Program_${prog.name} : public ProgramBase {`);
    this.emitHeader("public:");
    this.recordHeaderLineMapping(prog.sourceSpan.startLine, classLine);

    // Generate member variables and collect located variables
    for (const block of prog.varBlocks) {
      for (const decl of block.declarations) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        for (const name of decl.names) {
          const memberName = this.mangleMemberIfNeeded(name, decl.type.name);
          this.emitHeaderLineDirective(decl.sourceSpan.startLine);
          const memberLine = this.currentHeaderLine;
          if (decl.address) {
            // Generate variable with optional address comment
            this.emitHeader(
              `    ${cppType} ${memberName};  // AT ${decl.address}`,
            );
            // Collect located variable info
            this.collectLocatedVar(name, decl, prog.name);
          } else {
            this.emitHeader(`    ${cppType} ${memberName};`);
          }
          this.recordHeaderLineMapping(decl.sourceSpan.startLine, memberLine);
        }
      }
    }

    this.emitHeader("");
    // Implicit IEC 61131-3 ENO pin. Mirrors EN at every call site, so
    // user code that does `IF prog.ENO THEN ...` after invoking the
    // program (or the test framework that wraps a program as a UUT and
    // invokes it like an FB) resolves. Default true matches the
    // standard's "ENO defaults to TRUE when EN is omitted".
    if (!declaresVariable(prog.varBlocks, "ENO")) {
      this.emitHeader("    // Implicit IEC 61131-3 ENO pin (mirrors EN)");
      this.emitHeader("    IEC_BOOL ENO = true;");
    }
    this.emitHeader("");
    this.emitHeader("    // Constructor");
    this.emitHeader(`    Program_${prog.name}();`);
    this.emitHeader("");
    this.emitHeader("    // Run program");
    this.emitHeader("    void run() override;");
    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Generate header declaration for a function.
   */
  private generateFunctionHeaderDeclaration(
    func: CompilationUnit["functions"][0],
  ): void {
    const params = this.generateFunctionParams(func);

    this.emitHeaderLineDirective(func.sourceSpan.startLine);
    const declLine = this.currentHeaderLine;
    this.emitHeader(
      `${this.mapTypeRefToCpp(func.returnType)} ${func.name}(${params.join(", ")});`,
    );
    this.recordHeaderLineMapping(func.sourceSpan.startLine, declLine);
  }

  /**
   * Generate function parameter list: VAR_INPUT, VAR_IN_OUT and VAR_OUTPUT in declaration order.
   * VAR_IN_OUT and VAR_OUTPUT parameters are passed by reference; STRING/WSTRING as a length-erased reference.
   * VLA types use ArrayView instead of IECVar reference.
   */
  protected generateFunctionParams(
    func: CompilationUnit["functions"][0],
  ): string[] {
    const params: string[] = [];
    for (const block of func.varBlocks) {
      if (block.blockType === "VAR_INPUT") {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            params.push(`${this.mapTypeRefToCpp(decl.type)} ${name}`);
          }
        }
      } else if (block.blockType === "VAR_IN_OUT") {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            // VLA types (ArrayView) are already reference-like; others need &
            if (decl.type.name.startsWith("__VLA_")) {
              params.push(`${this.mapTypeRefToCpp(decl.type)} ${name}`);
            } else {
              params.push(this.referenceParam(decl.type, name));
            }
          }
        }
      } else if (block.blockType === "VAR_OUTPUT") {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            params.push(this.referenceParam(decl.type, name));
          }
        }
      }
    }
    return params;
  }

  /**
   * A VAR_IN_OUT or VAR_OUTPUT parameter: a STRING / WSTRING is a length-erased reference to the caller's variable
   * (`IECStringParam<n>`), any other type a C++ reference to its declared type.
   */
  private referenceParam(type: TypeReference, name: string): string {
    const view = this.stringParamBinding(type);
    return view !== undefined
      ? `${view.paramType} ${name}`
      : `${this.mapTypeRefToCpp(this.toParamTypeRef(type, true))}& ${name}`;
  }

  /**
   * For a STRING / WSTRING VAR_IN_OUT or VAR_OUTPUT parameter type: its C++ parameter type and the call-site helper
   * that binds an argument to it. Undefined for any other type (arrays, references and named aliases included).
   */
  protected stringParamBinding(
    type: TypeShape,
  ): { paramType: string; helper: string; length: string } | undefined {
    if (
      type.arrayDimensions !== undefined ||
      (type.referenceKind !== undefined && type.referenceKind !== "none")
    )
      return undefined;
    const cppType = this.mapTypeRefToCpp(this.toParamTypeRef(type, true));
    const match = /^IEC(W?)StringVar<([^<>]+)>$/.exec(cppType);
    const wide =
      match?.[1] ?? /^IEC_(W?)STRING$/.exec(cppType)?.[1] ?? undefined;
    if (wide === undefined) return undefined;
    const length = match?.[2] ?? "254";
    return {
      paramType: `IEC${wide}StringParam<${length}>`,
      helper: wide === "W" ? "iec_wstring_arg" : "iec_string_arg",
      length,
    };
  }

  // ===========================================================================
  // OOP Code Generation (Phase 5.2)
  // ===========================================================================

  /**
   * Generate header declaration for an interface.
   * Interfaces become abstract classes with pure virtual methods.
   */
  private generateInterfaceHeaderDeclaration(
    iface: InterfaceDeclaration,
  ): void {
    const extendsClause =
      iface.extends && iface.extends.length > 0
        ? ` : ${iface.extends.map((e) => `public ${e}`).join(", ")}`
        : "";

    this.emitHeaderLineDirective(iface.sourceSpan.startLine);
    const classLine = this.currentHeaderLine;
    this.emitHeader(`class ${iface.name}${extendsClause} {`);
    this.emitHeader("public:");
    this.emitHeader(`    virtual ~${iface.name}() = default;`);
    this.recordHeaderLineMapping(iface.sourceSpan.startLine, classLine);

    for (const method of iface.methods) {
      const returnType = this.methodReturnCpp(method);
      const params = this.generateMethodParamList(method);
      if (method.sourceSpan) {
        this.emitHeaderLineDirective(method.sourceSpan.startLine);
        const methodLine = this.currentHeaderLine;
        this.emitHeader(
          `    virtual ${returnType} ${method.name}(${params}) = 0;`,
        );
        this.recordHeaderLineMapping(method.sourceSpan.startLine, methodLine);
      } else {
        this.emitHeader(
          `    virtual ${returnType} ${method.name}(${params}) = 0;`,
        );
      }
    }
    for (const prop of iface.properties) {
      const type = this.mapTypeRefToCpp(prop.type);
      this.emitHeaderLineDirective(prop.sourceSpan.startLine);
      if (prop.getter)
        this.emitHeader(`    virtual ${type} get_${prop.name}() = 0;`);
      if (prop.setter)
        this.emitHeader(
          `    virtual void set_${prop.name}(${type} ${prop.name}) = 0;`,
        );
    }

    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Collect VAR_INST members from all methods of a function block.
   * These become name-mangled class members: __MethodName__varName
   */
  private collectVarInstMembers(
    fb: CompilationUnit["functionBlocks"][0],
  ): Array<{ mangledName: string; cppType: string }> {
    const result: Array<{ mangledName: string; cppType: string }> = [];
    for (const method of fb.methods) {
      for (const block of method.varBlocks) {
        if (block.blockType === "VAR_INST") {
          for (const decl of block.declarations) {
            for (const name of decl.names) {
              result.push({
                mangledName: `__${method.name}__${name}`,
                cppType: this.mapTypeRefToCpp(decl.type),
              });
            }
          }
        }
      }
    }
    return result;
  }

  /**
   * Generate method declarations in the class header, grouped by visibility. INTERNAL methods are public in C++:
   * the analyzer enforces INTERNAL across the compilation unit.
   */
  private generateMethodDeclarations(methods: MethodDeclaration[]): void {
    // Group by visibility
    const groups: Record<Visibility, MethodDeclaration[]> = {
      PUBLIC: [],
      INTERNAL: [],
      PRIVATE: [],
      PROTECTED: [],
    };
    for (const method of methods) {
      groups[method.visibility].push(method);
    }

    // Track current visibility section (class starts as public:)
    let currentVisibility = "public";

    for (const [visibility, visMethods] of Object.entries(groups) as [
      Visibility,
      MethodDeclaration[],
    ][]) {
      if (visMethods.length === 0) continue;

      const cppVisibility =
        visibility === "INTERNAL" ? "public" : visibility.toLowerCase();
      if (cppVisibility !== currentVisibility) {
        this.emitHeader(`${cppVisibility}:`);
        currentVisibility = cppVisibility;
      }

      for (const method of visMethods) {
        const returnType = this.methodReturnCpp(method);
        const params = this.generateMethodParamList(method);

        // Build declaration with appropriate specifiers
        let prefix: string;
        let suffix: string;

        if (method.isAbstract) {
          prefix = "virtual ";
          suffix = " = 0";
        } else if (method.isOverride) {
          prefix = "";
          suffix = " override";
          if (method.isFinal) suffix += " final";
        } else {
          prefix = "virtual ";
          suffix = method.isFinal ? " final" : "";
        }

        this.emitHeaderLineDirective(method.sourceSpan.startLine);
        const methodLine = this.currentHeaderLine;
        this.emitHeader(
          `    ${prefix}${returnType} ${method.name}(${params})${suffix};`,
        );
        this.recordHeaderLineMapping(method.sourceSpan.startLine, methodLine);
      }
    }

    // Restore public section if we changed it (for destructor etc.)
    if (currentVisibility !== "public") {
      this.emitHeader("public:");
    }
  }

  /**
   * Generate parameter list string for a method declaration.
   * VAR_INPUT, VAR_OUTPUT (by ref), VAR_IN_OUT (by ref) become C++ params; STRING/WSTRING as length-erased references.
   */
  private generateMethodParamList(method: MethodDeclaration): string {
    return this.generateMethodParams(method).join(", ");
  }

  /**
   * Parameters of a function or method definition: a body need not read every input, so each is
   * `[[maybe_unused]]` and C++ compilers stay silent under -Wextra.
   */
  private definitionParams(params: string[]): string {
    return params.map((param) => `[[maybe_unused]] ${param}`).join(", ");
  }

  private generateMethodParams(method: MethodDeclaration): string[] {
    const params: string[] = [];
    for (const block of method.varBlocks) {
      if (block.blockType === "VAR_INPUT") {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            params.push(`${this.mapTypeRefToCpp(decl.type)} ${name}`);
          }
        }
      } else if (
        block.blockType === "VAR_IN_OUT" ||
        block.blockType === "VAR_OUTPUT"
      ) {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            params.push(this.referenceParam(decl.type, name));
          }
        }
      }
    }
    return params;
  }

  /**
   * Generate property getter/setter declarations in the class header.
   */
  private generatePropertyDeclarations(
    properties: PropertyDeclaration[],
  ): void {
    this.emitHeader("    // Properties");
    for (const prop of properties) {
      const type = this.mapTypeRefToCpp(prop.type);
      this.emitHeaderLineDirective(prop.sourceSpan.startLine);
      const propLine = this.currentHeaderLine;
      if (prop.getter) {
        this.emitHeader(`    virtual ${type} get_${prop.name}();`);
      }
      if (prop.setter) {
        this.emitHeader(
          `    virtual void set_${prop.name}(${type} ${prop.name});`,
        );
      }
      this.recordHeaderLineMapping(prop.sourceSpan.startLine, propLine);
    }
  }

  /**
   * Generate implementation for a method (in the .cpp file).
   * Follows the same return-variable pattern as functions.
   */
  private generateMethodImplementation(
    method: MethodDeclaration,
    className: string,
  ): void {
    const returnType = this.methodReturnCpp(method);
    const params = this.definitionParams(this.generateMethodParams(method));

    this.emitLineDirective(method.sourceSpan.startLine);
    const implLine = this.currentLine;
    this.emit(`${returnType} ${className}::${method.name}(${params}) {`);

    // Declare return variable if method has return type
    if (method.returnType) {
      this.emit(`    ${returnType} ${method.name}_result;`);
      this.currentFunctionName = method.name;
    }

    // Set up VAR_INST name mangling
    this.varInstMangledNames.clear();
    for (const block of method.varBlocks) {
      if (block.blockType === "VAR_INST") {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            this.varInstMangledNames.set(
              name.toUpperCase(),
              `__${method.name}__${name}`,
            );
          }
        }
      }
    }

    // Merge FB scope + method scope so FB member types are visible (same pattern as properties)
    this.enterScope(this.currentFBVarBlocks, method.varBlocks);
    this.registerStringRefParams(method.varBlocks);

    // Declare local variables (VAR, VAR_TEMP)
    for (const block of method.varBlocks) {
      if (block.blockType === "VAR" || block.blockType === "VAR_TEMP") {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            const cppType = this.mapTypeRefToCpp(decl.type);
            const initValue = decl.initialValue
              ? ` = ${this.generateInitializer(decl.initialValue, cppType, decl.type.name)}`
              : "";
            this.emit(`    ${cppType} ${name}${initValue};`);
          }
        }
      }
    }

    // Generate body
    if (method.body.length > 0) {
      this.generateStatements(method.body);
    }

    // Return if method has return type
    if (method.returnType) {
      this.emit(`    return ${method.name}_result;`);
      this.currentFunctionName = undefined;
    }

    // Clean up
    this.exitScope();
    this.varInstMangledNames.clear();

    this.emitLineDirective(method.sourceSpan.endLine);
    this.emit("}");
    this.emit("");
    this.recordLineMapping(method.sourceSpan.startLine, implLine);
  }

  /**
   * Generate implementation for a property (getter and/or setter in the .cpp file).
   */
  private generatePropertyImplementation(
    prop: PropertyDeclaration,
    className: string,
  ): void {
    const type = this.mapTypeRefToCpp(prop.type);

    // Getter
    if (prop.getter) {
      this.emitLineDirective(prop.sourceSpan.startLine);
      const getterLine = this.currentLine;
      this.emit(`${type} ${className}::get_${prop.name}() {`);
      this.emit(`    ${type} ${prop.name}_result;`);
      this.currentFunctionName = prop.name;
      this.generateStatements(prop.getter);
      this.emit(`    return ${prop.name}_result;`);
      this.currentFunctionName = undefined;
      this.emit("}");
      this.emit("");
      this.recordLineMapping(prop.sourceSpan.startLine, getterLine);
    }

    // Setter
    if (prop.setter) {
      this.emitLineDirective(prop.sourceSpan.startLine);
      const setterLine = this.currentLine;
      this.emit(`void ${className}::set_${prop.name}(${type} ${prop.name}) {`);
      // In setter, prop.name refers to the input parameter (no redirection)
      this.generateStatements(prop.setter);
      this.emit("}");
      this.emit("");
      this.recordLineMapping(prop.sourceSpan.startLine, setterLine);
    }
  }

  /**
   * Generate implementation for a program.
   */
  private generateProgramImplementation(
    prog: CompilationUnit["programs"][0],
  ): void {
    // Constructor
    this.emit(`Program_${prog.name}::Program_${prog.name}() {`);
    this.emit("    // Initialize variables");
    for (const block of prog.varBlocks) {
      for (const decl of block.declarations) {
        if (decl.initialValue !== undefined) {
          const initExpr = this.generateInitializer(
            decl.initialValue,
            this.mapTypeRefToCpp(decl.type),
            decl.type.name,
          );
          for (const name of decl.names) {
            this.emit(`    ${name} = ${initExpr};`);
          }
        }
      }
    }

    // Initialize located variable pointers
    this.generateLocatedVarPointerInit(prog.name);

    this.emit("}");
    this.emit("");
    // PROGRAM line now maps to header class declaration, not constructor

    // Run method
    this.emit(`void Program_${prog.name}::run() {`);
    this.enterScope(prog.varBlocks);
    this.emitVarTempReset(prog.varBlocks);
    if (prog.body.length > 0) {
      // Generate statements (Phase 2.8: only ExternalCodePragma; Phase 3+: all statements)
      this.generateStatements(prog.body);
    } else if (this.options.sourceComments) {
      this.emit("    // Empty program body");
    }
    this.exitScope();
    this.emitLineDirective(prog.sourceSpan.endLine);
    const closingBraceLine = this.currentLine;
    this.emit("}");
    this.emit("");
    this.recordLineMapping(prog.sourceSpan.endLine, closingBraceLine);
  }

  /**
   * Generate implementation for a function block.
   */
  private generateFBImplementation(
    fb: CompilationUnit["functionBlocks"][0],
  ): void {
    this.currentFBName = fb.name;
    this.currentFBExtends = fb.extends;
    this.currentFBVarBlocks = fb.varBlocks;
    this.currentFBMethodNames =
      this.fbMemberMethodNames.get(fb.name.toUpperCase()) ?? new Set();

    // VAR_EXTERNAL: body access (operator(), methods, properties) is rewritten
    // to go through the GlobalVar pointer (g->read()/write()/with_lock), exactly
    // like a PROGRAM. Set for the whole implementation, cleared at the end.
    const externalDecls = this.collectFBExternals(fb);
    this.programExternals = new Set(
      externalDecls.map((e) => e.name.toUpperCase()),
    );
    this.compositeExternals = new Set(
      externalDecls
        .filter((e) => !isElementaryType(e.typeName))
        .map((e) => e.name.toUpperCase()),
    );

    // Constructor with initializer list for variables with defaults
    const fbInits: string[] = [];
    // Bind each VAR_EXTERNAL pointer to the file-scope canonical global. The
    // namespace qualifier disambiguates the global from the same-named pointer
    // member being initialized. File-scope visibility means this works no
    // matter how deeply the FB is instantiated — no pointer threading.
    if (externalDecls.length > 0) {
      const ns = this.projectModel
        ? getProjectNamespace(this.projectModel)
        : "strucpp";
      for (const e of externalDecls) {
        fbInits.push(`${e.name}(&${ns}::${e.name})`);
      }
    }
    for (const block of fb.varBlocks) {
      if (block.blockType === "VAR_EXTERNAL") continue;
      for (const decl of block.declarations) {
        if (decl.initialValue) {
          const cppType = this.mapTypeRefToCpp(decl.type);
          const initExpr = this.generateInitializer(
            decl.initialValue,
            cppType,
            decl.type.name,
          );
          for (const name of decl.names) {
            const memberName = this.mangleMemberIfNeeded(name, decl.type.name);
            fbInits.push(`${memberName}(${initExpr})`);
          }
        }
      }
    }
    if (fbInits.length > 0) {
      this.emit(`${fb.name}::${fb.name}()`);
      this.emit(`    : ${fbInits.join(", ")}`);
      this.emit("{");
    } else {
      this.emit(`${fb.name}::${fb.name}() {`);
    }
    this.emit("    // Initialize variables");
    this.emit("}");
    this.emit("");

    // Operator()
    this.emitLineDirective(fb.sourceSpan.startLine);
    const fbImplLine = this.currentLine;
    this.emit(`void ${fb.name}::operator()() {`);
    if (this.options.isTestBuild) {
      this.emit("    if (__mocked_) { __mock_state_.call_count++; return; }");
    }
    this.enterScope(fb.varBlocks);
    this.emitVarTempReset(fb.varBlocks);
    if (fb.body.length > 0) {
      this.generateStatements(fb.body);
    } else if (this.options.sourceComments) {
      this.emit("    // Empty function block body");
    }
    this.exitScope();
    this.emitLineDirective(fb.sourceSpan.endLine);
    this.emit("}");
    this.emit("");
    this.recordLineMapping(fb.sourceSpan.startLine, fbImplLine);

    // Method implementations
    for (const method of fb.methods) {
      if (!method.isAbstract) {
        this.generateMethodImplementation(method, fb.name);
      }
    }

    // Property implementations (enter FB scope so FB member types are visible)
    for (const prop of fb.properties) {
      this.enterScope(fb.varBlocks);
      this.generatePropertyImplementation(prop, fb.name);
      this.exitScope();
    }

    this.currentFBName = undefined;
    this.currentFBExtends = undefined;
    this.currentFBVarBlocks = [];
    this.currentFBMethodNames = new Set();
    this.programExternals = new Set();
    this.compositeExternals = new Set();
  }

  /**
   * Generate implementation for a function.
   */
  private generateFunctionImplementation(
    func: CompilationUnit["functions"][0],
  ): void {
    const params = this.generateFunctionParams(func);
    const retType = this.mapTypeRefToCpp(func.returnType);

    // Helper to emit local variable declarations (VAR/VAR_TEMP) and body
    const emitFunctionBody = (funcName: string) => {
      this.emit(`    ${retType} ${funcName}_result;`);
      this.currentFunctionName = func.name;
      this.enterScope(func.varBlocks);
      this.registerStringRefParams(func.varBlocks);

      // Declare local variables (VAR, VAR_TEMP) — same pattern as method locals
      for (const block of func.varBlocks) {
        if (block.blockType === "VAR" || block.blockType === "VAR_TEMP") {
          for (const decl of block.declarations) {
            for (const name of decl.names) {
              const cppType = this.mapTypeRefToCpp(decl.type);
              const initValue = decl.initialValue
                ? ` = ${this.generateInitializer(decl.initialValue, cppType, decl.type.name)}`
                : "";
              this.emit(`    ${cppType} ${name}${initValue};`);
            }
          }
        }
      }

      if (func.body.length > 0) {
        this.generateStatements(func.body);
      } else if (this.options.sourceComments) {
        this.emit("    // Empty function body");
      }
      this.exitScope();
      this.currentFunctionName = undefined;
      this.emit(`    return ${funcName}_result;`);
    };

    if (this.options.isTestBuild) {
      // Test build: generate _real, dispatch pointer, and wrapper
      // 1. _real implementation (original body with renamed function)
      this.emitLineDirective(func.sourceSpan.startLine);
      const realLine = this.currentLine;
      this.emit(
        `${retType} ${func.name}_real(${this.definitionParams(params)}) {`,
      );
      emitFunctionBody(func.name);
      this.emit("}");
      this.emit("");
      this.recordLineMapping(func.sourceSpan.startLine, realLine);

      // 2. Dispatch pointer (defaults to real implementation)
      this.emit(
        `${retType} (*${func.name}_dispatch)(${params.join(", ")}) = ${func.name}_real;`,
      );
      this.emit("");

      // 3. Wrapper that calls through dispatch pointer
      const paramNames = this.generateFunctionParamNames(func);
      this.emit(`${retType} ${func.name}(${params.join(", ")}) {`);
      this.emit(`    return ${func.name}_dispatch(${paramNames.join(", ")});`);
      this.emit("}");
      this.emit("");
    } else {
      // Production build: normal function
      this.emitLineDirective(func.sourceSpan.startLine);
      const funcImplLine = this.currentLine;
      this.emit(`${retType} ${func.name}(${this.definitionParams(params)}) {`);
      emitFunctionBody(func.name);
      this.emit("}");
      this.emit("");
      this.recordLineMapping(func.sourceSpan.startLine, funcImplLine);
    }
  }

  /**
   * Parameter names of a function, in the order of `generateFunctionParams`: VAR_INPUT, VAR_IN_OUT and VAR_OUTPUT in
   * declaration order.
   */
  private generateFunctionParamNames(
    func: CompilationUnit["functions"][0],
  ): string[] {
    const names: string[] = [];
    for (const block of func.varBlocks) {
      if (
        block.blockType === "VAR_INPUT" ||
        block.blockType === "VAR_IN_OUT" ||
        block.blockType === "VAR_OUTPUT"
      ) {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            names.push(name);
          }
        }
      }
    }
    return names;
  }

  // ===========================================================================
  // Project Model-based Generation (Phase 2.1)
  // ===========================================================================

  /**
   * Generate header declaration for a program from the project model.
   * Handles VAR_EXTERNAL as reference members.
   */
  private generateProgramHeaderFromModel(prog: ProgramDecl): void {
    const className = `Program_${prog.name}`;

    // Look up AST program for source spans
    const astProg = this.ast?.programs.find(
      (p) => p.name.toUpperCase() === prog.name.toUpperCase(),
    );

    if (astProg) {
      this.emitHeaderLineDirective(astProg.sourceSpan.startLine);
    }
    const classLine = this.currentHeaderLine;
    this.emitHeader(`class ${className} : public ProgramBase {`);
    this.emitHeader("public:");

    // Map PROGRAM line → class declaration
    if (astProg) {
      this.recordHeaderLineMapping(astProg.sourceSpan.startLine, classLine);
    }

    // Build name→sourceLine lookup from AST for variable mappings
    const varSourceLines = new Map<string, number>();
    if (astProg) {
      for (const block of astProg.varBlocks) {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            varSourceLines.set(name, decl.sourceSpan.startLine);
          }
        }
      }
    }

    // Generate local variable members and collect located variables
    if (prog.varDeclarations.length > 0) {
      this.emitHeader("    // Local variables");
      for (const decl of prog.varDeclarations) {
        const constQualifier = decl.isConstant ? "const " : "";

        const cppType = this.mapTypeRefToCpp(this.projectVarToTypeRef(decl));
        const memberName = this.mangleMemberIfNeeded(decl.name, decl.typeName);
        // Map variable ST line → header member line
        const stLine = varSourceLines.get(decl.name);
        if (stLine !== undefined) {
          this.emitHeaderLineDirective(stLine);
        }
        const memberLine = this.currentHeaderLine;
        if (decl.address) {
          this.emitHeader(
            `    ${constQualifier}${cppType} ${memberName};  // AT ${decl.address}`,
          );
          // Collect located variable info
          this.collectLocatedVarFromModel(decl, prog.name);
        } else {
          this.emitHeader(`    ${constQualifier}${cppType} ${memberName};`);
        }

        if (stLine !== undefined) {
          this.recordHeaderLineMapping(stLine, memberLine);
        }
      }
    }

    // Generate external variable members.
    //
    // A VAR_EXTERNAL reference to a CONFIGURATION VAR_GLOBAL is a pointer to the
    // single canonical GlobalVar<V> (which bundles the value + that global's own
    // mutex). Access goes through the pointer: `g->read()` / `g->write(v)` /
    // `g->with_lock(f)`. The lock is a no-op in the non-threaded build. Same
    // member shape and body code in both builds.
    if (prog.varExternal.length > 0) {
      const extTypes = prog.varExternal.map((ext) => this.externalCppType(ext));
      this.emitHeader("    // External variables (pointers to shared globals)");
      for (let i = 0; i < prog.varExternal.length; i++) {
        const ext = prog.varExternal[i]!;
        // Every external — scalar or composite — is a pointer to its canonical
        // GlobalVar<V>. Composite globals (struct / array / function-block) can
        // be declared and debugged (the located image + debug table reach them
        // through `.value`); only their in-body ACCESS is currently gated, at
        // the access sites (see compositeExternals), because correct locked
        // field / element / call codegen is a follow-up phase.
        this.emitHeader(
          `    GlobalVar<${extTypes[i]!}>* ${ext.name} = nullptr;`,
        );
      }
    }

    this.emitHeader("");
    // Implicit IEC 61131-3 ENO pin (see generateProgramHeaderDeclaration
    // for the rationale; this is the project-model code path, same shape).
    if (!(astProg && declaresVariable(astProg.varBlocks, "ENO"))) {
      this.emitHeader("    // Implicit IEC 61131-3 ENO pin (mirrors EN)");
      this.emitHeader("    IEC_BOOL ENO = true;");
    }
    this.emitHeader("");
    this.emitHeader("    // Constructor");
    if (prog.varExternal.length > 0) {
      // Constructor takes a pointer to each canonical GlobalVar<V> (the
      // configuration owns the storage + mutex; the program just points at it).
      const params = prog.varExternal
        .map((ext) => {
          const cppType = this.externalCppType(ext);
          return `GlobalVar<${cppType}>* ${ext.name}_ref`;
        })
        .join(", ");
      this.emitHeader(`    explicit ${className}(${params});`);
    } else {
      this.emitHeader(`    ${className}();`);
    }
    this.emitHeader("");
    this.emitHeader("    // Run program");
    this.emitHeader("    void run() override;");

    // Threaded-runtime override (STRUCPP_THREADED only): this program's slice
    // of the located-vars table, for PROGRAM-LOCAL `VAR AT` only. Shared globals
    // no longer use sync_in/sync_out — VAR_EXTERNAL access goes through the
    // GlobalVar pointer (per-global-mutex locked). `sync_in`/`sync_out` remain
    // reserved no-op vtable slots in ProgramBase for ABI stability; we simply
    // don't override them. Config-scope located globals are copied at the
    // barrier (owned by the configuration), so this range covers only this
    // program's own `VAR AT` declarations.
    const threadedRange = this.locatedRangeForProgram(prog.name);
    if (threadedRange.count > 0) {
      this.emitHeader("");
      this.emitHeader("#ifdef STRUCPP_THREADED");
      this.emitHeader(
        `    void located_range(uint32_t* __off, uint32_t* __cnt) const override { *__off = ${threadedRange.offset}; *__cnt = ${threadedRange.count}; }`,
      );
      this.emitHeader("#endif");
    }

    // No per-program retain members are emitted. Retained leaves are listed
    // once, project-wide, in `generated_debug.cpp`'s `retain_vars[]` — see
    // backend/debug-table-gen.ts and runtime/include/iec_retain.hpp.
    //
    // `getRetainVars` / `getRetainCount` stay as no-op base methods on
    // ProgramBase and are deliberately NOT overridden: the v4 runtime's ABI
    // mirror pins their vtable positions, and renumbering would mis-dispatch
    // run() for any program built against a different version.

    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Generate implementation for a program from the project model.
   */
  private generateProgramImplementationFromModel(prog: ProgramDecl): void {
    // Look up AST program for source span
    const astProg = this.ast?.programs.find(
      (p) => p.name.toUpperCase() === prog.name.toUpperCase(),
    );

    // Constructor
    if (prog.varExternal.length > 0) {
      // Same metadata-aware type resolution as the matching declaration
      // in generateProgramHeaderFromModel — must agree byte-for-byte or
      // the linker rejects the definition.
      const params = prog.varExternal
        .map((ext) => {
          const cppType = this.externalCppType(ext);
          return `GlobalVar<${cppType}>* ${ext.name}_ref`;
        })
        .join(", ");
      this.emit(`Program_${prog.name}::Program_${prog.name}(${params})`);

      // Initializer list
      const inits: string[] = [];
      for (const decl of prog.varDeclarations) {
        const initVal = this.projectVarInitializer(decl);
        if (initVal) {
          // Name the member as `generateProgramHeaderFromModel` declared it —
          // `scale : Scale` is a collision (ST names are case-insensitive) and
          // is declared `SCALE_`, so an initializer list naming `SCALE` does not
          // compile. The FUNCTION_BLOCK constructor already does this.
          inits.push(
            `${this.mangleMemberIfNeeded(decl.name, decl.typeName)}(${initVal})`,
          );
        }
      }
      // External globals: bind the pointer member to the canonical GlobalVar<V>
      // passed by the configuration. Identical in both builds.
      const extInits = prog.varExternal.map(
        (ext) => `${ext.name}(${ext.name}_ref)`,
      );
      const combined = [...inits, ...extInits];
      if (combined.length > 0) {
        this.emit(`    : ${combined.join(", ")}`);
      }
      this.emit("{");

      // Initialize located variable pointers
      this.generateLocatedVarPointerInit(prog.name);

      this.emit("}");
    } else {
      this.emit(`Program_${prog.name}::Program_${prog.name}()`);
      // Initializer list for local variables
      const inits: string[] = [];
      for (const decl of prog.varDeclarations) {
        const initVal = this.projectVarInitializer(decl);
        if (initVal) {
          // Name the member as `generateProgramHeaderFromModel` declared it —
          // `scale : Scale` is a collision (ST names are case-insensitive) and
          // is declared `SCALE_`, so an initializer list naming `SCALE` does not
          // compile. The FUNCTION_BLOCK constructor already does this.
          inits.push(
            `${this.mangleMemberIfNeeded(decl.name, decl.typeName)}(${initVal})`,
          );
        }
      }
      if (inits.length > 0) {
        this.emit(`    : ${inits.join(", ")}`);
      }
      this.emit("{");

      // Initialize located variable pointers
      this.generateLocatedVarPointerInit(prog.name);

      this.emit("}");
    }
    this.emit("");
    // PROGRAM line now maps to header class declaration, not constructor

    // Run method
    this.emit(`void Program_${prog.name}::run() {`);
    // VAR_EXTERNAL names for this program: body access to these is rewritten to
    // go through the GlobalVar pointer (g->read()/write()/with_lock).
    this.programExternals = new Set(
      prog.varExternal.map((ext) => ext.name.toUpperCase()),
    );
    this.compositeExternals = new Set(
      prog.varExternal
        .filter((ext) => !isElementaryType(ext.typeName))
        .map((ext) => ext.name.toUpperCase()),
    );
    if (astProg) {
      this.enterScope(astProg.varBlocks);
      this.emitVarTempReset(astProg.varBlocks);
    }
    if (astProg && astProg.body.length > 0) {
      // Generate statements (Phase 2.8: only ExternalCodePragma; Phase 3+: all statements)
      this.generateStatements(astProg.body);
    } else if (this.options.sourceComments) {
      this.emit("    // Empty program body");
    }
    if (astProg) {
      this.exitScope();
      this.emitLineDirective(astProg.sourceSpan.endLine);
    }
    this.programExternals = new Set();
    this.compositeExternals = new Set();
    const closingBraceLine = this.currentLine;
    this.emit("}");
    this.emit("");
    if (astProg) {
      this.recordLineMapping(astProg.sourceSpan.endLine, closingBraceLine);
    }
  }

  /**
   * Emit configuration VAR_GLOBALs as file-scope `inline GlobalVar<V>`
   * singletons — one per unique name — instead of configuration-class members.
   *
   * File scope makes the single canonical storage (value + its own mutex)
   * reachable from every POU regardless of nesting: a program keeps receiving a
   * `GlobalVar<V>*` via the configuration constructor (which now hands over the
   * file-scope address), and a function block binds its VAR_EXTERNAL pointer
   * straight to `&<ns>::<name>` in its own constructor — no pointer threading
   * through containers. Must run before the FB/program/config classes so their
   * bodies can name the globals. Also registers located VAR_GLOBALs so the
   * runtime binds them to the I/O image.
   */
  /**
   * Forward-declare every interface, function block, program and configuration
   * class. Emitted twice: once ahead of the user-defined types, which may name a
   * function block, and once in the usual forward-declaration block.
   */
  private emitPouForwardDeclarations(ast: CompilationUnit): void {
    for (const iface of ast.interfaces) {
      if (iface.library === undefined) this.emitHeader(`class ${iface.name};`);
    }
    for (const fb of ast.functionBlocks) {
      this.emitHeader(`class ${fb.name};`);
    }
    for (const prog of ast.programs) {
      this.emitHeader(`class Program_${prog.name};`);
    }
    for (const config of ast.configurations) {
      this.emitHeader(`class Configuration_${config.name};`);
    }
    if (
      ast.interfaces.length > 0 ||
      ast.functionBlocks.length > 0 ||
      ast.programs.length > 0 ||
      ast.configurations.length > 0
    ) {
      this.emitHeader("");
    }
  }

  /** Non-CONSTANT top-level VAR_GLOBALs this unit owns, unless `plainTopLevelGlobals` keeps them plain. */
  private collectSharedUnitGlobals(
    ast: CompilationUnit,
  ): Map<string, ProjectVarDeclaration> {
    const globals = new Map<string, ProjectVarDeclaration>();
    for (const block of sharedGlobalBlocks(ast, this.sharedGlobalOptions())
      .topLevel) {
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

  /** CONFIGURATION VAR_GLOBALs this unit emits by upper-case name, the first declaration of each name. */
  private collectConfigurationGlobals(): Map<string, ProjectVarDeclaration> {
    const globals = new Map<string, ProjectVarDeclaration>();
    if (!this.projectModel) return globals;
    for (const config of this.projectModel.configurations) {
      if (this.hostConfigurations.has(config.name.toUpperCase())) continue;
      for (const gvar of config.globalVars) {
        const key = gvar.name.toUpperCase();
        if (!globals.has(key)) globals.set(key, gvar);
      }
    }
    return globals;
  }

  /** A global whose type is a function block, or an array of one, needs its class complete where it is defined. */
  private holdsFBInstance(gvar: ProjectVarDeclaration): boolean {
    return (
      heldFBType(gvar.typeName, gvar.elementTypeName, (name) =>
        this.isFBType(name),
      ) !== undefined
    );
  }

  /** The value type of a shared global's `GlobalVar<V>` and the initializer its definition passes. */
  private sharedGlobalStorage(gvar: ProjectVarDeclaration): {
    cppType: string;
    initVal: string;
  } {
    const cppType = this.mapTypeRefToCpp(this.projectVarToTypeRef(gvar));
    const rawInit = this.projectVarInitializer(gvar) ?? "";
    const initVal = rawInit.startsWith("{") ? `${cppType}${rawInit}` : rawInit;
    return { cppType, initVal };
  }

  /**
   * One statement per shared global this unit defines that rebuilds its value as the definition initializes it.
   * Needs the runtime's test header (`reset_global`).
   */
  protected sharedGlobalResetStatements(): string[] {
    const ns = this.projectModel
      ? getProjectNamespace(this.projectModel)
      : "strucpp";
    return [
      ...this.sharedConfigurationGlobals.values(),
      ...this.sharedUnitGlobals.values(),
    ].map((gvar) => {
      const { initVal } = this.sharedGlobalStorage(gvar);
      const args = initVal === "" ? "" : `, ${initVal}`;
      return `strucpp::reset_global(${ns}::${gvar.name}${args});`;
    });
  }

  /** Type names of the CONFIGURATION VAR_GLOBALs this unit defines, by upper-cased name. */
  protected configurationGlobalTypes(): Map<string, string> {
    return new Map(
      [...this.sharedConfigurationGlobals].map(([name, gvar]) => [
        name,
        gvar.typeName,
      ]),
    );
  }

  /**
   * The constructor arguments of an instance of a PROGRAM: a pointer to the canonical global of each VAR_EXTERNAL
   * that names a CONFIGURATION global, as a configuration passes them; empty when it has none.
   */
  protected programInstanceArguments(programType: string): string[] {
    const prog = this.projectModel?.programs.get(programType.toUpperCase());
    if (!prog || !this.projectModel) return [];
    const ns = getProjectNamespace(this.projectModel);
    return prog.varExternal.map((ext) => `&${ns}::${ext.name}`);
  }

  /**
   * Emits the shared globals (CONFIGURATION VAR_GLOBALs and non-CONSTANT top-level VAR_GLOBALs) as file-scope
   * `GlobalVar<V>` objects. Those holding a function block instance (`fbInstances`) go after the function block
   * classes; the others go before them.
   */
  private emitSharedGlobals(fbInstances: boolean): void {
    const globals = [
      ...this.sharedConfigurationGlobals.values(),
      ...this.sharedUnitGlobals.values(),
    ].filter((gvar) => this.holdsFBInstance(gvar) === fbInstances);
    if (globals.length === 0) return;
    this.emitHeader(
      "// Shared VAR_GLOBAL storage: one file-scope GlobalVar<V> (value + mutex) per global.",
    );
    const declarationsOnly = this.options.emitChunkMarkers !== true;
    const definitions: string[] = [];
    if (declarationsOnly) this.emitHeader(`#ifdef ${EXTERN_GLOBALS_MACRO}`);
    for (const gvar of globals) {
      const { cppType, initVal } = this.sharedGlobalStorage(gvar);
      // Must stay a real object: generated_debug.cpp takes `&name` into PROGMEM.
      const definition = `inline GlobalVar<${cppType}> ${gvar.name}{${initVal}};`;
      if (declarationsOnly) {
        this.emitHeader(`extern GlobalVar<${cppType}> ${gvar.name};`);
        definitions.push(definition);
      } else {
        this.emitHeaderChunkMarker("begin", "inlineGlobal", gvar.name);
        this.emitHeader(definition);
        this.emitHeaderChunkMarker("end", "inlineGlobal", gvar.name);
      }

      if (gvar.address) {
        this.collectLocatedVarFromModel(
          {
            name: gvar.name,
            typeName: gvar.typeName,
            address: gvar.address,
            arrayDimensions: gvar.arrayDimensions,
          },
          "@config",
        );
      }
    }
    if (declarationsOnly) {
      this.emitHeader("#else");
      for (const definition of definitions) this.emitHeader(definition);
      this.emitHeader("#endif");
    }
    this.emitHeader("");
  }

  /**
   * Generate header declaration for a configuration from the project model.
   */
  private generateConfigurationHeaderFromModel(
    config: ConfigurationDecl,
  ): void {
    this.emitHeader(
      `class Configuration_${config.name} : public ConfigurationInstance {`,
    );
    this.emitHeader("public:");

    // VAR_GLOBALs are emitted as file-scope singletons (see
    // emitFileScopeGlobals), not configuration-class members, so every POU can
    // reach them. Nothing to declare inside the class here.

    // Generate program instance members
    const allInstances = this.collectProgramInstances(config);
    if (allInstances.length > 0) {
      this.emitHeader("    // Program instances");
      for (const inst of allInstances) {
        this.emitHeader(
          `    Program_${inst.programType} ${inst.instanceName};`,
        );
      }
      this.emitHeader("");
    }

    // Generate task and resource storage
    const taskCount = this.countTasks(config);
    const resourceCount = config.resources.length;
    if (taskCount > 0) {
      this.emitHeader("    // Task storage");
      this.emitHeader(`    TaskInstance tasks_storage[${taskCount}];`);
      this.emitHeader(
        `    ProgramBase* task_programs_storage[${allInstances.length > 0 ? allInstances.length : 1}];`,
      );
    }
    if (resourceCount > 0) {
      this.emitHeader("    // Resource storage");
      this.emitHeader(
        `    ResourceInstance resources_storage[${resourceCount}];`,
      );
    }
    this.emitHeader("");

    // Constructor
    this.emitHeader("    // Constructor");
    this.emitHeader(`    Configuration_${config.name}();`);
    this.emitHeader("");

    // ConfigurationInstance interface
    this.emitHeader("    // ConfigurationInstance interface");
    this.emitHeader("    const char* get_name() const override;");
    this.emitHeader("    ResourceInstance* get_resources() override;");
    this.emitHeader("    size_t get_resource_count() const override;");

    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Generate implementation for a configuration from the project model.
   */
  private generateConfigurationImplementationFromModel(
    config: ConfigurationDecl,
  ): void {
    const allInstances = this.collectProgramInstances(config);

    // Constructor
    this.emit(`Configuration_${config.name}::Configuration_${config.name}()`);

    // Initializer list
    const inits: string[] = [];

    // VAR_GLOBALs self-initialize at file scope (see emitFileScopeGlobals), so
    // there's nothing to init here.

    // Initialize program instances (with external variable references).
    // `&${ext.name}` now resolves to the file-scope global (the class no longer
    // shadows it with a member), so programs receive the same canonical pointer.
    for (const inst of allInstances) {
      const prog = this.projectModel?.programs.get(
        inst.programType.toUpperCase(),
      );
      if (prog && prog.varExternal.length > 0) {
        // Pass a pointer to each canonical GlobalVar<V> member.
        const args = prog.varExternal.map((ext) => `&${ext.name}`).join(", ");
        inits.push(`${inst.instanceName}(${args})`);
      } else {
        inits.push(`${inst.instanceName}()`);
      }
    }

    if (inits.length > 0) {
      this.emit(`    : ${inits.join(",")}`);
    }
    this.emit("{");

    // Wire up tasks and resources
    if (this.options.sourceComments) {
      this.emit("    // Wire up tasks and resources");
    }

    let taskIndex = 0;
    let programIndex = 0;
    let resourceIndex = 0;

    for (const resource of config.resources) {
      const resourceTaskStart = taskIndex;

      for (const task of resource.tasks) {
        const taskProgramStart = programIndex;

        // Store program pointers for this task
        for (const inst of task.programInstances) {
          this.emit(
            `    task_programs_storage[${programIndex}] = &${inst.instanceName};`,
          );
          programIndex++;
        }

        // Initialize task
        const intervalNs = task.interval?.nanoseconds ?? 0;
        const priority = task.priority ?? 0;
        const programCount = task.programInstances.length;
        this.emit(
          `    tasks_storage[${taskIndex}] = TaskInstance("${task.name}", ${intervalNs}LL, ${priority}, &task_programs_storage[${taskProgramStart}], ${programCount});`,
        );
        taskIndex++;
      }

      const taskCount = resource.tasks.length;
      const tasks =
        taskCount > 0 ? `&tasks_storage[${resourceTaskStart}]` : "nullptr";
      this.emit(
        `    resources_storage[${resourceIndex}] = ResourceInstance("${resource.name}", "${resource.processor}", ${tasks}, ${taskCount});`,
      );
      resourceIndex++;
    }

    // #172: bind located VAR_GLOBAL descriptor pointers to the canonical
    // storage (through the GlobalVar<V> wrapper's `.value`). The runtime copies
    // the I/O image to/from these pointers (locking each global's mutex on the
    // threaded path).
    this.generateLocatedVarPointerInit("@config", "    ", ".value");

    this.emit("}");
    this.emit("");

    // get_name()
    this.emit(`const char* Configuration_${config.name}::get_name() const {`);
    this.emit(`    return "${config.name}";`);
    this.emit("}");
    this.emit("");

    // get_resources()
    this.emit(
      `ResourceInstance* Configuration_${config.name}::get_resources() {`,
    );
    this.emit("    return resources_storage;");
    this.emit("}");
    this.emit("");

    // get_resource_count()
    this.emit(
      `size_t Configuration_${config.name}::get_resource_count() const {`,
    );
    this.emit(`    return ${config.resources.length};`);
    this.emit("}");
    this.emit("");
  }

  /**
   * Generate header declaration for a configuration from AST (fallback).
   */
  private generateConfigurationHeaderDeclaration(
    config: CompilationUnit["configurations"][0],
  ): void {
    this.emitHeader(
      `class Configuration_${config.name} : public ConfigurationInstance {`,
    );
    this.emitHeader("public:");

    // Generate VAR_GLOBAL members
    for (const block of config.varBlocks) {
      if (block.blockType === "VAR_GLOBAL") {
        this.emitHeader("    // VAR_GLOBAL variables");
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            this.emitHeader(`    ${this.mapTypeRefToCpp(decl.type)} ${name};`);
          }
        }
      }
    }

    this.emitHeader("");
    this.emitHeader("    // Constructor");
    this.emitHeader(`    Configuration_${config.name}();`);
    this.emitHeader("");
    this.emitHeader("    // ConfigurationInstance interface");
    this.emitHeader("    const char* get_name() const override;");
    this.emitHeader("    ResourceInstance* get_resources() override;");
    this.emitHeader("    size_t get_resource_count() const override;");
    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Generate implementation for a configuration from AST (fallback).
   */
  private generateConfigurationImplementation(
    config: CompilationUnit["configurations"][0],
  ): void {
    this.emit(`Configuration_${config.name}::Configuration_${config.name}() {`);
    this.emit("    // Initialize configuration");
    this.emit("}");
    this.emit("");

    this.emit(`const char* Configuration_${config.name}::get_name() const {`);
    this.emit(`    return "${config.name}";`);
    this.emit("}");
    this.emit("");

    this.emit(
      `ResourceInstance* Configuration_${config.name}::get_resources() {`,
    );
    this.emit("    return nullptr;");
    this.emit("}");
    this.emit("");

    this.emit(
      `size_t Configuration_${config.name}::get_resource_count() const {`,
    );
    this.emit("    return 0;");
    this.emit("}");
    this.emit("");
  }

  // ===========================================================================
  // Statement Generation (Phase 2.8+)
  // ===========================================================================

  /**
   * Generate code for a statement.
   */
  protected generateStatement(stmt: Statement, indent: string = "    "): void {
    this.statementDepth++;
    try {
      this.generateStatementBody(stmt, indent);
    } finally {
      this.statementDepth--;
    }
  }

  private generateStatementBody(stmt: Statement, indent: string): void {
    this.currentStatementIndent = indent;
    this.emitLineDirective(stmt.sourceSpan.startLine);
    const cppStartLine = this.currentLine;
    // Compound statements handle their own line mappings internally
    let isCompound = false;
    switch (stmt.kind) {
      case "AssignmentStatement":
        this.generateAssignmentStatement(stmt, indent);
        break;
      case "RefAssignStatement":
        this.generateRefAssignStatement(stmt, indent);
        break;
      case "FunctionCallStatement": {
        if (stmt.call.kind === "MethodCallExpression") {
          this.emit(
            `${indent}${this.generateMethodCallExpression(stmt.call)};`,
          );
        } else {
          const fbType = this.getFBInvocationType(
            stmt.call.functionName,
            stmt.call.instance !== undefined,
          );
          if (fbType) {
            this.generateFBInvocation(stmt.call, indent);
          } else if (
            stmt.call.kind === "FunctionCallExpression" &&
            this.hasEnEno(stmt.call.arguments)
          ) {
            // Non-FB function call statement with EN/ENO
            const { enExpr, enoVar, filteredArgs } = this.extractEnEno(
              stmt.call.arguments,
            );
            const modifiedCall: FunctionCallExpression = {
              ...stmt.call,
              arguments: filteredArgs,
            };
            const callExpr = this.generateFunctionCallExpression(modifiedCall);
            this.emitEnEnoWrapper(indent, enExpr, enoVar, (bi) => {
              this.emit(`${bi}${callExpr};`);
            });
          } else {
            this.emit(`${indent}${this.generateExpression(stmt.call)};`);
          }
        }
        break;
      }
      case "IfStatement":
        this.generateIfStatement(stmt, indent);
        isCompound = true;
        break;
      case "CaseStatement":
        this.generateCaseStatement(stmt, indent);
        isCompound = true;
        break;
      case "ForStatement":
        this.generateForStatement(stmt, indent);
        isCompound = true;
        break;
      case "WhileStatement":
        this.generateWhileStatement(stmt, indent);
        isCompound = true;
        break;
      case "RepeatStatement":
        this.generateRepeatStatement(stmt, indent);
        isCompound = true;
        break;
      case "ContinueStatement":
        this.emit(`${indent}continue;`);
        break;
      case "ExitStatement": {
        const top = this.loopExitLabelStack[this.loopExitLabelStack.length - 1];
        if (top) {
          top.used = true;
          this.emit(`${indent}goto ${top.name};`);
        } else {
          // EXIT outside a loop is invalid IEC ST; emit defensive break
          // rather than crash codegen.
          this.emit(`${indent}break;`);
        }
        break;
      }
      case "ReturnStatement":
        this.generateReturnStatement(indent);
        break;
      case "ExternalCodePragma":
        this.generateExternalCodePragma(stmt, indent);
        break;
      case "DeleteStatement":
        this.emit(
          `${indent}strucpp::iec_delete(${this.generateExpression(stmt.pointer)});`,
        );
        break;
      case "AssertCall":
        // Assert calls only appear in test files, not in normal source compilation
        break;
      default: {
        const _exhaustive: never = stmt;
        throw new Error(
          `Unhandled statement kind: ${(_exhaustive as Statement).kind}`,
        );
      }
    }
    if (!isCompound) {
      this.recordLineMapping(stmt.sourceSpan.startLine, cppStartLine);
    }
  }

  /**
   * Generate code for an assignment statement.
   * ST: target := value;  →  C++: target = value;
   */
  private generateAssignmentStatement(
    stmt: AssignmentStatement,
    indent: string,
  ): void {
    this.referenceTargets.add(stmt.target);
    this.assignedValues.add(stmt.value);
    if (
      stmt.target.kind === "VariableExpression" &&
      stmt.target.instancePath !== undefined &&
      stmt.target.instancePath.id >= 0
    ) {
      this.emitInstancePathWrite(stmt.target.instancePath, stmt.value, indent);
      return;
    }
    if (
      stmt.target.kind === "VariableExpression" &&
      stmt.target.instancePath?.globalScope === "configuration" &&
      this.emitConfigurationGlobalStore(
        stmt.target,
        this.generateRealOperand(stmt.value, this.inferExprType(stmt.target)),
        indent,
      )
    )
      return;

    // Check for property write: m.Speed := 75 → m.set_Speed(75)
    const propWrite = this.detectPropertyWrite(stmt.target);
    if (propWrite) {
      const value = this.generateExpression(stmt.value);
      this.emit(
        `${indent}${propWrite.objectCode}set_${propWrite.propertyName}(${value});`,
      );
      return;
    }

    // Composite / array shared-global WRITE (VAR_EXTERNAL to a composite
    // VAR_GLOBAL): take the global's own mutex and write the canonical directly
    // through with_lock. The RHS is computed into a temp first, so any
    // composite-global reads in it take + release their locks before we take the
    // target's lock — at most one global lock is ever held at a time.
    const sharedTarget =
      stmt.target.kind === "VariableExpression" && !stmt.target.isDereference
        ? this.sharedGlobalPointer(stmt.target.name)
        : undefined;
    if (
      stmt.target.kind === "VariableExpression" &&
      sharedTarget !== undefined &&
      (sharedTarget.composite || stmt.target.fieldAccess.length > 0)
    ) {
      this.emitCompositeGlobalWrite(
        stmt.target,
        stmt.value,
        indent,
        sharedTarget.ptr,
      );
      return;
    }

    // Bit access write: var.N := value → var = (var & ~(1ULL << N)) | ((value ? 1ULL : 0ULL) << N)
    // Uses 1ULL (64-bit) to avoid UB when bit index >= 32 (e.g., LWORD.33)
    if (
      stmt.target.kind === "VariableExpression" &&
      stmt.target.fieldAccess.length > 0 &&
      /^\d+$/.test(stmt.target.fieldAccess[stmt.target.fieldAccess.length - 1]!)
    ) {
      const bitIdx =
        stmt.target.fieldAccess[stmt.target.fieldAccess.length - 1]!;
      // Build the base variable (without the bit index)
      const baseVar: VariableExpression = {
        ...stmt.target,
        fieldAccess: stmt.target.fieldAccess.slice(0, -1),
      };
      // Also trim the accessChain if present
      if (stmt.target.accessChain) {
        const trimmed = this.trimLastFieldFromAccessChain(
          stmt.target.accessChain,
        );
        if (trimmed) {
          baseVar.accessChain = trimmed;
        } else {
          delete baseVar.accessChain;
        }
      }
      const baseCode = this.generateExpression(baseVar);
      const value = this.generateExpression(stmt.value);
      this.emit(
        `${indent}${baseCode} = (${baseCode} & ~(1ULL << ${bitIdx})) | ((${value} ? 1ULL : 0ULL) << ${bitIdx});`,
      );
      return;
    }

    // EN/ENO on function call assignment:
    // result := func(EN := cond, args..., ENO => eno_var);
    // → if (cond) { result = func(args); eno_var = true; } else { eno_var = false; }
    if (
      stmt.value.kind === "FunctionCallExpression" &&
      this.hasEnEno(stmt.value.arguments)
    ) {
      const { enExpr, enoVar, filteredArgs } = this.extractEnEno(
        stmt.value.arguments,
      );
      const target = this.generateExpression(stmt.target);
      const modifiedCall: FunctionCallExpression = {
        ...stmt.value,
        arguments: filteredArgs,
      };
      const callExpr = this.generateFunctionCallExpression(modifiedCall);
      this.emitEnEnoWrapper(indent, enExpr, enoVar, (bi) => {
        this.emit(`${bi}${target} = ${callExpr};`);
      });
      return;
    }

    // VAR_EXTERNAL scalar write → lock the shared global and set its value via
    // the pointer. (Struct/array/FB-instance external writes go through
    // with_lock at their emission sites.)
    if (
      stmt.target.kind === "VariableExpression" &&
      stmt.target.fieldAccess.length === 0 &&
      sharedTarget !== undefined
    ) {
      const value = this.generateExpression(stmt.value);
      this.emit(`${indent}${sharedTarget.ptr}->write(${value});`);
      return;
    }

    const target = this.generateExpression(stmt.target);
    const value = this.generateRealOperand(
      stmt.value,
      this.inferExprType(stmt.target),
    );

    this.emit(`${indent}${target} = ${value};`);
  }

  /**
   * Emit a write to a composite / array shared global (VAR_EXTERNAL to a
   * composite VAR_GLOBAL) under the global's own mutex via with_lock. The RHS is
   * hoisted to a temp BEFORE the lock is taken so its own composite-global reads
   * (each a self-contained with_lock) release before this write's lock is
   * acquired — guaranteeing at most one global lock held at a time. Handles
   * whole-object, field/element, and bit writes (the bit read-modify-write runs
   * inside the single lock, so it is atomic). The lock compiles out on
   * non-STRUCPP_THREADED builds (the guard lives inside GlobalVar::with_lock).
   */
  private emitCompositeGlobalWrite(
    target: VariableExpression,
    valueExpr: Expression,
    indent: string,
    ptr: string,
  ): void {
    const nameUpper = target.name.toUpperCase();
    const tmp = `__gwv_${this.tempVarCounter++}`;
    const value = this.generateExpression(valueExpr);
    this.emit(`${indent}auto ${tmp} = ${value};`);

    const lastField = target.fieldAccess[target.fieldAccess.length - 1];
    const isBitWrite =
      target.fieldAccess.length > 0 && /^\d+$/.test(lastField ?? "");

    if (isBitWrite) {
      // Base without the trailing bit index, rendered on the lock lambda param.
      const baseVar: VariableExpression = {
        ...target,
        fieldAccess: target.fieldAccess.slice(0, -1),
      };
      if (target.accessChain) {
        const trimmed = this.trimLastFieldFromAccessChain(target.accessChain);
        if (trimmed) baseVar.accessChain = trimmed;
        else delete baseVar.accessChain;
      }
      const { prelude, text: lv } = this.hoistLockedIndices(() =>
        this.renderAccessTail("(*__glk)", baseVar, nameUpper),
      );
      for (const line of prelude) this.emit(`${indent}${line}`);
      this.emit(
        `${indent}${ptr}->with_lock([&](auto* __glk){ ${lv} = (${lv} & ~(1ULL << ${lastField})) | ((${tmp} ? 1ULL : 0ULL) << ${lastField}); });`,
      );
      return;
    }

    const { prelude, text: lv } = this.hoistLockedIndices(() =>
      this.renderAccessTail("(*__glk)", target, nameUpper),
    );
    for (const line of prelude) this.emit(`${indent}${line}`);
    this.emit(
      `${indent}${ptr}->with_lock([&](auto* __glk){ ${lv} = ${tmp}; });`,
    );
  }

  /**
   * Generate code for a REF= rebind. The lowering depends on the target's
   * reference kind, because the two runtime wrappers expose different APIs:
   *
   *   REFERENCE TO (IEC_REFERENCE_TO)  →  target.bind(source);
   *   REF_TO       (IEC_REF_TO)        →  target = REF(source);
   *
   * IEC_REF_TO has no bind() — it rebinds via assignment from REF()/ADR() —
   * so emitting bind() unconditionally (the old behaviour) failed to compile
   * for REF_TO targets.
   */
  private generateRefAssignStatement(
    stmt: RefAssignStatement,
    indent: string,
  ): void {
    const target = this.generateExpression(stmt.target);
    const source = this.generateExpression(stmt.source);
    const targetKind =
      stmt.target.kind === "VariableExpression"
        ? this.refAssignTargetKind(stmt.target)
        : undefined;
    if (targetKind === "ref_to") {
      this.emit(`${indent}${target} = REF(${source});`);
    } else {
      // REFERENCE_TO (and the default) rebind via bind().
      this.emit(`${indent}${target}.bind(${source});`);
    }
  }

  /**
   * The reference kind of a REF= target: a variable's own, or for a member or
   * element (`s.r`, `arr[1]`) the declared kind of what it lands on.
   */
  private refAssignTargetKind(target: VariableExpression): string | undefined {
    const nameUpper = target.name.toUpperCase();
    const hasAccess =
      target.subscripts.length > 0 ||
      target.fieldAccess.length > 0 ||
      target.isDereference ||
      (target.accessChain !== undefined && target.accessChain.length > 0);
    if (!hasAccess) return this.currentScopeVarRefKinds.get(nameUpper);
    const base = this.currentScopeVarTypeRefs.get(nameUpper);
    if (base === undefined) return undefined;
    return resolveAccessType(base, target, this.accessLookup)?.referenceKind;
  }

  /** Member and element lookups over the AST and the library FBs. */
  private readonly accessLookup: AccessLookup = {
    field: (type, field) => {
      const local = this.ast
        ? resolveFieldDeclarationUtil(type, field, this.ast)
        : undefined;
      if (local) return local;
      // A library function block: its member types come from the manifest.
      const key = `${type.toUpperCase()}.${field.toUpperCase()}`;
      const name = this.libraryFBFieldTypes.get(key);
      if (name === undefined) return undefined;
      const kind = this.libraryFBFieldTypeRefs.get(key)?.referenceKind;
      return { type: { name, referenceKind: kind ?? "none" } };
    },
    arrayElement: (type) =>
      this.ast ? resolveArrayElementAccessType(type, this.ast) : undefined,
  };

  /**
   * Generate code for an external code pragma.
   * The code content is emitted AS-IS to the output.
   */
  private generateExternalCodePragma(
    pragma: ExternalCodePragma,
    indent: string,
  ): void {
    // Split the code into lines and emit each with proper indentation
    const lines = pragma.code.split(/\r?\n/);
    for (const line of lines) {
      // Emit the line with base indentation
      // The code is emitted AS-IS, but we add the base indent for consistency
      if (line.trim() === "") {
        this.emit("");
      } else {
        this.emit(`${indent}${line}`);
      }
    }
  }

  // ===========================================================================
  // Control Flow Statement Generation (Phase 3.2)
  // ===========================================================================

  /**
   * Generate code for an IF statement.
   * ST: IF/ELSIF/ELSE → C++: if/else if/else
   */
  private generateIfStatement(stmt: IfStatement, indent: string): void {
    const ifLine = this.currentLine;
    this.emit(`${indent}if (${this.generateExpression(stmt.condition)}) {`);
    this.recordLineMapping(stmt.sourceSpan.startLine, ifLine);
    this.generateStatements(stmt.thenStatements, indent + this.options.indent);

    let nested = 0;
    for (const elsif of stmt.elsifClauses) {
      const inner = indent + this.options.indent.repeat(nested);
      this.emitLineDirective(elsif.sourceSpan.startLine);
      const condition = this.generateCapturingTemps(elsif.condition);
      const elsifLine = this.currentLine;
      if (condition.temps.length > 0) {
        this.emit(`${inner}} else {`);
        nested++;
        const body = indent + this.options.indent.repeat(nested);
        for (const t of condition.temps) this.emit(`${body}${t}`);
        this.emit(`${body}if (${condition.code}) {`);
        this.recordLineMapping(elsif.sourceSpan.startLine, elsifLine);
        this.generateStatements(elsif.statements, body + this.options.indent);
      } else {
        this.emit(`${inner}} else if (${condition.code}) {`);
        this.recordLineMapping(elsif.sourceSpan.startLine, elsifLine);
        this.generateStatements(elsif.statements, inner + this.options.indent);
      }
    }
    const tail = indent + this.options.indent.repeat(nested);

    if (stmt.elseStatements.length > 0) {
      // Map ELSE to the `} else {` line. Use endLine-1 as an approximation
      // for the ELSE keyword line (one line before END_IF).
      // The ELSE doesn't have its own AST node, so we derive from context.
      let elseStLine: number | undefined;
      if (stmt.elsifClauses.length > 0) {
        elseStLine =
          stmt.elsifClauses[stmt.elsifClauses.length - 1]!.sourceSpan.endLine +
          1;
      } else if (stmt.thenStatements.length > 0) {
        elseStLine =
          stmt.thenStatements[stmt.thenStatements.length - 1]!.sourceSpan
            .endLine + 1;
      }
      if (elseStLine !== undefined) {
        this.emitLineDirective(elseStLine);
      }
      const elseLine = this.currentLine;
      this.emit(`${tail}} else {`);
      if (elseStLine !== undefined) {
        this.recordLineMapping(elseStLine, elseLine);
      }
      this.generateStatements(stmt.elseStatements, tail + this.options.indent);
    }

    this.emitLineDirective(stmt.sourceSpan.endLine);
    const closingLine = this.currentLine;
    this.emit(`${tail}}`);
    this.recordLineMapping(stmt.sourceSpan.endLine, closingLine);
    for (let n = nested; n > 0; n--) {
      this.emit(`${indent}${this.options.indent.repeat(n - 1)}}`);
    }
  }

  /**
   * Generate code for a CASE statement.
   * ST: CASE/OF → C++: switch/case with range expansion
   */
  private generateCaseStatement(stmt: CaseStatement, indent: string): void {
    const switchLine = this.currentLine;
    this.emit(`${indent}switch (${this.generateExpression(stmt.selector)}) {`);
    this.recordLineMapping(stmt.sourceSpan.startLine, switchLine);
    const innerIndent = indent + this.options.indent;
    const bodyIndent = innerIndent + this.options.indent;

    for (const caseElement of stmt.cases) {
      this.emitLineDirective(caseElement.sourceSpan.startLine);
      const caseLabelLine = this.currentLine;
      for (const label of caseElement.labels) {
        if (label.end) {
          // Range: expand to individual case labels
          const startVal = this.evaluateLiteralInt(label.start);
          const endVal = this.evaluateLiteralInt(label.end);
          if (startVal !== undefined && endVal !== undefined) {
            for (let i = startVal; i <= endVal; i++) {
              this.emit(`${innerIndent}case ${i}:`);
            }
          } else {
            // Fallback: emit as comment with expression
            this.emit(
              `${innerIndent}case ${this.generateExpression(label.start)}: // range to ${this.generateExpression(label.end)}`,
            );
          }
        } else {
          this.emit(
            `${innerIndent}case ${this.generateExpression(label.start)}:`,
          );
        }
      }
      this.recordLineMapping(caseElement.sourceSpan.startLine, caseLabelLine);
      this.generateStatements(caseElement.statements, bodyIndent);
      this.emit(`${bodyIndent}break;`);
    }

    if (stmt.elseStatements.length > 0) {
      this.emit(`${innerIndent}default:`);
      this.generateStatements(stmt.elseStatements, bodyIndent);
      this.emit(`${bodyIndent}break;`);
    }

    this.emitLineDirective(stmt.sourceSpan.endLine);
    const closingLine = this.currentLine;
    this.emit(`${indent}}`);
    this.recordLineMapping(stmt.sourceSpan.endLine, closingLine);
  }

  /**
   * Generate code for a FOR statement.
   * ST: FOR i := start TO end BY step DO → C++: for (i = start; i <= end; i += step)
   */
  private generateForStatement(stmt: ForStatement, indent: string): void {
    // In function bodies, the control variable may be the function name (IEC ST return variable)
    let varName = stmt.controlVariable;
    if (
      this.currentFunctionName &&
      varName.toUpperCase() === this.currentFunctionName.toUpperCase()
    ) {
      varName = `${this.currentFunctionName}_result`;
    }
    const start = this.generateExpression(stmt.start);
    const end = this.generateExpression(stmt.end);

    const forLine = this.currentLine;
    if (stmt.step) {
      const stepExpr = this.generateExpression(stmt.step);
      // Determine direction from step when it's a literal
      const stepVal = this.evaluateLiteralInt(stmt.step);
      if (stepVal !== undefined && stepVal < 0) {
        this.emit(
          `${indent}for (${varName} = ${start}; ${varName} >= ${end}; ${varName} += ${stepExpr}) {`,
        );
      } else {
        this.emit(
          `${indent}for (${varName} = ${start}; ${varName} <= ${end}; ${varName} += ${stepExpr}) {`,
        );
      }
    } else {
      // Default step is 1, ascending
      this.emit(
        `${indent}for (${varName} = ${start}; ${varName} <= ${end}; ${varName}++) {`,
      );
    }
    this.recordLineMapping(stmt.sourceSpan.startLine, forLine);

    const exitLabel = {
      name: `__strucpp_loop_exit_${this.loopExitLabelCounter++}`,
      used: false,
    };
    this.loopExitLabelStack.push(exitLabel);
    this.generateStatements(stmt.body, indent + this.options.indent);
    this.loopExitLabelStack.pop();
    this.emitLineDirective(stmt.sourceSpan.endLine);
    const closingLine = this.currentLine;
    this.emit(`${indent}}`);
    if (exitLabel.used) this.emit(`${indent}${exitLabel.name}: ;`);
    this.recordLineMapping(stmt.sourceSpan.endLine, closingLine);
  }

  /**
   * Generate code for a WHILE statement.
   * ST: WHILE condition DO → C++: while (condition)
   */
  private generateWhileStatement(stmt: WhileStatement, indent: string): void {
    const whileLine = this.currentLine;
    this.emit(`${indent}while (${this.generateExpression(stmt.condition)}) {`);
    this.recordLineMapping(stmt.sourceSpan.startLine, whileLine);
    const exitLabel = {
      name: `__strucpp_loop_exit_${this.loopExitLabelCounter++}`,
      used: false,
    };
    this.loopExitLabelStack.push(exitLabel);
    this.generateStatements(stmt.body, indent + this.options.indent);
    this.loopExitLabelStack.pop();
    this.emitLineDirective(stmt.sourceSpan.endLine);
    const closingLine = this.currentLine;
    this.emit(`${indent}}`);
    if (exitLabel.used) this.emit(`${indent}${exitLabel.name}: ;`);
    this.recordLineMapping(stmt.sourceSpan.endLine, closingLine);
  }

  /**
   * Generate code for a REPEAT statement.
   * ST: REPEAT ... UNTIL condition → C++: do { ... } while (!(condition))
   */
  private generateRepeatStatement(stmt: RepeatStatement, indent: string): void {
    const condition = this.generateCapturingTemps(stmt.condition);
    for (const t of condition.temps) this.emit(`${indent}${t}`);
    const doLine = this.currentLine;
    this.emit(`${indent}do {`);
    this.recordLineMapping(stmt.sourceSpan.startLine, doLine);
    const exitLabel = {
      name: `__strucpp_loop_exit_${this.loopExitLabelCounter++}`,
      used: false,
    };
    this.loopExitLabelStack.push(exitLabel);
    this.generateStatements(stmt.body, indent + this.options.indent);
    this.loopExitLabelStack.pop();
    this.emitLineDirective(stmt.sourceSpan.endLine);
    const untilLine = this.currentLine;
    this.emit(`${indent}} while (!(${condition.code}));`);
    if (exitLabel.used) this.emit(`${indent}${exitLabel.name}: ;`);
    this.recordLineMapping(stmt.sourceSpan.endLine, untilLine);
  }

  /**
   * Generate code for a RETURN statement.
   * In functions: return functionName_result;
   * In programs/FBs: return;
   */
  private generateReturnStatement(indent: string): void {
    if (this.currentFunctionName) {
      this.emit(`${indent}return ${this.currentFunctionName}_result;`);
    } else {
      this.emit(`${indent}return;`);
    }
  }

  /**
   * Evaluate an expression as a literal integer value (for CASE ranges and FOR step direction).
   * Returns undefined if the expression is not a compile-time integer constant.
   */
  private evaluateLiteralInt(expr: Expression): number | undefined {
    if (expr.kind === "LiteralExpression" && expr.literalType === "INT") {
      return typeof expr.value === "number"
        ? expr.value
        : parseInt(String(expr.value), 10);
    }
    if (
      expr.kind === "UnaryExpression" &&
      expr.operator === "-" &&
      expr.operand.kind === "LiteralExpression"
    ) {
      const val = this.evaluateLiteralInt(expr.operand);
      return val !== undefined ? -val : undefined;
    }
    return undefined;
  }

  /**
   * Generate code for a list of statements.
   */
  private generateStatements(
    stmts: Statement[],
    indent: string = "    ",
  ): void {
    for (const stmt of stmts) {
      this.generateStatement(stmt, indent);
    }
  }

  // ===========================================================================
  // Expression Generation (Phase 3.1)
  // ===========================================================================

  /**
   * Generate C++ code for an expression.
   * Returns the C++ expression as a string.
   *
   * IEC 61131-3 evaluates operands left to right, while C++ leaves the order of operands and arguments unspecified.
   * Inside statements, an expression holding two or more calls that may have side effects (see
   * {@link sequencedCalls}) is emitted as an immediately invoked lambda that evaluates those calls into temporaries
   * in source order, inner calls first, and then the expression over the temporaries.
   */
  protected generateExpression(expr: Expression): string {
    const temp = this.callTemporaries.get(expr);
    if (temp !== undefined) return temp;
    if (this.statementDepth > 0 && this.callTemporaries.size === 0) {
      const all = this.sequencedCalls(expr);
      const calls = all.filter((c) => c !== expr);
      if (calls.length >= 2)
        return this.generateSequencedExpression(expr, calls);
      if (
        (calls.length === 1 || this.assignedValues.has(expr)) &&
        all.some((c) => this.mayCopyStringArgument(c))
      )
        return this.generateSequencedExpression(expr, all);
    }
    return this.generateExpressionNode(expr);
  }

  /**
   * Whether a call may bind a STRING / WSTRING VAR_IN_OUT or VAR_OUTPUT argument through a copy, written back when
   * the full expression ends: any argument not known to be a variable of at least the parameter's length.
   */
  private mayCopyStringArgument(call: Expression): boolean {
    const varBlocks = this.calleeVarBlocks(call);
    if (
      varBlocks === undefined ||
      (call.kind !== "FunctionCallExpression" &&
        call.kind !== "MethodCallExpression")
    )
      return false;
    const params = declaredCallParams(varBlocks);
    const { slots } = bindCallArguments(
      params,
      stripEnEno([...call.arguments]),
      call.sourceSpan,
      { calleeLabel: "" },
    );
    return params.some((param, i) => {
      const arg = slots[i];
      if (param.direction === "input" || arg === undefined) return false;
      const binding = this.stringParamBinding(param.declaration.type);
      return (
        binding !== undefined &&
        !this.holdsStringLength(arg.value, binding.length)
      );
    });
  }

  /** Variable blocks of the function or method a call expression calls, when known. */
  private calleeVarBlocks(call: Expression): readonly VarBlock[] | undefined {
    if (call.kind === "MethodCallExpression") {
      return this.findMethodDecl(
        this.methodCallObjectType(call.object),
        call.methodName,
      )?.varBlocks;
    }
    if (call.kind !== "FunctionCallExpression") return undefined;
    const ownMethod =
      this.currentFBName !== undefined
        ? this.findMethodDecl(this.currentFBName, call.functionName)
        : undefined;
    return (
      ownMethod?.varBlocks ??
      this.functionVarBlocks(call.functionName.toUpperCase())
    );
  }

  /** A string length as a number: a literal, or a global constant's value; undefined when unknown. */
  private numericStringLength(length: number | string): number | undefined {
    if (typeof length === "number") return length;
    if (/^\d+$/.test(length)) return Number(length);
    return (
      this.options.globalConstants[length] ??
      this.options.globalConstants[length.toUpperCase()]
    );
  }

  /** Whether `expr` is a plain STRING / WSTRING variable whose declared length is known to be at least `length`. */
  private holdsStringLength(expr: Expression, length: string): boolean {
    const needed = this.numericStringLength(length);
    if (
      needed === undefined ||
      expr.kind !== "VariableExpression" ||
      this.stringRefParam(expr) !== undefined ||
      expr.isDereference ||
      expr.subscripts.length > 0 ||
      expr.fieldAccess.length > 0
    )
      return false;
    const type = this.currentScopeVarTypeRefs.get(expr.name.toUpperCase());
    if (
      type === undefined ||
      type.arrayDimensions !== undefined ||
      (type.referenceKind !== undefined && type.referenceKind !== "none") ||
      !/^W?STRING$/i.test(type.name)
    )
      return false;
    const held = this.numericStringLength(type.maxLength ?? 254);
    return held !== undefined && held >= needed;
  }

  /**
   * A plain name that is one of the callee's constants while a method default is generated: the constant's own
   * initializer (or its type's default), resolved in the callee in turn. Undefined for any other expression.
   */
  private calleeConstant(expr: VariableExpression): string | undefined {
    const scope = this.calleeConstants;
    if (
      scope === undefined ||
      expr.subscripts.length > 0 ||
      expr.fieldAccess.length > 0 ||
      expr.isDereference
    )
      return undefined;
    const name = expr.name.toUpperCase();
    const decl = scope.values.get(name);
    if (decl === undefined || scope.active.has(name)) return undefined;
    if (decl.initialValue === undefined)
      return this.getTypeDefaultValue(decl.type.name);
    scope.active.add(name);
    try {
      return `(${this.generateExpression(decl.initialValue)})`;
    } finally {
      scope.active.delete(name);
    }
  }

  /** `[&]() { auto __seqN = call; ...; return expr; }()` with the calls in the given order. */
  private generateSequencedExpression(
    expr: Expression,
    calls: Expression[],
  ): string {
    const lines: string[] = [];
    try {
      for (const call of calls) {
        const code = this.generateExpressionNode(call);
        const name = `__seq${++this.sequenceCounter}`;
        lines.push(`auto ${name} = ${code};`);
        this.callTemporaries.set(call, name);
      }
      const body =
        this.callTemporaries.get(expr) ?? this.generateExpressionNode(expr);
      return `[&]() { ${lines.join(" ")} return ${body}; }()`;
    } finally {
      this.callTemporaries.clear();
    }
  }

  /**
   * Calls in `expr` that may have side effects, in evaluation order: left to right, a call's arguments (and object)
   * before the call. User functions, methods and calls through THIS/SUPER count; standard functions and conversions,
   * which have none, do not.
   */
  private sequencedCalls(expr: Expression): Expression[] {
    const out: Expression[] = [];
    const visit = (e: Expression | undefined): void => {
      if (e === undefined) return;
      switch (e.kind) {
        case "BinaryExpression":
          visit(e.left);
          visit(e.right);
          return;
        case "UnaryExpression":
          visit(e.operand);
          return;
        case "ParenthesizedExpression":
          visit(e.expression);
          return;
        case "RefExpression":
        case "DrefExpression":
          visit(e.operand);
          return;
        case "NewExpression":
          visit(e.arraySize);
          return;
        case "ArrayLiteralExpression":
          e.elements.forEach(visit);
          return;
        case "VariableExpression":
          e.subscripts.forEach(visit);
          for (const step of e.accessChain ?? [])
            if (step.kind === "subscript") step.indices.forEach(visit);
          return;
        case "MethodCallExpression":
          visit(e.object);
          e.arguments.forEach((a) => visit(a.value));
          out.push(e);
          return;
        case "FunctionCallExpression": {
          visit(e.instance);
          e.arguments.forEach((a) => visit(a.value));
          const upper = e.functionName.toUpperCase();
          const pure =
            this.stdRegistry.lookup(upper) !== undefined ||
            this.stdRegistry.resolveConversion(upper) !== undefined ||
            this.resolveEnumConversion(upper) !== undefined;
          if (!pure) out.push(e);
          return;
        }
        default:
          return;
      }
    };
    visit(expr);
    return out;
  }

  private generateExpressionNode(expr: Expression): string {
    switch (expr.kind) {
      case "LiteralExpression":
        return this.generateLiteralExpression(expr);
      case "VariableExpression":
        return (
          this.calleeConstant(expr) ?? this.generateVariableExpression(expr)
        );
      case "BinaryExpression":
        return this.generateBinaryExpression(expr);
      case "UnaryExpression":
        return this.generateUnaryExpression(expr);
      case "ParenthesizedExpression":
        return `(${this.generateExpression(expr.expression)})`;
      case "FunctionCallExpression":
        return this.generateFunctionCallExpression(expr);
      case "MethodCallExpression":
        return this.generateMethodCallExpression(expr);
      case "RefExpression":
        return `REF(${this.generateExpression(expr.operand)})`;
      case "DrefExpression":
        return `${this.generateExpression(expr.operand)}.deref()`;
      case "NewExpression": {
        const cppType = this.typeCodeGen.mapTypeToCpp(expr.allocationType.name);
        if (expr.arraySize) {
          return `strucpp::iec_new_array<${cppType}>(${this.generateExpression(expr.arraySize)})`;
        }
        return `strucpp::iec_new<${cppType}>()`;
      }
      case "ArrayLiteralExpression": {
        const elements = expr.elements.map((e) => this.generateExpression(e));
        return `{${elements.join(", ")}}`;
      }
      case "StructInitializerExpression":
        // A structure initializer needs the target's C++ type, which only a
        // declaration supplies — declarations route through
        // `generateInitializer` instead. It is not an expression IEC allows in a
        // statement either, and the analyzer rejects it there
        // (`validateStructInitializerPlacement`), so this is unreachable for any
        // unit that got past semantic analysis. Loud rather than silent: the
        // previous `return "{}"` value-initialised, which discarded every
        // element the initializer named and produced no diagnostic anywhere.
        throw new Error(
          `Internal error: structure initializer at ${expr.sourceSpan.startLine}:` +
            `${expr.sourceSpan.startCol} reached expression codegen, where the ` +
            `target type is unknown. It is only valid as a declaration's initial value.`,
        );
    }
  }

  /**
   * Generate C++ for a literal expression.
   */
  private generateLiteralExpression(expr: LiteralExpression): string {
    // Handle typed literals: BYTE#255 → static_cast<IEC_BYTE>(255)
    if (expr.typePrefix) {
      const cppType = `IEC_${expr.typePrefix}`;
      const hashIdx = expr.rawValue.indexOf("#");
      const valuePart = expr.rawValue.substring(hashIdx + 1);
      // An integer payload goes through the exact lowering too — `LINT#<64-bit>`
      // must not round, and `INT#0010` must not become a C++ octal constant.
      const cppValue =
        expr.literalType === "INT"
          ? formatIntegerLiteral(valuePart, expr.value as number)
          : iecBaseToCppLiteral(valuePart);
      return `static_cast<${cppType}>(${cppValue})`;
    }

    switch (expr.literalType) {
      case "BOOL":
        return expr.value === true ||
          expr.value === "TRUE" ||
          expr.rawValue?.toUpperCase() === "TRUE"
          ? "true"
          : "false";
      case "INT": {
        return formatIntegerLiteral(expr.rawValue, expr.value as number);
      }
      case "REAL": {
        const str = String(expr.value);
        // Ensure real literals have a decimal point (but not for scientific notation)
        return str.includes(".") || /[eE]/.test(str) ? str : str + ".0";
      }
      case "STRING": {
        // rawValue includes surrounding single quotes: 'hello' → strip them
        const inner = expr.rawValue.replace(/^'|'$/g, "");
        const escaped = translateIECString(inner);
        return `"${escaped}"`;
      }
      case "WSTRING": {
        // IEC WSTRING literals are double-quoted in source; strip either
        // form for safety. The C++ prefix is `u` (char16_t), not `L`
        // (wchar_t — wchar_t is 32-bit on Linux/AVR, so L"…" wouldn't
        // bind to IECWStringVar's char16_t* constructor).
        const wInner = expr.rawValue.replace(/^["']|["']$/g, "");
        const wEscaped = translateIECString(wInner);
        return `u"${wEscaped}"`;
      }
      case "TIME": {
        const timeVal = parseTimeLiteral(String(expr.value));
        return `${timeVal.nanoseconds}LL`;
      }
      case "DATE":
        // DATE: int64 days since Unix epoch (UTC).  `iec_date.hpp`
        // stores DATE as days (see `DT_FROM_DATE_AND_TOD`'s
        // `iec_unwrap(date) * DT_NS_PER_DAY` math).  Lowering to ns
        // here would break every conversion / arithmetic helper.
        return `${parseDateLiteralToDays(String(expr.value))}LL`;
      case "TIME_OF_DAY":
        // TOD: int64 nanoseconds since midnight.
        return `${parseTodLiteralToNs(String(expr.value))}LL`;
      case "DATE_AND_TIME":
        // DT: int64 nanoseconds since Unix epoch (UTC).
        return `${parseDtLiteralToNs(String(expr.value))}LL`;
      case "NULL":
        return "IEC_NULL";
      default:
        return String(expr.value);
    }
  }

  /**
   * Generate C++ for a variable expression.
   */
  private generateVariableExpression(expr: VariableExpression): string {
    const nameUpper = expr.name.toUpperCase();

    const stringRef = this.stringRefParam(expr);
    if (stringRef !== undefined) {
      return this.referenceTargets.has(expr) ? stringRef : `${stringRef}.get()`;
    }

    if (expr.instancePath !== undefined) {
      const access = this.generateInstancePathRead(expr, expr.instancePath);
      if (access !== undefined) return access;
    }

    // Composite shared global (struct / array / function-block) accessed in a
    // body: reach its canonical value directly through the GlobalVar pointer
    // (`g->value` / `g->value.field` / `g->value.field.N`). The per-global mutex
    // is intentionally bypassed for composites — they are shared within a single
    // (bus-cycle) task, e.g. a SoftMotion AXIS_REF_SM3 driven by its bridge and
    // the MC_* blocks in the same scan. Cross-task composite sharing (needing a
    // lock spanning a whole field/call access) remains a follow-up. The base is
    // set to `g->value` below (see the `result` assignment); field/subscript/bit
    // access then builds on it.

    // VAR_EXTERNAL scalar read → lock the shared global and return its value.
    // read() yields the real IEC type, so it stays deduction-friendly in
    // std-lib templates (NOT/ADD/...). Composite externals use `->value`
    // directly (handled at the base below), not read().
    const shared = expr.isDereference
      ? undefined
      : this.sharedGlobalPointer(expr.name);
    if (
      shared !== undefined &&
      !shared.composite &&
      expr.fieldAccess.length === 0
    ) {
      return `${shared.ptr}->read()`;
    }

    // Composite / array shared-global READ (VAR_EXTERNAL to a composite
    // VAR_GLOBAL). Take the global's own mutex and read the canonical value
    // directly through with_lock — a field/element read copies only that
    // sub-value, never the whole struct. The lock lives inside
    // GlobalVar::with_lock (compiled out when not STRUCPP_THREADED). Indices
    // are evaluated before the lock, so no other global's lock nests in it.
    if (shared !== undefined) {
      const { prelude, text: inner } = this.hoistLockedIndices(() =>
        this.renderAccessTail("(*__glk)", expr, nameUpper),
      );
      return this.withIndexPrelude(
        prelude,
        `${shared.ptr}->with_lock([&](auto* __glk){ return ${inner}; })`,
      );
    }

    // Handle THIS reference
    if (nameUpper === "THIS") {
      // THIS^ (dereference) with no field access → (*this)
      if (expr.isDereference && expr.fieldAccess.length === 0) {
        return "(*this)";
      }
      const chain = expr.accessChain ?? [];
      const first = chain[0];
      if (
        first?.kind === "field" &&
        chain.some((step) => step.kind !== "field")
      ) {
        const fromMember: VariableExpression = {
          ...expr,
          name: first.name,
          fieldAccess: expr.fieldAccess.slice(1),
          isDereference: false,
          accessChain: chain.slice(1),
        };
        return `this->${this.generateVariableExpression(fromMember)}`;
      }
      // THIS.member or THIS^.member → this->member
      // Check if last field is a property → this->get_Prop()
      let result = "this->";
      if (expr.fieldAccess.length > 0) {
        let currentType = this.currentFBName;
        for (let i = 0; i < expr.fieldAccess.length; i++) {
          const field = expr.fieldAccess[i]!;
          const isLast = i === expr.fieldAccess.length - 1;
          if (isLast) {
            const propName = this.resolvePropertyName(currentType, field);
            if (propName) {
              result += `get_${propName}()`;
              return result;
            }
          }
          const fieldType = this.resolveMemberType(currentType, field);
          const fieldCppName = this.needsFieldMangling(
            field,
            fieldType,
            currentType,
          )
            ? `${field}_`
            : field;
          if (i > 0) result += ".";
          result += fieldCppName;
          if (!isLast) {
            currentType = fieldType;
          }
        }
      }
      return result;
    }

    // Handle SUPER reference → BaseClass::member
    // Check if last field is a property → BaseClass::get_Prop()
    if (nameUpper === "SUPER" && this.currentFBExtends) {
      let result = `${this.currentFBExtends}::`;
      if (expr.fieldAccess.length > 0) {
        let currentType: string | undefined = this.currentFBExtends;
        for (let i = 0; i < expr.fieldAccess.length; i++) {
          const field = expr.fieldAccess[i]!;
          const isLast = i === expr.fieldAccess.length - 1;
          if (isLast) {
            const propName = this.resolvePropertyName(currentType, field);
            if (propName) {
              result += `get_${propName}()`;
              return result;
            }
          }
          const fieldType = this.resolveMemberType(currentType, field);
          const fieldCppName = this.needsFieldMangling(
            field,
            fieldType,
            currentType,
          )
            ? `${field}_`
            : field;
          if (i > 0) result += ".";
          result += fieldCppName;
          if (!isLast) {
            currentType = fieldType;
          }
        }
      }
      return result;
    }

    // In function/method bodies, references to the function/method name redirect to the result variable
    let result: string;
    if (
      this.currentFunctionName &&
      nameUpper === this.currentFunctionName.toUpperCase()
    ) {
      result = `${this.currentFunctionName}_result`;
    } else {
      // Check for VAR_INST name mangling
      const mangledName = this.varInstMangledNames.get(nameUpper);
      if (mangledName) {
        result = mangledName;
      } else {
        // Check for member name collision mangling (SENSOR SENSOR → SENSOR SENSOR_)
        const memberMangled = this.memberMangledNames.get(nameUpper);
        if (memberMangled) {
          result = memberMangled;
        } else {
          result = this.resolveVariableBaseName(expr.name);
        }
      }
    }

    // Bare enum member: Stopped → Irrigation_State::Stopped
    // Only qualify if the name is NOT a declared variable in the current scope
    // (a local variable named RED should not be rewritten as Color::RED).
    const enumEntry = this.enumMemberToType.get(nameUpper);
    if (
      enumEntry?.typeName &&
      !this.currentScopeVarTypes.has(nameUpper) &&
      expr.fieldAccess.length === 0 &&
      (!expr.accessChain || expr.accessChain.length === 0)
    ) {
      return `${enumEntry.typeName}::${expr.name}`;
    }

    // Enum qualified access: TrafficState.RED → TrafficState::RED
    if (this.enumTypeMembers.has(nameUpper)) {
      if (
        expr.accessChain &&
        expr.accessChain.length === 1 &&
        expr.accessChain[0]!.kind === "field"
      ) {
        return `${expr.name}::${expr.accessChain[0]!.name}`;
      }
      if (expr.fieldAccess.length === 1) {
        return `${expr.name}::${expr.fieldAccess[0]}`;
      }
    }

    return this.renderAccessTail(result, expr, nameUpper);
  }

  /** C++ value type of an external instance path's leaf, as passed to `external_read` / `external_write`. */
  private instancePathLeafCpp(ref: InstancePathRef): string {
    const leaf = ref.leaf;
    if (leaf === undefined) {
      throw new Error(
        `Internal error: instance path '${ref.path}' has no leaf type.`,
      );
    }
    return this.mapVarTypeToCpp(leaf.type, leaf.maxLength);
  }

  /**
   * Read of an instance path or of a global reached from an `instance_paths` POU: a host call in external mode, the
   * program instance's member through the configuration object or the configuration global's canonical value
   * otherwise. Undefined for a top-level global in the default mode, which compiles as any other variable. Throws in
   * external mode for an access the analyzer gave no id, which has no storage in this unit.
   */
  private generateInstancePathRead(
    expr: VariableExpression,
    ref: InstancePathRef,
  ): string | undefined {
    if (ref.id < 0 && this.externalInstancePaths) {
      throw new Error(
        `Internal error: '${ref.path}' has no external id with externalInstancePaths.`,
      );
    }
    if (ref.id >= 0) {
      const read = `strucpp::external_read<${this.instancePathLeafCpp(ref)}>(${ref.id})`;
      return ref.bit === undefined
        ? read
        : `((static_cast<uint64_t>(${read}) >> ${ref.bit}) & 1)`;
    }
    const tail = (expr.accessChain ?? []).slice(ref.consumed);
    const rootTypeName = ref.rootType.name;
    if (ref.kind === "instance" && ref.instance !== undefined) {
      const member = this.needsFieldMangling(
        ref.variable,
        rootTypeName,
        ref.programType,
      )
        ? `${ref.variable}_`
        : ref.variable;
      const base = `::${CONFIG_GLOBAL_NAME}.${ref.instance}.${member}`;
      return this.generateAccessChain(base, tail, ref.variable, rootTypeName);
    }
    if (ref.globalScope === "configuration") {
      if (ref.byReference === true)
        return this.generateAccessChain(
          `${ref.variable}.value`,
          tail,
          ref.variable,
          rootTypeName,
        );
      if (tail.length === 0 && isScalarGlobal(ref.rootType))
        return `${ref.variable}.read()`;
      const { prelude, text: inner } = this.hoistLockedIndices(() =>
        this.generateAccessChain("(*__glk)", tail, ref.variable, rootTypeName),
      );
      return this.withIndexPrelude(
        prelude,
        `${ref.variable}.with_lock([&](auto* __glk){ return ${inner}; })`,
      );
    }
    return undefined;
  }

  /**
   * Stores `source` (rendered C++) in a configuration global reached from an `instance_paths` POU in the default
   * mode, under the global's lock as VAR_EXTERNAL does: `write()` for a whole scalar, `with_lock` otherwise, with the
   * value computed before the lock is taken. False for any other target.
   */
  private emitConfigurationGlobalStore(
    target: Expression,
    source: string,
    indent: string,
  ): boolean {
    if (target.kind !== "VariableExpression") return false;
    const ref = target.instancePath;
    if (ref === undefined || ref.id >= 0) return false;
    if (ref.globalScope !== "configuration") return false;
    const tail = (target.accessChain ?? []).slice(ref.consumed);
    const name = ref.variable;
    const typeName = ref.rootType.name;
    if (tail.length === 0 && isScalarGlobal(ref.rootType)) {
      this.emit(`${indent}${name}.write(${source});`);
      return true;
    }
    const tmp = `__gwv_${this.tempVarCounter++}`;
    this.emit(`${indent}auto ${tmp} = ${source};`);
    const last = tail[tail.length - 1];
    if (last?.kind === "field" && /^\d+$/.test(last.name)) {
      const { prelude, text: lv } = this.hoistLockedIndices(() =>
        this.generateAccessChain("(*__glk)", tail.slice(0, -1), name, typeName),
      );
      for (const line of prelude) this.emit(`${indent}${line}`);
      this.emit(
        `${indent}${name}.with_lock([&](auto* __glk){ ${lv} = (${lv} & ~(1ULL << ${last.name})) | ((${tmp} ? 1ULL : 0ULL) << ${last.name}); });`,
      );
      return true;
    }
    const { prelude, text: lv } = this.hoistLockedIndices(() =>
      this.generateAccessChain("(*__glk)", tail, name, typeName),
    );
    for (const line of prelude) this.emit(`${indent}${line}`);
    this.emit(
      `${indent}${name}.with_lock([&](auto* __glk){ ${lv} = ${tmp}; });`,
    );
    return true;
  }

  /** `strucpp::external_write` of an instance path or global; a bit write reads, merges and writes the whole value. */
  private emitInstancePathWrite(
    ref: InstancePathRef,
    valueExpr: Expression,
    indent: string,
  ): void {
    const cppType = this.instancePathLeafCpp(ref);
    const leafType = ref.leaf?.type ?? "";
    if (ref.bit === undefined) {
      const value = this.generateRealOperand(valueExpr, leafType);
      this.emit(
        `${indent}strucpp::external_write<${cppType}>(${ref.id}, ${value});`,
      );
      return;
    }
    const value = this.generateExpression(valueExpr);
    const raw = this.typeCodeGen.mapTypeToCpp(leafType);
    const current = `static_cast<uint64_t>(strucpp::external_read<${cppType}>(${ref.id}))`;
    this.emit(
      `${indent}strucpp::external_write<${cppType}>(${ref.id}, static_cast<${raw}>((${current} & ~(1ULL << ${ref.bit})) | ((${value} ? 1ULL : 0ULL) << ${ref.bit})));`,
    );
  }

  /**
   * Subscript index. Inside {@link hoistLockedIndices}, an index that is not a plain name or literal is stored in a
   * temp declared before the lock, so evaluating it never takes another global's lock while that one is held.
   */
  private renderIndex(idx: Expression): string {
    const hoist = this.lockedIndices;
    this.lockedIndices = undefined;
    let text: string;
    try {
      text = this.generateExpression(idx);
    } finally {
      this.lockedIndices = hoist;
    }
    if (hoist === undefined || /^[\w.]+$/.test(text)) return text;
    const tmp = `__gix_${this.tempVarCounter++}`;
    hoist.push(`auto ${tmp} = ${text};`);
    return tmp;
  }

  /** Renders an access tail that runs under a global's lock; `prelude` declares its hoisted indices. */
  private hoistLockedIndices(render: () => string): {
    prelude: string[];
    text: string;
  } {
    const outer = this.lockedIndices;
    const prelude: string[] = [];
    this.lockedIndices = prelude;
    try {
      return { prelude, text: render() };
    } finally {
      this.lockedIndices = outer;
    }
  }

  /** A locked expression preceded by its hoisted index declarations, as one immediately invoked lambda. */
  private withIndexPrelude(prelude: readonly string[], expr: string): string {
    return prelude.length === 0
      ? expr
      : `[&]{ ${prelude.join(" ")} return ${expr}; }()`;
  }

  /**
   * Render an expression's access chain (subscripts / field access / bit access /
   * dereference) onto a given base string. Factored out of
   * generateVariableExpression so the same access logic can be rendered onto a
   * different base — e.g. `(*p)` inside a composite shared-global `with_lock`
   * lambda.
   */
  private renderAccessTail(
    base: string,
    expr: VariableExpression,
    nameUpper: string,
  ): string {
    let result = base;

    // Use ordered access chain when available (preserves interleaving)
    if (expr.accessChain && expr.accessChain.length > 0) {
      return this.generateAccessChain(result, expr.accessChain, nameUpper);
    }

    // Legacy path: flat subscripts/fieldAccess/dereference (no interleaving)
    // Subscripts (array access). Use the bounds-checked .at() accessor (1D and
    // 2D+) so an out-of-range index raises a clean fault — throw on exception
    // targets (caught by the runtime, stops the faulting task), or
    // iec_runtime_fault(ArrayBounds) on -fno-exceptions MCU targets — instead of
    // the unchecked operator[]/operator() that silently corrupts memory.
    if (expr.subscripts.length > 1) {
      const args = expr.subscripts.map((sub) => this.renderIndex(sub));
      result += `.at(${args.join(", ")})`;
    } else {
      for (const sub of expr.subscripts) {
        result += `.at(${this.renderIndex(sub)})`;
      }
    }

    // Field access (struct members) — detect property reads and bit access on last field
    if (expr.fieldAccess.length > 0) {
      let currentType = this.currentScopeVarTypes.get(nameUpper);
      for (let i = 0; i < expr.fieldAccess.length; i++) {
        const field = expr.fieldAccess[i]!;
        const isLast = i === expr.fieldAccess.length - 1;
        // Bit access: numeric field like .0, .15, .31 → ((var >> N) & 1)
        if (/^\d+$/.test(field)) {
          result = `((static_cast<uint64_t>(${result}) >> ${field}) & 1)`;
          continue;
        }
        if (isLast) {
          const propName = this.resolvePropertyName(currentType, field);
          if (propName) {
            result += `${this.memberAccessSeparator(currentType)}get_${propName}()`;
            continue;
          }
        }
        // Check if this field needs mangling (name == type or interface method in parent)
        const fieldType = this.resolveMemberType(currentType, field);
        const fieldCppName = this.needsFieldMangling(
          field,
          fieldType,
          currentType,
        )
          ? `${field}_`
          : field;
        result += `.${fieldCppName}`;
        if (!isLast) {
          currentType = fieldType;
        }
      }
    }

    // Dereference (^ operator → pointer dereference)
    if (expr.isDereference) {
      result = `(*${result})`;
    }

    return result;
  }

  /**
   * Generate C++ code from an ordered access chain.
   * Handles correct interleaving of field accesses, subscripts, and dereferences.
   *
   * Key rules:
   * - field after subscript: use -> (because Array operator[] returns IECVar<T>&)
   * - field after field: use .
   * - field after dereference: use .
   * - subscript of 1 index: use [idx]
   * - subscript of 2+ indices: use (idx1, idx2) (multidim Array)
   * - dereference: wrap in (*...)
   */
  private generateAccessChain(
    base: string,
    chain: AccessStep[],
    baseNameUpper: string,
    baseType?: string,
  ): string {
    let result = base;
    let currentType = baseType ?? this.currentScopeVarTypes.get(baseNameUpper);

    for (let i = 0; i < chain.length; i++) {
      const step = chain[i]!;
      const isLast = i === chain.length - 1;

      switch (step.kind) {
        case "field": {
          // Bit access: numeric field like .0, .15, .31
          if (/^\d+$/.test(step.name)) {
            result = `((static_cast<uint64_t>(${result}) >> ${step.name}) & 1)`;
            continue;
          }
          // Property access on the last step
          if (isLast) {
            const propName = this.resolvePropertyName(currentType, step.name);
            if (propName) {
              result += `${this.memberAccessSeparator(currentType)}get_${propName}()`;
              return result;
            }
          }
          const fieldType = this.resolveMemberType(currentType, step.name);
          const fieldCppName = this.needsFieldMangling(
            step.name,
            fieldType,
            currentType,
          )
            ? `${step.name}_`
            : step.name;
          // Array elements store T directly — always use . for field access
          result += `.${fieldCppName}`;
          currentType = fieldType;
          break;
        }
        case "subscript": {
          // Bounds-checked .at() (not operator[]/operator()): an out-of-range
          // IEC array index raises a clean fault — `throw` on exception targets
          // (the runtime v4 dispatcher catches it and stops just the faulting
          // task) and iec_runtime_fault(IecFault::ArrayBounds) on -fno-exceptions
          // MCU targets. operator[] stays unchecked+constexpr for the debug-table
          // generator's &arr[i] address-of expressions; POU bodies use .at().
          if (step.indices.length > 1) {
            const args = step.indices.map((idx) => this.renderIndex(idx));
            result += `.at(${args.join(", ")})`;
          } else if (step.indices.length === 1) {
            result += `.at(${this.renderIndex(step.indices[0]!)})`;
          }
          break;
        }
        case "dereference": {
          result = `(*${result})`;
          break;
        }
      }
    }

    return result;
  }

  /**
   * Operator mapping from ST to C++.
   */
  private static readonly BINARY_OP_MAP: Record<string, string> = {
    "+": "+",
    "-": "-",
    "*": "*",
    "/": "/",
    MOD: "%",
    AND: "&",
    OR: "|",
    XOR: "^",
    "=": "==",
    "<>": "!=",
    "<": "<",
    ">": ">",
    "<=": "<=",
    ">=": ">=",
  };

  /**
   * C++ for `left ** right`. A REAL or LREAL result goes through EXPT with both operands of that type, so REAL
   * computes in single precision exactly like EXPT; other results keep a double `pow`.
   */
  private powerCpp(
    expr: BinaryExpression,
    left: string,
    right: string,
  ): string {
    const result = expr.resolvedType
      ? typeNameUtil(expr.resolvedType).toUpperCase()
      : undefined;
    if (result === "REAL" || result === "LREAL") {
      const t = result === "REAL" ? "REAL_t" : "LREAL_t";
      return `EXPT(static_cast<${t}>(${left}), static_cast<${t}>(${right}))`;
    }
    return `std::pow(static_cast<double>(${left}), static_cast<double>(${right}))`;
  }

  /**
   * Generate C++ for a binary expression.
   *
   * `DATE - DATE` is emitted in nanoseconds, since DATE is stored in days and TIME in nanoseconds.
   */
  private generateBinaryExpression(expr: BinaryExpression): string {
    const left = this.generateRealOperand(
      expr.left,
      this.realLiteralContext(expr.right),
    );
    const right = this.generateRealOperand(
      expr.right,
      this.realLiteralContext(expr.left),
    );

    if (expr.operator === "**") return this.powerCpp(expr, left, right);

    const isDate = (e: Expression): boolean =>
      canonicalElementaryName(this.inferExprType(e) ?? "") === "DATE";
    if (expr.operator === "-" && isDate(expr.left) && isDate(expr.right)) {
      return `(DATE_TO_NS(${left}) - DATE_TO_NS(${right}))`;
    }

    const cppOp = CodeGenerator.BINARY_OP_MAP[expr.operator] ?? expr.operator;

    // IEC 61131-3 AND/OR/XOR are always bitwise. C++ bitwise & | ^ have
    // higher precedence than comparison operators (== != < >), unlike ST
    // where AND/OR have lower precedence. Parenthesize operands to preserve
    // the correct evaluation order.
    if (
      expr.operator === "AND" ||
      expr.operator === "OR" ||
      expr.operator === "XOR"
    ) {
      const isBool = (e: Expression): boolean =>
        this.inferExprType(e)?.toUpperCase() === "BOOL";
      if (isBool(expr.left) && isBool(expr.right)) {
        return `iec_bool_${expr.operator.toLowerCase()}(${left}, ${right})`;
      }
      return `(${left}) ${cppOp} (${right})`;
    }

    if (CodeGenerator.COMPARISON_OPS.has(expr.operator)) {
      return `${this.asStringValue(expr.left, left)} ${cppOp} ${this.asStringValue(expr.right, right)}`;
    }
    return `${left} ${cppOp} ${right}`;
  }

  private static readonly COMPARISON_OPS: ReadonlySet<string> = new Set([
    "=",
    "<>",
    "<",
    ">",
    "<=",
    ">=",
  ]);

  /** VAR_TEMP members of a function block or program start each call at their initial value, as IEC requires. */
  private emitVarTempReset(varBlocks: readonly VarBlock[]): void {
    for (const block of varBlocks) {
      if (block.blockType !== "VAR_TEMP") continue;
      for (const decl of block.declarations) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        const value = decl.initialValue
          ? this.generateInitializer(decl.initialValue, cppType, decl.type.name)
          : `${cppType}{}`;
        for (const name of decl.names) {
          const member =
            this.memberMangledNames.get(name.toUpperCase()) ?? name;
          this.emit(`    ${member} = ${value};`);
        }
      }
    }
  }

  /**
   * A STRING or WSTRING literal as a runtime string value sized to hold it (at least 254), so it binds to the string
   * function and operator overloads without truncation.
   */
  private asStringValue(expr: Expression, generated: string): string {
    if (expr.kind !== "LiteralExpression") return generated;
    const capacity = Math.max(254, expr.rawValue.length);
    if (expr.literalType === "STRING")
      return `IECString<${capacity}>(${generated})`;
    if (expr.literalType === "WSTRING")
      return `IECWString<${capacity}>(${generated})`;
    return generated;
  }

  /**
   * MUX and MAX/MIN inputs of one IEC type cast to it when one of them is a computed expression: C++ promotes integer
   * arithmetic to `int`, which breaks the single-type deduction of the runtime templates. Mixed types keep the
   * runtime's common-type overloads.
   */
  private castSelectionInputs(
    args: string[],
    ordered: readonly Argument[],
    name: string,
  ): void {
    const upper = name.toUpperCase();
    if (upper !== "MUX" && upper !== "MAX" && upper !== "MIN") return;
    const first = upper === "MUX" ? 1 : 0;
    const inputs = ordered.slice(first);
    const computed = inputs.some(
      (a) =>
        a.value.kind !== "VariableExpression" &&
        a.value.kind !== "LiteralExpression",
    );
    if (!computed) return;
    const types = inputs.map((a) => this.inferExprType(a.value)?.toUpperCase());
    const type = types[0];
    if (
      type === undefined ||
      getTypeCategory(type) === undefined ||
      types.some((t) => t !== type)
    ) {
      return;
    }
    for (let i = first; i < ordered.length; i++) {
      args[i] = `static_cast<IEC_${type}>(${args[i]!})`;
    }
  }

  /** STRING inputs of MIN, MAX and LIMIT as one runtime string type, whatever mix of variables, literals and results. */
  private unifyStringSelectionInputs(
    args: string[],
    ordered: readonly Argument[],
    name: string,
  ): void {
    if (!["MIN", "MAX", "LIMIT"].includes(name.toUpperCase())) return;
    const isString = (a: Argument): boolean =>
      this.inferExprType(a.value)?.toUpperCase() === "STRING";
    if (!ordered.some(isString)) return;
    for (let i = 0; i < ordered.length; i++) {
      if (isString(ordered[i]!)) args[i] = `iec_string_value(${args[i]!})`;
    }
  }

  /**
   * An untyped real literal (`1.5`, not `LREAL#1.5`) takes the type of its
   * context: in a REAL context it is emitted as a float (`1.5f`), so REAL
   * arithmetic stays in single precision; otherwise as a double.
   */
  private generateRealOperand(
    expr: Expression,
    contextType: string | undefined,
  ): string {
    const generated = this.generateExpression(expr);
    if (contextType?.toUpperCase() !== "REAL") return generated;
    if (this.isUntypedRealLiteral(expr)) return `${generated}f`;
    if (
      expr.kind === "UnaryExpression" &&
      expr.operator === "-" &&
      this.isUntypedRealLiteral(expr.operand)
    ) {
      return `-${this.generateExpression(expr.operand)}f`;
    }
    return generated;
  }

  private isUntypedRealLiteral(expr: Expression): boolean {
    return (
      expr.kind === "LiteralExpression" &&
      expr.literalType === "REAL" &&
      !expr.rawValue.includes("#")
    );
  }

  /** Type an operand gives an untyped real literal next to it; none when it is one itself. */
  private realLiteralContext(expr: Expression): string | undefined {
    if (this.isUntypedRealLiteral(expr)) return undefined;
    if (
      expr.kind === "UnaryExpression" &&
      this.isUntypedRealLiteral(expr.operand)
    ) {
      return undefined;
    }
    return this.inferExprType(expr);
  }

  /**
   * Generate C++ for a unary expression.
   */
  private generateUnaryExpression(expr: UnaryExpression): string {
    const operand = this.generateExpression(expr.operand);

    switch (expr.operator) {
      case "NOT": {
        // NOT on non-BOOL ANY_BIT types must use bitwise complement (~)
        const opType = this.inferExprType(expr.operand);
        if (opType) {
          const cat = getTypeCategory(opType.toUpperCase());
          if (cat === "BIT" && opType.toUpperCase() !== "BOOL") {
            return `~${operand}`;
          }
        }
        return `!${operand}`;
      }
      case "-":
        return `-${operand}`;
      case "+":
        return `+${operand}`;
    }
  }

  /**
   * Generate C++ for a method call expression (chained method calls).
   * e.g., fb.method1(args).method2(args) → fb.method1(args).method2(args)
   */
  private generateMethodCallExpression(expr: MethodCallExpression): string {
    const sharedObject =
      expr.object.kind === "VariableExpression" && !expr.object.isDereference
        ? this.sharedGlobalPointer(expr.object.name)
        : undefined;
    const object = expr.object;
    const locked =
      sharedObject !== undefined && object.kind === "VariableExpression"
        ? this.hoistLockedIndices(() =>
            this.renderAccessTail(
              "(*__glk)",
              object,
              object.name.toUpperCase(),
            ),
          )
        : undefined;
    const obj = locked?.text ?? this.generateExpression(expr.object);
    const objType = this.methodCallObjectType(expr.object);
    const args = this.methodCallArguments(
      objType,
      expr.methodName,
      expr.arguments,
      expr.sourceSpan,
    ).join(", ");
    const method =
      objType !== undefined
        ? this.resolveMethodName(objType, expr.methodName)
        : this.resolveMethodNameGlobal(expr.methodName);
    const call = `${obj}${this.memberAccessSeparator(objType)}${method}(${args})`;
    return sharedObject !== undefined
      ? this.withIndexPrelude(
          locked?.prelude ?? [],
          `${sharedObject.ptr}->with_lock([&](auto* __glk){ return ${call}; })`,
        )
      : call;
  }

  /** Declaration of a method of a function block's lineage, or of an interface and the interfaces it extends. */
  private findMethodDecl(
    typeName: string | undefined,
    methodName: string,
  ): MethodDeclaration | undefined {
    if (typeName === undefined) return undefined;
    const upper = methodName.toUpperCase();
    const named = (m: MethodDeclaration): boolean =>
      m.name.toUpperCase() === upper;
    for (const fb of fbLineage(typeName, this.fbLookup)) {
      const method = fb.methods.find(named);
      if (method) return method;
    }
    const pending = [typeName.toUpperCase()];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const name = pending.pop() ?? "";
      if (seen.has(name)) continue;
      seen.add(name);
      const iface = this.ast?.interfaces.find(
        (i) => i.name.toUpperCase() === name,
      );
      if (!iface) continue;
      const method = iface.methods.find(named);
      if (method) return method;
      pending.push(...(iface.extends ?? []).map((e) => e.toUpperCase()));
    }
    return undefined;
  }

  /** C++ arguments of a method call, ordered and completed from the method's declaration when it is known. */
  private methodCallArguments(
    typeName: string | undefined,
    methodName: string,
    callArgs: readonly Argument[],
    callSpan: SourceSpan,
  ): string[] {
    const method = this.findMethodDecl(typeName, methodName);
    if (method === undefined) {
      return callArgs.map((a) => {
        if (a.isOutput) this.referenceTargets.add(a.value);
        return this.generateExpression(a.value);
      });
    }
    return this.orderCallArguments(
      method.varBlocks,
      callArgs,
      `method '${method.name}'`,
      callSpan,
      lineageMembers(fbLineage(typeName ?? "", this.fbLookup)).constants,
    );
  }

  /** Type a method is called on: from semantic analysis, else a variable's declared type. */
  private methodCallObjectType(object: Expression): string | undefined {
    if (object.resolvedType) return typeNameUtil(object.resolvedType);
    return object.kind === "VariableExpression"
      ? this.variableTypeName(object.name)
      : undefined;
  }

  /** Declared type of a variable in scope, including members inherited from a base FB. */
  private variableTypeName(name: string): string | undefined {
    const upper = name.toUpperCase();
    const inScope = this.currentScopeVarTypes.get(upper);
    if (inScope !== undefined || this.currentFBExtends === undefined) {
      return inScope;
    }
    for (const fb of fbLineage(this.currentFBExtends, this.fbLookup)) {
      for (const block of fb.varBlocks) {
        for (const decl of block.declarations) {
          if (decl.names.some((n) => n.toUpperCase() === upper)) {
            return decl.type.name;
          }
        }
      }
      const member = this.libraryMembers(fb.name).find(
        (v) => v.name.toUpperCase() === upper,
      );
      if (member) return member.declaration?.type.name;
    }
    return undefined;
  }

  /** `->` through an interface variable (it holds a reference), `.` otherwise. */
  private memberAccessSeparator(typeName: string | undefined): string {
    return typeName !== undefined && this.isInterfaceType(typeName)
      ? "->"
      : ".";
  }

  // ===========================================================================
  // Implicit type widening / argument coercion helpers
  // ===========================================================================

  /**
   * Returns true when `source` can be implicitly widened to `target`.
   * Covers same-category widening (BYTE→DWORD), BIT→INT crossover (BYTE→INT),
   * and integer→REAL promotion.
   */
  private canImplicitWiden(source: string, target: string): boolean {
    return isImplicitlyConvertible(source, target);
  }

  /**
   * Lightweight type inference for an expression using the current scope's
   * variable type map. Returns the IEC type name (upper case) or undefined.
   */
  private inferExprType(expr: Expression): string | undefined {
    // Use pre-computed type from semantic analysis when available
    if (expr.resolvedType) {
      const name = typeNameUtil(expr.resolvedType);
      if (name) return name.toUpperCase();
    }
    // Fallback to ad-hoc inference for standalone codegen (tests without semantic analysis)
    switch (expr.kind) {
      case "VariableExpression": {
        // Walk `fieldAccess` so `FB_INSTANCE.OUTPUT` resolves to the
        // output's element type rather than the FB's type — without
        // this, type-driven literal casts (see `harmonizeStdFuncArgs`)
        // would synthesise `static_cast<IEC_<FB_TYPE>>(literal)`, and
        // `IEC_<FB_TYPE>` aliases don't exist (only types emit them).
        let type = this.currentScopeVarTypes.get(expr.name.toUpperCase());
        if (!type) return undefined;
        for (const field of expr.fieldAccess ?? []) {
          const next = this.resolveMemberType(type, field);
          if (!next) return undefined;
          type = next;
        }
        return type.toUpperCase();
      }
      case "LiteralExpression": {
        if (expr.typePrefix) return expr.typePrefix.toUpperCase();
        // Map literal types to IEC names
        switch (expr.literalType) {
          case "INT":
            return "INT";
          case "REAL":
            return "REAL";
          case "BOOL":
            return "BOOL";
          case "STRING":
            return "STRING";
          default:
            return undefined;
        }
      }
      case "UnaryExpression":
        return this.inferExprType(expr.operand);
      case "BinaryExpression": {
        // For bitwise/arithmetic ops, infer from operands
        const lt = this.inferExprType(expr.left);
        const rt = this.inferExprType(expr.right);
        // Prefer variable types over literal types
        if (lt && rt) {
          const lBits = getTypeBits(lt) ?? 0;
          const rBits = getTypeBits(rt) ?? 0;
          return rBits > lBits ? rt : lt;
        }
        return lt ?? rt;
      }
      case "FunctionCallExpression": {
        const fnUpper = expr.functionName.toUpperCase();
        // Check user-defined functions
        if (this.ast) {
          const funcDecl = this.ast.functions.find(
            (f) => f.name.toUpperCase() === fnUpper,
          );
          if (funcDecl) return funcDecl.returnType?.name.toUpperCase();
        }
        // Check conversion functions (INT_TO_REAL → REAL)
        const conv = this.stdRegistry.resolveConversion(fnUpper);
        if (conv) return conv.toType.toUpperCase();
        // Check std functions with specific return type
        const std = this.stdRegistry.lookup(fnUpper);
        if (std?.specificReturnType)
          return std.specificReturnType.toUpperCase();
        // For generic functions returning same type as first param, infer from first arg
        if (std?.returnMatchesFirstParam === true) {
          const first = this.stdCallSlots(std, expr)[0];
          return first !== undefined
            ? this.inferExprType(first.value)
            : undefined;
        }
        return undefined;
      }
      case "MethodCallExpression": {
        // Resolve object type → find FB declaration → find method → return type
        if (expr.object.kind === "VariableExpression") {
          const objType = this.currentScopeVarTypes.get(
            expr.object.name.toUpperCase(),
          );
          if (objType && this.ast) {
            const fb = this.ast.functionBlocks.find(
              (f) => f.name.toUpperCase() === objType.toUpperCase(),
            );
            if (fb) {
              const method = fb.methods.find(
                (m) => m.name.toUpperCase() === expr.methodName.toUpperCase(),
              );
              if (method?.returnType) {
                return method.returnType.name.toUpperCase();
              }
            }
          }
        }
        return undefined;
      }
      case "ParenthesizedExpression":
        return this.inferExprType(expr.expression);
      default:
        return undefined;
    }
  }

  /**
   * Extract ordered parameter types from a user-defined function declaration.
   * Returns undefined if function not found.
   */
  private getParamTypes(funcName: string): string[] | undefined {
    const varBlocks = this.functionVarBlocks(funcName.toUpperCase());
    if (!varBlocks) return undefined;
    const types: string[] = [];
    for (const block of varBlocks) {
      if (
        block.blockType === "VAR_INPUT" ||
        block.blockType === "VAR_IN_OUT" ||
        block.blockType === "VAR_OUTPUT"
      ) {
        for (const decl of block.declarations) {
          for (let i = 0; i < decl.names.length; i++) {
            types.push(decl.type.name.toUpperCase());
          }
        }
      }
    }
    return types.length > 0 ? types : undefined;
  }

  /**
   * Apply implicit widening casts to a list of argument strings for a
   * user-defined function call. Modifies `args` in place.
   */
  private coerceUserFuncArgs(
    args: string[],
    argExprs: FunctionCallExpression["arguments"],
    paramTypes: string[],
  ): void {
    const exprCount = argExprs.length;
    for (let i = 0; i < args.length && i < paramTypes.length; i++) {
      if (i >= exprCount) break; // padded temp vars have no expr to infer from
      const expr = argExprs[i]!.value;
      const argType = this.inferExprType(expr);
      if (!argType) continue;
      const paramType = paramTypes[i]!;
      if (argType === paramType) continue;
      // Bare literals (no typePrefix) are untyped — always castable to param type
      if (
        this.isBareLiteral(expr) ||
        this.canImplicitWiden(argType, paramType)
      ) {
        args[i] = `static_cast<IEC_${paramType}>(${args[i]})`;
      }
    }
  }

  /** Returns true if expr is a bare literal (no typePrefix), possibly negated */
  private isBareLiteral(expr: Expression): boolean {
    const inner = expr.kind === "UnaryExpression" ? expr.operand : expr;
    return inner.kind === "LiteralExpression" && !inner.typePrefix;
  }

  /**
   * Scale the argument of a `TO_*` conversion when a temporal type is on
   * either side of it.
   *
   * Why this lives in codegen and not in the runtime:
   *  - `IEC_TIME`, `IEC_LTIME`, `IEC_TOD`, `IEC_LTOD`, `IEC_DT`,
   *    `IEC_LDT`, `IEC_DATE`, `IEC_LDATE` are all
   *    `using ... = IECVar<int64_t>` aliases — they collapse to the same
   *    C++ type after preprocessing.
   *  - A runtime overload `TO_UINT(IEC_TIME)` therefore CANNOT be
   *    distinguished from `TO_UINT(IEC_DATE)`, and `TO_DT(seconds)`
   *    cannot be distinguished from `TO_DT(IEC_DT)`.
   *  - The IEC type label only survives at the language layer, so the
   *    scaling has to happen here, before the type identity is erased.
   *
   * The units are CODESYS's, which is what the IEC libraries we ship are
   * written against. From its documentation: DATE, DT and TOD are held in a
   * 32-bit DWORD with a 1970-01-01 epoch, at SECONDS resolution for DATE and
   * DT and MILLISECONDS for TOD; TIME is 32-bit milliseconds; and the 64-bit
   * LDATE / LDT / LTOD / LTIME are all nanoseconds. Its own examples pin this
   * down: `DT_TO_DINT(DT#2019-9-1-12:0:0.0)` = 1567339200 (seconds),
   * `DATE_TO_DINT(D#1970-1-2)` = 86400 (seconds, NOT 1 day — the prose on
   * that page says "days" and is wrong, the example is right), and
   * `TOD_TO_DINT(TOD#12:0:0)` = 43200000 (milliseconds).
   *
   * Getting this wrong is not a cosmetic scaling error. Milliseconds since
   * the epoch overflow a DWORD every ~49.7 days, so the result comes back
   * aliased rather than merely a factor of 1000 out, and CODESYS's documented
   * DT range (to 2106) only holds when the unit is seconds. See DOPE-618.
   */
  private temporalConversionUnit(
    typeUpper: string,
  ): TemporalUnitInfo | undefined {
    return TEMPORAL_CONVERSION_UNITS.get(typeUpper);
  }

  /**
   * Temporal SOURCE, numeric target: internal representation → CODESYS unit.
   */
  private wrapTemporalArgForNumericConversion(
    argExpr: string,
    fromTypeUpper: string,
    toTypeUpper: string,
  ): string {
    // STRING targets need a separate format pipeline, not a scale.
    if (!NUMERIC_OR_BIT_CONVERSION_TARGETS.has(toTypeUpper)) {
      return argExpr;
    }
    const unit = this.temporalConversionUnit(fromTypeUpper);
    if (!unit) return argExpr;
    return unit.toUnit === undefined ? argExpr : `${unit.toUnit}(${argExpr})`;
  }

  /**
   * Numeric SOURCE, temporal target: CODESYS unit → internal representation.
   *
   * The mirror of the above, and it has to move with it: OSCAT round-trips
   * through both in a single expression — `DWORD_TO_DT(DT_TO_DWORD(mez) -
   * 7200)` in DCF77, for one — so a fix to one direction alone would leave
   * those worse off than before.
   */
  private wrapNumericArgForTemporalConversion(
    argExpr: string,
    fromTypeUpper: string,
    toTypeUpper: string,
  ): string {
    // Only a genuinely numeric source. A temporal source is a
    // temporal→temporal conversion, which is a semantic question (does
    // DT_TO_DATE truncate to the day?) rather than a unit one, and is left
    // alone here.
    if (!NUMERIC_OR_BIT_CONVERSION_TARGETS.has(fromTypeUpper)) {
      return argExpr;
    }
    const unit = this.temporalConversionUnit(toTypeUpper);
    if (!unit) return argExpr;
    return unit.fromUnit === undefined
      ? argExpr
      : `${unit.fromUnit}(${argExpr})`;
  }

  /**
   * The argument of a conversion between two date and time types, reduced to what the target holds: the date part
   * (DATE, floored before 1970) or the time-of-day part (TOD, from a DT or DATE), and a DATE's days as an instant.
   * TIME, TOD and DT share one nanosecond representation, so the other pairs keep the value.
   */
  private temporalPartOf(
    argExpr: string,
    fromTypeUpper: string,
    toTypeUpper: string,
  ): string {
    const from = TEMPORAL_KIND.get(fromTypeUpper);
    const to = TEMPORAL_KIND.get(toTypeUpper);
    if (from === undefined || to === undefined || from === to) return argExpr;
    const instant = from === "date" ? `DT_OF_DATE(${argExpr})` : argExpr;
    if (to === "date")
      return from === "date" ? argExpr : `DATE_OF_DT(${instant})`;
    if (to === "tod" && (from === "dt" || from === "date")) {
      return `TOD_OF_DT(${instant})`;
    }
    return instant;
  }

  /**
   * Apply whichever of the two directions fits this conversion.
   *
   * Branches on which side is temporal rather than on whether the first call
   * changed the string. A row whose scaling is a legitimate no-op — the `L`
   * variants are exactly that shape — returns its argument untouched, so a
   * value comparison cannot distinguish "this direction did not apply" from
   * "it applied and had nothing to do", and would fall through to the other
   * direction on a correct answer.
   *
   * That fall-through is harmless today because
   * `NUMERIC_OR_BIT_CONVERSION_TARGETS` and `TEMPORAL_CONVERSION_UNITS` are
   * disjoint, so the second guard rejects what the first already handled. But
   * that is a property of two separate tables agreeing, and this reads the
   * question directly instead of relying on it.
   */
  private scaleConversionArg(
    argExpr: string,
    fromTypeUpper: string,
    toTypeUpper: string,
  ): string {
    if (TEMPORAL_CONVERSION_UNITS.has(fromTypeUpper)) {
      return this.wrapTemporalArgForNumericConversion(
        argExpr,
        fromTypeUpper,
        toTypeUpper,
      );
    }
    if (TEMPORAL_CONVERSION_UNITS.has(toTypeUpper)) {
      return this.wrapNumericArgForTemporalConversion(
        argExpr,
        fromTypeUpper,
        toTypeUpper,
      );
    }
    return argExpr;
  }

  /**
   * For std-lib template functions (like LIMIT, MAX, MIN) where all params
   * share the same generic constraint, harmonize argument types so C++ template
   * deduction succeeds. Casts literals to the dominant variable type, or widens
   * all args to the widest type if variables differ.
   */
  private harmonizeStdFuncArgs(
    args: string[],
    argExprs: FunctionCallExpression["arguments"],
    stdFunc: { params: Array<{ constraint: string }> },
  ): void {
    // Only harmonize when all params share the same generic constraint
    if (stdFunc.params.length === 0) return;
    const firstConstraint = stdFunc.params[0]!.constraint;
    if (firstConstraint === "specific" || firstConstraint === "BOOL") return;
    const allSame = stdFunc.params.every(
      (p) => p.constraint === firstConstraint,
    );
    if (!allSame) return;

    // Infer types for all arguments
    const argTypes: (string | undefined)[] = argExprs.map((a) =>
      this.inferExprType(a.value),
    );

    // Separate variable types from literal types
    const varTypes: string[] = [];
    const literalIndices: number[] = [];
    for (let i = 0; i < argExprs.length && i < args.length; i++) {
      const expr = argExprs[i]!.value;
      const t = argTypes[i];
      if (!t) continue;
      if (
        expr.kind === "LiteralExpression" ||
        (expr.kind === "UnaryExpression" &&
          expr.operand.kind === "LiteralExpression")
      ) {
        literalIndices.push(i);
      } else {
        varTypes.push(t);
      }
    }

    // Find dominant type from variable types, or from literal types if all args are literals
    let dominant: string;
    if (varTypes.length === 0) {
      // All literals — pick the widest literal type as dominant
      const litTypes = literalIndices
        .map((i) => argTypes[i])
        .filter((t): t is string => !!t);
      if (litTypes.length === 0) return;
      dominant = litTypes[0]!;
      for (let i = 1; i < litTypes.length; i++) {
        const bits1 = getTypeBits(dominant) ?? 0;
        const bits2 = getTypeBits(litTypes[i]!) ?? 0;
        if (bits2 > bits1) dominant = litTypes[i]!;
      }
    } else {
      // Find dominant type: if all var types agree, use that; otherwise pick widest
      dominant = varTypes[0]!;
      for (let i = 1; i < varTypes.length; i++) {
        if (varTypes[i] !== dominant) {
          // Pick wider type
          const bits1 = getTypeBits(dominant) ?? 0;
          const bits2 = getTypeBits(varTypes[i]!) ?? 0;
          if (bits2 > bits1) dominant = varTypes[i]!;
        }
      }
    }

    // Cast literals to dominant type.
    // Bare literals (no typePrefix) are untyped — castable to dominant unless
    // this would narrow a REAL/LREAL literal to an integer type (losing
    // precision).  When the call also carries a variable argument we must
    // ALWAYS wrap bare literals: the variable side is an `IECVar<T>` but a
    // bare literal lowers to a raw `int`/`double`, so C++ template deduction
    // sees conflicting `T`s (`IECVar<int>` vs `int`) even when both share
    // the same IEC type name on our side.
    for (const i of literalIndices) {
      const litType = argTypes[i];
      if (!litType) continue;
      const expr = argExprs[i]!.value;
      const litCat = getTypeCategory(litType);
      const domCat = getTypeCategory(dominant);
      // Never narrow a REAL literal to integer — that truncates (e.g. 1.5 → 1)
      if (litCat === "REAL" && domCat !== "REAL" && this.isBareLiteral(expr)) {
        continue;
      }
      // Bare literal paired with at least one IEC variable: cast even when
      // the inferred IEC type matches `dominant`, to lift raw C++ literals
      // into the IECVar<> template space.
      if (this.isBareLiteral(expr) && varTypes.length > 0) {
        args[i] = `static_cast<IEC_${dominant}>(${args[i]})`;
        continue;
      }
      if (litType === dominant) continue;
      if (
        this.isBareLiteral(expr) ||
        this.canImplicitWiden(litType, dominant)
      ) {
        args[i] = `static_cast<IEC_${dominant}>(${args[i]})`;
      }
    }

    // Cast variable args that need widening to dominant type
    for (let i = 0; i < args.length && i < argExprs.length; i++) {
      if (literalIndices.includes(i)) continue;
      const t = argTypes[i];
      if (t && t !== dominant && this.canImplicitWiden(t, dominant)) {
        args[i] = `static_cast<IEC_${dominant}>(${args[i]})`;
      }
    }
  }

  /**
   * Generate C++ for a function call expression.
   * Handles: dotted method calls (THIS.method, SUPER.method, instance.method),
   * standard functions, *_TO_* conversions, DELETE->DELETE_STR mapping,
   * named argument reordering, and user-defined function calls.
   */
  protected generateFunctionCallExpression(
    expr: FunctionCallExpression,
  ): string {
    // Handle dotted method calls: THIS.method, SUPER.method, instance.method
    if (expr.functionName.includes(".")) {
      const dotIdx = expr.functionName.indexOf(".");
      const prefix = expr.functionName.substring(0, dotIdx);
      const methodName = expr.functionName.substring(dotIdx + 1);

      // Resolve method name case from declaration
      const prefixUpper = prefix.toUpperCase();
      const sharedPrefix =
        prefixUpper === "THIS" || prefixUpper === "SUPER"
          ? undefined
          : this.sharedGlobalPointer(prefix);
      const varType =
        prefixUpper === "THIS"
          ? this.currentFBName
          : prefixUpper === "SUPER"
            ? this.currentFBExtends
            : (this.variableTypeName(prefix) ?? sharedPrefix?.typeName);
      const args = this.methodCallArguments(
        varType,
        methodName,
        expr.arguments,
        expr.sourceSpan,
      );
      const resolvedMethod = varType
        ? this.resolveMethodName(varType, methodName)
        : this.resolveMethodNameGlobal(methodName);

      if (prefix.toUpperCase() === "THIS") {
        return `this->${resolvedMethod}(${args.join(", ")})`;
      } else if (prefix.toUpperCase() === "SUPER" && this.currentFBExtends) {
        return `${this.currentFBExtends}::${resolvedMethod}(${args.join(", ")})`;
      } else if (sharedPrefix !== undefined) {
        return `${sharedPrefix.ptr}->with_lock([&](auto* __glk){ return (*__glk)${this.memberAccessSeparator(varType)}${resolvedMethod}(${args.join(", ")}); })`;
      } else {
        return `${prefix}${this.memberAccessSeparator(varType)}${resolvedMethod}(${args.join(", ")})`;
      }
    }

    const nameUpper = expr.functionName.toUpperCase();

    // SUPER^() — parent body call
    if (nameUpper === "SUPER" && this.currentFBExtends) {
      const args = expr.arguments.map((arg) =>
        this.generateExpression(arg.value),
      );
      return `${this.currentFBExtends}::operator()(${args.join(", ")})`;
    }

    const ownMethod =
      this.currentFBName !== undefined
        ? this.findMethodDecl(this.currentFBName, expr.functionName)
        : undefined;
    if (ownMethod) {
      const ordered = this.orderCallArguments(
        ownMethod.varBlocks,
        expr.arguments,
        `method '${ownMethod.name}'`,
        expr.sourceSpan,
      );
      return `${this.calleeName(expr)}(${ordered.join(", ")})`;
    }

    // 0. ADR(x) → &(x) (CODESYS address-of operator)
    if (nameUpper === "ADR") {
      const operand = expr.arguments[0]?.value;
      const stringRef =
        operand !== undefined ? this.stringRefParam(operand) : undefined;
      if (stringRef !== undefined) return `${stringRef}.address()`;
      const args = expr.arguments.map((arg) =>
        this.generateExpression(arg.value),
      );
      return `&(${args[0] ?? ""})`;
    }

    // 0a. REF_LINK(x) → REF(x) — callable form of the REF() reference operator
    // (REF is a reserved token and can't take the graphical EN/IN/ENO call
    // form). Assigning the result to a REF_TO variable binds it.
    if (nameUpper === "REF_LINK") {
      const args = expr.arguments.map((arg) =>
        this.generateExpression(arg.value),
      );
      return `REF(${args[0] ?? ""})`;
    }

    // 0b. LOWER_BOUND/UPPER_BOUND(arr, dim) → arr.lower_bound() / arr.upper_bound()
    if (nameUpper === "LOWER_BOUND" || nameUpper === "UPPER_BOUND") {
      const method =
        nameUpper === "LOWER_BOUND" ? "lower_bound" : "upper_bound";
      const arrExpr = this.generateExpression(expr.arguments[0]!.value);
      if (expr.arguments.length >= 2) {
        const dimExpr = this.generateExpression(expr.arguments[1]!.value);
        return `${arrExpr}.${method}(${dimExpr})`;
      }
      return `${arrExpr}.${method}()`;
    }

    const enumConv = this.resolveEnumConversion(nameUpper);
    if (enumConv && expr.arguments.length === 1) {
      const arg = this.generateExpression(expr.arguments[0]!.value);
      return enumConv.toEnum !== undefined
        ? `TO_ENUM<${enumConv.toEnum}>(${arg})`
        : `TO_${enumConv.target}(${arg})`;
    }

    // 1. Check for *_TO_* conversion pattern (e.g., INT_TO_REAL -> TO_REAL)
    const conversion = this.stdRegistry.resolveConversion(nameUpper);
    if (conversion) {
      const args = expr.arguments.map((arg, idx) => {
        const generated = this.generateExpression(arg.value);
        if (idx !== 0) return generated;
        // Type-aware unit scaling, in whichever direction applies — a
        // temporal source going to an integer, or an integer going into a
        // temporal target. See `TEMPORAL_CONVERSION_UNITS` for the units and
        // why they are CODESYS's.
        //
        // It has to happen here rather than in the runtime because the C++
        // runtime aliases every temporal type to `IECVar<int64_t>`: a `TIME`
        // and a `DATE` are literally the same type after compilation, and the
        // codegen layer is the last place that still knows which one this
        // expression is. Without it `TO_UINT(time_var)` lowers to a
        // `static_cast<uint16_t>(raw_ns)` and the user sees the low 16 bits of
        // a nanosecond count.
        return this.temporalPartOf(
          this.scaleConversionArg(
            generated,
            conversion.fromType.toUpperCase(),
            conversion.toType.toUpperCase(),
          ),
          conversion.fromType.toUpperCase(),
          conversion.toType.toUpperCase(),
        );
      });
      return `${this.qualifyIfShadowed(conversion.cppName)}(${args.join(", ")})`;
    }

    // 2. Check for standard function (may have different cppName)
    const stdFunc = this.stdRegistry.lookup(nameUpper);
    if (stdFunc) {
      const ordered = this.stdCallSlots(stdFunc, expr).filter(
        (a): a is Argument => a !== undefined,
      );
      const args = ordered.map((arg, idx) => {
        let generated = this.generateExpression(arg.value);
        // For the bare `TO_xxx(temporal_var)` spelling, `nameUpper` is
        // a registered std function (not a `*_TO_*` form) so the source
        // type isn't in the name — infer it from the argument's IEC
        // type and apply the same temporal→ms wrap as the conversion
        // branch above.  Conversion std functions advertise
        // `isConversion: true` and carry the target in
        // `specificReturnType`, so we have everything needed without
        // adding a new schema field.
        if (idx === 0 && stdFunc.isConversion && stdFunc.specificReturnType) {
          const fromType = this.inferExprType(arg.value);
          if (fromType) {
            generated = this.temporalPartOf(
              this.scaleConversionArg(
                generated,
                fromType.toUpperCase(),
                stdFunc.specificReturnType.toUpperCase(),
              ),
              fromType.toUpperCase(),
              stdFunc.specificReturnType.toUpperCase(),
            );
          }
        }
        return generated;
      });
      this.harmonizeStdFuncArgs(args, ordered, stdFunc);
      this.castSelectionInputs(args, ordered, stdFunc.name);
      for (let i = 0; i < ordered.length; i++) {
        args[i] = this.asStringValue(ordered[i]!.value, args[i]!);
      }
      this.unifyStringSelectionInputs(args, ordered, stdFunc.name);
      return `${this.qualifyIfShadowed(stdFunc.cppName)}(${args.join(", ")})`;
    }

    const declared = this.generateDeclaredFunctionCall(expr);
    if (declared !== undefined) return declared;

    const args = expr.arguments.map((arg) => this.generateCallArgument(arg));
    return `${this.calleeName(expr)}(${args.join(", ")})`;
  }

  /**
   * A call to a function whose variable blocks are known (project or library), its arguments in parameter order;
   * undefined for any other function.
   */
  protected generateDeclaredFunctionCall(
    expr: FunctionCallExpression,
  ): string | undefined {
    const nameUpper = expr.functionName.toUpperCase();
    const varBlocks = this.functionVarBlocks(nameUpper);
    if (varBlocks === undefined) return undefined;
    const args = this.orderCallArguments(
      varBlocks,
      expr.arguments,
      `function '${expr.functionName}'`,
      expr.sourceSpan,
    );
    const hasNamedArgs = expr.arguments.some((arg) => arg.name !== undefined);
    const paramTypes = this.getParamTypes(nameUpper);
    if (paramTypes && !hasNamedArgs) {
      this.coerceUserFuncArgs(args, expr.arguments, paramTypes);
    }
    return `${this.calleeName(expr)}(${args.join(", ")})`;
  }

  /** C++ of a call argument; warns when an output argument is not a variable. */
  private generateCallArgument(arg: Argument): string {
    if (arg.isOutput) this.referenceTargets.add(arg.value);
    if (arg.isOutput && arg.value.kind !== "VariableExpression") {
      this.codegenWarnings.push({
        message: `Output argument '${arg.name ?? ""}' should be a variable, not an expression`,
        line: arg.sourceSpan.startLine,
        column: arg.sourceSpan.startCol,
        file: arg.sourceSpan.file,
      });
    }
    return this.generateExpression(arg.value);
  }

  /** The arguments of a standard function call in parameter order, as the binder places them. */
  private stdCallSlots(
    stdFunc: StdFunctionDescriptor,
    expr: FunctionCallExpression,
  ): Array<Argument | undefined> {
    const { params, options } = stdFunctionBinding(stdFunc);
    return bindCallArguments(
      params,
      stripEnEno(expr.arguments),
      expr.sourceSpan,
      options,
    ).slots;
  }

  /**
   * The callee of an unqualified call: a method of the current block's class
   * hierarchy is called through `this->`, so a local variable of the same name
   * cannot hide it; anything else is called by name.
   */
  private calleeName(expr: FunctionCallExpression): string {
    if (this.currentFBName === undefined) return expr.functionName;
    const upper = expr.functionName.toUpperCase();
    const isOwnMethod = fbLineage(this.currentFBName, this.fbLookup).some(
      (fb) => fb.methods.some((m) => m.name.toUpperCase() === upper),
    );
    return isOwnMethod ? `this->${expr.functionName}` : expr.functionName;
  }

  /**
   * C++ arguments of a call to a function or method with the given parameter blocks, in parameter order as the
   * binder places them; an omitted parameter gets its declared default (else the type default) or, for VAR_OUTPUT and
   * VAR_IN_OUT, a temporary.
   */
  private orderCallArguments(
    varBlocks: readonly VarBlock[],
    callArgs: readonly Argument[],
    calleeLabel: string,
    callSpan: SourceSpan,
    constants?: ReadonlyMap<string, VarDeclaration>,
  ): string[] {
    const params = declaredCallParams(varBlocks);
    const { slots } = bindCallArguments(
      params,
      stripEnEno([...callArgs]),
      callSpan,
      { calleeLabel },
    );
    params.forEach((param, i) => {
      const arg = slots[i];
      if (arg !== undefined && param.direction !== "input")
        this.referenceTargets.add(arg.value);
    });
    const supplied = new Map<Argument, string>();
    for (const arg of callArgs) {
      if (slots.includes(arg))
        supplied.set(arg, this.generateCallArgument(arg));
    }
    return params.map((param, i) => {
      const arg = slots[i];
      const generated = arg !== undefined ? supplied.get(arg) : undefined;
      const decl = param.declaration;
      if (generated !== undefined) {
        return param.direction === "input"
          ? generated
          : this.stringParamArgument(decl.type, generated);
      }
      if (param.direction !== "input") return this.emitOutputTempVar(decl.type);
      return decl.initialValue === undefined
        ? this.getTypeDefaultValue(decl.type.name)
        : this.generateCalleeDefault(decl.initialValue, decl.type, constants);
    });
  }

  /**
   * C++ of a VAR_IN_OUT or VAR_OUTPUT argument: for a STRING or WSTRING parameter, bound through `iec_string_arg`
   * (the variable itself when its capacity is at least the parameter's length, else a copy written back).
   */
  private stringParamArgument(type: TypeReference, generated: string): string {
    const binding = this.stringParamBinding(type);
    return binding !== undefined
      ? `${binding.helper}<${binding.length}>(${generated})`
      : generated;
  }

  /** C++ of a parameter's declared default, evaluated with the callee's constants in scope. */
  private generateCalleeDefault(
    initialValue: Expression,
    type: TypeReference,
    constants: ReadonlyMap<string, VarDeclaration> | undefined,
  ): string {
    const outer = this.calleeConstants;
    this.calleeConstants =
      constants === undefined
        ? outer
        : { values: constants, active: new Set() };
    try {
      return this.generateInitializer(
        initialValue,
        this.mapTypeRefToCpp(type),
        type.name,
      );
    } finally {
      this.calleeConstants = outer;
    }
  }

  // ===========================================================================
  // Helper Methods
  // ===========================================================================

  /**
   * Emit a temporary variable declaration for an omitted VAR_OUTPUT/VAR_IN_OUT argument.
   * The temp is emitted before the current statement line (since generateExpression()
   * runs before the statement's emit() call). Returns the temp variable name.
   */
  private emitOutputTempVar(type: string | TypeReference): string {
    const name = `__output_tmp_${this.tempVarCounter++}`;
    const cppType =
      typeof type === "string"
        ? this.mapVarTypeToCpp(type)
        : this.mapTypeRefToCpp(type);
    if (this.capturedTemps !== undefined) {
      this.capturedTemps.push(`${cppType} ${name};`);
    } else {
      this.emit(`${this.currentStatementIndent}${cppType} ${name};`);
    }
    return name;
  }

  /**
   * Generates an expression whose output temporaries must be declared somewhere other than just before the current
   * statement (an ELSIF or UNTIL condition): returns the expression and the declarations it needs.
   */
  protected generateCapturingTemps(expr: Expression): {
    code: string;
    temps: string[];
  } {
    const outer = this.capturedTemps;
    this.capturedTemps = [];
    try {
      const code = this.generateExpression(expr);
      return { code, temps: this.capturedTemps };
    } finally {
      this.capturedTemps = outer;
    }
  }

  /**
   * Check if a type name refers to a known function block type.
   */
  private isFBType(typeName: string): boolean {
    return this.knownFBTypes.has(typeName.toUpperCase());
  }

  /**
   * When `typeName` (a member's declared type) is also the name of a sibling
   * member in the same scope, return the C++ elaborated-type-specifier keyword
   * (`class `/`struct `) needed so the bare type name isn't resolved to the data
   * member. Returns "" when there's no shadowing or the type isn't a composite.
   */
  private elaboratedTagIfShadowed(
    typeName: string,
    memberNames: Set<string>,
  ): string {
    const u = typeName.toUpperCase();
    if (!memberNames.has(u)) return "";
    // Enums are emitted as `using IEC_X = IEC_ENUM<X>` aliases, which cannot be
    // named with an elaborated `struct`/`class` specifier. They also never need
    // disambiguation here because the member is already mangled (name_).
    if (this.enumTypeMembers.has(u)) return "";
    if (this.knownFBTypes.has(u)) return "class ";
    if (this.knownStructTypes.has(u)) return "struct ";
    return "";
  }

  /** C++ return type of a method; an interface result is an `IEC_INTERFACE<I>` value. */
  private methodReturnCpp(method: MethodDeclaration): string {
    return method.returnType === undefined
      ? "void"
      : this.mapTypeRefToCpp(method.returnType);
  }

  /**
   * Conversions involving an enumeration: to an enum the result is the member
   * with that integer value; from an enum the integer value is converted by
   * the ordinary `TO_<type>` of the target. Undefined when no enum is
   * involved, or when a user or library function already has the name.
   */
  private resolveEnumConversion(
    nameUpper: string,
  ): { toEnum?: string; target: string } | undefined {
    const conversion = parseConversionName(nameUpper);
    if (conversion === undefined || this.isDeclaredFunction(nameUpper)) {
      return undefined;
    }
    const { source, target } = conversion;
    const toEnum = this.enumCppName(target);
    if (toEnum !== undefined) return { toEnum, target };
    if (source !== undefined && this.enumCppName(source) !== undefined) {
      return { target };
    }
    return undefined;
  }

  /** Whether a FUNCTION of this unit or of a library is named `name`. */
  private isDeclaredFunction(name: string): boolean {
    const upper = name.toUpperCase();
    return (
      this.ast?.functions.some((f) => f.name.toUpperCase() === upper) ===
        true || this._symbolTables?.lookupFunction(upper) !== undefined
    );
  }

  /** Declared C++ name of an enumeration type, local or from a library. */
  private enumCppName(upper: string): string | undefined {
    const local = this.ast?.types.find(
      (td) =>
        td.name.toUpperCase() === upper &&
        td.definition.kind === "EnumDefinition",
    );
    if (local) return local.name;
    const sym = this._symbolTables?.lookupType(upper);
    return sym?.kind === "type" && sym.resolvedType?.typeKind === "enum"
      ? sym.name
      : undefined;
  }

  /**
   * Check if a type name refers to a known interface type.
   */
  private isInterfaceType(typeName: string): boolean {
    return this.knownInterfaceTypes.has(typeName.toUpperCase());
  }

  /**
   * A variable or FB member with the same name as a standard function (an
   * input named `Min`, say) hides the runtime function in C++ name lookup;
   * qualify the call so it still reaches `strucpp::MIN`.
   */
  private qualifyIfShadowed(cppName: string): string {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cppName)) return cppName;
    const upper = cppName.toUpperCase();
    return this.currentScopeVarTypes.has(upper) || this.inheritedMember(upper)
      ? `strucpp::${cppName}`
      : cppName;
  }

  /** Whether a base FB of the current FB (local or from a library) declares a variable named `upper`. */
  private inheritedMember(upper: string): boolean {
    if (this.currentFBExtends === undefined) return false;
    return this.memberOwner(this.currentFBExtends, upper) !== undefined;
  }

  /**
   * Resolve the declared case of a method name given the type and method name.
   * Returns the declared name if found, or the original name if not.
   */
  private resolveMethodName(typeName: string, methodName: string): string {
    const key = `${typeName.toUpperCase()}.${methodName.toUpperCase()}`;
    return this.methodNameMap.get(key) ?? methodName;
  }

  /**
   * Resolve method name case by searching all known types.
   * Used when the object type is not easily determined (e.g., chained calls).
   */
  private resolveMethodNameGlobal(methodName: string): string {
    const upper = methodName.toUpperCase();
    for (const [key, declaredName] of this.methodNameMap) {
      if (key.endsWith(`.${upper}`)) {
        return declaredName;
      }
    }
    return methodName;
  }

  /**
   * Resolve a property name: the type's own (or an interface's, inherited ones included), else the nearest block of
   * its lineage declaring it, a library block included. Returns the declared name, or undefined when the field is not
   * a property.
   */
  private resolvePropertyName(
    typeName: string | undefined,
    fieldName: string,
  ): string | undefined {
    if (typeName === undefined) return undefined;
    const key = `${typeName.toUpperCase()}.${fieldName.toUpperCase()}`;
    const own = this.propertyNameMap.get(key);
    if (own !== undefined) return own;
    const upper = fieldName.toUpperCase();
    for (const owner of fbLineage(typeName, this.fbLookup)) {
      const prop = owner.properties.find((p) => p.name.toUpperCase() === upper);
      if (prop) return prop.name;
    }
    return undefined;
  }

  /**
   * Resolve the type of a member field on a given FB or struct type.
   * Used for chained access like ctrl.motor.Speed where we need to know
   * motor's type to check if Speed is a property.
   */
  protected resolveMemberType(
    typeName: string | undefined,
    memberName: string,
  ): string | undefined {
    if (!typeName) return undefined;
    if (this.ast) {
      const result = resolveFieldTypeUtil(typeName, memberName, this.ast);
      if (result) return result;
    }
    // Fallback: check library FB field types
    return this.libraryFBFieldTypes.get(
      `${typeName.toUpperCase()}.${memberName.toUpperCase()}`,
    );
  }

  /**
   * Detect if an assignment target is a property write (e.g., m.Speed := 75).
   * Returns the object code prefix and property name if so, undefined otherwise.
   */
  private detectPropertyWrite(
    target: Expression,
  ): { objectCode: string; propertyName: string } | undefined {
    if (target.kind !== "VariableExpression") return undefined;
    const expr = target;
    if (expr.fieldAccess.length === 0) return undefined;

    const nameUpper = expr.name.toUpperCase();
    const lastField = expr.fieldAccess[expr.fieldAccess.length - 1]!;

    // Resolve the type at the point just before the last field
    let currentType: string | undefined;
    if (nameUpper === "THIS") currentType = this.currentFBName;
    else if (nameUpper === "SUPER") currentType = this.currentFBExtends;
    else currentType = this.currentScopeVarTypes.get(nameUpper);

    for (let i = 0; i < expr.fieldAccess.length - 1; i++) {
      if (!currentType) break;
      currentType = this.resolveMemberType(currentType, expr.fieldAccess[i]!);
    }

    if (!currentType) return undefined;
    const propName = this.resolvePropertyName(currentType, lastField);
    if (!propName) return undefined;

    // Build the object code (everything except the last field)
    let objectCode: string;
    if (nameUpper === "THIS") {
      objectCode = "this->";
      let ct: string | undefined = this.currentFBName;
      for (let i = 0; i < expr.fieldAccess.length - 1; i++) {
        const f = expr.fieldAccess[i]!;
        const ft = this.resolveMemberType(ct, f);
        objectCode += (this.needsFieldMangling(f, ft, ct) ? `${f}_` : f) + ".";
        ct = ft;
      }
    } else if (nameUpper === "SUPER" && this.currentFBExtends) {
      objectCode = this.currentFBExtends + "::";
      let ct: string | undefined = this.currentFBExtends;
      for (let i = 0; i < expr.fieldAccess.length - 1; i++) {
        const f = expr.fieldAccess[i]!;
        const ft = this.resolveMemberType(ct, f);
        objectCode += (this.needsFieldMangling(f, ft, ct) ? `${f}_` : f) + ".";
        ct = ft;
      }
    } else {
      // Generate a VariableExpression with fieldAccess trimmed to all-but-last
      // Also trim the accessChain if present
      const baseExpr: VariableExpression = {
        ...expr,
        fieldAccess: expr.fieldAccess.slice(0, -1),
      };
      if (expr.accessChain) {
        const trimmed = this.trimLastFieldFromAccessChain(expr.accessChain);
        if (trimmed) {
          baseExpr.accessChain = trimmed;
        } else {
          delete baseExpr.accessChain;
        }
      }
      objectCode =
        this.generateVariableExpression(baseExpr) +
        this.memberAccessSeparator(currentType);
    }

    return { objectCode, propertyName: propName };
  }

  /**
   * Remove the last field step from an access chain (for bit access / property trim).
   * Returns undefined if the chain becomes empty.
   */
  private trimLastFieldFromAccessChain(
    chain: AccessStep[],
  ): AccessStep[] | undefined {
    const trimmed = [...chain];
    for (let i = trimmed.length - 1; i >= 0; i--) {
      if (trimmed[i]!.kind === "field") {
        trimmed.splice(i, 1);
        break;
      }
    }
    return trimmed.length > 0 ? trimmed : undefined;
  }

  /**
   * Check if a type name refers to any user-defined type (FB, interface, or struct/UDT).
   * These types should NOT get the IEC_ prefix.
   */
  protected isUserDefinedType(typeName: string): boolean {
    const upper = typeName.toUpperCase();
    return (
      this.knownFBTypes.has(upper) ||
      this.knownInterfaceTypes.has(upper) ||
      this.knownStructTypes.has(upper) ||
      this.knownProgramTypes.has(upper)
    );
  }

  /**
   * Enter a new scope for code generation: the members in `varBlocks` and the
   * locals in `localBlocks` (method parameters and variables). Members follow
   * the member-mangling rule of the block that declares them, inherited ones
   * included; locals keep their names and hide a member of the same name.
   */
  private enterScope(
    varBlocks: VarBlock[],
    localBlocks: VarBlock[] = [],
  ): void {
    this.currentScopeVarTypes.clear();
    this.currentScopeVarRefKinds.clear();
    this.currentScopeVarTypeRefs.clear();
    this.currentScopeExternals.clear();
    this.stringRefParams.clear();
    this.inheritedMemberNames.clear();
    this.memberMangledNames.clear();
    this.registerInheritedMemberNames();
    for (const block of varBlocks) this.registerScopeBlock(block, true);
    for (const block of localBlocks) this.registerScopeBlock(block, false);
  }

  private registerScopeBlock(block: VarBlock, member: boolean): void {
    for (const decl of block.declarations) {
      for (const name of decl.names) {
        const upper = name.toUpperCase();
        if (block.blockType === "VAR_EXTERNAL")
          this.currentScopeExternals.add(upper);
        this.currentScopeVarTypes.set(upper, decl.type.name);
        this.currentScopeVarTypeRefs.set(upper, decl.type);
        if (
          decl.type.referenceKind !== undefined &&
          decl.type.referenceKind !== "none"
        ) {
          this.currentScopeVarRefKinds.set(upper, decl.type.referenceKind);
        }
        if (!member) {
          this.memberMangledNames.delete(upper);
        } else if (
          needsMemberMangling(name, decl.type.name, {
            isUserDefinedType: (t) => this.isUserDefinedType(t),
            methodNames: this.currentFBMethodNames,
          })
        ) {
          this.memberMangledNames.set(upper, `${name}_`);
        }
      }
    }
  }

  /**
   * C++ names of the members the current block inherits, where they differ
   * from the ST name: by each local base's own mangling rule, or as recorded
   * for a library base.
   */
  private registerInheritedMemberNames(): void {
    if (this.currentFBExtends === undefined) return;
    for (const base of fbLineage(this.currentFBExtends, this.fbLookup)) {
      if (this.ast?.functionBlocks.includes(base) === true) {
        const methodNames = this.fbMemberMethodNames.get(
          base.name.toUpperCase(),
        );
        for (const block of base.varBlocks) {
          for (const decl of block.declarations) {
            for (const name of decl.names) {
              this.inheritedMemberNames.add(name.toUpperCase());
              const cpp = mangledMemberName(name, decl.type.name, {
                isUserDefinedType: (t) => this.isUserDefinedType(t),
                methodNames,
              });
              if (cpp !== name) {
                this.memberMangledNames.set(name.toUpperCase(), cpp);
              }
            }
          }
        }
        continue;
      }
      for (const v of this.libraryMembers(base.name)) {
        this.inheritedMemberNames.add(v.name.toUpperCase());
        if (v.cppName !== undefined && v.cppName !== v.name) {
          this.memberMangledNames.set(v.name.toUpperCase(), v.cppName);
        }
      }
    }
  }

  /** Record the STRING / WSTRING VAR_IN_OUT and VAR_OUTPUT parameters among a function's or method's blocks. */
  private registerStringRefParams(varBlocks: readonly VarBlock[]): void {
    for (const block of varBlocks) {
      if (block.blockType !== "VAR_IN_OUT" && block.blockType !== "VAR_OUTPUT")
        continue;
      for (const decl of block.declarations) {
        if (this.stringParamBinding(decl.type) === undefined) continue;
        for (const name of decl.names)
          this.stringRefParams.set(name.toUpperCase(), name);
      }
    }
  }

  /** C++ name of a string reference parameter named by `expr` with no access path, else undefined. */
  private stringRefParam(expr: Expression): string | undefined {
    if (
      expr.kind !== "VariableExpression" ||
      expr.isDereference ||
      expr.subscripts.length > 0 ||
      expr.fieldAccess.length > 0 ||
      (expr.accessChain !== undefined && expr.accessChain.length > 0)
    )
      return undefined;
    return this.stringRefParams.get(expr.name.toUpperCase());
  }

  /**
   * Exit the current scope, clearing variable type tracking.
   */
  private exitScope(): void {
    this.currentScopeVarTypes.clear();
    this.stringRefParams.clear();
    this.currentScopeExternals.clear();
    this.inheritedMemberNames.clear();
  }

  /**
   * The `GlobalVar<V>` a name in the current body accesses, as a pointer expression, or undefined when the name is
   * not a shared global: a PROGRAM's or function block's VAR_EXTERNAL member pointer, or the file-scope object of a
   * top-level VAR_GLOBAL (reached by name or through VAR_EXTERNAL) or of a CONFIGURATION global a function reaches
   * through VAR_EXTERNAL. A local or member of the same name hides the global.
   */
  private sharedGlobalPointer(
    name: string,
  ): { ptr: string; composite: boolean; typeName?: string } | undefined {
    const upper = name.toUpperCase();
    if (this.programExternals.has(upper)) {
      return {
        ptr: this.resolveVariableBaseName(name),
        composite: this.compositeExternals.has(upper),
      };
    }
    const external = this.currentScopeExternals.has(upper);
    if (
      (this.currentScopeVarTypes.has(upper) && !external) ||
      this.inheritedMemberNames.has(upper)
    ) {
      return undefined;
    }
    const gvar =
      this.sharedUnitGlobals.get(upper) ??
      (external ? this.sharedConfigurationGlobals.get(upper) : undefined);
    if (gvar === undefined) return undefined;
    const ns = this.projectModel
      ? getProjectNamespace(this.projectModel)
      : "strucpp";
    return {
      ptr: `(&${ns}::${gvar.name})`,
      composite:
        gvar.arrayDimensions !== undefined || !isElementaryType(gvar.typeName),
      typeName: gvar.typeName,
    };
  }

  /** Upper-cased element type of an array type, through nested and named arrays; the type itself otherwise. */
  private arrayBaseTypeName(typeName: string): string {
    let current = typeName.toUpperCase();
    for (let depth = 0; depth < MAX_TYPE_ALIAS_DEPTH && this.ast; depth++) {
      const element = resolveArrayElementTypeUtil(current, this.ast);
      if (element === undefined) break;
      current = element.toUpperCase();
    }
    return current;
  }

  /**
   * Topologically sort function blocks so that FBs containing instances of
   * other FBs, directly or as array elements, are emitted after their
   * dependencies (Kahn's algorithm).
   */
  private topologicalSortFBs(
    fbs: CompilationUnit["functionBlocks"],
  ): CompilationUnit["functionBlocks"] {
    if (fbs.length <= 1) return fbs;

    // Build name → FB mapping
    const fbMap = new Map<string, (typeof fbs)[0]>();
    for (const fb of fbs) {
      fbMap.set(fb.name.toUpperCase(), fb);
    }

    // Build adjacency: fbName → set of FB names it depends on (has as members)
    const deps = new Map<string, Set<string>>();
    for (const fb of fbs) {
      const fbDeps = new Set<string>();
      for (const block of fb.varBlocks) {
        for (const decl of block.declarations) {
          const typeName = this.arrayBaseTypeName(decl.type.name);
          if (fbMap.has(typeName) && typeName !== fb.name.toUpperCase()) {
            fbDeps.add(typeName);
          }
        }
      }
      // Also check EXTENDS (parent FB must come first)
      if (fb.extends) {
        const parentUpper = fb.extends.toUpperCase();
        if (fbMap.has(parentUpper)) {
          fbDeps.add(parentUpper);
        }
      }
      deps.set(fb.name.toUpperCase(), fbDeps);
    }

    // Kahn's algorithm
    const inDegree = new Map<string, number>();
    for (const fb of fbs) {
      inDegree.set(
        fb.name.toUpperCase(),
        deps.get(fb.name.toUpperCase())!.size,
      );
    }

    const queue: string[] = [];
    for (const [name, degree] of inDegree) {
      if (degree === 0) queue.push(name);
    }

    const sorted: (typeof fbs)[0][] = [];
    while (queue.length > 0) {
      const name = queue.shift()!;
      sorted.push(fbMap.get(name)!);

      // Reduce in-degree for FBs that depend on this one
      for (const [fbName, fbDeps] of deps) {
        if (fbDeps.has(name)) {
          fbDeps.delete(name);
          const newDeg = inDegree.get(fbName)! - 1;
          inDegree.set(fbName, newDeg);
          if (newDeg === 0) queue.push(fbName);
        }
      }
    }

    // If cycle detected, append remaining in original order
    if (sorted.length < fbs.length) {
      for (const fb of fbs) {
        if (!sorted.includes(fb)) {
          sorted.push(fb);
        }
      }
    }

    return sorted;
  }

  /**
   * Check if a function call statement is actually an FB invocation.
   * Returns the FB type name if it is, undefined otherwise.
   *
   * `isElementCall` distinguishes `units[0]()` from `units()`: there the
   * declared type is the array, so the instance type is its element type.
   */
  private getFBInvocationType(
    functionName: string,
    isElementCall = false,
  ): string | undefined {
    const declaredType =
      this.currentScopeVarTypes.get(functionName.toUpperCase()) ??
      this.fileScopeGlobalTypes().get(functionName.toUpperCase());
    if (!declaredType) return undefined;
    const varType = isElementCall
      ? this.ast
        ? resolveArrayElementTypeUtil(declaredType, this.ast)
        : undefined
      : declaredType;
    if (
      varType &&
      (this.isFBType(varType) ||
        this.knownProgramTypes.has(varType.toUpperCase()))
    ) {
      return varType;
    }
    return undefined;
  }

  /**
   * Generate code for an FB invocation.
   * Pattern: assign inputs → call operator() → capture outputs
   */
  /**
   * Extract implicit EN/ENO arguments from a function/FB call.
   * Returns the EN condition expression, ENO target variable, and the
   * remaining arguments with EN/ENO stripped out.
   */
  private extractEnEno(args: Argument[]): {
    enExpr: string | null;
    enoVar: string | null;
    filteredArgs: Argument[];
  } {
    let enExpr: string | null = null;
    let enoVar: string | null = null;
    const filteredArgs: Argument[] = [];

    for (const arg of args) {
      const nameUpper = arg.name?.toUpperCase();
      if (nameUpper === "EN" && !arg.isOutput) {
        enExpr = this.generateExpression(arg.value);
      } else if (nameUpper === "ENO" && arg.isOutput) {
        enoVar = this.generateExpression(arg.value);
      } else {
        filteredArgs.push(arg);
      }
    }

    return { enExpr, enoVar, filteredArgs };
  }

  /**
   * Check if a function call argument list contains EN or ENO implicit parameters.
   */
  private hasEnEno(args: Argument[]): boolean {
    return args.some((a) => {
      const n = a.name?.toUpperCase();
      return (n === "EN" && !a.isOutput) || (n === "ENO" && a.isOutput);
    });
  }

  /**
   * Emit an EN/ENO wrapper around a body-emitting callback.
   *
   * Two ENO sinks are reflected uniformly:
   *   - `enoVar`              — the caller's `ENO => var` binding, if any.
   *   - `instanceEnoTarget`   — the FB instance's implicit ENO member
   *                             (e.g. `inst.ENO`), passed for FB calls so
   *                             `IF inst.ENO THEN ...` reads the right
   *                             value.  null for plain function calls.
   *
   * Both sinks are written every time so they can't carry stale values
   * across calls.  Per IEC 61131-3 §6.4.1.3, ENO defaults to TRUE when
   * EN is omitted — so an unguarded call writes TRUE to every sink it
   * has, which also overwrites any FALSE left behind by a prior gated
   * invocation.
   */
  private emitEnEnoWrapper(
    indent: string,
    enExpr: string | null,
    enoVar: string | null,
    emitBody: (bodyIndent: string) => void,
    instanceEnoTarget: string | null = null,
  ): void {
    const targets = [enoVar, instanceEnoTarget].filter(
      (t): t is string => t !== null,
    );
    const writeTargets = (atIndent: string, value: boolean): void => {
      for (const t of targets) {
        this.emit(`${atIndent}${t} = ${value};`);
      }
    };

    if (enExpr !== null) {
      const bodyIndent = indent + this.options.indent;
      this.emit(`${indent}if (${enExpr}) {`);
      emitBody(bodyIndent);
      writeTargets(bodyIndent, true);
      this.emit(`${indent}} else {`);
      writeTargets(bodyIndent, false);
      this.emit(`${indent}}`);
    } else {
      emitBody(indent);
      writeTargets(indent, true);
    }
  }

  /** A block that declares its own EN or ENO takes them as ordinary parameters instead of the implicit pins. */
  private generateFBInvocation(
    call: FunctionCallExpression,
    indent: string,
  ): void {
    const rawName = this.resolveVariableBaseName(call.functionName);

    const sharedRoot =
      call.instance === undefined
        ? this.sharedGlobalPointer(call.functionName)
        : call.instance.kind === "VariableExpression" &&
            !call.instance.isDereference
          ? this.sharedGlobalPointer(call.instance.name)
          : undefined;

    // `units[0](…)` invokes an element rather than a bare instance: the target
    // is the subscripted expression, and the FB type is the array's element
    // type. Everything below (input assignment, the call, inout copy-back,
    // output capture) then works against that expression unchanged.
    const instanceName =
      sharedRoot !== undefined
        ? ""
        : call.instance !== undefined
          ? this.generateExpression(call.instance)
          : (this.memberMangledNames.get(rawName.toUpperCase()) ?? rawName);

    // Resolve FB type for positional argument mapping
    const fbTypeName = this.getFBInvocationType(
      call.functionName,
      call.instance !== undefined,
    );
    const signature =
      fbTypeName !== undefined
        ? this.instanceCallSignature(fbTypeName)
        : undefined;

    const ownEnEno =
      signature?.params.some((p) => p.name === "EN" || p.name === "ENO") ??
      false;
    const { enExpr, enoVar, filteredArgs } = ownEnEno
      ? { enExpr: null, enoVar: null, filteredArgs: call.arguments }
      : this.extractEnEno(call.arguments);
    const bound =
      signature !== undefined
        ? boundParameters(
            bindCallArguments(signature.params, filteredArgs, call.sourceSpan, {
              calleeLabel: `function block '${fbTypeName ?? ""}'`,
              positionalParams: signature.positionalParams,
            }),
          )
        : undefined;
    const paramName = (arg: Argument): string | undefined =>
      bound !== undefined ? bound.get(arg)?.name : arg.name?.toUpperCase();

    if (sharedRoot !== undefined) {
      const instance = call.instance;
      const { prelude, text: instanceTail } =
        instance !== undefined && instance.kind === "VariableExpression"
          ? this.hoistLockedIndices(() =>
              this.renderAccessTail(
                "(*__glk)",
                instance,
                instance.name.toUpperCase(),
              ),
            )
          : { prelude: [], text: "(*__glk)" };
      this.emitSharedFBInvocation(
        call,
        indent,
        sharedRoot.ptr,
        instanceTail,
        prelude,
        fbTypeName,
        filteredArgs,
        paramName,
        enExpr,
        enoVar,
      );
      return;
    }

    // Assign input parameters (named or positional)
    let positionalIndex = 0;
    for (const arg of filteredArgs) {
      if (arg.isOutput) continue;
      const param = paramName(arg);
      if (param !== undefined) {
        this.emit(
          `${indent}${instanceName}.${this.fbParamMemberName(arg.name ?? param, fbTypeName)} = ${this.generateExpression(arg.value)};`,
        );
      } else {
        this.emit(
          `${indent}// WARNING: ${arg.name === undefined ? `positional argument ${positionalIndex}` : `argument '${arg.name}'`} could not be resolved`,
        );
      }
      if (arg.name === undefined) positionalIndex++;
    }

    // Call the FB/program execution body, wrapped with EN/ENO logic.
    // Pass the FB instance's ENO field so source code can read
    // `inst.ENO` after the invocation and see the right value.
    this.emitEnEnoWrapper(
      indent,
      enExpr,
      enoVar,
      (bi) => {
        this.emitPOUCallLine(instanceName, call.functionName, bi);
      },
      `${instanceName}.ENO`,
    );

    // Copy VAR_IN_OUT parameters back to the caller's variables. FB inout params
    // are stored as by-value members and copied IN before the call; without this
    // copy-OUT the callee's mutations would be discarded (true inout semantics
    // require both directions). Mirrors the graphical-language convention of
    // tying an inout pin on both sides. A follow-up strucpp branch replaces this
    // copy-in/copy-out with by-reference (pointer) inout members.
    const inoutParams = fbTypeName
      ? this.fbInoutParams.get(fbTypeName.toUpperCase())
      : undefined;
    if (inoutParams && inoutParams.size > 0) {
      for (const arg of filteredArgs) {
        if (arg.isOutput) continue;
        const param = paramName(arg);
        if (
          arg.name !== undefined &&
          param !== undefined &&
          inoutParams.has(param)
        ) {
          this.emitCaptureToLvalue(
            arg.value,
            `${instanceName}.${this.fbParamMemberName(arg.name, fbTypeName)}`,
            indent,
          );
        }
      }
    }

    // Capture output arguments (=> syntax), excluding ENO (already handled)
    for (const arg of filteredArgs) {
      if (
        arg.name !== undefined &&
        arg.isOutput &&
        paramName(arg) !== undefined
      ) {
        this.emitCaptureToLvalue(
          arg.value,
          `${instanceName}.${this.fbParamMemberName(arg.name, fbTypeName)}`,
          indent,
        );
      }
    }
  }

  /**
   * Call a function block instance held by a shared global as one access under that global's mutex: argument and EN
   * values are evaluated before the lock, the inputs, the call and the copy of the outputs and VAR_IN_OUT values run
   * inside it, and the copies are written to their targets after it is released.
   */
  private emitSharedFBInvocation(
    call: FunctionCallExpression,
    indent: string,
    ptr: string,
    instanceTail: string,
    instancePrelude: readonly string[],
    fbTypeName: string | undefined,
    args: Argument[],
    paramName: (arg: Argument) => string | undefined,
    enExpr: string | null,
    enoVar: string | null,
  ): void {
    if (fbTypeName === undefined) {
      throw new Error(
        `Internal error: no function block type for the call of shared global '${call.functionName}'.`,
      );
    }
    const fbClass = this.mapVarTypeToCpp(fbTypeName);
    const inner = indent + this.options.indent;
    const body = inner + this.options.indent;
    const temp = (): string => `__gfb_${this.tempVarCounter++}`;
    const inoutParams = this.fbInoutParams.get(fbTypeName.toUpperCase());

    const inputs: Array<{ member: string; temp: string }> = [];
    const copies: Array<{ member: string; temp: string; target: Expression }> =
      [];
    this.emit(`${indent}{`);
    for (const arg of args) {
      const param = paramName(arg);
      if (param === undefined) continue;
      const member = this.fbParamMemberName(arg.name ?? param, fbTypeName);
      if (arg.isOutput) {
        if (arg.name === undefined) continue;
      } else {
        const t = temp();
        this.emit(`${inner}auto ${t} = ${this.generateExpression(arg.value)};`);
        inputs.push({ member, temp: t });
        if (arg.name === undefined || inoutParams?.has(param) !== true) {
          continue;
        }
      }
      const t = temp();
      this.emit(`${inner}decltype(${fbClass}::${member}) ${t}{};`);
      copies.push({ member, temp: t, target: arg.value });
    }
    const enTemp = enExpr !== null ? temp() : null;
    if (enTemp !== null) this.emit(`${inner}bool ${enTemp} = ${enExpr};`);
    const enoTemp = enoVar !== null ? temp() : null;
    if (enoTemp !== null) this.emit(`${inner}bool ${enoTemp} = false;`);

    for (const line of instancePrelude) this.emit(`${inner}${line}`);
    this.emit(`${inner}${ptr}->with_lock([&](auto* __glk) {`);
    this.emit(`${body}auto& __gfb = ${instanceTail};`);
    for (const input of inputs) {
      this.emit(`${body}__gfb.${input.member} = ${input.temp};`);
    }
    this.emitEnEnoWrapper(
      body,
      enTemp,
      enoTemp,
      (bi) => {
        this.emitPOUCallLine("__gfb", call.functionName, bi);
      },
      "__gfb.ENO",
    );
    for (const copy of copies) {
      this.emit(`${body}${copy.temp} = __gfb.${copy.member};`);
    }
    this.emit(`${inner}});`);
    for (const copy of copies) {
      this.emitCaptureToLvalue(copy.target, copy.temp, inner);
    }
    if (enoTemp !== null) this.emit(`${inner}${enoVar} = ${enoTemp};`);
    this.emit(`${indent}}`);
  }

  /**
   * Parameters of a call to a function block or program instance of type `typeName`, from the unit's blocks and
   * programs and the linked libraries' blocks; undefined when the type's declaration is not known.
   */
  private instanceCallSignature(
    typeName: string,
  ): { params: CallParam[]; positionalParams: number } | undefined {
    return instanceSignature<CallParam>(
      typeName,
      (upper) => {
        const local = this.ast?.functionBlocks.find(
          (fb) => fb.name.toUpperCase() === upper,
        );
        return local !== undefined
          ? {
              params: declaredCallParams(local.varBlocks),
              extends: local.extends,
            }
          : this.libraryFBCallParams.get(upper);
      },
      (upper) => {
        const program = this.ast?.programs.find(
          (p) => p.name.toUpperCase() === upper,
        );
        return program !== undefined
          ? declaredCallParams(program.varBlocks)
          : undefined;
      },
    );
  }

  /**
   * Emit `<target> = <source>` where `source` is an already-rendered C++
   * expression. If `target` is a composite / array shared global (VAR_EXTERNAL
   * to a composite VAR_GLOBAL), the write goes through the global's mutex via
   * with_lock (a with_lock read result is an rvalue and can't be assigned to).
   * Used for FB VAR_IN_OUT copy-back and `=>` output capture.
   */
  private emitCaptureToLvalue(
    target: Expression,
    source: string,
    indent: string,
  ): void {
    if (this.emitConfigurationGlobalStore(target, source, indent)) return;
    const shared =
      target.kind === "VariableExpression" && !target.isDereference
        ? this.sharedGlobalPointer(target.name)
        : undefined;
    if (
      target.kind === "VariableExpression" &&
      shared !== undefined &&
      (shared.composite || target.fieldAccess.length > 0)
    ) {
      const ptr = shared.ptr;
      const { prelude, text: lv } = this.hoistLockedIndices(() =>
        this.renderAccessTail("(*__glk)", target, target.name.toUpperCase()),
      );
      for (const line of prelude) this.emit(`${indent}${line}`);
      this.emit(
        `${indent}${ptr}->with_lock([&](auto* __glk){ ${lv} = ${source}; });`,
      );
      return;
    }
    // Scalar VAR_EXTERNAL capture → the shared global is a pointer, so its value
    // is read via `->read()` (an rvalue) and written via `->write()`. Assigning
    // to `->read()` fails to compile, so route the write through the pointer,
    // mirroring the scalar-external branch of generateAssignmentStatement.
    if (
      target.kind === "VariableExpression" &&
      target.fieldAccess.length === 0 &&
      shared !== undefined
    ) {
      this.emit(`${indent}${shared.ptr}->write(${source});`);
      return;
    }
    this.referenceTargets.add(target);
    this.emit(`${indent}${this.generateExpression(target)} = ${source};`);
  }

  /**
   * C++ name of a member the current FB declares, by the member-mangling rule
   * (type-name or hierarchy method-name collision). Records it in
   * memberMangledNames when it differs from the ST name.
   */
  private mangleMemberIfNeeded(name: string, stTypeName: string): string {
    const mangled = mangledMemberName(name, stTypeName, {
      isUserDefinedType: (t) => this.isUserDefinedType(t),
      methodNames: this.currentFBMethodNames,
    });
    if (mangled !== name) {
      this.memberMangledNames.set(name.toUpperCase(), mangled);
    }
    return mangled;
  }

  /**
   * C++ member name for a parameter of the function block being invoked, by the
   * same rule its declaration used (see member-mangling.ts).
   *
   * An FB whose input is named after its own type, or after a method of its
   * class hierarchy, is declared with a trailing underscore — so assigning
   * through the bare name reaches a member that does not exist. Left alone when
   * the FB type is unknown, which only disables the check.
   */
  private fbParamMemberName(
    paramName: string,
    fbTypeName: string | undefined,
  ): string {
    if (fbTypeName === undefined) return paramName;
    return this.needsFieldMangling(
      paramName,
      this.resolveMemberType(fbTypeName, paramName),
      fbTypeName,
    )
      ? `${paramName}_`
      : paramName;
  }

  /**
   * Whether `parent.field` is declared with a trailing underscore. The block
   * that declares the field decides: a local block by the member-mangling rule
   * with its own method names, a library block by the name its manifest
   * records. A struct field only has the type-name rule.
   */
  protected needsFieldMangling(
    fieldName: string,
    fieldTypeName: string | undefined,
    parentTypeName?: string,
  ): boolean {
    const owner =
      parentTypeName === undefined
        ? undefined
        : this.memberOwner(parentTypeName, fieldName);
    if (owner?.kind === "library") {
      return (
        owner.cppName !== undefined &&
        owner.cppName.toUpperCase() !== fieldName.toUpperCase()
      );
    }
    const methodsOf = owner?.kind === "local" ? owner.block : parentTypeName;
    return needsMemberMangling(fieldName, fieldTypeName, {
      isUserDefinedType: (t) => this.isUserDefinedType(t),
      methodNames:
        methodsOf !== undefined
          ? this.fbMemberMethodNames.get(methodsOf.toUpperCase())
          : undefined,
    });
  }

  /**
   * The block of `typeName`'s lineage that declares `fieldName`: a local block
   * by name, or a library block with the C++ name its manifest records.
   */
  private memberOwner(
    typeName: string,
    fieldName: string,
  ):
    | { kind: "local"; block: string }
    | { kind: "library"; cppName: string | undefined }
    | undefined {
    const upper = fieldName.toUpperCase();
    for (const fb of fbLineage(typeName, this.fbLookup)) {
      if (this.ast?.functionBlocks.includes(fb) === true) {
        const declares = fb.varBlocks.some((b) =>
          b.declarations.some((d) =>
            d.names.some((n) => n.toUpperCase() === upper),
          ),
        );
        if (declares) return { kind: "local", block: fb.name };
        continue;
      }
      const member = this.libraryMembers(fb.name).find(
        (v) => v.name.toUpperCase() === upper,
      );
      if (member) return { kind: "library", cppName: member.cppName };
    }
    return undefined;
  }

  /** Variables a library block exports: inputs, outputs, in-outs and locals. */
  private libraryMembers(name: string): VariableSymbol[] {
    const library = this._symbolTables?.lookupFunctionBlock(name);
    if (library === undefined) return [];
    return [
      ...library.inputs,
      ...library.outputs,
      ...library.inouts,
      ...library.locals,
    ];
  }

  /** Inputs to member naming for `ast`: the block lookup and each block's reserved method names. */
  protected initMemberNaming(ast: CompilationUnit): void {
    this.fbLookup = functionBlockLookup(ast, this._symbolTables);
    this.fbMemberMethodNames = methodNamesByBlock(ast, this.fbLookup);
  }

  /**
   * Resolve the base name for a variable. Subclasses can override to add
   * prefixes (e.g., "s." for SETUP variables in test codegen).
   */
  protected resolveVariableBaseName(name: string): string {
    return name;
  }

  /**
   * Emit the call line for a POU (FB or program) invocation.
   * Subclasses can override to change the call pattern (e.g., ".run()" for programs).
   */
  protected emitPOUCallLine(
    instanceName: string,
    _rawName: string,
    indent: string,
  ): void {
    this.emit(`${indent}${instanceName}();`);
  }

  /**
   * Initialiser for a project-model variable, or undefined when the member
   * should be left to its default constructor.
   *
   * Shared by the PROGRAM constructor initialiser lists and the file-scope
   * VAR_GLOBAL definitions so all three agree on how a declaration initialises.
   */
  private projectVarInitializer(
    decl: ProjectVarDeclaration,
  ): string | undefined {
    // References (REF_TO / REFERENCE TO) and pointers (POINTER TO) wrap a
    // pointer internally and must be default-constructed (unbound/null) —
    // `name(0)` is ambiguous for IEC_REF_TO, and also for IEC_Ptr, which has an
    // integer-address ctor (the `0` literal matches both the nullptr_t and the
    // uintptr_t overload). The default ctor sets the pointer to nullptr, which
    // is exactly the IEC default. References are bound later via REF= / :=
    // REF(); pointers via := ADR()/&.
    if (
      decl.referenceKind === "ref_to" ||
      decl.referenceKind === "reference_to" ||
      decl.referenceKind === "pointer_to"
    ) {
      return undefined;
    }
    if (decl.initialValue) {
      return this.generateInitializer(
        decl.initialValue,
        this.mapTypeRefToCpp(this.projectVarToTypeRef(decl)),
        decl.typeName,
      );
    }
    // Composite types (struct, enum, array, FB instance) report no default here
    // (empty string) and are skipped, so their own default constructor runs.
    const typeDefault = this.getTypeDefaultValue(decl.typeName);
    return typeDefault === "" ? undefined : typeDefault;
  }

  /**
   * Emit C++ for a declaration initialiser.
   *
   * Everything but a structure initializer is an ordinary expression;
   * `structure_initialization` additionally needs the target's C++ type, which
   * only the declaration site knows, so it routes through
   * {@link generateInitializerValue}.
   */
  protected generateInitializer(
    value: Expression,
    cppType: string,
    stTypeName: string | undefined,
  ): string {
    if (!isStructInitializerValue(value)) {
      return this.generateExpression(value);
    }
    return generateInitializerValue(
      value,
      cppType,
      stTypeName,
      this.getStructInitEmitter(),
    );
  }

  /**
   * Hooks {@link generateInitializerValue} uses to resolve element names and
   * nested element types. Reuses the same member-mangling and field-resolution
   * helpers the statement path uses, so `p.X` in a body and `X :=` in an
   * initializer always name the same C++ member.
   */
  private getStructInitEmitter(): StructInitEmitter {
    this.structInitEmitter ??= {
      emitValue: (value: Expression): string => this.generateExpression(value),
      memberName: (
        fieldName: string,
        ownerTypeName: string | undefined,
      ): string =>
        this.needsFieldMangling(
          fieldName,
          this.resolveMemberType(ownerTypeName, fieldName),
          ownerTypeName,
        )
          ? `${fieldName}_`
          : fieldName,
      fieldTypeName: (
        fieldName: string,
        ownerTypeName: string | undefined,
      ): string | undefined => this.resolveMemberType(ownerTypeName, fieldName),
      arrayElementTypeName: (
        typeName: string | undefined,
      ): string | undefined =>
        typeName !== undefined && typeName !== "" && this.ast
          ? resolveArrayElementTypeUtil(typeName, this.ast)
          : undefined,
    };
    return this.structInitEmitter;
  }

  /**
   * Value-initialisation for a type that has no declared initialiser.
   *
   * Returns an empty string for composite types (structs, enums, arrays, FB
   * instances), whose default constructor already does the right thing — the
   * callers use that to skip the member entirely in a constructor initialiser
   * list.
   */
  private getTypeDefaultValue(typeName: string): string {
    const upperType = typeName.toUpperCase();
    if (upperType === "BOOL") return "false";
    if (upperType === "REAL" || upperType === "LREAL") return "0.0";
    if (upperType === "STRING") return '""';
    if (upperType === "WSTRING") return 'u""';

    // Check if it's an elementary type that uses numeric default
    const numericTypes = [
      "SINT",
      "INT",
      "DINT",
      "LINT",
      "USINT",
      "UINT",
      "UDINT",
      "ULINT",
      "BYTE",
      "WORD",
      "DWORD",
      "LWORD",
      "TIME",
      "DATE",
      "TOD",
      "DT",
      "LTIME",
      "LDATE",
      "LTOD",
      "LDT",
      "CHAR",
      "WCHAR",
    ];
    if (numericTypes.includes(upperType)) {
      return "0";
    }

    // User-defined types (structs, enums, arrays, subranges, type aliases)
    // use default initialization - return empty string to skip in initializer list
    return "";
  }

  /**
   * Collect all program instances from a configuration.
   */
  private collectProgramInstances(
    config: ConfigurationDecl,
  ): Array<{ instanceName: string; programType: string; taskName?: string }> {
    const instances: Array<{
      instanceName: string;
      programType: string;
      taskName?: string;
    }> = [];
    for (const resource of config.resources) {
      for (const task of resource.tasks) {
        for (const inst of task.programInstances) {
          instances.push(inst);
        }
      }
    }
    return instances;
  }

  /**
   * Count total tasks in a configuration.
   */
  private countTasks(config: ConfigurationDecl): number {
    let count = 0;
    for (const resource of config.resources) {
      count += resource.tasks.length;
    }
    return count;
  }

  /**
   * Push the descriptor(s) one located declaration produces.
   *
   * A scalar produces one. An ARRAY produces one PER ELEMENT, walking the
   * address forward by one slot each time, so `AT %MW60 : ARRAY [0..66] OF
   * WORD` fills %MW60..%MW126 (openplc-editor#565). The runtime table is flat
   * and knows nothing about aggregates -- the expansion happens here so that
   * every consumer of `locatedVars[]` (the descriptor array, the count, the
   * per-program range, the located-globals list) gets the element-level view
   * without any of them having to understand arrays.
   *
   * Bit addresses advance across the byte boundary (%IX0.7 -> %IX1.0), which
   * is why the step is computed on the linearised index rather than on
   * `byteIndex` alone.
   *
   * `dims` is `undefined` for a non-array. The semantic analyzer has already
   * rejected the array shapes that cannot be laid out linearly (multi-
   * dimensional, non-constant bounds), so anything reaching here with bounds
   * is a single dimension with a known extent.
   */
  /**
   * The dimensions a located declaration actually has, resolving a NAMED
   * ARRAY type the way the semantic analyzer already does.
   *
   * The AST builder writes bounds onto the TypeReference only for an INLINE
   * `ARRAY [a..b] OF T`. A named type (`TYPE Buf : ARRAY [0..9] OF WORD`) has
   * none, so reading `decl.type.arrayDimensions` alone made codegen see a
   * scalar where the analyzer had seen ten slots: one descriptor was emitted
   * and the pointer initialiser called `.raw_ptr()` on the array itself, which
   * does not compile. Resolving by name here keeps the two passes agreeing.
   *
   * Answers `undefined` for anything that is not a single fixed dimension --
   * multi-dimensional and variable-length shapes are rejected in semantics and
   * never reach codegen, so this is a fallback rather than a second opinion.
   */
  private resolveLocatedDims(
    typeName: string,
    dims: Array<{ start: number; end: number }> | undefined,
  ): Array<{ start: number; end: number }> | undefined {
    if (dims && dims.length > 0) return dims;
    if (!this.ast) return undefined;

    const shape = resolveArrayShapeByName(typeName, this.ast);
    if (!shape || shape.dims.length !== 1) return undefined;

    const dim = shape.dims[0];
    return dim ? [dim] : undefined;
  }

  private pushLocatedDescriptors(
    varName: string,
    address: string,
    typeName: string,
    programName: string,
    dims: Array<{ start: number; end: number }> | undefined,
  ): void {
    const parsed = parseLocatedAddress(address);
    if (!parsed) return;

    const resolved = this.resolveLocatedDims(typeName, dims);
    const dim = resolved?.length === 1 ? resolved[0] : undefined;
    if (!dim) {
      this.locatedVars.push({
        varName,
        address,
        area: parsed.area,
        size: parsed.size,
        byteIndex: parsed.byteIndex,
        bitIndex: parsed.bitIndex,
        typeName,
        programName,
      });
      return;
    }

    const isBit = parsed.size === "Bit";
    const baseSlot = isBit
      ? parsed.byteIndex * 8 + parsed.bitIndex
      : parsed.byteIndex;

    for (let iecIndex = dim.start; iecIndex <= dim.end; iecIndex++) {
      const slot = baseSlot + (iecIndex - dim.start);
      this.locatedVars.push({
        varName,
        address,
        area: parsed.area,
        size: parsed.size,
        byteIndex: isBit ? Math.floor(slot / 8) : slot,
        bitIndex: isBit ? slot % 8 : 0,
        typeName,
        programName,
        elementIndex: iecIndex,
      });
    }
  }

  /**
   * Collect a located variable for descriptor array generation.
   */
  private collectLocatedVar(
    varName: string,
    decl: VarDeclaration,
    programName: string,
  ): void {
    if (!decl.address) return;

    this.pushLocatedDescriptors(
      varName,
      decl.address,
      decl.type.name,
      programName,
      // Inline `ARRAY [a..b] OF T`: the AST builder resolves the bounds onto
      // the TypeReference. A named ARRAY type carries none here and is
      // handled by the model path, which resolves the alias first.
      decl.type.arrayDimensions,
    );
  }

  /**
   * Collect a located variable from project model for descriptor array generation.
   */
  private collectLocatedVarFromModel(
    decl: {
      name: string;
      typeName: string;
      address?: string;
      // Explicit `| undefined` (not just `?`): exactOptionalPropertyTypes is
      // on, and callers forward an optional field straight through.
      arrayDimensions?: Array<{ start: number; end: number }> | undefined;
    },
    programName: string,
  ): void {
    if (!decl.address) return;

    this.pushLocatedDescriptors(
      decl.name,
      decl.address,
      decl.typeName,
      programName,
      decl.arrayDimensions,
    );
  }

  /**
   * Generate the located variables descriptor array in the header.
   */
  private generateLocatedVarsDeclaration(): void {
    // Library compilations (no PROGRAM, no CONFIGURATION — only FBs /
    // functions / types) must NOT emit these symbols, otherwise the
    // consumer's program would see two definitions when its preamble
    // includes the library. Top-level program builds always emit them so
    // the runtime sketch can reference `locatedVars` / `locatedVarsCount`
    // unconditionally — including when the user has zero `AT %...`
    // declarations (then we emit a 1-element placeholder array because
    // C++ disallows zero-length arrays at namespace scope; the sketch's
    // binding loop iterates `i < locatedVarsCount` so the placeholder is
    // never accessed at runtime).
    const hasPrograms =
      !!this.projectModel && this.projectModel.programs.size > 0;
    if (!hasPrograms) return;

    const isEmpty = this.locatedVars.length === 0;
    const arrayLen = isEmpty ? 1 : this.locatedVars.length;

    this.emitHeader(
      "// =============================================================================",
    );
    this.emitHeader("// Located Variables Descriptor Array");
    this.emitHeader(
      "// =============================================================================",
    );
    this.emitHeader("");
    this.emitHeader("/**");
    this.emitHeader(" * Located variable descriptors for runtime I/O binding.");
    this.emitHeader(
      " * The runtime iterates this array to bind variables to I/O image tables.",
    );
    this.emitHeader(" */");
    this.emitHeader("");

    // Forward declarations for program instances.
    //
    // One line per DECLARATION, not per descriptor: a located array expands to
    // one descriptor per element, and repeating the same "AT %MW60" line 67
    // times would bury the rest of the header in noise.
    const listed = new Set<string>();
    for (const locVar of this.locatedVars) {
      const scope =
        locVar.programName === "@config"
          ? "configuration"
          : `Program_${locVar.programName}`;
      const line = `// Forward: ${locVar.varName} AT ${locVar.address} in ${scope}`;
      if (listed.has(line)) continue;
      listed.add(line);
      this.emitHeader(line);
    }
    if (isEmpty) {
      this.emitHeader("// (no located variables — placeholder entry only)");
    }
    this.emitHeader("");

    // The actual array will be defined in the implementation file
    // and initialized in the constructor
    this.emitHeader(`extern LocatedVar locatedVars[${arrayLen}];`);
    this.emitHeader(
      `constexpr uint32_t locatedVarsCount = ${this.locatedVars.length};`,
    );
    this.emitHeader("");

    // Located CONFIGURATION VAR_GLOBALs — see generateLocatedGlobalsDefinition()
    // for why the scope has to be stated rather than inferred by the runtime.
    const globalCount = this.locatedVars.filter(
      (v) => v.programName === "@config",
    ).length;
    this.emitHeader("#ifdef STRUCPP_THREADED");
    this.emitHeader(
      `extern void *locatedGlobals[${globalCount === 0 ? 1 : globalCount}];`,
    );
    this.emitHeader(`constexpr uint32_t locatedGlobalsCount = ${globalCount};`);
    this.emitHeader("#endif");
    this.emitHeader("");
  }

  /**
   * Generate the located variables array definition in the implementation.
   */
  private generateLocatedVarsDefinition(): void {
    // Mirror the declaration's library-skip + placeholder logic.
    const hasPrograms =
      !!this.projectModel && this.projectModel.programs.size > 0;
    if (!hasPrograms) return;

    const isEmpty = this.locatedVars.length === 0;
    const arrayLen = isEmpty ? 1 : this.locatedVars.length;

    this.emit(
      "// =============================================================================",
    );
    this.emit("// Located Variables Descriptor Array");
    this.emit(
      "// =============================================================================",
    );
    this.emit("");
    this.emit(`LocatedVar locatedVars[${arrayLen}] = {`);

    if (isEmpty) {
      this.emit(
        `    { LocatedArea::Input, LocatedSize::Bit, 0, 0, {0, 0, 0}, nullptr }  // placeholder; locatedVarsCount is 0`,
      );
    } else {
      for (let i = 0; i < this.locatedVars.length; i++) {
        const locVar = this.locatedVars[i]!;
        const comma = i < this.locatedVars.length - 1 ? "," : "";
        this.emit(
          `    { LocatedArea::${locVar.area}, LocatedSize::${locVar.size}, ` +
            `${locVar.byteIndex}, ${locVar.bitIndex}, {0, 0, 0}, nullptr }${comma}  // ${this.describeLocatedDescriptor(locVar)}`,
        );
      }
    }

    this.emit("};");
    this.emit("");

    this.generateLocatedGlobalsDefinition();
  }

  /**
   * Emit the located-globals pointer array plus its C-linkage accessors.
   *
   * `locatedVars[]` mixes two ownership classes: POU-local `VAR ... AT` (serviced
   * by the owning IEC task around run()) and CONFIGURATION `VAR_GLOBAL ... AT`
   * (owned by no task, so a host dispatcher must copy them at a quiescent frame
   * boundary). The descriptors carry no scope, and a runtime cannot recover it:
   * globals are file-scope singletons that appear nowhere in the configuration
   * object graph. Runtimes previously *inferred* the split from each entry's
   * position in locatedVars[], which broke as soon as a POU declared a located
   * variable and silently stopped servicing every located global.
   *
   * So state it here instead. locatedGlobals[] holds the canonical storage
   * pointer of every located VAR_GLOBAL — the same raw_ptr() value written into
   * locatedVars[].pointer — letting a runtime identify the config-scope entries by
   * pointer identity, independent of array order. Located variables are always
   * elementary types, so every entry is a scalar IECVar and raw_ptr() exists.
   *
   * Emitted only under STRUCPP_THREADED: freestanding targets bind every located
   * variable directly and have no dispatcher, so they would pay RAM for nothing.
   *
   * The accessors are emitted here rather than left to a host runtime's shim so
   * the generated code stays self-contained. A shim referencing these symbols
   * would fail to COMPILE against an older project's generated header, whereas an
   * accessor emitted beside its own array always matches. A runtime predating
   * this simply never resolves the symbols and skips located globals.
   */
  private generateLocatedGlobalsDefinition(): void {
    const globals = this.locatedVars.filter((v) => v.programName === "@config");
    // C++ forbids zero-length arrays at namespace scope; emit a placeholder and
    // report count 0, exactly as locatedVars[] does. That lets a runtime tell
    // "accessors absent" (older project — cannot service globals) apart from
    // "present but count 0" (project genuinely has no located globals).
    const arrayLen = globals.length === 0 ? 1 : globals.length;

    this.emit("#ifdef STRUCPP_THREADED");
    this.emit(
      "// Canonical storage pointers of the located CONFIGURATION VAR_GLOBALs.",
    );
    this.emit(
      "// Populated in the configuration constructor (like locatedVars[] above).",
    );
    this.emit(`void *locatedGlobals[${arrayLen}] = {`);
    if (globals.length === 0) {
      this.emit(`    nullptr  // placeholder; locatedGlobalsCount is 0`);
    } else {
      for (let i = 0; i < globals.length; i++) {
        const g = globals[i]!;
        const comma = i < globals.length - 1 ? "," : "";
        this.emit(
          `    nullptr${comma}  // ${this.describeLocatedDescriptor(g)}`,
        );
      }
    }
    this.emit("};");
    this.emit("");
    this.emit(
      "// C linkage: a host runtime is built once and loads many .so files, so it",
    );
    this.emit(
      "// cannot reach namespaced C++ symbols by mangled name portably.",
    );
    this.emit(
      'extern "C" void *const *strucpp_get_located_globals(void) { return locatedGlobals; }',
    );
    this.emit(
      'extern "C" uint32_t strucpp_get_located_global_count(void) { return locatedGlobalsCount; }',
    );
    this.emit("#endif  // STRUCPP_THREADED");
    this.emit("");
  }

  /**
   * This program's contiguous slice [offset, offset+count) of the project-wide
   * locatedVars[] table. The table is built in program-iteration order, so a
   * single program's located vars are contiguous. Used by the STRUCPP_THREADED
   * located_range() override so the runtime can scope located I/O copy-in/out
   * to the owning task.
   */
  private locatedRangeForProgram(programName: string): {
    offset: number;
    count: number;
  } {
    let offset = -1;
    let count = 0;
    for (let i = 0; i < this.locatedVars.length; i++) {
      if (this.locatedVars[i]!.programName === programName) {
        if (offset < 0) offset = i;
        count++;
      }
    }
    return { offset: offset < 0 ? 0 : offset, count };
  }

  /**
   * Generate initialization code for located variable pointers.
   * Called from within a program constructor.
   */
  private generateLocatedVarPointerInit(
    programName: string,
    indent: string = "    ",
    // Member accessor between the variable name and `.raw_ptr()`. Empty for
    // program-local `VAR AT` (the member is the IEC value directly); ".value"
    // for configuration VAR_GLOBAL (the member is a GlobalVar<V> wrapper).
    memberAccess: string = "",
  ): void {
    const progVars = this.locatedVars.filter(
      (v) => v.programName === programName,
    );
    if (progVars.length === 0) return;

    this.emit(`${indent}// Initialize located variable pointers`);
    // Walk the global array by position rather than looking each entry back
    // up by name. A located ARRAY contributes one descriptor per element, all
    // sharing a varName, so a name lookup (`findIndex`) resolves every one of
    // them to the FIRST slot: element 0 would be bound N times and elements
    // 1..N-1 left null (openplc-editor#565). The index is right here anyway.
    for (let index = 0; index < this.locatedVars.length; index++) {
      const locVar = this.locatedVars[index]!;
      if (locVar.programName !== programName) continue;
      this.emit(
        `${indent}locatedVars[${index}].pointer = ${this.locatedStorageExpr(locVar, memberAccess)};`,
      );
    }

    // Configuration VAR_GLOBALs additionally record their storage pointer in
    // locatedGlobals[], which is what lets a host runtime tell config-scope
    // entries from POU-local ones without guessing from array position. Emitted
    // here (rather than as a static initializer) because raw_ptr() is not a
    // constant expression, and to keep it beside the locatedVars[] population it
    // must agree with.
    if (programName === "@config") {
      this.emit("#ifdef STRUCPP_THREADED");
      this.emit(`${indent}// Initialize located-global pointers`);
      for (let g = 0; g < progVars.length; g++) {
        const locVar = progVars[g]!;
        this.emit(
          `${indent}locatedGlobals[${g}] = ${this.locatedStorageExpr(locVar, memberAccess)};`,
        );
      }
      this.emit("#endif");
    }
  }

  /**
   * The C++ expression yielding the storage a descriptor binds to.
   *
   * Scalar: `name[.value].raw_ptr()`. Array element: `name[.value][i].raw_ptr()`,
   * where `i` is the IEC index — `IEC_ARRAY_1D::operator[]` maps the declared
   * index range onto its internal storage, so the declared index is what goes
   * in, not a zero-based offset.
   */
  private locatedStorageExpr(
    locVar: LocatedVarDescriptor,
    memberAccess: string,
  ): string {
    const element =
      locVar.elementIndex === undefined ? "" : `[${locVar.elementIndex}]`;
    return `${locVar.varName}${memberAccess}${element}.raw_ptr()`;
  }

  /**
   * How a descriptor labels itself in the generated table's trailing comment.
   *
   * For an array element this is the address the element actually occupies,
   * not the array's declared base — 67 rows all reading `AT %MW60` would tell
   * a reader nothing about which slot each row binds.
   */
  private describeLocatedDescriptor(locVar: LocatedVarDescriptor): string {
    if (locVar.elementIndex === undefined) {
      return `${locVar.varName} AT ${locVar.address}`;
    }
    const areaChar = { Input: "I", Output: "Q", Memory: "M" }[locVar.area];
    const sizeChar = {
      Bit: "X",
      Byte: "B",
      Word: "W",
      DWord: "D",
      LWord: "L",
    }[locVar.size];
    const offset =
      locVar.size === "Bit"
        ? `${locVar.byteIndex}.${locVar.bitIndex}`
        : `${locVar.byteIndex}`;
    return `${locVar.varName}[${locVar.elementIndex}] AT %${areaChar}${sizeChar}${offset}`;
  }

  /**
   * Emit a line to the implementation output.
   */
  protected emit(line: string): void {
    this.output.push(line);
    this.currentLine++;
  }

  /**
   * Emit a line to the header output.
   */
  private emitHeader(line: string): void {
    this.headerOutput.push(line);
    this.currentHeaderLine++;
  }

  /**
   * Emit a #line directive before implementation code for source-level debugging.
   */
  private emitLineDirective(stLine: number): void {
    if (this.options.lineDirectives) {
      const fn = (
        this.options.lineDirectiveFileName ?? this.options.fileName
      ).replaceAll("\\", "/");
      this.emit(`#line ${stLine} "${fn}"`);
    }
  }

  /**
   * Emit a #line directive before header code for source-level debugging.
   */
  private emitHeaderLineDirective(stLine: number): void {
    if (this.options.lineDirectives) {
      const fn = (
        this.options.lineDirectiveFileName ?? this.options.fileName
      ).replaceAll("\\", "/");
      this.emitHeader(`#line ${stLine} "${fn}"`);
    }
  }

  /**
   * Record a line mapping from ST to C++.
   * Used in Phase 3+ for debugging support.
   */
  private recordLineMapping(stLine: number, cppStartLine: number): void {
    // currentLine points to the *next* line to be emitted, so the last
    // emitted line is currentLine - 1.
    const lastEmittedLine = this.currentLine - 1;
    const existing = this.lineMap.get(stLine);
    if (existing !== undefined) {
      existing.cppEndLine = lastEmittedLine;
    } else {
      this.lineMap.set(stLine, {
        cppStartLine,
        cppEndLine: lastEmittedLine,
      });
    }
  }

  private recordHeaderLineMapping(
    stLine: number,
    headerStartLine: number,
  ): void {
    const lastEmittedHeaderLine = this.currentHeaderLine - 1;
    const existing = this.headerLineMap.get(stLine);
    if (existing !== undefined) {
      existing.cppEndLine = lastEmittedHeaderLine;
    } else {
      this.headerLineMap.set(stLine, {
        cppStartLine: headerStartLine,
        cppEndLine: lastEmittedHeaderLine,
      });
    }
  }
}

/**
 * Generate C++ code from a compilation unit.
 * Convenience function that creates a generator and runs code generation.
 */
export function generateCode(
  ast: CompilationUnit,
  symbolTables: SymbolTables,
  options?: Partial<CodeGenOptions>,
): CodeGenResult {
  const generator = new CodeGenerator(symbolTables, options);
  return generator.generate(ast);
}
