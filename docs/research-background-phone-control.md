# 后台静默手机控制：开源方案调研报告

> 调研日期：2026-12-09 · 目标应用：com.dsh.mobilebridge（minSdk 29 / targetSdk 35）
> 目标约束：PC 网关经 WS 下发点击/输入/截图指令，**可并发执行、不抢占用户正在使用的主屏/前台**

---

## 0. 结论速览

**核心事实（决定了整个技术路线的分野）：**

1. 普通 Android 应用没有 `INJECT_EVENTS`（signature 级权限），无障碍 `dispatchGesture()` 只能注入到**默认显示屏**且要求无障碍服务处于前台态 —— 所以「普通 app + 无障碍」这条现有链路**天然无法做到**不抢前台。
2. 唯一被多个开源项目反复验证的路线是：**以 shell 身份（ADB/Shizuku/Root 拉起的 app_process 进程）创建 VirtualDisplay 虚拟副屏**，把目标应用启动到副屏上，再通过带 displayId 的隐藏 API（`InputManager.injectInputEvent`）把触摸事件注入副屏。副屏对用户完全不可见，主屏照常使用，天然支持多副屏并发。
3. 兼容性实测下限约为 **Android 11**（Android 10 理论可行但部分 ROM 上虚拟屏输入注入失败；11–13 各家均有「无独立焦点/熄屏中断」类限制；**14+ 体验最稳**）。

**分档位推荐（详细论证见 §2/§3）：**

| 权限档位 | 首选方案 | 次选 |
| --- | --- | --- |
| 普通 app（无 ADB/无 root） | ❌ 无解 —— 平台能力上限，任何开源方案都绕不过 | 仅能优化现有无障碍链路的体验（排队/防抖），做不到真后台 |
| ADB / Shizuku（shell） | **ShadowAuto 路线**（shell app_process + VirtualDisplay + displayId 注入，Apache-2.0 自研蓝本）或直接使用 **Droidance**（开箱即用） | scrcpy 3.x `--new-display`（最快验证，但依赖 PC 端进程、无 UI 树） |
| Root | **AcidGr/agent-mobile-use + mobile-use-mcp**（LSPosed hook + 特权 vd 守护，DSH 原生集成，MIT） | ShadowAuto 路线同样适用且更轻 |

**对 dsh-mobile-bridge 的落地建议（TL;DR）：**
- 第一阶段（1–3 天）：在网关侧新增 shell-bridge 通道 —— PC 用 ADB/无线调试把一个 shell 守护 APK 推到 `/data/local/tmp` 并以 `app_process` 启动，守护进程在手机本机开 127.0.0.1 端口，Android app 内用 `adb forward` 或 localhost socket 对接现有 WS 协议。这复用了项目现有的「网关 → 手机 app → 执行」拓扑，只是把执行体从无障碍服务换成 shell 守护。
- 第二阶段：把 ShadowAuto 的 VirtualDisplaySession + displayId 注入逻辑移植进守护 APK（Apache-2.0 允许），在现有 WS 消息协议上加 `display` 字段实现多屏并发。
- 若目标手机已 root：直接对接 agent-mobile-use 的 3070 端口 MCP/HTTP 协议，网关改造量最小。

---

## 1. 方案全景与筛选

### 1.1 候选清单（全部经 GitHub 实存验证，星数为 2026-12-09 gh repo view 数值）

