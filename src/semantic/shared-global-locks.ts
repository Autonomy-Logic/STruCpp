/**
 * Lock-order check for shared globals.
 *
 * A shared global is a `GlobalVar<V>` (value + mutex): a CONFIGURATION VAR_GLOBAL or a non-CONSTANT top-level
 * VAR_GLOBAL. Each access holds the global's mutex for that access only, except a call on a function block instance
 * held by a shared global (and a method call on one), which holds it while the block's body runs. Every shared global
 * that body reaches is then locked while the first is held. This module reports the calls that can deadlock: a body
 * that reaches the global it is called on, and globals whose calls lock each other in opposite orders. It also
 * rejects an interface bound to a shared global function block, whose calls would bypass the lock.
 */

import { walkAST } from "../ast-utils.js";
import type {
  ASTNode,
  CompilationUnit,
  Expression,
  FunctionBlockDeclaration,
  Statement,
  VarBlock,
} from "../frontend/ast.js";
import type { CompileError } from "../types.js";
import {
  heldFBType,
  sharedGlobalBlocks,
  type SharedGlobalOptions,
} from "./shared-globals.js";

/** Options of {@link checkSharedGlobalLockOrder}: the generator's shared-global options and its FB types. */
export interface SharedGlobalLockOptions extends SharedGlobalOptions {
  /** True for an upper-case function block type name known from outside the unit, such as a linked library. */
  isLibraryFBType?: (upperName: string) => boolean;
}

/** A shared global by upper-case name: its declared name, its upper-case type and the function block type it holds. */
interface SharedGlobal {
  name: string;
  type: string;
  fbType: string | undefined;
}

/** A call that holds a shared global's lock while a function block body runs. */
interface LockingCall {
  global: string;
  fbType: string;
  /** Shared globals the call's own arguments read inside the lock (a method call's arguments). */
  argumentGlobals: Set<string>;
  node: ASTNode;
}

/** What a body touches: the shared globals it accesses, the POUs it calls and the calls that hold a lock. */
interface BodyFacts {
  globals: Set<string>;
  callees: Set<string>;
  lockingCalls: LockingCall[];
}

/** Names a body declares itself (members, inherited members, parameters and locals), VAR_EXTERNAL excluded. */
function declaredNames(blocks: readonly VarBlock[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const block of blocks) {
    if (block.blockType === "VAR_EXTERNAL") continue;
    for (const decl of block.declarations) {
      const type = (decl.type.elementTypeName ?? decl.type.name).toUpperCase();
      for (const name of decl.names) names.set(name.toUpperCase(), type);
    }
  }
  return names;
}

/** Names a body declares in VAR_EXTERNAL blocks. */
function externalNames(blocks: readonly VarBlock[]): Set<string> {
  const names = new Set<string>();
  for (const block of blocks) {
    if (block.blockType !== "VAR_EXTERNAL") continue;
    for (const decl of block.declarations) {
      for (const name of decl.names) names.add(name.toUpperCase());
    }
  }
  return names;
}

/** Root variable name of a call target or method object, or undefined for any other expression. */
function rootName(expr: Expression | undefined): string | undefined {
  if (expr === undefined || expr.kind !== "VariableExpression")
    return undefined;
  return expr.isDereference ? undefined : expr.name.toUpperCase();
}

/**
 * Report the calls on shared global function block instances that can deadlock under the per-global mutex model.
 */
