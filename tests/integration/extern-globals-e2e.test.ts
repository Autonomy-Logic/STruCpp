// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * Shared globals across units: POU units declare, the host unit defines; a configuration object built later in the
 * host unit reads their initial values.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execSync } from "child_process";
import { compile } from "../../src/index.js";
import { hasGpp, RUNTIME_INCLUDE_PATH, cxxEnv } from "./test-helpers.js";

const SOURCE = `
TYPE Rec : STRUCT A : INT := 3; B : INT; END_STRUCT END_TYPE
FUNCTION_BLOCK Counter
VAR_EXTERNAL Start : INT; END_VAR
VAR_OUTPUT n : INT; END_VAR
n := n + Start;
END_FUNCTION_BLOCK
PROGRAM Main
VAR_EXTERNAL Start : INT; Shared : Rec; Inst : Counter; Txt : STRING; Arr : ARRAY[0..3] OF INT; END_VAR
VAR total : INT; END_VAR
Inst();
total := Start + Shared.A + Arr[2] + LEN(Txt);
Start := Start + 1;
END_PROGRAM
CONFIGURATION Config0
VAR_GLOBAL Start : INT := 4; Shared : Rec; Inst : Counter; Txt : STRING := 'hi'; Arr : ARRAY[0..3] OF INT := [1,2,30,4]; END_VAR
RESOURCE Res0 ON PLC
  TASK t(INTERVAL := T#20ms, PRIORITY := 1);
  PROGRAM instance0 WITH t : Main;
END_RESOURCE
END_CONFIGURATION
`;

const HOST = `
#include "generated.hpp"
#include <cstdio>
using namespace strucpp;
struct Early { int start; Early() : start(static_cast<int>(START.read())) {} };
static Early early;
static Configuration_CONFIG0 config;
int main() {
  config.INSTANCE0.run();
  config.INSTANCE0.run();
  std::printf("%d %d %d %d\\n", early.start, static_cast<int>(config.INSTANCE0.TOTAL),
              static_cast<int>(START.read()), static_cast<int>(INST.with_lock([](auto* fb) { return fb->N; })));
  return 0;
}
`;

describe.skipIf(!hasGpp)("shared globals across separate units", () => {
  let dir = "";
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-extern-globals-"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("declares them in POU units, defines them once, and links and runs", () => {
    const result = compile(SOURCE, { headerFileName: "generated.hpp" });
    expect(result.errors).toEqual([]);
    const pouUnits = result.cppFiles.filter((f) => f.name.startsWith("pou_"));
    expect(pouUnits.length).toBe(2);
    for (const unit of pouUnits) {
      expect(unit.content).toMatch(
        /#define STRUCPP_EXTERN_GLOBALS\n#include "generated\.hpp"/,
      );
    }
    const configuration = result.cppFiles.find(
      (f) => f.name === "configuration.cpp",
    );
    expect(configuration?.content).not.toContain("STRUCPP_EXTERN_GLOBALS");
    expect(result.headerCode).toContain("extern GlobalVar<IEC_INT> START;");
    expect(result.headerCode).toContain("inline GlobalVar<IEC_INT> START{4};");

    fs.writeFileSync(path.join(dir, "generated.hpp"), result.headerCode);
    fs.writeFileSync(path.join(dir, "host.cpp"), HOST);
    const sources = ["host.cpp"];
    for (const file of result.cppFiles) {
      fs.writeFileSync(path.join(dir, file.name), file.content);
      sources.push(file.name);
    }
    const objects = sources.map((name) => {
      const object = name.replace(/\.cpp$/, ".o");
      execSync(
        `g++ -std=gnu++17 -I"${RUNTIME_INCLUDE_PATH}" -I. -c ${name} -o ${object}`,
        { cwd: dir, env: cxxEnv, stdio: "pipe" },
      );
      return object;
    });
    const symbols = (object: string): string =>
      execSync(`nm ${object}`, { cwd: dir, encoding: "utf8" });
    expect(symbols("pou_COUNTER.o")).toMatch(/ U .*START/);
    expect(symbols("host.o")).not.toMatch(/ U .*START/);
    execSync(`g++ ${objects.join(" ")} -o run`, {
      cwd: dir,
      env: cxxEnv,
      stdio: "pipe",
    });
    const out = execSync("./run", { cwd: dir, encoding: "utf8" });
    // early: Start at construction; total: second run 5+3+30+2; Start after two runs; Inst.n = 4+5.
    expect(out.trim()).toBe("4 40 6 9");
  }, 120000);

  it("reaches a STRING[n] global from a program and a function block", () => {
    const source = `
FUNCTION_BLOCK Reader
VAR_EXTERNAL Name : STRING[20]; END_VAR
VAR_OUTPUT n : INT; END_VAR
n := LEN(Name);
END_FUNCTION_BLOCK
PROGRAM Main
VAR_EXTERNAL Name : STRING[20]; Text : STRING; END_VAR
VAR r : Reader; total : INT; END_VAR
Name := CONCAT(Name, 'd');
Text := Name;
Name := Text;
r();
total := r.n + LEN(Text);
END_PROGRAM
CONFIGURATION Config0
VAR_GLOBAL Name : STRING[20] := 'abc'; Text : STRING; END_VAR
RESOURCE Res0 ON PLC
  TASK t(INTERVAL := T#20ms, PRIORITY := 1);
  PROGRAM instance0 WITH t : Main;
END_RESOURCE
END_CONFIGURATION
`;
    const host = `
#include "generated.hpp"
#include <cstdio>
using namespace strucpp;
static Configuration_CONFIG0 config;
int main() {
  config.INSTANCE0.run();
  std::printf("%d\\n", static_cast<int>(config.INSTANCE0.TOTAL));
  return 0;
}
`;
    const result = compile(source, { headerFileName: "generated.hpp" });
    expect(result.errors).toEqual([]);
    expect(result.headerCode).toContain(
      "explicit Program_MAIN(GlobalVar<IECStringVar<20>>* NAME_ref, GlobalVar<IEC_STRING>* TEXT_ref);",
    );
    const sub = fs.mkdtempSync(path.join(dir, "string-"));
    fs.writeFileSync(path.join(sub, "generated.hpp"), result.headerCode);
    fs.writeFileSync(path.join(sub, "host.cpp"), host);
    const sources = ["host.cpp"];
    for (const file of result.cppFiles) {
      fs.writeFileSync(path.join(sub, file.name), file.content);
      sources.push(file.name);
    }
    execSync(
      `g++ -std=gnu++17 -I"${RUNTIME_INCLUDE_PATH}" -I. ${sources.join(" ")} -o run`,
      { cwd: sub, env: cxxEnv, stdio: "pipe" },
    );
    // 'abcd' read by the block (4) and copied into Text (4).
    expect(execSync("./run", { cwd: sub, encoding: "utf8" }).trim()).toBe("8");
  }, 120000);
});
