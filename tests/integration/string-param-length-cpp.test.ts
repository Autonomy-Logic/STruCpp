// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * STRING[n] and WSTRING[n] VAR_IN_OUT and VAR_OUTPUT parameters of functions and methods take a variable of any
 * length: a variable of at least the declared length is bound directly (the callee then writes up to the variable's
 * own length), a shorter one through a copy of the declared length that is written back, truncated, after the call.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { compile } from "../../src/index.js";
import { compileStlib } from "../../src/library/library-compiler.js";
import { loadStlibFromString } from "../../src/library/library-loader.js";
import { hasGpp, createPCH, compileAndRunStandalone } from "./test-helpers.js";

const FUNCTIONS = `
FUNCTION FOut : INT
  VAR_OUTPUT s : STRING[20]; END_VAR
  s := 'abcdefghij';
  FOut := 3;
END_FUNCTION
FUNCTION FIo : INT
  VAR_IN_OUT s : STRING[20]; END_VAR
  s := CONCAT(s, '-123456');
  FIo := LEN(s);
END_FUNCTION
FUNCTION WOut : INT
  VAR_OUTPUT s : WSTRING[20]; END_VAR
  s := "abcdefghij";
  WOut := 3;
END_FUNCTION
FUNCTION WIo : INT
  VAR_IN_OUT s : WSTRING[20]; END_VAR
  s := "abcdefghij";
  WIo := 4;
END_FUNCTION
`;

const STRINGS = `${FUNCTIONS}
TYPE Rec : STRUCT f : STRING; g : STRING[5]; END_STRUCT END_TYPE
PROGRAM P
  VAR
    o1 : STRING; o2 : STRING[20]; o3 : STRING[5];
    i1 : STRING := 'ab'; i2 : STRING[20] := 'ab'; i3 : STRING[5] := 'ab';
    long : STRING := 'abcdefghijklmnopqrstuvwxyz0123'; pos : STRING := 'ab';
    stmt : STRING; c1 : STRING; c2 : STRING[5] := 'x'; e : STRING := 'ab'; t : STRING;
    arr : ARRAY[0..2] OF STRING[5]; r : Rec;
    n : ARRAY[0..9] OF INT;
  END_VAR
  n[0] := FOut(s => o1);
  n[1] := FOut(s => o2);
  n[2] := FOut(s => o3);
  n[3] := FIo(s := i1);
  n[4] := FIo(s := i2);
  n[5] := FIo(s := i3);
  n[6] := FIo(s := long);
  n[7] := FIo(pos);
  FOut(s => stmt);
  IF FIo(s := c1) > 100 THEN n[8] := 1; ELSIF FIo(s := c2) > 0 THEN n[8] := 2; END_IF;
  t := CONCAT(INT_TO_STRING(FIo(s := e)), 'z');
  n[9] := FOut(s => arr[1]) + FOut(s => r.f) + FOut(s => r.g);
END_PROGRAM
`;

const WSTRINGS = `${FUNCTIONS}
PROGRAM P
  VAR
    o1 : WSTRING; o2 : WSTRING[20]; o3 : WSTRING[5];
    i1 : WSTRING := "ab"; i2 : WSTRING[20] := "ab"; i3 : WSTRING[5] := "ab";
    n : INT;
  END_VAR
  n := WOut(s => o1) + WOut(s => o2) + WOut(s => o3) + WIo(s := i1) + WIo(s := i2) + WIo(s := i3);
END_PROGRAM
`;

const METHODS = (shortType: string, declaredType: string): string => `
FUNCTION_BLOCK FB
  METHOD MOut : INT VAR_OUTPUT s : STRING[20]; END_VAR s := 'abcdefghij'; MOut := 3; END_METHOD
  METHOD MIo : INT VAR_IN_OUT s : STRING[20]; END_VAR s := CONCAT(s, '-123456'); MIo := LEN(s); END_METHOD
  METHOD Inner : INT VAR_IN_OUT s : STRING[20]; END_VAR Inner := MIo(s := s) + THIS^.MOut(s => s); END_METHOD
END_FUNCTION_BLOCK
PROGRAM P
  VAR k : FB; a : ${shortType}; b : ${shortType} := 'ab'; c : ${declaredType} := 'ab'; d : ${shortType} := 'q'; n : INT; END_VAR
  n := k.MOut(s => a) + k.MIo(s := b) + k.MIo(s := c) + k.Inner(s := d);
END_PROGRAM
`;

const PRINT_METHODS = `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  std::printf("%d [%s] [%s] [%s] [%s]\\n", (int)p.N.get(), p.A.get().c_str(), p.B.get().c_str(), p.C.get().c_str(),
    p.D.get().c_str());
  return 0;
}`;

const describeIfGpp = hasGpp ? describe : describe.skip;

