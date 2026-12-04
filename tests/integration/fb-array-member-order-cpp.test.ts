/**
 * A function block holding an array of another function block, declared before that block in the source.
 *
 * The block classes are emitted in dependency order, so the element block's class comes first whether the member is
 * an inline array, a multi-dimensional array or a named array type.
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

const CNT = `
FUNCTION_BLOCK cnt
  VAR_INPUT step : DINT; END_VAR
  VAR_OUTPUT value : DINT; END_VAR
  value := value + step;
END_FUNCTION_BLOCK
`;

const PROGRAM = `
PROGRAM main
  VAR c : cell; END_VAR
  c();
END_PROGRAM

CONFIGURATION config0
  RESOURCE res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM inst0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`;

/** `cell` holds `member`, declared before `cnt`; `types` adds TYPE declarations. */
function outerFirst(member: string, body: string, types = ""): string {
  return `${types}
FUNCTION_BLOCK cell
  VAR ${member} END_VAR
  VAR_OUTPUT total : DINT; END_VAR
${body}
END_FUNCTION_BLOCK
${CNT}${PROGRAM}`;
}

const CASES: Array<{ name: string; source: string }> = [
  {
    name: "an inline array",
    source: outerFirst(
      "c : ARRAY[1..3] OF cnt;",
      "c[2](step := 2);\n  total := c[2].value;",
    ),
  },
  {
    name: "a two-dimensional inline array",
    source: outerFirst(
      "g : ARRAY[1..2, 1..3] OF cnt;",
      "g[2, 3](step := 3);\n  total := g[2, 3].value;",
    ),
  },
  {
    name: "a named array type",
    source: outerFirst(
      "r : cntRow;",
      "r[1](step := 4);\n  total := r[1].value;",
      "TYPE cntRow : ARRAY[1..3] OF cnt; END_TYPE",
    ),
  },
];

function compileOk(source: string): { header: string; cpp: string } {
  const result = compile(source);
  expect(result.errors.map((e) => e.message)).toEqual([]);
  expect(result.success).toBe(true);
  return { header: result.headerCode, cpp: result.cppCode };
}

describe("a function block holding an array of another function block: generated code", () => {
  for (const { name, source } of CASES) {
    it(`emits the element block's class before the holder for ${name}`, () => {
      const { header } = compileOk(source);
      const element = header.indexOf("class CNT ");
      const holder = header.indexOf("class CELL ");
      expect({
        element: element >= 0,
        holder: holder >= 0,
        elementFirst: element < holder,
      }).toEqual({
        element: true,
        holder: true,
        elementFirst: true,
      });
    });
  }
});

describeIfGpp(
  "a function block holding an array of another function block: g++",
  () => {
    let tempDir: string;

    beforeAll(() => {
      tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "strucpp-fb-array-order-"),
      );
    });

    afterAll(() => {
      if (tempDir && fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    CASES.forEach(({ name, source }, index) => {
      it(`compiles ${name} declared before its element block`, () => {
        const { header, cpp } = compileOk(source);
        const dir = path.join(tempDir, `case-${index}`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "generated.hpp"), header);
        fs.writeFileSync(path.join(dir, "unit.cpp"), cpp);
        expect(() =>
          execSync(
            `g++ -std=${CXX_STD} -fsyntax-only -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" "${path.join(dir, "unit.cpp")}" 2>&1`,
            { encoding: "utf-8", env: cxxEnv },
          ),
        ).not.toThrow();
      });
    });
  },
);
