/**
 * Library POU renames (library.json `renames`) and the error for a POU name
 * declared by two linked libraries, or by a library and the project.
 */

import * as path from "path";
import { describe, it, expect } from "vitest";
import {
  applyLibraryRenames,
  renameIdentifiers,
} from "../../src/library/library-renames.js";
import { loadLibraryConfigFromString } from "../../src/library/library-config.js";
import { compileStlib } from "../../src/library/library-compiler.js";
import { compile } from "../../src/index.js";
import { discoverStlibs } from "../../src/node/library-loader.js";

const LIBS_DIR = path.resolve(__dirname, "../../libs");

describe("renameIdentifiers", () => {
  const renames = new Map([["ATAN2", "OSCAT_ATAN2"]]);

  it("renames declarations and calls in any case", () => {
    expect(
      renameIdentifiers(
        "FUNCTION ATAN2 : REAL\natan2 := 1.0;\nr := Atan2(y, x);",
        renames,
      ),
    ).toBe(
      "FUNCTION OSCAT_ATAN2 : REAL\nOSCAT_ATAN2 := 1.0;\nr := OSCAT_ATAN2(y, x);",
    );
  });

  it("leaves comments, strings, pragmas, members and longer names alone", () => {
    const source =
      "(* use ATAN2 *) // ATAN2\n{attribute 'ATAN2'}\ns := 'ATAN2 $' ATAN2';\nv := p.ATAN2 + p. atan2 + ATAN2X + X_ATAN2;";
    expect(renameIdentifiers(source, renames)).toBe(source);
  });
});

describe("applyLibraryRenames", () => {
  it("renames the file named after a renamed POU and the references in the others", () => {
    const out = applyLibraryRenames(
      [
        { fileName: "ROUND.st", source: "FUNCTION ROUND : REAL\nROUND := 1.0;\nEND_FUNCTION", category: "Math" },
        { fileName: "USER.st", source: "x := ROUND(in := 1.0, N := 2);" },
      ],
      { round: "OSCAT_ROUND" },
    );
    expect(out).toEqual([
      { fileName: "OSCAT_ROUND.st", source: "FUNCTION OSCAT_ROUND : REAL\nOSCAT_ROUND := 1.0;\nEND_FUNCTION", category: "Math" },
      { fileName: "USER.st", source: "x := OSCAT_ROUND(in := 1.0, N := 2);" },
    ]);
  });

  it("is validated in library.json", () => {
    const base = '"name": "x", "version": "1", "namespace": "x"';
    expect(
      loadLibraryConfigFromString(`{${base}, "renames": {"ROUND": "OSCAT_ROUND"}}`, "l.json").renames,
    ).toEqual({ ROUND: "OSCAT_ROUND" });
    expect(() =>
      loadLibraryConfigFromString(`{${base}, "renames": {"ROUND": "OSCAT ROUND"}}`, "l.json"),
    ).toThrow(/renames\["ROUND"\]/);
  });
});

describe("bundled OSCAT library", () => {
  const archives = discoverStlibs(LIBS_DIR);
  const oscat = archives.find((a) => a.manifest.name === "oscat-basic")!;

  it("exposes OSCAT_ROUND and OSCAT_ATAN2 with their pins, and no ROUND or ATAN2", () => {
    const fn = (name: string) => oscat.manifest.functions.find((f) => f.name === name);
    expect(fn("ROUND")).toBeUndefined();
    expect(fn("ATAN2")).toBeUndefined();
    expect(fn("OSCAT_ROUND")).toMatchObject({
      returnType: "REAL",
      parameters: [
        { name: "IN", type: "REAL", direction: "input" },
        { name: "N", type: "INT", direction: "input" },
      ],
      category: "Mathematical",
    });
    expect(fn("OSCAT_ATAN2")).toMatchObject({
      returnType: "REAL",
      parameters: [
        { name: "Y", type: "REAL", direction: "input" },
        { name: "X", type: "REAL", direction: "input" },
      ],
      category: "Mathematical",
    });
  });

  it("declares no function or block name another bundled library declares", () => {
    const owners = new Map<string, string>();
    const duplicates: string[] = [];
    for (const archive of archives) {
      for (const pou of [...archive.manifest.functions, ...archive.manifest.functionBlocks]) {
        const owner = owners.get(pou.name.toUpperCase());
        if (owner !== undefined && owner !== archive.manifest.name) {
          duplicates.push(`${pou.name}: ${owner}, ${archive.manifest.name}`);
        }
        owners.set(pou.name.toUpperCase(), archive.manifest.name);
      }
    }
    expect(duplicates).toEqual([]);
  });

  it("lets a program link the whole bundled set", () => {
    const result = compile("PROGRAM main\nVAR r : REAL; END_VAR\nr := OSCAT_ROUND(IN := 1.234, N := 1) + ROUND(IN := 2.7) + ATAN2(1.0, 2.0) + OSCAT_ATAN2(Y := 1.0, X := 2.0);\nEND_PROGRAM\n", {
      libraries: archives,
    });
    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
  });
});

