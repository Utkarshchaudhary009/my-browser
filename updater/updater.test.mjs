import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildCanonicalPayload } from "../scripts/sign-update.mjs";

const UPDATER_PY = resolve("updater/my_browser_updater.py");
const UPDATER_PS1 = resolve("updater/my-browser-updater.ps1");
const INSTALL_SH = resolve("scripts/install-extension.sh");
const PYTHON_BIN =
  spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0
    ? "python3"
    : spawnSync("python", ["--version"], { stdio: "ignore" }).status === 0
      ? "python"
      : "";
const PS_BIN =
  process.env.MY_BROWSER_PS_BIN ||
  (spawnSync("pwsh", ["--version"], { stdio: "ignore" }).status === 0
    ? "pwsh"
    : "");
const HAS_PWSH =
  Boolean(PS_BIN) &&
  spawnSync(
    PS_BIN,
    ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"],
    { stdio: "ignore" },
  ).status === 0;
const EXT_MANIFEST = JSON.parse(readFileSync("extension/manifest.json", "utf8"));
const PINNED_KEY = EXT_MANIFEST.key;

function buildZipWithFiles(outZipPath, files, { symlink = false } = {}) {
  const py = `
import os, stat, sys, zipfile
out = sys.argv[1]
symlink = sys.argv[2] == "1"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
  for i in range(3, len(sys.argv), 2):
    name, content = sys.argv[i], sys.argv[i + 1]
    zf.writestr(name, content)
  if symlink:
    info = zipfile.ZipInfo("my-browser-extension/evil-link")
    info.create_system = 3
    info.external_attr = (stat.S_IFLNK | 0o777) << 16
    zf.writestr(info, "/etc/passwd")
`;
  const args = ["-c", py, outZipPath, symlink ? "1" : "0"];
  for (const [name, content] of Object.entries(files)) {
    args.push(name, content);
  }
  execFileSync(PYTHON_BIN || "python3", args);
  return readFileSync(outZipPath);
}

function sendNative(message, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(PYTHON_BIN || "python3", [UPDATER_PY], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks = [];
    const errChunks = [];
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => errChunks.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`updater exited ${code}: ${Buffer.concat(errChunks).toString()}`));
        return;
      }
      const buf = Buffer.concat(chunks);
      assert.ok(buf.length >= 4, "response missing length header");
      const len = buf.readUInt32LE(0);
      const body = buf.subarray(4, 4 + len).toString("utf8");
      resolvePromise(JSON.parse(body));
    });

    const encoded = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(encoded.length, 0);
    child.stdin.write(header);
    child.stdin.write(encoded);
    child.stdin.end();
  });
}

function sendNativePwsh(scriptPath, message, env) {
  return new Promise((resolvePromise, reject) => {
    const args = ["-NoProfile", "-NonInteractive"];
    if (process.platform === "win32") {
      args.push("-ExecutionPolicy", "Bypass");
    }
    args.push("-File", scriptPath);
    const child = spawn(PS_BIN, args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks = [];
    const errChunks = [];
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => errChunks.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`pwsh updater exited ${code}: ${Buffer.concat(errChunks).toString()}`));
        return;
      }
      const buf = Buffer.concat(chunks);
      assert.ok(buf.length >= 4, `response missing length header (stderr: ${Buffer.concat(errChunks).toString()})`);
      const len = buf.readUInt32LE(0);
      const body = buf.subarray(4, 4 + len).toString("utf8");
      resolvePromise(JSON.parse(body));
    });

    const encoded = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(encoded.length, 0);
    child.stdin.write(header);
    child.stdin.write(encoded);
    child.stdin.end();
  });
}

