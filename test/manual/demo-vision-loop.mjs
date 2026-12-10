#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// 真机「视觉闭环」演示脚本：prepare 出图 → 人/模型看图决定坐标 → apply 注入并再次出图验证。
//
// 用法：
//   node test/manual/demo-vision-loop.mjs prepare --serial <serial> --port 43162 [--start] [--app android.settings.SETTINGS] [--out DIR]
//   node test/manual/demo-vision-loop.mjs apply   --port 43162 --token <hex> --tap 360,478 [--text wifi] [--out DIR]
//
// prepare 负责「唤醒 → 启动目标应用 → 迁到虚拟屏 → 截首帧」，结束后打印 displayId、帧哈希与 token（--start 时由脚本自己拉起守护）。
// apply 复用同一个 displayId，注入 tap/type 后再截一帧并比对哈希 —— 只有画面真的变了才算落地。

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureShellDaemon, rpc } from "../../lib/shell-daemon.js";

const argv = process.argv.slice(2);
const sub = argv[0];
const opt = (name, dflt) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes("--" + name);

const serial = opt("serial", process.env.ANDROID_SERIAL);
const port = Number(opt("port", 43162));
const outDir = opt("out", "docs/shadow-auto/evidence/vision-loop");
const app = opt("app", "android.settings.SETTINGS");
const token = opt("token", process.env.DSH_DAEMON_TOKEN) || undefined;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const call = (method, params, tk) => rpc(port, method, params, { token: tk ?? token });

if (!serial && sub === "prepare") {
  console.error("缺少 --serial（或 ANDROID_SERIAL）");
  process.exit(2);
}
const adb = (args, { allowFail = false } = {}) => {
  const r = spawnSync("adb", ["-s", serial, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && !allowFail) {
    throw new Error("adb " + args.join(" ") + " failed: " + (r.stderr || r.stdout));
  }
  return (r.stdout || "") + (r.stderr || "");
};

const hashOf = (res) => createHash("sha256").update(Buffer.from(res.dataBase64, "base64")).digest("hex").slice(0, 16);
const saveShot = (tag, res) => {
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, tag + ".png");
  writeFileSync(file, Buffer.from(res.dataBase64, "base64"));
  return file + " (" + res.width + "x" + res.height + ", " + res.bytes + "B)";
};

const affinityOf = (raw) => raw.replace(/^\d+:/, "").split("/")[0];
const taskInfoOf = (pkg) => {
  const dump = adb(["shell", "dumpsys", "activity", "activities"], { allowFail: true });
  const re = /Task(?:Record)?\{[^}]*#(\d+)[^}]*A=([^ }]+)/g;
  let m;
  let fuzzy = null;
  while ((m = re.exec(dump)) !== null) {
    const affinity = affinityOf(m[2]);
    const tail = dump.slice(m.index, m.index + 200);
    const stack = /StackId=(\d+)/.exec(tail);
    const hit = { taskId: Number(m[1]), stackId: stack ? Number(stack[1]) : null };
    if (affinity === pkg) return hit;
    if (!fuzzy && affinity.startsWith(pkg + ".")) fuzzy = hit;
  }
  return fuzzy;
};

const ensureAwake = async () => {
  adb(["shell", "input", "keyevent", "KEYCODE_WAKEUP"], { allowFail: true });
  adb(["shell", "wm", "dismiss-keyguard"], { allowFail: true });
  await sleep(1200);
  const kg = adb(["shell", "dumpsys", "window", "policy"], { allowFail: true });
  const trust = adb(["shell", "dumpsys", "trust"], { allowFail: true });
  if (/showing=true/.test(kg) && /deviceLocked=1/.test(trust)) {
    throw new Error("安全锁屏未解锁：请在设备上手动解锁后重跑");
  }
};

