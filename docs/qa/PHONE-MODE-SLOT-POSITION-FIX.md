# 手机模式图标位置修正：从 DOM 硬塞改为宿主 slot 工具行注册

> 日期：2026-11-28 | 性质：按用户 m07885 反馈修正 | 未做 git commit

## 0. 结论

用户反馈上一版把「手机模式」图标放在了输入框内左下角的独立位置，而不是插件工具那一栏（如 Windows-MCP「AI 控制电脑」所在的工具栏）。已修正：图标改为通过宿主 `conversation.input.left` **slot 注册**，与 Windows-MCP 完全同栏、同机制。真机验证通过。

## 1. 根因

- 上一版 `installPhoneModeToggle()` 用 `MutationObserver` + `composer.parentElement.appendChild()` 把按钮硬塞进 composer 容器 → 落在输入框内左下角，不是插件工具行。
- Windows-MCP 的做法是客户端 module（`window.__ModuleLoader__.load` + `exports.inject=['slots']`）用 `ctx.slots.inject('conversation.input.left', () => ctx.slots.register(...))` 注册 React 组件。本插件 client.js **本来就是同样的 ModuleLoader module**，已注册 `shell.overlay` / `settings.section`，所以只需把图标也走 slot 注册即可。

## 2. 改动文件

- `client.js`
  - 移除 `installPhoneModeToggle()`（DOM MutationObserver 硬塞）及其 `apply()` 调用。
  - 新增 React 组件 `PhoneModeToggle()`：`react.useState` 管模式状态、`useEffect` 启动时 GET `/phone-control/mode` 同步、点击 POST 切换并弹 toast；图标 `<button class="dmb-phone-mode">📱</button>`。
  - `apply()` 的 registrations 新增一条：`['conversation.input.left', { name:'conversation.input.left', id:'dsh-mobile-bridge-phone-mode', order:26, label:()=>T.phoneModeBtn }, PhoneModeToggle]`。
  - toast 逻辑抽为模块级 `showPhoneModeToast()`；CSS `.dmb-phone-mode` / `.dmb-phone-toast` 保留，注释更新为 slot 机制说明。
- `test/static-contracts.test.mjs`：C13 改写为断言 slot 注册（`conversation.input.left` + `dsh-mobile-bridge-phone-mode` + `PhoneModeToggle` + `/phone-control/mode` + toast），并 `doesNotMatch` 旧 `installPhoneModeToggle` / DOM 插入 / 提示词插入。

## 3. 验证

- `npm test` exit 0（静态契约 13 项含 C13、C14，其余全部套件）；`npm run check` exit 0；`node --check client.js` exit 0。
- 真实 host（PID 7760，端口 51941）：`plugin_manager` 对 `include:dsh-mobile-bridge` 禁用→启用重建 fiber，`/control/status`、`/phone-control/tool`、`/phone-control/mode`、`/phone-profile.json` 全 200。
- 真机 HONOR KKG-AN00 / Android 10 / YXDBB20902201027：
  1. 图标出现在**工具行**（显示器/Windows-MCP 图标旁边），截图 `ux/slot-check5.png`，不再是输入框内左下角。
  2. 单个渲染（截图中仅一个 📱 图标）。
  3. 点击弹 toast「已切回电脑模式」，截图 `ux/slot-tap.png`。
  4. 后端模式状态 `true → false` 往返正确（GET 确认）；随后恢复为 `true`。
- 验证期间临时冻结了会抢前台的 Boss直聘，验证后已 `pm enable` 恢复。

## 4. 保留约束

- 只改触发入口的呈现位置，模式切换逻辑、后端路由、systemPrompt 按模式引导、审批门与 phone_control 工具链均未变。
- 倒计时超时自动放行（上一改造）保持不变。
