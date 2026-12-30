// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * STRING / WSTRING VAR_IN_OUT and VAR_OUTPUT parameters bind the caller's own variable whenever its length is at
 * least the parameter's (STRING against any STRING[n] included), as 1.0.0 did: reads see the whole value, writes are
 * immediate and limited only by the variable's own length, and two parameters on one variable alias it. A shorter
 * variable goes through a copy of the parameter's length, written back before the rest of the statement reads it.
 * The C++ parameter type no longer depends on the length (up to 254), so overrides with another length override.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { compile } from "../../src/index.js";
import { loadStlibFromString } from "../../src/library/library-loader.js";
import { hasGpp, createPCH, compileAndRunStandalone } from "./test-helpers.js";

const DIRECT = `
FUNCTION Pop : STRING[10]
  VAR_IN_OUT s : STRING[10]; END_VAR
  Pop := LEFT(s, 1);
  s := MID(s, LEN(s) - 1, 2);
END_FUNCTION
FUNCTION ReadLen : INT
  VAR_IN_OUT s : STRING[10]; END_VAR
  ReadLen := LEN(s);
END_FUNCTION
FUNCTION NoWrite : INT
  VAR_OUTPUT o : STRING[10]; END_VAR
  NoWrite := 1;
END_FUNCTION
FUNCTION Append : INT
  VAR_IN_OUT s : STRING[10]; END_VAR
  s := CONCAT(s, 'X');
  Append := LEN(s);
END_FUNCTION
FUNCTION Both : INT
  VAR_IN_OUT a : STRING[10]; b : STRING[10]; END_VAR
  a := 'AAA';
  b := 'BB';
  Both := LEN(a);
END_FUNCTION
FUNCTION Grow : INT
  VAR_IN_OUT s : STRING[10]; END_VAR
  s := CONCAT(s, '0123456789ABCDE');
  Grow := LEN(s);
END_FUNCTION
FUNCTION Outer : INT
  VAR_IN_OUT s : STRING[20]; END_VAR
  Outer := Append(s) + ReadLen(s);
END_FUNCTION
FUNCTION FirstByte : BYTE
  VAR_IN_OUT s : STRING[10]; END_VAR
  VAR p : POINTER TO BYTE; END_VAR
  p := ADR(s);
  FirstByte := p^;
END_FUNCTION
PROGRAM P
  VAR
    s : STRING := 'abc'; t : STRING[10] := 'abc'; l : STRING := 'abcdefghijklmnop'; o : STRING := 'keep';
    u : STRING := 'q'; m : INT; w : STRING := 'x'; g1 : STRING := 'ab'; g2 : STRING[20] := 'ab';
    g3 : STRING[10] := 'ab'; ns : STRING := 'n'; f : STRING := 'A'; b : BYTE; n : ARRAY[0..6] OF INT;
  END_VAR
  s := Pop(s);
  t := Pop(t);
  n[0] := ReadLen(l);
  n[1] := NoWrite(o => o);
  m := Append(u) * 100 + LEN(u);
  n[2] := Both(w, w);
  n[3] := Grow(g1);
  n[4] := Grow(g2);
  n[5] := Grow(g3);
  n[6] := Outer(ns);
  b := FirstByte(f);
END_PROGRAM
`;

const PRINT_DIRECT = `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  for (int i = 0; i < 7; ++i) std::printf("%d ", (int)p.N[i].get());
  std::printf("m=%d b=%d\\n", (int)p.M.get(), (int)p.B.get());
  std::printf("s=[%s] t=[%s] l=[%s] o=[%s] u=[%s] w=[%s] g1=[%s] g2=[%s] g3=[%s] ns=[%s]\\n", p.S.get().c_str(),
    p.T.get().c_str(), p.L.get().c_str(), p.O.get().c_str(), p.U.get().c_str(), p.W.get().c_str(), p.G1.get().c_str(),
    p.G2.get().c_str(), p.G3.get().c_str(), p.NS.get().c_str());
  return 0;
}`;

