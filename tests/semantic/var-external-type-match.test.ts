// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * A VAR_EXTERNAL must be declared with the type of the global variable it refers to, compared in full: STRING and
 * WSTRING lengths, array bounds and element types, references, and the named type of a structure or function block.
 * Aliases (`TYPE A : B`), named arrays with literal bounds and elementary synonyms compare as what they name, and a
 * STRING without length is STRING[254]. Also the rule on overrides of a STRING VAR_IN_OUT / VAR_OUTPUT longer than
 * 254 characters, whose C++ reference type still depends on the length.
 */
import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";
import { compileStlib } from "../../src/library/library-compiler.js";
import { parseTestFile } from "../../src/testing/test-parser.js";
import { analyzeTestFile } from "../../src/semantic/analyzer.js";

interface Diagnostic {
  message: string;
  line: number;
  file?: string;
}

function diagnostics(source: string): Diagnostic[] {
  const result = compile(source, { fileName: "main.st" });
  return result.errors.map((e) => ({
    message: e.message,
    line: e.line,
    ...(e.file !== undefined ? { file: e.file } : {}),
  }));
}

const CONFIG = (globals: string): string => `
CONFIGURATION Config0
  VAR_GLOBAL ${globals} END_VAR
  RESOURCE Res0 ON PLC
    TASK t(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM instance0 WITH t : Main;
  END_RESOURCE
END_CONFIGURATION`;

const mismatch = (
  name: string,
  owner: string,
  expected: string,
  found: string,
): string =>
  `Type mismatch for VAR_EXTERNAL '${name}' in ${owner}: expected '${expected}' but found '${found}'`;

describe("VAR_EXTERNAL declared with another type than its global", () => {
  it("reports STRING[20] against a STRING configuration global, in a PROGRAM and a FUNCTION_BLOCK, at their lines", () => {
    expect(
      diagnostics(`FUNCTION_BLOCK Rd
VAR_EXTERNAL Name : STRING[20]; END_VAR
VAR_OUTPUT n : INT; END_VAR
n := LEN(Name);
END_FUNCTION_BLOCK
PROGRAM Main
VAR_EXTERNAL Name : STRING[20]; END_VAR
VAR r : Rd; END_VAR
r();
END_PROGRAM
${CONFIG("Name : STRING := 'abc';")}`),
    ).toEqual([
      {
        message: mismatch("NAME", "program 'MAIN'", "STRING", "STRING[20]"),
        line: 7,
        file: "main.st",
      },
      {
        message: mismatch(
          "NAME",
          "function block 'RD'",
          "STRING",
          "STRING[20]",
        ),
        line: 2,
        file: "main.st",
      },
    ]);
  });

  it("reports STRING against a STRING[20] global and STRING[10] against STRING[20]", () => {
    expect(
      diagnostics(`PROGRAM Main
VAR_EXTERNAL A : STRING; B : STRING[10]; END_VAR
END_PROGRAM
${CONFIG("A : STRING[20]; B : STRING[20];")}`).map((d) => d.message),
    ).toEqual([
      mismatch("A", "program 'MAIN'", "STRING[20]", "STRING"),
      mismatch("B", "program 'MAIN'", "STRING[20]", "STRING[10]"),
    ]);
  });

  it("reports every other kind of type: elementary, STRING / WSTRING, array bounds and elements, structures, blocks, references", () => {
    expect(
      diagnostics(`TYPE R1 : STRUCT a : INT; END_STRUCT END_TYPE
TYPE R2 : STRUCT a : INT; END_STRUCT END_TYPE
PROGRAM Main
VAR_EXTERNAL
  I : DINT; S : WSTRING; A : ARRAY[0..5] OF INT; E : ARRAY[0..3] OF DINT; R : R2; T : TOF; P : REF_TO DINT;
  W : ARRAY[0..1] OF STRING[5];
END_VAR
END_PROGRAM
${CONFIG("I : INT; S : STRING; A : ARRAY[0..3] OF INT; E : ARRAY[0..3] OF INT; R : R1; T : TON; P : REF_TO INT; W : ARRAY[0..1] OF STRING;")}`).map(
        (d) => d.message,
      ),
    ).toEqual([
      mismatch("I", "program 'MAIN'", "INT", "DINT"),
      mismatch("S", "program 'MAIN'", "STRING", "WSTRING"),
      mismatch(
        "A",
        "program 'MAIN'",
        "ARRAY[0..3] OF INT",
        "ARRAY[0..5] OF INT",
      ),
      mismatch(
        "E",
        "program 'MAIN'",
        "ARRAY[0..3] OF INT",
        "ARRAY[0..3] OF DINT",
      ),
      mismatch("R", "program 'MAIN'", "R1", "R2"),
      mismatch("T", "program 'MAIN'", "TON", "TOF"),
      mismatch("P", "program 'MAIN'", "REF_TO INT", "REF_TO DINT"),
      mismatch(
        "W",
        "program 'MAIN'",
        "ARRAY[0..1] OF STRING",
        "ARRAY[0..1] OF STRING[5]",
      ),
    ]);
  });

  it("reports it against a top-level VAR_GLOBAL, in a PROGRAM, a FUNCTION_BLOCK and a FUNCTION", () => {
    expect(
      diagnostics(`VAR_GLOBAL G : STRING; N : INT; END_VAR
FUNCTION F : INT
VAR_EXTERNAL G : STRING[20]; END_VAR
F := LEN(G);
END_FUNCTION
FUNCTION_BLOCK B
VAR_EXTERNAL N : UINT; END_VAR
END_FUNCTION_BLOCK
PROGRAM Main
VAR_EXTERNAL G : WSTRING; END_VAR
END_PROGRAM`).map((d) => `${d.line}: ${d.message}`),
    ).toEqual([
      `10: ${mismatch("G", "program 'MAIN'", "STRING", "WSTRING")}`,
      `3: ${mismatch("G", "function 'F'", "STRING", "STRING[20]")}`,
      `7: ${mismatch("N", "function block 'B'", "INT", "UINT")}`,
    ]);
  });

  it("reports a FUNCTION's VAR_EXTERNAL against a configuration global", () => {
    expect(
      diagnostics(`FUNCTION F : INT
VAR_EXTERNAL Name : STRING[20]; END_VAR
F := LEN(Name);
END_FUNCTION
PROGRAM Main
VAR n : INT; END_VAR
n := F();
END_PROGRAM
${CONFIG("Name : STRING;")}`).map((d) => `${d.line}: ${d.message}`),
    ).toEqual([
      `2: ${mismatch("NAME", "function 'F'", "STRING", "STRING[20]")}`,
    ]);
  });

  it("reports it in the sources of a library", () => {
    const lib = compileStlib(
      [
        {
          fileName: "lib.st",
          source: `VAR_GLOBAL Shared : STRING[20]; END_VAR
FUNCTION_BLOCK UseIt
VAR_EXTERNAL Shared : STRING; END_VAR
END_FUNCTION_BLOCK`,
        },
      ],
      { name: "extlib", version: "1.0.0", namespace: "extlib" },
    );
    expect(
      lib.errors.map((e) => ({
        message: e.message,
        line: e.line,
        file: e.file,
      })),
    ).toEqual([
      {
        message: mismatch(
          "SHARED",
          "function block 'USEIT'",
          "STRING[20]",
          "STRING",
        ),
        line: 3,
        file: "lib.st",
      },
    ]);
  });

  it("reports it in a test file", () => {
    const program = compile(
      `PROGRAM Main
VAR n : INT; END_VAR
END_PROGRAM
${CONFIG("G : INT; Name : STRING;")}`,
      { fileName: "main.st", isTestBuild: true },
    );
    expect(program.errors).toEqual([]);
    const parsed = parseTestFile(
      `SETUP
VAR_EXTERNAL Name : STRING[20]; END_VAR
END_SETUP
TEST 'reads the global'
VAR_EXTERNAL G : DINT; END_VAR
ASSERT_EQ(G, 0);
END_TEST`,
      "main_test.st",
    );
    expect(parsed.errors).toEqual([]);
    if (parsed.testFile === undefined || program.symbolTables === undefined)
      throw new Error("no test file or symbol tables");
    expect(
      analyzeTestFile(parsed.testFile, program.symbolTables).errors.map(
        (e) => `${e.file ?? ""}:${e.line}: ${e.message}`,
      ),
    ).toEqual([
      `main_test.st:2: ${mismatch("NAME", "SETUP", "STRING", "STRING[20]")}`,
      `main_test.st:5: ${mismatch("G", "TEST 'reads the global'", "INT", "DINT")}`,
    ]);
  });

  it("accepts the same type written another way: STRING[254], an alias, a named array, an elementary synonym", () => {
    expect(
      diagnostics(`TYPE Name20 : STRING[20]; END_TYPE
TYPE Alias20 : Name20; END_TYPE
TYPE Vec : ARRAY[0..2] OF INT; END_TYPE
PROGRAM Main
VAR_EXTERNAL A : STRING[254]; B : Alias20; C : ARRAY[0..2] OF INT; D : TIME_OF_DAY; E : string; END_VAR
END_PROGRAM
${CONFIG("A : STRING; B : STRING[20]; C : Vec; D : TOD; E : STRING;")}`),
    ).toEqual([]);
  });
});

