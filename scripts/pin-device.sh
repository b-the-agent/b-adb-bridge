#!/usr/bin/env bash
# Pin the bridge to one physical phone.
#   scripts/pin-device.sh <SERIAL>
# Writes pinnedSerial into /etc/b-adb-bridge/config.json and installs a udev rule
# that gives that exact phone a stable /dev/android-phone symlink.
set -euo pipefail

SERIAL="${1:-}"
[ -n "$SERIAL" ] || { echo "usage: $0 <SERIAL>   (see: adb devices -l)" >&2; exit 2; }
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
CONFIG=/etc/b-adb-bridge/config.json

# 1. The serial must be a device the Pi can actually see right now.
ADB_OUT="$(adb devices -l || true)"
if ! grep -qE "^${SERIAL}[[:space:]]" <<<"$ADB_OUT"; then
  echo "Serial ${SERIAL} is not attached. Attached devices:" >&2
  sed 's/^/  /' <<<"$ADB_OUT" >&2
  exit 1
fi
STATE="$(grep -E "^${SERIAL}[[:space:]]" <<<"$ADB_OUT" | awk '{print $2}')"
echo "found ${SERIAL} state=${STATE}"
[ "$STATE" = "device" ] || echo "note: state is ${STATE}; authorize USB debugging on the phone before anything will answer."

# 2. Config: keep gates, replace the serial.
tmp="$(mktemp)"
jq --arg s "$SERIAL" '.pinnedSerial = $s' "$CONFIG" > "$tmp"
install -m 0644 "$tmp" "$CONFIG"
rm -f "$tmp"
echo "config: pinnedSerial=${SERIAL}"

# 3. udev rule by USB serial, so the phone keeps one stable node name.
VENDOR=""
for d in /sys/bus/usb/devices/*/; do
  if [ -r "${d}serial" ] && [ "$(cat "${d}serial" 2>/dev/null)" = "$SERIAL" ]; then
    VENDOR="$(cat "${d}idVendor" 2>/dev/null || true)"
    break
  fi
done

getent group plugdev >/dev/null || groupadd -r plugdev

if [ -n "$VENDOR" ]; then
  cat > /etc/udev/rules.d/51-b-adb-bridge.rules <<EOF
# b-adb-bridge: the one pinned phone gets a stable by-serial symlink.
SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTRS{idVendor}=="${VENDOR}", ATTRS{serial}=="${SERIAL}", MODE="0660", GROUP="plugdev", SYMLINK+="android-phone"
EOF
  udevadm control --reload-rules
  udevadm trigger --subsystem-match=usb
  echo "udev: /etc/udev/rules.d/51-b-adb-bridge.rules (idVendor ${VENDOR}, serial ${SERIAL})"
else
  echo "udev: could not read idVendor for ${SERIAL}; skipped the symlink rule." >&2
fi

systemctl restart adb-server mobile-mcp b-adb-bridge 2>/dev/null || true
echo "done. verify: systemctl status b-adb-bridge --no-pager"
