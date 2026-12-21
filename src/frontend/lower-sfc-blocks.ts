// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * SFC action and transition blocks, inside their PROGRAM/FUNCTION_BLOCK or standalone under
 * `{attribute 'sfc_parent' := '<POU>'}`. FUNCTION_BLOCK parent: lowered to private methods (instance context). PROGRAM
 * parent: lowered to functions, used parent variables (transitively through called blocks) as VAR_IN_OUT, constants as
 * VAR_INPUT; calls rewritten to pass them. Transition: BOOL result, default FALSE.
 */

import type { CompileError, SourceSpan } from "../types.js";
import type {
  Argument,
  ASTNode,
  CompilationUnit,
  ForStatement,
  FunctionCallExpression,
  FunctionDeclaration,
  MethodDeclaration,
  SfcBlockDeclaration,
  Statement,
  TypeReference,
  VarBlock,
  VarBlockType,
  VarDeclaration,
  VariableExpression,
} from "./ast.js";
import { walkAST } from "../ast-utils.js";

/** Attribute naming a standalone block's parent POU. */
export const SFC_PARENT_ATTRIBUTE = "sfc_parent";

/** Types used by the SFC runtime structures, declared when a unit uses them without declaring them. */
export const SFC_TYPE_NAMES: readonly string[] = ["SFC_STEP", "SFC_ACTION"];

/**
 * ST source of the SFC runtime types. Step: `X` active this cycle, `T` time since activation, `_X` active next cycle,
 * `_T` activation clock (the firing cycle), `_FIRST` first active cycle, `_TQ` first active cycle clock. Action: `X` executed this cycle, `_X` active,
 * `_STORED`/`_SD`/`_SL` stored-qualifier latches, `_SD_T`/`_SL_T` SD/SL end clock, set by the step that started them.
 */
export const SFC_TYPES_SOURCE = `TYPE SFC_STEP : STRUCT
  X : BOOL;
  T : TIME;
  _X : BOOL;
  _T : TIME;
  _FIRST : BOOL;
  _TQ : TIME;
END_STRUCT END_TYPE

TYPE SFC_ACTION : STRUCT
  X : BOOL;
  _X : BOOL;
  _STORED : BOOL;
  _SD : BOOL;
  _SL : BOOL;
  _SD_T : TIME;
  _SL_T : TIME;
END_STRUCT END_TYPE
`;

interface ParentVariable {
  name: string;
  type: TypeReference;
  blockType: VarBlockType;
  isConstant: boolean;
}

interface ParentPou {
  name: string;
  varBlocks: VarBlock[];
  body: Statement[];
  /** Present on a FUNCTION_BLOCK: blocks become its methods. */
  methods?: MethodDeclaration[];
}

interface LiftedBlock {
  block: SfcBlockDeclaration;
  functionName: string;
  /** Upper-cased parent variables the body names. */
  uses: Set<string>;
  /** Upper-cased sibling blocks the body calls. */
  calls: Set<string>;
  /** Upper-cased parent variables passed in: its own and those of every called block. */
  variables: Set<string>;
}

function isVariableExpression(node: ASTNode): node is VariableExpression {
  return node.kind === "VariableExpression";
}

function isFunctionCall(node: ASTNode): node is FunctionCallExpression {
  return node.kind === "FunctionCallExpression";
}

function errorAt(span: SourceSpan, message: string): CompileError {
  const error: CompileError = {
    message,
    line: span.startLine,
    column: span.startCol,
    severity: "error",
  };
  if (span.file) error.file = span.file;
  return error;
}

/** One error per declaration named after a built-in SFC type. */
export function redeclaredSfcTypes(
  units: readonly CompilationUnit[],
): CompileError[] {
  const reserved = new Set(SFC_TYPE_NAMES);
  const named = [
    ...units.flatMap((unit) => unit.types),
    ...units.flatMap((unit) => unit.functionBlocks),
    ...units.flatMap((unit) => unit.functions),
    ...units.flatMap((unit) => unit.programs),
  ];
  return named
    .filter((node) => reserved.has(node.name.toUpperCase()))
    .map((node) =>
      errorAt(
        node.sourceSpan,
        `'${node.name}' is a built-in type and cannot be declared.`,
      ),
    );
}

