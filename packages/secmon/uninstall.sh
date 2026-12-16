#!/bin/bash
# Remove the user half of the monitor (keeps ~/.secmon/config.json and state). The root half: sudo ~/.secmon/root/install-root.sh --uninstall
set -u
UID_=$(id -u)
/usr/bin/python3 "$HOME/.secmon/bin/secmon.py" disable 2>/dev/null
for L in so.chia.secmon so.chia.secmon.actions; do launchctl bootout "gui/$UID_/$L" 2>/dev/null; rm -f "$HOME/Library/LaunchAgents/$L.plist"; done
rm -f /opt/homebrew/etc/nginx/servers/00-secmon-log.conf && /opt/homebrew/bin/nginx -t >/dev/null 2>&1 && /opt/homebrew/bin/nginx -s reload
echo "secmon user agents removed"
