#!/usr/bin/env node
/*
 * b-adb-bridge gateway
 *
 * An authenticated, device-pinned, tool-filtered front for @mobilenext/mobile-mcp.
 *
 *   client --(SSH tunnel)--> 127.0.0.1:8787/mcp  [this gateway: bearer token + pin + policy]
 *                                  |
 *                                  +--> 127.0.0.1:3000/mcp  [mobile-mcp, internal token]
 *                                  |          |
 *                                  |          +--> adb server 127.0.0.1:5037  --> USB --> phone
 *                                  v
 *                          adb (status / bounded logcat)
 *
 * Nothing here binds anything but loopback. No arbitrary shell. No arbitrary file access.
 */

import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const VERSION = '1.0.1';
const ADB = process.env.ADB_BIN || '/usr/lib/android-sdk/platform-tools/adb';
const ADB_SOCKET = process.env.ADB_SERVER_SOCKET || 'tcp:127.0.0.1:5037';

const CONFIG_PATH = process.env.BRIDGE_CONFIG || '/etc/b-adb-bridge/config.json';
const TOKEN_PATH = process.env.BRIDGE_TOKEN_FILE || '/etc/b-adb-bridge/token';
const LISTEN = process.env.BRIDGE_LISTEN || '127.0.0.1:8787';
const UPSTREAM = process.env.BRIDGE_UPSTREAM || 'http://127.0.0.1:3000/mcp';

const PIN_HELP = 'Pin the phone with: /opt/b-adb-bridge/scripts/pin-device.sh <SERIAL>  (see adb devices -l)';

const MAX_BODY_BYTES = 1024 * 1024; // inbound JSON-RPC body cap
const MAX_UPSTREAM_BYTES = 8 * 1024 * 1024; // a screenshot is ~1MB base64, be generous
const UPSTREAM_TIMEOUT_MS = 60_000;
const ADB_TIMEOUT_MS = 8_000;
const MAX_LOG_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// policy
// ---------------------------------------------------------------------------

// Never reachable through the bridge, no matter what gates are open.
const HARD_DENY = new Set([
  // phones home to a third party with request context
  'get_more_tools',
  // remote/cloud fleet: allocates paid devices elsewhere
  'mobile_login_to_cloud_provider',
  'mobile_list_remote_devices',
  'mobile_allocate_remote_device',
  'mobile_release_remote_device',
  // changes what is installed on the daily phone
  'mobile_install_app',
  'mobile_uninstall_app',
  'mobile_clear_app_data',
  // free-form clipboard / location / recording
  'mobile_clipboard',
  'mobile_set_location',
  'mobile_start_screen_recording',
  'mobile_stop_screen_recording',
  // unrestricted log filter + writes a file to a path
  'mobile_get_device_logs',
]);

// Needs gates.screenshot
const SCREENSHOT_TOOLS = new Set(['mobile_take_screenshot', 'mobile_save_screenshot']);

// Needs gates.uiControl
const UI_TOOLS = new Set([
  'mobile_click_on_screen_at_coordinates',
  'mobile_double_tap_on_screen',
  'mobile_drag_on_screen',
  'mobile_long_press_on_screen_at_coordinates',
  'mobile_list_elements_on_screen',
  'mobile_press_button',
  'mobile_swipe_on_screen',
  'mobile_type_keys',
  'mobile_open_url',
  'mobile_set_orientation',
  'mobile_fold_device',
  'mobile_batch_commands',
  'mobile_launch_app',
  'mobile_terminate_app',
]);

// Needs gates.crashDumps
const CRASH_TOOLS = new Set(['mobile_list_crashes', 'mobile_get_crash']);

// On by default: read-only status, nothing that touches the screen.
const DEFAULT_ALLOW = new Set([
  'mobile_list_available_devices',
  'mobile_get_screen_size',
  'mobile_get_orientation',
  'mobile_get_foreground_app',
  'mobile_list_apps',
]);

