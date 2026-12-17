// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * The bundled MQTT library as `libs/mqtt.stlib` ships it: identity, the four blocks and MQTT_CONNECTION with their
 * interface, every STRING sized by a named archive constant, the header requirement and each block's help.
 */

import { describe, it, expect } from "vitest";
import { resolve } from "path";

import { loadStlibFromFile } from "../../src/node/library-loader.js";
import type {
  LibraryVarType,
  StlibArchive,
} from "../../src/library/library-manifest.js";

const STLIB_PATH = resolve(__dirname, "../../libs/mqtt.stlib");

const BLOCKS = [
  "MQTT_CLIENT",
  "MQTT_PUBLISH",
  "MQTT_SUBSCRIBE",
  "MQTT_UNSUBSCRIBE",
];

/** A variable as the interface table states it: its type, and the constant naming a STRING's length. */
type Declared = { type: string; maxLength?: string };

const BOOL: Declared = { type: "BOOL" };
const DINT: Declared = { type: "DINT" };
const USINT: Declared = { type: "USINT" };
const TIME: Declared = { type: "TIME" };
const TEXT: Declared = { type: "STRING", maxLength: "MQTT_STRING_LENGTH" };
const PAYLOAD: Declared = { type: "STRING", maxLength: "MQTT_PAYLOAD_LENGTH" };
const KEY: Declared = { type: "STRING", maxLength: "MQTT_KEY_LENGTH" };
const HANDLE: Declared = { type: "MQTT_CONNECTION" };

/** The interface of each block: inputs, outputs and in-outs, by name. */
const BLOCK_INTERFACE: Record<
  string,
  {
    inputs: Record<string, Declared>;
    outputs: Record<string, Declared>;
    inouts: Record<string, Declared>;
  }
> = {
  MQTT_CLIENT: {
    inputs: {
      ENABLE: BOOL,
      BROKER: TEXT,
      PORT: { type: "UINT" },
      CLIENT_ID: TEXT,
      USERNAME: TEXT,
      PASSWORD: TEXT,
      TLS: BOOL,
      CA_CERT: TEXT,
      CLIENT_CERT: TEXT,
      CLIENT_KEY: KEY,
      KEEP_ALIVE: TIME,
      CONNECT_TIMEOUT: TIME,
      WILL_TOPIC: TEXT,
      WILL_PAYLOAD: PAYLOAD,
      WILL_QOS: USINT,
      WILL_RETAIN: BOOL,
    },
    outputs: {
      CONNECTED: BOOL,
      BUSY: BOOL,
      ERROR: BOOL,
      ERROR_ID: DINT,
      CONNECTION: HANDLE,
    },
    inouts: {},
  },
  MQTT_PUBLISH: {
    inputs: {
      CLIENT: HANDLE,
      EXECUTE: BOOL,
      TOPIC: TEXT,
      PAYLOAD: PAYLOAD,
      QOS: USINT,
      RETAIN_FLAG: BOOL,
    },
    outputs: { DONE: BOOL, BUSY: BOOL, ERROR: BOOL, ERROR_ID: DINT },
    inouts: {},
  },
  MQTT_SUBSCRIBE: {
    inputs: { CLIENT: HANDLE, EXECUTE: BOOL, TOPIC_FILTER: TEXT, QOS: USINT },
    outputs: {
      SUBSCRIBED: BOOL,
      RECEIVED: BOOL,
      TOPIC: TEXT,
      PAYLOAD: PAYLOAD,
      LOST_COUNT: { type: "UDINT" },
      ERROR: BOOL,
      ERROR_ID: DINT,
    },
    inouts: {},
  },
  MQTT_UNSUBSCRIBE: {
    inputs: { CLIENT: HANDLE, EXECUTE: BOOL, TOPIC_FILTER: TEXT },
    outputs: { DONE: BOOL, BUSY: BOOL, ERROR: BOOL, ERROR_ID: DINT },
    inouts: {},
  },
};

