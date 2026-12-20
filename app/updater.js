// Automatiska uppdateringar från GitHub Releases.
//
// 1. Programmet frågar GitHub om senaste versionen (vid start och varje timme).
// 2. Finns en nyare laddas SquadRadio.exe ner i bakgrunden och kontrolleras mot sin SHA-256.
// 3. Nästa gång programmet startar (eller när man trycker "Uppdatera nu") byts exe-filen ut:
//    den gamla döps om till SquadRadio.old.exe (det går även när den körs) och den nya läggs på plats.
'use strict';

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REPO = 'Mikael944/squad-radio';
const API = process.env.LT_UPDATE_API || `https://api.github.com/repos/${REPO}/releases/latest`;
const ASSET = process.env.LT_UPDATE_ASSET || 'SquadRadio.exe';
const CHECK_EVERY_MS = 3600 * 1000; // varje timme

function newer(a, b) { // är version a nyare än b?
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

function get(url, { json = false, file = null, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, {
      headers: { 'User-Agent': 'SquadRadio-updater', Accept: json ? 'application/vnd.github+json' : 'application/octet-stream' },
      timeout: 30000,
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).toString(), { json, file, redirects: redirects - 1 }));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode} för ${url}`)); }
      if (file) {
        const out = fs.createWriteStream(file);
        const hash = crypto.createHash('sha256');
        res.on('data', (d) => hash.update(d));
        res.pipe(out);
        out.on('finish', () => resolve(hash.digest('hex')));
        out.on('error', reject);
        res.on('error', reject);
        return;
      }
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve(json ? JSON.parse(text) : text); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Tidsgräns')));
    req.on('error', reject);
  });
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function createUpdater({ version, dataDir, exePath, log, enabled }) {
  const dir = path.join(dataDir, 'uppdatering');
  const metaFile = path.join(dir, 'info.json');
  const newExe = path.join(dir, ASSET);
  let busy = false;
  let timer = null;

  function readPending() {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (!newer(meta.version, version)) return null;
      if (!fs.existsSync(newExe) || sha256File(newExe) !== meta.sha256) return null;
      return meta;
    } catch { return null; }
  }

  function clearPending() {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // Byt ut exe-filen. Returnerar true om det gick.
  function swap() {
    const meta = readPending();
    if (!meta) return false;
    const oldExe = exePath.replace(/(\.exe)?$/i, (m) => `.old${m}`);
    try {
      try { fs.unlinkSync(oldExe); } catch { /* fanns inte */ }
      fs.renameSync(exePath, oldExe);
      try {
        fs.copyFileSync(newExe, exePath);
        if (process.platform !== 'win32') fs.chmodSync(exePath, 0o755);
      } catch (e) {
        fs.renameSync(oldExe, exePath); // ångra
        throw e;
      }
      log(`Uppdaterad från ${version} till ${meta.version}.`);
      clearPending();
      return meta.version;
    } catch (e) {
      log('Kunde inte byta ut programfilen:', e.message);
      return false;
    }
  }

  function launch(env) {
    spawn(exePath, [], { detached: true, stdio: 'ignore', env: { ...process.env, ...env } }).unref();
  }

  return {
    // Vid start: städa bort gammal fil och installera en färdig uppdatering.
    applyAtStartup() {
      if (!enabled) return false;
      const oldExe = exePath.replace(/(\.exe)?$/i, (m) => `.old${m}`);
      try { fs.unlinkSync(oldExe); } catch { /* ignore */ }
      if (!fs.existsSync(metaFile)) return false;
      if (!readPending()) { clearPending(); return false; }
      const v = swap();
      if (!v) return false;
      const env = { ...process.env };
      delete env.LT_CHILD;
      spawn(exePath, process.argv.slice(2), { detached: true, stdio: 'ignore', env }).unref();
      return true;
    },

    pendingVersion() { const m = enabled && readPending(); return m ? m.version : null; },

    // "Uppdatera nu": byt fil och starta den nya versionen. Den gamla ska avsluta direkt efteråt.
    installNow() {
      if (!enabled) return false;
      const v = swap();
      if (!v) return false;
      const env = { LT_UPDATED: '1' };
      launch(env);
      return v;
    },

    async check(onReady) {
      if (!enabled || busy) return;
      busy = true;
      try {
        const rel = await get(API, { json: true });
        const latest = String(rel.tag_name || '').replace(/^v/, '');
        if (!latest || !newer(latest, version)) return;
        const pending = readPending();
        if (pending && pending.version === latest) { onReady(latest); return; }
        const exe = (rel.assets || []).find((a) => a.name === ASSET);
        const sum = (rel.assets || []).find((a) => a.name === `${ASSET}.sha256`);
        if (!exe || !sum) { log('Ny version finns men saknar filer:', latest); return; }
        const expected = String(await get(sum.browser_download_url)).trim().split(/\s+/)[0].toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('Konstig checksumma');
        fs.mkdirSync(dir, { recursive: true });
        const part = `${newExe}.part`;
        log(`Laddar ner version ${latest}...`);
        const got = await get(exe.browser_download_url, { file: part });
        if (got !== expected) { fs.rmSync(part, { force: true }); throw new Error('Checksumman stämmer inte, kastar filen'); }
        fs.renameSync(part, newExe);
        fs.writeFileSync(metaFile, JSON.stringify({ version: latest, sha256: expected }));
        log(`Version ${latest} är nedladdad och klar.`);
        onReady(latest);
      } catch (e) {
        log('Uppdateringskoll misslyckades:', e.message);
      } finally {
        busy = false;
      }
    },

    start(onReady) {
      if (!enabled) return;
      const pv = this.pendingVersion();
      if (pv) onReady(pv);
      setTimeout(() => this.check(onReady), Number(process.env.LT_UPDATE_DELAY_MS || 15000));
      timer = setInterval(() => this.check(onReady), CHECK_EVERY_MS);
      timer.unref();
    },
  };
}

module.exports = { createUpdater, newer };
