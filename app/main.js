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
const { createBot, TONE_NAMES, TONES_UI, botNameOf } = require('./bot');
const { createMemory } = require('./memory');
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
// ---------- Inställningar (sparas på datorn) ----------
const clip = (s, n) => String(s == null ? '' : s).slice(0, n);
const settingsFile = path.join(dataDir, 'installningar.json');
const DEFAULT_SETTINGS = {
  profile: { name: '', avatar: '' },
  timer: { minutes: 20, sync: true },
  rec: { mine: true, all: false },
  ai: {
    enabled: false, host: 'http://localhost:11434', model: '', tone: 'strang_pappa', botName: '',
    commentator: true, answerMentions: true, initiative: true, chattiness: 'normal', customTone: '',
  },
  voice: 0,
  v: 2,
};
function sanitizeSettings(raw, base) {
  const r = raw || {}, b = base || DEFAULT_SETTINGS, out = JSON.parse(JSON.stringify(b));
  // Äldre inställningar: gamla standardvärden byts mot de nya (best_dad / sträng pappa)
  if (!base && r.ai && r.v !== 2) {
    if (r.ai.botName === 'Robo') r.ai.botName = '';
    if (r.ai.tone === 'rolig') r.ai.tone = 'strang_pappa';
  }
  if (r.profile) {
    if (typeof r.profile.name === 'string') out.profile.name = clip(r.profile.name, 24).trim();
    if (typeof r.profile.avatar === 'string') out.profile.avatar = clip(r.profile.avatar, 8);
  }
  if (r.timer) {
    const m = Number(r.timer.minutes);
    if (m >= 1 && m <= 360) out.timer.minutes = Math.round(m);
    if (typeof r.timer.sync === 'boolean') out.timer.sync = r.timer.sync;
  }
  if (r.rec) for (const k of ['mine', 'all']) if (typeof r.rec[k] === 'boolean') out.rec[k] = r.rec[k];
  if (r.ai) {
    const a = r.ai;
    for (const k of ['enabled', 'commentator', 'answerMentions', 'initiative']) if (typeof a[k] === 'boolean') out.ai[k] = a[k];
    if (['lugn', 'normal', 'pratig'].includes(a.chattiness)) out.ai.chattiness = a.chattiness;
    if (typeof a.host === 'string' && /^https?:\/\/[\w.\-\[\]:]+\/?$/.test(a.host.trim())) out.ai.host = a.host.trim().replace(/\/$/, '');
    if (typeof a.model === 'string') out.ai.model = clip(a.model, 100).trim();
    if (typeof a.tone === 'string' && TONE_NAMES[a.tone]) out.ai.tone = a.tone;
    if (typeof a.customTone === 'string') out.ai.customTone = clip(a.customTone, 400).trim();
    if (typeof a.botName === 'string' && (a.botName.trim() === '' || /^[\p{L}\p{N}_-]{1,20}$/u.test(a.botName.trim()))) out.ai.botName = a.botName.trim();
  }
  if (Number.isFinite(Number(r.voice))) out.voice = Math.max(-10, Math.min(10, Math.round(Number(r.voice))));
  out.v = 2;
  return out;
}
let settings = DEFAULT_SETTINGS;
try {
  const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  settings = sanitizeSettings(raw);
  if (raw.v !== 2) fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2)); // uppgraderade inställningar
} catch (e) { if (e.code !== "ENOENT") log("Inställningsfel:", e.message); settings = sanitizeSettings({}); }
function saveSettings() {
  try { fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2)); } catch (e) { log('Kunde inte spara inställningar:', e.message); }
}