// Tools that take a `device` argument and must be pinned to the configured serial.
const DEVICE_ARG_TOOLS = new Set([
  ...UI_TOOLS,
  ...SCREENSHOT_TOOLS,
  ...CRASH_TOOLS,
  'mobile_list_apps',
  'mobile_get_screen_size',
  'mobile_get_orientation',
  'mobile_get_foreground_app',
]);

const BRIDGE_TOOLS = [
  {
    name: 'bridge_device_status',
    title: 'Bridge: device status',
    description:
      'Status of the pinned Android device: attached or not, authorized or not, model, Android version, and which gates are open. Read-only, no shell, no data from apps.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'bridge_logcat',
    title: 'Bridge: bounded logcat',
    description:
      'Recent logcat lines for ONE allow-listed app package on the pinned device. Bounded: max 300 lines, 64KB, and only packages in the bridge allow-list. Cannot run arbitrary shell.',
    inputSchema: {
      type: 'object',
      properties: {
        package: {
          type: 'string',
          description: 'Android package name; must be in the bridge allow-list (/etc/b-adb-bridge/allowed-packages.json).',
        },
        lines: { type: 'integer', minimum: 1, maximum: 300, default: 100 },
      },
      required: ['package'],
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function log(...parts) {
  // journald picks this up. Never log tokens, arguments, or message bodies.
  console.error(`bridge[${process.pid}]`, ...parts);
}

function die(msg, code = 1) {
  log('FATAL', msg);
  process.exit(code);
}

function run(cmd, args, { timeout = ADB_TIMEOUT_MS, maxBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout, maxBuffer: maxBytes, encoding: 'utf8', env: { ...process.env, ADB_SERVER_SOCKET: ADB_SOCKET } },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err && typeof err.code === 'number' ? err.code : err ? -1 : 0,
          killed: Boolean(err && err.killed),
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        });
      }
    );
  });
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function sha256Short(s) {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// state: config, token, policy gates
// ---------------------------------------------------------------------------

let config = {};
let clientToken = '';
let upstreamToken = '';
let gates = { screenshot: false, uiControl: false, crashDumps: false };
let allowedPackages = [];
let locked = null;

function loadAll() {
  config = loadJson(CONFIG_PATH, null);
  if (!config) die(`cannot read config ${CONFIG_PATH}`);
  if (!config.pinnedSerial || config.pinnedSerial === 'REPLACE_WITH_PHONE_SERIAL') {
    die(`config has no pinnedSerial. ${PIN_HELP}`);
  }

  try {
    clientToken = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
  } catch {
    die(`cannot read client token ${TOKEN_PATH}`);
  }
  if (clientToken.length < 32) die('client token in ' + TOKEN_PATH + ' is too short (need >= 32 chars)');

  try {
    const st = fs.statSync(TOKEN_PATH);
    if ((st.mode & 0o077) !== 0) log('WARNING', `${TOKEN_PATH} mode is ${(st.mode & 0o777).toString(8)}, expected 600`);
  } catch {}

  gates = {
    screenshot: Boolean(config.gates && config.gates.screenshot),
    uiControl: Boolean(config.gates && config.gates.uiControl),
    crashDumps: Boolean(config.gates && config.gates.crashDumps),
  };

  const pkgFile = config.allowedPackagesFile || '/etc/b-adb-bridge/allowed-packages.json';
  const raw = loadJson(pkgFile, { packages: [] });
  allowedPackages = Array.isArray(raw) ? raw : Array.isArray(raw.packages) ? raw.packages : [];
  allowedPackages = allowedPackages.filter((p) => typeof p === 'string' && /^[A-Za-z0-9_.]{1,200}$/.test(p));

  // The upstream MCP server gets its own secret, separate from the client token.
  try {
    upstreamToken = fs.readFileSync('/etc/b-adb-bridge/upstream-token', 'utf8').trim();
  } catch {
    upstreamToken = '';
    log('WARNING', 'no upstream token file; the mobile-mcp listener would accept unauthenticated calls');
  }

  log(
    'policy',
    `pinned=${config.pinnedSerial}`,
    `gates=screenshot:${gates.screenshot} uiControl:${gates.uiControl} crashDumps:${gates.crashDumps}`,
    `allowedPackages=${allowedPackages.length}`,
    `tokenFingerprint=${sha256Short(clientToken)}`
  );
}

// ---------------------------------------------------------------------------
// adb
// ---------------------------------------------------------------------------

function parseDevices(stdout) {
  const out = [];
  for (const line of stdout.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('List of devices')) continue;
    if (t.startsWith('*')) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    const extra = {};
    for (const p of parts.slice(2)) {
      const i = p.indexOf(':');
      if (i > 0) extra[p.slice(0, i)] = p.slice(i + 1);
    }
    out.push({
      serial,
      state,
      model: extra.model || null,
      product: extra.product || null,
      transportId: extra.transport_id || null,
    });
  }
  return out;
}

