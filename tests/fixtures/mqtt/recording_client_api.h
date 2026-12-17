// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * A recording client API (openplc_mqtt.h) for the MQTT library's g++ tests. openplc_mqtt_client_poll hands out
 * slot 3 while enabled and releases it to 0 when disabled; a started job stays busy. Each publish start and job poll
 * is recorded with the slot, and each publish start with the topic and payload lengths it received. Each subscribe
 * start is counted and hands out the next handle; openplc_mqtt_subscription_poll records the handle it polls and
 * answers what the test scripts, and so does openplc_mqtt_receive_pop.
 */
#pragma once

#include <cstddef>
#include <cstdint>
#include <cstdio>

#include "openplc_mqtt.h"

namespace recording_client_api {

/** Calls recorded per operation; later calls are counted but not recorded. */
constexpr int kMaxCalls = 8;

/** The slot of each openplc_mqtt_publish_start call. */
long long publish_slots[kMaxCalls];
/** The topic length of each openplc_mqtt_publish_start call. */
long long publish_topic_lengths[kMaxCalls];
/** The payload length of each openplc_mqtt_publish_start call. */
long long publish_payload_lengths[kMaxCalls];
/** Number of openplc_mqtt_publish_start calls recorded. */
int publish_count = 0;

/** The slot of each openplc_mqtt_job_poll call. */
long long poll_slots[kMaxCalls];
/** Number of openplc_mqtt_job_poll calls recorded. */
int poll_count = 0;

/** Number of openplc_mqtt_subscribe_start calls; the n-th call hands out handle n. */
int subscribe_count = 0;

/** The handle of each openplc_mqtt_subscription_poll call. */
long long subscription_poll_subs[kMaxCalls];
/** Number of openplc_mqtt_subscription_poll calls. */
int subscription_poll_count = 0;

/** The code openplc_mqtt_subscription_poll returns. */
openplc_mqtt_err subscription_poll_err = OPENPLC_MQTT_ERR_OK;
/** The subscribed flag openplc_mqtt_subscription_poll reports. */
bool subscription_subscribed = false;
/** The lost count openplc_mqtt_subscription_poll reports. */
uint32_t subscription_lost_count = 0;

/** What openplc_mqtt_receive_pop returns: 0 for no message, or a negative error code. */
int receive_pop_result = 0;

/** Prints `"name":[v0,v1,...]` for the first `count` values. */
inline void print_list(const char *name, const long long *values, int count) {
    std::printf("\"%s\":[", name);
    for (int i = 0; i < count && i < kMaxCalls; i++) std::printf("%s%lld", i ? "," : "", values[i]);
    std::printf("]");
}

}

extern "C" {

/** Takes slot 3 while enabled and releases it when disabled; always connected while enabled. */
openplc_mqtt_err openplc_mqtt_client_poll(uint8_t *slot, const openplc_mqtt_client_config *, bool enable,
                                          openplc_mqtt_client_status *status_out) {
    if (enable) {
        if (*slot == 0) *slot = 3;
        status_out->connected = true;
    } else {
        *slot = 0;
    }
    return OPENPLC_MQTT_ERR_OK;
}

/** Records the slot, topic length and payload length, and returns job 7. */
openplc_mqtt_err openplc_mqtt_publish_start(uint8_t slot, const char *, size_t topic_len, const uint8_t *,
                                            size_t payload_len, uint8_t, bool, uint16_t *job_out) {
    if (recording_client_api::publish_count < recording_client_api::kMaxCalls) {
        recording_client_api::publish_slots[recording_client_api::publish_count] = slot;
        recording_client_api::publish_topic_lengths[recording_client_api::publish_count] =
            static_cast<long long>(topic_len);
        recording_client_api::publish_payload_lengths[recording_client_api::publish_count] =
            static_cast<long long>(payload_len);
    }
    recording_client_api::publish_count++;
    *job_out = 7;
    return OPENPLC_MQTT_ERR_OK;
}

/** Counts the call and accepts the subscription, the n-th call as handle n. */
openplc_mqtt_err openplc_mqtt_subscribe_start(uint8_t, const char *, size_t, uint8_t, uint8_t *sub_out) {
    recording_client_api::subscribe_count++;
    *sub_out = static_cast<uint8_t>(recording_client_api::subscribe_count);
    return OPENPLC_MQTT_ERR_OK;
}

/** Accepts every unsubscribe as job 7. */
openplc_mqtt_err openplc_mqtt_unsubscribe_start(uint8_t, const char *, size_t, uint16_t *job_out) {
    *job_out = 7;
    return OPENPLC_MQTT_ERR_OK;
}

/** Records the slot and reports the job busy. */
openplc_mqtt_err openplc_mqtt_job_poll(uint8_t slot, uint16_t, openplc_mqtt_job_status *status_out) {
    if (recording_client_api::poll_count < recording_client_api::kMaxCalls)
        recording_client_api::poll_slots[recording_client_api::poll_count] = slot;
    recording_client_api::poll_count++;
    status_out->busy = true;
    return OPENPLC_MQTT_ERR_OK;
}

/**
 * Records the handle, reports the scripted subscribed flag and lost count, and returns the scripted code; by default
 * not yet subscribed, nothing lost and OK.
 */
openplc_mqtt_err openplc_mqtt_subscription_poll(uint8_t, uint8_t sub, openplc_mqtt_subscription_status *status_out) {
    if (recording_client_api::subscription_poll_count < recording_client_api::kMaxCalls)
        recording_client_api::subscription_poll_subs[recording_client_api::subscription_poll_count] = sub;
    recording_client_api::subscription_poll_count++;
    status_out->subscribed = recording_client_api::subscription_subscribed;
    status_out->lost_count = recording_client_api::subscription_lost_count;
    return recording_client_api::subscription_poll_err;
}

/** Hands over no message and returns the scripted result, 0 by default. */
int openplc_mqtt_receive_pop(uint8_t, uint8_t, char *, size_t, size_t *, uint8_t *, size_t, size_t *) {
    return recording_client_api::receive_pop_result;
}

}
