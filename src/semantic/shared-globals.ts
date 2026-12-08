/**
 * Which globals a unit emits as shared globals (`GlobalVar<V>`: value + mutex), and which of them hold a function
 * block instance. The code generator and the lock-order check both take their answer from here.
 */

import type {
  CompilationUnit,
  ConfigurationDeclaration,
  VarBlock,
} from "../frontend/ast.js";
import { isHostOwned, type InstancePathOptions } from "./instance-paths.js";

/** Options deciding which globals are shared. */
export interface SharedGlobalOptions {
  /** Top-level VAR_GLOBALs stay plain storage (a library build), so only CONFIGURATION globals are shared. */
  plainTopLevelGlobals?: boolean;
  /** External instance paths: host-owned configurations and top-level blocks are not emitted. */
  instancePaths?: InstancePathOptions;
}

/** The VAR_GLOBAL blocks whose variables a unit emits as shared globals. */
export interface SharedGlobalBlocks {
  /** VAR_GLOBAL blocks of the configurations the unit owns, CONSTANT ones included, in declaration order. */
  configuration: VarBlock[];
  /** The unit's own non-CONSTANT top-level VAR_GLOBAL blocks. */
  topLevel: VarBlock[];
}

/** A configuration the unit emits (not owned by the host under external instance paths). */
export function isSharedConfiguration(
  config: ConfigurationDeclaration,
  options: SharedGlobalOptions,
): boolean {
  return !isHostOwned(config, options.instancePaths ?? {});
}

/** The VAR_GLOBAL blocks whose variables `ast` emits as shared globals. */
export function sharedGlobalBlocks(
  ast: CompilationUnit,
  options: SharedGlobalOptions,
): SharedGlobalBlocks {
  const configuration = ast.configurations
    .filter((config) => isSharedConfiguration(config, options))
    .flatMap((config) =>
      config.varBlocks.filter((block) => block.blockType === "VAR_GLOBAL"),
    );
  const topLevel =
    options.plainTopLevelGlobals === true
      ? []
      : ast.globalVarBlocks.filter(
          (block) =>
            !block.isConstant &&
            !isHostOwned(block, options.instancePaths ?? {}),
        );
  return { configuration, topLevel };
}

/**
 * Upper-case function block type a shared global holds (its type, or its array element type), or undefined.
 * `isFBType` must know the unit's function blocks and those of the linked libraries.
 */
export function heldFBType(
  typeName: string,
  elementTypeName: string | undefined,
  isFBType: (upperName: string) => boolean,
): string | undefined {
  for (const name of [typeName, elementTypeName]) {
    if (name !== undefined && isFBType(name.toUpperCase())) {
      return name.toUpperCase();
    }
  }
  return undefined;
}
