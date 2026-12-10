// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.debug

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.dsh.mobilebridge.SecurePrefsProvider
import com.dsh.mobilebridge.wireless.AdbIdentityStore
import com.dsh.mobilebridge.wireless.DaemonLaunchSpec
import com.dsh.mobilebridge.wireless.DaemonTokenStore
import com.dsh.mobilebridge.wireless.LibAdbTransport
import com.dsh.mobilebridge.wireless.PairingInput
import com.dsh.mobilebridge.wireless.SelfStartFlow
import com.dsh.mobilebridge.wireless.SelfStartResult

/**
 * 仅 debug 构建：让配对流程能在「配对对话框保持前台」时于后台执行。
 *
 * 背景：ColorOS 上系统配对对话框一旦失焦，配对端口立即停止监听（实测 LISTEN → 无监听），
 * 而 App 自启页必须切到前台才能点按钮，两者互斥。此接收器用于把配对放到后台，
 * 保持对话框在前台完成 SPAKE2，从而单独验证 App 侧 TLS 代码是否正确。
 *
 * 用法：
 *   adb shell am broadcast -n com.dsh.mobilebridge/.debug.DebugSelfStartReceiver \
 *     -a com.dsh.mobilebridge.DEBUG_SELF_START --es endpoint 192.168.0.111:36577 --es code 969221 --ei port 43110
 *
 * 注：进程生命周期关键——goAsync() 的 BroadcastReceiver 在 onReceive 返回后只有约 10s 的宽限期，
 * 后台线程若超过这个窗口还在跑（配对+拉起+探活可能 20-40s），进程会被系统置为 cached 并冻结，
 * 线程停在任意一条 Binder/socket 系统调用上（实测 dsh-debug-self- 线程 State=S、CPU 仅 200ms）。
 * 因此这里用前台服务更靠谱；但作为调试脚手架，先用 goAsync 并记录每步耗时，验证代码可用性。
 */
class DebugSelfStartReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val endpointRaw = intent.getStringExtra("endpoint").orEmpty()
        val code = intent.getStringExtra("code").orEmpty()
        val daemonPort = intent.getIntExtra("port", DaemonLaunchSpec.DEFAULT_DAEMON_PORT)
        val endpoint = PairingInput.parseEndpoint(endpointRaw)
        if (endpoint == null) {
            Log.e(TAG, "bad endpoint: " + endpointRaw)
            return
        }
        val app = context.applicationContext
        val pending = goAsync()
        Thread({
            val t0 = System.currentTimeMillis()
            fun mark(step: String) = Log.i(TAG, "step=" + step + " +" + (System.currentTimeMillis() - t0) + "ms")
            val result = try {
                mark("prefs-warm-start")
                try { SecurePrefsProvider.appPrefs(app) } catch (e: Throwable) { Log.w(TAG, "prefs warm failed", e) }
                mark("prefs-warm-done")

                val identity = AdbIdentityStore(app).loadOrCreate()
                mark("identity-done")
                val transport = LibAdbTransport(app, identity)
                val stored = DaemonTokenStore(app).readToken()
                Log.i(TAG, "tokenSource=" + (if (stored != null) "stored" else "fresh"))
                val token = stored ?: DaemonLaunchSpec.randomToken()
                mark("before-run")
                // probe 窗口收紧：goAsync 宽限期 ~10s，进程随后被 cached/freezer 冻结（实测），
                // 必须在冻结前完成「拉起→探活→落盘」全链路。
                val r = SelfStartFlow(transport, probeAttempts = 8, probeIntervalMs = 300)
                    .run(endpoint, code, daemonPort, token)
                mark("after-run")
                var toSave: SelfStartResult.Ready? = r as? SelfStartResult.Ready
                if (toSave == null && r is SelfStartResult.Failed && r.stage == "probe") {
                    // probe 全败但 daemon 可能其实已起（setsid 存活）；冻结前最后补一次探活
                    val last = transport.probeDaemon(daemonPort, token)
                    Log.i(TAG, "last-chance probe=" + last)
                    if (last) toSave = SelfStartResult.Ready(daemonPort, token)
                }
                if (toSave != null) {
                    DaemonTokenStore(app).save(toSave.token, toSave.daemonPort)
                    Log.i(TAG, "tokenSaved=" + toSave.token)
                    mark("token-saved")
                }
                toSave ?: r
            } catch (e: Throwable) {
                mark("exception")
                SelfStartResult.Failed("transport", e.javaClass.simpleName + ": " + (e.message ?: ""))
            }
            when (result) {
                is SelfStartResult.Ready -> Log.i(TAG, "READY port=" + result.daemonPort + " token=" + result.token)
                is SelfStartResult.Failed -> Log.e(TAG, "FAILED stage=" + result.stage + " msg=" + result.message)
            }
            runCatching { pending.finish() }
        }, "dsh-debug-self-start").start()
    }

    private companion object {
        const val TAG = "DebugSelfStart"
    }
}
