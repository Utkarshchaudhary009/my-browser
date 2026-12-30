importScripts("updater.js");

const Updater = globalThis.MyBrowserUpdater;

const DEFAULT_DISCOVERY_URL =
  "https://tubelens-neon.vercel.app/api/v1/tunnel-url?name=my-browser";
const TUNNEL_HOST_RE =
  /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.trycloudflare\.com(?::\d{1,5})?$/;
const MIN_TOKEN_LENGTH = 16;
const KEEPALIVE_ALARM = "my-browser-keepalive";
const UPDATE_ALARM = "my-browser-update-check";
const KEEPALIVE_MS = 20000;

let activeTabId = null;
let connectingTabId = null;
let activeTargetId = null;
let activeTabInfo = { title: "", url: "" };
let activeSocket = null;
let isAuthed = false;
let debuggerAttached = false;
let keepaliveTimer = null;
let connectSeq = 0;
let inFlightCommands = 0;
let badgeMode = "idle";
let lastError = "";
let updateInProgress = false;
let updateCheckPromise = null;
let hydratePromise = null;
let dismissedUpdateVersion = "";
let pendingReloadVersion = "";
let updateInfo = Updater.normalizeUpdateState(
  {
    state: "idle",
    helperAvailable: false,
    signed: false,
    autoUpdate: true,
  },
  getCurrentVersion(),
);

