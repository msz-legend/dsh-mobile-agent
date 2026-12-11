// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * 无障碍服务自动恢复状态机的 JVM 单测。
 *
 * 这里刻意只用 FakeSecureSettingsAccess + 可控时钟：A11yKeeper 核心零 Android 依赖，
 * 所以能在 isReturnDefaultValues=true 的 mockable android.jar 下完整跑，不受 Stub! 影响。
 * 时间全部用可推进的 now，不用真实 sleep，测试稳定且瞬时完成。
 */
class A11yKeeperTest {

    private companion object {
        const val COMPONENT = "com.dsh.mobilebridge/com.dsh.mobilebridge.AccessibilityServiceImpl"
    }

    /** 可控时钟：now 手动推进，sleeps 记录 Rebound 请求的间隔（不真的阻塞）。 */
    private class Clock(var now: Long = 0L) {
        val sleeps = mutableListOf<Long>()
    }

    /** 写失败开关 + 写历史，让断言不依赖任何 Android API。 */
    private class FakeAccess(
        var granted: Boolean = true,
        var services: MutableSet<String> = mutableSetOf(),
        var writeFails: Boolean = false,
        var readFails: Boolean = false,
    ) : SecureSettingsAccess {
        val writes = mutableListOf<Set<String>>()

        override fun canWrite(): Boolean = granted
        override fun enabledServices(): Set<String>? = if (readFails) null else services.toSet()

        override fun setEnabledServices(services: Set<String>): Boolean {
            writes += services.toSet()
            if (writeFails) return false
            this.services = services.toMutableSet()
            return true
        }
    }

    private fun newKeeper(clock: Clock, access: FakeAccess) = A11yKeeper(
        COMPONENT,
        access,
        { clock.now },
        { clock.sleeps += it },
    )

    @Test
    fun `backoffMs doubles from five seconds and caps at ten minutes`() {
        val expected = mapOf(
            1 to 5_000L,
            2 to 10_000L,
            3 to 20_000L,
            4 to 40_000L,
            5 to 80_000L,
            6 to 160_000L,
            7 to 320_000L,
            8 to 600_000L,
            9 to 600_000L,
            64 to 600_000L,
        )
        expected.forEach { (attempt, ms) ->
            assertEquals(ms, A11yKeeperPlan.backoffMs(attempt), "attempt=$attempt")
        }
        // 0 表示还没失败过，不应产生任何等待。
        assertEquals(0L, A11yKeeperPlan.backoffMs(0))
    }

    @Test
    fun `read failure skips round and never overwrites with empty`() {
        // 核心安全属性：读失败(null) ≠ 确认真空(∅)。若混同，decide 会 Repaired(∅+component)
        // 全量覆盖 Settings.Secure，抹掉用户其它无障碍服务。
        val clock = Clock(1_000L)
        val access = FakeAccess(granted = true, services = mutableSetOf("com.other/com.other.X"), readFails = true)
        val keeper = newKeeper(clock, access)
        // 即便处于「服务没连上」这个最激进的状态，也不许写。
        keeper.onDisconnected()

        val result = keeper.check()

        assertTrue(result.action is KeeperAction.Skipped, "实际=${result.action}")
        assertEquals("read_failed", (result.action as KeeperAction.Skipped).reason)
        assertEquals(0, access.writes.size, "读失败轮必须零写入")
        // 读失败不是写失败：不得推进退避/失败计数（通道恢复后应立即可以工作）。
        val ok = FakeAccess(granted = true, services = mutableSetOf("com.other/com.other.X"), readFails = true)
        val keeper2 = newKeeper(clock, ok).apply { onDisconnected() }
        val first = keeper2.check()
        assertTrue(first.action is KeeperAction.Skipped, "首次读失败应跳过，实际=${first.action}")
        ok.readFails = false
        val after = keeper2.check()
        assertTrue(after.action is KeeperAction.Repaired, "通道恢复后应立即补写，实际=${after.action}")
    }

    @Test
    fun `missing write permission yields NeedPermission and never writes`() {
        val clock = Clock(1_000L)
        val access = FakeAccess(granted = false, services = mutableSetOf(COMPONENT))
        val keeper = newKeeper(clock, access)
        keeper.onConnected()

        val result = keeper.check()

        assertTrue(result.action is KeeperAction.NeedPermission, "实际=${result.action}")
        assertEquals(0, access.writes.size)
    }

    @Test
    fun `bound but missing from enabled list is repaired by adding component`() {
        val other = "com.other/com.other.OtherService"
        val clock = Clock(1_000L)
        val access = FakeAccess(services = mutableSetOf(other))
        val keeper = newKeeper(clock, access)
        keeper.onConnected()

        val result = keeper.check()

        assertTrue(result.action is KeeperAction.Repaired, "实际=${result.action}")
        assertEquals(setOf(other, COMPONENT), access.services)
        assertEquals(listOf(setOf(other, COMPONENT)), access.writes)
        // 补写不是重绑，不应插入 REBIND_GAP_MS 等待。
        assertEquals(0, clock.sleeps.size)
    }

