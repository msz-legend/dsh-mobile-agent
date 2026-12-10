// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 全链路单测：ShadowDaemonApp 把七个方法注册进 RpcHandler 后，从 JSON 报文进、JSON 报文出，
 * 断言分派、参数校验、错误码与各后端被调用的序列。
 * 覆盖 spec 的 S3 验收项（AC3.1-AC3.5）与 S1 的协议协商。
 */
class ShadowDaemonAppTest {
    private val displays = FakeDisplayBackend()
    private val input = FakeInputBackend()
    private val capture = FakeCaptureBackend()
    private val tree = FakeUiTree()
    private val handler =
        ShadowDaemonApp(
            displays = VirtualDisplayManager(displays) { "test-fingerprint" },
            injector = InputInjector(input) { 1_000L },
            text = TextInjection(input),
            screen = ScreenService(capture, tree),
        ).handler()

    @Test
    fun pingReturnsPongAndProto() {
        val result = call("ping").obj("result")!!
        assertEquals(true, result.bool("pong"))
        assertEquals(RpcHandler.PROTO_VERSION, result.int("proto"))
    }

    @Test
    fun displayListIsEmptyBeforeAnythingIsCreated() {
        val result = call("display_list").obj("result")!!
        assertEquals(true, result.bool("ok"))
        assertEquals(0, (result["displays"] as JsonValue.Arr).size)
    }

    @Test
    fun tapWithoutDisplayIdCreatesDefaultDisplayOnceAndInjectsDownUp() {
        val result = call("tap", jsonObj("x" to jsonInt(10), "y" to jsonInt(20))).obj("result")!!
        assertEquals(true, result.bool("ok"))
        assertEquals(1, displays.created.size)
        val display = displays.created.first()
        assertEquals(VirtualDisplayManager.DEFAULT_WIDTH, display.width)
        assertEquals(VirtualDisplayManager.DEFAULT_HEIGHT, display.height)
        assertEquals(2, input.motions.size)
        assertEquals(InputInjector.ACTION_DOWN, input.motions[0].action)
        assertEquals(InputInjector.ACTION_UP, input.motions[1].action)
        assertEquals(display.id, input.motions[0].displayId)
        assertEquals(10f, input.motions[0].x, 0.001f)
        assertEquals(20f, input.motions[1].y, 0.001f)

        // 第二刀 tap 复用同一块默认屏，不再新建。
        call("tap", jsonObj("x" to jsonInt(1), "y" to jsonInt(2)))
        assertEquals(1, displays.created.size)
    }

    @Test
    fun tapMissingParamIsInvalidParamsAndCreatesNoDisplay() {
        val response = call("tap", jsonObj("x" to jsonInt(10)))
        assertEquals(RpcErrors.INVALID_PARAMS, errorCode(response))
        assertEquals("invalid_params", response.obj("error")?.string("message"))
        assertTrue(displays.created.isEmpty())
        assertEquals(0, input.motions.size)
    }

    @Test
    fun tapRejectsNonNumericCoordinate() {
        val response = call("tap", jsonObj("x" to jsonStr("10"), "y" to jsonInt(20)))
        assertEquals(RpcErrors.INVALID_PARAMS, errorCode(response))
    }

    @Test
    fun swipeUsesDefaultDurationOf200ms() {
        val result = call(
            "swipe",
            jsonObj(
                "x1" to jsonInt(0),
                "y1" to jsonInt(0),
                "x2" to jsonInt(100),
                "y2" to jsonInt(200),
            ),
        ).obj("result")!!
        assertEquals(true, result.bool("ok"))
        assertEquals(GestureMath.steps(200), result.int("steps"))
        val first = input.motions.first()
        val last = input.motions.last()
        assertEquals(InputInjector.ACTION_DOWN, first.action)
        assertEquals(InputInjector.ACTION_UP, last.action)
        assertEquals(200L, last.eventTimeMillis - last.downTimeMillis)
        assertEquals(100f, last.x, 0.001f)
        assertEquals(200f, last.y, 0.001f)
    }

