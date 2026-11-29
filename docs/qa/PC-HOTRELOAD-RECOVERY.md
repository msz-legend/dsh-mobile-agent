# PC 端插件消失 / 配置页与配对二维码不显示：最终解决方案

> 日期：2026-11-28　|　性质：故障恢复记录（非代码缺陷）　|　验证：本机实测通过

## 0. 一句话结论

**插件代码没问题，问题是运行中的 DSH host 没有加载插件 fiber；用官方 `plugin_manager` 对 `include:dsh-mobile-bridge` 做一次「禁用→启用」即可原地重建 fiber、立刻恢复全部路由与 8787 网关，无需重启 host。**

## 1. 故障现象

- PC 端「手机分身」配置卡片不显示，无法生成配对二维码。
- 插件端口 8787 无监听；Web GUI 上 `/plugins/dsh-mobile-bridge/*` 全部 404。
- APP 端 WebView 显示 `net::ERR_EMPTY_RESPONSE`，会话列表 / 模型选择 / 底侧插件栏都不加载。

## 2. 根因（已确认，非代码缺陷）

| 检查项 | 结果 | 说明 |
|---|---|---|
| 磁盘代码 `node --check index.js` | exit 0 | 语法正常 |
| 真实 cordis ctx 下 `apply()`（coldstart-probe3.cjs） | `APPLY_OK`，不抛错 | 加载期无缺陷 |
| `npm test` / `npm run check` | 全绿 | 逻辑正常 |
| `plugin_manager list_bundles` | `dsh-mobile-bridge v0.6.1 enabled=true installed=true` | 配置已启用 |
| profile `package.json` | link 指向工作区，`bundles` 含 dsh-mobile-bridge | 安装正常 |
| profile 主 `cordis.patch.yml` | 无 dsh-mobile-bridge 行（正常，靠插件自带 bundle patch 的 `- insert:`） | fiber 来源 |
| 运行日志 | `Error: HMR is disposed` | **HMR 热重载服务已失效** |

结论：插件 fiber 依赖 bundle patch 被合并进运行 ctx。旧 host 靠我手动改 `cordis.patch.yml` 触发 HMR reconcile 才建立 fiber；HMR 失效后，冷启动与手动 append 注释都不再触发合并 → fiber 从未创建 → apply() 从未被调用 → 路由 404、8787 无监听。**这是运行态加载问题，不是代码或配置错误。**

## 3. 最终解决方式（照做即可，30 秒完成）

用官方 `plugin_manager` 工具对插件做一次「禁用→启用」，强制 loader 重建 fiber：

```
第 1 步：plugin_manager(action=set_plugin, target="include:dsh-mobile-bridge", enabled=false)
        → 期望 {"application":"applied","changed":true}

第 2 步：plugin_manager(action=set_plugin, target="include:dsh-mobile-bridge", enabled=true)
        → 期望 {"application":"applied","changed":true}
```

> 关键点：target 必须用 `include:dsh-mobile-bridge`（来自 list_bundles 的 row `entryId`），不是 `dsh-mobile-bridge`（会报 unknown-plugin）。
> 旧会话里此操作报 `EPERM ... rename cordis.patch.yml.<hash>.tmp` 是当时的文件沙箱限制；在 danger-full-access 会话下已正常。

## 4. 恢复后验证（本机实测全部通过）

```
# 端口：8787 重新监听
Get-NetTCPConnection -LocalPort 8787 -State Listen   # => pid = host

# 插件路由（Web GUI 端口，本次为 51941；端口每次重启会变，以会话提示为准）
GET /plugins/dsh-mobile-bridge/control/status   => 200
GET /plugins/dsh-mobile-bridge/phone-control/tool => 200
GET /plugins/dsh-mobile-bridge/pairing.json      => 200 (ok, password, qrDataUrl, pairUrl, publicBase)
GET /plugins/dsh-mobile-bridge/overview          => 200
GET /plugins/dsh-mobile-bridge/status            => 200
GET /plugins/dsh-mobile-bridge/devices.json      => 200
POST /plugins/dsh-mobile-bridge/quick-link {}    => 200 (code, deepLink, qrDataUrl)
```

`pairing.json` 返回 6 位配对密码 + 二维码 + 深链；`quick-link` 返回一次性连接码二维码。PC 端配置页与配对二维码功能完整恢复。

## 5. 如果第 3 步不生效的兜底（按顺序）

1. 确认当前 Web GUI 端口（每次重启会变，见会话系统提示的 URL），所有探测用该端口。
2. 再执行一次「禁用→启用」，中间间隔 2 秒。
3. 仍不行才考虑重启 DSH：托盘图标**完全退出**（不是关窗口），确认无 `DeepSeek Harness.exe` 残留，再重新启动。冷启动会重新走 bundle patch 合并。
   - 注意：重启会中断当前 agent 会话，且本次实测**无需重启**，仅禁用→启用即可。

## 6. 附带说明

- APP 端的会话列表 / 模型选择 / 底侧插件栏加载依赖同一 host 的 8787 网关；网关恢复后这些组件随之正常（另见 `APP-FEATURE-PARITY-REPORT.md` 中已修复的 `Promise.withResolvers` polyfill 问题）。
- 端口对照：旧 host 52611/52038 均已不存在；本次 host 端口 51941（PID 7760）。请以当前会话提示的 Web GUI URL 为准，不要硬编码端口。
- 未做任何 git commit。
