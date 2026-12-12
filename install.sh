#!/usr/bin/env bash
# b-adb-bridge installer. Idempotent. Run as root on the pi.
#   git clone https://github.com/b-the-agent/b-adb-bridge /opt/b-adb-bridge
#   cd /opt/b-adb-bridge && sudo ./install.sh
set -euo pipefail

install -d -m 0755 /opt/b-adb-bridge
install -d -m 0750 /etc/b-adb-bridge
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "== apt packages =="
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq android-tools-adb android-tools-fastboot curl ca-certificates gnupg jq usbutils openssl >/dev/null

echo "== node 22 (NodeSource) =="
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update -qq
  apt-get install -y -qq nodejs >/dev/null
fi
node --version

echo "== npm deps (pinned) =="
cd "$HERE"
npm install --no-audit --no-fund --save-exact @mobilenext/mobile-mcp@1.0.21 >/dev/null
node -e "process.stdout.write('mobile-mcp ' + require('$HERE/node_modules/@mobilenext/mobile-mcp/package.json').version + '\n')"

echo "== tokens =="
if [ ! -s /etc/b-adb-bridge/token ]; then
  openssl rand -hex 32 > /etc/b-adb-bridge/token
fi
chown root:root /etc/b-adb-bridge/token
chmod 600 /etc/b-adb-bridge/token

if [ ! -s /etc/b-adb-bridge/upstream-token ]; then
  openssl rand -hex 32 > /etc/b-adb-bridge/upstream-token
fi
chown root:root /etc/b-adb-bridge/upstream-token
chmod 600 /etc/b-adb-bridge/upstream-token

# mobile-mcp's own listener gets a secret on the command line's env, never argv.
umask 077
printf 'MOBILEMCP_AUTH=%s\n' "$(cat /etc/b-adb-bridge/upstream-token)" > /etc/b-adb-bridge/mcp.env
chown root:root /etc/b-adb-bridge/mcp.env
chmod 600 /etc/b-adb-bridge/mcp.env
umask 022

echo "== config files (only if missing) =="
[ -s /etc/b-adb-bridge/config.json ] || install -m 0644 "$HERE/config/config.example.json" /etc/b-adb-bridge/config.json
[ -s /etc/b-adb-bridge/allowed-packages.json ] || install -m 0644 "$HERE/config/allowed-packages.example.json" /etc/b-adb-bridge/allowed-packages.json

echo "== systemd units =="
install -m 0644 "$HERE/systemd/adb-server.service" /etc/systemd/system/adb-server.service
install -m 0644 "$HERE/systemd/mobile-mcp.service" /etc/systemd/system/mobile-mcp.service
install -m 0644 "$HERE/systemd/b-adb-bridge.service" /etc/systemd/system/b-adb-bridge.service
systemctl daemon-reload
systemctl enable --now adb-server.service >/dev/null 2>&1 || true
systemctl enable mobile-mcp.service b-adb-bridge.service >/dev/null 2>&1 || true

echo
echo "Installed. Next:"
echo "  1. adb devices -l                       # plug the phone in first"
echo "  2. $HERE/scripts/pin-device.sh <SERIAL> # pins the serial + udev rule"
echo "  3. systemctl restart mobile-mcp b-adb-bridge"
echo "Token lives at /etc/b-adb-bridge/token (0600 root:root) and is never printed by this script."