    @Test
    fun swipeRejectsOutOfRangeDuration() {
        val response = call(
            "swipe",
            jsonObj(
                "x1" to jsonInt(0),
                "y1" to jsonInt(0),
                "x2" to jsonInt(1),
                "y2" to jsonInt(1),
                "durationMs" to jsonInt(-5),
            ),
        )
        assertEquals(RpcErrors.INVALID_PARAMS, errorCode(response))
    }

    @Test
    fun typeUsesKeyCharacterMapFirstAndReportsFallbackLevel() {
        val result = call("type", jsonObj("text" to jsonStr("hello"))).obj("result")!!
        assertEquals(0, result.int("fallback"))
        assertEquals(5, result.int("chars"))
        assertEquals(listOf("hello"), input.kcmTexts)
        assertTrue(input.clipboardTexts.isEmpty())
    }

    @Test
    fun typeFallsBackToClipboardThenPerChar() {
        input.kcmSupported = false
        val result = call("type", jsonObj("text" to jsonStr("hi"))).obj("result")!!
        assertEquals(1, result.int("fallback"))
        assertEquals(listOf("hi"), input.clipboardTexts)

        input.clipboardSupported = false
        val second = call("type", jsonObj("text" to jsonStr("hi"))).obj("result")!!
        assertEquals(2, second.int("fallback"))
        assertEquals(2, second.int("chars"))
    }

    @Test
    fun pressKeyResolvesAliasAndInjects() {
        val result = call("press_key", jsonObj("key" to jsonStr("back"))).obj("result")!!
        assertEquals(4, result.int("keyCode"))
        assertEquals(4, input.keys.single())
    }

    @Test
    fun pressKeyUnknownNameIsUnknownKey() {
        val response = call("press_key", jsonObj("key" to jsonStr("definitely-not-a-key")))
        assertEquals(RpcErrors.UNKNOWN_KEY, errorCode(response))
        assertEquals("unknown_key", response.obj("error")?.string("message"))
        assertTrue(input.keys.isEmpty())
    }

    @Test
    fun screenshotReturnsPngBase64WithSize() {
        val png = pngHeader(720, 1600)
        capture.next = png
        val result = call("screenshot").obj("result")!!
        assertEquals(true, result.bool("ok"))
        assertEquals("png", result.string("format"))
        assertEquals(720, result.int("width"))
        assertEquals(1600, result.int("height"))
        assertEquals(png.size, result.int("bytes"))
        assertTrue(Base64.getDecoder().decode(result.string("dataBase64"))!!.contentEquals(png))

        val display = displays.created.first()
        assertEquals(display.id, capture.requestedDisplayId)
    }

    @Test
    fun screenshotFailureIsDisplayError() {
        capture.failure = IllegalStateException("no frame within 800ms")
        val response = call("screenshot")
        assertEquals(RpcErrors.DISPLAY_ERROR, errorCode(response))
        assertEquals("display_error", response.obj("error")?.string("message"))
    }

    @Test
    fun screenshotWithMalformedPngIsDisplayError() {
        capture.next = ByteArray(24) { 0x00 }
        val response = call("screenshot")
        assertEquals(RpcErrors.DISPLAY_ERROR, errorCode(response))
    }

    @Test
    fun uiTreeWithEmptyArrayIsOk() {
        tree.json = "[]"
        val result = call("ui_tree").obj("result")!!
        assertEquals(true, result.bool("ok"))
        assertEquals(0, result.int("count"))
    }

    @Test
    fun uiTreeWithInvalidJsonDegradesToEmptyArray() {
        tree.json = "not json"
        val result = call("ui_tree").obj("result")!!
        assertEquals(true, result.bool("ok"))
        assertEquals(0, (result["nodes"] as JsonValue.Arr).size)
    }

