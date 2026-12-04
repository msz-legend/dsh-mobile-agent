// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.min

/**
 * Event-driven wait for a UI condition.
 *
 * The condition is checked synchronously before waiting and after every
 * accessibility event, so an event arriving between check and subscription is
 * not lost. A bounded fallback tick still re-checks for UI changes that do not
 * raise an accessibility event. Timeouts use an injected monotonic clock and
 * always end with one final check, so a match at the deadline wins.
 *
 * Returns Pair(matched, elapsedMs).
 */
internal object WaitUiWatcher {
    const val DEFAULT_FALLBACK_POLL_MS = 500L

    suspend fun waitFor(
        timeoutMs: Long,
        nowMs: () -> Long,
        eventVersion: () -> Long,
        events: Flow<Long>,
        check: () -> Boolean,
        fallbackPollMs: Long = DEFAULT_FALLBACK_POLL_MS
    ): Pair<Boolean, Long> {
        val start = nowMs()
        val deadline = start + timeoutMs.coerceAtLeast(0L)
        if (check()) return true to (nowMs() - start).coerceAtLeast(0L)

        var seen = eventVersion()
        while (true) {
            val remaining = deadline - nowMs()
            if (remaining <= 0L) {
                return check() to (nowMs() - start).coerceAtLeast(0L)
            }
            val waitMs = min(remaining, fallbackPollMs.coerceAtLeast(1L))
            val changed = withTimeoutOrNull(waitMs) {
                events.first { it != seen }
                true
            } ?: false
            if (changed) seen = eventVersion()
            val matched = check()
            val elapsed = (nowMs() - start).coerceAtLeast(0L)
            if (matched || nowMs() >= deadline) return matched to elapsed
        }
    }
}
