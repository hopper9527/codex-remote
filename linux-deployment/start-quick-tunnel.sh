#!/usr/bin/env bash
# Cloudflare quick tunnel front door for the HAPI phone remote control.
# Publishes 127.0.0.1:3016 on a trusted HTTPS origin, records that origin, and
# restarts the dependent loopback services when the origin changes.
set -euo pipefail

HAPI_PHONE="${HAPI_PHONE_ROOT:-$HOME/.local/share/hapi-phone}"
CF_BIN="${HAPI_CLOUDFLARED:-$HOME/.local/bin/cloudflared}"
TARGET_PORT="${HAPI_TUNNEL_TARGET_PORT:-3016}"
LOG_DIR="$HAPI_PHONE/logs"
CF_LOG="$LOG_DIR/cloudflared.log"
STATE_DIR="$HAPI_PHONE/private"
STATE_FILE="$STATE_DIR/public-origin.txt"
ENV_FILE="${HAPI_PHONE_ENV_FILE:-$HOME/.config/hapi-phone/public-origin.env}"

mkdir -p "$LOG_DIR" "$STATE_DIR" "$(dirname "$ENV_FILE")"
chmod 700 "$STATE_DIR" 2>/dev/null || true

: > "$CF_LOG"

"$CF_BIN" tunnel --no-autoupdate --loglevel info --logfile "$CF_LOG" \
  --url "http://127.0.0.1:$TARGET_PORT" &
CF_PID=$!

cleanup() {
  kill "$CF_PID" 2>/dev/null || true
  wait "$CF_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

ORIGIN=""
for _ in $(seq 1 120); do
  ORIGIN=$(grep -aoE 'https://[a-z0-9-]+\.trycloudflare\.com' "$CF_LOG" 2>/dev/null | head -n 1 || true)
  [ -n "$ORIGIN" ] && break
  kill -0 "$CF_PID" 2>/dev/null || break
  sleep 1
done

if [ -z "$ORIGIN" ]; then
  echo "cloudflared did not publish a quick tunnel origin" >&2
  exit 1
fi

PREV=""
if [ -s "$STATE_FILE" ]; then PREV=$(head -n 1 "$STATE_FILE"); fi

# Update the private phone binding note too. Otherwise a tunnel restart leaves
# users copying yesterday's address even though the services use the new one.
python3 "$(dirname -- "${BASH_SOURCE[0]}")/publish-phone-origin.py" "$ORIGIN" \
  --state-dir "$STATE_DIR" --environment-file "$ENV_FILE" >/dev/null

if [ "$PREV" != "$ORIGIN" ]; then
  echo "public origin: $ORIGIN (previous: ${PREV:-none})"
  systemctl --user --no-block restart \
    hapi-phone-hub.service hapi-phone-proxy.service hapi-phone-desktop.service
else
  echo "public origin unchanged: $ORIGIN"
fi

# Keep the tunnel in the foreground. If it exits, systemd restarts this unit,
# a fresh origin is published and dependent services are restarted.
wait "$CF_PID"
exit $?
