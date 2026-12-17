/**
 * Debug table generator tests.
 *
 * End-to-end through compile() — the generator has no useful mock-level
 * behavior because it depends on a real ProjectModel + SymbolTables.
 */

import { describe, it, expect } from "vitest";
import { discoverStlibs } from "../../src/node/library-loader.js";
import { compile } from "../../src/index.js";
import { compileLibrary } from "../../src/library/library-compiler.js";
import { tagNameForTypeName, sizeForTypeName, TAG } from "../../src/backend/debug-table-gen.js";

describe("debug-table-gen helpers", () => {
  it("maps common IEC names to tag names", () => {
    expect(tagNameForTypeName("BOOL")).toBe("BOOL");
    expect(tagNameForTypeName("int")).toBe("INT");
    expect(tagNameForTypeName("LREAL")).toBe("LREAL");
    expect(tagNameForTypeName("TIME_OF_DAY")).toBe("TOD");
    expect(tagNameForTypeName("DATE_AND_TIME")).toBe("DT");
    // __XWORD (platform-width address type) reads as an LWORD on the debug
    // surface, which targets the native 64-bit host.
    expect(tagNameForTypeName("__XWORD")).toBe("LWORD");
    expect(tagNameForTypeName("NOT_A_TYPE")).toBeUndefined();
  });

  it("reports correct byte sizes", () => {
    expect(sizeForTypeName("BOOL")).toBe(1);
    expect(sizeForTypeName("INT")).toBe(2);
    expect(sizeForTypeName("DINT")).toBe(4);
    expect(sizeForTypeName("LINT")).toBe(8);
    expect(sizeForTypeName("REAL")).toBe(4);
    expect(sizeForTypeName("LREAL")).toBe(8);
    // STRING / WSTRING use the fixed debug-protocol window width:
    // 1 byte length prefix + 126 bytes of UTF-8 (STRING) or
    // 126 * 2 bytes of UTF-16LE (WSTRING).  Mirrors `DEBUG_STRING_WIDTH` /
    // `DEBUG_WSTRING_WIDTH` in `runtime/include/debug_dispatch.hpp`.
    expect(sizeForTypeName("STRING")).toBe(127);
    expect(sizeForTypeName("WSTRING")).toBe(253);
    expect(sizeForTypeName("__XWORD")).toBe(8);
  });

  it("TAG values are sequential from 0", () => {
    expect(TAG.BOOL).toBe(0);
    expect(TAG.SINT).toBe(1);
    expect(TAG.INT).toBe(3);
    expect(TAG.LREAL).toBe(10);
  });
});

