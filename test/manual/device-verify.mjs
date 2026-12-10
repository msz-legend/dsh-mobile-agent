#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// 真机五件套验收脚本：唤醒 → 启动目标应用 → 迁移到虚拟屏 → tap / type / press_key / swipe / screenshot。
// 用法：
//   node test/manual/device-verify.mjs --serial 192.168.0.111:39169 --port 43111 [--out DIR] [--app activity] [--stay-awake]
//        [--token <hex> | 环境变量 DSH_DAEMON_TOKEN]
// 前置：daemon 已在设备上运行（带 --token 启动的守护必须传同一个 token；用 daemon-ensure.mjs 拉起会自动打印），
//       且 adb forward tcp:<port> 已建立。

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rpc } from "../../lib/shell-daemon.js";

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes("--" + name);

const serial = opt("serial", process.env.ANDROID_SERIAL);
const port = Number(opt("port", 43110));
const outDir = opt("out", ".tmp-device-verify");
const activity = opt("app", "android.settings.SETTINGS");
const stayAwake = flag("stay-awake");
if (!serial) {
  console.error("缺少 --serial（或 ANDROID_SERIAL）");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adb = (args, { allowFail = false } = {}) => {
  // dumpsys 输出可达数 MB，默认 1MB maxBuffer 会截断并误判「找不到 taskId」
  const r = spawnSync("adb", ["-s", serial, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && !allowFail) {
    throw new Error("adb " + args.join(" ") + " failed: " + (r.stderr || r.stdout));
  }
  return (r.stdout || "") + (r.stderr || "");
};
// 守护启动时带 --token 就必须握手；token 缺省时 rpc 走匿名通道（守护启动时用了 --allow-anonymous 才通）。
const token = opt("token", process.env.DSH_DAEMON_TOKEN) || undefined;
const call = (method, params) => rpc(port, method, params, { token });

// 画面指纹：注入类接口返回 {"ok":true} 只代表 RPC 成功，不代表事件真的落地。
// 必须用帧哈希做前后对比，否则会出现「全绿但界面没动」的假阳性（OPPO/Android 17 上就踩过）。
const frameHash = async (displayId) => {
  const res = await call("screenshot", { displayId });
  return createHash("sha256").update(Buffer.from(res.dataBase64, "base64")).digest("hex").slice(0, 16);
};
const assertFrameChanged = async (before, displayId, what) => {
  const after = await frameHash(displayId);
  if (after === before) {
    throw new Error(what + " 未落地：RPC 返回 ok 但画面无变化（frame " + before + " 未变）");
  }
  return before + " -> " + after;
};

const results = [];
const step = async (name, fn) => {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    console.log("PASS " + name + (detail ? "  " + detail : ""));
  } catch (e) {
    results.push({ name, ok: false, detail: e.message });
    console.log("FAIL " + name + "  " + e.message);
    throw e;
  }
};

const saveShot = (tag, res) => {
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, tag + ".png");
  writeFileSync(file, Buffer.from(res.dataBase64, "base64"));
  return file + " (" + res.width + "x" + res.height + ", " + res.bytes + "B)";
};

// 亲和名（affinity）随版本变化：
//   Android 10 : A=com.android.settings               （纯亲和名）
//   Android 13 : A=com.android.settings               （纯亲和名）
//   Android 17 : A=1000:com.android.settings.root     （uid:亲和名，且可带 .root/.main 后缀）
const affinityOf = (raw) => raw.replace(/^\d+:/, "").split("/")[0];
const taskInfoOf = (pkg) => {
  const dump = adb(["shell", "dumpsys", "activity", "activities"], { allowFail: true });
  // Android 10 用 TaskRecord{...}，Android 13+ 用 Task{...}，两种都要认
  const re = /Task(?:Record)?\{[^}]*#(\d+)[^}]*A=([^ }]+)/g;
  let m;
  let fuzzy = null;
  while ((m = re.exec(dump)) !== null) {
    const affinity = affinityOf(m[2]);
    const tail = dump.slice(m.index, m.index + 200);
    const stack = /StackId=(\d+)/.exec(tail);
    const hit = { taskId: Number(m[1]), stackId: stack ? Number(stack[1]) : null };
    if (affinity === pkg) return hit;                       // 精确命中优先
    if (!fuzzy && affinity.startsWith(pkg + ".")) fuzzy = hit; // com.android.settings.root 这类派生亲和名
  }
  return fuzzy;
};

