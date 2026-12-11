// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * ShellSecureSettingsAccess 的 JVM 单测：exec/hasChannel 全部注入 fake，
 * 覆盖解析、注入白名单、put 命令串精确断言、回读校验与异常收敛。
 * 纯 JVM，零 android.* 依赖（对齐 A11yKeeperTest 的跑法）。
 */
class ShellSecureSettingsAccessTest {

    private companion object {
        const val COMPONENT = "com.dsh.mobilebridge/com.dsh.mobilebridge.AccessibilityServiceImpl"
        const val OTHER = "com.other.app/com.other.app.OtherService"
        const val GET = "settings get secure enabled_accessibility_services"
        const val PUT = "settings put secure enabled_accessibility_services"
    }

    /** 剧本化 fake 通道：记录每条命令；GET 输出/退出码可控，回读可单独喂不同值。 */
    private class FakeChannel(
        var channelUp: Boolean = true,
        var getExit: Int = 0,
        var putExit: Int = 0,
        var getOutput: String = "null",
        var throwExec: Boolean = false,
        var throwChannel: Boolean = false,
    ) {
        val commands = mutableListOf<String>()

        /** put 之后回读用的输出队列；为空则回读仍用 getOutput。 */
        val readbacks = ArrayDeque<String>()

        fun access(): ShellSecureSettingsAccess = ShellSecureSettingsAccess(
            hasChannel = {
                if (throwChannel) error("channel probe boom")
                channelUp
            },
            exec = { command ->
                commands += command
                if (throwExec) error("exec boom")
                when {
                    command == GET ->
                        ShellExecResult(getExit, readbacks.removeFirstOrNull() ?: getOutput)
                    command.startsWith("$PUT ") -> ShellExecResult(putExit, "")
                    else -> error("unexpected command: $command")
                }
            },
        )
    }

    @Test
    fun `canWrite mirrors channel probe and swallows its failure`() {
        assertTrue(FakeChannel(channelUp = true).access().canWrite())
        assertFalse(FakeChannel(channelUp = false).access().canWrite(), "无通道不得声称可写")
        assertFalse(FakeChannel(throwChannel = true).access().canWrite(), "探测异常必须收敛为 false")
    }

    @Test
    fun `null literal blank and empty outputs parse to empty set`() {
        for (raw in listOf("null", "", "   ", "\r\n")) {
            val channel = FakeChannel(getOutput = raw)
            assertEquals(emptySet(), channel.access().enabledServices(), "raw=${raw.escape()}")
            assertEquals(listOf(GET), channel.commands, "raw=${raw.escape()}")
        }
    }

    @Test
    fun `colon separated components are trimmed with blanks dropped`() {
        val channel = FakeChannel(getOutput = " $COMPONENT : $OTHER :: \n")
        assertEquals(setOf(COMPONENT, OTHER), channel.access().enabledServices())
    }

    @Test
    fun `get with nonzero exit yields null read-failure not empty`() {
        // 读失败必须与「确认真空」区分，否则 keeper 会按空集全量覆盖写掉用户其它无障碍服务。
        val channel = FakeChannel(getExit = 1, getOutput = COMPONENT)
        assertNull(channel.access().enabledServices())
    }

    @Test
    fun `enabledServices converges exec exception to null read-failure`() {
        val channel = FakeChannel(throwExec = true)
        assertNull(channel.access().enabledServices())
    }

    @Test
    fun `write issues exact sorted put then verifies by readback`() {
        val channel = FakeChannel(getOutput = "$COMPONENT:$OTHER")
        // 传入乱序集合，落盘串必须是排序后的冒号连接。
        assertTrue(channel.access().setEnabledServices(setOf(OTHER, COMPONENT)))
        assertEquals(listOf("$PUT $COMPONENT:$OTHER", GET), channel.commands)
    }

