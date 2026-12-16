#!/bin/bash
# One-time root setup of the security monitor's root helper (SYN logging + pf blocking).
#   sudo ~/.secmon/root/install-root.sh             install / update
#   sudo ~/.secmon/root/install-root.sh --uninstall  remove it, flush its pf rules, release pf
#
# It copies secmon-root.sh to /usr/local/sbin/secmon-root (root:wheel, 755 — NOT under /opt/homebrew,
# which is user-writable) and loads /Library/LaunchDaemons/so.chia.secmon.root.plist. Nothing else in the
# system is changed: /etc/pf.conf is not edited (rules live in the anchor com.apple/secmon).
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
LABEL=so.chia.secmon.root
PLIST=/Library/LaunchDaemons/$LABEL.plist
BIN=/usr/local/sbin/secmon-root
HERE="$(cd "$(dirname "$0")" && pwd)"
USER_NAME="${SUDO_USER:-}"
[ -n "$USER_NAME" ] && [ "$USER_NAME" != root ] || { echo "run as: sudo $0 (from your own account)"; exit 1; }
USER_HOME=$(dscl . -read "/Users/$USER_NAME" NFSHomeDirectory | awk '{print $2}')

if [ "${1:-}" = "--uninstall" ]; then
  launchctl bootout system/$LABEL 2>/dev/null || true
  rm -f "$PLIST" "$BIN"
  pfctl -q -a com.apple/secmon -F all 2>/dev/null || true
  if [ -s /var/log/secmon/pf.token ]; then pfctl -X "$(cat /var/log/secmon/pf.token)" >/dev/null 2>&1 || true; fi
  : > /var/log/secmon/pf.token 2>/dev/null || true
  : > /var/log/secmon/blocked.txt 2>/dev/null || true
  echo "secmon root helper removed (logs kept in /var/log/secmon)"
  exit 0
fi

install -d -o root -g wheel -m 755 /usr/local/sbin
install -o root -g wheel -m 755 "$HERE/secmon-root.sh" "$BIN"
install -d -o root -g wheel -m 755 /var/log/secmon

cat > "$PLIST.tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$BIN</string><string>$USER_HOME</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>Nice</key><integer>5</integer>
  <key>StandardOutPath</key><string>/var/log/secmon/daemon.log</string>
  <key>StandardErrorPath</key><string>/var/log/secmon/daemon.log</string>
</dict>
</plist>
EOF
chown root:wheel "$PLIST.tmp"; chmod 644 "$PLIST.tmp"; mv -f "$PLIST.tmp" "$PLIST"

launchctl bootout system/$LABEL 2>/dev/null || true
sleep 1
launchctl bootstrap system "$PLIST"
sleep 3
if launchctl print system/$LABEL >/dev/null 2>&1 && pgrep -f "tcpdump .*-e -tt" >/dev/null; then
  echo "secmon root helper running: SYN log /var/log/secmon/syn.log, blocks via pf anchor com.apple/secmon"
else
  echo "WARNING: helper did not start; see /var/log/secmon/daemon.log and actions.log"; exit 1
fi
