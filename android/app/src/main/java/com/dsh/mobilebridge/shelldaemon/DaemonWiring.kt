// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import android.content.Context
import android.content.ContextWrapper
import android.os.Build
import android.os.Looper
import java.lang.reflect.InvocationTargetException

/**
 * 真机装配：app_process 里没有 Activity/Context，需要借 ActivityThread 拿系统 Context
 * （与 scrcpy-server 同一条路：ActivityThread.systemMain() → getSystemContext()）。
 *
 * 全部 hidden API 都走反射：守护 JDK 编译目标是公开 SDK（android.jar），直接引用 @hide 成员编译不过；
 * 反射失败时抛 IllegalStateException，由 [ShellDaemonMain] 降级成「只有 ping」的骨架（便于排障时先通链路）。
 */
object DaemonWiring {
  /** 装配好的一套能力；[shutdown] 负责释放虚拟屏与帧源。 */
  class DaemonRuntime internal constructor(
    val handler: RpcHandler,
    private val displays: VirtualDisplayManager,
    private val surfaces: SurfaceStore,
  ) {
    fun shutdown() {
      displays.releaseAll()
      surfaces.closeAll()
    }
  }

  fun build(log: (String) -> Unit = {}): DaemonRuntime {
    ensureMainLooper()
    val context = ShellPackageContext(systemContext())
    log("system context ready: uid=" + android.os.Process.myUid() + " pkg=" + context.packageName)

    val surfaces = SurfaceStore()
    val displays = VirtualDisplayManager(AndroidDisplayBackend(context, surfaces)) { Build.FINGERPRINT }
    val input = AndroidInputBackend(context)
    val app = ShadowDaemonApp(
      displays = displays,
      // 必须用 uptimeMillis：epoch 时间会污染 InputDispatcher 的注入设备时间线（见 InputInjector 注释）。
      injector = InputInjector(input, { android.os.SystemClock.uptimeMillis() }),
      text = TextInjection(input),
      screen = ScreenService(AndroidCaptureBackend(surfaces), EmptyUiTree),
    )
    return DaemonRuntime(app.handler(), displays, surfaces)
  }

  /** PixelCopy/Handler 与 VirtualDisplay 回调都需要 main Looper；app_process 默认没有。 */
  private fun ensureMainLooper() {
    if (Looper.getMainLooper() != null) return
    Looper.prepareMainLooper()
  }

  private fun systemContext(): Context {
    val activityThread = Class.forName("android.app.ActivityThread")
    val thread = invoke(activityThread, "systemMain", null)
      ?: throw IllegalStateException("ActivityThread.systemMain() returned null")
    val context =
      try {
        invoke(activityThread, "getSystemContext", thread)
      } catch (error: Exception) {
        // API 29+ 的备选入口；部分 ROM 只保留其中一个。
        invoke(activityThread, "getSystemUiContext", thread)
      }
    return context as? Context ?: throw IllegalStateException("system context unavailable")
  }

  /**
   * app_process 拿到的系统 Context 包名是 "android"，但进程 uid 是 shell(2000)。
   * DisplayManager.createVirtualDisplay 会把 mContext.getPackageName() 交给 system_server 校验
   * 「包名必须属于调用 uid」，不匹配就抛 SecurityException: packageName must match the calling uid。
   * 系统里 uid 2000 的包名是 com.android.shell，因此只改写包名两个入口，其余全部代理系统 Context。
   */
  private class ShellPackageContext(base: Context) : ContextWrapper(base) {
    override fun getPackageName(): String = SHELL_PACKAGE

    override fun getOpPackageName(): String = SHELL_PACKAGE
  }

  private const val SHELL_PACKAGE = "com.android.shell"

  private fun invoke(
    target: Class<*>,
    method: String,
    receiver: Any?,
  ): Any? {
    return try {
      target.getMethod(method).invoke(receiver)
    } catch (error: InvocationTargetException) {
      throw IllegalStateException("ActivityThread." + method + " failed: " + error.targetException, error)
    } catch (error: ReflectiveOperationException) {
      throw IllegalStateException("reflection failed: ActivityThread." + method + " (" + error.message + ")", error)
    }
  }
}
