// Token-gated API for the private mobile console
// (fysca_privateadminpanelmobile), mounted at /admin/api by server.js.
//
// The legacy admin routes either take no auth at all (/rename, /refresh,
// /removeChannel, ...) or check a secretCode that's hardcoded into
// admin.html's source. Everything here except /login needs a bearer token,
// and the only way to get one is the admin password, which lives on the
// server and never ships to the client.
//
// Configuration (env var wins over the file):
//   password   FYSC_ADMIN_PASSWORD   or "password"  in admin_panel_secret.json
//   jwt secret FYSC_ADMIN_JWT_SECRET or "jwtSecret" in admin_panel_secret.json
// Without a jwt secret, a random one is generated per boot, which works but
// signs the phone out every time the server restarts.

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const SECRET_FILE = path.join(__dirname, 'admin_panel_secret.json');
const TOKEN_TTL = '30d';
const LOCKOUT_MS = 15 * 60 * 1000;
const MAX_FAILURES_PER_IP = 5;
// Caps total failed logins across all IPs too, since x-forwarded-for can be
// spoofed to dodge the per-IP limit when the server isn't behind a proxy.
const MAX_FAILURES_GLOBAL = 30;
const CID_PATTERN = /^UC[\w-]{22}$/;
const MAX_NAME_LENGTH = 60;
const MAX_ANNOUNCEMENT_LENGTH = 500;

function readSecretFile() {
  try {
    return JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8'));
  } catch (e) {
    return {};
  }
}

// Read on every login rather than once at boot, so setting or changing the
// password doesn't need a server restart.
function configuredPassword() {
  return process.env.FYSC_ADMIN_PASSWORD || readSecretFile().password || '';
}