const SHORTER = `
FUNCTION Pop20 : STRING[20]
  VAR_IN_OUT s : STRING[20]; END_VAR
  Pop20 := LEFT(s, 1);
  s := MID(s, LEN(s) - 1, 2);
END_FUNCTION
FUNCTION App20 : INT
  VAR_IN_OUT s : STRING[20]; END_VAR
  s := CONCAT(s, 'XYZ');
  App20 := LEN(s);
END_FUNCTION
FUNCTION Out20 : INT
  VAR_OUTPUT o : STRING[20]; END_VAR
  o := 'abcdefghij';
  Out20 := 1;
END_FUNCTION
PROGRAM P
  VAR
    s5 : STRING[5] := 'abc'; u5 : STRING[5] := 'q'; v5 : STRING[5] := 'abcd'; c5 : STRING[5] := 'ab';
    o5 : STRING[5]; m : INT; k : INT; c : INT; r : INT;
  END_VAR
  s5 := Pop20(s5);
  m := App20(u5) * 100 + LEN(u5);
  k := App20(v5);
  IF App20(c5) > 0 AND LEN(c5) = 5 THEN c := 1; END_IF;
  r := Out20(o => o5) * 10 + LEN(o5);
END_PROGRAM
`;

const PRINT_SHORTER = `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  std::printf("s5=[%s] m=%d u5=[%s] k=%d v5=[%s] c=%d c5=[%s] r=%d o5=[%s]\\n", p.S5.get().c_str(), (int)p.M.get(),
    p.U5.get().c_str(), (int)p.K.get(), p.V5.get().c_str(), (int)p.C.get(), p.C5.get().c_str(), (int)p.R.get(),
    p.O5.get().c_str());
  return 0;
}`;

const WIDE = `
FUNCTION WCopy : INT
  VAR_IN_OUT s : WSTRING[10]; END_VAR
  VAR_OUTPUT o : WSTRING; END_VAR
  o := s;
  WCopy := 1;
END_FUNCTION
FUNCTION WSet : INT
  VAR_IN_OUT s : WSTRING[10]; END_VAR
  s := "0123456789AB";
  WSet := 2;
END_FUNCTION
PROGRAM P
  VAR l : WSTRING := "abcdefghijklmnop"; c : WSTRING; g : WSTRING := "ab"; g5 : WSTRING[5] := "ab"; n : INT; END_VAR
  n := WCopy(s := l, o => c) + WSet(g) + WSet(g5);
END_PROGRAM
`;

const OVERRIDES = `
FUNCTION_BLOCK Base
  VAR_OUTPUT txt : STRING; END_VAR
  METHOD Get : INT
    VAR_OUTPUT o : STRING; END_VAR
    o := 'base';
    Get := 0;
  END_METHOD
  METHOD Run : INT
    Run := Get(o => txt);
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Der EXTENDS Base
  METHOD Get : INT
    VAR_OUTPUT o : STRING[20]; END_VAR
    o := 'der';
    Get := 1;
  END_METHOD
  METHOD ViaSuper : INT
    VAR_OUTPUT o : STRING; END_VAR
    ViaSuper := SUPER^.Get(o => o);
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION CallGet : INT
  VAR_IN_OUT b : Base; END_VAR
  VAR_OUTPUT o : STRING[30]; END_VAR
  CallGet := b.Get(o => o);
END_FUNCTION
INTERFACE I
  METHOD M : INT
    VAR_IN_OUT s : STRING[10]; END_VAR
  END_METHOD
END_INTERFACE
FUNCTION_BLOCK Impl IMPLEMENTS I
  METHOD M : INT
    VAR_IN_OUT s : STRING; END_VAR
    s := CONCAT(s, '-impl');
    M := LEN(s);
  END_METHOD
END_FUNCTION_BLOCK
PROGRAM P
  VAR
    d : Der; impl : Impl; itf : I; x : STRING; y : STRING; z : STRING := 'a';
    r1 : INT; sup : INT; viaFn : INT; viaItf : INT;
  END_VAR
  r1 := d.Run();
  sup := d.ViaSuper(o => x);
  viaFn := CallGet(b := d, o => y);
  itf := impl;
  viaItf := itf.M(z);
END_PROGRAM
`;

const PRINT_OVERRIDES = `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  std::printf("run=%d txt=[%s] sup=%d x=[%s] fn=%d y=[%s] itf=%d z=[%s]\\n", (int)p.R1.get(), p.D.TXT.get().c_str(),
    (int)p.SUP.get(), p.X.get().c_str(), (int)p.VIAFN.get(), p.Y.get().c_str(), (int)p.VIAITF.get(), p.Z.get().c_str());
  return 0;
}`;

const LEGACY_ARCHIVE = path.resolve(
  __dirname,
  "../fixtures/libraries/legacy-1.0.0-string-params.stlib",
);

const describeIfGpp = hasGpp ? describe : describe.skip;