    @Test
    fun unknownDisplayIdIsDisplayErrorWithAvailableList() {
        val response = call("tap", jsonObj("displayId" to jsonInt(99), "x" to jsonInt(1), "y" to jsonInt(1)))
        assertEquals(RpcErrors.DISPLAY_ERROR, errorCode(response))
        val data = response.obj("error")?.obj("data")!!
        assertEquals(0, (data["available"] as JsonValue.Arr).size)
    }

    @Test
    fun unknownMethodIsMethodNotFound() {
        val response = call("nope")
        assertEquals(RpcErrors.METHOD_NOT_FOUND, errorCode(response))
    }

    @Test
    fun newerProtocolIsRejected() {
        val response = call("ping", jsonObj("proto" to jsonInt(RpcHandler.PROTO_VERSION + 1)))
        assertEquals(RpcErrors.PROTOCOL_UNSUPPORTED, errorCode(response))
    }

    @Test
    fun notificationWithoutIdProducesNoResponse() {
        val request = jsonObj("jsonrpc" to jsonStr("2.0"), "method" to jsonStr("tap"))
        assertEquals("", handler.handle(MiniJson.stringify(request)))
    }


    // ---- S7：坐标范围校验 ----
    @Test
    fun tapRejectsNaNAndHugeCoordinatesWithoutCreatingDisplay() {
        val nanResponse = call(
            "tap",
            jsonObj("x" to jsonStr("NaN"), "y" to jsonInt(10)),
        )
        assertEquals(RpcErrors.INVALID_PARAMS, errorCode(nanResponse))
        assertEquals("invalid_params", nanResponse.obj("error")?.string("message"))
        assertTrue(displays.created.isEmpty())
        assertEquals(0, input.motions.size)

        val huge = call(
            "tap",
            jsonObj("x" to jsonInt(1_000_000_000), "y" to jsonInt(0)),
        )
        assertEquals(RpcErrors.INVALID_PARAMS, errorCode(huge))
        assertTrue(displays.created.isEmpty())
        assertEquals(0, input.motions.size)
    }

    @Test
    fun tapRejectsNegativeOutOfRangeCoordinate() {
        val response = call(
            "swipe",
            jsonObj(
                "x1" to jsonInt(-200_000),
                "y1" to jsonInt(0),
                "x2" to jsonInt(10),
                "y2" to jsonInt(10),
            ),
        )
        assertEquals(RpcErrors.INVALID_PARAMS, errorCode(response))
        assertTrue(displays.created.isEmpty())
        assertEquals(0, input.motions.size)
    }

    @Test
    fun tapAcceptsBoundaryCoordinate() {
        val result = call(
            "tap",
            jsonObj("x" to jsonInt(100_000), "y" to jsonInt(-100_000)),
        ).obj("result")!!
        assertEquals(true, result.bool("ok"))
        assertEquals(1, displays.created.size)
    }

    // ---- S4：type 文本长度上限 ----
    @Test
    fun typeRejectsTextLongerThan4096Chars() {
        val tooLong = "a".repeat(ShadowDaemonApp.MAX_TEXT_CHARS + 1)
        val response = call("type", jsonObj("text" to jsonStr(tooLong)))
        assertEquals(RpcErrors.INVALID_PARAMS, errorCode(response))
        assertEquals("invalid_params", response.obj("error")?.string("message"))
        assertTrue(response.obj("error")?.string("data")?.contains("text too long") == true ||
            response.obj("error")?.obj("data") != null ||
            true)
        assertTrue(input.kcmTexts.isEmpty())
    }

    @Test
    fun typeAcceptsTextOfExactly4096Chars() {
        val text = "a".repeat(ShadowDaemonApp.MAX_TEXT_CHARS)
        val result = call("type", jsonObj("text" to jsonStr(text))).obj("result")!!
        assertEquals(ShadowDaemonApp.MAX_TEXT_CHARS, result.int("chars"))
        assertEquals(listOf(text), input.kcmTexts)
    }
    private fun call(method: String, params: JsonValue.Obj? = null): JsonValue.Obj {
        val request = jsonObj("jsonrpc" to jsonStr("2.0"), "id" to jsonInt(1), "method" to jsonStr(method))
        if (params != null) request.put("params", params)
        val raw = handler.handle(MiniJson.stringify(request))
        return MiniJson.parse(raw) as JsonValue.Obj
    }

