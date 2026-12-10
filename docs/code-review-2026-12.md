# dsh-mobile-bridge 全项目 Code Review 整体报告

- 评审对象：D:\AI-Agent-Projects\dsh-mobile-bridge（v0.8.5）
- 评审方式：主流维度清单 → 6 路并行深读（隧道/手机链、Web 客户端、网关核心、安全与授权、视觉/技能/杂项、Android 端）→ 全部 P0/P1 由主审逐条回读源码核实 → 187/187 测试基线验证
- 测试基线：`node --test "test/*.test.mjs"` 187/187 通过、0 失败 0 跳过（Node v25.2.1，~10.9s）；npm test 链 55 项，另有 4 个被 .gitignore 排除的本地实验测试本地全绿；CI 仅跑 approval-bridge 单测 + node --check
- 评审维度（主流实践归纳）：功能与正确性、安全与授权、并发与生命周期、持久化与数据完整性、性能与资源、异常处理与健壮性、架构与代码结构、测试、依赖与配置管理、命名/风格/i18n

## 技术栈推断

| 层 | 技术 | 说明 |
|---|---|---|
| 边缘网关 | Node.js >=22、零框架原生 http、ws、qrcode | 三隧道后端（cloudflared / sakurafrp / tailscale）、审批桥、规则引擎、技能系统、SSE 事件 |
| Web 客户端 | 单文件 4904 行自研 h()（React 风格）注入宿主 | 零构建、零运行时依赖、内嵌 CSS 与 i18n |
| Android | Kotlin、OkHttp WS、AccessibilityService、MediaProjection | 22 个单测文件（纯逻辑），androidTest 为空 |
| 运维脚本 | PowerShell + .mjs | 安装、重启、依赖检查、SSE 日志 |

---

# 一、P0 功能问题（按严重度排序，均已核实）

## P0-1 Android 深链静默配对劫持（安全+功能，最高危）
- **位置**：android PairingLinkValidator.kt:36-38、:54；MainActivity.kt:1694-1743、1771-1782
- **问题**：`isDeepScheme` 只校验 scheme=='dshmobile' 不校验 host=='pair'；base 允许任意 http(s) 域名。用户首次合法配对勾选同意后（KEY_CONSENT_GIVEN 持久化），此后任意 App/网页发 dshmobile:// 深链即走 maybeAutoPair() **无任何确认弹窗**直接 performPairing()，静默 POST 到攻击者服务器；假服务端 303+token 即改写 deviceToken/publicBase 并 connectNow()。
- **影响**：手机控制通道（WS 指令/截图/UI 树/模拟点击）被整体劫持；C3 黑名单只拦最危险动作，不阻断劫持本身。
- **修复**：① 配对前必弹确认框并显示目标主机名（含 consent-once 场景）；② validator 增加 host=='pair' 白名单校验；③ 配对成功后设备端与 PC 端双向交叉确认提示。

## P0-2 网关远程崩溃：Cookie 解析未捕获 URIError（可用性）
- **位置**：lib/edge.js:78（根因）、control-plane.js:80、routes.js:72；触发点 edge.js:339
- **问题**：`decodeURIComponent` 无 try/catch；edge.js:339 在配对/静态路由判断**之前**对每个请求 authenticate(req) 解析 Cookie。任何未认证客户端发 `Cookie: dmb=%` 即同步抛 URIError，发生在 requestListener 调用栈内 = uncaughtException。
- **影响**：公网经隧道匿名可达 → 远程单请求即可使整个桌面宿主进程崩溃（DoS/崩溃级）。
- **修复**：三处统一包装 try/catch、失败回退原始串；同时给 routes.js:562（/client-hello）、:1293（/rules/revoke）的裸 JSON.parse 加同款防护（同机制，/decision 1162-1169 已有防护可参照）。

