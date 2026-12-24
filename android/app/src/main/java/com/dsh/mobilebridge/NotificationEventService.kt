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
 * 默认只上报：包名、渠道、通知 key、发布时间、标题哈希、通知状态（posted/removed/active）。
 * 对白名单包（当前仅功能性通过 case 使用的时钟包）额外上报标题/正文，
 * 仅用于本机规则写备忘录；不落盘、不上云、不广播到 SSE。
 *
 * group summary 与 ongoing 通知默认过滤：前者是子通知的聚合重复，
 * 后者是常驻状态（音乐、充电）而非消息；功能性白名单包的 ongoing 通知保留。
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
        // 连接建立时补发当前活动的通知，让 PC 侧在重连后重建通知状态。
        try {
            activeNotifications?.forEach { sbn -> emit(sbn, "active") }
        } catch (e: Exception) {
            Log.w(TAG, "active notification snapshot failed", e)
        }
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        emit(sbn, "posted")
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {
        emit(sbn, "removed")
    }

    private fun emit(sbn: StatusBarNotification?, state: String) {
        if (sbn == null) return
        try {
            val pkg = sbn.packageName ?: return
            val flags = sbn.notification?.flags ?: 0
            if (flags and Notification.FLAG_GROUP_SUMMARY != 0) return
            if (flags and Notification.FLAG_ONGOING_EVENT != 0 && pkg !in CONTENT_PACKAGES) return

            val key = sbn.key ?: ""
            val channel = sbn.notification?.channelId ?: ""
            val postedAt = sbn.postTime

            val payload = mutableMapOf<String, Any?>(
                "packageName" to pkg,
                "postedAt" to postedAt,
                "state" to state,
            )
            if (key.isNotEmpty()) payload["id"] = key.take(120)
            if (channel.isNotEmpty()) payload["channel"] = channel.take(80)

            // 只有新消息才可能带正文；removed/active 只发元数据。
            if (state == "posted") {
                val extras = sbn.notification?.extras
                val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()
                val text = extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString()
                    ?: extras?.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
                if (!title.isNullOrEmpty()) payload["titleHash"] = sha256Prefix(title)
                // 白名单包才附带正文；默认路径仍然只发元数据。
                if (pkg in CONTENT_PACKAGES) {
                    if (!title.isNullOrEmpty()) payload["title"] = title.take(240)
                    if (!text.isNullOrEmpty()) payload["text"] = text.take(1000)
                }
            }

            eventSender.get()?.invoke(EventFrame("notification_posted", payload))
        } catch (e: Exception) {
            Log.w(TAG, "emit notification ($state) failed", e)
        }
    }

    private fun sha256Prefix(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }.take(16)
    }
}
