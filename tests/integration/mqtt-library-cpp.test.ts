// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * Programs using the bundled MQTT library, built through `compile` with the build providing openplc_mqtt.h: the
 * debug table of an MQTT_CLIENT instance; and, linked by g++ to the recording client API (openplc_mqtt.h) of
 * `tests/fixtures/mqtt/` and run, the CONNECTION handle and its slot, the RAM bound at the class S lengths, a text
 * over the build's limit reaching the client API at limit + 1, one subscription per MQTT_SUBSCRIBE, and the codes
 * MQTT_SUBSCRIBE reports while it holds a subscription and when the hold ends.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { compile } from "../../src/index.js";
import { loadStlibFromFile } from "../../src/node/library-loader.js";
import type { StlibArchive } from "../../src/library/library-manifest.js";
import { compileAndRunStandalone, createPCH, hasGpp } from "./test-helpers.js";

const STLIB_PATH = path.resolve(__dirname, "../../libs/mqtt.stlib");

/** The directory of openplc_mqtt.h, which the generated code includes. */
const MQTT_HEADER_DIR = path.resolve(__dirname, "../../libs/sources/mqtt");

/** The directory of the recording client API (openplc_mqtt.h), `recording_client_api.h`. */
const RECORDING_CLIENT_API_DIR = path.resolve(__dirname, "../fixtures/mqtt");

/** The header a build with the MQTT client provides. */
const PROVIDED_HEADERS = [{ name: "openplc_mqtt.h", version: "1" }];

/** The class S lengths of bare-metal boards, as a build passes them. */
const CLASS_S = {
  MQTT_STRING_LENGTH: 255,
  MQTT_PAYLOAD_LENGTH: 257,
  MQTT_KEY_LENGTH: 64,
};

/** The Runtime v4 lengths, as a build passes them. */
const RUNTIME_V4 = {
  MQTT_STRING_LENGTH: 255,
  MQTT_PAYLOAD_LENGTH: 1025,
  MQTT_KEY_LENGTH: 2048,
};

/**
 * One call of MQTT_SUBSCRIBE: its EXECUTE input and what the recording client API (openplc_mqtt.h) answers on that
 * call.
 */
interface SubscribeCall {
  execute: boolean;
  /** The code `subscription_poll` returns; OK by default. */
  poll?: number;
  /** The subscribed flag `subscription_poll` reports; TRUE by default. */
  subscribed?: boolean;
  /** The lost count `subscription_poll` reports; 0 by default. */
  lost?: number;
  /** What `receive_pop` returns; 0 by default. */
  pop?: number;
}

/** MQTT_SUBSCRIBE's outputs after one call, with the `subscribe_start` and `subscription_poll` calls made so far. */
interface SubscribeOutputs {
  error: boolean;
  errorId: number;
  subscribed: boolean;
  starts: number;
  polls: number;
}

/** The outputs right after a successful `subscribe_start`, the `starts`-th, with `polls` polls made so far. */
function started(starts: number, polls: number): SubscribeOutputs {
  return { error: false, errorId: 0, subscribed: false, starts, polls };
}

/** The outputs of a call while the first subscription is held and subscribed, with `polls` polls made so far. */
function held(
  error: boolean,
  errorId: number,
  polls: number,
): SubscribeOutputs {
  return { error, errorId, subscribed: true, starts: 1, polls };
}

/** The program every MQTT_SUBSCRIBE call sequence runs: one client, enabled, and one subscriber driven by `go`. */
const SUBSCRIBER_PROGRAM = `PROGRAM main
  VAR
    client1 : MQTT_CLIENT;
    subscriber : MQTT_SUBSCRIBE;
    go : BOOL;
  END_VAR
  client1(ENABLE := TRUE, BROKER := '10.0.0.5', TLS := FALSE);
  subscriber(CLIENT := client1.CONNECTION, EXECUTE := go, TOPIC_FILTER := 'plant/+/cmd', QOS := 1);
END_PROGRAM
`;

/**
 * Returns a `main` that scripts the recording client API (openplc_mqtt.h) and runs SUBSCRIBER_PROGRAM once per call,
 * then prints `{"calls":[SubscribeOutputs...],"polledSubs":[...]}`.
 */
