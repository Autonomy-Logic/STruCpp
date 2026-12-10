/**
 * A shared global's lock is never held while another global's lock is taken by an access: subscript indices that
 * read shared globals are evaluated before the lock.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { compile } from "../../src/index.js";
import {
  hasGpp,
  RUNTIME_INCLUDE_PATH,
  cxxEnv,
  CXX_STD,
} from "./test-helpers.js";

const describeIfGpp = hasGpp ? describe : describe.skip;

const TASKS = `
  RESOURCE res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    TASK task1(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM inst0 WITH task0 : prog_a;
    PROGRAM inst1 WITH task1 : prog_b;
  END_RESOURCE
`;

const ACC = `
FUNCTION_BLOCK acc
  VAR_INPUT n : DINT; END_VAR
  VAR_OUTPUT total : DINT; END_VAR
  METHOD PUBLIC Get : DINT
    Get := total;
  END_METHOD
  total := total + n;
END_FUNCTION_BLOCK
`;

/** Two programs whose bodies are `a` and `b`, over `ga`/`gb` declared top-level or in the CONFIGURATION. */
function program(
  where: "configuration" | "top-level",
  a: string,
  b: string,
  globals = "ga : ARRAY[0..3] OF INT; gb : ARRAY[0..3] OF INT;",
  prelude = "",
): string {
  const externals =
    where === "configuration" ? `VAR_EXTERNAL ${globals} END_VAR` : "";
  const pou = (name: string, body: string): string => `
PROGRAM ${name}
  ${externals}
  VAR x : INT; y : INT; END_VAR
${body}
END_PROGRAM
`;
  const pous = `${prelude}${pou("prog_a", a)}${pou("prog_b", b)}`;
  return where === "configuration"
    ? `${pous}
CONFIGURATION config0
  VAR_GLOBAL ${globals} END_VAR
${TASKS}
END_CONFIGURATION
`
    : `VAR_GLOBAL ${globals} END_VAR
${pous}
CONFIGURATION config0
${TASKS}
END_CONFIGURATION
`;
}

function compileOk(source: string): string {
  const result = compile(source);
  expect(result.errors.map((e) => e.message)).toEqual([]);
  return result.cppCode;
}

/** Every `with_lock(...)` call in `cpp` whose lambda takes another global's lock. */
function nestedLocks(cpp: string): string[] {
  const nested: string[] = [];
  let at = cpp.indexOf("with_lock(");
  while (at >= 0) {
    const open = at + "with_lock".length;
    let depth = 0;
    let end = open;
    for (; end < cpp.length; end++) {
      if (cpp[end] === "(") depth++;
      else if (cpp[end] === ")" && --depth === 0) break;
    }
    const lambda = cpp.slice(open + 1, end);
    if (/with_lock\(|->read\(\)|\.read\(\)/.test(lambda)) {
      nested.push(cpp.slice(at, end + 1));
    }
    at = cpp.indexOf("with_lock(", at + 1);
  }
  return nested;
}

describe("shared globals: no lock taken inside another", () => {
  for (const where of ["configuration", "top-level"] as const) {
    it(`reads an element of one ${where} array indexed by another`, () => {
      const cpp = compileOk(
        program(where, "x := ga[gb[0]];", "y := gb[ga[0]];"),
      );
      expect(cpp).toContain("with_lock");
      expect(nestedLocks(cpp)).toEqual([]);
    });

    it(`writes an element of one ${where} array indexed by another`, () => {
      const cpp = compileOk(
        program(where, "ga[gb[0]] := 1;", "gb[ga[0]] := 2;"),
      );
      expect(cpp).toContain("with_lock");
      expect(nestedLocks(cpp)).toEqual([]);
    });

    it(`writes a bit of an element of a ${where} array indexed by a scalar global`, () => {
      const cpp = compileOk(
        program(
          where,
          "ga[gi].3 := TRUE;",
          "gi := ga[1];",
          "ga : ARRAY[0..3] OF INT; gi : INT;",
        ),
      );
      expect(nestedLocks(cpp)).toEqual([]);
    });

    it(`calls a ${where} FB array element indexed by another global`, () => {
      const cpp = compileOk(
        program(
          where,
          "fbs[gb[0]](n := 1);",
          "x := DINT_TO_INT(fbs[gb[1]].Get());",
          "fbs : ARRAY[0..3] OF acc; gb : ARRAY[0..3] OF INT;",
          ACC,
        ),
      );
      expect(cpp).toContain("with_lock");
      expect(nestedLocks(cpp)).toEqual([]);
    });
  }

  it("keeps a plain index inside the lock", () => {
    const cpp = compileOk(program("top-level", "x := ga[2];", "y := ga[x];"));
    expect(cpp).toContain(
      "(&strucpp::GA)->with_lock([&](auto* __glk){ return (*__glk).at(2); })",
    );
    expect(cpp).toContain(
      "(&strucpp::GA)->with_lock([&](auto* __glk){ return (*__glk).at(X); })",
    );
  });
});

describeIfGpp("shared globals: no lock taken inside another, g++", () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-nested-locks-"));
  });

  afterAll(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("runs the two opposite cross-indexed reads in two threads without deadlocking", () => {
    const result = compile(
      program(
        "top-level",
        "x := ga[gb[0]]; gb[0] := 0;",
        "y := gb[ga[0]]; ga[0] := 0;",
      ),
    );
    expect(result.errors.map((e) => e.message)).toEqual([]);
    fs.writeFileSync(path.join(tempDir, "generated.hpp"), result.headerCode);
    fs.writeFileSync(path.join(tempDir, "unit.cpp"), result.cppCode);
    fs.writeFileSync(
      path.join(tempDir, "main.cpp"),
      `#include "generated.hpp"
#include <iostream>
#include <thread>
int main() {
    using namespace strucpp;
    std::thread a([] { Program_PROG_A p; for (int i = 0; i < 200000; ++i) p.run(); });
    std::thread b([] { Program_PROG_B p; for (int i = 0; i < 200000; ++i) p.run(); });
    a.join();
    b.join();
    std::cout << "done" << std::endl;
    return 0;
}
`,
    );
    const bin = path.join(tempDir, "run");
    execSync(
      `g++ -std=${CXX_STD} -O2 -DSTRUCPP_THREADED -pthread -I"${RUNTIME_INCLUDE_PATH}" -I"${tempDir}" "${path.join(tempDir, "unit.cpp")}" "${path.join(tempDir, "main.cpp")}" -o "${bin}" 2>&1`,
      { encoding: "utf-8", env: cxxEnv },
    );
    expect(
      execSync(`"${bin}"`, { encoding: "utf-8", timeout: 20000 }).trim(),
    ).toBe("done");
  });
});
