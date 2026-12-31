const Updater = globalThis.MyBrowserUpdater;
const Identity = globalThis.MyBrowserIdentity;
const HAS_EXTENSION_RUNTIME =
  typeof chrome !== "undefined" &&
  Boolean(chrome?.runtime?.sendMessage) &&
  Boolean(chrome?.storage?.local);

const DEFAULT_DISCOVERY_URL =
  "https://tubelens-neon.vercel.app/api/v1/tunnel-url?name=my-browser";
const TUNNEL_HOST_RE =
  /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.trycloudflare\.com(?::\d{1,5})?$/;
const PAIR_CODE_RE = /^\d{6}$/;
const MIN_TOKEN_LENGTH = 16;

const pageSubtitle = document.getElementById("pageSubtitle");
const unpairedCard = document.getElementById("unpairedCard");
const pairedCard = document.getElementById("pairedCard");
const identityDisplayRow = document.getElementById("identityDisplayRow");
const identityEditRow = document.getElementById("identityEditRow");
const identityNameInput = document.getElementById("identityNameInput");
const editNameBtn = document.getElementById("editNameBtn");
const saveNameBtn = document.getElementById("saveNameBtn");
const identityPlatform = document.getElementById("identityPlatform");
const pairedRoom = document.getElementById("pairedRoom");
const copyDeviceIdBtn = document.getElementById("copyDeviceIdBtn");
const identityDeviceId = document.getElementById("identityDeviceId");
const pairedTitle = document.getElementById("pairedTitle");
const pairedMeta = document.getElementById("pairedMeta");
const fullAccessToggle = document.getElementById("fullAccessToggle");
const autoReconnectToggle = document.getElementById("autoReconnectToggle");
const toggleRePairBtn = document.getElementById("toggleRePairBtn");
const rePairRow = document.getElementById("rePairRow");
const rePairCodeInput = document.getElementById("rePairCode");
const rePairBtn = document.getElementById("rePairBtn");
const unpairBtn = document.getElementById("unpair");
const pairCodeInput = document.getElementById("pairCode");
const pairTargetInput = document.getElementById("pairTarget");
const pairBtn = document.getElementById("pairBtn");
const discoveryInput = document.getElementById("discoveryUrl");
const tokenInput = document.getElementById("token");
const saveBtn = document.getElementById("save");
const testBtn = document.getElementById("test");
const statusEl = document.getElementById("status");
const versionBadge = document.getElementById("versionBadge");
const helperBadge = document.getElementById("helperBadge");
const updateSummary = document.getElementById("updateSummary");
const updateBanner = document.getElementById("updateBanner");
const updateSpinner = document.getElementById("updateSpinner");
const updateBannerTitle = document.getElementById("updateBannerTitle");
const updateBannerSub = document.getElementById("updateBannerSub");
const autoUpdateToggle = document.getElementById("autoUpdateToggle");
const checkUpdateBtn = document.getElementById("checkUpdateBtn");
const applyUpdateBtn = document.getElementById("applyUpdateBtn");
const dismissUpdatedBtn = document.getElementById("dismissUpdatedBtn");
const copySetupBtn = document.getElementById("copySetupBtn");
const updateStatusEl = document.getElementById("updateStatus");

let autoUpdateEnabled = true;
let currentIdentity = Identity.normalizeIdentity({}, navigator.userAgent);

function setStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = kind ? `status-line ${kind}` : "status-line";
}

function setUpdateStatus(text, kind = "") {
  updateStatusEl.textContent = text;
  updateStatusEl.className = kind ? `status-line card-status ${kind}` : "status-line card-status";
}

function setUpdateBusy(busy) {
  checkUpdateBtn.disabled = busy;
  applyUpdateBtn.disabled = busy;
  dismissUpdatedBtn.disabled = busy;
  autoUpdateToggle.disabled = busy;
}

function getManifestVersion() {
  if (!HAS_EXTENSION_RUNTIME) {
    return "0.3.0";
  }
  try {
    return chrome.runtime.getManifest().version || "0.3.0";
  } catch {
    return "0.3.0";
  }
}

function sendRuntimeMessage(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (response) => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new Error(err.message || "Extension communication failed."));
        return;
      }
      resolve(response || {});
    });
  });
}

