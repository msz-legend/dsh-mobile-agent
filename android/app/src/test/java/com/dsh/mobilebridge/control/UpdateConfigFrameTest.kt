// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** update_config 配置帧的解析契约：合法列表通过，非法输入 fail-closed 丢弃。 */
class UpdateConfigFrameTest {
    @Test
    fun `valid update config parses to package list`() {
        val json =
            """{"type":"update_config","config":"notification_content_packages",""" +
                """"packages":["com.taobao.idlefish","com.coloros.alarmclock"]}"""
        val parsed = FrameCodec.parseText(json)
        assertTrue(parsed is FrameCodec.ParsedFrame.UpdateConfig)
        assertEquals(listOf("com.taobao.idlefish", "com.coloros.alarmclock"), parsed.packages)
    }

    @Test
    fun `invalid update config frames are dropped as unknown`() {
        // 未知配置名
        assertTrue(FrameCodec.parseText("""{"type":"update_config","config":"other","packages":["com.a.b"]}""") is FrameCodec.ParsedFrame.Unknown)
        // 包名形状非法
        assertTrue(FrameCodec.parseText("""{"type":"update_config","config":"notification_content_packages","packages":["bad pkg"]}""") is FrameCodec.ParsedFrame.Unknown)
        // 空列表
        assertTrue(FrameCodec.parseText("""{"type":"update_config","config":"notification_content_packages","packages":[]}""") is FrameCodec.ParsedFrame.Unknown)
        // packages 缺失或非数组
        assertTrue(FrameCodec.parseText("""{"type":"update_config","config":"notification_content_packages"}""") is FrameCodec.ParsedFrame.Unknown)
        assertTrue(FrameCodec.parseText("""{"type":"update_config","config":"notification_content_packages","packages":"x"}""") is FrameCodec.ParsedFrame.Unknown)
    }
}
