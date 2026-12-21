/**
 * Conversions between the date and time types, built and run with g++: every
 * pair of TIME, TOD, DT and DATE at midnight, at the end of a day, on a leap
 * day and before 1970, the long type spellings, the generic TO_* form and
 * CONCAT_DATE_TOD.
 */

import { describe, it, expect } from "vitest";
import { hasGpp, runE2ETestPipeline } from "./test-helpers.js";

type Kind = "time" | "tod" | "dt" | "date";

const NS_PER_DAY = 86_400n * 1_000_000_000n;
const NS_PER_MS = 1_000_000n;

/** Days from 1970-01-01 to a calendar date. */
function days(y: number, m: number, d: number): bigint {
  return BigInt(Date.UTC(y, m - 1, d) / 86_400_000);
}

function dtNs(y: number, mo: number, d: number, h: number, mi: number, s: number, ms = 0): bigint {
  return days(y, mo, d) * NS_PER_DAY + BigInt(((h * 60 + mi) * 60 + s) * 1000 + ms) * NS_PER_MS;
}

/** Floor division and its non-negative remainder. */
function divMod(a: bigint, b: bigint): [bigint, bigint] {
  const r = ((a % b) + b) % b;
  return [(a - r) / b, r];
}

function dateText(day: bigint): string {
  return new Date(Number(day) * 86_400_000).toISOString().slice(0, 10);
}

function todText(ns: bigint): string {
  const totalMs = Number(ns / NS_PER_MS);
  const ms = totalMs % 1000;
  const s = Math.floor(totalMs / 1000) % 60;
  const m = Math.floor(totalMs / 60_000) % 60;
  const h = Math.floor(totalMs / 3_600_000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}${ms ? `.${String(ms).padStart(3, "0")}` : ""}`;
}

/** An ST literal of the kind for a value (days for DATE, nanoseconds otherwise). */
function literal(kind: Kind, value: bigint): string {
  if (kind === "date") return `D#${dateText(value)}`;
  if (kind === "tod") return `TOD#${todText(value)}`;
  if (kind === "dt") {
    const [day, rest] = divMod(value, NS_PER_DAY);
    return `DT#${dateText(day)}-${todText(rest)}`;
  }
  const negative = value < 0n;
  const [d, rest] = divMod(negative ? -value : value, NS_PER_DAY);
  const totalMs = Number(rest / NS_PER_MS);
  const parts: Array<[number, string]> = [
    [Number(d), "d"],
    [Math.floor(totalMs / 3_600_000), "h"],
    [Math.floor(totalMs / 60_000) % 60, "m"],
    [Math.floor(totalMs / 1000) % 60, "s"],
    [totalMs % 1000, "ms"],
  ];
  const text = parts.filter(([n]) => n !== 0).map(([n, u]) => `${n}${u}`).join("") || "0s";
  return negative ? `(T#0s - T#${text})` : `T#${text}`;
}

/** The value a conversion yields: the date part, the time-of-day part of an instant, or the same instant. */
function convert(from: Kind, to: Kind, value: bigint): bigint {
  const ns = from === "date" ? value * NS_PER_DAY : value;
  if (to === "date") return divMod(ns, NS_PER_DAY)[0];
  if (to === "tod" && (from === "dt" || from === "date")) return divMod(ns, NS_PER_DAY)[1];
  return ns;
}

const KINDS: Record<string, Kind> = { TIME: "time", TOD: "tod", DT: "dt", DATE: "date" };
const SPELLINGS: Record<string, string[]> = {
  TIME: ["TIME"],
  TOD: ["TOD", "TIME_OF_DAY"],
  DT: ["DT", "DATE_AND_TIME"],
  DATE: ["DATE"],
};
const INPUTS: Record<Kind, Array<[string, bigint]>> = {
  dt: [
    ["midnight", dtNs(2026, 6, 15, 0, 0, 0)],
    ["end of day", dtNs(2026, 6, 15, 23, 59, 59, 999)],
    ["leap day", dtNs(2024, 2, 29, 12, 34, 56)],
    ["before 1970", dtNs(1969, 12, 31, 23, 0, 0)],
    ["1900", dtNs(1900, 3, 1, 6, 30, 0)],
    ["afternoon", dtNs(2026, 6, 15, 14, 30, 0)],
  ],
  date: [
    ["plain", days(2026, 6, 15)],
    ["leap day", days(2024, 2, 29)],
    ["before 1970", days(1969, 12, 31)],
    ["1900", days(1900, 3, 1)],
  ],
  tod: [
    ["midnight", 0n],
    ["end of day", BigInt((23 * 3600 + 59 * 60 + 59) * 1000 + 999) * NS_PER_MS],
    ["afternoon", BigInt((14 * 3600 + 30 * 60) * 1000) * NS_PER_MS],
  ],
  time: [
    ["zero", 0n],
    ["14h30m", BigInt((14 * 3600 + 30 * 60) * 1000) * NS_PER_MS],
    ["1d2h", BigInt(26 * 3600 * 1000) * NS_PER_MS],
  ],
};

