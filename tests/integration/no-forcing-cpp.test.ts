/**
 * `STRUCPP_NO_FORCING`: a build that never forces variables reads and writes them without the forced flag, and every
 * variable type keeps its layout; without the macro, forcing behaves as before.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import {
  hasGpp,
  CXX_STD,
  cxxEnv,
  RUNTIME_INCLUDE_PATH,
} from "./test-helpers.js";

const describeIfGpp = hasGpp ? describe : describe.skip;

const PROBE_CPP = `#include "iec_var.hpp"
#include "iec_string.hpp"
#include "iec_wstring.hpp"
#include "iec_char.hpp"
#include <cstdio>
using namespace strucpp;

int main() {
  IECVar<INT_t> i;
  i.set(1);
  i.force(5);
  i.set(2);
  IECStringVar<10> s;
  s = "ab";
  s.force("forced");
  IECWStringVar<10> w;
  w.force(u"x");
  std::printf("%d %d %s %d %d\\n", static_cast<int>(i.get()), static_cast<int>(*i.read_ptr()), s.c_str(),
              static_cast<int>(s.length()), static_cast<int>(w.length()));
  std::printf("%d %d\\n", static_cast<int>(sizeof(IECVar<INT_t>)), static_cast<int>(sizeof(IECStringVar<10>)));
  return 0;
}
`;

describeIfGpp("STRUCPP_NO_FORCING", () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-no-forcing-"));
    fs.writeFileSync(path.join(dir, "probe.cpp"), PROBE_CPP);
  });

  afterAll(() => {
    if (dir && fs.existsSync(dir))
      fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (defines: string): string[] => {
    const exe = path.join(dir, `probe${defines ? "-nf" : ""}`);
    execSync(
      `g++ -std=${CXX_STD} ${defines} -I"${RUNTIME_INCLUDE_PATH}" "${path.join(dir, "probe.cpp")}" -o "${exe}" 2>&1`,
      { encoding: "utf-8", env: cxxEnv },
    );
    return execSync(`"${exe}"`, { encoding: "utf-8" }).trim().split("\n");
  };

  it("reads the forced value, and ignores writes while forced, by default", () => {
    expect(run("")[0]).toBe("5 5 forced 6 1");
  });

  it("reads and writes the variable's own value with STRUCPP_NO_FORCING, with the same layout", () => {
    const forcing = run("");
    const plain = run("-DSTRUCPP_NO_FORCING");
    expect(plain[0]).toBe("2 2 ab 2 0");
    expect(plain[1]).toBe(forcing[1]);
  });
});