/** The input defaults, by block; written values compared without case. */
const BLOCK_INPUT_DEFAULTS: Record<string, Record<string, string>> = {
  MQTT_CLIENT: {
    PORT: "0",
    TLS: "TRUE",
    KEEP_ALIVE: "T#30S",
    CONNECT_TIMEOUT: "T#10S",
    WILL_QOS: "0",
    WILL_RETAIN: "FALSE",
  },
  MQTT_PUBLISH: { QOS: "0", RETAIN_FLAG: "FALSE" },
  MQTT_SUBSCRIBE: { QOS: "0" },
  MQTT_UNSUBSCRIBE: {},
};

/** The error codes each block's help names besides 17 and 18, which every block reports. */
const BLOCK_ERROR_CODES: Record<string, number[]> = {
  MQTT_CLIENT: [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 13, 16, 19, 20, 21],
  MQTT_PUBLISH: [10, 11, 13, 15, 19, 21],
  MQTT_SUBSCRIBE: [10, 11, 12, 13, 14, 15, 19, 21],
  MQTT_UNSUBSCRIBE: [10, 11, 13, 15, 19, 21],
};

/** What every block's help states, as a label and a pattern. */
const HELP_STATEMENTS: Array<[string, RegExp]> = [
  ["the TLS default", /TLS[^.]*TRUE/],
  ["the STRING cut", /STRING[\s\S]*\b(cut|truncat)/i],
  [
    "the credentials warning",
    /(password|key)[\s\S]*\bAI\b|\bAI\b[\s\S]*(password|key)/i,
  ],
  ["the simulator sentence", /not available in the simulator/],
  ["the Runtime v4 hint", /Runtime v4/],
  [
    "the effective limits",
    /254 bytes of text and 1024 of payload on Runtime v4/,
  ],
  ["the refusal of a longer text", /refused with TOO_LONG/],
  [
    "the 13 label naming the jobs-in-flight limit",
    /- 13 LIMIT_REACHED: [^\n]*jobs-in-flight/,
  ],
];

/** The blocks that run one job per rising edge of EXECUTE and count against the jobs in flight of a connection. */
const JOB_BLOCKS = ["MQTT_PUBLISH", "MQTT_UNSUBSCRIBE"];

/** What the help of each of JOB_BLOCKS also states, as a label and a pattern. */
const JOB_HELP_STATEMENTS: Array<[string, RegExp]> = [
  [
    "the BUSY rule",
    /rising\s+edge\s+of\s+EXECUTE\s+while\s+BUSY\s+is\s+TRUE\s+is\s+ignored/,
  ],
  [
    "the jobs-in-flight limit",
    /32\s+on\s+Runtime\s+v4\s+and\s+4\s+on\s+microcontroller\s+boards/,
  ],
];

/** What no block's help may state, as a label and a pattern. */
const HELP_FORBIDDEN: Array<[string, RegExp]> = [
  [
    "says 'on each rising edge of EXECUTE'",
    /on\s+each\s+rising\s+edge\s+of\s+EXECUTE/,
  ],
];

/** What MQTT_CLIENT's help also states, as a label and a pattern. */
const CLIENT_HELP_STATEMENTS: Array<[string, RegExp]> = [
  [
    "a password with an empty USERNAME ending with INVALID_INPUT (21)",
    /- PASSWORD \(STRING\):[^\n]*empty\s+USERNAME[^\n]*INVALID_INPUT \(21\)/,
  ],
  [
    "CLIENT_KEY's 2,048-character limit on Runtime v4 with CLIENT_KEY_MISMATCH (6)",
    /- CLIENT_KEY \(STRING\):[^\n]*2,048\s+characters\s+on\s+Runtime\s+v4[^\n]*CLIENT_KEY_MISMATCH \(6\)/,
  ],
  [
    "BUSY TRUE for a single call with CONNECTED unchanged on Runtime v4",
    /- BUSY \(BOOL\):[^\n]*On\s+Runtime\s+v4[^\n]*single\s+call[^\n]*CONNECTED\s+unchanged/,
  ],
];

/** The CLIENT wiring the help of a job block states. */
const CLIENT_WIRING = /CLIENT := client1\.CONNECTION|wire from CONNECTION to CLIENT/;

/** The MQTT archive as the global setup built it, loaded on each call so a missing archive fails the test. */
function mqttArchive(): StlibArchive {
  return loadStlibFromFile(STLIB_PATH);
}

