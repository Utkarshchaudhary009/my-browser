#!/usr/bin/env python3
import base64
import hashlib
import json
import os
import re
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile

HELPER_VERSION = "1"
EXTENSION_ID = "hhfphjmljopljljpiinpehjjleiciafh"
PINNED_EXTENSION_KEY = (
    "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA2Sj1UVNhAICkjFUNLOv/"
    "qkPlGTo0bZnXyAQKjnFjJ2N/XeOmX5woXEa5u9DpENtgfCsQwm7IrLjg1/dMMvDS"
    "YgU96aeXI7pvC3wVyyiAepZwd6/sudLvhy7db2e8/eUkNp+4sXyzcrMn882EmE6q"
    "DbHvJqyo0kEkrVibhj/MqHFesufmtNcXACaNKU0VvftBegL1sGeNPb3ByfChyWC5"
    "873GJlOpuFrMhKksf2VMXILj+KjgRUTj0F+K1JOk91t4G3OqhgxqcbrYKf5auMDF"
    "SvA7T3HOidq5fj6Q+zqSaHZmGHkN4x/IOM/Hy6N2NEcn1YJJrvMvKrR7STLJJceI"
    "AwIDAQAB"
)
PINNED_UPDATE_PUBLIC_KEY_B64 = (
    "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAlz9z4SNfSuBaiCONOa+"
    "kKtoonGKYL4IRAkmHqoDvebT6Dc5MyvHeYb1+kQf3O2G+y1gXULyo9VS2k9sEDT"
    "SVn1b0N0uyjtpfRCLq7YZNozkMhrVG8Tjy7bgIwj20l/vGDrrwKUPLAroLoGmqU"
    "w702liF4m08Q1ndxJdM9QxZRQ50WYSWRyhfSLuw+GlKerlEDpyqLi8JMwQ6gzUv"
    "GuyGosq4CprWveU91Fw8XDvPqiClN+b8eAAVTjamg+O5VXtQn0jCZVmPC5rCOIe"
    "2Nx2StqH70prS33ZJTSs3nnSVegNs/qc+pBcBQFnngahz/5WBL6fn6UxidlDK5Q"
    "2kx+uv5wIDAQAB"
)
DEFAULT_INSTALL_DIR = os.path.expanduser("~/.my-browser/extension")
MANIFEST_URL = (
    "https://github.com/Utkarshchaudhary009/my-browser/releases/latest/download/update.json"
)
LATEST_RELEASE_API_URL = (
    "https://api.github.com/repos/Utkarshchaudhary009/my-browser/releases/latest"
)
ALLOWED_RELEASE_PREFIX = (
    "https://github.com/Utkarshchaudhary009/my-browser/releases/download/"
)
ALLOWED_HOSTS = {
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
}
ALLOWED_API_HOSTS = {"api.github.com"}
MAX_MANIFEST_BYTES = 64 * 1024
MAX_API_BYTES = 512 * 1024
MAX_ZIP_BYTES = 10 * 1024 * 1024
MAX_EXTRACTED_BYTES = 25 * 1024 * 1024
SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")


def _config():
    test_mode = os.environ.get("MY_BROWSER_UPDATER_TEST_MODE") == "1"
    if test_mode:
        install_dir = os.path.abspath(
            os.environ.get("MY_BROWSER_INSTALL_DIR", DEFAULT_INSTALL_DIR)
        )
        return {
            "test_mode": True,
            "install_dir": install_dir,
            "manifest_url": os.environ.get("MY_BROWSER_UPDATER_MANIFEST_URL", MANIFEST_URL),
            "fallback_api_url": os.environ.get(
                "MY_BROWSER_UPDATER_FALLBACK_API_URL", LATEST_RELEASE_API_URL
            ),
            "public_key_b64": os.environ.get(
                "MY_BROWSER_UPDATER_PUBLIC_KEY_B64", PINNED_UPDATE_PUBLIC_KEY_B64
            ),
            "allow_any_url": os.environ.get("MY_BROWSER_UPDATER_ALLOW_LOCALHOST") == "1",
        }
    return {
        "test_mode": False,
        "install_dir": os.path.abspath(DEFAULT_INSTALL_DIR),
        "manifest_url": MANIFEST_URL,
        "fallback_api_url": LATEST_RELEASE_API_URL,
        "public_key_b64": PINNED_UPDATE_PUBLIC_KEY_B64,
        "allow_any_url": False,
    }


