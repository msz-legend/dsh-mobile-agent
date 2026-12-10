#!/usr/bin/env node
// 手动单发一条 JSON-RPC：node test/manual/daemon-call.mjs [port] <method> [paramsJson] [--token <hex>]
//   token 也可用环境变量 DSH_DAEMON_TOKEN；带 token 时先完成 HMAC 握手（契约同 Kotlin 守护）再发请求。
// 前置同 daemon-smoke.mjs：adb forward + 设备上 app_process 已拉起（token 模式须传同一 token）。
import net from "node:net";
import { createHmac, randomBytes } from "node:crypto";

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
const method = rest[1] ?? "ping";
let params;
if (rest[2]) {
  try {
    params = JSON.parse(rest[2]);
  } catch (error) {
    console.error("paramsJson is not valid JSON:", error.message);
    process.exit(1);
  }
}

/** 单帧请求-应答：4 字节大端长度前缀 + JSON。 */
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
  if (serverProof !== hmac("s|" + serverNonce + "|" + clientNonce)) {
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

const socket = net.connect({ host: "127.0.0.1", port });
socket.setNoDelay(true);

try {
  if (token) {
    await handshake(socket, token);
    console.error("# handshake ok (hmac-sha256)");
  }
  const reply = await call(socket, 1, method, params);
  console.log(JSON.stringify(reply));
  socket.end();
} catch (error) {
  console.error("call failed:", error.message);
  socket.destroy();
  process.exit(1);
}