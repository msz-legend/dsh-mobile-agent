// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.os.Build
import androidx.core.app.NotificationCompat

/**
 * 手机端「提醒」：把一条消息弹到系统通知栏。
 *
 * 与保活通知（ConnectionService / dmb_control / IMPORTANCE_LOW / setOngoing(true)）
 * 完全分离——本通道是 IMPORTANCE_HIGH、非 ongoing，可逐条清除，用于承载
 * PC 端 Agent 下发的 "在手机上提醒我…" 指令。
 *
 * parse() 是不依赖 Android framework 的纯函数，便于 JVM 单测覆盖成功/失败/异常；
 * unitTests.isReturnDefaultValues=true 下 org.json stub 会把 optString 变成 null，
 * 因此入参统一用 Any? 接收并在内部做类型归一化。
 */
object NotificationHelper {
    const val CHANNEL_ID = "dmb_alert"
    const val DEFAULT_ID = 2001
    const val MAX_TITLE = 200
    const val MAX_MESSAGE = 2000

    data class AlertSpec(val title: String, val message: String, val id: Int, val ongoing: Boolean)

    sealed interface ParseResult {
        data class Ok(val spec: AlertSpec) : ParseResult
        data class Fail(val code: String, val message: String) : ParseResult
    }

    /** 纯校验：把工具 payload 字段归一化为 AlertSpec，任何异常输入都返回 Fail。 */
    fun parse(title: Any?, message: Any?, id: Any?, ongoing: Any?): ParseResult {
        val t = (title as? String)?.trim().orEmpty()
        val m = (message as? String)?.trim().orEmpty()
        if (t.isEmpty()) return ParseResult.Fail("title_required", "提醒标题不能为空")
        if (t.length > MAX_TITLE) return ParseResult.Fail("title_too_long", "提醒标题不能超过 $MAX_TITLE 字")
        if (m.isEmpty()) return ParseResult.Fail("message_required", "提醒正文不能为空")
        if (m.length > MAX_MESSAGE) return ParseResult.Fail("message_too_long", "提醒正文不能超过 $MAX_MESSAGE 字")
        val nid = when (id) {
            is Number -> id.toInt()
            is String -> id.toIntOrNull() ?: DEFAULT_ID
            else -> DEFAULT_ID
        }
        val ong = ongoing as? Boolean ?: false
        return ParseResult.Ok(AlertSpec(t, m, nid, ong))
    }

    /** 真机弹通知。返回是否成功交给 NotificationManager；失败由调用方转成 ActionResult.Fail。
     *  contentIntent 可选：宿主事件通知/工具提醒传它来实现「点通知跳到对应会话」。 */
    /** tag 可选：同 id 不同 tag 在通知栏是两条独立通知（系统按 (tag,id) 去重）。
     *  PC 侧系统通知（如审批超时结算 2101）需要会话维度时用 sessionId 当 tag，
     *  避免两个会话的结算互相覆盖；不传 tag 保持旧行为（纯 id 去重）。 */
    fun show(context: Context, spec: AlertSpec, contentIntent: PendingIntent? = null, tag: String? = null): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = context.getSystemService(NotificationManager::class.java)
                ?: return false
            val channel = NotificationChannel(
                CHANNEL_ID,
                context.getString(R.string.alert_channel_name),
                NotificationManager.IMPORTANCE_HIGH
            ).apply { description = context.getString(R.string.alert_channel_desc) }
            manager.createNotificationChannel(channel)
        }
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(spec.title)
            .setContentText(spec.message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(spec.message))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(contentIntent)
            .setAutoCancel(!spec.ongoing)
            .setOngoing(spec.ongoing)
            .build()
        val manager = context.getSystemService(NotificationManager::class.java)
            ?: return false
        manager.notify(tag, spec.id, notification)
        return true
    }
}
