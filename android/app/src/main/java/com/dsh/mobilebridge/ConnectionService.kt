// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.dsh.mobilebridge.control.WebSocketManager

/**
 * Foreground service for control channel keep-alive (§6.2).
 * OEM battery whitelist still requires manual user setup (documented in README).
 */
class ConnectionService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // This service starts at app launch purely to keep the WebSocket control
        // channel alive -- BEFORE the user ever grants screen-capture permission.
        //
        // Android 14+ (API 34+) rejects an FGS of type mediaProjection unless the
        // app already holds a live projection grant (CAPTURE_VIDEO_OUTPUT /
        // project_media). Starting it here threw SecurityException and crashed the
        // app on launch on newer devices (e.g. Android 17 / targetSDK 35).
        //
        // Screenshot path by OS:
        //   API 30+ -> AccessibilityService.takeScreenshot(): NO mediaProjection
        //              FGS is needed at all. Use specialUse only.
        //   API 29  -> Path-D MediaProjection screenshot; some old ROMs require a
        //              running mediaProjection FGS at getMediaProjection() time.
        //              API 29 has no FGS-type permission enforcement, so keep it.
        when (val type = fgsTypeForSdk(Build.VERSION.SDK_INT)) {
            FGS_TYPE_SPECIAL_USE -> {
                @Suppress("WrongConstant")
                startForeground(NOTIFICATION_ID, buildNotification(), type)
            }
            FGS_TYPE_MEDIA_PROJECTION -> {
                @Suppress("WrongConstant")
                startForeground(NOTIFICATION_ID, buildNotification(), type)
            }
            else -> {
                @Suppress("DeprecatedCallableAddReplaceWith")
                startForeground(NOTIFICATION_ID, buildNotification())
            }
        }
        // 前台服务只保活；连接本体由进程级 Controller 持有。服务重启后由这里补一次恢复。
        ConnectionController.ensureFromService(applicationContext)
        return START_STICKY
    }

    override fun onDestroy() {
        // 服务被系统/ROM 杀掉时不要主动断 WS：进程存活期间由 ConnectionController 持有连接，
        // 进程真被杀掉时 OS 会回收 socket；START_STICKY 重启后 Controller 自行恢复。
        super.onDestroy()
    }

    private fun buildNotification(): Notification {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.notification_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply { description = getString(R.string.notification_channel_desc) }
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
        // B-4a：常驻通知必须可点——点开直达 MainActivity，而不是一条「死」通知。
        val contentIntent =
            PendingIntent.getActivity(
                this,
                0,
                Intent(this, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(getString(R.string.notification_text))
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .setContentIntent(contentIntent)
            .build()
    }

    companion object {
        private const val CHANNEL_ID = "dmb_control"
        private const val NOTIFICATION_ID = 1001

        // FGS type bit flags — values verified against aapt-compiled manifest (0x40000020):
        //   SPECIAL_USE       = 1 shl 30 = 0x40000000
        //   MEDIA_PROJECTION  = 1 shl 5  = 0x00000020
        // (Do NOT assume specialUse is bit 0 — that is not a subset of the manifest flag.)
        const val FGS_TYPE_NONE = 0
        const val FGS_TYPE_SPECIAL_USE = 1 shl 30
        const val FGS_TYPE_MEDIA_PROJECTION = 1 shl 5

        /**
         * Pure, unit-testable FGS-type routing.
         * API 30+ never needs mediaProjection at keep-alive start (screenshots use
         * AccessibilityService.takeScreenshot) and Android 14+ would crash if we
         * declared it without a live projection grant. Only API 29 keeps the legacy
         * mediaProjection type for its Path-D screenshot path.
         */
        fun fgsTypeForSdk(sdk: Int): Int = when {
            sdk >= Build.VERSION_CODES.R -> FGS_TYPE_SPECIAL_USE
            sdk >= Build.VERSION_CODES.Q -> FGS_TYPE_MEDIA_PROJECTION
            else -> FGS_TYPE_NONE
        }

        /**
         * B-4b：连接状态 → 常驻通知正文。纯映射，JVM 可测。
         * DISCONNECTED 终于用上 notification_disconnected，不再「断线了还自称已连接」。
         */
        fun statusTextFor(status: WebSocketManager.ConnectionStatus): Int =
            when (status) {
                WebSocketManager.ConnectionStatus.CONNECTED -> R.string.notification_text
                WebSocketManager.ConnectionStatus.CONNECTING,
                WebSocketManager.ConnectionStatus.RECONNECTING,
                -> R.string.notification_reconnecting
                WebSocketManager.ConnectionStatus.DISCONNECTED -> R.string.notification_disconnected
            }

        /**
         * B-4/B-6：从服务外更新前台保活通知正文（连接状态 / Agent 执行 / 录制状态）。
         * 对活跃 FGS 的同 id notify() 只会原地更新，不弹第二条。
         */
        fun postStatusText(context: Context, textRes: Int) {
            runCatching {
                val appCtx = context.applicationContext
                val manager = appCtx.getSystemService(NotificationManager::class.java) ?: return
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    manager.createNotificationChannel(
                        NotificationChannel(
                            CHANNEL_ID,
                            appCtx.getString(R.string.notification_channel_name),
                            NotificationManager.IMPORTANCE_LOW,
                        ).apply { description = appCtx.getString(R.string.notification_channel_desc) },
                    )
                }
                val contentIntent =
                    PendingIntent.getActivity(
                        appCtx,
                        0,
                        Intent(appCtx, MainActivity::class.java),
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                val notification =
                    NotificationCompat.Builder(appCtx, CHANNEL_ID)
                        .setSmallIcon(R.drawable.ic_notification)
                        .setContentTitle(appCtx.getString(R.string.notification_title))
                        .setContentText(appCtx.getString(textRes))
                        .setPriority(NotificationCompat.PRIORITY_LOW)
                        .setOngoing(true)
                        .setContentIntent(contentIntent)
                        .build()
                manager.notify(NOTIFICATION_ID, notification)
            }
        }

        fun start(context: Context) {
            val intent = Intent(context, ConnectionService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }
    }
}
