# secmon — security monitor for the Mac mini

Alerts to Telegram only when something needs action. No LLM, no daily summary. Python stdlib (`/usr/bin/python3`) + one small root shell helper.

## Parts
| Part | Runs as | What |
|---|---|---|
| `so.chia.secmon` (LaunchAgent, every 5 min) | user | `secmon.py check`: collects, compares, alerts (straight to api.telegram.org with the bot token from `~/parent-ai/.env`) |
| `so.chia.secmon.actions` (LaunchAgent, always on, polls every 2 s) | user | Telegram button presses from `~/parent-ai/data/secmon/inbox` |
| `so.chia.secmon.root` (LaunchDaemon, optional, one-time `sudo`) | root | tcpdump SYN log (`/var/log/secmon/syn.log`: source MAC/IP → port, every inbound connection) + pf blocks (anchor `com.apple/secmon`, `/etc/pf.conf` untouched) |
| api `POST /secmon/action` + dead-man | Docker | the bot's signed presses → inbox file; ONE alert if `heartbeat.json` is >2 h old |
| bot `features/secmon.ts` | Docker | `sm:<act>:<token>` callbacks (owner chat + owner user only), `/secmon` status |
| nginx `servers/00-secmon-log.conf` | — | extra access log with Cloudflare client IP / Access email (tunnel requests), no query strings |
| mcp `[mcp-access] ok= cf=` log line | Docker | claude.ai connector calls (read with `docker logs`) |

## What alerts
- Access to watched services (SSH 22, nginx 80/443, SMB 445/139, API 3033, dashboard 3333, Dozzle 8080, TTS 5050, 8787, any newly LAN-bound port) from a device not in `baseline` (candidates included, labelled); a brain.chia.so login with an Access email not in `allowed_access_emails`.
- Any outside access 01:00–06:00 Israel time (baseline devices too, once per device per night); MCP calls at night, except the owner's claude.ai scheduled tasks: calls inside a `mcp_expected` window (local time, default Morning brief 03:30–04:45 — claude.ai starts it ~4 h before its 08:01 cron) whose every caller IP is in Anthropic's published range `160.79.104.0/21`, at most `mcp_expected_max` (100) of them, are only logged. secmon can't read the claude.ai schedule, so keep the windows in config in step with it; any other caller in the window still alerts.
- SSH login (`who`/`last`) from a device without `"ssh": true`; ≥10 SSH connections without a login in 15 min; ≥15 SYNs to 22 from one device; ≥6 sudo runs in 15 min.
- New LAN listener, new/changed LaunchAgent/Daemon, changed `authorized_keys`/sshd config, a credential file/dir turning group/world-readable. Removals are accepted silently.
- Request volume per device per 10 min > max(400, 5 × its own p95 over 7 days).
- The root helper or the button handler stopped.
Every alert is 4–5 short lines: the headline (emoji + what happened, e.g. `🔴 מכשיר לא מוכר ניגש ל-API`), `מי:` (known name or IP · owner · PTR · `✅ שירות מוכר`), `מה:` (service/port ×count · HH:MM Israel time), `למה:` (new device / night 01:00–06:00 / SSH not from the MacBook / load ×N of normal). Several alerts about the same device in one run are merged into ONE message (the most serious one leads, all reasons in `למה`, buttons cover all of them; 🔕 mutes all of them). Raw log lines only in 📄 פרטים.

Every IP in an alert and in 📄 פרטים says who it is (no LLM): LAN IPs (RFC1918, link-local, CGNAT, ULA) → the baseline/candidate name, else the router's DNS name + MAC vendor (from an optional local `~/.secmon/oui.txt`, IEEE or Wireshark format; a randomized MAC says so); public IPs → owner + ASN from Team Cymru's DNS (`origin.asn.cymru.com`, RDAP via rdap.org if no name) + reverse DNS, e.g. `160.79.104.10 · Anthropic, PBC (AS399358) · ✅ שירות מוכר: Anthropic` (an IP in a service's published `cidrs` is named from the range without a lookup — Anthropic's `160.79.104.0/21` is partly announced through Google AS396982, so the ASN alone says "Google LLC"; `known_services` in config: Anthropic, Cloudflare, Google, Apple, Telegram, GitHub by ASN or name; others show the country). Cached in `state/ipinfo.json` for 7 days (failures 1 h); each lookup ≤2 s, ≤15 s per run, a failure shows `unknown` and never holds an alert back.
Dedupe: same key once per 6 h (changes: re-sent every 24 h until accepted; night: once per night).

Without the root helper, access to the Docker ports is only seen as live connections at check time (lsof), so short API calls can be missed; nginx (80/443) and SSH logins are always seen. macOS hides sshd/sudo failure details from non-root, so spikes are counted from process starts.

## Buttons
✅ זה אני/מהימן — adds the device (MAC, or IPv4 if no MAC) to `baseline` (SSH alert → also `ssh: true`; night alert → mute this device for the night; Access → adds the email). ✅ תקין, אשר — accept a change into the baseline. 🔕 השתק — this alert for 24 h. ⛔ חסום 24ש — pf block of every IP known for the device (ARP/NDP + seen), SSH sessions from it killed; the Mac itself, the gateway and baseline/candidate devices need a second tap. 🔓 בטל חסימה. 📄 פרטים — recent events and raw log lines. Every block: `~/.secmon/state/blocks.jsonl` + `/var/log/secmon/actions.log`.

## Commands
```
~/.secmon/bin/secmon.py status | pause [hours] | resume | disable | enable
~/.secmon/bin/secmon.py trust <mac|ip> [name] | block <ip> [--force] | unblock <ip>
~/.secmon/bin/secmon.py simulate     # 4 TEST alerts (fake device merged with a load spike, night, SSH, new port); their buttons never block/trust for real
/usr/bin/python3 -m unittest packages/secmon/test_secmon.py
```
Install/update: `packages/secmon/install.sh` (user). Root helper: `sudo ~/.secmon/root/install-root.sh` (remove: `--uninstall`). Config: `~/.secmon/config.json`. State/log: `~/.secmon/state/`.