function renderUpdateState(rawInfo) {
  const info = Updater.normalizeUpdateState(rawInfo || {}, getManifestVersion());
  const action = Updater.resolveUpdateAction({
    helperAvailable: info.helperAvailable,
    signed: info.signed,
  });

  versionBadge.textContent = `v${info.currentVersion}`;
  if (action === "update") {
    helperBadge.textContent = "Update helper ready";
    helperBadge.className = "badge mint";
  } else if (info.helperAvailable) {
    helperBadge.textContent = "Unsigned, manual download";
    helperBadge.className = "badge amber";
  } else {
    helperBadge.textContent = "No update helper";
    helperBadge.className = "badge neutral";
  }

  autoUpdateEnabled = info.autoUpdate !== false;
  autoUpdateToggle.setAttribute("aria-checked", autoUpdateEnabled ? "true" : "false");

  updateSummary.hidden = true;
  updateBanner.hidden = true;
  updateSpinner.hidden = true;
  applyUpdateBtn.hidden = true;
  dismissUpdatedBtn.hidden = true;
  updateBannerSub.textContent = "";

  if (info.state === "updating") {
    updateBanner.hidden = false;
    updateBanner.className = "update-banner";
    updateSpinner.hidden = false;
    updateBannerTitle.textContent = "Verifying the signature and reloading the extension...";
    updateBannerSub.textContent = info.latestVersion
      ? `Version ${info.latestVersion}`
      : "";
    return;
  }

  if (info.state === "available" && info.latestVersion) {
    updateBanner.hidden = false;
    if (action === "update") {
      updateBanner.className = "update-banner";
      updateBannerTitle.textContent = `Update from v${info.currentVersion} to v${info.latestVersion}`;
      updateBannerSub.textContent =
        info.notes || "It keeps your settings and waits to reload while you share a tab.";
      applyUpdateBtn.className = "btn primary sm";
      applyUpdateBtn.textContent = "Update now";
      applyUpdateBtn.hidden = false;
      return;
    }

    if (info.helperAvailable) {
      updateBanner.className = "update-banner amber";
      updateBannerTitle.textContent = `Unsigned update from v${info.currentVersion} to v${info.latestVersion}`;
      updateBannerSub.textContent =
        "The update helper refuses unsigned installs. Download the ZIP file to update manually.";
      applyUpdateBtn.className = "btn light sm";
      applyUpdateBtn.textContent = "Download";
      applyUpdateBtn.hidden = false;
      return;
    }

    updateBanner.className = "update-banner neutral";
    updateBannerTitle.textContent = `Update from v${info.currentVersion} to v${info.latestVersion}`;
    updateBannerSub.textContent =
      "Install the update helper once to apply signed updates from this page.";
    applyUpdateBtn.className = "btn dark sm";
    applyUpdateBtn.textContent = "Download";
    applyUpdateBtn.hidden = false;
    return;
  }

  if (info.state === "error") {
    updateBanner.hidden = false;
    updateBanner.className = "update-banner rose";
    updateBannerTitle.textContent = "Update check failed";
    updateBannerSub.textContent =
      info.error || "My Browser could not reach GitHub Releases. Try again when you are back online.";
    return;
  }

  if (info.state === "updated" || info.justUpdatedTo) {
    const targetVersion = info.justUpdatedTo || info.currentVersion;
    updateBanner.hidden = false;
    updateBanner.className = "update-banner mint";
    updateBannerTitle.textContent = `Updated to v${targetVersion}`;
    updateBannerSub.textContent =
      "The update kept your pairing token, browser identity, and settings.";
    dismissUpdatedBtn.hidden = false;
    return;
  }

  updateSummary.hidden = false;
  updateSummary.textContent = `v${info.currentVersion} is the latest version. My Browser checks for updates every 6 hours.`;
}

