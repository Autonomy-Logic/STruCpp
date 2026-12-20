// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2026 Autonomy®
// This file is part of the STruC++ Runtime Library and is covered by the
// STruC++ Runtime Library Exception. See COPYING.RUNTIME for details.
/**
 * STruC++ Runtime - Sequential Function Chart types
 *
 * SFC_STEP and SFC_ACTION are types of the language, known to the compiler
 * without a declaration. Member names follow the compiler's member mangling:
 * the IEC member `_X` is `_X_` here, because C libraries define `_X` as a macro.
 */

#pragma once

#include "iec_types.hpp"
#include "iec_var.hpp"

namespace strucpp {

/** A step. X: active in this cycle. T: time since activation. _X: active in the next cycle. */
struct SFC_STEP {
    IEC_BOOL X{};
    IEC_TIME T{};
    IEC_BOOL _X_{};
    IEC_TIME _T{};
    IEC_BOOL _FIRST{};
};

using IEC_SFC_STEP = SFC_STEP;

/** The state of an action. X: executed in this cycle. _X: active. The rest serves the stored qualifiers. */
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
