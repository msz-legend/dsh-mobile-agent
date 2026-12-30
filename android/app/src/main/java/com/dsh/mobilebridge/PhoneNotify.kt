// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 手机通知：把 PC 控制通道上的 `{"type":"notify"}` 帧（会话完成 / 需要澄清 / 工具审批）
 * 变成系统通知，点通知直接跳转对应会话。
 *
 * 历史上这里的 build() 写了 setContentIntent，但真正的 show() 走 NotificationHelper.show()
 * 重新构造通知，把 contentIntent 丢了，所以点击通知没有任何反应。现在两条通知路径
 * （宿主事件 notify 帧 + 工具 show_notification）都通过 contentIntent() 带上 sessionId。
 *
 * 通知槽规则（各段互不重叠，槽段划分见下）：
 *  - 1..2049：会话通知。PC 下发 notificationId 时同一会话复用同一个槽，后续“完成”通知替换
 *    “等你操作”，不会在通知栏堆一串孤立的提醒；
 *  - 2050：虚拟屏交还提醒；
 *  - 2100 段：PC 侧系统/运维事件（2101 审批超时结算、2102 隧道重建失败、2103 隧道事件、
 *    2110 单设备移除、2111 全量移除）；
 *  - 2200：SYSTEM_NOTIFICATION_ID（kind=system 且未带 notificationId 时的兜底槽）；
 *  - 2400 段已随 B-15 静默重连（2026-12-30 用户决策）整体移除，不再有任何连接状态弹通知；
 *  - 2500..2504：审批分槽。
 *  - kind=approval 按 notificationId（无则 sessionId 稳定散列）分槽，上限 MAX_APPROVAL_SLOTS=5，
 *    多条审批不再互相覆盖，又不至于刷屏（B-5）。基址刻意取 2500 而非 2100：2100 段被 PC 侧
 *    系统通知占用，审批落进去会被「审批已超时」顶掉待处理的审批通知（C-30）。
 *  - kind=system 用独立槽 SYSTEM_NOTIFICATION_ID，不挤占会话/审批；
 *  - 没有 notificationId（老 PC 版本）落到 DEFAULT_ID。
 *
 * 纯函数（槽位/分类/ongoing/sessionId 归一化）不依赖 Android framework，
 * 便于本地 JVM 单测覆盖。
 */
package com.dsh.mobilebridge

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent

object PhoneNotify {
    const val CHANNEL_ID = "dmb_alert"
    const val DEFAULT_ID = 2001
    const val APPROVAL_NOTIFICATION_ID = 2500
    const val MAX_TITLE = 200
    const val MAX_BODY = 2000
    /** MainActivity 从通知 Intent 里读这个 extra，调用既有的 jumpToSession()。 */
    const val EXTRA_SESSION_ID = "com.dsh.mobilebridge.extra.SESSION_ID"
    /** 审批通知点击直达个人智能体页；与 EXTRA_APPROVAL_ID 配合使用。 */
    const val EXTRA_AGENT_PAGE = "com.dsh.mobilebridge.extra.AGENT_PAGE"
    const val EXTRA_APPROVAL_ID = "com.dsh.mobilebridge.extra.APPROVAL_ID"
    const val AGENT_PAGE_APPROVAL = "approval"

    const val KIND_SESSION = "session"
    const val KIND_CLARIFY = "clarify"
    const val KIND_APPROVAL = "approval"
    const val KIND_SYSTEM = "system"

    /** Slice C：审批超时结算（放行/拒绝）下发的 kind:'system' 通知。 */
    const val SYSTEM_NOTIFICATION_ID = 2200

    /** B-5：审批分槽上限，防刷屏。 */
    const val MAX_APPROVAL_SLOTS = 5

    /** 通知槽：有 notificationId 用它的（钳到合法范围），否则按 kind 分配或不落到默认槽。 */
    fun slotOf(kind: String, notificationId: Int?, sessionId: String? = null): Int {
        if (notificationId != null && notificationId > 0) return notificationId.coerceAtMost(Int.MAX_VALUE)
        return when (kind) {
            KIND_APPROVAL -> approvalSlotOf(sessionId)
            KIND_SYSTEM -> SYSTEM_NOTIFICATION_ID
            else -> DEFAULT_ID
        }
    }

    /**
     * B-5：审批槽 = 基址 + sessionId 稳定散列（mod 5）。
     * 同一会话的审批永远落同一槽（完成通知替换等待通知）；不同会话最多展开 5 个槽，
     * 散列碰撞时同槽覆盖——防刷屏的代价，可接受。
     */
    fun approvalSlotOf(sessionId: String?): Int {
        val key = normalizeSessionId(sessionId).orEmpty()
        val hash = (key.hashCode().toLong() and 0x7FFFFFFFL).toInt()
        return APPROVAL_NOTIFICATION_ID + hash % MAX_APPROVAL_SLOTS
    }

