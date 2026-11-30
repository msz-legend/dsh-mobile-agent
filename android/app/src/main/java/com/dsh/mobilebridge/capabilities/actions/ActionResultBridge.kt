// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities.actions

import com.dsh.mobilebridge.control.ActionResult
import com.dsh.mobilebridge.capabilities.CapResult

/** Map the legacy ActionResult (same result frame channel) into the capability result type. */
internal fun ActionResult.toCapResult(): CapResult = when (this) {
    is ActionResult.Ok -> CapResult.Ok(data)
    is ActionResult.Fail -> CapResult.Fail(code, message)
}
