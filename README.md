# b-adb-bridge

A private Android bridge on the LAN: phone over USB into the pi, one pinned device,
token-gated Streamable HTTP MCP on loopback, reachable only through an SSH tunnel.

```
phone --USB--> adb server 127.0.0.1:5037
                     |
             @mobilenext/mobile-mcp 1.0.21   127.0.0.1:3000/mcp  (internal token)
                     |
             gateway (this repo)             127.0.0.1:8787/mcp  (client token, pin, gates)
                     |
        ssh -L 8787:127.0.0.1:8787  <agent host>
```

Nothing listens on a LAN address. No arbitrary shell, no free file access, no app installs.

## What the gateway does that plain mobile-mcp does not

- **Bearer token** on every request; wrong or missing gives HTTP 401 before anything else runs.
- **Serial pin.** `config.json` -> `pinnedSerial`. Any tool call that names another device is
  refused; calls that omit `device` get the pinned serial injected. A different phone plugged in
  makes the service refuse to serve (exit 78 at startup, 503 while locked).
- **Gates.** Screenshots, UI control and crash dumps are off until turned on locally.
  A token holder cannot turn them on.
- **Two narrow extra tools:** `bridge_device_status` and `bridge_logcat`
  (one allow-listed package, max 300 lines, 64KB cap, fixed `logcat -d -t N --pid <pid>`).
- **Fail-closed tool list.** `mobile_install_app`, `mobile_uninstall_app`, `mobile_clear_app_data`,
  `mobile_clipboard`, `mobile_set_location`, screen recording, cloud/remote-device tools and
  `get_more_tools` are never exposed.

## Install (on the pi)

```bash
git clone https://github.com/b-the-agent/b-adb-bridge /opt/b-adb-bridge
cd /opt/b-adb-bridge && sudo ./install.sh
sudo adb devices -l                        # with the phone plugged in
sudo ./scripts/pin-device.sh <SERIAL>      # pins the serial, writes the udev rule
```

`install.sh` installs `android-tools-adb` (Debian 1:34.0.5), Node 22 from NodeSource,
`@mobilenext/mobile-mcp@1.0.21` into `/opt/b-adb-bridge/node_modules`, generates both tokens,
and installs the three units.

The phone must have **Developer options -> USB debugging** on, then accept
**"Allow USB debugging?"** (tick "Always allow from this computer").
Until then `adb devices` shows `unauthorized` and every tool call says so.

Tokens, both 0600 root:root, neither in the repo:

| file | what |
|---|---|
| `/etc/b-adb-bridge/token` | client bearer token; this is what agents use |
| `/etc/b-adb-bridge/upstream-token` + `mcp.env` | mobile-mcp's own secret, box-local only |

## Services

```bash
systemctl status adb-server mobile-mcp b-adb-bridge --no-pager
journalctl -u b-adb-bridge -f          # no tokens or message bodies are ever logged
systemctl restart b-adb-bridge
```

`adb-server` runs `adb -L tcp:127.0.0.1:5037 nodaemon server` (never `-a`).

## Client: SSH tunnel from an agent host

```bash
ssh -N -L 8787:127.0.0.1:8787 root@192.168.0.42
```

Then point the MCP client at `http://127.0.0.1:8787/mcp` with the bearer token, e.g. Claude Code:

```bash
claude mcp add --transport http phone http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer $(ssh root@192.168.0.42 cat /etc/b-adb-bridge/token)"
```

or a plain JSON client:

```json
{
  "mcpServers": {
    "phone": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

Smoke test from the tunnel host:

```bash
curl -sS -X POST http://127.0.0.1:8787/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H "authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bridge_device_status","arguments":{}}}'
```

## Gates and allow-listed apps

```bash
sudo /opt/b-adb-bridge/scripts/gate.sh status
sudo /opt/b-adb-bridge/scripts/gate.sh ui on          # taps, typing, launching apps
sudo /opt/b-adb-bridge/scripts/gate.sh screenshot on  # screenshots
sudo /opt/b-adb-bridge/scripts/gate.sh crash on       # crash dumps
```

`bridge_logcat` only reads packages listed in `/etc/b-adb-bridge/allowed-packages.json`
(`{"packages": ["com.example.app"]}`). Restart `b-adb-bridge` after editing it.

## Token rotation

```bash
sudo /opt/b-adb-bridge/scripts/rotate-token.sh --show   # new token, printed once
```

All existing clients get 401 until they use the new value.

## Disconnect / revoke

- Unplug the phone. The bridge stays up; every device call returns "phone <serial> is NOT attached".
- `sudo systemctl stop b-adb-bridge mobile-mcp` closes the endpoints.
- `sudo systemctl disable --now b-adb-bridge mobile-mcp adb-server` keeps them off across reboots.
- `adb kill-server` also ends the USB link.
- Full revoke of the phone's trust: on the phone, Developer options -> **Revoke USB debugging
  authorizations**. Every request then fails until "Allow USB debugging" is accepted again.

## Checks

```bash
sudo /opt/b-adb-bridge/scripts/verify.sh
```
