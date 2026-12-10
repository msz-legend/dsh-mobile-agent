// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import java.security.SecureRandom

/**
 * 由 App 自己拉起 shell daemon 时用到的命令构造与 token 生成（纯 JVM，便于单测）。
 *
 * 命令最终会通过 ADB 的 shell 服务执行，等价于一条 `sh -c` 命令串。
 * 因此这里的每一个参数都必须先经过白名单校验：token 只允许小写 hex，
 * jar 路径只允许绝对路径 + [A-Za-z0-9._/-]，端口限定 1..65535。
 */
object DaemonLaunchSpec {
    const val MAIN_CLASS = "com.dsh.mobilebridge.shelldaemon.ShellDaemonMain"
    const val DEFAULT_DAEMON_PORT = 43_110

    /** 与 DaemonAuth.TOKEN_PATTERN 保持一致：32..128 位小写 hex。 */
    private val TOKEN_PATTERN = Regex("^[0-9a-f]{32,128}$")

    /** 绝对路径，不允许空格/引号/分号等 shell 元字符。 */
    private val JAR_PATTERN = Regex("^/[A-Za-z0-9._/-]{1,200}$")

    fun isValidToken(token: String?): Boolean = token != null && TOKEN_PATTERN.matches(token)

    /** 32 字节 = 64 位小写 hex；与 Node 侧 generateDaemonToken() 的长度一致。 */
    fun randomToken(random: SecureRandom = SecureRandom()): String {
        val bytes = ByteArray(32)
        random.nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    /**
     * 构造自启命令。
     *
     * 末尾的 `& \` 让 app_process 脱离当前 shell 流，`>/dev/null 2>&1` 保证
     * adb 流关闭时不会有未读输出把守护进程写阻塞。daemon 只监听 127.0.0.1（见 ShellDaemonMain），
     * 所以这里不需要额外做网络限制。
     */
    fun buildShellCommand(
        jarPath: String,
        port: Int = DEFAULT_DAEMON_PORT,
        token: String? = null,
        allowAnonymous: Boolean = false,
        logRequests: Boolean = false,
    ): String {
        require(JAR_PATTERN.matches(jarPath)) { "unsafe daemon jar path" }
        require(port in PairingInput.MIN_PORT..PairingInput.MAX_PORT) { "port out of range" }
        require(allowAnonymous || isValidToken(token)) { "token required unless anonymous" }
        if (token != null) require(isValidToken(token)) { "token must be 32-128 lowercase hex" }

        val args = buildList {
            add("--port")
            add(port.toString())
            if (token != null) {
                add("--token")
                add(token)
            }
            if (allowAnonymous) add("--allow-anonymous")
            if (logRequests) add("--log-requests")
        }
        return "CLASSPATH=$jarPath app_process /system/bin $MAIN_CLASS " +
            args.joinToString(" ") + " >/dev/null 2>&1 &"
    }

    /** 由 App 拉起时默认写入 /data/local/tmp，与 PC 侧 pushDaemonJar 的落点一致。 */
    const val DEFAULT_JAR_PATH = "/data/local/tmp/dsh-shell-daemon.jar"
}
