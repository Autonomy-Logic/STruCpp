// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * Renames POUs of a library's ST sources before it is compiled: each
 * declaration and every reference to it, leaving comments, strings, pragmas
 * and member names (`x.NAME`) as they are. Used for imported libraries whose
 * block names collide with another bundled library.
 */

const IDENTIFIER_START = /[A-Za-z_]/;
const IDENTIFIER_PART = /[A-Za-z0-9_]/;

/** `source` with every identifier named in `renames` (upper-case keys) replaced by its new name. */
export function renameIdentifiers(
  source: string,
  renames: ReadonlyMap<string, string>,
): string {
  let out = "";
  let i = 0;
  const n = source.length;
  const copyUntil = (end: string, from: number): number => {
    const at = source.indexOf(end, from);
    const stop = at === -1 ? n : at + end.length;
    out += source.slice(i, stop);
    return stop;
  };
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "(" && next === "*") {
      i = copyUntil("*)", i + 2);
    } else if (ch === "/" && next === "*") {
      i = copyUntil("*/", i + 2);
    } else if (ch === "/" && next === "/") {
      i = copyUntil("\n", i + 2);
    } else if (ch === "{") {
      i = copyUntil("}", i + 1);
    } else if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < n && source[j] !== ch) j += source[j] === "$" ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (IDENTIFIER_START.test(ch)) {
      let j = i + 1;
      while (j < n && IDENTIFIER_PART.test(source[j]!)) j++;
      const word = source.slice(i, j);
      const replacement = renames.get(word.toUpperCase());
      out +=
        replacement !== undefined && !isMemberName(out) ? replacement : word;
      i = j;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/** True when the text so far ends with a `.` member access (spaces allowed). */
function isMemberName(before: string): boolean {
  return /\.\s*$/.test(before);
}

/** A source entry whose file is named after its POU. */
export interface RenamableSource {
  fileName: string;
  source: string;
}

/**
 * The sources with the POUs in `renames` (old name to new name, any case) renamed in every source, and the files
 * named after a renamed POU given its new name.
 */
export function applyLibraryRenames<T extends RenamableSource>(
  sources: readonly T[],
  renames: Readonly<Record<string, string>>,
): T[] {
  const map = new Map(
    Object.entries(renames).map(([from, to]) => [from.toUpperCase(), to]),
  );
  if (map.size === 0) return [...sources];
  return sources.map((entry) => {
    const dot = entry.fileName.lastIndexOf(".");
    const stem = dot === -1 ? entry.fileName : entry.fileName.slice(0, dot);
    const renamedStem = map.get(stem.toUpperCase());
    return {
      ...entry,
      fileName:
        renamedStem === undefined
          ? entry.fileName
          : renamedStem + (dot === -1 ? "" : entry.fileName.slice(dot)),
      source: renameIdentifiers(entry.source, map),
    };
  });
}
