// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class WaitUiWatcherTest {

    @Test
    fun `already matched returns immediately with zero timeout`() = runTest {
        val events = MutableStateFlow(0L)
        var checks = 0
        val (matched, elapsed) = WaitUiWatcher.waitFor(
            timeoutMs = 0L,
            nowMs = { 100L },
            eventVersion = { events.value },
            events = events,
            check = { checks++; true }
        )
        assertTrue(matched)
        assertEquals(0L, elapsed)
        assertEquals(1, checks)
    }

    @Test
    fun `accessibility event wakes waiter`() = runTest {
        val events = MutableStateFlow(0L)
        var now = 1_000L
        var matched = false
        val deferred = async {
            WaitUiWatcher.waitFor(
                timeoutMs = 5_000L,
                nowMs = { now },
                eventVersion = { events.value },
                events = events,
                check = { matched },
                fallbackPollMs = 10_000L
            )
        }
        runCurrent()
        matched = true
        events.value = 1L
        runCurrent()
        val (result, elapsed) = deferred.await()
        assertTrue(result)
        assertEquals(0L, elapsed)
    }

    @Test
    fun `fallback tick rechecks without accessibility event`() = runTest {
        val events = MutableStateFlow(0L)
        var now = 0L
        var matched = false
        val deferred = async {
            WaitUiWatcher.waitFor(
                timeoutMs = 1_000L,
                nowMs = { now },
                eventVersion = { events.value },
                events = events,
                check = { matched },
                fallbackPollMs = 100L
            )
        }
        runCurrent()
        matched = true
        now = 100L
        advanceTimeBy(100L)
        runCurrent()
        assertTrue(deferred.await().first)
    }

    @Test
    fun `timeout returns unmatched after full duration`() = runTest {
        val events = MutableStateFlow(0L)
        var now = 500L
        var checks = 0
        val deferred = async {
            WaitUiWatcher.waitFor(
                timeoutMs = 1_000L,
                nowMs = { now },
                eventVersion = { events.value },
                events = events,
                check = { checks++; false },
                fallbackPollMs = 10_000L
            )
        }
        runCurrent()
        assertEquals(1, checks)
        now = 1_500L
        advanceTimeBy(1_000L)
        runCurrent()
        val (matched, elapsed) = deferred.await()
        assertFalse(matched)
        assertEquals(1_000L, elapsed)
        assertEquals(2, checks)
    }

    @Test
    fun `match at deadline wins`() = runTest {
        val events = MutableStateFlow(0L)
        var now = 0L
        var matched = false
        val deferred = async {
            WaitUiWatcher.waitFor(
                timeoutMs = 1_000L,
                nowMs = { now },
                eventVersion = { events.value },
                events = events,
                check = { matched },
                fallbackPollMs = 10_000L
            )
        }
        runCurrent()
        matched = true
        now = 1_000L
        advanceTimeBy(1_000L)
        runCurrent()
        assertTrue(deferred.await().first)
    }
}
