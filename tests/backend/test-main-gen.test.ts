/**
 * Tests for the test main generator (Phase 9.1).
 *
 * Verifies that generateTestMain() produces correct C++ code from TestFile models.
 */

import { describe, it, expect } from "vitest";
import {
  generateTestMain,
  buildPOUInfoFromAST,
} from "../../src/backend/test-main-gen.js";
import type { POUInfo } from "../../src/backend/test-main-gen.js";
import { compile } from "../../src/index.js";
import { parseTestFile } from "../../src/testing/test-parser.js";
import type { TestFile } from "../../src/testing/test-model.js";

/** Helper to create a basic POUInfo for a program */
function programPOU(name: string, vars: Record<string, string> = {}): POUInfo {
  return {
    name,
    kind: "program",
    cppClassName: `Program_${name}`,
    variables: new Map(Object.entries(vars)),
  };
}

/** Helper to create a basic TestFile */
function makeTestFile(
  fileName: string,
  testCases: TestFile["testCases"],
): TestFile {
  return { fileName, testCases };
}

/** Default source span */
const span = { file: "test.st", startLine: 1, endLine: 1, startCol: 1, endCol: 1 };

describe("Test Main Generator", () => {
  describe("basic generation", () => {
    it("should generate includes and namespace", () => {
      const code = generateTestMain([], {
        headerFileName: "generated.hpp",
        pous: [],
      });
      expect(code).toContain('#include "generated.hpp"');
      expect(code).toContain('#include "iec_test.hpp"');
      expect(code).toContain("using namespace strucpp;");
    });

    it("should generate a test function for a single TEST block", () => {
      const testFile = makeTestFile("test_counter.st", [
        {
          name: "Counter increments",
          varBlocks: [
            {
              kind: "VarBlock",
              blockType: "VAR",
              isConstant: false,
              isRetain: false,
              declarations: [
                {
                  kind: "VarDeclaration",
                  names: ["uut"],
                  type: {
                    kind: "TypeReference",
                    name: "Counter",
                    isReference: false,
                    referenceKind: "none",
                    sourceSpan: span,
                  },
                  sourceSpan: span,
                },
              ],
              sourceSpan: span,
            },
          ],
          body: [
            {
              kind: "FunctionCallStatement",
              call: {
                kind: "FunctionCallExpression",
                functionName: "uut",
                arguments: [],
                sourceSpan: span,
              },
              sourceSpan: span,
            },
            {
              kind: "AssertCall",
              assertType: "ASSERT_EQ",
              args: [
                {
                  kind: "VariableExpression",
                  name: "uut",
                  subscripts: [],
                  fieldAccess: ["count"],
                  isDereference: false,
                  sourceSpan: { ...span, startLine: 5 },
                },
                {
                  kind: "LiteralExpression",
                  literalType: "INT",
                  value: 1,
                  rawValue: "1",
                  sourceSpan: { ...span, startLine: 5 },
                },
              ],
              sourceSpan: { ...span, startLine: 5 },
            },
          ],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [programPOU("Counter", { count: "INT" })],
      });

      // Should generate test function
      expect(code).toContain("bool test_1(strucpp::TestContext& ctx)");
      // Should use Program_Counter for the variable type
      expect(code).toContain("Program_Counter uut;");
      // Should generate runner with test name
      expect(code).toContain('"Counter increments"');
      // Should register the test
      expect(code).toContain("runner.add");
      // Should have main() with argc/argv for --json support
      expect(code).toContain("int main(int argc, char* argv[])");
      // Should call runner.run()
      expect(code).toContain("runner.run()");
    });

    it("should generate multiple test functions", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "Test A",
          varBlocks: [],
          body: [
            {
              kind: "AssertCall",
              assertType: "ASSERT_TRUE",
              args: [
                {
                  kind: "LiteralExpression",
                  literalType: "BOOL",
                  value: true,
                  rawValue: "TRUE",
                  sourceSpan: { ...span, startLine: 2 },
                },
              ],
              sourceSpan: { ...span, startLine: 2 },
            },
          ],
          sourceSpan: span,
        },
        {
          name: "Test B",
          varBlocks: [],
          body: [
            {
              kind: "AssertCall",
              assertType: "ASSERT_FALSE",
              args: [
                {
                  kind: "LiteralExpression",
                  literalType: "BOOL",
                  value: false,
                  rawValue: "FALSE",
                  sourceSpan: { ...span, startLine: 6 },
                },
              ],
              sourceSpan: { ...span, startLine: 6 },
            },
          ],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [],
      });

      expect(code).toContain("bool test_1(");
      expect(code).toContain("bool test_2(");
      expect(code).toContain('"Test A"');
      expect(code).toContain('"Test B"');
    });
  });

  describe("assert generation", () => {
    it("should generate ASSERT_EQ with static_cast and decltype", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "eq test",
          varBlocks: [],
          body: [
            {
              kind: "AssertCall",
              assertType: "ASSERT_EQ",
              args: [
                {
                  kind: "LiteralExpression",
                  literalType: "INT",
                  value: 1,
                  rawValue: "1",
                  sourceSpan: { ...span, startLine: 2 },
                },
                {
                  kind: "LiteralExpression",
                  literalType: "INT",
                  value: 2,
                  rawValue: "2",
                  sourceSpan: { ...span, startLine: 2 },
                },
              ],
              sourceSpan: { ...span, startLine: 2 },
            },
          ],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [],
      });

      expect(code).toContain("ctx.assert_eq(");
      expect(code).not.toContain("static_cast<decltype(");
    });

    it("should generate ASSERT_TRUE with static_cast<bool>", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "true test",
          varBlocks: [],
          body: [
            {
              kind: "AssertCall",
              assertType: "ASSERT_TRUE",
              args: [
                {
                  kind: "LiteralExpression",
                  literalType: "BOOL",
                  value: true,
                  rawValue: "TRUE",
                  sourceSpan: { ...span, startLine: 2 },
                },
              ],
              sourceSpan: { ...span, startLine: 2 },
            },
          ],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [],
      });

      expect(code).toContain("ctx.assert_true(static_cast<bool>(true)");
    });

    it("should generate ASSERT_FALSE with static_cast<bool>", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "false test",
          varBlocks: [],
          body: [
            {
              kind: "AssertCall",
              assertType: "ASSERT_FALSE",
              args: [
                {
                  kind: "LiteralExpression",
                  literalType: "BOOL",
                  value: false,
                  rawValue: "FALSE",
                  sourceSpan: { ...span, startLine: 2 },
                },
              ],
              sourceSpan: { ...span, startLine: 2 },
            },
          ],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [],
      });

      expect(code).toContain("ctx.assert_false(static_cast<bool>(false)");
    });
  });

  describe("POU type resolution", () => {
    it("should map program types to Program_ prefixed class names", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "program test",
          varBlocks: [
            {
              kind: "VarBlock",
              blockType: "VAR",
              isConstant: false,
              isRetain: false,
              declarations: [
                {
                  kind: "VarDeclaration",
                  names: ["uut"],
                  type: {
                    kind: "TypeReference",
                    name: "MyProg",
                    isReference: false,
                    referenceKind: "none",
                    sourceSpan: span,
                  },
                  sourceSpan: span,
                },
              ],
              sourceSpan: span,
            },
          ],
          body: [],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [programPOU("MyProg")],
      });

      expect(code).toContain("Program_MyProg uut;");
    });

    it("should map FB types to bare class names", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "fb test",
          varBlocks: [
            {
              kind: "VarBlock",
              blockType: "VAR",
              isConstant: false,
              isRetain: false,
              declarations: [
                {
                  kind: "VarDeclaration",
                  names: ["timer"],
                  type: {
                    kind: "TypeReference",
                    name: "TON",
                    isReference: false,
                    referenceKind: "none",
                    sourceSpan: span,
                  },
                  sourceSpan: span,
                },
              ],
              sourceSpan: span,
            },
          ],
          body: [],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [
          {
            name: "TON",
            kind: "functionBlock",
            cppClassName: "TON",
            variables: new Map(),
          },
        ],
      });

      expect(code).toContain("TON timer;");
    });
  });

  describe("variable declarations", () => {
    it("should generate local variables with correct types", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "var test",
          varBlocks: [
            {
              kind: "VarBlock",
              blockType: "VAR",
              isConstant: false,
              isRetain: false,
              declarations: [
                {
                  kind: "VarDeclaration",
                  names: ["x"],
                  type: {
                    kind: "TypeReference",
                    name: "INT",
                    isReference: false,
                    referenceKind: "none",
                    sourceSpan: span,
                  },
                  sourceSpan: span,
                },
                {
                  kind: "VarDeclaration",
                  names: ["flag"],
                  type: {
                    kind: "TypeReference",
                    name: "BOOL",
                    isReference: false,
                    referenceKind: "none",
                    sourceSpan: span,
                  },
                  sourceSpan: span,
                },
              ],
              sourceSpan: span,
            },
          ],
          body: [],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [],
      });

      expect(code).toContain("IEC_INT x;");
      expect(code).toContain("IEC_BOOL flag;");
    });
  });

  describe("type resolution with AST", () => {
    it("should preserve STRING(n) maxLength via TypeReference", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "string length test",
          varBlocks: [
            {
              kind: "VarBlock",
              blockType: "VAR",
              isConstant: false,
              isRetain: false,
              declarations: [
                {
                  kind: "VarDeclaration",
                  names: ["msg"],
                  type: {
                    kind: "TypeReference",
                    name: "STRING",
                    isReference: false,
                    referenceKind: "none",
                    maxLength: 50,
                    sourceSpan: span,
                  },
                  sourceSpan: span,
                },
              ],
              sourceSpan: span,
            },
          ],
          body: [],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [],
      });

      expect(code).toContain("IECStringVar<50> msg;");
    });

    it("should resolve struct types as bare names when AST is provided", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "struct test",
          varBlocks: [
            {
              kind: "VarBlock",
              blockType: "VAR",
              isConstant: false,
              isRetain: false,
              declarations: [
                {
                  kind: "VarDeclaration",
                  names: ["pt"],
                  type: {
                    kind: "TypeReference",
                    name: "MyStruct",
                    isReference: false,
                    referenceKind: "none",
                    sourceSpan: span,
                  },
                  sourceSpan: span,
                },
              ],
              sourceSpan: span,
            },
          ],
          body: [],
          sourceSpan: span,
        },
      ]);

      // Provide AST with a struct type definition
      const ast = {
        kind: "CompilationUnit" as const,
        programs: [],
        functions: [],
        functionBlocks: [],
        interfaces: [],
        types: [
          {
            kind: "TypeDeclaration" as const,
            name: "MyStruct",
            definition: {
              kind: "StructDefinition" as const,
              fields: [],
              sourceSpan: span,
            },
            sourceSpan: span,
          },
        ],
        configurations: [],
        globalVarBlocks: [],
        sourceSpan: span,
      };

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [],
        ast: ast as any,
      });

      // Should use bare MyStruct (not IEC_MyStruct)
      expect(code).toContain("MyStruct pt;");
      expect(code).not.toContain("IEC_MyStruct");
    });
  });

  describe("enum qualified access", () => {
    it("should emit :: for enum member access in assert expressions", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "enum test",
          varBlocks: [
            {
              kind: "VarBlock",
              blockType: "VAR",
              isConstant: false,
              isRetain: false,
              declarations: [
                {
                  kind: "VarDeclaration",
                  names: ["uut"],
                  type: {
                    kind: "TypeReference",
                    name: "LIGHT",
                    isReference: false,
                    referenceKind: "none",
                    sourceSpan: span,
                  },
                  sourceSpan: span,
                },
              ],
              sourceSpan: span,
            },
          ],
          body: [
            {
              kind: "AssertCall",
              assertType: "ASSERT_EQ",
              args: [
                {
                  kind: "VariableExpression",
                  name: "uut",
                  subscripts: [],
                  fieldAccess: ["CURRENTSTATE"],
                  isDereference: false,
                  sourceSpan: { ...span, startLine: 3 },
                },
                {
                  kind: "VariableExpression",
                  name: "TRAFFICSTATE",
                  subscripts: [],
                  fieldAccess: ["RED"],
                  isDereference: false,
                  sourceSpan: { ...span, startLine: 3 },
                },
              ],
              sourceSpan: { ...span, startLine: 3 },
            },
          ],
          sourceSpan: span,
        },
      ]);

      const ast = {
        kind: "CompilationUnit" as const,
        programs: [],
        functions: [],
        functionBlocks: [
          {
            kind: "FunctionBlockDeclaration" as const,
            name: "LIGHT",
            varBlocks: [
              {
                kind: "VarBlock" as const,
                blockType: "VAR" as const,
                isConstant: false,
                isRetain: false,
                declarations: [
                  {
                    kind: "VarDeclaration" as const,
                    names: ["CURRENTSTATE"],
                    type: {
                      kind: "TypeReference" as const,
                      name: "TRAFFICSTATE",
                      isReference: false,
                      referenceKind: "none" as const,
                      sourceSpan: span,
                    },
                    sourceSpan: span,
                  },
                ],
                sourceSpan: span,
              },
            ],
            methods: [],
            properties: [],
            body: [],
            sourceSpan: span,
          },
        ],
        interfaces: [],
        types: [
          {
            kind: "TypeDeclaration" as const,
            name: "TRAFFICSTATE",
            definition: {
              kind: "EnumDefinition" as const,
              members: [
                { name: "RED", sourceSpan: span },
                { name: "YELLOW", sourceSpan: span },
                { name: "GREEN", sourceSpan: span },
              ],
              sourceSpan: span,
            },
            sourceSpan: span,
          },
        ],
        configurations: [],
        globalVarBlocks: [],
        sourceSpan: span,
      };

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [
          {
            name: "LIGHT",
            kind: "functionBlock",
            cppClassName: "LIGHT",
            variables: new Map([["CURRENTSTATE", "TRAFFICSTATE"]]),
          },
        ],
        ast: ast as any,
      });

      // C++ expression must use :: for scoped enum access
      expect(code).toContain("TRAFFICSTATE::RED");
      // Verify the C++ expression uses :: (not dot) before the string literal params
      expect(code).toMatch(/TRAFFICSTATE::RED,\s*"uut\.CURRENTSTATE"/);
    });

    it("should emit :: for enum types from library archives (no AST types)", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "lib enum test",
          varBlocks: [
            {
              kind: "VarBlock",
              blockType: "VAR",
              isConstant: false,
              isRetain: false,
              declarations: [
                {
                  kind: "VarDeclaration",
                  names: ["ped"],
                  type: {
                    kind: "TypeReference",
                    name: "PEDESTRIANLIGHT",
                    isReference: false,
                    referenceKind: "none",
                    sourceSpan: span,
                  },
                  sourceSpan: span,
                },
              ],
              sourceSpan: span,
            },
          ],
          body: [
            {
              kind: "AssertCall",
              assertType: "ASSERT_EQ",
              args: [
                {
                  kind: "VariableExpression",
                  name: "ped",
                  subscripts: [],
                  fieldAccess: ["pedestrianState"],
                  isDereference: false,
                  sourceSpan: { ...span, startLine: 3 },
                },
                {
                  kind: "VariableExpression",
                  name: "PedestrianState",
                  subscripts: [],
                  fieldAccess: ["DONT_WALK"],
                  isDereference: false,
                  sourceSpan: { ...span, startLine: 3 },
                },
              ],
              sourceSpan: { ...span, startLine: 3 },
            },
          ],
          sourceSpan: span,
        },
      ]);

      // Empty AST (no types defined in source) — enums come from library
      const ast = {
        kind: "CompilationUnit" as const,
        programs: [],
        functions: [],
        functionBlocks: [],
        interfaces: [],
        types: [],
        configurations: [],
        globalVarBlocks: [],
        sourceSpan: span,
      };

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [
          {
            name: "PEDESTRIANLIGHT",
            kind: "functionBlock",
            cppClassName: "PEDESTRIANLIGHT",
            variables: new Map([["PEDESTRIANSTATE", "PEDESTRIANSTATE"]]),
          },
        ],
        ast: ast as any,
        libraryArchives: [
          {
            formatVersion: 1,
            manifest: {
              name: "semaphoreLib",
              version: "1.0.0",
              namespace: "semaphoreLib",
              functions: [],
              functionBlocks: [
                { name: "PEDESTRIANLIGHT", inputs: [], outputs: [{ name: "PEDESTRIANSTATE", type: "PEDESTRIANSTATE" }], inouts: [] },
              ],
              types: [
                { name: "TRAFFICSTATE", kind: "enum" },
                { name: "PEDESTRIANSTATE", kind: "enum" },
                { name: "PHASETIMING", kind: "struct" },
              ],
              headers: [],
              isBuiltin: false,
            },
            headerCode: "",
            cppCode: "",
          } as any,
        ],
      });

      // Enum from library must use :: scoped access (preserves original case from expression)
      expect(code).toContain("PedestrianState::DONT_WALK");
      // The dot form should only appear in the string literal (error message), not as a C++ expression
      expect(code).toMatch(/PedestrianState::DONT_WALK,\s*"ped\.pedestrianState"/);
    });
  });

  describe("runner structure", () => {
    it("should generate TestRunner with file name", () => {
      const testFile = makeTestFile("test_counter.st", [
        {
          name: "basic",
          varBlocks: [],
          body: [],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [],
      });

      expect(code).toContain('TestRunner runner("test_counter.st")');
    });

    it("should return runner.run() for single file", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "single",
          varBlocks: [],
          body: [],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [],
      });

      expect(code).toContain("return runner.run();");
    });
  });

  describe("JSON output support", () => {
    it("should generate --json flag parsing in main()", () => {
      const testFile = makeTestFile("test.st", [
        {
          name: "json test",
          varBlocks: [],
          body: [
            {
              kind: "AssertCall",
              assertType: "ASSERT_TRUE",
              args: [
                {
                  kind: "LiteralExpression",
                  literalType: "BOOL",
                  value: true,
                  rawValue: "TRUE",
                  sourceSpan: { ...span, startLine: 2 },
                },
              ],
              sourceSpan: { ...span, startLine: 2 },
            },
          ],
          sourceSpan: span,
        },
      ]);

      const code = generateTestMain([testFile], {
        headerFileName: "generated.hpp",
        pous: [],
      });

      // main() should accept argc/argv for flag parsing
      expect(code).toContain("int main(int argc, char* argv[])");
      // Should check for --json flag
      expect(code).toContain("--json");
      // Should declare json_mode variable
      expect(code).toContain("json_mode");
      // Should call set_json_mode when flag is found
      expect(code).toContain("set_json_mode");
    });
  });
});

