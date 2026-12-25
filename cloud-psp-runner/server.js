"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");

const API = "https://gateway.filen.io/v3/";
const HOSTS = [
  "egest.filen.io", "egest.filen.net", "egest.filen-1.net",
  "egest.filen-2.net", "egest.filen-3.net", "egest.filen-4.net",
  "egest.filen-5.net", "egest.filen-6.net"
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_FILE_BYTES = 3 * 1024 * 1024 * 1024;
const MAX_WS_MESSAGE = 8192;
const DISCONNECT_GRACE_MS = 120000;
const token = process.env.CLOUD_PSP_SESSION_TOKEN || "";
const folderUuid = process.env.FILEN_FOLDER_UUID || "";
const fileUuid = process.env.FILEN_FILE_UUID || "";
const port = Number(process.env.PORT || 8080);
const children = [];
let state = "initializing";
let failure = "";
let tempDir = "";
let activeSocket = null;
let disconnectTimer = null;
let inputBridge = null;
let stopping = false;
let processExitCode = 0;

function assertConfig() {
  if (!UUID.test(folderUuid) || !UUID.test(fileUuid)) {
    throw new Error("Provide valid Filen folder and file UUIDs.");
  }
  if (!/^[A-Za-z0-9._~-]{32,256}$/.test(token)) {
    throw new Error("CLOUD_PSP_SESSION_TOKEN must be 32-256 URL-safe characters.");
  }
  if (!process.env.FILEN_EMAIL || !process.env.FILEN_PASSWORD) {
    throw new Error("Configure FILEN_EMAIL and FILEN_PASSWORD as repository secrets.");
  }
  if (!process.env.PPSSPP_BIN || !fs.existsSync(process.env.PPSSPP_BIN)) {
    throw new Error("The verified PPSSPP AppImage was not installed.");
  }
}

function apiRequest(endpoint, method, body, apiKey) {
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = "Bearer " + apiKey;
  return fetch(API + endpoint, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  }).then(async (response) => {
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      throw new Error("Filen returned an unreadable API response.");
    }
    if (!response.ok || payload.status === false || !payload.data) {
      throw new Error("Filen API request failed (HTTP " + response.status + ").");
    }
    return payload.data;
  });
}

function encryptionKey(keyText) {
  const raw = Buffer.from(keyText, "utf8");
  if (raw.length === 32) return raw;
  if (raw.length === 64) return crypto.pbkdf2Sync(raw, raw, 1, 32, "sha512");
  throw new Error("Filen returned an unsupported encryption key.");
}

