// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

/**
 * B4 进程内连接事件日志（环形缓冲，最近 200 条）。
 *
 * 记录网络切换/选路决策/容灾/看门狗/断连等关键事件，随「复制诊断信息」一起导出，
 * 让用户不用连 adb 也能把过去一段时间的连接经历交给排查方。纯内存、不落盘、
 * 不含敏感内容（只有通道标签与原因短语）。
 */
object EventJournal {

    private const val MAX_EVENTS = 200

    // DateTimeFormatter 线程安全；LocalDateTime.now() 每次调用取新值。
    private val fmt: DateTimeFormatter = DateTimeFormatter.ofPattern("MM-dd HH:mm:ss")

    private val events = ArrayDeque<String>()

    private val lock = Any()

    fun record(
        event: String,
        detail: String = "",
    ) {
        val ts = LocalDateTime.now().format(fmt)
        val line = "$ts $event${if (detail.isBlank()) "" else ": $detail"}"
        synchronized(lock) {
            events.addLast(line)
            while (events.size > MAX_EVENTS) events.removeFirst()
        }
    }

    /** 按时间序（旧→新）导出全部记录；空日志返回空串。 */
    fun dump(): String = synchronized(lock) { events.joinToString("\n") }

    fun size(): Int = synchronized(lock) { events.size }

    fun clear() = synchronized(lock) { events.clear() }
}
