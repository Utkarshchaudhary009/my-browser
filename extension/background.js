importScripts("updater.js", "identity.js", "reconnect.js");

const Updater = globalThis.MyBrowserUpdater;
const Identity = globalThis.MyBrowserIdentity;
const Reconnect = globalThis.MyBrowserReconnect;

const DEFAULT_DISCOVERY_URL =
  "https://tubelens-neon.vercel.app/api/v1/tunnel-url?name=my-browser";
const TUNNEL_HOST_RE =
  /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.trycloudflare\.com(?::\d{1,5})?$/;
const MIN_TOKEN_LENGTH = 16;
const KEEPALIVE_ALARM = "my-browser-keepalive";
const RECONNECT_ALARM = "my-browser-reconnect";
const UPDATE_ALARM = "my-browser-update-check";
const KEEPALIVE_MS = 20000;
const SCREENCAST_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const BLOCKED_URL_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "devtools://",
  "view-source:",
  "https://chromewebstore.google.com/",
  "https://chrome.google.com/webstore",
];

let activeTabId = null;
let connectingTabId = null;
let activeTargetId = null;
let activeTabInfo = { title: "", url: "" };
let attachedTabs = new Map();
let attachingTabs = new Map();
let activeSocket = null;
let isAuthed = false;
let debuggerAttached = false;
let keepaliveTimer = null;
let reconnectTimer = null;
let reconnectInFlight = null;
let lastPingSentAt = 0;
let latencyMs = null;
let actionCount = 0;
let connectSeq = 0;
let inFlightCommands = 0;
let badgeMode = "idle";
let lastError = "";
let fullAccess = true;
let autoReconnect = true;
let wantsConnected = false;
let lastTargetTabId = null;
let reconnectAttempt = 0;
let nextRetryAt = 0;
let identity = Identity.normalizeIdentity({}, getUserAgent());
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

function getUserAgent() {
  try {
    return typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  } catch {
    return "";
  }
}

