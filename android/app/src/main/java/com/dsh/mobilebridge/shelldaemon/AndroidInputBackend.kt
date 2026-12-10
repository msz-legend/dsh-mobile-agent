// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.hardware.input.InputManager
import android.os.SystemClock
import android.util.Log
import android.view.InputDevice
import android.view.InputEvent
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import java.lang.reflect.Method

/**
 * 真机输入后端（AC3.1 / AC3.2 / AC3.3）：把 [InputBackend] 的调用翻译成
 * InputManager.injectInputEvent + MotionEvent/KeyEvent。
 *
 * 本文件含 framework 依赖，只在真机/守护进程路径上加载，单测不实例化它
 * （单测用 fake InputBackend 验证 InputInjector 的帧序列）。
 *
 * 降级点（真机上出问题会退到哪里）：
 * 1. InputManager#injectInputEvent 是 @hide API，只能反射拿；拿不到就让所有注入返回 false，
 *    由 InputInjector 统一翻译成 DISPLAY_ERROR，守护进程不崩。
 * 2. MotionEvent/KeyEvent#setDisplayId 同样是 @hide（编译期 android.jar 里没有该方法），
 *    因此也走反射；反射失败只影响多屏定向（事件仍按默认屏注入），不影响画面/按键本身。
 * 3. KeyCharacterMap 无映射时返回 false/0，由 TextInjection 依次降级到剪贴板与逐字符注入。
 * 4. 剪贴板 + Ctrl+V 是 best-effort：注入成功只代表按键送达，无法确认目标输入框真的粘贴成功。
 */