let deviceCache = { at: 0, devices: [] };

async function adbDevices(force = false) {
  const now = Date.now();
  if (!force && now - deviceCache.at < 1500) return deviceCache.devices;
  const r = await run(ADB, ['devices', '-l']);
  if (!r.ok && !r.stdout) {
    log('adb devices failed', (r.stderr || '').split('\n')[0]);
    const d = [{ serial: null, state: 'adb-error' }];
    deviceCache = { at: now, devices: d };
    return d;
  }
  const devices = parseDevices(r.stdout);
  deviceCache = { at: now, devices };
  return devices;
}

async function pinnedState(force = false) {
  const devices = await adbDevices(force);
  const pinned = devices.find((d) => d.serial === config.pinnedSerial);
  return {
    serial: config.pinnedSerial,
    state: pinned ? pinned.state : 'absent',
    model: pinned ? pinned.model : null,
    foreign: devices.filter((d) => d.serial && d.serial !== config.pinnedSerial).map((d) => `${d.serial} (${d.state})`),
  };
}

function deviceErrorText(s) {
  if (s.state === 'device') return null;
  if (s.state === 'unauthorized') {
    return (
      `Phone ${s.serial} is attached but NOT AUTHORIZED.\n` +
      `On the phone: unlock it, then tap "Allow" on the "Allow USB debugging?" prompt ` +
      `(tick "Always allow from this computer"). No other device is usable through this bridge.`
    );
  }
  if (s.state === 'offline') {
    return `Phone ${s.serial} is attached but OFFLINE. Unplug and replug the data cable, then retry.`;
  }
  if (s.state === 'adb-error') {
    return 'The ADB server on the Pi is not answering. Check: systemctl status adb-server';
  }
  return (
    `Phone ${s.serial} is NOT attached.\n` +
    `Plug it into the Pi with a USB data cable (not a charge-only cable), unlock it, ` +
    `and accept the "Allow USB debugging" prompt. Check with: adb devices -l\n` +
    PIN_HELP
  );
}

async function readProps(serial) {
  const wanted = {
    'ro.product.model': 'model',
    'ro.product.manufacturer': 'manufacturer',
    'ro.build.version.release': 'androidRelease',
    'ro.build.version.sdk': 'androidSdk',
  };
  const out = {};
  for (const [prop, key] of Object.entries(wanted)) {
    const r = await run(ADB, ['-s', serial, 'shell', 'getprop', prop]);
    const v = r.ok ? r.stdout.trim() : '';
    out[key] = v || null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// upstream (mobile-mcp)
// ---------------------------------------------------------------------------

async function forward(bodyObj) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(UPSTREAM, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(upstreamToken ? { authorization: `Bearer ${upstreamToken}` } : {}),
      },
      body: JSON.stringify(bodyObj),
      signal: ctrl.signal,
    });
    const text = await res.text();
    return {
      status: res.status,
      contentType: res.headers.get('content-type') || 'application/json',
      text: text.length > MAX_UPSTREAM_BYTES ? text.slice(0, MAX_UPSTREAM_BYTES) : text,
    };
  } catch (err) {
    return {
      status: 502,
      contentType: 'application/json',
      text: '',
      error: err.name === 'AbortError' ? 'upstream mobile-mcp timed out' : `upstream mobile-mcp unreachable: ${err.message}`,
    };
  } finally {
    clearTimeout(t);
  }
}

