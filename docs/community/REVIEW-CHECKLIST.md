# DSH Mobile Agent · 发布审核清单

> 本清单供发布前一次性核对。
> 核验时间：2026-11-29 · 核验方式：脚本自动扫描仓库文件 + 人工复核文案。
> **审核决断（用户 2026-11-29）**：①README 不加截图，只保留 logo；②三平台文案全部通过，开始发布。

---

## 1. 三语 README 一致性

| 检查项 | 中文 | English | 日本語 |
|---|---|---|---|
| 行数 | 163 | 163 | 163 |
| Logo 引用（icon.svg） | ✅ | ✅ | ✅ |
| 无截图引用（按用户要求移除） | ✅ | ✅ | ✅ |
| 新项目名 DSH Mobile Agent | ✅ | ✅ | ✅ |
| Apache License 2.0 标注 | ✅ | ✅ | ✅ |
| Star 呼吁 | ✅ | ✅ | ✅ |
| 安装说明 | ✅ | ✅ | ✅ |

三语结构逐节对齐：顶部徽章（仅 logo）→ 三大机制（Agent 操作手机 / AppMemory 自学习 / 双通道）→ 快速开始 → 配置 → 安全 → FAQ → 目录 → License → Star 呼吁。

> 按用户决断，README 中的「效果一览」截图区已整体移除，只保留顶部的 `icon.svg` logo。截图文件仍留在仓库 `docs/screenshots/`，供社区文案发布配图取用。

## 2. LICENSE 与 NOTICE

| 检查项 | 结果 |
|---|---|
| Apache License 2.0 正文 | ✅ |
| NOTICE 文件 | ✅ |
| 旧 MIT 署名/删库条款已移除 | ✅ |
| 已同步新项目名 | ✅ |
| 无旧名称残留 | ✅ |

## 3. 发布配图素材（供三平台社区文案使用，与 README 无关）

| 素材 | 文件 | 状态 |
|---|---|---|
| 封面 | `docs/screenshots/cover.png` | ✅ |
| 配对 | `docs/screenshots/06-m-pairing.png` | ✅ |
| 流式输出 | `docs/screenshots/07-m-streaming.png` | ✅ |
| 审批卡 | `docs/screenshots/08-m-approval.png` | ✅ |
| 桌面设置 | `docs/screenshots/09-desktop-bridge-settings.png` | ✅ |
| 设备画像 | `docs/screenshots/13-device-profile.png` | ✅（新采，新 logo） |
| 会话主页 | `docs/screenshots/01-home.png` | ✅（新采，新 logo） |

## 4. 三平台社区文案（已审核通过）

| 平台 | 检查项 | 结果 |
|---|---|---|
| 小红书 | 标题候选 + 正文 + 话题标签 + 6 图方案 | ✅ 119 行审核稿内 |
| TrendShift | one-line pitch + 技术正文 + 4 图方案 | ✅ |
| dsh 插件广场 | 标题 + 简介 + 功能列表 + 5 图方案 | ✅ |

审核稿位置：`docs/community/COMMUNITY-COPY-DRAFT.md`

---

## 审核结论

用户已决断：README 只留 logo、文案全部通过，进入浏览器发布阶段。发布完成后逐平台汇报结果（成功/失败、帖子链接）。