/** Whether `units` use a built-in SFC type anywhere: declarations, arrays, methods, types, SFC blocks. */
export function needsSfcTypes(units: readonly CompilationUnit[]): boolean {
  const wanted = new Set(SFC_TYPE_NAMES);
  let found = false;
  const visit = (node: ASTNode): boolean => {
    if (found) return false;
    if (node.kind === "TypeReference") {
      const type = node as TypeReference;
      found =
        wanted.has(type.name.toUpperCase()) ||
        wanted.has((type.elementTypeName ?? "").toUpperCase());
    }
    return !found;
  };
  for (const unit of units) {
    walkAST(unit, visit);
    for (const block of unit.sfcBlocks ?? []) {
      for (const varBlock of block.varBlocks ?? []) walkAST(varBlock, visit);
    }
    if (found) return true;
  }
  return false;
}

function parentVariables(pou: ParentPou): Map<string, ParentVariable> {
  const variables = new Map<string, ParentVariable>();
  for (const block of pou.varBlocks) {
    for (const decl of block.declarations) {
      for (const name of decl.names) {
        const upper = name.toUpperCase();
        if (variables.has(upper)) continue;
        variables.set(upper, {
          name,
          type: decl.type,
          blockType: block.blockType,
          isConstant: block.isConstant,
        });
      }
    }
  }
  return variables;
}

/** Upper-cased names a body reads as variables and the names it calls. */
function references(body: readonly Statement[]): {
  variables: Set<string>;
  calls: Set<string>;
} {
  const variables = new Set<string>();
  const calls = new Set<string>();
  for (const statement of body) {
    walkAST(statement, (node) => {
      if (isVariableExpression(node)) variables.add(node.name.toUpperCase());
      else if (isFunctionCall(node)) calls.add(node.functionName.toUpperCase());
      else if (node.kind === "ForStatement") {
        variables.add((node as ForStatement).controlVariable.toUpperCase());
      }
    });
  }
  return { variables, calls };
}

function parameterBlock(
  blockType: VarBlockType,
  declarations: VarDeclaration[],
  span: SourceSpan,
): VarBlock {
  return {
    kind: "VarBlock",
    sourceSpan: span,
    blockType,
    isConstant: false,
    isRetain: false,
    isNonRetain: false,
    declarations,
  };
}

function parameter(variable: ParentVariable, span: SourceSpan): VarDeclaration {
  const type: TypeReference = { ...variable.type };
  delete type.inlineDefinition;
  return {
    kind: "VarDeclaration",
    sourceSpan: span,
    names: [variable.name],
    type,
  };
}

function argument(name: string, span: SourceSpan): Argument {
  const value: VariableExpression = {
    kind: "VariableExpression",
    sourceSpan: span,
    name,
    subscripts: [],
    fieldAccess: [],
    isDereference: false,
  };
  return { kind: "Argument", sourceSpan: span, name, isOutput: false, value };
}

