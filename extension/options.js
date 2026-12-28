const DEFAULT_DISCOVERY_URL =
  "https://tubelens-neon.vercel.app/api/v1/tunnel-url?name=my-browser";
const TUNNEL_HOST_RE =
  /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.trycloudflare\.com(?::\d{1,5})?$/;
const MIN_TOKEN_LENGTH = 16;

const discoveryInput = document.getElementById("discoveryUrl");
const tokenInput = document.getElementById("token");
const saveBtn = document.getElementById("save");
const testBtn = document.getElementById("test");
const statusEl = document.getElementById("status");

function setStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = kind;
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

async function loadSettings() {
  const stored = await chrome.storage.local.get(["discoveryUrl", "token"]);
  discoveryInput.value = stored.discoveryUrl || DEFAULT_DISCOVERY_URL;
  tokenInput.value = stored.token || "";
}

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

  await chrome.storage.local.set({ discoveryUrl, token });
  setStatus("Saved locally.", "ok");
});

testBtn.addEventListener("click", async () => {
  const discoveryUrl = discoveryInput.value.trim() || DEFAULT_DISCOVERY_URL;
  if (!isValidDiscoveryUrl(discoveryUrl)) {
    setStatus("Discovery URL must be a valid https:// URL.", "err");
    return;
  }

  setStatus("Checking discovery URL...");
  try {
    const res = await fetch(discoveryUrl, {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      setStatus(`Discovery endpoint returned HTTP ${res.status}.`, "err");
      return;
    }
    const payload = await res.json();
    const rawUrl = payload?.data?.url;
    if (!rawUrl) {
      setStatus("No live relay URL published in this slot right now.", "err");
      return;
    }
    if (!isValidTunnelHost(rawUrl)) {
      setStatus(
        "Discovery URL returned an unexpected host (rejected).",
        "err",
      );
      return;
    }
    setStatus(`OK — live relay host: ${rawUrl}`, "ok");
  } catch (err) {
    setStatus(
      `Discovery check failed: ${err instanceof Error ? err.message : String(err)}`,
      "err",
    );
  }
});

void loadSettings();
