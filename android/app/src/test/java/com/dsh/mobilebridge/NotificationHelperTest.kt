// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * show_notification payload 纯函数校验单测（不依赖 Android framework/通知权限）。
 * 覆盖成功、失败（必填缺失/超长）与异常（类型错误/number 解析）三类分支。
 */
class NotificationHelperTest {

    @Test
    fun `valid payload returns spec with normalized fields`() {
        val result = NotificationHelper.parse("提醒", "任务完成", 42, true)
        assertTrue(result is NotificationHelper.ParseResult.Ok)
        val spec = (result as NotificationHelper.ParseResult.Ok).spec
        assertEquals("提醒", spec.title)
        assertEquals("任务完成", spec.message)
        assertEquals(42, spec.id)
        assertTrue(spec.ongoing)
    }

    @Test
    fun `blank title or message returns Fail`() {
        assertTrue(
            NotificationHelper.parse("   ", "正文", null, null)
                is NotificationHelper.ParseResult.Fail
        )
        assertTrue(
            NotificationHelper.parse("标题", "", null, null)
                is NotificationHelper.ParseResult.Fail
        )
    }

    @Test
    fun `overlong fields return Fail with specific code`() {
        val longTitle = "字".repeat(NotificationHelper.MAX_TITLE + 1)
        val r1 = NotificationHelper.parse(longTitle, "正文", null, null)
        assertTrue(r1 is NotificationHelper.ParseResult.Fail)
        assertEquals("title_too_long", (r1 as NotificationHelper.ParseResult.Fail).code)

        val longMsg = "字".repeat(NotificationHelper.MAX_MESSAGE + 1)
        val r2 = NotificationHelper.parse("标题", longMsg, null, null)
        assertTrue(r2 is NotificationHelper.ParseResult.Fail)
        assertEquals("message_too_long", (r2 as NotificationHelper.ParseResult.Fail).code)
    }

    @Test
    fun `wrong types on id and ongoing fall back without throwing`() {
        val ok = NotificationHelper.parse("标题", "正文", "not-a-number", "yes")
        assertTrue(ok is NotificationHelper.ParseResult.Ok)
        val spec = (ok as NotificationHelper.ParseResult.Ok).spec
        assertEquals(NotificationHelper.DEFAULT_ID, spec.id)
        assertEquals(false, spec.ongoing)
    }

    @Test
    fun `wrong type on title or message returns Fail`() {
        assertTrue(
            NotificationHelper.parse(123, "正文", null, null)
                is NotificationHelper.ParseResult.Fail
        )
        assertTrue(
            NotificationHelper.parse("标题", true, null, null)
                is NotificationHelper.ParseResult.Fail
        )
    }

    @Test
    fun `numeric id string is honored`() {
        val ok = NotificationHelper.parse("标题", "正文", "77", false)
        assertTrue(ok is NotificationHelper.ParseResult.Ok)
        assertEquals(77, (ok as NotificationHelper.ParseResult.Ok).spec.id)
    }
}