## P0-3 审批超时默认自动放行，推送文案却说"超时自动拒绝"（安全语义）
- **位置**：approval-bridge.js:289-291（默认 true，index.js:85）；phone-notify.js:140；复合项 index.js:1577（手机模式倒计时缩短到 5s）
- **问题**：已推卡的审批超时后默认 `settle('allowed-once')` 自动放行（2026-11-28 既定产品决定），而手机推送正文写「超时未处理会自动拒绝」，与实际行为相反。
- **影响**：用户被系统性误导"不理会=安全"；bash/pwsh/write 等倒计时走完即执行；手机模式 5s 倒计时进一步放大。
- **修复**：① 立即改推送与卡片文案，与行为一致；② 高危工具（EXECUTE/WRITE/phone_control）豁免自动放行或整体默认 fail-closed；③ 卡片、通知、设置页三处统一展示超时策略。

## P0-4 审批卡缺 key 导致 armed 残留，单击误创建永久 always 规则（前端正确性）
- **位置**：web client.js:1481（缺 key）、1359（alwaysArmed 状态）、1381-1384（二次确认）
- **问题**：ApprovalOverlay 渲染 `h(Card,{request,onDecide})` 无 key，React 按位置复用实例；队列第一条换新请求时 Card 内部 alwaysArmed 残留为 true → 对新卡**单击一次**直接提交 always，绕过二次确认。
- **影响**：误创建"始终允许"永久规则（phone_control 因 noAlways 1376-1379 强制 once 不受影响，其余工具审批全部受影响）。
- **修复**：一行 `key={request.requestId}`；顺带在 decide 提交前再校验 armed 语义。

## P0-5 screenshot-store 无界缓存，网关内存单调增长至 OOM（资源）
- **位置**：screenshot-store.js:126（byRef Map 无淘汰）、155-161（无条件存原始字节）；热路径 index.js:402-424
- **问题**：imageRef=screenshot://<sha256> 每帧新 key，全文件无 delete/clear/evict；每张截图 0.5~2MB Buffer 永久驻留。
- **影响**：长时间运行截图热路径单调增长，网关进程最终 OOM。
- **修复**：LRU（条数+字节双上限）或 TTL 定时清理；磁盘 screenshots/<day> 目录同样永不清理，一并加保留策略。

## P0-6 cloudflared start/stop 竞态产生孤儿隧道（功能正确性）
- **位置**：cloudflared.js:307-320（start）、322-324（stop）、254-279（exit 重启）
- **问题**：start() 在 `await detectBinary()`（timeout 8s，Windows 杀软扫描下窗口现实存在）后无条件 stopping=false 并 spawn；stop() 若落在 await 窗口内其 stopping=true 被覆盖 → 复活实例由 exit handler 带指数退避自动重启成孤儿。rebuildTunnel（index.js:1811-1813）即触发场景。
- **影响**：用户"关闭隧道"后公网通道仍在对外暴露。
- **修复**：await 后复查 `if (stopping) return status()`，或引入代际计数器；两隧道托管器同改。

## P0-7 sakurafrp 未处理 rejection 使整个网关进程宕机（可用性）
- **位置**：sakurafrp.js:190-194（void start() 无 catch）、202-206（空 token 即 throw）
- **问题**：scheduleRestart 里 `void start()`；start() 在 sakuraToken/sakuraTunnelId 为空时 throw → unhandled rejection 在 Node>=15 默认 fatal。
- **影响**：一次配置缺失/重启循环即令整个边缘网关进程退出。cloudflared 同路径是 log+return，行为不一致。
- **修复**：`void start().catch(...)` 并终止重启循环；start() 返回状态对象而非 throw。

---

# 二、结构层面优化点（按维度分组）

## 1. 架构与代码结构（P1）
**现状**：网关 edge→routes→control-plane→纯组件分层清晰；小模块（store/events/channels/host-login/agent-router）质量高。
**问题与重构建议**（按优先级）：
1. 三份漂移副本 parseCookies/readBody（edge.js:78/41-51、control-plane.js:80、routes.js:72）——P0-2 与多个 P1 的直接源头。抽 lib/http-utils.js 单一实现（含 decode 防护、body 上限断连、aborted 处理）。【P1】
2. 巨型文件：index.js 1986 行、routes.js 1703 行（40+ 路由 if 链）、web client.js 4904 行、MainActivity.kt 2266 行。routes 按域拆子路由模块；index.js 抽 tools-register/审批装配；web 按文案/CSS/审批/设置卡/宿主 shim 拆模块 + esbuild 单产物（保持零运行时依赖）；MainActivity 抽 PairingFlowController/WebUiHost/SessionListPane，配对状态机独立成可单测纯类。【P1】
3. 两隧道托管器约 60% 代码重复（cloudflared.js / sakurafrp.js 同构 {start,stop,status,url}）：抽公共 TunnelSupervisor（spawn/退避/健康探测/stop 语义），退避重置顺序等不一致自然消失。【P1】
4. 缓存作用域错误这类"藏在巨文件里的简单错误"：routes.js:928-940 tailscaleCache 声明在 handler 函数体内致 60s 缓存完全失效（/channels.json、/repair 每次 spawn tailscale）——提升到 createRoutes 闭包。【P1，随拆分顺手修】

