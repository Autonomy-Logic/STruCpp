/**
 * Test framework regressions, built and run with g++ the way the OpenPLC
 * editor drives the API: compile the program as a test build, parse and
 * analyze the test files, generate the runner from the AST only, and compile
 * every generated translation unit.
 */

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";
import type { CompileError } from "../../src/index.js";
import { discoverStlibs } from "../../src/node/library-loader.js";
import { parseTestFile } from "../../src/testing/test-parser.js";
import {
  generateTestMain,
  buildPOUInfoFromAST,
} from "../../src/backend/test-main-gen.js";
import { analyzeTestFile } from "../../src/semantic/analyzer.js";
import {
  hasGpp,
  cxxEnv,
  CXX_STD,
  RUNTIME_INCLUDE_PATH,
  TEST_RUNTIME_PATH,
} from "./test-helpers.js";
import type { StlibArchive } from "../../src/library/library-manifest.js";
import { compileStlib } from "../../src/library/library-compiler.js";
import { loadStlibFromString } from "../../src/library/library-loader.js";

const LIBS_DIR = path.resolve(__dirname, "../../libs");

let bundled: StlibArchive[] | undefined;
/** The bundled libraries, loaded once. */
function bundledLibraries(): StlibArchive[] {
  bundled ??= discoverStlibs(LIBS_DIR);
  return bundled;
}

type RunResult =
  | { stage: "program" | "tests"; errors: CompileError[] }
  | { stage: "run"; stdout: string; exitCode: number };

interface RunOptions {
  /** Link the bundled libraries, as the editor does. */
  libraries?: boolean;
  /** Pass the resolved libraries to the runner generator, as the CLI does. */
  passLibraryArchives?: boolean;
  /** Link these library archives, in addition to the bundled ones when `libraries` is set. */
  archives?: StlibArchive[];
}