function testCase(name: string, call: string, expected: string): string {
  return `TEST '${name}'\n  ASSERT_EQ(${call}, ${expected});\nEND_TEST\n`;
}

function buildTests(): { source: string; count: number } {
  const cases: string[] = [];
  for (const from of Object.keys(KINDS)) {
    for (const to of Object.keys(KINDS)) {
      if (from === to) continue;
      const fk = KINDS[from]!;
      const tk = KINDS[to]!;
      for (const [label, value] of INPUTS[fk]) {
        cases.push(
          testCase(`${from}_TO_${to} ${label}`, `${from}_TO_${to}(${literal(fk, value)})`, literal(tk, convert(fk, tk, value))),
        );
      }
      const [label, value] = INPUTS[fk][fk === "dt" ? 5 : 0]!;
      const expected = literal(tk, convert(fk, tk, value));
      for (const fs of SPELLINGS[from]!) {
        for (const ts of SPELLINGS[to]!) {
          if (fs === from && ts === to) continue;
          cases.push(testCase(`${fs}_TO_${ts} ${label}`, `${fs}_TO_${ts}(${literal(fk, value)})`, expected));
        }
      }
      cases.push(testCase(`TO_${to}(${from}) ${label}`, `TO_${to}(${literal(fk, value)})`, expected));
    }
  }
  const leapDay = days(2024, 2, 29);
  const endOfDay = BigInt((23 * 3600 + 59 * 60 + 59) * 1000) * NS_PER_MS;
  cases.push(
    testCase(
      "CONCAT_DATE_TOD leap day end of day",
      `CONCAT_DATE_TOD(${literal("date", leapDay)}, ${literal("tod", endOfDay)})`,
      literal("dt", leapDay * NS_PER_DAY + endOfDay),
    ),
    testCase(
      "CONCAT_DATE_TOD before 1970",
      `CONCAT_DATE_TOD(D#1969-12-31, TOD#23:00:00)`,
      literal("dt", -NS_PER_DAY + 23n * 3600n * 1_000_000_000n),
    ),
  );
  return { source: cases.join(""), count: cases.length };
}

describe.skipIf(!hasGpp)("date and time conversions", () => {
  it("keeps the date part, the time-of-day part or the instant, as the target type holds", () => {
    const { source, count } = buildTests();
    const { stdout, exitCode } = runE2ETestPipeline({
      sourceST: "PROGRAM main\nEND_PROGRAM\n",
      testST: source,
      testFileName: "test_conversions.st",
      isTestBuild: true,
      tempDirPrefix: "strucpp-dt-conv-",
    });
    expect(stdout).not.toContain("[FAIL]");
    expect(stdout).toContain(`${count} tests, ${count} passed, 0 failed`);
    expect(exitCode).toBe(0);
  });

  it("splits a DT inside a function block as when called in a test", () => {
    const { stdout, exitCode } = runE2ETestPipeline({
      sourceST: `
FUNCTION_BLOCK DtProbe
VAR_INPUT stamp : DT; END_VAR
VAR_OUTPUT d : DATE; t : TOD; back : DT; END_VAR
d := DT_TO_DATE(stamp);
t := DT_TO_TOD(stamp);
back := CONCAT_DATE_TOD(d, t);
END_FUNCTION_BLOCK
`,
      testST: `
TEST 'probe'
  VAR p : DtProbe; END_VAR
  p(stamp := DT#2026-06-15-14:30:00);
  ASSERT_EQ(p.d, D#2026-06-15);
  ASSERT_EQ(p.t, TOD#14:30:00);
  ASSERT_EQ(p.back, DT#2026-06-15-14:30:00);
  p(stamp := DT#1969-12-31-23:00:00);
  ASSERT_EQ(p.d, D#1969-12-31);
  ASSERT_EQ(p.t, TOD#23:00:00);
END_TEST
`,
      testFileName: "test_dt_probe.st",
      isTestBuild: true,
      tempDirPrefix: "strucpp-dt-probe-",
    });
    expect(stdout).toContain("[PASS] probe");
    expect(exitCode).toBe(0);
  });
});
