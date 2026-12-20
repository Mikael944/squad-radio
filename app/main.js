// Squad Radio – samma program på alla datorer.
//
// Varje dator kör en liten lokal server. Den
//  * visar appen i ett eget fönster (http://localhost, så mikrofonen fungerar utan certifikat),
//  * ropar ut sig på nätverket (UDP) och hittar de andra datorerna,
//  * skickar vidare meddelanden (ring, svara, lägg på ...) till de andra datorernas program,
//  * sparar röstinspelningar som WAV-filer.
// Själva ljudet går direkt mellan webbläsarfönstren med WebRTC.
'use strict';

const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, exec } = require('child_process');
const { WebSocketServer } = require('ws');

const VERSION = require('../package.json').version;
const { createUpdater } = require('./updater');
const PORT = Number(process.env.LT_PORT || 47800); // appens port (TCP)
const DISCOVERY_PORT = Number(process.env.LT_DISCOVERY_PORT || 47801); // hitta varandra (UDP)
const BEACON_MS = 2000;
const PEER_TIMEOUT_MS = 7000;
const IS_WIN = process.platform === 'win32';

// ---------- Var saker sparas ----------
let sea = null;
try { sea = require('node:sea'); if (!sea.isSea()) sea = null; } catch { sea = null; }

const dataDir = process.env.LT_DATA_DIR
  || (IS_WIN ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'Squad Radio') : path.join(os.homedir(), '.squad-radio'));
fs.mkdirSync(dataDir, { recursive: true });
const recDir = process.env.LT_REC_DIR || (() => {
  const docs = path.join(os.homedir(), 'Documents');
  return path.join(fs.existsSync(docs) ? docs : os.homedir(), 'Squad Radio inspelningar');
})();

const logFile = path.join(dataDir, 'logg.txt');
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
  try { process.stdout.write(line); } catch { /* inget fönster */ }
  try { fs.appendFileSync(logFile, line); } catch { /* ignore */ }
}
try { if (fs.statSync(logFile).size > 1e6) fs.unlinkSync(logFile); } catch { /* ignore */ }

// ---------- Uppdateringar ----------
const updater = createUpdater({
  version: VERSION, dataDir, exePath: process.execPath, log,
  enabled: !!sea && (IS_WIN || !!process.env.LT_UPDATE_API) && !process.env.LT_NO_UPDATE,
});
let updateReady = null;
if (!process.env.LT_CHILD && updater.applyAtStartup()) {
  process.exit(0); // den nya versionen har startats
}

// ---------- Starta dolt på Windows (inget svart fönster) ----------
if (IS_WIN && sea && !process.env.LT_CHILD && !process.env.LT_CONSOLE) {
  try {
    const child = spawn(process.execPath, process.argv.slice(2), {
      detached: true, stdio: 'ignore', windowsHide: true,
      env: { ...process.env, LT_CHILD: '1' },
    });
    child.unref();
    process.exit(0);
  } catch (e) {
    log('Kunde inte starta dolt, kör i förgrunden:', e.message);
  }
}

function loadUi() {
  if (sea) return sea.getAsset('ui.html', 'utf8');
  return fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
}

// ---------- Lite hjälp ----------
const me = {
  id: crypto.randomBytes(6).toString('hex'),
  name: '',
  avatar: '',
  busy: false,
};

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a);
    }
  }
  return out;
}

function broadcastAddresses() {
  const set = new Set(['255.255.255.255']);
  for (const a of lanAddresses()) {
    const ip = a.address.split('.').map(Number);
    const mask = a.netmask.split('.').map(Number);
    set.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join('.'));
  }
  return [...set];
}

const isLocal = (addr) => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
const cleanIp = (addr) => String(addr || '').replace(/^::ffff:/, '');
const clip = (s, n) => String(s == null ? '' : s).slice(0, n);

// ---------- Andra datorer ----------
// id -> { id, name, avatar, busy, ip, port, lastSeen, manual }
const peers = new Map();
// Manuellt tillagda adresser ("ip" eller "ip:port") som vi frågar själva
const manualAddrs = new Set(
  String(process.env.LT_PEERS || '').split(',').map((s) => s.trim()).filter(Boolean),
);
try {
  for (const a of JSON.parse(fs.readFileSync(path.join(dataDir, 'adresser.json'), 'utf8'))) manualAddrs.add(a);
} catch { /* inga sparade */ }
function saveManual() {
  try { fs.writeFileSync(path.join(dataDir, 'adresser.json'), JSON.stringify([...manualAddrs])); } catch { /* ignore */ }
}