def _parse_semver(raw):
    if not isinstance(raw, str):
        return None
    match = SEMVER_RE.match(raw.strip().lstrip("v"))
    if not match:
        return None
    return tuple(int(part) for part in match.groups())


def _is_newer(current, latest):
    pc = _parse_semver(current)
    pl = _parse_semver(latest)
    return bool(pc and pl and pl > pc)


def _is_allowed_url(url, cfg, require_release_prefix=False, allowed_hosts=ALLOWED_HOSTS):
    parsed = urllib.parse.urlparse(url)
    if cfg["allow_any_url"] and parsed.scheme in ("http", "https"):
        return parsed.hostname in ("127.0.0.1", "localhost")
    if parsed.scheme != "https" or parsed.username or parsed.password:
        return False
    if parsed.hostname not in allowed_hosts:
        return False
    if require_release_prefix and not url.startswith(ALLOWED_RELEASE_PREFIX):
        return False
    return True


def _build_safe_opener(cfg, allowed_hosts=ALLOWED_HOSTS):
    class SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            if not _is_allowed_url(
                newurl, cfg, require_release_prefix=False, allowed_hosts=allowed_hosts
            ):
                raise ValueError(f"Blocked redirect host: {newurl}")
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    return urllib.request.build_opener(SafeRedirectHandler)


def _fetch_bytes(
    url,
    max_bytes,
    cfg,
    require_release_prefix=False,
    allowed_hosts=ALLOWED_HOSTS,
    extra_headers=None,
):
    if not _is_allowed_url(
        url,
        cfg,
        require_release_prefix=require_release_prefix,
        allowed_hosts=allowed_hosts,
    ):
        raise ValueError(f"Blocked URL: {url}")
    opener = _build_safe_opener(cfg, allowed_hosts=allowed_hosts)
    headers = {
        "User-Agent": f"my-browser-updater/{HELPER_VERSION}",
        "Cache-Control": "no-cache",
    }
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(url, headers=headers)
    with opener.open(req, timeout=15) as resp:
        chunks = []
        total = 0
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError("Download exceeds allowed size limit")
            chunks.append(chunk)
        return b"".join(chunks)


def _canonical_payload(manifest):
    return "\n".join(
        [
            f"version={manifest.get('version', '')}",
            f"url={manifest.get('url', '')}",
            f"sha256={manifest.get('sha256', '')}",
            f"minHelperVersion={manifest.get('minHelperVersion', '1')}",
        ]
    ).encode("utf-8")


def _spki_b64_to_pem(spki_b64):
    clean = re.sub(r"\s+", "", spki_b64)
    lines = [clean[i : i + 64] for i in range(0, len(clean), 64)]
    return ("-----BEGIN PUBLIC KEY-----\n" + "\n".join(lines) + "\n-----END PUBLIC KEY-----\n").encode("ascii")


