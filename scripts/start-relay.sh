#!/usr/bin/env bash
set -euo pipefail

# Reusable fail-open launcher for GitHub Actions runners.
# Starts the loopback-only CDP relay (:9222) + extension WebSocket (:9223),
# exposes :9223 via a Cloudflare quick tunnel, and publishes the bare
# https://<host>.trycloudflare.com URL to the TubeLens `my-browser` slot.

SLOT_NAME="${RELAY_SLOT_NAME:-my-browser}"
EXT_PORT="${RELAY_EXT_PORT:-9223}"
CDP_PORT="${RELAY_CDP_PORT:-9222}"
PUBLISH_URL="${RELAY_PUBLISH_URL:-https://tubelens-neon.vercel.app/api/v1/tunnel-url}"
STATE_DIR="${RELAY_STATE_DIR:-/tmp/my-browser}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELAY_SCRIPT="${RELAY_SCRIPT:-${SCRIPT_DIR}/../relay/browser-relay.mjs}"

PAIR_MODE="${RELAY_PAIR_MODE:-0}"

if [ -z "${BROWSER_RELAY_TOKEN:-}" ] && [ "$PAIR_MODE" != "1" ]; then
  echo "BROWSER_RELAY_TOKEN is not set (and RELAY_PAIR_MODE!=1); skipping my-browser relay startup (fail-open)."
  exit 0
fi

if [ -n "${BROWSER_RELAY_TOKEN:-}" ]; then
  echo "::add-mask::${BROWSER_RELAY_TOKEN}"
  if [ "${#BROWSER_RELAY_TOKEN}" -lt 16 ]; then
    echo "::warning::BROWSER_RELAY_TOKEN is shorter than 16 chars; skipping my-browser relay (fail-open)."
    exit 0
  fi
else
  unset BROWSER_RELAY_TOKEN
fi

if ! command -v node >/dev/null 2>&1; then
  echo "::warning::node is not installed; skipping my-browser relay (fail-open)."
  exit 0
fi

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "::warning::cloudflared is not installed; skipping my-browser relay (fail-open)."
  exit 0
fi

mkdir -p "$STATE_DIR"
: > "${STATE_DIR}/relay.log"
: > "${STATE_DIR}/cloudflared.log"

if [ -s "${STATE_DIR}/relay.pid" ]; then
  OLD_PID="$(cat "${STATE_DIR}/relay.pid" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill -TERM "$OLD_PID" 2>/dev/null || true
    sleep 0.5
  fi
fi

if curl -sf --max-time 1 "http://127.0.0.1:${EXT_PORT}/healthz" >/dev/null 2>&1; then
  echo "::warning::port ${EXT_PORT} is already in use; skipping duplicate my-browser relay start (fail-open)."
  exit 0
fi

RELAY_ARGS=()
if [ "$PAIR_MODE" = "1" ]; then
  RELAY_ARGS+=(--pair)
fi

RELAY_EXT_PORT="$EXT_PORT" RELAY_CDP_PORT="$CDP_PORT" \
  nohup node "$RELAY_SCRIPT" "${RELAY_ARGS[@]}" > "${STATE_DIR}/relay.log" 2>&1 &
RELAY_PID=$!
echo "$RELAY_PID" > "${STATE_DIR}/relay.pid"

READY=0
for _ in $(seq 1 20); do
  if ! kill -0 "$RELAY_PID" 2>/dev/null; then
    break
  fi
  if curl -sf --max-time 2 "http://127.0.0.1:${EXT_PORT}/healthz" >/dev/null 2>&1; then
    if kill -0 "$RELAY_PID" 2>/dev/null; then
      READY=1
    fi
    break
  fi
  sleep 0.5
done

if [ "$READY" -ne 1 ]; then
  echo "::warning::my-browser relay failed health check (fail-open)."
  cat "${STATE_DIR}/relay.log" || true
  kill -TERM "$RELAY_PID" 2>/dev/null || true
  exit 0
fi

nohup cloudflared tunnel --url "http://127.0.0.1:${EXT_PORT}" --no-autoupdate \
  > "${STATE_DIR}/cloudflared.log" 2>&1 &
CF_PID=$!
echo "$CF_PID" > "${STATE_DIR}/cloudflared.pid"

TUNNEL_HOST=""
for _ in $(seq 1 40); do
  if ! kill -0 "$CF_PID" 2>/dev/null; then
    break
  fi
  TUNNEL_HOST="$(grep -oE 'https://[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.trycloudflare\.com' "${STATE_DIR}/cloudflared.log" | grep -viE '^https://api\.trycloudflare\.com$' | head -n 1 || true)"
  if [ -n "$TUNNEL_HOST" ]; then
    break
  fi
  sleep 1
done

if [ -z "$TUNNEL_HOST" ]; then
  echo "::warning::cloudflared failed to publish a my-browser tunnel URL (fail-open)."
  kill -TERM "$CF_PID" "$RELAY_PID" 2>/dev/null || true
  exit 0
fi

echo "my-browser relay ready: cdp=127.0.0.1:${CDP_PORT} tunnel=${TUNNEL_HOST}"
if [ "$PAIR_MODE" = "1" ]; then
  if [ "${RELAY_PRINT_PAIR_CODE:-0}" = "1" ]; then
    grep 'pairing code:' "${STATE_DIR}/relay.log" || true
  else
    echo "pairing mode active: mint a fresh code locally via POST http://127.0.0.1:${CDP_PORT}/pair/create"
  fi
fi

if [ -z "${TUNNEL_UPDATE_TOKEN:-}" ]; then
  echo "TUNNEL_UPDATE_TOKEN not set; skipping slot publish (fail-open)."
  exit 0
fi

echo "::add-mask::${TUNNEL_UPDATE_TOKEN}"
RUN_ID="${GITHUB_RUN_ID:-manual}"
BODY="$(node -e 'console.log(JSON.stringify({name: process.argv[1], url: process.argv[2], runId: process.argv[3]}))' "$SLOT_NAME" "$TUNNEL_HOST" "$RUN_ID")"
HTTP_CODE="$(printf 'Authorization: Bearer %s\n' "$TUNNEL_UPDATE_TOKEN" | curl -s -o "${STATE_DIR}/publish.json" -w "%{http_code}" --max-time 20 \
  -X POST "$PUBLISH_URL" \
  -H @- \
  -H "Content-Type: application/json" \
  -d "$BODY" || true)"
rm -f "${STATE_DIR}/publish.json"
echo "Published slot=${SLOT_NAME} http_code=${HTTP_CODE}"
