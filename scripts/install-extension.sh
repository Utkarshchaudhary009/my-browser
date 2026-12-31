#!/usr/bin/env bash
set -euo pipefail

REPO="Utkarshchaudhary009/my-browser"
EXTENSION_ID="hhfphjmljopljljpiinpehjjleiciafh"
PINNED_EXTENSION_KEY="MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA2Sj1UVNhAICkjFUNLOv/qkPlGTo0bZnXyAQKjnFjJ2N/XeOmX5woXEa5u9DpENtgfCsQwm7IrLjg1/dMMvDSYgU96aeXI7pvC3wVyyiAepZwd6/sudLvhy7db2e8/eUkNp+4sXyzcrMn882EmE6qDbHvJqyo0kEkrVibhj/MqHFesufmtNcXACaNKU0VvftBegL1sGeNPb3ByfChyWC5873GJlOpuFrMhKksf2VMXILj+KjgRUTj0F+K1JOk91t4G3OqhgxqcbrYKf5auMDFSvA7T3HOidq5fj6Q+zqSaHZmGHkN4x/IOM/Hy6N2NEcn1YJJrvMvKrR7STLJJceIAwIDAQAB"
HOST_NAME="com.mybrowser.updater"
BASE_DIR="${HOME}/.my-browser"
EXT_DIR="${BASE_DIR}/extension"
UPDATER_DIR="${BASE_DIR}/updater"
ZIP_URL="https://github.com/${REPO}/releases/latest/download/my-browser-extension.zip"
UPDATER_URL="https://raw.githubusercontent.com/${REPO}/main/updater/my_browser_updater.py"

native_host_dirs() {
  case "$(uname -s)" in
    Darwin)
      printf '%s\n' \
        "${HOME}/Library/Application Support/Google/Chrome/NativeMessagingHosts" \
        "${HOME}/Library/Application Support/Chromium/NativeMessagingHosts" \
        "${HOME}/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts" \
        "${HOME}/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
      ;;
    *)
      printf '%s\n' \
        "${HOME}/.config/google-chrome/NativeMessagingHosts" \
        "${HOME}/.config/chromium/NativeMessagingHosts" \
        "${HOME}/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts" \
        "${HOME}/.config/microsoft-edge/NativeMessagingHosts"
      ;;
  esac
}

if [ "${1:-}" = "--uninstall" ]; then
  while IFS= read -r host_dir; do
    rm -f "${host_dir}/${HOST_NAME}.json"
  done < <(native_host_dirs)
  rm -rf "${BASE_DIR}"
  echo "Removed My Browser extension folder and updater host."
  exit 0
fi

command -v python3 >/dev/null 2>&1 || { echo "Error: python3 is required." >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "Error: curl is required." >&2; exit 1; }
command -v openssl >/dev/null 2>&1 || { echo "Error: openssl is required." >&2; exit 1; }

tmp_dir="$(mktemp -d)"
trap 'rm -rf "${tmp_dir}"' EXIT

mkdir -p "${UPDATER_DIR}"

if [ -n "${MY_BROWSER_LOCAL_SOURCE:-}" ] && [ -f "${MY_BROWSER_LOCAL_SOURCE}/updater/my_browser_updater.py" ]; then
  cp "${MY_BROWSER_LOCAL_SOURCE}/updater/my_browser_updater.py" "${UPDATER_DIR}/my_browser_updater.py"
else
  curl -fsSL "${UPDATER_URL}" -o "${UPDATER_DIR}/my_browser_updater.py"
fi
chmod 755 "${UPDATER_DIR}/my_browser_updater.py"

MAX_ZIP_BYTES=26214400
if [ -n "${MY_BROWSER_LOCAL_ZIP:-}" ] && [ -f "${MY_BROWSER_LOCAL_ZIP}" ]; then
  cp "${MY_BROWSER_LOCAL_ZIP}" "${tmp_dir}/ext.zip"
else
  curl -fsSL --max-filesize "${MAX_ZIP_BYTES}" "${ZIP_URL}" | python3 -c '
import sys
out_path, limit = sys.argv[1], int(sys.argv[2])
total = 0
with open(out_path, "wb") as dst:
  while True:
    chunk = sys.stdin.buffer.read(65536)
    if not chunk:
      break
    total += len(chunk)
    if total > limit:
      raise SystemExit("Downloaded ZIP exceeds size limit")
    dst.write(chunk)
