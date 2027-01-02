const Updater = globalThis.MyBrowserUpdater;
const Identity = globalThis.MyBrowserIdentity;
const Reconnect = globalThis.MyBrowserReconnect;
const HAS_EXTENSION_RUNTIME =
  typeof chrome !== "undefined" &&
  Boolean(chrome?.runtime?.sendMessage) &&
  Boolean(chrome?.runtime?.getManifest);

const popupShell = document.getElementById("popupShell");
const brandBtn = document.getElementById("brandBtn");
const brandLabel = document.getElementById("brandLabel");
const brandPencil = document.getElementById("brandPencil");
const brandInput = document.getElementById("brandInput");
const settingsBtn = document.getElementById("settingsBtn");
const settingsDot = document.getElementById("settingsDot");
const mascotSvg = document.getElementById("mascotSvg");
const mascotZzz = document.getElementById("mascotZzz");
const mascotSparkleLeft = document.getElementById("mascotSparkleLeft");
const mascotSparkleRight = document.getElementById("mascotSparkleRight");
const mascotSpinner = document.getElementById("mascotSpinner");
const faceSleep = document.getElementById("faceSleep");
const faceWink = document.getElementById("faceWink");
const faceSearch = document.getElementById("faceSearch");
const faceError = document.getElementById("faceError");
const stateBadgeWrap = document.getElementById("stateBadgeWrap");
const stateBadge = document.getElementById("stateBadge");
const popupTitle = document.getElementById("popupTitle");
const popupSubtitle = document.getElementById("popupSubtitle");
const retryBox = document.getElementById("retryBox");
const retryFill = document.getElementById("retryFill");
const retryCountdown = document.getElementById("retryCountdown");
const retryStopBtn = document.getElementById("retryStopBtn");
const updateSlot = document.getElementById("updateSlot");
const updateBanner = document.getElementById("updateBanner");
const updateSpinner = document.getElementById("updateSpinner");
const updateBannerTitle = document.getElementById("updateBannerTitle");
const updateBannerSub = document.getElementById("updateBannerSub");
const setupCommandBtn = document.getElementById("setupCommandBtn");
const updateActionBtn = document.getElementById("updateActionBtn");
const primaryBtn = document.getElementById("primaryBtn");
const popupStatus = document.getElementById("popupStatus");
const standaloneNote = document.getElementById("standaloneNote");
const pairedControls = document.getElementById("pairedControls");
const fullAccessToggle = document.getElementById("fullAccessToggle");
const fullAccessDesc = document.getElementById("fullAccessDesc");
const autoReconnectToggle = document.getElementById("autoReconnectToggle");
const autoReconnectDesc = document.getElementById("autoReconnectDesc");
const detailsToggle = document.getElementById("detailsToggle");
const detailsSummary = document.getElementById("detailsSummary");
const detailsPanel = document.getElementById("detailsPanel");
const detailsVersion = document.getElementById("detailsVersion");
const detailsCheckBtn = document.getElementById("detailsCheckBtn");
const deviceIdRow = document.getElementById("deviceIdRow");
const copyDeviceIdBtn = document.getElementById("copyDeviceIdBtn");
const detailsDeviceId = document.getElementById("detailsDeviceId");
const relayRow = document.getElementById("relayRow");
const detailsRelayMode = document.getElementById("detailsRelayMode");
const roomRow = document.getElementById("roomRow");
const detailsRoom = document.getElementById("detailsRoom");
const actionsRow = document.getElementById("actionsRow");
const detailsActions = document.getElementById("detailsActions");
const pairingHelp = document.getElementById("pairingHelp");

let currentState = {
  state: "unpaired",
  paired: false,
  room: "default",
  directRelayUrl: "",
  tabTitle: "",
  tabUrl: "",
  tabCount: 0,
  fullAccess: true,
  autoReconnect: true,
  wantsConnected: false,
  nextRetryAt: 0,
  reconnectAttempt: 0,
  latencyMs: null,
  actionCount: 0,
  identity: Identity.normalizeIdentity({}, navigator.userAgent),
  lastError: "",
  dismissedUpdateVersion: "",
  updateInfo: Updater.normalizeUpdateState(
    { state: "idle", helperAvailable: false, signed: false, autoUpdate: true },
    "0.4.1",
  ),
};
let busy = false;
let updateActionMode = "";
let retryTickTimer = null;

