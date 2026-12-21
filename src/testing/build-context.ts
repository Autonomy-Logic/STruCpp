// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * What a compile() produced besides its AST and symbol tables: the project
 * model and the library archives it linked. The test framework needs them to
 * analyze and generate a TEST body as a POU body is, and its public entry
 * points take only the AST or the symbol tables, so compile() records the
 * rest here under both.
 */

import type { CompilationUnit } from "../frontend/ast.js";
import type { ProjectModel } from "../project-model.js";
import type { SymbolTables } from "../semantic/symbol-table.js";
import type { StlibArchive } from "../library/library-manifest.js";

/** The parts of a compile() result a test build is generated against. */
export interface TestBuildContext {
  ast: CompilationUnit;
  projectModel: ProjectModel | undefined;
  libraryArchives: StlibArchive[];
}

const byUnit = new WeakMap<CompilationUnit | SymbolTables, TestBuildContext>();

/** Records the context of one compile(), reachable from its AST and its symbol tables. */
export function recordTestBuildContext(
  context: TestBuildContext,
  symbolTables: SymbolTables | undefined,
): void {
  byUnit.set(context.ast, context);
  if (symbolTables) byUnit.set(symbolTables, context);
}

/** The context recorded for an AST or symbol tables compile() returned, if any. */
export function testBuildContextOf(
  key: CompilationUnit | SymbolTables,
): TestBuildContext | undefined {
  return byUnit.get(key);
}