' "${tmp_dir}/ext.zip" "${MAX_ZIP_BYTES}"
fi

python3 - "${tmp_dir}/ext.zip" "${tmp_dir}/stage" "${PINNED_EXTENSION_KEY}" <<'PY'
import json, os, re, stat, sys, zipfile
MAX_ZIP_BYTES = 25 * 1024 * 1024
MAX_EXTRACTED_BYTES = 25 * 1024 * 1024
zip_path, dest, pinned_key = sys.argv[1], sys.argv[2], sys.argv[3]
if os.path.getsize(zip_path) > MAX_ZIP_BYTES:
  raise SystemExit("ZIP exceeds size limit")
os.makedirs(dest, exist_ok=True)
total_extracted = 0
with zipfile.ZipFile(zip_path, "r") as zf:
  prefix = "my-browser-extension/"
  for info in zf.infolist():
    if not info.filename.startswith(prefix):
      raise SystemExit(f"Unexpected ZIP entry: {info.filename}")
    if stat.S_ISLNK(info.external_attr >> 16):
      raise SystemExit(f"Refusing symlink in ZIP: {info.filename}")
    rel = info.filename[len(prefix):]
    if not rel:
      continue
    if rel.startswith("/") or rel.startswith("\\") or ".." in rel.replace("\\", "/").split("/"):
      raise SystemExit(f"Unsafe ZIP entry: {info.filename}")
    target = os.path.abspath(os.path.join(dest, rel))
    if not target.startswith(os.path.abspath(dest) + os.sep):
      raise SystemExit(f"Escaped ZIP entry: {info.filename}")
    if info.is_dir():
      os.makedirs(target, exist_ok=True)
    else:
      os.makedirs(os.path.dirname(target), exist_ok=True)
      with zf.open(info, "r") as src, open(target, "wb") as dst:
        while True:
          chunk = src.read(65536)
          if not chunk:
            break
          total_extracted += len(chunk)
          if total_extracted > MAX_EXTRACTED_BYTES:
            raise SystemExit("Extracted archive exceeds size limit")
          dst.write(chunk)
manifest_path = os.path.join(dest, "manifest.json")
if not os.path.isfile(manifest_path):
  raise SystemExit("Extracted extension is missing manifest.json")
with open(manifest_path, "r", encoding="utf-8") as mf:
  manifest = json.load(mf)
if not isinstance(manifest, dict):
  raise SystemExit("Extracted manifest must be a JSON object")
if manifest.get("key") != pinned_key:
  raise SystemExit("Extracted manifest public key mismatch")
if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", str(manifest.get("version", ""))):
  raise SystemExit("Extracted manifest has invalid version")
PY

rm -rf "${EXT_DIR}.prev"
if [ -d "${EXT_DIR}" ]; then
  mv "${EXT_DIR}" "${EXT_DIR}.prev"
fi
mv "${tmp_dir}/stage" "${EXT_DIR}"
rm -rf "${EXT_DIR}.prev"

manifest_json="$(cat <<EOF
{
  "name": "${HOST_NAME}",
  "description": "My Browser auto-updater",
  "path": "${UPDATER_DIR}/my_browser_updater.py",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://${EXTENSION_ID}/"]
}
EOF
)"

while IFS= read -r host_dir; do
  parent="$(dirname "${host_dir}")"
  if [ -d "${parent}" ]; then
    mkdir -p "${host_dir}"
    printf '%s\n' "${manifest_json}" > "${host_dir}/${HOST_NAME}.json"
  fi
done < <(native_host_dirs)

default_dir="$(native_host_dirs | head -n 1)"
mkdir -p "${default_dir}"
printf '%s\n' "${manifest_json}" > "${default_dir}/${HOST_NAME}.json"

echo ""
echo "Installed My Browser + 1-click auto-updater!"
echo "One-time step:"
echo "  1. Open chrome://extensions"
echo "  2. Enable Developer mode (top-right)"
echo "  3. Click Load unpacked and select: ${EXT_DIR}"
echo ""
echo "After that, updates happen automatically (or click Update now in Options)."
echo "To remove later: curl -fsSL https://raw.githubusercontent.com/${REPO}/main/scripts/install-extension.sh | bash -s -- --uninstall"
