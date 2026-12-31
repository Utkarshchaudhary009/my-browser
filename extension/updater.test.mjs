import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import "./updater.js";

const Updater = globalThis.MyBrowserUpdater;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const updaterSource = fs.readFileSync(path.join(__dirname, "updater.js"), "utf8");
const identitySource = fs.readFileSync(path.join(__dirname, "identity.js"), "utf8");
const reconnectSource = fs.readFileSync(path.join(__dirname, "reconnect.js"), "utf8");
const backgroundSource = fs.readFileSync(
  path.join(__dirname, "background.js"),
  "utf8",
);

function loadBackgroundHarness({
  initialStorage = {},
  existingAlarm = null,
  version = "0.4.0",
  onNativeMessage = (_payload, cb) => cb({ ok: true, updateAvailable: false }),
} = {}) {
  const storage = { ...initialStorage };
  const createdAlarms = [];
  const messageListeners = [];
  let reloadCalls = 0;

  const chrome = {
    runtime: {
      id: "test-ext",
      lastError: null,
      getManifest: () => ({ version }),
      reload: () => {
        reloadCalls += 1;
      },
      sendNativeMessage: (_host, payload, cb) => {
        onNativeMessage(payload, cb);
      },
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
          for (const key of keys) {
            if (key in storage) {
              out[key] = storage[key];
            }
          }
          return out;
        },
        set: async (patch) => {
          Object.assign(storage, patch);
        },
      },
      onChanged: { addListener: () => {} },
    },
    alarms: {
      get: async (name) => (existingAlarm && existingAlarm.name === name ? existingAlarm : undefined),
      create: async (name, info) => {
        createdAlarms.push({ name, info });
      },
      clear: async () => true,
      onAlarm: { addListener: () => {} },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
      onClicked: { addListener: () => {} },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({}),
      onEvent: { addListener: () => {} },
      onDetach: { addListener: () => {} },
    },
    tabs: {
      create: async () => ({}),
      query: async () => [{ id: 10, title: "Example", url: "https://example.com" }],
      onRemoved: { addListener: () => {} },
    },
  };

  const context = {
    chrome,
    WebSocket: class {
      static OPEN = 1;
      readyState = 1;
      send() {}
      close() {}
      addEventListener() {}
    },
    fetch: async () => ({ ok: false, status: 500 }),
    AbortSignal,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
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
    context,
    storage,
    createdAlarms,
    sendMessage,
    getReloadCalls: () => reloadCalls,
    run: (code) => vm.runInContext(code, context),
  };
}

