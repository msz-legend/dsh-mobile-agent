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
 * 通知槽规则：
 *  - PC 下发 notificationId 时同一会话复用同一个槽（1..2147483646），后续“完成”通知替换“等你操作”，
 *    不会在通知栏堆一串孤立的提醒；
 *  - kind=approval 用固定槽 APPROVAL_NOTIFICATION_ID，多条审批共用一个槽，避免刷屏；
 *  - 没有 notificationId（老 PC 版本）落到 DEFAULT_ID。
 *
 * 纯函数（槽位/分类/ongoing/sessionId 归一化）不依赖 Android framework，
 * 便于本地 JVM 单测覆盖。
 */
package com.dsh.mobilebridge

import android.app.PendingIntent
import android.content.Context
import android.content.Intent

object PhoneNotify {
    const val CHANNEL_ID = "dmb_alert"
    const val DEFAULT_ID = 2001
    const val APPROVAL_NOTIFICATION_ID = 2100
    const val MAX_TITLE = 200
    const val MAX_BODY = 2000
    /** MainActivity 从通知 Intent 里读这个 extra，调用既有的 jumpToSession()。 */
    const val EXTRA_SESSION_ID = "com.dsh.mobilebridge.extra.SESSION_ID"

    const val KIND_SESSION = "session"
    const val KIND_CLARIFY = "clarify"
    const val KIND_APPROVAL = "approval"

    /** 通知槽：有 notificationId 用它的（钳到合法范围），否则按 kind 分配或不落到默认槽。 */
    fun slotOf(kind: String, notificationId: Int?): Int {
        if (notificationId != null && notificationId > 0) return notificationId.coerceAtMost(Int.MAX_VALUE)
        return if (kind == KIND_APPROVAL) APPROVAL_NOTIFICATION_ID else DEFAULT_ID
    }

    /** 通知大类文案：让用户在通知栏一眼看出是哪一类提醒。 */
    fun categoryOf(kind: String): String = when (kind) {
        KIND_APPROVAL -> "审批"
        KIND_CLARIFY -> "澄清"
        else -> "会话"
    }

    fun isOngoing(_kind: String, ongoing: Boolean): Boolean = ongoing

    /** 通知里的 sessionId 统一归一化；空值不写 extra，点击时退回 App 首页。 */
    fun normalizeSessionId(sessionId: String?): String? = sessionId?.trim()?.ifEmpty { null }

    /**
     * 点通知 → MainActivity → 既有 jumpToSession(sessionId)。
     * FLAG_ACTIVITY_CLEAR_TOP + SINGLE_TOP 保证只复用栈顶 Activity，并触发 onNewIntent()；
     * NEW_TASK 让 App 在后台/未启动时都能被拉起。
     */
    fun contentIntent(context: Context, slot: Int, sessionId: String?): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
            normalizeSessionId(sessionId)?.let { putExtra(EXTRA_SESSION_ID, it) }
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
    ): Boolean {
        val parsed = NotificationHelper.parse(title, body, slotOf(kind, notificationId), isOngoing(kind, ongoing))
        if (parsed !is NotificationHelper.ParseResult.Ok) return false
        val open = contentIntent(context, parsed.spec.id, sessionId)
        return runCatching { NotificationHelper.show(context, parsed.spec, open) }.getOrDefault(false)
    }
}