function getManifestVersion() {
  if (!HAS_EXTENSION_RUNTIME) {
    return "0.4.1";
  }
  try {
    return chrome.runtime.getManifest().version || "0.4.1";
  } catch {
    return "0.4.1";
  }
}

function setStatus(text, kind = "") {
  popupStatus.textContent = text;
  popupStatus.className = kind ? `status-line popup-status ${kind}` : "status-line popup-status";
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

function setSvgVisible(el, visible) {
  el.style.display = visible ? "" : "none";
  if (visible) {
    el.removeAttribute("hidden");
  } else {
    el.setAttribute("hidden", "");
  }
}

function setFace(mode, isUpdated = false) {
  setSvgVisible(faceSleep, mode === "sleep");
  setSvgVisible(faceWink, mode === "wink");
  setSvgVisible(faceSearch, mode === "search");
  setSvgVisible(faceError, mode === "error");
  mascotZzz.hidden = mode !== "sleep";
  mascotSpinner.hidden = mode !== "search";
  mascotSparkleLeft.hidden = mode !== "wink";
  mascotSparkleRight.hidden = mode !== "wink";
  if (mode === "wink") {
    mascotSparkleRight.textContent = isUpdated ? "↑" : "♥";
  }
  mascotSvg.setAttribute(
    "class",
    mode === "wink"
      ? "mascot-svg wink"
      : mode === "error"
        ? "mascot-svg err"
        : "mascot-svg",
  );
}

function stopRetryCountdown() {
  if (retryTickTimer !== null) {
    clearInterval(retryTickTimer);
    retryTickTimer = null;
  }
}

function updateRetryProgress() {
  if (currentState.state !== "retrying" || !currentState.nextRetryAt) {
    stopRetryCountdown();
    retryBox.hidden = true;
    return;
  }
  retryBox.hidden = false;
  const totalMs = Reconnect.getReconnectDelayMs(Math.max(0, (currentState.reconnectAttempt || 1) - 1));
  const remainingSec = Reconnect.formatSecondsRemaining(currentState.nextRetryAt);
  const remainingMs = Math.max(0, currentState.nextRetryAt - Date.now());
  const pct = Math.max(6, Math.min(100, Math.round(((totalMs - remainingMs) / totalMs) * 100)));
  retryFill.style.width = `${pct}%`;
  retryCountdown.textContent = `Next try in ${remainingSec} ${remainingSec === 1 ? "second" : "seconds"}`;
  popupSubtitle.textContent = `Retries automatically. You can close your laptop.`;
}

function startRetryCountdown() {
  stopRetryCountdown();
  updateRetryProgress();
  if (currentState.state === "retrying" && currentState.nextRetryAt) {
    retryTickTimer = setInterval(updateRetryProgress, 500);
  }
}

function renderUpdateBanner(info, viewState) {
  const action = Updater.resolveUpdateAction({
    helperAvailable: info.helperAvailable,
    signed: info.signed,
  });
  const hasAvailable = info.state === "available" && Boolean(info.latestVersion);
  const showDot =
    hasAvailable && info.latestVersion !== currentState.dismissedUpdateVersion;
  settingsDot.hidden = !showDot;

  updateSlot.hidden = true;
  updateSpinner.hidden = true;
  setupCommandBtn.hidden = true;
  updateActionBtn.hidden = true;
  updateBannerSub.textContent = "";
  updateActionMode = "";

  if (info.state === "updating") {
    updateSlot.hidden = false;
    updateBanner.className = "update-banner";
    updateSpinner.hidden = false;
    updateBannerTitle.textContent = "Verifying and reloading...";
    updateBannerSub.textContent = info.latestVersion
      ? `Version ${info.latestVersion}`
      : "";
    return;
  }

  if (hasAvailable) {
    updateSlot.hidden = false;
    if (action === "update") {
      updateBanner.className = "update-banner";
      updateBannerTitle.textContent = `Version ${info.latestVersion} available`;
      updateBannerSub.textContent =
        viewState === "sharing"
          ? "Updates when you disconnect."
          : info.notes || "Keeps your settings and pairing.";
      updateActionBtn.className = "btn primary sm";
      updateActionBtn.textContent = "Update now";
      updateActionBtn.hidden = false;
      updateActionMode = "apply";
      return;
    }

    if (info.helperAvailable) {
      updateBanner.className = "update-banner amber";
      updateBannerTitle.textContent = `Version ${info.latestVersion} available`;
      updateBannerSub.textContent = "Not signed. Download the ZIP.";
      updateActionBtn.className = "btn light sm";
      updateActionBtn.textContent = "Download";
      updateActionBtn.hidden = false;
      updateActionMode = "apply";
      return;
    }

    updateBanner.className = "update-banner neutral";
    updateBannerTitle.textContent = `Version ${info.latestVersion} on GitHub`;
    updateBannerSub.textContent = "Manual ZIP install";
    setupCommandBtn.textContent = "Enable one-click updates";
    setupCommandBtn.hidden = false;
    updateActionBtn.className = "btn dark sm";
    updateActionBtn.textContent = "Download";
    updateActionBtn.hidden = false;
    updateActionMode = "apply";
    return;
  }

  if (info.state === "error") {
    updateSlot.hidden = false;
    updateBanner.className = "update-banner rose";
    updateBannerTitle.textContent = "Update check failed";
    updateBannerSub.textContent = info.error || "Could not reach GitHub Releases.";
    updateActionBtn.className = "btn light sm";
    updateActionBtn.textContent = "Try again";
    updateActionBtn.hidden = false;
    updateActionMode = "check";
    return;
  }

  if (info.state === "updated" || info.justUpdatedTo) {
    const version = info.justUpdatedTo || info.currentVersion;
    updateSlot.hidden = false;
    updateBanner.className = "update-banner mint";
    updateBannerTitle.textContent = `Updated to version ${version}`;
    updateBannerSub.textContent = "Kept your settings and pairing.";
    updateActionBtn.className = "btn light sm";
    updateActionBtn.textContent = "Dismiss";
    updateActionBtn.hidden = false;
    updateActionMode = "dismiss";
  }
}

function renderPopup(next) {
  const version = getManifestVersion();
  const info = Updater.normalizeUpdateState(next.updateInfo || {}, version);
  const nextIdentity = Identity.normalizeIdentity(
    next.identity || currentState.identity,
    navigator.userAgent,
  );
  currentState = {
    ...currentState,
    ...next,
    identity: nextIdentity,
    updateInfo: info,
  };

  const viewState = currentState.state || "idle";
  const isFullAccess = currentState.fullAccess !== false;
  const isAutoReconnect = currentState.autoReconnect !== false;
  const isPaired = Boolean(currentState.paired);
  const isUpdated = info.state === "updated" || Boolean(info.justUpdatedTo);
  const isRevoked =
    viewState === "error" && /revoked|auth rejected/i.test(currentState.lastError || "");

  popupShell.className = `popup-shell state-${viewState}`;
  brandLabel.textContent = isPaired
    ? nextIdentity.deviceName || Identity.DEFAULT_DEVICE_NAME
    : "My Browser";
  brandBtn.disabled = !isPaired;
  if (!isPaired && !brandInput.hidden) {
    brandInput.hidden = true;
    brandBtn.hidden = false;
  }
  setSvgVisible(brandPencil, isPaired);
  brandBtn.title = isPaired ? "Rename this browser" : "My Browser";

  popupSubtitle.className = "popup-subtitle";
  stateBadgeWrap.hidden = true;
  primaryBtn.disabled = busy;
  detailsCheckBtn.disabled = busy;
  updateActionBtn.disabled = busy;
  setupCommandBtn.disabled = busy;
  fullAccessToggle.disabled = busy;
  autoReconnectToggle.disabled = busy;
  retryStopBtn.disabled = busy;

  if (viewState === "unpaired") {
    setFace(isUpdated ? "wink" : "sleep", isUpdated);
    popupTitle.textContent = "Pair this browser";
    popupSubtitle.textContent = "Enter a 6-digit code once to connect to your runner.";
    primaryBtn.className = "btn primary lg";
    primaryBtn.textContent = "Set up pairing";
  } else if (viewState === "connecting") {
    setFace("search");
    popupTitle.textContent = "Connecting...";
    popupSubtitle.textContent = "Finding your runner with auto-discovery.";
    primaryBtn.className = "btn outline lg";
    primaryBtn.textContent = "Cancel";
  } else if (viewState === "retrying") {
    setFace("search");
    stateBadgeWrap.hidden = false;
    stateBadge.className = "badge amber";
    stateBadge.textContent = "Retrying";
    popupTitle.textContent = "Waiting for runner";
    popupSubtitle.textContent = "Retries automatically. You can close your laptop.";
    primaryBtn.className = "btn primary lg";
    primaryBtn.textContent = "Try now";
  } else if (viewState === "sharing") {
    setFace("wink", false);
    stateBadgeWrap.hidden = false;
    stateBadge.className = "badge mint";
    stateBadge.textContent = "Live";
    if (isFullAccess) {
      const count = Number(currentState.tabCount || 0);
      popupTitle.textContent = "Browser connected";
      popupSubtitle.textContent =
        count === 1
          ? "1 tab, popups, and iframes attached."
          : `${count} tabs, popups, and iframes attached.`;
      primaryBtn.className = "btn stop lg";
      primaryBtn.textContent = "Disconnect";
    } else {
      popupTitle.textContent = "Sharing this tab";
      const displayUrl = currentState.tabUrl || currentState.tabTitle || "Connected tab";
      popupSubtitle.textContent = displayUrl.replace(/^https?:\/\//, "");
      popupSubtitle.className = "popup-subtitle url";
      primaryBtn.className = "btn stop lg";
      primaryBtn.textContent = "Stop sharing";
    }
  } else if (viewState === "error") {
    setFace("error");
    stateBadgeWrap.hidden = false;
    stateBadge.className = "badge rose";
    stateBadge.textContent = "Action needed";
    if (isRevoked) {
      popupTitle.textContent = "Pairing revoked";
      popupSubtitle.textContent = "This device token was revoked. Pair again to reconnect.";
      primaryBtn.className = "btn dark lg";
      primaryBtn.textContent = "Pair again";
    } else {
      popupTitle.textContent = "Could not connect";
      popupSubtitle.textContent =
        currentState.lastError || "Check your pairing settings and try again.";
      primaryBtn.className = "btn dark lg";
      primaryBtn.textContent = "Try again";
    }
  } else {
    setFace(isUpdated ? "wink" : "sleep", isUpdated);
    if (isFullAccess) {
      popupTitle.textContent = "Ready to connect";
      popupSubtitle.textContent = "Shares all tabs, popups, and iframes with your runner.";
      primaryBtn.className = "btn primary lg";
      primaryBtn.textContent = "Connect browser";
    } else {
      popupTitle.textContent = "Ready to share";
      popupSubtitle.textContent = "Shares only the tab you choose.";
      primaryBtn.className = "btn primary lg";
      primaryBtn.textContent = "Share this tab";
    }
  }

  startRetryCountdown();
  renderUpdateBanner(info, viewState);

  pairedControls.hidden = !isPaired;
  detailsToggle.className = isPaired ? "details-toggle popup-footer-divider" : "details-toggle";
  fullAccessToggle.setAttribute("aria-checked", isFullAccess ? "true" : "false");
  fullAccessDesc.textContent = isFullAccess
    ? "All tabs, popups, and iframes"
    : "Only the tab you choose";
  autoReconnectToggle.setAttribute("aria-checked", isAutoReconnect ? "true" : "false");
  autoReconnectDesc.textContent = isAutoReconnect
    ? "Retries when the runner disconnects"
    : "Reconnect manually";

  detailsVersion.textContent = info.currentVersion;
  const room = currentState.room || "default";
  if (viewState === "sharing") {
    detailsSummary.textContent =
      typeof currentState.latencyMs === "number"
        ? `${currentState.latencyMs} milliseconds, ${room} room`
        : `Room ${room}`;
  } else if (isPaired) {
    detailsSummary.textContent =
      info.state === "available" && info.latestVersion
        ? `Version ${info.currentVersion}, update available`
        : info.state === "error"
          ? `Version ${info.currentVersion}, update check failed`
          : `Version ${info.currentVersion}, up to date`;
  } else {
    detailsSummary.textContent = "How pairing works";
  }

  deviceIdRow.hidden = !isPaired;
  relayRow.hidden = !isPaired;
  roomRow.hidden = !isPaired;
  actionsRow.hidden = viewState !== "sharing";
  pairingHelp.hidden = isPaired;
  if (isPaired) {
    detailsDeviceId.textContent = nextIdentity.deviceId;
    detailsRelayMode.textContent = currentState.directRelayUrl
      ? "Direct relay"
      : "Auto-discovery";
    detailsRoom.textContent = room;
    detailsActions.textContent = String(currentState.actionCount || 0);
  }
}

async function loadPopupStatus() {
  if (!HAS_EXTENSION_RUNTIME) {
    standaloneNote.hidden = false;
    renderPopup({
      state: "idle",
      paired: false,
      updateInfo: {
        state: "idle",
        helperAvailable: false,
        signed: false,
        autoUpdate: true,
      },
    });
    return;
  }

  try {
    const res = await sendRuntimeMessage({ type: "get_popup_status" });
    if (!res.ok) {
      throw new Error(res.error || "Could not load status.");
    }
    renderPopup(res);
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "err");
  }
}

function openSettings() {
  if (HAS_EXTENSION_RUNTIME && chrome.runtime.openOptionsPage) {
    void chrome.runtime.openOptionsPage();
    return;
  }
  window.location.href = "options.html";
}

function beginInlineRename() {
  if (!currentState.paired) {
    return;
  }
  brandBtn.hidden = true;
  brandInput.hidden = false;
  brandInput.value = currentState.identity?.deviceName || Identity.DEFAULT_DEVICE_NAME;
  brandInput.focus();
  brandInput.select();
}

async function commitInlineRename(save) {
  if (brandInput.hidden) {
    return;
  }
  const nextName = Identity.sanitizeDeviceName(brandInput.value) || Identity.DEFAULT_DEVICE_NAME;
  brandInput.hidden = true;
  brandBtn.hidden = false;
  if (!currentState.paired || !save || nextName === currentState.identity?.deviceName) {
    return;
  }
  if (!HAS_EXTENSION_RUNTIME) {
    renderPopup({
      ...currentState,
      identity: { ...currentState.identity, deviceName: nextName },
    });
    return;
  }
  try {
    const res = await sendRuntimeMessage({
      type: "set_identity",
      deviceName: nextName,
    });
    if (res.ok && res.popupStatus) {
      renderPopup(res.popupStatus);
      setStatus("Saved browser name.", "ok");
    }
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "err");
  }
}