    @Test
    fun `empty set writes null literal to delete the key`() {
        val channel = FakeChannel(getOutput = "null")
        assertTrue(channel.access().setEnabledServices(emptySet()))
        assertEquals(listOf("$PUT null", GET), channel.commands)
    }

    @Test
    fun `readback mismatch fails the write even when put exited zero`() {
        // put 假成功但系统里根本不是我们写的值（ROM 静默吞写 / 并发覆盖）。
        val channel = FakeChannel(getOutput = "$COMPONENT:$OTHER")
        channel.readbacks += "com.something.else/com.something.else.Svc"
        assertFalse(channel.access().setEnabledServices(setOf(COMPONENT, OTHER)))
        assertEquals(2, channel.commands.size)
    }

    @Test
    fun `put with nonzero exit fails without reading back`() {
        val channel = FakeChannel(putExit = 1)
        assertFalse(channel.access().setEnabledServices(setOf(COMPONENT)))
        assertEquals(listOf("$PUT $COMPONENT"), channel.commands)
    }

    @Test
    fun `readback with nonzero exit fails the write`() {
        val channel = FakeChannel(getOutput = "$COMPONENT:$OTHER")
        channel.getExit = 1 // 首条命令是 put（不看 getExit），回读 GET 才撞上非零退出。
        assertFalse(channel.access().setEnabledServices(setOf(COMPONENT, OTHER)))
    }

    @Test
    fun `setEnabledServices converges exec exception to false`() {
        val channel = FakeChannel(throwExec = true)
        assertFalse(channel.access().setEnabledServices(setOf(COMPONENT)))
        assertEquals(1, channel.commands.size)
    }

    @Test
    fun `shell metacharacter and malformed names are rejected with zero exec`() {
        val rejected = listOf(
            "bad name/com.X", // 空格
            "bad\$name/com.X", // $
            "evil;rm -rf/com.X", // ; 与空格
            "x/com.\"quoted\".Svc", // 双引号
            "x/com.'single'.Svc", // 单引号
            "com.a/com.B\$(id)", // 命令替换
            "com.a/com.C`tick`", // 反引号
            "a..b/com.X", // 包名空段（点号滥用）
            "com.a/com..B", // 类名空段
            "com.a./com.A", // 包名尾点
            "1com.dsh/com.X", // 数字开头
            "com.a//com.B", // 空类名
            "com.a/com.B ", // 尾随空格
            "", // 空串
            "pkg/../../etc/shadow", // 路径穿越
            "pkg/Svc&sleep 5", // &
            "pkg/Svc|cat", // 管道
            "pkg/Svc\ninject", // 换行
        )
        for (name in rejected) {
            val channel = FakeChannel()
            assertFalse(
                channel.access().setEnabledServices(setOf(name)),
                "name=${name.escape()} 必须被白名单拒绝",
            )
            assertEquals(0, channel.commands.size, "name=${name.escape()} 不得产生任何 exec")
        }
    }

    @Test
    fun `one illegal name in the set rejects the whole write`() {
        val channel = FakeChannel()
        assertFalse(channel.access().setEnabledServices(setOf(COMPONENT, "bad\$name/com.X")))
        assertEquals(0, channel.commands.size)
    }

    @Test
    fun `real self and relative class names pass the whitelist`() {
        val accepted = listOf(
            COMPONENT, // 包名/服务类全名：keeper 实际要写的东西
            OTHER,
            "com.a/Short_1",
            "pkg/.Svc", // Settings.Secure 里出现过的相对类名
            "singleSegment", // 无斜杠的裸包名也合法存在
        )
        for (name in accepted) {
            val channel = FakeChannel(getOutput = name)
            assertTrue(channel.access().setEnabledServices(setOf(name)), "name=$name")
        }
    }

    /** 断言消息里把不可打印字符现形，失败时能直接看出测的是哪个串。 */
    private fun String.escape(): String =
        map { if (it.isISOControl()) "\\u%04x".format(it.code) else it.toString() }.joinToString("")
}