const me = {
  id: crypto.randomBytes(6).toString('hex'),
  name: settings.profile.name,
  avatar: settings.profile.avatar,
  busy: false,
  pic: '',
};
// Egen profilbild (JPEG) och andras bilder som vi har hämtat
const picFile = path.join(dataDir, 'profilbild.jpg');
const picCacheDir = path.join(dataDir, 'profilbilder');
fs.mkdirSync(picCacheDir, { recursive: true });
const picHash = (buf) => crypto.createHash('sha1').update(buf).digest('hex').slice(0, 10);
try { me.pic = picHash(fs.readFileSync(picFile)); } catch { me.pic = ''; }
const validPic = (h) => typeof h === 'string' && /^[0-9a-f]{10}$/.test(h);
const isJpeg = (b) => b.length > 100 && b[0] === 0xff && b[1] === 0xd8;
const picLoads = new Map();
// Hämta en annan dators bild (en gång per version) och spara den här
function peerPic(p, cb) {
  const file = path.join(picCacheDir, `${p.id.replace(/[^0-9a-f]/g, '')}-${p.pic}.jpg`);
  if (fs.existsSync(file)) return cb(file);
  if (picLoads.has(file)) return picLoads.get(file).push(cb);
  picLoads.set(file, [cb]);
  const done = (ok) => { const cbs = picLoads.get(file) || []; picLoads.delete(file); for (const f of cbs) f(ok ? file : null); };
  const req = http.get({ host: p.ip, port: p.port, path: '/api/mypic', agent, timeout: 5000 }, (res) => {
    const chunks = []; let size = 0;
    res.on('data', (d) => { size += d.length; if (size > 400e3) req.destroy(); else chunks.push(d); });
    res.on('end', () => {
      const buf = Buffer.concat(chunks);
      if (res.statusCode !== 200 || !isJpeg(buf)) return done(false);
      try {
        for (const f of fs.readdirSync(picCacheDir)) if (f.startsWith(`${p.id}-`)) fs.rmSync(path.join(picCacheDir, f), { force: true });
        fs.writeFileSync(file, buf);
        done(true);
      } catch { done(false); }
    });
  });
  req.on('error', () => done(false));
  req.on('timeout', () => req.destroy());
}
const aiOn = () => settings.ai.enabled && !!settings.ai.model;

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
    ai: !!info.ai,
    botName: clip(info.bn, 20),
    pic: validPic(info.pic) ? info.pic : (info.pic === '' ? '' : (old && old.pic) || ''),
    ip: cleanIp(ip),
    port: Number(info.port) || PORT,
    lastSeen: Date.now(),
    manual: manual || (old && old.manual) || false,
  };
  const changed = !old || old.name !== p.name || old.avatar !== p.avatar || old.busy !== p.busy || old.ip !== p.ip
    || old.port !== p.port || old.ai !== p.ai || old.botName !== p.botName || old.pic !== p.pic;
  peers.set(p.id, p);
  if (changed) pushPeers();
  if (!old) {
    pullChat(p); // ny dator: hämta det vi har missat i chatten
    if (isBotLeader()) bot.onPlayerJoined(p.name);
  }
}

function beaconPayload() {
  return { app: 'squad-radio', v: VERSION, id: me.id, name: me.name, avatar: me.avatar, busy: me.busy, port: PORT, ai: aiOn(), bn: botNameOf(settings.ai), pic: me.pic };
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
  const body = JSON.stringify({ from: me.id, to: id, name: me.name, avatar: me.avatar, pic: me.pic, port: PORT, msg });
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
  return [...peers.values()].map(({ id, name, avatar, busy, ip, manual, pic }) => ({ id, name, avatar, busy, ip, manual, pic }));
}
function pushPeers() { notifyUi({ type: 'peers', peers: peerList() }); pushBot(); }