describe("extension updater helpers", () => {
  it("parses and compares semantic versions cleanly", () => {
    assert.deepEqual(Updater.parseSemver("0.4.0"), [0, 4, 0]);
    assert.deepEqual(Updater.parseSemver("v1.2.10"), [1, 2, 10]);
    assert.equal(Updater.parseSemver("0.4"), null);
    assert.equal(Updater.parseSemver("latest"), null);

    assert.equal(Updater.isNewerVersion("0.4.0", "0.4.1"), true);
    assert.equal(Updater.isNewerVersion("0.4.0", "v0.5.0"), true);
    assert.equal(Updater.isNewerVersion("0.9.9", "1.0.0"), true);
    assert.equal(Updater.isNewerVersion("0.4.10", "0.4.2"), false);
    assert.equal(Updater.isNewerVersion("0.4.0", "0.4.0"), false);
    assert.equal(Updater.isNewerVersion("0.4.0", "bad"), false);
  });

  it("triggers auto-update only when idle, signed, and helper is installed", () => {
    const base = {
      autoUpdate: true,
      updateState: "available",
      helperAvailable: true,
      signed: true,
      isSharing: false,
      isConnecting: false,
      inFlightCommands: 0,
      dismissedVersion: "",
      latestVersion: "0.5.0",
    };

    assert.equal(Updater.shouldAutoUpdate(base), true);
    assert.equal(Updater.shouldAutoUpdate({ ...base, autoUpdate: false }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, autoUpdate: undefined }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, helperAvailable: false }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, helperAvailable: undefined }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, signed: false }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, signed: undefined }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, isSharing: true }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, isConnecting: true }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, inFlightCommands: 2 }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, inFlightCommands: -1 }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, inFlightCommands: Number.NaN }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, dismissedVersion: "0.5.0" }), false);
    assert.equal(Updater.shouldAutoUpdate({ ...base, dismissedVersion: "0.4.9" }), true);
    assert.equal(Updater.shouldAutoUpdate({ ...base, updateState: "idle" }), false);
  });

  it("resolves primary update action strictly for signed helper installs", () => {
    assert.equal(
      Updater.resolveUpdateAction({ helperAvailable: true, signed: true }),
      "update",
    );
    assert.equal(
      Updater.resolveUpdateAction({ helperAvailable: true, signed: false }),
      "download",
    );
    assert.equal(
      Updater.resolveUpdateAction({ helperAvailable: false, signed: true }),
      "download",
    );
    assert.equal(
      Updater.resolveUpdateAction({ helperAvailable: false, signed: false }),
      "download",
    );
  });

  it("sanitizes release notes and detects missing native host errors", () => {
    assert.equal(
      Updater.sanitizeNotes("\n## Highlights\n- Faster updates\n"),
      "Highlights",
    );
    assert.equal(
      Updater.isHelperMissingError(
        new Error("Specified native messaging host not found."),
      ),
      true,
    );
    assert.equal(Updater.isHelperMissingError(new Error("timeout")), false);
  });

  it("restricts fallback release URLs to the official repository", () => {
    assert.equal(Updater.isSafeReleaseUrl(Updater.LATEST_RELEASE_ZIP_URL), true);
    assert.equal(
      Updater.isSafeReleaseUrl(
        "https://github.com/Utkarshchaudhary009/my-browser/releases/download/v0.5.0/my-browser-extension.zip",
      ),
      true,
    );
    assert.equal(Updater.isSafeReleaseUrl("https://evil.example/x.zip"), false);
    assert.equal(
      Updater.isSafeReleaseUrl(
        "http://github.com/Utkarshchaudhary009/my-browser/releases/download/v0.5.0/my-browser-extension.zip",
      ),
      false,
    );
    assert.equal(
      Updater.isSafeReleaseUrl(
        "https://user:pass@github.com/Utkarshchaudhary009/my-browser/releases/download/v0.5.0/my-browser-extension.zip",
      ),
      false,
    );
    assert.equal(
      Updater.isSafeReleaseUrl(
        "https://github.com/Utkarshchaudhary009/my-browser/releases/download/v0.5.0/my-browser-extension.zip?redirect=1",
      ),
      false,
    );
    assert.equal(
      Updater.isSafeReleaseUrl(
        "https://github.com/Utkarshchaudhary009/my-browser/releases/download/v0.5.0/my-browser-extension.zip#frag",
      ),
      false,
    );
    assert.equal(
      Updater.isSafeReleaseUrl(
        "https://github.com/Utkarshchaudhary009/my-browser/releases/download/v0.5.0/../../evil.zip",
      ),
      false,
    );
    assert.equal(
      Updater.isSafeReleaseUrl(
        "https://github.com/Utkarshchaudhary009/my-browser/releases/download/v0.5.0/not-a-zip.exe",
      ),
      false,
    );
  });

  it("normalizes updater state with autoUpdate enabled by default", () => {
    const normalized = Updater.normalizeUpdateState(
      {
        state: "available",
        latestVersion: "v0.5.0",
        notes: "- Added 1-click updates",
        downloadUrl: "https://evil.example/bad.zip",
      },
      "0.4.0",
    );
    assert.equal(normalized.autoUpdate, true);
    assert.equal(normalized.latestVersion, "0.5.0");
    assert.equal(normalized.currentVersion, "0.4.0");
    assert.equal(normalized.notes, "Added 1-click updates");
    assert.equal(normalized.downloadUrl, Updater.LATEST_RELEASE_ZIP_URL);
  });

  it("chooses platform-appropriate install commands", () => {
    assert.match(Updater.getInstallCommand("Mozilla/5.0 Windows NT 10.0"), /^irm /);
    assert.match(Updater.getInstallCommand("Mozilla/5.0 Macintosh"), /^curl /);
  });
});

