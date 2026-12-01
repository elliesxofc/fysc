// setup.js -- checks and installs everything FYSC needs, then can start it.
// Windows: double-click setup.bat (it installs Node.js first if it's missing).
// Any system: run "npm run setup" or "node setup.js".
//
//   1. Node.js 18 or newer
//   2. the node modules (npm install) -- no Python or Visual Studio needed
//   3. cloudflared (only needed for "npm run live")
//   4. example channels (optional, only if you have no channel data yet)
//   5. start FYSC
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

process.chdir(__dirname);
const WIN = process.platform === 'win32';
const ok = m => console.log('  \x1b[32mOK\x1b[0m  ' + m);
const warn = m => console.log('  \x1b[33m!!\x1b[0m  ' + m);
const bad = m => console.log('  \x1b[31mXX\x1b[0m  ' + m);
const step = m => console.log('\n\x1b[1m' + m + '\x1b[0m');
// (all commands here are fixed strings, so one command line through the shell is safe -- and finds npm.cmd on Windows)
const run = (cmd, args) => spawnSync([cmd].concat(args).join(' '), { stdio: 'inherit', shell: true });
const has = (cmd, args) => { try { return spawnSync([cmd].concat(args || ['--version']).join(' '), { shell: true, encoding: 'utf8' }).status === 0; } catch (e) { return false; } };
const yes = process.argv.includes('--yes') || process.argv.includes('-y');

function ask(q) {
  if (yes || !process.stdin.isTTY) return Promise.resolve('');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(r => rl.question(q, a => { rl.close(); r(a.trim().toLowerCase()); }));
}

(async () => {
  console.log('\n=== HEXZD FYSC setup ===');

  // 1) Node.js
  step('1. Node.js');
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    bad('Node.js ' + process.versions.node + ' is too old -- FYSC needs 18 or newer. Get the LTS from https://nodejs.org');
    process.exit(1);
  }
  ok('Node.js ' + process.versions.node);

  // 2) node modules
  step('2. Node modules (npm install)');
  const r = run('npm', ['install', '--no-audit', '--no-fund']);
  if (r.status !== 0) {
    bad('npm install failed (see the messages above). Check your internet connection and run setup again.');
    process.exit(1);
  }
  const missing = ['express', 'axios', 'discord.js'].filter(m => !fs.existsSync(path.join(__dirname, 'node_modules', m)));
  if (missing.length) { bad('These modules are still missing: ' + missing.join(', ')); process.exit(1); }
  ok('all required modules are installed');
  const optional = ['tiktok-scraper', 'humanoid-js'].filter(m => !fs.existsSync(path.join(__dirname, 'node_modules', m)));
  if (optional.length) {
    warn('Optional: ' + optional.join(', ') + ' could not be built (they need Python + Visual Studio Build Tools).');
    warn('Everything works without them -- only the old TikTok estimate is off. Install Python and the');
    warn('"Desktop development with C++" build tools, then run setup again, if you want it.');
  } else ok('optional TikTok modules are installed too');

  // 3) cloudflared
  step('3. cloudflared (puts FYSC on the internet for Nightbot -- "npm run live")');
  if (has('cloudflared')) ok('cloudflared is installed');
  else if (WIN && has('winget', ['--version'])) {
    const a = await ask('  cloudflared is not installed. Install it now with winget? [Y/n] ');
    if (a === '' || a.startsWith('y')) {
      run('winget', ['install', '-e', '--id', 'Cloudflare.cloudflared', '--accept-source-agreements', '--accept-package-agreements']);
      if (has('cloudflared')) ok('cloudflared is installed');
      else warn('cloudflared was installed -- close this window and open a new one so it can be found.');
    } else warn('skipped. "npm start" works without it (only on this PC).');
  } else {
    warn('cloudflared is not installed. Get it here (only needed for "npm run live"):');
    warn(process.platform === 'darwin' ? 'brew install cloudflared' : 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
  }

  // 4) example channels (only when there is no channel data yet -- never overwrites yours)
  step('4. Example channels');
  const DATA = path.join(__dirname, 'fakecounts_data.json');
  const EXAMPLE = path.join(__dirname, 'fakecounts_data.example.json');
  if (fs.existsSync(DATA)) ok('you already have channel data (fakecounts_data.json) -- left as it is');
  else if (!fs.existsSync(EXAMPLE)) warn('fakecounts_data.example.json is missing -- FYSC starts with no channels');
  else {
    const a = await ask('  Start with 6 example channels, so the pages are not empty? [y/N] ');
    if (a.startsWith('y')) {
      fs.copyFileSync(EXAMPLE, DATA, fs.constants.COPYFILE_EXCL);
      ok('added the example channels (remove them later on the admin page, or delete fakecounts_data.json to start empty)');
    } else ok('starting with no channels -- they appear as your chat uses the commands');
  }

  // 5) start
  step('Done! FYSC is ready.');
  console.log('  npm run live  -> start FYSC and put it on the internet (Nightbot)');
  console.log('  npm start     -> start FYSC only on this PC');
  console.log('  then open http://localhost:' + (process.env.PORT || 3333));
  if (yes || !process.stdin.isTTY) return;
  const a = await ask('\n  Start FYSC now?  [1] live (Nightbot)   [2] only this PC   [Enter] no: ');
  if (a === '1') run('npm', ['run', 'live']);
  else if (a === '2') run('npm', ['start']);
})();
