import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_EXT_PORT = 9223;
const DEFAULT_CDP_PORT = 9222;
const DEFAULT_AUTH_TIMEOUT_MS = 5000;
const DEFAULT_COMMAND_TIMEOUT_MS = 45000;
const DEFAULT_MAX_FRAME_SIZE = 64 * 1024 * 1024;
const DEFAULT_PRE_AUTH_MAX_FRAME_SIZE = 4096;
const MAX_DOWNLOAD_HISTORY = 20;
const MAX_IDENTITY_NAME_LEN = 48;
const MAX_IDENTITY_PLATFORM_LEN = 48;
const MAX_IDENTITY_VERSION_LEN = 32;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_CAPABILITIES = 24;
const MAX_UNAUTH_EXT_SOCKETS = 8;
const MIN_TOKEN_LENGTH = 16;
const DEFAULT_ROOM = "default";
const ROOM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const PAIR_CODE_RE = /^\d{6}$/;
const DEFAULT_PAIR_CODE_TTL_MS = 120000;
const MAX_PAIR_CODES = 32;
const MAX_PAIRED_TOKENS = 256;
const MAX_PAIR_BODY_BYTES = 1024;
const MAX_PAIR_EXCHANGE_PER_MIN = 10;
const MAX_PAIR_FAILURES = 5;
const PAIR_RATE_WINDOW_MS = 60000;
const PAIR_LOCKOUT_MS = 60000;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

export function tokensEqual(provided, expectedDigest) {
  if (typeof provided !== "string" || provided.length === 0) {
    return false;
  }
  return timingSafeEqual(sha256(provided), expectedDigest);
}

export function validateToken(token) {
  if (typeof token !== "string") {
    throw new Error("BROWSER_RELAY_TOKEN is required (fail-closed).");
  }
  if (token.trim().length < MIN_TOKEN_LENGTH || token !== token.trim()) {
    throw new Error(
      `BROWSER_RELAY_TOKEN must be at least ${MIN_TOKEN_LENGTH} non-whitespace characters with no leading/trailing spaces.`,
    );
  }
  return token;
}

export function computeAcceptKey(clientKey) {
  return createHash("sha1")
    .update(clientKey + WS_MAGIC_GUID, "utf8")
    .digest("base64");
}

export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function encodeClosePayload(code, reason = "") {
  const reasonBuf = Buffer.from(String(reason), "utf8").subarray(0, 123);
  const buf = Buffer.allocUnsafe(2 + reasonBuf.length);
  buf.writeUInt16BE(code, 0);
  reasonBuf.copy(buf, 2);
  return buf;
}

