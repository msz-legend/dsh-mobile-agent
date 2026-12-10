// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PairingInputTest {

    @Test
    fun isHostAcceptsIpv4AndHostnameRejectsPortAndShellChars() {
        assertTrue(PairingInput.isHost("127.0.0.1"))
        assertTrue(PairingInput.isHost("phone.local"))
        assertFalse(PairingInput.isHost("127.0.0.1:5555"))
        assertFalse(PairingInput.isHost("::1"))
        assertFalse(PairingInput.isHost("a;rm -rf /"))
        assertFalse(PairingInput.isHost(null))
    }
    @Test
    fun parsesIpv4WithPort() {
        val ep = PairingInput.parseEndpoint(" 192.168.0.111:37123 ")
        assertEquals(PairingEndpoint("192.168.0.111", 37123), ep)
    }

    @Test
    fun parsesHostname() {
        val ep = PairingInput.parseEndpoint("adb-host_1.local:1")
        assertEquals(PairingEndpoint("adb-host_1.local", 1), ep)
    }

    @Test
    fun rejectsMissingPort() {
        assertNull(PairingInput.parseEndpoint("192.168.0.111"))
        assertNull(PairingInput.parseEndpoint("192.168.0.111:"))
        assertNull(PairingInput.parseEndpoint(":5555"))
    }

    @Test
    fun rejectsPortOutOfRangeOrNonNumeric() {
        assertNull(PairingInput.parseEndpoint("192.168.0.111:0"))
        assertNull(PairingInput.parseEndpoint("192.168.0.111:65536"))
        assertNull(PairingInput.parseEndpoint("192.168.0.111:12a"))
        assertNull(PairingInput.parseEndpoint("192.168.0.111:-1"))
    }

    @Test
    fun rejectsShellMetacharactersAndIpv6() {
        assertNull(PairingInput.parseEndpoint("192.168.0.111;rm -rf /:5555"))
        assertNull(PairingInput.parseEndpoint("192.168.0.111:5555;ls"))
        assertNull(PairingInput.parseEndpoint("fe80::1:5555"))
        assertNull(PairingInput.parseEndpoint("host name:5555"))
    }

    @Test
    fun rejectsEmptyAndOverlong() {
        assertNull(PairingInput.parseEndpoint(null))
        assertNull(PairingInput.parseEndpoint("   "))
        assertNull(PairingInput.parseEndpoint("h".repeat(129) + ":1"))
    }

    @Test
    fun pairingCodeIsSixDigitsOnly() {
        assertTrue(PairingInput.isPairingCode("123456"))
        assertTrue(PairingInput.isPairingCode(" 654321 "))
        assertFalse(PairingInput.isPairingCode("12345"))
        assertFalse(PairingInput.isPairingCode("1234567"))
        assertFalse(PairingInput.isPairingCode("12345a"))
        assertFalse(PairingInput.isPairingCode(null))
    }
}