const main = async () => {
  if (stayAwake) {
    adb(["shell", "settings", "put", "system", "screen_off_timeout", "600000"], { allowFail: true });
    adb(["shell", "svc", "power", "stayon", "true"], { allowFail: true });
    // ColorOS：主屏熄屏会把虚拟屏一起置为 mSleeping（合成与注入全停，帧黑、tap 丢）。
    // 截屏触建虚拟屏前再补一次全局唤醒，规避「按电源键后仅主屏亮」的中间态。
    adb(["shell", "input", "keyevent", "KEYCODE_WAKEUP"], { allowFail: true });
    adb(["shell", "wm", "dismiss-keyguard"], { allowFail: true });
  }

  await step("ping", async () => (await call("ping", {})) && "proto=" + (await call("ping", {})).proto);
  await step("唤醒并解锁", async () => {
    adb(["shell", "input", "keyevent", "KEYCODE_WAKEUP"], { allowFail: true });
    adb(["shell", "wm", "dismiss-keyguard"], { allowFail: true });
    await sleep(1200);
    // 安全锁屏（PIN/图案）时 dismiss-keyguard 无效；此时虚拟屏会被 keyguard 拖入 sleep 态，
    // 后续 tap/type 全部「RPC ok 但不落地」。明确报错让操作者手动解锁后重跑。
    const kg = adb(["shell", "dumpsys", "window", "policy"], { allowFail: true });
    const trust = adb(["shell", "dumpsys", "trust"], { allowFail: true });
    const showing = /showing=true/.test(kg);
    const secure = /deviceLocked=1/.test(trust);
    if (showing && secure) {
      throw new Error("安全锁屏未解锁：请在设备上手动解锁后重跑（wm dismiss-keyguard 对 PIN/图案无效）");
    }
    return showing ? "keyguard 仍显示（非安全锁，继续）" : "keyguard dismissed";
  });
  await step("启动目标应用", async () => {
    adb(["shell", "am", "start", "-a", activity]);
    await sleep(1500);
    return activity;
  });

  const pkg = activity.includes("settings") ? "com.android.settings" : activity.split("/")[0];
  const info = taskInfoOf(pkg);
  if (!info) throw new Error("找不到 " + pkg + " 的 taskId");

  await step("创建虚拟屏", async () => {
    await call("screenshot", {}).catch(() => {});
    const list = await call("display_list", {});
    if (!list.displays || !list.displays.length) throw new Error("display_list 为空");
    return "id=" + list.displays[0].id + " degraded=" + list.displays[0].degraded;
  });
  const displayId = (await call("display_list", {})).displays[0].id;

  await step("迁移应用到虚拟屏", async () => {
    // Android 10 的 am display move-stack 接受 stackId，Android 13+ 接受 taskId：
    // 先试 taskId，报 Unknown stackId 时退回 stackId。已在目标屏时 system_server 会报
    // "Trying to move stack ... to its current displayId"，属幂等成功。
    let out = adb(["shell", "am", "display", "move-stack", String(info.taskId), String(displayId)], { allowFail: true });
    let used = "task " + info.taskId;
    if (out.includes("Unknown stackId") && info.stackId) {
      out = adb(["shell", "am", "display", "move-stack", String(info.stackId), String(displayId)], { allowFail: true });
      used = "stack " + info.stackId;
    }
    await sleep(1500);
    // 已在目标屏时不同版本报错文案不同：
    //   Android 13/14: Trying to move stack ... to its current displayId
    //   Android 17    : Trying to move rootTask=Task{...} to its current taskDisplayArea=...
    const idempotent = /to its current/.test(out);
    const failed = out.includes("Exception") && !idempotent;
    if (failed) {
      const lines = out.split("\n").map((s) => s.trim()).filter(Boolean);
      const line = lines.find((s) => /IllegalArgumentException|SecurityException|Invalid|failed/.test(s)) || lines[0];
      throw new Error(line || "move-stack 失败");
    }
    return used + " -> display " + displayId + (idempotent ? "（已在目标屏）" : "");
  });

  await step("screenshot", async () => saveShot("01-after-move", await call("screenshot", { displayId })));

  await step("tap 搜索框（触探）", async () => {
    // 先轻点一个中性位置（标题空白处），让刚迁到虚拟屏的窗口完成首帧 + 取得焦点。
    // OPPO/Android 17 上刚迁移时窗口焦点建立滞后，第一下注入会被 InputDispatcher 丢掉（tap 返回 ok 但画面不动）。
    await call("tap", { x: 360, y: 120, displayId }).catch(() => {});
    await sleep(600);
    return "primed";
  });
  await step("tap 搜索框", async () => {
    const before = await frameHash(displayId);
    // ColorOS 账号卡片高度不定（登录态下首页搜索框在 y≈478 而非 365），先试新布局再回退旧布局。
    let r = await call("tap", { x: 360, y: 478, displayId });
    await sleep(900);
    if ((await frameHash(displayId)) === before) {
      r = await call("tap", { x: 360, y: 365, displayId });
      await sleep(900);
    }
    await sleep(800);
    return JSON.stringify(r) + "  " + (await assertFrameChanged(before, displayId, "tap"));
  });
  await step("清空搜索框", async () => {
    // 搜索框可能残留上次会话的文本；先移到末尾再连续删。
    await call("press_key", { key: "move_end", displayId }).catch(() => {});
    for (let i = 0; i < 24; i += 1) await call("press_key", { key: "del", displayId });
    return "24x DEL";
  });
  await step("type wifi", async () => {
    const before = await frameHash(displayId);
    const r = await call("type", { text: "wifi", displayId });
    await sleep(800);
    return JSON.stringify(r) + "  " + (await assertFrameChanged(before, displayId, "type"));
  });
  await step("screenshot（输入后）", async () => saveShot("02-typed", await call("screenshot", { displayId })));
  await step("press_key BACK", async () => {
    const r = await call("press_key", { key: "BACK", displayId });
    await sleep(800);
    return JSON.stringify(r);
  });
  await step("swipe 上滑", async () => {
    // 滑动不必然改变画面（内容已在顶部时不动），所以只记录帧变化，不据此判失败。
    const before = await frameHash(displayId);
    const r = await call("swipe", { x1: 360, y1: 1300, x2: 360, y2: 700, durationMs: 300, displayId });
    await sleep(800);
    const after = await frameHash(displayId);
    return JSON.stringify(r) + (after === before ? "  (frame 未变，内容可能已在顶部)" : "  frame " + before + " -> " + after);
  });
  await step("screenshot（滑动后）", async () => saveShot("03-swiped", await call("screenshot", { displayId })));
  await step("ui_tree", async () => {
    const r = await call("ui_tree", { displayId });
    return JSON.stringify(r).slice(0, 80);
  });

  console.log("\n全部 PASS（" + results.length + " 步）。截图目录: " + outDir);
};

main().then(
  () => process.exit(0),
  (e) => {
    console.log("\n失败: " + e.message);
    process.exit(1);
  },
);
