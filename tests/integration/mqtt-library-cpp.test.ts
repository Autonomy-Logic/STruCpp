// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * Programs using the bundled MQTT library, built through `compile` with the build providing openplc_mqtt.h, linked by
 * g++ to the recording C1 of `tests/fixtures/mqtt/` and run: the CONNECTION handle and its slot, the RAM bound at the
 * class S lengths, a text over the build's limit reaching C1 at limit + 1, and one subscription per MQTT_SUBSCRIBE.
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

/** The C17 test copy of openplc_mqtt.h, which the generated code includes. */
const MQTT_HEADER_DIR = path.resolve(__dirname, "../../libs/sources/mqtt");

/** The recording C1, `recording_c1.h`. */
const RECORDING_C1_DIR = path.resolve(__dirname, "../fixtures/mqtt");

/** The header a build with the MQTT client provides. */
const PROVIDED_HEADERS = [{ name: "openplc_mqtt.h", version: "1" }];

/** The class S lengths of bare-metal boards, as a build passes them. */
const CLASS_S = {
  MQTT_STRING_LENGTH: 255,
  MQTT_PAYLOAD_LENGTH: 257,
  MQTT_KEY_LENGTH: 64,
};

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
   * Builds `program` against the MQTT library with `globalConstants`, links it to the recording C1 and `main`, runs it
   * and returns what it prints, parsed as JSON.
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
      extraIncludes: [MQTT_HEADER_DIR, RECORDING_C1_DIR],
      mainCode: `#include "recording_c1.h"\n${main}`,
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
  recording_c1::print_list("connection", handles, 2);
  std::printf(",");
  recording_c1::print_list("publishStart", recording_c1::publish_slots, recording_c1::publish_count);
  std::printf(",");
  recording_c1::print_list("jobPoll", recording_c1::poll_slots, recording_c1::poll_count);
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

  it("hands C1 a 200-byte topic as 129 bytes in a build with MQTT_STRING_LENGTH 129, one byte over the limit, never cut to it", () => {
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
  recording_c1::print_list("topicLength", recording_c1::publish_topic_lengths, recording_c1::publish_count);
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
  recording_c1::subscription_subscribed = true;
  program.GO = true;
  program.run();
  starts[0] = recording_c1::subscribe_count;
  program.GO = false;
  program.run();
  program.GO = true;
  program.run();
  starts[1] = recording_c1::subscribe_count;
  recording_c1::subscription_subscribed = false;
  recording_c1::subscription_poll_err = OPENPLC_MQTT_ERR_CONNECTION_LOST;
  program.GO = false;
  program.run();
  program.GO = true;
  program.run();
  starts[2] = recording_c1::subscribe_count;
  std::printf("{");
  recording_c1::print_list("subscribeStartsAfterEdge", starts, 3);
  std::printf("}\\n");
  return 0;
}
`;

    expect(runOnHost("mqtt_subscribe_edges", program, main)).toEqual({
      subscribeStartsAfterEdge: [1, 1, 2],
    });
  });
});
