// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

import android.content.Context
import com.dsh.mobilebridge.wireless.AdbIdentityStore
import com.dsh.mobilebridge.wireless.LibAdbTransport

/**
 * 把自连 ADB（无线调试自启用的那条通道）适配成 [ShellSecureSettingsAccess] 的胶水。
 *
 * shell uid 天然持有 WRITE_SECURE_SETTINGS，daemon 就是从这条通道拉起的；
 * keeper 缺直接授权时，settings 命令走同一条通道执行即可借权。
 *
 * 约束（Application 启动路径上的东西不许崩）：
 * - [create] 本身永不抛：连 AdbIdentityStore 构造失败都只会得到 canWrite=false 的实例；
 * - 通道可用性 = 存在**已保存**的 identity（loadIfPresent，绝不 loadOrCreate——
 *   新生成、没配对过的密钥连不上 adbd，不是可用信号）；
 * - transport 惰性建、建一次就复用（LibAdbTransport 内部缓存 manager），
 *   exec 串行化：keeper 的 2s tick 与首条命令最多排队一个超时，不会并发开两条 shell 流。
 */
object SelfAdbShellChannel {
    private const val SHELL_TIMEOUT_MS = 8_000L

    fun create(context: Context): ShellSecureSettingsAccess {
        val app = context.applicationContext
        val store = runCatching { AdbIdentityStore(app) }.getOrNull()
        val bridge = Bridge(app, store)
        return ShellSecureSettingsAccess(
            hasChannel = { bridge.identityOrNull() != null },
            exec = { command -> bridge.exec(command) },
        )
    }

    /** 惰性持有 transport 与缓存身份；仅服务于 [create] 的两个 lambda。 */
    private class Bridge(
        private val app: Context,
        private val store: AdbIdentityStore?,
    ) {
        private var cached: AdbIdentityStore.Identity? = null
        private var transport: LibAdbTransport? = null

        /** 命中后缓存（密钥存续期内不变）；未命中不缓存负结果——用户稍后配对成功要能被看见。 */
        fun identityOrNull(): AdbIdentityStore.Identity? = synchronized(this) {
            cached ?: runCatching { store?.loadIfPresent() }.getOrNull()?.also { cached = it }
        }

        fun exec(command: String): ShellExecResult = synchronized(this) {
            val identity = identityOrNull() ?: return ShellExecResult(-1, "尚未保存可配对的 ADB 身份")
            val t = transport ?: LibAdbTransport(app, identity).also { transport = it }
            runCatching { t.runShell(command, SHELL_TIMEOUT_MS) }
                .getOrElse { e -> ShellExecResult(-1, e.message ?: e.javaClass.simpleName) }
        }
    }
}