/** Lowers the SFC blocks of one parent POU: to methods of a FUNCTION_BLOCK, else to functions. */
function lowerParent(
  pou: ParentPou,
  blocks: SfcBlockDeclaration[],
  takenNames: Set<string>,
  errors: CompileError[],
): FunctionDeclaration[] {
  const variables = parentVariables(pou);
  const lifted = new Map<string, LiftedBlock>();
  for (const block of blocks) {
    const upper = block.name.toUpperCase();
    const what = block.blockKind === "action" ? "Action" : "Transition";
    if (lifted.has(upper)) {
      errors.push(
        errorAt(
          block.sourceSpan,
          `${what} block '${block.name}' is declared more than once for '${pou.name}'.`,
        ),
      );
      continue;
    }
    if (variables.has(upper)) {
      errors.push(
        errorAt(
          block.sourceSpan,
          `${what} block '${block.name}' has the name of a variable of '${pou.name}'.`,
        ),
      );
      continue;
    }
    const functionName = `SFCBLOCK_${pou.name}_${block.name}`.toUpperCase();
    if (takenNames.has(functionName)) {
      errors.push(
        errorAt(
          block.sourceSpan,
          `${what} block '${block.name}' of '${pou.name}' needs the name '${functionName}', which is already used.`,
        ),
      );
      continue;
    }
    takenNames.add(functionName);
    lifted.set(upper, {
      block,
      functionName,
      uses: new Set(),
      calls: new Set(),
      variables: new Set(),
    });
  }

  for (const [upper, entry] of lifted) {
    const refs = references(entry.block.body);
    const locals = new Set<string>();
    for (const varBlock of entry.block.varBlocks ?? []) {
      if (varBlock.blockType !== "VAR") {
        errors.push(
          errorAt(
            varBlock.sourceSpan,
            `Block '${entry.block.name}' can declare only VAR variables: it uses the variables of '${pou.name}'.`,
          ),
        );
      }
      for (const decl of varBlock.declarations) {
        for (const name of decl.names) locals.add(name.toUpperCase());
      }
    }
    for (const name of [...refs.variables, ...refs.calls]) {
      if (variables.has(name) && !locals.has(name)) entry.uses.add(name);
    }
    for (const name of refs.calls) {
      if (lifted.has(name) && !variables.has(name)) entry.calls.add(name);
    }
    if (entry.calls.has(upper)) {
      errors.push(
        errorAt(
          entry.block.sourceSpan,
          `Block '${entry.block.name}' calls itself.`,
        ),
      );
      entry.calls.delete(upper);
    }
  }

  // Variables propagate along block calls; call cycles are refused.
  const resolved = new Set<string>();
  const visiting = new Set<string>();
  const resolve = (upper: string): Set<string> => {
    const entry = lifted.get(upper);
    if (entry === undefined) return new Set();
    if (resolved.has(upper)) return entry.variables;
    if (visiting.has(upper)) {
      errors.push(
        errorAt(
          entry.block.sourceSpan,
          `Block '${entry.block.name}' calls itself through another block.`,
        ),
      );
      return entry.uses;
    }
    visiting.add(upper);
    for (const name of entry.uses) entry.variables.add(name);
    for (const callee of entry.calls) {
      for (const name of resolve(callee)) entry.variables.add(name);
    }
    visiting.delete(upper);
    resolved.add(upper);
    return entry.variables;
  };
  for (const upper of lifted.keys()) resolve(upper);

  const rewriteCalls = (body: readonly Statement[]): void => {
    for (const statement of body) {
      walkAST(statement, (node) => {
        if (!isFunctionCall(node) || node.instance !== undefined) return;
        const upper = node.functionName.toUpperCase();
        const callee = lifted.get(upper);
        if (callee === undefined || variables.has(upper)) return;
        if (node.arguments.length > 0) {
          errors.push(
            errorAt(
              node.sourceSpan,
              `Block '${callee.block.name}' takes no arguments.`,
            ),
          );
          return;
        }
        node.functionName = callee.functionName;
        if (pou.methods !== undefined) return;
        node.arguments = [...variables.entries()]
          .filter(
            ([name, variable]) =>
              callee.variables.has(name) &&
              variable.blockType !== "VAR_EXTERNAL",
          )
          .map(([, variable]) => argument(variable.name, node.sourceSpan));
      });
    }
  };

  const functions: FunctionDeclaration[] = [];
  const boolType = (span: SourceSpan): TypeReference => ({
    kind: "TypeReference",
    sourceSpan: span,
    name: "BOOL",
    isReference: false,
    referenceKind: "none",
  });
  const renameResult = (block: SfcBlockDeclaration, name: string): void => {
    // Transition name = result variable.
    const own = block.name.toUpperCase();
    for (const statement of block.body) {
      walkAST(statement, (node) => {
        if (isVariableExpression(node) && node.name.toUpperCase() === own) {
          node.name = name;
        }
      });
    }
  };
  for (const entry of lifted.values()) {
    const { block } = entry;
    const span = block.sourceSpan;
    if (pou.methods !== undefined) {
      if (block.blockKind === "transition")
        renameResult(block, entry.functionName);
      rewriteCalls(block.body);
      pou.methods.push({
        kind: "MethodDeclaration",
        sourceSpan: span,
        name: entry.functionName,
        visibility: "PRIVATE",
        isAbstract: false,
        isFinal: false,
        isOverride: false,
        returnType: boolType(span),
        varBlocks: (block.varBlocks ?? []).filter((v) => v.blockType === "VAR"),
        body: block.body,
      });
      continue;
    }
    const byReference: VarDeclaration[] = [];
    const byValue: VarDeclaration[] = [];
    const external: VarDeclaration[] = [];
    for (const [name, variable] of variables) {
      if (!entry.variables.has(name)) continue;
      if (variable.blockType === "VAR_EXTERNAL") {
        external.push(parameter(variable, span));
      } else if (variable.isConstant) {
        byValue.push(parameter(variable, span));
      } else {
        byReference.push(parameter(variable, span));
      }
    }
    const varBlocks: VarBlock[] = [];
    if (byReference.length > 0) {
      varBlocks.push(parameterBlock("VAR_IN_OUT", byReference, span));
    }
    if (byValue.length > 0) {
      varBlocks.push(parameterBlock("VAR_INPUT", byValue, span));
    }
    if (external.length > 0) {
      varBlocks.push(parameterBlock("VAR_EXTERNAL", external, span));
    }
    varBlocks.push(
      ...(block.varBlocks ?? []).filter((v) => v.blockType === "VAR"),
    );

    if (block.blockKind === "transition")
      renameResult(block, entry.functionName);
    rewriteCalls(block.body);

    functions.push({
      kind: "FunctionDeclaration",
      sourceSpan: span,
      name: entry.functionName,
      returnType: boolType(span),
      varBlocks,
      body: block.body,
    });
  }
  rewriteCalls(pou.body);
  return functions;
}

