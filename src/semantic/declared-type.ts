// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * Declared types of variables compared and written as in ST: used to check that a VAR_EXTERNAL is declared with the
 * type of the global variable it refers to.
 */

import type {
  Expression,
  ReferenceKind,
  TypeDeclaration,
  TypeReference,
} from "../frontend/ast.js";
import { canonicalElementaryName } from "./type-utils.js";

/** The type of a declaration, as a project-model record or an AST type reference carries it. */
export interface DeclaredType {
  typeName: string;
  maxLength?: number | string;
  arrayDimensions?: Array<{ start: number; end: number }>;
  elementTypeName?: string;
  elementMaxLength?: number | string;
  elementReferenceChain?: ReferenceKind[];
  referenceKind?: string;
  referenceChain?: ReferenceKind[];
}

/** The declared type of an AST type reference. */
export function declaredTypeOf(type: TypeReference): DeclaredType {
  return {
    typeName: type.name,
    ...(type.maxLength !== undefined ? { maxLength: type.maxLength } : {}),
    ...(type.arrayDimensions !== undefined
      ? { arrayDimensions: type.arrayDimensions }
      : {}),
    ...(type.elementTypeName !== undefined
      ? { elementTypeName: type.elementTypeName }
      : {}),
    ...(type.elementMaxLength !== undefined
      ? { elementMaxLength: type.elementMaxLength }
      : {}),
    ...(type.elementReferenceChain !== undefined
      ? { elementReferenceChain: type.elementReferenceChain }
      : {}),
    ...(type.referenceKind !== "none"
      ? { referenceKind: type.referenceKind }
      : {}),
    ...(type.referenceChain !== undefined
      ? { referenceChain: type.referenceChain }
      : {}),
  };
}

const REFERENCE_TEXT: Record<string, string> = {
  pointer_to: "POINTER TO ",
  ref_to: "REF_TO ",
  reference_to: "REFERENCE TO ",
};

const ALIAS_DEPTH_LIMIT = 32;

function referencePrefix(type: DeclaredType): string {
  const chain =
    type.referenceChain ??
    (type.referenceKind !== undefined && type.referenceKind !== "none"
      ? [type.referenceKind]
      : []);
  return chain.map((kind) => REFERENCE_TEXT[kind] ?? "").join("");
}

function isStringName(upper: string): boolean {
  return upper === "STRING" || upper === "WSTRING";
}

function lengthText(length: number | string): string {
  return typeof length === "number" ? String(length) : length.toUpperCase();
}

function elementOf(type: DeclaredType): DeclaredType {
  return {
    typeName: type.elementTypeName ?? "",
    ...(type.elementMaxLength !== undefined
      ? { maxLength: type.elementMaxLength }
      : {}),
    ...(type.elementReferenceChain !== undefined
      ? { referenceChain: type.elementReferenceChain }
      : {}),
  };
}

function boundsText(
  dims: ReadonlyArray<{ start: number; end: number }>,
): string {
  return dims.map((d) => `${d.start}..${d.end}`).join(", ");
}

/** A declared type as written in ST: `STRING[20]`, `ARRAY[0..3] OF INT`, `REF_TO INT`. */
export function formatDeclaredType(type: DeclaredType): string {
  const prefix = referencePrefix(type);
  if (type.elementTypeName !== undefined) {
    const bounds =
      type.arrayDimensions !== undefined
        ? `[${boundsText(type.arrayDimensions)}]`
        : "";
    return `${prefix}ARRAY${bounds} OF ${formatDeclaredType(elementOf(type))}`;
  }
  const length =
    type.maxLength !== undefined && isStringName(type.typeName.toUpperCase())
      ? `[${lengthText(type.maxLength)}]`
      : "";
  return `${prefix}${type.typeName}${length}`;
}

/** An integer literal (optionally negated), else undefined. */
function integerValue(expr: Expression | undefined): number | undefined {
  if (expr === undefined) return undefined;
  if (expr.kind === "LiteralExpression") {
    return typeof expr.value === "number" && Number.isInteger(expr.value)
      ? expr.value
      : undefined;
  }
  if (expr.kind === "UnaryExpression" && expr.operator === "-") {
    const inner = integerValue(expr.operand);
    return inner === undefined ? undefined : -inner;
  }
  if (expr.kind === "ParenthesizedExpression")
    return integerValue(expr.expression);
  return undefined;
}

/**
 * The canonical form of a declared type: aliases (`TYPE A : B`) and named arrays with literal bounds replaced by
 * what they name, elementary aliases collapsed, and a STRING / WSTRING without length given its default of 254.
 * Two declarations have the same type when their canonical forms are equal.
 */
export function canonicalDeclaredType(
  type: DeclaredType,
  types: ReadonlyMap<string, TypeDeclaration>,
  depth = 0,
): string {
  const prefix = referencePrefix(type);
  if (type.elementTypeName !== undefined) {
    const bounds =
      type.arrayDimensions !== undefined
        ? boundsText(type.arrayDimensions)
        : "?";
    return `${prefix}ARRAY[${bounds}] OF ${canonicalDeclaredType(elementOf(type), types, depth + 1)}`;
  }
  const upper = type.typeName.toUpperCase();
  if (isStringName(upper)) {
    return `${prefix}${upper}[${lengthText(type.maxLength ?? 254)}]`;
  }
  const decl = depth < ALIAS_DEPTH_LIMIT ? types.get(upper) : undefined;
  const def = decl?.definition;
  if (def?.kind === "TypeReference") {
    return `${prefix}${canonicalDeclaredType(declaredTypeOf(def), types, depth + 1)}`;
  }
  if (def?.kind === "ArrayDefinition") {
    const dims = def.dimensions.map((d) => ({
      start: integerValue(d.start),
      end: integerValue(d.end),
    }));
    if (dims.every((d) => d.start !== undefined && d.end !== undefined)) {
      const bounds = dims.map((d) => `${d.start}..${d.end}`).join(", ");
      return `${prefix}ARRAY[${bounds}] OF ${canonicalDeclaredType(declaredTypeOf(def.elementType), types, depth + 1)}`;
    }
  }
  return `${prefix}${canonicalElementaryName(upper)}`;
}

/** Type declarations by upper-case name, for {@link canonicalDeclaredType}. */
export function typeDeclarationMap(
  types: readonly TypeDeclaration[],
): Map<string, TypeDeclaration> {
  return new Map(types.map((t) => [t.name.toUpperCase(), t]));
}

/**
 * The diagnostic for a VAR_EXTERNAL whose declared type is not its global's, or undefined when they are the same.
 */
export function externalTypeMismatch(
  name: string,
  ownerLabel: string,
  external: DeclaredType,
  global: DeclaredType,
  types: ReadonlyMap<string, TypeDeclaration>,
): string | undefined {
  if (
    canonicalDeclaredType(external, types) ===
    canonicalDeclaredType(global, types)
  )
    return undefined;
  return `Type mismatch for VAR_EXTERNAL '${name}' in ${ownerLabel}: expected '${formatDeclaredType(global)}' but found '${formatDeclaredType(external)}'`;
}
