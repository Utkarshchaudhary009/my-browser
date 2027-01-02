import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import "./reconnect.js";

const Reconnect = globalThis.MyBrowserReconnect;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const updaterSource = fs.readFileSync(path.join(__dirname, "updater.js"), "utf8");
const identitySource = fs.readFileSync(path.join(__dirname, "identity.js"), "utf8");
const reconnectSource = fs.readFileSync(path.join(__dirname, "reconnect.js"), "utf8");
const backgroundSource = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");

function createLifecycleHarness({ initialStorage = {}, tabs = [] } = {}) {
  const storage = { ...initialStorage };
  const alarms = [];
  const clearedAlarms = [];
  const messageListeners = [];
  const detachListeners = [];
  const createdListeners = [];
  const removedListeners = [];
  const attached = [];
  const detached = [];
  const removedTabs = [];
  const createdTabs = [];
  const updatedTabs = [];
  const sentFrames = [];
  let onlineListener = null;

  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    listeners = new Map();
    constructor(url) {
      this.url = url;
      FakeSocket.last = this;
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type, evt) {
      for (const fn of this.listeners.get(type) || []) {
        fn(evt);
      }
    }
    send(raw) {
      sentFrames.push(JSON.parse(raw));
    }
    close() {
      this.readyState = 3;
    }
  }

  const chrome = {
    runtime: {
      id: "test-ext",
      lastError: null,
      getManifest: () => ({ version: "0.4.1" }),
      reload: () => {},
      sendNativeMessage: (_h, _p, cb) => cb({ ok: true, updateAvailable: false }),
      sendMessage: async () => {},
      openOptionsPage: () => {},
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of keys) {
            if (k in storage) {
              out[k] = storage[k];
            }
          }
          return out;
        },
        set: async (patch) => Object.assign(storage, patch),
      },
      onChanged: { addListener: () => {} },
    },
    alarms: {
      get: async () => undefined,
      create: async (name, info) => alarms.push({ name, info }),
      clear: async (name) => {
        clearedAlarms.push(name);
        return true;
      },
      onAlarm: { addListener: () => {} },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    debugger: {
      attach: async (target) => attached.push(target.tabId),
      detach: async (target) => detached.push(target.tabId),
      sendCommand: async () => ({}),
      onEvent: { addListener: () => {} },
      onDetach: { addListener: (fn) => detachListeners.push(fn) },
    },
    tabs: {
      query: async () => tabs,
      get: async (id) => tabs.find((t) => t.id === id) || null,
      create: async (opts) => {
        const next = { id: 90 + createdTabs.length, title: "", url: opts.url };
        createdTabs.push(next);
        tabs.push(next);
        return next;
      },
      remove: async (id) => removedTabs.push(id),
      update: async (id, patch) => {
        updatedTabs.push({ id, patch });
        return { id, windowId: 7 };
      },
      onRemoved: { addListener: (fn) => removedListeners.push(fn) },
      onCreated: { addListener: (fn) => createdListeners.push(fn) },
      onUpdated: { addListener: () => {} },
    },
    windows: {
      update: async () => ({}),
      create: async ({ url }) => ({ tabs: [{ id: 99, title: "", url }] }),
    },
    downloads: {
      onCreated: { addListener: () => {} },
      onChanged: { addListener: () => {} },
    },
  };

  const context = {
    chrome,
    WebSocket: FakeSocket,
    fetch: async () => ({
      ok: true,
      json: async () => ({ data: { url: "https://demo-relay.trycloudflare.com" } }),
    }),
    AbortSignal,
    URL,
    navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0" },
    setTimeout: (fn) => {
      const t = setTimeout(fn, 60000);
      t.unref?.();
      return t;
    },
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    console,
    addEventListener: (type, fn) => {
      if (type === "online") {
        onlineListener = fn;
      }
    },
    importScripts: (...files) => {
      for (const file of files) {
        if (file === "updater.js") {
          vm.runInContext(updaterSource, context);
        } else if (file === "identity.js") {
          vm.runInContext(identitySource, context);
        } else if (file === "reconnect.js") {
          vm.runInContext(reconnectSource, context);
        }
      }
    },
  };
  context.globalThis = context;
  context.self = context;
  vm.createContext(context);
  vm.runInContext(backgroundSource, context, { filename: "background.js" });

  const sendMessage = (message) =>
    new Promise((resolve) => {
      messageListeners[0](message, { id: chrome.runtime.id }, resolve);
    });

  return {
    storage,
    alarms,
    clearedAlarms,
    attached,
    detached,
    removedTabs,
    createdTabs,
    updatedTabs,
    sentFrames,
    sendMessage,
    FakeSocket,
    emitDetach: (source, reason) => detachListeners.forEach((fn) => fn(source, reason)),
    emitOnline: () => onlineListener?.(),
    createdListeners,
    removedListeners,
    chrome,
    run: (code) => vm.runInContext(code, context),
  };
}

