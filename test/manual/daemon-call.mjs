#!/usr/bin/env node
// 手动单发一条 JSON-RPC：node test/manual/daemon-call.mjs [port] <method> [paramsJson]
// 前置同 daemon-smoke.mjs：adb forward + 设备上 app_process 已拉起。
import net from "node:net";

const port = Number(process.argv[2] ?? 43111);
const method = process.argv[3] ?? "ping";
const params = process.argv[4] ? JSON.parse(process.argv[4]) : undefined;

const socket = net.connect({ host: "127.0.0.1", port });
socket.setNoDelay(true);

const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
const body = Buffer.from(payload, "utf8");
const header = Buffer.alloc(4);
header.writeUInt32BE(body.length, 0);

let buffer = Buffer.alloc(0);
socket.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  if (buffer.length < 4) return;
  const length = buffer.readUInt32BE(0);
  if (buffer.length < 4 + length) return;
  console.log(buffer.subarray(4, 4 + length).toString("utf8"));
  socket.end();
});
socket.on("error", (error) => {
  console.error("call failed:", error.message);
  process.exitCode = 1;
});
socket.write(Buffer.concat([header, body]));