describe("declaration initializers in a TEST var block", () => {
  /** Compile ST for its types, then generate a test main against a parsed .stst. */
  function generateFor(stSource: string, testSource: string): string {
    const compiled = compile(stSource);
    expect(compiled.errors.map((e) => e.message)).toEqual([]);
    const parsed = parseTestFile(testSource, "t.stst");
    expect(parsed.errors).toEqual([]);
    const { pous } = buildPOUInfoFromAST(compiled.ast!);
    return generateTestMain([parsed.testFile!], {
      headerFileName: "generated.hpp",
      pous,
      ast: compiled.ast!,
      isTestBuild: true,
    });
  }

  const PROGRAM = `
    TYPE
      Point : STRUCT
        x : REAL := 9.0;
        y : REAL := 8.0;
      END_STRUCT;
    END_TYPE
    PROGRAM Main
      VAR n : INT; END_VAR
      n := n + 1;
    END_PROGRAM
  `;

  it("lowers a structure initializer instead of value-initialising it", () => {
    // A TEST var is a declaration, so this form is legal here. It used to go
    // through the plain expression emitter, which has no target type and
    // emitted `POINT P = {};` — every named element silently discarded.
    const code = generateFor(
      PROGRAM,
      `TEST 'local'\n  VAR p : Point := (x := 1.5); END_VAR\n  ASSERT_TRUE(TRUE);\nEND_TEST\n`,
    );
    expect(code).toContain(
      "POINT P = strucpp::iec_struct_init<POINT>([](auto& v0) { v0.X = 1.5; });",
    );
    expect(code).not.toContain("POINT P = {};");
  });

  it("still emits an ordinary scalar initializer unchanged", () => {
    const code = generateFor(
      PROGRAM,
      `TEST 'local'\n  VAR k : INT := 5; END_VAR\n  ASSERT_TRUE(TRUE);\nEND_TEST\n`,
    );
    expect(code).toContain("IEC_INT K = 5;");
  });
});

