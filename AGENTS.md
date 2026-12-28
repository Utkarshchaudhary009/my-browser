# AGENTS.md

Self-hosted Chrome Extension (`extension/`) to CDP WebSocket relay (`relay/browser-relay.mjs`) with zero runtime npm dependencies.

## Toolchain & Commands
- Zero npm dependencies; target Node 24+ built-ins only (`bun` is not guaranteed on runners).
- Verify: `node --test relay/browser-relay.test.mjs`, `node --check extension/background.js`, `node --check extension/options.js`, `bash -n scripts/start-relay.sh`.

## Key Pointers
- `relay/browser-relay.mjs` exposes `:9223` (`/ext` + `/healthz`) for `cloudflared` and `:9222` strictly on `127.0.0.1` for local CDP callers.
- `extension/` is MV3 with minimal permissions (`debugger`, `activeTab`, `storage`, `alarms`); keep `host_permissions` pinned to `tubelens-neon.vercel.app` and `*.trycloudflare.com`.
- `scripts/start-relay.sh` is the fail-open GitHub Actions launcher; `Utkarshchaudhary009/tubelens` `.github/workflows/remote-t3.yml` pins a commit SHA via `MY_BROWSER_REF` (bump that SHA when changing `relay/` or `scripts/`).

## Hard Guardrails
- `BROWSER_RELAY_TOKEN` is fail-closed (>=16 chars, no leading/trailing spaces). Send only in the first WebSocket frame (`{ type: "auth", token }`), never in URL query strings, logs, or the public TubeLens `my-browser` tunnel slot.
- Never bind `:9222` to a non-loopback interface or remove loopback `Host`/`Origin` checks.
- Keep `socket.on("end")` cleanup on upgraded HTTP sockets (`allowHalfOpen` leaves raw TCP disconnects open otherwise).
- Never commit `.env` files or real tokens.

## Babysit and merge
- Use the `babysit-pr` skill with a subagent. Act only on checks/comments newer
  than the last push; verify every bot finding against the code; fix real
  issues; resolve false positives with a written reason.
- Rebase when behind. Keep the PR small.
- Merge when required checks are green and findings are resolved. Ask if the
  gate cannot pass.

## Rules

- Find the simplest solution: take the shortest path that works, not the
  cleverest one.
- A repeated agent mistake becomes a lint rule, type, or test. Prose last.
- The author never approves its own work; review is read-only.
- No comments, except one that links an upstream issue/RFC URL. Enforce this
  with a lint rule once the scaffold exists.
- Minimal dependencies. UI needs loading, empty, error, and mobile states.
