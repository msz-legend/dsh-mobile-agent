// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import android.content.Context
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.util.Log
import java.lang.reflect.Method

/**
 * [DisplayBackend] 的真机实现：DisplayManagerGlobal.createVirtualDisplay + 反射 hidden flags。
 *
 * 为什么不用公开的 DisplayManager.createVirtualDisplay：那条路会把 **DisplayManager 内部持有的 ContextImpl**
 * 的包名（"android"）报给 system_server，而进程 uid 是 shell(2000)，
 * 于是 DisplayManagerService.validatePackageName 直接抛
 * SecurityException: packageName must match the calling uid。
 * hidden 的 DisplayManagerGlobal.createVirtualDisplay(Context, ...) 显式收 Context，
 * 传入包名 = com.android.shell 的包装 Context 才能通过校验（scrcpy 系方案的通行做法）。
 *
 * 本类只在真机/守护进程内加载，单测不实例化（避免撞上 mockable android.jar 的 "Stub!"）。
 *
 * 失败降级点：
 * 1. hidden flags 反射失败（必需字段缺失）→ 抛 IllegalStateException，
 *    由 VirtualDisplayManager 捕获并重试基础 flags（结果 degraded=true）；
 * 2. 屏必须带输出 Surface 才有帧可截：统一用 [SurfaceStore] 的 ImageReader Surface 创建，
 *    不尝试 surface=null（那样既截不了图，也让 producer 无处输出）。
 */
