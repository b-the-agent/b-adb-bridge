#!/usr/bin/env bash
# Rotate the client bearer token. The new value is printed once, to this terminal.
# It is never written to journald, the repo, or a log file.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

UNMASK=0
[ "${1:-}" = "--show" ] && UNMASK=1

openssl rand -hex 32 > /etc/b-adb-bridge/token
chown root:root /etc/b-adb-bridge/token
chmod 600 /etc/b-adb-bridge/token
systemctl restart b-adb-bridge
sleep 1
systemctl is-active b-adb-bridge

if [ "$UNMASK" = "1" ]; then
  echo "new client token (shown once): $(cat /etc/b-adb-bridge/token)"
else
  echo "client token rotated at /etc/b-adb-bridge/token (0600 root:root)."
  echo "read it with: sudo cat /etc/b-adb-bridge/token   # or rerun with --show"
fi