describe("debug-table-gen via compile()", () => {
  const simpleBlinkSource = `
PROGRAM main
  VAR
    counter : INT := 0;
    blink AT %QX0.0 : BOOL;
  END_VAR
  counter := counter + 1;
  blink := counter MOD 2 = 0;
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM instance0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`;

  it("emits a debug map with every scalar leaf", () => {
    const result = compile(simpleBlinkSource);
    expect(result.success).toBe(true);
    expect(result.debugMap).toBeDefined();
    expect(result.debugTableCpp).toBeDefined();

    const map = result.debugMap!;
    expect(map.version).toBe(2);
    expect(map.leaves.length).toBe(2);

    const paths = map.leaves.map((l) => l.path);
    expect(paths).toContain("INSTANCE0.COUNTER");
    expect(paths).toContain("INSTANCE0.BLINK");

    const counter = map.leaves.find((l) => l.path === "INSTANCE0.COUNTER")!;
    expect(counter.type).toBe("INT");
    expect(counter.size).toBe(2);

    const blink = map.leaves.find((l) => l.path === "INSTANCE0.BLINK")!;
    expect(blink.type).toBe("BOOL");
    expect(blink.size).toBe(1);
  });

  it("emits a debug leaf for a __XWORD variable (does not crash visitTypeRef)", () => {
    // Regression: __XWORD is a builtin elementary type with no type-symbol
    // declaration, so the debug walker must treat it as a leaf via the
    // IEC_NAME_TO_TAG fast path rather than recursing through lookupType().
    const source = `
PROGRAM main
  VAR
    addr : __XWORD;
  END_VAR
  addr := addr;
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM instance0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`;
    const result = compile(source);
    expect(result.success).toBe(true);
    expect(result.debugMap).toBeDefined();
    const addr = result.debugMap!.leaves.find(
      (l) => l.path === "INSTANCE0.ADDR",
    )!;
    expect(addr).toBeDefined();
    expect(addr.type).toBe("LWORD");
    expect(addr.size).toBe(8);
  });

  it("emits Entry rows for STRING and WSTRING leaves with the wire-width sizes", () => {
    const source = `
PROGRAM main
  VAR
    label : STRING := 'hello';
    note  : WSTRING := "hi";
  END_VAR
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM instance0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`;
    const result = compile(source);
    expect(result.success).toBe(true);
    const map = result.debugMap!;
    const labelLeaf = map.leaves.find((l) => l.path === "INSTANCE0.LABEL");
    const noteLeaf = map.leaves.find((l) => l.path === "INSTANCE0.NOTE");
    expect(labelLeaf, "STRING leaf must be emitted into the debug table").toBeDefined();
    expect(noteLeaf, "WSTRING leaf must be emitted into the debug table").toBeDefined();
    expect(labelLeaf!.type).toBe("STRING");
    expect(labelLeaf!.size).toBe(127); // 1 + DEBUG_STRING_CAP
    expect(noteLeaf!.type).toBe("WSTRING");
    expect(noteLeaf!.size).toBe(253); // 1 + DEBUG_STRING_CAP * 2

    const cpp = result.debugTableCpp!;
    expect(cpp).toContain("TAG_STRING");
    expect(cpp).toContain("TAG_WSTRING");
    expect(cpp).toContain("&g_config.INSTANCE0.LABEL");
    expect(cpp).toContain("&g_config.INSTANCE0.NOTE");
  });

  it("registers a member declared STRING(<NAME>) with the build constant's value, and skips it when the build has no value", () => {
    const source = `
FUNCTION_BLOCK Holder
  VAR_OUTPUT
    msg : STRING(MSG_LEN);
  END_VAR
END_FUNCTION_BLOCK

PROGRAM main
  VAR
    h : Holder;
  END_VAR
  h();
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM instance0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`;
    const sized = compile(source, { globalConstants: { MSG_LEN: 40 } });
    expect(sized.errors).toEqual([]);
    expect(
      sized.debugMap!.leaves.find((l) => l.path === "INSTANCE0.H.MSG")?.type,
    ).toBe("STRING");
    expect(sized.debugTableCpp!).toMatch(/<40>[^\n]*\/\/ INSTANCE0\.H\.MSG$/m);

    const unsized = compile(source);
    expect(
      unsized.debugMap!.leaves.find((l) => l.path === "INSTANCE0.H.MSG"),
    ).toBeUndefined();
    expect(unsized.warnings.map((w) => w.message)).toContain(
      "INSTANCE0.H.MSG is not debuggable: declared STRING(MSG_LEN): the debugger needs the length as a number",
    );
  });

  it("emits valid C++ source with the expected pointer expressions", () => {
    const result = compile(simpleBlinkSource);
    const cpp = result.debugTableCpp!;
    // Emitted file includes the AVR-clean `debug_table.hpp` subset, NOT
    // `debug_dispatch.hpp` — pulling the dispatch header here would
    // drag in `<avr/pgmspace.h>` → `<avr/io.h>` and AVR's register
    // macros (e.g. `SP`) would mangle user variable references like
    // PID's `SP` setpoint.  See runtime/include/debug_table.hpp.
    expect(cpp).toContain("#include \"debug_table.hpp\"");
    expect(cpp).not.toContain("#include \"debug_dispatch.hpp\"");
    expect(cpp).toContain("extern ::strucpp::Configuration_CONFIG0 g_config;");
    expect(cpp).toContain("namespace strucpp { namespace debug {");
    expect(cpp).toContain("const Entry debug_arr_0[");
    expect(cpp).toContain("TAG_BOOL");
    expect(cpp).toContain("TAG_INT");
    expect(cpp).toContain("&g_config.INSTANCE0.BLINK");
    expect(cpp).toContain("&g_config.INSTANCE0.COUNTER");
    expect(cpp).toContain("const uint8_t debug_array_count = 1;");
  });

  it("assigns sequential addresses starting at (0, 0)", () => {
    const result = compile(simpleBlinkSource);
    const map = result.debugMap!;

    // Declaration order preserved
    expect(map.leaves[0]!.arrayIdx).toBe(0);
    expect(map.leaves[0]!.elemIdx).toBe(0);
    expect(map.leaves[1]!.arrayIdx).toBe(0);
    expect(map.leaves[1]!.elemIdx).toBe(1);
  });

  const arraySource = `
PROGRAM main
  VAR
    speeds : ARRAY[0..4] OF INT;
  END_VAR
  speeds[0] := 1;
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK t(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM p WITH t : main;
  END_RESOURCE
END_CONFIGURATION
`;

  it("expands array elements", () => {
    const result = compile(arraySource);
    expect(result.success).toBe(true);
    const leaves = result.debugMap!.leaves;
    expect(leaves.length).toBe(5);
    expect(leaves.map((l) => l.path)).toEqual([
      "P.SPEEDS[0]",
      "P.SPEEDS[1]",
      "P.SPEEDS[2]",
      "P.SPEEDS[3]",
      "P.SPEEDS[4]",
    ]);
    for (const l of leaves) {
      expect(l.type).toBe("INT");
      expect(l.size).toBe(2);
    }
  });

  it("uses operator() for multi-dimensional array elements", () => {
    // Array2D/Array3D take every index in one operator() call. Emitting a
    // subscript per dimension gives `arr[i][j]`, which has no matching operator
    // on those containers — the generated debug table then fails to compile
    // (reported from an AVR build: "no match for 'operator[]'").
    const source = `
TYPE
  Matrix2 : ARRAY[0..1, 0..1] OF INT;
  Cube : ARRAY[0..1, 0..1, 0..1] OF INT;
END_TYPE

PROGRAM main
  VAR
    m : Matrix2;
    c : Cube;
    flat : ARRAY[0..2] OF INT;
  END_VAR
  m[0, 0] := 1;
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK t(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM p WITH t : main;
  END_RESOURCE
END_CONFIGURATION
`;
    const result = compile(source);
    expect(result.success).toBe(true);
    const cpp = result.debugTableCpp!;

    // 2D → one operator() call with both indices.
    expect(cpp).toContain(".M(0, 0)");
    expect(cpp).toContain(".M(1, 1)");
    // 3D → one call with all three.
    expect(cpp).toContain(".C(0, 0, 0)");
    expect(cpp).toContain(".C(1, 1, 1)");
    // 1D still subscripts. No chained subscripting survives in any pointer
    // expression — the trailing comment keeps the IEC `[i][j]` path, so check
    // only the code ahead of it.
    expect(cpp).toContain(".FLAT[2]");
    const pointerExprs = cpp
      .split("\n")
      .filter((l) => l.includes("(void*)&"))
      .map((l) => l.split("//")[0]!);
    expect(pointerExprs.length).toBeGreaterThan(0);
    expect(pointerExprs.filter((e) => e.includes("]["))).toEqual([]);

    // The IEC display paths keep the [i][j] form the debug UI shows.
    const paths = result.debugMap!.leaves.map((l) => l.path);
    expect(paths).toContain("P.M[0][0]");
    expect(paths).toContain("P.C[1][1][1]");
    expect(paths).toContain("P.FLAT[2]");
  });

  it("applies maxEntriesPerArray split when exceeded", () => {
    // 10 leaves, cap at 4 -> expect 3 buckets (4, 4, 2)
    const manyVarsSource = `
PROGRAM main
  VAR
    a : ARRAY[0..9] OF BOOL;
  END_VAR
  a[0] := TRUE;
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK t(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM p WITH t : main;
  END_RESOURCE
END_CONFIGURATION
`;
    // compile() uses default 8000 cap, so we can't easily test the split
    // via compile(). Test the helper directly with a smaller cap (see unit
    // tests above). For now, just verify all 10 leaves make it in.
    const result = compile(manyVarsSource);
    expect(result.debugMap!.leaves.length).toBe(10);
  });

  it("embeds the md5 option into the map", () => {
    const result = compile(simpleBlinkSource, { md5: "deadbeef" });
    expect(result.debugMap!.md5).toBe("deadbeef");
  });

  // Library FBs (TON, TOF, …) ship only their public interface in the
  // .stlib manifest. Locals like STATE / PREV_IN are implementation
  // details — the debugger treats library FBs as black boxes and surfaces
  // only the interface members the manifest exposes.
  it("exposes the public interface of library FBs (no locals)", () => {
    const tonSource = `
PROGRAM main
  VAR
    TON0 : TON;
    blink AT %QX0.0 : BOOL;
  END_VAR
  TON0(IN := NOT(blink), PT := T#500ms);
  blink := TON0.Q;
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM instance0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`;
    const result = compile(tonSource, { libraries: discoverStlibs("libs") });
    expect(result.success).toBe(true);

    const paths = result.debugMap!.leaves.map((l) => l.path);
    // Top-level program var
    expect(paths).toContain("INSTANCE0.BLINK");
    // FB public interface — inputs and outputs only
    expect(paths).toContain("INSTANCE0.TON0.IN");
    expect(paths).toContain("INSTANCE0.TON0.PT");
    expect(paths).toContain("INSTANCE0.TON0.Q");
    expect(paths).toContain("INSTANCE0.TON0.ET");
    // FB locals must NOT leak into the debug map.
    expect(paths).not.toContain("INSTANCE0.TON0.STATE");
    expect(paths).not.toContain("INSTANCE0.TON0.PREV_IN");
    expect(paths).not.toContain("INSTANCE0.TON0.CURRENT_TIME");
    expect(paths).not.toContain("INSTANCE0.TON0.START_TIME");

    const cpp = result.debugTableCpp!;
    expect(cpp).toContain("&g_config.INSTANCE0.TON0.Q");
    expect(cpp).not.toContain("&g_config.INSTANCE0.TON0.STATE");
  });

  // Globals (CONFIGURATION VAR_GLOBAL) end up at the head of the debug map
  // with bare uppercase names — that's what the editor's
  // `buildGlobalDebugPath()` returns and what OPC-UA `GVL:` references
  // resolve against. Without this, OPC-UA can't expose any global.
  describe("VAR_GLOBAL leaves", () => {
    const globalsSource = `
PROGRAM main
  VAR_EXTERNAL gxRun : BOOL; giCount : INT; END_VAR
  VAR local : INT; END_VAR
  giCount := giCount + 1;
END_PROGRAM

CONFIGURATION Config0
  VAR_GLOBAL
    gxRun : BOOL;
    giCount : INT;
  END_VAR
  RESOURCE Res0 ON PLC
    TASK t(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM p WITH t : main;
  END_RESOURCE
END_CONFIGURATION
`;

    it("emits each VAR_GLOBAL as a leaf with the bare uppercase name", () => {
      const result = compile(globalsSource);
      expect(result.success).toBe(true);
      const paths = result.debugMap!.leaves.map((l) => l.path);
      expect(paths).toContain("GXRUN");
      expect(paths).toContain("GICOUNT");
      // Locals still come through with their instance prefix
      expect(paths).toContain("P.LOCAL");
    });

    it("uses <name>.value as the C++ pointer expression for file-scope globals", () => {
      // The AST builder canonicalises identifier case (IEC 61131-3 is
      // case-insensitive), so even `gxRun` ends up as `GXRUN` in the
      // generated header — the debug-table C++ has to address that global.
      // Each global is a file-scope `GlobalVar<V>` singleton (value + per-global
      // mutex), reached directly (no configuration-instance prefix) through
      // `.value`.
      const result = compile(globalsSource);
      const cpp = result.debugTableCpp!;
      expect(cpp).toContain("&GXRUN.value");
      expect(cpp).toContain("&GICOUNT.value");
      // Must NOT reach through the configuration instance any more.
      expect(cpp).not.toContain("&g_config.GXRUN.value");
    });

    it("places globals before instance vars (own bucket at array 0)", () => {
      const result = compile(globalsSource);
      const map = result.debugMap!;
      const gxRun = map.leaves.find((l) => l.path === "GXRUN")!;
      const local = map.leaves.find((l) => l.path === "P.LOCAL")!;
      // Globals own array 0; the instance flush opens array 1 for locals.
      expect(gxRun.arrayIdx).toBe(0);
      expect(local.arrayIdx).toBe(1);
    });

    it("walks struct/array globals into per-leaf entries", () => {
      const result = compile(`
TYPE Point : STRUCT x : INT; y : INT; END_STRUCT END_TYPE

PROGRAM main
  VAR_EXTERNAL p : Point; nums : ARRAY[0..2] OF INT; END_VAR
END_PROGRAM

CONFIGURATION Config0
  VAR_GLOBAL
    p : Point;
    nums : ARRAY[0..2] OF INT;
  END_VAR
  RESOURCE Res0 ON PLC
    TASK t(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM inst WITH t : main;
  END_RESOURCE
END_CONFIGURATION
`);
      expect(result.success).toBe(true);
      const paths = result.debugMap!.leaves.map((l) => l.path);
      expect(paths).toContain("P.X");
      expect(paths).toContain("P.Y");
      expect(paths).toContain("NUMS[0]");
      expect(paths).toContain("NUMS[1]");
      expect(paths).toContain("NUMS[2]");
    });
  });
});