/** Variables by name, with the type and the STRING length only. */
function byName(vars: LibraryVarType[]): Record<string, Declared> {
  return Object.fromEntries(
    vars.map((v) => [
      v.name,
      v.maxLength === undefined
        ? { type: v.type }
        : { type: v.type, maxLength: String(v.maxLength) },
    ]),
  );
}

/** What the help of `name` gets wrong: a missing variable, code or statement it must carry, or a forbidden statement it carries. */
function helpGaps(name: string, doc: string, variables: string[]): string[] {
  const codes = [...(BLOCK_ERROR_CODES[name] ?? []), 17, 18];
  return [
    ...variables.filter((v) => !doc.includes(v)),
    ...codes
      .filter((code) => !new RegExp(`\\b${code}\\b`).test(doc))
      .map((code) => `code ${code}`),
    ...HELP_STATEMENTS.filter(([, pattern]) => !pattern.test(doc)).map(
      ([label]) => label,
    ),
    ...(name === "MQTT_CLIENT" ? CLIENT_HELP_STATEMENTS : [])
      .filter(([, pattern]) => !pattern.test(doc))
      .map(([label]) => label),
    ...(JOB_BLOCKS.includes(name) ? JOB_HELP_STATEMENTS : [])
      .filter(([, pattern]) => !pattern.test(doc))
      .map(([label]) => label),
    ...HELP_FORBIDDEN.filter(([, pattern]) => pattern.test(doc)).map(
      ([label]) => label,
    ),
    ...(name !== "MQTT_CLIENT" && !CLIENT_WIRING.test(doc)
      ? ["the CLIENT wiring"]
      : []),
  ];
}

describe("the bundled MQTT library", () => {
  it("ships MQTT 1.0.0 with the four blocks and MQTT_CONNECTION on the block interface, sized by named constants, requiring openplc_mqtt.h@1, each block documented", () => {
    const archive = mqttArchive();
    const { manifest } = archive;

    expect({
      name: manifest.name,
      namespace: manifest.namespace,
      version: manifest.version,
      isBuiltin: manifest.isBuiltin,
      headers: manifest.headers,
      headerVersions: manifest.headerVersions,
      globalConstants: archive.globalConstants,
    }).toEqual({
      name: "MQTT",
      namespace: "openplc_mqtt",
      version: "1.0.0",
      isBuiltin: true,
      headers: ["openplc_mqtt.h"],
      headerVersions: { "openplc_mqtt.h": "1" },
      globalConstants: {
        MQTT_STRING_LENGTH: 255,
        MQTT_PAYLOAD_LENGTH: 1025,
        MQTT_KEY_LENGTH: 2048,
      },
    });

    const connection = manifest.types.find((t) => t.name === "MQTT_CONNECTION");
    expect({
      kind: connection?.kind,
      fields: (connection?.fields ?? []).map((f) => ({
        name: f.name,
        type: f.type,
      })),
    }).toEqual({ kind: "struct", fields: [{ name: "SLOT", type: "USINT" }] });

    expect(manifest.functionBlocks.map((fb) => fb.name).sort()).toEqual(
      [...BLOCKS].sort(),
    );

    for (const name of BLOCKS) {
      const fb = manifest.functionBlocks.find((b) => b.name === name)!;
      const defaults = Object.fromEntries(
        fb.inputs
          .filter((v) => v.name in (BLOCK_INPUT_DEFAULTS[name] ?? {}))
          .map((v) => [v.name, (v.initialValue ?? "").toUpperCase()]),
      );
      const variables = [...fb.inputs, ...fb.outputs, ...fb.inouts].map(
        (v) => v.name,
      );

      expect
        .soft({
          name,
          inputs: byName(fb.inputs),
          outputs: byName(fb.outputs),
          inouts: byName(fb.inouts),
          defaults,
          helpGaps: helpGaps(name, fb.documentation ?? "", variables),
        })
        .toEqual({
          name,
          ...BLOCK_INTERFACE[name],
          defaults: BLOCK_INPUT_DEFAULTS[name],
          helpGaps: [],
        });
    }
  });
});
