import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";
import { compileStlib } from "../../src/library/library-compiler.js";

const TASK = `
  RESOURCE res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM inst0 WITH task0 : main;
  END_RESOURCE
`;

function messages(source: string, plainTopLevelGlobals = false): string[] {
  const result = compile(
    source,
    plainTopLevelGlobals ? { plainTopLevelGlobals: true } : {},
  );
  return result.errors.map((e) => e.message);
}

describe("lock order of calls on shared global function block instances", () => {
  it("rejects a call whose body reaches the global it is called on", () => {
    const errors = messages(`
FUNCTION_BLOCK selfref
  VAR_EXTERNAL g_s : selfref; END_VAR
  VAR n : INT; END_VAR
  n := g_s.n + 1;
END_FUNCTION_BLOCK
PROGRAM main
  VAR_EXTERNAL g_s : selfref; END_VAR
  g_s();
END_PROGRAM
CONFIGURATION config0
  VAR_GLOBAL g_s : selfref; END_VAR
${TASK}
END_CONFIGURATION
`);
    expect(errors).toEqual([
      "Calling shared global 'G_S' would deadlock: the body of 'SELFREF' reaches 'G_S' again while the call holds its lock.",
    ]);
  });

  it("rejects calls that lock two globals in opposite orders", () => {
    const errors = messages(`
FUNCTION_BLOCK fa
  VAR_EXTERNAL g_c : fc; END_VAR
  VAR v : INT; END_VAR
  v := g_c.v;
END_FUNCTION_BLOCK
FUNCTION_BLOCK fc
  VAR_EXTERNAL g_a : fa; END_VAR
  VAR v : INT; END_VAR
  v := g_a.v;
END_FUNCTION_BLOCK
PROGRAM main
  VAR_EXTERNAL g_a : fa; g_c : fc; END_VAR
  g_a();
  g_c();
END_PROGRAM
CONFIGURATION config0
  VAR_GLOBAL g_a : fa; g_c : fc; END_VAR
${TASK}
END_CONFIGURATION
`);
    expect(errors).toEqual([
      "Calls on shared globals can lock them in opposite orders (G_A -> G_C -> G_A), which deadlocks when two tasks make them at the same time.",
    ]);
  });

  it("follows the globals a body reaches through the functions and blocks it calls", () => {
    const errors = messages(`
FUNCTION touch : INT
  VAR_EXTERNAL g_s : outer; END_VAR
  touch := g_s.n;
END_FUNCTION
FUNCTION_BLOCK inner
  VAR n : INT; END_VAR
  n := touch();
END_FUNCTION_BLOCK
FUNCTION_BLOCK outer
  VAR i : inner; n : INT; END_VAR
  i();
END_FUNCTION_BLOCK
VAR_GLOBAL g_s : outer; END_VAR
PROGRAM main
  g_s();
END_PROGRAM
CONFIGURATION config0
${TASK}
END_CONFIGURATION
`);
    expect(errors).toEqual([
      "Calling shared global 'G_S' would deadlock: the body of 'OUTER' reaches 'G_S' again while the call holds its lock.",
    ]);
  });

  it("accepts a call whose body only reaches other globals in one order", () => {
    const errors = messages(`
FUNCTION_BLOCK counter
  VAR_EXTERNAL g_total : DINT; END_VAR
  g_total := g_total + 1;
END_FUNCTION_BLOCK
PROGRAM main
  VAR_EXTERNAL g_c : counter; END_VAR
  VAR local : counter; END_VAR
  g_c();
  local();
END_PROGRAM
CONFIGURATION config0
  VAR_GLOBAL g_c : counter; g_total : DINT; END_VAR
${TASK}
END_CONFIGURATION
`);
    expect(errors).toEqual([]);
  });

  it("ignores a local of the same name as a global", () => {
    const errors = messages(`
FUNCTION_BLOCK selfref
  VAR g_s : INT; END_VAR
  g_s := g_s + 1;
END_FUNCTION_BLOCK
VAR_GLOBAL g_s : selfref; END_VAR
PROGRAM main
  g_s();
END_PROGRAM
CONFIGURATION config0
${TASK}
END_CONFIGURATION
`);
    expect(errors).toEqual([]);
  });

  it("does not treat top-level globals as shared in a library build", () => {
    const source = `
FUNCTION_BLOCK selfref
  VAR n : INT; END_VAR
  n := g_s.n + 1;
END_FUNCTION_BLOCK
VAR_GLOBAL g_s : selfref; END_VAR
FUNCTION f : INT
  g_s();
  f := 0;
END_FUNCTION
`;
    expect(messages(source)).toHaveLength(1);
    expect(messages(source, true)).toEqual([]);
  });

  it("rejects opposite-order calls on globals of a function block from a linked library", () => {
    const lib = compileStlib(
      [
        {
          fileName: "counter.st",
          source: `
FUNCTION_BLOCK counter
  VAR n : INT; END_VAR
  METHOD PUBLIC Bump : INT
    VAR_INPUT d : INT; END_VAR
    n := n + d;
    Bump := n;
  END_METHOD
END_FUNCTION_BLOCK
`,
        },
      ],
      { name: "counters", version: "1.0.0", namespace: "counters" },
    );
    expect(lib.errors).toEqual([]);
    const result = compile(
      `
VAR_GLOBAL g_a : counter; g_b : counter; END_VAR
PROGRAM main
  VAR x : INT; END_VAR
  x := g_a.Bump(g_b.n);
  x := g_b.Bump(g_a.n);
END_PROGRAM
CONFIGURATION config0
${TASK}
END_CONFIGURATION
`,
      { libraries: [lib.archive] },
    );
    expect(result.errors.map((e) => e.message)).toEqual([
      "Calls on shared globals can lock them in opposite orders (G_A -> G_B -> G_A), which deadlocks when two tasks make them at the same time.",
    ]);
  });

  it("ignores globals the host owns under external instance paths", () => {
    const plc = `
FUNCTION_BLOCK counter
  VAR n : INT; END_VAR
  METHOD PUBLIC Bump : INT
    VAR_INPUT d : INT; END_VAR
    n := n + d;
    Bump := n;
  END_METHOD
END_FUNCTION_BLOCK
VAR_GLOBAL g_a : counter; g_b : counter; END_VAR
PROGRAM main
  VAR x : INT; END_VAR
  x := g_a.Bump(g_b.n);
  x := g_b.Bump(g_a.n);
END_PROGRAM
CONFIGURATION config0
${TASK}
END_CONFIGURATION
`;
    expect(messages(plc)).toHaveLength(1);
    const result = compile("VAR_GLOBAL hmi_x : INT; END_VAR", {
      fileName: "hmi.st",
      additionalSources: [{ source: plc, fileName: "plc.st" }],
      externalInstancePaths: true,
      externalSources: ["plc.st"],
    });
    expect(result.errors.map((e) => e.message)).toEqual([]);
  });

  describe("an interface bound to a shared global function block", () => {
    const IFACE = `
INTERFACE IBump
  METHOD Bump : INT END_METHOD
END_INTERFACE
FUNCTION_BLOCK counter IMPLEMENTS IBump
  VAR n : INT; END_VAR
  METHOD PUBLIC Bump : INT
    n := n + 1;
    Bump := n;
  END_METHOD
END_FUNCTION_BLOCK
`;
    const ERROR =
      "An interface cannot refer to shared global 'G_C': calls through it would not take the global's lock. Call the global directly.";

    it("is rejected for a top-level global", () => {
      expect(
        messages(`${IFACE}
VAR_GLOBAL g_c : counter; END_VAR
PROGRAM main
  VAR i : IBump; x : INT; END_VAR
  i := g_c;
  x := i.Bump();
END_PROGRAM
CONFIGURATION config0
${TASK}
END_CONFIGURATION
`),
      ).toEqual([ERROR]);
    });

    it("is rejected for a configuration global reached through VAR_EXTERNAL", () => {
      expect(
        messages(`${IFACE}
PROGRAM main
  VAR_EXTERNAL g_c : counter; END_VAR
  VAR i : IBump; END_VAR
  i := g_c;
END_PROGRAM
CONFIGURATION config0
  VAR_GLOBAL g_c : counter; END_VAR
${TASK}
END_CONFIGURATION
`),
      ).toEqual([ERROR]);
    });

    it("is accepted for a local instance", () => {
      expect(
        messages(`${IFACE}
PROGRAM main
  VAR c : counter; i : IBump; x : INT; END_VAR
  i := c;
  x := i.Bump();
END_PROGRAM
CONFIGURATION config0
${TASK}
END_CONFIGURATION
`),
      ).toEqual([]);
    });
  });
});
