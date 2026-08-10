#!/usr/bin/env bash
# Starts Chrome with the DevTools Protocol open so agents can drive it.
#
# By default this uses a dedicated profile (~/.agent-console-chrome) rather than
# your everyday one. Chrome refuses to enable remote debugging on a profile that
# is already running, so reusing your main profile would mean quitting Chrome
# first — and pointing an agent at your primary session is a bigger blast radius
# than most tasks need. Log into whatever sites the agents need once in this
# profile; it persists.
#
#   ./scripts/chrome-debug.sh              # dedicated profile (recommended)
#   ./scripts/chrome-debug.sh --main       # your real profile (quit Chrome first)

set -euo pipefail

PORT="${BROWSER_CDP_PORT:-9222}"
PROFILE="${BROWSER_PROFILE_DIR:-$HOME/.agent-console-chrome}"

case "$(uname -s)" in
  Darwin) CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ;;
  *)      CHROME="$(command -v google-chrome || command -v chromium || true)" ;;
esac

if [ ! -x "$CHROME" ]; then
  echo "Could not find Chrome. Set CHROME=/path/to/chrome and re-run." >&2
  exit 1
fi

if curl -s -m 2 "http://localhost:$PORT/json/version" >/dev/null 2>&1; then
  echo "Chrome is already listening on port $PORT — nothing to do."
  exit 0
fi

ARGS=(--remote-debugging-port="$PORT" --no-first-run --no-default-browser-check)

if [ "${1:-}" = "--main" ]; then
  if pgrep -x "Google Chrome" >/dev/null 2>&1; then
    echo "Quit Chrome completely first, then re-run with --main." >&2
    exit 1
  fi
  echo "Using your main Chrome profile."
else
  mkdir -p "$PROFILE"
  ARGS+=(--user-data-dir="$PROFILE")
  echo "Using dedicated profile: $PROFILE"
  echo "Log into any sites the agents need once here; it persists."
fi

"$CHROME" "${ARGS[@]}" about:blank >/dev/null 2>&1 &

for _ in $(seq 1 20); do
  if curl -s -m 1 "http://localhost:$PORT/json/version" >/dev/null 2>&1; then
    echo "Chrome is ready on port $PORT. Agents with the browser tools can drive it now."
    exit 0
  fi
  sleep 0.5
done

echo "Chrome did not open the debugging port in time." >&2
exit 1
