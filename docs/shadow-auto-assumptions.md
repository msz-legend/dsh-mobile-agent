# ShadowAuto 路线落地 —— 需求澄清与假设清单

> 状态：**待确认**（交互提问两次超时，按假设模式推进；有偏差请现在指出，改方向现在最便宜）
> 日期：2026-12-09 · 基于 docs/research-background-phone-control.md 的档位二推荐

## Assumptions（每条附依据）

### A1. 守护载体 = 独立 shell 守护 APK 模块
- 依据：scrcpy 同款「连接时推送 + hash 校验」模式；ShadowAuto 原型即此形态（CLASSPATH=/data/local/tmp/silent-shell.apk app_process）。
- 影响：几十 KB 小 dex、无 androidx 依赖、app_process 启动快；每次连接自动推最新版，协议版本永不错配。备选（复用主 APK 作 CLASSPATH）被否：dex 重、启动慢、手机 App 未更新时协议错版本难排查。

### A2. 授权与拉起通道 = PC 端 ADB 无线调试
- 依据：与现有「PC 网关中心化」架构一致；无需用户安装第三方 App。
- 影响：网关自动完成 adb connect → push → app_process 拉起 → adb forward tcp:43110；用户只需开一次无线调试并配对。备选（Shizuku 手机本地拉起）被否：多一个外部依赖、重启后需重新启动 Shizuku，首装门槛反而更高。

### A3. 通信拓扑 = 手机 App 桥接守护进程
- 依据：复用现有 WS 隧道、鉴权与 approval-bridge/phone-notify 流程，PC 侧零改动。
- 影响：App 内连 127.0.0.1:43110，把 WS 消息按 display 字段路由到守护。备选（PC 经 adb forward 直连）被否：绕过现有隧道与鉴权，断连恢复逻辑要写两份。

### A4. MVP 范围 = 单虚拟屏五件套
- 依据：先跑通 hidden flag 反射（TRUSTED/OWN_FOCUS）与 IME 落屏两个最大风险点；并发与推流是风险叠加项，二阶段再做。
- 影响：tap/swipe/type/press_key/screenshot/ui_tree + 协议预留 displayId 字段；约 2 周真机可验。备选（直接多屏并发 + H.264 推流）被否：三块高风险同时叠加，首验证周期可能拖到 4-6 周。

### A5. Android 版本下限 = 11，14+ 为稳定支持档
- 依据：Operator-on-Android 实测 Android 10/HarmonyOS3 不支持虚拟屏；Droidance 实测 11-13 实验性（无独立焦点、熄屏中断）。
- 影响：App 内版本检测：<11 提示不支持；11-13 功能可用但 UI 标注「实验性」；14+ 全量支持。

## 明确不做（Non-goals，本期）

- **不做 H.264 实时推流**（MediaCodec 编码链路）——截图按需取帧已够 MVP 验证；二阶段再评估。
- **不做 root/LSPosed 档适配**——agent-mobile-use 路线独立演进，不在本守护范围。
- **不做 iOS/鸿蒙NEXT**——虚拟屏 API 依赖 Android framework。

## 失败路径（预埋降级）

- **hidden flag 反射失败**（ROM 裁剪 DisplayManager 静态字段）：降级为 PUBLIC|PRESENTATION|OWN_CONTENT_ONLY 基础 flags 组合继续创建副屏；若创建仍失败，向网关返回结构化错误（rom_check_failed + 设备指纹），MVP 验收不受影响——失败本身是有效的兼容性数据。
- **IME 无法落虚拟屏**：文字输入降级为剪贴板 + 粘贴注入（ROOT 档不行、shell 档 clipboard access 受限则再降级为逐字符 keyevent，仅支持 ASCII），并在文档标注限制。

## 待用户确认的开放点

1. 四个默认决策（A1-A4）是否接受？任意一条有异议，改方向现在最便宜。
2. 目标真机的品牌/ROM 与 Android 版本？（决定兼容性矩阵第一优先级）
3. 守护进程监听端口沿用 ShadowAuto 的 43110 还是复用项目现有端口段？（默认：43110，避开现有 3070/3080）
