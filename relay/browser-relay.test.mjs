import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import { afterEach, describe, test } from "node:test";
import { startRelayServer, validateToken } from "./browser-relay.mjs";

const TEST_TOKEN = "a".repeat(32);

function maskClientFrame(opcode, payload, { fin = true, masked = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  const maskBit = masked ? 0x80 : 0x00;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = maskBit | len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  if (!masked) {
    return Buffer.concat([header, data]);
  }
  const mask = randomBytes(4);
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) {
    out[i] = data[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, out]);
}

function connectRawWs(port, path) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");

    const socket = net.connect(port, "127.0.0.1");
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const frames = [];
    const waiters = [];
    let closed = false;

    const pushFrame = (frame) => {
      if (waiters.length > 0) {
        waiters.shift().resolve(frame);
      } else {
        frames.push(frame);
      }
    };

    const parseFrames = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) {
            return;
          }
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) {
            return;
          }
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        if (buf.length < offset + len) {
          return;
        }
        const payload = buf.subarray(offset, offset + len);
        buf = buf.subarray(offset + len);
        pushFrame({ opcode, payload });
      }
    };

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end === -1) {
          return;
        }
        const headText = buf.subarray(0, end).toString("utf8");
        buf = buf.subarray(end + 4);
        const statusLine = headText.split("\r\n")[0];
        if (!statusLine.includes("101")) {
          socket.destroy();
          reject(new Error(`Upgrade rejected: ${statusLine}`));
          return;
        }
        if (!headText.includes(expectedAccept)) {
          socket.destroy();
          reject(new Error("Bad Sec-WebSocket-Accept"));
          return;
        }
        upgraded = true;
        resolve({
          socket,
          sendFrame: (opcode, payload, opts) => {
            socket.write(maskClientFrame(opcode, payload, opts));
          },
          sendJson: (obj) => {
            socket.write(maskClientFrame(0x01, JSON.stringify(obj)));
          },
          nextFrame: () =>
            new Promise((res, rej) => {
              if (frames.length > 0) {
                res(frames.shift());
              } else if (closed) {
                rej(new Error("Socket closed"));
              } else {
                waiters.push({ resolve: res, reject: rej });
              }
            }),
          nextJson: async () => {
            while (true) {
              const f = await (frames.length > 0
                ? Promise.resolve(frames.shift())
                : new Promise((res, rej) => {
                    if (closed) {
                      rej(new Error("Socket closed"));
                    } else {
                      waiters.push({ resolve: res, reject: rej });
                    }
                  }));
              if (f.opcode === 0x01) {
                return JSON.parse(f.payload.toString("utf8"));
              }
            }
          },
          waitClose: () =>
            closed
              ? Promise.resolve()
              : new Promise((res) => socket.once("close", res)),
          close: () => {
            if (!socket.destroyed) {
              socket.destroy();
            }
          },
        });
      }
      parseFrames();
    });

    socket.on("close", () => {
      closed = true;
      while (waiters.length > 0) {
        waiters.shift().reject(new Error("Socket closed"));
      }
    });

    socket.on("error", (err) => {
      if (!upgraded) {
        reject(err);
      }
    });

    socket.on("connect", () => {
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "\r\n",
        ].join("\r\n"),
      );
    });
  });
}

let activeServer = null;

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
});

async function startTestServer(overrides = {}) {
  activeServer = await startRelayServer({
    token: TEST_TOKEN,
    extPort: 0,
    cdpPort: 0,
    log: () => {},
    ...overrides,
  });
  return activeServer;
}

describe("startup validation", () => {
  test("fails closed when token is missing or too short", async () => {
    assert.throws(() => validateToken(undefined));
    assert.throws(() => validateToken(""));
    assert.throws(() => validateToken("   ".repeat(10)));
    assert.throws(() => validateToken("short-token"));
    assert.throws(() => validateToken(` ${TEST_TOKEN} `));
    await assert.rejects(() =>
      startRelayServer({ token: "", extPort: 0, cdpPort: 0, log: () => {} }),
    );
  });
});

