// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/** JSON-RPC 2.0 错误码（见 docs/shadow-auto/spec.md 错误码表）。 */
object RpcErrors {
  const val PARSE_ERROR = -32700
  const val INVALID_REQUEST = -32600
  const val METHOD_NOT_FOUND = -32601
  const val INVALID_PARAMS = -32602
  const val INTERNAL_ERROR = -32603

  const val PROTOCOL_UNSUPPORTED = -32001
  const val UNKNOWN_KEY = -32002
  const val DISPLAY_ERROR = -32003
  const val ROM_CHECK_FAILED = -32004

  /** S1：连接未完成握手就调用 RPC（auth_required）。 */
  const val AUTH_REQUIRED = -32005

  /** S1：握手证明校验失败（auth_failed，连接会被守护关闭）。 */
  const val AUTH_FAILED = -32006
}

/** 方法实现抛它来表达结构化错误；RpcHandler 会转成错误信封。 */
class RpcException(
  val code: Int,
  val name: String,
  message: String = name,
  val data: JsonValue? = null,
) : Exception(message)

fun interface RpcMethod {
  /** @param params 请求里的 params 对象；缺省为 null。 */
  fun call(params: JsonValue.Obj?): JsonValue
}

/**
 * JSON-RPC 分派核心。纯逻辑、无 IO、无 Android framework 依赖，因此可在 JVM 单测里逐字断言
 * 响应字节（AC1.1-1.3 / AC3.5）。
 *
 * 协议约定：
 * - 请求体是单个 JSON 对象（批量请求不在 MVP 范围）；
 * - params.proto 表示客户端协议版本，高于守护的 supportedProto 即拒绝（前向不兼容）；
 * - 无 id 的请求是通知，不回包（返回空串），并有单独的测试位（避免客户端把空串当响应）。
 */
class RpcHandler(
  val supportedProto: Int = PROTO_VERSION,
  methods: Map<String, RpcMethod> = emptyMap(),
) {
  private val methods: LinkedHashMap<String, RpcMethod> = LinkedHashMap()

  init {
    for ((name, method) in methods) this.methods[name] = method
    if (!this.methods.containsKey("ping")) {
      this.methods["ping"] = RpcMethod { _ -> jsonObj("pong" to jsonBool(true), "proto" to jsonInt(supportedProto)) }
    }
  }

  fun register(name: String, method: RpcMethod): RpcHandler {
    methods[name] = method
    return this
  }

  fun methodNames(): List<String> = methods.keys.toList()

  /**
   * 处理一条请求报文，返回要写回的响应报文；通知请求返回空串。
   */
  fun handle(raw: String): String {
    val parsed: JsonValue = try {
      MiniJson.parse(raw)
    } catch (error: Exception) {
      return errorEnvelope(JsonValue.Null, RpcErrors.PARSE_ERROR, "parse_error")
    }
    if (parsed !is JsonValue.Obj) {
      return errorEnvelope(JsonValue.Null, RpcErrors.INVALID_REQUEST, "invalid_request")
    }

    val idValue = parsed["id"]
    val notification = idValue == null
    val id = idValue ?: JsonValue.Null

    val methodName = parsed.string("method")
    if (methodName == null) {
      return if (notification) EMPTY else errorEnvelope(id, RpcErrors.INVALID_REQUEST, "invalid_request")
    }

    val params = parsed.obj("params")
    val requestedProto = params?.int("proto")
    if (requestedProto != null && requestedProto > supportedProto) {
      val data = jsonObj("supported" to jsonInt(supportedProto), "requested" to jsonInt(requestedProto))
      return if (notification) {
        EMPTY
      } else {
        errorEnvelope(id, RpcErrors.PROTOCOL_UNSUPPORTED, "protocol_unsupported", data)
      }
    }

    val method = methods[methodName]
    if (method == null) {
      val data = jsonObj("available" to JsonValue.Arr().also { arr -> methods.keys.forEach { arr.add(jsonStr(it)) } })
      return if (notification) {
        EMPTY
      } else {
        errorEnvelope(id, RpcErrors.METHOD_NOT_FOUND, "method_not_found", data)
      }
    }

    val result: JsonValue = try {
      method.call(params)
    } catch (error: RpcException) {
      return if (notification) EMPTY else errorEnvelope(id, error.code, error.name, error.data)
    } catch (error: Exception) {
      val message = error.message ?: error.javaClass.simpleName
      return if (notification) {
        EMPTY
      } else {
        errorEnvelope(id, RpcErrors.INTERNAL_ERROR, "internal_error", jsonObj("detail" to jsonStr(message)))
      }
    }

    if (notification) return EMPTY
    return MiniJson.stringify(
      jsonObj(
        "jsonrpc" to jsonStr("2.0"),
        "id" to id,
        "result" to result,
      ),
    )
  }

  private fun errorEnvelope(id: JsonValue, code: Int, name: String, data: JsonValue? = null): String {
    val error = jsonObj("code" to jsonInt(code), "message" to jsonStr(name))
    if (data != null) error.put("data", data)
    return MiniJson.stringify(
      jsonObj(
        "jsonrpc" to jsonStr("2.0"),
        "id" to id,
        "error" to error,
      ),
    )
  }

  companion object {
    const val PROTO_VERSION = 1
    const val EMPTY = ""
  }
}
