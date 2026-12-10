// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 手势数学（AC3.1）：把一次 swipe 离散成固定时长的帧序列。
 *
 * 纯对象、无 framework 依赖，所以帧数、插值、时间戳都能在 JVM 单测里逐点断言，
 * 不需要 Thread.sleep 之类的时序断言（见 GestureMathTest）。
 */
object GestureMath {
    /** 目标帧时长：约 60fps（16ms 一帧）。 */
    const val FRAME_MILLIS = 16

    /** 帧数上限，避免长滑动把注入队列灌满。 */
    const val MAX_STEPS = 60

    /** 最短帧数：完成一次可识别的滑动至少 2 段。 */
    const val MIN_STEPS = 2

    /**
     * durationMs <= 0 视为瞬移，只发 1 段；
     * 否则按 60fps 折算并夹在 [MIN_STEPS, MAX_STEPS]。
     */
    fun steps(durationMs: Int): Int {
        if (durationMs <= 0) return 1
        return maxOf(MIN_STEPS, minOf(MAX_STEPS, durationMs / FRAME_MILLIS + 1))
    }

    /** 线性插值：index 取 0..total；total=0 这种退化情形直接落到终点。 */
    fun lerp(
        from: Float,
        to: Float,
        index: Int,
        total: Int,
    ): Float {
        if (total <= 0) return to
        return from + (to - from) * (index.toFloat() / total.toFloat())
    }

    /**
     * 生成 total+1 个点（含起点与终点），total = [steps]。
     * eventTimeMillis 是相对 downTime 的偏移，终点精确等于 durationMs。
     */
    fun points(
        x1: Float,
        y1: Float,
        x2: Float,
        y2: Float,
        durationMs: Int,
    ): List<GesturePoint> {
        val total = steps(durationMs)
        // 负时长在上层已被拒；这里再兜一层，保证时间戳不往回走。
        val totalMillis = maxOf(0, durationMs).toLong()
        val result = ArrayList<GesturePoint>(total + 1)
        for (index in 0..total) {
            result.add(
                GesturePoint(
                    index = index,
                    x = lerp(x1, x2, index, total),
                    y = lerp(y1, y2, index, total),
                    eventTimeMillis = totalMillis * index / total,
                ),
            )
        }
        return result
    }
}

/**
 * 手势轨迹上的一个采样点。
 *
 * @param index 序号，0 是起点、total 是终点。
 * @param eventTimeMillis 相对 downTime 的毫秒偏移（不含 downTime 本身）。
 */
data class GesturePoint(
    val index: Int,
    val x: Float,
    val y: Float,
    val eventTimeMillis: Long,
)

/**
 * 输入注入（AC3.1 / AC3.3）：tap / swipe / pressKey 的手势合成与错误翻译。
 *
 * 所有 framework 交互都经 [InputBackend]；本文件不含 android.* 依赖，
 * 因此单测可以用 fake backend 逐帧断言注入序列（见 InputInjectorTest）。
 *
 * @param clock 毫秒时间源；必须是 **uptimeMillis**（SystemClock.uptimeMillis），不能用墙钟。
 *              真机踩坑：用 System.currentTimeMillis()（epoch）注入时，InputDispatcher 会把
 *              epoch 值记成该注入设备的「上次按下时间」，之后所有正常 uptime 事件都因
 *              `Down time went backwards` 被拒，且该状态会持续到重启。
 *              单测注入固定值，断言时间相关行为时不依赖真实时钟。
 */
class InputInjector(
    private val backend: InputBackend,
    private val clock: () -> Long = { System.currentTimeMillis() }, // 真机必须注入 uptimeMillis；默认值仅供单测
) {
    /** tap：零时长手势，down 与 up 共用同一个时间戳（downTime == eventTime）。 */
    fun tap(
        displayId: Int,
        x: Float,
        y: Float,
    ): JsonValue {
        val now = clock()
        if (!backend.injectMotion(displayId, ACTION_DOWN, x, y, now, now)) {
            throw injectFailed("down")
        }
        if (!backend.injectMotion(displayId, ACTION_UP, x, y, now, now)) {
            throw injectFailed("up")
        }
        return jsonObj(
            "ok" to jsonBool(true),
            "displayId" to jsonInt(displayId),
        )
    }

    /**
     * swipe：起点发 DOWN，中间按 [GestureMath.points] 均匀发 MOVE，
     * 最后一帧 UP 精确落在终点（eventTime = downTime + durationMs）。
     */
    fun swipe(
        displayId: Int,
        x1: Float,
        y1: Float,
        x2: Float,
        y2: Float,
        durationMs: Int,
    ): JsonValue {
        if (durationMs < 0 || durationMs > MAX_SWIPE_MILLIS) {
            throw RpcException(RpcErrors.INVALID_PARAMS, "invalid_params", "durationMs out of range")
        }

        val trace = GestureMath.points(x1, y1, x2, y2, durationMs)
        val downTime = clock()

        // 起点 DOWN（index 0 的 eventTime 一定是 0）。
        val start = trace.first()
        if (!backend.injectMotion(displayId, ACTION_DOWN, start.x, start.y, downTime, downTime + start.eventTimeMillis)) {
            throw injectFailed("down")
        }

        // 中间帧 MOVE：总帧数 total，去掉首尾后正好是 total-1 帧；
        // durationMs=0 时 total=1，这段为空，只发 DOWN + UP。
        for (point in trace.subList(1, trace.size - 1)) {
            if (!backend.injectMotion(displayId, ACTION_MOVE, point.x, point.y, downTime, downTime + point.eventTimeMillis)) {
                throw injectFailed("move")
            }
        }

        // 最后一帧 UP 落在终点，eventTime 与 durationMs 精确对齐。
        val end = trace.last()
        if (!backend.injectMotion(displayId, ACTION_UP, end.x, end.y, downTime, downTime + end.eventTimeMillis)) {
            throw injectFailed("up")
        }

        return jsonObj(
            "ok" to jsonBool(true),
            "steps" to jsonInt(GestureMath.steps(durationMs)),
            "displayId" to jsonInt(displayId),
        )
    }

    /** pressKey：按键名已在 KeyCodes 里解析成 keyCode；注入失败统一翻成 DISPLAY_ERROR。 */
    fun pressKey(
        displayId: Int,
        keyCode: Int,
        metaState: Int = 0,
    ): JsonValue {
        if (!backend.injectKey(displayId, keyCode, metaState)) {
            throw injectFailed("key")
        }
        return jsonObj(
            "ok" to jsonBool(true),
            "keyCode" to jsonInt(keyCode),
        )
    }

    /**
     * 注入失败的错误信封。message 固定为 "inject failed at down/up"（与客户端约定一致），
     * 真正卡在哪一步放在 data.stage 里便于排障。
     */
    private fun injectFailed(stage: String): RpcException =
        RpcException(
            RpcErrors.DISPLAY_ERROR,
            "display_error",
            "inject failed at down/up",
            jsonObj("stage" to jsonStr(stage)),
        )

    companion object {
        /** swipe 时长上限（毫秒），超过视为非法参数。 */
        const val MAX_SWIPE_MILLIS = 2000

        // 与 android.view.MotionEvent 的动作常量数值一致；
        // 纯逻辑文件不 import android.*，由 AndroidInputBackend 原样透传给 MotionEvent.obtain。
        const val ACTION_DOWN = 0
        const val ACTION_UP = 1
        const val ACTION_MOVE = 2
    }
}