function upsertPeer(info, ip, manual) {
  if (!info || typeof info.id !== 'string' || info.id === me.id || info.app !== 'squad-radio') return;
  if (!info.name) return;
  const old = peers.get(info.id);
  const p = {
    id: clip(info.id, 32),
    name: clip(info.name, 24),
    avatar: clip(info.avatar, 8),
    busy: !!info.busy,
    ip: cleanIp(ip),
    port: Number(info.port) || PORT,
    lastSeen: Date.now(),
    manual: manual || (old && old.manual) || false,
  };
  const changed = !old || old.name !== p.name || old.avatar !== p.avatar || old.busy !== p.busy || old.ip !== p.ip || old.port !== p.port;
  peers.set(p.id, p);
  if (changed) pushPeers();
}

function beaconPayload() {
  return { app: 'squad-radio', v: VERSION, id: me.id, name: me.name, avatar: me.avatar, busy: me.busy, port: PORT };
}

// UDP: ropa ut oss och lyssna efter andra
const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
udp.on('error', (e) => log('UDP-fel:', e.message));
udp.on('message', (buf, rinfo) => {
  let info;
  try { info = JSON.parse(buf.toString('utf8')); } catch { return; }
  upsertPeer(info, rinfo.address, false);
});
udp.bind(DISCOVERY_PORT, () => {
  try { udp.setBroadcast(true); } catch { /* ignore */ }
});

function sendBeacon() {
  if (!me.name) return;
  const msg = Buffer.from(JSON.stringify(beaconPayload()));
  for (const addr of broadcastAddresses()) {
    udp.send(msg, DISCOVERY_PORT, addr, () => {});
  }
}

// Manuella adresser: fråga dem direkt
function pollManual() {
  for (const addr of manualAddrs) {
    const [host, port] = addr.split(':');
    const req = http.get({ host, port: Number(port) || PORT, path: '/api/info', timeout: 1500 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; if (body.length > 4096) req.destroy(); });
      res.on('end', () => { try { upsertPeer(JSON.parse(body), host, true); } catch { /* ignore */ } });
    });
    req.on('error', () => {});
    req.on('timeout', () => req.destroy());
  }
}

function prunePeers() {
  let changed = false;
  for (const [id, p] of peers) {
    if (Date.now() - p.lastSeen > PEER_TIMEOUT_MS) { peers.delete(id); changed = true; }
  }
  if (changed) pushPeers();
}

setInterval(() => { sendBeacon(); pollManual(); prunePeers(); }, BEACON_MS);