const prepare = async () => {
  let handle = null;
  if (flag("start")) {
    handle = await ensureShellDaemon({ serial, port, build: false, androidDir: opt("android-dir", "android") });
    console.log("daemon ready proto=" + handle.proto + " token=" + handle.token);
  }
  const tk = handle ? handle.token : token;

  await call("ping", {}, tk);
  await ensureAwake();
  adb(["shell", "am", "start", "-a", app]);
  await sleep(1800);

  const pkg = app.includes("settings") ? "com.android.settings" : app.split("/")[0];
  const info = taskInfoOf(pkg);
  if (!info) throw new Error("找不到 " + pkg + " 的 taskId");

  await call("screenshot", {}, tk).catch(() => {});
  const list = await call("display_list", {}, tk);
  if (!list.displays || !list.displays.length) throw new Error("display_list 为空");
  const displayId = list.displays[0].id;

  let out = adb(["shell", "am", "display", "move-stack", String(info.taskId), String(displayId)], { allowFail: true });
  if (out.includes("Unknown stackId") && info.stackId) {
    out = adb(["shell", "am", "display", "move-stack", String(info.stackId), String(displayId)], { allowFail: true });
  }
  if (out.includes("Exception") && !/to its current/.test(out)) {
    throw new Error("move-stack 失败: " + out.split("\n")[0]);
  }
  await sleep(1500);
  await call("tap", { x: 360, y: 120, displayId }, tk).catch(() => {});
  await sleep(600);

  const shot = await call("screenshot", { displayId }, tk);
  const file = saveShot("vision-01-start", shot);
  console.log("PREPARE displayId=" + displayId + " frame=" + hashOf(shot));
  console.log("shot: " + file);
  if (handle) console.log("token: " + handle.token);
  return { displayId, frame: hashOf(shot) };
};

const apply = async () => {
  const displayId = Number(opt("display", 0)) || null;
  const tapRaw = opt("tap", null);
  const text = opt("text", null);
  const swipeRaw = opt("swipe", null);
  const key = opt("key", null);
  const tag = opt("tag", "vision-02-after");
  if (!token) throw new Error("apply 需要 --token（prepare 会打印）");
  if (!tapRaw && !text && !swipeRaw && !key) throw new Error("apply 至少需要 --tap / --text / --swipe / --key 之一");

  let id = displayId;
  if (!id) {
    const list = await call("display_list", {});
    if (!list.displays || !list.displays.length) throw new Error("没有虚拟屏，请先跑 prepare");
    id = list.displays[0].id;
  }

  const before = hashOf(await call("screenshot", { displayId: id }));
  const detail = [];
  if (tapRaw) {
    const [x, y] = String(tapRaw).split(",").map(Number);
    await call("tap", { x, y, displayId: id });
    detail.push("tap(" + x + "," + y + ")");
    await sleep(900);
  }
  if (text) {
    await call("type", { text, displayId: id });
    detail.push("type(" + text + ")");
    await sleep(900);
  }
  if (swipeRaw) {
    const [x1, y1, x2, y2] = String(swipeRaw).split(",").map(Number);
    await call("swipe", { x1, y1, x2, y2, durationMs: 300, displayId: id });
    detail.push("swipe(" + swipeRaw + ")");
    await sleep(900);
  }
  if (key) {
    await call("press_key", { key, displayId: id });
    detail.push("key(" + key + ")");
    await sleep(900);
  }

  const shot = await call("screenshot", { displayId: id });
  const file = saveShot(tag, shot);
  const after = hashOf(shot);
  console.log("APPLY displayId=" + id + " action=" + detail.join("+") + " frame " + before + " -> " + after);
  console.log("shot: " + file);
  if (after === before) {
    console.log("FAIL 画面未变化（注入可能没落地）");
    return false;
  }
  console.log("PASS 画面已变化");
  return true;
};

const main = async () => {
  if (sub === "prepare") return prepare();
  if (sub === "apply") {
    const ok = await apply();
    if (!ok) process.exit(1);
    return null;
  }
  console.error("用法: demo-vision-loop.mjs <prepare|apply> ...");
  process.exit(2);
};

main().then(
  () => process.exit(0),
  (e) => {
    console.error("失败: " + e.message);
    process.exit(1);
  },
);