/** Builds the program and the test file into one runner and runs it. */
function runTests(
  programST: string,
  testST: string,
  testFileName: string,
  options: RunOptions = {},
): RunResult {
  const program = compile(programST, {
    headerFileName: "generated.hpp",
    fileName: "program.st",
    isTestBuild: true,
    ...(options.libraries || options.archives
      ? {
          libraries: [
            ...(options.libraries ? bundledLibraries() : []),
            ...(options.archives ?? []),
          ],
        }
      : {}),
  });
  if (!program.success) return { stage: "program", errors: program.errors };
  const parsed = parseTestFile(testST, testFileName);
  if (parsed.errors.length > 0 || !parsed.testFile) {
    return { stage: "tests", errors: parsed.errors };
  }
  const testFile = parsed.testFile;
  if (program.symbolTables) {
    const analysis = analyzeTestFile(testFile, program.symbolTables);
    if (analysis.errors.length > 0) {
      return { stage: "tests", errors: analysis.errors };
    }
  }
  const { pous } = buildPOUInfoFromAST(program.ast!);
  const runner = generateTestMain([testFile], {
    headerFileName: "generated.hpp",
    pous,
    isTestBuild: true,
    ast: program.ast!,
    ...(options.passLibraryArchives && program.resolvedLibraries
      ? { libraryArchives: program.resolvedLibraries }
      : {}),
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-tf-gaps-"));
  try {
    fs.writeFileSync(path.join(dir, "generated.hpp"), program.headerCode);
    fs.writeFileSync(path.join(dir, "test_main.cpp"), runner);
    if (program.libraryHeader) {
      fs.writeFileSync(
        path.join(dir, program.libraryHeader.name),
        program.libraryHeader.content,
      );
    }
    const units = [path.join(dir, "test_main.cpp")];
    for (const file of program.cppFiles) {
      fs.writeFileSync(path.join(dir, file.name), file.content);
      if (file.name.endsWith(".cpp")) units.push(path.join(dir, file.name));
    }
    const binary = path.join(dir, "test_runner");
    try {
      execFileSync(
        "g++",
        [
          `-std=${CXX_STD}`,
          "-w",
          `-I${RUNTIME_INCLUDE_PATH}`,
          `-I${TEST_RUNTIME_PATH}`,
          `-I${dir}`,
          ...units,
          "-o",
          binary,
        ],
        { stdio: ["pipe", "pipe", "pipe"], env: cxxEnv },
      );
    } catch (err: unknown) {
      const stderr =
        err !== null && typeof err === "object" && "stderr" in err
          ? String(err.stderr)
          : String(err);
      throw new Error(
        `g++ failed:\n${stderr}\n--- test_main.cpp ---\n${runner}`,
      );
    }
    try {
      const stdout = execFileSync(binary, [], {
        encoding: "utf-8",
        timeout: 20000,
      });
      return { stage: "run", stdout, exitCode: 0 };
    } catch (err: unknown) {
      if (err !== null && typeof err === "object" && "status" in err) {
        const stdout = "stdout" in err ? String(err.stdout) : "";
        const status = typeof err.status === "number" ? err.status : 1;
        return { stage: "run", stdout, exitCode: status };
      }
      throw err;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The output of a run that must reach the binary. */
function ran(result: RunResult): { stdout: string; exitCode: number } {
  if (result.stage !== "run") {
    const text = result.errors
      .map((e) => `${e.file ?? ""}:${e.line}:${e.column} ${e.message}`)
      .join("\n");
    throw new Error(`stopped at stage '${result.stage}':\n${text}`);
  }
  return result;
}

/** The diagnostics of a run that must stop before the binary. */
function refused(result: RunResult): CompileError[] {
  if (result.stage === "run") {
    throw new Error(`expected a diagnostic, but it ran:\n${result.stdout}`);
  }
  return result.errors;
}

const CONFIG = `
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM inst0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`;

describe.skipIf(!hasGpp)("ASSERT_* nested in control statements", () => {
  const program = `
FUNCTION Gain : INT
VAR_INPUT x : INT; END_VAR
Gain := x * 2;
END_FUNCTION
PROGRAM main
END_PROGRAM
${CONFIG}`;

  // Line numbers below are asserted against the failure messages.
  const tests = [
    "TEST 'if fails'", //  1
    "  IF TRUE THEN", //  2
    "    ASSERT_EQ(Gain(21), 43);", //  3
    "  END_IF;", //  4
    "END_TEST", //  5
    "TEST 'if passes'", //  6
    "  IF FALSE THEN ASSERT_TRUE(FALSE); ELSE ASSERT_EQ(Gain(21), 42); END_IF;", //  7
    "END_TEST", //  8
    "TEST 'case fails'", //  9
    "  VAR k : INT := 2; END_VAR", // 10
    "  CASE k OF 1: ASSERT_TRUE(TRUE);", // 11
    "    2: ASSERT_EQ(Gain(k), 5);", // 12
    "  END_CASE;", // 13
    "END_TEST", // 14
    "TEST 'case passes'", // 15
    "  VAR k : INT := 2; END_VAR", // 16
    "  CASE k OF 2: ASSERT_EQ(Gain(k), 4); ELSE ASSERT_TRUE(FALSE); END_CASE;", // 17
    "END_TEST", // 18
    "TEST 'for fails'", // 19
    "  VAR i : INT; END_VAR", // 20
    "  FOR i := 1 TO 3 DO", // 21
    "    ASSERT_LT(Gain(i), 5);", // 22
    "  END_FOR;", // 23
    "END_TEST", // 24
    "TEST 'for passes'", // 25
    "  VAR i : INT; END_VAR", // 26
    "  FOR i := 1 TO 3 DO ASSERT_EQ(Gain(i), i + i); END_FOR;", // 27
    "END_TEST", // 28
    "TEST 'while fails'", // 29
    "  VAR i : INT := 0; END_VAR", // 30
    "  WHILE i < 3 DO", // 31
    "    i := i + 1;", // 32
    "    ASSERT_NEQ(i, 2);", // 33
    "  END_WHILE;", // 34
    "END_TEST", // 35
    "TEST 'while passes'", // 36
    "  VAR i : INT := 0; END_VAR", // 37
    "  WHILE i < 3 DO i := i + 1; ASSERT_GT(i, 0); END_WHILE;", // 38
    "END_TEST", // 39
    "TEST 'repeat fails'", // 40
    "  VAR i : INT := 0; END_VAR", // 41
    "  REPEAT", // 42
    "    i := i + 1;", // 43
    "    ASSERT_FALSE(i = 3);", // 44
    "  UNTIL i >= 5 END_REPEAT;", // 45
    "END_TEST", // 46
    "TEST 'repeat passes'", // 47
    "  VAR i : INT := 0; END_VAR", // 48
    "  REPEAT i := i + 1; ASSERT_LE(i, 5); UNTIL i >= 5 END_REPEAT;", // 49
    "END_TEST", // 50
    "TEST 'two levels fails'", // 51
    "  VAR i : INT; END_VAR", // 52
    "  FOR i := 1 TO 3 DO", // 53
    "    IF i = 2 THEN", // 54
    "      ASSERT_NEAR(INT_TO_REAL(Gain(i)), 5.0, 0.5);", // 55
    "    END_IF;", // 56
    "  END_FOR;", // 57
    "END_TEST", // 58
    "TEST 'two levels passes'", // 59
    "  VAR i : INT; END_VAR", // 60
    "  FOR i := 1 TO 3 DO IF i = 2 THEN ASSERT_GE(Gain(i), 4); END_IF; END_FOR;", // 61
    "END_TEST", // 62
    "TEST 'nested RETURN ends the test'", // 63
    "  IF TRUE THEN RETURN; END_IF;", // 64
    "  ASSERT_TRUE(FALSE);", // 65
    "END_TEST", // 66
  ].join("\n");

  it("runs every nested assertion, failing the test with its file and line", () => {
    const { stdout, exitCode } = ran(
      runTests(program, tests, "test_nested.st"),
    );
    expect(exitCode).toBe(1);
    const failing: Array<[string, number]> = [
      ["if fails", 3],
      ["case fails", 12],
      ["for fails", 22],
      ["while fails", 33],
      ["repeat fails", 44],
      ["two levels fails", 55],
    ];
    for (const [name, line] of failing) {
      expect(stdout).toContain(`[FAIL] ${name}`);
      expect(stdout).toContain(`at test_nested.st:${line}`);
    }
    for (const name of [
      "if passes",
      "case passes",
      "for passes",
      "while passes",
      "repeat passes",
      "two levels passes",
      "nested RETURN ends the test",
    ]) {
      expect(stdout).toContain(`[PASS] ${name}`);
    }
    expect(stdout).toContain("13 tests, 7 passed, 6 failed");
  });
});

describe.skipIf(!hasGpp)("a test without any task", () => {
  const program = `
FUNCTION Gain : INT
VAR_INPUT x : INT; END_VAR
Gain := x * 2;
END_FUNCTION
PROGRAM main
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
  END_RESOURCE
END_CONFIGURATION
`;
  it("builds and runs in a project with no task and no program instance", () => {
    const { stdout, exitCode } = ran(
      runTests(
        program,
        "TEST 'trivial'\n  ASSERT_TRUE(TRUE);\n  ASSERT_EQ(Gain(2), 4);\nEND_TEST\n",
        "test_notask.st",
      ),
    );
    expect(stdout).toContain("[PASS] trivial");
    expect(exitCode).toBe(0);
  });

  it("emits no reference to an empty task array and still builds a normal build", () => {
    const result = compile(program, { headerFileName: "generated.hpp" });
    expect(result.errors).toEqual([]);
    expect(result.cppCode).not.toContain("tasks_storage");
    expect(result.cppCode).toContain(
      'ResourceInstance("RES0", "PLC", nullptr, 0)',
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-tf-notask-"));
    try {
      fs.writeFileSync(path.join(dir, "generated.hpp"), result.headerCode);
      fs.writeFileSync(
        path.join(dir, "main.cpp"),
        [
          '#include "generated.hpp"',
          "int main() {",
          "    strucpp::Configuration_CONFIG0 config;",
          "    strucpp::ResourceInstance* res = config.get_resources();",
          "    return (config.get_resource_count() == 1 && res[0].task_count == 0 && res[0].tasks == nullptr) ? 0 : 1;",
          "}",
        ].join("\n"),
      );
      const units = [path.join(dir, "main.cpp")];
      for (const file of result.cppFiles) {
        fs.writeFileSync(path.join(dir, file.name), file.content);
        if (file.name.endsWith(".cpp")) units.push(path.join(dir, file.name));
      }
      const binary = path.join(dir, "plc");
      execFileSync(
        "g++",
        [
          `-std=${CXX_STD}`,
          "-w",
          `-I${RUNTIME_INCLUDE_PATH}`,
          `-I${dir}`,
          ...units,
          "-o",
          binary,
        ],
        { stdio: ["pipe", "pipe", "pipe"], env: cxxEnv },
      );
      expect(() => execFileSync(binary)).not.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasGpp)(
  "a PROGRAM with VAR_EXTERNAL declared in a test",
  () => {
    const program = `
TYPE Pair : STRUCT a : INT; b : INT; END_STRUCT; END_TYPE
VAR_GLOBAL
  top_counter : DINT := 7;
END_VAR
PROGRAM main
VAR_EXTERNAL
  test_global : DINT;
  limit_value : INT;
  pr : Pair;
  samples : ARRAY[1..3] OF INT;
  top_counter : DINT;
END_VAR
VAR_OUTPUT seen : DINT; sum : INT; END_VAR
seen := test_global;
test_global := test_global + 1;
IF limit_value > 0 THEN limit_value := limit_value - 1; END_IF;
sum := pr.a + pr.b + samples[1] + samples[3];
top_counter := top_counter + 1;
END_PROGRAM
CONFIGURATION Config0
  VAR_GLOBAL
    test_global : DINT;
    limit_value : INT := 3;
    pr : Pair := (a := 1, b := 2);
    samples : ARRAY[1..3] OF INT := [10, 20, 30];
  END_VAR
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM inst0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`;
    const tests = `
TEST 'external read'
  VAR m : main; END_VAR
  test_global := 41;
  m();
  ASSERT_EQ(m.seen, 41);
END_TEST
TEST 'external write'
  VAR m : main; END_VAR
  m();
  m();
  ASSERT_EQ(test_global, 2);
END_TEST
TEST 'two externals'
  VAR m : main; END_VAR
  m();
  ASSERT_EQ(test_global, 1);
  ASSERT_EQ(limit_value, 2);
  m();
  ASSERT_EQ(limit_value, 1);
END_TEST
TEST 'composite externals'
  VAR m : main; END_VAR
  m();
  ASSERT_EQ(m.sum, 43);
  pr.b := 5;
  samples[3] := 0;
  m();
  ASSERT_EQ(m.sum, 16);
END_TEST
TEST 'top-level global'
  VAR m : main; END_VAR
  ASSERT_EQ(top_counter, 7);
  m();
  ASSERT_EQ(top_counter, 8);
END_TEST
TEST 'globals start from their initial values'
  ASSERT_EQ(test_global, 0);
  ASSERT_EQ(limit_value, 3);
  ASSERT_EQ(pr.b, 2);
  ASSERT_EQ(samples[3], 30);
  ASSERT_EQ(top_counter, 7);
END_TEST
`;
    it("binds the instance to the canonical globals and resets them per test", () => {
      const { stdout, exitCode } = ran(
        runTests(program, tests, "test_external.st"),
      );
      expect(stdout).toContain("6 tests, 6 passed, 0 failed");
      expect(exitCode).toBe(0);
    });
  },
);

describe.skipIf(!hasGpp)("library function blocks declared in a test", () => {
  const program = `
PROGRAM main
END_PROGRAM
${CONFIG}`;
  const tests = `
TEST 'standard timer'
  VAR t : TON; END_VAR
  t(IN := TRUE, PT := T#100ms);
  ASSERT_FALSE(t.Q);
  ADVANCE_TIME(T#100ms);
  t(IN := TRUE, PT := T#100ms);
  ASSERT_TRUE(t.Q);
END_TEST
TEST 'standard counter'
  VAR c : CTU; END_VAR
  c(CU := TRUE, PV := 2);
  c(CU := FALSE, PV := 2);
  c(CU := TRUE, PV := 2);
  ASSERT_TRUE(c.Q);
  ASSERT_EQ(c.CV, 2);
END_TEST
TEST 'other library block'
  VAR h : HYST; END_VAR
  h(IN := 10.0, ON := 5.0, OFF := 1.0);
  ASSERT_TRUE(h.Q);
END_TEST
`;
  it("declares, calls and reads them when only the AST is passed", () => {
    const { stdout, exitCode } = ran(
      runTests(program, tests, "test_library_fb.st", { libraries: true }),
    );
    expect(stdout).toContain("3 tests, 3 passed, 0 failed");
    expect(exitCode).toBe(0);
  });

  it("declares, calls and reads them when the archives are passed", () => {
    const { stdout, exitCode } = ran(
      runTests(program, tests, "test_library_fb.st", {
        libraries: true,
        passLibraryArchives: true,
      }),
    );
    expect(stdout).toContain("3 tests, 3 passed, 0 failed");
    expect(exitCode).toBe(0);
  });

  it("refuses a type that is neither elementary, project nor library", () => {
    const errors = refused(
      runTests(
        program,
        "TEST 'bad'\n  VAR t : NoSuchBlock; END_VAR\n  t();\nEND_TEST\n",
        "test_bad_type.st",
        { libraries: true },
      ),
    );
    expect(errors).toEqual([
      expect.objectContaining({
        file: "test_bad_type.st",
        line: 2,
        message: expect.stringMatching(/Undefined type 'NoSuchBlock'/i),
      }),
    ]);
  });
});

describe.skipIf(!hasGpp)("VAR_IN_OUT write-back from a test", () => {
  const program = `
TYPE Box : STRUCT n : INT; END_STRUCT; END_TYPE
FUNCTION_BLOCK IoInc
VAR_IN_OUT x : INT; END_VAR
x := x + 1;
END_FUNCTION_BLOCK
FUNCTION_BLOCK IoSwap
VAR_IN_OUT a : INT; b : INT; END_VAR
VAR t : INT; END_VAR
t := a; a := b; b := t;
END_FUNCTION_BLOCK
FUNCTION_BLOCK IoFill
VAR_IN_OUT arr : ARRAY[0..2] OF INT; END_VAR
arr[0] := 1; arr[2] := 3;
END_FUNCTION_BLOCK
FUNCTION AddTo : INT
VAR_INPUT amount : INT; END_VAR
VAR_IN_OUT target : INT; END_VAR
target := target + amount;
AddTo := target;
END_FUNCTION
FUNCTION SwapFn : BOOL
VAR_IN_OUT a : INT; b : INT; END_VAR
VAR t : INT; END_VAR
t := a; a := b; b := t;
SwapFn := TRUE;
END_FUNCTION
PROGRAM main
END_PROGRAM
${CONFIG}`;
  const tests = `
TEST 'function block in-out'
  VAR v : INT := 5; p : IoInc; END_VAR
  p(x := v);
  ASSERT_EQ(v, 6);
  p(x := v);
  ASSERT_EQ(v, 7);
  ADVANCE_TIME(T#10ms);
  ASSERT_EQ(v, 7);
END_TEST
TEST 'several in-out pins'
  VAR a : INT := 1; b : INT := 2; s : IoSwap; END_VAR
  s(a := a, b := b);
  ASSERT_EQ(a, 2);
  ASSERT_EQ(b, 1);
END_TEST
TEST 'array in-out'
  VAR arr : ARRAY[0..2] OF INT; f : IoFill; END_VAR
  f(arr := arr);
  ASSERT_EQ(arr[0], 1);
  ASSERT_EQ(arr[2], 3);
END_TEST
TEST 'structure member in-out'
  VAR bx : Box; p : IoInc; END_VAR
  bx.n := 9;
  p(x := bx.n);
  ASSERT_EQ(bx.n, 10);
END_TEST
TEST 'function in-out'
  VAR v : INT := 5; r : INT; a : INT := 1; b : INT := 2; ok : BOOL; END_VAR
  r := AddTo(amount := 3, target := v);
  ASSERT_EQ(v, 8);
  ASSERT_EQ(r, 8);
  ok := SwapFn(a := a, b := b);
  ASSERT_EQ(a, 2);
  ASSERT_EQ(b, 1);
END_TEST
`;
  it("holds the block's value as soon as the call returns", () => {
    const { stdout, exitCode } = ran(runTests(program, tests, "test_inout.st"));
    expect(stdout).toContain("5 tests, 5 passed, 0 failed");
    expect(exitCode).toBe(0);
  });
});

describe.skipIf(!hasGpp)("call checks in a test body", () => {
  const program = `
FUNCTION Gain : INT
VAR_INPUT x : INT; END_VAR
Gain := x * 2;
END_FUNCTION
PROGRAM main
END_PROGRAM
${CONFIG}`;

  it("refuses an unknown argument name with the test file and line", () => {
    const errors = refused(
      runTests(
        program,
        "TEST 'r'\n  VAR v : INT; END_VAR\n  v := LIMIT(MIN := 0, IN := 50, MX := 10);\nEND_TEST\n",
        "test_args.st",
      ),
    );
    expect(errors).toContainEqual(
      expect.objectContaining({
        file: "test_args.st",
        line: 3,
        message: expect.stringContaining("'MIN'"),
      }),
    );
  });

  it("refuses an unknown argument name of a project function", () => {
    const errors = refused(
      runTests(
        program,
        "TEST 'r'\n  VAR v : INT; END_VAR\n  v := Gain(y := 2);\nEND_TEST\n",
        "test_args.st",
      ),
    );
    expect(errors).toContainEqual(
      expect.objectContaining({ file: "test_args.st", line: 3 }),
    );
  });

  it("refuses a missing required argument and a wrong type", () => {
    const missing = refused(
      runTests(
        program,
        "TEST 'r'\n  VAR v : INT; END_VAR\n  v := LIMIT(MN := 0, MX := 10);\nEND_TEST\n",
        "test_args.st",
      ),
    );
    expect(missing).toContainEqual(
      expect.objectContaining({ file: "test_args.st", line: 3 }),
    );
    const wrongType = refused(
      runTests(
        program,
        "TEST 'r'\n  VAR r : REAL; s : STRING; END_VAR\n  r := SQRT(IN := s);\nEND_TEST\n",
        "test_args.st",
      ),
    );
    expect(wrongType).toContainEqual(
      expect.objectContaining({ file: "test_args.st", line: 3 }),
    );
  });

  it("still runs calls with correct arguments", () => {
    const { stdout, exitCode } = ran(
      runTests(
        program,
        "TEST 'ok'\n  VAR v : INT; END_VAR\n  v := LIMIT(MN := 0, IN := 50, MX := 10);\n  ASSERT_EQ(v, 10);\n  ASSERT_EQ(Gain(x := 2), 4);\nEND_TEST\n",
        "test_args.st",
      ),
    );
    expect(stdout).toContain("[PASS] ok");
    expect(exitCode).toBe(0);
  });
});

describe.skipIf(!hasGpp)(
  "enumerated values from project blocks in a test",
  () => {
    const program = `
TYPE E_X : (eOne := 1, eTwo := 2); END_TYPE
FUNCTION_BLOCK FB_A
VAR_OUTPUT o : E_X; END_VAR
METHOD PUBLIC Get : E_X
Get := E_X.eTwo;
END_METHOD
o := E_X.eTwo;
END_FUNCTION_BLOCK
PROGRAM main
END_PROGRAM
${CONFIG}`;
    const tests = `
TEST 'method result'
  VAR a : FB_A; r : E_X; END_VAR
  r := a.Get();
  ASSERT_EQ(TO_INT(r), 2, 'eTwo');
END_TEST
TEST 'block output'
  VAR a : FB_A; r : E_X; END_VAR
  a();
  r := a.o;
  ASSERT_TRUE(r = E_X.eTwo);
END_TEST
`;
    it("stores them in variables of the same type and runs", () => {
      const { stdout, exitCode } = ran(
        runTests(program, tests, "test_enum.st"),
      );
      expect(stdout).toContain("2 tests, 2 passed, 0 failed");
      expect(exitCode).toBe(0);
    });
  },
);

describe.skipIf(!hasGpp)(
  "renamed OSCAT blocks next to the standard ones",
  () => {
    const program = `
PROGRAM main
END_PROGRAM
${CONFIG}`;
    const tests = `
TEST 'OSCAT_ROUND rounds to N digits'
  ASSERT_NEAR(OSCAT_ROUND(IN := 3.14159, N := 2), 3.14, 0.0001);
  ASSERT_NEAR(OSCAT_ROUND(IN := -2.71828, N := 3), -2.718, 0.0001);
END_TEST
TEST 'OSCAT_ATAN2 takes Y and X'
  ASSERT_NEAR(OSCAT_ATAN2(Y := 1.0, X := 2.0), 0.4636476, 0.0001);
  ASSERT_NEAR(OSCAT_ATAN2(Y := -1.0, X := -1.0), -2.3561945, 0.0001);
  ASSERT_NEAR(OSCAT_ATAN2(Y := 1.0, X := 0.0), 1.5707963, 0.0001);
END_TEST
TEST 'standard ROUND and ATAN2 are unchanged'
  ASSERT_NEAR(ROUND(IN := 2.7), 3.0, 0.0001);
  ASSERT_NEAR(ATAN2(1.0, 2.0), 0.4636476, 0.0001);
  ASSERT_NEAR(ATAN2(IN1 := -1.0, IN2 := -1.0), -2.3561945, 0.0001);
END_TEST
`;
    it("compiles and gives the right values", () => {
      const { stdout, exitCode } = ran(
        runTests(program, tests, "test_oscat_renames.st", { libraries: true }),
      );
      expect(stdout).toContain("3 tests, 3 passed, 0 failed");
      expect(exitCode).toBe(0);
    });

    it("refuses OSCAT's old ROUND pins on the standard ROUND", () => {
      const errors = refused(
        runTests(
          program,
          "TEST 'old'\n  VAR r : REAL; END_VAR\n  r := ROUND(IN := 3.14159, N := 2);\nEND_TEST\n",
          "test_oscat_old.st",
          { libraries: true },
        ),
      );
      expect(errors).toContainEqual(
        expect.objectContaining({
          file: "test_oscat_old.st",
          line: 3,
          message:
            "Named argument 'N' does not match any parameter of function 'ROUND'",
        }),
      );
    });
  },
);

describe.skipIf(!hasGpp)(
  "functions with VAR_OUTPUT parameters in a test build",
  () => {
    const program = `
TYPE Mode : (RED, GREEN); END_TYPE
TYPE Pt : STRUCT x : INT; y : INT; END_STRUCT; END_TYPE
FUNCTION FOut : INT
VAR_OUTPUT q : INT; END_VAR
q := 7;
FOut := 1;
END_FUNCTION
FUNCTION FInOut : INT
VAR_INPUT a : INT; END_VAR
VAR_OUTPUT q : INT; END_VAR
q := a + 1;
FInOut := 2;
END_FUNCTION
FUNCTION FMixed : INT
VAR_OUTPUT o1 : INT; END_VAR
VAR_INPUT a : INT; END_VAR
VAR_IN_OUT io : INT; END_VAR
VAR_OUTPUT o2 : BOOL; END_VAR
VAR_INPUT b : INT; END_VAR
o1 := a * 10 + b;
io := io + a;
o2 := io > 5;
FMixed := a + b;
END_FUNCTION
FUNCTION FillTag : INT
VAR_OUTPUT s : STRING[20]; END_VAR
s := 'abcdefghij';
FillTag := 1;
END_FUNCTION
FUNCTION SOut : STRING
VAR_INPUT a : INT; END_VAR
VAR_OUTPUT q : INT; END_VAR
q := a;
SOut := 'ret';
END_FUNCTION
FUNCTION EOut : Mode
VAR_OUTPUT q : INT; END_VAR
q := 3;
EOut := Mode#GREEN;
END_FUNCTION
FUNCTION POut : Pt
VAR_OUTPUT q : INT; END_VAR
POut.x := 1;
POut.y := 2;
q := 4;
END_FUNCTION
PROGRAM main
VAR
  a : STRING; b : STRING[5]; c : STRING[20];
  k : INT; k2 : INT; m1 : INT; io : INT := 1; ok : BOOL := TRUE; e : BOOL; n : INT;
END_VAR
n := FillTag(s => a);
n := FillTag(s => b);
n := FillTag(s => c);
n := FInOut(a := 4, q => k);
n := FMixed(a := 2, b := 3, io := io, o1 => m1, o2 => ok);
n := FInOut(EN := TRUE, a := 1, q => k2, ENO => e);
END_PROGRAM
${CONFIG}`;

    const tests = `
TEST 'int output'
  VAR k : INT; n : INT; END_VAR
  n := FOut(q => k);
  ASSERT_EQ(n, 1);
  ASSERT_EQ(k, 7);
  ASSERT_EQ(FOut(), 1);
END_TEST
TEST 'output and input'
  VAR k : INT; n : INT; END_VAR
  n := FInOut(a := 4, q => k);
  ASSERT_EQ(n, 2);
  ASSERT_EQ(k, 5);
END_TEST
TEST 'outputs, inputs and an in-out in mixed order'
  VAR o1 : INT; o2 : BOOL; io : INT := 4; n : INT; END_VAR
  n := FMixed(a := 2, b := 3, io := io, o1 => o1, o2 => o2);
  ASSERT_EQ(n, 5);
  ASSERT_EQ(o1, 23);
  ASSERT_EQ(io, 6);
  ASSERT_TRUE(o2);
END_TEST
TEST 'STRING[20] output into STRING, STRING[20] and STRING[5]'
  VAR a : STRING; b : STRING[5]; c : STRING[20]; n : INT; END_VAR
  n := FillTag(s => a);
  n := FillTag(s => b);
  n := FillTag(s => c);
  ASSERT_EQ(a, 'abcdefghij');
  ASSERT_EQ(b, 'abcde');
  ASSERT_EQ(c, 'abcdefghij');
END_TEST
TEST 'outputs written inside the program under test'
  VAR uut : main; END_VAR
  uut();
  ASSERT_EQ(uut.a, 'abcdefghij');
  ASSERT_EQ(uut.b, 'abcde');
  ASSERT_EQ(uut.c, 'abcdefghij');
  ASSERT_EQ(uut.k, 5);
  ASSERT_EQ(uut.m1, 23);
  ASSERT_EQ(uut.io, 3);
  ASSERT_FALSE(uut.ok);
  ASSERT_EQ(uut.k2, 2);
  ASSERT_TRUE(uut.e);
END_TEST
TEST 'STRING, enumerated and structure results'
  VAR s : STRING; m : Mode; p : Pt; q1 : INT; q2 : INT; q3 : INT; END_VAR
  s := SOut(a := 6, q => q1);
  ASSERT_EQ(s, 'ret');
  ASSERT_EQ(q1, 6);
  m := EOut(q => q2);
  ASSERT_TRUE(m = Mode#GREEN);
  ASSERT_EQ(q2, 3);
  p := POut(q => q3);
  ASSERT_EQ(p.y, 2);
  ASSERT_EQ(q3, 4);
END_TEST
`;

    it("forwards every argument through the dispatch wrapper and runs", () => {
      const { stdout, exitCode } = ran(
        runTests(program, tests, "test_outputs.st"),
      );
      expect(stdout).toContain("6 tests, 6 passed, 0 failed");
      expect(exitCode).toBe(0);
    });

    const mocks = `
TEST 'a mocked function returns the mock value and leaves its outputs unchanged'
  VAR k : INT := 11; o1 : INT := -1; o2 : BOOL; io : INT := 4; s5 : STRING[5] := 'xy'; s : STRING := 'z'; n : INT; END_VAR
  MOCK_FUNCTION FInOut RETURNS 42;
  n := FInOut(a := 4, q => k);
  ASSERT_EQ(n, 42);
  ASSERT_EQ(k, 11);
  MOCK_FUNCTION FMixed RETURNS 9;
  n := FMixed(a := 2, b := 3, io := io, o1 => o1, o2 => o2);
  ASSERT_EQ(n, 9);
  ASSERT_EQ(o1, -1);
  ASSERT_EQ(io, 4);
  ASSERT_FALSE(o2);
  MOCK_FUNCTION FillTag RETURNS 5;
  n := FillTag(s => s5);
  ASSERT_EQ(n, 5);
  ASSERT_EQ(s5, 'xy');
  n := FillTag(s => s);
  ASSERT_EQ(s, 'z');
  MOCK_FUNCTION SOut RETURNS 'mocked';
  s := SOut(a := 1, q => k);
  ASSERT_EQ(s, 'mocked');
  ASSERT_EQ(k, 11);
END_TEST
TEST 'a mocked function inside the program under test'
  VAR uut : main; END_VAR
  MOCK_FUNCTION FillTag RETURNS 0;
  MOCK_FUNCTION FInOut RETURNS 0;
  uut();
  ASSERT_EQ(uut.a, '');
  ASSERT_EQ(uut.b, '');
  ASSERT_EQ(uut.k, 0);
  ASSERT_EQ(uut.k2, 0);
  ASSERT_EQ(uut.m1, 23);
END_TEST
TEST 'the real function is restored after a mock'
  VAR k : INT; s5 : STRING[5]; n : INT; END_VAR
  n := FInOut(a := 1, q => k);
  ASSERT_EQ(n, 2);
  ASSERT_EQ(k, 2);
  n := FillTag(s => s5);
  ASSERT_EQ(s5, 'abcde');
END_TEST
`;

    it("mocks a function with outputs, leaving the outputs unchanged", () => {
      const { stdout, exitCode } = ran(
        runTests(program, mocks, "test_output_mocks.st"),
      );
      expect(stdout).toContain("3 tests, 3 passed, 0 failed");
      expect(exitCode).toBe(0);
    });

    it("forwards the outputs in the generated wrapper in signature order", () => {
      const result = compile(program, {
        headerFileName: "generated.hpp",
        fileName: "program.st",
        isTestBuild: true,
      });
      expect(result.errors).toEqual([]);
      expect(result.cppCode).toContain("return FOUT_dispatch(Q);");
      expect(result.cppCode).toContain(
        "return FMIXED_dispatch(O1, A, IO, O2, B);",
      );
    });
  },
);

describe.skipIf(!hasGpp)(
  "a library function with a VAR_OUTPUT in a test build",
  () => {
    const lib = compileStlib(
      [
        {
          fileName: "outs.st",
          source: `FUNCTION LOut : INT
VAR_INPUT a : INT; END_VAR
VAR_OUTPUT q : INT; s : STRING[20]; END_VAR
q := a * 3;
s := 'abcdefghij';
LOut := a;
END_FUNCTION`,
        },
      ],
      { name: "outlib", version: "1.0.0", namespace: "outlib" },
    );
    const program = `
PROGRAM main
VAR k : INT; t : STRING[5]; n : INT; END_VAR
n := LOut(a := 2, q => k, s => t);
END_PROGRAM
${CONFIG}`;
    const tests = `
TEST 'library function outputs from a test'
  VAR k : INT; s : STRING; s5 : STRING[5]; n : INT; END_VAR
  n := LOut(a := 3, q => k, s => s);
  ASSERT_EQ(n, 3);
  ASSERT_EQ(k, 9);
  ASSERT_EQ(s, 'abcdefghij');
  n := LOut(a := 1, q => k, s => s5);
  ASSERT_EQ(s5, 'abcde');
END_TEST
TEST 'library function outputs inside the program under test'
  VAR uut : main; END_VAR
  uut();
  ASSERT_EQ(uut.k, 6);
  ASSERT_EQ(uut.t, 'abcde');
END_TEST
`;

    it("builds and runs", () => {
      expect(lib.errors).toEqual([]);
      const archive = loadStlibFromString(
        JSON.stringify(lib.archive),
        "outlib",
      );
      const { stdout, exitCode } = ran(
        runTests(program, tests, "test_library_outputs.st", {
          archives: [archive],
          passLibraryArchives: true,
        }),
      );
      expect(stdout).toContain("2 tests, 2 passed, 0 failed");
      expect(exitCode).toBe(0);
    });
  },
);

describe.skipIf(!hasGpp)(
  "a mocked function block with outputs and an in-out",
  () => {
    const program = `
FUNCTION_BLOCK Acc
VAR_INPUT step : INT; END_VAR
VAR_IN_OUT total : INT; END_VAR
VAR_OUTPUT last : INT; label : STRING[5]; END_VAR
total := total + step;
last := step;
label := 'run';
END_FUNCTION_BLOCK
PROGRAM main
END_PROGRAM
${CONFIG}`;
    const tests = `
TEST 'a mocked block keeps its outputs and leaves the in-out unchanged'
  VAR acc : Acc; t : INT := 1; END_VAR
  acc(step := 2, total := t);
  ASSERT_EQ(t, 3);
  ASSERT_EQ(acc.last, 2);
  MOCK acc;
  acc(step := 5, total := t);
  ASSERT_EQ(t, 3);
  ASSERT_EQ(acc.last, 2);
  ASSERT_EQ(acc.label, 'run');
  MOCK_VERIFY_CALL_COUNT(acc, 1);
END_TEST
`;

    it("builds and runs", () => {
      const { stdout, exitCode } = ran(
        runTests(program, tests, "test_fb_mock_outputs.st"),
      );
      expect(stdout).toContain("1 test, 1 passed, 0 failed");
      expect(exitCode).toBe(0);
    });
  },
);

describe.skipIf(!hasGpp)(
  "a CONFIGURATION global function block instance invoked from a test",
  () => {
    const program = `
FUNCTION_BLOCK Counter
VAR_INPUT step : INT; END_VAR
VAR_OUTPUT total : INT; END_VAR
METHOD PUBLIC Clear
  total := 0;
END_METHOD
METHOD PUBLIC Doubled : INT
  Doubled := total * 2;
END_METHOD
total := total + step;
END_FUNCTION_BLOCK
PROGRAM main
VAR_EXTERNAL gtn : TON; gcnt : Counter; END_VAR
gtn(IN := TRUE, PT := T#1ms);
gcnt(step := 100);
END_PROGRAM
CONFIGURATION Config0
  VAR_GLOBAL
    gtn : TON;
    gcnt : Counter;
    gcnts : ARRAY[1..3] OF Counter;
    gtns : ARRAY[0..1] OF TON;
  END_VAR
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM inst0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`;
    const tests = `
TEST 'standard block, named arguments, state kept within the test'
  gtn(IN := TRUE, PT := T#1ms);
  ASSERT_FALSE(gtn.Q);
  ADVANCE_TIME(T#2ms);
  gtn(IN := TRUE, PT := T#1ms);
  ASSERT_TRUE(gtn.Q);
END_TEST
TEST 'state is reset before each test'
  ASSERT_FALSE(gtn.Q);
  ASSERT_EQ(gcnt.total, 0);
  ASSERT_EQ(gcnts[2].total, 0);
END_TEST
TEST 'project block, named and positional arguments, output capture'
  VAR k : INT; END_VAR
  gcnt(step := 2);
  gcnt(3);
  gcnt(step := 4, total => k);
  ASSERT_EQ(gcnt.total, 9);
  ASSERT_EQ(k, 9);
END_TEST
TEST 'array element calls'
  VAR i : INT := 3; END_VAR
  gcnts[1](step := 1);
  gcnts[2](5);
  gcnts[i](step := 7);
  gcnts[i](step := 1);
  ASSERT_EQ(gcnts[1].total, 1);
  ASSERT_EQ(gcnts[2].total, 5);
  ASSERT_EQ(gcnts[3].total, 8);
  gtns[1](IN := TRUE, PT := T#1ms);
  ADVANCE_TIME(T#2ms);
  gtns[1](IN := TRUE, PT := T#1ms);
  ASSERT_TRUE(gtns[1].Q);
  ASSERT_FALSE(gtns[0].Q);
END_TEST
TEST 'method calls'
  VAR d : INT; END_VAR
  gcnt(step := 5);
  d := gcnt.Doubled();
  ASSERT_EQ(d, 10);
  gcnt.Clear();
  ASSERT_EQ(gcnt.total, 0);
  gcnts[2](step := 4);
  ASSERT_EQ(gcnts[2].Doubled(), 8);
END_TEST
TEST 'program instance and test share the global'
  VAR m : main; END_VAR
  m();
  gcnt(step := 1);
  ASSERT_EQ(gcnt.total, 101);
END_TEST
`;
    const setupTests = `
SETUP
  gcnt(step := 10);
  gcnts[2](3);
END_SETUP
TEARDOWN
  gcnt(step := 1000);
  gcnt.Clear();
END_TEARDOWN
TEST 'setup calls are seen by the test'
  gcnt(step := 1);
  ASSERT_EQ(gcnt.total, 11);
  ASSERT_EQ(gcnts[2].total, 3);
END_TEST
TEST 'each test starts from the setup again'
  ASSERT_EQ(gcnt.total, 10);
  ASSERT_EQ(gcnts[2].total, 3);
END_TEST
`;

    it("builds and runs the calls from TEST bodies", () => {
      const { stdout, exitCode } = ran(
        runTests(program, tests, "test_global_fb.st", { libraries: true }),
      );
      expect(stdout).toContain("6 tests, 6 passed, 0 failed");
      expect(exitCode).toBe(0);
    });

    it("builds and runs the calls from SETUP and TEARDOWN", () => {
      const { stdout, exitCode } = ran(
        runTests(program, setupTests, "test_global_fb_setup.st", {
          libraries: true,
        }),
      );
      expect(stdout).toContain("2 tests, 2 passed, 0 failed");
      expect(exitCode).toBe(0);
    });
  },
);

describe.skipIf(!hasGpp)(
  "STRING in-out arguments of functions in a test build",
  () => {
    const program = `
FUNCTION Pop : STRING[10]
VAR_IN_OUT s : STRING[10]; END_VAR
Pop := LEFT(s, 1);
s := MID(s, LEN(s) - 1, 2);
END_FUNCTION
FUNCTION ReadLen : INT
VAR_IN_OUT s : STRING[10]; END_VAR
ReadLen := LEN(s);
END_FUNCTION
PROGRAM main
END_PROGRAM
${CONFIG}`;
    const tests = `
TEST 'assignment from a function that also writes its in-out'
VAR s : STRING := 'abc'; s5 : STRING[5] := 'abc'; END_VAR
s := Pop(s);
ASSERT_EQ(s, 'a');
s5 := Pop(s5);
ASSERT_EQ(s5, 'a');
END_TEST
TEST 'read-only in-out leaves a longer caller string alone'
VAR s : STRING := 'abcdefghijklmnop'; n : INT; END_VAR
n := ReadLen(s);
ASSERT_EQ(n, 16);
ASSERT_EQ(s, 'abcdefghijklmnop');
END_TEST
TEST 'a mocked function leaves the in-out unchanged'
VAR s : STRING := 'abcdefghijklmnop'; n : INT; END_VAR
MOCK_FUNCTION ReadLen RETURNS 7;
n := ReadLen(s);
ASSERT_EQ(n, 7);
ASSERT_EQ(s, 'abcdefghijklmnop');
END_TEST
`;

    it("binds the caller's variable through the dispatch wrapper and runs", () => {
      const { stdout, exitCode } = ran(
        runTests(program, tests, "test_string_inouts.st"),
      );
      expect(stdout).toContain("3 tests, 3 passed, 0 failed");
      expect(exitCode).toBe(0);
    });
  },
);