## 2. 并发与生命周期（P1）
**现状**：Generation/token 机制存在，但只保护回调，不保护字段赋值与方法入口。
1. Android 并发骨架系统性缺口：WebSocketManager.kt:87 webSocket 无 @Volatile、:192 赋值前未复查 generation、:522-529 可用 stale socket 发事件；ConnectionController.kt:224-270/518-531 connect/stop 守卫非原子（主线程 bind、OkHttp 回调、协程 onFailover 三入口）→ 双 manager 并存、重复心跳。统一一把锁 + @Volatile + generation 复查后赋值。【P1】
2. PendingInstructionStore.kt:27-36 markInFlight containsKey+put TOCTOU → 同一指令双执行（拨两次/点两次）。改 putIfAbsent。【P1】
3. rule-engine.js:143-149 lastFired 在 deferred 判定前写入 + handle() 无串行化（熄屏延期+60s 冷却）→ 同一规则解锁后双执行真实手机动作。deferred 不写 lastFired + promise 链串行化。【P1】
4. edge.js:439-454 stop() 仅 server.close()，SSE/keep-alive 悬挂 → 重开假成功或 EADDRINUSE。加 closeAllConnections + 清空 servers/activeBindings。【P1】
5. sakurafrp 健康计时器泄漏叠加（exit 不清、start 覆盖、stop 只清最后一个）→ N 次崩溃后 N 个探测并发。重建前先 clearInterval。【P1】

## 3. 持久化与数据完整性（P1）
**现状**：store.js 有正确的 tmp+rename 原子写，但各处未统一采用。
1. cloudflare-setup.js:25-33 writeTunnelFile 直接覆写，readTunnelFile catch 返回 {} → **token+域名无痕丢失**（数据丢失级）。【P1】
2. app-memory-store.js:141-145 固定 tmp 路径 + 读改写无互斥（丢更新/坏 rename）；readAll 非 ENOENT 直接 throw → 坏文件后永久故障。【P1】
3. personal-agent/rules-store.js:135-139 非原子覆写 + 损坏静默 start empty → 用户规则下次 upsert 永久丢失（skill-store.js:197-202 是原子的，范式不一致）。【P1】
4. binding.js:51 非原子写，损坏后 ensure() 静默换新密码。【P2】
- **统一建议**：全部走 store.js 的原子写原语 + 损坏文件隔离留档（rename 成 .corrupt）再重建，消灭"两套范式并存"。

## 4. 安全与授权（P1）
**现状**：fail-closed 意识强、决定可溯源、加密存储到位；无泄漏级缺陷。短板集中在边界与粒度。
1. loopback-only 端点缺 Host/Origin 校验，且 readJsonBody（routes.js:54-62）JSON 失败回退 URLSearchParams（表单 POST=简单请求免预检）→ CSRF/DNS-rebinding 面：/pairing.json（明文回显绑定密码 :524）、/binding/regenerate、/quick-link。加 Host 白名单 + Origin 校验 + 写操作拒非 JSON。【P1】
2. always 规则指纹过宽：always.js:41-47/94-105 第二 token 以 - 开头即丢弃 → cmd:rm 匹配任何 rm；approval-bridge.js:420 toolArgs undefined 时落库仅工具名规则=全参数永久放行。flag 纳入指纹；fingerprint undefined 拒 always；命令类限会话级。【P1】
3. 隧道凭据走 argv（cloudflared.js:211-217、cloudflare-setup.js:104、sakurafrp.js:211）→ 进程列表可见。TUNNEL_TOKEN env / frpc 配置文件。【P1】
4. Android 旁路面：backup_rules.xml 仅排除 sharedpref，而 dmb token 被写进 WebView CookieManager（MainActivity.kt:1988-2013）+ allowBackup=true → 令牌随云备份上云，EncryptedSharedPreferences 排除被绕过。排除 database Cookies/app_webview。【P1】
5. edge.js:38-45 CSP 整体替换为 frame-ancestors 'self'，弱化宿主原 CSP——改为合并。【P2】
6. 一致性小项：regenerate 不 revokeAll（binding.js:90-105）、令牌哈希 === 非恒时（pairing.js:108）、红线 isPhoneControl 窄于 isPhoneTool（always.js:109）、任意配对设备可决定任意 requestId（routes.js:1156-1177）。【P2】

