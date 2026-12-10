// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DaemonLaunchSpecTest {
    private val token = "a".repeat(64)

    @Test
    fun buildsHttpsLikeLaunchCommand() {
        val cmd = DaemonLaunchSpec.buildShellCommand("/data/local/tmp/dsh-shell-daemon.jar", 43110, token, logRequests = true)
        assertEquals(
            "setsid sh -c '" +
                "CLASSPATH=/data/local/tmp/dsh-shell-daemon.jar app_process /system/bin " +
                "com.dsh.mobilebridge.shelldaemon.ShellDaemonMain --port 43110 --token $token --log-requests </dev/null >/dev/null 2>&1" +
                "' &",
            cmd,
        )
        assertEquals(2, cmd.count { it == '\'' }) // 只有一对单引号，无注入面
    }

    @Test
    fun anonymousLaunchOmitsTokenFlag() {
        val cmd = DaemonLaunchSpec.buildShellCommand("/data/local/tmp/x.jar", 43110, null, allowAnonymous = true)
        assertTrue(cmd.contains("--allow-anonymous"))
        assertFalse(cmd.contains("--token"))
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsTokenWithoutAnonymous() {
        DaemonLaunchSpec.buildShellCommand("/data/local/tmp/x.jar", 43110, null, allowAnonymous = false)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsUppercaseToken() {
        DaemonLaunchSpec.buildShellCommand("/data/local/tmp/x.jar", 43110, token.uppercase())
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsShortToken() {
        DaemonLaunchSpec.buildShellCommand("/data/local/tmp/x.jar", 43110, "a".repeat(31))
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsShellMetacharactersInJarPath() {
        DaemonLaunchSpec.buildShellCommand("/data/local/tmp/x.jar;rm -rf /", 43110, token)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsRelativeJarPath() {
        DaemonLaunchSpec.buildShellCommand("data/local/tmp/x.jar", 43110, token)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsPortOutOfRange() {
        DaemonLaunchSpec.buildShellCommand("/data/local/tmp/x.jar", 0, token)
    }

    @Test
    fun tokenValidation() {
        assertTrue(DaemonLaunchSpec.isValidToken(token))
        assertTrue(DaemonLaunchSpec.isValidToken("b".repeat(128)))
        assertFalse(DaemonLaunchSpec.isValidToken("b".repeat(129)))
        assertFalse(DaemonLaunchSpec.isValidToken(token.uppercase()))
        assertFalse(DaemonLaunchSpec.isValidToken(null))
    }

    @Test
    fun generatedTokenIsLowercaseHex64() {
        val generated = DaemonLaunchSpec.randomToken()
        assertEquals(64, generated.length)
        assertTrue(generated.matches(Regex("^[0-9a-f]{64}$")))
        assertTrue(DaemonLaunchSpec.isValidToken(generated))
    }
}
