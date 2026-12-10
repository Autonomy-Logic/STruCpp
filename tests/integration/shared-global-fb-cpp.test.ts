/**
 * Shared globals holding function block instances, through g++.
 *
 * A CONFIGURATION VAR_GLOBAL and a non-CONSTANT top-level VAR_GLOBAL are the same `GlobalVar<V>` (value + mutex). A
 * global holding a function block instance is defined after the block's class, and a call on it is one access: the
 * inputs, the body and the copy of the outputs run under the global's lock.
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

const ACC = `
FUNCTION_BLOCK acc
  VAR_INPUT n : DINT; END_VAR
  VAR_OUTPUT total : LINT; calls : LINT; END_VAR
  total := total + DINT_TO_LINT(n);
  calls := calls + 1;
END_FUNCTION_BLOCK
`;

const TASK = `
  RESOURCE res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM inst0 WITH task0 : main;
  END_RESOURCE
`;

/** The same program with `g_acc` in a CONFIGURATION or in a top-level VAR_GLOBAL. */
function accProgram(
  where: "configuration" | "top-level",
  body: string,
): string {
  const main = `
PROGRAM main
  VAR_EXTERNAL g_acc : acc; END_VAR
  VAR seen : LINT; END_VAR
${body}
END_PROGRAM
`;
  return where === "configuration"
    ? `${ACC}${main}
CONFIGURATION config0
  VAR_GLOBAL g_acc : acc; END_VAR
${TASK}
END_CONFIGURATION
`
    : `${ACC}
VAR_GLOBAL g_acc : acc; END_VAR
${main}
CONFIGURATION config0
${TASK}
END_CONFIGURATION
`;
}

function compileOk(source: string): { header: string; cpp: string } {
  const result = compile(source);
  expect(result.errors.map((e) => e.message)).toEqual([]);
  expect(result.success).toBe(true);
  return { header: result.headerCode, cpp: result.cppCode };
}

