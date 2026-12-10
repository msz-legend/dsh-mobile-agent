// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

/**
 * 一次「无线调试配对」的目标端点。
 *
 * pairingPort 是系统「无线调试 → 使用配对码配对设备」对话框里显示的端口，
 * 它与之后用来连 shell 的 TLS connect 端口（mDNS 里 _adb-tls-connect._tcp）不是同一个。
 */
data class PairingEndpoint(val host: String, val port: Int) {
    override fun toString(): String = "$host:$port"
}

/**
 * 配对输入的解析与校验（纯 JVM，便于单测）。
 *
 * App 侧自启 daemon 的入口是用户手动输入「IP:配对端口 + 6 位配对码」，
 * 或者 PC 端生成二维码后由用户确认。这里把校验集中到一处：
 * 任何一项不合法都必须在校验阶段就被拒绝，绝不把原始字符串拼进 shell 命令。
 */
object PairingInput {
    const val MIN_PORT = 1
    const val MAX_PORT = 65_535

    /** IPv4 / 主机名／mDNS 名；不允许冒号（避免 IPv6 与端口分隔混淆）、空格与 shell 元字符。 */
    private val HOST_PATTERN = Regex("^[A-Za-z0-9._-]{1,64}$")

    /** ADB 配对码固定 6 位数字。 */
    private val CODE_PATTERN = Regex("^\\d{6}$")

    /**
     * 解析 "host:port"。
     *
     * 只接受恰好一个冒号、端口在 1..65535 的写法；"host"、"host:"、":port" 一律返回 null，
     * 由调用方给出明确的错误文案。
     */
    fun parseEndpoint(raw: String?): PairingEndpoint? {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty() || text.length > 128) return null
        val idx = text.lastIndexOf(':')
        if (idx <= 0 || idx == text.length - 1) return null
        val host = text.substring(0, idx)
        val portText = text.substring(idx + 1)
        if (!HOST_PATTERN.matches(host)) return null
        if (!portText.all { it.isDigit() }) return null
        val port = portText.toIntOrNull() ?: return null
        if (port !in MIN_PORT..MAX_PORT) return null
        return PairingEndpoint(host, port)
    }

    fun isPairingCode(raw: String?): Boolean = CODE_PATTERN.matches(raw?.trim().orEmpty())

    /** 明文 TCP 模式只校验主机名/IP（端口另给），规则与 parseEndpoint 的 host 部分一致。 */
    fun isHost(raw: String?): Boolean = HOST_PATTERN.matches(raw?.trim().orEmpty())
}