describe("a POU name declared twice", () => {
  const library = (name: string, source: string) => {
    const lib = compileStlib([{ source, fileName: `${name}.st` }], {
      name,
      version: "1.0.0",
      namespace: name.replace(/-/g, "_"),
    });
    expect(lib.errors).toEqual([]);
    return lib.archive;
  };
  const libA = library("lib-a", "FUNCTION_BLOCK Twin\nVAR_INPUT a : INT; END_VAR\nEND_FUNCTION_BLOCK\nFUNCTION Same : INT\nVAR_INPUT x : INT; END_VAR\nSame := x;\nEND_FUNCTION\n");
  const libB = library("lib-b", "FUNCTION_BLOCK Twin\nVAR_INPUT b : INT; END_VAR\nEND_FUNCTION_BLOCK\nFUNCTION_BLOCK Same\nEND_FUNCTION_BLOCK\n");

  it("is an error naming the block and both libraries", () => {
    const result = compile("PROGRAM main\nEND_PROGRAM\n", { libraries: [libA, libB] });
    expect(result.success).toBe(false);
    expect(result.errors.map((e) => e.message)).toEqual([
      "'TWIN' is declared by two linked libraries: function block of library 'lib-a' and function block of library 'lib-b'; link only one of them or rename the block in one.",
      "'SAME' is declared by two linked libraries: function of library 'lib-a' and function block of library 'lib-b'; link only one of them or rename the block in one.",
    ]);
  });

  it("is reported by analyze() too, so the editor shows it", async () => {
    const { analyze } = await import("../../src/index.js");
    const result = analyze("PROGRAM main\nEND_PROGRAM\n", { libraries: [libA, libB] });
    expect(result.errors.map((e) => e.message)).toContainEqual(
      expect.stringContaining("'TWIN' is declared by two linked libraries"),
    );
  });

  it("is an error when the project declares a library's name", () => {
    const result = compile(
      "FUNCTION_BLOCK Twin\nEND_FUNCTION_BLOCK\nFUNCTION TON : INT\nTON := 1;\nEND_FUNCTION\nPROGRAM main\nEND_PROGRAM\n",
      { libraries: [libA, ...discoverStlibs(LIBS_DIR)], fileName: "main.st" },
    );
    expect(result.success).toBe(false);
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          line: 1,
          message: "FUNCTION_BLOCK 'TWIN' has the name of a function block of library 'lib-a'; rename it.",
        }),
        expect.objectContaining({
          line: 3,
          message: "FUNCTION 'TON' has the name of a function block of library 'iec-standard-fb'; rename it.",
        }),
      ]),
    );
  });

  it("is no error for one library linked once", () => {
    const result = compile("PROGRAM main\nVAR t : Twin; END_VAR\nt(a := 1);\nEND_PROGRAM\n", {
      libraries: [libA, libA],
    });
    expect(result.errors).toEqual([]);
  });
});

