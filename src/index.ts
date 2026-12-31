// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ - IEC 61131-3 Structured Text to C++ Compiler
 *
 * Main entry point for the STruC++ compiler library.
 * This module exports the public API for programmatic usage.
 */

import {
  CompileOptions,
  CompileResult,
  CompileError,
  AnalysisResult,
  SourceSpan,
} from "./types.js";
import { parse as parseSource } from "./frontend/parser.js";
import { suggestionForParseError } from "./frontend/parser-error-message-provider.js";
import { buildAST } from "./frontend/ast-builder.js";
import type { IToken } from "chevrotain";
import { attachAttributes } from "./frontend/attributes.js";
import { transpileILSource } from "./il/il-transpiler.js";
import { buildProjectModel } from "./project-model.js";
import { SymbolTables } from "./semantic/symbol-table.js";
import { SemanticAnalyzer } from "./semantic/analyzer.js";
import { isHostOwned } from "./semantic/instance-paths.js";
import type {
  InstancePathEntry,
  InstancePathOptions,
} from "./semantic/instance-paths.js";
import { CodeGenerator } from "./backend/codegen.js";
import {
  generateDebugTable,
  type DebugMapV2,
} from "./backend/debug-table-gen.js";
import { StdFunctionRegistry } from "./semantic/std-function-registry.js";
import type {
  CompilationUnit,
  FunctionCallExpression,
  FunctionBlockDeclaration,
  InterfaceDeclaration,
  TypeReference,
  ASTNode,
} from "./frontend/ast.js";
import { mergeCompilationUnits } from "./merge.js";
import { lowerInlineTypes } from "./frontend/lower-inline-types.js";
import {
  lowerSfcBlocks,
  needsSfcTypes,
  redeclaredSfcTypes,
  SFC_TYPES_SOURCE,
} from "./frontend/lower-sfc-blocks.js";
import { applyTypeDefaults } from "./frontend/type-defaults.js";
import { walkAST } from "./ast-utils.js";
import {
  libraryInterfaceDeclarations,
  registerLibrarySymbols,
} from "./library/library-loader.js";
import type {
  HeaderRequirement,
  LibraryChunk,
  StlibArchive,
} from "./library/library-manifest.js";
import {
  chunkHeaders,
  findUnmetRequirements,
  formatUnmetRequirement,
  RequirementIndex,
  type UnmetRequirement,
} from "./library/library-requirements.js";
import { annotateErrorsWithPouContext } from "./diagnostic-pou-context.js";
import { recordTestBuildContext } from "./testing/build-context.js";

/**
 * Default compilation options
 */
export const defaultOptions: CompileOptions = {
  debug: false,
  lineMapping: true,
  optimizationLevel: 0,
};

/** Conservative include-path character set: alphanumerics, dot, slash,
 *  hyphen, underscore, plus.  Disallows quotes, backslashes, and newlines
 *  so a `pouIncludes` entry can never break out of `#include "..."` and
 *  splice unintended directives into a generated TU. */
const INCLUDE_PATH_RE = /^[\w./+-]+$/;

/**
 * Reject obviously-malformed option values up front so misuse surfaces as
 * a thrown error from the API entry point, not as broken C++ later in
 * the pipeline.  Keep the checks narrow: the goal is to close foot-guns
 * without becoming a schema validator.
 */
