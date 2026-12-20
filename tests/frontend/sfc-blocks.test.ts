/**
 * SFC action and transition blocks: written inside their POU or in a file of their own under
 * `{attribute 'sfc_parent' := '<POU>'}`, and compiled as functions over the parent's variables.
 */

import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";

const PROGRAM = `
PROGRAM Mixer
VAR
  Valve AT %QX0.0 : BOOL;
  Filling : SFC_STEP := (_X := TRUE);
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
    // A block receives its own variables and those of the block it calls.
    expect(result.headerCode).toContain(
      "IEC_BOOL SFCBLOCK_MIXER_OPEN(IEC_BOOL& VALVE, IEC_INT& COUNT, IEC_BOOL& ACTION);",
    );
    expect(result.cppCode).toContain("SFCBLOCK_MIXER_BUMP(COUNT);");
    expect(result.cppCode).toContain("if (SFCBLOCK_MIXER_DONE(FILLING)) {");
    // `_X` is a macro of newlib's ctype.h, so the member is renamed where it is named.
    expect(result.cppCode).toContain("FILLING.X = FILLING._X_;");
    // SFC_STEP is a type of the language: the runtime header defines it, the unit does not.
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
});