class AndroidDisplayBackend(
    private val context: Context,
    private val surfaces: SurfaceStore,
) : DisplayBackend {
    private val displayManager: DisplayManager =
        context.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager

    private val lock = Any()
    private val displays = LinkedHashMap<Int, VirtualDisplay>()
    private val infos = LinkedHashMap<Int, DisplayInfo>()
    private var nameSeq = 0

    @Synchronized
    override fun create(
        width: Int,
        height: Int,
        dpi: Int,
        useHiddenFlags: Boolean,
    ): DisplayInfo {
        val flags =
            if (useHiddenFlags) {
                hiddenFlagsOrNull() ?: throw IllegalStateException("hidden display flags unavailable")
            } else {
                BASE_FLAGS
            }

        val name = "dsh-shell-" + nameSeq
        nameSeq += 1

        // 先建帧源（ImageReader），再把它当输出 Surface：截图链路与屏创建解耦但共享同一个 Surface。
        val source = surfaces.createSource(width, height)
        val virtualDisplay: VirtualDisplay =
            try {
                createDisplay(name, width, height, dpi, source.reader.surface, flags)
            } catch (error: Exception) {
                surfaces.discard(source)
                throw error
            }

        // id 以系统分配的 displayId 为准（不自行自增，避免与已有屏冲突）。
        val id = virtualDisplay.display.displayId
        surfaces.bind(id, source)
        val info = DisplayInfo(id, width, height, dpi, flags, degraded = !useHiddenFlags)
        synchronized(lock) {
            displays[id] = virtualDisplay
            infos[id] = info
        }
        return info
    }

    @Synchronized
    override fun list(): List<DisplayInfo> = infos.values.toList()

    @Synchronized
    override fun release(id: Int): Boolean {
        val virtualDisplay = displays.remove(id) ?: return false
        infos.remove(id)
        // S8：virtualDisplay.release() 抛异常时也必须摘掉帧源，否则 ImageReader 与取帧线程泄漏。
        return try {
            virtualDisplay.release()
            true
        } catch (error: Exception) {
            Log.w(TAG, "release display " + id + " failed: " + error.message)
            false
        } finally {
            surfaces.remove(id)
        }
    }

    /**
     * 优先走 hidden 的 DisplayManagerGlobal.createVirtualDisplay：它把调用方 Context 的包名报给
     * system_server 做「包名属于 uid」校验，这是我们以 shell 身份建屏的唯一通路。
     * 反射不可用时退回公开 DisplayManager（普通 App 进程内仍然可用，只是 shell 进程会被拒）。
     */
    private fun createDisplay(
        name: String,
        width: Int,
        height: Int,
        dpi: Int,
        surface: android.view.Surface,
        flags: Int,
    ): VirtualDisplay {
        // Android 17 起 DisplayManagerGlobal 改为 (Context, MediaProjection, VirtualDisplayConfig, Callback, Executor)，
        // 旧签名（11 参）不再存在；两条路都必须尝试。
        createDisplayViaConfig(name, width, height, dpi, surface, flags)?.let { return it }

        val method = createMethod
        val global = displayManagerGlobal
        if (method == null || global == null) {
            Log.w(TAG, "createDisplay falling back to public API (method=" + (method != null) + " global=" + (global != null) + ")")
        }
        if (method != null && global != null) {
            val created =
                try {
                    method.invoke(global, context, null, name, width, height, dpi, surface, flags, null, null, null)
                } catch (error: java.lang.reflect.InvocationTargetException) {
                    throw error.targetException
                }
            if (created is VirtualDisplay) return created
        }
        @Suppress("DEPRECATION")
        return displayManager.createVirtualDisplay(name, width, height, dpi, surface, flags)
    }

    /**
     * Android 17+ 新签名：DisplayManagerGlobal.createVirtualDisplay(Context, MediaProjection,
     * VirtualDisplayConfig, VirtualDisplay.Callback, Executor)。VirtualDisplayConfig 的 Builder 也是 hidden，
     * 需要反射构造；任一步反射失败返回 null，交回旧签名 / 公开 API。
     */
    private fun createDisplayViaConfig(
        name: String,
        width: Int,
        height: Int,
        dpi: Int,
        surface: android.view.Surface,
        flags: Int,
    ): VirtualDisplay? {
        val method = createMethodV17 ?: return null
        val global = displayManagerGlobal ?: return null
        val builderClass = configBuilderClass ?: return null
        return try {
            val builder =
                builderClass
                    .getConstructor(
                        String::class.java,
                        Integer.TYPE,
                        Integer.TYPE,
                        Integer.TYPE,
                    ).newInstance(name, width, height, dpi)
            builderClass.getMethod("setSurface", android.view.Surface::class.java).invoke(builder, surface)
            builderClass.getMethod("setFlags", Integer.TYPE).invoke(builder, flags)
            val config = builderClass.getMethod("build").invoke(builder)
            val created =
                try {
                    method.invoke(global, context, null, config, null, DIRECT_EXECUTOR)
                } catch (error: java.lang.reflect.InvocationTargetException) {
                    throw error.targetException
                }
            (created as? VirtualDisplay)?.also {
                Log.i(TAG, "created display via VirtualDisplayConfig path")
            }
        } catch (error: Exception) {
            Log.w(TAG, "createDisplayViaConfig failed: " + error)
            null
        }
    }

    /**
     * 按名字反射 DisplayManager 的 hidden 常量：
     * VIRTUAL_DISPLAY_FLAG_PUBLIC / OWN_CONTENT_ONLY / PRESENTATION /
     * SUPPORTS_TOUCH / TRUSTED / OWN_FOCUS。
     *
     * PUBLIC 与 OWN_CONTENT_ONLY 是必需项（决定屏可见性与内容来源），任一缺失返回 null，
     * 交由上层降级；其余字段仅在该 ROM 存在时拼入。
     */
    private fun hiddenFlagsOrNull(): Int? {
        val required =
            listOf(
                "VIRTUAL_DISPLAY_FLAG_PUBLIC",
                "VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY",
            )
        val optional =
            listOf(
                "VIRTUAL_DISPLAY_FLAG_PRESENTATION",
                "VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH",
                "VIRTUAL_DISPLAY_FLAG_TRUSTED",
                "VIRTUAL_DISPLAY_FLAG_OWN_FOCUS",
            )

        var flags = 0
        for (fieldName in required + optional) {
            val value =
                try {
                    DisplayManager::class.java.getField(fieldName).getInt(null)
                } catch (_: Exception) {
                    if (fieldName in required) return null
                    continue
                }
            flags = flags or value
        }
        return flags
    }

    private val displayManagerGlobal: Any? =
        try {
            Class.forName("android.hardware.display.DisplayManagerGlobal")
                .getMethod("getInstance")
                .invoke(null)
        } catch (error: Exception) {
            Log.w(TAG, "DisplayManagerGlobal unavailable: " + error.message)
            null
        }

    private val createMethodV17: Method? =
        try {
            Class.forName("android.hardware.display.DisplayManagerGlobal")
                .getMethod(
                    "createVirtualDisplay",
                    Context::class.java,
                    android.media.projection.MediaProjection::class.java,
                    Class.forName("android.hardware.display.VirtualDisplayConfig"),
                    VirtualDisplay.Callback::class.java,
                    java.util.concurrent.Executor::class.java,
                )
        } catch (error: Exception) {
            null
        }

    private val configBuilderClass: Class<*>? =
        try {
            Class.forName("android.hardware.display.VirtualDisplayConfig\$Builder")
        } catch (error: Exception) {
            null
        }

    private val createMethod: Method? =
        try {
            Class.forName("android.hardware.display.DisplayManagerGlobal")
                .getMethod(
                    "createVirtualDisplay",
                    Context::class.java,
                    android.media.projection.MediaProjection::class.java,
                    String::class.java,
                    Integer.TYPE,
                    Integer.TYPE,
                    Integer.TYPE,
                    android.view.Surface::class.java,
                    Integer.TYPE,
                    VirtualDisplay.Callback::class.java,
                    android.os.Handler::class.java,
                    String::class.java,
                )
        } catch (error: Exception) {
            Log.w(TAG, "createVirtualDisplay hidden signature unavailable: " + error.message)
            try {
                val methods = Class.forName("android.hardware.display.DisplayManagerGlobal")
                    .declaredMethods
                    .filter { it.name == "createVirtualDisplay" }
                    .joinToString("\n  ") { it.toGenericString() }
                Log.w(TAG, "available createVirtualDisplay methods:\n  " + methods)
            } catch (dumpError: Exception) {
                Log.w(TAG, "dump createVirtualDisplay methods failed: " + dumpError.message)
            }
            null
        }

    companion object {
        private const val TAG = "AndroidDisplayBackend"

        /** 回调直接在当前线程执行，避免再包一层 Handler。 */
        private val DIRECT_EXECUTOR = java.util.concurrent.Executor { command -> command.run() }

        /** 降级用基础 flags：只用 SDK 公开常量，不依赖任何 hidden 字段。 */
        private val BASE_FLAGS: Int = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC
    }
}
