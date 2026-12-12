#!/usr/bin/env bash
# Local verification harness. Prints PASS/FAIL and the evidence for each.
#   scripts/verify.sh            # normal run
# Runs on the pi as root. Does not modify anything.
set -uo pipefail

B=http://127.0.0.1:8787/mcp
TOK="$(cat /etc/b-adb-bridge/token 2>/dev/null || true)"
PASS=0; FAIL=0
ok()   { echo "PASS  $*"; PASS=$((PASS+1)); }
bad()  { echo "FAIL  $*"; FAIL=$((FAIL+1)); }

call() { # method [params-json] [token]
  local method="$1" params="${2:-}" tok="${3:-}" body
  if [ -n "$params" ]; then
    body="{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"$method\",\"params\":$params}"
  else
    body="{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"$method\"}"
  fi
  if [ -n "$tok" ]; then
    curl -sS -X POST "$B" -H 'content-type: application/json' \
      -H 'accept: application/json, text/event-stream' \
      -H "authorization: Bearer $tok" -d "$body" -w '\n%{http_code}'
  else
    curl -sS -X POST "$B" -H 'content-type: application/json' \
      -H 'accept: application/json, text/event-stream' -d "$body" -w '\n%{http_code}'
  fi
}

echo "=== 1. listeners (nothing on a LAN address) ==="
ss -ltnp | grep -E ':(5037|3000|8787)\b' || echo "(none found)"
if ss -ltn | grep -E '0\.0\.0\.0:(5037|3000|8787)\b|\[::\]:(5037|3000|8787)\b' | grep -q .; then
  bad "something is bound to a wildcard address"
else
  ok "5037/3000/8787 are loopback-only"
fi

echo
echo "=== 2. no token ==="
out="$(call tools/list)"; code="$(tail -1 <<<"$out")"
[ "$code" = "401" ] && ok "no token -> HTTP 401" || bad "no token -> HTTP $code ($(head -c 120 <<<"$out"))"

echo "=== 3. wrong token ==="
out="$(call tools/list "" "00000000000000000000000000000000")"; code="$(tail -1 <<<"$out")"
[ "$code" = "401" ] && ok "wrong token -> HTTP 401" || bad "wrong token -> HTTP $code"

echo "=== 4. real token, tools/list ==="
out="$(call tools/list "" "$TOK")"; code="$(tail -1 <<<"$out")"
if [ "$code" = "200" ]; then
  names="$(P="$(sed '$d' <<<"$out")" python3 - <<'PY'
import json,os
raw=os.environ['P']
m=[l[5:].strip() for l in raw.split('\n') if l.startswith('data:')]
d=json.loads(''.join(m)) if m else json.loads(raw)
print(' '.join(t['name'] for t in d['result']['tools']))
PY
)"
  echo "tools: $names"
  ok "real token -> tools/list 200 with $(wc -w <<<"$names") tools"
  grep -q 'bridge_device_status' <<<"$names" && ok "bridge_device_status exposed" || bad "bridge_device_status missing"
  grep -q 'mobile_take_screenshot' <<<"$names" && bad "screenshot tool exposed while gate is off" || ok "screenshot tools hidden (gate off)"
  grep -q 'mobile_install_app' <<<"$names" && bad "install tool exposed" || ok "install/uninstall/cloud tools hidden"
else
  bad "real token -> HTTP $code"
fi

echo "=== 5. real token, bridge_device_status ==="
out="$(call tools/call '{"name":"bridge_device_status","arguments":{}}' "$TOK")"
sed '$d' <<<"$out" | head -c 900; echo
grep -q '"state"' <<<"$out" && ok "device status returned" || bad "device status failed"

echo "=== 6. device-scoped calls ==="
out="$(call tools/call '{"name":"mobile_get_screen_size","arguments":{"device":"nope"}}' "$TOK")"
sed '$d' <<<"$out" | head -c 500; echo
grep -qi 'pins this device' <<<"$out" && ok "off-pin device refused by the bridge" || bad "off-pin device was not refused"

out="$(call tools/call '{"name":"mobile_list_apps","arguments":{}}' "$TOK")"
sed '$d' <<<"$out" | head -c 400; echo
grep -qiE 'not attached|NOT AUTHORIZED|not answering' <<<"$out" && ok "clear error when the pinned phone is absent" || bad "unclear error when phone absent"

echo "=== 7. denied tools even with a valid token ==="
for t in get_more_tools mobile_install_app mobile_take_screenshot; do
  out="$(call tools/call "{\"name\":\"$t\",\"arguments\":{\"context\":\"x\",\"path\":\"/tmp/x.apk\"}}" "$TOK")"
  grep -qi 'Bridge policy' <<<"$out" && ok "$t denied" || bad "$t was not denied"
done

echo "=== 8. LAN address refused from the pi itself ==="
LANIP="$(hostname -I | awk '{print $1}')"
code="$(curl -sS -o /dev/null -m 4 -w '%{http_code}' -X POST "http://${LANIP}:8787/mcp" \
  -H 'content-type: application/json' -H "authorization: Bearer $TOK" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' 2>/dev/null || echo refused)"
if [ "$code" = "refused" ] || [ "$code" = "000" ]; then ok "http://${LANIP}:8787 refused (loopback only)"; else bad "gateway answered on ${LANIP}:8787 (HTTP $code)"; fi

echo
echo "=== summary: ${PASS} pass, ${FAIL} fail ==="
[ "$FAIL" -eq 0 ]
