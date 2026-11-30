// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities.actions

import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.net.Uri
import android.provider.Settings
import com.dsh.mobilebridge.capabilities.*
import org.json.JSONObject

/** HIGH — set brightness mutates a system setting. */
class SetBrightnessCapability : ContextCapability("set_brightness", RiskLevel.HIGH) {
    override fun validate(p: JSONObject): CapResult.Fail? {
        val level = jint(p, "level", -1)
        return if (level !in 0..255) CapResult.Fail("invalid_payload", "level 必须是 0-255") else null
    }

    override fun probe(ctx: ExecContext): CapStatus {
        val base = super.probe(ctx)
        if (!base.available) return base
        val c = effectiveContext(ctx)!!
        return if (!Settings.System.canWrite(c)) {
            CapStatus(false, "缺少「修改系统设置」权限，无法改亮度", "在系统设置为本应用开启 WRITE_SETTINGS 后重试")
        } else CapStatus(true)
    }

    override fun doExecute(p: JSONObject, c: Context): CapResult = try {
        val level = p.getInt("level")
        Settings.System.putInt(c.contentResolver, Settings.System.SCREEN_BRIGHTNESS, level)
        CapResult.Ok(mapOf("level" to level, "applied" to true))
    } catch (e: Exception) {
        CapResult.Fail("execution_error", e.message ?: "设置亮度失败")
    }
}

/** HIGH — set volume mutates device audio state. */
class SetVolumeCapability : ContextCapability("set_volume", RiskLevel.HIGH) {
    override fun validate(p: JSONObject): CapResult.Fail? {
        val level = jint(p, "level", -1)
        return if (level !in 0..100) CapResult.Fail("invalid_payload", "level 必须是 0-100") else null
    }

    override fun doExecute(p: JSONObject, c: Context): CapResult {
        val am = c.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            ?: return CapResult.Fail("unsupported_action", "AudioManager 不可用")
        return try {
            val streamName = jstr(p, "stream", "music")
            val stream = when (streamName) {
                "ring" -> AudioManager.STREAM_RING
                "alarm" -> AudioManager.STREAM_ALARM
                "notification" -> AudioManager.STREAM_NOTIFICATION
                "call" -> AudioManager.STREAM_VOICE_CALL
                else -> AudioManager.STREAM_MUSIC
            }
            val percent = p.getInt("level")
            val max = am.getStreamMaxVolume(stream)
            val target = (max * percent / 100f).toInt().coerceIn(0, max)
            @Suppress("DEPRECATION") am.setStreamVolume(stream, target, 0)
            CapResult.Ok(mapOf("stream" to streamName, "percent" to percent, "index" to target, "applied" to true))
        } catch (e: Exception) {
            CapResult.Fail("execution_error", e.message ?: "设置音量失败")
        }
    }
}

/** HIGH — open dialer prefilled; no auto-dial, no CALL_PHONE permission. */
class MakeCallCapability : ContextCapability("make_call", RiskLevel.HIGH) {
    override fun validate(p: JSONObject): CapResult.Fail? =
        if (jstr(p, "number", "").isBlank()) CapResult.Fail("invalid_payload", "number is required") else null

    override fun doExecute(p: JSONObject, c: Context): CapResult = try {
        val number = p.getString("number")
        val intent = Intent(Intent.ACTION_DIAL, Uri.parse("tel:$number")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        c.startActivity(intent)
        CapResult.Ok(mapOf("number" to number, "dialerOpened" to true))
    } catch (e: Exception) {
        CapResult.Fail("execution_error", e.message ?: "打开拨号盘失败")
    }
}

/** HIGH — open SMS composer prefilled; no auto-send, no SEND_SMS permission. */
class SendSmsCapability : ContextCapability("send_sms", RiskLevel.HIGH) {
    override fun validate(p: JSONObject): CapResult.Fail? =
        if (jstr(p, "number", "").isBlank()) CapResult.Fail("invalid_payload", "number is required") else null

    override fun doExecute(p: JSONObject, c: Context): CapResult = try {
        val number = p.getString("number")
        val message = p.optString("message", "")
        val intent = Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:$number")).apply {
            putExtra("sms_body", message)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        c.startActivity(intent)
        CapResult.Ok(mapOf("number" to number, "composerOpened" to true))
    } catch (e: Exception) {
        CapResult.Fail("execution_error", e.message ?: "打开短信应用失败")
    }
}