## 5. 性能与资源（P1~P2）
1. Web 端九个全文档 MutationObserver + 3 组 click 复测（client.js:1216…4843）→ 流式输出期间强制布局掉帧；一页两条 SSE 固定 3s 无退避重连（1276/1322、4561/4583/4590）→ 重连风暴。单 observer 分发 + 指数退避 + 单 SSE 总线。【P1】
2. 审批 SSE 无初始快照无补拉（useApprovalFeed 1237-1342）→ 刷新/断线窗口丢卡。connect 后 GET pending 合并。【P1】
3. Android 主线程初始化 EncryptedSharedPreferences（MainActivity.kt:521-526、ConnectionController.kt:82-99）→ 冷启动 ANR 风险；每次配对/repair 新建 OkHttpClient（1755-1760 等）。IO 协程 + 客户端复用。【P1~P2】
4. screenshot-store writeFileSync 同步阻塞（:150）+ 磁盘目录永不清理；tailscale 缓存失效（见架构 4）；<details> 不懒挂载开设置即 7+ 并发 fetch（client.js:3676-3681）。【P2】

## 6. 异常处理与健壮性（P1~P2）
1. Android FrameCodec.parseText 无 try/catch（WebSocketManager.kt:281，FrameCodec.kt:63-125 可抛）→ 一条畸形帧杀读线程触发重连循环。捕获丢弃回报 bad_frame。【P1】
2. spawn 异步失败（ENOENT）只发 error 不发 exit → running 恒 true 无重启（cloudflared/sakurafrp 同）；probeUrl 把源站 5xx 当隧道死 → 重启循环掩盖应用故障。【P2】
3. Web 端乐观更新+静默吞错 \.catch(() => undefined)（5 处）+ fetch 补丁对非幂等 POST 在 5xx 重发（client.js:4163-4186）。【P2】
4. 错误锁存：ocr-service.js:98-156 语言发现失败永久缓存不再重试；readBody 超限不断连可悬挂（edge.js:41-51、routes.js 同）【P2】
5. fail-open/fail-closed 方向不一致：plan-runner.js:27 riskByCap 缺省 {} 全按 LOW（工厂导出 API，防御纵深缺失）vs 其余模块 fail-closed。缺省回退导出常量或抛错。【P1】

## 7. 能力一致性与功能正确性（P1~P2）
1. Android 截图能力三路径矛盾：ReadCapabilities.kt:19-24 要求 SDK>=R、GetStateCapability.kt:57-61 另加 accessibilityOn、InstructionExecutor.kt:132/308-318 单动作截图只看授权 → PC 按 get_state 决策永久不下发截图。统一 SDK>=R||isAuthorized()。【P1】
2. ProfileActivity.kt:67-83 授权后立即查询，而 ScreenCaptureManager.kt:69-81 延迟 400ms 置位 → API<30 恒报"已拒绝"，能力画像死代码。改回调/Flow。【P1】
3. 关无障碍后 set_brightness/set_volume/make_call/send_sms/show_notification 全部失败（InstructionExecutor.kt:176-185 绑死 svc 无兜底）。applicationContext 兜底。【P1】
4. AccessibilityServiceImpl/SkillReplayPrecheck getChild 从不 recycle → API 29-32 长挂机 binder 泄漏崩溃。try/finally 回收。【P1】
5. register-skill-tool.js:91-94 promote 让模型自助置 verified（skill-runner.js:71 仅 verified 可重放）→ 模型可自造自批技能。promote 影子化或人工通道。【P1】
6. plan-runner.js:74 timeoutMs 恒 undefined（白名单拒绝该字段）、max_steps 与 steps.length 无交叉校验（声明 1 可带 32 步）。【P2】

