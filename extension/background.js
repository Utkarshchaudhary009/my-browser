const DEFAULT_DISCOVERY_URL =
  "https://tubelens-neon.vercel.app/api/v1/tunnel-url?name=my-browser";
const TUNNEL_HOST_RE =
  /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.trycloudflare\.com(?::\d{1,5})?$/;
const MIN_TOKEN_LENGTH = 16;
const KEEPALIVE_ALARM = "my-browser-keepalive";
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

function setBadge(text, color, title) {
  void chrome.action.setBadgeText({ text });
  if (color) {
    void chrome.action.setBadgeBackgroundColor({ color });
  }
  void chrome.action.setTitle({ title });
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
  } catch {
    // Already detached or tab closed.
  }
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
    } catch {
      // Ignore close errors on already-closed sockets.
    }
  }

  if (wasAttached && tabId !== null) {
    await detachDebuggerSafe(tabId);
  }

  if (mySeq !== connectSeq) {
    return;
  }

  if (badge) {
    setBadge(badge.text, badge.color, badge.title);
  } else {
    setBadge("", "#6b7280", "My Browser — Click to share this tab");
  }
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
  setBadge("...", "#d97706", "My Browser — Connecting...");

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
    setBadge("!", "#dc2626", "My Browser — Pair in Options first");
    void chrome.runtime.openOptionsPage();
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
    setBadge("!", "#dc2626", `My Browser — ${msg}`);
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
    const msg = err instanceof Error ? err.message : String(err);
    setBadge("!", "#dc2626", `My Browser — Attach failed: ${msg}`);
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
          ? ` (room: ${msg.room}, click to stop)`
          : " (click to stop)";
      setBadge(
        "ON",
        "#16a34a",
        `My Browser — Sharing this tab${roomLabel}`,
      );
      return;
    }

    if (msg.type === "pong") {
      return;
    }

    if (msg.type === "cdp_command" && typeof msg.method === "string") {
      const cmdTabId = activeTabId;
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

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || tab.id === undefined) {
    return;
  }
  if (activeTabId === tab.id || connectingTabId === tab.id) {
    await disconnect("user_toggle");
    return;
  }
  if (activeTabId !== null || connectingTabId !== null || activeSocket !== null) {
    await disconnect("switching_tab");
  }
  await connectTab(tab);
});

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

chrome.runtime.onStartup.addListener(() => {
  setBadge("", "#6b7280", "My Browser — Click to share this tab");
});
