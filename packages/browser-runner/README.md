# browser-runner

Host-side service on the Mac mini (not Docker): keeps the agent's Chrome running, runs
browser tasks with `claude -p` on the owner's Claude subscription, serves the phone live view
at `/browser/`, and exposes an API for the bot and api containers. See
`docs/superpowers/specs/2026-12-04-browser-agent-design.md`.

- Code: `~/parent-ai-runner`
- Claude's workspace (its working directory): `~/browser-agent` — `CLAUDE.md`, `.mcp.json`, `bin/`, `downloads/` only
- Runner state, never visible to Claude (it has no Read tool, and the files live outside its folder):
  `~/.browser-runner` — `runner.env`, `runner.db`, `runner.log`, `chrome-profile/`
- Ports: API + viewer `127.0.0.1:3060`; Chrome DevTools: no TCP port (`--remote-debugging-pipe`); clients go through the runner's token-protected proxy on `127.0.0.1:<random port>` (see `src/cdp-proxy.ts`)
- Needs Node ≥ 23.6 (`/opt/homebrew/bin/node`), Google Chrome, Claude Code at `~/.local/bin/claude`.
- Deploy: `MAC_MINI_HOST=ilyalibin@brain.local ./deploy.sh browser-runner` (not part of `all`).

## One-time setup on the Mac mini

1. **Claude login token** (in a terminal on the Mac mini, e.g. over Screen Sharing — it opens a browser):
   ```bash
   ~/.local/bin/claude setup-token
   ```
2. **`~/.browser-runner/runner.env`** (mode 600), with the token from step 1 and a new random runner token:
   ```bash
   mkdir -p -m 700 ~/.browser-runner && umask 077 && cat > ~/.browser-runner/runner.env <<'X'
   CLAUDE_CODE_OAUTH_TOKEN=<token from step 1>
   BROWSER_RUNNER_TOKEN=<openssl rand -hex 32>
   X
   ```
3. **Server `.env`** (`~/parent-ai/.env`, read by the api and telegram containers — don't edit the compose file):
   ```
   BROWSER_RUNNER_URL=http://host.docker.internal:3060
   BROWSER_RUNNER_TOKEN=<same runner token>
   ```
   then `docker compose up -d api telegram`.
4. **nginx** — in both `server` blocks of `/opt/homebrew/etc/nginx/nginx.conf`, next to `location /logs/`:
   ```nginx
   location /browser/ {
       proxy_pass http://127.0.0.1:3060;
       proxy_http_version 1.1;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection "upgrade";
       proxy_read_timeout 1h;
   }
   ```
   then `nginx -t && nginx -s reload`.

## Optional settings (runner.env)

- `DEV_REPO` — the repo Claude Code sessions from the MCP server branch from (default `~/Dev/parent-ai`; needs an `origin` it can push to).
- `DEV_DATA_DIR` — the live data folder those sessions may use (default `~/parent-ai/data`; `off` to keep them out).
- `DEV_PARALLEL` — how many of those sessions run at once (default 4, 1–16; the rest queue).

## Checks

```bash
tail -f ~/.browser-runner/runner.log
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3060/tasks?active=1
```

When the Claude token expires the bot says "החיבור של Claude פג" — repeat steps 1–2 and
`launchctl kickstart -k gui/$(id -u)/so.chia.browser-runner`.
