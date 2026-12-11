// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

/**
 * 无障碍服务被系统「杀死 / 停用在列表里但没绑定」后的自动恢复核心。
 *
 * 这里是纯 Kotlin 逻辑层，**故意不引用任何 android.* 类型**：JVM 单测跑在
 * mockable android.jar 上（unitTests.isReturnDefaultValues=true），一旦沾到
 * Settings.Secure/Build 就会撞 "Stub!"。真正的系统设置访问被隔离到
 * [SecureSettingsAccess] 接口，由 AndroidSecureSettingsAccess 在真机实现。
 *
 * 状态机意图（对齐 dsh-go 的 A11yKeeper）：
 * - 服务连上 → 认为健康，记稳定起点并清零失败计数；
 * - 服务断开 → 先给系统 10s 缓冲（避免用户手动关闭被误判成被杀）；
 * - 「在启用列表里却没绑定」是系统把服务标成"无法运行"的典型症状，需移除再写回触发重绑；
 * - 写失败按 5s/10s/20s…（封顶 10 分钟）退避；连续失败达到上限就停手，避免无限循环。
 */

/** 时间窗与退避参数，单独抽出来便于单测直接断言。 */
object A11yKeeperPlan {
    /** 断开后先等这么久再动手；期间可能是用户自己关的，或有 pending 的重连。 */
    const val UNBOUND_MS = 10_000L

    /** 健康连接持续这么久后，清零历史失败计数与退避窗口（"重新开始计数"）。 */
    const val STABLE_MS = 60_000L

    /** Rebound 时「移除」与「写回」之间的间隔，给系统处理 unbind 的时间。 */
    const val REBIND_GAP_MS = 1_000L

    /** 连续写失败上限：到顶后不再自动写，防止和系统的"拒绝启用"策略打对台。 */
    const val MAX_ATTEMPTS = 8

    const val BASE_BACKOFF_MS = 5_000L
    const val MAX_BACKOFF_MS = 600_000L

    /**
     * 第 attempt 次失败后的等待时长：5s 起翻倍，封顶 10 分钟。
     * attempt<=0 表示还没失败过，返回 0（不需要等）。
     * 用循环而非位移，避免 attempt 很大时 Long 溢出变成负数。
     */
    fun backoffMs(attempt: Int): Long {
        if (attempt <= 0) return 0L
        var ms = BASE_BACKOFF_MS
        var left = attempt - 1
        while (left > 0 && ms < MAX_BACKOFF_MS) {
            ms *= 2
            left--
        }
        return minOf(ms, MAX_BACKOFF_MS)
    }
}

/**
 * 系统安全设置的只读/写入口。签名里没有 android 类型，纯逻辑层只认这个接口。
 * 实现必须：不抛异常（失败返回 false / null）。
 */
interface SecureSettingsAccess {
    fun canWrite(): Boolean

    /**
     * 读当前启用的组件集合。两种"没读到"必须区分开：
     * - 返回 null = **读失败**（通道挂了、异常）——调用方必须放弃本轮写回；
     * - 返回空集 = **确认真空**（键不存在 / 用户关掉了全部服务）——可以安全补写。
     * 全量 put 是覆盖语义，若把读失败当真空，会把用户其他无障碍服务一并抹掉。
     */
    fun enabledServices(): Set<String>?
    fun setEnabledServices(services: Set<String>): Boolean
}

/** 一次决策所依赖的外部观测快照。 */
data class KeeperSnapshot(
    val enabled: Set<String>,
    val bound: Boolean,
    val writeGranted: Boolean,
)

/** keeper 决定要做的事。带参数的 object 在 Kotlin 里不合法，故 Skipped 用 data class。 */
sealed class KeeperAction {
    object None : KeeperAction()
    object NeedPermission : KeeperAction()
    data class Repaired(val services: Set<String>) : KeeperAction()
    data class Rebound(val services: Set<String>) : KeeperAction()
    data class Skipped(val reason: String) : KeeperAction()
}