async function runUpdateCheck() {
  if (!HAS_EXTENSION_RUNTIME) {
    setStatus("Open this popup inside Chrome to check updates.", "err");
    return;
  }
  busy = true;
  detailsCheckBtn.textContent = "Checking...";
  renderPopup(currentState);
  try {
    const res = await sendRuntimeMessage({ type: "check_update" });
    if (!res.ok) {
      throw new Error(res.error || "Could not check for updates.");
    }
    renderPopup({ ...currentState, updateInfo: res.updateInfo });
    setStatus("");
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "err");
  } finally {
    busy = false;
    detailsCheckBtn.textContent = "Check";
    renderPopup(currentState);
  }
}

async function runApplyUpdate() {
  if (!HAS_EXTENSION_RUNTIME) {
    setStatus("Open this popup inside Chrome to update.", "err");
    return;
  }
  busy = true;
  renderPopup(currentState);
  try {
    const res = await sendRuntimeMessage({ type: "apply_update" });
    if (res.updateInfo) {
      renderPopup({ ...currentState, updateInfo: res.updateInfo });
    }
    if (!res.ok) {
      setStatus(res.error || "Update failed.", "err");
      return;
    }
    if (res.reloading) {
      setStatus(`Updated to version ${res.version}. Reloading...`, "ok");
      return;
    }
    if (res.fallbackDownload) {
      setStatus("Opened release ZIP download in a new tab.", "ok");
      return;
    }
    setStatus("");
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "err");
  } finally {
    busy = false;
    renderPopup(currentState);
  }
}

