#!/usr/bin/env node
// PC 侧守护进程看门狗 CLI：按需拉起 → 探活 → 掉线自动重启 → 可选周期轮询。
// 用法：node test/manual/daemon-ensure.mjs --serial <serial> [--port 43110] [--interval 15000] [--build] [--token <hex>] [--stop-on-exit]
// 环境变量：ANDROID_SERIAL（serial 缺省）、DSH_DAEMON_TOKEN（token 缺省）。
// 输出第一行 `daemon ready port=<n> proto=<n> token=<hex>`，后续脚本（如 device-verify.mjs）用 --token 传入同一个 token。
// 默认退出时**不**杀守护（adb forward 保留），方便连续跑多个手工脚本；--stop-on-exit 才撤 forward + pkill。
import { createDaemonSupervisor } from "../../lib/daemon-watchdog.js";

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes("--" + name);

const serial = opt("serial", process.env.ANDROID_SERIAL);
const port = Number(opt("port", 43110));
const interval = Number(opt("interval", 15000));
const build = flag("build");
const stopOnExit = flag("stop-on-exit");
const token = opt("token", process.env.DSH_DAEMON_TOKEN) || undefined;

if (!serial) {
  console.error("缺少 --serial（或 ANDROID_SERIAL）");
  process.exit(2);
}
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error("--port 必须是 1..65535 的整数");
  process.exit(2);
}

const log = (line) => console.log("[watchdog] " + line);
const supervisor = createDaemonSupervisor({
  serial,
  port,
  build,
  token,
  logger: log,
  probeIntervalMs: interval,
});

let finished = false;
const finish = async (code) => {
  if (finished) return;
  finished = true;
  supervisor.stopPolling();
  if (stopOnExit) await supervisor.stop();
  if (supervisor.token) console.log("[watchdog] token=" + supervisor.token);
  process.exitCode = code;
};

process.on("SIGINT", () => {
  void finish(130);
});

try {
  const result = await supervisor.ensureAlive();
  if (!result.alive) {
    console.error("[watchdog] daemon unreachable: " + (result.error ?? "unknown"));
    await finish(1);
  } else {
    console.log(
      "daemon ready port=" + port + " proto=" + result.proto +
        " token=" + (supervisor.token ?? "(anonymous)") +
        " restarted=" + result.restarted,
    );
    if (interval > 0) supervisor.startPolling(interval);
    // 无轮询时立即收尾，有轮询时挂到 Ctrl-C。
    if (interval <= 0) await finish(0);
  }
} catch (error) {
  console.error("[watchdog] " + (error?.message ?? error));
  await finish(1);
}