describe("overrides of STRING VAR_IN_OUT / VAR_OUTPUT parameters", () => {
  it("accepts another length up to 254 characters", () => {
    expect(
      diagnostics(`FUNCTION_BLOCK Base
METHOD Get : INT VAR_OUTPUT o : STRING; END_VAR Get := 0; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Der EXTENDS Base
METHOD Get : INT VAR_OUTPUT o : STRING[20]; END_VAR Get := 1; END_METHOD
END_FUNCTION_BLOCK`),
    ).toEqual([]);
  });

  it("reports another length above 254 characters, for a base method and an interface method", () => {
    expect(
      diagnostics(`INTERFACE I
METHOD M : INT VAR_IN_OUT s : STRING[300]; END_VAR END_METHOD
END_INTERFACE
FUNCTION_BLOCK Base
METHOD Get : INT VAR_OUTPUT o : STRING; END_VAR Get := 0; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Der EXTENDS Base IMPLEMENTS I
METHOD Get : INT VAR_OUTPUT o : STRING[300]; END_VAR Get := 1; END_METHOD
METHOD M : INT VAR_IN_OUT s : STRING; END_VAR M := 1; END_METHOD
END_FUNCTION_BLOCK`).map((d) => `${d.line}: ${d.message}`),
    ).toEqual([
      "8: Method 'GET' in 'DER' overrides 'GET' of 'BASE' but its parameter 'O' is STRING[300] where 'BASE' declares STRING: " +
        "a STRING or WSTRING VAR_IN_OUT or VAR_OUTPUT longer than 254 characters must keep the same length in an override.",
      "9: Method 'M' in 'DER' overrides 'M' of 'I' but its parameter 'S' is STRING where 'I' declares STRING[300]: " +
        "a STRING or WSTRING VAR_IN_OUT or VAR_OUTPUT longer than 254 characters must keep the same length in an override.",
    ]);
  });
});