async function runDismissUpdated() {
  if (!HAS_EXTENSION_RUNTIME) {
    return;
  }
  busy = true;
  renderPopup(currentState);
  try {
    const res = await sendRuntimeMessage({
      type: "dismiss_update",
      kind: "updated",
    });
    if (res.ok && res.updateInfo) {
      renderPopup({ ...currentState, updateInfo: res.updateInfo });
    }
    setStatus("");
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "err");
  } finally {
    busy = false;
    renderPopup(currentState);
  }
}

brandBtn.addEventListener("click", beginInlineRename);
brandInput.addEventListener("blur", () => void commitInlineRename(true));
brandInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    void commitInlineRename(true);
  } else if (event.key === "Escape") {
    void commitInlineRename(false);
  }
});

settingsBtn.addEventListener("click", openSettings);

detailsToggle.addEventListener("click", () => {
  const nextExpanded = detailsToggle.getAttribute("aria-expanded") !== "true";
  detailsToggle.setAttribute("aria-expanded", nextExpanded ? "true" : "false");
  detailsPanel.hidden = !nextExpanded;
});

detailsCheckBtn.addEventListener("click", () => {
  void runUpdateCheck();
});

copyDeviceIdBtn.addEventListener("click", async () => {
  const id = currentState.identity?.deviceId || "";
  if (!id) {
    return;
  }
  try {
    await navigator.clipboard.writeText(id);
    detailsDeviceId.textContent = "Copied";
    setTimeout(() => {
      detailsDeviceId.textContent = currentState.identity?.deviceId || id;
    }, 1200);
  } catch {
    setStatus(`Device ID: ${id}`, "err");
  }
});

