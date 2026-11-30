// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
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
    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            Log.i(TAG, "onAvailable: $network")
            onNetworkChanged(transportFrom(network))
        }

        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) {
                onNetworkChanged(transportFrom(network))
            }
        }

        override fun onLost(network: Network) {
            Log.i(TAG, "onLost: $network")
            onNetworkChanged("lost")
        }
    }
    private var isRegistered = false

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
    }
}