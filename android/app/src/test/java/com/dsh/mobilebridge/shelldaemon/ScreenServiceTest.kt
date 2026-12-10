// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/**
 * ScreenService 纯逻辑单测：用 fake 后端覆盖截屏成功/失败与 ui_tree 容错，
 * 不触碰任何 android.* framework（AndroidCaptureBackend 不在此实例化）。
 */
class ScreenServiceTest {
    private class FakeCapture(
        private val block: () -> ByteArray,
    ) : CaptureBackend {
        override fun capturePng(displayId: Int): ByteArray = block()
    }

    private class FakeUiTree(
        private val json: String,
    ) : UiTreeBackend {
        override fun dumpJson(displayId: Int): String = json
    }

    private fun service(
        png: ByteArray = fakePng(),
        treeJson: String = "[]",
    ): ScreenService = ScreenService(FakeCapture { png }, FakeUiTree(treeJson))

    // ---- 正常截图：宽高来自 PNG 头，base64 可解回原字节，bytes 精确 ----
    @Test
    fun `screenshot returns png metadata and decodable base64`() {
        val png = fakePng(width = 1, height = 1)
        val result = obj(service(png).screenshot(displayId = 3))

        assertEquals(true, result.bool("ok"))
        assertEquals("png", result.string("format"))
        assertEquals(1, result.int("width"))
        assertEquals(1, result.int("height"))
        assertEquals(png.size, result.int("bytes"))

        val decoded = Base64.getDecoder().decode(result.string("dataBase64"))
        assertArrayEquals(png, decoded)
    }

    // ---- capture 抛异常 -> DISPLAY_ERROR("capture failed: ...") ----
    @Test
    fun `screenshot wraps capture exception as display_error`() {
        val broken =
            ScreenService(
                FakeCapture { throw IllegalStateException("boom") },
                FakeUiTree("[]"),
            )
        val error = expectThrows<RpcException> { broken.screenshot(displayId = 0) }

        assertEquals(RpcErrors.DISPLAY_ERROR, error.code)
        assertEquals("display_error", error.name)
        assertTrue(error.message!!.startsWith("capture failed: boom"))
    }

    // ---- 非 PNG 字节 -> malformed png ----
    @Test
    fun `screenshot rejects non png bytes`() {
        val error = expectThrows<RpcException> { service(ByteArray(24)).screenshot(displayId = 0) }

        assertEquals(RpcErrors.DISPLAY_ERROR, error.code)
        assertEquals("display_error", error.name)
        assertEquals("capture returned malformed png", error.message)
    }

    // ---- 超过 4MB -> screenshot too large（校验在 base64 之前） ----
    @Test
    fun `screenshot rejects frames above four megabytes`() {
        val big = ByteArray(4 * 1024 * 1024 + 1)
        val error = expectThrows<RpcException> { service(big).screenshot(displayId = 0) }

        assertEquals(RpcErrors.DISPLAY_ERROR, error.code)
        assertEquals("display_error", error.name)
        assertEquals("screenshot too large", error.message)
    }

    // ---- ui_tree "[]" -> ok, count=0 ----
    @Test
    fun `ui tree parses empty array`() {
        val result = obj(service(treeJson = "[]").uiTree(displayId = 0))

        assertEquals(true, result.bool("ok"))
        assertEquals(0, result.int("count"))
        assertEquals(0, (result["nodes"] as JsonValue.Arr).size)
    }

    // ---- ui_tree 非法 JSON -> 不抛，ok + 空数组 ----
    @Test
    fun `ui tree tolerates malformed json`() {
        val result = obj(service(treeJson = "{not json").uiTree(displayId = 0))

        assertEquals(true, result.bool("ok"))
        assertEquals(0, result.int("count"))
        assertEquals(0, (result["nodes"] as JsonValue.Arr).size)
    }

    // ---- ui_tree 非数组 JSON -> 同样回空数组 ----
    @Test
    fun `ui tree tolerates non array json`() {
        val result = obj(service(treeJson = """{"a":1}""").uiTree(displayId = 0))

        assertEquals(true, result.bool("ok"))
        assertEquals(0, result.int("count"))
    }

    // ---- ui_tree 单节点数组 -> count=1 ----
    @Test
    fun `ui tree counts nodes`() {
        val result = obj(service(treeJson = """[{"a":1}]""").uiTree(displayId = 0))

        assertEquals(true, result.bool("ok"))
        assertEquals(1, result.int("count"))
        assertEquals(1, (result["nodes"] as JsonValue.Arr).size)
    }

    // ---- 工具方法 ----

    private fun obj(value: JsonValue): JsonValue.Obj = value as JsonValue.Obj

    /** 构造 1x1（或指定宽高）的最小 PNG 字节流：签名 + IHDR 宽高，尾部填充 dummy 数据。 */
    private fun fakePng(
        width: Int = 1,
        height: Int = 1,
    ): ByteArray {
        val bytes = ByteArray(28)
        bytes[0] = 0x89.toByte()
        bytes[1] = 0x50.toByte()
        bytes[2] = 0x4E.toByte()
        bytes[3] = 0x47.toByte()
        // 8..11 是 "IHDR"，16..19 宽、20..23 高（与 PngSize 的偏移约定一致）。
        bytes[8] = 'I'.code.toByte()
        bytes[9] = 'H'.code.toByte()
        bytes[10] = 'D'.code.toByte()
        bytes[11] = 'R'.code.toByte()
        writeInt(bytes, 16, width)
        writeInt(bytes, 20, height)
        for (index in 24 until bytes.size) bytes[index] = 0x7F
        return bytes
    }

    private fun writeInt(
        bytes: ByteArray,
        offset: Int,
        value: Int,
    ) {
        bytes[offset] = (value shr 24).toByte()
        bytes[offset + 1] = (value shr 16).toByte()
        bytes[offset + 2] = (value shr 8).toByte()
        bytes[offset + 3] = value.toByte()
    }

    private inline fun <reified T : Throwable> expectThrows(block: () -> Unit): T {
        try {
            block()
        } catch (error: Throwable) {
            if (error is T) return error
            throw error
        }
        throw AssertionError("expected " + T::class.java.simpleName + " but nothing was thrown")
    }
}
