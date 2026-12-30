const Updater = globalThis.MyBrowserUpdater;
const HAS_EXTENSION_RUNTIME =
  typeof chrome !== "undefined" &&
  Boolean(chrome?.runtime?.sendMessage) &&
  Boolean(chrome?.runtime?.getManifest);

const popupShell = document.getElementById("popupShell");
const brandLabel = document.getElementById("brandLabel");
const settingsBtn = document.getElementById("settingsBtn");
const settingsDot = document.getElementById("settingsDot");
const mascotSvg = document.getElementById("mascotSvg");
const mascotZzz = document.getElementById("mascotZzz");
const mascotSpinner = document.getElementById("mascotSpinner");
const faceSleep = document.getElementById("faceSleep");
const faceWink = document.getElementById("faceWink");
const faceSearch = document.getElementById("faceSearch");
const faceError = document.getElementById("faceError");
const stateBadgeWrap = document.getElementById("stateBadgeWrap");
const stateBadge = document.getElementById("stateBadge");
const popupTitle = document.getElementById("popupTitle");
const popupSubtitle = document.getElementById("popupSubtitle");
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
const detailsToggle = document.getElementById("detailsToggle");
const detailsSummary = document.getElementById("detailsSummary");
const detailsPanel = document.getElementById("detailsPanel");
const detailsVersion = document.getElementById("detailsVersion");
const detailsCheckBtn = document.getElementById("detailsCheckBtn");
const relayRow = document.getElementById("relayRow");
const detailsRelayMode = document.getElementById("detailsRelayMode");
const roomRow = document.getElementById("roomRow");
const detailsRoom = document.getElementById("detailsRoom");
const pairingHelp = document.getElementById("pairingHelp");

let currentState = {
  state: "unpaired",
  paired: false,
  room: "default",
  directRelayUrl: "",
  tabTitle: "",
  tabUrl: "",
  lastError: "",
  dismissedUpdateVersion: "",
  updateInfo: Updater.normalizeUpdateState(
    { state: "idle", helperAvailable: false, signed: false, autoUpdate: true },
    "0.3.0",
  ),
};
let busy = false;
let updateActionMode = "";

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

function setFace(mode) {
  faceSleep.hidden = mode !== "sleep";
  faceWink.hidden = mode !== "wink";
  faceSearch.hidden = mode !== "search";
  faceError.hidden = mode !== "error";
  mascotZzz.hidden = mode !== "sleep";
  mascotSpinner.hidden = mode !== "search";
  mascotSvg.className =
    mode === "wink"
      ? "mascot-svg wink"
      : mode === "error"
        ? "mascot-svg err"
        : "mascot-svg";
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
  currentState = {
    ...currentState,
    ...next,
    updateInfo: info,
  };

  const viewState = currentState.state || "idle";
  popupShell.className = `popup-shell state-${viewState}`;
  brandLabel.textContent = "My Browser";
  popupSubtitle.className = "popup-subtitle";
  stateBadgeWrap.hidden = true;
  primaryBtn.disabled = busy;
  detailsCheckBtn.disabled = busy;
  updateActionBtn.disabled = busy;
  setupCommandBtn.disabled = busy;

  const isUpdated = info.state === "updated" || Boolean(info.justUpdatedTo);
  if (viewState === "unpaired") {
    setFace(isUpdated ? "wink" : "sleep");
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
  } else if (viewState === "sharing") {
    setFace("wink");
    stateBadgeWrap.hidden = false;
    stateBadge.className = "badge mint";
    stateBadge.textContent = "Live";
    popupTitle.textContent = "Sharing this tab";
    const displayUrl = currentState.tabUrl || currentState.tabTitle || "Connected tab";
    popupSubtitle.textContent = displayUrl.replace(/^https?:\/\//, "");
    popupSubtitle.className = "popup-subtitle url";
    primaryBtn.className = "btn stop lg";
    primaryBtn.textContent = "Stop sharing";
  } else if (viewState === "error") {
    setFace("error");
    stateBadgeWrap.hidden = false;
    stateBadge.className = "badge rose";
    stateBadge.textContent = "Action needed";
    popupTitle.textContent = "Could not connect";
    popupSubtitle.textContent =
      currentState.lastError || "Check your pairing settings and try again.";
    primaryBtn.className = "btn dark lg";
    primaryBtn.textContent = "Try again";
  } else {
    setFace(isUpdated ? "wink" : "sleep");
    popupTitle.textContent = "Ready to share";
    popupSubtitle.textContent = "Shares only the tab you choose.";
    primaryBtn.className = "btn primary lg";
    primaryBtn.textContent = "Share this tab";
  }

  renderUpdateBanner(info, viewState);

  detailsVersion.textContent = info.currentVersion;
  if (viewState === "sharing") {
    detailsSummary.textContent = `Room ${currentState.room || "default"}`;
  } else if (currentState.paired) {
    detailsSummary.textContent =
      info.state === "available" && info.latestVersion
        ? `Version ${info.currentVersion}, update available`
        : `Version ${info.currentVersion}, up to date`;
  } else {
    detailsSummary.textContent = "How pairing works";
  }

  relayRow.hidden = !currentState.paired;
  roomRow.hidden = !currentState.paired;
  pairingHelp.hidden = currentState.paired;
  if (currentState.paired) {
    detailsRelayMode.textContent = currentState.directRelayUrl
      ? "Direct relay"
      : "Auto-discovery";
    detailsRoom.textContent = currentState.room || "default";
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

settingsBtn.addEventListener("click", openSettings);

detailsToggle.addEventListener("click", () => {
  const nextExpanded = detailsToggle.getAttribute("aria-expanded") !== "true";
  detailsToggle.setAttribute("aria-expanded", nextExpanded ? "true" : "false");
  detailsPanel.hidden = !nextExpanded;
});

detailsCheckBtn.addEventListener("click", () => {
  void runUpdateCheck();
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
  if (!HAS_EXTENSION_RUNTIME) {
    if (currentState.state === "unpaired") {
      openSettings();
      return;
    }
    setStatus("Load the extension in Chrome to share tabs.", "err");
    return;
  }

  if (currentState.state === "unpaired") {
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
