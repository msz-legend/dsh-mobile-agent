# dsh-mobile-agent 体验优化收敛 — solution-design（2026-12-22 起）

目标：把 2026-12-22 体验审查的 32 项优化点（P0×7 / P1×13 / P2×12）全部开发、测试、收敛。
状态标记：[Gate2] 设计定稿 / [Build] 实测回填 / [Gate3] 冻结。

## 总体设计（[Gate2]）

四个文件不相交的切片并行开发，orchestrator（root agent）集成、逐切片提交、最终 bump 0.8.13：

- **Slice A · Web 客户端**：只改 `client.js`。
- **Slice B · Android APP**：只改 `android/app/src/**`。
- **Slice C · 网关**：只改 `index.js`、`lib/*.js`（含新增 lib 文件时同步 package.json check 脚本；package.json 其余字段归 orchestrator）。
- **Slice D · CI/文档/仓库**：只改 `.github/workflows/ci.yml`、`README*.md`、`DEVELOPMENT.md`、过时文档标注、根目录归档移动。

验收谓词（全部满足才算收敛）：
1. `node --test "test/*.test.mjs"` 全绿（基线 397 + 新增回归测试）；
2. `npm run check` 全绿；
3. `gradlew :app:assembleDebug` + Android 单测绿；
4. 32 项每项：已实现，或显式标注「已知限界 + 原因」；
5. 每切片独立原子 commit（本地，不 push），git status 最终干净；
6. 高危审批超时 fail-closed 有回归测试兜底。

## 跨切片契约（只定义一次，后文只引用）[Gate2]

- **C1 `timeoutOutcome`**：approval-bridge 在审批请求载荷增加 `timeoutOutcome: 'allow' | 'reject'`（高危=EXECUTE/WRITE/手机 C3 级 → 'reject'，其余 'allow'）。client.js 卡片文案、倒计时、SSE feed 均读取该字段，不再自行猜测。C 产出，A 消费。
- **C2 日志路由**：C 提供 `GET <prefix>/logs/tail.json`（loopback-only，返回最近 N 行网关日志）；A 在设置面板加「查看网关日志」入口。C 产出，A 消费。
- **C3 Service Worker**：C 提供 `GET <prefix>/sw.js`（最小 SW：静态壳缓存 + offline 兜底页）；A 端注册。C 产出，A 消费。
- **C4 decide 错误**：409 响应增加 `friendly` 中/英文消息字段（如 already-settled →「该审批已被处理（可能已超时自动放行/拒绝）」）；A 优先显示 friendly。
- **C5 自动结算通知**：审批超时结算（无论放行还是拒绝）时经 phone-notify 推 kind:'system' 通知附工具名。仅 C。

## 关键选择 + 被否决的备选（[Gate2]）

1. **高危审批超时改自动拒绝**（用户 2026-12-22 拍板）。否决「只补通知不改语义」：用户明确选择更强安全语义；README/设置文案同步改。风险分级复用现有闸门（always.js noAlways / plan-c2-gate / phase-policy 的高危集合），不新造名单。
2. **Android confirm 失效用 onJsConfirm 原生对话框**（对齐既有 onJsAlert 模式，10 处调用点零改动）。否决「全量改应用内卡片式确认」：改动面大，本轮收敛不动 UI 骨架，留待后续打磨轮。
3. **网关日志落盘** `storeDir/logs/bridge.log`，2MB×3 轮转。否决「维持 console-only」：用户报障不可自查是 P1 静默失败主题的根。
4. **审批通知分槽**按 PC 下发的 notificationId/sessionId。否决「固定槽+角标」：Android 通知直达是核心卖点，覆盖即丢不可接受。
5. **根目录归档**移至仓库外 `D:\AI-Agent-Projects\_dsh-mobile-agent-archive\`（用户拍板全部移出，含个人文档）。否决「仓库内 docs/qa 归档」：不增仓库负担。只移 git 未跟踪且不被 tracked 源引用的文件，存疑即留并报告。
6. **CI 跑全量 node --test**。否决「维持单文件 CI」：80 个入库测试 79 个无回归把关，收外部 PR 无门禁。
7. **PWA 最小 SW**（壳缓存 + offline 页）。否决「完整离线应用」：产品本质在线依赖（桌面网关），离线壳足够消除断网白屏。

## 假设

- [assumption] 本机具备 JDK21 + Android SDK35，可 gradle 构建（RELEASE-READINESS 有历史成功记录）。
- [assumption] 本轮无真机连线：Android 验证 = assembleDebug + 单测，真机回归留待下次连线（已知限界）。
- [assumption] 测试基线 397/397 绿（2026-12-22 实测）。
- [to verify @ integration] client.js 改动后静态契约测试（C1–C39）仍绿；仅允许为反映**有意变更**调整契约断言。

## Build 实测回填

（随切片完成追加 file:line 证据）

## 冻结与已知限界

（Gate3 填写）
