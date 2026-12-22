// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.os.Bundle
import android.text.InputType
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import com.dsh.mobilebridge.wireless.AdbIdentityStore
import com.dsh.mobilebridge.wireless.DaemonLaunchSpec
import com.dsh.mobilebridge.wireless.DaemonTokenStore
import com.dsh.mobilebridge.wireless.LibAdbTransport
import com.dsh.mobilebridge.wireless.PairingInput
import com.dsh.mobilebridge.wireless.SelfStartFlow
import com.dsh.mobilebridge.wireless.SelfStartResult

/**
 * 「无线调试自启守护」：不依赖 PC adb，App 自己完成 配对 → 连接 → 拉起 shell daemon。
 *
 * 交互刻意保持三格输入（配对地址 / 配对码 / daemon 端口），因为系统「使用配对码配对设备」
 * 对话框给的正是前三项；派生出的 token 由 App 生成并加密保存，PC 侧用 authToken="@local" 即可。
 *
 * 配对码留空则走「明文 TCP（legacy）」模式：Android 10 及以下没有无线调试框架的设备的自启通道，
 * 地址填 adbd 的 tcp 端点（本机自连填 127.0.0.1:5555），首次连接需要在手机上点「允许 USB 调试」。

 * 前置条件（UI 上直接告诉用户）：
 * 1. 开发者选项 → 无线调试 已打开，并且停留在「使用配对码配对设备」对话框（否则端口/配对码会变）；
 * 2. /data/local/tmp 已有 dsh-shell-daemon.jar（首次仍需 PC 推送一次，见 docs/shadow-auto/README.md）。
 */
class WirelessSelfStartActivity : AppCompatActivity() {

    private lateinit var endpointInput: EditText
    private lateinit var codeInput: EditText
    private lateinit var portInput: EditText
    private lateinit var statusView: TextView
    private lateinit var startButton: Button
    private var running = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildContent())
    }

    private fun buildContent(): LinearLayout {
        val padding = (20 * resources.displayMetrics.density).toInt()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding, padding, padding)
            setBackgroundColor(0xFFFFFFFF.toInt())
        }

        root.addView(TextView(this).apply {
            text = getString(R.string.wireless_title)
            textSize = 22f
            setTextColor(0xFF1A1A2E.toInt())
        })
        root.addView(TextView(this).apply {
            text = getString(R.string.wireless_hint)
            textSize = 12f
            setTextColor(0xFF666677.toInt())
            setPadding(0, padding / 2, 0, padding / 2)
        })

        endpointInput = EditText(this).apply {
            hint = getString(R.string.wireless_endpoint_hint)
            inputType = InputType.TYPE_CLASS_TEXT
            setSingleLine(true)
        }
        root.addView(endpointInput, layoutParams())

        codeInput = EditText(this).apply {
            hint = getString(R.string.wireless_code_hint)
            inputType = InputType.TYPE_CLASS_NUMBER
            setSingleLine(true)
        }
        root.addView(codeInput, layoutParams())

        portInput = EditText(this).apply {
            hint = getString(R.string.wireless_port_hint)
            inputType = InputType.TYPE_CLASS_NUMBER
            setSingleLine(true)
            setText(DaemonLaunchSpec.DEFAULT_DAEMON_PORT.toString())
        }
        root.addView(portInput, layoutParams())

        startButton = Button(this).apply {
            text = getString(R.string.wireless_start)
        }
        startButton.setOnClickListener { startSelfStart() }
        root.addView(startButton, layoutParams())

        statusView = TextView(this).apply {
            text = getString(R.string.wireless_idle)
            textSize = 13f
            setTextColor(0xFF333344.toInt())
            setPadding(0, padding / 2, 0, padding / 2)
        }
        root.addView(statusView, layoutParams())
        return root
    }

    private fun layoutParams(): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)

    private fun startSelfStart() {
        if (running) return

        val endpoint = PairingInput.parseEndpoint(endpointInput.text.toString())
        if (endpoint == null) {
            statusView.text = getString(R.string.wireless_bad_endpoint)
            return
        }
        val code = codeInput.text.toString().trim()
        val legacy = code.isEmpty()
        if (!legacy && !PairingInput.isPairingCode(code)) {
            statusView.text = getString(R.string.wireless_bad_code)
            return
        }
        val daemonPort = portInput.text.toString().trim().toIntOrNull()
        if (daemonPort == null || daemonPort !in PairingInput.MIN_PORT..PairingInput.MAX_PORT) {
            statusView.text = getString(R.string.wireless_bad_port)
            return
        }

        running = true
        statusView.text = getString(R.string.wireless_running)
        startButton.isEnabled = false
        // 记住 token：daemon 重启时沿用同一个 token，避免每次自启都换 key 让 PC 侧失效。
        // B-9：prefs 首建可能抛异常（EncryptedSharedPreferences/Keystore 首次创建），
        // 捕获后仍用随机 token 继续跑，不让点按钮直接崩。
        val store = try { DaemonTokenStore(this) } catch (t: Throwable) { null }
        val token = store?.readToken() ?: DaemonLaunchSpec.randomToken()

        Thread({
            // B-9（HANDOFF：自启 token 每次冷启动都变）：token 在发起自启**之前**就持久化，
            // daemon 已按该 token 启动；即便后续 probe 失败/进程被杀，冷启动仍读到同一个 token。
            // 在后台线程 commit（加密 prefs 首建可能耗时，避免主线程 ANR）。
            val persisted = runCatching { store?.save(token, daemonPort) }.getOrDefault(false) ?: false
            if (store != null && !persisted) {
                android.util.Log.w("WirelessSelfStart", "daemon token not persisted before launch")
            }
            val result = try {
                val identity = AdbIdentityStore(this).loadOrCreate()
                val transport = LibAdbTransport(applicationContext, identity)
                if (legacy) {
                    // 配对码留空 = 明文 TCP 模式：endpoint 是 adbd 的 tcp 地址（如 127.0.0.1:5555）
                    SelfStartFlow(transport).runLegacy(endpoint.host, endpoint.port, daemonPort, token)
                } else {
                    SelfStartFlow(transport).run(endpoint, code, daemonPort, token)
                }
            } catch (e: Throwable) {
                // Error 也要接住（NoClassDefFoundError 等）：后台线程未捕获异常会直接杀掉整个 App 进程
                SelfStartResult.Failed("transport", e.javaClass.simpleName + ": " + (e.message ?: ""))
            }
            runOnUiThread {
                running = false
                startButton.isEnabled = true
                if (isFinishing || isDestroyed) return@runOnUiThread
                when (result) {
                    is SelfStartResult.Ready -> {
                        // daemon 就绪后用真实端口再确认一次落盘（B-9：save 内带回读校验）。
                        runCatching { store?.save(result.token, result.daemonPort) }
                        // 把 token 显示出来：PC 侧要拿它连守护（正式链路走 gateway 上报，见 docs 限制一节）
                        statusView.text = getString(R.string.wireless_ready, result.daemonPort, result.token)
                    }
                    is SelfStartResult.Failed ->
                        statusView.text = getString(R.string.wireless_failed, result.stage, result.message)
                }
            }
        }, "dsh-wireless-self-start").start()
    }
}