describe("background updater lifecycle", () => {
  it("creates update alarm only when it does not already exist", async () => {
    const missing = loadBackgroundHarness({ existingAlarm: null });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(missing.createdAlarms.length, 1);
    assert.equal(missing.createdAlarms[0].name, "my-browser-update-check");
    assert.equal(missing.createdAlarms[0].info.periodInMinutes, 360);

    const present = loadBackgroundHarness({
      existingAlarm: { name: "my-browser-update-check", periodInMinutes: 360 },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(present.createdAlarms.length, 0);
  });

  it("defers auto-update reload while sharing and reloads once disconnected", async () => {
    const harness = loadBackgroundHarness({
      initialStorage: {
        updateInfo: {
          state: "available",
          latestVersion: "0.5.0",
          helperAvailable: true,
          signed: true,
          autoUpdate: true,
        },
        autoUpdate: true,
      },
      onNativeMessage: (payload, cb) => {
        if (payload.action === "update") {
          harness.run("activeTabId = 42; activeSocket = { readyState: 1, send() {}, close() {} }; isAuthed = true;");
          cb({ ok: true, updated: true, version: "0.5.0" });
          return;
        }
        cb({ ok: true, updateAvailable: false });
      },
    });

    const result = await harness.run("applyUpdate({ auto: true })");
    assert.equal(result.ok, true);
    assert.equal(result.updated, true);
    assert.equal(result.deferredReload, true);
    assert.equal(result.reloading, false);
    assert.equal(harness.getReloadCalls(), 0);
    assert.equal(harness.storage.justUpdatedTo, "0.5.0");

    await harness.run("disconnect('user_toggle')");
    assert.equal(harness.getReloadCalls(), 1);
  });

  it("persists pendingReloadVersion and reloads cleanly after worker restart", async () => {
    const harness = loadBackgroundHarness({
      initialStorage: {
        updateInfo: {
          state: "available",
          latestVersion: "0.5.0",
          helperAvailable: true,
          signed: true,
          autoUpdate: true,
        },
        autoUpdate: true,
      },
      onNativeMessage: (payload, cb) => {
        if (payload.action === "update") {
          harness.run("activeTabId = 42; activeSocket = {}; isAuthed = true;");
          cb({ ok: true, updated: true, version: "0.5.0" });
          return;
        }
        cb({ ok: true, updateAvailable: false });
      },
    });

    const result = await harness.run("applyUpdate({ auto: true })");
    assert.equal(result.deferredReload, true);
    assert.equal(harness.storage.pendingReloadVersion, "0.5.0");

    const restarted = loadBackgroundHarness({
      initialStorage: { ...harness.storage },
      onNativeMessage: (_payload, cb) => cb({ ok: true, updateAvailable: false }),
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(restarted.getReloadCalls(), 1);
    assert.equal(restarted.storage.pendingReloadVersion, "");
  });

  it("returns true from disconnect on deferred reload and triggers reload on connectTab failure", async () => {
    const harness = loadBackgroundHarness({
      initialStorage: {
        updateInfo: {
          state: "updated",
          latestVersion: "0.5.0",
          helperAvailable: true,
          signed: true,
          autoUpdate: true,
          justUpdatedTo: "0.5.0",
        },
        autoUpdate: true,
        pendingReloadVersion: "0.5.0",
      },
      onNativeMessage: (_payload, cb) => cb({ ok: true, updateAvailable: false }),
    });

    await harness.run("activeTabId = 1; activeSocket = {}; isAuthed = true;");
    await harness.run("ensureHydrated()");
    assert.equal(harness.getReloadCalls(), 0);
    const reloaded = await harness.run("disconnect('switching_tab')");
    assert.equal(reloaded, true);
    assert.equal(harness.getReloadCalls(), 1);

    const failHarness = loadBackgroundHarness({
      initialStorage: {
        updateInfo: {
          state: "updated",
          latestVersion: "0.5.0",
          helperAvailable: true,
          signed: true,
          autoUpdate: true,
          justUpdatedTo: "0.5.0",
        },
        autoUpdate: true,
      },
      onNativeMessage: (_payload, cb) => cb({ ok: true, updateAvailable: false }),
    });
    await failHarness.run("ensureHydrated()");
    failHarness.run("pendingReloadVersion = '0.5.0';");
    await failHarness.run("connectTab({ id: 9, title: 'x', url: 'https://example.com' })");
    assert.equal(failHarness.getReloadCalls(), 1);
  });

  it("preserves concurrent set_auto_update and skips check when update is in progress", async () => {
    let finishCheck = null;
    const harness = loadBackgroundHarness({
      initialStorage: {
        updateInfo: {
          state: "idle",
          helperAvailable: true,
          signed: true,
          autoUpdate: true,
        },
        autoUpdate: true,
      },
      onNativeMessage: (payload, cb) => {
        if (payload.action === "check") {
          finishCheck = () =>
            cb({
              ok: true,
              updateAvailable: true,
              latestVersion: "0.5.0",
              helperVersion: "1.0.0",
              signed: true,
            });
        }
      },
    });

    const checkPromise = harness.run("checkForUpdates({ triggerAuto: false })");
    await new Promise((resolve) => setImmediate(resolve));
    const toggleRes = await harness.sendMessage({
      type: "set_auto_update",
      enabled: false,
    });
    assert.equal(toggleRes.ok, true);
    finishCheck();
    const checked = await checkPromise;
    assert.equal(checked.autoUpdate, false);
    assert.equal(harness.storage.autoUpdate, false);

    harness.run("updateInProgress = true;");
    const skipped = await harness.run("checkForUpdates({ triggerAuto: false })");
    assert.equal(skipped.state, "available");
    assert.equal(skipped.autoUpdate, false);
  });

  it("serves popup status and stops sharing cleanly through runtime messages", async () => {
    const harness = loadBackgroundHarness({
      initialStorage: {
        token: "0123456789abcdef",
        room: "studio",
        updateInfo: {
          state: "available",
          latestVersion: "0.5.0",
          helperAvailable: true,
          signed: true,
          autoUpdate: true,
        },
        autoUpdate: true,
      },
    });

    const initial = await harness.sendMessage({ type: "get_popup_status" });
    assert.equal(initial.ok, true);
    assert.equal(initial.paired, true);
    assert.equal(initial.state, "idle");
    assert.equal(initial.room, "studio");
    assert.equal(initial.updateInfo.latestVersion, "0.5.0");

    harness.run("activeTabId = 10; activeSocket = {}; isAuthed = true; activeTabInfo = { title: 'Docs', url: 'https://example.com' };");
    const sharing = await harness.sendMessage({ type: "get_popup_status" });
    assert.equal(sharing.state, "sharing");
    assert.equal(sharing.tabUrl, "https://example.com");

    const stopped = await harness.sendMessage({ type: "stop_sharing" });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.popupStatus.state, "idle");
  });
});
