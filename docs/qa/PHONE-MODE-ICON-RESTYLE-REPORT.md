# 手机模式图标改版报告

日期：2026-11-29
需求（m10233，原文）：「底部的图标太违和了，请你把它改成和那个嗯WINDOWS mcp一样的黑白简洁图标，并且在左侧添加一个启用的状态，圆点表示红的代表未启用，绿的代表切到了手机模式」

## 一、改动前的问题

手机模式图标是一个蓝色 emoji 📱 + 蓝紫色填充圆角方块，和工具行里其他图标（Windows MCP 的黑白线性 pill）风格明显不一致；而且没有任何状态指示，用户看不出当前是电脑模式还是手机模式。

## 二、参考标准

Windows MCP 的 Computer Use pill（`C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-windows-mcp\lib\client.js`）：
- CSS（:68-98）：无边框透明底、灰色文字、6px 状态圆点（灰/绿）、hover 灰底、窄屏隐藏文字标签；
- 图标（:263-282）：16×16 `viewBox`，`stroke=currentColor`、`strokeWidth=1.4` 的线性 SVG；
- 组件（:430-478）：圆点 + 图标 + 文字三段结构。

## 三、改动内容（PC 插件侧）

改动文件：`client.js`、`test/static-contracts.test.mjs`（未动 Android 端、未动宿主）。

1. **CSS 重写**（client.js:652-674）：
   - 移除旧的蓝紫填充方块（`border:1px solid #cfd6e6` / `background:#f6f7fb` / `data-on` 蓝紫高亮）；
   - 改为无边框透明底 pill，复用宿主的 CSS 变量（`--dsw-alias-label-secondary`、`--dsw-radius-sm`、`--dsw-alias-interactive-bg-hover`），带 fallback 保证老宿主不失效；
   - 新增 `.dmb-phone-dot`：6px 圆点，**红**（`#e5484d`）= 未启用/电脑模式，**绿**（`#30a46c`）= 手机模式（带 22% 光晕），切换有 0.18s 过渡；
   - 新增 `.dmb-phone-icon`：14×14 线性图标；窄屏（≤860px）隐藏文字标签，与 Windows MCP 一致。
2. **新增 `phoneIcon()`**（client.js:2924 附近）：16×16 线性手机 SVG（机身圆角矩形 + 听筒 + 底部横线），描边风格与 Windows MCP 的 `screenIcon()` 完全一致。
3. **重写 `PhoneModeToggle()` 渲染**：结构改为「状态圆点 + SVG 图标 + 文字标签」，改用 `role="switch"` / `aria-checked`，title 按状态提示「当前在手机上执行 / 点击切到手机」；切换逻辑（GET/POST `/phone-control/mode` + toast）不变。
4. **静态契约 C13 强化**（test/static-contracts.test.mjs:168-198）：新增断言圆点、SVG、红/绿配色存在，且 emoji `📱` 与旧蓝紫边框已移除。

## 四、验证结果

| 项 | 结果 |
|---|---|
| `node --check client.js` | 通过 |
| `npm test` | 全绿（含 C13/C19） |
| `npm run check` | 通过 |
| 插件禁用→启用重载 | `application: applied` |
| 真机 YXDBB20902201027（Android10）显示 | 红点 + 线性手机图标，与旁边 Windows MCP 绿点+显示器图标风格一致 |
| 点击切换 | 红点→绿点，toast「已切换到手机模式」正确弹出 |
| 后端状态回读 | 切换后 GET `/phone-control/mode` 一致；验证后已恢复 `enabled=false`（原状态） |

截图存 `D:\AgentHome\temp\opencode\ux\uireview\`：`22-loaded.png`（新图标首次生效）、`22-icon-zoom.png`、`24-dot-zoom.png`（绿色）、`26-both-icons.png`（两个图标对比放大图）。

说明：真机窄屏下文字标签按设计隐藏，只显示圆点 + 图标，与 Windows MCP 在窄屏的表现一致。

未做 git commit（沿用项目一贯做法）。
