// Bygger en fristående Windows-exe (Node "single executable application").
//   node scripts/build-exe.js <sökväg till node.exe för Windows, samma version som du kör>
// Resultat: dist/LAN-telefon.exe
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const build = path.join(root, 'build');
const dist = path.join(root, 'dist');
const nodeExe = process.argv[2] || process.execPath;
const out = path.join(dist, process.argv[3] || 'LAN-telefon.exe');
fs.mkdirSync(build, { recursive: true });
fs.mkdirSync(dist, { recursive: true });

const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit', cwd: root, shell: process.platform === 'win32' });

// 1. Packa ihop koden till en fil
require('esbuild').buildSync({
  entryPoints: [path.join(root, 'app/main.js')],
  bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  external: ['node:sea', 'bufferutil', 'utf-8-validate'],
  outfile: path.join(build, 'bundle.js'),
});

// 2. SEA-blob med appfönstret som inbäddad fil
fs.writeFileSync(path.join(build, 'sea-config.json'), JSON.stringify({
  main: 'build/bundle.js',
  output: 'build/sea-prep.blob',
  disableExperimentalSEAWarning: true,
  useCodeCache: false,
  assets: { 'ui.html': 'app/ui.html' },
}));
run(process.execPath, ['--experimental-sea-config', 'build/sea-config.json']);

// 3. Kopiera node.exe (utan dess signatur om osslsigncode finns) och spruta in blobben
fs.rmSync(out, { force: true });
try {
  execFileSync('osslsigncode', ['remove-signature', '-in', nodeExe, '-out', out], { stdio: 'ignore' });
} catch {
  fs.copyFileSync(nodeExe, out);
}
run('npx', ['postject', out, 'NODE_SEA_BLOB', 'build/sea-prep.blob',
  '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2']);
console.log('Klar:', out);