function passwordMatches(given, expected) {
  // Hashing both sides first gives timingSafeEqual equal-length inputs, so
  // the comparison time doesn't leak anything about the real password.
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function clientIp(req) {
  const forwarded = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
  return String(forwarded || req.socket.remoteAddress || '').split(',')[0].trim();
}

// Strips thousands separators/spaces people naturally type ("1,000,000")
// and returns a safe integer, or null if what's left isn't one.
function parseInteger(value) {
  const cleaned = String(value == null ? '' : value).replace(/[\s,_]/g, '');
  if (!/^-?\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) ? n : null;
}

module.exports = function mountAdminApi(app, deps) {
  const {
    FCData,
    setCurrentAnnouncement,
    scheduleAnnouncement,
    cancelScheduledAnnouncement,
    triggerGlobalRefresh,
    createFCChannel,
    removeFCChannel,
    loadPerfConfig,
    updatePerfConfig,
    applyEffectEventAction
  } = deps;

  const jwtSecret = process.env.FYSC_ADMIN_JWT_SECRET
    || readSecretFile().jwtSecret
    || crypto.randomBytes(48).toString('hex');

  const failuresByIp = new Map(); // ip -> { count, since }
  let globalFailures = { count: 0, since: Date.now() };

  function isLockedOut(ip) {
    const now = Date.now();
    if (now - globalFailures.since > LOCKOUT_MS) globalFailures = { count: 0, since: now };
    const entry = failuresByIp.get(ip);
    if (entry && now - entry.since > LOCKOUT_MS) failuresByIp.delete(ip);
    const ipCount = failuresByIp.has(ip) ? failuresByIp.get(ip).count : 0;
    return ipCount >= MAX_FAILURES_PER_IP || globalFailures.count >= MAX_FAILURES_GLOBAL;
  }

  function recordFailure(ip) {
    const entry = failuresByIp.get(ip) || { count: 0, since: Date.now() };
    entry.count += 1;
    failuresByIp.set(ip, entry);
    globalFailures.count += 1;
  }

  const router = express.Router();
  router.use(express.json({ limit: '16kb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.post('/login', (req, res) => {
    const expected = configuredPassword();
    if (!expected) {
      return res.status(503).json({ error: "The admin password isn't set on the server yet." });
    }
    const ip = clientIp(req);
    if (isLockedOut(ip)) {
      return res.status(429).json({ error: 'Too many wrong attempts. Try again in 15 minutes.' });
    }
    const given = (req.body && req.body.password) || '';
    if (!given || !passwordMatches(given, expected)) {
      recordFailure(ip);
      return res.status(401).json({ error: 'Wrong password.' });
    }
    failuresByIp.delete(ip);
    const token = jwt.sign({ sub: 'admin' }, jwtSecret, { expiresIn: TOKEN_TTL });
    const { exp } = jwt.decode(token);
    return res.json({ ok: true, token, expiresAt: exp * 1000 });
  });

  // Everything registered below this point needs a valid token.
  router.use((req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    try {
      req.admin = jwt.verify(token, jwtSecret);
      next();
    } catch (e) {
      res.status(401).json({ error: 'Not signed in.' });
    }
  });

  router.get('/session', (req, res) => {
    res.json({ ok: true, expiresAt: req.admin.exp * 1000 });
  });

  // One call backs every screen in the app: the ranked board, the live
  // announcement, and the schedule queue.
  router.get('/overview', (req, res) => {
    const channels = Object.values(FCData)
      .filter((c) => c && c.cid)
      .map((c) => ({
        cid: c.cid,
        name: c.renamedTo || c.cname || '(unnamed)',
        originalName: c.cname || '',
        renamed: !!c.renamedTo,
        image: c.cimage || '',
        subs: Math.round(c.subscriberCountRealEst || 0),
        gain: Math.round(c.estSubGain || 0)
      }))
      .sort((a, b) => b.subs - a.subs)
      .map((c, i) => Object.assign(c, { rank: i + 1 }));

    res.json({
      ok: true,
      serverTime: Date.now(),
      channels,
      announcement: global.currentAnnouncement,
      scheduled: global.scheduledAnnouncements.slice().sort((a, b) => a.sendAt - b.sendAt)
    });
  });

  router.post('/announcement', (req, res) => {
    const message = String((req.body && req.body.message) || '').trim().slice(0, MAX_ANNOUNCEMENT_LENGTH);
    setCurrentAnnouncement(message); // empty message takes the banner down
    res.json({ ok: true, announcement: global.currentAnnouncement });
  });

  router.post('/announcement/schedule', (req, res) => {
    const message = String((req.body && req.body.message) || '').trim().slice(0, MAX_ANNOUNCEMENT_LENGTH);
    if (!message) return res.status(400).json({ error: 'Write a message first.' });
    const scheduled = scheduleAnnouncement(message, req.body.sendAt);
    if (!scheduled) return res.status(400).json({ error: 'Pick a time in the future.' });
    res.json({ ok: true, scheduled });
  });

  router.post('/announcement/schedule/cancel', (req, res) => {
    const removed = cancelScheduledAnnouncement(String((req.body && req.body.id) || ''));
    if (!removed) return res.status(404).json({ error: 'That announcement already went out or was cancelled.' });
    res.json({ ok: true });
  });

  router.post('/refresh', (req, res) => {
    triggerGlobalRefresh();
    res.json({ ok: true });
  });

  router.post('/channels', (req, res) => {
    const cid = String((req.body && req.body.cid) || '').trim();
    if (!CID_PATTERN.test(cid)) {
      return res.status(400).json({ error: 'That doesn’t look like a channel ID (UC + 22 characters).' });
    }
    if (!createFCChannel(cid)) return res.status(409).json({ error: 'That channel is already on the board.' });
    res.json({ ok: true });
  });

  function findChannel(req, res) {
    const channel = FCData[req.params.cid];
    if (!channel) {
      res.status(404).json({ error: 'No channel with that ID on the board.' });
      return null;
    }
    return channel;
  }

  router.post('/channels/:cid/rename', (req, res) => {
    const channel = findChannel(req, res);
    if (!channel) return;
    // Empty name clears the override, so the board falls back to the
    // channel's original name.
    channel.renamedTo = String((req.body && req.body.name) || '').trim().slice(0, MAX_NAME_LENGTH);
    res.json({ ok: true, name: channel.renamedTo || channel.cname || '' });
  });

  router.post('/channels/:cid/subcount', (req, res) => {
    const channel = findChannel(req, res);
    if (!channel) return;
    const target = parseInteger(req.body && req.body.count);
    if (target === null || target < 0) return res.status(400).json({ error: 'Enter a whole number, 0 or more.' });
    // The board shows apiSubCount + subscriberCountTemp (see
    // startCalcAvgSubs), so offset by apiSubCount to make the number on
    // screen equal the one typed in, not apiSubCount more than it.
    const previous = Math.round(channel.subscriberCountRealEst || 0);
    channel.subscriberCountTemp = target - Math.round(channel.apiSubCount || 0);
    channel.subscriberCountRealEst = target;
    res.json({ ok: true, previous, current: target });
  });

  router.post('/channels/:cid/growth', (req, res) => {
    const channel = findChannel(req, res);
    if (!channel) return;
    const gain = parseInteger(req.body && req.body.gain);
    if (gain === null) return res.status(400).json({ error: 'Enter a whole number.' });
    channel.estSubGain = gain;
    channel.expiresNow = false;
    res.json({ ok: true, gain });
  });

  // Same as the legacy /removeChannel/:cid: takes the channel off the board
  // entirely (see removeFCChannel in server.js).
  router.post('/channels/:cid/remove', (req, res) => {
    if (!findChannel(req, res)) return;
    removeFCChannel(req.params.cid);
    res.json({ ok: true });
  });

  // Admin panel's Performance Mode and Growth Per Day switches (the Discord
  // bot's /admin performance and /admin growthperday). Send either or both
  // as true/false; the other keeps its current setting.
  router.get('/perf', (req, res) => {
    res.json(Object.assign({ ok: true }, loadPerfConfig()));
  });

  router.post('/perf', (req, res) => {
    const body = req.body || {};
    const changes = {};
    ['performanceMode', 'showDailyGain'].forEach((key) => {
      if (typeof body[key] === 'boolean') changes[key] = body[key];
    });
    if (!Object.keys(changes).length) return res.status(400).json({ error: 'Send performanceMode and/or showDailyGain as true or false.' });
    try {
      res.json(Object.assign({ ok: true }, updatePerfConfig(changes)));
    } catch (e) {
      res.status(500).json({ error: "Couldn't save the setting: " + e.message });
    }
  });

  // Admin panel's Random Effects card: action "enable", "disable" or "roll"
  // (roll one now).
  router.post('/effects', (req, res) => {
    const result = applyEffectEventAction(String((req.body && req.body.action) || ''));
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(Object.assign({ ok: true }, result));
  });

  // Answers unknown /admin/api routes here. Falling through to the rest of
  // the server hung any POST with a JSON body: express.json above has
  // already read the body, and fastify's own parser waited for it forever.
  router.use((req, res) => {
    res.status(404).json({ error: 'Unknown admin API route.' });
  });

  // Keeps malformed JSON bodies (and anything else thrown in here) as JSON
  // errors the app can show, instead of Express's default HTML error page.
  router.use((err, req, res, next) => {
    res.status(err.status || 500).json({ error: err.expose ? err.message : 'Server error.' });
  });

  app.use('/admin/api', router);
};
