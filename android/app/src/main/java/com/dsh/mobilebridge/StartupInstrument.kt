// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.os.SystemClock
import android.util.Log

/**
 * 冷启动埋点：把「进程创建 → WebView 后台预热 → Activity 首帧 → 原生会话首屏 →
 * WebView 首个可见帧」串成一条时间线，统一打到 logcat 的 `DshStartup` tag。
 *
 * 设计约束：
 * - 只记录名字 + 单调时钟毫秒，不采集任何用户内容；
 * - 环形裁剪到 [MAX_MARKS] 条，长时间运行不会无限增长；
 * - 时钟可注入，便于 JVM 单测（Android 的 SystemClock 在单测里恒为 0）。
 */
object StartupInstrument {

    const val TAG = "DshStartup"

    /** 保留的最大埋点数，超出后丢最旧的。 */
    const val MAX_MARKS = 256

    private val marks = ArrayList<Mark>(MAX_MARKS)
    private var clock: () -> Long = { SystemClock.elapsedRealtime() }
    private var logged = HashSet<String>(16)

    data class Mark(val name: String, val atMs: Long)

    /** 仅测试用：替换/恢复时钟。 */
    fun setClockForTest(replacement: (() -> Long)?) {
        clock = replacement ?: { SystemClock.elapsedRealtime() }
    }

    /** 记录一个埋点（同名可重复）。 */
    @Synchronized
    fun mark(name: String) {
        if (marks.size >= MAX_MARKS) marks.removeAt(0)
        marks.add(Mark(name, clock()))
    }

    /** 只记第一次：用于「首帧」「首次预热完成」这类一次性事件。 */
    @Synchronized
    fun markOnce(name: String) {
        if (!logged.add(name)) return
        if (marks.size >= MAX_MARKS) marks.removeAt(0)
        marks.add(Mark(name, clock()))
    }

    /** 两个埋点之间的耗时；任一不存在返回 null。 */
    @Synchronized
    fun duration(from: String, to: String): Long? {
        val start = marks.firstOrNull { it.name == from } ?: return null
        val end = marks.lastOrNull { it.name == to } ?: return null
        return (end.atMs - start.atMs).takeIf { it >= 0 }
    }

    /** 距离某个埋点已经过去多久；用于「首帧距今」。 */
    @Synchronized
    fun since(name: String): Long? {
        val start = marks.firstOrNull { it.name == name } ?: return null
        return (clock() - start.atMs).coerceAtLeast(0)
    }

    /** 时间线文本：以第一条埋点为 0 点，`+Nms` 为相对时间。 */
    @Synchronized
    fun snapshot(): String {
        if (marks.isEmpty()) return "(no marks)"
        val base = marks.first().atMs
        val sb = StringBuilder()
        for (m in marks) {
            if (sb.isNotEmpty()) sb.append(" | ")
            sb.append(m.name).append(" +").append(m.atMs - base).append("ms")
        }
        return sb.toString()
    }

    /** 打印整条时间线（自动带 tag），返回同一段文本便于测试/上报。 */
    fun logSnapshot(reason: String): String {
        val text = snapshot()
        Log.i(TAG, "$reason: $text")
        return text
    }

    /** 关键里程碑用一行摘要，避免把整条时间线刷进 logcat。 */
    fun logMilestone(name: String, extra: String? = null) {
        val sinceStart = since("app.onCreate.start") ?: since("activity.onCreate.start")
        val suffix = if (sinceStart == null) "" else " (+${sinceStart}ms)"
        Log.i(TAG, if (extra.isNullOrEmpty()) "$name$suffix" else "$name$suffix $extra")
    }

    /** 原生首屏点击会话卡：只记录目标 id（不是会话内容），用于统计跳转触发次数。 */
    fun sessionJumpRequested(targetId: String, source: String) {
        mark("sessionJump.requested[$source]")
        Log.i(TAG, "sessionJump.requested source=$source target=$targetId")
    }

    /** 跳转结果：成功/失败 + 走的是 JS 桥还是等待 Web 就绪。 */
    fun sessionJumpResult(ok: Boolean, step: String) {
        mark("sessionJump.result[$step]=$ok")
        Log.i(TAG, "sessionJump.result step=$step ok=$ok")
    }

    @Synchronized
    fun clear() {
        marks.clear()
        logged.clear()
    }
}