class AndroidInputBackend(
    private val context: Context,
) : InputBackend {
    private val inputManager: InputManager? =
        context.getSystemService(Context.INPUT_SERVICE) as? InputManager

    /** InputManager.injectInputEvent(InputEvent, int)；反射失败为 null，注入一律返回 false。 */
    private val injectMethod: Method? = resolveInjectMethod()

    /** 只告警一次，避免每次注入都刷 logcat。 */
    private var warnedNoDisplayId = false

    /** MotionEvent#setDisplayId(int)（hidden API）。 */
    private val motionDisplayIdMethod: Method? = resolveDisplayIdMethod(MotionEvent::class.java)

    /** KeyEvent#setDisplayId(int)（hidden API，仅部分版本可用）。 */
    private val keyDisplayIdMethod: Method? = resolveDisplayIdMethod(KeyEvent::class.java)

    override fun injectMotion(
        displayId: Int,
        action: Int,
        x: Float,
        y: Float,
        downTimeMillis: Long,
        eventTimeMillis: Long,
    ): Boolean {
        // source 必须是 SOURCE_TOUCHSCREEN：默认 obtain 的 source 是 SOURCE_UNKNOWN，
        // InputDispatcher 不会把它当成触摸派发给窗口（真机实测：返回 true 但界面毫无反应）。
        // pressure：按下 1.0、抬起 0.0，与 `adb shell input` 的构造保持一致。
        val pressure = if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) 0f else 1f
        // 12 参的公开重载（含 pressure/size/precision），source 用 setSource 单独补。
        val event =
            MotionEvent.obtain(
                downTimeMillis,
                eventTimeMillis,
                action,
                x,
                y,
                pressure,
                1f,
                0,
                1f,
                1f,
                0,
                0,
            )
        event.source = InputDevice.SOURCE_TOUCHSCREEN
        applyDisplayId(event, motionDisplayIdMethod, displayId)
        // inject() 的 finally 会 recycle 这个 MotionEvent，避免 obtain 池泄漏。
        return inject(event)
    }

    override fun injectKey(
        displayId: Int,
        keyCode: Int,
        metaState: Int,
    ): Boolean = injectKeyPair(displayId, keyCode, metaState)

    /**
     * 整串文本走 KeyCharacterMap：所有字符都能映射才真正注入（避免打出半截文本），
     * 任何一个字符无映射直接返回 false，交给 TextInjection 降级。
     */
    override fun typeViaKeyCharacterMap(
        displayId: Int,
        text: String,
    ): Boolean {
        if (text.isEmpty()) return false
        val map = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD)
        val events = ArrayList<KeyEvent>()
        for (char in text) {
            val mapped = eventsFor(map, char) ?: return false
            if (mapped.isEmpty()) return false
            events.addAll(mapped)
        }
        for (event in events) {
            applyDisplayId(event, keyDisplayIdMethod, displayId)
            if (!inject(event)) return false
        }
        return true
    }

    /**
     * 剪贴板 + Ctrl+V。注入前先把文本写进系统剪贴板；粘贴本身是异步的，
     * 这里只能确认按键送达，真实是否粘贴成功无法同步确认（best-effort）。
     */
    override fun typeViaClipboard(
        displayId: Int,
        text: String,
    ): Boolean {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
        return try {
            clipboard.setPrimaryClip(ClipData.newPlainText(CLIPBOARD_LABEL, text))
            injectKeyPair(displayId, KeyEvent.KEYCODE_V, KeyEvent.META_CTRL_ON)
        } catch (error: Exception) {
            // app_process 下剪贴板可能被权限拒绝；交给逐字符降级。
            false
        }
    }

    /**
     * 逐字符注入：优先用 KeyCharacterMap 的映射（能带上 shift 等 meta），
     * 映射不出来时对可见 ASCII 直接构造 keyevent。返回实际成功注入的字符数。
     */
    override fun typeViaPerCharKeyEvents(
        displayId: Int,
        text: String,
    ): Int {
        if (text.isEmpty()) return 0
        val map = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD)
        var injected = 0
        for (char in text) {
            val mapped = eventsFor(map, char)
            if (mapped != null && mapped.isNotEmpty()) {
                var ok = true
                for (event in mapped) {
                    applyDisplayId(event, keyDisplayIdMethod, displayId)
                    if (!inject(event)) {
                        ok = false
                        break
                    }
                }
                if (ok) injected += 1
                continue
            }
            val fallback = asciiKeyEvent(char) ?: continue
            if (injectKeyPair(displayId, fallback.first, fallback.second)) injected += 1
        }
        return injected
    }

    /** 同一次按键的 DOWN + UP；任一段失败都算失败。 */
    private fun injectKeyPair(
        displayId: Int,
        keyCode: Int,
        metaState: Int,
    ): Boolean {
        val downTime = SystemClock.uptimeMillis()
        val down = KeyEvent(downTime, downTime, KeyEvent.ACTION_DOWN, keyCode, 0, metaState)
        val up = KeyEvent(downTime, downTime, KeyEvent.ACTION_UP, keyCode, 0, metaState)
        applyDisplayId(down, keyDisplayIdMethod, displayId)
        applyDisplayId(up, keyDisplayIdMethod, displayId)
        if (!inject(down)) return false
        return inject(up)
    }

    /** 反射调用 injectInputEvent；任何异常都当失败（不把 Reflection 异常抛给 RPC 层）。 */
    private fun inject(event: InputEvent): Boolean {
        val method = injectMethod ?: return false
        val manager = inputManager ?: return false
        return try {
            val result = method.invoke(manager, event, INJECT_MODE_WAIT_FOR_FINISH)
            val ok = result as? Boolean ?: false
            if (!ok) Log.w(TAG, "injectInputEvent returned false for " + event.javaClass.simpleName)
            ok
        } catch (error: Exception) {
            Log.w(TAG, "injectInputEvent failed: " + (error.cause ?: error))
            false
        } finally {
            if (event is MotionEvent) event.recycle()
        }
    }

    /** 反射设 displayId；方法不存在或失败时静默忽略（定向能力降级，不影响注入）。 */
    private fun applyDisplayId(
        event: Any,
        method: Method?,
        displayId: Int,
    ) {
        if (method == null) {
            if (!warnedNoDisplayId) {
                warnedNoDisplayId = true
                Log.w(TAG, "setDisplayId unavailable; events go to the default display")
            }
            return
        }
        try {
            method.invoke(event, displayId)
        } catch (error: Exception) {
            // 某些 ROM 的 hidden 方法签名不匹配；保持默认屏即可。
            if (!warnedNoDisplayId) {
                warnedNoDisplayId = true
                Log.w(TAG, "setDisplayId failed: " + (error.cause ?: error))
            }
        }
    }

    private fun eventsFor(
        map: KeyCharacterMap,
        char: Char,
    ): Array<KeyEvent>? =
        try {
            map.getEvents(charArrayOf(char))
        } catch (error: Exception) {
            null
        }

    /** 可见 ASCII 的兜底映射：(keyCode, metaState)；不支持返回 null。 */
    private fun asciiKeyEvent(char: Char): Pair<Int, Int>? =
        when {
            char in 'a'..'z' -> KeyEvent.KEYCODE_A + (char - 'a') to 0
            char in 'A'..'Z' -> KeyEvent.KEYCODE_A + (char - 'A') to KeyEvent.META_SHIFT_ON
            char in '0'..'9' -> KeyEvent.KEYCODE_0 + (char - '0') to 0
            char == ' ' -> KeyEvent.KEYCODE_SPACE to 0
            char == '\n' -> KeyEvent.KEYCODE_ENTER to 0
            char == '\t' -> KeyEvent.KEYCODE_TAB to 0
            else -> null
        }

    private fun resolveInjectMethod(): Method? {
        val parameterTypes = arrayOf<Class<*>>(InputEvent::class.java, Int::class.javaPrimitiveType ?: Int::class.java)
        try {
            return InputManager::class.java.getMethod("injectInputEvent", *parameterTypes)
        } catch (ignored: Exception) {
            // hidden 方法在部分 ROM 上只能从 declaredMethods 里找。
        }
        return try {
            InputManager::class.java.declaredMethods
                .firstOrNull { method ->
                    method.name == "injectInputEvent" &&
                        method.parameterTypes.size == parameterTypes.size &&
                        method.parameterTypes[0] == parameterTypes[0] &&
                        method.parameterTypes[1] == parameterTypes[1]
                }?.apply { isAccessible = true }
        } catch (ignored: Exception) {
            null
        }
    }

    private fun resolveDisplayIdMethod(clazz: Class<*>): Method? =
        try {
            clazz
                .getMethod("setDisplayId", Int::class.javaPrimitiveType ?: Int::class.java)
                .apply { isAccessible = true }
        } catch (ignored: Exception) {
            null
        }

    init {
        // 真机排障用：一眼看出这台 ROM 上哪些隐藏通道可用（logcat -s AndroidInputBackend）。
        Log.i(
            TAG,
            "inject=" + (injectMethod != null) +
                " motionDisplayId=" + (motionDisplayIdMethod != null) +
                " keyDisplayId=" + (keyDisplayIdMethod != null),
        )
    }

    companion object {
        private const val TAG = "AndroidInputBackend"

        /**
         * InputManager.INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH 的数值（hidden 常量，硬编码）。
         *
         * 真机实测：MODE_ASYNC(0) 下 injectInputEvent 返回 true 但事件不落地（Android 10 上触摸事件走
         * ASYNC 时会被 InputDispatcher 丢弃），`adb shell input` 用的正是 WAIT_FOR_FINISH(1)，故对齐。
         */
        const val INJECT_MODE_WAIT_FOR_FINISH = 1

        /** 剪贴板标签：便于真机排查时认出是守护进程写的内容。 */
        const val CLIPBOARD_LABEL = "shadow-auto"
    }
}
