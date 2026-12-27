#!/bin/bash
# Installs the laptop relay as a launchd user agent, so chats can run
# whether or not a terminal is open. `npm run dev` dies with its terminal; this
# does not, and launchd restarts it if it crashes.
#
#   bash orchestrator/scripts/install-service.sh          install and start
#   bash orchestrator/scripts/install-service.sh --remove uninstall
set -euo pipefail

LABEL="com.agentconsole.orchestrator"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LOG_DIR="$HOME/Library/Logs/agent-console"

if [[ "${1:-}" == "--remove" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL"
  exit 0
fi

# launchd starts processes with a near-empty PATH, so every binary the agents
# shell out to — node via nvm, Codex/Claude/OpenCode, git, aws — has to be found now and pinned
# into the plist. A PATH that works in your shell is not in scope here.
NODE_BIN="$(dirname "$(command -v node)")"
CODEX_BIN="$(command -v codex 2>/dev/null || true)"
CLAUDE_BIN="$(command -v claude 2>/dev/null || true)"
OPENCODE_BIN="$(command -v opencode 2>/dev/null || true)"
CLI_PATH=""
if [[ -n "$CODEX_BIN" ]]; then CLI_PATH="$(dirname "$CODEX_BIN")"; fi
if [[ -n "$CLAUDE_BIN" ]]; then CLI_PATH="$CLI_PATH:$(dirname "$CLAUDE_BIN")"; fi
if [[ -n "$OPENCODE_BIN" ]]; then CLI_PATH="$CLI_PATH:$(dirname "$OPENCODE_BIN")"; fi
PATH_VALUE="$NODE_BIN:$CLI_PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

echo "Building..."
npm run build >/dev/null
mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN/node</string>
    <string>$REPO/orchestrator/dist/index.js</string>
  </array>
  <key>WorkingDirectory</key><string>$REPO/orchestrator</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PATH_VALUE</string>
    <key>HOME</key><string>$HOME</string>
    <key>NODE_ENV</key><string>production</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$LOG_DIR/orchestrator.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/orchestrator.err.log</string>
</dict>
</plist>
PLIST_EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

echo "Installed $LABEL"
echo "  logs:    $LOG_DIR/orchestrator.log"
echo "  status:  launchctl print gui/$(id -u)/$LABEL | head -20"
echo "  restart: launchctl kickstart -k gui/$(id -u)/$LABEL"
echo "  remove:  bash orchestrator/scripts/install-service.sh --remove"
echo
echo "Note: rebuild and restart after changing orchestrator code —"
echo "  npm run build && launchctl kickstart -k gui/$(id -u)/$LABEL"
