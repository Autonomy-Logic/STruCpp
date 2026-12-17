(* SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception *)
(* Copyright (c) 2026 Autonomy® *)

FUNCTION_BLOCK MQTT_PUBLISH
  VAR_INPUT
    CLIENT : MQTT_CONNECTION;
    EXECUTE : BOOL;
    TOPIC : STRING(MQTT_STRING_LENGTH);
    PAYLOAD : STRING(MQTT_PAYLOAD_LENGTH);
    QOS : USINT := 0;
    RETAIN_FLAG : BOOL := FALSE;
  END_VAR
  VAR_OUTPUT
    DONE : BOOL;
    BUSY : BOOL;
    ERROR : BOOL;
    ERROR_ID : DINT;
  END_VAR
  VAR
    EXECUTE_PREV : BOOL;
    JOB_SLOT : USINT;
    JOB : UINT;
  END_VAR
  IF NOT EXECUTE AND NOT BUSY THEN
    DONE := FALSE;
    ERROR := FALSE;
    ERROR_ID := 0;
  END_IF;
  IF EXECUTE AND NOT EXECUTE_PREV AND NOT BUSY THEN
    {external
      uint8_t slot = CLIENT.SLOT.get();
      uint16_t job = 0;
      openplc_mqtt_err err = openplc_mqtt_publish_start(slot, TOPIC.c_str(), TOPIC.length(), (const uint8_t *)PAYLOAD.c_str(), PAYLOAD.length(), QOS.get(), RETAIN_FLAG.get(), &job);
      JOB_SLOT = slot;
      JOB = job;
      DONE = false;
      BUSY = err == OPENPLC_MQTT_ERR_OK;
      ERROR = err != OPENPLC_MQTT_ERR_OK;
      ERROR_ID = (int32_t)err;
    }
  ELSIF BUSY THEN
    {external
      openplc_mqtt_job_status status = {};
      openplc_mqtt_err err = openplc_mqtt_job_poll(JOB_SLOT.get(), JOB.get(), &status);
      bool failed = err != OPENPLC_MQTT_ERR_OK || status.error;
      DONE = !failed && status.done;
      BUSY = !failed && !status.done && status.busy;
      ERROR = failed;
      ERROR_ID = (int32_t)(err != OPENPLC_MQTT_ERR_OK ? err : status.error_code);
    }
  END_IF;
  EXECUTE_PREV := EXECUTE;
END_FUNCTION_BLOCK