function isLoopbackHostname(hostname) {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function isAllowedCdpHost(hostHeader) {
  if (typeof hostHeader !== "string" || hostHeader.trim() === "") {
    return true;
  }
  try {
    const parsed = new URL(`http://${hostHeader.trim()}`);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function isAllowedCdpOrigin(originHeader) {
  if (originHeader === undefined || originHeader === "") {
    return true;
  }
  if (typeof originHeader !== "string") {
    return false;
  }
  try {
    const parsed = new URL(originHeader.trim());
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLoopbackHostname(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function createWsConnection(
  socket,
  { maxFrameSize = DEFAULT_MAX_FRAME_SIZE, onText, onClose, onPong } = {},
) {
  let closed = false;
  let closeSent = false;
  let currentMaxFrameSize = maxFrameSize;
  let bufferChunks = [];
  let bufferLen = 0;
  let destroyTimer = null;
  let fragOpcode = null;
  let fragParts = [];
  let fragSize = 0;

  socket.setNoDelay(true);

  const safeWrite = (buf) => {
    if (!socket.destroyed && socket.writable) {
      socket.write(buf);
    }
  };

  const peekBuffer = (needed) => {
    if (bufferChunks.length === 0) {
      return Buffer.alloc(0);
    }
    if (bufferChunks[0].length >= needed) {
      return bufferChunks[0];
    }
    const merged = Buffer.concat(bufferChunks, bufferLen);
    bufferChunks = [merged];
    return merged;
  };

  const consumeBuffer = (count) => {
    bufferLen -= count;
    let remaining = count;
    while (remaining > 0 && bufferChunks.length > 0) {
      const head = bufferChunks[0];
      if (head.length <= remaining) {
        remaining -= head.length;
        bufferChunks.shift();
      } else {
        bufferChunks[0] = head.subarray(remaining);
        remaining = 0;
      }
    }
  };

  const clearDestroyTimer = () => {
    if (destroyTimer !== null) {
      clearTimeout(destroyTimer);
      destroyTimer = null;
    }
  };

  const scheduleDestroy = () => {
    if (destroyTimer !== null || socket.destroyed) {
      return;
    }
    destroyTimer = setTimeout(() => {
      destroyTimer = null;
      if (!socket.destroyed) {
        socket.destroy();
      }
    }, 500);
    destroyTimer.unref?.();
  };

  const finishClose = (code = 1006, reason = "") => {
    if (closed) {
      return;
    }
    closed = true;
    clearDestroyTimer();
    bufferChunks = [];
    bufferLen = 0;
    fragParts = [];
    fragSize = 0;
    if (onClose) {
      onClose(code, reason);
    }
  };

  const sendClose = (code = 1000, reason = "") => {
    if (closeSent || socket.destroyed) {
      return;
    }
    closeSent = true;
    safeWrite(encodeFrame(0x08, encodeClosePayload(code, reason)));
    socket.end();
    scheduleDestroy();
  };

  const fail = (code, reason) => {
    sendClose(code, reason);
    finishClose(code, reason);
  };

  const sendText = (text) => {
    if (closed || closeSent || socket.destroyed) {
      return false;
    }
    safeWrite(encodeFrame(0x01, Buffer.from(text, "utf8")));
    return true;
  };

  const sendJson = (obj) => sendText(JSON.stringify(obj));

  const sendPing = (payload = Buffer.alloc(0)) => {
    if (closed || closeSent || socket.destroyed) {
      return false;
    }
    safeWrite(encodeFrame(0x09, payload));
    return true;
  };

  const handleDataMessage = (opcode, payload) => {
    if (opcode === 0x01) {
      let text;
      try {
        text = utf8Decoder.decode(payload);
      } catch {
        fail(1007, "Invalid UTF-8 payload");
        return;
      }
      if (onText) {
        onText(text);
      }
    }
  };

  const processBuffer = () => {
    while (!closed && bufferLen >= 2) {
      const head2 = peekBuffer(2);
      const b0 = head2[0];
      const b1 = head2[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        fail(1002, "Unexpected RSV bits");
        return;
      }
      if (!masked) {
        fail(1002, "Client frames must be masked");
        return;
      }

      if (payloadLen === 126) {
        if (bufferLen < 4) {
          return;
        }
        payloadLen = peekBuffer(4).readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (bufferLen < 10) {
          return;
        }
        const bigLen = peekBuffer(10).readBigUInt64BE(2);
        if (bigLen > BigInt(currentMaxFrameSize)) {
          fail(1009, "Frame exceeds maximum size");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > currentMaxFrameSize) {
        fail(1009, "Frame exceeds maximum size");
        return;
      }

      const isControl = opcode >= 0x08;
      if (isControl && (!fin || payloadLen > 125)) {
        fail(1002, "Invalid control frame");
        return;
      }

      const frameTotal = offset + 4 + payloadLen;
      if (bufferLen < frameTotal) {
        return;
      }

      const frameBuf = peekBuffer(frameTotal);
      const maskStart = offset;
      const dataStart = offset + 4;
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = frameBuf[dataStart + i] ^ frameBuf[maskStart + (i & 3)];
      }
      consumeBuffer(frameTotal);

      if (opcode === 0x08) {
        if (payload.length === 1) {
          fail(1002, "Invalid close frame payload");
          return;
        }
        let code = 1005;
        let reason = "";
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          try {
            reason = utf8Decoder.decode(payload.subarray(2));
          } catch {
            fail(1007, "Invalid UTF-8 in close reason");
            return;
          }
        }
        if (!closeSent) {
          sendClose(code === 1005 ? 1000 : code, reason);
        }
        finishClose(code, reason);
        return;
      }
      if (opcode === 0x09) {
        if (!closeSent && !socket.destroyed) {
          safeWrite(encodeFrame(0x0a, payload));
        }
        continue;
      }
      if (opcode === 0x0a) {
        if (onPong) {
          onPong(payload);
        }
        continue;
      }

      if (opcode === 0x00) {
        if (fragOpcode === null) {
          fail(1002, "Unexpected continuation frame");
          return;
        }
        fragSize += payload.length;
        if (fragSize > currentMaxFrameSize) {
          fail(1009, "Fragmented message exceeds maximum size");
          return;
        }
        fragParts.push(payload);
        if (fin) {
          const full = Buffer.concat(fragParts, fragSize);
          const msgOpcode = fragOpcode;
          fragOpcode = null;
          fragParts = [];
          fragSize = 0;
          handleDataMessage(msgOpcode, full);
        }
        continue;
      }

      if (opcode === 0x01 || opcode === 0x02) {
        if (fragOpcode !== null) {
          fail(1002, "Expected continuation frame");
          return;
        }
        if (fin) {
          handleDataMessage(opcode, payload);
        } else {
          fragOpcode = opcode;
          fragParts = [payload];
          fragSize = payload.length;
        }
        continue;
      }

      fail(1002, "Unsupported opcode");
      return;
    }
  };

  socket.on("data", (chunk) => {
    if (closed) {
      return;
    }
    bufferChunks.push(chunk);
    bufferLen += chunk.length;
    processBuffer();
  });

  socket.on("end", () => {
    if (!closeSent && !socket.destroyed) {
      socket.end();
    }
    finishClose(1006, "eof");
  });
  socket.on("close", () => finishClose(1006, ""));
  socket.on("error", () => {
    socket.destroy();
    finishClose(1006, "socket_error");
  });

  return {
    sendText,
    sendJson,
    sendPing,
    setMaxFrameSize: (limit) => {
      currentMaxFrameSize = limit;
    },
    close: (code = 1000, reason = "") => {
      sendClose(code, reason);
      finishClose(code, reason);
    },
    destroy: () => {
      socket.destroy();
      finishClose(1006, "destroyed");
    },
    isOpen: () => !closed && !closeSent && !socket.destroyed,
  };
}

function rejectUpgrade(socket, statusCode, message) {
  if (!socket.destroyed && socket.writable) {
    socket.write(
      `HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
    );
  }
  socket.destroy();
}

function acceptUpgrade(req, socket, head, wsOptions) {
  if (req.method !== "GET") {
    rejectUpgrade(socket, 405, "Method Not Allowed");
    return null;
  }
  const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
  const connection = String(req.headers.connection ?? "")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim());
  const version = String(req.headers["sec-websocket-version"] ?? "");
  const key = String(req.headers["sec-websocket-key"] ?? "").trim();

  if (
    upgrade !== "websocket" ||
    !connection.includes("upgrade") ||
    version !== "13" ||
    key.length === 0
  ) {
    rejectUpgrade(socket, 400, "Bad Request");
    return null;
  }

  const accept = computeAcceptKey(key);
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "\r\n",
    ].join("\r\n"),
  );

  const conn = createWsConnection(socket, wsOptions);
  if (head && head.length > 0) {
    socket.emit("data", head);
  }
  return conn;
}

function sendJsonHttp(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function normalizePairCode(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const digits = raw.replace(/[\s-]/g, "");
  return PAIR_CODE_RE.test(digits) ? digits : null;
}

function formatPairCode(digits) {
  return `${digits.slice(0, 3)}-${digits.slice(3)}`;
}

function isValidRoomId(raw) {
  return typeof raw === "string" && ROOM_ID_RE.test(raw);
}

function isAllowedPairOrigin(originHeader) {
  if (originHeader === undefined || originHeader === "") {
    return true;
  }
  if (typeof originHeader !== "string") {
    return false;
  }
  return originHeader.trim().toLowerCase().startsWith("chrome-extension://");
}

function readJsonBody(
  req,
  { maxBytes = MAX_PAIR_BODY_BYTES, requireJsonContentType = false } = {},
) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;

    const fail = (status, code) => {
      if (settled) {
        return;
      }
      settled = true;
      const err = new Error(code);
      err.status = status;
      err.code = code;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) {
        return;
      }
      size += chunk.length;
      if (size > maxBytes) {
        req.resume();
        fail(413, "payload_too_large");
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      if (size === 0) {
        resolve({});
        return;
      }
      if (requireJsonContentType) {
        const ct = String(req.headers["content-type"] ?? "").toLowerCase();
        if (!ct.includes("application/json")) {
          const err = new Error("unsupported_media_type");
          err.status = 415;
          err.code = "unsupported_media_type";
          reject(err);
          return;
        }
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("invalid_json");
          err.status = 400;
          err.code = "invalid_json";
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error("invalid_json");
        err.status = 400;
        err.code = "invalid_json";
        reject(err);
      }
    });

    req.on("error", () => fail(400, "bad_request"));
  });
}

function parseCdpRoute(pathname) {
  if (pathname.startsWith("/rooms/")) {
    const rest = pathname.slice("/rooms/".length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx === -1) {
      return { error: 404 };
    }
    let room;
    try {
      room = decodeURIComponent(rest.slice(0, slashIdx));
    } catch {
      return { error: 400 };
    }
    if (!isValidRoomId(room)) {
      return { error: 400 };
    }
    return {
      room,
      subpath: rest.slice(slashIdx),
      prefix: `/rooms/${encodeURIComponent(room)}`,
    };
  }
  return { room: DEFAULT_ROOM, subpath: pathname, prefix: "" };
}

function stripControlText(value, maxLen) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufe00-\ufe0f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function sanitizeIdentity(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const rawDeviceId = stripControlText(raw.deviceId, 32);
  const deviceId = rawDeviceId && DEVICE_ID_RE.test(rawDeviceId) ? rawDeviceId : "";
  const deviceName = stripControlText(raw.deviceName, MAX_IDENTITY_NAME_LEN);
  const platform = stripControlText(raw.platform, MAX_IDENTITY_PLATFORM_LEN);
  const browserVersion = stripControlText(raw.browserVersion, MAX_IDENTITY_VERSION_LEN);
  if (!deviceId && !deviceName && !platform) {
    return null;
  }
  return {
    deviceId,
    deviceName: deviceName || "My Browser",
    platform: platform || "Chrome",
    browserVersion,
  };
}

function sanitizeBrowserInfo(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const capabilities = Array.isArray(raw.capabilities)
    ? raw.capabilities
        .map((c) => stripControlText(c, 32))
        .filter(Boolean)
        .slice(0, MAX_CAPABILITIES)
    : [];
  return {
    product: stripControlText(raw.product, 64) || "Chrome/Relay",
    userAgent: stripControlText(raw.userAgent, 256) || "MyBrowserRelay/1.0",
    protocolVersion: stripControlText(raw.protocolVersion, 16) || "1.3",
    fullAccess: Boolean(raw.fullAccess),
    capabilities,
  };
}

function sanitizeDownload(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const rawName = stripControlText(raw.filename, 160);
  const baseName = rawName.split(/[\\/]/).pop() || "";
  return {
    id: typeof raw.id === "number" || typeof raw.id === "string" ? String(raw.id).slice(0, 48) : "",
    filename: baseName,
    state: stripControlText(raw.state, 24) || "in_progress",
    mime: stripControlText(raw.mime, 64),
    totalBytes:
      typeof raw.totalBytes === "number" && Number.isFinite(raw.totalBytes) && raw.totalBytes >= 0
        ? Math.floor(raw.totalBytes)
        : 0,
    updatedAt:
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : Date.now(),
  };
}

function buildTargetInfo(tab, attached) {
  return {
    targetId: tab.targetId,
    type: "page",
    title: tab.title,
    url: tab.url,
    attached,
    canAccessOpener: false,
  };
}

function jsonRpcError(id, code, message, sessionId) {
  const msg = { id, error: { code, message } };
  if (sessionId !== undefined) {
    msg.sessionId = sessionId;
  }
  return msg;
}

function jsonRpcResult(id, result, sessionId) {
  const msg = { id, result };
  if (sessionId !== undefined) {
    msg.sessionId = sessionId;
  }
  return msg;
}

export async function startRelayServer(options = {}) {
  const rawToken =
    options.token !== undefined ? options.token : process.env.BROWSER_RELAY_TOKEN;
  const pairMode = Boolean(
    options.pairMode ?? process.env.RELAY_PAIR_MODE === "1",
  );
  const expectedDigest =
    rawToken !== undefined || !pairMode ? sha256(validateToken(rawToken)) : null;
  const extPort = Number(
    options.extPort ?? process.env.RELAY_EXT_PORT ?? DEFAULT_EXT_PORT,
  );
  const cdpPort = Number(
    options.cdpPort ?? process.env.RELAY_CDP_PORT ?? DEFAULT_CDP_PORT,
  );
  const authTimeoutMs = Number(
    options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
  );
  const commandTimeoutMs = Number(
    options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
  );
  const pairCodeTtlMs = Number(
    options.pairCodeTtlMs ?? DEFAULT_PAIR_CODE_TTL_MS,
  );
  const pairLockoutMs = Number(options.pairLockoutMs ?? PAIR_LOCKOUT_MS);
  const maxFrameSize = Number(options.maxFrameSize ?? DEFAULT_MAX_FRAME_SIZE);
  const preAuthMaxFrameSize = Math.min(
    maxFrameSize,
    DEFAULT_PRE_AUTH_MAX_FRAME_SIZE,
  );
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));

  let unauthExtCount = 0;
  let nextRelayCmdId = 1;
  let pairConsecutiveFailures = 0;
  let pairLockoutUntil = 0;
  let pairExchangeTimestamps = [];
  const pairCodes = new Map();
  const pairedTokens = [];
  const rooms = new Map();

  const getRoom = (roomId, create = true) => {
    let room = rooms.get(roomId);
    if (!room && create) {
      room = {
        id: roomId,
        activeExt: null,
        activeExtPaired: false,
        activeTokenDigest: null,
        activeTab: null,
        tabs: new Map(),
        identity: null,
        browserInfo: null,
        downloads: [],
        nextSessionSeq: 1,
        pendingCommands: new Map(),
        cdpClients: new Set(),
      };
      rooms.set(roomId, room);
    }
    return room ?? null;
  };

  getRoom(DEFAULT_ROOM);

  const pruneExpiredPairCodes = (now = Date.now()) => {
    for (const [id, entry] of pairCodes.entries()) {
      if (entry.expiresAt <= now) {
        pairCodes.delete(id);
      }
    }
  };

  const createPairCode = (roomId = DEFAULT_ROOM) => {
    if (!isValidRoomId(roomId)) {
      throw new Error("Invalid room ID.");
    }
    const now = Date.now();
    pruneExpiredPairCodes(now);
    while (pairCodes.size >= MAX_PAIR_CODES) {
      const oldestKey = pairCodes.keys().next().value;
      pairCodes.delete(oldestKey);
    }
    const digits = String(randomInt(100000, 1000000));
    const id = randomBytes(8).toString("hex");
    const expiresAt = now + pairCodeTtlMs;
    pairCodes.set(id, {
      digest: sha256(digits),
      room: roomId,
      expiresAt,
    });
    getRoom(roomId);
    return {
      code: formatPairCode(digits),
      room: roomId,
      expiresAt,
      expiresInMs: pairCodeTtlMs,
    };
  };

  const resolveTokenRoom = (provided) => {
    if (typeof provided !== "string" || provided.length === 0) {
      return null;
    }
    const candidate = sha256(provided);
    let matchedRoom = null;
    let matchedPaired = false;
    let matchedDigest = null;
    if (expectedDigest && timingSafeEqual(candidate, expectedDigest)) {
      matchedRoom = DEFAULT_ROOM;
      matchedDigest = expectedDigest;
    }
    for (const entry of pairedTokens) {
      if (timingSafeEqual(candidate, entry.digest) && matchedRoom === null) {
        matchedRoom = entry.room;
        matchedPaired = true;
        matchedDigest = entry.digest;
      }
    }
    return matchedRoom === null
      ? null
      : { room: matchedRoom, paired: matchedPaired, digest: matchedDigest };
  };

  const anyRoomConnected = () => {
    for (const room of rooms.values()) {
      if (room.activeExt !== null) {
        return true;
      }
    }
    return false;
  };

  const hasSessionForTarget = (client, targetId) => {
    for (const tid of client.sessions.values()) {
      if (tid === targetId) {
        return true;
      }
    }
    return false;
  };

  const attachClientToTarget = (room, client, targetId) => {
    const sessionId = `session-${room.nextSessionSeq++}`;
    client.sessions.set(sessionId, targetId);
    return sessionId;
  };

  const syncPrimaryTab = (room) => {
    if (room.activeTab && room.tabs.has(room.activeTab.targetId)) {
      room.activeTab = room.tabs.get(room.activeTab.targetId);
      return;
    }
    const next = room.tabs.values().next().value ?? null;
    room.activeTab = next;
  };

  const getRoomTab = (room, targetId) => {
    if (!room) {
      return null;
    }
    if (targetId && room.tabs.has(targetId)) {
      return room.tabs.get(targetId);
    }
    return room.activeTab ?? room.tabs.values().next().value ?? null;
  };

  const getRoomTabList = (room) => {
    if (!room) {
      return [];
    }
    return Array.from(room.tabs.values());
  };

  const rejectAllPending = (room, message, targetId = null) => {
    for (const [relayId, entry] of room.pendingCommands.entries()) {
      if (targetId !== null && entry.targetId !== targetId) {
        continue;
      }
      clearTimeout(entry.timer);
      room.pendingCommands.delete(relayId);
      if (entry.client.ws.isOpen()) {
        entry.client.ws.sendJson(
          jsonRpcError(entry.id, -32000, message, entry.sessionId),
        );
      }
    }
  };

  const notifyTabAttached = (room, tab) => {
    for (const client of room.cdpClients) {
      if (client.mode !== "browser" || !client.ws.isOpen()) {
        continue;
      }
      if (client.discoverTargets) {
        client.ws.sendJson({
          method: "Target.targetCreated",
          params: {
            targetInfo: buildTargetInfo(
              tab,
              hasSessionForTarget(client, tab.targetId),
            ),
          },
        });
      }
      if (client.autoAttach && !hasSessionForTarget(client, tab.targetId)) {
        const sessionId = attachClientToTarget(room, client, tab.targetId);
        client.ws.sendJson({
          method: "Target.attachedToTarget",
          params: {
            sessionId,
            targetInfo: buildTargetInfo(tab, true),
            waitingForDebugger: false,
          },
        });
      }
    }
  };

  const notifyTabDetached = (room, tab, reason = "detached") => {
    if (!tab) {
      return;
    }
    for (const client of room.cdpClients) {
      if (!client.ws.isOpen()) {
        continue;
      }
      if (client.mode === "browser") {
        for (const [childSid, info] of client.childSessions.entries()) {
          if (info.targetId === tab.targetId) {
            client.childSessions.delete(childSid);
            client.ws.sendJson({
              method: "Target.detachedFromTarget",
              params: { sessionId: childSid, targetId: info.childTargetId || tab.targetId },
            });
          }
        }
        for (const [sessionId, targetId] of client.sessions.entries()) {
          if (targetId === tab.targetId) {
            client.sessions.delete(sessionId);
            client.ws.sendJson({
              method: "Target.detachedFromTarget",
              params: { sessionId, targetId },
            });
          }
        }
        if (client.discoverTargets) {
          client.ws.sendJson({
            method: "Target.targetDestroyed",
            params: { targetId: tab.targetId },
          });
        }
      } else if (client.targetId === tab.targetId) {
        client.ws.sendJson({
          method: "Inspector.detached",
          params: { reason },
        });
      }
    }
  };

  const removeRoomTab = (room, targetId, reason = "Tab closed") => {
    const prev = room.tabs.get(targetId);
    if (!prev) {
      return;
    }
    room.tabs.delete(targetId);
    if (room.activeTab?.targetId === targetId) {
      room.activeTab = null;
      syncPrimaryTab(room);
    }
    rejectAllPending(room, reason, targetId);
    notifyTabDetached(room, prev, reason);
  };

  const clearActiveTab = (room, reason) => {
    const existing = getRoomTabList(room);
    room.tabs.clear();
    room.activeTab = null;
    rejectAllPending(room, reason);
    for (const tab of existing) {
      notifyTabDetached(room, tab, reason);
    }
  };

  const clearRoomSessionState = (room) => {
    room.identity = null;
    room.browserInfo = null;
    room.downloads = [];
  };

  const upsertRoomTab = (room, rawTab, { makePrimary = false } = {}) => {
    const tabId = rawTab?.tabId;
    if (typeof tabId !== "number" && typeof tabId !== "string") {
      return null;
    }
    const targetId =
      typeof rawTab.targetId === "string" && rawTab.targetId.trim()
        ? rawTab.targetId.trim()
        : `tab-${tabId}`;
    const prev = room.tabs.get(targetId);
    const next = {
      tabId,
      targetId,
      title: typeof rawTab.title === "string" ? rawTab.title : prev?.title || "",
      url: typeof rawTab.url === "string" ? rawTab.url : prev?.url || "",
      dialogBlocked:
        typeof rawTab.dialogBlocked === "boolean"
          ? rawTab.dialogBlocked
          : Boolean(prev?.dialogBlocked),
    };
    const isNew = !prev;
    room.tabs.set(targetId, next);
    if (makePrimary || !room.activeTab) {
      room.activeTab = next;
    } else if (room.activeTab.targetId === targetId) {
      room.activeTab = next;
    }
    if (isNew) {
      notifyTabAttached(room, next);
    } else {
      for (const client of room.cdpClients) {
        if (
          client.mode === "browser" &&
          client.discoverTargets &&
          client.ws.isOpen()
        ) {
          client.ws.sendJson({
            method: "Target.targetInfoChanged",
            params: {
              targetInfo: buildTargetInfo(
                next,
                hasSessionForTarget(client, next.targetId),
              ),
            },
          });
        }
      }
    }
    return next;
  };

  const revokeRoom = (roomId) => {
    if (!isValidRoomId(roomId)) {
      throw new Error("Invalid room ID.");
    }
    let revoked = 0;
    for (let i = pairedTokens.length - 1; i >= 0; i--) {
      if (pairedTokens[i].room === roomId) {
        pairedTokens.splice(i, 1);
        revoked += 1;
      }
    }
    for (const [id, entry] of pairCodes.entries()) {
      if (entry.room === roomId) {
        pairCodes.delete(id);
      }
    }
    const room = getRoom(roomId, false);
    if (room) {
      if (room.activeExt && room.activeExtPaired) {
        const stale = room.activeExt;
        room.activeExt = null;
        room.activeExtPaired = false;
        room.activeTokenDigest = null;
        clearRoomSessionState(room);
        clearActiveTab(room, "Room token revoked");
        stale.close(4001, "Token revoked");
      } else if (!room.activeExt) {
        clearRoomSessionState(room);
      }
    }
    return { ok: true, room: roomId, revoked };
  };

  const extServer = http.createServer(async (req, res) => {
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      sendJsonHttp(res, 400, { ok: false, error: "bad_request" });
      return;
    }
    if (req.method === "GET" && pathname === "/healthz") {
      sendJsonHttp(res, 200, { ok: true, connected: anyRoomConnected() });
      return;
    }
    if (req.method === "POST" && pathname === "/pair/exchange") {
      if (!isAllowedPairOrigin(req.headers.origin)) {
        sendJsonHttp(res, 403, { ok: false, error: "forbidden_origin" });
        return;
      }
      const now = Date.now();
      pruneExpiredPairCodes(now);
      if (pairLockoutUntil > now) {
        const retryAfter = Math.max(
          1,
          Math.ceil((pairLockoutUntil - now) / 1000),
        );
        sendJsonHttp(
          res,
          429,
          { ok: false, error: "too_many_attempts" },
          { "Retry-After": String(retryAfter) },
        );
        return;
      }
      pairExchangeTimestamps = pairExchangeTimestamps.filter(
        (ts) => now - ts < PAIR_RATE_WINDOW_MS,
      );
      if (pairExchangeTimestamps.length >= MAX_PAIR_EXCHANGE_PER_MIN) {
        const retryAfter = Math.max(
          1,
          Math.ceil(
            (PAIR_RATE_WINDOW_MS - (now - pairExchangeTimestamps[0])) / 1000,
          ),
        );
        sendJsonHttp(
          res,
          429,
          { ok: false, error: "rate_limited" },
          { "Retry-After": String(retryAfter) },
        );
        return;
      }
      pairExchangeTimestamps.push(now);

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const extra = err.status === 413 ? { Connection: "close" } : {};
        sendJsonHttp(
          res,
          err.status ?? 400,
          { ok: false, error: err.code ?? "bad_request" },
          extra,
        );
        return;
      }

      const digits = normalizePairCode(body.code);
      if (!digits) {
        sendJsonHttp(res, 400, { ok: false, error: "invalid_code_format" });
        return;
      }

      const candidate = sha256(digits);
      let matchedId = null;
      let matchedRoom = null;
      for (const [id, entry] of pairCodes.entries()) {
        if (timingSafeEqual(candidate, entry.digest) && matchedId === null) {
          matchedId = id;
          matchedRoom = entry.room;
        }
      }

      if (matchedId === null) {
        pairConsecutiveFailures += 1;
        if (pairConsecutiveFailures >= MAX_PAIR_FAILURES) {
          pairConsecutiveFailures = 0;
          pairLockoutUntil = now + pairLockoutMs;
          sendJsonHttp(
            res,
            429,
            { ok: false, error: "too_many_attempts" },
            { "Retry-After": String(Math.max(1, Math.ceil(pairLockoutMs / 1000))) },
          );
          return;
        }
        sendJsonHttp(res, 401, { ok: false, error: "invalid_or_expired_code" });
        return;
      }

      pairCodes.delete(matchedId);
      pairConsecutiveFailures = 0;
      const deviceToken = randomBytes(32).toString("base64url");
      while (pairedTokens.length >= MAX_PAIRED_TOKENS) {
        const evicted = pairedTokens.shift();
        const evictedRoom = getRoom(evicted.room, false);
        if (
          evictedRoom?.activeExt &&
          evictedRoom.activeTokenDigest &&
          timingSafeEqual(evictedRoom.activeTokenDigest, evicted.digest)
        ) {
          const stale = evictedRoom.activeExt;
          evictedRoom.activeExt = null;
          evictedRoom.activeExtPaired = false;
          evictedRoom.activeTokenDigest = null;
          clearRoomSessionState(evictedRoom);
          clearActiveTab(evictedRoom, "Token evicted");
          stale.close(4001, "Token revoked");
        } else if (evictedRoom && !evictedRoom.activeExt) {
          clearRoomSessionState(evictedRoom);
        }
      }
      pairedTokens.push({
        digest: sha256(deviceToken),
        room: matchedRoom,
        createdAt: now,
      });
      getRoom(matchedRoom);
      log(`[my-browser] paired device room=${matchedRoom}`);
      sendJsonHttp(res, 200, { token: deviceToken, room: matchedRoom });
      return;
    }
    sendJsonHttp(res, 404, { ok: false, error: "not_found" });
  });

  extServer.on("upgrade", (req, socket, head) => {
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    if (pathname !== "/ext") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    if (unauthExtCount >= MAX_UNAUTH_EXT_SOCKETS) {
      rejectUpgrade(socket, 503, "Too Many Pending Connections");
      return;
    }

    let authed = false;
    let extRoom = null;
    let countedUnauth = true;
    unauthExtCount += 1;
    const releaseUnauth = () => {
      if (countedUnauth) {
        countedUnauth = false;
        unauthExtCount = Math.max(0, unauthExtCount - 1);
      }
    };
    let conn = null;
    const authTimer = setTimeout(() => {
      if (!authed && conn) {
        conn.close(4001, "Authentication timeout");
      }
    }, authTimeoutMs);

    const handleAuthedMessage = (msg) => {
      if (!msg || typeof msg !== "object" || !extRoom) {
        return;
      }
      if (msg.type === "ping") {
        conn.sendJson({ type: "pong" });
        return;
      }
      if (msg.type === "identity") {
        const sanitized = sanitizeIdentity(msg);
        if (sanitized) {
          extRoom.identity = sanitized;
        }
        return;
      }
      if (msg.type === "browser_info") {
        const info = sanitizeBrowserInfo(msg);
        if (info) {
          extRoom.browserInfo = info;
          if (!info.fullAccess) {
            extRoom.downloads = [];
          }
        }
        return;
      }
      if (msg.type === "download") {
        if (!extRoom.browserInfo?.fullAccess) {
          return;
        }
        const item = sanitizeDownload(msg.download ?? msg);
        if (item) {
          const existingIdx = item.id
            ? extRoom.downloads.findIndex((d) => d.id === item.id)
            : -1;
          if (existingIdx >= 0) {
            extRoom.downloads[existingIdx] = item;
          } else {
            extRoom.downloads.unshift(item);
            if (extRoom.downloads.length > MAX_DOWNLOAD_HISTORY) {
              extRoom.downloads.length = MAX_DOWNLOAD_HISTORY;
            }
          }
        }
        return;
      }
      if (msg.type === "dialog") {
        const targetId =
          typeof msg.targetId === "string" && msg.targetId.trim()
            ? msg.targetId.trim()
            : typeof msg.tabId === "number" || typeof msg.tabId === "string"
              ? `tab-${msg.tabId}`
              : extRoom.activeTab?.targetId;
        const tab = targetId ? extRoom.tabs.get(targetId) : null;
        if (tab) {
          tab.dialogBlocked = Boolean(msg.open);
        }
        return;
      }
      if (msg.type === "tabs" && Array.isArray(msg.tabs)) {
        const seen = new Set();
        for (const rawTab of msg.tabs) {
          const saved = upsertRoomTab(extRoom, rawTab, { makePrimary: false });
          if (saved) {
            seen.add(saved.targetId);
          }
        }
        for (const existingId of Array.from(extRoom.tabs.keys())) {
          if (!seen.has(existingId)) {
            removeRoomTab(extRoom, existingId, "Tab detached");
          }
        }
        syncPrimaryTab(extRoom);
        return;
      }
      if (msg.type === "tab") {
        const tabId = msg.tabId;
        if (typeof tabId !== "number" && typeof tabId !== "string") {
          return;
        }
        const targetId =
          typeof msg.targetId === "string" && msg.targetId.trim()
            ? msg.targetId.trim()
            : `tab-${tabId}`;
        if (!extRoom.browserInfo?.fullAccess) {
          const prevTargetId = extRoom.activeTab?.targetId ?? null;
          if (prevTargetId && prevTargetId !== targetId) {
            clearActiveTab(extRoom, "Tab switched");
          }
        }
        upsertRoomTab(
          extRoom,
          { ...msg, targetId },
          { makePrimary: !extRoom.browserInfo?.fullAccess || Boolean(msg.active) },
        );
        return;
      }
      if (msg.type === "tab_removed") {
        const targetId =
          typeof msg.targetId === "string" && msg.targetId.trim()
            ? msg.targetId.trim()
            : typeof msg.tabId === "number" || typeof msg.tabId === "string"
              ? `tab-${msg.tabId}`
              : "";
        if (targetId) {
          removeRoomTab(
            extRoom,
            targetId,
            typeof msg.reason === "string" ? msg.reason : "Tab closed",
          );
        }
        return;
      }
      if (msg.type === "detached") {
        if (msg.targetId || msg.tabId !== undefined) {
          const targetId =
            typeof msg.targetId === "string" && msg.targetId.trim()
              ? msg.targetId.trim()
              : `tab-${msg.tabId}`;
          removeRoomTab(
            extRoom,
            targetId,
            typeof msg.reason === "string" ? msg.reason : "Tab detached",
          );
          return;
        }
        clearActiveTab(
          extRoom,
          typeof msg.reason === "string" ? msg.reason : "Tab detached",
        );
        return;
      }
      if (msg.type === "cdp_result") {
        const entry = extRoom.pendingCommands.get(msg.id);
        if (!entry) {
          return;
        }
        clearTimeout(entry.timer);
        extRoom.pendingCommands.delete(msg.id);
        if (!entry.client.ws.isOpen()) {
          return;
        }
        if (msg.error) {
          entry.client.ws.sendJson(
            jsonRpcError(
              entry.id,
              typeof msg.error.code === "number" ? msg.error.code : -32000,
              typeof msg.error.message === "string"
                ? msg.error.message
                : "CDP command failed",
              entry.sessionId,
            ),
          );
        } else {
          const resultPayload = entry.mapResult
            ? entry.mapResult(msg.result ?? {})
            : (msg.result ?? {});
          entry.client.ws.sendJson(
            jsonRpcResult(entry.id, resultPayload, entry.sessionId),
          );
        }
        return;
      }
      if (msg.type === "cdp_event" && typeof msg.method === "string") {
        const eventTargetId =
          typeof msg.targetId === "string" && msg.targetId.trim()
            ? msg.targetId.trim()
            : typeof msg.tabId === "number" || typeof msg.tabId === "string"
              ? `tab-${msg.tabId}`
              : extRoom.activeTab?.targetId;
        const eventTab = eventTargetId ? extRoom.tabs.get(eventTargetId) : null;
        if (!eventTab) {
          return;
        }
        const params = msg.params ?? {};
        const childSessionId =
          typeof msg.childSessionId === "string" && msg.childSessionId.trim()
            ? msg.childSessionId.trim()
            : "";
        if (msg.method === "Page.javascriptDialogOpening") {
          eventTab.dialogBlocked = true;
        } else if (msg.method === "Page.javascriptDialogClosed") {
          eventTab.dialogBlocked = false;
        }
        for (const client of extRoom.cdpClients) {
          if (!client.ws.isOpen()) {
            continue;
          }
          if (client.mode === "page") {
            if (client.targetId === eventTab.targetId) {
              const out = { method: msg.method, params };
              if (childSessionId) {
                out.sessionId = childSessionId;
              }
              client.ws.sendJson(out);
            }
          } else {
            if (
              msg.method === "Target.attachedToTarget" &&
              typeof params.sessionId === "string" &&
              params.sessionId
            ) {
              client.childSessions.set(params.sessionId, {
                targetId: eventTab.targetId,
                tabId: eventTab.tabId,
                childTargetId: params.targetInfo?.targetId || "",
              });
              client.ws.sendJson({
                method: msg.method,
                params,
              });
              continue;
            }
            if (
              msg.method === "Target.detachedFromTarget" &&
              typeof params.sessionId === "string" &&
              client.childSessions.has(params.sessionId)
            ) {
              client.childSessions.delete(params.sessionId);
              client.ws.sendJson({
                method: msg.method,
                params,
              });
              continue;
            }
            if (childSessionId) {
              if (hasSessionForTarget(client, eventTab.targetId)) {
                client.ws.sendJson({
                  sessionId: childSessionId,
                  method: msg.method,
                  params,
                });
              }
              continue;
            }
            for (const [sessionId, targetId] of client.sessions.entries()) {
              if (targetId === eventTab.targetId) {
                client.ws.sendJson({ sessionId, method: msg.method, params });
              }
            }
          }
        }
      }
    };

    conn = acceptUpgrade(req, socket, head, {
      maxFrameSize: preAuthMaxFrameSize,
      onText: (text) => {
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          if (!authed) {
            clearTimeout(authTimer);
            conn.close(4001, "Invalid auth frame");
          }
          return;
        }

        if (!authed) {
          clearTimeout(authTimer);
          const resolved =
            msg && msg.type === "auth" ? resolveTokenRoom(msg.token) : null;
          if (!resolved) {
            conn.close(4001, "Unauthorized");
            return;
          }
          authed = true;
          extRoom = getRoom(resolved.room);
          releaseUnauth();
          conn.setMaxFrameSize(maxFrameSize);
          if (extRoom.activeExt && extRoom.activeExt !== conn) {
            const stale = extRoom.activeExt;
            extRoom.activeExt = null;
            extRoom.activeExtPaired = false;
            extRoom.activeTokenDigest = null;
            clearRoomSessionState(extRoom);
            clearActiveTab(extRoom, "Replaced by new extension connection");
            stale.close(4000, "Replaced by new connection");
          }
          extRoom.activeExt = conn;
          extRoom.activeExtPaired = resolved.paired;
          extRoom.activeTokenDigest = resolved.digest;
          conn.sendJson({ type: "auth_ok", room: extRoom.id });
          log(`[my-browser] extension authenticated room=${extRoom.id}`);
          return;
        }

        handleAuthedMessage(msg);
      },
      onClose: () => {
        clearTimeout(authTimer);
        releaseUnauth();
        if (extRoom && extRoom.activeExt === conn) {
          extRoom.activeExt = null;
          extRoom.activeExtPaired = false;
          extRoom.activeTokenDigest = null;
          clearRoomSessionState(extRoom);
          clearActiveTab(extRoom, "Browser extension disconnected");
          log(`[my-browser] extension disconnected room=${extRoom.id}`);
        }
      },
    });
    if (!conn) {
      clearTimeout(authTimer);
      releaseUnauth();
    }
  });

  const handleCdpCommand = (room, client, msg) => {
    if (!msg || typeof msg !== "object") {
      return;
    }
    const { id, method, sessionId } = msg;
    const params =
      msg.params && typeof msg.params === "object" ? msg.params : {};
    if (typeof method !== "string" || id === undefined) {
      return;
    }

    if (method === "Browser.getVersion") {
      client.ws.sendJson(
        jsonRpcResult(
          id,
          {
            protocolVersion: room.browserInfo?.protocolVersion || "1.3",
            product: room.browserInfo?.product || "Chrome/Relay",
            revision: "0",
            userAgent: room.browserInfo?.userAgent || "MyBrowserRelay/1.0",
            jsVersion: "",
          },
          sessionId,
        ),
      );
      return;
    }

    if (method === "Browser.close") {
      client.ws.sendJson(jsonRpcResult(id, {}, sessionId));
      return;
    }

    if (method === "Target.getTargets") {
      const targetInfos = getRoomTabList(room).map((tab) =>
        buildTargetInfo(
          tab,
          (client.mode === "page" && client.targetId === tab.targetId) ||
            hasSessionForTarget(client, tab.targetId),
        ),
      );
      client.ws.sendJson(jsonRpcResult(id, { targetInfos }, sessionId));
      return;
    }

    if (method === "Target.getTargetInfo") {
      const requestedId =
        params.targetId || (client.mode === "page" ? client.targetId : undefined);
      const tab = requestedId ? room.tabs.get(requestedId) : room.activeTab;
      if (!tab) {
        client.ws.sendJson(
          jsonRpcError(id, -32000, "Target not found.", sessionId),
        );
        return;
      }
      client.ws.sendJson(
        jsonRpcResult(
          id,
          {
            targetInfo: buildTargetInfo(
              tab,
              (client.mode === "page" && client.targetId === tab.targetId) ||
                hasSessionForTarget(client, tab.targetId),
            ),
          },
          sessionId,
        ),
      );
      return;
    }

    if (method === "Target.setDiscoverTargets") {
      client.discoverTargets = Boolean(params.discover);
      client.ws.sendJson(jsonRpcResult(id, {}, sessionId));
      if (client.discoverTargets) {
        for (const tab of getRoomTabList(room)) {
          client.ws.sendJson({
            method: "Target.targetCreated",
            params: {
              targetInfo: buildTargetInfo(
                tab,
                hasSessionForTarget(client, tab.targetId),
              ),
            },
          });
        }
      }
      return;
    }

    if (method === "Target.setAutoAttach") {
      client.autoAttach = Boolean(params.autoAttach);
      client.ws.sendJson(jsonRpcResult(id, {}, sessionId));
      if (client.autoAttach && client.mode === "browser") {
        for (const tab of getRoomTabList(room)) {
          if (!hasSessionForTarget(client, tab.targetId)) {
            const newSessionId = attachClientToTarget(room, client, tab.targetId);
            client.ws.sendJson({
              method: "Target.attachedToTarget",
              params: {
                sessionId: newSessionId,
                targetInfo: buildTargetInfo(tab, true),
                waitingForDebugger: false,
              },
            });
          }
        }
      }
      return;
    }

    if (method === "Target.attachToTarget") {
      const targetTab = params.targetId ? room.tabs.get(params.targetId) : null;
      if (!targetTab) {
        client.ws.sendJson(
          jsonRpcError(id, -32000, "No matching attached target.", sessionId),
        );
        return;
      }
      const newSessionId = attachClientToTarget(room, client, targetTab.targetId);
      client.ws.sendJson({
        method: "Target.attachedToTarget",
        params: {
          sessionId: newSessionId,
          targetInfo: buildTargetInfo(targetTab, true),
          waitingForDebugger: false,
        },
      });
      client.ws.sendJson(
        jsonRpcResult(id, { sessionId: newSessionId }, sessionId),
      );
      return;
    }

    if (method === "Target.detachFromTarget") {
      const targetSession = params.sessionId ?? sessionId;
      if (targetSession && client.childSessions.has(targetSession)) {
        const child = client.childSessions.get(targetSession);
        if (room.activeExt && room.activeExt.isOpen()) {
          const relayId = nextRelayCmdId++;
          const timer = setTimeout(() => {
            const entry = room.pendingCommands.get(relayId);
            if (!entry) {
              return;
            }
            room.pendingCommands.delete(relayId);
            if (entry.client.ws.isOpen()) {
              entry.client.ws.sendJson(
                jsonRpcError(
                  entry.id,
                  -32000,
                  `CDP command timed out after ${commandTimeoutMs}ms: ${method}`,
                  entry.sessionId,
                ),
              );
            }
          }, commandTimeoutMs);
          room.pendingCommands.set(relayId, {
            client,
            id,
            sessionId,
            targetId: child.targetId,
            timer,
            mapResult: (res) => {
              client.childSessions.delete(targetSession);
              return res;
            },
          });
          const sent = room.activeExt.sendJson({
            type: "cdp_command",
            id: relayId,
            targetId: child.targetId,
            tabId: child.tabId,
            method,
            params: { ...params, sessionId: targetSession },
          });
          if (!sent) {
            clearTimeout(timer);
            room.pendingCommands.delete(relayId);
            client.ws.sendJson(
              jsonRpcError(id, -32000, "Browser extension connection is not writable.", sessionId),
            );
          }
          return;
        }
        client.childSessions.delete(targetSession);
      }
      if (targetSession && client.sessions.has(targetSession)) {
        const targetId = client.sessions.get(targetSession);
        client.sessions.delete(targetSession);
        client.ws.sendJson({
          method: "Target.detachedFromTarget",
          params: { sessionId: targetSession, targetId },
        });
      }
      client.ws.sendJson(jsonRpcResult(id, {}, sessionId));
      return;
    }

    if (method === "Target.createTarget") {
      if (!room.activeExt || !room.activeExt.isOpen()) {
        client.ws.sendJson(
          jsonRpcError(
            id,
            -32000,
            "No browser extension is connected. Share a tab from the My Browser extension.",
            sessionId,
          ),
        );
        return;
      }
      const requestedUrl =
        typeof params.url === "string" ? params.url.trim() : "";
      if (requestedUrl && requestedUrl !== "about:blank") {
        let parsedUrl;
        try {
          parsedUrl = new URL(requestedUrl);
        } catch {
          client.ws.sendJson(
            jsonRpcError(id, -32000, "Invalid target URL.", sessionId),
          );
          return;
        }
        if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
          client.ws.sendJson(
            jsonRpcError(
              id,
              -32000,
              "Only http:// and https:// target URLs are allowed.",
              sessionId,
            ),
          );
          return;
        }
      }
      if (room.browserInfo?.fullAccess) {
        const relayId = nextRelayCmdId++;
        const timer = setTimeout(() => {
          const entry = room.pendingCommands.get(relayId);
          if (!entry) {
            return;
          }
          room.pendingCommands.delete(relayId);
          if (entry.client.ws.isOpen()) {
            entry.client.ws.sendJson(
              jsonRpcError(
                entry.id,
                -32000,
                `CDP command timed out after ${commandTimeoutMs}ms: Target.createTarget`,
                entry.sessionId,
              ),
            );
          }
        }, commandTimeoutMs);
        room.pendingCommands.set(relayId, {
          client,
          id,
          sessionId,
          targetId: null,
          timer,
        });
        const sent = room.activeExt.sendJson({
          type: "create_target",
          id: relayId,
          url: requestedUrl || "about:blank",
          newWindow: Boolean(params.newWindow),
          background: Boolean(params.background),
        });
        if (!sent) {
          clearTimeout(timer);
          room.pendingCommands.delete(relayId);
          client.ws.sendJson(
            jsonRpcError(
              id,
              -32000,
              "Browser extension connection is not writable.",
              sessionId,
            ),
          );
        }
        return;
      }
      if (!room.activeTab) {
        client.ws.sendJson(
          jsonRpcError(
            id,
            -32000,
            "Single-tab relay mode: no browser tab is connected. Share a tab from the My Browser extension.",
            sessionId,
          ),
        );
        return;
      }
      if (
        !requestedUrl ||
        requestedUrl === "about:blank" ||
        requestedUrl === room.activeTab.url
      ) {
        client.ws.sendJson(
          jsonRpcResult(id, { targetId: room.activeTab.targetId }, sessionId),
        );
        return;
      }
      const navRelayId = nextRelayCmdId++;
      const targetId = room.activeTab.targetId;
      const timer = setTimeout(() => {
        const entry = room.pendingCommands.get(navRelayId);
        if (!entry) {
          return;
        }
        room.pendingCommands.delete(navRelayId);
        if (entry.client.ws.isOpen()) {
          entry.client.ws.sendJson(
            jsonRpcError(
              entry.id,
              -32000,
              `CDP command timed out after ${commandTimeoutMs}ms: Target.createTarget`,
              entry.sessionId,
            ),
          );
        }
      }, commandTimeoutMs);
      room.pendingCommands.set(navRelayId, {
        client,
        id,
        sessionId,
        targetId,
        timer,
        mapResult: () => ({ targetId }),
      });
      const sent = room.activeExt.sendJson({
        type: "cdp_command",
        id: navRelayId,
        targetId,
        tabId: room.activeTab.tabId,
        method: "Page.navigate",
        params: { url: requestedUrl },
      });
      if (!sent) {
        clearTimeout(timer);
        room.pendingCommands.delete(navRelayId);
        client.ws.sendJson(
          jsonRpcError(
            id,
            -32000,
            "Browser extension connection is not writable.",
            sessionId,
          ),
        );
      }
      return;
    }

    if (method === "Target.closeTarget") {
      if (!room.browserInfo?.fullAccess) {
        client.ws.sendJson(
          jsonRpcError(
            id,
            -32000,
            "Single-tab relay mode: Target.closeTarget is not supported.",
            sessionId,
          ),
        );
        return;
      }
      const targetTab = params.targetId ? room.tabs.get(params.targetId) : null;
      if (!targetTab || !room.activeExt || !room.activeExt.isOpen()) {
        client.ws.sendJson(
          jsonRpcError(id, -32000, "Target not found.", sessionId),
        );
        return;
      }
      const relayId = nextRelayCmdId++;
      const timer = setTimeout(() => {
        const entry = room.pendingCommands.get(relayId);
        if (!entry) {
          return;
        }
        room.pendingCommands.delete(relayId);
        if (entry.client.ws.isOpen()) {
          entry.client.ws.sendJson(
            jsonRpcError(
              entry.id,
              -32000,
              `CDP command timed out after ${commandTimeoutMs}ms: Target.closeTarget`,
              entry.sessionId,
            ),
          );
        }
      }, commandTimeoutMs);
      room.pendingCommands.set(relayId, {
        client,
        id,
        sessionId,
        targetId: targetTab.targetId,
        timer,
      });
      const sent = room.activeExt.sendJson({
        type: "close_target",
        id: relayId,
        targetId: targetTab.targetId,
        tabId: targetTab.tabId,
      });
      if (!sent) {
        clearTimeout(timer);
        room.pendingCommands.delete(relayId);
        client.ws.sendJson(
          jsonRpcError(
            id,
            -32000,
            "Browser extension connection is not writable.",
            sessionId,
          ),
        );
      }
      return;
    }

    if (method === "Target.activateTarget") {
      const targetTab = params.targetId ? room.tabs.get(params.targetId) : null;
      if (!targetTab) {
        client.ws.sendJson(
          jsonRpcError(id, -32000, "No matching attached target.", sessionId),
        );
        return;
      }
      if (!room.browserInfo?.fullAccess) {
        client.ws.sendJson(jsonRpcResult(id, {}, sessionId));
        return;
      }
      if (!room.activeExt || !room.activeExt.isOpen()) {
        client.ws.sendJson(
          jsonRpcError(id, -32000, "Browser extension disconnected.", sessionId),
        );
        return;
      }
      const relayId = nextRelayCmdId++;
      const timer = setTimeout(() => {
        const entry = room.pendingCommands.get(relayId);
        if (!entry) {
          return;
        }
        room.pendingCommands.delete(relayId);
        if (entry.client.ws.isOpen()) {
          entry.client.ws.sendJson(
            jsonRpcError(
              entry.id,
              -32000,
              `CDP command timed out after ${commandTimeoutMs}ms: Target.activateTarget`,
              entry.sessionId,
            ),
          );
        }
      }, commandTimeoutMs);
      room.pendingCommands.set(relayId, {
        client,
        id,
        sessionId,
        targetId: targetTab.targetId,
        timer,
      });
      const sent = room.activeExt.sendJson({
        type: "activate_target",
        id: relayId,
        targetId: targetTab.targetId,
        tabId: targetTab.tabId,
      });
      if (!sent) {
        clearTimeout(timer);
        room.pendingCommands.delete(relayId);
        client.ws.sendJson(
          jsonRpcError(
            id,
            -32000,
            "Browser extension connection is not writable.",
            sessionId,
          ),
        );
      }
      return;
    }

    let resolvedTargetId = null;
    let childSessionId = "";
    if (client.mode === "page") {
      resolvedTargetId = client.targetId;
      if (sessionId) {
        childSessionId = sessionId;
      }
    } else if (sessionId !== undefined) {
      if (client.sessions.has(sessionId)) {
        resolvedTargetId = client.sessions.get(sessionId);
      } else if (client.childSessions.has(sessionId)) {
        const child = client.childSessions.get(sessionId);
        resolvedTargetId = child.targetId;
        childSessionId = sessionId;
      } else {
        client.ws.sendJson(
          jsonRpcError(id, -32001, "Session with given id not found.", sessionId),
        );
        return;
      }
    }

    const targetTab = getRoomTab(room, resolvedTargetId);
    if (!room.activeExt || !room.activeExt.isOpen() || !targetTab) {
      client.ws.sendJson(
        jsonRpcError(
          id,
          -32000,
          "No browser tab is currently connected to the relay.",
          sessionId,
        ),
      );
      return;
    }

    const relayId = nextRelayCmdId++;
    const timer = setTimeout(() => {
      const entry = room.pendingCommands.get(relayId);
      if (!entry) {
        return;
      }
      room.pendingCommands.delete(relayId);
      if (entry.client.ws.isOpen()) {
        entry.client.ws.sendJson(
          jsonRpcError(
            entry.id,
            -32000,
            `CDP command timed out after ${commandTimeoutMs}ms: ${method}`,
            entry.sessionId,
          ),
        );
      }
    }, commandTimeoutMs);

    room.pendingCommands.set(relayId, {
      client,
      id,
      sessionId,
      targetId: targetTab.targetId,
      timer,
    });
    const payload = {
      type: "cdp_command",
      id: relayId,
      targetId: targetTab.targetId,
      tabId: targetTab.tabId,
      method,
      params,
    };
    if (childSessionId) {
      payload.childSessionId = childSessionId;
    }
    const sent = room.activeExt.sendJson(payload);
    if (!sent) {
      clearTimeout(timer);
      room.pendingCommands.delete(relayId);
      client.ws.sendJson(
        jsonRpcError(
          id,
          -32000,
          "Browser extension connection is not writable.",
          sessionId,
        ),
      );
    }
  };

  const cdpServer = http.createServer(async (req, res) => {
    if (!isAllowedCdpHost(req.headers.host)) {
      sendJsonHttp(res, 403, { error: "forbidden_host" });
      return;
    }
    if (!isAllowedCdpOrigin(req.headers.origin)) {
      sendJsonHttp(res, 403, { error: "forbidden_origin" });
      return;
    }
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      sendJsonHttp(res, 400, { error: "bad_request" });
      return;
    }

    if (req.method === "POST" && pathname === "/pair/create") {
      let body;
      try {
        body = await readJsonBody(req, { requireJsonContentType: true });
      } catch (err) {
        const extra = err.status === 413 ? { Connection: "close" } : {};
        sendJsonHttp(res, err.status ?? 400, {
          error: err.code ?? "bad_request",
        }, extra);
        return;
      }
      const roomId = body.room === undefined ? DEFAULT_ROOM : body.room;
      if (!isValidRoomId(roomId)) {
        sendJsonHttp(res, 400, { error: "invalid_room" });
        return;
      }
      sendJsonHttp(res, 200, createPairCode(roomId));
      return;
    }

    if (req.method === "POST" && pathname === "/pair/revoke") {
      let body;
      try {
        body = await readJsonBody(req, { requireJsonContentType: true });
      } catch (err) {
        const extra = err.status === 413 ? { Connection: "close" } : {};
        sendJsonHttp(res, err.status ?? 400, {
          error: err.code ?? "bad_request",
        }, extra);
        return;
      }
      const roomId = body.room === undefined ? DEFAULT_ROOM : body.room;
      if (!isValidRoomId(roomId)) {
        sendJsonHttp(res, 400, { error: "invalid_room" });
        return;
      }
      sendJsonHttp(res, 200, revokeRoom(roomId));
      return;
    }

    if (req.method === "GET" && pathname === "/rooms") {
      const list = [];
      for (const room of rooms.values()) {
        const tabs = getRoomTabList(room).map((t) => ({
          targetId: t.targetId,
          title: t.title,
          url: t.url,
          dialogBlocked: Boolean(t.dialogBlocked),
        }));
        list.push({
          room: room.id,
          connected: room.activeExt !== null,
          identity: room.identity,
          fullAccess: Boolean(room.browserInfo?.fullAccess),
          capabilities: room.browserInfo?.capabilities ?? [],
          tabCount: tabs.length,
          tab: room.activeTab
            ? {
                targetId: room.activeTab.targetId,
                title: room.activeTab.title,
                url: room.activeTab.url,
              }
            : null,
          tabs,
          downloads: room.downloads,
        });
      }
      sendJsonHttp(res, 200, { rooms: list });
      return;
    }

    const route = parseCdpRoute(pathname);
    if (route.error) {
      sendJsonHttp(res, route.error, {
        error: route.error === 400 ? "bad_request" : "not_found",
      });
      return;
    }
    const room = getRoom(route.room, false);
    const actualPort = cdpServer.address()?.port ?? cdpPort;

    if (req.method === "GET" && route.subpath === "/json/version") {
      sendJsonHttp(res, 200, {
        Browser: room?.browserInfo?.product || "Chrome/Relay",
        "Protocol-Version": room?.browserInfo?.protocolVersion || "1.3",
        "User-Agent": room?.browserInfo?.userAgent || "MyBrowserRelay/1.0",
        webSocketDebuggerUrl: `ws://127.0.0.1:${actualPort}${route.prefix}/devtools/browser/relay`,
      });
      return;
    }

    if (
      req.method === "GET" &&
      (route.subpath === "/json/list" || route.subpath === "/json")
    ) {
      const tabs = getRoomTabList(room);
      sendJsonHttp(
        res,
        200,
        tabs.map((tab) => ({
          description: "",
          devtoolsFrontendUrl: "",
          id: tab.targetId,
          targetId: tab.targetId,
          title: tab.title,
          type: "page",
          url: tab.url,
          webSocketDebuggerUrl: `ws://127.0.0.1:${actualPort}${route.prefix}/devtools/page/${encodeURIComponent(tab.targetId)}`,
        })),
      );
      return;
    }

    sendJsonHttp(res, 404, { error: "not_found" });
  });

  cdpServer.on("upgrade", (req, socket, head) => {
    if (!isAllowedCdpHost(req.headers.host)) {
      rejectUpgrade(socket, 403, "Forbidden Host");
      return;
    }
    if (!isAllowedCdpOrigin(req.headers.origin)) {
      rejectUpgrade(socket, 403, "Forbidden Origin");
      return;
    }
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    const route = parseCdpRoute(pathname);
    if (route.error) {
      rejectUpgrade(
        socket,
        route.error,
        route.error === 400 ? "Bad Request" : "Not Found",
      );
      return;
    }

    let mode = null;
    let targetId = null;
    let room = null;
    if (route.subpath === "/devtools/browser/relay") {
      mode = "browser";
      room = getRoom(route.room);
    } else if (route.subpath.startsWith("/devtools/page/")) {
      let requested;
      try {
        requested = decodeURIComponent(
          route.subpath.slice("/devtools/page/".length),
        );
      } catch {
        rejectUpgrade(socket, 400, "Bad Request");
        return;
      }
      room = getRoom(route.room, false);
      if (!room?.tabs.has(requested)) {
        rejectUpgrade(socket, 404, "Not Found");
        return;
      }
      mode = "page";
      targetId = requested;
    } else {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    const client = {
      mode,
      targetId,
      discoverTargets: false,
      autoAttach: false,
      sessions: new Map(),
      childSessions: new Map(),
      ws: null,
    };

    const conn = acceptUpgrade(req, socket, head, {
      maxFrameSize,
      onText: (text) => {
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        handleCdpCommand(room, client, msg);
      },
      onClose: () => {
        room.cdpClients.delete(client);
        for (const [relayId, entry] of room.pendingCommands.entries()) {
          if (entry.client === client) {
            clearTimeout(entry.timer);
            room.pendingCommands.delete(relayId);
          }
        }
      },
    });
    if (conn) {
      client.ws = conn;
      room.cdpClients.add(client);
    }
  });

  await Promise.all([
    new Promise((resolve, reject) => {
      extServer.once("error", reject);
      extServer.listen(extPort, "127.0.0.1", () => {
        extServer.off("error", reject);
        resolve();
      });
    }),
    new Promise((resolve, reject) => {
      cdpServer.once("error", reject);
      cdpServer.listen(cdpPort, "127.0.0.1", () => {
        cdpServer.off("error", reject);
        resolve();
      });
    }),
  ]);

  const resolvedExtPort = extServer.address().port;
  const resolvedCdpPort = cdpServer.address().port;

  let closing = false;
  const close = async () => {
    if (closing) {
      return;
    }
    closing = true;
    for (const room of rooms.values()) {
      clearActiveTab(room, "Relay shutting down");
      if (room.activeExt) {
        room.activeExt.close(1001, "Server shutting down");
        room.activeExt = null;
        room.activeExtPaired = false;
      }
      for (const client of room.cdpClients) {
        client.ws.close(1001, "Server shutting down");
      }
      room.cdpClients.clear();
    }
    await Promise.all([
      new Promise((resolve) => {
        extServer.close(() => resolve());
        extServer.closeAllConnections?.();
      }),
      new Promise((resolve) => {
        cdpServer.close(() => resolve());
        cdpServer.closeAllConnections?.();
      }),
    ]);
  };

  return {
    extPort: resolvedExtPort,
    cdpPort: resolvedCdpPort,
    createPairCode,
    revokeRoom,
    close,
  };
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const pairMode =
    process.argv.slice(2).includes("--pair") ||
    process.env.RELAY_PAIR_MODE === "1";
  let server;
  try {
    server = await startRelayServer({ pairMode });
    process.stdout.write(
      `[my-browser] listening ext=127.0.0.1:${server.extPort} cdp=127.0.0.1:${server.cdpPort}\n`,
    );
    if (pairMode) {
      const pair = server.createPairCode(DEFAULT_ROOM);
      process.stdout.write(
        `[my-browser] pairing code: ${pair.code} (room=${pair.room}, expires in ${Math.round(pair.expiresInMs / 1000)}s)\n`,
      );
    }
  } catch (err) {
    process.stderr.write(
      `[my-browser] startup failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  const shutdown = async (signal) => {
    process.stdout.write(`[my-browser] received ${signal}, shutting down\n`);
    await server.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