// ---------- Skicka meddelanden till en annan dator ----------
const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
function sendToPeer(id, msg) {
  const p = peers.get(id);
  if (!p) return notifyUi({ type: 'sendfail', to: id, msgType: msg && msg.type });
  const body = JSON.stringify({ from: me.id, to: id, name: me.name, avatar: me.avatar, port: PORT, msg });
  const req = http.request({
    host: p.ip, port: p.port, path: '/api/msg', method: 'POST', agent, timeout: 4000,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, (res) => { res.resume(); });
  req.on('error', () => notifyUi({ type: 'sendfail', to: id, msgType: msg && msg.type }));
  req.on('timeout', () => req.destroy());
  req.end(body);
}

// ---------- Appfönstret (WebSocket mot localhost) ----------
const uiSockets = new Set();
function notifyUi(m) {
  const s = JSON.stringify(m);
  for (const ws of uiSockets) if (ws.readyState === 1) ws.send(s);
}
function peerList() {
  return [...peers.values()].map(({ id, name, avatar, busy, ip, manual }) => ({ id, name, avatar, busy, ip, manual }));
}
function pushPeers() { notifyUi({ type: 'peers', peers: peerList() }); }

// ---------- Inspelningar (WAV) ----------
const recordings = new Map(); // id -> { fd, file, bytes, rate }
function wavHeader(dataBytes, rate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + dataBytes, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(dataBytes, 40);
  return h;
}
function safeName(s) { return String(s).replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 40) || 'inspelning'; }
function stamp() {
  const d = new Date(), z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}.${z(d.getMinutes())}.${z(d.getSeconds())}`;
}

function openFolder(dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref();
  else if (process.platform === 'darwin') spawn('open', [dir], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [dir], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

// ---------- HTTP ----------
function readBody(req, limit, cb) {
  const chunks = []; let size = 0;
  req.on('data', (d) => {
    size += d.length;
    if (size > limit) { req.destroy(); return; }
    chunks.push(d);
  });
  req.on('end', () => cb(Buffer.concat(chunks)));
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const ui = loadUi();
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const local = isLocal(req.socket.remoteAddress);

  // Öppet för andra datorer på nätverket
  if (url.pathname === '/api/info') return json(res, 200, beaconPayload());
  if (url.pathname === '/api/ping') return json(res, 200, { ok: true, app: 'squad-radio' });
  if (url.pathname === '/api/msg' && req.method === 'POST') {
    return readBody(req, 256 * 1024, (buf) => {
      let m;
      try { m = JSON.parse(buf.toString('utf8')); } catch { return json(res, 400, {}); }
      if (!m || m.to !== me.id || typeof m.from !== 'string') return json(res, 404, {});
      // Lär känna avsändaren även om UDP inte når fram
      if (!peers.has(m.from) && m.name) {
        upsertPeer({ app: 'squad-radio', id: m.from, name: m.name, avatar: m.avatar, port: m.port || PORT }, req.socket.remoteAddress, false);
      }
      const p = peers.get(m.from);
      if (p) p.lastSeen = Date.now();
      notifyUi({ type: 'msg', from: m.from, msg: m.msg });
      json(res, 200, { ok: true });
    });
  }

  // Resten bara för den egna datorn
  if (!local) { res.writeHead(403); return res.end('Bara från den egna datorn'); }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(ui);
  }

  if (url.pathname === '/api/rec/start' && req.method === 'POST') {
    const rate = Math.max(8000, Math.min(192000, Number(url.searchParams.get('rate')) || 48000));
    const label = safeName(url.searchParams.get('label') || 'röst');
    fs.mkdirSync(recDir, { recursive: true });
    const file = path.join(recDir, `${stamp()} ${label}.wav`);
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, wavHeader(0, rate));
    const id = crypto.randomBytes(6).toString('hex');
    recordings.set(id, { fd, file, bytes: 0, rate });
    log('Spelar in till', file);
    return json(res, 200, { id, file: path.basename(file) });
  }
  if (url.pathname === '/api/rec/chunk' && req.method === 'POST') {
    const r = recordings.get(url.searchParams.get('id'));
    if (!r) return json(res, 404, {});
    return readBody(req, 8 * 1024 * 1024, (buf) => {
      const even = buf.length - (buf.length % 2);
      fs.writeSync(r.fd, buf, 0, even);
      r.bytes += even;
      json(res, 200, { ok: true });
    });
  }
  if (url.pathname === '/api/rec/stop' && req.method === 'POST') {
    const id = url.searchParams.get('id');
    const r = recordings.get(id);
    if (!r) return json(res, 404, {});
    fs.writeSync(r.fd, wavHeader(r.bytes, r.rate), 0, 44, 0);
    fs.closeSync(r.fd);
    recordings.delete(id);
    return json(res, 200, { ok: true, file: path.basename(r.file), seconds: r.bytes / 2 / r.rate });
  }
  if (url.pathname === '/api/open-folder' && req.method === 'POST') {
    openFolder(recDir);
    return json(res, 200, { ok: true });
  }

  res.writeHead(404); res.end('Finns inte');
});

const wss = new WebSocketServer({ server, path: '/ui' });
wss.on('connection', (ws, req) => {
  if (!isLocal(req.socket.remoteAddress)) return ws.close();
  uiSockets.add(ws);
  lastUi = Date.now();
  ws.send(JSON.stringify({
    type: 'welcome', id: me.id, version: VERSION, recDir, update: updateReady,
    addresses: lanAddresses().map((a) => a.address), port: PORT,
  }));
  ws.send(JSON.stringify({ type: 'peers', peers: peerList() }));

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    switch (m.type) {
      case 'hello': {
        const first = !me.name;
        me.name = clip(m.name, 24).trim();
        me.avatar = clip(m.avatar, 8);
        sendBeacon();
        if (first) pollManual();
        break;
      }
      case 'status':
        if (me.busy !== !!m.busy) { me.busy = !!m.busy; sendBeacon(); }
        break;
      case 'send':
        if (typeof m.to === 'string') sendToPeer(m.to, m.msg);
        break;
      case 'addPeer': {
        const addr = clip(m.addr, 64).trim();
        if (/^[\w.-]+(:\d{1,5})?$/.test(addr)) { manualAddrs.add(addr); saveManual(); pollManual(); }
        break;
      }
      case 'installUpdate': {
        const v = updater.installNow();
        if (v) {
          notifyUi({ type: 'updating', version: v });
          server.close();
          udp.close();
          setTimeout(() => process.exit(0), 300);
        } else {
          notifyUi({ type: 'updateFailed' });
        }
        break;
      }
      case 'removePeer':
        for (const a of [...manualAddrs]) if (a.split(':')[0] === m.ip) manualAddrs.delete(a);
        saveManual();
        break;
    }
  });
  ws.on('close', () => { uiSockets.delete(ws); lastUi = Date.now(); });
});

// ---------- Öppna appfönstret ----------
function findBrowser() {
  if (!IS_WIN) return null;
  const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const rel = ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'];
  for (const r of rel) for (const base of pf) {
    const p = path.join(base, r);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

let launchedWindow = false;
function openWindow() {
  const url = `http://localhost:${PORT}/`;
  if (process.env.LT_NO_WINDOW) return;
  const browser = findBrowser();
  if (browser) {
    const profile = path.join(dataDir, 'fönster');
    spawn(browser, [
      `--app=${url}`,
      `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1366,820',
    ], { detached: true, stdio: 'ignore' }).unref();
    launchedWindow = true;
  } else if (IS_WIN) {
    exec(`start "" "${url}"`);
  } else if (process.platform === 'darwin') {
    exec(`open "${url}"`);
  } else {
    exec(`xdg-open "${url}"`, () => {});
  }
}

// Stäng av programmet när fönstret har varit stängt en stund
let lastUi = Date.now();
setInterval(() => {
  if (process.env.LT_NO_WINDOW || uiSockets.size) return;
  const limit = launchedWindow ? 10000 : 120000;
  if (Date.now() - lastUi > limit) { log('Fönstret är stängt, avslutar.'); process.exit(0); }
}, 2000);

// ---------- Start ----------
function alreadyRunning(cb) {
  const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/ping', timeout: 800 }, (res) => {
    let b = ''; res.on('data', (d) => { b += d; });
    res.on('end', () => { try { cb(JSON.parse(b).app === 'squad-radio'); } catch { cb(false); } });
  });
  req.on('error', () => cb(false));
  req.on('timeout', () => { req.destroy(); cb(false); });
}

// Efter "Uppdatera nu": vänta tills den gamla versionen har släppt porten
function waitForFreePort(cb, tries = 30) {
  alreadyRunning((running) => {
    if (!running || tries <= 0) return cb();
    setTimeout(() => waitForFreePort(cb, tries - 1), 500);
  });
}

(process.env.LT_UPDATED ? waitForFreePort : (cb) => cb())(() => alreadyRunning((running) => {
  if (running) {
    log('Squad Radio kör redan, öppnar fönstret.');
    openWindow();
    setTimeout(() => process.exit(0), 500);
    return;
  }
  server.on('error', (e) => { log('Kunde inte starta:', e.message); process.exit(1); });
  server.listen(PORT, '0.0.0.0', () => {
    log(`Squad Radio ${VERSION} kör på port ${PORT}. Adresser: ${lanAddresses().map((a) => a.address).join(', ') || '-'}`);
    if (process.env.LT_UPDATED) {
      // Det gamla fönstret kopplar upp sig igen av sig självt. Öppna bara ett nytt om det inte gör det.
      launchedWindow = true;
      setTimeout(() => { if (!uiSockets.size) openWindow(); }, 6000);
    } else {
      openWindow();
    }
    updater.start((v) => { updateReady = v; notifyUi({ type: 'update', version: v }); });
  });
}));
