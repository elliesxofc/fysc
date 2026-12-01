// tunnel.js -- puts your FYSC server on the internet with a free Cloudflare quick tunnel,
// so Nightbot (and anyone you give the link to) can reach it while you stream.
//
//   npm run live     starts the server, the built-in proxy (proxy.js) AND the tunnel (use this one)
//   npm run tunnel   only the proxy + tunnel, for a server you already started with npm start
//
// The tunnel points at the proxy, never straight at the server: admin actions then only work
// from this PC, and visitors get rate limits. With npm run live the server also only listens on
// this PC (HOST=127.0.0.1), so the proxy is the only way in. --no-proxy skips the proxy (not recommended).
//
// You get an address like https://something-random.trycloudflare.com. It changes every time the
// tunnel starts, so after a restart copy your Nightbot commands again from commands.html (it
// picks up the new address by itself). No Cloudflare account needed.
//
// cloudflared is downloaded by itself into the runtime folder the first time (see runtime.js).
// If you'd rather install it yourself:  Windows: winget install --id Cloudflare.cloudflared
//                     macOS:   brew install cloudflared
//                     Linux:   https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
// If it's somewhere else, set CLOUDFLARED_PATH to the program's full path.
'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');

const PORT = Number(process.env.PORT) || 3333;
const WITH_SERVER = process.argv.includes('--with-server');
const USE_PROXY = !process.argv.includes('--no-proxy');
const { startProxy, ensureProxySecret } = require('./proxy');
const STATE_FILE = path.join(__dirname, 'tunnel.json');   // read by the server (/api/tunnel)
const children = [];

function findCloudflared() {
  const candidates = [process.env.CLOUDFLARED_PATH, require('./runtime').LOCAL, 'cloudflared'];
  if (process.platform === 'win32') {
    candidates.push('C:\\Program Files (x86)\\cloudflared\\cloudflared.exe', 'C:\\Program Files\\cloudflared\\cloudflared.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'));
  } else {
    candidates.push('/usr/local/bin/cloudflared', '/opt/homebrew/bin/cloudflared', '/usr/bin/cloudflared');
  }
  for (const c of candidates) {
    if (!c) continue;
    try { if (spawnSync(c, ['--version'], { stdio: 'ignore', timeout: 15000 }).status === 0) return c; } catch (e) {}
  }
  return null;
}

function waitForPort(port, ms) {
  const until = Date.now() + ms;
  return new Promise((resolve, reject) => {
    (function tryOnce() {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('error', () => { sock.destroy(); if (Date.now() > until) reject(new Error('the server did not start on port ' + port)); else setTimeout(tryOnce, 500); });
    })();
  });
}

function clearState() { try { fs.unlinkSync(STATE_FILE); } catch (e) {} }
function shutdown(code) {
  clearState();
  children.forEach(c => { try { c.kill(); } catch (e) {} });
  process.exit(code);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

(async () => {
  let cloudflared = findCloudflared();
  if (!cloudflared) {
    // not installed: get it by itself (official download into the runtime folder), then carry on
    console.log('\ncloudflared was not found -- getting it now (one time only).');
    cloudflared = await require('./runtime').ensureCloudflared(m => console.log('  ' + m));
  }
  if (!cloudflared) {
    console.log('\ncloudflared is not installed (or not found).');
    console.log('  Windows: winget install --id Cloudflare.cloudflared');
    console.log('  macOS:   brew install cloudflared');
    console.log('  Linux:   https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
    console.log('Then run this again (or set CLOUDFLARED_PATH to where cloudflared is).\n');
    process.exit(1);
  }

  if (USE_PROXY) ensureProxySecret();   // before the server starts, so it reads the same secret
  if (WITH_SERVER) {
    const env = Object.assign({}, process.env, { PORT: String(PORT) });
    if (USE_PROXY) env.HOST = '127.0.0.1';   // only the proxy (on this PC) can reach the server
    const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], { cwd: __dirname, stdio: 'inherit', env });
    children.push(server);
    server.on('exit', code => { console.log('[tunnel] the server stopped (code ' + code + '), stopping the tunnel too.'); shutdown(code || 0); });
  }
  try { await waitForPort(PORT, WITH_SERVER ? 120000 : 5000); }
  catch (e) {
    console.log('[tunnel] Nothing is running on port ' + PORT + '. Start the server first (npm start), or use: npm run live');
    shutdown(1);
  }

  let target = PORT;
  if (USE_PROXY) {
    target = startProxy({ port: PORT }).port;
    if (!WITH_SERVER) console.log('[tunnel] If the server was started before proxySecret.txt existed, restart it once so it only accepts the proxy on its website routes.');
  }
  // cloudflared is restarted when it stops, so a Cloudflare hiccup doesn't take the server down.
  // 429 = Cloudflare is limiting how many quick tunnels this internet connection can start
  // (too many in a short time); waiting a bit fixes it.
  const RETRY_WAIT_S = [20, 40, 60, 120, 300];
  let failsInARow = 0;
  function startTunnel() {
    clearState();
    const cf = spawn(cloudflared, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + target], { stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(cf);
    let url = null, rateLimited = false, configProblem = false;
    const onData = chunk => {
      const text = String(chunk);
      if (/status 429|Too Many Requests/i.test(text)) rateLimited = true;
      if (/config\.ya?ml/i.test(text) && /(error|failed|not supported)/i.test(text)) configProblem = true;
      if (!url) {
        const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && !/api\.trycloudflare\.com/i.test(m[0])) {
          url = m[0];
          failsInARow = 0;
          fs.writeFileSync(STATE_FILE, JSON.stringify({ url, pid: process.pid, port: PORT, startedAt: new Date().toISOString() }, null, 2));
          console.log('\n==============================================================');
          console.log('  Your FYSC server is live at:  ' + url);
          console.log('  Commands for Nightbot:        http://localhost:' + PORT + '/commands.html');
          console.log('  (copy them again after every restart -- the address changes)');
          if (USE_PROXY) console.log('  Admin pages and saving only work on this PC (built-in proxy).');
          console.log('==============================================================\n');
        }
      }
      if (/ERR|error/i.test(text) && !/Thank you for trying Cloudflare Tunnel/.test(text)) process.stderr.write('[cloudflared] ' + text);
    };
    cf.stdout.on('data', onData);
    cf.stderr.on('data', onData);
    const waitNote = setTimeout(() => { if (!url) console.log('[tunnel] Still waiting for Cloudflare to give an address... (check your internet connection)'); }, 30000);
    cf.on('exit', code => {
      clearTimeout(waitNote);
      children.splice(children.indexOf(cf), 1);
      clearState();
      if (!url) failsInARow++;
      const wait = RETRY_WAIT_S[Math.min(failsInARow, RETRY_WAIT_S.length) - 1] || 5;
      console.log('\n[tunnel] cloudflared stopped (code ' + code + ')' + (url ? ' -- the address ' + url + ' no longer works.' : '.'));
      if (rateLimited) console.log('[tunnel] Cloudflare says too many quick tunnels were started from your internet in a short time (429). That clears up by itself after a few minutes.');
      if (configProblem) console.log('[tunnel] cloudflared found a config.yml in your .cloudflared folder (in your user folder). Quick tunnels don\'t work with one: rename it (for example to config.yml.off) and it will work.');
      if (WITH_SERVER) console.log('[tunnel] FYSC itself keeps running on http://localhost:' + PORT + ' -- only the internet address is down.');
      console.log('[tunnel] Trying again in ' + wait + ' seconds... (Ctrl+C to stop)\n');
      setTimeout(startTunnel, wait * 1000);
    });
  }
  startTunnel();
})();
