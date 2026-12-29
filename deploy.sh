#!/bin/bash
# Deploy services to Mac Mini via SSH
#
# Usage:
#   ./deploy.sh <service|all>
#
# Examples:
#   ./deploy.sh listener      # deploy only listener
#   ./deploy.sh api            # deploy only api
#   ./deploy.sh all            # deploy everything

set -e

SERVICE=$1
MAC_MINI="${MAC_MINI_HOST:-user@your-server.local}"
REMOTE_DIR="${MAC_MINI_DIR:-~/parent-ai}"

if [ -z "$SERVICE" ]; then
  echo "Usage: ./deploy.sh <service|all>"
  echo "Services: listener, api, telegram, cron, dashboard, tts, fetcher, mcp, all, browser-runner (host service, not in all)"
  exit 1
fi

# The browser runner runs on the host (launchd), not in Docker.
if [ "$SERVICE" = "browser-runner" ]; then
  echo "=== Deploying browser-runner (host) ==="
  rsync -a --delete --exclude node_modules packages/browser-runner/ "$MAC_MINI:parent-ai-runner/"
  # Claude's workspace: update the checked-in files, keep profile, downloads, db, env and log.
  rsync -a packages/browser-runner/agent/ "$MAC_MINI:browser-agent/"
  # Voice recordings: the engine runs next to the runner (record_voice / voice_job); its home is ~/.voice.
  ssh "$MAC_MINI" 'mkdir -p ~/parent-ai-runner/voice && mkdir -p -m 700 ~/.voice'
  rsync -a voiceover/tools/record.py "$MAC_MINI:parent-ai-runner/voice/record.py"
  ssh "$MAC_MINI" 'set -e
    export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH
    cd ~/parent-ai-runner && npm install --omit=dev --no-package-lock --no-audit --no-fund --silent
    mkdir -p ~/browser-agent/downloads ~/Library/LaunchAgents && mkdir -p -m 700 ~/.browser-runner
    sed "s|__HOME__|$HOME|g" launchd/so.chia.browser-runner.plist > ~/Library/LaunchAgents/so.chia.browser-runner.plist
    launchctl bootout gui/$(id -u)/so.chia.browser-runner 2>/dev/null || true
    for i in 1 2 3 4 5; do launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/so.chia.browser-runner.plist 2>/dev/null && break; sleep 2; done
    launchctl print gui/$(id -u)/so.chia.browser-runner >/dev/null 2>&1 || echo "  ERROR: browser-runner did not start"
    [ -f ~/.browser-runner/runner.env ] || echo "  NOTE: ~/.browser-runner/runner.env is missing — see packages/browser-runner/README.md"'
  echo "  browser-runner deployed!"
  exit 0
fi

if [ "$SERVICE" = "all" ]; then
  SERVICES="listener api telegram cron dashboard tts fetcher mcp"
else
  SERVICES="$SERVICE"
fi

for SVC in $SERVICES; do
  echo ""
  echo "=== Deploying $SVC ==="

  echo "  Building parent-ai-$SVC..."
  docker build -t "parent-ai-$SVC" -f "packages/$SVC/Dockerfile" .

  echo "  Pushing to Mac Mini..."
  docker save "parent-ai-$SVC" | ssh "$MAC_MINI" "/usr/local/bin/docker load"

  echo "  Restarting $SVC on Mac Mini..."
  ssh "$MAC_MINI" "cd $REMOTE_DIR && /usr/local/bin/docker compose up -d $SVC"

  echo "  $SVC deployed!"
done

echo ""
echo "=== Done! ==="
