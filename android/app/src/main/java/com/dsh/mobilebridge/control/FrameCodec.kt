// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import android.util.Log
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
    /** 出站事件的稳定 id：出站队列重试时复用，PC 端据此幂等去重。 */
    val eventId: String? = null,
)

/** PC 对事件帧的确认（ack）：eventId 命中出站队列即标记已送达。 */
data class AckFrame(
    val sourceId: String?,
    val eventId: String,
    val receivedAt: Long?,
    val duplicate: Boolean,
)

object FrameCodec {
    private const val TAG = "FrameCodec"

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
                    approvalId = json.optString("approvalId").ifEmpty { null },
                )
            }

            "channels_changed" -> {
                ParsedFrame.ChannelsChanged
            }

            // 配置帧：宿主经设备审批卡批准后下发（当前只有通知正文白名单）。
            // 解析 fail-closed：包名形状不符或配置名未知一律按 Unknown 丢弃。
            "update_config" -> {
                val config = json.optString("config", "")
                val packages =
                    try {
                        val array = json.getJSONArray("packages")
                        (0 until array.length()).map { array.getString(it) }
                    } catch (e: Exception) {
                        null
                    }
                val valid =
                    config == "notification_content_packages" &&
                        packages != null &&
                        packages.isNotEmpty() &&
                        packages.size <= 64 &&
                        packages.all { it.length <= 121 && NotificationPolicy.PACKAGE_REGEX.matches(it) }
                if (valid) {
                    ParsedFrame.UpdateConfig(packages = packages!!)
                } else {
                    Log.w(TAG, "invalid update_config frame dropped")
                    ParsedFrame.Unknown
                }
            }

            // 事件 ACK：PC 已落库（duplicate=true 表示重发命中幂等）。
            "ack" -> {
                ParsedFrame.Ack(
                    AckFrame(
                        sourceId = json.optString("sourceId").ifEmpty { null },
                        eventId = json.optString("eventId"),
                        receivedAt = if (json.has("receivedAt")) json.optLong("receivedAt") else null,
                        duplicate = json.optBoolean("duplicate", false),
                    ),
                )
            }

            // PC 推送的个人智能体状态快照与动作回执（字段白名单由 PC 端固定）。
            "personal_agent_state" -> {
                ParsedFrame.PersonalAgentState(json)
            }

            "event" -> {
                ParsedFrame.Event(
                    EventFrame(
                        event = json.optString("event", ""),
                        payload = json.optJSONObject("payload")?.toMap() ?: emptyMap(),
                        eventId = json.optString("eventId").ifEmpty { null },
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
                event.eventId?.let { put("eventId", it) }
            }
        return json.toString()
    }

    fun encodePing(): String = JSONObject().apply { put("type", "ping") }.toString()

    fun encodePong(): String = JSONObject().apply { put("type", "pong") }.toString()

    /** 手机请求一次个人智能体状态快照；requestId 会随回执帧原样返回。 */
    fun encodePersonalAgentStateRequest(requestId: String): String =
        JSONObject().apply {
            put("type", "personal_agent_state_request")
            put("requestId", requestId)
        }.toString()

    /** 手机发起受控动作；extra 仅放决策/开关等必要字段，不放事件正文。 */
    fun encodePersonalAgentAct(
        requestId: String,
        op: String,
        targetId: String? = null,
        extra: Map<String, Any?> = emptyMap(),
    ): String =
        JSONObject().apply {
            put("type", "personal_agent_act")
            put("requestId", requestId)
            put("op", op)
            if (targetId != null) put("targetId", targetId)
            if (extra.isNotEmpty()) put("extra", JSONObject(extra))
        }.toString()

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

        /** PC 确认事件已持久化；出站队列据此出队。 */
        data class Ack(
            val frame: AckFrame,
        ) : ParsedFrame()

        /** PC 推送的个人智能体状态快照与动作回执（只读 JSONObject，按白名单取字段）。 */
        data class PersonalAgentState(
            val json: JSONObject,
        ) : ParsedFrame()

        /** PC 指令：手机切换到指定通道 base（白名单校验在 WebSocketManager 侧）。 */
        data class SwitchChannel(
            val base: String,
            val label: String,
        ) : ParsedFrame()

        /** PC 指令：更新通知正文白名单（已通过设备审批卡；形状校验在解析时完成）。 */
        data class UpdateConfig(
            val packages: List<String>,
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
            val approvalId: String? = null,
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