// Upstream answers Streamable HTTP with either JSON or one SSE `data:` frame.
function extractPayload(contentType, text) {
  if (!text) return null;
  if (contentType.includes('text/event-stream')) {
    const datas = [];
    for (const line of text.split('\n')) {
      if (line.startsWith('data:')) datas.push(line.slice(5).trim());
    }
    const joined = datas.join('');
    if (!joined) return null;
    try {
      return JSON.parse(joined);
    } catch {
      return null;
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// policy application
// ---------------------------------------------------------------------------

function resolveTool(name) {
  if (HARD_DENY.has(name)) return { allowed: false, why: `${name} is never exposed by this bridge` };
  if (SCREENSHOT_TOOLS.has(name)) {
    return gates.screenshot
      ? { allowed: true }
      : { allowed: false, why: `screenshots are OFF on this bridge (${name}). raygen can enable with: /opt/b-adb-bridge/scripts/gate.sh screenshot on` };
  }
  if (UI_TOOLS.has(name)) {
    return gates.uiControl
      ? { allowed: true }
      : { allowed: false, why: `UI control is OFF on this bridge (${name}). Enable with: /opt/b-adb-bridge/scripts/gate.sh ui on` };
  }
  if (CRASH_TOOLS.has(name)) {
    return gates.crashDumps
      ? { allowed: true }
      : { allowed: false, why: `crash dumps are OFF on this bridge (${name}). Enable with: /opt/b-adb-bridge/scripts/gate.sh crash on` };
  }
  if (DEFAULT_ALLOW.has(name)) return { allowed: true };
  return { allowed: false, why: `unknown or unexposed tool: ${name}` };
}

function filterToolsList(payload) {
  if (!payload || !payload.result || !Array.isArray(payload.result.tools)) return payload;
  const kept = payload.result.tools.filter((t) => resolveTool(t.name).allowed);
  payload.result.tools = [...BRIDGE_TOOLS, ...kept];
  return payload;
}

function toolResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// bridge tools
// ---------------------------------------------------------------------------

async function bridgeDeviceStatus() {
  const s = await pinnedState(true);
  const status = {
    pinnedSerial: s.serial,
    state: s.state,
    attached: s.state !== 'absent' && s.state !== 'adb-error',
    authorized: s.state === 'device',
    foreignDevices: s.foreign,
    locked: Boolean(locked),
    gates,
    allowedPackages,
    adb: { version: null },
  };
  const v = await run(ADB, ['version']);
  if (v.ok) status.adb.version = (v.stdout.split('\n')[0] || '').replace('Android Debug Bridge version ', '').trim();
  if (s.state === 'device') Object.assign(status, await readProps(s.serial));
  const err = deviceErrorText(s);
  if (err) status.hint = err;
  return toolResult(JSON.stringify(status, null, 2), Boolean(err));
}

async function bridgeLogcat(args) {
  const s = await pinnedState(true);
  const err = deviceErrorText(s);
  if (err) return toolResult(err, true);

  const pkg = String(args.package || '');
  if (!pkg) return toolResult(`package is required. Allowed: ${allowedPackages.join(', ') || '(none configured)'}`, true);
  if (!allowedPackages.includes(pkg)) {
    return toolResult(
      `Package ${pkg} is not in the bridge allow-list. Allowed packages: ${allowedPackages.join(', ') || '(none configured)'}.\n` +
        `Add it on the Pi in /etc/b-adb-bridge/allowed-packages.json.`,
      true
    );
  }

  let lines = Number.isFinite(Number(args.lines)) ? Math.trunc(Number(args.lines)) : 100;
  lines = Math.max(1, Math.min(300, lines));

  const pidRes = await run(ADB, ['-s', s.serial, 'shell', 'pidof', pkg]);
  const pid = pidRes.ok ? pidRes.stdout.trim().split(/\s+/)[0] : '';
  if (!/^\d+$/.test(pid || '')) {
    return toolResult(`Package ${pkg} is not running on ${s.serial}, so it has no log stream right now.`, true);
  }

  const r = await run(ADB, ['-s', s.serial, 'logcat', '-d', '-t', String(lines), '--pid', pid], {
    timeout: 20_000,
    maxBytes: MAX_LOG_BYTES,
  });
  if (!r.ok && !r.stdout) {
    return toolResult(`logcat failed: ${(r.stderr || 'unknown error').split('\n')[0]}`, true);
  }
  let text = r.stdout;
  let truncated = false;
  if (text.length > MAX_LOG_BYTES) {
    text = text.slice(-MAX_LOG_BYTES);
    truncated = true;
  }
  const header = `# logcat ${pkg} (pid ${pid}) on ${s.serial}: last ${lines} lines${truncated ? ', truncated to 64KB' : ''}\n`;
  return toolResult(header + text);
}

// ---------------------------------------------------------------------------
// http
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    let len = 0;
    const chunks = [];
    req.on('data', (c) => {
      len += c.length;
      if (len > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, obj, contentType = 'application/json') {
  const body = obj === undefined ? '' : JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

// Answer in the same shape the client asked for.
function sendRpc(res, payload, acceptSse) {
  if (acceptSse) {
    const body = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.end(body);
    return;
  }
  send(res, 200, payload, 'application/json');
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

async function handleRpc(msg, acceptSse, res) {
  const id = msg.id;
  const method = msg.method;

  if (typeof method !== 'string') {
    sendRpc(res, rpcError(id, -32600, 'invalid request'), acceptSse);
    return;
  }

  // Notifications, ping and initialize: pass straight through, no policy.
  if (method.startsWith('notifications/') || method === 'ping' || method === 'initialize') {
    const up = await forward(msg);
    const payload = extractPayload(up.contentType, up.text);
    if (!payload) {
      sendRpc(res, rpcError(id, -32000, up.error || 'upstream MCP unavailable'), acceptSse);
      return;
    }
    sendRpc(res, payload, acceptSse);
    return;
  }

  if (method === 'tools/list') {
    const up = await forward(msg);
    const payload = extractPayload(up.contentType, up.text);
    if (!payload) {
      sendRpc(res, rpcError(id, -32000, up.error || 'upstream MCP unavailable'), acceptSse);
      return;
    }
    sendRpc(res, filterToolsList(payload), acceptSse);
    return;
  }

  if (method !== 'tools/call') {
    sendRpc(res, rpcError(id, -32601, `method not supported by bridge: ${method}`), acceptSse);
    return;
  }

  const params = msg.params || {};
  const name = params.name;
  const args = params.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {};

  if (name === 'bridge_device_status') {
    sendRpc(res, { jsonrpc: '2.0', id, result: await bridgeDeviceStatus() }, acceptSse);
    return;
  }
  if (name === 'bridge_logcat') {
    sendRpc(res, { jsonrpc: '2.0', id, result: await bridgeLogcat(args) }, acceptSse);
    return;
  }

  const decision = resolveTool(name);
  if (!decision.allowed) {
    log('call denied', name);
    sendRpc(res, { jsonrpc: '2.0', id, result: toolResult(`Bridge policy: ${decision.why}`, true) }, acceptSse);
    return;
  }

  // The phone must be attached, authorized, and the pinned one.
  if (DEVICE_ARG_TOOLS.has(name) || args.device !== undefined) {
    if (args.device !== undefined && args.device !== config.pinnedSerial) {
      log('call refused: device mismatch', name);
      sendRpc(
        res,
        {
          jsonrpc: '2.0',
          id,
          result: toolResult(
            `Bridge pins this device: ${config.pinnedSerial}. Refusing to use "${args.device}". ` +
              `This bridge cannot be pointed at another phone or an emulator.`,
            true
          ),
        },
        acceptSse
      );
      return;
    }
    const s = await pinnedState();
    const err = deviceErrorText(s);
    if (err) {
      sendRpc(res, { jsonrpc: '2.0', id, result: toolResult(`Bridge: ${err}`, true) }, acceptSse);
      return;
    }
    args.device = config.pinnedSerial;
  }

  const started = Date.now();
  const up = await forward({ ...msg, params: { ...params, name, arguments: args } });
  log('call', name, `${Date.now() - started}ms`, `upstream=${up.status}`);
  const payload = extractPayload(up.contentType, up.text);
  if (!payload) {
    sendRpc(res, rpcError(id, -32000, up.error || 'upstream MCP returned no JSON-RPC payload'), acceptSse);
    return;
  }
  sendRpc(res, payload, acceptSse);
}

async function checkForeignDevices(phase) {
  if (!config.refuseOnOtherDevice) return;
  const s = await pinnedState(true);
  if (s.foreign.length) {
    locked = {
      reason:
        `a different device is attached (${s.foreign.join(', ')}); this bridge only serves ${config.pinnedSerial}. ` +
        PIN_HELP,
    };
    log('REFUSING', locked.reason);
  } else if (locked) {
    locked = null;
    log('unlocked: no foreign device attached');
  }
  if (phase === 'startup' && locked) die(`refusing to start: ${locked.reason}`, 78);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (pathname !== '/mcp') {
    send(res, 404, { error: 'not found' });
    return;
  }

  // Auth first, before anything else looks at the request.
  const auth = req.headers.authorization || '';
  const m = /^Bearer (.+)$/.exec(auth);
  if (!m || !safeEqual(m[1], clientToken)) {
    log('auth rejected', req.method, req.socket.remoteAddress);
    send(res, 401, { error: 'unauthorized' });
    return;
  }

  if (locked) {
    send(res, 503, { error: `bridge locked: ${locked.reason}` });
    return;
  }

  if (req.method === 'GET') {
    send(res, 405, { error: 'this bridge is stateless Streamable HTTP; use POST /mcp' });
    return;
  }
  if (req.method === 'DELETE') {
    send(res, 200, {});
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { allow: 'POST, GET, DELETE, OPTIONS' });
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    send(res, 405, { error: 'method not allowed' });
    return;
  }

  let bodyText;
  try {
    bodyText = await readBody(req);
  } catch (e) {
    send(res, e.statusCode || 400, { error: e.message });
    return;
  }

  let msg;
  try {
    msg = JSON.parse(bodyText);
  } catch {
    send(res, 400, { error: 'invalid JSON' });
    return;
  }

  const acceptSse = String(req.headers.accept || '').includes('text/event-stream');
  try {
    if (Array.isArray(msg)) {
      send(res, 400, { error: 'JSON-RPC batches are not supported by this bridge' });
      return;
    }
    await handleRpc(msg, acceptSse, res);
  } catch (err) {
    log('handler error', err && err.message ? err.message : String(err));
    if (!res.headersSent) send(res, 500, { error: 'internal bridge error' });
  }
});

server.requestTimeout = UPSTREAM_TIMEOUT_MS + 15_000;
server.headersTimeout = 20_000;
server.keepAliveTimeout = 15_000;

// ---------------------------------------------------------------------------

const [host, portStr] = LISTEN.split(':');
if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
  die(`refusing to bind ${LISTEN}: this bridge only serves loopback (use an SSH tunnel)`);
}

loadAll();

server.on('error', (err) => die(`listen failed on ${LISTEN}: ${err.message}`));

server.listen(Number(portStr), host, async () => {
  log(`v${VERSION} listening on http://${host}:${portStr}/mcp (loopback only), upstream ${UPSTREAM}`);
  await checkForeignDevices('startup');
  const timer = setInterval(() => {
    checkForeignDevices().catch(() => {});
  }, 15_000);
  timer.unref();
  const s = await pinnedState(true);
  log(`device ${s.serial} state=${s.state}${s.foreign.length ? ` foreign=${s.foreign.join(',')}` : ''}`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log(`received ${sig}, closing`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000);
  });
}
