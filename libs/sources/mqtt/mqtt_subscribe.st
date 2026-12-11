(* SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception *)
(* Copyright (c) 2026 Autonomy® *)

FUNCTION_BLOCK MQTT_SUBSCRIBE
  VAR_INPUT
    CLIENT : MQTT_CONNECTION;
    EXECUTE : BOOL;
    TOPIC_FILTER : STRING(MQTT_STRING_LENGTH);
    QOS : USINT := 0;
  END_VAR
  VAR_OUTPUT
    SUBSCRIBED : BOOL;
    RECEIVED : BOOL;
    TOPIC : STRING(MQTT_STRING_LENGTH);
    PAYLOAD : STRING(MQTT_PAYLOAD_LENGTH);
    LOST_COUNT : UDINT;
    ERROR : BOOL;
    ERROR_ID : DINT;
  END_VAR
  VAR
    EXECUTE_PREV : BOOL;
    ACTIVE : BOOL;
    SUB_SLOT : USINT;
    SUB : USINT;
    POLL_PREV : DINT;
  END_VAR
  RECEIVED := FALSE;
  IF ACTIVE THEN
    {external
      uint8_t slot = SUB_SLOT.get();
      openplc_mqtt_subscription_status status = {};
      openplc_mqtt_err err = openplc_mqtt_subscription_poll(slot, SUB.get(), &status);
      bool lost_grew = status.lost_count > LOST_COUNT.get();
      SUBSCRIBED = status.subscribed;
      LOST_COUNT = status.lost_count;
      if (err == OPENPLC_MQTT_ERR_SUBSCRIPTION_REFUSED || err == OPENPLC_MQTT_ERR_ACK_TIMEOUT ||
          err == OPENPLC_MQTT_ERR_CONNECTION_LOST || err == OPENPLC_MQTT_ERR_INVALID_INPUT) {
        ACTIVE = false;
        ERROR = true;
        ERROR_ID = (int32_t)err;
      } else if (err == OPENPLC_MQTT_ERR_TOO_LONG && POLL_PREV.get() != (int32_t)OPENPLC_MQTT_ERR_TOO_LONG) {
        ERROR = true;
        ERROR_ID = (int32_t)OPENPLC_MQTT_ERR_TOO_LONG;
      } else if (lost_grew) {
        ERROR = true;
        ERROR_ID = (int32_t)OPENPLC_MQTT_ERR_QUEUE_OVERFLOW;
      } else {
        ERROR = false;
        ERROR_ID = 0;
      }
      POLL_PREV = (int32_t)err;
      if (status.subscribed) {
        char topic[MQTT_STRING_LENGTH];
        char payload[MQTT_PAYLOAD_LENGTH];
        size_t topic_len = 0;
        size_t payload_len = 0;
        int popped = openplc_mqtt_receive_pop(slot, SUB.get(), topic, sizeof topic, &topic_len, (uint8_t *)payload,
                                              sizeof payload, &payload_len);
        if (popped == 1) {
          RECEIVED = true;
          TOPIC = IECString<MQTT_STRING_LENGTH>(topic, topic_len);
          PAYLOAD = IECString<MQTT_PAYLOAD_LENGTH>(payload, payload_len);
        } else if (popped < 0) {
          ERROR = true;
          ERROR_ID = (int32_t)-popped;
        }
      }
    }
  END_IF;
  IF EXECUTE AND NOT EXECUTE_PREV AND NOT ACTIVE THEN
    {external
      uint8_t slot = CLIENT.SLOT.get();
      uint8_t sub = 0;
      openplc_mqtt_err err = openplc_mqtt_subscribe_start(slot, TOPIC_FILTER.c_str(), TOPIC_FILTER.length(), QOS.get(), &sub);
      SUB_SLOT = slot;
      SUB = sub;
      ACTIVE = err == OPENPLC_MQTT_ERR_OK;
      POLL_PREV = (int32_t)OPENPLC_MQTT_ERR_OK;
      SUBSCRIBED = false;
      LOST_COUNT = 0;
      ERROR = err != OPENPLC_MQTT_ERR_OK;
      ERROR_ID = (int32_t)err;
    }
  END_IF;
  EXECUTE_PREV := EXECUTE;
END_FUNCTION_BLOCK
