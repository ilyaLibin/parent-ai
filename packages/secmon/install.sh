#!/bin/bash
# Install / update the user half of the security monitor (no sudo):
#   ~/.secmon/bin/secmon.py, ~/.secmon/root/* (for the one-time sudo step), ~/.secmon/config.json (only if missing),
#   LaunchAgents so.chia.secmon (checks every 5 min) + so.chia.secmon.actions (Telegram buttons),
#   the nginx log snippet (servers/00-secmon-log.conf, checked with nginx -t before reload), and a silent baseline.
# Options: --no-nginx, --no-init (keep the current baseline).
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin
HERE="$(cd "$(dirname "$0")" && pwd)"
S="$HOME/.secmon"
UID_=$(id -u)
NGINX=1; INIT=1
for a in "$@"; do case "$a" in --no-nginx) NGINX=0;; --no-init) INIT=0;; esac; done

umask 077
mkdir -p "$S/bin" "$S/root" "$S/state" "$S/spool"
chmod 700 "$S" "$S/bin" "$S/root" "$S/state" "$S/spool"
install -m 700 "$HERE/secmon.py" "$S/bin/secmon.py"
install -m 700 "$HERE/root/secmon-root.sh" "$HERE/root/install-root.sh" "$S/root/"
[ -f "$S/config.json" ] || install -m 600 "$HERE/config.initial.json" "$S/config.json"
mkdir -p "$HOME/parent-ai/data/secmon/inbox"

if [ $NGINX = 1 ] && [ -d /opt/homebrew/etc/nginx/servers ]; then
  CONF=/opt/homebrew/etc/nginx/servers/00-secmon-log.conf
  if ! cmp -s "$HERE/nginx/00-secmon-log.conf" "$CONF" 2>/dev/null; then
    cp "$HERE/nginx/00-secmon-log.conf" "$CONF"; chmod 644 "$CONF"
    if nginx -t >/dev/null 2>&1; then nginx -s reload && echo "nginx: secmon log added"
    else rm -f "$CONF"; echo "nginx -t failed with the secmon log snippet: removed it, nginx untouched"; fi
  fi
fi

[ $INIT = 1 ] && /usr/bin/python3 "$S/bin/secmon.py" init

for L in so.chia.secmon so.chia.secmon.actions; do
  sed "s|__HOME__|$HOME|g" "$HERE/launchd/$L.plist" > "$HOME/Library/LaunchAgents/$L.plist"
  launchctl bootout "gui/$UID_/$L" 2>/dev/null || true
  for i in 1 2 3 4 5; do launchctl bootstrap "gui/$UID_" "$HOME/Library/LaunchAgents/$L.plist" 2>/dev/null && break; sleep 1; done
done
# the new plists are ours: accept them into the baseline
[ $INIT = 1 ] && /usr/bin/python3 "$S/bin/secmon.py" init >/dev/null
/usr/bin/python3 "$S/bin/secmon.py" status
