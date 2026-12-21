/** SFC blocks, inline or standalone with `sfc_parent`, compiled as functions over the parent's variables. */

import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";

const PROGRAM = `
PROGRAM Mixer
VAR
  Valve AT %QX0.0 : BOOL;
  Filling : SFC_STEP := (_X := TRUE, _FIRST := TRUE);
  Count : INT;
  Action : BOOL;
END_VAR
  Filling.X := Filling._X;
  IF Filling.X THEN Open(); END_IF;
  IF Done() THEN Filling._X := FALSE; END_IF;
END_PROGRAM
`;

const ACTION_FILE = `{attribute 'sfc_parent' := 'Mixer'}
ACTION Open
  Valve := TRUE;
  Bump();
  IF Count > 3 THEN RETURN; END_IF;
  Action := NOT Action;
END_ACTION
`;

const HELPER_FILE = `{attribute 'sfc_parent' := 'Mixer'}
ACTION Bump
  Count := Count + 1;
END_ACTION
`;

const TRANSITION_FILE = `{attribute 'sfc_parent' := 'Mixer'}
TRANSITION Done
  Done := Filling.T >= T#5s;
END_TRANSITION
`;

function build(source: string, files: Record<string, string> = {}) {
  return compile(source, {
    fileName: "mixer.st",
    additionalSources: Object.entries(files).map(([fileName, text]) => ({
      fileName,
      source: text,
    })),
  });
}