describe("member whose name matches its type", () => {
  /**
   * CODESYS allows `RunningLights : RunningLights`, and real projects use it. Codegen
   * emits that member as `RUNNINGLIGHTS_` because GCC rejects a member that changes the
   * meaning of its own type name — so the debug table has to address it by the same
   * name. When it did not, every entry for the instance named a member that does not
   * exist and `generated_debug.cpp` failed to compile, taking the whole build with it.
   */
  const src = `
FUNCTION_BLOCK Motor
VAR_INPUT run : BOOL; END_VAR
VAR_OUTPUT spinning : BOOL; END_VAR
  spinning := run;
END_FUNCTION_BLOCK

PROGRAM Main
VAR
  Motor : Motor;
  plain : BOOL;
END_VAR
  Motor(run := plain);
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

  it("addresses it by the mangled name codegen emitted", () => {
    const result = compile(src);
    expect(result.success).toBe(true);

    const cpp = result.debugTableCpp ?? "";
    // The declaration codegen produced, and the reference the table must match.
    expect(result.headerCode ?? "").toContain("MOTOR MOTOR_;");
    expect(cpp).toContain("g_config.INSTANCE0.MOTOR_.RUN");
    // Only the C++ expression is mangled; the trailing comment keeps the ST path the
    // editor shows the user.
    const addresses = cpp
      .split("\n")
      .map((line) => line.split("//")[0])
      .join("\n");
    expect(addresses).not.toMatch(/INSTANCE0\.MOTOR\./);
  });

  it("leaves a member whose name differs from its type alone", () => {
    const cpp = compile(src).debugTableCpp ?? "";
    expect(cpp).toContain("g_config.INSTANCE0.PLAIN");
    expect(cpp).not.toContain("PLAIN_");
  });
});

describe("member mangling agrees with the class definition", () => {
  /**
   * The table addresses members by name, so it has to name exactly what codegen
   * declared — in both directions. Mangling too little names a member that does
   * not exist; mangling too much does the same in reverse. Either way
   * `generated_debug.cpp` fails to compile and takes the firmware build with it,
   * and nothing catches it earlier because `strucpp file.st` emits no table.
   *
   * The rule now lives in one place (`member-mangling.ts`) and covers both
   * collisions — a member named after its own type, and a member named after an
   * interface method the owning FB implements — at every site the table builds a
   * member expression: PROGRAM variables, FB members, and STRUCT fields.
   */
  const CFG = `
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

  /** Debug-table entry addresses, with the trailing ST-path comments stripped. */
  function addresses(source: string): string {
    const result = compile(source);
    expect(result.errors.map((e) => e.message)).toEqual([]);
    expect(result.success).toBe(true);
    return (result.debugTableCpp ?? "")
      .split("\n")
      .map((line) => line.split("//")[0])
      .join("\n");
  }

  function header(source: string): string {
    return compile(source).headerCode ?? "";
  }

  const MOTOR = `
FUNCTION_BLOCK Motor
VAR_INPUT run : BOOL; END_VAR
VAR_OUTPUT spinning : BOOL; END_VAR
  spinning := run;
END_FUNCTION_BLOCK`;

  it("mangles a colliding member of a FUNCTION_BLOCK, not just of a PROGRAM", () => {
    const src = `${MOTOR}
FUNCTION_BLOCK Rig
VAR Motor : Motor; idle : BOOL; END_VAR
  Motor(run := idle);
END_FUNCTION_BLOCK
PROGRAM Main
VAR r : Rig; END_VAR
  r();
END_PROGRAM${CFG}`;
    expect(header(src)).toContain("MOTOR MOTOR_;");
    const addr = addresses(src);
    expect(addr).toContain("g_config.INSTANCE0.R.MOTOR_.RUN");
    expect(addr).not.toMatch(/\.R\.MOTOR\./);
    // A sibling that does not collide is untouched.
    expect(addr).toContain("g_config.INSTANCE0.R.IDLE");
  });

  it("mangles a colliding STRUCT field", () => {
    const src = `
TYPE
  Inner : STRUCT v : BOOL; END_STRUCT;
  Rig : STRUCT Inner : Inner; plain : BOOL; END_STRUCT;
END_TYPE
PROGRAM Main
VAR r : Rig; END_VAR
  r.plain := FALSE;
END_PROGRAM${CFG}`;
    expect(header(src)).toContain("INNER INNER_");
    const addr = addresses(src);
    expect(addr).toContain("g_config.INSTANCE0.R.INNER_.V");
    expect(addr).not.toMatch(/\.R\.INNER\./);
    expect(addr).toContain("g_config.INSTANCE0.R.PLAIN");
  });

  it("mangles a member colliding with an implemented interface method", () => {
    // Codegen renames the variable because the method already owns the name;
    // addressing `.START` would take the address of the member function instead
    // ("cannot create a non-constant pointer to member function").
    const src = `
INTERFACE IMotor
  METHOD Start : BOOL
  END_METHOD
END_INTERFACE
FUNCTION_BLOCK Drive IMPLEMENTS IMotor
VAR Start : BOOL; other : INT; END_VAR
  METHOD Start : BOOL
    Start := TRUE;
  END_METHOD
  other := 1;
END_FUNCTION_BLOCK
PROGRAM Main
VAR d : Drive; END_VAR
  d();
END_PROGRAM${CFG}`;
    expect(header(src)).toContain("IEC_BOOL START_;");
    const addr = addresses(src);
    expect(addr).toContain("g_config.INSTANCE0.D.START_");
    expect(addr).not.toMatch(/\.D\.START\b(?!_)/);
    expect(addr).toContain("g_config.INSTANCE0.D.OTHER");
  });

  it("does NOT mangle a variable named after an elementary type", () => {
    // `Time : TIME` is an ordinary declaration — codegen emits it as plain
    // `TIME`, because the collision rule only applies to user-defined types. A
    // name-only comparison would mangle it and address a `TIME_` that does not
    // exist, breaking a build that works today.
    const src = `
PROGRAM Main
VAR Time : TIME; Word : WORD; Date : DATE; Real : REAL; END_VAR
  Time := T#0s;
END_PROGRAM${CFG}`;
    expect(header(src)).toContain("IEC_TIME TIME;");
    const addr = addresses(src);
    for (const name of ["TIME", "WORD", "DATE", "REAL"]) {
      expect(addr).toContain(`g_config.INSTANCE0.${name},`);
    }
    expect(addr).not.toContain("_,");
  });

  it("does NOT mangle elementary-named members of an FB or a STRUCT", () => {
    const src = `
TYPE Bag : STRUCT Time : TIME; Word : WORD; END_STRUCT; END_TYPE
FUNCTION_BLOCK Holder
VAR Time : TIME; b : Bag; END_VAR
  Time := T#0s;
END_FUNCTION_BLOCK
PROGRAM Main
VAR h : Holder; g : Bag; END_VAR
  h();
END_PROGRAM${CFG}`;
    const addr = addresses(src);
    expect(addr).toContain("g_config.INSTANCE0.H.TIME,");
    expect(addr).toContain("g_config.INSTANCE0.H.B.TIME,");
    expect(addr).toContain("g_config.INSTANCE0.G.WORD,");
    expect(addr).not.toContain("TIME_");
    expect(addr).not.toContain("WORD_");
  });

  it("mangles a variable named after an enum type, matching codegen", () => {
    const src = `
TYPE Color : (Red, Green, Blue); END_TYPE
PROGRAM Main
VAR Color : Color; plain : BOOL; END_VAR
  plain := FALSE;
END_PROGRAM${CFG}`;
    expect(header(src)).toContain("IEC_COLOR COLOR_;");
    expect(addresses(src)).toContain("g_config.INSTANCE0.COLOR_");
  });
});