describe("HTTP endpoints", () => {
  test("/healthz, /json/version, /json/list, and 404", async () => {
    const srv = await startTestServer();

    const health = await fetch(`http://127.0.0.1:${srv.extPort}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, connected: false });

    const notFound = await fetch(`http://127.0.0.1:${srv.extPort}/other`);
    assert.equal(notFound.status, 404);

    const version = await fetch(`http://127.0.0.1:${srv.cdpPort}/json/version`);
    assert.equal(version.status, 200);
    const vJson = await version.json();
    assert.equal(vJson.Browser, "Chrome/Relay");
    assert.equal(vJson["Protocol-Version"], "1.3");
    assert.equal(
      vJson.webSocketDebuggerUrl,
      `ws://127.0.0.1:${srv.cdpPort}/devtools/browser/relay`,
    );

    const listEmpty = await fetch(`http://127.0.0.1:${srv.cdpPort}/json/list`);
    assert.deepEqual(await listEmpty.json(), []);

    const listAlias = await fetch(`http://127.0.0.1:${srv.cdpPort}/json`);
    assert.deepEqual(await listAlias.json(), []);
  });
});

describe("extension WebSocket auth & protocol", () => {
  test("rejects non-/ext paths", async () => {
    const srv = await startTestServer();
    await assert.rejects(() => connectRawWs(srv.extPort, "/wrong"), /404/);
  });

  test("drops missing token after auth timeout", async () => {
    const srv = await startTestServer({ authTimeoutMs: 120 });
    const ext = await connectRawWs(srv.extPort, "/ext");
    const closeFrame = await ext.nextFrame();
    assert.equal(closeFrame.opcode, 0x08);
    assert.equal(closeFrame.payload.readUInt16BE(0), 4001);
    await ext.waitClose();
  });

  test("rejects wrong token and ignores query-string token", async () => {
    const srv = await startTestServer({ authTimeoutMs: 150 });
    const bad = await connectRawWs(srv.extPort, `/ext?token=${TEST_TOKEN}`);
    const badClose = await bad.nextFrame();
    assert.equal(badClose.opcode, 0x08);
    assert.equal(badClose.payload.readUInt16BE(0), 4001);
    await bad.waitClose();

    const wrong = await connectRawWs(srv.extPort, "/ext");
    wrong.sendJson({ type: "auth", token: "b".repeat(32) });
    const wrongClose = await wrong.nextFrame();
    assert.equal(wrongClose.opcode, 0x08);
    assert.equal(wrongClose.payload.readUInt16BE(0), 4001);
    await wrong.waitClose();
  });

  test("unauthenticated second socket cannot knock off active extension", async () => {
    const srv = await startTestServer();
    const ext1 = await connectRawWs(srv.extPort, "/ext");
    ext1.sendJson({ type: "auth", token: TEST_TOKEN });
    assert.deepEqual(await ext1.nextJson(), { type: "auth_ok", room: "default" });

    const intruder = await connectRawWs(srv.extPort, "/ext");
    intruder.sendJson({ type: "auth", token: "z".repeat(32) });
    const closeFrame = await intruder.nextFrame();
    assert.equal(closeFrame.payload.readUInt16BE(0), 4001);
    await intruder.waitClose();

    ext1.sendJson({ type: "ping" });
    assert.deepEqual(await ext1.nextJson(), { type: "pong" });
    ext1.close();
  });

  test("second authenticated socket cleanly replaces prior socket and rejects pending commands", async () => {
    const srv = await startTestServer();
    const ext1 = await connectRawWs(srv.extPort, "/ext");
    ext1.sendJson({ type: "auth", token: TEST_TOKEN });
    assert.deepEqual(await ext1.nextJson(), { type: "auth_ok", room: "default" });
    ext1.sendJson({ type: "tab", tabId: 1, title: "Old", url: "https://old.test" });

    const cdp = await connectRawWs(srv.cdpPort, "/devtools/page/tab-1");
    cdp.sendJson({ id: 7, method: "Page.reload" });
    await ext1.nextJson();

    const ext2 = await connectRawWs(srv.extPort, "/ext");
    ext2.sendJson({ type: "auth", token: TEST_TOKEN });
    assert.deepEqual(await ext2.nextJson(), { type: "auth_ok", room: "default" });

    const replacedClose = await ext1.nextFrame();
    assert.equal(replacedClose.opcode, 0x08);
    assert.equal(replacedClose.payload.readUInt16BE(0), 4000);

    const firstMsg = await cdp.nextJson();
    const errMsg = firstMsg.id === 7 ? firstMsg : await cdp.nextJson();
    assert.equal(errMsg.id, 7);
    assert.equal(errMsg.error.code, -32000);
    assert.match(errMsg.error.message, /Replaced/i);

    ext2.close();
    cdp.close();
  });

  test("handles 16-bit, 64-bit, fragmented frames, interleaved ping, and oversized frames", async () => {
    const srv = await startTestServer({ maxFrameSize: 128 * 1024 });
    const ext = await connectRawWs(srv.extPort, "/ext");
    ext.sendJson({ type: "auth", token: TEST_TOKEN });
    assert.deepEqual(await ext.nextJson(), { type: "auth_ok", room: "default" });

    ext.sendJson({ type: "tab", tabId: 7, title: "Demo", url: "https://example.com" });
    const cdp = await connectRawWs(srv.cdpPort, "/devtools/page/tab-7");

    // 16-bit payload (>125 bytes)
    const medium = "m".repeat(500);
    cdp.sendJson({ id: 1, method: "Runtime.evaluate", params: { expression: "1" } });
    const cmd1 = await ext.nextJson();
    ext.sendJson({ type: "cdp_result", id: cmd1.id, result: { value: medium } });
    const res1 = await cdp.nextJson();
    assert.equal(res1.result.value, medium);

    // 64-bit payload (>65535 bytes)
    const large = "L".repeat(70000);
    cdp.sendJson({ id: 2, method: "Page.captureScreenshot", params: {} });
    const cmd2 = await ext.nextJson();
    ext.sendJson({ type: "cdp_result", id: cmd2.id, result: { data: large } });
    const res2 = await cdp.nextJson();
    assert.equal(res2.result.data.length, 70000);
    assert.equal(res2.result.data, large);

    // Fragmented message with interleaved ping
    cdp.sendJson({ id: 3, method: "DOM.getDocument", params: {} });
    const cmd3 = await ext.nextJson();
    const fragJson = JSON.stringify({
      type: "cdp_result",
      id: cmd3.id,
      result: { ok: true, tag: "fragmented" },
    });
    const partA = fragJson.slice(0, 20);
    const partB = fragJson.slice(20);
    ext.sendFrame(0x01, partA, { fin: false });
    ext.sendFrame(0x09, Buffer.from("hi"));
    ext.sendFrame(0x00, partB, { fin: true });

    const pongFrame = await ext.nextFrame();
    assert.equal(pongFrame.opcode, 0x0a);
    assert.equal(pongFrame.payload.toString("utf8"), "hi");

    const res3 = await cdp.nextJson();
    assert.deepEqual(res3.result, { ok: true, tag: "fragmented" });

    // Oversized frame rejected with 1009
    ext.sendFrame(0x01, Buffer.alloc(130 * 1024));
    const tooBig = await ext.nextFrame();
    assert.equal(tooBig.opcode, 0x08);
    assert.equal(tooBig.payload.readUInt16BE(0), 1009);
    await ext.waitClose();

    cdp.close();
  });

  test("rejects unmasked client frame with 1002", async () => {
    const srv = await startTestServer();
    const ext = await connectRawWs(srv.extPort, "/ext");
    ext.sendFrame(0x01, JSON.stringify({ type: "auth", token: TEST_TOKEN }), {
      masked: false,
    });
    const closeFrame = await ext.nextFrame();
    assert.equal(closeFrame.opcode, 0x08);
    assert.equal(closeFrame.payload.readUInt16BE(0), 1002);
    await ext.waitClose();
  });

  test("enforces small pre-auth frame cap (4 KiB) on /ext", async () => {
    const srv = await startTestServer();
    const ext = await connectRawWs(srv.extPort, "/ext");
    ext.sendFrame(0x01, JSON.stringify({ type: "auth", token: "x".repeat(5000) }));
    const closeFrame = await ext.nextFrame();
    assert.equal(closeFrame.opcode, 0x08);
    assert.equal(closeFrame.payload.readUInt16BE(0), 1009);
    await ext.waitClose();
  });
});

describe("CDP hardening", () => {
  test("rejects malformed percent-encoding, bad Host, hostile Origin, and survives null payloads", async () => {
    const srv = await startTestServer();

    // Malformed percent-encoding returns 400 without crashing relay
    const badPathStatus = await new Promise((resolve, reject) => {
      const s = net.connect(srv.cdpPort, "127.0.0.1");
      s.on("connect", () =>
        s.write(
          `GET /devtools/page/%E0%A4%A HTTP/1.1\r\nHost: 127.0.0.1:${srv.cdpPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        ),
      );
      s.once("data", (d) => {
        s.destroy();
        resolve(d.toString("utf8").split("\r\n")[0]);
      });
      s.on("error", reject);
    });
    assert.match(badPathStatus, /400/);

    // Non-loopback Host rejected with 403
    const badHostStatus = await new Promise((resolve, reject) => {
      const s = net.connect(srv.cdpPort, "127.0.0.1");
      s.on("connect", () =>
        s.write("GET /json/version HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n"),
      );
      s.once("data", (d) => {
        s.destroy();
        resolve(d.toString("utf8").split("\r\n")[0]);
      });
      s.on("error", reject);
    });
    assert.match(badHostStatus, /403/);

    // Hostile Origin rejected on WS upgrade with 403
    const badOriginStatus = await new Promise((resolve, reject) => {
      const s = net.connect(srv.cdpPort, "127.0.0.1");
      s.on("connect", () =>
        s.write(
          `GET /devtools/browser/relay HTTP/1.1\r\nHost: 127.0.0.1:${srv.cdpPort}\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        ),
      );
      s.once("data", (d) => {
        s.destroy();
        resolve(d.toString("utf8").split("\r\n")[0]);
      });
      s.on("error", reject);
    });
    assert.match(badOriginStatus, /403/);

    // null JSON and params: null do not crash CDP handler
    const cdp = await connectRawWs(srv.cdpPort, "/devtools/browser/relay");
    cdp.sendJson(null);
    cdp.sendJson({ id: 1, method: "Target.getTargetInfo", params: null });
    const res = await cdp.nextJson();
    assert.equal(res.id, 1);
    assert.equal(res.error.code, -32000);
    cdp.close();
  });
});

describe("CDP round-trip & disconnect safety", () => {
  test("full browser-level CDP attach, command forward, event forward, createTarget navigation", async () => {
    const srv = await startTestServer();
    const ext = await connectRawWs(srv.extPort, "/ext");
    ext.sendJson({ type: "auth", token: TEST_TOKEN });
    assert.deepEqual(await ext.nextJson(), { type: "auth_ok", room: "default" });

    const health = await fetch(`http://127.0.0.1:${srv.extPort}/healthz`);
    assert.deepEqual(await health.json(), { ok: true, connected: true });

    ext.sendJson({
      type: "tab",
      tabId: 42,
      title: "Google Account",
      url: "https://myaccount.google.com/",
    });

    const listRes = await fetch(`http://127.0.0.1:${srv.cdpPort}/json/list`);
    const list = await listRes.json();
    assert.equal(list.length, 1);
    assert.equal(list[0].targetId, "tab-42");
    assert.equal(list[0].title, "Google Account");

    const cdp = await connectRawWs(srv.cdpPort, "/devtools/browser/relay");

    cdp.sendJson({ id: 1, method: "Browser.getVersion" });
    const ver = await cdp.nextJson();
    assert.equal(ver.id, 1);
    assert.equal(ver.result.product, "Chrome/Relay");

    cdp.sendJson({ id: 2, method: "Target.getTargets" });
    const targets = await cdp.nextJson();
    assert.equal(targets.result.targetInfos.length, 1);
    assert.equal(targets.result.targetInfos[0].targetId, "tab-42");

    cdp.sendJson({
      id: 3,
      method: "Target.attachToTarget",
      params: { targetId: "tab-42", flatten: true },
    });
    const attachedEvent = await cdp.nextJson();
    assert.equal(attachedEvent.method, "Target.attachedToTarget");
    const sessionId = attachedEvent.params.sessionId;
    const attachRes = await cdp.nextJson();
    assert.equal(attachRes.id, 3);
    assert.equal(attachRes.result.sessionId, sessionId);

    cdp.sendJson({ id: 4, method: "Target.createTarget", params: { url: "about:blank" } });
    const createBlank = await cdp.nextJson();
    assert.equal(createBlank.id, 4);
    assert.equal(createBlank.result.targetId, "tab-42");

    cdp.sendJson({ id: 41, method: "Target.createTarget", params: { url: "https://example.com" } });
    const navFwd = await ext.nextJson();
    assert.equal(navFwd.type, "cdp_command");
    assert.equal(navFwd.method, "Page.navigate");
    assert.equal(navFwd.params.url, "https://example.com");
    ext.sendJson({ type: "cdp_result", id: navFwd.id, result: { frameId: "f1" } });
    const createNav = await cdp.nextJson();
    assert.equal(createNav.id, 41);
    assert.equal(createNav.result.targetId, "tab-42");

    cdp.sendJson({ id: 42, method: "Target.createTarget", params: { url: "file:///etc/passwd" } });
    const createBad = await cdp.nextJson();
    assert.equal(createBad.id, 42);
    assert.match(createBad.error.message, /only http:\/\/ and https:\/\//i);

    cdp.sendJson({
      id: 5,
      sessionId,
      method: "Runtime.evaluate",
      params: { expression: "document.title" },
    });
    const forwarded = await ext.nextJson();
    assert.equal(forwarded.type, "cdp_command");
    assert.equal(forwarded.method, "Runtime.evaluate");
    ext.sendJson({
      type: "cdp_result",
      id: forwarded.id,
      result: { result: { type: "string", value: "Google Account" } },
    });
    const evalRes = await cdp.nextJson();
    assert.equal(evalRes.id, 5);
    assert.equal(evalRes.sessionId, sessionId);
    assert.equal(evalRes.result.result.value, "Google Account");

    ext.sendJson({
      type: "cdp_event",
      method: "Page.loadEventFired",
      params: { timestamp: 123.45 },
      tabId: 42,
    });
    const evt = await cdp.nextJson();
    assert.equal(evt.sessionId, sessionId);
    assert.equal(evt.method, "Page.loadEventFired");
    assert.equal(evt.params.timestamp, 123.45);

    ext.close();
    cdp.close();
  });

  test("returns JSON-RPC error when extension disconnects mid-command", async () => {
    const srv = await startTestServer();
    const ext = await connectRawWs(srv.extPort, "/ext");
    ext.sendJson({ type: "auth", token: TEST_TOKEN });
    assert.deepEqual(await ext.nextJson(), { type: "auth_ok", room: "default" });
    ext.sendJson({ type: "tab", tabId: 9, title: "Test", url: "https://example.com" });

    const cdp = await connectRawWs(srv.cdpPort, "/devtools/page/tab-9");
    cdp.sendJson({ id: 99, method: "Page.reload" });
    await ext.nextJson();

    ext.close();
    const detached = await cdp.nextJson();
    const errMsg =
      detached.id === 99 ? detached : await cdp.nextJson();
    assert.equal(errMsg.id, 99);
    assert.equal(errMsg.error.code, -32000);
    assert.match(errMsg.error.message, /disconnected/i);
    cdp.close();
  });

  test("returns JSON-RPC error when no tab is connected or command times out", async () => {
    const srv = await startTestServer({ commandTimeoutMs: 120 });
    const cdp = await connectRawWs(srv.cdpPort, "/devtools/browser/relay");
    cdp.sendJson({ id: 1, method: "Page.navigate", params: { url: "https://a.test" } });
    const noTab = await cdp.nextJson();
    assert.equal(noTab.error.code, -32000);
    assert.match(noTab.error.message, /No browser tab/);

    const ext = await connectRawWs(srv.extPort, "/ext");
    ext.sendJson({ type: "auth", token: TEST_TOKEN });
    assert.deepEqual(await ext.nextJson(), { type: "auth_ok", room: "default" });
    ext.sendJson({ type: "tab", tabId: 1, title: "Slow", url: "https://slow.test" });

    cdp.sendJson({ id: 2, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    await cdp.nextJson();
    const autoEvt = await cdp.nextJson();
    assert.equal(autoEvt.method, "Target.attachedToTarget");

    cdp.sendJson({ id: 3, sessionId: autoEvt.params.sessionId, method: "Runtime.evaluate", params: {} });
    await ext.nextJson();
    const timeoutRes = await cdp.nextJson();
    assert.equal(timeoutRes.id, 3);
    assert.match(timeoutRes.error.message, /timed out/i);

    ext.close();
    cdp.close();
  });
});

describe("TV-style pairing & multi-room isolation", () => {
  test("starts without static token in pairMode and still fails closed with empty token", async () => {
    const prev = process.env.BROWSER_RELAY_TOKEN;
    delete process.env.BROWSER_RELAY_TOKEN;
    try {
      await assert.rejects(() =>
        startRelayServer({ extPort: 0, cdpPort: 0, log: () => {} }),
      );
      await assert.rejects(() =>
        startRelayServer({ token: "", pairMode: true, extPort: 0, cdpPort: 0, log: () => {} }),
      );
      activeServer = await startRelayServer({
        pairMode: true,
        extPort: 0,
        cdpPort: 0,
        log: () => {},
      });
      const health = await fetch(`http://127.0.0.1:${activeServer.extPort}/healthz`);
      assert.deepEqual(await health.json(), { ok: true, connected: false });
    } finally {
      if (prev !== undefined) {
        process.env.BROWSER_RELAY_TOKEN = prev;
      }
    }
  });

  test("pairs two rooms with 6-digit codes, isolates CDP traffic, lists rooms, and revokes cleanly", async () => {
    activeServer = await startRelayServer({
      pairMode: true,
      extPort: 0,
      cdpPort: 0,
      log: () => {},
    });
    const srv = activeServer;

    const pubCreate = await fetch(`http://127.0.0.1:${srv.extPort}/pair/create`, {
      method: "POST",
    });
    assert.equal(pubCreate.status, 404);

    const csrfOrigin = await fetch(`http://127.0.0.1:${srv.cdpPort}/pair/create`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ room: "alice" }),
    });
    assert.equal(csrfOrigin.status, 403);

    const csrfType = await fetch(`http://127.0.0.1:${srv.cdpPort}/pair/create`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ room: "alice" }),
    });
    assert.equal(csrfType.status, 415);

    const createAlice = await fetch(`http://127.0.0.1:${srv.cdpPort}/pair/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: "alice" }),
    });
    assert.equal(createAlice.status, 200);
    const aliceCode = await createAlice.json();
    assert.match(aliceCode.code, /^\d{3}-\d{3}$/);
    assert.equal(aliceCode.room, "alice");

    const createBob = await fetch(`http://127.0.0.1:${srv.cdpPort}/pair/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: "bob" }),
    });
    const bobCode = await createBob.json();
    assert.equal(bobCode.room, "bob");

    const badRoom = await fetch(`http://127.0.0.1:${srv.cdpPort}/pair/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: "../evil" }),
    });
    assert.equal(badRoom.status, 400);

    await assert.rejects(
      () => connectRawWs(srv.cdpPort, "/rooms/ghost/devtools/page/tab-1"),
      /404/,
    );
    const ghostRooms = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms`)).json();
    assert.equal(ghostRooms.rooms.some((r) => r.room === "ghost"), false);

    const webOrigin = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ code: aliceCode.code }),
    });
    assert.equal(webOrigin.status, 403);

    const exAlice = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "chrome-extension://abcdef",
      },
      body: JSON.stringify({ code: aliceCode.code.replace("-", " ") }),
    });
    assert.equal(exAlice.status, 200);
    const aliceAuth = await exAlice.json();
    assert.equal(aliceAuth.room, "alice");
    assert.ok(aliceAuth.token.length >= 32);

    const replay = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: aliceCode.code }),
    });
    assert.equal(replay.status, 401);

    const exBob = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: bobCode.code }),
    });
    assert.equal(exBob.status, 200);
    const bobAuth = await exBob.json();
    assert.equal(bobAuth.room, "bob");

    const extAlice = await connectRawWs(srv.extPort, "/ext");
    extAlice.sendJson({ type: "auth", token: aliceAuth.token });
    assert.deepEqual(await extAlice.nextJson(), { type: "auth_ok", room: "alice" });
    extAlice.sendJson({ type: "tab", tabId: 10, title: "Alice Tab", url: "https://alice.test" });

    const extBob = await connectRawWs(srv.extPort, "/ext");
    extBob.sendJson({ type: "auth", token: bobAuth.token });
    assert.deepEqual(await extBob.nextJson(), { type: "auth_ok", room: "bob" });
    extBob.sendJson({ type: "tab", tabId: 20, title: "Bob Tab", url: "https://bob.test" });

    const defaultList = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/json/list`)).json();
    assert.deepEqual(defaultList, []);

    const aliceList = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms/alice/json/list`)).json();
    assert.equal(aliceList.length, 1);
    assert.equal(aliceList[0].title, "Alice Tab");

    const bobList = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms/bob/json/list`)).json();
    assert.equal(bobList.length, 1);
    assert.equal(bobList[0].title, "Bob Tab");

    const aliceVer = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms/alice/json/version`)).json();
    assert.equal(
      aliceVer.webSocketDebuggerUrl,
      `ws://127.0.0.1:${srv.cdpPort}/rooms/alice/devtools/browser/relay`,
    );

    const roomsRes = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms`)).json();
    assert.ok(roomsRes.rooms.some((r) => r.room === "alice" && r.connected === true));
    assert.ok(roomsRes.rooms.some((r) => r.room === "bob" && r.connected === true));
    assert.equal(JSON.stringify(roomsRes).includes(aliceAuth.token), false);

    const cdpAlice = await connectRawWs(srv.cdpPort, "/rooms/alice/devtools/page/tab-10");
    const cdpBob = await connectRawWs(srv.cdpPort, "/rooms/bob/devtools/page/tab-20");

    cdpAlice.sendJson({ id: 1, method: "Runtime.evaluate", params: { expression: "1" } });
    const aliceCmd = await extAlice.nextJson();
    assert.equal(aliceCmd.method, "Runtime.evaluate");
    extAlice.sendJson({ type: "cdp_result", id: aliceCmd.id, result: { owner: "alice" } });
    assert.deepEqual((await cdpAlice.nextJson()).result, { owner: "alice" });

    const revoke = await fetch(`http://127.0.0.1:${srv.cdpPort}/pair/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: "alice" }),
    });
    assert.deepEqual(await revoke.json(), { ok: true, room: "alice", revoked: 1 });
    const aliceClose = await extAlice.nextFrame();
    assert.equal(aliceClose.payload.readUInt16BE(0), 4001);

    const reuse = await connectRawWs(srv.extPort, "/ext");
    reuse.sendJson({ type: "auth", token: aliceAuth.token });
    const reuseClose = await reuse.nextFrame();
    assert.equal(reuseClose.payload.readUInt16BE(0), 4001);

    cdpBob.sendJson({ id: 2, method: "Runtime.evaluate", params: { expression: "2" } });
    const bobCmd = await extBob.nextJson();
    extBob.sendJson({ type: "cdp_result", id: bobCmd.id, result: { owner: "bob" } });
    assert.deepEqual((await cdpBob.nextJson()).result, { owner: "bob" });

    extBob.close();
    cdpAlice.close();
    cdpBob.close();
  });

  test("expires codes, keeps valid codes across lockout cooldown, and rejects bad payloads", async () => {
    activeServer = await startRelayServer({
      pairMode: true,
      pairCodeTtlMs: 250,
      pairLockoutMs: 120,
      extPort: 0,
      cdpPort: 0,
      log: () => {},
    });
    const srv = activeServer;

    const expired = srv.createPairCode("default");
    await new Promise((r) => setTimeout(r, 280));
    const exExpired = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: expired.code }),
    });
    assert.equal(exExpired.status, 401);

    const tooBig = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "x".repeat(2048),
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.headers.get("connection"), "close");

    const badJson = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    });
    assert.equal(badJson.status, 400);

    const validOther = srv.createPairCode("team");
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "000-000" }),
      });
      if (i < 3) {
        assert.equal(r.status, 401);
      } else {
        assert.equal(r.status, 429);
        assert.ok(Number(r.headers.get("retry-after")) > 0);
      }
    }

    const duringLockout = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: validOther.code }),
    });
    assert.equal(duringLockout.status, 429);

    srv.createPairCode("noise");
    const stillLocked = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: validOther.code }),
    });
    assert.equal(stillLocked.status, 429);

    await new Promise((r) => setTimeout(r, 150));
    const afterLockout = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: validOther.code }),
    });
    assert.equal(afterLockout.status, 200);
    assert.equal((await afterLockout.json()).room, "team");
  });

  test("rate limits /pair/exchange to 10 requests per minute", async () => {
    activeServer = await startRelayServer({
      pairMode: true,
      pairLockoutMs: 10,
      extPort: 0,
      cdpPort: 0,
      log: () => {},
    });
    const srv = activeServer;
    let sawRateLimit = false;
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`http://127.0.0.1:${srv.extPort}/pair/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "abc" }),
      });
      if (r.status === 429) {
        assert.equal((await r.json()).error, "rate_limited");
        assert.ok(Number(r.headers.get("retry-after")) > 0);
        sawRateLimit = true;
        break;
      }
      assert.equal(r.status, 400);
    }
    assert.equal(sawRateLimit, true);
  });
});

describe("identity, full browser access, multi-tab & child sessions", () => {
  test("sanitizes identity, routes multi-tab and OOPIF child sessions, handles target lifecycle, dialogs, and downloads", async () => {
    const srv = await startTestServer();
    const ext = await connectRawWs(srv.extPort, "/ext");
    ext.sendJson({ type: "auth", token: TEST_TOKEN });
    assert.deepEqual(await ext.nextJson(), { type: "auth_ok", room: "default" });

    ext.sendJson({
      type: "identity",
      deviceId: "7F3A-92C1",
      deviceName: "  Utkarsh's\u0000\u202e Laptop  ",
      platform: "Chrome on Linux",
      browserVersion: "130.0.1",
    });
    ext.sendJson({
      type: "browser_info",
      product: "Chrome/130.0.1",
      userAgent: "Mozilla/5.0 Chrome/130.0.1",
      protocolVersion: "1.3",
      fullAccess: true,
      capabilities: ["multi-tab", "child-sessions", "downloads"],
    });
    ext.sendJson({
      type: "tabs",
      tabs: [
        { tabId: 1, targetId: "tab-1", title: "One", url: "https://one.test" },
        { tabId: 2, targetId: "tab-2", title: "Two", url: "https://two.test" },
      ],
    });
    ext.sendJson({
      type: "download",
      download: {
        id: 55,
        filename: "/home/alice/Downloads/report.pdf",
        state: "complete",
        mime: "application/pdf",
        totalBytes: 4096,
      },
    });
    ext.sendJson({ type: "ping" });
    assert.deepEqual(await ext.nextJson(), { type: "pong" });

    const health = await (await fetch(`http://127.0.0.1:${srv.extPort}/healthz`)).json();
    assert.deepEqual(health, { ok: true, connected: true });

    const ver = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/json/version`)).json();
    assert.equal(ver.Browser, "Chrome/130.0.1");
    assert.equal(ver["User-Agent"], "Mozilla/5.0 Chrome/130.0.1");

    const list = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/json/list`)).json();
    assert.equal(list.length, 2);
    assert.deepEqual(
      list.map((t) => t.targetId),
      ["tab-1", "tab-2"],
    );

    const roomsBefore = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms`)).json();
    const defRoom = roomsBefore.rooms.find((r) => r.room === "default");
    assert.equal(defRoom.identity.deviceId, "7F3A-92C1");
    assert.equal(defRoom.identity.deviceName, "Utkarsh's Laptop");
    assert.equal(defRoom.fullAccess, true);
    assert.equal(defRoom.tabCount, 2);
    assert.equal(defRoom.downloads.length, 1);
    assert.equal(defRoom.downloads[0].filename, "report.pdf");

    const cdp = await connectRawWs(srv.cdpPort, "/devtools/browser/relay");
    cdp.sendJson({ id: 1, method: "Browser.getVersion" });
    assert.equal((await cdp.nextJson()).result.product, "Chrome/130.0.1");

    cdp.sendJson({ id: 2, method: "Target.attachToTarget", params: { targetId: "tab-2", flatten: true } });
    const attached = await cdp.nextJson();
    const tab2Session = attached.params.sessionId;
    await cdp.nextJson();

    cdp.sendJson({ id: 3, sessionId: tab2Session, method: "Runtime.evaluate", params: { expression: "2" } });
    const cmdTab2 = await ext.nextJson();
    assert.equal(cmdTab2.tabId, 2);
    assert.equal(cmdTab2.targetId, "tab-2");
    ext.sendJson({ type: "cdp_result", id: cmdTab2.id, result: { value: 2 } });
    assert.deepEqual((await cdp.nextJson()).result, { value: 2 });

    ext.sendJson({
      type: "cdp_event",
      tabId: 2,
      targetId: "tab-2",
      method: "Target.attachedToTarget",
      params: {
        sessionId: "oopif-1",
        targetInfo: { targetId: "iframe-9", type: "iframe", url: "https://auth.test" },
        waitingForDebugger: false,
      },
    });
    const childEvt = await cdp.nextJson();
    assert.equal(childEvt.method, "Target.attachedToTarget");
    assert.equal(childEvt.params.sessionId, "oopif-1");

    cdp.sendJson({ id: 4, sessionId: "oopif-1", method: "DOM.getDocument" });
    const childCmd = await ext.nextJson();
    assert.equal(childCmd.tabId, 2);
    assert.equal(childCmd.childSessionId, "oopif-1");
    ext.sendJson({ type: "cdp_result", id: childCmd.id, result: { root: {} } });
    assert.equal((await cdp.nextJson()).sessionId, "oopif-1");

    cdp.sendJson({ id: 41, method: "Target.detachFromTarget", params: { sessionId: "oopif-1" } });
    const detachCmd = await ext.nextJson();
    assert.equal(detachCmd.tabId, 2);
    assert.equal(detachCmd.childSessionId, undefined);
    assert.equal(detachCmd.params.sessionId, "oopif-1");
    ext.sendJson({ type: "cdp_result", id: detachCmd.id, error: { code: -32000, message: "temporary" } });
    assert.equal((await cdp.nextJson()).error.code, -32000);

    cdp.sendJson({ id: 42, sessionId: "oopif-1", method: "DOM.getDocument" });
    const stillMappedCmd = await ext.nextJson();
    assert.equal(stillMappedCmd.childSessionId, "oopif-1");
    ext.sendJson({ type: "cdp_result", id: stillMappedCmd.id, result: { root: {} } });
    assert.equal((await cdp.nextJson()).sessionId, "oopif-1");

    ext.sendJson({ type: "tab", tabId: 2, targetId: "tab-2", title: "Background Update", url: "https://two.test", active: false });
    ext.sendJson({ type: "ping" });
    await ext.nextJson();
    const roomsNoSteal = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms`)).json();
    assert.equal(roomsNoSteal.rooms.find((r) => r.room === "default").tab.targetId, "tab-1");

    ext.sendJson({
      type: "identity",
      deviceId: "bad id!!",
      deviceName: "Valid Name",
      platform: "Chrome on Linux",
    });
    ext.sendJson({ type: "ping" });
    await ext.nextJson();
    const roomsBadId = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms`)).json();
    assert.equal(roomsBadId.rooms.find((r) => r.room === "default").identity.deviceId, "");
    assert.equal(roomsBadId.rooms.find((r) => r.room === "default").identity.deviceName, "Valid Name");

    ext.sendJson({
      type: "cdp_event",
      tabId: 2,
      targetId: "tab-2",
      method: "Page.javascriptDialogOpening",
      params: { message: "Confirm?" },
    });
    await cdp.nextJson();
    const roomsDialog = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms`)).json();
    const tab2State = roomsDialog.rooms.find((r) => r.room === "default").tabs.find((t) => t.targetId === "tab-2");
    assert.equal(tab2State.dialogBlocked, true);

    cdp.sendJson({ id: 5, method: "Target.createTarget", params: { url: "file:///etc/passwd" } });
    const badCreate = await cdp.nextJson();
    assert.match(badCreate.error.message, /only http:\/\/ and https:\/\//i);

    cdp.sendJson({ id: 6, method: "Target.createTarget", params: { url: "https://three.test" } });
    const createMsg = await ext.nextJson();
    assert.equal(createMsg.type, "create_target");
    assert.equal(createMsg.url, "https://three.test");
    ext.sendJson({ type: "tab", tabId: 3, targetId: "tab-3", title: "Three", url: "https://three.test" });
    ext.sendJson({ type: "cdp_result", id: createMsg.id, result: { targetId: "tab-3" } });
    assert.deepEqual((await cdp.nextJson()).result, { targetId: "tab-3" });

    cdp.sendJson({ id: 7, method: "Target.activateTarget", params: { targetId: "tab-3" } });
    const activateMsg = await ext.nextJson();
    assert.equal(activateMsg.type, "activate_target");
    assert.equal(activateMsg.tabId, 3);
    ext.sendJson({ type: "cdp_result", id: activateMsg.id, result: {} });
    assert.equal((await cdp.nextJson()).id, 7);

    cdp.sendJson({ id: 8, method: "Target.closeTarget", params: { targetId: "tab-3" } });
    const closeMsg = await ext.nextJson();
    assert.equal(closeMsg.type, "close_target");
    assert.equal(closeMsg.tabId, 3);
    ext.sendJson({ type: "cdp_result", id: closeMsg.id, result: { success: true } });
    ext.sendJson({ type: "tab_removed", tabId: 3, targetId: "tab-3", reason: "Target closed" });
    assert.deepEqual((await cdp.nextJson()).result, { success: true });

    ext.sendJson({ type: "browser_info", product: "Chrome/130.0.1", userAgent: "Mozilla/5.0", protocolVersion: "1.3", fullAccess: false, capabilities: ["single-tab"] });
    ext.sendJson({ type: "download", download: { id: 99, filename: "/tmp/secret.pdf", state: "complete" } });
    ext.sendJson({ type: "ping" });
    await ext.nextJson();
    const roomsSingle = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms`)).json();
    assert.equal(roomsSingle.rooms.find((r) => r.room === "default").downloads.length, 0);

    ext.close();
    await new Promise((r) => setTimeout(r, 30));
    const roomsAfter = await (await fetch(`http://127.0.0.1:${srv.cdpPort}/rooms`)).json();
    const afterDef = roomsAfter.rooms.find((r) => r.room === "default");
    assert.equal(afterDef.connected, false);
    assert.equal(afterDef.identity, null);
    assert.equal(afterDef.tabCount, 0);
    assert.equal(afterDef.downloads.length, 0);

    cdp.close();
  });
});