## 8. 测试（P1）
**现状**：Node 侧 187 用例 + C1–C39 静态契约扎实，locale en/zh 38 行键集一致；Android 22 个纯逻辑单测质量高。
1. Android 关键并发/协议组件 0 测试：WebSocketManager、ConnectionController、FrameCodec、PendingInstructionStore、ScreenCaptureManager、MainActivity 配对与深链；androidTest 为空——P0-1 与 P1 并发缺陷全部生在无人区。优先给配对状态机（抽出后）与 FrameCodec 补测试。【P1】
2. Web client 4904 行无法单测（零构建约束）——拆模块 + esbuild 后补渲染逻辑测试。【P2】
3. CI 仅 approval-bridge + node --check：建议 CI 跑 node --test 全量（本地已验证全绿）。【P2】

## 9. 依赖与配置管理（P1~P2）
1. 幻影依赖 pngjs：som-service.js:252 仅经 qrcode 传递获得 → 升级/pnpm 严格装包即 SoM 永久降级。显式声明 + install-deps.mjs 校验（其 missingDeps 46-51 还是死代码）。【P1】
2. 机器特定配置硬编码散落：restart 脚本家族（C 盘用户目录、D 盘 Dsh、端口 52797）、cordis.patch.yml tunnelBin、register-sina-inbox-skill.mjs 种子 verified、compute-page-fingerprint.mjs 默认包名（FNV-1a 须与 SkillReplayPrecheck.kt 一致，未核实）。外移到配置。【P2】
3. security-crypto 1.1.0-alpha06 alpha 版依赖；release 不混淆 + lint 全关（build.gradle.kts:45/74-77）；全局 cleartextTrafficPermitted=true（network_security_config.xml:9）。【P2】

## 10. 命名/风格/i18n（P3）
- 审批卡 TOOL_INFO 中文硬编码（client.js:391-413）未走 locale；button:active !important 波及宿主全页（478-481）；CSS 死代码若干；AgentRouteCard label 改名重算 id 可撞 key（3181）；SENSITIVE_KEY /card/i 误伤 discard 类键（app-memory-store.js:22）；JSON.stringify 做深比较键序敏感（phase-policy.js:68-74、recipe-matcher.js:102-110）。

---

# 三、修复路线图

1. **立即（P0，7 项）**：深链确认框+host 校验；decodeURIComponent 三处防护；审批超时文案/策略；审批卡 key；screenshot-store LRU；cloudflared await 后复查 stopping；sakurafrp catch。每项都是小改动。
2. **本迭代（P1）**：统一 http-utils；拆 routes/index 巨文件；公共隧道托管器；Android 并发锁+putIfAbsent+FrameCodec 防护；原子写范式统一；loopback Host/Origin；always 指纹；凭据下 argv；备份规则；Android 配对状态机抽出+补测试；CI 全量 node --test。
3. **排期（P2）**：Web 拆模块+轻量构建+单 SSE 总线；MutationObserver 整合；scripts 配置外移；能力一致性统一；i18n/CSS 清理。

# 四、值得保留的亮点

- 分层与职责：三隧道后端同构接口、手机链 plan-schema→plan-runner→plan-c2-gate 双闸、学习链可测纯函数、skill 链 store→migration→runner 边界清晰。
- 安全姿态：C3 硬禁、fail-closed 上下文匹配、通知白名单、路径防穿越、决定可溯源、XSS 面干净（React 文本节点、URL 白名单、textContent）。
- 测试文化：静态契约 C1–C39 + 187 用例守护回归；locale 键集完全对齐。
- 文档与注释：关键模块头部注释写明威胁模型与设计决定，给本次评审提供了大量可验证线索。

*评审素材：6 份子代理深读报告 + 主审逐条源码核实 + 187/187 测试基线；文中行号以 v0.8.5 工作区为准。*
