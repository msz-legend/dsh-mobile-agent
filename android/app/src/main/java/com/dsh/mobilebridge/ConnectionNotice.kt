// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat

/**
 * B-15：后台 failover/持续断线的可见反馈。
 *
 * 独立的中优先级通道 dmb_status（与高优先级提醒 dmb_alert、保活 dmb_control 都分开），
 * 固定通知 id 2400——绝不占用审批通知槽（2500 段）、PC 系统事件段（2100 段），也不跟会话通知
 *（2001/PC 下发 id）冲突。
 * 前台时调用方仍走现有 UI（兜底页/顶栏），不发通知。
 */
object ConnectionNotice {
    const val CHANNEL_ID = "dmb_status"
    const val NOTICE_ID = 2400

    fun showDisconnected(context: Context) =
        show(context, context.getString(R.string.conn_notice_disconnected))

    fun showFailoverSwitched(context: Context, label: String) =
        show(context, context.getString(R.string.conn_notice_failover_ok, label))

    fun showFailoverExhausted(context: Context) =
        show(context, context.getString(R.string.conn_notice_failover_fail))

    private fun show(context: Context, text: String) {
        runCatching {
            val appCtx = context.applicationContext
            val manager = appCtx.getSystemService(NotificationManager::class.java) ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        appCtx.getString(R.string.conn_status_channel_name),
                        NotificationManager.IMPORTANCE_DEFAULT,
                    ).apply { description = appCtx.getString(R.string.conn_status_channel_desc) },
                )
            }
            val intent =
                Intent(appCtx, MainActivity::class.java).apply {
                    addFlags(
                        Intent.FLAG_ACTIVITY_CLEAR_TOP or
                            Intent.FLAG_ACTIVITY_SINGLE_TOP or
                            Intent.FLAG_ACTIVITY_NEW_TASK,
                    )
                }
            val contentIntent =
                PendingIntent.getActivity(
                    appCtx,
                    0,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            val notification =
                NotificationCompat.Builder(appCtx, CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_notification)
                    .setContentTitle(appCtx.getString(R.string.conn_status_channel_name))
                    .setContentText(text)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                    .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                    .setContentIntent(contentIntent)
                    .setAutoCancel(true)
                    .build()
            manager.notify(NOTICE_ID, notification)
        }
    }
}