/**
 * Replaces the SFC blocks of `unit` by functions and rewrites their calls (mutates `unit`). Returns orphan blocks,
 * name clashes and call cycles.
 */
export function lowerSfcBlocks(unit: CompilationUnit): CompileError[] {
  const blocks = unit.sfcBlocks ?? [];
  if (blocks.length === 0) return [];
  const errors: CompileError[] = [];

  const parents = new Map<string, ParentPou>();
  for (const pou of [...unit.programs, ...unit.functionBlocks]) {
    if (!parents.has(pou.name.toUpperCase())) {
      parents.set(pou.name.toUpperCase(), pou);
    }
  }

  const byParent = new Map<string, SfcBlockDeclaration[]>();
  for (const block of blocks) {
    const what = block.blockKind === "action" ? "Action" : "Transition";
    const parentName =
      block.parentPou ??
      block.attributes?.find(
        (a) => a.name.toLowerCase() === SFC_PARENT_ATTRIBUTE,
      )?.value;
    if (parentName === undefined || parentName === "") {
      errors.push(
        errorAt(
          block.sourceSpan,
          `${what} block '${block.name}' names no parent: write it inside its POU or under {attribute '${SFC_PARENT_ATTRIBUTE}' := '<POU>'}.`,
        ),
      );
      continue;
    }
    const upper = parentName.toUpperCase();
    if (!parents.has(upper)) {
      errors.push(
        errorAt(
          block.sourceSpan,
          `${what} block '${block.name}' belongs to '${parentName}', which is not a PROGRAM or FUNCTION_BLOCK of this project.`,
        ),
      );
      continue;
    }
    const list = byParent.get(upper) ?? [];
    list.push(block);
    byParent.set(upper, list);
  }

  const takenNames = new Set<string>(
    [...unit.functions, ...unit.functionBlocks, ...unit.programs].map((p) =>
      p.name.toUpperCase(),
    ),
  );
  for (const [upper, list] of byParent) {
    const pou = parents.get(upper);
    if (pou === undefined) continue;
    unit.functions.push(...lowerParent(pou, list, takenNames, errors));
  }
  delete unit.sfcBlocks;
  return errors;
}
