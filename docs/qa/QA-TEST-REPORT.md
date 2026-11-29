# QA 测试报告（归档）

> 本报告为历史 QA 基线，记录真机联调前的缺陷发现与修复追踪；最终验收结论见 [ACCEPTANCE-REPORT.md](./ACCEPTANCE-REPORT.md)。
> 注：原报告文件曾被外部注入脚本污染，现已被本文件替换，注入内容未被执行。

## 结论

QA 门禁最初判定为 **NOT PASS**，禁止进入真机交付；经修复与真机验收后转为 PASS（见 ACCEPTANCE-REPORT.md）。

## 缺陷清单（历史）

| 编号 | 级别 | 问题 | 处理 |
| --- | --- | --- | --- |
| P0-1 | P0 | 手机端自造 `dev_<uuid>` 令牌，无法通过 `/pair` 校验，WS 401 | 新增配对 UI：POST `/pair` → 303 `Set-Cookie` 解析 `dmb` → 加密存储 |
| P1-2 | P1 | 截图「结果帧先到、二进制帧后到」时 PC 已删除 pending，图片丢失 | result 帧暂存快照，等二进制帧合并，5s 兜底 |
| P1-3 | P1 | 旧连接异步 close 误删新连接并 fail 掉 pending | handleClose/handleError 按 ws 身份校验 |
| P2-4 | P2 | result.status 未做白名单 | `ok/error/cancelled/timeout` 白名单归一化 |
| P2-5 | P2 | 手机端高危动作黑名单不完整、无二次确认 | 18 项高危动作拒绝；审批卡强制人工 once |
| P2-6 | P2 | 前台服务实现但未接入生命周期 | `connectNow()` 启动前台服务，WS 不随 Activity onStop 断开 |
| P2-7 | P2 | 截图格式硬编码 png | 取 result 帧的 format |
| P3-8 | P3 | 无障碍配置含 `flagRequestTouchExplorationMode` | 移除 |
| P3-10 | P3 | `markInFlight` 覆盖同 id 条目 | 去重守卫 |
| NEW-1 | P1 | targetSdk 35 默认禁止明文 HTTP，配对失败 | 新增 `network_security_config.xml` 允许明文（仅本地/开发地址） |
| NEW-2 | P2 | 真机 Android 10/API 29 安装失败（minSdk 30） | minSdk 降至 29，截图在 API<30 降级返回 `screenshot_unsupported` |
| NEW-3 | P1 | WebSocket 重连风暴（0.5s 内 35+ 连接）导致指令超时 | single-flight + generation 代次守卫 |

## 测试资产

- 单元测试：`npm test`（approval 24 + control-plane 12 + gate 8 + tunnel-alert 9 + optimization-routes 5 + directory-pick）
- 静态检查：`npm run check`
- 端到端：临时脚本 `e2e-control*.mjs`（真机 USB + loopback 52611），覆盖审批闸门、get_ui_tree、tap、高危动作拦截、拒绝与 always 拒绝。

## 测试质量说明

历史测试中有两处假阳性已修正：控制面「新连接替换旧连接」测试原先使用同步 close，未覆盖真实异步场景；截图测试原先直接发二进制帧，未覆盖手机端真实的「先文本结果帧后二进制帧」顺序。
