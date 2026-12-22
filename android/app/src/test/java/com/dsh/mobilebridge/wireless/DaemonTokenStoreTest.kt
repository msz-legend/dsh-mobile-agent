// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import android.content.SharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * B-9：daemon token 必须真实落盘——save() 返回值 = commit 结果 + 写后回读校验；
 * 冷启动（新 store 实例、同一 prefs）必须读到同一个 token，而不是回退随机值。
 */
class DaemonTokenStoreTest {

    /** 全接口内存 fake：不依赖 Robolectric，直接锁 SharedPreferences 语义。 */
    private class FakePrefs : SharedPreferences {
        val map = HashMap<String, Any?>()
        var commitResult = true

        override fun getAll(): Map<String, *> = map
        override fun getString(key: String?, defValue: String?): String? = map[key] as? String ?: defValue
        override fun getInt(key: String?, defValue: Int): Int = map[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = map[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = map[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = map[key] as? Boolean ?: defValue
        override fun getStringSet(key: String?, defValue: Set<String>?): Set<String>? =
            @Suppress("UNCHECKED_CAST") (map[key] as? Set<String>) ?: defValue

        override fun contains(key: String?): Boolean = map.containsKey(key)

        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {
            // 不需要监听器语义；满足接口。
        }

        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {
            // 不需要监听器语义；满足接口。
        }

        override fun edit(): SharedPreferences.Editor =
            object : SharedPreferences.Editor {
                private val pending = HashMap<String, Any?>()
                private val removed = HashSet<String>()

                private fun self(): SharedPreferences.Editor = this

                override fun putString(key: String?, value: String?): SharedPreferences.Editor {
                    pending[key!!] = value
                    return self()
                }

                override fun putStringSet(key: String?, values: Set<String>?): SharedPreferences.Editor {
                    pending[key!!] = values
                    return self()
                }

                override fun putInt(key: String?, value: Int): SharedPreferences.Editor {
                    pending[key!!] = value
                    return self()
                }

                override fun putLong(key: String?, value: Long): SharedPreferences.Editor {
                    pending[key!!] = value
                    return self()
                }

                override fun putFloat(key: String?, value: Float): SharedPreferences.Editor {
                    pending[key!!] = value
                    return self()
                }

                override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor {
                    pending[key!!] = value
                    return self()
                }

                override fun remove(key: String?): SharedPreferences.Editor {
                    removed.add(key!!)
                    return self()
                }

                override fun clear(): SharedPreferences.Editor {
                    map.keys.forEach { removed.add(it) }
                    return self()
                }

                private fun flush() {
                    removed.forEach { map.remove(it) }
                    pending.forEach { (k, v) -> if (v == null) map.remove(k) else map[k] = v }
                    removed.clear()
                    pending.clear()
                }

                override fun commit(): Boolean {
                    if (!commitResult) return false
                    flush()
                    return true
                }

                override fun apply() {
                    flush()
                }
            }
    }

    private val token = "a1b2c3d4e5f6".repeat(5) + "0123456789ab" // 64 位小写 hex，满足 32-128 校验
    private val port = DaemonLaunchSpec.DEFAULT_DAEMON_PORT

    @Test
    fun savePersistsAndColdRestartReadsSameToken() {
        val prefs = FakePrefs()
        assertTrue(DaemonTokenStore(prefs).save(token, port))
        // 冷启动语义：新实例、同一存储——必须读到刚保存的值，绝不回退随机 token。
        val restarted = DaemonTokenStore(prefs)
        assertEquals(token, restarted.readToken())
        assertEquals(port, restarted.readPort())
    }

    @Test
    fun readTokenIsNullWhenNothingSaved() {
        assertNull(DaemonTokenStore(FakePrefs()).readToken())
        assertEquals(DaemonLaunchSpec.DEFAULT_DAEMON_PORT, DaemonTokenStore(FakePrefs()).readPort())
    }

    @Test
    fun readTokenRejectsPersistedGarbage() {
        val prefs = FakePrefs()
        prefs.edit().putString(DaemonTokenStore.KEY_TOKEN, "NOT-HEX-VALUE").commit()
        assertNull(DaemonTokenStore(prefs).readToken())
    }

    @Test
    fun saveReportsFalseWhenCommitFails() {
        val prefs = FakePrefs()
        prefs.commitResult = false
        assertFalse(DaemonTokenStore(prefs).save(token, port))
    }

    @Test
    fun saveRejectsInvalidToken() {
        val prefs = FakePrefs()
        val thrown = runCatching { DaemonTokenStore(prefs).save("SHORT", port) }.exceptionOrNull()
        assertTrue("invalid token must be rejected", thrown is IllegalArgumentException)
    }

    @Test
    fun clearRemovesPersistedToken() {
        val prefs = FakePrefs()
        DaemonTokenStore(prefs).save(token, port)
        DaemonTokenStore(prefs).clear()
        assertNull(DaemonTokenStore(prefs).readToken())
        assertEquals(DaemonLaunchSpec.DEFAULT_DAEMON_PORT, DaemonTokenStore(prefs).readPort())
    }
}