describe("native updater host", () => {
  let tmp;
  let server;
  let baseUrl;
  let publicKeyB64;
  let privateKeyPem;
  let routes;

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "my-browser-updater-test-"));
    const kp = generateKeyPairSync("rsa", { modulusLength: 2048 });
    publicKeyB64 = kp.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    privateKeyPem = kp.privateKey.export({ type: "pkcs8", format: "pem" });
    routes = new Map();

    server = http.createServer((req, res) => {
      const entry = routes.get(req.url);
      if (!entry) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      if (typeof entry === "function") {
        entry(req, res);
        return;
      }
      res.setHeader("Content-Type", entry.contentType);
      res.end(entry.body);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  });

  function makeEnv(installDir, extra = {}) {
    return {
      MY_BROWSER_UPDATER_TEST_MODE: "1",
      MY_BROWSER_INSTALL_DIR: installDir,
      MY_BROWSER_UPDATER_MANIFEST_URL: `${baseUrl}/update.json`,
      MY_BROWSER_UPDATER_PUBLIC_KEY_B64: publicKeyB64,
      MY_BROWSER_UPDATER_ALLOW_LOCALHOST: "1",
      ...extra,
    };
  }

  function installCurrent(name, version = "0.4.0") {
    const dir = join(tmp, name, "extension");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: "My Browser", version, key: PINNED_KEY }),
    );
    writeFileSync(join(dir, "marker.txt"), `v${version}`);
    return dir;
  }

  function publishSigned({ version, zipBytes, signPayload = true, overrideSha = null }) {
    const url = `${baseUrl}/release-${version}.zip`;
    routes.set(`/release-${version}.zip`, {
      contentType: "application/zip",
      body: zipBytes,
    });
    const sha256 = overrideSha || createHash("sha256").update(zipBytes).digest("hex");
    const manifest = {
      version,
      url,
      sha256,
      notes: "Faster auto-updates",
      minHelperVersion: "1",
    };
    if (signPayload) {
      const canonical = buildCanonicalPayload(manifest);
      manifest.sig = sign("sha256", Buffer.from(canonical, "utf8"), privateKeyPem).toString("base64");
    }
    routes.set("/update.json", {
      contentType: "application/json",
      body: JSON.stringify(manifest),
    });
  }

  it("reports status and detects newer signed releases", async () => {
    const installDir = installCurrent("status-case", "0.4.0");
    const zipBytes = buildZipWithFiles(join(tmp, "ok-0.5.0.zip"), {
      "my-browser-extension/manifest.json": JSON.stringify({
        manifest_version: 3,
        name: "My Browser",
        version: "0.5.0",
        key: PINNED_KEY,
      }),
    });
    publishSigned({ version: "0.5.0", zipBytes });

    const status = await sendNative({ action: "status" }, makeEnv(installDir));
    assert.equal(status.ok, true);
    assert.equal(status.currentVersion, "0.4.0");
    assert.equal(status.signingConfigured, true);

    const check = await sendNative({ action: "check" }, makeEnv(installDir));
    assert.equal(check.ok, true);
    assert.equal(check.updateAvailable, true);
    assert.equal(check.latestVersion, "0.5.0");
    assert.equal(check.signed, true);
    assert.equal(check.notes, "Faster auto-updates");
  });

  it("atomically updates a signed release and ignores caller-supplied URLs", async () => {
    const installDir = installCurrent("happy-update", "0.4.0");
    const zipBytes = buildZipWithFiles(join(tmp, "happy-0.5.1.zip"), {
      "my-browser-extension/manifest.json": JSON.stringify({
        manifest_version: 3,
        name: "My Browser",
        version: "0.5.1",
        key: PINNED_KEY,
      }),
      "my-browser-extension/background.js": "// v0.5.1\n",
    });
    publishSigned({ version: "0.5.1", zipBytes });

    const res = await sendNative(
      { action: "update", url: "https://evil.example/hack.zip", installDir: "/tmp/nope" },
      makeEnv(installDir),
    );
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(res.version, "0.5.1");
    assert.equal(res.previousVersion, "0.4.0");

    const updatedManifest = JSON.parse(readFileSync(join(installDir, "manifest.json"), "utf8"));
    assert.equal(updatedManifest.version, "0.5.1");
    assert.equal(existsSync(join(installDir, "background.js")), true);
    assert.equal(existsSync(join(installDir, "marker.txt")), false);
  });

  it("fails closed when release is unsigned, tampered, or key is unconfigured", async () => {
    const installDir = installCurrent("security-case", "0.4.0");
    const zipBytes = buildZipWithFiles(join(tmp, "sec-0.6.0.zip"), {
      "my-browser-extension/manifest.json": JSON.stringify({
        manifest_version: 3,
        name: "My Browser",
        version: "0.6.0",
        key: PINNED_KEY,
      }),
    });

    publishSigned({ version: "0.6.0", zipBytes, signPayload: false });
    const unsigned = await sendNative({ action: "update" }, makeEnv(installDir));
    assert.equal(unsigned.ok, false);
    assert.equal(unsigned.reason, "unsigned_release");

    publishSigned({ version: "0.6.0", zipBytes, signPayload: true });
    const noKey = await sendNative(
      { action: "update" },
      makeEnv(installDir, { MY_BROWSER_UPDATER_PUBLIC_KEY_B64: "" }),
    );
    assert.equal(noKey.ok, false);
    assert.equal(noKey.reason, "signing_key_not_configured");

    publishSigned({ version: "0.6.0", zipBytes, overrideSha: "0".repeat(64) });
    const badSha = await sendNative({ action: "update" }, makeEnv(installDir));
    assert.equal(badSha.ok, false);
    assert.equal(badSha.reason, "sha256_mismatch");

    const tampered = JSON.parse(routes.get("/update.json").body);
    tampered.sha256 = "f".repeat(64);
    routes.set("/update.json", {
      contentType: "application/json",
      body: JSON.stringify(tampered),
    });
    const badSig = await sendNative({ action: "update" }, makeEnv(installDir));
    assert.equal(badSig.ok, false);
    assert.equal(badSig.reason, "invalid_signature");

    assert.equal(
      JSON.parse(readFileSync(join(installDir, "manifest.json"), "utf8")).version,
      "0.4.0",
    );
  });

  it("rejects zip-slip, symlinks, and mismatched extension key without breaking existing files", async () => {
    const installDir = installCurrent("zip-attacks", "0.4.0");

    const traversalZip = buildZipWithFiles(join(tmp, "traversal.zip"), {
      "my-browser-extension/manifest.json": JSON.stringify({ version: "0.7.0", key: PINNED_KEY }),
      "my-browser-extension/../escape.txt": "pwn",
    });
    publishSigned({ version: "0.7.0", zipBytes: traversalZip });
    const r1 = await sendNative({ action: "update" }, makeEnv(installDir));
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, "install_failed");

    const symlinkZip = buildZipWithFiles(
      join(tmp, "symlink.zip"),
      {
        "my-browser-extension/manifest.json": JSON.stringify({ version: "0.7.1", key: PINNED_KEY }),
      },
      { symlink: true },
    );
    publishSigned({ version: "0.7.1", zipBytes: symlinkZip });
    const r2 = await sendNative({ action: "update" }, makeEnv(installDir));
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, "install_failed");

    const badKeyZip = buildZipWithFiles(join(tmp, "badkey.zip"), {
      "my-browser-extension/manifest.json": JSON.stringify({ version: "0.7.2", key: "WRONG" }),
    });
    publishSigned({ version: "0.7.2", zipBytes: badKeyZip });
    const r3 = await sendNative({ action: "update" }, makeEnv(installDir));
    assert.equal(r3.ok, false);
    assert.equal(r3.reason, "install_failed");

    assert.equal(
      JSON.parse(readFileSync(join(installDir, "manifest.json"), "utf8")).version,
      "0.4.0",
    );
  });

  it("writes a signed update.json when sign-update.mjs is run via relative path", () => {
    const zipPath = join(tmp, "sign-rel.zip");
    const outPath = join(tmp, "update-rel.json");
    const zipBytes = buildZipWithFiles(zipPath, {
      "my-browser-extension/manifest.json": JSON.stringify({
        manifest_version: 3,
        name: "My Browser",
        version: "0.3.1",
        key: PINNED_KEY,
      }),
    });
    const url =
      "https://github.com/Utkarshchaudhary009/my-browser/releases/download/v0.3.1/my-browser-extension.zip";

    execFileSync(
      "node",
      [
        "scripts/sign-update.mjs",
        "--version",
        "0.3.1",
        "--zip",
        zipPath,
        "--url",
        url,
        "--out",
        outPath,
        "--notes",
        "Relative path signing test",
        "--require-signature",
      ],
      {
        cwd: resolve("."),
        env: { ...process.env, UPDATE_SIGNING_KEY: privateKeyPem },
      },
    );

    const manifest = JSON.parse(readFileSync(outPath, "utf8"));
    const expectedSha = createHash("sha256").update(zipBytes).digest("hex");
    assert.equal(manifest.version, "0.3.1");
    assert.equal(manifest.sha256, expectedSha);
    assert.equal(typeof manifest.sig, "string");
    assert.ok(manifest.sig.length > 0);

    const publicKeyPem =
      `-----BEGIN PUBLIC KEY-----\n${publicKeyB64.match(/.{1,64}/g).join("\n")}\n-----END PUBLIC KEY-----\n`;
    const isValid = verify(
      "sha256",
      Buffer.from(buildCanonicalPayload(manifest), "utf8"),
      publicKeyPem,
      Buffer.from(manifest.sig, "base64"),
    );
    assert.equal(isValid, true);
  });

  it("enforces streamed size limits and filename traversal rules in _safe_extract_zip", () => {
    const bigZip = join(tmp, "stream-limit.zip");
    buildZipWithFiles(bigZip, {
      "my-browser-extension/big.txt": "A".repeat(200),
    });
    const dotdotNameZip = join(tmp, "double-dot-name.zip");
    buildZipWithFiles(dotdotNameZip, {
      "my-browser-extension/foo..bar.js": "export const ok = true;\n",
    });
    const traversalZip = join(tmp, "rel-traversal.zip");
    buildZipWithFiles(traversalZip, {
      "my-browser-extension/../evil.js": "nope",
    });

    const destBig = join(tmp, "extract-big");
    const destOk = join(tmp, "extract-ok");
    const destBad = join(tmp, "extract-bad");

    const py = `
import importlib.util, os, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("my_browser_updater", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

big_zip, dotdot_zip, bad_zip, dest_big, dest_ok, dest_bad = sys.argv[2:8]
mod.MAX_EXTRACTED_BYTES = 100

try:
    os.makedirs(dest_big, exist_ok=True)
    mod._safe_extract_zip(big_zip, dest_big)
    raise AssertionError("expected ValueError for oversized streamed entry")
except ValueError as exc:
    assert "size limit" in str(exc), str(exc)
assert not os.path.exists(os.path.join(dest_big, "big.txt")) or os.path.getsize(os.path.join(dest_big, "big.txt")) == 0

mod.MAX_EXTRACTED_BYTES = 10 * 1024
os.makedirs(dest_ok, exist_ok=True)
mod._safe_extract_zip(dotdot_zip, dest_ok)
assert os.path.isfile(os.path.join(dest_ok, "foo..bar.js"))

try:
    os.makedirs(dest_bad, exist_ok=True)
    mod._safe_extract_zip(bad_zip, dest_bad)
    raise AssertionError("expected ValueError for path traversal")
except ValueError as exc:
    assert "traversal" in str(exc), str(exc)
`;

    execFileSync("python3", [
      "-c",
      py,
      UPDATER_PY,
      bigZip,
      dotdotNameZip,
      traversalZip,
      destBig,
      destOk,
      destBad,
    ]);
  });

  it("Fetch-Bytes returns true [byte[]] and aborts oversized chunked streams in pwsh", { skip: !HAS_PWSH }, async () => {
    let chunkedAbortedEarly = false;
    let chunkedClosed;
    const chunkedClosedPromise = new Promise((resolvePromise) => {
      chunkedClosed = resolvePromise;
    });
    routes.set("/pwsh-multi", {
      contentType: "application/octet-stream",
      body: Buffer.from("hello-bytes"),
    });
    routes.set("/pwsh-one", {
      contentType: "application/octet-stream",
      body: Buffer.from([42]),
    });
    routes.set("/pwsh-empty", {
      contentType: "application/octet-stream",
      body: Buffer.alloc(0),
    });
    routes.set("/pwsh-redirect", (_req, res) => {
      res.statusCode = 302;
      res.setHeader("Location", "/pwsh-multi");
      res.end();
    });
    routes.set("/pwsh-chunked-big", (req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      let sent = 0;
      const chunk = Buffer.alloc(4096, 0x41);
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(timer);
          return;
        }
        res.write(chunk);
        sent += chunk.length;
        if (sent >= 512 * 1024) {
          clearInterval(timer);
          res.end();
        }
      }, 15);
      req.on("close", () => {
        clearInterval(timer);
        if (sent < 512 * 1024) {
          chunkedAbortedEarly = true;
        }
        chunkedClosed();
      });
    });

    const ps = `
$ErrorActionPreference = "Stop"
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:TEST_UPDATER_PS1, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw "Parse errors: $($errors[0].Message)" }
$HelperVersion = "1"
$AllowedHosts = @("127.0.0.1")
$AllowedPrefix = $env:TEST_BASE_URL + "/"
foreach ($fn in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
  if ($fn.Name -in @("Test-AllowedUrl", "Fetch-Bytes")) {
    . ([scriptblock]::Create($fn.Extent.Text.Replace('$uri.Scheme -ne "https"', '$uri.Scheme -ne "http"')))
  }
}

$multi = Fetch-Bytes "$($env:TEST_BASE_URL)/pwsh-multi" 1024 $false
if (-not ($multi -is [byte[]])) { throw "multi is $($multi.GetType().FullName)" }
if ($multi.Length -ne 11) { throw "multi length $($multi.Length)" }

$one = Fetch-Bytes "$($env:TEST_BASE_URL)/pwsh-one" 1024 $false
if (-not ($one -is [byte[]])) { throw "one is $($one.GetType().FullName)" }
if ($one.Length -ne 1 -or $one[0] -ne 42) { throw "one unexpected" }

$empty = Fetch-Bytes "$($env:TEST_BASE_URL)/pwsh-empty" 1024 $false
if (-not ($empty -is [byte[]])) { throw "empty is $($empty.GetType().FullName)" }
if ($empty.Length -ne 0) { throw "empty length $($empty.Length)" }

$redir = Fetch-Bytes "$($env:TEST_BASE_URL)/pwsh-redirect" 1024 $false
if (-not ($redir -is [byte[]])) { throw "redir is $($redir.GetType().FullName)" }
if ([System.Text.Encoding]::UTF8.GetString($redir) -ne "hello-bytes") { throw "redir mismatch" }

$threw = $false
try {
  $null = Fetch-Bytes "$($env:TEST_BASE_URL)/pwsh-chunked-big" 2048 $false
} catch {
  if ($_.Exception.Message -notlike "*size limit*") { throw }
  $threw = $true
}
if (-not $threw) { throw "expected chunked stream to abort" }
Write-Output "OK"
`;

    const out = await new Promise((resolvePromise, reject) => {
      const child = spawn(PS_BIN, ["-NoProfile", "-Command", ps], {
        env: {
          ...process.env,
          TEST_UPDATER_PS1: UPDATER_PS1,
          TEST_BASE_URL: baseUrl,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdout = [];
      const stderr = [];
      child.stdout.on("data", (d) => stdout.push(d));
      child.stderr.on("data", (d) => stderr.push(d));
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`pwsh exited ${code}: ${Buffer.concat(stderr).toString("utf8")}`));
          return;
        }
        resolvePromise(Buffer.concat(stdout).toString("utf8"));
      });
    });
    await chunkedClosedPromise;
    assert.equal(out.trim(), "OK");
    assert.equal(chunkedAbortedEarly, true);
  });

  it("pins matching non-empty RSA SPKI keys and avoids em-dashes in both updaters", () => {
    const pySource = readFileSync(UPDATER_PY, "utf8");
    const ps1Source = readFileSync(UPDATER_PS1, "utf8");

    const pyMatch = pySource.match(/PINNED_UPDATE_PUBLIC_KEY_B64 = \(([\s\S]*?)\)/);
    assert.ok(pyMatch, "Python PINNED_UPDATE_PUBLIC_KEY_B64 block missing");
    const pyKey = [...pyMatch[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]).join("");

    const psMatch = ps1Source.match(/\$PinnedPublicKeyB64 = "([^"]*)"/);
    assert.ok(psMatch, "PowerShell $PinnedPublicKeyB64 missing");
    const psKey = psMatch[1];

    assert.ok(pyKey.length > 100, "Python pinned public key is empty");
    assert.equal(pyKey, psKey, "Python and PowerShell pinned public keys must match");
    const parsedKey = createPublicKey({
      key: Buffer.from(pyKey, "base64"),
      format: "der",
      type: "spki",
    });
    assert.equal(parsedKey.asymmetricKeyType, "rsa");
    assert.equal(parsedKey.asymmetricKeyDetails?.modulusLength, 2048);
    assert.ok(!pySource.includes("\u2014"), "Python updater contains em-dash");
    assert.ok(!ps1Source.includes("\u2014"), "PowerShell updater contains em-dash");
  });

  it("checks signing key before fetching on update and falls back cleanly on 404 check", async () => {
    const installDir = installCurrent("fallback-404", "0.3.0");
    routes.set("/releases/latest", {
      contentType: "application/json",
      body: JSON.stringify({
        tag_name: "v0.3.1",
        body: "Fallback check notes\r\nsecond line",
      }),
    });
    routes.set("/server-error.json", (_req, res) => {
      res.statusCode = 500;
      res.end("boom");
    });

    const noKey404 = await sendNative(
      { action: "update" },
      makeEnv(installDir, {
        MY_BROWSER_UPDATER_PUBLIC_KEY_B64: "",
        MY_BROWSER_UPDATER_MANIFEST_URL: `${baseUrl}/missing-update.json`,
      }),
    );
    assert.equal(noKey404.ok, false);
    assert.equal(noKey404.reason, "signing_key_not_configured");

    const fallbackCheck = await sendNative(
      { action: "check" },
      makeEnv(installDir, {
        MY_BROWSER_UPDATER_MANIFEST_URL: `${baseUrl}/missing-update.json`,
        MY_BROWSER_UPDATER_FALLBACK_API_URL: `${baseUrl}/releases/latest`,
      }),
    );
    assert.equal(fallbackCheck.ok, true);
    assert.equal(fallbackCheck.latestVersion, "0.3.1");
    assert.equal(fallbackCheck.updateAvailable, true);
    assert.equal(fallbackCheck.signed, false);
    assert.equal(fallbackCheck.sigReason, "update_manifest_missing");
    assert.equal(fallbackCheck.notes, "Fallback check notes second line");

    const errorCheck = await sendNative(
      { action: "check" },
      makeEnv(installDir, {
        MY_BROWSER_UPDATER_MANIFEST_URL: `${baseUrl}/server-error.json`,
        MY_BROWSER_UPDATER_FALLBACK_API_URL: `${baseUrl}/releases/latest`,
      }),
    );
    assert.equal(errorCheck.ok, false);
    assert.equal(errorCheck.reason, "network_error");
  });

  it("rejects zips without matching key or valid version in install-extension.sh", { skip: process.platform === "win32" }, () => {
    const fakeHome = join(tmp, "install-sh-home");
    mkdirSync(fakeHome, { recursive: true });
    const runInstall = (zipPath) =>
      spawnSync("bash", [INSTALL_SH], {
        env: {
          ...process.env,
          HOME: fakeHome,
          MY_BROWSER_LOCAL_SOURCE: resolve("."),
          MY_BROWSER_LOCAL_ZIP: zipPath,
        },
        encoding: "utf8",
      });

    const noKeyPath = join(tmp, "install-nokey.zip");
    buildZipWithFiles(noKeyPath, {
      "my-browser-extension/manifest.json": JSON.stringify({ manifest_version: 3, name: "My Browser", version: "0.2.2" }),
    });
    const rNoKey = runInstall(noKeyPath);
    assert.notEqual(rNoKey.status, 0);
    assert.match(rNoKey.stderr, /public key mismatch/);

    const badVerPath = join(tmp, "install-badver.zip");
    buildZipWithFiles(badVerPath, {
      "my-browser-extension/manifest.json": JSON.stringify({ manifest_version: 3, name: "My Browser", version: "invalid", key: PINNED_KEY }),
    });
    const rBadVer = runInstall(badVerPath);
    assert.notEqual(rBadVer.status, 0);
    assert.match(rBadVer.stderr, /invalid version/);

    const validPath = join(tmp, "install-valid.zip");
    buildZipWithFiles(validPath, {
      "my-browser-extension/manifest.json": JSON.stringify({ manifest_version: 3, name: "My Browser", version: "0.3.0", key: PINNED_KEY }),
    });
    const rOk = runInstall(validPath);
    assert.equal(rOk.status, 0, rOk.stderr);
    assert.equal(
      JSON.parse(readFileSync(join(fakeHome, ".my-browser/extension/manifest.json"), "utf8")).version,
      "0.3.0",
    );
  });

  it("handles check and atomic update over stdio in pwsh", { skip: !HAS_PWSH }, async () => {
    const localAppData = join(tmp, "pwsh-appdata");
    const installDir = join(localAppData, "MyBrowser", "extension");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(
      join(installDir, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: "My Browser", version: "0.4.0", key: PINNED_KEY }),
    );
    writeFileSync(join(installDir, "marker.txt"), "v0.4.0");

    const zipBytes = buildZipWithFiles(join(tmp, "pwsh-0.5.2.zip"), {
      "my-browser-extension/manifest.json": JSON.stringify({
        manifest_version: 3,
        name: "My Browser",
        version: "0.5.2",
        key: PINNED_KEY,
      }),
      "my-browser-extension/background.js": "export {};\n",
    });
    publishSigned({ version: "0.5.2", zipBytes });

    let ps1Source = readFileSync(UPDATER_PS1, "utf8");
    const keyRegex = /\$PinnedPublicKeyB64 = "[^"]*"/;
    assert.match(ps1Source, keyRegex, "expected $PinnedPublicKeyB64 assignment in ps1");
    ps1Source = ps1Source.replace(keyRegex, `$PinnedPublicKeyB64 = "${publicKeyB64}"`);
    const replacements = [
      [
        '$ManifestUrl = "https://github.com/Utkarshchaudhary009/my-browser/releases/latest/download/update.json"',
        `$ManifestUrl = "${baseUrl}/update.json"`,
      ],
      [
        '$LatestReleaseApiUrl = "https://api.github.com/repos/Utkarshchaudhary009/my-browser/releases/latest"',
        `$LatestReleaseApiUrl = "${baseUrl}/releases/latest"`,
      ],
      [
        '$AllowedPrefix = "https://github.com/Utkarshchaudhary009/my-browser/releases/download/"',
        `$AllowedPrefix = "${baseUrl}/"`,
      ],
      [
        '$AllowedHosts = @("github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com")',
        '$AllowedHosts = @("127.0.0.1")',
      ],
      [
        '$AllowedApiHosts = @("api.github.com")',
        '$AllowedApiHosts = @("127.0.0.1")',
      ],
      ['$uri.Scheme -ne "https"', '$uri.Scheme -ne "http"'],
    ];
    for (const [from, to] of replacements) {
      assert.ok(ps1Source.includes(from), `expected snippet in ps1: ${from}`);
      ps1Source = ps1Source.replace(from, to);
    }

    const testPs1 = join(tmp, "test-updater.ps1");
    writeFileSync(testPs1, ps1Source, "utf8");

    const env = { LOCALAPPDATA: localAppData };
    const check = await sendNativePwsh(testPs1, { action: "check" }, env);
    assert.equal(check.ok, true);
    assert.equal(check.currentVersion, "0.4.0");
    assert.equal(check.latestVersion, "0.5.2");
    assert.equal(check.updateAvailable, true);
    assert.equal(check.signed, true);

    const update = await sendNativePwsh(testPs1, { action: "update" }, env);
    assert.equal(update.ok, true);
    assert.equal(update.updated, true);
    assert.equal(update.version, "0.5.2");
    assert.equal(update.previousVersion, "0.4.0");

    const updatedManifest = JSON.parse(readFileSync(join(installDir, "manifest.json"), "utf8"));
    assert.equal(updatedManifest.version, "0.5.2");
    assert.equal(existsSync(join(installDir, "background.js")), true);
    assert.equal(existsSync(join(installDir, "marker.txt")), false);

    routes.set("/releases/latest", {
      contentType: "application/json",
      body: JSON.stringify({ tag_name: "v0.6.0", body: "PS fallback\nline 2" }),
    });
    const psFallbackSource = ps1Source.replace(
      `$ManifestUrl = "${baseUrl}/update.json"`,
      `$ManifestUrl = "${baseUrl}/missing-update.json"`,
    );
    const psFallbackFile = join(tmp, "test-updater-fallback.ps1");
    writeFileSync(psFallbackFile, psFallbackSource, "utf8");
    const psFallbackCheck = await sendNativePwsh(psFallbackFile, { action: "check" }, env);
    assert.equal(psFallbackCheck.ok, true);
    assert.equal(psFallbackCheck.latestVersion, "0.6.0");
    assert.equal(psFallbackCheck.updateAvailable, true);
    assert.equal(psFallbackCheck.signed, false);
    assert.equal(psFallbackCheck.sigReason, "update_manifest_missing");
    assert.equal(psFallbackCheck.notes, "PS fallback line 2");

    const psNoKeySource = psFallbackSource.replace(keyRegex, '$PinnedPublicKeyB64 = ""');
    const psNoKeyFile = join(tmp, "test-updater-nokey.ps1");
    writeFileSync(psNoKeyFile, psNoKeySource, "utf8");
    const psNoKey = await sendNativePwsh(psNoKeyFile, { action: "update" }, env);
    assert.equal(psNoKey.ok, false);
    assert.equal(psNoKey.reason, "signing_key_not_configured");
  });
});
