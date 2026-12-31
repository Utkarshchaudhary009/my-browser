(function (root) {
  "use strict";

  const DEFAULT_DEVICE_NAME = "My Browser";
  const MAX_DEVICE_NAME_LEN = 48;
  const MAX_PLATFORM_LEN = 48;
  const MAX_VERSION_LEN = 32;
  const DEVICE_ID_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;

  function randomHexBlock() {
    const bytes = new Uint8Array(2);
    if (root.crypto && typeof root.crypto.getRandomValues === "function") {
      root.crypto.getRandomValues(bytes);
    } else {
      bytes[0] = Math.floor(Math.random() * 256);
      bytes[1] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();
  }

  function generateDeviceId() {
    return `${randomHexBlock()}-${randomHexBlock()}`;
  }

  function stripControlChars(value) {
    return String(value ?? "")
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufe00-\ufe0f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function sanitizeDeviceName(raw) {
    return stripControlChars(raw).slice(0, MAX_DEVICE_NAME_LEN);
  }

  function sanitizeDeviceId(raw) {
    const clean = stripControlChars(raw).toUpperCase();
    return DEVICE_ID_RE.test(clean) ? clean : "";
  }

  function detectPlatform(userAgent) {
    const ua = String(userAgent ?? "");
    if (/CrOS/i.test(ua)) {
      return "Chrome on ChromeOS";
    }
    if (/Windows/i.test(ua)) {
      return "Chrome on Windows";
    }
    if (/Macintosh|Mac OS X/i.test(ua)) {
      return "Chrome on macOS";
    }
    if (/Android/i.test(ua)) {
      return "Chrome on Android";
    }
    if (/Linux/i.test(ua)) {
      return "Chrome on Linux";
    }
    return "Chrome";
  }

  function sanitizePlatform(raw, fallbackUserAgent) {
    const cleaned = stripControlChars(raw).slice(0, MAX_PLATFORM_LEN);
    return cleaned || detectPlatform(fallbackUserAgent);
  }

  function sanitizeBrowserVersion(raw) {
    return stripControlChars(raw).slice(0, MAX_VERSION_LEN);
  }

  function normalizeIdentity(raw, fallbackUserAgent) {
    const input = raw && typeof raw === "object" ? raw : {};
    const deviceId = sanitizeDeviceId(input.deviceId) || generateDeviceId();
    const platform = sanitizePlatform(input.platform, fallbackUserAgent);
    const deviceName = sanitizeDeviceName(input.deviceName) || DEFAULT_DEVICE_NAME;
    const browserVersion = sanitizeBrowserVersion(input.browserVersion);
    return {
      deviceId,
      deviceName,
      platform,
      browserVersion,
    };
  }

  root.MyBrowserIdentity = {
    DEFAULT_DEVICE_NAME,
    MAX_DEVICE_NAME_LEN,
    DEVICE_ID_RE,
    generateDeviceId,
    sanitizeDeviceName,
    sanitizeDeviceId,
    sanitizePlatform,
    sanitizeBrowserVersion,
    detectPlatform,
    normalizeIdentity,
  };
})(globalThis);