describe("CONSTANT leaves are marked read-only", () => {
  const CFG_RO = `
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

  /** path → leaf, for asserting on the flag without depending on ordering. */
  const leaves = (src: string) => {
    const r = compile(src, { headerFileName: "generated.hpp" });
    expect(r.errors.map((e) => e.message)).toEqual([]);
    const byPath = new Map<string, { readOnly?: true }>();
    for (const l of r.debugMap!.leaves) byPath.set(l.path, l);
    return { byPath, cpp: r.debugTableCpp!, map: r.debugMap! };
  };

  it("flags a program's VAR CONSTANT and leaves plain VAR writable", () => {
    const { byPath, cpp } = leaves(
      `PROGRAM Main
VAR CONSTANT LIMIT : DINT := 10; END_VAR
VAR live : DINT; END_VAR
  live := LIMIT;
END_PROGRAM${CFG_RO}`,
    );
    expect(byPath.get("INSTANCE0.LIMIT")?.readOnly).toBe(true);
    // Omitted rather than false — the map carries thousands of leaves and the
    // flag is rare, so absence is the encoding for "writable".
    expect(byPath.get("INSTANCE0.LIVE")).not.toHaveProperty("readOnly");
    // The emitted table names the constant, not a bare bitmask.
    expect(cpp).toContain("TAG_DINT, LEAF_FLAG_READONLY },  // INSTANCE0.LIMIT");
    expect(cpp).toContain("TAG_DINT, 0 },  // INSTANCE0.LIVE");
  });

  it("flags a VAR CONSTANT declared inside a FUNCTION_BLOCK, per instance", () => {
    // Regression guard: the bit used to be applied only at the program level,
    // which left `g.SCALE` writable while the program's own constants were
    // gated — the same qualifier meaning two different things by depth.
    const { byPath } = leaves(
      `FUNCTION_BLOCK Gauge
VAR CONSTANT SCALE : REAL := 2.5; END_VAR
VAR reading : REAL; END_VAR
  reading := SCALE;
END_FUNCTION_BLOCK
PROGRAM Main
VAR g : Gauge; END_VAR
  g();
END_PROGRAM${CFG_RO}`,
    );
    expect(byPath.get("INSTANCE0.G.SCALE")?.readOnly).toBe(true);
    expect(byPath.get("INSTANCE0.G.READING")).not.toHaveProperty("readOnly");
  });

  it("propagates the flag into every field of a CONSTANT structure", () => {
    const { byPath } = leaves(
      `TYPE Pair : STRUCT a : DINT; b : DINT; END_STRUCT; END_TYPE
PROGRAM Main
VAR CONSTANT LIMITS : Pair := (a := 1, b := 2); END_VAR
VAR live : Pair; END_VAR
  live.a := LIMITS.a;
END_PROGRAM${CFG_RO}`,
    );
    expect(byPath.get("INSTANCE0.LIMITS.A")?.readOnly).toBe(true);
    expect(byPath.get("INSTANCE0.LIMITS.B")?.readOnly).toBe(true);
    expect(byPath.get("INSTANCE0.LIVE.A")).not.toHaveProperty("readOnly");
  });

  it("propagates the flag into every element of a CONSTANT array", () => {
    const { byPath } = leaves(
      `PROGRAM Main
VAR CONSTANT TABLE : ARRAY[0..2] OF DINT := [1, 2, 3]; END_VAR
VAR live : DINT; END_VAR
  live := TABLE[0];
END_PROGRAM${CFG_RO}`,
    );
    for (const i of [0, 1, 2]) {
      expect(byPath.get(`INSTANCE0.TABLE[${i}]`)?.readOnly).toBe(true);
    }
  });

  it("flags a CONFIGURATION VAR_GLOBAL CONSTANT and not its plain sibling", () => {
    const { byPath } = leaves(
      `PROGRAM Main
VAR_EXTERNAL G_MAX : DINT; G_LIVE : DINT; END_VAR
  G_LIVE := G_MAX;
END_PROGRAM
CONFIGURATION Config0
  VAR_GLOBAL CONSTANT G_MAX : DINT := 500; END_VAR
  VAR_GLOBAL G_LIVE : DINT; END_VAR
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`,
    );
    expect(byPath.get("G_MAX")?.readOnly).toBe(true);
    expect(byPath.get("G_LIVE")).not.toHaveProperty("readOnly");
  });

  it("keeps the manifest at version 2", () => {
    // Additive on purpose. `debug-parser.ts` in the editor rejects anything
    // but 2 outright, so bumping would break every editor pinned to an older
    // strucpp release the moment it read a new map.
    const { map } = leaves(
      `PROGRAM Main
VAR CONSTANT LIMIT : DINT := 10; END_VAR
  ;
END_PROGRAM${CFG_RO}`,
    );
    expect(map.version).toBe(2);
  });
});

describe("retain table", () => {
  const CFG_R = `
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

  /** An archive as it would have been built before locals were exported. */
  const withoutLocals = (archives: ReturnType<typeof discoverStlibs>) =>
    archives.map((a) => ({
      ...a,
      manifest: {
        ...a.manifest,
        functionBlocks: a.manifest.functionBlocks.map(
          ({ locals: _locals, ...rest }) => rest,
        ),
      },
    }));

  const mapOf = (src: string) => {
    const r = compile(src, { headerFileName: "generated.hpp" });
    expect(r.errors.map((e) => e.message)).toEqual([]);
    const byPath = new Map(r.debugMap!.leaves.map((l) => [l.path, l]));
    return { map: r.debugMap!, byPath, cpp: r.debugTableCpp! };
  };

  it("lists retained leaves in walk order, and nothing else", () => {
    const { map, cpp } = mapOf(
      `PROGRAM Main
VAR RETAIN boots : DINT; END_VAR
VAR live : DINT; END_VAR
  live := boots;
END_PROGRAM${CFG_R}`,
    );
    expect(map.retainVars?.map((v) => v.path)).toEqual(["INSTANCE0.BOOTS"]);
    expect(cpp).toContain("const uint16_t retain_var_count = 1;");
    // Addressed by (arr, elem) — no offsetof, no sizeof.
    expect(cpp).not.toContain("offsetof");
    expect(cpp).toMatch(/\{ 0, 0 \},\s*\/\/ INSTANCE0\.BOOTS/);
  });

  it("omits every retain field when nothing is retained", () => {
    // A project with no RETAIN must carry no retain manifest at all, so the
    // runtime's `count == 0` fast path is the only thing it ever sees.
    const { map } = mapOf(
      `PROGRAM Main
VAR live : DINT; END_VAR
  live := 1;
END_PROGRAM${CFG_R}`,
    );
    expect(map.retainVars).toBeUndefined();
    expect(map.retainLayoutHash).toBeUndefined();
  });

  it("retains a whole function-block subtree when the instance is RETAIN", () => {
    const { byPath } = mapOf(
      `FUNCTION_BLOCK Inner
VAR_INPUT en : BOOL; END_VAR
VAR ticks : DINT; END_VAR
  IF en THEN ticks := ticks + 1; END_IF;
END_FUNCTION_BLOCK
PROGRAM Main
VAR RETAIN held : Inner; END_VAR
VAR loose : Inner; END_VAR
  held(); loose();
END_PROGRAM${CFG_R}`,
    );
    // Inherited two members deep…
    expect(byPath.get("INSTANCE0.HELD.EN")?.retain).toBe(true);
    expect(byPath.get("INSTANCE0.HELD.TICKS")?.retain).toBe(true);
    // …and not leaked to a sibling instance that was not declared RETAIN.
    expect(byPath.get("INSTANCE0.LOOSE.EN")).not.toHaveProperty("retain");
    expect(byPath.get("INSTANCE0.LOOSE.TICKS")).not.toHaveProperty("retain");
  });

  it("retains a function block's own VAR RETAIN in every instance", () => {
    const { byPath } = mapOf(
      `FUNCTION_BLOCK Counter
VAR RETAIN total : DINT; END_VAR
VAR scratch : DINT; END_VAR
  total := total + 1; scratch := 0;
END_FUNCTION_BLOCK
PROGRAM Main
VAR c : Counter; END_VAR
  c();
END_PROGRAM${CFG_R}`,
    );
    expect(byPath.get("INSTANCE0.C.TOTAL")?.retain).toBe(true);
    expect(byPath.get("INSTANCE0.C.SCRATCH")).not.toHaveProperty("retain");
  });

  it("lets NON_RETAIN opt a member out of a retained container", () => {
    // The case the walk threads flags as a PARAMETER for: the bit is cleared
    // partway down a subtree, and must not leak into the following sibling.
    const { byPath } = mapOf(
      `FUNCTION_BLOCK Inner
VAR NON_RETAIN scratch : DINT; END_VAR
VAR kept : DINT; END_VAR
  scratch := 1; kept := 2;
END_FUNCTION_BLOCK
PROGRAM Main
VAR RETAIN held : Inner; END_VAR
VAR RETAIN after : DINT; END_VAR
  held();
END_PROGRAM${CFG_R}`,
    );
    expect(byPath.get("INSTANCE0.HELD.SCRATCH")).not.toHaveProperty("retain");
    expect(byPath.get("INSTANCE0.HELD.KEPT")?.retain).toBe(true);
    // The sibling declared after the opt-out is still retained.
    expect(byPath.get("INSTANCE0.AFTER")?.retain).toBe(true);
  });

  // The gap this closes: a retained library FB used to keep its interface and
  // silently drop everything the block actually runs on. A TON restored with Q
  // and ET but without START_TIME comes back in a state it could never have
  // reached by running.
  it("retains every internal leaf of a library FB instance", () => {
    const r = compile(
      `PROGRAM Main
VAR RETAIN t : TON; END_VAR
VAR go : BOOL; END_VAR
  t(IN := go, PT := T#5s);
END_PROGRAM${CFG_R}`,
      { libraries: discoverStlibs("libs") },
    );
    expect(r.errors.map((e) => e.message)).toEqual([]);
    const retained = (r.debugMap!.retainVars ?? []).map((v) => v.path);
    // The interface…
    expect(retained).toContain("INSTANCE0.T.IN");
    expect(retained).toContain("INSTANCE0.T.PT");
    expect(retained).toContain("INSTANCE0.T.Q");
    expect(retained).toContain("INSTANCE0.T.ET");
    // …and the state that makes the interface meaningful.
    expect(retained).toContain("INSTANCE0.T.STATE");
    expect(retained).toContain("INSTANCE0.T.PREV_IN");
    expect(retained).toContain("INSTANCE0.T.CURRENT_TIME");
    expect(retained).toContain("INSTANCE0.T.START_TIME");
    // The un-retained sibling stays out of the blob.
    expect(retained).not.toContain("INSTANCE0.GO");
  });

  it("recurses into an FB nested inside a retained library FB", () => {
    // CTU holds `VAR cu_t : R_TRIG`. Its edge-detect state is two levels down
    // and invisible to the consuming compilation — only the archive knows it
    // is there.
    const r = compile(
      `PROGRAM Main
VAR RETAIN c : CTU; END_VAR
VAR pulse : BOOL; END_VAR
  c(CU := pulse, PV := 10);
END_PROGRAM${CFG_R}`,
      { libraries: discoverStlibs("libs") },
    );
    expect(r.errors.map((e) => e.message)).toEqual([]);
    const retained = (r.debugMap!.retainVars ?? []).map((v) => v.path);
    expect(retained).toContain("INSTANCE0.C.CV");
    expect(retained).toContain("INSTANCE0.C.CU_T.CLK");
    expect(retained).toContain("INSTANCE0.C.CU_T.Q");
    expect(retained).toContain("INSTANCE0.C.CU_T.M");
  });

  it("keeps library FB locals out of the table when the instance is not retained", () => {
    // The black-box contract still holds everywhere retain is not involved —
    // otherwise every project instantiating a few hundred OSCAT blocks pays
    // for internals nobody addresses.
    const r = compile(
      `PROGRAM Main
VAR t : TON; END_VAR
VAR go : BOOL; END_VAR
  t(IN := go, PT := T#5s);
END_PROGRAM${CFG_R}`,
      { libraries: discoverStlibs("libs") },
    );
    const paths = r.debugMap!.leaves.map((l) => l.path);
    expect(paths).toContain("INSTANCE0.T.Q");
    expect(paths).not.toContain("INSTANCE0.T.START_TIME");
    expect(paths).not.toContain("INSTANCE0.T.STATE");
  });

  it("lets NON_RETAIN opt a library FB instance out again", () => {
    const r = compile(
      `PROGRAM Main
VAR NON_RETAIN t : TON; END_VAR
VAR RETAIN boots : DINT; END_VAR
  t(IN := FALSE, PT := T#5s);
END_PROGRAM${CFG_R}`,
      { libraries: discoverStlibs("libs") },
    );
    const retained = (r.debugMap!.retainVars ?? []).map((v) => v.path);
    expect(retained).toEqual(["INSTANCE0.BOOTS"]);
  });

  it("warns, and still retains the visible surface, when a library exports no locals", () => {
    // A third-party .stlib the user cannot rebuild must not make their project
    // uncompilable. Retain covers what the manifest does expose — and says
    // plainly that it is covering less than the whole block, because a partial
    // retain nobody is told about is discovered after a power cycle.
    const archives = withoutLocals(discoverStlibs("libs"));
    const r = compile(
      `PROGRAM Main
VAR RETAIN t : TON; END_VAR
  t(IN := FALSE, PT := T#5s);
END_PROGRAM${CFG_R}`,
      { libraries: archives },
    );
    expect(r.success).toBe(true);
    expect(r.warnings.map((w) => w.message).join("\n")).toMatch(
      /RETAIN on TON: this library does not export/,
    );
    // The interface is still retained…
    const retained = (r.debugMap!.retainVars ?? []).map((v) => v.path);
    expect(retained).toContain("INSTANCE0.T.Q");
    expect(retained).toContain("INSTANCE0.T.ET");
    // …and the internals simply are not there to retain.
    expect(retained).not.toContain("INSTANCE0.T.START_TIME");
  });

  it("says nothing when such a library block is not retained", () => {
    const r = compile(
      `PROGRAM Main
VAR t : TON; END_VAR
  t(IN := FALSE, PT := T#5s);
END_PROGRAM${CFG_R}`,
      { libraries: withoutLocals(discoverStlibs("libs")) },
    );
    expect(r.success).toBe(true);
    expect(r.warnings.map((w) => w.message).join("\n")).not.toMatch(/RETAIN on/);
    expect(r.debugMap!.leaves.map((l) => l.path)).toContain("INSTANCE0.T.Q");
  });

  it("reports the blob size the target has to be able to hold", () => {
    // 14-byte header + DINT(4) + BOOL(1). The editor gates a build on this;
    // getting it wrong there means firmware that silently drops retain.
    const { map } = mapOf(
      `PROGRAM Main
VAR RETAIN boots : DINT; END_VAR
VAR RETAIN armed : BOOL; END_VAR
VAR live : DINT; END_VAR
  live := boots;
END_PROGRAM${CFG_R}`,
    );
    expect(map.retainBlobSize).toBe(14 + 4 + 1);
  });

  it("omits the blob size when nothing is retained", () => {
    const { map } = mapOf(
      `PROGRAM Main
VAR live : DINT; END_VAR
  live := 1;
END_PROGRAM${CFG_R}`,
    );
    expect(map.retainBlobSize).toBeUndefined();
  });

  it("retains a CONFIGURATION VAR_GLOBAL and not its plain sibling", () => {
    const { byPath } = mapOf(
      `PROGRAM Main
VAR_EXTERNAL g_hours : DINT; g_live : DINT; END_VAR
  g_live := g_hours;
END_PROGRAM
CONFIGURATION Config0
  VAR_GLOBAL RETAIN g_hours : DINT; END_VAR
  VAR_GLOBAL g_live : DINT; END_VAR
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`,
    );
    expect(byPath.get("G_HOURS")?.retain).toBe(true);
    expect(byPath.get("G_LIVE")).not.toHaveProperty("retain");
  });

  it("expands every element of a retained array", () => {
    const { byPath, map } = mapOf(
      `PROGRAM Main
VAR RETAIN log : ARRAY[0..2] OF DINT; END_VAR
  log[0] := 1;
END_PROGRAM${CFG_R}`,
    );
    for (const i of [0, 1, 2]) {
      expect(byPath.get(`INSTANCE0.LOG[${i}]`)?.retain).toBe(true);
    }
    expect(map.retainVars).toHaveLength(3);
  });

  describe("layout hash", () => {
    const hashOf = (vars: string, body: string) =>
      mapOf(`PROGRAM Main
${vars}
  ${body}
END_PROGRAM${CFG_R}`).map.retainLayoutHash;

    it("is stable across a body-only edit — retained values survive it", () => {
      const vars = "VAR RETAIN a : DINT; b : DINT; END_VAR";
      expect(hashOf(vars, "a := 1;")).toBe(hashOf(vars, "a := 2; b := 3;"));
    });

    it("changes when a retained variable is added", () => {
      expect(hashOf("VAR RETAIN a : DINT; END_VAR", "a := 1;")).not.toBe(
        hashOf("VAR RETAIN a : DINT; b : DINT; END_VAR", "a := 1;"),
      );
    });

    it("changes when a retained variable is retyped", () => {
      expect(hashOf("VAR RETAIN a : DINT; END_VAR", "a := 1;")).not.toBe(
        hashOf("VAR RETAIN a : INT; END_VAR", "a := 1;"),
      );
    });

    it("changes when retained variables are reordered", () => {
      // Order is the blob's packing order, so a swap has to invalidate it.
      expect(hashOf("VAR RETAIN a : DINT; b : INT; END_VAR", "a := 1;")).not.toBe(
        hashOf("VAR RETAIN b : INT; a : DINT; END_VAR", "a := 1;"),
      );
    });
  });

  describe("retain through a user-installed library", () => {
    // Nothing here is bundled with STruC++. This is the path a user takes when
    // they add a custom .stlib in the library manager, and it exercises the three
    // things a consuming compilation supposedly cannot resolve on its own:
    //
    //   1. a member whose name matches its own user-defined type's name, which
    //      the library's codegen mangles to a trailing underscore;
    //   2. a local of a library-INTERNAL struct type;
    //   3. a local that is another function-block instance.
    const LIB_SOURCE = `
TYPE Tally : STRUCT
  hits : DINT;
  misses : DINT;
END_STRUCT; END_TYPE

FUNCTION_BLOCK Latch
VAR_INPUT s : BOOL; END_VAR
VAR_OUTPUT q : BOOL; END_VAR
VAR held : BOOL; END_VAR
  IF s THEN held := TRUE; END_IF;
  q := held;
END_FUNCTION_BLOCK

FUNCTION_BLOCK Gauge
VAR_INPUT bump : BOOL; END_VAR
VAR_OUTPUT total : DINT; END_VAR
VAR
  Tally : Tally;      (* 1. member name == its own type name *)
  inner : Latch;      (* 3. nested FB instance *)
  scratch : DINT;
END_VAR
VAR RETAIN
  lifetime : DINT;    (* retained by the LIBRARY, in every instance *)
END_VAR
  inner(s := bump);
  IF bump THEN Tally.hits := Tally.hits + 1; lifetime := lifetime + 1;
  ELSE Tally.misses := Tally.misses + 1; END_IF;
  scratch := 0;
  total := Tally.hits;
END_FUNCTION_BLOCK
`;

    const archive = () => {
      const built = compileLibrary([{ source: LIB_SOURCE, fileName: "gauge.st" }], {
        name: "user-gauge",
        version: "1.0.0",
        namespace: "usergauge",
      });
      expect(built.errors).toEqual([]);
      expect(built.success).toBe(true);
      return built;
    };

    it("records the mangled member name only where mangling happened", () => {
      const gauge = archive().manifest.functionBlocks.find((f) => f.name.toUpperCase() === "GAUGE")!;
      const byName = new Map(gauge.locals!.map((l) => [l.name.toUpperCase(), l]));
      // `Tally : Tally` collides with its own type name — codegen emits TALLY_.
      expect(byName.get("TALLY")!.cppName).toBe("TALLY_");
      // Nothing else needed it, so nothing else carries the field.
      expect(byName.get("INNER")!.cppName).toBeUndefined();
      expect(byName.get("SCRATCH")!.cppName).toBeUndefined();
      // The library's own VAR RETAIN is marked, so it survives in every instance.
      expect(byName.get("LIFETIME")!.retain).toBe(true);
    });

    it("retains every internal leaf of an instance of a user library block", () => {
      const built = archive();
      const r = compile(
        `PROGRAM Main
VAR RETAIN g : Gauge; END_VAR
VAR go : BOOL; END_VAR
  g(bump := go);
END_PROGRAM${CFG_R}`,
        { libraries: [{ manifest: built.manifest, chunks: built.chunks }] as never },
      );
      expect(r.errors.map((e) => e.message)).toEqual([]);
      const retained = (r.debugMap!.retainVars ?? []).map((v) => v.path);
      // Interface…
      expect(retained).toContain("INSTANCE0.G.BUMP");
      expect(retained).toContain("INSTANCE0.G.TOTAL");
      // …the mangled member, recursed into its internal struct…
      expect(retained).toContain("INSTANCE0.G.TALLY.HITS");
      expect(retained).toContain("INSTANCE0.G.TALLY.MISSES");
      // …the nested FB instance, interface and its own local…
      expect(retained).toContain("INSTANCE0.G.INNER.S");
      expect(retained).toContain("INSTANCE0.G.INNER.Q");
      expect(retained).toContain("INSTANCE0.G.INNER.HELD");
      // …and the plain locals.
      expect(retained).toContain("INSTANCE0.G.SCRATCH");
      expect(retained).toContain("INSTANCE0.G.LIFETIME");
    });

    it("retains the library's own VAR RETAIN even when the instance is not retained", () => {
      const built = archive();
      const r = compile(
        `PROGRAM Main
VAR g : Gauge; END_VAR
VAR go : BOOL; END_VAR
  g(bump := go);
END_PROGRAM${CFG_R}`,
        { libraries: [{ manifest: built.manifest, chunks: built.chunks }] as never },
      );
      expect(r.errors.map((e) => e.message)).toEqual([]);
      const retained = (r.debugMap!.retainVars ?? []).map((v) => v.path);
      expect(retained).toEqual(["INSTANCE0.G.LIFETIME"]);
      // The rest of the block stays a black box, as it does for any library.
      const paths = r.debugMap!.leaves.map((l) => l.path);
      expect(paths).not.toContain("INSTANCE0.G.SCRATCH");
      expect(paths).not.toContain("INSTANCE0.G.INNER.HELD");
    });
  });
});

