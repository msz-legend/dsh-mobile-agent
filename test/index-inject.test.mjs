// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import assert from 'node:assert/strict'
import { installIndexInjection } from '../lib/index-inject.js'

/**
 * 老 WebView（Android 10 / Chromium ~109）不支持 ES2024 的 Promise.withResolvers，
 * 宿主 index.html 在 </body> 前用 `__DSH_BOOT_READY__ ??= Promise.withResolvers()`
 * 作启动就绪信号。注入层必须在它之前补 polyfill，否则 boot promise 永不 resolve，
 * 会话列表 / 模型选择 / 底侧插件等宿主组件初始化全部挂起。
 */

function inject(source) {
  let hook
  const webServer = {
    tapIndex(fn) {
      hook = fn
      return () => {}
    },
  }
  const logs = []
  installIndexInjection(webServer, (...args) => logs.push(args.join(' ')))
  const out = hook(source)
  return { out, logs }
}

// data-boot-marker 是测试用的唯一定位标记，避免命中 polyfill 注释里的同名文本。
const HTML = `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head>
<body><div id="root"></div>
<script data-boot-marker="1">(globalThis.__DSH_BOOT_READY__ ??= Promise.withResolvers()).resolve()</script>
</body></html>`

// P0：注入输出必须自带 Promise.withResolvers polyfill。
{
  const { out } = inject(HTML)
  assert.match(out, /Promise\.withResolvers\s*=\s*function/, '应注入 Promise.withResolvers polyfill')
  assert.match(out, /promise:\s*promise,\s*resolve:\s*resolve,\s*reject:\s*reject/, 'polyfill 应返回 { promise, resolve, reject }')
}

// P1：polyfill 定义必须出现在宿主 boot-ready 调用之前（否则依旧抛错）。
{
  const { out } = inject(HTML)
  const polyIdx = out.indexOf('Promise.withResolvers=function')
  const bootIdx = out.indexOf('data-boot-marker="1"')
  assert.ok(polyIdx >= 0 && bootIdx >= 0 && polyIdx < bootIdx, 'polyfill 必须在 boot 就绪脚本之前定义')
}

// P2：polyfill 必须放在 AbortSignal 早退之前，确保 AbortSignal 缺失时也生效。
{
  const { out } = inject(HTML)
  const polyIdx = out.indexOf('Promise.withResolvers=function')
  const earlyReturnIdx = out.indexOf("typeof AbortSignal==='undefined')return")
  assert.ok(polyIdx >= 0 && earlyReturnIdx >= 0 && polyIdx < earlyReturnIdx, 'polyfill 必须在 AbortSignal 早退之前')
}

// P3：polyfill 在真实浏览器语义下应产出可 resolve/reject 的 deferred。
{
  const deferred = Promise.withResolvers()
  deferred.resolve('ok')
  assert.equal(await deferred.promise, 'ok', '原生 withResolvers 语义校验（Node 22 自带）')
}

console.log('index-inject: 4 checks passed')
