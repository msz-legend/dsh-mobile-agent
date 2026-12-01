// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 手机通知：把 PC 控制通道上的 `{"type":"notify"}` 帧（会话完成 / 需要澄清 / 工具审批）
 * 变成系统通知，点通知直接打开 DSH Web UI。
 *
 * 通知槽规则：
 *  - PC 下发 notificationId 时同一会话复用同一个槽（1..2147483646），后续“完成”通知替换“等你操作”，
 *    不会在通知栏堆一串孤立的提醒；
 *  - kind=approval 用固定槽 APPROVAL_NOTIFICATION_ID，多条审批共用一个槽，避免刷屏；
 *  - 没有 notificationId（老 PC 版本）落到 DEFAULT_ID。
 *
 * build() 不依赖 Android framework 之外的设施（NotificationCompat 在 JVM 单测里可用），
 * 便于本地 JVM 单测覆盖文案/槽位/点开行为。
 */
package com.dsh.mobilebridge

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat

object PhoneNotify {
    const val CHANNEL_ID = "dmb_alert"
    const val DEFAULT_ID = 2001
    const val APPROVAL_NOTIFICATION_ID = 2100
    const val MAX_TITLE = 200
    const val MAX_BODY = 2000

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

    fun isOngoing(kind: String, ongoing: Boolean): Boolean = ongoing

    fun build(
        context: Context,
        kind: String,
        title: String,
        body: String,
        notificationId: Int?,
        ongoing: Boolean,
    ): android.app.Notification {
        val safeTitle = title.trim().take(MAX_TITLE).ifEmpty { "DSH 提醒" }
        val safeBody = body.trim().take(MAX_BODY)
        val slot = slotOf(kind, notificationId)

        // 点通知 = 回到 App 主界面（Web UI 已经在里面），并清掉这条通知。
        val open = PendingIntent.getActivity(
            context,
            slot,
            Intent(context, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(0xFF3F7BFF.toInt())
            .setContentTitle(safeTitle)
            .setContentText(safeBody)
            .setSubText(categoryOf(kind))
            .setStyle(NotificationCompat.BigTextStyle().bigText(safeBody))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(if (kind == KIND_APPROVAL) NotificationCompat.CATEGORY_CALL else NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(!isOngoing(kind, ongoing))
            .setOngoing(isOngoing(kind, ongoing))
            .setOnlyAlertOnce(false)
            .setContentIntent(open)
            .build()
    }

    /** 通过 NotificationHelper 自己的通道展示（它负责建 dmb_alert 高优先级通道）。 */
    fun show(context: Context, kind: String, title: String, body: String, notificationId: Int?, ongoing: Boolean): Boolean {
        val parsed = NotificationHelper.parse(title, body, slotOf(kind, notificationId), isOngoing(kind, ongoing))
        if (parsed !is NotificationHelper.ParseResult.Ok) return false
        return runCatching { NotificationHelper.show(context, parsed.spec) }.getOrDefault(false)
    }
}