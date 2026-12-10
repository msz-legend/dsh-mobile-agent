// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 连接层鉴权状态机（S1）：AWAIT_HELLO → AWAIT_PROOF → OPEN。
 *
 * 每条新连接建一个 [AuthGate]；token 非空时所有帧必须先走这里，OPEN 之前
 * 没有任何帧会到达 [RpcHandler]（fail-closed）。握手流程（双向 HMAC-SHA256）：
 *
 * 1. 客户端 → {"jsonrpc":"2.0","id":0,"method":"hello","params":{"nonce":"<16-64 hex>"}}
 * 2. 守护   → result {"scheme":"hmac-sha256","nonce":"<32 hex>","proof":"serverProof(...)"}
 *    客户端用 serverProof 验证守护确实持有 token（防本机冒名监听）。
 * 3. 客户端 → {"jsonrpc":"2.0","id":0,"method":"auth","params":{"proof":"clientProof(...)"}}
 * 4. 守护   → result {"ok":true,"proto":N}，状态 OPEN；proof 错误 → auth_failed 并关闭连接。
 *
 * OPEN 之前收到任何其他 method / 解析失败 → auth_required（状态不变）。
 */
class AuthGate(
  private val token: String,
  private val supportedProto: Int = RpcHandler.PROTO_VERSION,
) {
  sealed class Decision {
    /** 直接写回给客户端的握手响应。 */
    class Respond(val json: String) : Decision()

    /** 写回后必须立即关闭连接（鉴权失败）。 */
    class Reject(val json: String) : Decision()

    /** 已通过鉴权：把原始帧交给 RpcHandler.handle。 */
    object Pass : Decision()
  }

  private enum class State { AWAIT_HELLO, AWAIT_PROOF, OPEN }

  private var state = State.AWAIT_HELLO

  /** 每条连接独立生成的服务端 nonce（32 hex）。 */
  private val serverNonce: String = DaemonAuth.randomHex()
  private var clientNonce: String? = null

  val isOpen: Boolean get() = state == State.OPEN

  fun onFrame(raw: String): Decision = when (state) {
    State.OPEN -> Decision.Pass
    State.AWAIT_HELLO -> onHello(raw)
    State.AWAIT_PROOF -> onProof(raw)
  }

  private fun onHello(raw: String): Decision {
    val parsed = parseObject(raw) ?: return authRequired(JsonValue.Null)
    val id = parsed["id"] ?: JsonValue.Null
    if (parsed.string("method") != "hello") return authRequired(id)
    val nonce = parsed.obj("params")?.string("nonce")
    if (nonce == null || !DaemonAuth.isValidNonce(nonce)) return authRequired(id)
    clientNonce = nonce
    state = State.AWAIT_PROOF
    return Decision.Respond(
      resultEnvelope(
        id,
        jsonObj(
          "scheme" to jsonStr(DaemonAuth.SCHEME),
          "nonce" to jsonStr(serverNonce),
          "proof" to jsonStr(DaemonAuth.serverProof(token, serverNonce, nonce)),
        ),
      ),
    )
  }

  private fun onProof(raw: String): Decision {
    val parsed = parseObject(raw) ?: return authRequired(JsonValue.Null)
    val id = parsed["id"] ?: JsonValue.Null
    if (parsed.string("method") != "auth") return authRequired(id)
    val proof = parsed.obj("params")?.string("proof") ?: return authRequired(id)
    val nonce = clientNonce ?: return authRequired(id)
    if (!DaemonAuth.verify(token, DaemonAuth.clientProof(token, nonce, serverNonce), proof)) {
      return Decision.Reject(errorEnvelope(id, RpcErrors.AUTH_FAILED, "auth_failed"))
    }
    state = State.OPEN
    return Decision.Respond(
      resultEnvelope(
        id,
        jsonObj("ok" to jsonBool(true), "proto" to jsonInt(supportedProto)),
      ),
    )
  }

  private fun authRequired(id: JsonValue): Decision =
    Decision.Respond(errorEnvelope(id, RpcErrors.AUTH_REQUIRED, "auth_required"))

  private fun parseObject(raw: String): JsonValue.Obj? = try {
    MiniJson.parse(raw) as? JsonValue.Obj
  } catch (error: Exception) {
    null
  }

  private fun resultEnvelope(id: JsonValue, result: JsonValue): String = MiniJson.stringify(
    jsonObj(
      "jsonrpc" to jsonStr("2.0"),
      "id" to id,
      "result" to result,
    ),
  )

  private fun errorEnvelope(id: JsonValue, code: Int, name: String): String = MiniJson.stringify(
    jsonObj(
      "jsonrpc" to jsonStr("2.0"),
      "id" to id,
      "error" to jsonObj("code" to jsonInt(code), "message" to jsonStr(name)),
    ),
  )
}
