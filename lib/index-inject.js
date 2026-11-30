// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * index.html 注入：移动端 polyfill、viewport 修正、安全区与窄屏补丁。
 *
 * 走 `webServer.tapIndex`，因此只作用于 Web 入口（浏览器），Electron 的内嵌页
 * 走 file:// 或桌面窗口不受影响。注入内容刻意保守：不替换布局、不改路由，
 * 只补浏览器能力与安全区。
 */
const POLYFILL = `(function(){
// Promise.withResolvers 是 ES2024 API，老 WebView（Android 10 / Chromium ~109）不支持。
// 宿主 index.html 在 </body> 前用 (globalThis.__DSH_BOOT_READY__ ??= Promise.withResolvers())
// 作为启动就绪信号；缺这个 API 会抛 TypeError，令 boot promise 永不 resolve，进而
// 「会话列表 / 模型选择 / 底侧插件」等宿主组件初始化全部挂起。必须放在 AbortSignal
// 早退之前，确保即使 AbortSignal 缺失也能补上。
if(typeof Promise.withResolvers!=='function'){
  Promise.withResolvers=function(){
    var resolve, reject;
    var promise = new Promise(function(res, rej){ resolve = res; reject = rej; });
    return { promise: promise, resolve: resolve, reject: reject };
  };
}
if(typeof AbortSignal==='undefined')return;
if(typeof AbortSignal.any!=='function'){
  AbortSignal.any=function(signals){
    var controller=new AbortController();
    for(var i=0;i<signals.length;i++){
      var signal=signals[i];
      if(!signal)continue;
      if(signal.aborted){controller.abort(signal.reason);return controller.signal;}
      (function(s){
        s.addEventListener('abort',function(){controller.abort(s.reason);},{once:true});
      })(signal);
    }
    return controller.signal;
  };
}
if(typeof AbortSignal.timeout!=='function'){
  AbortSignal.timeout=function(ms){
    var controller=new AbortController();
    setTimeout(function(){
      try{controller.abort(new DOMException('TimeoutError','TimeoutError'));}
      catch(error){controller.abort();}
    },ms);
    return controller.signal;
  };
}
})();`

const STYLE = `
html{-webkit-text-size-adjust:100%}
body{padding-bottom:env(safe-area-inset-bottom)}
@media (max-width:900px){
  body{min-height:100vh;min-height:100dvh}
  input,textarea,select,[contenteditable]{font-size:16px}
  button{min-height:40px}
}
/* DMB-015：系统字号放大（font_scale>1）时，宿主 composer 等固定高度容器会裁切文字。
   高度类属性统一改成随内容伸缩：min-height 替代固定 height，允许更高。 */
[contenteditable]{min-height:0}
/* DMB-012：触屏全局按压反馈（亮度变化即时可感知，不改布局、不影响桌面 hover）。
   与 client.js 内规则等价，双保险：index-inject 更早生效，client.js 的规则兜底注入时序。 */
@media (hover: none), (pointer: coarse){
  button:not([disabled]):active{filter:brightness(.86)}
  [role="button"]:not([disabled]):active{filter:brightness(.86)}
}
/* 触屏常显：宿主把部分控件藏在 :hover 后（CSS-module 前缀跨构建稳定，hash 部分用
   [class*=] 匹配，改名时规则自然失效，不会误伤）。只处理真正无法触达的交互控件。 */
@media (hover: none) and (pointer: coarse){
  [class*="_copySlot_"]{opacity:1 !important;pointer-events:auto !important}
  [class*="_tabClose_"]{opacity:1 !important;pointer-events:auto !important}
}`

// maximum-scale=1：阻止移动浏览器在聚焦 <16px 输入框时的自动放大（华为浏览器实测会
// 把整页横向推走，发送按钮直接出屏）。IDE 形态不需要捏合缩放，代价可接受。
const VIEWPORT = 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover'

/**
 * PWA 标签：manifest/图标走插件同源路由（经 edge 分发，无需宿主额外配置）。
 * Chrome 108+/iOS 对「安装到主屏」不再强制要求 Service Worker；宿主的 / 路径
 * 归宿主管，插件无法在根上挂 sw.js，所以不做离线缓存，只做可安装 + 全屏。
 */
const PWA_TAGS =
  // DMB-015：双 theme-color 分别绑定亮/暗（无 media 时后者覆盖前者，暗色下状态栏色不跟随）。
  '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0f172a">' +
  '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">' +
  '<meta name="mobile-web-app-capable" content="yes">' +
  '<meta name="apple-mobile-web-app-capable" content="yes">' +
  '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">' +
  '<meta name="apple-mobile-web-app-title" content="DSH">' +
  '<link rel="manifest" href="/plugins/dsh-mobile-bridge/manifest.webmanifest">' +
  '<link rel="apple-touch-icon" href="/plugins/dsh-mobile-bridge/apple-touch-icon.png">'

/**
 * 索引缓存策略：插件升级后如果浏览器继续用旧 index，会表现为「半身缺失 / 界面残缺」。
 * 这里补一组 no-cache meta，尽量让 HTML 每次都回源。
 */
const CACHE_META = '<meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate">' +
  '<meta http-equiv="Pragma" content="no-cache">' +
  '<meta http-equiv="Expires" content="0">'

export function installIndexInjection(webServer, log) {
  const dispose = webServer.tapIndex((source) => {
    try {
      let output = source
      output = output.replace(/<meta[^>]+name=["']viewport["'][^>]*>/i, `<meta name="viewport" content="${VIEWPORT}">`)
      if (!/name=["']viewport["']/i.test(output)) {
        output = output.replace(/<head[^>]*>/i, (match) => `${match}\n<meta name="viewport" content="${VIEWPORT}">`)
      }
      const injection = `<style data-dsh-mobile-bridge="1">${STYLE}</style>` +
        `${CACHE_META}` +
        `${PWA_TAGS}` +
        `<script data-dsh-mobile-bridge="1">${POLYFILL}</script>`
      if (/<\/head>/i.test(output)) return output.replace(/<\/head>/i, `${injection}\n</head>`)
      return `${injection}\n${output}`
    } catch (error) {
      log('index injection failed:', error?.message ?? error)
      return source
    }
  })
  return dispose
}