describe("SFC blocks", () => {
  it("compiles blocks kept in their own files against the parent's variables", () => {
    const result = build(PROGRAM, {
      "Open.st": ACTION_FILE,
      "Bump.st": HELPER_FILE,
      "Done.st": TRANSITION_FILE,
    });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    // Own variables plus those of the called block.
    expect(result.headerCode).toContain(
      "IEC_BOOL SFCBLOCK_MIXER_OPEN(IEC_BOOL& VALVE, IEC_INT& COUNT, IEC_BOOL& ACTION);",
    );
    expect(result.cppCode).toContain("SFCBLOCK_MIXER_BUMP(COUNT);");
    expect(result.cppCode).toContain("if (SFCBLOCK_MIXER_DONE(FILLING)) {");
    // `_X` (ctype.h macro) is mangled.
    expect(result.cppCode).toContain("FILLING.X = FILLING._X_;");
    // SFC_STEP comes from the runtime header, not the unit.
    expect(result.headerCode).toContain('#include "iec_sfc.hpp"');
    expect(result.headerCode).not.toContain("struct SFC_STEP");
    const redeclared = build(
      `TYPE SFC_STEP : STRUCT A : BOOL; END_STRUCT END_TYPE\n${PROGRAM}`,
    );
    expect(redeclared.errors[0]?.message).toContain(
      "'SFC_STEP' is a built-in type",
    );
  });

  it("converts blocks written in IL, with and without jumps", () => {
    const result = build(PROGRAM, {
      "Open.il": `{attribute 'sfc_parent' := 'Mixer'}
ACTION Open
  LD Count
  GT 3
  JMPC skip
  LD TRUE
  ST Valve
skip:
  LD Count
  ADD 1
  ST Count
END_ACTION
`,
      "Done.il": `{attribute 'sfc_parent' := 'Mixer'}
TRANSITION Done
  LD Filling.X
  AND Valve
  ST Done
END_TRANSITION
`,
    });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    expect(result.cppCode).toContain(
      "SFCBLOCK_MIXER_DONE_result = (iec_bool_and(FILLING.X, VALVE));",
    );
    expect(result.cppCode).toContain("__IL_STATE");
  });

  it("accepts the same blocks written inside the POU", () => {
    const inside = PROGRAM.replace(
      "END_VAR",
      `END_VAR
ACTION Open:
  Valve := TRUE;
END_ACTION
TRANSITION Done:
  Done := Filling.T >= T#5s;
END_TRANSITION`,
    );
    const result = build(inside);
    expect(result.errors.map((e) => e.message)).toEqual([]);
    expect(result.cppCode).toContain("SFCBLOCK_MIXER_OPEN(VALVE);");
  });

  it("reports a block with no parent, an unknown parent and a call cycle", () => {
    const messages = (files: Record<string, string>): string[] =>
      build(PROGRAM, files).errors.map((e) => e.message);
    expect(
      messages({ "Open.st": "ACTION Open\n  Valve := TRUE;\nEND_ACTION\n" })[0],
    ).toContain("names no parent");
    expect(
      messages({ "Open.st": ACTION_FILE.replace("'Mixer'", "'Other'") })[0],
    ).toContain("'Other', which is not a PROGRAM or FUNCTION_BLOCK");
    expect(
      messages({
        "Open.st": ACTION_FILE,
        "Bump.st": HELPER_FILE.replace("Count := Count + 1;", "Open();"),
        "Done.st": TRANSITION_FILE,
      })[0],
    ).toContain("calls itself through another block");
  });

  it("keeps Action and Transition usable as names of POUs, types and loop variables", () => {
    const result = build(`
TYPE Action : STRUCT a : INT; END_STRUCT END_TYPE
TYPE Transition : (Idle, Busy); END_TYPE
PROGRAM Action_P
VAR Transition : INT; i : INT; x : Action; END_VAR
FOR Transition := 1 TO 3 DO i := i + Transition; END_FOR;
END_PROGRAM
PROGRAM Transition_P
END_PROGRAM
`);
    expect(result.errors.map((e) => e.message)).toEqual([]);
    expect(
      build("PROGRAM Action\nVAR i : INT; END_VAR\ni := 1;\nEND_PROGRAM\n")
        .errors,
    ).toEqual([]);
  });

  it("gives blocks of a function block the instance context: inherited members, THIS^, methods", () => {
    const result = build(
      `
FUNCTION_BLOCK Base
VAR inh : INT; END_VAR
METHOD Bump : BOOL
inh := inh + 10;
END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Chart EXTENDS Base
VAR i : INT; total : INT; St : SFC_STEP := (_X := TRUE, _FIRST := TRUE); END_VAR
St.X := St._X;
IF St.X AND Ready() THEN Work(); END_IF;
END_FUNCTION_BLOCK
`,
      {
        "Work.st": `{attribute 'sfc_parent' := 'Chart'}
ACTION Work
  inh := inh + 1;
  THIS^.total := THIS^.total + 1;
  FOR i := 1 TO 3 DO total := total + 1; END_FOR;
  Bump();
  Helper();
END_ACTION
`,
        "Helper.st":
          "{attribute 'sfc_parent' := 'Chart'}\nACTION Helper\n  total := total + 1;\nEND_ACTION\n",
        "Ready.st":
          "{attribute 'sfc_parent' := 'Chart'}\nTRANSITION Ready\n  Ready := inh < 100;\nEND_TRANSITION\n",
      },
    );
    expect(result.errors.map((e) => e.message)).toEqual([]);
    // Private members of the instance, not free functions.
    expect(result.headerCode).toMatch(
      /private:\s+virtual IEC_BOOL SFCBLOCK_CHART_WORK\(\);/,
    );
    expect(result.headerCode).not.toMatch(/^IEC_BOOL SFCBLOCK_CHART_WORK\(/m);
  });

  it("passes a FOR control variable of a program to its block", () => {
    const result = build(
      `
PROGRAM P
VAR i : INT; n : INT; St : SFC_STEP := (_X := TRUE, _FIRST := TRUE); END_VAR
St.X := St._X;
IF St.X THEN Loop(); END_IF;
END_PROGRAM
`,
      {
        "Loop.st":
          "{attribute 'sfc_parent' := 'P'}\nACTION Loop\n  FOR i := 1 TO 3 DO n := n + i; END_FOR;\nEND_ACTION\n",
      },
    );
    expect(result.errors.map((e) => e.message)).toEqual([]);
    expect(result.cppCode).toMatch(/SFCBLOCK_P_LOOP\([^)]*IEC_INT& I/);
  });

  it("declares the SFC types for arrays, method variables and block variables", () => {
    const sources = [
      "PROGRAM A\nVAR s : ARRAY[0..1] OF SFC_STEP; END_VAR\nEND_PROGRAM\n",
      "FUNCTION_BLOCK B\nMETHOD M : BOOL\nVAR s : SFC_ACTION; END_VAR\nEND_METHOD\nEND_FUNCTION_BLOCK\n",
      "PROGRAM C\nVAR n : INT; END_VAR\nEND_PROGRAM\n{attribute 'sfc_parent' := 'C'}\nACTION K\nVAR s : SFC_STEP; END_VAR\nn := 1;\nEND_ACTION\n",
    ];
    for (const source of sources) {
      expect(build(source).errors.map((e) => e.message)).toEqual([]);
    }
  });

  it("does not take a name containing END_ACTION for the end of a block in an IL body", () => {
    const result = build(
      "PROGRAM P\nVAR LAST_END_ACTION : INT; n : INT; END_VAR\n  LD LAST_END_ACTION\n  ADD 1\n  ST n\nEND_PROGRAM\n",
    );
    expect(result.errors.map((e) => e.message)).toEqual([]);
    expect(result.cppCode).toMatch(/N = .*LAST_END_ACTION/);
  });
});
