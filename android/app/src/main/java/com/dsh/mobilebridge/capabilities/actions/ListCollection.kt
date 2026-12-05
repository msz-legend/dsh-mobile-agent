// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities.actions

import org.json.JSONObject
import java.util.Calendar

/**
 * Bounded list collection from a serialized accessibility tree.
 *
 * Pure logic (no Android service types) so the traversal/termination contract is
 * unit-testable. The caller supplies tree reads and the swipe gesture.
 */
object ListCollection {
    data class Config(
        /** logical field name -> resourceId (or its suffix after the last '/') */
        val fields: Map<String, String>,
        val guardText: String,
        val maxScreens: Int,
        val settleMs: Long,
        val stopDate: String? = null,
        val nowMillis: Long = System.currentTimeMillis(),
    )

    sealed class Result {
        data class Ok(
            val items: List<Map<String, String>>,
            val screens: Int,
            val stoppedBy: String,
        ) : Result()

        data class Fail(val code: String, val message: String) : Result()
    }

    suspend fun collect(
        readTree: () -> JSONObject?,
        swipe: suspend () -> Boolean,
        config: Config,
        pause: suspend () -> Unit,
    ): Result {
        if (config.maxScreens !in 1..30) {
            return Result.Fail("invalid_payload", "maxScreens must be 1..30")
        }
        if (config.stopDate != null && !config.fields.containsKey("date")) {
            return Result.Fail("invalid_payload", "stopDate requires a 'date' field")
        }
        val stop = if (config.stopDate == null) null else {
            dateCode(config.stopDate, config.nowMillis)
                ?: return Result.Fail("invalid_stop_date", "stopDate must be yyyy-MM-dd or M月D日")
        }
        val byRid = config.fields.entries.associate { it.value.substringAfterLast('/') to it.key }
        val fieldOrder = config.fields.keys.toList()
        val seen = HashSet<String>()
        val items = ArrayList<Map<String, String>>()
        var screens = 0
        var stoppedBy = "max-screens"

        while (screens < config.maxScreens) {
            val tree = readTree() ?: return Result.Fail("ui-tree-unavailable", "UI tree unavailable")
            if (!hasText(tree, config.guardText)) {
                return Result.Fail("page_changed", "Guard text '${config.guardText}' missing; page changed")
            }
            val fresh = extract(tree, byRid, fieldOrder).filter { keyOf(it, fieldOrder) !in seen }
            if (fresh.isEmpty()) {
                if (screens == 0) return Result.Fail("no-items", "No list items matched configured fields")
                stoppedBy = "no-new-items"
                screens += 1
                break
            }
            fresh.forEach { item ->
                seen.add(keyOf(item, fieldOrder))
                items.add(item)
            }
            screens += 1
            if (stop != null) {
                val lastDate = items.lastOrNull()?.get("date")?.let { dateCode(it, config.nowMillis) }
                if (lastDate != null && lastDate < stop) {
                    stoppedBy = "stopDate"
                    break
                }
            }
            if (screens >= config.maxScreens) break
            if (!swipe()) return Result.Fail("gesture_failed", "Failed to scroll list")
            pause()
        }
        return Result.Ok(items, screens, stoppedBy)
    }

    private fun keyOf(item: Map<String, String>, fields: List<String>): String =
        fields.joinToString("\u0001") { item[it] ?: "" }

    private fun hasText(node: JSONObject, needle: String): Boolean {
        if (node.optString("text", "").contains(needle) || node.optString("description", "").contains(needle)) {
            return true
        }
        val children = node.optJSONArray("children") ?: return false
        for (i in 0 until children.length()) {
            val child = children.optJSONObject(i) ?: continue
            if (hasText(child, needle)) return true
        }
        return false
    }

    private fun extract(
        tree: JSONObject,
        byRid: Map<String, String>,
        fields: List<String>,
    ): List<Map<String, String>> {
        val values = LinkedHashMap<String, MutableList<String>>()
        collectFields(tree, byRid, values)
        val count = fields.minOfOrNull { values[it]?.size ?: 0 } ?: 0
        return (0 until count).map { i -> fields.associateWith { key -> values.getValue(key)[i] } }
    }

    private fun collectFields(
        node: JSONObject,
        byRid: Map<String, String>,
        values: MutableMap<String, MutableList<String>>,
    ) {
        val rid = node.optString("resourceId", "").substringAfterLast('/')
        val key = byRid[rid]
        if (key != null) {
            val text = node.optString("text", "").ifBlank { node.optString("description", "") }
            if (text.isNotBlank()) values.getOrPut(key) { ArrayList() }.add(text)
        }
        val children = node.optJSONArray("children") ?: return
        for (i in 0 until children.length()) {
            val child = children.optJSONObject(i) ?: continue
            collectFields(child, byRid, values)
        }
    }

    private fun dateCode(text: String, nowMillis: Long): Int? {
        Regex("(\\d{4})-(\\d{1,2})-(\\d{1,2})").find(text)?.let { m ->
            return code(m.groupValues[1].toInt(), m.groupValues[2].toInt(), m.groupValues[3].toInt())
        }
        Regex("(\\d{1,2})月(\\d{1,2})日").find(text)?.let { m ->
            val cal = Calendar.getInstance()
            cal.timeInMillis = nowMillis
            val month = m.groupValues[1].toInt()
            var year = cal.get(Calendar.YEAR)
            if (month > cal.get(Calendar.MONTH) + 1) year -= 1
            return code(year, month, m.groupValues[2].toInt())
        }
        if (text.startsWith("今天") || text.startsWith("昨天")) {
            val cal = Calendar.getInstance()
            cal.timeInMillis = nowMillis
            if (text.startsWith("昨天")) cal.add(Calendar.DAY_OF_MONTH, -1)
            return code(cal.get(Calendar.YEAR), cal.get(Calendar.MONTH) + 1, cal.get(Calendar.DAY_OF_MONTH))
        }
        return null
    }

    private fun code(year: Int, month: Int, day: Int): Int? =
        if (month in 1..12 && day in 1..31) year * 10000 + month * 100 + day else null
}