def _verify_signature(manifest, public_key_b64):
    if not public_key_b64:
        return False, "signing_key_not_configured"
    sig_b64 = manifest.get("sig")
    if not isinstance(sig_b64, str) or not sig_b64.strip():
        return False, "unsigned_release"
    try:
        sig_bytes = base64.b64decode(sig_b64, validate=True)
    except Exception:
        return False, "invalid_signature_encoding"

    with tempfile.TemporaryDirectory(prefix="my-browser-verify-") as tmpdir:
        pub_path = os.path.join(tmpdir, "pub.pem")
        sig_path = os.path.join(tmpdir, "sig.bin")
        data_path = os.path.join(tmpdir, "payload.txt")
        with open(pub_path, "wb") as f:
            f.write(_spki_b64_to_pem(public_key_b64))
        with open(sig_path, "wb") as f:
            f.write(sig_bytes)
        with open(data_path, "wb") as f:
            f.write(_canonical_payload(manifest))
        proc = subprocess.run(
            [
                "openssl",
                "dgst",
                "-sha256",
                "-verify",
                pub_path,
                "-signature",
                sig_path,
                data_path,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if proc.returncode != 0:
            return False, "invalid_signature"
    return True, ""


def _read_current_version(install_dir):
    manifest_path = os.path.join(install_dir, "manifest.json")
    try:
        with open(manifest_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return str(data.get("version", "0.0.0"))
    except Exception:
        return "0.0.0"


def _fetch_update_manifest(cfg):
    raw = _fetch_bytes(cfg["manifest_url"], MAX_MANIFEST_BYTES, cfg)
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Invalid update manifest")
    version = str(data.get("version", "")).strip().lstrip("v")
    if not _parse_semver(version):
        raise ValueError(f"Invalid version in update manifest: {version}")
    data["version"] = version
    data["minHelperVersion"] = str(data.get("minHelperVersion", "1")).strip() or "1"
    return data


def _safe_extract_zip(zip_path, dest_dir):
    dest_abs = os.path.abspath(dest_dir)
    total_bytes = 0
    with zipfile.ZipFile(zip_path, "r") as zf:
        infos = zf.infolist()
        if not infos:
            raise ValueError("Update ZIP is empty")

        prefix = "my-browser-extension/"
        has_prefix = all(
            info.filename == prefix or info.filename.startswith(prefix)
            for info in infos
        )
        if not has_prefix:
            raise ValueError("Unexpected ZIP directory layout")

        for info in infos:
            mode = info.external_attr >> 16
            if stat.S_ISLNK(mode):
                raise ValueError(f"Refusing symlink in ZIP: {info.filename}")
            rel = info.filename[len(prefix) :]
            if not rel:
                continue
            if rel.startswith("/") or rel.startswith("\\") or "\x00" in rel:
                raise ValueError(f"Refusing unsafe path in ZIP: {info.filename}")
            parts = rel.replace("\\", "/").split("/")
            if ".." in parts:
                raise ValueError(f"Refusing path traversal in ZIP: {info.filename}")

            target = os.path.abspath(os.path.join(dest_abs, rel))
            if not (target == dest_abs or target.startswith(dest_abs + os.sep)):
                raise ValueError(f"Refusing escaped path in ZIP: {info.filename}")

            if info.is_dir():
                os.makedirs(target, exist_ok=True)
                continue

            os.makedirs(os.path.dirname(target), exist_ok=True)
            with zf.open(info, "r") as src, open(target, "wb") as dst:
                while True:
                    chunk = src.read(65536)
                    if not chunk:
                        break
                    total_bytes += len(chunk)
                    if total_bytes > MAX_EXTRACTED_BYTES:
                        raise ValueError("Extracted update exceeds size limit")
                    dst.write(chunk)


def _validate_extracted_extension(stage_dir, expected_version):
    manifest_path = os.path.join(stage_dir, "manifest.json")
    if not os.path.isfile(manifest_path):
        raise ValueError("Extracted extension is missing manifest.json")
    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)
    if str(manifest.get("version", "")) != expected_version:
        raise ValueError("Extracted manifest version mismatch")
    if manifest.get("key") != PINNED_EXTENSION_KEY:
        raise ValueError("Extracted manifest public key mismatch")


def _atomic_swap(stage_dir, install_dir):
    parent = os.path.dirname(install_dir)
    os.makedirs(parent, exist_ok=True)
    backup_dir = os.path.join(parent, f".my-browser-backup-{os.getpid()}")
    if os.path.exists(backup_dir):
        shutil.rmtree(backup_dir, ignore_errors=True)
    had_existing = os.path.exists(install_dir)
    try:
        if had_existing:
            os.rename(install_dir, backup_dir)
        os.rename(stage_dir, install_dir)
    except Exception:
        if had_existing and os.path.exists(backup_dir) and not os.path.exists(install_dir):
            os.rename(backup_dir, install_dir)
        raise
    if os.path.exists(backup_dir):
        shutil.rmtree(backup_dir, ignore_errors=True)


def handle_status(cfg):
    return {
        "ok": True,
        "helperVersion": HELPER_VERSION,
        "extensionId": EXTENSION_ID,
        "currentVersion": _read_current_version(cfg["install_dir"]),
        "installDir": cfg["install_dir"],
        "signingConfigured": bool(cfg["public_key_b64"]),
    }


def _fetch_github_latest_release(cfg):
    raw = _fetch_bytes(
        cfg["fallback_api_url"],
        MAX_API_BYTES,
        cfg,
        allowed_hosts=ALLOWED_API_HOSTS,
        extra_headers={"Accept": "application/vnd.github+json"},
    )
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Invalid GitHub release payload")
    version = str(data.get("tag_name", "")).strip().lstrip("v")
    if not _parse_semver(version):
        raise ValueError(f"Invalid version in GitHub release: {version}")
    notes = str(data.get("body") or "").strip().replace("\r", " ").replace("\n", " ")
    return {"version": version, "notes": notes[:140]}


def handle_check(cfg):
    current_version = _read_current_version(cfg["install_dir"])
    try:
        manifest = _fetch_update_manifest(cfg)
    except urllib.error.HTTPError as exc:
        if exc.code != 404:
            raise
        release = _fetch_github_latest_release(cfg)
        latest_version = release["version"]
        return {
            "ok": True,
            "helperVersion": HELPER_VERSION,
            "currentVersion": current_version,
            "latestVersion": latest_version,
            "updateAvailable": _is_newer(current_version, latest_version),
            "notes": release["notes"],
            "signed": False,
            "sigReason": "update_manifest_missing",
        }
    signed, sig_reason = _verify_signature(manifest, cfg["public_key_b64"])
    latest_version = manifest["version"]
    return {
        "ok": True,
        "helperVersion": HELPER_VERSION,
        "currentVersion": current_version,
        "latestVersion": latest_version,
        "updateAvailable": _is_newer(current_version, latest_version),
        "notes": str(manifest.get("notes", ""))[:140],
        "signed": signed,
        "sigReason": sig_reason,
    }


def handle_update(cfg):
    if not cfg["public_key_b64"]:
        return {
            "ok": False,
            "reason": "signing_key_not_configured",
            "error": "Update signing key is not pinned yet in this updater build.",
        }
    current_version = _read_current_version(cfg["install_dir"])
    manifest = _fetch_update_manifest(cfg)
    signed, sig_reason = _verify_signature(manifest, cfg["public_key_b64"])
    if not signed:
        return {
            "ok": False,
            "reason": sig_reason,
            "error": "Release signature missing or invalid. Refusing to install unsigned code.",
        }

    latest_version = manifest["version"]
    if not _is_newer(current_version, latest_version):
        return {
            "ok": True,
            "updated": False,
            "version": current_version,
            "currentVersion": current_version,
        }

    url = str(manifest.get("url", ""))
    expected_sha = str(manifest.get("sha256", "")).strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
        return {"ok": False, "reason": "invalid_sha256", "error": "Invalid SHA-256 in update manifest."}

    zip_bytes = _fetch_bytes(url, MAX_ZIP_BYTES, cfg, require_release_prefix=True)
    actual_sha = hashlib.sha256(zip_bytes).hexdigest()
    if actual_sha != expected_sha:
        return {"ok": False, "reason": "sha256_mismatch", "error": "Downloaded archive failed SHA-256 check."}

    parent = os.path.dirname(cfg["install_dir"])
    os.makedirs(parent, exist_ok=True)
    stage_dir = os.path.join(parent, f".my-browser-stage-{os.getpid()}")
    if os.path.exists(stage_dir):
        shutil.rmtree(stage_dir, ignore_errors=True)

    try:
        os.makedirs(stage_dir, exist_ok=True)
        with tempfile.NamedTemporaryFile(prefix="my-browser-", suffix=".zip", delete=False) as tmp_zip:
            tmp_zip.write(zip_bytes)
            tmp_zip_path = tmp_zip.name
        try:
            _safe_extract_zip(tmp_zip_path, stage_dir)
        finally:
            os.unlink(tmp_zip_path)
        _validate_extracted_extension(stage_dir, latest_version)
        _atomic_swap(stage_dir, cfg["install_dir"])
    except Exception as exc:
        if os.path.exists(stage_dir):
            shutil.rmtree(stage_dir, ignore_errors=True)
        return {"ok": False, "reason": "install_failed", "error": str(exc)[:180]}

    return {
        "ok": True,
        "updated": True,
        "version": latest_version,
        "previousVersion": current_version,
    }


def read_native_message():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) != 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len == 0 or msg_len > 1024 * 1024:
        raise ValueError("Invalid native message length")
    payload = sys.stdin.buffer.read(msg_len)
    if len(payload) != msg_len:
        return None
    return json.loads(payload.decode("utf-8"))


def write_native_message(obj):
    encoded = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def main():
    cfg = _config()
    try:
        message = read_native_message()
        if not isinstance(message, dict):
            write_native_message({"ok": False, "reason": "bad_request", "error": "Expected JSON object."})
            return 0
        action = message.get("action")
        if action == "status":
            write_native_message(handle_status(cfg))
        elif action == "check":
            write_native_message(handle_check(cfg))
        elif action == "update":
            write_native_message(handle_update(cfg))
        else:
            write_native_message({"ok": False, "reason": "unknown_action", "error": "Unsupported action."})
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        write_native_message({"ok": False, "reason": "network_error", "error": str(exc)[:180]})
    except Exception as exc:
        write_native_message({"ok": False, "reason": "updater_error", "error": str(exc)[:180]})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
