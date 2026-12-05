// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import com.dsh.mobilebridge.capabilities.actions.ListCollection
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Bounded list collection: pairing, dedupe, guard, stop conditions. */
class ListCollectionTest {
    private fun node(text: String, rid: String? = null, children: List<JSONObject> = emptyList()): JSONObject {
        val j = JSONObject()
        j.put("text", text)
        if (rid != null) j.put("resourceId", rid)
        if (children.isNotEmpty()) {
            val arr = JSONArray()
            children.forEach { arr.put(it) }
            j.put("children", arr)
        }
        return j
    }

    private fun item(sender: String, date: String, subject: String) = node(
        "row", children = listOf(
            node(sender, "com.sina.mail.free:id/tvMessageItemSender"),
            node(date, "com.sina.mail.free:id/tvMessageItemDate"),
            node(subject, "com.sina.mail.free:id/tvMessageItemSubject"),
        )
    )

    private fun tree(vararg items: JSONObject) = node("全部收件夹", children = items.toList())

    private fun config(
        maxScreens: Int = 8,
        stopDate: String? = null,
    ) = ListCollection.Config(
        fields = linkedMapOf(
            "sender" to "tvMessageItemSender",
            "date" to "tvMessageItemDate",
            "subject" to "tvMessageItemSubject",
        ),
        guardText = "全部收件夹",
        maxScreens = maxScreens,
        settleMs = 0L,
        stopDate = stopDate,
        nowMillis = 1796430000000L, // 2026-12-05
    )

    @Test
    fun `pairs resource id fields in traversal order`() = runBlocking {
        val t = tree(item("HR", "12月4日16:22", "面试邀请"), item("快手招聘", "12月3日13:39", "面试安排"))
        val r = ListCollection.collect({ t }, { false }, config(), {})
        assertTrue(r is ListCollection.Result.Ok)
        val ok = r as ListCollection.Result.Ok
        assertEquals(2, ok.items.size)
        assertEquals("HR", ok.items[0]["sender"])
        assertEquals("12月4日16:22", ok.items[0]["date"])
        assertEquals("面试安排", ok.items[1]["subject"])
        assertEquals(1, ok.screens)
        assertEquals("max-screens", ok.stoppedBy)
    }

    @Test
    fun `guard failure stops before swiping`() = runBlocking {
        var swipes = 0
        val r = ListCollection.collect({ node("桌面") }, { swipes++; true }, config(), {})
        assertTrue(r is ListCollection.Result.Fail)
        assertEquals("page_changed", (r as ListCollection.Result.Fail).code)
        assertEquals(0, swipes)
    }

    @Test
    fun `dedupes across screens and stops when a screen adds nothing`() = runBlocking {
        val screens = listOf(
            tree(item("A", "12月4日", "面试一")),
            tree(item("A", "12月4日", "面试一"), item("B", "12月3日", "面试二")),
            tree(item("B", "12月3日", "面试二")),
        )
        var index = 0
        var swipes = 0
        val r = ListCollection.collect(
            { screens[index.coerceAtMost(screens.lastIndex)] },
            { swipes++; index++; true },
            config(),
            {},
        )
        assertTrue(r is ListCollection.Result.Ok)
        val ok = r as ListCollection.Result.Ok
        assertEquals(2, ok.items.size)
        assertEquals(3, ok.screens)
        assertEquals(2, swipes)
        assertEquals("no-new-items", ok.stoppedBy)
    }

    @Test
    fun `stop date ends collection after the first older item`() = runBlocking {
        val screens = listOf(
            tree(item("A", "12月4日16:22", "面试一")),
            tree(item("B", "11月30日10:00", "面试二")),
        )
        var index = 0
        val r = ListCollection.collect(
            { screens[index.coerceAtMost(screens.lastIndex)] },
            { index++; true },
            config(stopDate = "2026-12-01"),
            {},
        )
        assertTrue(r is ListCollection.Result.Ok)
        val ok = r as ListCollection.Result.Ok
        assertEquals(2, ok.items.size)
        assertEquals("stopDate", ok.stoppedBy)
    }

    @Test
    fun `max screens bounds swipes`() = runBlocking {
        var swipes = 0
        val r = ListCollection.collect(
            { tree(item("A", "12月4日", "面试${swipes}")) },
            { swipes++; true },
            config(maxScreens = 3),
            {},
        )
        assertTrue(r is ListCollection.Result.Ok)
        assertEquals(2, swipes)
        assertEquals("max-screens", (r as ListCollection.Result.Ok).stoppedBy)
    }

    @Test
    fun `empty first screen fails instead of reporting success`() = runBlocking {
        val r = ListCollection.collect({ tree() }, { true }, config(), {})
        assertTrue(r is ListCollection.Result.Fail)
        assertEquals("no-items", (r as ListCollection.Result.Fail).code)
    }

    @Test
    fun `missing ui tree fails with a reason`() = runBlocking {
        val r = ListCollection.collect({ null }, { true }, config(), {})
        assertTrue(r is ListCollection.Result.Fail)
        assertEquals("ui-tree-unavailable", (r as ListCollection.Result.Fail).code)
    }
}
