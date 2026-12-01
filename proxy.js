// proxy.js -- FYSC's built-in grind proxy. It stands between the internet (the cloudflared tunnel)
// and server.js, so the server itself is only reachable from this PC.
//
//   internet -> cloudflared tunnel -> proxy.js (PROXY_PORT, default 3334) -> server.js (PORT, default 3333)
//
// What it does:
//   * Admin actions (admin panel, commands.html saving, scene settings, set subs/growth, merges, announcements...)
//     only work from this PC, never through the tunnel -- and admin password headers coming from the
//     internet are thrown away, so nobody can guess your admin password from outside.
//   * Old routes that change data without any password (like /insaneboost) are blocked from the internet.
//   * Rate limits: per visitor for pages, stricter for login/sign-up, and per channel for chat
//     commands (Nightbot sends everyone's commands from its own servers, so limiting its IP would
//     throttle your whole chat).
//   * Tells server.js the real visitor IP and proves the request came through the proxy
//     (X-Proxy-Secret, from proxySecret.txt -- made on the first start).
//
// You normally don't start this yourself: "npm run live" starts server + proxy + tunnel.
// "npm run proxy" starts only the proxy (for a server you already run with npm start).
// Settings (environment variables):
//   PORT=3333               where server.js runs
//   PROXY_PORT=3334         where the proxy listens (the tunnel points here)
//   PROXY_ADMIN_FROM_INTERNET=1   allow admin actions through the tunnel too (not recommended)
//   PROXY_PAGE_RATE=40      page/asset requests per second per visitor (burst = 3x)
//   PROXY_AUTH_RATE=10      login/sign-up attempts per minute per visitor
//   PROXY_CHAT_RATE=30      chat commands per 10 seconds per channel
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SECRET_FILE = path.join(__dirname, 'proxySecret.txt');

// The shared secret server.js checks (proxySecret.txt, first line). Made here if it doesn't exist yet.
function ensureProxySecret() {
  if (process.env.UPSTREAM_SECRET) return String(process.env.UPSTREAM_SECRET).trim();
  try {
    const s = fs.readFileSync(SECRET_FILE, 'utf8').split(/\r?\n/)[0].trim();
    if (s) return s;
  } catch (e) {}
  const s = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(SECRET_FILE, s + '\n');
  console.log('[proxy] created proxySecret.txt (server.js reads it on start)');
  return s;
}

// ---- which routes are admin-only, or blocked from the internet ----
// Admin actions: allowed from this PC only (unless PROXY_ADMIN_FROM_INTERNET=1).
const ADMIN_ANY = [
  /^\/admin(\/|$)/, /^\/web\/admin(\/|$)/, /^\/api\/commands\/key(\/new)?$/,
  /^\/removeChannel\//,   // (/refresh stays open: the !refresh Nightbot command uses it)
];
const ADMIN_POST = [
  /^\/api\/commands$/, /^\/api\/scene$/, /^\/channel\/postAudit$/, /^\/api\/public\/fakecounts\/postSubGain$/,
  /^\/announcement(\/schedule(\/cancel)?)?$/, /^\/perfConfig$/, /^\/effectEvent$/,
];
// Old routes that change data with no password at all, or private data: never from the internet.
const BLOCKED = [
  /^\/insaneboost\//, /^\/hype\//, /^\/nohype\//, /^\/private\//, /^\/top50_youtube_hexzd\/private\//,
  /^\/registerNewKey$/, /^\/activateNewKey$/, /^\/v1\/newDeviceSignature$/, /^\/postPromo$/,
  /^\/verification\//, /^\/est\/(youtube|tiktok)\/(post|import)/, /^\/est\/roblox_items\/newItem$/,
];
// Chat commands (Nightbot): limited per channel.
const CHAT = /^\/(post|postNew[A-Za-z]+|rename|flag|switch|collab|disstrack|nightbot)(\/|$)/i;
// Login / sign-up / claim: limited hard per visitor.
const AUTH = /^\/auth\/(login|signup|claim\/start)\//;
// Website grinding: limited per channel too.
const WEB_GRIND = /^\/web\/post\//;

// ---- simple token buckets ----
function makeLimiter(perSecond, burst) {
  const buckets = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t > 10 * 60 * 1000) buckets.delete(k); }, 60 * 1000).unref();
  return function allow(key) {
    const now = Date.now();
    let b = buckets.get(key);
    if (!b) { b = { tokens: burst, t: now }; buckets.set(key, b); }
    b.tokens = Math.min(burst, b.tokens + (now - b.t) / 1000 * perSecond);
    b.t = now;
    if (b.tokens < 1) return Math.ceil((1 - b.tokens) / perSecond);
    b.tokens -= 1;
    return 0;
  };
}