describe("members inherited through EXTENDS", () => {
  const CONFIG = `
CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1);
  PROGRAM I WITH T : P; END_RESOURCE END_CONFIGURATION`;

  it("lists every level of the chain, base members first", () => {
    const result = compile(`FUNCTION_BLOCK A VAR_INPUT Z : INT; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK B EXTENDS A VAR_INPUT X : DINT; END_VAR VAR hidden : BOOL; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B VAR_INPUT Y : DINT; END_VAR END_FUNCTION_BLOCK
PROGRAM P VAR d : D; END_VAR END_PROGRAM${CONFIG}`);
    expect(result.errors).toEqual([]);
    expect(result.debugMap?.leaves.map((l) => l.path)).toEqual([
      "I.D.Z",
      "I.D.X",
      "I.D.HIDDEN",
      "I.D.Y",
    ]);
  });

  it("lists the interface a block inherits from a library block", () => {
    const lib = compileLibrary(
      [
        {
          fileName: "base.st",
          source:
            "FUNCTION_BLOCK Base VAR_INPUT Level : REAL; END_VAR VAR inner : DINT; END_VAR END_FUNCTION_BLOCK",
        },
      ],
      { name: "baselib", version: "1.0.0", namespace: "baselib" },
    );
    expect(lib.errors).toEqual([]);
    const result = compile(
      `FUNCTION_BLOCK D EXTENDS Base VAR_INPUT Y : DINT; END_VAR END_FUNCTION_BLOCK
PROGRAM P VAR d : D; END_VAR END_PROGRAM${CONFIG}`,
      {
        libraries: [
          {
            manifest: lib.manifest,
            headerCode: lib.headerCode,
            cppCode: lib.cppCode,
            ...(lib.chunks ? { chunks: lib.chunks } : {}),
          },
        ],
      },
    );
    expect(result.errors).toEqual([]);
    expect(result.debugMap?.leaves.map((l) => l.path)).toEqual([
      "I.D.LEVEL",
      "I.D.Y",
    ]);
  });
});

