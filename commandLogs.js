'use strict';
// Logs for the website admin panel ("Logs" tab):
//   1. who uses the most commands: per channel, website and chat counted apart, per day (kept 31 days) and in total;
//      plus, for chat, which chat users (Nightbot-User display name) type the most.
//   2. what admins did in the panel (merge, revert merge, remove, rename, add, sub count, growth, announcements ...),
//      newest first, so every admin can see what every other admin did. The last 1000 actions are kept.
// Both are saved to JSON files next to server.js (at most once every 30 s, through safeSaveJson) so a restart keeps them.
module.exports = function createCommandLogs(opts) {
  const path = require('path');
  const dir = opts.dir;
  const save = opts.safeSaveJson, load = opts.loadJsonWithFallback;
  const USAGE_FILE = path.join(dir, 'command_leaderboard.json');
  const ADMIN_FILE = path.join(dir, 'admin_actions.json');
  const KEEP_DAYS = 31, KEEP_ACTIONS = 1000, MAX_CHATTERS_PER_DAY = 5000;
  const TZ = opts.timeZone || 'Europe/Amsterdam';

  const fs = require('fs');
  let usage = {}; try { if (fs.existsSync(USAGE_FILE)) usage = load(USAGE_FILE) || {}; } catch (e) { usage = {}; }
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) usage = {};
  usage.total = usage.total || {};   // cid -> { web, chat }
  usage.days = usage.days || {};     // 'YYYY-MM-DD' -> { ch: { cid: { web, chat } }, chatters: { name: n } }
  let actions = []; try { if (fs.existsSync(ADMIN_FILE)) actions = load(ADMIN_FILE); } catch (e) { actions = []; }
  if (!Array.isArray(actions)) actions = [];

  const dayOf = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
  let dirtyUsage = false, dirtyActions = false;
  function flush() {
    if (dirtyUsage) { dirtyUsage = false; save(USAGE_FILE, usage, function (err) { if (err) console.log('[logs] could not save command_leaderboard.json', err.message || err); }); }
    if (dirtyActions) { dirtyActions = false; save(ADMIN_FILE, actions, function (err) { if (err) console.log('[logs] could not save admin_actions.json', err.message || err); }); }
  }
  setInterval(flush, 30000).unref();

  function prune() {
    const keys = Object.keys(usage.days).sort();
    while (keys.length > KEEP_DAYS) delete usage.days[keys.shift()];
  }
  const clip = (v, n) => String(v == null ? '' : v).slice(0, n);

  // via: 'web' or 'chat'. req: the express request (for the chat user's name).
  function command(cid, via, req) {
    if (typeof cid !== 'string' || !cid || cid.length > 300) return;
    via = via === 'chat' ? 'chat' : 'web';
    const t = usage.total[cid] || (usage.total[cid] = { web: 0, chat: 0 });
    t[via]++;
    const key = dayOf(Date.now());
    if (!usage.days[key]) { usage.days[key] = { ch: {}, chatters: {} }; prune(); }
    const d = usage.days[key];
    const c = d.ch[cid] || (d.ch[cid] = { web: 0, chat: 0 });
    c[via]++;
    if (via === 'chat' && req) {
      let name = '';
      try { const p = new URLSearchParams(String(req.headers['nightbot-user'] || '')); name = p.get('displayName') || p.get('name') || ''; } catch (e) { name = ''; }
      name = clip(name.trim(), 60);
      if (name && (d.chatters[name] || Object.keys(d.chatters).length < MAX_CHATTERS_PER_DAY)) d.chatters[name] = (d.chatters[name] || 0) + 1;
    }
    dirtyUsage = true;
  }

  // One admin panel action. fields: the form fields that matter (never passwords).
  function admin(entry) {
    actions.unshift({
      at: Date.now(), admin: clip(entry.admin, 300), action: clip(entry.action, 80),
      fields: entry.fields || {}, status: entry.status | 0
    });
    if (actions.length > KEEP_ACTIONS) actions.length = KEEP_ACTIONS;
    dirtyActions = true;
  }

  // period: 'today' | '7d' | '30d' | 'all'. nameOf(cid) -> display name.
  function report(period, nameOf) {
    const sum = {}, chatters = {};
    if (period === 'all') {
      for (const cid in usage.total) sum[cid] = { web: usage.total[cid].web || 0, chat: usage.total[cid].chat || 0 };
    } else {
      const n = period === '30d' ? 30 : period === '7d' ? 7 : 1;
      const keys = Object.keys(usage.days).sort().slice(-n);
      const today = dayOf(Date.now());
      for (const k of keys) {
        if (n === 1 && k !== today) continue;
        const d = usage.days[k];
        for (const cid in d.ch) { const s = sum[cid] || (sum[cid] = { web: 0, chat: 0 }); s.web += d.ch[cid].web || 0; s.chat += d.ch[cid].chat || 0; }
        for (const name in d.chatters) chatters[name] = (chatters[name] || 0) + d.chatters[name];
      }
    }
    const channels = Object.keys(sum).map(cid => ({ cid, name: nameOf(cid), web: sum[cid].web, chat: sum[cid].chat, total: sum[cid].web + sum[cid].chat }))
      .sort((a, b) => b.total - a.total).slice(0, 100);
    const topChatters = Object.keys(chatters).map(name => ({ name, count: chatters[name] })).sort((a, b) => b.count - a.count).slice(0, 50);
    const adminActions = actions.slice(0, 300).map(a => Object.assign({}, a, { adminName: nameOf(a.admin) }));
    return { period, since: period === 'all' ? null : Object.keys(usage.days).sort()[0] || null, channels, chatters: period === 'all' ? null : topChatters, adminActions };
  }

  return { command, admin, report, flush };
};
