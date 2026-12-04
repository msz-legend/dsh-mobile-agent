// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import com.dsh.mobilebridge.control.EventFrame
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicReference

/**
 * Personal Agent 通知元数据事件源（V1.0）。
 *
 * 默认只上报：包名、渠道、通知 key、发布时间、标题哈希。
 * 对白名单包（当前仅功能性通过 case 使用的时钟包）额外上报标题/正文，
 * 仅用于本机规则写备忘录；不落盘、不上云、不广播到 SSE。
 *
 * 权限：必须在 manifest 声明 BIND_NOTIFICATION_LISTENER_SERVICE，
 * 且由用户在「通知使用权」特殊权限页手动开启。low-RAM/工作资料下系统可能不回调。
 * 参考：https://developer.android.com/reference/android/service/notification/NotificationListenerService
 */
class NotificationEventService : NotificationListenerService() {

    companion object {
        private const val TAG = "NotificationEventService"
        // 功能性通过 case 的白名单；扩展前必须同步 lib/personal-agent/event-envelope.js。
        private val CONTENT_PACKAGES = setOf("com.coloros.alarmclock", "com.dsh.mobilebridge")
        val eventSender = AtomicReference<((EventFrame) -> Unit)?>(null)
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        Log.i(TAG, "notification listener connected (metadata only)")
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        try {
            val pkg = sbn.packageName ?: return
            val key = sbn.key ?: ""
            val channel = sbn.notification?.channelId ?: ""
            val postedAt = sbn.postTime
            val extras = sbn.notification?.extras
            val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()
            val text = extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString()
                ?: extras?.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()

            val payload = mutableMapOf<String, Any?>(
                "packageName" to pkg,
                "postedAt" to postedAt
            )
            if (key.isNotEmpty()) payload["id"] = key.take(120)
            if (channel.isNotEmpty()) payload["channel"] = channel.take(80)
            if (!title.isNullOrEmpty()) payload["titleHash"] = sha256Prefix(title)

            // 白名单包才附带正文；默认路径仍然只发元数据。
            if (pkg in CONTENT_PACKAGES) {
                if (!title.isNullOrEmpty()) payload["title"] = title.take(240)
                if (!text.isNullOrEmpty()) payload["text"] = text.take(1000)
            }

            eventSender.get()?.invoke(EventFrame("notification_posted", payload))
        } catch (e: Exception) {
            Log.w(TAG, "onNotificationPosted failed", e)
        }
    }

    private fun sha256Prefix(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }.take(16)
    }
}