describe("extension reconnect helpers", () => {
  it("backs off exponentially and caps at 60 seconds", () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 6, 20].map((a) => Reconnect.getReconnectDelayMs(a)),
      [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000],
    );
  });

  it("retries only on recoverable drops while auto-reconnect and intent are enabled", () => {
    const base = {
      closeCode: 1006,
      autoReconnect: true,
      wantsConnected: true,
      paired: true,
      reason: "ws_closed",
    };
    assert.equal(Reconnect.shouldRetryClose(base), true);
    assert.equal(Reconnect.shouldRetryClose({ ...base, autoReconnect: false }), false);
    assert.equal(Reconnect.shouldRetryClose({ ...base, wantsConnected: false }), false);
    assert.equal(Reconnect.shouldRetryClose({ ...base, paired: false }), false);
    assert.equal(Reconnect.shouldRetryClose({ ...base, closeCode: 4000 }), false);
    assert.equal(Reconnect.shouldRetryClose({ ...base, closeCode: 4001 }), false);
    assert.equal(Reconnect.shouldRetryClose({ ...base, reason: "user_toggle" }), false);
    assert.equal(Reconnect.shouldRetryClose({ ...base, reason: "canceled_by_user" }), false);
  });

  it("formats remaining seconds cleanly", () => {
    assert.equal(Reconnect.formatSecondsRemaining(10500, 10000), 1);
    assert.equal(Reconnect.formatSecondsRemaining(17200, 10000), 8);
    assert.equal(Reconnect.formatSecondsRemaining(9000, 10000), 1);
  });
});