function decryptGcm(keyText, nonce, ciphertextAndTag) {
  if (ciphertextAndTag.length < 16) throw new Error("Encrypted Filen data is truncated.");
  const key = encryptionKey(keyText);
  const tag = ciphertextAndTag.subarray(ciphertextAndTag.length - 16);
  const ciphertext = ciphertextAndTag.subarray(0, ciphertextAndTag.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function decryptMetadata(encrypted, keys) {
  if (typeof encrypted !== "string" || encrypted.slice(0, 3) !== "002" || encrypted.length < 35) {
    throw new Error("Filen returned unsupported encrypted metadata.");
  }
  const nonce = Buffer.from(encrypted.slice(3, 15), "ascii");
  const data = Buffer.from(encrypted.slice(15), "base64");
  let lastError;
  for (const key of keys) {
    try {
      return decryptGcm(key, nonce, data).toString("utf8");
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("Could not decrypt Filen metadata.");
}

async function login() {
  const email = process.env.FILEN_EMAIL.trim();
  const password = process.env.FILEN_PASSWORD;
  const auth = await apiRequest("auth/info", "POST", { email });
  if (auth.authVersion !== 2) throw new Error("The cloud runner currently supports Filen auth version 2.");
  const derived = crypto.pbkdf2Sync(Buffer.from(password, "utf8"), Buffer.from(auth.salt, "utf8"), 200000, 64, "sha512");
  const masterKey = derived.subarray(0, 32).toString("hex");
  const passwordHex = derived.subarray(32).toString("hex");
  const derivedPassword = crypto.createHash("sha512").update(passwordHex, "utf8").digest("hex");
  const loginData = await apiRequest("login", "POST", {
    email,
    password: derivedPassword,
    authVersion: 2,
    twoFactorCode: process.env.FILEN_TWO_FACTOR_CODE || "XXXXXX"
  });
  const keyData = await apiRequest("user/masterKeys", "POST", { masterKeys: masterKey }, loginData.apiKey);
  const keys = decryptMetadata(keyData.keys, [masterKey]).split("|");
  if (!keys.includes(masterKey)) keys.unshift(masterKey);
  return { apiKey: loginData.apiKey, keys };
}

async function downloadGame(apiKey, keys) {
  const listing = await apiRequest("dir/content", "POST", { uuid: folderUuid }, apiKey);
  const files = listing.uploads || listing.files || [];
  const file = files.find((item) => item.uuid === fileUuid);
  if (!file) throw new Error("The selected file was not found in the supplied Filen folder.");
  const metadata = JSON.parse(decryptMetadata(file.metadata, keys));
  const extension = path.extname(metadata.name || "").toLowerCase();
  if (extension !== ".iso" && extension !== ".cso") {
    throw new Error("The selected Filen item is not an ISO or CSO game file.");
  }
  const size = Number(metadata.size || file.size || 0);
  const chunks = Number(file.chunks || 0);
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_BYTES ||
      !Number.isSafeInteger(chunks) || chunks < 1 || chunks > 4096 ||
      typeof metadata.key !== "string") {
    throw new Error("The selected PSP file has invalid or unsupported size metadata.");
  }
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "filen-cloud-psp-"));
  const destination = path.join(tempDir, "game" + extension);
  const output = fs.createWriteStream(destination, { flags: "wx", mode: 0o600 });
  let downloaded = 0;
  try {
    for (let index = 0; index < chunks; index += 1) {
      const url = "https://" + HOSTS[index % HOSTS.length] + "/" +
        encodeURIComponent(file.region) + "/" + encodeURIComponent(file.bucket) + "/" +
        encodeURIComponent(file.uuid) + "/" + index;
      const response = await fetch(url, {
        headers: { Authorization: "Bearer " + apiKey },
        signal: AbortSignal.timeout(60000)
      });
      if (!response.ok) throw new Error("Filen file chunk request failed (HTTP " + response.status + ").");
      const encrypted = Buffer.from(await response.arrayBuffer());
      if (encrypted.length < 28) throw new Error("Filen returned a truncated game file chunk.");
      const chunk = decryptGcm(metadata.key, encrypted.subarray(0, 12), encrypted.subarray(12));
      downloaded += chunk.length;
      if (downloaded > MAX_FILE_BYTES) throw new Error("The selected game file exceeds the 3 GiB runner limit.");
      if (!output.write(chunk)) await once(output, "drain");
    }
    const finished = once(output, "finish");
    output.end();
    await finished;
  } catch (error) {
    output.destroy();
    throw error;
  }
  if (downloaded !== size) throw new Error("The downloaded file size does not match Filen metadata.");
  return destination;
}

function spawnChild(command, args, options) {
  const child = spawn(command, args, Object.assign({ stdio: ["ignore", "ignore", "ignore"] }, options || {}));
  children.push(child);
  child.once("error", (error) => {
    if (state === "ready" && !stopping) {
      failure = "A cloud media process stopped unexpectedly.";
      state = "error";
      console.error("Cloud media process failed:", error.message);
      shutdown(1);
    }
  });
  child.once("exit", (code) => {
    if (state === "ready" && !stopping) {
      failure = "A cloud media process stopped unexpectedly (code " + code + ").";
      state = "error";
      console.error(failure);
      shutdown(1);
    }
  });
  return child;
}

async function startInputBridge() {
  inputBridge = spawnChild("python3", [path.join(__dirname, "uinput_bridge.py")], {
    env: Object.assign({}, process.env, { PYTHONUNBUFFERED: "1" }),
    stdio: ["pipe", "pipe", "pipe"]
  });
  let readyText = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out creating the virtual gamepad.")), 10000);
    inputBridge.stdout.on("data", (chunk) => {
      readyText += chunk.toString("utf8");
      if (readyText.indexOf("READY") >= 0) {
        clearTimeout(timer);
        resolve();
      }
    });
    inputBridge.once("exit", (code) => {
      if (state === "initializing") reject(new Error("Virtual gamepad setup failed (exit " + code + ")."));
    });
    inputBridge.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) console.error("gamepad:", text.slice(0, 300));
    });
  });
  await ready;
}

function writeInput(stateData) {
  if (!inputBridge || !inputBridge.stdin.writable) return;
  const buttons = stateData && stateData.buttons;
  const axes = stateData && stateData.axes;
  if (!buttons || !axes) return;
  const clean = {
    buttons: {
      up: !!buttons.up, down: !!buttons.down, left: !!buttons.left, right: !!buttons.right,
      cross: !!buttons.cross, circle: !!buttons.circle, square: !!buttons.square,
      triangle: !!buttons.triangle, l: !!buttons.l, r: !!buttons.r,
      select: !!buttons.select, start: !!buttons.start
    },
    axes: {
      x: Math.max(-1, Math.min(1, Number(axes.x) || 0)),
      y: Math.max(-1, Math.min(1, Number(axes.y) || 0))
    }
  };
  inputBridge.stdin.write(JSON.stringify(clean) + "\n");
}

function encodeWsFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length <= 65535) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendText(socket, value) {
  if (socket && !socket.destroyed) socket.write(encodeWsFrame(1, Buffer.from(JSON.stringify(value))));
}

function broadcastBinary(kind, data) {
  const socket = activeSocket;
  if (!socket || socket.destroyed || !socket.helloAccepted || socket.writableLength > 64 * 1024) return;
  socket.write(encodeWsFrame(2, Buffer.concat([Buffer.from([kind]), data])));
}

function handleClientMessage(socket, payload) {
  let message;
  try {
    message = JSON.parse(payload.toString("utf8"));
  } catch (error) {
    return;
  }
  if (message.type === "hello") {
    if (message.file_uuid !== fileUuid) {
      sendText(socket, { type: "error", message: "This Cloud Runner session was started for a different Filen file." });
      socket.end(encodeWsFrame(8, Buffer.alloc(0)));
      return;
    }
    socket.helloAccepted = true;
    sendText(socket, { type: "ready", file_uuid: fileUuid });
  } else if (message.type === "input" && socket.helloAccepted) {
    const now = Date.now();
    if (now - socket.lastInputAt < 8) return;
    socket.lastInputAt = now;
    writeInput(message.state);
  } else if (message.type === "stop" && socket.helloAccepted) {
    shutdown();
  }
}

function parseWsFrames(socket, input) {
  let buffer = input;
  while (buffer.length >= 2 && !socket.destroyed) {
    const first = buffer[0];
    const second = buffer[1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (!masked) return socket.destroy();
    if (length === 126) {
      if (buffer.length < 4) break;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) break;
      const longLength = buffer.readBigUInt64BE(2);
      if (longLength > BigInt(MAX_WS_MESSAGE)) return socket.destroy();
      length = Number(longLength);
      offset = 10;
    }
    if (length > MAX_WS_MESSAGE) return socket.destroy();
    if (buffer.length < offset + 4 + length) break;
    const mask = buffer.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.from(buffer.subarray(offset, offset + length));
    for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
    buffer = buffer.subarray(offset + length);
    if (opcode === 8) {
      socket.end(encodeWsFrame(8, payload));
      break;
    }
    if (opcode === 9) {
      socket.write(encodeWsFrame(10, payload));
      continue;
    }
    if (opcode === 1) handleClientMessage(socket, payload);
  }
  return buffer;
}

function attachWsSocket(socket, head) {
  let pending = Buffer.alloc(0);
  socket.helloAccepted = false;
  socket.lastInputAt = 0;
  activeSocket = socket;
  if (disconnectTimer) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  socket.on("data", (chunk) => {
    pending = parseWsFrames(socket, Buffer.concat([pending, chunk]));
  });
  socket.on("close", () => {
    if (activeSocket === socket) activeSocket = null;
    if (socket.helloAccepted) writeInput({ buttons: {}, axes: { x: 0, y: 0 } });
    if (socket.helloAccepted && state === "ready" && !stopping) {
      disconnectTimer = setTimeout(() => shutdown(), DISCONNECT_GRACE_MS);
      disconnectTimer.unref();
    }
  });
  socket.on("error", () => {
    if (activeSocket === socket) activeSocket = null;
    if (socket.helloAccepted) writeInput({ buttons: {}, axes: { x: 0, y: 0 } });
    if (socket.helloAccepted && state === "ready" && !stopping) {
      disconnectTimer = setTimeout(() => shutdown(), DISCONNECT_GRACE_MS);
      disconnectTimer.unref();
    }
  });
  if (head.length) pending = parseWsFrames(socket, head);
}

function startVideoCapture() {
  const ffmpeg = spawnChild("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-fflags", "nobuffer",
    "-f", "x11grab", "-framerate", "30", "-video_size", "960x544",
    "-i", process.env.DISPLAY || ":99.0",
    "-an", "-c:v", "mjpeg", "-q:v", "7",
    "-f", "mjpeg", "pipe:1"
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let pending = Buffer.alloc(0);
  ffmpeg.stdout.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length > 4) {
      const start = pending.indexOf(Buffer.from([0xff, 0xd8]));
      if (start < 0) {
        pending = pending[pending.length - 1] === 0xff ? pending.subarray(pending.length - 1) : Buffer.alloc(0);
        break;
      }
      const end = pending.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
      if (end < 0) {
        if (start > 0) pending = pending.subarray(start);
        break;
      }
      broadcastBinary(1, pending.subarray(start, end + 2));
      pending = pending.subarray(end + 2);
    }
    if (pending.length > 4 * 1024 * 1024) pending = Buffer.alloc(0);
  });
  return ffmpeg;
}

