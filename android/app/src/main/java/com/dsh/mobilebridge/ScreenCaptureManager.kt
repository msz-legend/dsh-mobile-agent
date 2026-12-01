// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.annotation.TargetApi
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.util.DisplayMetrics
import android.util.Log
import android.view.WindowManager
import kotlinx.coroutines.CompletableDeferred
import java.io.ByteArrayOutputStream

/**
 * Path-D screenshot capture for API 29 devices, where
 * AccessibilityService.takeScreenshot (API 30+) is unavailable.
 *
 * Uses MediaProjection (API 21+) with a user-granted capture intent. The token
 * is held in memory for the lifetime of the process; an authorization dialog is
 * required once per process start. The resulting bitmap is compressed to JPEG/PNG
 * and returned as imageBase64, matching the wire contract of takeScreenshot so
 * the existing binary-frame (0x01) delivery path is unchanged.
 *
 * Security: MediaProjection data is never persisted to disk; no auto-authorization.
 */
object ScreenCaptureManager {
    private const val TAG = "ScreenCaptureManager"

    @Volatile
    private var projection: MediaProjection? = null
    @Volatile
    private var authorizing = false

    /** True when a MediaProjection token is available in this process. */
    fun isAuthorized(): Boolean = projection != null

    /** True while the authorization dialog is on screen (avoid duplicate prompts). */
    fun isAuthorizing(): Boolean = authorizing

    fun markAuthorizing(value: Boolean) {
        authorizing = value
    }

    /** Install the result of MediaProjectionManager.createScreenCaptureIntent(). */
    @Synchronized
    fun authorize(context: Context, resultCode: Int, data: Intent?) {
        if (resultCode != android.app.Activity.RESULT_OK || data == null) {
            authorizing = false
            Log.w(TAG, "MediaProjection authorization denied or missing data")
            return
        }
        // Newer ROMs require a running foreground service of type mediaProjection at
        // the moment getMediaProjection() is called. Start it first, then defer the
        // projection acquisition to let onStartCommand/startForeground complete.
        try {
            androidx.core.content.ContextCompat.startForegroundService(
                context.applicationContext, android.content.Intent(context, ConnectionService::class.java)
            )
        } catch (_: Exception) {}
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
            try {
                val mgr = context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                projection?.stop()
                projection = mgr.getMediaProjection(resultCode, data)
                Log.i(TAG, "MediaProjection authorized")
            } catch (e: Exception) {
                Log.w(TAG, "MediaProjection authorize failed: ${e.message}")
                projection = null
            } finally {
                authorizing = false
            }
        }, 400)
    }

    /** Drop the token (e.g. on user revoke). */
    @Synchronized
    fun revoke() {
        try { projection?.stop() } catch (_: Exception) {}
        projection = null
    }

    /**
     * Capture the current display once and return a compressed bitmap as base64.
     * Returns null when not authorized or capture fails; caller maps null to a
     * structured ActionResult.Fail (screenshot_unavailable / screenshot_failed).
     */
    @TargetApi(Build.VERSION_CODES.LOLLIPOP)
    suspend fun capture(context: Context, maxWidth: Int, format: String): CaptureResult? {
        val proj = projection ?: return null
        val p = proj
        val metrics = DisplayMetrics()
        val wm = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        @Suppress("DEPRECATION")
        wm.defaultDisplay.getMetrics(metrics)
        val width = metrics.widthPixels
        val height = metrics.heightPixels
        val density = metrics.densityDpi

        val reader = ImageReader.newInstance(width, height, android.graphics.PixelFormat.RGBA_8888, 2)
        val deferred = CompletableDeferred<CaptureResult?>()
        // Dedicated worker thread keeps acquire + pixel copy + bitmap scaling/compression
        // + Base64 entirely off the main thread; the caller only suspends on await().
        val worker = android.os.HandlerThread("dsh-capture")
        worker.start()
        val listenerHandler = android.os.Handler(worker.looper)
        reader.setOnImageAvailableListener({ r ->
            val image: Image? = r.acquireLatestImage()
            if (image == null) {
                deferred.complete(null)
                return@setOnImageAvailableListener
            }
            val result = try {
                val plane = image.planes[0]
                val buffer = plane.buffer
                val pixelStride = plane.pixelStride
                val rowStride = plane.rowStride
                // Use the image's ACTUAL dimensions, not metrics.widthPixels/heightPixels.
                // On some ROMs (e.g. HONOR EMUI) the VirtualDisplay/ImageReader reports a
                // different size and rowStride than WindowMetrics; building a bitmap with
                // the metrics size and copyPixelsFromBuffer() then overruns the native
                // buffer (SIGSEGV in Bitmap.copyPixelsFromBuffer). Row-by-row manual copy
                // with clamped bounds avoids the native memcpy entirely.
                val imgW = image.width
                val imgH = image.height
                val bitmap = Bitmap.createBitmap(imgW, imgH, Bitmap.Config.ARGB_8888)
                val row = IntArray(imgW)
                for (y in 0 until imgH) {
                    val rowBase = y * rowStride
                    for (x in 0 until imgW) {
                        val idx = rowBase + x * pixelStride
                        if (idx + 2 >= buffer.capacity()) break
                        val red = buffer.get(idx).toInt() and 0xFF
                        val green = buffer.get(idx + 1).toInt() and 0xFF
                        val blue = buffer.get(idx + 2).toInt() and 0xFF
                        val alpha = if (pixelStride >= 4) buffer.get(idx + 3).toInt() and 0xFF else 0xFF
                        row[x] = (alpha shl 24) or (red shl 16) or (green shl 8) or blue
                    }
                    bitmap.setPixels(row, 0, imgW, 0, y, imgW, 1)
                }
                val scaled = if (bitmap.width > maxWidth) {
                    val ratio = maxWidth.toFloat() / bitmap.width
                    Bitmap.createScaledBitmap(bitmap, maxWidth, (bitmap.height * ratio).toInt(), true)
                } else bitmap
                val compressFormat = if (format.uppercase() == "PNG") Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
                val stream = ByteArrayOutputStream()
                scaled.compress(compressFormat, 85, stream)
                CaptureResult(
                    base64 = android.util.Base64.encodeToString(stream.toByteArray(), android.util.Base64.NO_WRAP),
                    width = scaled.width,
                    height = scaled.height,
                    format = compressFormat.name
                )
            } catch (e: Exception) {
                Log.w(TAG, "capture decode failed: ${e.message}")
                null
            } finally {
                image.close()
            }
            deferred.complete(result)
        }, listenerHandler)

        var vd: VirtualDisplay? = null
        try {
            vd = p.createVirtualDisplay(
                "dsh-capture",
                width, height, density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                reader.surface, null, null
            )
            return deferred.await()
        } catch (e: Exception) {
            Log.w(TAG, "capture failed: ${e.message}")
            return null
        } finally {
            try { vd?.release() } catch (_: Exception) {}
            try { reader.close() } catch (_: Exception) {}
            try { worker.quitSafely() } catch (_: Exception) {}
        }
    }

    data class CaptureResult(val base64: String, val width: Int, val height: Int, val format: String)
}
