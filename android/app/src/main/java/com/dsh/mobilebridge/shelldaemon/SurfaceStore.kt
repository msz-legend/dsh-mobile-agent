// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.media.Image
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import java.io.ByteArrayOutputStream

/**
 * 一块虚拟屏的输出帧源：ImageReader + 常驻取帧线程。
 *
 * 为什么必须有常驻取帧：虚拟屏的 producer（SurfaceFlinger）在 consumer 不取帧时会因
 * 缓冲区耗尽而阻塞，被投屏的 App 会跟着卡住渲染。所以取帧线程每来一帧就「拷走字节并立刻
 * close」，既不阻塞 producer，也不在没人截屏时做 PNG 编码（编码只在 capturePng 里发生）。
 *
 * 代价：每帧一次 RGBA 内存拷贝（720x1600 约 4.6MB），静态界面没有新帧，拷贝次数为 0。
 */
class DisplayFrameSource(
    val width: Int,
    val height: Int,
) {
    val reader: ImageReader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, MAX_BUFFERS)

    private val thread = HandlerThread("dsh-frame-" + hashCode())
    private val lock = Any()

    /** 最近一帧的像素（RGBA_8888，含 rowStride 填充）与其步长；null 表示还没出过帧。 */
    private var latest: Frame? = null
    private var closed = false

    init {
        thread.start()
        reader.setOnImageAvailableListener({ source ->
            val image = source.acquireLatestImage() ?: return@setOnImageAvailableListener
            try {
                store(image)
            } catch (error: Exception) {
                Log.w(TAG, "frame copy failed: " + (error.message ?: error.javaClass.simpleName))
            } finally {
                image.close()
            }
        }, Handler(thread.looper))
    }

    /** 截一帧并编码 PNG；[timeoutMs] 内没有新帧则抛 IllegalStateException。 */
    fun capturePng(timeoutMs: Long = DEFAULT_CAPTURE_TIMEOUT_MS): ByteArray {
        val deadline = System.currentTimeMillis() + timeoutMs
        var frame: Frame? = snapshot()
        while (frame == null && System.currentTimeMillis() < deadline) {
            Thread.sleep(FRAME_POLL_MS)
            frame = snapshot()
        }
        val current = frame ?: throw IllegalStateException("no frame within " + timeoutMs + "ms")
        return encodePng(current)
    }

    fun close() {
        synchronized(lock) {
            if (closed) return
            closed = true
            latest = null
        }
        try {
            reader.close()
        } catch (ignored: Exception) {
        }
        thread.quitSafely()
    }

    private fun store(image: Image) {
        val plane = image.planes[0]
        val buffer = plane.buffer
        val bytes = ByteArray(buffer.remaining())
        buffer.get(bytes)
        val frame = Frame(image.width, image.height, bytes, plane.rowStride, plane.pixelStride)
        synchronized(lock) {
            if (!closed) latest = frame
        }
    }

    private fun snapshot(): Frame? = synchronized(lock) { if (closed) null else latest }

    private fun encodePng(frame: Frame): ByteArray {
        val rowPadding = frame.rowStride - frame.pixelStride * frame.width
        val paddedWidth = frame.width + rowPadding / frame.pixelStride
        val padded = Bitmap.createBitmap(paddedWidth, frame.height, Bitmap.Config.ARGB_8888)
        padded.copyPixelsFromBuffer(java.nio.ByteBuffer.wrap(frame.bytes))
        val cropped =
            if (paddedWidth == frame.width) {
                padded
            } else {
                Bitmap.createBitmap(padded, 0, 0, frame.width, frame.height)
            }
        return try {
            val output = ByteArrayOutputStream()
            cropped.compress(Bitmap.CompressFormat.PNG, 100, output)
            output.toByteArray()
        } finally {
            if (cropped !== padded) cropped.recycle()
            padded.recycle()
        }
    }

    private class Frame(
        val width: Int,
        val height: Int,
        val bytes: ByteArray,
        val rowStride: Int,
        val pixelStride: Int,
    )

    companion object {
        private const val TAG = "DisplayFrameSource"
        private const val MAX_BUFFERS = 3
        private const val DEFAULT_CAPTURE_TIMEOUT_MS = 800L
        private const val FRAME_POLL_MS = 8L
    }
}

/**
 * displayId → [DisplayFrameSource] 的登记表。
 *
 * 只做登记与生命周期管理：创建（未绑定 id）→ bind（拿到系统分配的 displayId 后）→ remove（释放）。
 */
class SurfaceStore {
    private val lock = Any()
    private val sources = LinkedHashMap<Int, DisplayFrameSource>()
    private val pending = mutableListOf<DisplayFrameSource>()

    /** 建帧源；返回后即可拿 [DisplayFrameSource.reader].surface 去 createVirtualDisplay。 */
    fun createSource(width: Int, height: Int): DisplayFrameSource {
        val source = DisplayFrameSource(width, height)
        synchronized(lock) { pending.add(source) }
        return source
    }

    fun bind(displayId: Int, source: DisplayFrameSource) {
        synchronized(lock) {
            pending.remove(source)
            sources[displayId]?.close()
            sources[displayId] = source
        }
    }

    /** 创建失败时回收尚未绑定的帧源。 */
    fun discard(source: DisplayFrameSource) {
        synchronized(lock) { pending.remove(source) }
        source.close()
    }

    fun source(displayId: Int): DisplayFrameSource? = synchronized(lock) { sources[displayId] }

    fun remove(displayId: Int) {
        val source = synchronized(lock) { sources.remove(displayId) }
        source?.close()
    }

    fun closeAll() {
        val (bound, unbound) = synchronized(lock) {
            val bound = sources.values.toList()
            val unbound = pending.toList()
            sources.clear()
            pending.clear()
            bound to unbound
        }
        bound.forEach { it.close() }
        unbound.forEach { it.close() }
    }
}
