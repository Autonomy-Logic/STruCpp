(* SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception *)
(* Copyright (c) 2026 Autonomy® *)

FUNCTION_BLOCK MQTT_CLIENT
  VAR_INPUT
    ENABLE : BOOL;
    BROKER : STRING(MQTT_STRING_LENGTH);
    PORT : UINT := 0;
    CLIENT_ID : STRING(MQTT_STRING_LENGTH);
    USERNAME : STRING(MQTT_STRING_LENGTH);
    {attribute 'no_debug'}
    PASSWORD : STRING(MQTT_STRING_LENGTH);
    TLS : BOOL := TRUE;
    CA_CERT : STRING(MQTT_STRING_LENGTH);
    CLIENT_CERT : STRING(MQTT_STRING_LENGTH);
    {attribute 'no_debug'}
    CLIENT_KEY : STRING(MQTT_KEY_LENGTH);
    KEEP_ALIVE : TIME := T#30s;
    CONNECT_TIMEOUT : TIME := T#10s;
    WILL_TOPIC : STRING(MQTT_STRING_LENGTH);
    WILL_PAYLOAD : STRING(MQTT_PAYLOAD_LENGTH);
    WILL_QOS : USINT := 0;
    WILL_RETAIN : BOOL := FALSE;
  END_VAR
  VAR_OUTPUT
    CONNECTED : BOOL;
    BUSY : BOOL;
    ERROR : BOOL;
    ERROR_ID : DINT;
    CONNECTION : MQTT_CONNECTION;
  END_VAR
  VAR
    SLOT : USINT;
  END_VAR
  {external
    auto to_ms = [](int64_t ns) -> uint32_t {
      if (ns <= 0) return 0;
      int64_t ms = ns / 1000000;
      return ms > 0xFFFFFFFFLL ? 0xFFFFFFFFu : (uint32_t)ms;
    };
    openplc_mqtt_client_config cfg = {};
    cfg.broker = BROKER.c_str();
    cfg.broker_len = BROKER.length();
    uint16_t port = PORT.get();
    cfg.port = port != 0 ? port : (TLS.get() ? 8883 : 1883);
    cfg.client_id = CLIENT_ID.c_str();
    cfg.client_id_len = CLIENT_ID.length();
    cfg.username = USERNAME.c_str();
    cfg.username_len = USERNAME.length();
    cfg.password = PASSWORD.c_str();
    cfg.password_len = PASSWORD.length();
    cfg.tls = TLS.get();
    cfg.ca_cert_name = CA_CERT.c_str();
    cfg.ca_cert_name_len = CA_CERT.length();
    cfg.client_cert_name = CLIENT_CERT.c_str();
    cfg.client_cert_name_len = CLIENT_CERT.length();
    cfg.client_key = CLIENT_KEY.c_str();
    cfg.client_key_len = CLIENT_KEY.length();
    cfg.keep_alive_ms = to_ms(KEEP_ALIVE.get());
    cfg.connect_timeout_ms = to_ms(CONNECT_TIMEOUT.get());
    cfg.will_topic = WILL_TOPIC.c_str();
    cfg.will_topic_len = WILL_TOPIC.length();
    cfg.will_payload = (const uint8_t *)WILL_PAYLOAD.c_str();
    cfg.will_payload_len = WILL_PAYLOAD.length();
    cfg.will_qos = WILL_QOS.get();
    cfg.will_retain = WILL_RETAIN.get();
    uint8_t slot = SLOT.get();
    openplc_mqtt_client_status status = {};
    openplc_mqtt_client_poll(&slot, &cfg, ENABLE.get(), &status);
    SLOT = slot;
    CONNECTED = status.connected;
    BUSY = status.busy;
    ERROR = status.error;
    ERROR_ID = (int32_t)status.error_code;
  }
  CONNECTION.SLOT := SLOT;
END_FUNCTION_BLOCK