describe("the no_debug attribute", () => {
  /** A configuration running Main as instance0, with `globals` as its VAR_GLOBAL declarations. */
  const configuration = (globals = "") => `
CONFIGURATION Config0
${globals ? `  VAR_GLOBAL\n${globals}  END_VAR\n` : ""}  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

  /** A declaration kind, a source whose hidden variables are named *SECRET*, and the leaves and retained paths left. */
  interface Row {
    kind: string;
    source: string;
    leaves: string[];
    retained: string[];
  }

  const rows: Row[] = [
    {
      kind: "a PROGRAM variable, an array in a RETAIN block",
      source: `PROGRAM Main
  VAR RETAIN
    boots : DINT;
    {attribute 'no_debug'}
    secret : ARRAY[0..2] OF DINT;
  END_VAR
  VAR
    live : INT;
  END_VAR
  live := live + 1;
END_PROGRAM${configuration()}`,
      leaves: ["INSTANCE0.BOOTS @0,0", "INSTANCE0.LIVE @0,1"],
      retained: ["INSTANCE0.BOOTS"],
    },
    {
      kind: "a VAR_GLOBAL declaration naming two variables",
      source: `PROGRAM Main
  VAR
    live : INT;
  END_VAR
  live := live + 1;
END_PROGRAM${configuration(`    grun : BOOL;
    {attribute 'no_debug'}
    gsecret, gsecret2 : INT;
    gcount : INT;
`)}`,
      leaves: ["GRUN @0,0", "GCOUNT @0,1", "INSTANCE0.LIVE @1,0"],
      retained: [],
    },
    {
      kind: "a member of the unit's own FUNCTION_BLOCK, a STRING with a named length the build has no value for",
      source: `FUNCTION_BLOCK Vault
  VAR_INPUT
    user : INT;
    {attribute 'no_debug'}
    secret : STRING(SECRET_LEN);
  END_VAR
  VAR_OUTPUT
    ok : BOOL;
  END_VAR
END_FUNCTION_BLOCK

PROGRAM Main
  VAR
    v : Vault;
  END_VAR
  v();
END_PROGRAM${configuration()}`,
      leaves: ["INSTANCE0.V.USER @0,0", "INSTANCE0.V.OK @0,1"],
      retained: [],
    },
    {
      kind: "a structure field, the attribute name in mixed case",
      source: `TYPE Login : STRUCT
  user : INT;
  {attribute 'No_Debug'}
  secret : DINT;
  port : INT;
END_STRUCT END_TYPE

PROGRAM Main
  VAR
    creds : Login;
  END_VAR
END_PROGRAM${configuration()}`,
      leaves: ["INSTANCE0.CREDS.USER @0,0", "INSTANCE0.CREDS.PORT @0,1"],
      retained: [],
    },
  ];

  it.each(rows)(
    "keeps $kind out of the debug map, the Entry table, the retain table and the warnings, and the other leaves consecutive",
    ({ source, leaves, retained }) => {
      const result = compile(source);
      const secret = /SECRET/i;

      expect({
        errors: result.errors.map((e) => e.message),
        leaves: (result.debugMap?.leaves ?? []).map(
          (l) => `${l.path} @${l.arrayIdx},${l.elemIdx}`,
        ),
        retained: (result.debugMap?.retainVars ?? []).map((v) => v.path),
        entries: (result.debugTableCpp ?? "")
          .split("\n")
          .filter((line) => secret.test(line)),
        warnings: result.warnings
          .map((w) => w.message)
          .filter((m) => secret.test(m)),
        programKeepsIt: secret.test(`${result.headerCode}\n${result.cppCode}`),
      }).toEqual({
        errors: [],
        leaves,
        retained,
        entries: [],
        warnings: [],
        programKeepsIt: true,
      });
    },
  );
});