describeIfGpp(
  "STRING[n] VAR_IN_OUT and VAR_OUTPUT parameters, compiled and run with g++",
  () => {
    let tempDir: string;
    let pchPath: string;

    beforeAll(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-string-param-"));
      pchPath = createPCH(tempDir);
    });

    afterAll(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const run = (
      source: string,
      testName: string,
      mainCode: string,
      options = {},
    ): string => {
      const result = compile(source, options);
      expect(result.errors).toEqual([]);
      return compileAndRunStandalone({
        tempDir,
        pchPath,
        headerCode: result.headerCode,
        cppCode: result.cppCode,
        testName,
        mainCode,
      });
    };

    it("binds STRING variables of every length to a function's STRING[20] output and in-out", () => {
      const out = run(
        STRINGS,
        "string_param_functions",
        `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  for (int i = 0; i < 10; ++i) std::printf("%d ", (int)p.N[i].get());
  std::printf("\\n");
  const char* names[] = {"o1", "o2", "o3", "i1", "i2", "i3", "long", "pos", "stmt", "c1", "c2", "e", "t", "arr1", "rf",
    "rg"};
  const char* values[] = {p.O1.get().c_str(), p.O2.get().c_str(), p.O3.get().c_str(), p.I1.get().c_str(),
    p.I2.get().c_str(), p.I3.get().c_str(), p.LONG.get().c_str(), p.POS.get().c_str(), p.STMT.get().c_str(),
    p.C1.get().c_str(), p.C2.get().c_str(), p.E.get().c_str(), p.T.get().c_str(), p.ARR[1].get().c_str(),
    p.R.F.get().c_str(), p.R.G.get().c_str()};
  for (int i = 0; i < 16; ++i) std::printf("%s=[%s]\\n", names[i], values[i]);
  return 0;
}`,
      );
      expect(out.split("\n")).toEqual([
        "3 3 3 9 9 9 37 9 2 9 ",
        "o1=[abcdefghij]",
        "o2=[abcdefghij]",
        "o3=[abcde]",
        "i1=[ab-123456]",
        "i2=[ab-123456]",
        "i3=[ab-12]",
        "long=[abcdefghijklmnopqrstuvwxyz0123-123456]",
        "pos=[ab-123456]",
        "stmt=[abcdefghij]",
        "c1=[-123456]",
        "c2=[x-123]",
        "e=[ab-123456]",
        "t=[9z]",
        "arr1=[abcde]",
        "rf=[abcdefghij]",
        "rg=[abcde]",
      ]);
    });

    it("binds WSTRING variables of every length to a function's WSTRING[20] output and in-out", () => {
      const out = run(
        WSTRINGS,
        "wstring_param_functions",
        `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  std::printf("%d %d %d %d %d %d %d\\n", (int)p.N.get(), (int)p.O1.get().length(), (int)p.O2.get().length(),
    (int)p.O3.get().length(), (int)p.I1.get().length(), (int)p.I2.get().length(), (int)p.I3.get().length());
  return 0;
}`,
      );
      expect(out).toBe("21 10 10 5 10 10 5");
    });

    it("binds STRING and STRING[20] variables to a method's STRING[20] output and in-out", () => {
      expect(
        run(
          METHODS("STRING", "STRING"),
          "string_param_methods_254",
          PRINT_METHODS,
        ),
      ).toBe("32 [abcdefghij] [ab-123456] [ab-123456] [abcdefghij]");
      expect(
        run(
          METHODS("STRING[5]", "STRING[20]"),
          "string_param_methods_5",
          PRINT_METHODS,
        ),
      ).toBe("32 [abcde] [ab-12] [ab-123456] [abcde]");
    });

    it("binds variables of every length to a library function's STRING[20] in-out", () => {
      const lib = compileStlib(
        [
          {
            fileName: "s.st",
            source: `FUNCTION LIo : INT
  VAR_IN_OUT s : STRING[20]; END_VAR
  s := CONCAT(s, '-123456');
  LIo := LEN(s);
END_FUNCTION`,
          },
        ],
        { name: "strlib", version: "1.0.0", namespace: "strlib" },
      );
      expect(lib.errors).toEqual([]);
      const archive = loadStlibFromString(
        JSON.stringify(lib.archive),
        "strlib",
      );
      expect(
        archive.manifest.functions.find((f) => f.name === "LIO")?.parameters,
      ).toEqual([
        {
          name: "S",
          displayName: "s",
          type: "STRING",
          direction: "inout",
          maxLength: 20,
        },
      ]);
      const out = run(
        `PROGRAM P
  VAR a : STRING := 'ab'; b : STRING[5] := 'ab'; c : STRING[20] := 'ab'; n : INT; END_VAR
  n := LIo(s := a) + LIo(s := b) + LIo(s := c);
END_PROGRAM`,
        "string_param_library",
        `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  std::printf("%d [%s] [%s] [%s]\\n", (int)p.N.get(), p.A.get().c_str(), p.B.get().c_str(), p.C.get().c_str());
  return 0;
}`,
        { libraries: [archive] },
      );
      expect(out).toBe("27 [ab-123456] [ab-12] [ab-123456]");
    });

    it("binds a callee built before references: the variable itself when it has the parameter's type, else a copy", () => {
      const out = compileAndRunStandalone({
        tempDir,
        pchPath,
        headerCode: "#pragma once\n",
        cppCode: `#include "iec_string.hpp"
using namespace strucpp;
static int built_with_full_length(IECStringVar<254>& s) { s = CONCAT(s, IECString<254>("-x")); return 1; }`,
        testName: "string_param_own_type",
        mainCode: `#include <cstdio>
int main() {
  IECStringVar<254> a("ab");
  IECStringVar<3> b("ab");
  int n = built_with_full_length(iec_string_arg<254>(a)) + built_with_full_length(iec_string_arg<254>(b));
  std::printf("%d [%s] [%s]\\n", n, a.c_str(), b.c_str());
  return 0;
}`,
      });
      expect(out).toBe("2 [ab-x] [ab-]");
    });
  },
);
