// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets

// ===== Protocol Data Classes =====

/** Strict selector from spec §2.3: matchIndex null means unspecified. */
data class Selector(
    val by: String,
    val value: String,
    val matchIndex: Int? = null,
)

data class InstructionFrame(
    val instructionId: String,
    val sessionId: String?,
    val deviceId: String?,
    val action: String,
    val payload: JSONObject,
    val timeoutMs: Long,
    val issuedAt: Long,
)

sealed class ActionResult {
    data class Ok(
        val data: Map<String, Any?>,
    ) : ActionResult()

    data class Fail(
        val code: String,
        val message: String,
    ) : ActionResult()
}

data class ResultFrame(
    val instructionId: String,
    val status: String,
    val data: Map<String, Any?>? = null,
    val error: ErrorInfo? = null,
    val finishedAt: Long = System.currentTimeMillis(),
)

data class ErrorInfo(
    val code: String,
    val message: String,
)

data class EventFrame(
    val event: String,
    val payload: Map<String, Any?> = emptyMap(),
)

object FrameCodec {
    /** 0x01 = binary screenshot frame: 1 type byte + 4-byte BE id length + id + image. */
    private const val TYPE_SCREENSHOT: Byte = 0x01

    fun parseText(text: String): ParsedFrame {
        val json = JSONObject(text)
        return when (json.optString("type")) {
            "instruction" -> {
                ParsedFrame.Instruction(
                    InstructionFrame(
                        instructionId = json.getString("instructionId"),
                        sessionId = json.optString("sessionId").ifEmpty { null },
                        deviceId = json.optString("deviceId").ifEmpty { null },
                        action = json.getString("action"),
                        payload = json.optJSONObject("payload") ?: JSONObject(),
                        timeoutMs = json.optLong("timeoutMs", 15000L),
                        issuedAt = json.optLong("issuedAt", System.currentTimeMillis()),
                    ),
                )
            }

            "ping" -> {
                ParsedFrame.Ping
            }

            "pong" -> {
                ParsedFrame.Pong
            }

            "switch_channel" -> {
                ParsedFrame.SwitchChannel(
                    base = json.optString("base", ""),
                    label = json.optString("label", ""),
                )
            }

            // 手机通知（会话完成 / 需要澄清 / 工具审批 / 系统事件）：PC 直连推给已配对 App，弹系统通知。
            // cancel=true 时语义反转：撤下该槽通知（审批被 PC 静默撤回时用，同一槽位推导规则）。
            "notify" -> {
                ParsedFrame.Notify(
                    seq = json.optLong("seq", 0L),
                    kind = json.optString("kind", "session"),
                    title = json.optString("title", ""),
                    body = json.optString("body", ""),
                    sessionId = json.optString("sessionId").ifEmpty { null },
                    notificationId = if (json.has("notificationId")) json.optInt("notificationId", 0) else null,
                    ongoing = json.optBoolean("ongoing", false),
                    cancel = json.optBoolean("cancel", false),
                )
            }

            "channels_changed" -> {
                ParsedFrame.ChannelsChanged
            }

            "event" -> {
                ParsedFrame.Event(
                    EventFrame(
                        event = json.optString("event", ""),
                        payload = json.optJSONObject("payload")?.toMap() ?: emptyMap(),
                    ),
                )
            }

            else -> {
                ParsedFrame.Unknown
            }
        }
    }

    fun encodeResult(result: ResultFrame): String {
        val json =
            JSONObject().apply {
                put("type", "result")
                put("instructionId", result.instructionId)
                put("status", result.status)
                result.data?.let { put("data", JSONObject(it)) }
                result.error?.let { err ->
                    put(
                        "error",
                        JSONObject().apply {
                            put("code", err.code)
                            put("message", err.message)
                        },
                    )
                }
                put("finishedAt", result.finishedAt)
            }
        return json.toString()
    }

    /** Encode a result with a pre-built data JSONObject (for complex data like lists). */
    fun encodeResultWithData(
        result: ResultFrame,
        data: JSONObject,
    ): String {
        val json =
            JSONObject().apply {
                put("type", "result")
                put("instructionId", result.instructionId)
                put("status", result.status)
                put("data", data)
                result.error?.let { err ->
                    put(
                        "error",
                        JSONObject().apply {
                            put("code", err.code)
                            put("message", err.message)
                        },
                    )
                }
                put("finishedAt", result.finishedAt)
            }
        return json.toString()
    }

    fun encodeEvent(event: EventFrame): String {
        val json =
            JSONObject().apply {
                put("type", "event")
                put("event", event.event)
                put("payload", JSONObject(event.payload))
            }
        return json.toString()
    }

    fun encodePing(): String = JSONObject().apply { put("type", "ping") }.toString()

    fun encodePong(): String = JSONObject().apply { put("type", "pong") }.toString()

    fun encodeScreenshotFrame(
        instructionId: String,
        imageBytes: ByteArray,
    ): ByteArray {
        val idBytes = instructionId.toByteArray(StandardCharsets.UTF_8)
        val buffer =
            ByteBuffer
                .allocate(1 + 4 + idBytes.size + imageBytes.size)
                .order(ByteOrder.BIG_ENDIAN)
        buffer.put(TYPE_SCREENSHOT)
        buffer.putInt(idBytes.size)
        buffer.put(idBytes)
        buffer.put(imageBytes)
        return buffer.array()
    }

    sealed class ParsedFrame {
        data class Instruction(
            val frame: InstructionFrame,
        ) : ParsedFrame()

        data class Event(
            val frame: EventFrame,
        ) : ParsedFrame()

        /** PC 指令：手机切换到指定通道 base（白名单校验在 WebSocketManager 侧）。 */
        data class SwitchChannel(
            val base: String,
            val label: String,
        ) : ParsedFrame()

        /** PC 指令：弹手机通知（kind = session / clarify / approval / system；seq 单调递增，手机端据此去重）。
         *  cancel=true 表示撤下同槽通知（老 PC 版本不带此字段，optBoolean 默认 false 兼容）。 */
        data class Notify(
            val seq: Long,
            val kind: String,
            val title: String,
            val body: String,
            val sessionId: String?,
            val notificationId: Int?,
            val ongoing: Boolean,
            val cancel: Boolean = false,
        ) : ParsedFrame()

        /** PC 广播：通道列表可能已过期（PC 换网/换 LAN IP/隧道地址变化），手机应重拉并重选路。 */
        object ChannelsChanged : ParsedFrame()

        object Ping : ParsedFrame()

        object Pong : ParsedFrame()

        object Unknown : ParsedFrame()
    }
}

private fun JSONObject.toMap(): Map<String, Any?> {
    val map = mutableMapOf<String, Any?>()
    keys().forEach { key -> map[key] = get(key) }
    return map
}
