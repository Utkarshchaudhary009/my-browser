# My Browser

Self-hosted Chrome Extension → CDP WebSocket relay with zero runtime npm dependencies.

Lets a remote AI agent on an ephemeral GitHub Actions runner drive **one tab** inside your real Chrome on a weak PC — with zero cookie exports, zero Tailscale, zero Node on your PC, and zero third-party relay servers.

## 15-second first-time setup

1. Generate a shared secret token:
   ```bash
   openssl rand -hex 32
   ```
2. Add it as a GitHub Actions secret named **`BROWSER_RELAY_TOKEN`** on the repo running your runner (e.g. `Utkarshchaudhary009/tubelens`).
3. Download/clone this repo on your PC, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the `extension/` folder.
4. Click **My Browser → Options**, keep the default discovery URL (`https://tubelens-neon.vercel.app/api/v1/tunnel-url?name=my-browser`), paste the same `BROWSER_RELAY_TOKEN`, and hit **Save**.

## 2-second daily usage

1. Open the logged-in tab you want the AI to use.
2. Click the **My Browser** icon:
   - `...` amber = discovering live runner and connecting
   - `ON` green = connected and sharing **this tab only**
   - `!` red = error (hover icon for reason)
3. Run CDP tooling on the runner:
   ```bash
   agent-browser --cdp 9222 snapshot
   ```
4. Click the icon again (or Chrome's **Cancel** banner) to disconnect instantly.

## Security notes

- **Fail-closed auth:** `relay/browser-relay.mjs` refuses to start if `BROWSER_RELAY_TOKEN` is missing or shorter than 16 chars.
- **No token in URLs:** auth is sent as the first WebSocket JSON frame (`{ "type": "auth", "token": "..." }`) within 5 seconds and verified with SHA-256 + `crypto.timingSafeEqual`. Query-string tokens are ignored.
- **Strict host pinning:** the extension validates the discovered URL against `https://*.trycloudflare.com` before opening `wss://` or sending the token.
- **Loopback CDP:** port `9222` binds strictly to `127.0.0.1` and is never exposed through `cloudflared`. Only port `9223` (`/ext` + `/healthz`) is tunneled.
- **Tab-scoped opt-in:** nothing leaves Chrome unless you click the icon on a tab; Chrome shows its native debugging banner with a one-click Cancel kill switch.
- **Why not phone browsers:** mobile Chrome/Safari do not support the `chrome.debugger` extension API.

## Running on any runner

Requires Node 24+ and `cloudflared` (no `npm install`):

```bash
BROWSER_RELAY_TOKEN="..." \
TUNNEL_UPDATE_TOKEN="..." \
bash scripts/start-relay.sh
```

Or run the relay directly:

```bash
BROWSER_RELAY_TOKEN="..." node relay/browser-relay.mjs
```

Environment variables:
- `BROWSER_RELAY_TOKEN` (required, ≥16 chars)
- `RELAY_EXT_PORT` (default `9223`, exposed via `cloudflared`)
- `RELAY_CDP_PORT` (default `9222`, loopback `127.0.0.1` only)

## Development

```bash
node --test relay/browser-relay.test.mjs
```
