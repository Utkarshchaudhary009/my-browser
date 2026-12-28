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
    assert.deepEqual(await ext1.nextJson(), { type: "auth_ok" });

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
    assert.deepEqual(await ext1.nextJson(), { type: "auth_ok" });
    ext1.sendJson({ type: "tab", tabId: 1, title: "Old", url: "https://old.test" });

    const cdp = await connectRawWs(srv.cdpPort, "/devtools/page/tab-1");
    cdp.sendJson({ id: 7, method: "Page.reload" });
    await ext1.nextJson();

    const ext2 = await connectRawWs(srv.extPort, "/ext");
    ext2.sendJson({ type: "auth", token: TEST_TOKEN });
    assert.deepEqual(await ext2.nextJson(), { type: "auth_ok" });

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
    assert.deepEqual(await ext.nextJson(), { type: "auth_ok" });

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
  test("full browser-level CDP attach, command forward, event forward, createTarget error", async () => {
    const srv = await startTestServer();
    const ext = await connectRawWs(srv.extPort, "/ext");
    ext.sendJson({ type: "auth", token: TEST_TOKEN });
    assert.deepEqual(await ext.nextJson(), { type: "auth_ok" });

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

    cdp.sendJson({ id: 4, method: "Target.createTarget", params: { url: "https://example.com" } });
    const createErr = await cdp.nextJson();
    assert.equal(createErr.id, 4);
    assert.match(createErr.error.message, /Single-tab relay mode/);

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
    assert.deepEqual(await ext.nextJson(), { type: "auth_ok" });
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
    assert.deepEqual(await ext.nextJson(), { type: "auth_ok" });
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
