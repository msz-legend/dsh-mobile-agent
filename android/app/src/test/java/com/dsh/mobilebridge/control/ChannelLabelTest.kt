// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.junit.Assert.assertEquals
import org.junit.Test

class ChannelLabelTest {
    @Test
    fun `channel label covers public backup`() {
        assertEquals("公网", ChannelLabel.shortLabel("primary"))
        assertEquals("Tailscale", ChannelLabel.shortLabel("tailscale"))
        assertEquals("备用公网", ChannelLabel.shortLabel("public-backup"))
        assertEquals("局域网", ChannelLabel.shortLabel("lan"))
        assertEquals("未知通道", ChannelLabel.shortLabel("other"))
    }

    @Test
    fun `current channel label finds public backup`() {
        val channels = listOf(
            Channel("primary", "主通道", "primary", "https://dsh.example"),
            Channel("public-backup", "备用公网通道", "public-backup", "https://backup.example"),
            Channel("lan", "局域网", "lan", "http://192.168.0.109:8787"),
        )
        assertEquals("备用公网", ChannelLabel.forCurrent(channels, "https://backup.example/"))
    }
}