describe("ASSERT_* and RETURN nested in control statements", () => {
  function generateFor(testSource: string): string {
    const compiled = compile(
      `FUNCTION Gain : INT\nVAR_INPUT x : INT; END_VAR\nGain := x * 2;\nEND_FUNCTION\n`,
    );
    expect(compiled.errors.map((e) => e.message)).toEqual([]);
    const parsed = parseTestFile(testSource, "t.st");
    expect(parsed.errors).toEqual([]);
    const { pous } = buildPOUInfoFromAST(compiled.ast!);
    return generateTestMain([parsed.testFile!], {
      headerFileName: "generated.hpp",
      pous,
      ast: compiled.ast!,
      isTestBuild: true,
    });
  }

  it.each([
    ["IF", "IF TRUE THEN\n    ASSERT_EQ(Gain(21), 43);\n  END_IF;", 3],
    ["CASE", "CASE 1 OF\n 1: ASSERT_EQ(Gain(21), 43);\n  END_CASE;", 3],
    [
      "FOR",
      "VAR i : INT; END_VAR\n  FOR i := 1 TO 2 DO\n    ASSERT_EQ(Gain(21), 43);\n  END_FOR;",
      4,
    ],
    ["WHILE", "WHILE TRUE DO\n    ASSERT_EQ(Gain(21), 43);\n  END_WHILE;", 3],
    [
      "REPEAT",
      "REPEAT\n    ASSERT_EQ(Gain(21), 43);\n  UNTIL TRUE END_REPEAT;",
      3,
    ],
  ])(
    "emits the check inside %s with the assertion's own line",
    (_kind, body, line) => {
      const code = generateFor(`TEST 't'\n  ${body}\nEND_TEST\n`);
      expect(code).toContain(
        `if (!ctx.assert_eq(GAIN(21), 43, "GAIN(...)", "43", ${line})) return false;`,
      );
    },
  );

  it("emits the check two levels deep and a nested RETURN as a pass", () => {
    const code = generateFor(
      "TEST 't'\n  VAR i : INT; END_VAR\n  FOR i := 1 TO 2 DO\n    IF i = 2 THEN\n      ASSERT_TRUE(FALSE);\n      RETURN;\n    END_IF;\n  END_FOR;\nEND_TEST\n",
    );
    expect(code).toContain(
      'if (!ctx.assert_true(static_cast<bool>(false), "FALSE", 5)) return false;',
    );
    expect(code).toContain("return true;\n");
    expect(code).not.toMatch(/return;/);
  });
});