// ---------- AI-kompis ----------
// Bot-värd = den dator med AI påslaget som har lägst id. Alla andra låter bli att svara.
function botLeader() {
  let best = aiOn() ? { id: me.id, name: me.name, botName: botNameOf(settings.ai), self: true } : null;
  for (const p of peers.values()) if (p.ai && (!best || p.id < best.id)) best = { ...p, self: false };
  return best;
}
const isBotLeader = () => { const l = botLeader(); return !!(l && l.self); };
let lastBotStatus = '';
function pushBot() {
  const l = botLeader();
  const st = { type: 'bot', available: !!l, isMe: !!(l && l.self), hostName: l ? l.name : '', botName: l ? (l.botName || 'best_dad') : '' };
  const key = JSON.stringify(st);
  if (key === lastBotStatus) return;
  lastBotStatus = key;
  notifyUi(st);
}
const bot = createBot({
  getSettings: () => settings,
  getPlayers: () => [me.name, ...[...peers.values()].map((p) => p.name)].filter(Boolean),
  post: (text) => postBotMessage(text),
  log,
  memory: createMemory(path.join(dataDir, 'best_dad_minne.json'), log),
  isLeader: () => isBotLeader(),
});
function postBotMessage(text) {
  const m = cleanChat({ id: crypto.randomBytes(8).toString('hex'), ts: Date.now(), name: botNameOf(settings.ai), avatar: '🤖', text, bot: true });
  mergeChat([m]);
  notifyUi({ type: 'chat', msg: forUi(m) });
  for (const p of peers.values()) postJson(p, '/api/chat', { msg: m, from: me.id, port: PORT });
}
function maybeBot(m) {
  // Bara levande meddelanden kommer hit (inte historik), så klockskillnader mellan datorer spelar ingen roll
  if (!isBotLeader() || m.bot || m.to) return; // privata meddelanden lägger sig AI:n inte i
  try { bot.onChat(m, chat); } catch (e) { log('Botfel:', e.message); }
}
function timerDone(names, minutes) {
  const l = botLeader();
  if (!l) return;
  if (l.self) return bot.onTimerDone(names, minutes);
  postJson(l, '/api/bot-event', { type: 'timerDone', names, minutes });
}
function timerEvent(kind, names, minutes) {
  const l = botLeader();
  if (!l) return;
  if (l.self) return bot.onTimerEvent(kind, names, minutes);
  postJson(l, '/api/bot-event', { type: 'timerEvent', kind, names, minutes });
}

// ---------- Chatt ----------
// Varje dator sparar chatten själv. Nya meddelanden skickas till alla som är online,
// och när en dator dyker upp hämtar vi dess historik och slår ihop den med vår.
const CHAT_MAX = 500;
const chatFile = path.join(dataDir, 'chatt.json');

// ---------- Bilder och videoklipp ----------
const mediaDir = path.join(dataDir, 'media');
fs.mkdirSync(mediaDir, { recursive: true });
const MEDIA_TYPES = {
  'image/png': ['png', 'image', 20e6], 'image/jpeg': ['jpg', 'image', 20e6], 'image/webp': ['webp', 'image', 20e6],
  'image/gif': ['gif', 'image', 20e6], 'video/webm': ['webm', 'video', 200e6], 'video/mp4': ['mp4', 'video', 200e6],
};
const savedDir = path.join(path.dirname(recDir), 'Squad Radio bilder och klipp');
const validMediaId = (id) => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id);
const mediaPath = (att) => path.join(mediaDir, `${att.id}.${MEDIA_TYPES[att.mime][0]}`);
function validAtt(a) {
  return a && validMediaId(a.id) && MEDIA_TYPES[a.mime] && Number.isFinite(a.size) && a.size > 0 && a.size <= MEDIA_TYPES[a.mime][2];
}
const haveMedia = (att) => { try { return fs.statSync(mediaPath(att)).size === att.size; } catch { return false; } };
const downloading = new Set();
// Hämta bilagan från den dator som gav oss meddelandet
function fetchMedia(att, p) {
  if (!p || haveMedia(att) || downloading.has(att.id)) return;
  downloading.add(att.id);
  const final = mediaPath(att), part = `${final}.part`;
  const done = (ok) => {
    downloading.delete(att.id);
    if (ok) { fs.renameSync(part, final); notifyUi({ type: 'mediaReady', id: att.id }); } else { fs.rmSync(part, { force: true }); }
  };
  const req = http.get({ host: p.ip, port: p.port, path: `/api/media/${att.id}`, agent, timeout: 15000 }, (res) => {
    if (res.statusCode !== 200) { res.resume(); return done(false); }
    const out = fs.createWriteStream(part);
    let size = 0;
    res.on('data', (d) => { size += d.length; if (size > att.size) req.destroy(); });
    res.pipe(out);
    out.on('finish', () => done(size === att.size));
    out.on('error', () => done(false));
    res.on('error', () => done(false));
  });
  req.on('error', () => done(false));
  req.on('timeout', () => req.destroy());
}