fullAccessToggle.addEventListener("click", async () => {
  const next = fullAccessToggle.getAttribute("aria-checked") !== "true";
  if (!HAS_EXTENSION_RUNTIME) {
    renderPopup({ ...currentState, fullAccess: next });
    return;
  }
  busy = true;
  renderPopup(currentState);
  try {
    const res = await sendRuntimeMessage({ type: "set_full_access", enabled: next });
    if (res.ok && res.popupStatus) {
      renderPopup(res.popupStatus);
    }
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "err");
  } finally {
    busy = false;
    renderPopup(currentState);
  }
});

autoReconnectToggle.addEventListener("click", async () => {
  const next = autoReconnectToggle.getAttribute("aria-checked") !== "true";
  if (!HAS_EXTENSION_RUNTIME) {
    renderPopup({ ...currentState, autoReconnect: next });
    return;
  }
  busy = true;
  renderPopup(currentState);
  try {
    const res = await sendRuntimeMessage({ type: "set_auto_reconnect", enabled: next });
    if (res.ok && res.popupStatus) {
      renderPopup(res.popupStatus);
    }
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "err");
  } finally {
    busy = false;
    renderPopup(currentState);
  }
});

retryStopBtn.addEventListener("click", async () => {
  if (!HAS_EXTENSION_RUNTIME) {
    return;
  }
  busy = true;
  renderPopup(currentState);
  try {
    const res = await sendRuntimeMessage({ type: "stop_sharing" });
    if (res.ok && res.popupStatus) {
      renderPopup(res.popupStatus);
    }
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "err");
  } finally {
    busy = false;
    renderPopup(currentState);
  }
});

