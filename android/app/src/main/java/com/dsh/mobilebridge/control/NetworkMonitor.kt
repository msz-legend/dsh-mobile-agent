// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import android.util.Log

/**
 * 默认网络变化监听（流量场景稳定性）。
 *
 * Wi-Fi ↔ 4G/5G 切换时 IP 变化、TCP 四元组失效，长连接必然断开。原生做法是等
 * 20s 心跳 ×2 超时（约 40s+）才重连；本监听在默认网络就绪/变化时立即通知上层
 * 强制重连，把恢复时间从 40s 级降到秒级。
 *
 * 触发策略：
 * - onAvailable / onCapabilitiesChanged(VALIDATED) → 记录 transport 签名，只有
 *   transport 真正变化（wifi ↔ cellular ↔ ethernet）才回调，避免同一网络的抖动风暴。
 * - onLost → 立即回调一次（让上层进入重连态）。
 */
class NetworkMonitor(
    private val context: Context,
    private val onNetworkChanged: (transport: String) -> Unit
) {
    private val cm: ConnectivityManager? =
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    // Debounce transport changes on the main looper: onAvailable / onCapabilitiesChanged
    // for the same network collapse into one callback (250ms quiet window).
    private val handler = Handler(Looper.getMainLooper())
    @Volatile private var pendingTransport: String? = null
    @Volatile private var lastNotifiedTransport: String? = null
    private val debounceRunnable = Runnable {
        val transport = pendingTransport
        pendingTransport = null
        if (transport != null && transport != lastNotifiedTransport) {
            lastNotifiedTransport = transport
            Log.i(TAG, "transport changed -> $transport")
            onNetworkChanged(transport)
        }
    }

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            Log.i(TAG, "onAvailable: $network")
            scheduleTransport(transportFrom(network))
        }

        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) {
                scheduleTransport(transportFrom(network))
            }
        }

        override fun onLost(network: Network) {
            Log.i(TAG, "onLost: $network")
            handler.removeCallbacks(debounceRunnable)
            pendingTransport = null
            lastNotifiedTransport = LOST
            onNetworkChanged(LOST)
        }
    }

    private fun scheduleTransport(transport: String) {
        pendingTransport = transport
        handler.removeCallbacks(debounceRunnable)
        handler.postDelayed(debounceRunnable, DEBOUNCE_MS)
    }

    private var isRegistered = false

    /** 当前默认网络的 transport（启动时先取一次，避免首次回调前顶栏显示「未知网络」）。 */
    fun currentTransport(): String {
        val manager = cm ?: return "other"
        val active = try {
            manager.activeNetwork
        } catch (_: Exception) {
            null
        } ?: return LOST
        return transportFrom(active)
    }

    fun start() {
        val manager = cm ?: return
        if (isRegistered) return
        try {
            manager.registerDefaultNetworkCallback(callback)
            isRegistered = true
            Log.i(TAG, "NetworkMonitor started")
        } catch (e: Exception) {
            Log.w(TAG, "registerDefaultNetworkCallback failed: ${e.message}")
        }
    }

    fun stop() {
        handler.removeCallbacks(debounceRunnable)
        pendingTransport = null
        lastNotifiedTransport = null
        try {
            cm?.unregisterNetworkCallback(callback)
        } catch (_: Exception) {
        }
        isRegistered = false
    }

    private fun transportFrom(network: Network): String {
        val caps = cm?.getNetworkCapabilities(network) ?: return "other"
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) == true -> "ethernet"
            else -> "other"
        }
    }

    companion object {
        private const val TAG = "NetworkMonitor"
        private const val DEBOUNCE_MS = 250L
        private const val LOST = "lost"
    }
}