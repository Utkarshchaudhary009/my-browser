(function initMyBrowserUpdater(root) {
  const EXTENSION_ID = "hhfphjmljopljljpiinpehjjleiciafh";
  const NATIVE_HOST_NAME = "com.mybrowser.updater";
  const UPDATE_CHECK_INTERVAL_MINUTES = 360;
  const LATEST_RELEASE_ZIP_URL =
    "https://github.com/Utkarshchaudhary009/my-browser/releases/latest/download/my-browser-extension.zip";
  const LATEST_RELEASE_API_URL =
    "https://api.github.com/repos/Utkarshchaudhary009/my-browser/releases/latest";
  const INSTALL_CMD_UNIX =
    "curl -fsSL https://raw.githubusercontent.com/Utkarshchaudhary009/my-browser/main/scripts/install-extension.sh | bash";
  const INSTALL_CMD_WIN =
    "irm https://raw.githubusercontent.com/Utkarshchaudhary009/my-browser/main/scripts/install-extension.ps1 | iex";
  const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

  function parseSemver(raw) {
    if (typeof raw !== "string") {
      return null;
    }
    const match = raw.trim().match(SEMVER_RE);
    if (!match) {
      return null;
    }
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  }

  function compareVersions(a, b) {
    const pa = parseSemver(a);
    const pb = parseSemver(b);
    if (!pa || !pb) {
      return 0;
    }
    for (let i = 0; i < 3; i += 1) {
      if (pa[i] !== pb[i]) {
        return pa[i] > pb[i] ? 1 : -1;
      }
    }
    return 0;
  }

  function isNewerVersion(current, latest) {
    if (!parseSemver(current) || !parseSemver(latest)) {
      return false;
    }
    return compareVersions(latest, current) > 0;
  }

  function sanitizeNotes(raw, maxLen = 140) {
    if (typeof raw !== "string") {
      return "";
    }
    const firstLine = raw
      .split(/\r?\n/)
      .map((line) => line.replace(/^[#*\-\s]+/, "").trim())
      .find(Boolean);
    return (firstLine || "").slice(0, maxLen);
  }

  function isHelperMissingError(err) {
    const msg = String(err?.message || err || "").toLowerCase();
    return (
      msg.includes("specified native messaging host not found") ||
      msg.includes("access to the specified native messaging host is forbidden") ||
      msg.includes("host not found")
    );
  }

  function isSafeReleaseUrl(raw) {
    if (typeof raw !== "string" || raw !== raw.trim()) {
      return false;
    }
    if (raw.includes("\\") || raw.includes("..")) {
      return false;
    }
    if (raw === LATEST_RELEASE_ZIP_URL) {
      return true;
    }
    try {
      const parsed = new URL(raw);
      if (
        parsed.protocol !== "https:" ||
        parsed.hostname !== "github.com" ||
        parsed.port !== "" ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.search !== "" ||
        parsed.hash !== ""
      ) {
        return false;
      }
      const prefix = "/Utkarshchaudhary009/my-browser/releases/download/";
      if (!parsed.pathname.startsWith(prefix)) {
        return false;
      }
      const rest = parsed.pathname.slice(prefix.length);
      const parts = rest.split("/");
      if (parts.length !== 2) {
        return false;
      }
      return parts.every(
        (part) =>
          part.length > 0 &&
          part !== "." &&
          part !== ".." &&
          /^[A-Za-z0-9._+-]+$/.test(part),
      ) && parts[1].endsWith(".zip");
    } catch {
      return false;
    }
  }

  function resolveUpdateAction(params = {}) {
    if (params.helperAvailable === true && params.signed !== false) {
      return "update";
    }
    return "download";
  }

  function shouldAutoUpdate(params = {}) {
    if (params.autoUpdate !== true) {
      return false;
    }
    if (params.updateState !== "available") {
      return false;
    }
    if (params.helperAvailable !== true) {
      return false;
    }
    if (params.signed !== true) {
      return false;
    }
    if (params.isSharing || params.isConnecting) {
      return false;
    }
    if (Number(params.inFlightCommands ?? 0) !== 0) {
      return false;
    }
    if (
      params.dismissedVersion &&
      params.latestVersion &&
      params.dismissedVersion === params.latestVersion
    ) {
      return false;
    }
    return true;
  }

  function normalizeUpdateState(raw = {}, currentVersion = "0.0.0") {
    const state = typeof raw.state === "string" ? raw.state : "idle";
    const latestVersion = parseSemver(raw.latestVersion)
      ? raw.latestVersion.trim().replace(/^v/, "")
      : "";
    return {
      state,
      currentVersion,
      latestVersion,
      notes: sanitizeNotes(raw.notes || ""),
      helperAvailable: Boolean(raw.helperAvailable),
      helperVersion: typeof raw.helperVersion === "string" ? raw.helperVersion : "",
      signed: raw.signed !== false,
      autoUpdate: raw.autoUpdate !== false,
      lastCheckedAt: Number.isFinite(raw.lastCheckedAt) ? raw.lastCheckedAt : null,
      justUpdatedTo: typeof raw.justUpdatedTo === "string" ? raw.justUpdatedTo : "",
      error: typeof raw.error === "string" ? raw.error.slice(0, 180) : "",
      downloadUrl: isSafeReleaseUrl(raw.downloadUrl)
        ? raw.downloadUrl
        : LATEST_RELEASE_ZIP_URL,
    };
  }

  function getInstallCommand(userAgent = "") {
    return /windows/i.test(String(userAgent))
      ? INSTALL_CMD_WIN
      : INSTALL_CMD_UNIX;
  }

  root.MyBrowserUpdater = {
    EXTENSION_ID,
    NATIVE_HOST_NAME,
    UPDATE_CHECK_INTERVAL_MINUTES,
    LATEST_RELEASE_ZIP_URL,
    LATEST_RELEASE_API_URL,
    INSTALL_CMD_UNIX,
    INSTALL_CMD_WIN,
    parseSemver,
    compareVersions,
    isNewerVersion,
    sanitizeNotes,
    isHelperMissingError,
    isSafeReleaseUrl,
    resolveUpdateAction,
    shouldAutoUpdate,
    normalizeUpdateState,
    getInstallCommand,
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
