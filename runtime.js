// runtime.js -- lets FYSC install what it needs by itself, into the "runtime" folder next to it
// (nothing system-wide, no admin rights, no winget).
//   - Node.js:      Windows setup.bat / start.bat download it with get-node.ps1 when it's missing
//   - cloudflared:  ensureCloudflared() below, used by setup.js and tunnel.js
// Deleting the "runtime" folder removes everything again.
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const DIR = path.join(__dirname, 'runtime');
const LOCAL = path.join(DIR, 'cloudflared' + (process.platform === 'win32' ? '.exe' : ''));

// The file name of the official cloudflared build for this PC (null = no build for it).
function assetName() {
  const arch = process.arch;
  if (process.platform === 'win32') return arch === 'ia32' ? 'cloudflared-windows-386.exe' : 'cloudflared-windows-amd64.exe'; // arm64 Windows runs the amd64 build
  if (process.platform === 'linux') return arch === 'arm64' ? 'cloudflared-linux-arm64' : arch === 'arm' ? 'cloudflared-linux-arm' : arch === 'x64' ? 'cloudflared-linux-amd64' : null;
  if (process.platform === 'darwin') return arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz';
  return null;
}

// Downloads url into dest (follows redirects, shows a percentage).
function download(url, dest, log, hops) {
  hops = hops || 0;
  return new Promise((resolve, reject) => {
    if (hops > 6) return reject(new Error('too many redirects'));
    const req = https.get(url, { headers: { 'User-Agent': 'fysc-setup' } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).toString(), dest, log, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('download failed (HTTP ' + res.statusCode + ')')); }
      const total = Number(res.headers['content-length']) || 0;
      let got = 0, lastPct = -1;
      const part = dest + '.part';
      const out = fs.createWriteStream(part);
      res.on('data', c => {
        got += c.length;
        if (total && log) { const pct = Math.floor(got * 100 / total / 10) * 10; if (pct !== lastPct) { lastPct = pct; log('  ... ' + pct + '%'); } }
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => { try { fs.renameSync(part, dest); resolve(dest); } catch (e) { reject(e); } }));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.setTimeout(60000, () => req.destroy(new Error('the download stopped answering')));
    req.on('error', reject);
  });
}

function works(file) {
  try { return fs.existsSync(file) && spawnSync(file, ['--version'], { stdio: 'ignore', timeout: 20000 }).status === 0; } catch (e) { return false; }
}

// Returns the path of cloudflared in the runtime folder, downloading it first if it's not there yet.
// Returns null (and says why through log) if that isn't possible.
async function ensureCloudflared(log) {
  log = log || (() => {});
  if (works(LOCAL)) return LOCAL;
  const asset = assetName();
  if (!asset) { log('There is no cloudflared download for this system (' + process.platform + ' ' + process.arch + ').'); return null; }
  fs.mkdirSync(DIR, { recursive: true });
  const url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/' + asset;
  log('Downloading cloudflared (about 40 MB) from the official Cloudflare releases...');
  try {
    if (asset.endsWith('.tgz')) {
      const tgz = path.join(DIR, asset);
      await download(url, tgz, log);
      const r = spawnSync('tar', ['-xzf', tgz, '-C', DIR], { stdio: 'ignore' });
      fs.rmSync(tgz, { force: true });
      if (r.status !== 0) throw new Error('could not unpack the download');
      fs.chmodSync(LOCAL, 0o755);
    } else {
      await download(url, LOCAL, log);
      if (process.platform !== 'win32') fs.chmodSync(LOCAL, 0o755);
    }
  } catch (e) {
    fs.rmSync(LOCAL + '.part', { force: true });
    log('Could not download cloudflared: ' + e.message);
    return null;
  }
  if (!works(LOCAL)) {
    fs.rmSync(LOCAL, { force: true });
    log('The downloaded cloudflared does not start on this PC, so it was removed again.');
    return null;
  }
  return LOCAL;
}

module.exports = { DIR, LOCAL, ensureCloudflared, works };