describe("a project block named like a C/C++ or Python library block", () => {
  const CPP_SOURCE =
    "FUNCTION_BLOCK TCP_CLIENT\nVAR_INPUT\n  CONNECT : BOOL;\n  PORT : INT;\nEND_VAR\nVAR_OUTPUT\n  CONNECTED : BOOL;\nEND_VAR\nvoid setup() {}\nvoid loop() { CONNECTED = CONNECT; }\nEND_FUNCTION_BLOCK\n";
  const PY_SOURCE =
    "FUNCTION_BLOCK PY_OFFSET\nVAR_INPUT\n  IN_VAL : INT;\nEND_VAR\nVAR_OUTPUT\n  OUT_VAL : INT;\nEND_VAR\ndef block_loop():\n    global OUT_VAL\n    OUT_VAL = IN_VAL + 1\nEND_FUNCTION_BLOCK\n";
  const library = (name: string, files: { fileName: string; source: string }[]) => {
    const lib = compileStlib(files, {
      name,
      version: "1.0.0",
      namespace: name.replace(/-/g, "_"),
    });
    expect(lib.errors).toEqual([]);
    return lib.archive;
  };
  const cppLib = library("net-a", [
    { fileName: "TCP_CLIENT.cpp", source: CPP_SOURCE },
    { fileName: "SCALE_ST.st", source: "FUNCTION_BLOCK SCALE_ST\nVAR_INPUT IN : INT; END_VAR\nVAR_OUTPUT OUT : INT; END_VAR\nOUT := IN * 2;\nEND_FUNCTION_BLOCK\n" },
  ]);
  const pyLib = library("py-a", [{ fileName: "PY_OFFSET.py", source: PY_SOURCE }]);
  // The ST stub a consumer adds to the program for a native library block.
  const CPP_STUB =
    "FUNCTION_BLOCK TCP_CLIENT\nVAR_INPUT\n  CONNECT : BOOL;\n  PORT : INT;\nEND_VAR\nVAR_OUTPUT\n  CONNECTED : BOOL;\nEND_VAR\nEND_FUNCTION_BLOCK\n";
  const PY_STUB =
    "FUNCTION_BLOCK PY_OFFSET\nVAR_INPUT\n  IN_VAL : INT;\nEND_VAR\nVAR_OUTPUT\n  OUT_VAL : INT;\nEND_VAR\nEND_FUNCTION_BLOCK\n";
  const CPP_PROGRAM = `${CPP_STUB}PROGRAM main\nVAR client : TCP_CLIENT; scaler : SCALE_ST; END_VAR\nclient(CONNECT := TRUE, PORT := 502);\nscaler(IN := 3);\nEND_PROGRAM\n`;
  const PY_PROGRAM = `${PY_STUB}PROGRAM main\nVAR off : PY_OFFSET; END_VAR\noff(IN_VAL := 3);\nEND_PROGRAM\n`;

  it("records the blocks as C/C++ and Python in the manifest", () => {
    expect(cppLib.manifest.functionBlocks.find((fb) => fb.name === "TCP_CLIENT")?.implementation).toBe("cpp");
    expect(pyLib.manifest.functionBlocks.find((fb) => fb.name === "PY_OFFSET")?.implementation).toBe("python");
  });

  it("compiles when the project defines the C/C++ block's stub", () => {
    const result = compile(CPP_PROGRAM, { libraries: [cppLib], fileName: "main.st" });
    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
  });

  it("is no error in analyze() for the C/C++ block's stub", async () => {
    const { analyze } = await import("../../src/index.js");
    const result = analyze(CPP_PROGRAM, { libraries: [cppLib], fileName: "main.st" });
    expect(result.errors).toEqual([]);
  });

  it("compiles when the project defines the Python block's stub", async () => {
    const result = compile(PY_PROGRAM, { libraries: [pyLib], fileName: "main.st" });
    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
    const { analyze } = await import("../../src/index.js");
    expect(analyze(PY_PROGRAM, { libraries: [pyLib], fileName: "main.st" }).errors).toEqual([]);
  });

  it("is still an error for a project block named like the library's ST block", () => {
    const result = compile(
      `${CPP_STUB}FUNCTION_BLOCK SCALE_ST\nEND_FUNCTION_BLOCK\nPROGRAM main\nEND_PROGRAM\n`,
      { libraries: [cppLib], fileName: "main.st" },
    );
    expect(result.success).toBe(false);
    expect(result.errors.map((e) => e.message)).toEqual([
      "FUNCTION_BLOCK 'SCALE_ST' has the name of a function block of library 'net-a'; rename it.",
    ]);
  });

  it("is still an error for a project FUNCTION or PROGRAM named like the C/C++ block", () => {
    const result = compile(
      "FUNCTION TCP_CLIENT : INT\nTCP_CLIENT := 1;\nEND_FUNCTION\nPROGRAM main\nEND_PROGRAM\n",
      { libraries: [cppLib], fileName: "main.st" },
    );
    expect(result.success).toBe(false);
    expect(result.errors.map((e) => e.message)).toContain(
      "FUNCTION 'TCP_CLIENT' has the name of a function block of library 'net-a'; rename it.",
    );
  });

  it("is still an error when two libraries declare the same C/C++ block", () => {
    const otherCpp = library("net-b", [{ fileName: "TCP_CLIENT.cpp", source: CPP_SOURCE }]);
    const result = compile(CPP_PROGRAM, { libraries: [cppLib, otherCpp], fileName: "main.st" });
    expect(result.success).toBe(false);
    expect(result.errors.map((e) => e.message)).toEqual([
      "'TCP_CLIENT' is declared by two linked libraries: function block of library 'net-a' and function block of library 'net-b'; link only one of them or rename the block in one.",
    ]);
  });

  it("is still an error when two libraries declare the same Python block", () => {
    const otherPy = library("py-b", [{ fileName: "PY_OFFSET.py", source: PY_SOURCE }]);
    const result = compile(PY_PROGRAM, { libraries: [pyLib, otherPy], fileName: "main.st" });
    expect(result.success).toBe(false);
    expect(result.errors.map((e) => e.message)).toEqual([
      "'PY_OFFSET' is declared by two linked libraries: function block of library 'py-a' and function block of library 'py-b'; link only one of them or rename the block in one.",
    ]);
  });
});
