// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.util.Log

/**
 * 手机状态事件发送端（PRD M1-F2）：电量与网络连通性。
 *
 * 只在连接控制器生命周期内注册监听，避免后台常驻；事件通过 WebSocketManager
 * 走 ReliableSender（先落 Outbox，收到 ACK 才算送达）。
 * 相同状态不重复发送（去抖）。
 */
class StateEventSender(private val context: Context) {

    companion object {
        private const val TAG = "StateEventSender"
    }

    private var receiver: BroadcastReceiver? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var send: ((EventFrame) -> Unit)? = null
    private var lastBattery: Map<String, Any?>? = null
    private var lastConnectivity: Map<String, Any?>? = null

    fun start(sender: (EventFrame) -> Unit) {
        send = sender
        registerBattery()
        registerConnectivity()
    }

    fun stop() {
        send = null
        receiver?.let { r ->
            try {
                context.unregisterReceiver(r)
            } catch (e: Exception) {
                Log.d(TAG, "battery receiver already gone: ${e.message}")
            }
        }
        receiver = null
        networkCallback?.let { cb ->
            try {
                connectivity().unregisterNetworkCallback(cb)
            } catch (e: Exception) {
                Log.d(TAG, "network callback already gone: ${e.message}")
            }
        }
        networkCallback = null
        lastBattery = null
        lastConnectivity = null
    }

    private fun connectivity(): ConnectivityManager =
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

    private fun registerBattery() {
        // sticky broadcast 先给当前值，之后的变更走 receiver。
        val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        if (intent != null) emitBattery(intent)
        val r = object : BroadcastReceiver() {
            override fun onReceive(ctx: Context?, i: Intent?) {
                if (i != null) emitBattery(i)
            }
        }
        receiver = r
        context.registerReceiver(r, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
    }

    private fun emitBattery(intent: Intent) {
        val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
        if (level < 0 || scale <= 0) return
        val percent = (level * 100 / scale)
        val plugged = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0
        val status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL
        val payload = mapOf<String, Any?>("level" to percent, "plugged" to plugged, "charging" to charging)
        if (payload == lastBattery) return
        lastBattery = payload
        send?.invoke(EventFrame("battery_state", payload))
    }

    private fun registerConnectivity() {
        val cm = connectivity()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                emitConnectivity(true, describe(cm.getNetworkCapabilities(network)))
            }

            override fun onLost(network: Network) {
                emitConnectivity(false, "none")
            }

            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                emitConnectivity(true, describe(caps))
            }
        }
        networkCallback = cb
        try {
            cm.registerDefaultNetworkCallback(cb)
        } catch (e: Exception) {
            Log.w(TAG, "registerDefaultNetworkCallback failed: ${e.message}")
        }
    }

    private fun describe(caps: NetworkCapabilities?): String = when {
        caps == null -> "unknown"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
        else -> "other"
    }

    private fun emitConnectivity(connected: Boolean, type: String) {
        val payload = mapOf<String, Any?>("connected" to connected, "type" to type)
        if (payload == lastConnectivity) return
        lastConnectivity = payload
        send?.invoke(EventFrame("connectivity_state", payload))
    }
}
