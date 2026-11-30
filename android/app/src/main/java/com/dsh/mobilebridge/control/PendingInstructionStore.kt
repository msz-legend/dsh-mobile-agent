// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.json.JSONObject

/**
 * Ring buffer storing recent instruction results for idempotent replay.
 * Capacity: 256 entries (as per docs/design/TECH-DESIGN.md §2.4).
 * Duplicate in-flight instructions get a `duplicate` result; duplicates after
 * completion replay the cached result verbatim.
 */
class PendingInstructionStore(private val capacity: Int = 256) {

    private class Entry(
        val id: String,
        var result: ResultFrame?,
        var rawData: JSONObject?,
        var inFlight: Boolean
    )

    private val buffer = arrayOfNulls<Entry>(capacity)
    private var writeIndex = 0
    private val lock = Any()

    fun alreadyHandled(id: String): Boolean = synchronized(lock) {
        buffer.any { it?.id == id }
    }

    fun markInFlight(id: String) = synchronized(lock) {
        // P3-10：已存在同 id 的条目时不得覆盖（否则重复指令的幂等缓存被冲掉）。
        if (buffer.any { it?.id == id }) return@synchronized
        buffer[writeIndex] = Entry(id, null, null, true)
        writeIndex = (writeIndex + 1) % capacity
    }

    fun store(id: String, result: ResultFrame, rawData: JSONObject? = null) = synchronized(lock) {
        val entry = buffer.firstOrNull { it?.id == id }
        if (entry != null) {
            entry.result = result
            entry.rawData = rawData
            entry.inFlight = false
        } else {
            buffer[writeIndex] = Entry(id, result, rawData, false)
            writeIndex = (writeIndex + 1) % capacity
        }
    }

    fun lastResult(id: String): ResultFrame? = synchronized(lock) {
        buffer.firstOrNull { it?.id == id }?.result
    }

    fun lastRawData(id: String): JSONObject? = synchronized(lock) {
        buffer.firstOrNull { it?.id == id }?.rawData
    }

    fun isInFlight(id: String): Boolean = synchronized(lock) {
        buffer.firstOrNull { it?.id == id }?.inFlight ?: false
    }

    fun clear() = synchronized(lock) {
        for (i in buffer.indices) buffer[i] = null
        writeIndex = 0
    }
}