function validateCompileOptions(options: CompileOptions): void {
  for (const include of options.pouIncludes ?? []) {
    if (typeof include !== "string" || !INCLUDE_PATH_RE.test(include)) {
      throw new TypeError(
        `pouIncludes entry ${JSON.stringify(include)} is not a valid include filename ` +
          `(allowed characters: alphanumerics, '.', '/', '-', '_', '+').`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Library tree-shaking: only include libraries whose symbols are referenced
// ---------------------------------------------------------------------------

/** What the unit's library use resolved to: the chunks to emit, requirement errors, and host headers to include. */
interface UsedSymbols {
  /** Reachable chunks, by library name. */
  byLibrary: Map<string, Set<string>>;
  /** One error per unmet requirement of a library POU the unit uses. */
  errors: CompileError[];
  /** Headers the reachable chunks need, in archive and chunk order. */
  chunkHeaders: string[];
}

/** How the unit names a symbol: calls it, reads it as a variable, or names it as a type or base. */
type ReferenceKind = "call" | "variable" | "type";

/**
 * Whether a reference of these kinds is a use of a chunk of this kind, rather than another symbol of the same name
 * (a local variable named like a library block, say).
 */
function referencesChunk(
  kinds: ReadonlySet<ReferenceKind>,
  chunkKind: LibraryChunk["kind"],
): boolean {
  switch (chunkKind) {
    case "function":
      return kinds.has("call");
    case "functionBlock":
      return kinds.has("type");
    case "type":
      return kinds.has("type") || kinds.has("variable");
    case "inlineGlobal":
      return kinds.has("variable");
  }
}

/**
 * Function-level tree-shake: determine which library chunks are
 * reachable from the user's AST and need to be emitted into the
 * final `generated.hpp` / `generated.cpp`.
 *
 * Walks every kind of cross-symbol reference the codegen relies on
 * (function calls, variable & inline-global reads, type references,
 * FB inheritance / interface implements), maps each name through a
 * symbol→chunk index built across all archives, then BFS-traverses
 * the chunk dep graph baked into each archive at library compile
 * time.
 *
 * Every chunk the unit uses has its requirements checked first (see
 * `library-requirements.ts`): one the build cannot satisfy is an error
 * naming the POU, and is not emitted. A chunk whose name only matches
 * another kind of symbol is skipped silently, as are unsatisfiable chunks
 * in test builds and `wholeLibraries`, which are reachable except for them.
 *
 * Returns the reachable subset of each archive. Archives whose entry is
 * empty (or absent) contribute nothing to the user's output.
 *
 * Test builds bypass the shake: every chunk of every archive is
 * declared reachable so the test harness sees the full symbol set
 * regardless of what the source AST happens to reference. Libraries named
 * in `wholeLibraries` are reachable whole, with what their chunks depend on.
 * With `instancePaths` in external mode, the host-owned programs, configurations
 * and non-CONSTANT top-level globals, which are not emitted, reach nothing.
 *
 * The reachable set is seeded from the names the user AST references, with how and where each is first referenced.
 */
function collectUsedSymbols(
  ast: CompilationUnit,
  archives: StlibArchive[],
  includeEverything: boolean,
  wholeLibraries: ReadonlySet<string> = new Set(),
  instancePaths: InstancePathOptions = {},
  providedHeaders?: readonly HeaderRequirement[],
): UsedSymbols {
  const requirementIndex = new RequirementIndex(archives);
  const unmetCache = new Map<string, UnmetRequirement[]>();
  const unmetOf = (library: string, chunk: string): UnmetRequirement[] => {
    const key = `${library}:${chunk}`;
    const cached = unmetCache.get(key);
    if (cached) return cached;
    const unmet = findUnmetRequirements(
      requirementIndex.resolve(library, chunk).requirements,
      {
        libraries: archives,
        ...(providedHeaders !== undefined ? { providedHeaders } : {}),
      },
    );
    unmetCache.set(key, unmet);
    return unmet;
  };
  const result = (
    byLibrary: Map<string, Set<string>>,
    errors: CompileError[],
  ): UsedSymbols => ({
    byLibrary,
    errors,
    chunkHeaders: headersOfChunks(byLibrary, archives),
  });

  // When asked to include everything (test builds), short-circuit.
  if (includeEverything) {
    const all = new Map<string, Set<string>>();
    for (const archive of archives) {
      const chunkNames = new Set<string>();
      for (const chunk of archive.chunks ?? []) {
        if (unmetOf(archive.manifest.name, chunk.name).length > 0) continue;
        chunkNames.add(chunk.name);
      }
      all.set(archive.manifest.name, chunkNames);
    }
    return result(all, []);
  }

  // Build symbol→{library, chunk} index across every archive.  Names
  // are uppercased to match how chunks are keyed (the codegen
  // normalises every emitted identifier to uppercase before sealing
  // chunk boundaries).
  const symbolIndex = new Map<
    string,
    { library: string; chunk: string; kind: LibraryChunk["kind"] }
  >();
  // Per-library chunk-name lookup so the dep BFS can resolve chunks
  // it already named when the consumer didn't reference them directly.
  const chunkByKey = new Map<string, { library: string; chunk: string }>();

  for (const archive of archives) {
    const libName = archive.manifest.name;
    for (const chunk of archive.chunks ?? []) {
      const entry = { library: libName, chunk: chunk.name };
      symbolIndex.set(chunk.name.toUpperCase(), { ...entry, kind: chunk.kind });
      chunkByKey.set(`${libName}:${chunk.name}`, entry);
    }
  }

  const referencedNames = new Map<
    string,
    { kinds: Set<ReferenceKind>; span: SourceSpan | undefined }
  >();
  const reference = (
    name: string,
    kind: ReferenceKind,
    node: ASTNode,
  ): void => {
    const key = name.toUpperCase();
    const entry = referencedNames.get(key);
    if (entry) {
      entry.kinds.add(kind);
      return;
    }
    referencedNames.set(key, {
      kinds: new Set([kind]),
      span: node.sourceSpan,
    });
  };
  const ownInterfaces = ast.interfaces.filter((i) => i.library === undefined);
  const emitted = (node: ASTNode): boolean => !isHostOwned(node, instancePaths);
  const ownUnit: CompilationUnit = {
    ...ast,
    interfaces: ownInterfaces,
    programs: ast.programs.filter(emitted),
    configurations: ast.configurations.filter(emitted),
    globalVarBlocks: ast.globalVarBlocks.filter(
      (block) => block.isConstant || emitted(block),
    ),
  };
  walkAST(ownUnit, (node: ASTNode): void => {
    switch (node.kind) {
      case "FunctionCallExpression": {
        const fc = node as FunctionCallExpression;
        reference(fc.functionName, "call", node);
        break;
      }
      case "VariableExpression": {
        // Inline-global reads (e.g. `MATH.PI2`) show up as
        // VariableExpression with name="MATH".
        const ve = node as unknown as { name: string };
        reference(ve.name, "variable", node);
        break;
      }
      case "TypeReference": {
        const tr = node as TypeReference;
        reference(tr.name, "type", node);
        if (tr.elementTypeName) {
          reference(tr.elementTypeName, "type", node);
        }
        break;
      }
      case "FunctionBlockDeclaration": {
        const fbd = node as FunctionBlockDeclaration;
        if (fbd.extends) reference(fbd.extends, "type", node);
        if (fbd.implements) {
          for (const iface of fbd.implements) {
            reference(iface, "type", node);
          }
        }
        break;
      }
      case "InterfaceDeclaration": {
        const id = node as InterfaceDeclaration;
        if (id.extends) {
          for (const base of id.extends) {
            reference(base, "type", node);
          }
        }
        break;
      }
    }
  });

  // BFS through the chunk dep graph.
  const reachable = new Set<string>(); // keys: "<library>:<chunk>"
  const queue: Array<{ library: string; chunk: string }> = [];
  const errors: CompileError[] = [];

  const seed = (entry: { library: string; chunk: string }): void => {
    const key = `${entry.library}:${entry.chunk}`;
    if (!reachable.has(key)) {
      reachable.add(key);
      queue.push(entry);
    }
  };
  for (const [name, ref] of referencedNames) {
    const entry = symbolIndex.get(name);
    if (!entry) continue;
    const unmet = unmetOf(entry.library, entry.chunk);
    if (unmet.length === 0) {
      seed(entry);
      continue;
    }
    if (!referencesChunk(ref.kinds, entry.kind)) continue;
    for (const u of unmet) {
      errors.push({
        message: formatUnmetRequirement(
          { name: entry.chunk, library: entry.library },
          u,
        ),
        line: ref.span?.startLine ?? 0,
        column: ref.span?.startCol ?? 0,
        severity: "error",
        ...(ref.span?.file !== undefined && ref.span.file !== ""
          ? { file: ref.span.file }
          : {}),
      });
    }
  }
  for (const archive of archives) {
    if (!wholeLibraries.has(archive.manifest.name)) continue;
    for (const chunk of archive.chunks ?? []) {
      if (unmetOf(archive.manifest.name, chunk.name).length > 0) continue;
      seed({ library: archive.manifest.name, chunk: chunk.name });
    }
  }

  // Build a fast lookup from "<library>:<chunk>" → chunk object so
  // the BFS can read each chunk's pre-computed deps without rescanning.
  const chunkLookup = new Map<
    string,
    {
      archive: StlibArchive;
      chunk: NonNullable<StlibArchive["chunks"]>[number];
    }
  >();
  for (const archive of archives) {
    for (const chunk of archive.chunks ?? []) {
      chunkLookup.set(`${archive.manifest.name}:${chunk.name}`, {
        archive,
        chunk,
      });
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const lookup = chunkLookup.get(`${cur.library}:${cur.chunk}`);
    if (!lookup) continue;
    for (const dep of lookup.chunk.deps) {
      const depKey = `${dep.library}:${dep.name}`;
      if (reachable.has(depKey)) continue;
      const target = chunkByKey.get(depKey);
      if (!target) continue;
      reachable.add(depKey);
      queue.push(target);
    }
  }

  // Group reachable chunks by library.
  const byLibrary = new Map<string, Set<string>>();
  for (const key of reachable) {
    const sepIdx = key.indexOf(":");
    const lib = key.slice(0, sepIdx);
    const name = key.slice(sepIdx + 1);
    let set = byLibrary.get(lib);
    if (!set) {
      set = new Set();
      byLibrary.set(lib, set);
    }
    set.add(name);
  }

  return result(byLibrary, errors);
}

/** Headers the reachable chunks need (see `chunkHeaders`), in archive and chunk order. */
function headersOfChunks(
  byLibrary: ReadonlyMap<string, ReadonlySet<string>>,
  archives: readonly StlibArchive[],
): string[] {
  const headers: string[] = [];
  for (const archive of archives) {
    const names = byLibrary.get(archive.manifest.name);
    if (!names || names.size === 0) continue;
    for (const chunk of archive.chunks ?? []) {
      if (!names.has(chunk.name)) continue;
      for (const header of chunkHeaders(archive, chunk)) {
        if (!headers.includes(header.name)) headers.push(header.name);
      }
    }
  }
  return headers;
}

// ---------------------------------------------------------------------------
// Shared pipeline
// ---------------------------------------------------------------------------

/** Names a unit's namespace cannot take: C++ keywords and alternative tokens, and `std`. */
const RESERVED_NAMESPACES = new Set(
  (
    "alignas alignof and and_eq asm auto bitand bitor bool break case catch char char8_t char16_t char32_t class " +
    "compl concept const consteval constexpr constinit const_cast continue co_await co_return co_yield decltype " +
    "default delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline " +
    "int long mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public register " +
    "reinterpret_cast requires return short signed sizeof static static_assert static_cast struct switch template " +
    "this thread_local throw true try typedef typeid typename union unsigned using virtual void volatile wchar_t " +
    "while xor xor_eq std"
  ).split(" "),
);

/** A unit-level name a library INTERFACE must not reuse. */
interface DeclaredName {
  kind: "TYPE" | "FUNCTION_BLOCK" | "INTERFACE";
  name: string;
  library?: string;
  sourceSpan: SourceSpan;
}

/**
 * An error for each function or function block name two linked libraries both declare, and for each project POU
 * whose name a linked library declares: one of them would hide the other.
 *
 * A project FUNCTION_BLOCK may share the name of a C/C++ or Python library block (`implementation` set): STruC++
 * emits no chunk for such a block, and the consumer adds it to the program as an ST stub of the same name.
 */
function duplicatePouErrors(
  ast: CompilationUnit,
  archives: readonly StlibArchive[],
): CompileError[] {
  const errors: CompileError[] = [];
  const owners = new Map<
    string,
    { library: string; kind: string; native: boolean }
  >();
  const seenLibraries = new Set<string>();
  for (const archive of archives) {
    const library = archive.manifest.name;
    if (seenLibraries.has(library)) continue;
    seenLibraries.add(library);
    const pous = [
      ...archive.manifest.functions.map((f) => ({
        name: f.name,
        kind: "function",
        native: false,
      })),
      ...archive.manifest.functionBlocks.map((fb) => ({
        name: fb.name,
        kind: "function block",
        native: fb.implementation !== undefined,
      })),
    ];
    for (const pou of pous) {
      const key = pou.name.toUpperCase();
      const owner = owners.get(key);
      if (owner === undefined) {
        owners.set(key, { library, kind: pou.kind, native: pou.native });
      } else if (owner.library !== library) {
        errors.push({
          message: `'${pou.name}' is declared by two linked libraries: ${owner.kind} of library '${owner.library}' and ${pou.kind} of library '${library}'; link only one of them or rename the block in one.`,
          line: 0,
          column: 0,
          severity: "error",
        });
      }
    }
  }
  const projectPous = [
    ...ast.functions.map((p) => ({ pou: p, kind: "FUNCTION" })),
    ...ast.functionBlocks.map((p) => ({ pou: p, kind: "FUNCTION_BLOCK" })),
    ...ast.programs.map((p) => ({ pou: p, kind: "PROGRAM" })),
  ];
  for (const { pou, kind } of projectPous) {
    const owner = owners.get(pou.name.toUpperCase());
    if (owner === undefined) continue;
    if (owner.native && kind === "FUNCTION_BLOCK") continue;
    errors.push({
      message: `${kind} '${pou.name}' has the name of a ${owner.kind} of library '${owner.library}'; rename it.`,
      line: pou.sourceSpan.startLine,
      column: pou.sourceSpan.startCol,
      severity: "error",
      ...(pou.sourceSpan.file !== undefined
        ? { file: pou.sourceSpan.file }
        : {}),
    });
  }
  return errors;
}

/** A warning for each attribute pragma that is not `{attribute 'name' [:= 'value']}`, so a typo is not silent. */
function warnUnreadablePragmas(
  pragmas: readonly IToken[],
  source: string,
  file: string,
  warnings: CompileError[],
): void {
  for (const p of pragmas) {
    const text = source.slice(
      p.startOffset,
      (p.endOffset ?? p.startOffset) + 1,
    );
    warnings.push({
      message: `Attribute pragma ${text.replace(/\s+/g, " ")} is ignored: write it as {attribute 'name'} or {attribute 'name' := 'value'}.`,
      line: p.startLine ?? 0,
      column: p.startColumn ?? 0,
      severity: "warning",
      file,
    });
  }
}

interface PipelineResult {
  ast: CompilationUnit | undefined;
  projectModel: import("./project-model.js").ProjectModel | undefined;
  symbolTables: SymbolTables | undefined;
  errors: CompileError[];
  warnings: CompileError[];
  allArchives: StlibArchive[];
  mergedOptions: CompileOptions;
  /** Paths reached from `instance_paths` POUs, set once semantic analysis ran. */
  instancePaths?: InstancePathEntry[];
}

/**
 * Run phases 1-5 of the compilation pipeline (parse → AST → project model →
 * library loading → semantic analysis).
 *
 * @param continueOnError - When true (analyze mode), wraps each phase in
 *   try/catch and never aborts early so partial results are returned.
 *   When false (compile mode), aborts at each phase boundary on errors.
 *
 * Type defaults are applied again after inline types are lowered, so an inline subrange starts at its lower limit.
 */
function runPipeline(
  source: string,
  options: Partial<CompileOptions>,
  continueOnError: boolean,
): PipelineResult {
  const mergedOptions = { ...defaultOptions, ...options };
  validateCompileOptions(mergedOptions);
  const errors: CompileError[] = [];
  const warnings: CompileError[] = [];
  let ast: CompilationUnit | undefined;
  let projectModel: import("./project-model.js").ProjectModel | undefined;
  let symbolTables: SymbolTables | undefined;
  let instancePaths: InstancePathEntry[] | undefined;
  const allArchives: StlibArchive[] = [];

  // Phase 0: IL→ST transpilation (if source contains IL bodies)
  let effectiveSource = source;
  {
    const ilResult = transpileILSource(source, mergedOptions.fileName);
    if (ilResult.hasIL) {
      effectiveSource = ilResult.stSource;
      for (const err of ilResult.errors) {
        const entry: CompileError = {
          message: err.message,
          line: err.line,
          column: err.column,
          severity: err.severity,
        };
        if (err.file) entry.file = err.file;
        errors.push(entry);
      }
      if (errors.length > 0 && !continueOnError) {
        return {
          ast,
          projectModel,
          symbolTables,
          errors,
          warnings,
          allArchives,
          mergedOptions,
        };
      }
    }
  }

  // Phase 1: Parse ST source to CST
  const parseResult = parseSource(effectiveSource);
  if (parseResult.errors.length > 0) {
    for (const err of parseResult.errors) {
      // Chevrotain's IRecognitionException — only the fields we
      // actually read are typed here.  `context.ruleStack` is the
      // chain of rules being parsed at the failure point; the
      // innermost rule (last entry) drives the suggestion lookup.
      const errObj = err as {
        message?: string;
        token?: {
          startLine?: number;
          startColumn?: number;
          tokenType?: { name?: string };
        };
        context?: { ruleStack?: string[] };
      };
      const ruleStack = errObj.context?.ruleStack ?? [];
      const ruleName = ruleStack[ruleStack.length - 1] ?? "";
      const suggestion = suggestionForParseError(
        ruleName,
        errObj.token as Parameters<typeof suggestionForParseError>[1],
      );
      const entry: CompileError = {
        message: errObj.message ?? "Parse error",
        line: errObj.token?.startLine ?? 0,
        column: errObj.token?.startColumn ?? 0,
        severity: "error",
      };
      if (mergedOptions.fileName) entry.file = mergedOptions.fileName;
      if (suggestion) entry.suggestion = suggestion;
      errors.push(entry);
    }
    // In analyze mode, continue with partial CST from Chevrotain recovery.
    // In compile mode, abort immediately.
    if (!continueOnError) {
      return {
        ast,
        projectModel,
        symbolTables,
        errors,
        warnings,
        allArchives,
        mergedOptions,
      };
    }
  }

  // Phase 2: Build AST from CST (supports multi-file via additionalSources)
  if (!parseResult.cst) {
    errors.push({
      message: "Parse failed: no CST produced",
      line: 0,
      column: 0,
      severity: "error",
    });
    return {
      ast,
      projectModel,
      symbolTables,
      errors,
      warnings,
      allArchives,
      mergedOptions,
    };
  }

  try {
    const globalConstants = mergedOptions.globalConstants;
    const primaryAst = buildAST(
      parseResult.cst,
      mergedOptions.fileName ?? "main.st",
      globalConstants,
    );
    warnUnreadablePragmas(
      attachAttributes(primaryAst, parseResult.pragmas, parseResult.tokens),
      effectiveSource,
      mergedOptions.fileName ?? "main.st",
      warnings,
    );
    const units: CompilationUnit[] = [primaryAst];

    // Parse additional source files. Each gets the same Phase 0
    // IL→ST transpilation as the primary source — without it, an IL
    // POU surfaced through `additionalSources` (e.g. the editor's
    // per-POU split of program.st) would reach the ST parser as
    // raw IL and fail with a confusing "expecting Identifier but
    // found 'LD'" error.
    if (mergedOptions.additionalSources) {
      for (const addlSource of mergedOptions.additionalSources) {
        let effectiveAddlSource = addlSource.source;
        const addlIlResult = transpileILSource(
          addlSource.source,
          addlSource.fileName,
        );
        if (addlIlResult.hasIL) {
          effectiveAddlSource = addlIlResult.stSource;
          for (const err of addlIlResult.errors) {
            const entry: CompileError = {
              message: err.message,
              line: err.line,
              column: err.column,
              severity: err.severity,
            };
            if (err.file) entry.file = err.file;
            else entry.file = addlSource.fileName;
            errors.push(entry);
          }
          if (errors.length > 0 && !continueOnError) {
            continue;
          }
        }

        const addlParseResult = parseSource(effectiveAddlSource);
        if (addlParseResult.errors.length > 0) {
          for (const err of addlParseResult.errors) {
            const errObj = err as {
              message?: string;
              token?: { startLine?: number; startColumn?: number };
            };
            errors.push({
              message: errObj.message ?? "Parse error",
              line: errObj.token?.startLine ?? 0,
              column: errObj.token?.startColumn ?? 0,
              severity: "error",
              file: addlSource.fileName,
            });
          }
          // In compile mode, skip files with parse errors.
          // In analyze mode, try to build from the partial CST.
          if (!continueOnError) {
            continue;
          }
        }
        if (addlParseResult.cst) {
          try {
            const addlAst = buildAST(
              addlParseResult.cst,
              addlSource.fileName,
              globalConstants,
            );
            warnUnreadablePragmas(
              attachAttributes(
                addlAst,
                addlParseResult.pragmas,
                addlParseResult.tokens,
              ),
              effectiveAddlSource,
              addlSource.fileName,
              warnings,
            );
            units.push(addlAst);
          } catch (e) {
            errors.push({
              message: `AST build failed for ${addlSource.fileName}: ${e instanceof Error ? e.message : String(e)}`,
              line: 0,
              column: 0,
              severity: "error",
              file: addlSource.fileName,
            });
          }
        }
      }
    }

    if (!continueOnError && errors.length > 0) {
      return {
        ast,
        projectModel,
        symbolTables,
        errors,
        warnings,
        allArchives,
        mergedOptions,
      };
    }

    errors.push(...redeclaredSfcTypes(units));
    if (needsSfcTypes(units)) {
      const sfcTypes = parseSource(SFC_TYPES_SOURCE);
      if (sfcTypes.cst) {
        const builtins = buildAST(
          sfcTypes.cst,
          "sfc-types.st",
          globalConstants,
        );
        for (const type of builtins.types) type.builtin = true;
        units.push(builtins);
      }
    }

    ast = mergeCompilationUnits(units);
    const loweringErrors = lowerInlineTypes(ast);
    loweringErrors.push(...lowerSfcBlocks(ast));
    applyTypeDefaults(ast);
    errors.push(...loweringErrors);
    if (!continueOnError && loweringErrors.length > 0) {
      return {
        ast,
        projectModel,
        symbolTables,
        errors,
        warnings,
        allArchives,
        mergedOptions,
      };
    }
  } catch (e) {
    errors.push({
      message: `AST building failed: ${e instanceof Error ? e.message : String(e)}`,
      line: 0,
      column: 0,
      severity: "error",
    });
    if (!continueOnError) {
      return {
        ast,
        projectModel,
        symbolTables,
        errors,
        warnings,
        allArchives,
        mergedOptions,
      };
    }
    // In analyze mode, AST building failure is non-fatal — continue with
    // whatever partial ast is available (may be undefined)
  }

  // Phase 3: Build project model and validate
  if (!ast) {
    // No AST available (parse/build failed completely) — skip remaining phases
    return {
      ast,
      projectModel,
      symbolTables,
      errors,
      warnings,
      allArchives,
      mergedOptions,
    };
  }
  try {
    const projectModelResult = buildProjectModel(ast);
    projectModel = projectModelResult.model;
    const ns = mergedOptions.namespace;
    if (ns !== undefined) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ns) && !RESERVED_NAMESPACES.has(ns)) {
        projectModel.config = { name: ns, namespace: ns, libraries: [] };
      } else {
        errors.push({
          message: `Namespace '${ns}' is not a C++ identifier, or is reserved (a C++ keyword or 'std').`,
          line: 0,
          column: 0,
          severity: "error",
        });
      }
    }
    for (const err of projectModelResult.errors) {
      errors.push({
        message: err.message,
        line: err.line ?? 0,
        column: err.column ?? 0,
        ...(err.endLine ? { endLine: err.endLine } : {}),
        ...(err.endColumn ? { endColumn: err.endColumn } : {}),
        severity: "error",
        ...(err.file ? { file: err.file } : {}),
      });
    }
    for (const warn of projectModelResult.warnings) {
      warnings.push({
        message: warn.message,
        line: warn.line ?? 0,
        column: warn.column ?? 0,
        ...(warn.endLine ? { endLine: warn.endLine } : {}),
        ...(warn.endColumn ? { endColumn: warn.endColumn } : {}),
        severity: "warning",
        ...(warn.file ? { file: warn.file } : {}),
      });
    }
  } catch (e) {
    if (!continueOnError) {
      errors.push({
        message: `Project model failed: ${e instanceof Error ? e.message : String(e)}`,
        line: 0,
        column: 0,
        severity: "error",
      });
      return {
        ast,
        projectModel,
        symbolTables,
        errors,
        warnings,
        allArchives,
        mergedOptions,
      };
    }
    // In analyze mode, project model failure is non-fatal
  }

  if (!continueOnError && errors.length > 0) {
    return {
      ast,
      projectModel,
      symbolTables,
      errors,
      warnings,
      allArchives,
      mergedOptions,
    };
  }

  // Phase 4: Library loading.  Archives arrive pre-loaded;
  // fs-based discovery lives in `strucpp/node`.
  allArchives.push(...(mergedOptions.libraries ?? []));

  if (!continueOnError && errors.length > 0) {
    return {
      ast,
      projectModel,
      symbolTables,
      errors,
      warnings,
      allArchives,
      mergedOptions,
    };
  }

  // Auto-merge library globalConstants into effective constants.
  // Library values provide defaults; user-provided values take priority.
  for (const archive of allArchives) {
    if (archive.globalConstants) {
      if (!mergedOptions.globalConstants) {
        mergedOptions.globalConstants = {};
      }
      for (const [key, value] of Object.entries(archive.globalConstants)) {
        if (!(key in mergedOptions.globalConstants)) {
          mergedOptions.globalConstants[key] = value;
        }
      }
    }
  }

  // Phase 5: Semantic analysis
  let semanticSymbolTables: SymbolTables | undefined;
  if (allArchives.length > 0) {
    semanticSymbolTables = new SymbolTables();
    for (const archive of allArchives) {
      registerLibrarySymbols(archive.manifest, semanticSymbolTables);
    }
    errors.push(...duplicatePouErrors(ast, allArchives));
    const declared = new Map<string, DeclaredName>();
    const declare = (entry: DeclaredName): void => {
      declared.set(entry.name.toUpperCase(), entry);
    };
    for (const t of ast.types)
      declare({ kind: "TYPE", name: t.name, sourceSpan: t.sourceSpan });
    for (const fb of ast.functionBlocks)
      declare({
        kind: "FUNCTION_BLOCK",
        name: fb.name,
        sourceSpan: fb.sourceSpan,
      });
    for (const i of ast.interfaces)
      declare({ kind: "INTERFACE", name: i.name, sourceSpan: i.sourceSpan });
    for (const archive of allArchives) {
      for (const iface of libraryInterfaceDeclarations(archive.manifest)) {
        const clash = declared.get(iface.name.toUpperCase());
        if (clash === undefined) {
          declare({
            kind: "INTERFACE",
            name: iface.name,
            library: archive.manifest.name,
            sourceSpan: iface.sourceSpan,
          });
          ast.interfaces.push(iface);
          continue;
        }
        const other =
          clash.library === undefined
            ? "this program"
            : `library '${clash.library}'`;
        errors.push({
          message: `INTERFACE '${iface.name}' of library '${archive.manifest.name}' clashes with ${clash.kind} '${clash.name}' of ${other}; rename one of them.`,
          line: clash.sourceSpan.startLine,
          column: clash.sourceSpan.startCol,
          severity: "error",
          file: clash.sourceSpan.file,
        });
      }
    }
  }

  // Register global constants in symbol tables
  if (mergedOptions.globalConstants) {
    if (!semanticSymbolTables) {
      semanticSymbolTables = new SymbolTables();
    }
    for (const name of Object.keys(mergedOptions.globalConstants)) {
      try {
        semanticSymbolTables.globalScope.define({
          name,
          kind: "constant",
          declaration:
            undefined as unknown as import("./frontend/ast.js").VarDeclaration,
          type: {
            typeKind: "elementary",
            name: "ULINT",
            sizeBits: 64,
          } as import("./frontend/ast.js").ElementaryType,
        });
      } catch {
        // Ignore duplicate
      }
    }
  }

  try {
    const analyzer = new SemanticAnalyzer();
    const semanticResult = analyzer.analyze(ast, semanticSymbolTables, {
      externalInstancePaths: mergedOptions.externalInstancePaths === true,
      ...(mergedOptions.externalSources !== undefined
        ? { externalSources: mergedOptions.externalSources }
        : {}),
      ...(mergedOptions.plainTopLevelGlobals === true
        ? { plainTopLevelGlobals: true }
        : {}),
    });
    symbolTables = semanticResult.symbolTables;
    instancePaths = semanticResult.instancePaths;
    for (const err of semanticResult.errors) {
      errors.push({
        message: err.message,
        line: err.line ?? 0,
        column: err.column ?? 0,
        ...(err.endLine ? { endLine: err.endLine } : {}),
        ...(err.endColumn ? { endColumn: err.endColumn } : {}),
        severity: "error",
        ...(err.file ? { file: err.file } : {}),
      });
    }
    for (const warn of semanticResult.warnings) {
      warnings.push({
        message: warn.message,
        line: warn.line ?? 0,
        column: warn.column ?? 0,
        ...(warn.endLine ? { endLine: warn.endLine } : {}),
        ...(warn.endColumn ? { endColumn: warn.endColumn } : {}),
        severity: "warning",
        ...(warn.file ? { file: warn.file } : {}),
      });
    }
  } catch (e) {
    if (!continueOnError) {
      errors.push({
        message: `Semantic analysis failed: ${e instanceof Error ? e.message : String(e)}`,
        line: 0,
        column: 0,
        severity: "error",
      });
    }
    // In analyze mode, semantic failure is non-fatal — return whatever we have
  }

  // Annotate errors/warnings with POU + section context so programmatic
  // consumers (e.g. the OpenPLC Editor) can route diagnostics to the
  // right POU tab and remap body-line numbers to the user's view.
  // Skipped silently when no AST is available — the fields remain unset
  // and downstream code falls back to plain (file, line) display.
  if (ast) {
    annotateErrorsWithPouContext(errors, ast);
    annotateErrorsWithPouContext(warnings, ast);
  }

  return {
    ast,
    projectModel,
    symbolTables,
    errors,
    warnings,
    allArchives,
    mergedOptions,
    ...(instancePaths !== undefined ? { instancePaths } : {}),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Compile IEC 61131-3 Structured Text source code to C++.
 *
 * @param source - The ST source code to compile
 * @param options - Compilation options
 * @returns The compilation result containing C++ code and metadata
 *
 * @example
 * ```typescript
 * import { compile } from 'strucpp';
 *
 * const stSource = `
 * PROGRAM Main
 *   VAR counter : INT; END_VAR
 *   counter := counter + 1;
 * END_PROGRAM
 * `;
 *
 * const result = compile(stSource, { debug: true, lineMapping: true });
 * console.log(result.cppCode);
 * console.log(result.lineMap);
 * ```
 *
 * The #include list holds the headers of a library without chunks, whose code is in its headers, and those the used chunks need.
 */
export function compile(
  source: string,
  options: Partial<CompileOptions> = {},
): CompileResult {
  const pipeline = runPipeline(source, options, false);

  if (pipeline.errors.length > 0 || !pipeline.ast) {
    return {
      success: false,
      cppFiles: [],
      cppCode: "",
      headerCode: "",
      lineMap: new Map(),
      headerLineMap: new Map(),
      errors: pipeline.errors,
      warnings: pipeline.warnings,
    };
  }

  // Phase 6: Generate C++ code
  // Function-level tree-shake: figure out which library chunks the
  // user's AST actually reaches (transitively through chunk dep
  // edges), then hand the reachable subset of each archive to the
  // codegen for emission. Test builds bypass the shake — the test
  // harness may reference symbols not present in the source AST.
  const isTestBuild = pipeline.mergedOptions.isTestBuild ?? false;
  const used = collectUsedSymbols(
    pipeline.ast,
    pipeline.allArchives,
    isTestBuild,
    new Set(pipeline.mergedOptions.wholeLibraries ?? []),
    {
      external: pipeline.mergedOptions.externalInstancePaths === true,
      ...(pipeline.mergedOptions.externalSources !== undefined
        ? { externalSources: pipeline.mergedOptions.externalSources }
        : {}),
    },
    pipeline.mergedOptions.providedHeaders,
  );
  if (used.errors.length > 0) {
    annotateErrorsWithPouContext(used.errors, pipeline.ast);
    return {
      success: false,
      cppFiles: [],
      cppCode: "",
      headerCode: "",
      lineMap: new Map(),
      headerLineMap: new Map(),
      errors: used.errors,
      warnings: pipeline.warnings,
    };
  }
  const reachableByArchive = used.byLibrary;

  const libraryHeaders: string[] = [];
  for (const archive of pipeline.allArchives) {
    if ((archive.chunks ?? []).length > 0) continue;
    for (const header of archive.manifest.headers) {
      if (!libraryHeaders.includes(header)) {
        libraryHeaders.push(header);
      }
    }
  }
  for (const header of used.chunkHeaders) {
    if (!libraryHeaders.includes(header)) libraryHeaders.push(header);
  }

  const externalInstancePaths =
    pipeline.mergedOptions.externalInstancePaths === true;

  // Pass semantic symbol tables to codegen so it can use type info from semantic analysis
  const codegen = new CodeGenerator(pipeline.symbolTables, {
    sourceComments: pipeline.mergedOptions.debug,
    lineDirectives: pipeline.mergedOptions.lineDirectives ?? false,
    headerFileName: pipeline.mergedOptions.headerFileName ?? "generated.hpp",
    fileName: pipeline.mergedOptions.fileName ?? "main.st",
    ...(pipeline.mergedOptions.lineDirectiveFileName
      ? { lineDirectiveFileName: pipeline.mergedOptions.lineDirectiveFileName }
      : {}),
    libraryHeaders,
    pouIncludes: pipeline.mergedOptions.pouIncludes ?? [],
    isTestBuild: pipeline.mergedOptions.isTestBuild ?? false,
    globalConstants: pipeline.mergedOptions.globalConstants ?? {},
    ...(pipeline.mergedOptions.separateLibraryFiles === true
      ? { separateLibraryFiles: true }
      : {}),
    ...(externalInstancePaths ? { externalInstancePaths: true } : {}),
    ...(externalInstancePaths &&
    pipeline.mergedOptions.externalSources !== undefined
      ? { externalSources: pipeline.mergedOptions.externalSources }
      : {}),
    ...(pipeline.mergedOptions.emitChunkMarkers
      ? { emitChunkMarkers: true }
      : {}),
    ...(pipeline.mergedOptions.plainTopLevelGlobals === true
      ? { plainTopLevelGlobals: true }
      : {}),
  });
  codegen.setProjectModel(pipeline.projectModel!);

  // Register all library metadata (FB types, field mappings, enum/struct types)
  codegen.registerLibraryArchives(pipeline.allArchives);

  for (const archive of pipeline.allArchives) {
    const reachable = reachableByArchive.get(archive.manifest.name);
    if (!reachable || reachable.size === 0) continue;
    codegen.addLibraryChunks(archive, reachable);
  }

  const codeResult = codegen.generate(pipeline.ast);

  // Collect codegen warnings
  for (const warn of codeResult.warnings) {
    const entry: CompileError = {
      message: warn.message,
      line: warn.line ?? 0,
      column: warn.column ?? 0,
      severity: "warning",
    };
    if (warn.file !== undefined) {
      entry.file = warn.file;
    }
    pipeline.warnings.push(entry);
  }

  // Emit debugger pointer tables + editor manifest. This is best-effort:
  // if projectModel or symbolTables are missing (malformed input), we still
  // return the primary compile output; the debug artifacts are just omitted.
  let debugTableCpp: string | undefined;
  let debugMap: DebugMapV2 | undefined;
  if (
    pipeline.projectModel &&
    pipeline.symbolTables &&
    !externalInstancePaths
  ) {
    const dbg = generateDebugTable(
      pipeline.ast,
      pipeline.projectModel,
      pipeline.symbolTables,
      { md5: pipeline.mergedOptions.md5 ?? "" },
    );
    debugTableCpp = dbg.debugTableCpp;
    debugMap = dbg.debugMap;

    // A RETAIN the walk could not follow all the way down is a WARNING, not an
    // error. The program still builds and its visible surface is still
    // retained; refusing would strand anyone using a third-party .stlib they
    // have no way to rebuild. But the retain is partial, and a partial retain
    // nobody is told about is a fault discovered after a power cycle with
    // nothing in the build to point at — so it is said, every build.
    for (const item of dbg.incomplete) {
      pipeline.warnings.push({
        message: item.reason,
        line: 0,
        column: 0,
        severity: "warning",
      });
    }

    // A leaf the walk could not register is not debuggable: it is absent from
    // the debugger's watch list and from anything built on the debug table,
    // OPC-UA included. That was silent — `skipped` was collected and dropped —
    // so a variable simply was not there, with nothing in the build to say why
    // or which. Same reasoning as `incomplete` above: the program still builds,
    // but a drop nobody is told about is found later, at a debugger that shows
    // nothing, with no thread back to the cause.
    for (const item of dbg.skipped) {
      pipeline.warnings.push({
        message: `${item.path} is not debuggable: ${item.reason}`,
        line: 0,
        column: 0,
        severity: "warning",
      });
    }
  }

  recordTestBuildContext(
    {
      ast: pipeline.ast,
      projectModel: pipeline.projectModel,
      libraryArchives: pipeline.allArchives,
    },
    pipeline.symbolTables,
  );

  return {
    success: true,
    cppFiles: codeResult.cppFiles,
    cppCode: codeResult.cppCode,
    headerCode: codeResult.headerCode,
    ...(codeResult.libraryHeader !== undefined
      ? { libraryHeader: codeResult.libraryHeader }
      : {}),
    lineMap: codeResult.lineMap,
    headerLineMap: codeResult.headerLineMap,
    errors: pipeline.errors,
    warnings: pipeline.warnings,
    ast: pipeline.ast,
    ...(pipeline.projectModel ? { projectModel: pipeline.projectModel } : {}),
    ...(pipeline.symbolTables ? { symbolTables: pipeline.symbolTables } : {}),
    ...(pipeline.allArchives.length > 0
      ? { resolvedLibraries: pipeline.allArchives }
      : {}),
    ...(debugTableCpp !== undefined ? { debugTableCpp } : {}),
    ...(externalInstancePaths && pipeline.instancePaths !== undefined
      ? { instancePaths: pipeline.instancePaths }
      : {}),
    ...(debugMap !== undefined ? { debugMap } : {}),
  };
}

/**
 * Analyze ST source code without code generation.
 * Unlike compile(), returns partial results (AST, symbol tables, project model)
 * even when errors are present, making it suitable for IDE/LSP integration.
 *
 * @param source - The ST source code to analyze
 * @param options - Compilation options (codegen options are ignored)
 * @returns Analysis result with AST, symbol tables, and diagnostics
 */
export function analyze(
  source: string,
  options: Partial<CompileOptions> = {},
): AnalysisResult {
  const pipeline = runPipeline(source, options, true);

  return {
    ...(pipeline.ast ? { ast: pipeline.ast } : {}),
    ...(pipeline.symbolTables ? { symbolTables: pipeline.symbolTables } : {}),
    ...(pipeline.projectModel ? { projectModel: pipeline.projectModel } : {}),
    errors: pipeline.errors,
    warnings: pipeline.warnings,
    stdFunctionRegistry: new StdFunctionRegistry(),
  };
}

/**
 * Parse ST source code and return the AST without code generation.
 * Useful for syntax checking and IDE integration.
 *
 * With `recover`, source with syntax errors still yields the AST the parser recovered, together with the errors, so
 * an editor can keep working on the declarations around the code being typed. Without it, any syntax error means no
 * AST.
 *
 * @param source - The ST source code to parse
 * @param options - `recover`: return a partial AST alongside syntax errors
 * @returns The parsed AST and/or the errors
 */
export function parse(
  source: string,
  options: { recover?: boolean } = {},
): {
  ast?: CompilationUnit;
  errors: CompileError[];
} {
  const errors: CompileError[] = [];

  // Parse ST source to CST
  const parseResult = parseSource(source);
  if (parseResult.errors.length > 0) {
    for (const err of parseResult.errors) {
      // Handle Chevrotain error format
      const errObj = err as {
        message?: string;
        token?: { startLine?: number; startColumn?: number };
      };
      errors.push({
        message: errObj.message ?? "Parse error",
        line: errObj.token?.startLine ?? 0,
        column: errObj.token?.startColumn ?? 0,
        severity: "error",
      });
    }
    if (options.recover !== true) return { errors };
  }

  // Build AST from CST
  if (!parseResult.cst) {
    errors.push({
      message: "Parse failed: no CST produced",
      line: 0,
      column: 0,
      severity: "error",
    });
    return { errors };
  }
  try {
    const ast = buildAST(parseResult.cst);
    attachAttributes(ast, parseResult.pragmas, parseResult.tokens);
    return { ast, errors };
  } catch (e) {
    errors.push({
      message: `AST building failed: ${e instanceof Error ? e.message : String(e)}`,
      line: 0,
      column: 0,
      severity: "error",
    });
    return { errors };
  }
}

/**
 * Get the version of the STruC++ compiler.
 *
 * Three sources, in priority order:
 *   1. STRUCPP_VERSION — esbuild --define constant set by
 *      scripts/bundle.mjs for the standalone binary build.
 *   2. STRUCPP_VERSION_BUILD — value baked into src/version-build.ts
 *      by scripts/rebuild-libs.mjs before tsc runs; ships in the
 *      npm tarball and survives downstream bundling (webpack, asar).
 *   3. Runtime read of package.json — last-resort fallback for
 *      unbundled dev environments. Fails inside re-bundled consumers
 *      because import.meta.url no longer points at the strucpp
 *      module directory; kept only so a hand-built dist/ without
 *      version-build.ts still reports something.
 */
declare const STRUCPP_VERSION: string | undefined;

import { STRUCPP_VERSION_BUILD } from "./version-build.js";

export function getVersion(): string {
  if (typeof STRUCPP_VERSION !== "undefined") {
    return STRUCPP_VERSION;
  }
  if (STRUCPP_VERSION_BUILD) {
    return STRUCPP_VERSION_BUILD;
  }
  return "0.0.0";
}

// Re-export types
export type {
  CompileOptions,
  CompileResult,
  CompileError,
  AnalysisResult,
} from "./types.js";
export type { SourceSpan, LineMapEntry, Severity } from "./types.js";

// Re-export diagnostic formatting helpers
export {
  buildSourceMap,
  formatDiagnostic,
  formatDiagnostics,
} from "./diagnostic-formatter.js";
export type { DiagnosticSource } from "./diagnostic-formatter.js";

// Re-export AST types for LSP integration
export type {
  ASTNode,
  TypedNode,
  CompilationUnit,
  ProgramDeclaration,
  FunctionDeclaration,
  FunctionBlockDeclaration,
  InterfaceDeclaration,
  MethodDeclaration,
  PropertyDeclaration,
  TypeDeclaration,
  VarDeclaration,
  VarBlock,
  VarBlockType,
  Statement,
  Expression,
  VariableExpression,
  InstancePathRef,
  FunctionCallExpression,
  MethodCallExpression,
  LiteralExpression,
  TypeReference,
  IECType,
  ElementaryType,
  ArrayType,
  StructType,
  EnumType,
  ReferenceType,
  FunctionBlockType,
  AccessStep,
  StructDefinition,
  EnumDefinition,
  EnumMember,
} from "./frontend/ast.js";

// Re-export symbol table types
export { SymbolTables, Scope } from "./semantic/symbol-table.js";
export type {
  AnySymbol,
  VariableSymbol,
  ConstantSymbol,
  FunctionSymbol,
  FunctionBlockSymbol,
  ProgramSymbol,
  TypeSymbol,
  EnumValueSymbol,
  SymbolKind,
} from "./semantic/symbol-table.js";

// Re-export standard function registry
export { StdFunctionRegistry } from "./semantic/std-function-registry.js";
export type {
  StdFunctionDescriptor,
  StdFunctionParam,
  TypeConstraint,
} from "./semantic/std-function-registry.js";

// Re-export type utilities
export {
  typeName,
  resolveFieldType,
  resolveArrayElementType,
  ELEMENTARY_TYPES,
  TYPE_CATEGORIES,
  matchesConstraint,
  isAssignable,
  isImplicitlyConvertible,
  getCommonType,
} from "./semantic/type-utils.js";
export { isElementaryType } from "./semantic/type-registry.js";

// Canonical IEC base-type registry — same data published as
// libs/iec-types.json. Downstream tooling that prefers a typed
// import over the JSON artefact can pull these directly.
export {
  IEC_BASE_TYPES,
  lookupBaseType,
  isBaseTypeName,
} from "./semantic/iec-types-data.js";
export type {
  IECTypeMetadata,
  IECWireFormat,
} from "./semantic/iec-types-data.js";

// Re-export project model
export type { ProjectModel } from "./project-model.js";

// Re-export instance paths
export {
  INSTANCE_PATHS_ATTRIBUTE,
  InstancePathIndex,
  hasInstancePathsAttribute,
} from "./semantic/instance-paths.js";
export type {
  InstancePathEntry,
  InstanceLocation,
  DeclaredVariable,
} from "./semantic/instance-paths.js";

// Re-export AST utilities
export {
  walkAST,
  findNodeAtPosition,
  findInnermostExpression,
  collectReferences,
  findEnclosingPOU,
} from "./ast-utils.js";
export type { EnclosingScope } from "./ast-utils.js";

// Re-export library system
export { compileLibrary, compileStlib } from "./library/library-compiler.js";
export {
  loadLibraryManifest,
  loadStlibArchive,
  loadStlibFromBuffer,
  loadStlibFromString,
  registerLibrarySymbols,
  LibraryManifestError,
} from "./library/library-loader.js";
export { getBuiltinStdlibManifest } from "./library/builtin-stdlib.js";
export { extractNamespaceBody } from "./library/library-utils.js";
export type {
  LibraryManifest,
  LibraryCompileResult,
  StlibArchive,
  StlibCompileResult,
  LibraryFunctionEntry,
  LibraryFBEntry,
  LibraryTypeEntry,
  LibraryChunk,
  LibraryDependency,
  LibraryRequirement,
  HeaderRequirement,
} from "./library/library-manifest.js";
export {
  HEADERS_ATTRIBUTE,
  RequirementIndex,
  chunkHeaders,
  describeLibraryVersionRange,
  findUnmetRequirements,
  formatUnmetRequirement,
  functionBlockLineage,
  getLibraryDependencies,
  headerVersionSatisfies,
  libraryVersionSatisfies,
  resolvePouRequirements,
} from "./library/library-requirements.js";
export type {
  BuildEnvironment,
  PouRequirements,
  ResolvedRequirement,
  UnmetRequirement,
} from "./library/library-requirements.js";

// Re-export CODESYS import
export {
  detectFormat,
  importCodesysLibraryFromBytes,
} from "./library/codesys-import/index.js";
export type {
  CodesysFormat,
  CodesysImportResult,
} from "./library/codesys-import/index.js";

// REPL main generator (for build command)
export { generateReplMain } from "./backend/repl-main-gen.js";
export type { ReplMainGenOptions } from "./backend/repl-main-gen.js";

// Pure C++ flag parsers (Node-only build helpers live in `strucpp/node`).
export { extractIncludePaths, splitCxxFlags } from "./cxx-flags.js";

// Test framework
export { parseTestFile } from "./testing/test-parser.js";
export { analyzeTestFile } from "./semantic/analyzer.js";
export {
  generateTestMain,
  buildPOUInfoFromAST,
} from "./backend/test-main-gen.js";
export type { TestMainGenOptions, POUInfo } from "./backend/test-main-gen.js";
export type {
  TestFile,
  TestCase,
  SetupBlock,
  TeardownBlock,
  AssertType,
  AssertCall,
  TestStatement,
} from "./testing/test-model.js";