/** 执行结果：动作 + 一句人话，便于上层打日志/上报。 */
data class KeeperResult(val action: KeeperAction, val detail: String)

/**
 * @param component 组件名，格式 "包名/服务类全名"，与 Settings.Secure 存储格式一致。
 * @param nowMs 可注入的时钟；单测用可控值，真机用 System.currentTimeMillis()。
 * @param sleepMs 可注入的等待；默认空实现让纯逻辑单测零阻塞，真机重绑间隔由它保证。
 */
class A11yKeeper(
    private val component: String,
    private val access: SecureSettingsAccess,
    private val nowMs: () -> Long,
    private val sleepMs: (Long) -> Unit = {},
) {
    // 所有状态都只在 synchronized 方法里读写：check() 由单线程调度器驱动，
    // 但 onConnected/onUnbind 来自服务线程，必须串行化，否则 bound/attempt 会竞态。
    @Volatile private var bound: Boolean = false
    private var stableSince: Long = nowMs()
    // null 表示"从没收到过 unbind 回调"，此时不额外等 10s，直接按已超时处理。
    private var lastUnboundAt: Long? = null
    private var attempt: Int = 0
    private var nextAllowedAt: Long = 0L

    /** 服务真正连上：健康起点，立刻清零失败次数。 */
    @Synchronized
    fun onConnected() {
        val now = nowMs()
        bound = true
        stableSince = now
        attempt = 0
        // 不清 nextAllowedAt：退避窗口要等"稳定 60s"后再放行，避免刚连上就反复写。
    }

    /** 服务断开：记录断开时刻，用于 UNBOUND_MS 缓冲判断。 */
    @Synchronized
    fun onDisconnected() {
        bound = false
        lastUnboundAt = nowMs()
    }

    /**
     * 纯决策（不产生副作用，不写系统设置）。从外部传入的 snapshot + now 推导动作；
     * 退避窗口与断开时刻属于内部状态，所以这里读的是本对象的字段。
     */
    @Synchronized
    fun decide(snapshot: KeeperSnapshot, now: Long): KeeperAction {
        if (!snapshot.writeGranted) return KeeperAction.NeedPermission
        if (now < nextAllowedAt) return KeeperAction.Skipped("backoff")

        if (snapshot.bound) {
            // 连着但组件不在启用列表：通常用户/ROM 刚把它关掉，补写回去即可。
            return if (component !in snapshot.enabled) {
                KeeperAction.Repaired(snapshot.enabled + component)
            } else {
                KeeperAction.None
            }
        }

        // 没连着 + 组件不在列表：可能是用户主动关闭，也可能是服务正在重启，
        // 统一按"补写"处理（写回后系统会尝试绑定，连上就稳了）。
        if (component !in snapshot.enabled) {
            return KeeperAction.Repaired(snapshot.enabled + component)
        }

        // 没连着 + 组件在列表 = 经典"服务已停用/无法运行"态，必须移除再写回才能重绑。
        // 先等 UNBOUND_MS，避免和用户手动关闭、系统短暂重启竞态。
        val elapsed = lastUnboundAt?.let { now - it } ?: Long.MAX_VALUE
        return if (elapsed >= A11yKeeperPlan.UNBOUND_MS) {
            KeeperAction.Rebound(snapshot.enabled)
        } else {
            KeeperAction.Skipped("waiting_unbound")
        }
    }

    /**
     * 真正的执行入口：读现状 → 决策 → 写回 → 更新退避状态。
     * 由 2s 周期的后台线程调用；任何一步的异常都在这里收敛，绝不往外抛。
     */
    @Synchronized
    fun check(): KeeperResult {
        val now = nowMs()
        val granted = safeCanWrite()
        val enabled = safeEnabledServices()
        // 读失败与「确认真空」必须分开。enabled==null 表示通道挂了/异常，此时若按空集决策，
        // decide 会得出 Repaired(component) 并全量覆盖 Settings.Secure，把用户其它无障碍服务
        // 一并抹掉。宁可本轮不动、等下一 tick 重读，也绝不基于失败的读去覆盖。
        // 不计入 attempt（这不是写失败），也不推进退避。
        if (enabled == null) {
            return KeeperResult(
                KeeperAction.Skipped("read_failed"),
                "读取 enabled_accessibility_services 失败，本轮不写回，等待下次重试",
            )
        }
        val snapshot = KeeperSnapshot(enabled, bound, granted)

        // 稳定满 60s 的"选中态"是一次硬性正反馈：此前所有失败都翻篇，
        // 否则一次历史故障会把退避永久钉在高位，服务再掉线就救不回来。
        if (bound && component in enabled && now - stableSince >= A11yKeeperPlan.STABLE_MS) {
            attempt = 0
            nextAllowedAt = 0L
        }

        if (attempt >= A11yKeeperPlan.MAX_ATTEMPTS) {
            return KeeperResult(
                KeeperAction.Skipped("max_attempts"),
                "连续写失败已达 ${A11yKeeperPlan.MAX_ATTEMPTS} 次，停止自动修复，等待重连或重启",
            )
        }

        return when (val action = decide(snapshot, now)) {
            KeeperAction.None -> KeeperResult(action, "无障碍服务状态正常，无需操作")

            KeeperAction.NeedPermission -> KeeperResult(
                action,
                "缺少 WRITE_SECURE_SETTINGS，自动降级为不写（需 adb / Shizuku / root 授予）",
            )

            is KeeperAction.Skipped -> KeeperResult(action, skipDetail(action.reason, now))

            is KeeperAction.Repaired -> {
                if (write(action.services)) {
                    onWriteSucceeded()
                    KeeperResult(action, "已补写 $component 到启用列表")
                } else {
                    onWriteFailed(now)
                    KeeperResult(
                        KeeperAction.Skipped("write_failed"),
                        "补写失败（第 $attempt 次），退避 ${A11yKeeperPlan.backoffMs(attempt)}ms",
                    )
                }
            }

            is KeeperAction.Rebound -> {
                if (rebind(action.services)) {
                    onWriteSucceeded()
                    KeeperResult(action, "已移除并写回 $component，等待系统重新绑定")
                } else {
                    onWriteFailed(now)
                    KeeperResult(
                        KeeperAction.Skipped("write_failed"),
                        "重绑失败（第 $attempt 次），退避 ${A11yKeeperPlan.backoffMs(attempt)}ms",
                    )
                }
            }
        }
    }

    /** Rebound：先移除再写回，中间让出 REBIND_GAP_MS 给系统处理 unbind。 */
    private fun rebind(enabled: Set<String>): Boolean {
        val without = enabled - component
        if (!write(without)) return false
        sleepMs(A11yKeeperPlan.REBIND_GAP_MS)
        return write(without + component)
    }

    private fun write(services: Set<String>): Boolean = try {
        access.setEnabledServices(services)
    } catch (t: Throwable) {
        false
    }

    private fun safeCanWrite(): Boolean = try {
        access.canWrite()
    } catch (t: Throwable) {
        false
    }

    /** null = 读失败（实现不该抛，但按接口契约再兜一层）。 */
    private fun safeEnabledServices(): Set<String>? = try {
        access.enabledServices()
    } catch (t: Throwable) {
        null
    }

    private fun onWriteSucceeded() {
        attempt = 0
        nextAllowedAt = 0L
    }

    private fun onWriteFailed(now: Long) {
        attempt++
        nextAllowedAt = now + A11yKeeperPlan.backoffMs(attempt)
    }

    private fun skipDetail(reason: String, now: Long): String = when (reason) {
        "backoff" -> "退避中，下次允许时间=${nextAllowedAt}ms（当前 ${now}ms）"
        "waiting_unbound" -> "断开未满 ${A11yKeeperPlan.UNBOUND_MS / 1000}s，等待系统稳定"
        "max_attempts" -> "失败次数已达上限"
        else -> "跳过：$reason"
    }
}
