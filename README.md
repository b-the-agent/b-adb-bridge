# b-adb-bridge

A private Android bridge on the LAN: one phone over USB into the pi, one pinned device,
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
  refused; calls that omit `device` get the pinned serial injected. A *different* phone or an
  emulator attached makes the bridge refuse to serve: it exits 78 at startup, and answers 503
  while locked if one appears later.
- **Gates.** Screenshots, UI control and crash dumps are off until turned on locally.
  A token holder cannot turn them on.
- **Two narrow extra tools:** `bridge_device_status` and `bridge_logcat`
  (one allow-listed package, max 300 lines, 64KB cap, fixed `logcat -d -t N --pid <pid>`).
  `bridge_device_status` always answers, so an absent phone reads as data, not an error.
- **Fail-closed tool list.** `mobile_install_app`, `mobile_uninstall_app`, `mobile_clear_app_data`,
  `mobile_clipboard`, `mobile_set_location`, screen recording, cloud/remote-device tools and
  `get_more_tools` are never exposed.

Default tool list with all gates off (7 tools):

```
bridge_device_status  bridge_logcat  mobile_list_available_devices  mobile_list_apps
mobile_get_foreground_app  mobile_get_screen_size  mobile_get_orientation
```

With `gate.sh ui on` and `gate.sh screenshot on` it becomes 23.

## Install (on the pi)

```bash
git clone https://github.com/b-the-agent/b-adb-bridge /opt/b-adb-bridge
cd /opt/b-adb-bridge && sudo ./install.sh
sudo adb devices -l                        # with the phone plugged in
sudo ./scripts/pin-device.sh <SERIAL>      # pins the serial, writes the udev rule
```

`install.sh` installs `android-tools-adb` (Debian `1:34.0.5`, i.e. `adb 1.0.41`), Node 22 from
NodeSource, `@mobilenext/mobile-mcp@1.0.21` (exact) into `/opt/b-adb-bridge/node_modules`,
generates both tokens, and installs the three units. Re-running it is safe.

Config lives in `/etc/b-adb-bridge/`:

| file | what |
|---|---|
| `config.json` | `pinnedSerial`, `refuseOnOtherDevice`, `gates`, `allowedPackagesFile` |
| `allowed-packages.json` | `{"packages": []}` until you add an app you want logs from |
| `token` | client bearer token, 0600 root:root; this is what agents use |
| `upstream-token` + `mcp.env` | mobile-mcp's own secret, box-local only |

Neither token is in the repo, in a unit file, in argv, or in the journal.

`install.sh` leaves `pinnedSerial` as a placeholder, and the gateway refuses to start until you
pin a real serial: `config has no pinnedSerial; run scripts/pin-device.sh <serial>`.

The phone needs **Developer options -> USB debugging** on, then accept
**"Allow USB debugging?"** (tick "Always allow from this computer").
Until then `adb devices` shows `unauthorized`, and every device call says exactly that.

## Services

```bash
systemctl status adb-server mobile-mcp b-adb-bridge --no-pager
journalctl -u b-adb-bridge -f          # no tokens or message bodies are ever logged
systemctl restart b-adb-bridge
```

`adb-server` runs `adb -L tcp:localhost:5037 nodaemon server` (never `-a`; and on Debian adb
34.0.5 `-L` rejects a literal IP, it needs `localhost`). All three units set
`Environment=HOME=/root`, because systemd gives services no `$HOME` and both `adb` (key dir) and
mobile-mcp's native `mobilecli` binary need one.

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
Everything else in the logcat output is clamped to the requested line count, 300 max.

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

14 assertions: loopback-only listeners, 401 with no token, 401 with a wrong token, 200 with the
real one, the 7-tool default list, gates hiding screenshot/UI/install tools, refusal of an
off-pin device, a clear error with no phone attached, and no answer on the LAN address.

## Status: what was verified, and what was not

Verified on the pi on 2026-12-11 (arm64, Debian 13, adb 1.0.41, node v22.24.0):

- `verify.sh` 14/14, all three units `active` and `enabled`, `ss -ltnp` showing only
  127.0.0.1 for 5037 / 3000 / 8787.
- The pin, both refusal paths, the logcat allow-list and clamp, and the gates, using a stub `adb`
  in place of the phone: wrong serial exits 78 at startup, a foreign device appearing later turns
  requests into 503 until it is unplugged, a non-allow-listed package is refused by name, and
  `lines: 99999` is clamped to 300.
- The tunnel from a second machine: `ssh -N -L 8788:127.0.0.1:8787 root@192.168.0.42` from the
  other Satellite gave 401 / 401 / 200 and the 7 tools.

Not verified, because the phone was never attached:

- A real Galaxy S25 Ultra over USB: its serial, `authorized` state, and the RSA prompt.
- Real tool output (a real screenshot, real logcat lines, real taps) against the hardware.
- `pin-device.sh` against a real serial, and the by-id udev symlink `/dev/android-phone`.

Next physical step: plug the phone in with a **data** cable, unlock it, accept the
**"Allow USB debugging?"** prompt, then `sudo adb devices -l` and
`sudo ./scripts/pin-device.sh <SERIAL>`.
