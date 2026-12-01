# 连接修复脚本使用说明

`scripts/repair-connection.ps1` 把「手机连不上」的排查/修复流程固化成可重复执行的脚本。

## 它做什么

1. 检查 `Cloudflared` Windows 服务的命令行；如果没有 `--protocol http2`，补上。
   - WARP 会劫持 QUIC，导致隧道反复掉线，手机侧报 `Error 1033`。
2. 重启服务并请求公网入口，返回 `200`–`399` 才算成功。
   - 失败会把服务命令**自动回滚**到原值并重启。
3. 推导当前 LAN 通道地址；如果桌面通道 API 可用（未被宿主登录拦住），向在线手机下发 `switch_channel`。
   - 手机当前保存旧 IP 时会 `net::ERR_CONNECTION_TIMED_OUT`。
   - API 需要宿主 owner cookie，脚本不读取凭证；401 时打印重新配对指引，深链会带上当前地址。
4. 报告 WARP / Tailscale / WLAN MAC+IP 状态，提示需要人工完成的路由器静态绑定和 Tailscale 登录。

## 它不做什么

- 不读取、打印或改写隧道 token 内容，只处理服务命令行里的**文件路径**。
- 不自动关闭 WARP（http2 通常已足够；仍失败时手动 `warp-cli disconnect` 后复跑）。
- 不自动登录 Tailscale（需要浏览器交互）。
- 不修改路由器 DHCP 配置，只打印应绑定的 `MAC -> IP`。
- 不带 `-Apply` 时**全部只读**，不会改服务、不会重启、不会下发通道。

## 用法

在仓库根目录用 PowerShell 执行：

```powershell
# 1. 纯逻辑自检（不碰系统）
pwsh -File scripts/repair-connection.ps1 -SelfTest

# 2. 只读检查：看现状和将要做的改动
pwsh -File scripts/repair-connection.ps1

# 3. 真正修复（需要管理员权限）
pwsh -File scripts/repair-connection.ps1 -Apply
```

可选参数：

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `-PublicUrl` | `https://dshmobile.dpdns.org/` | 要验证的公网入口 |
| `-EdgePort` | `8787` | 本机 edge 端口 |
| `-Attempts` | `6` | 公网探测次数 |
| `-DelaySeconds` | `3` | 探测间隔（秒） |

## 回滚与备份

- 修改服务前会把原 `binPath` 写到 `%ProgramData%\dsh-mobile-bridge-repair\cloudflared-binpath-<时间戳>.txt`。
- 验证失败或异常时，脚本自动恢复原命令并重启服务。
- 需要完全手工回滚时，把备份文件里的整行作为 `binPath` 重新设置即可。

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 主通道验证通过 |
| 1 | 执行/回滚失败，或公网仍不可用 |
| 2 | 前置条件不满足（非管理员且带 `-Apply`、服务不存在、参数非法） |

## 仍需要人操作的三步

1. 路由器 DHCP 静态绑定：把脚本打印的 WLAN MAC 固定到当前 LAN IP。
2. Tailscale：`tailscale login` 完成浏览器认证，恢复备用通道。
3. 手机：如果 `switch_channel` 显示 `sent=0`，打开桌面设置页刷新配对二维码，用手机重新扫一次。
