// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * S1-b / S10：parseArgs 严格化。取值缺失或非法一律抛 IllegalArgumentException，
 * 绝不静默回落默认值（否则运维以为带了 --token 实际却匿名监听）。
 */
class ShellDaemonArgsTest {
    private val validToken = "ab".repeat(16) // 32 hex chars

    @Test
    fun `port with non numeric value throws`() {
        try {
            ShellDaemonMain.parseArgs(arrayOf("--port", "abc"))
            fail("expected IllegalArgumentException")
        } catch (error: IllegalArgumentException) {
        }
    }

    @Test
    fun `port with missing value throws`() {
        try {
            ShellDaemonMain.parseArgs(arrayOf("--port"))
            fail("expected IllegalArgumentException")
        } catch (error: IllegalArgumentException) {
        }
    }

    @Test
    fun `proto and max connections and idle timeout reject invalid values`() {
        for (args in listOf(
            arrayOf("--proto", "x"),
            arrayOf("--max-connections", "x"),
            arrayOf("--idle-timeout-ms", "x"),
            arrayOf("--idle-timeout-ms", "-1"),
        )) {
            try {
                ShellDaemonMain.parseArgs(args)
                fail("expected IllegalArgumentException for " + args.contentToString())
            } catch (error: IllegalArgumentException) {
            }
        }
    }

    @Test
    fun `token shorter than 32 hex throws`() {
        try {
            ShellDaemonMain.parseArgs(arrayOf("--token", "a".repeat(31)))
            fail("expected IllegalArgumentException")
        } catch (error: IllegalArgumentException) {
        }
    }

    @Test
    fun `token with non hex chars throws`() {
        try {
            ShellDaemonMain.parseArgs(arrayOf("--token", "z".repeat(32)))
            fail("expected IllegalArgumentException")
        } catch (error: IllegalArgumentException) {
        }
    }

    @Test
    fun `valid token parses successfully`() {
        val options = ShellDaemonMain.parseArgs(arrayOf("--token", validToken))
        assertEquals(validToken, options.token)
        assertFalse(options.allowAnonymous)
        assertFalse(options.logRequests)
        assertEquals(30_000, options.idleTimeoutMs)
    }

    @Test
    fun `flag switches take effect`() {
        val options = ShellDaemonMain.parseArgs(
            arrayOf(
                "--allow-anonymous",
                "--log-requests",
                "--idle-timeout-ms", "5000",
                "--port", "12345",
                "--proto", "2",
                "--max-connections", "3",
            ),
        )
        assertTrue(options.allowAnonymous)
        assertTrue(options.logRequests)
        assertEquals(5000, options.idleTimeoutMs)
        assertEquals(12345, options.port)
        assertEquals(2, options.proto)
        assertEquals(3, options.maxConnections)
        assertNull(options.token)
    }

    @Test
    fun `idle timeout zero disables idle timeout`() {
        val options = ShellDaemonMain.parseArgs(arrayOf("--idle-timeout-ms", "0"))
        assertEquals(0, options.idleTimeoutMs)
    }
}