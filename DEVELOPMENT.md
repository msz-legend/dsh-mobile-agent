# 开发指南（最小版）

本文件只覆盖「把仓库跑起来、改代码、跑测试、打包 Android」。产品使用说明见 [README.md](./README.md)。

## 1. 环境

| 依赖 | 版本 | 说明 |
| --- | --- | --- |
| Node.js | ≥ 22 | 插件宿主运行时 |
| DSH Desktop | ≥ 0.1.0 | 插件宿主（本仓库是插件，不能独立运行） |
| JDK | 21 | 仅 Android 构建 |
| Android SDK | 35 | 仅 Android 构建；设置 `ANDROID_HOME` |

## 2. 安装依赖

```sh
node scripts/install-deps.mjs              # Windows: scripts\install-deps.bat
node scripts/install-deps.mjs --check-only # 只检查，不改动
```

运行时只依赖 `ws` 与 `qrcode`。等价手工命令：`npm install ws qrcode`。cloudflared / frpc / Tailscale 为可选外部工具，脚本只提示不强装。

## 3. 加载插件

```
plugin_manager action=install_bundle target=<本仓库绝对路径>
```

重启 Desktop 后插件生效；默认 `tunnelEnabled: false`，先走局域网。配置写入 `~/.dsh/dsh-mobile-bridge/`（`storeDir` 可覆盖）。开发调试时先看该目录下的 `agent-router.json`、`app-memory/skills.json` 与设备配对文件。

## 4. 测试

```sh
node --test test/*.test.mjs
```

变更 Agent 路由表、审批闸门、手机控制、配置路由后必须跑全量回归。测试全部为本地单元测试，不需要真机。

## 5. 目录速览

```
index.js                        插件入口：注册 works / 工具 / 边缘网关
client.js                       Web 设置页脚本（binding / channels / approval / agent-route）
lib/routes.js                   回环 HTTP 管理路由（loopback-only）
lib/agent-router.js             Agent 路由表：名单 / 规则 / 关键词匹配 / 落盘
lib/register-agent-route-tool.js 把 agent_route 工具注册给会话 Agent
lib/phone-control.js / plan-runner.js / flow-runner.js  手机原子能力 / 规划执行
lib/app-memory-store.js / skill-store.js / skill-runner.js / verify-loop.js  配方学习与重放
lib/edge.js / channels.js / tunnel.js / pairing.js / binding.js  网关 / 通道 / 配对 / 凭据
lib/approval-bridge.js / phone-notify.js / phone-mode-store.js  审批 / 通知 / 手机模式
android/                        Android APP 源码（com.dsh.mobile.agent）
test/                           node:test 回归用例
scripts/                        依赖安装与本地工具
```

关键约束：

- 管理路由一律 **loopback-only**，不要挂到公网；公网入口只经 `edge.js` 的绑定令牌闸门。
- 设备令牌 / 绑定密码 / 隧道 token 只落本机 0600 文件；禁止写进仓库、日志或提示词。
- 高危动作（解锁 / 关机 / 恢复出厂 / 清除数据 / 支付 / 删除）走双层黑名单，不可自动放行。
- 新增 API 时同步补 `test/` 用例；不要在本目录提交个人 MD / 截图 / 设备日志（见 `.gitignore`）。

## 6. Android 构建

```sh
cd android
./gradlew assembleDebug          # Windows: gradlew.bat assembleDebug
```

产物：`android/app/build/outputs/apk/debug/`。签名 release 用项目自签名密钥， keystore 仅本地保管，不入库。

## 7. 提交前检查

1. `node --test test/*.test.mjs` 全绿。
2. `git status --short` 只出现本次相关文件；个人 MD / 截图 / 日志不要 `git add`。
3. 不在文档 / 代码里写真实 token、密码、手机号、设备 ID（用占位符举例）。
4. 提交信息用 Conventional Commits（`feat:` / `fix:` / `docs:`），一提交一目的。