// Privata meddelanden: "to" = namnen på mottagarna (avsändaren ser dem också)
const validTo = (to) => Array.isArray(to) && to.length > 0 && to.length <= 8 && to.every((n) => typeof n === 'string' && n.length && n.length <= 24);
const lc = (s) => String(s || '').toLowerCase();
const canSee = (m, name) => !m.to || lc(m.name) === lc(name) || m.to.some((n) => lc(n) === lc(name));
// /clear: allt äldre än det här visas inte och tas inte emot igen
const clearFile = path.join(dataDir, 'chatt-rensad.txt');
let chatClearedAt = 0;
try { chatClearedAt = Number(fs.readFileSync(clearFile, 'utf8')) || 0; } catch { /* aldrig rensad */ }
function validChat(m) {
  return m && typeof m.id === 'string' && m.id.length <= 32 && typeof m.text === 'string'
    && (m.text.length || validAtt(m.att)) && m.text.length <= 500 && Number.isFinite(m.ts) && typeof m.name === 'string';
}
function cleanChat(m) {
  const c = { id: clip(m.id, 32), ts: Math.round(m.ts), name: clip(m.name, 24), avatar: clip(m.avatar, 8), text: clip(m.text, 500) };
  if (validAtt(m.att)) c.att = { id: m.att.id, mime: m.att.mime, size: m.att.size, kind: MEDIA_TYPES[m.att.mime][1] };
  if (m.bot === true) c.bot = true;
  if (validTo(m.to)) c.to = m.to.map((n) => clip(n, 24));
  return c;
}
// Till appfönstret: tala om vilka bilagor som finns här
const forUi = (m) => (m.att ? { ...m, att: { ...m.att, ready: haveMedia(m.att) } } : m);
const chatForUi = () => chat.map(forUi);
let chatSaveTimer = null;
function saveChat() {
  clearTimeout(chatSaveTimer);
  chatSaveTimer = setTimeout(() => {
    try { fs.writeFileSync(chatFile, JSON.stringify(chat)); } catch (e) { log('Kunde inte spara chatten:', e.message); }
  }, 300);
}
// Lägg till meddelanden vi inte har. Returnerar de nya.
function mergeChat(list, source) {
  const added = [];
  for (const raw of list || []) {
    if (!validChat(raw) || chatIds.has(raw.id) || raw.ts <= chatClearedAt) continue;
    const m = cleanChat(raw);
    chatIds.add(m.id);
    chat.push(m);
    added.push(m);
    if (m.att && source) fetchMedia(m.att, source);
  }
  if (!added.length) return added;
  chat.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  if (chat.length > CHAT_MAX) {
    for (const m of chat.splice(0, chat.length - CHAT_MAX)) {
      chatIds.delete(m.id);
      if (m.att) fs.rm(mediaPath(m.att), { force: true }, () => {});
    }
  }
  saveChat();
  return added;
}
// Läs in chatten först här, när allt den behöver är definierat
let chat = [];
try { chat = JSON.parse(fs.readFileSync(chatFile, 'utf8')).filter(validChat).map(cleanChat); } catch (e) { if (e.code !== 'ENOENT') log('Chattfel:', e.message); chat = []; }
const chatIds = new Set(chat.map((m) => m.id));
function postJson(p, pathName, obj) {
  const body = JSON.stringify(obj);
  const req = http.request({
    host: p.ip, port: p.port, path: pathName, method: 'POST', agent, timeout: 4000,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, (res) => res.resume());
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
  req.end(body);
}
function pullChat(p) {
  const req = http.get({ host: p.ip, port: p.port, path: `/api/chat?name=${encodeURIComponent(me.name || '')}`, agent, timeout: 4000 }, (res) => {
    const chunks = []; let size = 0;
    res.on('data', (d) => { size += d.length; if (size > 2e6) req.destroy(); else chunks.push(d); });
    res.on('end', () => {
      try {
        const list = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const added = mergeChat(list, p);
        // Bilagor vi har meddelandet till men inte filen (t.ex. avbruten nedladdning)
        for (const m of chat) if (m.att && !haveMedia(m.att) && list.some((x) => x.id === m.id)) fetchMedia(m.att, p);
        if (added.length) notifyUi({ type: 'chatHistory', messages: chatForUi(), newCount: added.length });
      } catch { /* ignore */ }
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
}
// Vilka spelare (inte AI:n) taggas med @namn i texten?
function mentionedPlayers(text) {
  const t = lc(text), found = [];
  const names = [...new Set([...peers.values()].map((p) => p.name))].sort((a, b) => b.length - a.length);
  for (const n of names) {
    const tag = '@' + lc(n);
    let i = t.indexOf(tag);
    while (i >= 0) {
      const next = t[i + tag.length];
      if ((i === 0 || /\s/.test(t[i - 1])) && (next === undefined || !/[\p{L}\p{N}_-]/u.test(next))) { found.push(n); break; }
      i = t.indexOf(tag, i + 1);
    }
  }
  return found;
}
function sendChat(text, att) {
  text = String(text || '').trim().slice(0, 500);
  if (att && !(validAtt(att) && haveMedia(att))) att = null;
  if ((!text && !att) || !me.name) return;
  // @namn på en spelare = privat meddelande (men inte om AI:n också är taggad)
  const botTag = '@' + lc(botNameOf(settings.ai));
  const l = botLeader();
  const botTagged = lc(text).includes(botTag) || (l && l.botName && lc(text).includes('@' + lc(l.botName)));
  const to = botTagged ? [] : mentionedPlayers(text).filter((n) => lc(n) !== lc(me.name));
  const m = cleanChat({ id: crypto.randomBytes(8).toString('hex'), ts: Date.now(), name: me.name, avatar: me.avatar, text, att, to: to.length ? to : undefined });
  mergeChat([m]);
  notifyUi({ type: 'chat', msg: forUi(m), mine: true });
  setImmediate(() => maybeBot(m));
  for (const p of peers.values()) if (canSee(m, p.name)) postJson(p, '/api/chat', { msg: m, from: me.id, port: PORT });
}
function clearChat() {
  chatClearedAt = Date.now();
  try { fs.writeFileSync(clearFile, String(chatClearedAt)); } catch { /* ignore */ }
  for (const m of chat) if (m.att) fs.rm(mediaPath(m.att), { force: true }, () => {});
  chat = [];
  chatIds.clear();
  saveChat();
  notifyUi({ type: 'chatHistory', messages: [] });
}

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
  if (url.pathname === '/api/mypic' && req.method === 'GET') {
    if (!me.pic) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(picFile).pipe(res);
  }
  if (url.pathname === '/api/ping') return json(res, 200, { ok: true, app: 'squad-radio' });
  if (url.pathname === '/api/chat' && req.method === 'GET') { const who = url.searchParams.get('name') || ''; return json(res, 200, chat.filter((m) => canSee(m, who))); }
  if (url.pathname === '/api/chat' && req.method === 'POST') {
    return readBody(req, 16 * 1024, (buf) => {
      try {
        const { msg, from, port } = JSON.parse(buf.toString('utf8'));
        const source = (from && peers.get(from)) || { ip: cleanIp(req.socket.remoteAddress), port: Number(port) || PORT };
        for (const m of mergeChat([msg], source)) { notifyUi({ type: 'chat', msg: forUi(m) }); maybeBot(m); }
      } catch { /* ignore */ }
      json(res, 200, { ok: true });
    });
  }
  if (url.pathname === '/api/bot-event' && req.method === 'POST') {
    return readBody(req, 8 * 1024, (buf) => {
      try {
        const e = JSON.parse(buf.toString('utf8'));
        const names = (Array.isArray(e.names) ? e.names : []).map((n) => clip(n, 24)).slice(0, 10);
        if (e.type === 'timerDone' && isBotLeader()) bot.onTimerDone(names, Number(e.minutes) || 20);
        if (e.type === 'timerEvent' && isBotLeader() && ['start', 'warn5'].includes(e.kind)) bot.onTimerEvent(e.kind, names, Number(e.minutes) || 20);
      } catch { /* ignore */ }
      json(res, 200, { ok: true });
    });
  }
  const mm = url.pathname.match(/^\/(?:api\/media|media)\/([0-9a-f]{16})$/);
  if (mm && req.method === 'GET') {
    const m = chat.find((x) => x.att && x.att.id === mm[1]);
    if (!m || !haveMedia(m.att)) { res.writeHead(404); return res.end(); }
    const file = mediaPath(m.att), size = m.att.size;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const headers = { 'Content-Type': m.att.mime, 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes', 'Cache-Control': 'max-age=86400' };
    if (range && (range[1] || range[2])) { // video-spolning
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': size });
    return fs.createReadStream(file).pipe(res);
  }
  if (url.pathname === '/api/msg' && req.method === 'POST') {
    return readBody(req, 256 * 1024, (buf) => {
      let m;
      try { m = JSON.parse(buf.toString('utf8')); } catch { return json(res, 400, {}); }
      if (!m || m.to !== me.id || typeof m.from !== 'string') return json(res, 404, {});
      // Lär känna avsändaren även om UDP inte når fram
      if (!peers.has(m.from) && m.name) {
        upsertPeer({ app: 'squad-radio', id: m.from, name: m.name, avatar: m.avatar, pic: m.pic, port: m.port || PORT }, req.socket.remoteAddress, false);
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
  // Profilbilder: egen bild sparas, andras hämtas från deras dator
  if (url.pathname === '/api/mypic' && req.method === 'POST') {
    return readBody(req, 400e3, (buf) => {
      if (!isJpeg(buf)) return json(res, 400, { error: 'Bilden blev konstig' });
      try { fs.writeFileSync(picFile, buf); } catch (e) { return json(res, 500, { error: e.message }); }
      me.pic = picHash(buf);
      sendBeacon();
      notifyUi({ type: 'myPic', pic: me.pic });
      json(res, 200, { pic: me.pic });
    });
  }
  if (url.pathname === '/api/mypic' && req.method === 'DELETE') {
    fs.rmSync(picFile, { force: true });
    me.pic = '';
    sendBeacon();
    notifyUi({ type: 'myPic', pic: '' });
    return json(res, 200, { pic: '' });
  }
  const pm = url.pathname.match(/^\/api\/pic\/([0-9a-f]{1,32})$/);
  if (pm && req.method === 'GET') {
    const send = (file) => {
      if (!file) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=31536000' });
      fs.createReadStream(file).on('error', () => res.end()).pipe(res);
    };
    if (pm[1] === me.id) return send(me.pic ? picFile : null);
    const p = peers.get(pm[1]);
    if (!p || !p.pic) return send(null);
    return peerPic(p, send);
  }
  if (url.pathname === '/api/upload' && req.method === 'POST') {
    const mime = String(url.searchParams.get('mime') || '').split(';')[0];
    const t = MEDIA_TYPES[mime];
    if (!t) return json(res, 415, { error: 'Den filtypen går inte att skicka' });
    const id = crypto.randomBytes(8).toString('hex');
    const file = path.join(mediaDir, `${id}.${t[0]}`);
    const out = fs.createWriteStream(file);
    let size = 0, tooBig = false;
    req.on('data', (d) => { size += d.length; if (size > t[2] && !tooBig) { tooBig = true; req.unpipe(out); out.destroy(); } });
    req.pipe(out);
    req.on('end', () => {
      if (tooBig) { fs.rmSync(file, { force: true }); return json(res, 413, { error: `För stor fil (max ${t[2] / 1e6} MB)` }); }
      out.on('close', () => json(res, 200, { id, mime, size, kind: t[1] }));
      out.end();
    });
    return;
  }
  if (url.pathname === '/api/save-media' && req.method === 'POST') {
    const id = url.searchParams.get('id');
    const m = chat.find((x) => x.att && x.att.id === id);
    if (!m || !haveMedia(m.att)) return json(res, 404, {});
    fs.mkdirSync(savedDir, { recursive: true });
    const dest = path.join(savedDir, `${stamp()} ${safeName(m.name)}.${MEDIA_TYPES[m.att.mime][0]}`);
    fs.copyFileSync(mediaPath(m.att), dest);
    openFolder(savedDir);
    return json(res, 200, { file: path.basename(dest) });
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
    type: 'welcome', id: me.id, version: VERSION, recDir, update: updateReady, settings, tones: TONES_UI, pic: me.pic,
    addresses: lanAddresses().map((a) => a.address), port: PORT,
  }));
  ws.send(JSON.stringify({ type: 'peers', peers: peerList() }));
  ws.send(JSON.stringify({ type: 'chatHistory', messages: chatForUi() }));
  lastBotStatus = ''; pushBot();

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    switch (m.type) {
      case 'hello': {
        const first = !me.name;
        me.name = clip(m.name, 24).trim();
        me.avatar = clip(m.avatar, 8);
        if (me.name && (settings.profile.name !== me.name || settings.profile.avatar !== me.avatar)) {
          settings.profile = { name: me.name, avatar: me.avatar };
          saveSettings();
        }
        sendBeacon();
        if (first) pollManual();
        break;
      }
      case 'chat':
        sendChat(m.text, m.att);
        break;
      case 'chatClear':
        clearChat();
        break;
      case 'saveSettings': {
        const before = JSON.stringify(settings.ai);
        settings = sanitizeSettings(m.settings, settings);
        saveSettings();
        if (settings.profile.name) { me.name = settings.profile.name; me.avatar = settings.profile.avatar; }
        if (JSON.stringify(settings.ai) !== before) sendBeacon();
        notifyUi({ type: 'settings', settings });
        pushBot();
        break;
      }
      case 'aiModels':
        bot.models().then((models) => ws.send(JSON.stringify({ type: 'aiModels', models })))
          .catch((e) => ws.send(JSON.stringify({ type: 'aiModels', error: e.message })));
        break;
      case 'aiTest':
        bot.test().then((text) => ws.send(JSON.stringify({ type: 'aiTest', ok: true, text })))
          .catch((e) => ws.send(JSON.stringify({ type: 'aiTest', ok: false, error: e.message })));
        break;
      case 'memoryList':
        ws.send(JSON.stringify({ type: 'memoryList', list: bot.memoryList(), isHost: isBotLeader() }));
        break;
      case 'memoryDelete':
        if (typeof m.name === 'string') bot.memoryForget(m.name);
        ws.send(JSON.stringify({ type: 'memoryList', list: bot.memoryList(), isHost: isBotLeader() }));
        break;
      case 'timerEvent':
        if (['start', 'warn5'].includes(m.kind)) timerEvent(m.kind, (Array.isArray(m.names) ? m.names : []).map((n) => clip(n, 24)).slice(0, 10), Number(m.minutes) || 20);
        break;
      case 'timerDone':
        timerDone((Array.isArray(m.names) ? m.names : []).map((n) => clip(n, 24)).slice(0, 10), Number(m.minutes) || 20);
        break;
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