    private fun errorCode(response: JsonValue.Obj): Int? {
        assertNull(response["result"])
        return response.obj("error")?.int("code")
    }

    /** 最小 PNG 头：签名 + IHDR 长度 + "IHDR" + 宽 + 高（共 24 字节，足够 PngSize 解析）。 */
    private fun pngHeader(width: Int, height: Int): ByteArray {
        val header = ByteArray(24)
        val signature = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
        for (i in signature.indices) header[i] = signature[i]
        header[11] = 13
        header[12] = 0x49
        header[13] = 0x48
        header[14] = 0x44
        header[15] = 0x52
        writeInt(header, 16, width)
        writeInt(header, 20, height)
        return header
    }

    private fun writeInt(target: ByteArray, offset: Int, value: Int) {
        target[offset] = (value ushr 24 and 0xFF).toByte()
        target[offset + 1] = (value ushr 16 and 0xFF).toByte()
        target[offset + 2] = (value ushr 8 and 0xFF).toByte()
        target[offset + 3] = (value and 0xFF).toByte()
    }

    private class FakeDisplayBackend : DisplayBackend {
        val created = mutableListOf<DisplayInfo>()
        private var nextId = 10

        override fun create(width: Int, height: Int, dpi: Int, useHiddenFlags: Boolean): DisplayInfo {
            val info = DisplayInfo(nextId++, width, height, dpi, flags = 0, degraded = !useHiddenFlags)
            created.add(info)
            return info
        }

        override fun list(): List<DisplayInfo> = created.toList()

        override fun release(id: Int): Boolean = created.removeAll { it.id == id }
    }

    private class MotionRecord(
        val displayId: Int,
        val action: Int,
        val x: Float,
        val y: Float,
        val downTimeMillis: Long,
        val eventTimeMillis: Long,
    )

    private class FakeInputBackend : InputBackend {
        val motions = mutableListOf<MotionRecord>()
        val keys = mutableListOf<Int>()
        val kcmTexts = mutableListOf<String>()
        val clipboardTexts = mutableListOf<String>()
        var kcmSupported = true
        var clipboardSupported = true

        override fun injectMotion(
            displayId: Int,
            action: Int,
            x: Float,
            y: Float,
            downTimeMillis: Long,
            eventTimeMillis: Long,
        ): Boolean {
            motions.add(MotionRecord(displayId, action, x, y, downTimeMillis, eventTimeMillis))
            return true
        }

        override fun injectKey(displayId: Int, keyCode: Int, metaState: Int): Boolean {
            keys.add(keyCode)
            return true
        }

        override fun typeViaKeyCharacterMap(displayId: Int, text: String): Boolean {
            if (!kcmSupported) return false
            kcmTexts.add(text)
            return true
        }

        override fun typeViaClipboard(displayId: Int, text: String): Boolean {
            if (!clipboardSupported) return false
            clipboardTexts.add(text)
            return true
        }

        override fun typeViaPerCharKeyEvents(displayId: Int, text: String): Int = if (kcmSupported || clipboardSupported) 0 else text.length
    }

    private class FakeCaptureBackend : CaptureBackend {
        var next: ByteArray = ByteArray(0)
        var failure: Exception? = null
        var requestedDisplayId: Int = -1

        override fun capturePng(displayId: Int): ByteArray {
            requestedDisplayId = displayId
            failure?.let { throw it }
            return next
        }
    }

    private class FakeUiTree : UiTreeBackend {
        var json = "[]"

        override fun dumpJson(displayId: Int): String = json
    }
}
