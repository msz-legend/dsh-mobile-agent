# 开发指南（最小版）

本文件只覆盖「把仓库跑起来、改代码、跑测试、打包 Android」。产品使用说明见 [README.md](./README.md)。

## 1. 环境

| 依赖 | 版本 | 说明 |
| --- | --- | --- |
| Node.js | ≥ 22 | 插件宿主运行时 |
| DSH Desktop | ≥ 0.2.3 | 插件宿主（本仓库是插件，不能独立运行；0.2.3 起 HTTP 路由需声明准入档位） |
| JDK | 21 | 仅 Android 构建 |
| Android SDK | 35 | 仅 Android 构建；设置 `ANDROID_HOME` |

## 2. 安装依赖

```sh
node scripts/install-deps.mjs              # Windows: scripts\install-deps.bat
node scripts/install-deps.mjs --check-only # 只检查，不改动
```

运行时依赖以 `package.json` 的 `dependencies` 为准（`ws` / `qrcode` / `yaml`）。等价手工命令：`npm install ws qrcode yaml`。cloudflared / frpc / Tailscale 为可选外部工具，脚本只提示不强装。

## 3. 加载插件

```
plugin_manager action=install_bundle target=<本仓库绝对路径>
```

重启 Desktop 后插件生效；默认 `tunnelEnabled: false`，先走局域网。配置写入 `~/.dsh/dsh-mobile-bridge/`（`storeDir` 可覆盖）。开发调试时先看该目录下的 `agent-router.json`、`app-memory/skills.json` 与设备配对文件。

## 4. 测试

```sh
node --test "test/*.test.mjs"
```

PowerShell（Windows）下通配符必须带引号，否则 `test/*.test.mjs` 会被当作字面路径而找不到文件；bash / CI 里加引号同样安全。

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
android/                        Android APP 源码（applicationId：com.dsh.mobilebridge）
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

1. `node --test "test/*.test.mjs"` 全绿。
2. `git status --short` 只出现本次相关文件；个人 MD / 截图 / 日志不要 `git add`。
3. 不在文档 / 代码里写真实 token、密码、手机号、设备 ID（用占位符举例）。
4. 提交信息用 Conventional Commits（`feat:` / `fix:` / `docs:`），一提交一目的。

## 8. 发布到 npm

包名是 **`dsh-mobile-agent`**（与 GitHub 仓库同名）。`dsh-mobile-bridge` 这个名字在 npm 上属于他人仓库 `dshapp/dsh-mobile-bridge`，不要占用、也不要发到自己账号下当副本。

发布前先跑一遍打包白名单，确认无误后 publish：

```sh
npm pack --dry-run                                  # 看白名单，tarball 应约 172 个文件
npm publish --registry=https://registry.npmjs.org   # 本机 .npmrc 默认指向 npmmirror 镜像，镜像不接受发布
```

`package.json` 已带 `publishConfig.registry`，所以不必再手推 `--registry`；先 `npm login --registry=https://registry.npmjs.org`（凭据不在仓库里，也不写在任何本机 `.npmrc` 中）。

两个刻意不同名的字段，改一处要改对：

| 字段 | 值 | 作用 |
 | --- | --- | --- |
 | `package.json` `name`、`cordis.patch.yml` 的 `name:` | `dsh-mobile-agent` | npm 包名 = 宿主 `import()` 的模块说明符（见 cordis-plugin-loader `config/entry.ts`：`name` 是 imported specifier） |
 | `cordis.patch.yml` 的 `id:`、`index.js` 导出的 `name`、路由前缀 `/plugins/dsh-mobile-bridge`、状态目录 `~/.dsh/dsh-mobile-bridge/` | `dsh-mobile-bridge` | 插件身份。改它会让已配对设备与本机状态失效，禁止随包名一起改 |

发完别急着让用户装：pnpm 的 `minimumReleaseAge` 会跳过 24 小时内的新版本，`dsh plugin add` 会静默落到旧版；急装就在 profile 的 `pnpm-workspace.yaml` 加 `minimumReleaseAgeExclude: dsh-mobile-agent@<版本>`。同时确认 `https://registry.npmjs.org/dsh-mobile-agent` 的 `dist-tags.latest` 已是新版本且 tarball 可下载，再更新市场条目。
