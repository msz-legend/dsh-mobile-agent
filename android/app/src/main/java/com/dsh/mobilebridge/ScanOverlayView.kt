// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.util.AttributeSet
import android.view.View
import android.view.animation.LinearInterpolator

/**
 * 扫码取景框：四周压暗、白色四角、绿色扫描线。
 * 用自定义 View 代替 zxing 默认 ViewFinder，保证视觉统一。
 */
class ScanOverlayView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : View(context, attrs) {

    private val density = resources.displayMetrics.density

    private val scrimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0xB3000000.toInt()
        style = Paint.Style.FILL
    }
    private val framePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0x33FFFFFF
        style = Paint.Style.STROKE
        strokeWidth = 1f * density
    }
    private val cornerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        style = Paint.Style.STROKE
        strokeWidth = 5f * density
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#34D399")
        style = Paint.Style.STROKE
        strokeWidth = 2.5f * density
        strokeCap = Paint.Cap.ROUND
    }

    private var progress = 0f
    private var animator: ValueAnimator? = null

    fun start() {
        if (animator?.isRunning == true) return
        animator = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = 1800L
            repeatCount = ValueAnimator.INFINITE
            interpolator = LinearInterpolator()
            addUpdateListener {
                progress = it.animatedValue as Float
                invalidate()
            }
            start()
        }
    }

    fun stop() {
        animator?.cancel()
        animator = null
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        start()
    }

    override fun onDetachedFromWindow() {
        stop()
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (width == 0 || height == 0) return

        val w = width.toFloat()
        val h = height.toFloat()
        val size = minOf(w, h) * 0.68f
        val left = (w - size) / 2f
        val top = (h - size) / 2f - 36f * density
        val right = left + size
        val bottom = top + size

        // 四周压暗，中间保留相机预览
        canvas.drawRect(0f, 0f, w, top, scrimPaint)
        canvas.drawRect(0f, bottom, w, h, scrimPaint)
        canvas.drawRect(0f, top, left, bottom, scrimPaint)
        canvas.drawRect(right, top, w, bottom, scrimPaint)

        // 细边框 + 四角
        canvas.drawRect(left, top, right, bottom, framePaint)
        val len = size * 0.10f
        canvas.drawLine(left, top + len, left, top, cornerPaint)
        canvas.drawLine(left, top, left + len, top, cornerPaint)
        canvas.drawLine(right - len, top, right, top, cornerPaint)
        canvas.drawLine(right, top, right, top + len, cornerPaint)
        canvas.drawLine(left, bottom - len, left, bottom, cornerPaint)
        canvas.drawLine(left, bottom, left + len, bottom, cornerPaint)
        canvas.drawLine(right - len, bottom, right, bottom, cornerPaint)
        canvas.drawLine(right, bottom - len, right, bottom, cornerPaint)

        // 上下往返的扫描线
        val y = top + size * progress
        canvas.drawLine(left + 12f * density, y, right - 12f * density, y, linePaint)
    }
}