describe("shared global function block instances: generated code", () => {
  for (const where of ["configuration", "top-level"] as const) {
    it(`defines a ${where} global FB instance as a GlobalVar after its class`, () => {
      const { header } = compileOk(accProgram(where, "g_acc(n := 1);"));
      const classLine = header.indexOf("class ACC {");
      const globalLine = header.indexOf("inline GlobalVar<ACC> G_ACC{};");
      expect(classLine).toBeGreaterThanOrEqual(0);
      expect(globalLine).toBeGreaterThan(classLine);
    });

    it(`calls a ${where} global FB instance inside one lock`, () => {
      const { cpp } = compileOk(
        accProgram(where, "g_acc(n := 1, total => seen);"),
      );
      const lock = cpp.indexOf("->with_lock([&](auto* __glk) {");
      const close = cpp.indexOf("});", lock);
      const locked = cpp.slice(lock, close);
      expect(lock).toBeGreaterThan(0);
      expect(locked).toContain("auto& __gfb = (*__glk);");
      expect(locked).toMatch(/__gfb\.N = __gfb_\d+;/);
      expect(locked).toContain("__gfb();");
      expect(locked).toMatch(/__gfb_\d+ = __gfb\.TOTAL;/);
      expect(cpp.slice(close)).toMatch(/SEEN = __gfb_\d+;/);
    });
  }

  it("evaluates the arguments before the lock and writes an output global after it", () => {
    const { cpp } = compileOk(`${ACC}
PROGRAM main
  VAR_EXTERNAL g_acc : acc; g_in : DINT; g_out : LINT; END_VAR
  g_acc(n := g_in, total => g_out);
END_PROGRAM
CONFIGURATION config0
  VAR_GLOBAL g_acc : acc; g_in : DINT; g_out : LINT; END_VAR
${TASK}
END_CONFIGURATION
`);
    const lock = cpp.indexOf("G_ACC->with_lock(");
    expect(cpp.indexOf("G_IN->read()")).toBeLessThan(lock);
    expect(cpp.indexOf("G_OUT->write(")).toBeGreaterThan(lock);
  });

  it("locks an element of a global array of FB instances for its call", () => {
    const { cpp } = compileOk(`${ACC}
PROGRAM main
  VAR_EXTERNAL g_arr : ARRAY[1..3] OF acc; END_VAR
  g_arr[2](n := 5);
END_PROGRAM
CONFIGURATION config0
  VAR_GLOBAL g_arr : ARRAY[1..3] OF acc; END_VAR
${TASK}
END_CONFIGURATION
`);
    expect(cpp).toContain("G_ARR->with_lock([&](auto* __glk) {");
    expect(cpp).toContain("auto& __gfb = (*__glk).at(2);");
  });

  it("runs a method of a shared global instance under its lock", () => {
    const { cpp } = compileOk(`
FUNCTION_BLOCK counter
  VAR count : DINT; END_VAR
  METHOD PUBLIC Bump : DINT
    count := count + 1;
    Bump := count;
  END_METHOD
END_FUNCTION_BLOCK
VAR_GLOBAL g_c : counter; END_VAR
PROGRAM main
  VAR x : DINT; END_VAR
  x := g_c.Bump();
END_PROGRAM
CONFIGURATION config0
${TASK}
END_CONFIGURATION
`);
    expect(cpp).toContain(
      "(&strucpp::G_C)->with_lock([&](auto* __glk){ return (*__glk).BUMP(); })",
    );
  });

  it("reaches a configuration global through a FUNCTION's VAR_EXTERNAL under its lock", () => {
    const { cpp } = compileOk(`
FUNCTION bump : DINT
  VAR_EXTERNAL g_n : DINT; END_VAR
  g_n := g_n + 1;
  bump := g_n;
END_FUNCTION
PROGRAM main
  VAR x : DINT; END_VAR
  x := bump();
END_PROGRAM
CONFIGURATION config0
  VAR_GLOBAL g_n : DINT; END_VAR
${TASK}
END_CONFIGURATION
`);
    expect(cpp).toContain(
      "(&strucpp::G_N)->write((&strucpp::G_N)->read() + 1);",
    );
  });

  it("keeps a CONSTANT top-level global plain", () => {
    const { header } = compileOk(`
VAR_GLOBAL CONSTANT k : DINT := 4; END_VAR
PROGRAM main
  VAR x : DINT; END_VAR
  x := k;
END_PROGRAM
CONFIGURATION config0
${TASK}
END_CONFIGURATION
`);
    expect(header).toContain("const inline IEC_DINT K = 4;");
    expect(header).not.toContain("GlobalVar<IEC_DINT> K");
  });

  it("keeps top-level globals plain in a library build", () => {
    const result = compile(
      `VAR_GLOBAL g : DINT; END_VAR
FUNCTION f : DINT
  f := g;
END_FUNCTION`,
      { plainTopLevelGlobals: true },
    );
    expect(result.success).toBe(true);
    expect(result.headerCode).toContain("inline IEC_DINT G{};");
    expect(result.headerCode).not.toContain("GlobalVar<IEC_DINT> G");
  });
});