function isLoopback(addr) { return /^(::1|127\.|::ffff:127\.)/.test(addr || ''); }

function startProxy(opts) {
  opts = opts || {};
  const PORT = Number(opts.port || process.env.PORT) || 3333;
  const PROXY_PORT = Number(opts.proxyPort || process.env.PROXY_PORT) || (PORT + 1);
  const SECRET = ensureProxySecret();
  const ADMIN_FROM_INTERNET = process.env.PROXY_ADMIN_FROM_INTERNET === '1';
  const pageRate = Number(process.env.PROXY_PAGE_RATE) || 40;
  const authRate = Number(process.env.PROXY_AUTH_RATE) || 10;
  const chatRate = Number(process.env.PROXY_CHAT_RATE) || 30;
  const pageLimit = makeLimiter(pageRate, pageRate * 3);
  const authLimit = makeLimiter(authRate / 60, authRate);
  const chatLimit = makeLimiter(chatRate / 10, chatRate);

  const send = (res, code, text, extra) => {
    res.writeHead(code, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }, extra || {}));
    res.end(text);
  };

  const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { return send(res, 400, 'Bad request.'); }
    const method = (req.method || 'GET').toUpperCase();
    const remote = req.socket.remoteAddress;
    // Through cloudflared the connection comes from this PC, with the visitor's IP in Cf-Connecting-Ip.
    const fromInternet = !isLoopback(remote) || !!req.headers['cf-connecting-ip'];
    const clientIp = (isLoopback(remote) && req.headers['cf-connecting-ip']) ? String(req.headers['cf-connecting-ip']).trim() : String(remote || '').replace(/^::ffff:/, '');

    if (fromInternet) {
      if (BLOCKED.some(r => r.test(pathname))) return send(res, 403, 'Not available.');
      const adminRoute = ADMIN_ANY.some(r => r.test(pathname)) || (method !== 'GET' && method !== 'HEAD' && ADMIN_POST.some(r => r.test(pathname)));
      if (adminRoute && !ADMIN_FROM_INTERNET) {
        return send(res, 403, 'Admin actions only work on the PC that runs FYSC (open http://localhost:' + PORT + '/admin.html there).');
      }
      // Rate limits
      let wait = 0;
      const cidMatch = pathname.match(/^\/[^/]+\/([^/]+)/);
      if (AUTH.test(pathname)) wait = authLimit('auth:' + clientIp);
      else if (CHAT.test(pathname) || WEB_GRIND.test(pathname)) wait = chatLimit('chat:' + (cidMatch ? cidMatch[1] : clientIp));
      else wait = pageLimit('page:' + clientIp);
      if (wait) {
        // Nightbot only prints 2xx answers into chat, so chat commands get a readable 200.
        if (CHAT.test(pathname)) return send(res, 200, 'Slow down! Try again in ' + wait + 's.');
        return send(res, 429, 'Too many requests -- try again in ' + wait + 's.', { 'Retry-After': String(wait) });
      }
    }

    // Forward to server.js
    const headers = Object.assign({}, req.headers);
    delete headers['x-proxy-secret'];
    if (fromInternet && !ADMIN_FROM_INTERNET) { delete headers['x-admin-secret']; delete headers['x-admin-password']; }
    headers['x-proxy-secret'] = SECRET;
    headers['x-forwarded-for'] = clientIp;
    headers['x-real-ip'] = clientIp;
    headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || (fromInternet ? 'https' : 'http');
    headers.host = '127.0.0.1:' + PORT;

    let sent = 0;
    const upstream = http.request({ host: '127.0.0.1', port: PORT, method, path: req.url, headers, timeout: 30000 }, up => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', err => {
      if (res.headersSent) return res.destroy();
      send(res, err.message === 'timeout' ? 504 : 502, err.message === 'timeout' ? 'The FYSC server took too long to answer.' : 'The FYSC server is not running.');
    });
    req.on('data', chunk => {
      sent += chunk.length;
      if (sent > 512 * 1024) { upstream.destroy(); if (!res.headersSent) send(res, 413, 'Request too large.'); req.destroy(); }
    });
    req.pipe(upstream);
  });
  server.headersTimeout = 20000;
  server.requestTimeout = 60000;
  server.on('clientError', (err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e) {} });
  server.listen(PROXY_PORT, '127.0.0.1', () => {
    console.log('[proxy] listening on http://127.0.0.1:' + PROXY_PORT + ' -> server on port ' + PORT + (ADMIN_FROM_INTERNET ? ' (admin allowed from the internet!)' : ' (admin only from this PC)'));
  });
  server.on('error', err => { console.log('[proxy] could not start: ' + err.message); process.exit(1); });
  return { server, port: PROXY_PORT };
}

module.exports = { startProxy, ensureProxySecret };

if (require.main === module) startProxy();