updateActionBtn.addEventListener("click", () => {
  if (updateActionMode === "apply") {
    void runApplyUpdate();
  } else if (updateActionMode === "check") {
    void runUpdateCheck();
  } else if (updateActionMode === "dismiss") {
    void runDismissUpdated();
  }
});

setupCommandBtn.addEventListener("click", async () => {
  const cmd = Updater.getInstallCommand(navigator.userAgent);
  try {
    await navigator.clipboard.writeText(cmd);
    setupCommandBtn.textContent = "Setup command copied";
    setStatus("Setup command copied.", "ok");
  } catch {
    setStatus(`Run manually: ${cmd}`, "err");
  }
});

primaryBtn.addEventListener("click", async () => {
  const isRevoked =
    currentState.state === "error" && /revoked|auth rejected/i.test(currentState.lastError || "");
  if (!HAS_EXTENSION_RUNTIME) {
    if (currentState.state === "unpaired" || isRevoked) {
      openSettings();
      return;
    }
    setStatus("Load the extension in Chrome to share tabs.", "err");
    return;
  }

  if (currentState.state === "unpaired" || isRevoked) {
    openSettings();
    return;
  }

  busy = true;
  setStatus("");
  renderPopup(currentState);
  try {
    const type =
      currentState.state === "sharing" || currentState.state === "connecting"
        ? "stop_sharing"
        : currentState.state === "retrying"
          ? "retry_now"
          : "start_sharing";
    const res = await sendRuntimeMessage({ type });
    if (res.ok && res.popupStatus) {
      renderPopup(res.popupStatus);
    } else if (!res.ok) {
      setStatus(res.error || "Action failed.", "err");
    }
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "err");
  } finally {
    busy = false;
    renderPopup(currentState);
  }
});

if (HAS_EXTENSION_RUNTIME && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === "state_updated") {
      void loadPopupStatus();
    }
  });
}

void loadPopupStatus();