describeIfGpp(
  "STRING / WSTRING VAR_IN_OUT and VAR_OUTPUT binding, compiled and run with g++",
  () => {
    let tempDir: string;
    let pchPath: string;

    beforeAll(() => {
      tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "strucpp-string-binding-"),
      );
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

    it("binds a variable at least as long as the parameter directly, as 1.0.0 did", () => {
      expect(
        run(DIRECT, "string_binding_direct", PRINT_DIRECT).split("\n"),
      ).toEqual([
        "16 1 2 17 17 10 4 m=202 b=65",
        "s=[a] t=[a] l=[abcdefghijklmnop] o=[keep] u=[qX] w=[BB] g1=[ab0123456789ABCDE] g2=[ab0123456789ABCDE] g3=[ab01234567] ns=[nX]",
      ]);
    });

    it("copies a shorter variable and writes it back before the rest of the statement reads it", () => {
      expect(run(SHORTER, "string_binding_shorter", PRINT_SHORTER)).toBe(
        "s5=[a] m=404 u5=[qXYZ] k=7 v5=[abcdX] c=1 c5=[abXYZ] r=15 o5=[abcde]",
      );
    });

    it("binds WSTRING variables the same way", () => {
      const out = run(
        WIDE,
        "wstring_binding",
        `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  std::printf("%d %d %d %d\\n", (int)p.N.get(), (int)p.C.get().length(), (int)p.G.get().length(),
    (int)p.G5.get().length());
  return 0;
}`,
      );
      expect(out).toBe("5 16 12 5");
    });

    it("overrides a method whose STRING output has another length, through SUPER^, a base reference and an interface", () => {
      expect(run(OVERRIDES, "string_binding_overrides", PRINT_OVERRIDES)).toBe(
        "run=1 txt=[der] sup=0 x=[base] fn=1 y=[der] itf=6 z=[a-impl]",
      );
    });

    it("calls an archive built by 1.0.0, binding its own type directly and any other length through a copy", () => {
      const archive = loadStlibFromString(
        fs.readFileSync(LEGACY_ARCHIVE, "utf-8"),
        "legacy100",
      );
      const out = run(
        `PROGRAM P
  VAR a : STRING := 'ab'; b : STRING[5] := 'abcd'; c : STRING[20] := 'ab'; o1 : STRING; o5 : STRING[2]; n : INT; END_VAR
  n := LegacyIo(a) * 100 + LegacyIo(b) * 10 + LegacyIo(c);
  n := n + LegacyOut(o => o1) + LegacyOut(o => o5);
END_PROGRAM`,
        "string_binding_legacy",
        `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  std::printf("%d [%s] [%s] [%s] [%s] [%s]\\n", (int)p.N.get(), p.A.get().c_str(), p.B.get().c_str(), p.C.get().c_str(),
    p.O1.get().c_str(), p.O5.get().c_str());
  return 0;
}`,
        { libraries: [archive] },
      );
      expect(out).toBe("466 [ab-x] [abcd-] [ab-x] [out] [ou]");
    });

    it("accepts a VAR_EXTERNAL declared with the global's type under another spelling", () => {
      const out = run(
        `TYPE Name20 : STRING[20]; END_TYPE
TYPE Vec : ARRAY[0..2] OF INT; END_TYPE
PROGRAM P
  VAR_EXTERNAL A : STRING[254]; B : Name20; C : ARRAY[0..2] OF INT; D : TIME_OF_DAY; END_VAR
  VAR n : INT; END_VAR
  A := CONCAT(A, 'x');
  B := CONCAT(B, 'y');
  C[1] := 7;
  n := LEN(A) * 10 + LEN(B);
END_PROGRAM
CONFIGURATION Config0
  VAR_GLOBAL A : STRING := 'a'; B : STRING[20] := 'b'; C : Vec; D : TOD; END_VAR
  RESOURCE Res0 ON PLC
    TASK t(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM instance0 WITH t : P;
  END_RESOURCE
END_CONFIGURATION`,
        "external_same_type",
        `#include <cstdio>
int main() {
  strucpp::Program_P p(&strucpp::A, &strucpp::B, &strucpp::C, &strucpp::D);
  p.run();
  std::printf("%d [%s] [%s] %d\\n", (int)p.N.get(), strucpp::A.value.get().c_str(), strucpp::B.value.get().c_str(),
    (int)strucpp::C.value[1].get());
  return 0;
}`,
      );
      expect(out).toBe("22 [ax] [by] 7");
    });
  },
);