async function loadUpdateStatus() {
  if (!HAS_EXTENSION_RUNTIME) {
    renderUpdateState({
      state: "idle",
      helperAvailable: false,
      signed: false,
      autoUpdate: true,
    });
    setUpdateStatus("Opened outside Chrome. Load the extension folder to check for updates.");
    return;
  }

  versionBadge.textContent = `v${getManifestVersion()}`;
  updateSummary.hidden = false;
  updateSummary.textContent = "Loading update status...";
  setUpdateBusy(true);
  try {
    const res = await sendRuntimeMessage({ type: "get_update_status" });
    if (!res.ok) {
      throw new Error(res.error || "Failed to load update status.");
    }
    renderUpdateState(res.updateInfo);
    setUpdateStatus("");
  } catch (err) {
    renderUpdateState({
      state: "error",
      helperAvailable: false,
      signed: false,
      autoUpdate: autoUpdateEnabled,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    setUpdateBusy(false);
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

function setBusy(busy) {
  pairBtn.disabled = busy;
  rePairBtn.disabled = busy;
  unpairBtn.disabled = busy;
  saveBtn.disabled = busy;
  testBtn.disabled = busy;
}

function renderPairedState(stored) {
  const hasToken =
    typeof stored.token === "string" &&
    stored.token.trim().length >= MIN_TOKEN_LENGTH &&
    stored.token === stored.token.trim();

  if (!hasToken) {
    pairedCard.hidden = true;
    unpairedCard.hidden = false;
    rePairRow.hidden = true;
    toggleRePairBtn.textContent = "Use a new pairing code";
    pageSubtitle.textContent = "Pair once to connect this browser.";
    return;
  }

  const room = stored.room || "default";
  const target = stored.directRelayUrl
    ? `Direct relay: ${stored.directRelayUrl}`
    : "Auto-discovery";
  currentIdentity = Identity.normalizeIdentity(
    {
      deviceId: stored.deviceId || currentIdentity.deviceId,
      deviceName: stored.deviceName || currentIdentity.deviceName,
      platform: stored.platform || currentIdentity.platform,
      browserVersion: stored.browserVersion || currentIdentity.browserVersion,
    },
    navigator.userAgent,
  );
  pairedTitle.textContent = currentIdentity.deviceName;
  identityPlatform.textContent = currentIdentity.platform;
  pairedRoom.textContent = `Room "${room}"`;
  identityDeviceId.textContent = currentIdentity.deviceId;
  pairedMeta.textContent = target;
  identityDisplayRow.hidden = false;
  identityEditRow.hidden = true;
  unpairedCard.hidden = true;
  pairedCard.hidden = false;
  pageSubtitle.textContent = "This browser is paired and ready to share tabs.";
}

async function resolveRelayOrigin(rawTarget) {
  const trimmed = rawTarget.trim().replace(/\/+$/, "");
  if (isValidTunnelHost(trimmed)) {
    return { origin: trimmed, direct: true };
  }
  if (!isValidDiscoveryUrl(trimmed)) {
    throw new Error(
      "Enter a valid https://*.trycloudflare.com URL or https:// discovery URL.",
    );
  }
  const res = await fetch(trimmed, {
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new Error(`Discovery endpoint returned HTTP ${res.status}.`);
  }
  const payload = await res.json();
  const rawUrl = payload?.data?.url;
  if (!rawUrl) {
    throw new Error("No live relay URL published in this slot right now.");
  }
  const normalized = String(rawUrl).trim().replace(/\/+$/, "");
  if (!isValidTunnelHost(normalized)) {
    throw new Error("Discovery URL returned an unexpected host.");
  }
  return { origin: normalized, direct: false };
}

async function loadSettings() {
  if (!HAS_EXTENSION_RUNTIME) {
    discoveryInput.value = DEFAULT_DISCOVERY_URL;
    pairTargetInput.value = DEFAULT_DISCOVERY_URL;
    renderPairedState({});
    return;
  }

  const stored = await chrome.storage.local.get([
    "discoveryUrl",
    "directRelayUrl",
    "token",
    "room",
    "deviceId",
    "deviceName",
    "platform",
    "browserVersion",
    "fullAccess",
    "autoReconnect",
  ]);
  const discoveryUrl = stored.discoveryUrl || DEFAULT_DISCOVERY_URL;
  discoveryInput.value = discoveryUrl;
  pairTargetInput.value = stored.directRelayUrl || discoveryUrl;
  tokenInput.value = stored.token || "";
  fullAccessToggle.setAttribute(
    "aria-checked",
    stored.fullAccess !== false ? "true" : "false",
  );
  autoReconnectToggle.setAttribute(
    "aria-checked",
    stored.autoReconnect !== false ? "true" : "false",
  );
  renderPairedState(stored);
}

async function performPair(rawCode, rawTarget) {
  if (!HAS_EXTENSION_RUNTIME) {
    setStatus("Open this page inside Chrome to pair.", "err");
    return;
  }
  const digits = rawCode.replace(/[\s-]/g, "");
  if (!PAIR_CODE_RE.test(digits)) {
    setStatus("Enter the 6-digit pairing code from your relay.", "err");
    return;
  }

  const target = rawTarget.trim() || DEFAULT_DISCOVERY_URL;
  setBusy(true);
  setStatus("Pairing with relay...");

  try {
    const resolved = await resolveRelayOrigin(target);
    const res = await fetch(`${resolved.origin}/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ code: digits }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 429) {
        setStatus(
          "Too many tries. Generate a new pairing code and wait a minute.",
          "err",
        );
      } else if (res.status === 401) {
        setStatus("The pairing code is wrong or expired. Generate a new code.", "err");
      } else {
        setStatus(`Pairing failed with HTTP ${res.status}.`, "err");
      }
      return;
    }

    if (
      typeof data.token !== "string" ||
      data.token.trim().length < MIN_TOKEN_LENGTH
    ) {
      setStatus("Relay returned an invalid device token.", "err");
      return;
    }

    const room =
      typeof data.room === "string" && data.room.trim()
        ? data.room.trim()
        : "default";
    const nextState = resolved.direct
      ? {
          discoveryUrl: discoveryInput.value.trim() || DEFAULT_DISCOVERY_URL,
          directRelayUrl: resolved.origin,
          token: data.token,
          room,
        }
      : {
          discoveryUrl: target,
          directRelayUrl: "",
          token: data.token,
          room,
        };

    await chrome.storage.local.set(nextState);
    discoveryInput.value = nextState.discoveryUrl;
    pairCodeInput.value = "";
    rePairCodeInput.value = "";
    rePairRow.hidden = true;
    toggleRePairBtn.textContent = "Use a new pairing code";
    tokenInput.value = data.token;
    renderPairedState(nextState);
    setStatus(
      `Paired to room "${room}". Click the extension icon on any tab to share it.`,
      "ok",
    );
  } catch (err) {
    setStatus(
      `Pairing failed: ${err instanceof Error ? err.message : String(err)}`,
      "err",
    );
  } finally {
    setBusy(false);
  }
}

pairBtn.addEventListener("click", () => {
  void performPair(pairCodeInput.value, pairTargetInput.value);
});

rePairBtn.addEventListener("click", () => {
  void performPair(rePairCodeInput.value, pairTargetInput.value || discoveryInput.value);
});

toggleRePairBtn.addEventListener("click", () => {
  const show = rePairRow.hidden;
  rePairRow.hidden = !show;
  toggleRePairBtn.textContent = show ? "Cancel" : "Use a new pairing code";
  if (show) {
    rePairCodeInput.focus();
  }
});

unpairBtn.addEventListener("click", async () => {
  if (!HAS_EXTENSION_RUNTIME) {
    return;
  }
  await chrome.storage.local.remove(["token", "room", "directRelayUrl"]);
  tokenInput.value = "";
  pairTargetInput.value = discoveryInput.value.trim() || DEFAULT_DISCOVERY_URL;
  renderPairedState({});
  setStatus("Unpaired locally.", "ok");
});

saveBtn.addEventListener("click", async () => {
  if (!HAS_EXTENSION_RUNTIME) {
    setStatus("Open this page inside Chrome to save settings.", "err");
    return;
  }
  const discoveryUrl = discoveryInput.value.trim() || DEFAULT_DISCOVERY_URL;
  const token = tokenInput.value;

  if (!isValidDiscoveryUrl(discoveryUrl)) {
    setStatus("Discovery URL must be a valid https:// URL.", "err");
    return;
  }
  if (token.trim().length < MIN_TOKEN_LENGTH || token !== token.trim()) {
    setStatus(
      `Token must be at least ${MIN_TOKEN_LENGTH} characters with no leading or trailing spaces.`,
      "err",
    );
    return;
  }

  const nextState = {
    discoveryUrl,
    directRelayUrl: "",
    token,
    room: "default",
  };
  await chrome.storage.local.set(nextState);
  pairTargetInput.value = discoveryUrl;
  renderPairedState(nextState);
  setStatus("Saved locally.", "ok");
});

testBtn.addEventListener("click", async () => {
  const discoveryUrl = discoveryInput.value.trim() || DEFAULT_DISCOVERY_URL;
  if (!isValidDiscoveryUrl(discoveryUrl)) {
    setStatus("Discovery URL must be a valid https:// URL.", "err");
    return;
  }

  setBusy(true);
  setStatus("Checking discovery URL...");
  try {
    const resolved = await resolveRelayOrigin(discoveryUrl);
    setStatus(`Live relay host: ${resolved.origin}`, "ok");
  } catch (err) {
    setStatus(
      `Discovery check failed: ${err instanceof Error ? err.message : String(err)}`,
      "err",
    );
  } finally {
    setBusy(false);
  }
});

checkUpdateBtn.addEventListener("click", async () => {
  if (!HAS_EXTENSION_RUNTIME) {
    setUpdateStatus("Open this page inside Chrome to check for updates.", "err");
    return;
  }
  setUpdateBusy(true);
  checkUpdateBtn.textContent = "Checking...";
  setUpdateStatus("Checking for updates...");
  try {
    const res = await sendRuntimeMessage({ type: "check_update" });
    if (!res.ok) {
      throw new Error(res.error || "Update check failed.");
    }
    renderUpdateState(res.updateInfo);
    if (res.updateInfo?.state === "available" && res.updateInfo.latestVersion) {
      setUpdateStatus(`Update v${res.updateInfo.latestVersion} found.`, "ok");
    } else if (res.updateInfo?.state === "error") {
      setUpdateStatus(res.updateInfo.error || "Update check failed.", "err");
    } else {
      setUpdateStatus("You are on the latest version.", "ok");
    }
  } catch (err) {
    setUpdateStatus(
      `Check failed: ${err instanceof Error ? err.message : String(err)}`,
      "err",
    );
  } finally {
    checkUpdateBtn.textContent = "Check updates";
    setUpdateBusy(false);
  }
});

applyUpdateBtn.addEventListener("click", async () => {
  if (!HAS_EXTENSION_RUNTIME) {
    setUpdateStatus("Open this page inside Chrome to update.", "err");
    return;
  }
  setUpdateBusy(true);
  setUpdateStatus("Starting update...");
  try {
    const res = await sendRuntimeMessage({ type: "apply_update" });
    if (res.updateInfo) {
      renderUpdateState(res.updateInfo);
    }
    if (!res.ok) {
      setUpdateStatus(res.error || "Update failed.", "err");
      return;
    }
    if (res.reloading) {
      setUpdateStatus(
        `Updated to v${res.version}. Reloading extension...`,
        "ok",
      );
      return;
    }
    if (res.fallbackDownload) {
      setUpdateStatus("Opened release ZIP download in a new tab.", "ok");
      return;
    }
    setUpdateStatus("You are already up to date.", "ok");
  } catch (err) {
    setUpdateStatus(
      `Update failed: ${err instanceof Error ? err.message : String(err)}`,
      "err",
    );
  } finally {
    setUpdateBusy(false);
  }
});

autoUpdateToggle.addEventListener("click", async () => {
  const enabled = autoUpdateToggle.getAttribute("aria-checked") !== "true";
  if (!HAS_EXTENSION_RUNTIME) {
    autoUpdateToggle.setAttribute("aria-checked", enabled ? "true" : "false");
    setUpdateStatus("Open this page inside Chrome to save this setting.");
    return;
  }
  setUpdateBusy(true);
  try {
    const res = await sendRuntimeMessage({
      type: "set_auto_update",
      enabled,
    });
    if (!res.ok) {
      throw new Error(res.error || "Could not save auto-update setting.");
    }
    if (res.updateInfo) {
      renderUpdateState(res.updateInfo);
    }
    setUpdateStatus(
      enabled ? "Auto-update when idle enabled." : "Auto-update disabled.",
      "ok",
    );
  } catch (err) {
    autoUpdateToggle.setAttribute("aria-checked", enabled ? "false" : "true");
    setUpdateStatus(
      err instanceof Error ? err.message : String(err),
      "err",
    );
  } finally {
    setUpdateBusy(false);
  }
});

dismissUpdatedBtn.addEventListener("click", async () => {
  if (!HAS_EXTENSION_RUNTIME) {
    return;
  }
  setUpdateBusy(true);
  try {
    const res = await sendRuntimeMessage({
      type: "dismiss_update",
      kind: "updated",
    });
    if (res.ok && res.updateInfo) {
      renderUpdateState(res.updateInfo);
    }
    setUpdateStatus("");
  } catch (err) {
    setUpdateStatus(
      err instanceof Error ? err.message : String(err),
      "err",
    );
  } finally {
    setUpdateBusy(false);
  }
});

copySetupBtn.addEventListener("click", async () => {
  const cmd = Updater.getInstallCommand(navigator.userAgent);
  try {
    await navigator.clipboard.writeText(cmd);
    copySetupBtn.textContent = "Copied setup command";
    setUpdateStatus("Setup command copied to clipboard.", "ok");
    setTimeout(() => {
      copySetupBtn.textContent = "Copy setup command";
    }, 1500);
  } catch {
    setUpdateStatus(`Copy failed. Run manually: ${cmd}`, "err");
  }
});

editNameBtn.addEventListener("click", () => {
  identityNameInput.value = currentIdentity.deviceName || Identity.DEFAULT_DEVICE_NAME;
  identityDisplayRow.hidden = true;
  identityEditRow.hidden = false;
  identityNameInput.focus();
  identityNameInput.select();
});

async function saveIdentityName() {
  const nextName = Identity.sanitizeDeviceName(identityNameInput.value) || Identity.DEFAULT_DEVICE_NAME;
  currentIdentity = { ...currentIdentity, deviceName: nextName };
  pairedTitle.textContent = nextName;
  identityEditRow.hidden = true;
  identityDisplayRow.hidden = false;
  if (!HAS_EXTENSION_RUNTIME) {
    setStatus("Saved the browser name.", "ok");
    return;
  }
  try {
    const res = await sendRuntimeMessage({ type: "set_identity", deviceName: nextName });
    if (res.ok && res.identity) {
      currentIdentity = Identity.normalizeIdentity(res.identity, navigator.userAgent);
      pairedTitle.textContent = currentIdentity.deviceName;
    }
    setStatus("Saved the browser name.", "ok");
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "err");
  }
}

saveNameBtn.addEventListener("click", () => {
  void saveIdentityName();
});

identityNameInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    void saveIdentityName();
  } else if (event.key === "Escape") {
    identityEditRow.hidden = true;
    identityDisplayRow.hidden = false;
  }
});

copyDeviceIdBtn.addEventListener("click", async () => {
  const id = currentIdentity.deviceId;
  if (!id) {
    return;
  }
  try {
    await navigator.clipboard.writeText(id);
    identityDeviceId.textContent = "Copied";
    setTimeout(() => {
      identityDeviceId.textContent = currentIdentity.deviceId;
    }, 1200);
  } catch {
    setStatus(`Device ID: ${id}`, "err");
  }
});

fullAccessToggle.addEventListener("click", async () => {
  const enabled = fullAccessToggle.getAttribute("aria-checked") !== "true";
  fullAccessToggle.setAttribute("aria-checked", enabled ? "true" : "false");
  if (!HAS_EXTENSION_RUNTIME) {
    setStatus("Open this page inside Chrome to save this setting.");
    return;
  }
  try {
    const res = await sendRuntimeMessage({ type: "set_full_access", enabled });
    if (!res.ok) {
      throw new Error(res.error || "Could not save full browser access.");
    }
    setStatus(
      enabled ? "Full browser access enabled." : "Single-tab mode enabled.",
      "ok",
    );
  } catch (err) {
    fullAccessToggle.setAttribute("aria-checked", enabled ? "false" : "true");
    setStatus(err instanceof Error ? err.message : String(err), "err");
  }
});

autoReconnectToggle.addEventListener("click", async () => {
  const enabled = autoReconnectToggle.getAttribute("aria-checked") !== "true";
  autoReconnectToggle.setAttribute("aria-checked", enabled ? "true" : "false");
  if (!HAS_EXTENSION_RUNTIME) {
    setStatus("Open this page inside Chrome to save this setting.");
    return;
  }
  try {
    const res = await sendRuntimeMessage({ type: "set_auto_reconnect", enabled });
    if (!res.ok) {
      throw new Error(res.error || "Could not save auto-reconnect.");
    }
    setStatus(
      enabled ? "Auto-reconnect enabled." : "Auto-reconnect disabled.",
      "ok",
    );
  } catch (err) {
    autoReconnectToggle.setAttribute("aria-checked", enabled ? "false" : "true");
    setStatus(err instanceof Error ? err.message : String(err), "err");
  }
});

void loadSettings();
void loadUpdateStatus();