    @Test
    fun `enabled but unbound past timeout rebinds with remove gap`() {
        val clock = Clock(0L)
        val access = FakeAccess(services = mutableSetOf(COMPONENT))
        val keeper = newKeeper(clock, access)
        keeper.onConnected()
        clock.now = 1_000L
        keeper.onDisconnected()
        clock.now = 1_000L + A11yKeeperPlan.UNBOUND_MS

        val result = keeper.check()

        assertTrue(result.action is KeeperAction.Rebound, "实际=${result.action}")
        assertEquals(listOf(A11yKeeperPlan.REBIND_GAP_MS), clock.sleeps)
        // 先移除，再写回：两步缺一不可，否则系统不会重新绑定。
        assertEquals(2, access.writes.size)
        assertEquals(emptySet<String>(), access.writes[0])
        assertEquals(setOf(COMPONENT), access.writes[1])
        assertEquals(setOf(COMPONENT), access.services)
    }

    @Test
    fun `unbound within grace window is skipped without writing`() {
        val clock = Clock(0L)
        val access = FakeAccess(services = mutableSetOf(COMPONENT))
        val keeper = newKeeper(clock, access)
        keeper.onConnected()
        clock.now = 1_000L
        keeper.onDisconnected()
        clock.now = 1_000L + A11yKeeperPlan.UNBOUND_MS - 1L

        val result = keeper.check()

        assertTrue(result.action is KeeperAction.Skipped, "实际=${result.action}")
        assertEquals("waiting_unbound", (result.action as KeeperAction.Skipped).reason)
        assertEquals(0, access.writes.size)
    }

    @Test
    fun `failed write enters backoff and skips until window elapses`() {
        val clock = Clock(0L)
        val access = FakeAccess(services = mutableSetOf(), writeFails = true)
        val keeper = newKeeper(clock, access)

        val failed = keeper.check()
        assertTrue(failed.action is KeeperAction.Skipped, "实际=${failed.action}")
        assertEquals("write_failed", (failed.action as KeeperAction.Skipped).reason)

        // 退避窗口内（差 1ms 到 5s）只跳过，不重试。
        clock.now = A11yKeeperPlan.BASE_BACKOFF_MS - 1L
        val skipped = keeper.check()
        assertEquals("backoff", (skipped.action as KeeperAction.Skipped).reason)
        assertEquals(1, access.writes.size)

        // 到点后允许重试；这次又失败，退避翻倍到 10s，计数变成第 2 次。
        clock.now = A11yKeeperPlan.BASE_BACKOFF_MS
        val retried = keeper.check()
        assertEquals(2, access.writes.size)
        assertTrue(retried.detail.contains("第 2 次"), retried.detail)
        assertTrue(retried.detail.contains("10000ms"), retried.detail)
    }

    @Test
    fun `stable selected state for sixty seconds resets failure counter`() {
        val clock = Clock(0L)
        val access = FakeAccess(services = mutableSetOf())
        val keeper = newKeeper(clock, access)
        keeper.onConnected() // stableSince = 0

        // 先攒两次失败：组件缺失且写失败，每次都推进到退避窗口之后。
        access.writeFails = true
        clock.now = 1_000L
        keeper.check()
        clock.now = 6_000L
        keeper.check()
        assertEquals(2, access.writes.size)

        // 恢复健康：组件回到列表、持续连接，直到稳定满 60s。
        access.writeFails = false
        access.services.add(COMPONENT)
        clock.now = A11yKeeperPlan.STABLE_MS
        val healthy = keeper.check()
        assertTrue(healthy.action is KeeperAction.None, "实际=${healthy.action}")

        // 再次失败应该从第 1 次重新开始（5s），而不是累加到 10s。
        access.services.clear()
        access.writeFails = true
        clock.now = A11yKeeperPlan.STABLE_MS + 1L
        val failed = keeper.check()
        assertTrue(failed.detail.contains("第 1 次"), failed.detail)
        assertTrue(failed.detail.contains("5000ms"), failed.detail)

        // 新的 5s 窗口过后可以重试：证明 nextAllowedAt 确实被重置了。
        clock.now = A11yKeeperPlan.STABLE_MS + 1L + A11yKeeperPlan.BASE_BACKOFF_MS
        keeper.check()
        assertEquals(4, access.writes.size)
    }

    @Test
    fun `stops writing after MAX_ATTEMPTS consecutive failures`() {
        val clock = Clock(0L)
        val access = FakeAccess(services = mutableSetOf(), writeFails = true)
        val keeper = newKeeper(clock, access)

        var now = 0L
        for (attempt in 1..A11yKeeperPlan.MAX_ATTEMPTS) {
            clock.now = now
            keeper.check()
            now += A11yKeeperPlan.backoffMs(attempt) + 1L
        }
        assertEquals(A11yKeeperPlan.MAX_ATTEMPTS, access.writes.size)

        // 到顶后即使过了很久也不再写，避免和系统的拒绝策略无限对打。
        clock.now = now + 1_000_000L
        val result = keeper.check()
        assertTrue(result.action is KeeperAction.Skipped, "实际=${result.action}")
        assertEquals("max_attempts", (result.action as KeeperAction.Skipped).reason)
        assertEquals(A11yKeeperPlan.MAX_ATTEMPTS, access.writes.size)
    }
}