export function checkSharedGlobalLockOrder(
  ast: CompilationUnit,
  options: SharedGlobalLockOptions = {},
): CompileError[] {
  const fbs = new Map<string, FunctionBlockDeclaration>(
    ast.functionBlocks.map((fb) => [fb.name.toUpperCase(), fb]),
  );
  const functions = new Map(
    ast.functions.map((f) => [f.name.toUpperCase(), f]),
  );

  const isFBType = (name: string): boolean =>
    fbs.has(name) || options.isLibraryFBType?.(name) === true;
  const shared = new Map<string, SharedGlobal>();
  const blocks = sharedGlobalBlocks(ast, options);
  for (const block of [...blocks.configuration, ...blocks.topLevel]) {
    for (const decl of block.declarations) {
      const fbType = heldFBType(
        decl.type.name,
        decl.type.elementTypeName,
        isFBType,
      );
      for (const name of decl.names) {
        const key = name.toUpperCase();
        if (!shared.has(key)) {
          shared.set(key, { name, type: decl.type.name.toUpperCase(), fbType });
        }
      }
    }
  }
  if (shared.size === 0) return [];
  const interfaces = new Set(ast.interfaces.map((i) => i.name.toUpperCase()));
  const bindings: Array<{ node: ASTNode; global: string }> = [];

  const lineage = (
    fb: FunctionBlockDeclaration,
  ): FunctionBlockDeclaration[] => {
    const chain: FunctionBlockDeclaration[] = [];
    let current: FunctionBlockDeclaration | undefined = fb;
    while (current !== undefined && !chain.includes(current)) {
      chain.push(current);
      current =
        current.extends !== undefined
          ? fbs.get(current.extends.toUpperCase())
          : undefined;
    }
    return chain;
  };

  /** Facts of one body, given the blocks that declare its names. */
  const bodyFacts = (
    blocks: readonly VarBlock[],
    bodies: ReadonlyArray<readonly Statement[]>,
  ): BodyFacts => {
    const local = declaredNames(blocks);
    const externals = externalNames(blocks);
    const facts: BodyFacts = {
      globals: new Set(),
      callees: new Set(),
      lockingCalls: [],
    };
    const globalOf = (name: string | undefined): string | undefined => {
      if (name === undefined || local.has(name)) return undefined;
      return shared.has(name) || externals.has(name) ? name : undefined;
    };
    const globalsIn = (exprs: readonly Expression[]): Set<string> => {
      const found = new Set<string>();
      for (const expr of exprs) {
        walkAST(expr, (node) => {
          if (node.kind === "VariableExpression") {
            const g = globalOf(rootName(node as Expression));
            if (g !== undefined && shared.has(g)) found.add(g);
          }
        });
      }
      return found;
    };
    const callOn = (
      target: string | undefined,
      node: ASTNode,
      args: Set<string>,
    ): void => {
      if (target === undefined) return;
      const g = globalOf(target);
      const sharedGlobal = g !== undefined ? shared.get(g) : undefined;
      if (g !== undefined && sharedGlobal?.fbType !== undefined) {
        facts.globals.add(g);
        facts.callees.add(sharedGlobal.fbType);
        facts.lockingCalls.push({
          global: g,
          fbType: sharedGlobal.fbType,
          argumentGlobals: args,
          node,
        });
        return;
      }
      const type = local.get(target);
      if (type !== undefined && fbs.has(type)) facts.callees.add(type);
    };

    for (const body of bodies) {
      for (const stmt of body) {
        walkAST(stmt, (node) => {
          switch (node.kind) {
            case "VariableExpression": {
              const g = globalOf(rootName(node as Expression));
              if (g !== undefined && shared.has(g)) facts.globals.add(g);
              break;
            }
            case "FunctionCallExpression": {
              const call = node as Extract<
                Expression,
                { kind: "FunctionCallExpression" }
              >;
              const upper = call.functionName.toUpperCase();
              const dot = upper.indexOf(".");
              if (call.instance !== undefined) {
                callOn(rootName(call.instance), node, new Set());
              } else if (dot > 0) {
                const args = globalsIn(call.arguments.map((a) => a.value));
                callOn(upper.slice(0, dot), node, args);
              } else if (functions.has(upper)) {
                facts.callees.add(upper);
              } else {
                callOn(upper, node, new Set());
              }
              break;
            }
            case "AssignmentStatement": {
              const assign = node as Extract<
                Statement,
                { kind: "AssignmentStatement" }
              >;
              const target = rootName(assign.target);
              const targetType =
                target === undefined
                  ? undefined
                  : (local.get(target) ?? shared.get(target)?.type);
              const g = globalOf(rootName(assign.value));
              if (
                targetType !== undefined &&
                interfaces.has(targetType) &&
                assign.target.kind === "VariableExpression" &&
                assign.target.fieldAccess.length === 0 &&
                g !== undefined &&
                shared.get(g)?.fbType !== undefined
              ) {
                bindings.push({ node, global: g });
              }
              break;
            }
            case "MethodCallExpression": {
              const call = node as Extract<
                Expression,
                { kind: "MethodCallExpression" }
              >;
              const args = globalsIn(call.arguments.map((a) => a.value));
              callOn(rootName(call.object), node, args);
              break;
            }
            default:
              break;
          }
        });
      }
    }
    return facts;
  };

  const pouFacts = new Map<string, BodyFacts>();
  const allFacts: BodyFacts[] = [];
  for (const fb of ast.functionBlocks) {
    const chain = lineage(fb);
    const memberBlocks = chain.flatMap((f) => f.varBlocks);
    const parts: BodyFacts[] = [bodyFacts(memberBlocks, [fb.body])];
    for (const method of fb.methods) {
      parts.push(
        bodyFacts([...memberBlocks, ...method.varBlocks], [method.body]),
      );
    }
    for (const prop of fb.properties) {
      parts.push(
        bodyFacts(memberBlocks, [prop.getter ?? [], prop.setter ?? []]),
      );
    }
    for (const base of chain.slice(1)) {
      parts.push({
        globals: new Set(),
        callees: new Set([base.name.toUpperCase()]),
        lockingCalls: [],
      });
    }
    const merged: BodyFacts = {
      globals: new Set(parts.flatMap((p) => [...p.globals])),
      callees: new Set(parts.flatMap((p) => [...p.callees])),
      lockingCalls: parts.flatMap((p) => p.lockingCalls),
    };
    pouFacts.set(fb.name.toUpperCase(), merged);
    allFacts.push(merged);
  }
  for (const func of ast.functions) {
    const facts = bodyFacts(func.varBlocks, [func.body]);
    pouFacts.set(func.name.toUpperCase(), facts);
    allFacts.push(facts);
  }
  for (const prog of ast.programs) {
    allFacts.push(bodyFacts(prog.varBlocks, [prog.body]));
  }

  const reach = new Map<string, Set<string>>();
  const reachOf = (pou: string): Set<string> => {
    const known = reach.get(pou);
    if (known !== undefined) return known;
    const result = new Set<string>();
    reach.set(pou, result);
    const pending = [pou];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const current = pending.pop() ?? "";
      if (seen.has(current)) continue;
      seen.add(current);
      const facts = pouFacts.get(current);
      if (facts === undefined) continue;
      for (const g of facts.globals) result.add(g);
      pending.push(...facts.callees);
    }
    return result;
  };

  const errors: CompileError[] = [];
  const at = (node: ASTNode, message: string): void => {
    errors.push({
      message,
      line: node.sourceSpan.startLine,
      column: node.sourceSpan.startCol,
      severity: "error",
      ...(node.sourceSpan.file ? { file: node.sourceSpan.file } : {}),
    });
  };
  const display = (upper: string): string => shared.get(upper)?.name ?? upper;

  for (const binding of bindings) {
    at(
      binding.node,
      `An interface cannot refer to shared global '${display(binding.global)}': calls through it would not take ` +
        `the global's lock. Call the global directly.`,
    );
  }

  const edges = new Map<string, Map<string, ASTNode>>();
  for (const facts of allFacts) {
    for (const call of facts.lockingCalls) {
      const reached = new Set([
        ...reachOf(call.fbType),
        ...call.argumentGlobals,
      ]);
      if (reached.has(call.global)) {
        at(
          call.node,
          `Calling shared global '${display(call.global)}' would deadlock: the body of '${call.fbType}' reaches ` +
            `'${display(call.global)}' again while the call holds its lock.`,
        );
      }
      for (const g of reached) {
        if (g === call.global) continue;
        const out = edges.get(call.global) ?? new Map<string, ASTNode>();
        if (!out.has(g)) out.set(g, call.node);
        edges.set(call.global, out);
      }
    }
  }

  const reported = new Set<string>();
  for (const [from, out] of edges) {
    for (const [to, node] of out) {
      const path = lockPath(edges, to, from);
      if (path === undefined) continue;
      const cycle = [from, ...path];
      const key = [...new Set(cycle)].sort().join(",");
      if (reported.has(key)) continue;
      reported.add(key);
      at(
        node,
        `Calls on shared globals can lock them in opposite orders (${cycle.map(display).join(" -> ")}), ` +
          `which deadlocks when two tasks make them at the same time.`,
      );
    }
  }
  return errors;
}

/** Globals from `start` to `goal` along lock edges, both included, or undefined when `goal` is not reachable. */
function lockPath(
  edges: Map<string, Map<string, ASTNode>>,
  start: string,
  goal: string,
): string[] | undefined {
  const previous = new Map<string, string>();
  const pending = [start];
  const seen = new Set([start]);
  while (pending.length > 0) {
    const current = pending.shift() ?? "";
    if (current === goal) {
      const path = [current];
      let step = current;
      while (step !== start) {
        step = previous.get(step) ?? start;
        path.unshift(step);
      }
      return path;
    }
    for (const next of edges.get(current)?.keys() ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      previous.set(next, current);
      pending.push(next);
    }
  }
  return undefined;
}