function subscriberCallsMain(calls: SubscribeCall[]): string {
  const steps = calls
    .map(
      (c) =>
        `  call(${c.execute}, ${c.poll ?? 0}, ${c.subscribed ?? true}, ${c.lost ?? 0}u, ${c.pop ?? 0});`,
    )
    .join("\n");
  return `int main() {
  strucpp::Program_MAIN program;
  bool first = true;
  auto call = [&](bool go, int poll, bool subscribed, uint32_t lost, int pop) {
    recording_client_api::subscription_poll_err = static_cast<openplc_mqtt_err>(poll);
    recording_client_api::subscription_subscribed = subscribed;
    recording_client_api::subscription_lost_count = lost;
    recording_client_api::receive_pop_result = pop;
    program.GO = go;
    program.run();
    std::printf("%s{\\"error\\":%s,\\"errorId\\":%lld,\\"subscribed\\":%s,\\"starts\\":%d,\\"polls\\":%d}",
                first ? "" : ",", program.SUBSCRIBER.ERROR.get() ? "true" : "false",
                static_cast<long long>(program.SUBSCRIBER.ERROR_ID.get()),
                program.SUBSCRIBER.SUBSCRIBED.get() ? "true" : "false", recording_client_api::subscribe_count,
                recording_client_api::subscription_poll_count);
    first = false;
  };
  std::printf("{\\"calls\\":[");
${steps}
  std::printf("],");
  recording_client_api::print_list("polledSubs", recording_client_api::subscription_poll_subs, recording_client_api::subscription_poll_count);
  std::printf("}\\n");
  return 0;
}
`;
}

describe("the bundled MQTT library in the debug table", () => {
  it("gives an MQTT_CLIENT instance no debug leaf, Entry or warning for PASSWORD and CLIENT_KEY, and keeps BROKER and USERNAME", () => {
    const result = compile(
      `PROGRAM main
  VAR
    client1 : MQTT_CLIENT;
  END_VAR
  client1(ENABLE := TRUE, BROKER := '10.0.0.5', USERNAME := 'plc', PASSWORD := 'Mq-pass-184');
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM instance0 WITH task0 : main;
  END_RESOURCE
END_CONFIGURATION
`,
      {
        libraries: [loadStlibFromFile(STLIB_PATH)],
        providedHeaders: PROVIDED_HEADERS,
        globalConstants: RUNTIME_V4,
      },
    );
    const credentials = /PASSWORD|CLIENT_KEY/;

    expect({
      errors: result.errors.map((e) => e.message),
      leaves: (result.debugMap?.leaves ?? [])
        .map((l) => l.path)
        .filter((p) =>
          /^INSTANCE0\.CLIENT1\.(BROKER|USERNAME|PASSWORD|CLIENT_KEY)$/.test(p),
        ),
      entries: (result.debugTableCpp ?? "")
        .split("\n")
        .filter((line) => credentials.test(line)),
      warnings: result.warnings
        .map((w) => w.message)
        .filter((m) => credentials.test(m)),
    }).toEqual({
      errors: [],
      leaves: ["INSTANCE0.CLIENT1.BROKER", "INSTANCE0.CLIENT1.USERNAME"],
      entries: [],
      warnings: [],
    });
  });
});

