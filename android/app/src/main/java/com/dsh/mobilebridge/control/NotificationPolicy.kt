// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import java.security.MessageDigest

/**
 * 通知事件过滤与正文最小化策略（纯 JVM，无 Android 依赖，便于单测）。
 *
 * 这是 [com.dsh.mobilebridge.NotificationEventService] 上报逻辑的决策核心：
 * group summary 与 ongoing 过滤、posted/removed/active 语义、正文白名单与截断长度
 * 都收敛在这里，Service 只负责从 StatusBarNotification 取原始数据。
 *
 * 白名单扩展前必须同步 lib/personal-agent/event-envelope.js 的
 * NOTIFICATION_CONTENT_PACKAGES（PC 侧第二道过滤）。
 */
object NotificationPolicy {
    // 与 android.app.Notification.FLAG_ONGOING_EVENT / FLAG_GROUP_SUMMARY 数值一致；
    // 纯 JVM 单测无法引用 android 类，故在此显式声明，Service 侧不再 import Notification。
    const val FLAG_ONGOING_EVENT = 0x00000002
    const val FLAG_GROUP_SUMMARY = 0x00000020

    const val ID_MAX_LENGTH = 120
    const val CHANNEL_MAX_LENGTH = 80
    const val TITLE_MAX_LENGTH = 240
    const val TEXT_MAX_LENGTH = 1000

    /** 包名形状与 PC 端 event-envelope.js 的 PACKAGE_RE 一致。 */
    val PACKAGE_REGEX = Regex("^[a-zA-Z][a-zA-Z0-9_.]{1,120}$")

    /** 编译期默认白名单；运行期由 update_config 帧动态扩展（见 updateContentPackages）。 */
    const val DEFAULT_CONTENT_PACKAGES = "com.coloros.alarmclock,com.dsh.mobilebridge"

    /** 保底包：桥接自身的通知永远保留，防止配置错误后连回环通知都收不到。 */
    const val PROTECTED_PACKAGE = "com.dsh.mobilebridge"

    // 动态白名单：update_config 帧驱动（宿主已先经手机授权卡批准），volatile 保证跨线程可见。
    @Volatile
    var contentPackages: Set<String> = parseContentPackages(DEFAULT_CONTENT_PACKAGES)
        private set

    /** 解析逗号分隔的默认白名单（编译期常量，必然合法）。 */
    fun parseContentPackages(value: String): Set<String> =
        value.split(',').map { it.trim() }.filter { it.isNotEmpty() }.toSet()

    /**
     * 动态应用新白名单：非法输入 fail-closed（返回 false 且集合不变），
     * 保底包强制保留。授权链路在宿主侧（设备审批卡），这里只做形状校验。
     */
    fun updateContentPackages(packages: List<String>): Boolean {
        if (packages.isEmpty() || packages.size > 64) return false
        if (packages.any { it.length > 121 || !PACKAGE_REGEX.matches(it) }) return false
        contentPackages = packages.toSet() + setOf(PROTECTED_PACKAGE)
        return true
    }

    /** group summary 是子通知的聚合重复，一律丢弃。 */
    fun isGroupSummary(flags: Int): Boolean = flags and FLAG_GROUP_SUMMARY != 0

    /**
     * ongoing 通知是常驻状态（音乐、充电）而非消息，默认丢弃；
     * 功能性白名单包的 ongoing 通知（闹钟提醒等）保留。
     */
    fun shouldDropOngoing(flags: Int, packageName: String?): Boolean =
        flags and FLAG_ONGOING_EVENT != 0 && packageName !in contentPackages

    /** 白名单包才可能附带正文；其余包只上报元数据。 */
    fun capturesContent(packageName: String?): Boolean = packageName in contentPackages

    /** 只有 posted 状态的新消息才可能带正文；removed/active 只发元数据。 */
    fun contentAllowed(state: String, packageName: String?): Boolean =
        state == "posted" && capturesContent(packageName)

    /** 截断到 [maxLength]；null 原样返回，空串返回空串（调用方自行跳过空值）。 */
    fun truncate(value: String?, maxLength: Int): String? = value?.take(maxLength)

    /** 标题哈希（SHA-256 前 16 个十六进制字符），用于 PC 侧去重而不泄露标题内容。 */
    fun sha256Prefix(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }.take(16)
    }
}
