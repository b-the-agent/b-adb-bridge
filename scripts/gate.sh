#!/usr/bin/env bash
# Turn the three gates on or off. Local only: a token holder cannot flip these.
#   scripts/gate.sh screenshot|ui|crash on|off
#   scripts/gate.sh status
set -euo pipefail

CONFIG=/etc/b-adb-bridge/config.json
KEY_FOR() {
  case "$1" in
    screenshot) echo screenshot ;;
    ui|uicontrol) echo uiControl ;;
    crash|crashdumps) echo crashDumps ;;
    *) echo "" ;;
  esac
}

if [ "${1:-status}" = "status" ] || [ $# -eq 0 ]; then
  jq -c '.gates' "$CONFIG"
  echo "allowed packages: $(jq -c '.packages' /etc/b-adb-bridge/allowed-packages.json)"
  exit 0
fi

KEY="$(KEY_FOR "$1")"
VAL="${2:-}"
[ -n "$KEY" ] || { echo "usage: $0 screenshot|ui|crash on|off" >&2; exit 2; }
case "$VAL" in
  on|true) BOOL=true ;;
  off|false) BOOL=false ;;
  *) echo "usage: $0 $1 on|off" >&2; exit 2 ;;
esac

tmp="$(mktemp)"
jq --argjson v "$BOOL" ".gates.${KEY} = \$v" "$CONFIG" > "$tmp"
install -m 0644 "$tmp" "$CONFIG"
rm -f "$tmp"
systemctl restart b-adb-bridge
sleep 1
echo "gates now: $(jq -c '.gates' "$CONFIG")"
systemctl is-active b-adb-bridge
