#!/usr/bin/env node
// 手动冒烟：对已 forward 到本机的 shell-daemon 端口发一串 JSON-RPC 请求。
// 用法：node test/manual/daemon-smoke.mjs [port] [tapX] [tapY] [--token <hex> | 环境变量 DSH_DAEMON_TOKEN]
//       默认 port=43111、tap 屏中央偏下。带 --token 时先完成 HMAC 握手（契约同 Kotlin 守护）再发请求。
// 前置：adb forward tcp:43111 tcp:43111，且设备上 app_process 已拉起（带 --token 启动的守护须传同一 token）。
import net from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

function parseArgv(argv) {
  const rest = [];
  let token = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--token") {
      token = argv[i + 1] ?? null;
      i++;
    } else {
      rest.push(argv[i]);
    }
  }
  return { rest, token: token ?? process.env.DSH_DAEMON_TOKEN ?? null };
}

const { rest, token } = parseArgv(process.argv.slice(2));
const port = Number(rest[0] ?? 43111);
// 可选：argv 覆盖 tap 坐标（默认屏中央偏下），方便点具体控件。
const tapX = Number(rest[1] ?? 540);
const tapY = Number(rest[2] ?? 1200);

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

/**
 * token 鉴权握手（与 lib/shell-daemon.js / Kotlin 守护的契约逐字节一致）：
 *   hello {nonce} → 校验 server proof = HMAC(token, "s|serverNonce|clientNonce") →
 *   auth {proof = HMAC(token, "c|clientNonce|serverNonce")} → {ok:true,proto:1}。
 * 任何一步失败直接抛 Error（由外层打印并以非零码退出）。
 */
async function handshake(socket, token) {
  if (!/^[0-9a-f]{32,128}$/.test(token)) {
    throw new Error("invalid daemon token: expected 32-128 lowercase hex characters");
  }
  const hmac = (msg) => createHmac("sha256", token).update(msg, "ascii").digest("hex");
  const clientNonce = randomBytes(16).toString("hex");
  const hello = await call(socket, 0, "hello", { nonce: clientNonce });
  if (hello.error) {
    throw new Error("hello rejected: " + hello.error.message + " (code " + hello.error.code + ")");
  }
  const { scheme, nonce: serverNonce, proof: serverProof } = hello.result ?? {};
  if (scheme !== "hmac-sha256") {
    throw new Error("unexpected scheme: " + JSON.stringify(scheme ?? null));
  }
  if (!/^[0-9a-f]{32}$/.test(serverNonce ?? "") || !/^([0-9a-f]{64})$/.test(serverProof ?? "")) {
    throw new Error("malformed hello result: missing/malformed nonce or proof");
  }
  const expectProof = hmac("s|" + serverNonce + "|" + clientNonce);
  if (serverProof !== expectProof) {
    throw new Error("server proof mismatch (wrong token or spoofed listener)");
  }
  const auth = await call(socket, 1, "auth", { proof: hmac("c|" + clientNonce + "|" + serverNonce) });
  if (auth.error) {
    throw new Error("auth rejected: " + auth.error.message + " (code " + auth.error.code + ")");
  }
  if (auth.result?.ok !== true) {
    throw new Error("auth not confirmed (ok!==true)");
  }
  return auth.result;
}

const socket = net.connect({ host: "127.0.0.1", port }, () => {
  socket.setNoDelay(true);
});

let seq = 0;
const rpc = (method, params) => call(socket, ++seq, method, params);

// token 模式：先握手（id 用独立序号 0/1，不与业务 rpc 冲突），失败即退。
if (token) {
  try {
    await handshake(socket, token);
    console.log("handshake ok (hmac-sha256)");
  } catch (error) {
    console.error("handshake failed:", error.message);
    socket.destroy();
    process.exit(1);
  }
}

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