describeIfGpp("shared global function block instances: g++", () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-shared-fb-"));
  });

  afterAll(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  /** Compile the unit with a main of its own and run it; `threaded` defines STRUCPP_THREADED. */
  function build(
    name: string,
    source: string,
    mainCode: string,
    threaded: boolean,
  ): string {
    const result = compile(source);
    expect(result.errors.map((e) => e.message)).toEqual([]);
    const dir = path.join(tempDir, `${name}-${threaded ? "mt" : "st"}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "generated.hpp"), result.headerCode);
    fs.writeFileSync(path.join(dir, "unit.cpp"), result.cppCode);
    fs.writeFileSync(path.join(dir, "main.cpp"), mainCode);
    const bin = path.join(dir, "run");
    execSync(
      `g++ -std=${CXX_STD} -O2 ${threaded ? "-DSTRUCPP_THREADED -pthread" : ""} -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" "${path.join(dir, "unit.cpp")}" "${path.join(dir, "main.cpp")}" -o "${bin}" 2>&1`,
      { encoding: "utf-8", env: cxxEnv },
    );
    return execSync(`"${bin}"`, { encoding: "utf-8", timeout: 60000 }).trim();
  }

  const CALLS = 200000;

  /**
   * Two workers run their own program instance, each calling the one shared instance CALLS times: in two threads
   * with STRUCPP_THREADED, one after the other without it (a single-task build has no lock).
   */
  const contendedMain = (ctorArg: string, threaded: boolean): string => `
#include "generated.hpp"
#include <iostream>
#include <thread>

int main() {
    using namespace strucpp;
    auto worker = [] {
        Program_MAIN p${ctorArg};
        for (int i = 0; i < ${CALLS}; ++i) p.run();
    };
${
  threaded
    ? `    std::thread a(worker);
    std::thread b(worker);
    a.join();
    b.join();`
    : `    worker();
    worker();`
}
    std::cout << G_ACC.value.TOTAL.get() << " " << G_ACC.value.CALLS.get() << std::endl;
    return 0;
}
`;

  for (const where of ["configuration", "top-level"] as const) {
    const ctorArg = where === "configuration" ? "(&G_ACC)" : "";
    for (const threaded of [false, true]) {
      it(`builds and runs a ${where} global FB call ${threaded ? "with" : "without"} STRUCPP_THREADED`, () => {
        const output = build(
          `call-${where}`,
          accProgram(where, "g_acc(n := 2, total => seen);"),
          contendedMain(ctorArg, threaded),
          threaded,
        );
        expect(output).toBe(`${4 * CALLS} ${2 * CALLS}`);
      });
    }
  }

  it("locks shared globals with a priority-inheritance mutex on POSIX platforms", () => {
    const output = build(
      "prio-inherit",
      accProgram("configuration", "g_acc(n := 1);"),
      `#include "generated.hpp"
#include <iostream>
int main() {
    strucpp::GlobalMutex m;
    std::cout << m.inherits_priority() << std::endl;
    return 0;
}
`,
      true,
    );
    expect(output).toBe(process.platform === "win32" ? "0" : "1");
  });

  it("copies a VAR_IN_OUT back after a locked call and binds a located top-level global to the I/O image", () => {
    const output = build(
      "inout-located",
      `
FUNCTION_BLOCK bump
  VAR_IN_OUT x : DINT; END_VAR
  x := x + 1;
END_FUNCTION_BLOCK
VAR_GLOBAL g_b : bump; g_out AT %QX0.1 : BOOL; END_VAR
PROGRAM main
  VAR v : DINT; END_VAR
  g_b(x := v);
  g_out := v > 1;
END_PROGRAM
CONFIGURATION config0
${TASK}
END_CONFIGURATION
`,
      `#include "generated.hpp"
#include <iostream>
int main() {
    using namespace strucpp;
    Configuration_CONFIG0 cfg;
    Program_MAIN p;
    for (int i = 0; i < 3; ++i) p.run();
    std::cout << p.V.get() << " " << G_B.value.X.get() << " " << G_OUT.value.get() << " "
              << (locatedVars[0].pointer == G_OUT.value.raw_ptr()) << " "
              << locatedGlobalsCount << " " << (locatedGlobals[0] == G_OUT.value.raw_ptr()) << std::endl;
    return 0;
}
`,
      true,
    );
    expect(output).toBe("3 3 1 1 1 1");
  });

  it("builds a global FB instance that is only declared, or only accessed through members", () => {
    for (const body of ["", "g_acc.n := 5;\n  seen := g_acc.total;"]) {
      const output = build(
        `members-${body.length}`,
        accProgram("configuration", body),
        `#include "generated.hpp"
#include <iostream>
int main() {
    strucpp::Program_MAIN p(&strucpp::G_ACC);
    p.run();
    std::cout << strucpp::G_ACC.value.N.get() << std::endl;
    return 0;
}
`,
        true,
      );
      expect(output).toBe(body === "" ? "0" : "5");
    }
  });
});
