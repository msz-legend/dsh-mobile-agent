// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import com.dsh.mobilebridge.control.WebSocketManager
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 主通道恢复后的去留契约：HTTP 探测连续成功 ≠ 值得整页 reload。
 *
 * 恢复成功只清除主通道冷却；当前连接健康（CONNECTED）就留在当前通道，
 * 下次真实需要选路时 RouteSelector 自然会按 rank 选回主通道；
 * 只有当前连接已断开/重连中时才立即回切，避免备份通道死了卡在备份。
 */
class PrimaryRecoveryPolicyTest {

    @Test
    fun `healthy connection stays on current channel`() {
        assertTrue(
            ConnectionController.shouldStayOnCurrentAfterRecovery(WebSocketManager.ConnectionStatus.CONNECTED),
        )
    }

    @Test
    fun `non-connected connection switches back to primary`() {
        assertFalse(
            ConnectionController.shouldStayOnCurrentAfterRecovery(WebSocketManager.ConnectionStatus.DISCONNECTED),
        )
        assertFalse(
            ConnectionController.shouldStayOnCurrentAfterRecovery(WebSocketManager.ConnectionStatus.RECONNECTING),
        )
        assertFalse(
            ConnectionController.shouldStayOnCurrentAfterRecovery(WebSocketManager.ConnectionStatus.CONNECTING),
        )
    }
}
