// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * 直接向 DSH 宿主拉会话列表，供原生首屏使用（不依赖 WebView 先渲染）。
 *
 * 走的是 Web UI 自己用的同一套 RPC：`POST /api/session/list`，body 为
 * `{"type":"client-request","rpcId":..,"method":"session/list","payload":{"args":{"_request":{}}}}`，
 * 认证靠 `dmb` 设备 cookie。返回 `{"result":{"ok":true,"value":{"items":[...]}}}`。
 */
object SessionListFetcher {

    private const val MEDIA_JSON = "application/json"

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            // 蜂窝网络下公共通道单次 RPC 实测 2.5s 左右，但隧道抖动时会更久；
            // 首屏宁可等久一点也不要把缓存刷成空列表，所以超时给得比 HTTP 默认宽。
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .callTimeout(30, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    class FetchException(message: String) : Exception(message)

    /** 拉取最近会话；失败抛 [FetchException]，调用方回落到缓存。 */
    fun fetch(base: String, token: String, limit: Int = 20): List<SessionCache.SessionSummary> {
        val url = base.trimEnd('/') + "/api/session/list"
        val rpcId = UUID.randomUUID().toString()
        val body = JSONObject()
            .put("type", "client-request")
            .put("rpcId", rpcId)
            .put("method", "session/list")
            .put("payload", JSONObject().put("args", JSONObject().put("_request", JSONObject())))
            .toString()
        val request = Request.Builder()
            .url(url)
            .header("Cookie", "dmb=$token")
            .header("Accept", MEDIA_JSON)
            .post(body.toRequestBody(MEDIA_JSON.toMediaType()))
            .build()

        val text = try {
            client.newCall(request).execute().use { resp ->
                if (!resp.isSuccessful) throw FetchException("HTTP ${resp.code}")
                resp.body?.string().orEmpty()
            }
        } catch (e: FetchException) {
            throw e
        } catch (e: Exception) {
            throw FetchException(e.message ?: e.javaClass.simpleName)
        }

        return parse(text, limit)
    }

    /** 纯解析函数，便于 JVM 单测（不触网）。 */
    fun parse(text: String, limit: Int = 20): List<SessionCache.SessionSummary> {
        val root = try {
            JSONObject(text)
        } catch (e: Exception) {
            throw FetchException("响应不是 JSON")
        }
        val result = root.optJSONObject("result") ?: throw FetchException("缺少 result")
        if (!result.optBoolean("ok", false)) {
            throw FetchException(result.optString("error").ifBlank { "RPC 失败" })
        }
        val value = result.optJSONObject("value") ?: throw FetchException("缺少 value")
        val items = value.optJSONArray("items") ?: return emptyList()
        val out = ArrayList<SessionCache.SessionSummary>(items.length())
        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: continue
            val id = item.optString("sessionId").trim()
            if (id.isEmpty()) continue
            val projections = item.optJSONObject("projections")
            val values = projections?.optJSONObject("values")
            val title = values?.optString("title").orEmpty().trim()
            out.add(
                SessionCache.SessionSummary(
                    sessionId = id,
                    title = title.take(SessionCache.MAX_TITLE),
                    updatedAt = item.optLong("updatedAt", 0L),
                    running = item.optBoolean("running", false),
                    blank = item.optBoolean("blank", false),
                )
            )
        }
        return out.sortedByDescending { it.updatedAt }.take(limit)
    }
}
