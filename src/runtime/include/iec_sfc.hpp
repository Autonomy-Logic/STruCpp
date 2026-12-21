// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2026 Autonomy®
// This file is part of the STruC++ Runtime Library and is covered by the
// STruC++ Runtime Library Exception. See COPYING.RUNTIME for details.
/**
 * STruC++ Runtime - Sequential Function Chart types
 *
 * Built-in SFC_STEP and SFC_ACTION. Member `_X` is mangled to `_X_` (a ctype.h
 * macro).
 */

#pragma once

#include "iec_types.hpp"
#include "iec_var.hpp"

namespace strucpp {

/** Step. X: active this cycle; T: time since activation; _X: active next cycle; _TQ: first active cycle clock. */
struct SFC_STEP {
    IEC_BOOL X{};
    IEC_TIME T{};
    IEC_BOOL _X_{};
    IEC_TIME _T{};
    IEC_BOOL _FIRST{};
    IEC_TIME _TQ{};
};

using IEC_SFC_STEP = SFC_STEP;

/** Action state. X: executed this cycle; _X: active; other members: stored-qualifier state. */
struct SFC_ACTION {
    IEC_BOOL X{};
    IEC_BOOL _X_{};
    IEC_BOOL _STORED{};
    IEC_BOOL _SD{};
    IEC_BOOL _SL{};
    IEC_TIME _SD_T{};
    IEC_TIME _SL_T{};
};

using IEC_SFC_ACTION = SFC_ACTION;

}  // namespace strucpp