describe("background auto-reconnect, identity, and full-access lifecycle", () => {
  it("schedules retries on drop, respects stop_sharing, and cancels on revoked/4001", async () => {
    const h = createLifecycleHarness({
      initialStorage: {
        token: "0123456789abcdef0123456789abcdef",
        room: "studio",
        fullAccess: true,
        autoReconnect: true,
      },
      tabs: [
        { id: 1, title: "Docs", url: "https://example.com", active: true },
        { id: 2, title: "Settings", url: "chrome://settings" },
        { id: 3, title: "Mail", url: "https://mail.example.com" },
      ],
    });

    await h.sendMessage({ type: "start_sharing" });
    assert.deepEqual(h.attached, [1, 3]);

    const sock1 = h.FakeSocket.last;
    sock1.emit("open");
    sock1.emit("message", { data: JSON.stringify({ type: "auth_ok", room: "studio" }) });
    await new Promise((r) => setImmediate(r));

    assert.equal(h.sentFrames[0].type, "auth");
    assert.equal(h.sentFrames[1].type, "identity");
    assert.equal(h.sentFrames[2].type, "browser_info");
    assert.equal(h.sentFrames[2].fullAccess, true);
    assert.equal(h.sentFrames[3].type, "tabs");
    assert.equal(h.sentFrames[3].tabs.length, 2);

    const renameRes = await h.sendMessage({ type: "set_identity", deviceName: "Desk Chrome" });
    assert.equal(renameRes.identity.deviceName, "Desk Chrome");
    assert.equal(h.storage.deviceName, "Desk Chrome");
    assert.equal(h.sentFrames.at(-1).type, "identity");
    assert.equal(h.sentFrames.at(-1).deviceName, "Desk Chrome");

    sock1.emit("close", { code: 1006 });
    await new Promise((r) => setImmediate(r));
    const retrying = await h.sendMessage({ type: "get_popup_status" });
    assert.equal(retrying.state, "retrying");
    assert.equal(retrying.reconnectAttempt, 1);
    assert.ok(h.alarms.some((a) => a.name === "my-browser-reconnect"));

    const stopped = await h.sendMessage({ type: "stop_sharing" });
    assert.equal(stopped.popupStatus.state, "idle");
    assert.equal(stopped.popupStatus.wantsConnected, false);
    assert.ok(h.clearedAlarms.includes("my-browser-reconnect"));

    await h.sendMessage({ type: "start_sharing" });
    const sock2 = h.FakeSocket.last;
    sock2.emit("open");
    sock2.emit("message", { data: JSON.stringify({ type: "auth_ok", room: "studio" }) });
    await new Promise((r) => setImmediate(r));
    sock2.emit("close", { code: 4001 });
    await new Promise((r) => setImmediate(r));
    const revoked = await h.sendMessage({ type: "get_popup_status" });
    assert.equal(revoked.state, "error");
    assert.equal(revoked.wantsConnected, false);
    assert.match(revoked.lastError, /revoked/i);
  });

  it("handles create_target, activate_target, close_target, and canceled_by_user cleanly", async () => {
    const h = createLifecycleHarness({
      initialStorage: {
        token: "0123456789abcdef0123456789abcdef",
        fullAccess: true,
        autoReconnect: true,
      },
      tabs: [{ id: 10, title: "Home", url: "https://example.com", active: true }],
    });

    await h.sendMessage({ type: "start_sharing" });
    const sock = h.FakeSocket.last;
    sock.emit("open");
    sock.emit("message", { data: JSON.stringify({ type: "auth_ok", room: "default" }) });
    await new Promise((r) => setImmediate(r));

    h.sentFrames.length = 0;
    sock.emit("message", {
      data: JSON.stringify({ type: "create_target", id: 1, url: "https://new.example.com" }),
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(h.createdTabs.length, 1);
    const createdResult = h.sentFrames.find((f) => f.type === "cdp_result" && f.id === 1);
    assert.equal(createdResult.result.targetId, "tab-90");

    sock.emit("message", {
      data: JSON.stringify({ type: "activate_target", id: 2, tabId: 90, targetId: "tab-90" }),
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(h.updatedTabs[0].id, 90);
    assert.equal(h.updatedTabs[0].patch.active, true);

    h.sentFrames.length = 0;
    sock.emit("message", {
      data: JSON.stringify({ type: "close_target", id: 3, tabId: 90, targetId: "tab-90" }),
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.removedTabs, [90]);
    const closeIdx = h.sentFrames.findIndex((f) => f.type === "cdp_result" && f.id === 3);
    const removedIdx = h.sentFrames.findIndex((f) => f.type === "tab_removed");
    assert.ok(closeIdx >= 0 && removedIdx > closeIdx);

    h.emitDetach({ tabId: 10 }, "canceled_by_user");
    await new Promise((r) => setImmediate(r));
    const afterCancel = await h.sendMessage({ type: "get_popup_status" });
    assert.equal(afterCancel.state, "idle");
    assert.equal(afterCancel.wantsConnected, false);
  });

  it("blocks Web Store create_target URLs and rejects target control when fullAccess is off", async () => {
    const h = createLifecycleHarness({
      initialStorage: {
        token: "0123456789abcdef0123456789abcdef",
        fullAccess: true,
        autoReconnect: true,
      },
      tabs: [{ id: 10, title: "Home", url: "https://example.com", active: true }],
    });

    await h.sendMessage({ type: "start_sharing" });
    const sock = h.FakeSocket.last;
    sock.emit("open");
    sock.emit("message", { data: JSON.stringify({ type: "auth_ok", room: "default" }) });
    await new Promise((r) => setImmediate(r));

    h.sentFrames.length = 0;
    sock.emit("message", {
      data: JSON.stringify({ type: "create_target", id: 10, url: "https://chromewebstore.google.com/detail/abc" }),
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(h.sentFrames.find((f) => f.id === 10).error.code, -32000);
    assert.equal(h.createdTabs.length, 0);

    await h.sendMessage({ type: "set_full_access", enabled: false });
    h.sentFrames.length = 0;
    sock.emit("message", {
      data: JSON.stringify({ type: "create_target", id: 11, url: "https://example.org" }),
    });
    await new Promise((r) => setImmediate(r));
    assert.match(h.sentFrames.find((f) => f.id === 11).error.message, /Single-tab relay mode/i);
  });

  it("resumes reconnect when auto-reconnect is re-enabled with wantsConnected", async () => {
    const h = createLifecycleHarness({
      initialStorage: {
        token: "0123456789abcdef0123456789abcdef",
        fullAccess: true,
        autoReconnect: false,
        wantsConnected: true,
      },
      tabs: [{ id: 10, title: "Home", url: "https://example.com", active: true }],
    });

    await h.sendMessage({ type: "set_auto_reconnect", enabled: true });
    const status = await h.sendMessage({ type: "get_popup_status" });
    assert.equal(status.state, "retrying");
    assert.equal(status.reconnectAttempt, 1);
  });

  it("dedupes concurrent pendingUrl attach and finishes close_target before tab_removed", async () => {
    const h = createLifecycleHarness({
      initialStorage: {
        token: "0123456789abcdef0123456789abcdef",
        fullAccess: true,
        autoReconnect: true,
      },
      tabs: [{ id: 10, title: "Home", url: "https://example.com", active: true }],
    });

    const origAttach = h.chrome.debugger.attach;
    let attachCount = 0;
    let onCreatedStartedAttach = false;
    const seenAttach = new Set();
    h.chrome.debugger.attach = async (target, version) => {
      attachCount += 1;
      if (seenAttach.has(target.tabId)) {
        throw new Error(`Another debugger is already attached to tab ${target.tabId}`);
      }
      seenAttach.add(target.tabId);
      await new Promise((r) => setImmediate(r));
      return origAttach(target, version);
    };
    h.chrome.tabs.create = async (opts) => {
      const next = { id: 91, title: "", url: "", pendingUrl: opts.url, active: opts.active };
      h.createdTabs.push(next);
      const before = attachCount;
      for (const fn of h.createdListeners) {
        fn(next);
      }
      onCreatedStartedAttach = attachCount > before;
      return next;
    };
    h.chrome.tabs.remove = async (id) => {
      for (const fn of h.removedListeners) {
        fn(id);
      }
      h.removedTabs.push(id);
    };

    await h.sendMessage({ type: "start_sharing" });
    const sock = h.FakeSocket.last;
    sock.emit("open");
    sock.emit("message", { data: JSON.stringify({ type: "auth_ok", room: "default" }) });
    await new Promise((r) => setImmediate(r));

    const attachBeforeCreate = attachCount;
    h.sentFrames.length = 0;
    sock.emit("message", {
      data: JSON.stringify({ type: "create_target", id: 11, url: "https://pending.example.com" }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const createdResult = h.sentFrames.find((f) => f.type === "cdp_result" && f.id === 11);
    assert.equal(onCreatedStartedAttach, true, "onCreated should initiate attach for pendingUrl");
    assert.equal(attachCount - attachBeforeCreate, 1, "onCreated and create_target must share one attach");
    assert.equal(createdResult?.result?.targetId, "tab-91");

    h.sentFrames.length = 0;
    sock.emit("message", {
      data: JSON.stringify({ type: "close_target", id: 12, tabId: 91, targetId: "tab-91" }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const closeResultIdx = h.sentFrames.findIndex((f) => f.type === "cdp_result" && f.id === 12);
    const removedIdx = h.sentFrames.findIndex((f) => f.type === "tab_removed" && f.targetId === "tab-91");
    assert.ok(closeResultIdx !== -1, "close_target should return cdp_result");
    assert.equal(h.sentFrames[closeResultIdx].result?.success, true);
    assert.ok(removedIdx !== -1, "close_target should emit tab_removed");
    assert.ok(closeResultIdx < removedIdx, "cdp_result must precede tab_removed");
  });

  it("awaits in-flight attach across reconnects and does not restore externally closed tabs", async () => {
    const h = createLifecycleHarness({
      initialStorage: {
        token: "0123456789abcdef0123456789abcdef",
        fullAccess: true,
        autoReconnect: true,
      },
      tabs: [{ id: 10, title: "Home", url: "https://example.com", active: true }],
    });

    let releaseFirstAttach;
    let attachCalls = 0;
    let detachCalls = 0;
    const origAttach = h.chrome.debugger.attach;
    h.chrome.debugger.attach = async (target, version) => {
      attachCalls += 1;
      if (attachCalls === 1) {
        await new Promise((resolve) => {
          releaseFirstAttach = resolve;
        });
      }
      return origAttach(target, version);
    };
    const origDetach = h.chrome.debugger.detach;
    h.chrome.debugger.detach = async (target) => {
      detachCalls += 1;
      return origDetach(target);
    };

    const start1 = h.sendMessage({ type: "start_sharing" });
    await new Promise((r) => setImmediate(r));
    assert.equal(attachCalls, 1);

    await h.sendMessage({ type: "stop_sharing" });
    const start2 = h.sendMessage({ type: "start_sharing" });
    await new Promise((r) => setImmediate(r));
    assert.equal(attachCalls, 1, "second connect must await first attach before retrying");

    releaseFirstAttach();
    await Promise.all([start1, start2]);
    assert.equal(attachCalls, 2, "second connect should attach cleanly after stale attach detaches");
    assert.equal(detachCalls, 1);

    const sock = h.FakeSocket.last;
    sock.emit("open");
    sock.emit("message", { data: JSON.stringify({ type: "auth_ok", room: "default" }) });
    await new Promise((r) => setImmediate(r));

    h.chrome.tabs.get = async () => null;
    h.chrome.tabs.remove = async () => {
      throw new Error("No tab with id: 10");
    };
    h.sentFrames.length = 0;
    sock.emit("message", {
      data: JSON.stringify({ type: "close_target", id: 22, tabId: 10, targetId: "tab-10" }),
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      h.sentFrames.some((f) => f.type === "tab_removed" && f.targetId === "tab-10"),
      "externally closed tab must emit tab_removed instead of being restored",
    );
  });
});
