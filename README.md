# My Browser

Self-hosted, **$0 forever** Chrome Extension → CDP WebSocket relay with zero runtime npm dependencies.

Lets a remote AI agent on a runner drive **one logged-in tab** inside your real Chrome on a weak PC — no cookie exports, no Tailscale, no Node on your PC, and no third-party relay servers.

## Download the extension

**[Download `my-browser-extension.zip` (latest release)](https://github.com/Utkarshchaudhary009/my-browser/releases/latest/download/my-browser-extension.zip)**

![3-step install guide: download and unzip, load unpacked in chrome://extensions, pair once with 6-digit code](docs/install-steps.svg)

## Fast first-time setup (about 25 seconds)

1. Click the **Download** link above and unzip `my-browser-extension.zip` (it creates one clean `my-browser-extension` folder).
2. Open `chrome://extensions`, turn on **Developer mode** (top-right), click **Load unpacked**, and pick the `my-browser-extension` folder.
   - Pin **My Browser** to your toolbar (puzzle icon → pin).
3. Start your relay with pairing mode on:
   ```bash
   node relay/browser-relay.mjs --pair
   ```
   It prints a one-time **6-digit code** (like `482-910`, expires in 2 minutes).
4. Right-click **My Browser → Options**, type that **6-digit code** (leave default discovery URL or paste your `https://*.trycloudflare.com` relay URL), and click **Pair**.
   - Done — it swaps the code for a private device token and saves it in Chrome.

> **Using your own TubeLens runner with `BROWSER_RELAY_TOKEN`?** Open **Advanced connection settings** inside Options, paste your `BROWSER_RELAY_TOKEN`, and click **Save**. Both modes work side by side.

## 2-second daily usage

1. Click the **My Browser** toolbar icon to open the popup.
2. Click **Connect browser** (full browser access, default) or toggle **Full browser access** off and click **Share this tab** for single-tab mode.
   - Badge shows `...` amber while connecting, tab count / `ALL` / `ON` green when live, `↑` purple when an update is available, or `!` red on error.
3. Run CDP tooling on the runner:
   ```bash
   agent-browser --cdp 9222 snapshot
   ```
4. Click **Disconnect** / **Stop sharing** in the popup (or Chrome's **Cancel** banner) to disconnect instantly.

## Multi-user rooms & TV-style pairing

Multiple people or devices can share one relay process with complete isolation — each room has its own active tab, WebSocket, pending CDP commands, and paired device tokens.

Start in pairing mode (no pre-shared `BROWSER_RELAY_TOKEN` required):

```bash
node relay/browser-relay.mjs --pair
```

Loopback-only control endpoints (`127.0.0.1:9222`, **never** exposed through `cloudflared`):

| Endpoint | Purpose |
| --- | --- |
| `POST /pair/create` | Body `{"room":"alice"}` (default `"default"`). Returns a 2-minute single-use `XXX-XXX` pairing code. |
| `GET /rooms` | Lists rooms, whether an extension is connected, and the shared tab metadata (no tokens). |
| `POST /pair/revoke` | Body `{"room":"alice"}`. Revokes all paired device tokens for that room and disconnects it. |
| `/rooms/<room>/json/version` | Room-scoped CDP discovery. |
| `/rooms/<room>/json/list` | Room-scoped tab list. |
| `/rooms/<room>/devtools/browser/relay` | Room-scoped browser CDP WebSocket. |
| `/rooms/<room>/devtools/page/<targetId>` | Room-scoped page CDP WebSocket. |

Public tunneled endpoints (`:9223`, exposed via `cloudflared`):

| Endpoint | Purpose |
| --- | --- |
| `GET /healthz` | Returns `{"ok":true,"connected":<bool>}` (no room IDs, URLs, or secrets). |
| `POST /pair/exchange` | Body `{"code":"482-910"}`. Single-use, rate-limited (10/min), locks out after 5 wrong guesses, rejects `http(s)` browser origins. Returns `{token, room}`. |
| `WS /ext` | First JSON frame must be `{"type":"auth","token":"..."}` within 5 seconds; replies `{"type":"auth_ok","room":"..."}`. |

The unprefixed CDP routes (`/json/version`, `/json/list`, `/devtools/browser/relay`, `/devtools/page/<targetId>`) map to room `"default"`, so existing `agent-browser --cdp 9222` commands work unchanged.

## Security notes

- **Fail-closed startup:** `relay/browser-relay.mjs` refuses to start unless `BROWSER_RELAY_TOKEN` (≥16 chars, no leading/trailing spaces) **or** `--pair` / `RELAY_PAIR_MODE=1` is set.
- **No token in URLs:** auth is sent as the first WebSocket JSON frame and verified with SHA-256 + `crypto.timingSafeEqual`. Query-string tokens are ignored.
- **Safe 6-digit pairing:** codes expire in 2 minutes, are single-use, are compared via SHA-256 + `timingSafeEqual`, trigger a 60s cooldown after 5 wrong guesses (without deleting valid codes or letting new codes clear the cooldown), and are rate-limited to 10 requests/minute.
- **No accidental CI code leaks:** `scripts/start-relay.sh` in `RELAY_PAIR_MODE=1` does **not** print the live pairing code into Actions logs by default; mint a fresh code inside your private runner/agent session via `POST http://127.0.0.1:9222/pair/create` (or set `RELAY_PRINT_PAIR_CODE=1` only on private logs).
- **Strict host pinning:** the extension validates both discovery results and direct relay URLs against `https://*.trycloudflare.com` before exchanging codes, opening `wss://`, or sending tokens.
- **Loopback CDP & admin:** port `9222` (CDP, `/pair/create`, `/pair/revoke`, `/rooms`) binds strictly to `127.0.0.1` with `Host`/`Origin` checks and is never exposed through `cloudflared`.
- **Tab-scoped opt-in:** nothing leaves Chrome unless you click the icon on a tab; Chrome shows its native debugging banner with a one-click Cancel kill switch.
- **Single-tab `agent-browser` compatibility:** `Target.createTarget` reuses the shared tab (returning its `targetId` directly for `about:blank`/empty URLs, or forwarding `Page.navigate` for `http://`/`https://` URLs; other schemes are rejected).
- **Why not phone browsers:** mobile Chrome/Safari do not support the `chrome.debugger` extension API.

## Running on any runner

Requires Node 24+ and `cloudflared` (no `npm install`):

Solo token mode (existing TubeLens runner flow):

```bash
BROWSER_RELAY_TOKEN="..." \
TUNNEL_UPDATE_TOKEN="..." \
bash scripts/start-relay.sh
```

Pairing mode (no manual `BROWSER_RELAY_TOKEN` needed):

```bash
RELAY_PAIR_MODE=1 \
TUNNEL_UPDATE_TOKEN="..." \
bash scripts/start-relay.sh
```

Environment variables:
- `BROWSER_RELAY_TOKEN` (required unless `RELAY_PAIR_MODE=1`, ≥16 chars)
- `RELAY_PAIR_MODE` (set to `1` to enable passwordless startup with an initial 6-digit pairing code)
- `RELAY_EXT_PORT` (default `9223`, exposed via `cloudflared`)
- `RELAY_CDP_PORT` (default `9222`, loopback `127.0.0.1` only)

## What's new in v0.4.1

- **Popup layout fix:** fixed Chrome action popup collapsing to a thin scrollbar strip and tightened spacing so normal unpaired and live states open at `348px` cleanly without scrollbars.
- **New extension icons:** replaced the old `16`/`48`/`128` dark/green PNGs with transparent, anti-aliased icons matching the new My Browser mascot.
- **Reliable tab create/close:** handled `pendingUrl` on newly created tabs, deduped concurrent `chrome.debugger.attach()` calls, and prevented `tabs.onRemoved` from racing `Target.closeTarget`.
- **Accurate update errors:** popup footer now reports `update check failed` on error instead of `up to date`, and GitHub API `403`/`429` responses show a clear rate-limit message.
- **Automatic releases:** pushing or merging changes under `extension/` to `main` (or an unreleased `manifest.json` version) automatically tests, signs, and publishes a new GitHub Release.

## What's new in v0.4.0

- **Auto-reconnect:** retries automatically with backoff if the relay or tunnel drops, and stops cleanly when you click Disconnect/Cancel.
- **Browser identity:** persistent device/browser identity shown in the popup, options page, and relay pairing state (with inline rename).
- **Full browser access:** optional multi-tab control with OOPIF child sessions, dialogs, and bounded download filenames (toggleable in the UI).

## Auto-updater (v0.4.1)

Install once to enable signed, zero-effort updates:

- **macOS / Linux:**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/Utkarshchaudhary009/my-browser/main/scripts/install-extension.sh | bash
  ```
- **Windows (PowerShell):**
  ```powershell
  irm https://raw.githubusercontent.com/Utkarshchaudhary009/my-browser/main/scripts/install-extension.ps1 | iex
  ```

After loading the unpacked folder once in `chrome://extensions`:

- Checks for new releases automatically every **6 hours**.
- Auto-updates when idle (**on by default** — never interrupts an active shared tab).
- Trigger a manual check/install anytime with **Update now** in **Options**.
- Verifies release signatures and SHA-256 checksums before atomically swapping files.

### Signing key setup (maintainers)

The updater pins a repository RSA-2048 public key and refuses unsigned updates (`--require-signature` is enforced in [`.github/workflows/release.yml`](.github/workflows/release.yml)). To rotate keys:

1. Generate a new RSA-2048 signing keypair:
   ```bash
   node scripts/generate-update-keys.mjs
   ```
2. Pin the printed `PINNED_UPDATE_PUBLIC_KEY_B64` value in `updater/my_browser_updater.py` and `$PinnedPublicKeyB64` in `updater/my-browser-updater.ps1`.
3. Save the printed private key as the GitHub Actions secret `UPDATE_SIGNING_KEY` (never commit it).

## Development & releases

```bash
node --test relay/browser-relay.test.mjs extension/identity.test.mjs extension/reconnect.test.mjs extension/updater.test.mjs updater/updater.test.mjs
```

Merging or pushing changes under `extension/` (or an unreleased `extension/manifest.json` version) to `main` automatically runs [`.github/workflows/release.yml`](.github/workflows/release.yml): it runs tests and syntax checks, auto-increments the patch version if the current `manifest.json` version is already released, packages `my-browser-extension.zip`, generates `update.json` (signed with `UPDATE_SIGNING_KEY`), verifies the signature against the pinned RSA-2048 public key, and publishes a new GitHub Release. Pushing a `v*` tag (e.g. `v0.4.1`) or dispatching the workflow manually also works (tag must match `manifest.json`).