describe("a CONFIGURATION global function block instance called in a TEST", () => {
  function generateFor(testSource: string): string {
    const compiled = compile(
      `FUNCTION_BLOCK Counter
VAR_INPUT step : INT; END_VAR
VAR_OUTPUT total : INT; END_VAR
total := total + step;
END_FUNCTION_BLOCK
PROGRAM main
END_PROGRAM
CONFIGURATION Config0
  VAR_GLOBAL gc : Counter; gcs : ARRAY[1..2] OF Counter; END_VAR
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM inst0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`,
      { isTestBuild: true },
    );
    expect(compiled.errors.map((e) => e.message)).toEqual([]);
    const parsed = parseTestFile(testSource, "t.st");
    expect(parsed.errors).toEqual([]);
    const { ast } = compiled;
    const { testFile } = parsed;
    if (ast === undefined || testFile === undefined) {
      throw new Error("compile or test parse produced no result");
    }
    const { pous } = buildPOUInfoFromAST(ast);
    return generateTestMain([testFile], {
      headerFileName: "generated.hpp",
      pous,
      ast,
      isTestBuild: true,
    });
  }

  it("invokes the instance under the global's lock, named and positional", () => {
    const code = generateFor(
      "TEST 't'\n  gc(step := 2);\n  gc(3);\nEND_TEST\n",
    );
    expect(code).toContain("(&strucpp::GC)->with_lock([&](auto* __glk) {");
    expect(code).toContain("auto& __gfb = (*__glk);");
    expect(code).toContain("__gfb.STEP = __gfb_0;");
    expect(code).toContain("__gfb.STEP = __gfb_1;");
    expect(code).not.toMatch(/\bGC\(/);
  });

  it("invokes an element of a global array of instances", () => {
    const code = generateFor("TEST 't'\n  gcs[2](step := 4);\nEND_TEST\n");
    expect(code).toContain("(&strucpp::GCS)->with_lock([&](auto* __glk) {");
    expect(code).toContain("auto& __gfb = (*__glk).at(2);");
    expect(code).not.toMatch(/\bGCS\(/);
  });

  it("lets a test variable of the same name hide the global", () => {
    const code = generateFor(
      "TEST 't'\n  VAR gc : Counter; END_VAR\n  gc(step := 2);\nEND_TEST\n",
    );
    expect(code).not.toContain("(&strucpp::GC)");
    expect(code).toContain("GC.STEP = 2;");
  });
});