function startAudioCapture() {
  const ffmpeg = spawnChild("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-fflags", "nobuffer",
    "-f", "pulse", "-i", "psp_audio.monitor", "-ac", "2",
    "-ar", "48000", "-c:a", "pcm_s16le", "-flush_packets", "1",
    "-f", "s16le", "pipe:1"
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let pending = Buffer.alloc(0);
  ffmpeg.stdout.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    const alignedLength = pending.length - (pending.length % 4);
    if (alignedLength) {
      broadcastBinary(2, pending.subarray(0, alignedLength));
      pending = pending.subarray(alignedLength);
    }
  });
  return ffmpeg;
}

async function startRunner() {
  assertConfig();
  const session = await login();
  const gamePath = await downloadGame(session.apiKey, session.keys);
  await startInputBridge();
  const configDir = path.join(os.homedir(), ".config", "PPSSPP", "PSP", "SYSTEM");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "ppsspp.ini"),
    "[Graphics]\nAutoFrameSkip = True\nFrameSkip = 1\nInternalResolution = 1\n", { mode: 0o600 });
  const emulator = spawnChild(process.env.PPSSPP_BIN, ["--fullscreen", gamePath], {
    env: Object.assign({}, process.env, { LIBGL_ALWAYS_SOFTWARE: "1", PULSE_SINK: "psp_audio" })
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 5000);
    emulator.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("PPSSPP exited during startup (code " + code + ")."));
    });
  });
  startVideoCapture();
  startAudioCapture();
  state = "ready";
  console.log("Cloud PSP session is ready; stream endpoint is waiting for the TV app.");
}

function shutdown(exitCode) {
  if (stopping) return;
  stopping = true;
  processExitCode = exitCode || 0;
  state = "stopping";
  if (inputBridge && inputBridge.stdin.writable) {
    inputBridge.stdin.write('{"type":"stop"}\n');
    inputBridge.stdin.end();
  }
  for (const child of children) {
    if (!child.killed) child.kill("SIGTERM");
  }
  if (activeSocket && !activeSocket.destroyed) activeSocket.end(encodeWsFrame(8, Buffer.alloc(0)));
  const finish = () => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    process.exit(processExitCode);
  };
  if (server.listening) {
    try { server.close(finish); } catch (error) { finish(); }
  } else {
    finish();
  }
  setTimeout(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    process.exit(processExitCode);
  }, 5000).unref();
}

const server = http.createServer((request, response) => {
  if (request.method === "GET" && request.url === "/health") {
    response.writeHead(state === "ready" ? 200 : (state === "error" ? 503 : 202), {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({ state, error: failure || undefined }));
    return;
  }
  response.writeHead(404, { "Cache-Control": "no-store" });
  response.end();
});

server.on("upgrade", (request, socket, head) => {
  const requestedProtocols = (request.headers["sec-websocket-protocol"] || "").split(",").map((part) => part.trim());
  const presentedToken = requestedProtocols.find((protocol) => protocol !== "filen-psp") || "";
  const tokenMatches = presentedToken.length === token.length &&
    crypto.timingSafeEqual(Buffer.from(presentedToken), Buffer.from(token));
  if (request.url !== "/stream" || !requestedProtocols.includes("filen-psp") ||
      !tokenMatches || state !== "ready") {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    socket.destroy();
    return;
  }
  if (activeSocket && !activeSocket.destroyed) {
    socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    socket.destroy();
    return;
  }
  if (disconnectTimer) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  const accept = crypto.createHash("sha1")
    .update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  const responseHeaders = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Accept: " + accept,
    "Sec-WebSocket-Protocol: filen-psp",
    "\r\n"
  ];
  socket.write(responseHeaders.join("\r\n"));
  attachWsSocket(socket, head);
});

server.on("error", (error) => {
  failure = "The local stream server could not start.";
  state = "error";
  console.error("Stream server error:", error.message);
  if (require.main === module) shutdown(1);
});

module.exports = { decryptMetadata, encryptionKey, UUID };

if (require.main === module) {
  server.listen(port, "127.0.0.1");
  process.once("SIGTERM", () => shutdown());
  process.once("SIGINT", () => shutdown());
  startRunner().catch((error) => {
    failure = error.message || "Cloud PSP startup failed.";
    state = "error";
    console.error(failure);
    shutdown(1);
  });
}
