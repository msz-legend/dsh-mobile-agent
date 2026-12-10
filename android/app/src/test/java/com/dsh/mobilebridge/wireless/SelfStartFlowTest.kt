// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SelfStartFlowTest {
    private val token = "c".repeat(64)
    private val endpoint = PairingEndpoint("192.168.0.111", 37123)

    private class FakeTransport : WirelessAdbTransport {
        val calls = mutableListOf<String>()
        var pairError: String? = null
        var connectError: String? = null
        var launchCommand: String? = null
        var launchError: String? = null
        var probeResults = mutableListOf(false, false, true)
        var closed = false

        override fun pair(endpoint: PairingEndpoint, pairingCode: String): String? {
            calls += "pair"
            lastCommand = "pair:" + endpoint
            return pairError
        }

        var lastCommand: String? = null

        override fun connect(): String? {
            calls += "connect"
            return connectError
        }

        var connectLegacyError: String? = null

        override fun connectLegacy(host: String, port: Int): String? {
            calls += "connectLegacy:$host:$port"
            return connectLegacyError
        }

        override fun launchDaemon(command: String): String? {
            calls += "launch"
            launchCommand = command
            return launchError
        }

        override fun probeDaemon(port: Int, token: String?): Boolean {
            calls += "probe"
            return probeResults.removeFirstOrNull() ?: false
        }

        override fun close() {
            closed = true
        }
    }

    @Test
    fun happyPathPairsConnectsLaunchesAndProbes() {
        val transport = FakeTransport()
        val flow = SelfStartFlow(transport, sleepMs = {}, probeAttempts = 3, probeIntervalMs = 0)
        val result = flow.run(endpoint, "123456", token = token)

        assertEquals(SelfStartResult.Ready(DaemonLaunchSpec.DEFAULT_DAEMON_PORT, token), result)
        assertEquals(listOf("pair", "connect", "launch", "probe", "probe", "probe"), transport.calls)
        assertTrue(transport.launchCommand!!.contains("--token $token"))
        assertTrue(transport.closed)
    }

    @Test
    fun invalidPairingCodeFailsBeforeAnyTransportCall() {
        val transport = FakeTransport()
        val flow = SelfStartFlow(transport, sleepMs = {})
        val result = flow.run(endpoint, "12345", token = token)

        assertEquals(SelfStartResult.Failed("validate", "配对码必须是 6 位数字"), result)
        assertTrue(transport.calls.isEmpty())
        assertTrue(transport.closed)
    }

    @Test
    fun invalidTokenFailsBeforeAnyTransportCall() {
        val transport = FakeTransport()
        val flow = SelfStartFlow(transport, sleepMs = {})
        val result = flow.run(endpoint, "123456", token = "TOKEN")

        assertEquals(SelfStartResult.Failed("validate", "daemon token 非法"), result)
        assertTrue(transport.calls.isEmpty())
    }

    @Test
    fun pairingFailureShortCircuits() {
        val transport = FakeTransport().apply { pairError = "pairing rejected" }
        val flow = SelfStartFlow(transport, sleepMs = {})
        val result = flow.run(endpoint, "123456", token = token)

        assertEquals(SelfStartResult.Failed("pairing", "pairing rejected"), result)
        assertEquals(listOf("pair"), transport.calls)
        assertTrue(transport.closed)
    }

    @Test
    fun connectFailureShortCircuits() {
        val transport = FakeTransport().apply { connectError = "mDNS timeout" }
        val flow = SelfStartFlow(transport, sleepMs = {})
        val result = flow.run(endpoint, "123456", token = token)

        assertEquals(SelfStartResult.Failed("connect", "mDNS timeout"), result)
        assertEquals(listOf("pair", "connect"), transport.calls)
    }

    @Test
    fun launchFailureShortCircuits() {
        val transport = FakeTransport().apply { launchError = "shell stream closed" }
        val flow = SelfStartFlow(transport, sleepMs = {})
        val result = flow.run(endpoint, "123456", token = token)

        assertEquals(SelfStartResult.Failed("launch", "shell stream closed"), result)
        assertEquals(listOf("pair", "connect", "launch"), transport.calls)
        assertTrue(transport.closed)
    }

    @Test
    fun legacyHappyPathSkipsPairing() {
        val transport = FakeTransport()
        val flow = SelfStartFlow(transport, sleepMs = {}, probeAttempts = 3, probeIntervalMs = 0)
        val result = flow.runLegacy("127.0.0.1", 5555, token = token)

        assertEquals(SelfStartResult.Ready(DaemonLaunchSpec.DEFAULT_DAEMON_PORT, token), result)
        assertEquals(listOf("connectLegacy:127.0.0.1:5555", "launch", "probe", "probe", "probe"), transport.calls)
        assertTrue(transport.launchCommand!!.contains("--token $token"))
        assertTrue(transport.closed)
    }

    @Test
    fun legacyInvalidHostFailsBeforeAnyTransportCall() {
        val transport = FakeTransport()
        val flow = SelfStartFlow(transport, sleepMs = {})
        val result = flow.runLegacy("127.0.0.1:5555", 5555, token = token)

        assertEquals(SelfStartResult.Failed("validate", "主机名/IP 非法"), result)
        assertTrue(transport.calls.isEmpty())
    }

    @Test
    fun legacyConnectFailureShortCircuits() {
        val transport = FakeTransport().apply { connectLegacyError = "connection refused" }
        val flow = SelfStartFlow(transport, sleepMs = {})
        val result = flow.runLegacy("127.0.0.1", 5555, token = token)

        assertEquals(SelfStartResult.Failed("connect", "connection refused"), result)
        assertEquals(listOf("connectLegacy:127.0.0.1:5555"), transport.calls)
    }

    @Test
    fun probeTimeoutReportsStage() {
        val transport = FakeTransport().apply { probeResults = mutableListOf(false, false, false) }
        val flow = SelfStartFlow(transport, sleepMs = {}, probeAttempts = 3)
        val result = flow.run(endpoint, "123456", token = token)

        assertEquals("probe", (result as SelfStartResult.Failed).stage)
        assertTrue(result.message.contains("43110"))
        assertTrue(transport.closed)
    }

    @Test
    fun exceptionsAreReportedAsTransportFailures() {
        val transport = object : WirelessAdbTransport {
            override fun pair(endpoint: PairingEndpoint, pairingCode: String): String? = throw IllegalStateException("boom")
            override fun connect(): String? = null
            override fun connectLegacy(host: String, port: Int): String? = null
            override fun launchDaemon(command: String): String? = null
            override fun probeDaemon(port: Int, token: String?): Boolean = false
            override fun close() {}
        }
        val flow = SelfStartFlow(transport, sleepMs = {})
        val result = flow.run(endpoint, "123456", token = token)

        assertEquals(SelfStartResult.Failed("transport", "boom"), result)
    }
}