describe.skipIf(!hasGpp)("the bundled MQTT library, built with g++", () => {
  let tempDir: string;
  let pchPath: string;
  let archive: StlibArchive;

  beforeAll(() => {
    archive = loadStlibFromFile(STLIB_PATH);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-mqtt-lib-"));
    pchPath = createPCH(tempDir);
  });

  afterAll(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * Builds `program` against the MQTT library with `globalConstants`, links it to the recording client API
   * (openplc_mqtt.h) and `main`, runs it and returns what it prints, parsed as JSON.
   */
  function runOnHost(
    testName: string,
    program: string,
    main: string,
    globalConstants?: Record<string, number>,
  ): unknown {
    const result = compile(program, {
      libraries: [archive],
      providedHeaders: PROVIDED_HEADERS,
      ...(globalConstants ? { globalConstants } : {}),
    });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    expect(result.headerCode).toContain('#include "openplc_mqtt.h"');
    const stdout = compileAndRunStandalone({
      tempDir,
      pchPath,
      headerCode: result.headerCode,
      cppCode: result.cppCode,
      testName,
      extraIncludes: [MQTT_HEADER_DIR, RECORDING_CLIENT_API_DIR],
      mainCode: `#include "recording_client_api.h"\n${main}`,
    });
    return JSON.parse(stdout);
  }

  it("starts a publish on the slot MQTT_CLIENT's CONNECTION carries, and keeps polling it there after CONNECTION drops to 0", () => {
    const program = `PROGRAM main
  VAR
    client1 : MQTT_CLIENT;
    pub : MQTT_PUBLISH;
    connect : BOOL;
    go : BOOL;
    handle : USINT;
  END_VAR
  client1(ENABLE := connect, BROKER := '10.0.0.5', TLS := FALSE);
  handle := client1.CONNECTION.SLOT;
  pub(CLIENT := client1.CONNECTION, EXECUTE := go, TOPIC := 'plant/tick', PAYLOAD := 'x');
END_PROGRAM
`;
    const main = `int main() {
  strucpp::Program_MAIN program;
  long long handles[2];
  program.CONNECT = true;
  program.GO = true;
  program.run();
  handles[0] = program.HANDLE.get();
  program.CONNECT = false;
  program.run();
  handles[1] = program.HANDLE.get();
  std::printf("{");
  recording_client_api::print_list("connection", handles, 2);
  std::printf(",");
  recording_client_api::print_list("publishStart", recording_client_api::publish_slots, recording_client_api::publish_count);
  std::printf(",");
  recording_client_api::print_list("jobPoll", recording_client_api::poll_slots, recording_client_api::poll_count);
  std::printf("}\\n");
  return 0;
}
`;

    expect(runOnHost("mqtt_handle", program, main)).toEqual({
      connection: [3, 0],
      publishStart: [3],
      jobPoll: [3],
    });
  });

  it("makes an MQTT_SUBSCRIBE instance smaller than an MQTT_CLIENT at the class S lengths", () => {
    const program = `PROGRAM main
  VAR
    client1 : MQTT_CLIENT;
    subscriber : MQTT_SUBSCRIBE;
  END_VAR
END_PROGRAM
`;
    const main = `int main() {
  strucpp::Program_MAIN program;
  std::printf("{\\"subscribe\\":%zu,\\"client\\":%zu}\\n", sizeof program.SUBSCRIBER, sizeof program.CLIENT1);
  return 0;
}
`;

    const sizes = runOnHost("mqtt_ram_bound", program, main, CLASS_S) as {
      subscribe: number;
      client: number;
    };

    expect(sizes.subscribe).toBeLessThan(sizes.client);
  });

  it("hands the client API a 200-byte topic as 129 bytes in a build with MQTT_STRING_LENGTH 129, one byte over the limit, never cut to it", () => {
    const longTopic = "t".repeat(200);
    const program = `PROGRAM main
  VAR
    client1 : MQTT_CLIENT;
    pub : MQTT_PUBLISH;
    topic : STRING(250) := '${longTopic}';
  END_VAR
  client1(ENABLE := TRUE, BROKER := '10.0.0.5', TLS := FALSE);
  pub(CLIENT := client1.CONNECTION, EXECUTE := TRUE, TOPIC := topic, PAYLOAD := 'x');
END_PROGRAM
`;
    const main = `int main() {
  strucpp::Program_MAIN program;
  program.run();
  std::printf("{");
  recording_client_api::print_list("topicLength", recording_client_api::publish_topic_lengths, recording_client_api::publish_count);
  std::printf("}\\n");
  return 0;
}
`;

    expect(
      runOnHost("mqtt_refuse_not_truncate", program, main, {
        MQTT_STRING_LENGTH: 129,
      }),
    ).toEqual({ topicLength: [129] });
  });

  it("ignores a rising edge of EXECUTE while MQTT_SUBSCRIBE holds a subscription, and subscribes again on the next edge once the poll reports CONNECTION_LOST", () => {
    const program = `PROGRAM main
  VAR
    client1 : MQTT_CLIENT;
    subscriber : MQTT_SUBSCRIBE;
    go : BOOL;
  END_VAR
  client1(ENABLE := TRUE, BROKER := '10.0.0.5', TLS := FALSE);
  subscriber(CLIENT := client1.CONNECTION, EXECUTE := go, TOPIC_FILTER := 'plant/+/cmd', QOS := 1);
END_PROGRAM
`;
    const main = `int main() {
  strucpp::Program_MAIN program;
  long long starts[3];
  recording_client_api::subscription_subscribed = true;
  program.GO = true;
  program.run();
  starts[0] = recording_client_api::subscribe_count;
  program.GO = false;
  program.run();
  program.GO = true;
  program.run();
  starts[1] = recording_client_api::subscribe_count;
  recording_client_api::subscription_subscribed = false;
  recording_client_api::subscription_poll_err = OPENPLC_MQTT_ERR_CONNECTION_LOST;
  program.GO = false;
  program.run();
  program.GO = true;
  program.run();
  starts[2] = recording_client_api::subscribe_count;
  std::printf("{");
  recording_client_api::print_list("subscribeStartsAfterEdge", starts, 3);
  std::printf("}\\n");
  return 0;
}
`;

    expect(runOnHost("mqtt_subscribe_edges", program, main)).toEqual({
      subscribeStartsAfterEdge: [1, 1, 2],
    });
  });

  /** Runs SUBSCRIBER_PROGRAM over `calls` and returns MQTT_SUBSCRIBE's outputs after each call. */
  function runSubscriberCalls(
    testName: string,
    calls: SubscribeCall[],
  ): { calls: SubscribeOutputs[]; polledSubs: number[] } {
    return runOnHost(
      testName,
      SUBSCRIBER_PROGRAM,
      subscriberCallsMain(calls),
    ) as {
      calls: SubscribeOutputs[];
      polledSubs: number[];
    };
  }

  it("reports QUEUE_OVERFLOW on MQTT_SUBSCRIBE only on the calls where LOST_COUNT grows, ignores an edge meanwhile, and keeps an ending code until the next rising edge", () => {
    const calls: SubscribeCall[] = [
      { execute: true },
      { execute: true, poll: 0, lost: 0 },
      { execute: true, poll: 12, lost: 3 },
      { execute: false, poll: 12, lost: 3 },
      { execute: true, poll: 12, lost: 3 },
      { execute: true, poll: 12, lost: 5 },
      { execute: true, poll: 12, lost: 5 },
    ];
    const expected: SubscribeOutputs[] = [
      started(1, 0),
      held(false, 0, 1),
      held(true, 12, 2),
      held(false, 0, 3),
      held(false, 0, 4),
      held(true, 12, 5),
      held(false, 0, 6),
    ];
    let starts = 1;
    let polls = 6;
    [14, 15, 19, 21].forEach((code, i) => {
      if (i > 0) {
        calls.push({ execute: true });
        starts++;
        expected.push(started(starts, polls));
      }
      polls++;
      const ended = {
        error: true,
        errorId: code,
        subscribed: false,
        starts,
        polls,
      };
      const lost = i === 0 ? 5 : 0;
      for (let n = 0; n < 4; n++) {
        calls.push({ execute: false, poll: code, subscribed: false, lost });
        expected.push(ended);
      }
    });

    expect(
      runSubscriberCalls("mqtt_subscribe_overflow_event", calls).calls,
    ).toEqual(expected);
  });

  it("reports TOO_LONG on MQTT_SUBSCRIBE on every call the poll answers it, consecutive ones included, and on a refused message while the subscription holds", () => {
    expect(
      runSubscriberCalls("mqtt_subscribe_too_long_event", [
        { execute: true },
        { execute: true, poll: 0 },
        { execute: true, poll: 11 },
        { execute: true, poll: 11 },
        { execute: true, poll: 12, lost: 2 },
        { execute: true, poll: 11, lost: 2 },
        { execute: true, poll: 11, lost: 2, pop: -11 },
        { execute: true, poll: 11, lost: 2 },
      ]).calls,
    ).toEqual([
      started(1, 0),
      held(false, 0, 1),
      held(true, 11, 2),
      held(true, 11, 3),
      held(true, 12, 4),
      held(true, 11, 5),
      held(true, 11, 6),
      held(true, 11, 7),
    ]);
  });

  it("subscribes on a rising edge of EXECUTE that comes on the call the poll ends MQTT_SUBSCRIBE's hold with CONNECTION_LOST, showing the start's result, and polls the new handle on the next call", () => {
    expect(
      runSubscriberCalls("mqtt_subscribe_edge_on_end", [
        { execute: true },
        { execute: false, poll: 0 },
        { execute: true, poll: 19, subscribed: false },
        { execute: true, poll: 0 },
      ]),
    ).toEqual({
      calls: [
        { error: false, errorId: 0, subscribed: false, starts: 1, polls: 0 },
        { error: false, errorId: 0, subscribed: true, starts: 1, polls: 1 },
        { error: false, errorId: 0, subscribed: false, starts: 2, polls: 2 },
        { error: false, errorId: 0, subscribed: true, starts: 2, polls: 3 },
      ],
      polledSubs: [1, 1, 2],
    });
  });
});
