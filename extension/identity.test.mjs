import assert from "node:assert/strict";
import { describe, it } from "node:test";
import "./identity.js";

const Identity = globalThis.MyBrowserIdentity;

describe("extension identity helpers", () => {
  it("generates uppercase XXXX-XXXX device IDs", () => {
    const id1 = Identity.generateDeviceId();
    const id2 = Identity.generateDeviceId();
    assert.match(id1, /^[A-F0-9]{4}-[A-F0-9]{4}$/);
    assert.match(id2, /^[A-F0-9]{4}-[A-F0-9]{4}$/);
    assert.notEqual(id1, id2);
  });

  it("sanitizes device names by stripping control, zero-width, and bidi chars", () => {
    assert.equal(
      Identity.sanitizeDeviceName("  Utkarsh's\u0000\u200b\u202e\ufeff  Chrome \n "),
      "Utkarsh's Chrome",
    );
    assert.equal(
      Identity.sanitizeDeviceName("a".repeat(80)).length,
      Identity.MAX_DEVICE_NAME_LEN,
    );
    assert.equal(Identity.sanitizeDeviceName("   "), "");
  });

  it("validates device IDs strictly", () => {
    assert.equal(Identity.sanitizeDeviceId("7f3a-92c1"), "7F3A-92C1");
    assert.equal(Identity.sanitizeDeviceId("invalid!"), "");
    assert.equal(Identity.sanitizeDeviceId("12345"), "");
  });

  it("detects friendly platform labels from user agents", () => {
    assert.equal(
      Identity.detectPlatform("Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0"),
      "Chrome on Linux",
    );
    assert.equal(
      Identity.detectPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"),
      "Chrome on Windows",
    );
    assert.equal(
      Identity.detectPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)"),
      "Chrome on macOS",
    );
    assert.equal(
      Identity.detectPlatform("Mozilla/5.0 (X11; CrOS x86_64)"),
      "Chrome on ChromeOS",
    );
    assert.equal(Identity.detectPlatform("Unknown"), "Chrome");
  });

  it("normalizes identity with defaults and preserves valid fields", () => {
    const normalized = Identity.normalizeIdentity(
      { deviceId: "ab12-cd34", deviceName: "Work Laptop", browserVersion: "130.0.1" },
      "Mozilla/5.0 (Macintosh; Intel Mac OS X)",
    );
    assert.deepEqual(normalized, {
      deviceId: "AB12-CD34",
      deviceName: "Work Laptop",
      platform: "Chrome on macOS",
      browserVersion: "130.0.1",
    });

    const fallback = Identity.normalizeIdentity({}, "Mozilla/5.0 (X11; Linux x86_64)");
    assert.match(fallback.deviceId, /^[A-F0-9]{4}-[A-F0-9]{4}$/);
    assert.equal(fallback.deviceName, "My Browser");
    assert.equal(fallback.platform, "Chrome on Linux");
  });
});
