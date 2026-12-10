#!/usr/bin/env node
// 手动冒烟：对已 forward 到本机的 shell-daemon 端口发一串 JSON-RPC 请求。
// 用法：node test/manual/daemon-smoke.mjs [port]   （默认 43111）
// 前置：adb forward tcp:43111 tcp:43111，且设备上 app_process 已拉起。
import net from "node:net";
import { writeFileSync } from "node:fs";

const port = Number(process.argv[2] ?? 43111);
// 可选：argv[3] argv[4] 覆盖 tap 坐标（默认屏中央偏下），方便点具体控件。
const tapX = Number(process.argv[3] ?? 540);
const tapY = Number(process.argv[4] ?? 1200);

function call(socket, id, method, params) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    const body = Buffer.from(payload, "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0);
      if (buffer.length < 4 + length) return;
      socket.off("data", onData);
      resolve(JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")));
    };
    socket.on("data", onData);
    socket.once("error", reject);
    socket.write(Buffer.concat([header, body]));
  });
}

const socket = net.connect({ host: "127.0.0.1", port }, () => {
  socket.setNoDelay(true);
});

let seq = 0;
const rpc = (method, params) => call(socket, ++seq, method, params);

try {
  console.log("ping     ->", JSON.stringify(await rpc("ping")));
  console.log("list     ->", JSON.stringify(await rpc("display_list")));
  console.log("tap      ->", JSON.stringify(await rpc("tap", { x: tapX, y: tapY })));
  // 真机实测：点击后 UI 立即截图会拿到点击前的帧（Settings 等页面有入场动画/异步加载），
  // 固定等 800ms 再抓图，冒烟结论才可信。
  await new Promise((r) => setTimeout(r, 800));
  console.log("list     ->", JSON.stringify(await rpc("display_list")));
  const shot = await rpc("screenshot", {});
  if (shot.result) {
    // DSH_SHOT_OUT=/path/out.png 时把 PNG 落盘，方便肉眼看虚拟屏到底画了什么。
    if (process.env.DSH_SHOT_OUT && shot.result.dataBase64) {
      writeFileSync(process.env.DSH_SHOT_OUT, Buffer.from(shot.result.dataBase64, "base64"));
      console.log("shot saved ->", process.env.DSH_SHOT_OUT);
    }
    console.log("shot     ->", JSON.stringify({ ...shot.result, dataBase64: `<${shot.result.dataBase64?.length ?? 0} chars>` }));
  } else {
    console.log("shot     ->", JSON.stringify(shot));
  }
  console.log("ui_tree  ->", JSON.stringify(await rpc("ui_tree", {})));
} catch (error) {
  console.error("smoke failed:", error.message);
  process.exitCode = 1;
} finally {
  socket.end();
}