function getCurrentVersion() {
  try {
    return chrome.runtime.getManifest().version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function setBadge(text, color, title) {
  void chrome.action.setBadgeText({ text });
  if (color) {
    void chrome.action.setBadgeBackgroundColor({ color });
  }
  void chrome.action.setTitle({ title });
}

function isBusySharing() {
  return (
    activeTabId !== null ||
    connectingTabId !== null ||
    activeSocket !== null ||
    isAuthed
  );
}

function applyIdleBadge() {
  badgeMode = "idle";
  if (
    updateInfo.state === "available" &&
    updateInfo.latestVersion &&
    updateInfo.latestVersion !== dismissedUpdateVersion
  ) {
    setBadge(
      "↑",
      "#7c4dda",
      `My Browser — Update v${updateInfo.latestVersion} available`,
    );
    return;
  }
  setBadge("", "#6b7280", "My Browser — Click to share this tab");
}

function refreshIdleBadge() {
  if (badgeMode === "idle" && !isBusySharing()) {
    applyIdleBadge();
  }
}

function buildVersionedReleaseUrl(version) {
  const clean = Updater.parseSemver(version)
    ? String(version).trim().replace(/^v/, "")
    : "";
  if (!clean) {
    return Updater.LATEST_RELEASE_ZIP_URL;
  }
  const candidate = `https://github.com/Utkarshchaudhary009/my-browser/releases/download/v${clean}/my-browser-extension.zip`;
  return Updater.isSafeReleaseUrl(candidate)
    ? candidate
    : Updater.LATEST_RELEASE_ZIP_URL;
}

async function persistUpdateState() {
  await chrome.storage.local.set({
    updateInfo,
    autoUpdate: updateInfo.autoUpdate,
    justUpdatedTo: updateInfo.justUpdatedTo,
    dismissedUpdateVersion,
    pendingReloadVersion,
  });
}

async function ensureHydrated() {
  if (hydratePromise) {
    return hydratePromise;
  }
  hydratePromise = (async () => {
    const stored = await chrome.storage.local.get([
      "updateInfo",
      "autoUpdate",
      "justUpdatedTo",
      "dismissedUpdateVersion",
      "pendingReloadVersion",
    ]);
    const currentVersion = getCurrentVersion();
    const rawInfo =
      stored.updateInfo && typeof stored.updateInfo === "object"
        ? stored.updateInfo
        : {};
    const autoUpdate =
      stored.autoUpdate !== undefined
        ? stored.autoUpdate !== false
        : rawInfo.autoUpdate !== false;
    let justUpdatedTo =
      typeof stored.justUpdatedTo === "string"
        ? stored.justUpdatedTo
        : typeof rawInfo.justUpdatedTo === "string"
          ? rawInfo.justUpdatedTo
          : "";
    dismissedUpdateVersion =
      typeof stored.dismissedUpdateVersion === "string"
        ? stored.dismissedUpdateVersion
        : "";
    pendingReloadVersion =
      typeof stored.pendingReloadVersion === "string"
        ? stored.pendingReloadVersion
        : "";
    if (pendingReloadVersion && pendingReloadVersion === currentVersion) {
      pendingReloadVersion = "";
      void chrome.storage.local.set({ pendingReloadVersion: "" });
    }

    let normalized = Updater.normalizeUpdateState(
      {
        ...rawInfo,
        signed: rawInfo.signed === true,
        autoUpdate,
        justUpdatedTo,
      },
      currentVersion,
    );

    if (
      normalized.latestVersion &&
      Updater.isNewerVersion(currentVersion, normalized.latestVersion) &&
      normalized.state === "available"
    ) {
      justUpdatedTo = "";
      normalized = { ...normalized, justUpdatedTo: "" };
    } else if (
      normalized.state === "available" &&
      (!normalized.latestVersion ||
        !Updater.isNewerVersion(currentVersion, normalized.latestVersion))
    ) {
      normalized = {
        ...normalized,
        state: justUpdatedTo === currentVersion ? "updated" : "idle",
        latestVersion: justUpdatedTo === currentVersion ? currentVersion : "",
        notes: "",
        error: "",
      };
    } else if (justUpdatedTo === currentVersion && normalized.state === "idle") {
      normalized = {
        ...normalized,
        state: "updated",
        latestVersion: currentVersion,
      };
    }

    updateInfo = normalized;
    refreshIdleBadge();
  })();
  return hydratePromise;
}

function ensureUpdateAlarm() {
  void chrome.alarms
    .get(UPDATE_ALARM)
    .then((existing) => {
      if (!existing) {
        return chrome.alarms.create(UPDATE_ALARM, {
          periodInMinutes: Updater.UPDATE_CHECK_INTERVAL_MINUTES,
        });
      }
      return undefined;
    })
    .catch(() => {});
}

function maybePerformDeferredReload() {
  if (!pendingReloadVersion || isBusySharing() || inFlightCommands > 0) {
    return false;
  }
  pendingReloadVersion = "";
  void chrome.storage.local.set({ pendingReloadVersion: "" });
  chrome.runtime.reload();
  return true;
}

function sendNativeMessage(payload) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendNativeMessage(
        Updater.NATIVE_HOST_NAME,
        payload,
        (response) => {
          const err = chrome.runtime.lastError;
          if (err) {
            reject(new Error(err.message || "Native messaging failed"));
            return;
          }
          resolve(response || {});
        },
      );
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

async function fetchGitHubLatestRelease(currentVersion) {
  const res = await fetch(Updater.LATEST_RELEASE_API_URL, {
    cache: "no-store",
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new Error(`Update check HTTP ${res.status}`);
  }
  const payload = await res.json();
  const rawTag = String(payload?.tag_name || "").trim();
  const latestVersion = Updater.parseSemver(rawTag)
    ? rawTag.replace(/^v/, "")
    : "";
  const assets = Array.isArray(payload?.assets) ? payload.assets : [];
  const zipAsset = assets.find(
    (asset) => asset?.name === "my-browser-extension.zip",
  );
  const candidateUrl = zipAsset?.browser_download_url || "";
  const downloadUrl = Updater.isSafeReleaseUrl(candidateUrl)
    ? candidateUrl
    : buildVersionedReleaseUrl(latestVersion);
  const updateAvailable = Updater.isNewerVersion(currentVersion, latestVersion);
  return {
    latestVersion,
    updateAvailable,
    notes: Updater.sanitizeNotes(payload?.body || ""),
    downloadUrl,
  };
}

async function openFallbackDownload(candidateUrl) {
  const url = Updater.isSafeReleaseUrl(candidateUrl)
    ? candidateUrl
    : Updater.LATEST_RELEASE_ZIP_URL;
  await chrome.tabs.create({ url });
  return {
    ok: true,
    updated: false,
    fallbackDownload: true,
    downloadUrl: url,
  };
}

async function checkForUpdates({ triggerAuto = true } = {}) {
  if (updateInProgress) {
    return updateInfo;
  }
  if (updateCheckPromise) {
    return updateCheckPromise;
  }
  updateCheckPromise = (async () => {
    await ensureHydrated();
    if (updateInProgress) {
      return updateInfo;
    }
    const currentVersion = getCurrentVersion();
    const now = Date.now();

    try {
      const res = await sendNativeMessage({ action: "check" });
      if (updateInProgress) {
        return updateInfo;
      }
      if (!res || res.ok !== true) {
        updateInfo = Updater.normalizeUpdateState(
          {
            state: "error",
            latestVersion: updateInfo.latestVersion,
            notes: updateInfo.notes,
            helperAvailable: true,
            helperVersion:
              typeof res?.helperVersion === "string"
                ? res.helperVersion
                : updateInfo.helperVersion,
            signed: false,
            autoUpdate: updateInfo.autoUpdate,
            lastCheckedAt: now,
            justUpdatedTo: updateInfo.justUpdatedTo,
            error: String(res?.error || res?.reason || "Update check failed"),
            downloadUrl: updateInfo.downloadUrl,
          },
          currentVersion,
        );
      } else {
        const latestVersion = Updater.parseSemver(res.latestVersion)
          ? String(res.latestVersion).trim().replace(/^v/, "")
          : "";
        const updateAvailable = Boolean(
          res.updateAvailable &&
            Updater.isNewerVersion(currentVersion, latestVersion),
        );
        const nextJustUpdatedTo = updateAvailable
          ? ""
          : updateInfo.justUpdatedTo;
        const state = updateAvailable
          ? "available"
          : nextJustUpdatedTo === currentVersion
            ? "updated"
            : "up-to-date";
        updateInfo = Updater.normalizeUpdateState(
          {
            state,
            latestVersion,
            notes: res.notes || "",
            helperAvailable: true,
            helperVersion:
              typeof res.helperVersion === "string" ? res.helperVersion : "",
            signed: res.signed === true,
            autoUpdate: updateInfo.autoUpdate,
            lastCheckedAt: now,
            justUpdatedTo: nextJustUpdatedTo,
            error: "",
            downloadUrl: buildVersionedReleaseUrl(latestVersion),
          },
          currentVersion,
        );
      }
    } catch (err) {
      if (updateInProgress) {
        return updateInfo;
      }
      if (Updater.isHelperMissingError(err)) {
        try {
          const gh = await fetchGitHubLatestRelease(currentVersion);
          if (updateInProgress) {
            return updateInfo;
          }
          const nextJustUpdatedTo = gh.updateAvailable
            ? ""
            : updateInfo.justUpdatedTo;
          const state = gh.updateAvailable
            ? "available"
            : nextJustUpdatedTo === currentVersion
              ? "updated"
              : "up-to-date";
          updateInfo = Updater.normalizeUpdateState(
            {
              state,
              latestVersion: gh.latestVersion,
              notes: gh.notes,
              helperAvailable: false,
              helperVersion: "",
              signed: false,
              autoUpdate: updateInfo.autoUpdate,
              lastCheckedAt: now,
              justUpdatedTo: nextJustUpdatedTo,
              error: "",
              downloadUrl: gh.downloadUrl,
            },
            currentVersion,
          );
        } catch (ghErr) {
          if (updateInProgress) {
            return updateInfo;
          }
          updateInfo = Updater.normalizeUpdateState(
            {
              state: "error",
              latestVersion: updateInfo.latestVersion,
              notes: updateInfo.notes,
              helperAvailable: false,
              helperVersion: "",
              signed: false,
              autoUpdate: updateInfo.autoUpdate,
              lastCheckedAt: now,
              justUpdatedTo: updateInfo.justUpdatedTo,
              error:
                ghErr instanceof Error ? ghErr.message : String(ghErr),
              downloadUrl: updateInfo.downloadUrl,
            },
            currentVersion,
          );
        }
      } else {
        updateInfo = Updater.normalizeUpdateState(
          {
            state: "error",
            latestVersion: updateInfo.latestVersion,
            notes: updateInfo.notes,
            helperAvailable: updateInfo.helperAvailable,
            helperVersion: updateInfo.helperVersion,
            signed: false,
            autoUpdate: updateInfo.autoUpdate,
            lastCheckedAt: now,
            justUpdatedTo: updateInfo.justUpdatedTo,
            error: err instanceof Error ? err.message : String(err),
            downloadUrl: updateInfo.downloadUrl,
          },
          currentVersion,
        );
      }
    }

    await persistUpdateState();
    refreshIdleBadge();
    if (triggerAuto) {
      void maybeAutoUpdateWhenIdle();
    }
    return updateInfo;
  })();

  try {
    return await updateCheckPromise;
  } finally {
    updateCheckPromise = null;
  }
}

async function applyUpdate({ auto = false } = {}) {
  await ensureHydrated();
  if (updateInProgress) {
    return {
      ok: false,
      updated: false,
      error: "Update already in progress.",
    };
  }

  if (pendingReloadVersion) {
    if (auto) {
      return {
        ok: true,
        updated: true,
        reloading: false,
        deferredReload: true,
        version: pendingReloadVersion,
      };
    }
    if (pendingReloadVersion) {
      void chrome.storage.local.set({ pendingReloadVersion: "" });
    }
    const version = pendingReloadVersion;
    pendingReloadVersion = "";
    setTimeout(() => {
      chrome.runtime.reload();
    }, 180);
    return {
      ok: true,
      updated: true,
      reloading: true,
      version,
    };
  }

  const safeDownloadUrl = Updater.isSafeReleaseUrl(updateInfo.downloadUrl)
    ? updateInfo.downloadUrl
    : Updater.LATEST_RELEASE_ZIP_URL;

  if (
    !updateInfo.helperAvailable ||
    (updateInfo.helperAvailable && updateInfo.signed === false)
  ) {
    if (auto) {
      return { ok: false, updated: false };
    }
    return openFallbackDownload(safeDownloadUrl);
  }

  updateInProgress = true;
  const currentVersion = getCurrentVersion();
  try {
    const res = await sendNativeMessage({ action: "update" });
    if (res && res.ok === true && res.updated === true) {
      const nextVersion = Updater.parseSemver(res.version)
        ? String(res.version).trim().replace(/^v/, "")
        : updateInfo.latestVersion;
      dismissedUpdateVersion = "";
      updateInfo = Updater.normalizeUpdateState(
        {
          ...updateInfo,
          state: "updated",
          latestVersion: nextVersion,
          justUpdatedTo: nextVersion,
          lastCheckedAt: Date.now(),
          error: "",
        },
        currentVersion,
      );
      const deferReload = auto && (isBusySharing() || inFlightCommands > 0);
      pendingReloadVersion = deferReload ? nextVersion : "";
      await persistUpdateState();
      if (deferReload) {
        return {
          ok: true,
          updated: true,
          reloading: false,
          deferredReload: true,
          version: nextVersion,
        };
      }
      setTimeout(() => {
        chrome.runtime.reload();
      }, 180);
      return {
        ok: true,
        updated: true,
        reloading: true,
        version: nextVersion,
      };
    }

    if (res && res.ok === true && res.updated === false) {
      updateInfo = Updater.normalizeUpdateState(
        {
          ...updateInfo,
          state: "up-to-date",
          lastCheckedAt: Date.now(),
          error: "",
        },
        currentVersion,
      );
      await persistUpdateState();
      refreshIdleBadge();
      return {
        ok: true,
        updated: false,
        version: res.version || currentVersion,
      };
    }

    if (
      res?.reason === "unsigned_release" ||
      res?.reason === "signing_key_not_configured"
    ) {
      updateInfo = Updater.normalizeUpdateState(
        {
          ...updateInfo,
          signed: false,
          error: "",
          lastCheckedAt: Date.now(),
        },
        currentVersion,
      );
      await persistUpdateState();
      if (auto) {
        return { ok: false, updated: false, reason: res.reason };
      }
      return openFallbackDownload(safeDownloadUrl);
    }

    const errorMessage = String(
      res?.error || res?.reason || "Update failed.",
    );
    updateInfo = Updater.normalizeUpdateState(
      {
        ...updateInfo,
        state: "error",
        error: errorMessage,
        lastCheckedAt: Date.now(),
      },
      currentVersion,
    );
    await persistUpdateState();
    return {
      ok: false,
      updated: false,
      reason: res?.reason || "update_failed",
      error: updateInfo.error,
    };
  } catch (err) {
    if (Updater.isHelperMissingError(err)) {
      updateInfo = Updater.normalizeUpdateState(
        {
          ...updateInfo,
          helperAvailable: false,
          helperVersion: "",
          signed: false,
          error: "",
          lastCheckedAt: Date.now(),
        },
        currentVersion,
      );
      await persistUpdateState();
      if (auto) {
        return { ok: false, updated: false };
      }
      return openFallbackDownload(safeDownloadUrl);
    }
    const errorMessage = err instanceof Error ? err.message : String(err);
    updateInfo = Updater.normalizeUpdateState(
      {
        ...updateInfo,
        state: "error",
        error: errorMessage,
        lastCheckedAt: Date.now(),
      },
      currentVersion,
    );
    await persistUpdateState();
    return { ok: false, updated: false, error: updateInfo.error };
  } finally {
    updateInProgress = false;
  }
}

async function maybeAutoUpdateWhenIdle() {
  await ensureHydrated();
  if (updateInProgress) {
    return;
  }
  if (maybePerformDeferredReload()) {
    return;
  }
  const canAuto = Updater.shouldAutoUpdate({
    autoUpdate: updateInfo.autoUpdate,
    updateState: updateInfo.state,
    helperAvailable: updateInfo.helperAvailable,
    signed: updateInfo.signed,
    isSharing: activeTabId !== null || activeSocket !== null || isAuthed,
    isConnecting: connectingTabId !== null,
    inFlightCommands,
    dismissedVersion: dismissedUpdateVersion,
    latestVersion: updateInfo.latestVersion,
  });
  if (!canAuto) {
    return;
  }
  await applyUpdate({ auto: true });
}

function isValidTunnelHost(raw) {
  if (typeof raw !== "string") {
    return false;
  }
  const normalized = raw.trim().replace(/\/+$/, "");
  if (!TUNNEL_HOST_RE.test(normalized)) {
    return false;
  }
  try {
    const parsed = new URL(normalized);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.endsWith(".trycloudflare.com")
    );
  } catch {
    return false;
  }
}

function isValidDiscoveryUrl(raw) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function sendJson(msg) {
  if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
    activeSocket.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

function stopKeepalive() {
  if (keepaliveTimer !== null) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
  void chrome.alarms.clear(KEEPALIVE_ALARM);
}

function startKeepalive() {
  stopKeepalive();
  keepaliveTimer = setInterval(() => {
    sendJson({ type: "ping" });
  }, KEEPALIVE_MS);
  void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
}

async function detachDebuggerSafe(tabId) {
  if (tabId === null) {
    return;
  }
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

function broadcastState() {
  try {
    const maybePromise = chrome.runtime.sendMessage({ type: "state_updated" });
    if (maybePromise && typeof maybePromise.catch === "function") {
      void maybePromise.catch(() => {});
    }
  } catch {}
}

async function getPopupStatus() {
  await ensureHydrated();
  const stored = await chrome.storage.local.get([
    "token",
    "room",
    "directRelayUrl",
  ]);
  const paired =
    typeof stored.token === "string" &&
    stored.token.trim().length >= MIN_TOKEN_LENGTH &&
    stored.token === stored.token.trim();
  let state = "idle";
  if (!paired && !activeSocket && connectingTabId === null) {
    state = "unpaired";
  } else if (activeSocket && isAuthed) {
    state = "sharing";
  } else if (connectingTabId !== null || activeSocket) {
    state = "connecting";
  } else if (lastError) {
    state = "error";
  }
  return {
    ok: true,
    state,
    paired,
    room: stored.room || "default",
    directRelayUrl: stored.directRelayUrl || "",
    tabTitle: activeTabInfo.title || "",
    tabUrl: activeTabInfo.url || "",
    lastError,
    dismissedUpdateVersion,
    updateInfo: {
      ...updateInfo,
      currentVersion: getCurrentVersion(),
    },
  };
}

async function disconnect(reason, badge = null) {
  const mySeq = ++connectSeq;
  stopKeepalive();

  const sock = activeSocket;
  const tabId = activeTabId;
  const wasAttached = debuggerAttached;

  activeSocket = null;
  activeTabId = null;
  connectingTabId = null;
  activeTargetId = null;
  activeTabInfo = { title: "", url: "" };
  isAuthed = false;
  debuggerAttached = false;

  if (sock) {
    try {
      if (sock.readyState === WebSocket.OPEN) {
        sock.send(JSON.stringify({ type: "detached", reason }));
      }
      sock.close(1000, reason);
    } catch {}
  }

  if (wasAttached && tabId !== null) {
    await detachDebuggerSafe(tabId);
  }

  if (mySeq !== connectSeq) {
    return false;
  }

  if (badge) {
    badgeMode = "error";
    lastError = String(badge.title || "").replace(/^My Browser\s*[—-]\s*/, "");
    setBadge(badge.text, badge.color, badge.title);
  } else {
    lastError = "";
    applyIdleBadge();
  }
  broadcastState();

  if (maybePerformDeferredReload()) {
    return true;
  }
  void maybeAutoUpdateWhenIdle();
  return false;
}

async function fetchRelayWsUrl(discoveryUrl) {
  if (!isValidDiscoveryUrl(discoveryUrl)) {
    throw new Error("Discovery URL must be https://");
  }
  const res = await fetch(discoveryUrl, {
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new Error(`Discovery HTTP ${res.status}`);
  }
  const payload = await res.json();
  const rawUrl = payload?.data?.url;
  if (!rawUrl) {
    throw new Error("No live runner URL published yet");
  }
  const normalized = String(rawUrl).trim().replace(/\/+$/, "");
  if (!isValidTunnelHost(normalized)) {
    throw new Error("Discovery returned a non-trycloudflare host");
  }
  const parsed = new URL(normalized);
  return `wss://${parsed.host}/ext`;
}

async function connectTab(tab) {
  const mySeq = ++connectSeq;
  connectingTabId = tab.id;
  lastError = "";
  badgeMode = "connecting";
  setBadge("...", "#d97706", "My Browser — Connecting...");
  broadcastState();

  const stored = await chrome.storage.local.get([
    "discoveryUrl",
    "directRelayUrl",
    "token",
  ]);
  if (mySeq !== connectSeq) {
    return;
  }

  const discoveryUrl = stored.discoveryUrl || DEFAULT_DISCOVERY_URL;
  const directRelayUrl = stored.directRelayUrl || "";
  const token = stored.token || "";
  if (token.trim().length < MIN_TOKEN_LENGTH || token !== token.trim()) {
    connectingTabId = null;
    badgeMode = "error";
    lastError = "Pair in Settings first.";
    setBadge("!", "#dc2626", "My Browser — Pair in Options first");
    broadcastState();
    if (!maybePerformDeferredReload()) {
      void maybeAutoUpdateWhenIdle();
      void chrome.runtime.openOptionsPage();
    }
    return;
  }

  let wsUrl;
  try {
    if (directRelayUrl) {
      const normalized = directRelayUrl.trim().replace(/\/+$/, "");
      if (!isValidTunnelHost(normalized)) {
        throw new Error("Saved relay URL is not a valid trycloudflare host");
      }
      wsUrl = `wss://${new URL(normalized).host}/ext`;
    } else {
      wsUrl = await fetchRelayWsUrl(discoveryUrl);
    }
  } catch (err) {
    if (mySeq !== connectSeq) {
      return;
    }
    connectingTabId = null;
    badgeMode = "error";
    const msg = err instanceof Error ? err.message : String(err);
    lastError = msg;
    setBadge("!", "#dc2626", `My Browser — ${msg}`);
    broadcastState();
    if (!maybePerformDeferredReload()) {
      void maybeAutoUpdateWhenIdle();
    }
    return;
  }

  if (mySeq !== connectSeq) {
    return;
  }

  try {
    await chrome.debugger.attach({ tabId: tab.id }, "1.3");
  } catch (err) {
    if (mySeq !== connectSeq) {
      return;
    }
    connectingTabId = null;
    badgeMode = "error";
    const msg = err instanceof Error ? err.message : String(err);
    lastError = `Attach failed: ${msg}`;
    setBadge("!", "#dc2626", `My Browser — Attach failed: ${msg}`);
    broadcastState();
    if (!maybePerformDeferredReload()) {
      void maybeAutoUpdateWhenIdle();
    }
    return;
  }

  if (mySeq !== connectSeq) {
    await detachDebuggerSafe(tab.id);
    return;
  }

  connectingTabId = null;
  activeTabId = tab.id;
  activeTargetId = `tab-${tab.id}`;
  activeTabInfo = { title: tab.title || "", url: tab.url || "" };
  debuggerAttached = true;

  const sock = new WebSocket(wsUrl);
  activeSocket = sock;
  isAuthed = false;

  sock.addEventListener("open", () => {
    if (mySeq !== connectSeq || activeSocket !== sock) {
      sock.close(1000, "Superseded");
      return;
    }
    sock.send(JSON.stringify({ type: "auth", token }));
  });

  sock.addEventListener("message", async (event) => {
    if (mySeq !== connectSeq || activeSocket !== sock) {
      return;
    }
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }

    if (msg.type === "auth_ok") {
      isAuthed = true;
      lastError = "";
      badgeMode = "sharing";
      startKeepalive();
      sendJson({
        type: "tab",
        tabId: activeTabId,
        targetId: activeTargetId,
        title: activeTabInfo.title,
        url: activeTabInfo.url,
      });
      const roomLabel =
        typeof msg.room === "string" && msg.room && msg.room !== "default"
          ? ` (room: ${msg.room})`
          : "";
      setBadge(
        "ON",
        "#16a34a",
        `My Browser — Sharing this tab${roomLabel}`,
      );
      broadcastState();
      return;
    }

    if (msg.type === "pong") {
      return;
    }

    if (msg.type === "cdp_command" && typeof msg.method === "string") {
      const cmdTabId = activeTabId;
      inFlightCommands += 1;
      try {
        const result = await chrome.debugger.sendCommand(
          { tabId: cmdTabId },
          msg.method,
          msg.params || {},
        );
        if (mySeq === connectSeq && activeSocket === sock) {
          sendJson({ type: "cdp_result", id: msg.id, result: result || {} });
        }
      } catch (err) {
        if (mySeq === connectSeq && activeSocket === sock) {
          sendJson({
            type: "cdp_result",
            id: msg.id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
      } finally {
        inFlightCommands = Math.max(0, inFlightCommands - 1);
        if (inFlightCommands === 0) {
          if (maybePerformDeferredReload()) {
            return;
          }
          void maybeAutoUpdateWhenIdle();
        }
      }
    }
  });

  sock.addEventListener("close", (event) => {
    if (mySeq !== connectSeq || activeSocket !== sock) {
      return;
    }
    if (!isAuthed) {
      const hint =
        event.code === 4001
          ? "My Browser — Auth rejected (check token in Options)"
          : `My Browser — Connection closed (${event.code})`;
      void disconnect("ws_closed_before_auth", {
        text: "!",
        color: "#dc2626",
        title: hint,
      });
      return;
    }
    if (event.code === 4000) {
      void disconnect("replaced_by_other_tab");
      return;
    }
    if (event.code === 4001) {
      void disconnect("session_revoked", {
        text: "!",
        color: "#dc2626",
        title: "My Browser — Session revoked (re-pair in Options)",
      });
      return;
    }
    void disconnect("ws_closed", {
      text: "!",
      color: "#dc2626",
      title: `My Browser — Disconnected (${event.code})`,
    });
  });

  sock.addEventListener("error", () => {
    if (mySeq !== connectSeq || activeSocket !== sock) {
      return;
    }
    void disconnect("ws_error", {
      text: "!",
      color: "#dc2626",
      title: "My Browser — WebSocket error",
    });
  });
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId !== activeTabId || !activeSocket || !isAuthed) {
    return;
  }
  sendJson({ type: "cdp_event", method, params: params || {}, tabId: source.tabId });
  if (method === "Page.frameNavigated" && params?.frame && !params.frame.parentId) {
    if (typeof params.frame.url === "string") {
      activeTabInfo.url = params.frame.url;
      sendJson({
        type: "tab",
        tabId: activeTabId,
        targetId: activeTargetId,
        title: activeTabInfo.title,
        url: activeTabInfo.url,
      });
    }
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== activeTabId) {
    return;
  }
  debuggerAttached = false;
  void disconnect("debugger_detached");
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId !== activeTabId) {
    return;
  }
  debuggerAttached = false;
  void disconnect("tab_closed");
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM && activeSocket) {
    sendJson({ type: "ping" });
    return;
  }
  if (alarm.name === UPDATE_ALARM) {
    void checkForUpdates({ triggerAuto: true });
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") {
    return;
  }
  if (changes.token || changes.room || changes.directRelayUrl) {
    if (activeSocket || debuggerAttached || connectingTabId !== null) {
      void disconnect("credentials_changed");
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id && sender.id !== chrome.runtime.id) {
    return false;
  }
  if (!message || typeof message.type !== "string") {
    return false;
  }

  const handle = async () => {
    await ensureHydrated();
    if (message.type === "get_popup_status") {
      return getPopupStatus();
    }
    if (message.type === "start_sharing") {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab || tab.id === undefined) {
        return { ok: false, error: "Open a web tab first." };
      }
      if (activeTabId !== null || connectingTabId !== null || activeSocket !== null) {
        const reloaded = await disconnect("switching_tab");
        if (reloaded) {
          return { ok: true, reloading: true, popupStatus: await getPopupStatus() };
        }
      }
      await connectTab(tab);
      return { ok: true, popupStatus: await getPopupStatus() };
    }
    if (message.type === "stop_sharing") {
      await disconnect("user_toggle");
      return { ok: true, popupStatus: await getPopupStatus() };
    }
    if (message.type === "open_options") {
      await chrome.runtime.openOptionsPage();
      return { ok: true };
    }
    if (message.type === "get_update_status") {
      return {
        ok: true,
        updateInfo: {
          ...updateInfo,
          currentVersion: getCurrentVersion(),
        },
        dismissedUpdateVersion,
      };
    }
    if (message.type === "check_update") {
      const next = await checkForUpdates({ triggerAuto: false });
      return { ok: true, updateInfo: next, dismissedUpdateVersion };
    }
    if (message.type === "apply_update") {
      const result = await applyUpdate({ auto: false });
      return {
        ...result,
        updateInfo: {
          ...updateInfo,
          currentVersion: getCurrentVersion(),
        },
      };
    }
    if (message.type === "set_auto_update") {
      const enabled = Boolean(message.enabled);
      updateInfo = { ...updateInfo, autoUpdate: enabled };
      await persistUpdateState();
      if (enabled) {
        void maybeAutoUpdateWhenIdle();
      }
      return { ok: true, updateInfo };
    }
    if (message.type === "dismiss_update") {
      if (message.kind === "updated" || updateInfo.state !== "available") {
        updateInfo = {
          ...updateInfo,
          justUpdatedTo: "",
          state: updateInfo.state === "updated" ? "idle" : updateInfo.state,
        };
      } else if (updateInfo.latestVersion) {
        dismissedUpdateVersion = updateInfo.latestVersion;
      }
      await persistUpdateState();
      refreshIdleBadge();
      return { ok: true, updateInfo, dismissedUpdateVersion };
    }
    return { ok: false, error: "Unknown message type" };
  };

  handle()
    .then((res) => sendResponse(res))
    .catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  ensureUpdateAlarm();
  void ensureHydrated().then(() => {
    refreshIdleBadge();
    if (maybePerformDeferredReload()) {
      return undefined;
    }
    return checkForUpdates({ triggerAuto: true });
  });
});

chrome.runtime.onStartup.addListener(() => {
  badgeMode = "idle";
  ensureUpdateAlarm();
  void ensureHydrated().then(() => {
    refreshIdleBadge();
    if (maybePerformDeferredReload()) {
      return undefined;
    }
    return checkForUpdates({ triggerAuto: true });
  });
});

ensureUpdateAlarm();
void ensureHydrated().then(() => {
  maybePerformDeferredReload();
});
