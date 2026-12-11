// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

/**
 * 自连 ADB shell 通道执行一条命令的原始结果。
 * exitCode==-1 表示通道级失败（未连接 / 流异常 / 超时），不是命令本身的退出码；
 * 失败时 stdout 尽量携带可读的错误原因。
 */
data class ShellExecResult(val exitCode: Int, val stdout: String)

/**
 * 经自连 ADB 通道「借」shell uid 的 WRITE_SECURE_SETTINGS 的 [SecureSettingsAccess] 实现。
 *
 * 背景：App 自己拿不到 signature|privileged 的 WRITE_SECURE_SETTINGS，但自连 ADB 的
 * daemon 就是经这条通道以 shell uid 拉起的，shell uid 天然可写 Settings.Secure。
 * 于是把 `settings get/put secure enabled_accessibility_services` 发到同一条通道执行，
 * keeper 在没有直接授权时也能自愈（见 CompositeSecureSettingsAccess 的选路）。
 *
 * 仍是纯 Kotlin：通道以两个注入 lambda（hasChannel/exec）表达，JVM 单测零 Android。
 * 本类是命令注入的唯一防线——enabled_accessibility_services 的值是我们拼进 sh 命令行
 * 的，白名单之外的任何组件名直接拒绝、一个字符都不执行。写回后必须再读一次比对：
 * raw v2 shell 流拿不到命令退出码，且 ROM 静默吞写的情况不少，回读一致才算成功。
 */
class ShellSecureSettingsAccess(
    private val hasChannel: () -> Boolean,
    private val exec: (String) -> ShellExecResult,
) : SecureSettingsAccess {

    override fun canWrite(): Boolean = runCatching { hasChannel() }.getOrDefault(false)

    /**
     * 通道级失败（异常 / exitCode!=0）返回 null（读失败，keeper 会跳过本轮）；
     * exitCode==0 且输出为空/`null` 才是确认真空。两者混淆会让 keeper 把
     * 「读不到」当成「全被关掉」，随后全量写回时抹掉用户其它无障碍服务。
     */
    override fun enabledServices(): Set<String>? = try {
        val result = exec(GET_COMMAND)
        if (result.exitCode != 0) null else parseList(result.stdout)
    } catch (t: Throwable) {
        null
    }

    /**
     * 写 = 白名单校验 → put → 回读比对，三步缺一不可。
     * 空集是「主动清空」的标准语义：写 null 让 settings 命令删除该键。
     */
    override fun setEnabledServices(services: Set<String>): Boolean = runCatching {
        val sorted = services.sorted()
        if (sorted.any { !COMPONENT_PATTERN.matches(it) }) return false
        val value = if (sorted.isEmpty()) NULL_LITERAL else sorted.joinToString(":")
        val put = exec("$PUT_COMMAND $value")
        if (put.exitCode != 0) return false
        val readback = exec(GET_COMMAND)
        if (readback.exitCode != 0) return false
        parseList(readback.stdout) == services
    }.getOrDefault(false)

    private companion object {
        const val GET_COMMAND = "settings get secure enabled_accessibility_services"
        const val PUT_COMMAND = "settings put secure enabled_accessibility_services"

        /** settings 命令里 null 字面量 = 删除该键（与 Settings.Secure 读取端返回 "null" 对称）。 */
        const val NULL_LITERAL = "null"

        /**
         * 组件白名单："包名/类名"，两段都只允许字母开头的点分段（字母/数字/下划线），
         * 空格、;、$、`、引号、点号滥用（.. / 首尾点）、路径穿越全部进不来。
         * 注意与任务初稿的正则有一处修正：初稿包名段不允许 `.`，会把
         * "com.dsh.mobilebridge/com.dsh.mobilebridge.AccessibilityServiceImpl" 这种
         * 真实的「包名/服务类全名」直接拒掉，自愈永远写不成；这里放行合法点分，
         * 同时仍然拒绝 "a..b"（空段）。类名段额外放行 ".Short" 相对形式，
         * 那是 Settings.Secure 里出现过的合法存量格式，不能因为借道 shell 就写不回去。
         */
        val COMPONENT_PATTERN = Regex(
            "^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)*(/\\.?[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)*)?$",
        )

        /** Settings.Secure 冒号分隔存储；空输出 / "null" 字面量 → 空集；空白项丢弃。 */
        fun parseList(raw: String): Set<String> {
            val text = raw.trim()
            if (text.isEmpty() || text == NULL_LITERAL) return emptySet()
            return text.split(':').map { it.trim() }.filter { it.isNotEmpty() }.toSet()
        }
    }
}