    /** 通知大类文案：让用户在通知栏一眼看出是哪一类提醒。 */
    fun categoryOf(kind: String): String = when (kind) {
        KIND_APPROVAL -> "审批"
        KIND_CLARIFY -> "澄清"
        KIND_SYSTEM -> "系统"
        else -> "会话"
    }

    fun isOngoing(_kind: String, ongoing: Boolean): Boolean = ongoing

    /**
     * 通知 tag：仅 kind=system 且带 sessionId 时返回归一化后的 sessionId，其余返回 null。
     *
     * 为什么只有 system 段需要 tag：PC 侧系统/运维通知（审批超时结算 2101、隧道事件 2103、
     * 设备移除 2110/2111 等）槽位是全局硬编码的，两个会话同时结算时后到的会覆盖先到的
     * （真机验收 P1 缺口）。Android 通知按 (tag, id) 去重，给 system 段带上 sessionId tag
     * 后不同会话互不覆盖、同会话仍是后到覆盖（期望行为）。
     * session/clarify 的 id 本就按会话派生，approval 段刻意保持同槽覆盖的防刷屏设计（B-5），
     * 均不加 tag。纯函数，JVM 单测直接覆盖。
     */
    fun tagOf(kind: String, sessionId: String?): String? =
        if (kind == KIND_SYSTEM) normalizeSessionId(sessionId) else null

    /** 通知里的 sessionId 统一归一化；空值不写 extra，点击时退回 App 首页。 */
    fun normalizeSessionId(sessionId: String?): String? = sessionId?.trim()?.ifEmpty { null }

    /**
     * 审批通知点击的跳转 extra：只有 kind=approval 且能从 PC 帧拿到 approvalId 时才附带。
     * 老 PC 版本不带 approvalId 时返回空 Map，维持原有 jumpToSession() 行为。
     */
    fun approvalExtras(kind: String, approvalId: String?): Map<String, String> {
        val id = approvalId?.trim().orEmpty()
        if (kind != KIND_APPROVAL || id.isEmpty()) return emptyMap()
        return mapOf(EXTRA_AGENT_PAGE to AGENT_PAGE_APPROVAL, EXTRA_APPROVAL_ID to id)
    }

    /**
     * 点通知 → MainActivity → 既有 jumpToSession(sessionId)。
     * FLAG_ACTIVITY_CLEAR_TOP + SINGLE_TOP 保证只复用栈顶 Activity，并触发 onNewIntent()；
     * NEW_TASK 让 App 在后台/未启动时都能被拉起。
     */
    fun contentIntent(context: Context, slot: Int, sessionId: String?): PendingIntent {
        return contentIntent(context, slot, sessionId, emptyMap())
    }

    /** 带审批跳转 extra 的 contentIntent；extra 只由 [approvalExtras] 推导。 */
    fun contentIntent(
        context: Context,
        slot: Int,
        sessionId: String?,
        extras: Map<String, String>,
    ): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
            normalizeSessionId(sessionId)?.let { putExtra(EXTRA_SESSION_ID, it) }
            extras.forEach { (key, value) -> putExtra(key, value) }
        }
        return PendingIntent.getActivity(
            context,
            slot,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /** 通过 NotificationHelper 自己的通道展示（它负责建 dmb_alert 高优先级通道）。 */
    fun show(
        context: Context,
        kind: String,
        title: String,
        body: String,
        notificationId: Int?,
        ongoing: Boolean,
        sessionId: String? = null,
        approvalId: String? = null,
    ): Boolean {
        val parsed = NotificationHelper.parse(title, body, slotOf(kind, notificationId, sessionId), isOngoing(kind, ongoing))
        if (parsed !is NotificationHelper.ParseResult.Ok) return false
        val open = contentIntent(context, parsed.spec.id, sessionId, approvalExtras(kind, approvalId))
        return runCatching { NotificationHelper.show(context, parsed.spec, open, tagOf(kind, sessionId)) }.getOrDefault(false)
    }

    /**
     * 撤下与 show() 同一推导规则命中的通知槽（PC 侧静默撤回审批卡片时用）。
     * 必须 [tag] 与 id 都与 show() 时一致才能命中：system 段带 sessionId tag，
     * 其余段 tag=null。找不到该通知时 NotificationManager 静默忽略，天然幂等。
     */
    fun cancel(
        context: Context,
        kind: String,
        notificationId: Int?,
        sessionId: String? = null,
    ): Boolean {
        val slot = slotOf(kind, notificationId, sessionId)
        return runCatching {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return false
            manager.cancel(tagOf(kind, sessionId), slot)
            true
        }.getOrDefault(false)
    }
}