function getCurrentVersion() {
  try {
    return chrome.runtime.getManifest().version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function extractChromeVersion(ua) {
  const match = String(ua || "").match(/Chrome\/(\d+(?:\.\d+){1,3})/);
  return match ? match[1] : "";
}

function isAttachableUrl(rawUrl, { allowEmpty = false } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl) {
    return allowEmpty;
  }
  const lower = rawUrl.toLowerCase();
  for (const prefix of BLOCKED_URL_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return false;
    }
  }
  if (lower === "about:blank") {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "chromewebstore.google.com") {
      return false;
    }
    if (host === "chrome.google.com" && parsed.pathname.startsWith("/webstore")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isAllowedCreateUrl(rawUrl) {
  if (!rawUrl || rawUrl === "about:blank") {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return isAttachableUrl(rawUrl, { allowEmpty: false });
  } catch {
    return false;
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
    attachedTabs.size > 0 ||
    connectingTabId !== null ||
    activeSocket !== null ||
    isAuthed
  );
}

function updateSharingBadge(roomName = "") {
  if (!isAuthed) {
    return;
  }
  badgeMode = "sharing";
  const suffix = roomName && roomName !== "default" ? ` (room: ${roomName})` : "";
  if (fullAccess) {
    const count = attachedTabs.size;
    const text = count > 0 ? String(Math.min(count, 99)) : "ALL";
    setBadge(
      text,
      "#16a34a",
      `My Browser — Full access (${count} tabs)${suffix}`,
    );
    return;
  }
  setBadge("ON", "#16a34a", `My Browser — Sharing this tab${suffix}`);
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
  const idleTitle = fullAccess
    ? "My Browser — Click to connect browser"
    : "My Browser — Click to share this tab";
  setBadge("", "#6b7280", idleTitle);
}

function refreshIdleBadge() {
  if (badgeMode === "idle" && !isBusySharing() && !nextRetryAt) {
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

async function persistIdentity() {
  await chrome.storage.local.set({
    deviceId: identity.deviceId,
    deviceName: identity.deviceName,
    platform: identity.platform,
    browserVersion: identity.browserVersion,
  });
}

async function persistConnectionPrefs() {
  await chrome.storage.local.set({
    fullAccess,
    autoReconnect,
    wantsConnected,
    lastTargetTabId,
    reconnectAttempt,
    nextRetryAt,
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
      "deviceId",
      "deviceName",
      "platform",
      "browserVersion",
      "fullAccess",
      "autoReconnect",
      "wantsConnected",
      "lastTargetTabId",
      "reconnectAttempt",
      "nextRetryAt",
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

    const ua = getUserAgent();
    const hadDeviceId = Boolean(Identity.sanitizeDeviceId(stored.deviceId));
    identity = Identity.normalizeIdentity(
      {
        deviceId: stored.deviceId,
        deviceName: stored.deviceName,
        platform: stored.platform,
        browserVersion: stored.browserVersion || extractChromeVersion(ua),
      },
      ua,
    );
    if (!hadDeviceId) {
      void persistIdentity();
    }

    fullAccess = stored.fullAccess !== false;
    autoReconnect = stored.autoReconnect !== false;
    wantsConnected = Boolean(stored.wantsConnected);
    lastTargetTabId =
      typeof stored.lastTargetTabId === "number" ? stored.lastTargetTabId : null;
    reconnectAttempt =
      typeof stored.reconnectAttempt === "number" && stored.reconnectAttempt >= 0
        ? Math.floor(stored.reconnectAttempt)
        : 0;
    nextRetryAt =
      typeof stored.nextRetryAt === "number" && stored.nextRetryAt > 0
        ? stored.nextRetryAt
        : 0;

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
    if (res.status === 403 || res.status === 429) {
      throw new Error("GitHub API rate limit reached. Try again later.");
    }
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
    void chrome.storage.local.set({ pendingReloadVersion: "" });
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
    isSharing: isBusySharing(),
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

function isPairedToken(token) {
  return (
    typeof token === "string" &&
    token.trim().length >= MIN_TOKEN_LENGTH &&
    token === token.trim()
  );
}

function sendJson(msg) {
  if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
    activeSocket.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

function sendIdentity() {
  return sendJson({
    type: "identity",
    deviceId: identity.deviceId,
    deviceName: identity.deviceName,
    platform: identity.platform,
    browserVersion: identity.browserVersion,
  });
}

function sendBrowserInfo() {
  const ua = getUserAgent();
  const chromeVer = extractChromeVersion(ua);
  const capabilities = fullAccess
    ? [
        "multi-tab",
        "create-target",
        "close-target",
        "activate-target",
        "child-sessions",
        "dialogs",
        "downloads",
      ]
    : ["single-tab"];
  return sendJson({
    type: "browser_info",
    product: chromeVer ? `Chrome/${chromeVer}` : "Chrome/Extension",
    userAgent: ua || "MyBrowserExtension/1.0",
    protocolVersion: "1.3",
    fullAccess,
    capabilities,
  });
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
    lastPingSentAt = Date.now();
    sendJson({ type: "ping" });
  }, KEEPALIVE_MS);
  void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
}

function clearReconnectSchedule({ resetAttempt = false } = {}) {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  void chrome.alarms.clear(RECONNECT_ALARM);
  nextRetryAt = 0;
  if (resetAttempt) {
    reconnectAttempt = 0;
  }
}

function scheduleReconnect(reason) {
  if (!autoReconnect || !wantsConnected) {
    return false;
  }
  const delayMs = Reconnect.getReconnectDelayMs(reconnectAttempt);
  reconnectAttempt += 1;
  nextRetryAt = Date.now() + delayMs;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void chrome.alarms.clear(RECONNECT_ALARM);
    void attemptReconnect();
  }, delayMs);
  void chrome.alarms.create(RECONNECT_ALARM, {
    when: Date.now() + Math.max(delayMs, 30000),
  });
  badgeMode = "retrying";
  const sec = Math.max(1, Math.round(delayMs / 1000));
  setBadge(
    "...",
    "#d97706",
    `My Browser — Waiting for runner (retry in ${sec}s)`,
  );
  lastError = reason || "Waiting for runner.";
  void persistConnectionPrefs();
  broadcastState();
  return true;
}

async function detachDebuggerSafe(tabId) {
  if (tabId === null || tabId === undefined) {
    return;
  }
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

async function detachTabIds(tabIds) {
  for (const tid of tabIds) {
    await detachDebuggerSafe(tid);
  }
}

async function detachAllTabs() {
  const tabIds = Array.from(attachedTabs.keys());
  if (tabIds.length === 0 && debuggerAttached && activeTabId !== null) {
    tabIds.push(activeTabId);
  }
  attachedTabs.clear();
  debuggerAttached = false;
  await detachTabIds(tabIds);
}

function syncActiveTabSummary() {
  if (activeTabId !== null && attachedTabs.has(activeTabId)) {
    const info = attachedTabs.get(activeTabId);
    activeTargetId = info.targetId;
    activeTabInfo = { title: info.title || "", url: info.url || "" };
    return;
  }
  const first = attachedTabs.values().next().value;
  if (first) {
    activeTabId = first.tabId;
    activeTargetId = first.targetId;
    activeTabInfo = { title: first.title || "", url: first.url || "" };
    return;
  }
  activeTabId = null;
  activeTargetId = null;
  activeTabInfo = { title: "", url: "" };
}

function serializeTabs() {
  return Array.from(attachedTabs.values()).map((tab) => ({
    tabId: tab.tabId,
    targetId: tab.targetId,
    title: tab.title || "",
    url: tab.url || "",
    dialogBlocked: Boolean(tab.dialogBlocked),
  }));
}

function getAttachableTabUrl(tab) {
  const url = typeof tab?.url === "string" ? tab.url : "";
  const pendingUrl = typeof tab?.pendingUrl === "string" ? tab.pendingUrl : "";
  if (pendingUrl) {
    return isAttachableUrl(pendingUrl) ? pendingUrl : "";
  }
  return isAttachableUrl(url) ? url : "";
}

async function attachSingleTab(tab, mySeq) {
  const candidateUrl = getAttachableTabUrl(tab);
  if (!tab || tab.id === undefined || !candidateUrl) {
    return null;
  }
  if (attachedTabs.has(tab.id)) {
    const existing = attachedTabs.get(tab.id);
    existing.title = tab.title || existing.title || "";
    existing.url = candidateUrl || existing.url || "";
    return existing;
  }
  while (attachingTabs.has(tab.id)) {
    const inflight = await attachingTabs.get(tab.id);
    if (mySeq !== connectSeq) {
      return null;
    }
    if (inflight) {
      inflight.title = tab.title || inflight.title || "";
      inflight.url = candidateUrl || inflight.url || "";
      return inflight;
    }
    if (attachedTabs.has(tab.id)) {
      const existing = attachedTabs.get(tab.id);
      existing.title = tab.title || existing.title || "";
      existing.url = candidateUrl || existing.url || "";
      return existing;
    }
  }
  if (mySeq !== connectSeq) {
    return null;
  }
  const attachTask = (async () => {
    try {
      await chrome.debugger.attach({ tabId: tab.id }, "1.3");
    } catch {
      return null;
    }
    if (mySeq !== connectSeq) {
      await detachDebuggerSafe(tab.id);
      return null;
    }
    const entry = {
      tabId: tab.id,
      targetId: `tab-${tab.id}`,
      title: tab.title || "",
      url: candidateUrl,
      dialogBlocked: false,
    };
    attachedTabs.set(tab.id, entry);
    debuggerAttached = true;
    if (activeTabId === null) {
      activeTabId = entry.tabId;
      activeTargetId = entry.targetId;
      activeTabInfo = { title: entry.title, url: entry.url };
    }
    return entry;
  })();
  attachingTabs.set(tab.id, attachTask);
  try {
    return await attachTask;
  } finally {
    if (attachingTabs.get(tab.id) === attachTask) {
      attachingTabs.delete(tab.id);
    }
  }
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
  const paired = isPairedToken(stored.token);
  let state = "idle";
  if (!paired && !activeSocket && connectingTabId === null) {
    state = "unpaired";
  } else if (activeSocket && isAuthed) {
    state = "sharing";
  } else if (connectingTabId !== null || activeSocket) {
    state = "connecting";
  } else if (nextRetryAt > 0 && wantsConnected && autoReconnect && paired) {
    state = "retrying";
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
    tabCount: attachedTabs.size > 0 ? attachedTabs.size : activeTabId !== null ? 1 : 0,
    fullAccess,
    autoReconnect,
    wantsConnected,
    nextRetryAt,
    reconnectAttempt,
    latencyMs,
    actionCount,
    identity: { ...identity },
    lastError,
    dismissedUpdateVersion,
    updateInfo: {
      ...updateInfo,
      currentVersion: getCurrentVersion(),
    },
  };
}

async function disconnect(reason, badge = null, { clearWant = true, allowRetry = false, closeCode = 0 } = {}) {
  const mySeq = ++connectSeq;
  stopKeepalive();

  const sockSnapshot = activeSocket;
  const tabIdSnapshot = activeTabId;
  const wasAttachedSnapshot = debuggerAttached;
  const attachedIdsSnapshot = Array.from(attachedTabs.keys());

  const stored = await chrome.storage.local.get(["token"]);
  if (mySeq !== connectSeq) {
    return false;
  }
  const paired = isPairedToken(stored.token);
  const shouldRetry =
    allowRetry &&
    Reconnect.shouldRetryClose({
      closeCode,
      autoReconnect,
      wantsConnected,
      reason,
      paired,
    });

  if (clearWant && !shouldRetry) {
    wantsConnected = false;
    clearReconnectSchedule({ resetAttempt: true });
    void persistConnectionPrefs();
  }

  activeSocket = null;
  connectingTabId = null;
  isAuthed = false;
  latencyMs = null;
  lastPingSentAt = 0;
  attachedTabs.clear();
  debuggerAttached = false;
  activeTabId = null;
  activeTargetId = null;
  activeTabInfo = { title: "", url: "" };

  if (sockSnapshot) {
    try {
      if (sockSnapshot.readyState === WebSocket.OPEN) {
        sockSnapshot.send(JSON.stringify({ type: "detached", reason }));
      }
      sockSnapshot.close(1000, reason);
    } catch {}
  }

  if (attachedIdsSnapshot.length > 0) {
    await detachTabIds(attachedIdsSnapshot);
  } else if (wasAttachedSnapshot && tabIdSnapshot !== null) {
    await detachDebuggerSafe(tabIdSnapshot);
  }

  if (mySeq !== connectSeq) {
    return false;
  }

  if (shouldRetry) {
    const friendly =
      badge?.title?.replace(/^My Browser\s*[—-]\s*/, "") ||
      "Waiting for runner.";
    scheduleReconnect(friendly);
    return false;
  }

  clearReconnectSchedule({ resetAttempt: false });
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

async function attemptReconnect() {
  if (reconnectInFlight) {
    return reconnectInFlight;
  }
  reconnectInFlight = (async () => {
    await ensureHydrated();
    if (!wantsConnected || !autoReconnect || isBusySharing()) {
      return;
    }
    let tab = null;
    if (fullAccess) {
      const allTabs = await chrome.tabs.query({}).catch(() => []);
      tab = allTabs.find((t) => t?.active) || allTabs[0] || null;
    } else if (lastTargetTabId !== null) {
      try {
        tab = await chrome.tabs.get(lastTargetTabId);
      } catch {
        tab = null;
      }
      if (!tab) {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
        tab = tabs[0] || null;
      }
    } else {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      tab = tabs[0] || null;
    }
    if (!wantsConnected || !autoReconnect || isBusySharing()) {
      return;
    }
    if (!fullAccess && (!tab || tab.id === undefined)) {
      scheduleReconnect("Open a web tab to reconnect.");
      return;
    }
    await connectTab(tab, { isRetry: true });
  })();
  try {
    return await reconnectInFlight;
  } finally {
    reconnectInFlight = null;
  }
}

async function handleExtensionControlMessage(msg, mySeq, sock) {
  if (!fullAccess) {
    if (mySeq === connectSeq && activeSocket === sock) {
      sendJson({
        type: "cdp_result",
        id: msg.id,
        error: { code: -32000, message: "Single-tab relay mode: target control is disabled." },
      });
    }
    return;
  }

  if (msg.type === "create_target") {
    const url = typeof msg.url === "string" && msg.url.trim() ? msg.url.trim() : "about:blank";
    if (!isAllowedCreateUrl(url)) {
      sendJson({
        type: "cdp_result",
        id: msg.id,
        error: { code: -32000, message: "Only http:// and https:// target URLs are allowed." },
      });
      return;
    }
    try {
      let created = null;
      if (msg.newWindow && chrome.windows?.create) {
        const win = await chrome.windows.create({ url });
        created = win?.tabs?.[0] || null;
      } else {
        created = await chrome.tabs.create({ url, active: !msg.background });
      }
      if (!fullAccess || mySeq !== connectSeq || activeSocket !== sock) {
        if (mySeq === connectSeq && activeSocket === sock && !fullAccess) {
          sendJson({
            type: "cdp_result",
            id: msg.id,
            error: { code: -32000, message: "Single-tab relay mode: target control is disabled." },
          });
        }
        return;
      }
      if (!created || created.id === undefined) {
        throw new Error("Chrome did not return a created tab.");
      }
      const entry = await attachSingleTab(
        { ...created, pendingUrl: created.pendingUrl || url },
        mySeq,
      );
      if (!fullAccess || mySeq !== connectSeq || activeSocket !== sock) {
        if (entry) {
          attachedTabs.delete(entry.tabId);
          await detachDebuggerSafe(entry.tabId);
        }
        if (mySeq === connectSeq && activeSocket === sock && !fullAccess) {
          sendJson({
            type: "cdp_result",
            id: msg.id,
            error: { code: -32000, message: "Single-tab relay mode: target control is disabled." },
          });
        }
        return;
      }
      if (!entry) {
        throw new Error("Could not attach debugger to the created tab.");
      }
      sendJson({ type: "tab", ...entry, active: !msg.background });
      updateSharingBadge();
      broadcastState();
      sendJson({
        type: "cdp_result",
        id: msg.id,
        result: { targetId: entry.targetId },
      });
    } catch (err) {
      if (mySeq === connectSeq && activeSocket === sock) {
        sendJson({
          type: "cdp_result",
          id: msg.id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    return;
  }

  if (msg.type === "close_target") {
    const tabId = Number(msg.tabId);
    const known = Number.isFinite(tabId) ? attachedTabs.get(tabId) : null;
    if (!known || (typeof msg.targetId === "string" && msg.targetId && msg.targetId !== known.targetId)) {
      if (mySeq === connectSeq && activeSocket === sock) {
        sendJson({
          type: "cdp_result",
          id: msg.id,
          error: { code: -32000, message: "Target not found." },
        });
      }
      return;
    }
    const targetId = known.targetId;
    attachedTabs.delete(tabId);
    try {
      if (!chrome.tabs?.remove) {
        throw new Error("Tab removal is unavailable.");
      }
      await chrome.tabs.remove(tabId);
      syncActiveTabSummary();
      await detachDebuggerSafe(tabId);
      if (mySeq === connectSeq && activeSocket === sock) {
        if (!fullAccess) {
          sendJson({
            type: "cdp_result",
            id: msg.id,
            error: { code: -32000, message: "Single-tab relay mode: target control is disabled." },
          });
        } else {
          sendJson({ type: "cdp_result", id: msg.id, result: { success: true } });
        }
        sendJson({ type: "tab_removed", tabId, targetId, reason: "Target closed" });
        updateSharingBadge();
        broadcastState();
      }
    } catch (err) {
      let stillOpen = false;
      if (chrome.tabs?.get) {
        try {
          const existingTab = await chrome.tabs.get(tabId);
          stillOpen = Boolean(existingTab && existingTab.id !== undefined);
        } catch {
          stillOpen = false;
        }
      }
      if (stillOpen && !attachedTabs.has(tabId)) {
        attachedTabs.set(tabId, known);
      } else if (!stillOpen && mySeq === connectSeq && activeSocket === sock) {
        syncActiveTabSummary();
        sendJson({ type: "tab_removed", tabId, targetId, reason: "tab_closed" });
        updateSharingBadge();
        broadcastState();
      }
      if (mySeq === connectSeq && activeSocket === sock) {
        sendJson({
          type: "cdp_result",
          id: msg.id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    return;
  }

  if (msg.type === "activate_target") {
    const tabId = Number(msg.tabId);
    const known = Number.isFinite(tabId) ? attachedTabs.get(tabId) : null;
    if (!known || (typeof msg.targetId === "string" && msg.targetId && msg.targetId !== known.targetId)) {
      if (mySeq === connectSeq && activeSocket === sock) {
        sendJson({
          type: "cdp_result",
          id: msg.id,
          error: { code: -32000, message: "Target not found." },
        });
      }
      return;
    }
    try {
      const updated = await chrome.tabs.update(tabId, { active: true });
      if (updated?.windowId !== undefined && chrome.windows?.update) {
        await chrome.windows.update(updated.windowId, { focused: true }).catch(() => {});
      }
      if (mySeq !== connectSeq || activeSocket !== sock) {
        return;
      }
      if (!fullAccess) {
        sendJson({
          type: "cdp_result",
          id: msg.id,
          error: { code: -32000, message: "Single-tab relay mode: target control is disabled." },
        });
        return;
      }
      if (attachedTabs.get(tabId) !== known) {
        sendJson({
          type: "cdp_result",
          id: msg.id,
          error: { code: -32000, message: "Target is no longer attached." },
        });
        return;
      }
      activeTabId = known.tabId;
      activeTargetId = known.targetId;
      activeTabInfo = { title: known.title || "", url: known.url || "" };
      sendJson({ type: "tab", ...known, active: true });
      sendJson({ type: "cdp_result", id: msg.id, result: {} });
    } catch (err) {
      if (mySeq === connectSeq && activeSocket === sock) {
        sendJson({
          type: "cdp_result",
          id: msg.id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  }
}

async function connectTab(tab, { isRetry = false } = {}) {
  const mySeq = ++connectSeq;
  if (!isRetry) {
    clearReconnectSchedule({ resetAttempt: true });
    actionCount = 0;
  }
  wantsConnected = true;
  lastTargetTabId = typeof tab?.id === "number" ? tab.id : lastTargetTabId;
  connectingTabId = typeof tab?.id === "number" ? tab.id : 0;
  lastError = "";
  badgeMode = "connecting";
  setBadge("...", "#d97706", "My Browser — Connecting...");
  void persistConnectionPrefs();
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
  if (!isPairedToken(token)) {
    connectingTabId = null;
    wantsConnected = false;
    clearReconnectSchedule({ resetAttempt: true });
    void persistConnectionPrefs();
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
    const msg = err instanceof Error ? err.message : String(err);
    if (autoReconnect && wantsConnected) {
      scheduleReconnect(msg);
      return;
    }
    badgeMode = "error";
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

  attachedTabs.clear();
  if (fullAccess) {
    const allTabs = await chrome.tabs.query({}).catch(() => (tab ? [tab] : []));
    const list = Array.isArray(allTabs) && allTabs.length > 0 ? allTabs : tab ? [tab] : [];
    const localAttached = [];
    for (const candidate of list) {
      if (!candidate || candidate.id === undefined) {
        continue;
      }
      const entry = await attachSingleTab(candidate, mySeq);
      if (entry) {
        localAttached.push(entry.tabId);
      }
      if (mySeq !== connectSeq) {
        await detachTabIds(localAttached);
        return;
      }
    }
    syncActiveTabSummary();
  } else {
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
    const entry = {
      tabId: tab.id,
      targetId: `tab-${tab.id}`,
      title: tab.title || "",
      url: tab.url || "",
      dialogBlocked: false,
    };
    attachedTabs.set(tab.id, entry);
    activeTabId = entry.tabId;
    activeTargetId = entry.targetId;
    activeTabInfo = { title: entry.title, url: entry.url };
    debuggerAttached = true;
  }

  connectingTabId = null;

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
      clearReconnectSchedule({ resetAttempt: true });
      void persistConnectionPrefs();
      startKeepalive();
      sendIdentity();
      sendBrowserInfo();
      if (fullAccess) {
        sendJson({ type: "tabs", tabs: serializeTabs() });
      } else if (activeTabId !== null) {
        sendJson({
          type: "tab",
          tabId: activeTabId,
          targetId: activeTargetId,
          title: activeTabInfo.title,
          url: activeTabInfo.url,
        });
      }
      updateSharingBadge(typeof msg.room === "string" ? msg.room : "");
      broadcastState();
      return;
    }

    if (msg.type === "pong") {
      if (lastPingSentAt > 0) {
        latencyMs = Math.max(1, Date.now() - lastPingSentAt);
        lastPingSentAt = 0;
        broadcastState();
      }
      return;
    }

    if (
      msg.type === "create_target" ||
      msg.type === "close_target" ||
      msg.type === "activate_target"
    ) {
      actionCount += 1;
      inFlightCommands += 1;
      try {
        await handleExtensionControlMessage(msg, mySeq, sock);
      } finally {
        inFlightCommands = Math.max(0, inFlightCommands - 1);
        if (inFlightCommands === 0) {
          if (maybePerformDeferredReload()) {
            return;
          }
          void maybeAutoUpdateWhenIdle();
        }
      }
      return;
    }

    if (msg.type === "cdp_command" && typeof msg.method === "string") {
      const cmdTabId =
        typeof msg.tabId === "number"
          ? msg.tabId
          : activeTabId;
      if (cmdTabId === null || cmdTabId === undefined) {
        sendJson({
          type: "cdp_result",
          id: msg.id,
          error: { code: -32000, message: "No attached tab." },
        });
        return;
      }
      const debuggee = msg.childSessionId
        ? { tabId: cmdTabId, sessionId: msg.childSessionId }
        : { tabId: cmdTabId };
      actionCount += 1;
      inFlightCommands += 1;
      try {
        const result = await chrome.debugger.sendCommand(
          debuggee,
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
      if (event.code === 4001) {
        void disconnect(
          "ws_closed_before_auth",
          {
            text: "!",
            color: "#dc2626",
            title: "My Browser — Auth rejected (check token in Options)",
          },
          { clearWant: true, allowRetry: false, closeCode: event.code },
        );
        return;
      }
      void disconnect(
        "ws_closed_before_auth",
        {
          text: "!",
          color: "#dc2626",
          title: `My Browser — Connection closed (${event.code})`,
        },
        { clearWant: false, allowRetry: true, closeCode: event.code },
      );
      return;
    }
    if (event.code === 4000) {
      void disconnect("replaced_by_other_tab", null, {
        clearWant: true,
        allowRetry: false,
        closeCode: 4000,
      });
      return;
    }
    if (event.code === 4001) {
      void disconnect(
        "session_revoked",
        {
          text: "!",
          color: "#dc2626",
          title: "My Browser — Session revoked (re-pair in Options)",
        },
        { clearWant: true, allowRetry: false, closeCode: 4001 },
      );
      return;
    }
    void disconnect(
      "ws_closed",
      {
        text: "!",
        color: "#dc2626",
        title: `My Browser — Disconnected (${event.code})`,
      },
      { clearWant: false, allowRetry: true, closeCode: event.code },
    );
  });

  sock.addEventListener("error", () => {
    if (mySeq !== connectSeq || activeSocket !== sock) {
      return;
    }
    void disconnect(
      "ws_error",
      {
        text: "!",
        color: "#dc2626",
        title: "My Browser — WebSocket error",
      },
      { clearWant: false, allowRetry: true },
    );
  });
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!activeSocket || !isAuthed) {
    return;
  }
  const tabId = source.tabId;
  const known = attachedTabs.get(tabId);
  if (!known && tabId !== activeTabId) {
    return;
  }
  if (
    method === "Page.screencastFrame" &&
    typeof activeSocket.bufferedAmount === "number" &&
    activeSocket.bufferedAmount > SCREENCAST_BACKPRESSURE_BYTES
  ) {
    return;
  }
  const targetId = known ? known.targetId : activeTargetId;
  const msg = {
    type: "cdp_event",
    method,
    params: params || {},
    tabId,
    targetId,
  };
  if (source.sessionId) {
    msg.childSessionId = source.sessionId;
  }
  sendJson(msg);

  if (method === "Page.javascriptDialogOpening" && known) {
    known.dialogBlocked = true;
    sendJson({ type: "dialog", tabId, targetId, open: true });
  } else if (method === "Page.javascriptDialogClosed" && known) {
    known.dialogBlocked = false;
    sendJson({ type: "dialog", tabId, targetId, open: false });
  }

  if (method === "Page.frameNavigated" && params?.frame && !params.frame.parentId) {
    if (typeof params.frame.url === "string") {
      if (!isAttachableUrl(params.frame.url, { allowEmpty: false })) {
        if (known) {
          attachedTabs.delete(tabId);
          syncActiveTabSummary();
          void detachDebuggerSafe(tabId);
          sendJson({ type: "tab_removed", tabId, targetId, reason: "blocked_url" });
          updateSharingBadge();
          broadcastState();
        }
        return;
      }
      if (known) {
        known.url = params.frame.url;
      }
      if (tabId === activeTabId) {
        activeTabInfo.url = params.frame.url;
      }
      sendJson({
        type: "tab",
        tabId,
        targetId,
        title: known ? known.title : activeTabInfo.title,
        url: params.frame.url,
        active: false,
      });
    }
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (reason === "canceled_by_user") {
    debuggerAttached = false;
    void disconnect("canceled_by_user", null, { clearWant: true, allowRetry: false });
    return;
  }
  const known = attachedTabs.get(tabId);
  if (fullAccess) {
    if (!known) {
      return;
    }
    attachedTabs.delete(tabId);
    syncActiveTabSummary();
    if (isAuthed && activeSocket) {
      sendJson({ type: "tab_removed", tabId, targetId: known.targetId, reason: reason || "detached" });
      updateSharingBadge();
      broadcastState();
    }
    return;
  }
  if (tabId !== activeTabId) {
    return;
  }
  debuggerAttached = false;
  void disconnect("debugger_detached", null, { clearWant: true, allowRetry: false });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const known = attachedTabs.get(tabId);
  if (fullAccess) {
    if (!known) {
      return;
    }
    attachedTabs.delete(tabId);
    syncActiveTabSummary();
    if (isAuthed && activeSocket) {
      sendJson({ type: "tab_removed", tabId, targetId: known.targetId, reason: "tab_closed" });
      updateSharingBadge();
      broadcastState();
    }
    return;
  }
  if (tabId !== activeTabId) {
    return;
  }
  debuggerAttached = false;
  void disconnect("tab_closed", null, { clearWant: true, allowRetry: false });
});

chrome.tabs.onCreated?.addListener((tab) => {
  if (!fullAccess || !isAuthed || !activeSocket || !tab || tab.id === undefined) {
    return;
  }
  if (!getAttachableTabUrl(tab)) {
    return;
  }
  const mySeq = connectSeq;
  void attachSingleTab(tab, mySeq).then((entry) => {
    if (entry && mySeq === connectSeq && isAuthed && activeSocket && fullAccess) {
      sendJson({ type: "tab", ...entry, active: Boolean(tab.active) });
      updateSharingBadge();
      broadcastState();
    }
  });
});

chrome.tabs.onUpdated?.addListener((tabId, changeInfo, tab) => {
  if (!isAuthed || !activeSocket) {
    return;
  }
  const known = attachedTabs.get(tabId);
  if (known) {
    if (typeof changeInfo.url === "string" && changeInfo.url && !isAttachableUrl(changeInfo.url, { allowEmpty: false })) {
      attachedTabs.delete(tabId);
      syncActiveTabSummary();
      void detachDebuggerSafe(tabId);
      sendJson({ type: "tab_removed", tabId, targetId: known.targetId, reason: "blocked_url" });
      updateSharingBadge();
      broadcastState();
      return;
    }
    let changed = false;
    if (typeof changeInfo.title === "string" && changeInfo.title !== known.title) {
      known.title = changeInfo.title;
      changed = true;
    }
    if (typeof changeInfo.url === "string" && changeInfo.url !== known.url) {
      known.url = changeInfo.url;
      changed = true;
    }
    if (changed) {
      if (tabId === activeTabId) {
        activeTabInfo = { title: known.title, url: known.url };
      }
      sendJson({ type: "tab", ...known, active: false });
      broadcastState();
    }
    return;
  }
  if (fullAccess && tab && (changeInfo.url || changeInfo.status === "complete") && isAttachableUrl(tab.url || "", { allowEmpty: false })) {
    const mySeq = connectSeq;
    void attachSingleTab(tab, mySeq).then((entry) => {
      if (entry && mySeq === connectSeq && isAuthed && activeSocket && fullAccess) {
        sendJson({ type: "tab", ...entry, active: false });
        updateSharingBadge();
        broadcastState();
      }
    });
  }
});

function reportDownloadItem(item) {
  if (!fullAccess || !isAuthed || !activeSocket || !item) {
    return;
  }
  const baseName = String(item.filename || "").split(/[\\/]/).pop() || "";
  sendJson({
    type: "download",
    download: {
      id: item.id,
      filename: baseName,
      state: item.state || "in_progress",
      mime: item.mime || "",
      totalBytes: typeof item.totalBytes === "number" ? item.totalBytes : 0,
      updatedAt: Date.now(),
    },
  });
}

chrome.downloads?.onCreated?.addListener((item) => {
  reportDownloadItem(item);
});

chrome.downloads?.onChanged?.addListener((delta) => {
  if (!isAuthed || !activeSocket || !delta || delta.id === undefined) {
    return;
  }
  if (!delta.state && !delta.filename) {
    return;
  }
  chrome.downloads.search?.({ id: delta.id }, (results) => {
    const item = Array.isArray(results) ? results[0] : null;
    if (item) {
      reportDownloadItem(item);
    }
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM && activeSocket) {
    lastPingSentAt = Date.now();
    sendJson({ type: "ping" });
    return;
  }
  if (alarm.name === RECONNECT_ALARM) {
    void attemptReconnect();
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
    if (activeSocket || debuggerAttached || connectingTabId !== null || nextRetryAt > 0) {
      void disconnect("credentials_changed", null, { clearWant: true, allowRetry: false });
    }
  }
});

if (typeof self !== "undefined" && typeof self.addEventListener === "function") {
  self.addEventListener("online", () => {
    void ensureHydrated().then(() => {
      if (wantsConnected && autoReconnect && !isBusySharing()) {
        clearReconnectSchedule({ resetAttempt: true });
        void attemptReconnect();
      }
    });
  });
}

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
      const tab = (tabs && tabs[0]) || null;
      if (!fullAccess && (!tab || tab.id === undefined)) {
        return { ok: false, error: "Open a web tab first." };
      }
      if (activeTabId !== null || connectingTabId !== null || activeSocket !== null) {
        const reloaded = await disconnect("switching_tab", null, { clearWant: false, allowRetry: false });
        if (reloaded) {
          return { ok: true, reloading: true, popupStatus: await getPopupStatus() };
        }
      }
      await connectTab(tab);
      return { ok: true, popupStatus: await getPopupStatus() };
    }
    if (message.type === "retry_now") {
      clearReconnectSchedule({ resetAttempt: true });
      await attemptReconnect();
      return { ok: true, popupStatus: await getPopupStatus() };
    }
    if (message.type === "stop_sharing") {
      await disconnect("user_toggle", null, { clearWant: true, allowRetry: false });
      return { ok: true, popupStatus: await getPopupStatus() };
    }
    if (message.type === "set_full_access") {
      const nextFullAccess = Boolean(message.enabled);
      fullAccess = nextFullAccess;
      await persistConnectionPrefs();
      refreshIdleBadge();
      if (isAuthed && activeSocket) {
        const mySeq = connectSeq;
        if (nextFullAccess) {
          const allTabs = await chrome.tabs.query({}).catch(() => []);
          const localAttached = [];
          for (const candidate of allTabs) {
            if (!fullAccess || mySeq !== connectSeq) {
              break;
            }
            const already = attachedTabs.has(candidate?.id);
            const entry = await attachSingleTab(candidate, mySeq);
            if (entry && !already) {
              localAttached.push(entry.tabId);
            }
          }
          if (!fullAccess || mySeq !== connectSeq) {
            for (const tid of localAttached) {
              attachedTabs.delete(tid);
              await detachDebuggerSafe(tid);
            }
            syncActiveTabSummary();
            return { ok: true, fullAccess, popupStatus: await getPopupStatus() };
          }
          syncActiveTabSummary();
          sendBrowserInfo();
          sendJson({ type: "tabs", tabs: serializeTabs() });
        } else {
          const keepId = activeTabId;
          for (const tid of Array.from(attachedTabs.keys())) {
            if (tid !== keepId) {
              const info = attachedTabs.get(tid);
              attachedTabs.delete(tid);
              await detachDebuggerSafe(tid);
              sendJson({ type: "tab_removed", tabId: tid, targetId: info?.targetId || `tab-${tid}`, reason: "single_tab_mode" });
            }
          }
          syncActiveTabSummary();
          sendBrowserInfo();
          if (activeTabId !== null) {
            sendJson({
              type: "tab",
              tabId: activeTabId,
              targetId: activeTargetId,
              title: activeTabInfo.title,
              url: activeTabInfo.url,
            });
          }
        }
        updateSharingBadge();
      }
      broadcastState();
      return { ok: true, fullAccess, popupStatus: await getPopupStatus() };
    }
    if (message.type === "set_auto_reconnect") {
      autoReconnect = Boolean(message.enabled);
      if (!autoReconnect) {
        clearReconnectSchedule({ resetAttempt: true });
      }
      await persistConnectionPrefs();
      if (autoReconnect && wantsConnected && !isBusySharing()) {
        const stored = await chrome.storage.local.get(["token"]);
        if (isPairedToken(stored.token)) {
          scheduleReconnect("Waiting for runner.");
        }
      }
      broadcastState();
      return { ok: true, autoReconnect, popupStatus: await getPopupStatus() };
    }
    if (message.type === "set_identity") {
      const nextName = Identity.sanitizeDeviceName(message.deviceName);
      identity = {
        ...identity,
        deviceName: nextName || Identity.DEFAULT_DEVICE_NAME,
      };
      await persistIdentity();
      if (isAuthed && activeSocket) {
        sendIdentity();
      }
      broadcastState();
      return { ok: true, identity: { ...identity }, popupStatus: await getPopupStatus() };
    }
    if (message.type === "get_identity") {
      return { ok: true, identity: { ...identity } };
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
    if (wantsConnected && autoReconnect) {
      void attemptReconnect();
    }
    return checkForUpdates({ triggerAuto: true });
  });
});

ensureUpdateAlarm();
void ensureHydrated().then(() => {
  if (maybePerformDeferredReload()) {
    return;
  }
  if (wantsConnected && autoReconnect && !isBusySharing() && nextRetryAt > 0) {
    scheduleReconnect(lastError || "Waiting for runner.");
  }
});
