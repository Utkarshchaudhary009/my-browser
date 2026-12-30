const Updater = globalThis.MyBrowserUpdater;

const DEFAULT_DISCOVERY_URL =
  "https://tubelens-neon.vercel.app/api/v1/tunnel-url?name=my-browser";
const TUNNEL_HOST_RE =
  /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.trycloudflare\.com(?::\d{1,5})?$/;
const PAIR_CODE_RE = /^\d{6}$/;
const MIN_TOKEN_LENGTH = 16;

const pairedCard = document.getElementById("pairedCard");
const pairedSummary = document.getElementById("pairedSummary");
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
const updateNotes = document.getElementById("updateNotes");
const updatedBanner = document.getElementById("updatedBanner");
const updatedBannerText = document.getElementById("updatedBannerText");
const dismissUpdatedBtn = document.getElementById("dismissUpdatedBtn");
const autoUpdateToggle = document.getElementById("autoUpdateToggle");
const checkUpdateBtn = document.getElementById("checkUpdateBtn");
const applyUpdateBtn = document.getElementById("applyUpdateBtn");
const copySetupBtn = document.getElementById("copySetupBtn");
const updateStatusEl = document.getElementById("updateStatus");

function setStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = kind;
}

function setUpdateStatus(text, kind = "") {
  updateStatusEl.textContent = text;
  updateStatusEl.className = kind;
}

function setUpdateBusy(busy) {
  checkUpdateBtn.disabled = busy;
  applyUpdateBtn.disabled = busy;
  dismissUpdatedBtn.disabled = busy;
  autoUpdateToggle.disabled = busy;
}

function getManifestVersion() {
  try {
    return chrome.runtime.getManifest().version || "0.0.0";
  } catch {
    return "0.0.0";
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
    helperBadge.textContent = "1-click updates enabled";
    helperBadge.className = "badge";
  } else if (info.helperAvailable) {
    helperBadge.textContent = "Unsigned — manual download";
    helperBadge.className = "badge neutral";
  } else {
    helperBadge.textContent = "Manual ZIP mode";
    helperBadge.className = "badge neutral";
  }
  autoUpdateToggle.checked = info.autoUpdate !== false;

  updateNotes.hidden = true;
  updateNotes.textContent = "";
  updatedBanner.hidden = true;
  updatedBannerText.textContent = "";
  applyUpdateBtn.hidden = true;
  updateSummary.className = "update-summary";

  if (info.state === "updating") {
    updateSummary.textContent = info.latestVersion
      ? `Updating to v${info.latestVersion}...`
      : "Installing update...";
    return;
  }

  if (info.state === "available" && info.latestVersion) {
    updateSummary.textContent =
      action === "update"
        ? `Update v${info.latestVersion} is ready to install.`
        : `Update v${info.latestVersion} is available (manual ZIP download).`;
    if (info.notes) {
      updateNotes.textContent = info.notes;
      updateNotes.hidden = false;
    }
    applyUpdateBtn.textContent = action === "update" ? "Update now" : "Download";
    applyUpdateBtn.hidden = false;
    return;
  }

  if (info.state === "error") {
    updateSummary.textContent = info.error || "Could not check for updates.";
    updateSummary.className = "update-summary err";
    return;
  }

  if (info.state === "updated" || info.justUpdatedTo) {
    const targetVersion = info.justUpdatedTo || info.currentVersion;
    updateSummary.textContent = `You're running v${info.currentVersion}.`;
    updatedBannerText.textContent = `Updated to v${targetVersion}`;
    updatedBanner.hidden = false;
    return;
  }

  updateSummary.textContent = `You're up to date (v${info.currentVersion}).`;
}

async function loadUpdateStatus() {
  versionBadge.textContent = `v${getManifestVersion()}`;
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
    updateSummary.textContent =
      err instanceof Error ? err.message : String(err);
    updateSummary.className = "update-summary err";
    helperBadge.textContent = "Manual ZIP mode";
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
    pairedSummary.textContent = "";
    return;
  }
  const room = stored.room || "default";
  const target = stored.directRelayUrl
    ? `direct relay (${stored.directRelayUrl})`
    : "auto-discovery";
  pairedSummary.textContent = ` Room "${room}" via ${target}.`;
  pairedCard.hidden = false;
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
    throw new Error("Discovery URL returned an unexpected host (rejected).");
  }
  return { origin: normalized, direct: false };
}

async function loadSettings() {
  const stored = await chrome.storage.local.get([
    "discoveryUrl",
    "directRelayUrl",
    "token",
    "room",
  ]);
  const discoveryUrl = stored.discoveryUrl || DEFAULT_DISCOVERY_URL;
  discoveryInput.value = discoveryUrl;
  pairTargetInput.value = stored.directRelayUrl || discoveryUrl;
  tokenInput.value = stored.token || "";
  renderPairedState(stored);
}

pairBtn.addEventListener("click", async () => {
  const digits = pairCodeInput.value.replace(/[\s-]/g, "");
  if (!PAIR_CODE_RE.test(digits)) {
    setStatus("Enter the 6-digit pairing code (e.g. 482-910).", "err");
    return;
  }

  const target = pairTargetInput.value.trim() || DEFAULT_DISCOVERY_URL;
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
          "Too many tries — generate a fresh pairing code and wait a minute.",
          "err",
        );
      } else if (res.status === 401) {
        setStatus("Code is wrong or expired. Ask your runner for a new one.", "err");
      } else {
        setStatus(`Pairing failed (HTTP ${res.status}).`, "err");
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
    tokenInput.value = data.token;
    renderPairedState(nextState);
    setStatus(
      `Paired to room "${room}". Click the My Browser icon on any tab to share it.`,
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
});

unpairBtn.addEventListener("click", async () => {
  await chrome.storage.local.remove(["token", "room", "directRelayUrl"]);
  tokenInput.value = "";
  pairTargetInput.value = discoveryInput.value.trim() || DEFAULT_DISCOVERY_URL;
  renderPairedState({});
  setStatus("Unpaired locally.", "ok");
});

saveBtn.addEventListener("click", async () => {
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
    setStatus(`OK — live relay host: ${resolved.origin}`, "ok");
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
  setUpdateBusy(true);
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
      setUpdateStatus("You're on the latest version.", "ok");
    }
  } catch (err) {
    setUpdateStatus(
      `Check failed: ${err instanceof Error ? err.message : String(err)}`,
      "err",
    );
  } finally {
    setUpdateBusy(false);
  }
});

applyUpdateBtn.addEventListener("click", async () => {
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
    setUpdateStatus("You're already up to date.", "ok");
  } catch (err) {
    setUpdateStatus(
      `Update failed: ${err instanceof Error ? err.message : String(err)}`,
      "err",
    );
  } finally {
    setUpdateBusy(false);
  }
});

autoUpdateToggle.addEventListener("change", async () => {
  const enabled = autoUpdateToggle.checked;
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
    autoUpdateToggle.checked = !enabled;
    setUpdateStatus(
      err instanceof Error ? err.message : String(err),
      "err",
    );
  } finally {
    setUpdateBusy(false);
  }
});

dismissUpdatedBtn.addEventListener("click", async () => {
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
    setUpdateStatus("Setup command copied to clipboard.", "ok");
  } catch {
    setUpdateStatus(`Copy failed. Run manually: ${cmd}`, "err");
  }
});

void loadSettings();
void loadUpdateStatus();
