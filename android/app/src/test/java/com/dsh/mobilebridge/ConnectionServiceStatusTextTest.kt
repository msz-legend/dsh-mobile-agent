// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import com.dsh.mobilebridge.control.WebSocketManager
import org.junit.Assert.assertEquals
import org.junit.Test

/** B-4：断线/重连时前台保活通知正文不再谎称「已连接」。 */
class ConnectionServiceStatusTextTest {
    @Test
    fun connectedUsesDefaultConnectedText() {
        assertEquals(
            R.string.notification_text,
            ConnectionService.statusTextFor(WebSocketManager.ConnectionStatus.CONNECTED),
        )
    }

    @Test
    fun disconnectedUsesDedicatedText() {
        assertEquals(
            R.string.notification_disconnected,
            ConnectionService.statusTextFor(WebSocketManager.ConnectionStatus.DISCONNECTED),
        )
    }

    @Test
    fun connectingAndReconnectingShareReconnectingText() {
        assertEquals(
            R.string.notification_reconnecting,
            ConnectionService.statusTextFor(WebSocketManager.ConnectionStatus.CONNECTING),
        )
        assertEquals(
            R.string.notification_reconnecting,
            ConnectionService.statusTextFor(WebSocketManager.ConnectionStatus.RECONNECTING),
        )
    }
}
