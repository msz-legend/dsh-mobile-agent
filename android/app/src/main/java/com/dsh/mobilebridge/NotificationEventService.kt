// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import com.dsh.mobilebridge.control.NotificationPolicy
import com.dsh.mobilebridge.control.EventFrame
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.atomic.AtomicBoolean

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
        val eventSender = AtomicReference<((EventFrame) -> Unit)?>(null)

        /**
         * 监听器是否已被系统回调连接。ColorOS 在 force-stop/冻结后经常「设置里已授权但
         * 服务不再被 bind」（dumpsys 里 Allowed 有我们、Live 没有我们），事件静默丢失。
         * 看门狗据此判断需要 requestRebind 自愈；本标志只在进程内有意义。
         */
        val connected = AtomicBoolean(false)
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        connected.set(true)
        Log.i(TAG, "notification listener connected (metadata only)")
        // 恢复动态正文白名单（update_config 帧持久化的值），保证先于通知回调生效。
        try {
            com.dsh.mobilebridge.control.NotificationConfigStore.load(this)
        } catch (e: Exception) {
            Log.w(TAG, "restore content packages failed", e)
        }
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

    override fun onListenerDisconnected() {
        connected.set(false)
        Log.i(TAG, "notification listener disconnected")
        super.onListenerDisconnected()
    }

    private fun emit(sbn: StatusBarNotification?, state: String) {
        if (sbn == null) return
        try {
            val pkg = sbn.packageName ?: return
            val flags = sbn.notification?.flags ?: 0
            if (NotificationPolicy.isGroupSummary(flags)) return
            if (NotificationPolicy.shouldDropOngoing(flags, pkg)) return

            val key = sbn.key ?: ""
            val channel = sbn.notification?.channelId ?: ""
            val postedAt = sbn.postTime

            val payload = mutableMapOf<String, Any?>(
                "packageName" to pkg,
                "postedAt" to postedAt,
                "state" to state,
            )
            if (key.isNotEmpty()) payload["id"] = NotificationPolicy.truncate(key, NotificationPolicy.ID_MAX_LENGTH)
            if (channel.isNotEmpty()) payload["channel"] = NotificationPolicy.truncate(channel, NotificationPolicy.CHANNEL_MAX_LENGTH)

            // 只有新消息才可能带正文；removed/active 只发元数据。
            if (state == "posted") {
                val extras = sbn.notification?.extras
                val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()
                val text = extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString()
                    ?: extras?.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
                if (!title.isNullOrEmpty()) payload["titleHash"] = NotificationPolicy.sha256Prefix(title)
                // 白名单包才附带正文；默认路径仍然只发元数据。
                if (NotificationPolicy.capturesContent(pkg)) {
                    if (!title.isNullOrEmpty()) {
                        payload["title"] = NotificationPolicy.truncate(title, NotificationPolicy.TITLE_MAX_LENGTH)
                    }
                    if (!text.isNullOrEmpty()) {
                        payload["text"] = NotificationPolicy.truncate(text, NotificationPolicy.TEXT_MAX_LENGTH)
                    }
                }
            }

            eventSender.get()?.invoke(EventFrame("notification_posted", payload))
        } catch (e: Exception) {
            Log.w(TAG, "emit notification ($state) failed", e)
        }
    }

}