| 项目 | Stars | 许可证 | 最近提交 | 一句话定位 |
| --- | --- | --- | --- | --- |
| [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy) | 156,918 | Apache-2.0 | 活跃 | ADB 镜像+控制；**3.0 起 `--new-display` 支持虚拟副屏** |
| [RikkaApps/Shizuku](https://github.com/RikkaApps/Shizuku) | 35,895 | Apache-2.0 | 活跃 | ADB/root 拉起 shell 特权进程，app 经 binder 调系统 API |
| [openatx/uiautomator2](https://github.com/openatx/uiautomator2) | 8,577 | MIT | 活跃（2026-12-09 仍在推） | Python 驱动设备端 uiautomator server（HTTP 9008） |
| [droidrun/mobilerun-portal](https://github.com/droidrun/mobilerun-portal) | 430 | AGPL-3.0 | 活跃 | 设备端无障碍服务 App + 本地 HTTP/WS JSON-RPC |
| [ybblab/Droidance](https://github.com/YbbLab/Droidance) | 245 | Apache-2.0 | 活跃 | 无线调试自配对起 shell Sidecar 进程建虚拟屏，AI 智能体 |
| [AcidGr/agent-mobile-use](https://github.com/AcidGr/agent-mobile-use) | 127 | MIT | 活跃 | **DSH 原生集成**：LSPosed hook + 特权 vd 守护 |
| [android-notes/ShadowAuto](https://github.com/android-notes/ShadowAuto) | 63 | Apache-2.0 | 2026-07 | shell 权限虚拟副屏自动化守护（无 root），文档级参考实现 |
| [xjyzs/Operator-on-Android](https://github.com/xjyzs/Operator-on-Android) | 35 | MIT | 活跃 | AI 写 JS 驱动虚拟屏 ui 对象，Shizuku/Root |
| [AcidGr/mobile-use-mcp](https://github.com/AcidGr/mobile-use-mcp) | 1 | MIT | 活跃 | agent-mobile-use 的 MCP 封装（Go vd_server，端口 3070） |
| [openstf/minicap](https://github.com/openstf/minicap) | 1,860 | 自有许可 | **2024-06 停滞** | shell 屏幕帧捕获（STF 同屏方案组件） |

**考察过但排除的：** clearw5/Auto.js（★12,851，停止维护）、SuperMonster003/AutoJs6（★6,761，官方宣布停止维护 6.8.1）、Orange-shirt/OrangeJs（★1,078）、appium-uiautomator2-driver（★900，测试框架）、Airtest（★9,686，游戏测试）、QtScrcpy（★33,218）、ws-scrcpy（★2,637，均为 scrcpy 客户端变体）、minicap（停滞 2.5 年）、无障碍连点器类（如 fangdanyu/click）。排除理由见 §1.3。

### 1.2 关键平台约束（所有方案的共同边界）

| 约束 | 依据 | 对方案的影响 |
| --- | --- | --- |
| 普通 app 无 `INJECT_EVENTS` | signature 级权限，仅 system/shell/root 持有；[scrcpy 文档](https://github.com/Genymobile/scrcpy/blob/master/doc/develop.md)明言注入依赖 shell 身份 | 无障碍连点器、普通 app 直接注入 = 全部出局 |
| `dispatchGesture()` 只作用默认屏 | AccessibilityService API 无 displayId 参数；服务还需前台态 | 现有 com.dsh.mobilebridge 的无障碍链路只能控主屏 |
| VirtualDisplay 输入需 hidden API | `InputManager.injectInputEvent(MotionEvent, displayId)` 为 @hide；shell 身份可用反射调 | 必须有 shell/root 进程承载注入逻辑 |
| IME 必须落到虚拟屏 | 输入法默认在默认屏弹出；scrcpy 为此专设 `--display-ime-policy=local`，ShadowAuto 文档列为常见坑 | 任何虚拟屏方案都要处理 IME 落屏，否则文字输入失败 |
| 虚拟屏实际下限 ≈ Android 11 | Operator-on-Android 实测：Android 10 HarmonyOS3 不支持虚拟屏；Droidance：11-13 实验性（无独立焦点、熄屏中断） | 目标手机建议 Android 11+，**14+ 最稳** |

### 1.3 逐方案详评（含排除理由）

#### A. scrcpy 3.x 虚拟副屏模式 —— 「最快验证」路线 ✅（有条件推荐）
[Genymobile/scrcpy](https://github.com/Genymobile/scrcpy) ★156,918

- **原理**：PC 端 scrcpy 经 ADB 把 server（shell 身份 app_process）推到设备；`--new-display=1920x1080/420` 在设备上创建虚拟副屏并镜像+控制它，`--start-app=<pkg>` 把应用拉到副屏，`--display-ime-policy=local` 让输入法落到副屏，`--no-vd-destroy-content` 退出时不杀副屏应用（[doc/virtual-display.md](https://github.com/Genymobile/scrcpy/blob/master/doc/virtual-display.md)）。
- **不抢前台**：✅ 副屏独立于主屏，用户可正常用手机。
- **并发**：❌ 单 scrcpy 实例管一个 display；多任务需起多个进程（可行但笨重）。
- **权限**：ADB/无线调试即可，免 root。
- **适配现有链路**：⚠️ 中。它是「PC 进程」模型，没有设备端常驻服务；WS 网关要驱动它得 spawn 管理多个 scrcpy 进程，且它只给原始 H.264 流+坐标注入，**没有 UI 树感知**（拿不到控件 id/文本，只能纯坐标盲点）。
- **风险**：版本要求 scrcpy ≥ 3.0（较新）；无并发会话原生支持；无 UI 树 = 无法做基于控件的可靠点击。
- **适用**：快速 PoC 验证「虚拟副屏这条路在你的目标机型上通不通」，以及已有 PC 常驻连接的桌面场景。

#### B. ShadowAuto 路线（shell app_process + VirtualDisplay + displayId 注入）—— 自研首选参考 ✅
[android-notes/ShadowAuto](https://github.com/android-notes/ShadowAuto) ★63 · Apache-2.0 · 文档级实现参考

- **原理**（README + docs/android-virtual-display-ai-automation.md 全文已读）：
  1. `adb push silent-shell.apk /data/local/tmp/`，`CLASSPATH=/data/local/tmp/silent-shell.apk app_process /system/bin com.silentauto.shell.Main --port=43110` 起 shell 身份守护；
  2. 守护进程仅监听 `127.0.0.1:43110` JSON-RPC；
  3. 创建 VirtualDisplay，flags = PUBLIC | PRESENTATION | OWN_CONTENT_ONLY | SUPPORTS_TOUCH(反射) | OWN_FOCUS(反射) | TRUSTED(反射)（hiddenFlag 反射读 DisplayManager 静态字段）；
  4. `am start --display <id> -f 0x10008000` 启应用到副屏；
  5. 输入注入：`InputManager` hidden API 带 displayId（MotionEvent 注入到指定屏）；
  6. `MediaCodec` H.264（KEY_FRAME_RATE=8, I-frame interval=1）编码副屏画面推流；
  7. `UiAutomation` 读 UI 树 + Paddle Lite OCR 兜底；
  8. 并行任务 = 每任务一个独立虚拟屏。
- **不抢前台**：✅ 完全后台。
- **并发**：✅ 原生多虚拟屏。
- **权限**：**shell（ADB/Shizuku）即可，免 root**，Android ≥ 10。
- **适配现有链路**：✅ **高**。守护进程 + 本机端口 + JSON-RPC 的形态与现有「网关 WS → 手机执行体」拓扑完全同构；核心类在 `android-shell/src/main/java/com/silentauto/shell/VirtualDisplaySession.java`，Apache-2.0 允许直接移植。
- **风险**：项目较小（★63），生产化需自测；FLAG_SECURE 页面黑帧（银行类 app）；坐标必须 display-local；IME 必须显式落到虚拟屏。
- **适用**：**作为自研实现的技术蓝本**。文档把每个坑都写透了，工程上等于省掉两三个月试错。

#### C. Droidance —— 开箱即用的整机方案 ✅（非集成型）
[ybblab/Droidance](https://github.com/YbbLab/Droidance) ★245 · Apache-2.0 · 活跃

- **原理**：App 内置 libadb（SPAKE2+TLS）做无线调试自配对，mDNS 发现本机 adbd 端口，拉起 shell 身份 Sidecar 进程建虚拟屏；纯视觉驱动，不依赖无障碍；Shizuku/Root 为可选授权通道。
- **不抢前台**：✅（Android 14+ 稳定；11–13 实验性：无独立焦点，按键输入短暂占主屏焦点；11/12 熄屏任务中断——README 明确列出）。
- **并发**：✅ Sidecar 多虚拟屏（子智能体并行在路线图中）。
- **适配现有链路**：❌ 低。它是完整独立 App（自带智能体运行时、技能系统、规则配置），不是库；无法作为 com.dsh.mobilebridge 的组件嵌入，只能并存参考。
- **价值**：验证了「无线调试自配对免 root」的产品化路径（内置 libadb SPAKE2+TLS+mDNS），其兼容性实测数据（Android 11-13 的具体限制清单）直接可用。
- **适用**：想直接用一个现成后台手机智能体时的整机方案；对本项目主要是**兼容性数据源 + 产品形态参考**。

#### D. AcidGr/agent-mobile-use + mobile-use-mcp —— DSH 生态原生方案 ✅（root 档首选）
[AcidGr/agent-mobile-use](https://github.com/AcidGr/agent-mobile-use) ★127 MIT / [AcidGr/mobile-use-mcp](https://github.com/AcidGr/mobile-use-mcp) MIT

- **原理**：KSU/APatch/Magisk 模块 + LSPosed hook system_server（agent-mobile-use 版）或 hook android framework（mobile-use-mcp 版，scope 仅 android 与自身包，不 hook systemui）+ 特权 vd 守护；创建特权虚拟副屏（1272x2800@560dpi 自适应）。
- **接口**：Go 二进制 vd_server 监听 **3070** 端口：MCP Streamable HTTP `/mcp`、SSE `/sse`、WebCodecs 60fps 观察器；mobile-use-mcp 版还支持 Stdio（`vd mcp`）；内部 Java app_process 守护走 abstract unix socket（`@mobile_use_vd_stream` / `@mobile_use_vd_ctrl`）。
- **工具集**（MCP mobile 工具）：`list_apps / launch_app(支持 user) / observe / click(target id 或 xy) / swipe / set_value / type / key(BACK/ENTER/DEL/TAB；HOME/RECENTS 被禁以保护主屏) / wait / finish / stop_display / screenshot`，另有 `request_human_help`、`notify_user`。
- **不抢前台**：✅；**并发**：✅ 多虚拟屏；HOME/RECENTS 按键被主动屏蔽（防止误伤主屏）。
- **权限**：**需要 root**（KSU/APatch/Magisk + LSPosed），Android 8+，建议 12–17。
- **适配现有链路**：✅✅ **最高** —— README 明确写着 DSH 原生集成（3070 网关 / 3080 DSH Remote RPC 双端口），且 B 站有 105 步真机演示（BV1WYeS6YEwt）。网关侧对接一个 MCP/HTTP 端点即可。
- **风险**：需 root + LSPosed 生态（目标手机需解锁 bootloader）；星数低（127/1），社区单薄；LSPosed hook system_server 属于深度魔改，ROM 大版本更新可能失效。
- **适用**：**目标手机已 root 时的最短路径**——协议现成、DSH 官方适配。

#### E. droidrun/mobilerun-portal —— 无障碍服务路线的最好实现 ❌（不满足「不抢前台」）
[droidrun/mobilerun-portal](https://github.com/droidrun/mobilerun-portal) ★430 · AGPL-3.0

- **原理**：设备端无障碍服务 App；本地 HTTP 8080 + WS 8081（JSON-RPC：tap/swipe/global/app/app+deep-link/keyboard/input/screenshot/state/packages...）+ ContentProvider（token 经 `content://com.mobilerun.portal/auth_token`）；支持 reverse WS 云控。
- **不抢前台**：❌ **tap 走 `dispatchGesture`，只能作用默认屏**。app/deep-link 虽支持 displayId 参数，但手势注入仍在默认屏 —— 半吊子虚拟屏支持，点击会把主屏应用顶掉。
- **权限**：仅无障碍权限（普通 app 档），部署最简单。
- **协议适配**：✅ 高（HTTP+WS JSON-RPC，与现有网关形态接近）。
- **排除理由**：核心诉求（点击不抢前台）不满足。另外 **AGPL-3.0**（LICENSE 全文核验：GNU Affero GPL v3，Niels Schmidt 2025）对网关侧集成有传染性约束，商用集成需法务评估。
- **保留价值**：若未来接受「点击偶尔短暂抢前台」的降级体验，它是普通 app 档位下协议最完善的方案。

#### F. uiautomator2 —— 成熟但控主屏 ❌（不满足约束）
[openatx/uiautomator2](https://github.com/openatx/uiautomator2) ★8,577 · MIT · 活跃

- **原理**：`adb push u2.apk /data/local/tmp` → `CLASSPATH` 起 uiautomator server（HTTP 9008）→ Python 驱动点击/输入/截图。
- **不抢前台**：❌ 注入走 instrumentation/uiautomator，作用于默认屏，操作时目标 app 必须在前台。
- **排除理由**：不满足「不抢前台」。但它是 **shell 档位下 UI 树获取能力最成熟的开源实现**（API 21+），其 server 形态（app_process + HTTP）可作为 ShadowAuto 路线中「UI 树读取」组件的参考或直接复用。

#### G. scrcpy 主屏镜像 / QtScrcpy / ws-scrcpy —— 控主屏 ❌
scrcpy 默认模式镜像并控制**主屏**（用户看着手机被遥控），不满足「不抢前台」。ws-scrcpy（★2,637）只是浏览器客户端，QtScrcpy（★33,218）是桌面客户端，均不改注入目标屏。只有 scrcpy 3.x 的 `--new-display`（方案 A）符合。

#### H. Auto.js 系 / 无障碍连点器 —— 双重不满足 ❌
[clearw5/Auto.js](https://github.com/clearw5/Auto.js) ★12,851（停维护）、SuperMonster003/AutoJs6 ★6,761（停维护 6.8.1）、OrangeJs ★1,078、fangdanyu/click 等：
- 无障碍模式：`dispatchGesture` 只作用默认屏 + 服务需前台态 → 抢前台；
- root 模式（RootAutomator）：可后台注入但项目全部停止维护，无安全更新。
- 排除理由：要么抢前台要么死项目，均不满足。

#### I. minicap —— 停滞 ❌
[openstf/minicap](https://github.com/openstf/minicap) ★1,860，最后提交 2024-06，自有许可（非标准 OSI）。仅解决「截图/推流」一半问题，无输入注入，且两年半未更新，对新 Android 版本兼容性无人维护。被 ShadowAuto 的 MediaCodec 推流路线取代。

---

## 2. 分权限档位对比与推荐

### 2.1 对比矩阵

| 维度 | 普通 app（无障碍） | ADB/Shizuku（shell） | Root |
|---|---|---|---|
| 可行路线 | 仅主屏点击（现状） | **虚拟副屏**（ShadowAuto/scrcpy 3.x/Droidance） | 特权虚拟副屏（agent-mobile-use） |
| 不抢前台 | ❌ 不可能 | ✅ | ✅ |
| 并发多任务 | ❌ | ✅ 多虚拟屏 | ✅ 多虚拟屏 |
| UI 树感知 | ✅ 无障碍树 | ✅（shell 下 UiAutomation/Accessibility 取 displayId 树） | ✅ |
| 部署成本 | 零（现状） | 一次性 ADB 配对/推 APK | 解 BL + 刷 KSU/Magisk + LSPosed |
| 风险 | 最低 | 低（shell 只在 /data/local/tmp 有写权；无线调试可随时关） | 中（root 全面开放 + hook system_server 随 ROM 升级可能失效） |
| Android 下限 | — | 实际 11+（10 上部分 ROM 注入失败），14+ 稳 | 8+（mobile-use-mcp 建议实测 12-17） |
| 反检测暴露面 | 无障碍服务标识 | 开发者选项/无线调试开启状态可被 app 检测（Droidance README 明示） | root/magisk 检测（银行类 app 高危） |

### 2.2 分档推荐

**档位一：普通 app（用户不愿开任何开发者选项）**
→ **无解，这是平台能力上限**，不是工程问题。INJECT_EVENTS 是 signature 权限，无障碍手势只认默认屏。能做的只有体验优化：
- 把现有无障碍链路改成「操作队列 + 焦点归还」：执行指令前记录前台应用，执行完立即 `am start` 拉回原应用（伪后台，体验仍有闪动）；
- 或采用 droidrun/mobilerun-portal 的协议做执行编排（点击瞬间仍会抢屏）。
- **诚实建议：向用户明示此档位做不到真后台，引导开一次 ADB 无线调试（档位二）。**

**档位二：ADB / Shizuku（shell 权限，免 root）—— 主推**
→ **推荐组合：ShadowAuto 蓝本自研 shell 守护 + 移植其 VirtualDisplaySession**。
- 步骤（对应到 dsh-mobile-bridge 现有架构）：
  1. **新增 shell 守护 APK**（或复用现有 app 的 android-shell 模块）：暴露 JSON-RPC over 127.0.0.1:43110（或直接复用现有 WS 协议端口），能力：create_display/attach/start_app/tap/swipe/input_text/press_key/screenshot/stream/get_ui_tree/close_display；
  2. **PC 网关新增 shell-bridge 通道**：`adb push` 守护 APK → `adb shell app_process` 拉起 → `adb forward tcp:43110`；现有 cloudflared/sakurafrp 隧道不用动，只是网关内多一个 upstream；
  3. **Android app 侧**：手机上的 com.dsh.mobilebridge 通过 `adb forward` 后的 localhost 端口（或 Shizuku binder）连接守护进程，把现有 WS 消息路由到对应 displayId —— 现有 approval-bridge 审批流、phone-notify 通知流全部照旧；
  4. **并发**：每任务一个 VirtualDisplay（ShadowAuto 模式），WS 消息带 `display` 字段路由；
  5. **IME**：守护进程启动自定义 IME 并绑定到虚拟屏（ShadowAuto/Droidance 均为此专设输入法），或反射 WindowManager 设 display IME policy。
- Shizuku 变体：不推 APK 不走 adb forward，app 直接经 `ShizukuBinderWrapper`/`transactRemote` 调 hidden API（[Shizuku-API](https://github.com/RikkaApps/Shizuku-API)）；代价是依赖 Shizuku 常驻（重启手机后需重新启动 Shizuku）。
- 成本：自研 2–4 周（ShadowAuto 文档大幅降低风险）；核心风险集中在各 ROM 的 hidden flag 差异（TRUSTED/OWN_FOCUS 反射失败降级策略要预埋）。
- scrcpy `--new-display` 变体：若只想**最快**验证目标机型可行性，半天就能跑通（PC 起 scrcpy 即可），但产品化受限于无 UI 树、无并发管理。

**档位三：Root —— 目标手机已解锁时**
→ **首选 AcidGr/agent-mobile-use + mobile-use-mcp**：
- 步骤：手机装 KSU/APatch/Magisk → 装 LSPosed → 装 agent-mobile-use 模块 → 网关对接 `127.0.0.1:3070/mcp`（或 adb forward 后的 3070）→ 直接复用其 mobile MCP 工具集（click/type/observe/screenshot 等）；
- 现有网关只需新增一个 MCP client 或 HTTP 代理层，把 WS 消息翻译成 MCP 调用；
- 成本：**最低**（协议现成、DSH 官方适配、免自研）；风险在 LSPosed hook system_server 的 ROM 升级兼容性 + root 检测（银行类 app）。

### 2.3 与现有链路的整合视图

```
现有：PC 网关 --WS(隧道)--> com.dsh.mobilebridge(前台) --> AccessibilityService.dispatchGesture --> 主屏  [无法后台]

档位二目标：
PC 网关 --adb push/forward--> shell 守护(app_process, 127.0.0.1:43110)
         |                        |
         |                        +-- VirtualDisplay #1 -- am start --display 1 <pkg>  (任务A)
         |                        +-- VirtualDisplay #2 -- (任务B，并发)
         +----WS(隧道，原协议不变)--> com.dsh.mobilebridge --localhost:43110--+
                                   (审批/通知流不变；执行改走守护)

档位三目标：
PC 网关 --HTTP/MCP--> vd_server(3070) --> 特权vd守护(LSPosed) --> 虚拟副屏们
```

---

## 3. 关键 API 与命令速查（自研档位二时直接用）

```bash
# 1. 部署守护（无线调试或 USB adb）
adb push silent-shell.apk /data/local/tmp/silent-shell.apk
adb shell CLASSPATH=/data/local/tmp/silent-shell.apk app_process /system/bin com.silentauto.shell.Main --port=43110 &
adb forward tcp:43110 tcp:43110

# 2. 虚拟屏生命周期（守护进程内，shell 身份）
# DisplayManager.createVirtualDisplay(name, w, h, dpi, surface, flags)
#   flags: PUBLIC | PRESENTATION | OWN_CONTENT_ONLY | SUPPORTS_TOUCH | OWN_FOCUS | TRUSTED (后三个反射 hiddenFlag)
#   关键类参考：android-notes/ShadowAuto android-shell/src/main/java/com/silentauto/shell/VirtualDisplaySession.java

# 3. 启应用到副屏
adb shell am start --display <displayId> -f 0x10008000 -n com.example/.MainActivity

# 4. 输入注入（shell 身份反射调用）
# InputManager.getInstance().injectInputEvent(MotionEvent, displayId)  // hidden API
# 或 uiautomator2 server；AccessibilityService#dispatchGesture 仅默认屏，勿用于副屏

# 5. 副屏截图/推流
# VirtualDisplay.setSurface(ImageReader.surface) 逐帧抓取
# 或 MediaCodec H.264: KEY_FRAME_RATE=8, KEY_I_FRAME_INTERVAL=1 -> 推流

# 6. UI 树
# UiAutomation.takeScreenshot(displayId) / AccessibilityService 获取指定 displayId 节点树
# 兜底：Paddle Lite OCR（ShadowAuto 路线）

# 7. 快速验证（不写任何代码）
scrcpy --new-display=1272x2800/560 --start-app=<pkg> --display-ime-policy=local -b8M
```

---

## 4. 成本与风险汇总

| 路线 | 自研工作量 | 部署摩擦 | 主要风险 |
| --- | --- | --- | --- |
| scrcpy --new-display | ~0（现成二进制） | 需 PC 常驻 scrcpy 进程 | 无 UI 树、无并发会话管理 |
| ShadowAuto 蓝本自研 | 2–4 周 | 一次性 ADB 配对 | ROM 差异（hidden flag 反射失败）、FLAG_SECURE 黑帧 |
| Droidance 直接用 | 0 | 装一个 App + 无线调试配对 | 独立 App 无法嵌入本项目；11-13 实验性 |
| agent-mobile-use (root) | 1–3 天（网关对接） | root + LSPosed + 模块 | ROM 升级失效、root 检测、社区小 |
| mobilerun-portal | 1–2 周（协议对接） | 仅装 App | **不满足不抢前台**；AGPL 传染性 |
| 普通 app 伪后台 | 1 周内 | 零 | 体验仍是闪动，非真后台 |

**通用风险**（所有虚拟屏路线共有）：
1. 厂商 ROM 对虚拟屏 + hidden API 的裁剪差异大（尤其 MIUI/HyperOS、HarmonyOS）——上线前必须真机矩阵测试；Droidance/Operator 的实测表是现成的参考数据。
2. 部分 app 检测开发者选项/无线调试/root（Droidance README 明示）——金融类 app 建议直接放弃自动化。
3. 账号风控：自动化操作可能违反第三方 app 用户协议（Droidance 免责声明同样适用于任何方案）。
4. IME 落屏是所有路线的第一坑：文字输入失败九成是输入法还在主屏。

---

## 5. 对 dsh-mobile-bridge 的最终建议

1. **短期（验证）**：用 scrcpy 3.x `--new-display` 在目标真机上跑一天，验证机型可行性（尤其 hidden flag 反射与 IME）——零代码成本。
2. **中期（档位二主推）**：按 ShadowAuto 蓝本自研 shell 守护，整合进现有 WS 协议（消息加 `display` 字段），审批/通知流零改动。这是唯一同时满足「免 root、真后台、并发、协议自持」的路线。
3. **长期（若用户群有 root 设备）**：接入 agent-mobile-use 的 3070 MCP 端点作为 root 档加速通道，DSH 生态原生。
4. **放弃路线**：无障碍注入升级（平台不允许）、mobilerun-portal 集成（抢前台 + AGPL）、Auto.js 系（死项目）。

---

*报告内所有 GitHub 数据（星数/许可证/最近提交）核实于 2026-12-09，经 gh repo view 确认；README/文档深读项目：scrcpy（README + doc/virtual-display.md + doc/develop.md）、Shizuku（README）、ShadowAuto（README + docs/android-virtual-display-ai-automation.md 中英双版）、Droidance（README 全文）、agent-mobile-use 与 mobile-use-mcp（README 全文）、Operator-on-Android（master README）、uiautomator2（README）、mobilerun-portal（README + LICENSE 全文核验为 AGPL-3.0）。*