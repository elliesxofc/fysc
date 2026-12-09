// server.js
// where your node app starts
var googleVersion = "1.20221011.02.00";
var googlePageLabel = "youtube.studio.web_20221011_02_RC00";
global.isRefreshing = false;
// Tracks which client IDs have already been told about the current
// refresh cycle, so each polling page (fysc3.html, top51display.html, etc.)
// gets its own one-time notice instead of racing for a single shared flag
// that whichever page polls first immediately resets for everyone else.
global.refreshAckedClients = new Set();
// we've started you off with Express (https://expressjs.com/)
// but feel free to use whatever libraries or frameworks you'd like through `package.json`.
var ytApiCookie = process.env.YT_COOKIE || "";
var ttApiCookie = process.env.TT_COOKIE || "";
var ttEndUrl = process.env.TT_END_URL || "";
var igApiCookie = process.env.IG_COOKIE || '';
const jwt = require('jsonwebtoken')
// (fastify + fastify-express used to sit in front of express here, only to
// hand every request straight to it -- ~0.5s of startup for nothing. The
// express app now listens on its own; see the bottom of this file.)
const express = require("express");
const app = express();
var convnetjs = require("convnetjs");
var Data = {};
var path = require('path');
var fs = require('fs');
var { safeSaveJson, loadJsonWithFallback, setSaveObserver } = require('./safeSave');
var { sendDiscordAlert } = require('./alerts');
// ---------------------------------------------------------------------------
// First start: create the files this server needs, so a fresh copy from GitHub
// runs without anyone's channels, keys or passwords in it. They are all in
// .gitignore -- they hold YOUR season's data and settings.
//   admin_panel_secret.json  "password" for admin.html / commands.html (empty = admin off)
//   commandKey.json          the key every Nightbot command sends (?key=...), made at random
//   Keys.json                the key the counter pages in views/ use
// ---------------------------------------------------------------------------
(function createMissingFiles() {
  var starters = {
    'fakecounts_data.json': {},
    'Keys.json': [{
      fromSiteDomain: 'localhost', apiKey: 'fysc-local-key', secretKey: 'fysc-local-secret',
      disabled: false, definedQuotaLimit: 1e15, hasGoneOverQuotaLimit: false, day: -9999,
      useOnlyForItsProperty: false, quotaLimitCounter: 0
    }],
    'command_usage.json': {},
    'channelAuth.json': {},
    'ytkeys.json': [],
    'verifyKeys.json': [],
    'admin_panel_secret.json': { password: '' },
    'commandKey.json': { key: require('crypto').randomBytes(18).toString('base64url') }
  };
  Object.keys(starters).forEach(function (name) {
    var file = path.join(__dirname, name);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, JSON.stringify(starters[name], null, 2));
      console.log('[setup] created ' + name);
    }
  });
})();

var CVData = {};
var TikTokData = {};
var HistoryData = {};
var PromoData = {};
var Recommendations = [];
var ItemData = {};
var IDData = {};
// loadJsonWithFallback (not a plain require()) so a corrupted or emptied-out
// fakecounts_data.json/Keys.json doesn't take the whole server down at boot
// -- it falls back to the last-known-good .bak snapshot that safeSaveJson
// below keeps next to each file, and self-heals the primary from it.
var FCData = loadJsonWithFallback(path.join(__dirname, 'fakecounts_data.json'));
var Keys = loadJsonWithFallback(path.join(__dirname, 'Keys.json'));
// Counts how many times each livechat command (the /post/:cid/<name>
// endpoints Nightbot/StreamElements custom commands hit) has actually been
// executed successfully, keyed by command name. Backs the "top 5 used
// commands" overlay.
var CommandUsage = loadJsonWithFallback(path.join(__dirname, 'command_usage.json'));
// Admin panel "Logs" tab: who uses the most commands (website + chat) and what admins did. See commandLogs.js.
var commandLogs = require('./commandLogs')({ dir: __dirname, safeSaveJson: safeSaveJson, loadJsonWithFallback: loadJsonWithFallback });
function trackCommand(name) {
  CommandUsage[name] = (CommandUsage[name] || 0) + 1;
}
// Password-only login per channel (no username -- the cid itself is the
// identity, same as every other self-service route here). Mirrors the same
// addition in fysca_devasset/server.js.
var crypto = require('crypto');
var CHANNEL_AUTH_FILE = path.join(__dirname, 'channelAuth.json');
var ChannelAuth = loadJsonWithFallback(CHANNEL_AUTH_FILE);

// --- helper processes ------------------------------------------------------
// Can start the Discord bot together with this one (see HELPERS),
// so only one cmd window is needed. They're stopped when this server exits
// (including its own crash-respawn), so copies never pile up.
var childProcess = require('child_process');
// Set FYSC_START_BOT=1 to start the Discord bot (fyscabot.js) together with this server.
var HELPERS = process.env.FYSC_START_BOT === '1' ? [
  { name: 'fyscabot', script: 'fyscabot.js', cwd: __dirname }
] : [
];
var helperProcs = {};
var stoppingHelpers = false;

function prefixLines(name, chunk) {
  return String(chunk).replace(/\r?\n$/, '').split(/\r?\n/).map(function (l) { return '[' + name + '] ' + l; }).join('\n') + '\n';
}

function startHelper(h) {
  if (stoppingHelpers) return;
  var p = childProcess.spawn(process.execPath, [h.script], { cwd: h.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  helperProcs[h.name] = p;
  p.stdout.on('data', function (d) { process.stdout.write(prefixLines(h.name, d)); });
  p.stderr.on('data', function (d) { process.stderr.write(prefixLines(h.name, d)); });
  p.on('error', function (err) { console.error('[' + h.name + '] failed to start:', err.message); });
  p.on('exit', function (code) {
    if (stoppingHelpers) return;
    console.log('[' + h.name + '] exited (' + code + '), restarting in 5s');
    setTimeout(function () { startHelper(h); }, 5000);
  });
}

function stopHelpers() {
  stoppingHelpers = true;
  Object.keys(helperProcs).forEach(function (k) { try { helperProcs[k].kill(); } catch (e) {} });
}
process.on('exit', stopHelpers);
HELPERS.forEach(startHelper);
// --- end helper processes --------------------------------------------------

// --- crash handling -------------------------------------------------------
// Nothing supervises this process (package.json's start script is just
// `node server.js &`, no pm2/forever/systemd), so an uncaught error used to
// mean the bot silently stayed down until someone happened to notice. This
// logs the crash to crash.log, posts a Discord alert, and respawns the
// process. If it's crashing on every boot rather than a one-off, it gives
// up restarting after MAX_RESTARTS within RESTART_WINDOW_MS instead of
// spinning forever and spamming the alert channel.
var DEPLOYMENT_TAG = '[fysca]'; // distinguishes this deployment's alerts from fysca_devasset's
var CRASH_LOG_PATH = path.join(__dirname, 'crash.log');
var CRASH_STATE_PATH = path.join(__dirname, 'crash_state.json');
var MAX_RESTARTS = 5;
var RESTART_WINDOW_MS = 60 * 1000;
var isHandlingFatal = false;

function recordRestartAndCheckLoop() {
  var state = { restarts: [] };
  try {
    state = JSON.parse(fs.readFileSync(CRASH_STATE_PATH, 'utf8'));
  } catch (err) { /* first crash ever, or the state file is missing/bad -- start fresh */ }
  var now = Date.now();
  state.restarts = (state.restarts || []).filter(function (t) { return now - t < RESTART_WINDOW_MS; });
  state.restarts.push(now);
  var isLooping = state.restarts.length > MAX_RESTARTS;
  try {
    fs.writeFileSync(CRASH_STATE_PATH, JSON.stringify(state));
  } catch (err) { /* best effort */ }
  return isLooping;
}

function handleFatal(kind, err) {
  if (isHandlingFatal) return; // a second fatal error mid-handling -- don't double-restart
  isHandlingFatal = true;

  var stack = (err && err.stack) || String(err);
  var logLine = '\n[' + new Date().toISOString() + '] ' + kind + '\n' + stack + '\n';
  console.error(logLine);
  try { fs.appendFileSync(CRASH_LOG_PATH, logLine); } catch (logErr) { console.error('Failed to write crash.log:', logErr); }

  var isLooping = recordRestartAndCheckLoop();

  var alertPromise = isLooping
    ? sendDiscordAlert(
        DEPLOYMENT_TAG + ' server crash-looping -- NOT restarting',
        kind + '\n' + stack + '\n\nHit ' + MAX_RESTARTS + '+ restarts within ' + (RESTART_WINDOW_MS / 1000) +
          's -- this looks like it crashes on every boot, so auto-restart has been stopped. Needs a manual fix.'
      )
    : sendDiscordAlert(DEPLOYMENT_TAG + ' server crashed: ' + kind, stack);

  alertPromise.finally(function () {
    if (isLooping) {
      process.exit(1);
      return;
    }
    try {
      var child = require('child_process').spawn(process.argv[0], process.argv.slice(1), {
        cwd: __dirname,
        detached: true,
        stdio: 'inherit'
      });
      child.unref();
    } catch (spawnErr) {
      console.error('[crash] Failed to respawn:', spawnErr);
    }
    process.exit(1);
  });
}

process.on('uncaughtException', function (err) { handleFatal('uncaughtException', err); });
process.on('unhandledRejection', function (reason) {
  handleFatal('unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)));
});

// Posts a Discord alert on an intentional stop (Ctrl+C, or a SIGTERM from
// whatever eventually supervises this), separate from handleFatal's crash
// alert above -- so "someone stopped it on purpose" doesn't look the same in
// the alert channel as "it crashed." Waits for the alert POST to actually
// finish before exiting, since process.exit() would otherwise cut it off.
var isShuttingDown = false;
function handleShutdownSignal(signal) {
  if (isShuttingDown || isHandlingFatal) return;
  isShuttingDown = true;
  console.log('[shutdown] Received ' + signal + ', shutting down...');
  sendDiscordAlert(
    DEPLOYMENT_TAG + ' server stopped',
    'Received ' + signal + ' at ' + new Date().toISOString(),
    9807270 // grey -- intentional stop, not a crash
  ).finally(function () {
    process.exit(0);
  });
}
process.on('SIGINT', function () { handleShutdownSignal('SIGINT'); });
process.on('SIGTERM', function () { handleShutdownSignal('SIGTERM'); });
// --- end crash handling ----------------------------------------------------

// --- save-failure alerts ---------------------------------------------------
// Saves run every 150s (UpdateDaemon1). If they keep failing -- most likely
// the drive this lives on dropped out, which has happened mid-stream -- the
// counts only exist in this process's memory until it's back, and closing
// the server would lose them. Alerts once a file has been failing for
// SAVE_ALERT_AFTER_MS (long enough to skip a one-off blip like antivirus
// briefly locking a file), and once more when every file saves again --
// two messages per outage, not one per 150s cycle.
var SAVE_ALERT_AFTER_MS = 2 * 60 * 1000;
var failingSaves = new Map(); // file name -> { since, error }
var saveOutageStart = null;
var saveFailureAlerted = false;

setSaveObserver(function (fullPath, err) {
  if (err && err.refusedEmpty) return; // the near-empty guard, not a disk problem
  var name = path.basename(fullPath);
  var now = Date.now();

  if (err) {
    if (saveOutageStart === null) saveOutageStart = now;
    var entry = failingSaves.get(name);
    if (!entry) failingSaves.set(name, entry = { since: now });
    entry.error = err.code || err.message;
    if (!saveFailureAlerted && now - entry.since >= SAVE_ALERT_AFTER_MS) {
      saveFailureAlerted = true;
      var lines = [];
      failingSaves.forEach(function (e, file) { lines.push(file + ': ' + e.error); });
      sendDiscordAlert(
        DEPLOYMENT_TAG + ' saves failing -- latest data is only in memory',
        'Failing since ' + new Date(saveOutageStart).toISOString() + '\n' + lines.join('\n') +
          '\n\nENOENT usually means drive ' + path.parse(__dirname).root + ' disconnected. Reconnect it and ' +
          'saves resume on their own. Do NOT close the server until they do.'
      );
    }
    return;
  }

  if (!failingSaves.delete(name) || failingSaves.size > 0) return;
  if (saveFailureAlerted) {
    var minutes = Math.round((now - saveOutageStart) / 60000);
    sendDiscordAlert(
      DEPLOYMENT_TAG + ' saves working again',
      'Every file is saving again after about ' + minutes + ' min of failures. Nothing in memory was lost.',
      3066993 // green
    );
  }
  saveFailureAlerted = false;
  saveOutageStart = null;
});
// --- end save-failure alerts -----------------------------------------------

var synaptic = require('synaptic');
global.Minutes = new Date().getMinutes();
//global.twitter = require('./twitter');
global.deepqlearning = require("./auditDeepQ.js");
global.AlgorithmsBoosts = {};

global.Battle = {
    "battle": false,
    "from": "",
    "to": "",
    "timeToBattleSeconds": 600,
    "maxBattleSeconds": 600
};
global.Minutes = new Date().getMinutes();
//global.twitter = require('./twitter');
global.deepqlearning = require("./auditDeepQ.js");

// four possible steps for recreation of yt audit system:
// one: channel id.
// two: view count
// three: api count
// finally four: estimate count

var num_inputs = 3; // 9 eyes, each sees 3 numbers (wall, green, red thing proximity)
var num_actions = 2; // 5 possible angles agent can turn
var temporal_window = 10; // amount of temporal memory. 0 = agent lives in-the-moment :)
var network_size = num_inputs*temporal_window + num_actions*temporal_window + num_inputs;
console.log(network_size);
// the value function network computes a value of taking any of the possible actions
// given an input state. Here we specify one explicitly the hard way
// but user could also equivalently instead use opt.hidden_layer_sizes = [20,20]
// to just insert simple relu hidden layers.
var layer_defs = [];
layer_defs.push({type:'input', out_sx:1, out_sy:1, out_depth:network_size});
layer_defs.push({type:'fc', num_neurons: 50, activation:'relu'});
layer_defs.push({type:'fc', num_neurons: 50, activation:'relu'});
layer_defs.push({type:'regression', num_neurons:num_actions});

// options for the Temporal Difference learner that trains the above net
// by backpropping the temporal difference learning rule.
var tdtrainer_options = {learning_rate:0.3, momentum:0.1, batch_size:64, l2_decay:0.01};

var opt = {};
opt.temporal_window = temporal_window;
opt.experience_size = 3000;
opt.start_learn_threshold = 10;
opt.gamma = 0.8;
opt.learning_steps_total = 2000;
opt.learning_steps_burnin = 3000;
opt.epsilon_min = 0.05;
opt.epsilon_test_time = 0.05;
opt.layer_defs = layer_defs;
opt.tdtrainer_options = tdtrainer_options;
global.Algorithms = require('softmax');
global.reccTop10 = [];
global.algorithms = [];
/* 
new Algorithms({
    arms: 2
});
*/

global.secondalgorithms = new Algorithms({
    arms: 2
});
global.temp = {};
function hypeReward() {
    temp = {};
    reccTop10 = [];
    for (const [key, dat] of Object.entries(FCData)) {
        if (!algorithms[key]) {
            algorithms[key] = new Algorithms({
                arms: 2
            });
        }
        if (!dat.likes && !dat.dislikes) {
            dat.likes = 0;
            dat.dislikes = 0;
        }
        if (!dat.dislikeImpact && !dat.likeImpact && !dat.likesPred && !dat.dislikesPred) {
            dat.dislikeImpact = 0;
            dat.likeImpact = 0;
            dat.likesPred = 0;
            dat.dislikesPred = 0;
        }
        //if(recommendedVideo(videoScore(dat.statistics.likeCount, dat.statistics.dislikeCount)) >= 1) {
        dat.likesPred += Wilson(dat.likeImpact, dat.dislikeImpact);
        dat.dislikesPred += Wilson(dat.dislikeImpact, dat.likeImpact);
        dat.dislikeImpact += Wilson(dat.dislikes, dat.likes);
        dat.likeImpact += Wilson(dat.likes, dat.dislikes);
        algorithms[key].select().then((arm) => {
            if (arm == 0) {
                //temp[key] = { videoTitle: dat.cname, channelLink: 'https://youtube.com/' + dat.cUrl, predLikes: Math.round(dat.likesPred), predDislikes: Math.round(dat.dislikesPred), Likes: Math.round(dat.likes), Dislikes: Math.round(dat.dislikes) };
                //reccTop10.push(temp[key]);
                dat.estSubGain += random(1,4);
            }
            algorithms[key].reward(0, Math.round(dat.likesPred));
            algorithms[key].reward(1, Math.round(dat.dislikesPred));
        });
        //}
    }
}

var brain = new deepqlearning.Brain(num_inputs, num_actions, opt); // woohoo

global.brainAudit = []

global.brainAuditDrops = []

global.brainAuditIsDrops = []

brainAuditDrops["audit"] = new deepqlearning.Brain(num_inputs, num_actions, opt);

function random(from, to) {
  return Math.floor(Math.random() * (to - from)) + from;
}
var htmlPath = path.join(__dirname, 'views');

// Images/fonts/media (avatars, fire GIFs, arrows, watermark...) are cached
// by the browser/OBS for a day instead of re-requested on every page load.
// HTML/CSS/JS keep the default (always revalidated), so edits to the
// boards still show up right away. Swapping an image for a new one under
// the SAME filename can take up to a day to show -- rename it instead.
var STATIC_MEDIA_RE = /\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|mp3|mp4|webm)$/i;
app.get('/favicon.ico', function (req, res) { res.status(204).end(); });   // no icon file: answer quietly instead of a 404
app.use(express.static(htmlPath, {
  setHeaders: function (res, filePath) {
    if (STATIC_MEDIA_RE.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=86400');
  }
}));
global._signatures = [];
function DetermineAuditNum(ascore, bscore, currentFollowers) {
	var f = ascore;
	var lf = bscore;
	return ((currentFollowers - (ascore + bscore/(bscore + ascore)) + currentFollowers/currentFollowers));
}
function makeid(length) {
  var result = "";
  var characters =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"; //-_
  var charactersLength = characters.length;
  for (var i = 0; i < length; i++) {
    result += characters.charAt(Math.floor(Math.random() * charactersLength));
  }
  return result;
}
function verifyKeyFinder() {
	var newVKey = "verify_"+makeid(36);
	let TikTokScraper; try { TikTokScraper = require('tiktok-scraper'); } catch (e) { return; } // optional package
	// User feed by username
(async () => {
    try {
        const posts = await TikTokScraper.getUserProfileInfo('charlidamelio', {verifyFp: newVKey});
        console.log(newVKey, " works for TikTok!");
	var d = require('./verifyKeys.json');
	d.push(newVKey);
	saveverifykeysdata(d);
    } catch (error) {
        console.log(newVKey, " does not work for TikTok!!");
    }
})();
}
//npm install js-twitter-scraper
var network = new synaptic.Architect.Perceptron(1, 256, 2);
var AuditNetwork = new synaptic.Architect.Perceptron(2, 1, 3);
var didAudit = [];
var anomalies = [];
var anomalies2 = [];
var anomaliesInc = [];
//const tf = requfire('@tensorflow/tfjs')
var funcTimers = [];
var funcTimers1 = [];
var funcTimers2 = [];
var sessIds = [];
var request = require("request");
var RandomForestClassifier = require('random-forest-classifier').RandomForestClassifier;
var bodyParser = require('body-parser')
global.g = [];
global.M11 = [];
app.use(bodyParser.urlencoded({ extended: false }))
//npm i clusters
// app.js - code snippet
// parse application/json
//app.use(bodyParser.json())
function valLimit(val, max) {
  return val < max ? max : max;
}

var tiktokProxies = [

  'https://t1chapi.glitch.me/api/tiktok/',
  'https://malachite-oceanic-gong.glitch.me/api/tiktok/'

];
var REALCOUNTURLs = ["https://api.allorigins.win/", 'https://cors-anywhere.herokuapp.com/'];
// No "json spaces" -- pretty-printing padded every JSON reply by ~15% for
// nothing (only browsers/Nightbot read these, never people).
let cors = require('cors')
app.use(cors())
function getUrlParameter(f, name) {
    name = name.replace(/[\[]/, '\\[').replace(/[\]]/, '\\]');
    var regex = new RegExp('[\\?&]' + name + '=([^&#]*)');
    var results = regex.exec(f);
    return results === null ? '' : decodeURIComponent(results[1].replace(/\+/g, ' '));
};
function spam(currentCount,lastCount) {
    return (currentCount / lastCount) > (lastCount/currentCount);
}
function getUserInfo() {
}
function Wilson(upvotes, downvotes) {
  var n = upvotes + downvotes;
  // if n == 0.0 { return 0 } will return false results
  if (upvotes == 0) {
    return 0;
  }
  var phat = upvotes / n;
  var z = 100.0; // for 0.95 confidentiality
  var lower =
    (phat +
      (z * z) / (2 * n) -
      (z * Math.sqrt(phat * (1 - phat) + (z * z) / (4 * n))) / n) /
    (1 + (z * z) / n);
  return lower;
}
global.isBigAudit = [];
function goalManager(num) {
  if (num < 10) return 10;
  const exponent = Math.floor(Math.log10(num));
  const factor = Math.ceil(num / 10 ** exponent);
  const final = factor * 10 ** exponent;
  return final - num;
}
function clamp(val, min, max) {
  return val > max ? max : val < min ? min : val;
}
//ar synaptic = require('synaptic');
//var network = new synaptic.Architect.Perceptron(2, 2, 2);
function argMax(array) {
  return array.map((x, i) => [x, i]).reduce((r, a) => (a[0] > r[0] ? a : r))[1];
}
global.isRecommended  = function (howManySubs, Score) {
    network.propagate(3.3, [random(Score,(howManySubs/Score)),random(Score,(howManySubs/Score))]);
    var r = network.activate([howManySubs]);
    return {positive: (r <= Score), negative: (r >= Score), auditProb: Math.abs((r*howManySubs/Score))};
}
global.auditSubCount = function (subCountArray) {
	var loss = [], gained = [];
	subCountArray.forEach((e) => {
		var deter = isRecommended(e.lastSubscriberCount, e.lastScore);
		if(deter.positive == true && e.auditProb >= 89) {
			gained.push(e.lastScore);
		} else if(gained.negative == true && e.auditProb >= 89) {
			loss.push(e.lastScore);
		} else {
			loss.push(0);
			gained.push(0);
		}
	});
	return {auditLoss: loss, auditGained: gained};
}
global.youtubeAuditAlgorithm = function () {
	
}

// four possible steps for recreation of yt audit system:
// one: channel id.
// two: view count
// three: api count
// finally four: estimate count

global.isAudit = function (cid, howmanysubs, abbrCount, estCount) {
	//console.log(brain.forward([cid, howmanysubs, abbrCount, estCount]));
	var args = brain.forward([cid, howmanysubs, abbrCount, estCount]);
	
	if(args == 0) {
		return "WAIT";
      } else if(args == 1) {
		//brain.backward(1);
		//network.propagate(3.3, [random(0,1),random(0,1)]);
		return "VALID";
	} else if(args == 2) {
		//brain.backward(2);
		//network.propagate(3.3, [random(0,1),random(0,1)]);
		return "INVALID";
	} else if(args == 3) {
		//brain.backward(2);
		//network.propagate(3.3, [random(0,1),random(0,1)]);
		return "INVALID";
	}
	//network.propagate(3.3, [cid, howmanysubs]);
	//brain.backward(0);
	//brain.backward([cid, howmanysubs, abbrCount, estCount]);
	return "WAIT";
}
class AnomalyDetection {
    constructor (opts) {
        opts = opts || {};

        /*
            - Confidence Interval -
                1s: 68.27%
                2s: 95.45%
                3s: 99.73%   <-- default
              3.5s: 99.9534%
                4s: 99.9936%
                ... ...a
            µ ± xs: erf(x/v2)
        */
        this.confidenceInterval = opts.confidenceInterval;

        /*
            - Return Type -
            1: true / false <- default
            2: anomaly ratio [x - µ] / (conf_interval * s)
        */
        this.returnType = opts.returnType || 1;

        /*
            - Trending Factor -
            t[0] = x[1], factor: 0~1
            t[n] = t[n-1] * (1 - factor) + factor * x[n]
        */
        this.trendingFactor = opts.trendingFactor;

        this.m_n = 0;

        this.m_oldM = 0.0;
        this.m_newM = 0.0;
        this.m_oldS = 0.0;
        this.m_newS = 0.0;

        this.t_old = null;
    }

    // will reset on next push
    clear () {
        this.m_n = 0;
    }

    push (value) {
        ++this.m_n;

        const mean = this.mean();
        const standardDeviation = this.standardDeviation();

        // initialize
        if (this.m_n === 1) {
            this.m_oldM = value;
            this.m_newM = value;

            this.m_oldS = 0.0;
        } else {
            this.m_newM = this.m_oldM + (value - this.m_oldM) / this.m_n;
            this.m_newS = this.m_oldS + (value - this.m_oldM) * (value - this.m_newM);

            // set up for next iteration
            this.m_oldM = this.m_newM;
            this.m_oldS = this.m_newS;
        }

        // update trend
        this.trend(value);

        const cisd = this.confidenceInterval * standardDeviation;
        const preamble = Math.abs(value - mean);

        if (this.returnType === 1) {
            return preamble > cisd;
        }

        return preamble / cisd;
    }

    pushMeta (value) {
        const anomaly = this.push(value);

        const mean = this.mean();
        const stddev = this.standardDeviation();

        const trend = this.t_old;

        return {
            anomaly, mean, stddev, trend
        };
    }

    mean () {
        if (this.m_n > 0) {
            return this.m_newM;
        }

        return 0.0;
    }

    variance () {
        if (this.m_n > 1) {
            return this.m_newS / (this.m_n - 1);
        }

        return 0.0;
    }

    standardDeviation () {
        return Math.sqrt(this.variance());
    }

    /*
        Weighted moving average
    */

    trend (value) {
        if (this.t_old === null) {
            this.t_old = value;
        }

        let last   = this.t_old;
        let factor = this.trendingFactor;

        this.t_old = last * (1 - factor) + factor * value;

        return this.t_old;
    }
}
// Loaded and trained on first use instead of at boot -- limdu plus this
// training run cost ~0.4s of every startup, and nothing currently calls
// spamClassifier() (its only caller chain, tsSpamDetection, is unused).
// Must stay lazy/after the synaptic Perceptrons above: limdu adds an
// enumerable Array.prototype method that breaks synaptic's network builder.
var spamClassifier1 = null;
function getSpamClassifier() {
  if (spamClassifier1) return spamClassifier1;
  var limdu = require('limdu');
  spamClassifier1 = new limdu.classifiers.NeuralNetwork();
    spamClassifier1.trainBatch([
      {input: [1], output: 0},  // not spam
      {input: [15], output: 1}, // spam
      {input: [11], output: 1},   // spam
      {input: [1], output: 0},  // not spam
      {input: [22], output: 1}, // spam
      {input: [6], output: 1},   // spam
      {input: [12], output: 0},  // not spam
      {input: [13], output: 0}, // spam
      {input: [14], output: 0},   // spam
      {input: [7], output: 1},   // spam
      {input: [10], output: 0}   // not spam
    ]);
  return spamClassifier1;
}
function spamClassifier(ourdata) {
  /*
    1 - SPAM
    2 - NOTSPAM
    [(is score higher?), (is gain higher?), (is subscribercounttemp low?)]
  */
//   var train_dataset = [
//     [1, 1, 0],
//     [0, 1, 0],
//     [1, 1, 1],
//     [0, 0, 1],
//     [1, 1, 1],
//     [0, 1, 0],
//     [1, 0, 0]
//   ];
//   var train_labels = save
//   var knn = new KNN(train_dataset, train_labels, {k:6}); // consider 2 nearest neighbors
//   return knn.predict(ourdata);
// }
// function reviewerModel(xTrain, yData, numOfEpochs) {
//   var model = [];
//   xTrain.forEach((e)=>{
//     for(var i = 0; i<numOfEpochs;i++) {
//       yData.forEach((e1)=>{
//         model.push({from: "xTrain", "to": "yData", "prob": (i/86400), "input": xTrain, "output": e1, "epochs": i});
//       });
//     }
//   });
//   return model;
    return getSpamClassifier().classify([ourdata]);
}
// Was a fresh random secret every boot, which meant every channel login
// token (see /auth/login, requireChannelAuth below) silently died on every
// restart no matter its own 7-day expiry. Persisting it to disk means a
// login now actually lasts the 7 days it claims to.
var TOKEN_SECRET_FILE = path.join(__dirname, 'tokenSecret.json');
function loadOrCreateTokenSecret() {
  try {
    var saved = JSON.parse(fs.readFileSync(TOKEN_SECRET_FILE, 'utf8'));
    if (saved && saved.secret) return saved.secret;
  } catch (e) {
    // no usable file yet -- generate and persist one below
  }
  var secret = makeid(100);
  try {
    fs.writeFileSync(TOKEN_SECRET_FILE, JSON.stringify({ secret: secret }));
  } catch (e) {
    console.log('[tokenSecret] failed to persist, staying in-memory for this run: ' + e.message);
  }
  return secret;
}
global.tokenSecret = loadOrCreateTokenSecret();
global.verifyAuth = (req, res, next) => {
	next();
}
// Server-side cooldown for the boost/event commands (Nightbot !commands).
// Nightbot's own per-user cooldown can be bypassed by moderators/the broadcaster,
// which let mods chain-trigger these back to back and grind estSubGain all day.
// This enforces a real floor per command-per-channel that nothing client-side
// can bypass, independent of whatever cooldown Nightbot is configured with.
var COMMAND_COOLDOWN_MS = 4000; // the stream PC's setting
var lastCommandUse = {};
// cooldownStatus defaults to 429 (a real rejection, for the /auth/* and
// /insaneboost callers that check response.ok / specific status codes).
// Pass 200 explicitly for a Nightbot-only route: Nightbot's $(urlfetch ...)
// only prints the response body back into chat on a 2xx status, so a 429
// here gets replaced with Nightbot's own generic "Remote Server Returned
// Code 429" instead of this message.
function cooldownFor(commandName, cooldownStatus) {
  cooldownStatus = cooldownStatus || 429;
  return function (req, res, next) {
    var key = commandName + ':' + req.params.cid;
    var now = Date.now();
    var last = lastCommandUse[key];
    if (last !== undefined && (now - last) < COMMAND_COOLDOWN_MS) {
      var waitMs = COMMAND_COOLDOWN_MS - (now - last);
      return res.status(cooldownStatus).send('Slow down! Try again in ' + Math.ceil(waitMs / 1000) + 's.');
    }
    lastCommandUse[key] = now;
    next();
  };
}
// Constant-time string compare (hashing first so different lengths don't
// throw in timingSafeEqual or leak the expected length).
function keysMatch(a, b) {
  var bufA = crypto.createHash('sha256').update(String(a)).digest();
  var bufB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(bufA, bufB);
}

// Shared secret proving a request really came from one of our Nightbot
// commands (they put it in the $(urlfetch ...) URL as ?key=...). Required
// by every /post, /postNew* and /rename route below (requireCommandKey),
// plus /nightbot/claim -- see nightbot_command_key_list.txt for the full
// list and the handful of routes that are deliberately exempt.
// Configured via FYSC_COMMAND_KEY or commandKey.json ({ "key": "..." }).
var COMMAND_KEY_FILE = path.join(__dirname, 'commandKey.json');
function loadCommandKey() {
  if (process.env.FYSC_COMMAND_KEY) return process.env.FYSC_COMMAND_KEY;
  try {
    var saved = JSON.parse(fs.readFileSync(COMMAND_KEY_FILE, 'utf8'));
    if (saved && saved.key) return String(saved.key);
  } catch (e) {
    // not configured
  }
  return null;
}
var COMMAND_KEY = loadCommandKey();
if (!COMMAND_KEY) {
  console.log('[commandKey] WARNING: no command key configured -- /nightbot/claim and the /post, /postNew* and /rename Nightbot commands are disabled. See COMMAND_KEY_FILE in server.js.');
}

// Gates every Nightbot command route that carries ?key=... in its URL --
// see nightbot_command_key_list.txt for the full list (grind/event
// commands, /postNew*, /rename, /nightbot/claim) and which ones are
// deliberately exempt (/postPromo, /refresh, read-only checks).
function requireCommandKey(req, res, next) {
  if (req.headers['x-admin-secret'] && isAdminSecret(req.headers['x-admin-secret'])) return next();   // admin.html
  if (!COMMAND_KEY) return res.status(503).send('This command is turned off until the server has a command key.');
  if (!req.query.key || !keysMatch(req.query.key, COMMAND_KEY)) return res.status(403).send('Missing or wrong command key.');
  next();
}

// --- admin secret for the legacy admin routes -------------------------
// These routes used to compare secretCode against a hardcoded string that
// was also hardcoded in views/admin.html -- which express.static serves to
// anyone, so the "secret" was public. They now check the same admin
// password the mobile console uses (adminApi.js: FYSC_ADMIN_PASSWORD or
// "password" in admin_panel_secret.json), which only lives on the server;
// admin.html asks for it instead of shipping it. Read on every call, same
// as adminApi.js, so changing the password doesn't need a restart.
var ADMIN_SECRET_FILE = path.join(__dirname, 'admin_panel_secret.json');
function adminPassword() {
  if (process.env.FYSC_ADMIN_PASSWORD) return process.env.FYSC_ADMIN_PASSWORD;
  try {
    return String(JSON.parse(fs.readFileSync(ADMIN_SECRET_FILE, 'utf8')).password || '');
  } catch (e) {
    return '';
  }
}
function isAdminSecret(given) {
  var expected = adminPassword();
  if (!expected || given === undefined || given === null || given === '') return false;
  return keysMatch(given, expected);
}
// For legacy admin GET routes, which have no body to carry secretCode --
// admin.html sends the password in an X-Admin-Secret header instead.
function requireAdminSecret(req, res, next) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (isAdminSecret(req.headers['x-admin-secret'] || (req.body && req.body.secretCode))) return next();
  return res.status(403).send('wtf');
}

// --- per-channel password auth ---------------------------------------
// scrypt (Node's built-in, no extra dependency) with a random salt per
// channel, stored as "salt:hash". crypto.timingSafeEqual on the compare
// so a wrong-password response can't be timed to leak how close it was.
function hashPassword(password) {
  var salt = crypto.randomBytes(16).toString('hex');
  var hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(password, stored) {
  var parts = (stored || '').split(':');
  if (parts.length !== 2) return false;
  var hashBuf = Buffer.from(parts[1], 'hex');
  var candidateBuf = crypto.scryptSync(password, parts[0], 64);
  if (hashBuf.length !== candidateBuf.length) return false;
  return crypto.timingSafeEqual(hashBuf, candidateBuf);
}
function saveChannelAuth() {
  try {
    fs.writeFileSync(CHANNEL_AUTH_FILE, JSON.stringify(ChannelAuth, null, 2));
  } catch (e) {
    console.log('[channelAuth] failed to save: ' + e.message);
  }
}

// --- proxy-only access for the website routes (opt-in) ------------------------------------------------
// The grinding site is meant to reach this server ONLY through grind-proxy, which sends the secret below in
// an X-Proxy-Secret header. The proxy's Origin allowlist is not protection -- Origin is just a header, a
// script can omit or fake it -- so this is what actually stops someone who knows this server's address from
// calling /web/*, /auth/* etc. directly and skipping the proxy.
// Turn it on by giving this server the SAME secret as UPSTREAM_SECRET in the proxy's .env, either as the
// UPSTREAM_SECRET environment variable or in a file called proxySecret.txt next to server.js (first line).
// With no secret configured nothing changes (every request is allowed, as before).
// Not covered on purpose: the legacy chat routes (/post, /rename, /collab, /disstrack...), which Nightbot
// calls directly with the command key.
var PROXY_SECRET = (function () {
  var v = String(process.env.UPSTREAM_SECRET || '').trim();
  if (v) return v;
  try { return fs.readFileSync(path.join(__dirname, 'proxySecret.txt'), 'utf8').split(/\r?\n/)[0].trim(); } catch (e) { return ''; }
})();
var PROXY_ONLY_RE = /^\/(web|auth|grind-mode|grind-budget)(\/|$)|^\/grind-budget-all$/;
if (PROXY_SECRET) {
  console.log('[proxySecret] website routes (/web, /auth, /grind-mode, /grind-budget) only accept requests from the proxy.');
  app.use(function (req, res, next) {
    if (!PROXY_ONLY_RE.test(req.path)) return next();
    var given = String(req.headers['x-proxy-secret'] || '');
    var a = Buffer.from(given), b = Buffer.from(PROXY_SECRET);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
    console.log('[proxySecret] refused ' + req.method + ' ' + req.path.slice(0, 60) + ' -- missing or wrong X-Proxy-Secret');
    return res.status(403).send('Not allowed.');
  });
} else {
  console.log('[proxySecret] WARNING: no UPSTREAM_SECRET / proxySecret.txt set -- anyone who can reach this server directly can skip the proxy (and its limits) on the website routes.');
}

// --- logout that really logs out ---------------------------------------------------------------------
// A login token is valid for 7 days and used to keep working after "Log out" (the browser just forgot it).
// POST /web/logout (through the proxy) now blacklists it. Kept in memory only: that is fine because
// global.tokenSecret is also in memory, so a restart already invalidates every token.
var revokedTokens = {};   // sha256(token) -> when the token would have expired anyway (ms)
function tokenFingerprint(token) { return crypto.createHash('sha256').update(String(token)).digest('hex'); }
function isTokenRevoked(token) { var e = revokedTokens[tokenFingerprint(token)]; return e !== undefined && e > Date.now(); }
setInterval(function () {
  var now = Date.now();
  Object.keys(revokedTokens).forEach(function (k) { if (revokedTokens[k] <= now) delete revokedTokens[k]; });
}, 10 * 60 * 1000);
app.post('/web/logout', function (req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  var token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  try {
    var p = jwt.verify(token, global.tokenSecret);   // only a real, unexpired token is stored (nobody can fill the list with junk)
    if ((!p.type || p.type === 'login') && Object.keys(revokedTokens).length < 200000) {
      revokedTokens[tokenFingerprint(token)] = (p.exp ? p.exp * 1000 : Date.now() + 7 * 24 * 3600 * 1000);
    }
  } catch (e) { /* already invalid: nothing to revoke */ }
  res.json({ ok: true });
});

// Gates the /web/* routes only -- NOT the legacy /post and /rename routes,
// which deployed Nightbot custom commands hit directly today and can't
// carry a login token. Verifies the token is a real login for THIS :cid
// specifically, so a token for channel A can't be replayed against B, and
// that it's actually a login token (not e.g. a captcha token) by type.
function requireChannelAuth(req, res, next) {
  var token = req.query.token || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).send('Login required.');
  if (isTokenRevoked(token)) return res.status(401).send('You were logged out -- log in again.');
  try {
    var payload = jwt.verify(token, global.tokenSecret);
    // Tokens issued before the captcha/type field existed have no "type"
    // at all -- accepted here so already-logged-in users aren't logged out
    // by this change. Only an explicit non-login type (e.g. "captcha") is
    // rejected.
    if ((payload.type && payload.type !== 'login') || payload.cid !== req.params.cid) {
      return res.status(403).send('This login is not valid for this channel.');
    }
    // A re-claim (see /auth/claim/*) replaces the password, so any token
    // issued before that has to stop working.
    var record = ChannelAuth[req.params.cid];
    var setAt = record && Date.parse(record.passwordSetAt || record.createdAt);
    if (!record || (setAt && payload.iat * 1000 < setAt - 1000)) {
      return res.status(401).send('This channel\'s password was changed -- log in again.');
    }
    next();
  } catch (e) {
    return res.status(401).send('Invalid or expired login -- log in again.');
  }
}

// --- website admin panel (the "Admin panel" page on the site) -----------------------------------------
// Only channels listed in approvedAdminChannels.json may use it, and only through the grinding proxy
// (/web/* is proxy-only, see PROXY_ONLY_RE). Nothing here trusts the browser: the channel is read from a
// verified login token (Authorization header only), the list is checked on every request, and the admin
// password / command key are added HERE on the server, so they never reach the page. Only the actions in
// ADMIN_ACTIONS exist; every other path under /web/admin answers 404.
// approvedAdminChannels.json: a JSON array of channel IDs, e.g. ["UCxxxxxxxxxxxxxxxxxxxxxx"]. Re-read when
// the file changes, so adding or removing an admin needs no restart. Missing file = nobody is an admin.
var APPROVED_ADMINS_FILE = path.join(__dirname, 'approvedAdminChannels.json');
var approvedAdmins = { mtime: -1, set: {} };
var warnedNoAdminFile = false;
function isApprovedAdminChannel(cid) {
  try {
    var st = fs.statSync(APPROVED_ADMINS_FILE);
    if (st.mtimeMs !== approvedAdmins.mtime) {
      var parsed = JSON.parse(fs.readFileSync(APPROVED_ADMINS_FILE, 'utf8'));
      var list = Array.isArray(parsed) ? parsed : (parsed && (parsed.channels || parsed.cids || parsed.admins)) || [];
      var set = {};
      (Array.isArray(list) ? list : []).forEach(function (x) {
        var id = typeof x === 'string' ? x : (x && (x.cid || x.id));
        if (typeof id === 'string' && id.trim()) set[id.trim()] = true;
      });
      approvedAdmins = { mtime: st.mtimeMs, set: set };
      console.log('[admin] approvedAdminChannels.json loaded: ' + Object.keys(set).length + ' approved channel(s).');
    }
  } catch (e) {
    approvedAdmins = { mtime: -1, set: {} };
    if (!warnedNoAdminFile) { warnedNoAdminFile = true; console.log('[admin] approvedAdminChannels.json is missing or unreadable -- nobody can use the website admin panel (' + e.message + ').'); }
  }
  return typeof cid === 'string' && Object.prototype.hasOwnProperty.call(approvedAdmins.set, cid);
}

// Who is asking? A real login token (header only, never ?token=), same checks as requireChannelAuth, but
// the channel comes from the token. Then the approved list decides. Any refusal is logged.
function requireApprovedAdmin(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  var token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).send('Login required.');
  if (isTokenRevoked(token)) return res.status(401).send('You were logged out -- log in again.');
  var payload;
  try {
    payload = jwt.verify(token, global.tokenSecret);
  } catch (e) {
    return res.status(401).send('Invalid or expired login -- log in again.');
  }
  if ((payload.type && payload.type !== 'login') || typeof payload.cid !== 'string') return res.status(403).send('Not allowed.');
  var record = ChannelAuth[payload.cid];
  var setAt = record && Date.parse(record.passwordSetAt || record.createdAt);
  if (!record || (setAt && payload.iat * 1000 < setAt - 1000)) return res.status(401).send("This channel's password was changed -- log in again.");
  if (!isApprovedAdminChannel(payload.cid)) {
    console.log('[admin] refused ' + req.method + ' ' + req.path.slice(0, 60) + ' from non-admin channel ' + payload.cid.slice(0, 40));
    return res.status(403).send('Not allowed.');
  }
  req.adminCid = payload.cid;
  next();
}

var adminPasswordTries = {};   // approved admin channel id -> { n: wrong passwords in a row, until: locked until (ms) }
// The whole admin API. method + path -> the internal route it runs, with the secrets added server-side.
// url(): the internal path (+ query), body: form fields it reads (only these are passed on).
var CID_SEG = '([^/?#\\s]{1,300})';
function adminForm(req, names) {
  var out = {};
  names.forEach(function (n) { if (req.body && req.body[n] !== undefined) out[n] = String(req.body[n]).slice(0, 2000); });
  return out;
}
var ADMIN_ACTIONS = [
  { m: 'GET',  re: /^announcement$/,           to: function () { return { url: '/announcement', method: 'GET' }; } },
  { m: 'POST', re: /^announcement$/,           to: function (r) { return { url: '/announcement', method: 'POST', body: adminForm(r, ['message']), secret: true }; } },
  { m: 'GET',  re: /^announcement\/schedule$/, to: function () { return { url: '/announcement/schedule', method: 'GET' }; } },
  { m: 'POST', re: /^announcement\/schedule$/, to: function (r) { return { url: '/announcement/schedule', method: 'POST', body: adminForm(r, ['message', 'sendAt']), secret: true }; } },
  { m: 'POST', re: /^announcement\/cancel$/,   to: function (r) { return { url: '/announcement/schedule/cancel', method: 'POST', body: adminForm(r, ['id']), secret: true }; } },
  { m: 'GET',  re: /^perf$/,                   to: function () { return { url: '/perfConfig', method: 'GET' }; } },
  { m: 'POST', re: /^perf$/,                   needsPassword: function (r) { return !!(r.body && r.body.performanceMode !== undefined); }, to: function (r) { return { url: '/perfConfig', method: 'POST', body: adminForm(r, ['performanceMode', 'showDailyGain']), secret: true }; } },
  { m: 'GET',  re: /^effects$/,                to: function () { return { url: '/effectEvent', method: 'GET' }; } },
  { m: 'POST', re: /^effects$/,                needsPassword: function () { return true; }, to: function (r) { return { url: '/effectEvent', method: 'POST', body: adminForm(r, ['action']), secret: true }; } },
  { m: 'POST', re: /^refresh$/,                to: function () { return { url: '/refresh', method: 'GET' }; } },
  { m: 'POST', re: /^subcount$/,               to: function (r) { var b = adminForm(r, ['cid', 'howMuch']); b.confirmed = 'set'; return { url: '/channel/postAudit', method: 'POST', body: b, secret: true }; } },
  { m: 'POST', re: /^growth$/,                 to: function (r) { var b = adminForm(r, ['cid', 'subGain']); b.setGain = 'set'; return { url: '/api/public/fakecounts/postSubGain', method: 'POST', body: b, secret: true }; } },
  { m: 'POST', re: /^merge$/,                  to: function (r) { return { url: '/admin/mergeChannels', method: 'POST', body: adminForm(r, ['targetCid', 'sourceCid', 'entire', 'amount']), secret: true }; } },
  { m: 'POST', re: /^revert-merge$/,           to: function (r) { return { url: '/admin/revertMerge', method: 'POST', body: adminForm(r, ['targetCid', 'sourceCid', 'amount', 'growth']), secret: true }; } },
  { m: 'POST', re: new RegExp('^rename/' + CID_SEG + '$'), to: function (r, mt) { return { url: '/rename/' + encodeURIComponent(mt[1]), method: 'GET', query: { to: String((r.body && r.body.to) || '').slice(0, 200) }, key: true }; } },
  { m: 'POST', re: new RegExp('^add/' + CID_SEG + '$'),    to: function (r, mt) { return { url: '/postNewChannel/' + encodeURIComponent(mt[1]), method: 'GET', key: true }; } },
  { m: 'POST', re: new RegExp('^remove/' + CID_SEG + '$'), to: function (r, mt) { return { url: '/removeChannel/' + encodeURIComponent(mt[1]), method: 'GET', secret: true }; } }
];

// Is this login an approved admin? The site asks once after login to decide whether to show the menu item.
app.get('/web/admin/check', requireApprovedAdmin, function (req, res) { res.json({ admin: true }); });

// Every channel on the board, trimmed to what the pickers need (not the whole of FCData).
// The list is ~460 KB and every open admin panel asks for it, so it is built at most once every 15 seconds (shared by
// all admins) and sent gzipped (~10x smaller) when the caller accepts that. Admin actions that change a channel
// (subcount, rename, add, remove, merge) clear it so the next request is fresh.
var ADMIN_CHANNELS_TTL_MS = 15000;
var adminChannelsCache = null;   // { at, json, gz }
function clearAdminChannelsCache() { adminChannelsCache = null; }
app.get('/web/admin/channels', requireApprovedAdmin, function (req, res) {
  var now = Date.now();
  if (!adminChannelsCache || now - adminChannelsCache.at > ADMIN_CHANNELS_TTL_MS) {
    var list = Object.values(FCData).filter(function (c) { return c && c.cid; })
      .sort(function (a, b) { return (b.subscriberCountRealEst || 0) - (a.subscriberCountRealEst || 0); })
      .map(function (c, i) { return { cid: c.cid, name: c.renamedTo || c.cname || '(unnamed)', cimage: c.cimage || '', subs: Math.round(c.subscriberCountRealEst || 0), rank: i + 1 }; });
    var json = Buffer.from(JSON.stringify(list));
    var gz = null; try { gz = require('zlib').gzipSync(json, { level: 6 }); } catch (e) { gz = null; }
    adminChannelsCache = { at: now, json: json, gz: gz };
  }
  var c = adminChannelsCache;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  if (c.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', String(c.gz.length));
    return res.end(c.gz);
  }
  res.setHeader('Content-Length', String(c.json.length));
  res.end(c.json);
});

// Logs tab: top command users (website + chat) and the admin action history. ?period=today|7d|30d|all
app.get('/web/admin/logs', requireApprovedAdmin, function (req, res) {
  var period = ['today', '7d', '30d', 'all'].indexOf(req.query.period) >= 0 ? req.query.period : 'today';
  res.json(commandLogs.report(period, function (cid) { var c = FCData[cid]; return c ? (c.renamedTo || c.cname || cid) : cid; }));
});

app.all(/^\/web\/admin\/(.+)$/, requireApprovedAdmin, function (req, res, next) {
  var rest = req.params[0].replace(/\/+$/, '');
  var action = null, match = null;
  if (!/%2f|%5c|%00/i.test(rest)) {
    for (var i = 0; i < ADMIN_ACTIONS.length; i++) {
      var a = ADMIN_ACTIONS[i];
      if (a.m === req.method && (match = a.re.exec(rest))) { action = a; break; }
    }
  }
  if (!action) return res.status(404).send('Not found.');
  // Performance mode and Random effects need the admin password on top of the approved-admin login (like the old
  // admin.html asked for it). The panel sends it in the form field secretCode; everything else stays as it was.
  if (action.needsPassword && action.needsPassword(req)) {
    var given = req.body && req.body.secretCode;
    var tries = adminPasswordTries[req.adminCid] || (adminPasswordTries[req.adminCid] = { n: 0, until: 0 });
    if (tries.until > Date.now()) return res.status(429).send('Too many wrong passwords. Try again in a minute.');
    if (given === undefined || given === null || given === '') return res.status(403).send('Admin password required.');
    if (!isAdminSecret(given)) {
      if (++tries.n >= 5) { tries.n = 0; tries.until = Date.now() + 60000; }
      console.log('[admin] wrong admin password from ' + req.adminCid + ' for /' + rest.slice(0, 30));
      return res.status(403).send('Wrong admin password.');
    }
    tries.n = 0;
  }
  var job = action.to(req, match);
  var secret = '';
  if (job.secret) {
    secret = adminPassword();
    if (!secret) return res.status(503).send('The admin password is not set on the server.');
  }
  var query = job.query || {};
  if (job.key) query.key = COMMAND_KEY;
  var qs = Object.keys(query).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(query[k]); }).join('&');
  console.log('[admin] ' + req.adminCid + ' -> ' + req.method + ' /' + rest.slice(0, 60));
  // every change made from the panel goes into the admin action log (Logs tab), with what it was done to; never passwords
  if (req.method !== 'GET') {
    var logFields = {};
    Object.keys(job.body || {}).forEach(function (k) { if (!/secret|password/i.test(k) && k !== 'confirmed' && k !== 'setGain') logFields[k] = String(job.body[k]).slice(0, 300); });
    if (job.query && job.query.to !== undefined) logFields.to = String(job.query.to).slice(0, 200);
    if (match && match[1]) logFields.cid = match[1];
    var logAction = rest.split('/')[0], logAdmin = req.adminCid;
    res.on('finish', function () { commandLogs.admin({ admin: logAdmin, action: logAction, fields: logFields, status: res.statusCode }); clearAdminChannelsCache(); });
  }
  // run the internal route as if the admin password / command key had been sent
  var body = job.body || {};
  if (job.secret) body.secretCode = secret;
  req.method = job.method;
  req.url = job.url + (qs ? '?' + qs : '');
  req.body = body;
  Object.defineProperty(req, 'query', { value: query, writable: true, configurable: true, enumerable: true });
  if (job.secret) req.headers['x-admin-secret'] = secret; else delete req.headers['x-admin-secret'];
  req.headers['content-type'] = 'application/x-www-form-urlencoded';
  req._body = true;   // the body is already parsed: the route's own parser must leave it alone
  app.handle(req, res, next);
});

// bodyParser is required further up; jsonParser itself isn't defined until
// much later in the file (the postPromo section), so these auth routes --
// set up early, next to the rest of the command infra -- get their own
// local json parser instead of waiting on that one.
var authJsonParser = bodyParser.json();

// --- anti-bruteforce: home-grown captcha --------------------------------
// No third-party captcha service/API key -- just enough friction that a
// script can't blast /auth/login or /auth/signup in a tight loop: it has
// to fetch a fresh question, solve trivial arithmetic, and submit the
// answer alongside the password on every single attempt. The expected
// answer is signed into the token itself (60s expiry) so the server
// doesn't need to track outstanding challenges in memory.
function makeCaptcha() {
  var a = Math.floor(Math.random() * 20) + 1;
  var b = Math.floor(Math.random() * 20) + 1;
  var op = Math.random() < 0.5 ? '+' : '-';
  // Subtraction never goes negative: phone number keypads (inputmode=numeric) have no minus key,
  // so a question like "3 - 12" could not even be typed. 0 (e.g. "18 - 18") is still possible.
  if (op === '-' && b > a) { var swap = a; a = b; b = swap; }
  var answer = op === '+' ? a + b : a - b;
  // The answer is stored as a string so 0 can never be mistaken for "no answer" anywhere along the way.
  var token = jwt.sign({ type: 'captcha', answer: String(answer), jti: crypto.randomBytes(9).toString('hex') }, global.tokenSecret, { expiresIn: '60s' });
  return { question: a + ' ' + op + ' ' + b, token: token };
}
// Turns whatever was typed into a plain integer, or null if it isn't one. Accepts surrounding spaces,
// the unicode minus sign, a leading +, "-0" and "0.0" -- 0 is a perfectly valid answer.
function parseCaptchaAnswer(raw) {
  if (raw === undefined || raw === null || typeof raw === 'object') return null;
  var t = String(raw).trim().replace(/[\u2212\u2013\u2014]/g, '-').replace(/\s+/g, '');
  if (!/^[+-]?\d+(\.0+)?$/.test(t)) return null;
  var n = parseInt(t, 10);
  return Number.isFinite(n) ? n : null;
}
var usedCaptchaIds = {};   // jti of captchas that were solved -> forgotten after 2 minutes (they expire after 60s anyway)
setInterval(function () {
  var now = Date.now();
  Object.keys(usedCaptchaIds).forEach(function (k) { if (usedCaptchaIds[k] <= now) delete usedCaptchaIds[k]; });
}, 60 * 1000);
function verifyCaptcha(token, answer) {
  if (!token) return false;
  var given = parseCaptchaAnswer(answer);
  if (given === null) return false;
  try {
    var payload = jwt.verify(token, global.tokenSecret);
    if (payload.type !== 'captcha') return false;
    var expected = parseCaptchaAnswer(payload.answer);   // tokens issued before this change hold a number, newer ones a string
    if (payload.jti && usedCaptchaIds[payload.jti]) return false;   // already solved once: a solved captcha cannot be replayed
    var ok = expected !== null && given === expected;
    if (ok && payload.jti) usedCaptchaIds[payload.jti] = Date.now() + 120000;
    return ok;
  } catch (e) {
    return false;
  }
}
app.get('/auth/captcha', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.json(makeCaptcha());
});

// --- anti-bruteforce: escalating per-channel lockout --------------------
// cooldownFor's flat 5s floor (shared with the gain commands) stops a
// script from blasting requests, but still allows thousands of guesses a
// day against one channel's password -- plenty for a short/weak one. This
// adds a real lockout on top of that, specific to login attempts, that
// gets longer the more consecutive wrong guesses a channel sees. Reset on
// any successful login. In-memory only (resets on restart), same as
// lastCommandUse above and global.tokenSecret itself.
var LOGIN_LOCKOUT_THRESHOLD = 5;
var LOGIN_LOCKOUT_STEPS_MS = [30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000, 60 * 60 * 1000];
var loginFailures = {}; // cid -> { count, lockedUntil }
function getLoginLockState(cid) {
  return loginFailures[cid] || { count: 0, lockedUntil: 0 };
}
function recordLoginFailure(cid) {
  var state = getLoginLockState(cid);
  state.count += 1;
  if (state.count >= LOGIN_LOCKOUT_THRESHOLD) {
    var stepIndex = Math.min(state.count - LOGIN_LOCKOUT_THRESHOLD, LOGIN_LOCKOUT_STEPS_MS.length - 1);
    state.lockedUntil = Date.now() + LOGIN_LOCKOUT_STEPS_MS[stepIndex];
  }
  loginFailures[cid] = state;
}
function clearLoginFailures(cid) {
  delete loginFailures[cid];
}

// --- proving channel ownership before a password can be set ----------
// Setting a password needs proof of owning the channel, done through live
// chat (ported from fysca_devasset):
//
//   1. The website calls POST /auth/claim/start/:cid and gets back a short
//      public `code` plus a private `claimToken` that only that browser has.
//   2. The owner types "!claim <code>" in a FYSC live chat while signed in
//      as that channel. Nightbot calls /nightbot/claim, which marks the code
//      verified only if the chatter's channel ID is the cid it was issued for.
//   3. The website polls /auth/claim/status and then sends the password
//      with its claimToken to /auth/signup/:cid.
//
// The code is visible to everyone in chat, but it's useless without the
// claimToken. The same flow also works for a channel that already has a
// password -- that's how a real owner recovers a channel someone else
// claimed (or a forgotten password).
var CLAIM_CODE_TTL_MS = 10 * 60 * 1000;
var CLAIM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to mistype
var MAX_PENDING_CLAIMS = 5000;
var pendingClaims = {}; // code -> { cid, expiresAt, verified }

function pruneExpiredClaims() {
  var now = Date.now();
  Object.keys(pendingClaims).forEach(function (code) {
    if (pendingClaims[code].expiresAt <= now) delete pendingClaims[code];
  });
}
setInterval(pruneExpiredClaims, 60 * 1000);

function makeClaimCode() {
  var bytes = crypto.randomBytes(6);
  var code = '';
  for (var i = 0; i < bytes.length; i++) code += CLAIM_CODE_CHARS[bytes[i] % CLAIM_CODE_CHARS.length];
  return code;
}

// Returns the pending claim a claimToken refers to, if it's still live and
// was issued for this cid -- or null.
function claimFromToken(token, cid) {
  if (!token) return null;
  try {
    var payload = jwt.verify(token, global.tokenSecret);
    if (payload.type !== 'claim' || payload.cid !== cid) return null;
    var claim = pendingClaims[payload.code];
    if (!claim || claim.cid !== cid || claim.expiresAt <= Date.now()) return null;
    return { code: payload.code, claim: claim };
  } catch (e) {
    return null;
  }
}

// What !claim does. Only marks the code verified when the chatter's own
// channel ID is the one the code was issued for. The reply never repeats
// the code.
function verifyClaimCode(cid, argText) {
  var code = (argText || '').trim().toUpperCase();
  var claim = code && pendingClaims[code];
  if (!claim || claim.expiresAt <= Date.now()) {
    return { outcome: 'ignored (unknown/expired claim code)', reply: 'that claim code is invalid or expired -- get a new one on the website.' };
  }
  if (claim.cid !== cid) {
    return { outcome: 'ignored (claim code is for ' + claim.cid + ')', reply: 'that code is for a different channel -- type it while signed in as the channel you are claiming.' };
  }
  claim.verified = true;
  return { outcome: 'claim verified', reply: 'channel verified! finish setting your password on the website.' };
}

app.post('/auth/claim/start/:cid', authJsonParser, cooldownFor('auth-claim-start'), function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var cid = req.params.cid;
  var body = req.body || {};
  if (!FCData[cid]) return res.status(404).send("This channel isn't registered yet -- !add first.");
  if (!verifyCaptcha(body.captchaToken, body.captchaAnswer)) {
    return res.status(400).send('Security check failed or expired -- refresh and try again.');
  }
  pruneExpiredClaims();
  if (Object.keys(pendingClaims).length >= MAX_PENDING_CLAIMS) {
    return res.status(429).send('Too many claims in progress -- try again in a few minutes.');
  }
  var code;
  do { code = makeClaimCode(); } while (pendingClaims[code]);
  pendingClaims[code] = { cid: cid, expiresAt: Date.now() + CLAIM_CODE_TTL_MS, verified: false };
  var claimToken = jwt.sign({ type: 'claim', cid: cid, code: code }, global.tokenSecret, { expiresIn: Math.floor(CLAIM_CODE_TTL_MS / 1000) });
  res.json({ code: code, claimToken: claimToken, expiresInSeconds: Math.floor(CLAIM_CODE_TTL_MS / 1000) });
});

app.get('/auth/claim/status/:cid', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var found = claimFromToken(req.query.claimToken, req.params.cid);
  if (!found) return res.json({ verified: false, expired: true });
  res.json({ verified: found.claim.verified, expired: false });
});

// Nightbot command:
//   $(urlfetch https://<api>/nightbot/claim?key=<command key>&code=$(querystring))
//
// The channel being verified comes from the Nightbot-User header (Nightbot
// sets providerId to the chatter's YouTube channel ID), never from the
// URL. Anyone can fake that header by calling this URL directly, so the
// command key is the only proof the request came from Nightbot -- without
// one configured this route refuses to run at all.
function parseNightbotHeader(value) {
  var out = {};
  new URLSearchParams(String(value || '')).forEach(function (v, k) { out[k] = v; });
  return out;
}
app.get('/nightbot/claim', requireCommandKey, function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");

  var user = parseNightbotHeader(req.headers['nightbot-user']);
  if (user.provider !== 'youtube' || !user.providerId) {
    return res.send('this only works in YouTube live chat.');
  }
  var code = typeof req.query.code === 'string' ? req.query.code : '';
  if (!code.trim()) return res.send('type !claim followed by the code from the website.');

  var result = verifyClaimCode(user.providerId, code);
  console.log('[nightbotClaim] ' + (user.displayName || user.name || '?') + ' (' + user.providerId + ') -> ' + result.outcome);
  res.send(result.reply);
});

// Sets (or, for a re-claim, replaces) a channel's password. Requires a
// claimToken whose code the channel itself verified in live chat -- see the
// ownership section above.
app.post('/auth/signup/:cid', authJsonParser, cooldownFor('auth-signup'), function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var cid = req.params.cid;
  var body = req.body || {};
  if (!FCData[cid]) return res.status(404).send("This channel isn't registered yet -- !add first.");
  if (!body.password || body.password.length < 6) return res.status(400).send('Password must be at least 6 characters.');

  var found = claimFromToken(body.claimToken, cid);
  if (!found) return res.status(403).send('Your claim code expired -- start over to get a new one.');
  if (!found.claim.verified) return res.status(403).send('Type the !claim code in live chat from this channel first.');
  delete pendingClaims[found.code]; // one use only

  var now = new Date().toISOString();
  var existing = ChannelAuth[cid];
  ChannelAuth[cid] = {
    passwordHash: hashPassword(body.password),
    createdAt: existing ? existing.createdAt : now,
    passwordSetAt: now,
    grindMode: existing ? existing.grindMode : undefined   // keep the chosen grinding method (see getGrindMode)
  };
  saveChannelAuth();
  clearLoginFailures(cid);
  console.log('[channelAuth] password ' + (existing ? 're-claimed' : 'set') + ' for ' + cid + ' (verified via live chat)');
  var token = jwt.sign({ type: 'login', cid: cid }, global.tokenSecret, { expiresIn: '7d' });
  res.json({ msg: 'Password set.', token: token });
});

app.post('/auth/login/:cid', authJsonParser, cooldownFor('auth-login'), function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var cid = req.params.cid;
  var body = req.body || {};

  var lockState = getLoginLockState(cid);
  if (lockState.lockedUntil > Date.now()) {
    var waitS = Math.ceil((lockState.lockedUntil - Date.now()) / 1000);
    return res.status(429).send('Too many wrong attempts. Try again in ' + waitS + 's.');
  }
  if (!verifyCaptcha(body.captchaToken, body.captchaAnswer)) {
    return res.status(400).send('Security check failed or expired -- refresh and try again.');
  }

  var record = ChannelAuth[cid];
  if (!record || !body.password || !verifyPassword(body.password, record.passwordHash)) {
    recordLoginFailure(cid);
    return res.status(401).send('Wrong password.');
  }

  clearLoginFailures(cid);
  var token = jwt.sign({ type: 'login', cid: cid }, global.tokenSecret, { expiresIn: '7d' });
  res.json({ msg: 'Logged in.', token: token });
});

// Lets the front-end show "set a password" vs "log in" for a picked channel
// without leaking anything about the password itself.
app.get('/auth/status/:cid', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.json({ hasPassword: !!ChannelAuth[req.params.cid] });
});
function reviewerModel(xTrain, yData, count) {
     var model = [];
     var i = 0;
     xTrain.forEach((e)=>{ 
       //for(var i = 0; i<numOfEpochs;i++) {
         yData.forEach((e1)=>{
           model.push({from: "xTrain", "to": "yData", "prob": ((i+(e+e1))/86400), "input": xTrain, "output": -1, "epochs": i}); //invalid Table
		 i += 1;
         })
	    model.push({from: "xTrain", "to": "yData", "prob": ((i+e)/86400), "input": xTrain, "output": 1, "epochs": i}); //valid Table
	});
	//var predictedResultValid = Math.round(count);
	var predictedResultInValid = Math.round(count);
	model.forEach((v) => {
		if(v.prob >= (Math.random()*model.length) && v.prob <= 100 && v.output == -1) {
			predictedResultInValid += v.output;
		} else if(v.prob >= (Math.random()*model.length) && v.prob <= 100 && v.output == 1) {
			predictedResultInValid += v.output;
		} else {
			predictedResultInValid = Math.round(count); 
		}
	});
	return Math.round(predictedResultInValid);
}
function defineSpamScore(rdata) {
        // "Score": u.spam,
        // "countGain": u.newGainTemp,
        // "ourGain": u.newGain
   return (rdata.countGain - rdata.ourGain)*rdata.score/rdata.score;
}
/*
  r - whole data of spamset.
  n - needed score.

*/
function detectSpam(r, n) {
  return {Spammy: 0};
}
function defineSpam(followerCount) {
  var s = spamClassifier(followerCount);
  console.log(s);
  if(s>0.90) {
    return "SPAM";
  } else if(s<=0.86){
    return "NOTSPAM";
  }
  return "UNKNOWN";
}
var YtKeys = loadJsonWithFallback(path.join(__dirname, "ytkeys.json"));


var APIkeys = YtKeys; // same object, as the two require() calls used to give
function checkApiKeys() {
  APIkeys = [];
  YtKeys.forEach(k => {
    console.log("checking: ", k);
    var url =
      "https://www.googleapis.com/youtube/v3/videos?part=player&id=fHI8X4OXluQ&key=" +
      k;
    request(
      {
        method: "GET",
        url: url,
        headers: {          
		"User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/84.0.4147.135 Safari/537.36",
          referer:
            "https://content.googleapis.com/static/proxy.html?usegapi=1&jsh=m%3B%2F_%2Fscs%2Fapps-static%2F_%2Fjs%2Fk%3Doz.gapi.en.myOGgYJo9ys.O%2Fam%3DwQE%2Fd%3D1%2Fct%3Dzgms%2Frs%3DAGLTcCMR2Cg_3Iqxcgmos-E9G6cjWQG_Kw%2Fm%3D__features__",
          "x-clientdetails":
            "appVersion=5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F86.0.4240.99%20Safari%2F537.36&platform=Win32&userAgent=Mozilla%2F5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F86.0.4240.99%20Safari%2F537.36",
          "x-goog-encode-response-if-executable": "base64",
          "x-javascript-user-agent":
            "apix/3.0.0 google-api-javascript-client/1.1.0",
          "x-origin": "https://explorer.apis.google.com",
          "x-referer": "https://explorer.apis.google.com",
          "x-requested-with": "XMLHttpRequest",
        },
      },
      function(err, res, text) {
	  if(typeof text !== "object") {
				return;
	  }

        if (err) {
          console.log("google blocked us.");
          return;
        }
        if (JSON.parse(text).error) {
          APIkeys.splice(k);
          return;
        }
        if (res.statusCode == 400) {
          return;
        }
        if (res.statusCode == 403) {
          return;
        }
        if (res.statusCode == 200) {
          APIkeys.push(k);
          console.log(k + " Works!");
          console.log(APIkeys);
          return;
        }
      }
    );
  });
}

var key = "";
var keyIndex = 0;
var SbkeyIndex = 0;
function getKey() {
  if (keyIndex >= APIkeys.length) {
    keyIndex = 0;
  }
  key = APIkeys[keyIndex];
  keyIndex++;
  return key;
}
function getNewKey() {
  var nkey = "AIzaSy" + makeid(33);
  return nkey;
}
function findNewKey(ifExistsKey) {
  var request = require("request");
  var k = getNewKey();
  if (ifExistsKey !== undefined) {
    k = ifExistsKey;
  }
  var url =
    "https://www.googleapis.com/youtube/v3/videos?part=player&id=fHI8X4OXluQ&key=" +
    k;
  request(
    {
      method: "GET",
      url: url,
     headers: {          
		"User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/84.0.4147.135 Safari/537.36",
          referer:
            "https://content.googleapis.com/static/proxy.html?usegapi=1&jsh=m%3B%2F_%2Fscs%2Fapps-static%2F_%2Fjs%2Fk%3Doz.gapi.en.myOGgYJo9ys.O%2Fam%3DwQE%2Fd%3D1%2Fct%3Dzgms%2Frs%3DAGLTcCMR2Cg_3Iqxcgmos-E9G6cjWQG_Kw%2Fm%3D__features__",
          "x-clientdetails":
            "appVersion=5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F86.0.4240.99%20Safari%2F537.36&platform=Win32&userAgent=Mozilla%2F5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F86.0.4240.99%20Safari%2F537.36",
          "x-goog-encode-response-if-executable": "base64",
          "x-javascript-user-agent":
            "apix/3.0.0 google-api-javascript-client/1.1.0",
          "x-origin": "https://explorer.apis.google.com",
          "x-referer": "https://explorer.apis.google.com",
          "x-requested-with": "XMLHttpRequest",
        },

    },
    function(err, res, text) {
			if(typeof text !== "object") {
				return;
			}

      if (err) {
        return;
      }
      if (JSON.parse(text).error) {
        console.log("invalid.");
        return;
      }
      if (res.statusCode == 400) {
        console.log("invalid.");
        return;
      }
      if (res.statusCode == 403) {
        console.log("invalid.");
        return;
      }
      if (res.statusCode == 200) {
        YtKeys.push(k);
        console.log(k + " Works!");
        console.log(YtKeys);
        writeYtAPIKeys(YtKeys);
        return;
      }
    }
  );
}

function writeYtAPIKeys(jsonObj) {
  "use strict";

  safeSaveJson(path.join(__dirname, "ytkeys.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function tsSpamDetection(d) {
  var spam = 0, nonspam = 0, rechance = [], minirechance = [];
  if(d == undefined) return {spam: Math.abs(spam), nonspam: Math.abs(nonspam)};
  d.forEach((e)=>{
    var define = defineSpam(e);
    if(define == "SPAM" || define == "UNKNOWN") {
      console.log('SPAM');
      spam++;
      rechance.push(e);
    } else if(define == "NOTSPAM") {
      nonspam++;
      console.log('NOTSPAM');
    }
  });
  rechance.forEach((e1)=>{
    var define = defineSpam(e1);
    if(define == "SPAM" || define == "UNKNOWN") {
      console.log('SPAM');
      spam++;
      minirechance.push(e1);
    } else if(define == "NOTSPAM") {
      nonspam++;
      console.log('NOTSPAM');
    }
    nonspam++;
  });
  minirechance.forEach((e1)=>{
    var define = defineSpam(e1);
    if(define == "SPAM" || define == "UNKNOWN") {
      console.log('SPAM');
      spam++;
      //minirechance.push(e);
    }
  });
  return {spam: Math.abs(spam), nonspam: Math.abs(nonspam)};
}
function tsSpamDetRF(rf) {
   var spam = 0, nonspam = 0;
  rf.forEach((e1)=>{
    var define = defineSpamRF(e1);
    if(define == "spam") {
      //console.log('SPAMv2');
      spam++;
      //minirechance.push(e);
    } else if(define == "notspam") {
     // console.log('not SPAMv2');
      nonspam++;
      //minirechance.push(e);
    }
  });
   return {spam: Math.abs(spam), nonspam: Math.abs(spam-nonspam)};
}
//const tiktok = require("tiktok-app-api");
/*
[
  {
    "cid": "charlidamelio",
    "_ViewCount": 0,
    "apiSubCount": 0,
    "oldAPISubCount": 0,
    "estViewGain": 0,
    "subscriberCount": 0
  }
]
Data.push({"cid":"charlidamelio","_ViewCount":"5800000000","apiSubCount":79000000,"oldAPISubCount":79000000,"estViewGain":58000000,"subscriberCount":442.5696202531607,"_duration":3});
*/
function limitNumberWithinRange(num, min, max) {
  const MIN = min || 1;
  const MAX = max || 20;
  const parsed = parseInt(num);
  return Math.min(Math.max(parsed, MIN), MAX);
}
function getRandomInt(min, max) {
  min = Math.ceil(min);
  max = Math.floor(max);
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
function getRandomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
function getRandInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
function _min(gain, tilldays) {
  var preCalculatedGain = gain;
  var preCalculatedScoreRatio = (gain / 86400) * 4;
  var rr = [];
  var sum = 0;
  rr.push(preCalculatedGain);
  for (var days = 1; days < tilldays; days++) {
    rr.push(preCalculatedGain * preCalculatedScoreRatio + days);
    sum += rr[days];
  }
  //console.log(rr);
  return -Math.round(1+(((sum / rr.length) * 4) / gain)/2);
}
function _max(gain, tilldays) {
  var preCalculatedGain = gain;
  var preCalculatedScoreRatio = (gain / 86400) * 4;
  var rr = [];
  var sum = 0;
  rr.push(preCalculatedGain);
  for (var days = 1; days < tilldays; days++) {
    rr.push(preCalculatedGain * preCalculatedScoreRatio + days);
    sum += rr[days];
  }
  //console.log(rr);
  return Math.round(1+(((sum / rr.length) * 4) / gain));
}



function getMin(gain) {
  return _min(gain, 60);
}
function getMax(gain) {
  return _max(gain, 60);
}


function getViewGain(ourViewCount, fromAbbr) {
  return ourViewCount / 100;
}
function easing(duration, range, current) {
  return ((duration * 3) / Math.pow(range, 3)) * Math.pow(current, 2);
}

//FCData

// All of the below go through safeSaveJson (see safeSave.js) instead of a
// direct fs.writeFile(realFilename, ...): that used to truncate the real
// file in place with no backup, which is exactly how data.json,
// userids.json, data_promotions.json, data_tiktok.json,
// roblox-items-data.json and command_usage.json ended up wiped to "{}" / "[]".
// safeSaveJson writes to a temp file, snapshots the previous contents to
// <file>.bak, and only then atomically renames the temp file into place --
// and refuses the write outright if it would replace a substantial file
// with near-empty content.
function savefcdata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "fakecounts_data.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function savehistorydata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "history_data.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function saveidsdata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "userids.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function savedata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "data.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function savepromodata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "data_promotions.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function saveatuneddata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "config.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function savettdata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "data_tiktok.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function savedsdata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "ds.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function savekeysdata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "Keys.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function saveverifykeysdata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "verifyKeys.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function saverobloxdata(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "roblox-items-data.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function saveCommandUsage(jsonObj) {
  "use strict";
  safeSaveJson(path.join(__dirname, "command_usage.json"), jsonObj, function (err) {
    if (err) return console.log("An error occured while writing JSON Object to File.", err);
    console.log("JSON file has been saved.");
  });
}
function roundDown(number, decimals) {
    decimals = decimals || -5;
    return (Math.floor(number * Math.pow(10, decimals)) / Math.pow(10, decimals));
}
function roundedDown(number) {
    var decimals = -5;
    return (Math.floor(number * Math.pow(10, decimals)) / Math.pow(10, decimals));
}
function pad_with_zeroes(len) {
  var zeroes = "9".repeat(len);
  return zeroes;
}
function padd_zeros(len) {
  return Math.round(new Array(len + 1).join("0").slice(-len));
}
function pad(len) {
  return Math.round(new Array(len + 1).join("9").slice(-len));
}
function padd_fifty_zeros(len) {
    return parseInt("5" + "0".repeat(len));
}
function takeAway(len) {
    return parseInt("1" + "0".repeat(len));
}
function tiktokfix(number) {
    var away = takeAway(number.toString().length - 4);
    var down = number - away;
    var fifty = padd_fifty_zeros(number.toString().length - 5);
    console.log(fifty);
    var full = Math.round(down + fifty);
    if (number <= 10000) {
        return number;
    } else {
        return full;
    }
}
const sleep = (waitTimeInMs) => new Promise(resolve => setTimeout(resolve, waitTimeInMs));
function toNumCalculatedAvgGain(gain, tilldays) {
  var preCalculatedGain = gain;
  var preCalculatedScoreRatio = (gain / 86400) * 4;
  var rr = [];
  var sum = 0;
  rr.push(preCalculatedGain);
  for (var days = 1; days < tilldays; days++) {
    rr.push((preCalculatedGain * preCalculatedScoreRatio));
    sum += rr[days];
  }
  //console.log(rr);
  return Math.round(sum / rr.length);
}
function RbxFormula(val, Min, Max, g) {
  var fd = (((Min^Max)^(val))/((((Min^Max)^g) / ((Max^Min)^g) * ((Min^Max)^g))/g));
  return Math.round((fd));
}
function CounterFormula(val, Min, Max, g) {
  var fd = (((Min^Max)^(val))/((((Min^Max)^g) / ((Max^Min)^g) * ((Min^Max)^g))/g));
  return Math.round((fd));
}
function RbxFormula1(val, g) {
  g = g;
  var fd = ((((g)^(val))^g) / (((val)^(g))^g) + val) - g / val ^ g;
  return fd;
}

app.get("/est_sys/live-youtube/:cid", function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.params.cid == undefined) {
    console.log("lol.");
    return;
  }
  ////
  console.log(req.params.cid);
  ////
  if (Data[req.params.cid]) {
    var gain = parseInt(Data[req.params.cid].estSubGain);
    var Gain = gain;
    var padd = Math.round(pad(Data[req.params.cid].apiSubCount.toString().substring(3).length)-(Math.round(pad(Data[req.params.cid].apiSubCount.toString().substring(3).length)/100)))+1;
    var subs = clamp(Data[req.params.cid].subscriberCountTemp, -padd, padd);
    var subs1 = Data[req.params.cid].subscriberCountRealEst;
    var toLimit = Math.round(subs1);
    var Min = getMin(Gain);
    var Max = getMax(Gain);
    return res.json({
      cid: Data[req.params.cid].cid,
      cname: Data[req.params.cid].cname,
      cimage: Data[req.params.cid].cimage,
      cbannerimg: ""||Data[req.params.cid].cbannerimg,
      subscriberCount: toLimit,
      subscriberCountReal: toLimit, //Data[req.params.cid].subscriberCountRealEst,
      subscriberCountAPI: Data[req.params.cid].apiSubCount,
      verified: Data[req.params.cid].verified,
      socialMedias: Data[req.params.cid].socialMedias||[],
      bio: Data[req.params.cid].Bio||"None set.",
      discordServers: Data[req.params.cid].discordServers||[],
      rankScore: Data[req.params.cid].rankScore||0,
      userRank: Data[req.params.cid].rank||0
    });
    //{"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
  }
  //Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
  return res.send({"msg": "User not found."});
});

app.get("/est/youtube/:cid/:a1/:a2", function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.params.cid == undefined) {
    console.log("lol.");
    return;
  }
  ////
  console.log(req.params.cid);
  ////
  if (Data[req.params.cid]) {
    var gain = parseInt(Data[req.params.cid].estSubGain);
    var Gain = gain;
    var padd = Math.round(pad(Data[req.params.cid].apiSubCount.toString().substring(3).length)-(Math.round(pad(Data[req.params.cid].apiSubCount.toString().substring(3).length)/100)))+1;
    var subs = clamp(Data[req.params.cid].subscriberCountTemp, -padd, padd);
    var subs1 = Data[req.params.cid].subscriberCountRealEst;
    var toLimit = Math.round(subs1);
    var Min = getMin(Gain);
    var Max = getMax(Gain);
    return res.json({
      cid: Data[req.params.cid].cid,
      cname: Data[req.params.cid].cname,
      cimage: Data[req.params.cid].cimage,
      cbannerimg: Data[req.params.cid].cbannerimg,
      subscriberCount: toLimit,
      subscriberCountReal: toLimit, //Data[req.params.cid].subscriberCountRealEst,
      subscriberCountAPI: Data[req.params.cid].apiSubCount,
      verified: Data[req.params.cid].verified,
      socialMedias: Data[req.params.cid].socialMedias||[],
      bio: Data[req.params.cid].Bio||"None set.",
      discordServers: Data[req.params.cid].discordServers||[],
      rankScore: Data[req.params.cid].rankScore||0,
      userRank: Data[req.params.cid].rank||0
    });
    //{"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
  }
  //Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
  return res.send({"msg": "User not found."});
});

app.get("/_youtube_data/:data", (request1, response) => {
  var req = request1;
  var res = response;
  response.setHeader("Access-Control-Allow-Origin", "*");
  // express helps us take JS objects and send them as JSON
  //response.json(dreams);
  //var dataType = request.query.dataType||'';
  var aKeyIndex = Keys.findIndex(key=>key.apiKey==req.query.akey);
  var sKeyIndex = Keys.findIndex(key=>key.secretKey==req.query.skey);
  // Unknown api key, or the two keys belong to different entries. (A bad
  // akey with a good skey used to crash on Keys[-1] below, and a
  // mismatched pair never got a reply.)
  if(aKeyIndex == -1 || aKeyIndex != sKeyIndex) {
	return res.json({error:true});
  }
  if(Keys[aKeyIndex].useOnlyForItsProperty == true) {
	if(req.headers['Referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['Referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
	if(req.headers['referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
  }
  if(Keys[aKeyIndex].quotaLimitCounter >= Keys[aKeyIndex].definedQuotaLimit) {
	Keys[aKeyIndex].hasGoneOverQuotaLimit = true;
  }
  Keys[aKeyIndex].quotaLimitCounter += 0.10;
  if(Keys[aKeyIndex].hasGoneOverQuotaLimit == false && aKeyIndex == sKeyIndex && Keys[aKeyIndex].disabled == false) {
  var data = request1.params.data || "";
  var parts = request1.query.parts || "";
  var key = request1.query.key || "";
  var value = request1.query.value || "";
  var url =
    "https://www.googleapis.com/youtube/v3/" +
    data +
    "?part=" +
    parts +
    "&" +
    key +
    "=" +
    value +
    "&key=" +
    getKey();
  console.log(url);
  request(
    {
      method: "GET",
      url: url,
      json: true,
     headers: {          
		"User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/84.0.4147.135 Safari/537.36",
          referer:
            "https://content.googleapis.com/static/proxy.html?usegapi=1&jsh=m%3B%2F_%2Fscs%2Fapps-static%2F_%2Fjs%2Fk%3Doz.gapi.en.myOGgYJo9ys.O%2Fam%3DwQE%2Fd%3D1%2Fct%3Dzgms%2Frs%3DAGLTcCMR2Cg_3Iqxcgmos-E9G6cjWQG_Kw%2Fm%3D__features__",
          "x-clientdetails":
            "appVersion=5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F86.0.4240.99%20Safari%2F537.36&platform=Win32&userAgent=Mozilla%2F5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F86.0.4240.99%20Safari%2F537.36",
          "x-goog-encode-response-if-executable": "base64",
          "x-javascript-user-agent":
            "apix/3.0.0 google-api-javascript-client/1.1.0",
          "x-origin": "https://explorer.apis.google.com",
          "x-referer": "https://explorer.apis.google.com",
          "x-requested-with": "XMLHttpRequest",
        },

    },
    function(err, res, text) {
      // err is checked first -- a network failure leaves text undefined,
      // and the old typeof check returned before ever replying.
      if (err) {
        console.log(err);
        // err is an Error object, which serializes to {} -- send its text.
        return response.json({ errorSon: "yes daddy", msg: err.message || String(err) });
      }
      if (typeof text !== "object" || text === null) {
        return response.status(502).json({ error: true, msg: "YouTube sent back something that isn't JSON." });
      }
      return response.json(text);
    }
  );
  return;
  }
  // Key disabled or over its quota -- answer instead of leaving the
  // request hanging.
  return res.json({error:true});
});


app.get("/private/youtube/:data", (request1, response) => {
  var req = request1;
  var res = response;
  response.setHeader("Access-Control-Allow-Origin", "*");
  // express helps us take JS objects and send them as JSON
  //response.json(dreams);
  //var dataType = request.query.dataType||'';
  var data = request1.params.data || "";
  var parts = request1.query.parts || "";
  var key = request1.query.key || "";
  var value = request1.query.value || "";
  var url =
    "https://www.googleapis.com/youtube/v3/" +
    data +
    "?part=" +
    parts +
    "&" +
    key +
    "=" +
    value +
    "&key=" +
    getKey();
  console.log(url);
  request(
    {
      method: "GET",
      url: url,
      json: true,
     headers: {          
		"User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/84.0.4147.135 Safari/537.36",
          referer:
            "https://content.googleapis.com/static/proxy.html?usegapi=1&jsh=m%3B%2F_%2Fscs%2Fapps-static%2F_%2Fjs%2Fk%3Doz.gapi.en.myOGgYJo9ys.O%2Fam%3DwQE%2Fd%3D1%2Fct%3Dzgms%2Frs%3DAGLTcCMR2Cg_3Iqxcgmos-E9G6cjWQG_Kw%2Fm%3D__features__",
          "x-clientdetails":
            "appVersion=5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F86.0.4240.99%20Safari%2F537.36&platform=Win32&userAgent=Mozilla%2F5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F86.0.4240.99%20Safari%2F537.36",
          "x-goog-encode-response-if-executable": "base64",
          "x-javascript-user-agent":
            "apix/3.0.0 google-api-javascript-client/1.1.0",
          "x-origin": "https://explorer.apis.google.com",
          "x-referer": "https://explorer.apis.google.com",
          "x-requested-with": "XMLHttpRequest",
        },

    },
    function(err, res, text) {
      // err is checked first -- a network failure leaves text undefined,
      // and the old typeof check returned before ever replying.
      if (err) {
        console.log(err);
        // err is an Error object, which serializes to {} -- send its text.
        return response.json({ errorSon: "yes daddy", msg: err.message || String(err) });
      }
      if (typeof text !== "object" || text === null) {
        return response.status(502).json({ error: true, msg: "YouTube sent back something that isn't JSON." });
      }
      return response.json(text);
    }
  );
});
app.get("/votesys/youtube/:cid", function(req, res) {
  if (req.params.cid == undefined) {
    console.log("lol.");
    return;
  }
  for (const [key, e] of Object.entries(Data)) {
  if (e.cname == req.params.cid && !e.votes) {
	//var e = Data[Data.findIndex(c=>c.cname==req.params.cid)];
	e.votes = 1;
	return res.send(e.cname+" has been voted!!! ("+e.votes.toString()+" votes has been counted)");
  } else if (e.cname == req.params.cid && e.votes) {
	//var e = Data[Data.findIndex(c=>c.cname==req.params.cid)];
	e.votes++;
	return res.send(e.cname+" has been voted!!! ("+e.votes.toString()+" votes has been counted)");
  }
  }
  return res.send("That user does not exist yet, please try again later!");
});
app.get("/votesys/titkok/:cid", function(req, res) {
  if (req.params.cid == undefined) {
    console.log("lol.");
    return;
  }
  for (const [key, e] of Object.entries(TikTokData)) {
  if (e.cname == req.params.cid && !e.votes) {
	//var e = Data[Data.findIndex(c=>c.cname==req.params.cid)];
	e.votes = 1;
	return res.send(e.cname+" has been voted!!! ("+e.votes.toString()+" votes has been counted)");
  } else if (e.cname == req.params.cid && e.votes) {
	//var e = Data[Data.findIndex(c=>c.cname==req.params.cid)];
	e.votes++;
	return res.send(e.cname+" has been voted!!! ("+e.votes.toString()+" votes has been counted)");
  }
  }
  return res.send("That user does not exist yet, please try again later!");
});
app.get("/estimations/youtube/stats/:cid", function(req, res) {
  //res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.params.cid == undefined) {
    console.log("lol.");
    return;
  }
  /*var aKeyIndex = Keys.findIndex(key=>key.apiKey==req.query.akey);
  var sKeyIndex = Keys.findIndex(key=>key.secretKey==req.query.skey);
  if(!Keys[aKeyIndex] && !Keys[sKeyIndex]) {
	return res.json({error:true, DataContents: []}); 
  }
  if(aKeyIndex == -1 && sKeyIndex == -1) {
	return res.json({error:true, DataContents: []}); 
  }
  if(Keys[aKeyIndex].useOnlyForItsProperty == true) {
	if(req.headers['Referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['Referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
	if(req.headers['referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
  }
  if(Keys[aKeyIndex].quotaLimitCounter >= Keys[aKeyIndex].definedQuotaLimit) {
	Keys[aKeyIndex].hasGoneOverQuotaLimit = true;
  }
  Keys[aKeyIndex].quotaLimitCounter += 0.10;*/
  // maybe keep disabled? ->
  if(!Data[req.params.cid] && req.params.cid && req.params.cid.length >= 24 && req.params.cid.substring(0,2) == "UC") {
      Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
              //savedata(Data);
  } // <-
  if (Data[req.params.cid]) {
    var gain = parseInt(Data[req.params.cid].estSubGain);
    var Gain = gain;
    //Math.round(Data[req.params.cid].apiSubCount.toString().substring(3).length)-(Math.round(pad(Data[req.params.cid].apiSubCount.toString().substring(3).length)/1000))+1;
    var padd =  Math.round(pad(Data[req.params.cid].apiSubCount.toString().substring(3).length)-(Math.round(pad(Data[req.params.cid].apiSubCount.toString().substring(3).length)/100)))+1;
    var subs = clamp(Data[req.params.cid].subscriberCountTemp, -padd, padd);
    var subs1 = Data[req.params.cid].subscriberCountRealEst;
    var toLimit = Math.round(subs1);
    var Min = getMin(Gain);
    var Max = getMax(Gain);
    var cname = Data[req.params.cid].cname;
    if(Data[req.params.cid].slogan) {
	cname += " ("+Data[req.params.cid].slogan+")";
    }
    /*return res.json({
      cid: Data[req.params.cid].cid,
      cname: Data[req.params.cid].cname,
      cimage: Data[req.params.cid].cimage,
      cbannerimg: Data[req.params.cid].cbannerimg,
      subscriberCount: toLimit,
      subscriberCountReal: subs1, //Data[req.params.cid].subscriberCountRealEst,
      subscriberCountAPI: Data[req.params.cid].apiSubCount,
      subGainMax: Data[req.params.cid].estBoostGainMax,
      subGainMin: Data[req.params.cid].estBoostGainMin,
      totalViewCount: Data[req.params.cid].viewCount,
      verified: Data[req.params.cid].verified
    });*/
    if(Data[req.params.cid].cbannerimg && Data[req.params.cid].cbannerimg) {
	if(Data[req.params.cid].apiSubCount < 1000) {
    	return res.json({error:false, history: Data[req.params.cid].statHistory, stats: Data[req.params.cid].stats||[], DataContents: [{name: "ChannelID", value: Data[req.params.cid].cid}, {name: "ChannelTitle", value: cname},{name: "ChannelBanner", value: Data[req.params.cid].cbannerimg},{name: "ChannelImage", value: Data[req.params.cid].cimage},{name: "ChannelGoal", value: goalManager(toLimit)},{name: "ChannelEstParams", value: {followerCount: Data[req.params.cid].apiSubCount, subGain: Data[req.params.cid].estBoostGainMax, didAudit: Data[req.params.cid].isAudited, auditCount: Data[req.params.cid].auditCount, altGoal: parseInt(Data[req.params.cid].channelGoal), viewsCountAPI: Data[req.params.cid].viewCount, verified: Data[req.params.cid].verified, socialMedias: Data[req.params.cid].socialMedias||[], rankScore: Data[req.params.cid].rankScore||0, viewCountEst: Data[req.params.cid].viewCountEst||0, viewsGainsEst: Data[req.params.cid].estViewsGains1||[], viewsGainsEst: Data[req.params.cid].estViewsGains1||[], userRank: Data[req.params.cid].rank||0, customEmojiImg: Data[req.params.cid].customEmojiImg||""}}]});
	} else {
	return res.json({error:false, history: Data[req.params.cid].statHistory, stats: Data[req.params.cid].stats||[], DataContents: [{name: "ChannelID", value: Data[req.params.cid].cid}, {name: "ChannelTitle", value: cname},{name: "ChannelBanner", value: Data[req.params.cid].cbannerimg},{name: "ChannelImage", value: Data[req.params.cid].cimage},{name: "ChannelGoal", value: goalManager(toLimit)},{name: "ChannelEstParams", value: {followerCount: subs1, subGain: Data[req.params.cid].estSubGain, didAudit: Data[req.params.cid].isAudited, auditCount: Data[req.params.cid].auditCount, altGoal: parseInt(Data[req.params.cid].channelGoal), viewsCountAPI: Data[req.params.cid].viewCount, verified: Data[req.params.cid].verified, socialMedias: Data[req.params.cid].socialMedias||[], rankScore: Data[req.params.cid].rankScore||0, viewCountEst: Data[req.params.cid].viewCountEst||0, viewsGainsEst: Data[req.params.cid].estViewsGains1||[], viewsGainsEst: Data[req.params.cid].estViewsGains1||[], userRank: Data[req.params.cid].rank||0, customEmojiImg: Data[req.params.cid].customEmojiImg||""}}]});
	}
         //{"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
    }
  } else {
    return res.json({error:true, DataContents: []});
  }
});
app.get("/estimations/tiktok/statshist/:cid", function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (TikTokData[req.params.cid]) {
    return res.json(TikTokData[req.params.cid]);
  } else {
    return res.send("oof");
  }
});

app.get("/estimations/youtube/statshist/:cid", function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (Data[req.params.cid]) {
    return res.json(Data[req.params.cid]);
  } else {
    return res.send("oof");
  }
});
app.get("/api/public/fakecounts/:cid", verifyAuth, function(req, res) {
	  res.setHeader("Cache-Control", "no-store");   // growth must never be served from a browser/CDN cache
	  //res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.params.cid == undefined) {
    console.log("lol.");
    return;
  }
  /*
  if(!Data[req.params.cid]) {
      Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
              //savedata(Data);
  }*/
  if (FCData[req.params.cid]) {
    /*return res.json({
      cid: Data[req.params.cid].cid,
      cname: Data[req.params.cid].cname,
      cimage: Data[req.params.cid].cimage,
      cbannerimg: Data[req.params.cid].cbannerimg,
      subscriberCount: toLimit,
      subscriberCountReal: subs1, //Data[req.params.cid].subscriberCountRealEst,
      subscriberCountAPI: Data[req.params.cid].apiSubCount,
      subGainMax: Data[req.params.cid].estSubGain,
      subGainMin: Data[req.params.cid].estSubGainMin,
      totalViewCount: Data[req.params.cid].viewCount,
      verified: Data[req.params.cid].verified
    });*/
    toLimit = Math.round(FCData[req.params.cid].apiSubCount+FCData[req.params.cid].subscriberCountTemp);
    //if(FCData[req.params.cid].cbannerimg && FCData[req.params.cid].cbannerimg.url) {
    return res.json({error:false, DataContents: [{name: "ChannelID", value: FCData[req.params.cid].cid}, {name: "ChannelTitle", value: FCData[req.params.cid].cname},{name: "ChannelBanner", value: ""},{name: "ChannelImage", value: ""},{name: "ChannelGoal", value: 0},{name: "ChannelEstParams", value: {followerCount: toLimit, subGainMin: FCData[req.params.cid].estSubGainMin, subGainMax: FCData[req.params.cid].estSubGain, isAudited: false}}]});
     //{"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
  } else {
    return res.json({error:true, DataContents: []});
  }
});
// app.get("/est/youtube/:cid/:none", function(req, res) {
//   res.setHeader("Access-Control-Allow-Origin", "*");
//   if (req.params.cid == undefined) {
//     console.log("lol.");
//     return;
//   }
//   if(!Data[req.params.cid]) {
//             Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
//               return res.send('oof');
//               //savedata(Data);
//             }
//   if (Data[req.params.cid]) {
//     var gain = parseInt(Data[req.params.cid].estSubGain);
//     var Gain = gain;
//     var padd = pad(
//       Data[req.params.cid].apiSubCount.toString().substring(3).length
//     );
//     var subs = clamp(Data[req.params.cid].subscriberCountTemp, -padd, padd);
//     var toLimit = Math.round(Data[req.params.cid].apiSubCount + subs);
//     var Min = getMin(Gain);
//     var Max = getMax(Gain);
//     return res.json({
//       username: Data[req.params.cid].cid,
//       cname: Data[req.params.cid].cname,
//       cimage: Data[req.params.cid].cimage,
//       subscriberCount: toLimit,
//       subscriberCountAPI: Data[req.params.cid].apiSubCount,
//       estSubGain: gain,
//       expires: Data[req.params.cid].duration
//     });
//     //{"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
//   }
//   //Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
//   //return res.send('wtf.');
// });
//TikTokData
// global.tiktokURL = 'http://api-h2.tiktokv.com/aweme/v1/user/follower/list/?user_id=';
app.get("/stats", function(req, res) {
  var Details = {error: true, quotaLeft: 0, msg: "ACCESS DENIED", service: "none", providedData: {}};
  var aKeyIndex = Keys.findIndex(key=>key.apiKey==req.query.akey);
  var sKeyIndex = Keys.findIndex(key=>key.secretKey==req.query.skey);
  // Unknown api key, or the two keys belong to different entries. (A bad
  // akey with a good skey used to crash on Keys[-1] below.)
  if(aKeyIndex == -1 || aKeyIndex != sKeyIndex) {
	return res.json(Details);
  }
  if(Keys[aKeyIndex].useOnlyForItsProperty == true) {
	if(req.headers['Referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['Referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
	if(req.headers['referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
  }
  if(Keys[aKeyIndex].quotaLimitCounter >= Keys[aKeyIndex].definedQuotaLimit) {
	Keys[aKeyIndex].hasGoneOverQuotaLimit = true;
  }
  Keys[aKeyIndex].quotaLimitCounter += 0.50;
  if(req.query.type == undefined || req.query.q == undefined) {
	return res.json(Details);
  }
  if(req.query.type == undefined && req.query.q == undefined) {
	return res.json(Details);
  }
  // ?type=tiktok&q=CharliDAmelio: TikTok entries are stored lowercased, and
  // part of the reply below used to look the name up without lowercasing
  // it -- any capital letter crashed the request. Channels with no gain
  // history yet (no subGains) crashed it too.
  var ttEntry = TikTokData[String(req.query.q).toLowerCase()];
  var ytEntry = Data[req.query.q];
  var ttGains = (ttEntry && ttEntry.subGains) || [];
  var ytGains = (ytEntry && ytEntry.subGains) || [];
  if (TikTokData[req.query.q.toLowerCase()] && req.query.type.toLowerCase() == "tiktok" && aKeyIndex == sKeyIndex && Keys[aKeyIndex].disabled == false && TikTokData[req.query.q.toLowerCase()].ttimage) {
     Details.error = false;
     Details.msg = "SUCCESS";
     Details.service = "tiktok";
     Details.quotaLeft = Math.round(Keys[aKeyIndex].definedQuotaLimit-Keys[aKeyIndex].quotaLimitCounter);
     Details.providedData = {
	userInfo: {
		userName: TikTokData[req.query.q.toLowerCase()].ttName,
		userRank: TikTokData[req.query.q.toLowerCase()].rankScore||-1,
		userDetails: {
			avatar: ""||TikTokData[req.query.q.toLowerCase()].ttimage.replace('-sign','').split('?')[0],
			bannerImage: ""||TikTokData[req.query.q.toLowerCase()].ttimage.replace('-sign','').split('?')[0],
			followerCount: TikTokData[req.query.q.toLowerCase()].apiSubCount,
			lastFollowerCount: TikTokData[req.query.q.toLowerCase()].oldAPISubCount,
			"growth": {
				"subGains": {
					"100": ttGains.slice((ttGains.length-100)),
					"60": ttGains.slice((ttGains.length-60)),
					"30": ttGains.slice((ttGains.length-30)),
					"13": ttGains.slice((ttGains.length-13)),
				},
				subGainsInNumbers: {
					"100": calculate(ttGains.slice((ttGains.length-100)), 100).toString(),
					"60": calculate(ttGains.slice((ttGains.length-60)), 60).toString(),
					"30": calculate(ttGains.slice((ttGains.length-30)), 30).toString(),
					"28": calculate(ttGains.slice((ttGains.length-28)), 28).toString(),
					"13": calculate(ttGains.slice((ttGains.length-13)), 13).toString()
				}
			}
		}
	}
     };
   }
  if (Data[req.query.q] && req.query.type.toLowerCase() == "youtube" && aKeyIndex == sKeyIndex && Keys[aKeyIndex].disabled == false && Data[req.query.q].cbannerimg) {
     Details.error = false;
     Details.msg = "SUCCESS";
     Details.service = "youtube";
     Details.quotaLeft = Math.round(Keys[aKeyIndex].definedQuotaLimit-Keys[aKeyIndex].quotaLimitCounter);
     Details.providedData = {
	userInfo: {
		userName: Data[req.query.q].cname,
		userID: Data[req.query.q].cid,
		userRank: Data[req.query.q].rank,
		userViews:Data[req.query.q].viewCount,
		userDetails: {
			avatar: Data[req.query.q].cimage,
			bannerImage: ""||Data[req.query.q].cbannerimg,
			followerCount: Data[req.query.q].apiSubCount,
			lastFollowerCount: Data[req.query.q].oldAPISubCount,
			"growth": {
				"subGains": {
					"100": ytGains.slice((ytGains.length-100)),
					"60": ytGains.slice((ytGains.length-60)),
					"30": ytGains.slice((ytGains.length-30)),
					"13": ytGains.slice((ytGains.length-13)),
				},
				subGainsInNumbers: {
					"100": calculate(ytGains.slice((ytGains.length-100)), 100).toString(),
					"60": calculate(ytGains.slice((ytGains.length-60)), 60).toString(),
					"30": calculate(ytGains.slice((ytGains.length-30)), 30).toString(),
					"28": calculate(ytGains.slice((ytGains.length-28)), 28).toString(),
					"13": calculate(ytGains.slice((ytGains.length-13)), 13).toString()
				}
			}
		}
	}
     };
   }
   return res.json(Details);
});
app.get("/estimations/tiktok/stats/:cid", function(req, res) {
     res.setHeader("Access-Control-Allow-Origin", "*");
   if (req.params.cid.toLowerCase() == undefined) {
     console.log("lol.");
     return;
   }
  /*
  var aKeyIndex = Keys.findIndex(key=>key.apiKey==req.query.akey);
  var sKeyIndex = Keys.findIndex(key=>key.secretKey==req.query.skey);
  if(!Keys[aKeyIndex] && !Keys[sKeyIndex]) {
	return res.json({error:true, DataContents: []}); 
  }
  if(aKeyIndex == -1 && sKeyIndex == -1) {
	return res.json({error:true, DataContents: []}); 
  }
  if(Keys[aKeyIndex].useOnlyForItsProperty == true) {
	if(req.headers['Referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['Referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
	if(req.headers['referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
  }
  if(Keys[aKeyIndex].quotaLimitCounter >= Keys[aKeyIndex].definedQuotaLimit) {
	Keys[aKeyIndex].hasGoneOverQuotaLimit = true;
  }
  Keys[aKeyIndex].quotaLimitCounter += 0.10;*/
  if(!TikTokData[req.params.cid.toLowerCase()] && req.params.cid && req.params.cid.length >= 3) {
             TikTokData[req.params.cid.toLowerCase()] = {"cid":req.params.cid.toLowerCase(),"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3,"manualGain":false};
               //savedata(Data);
  }
   if (TikTokData[req.params.cid.toLowerCase()]) {
     var gain = parseInt(TikTokData[req.params.cid.toLowerCase()].estSubGain);
     var Gain = gain;
     var padd = parseInt((pad(
       TikTokData[req.params.cid.toLowerCase()].apiSubCount.toString().substring(4).length)-(pad(
       TikTokData[req.params.cid.toLowerCase()].apiSubCount.toString().substring(4).length
     )/100))+1);
     if(TikTokData[req.params.cid.toLowerCase()].apiSubCount < 100000000) {
	padd = parseInt((pad(
       TikTokData[req.params.cid.toLowerCase()].apiSubCount.toString().substring(2).length
     )-(pad(
       TikTokData[req.params.cid.toLowerCase()].apiSubCount.toString().substring(2).length
     )/100))+1);
     }
     if(TikTokData[req.params.cid.toLowerCase()].apiSubCount > 10000000 && TikTokData[req.params.cid.toLowerCase()].apiSubCount < 99999999) {
	padd = parseInt((pad(
       TikTokData[req.params.cid.toLowerCase()].apiSubCount.toString().substring(3).length
     )-(pad(
       TikTokData[req.params.cid.toLowerCase()].apiSubCount.toString().substring(3).length
     )/100))+1);
     }
     var subs = Math.round(TikTokData[req.params.cid].apiSubCount+TikTokData[req.params.cid].subscriberCountTemp);
     var toLimit = Math.round(subs);
     var Min = getMin(Gain);
     var Max = getMax(Gain);
     return res.json({
       history: TikTokData[req.params.cid].statHistory,
       username: TikTokData[req.params.cid.toLowerCase()].cid.toLowerCase(),
       userImage: ""||TikTokData[req.params.cid.toLowerCase()].ttimage,
       userNickName: TikTokData[req.params.cid.toLowerCase()].ttName,
       followerCount: toLimit,
       followerCountAPI: TikTokData[req.params.cid.toLowerCase()].apiSubCount,
       subGainMin: TikTokData[req.params.cid.toLowerCase()].estSubGainMin,
       subGainMax: TikTokData[req.params.cid.toLowerCase()].estSubGain,
       thresh: padd,
       heartCount: TikTokData[req.params.cid.toLowerCase()].heartCount
     });
     //{"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
   }
//   //Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
	//return res.send('wtf.');
});
app.get("/est/roblox_items/:assetId/:aKey/:sKey", function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!ItemData[req.params.assetId]) {
    return res.send('wtf');
    //{"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
  }
  if (ItemData[req.params.assetId]) {
    var gain = parseInt(ItemData[req.params.assetId].estSubGain);
    return res.json({
      assetId: ItemData[req.params.assetId].cid,
      saleCount: ItemData[req.params.assetId].subscriberCountTemp,
      estSubGain: gain,
      aimage: ItemData[req.params.assetId].cimage
    });
    //{"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
  }
  //Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
  //return res.send('wtf.');
});
const axios = require("axios");
//npm i js-twitter-scraper
//https://users.roblox.com/v1/users/search?keyword=google&limit=10

app.get("/api/roblox/:cid",verifyAuth, (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  ////
  console.log(req.params.cid);
  ////
  var urluser = 'https://users.roblox.com/v1/users/'+req.params.cid;
      var user = {};
      var request = require("request");
    
    try {
    request(
      {
        method: "GET",
        url: urluser,
        //headers: h
      },
      function(err, response, text) {
        //console.log(url);
        user.id = JSON.parse(text).id;
	user.displayName = JSON.parse(text).displayName;
	user.username = JSON.parse(text).name;
        //return res.json(user);
      });
    request(
      {
        method: "GET",
        url: 'https://friends.roblox.com/v1/users/'+req.params.cid+'/followers/count',
        //headers: h
      },
      function(err, response, text) {
        //console.log(url);
        user.followerCount = JSON.parse(text).count;
      //https://thumbnails.roblox.com/v1/users/avatar?userIds=1&size=720x720&format=Png&isCircular=true
      });
         request(
      {
        method: "GET",
        url: 'https://thumbnails.roblox.com/v1/users/avatar?userIds='+req.params.cid+'&size=720x720&format=Png&isCircular=true',
        //headers: h
      },
      function(err, response, text) {
        //console.log(url);
	if(!JSON.parse(text).data) {
		return res.json({error: 1});
	}
	if(JSON.parse(text).data.length <= 0) {
		return res.json({error: 1});
	}
	if(JSON.parse(text).data != undefined || JSON.parse(text).data.length >= 1) {
        	user.avatarImage = JSON.parse(text).data[0].imageUrl;
        }
	return res.json(user);
     });

     }catch(err) {

     }
	//res.json(user);
});

app.get("/api/twitter/:cid", (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  ////
  console.log(req.params.cid);
  ////
  var urluser = 'https://api.twitter.com/2/users/by/username/twitter?user.fields=created_at%2Cdescription%2Centities%2Clocation%2Cpinned_tweet_id%2Cprofile_image_url%2Cprotected%2Cpublic_metrics%2Curl%2Cverified%2Cwithheld';
      var user = {};
      var request = require("request");
    
    try {
 fetch("https://twitter.com/"+req.params.cid, {}).then(response=>response.json()).then((data)=>{
	//console.log(data);
	return res.json(data||{});
});

     }catch(err) {
	
     }
	//res.json(user);
});

function makeid2(length) {
  var result = "";
  var characters =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"; //-_
  var charactersLength = characters.length;
  for (var i = 0; i < length; i++) {
    result += characters.charAt(Math.floor(Math.random() * charactersLength));
  }
  return result;
}
// var ttantiSpamNow = Date.now();
function isobj(ON) {
  if( (typeof ON === "object" || typeof ON === 'function') && (ON !== null) )
  {
      return 1;
  }
  return 0;
}
app.get('/apis/tiktok_api_', function (req, res) {
res.setHeader('Access-Control-Allow-Origin', '*');
if(req.query.id == undefined) {
        console.log('lol.');
        return;
}
(async () => {
       try {
	   var newVKey = "verify_"+makeid(36); // "verify_l2mgtswn_qZ0wvmY9_JtQM_4ab1_9tCI_8YgeV0K1Ka9I";
        const cheerio = require("cheerio");
	   const axios = require('axios');

    axios.get('https://www.tiktok.com/@'+req.query.id)
    .then(res1 => {

	const $ = cheerio.load(res1.data);
	return res.json(JSON.parse($("#SIGI_STATE").text()));
}).catch((error) => {
            console.log(error)
});

    } catch (error) {
	   console.log(error);
        return res.json({error:true, msg: error});
    }
})();
});
/*app.get('/api/tiktok/:cid', function (req, res) {  res.setHeader('Access-Control-Allow-Origin', '*');
if(req.params.cid == undefined) {
        console.log('lol.');
        return;
}
      var req_id = "0";
      //tiktok-scraper
      var user = {"success":false,"id":"","name":"","avatar":"","followers":0,"hearts":0};
      var h = {
        'Accept': 'application/json',
        'User-Agent': 'okhttp/3.10.0.1',
	 'passport-sdk-version': '19',
        'sdk-version': '2',
	 'x-ss-tc': 0,
        'X-SS-REQ-TICKET': Math.floor(Date.now()),
        'x-ss-req-ticket': Math.floor(Date.now()),
        'X-Khronos': Math.floor(Date.now()/1000),
	 'X-Gorgon': Math.floor(Date.now()*4/1000),
        'Host': 'api-va.tiktokv.com',
        'Connection': 'Keep-Alive',
        'x-tt-store-idc':'useast5',
        'x-tt-store-region':'us',
        'x-tt-store-region-src':'useast5',
        '_ttp':'',
        'x-tt-token':'',
        'multi_login': '',
        'x-tt-cmpl-token':'',
        'odin_tt':'',
        'Cookie': ''		   //'Cookie':ttApiCookie,
    };
      (async () => {
          try {
              //console.log(user1.user.id, "=> ", req.params.cid);
              var urls = "";
              // if(IDData.indexOf(id=>id.nameToID==req.params.cid.toString())<-1) {
              //   const user1 = await TikTokScraper.getUserProfileInfo(req.params.cid.toString(), {});
              //   IDData.push({nameToID: req.params.cid.toString(), idToName: user1.user.id});
              //   console.log({nameToID: req.params.cid.toString(), idToName: user1.user.id});
              //   var index = IDData.indexOf(id=>id.nameToID==req.params.cid.toString());
              //   urls = 'https://api2.musical.ly/aweme/v1/user/?user_id='+IDData[index].idToName+'&max_time=0&count=20&os_api=22&device_type=SM-G965N&ssmix=a&manifest_version_code=170804&dpi=320&uoo=0&carrier_region=FI&region=US&carrier_region_v2=244&app_name=trill&version_name=17.8.4&timezone_offset=7200&ts='+(Date.now()/1000).toString()+'&ab_version=17.8.4&cpu_support64=false&ac2=wifi&app_type=normal&ac=wifi&host_abi=armeabi-v7a&update_version_code=170804&channel=apkpure&_rticket='+(Date.now()).toString()+'&device_platform=android&build_number=17.8.4&locale=en&op_region=FI&version_code=170804&timezone_name=Africa%2FHarare&cdid=da7701d1-bccd-4a34-8d28-a415f66616d0&openudid=bd877f28460fd344&sys_region=US&device_id=6892099126046656001&app_language=en&resolution=900*1600&os_version=5.1.1&language=en&device_brand=samsung&aid=1180';
              // } else {
              //    var index = IDData.indexOf(id=>id.nameToID==req.params.cid.toString());
              //    console.log(index);
              //    urls = 'https://api2.musical.ly/aweme/v1/user/?user_id='+IDData[index].idToName+'&max_time=0&count=20&os_api=22&device_type=SM-G965N&ssmix=a&manifest_version_code=170804&dpi=320&uoo=0&carrier_region=FI&region=US&carrier_region_v2=244&app_name=trill&version_name=17.8.4&timezone_offset=7200&ts='+(Date.now()/1000).toString()+'&ab_version=17.8.4&cpu_support64=false&ac2=wifi&app_type=normal&ac=wifi&host_abi=armeabi-v7a&update_version_code=170804&channel=apkpure&_rticket='+(Date.now()).toString()+'&device_platform=android&build_number=17.8.4&locale=en&op_region=FI&version_code=170804&timezone_name=Africa%2FHarare&cdid=da7701d1-bccd-4a34-8d28-a415f66616d0&openudid=bd877f28460fd344&sys_region=US&device_id=6892099126046656001&app_language=en&resolution=900*1600&os_version=5.1.1&language=en&device_brand=samsung&aid=1180';
              // }
            user1 = {};
              //if(IDData.indexOf(id=>id.nameToID==req.params.cid.toString())!=-1) {
              //var index = IDData.indexOf(id=>id.nameToID==req.params.cid.toString());
              //console.log(index);
              //urls = 'https://api-va.tiktokv.com/aweme/v1/user/profile/other/?user_id='+req.params.cid+'&max_time=0&count=8&os_api=22&device_type=SM-G965N&ssmix=a&manifest_version_code=170804&dpi=320&uoo=0&carrier_region=FI&region=US&carrier_region_v2=244&app_name=trill&version_name=17.8.4&timezone_offset=7200&ts='+(Date.now()/1000).toString()+'&ab_version=17.8.4&cpu_support64=false&ac2=wifi&app_type=normal&ac=wifi&host_abi=armeabi-v7a&update_version_code=170804&channel=apkpure&_rticket='+(Date.now()).toString()+'&device_platform=android&build_number=17.8.4&locale=en&op_region=FI&version_code=170804&timezone_name=Africa%2FHarare&cdid=da7701d1-bccd-4a34-8d28-a415f66616d0&openudid=bd877f28460fd344&sys_region=US&device_id=6892099126046656001&app_language=en&resolution=900*1600&os_version=5.1.1&language=en&device_brand=samsung&aid=1233';
		urls = 'https://api-va.tiktokv.com/aweme/v1/user/profile/other/?user_id='+req.params.cid+'&with_mutual=true&address_book_access=1&from=0&user_avatar_shrink=188_188&user_cover_shrink=750_422&iid=7107321256064894762&device_id=7107317421387777578&ac=wifi&channel=beta&aid=1233&app_name=tiktok&version_code=240716&version_name=24.7.16&device_platform=android&ab_version=24.7.16&ssmix=a&device_type=SM-A805N&device_brand=samsung&language=en&os_api=22&os_version=5.1.1&openudid=cc4a045ad653335b&manifest_version_code=2022407160&resolution=900*1600&dpi=240&update_version_code=2022407160&_rticket=1654807362176&app_type=normal&sys_region=US&mcc_mnc=310410&timezone_name=EST%2FHelsinki&ts=1654807361&timezone_offset=7200&build_number=24.7.16&region=US&carrier_region=US&uoo=0&app_language=en&locale=en&op_region=US&ac2=wifi&host_abi=x86&cdid=de35d1dd-a5d4-4cb1-bab2-df1d7c05c5f6';
           	//}
              //console.log(IDData);
              request(
              {
                method: "POST", // was POST
                url: urls,
                headers: h
              },
              function (err, response, text) {
                console.log(text);
                if(err) {
			return;
                }
                if(text == "undefined" || text == undefined) {
                    return;
                }
                if(JSON.parse(text).user) {
                  user.success = true;
                } else {
                  user.success = false;
                  return res.json({success:false});
                }
                user.id=JSON.parse(text).user.unique_id;
                user.name=JSON.parse(text).user.nickname;
                user.followers=JSON.parse(text).user.follower_count;
                user.avatar = JSON.parse(text).user.avatar_thumb.url_list[0];
                //user.hearts = user1.stats.heart;
                return res.json(user);
              }); 
          } catch (error) {
              console.log(error);
          }
      })();
    //return res.send(JSON.parse(user));
});*/
//igApiCookie
app.get('/apis/ig', function (req, res) {
res.setHeader('Access-Control-Allow-Origin', '*');
if(req.query.name == undefined) {
        console.log('lol.');
        return;
}
//const TikTokScraper = require('tiktok-scraper');
    try {
	   var newVKey = "verify_l5mk4wbm_ncwDu8ZN_lFi1_49DC_Awhw_c2VgOLiIp3FX"; // "verify_l2mgtswn_qZ0wvmY9_JtQM_4ab1_9tCI_8YgeV0K1Ka9I";
    request(
      {
      method: "GET",
	//url:'https://us.tiktok.com/api/user/detail/?uniqueId='+req.query.name+ttEndUrl,
      url: 'https://i.instagram.com/api/v1/users/web_profile_info/?username='+req.query.name,
	json: true,
	headers: {
               //"user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/103.0.0.0 Safari/537.36",
               "user-agent": makeid(24),
		    "referer": "https://www.instagram.com/"+makeid(24),
		    "Host": "i.instagram.com",
		    "origin": "https://www.instagram.com",
		    "cookie": igApiCookie,
		    "x-csrftoken": "",
		    "x-ig-app-id": "936619743392459",
		    "x-absd-id": "198387",
		    "x-ig-www-claim": "hmac.AR2zojAtEV7qMihCi4b8qDYFqQof1tfrL0EGgCuzSlGVzeLz",
		}
      },
      function(err, response, text) {
		return res.json(text);
	});
    } catch (error) {
	   console.log(error);
        return res.json({error:true, msg: error});
    }
});
app.get('/apis/tiktok_api_full', function (req, res) {
res.setHeader('Access-Control-Allow-Origin', '*');
if(req.query.id == undefined) {
        console.log('lol.');
        return;
}
//const TikTokScraper = require('tiktok-scraper');
    try {
	   var newVKey = "verify_l5mk4wbm_ncwDu8ZN_lFi1_49DC_Awhw_c2VgOLiIp3FX"; // "verify_l2mgtswn_qZ0wvmY9_JtQM_4ab1_9tCI_8YgeV0K1Ka9I";
    request(
      {
      method: "GET",
	url:'https://us.tiktok.com/api/user/detail/?uniqueId='+req.query.name+ttEndUrl,
      //url: 'https://api-va.tiktokv.com/aweme/v1/user/profile/other/?user_id='+req.query.id+'&with_mutual=true&address_book_access=1&from=0&user_avatar_shrink=188_188&user_cover_shrink=750_422&iid=7107321256064894762&device_id=7107317421387777578&ac=wifi&channel=beta&aid=1233&app_name=tiktok&version_code=240716&version_name=24.7.16&device_platform=android&ab_version=24.7.16&ssmix=a&device_type=SM-A805N&device_brand=samsung&language=en&os_api=22&os_version=5.1.1&openudid=cc4a045ad653335b&manifest_version_code=2022407160&resolution=900*1600&dpi=240&update_version_code=2022407160&_rticket=1654807362176&app_type=normal&sys_region=US&mcc_mnc=310410&timezone_name=EST%2FHelsinki&ts=1654807361&timezone_offset=7200&build_number=24.7.16&region=US&carrier_region=US&uoo=0&app_language=en&locale=en&op_region=US&ac2=wifi&host_abi=x86&cdid=de35d1dd-a5d4-4cb1-bab2-df1d7c05c5f6',
	json: true,
	headers: {
               "user-agent": makeid(24),
               "referer": "https://us.tiktok.com/",
		    "Host": "us.tiktok.com",
		    "cookie": ttApiCookie,
		}
      },
      function(err, response, text) {
		return res.json(text);
	});
    } catch (error) {
	   console.log(error);
        return res.json({error:true, msg: error});
    }
});
//https://api2.musical.ly/aweme/v1/user/?user_id=5831967&sec_user_id=MS4wLjABAAAA-VASjiXTh7wDDyXvjk10VFhMWUAoxr8bgfO1kAL1-9s&max_time=0&count=20&offset=0&source_type=2&address_book_access=1&gps_access=2&vcd_count=0&carrier_region_v2=228&app_skin=white&ts=1587235310&host_abi=armeabi-v7a&_rticket=1587235310939&op_region=Fl&mcc_mnc=310004
//https://api-va.tiktokv.com/aweme/v1/user/?sec_user_id=MS4wLjABAAAA-VASjiXTh7wDDyXvjk10VFhMWUAoxr8bgfO1kAL1-9s&aid=1233&device_platform=android&isAndroid=true&max_age=0&max_time=0&count=8
//https://api2.musical.ly/aweme/v1/user/?user_id=1&aid=1233&device_platform=android&isAndroid=true
app.get('/statsTT/user/tik/tok/:id', function (req, res1) {
res1.setHeader('Access-Control-Allow-Origin', '*');
 	// Keys[aKeyIndex].quotaLimitCounter += 0.10;
   //if ( aKeyIndex == sKeyIndex && Keys[aKeyIndex].hasGoneOverQuotaLimit == false && Keys[aKeyIndex].disabled == false) {
const request = require('request');
//const TikTokScraper = require('tiktok-scraper');
var eachHosts = ['api-va.tiktokv.com','api2.musical.ly', 'api2-16-h2-eagle.musical.ly'];
   /*
sec-ch-ua: " Not A;Brand";v="99", "Chromium";v="101", "Google Chrome";v="101"
sec-ch-ua-mobile: ?0
sec-ch-ua-platform: "Windows"
sec-fetch-dest: empty
sec-fetch-mode: cors
sec-fetch-site: same-site
   */
    var h = {
             'Accept': '*/*',
             'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/101.0.4951.54 Safari/537.36',
             'Host': 'api-va.tiktokv.com',
             'Connection': 'Keep-Alive',
	     'passport-sdk-version': '19',
             'sdk-version': '2',
	     'x-ss-tc': 0,
             'X-SS-REQ-TICKET': Math.floor(Date.now()),
             'X-Khronos': Math.floor(Date.now()/1000),
             'cookie': 'tt_csrf_token=GaNexkcs-Vt1l-u4kKry3w9ZkP2Dh49OtT4U; _abck=68525FFC81CDF7A263018FE2D9266954~-1~YAAQHxYcuKX6UZWAAQAAbji0lgewfCn6WsJdMoQXLJd++oI33KOPfCMByM0WOkNb/o6KAegcHZk+EPFOHCZHgAuhKnNTFFaIElFxAQrsaSp7DFxltBmj9tSU/aad5oR2fIQFDeAX5Nn6OBm4sJRlc/i+2f8De90XWz1wODHHjDgVfmaqsX9k1iGZH6T6h7khGyoeUn8JtNe2ePqW3wlOD947Vq9Wv5MzjOPqSLcTA2jMq/yB0AFgM7fKVdz9VIqf67sw+uOdvhhzijyCIlCbltJCinyrmlEMi2b18sBGZ9llxyYDfzLB5Tjjfz/Vfvm1xmVbqD/sNamv8iRefYRXNqYgoTkfxQ9c8K4gyFYsxDFw6DAxbJRLaBx/tck=~-1~-1~-1; ak_bmsc=B434E831198B69E97E138E0FA5F22368~000000000000000000000000000000~YAAQHxYcuKb6UZWAAQAAbji0lg9mMXBuPyQYmL9rY00K3cwKbfBuDcA+RGVrIFpgSgWODMlB3uXYgApEXIOxcrohhz19nVC807uCmIlwRetfAhXRDcp17g9gmphE1Np+/le26IP3ZE1EgjNaHdlxvSf84BynJJyQp+nxugIjNVr5A/s3Rioz1eDM4rxC5KS+6chxeE+LxtFOE3F/1w5OwKBovumGqeC2Mc7XegcYSoj8F8BBhSiMb6ri6f0TlOYHYnQVTN6Zg5PEqu5ezTp7Jx1OkOs26on34abgSUdEQNdQXxOPqC9+7qDIpcmIQQ2jJtUpYQhkXKytZEluYp/gV9hxmCOrsi0f+TDlgHlJLbF/wDzd+9NtZ9rewv8pnJ+djWPCHoMS6oHgTw==; bm_sz=F928BEBDA79165A57A723CF973302203~YAAQHxYcuKj6UZWAAQAAbji0lg+mVdDdtJeRyBA2szjy4vbZd5WoyvgqpdYwmKEd6CjCHUMC+KLEj0LHRVr2NMyaLzmCopmL5bsgW5wBK7GT1KM6lD5bHwbJ37bgi7Jroyig1iBF1mPeBBWjOlLThomroBGbOQPNytKrnpQMtSEhwx1hqv4QgirvzRnimgCytns4xnEO0obVPohdvveGkmCwonhNYbikb2Rk4xTOWmES2FxPKAlox0H7b83105BwIbtI2xWWIboHuYZTr+lIg5E8odgNa/8Q6+tIVNBHA+6mrG0=~4340022~4337713; _gcl_au=1.1.299233011.1651795837; amplitude_id_bc73d2c89ab647ec4aa1a2d38de9a951tiktok.com=eyJkZXZpY2VJZCI6ImM2Zjg5YWE0LTc1ZmQtNGIxZS05MGEyLTBkMzIzMzE0MjRhZlIiLCJ1c2VySWQiOm51bGwsIm9wdE91dCI6ZmFsc2UsInNlc3Npb25JZCI6MTY1MTc5NTgzNzYyNSwibGFzdEV2ZW50VGltZSI6MTY1MTc5NTgzNzYyNSwiZXZlbnRJZCI6MCwiaWRlbnRpZnlJZCI6MCwic2VxdWVuY2VOdW1iZXIiOjB9; amplitude_id_765ed530d0f6d48769c02ff01529d23a_devtiktok.com=eyJkZXZpY2VJZCI6Ijc4MWVlM2I4LTVjMmEtNDM5ZS05NzYzLThmYzdlODAwMDhhY1IiLCJ1c2VySWQiOm51bGwsIm9wdE91dCI6ZmFsc2UsInNlc3Npb25JZCI6MTY1MTc5NTgzNzYyNywibGFzdEV2ZW50VGltZSI6MTY1MTc5NTgzNzYyNywiZXZlbnRJZCI6MCwiaWRlbnRpZnlJZCI6MCwic2VxdWVuY2VOdW1iZXIiOjB9; ajs_anonymous_id=180c0268-a81f-4fae-ac11-7fddb9af2a0c; ttwid=1%7CsGHvYGyFfzf6S_F6-7kDCFVy4fDRl6_VR7htej-ANmE%7C1651795842%7Cfcd0cb3fd9bd448874b16e8f680e3ef625d4145b99bd4ec8af9abdec856255c8; s_v_web_id=verify_l2tonxnq_5jFTONY1_ARv4_4cWv_8iAy_xlBrzmZCFzPZ; msToken=zTchpcal5mmqDKYl4--RZb5Hnf3K1xN1IMLVb-9-6JX5iFOS2Thx_0YW9om0UK2uFylxUMRa-Sl9P5mR9XaXV-ksLRaFfUniJ_JHW4jUz8RR-m53uzF--Ysz2rBtIj--pQ47dFDdX-UNeycUZw==; bm_sv=EAB4977232F627E4E03F172D727FEEFC~+JFxndsAWqBttJfGZ0Y08y3Milqwg5kGsh3bbf0SpBp3K9nj1Y60vPBX/j032Funs+MKt8lb8RK6OAuq4KtrINocHaBsPUglp48raU85Dyy0aE6VwMM4pKjTW4haPuKu4FsPvA6QEKdgEmWghbW7WWqeUvyCgsnhooWiok1NNA4='
    };
    try {
	//const cheerio = require('cheerio');
        //const userdet = await TikTokScraper.getUserProfileInfo(req.query.q, {});
	//https://api-va.tiktokv.com/aweme/v1/user/?user_id=5831967&aid=1233&device_platform=android&isAndroid=true
	//https://api-va.tiktokv.com/aweme/v1/user/profile/other/?user_id=5831967&device_platform=android&aid=1233&isAndroid=true
	//https://api-va.tiktokv.com/aweme/v1/user/list/?user_id=5831967&aid=1233&device_platform=android&isAndroid=true&max_time=0&count=20&offset=20&device_id=6897609552684090885
	var eachHost = require('./verifyKeys.json');
    	var pickOneKey = eachHost[random(0, eachHost.length)];
	var unsignedUrl = '"https://api-va.tiktokv.com/aweme/v1/user/?user_id='+req.params.id+'&max_time=0&count=20&os_api=22&device_type=SM-G965N&ssmix=a&manifest_version_code=170804&dpi=320&uoo=0&carrier_region=FI&region=US&carrier_region_v2=244&app_name=trill&version_name=17.8.4&timezone_offset=7200&ts='+(Date.now()/1000).toString()+'&ab_version=17.8.4&cpu_support64=false&ac2=wifi&app_type=normal&ac=wifi&host_abi=armeabi-v7a&update_version_code=170804&channel=apkpure&_rticket='+(Date.now()).toString()+'&device_platform=android&build_number=17.8.4&locale=en&op_region=FI&version_code=170804&timezone_name=Africa%2FHarare&cdid=da7701d1-bccd-4a34-8d28-a415f66616d0&openudid=bd877f28460fd344&sys_region=US&device_id=6892099126046656001&app_language=en&resolution=900*1600&os_version=5.1.1&language=en&device_brand=samsung&aid=1180';
	request({method: "GET", url: unsignedUrl, json:true, headers: h}, function(err, response, text) { console.log(text); return res1.json({seriouslyFuckTikTok:true, info: text}); });
    } catch (error) {
	console.log(error);
        return res1.json({error:true});
    }
	//}
});
// Every fysc3*/top51display/fastchans HTML page polls one of the two
// endpoints below directly (every 1-5s, per open browser tab/overlay), and
// the list they build is identical for every caller -- none of it depends
// on req.query, only on FCData/TikTokData. Before this cache, EVERY single
// poll from EVERY open page rebuilt the full list from scratch and
// re-sorted it, all on Node's one event-loop thread; a burst of overlays
// polling at once meant that work piling up back-to-back instead of
// overlapping, which is what made pages feel slow to load across the
// board. Caching the built list for a second means that work happens at
// most once per second no matter how many clients are polling.
const listCache = new Map();
function getCachedList(key, ttlMs, buildFn) {
  const cached = listCache.get(key);
  const now = Date.now();
  if (cached && (now - cached.at) < ttlMs) return cached.data;
  const data = buildFn();
  listCache.set(key, { data, at: now });
  return data;
}

// Same cache, but holds the finished response: the JSON text, a gzipped
// copy and an ETag. These feeds are ~60 KB of JSON polled every 1-2s by
// every open overlay, so it's serialized and gzipped once per rebuild
// (~2ms) instead of once per poll, and sent ~65% smaller to anything that
// accepts gzip (every browser and OBS does).
const zlib = require('zlib');
function getCachedPayload(key, ttlMs, buildFn) {
  return getCachedList(key, ttlMs, function () {
    const json = Buffer.from(JSON.stringify(buildFn()));
    return {
      json: json,
      gzip: zlib.gzipSync(json, { level: 6 }),
      etag: 'W/"' + crypto.createHash('sha1').update(json).digest('base64').slice(0, 27) + '"'
    };
  });
}
function sendPayload(req, res, payload) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('Cache-Control', 'no-cache'); // revalidate every time; data changes each second
  res.setHeader('ETag', payload.etag);
  if (req.headers['if-none-match'] === payload.etag) return res.status(304).end();
  var body = payload.json;
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.setHeader('Content-Encoding', 'gzip');
    body = payload.gzip;
  }
  res.setHeader('Content-Length', body.length);
  return res.end(body);
}

app.get("/top50_tiktok_hexzd/live", function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var temp1 = TikTokData;
  var aKeyIndex = Keys.findIndex(key=>key.apiKey==req.query.akey);
  var sKeyIndex = Keys.findIndex(key=>key.secretKey==req.query.skey);
var ip = req.headers['x-forwarded-for'] ||
     req.socket.remoteAddress ||
     null;

  // Unknown api key, or the two keys belong to different entries: refuse
  // here. (A bad akey with a good skey used to crash on Keys[-1] below, and
  // a mismatched pair never got any reply at all.)
  if(aKeyIndex == -1 || aKeyIndex != sKeyIndex) {
	return res.json({error:true});
  }
  if(Keys[aKeyIndex].useOnlyForItsProperty == true) {
	if(req.headers['Referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['Referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
	if(req.headers['referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
  }
  if(Keys[aKeyIndex].quotaLimitCounter >= Keys[aKeyIndex].definedQuotaLimit) {
	Keys[aKeyIndex].hasGoneOverQuotaLimit = true;
  }
  Keys[aKeyIndex].quotaLimitCounter += 0.10;
   if(aKeyIndex == sKeyIndex && Keys[aKeyIndex].hasGoneOverQuotaLimit == false && Keys[aKeyIndex].disabled == false) {
  var payload = getCachedPayload('top50_tiktok', 1000, function () {
    var list = [];
    for (var [a, e] of Object.entries(temp1)) {
     //if(req.params.cid.length == 24) {
     list.push({cid: e.cid, subscriberCountRealEst: e.subscriberCountRealEst, subscriberCountRealAPI: e.apiSubCount, cname: e.ttName, cimage: e.ttimage});
     //}
    }
    list.sort(
      (a, b) =>
        Math.round(b.subscriberCountRealAPI) -
        Math.round(a.subscriberCountRealAPI)
    );
    return list;
  });
  return sendPayload(req, res, payload);
  }
  // Key disabled or over its quota -- answer instead of leaving the request
  // hanging open until the overlay's browser gives up on it.
  return res.json({error:true});
});
// Public, keyless feed for the static fyscs9listchannels site (GitHub Pages),
// so the API keys never have to ship in the browser. joinedFysc comes from
// an optional channelJoinLog.json ({ [cid]: { joinedAt } }); if that file
// doesn't exist it's simply null.
// Cached for 5s (it used to re-read channelJoinLog.json off disk and rebuild
// the whole list on every request). Both paths serve the same list, so they
// share one cache entry.
app.get(["/public/s9_data", "/public/s1_data"], function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var payload = getCachedPayload('public_s9', 5000, function () {
    var joinLog = {};
    try {
      joinLog = JSON.parse(fs.readFileSync(path.join(__dirname, 'channelJoinLog.json'), 'utf8'));
    } catch (e) {}
    var temp = [];
    for (var [a, e] of Object.entries(FCData)) {
      if (!e || !e.cid) continue;
      temp.push({
        cid: e.cid,
        cname: (e.cid.length == 24 && e.renamedTo) ? e.renamedTo : e.cname,
        subscriberCountRealAPI: Math.round(e.subscriberCountRealEst) || 0,
        cimage: e.cimage || null,
        joinedFysc: (joinLog[e.cid] && joinLog[e.cid].joinedAt) || null
      });
    }
    temp.sort((a, b) => b.subscriberCountRealAPI - a.subscriberCountRealAPI);
    return temp;
  });
  return sendPayload(req, res, payload);
});
app.get("/top50_youtube_hexzd/live", function(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  var temp1 = FCData;
  var aKeyIndex = Keys.findIndex(key=>key.apiKey==req.query.akey);
  var sKeyIndex = Keys.findIndex(key=>key.secretKey==req.query.skey);
var ip = req.headers['x-forwarded-for'] ||
     req.socket.remoteAddress ||
     null;
  // Unknown api key, or the two keys belong to different entries: refuse
  // here. (A bad akey with a good skey used to crash on Keys[-1] below, and
  // a mismatched pair never got any reply at all.)
  if(aKeyIndex == -1 || aKeyIndex != sKeyIndex) {
	return res.json({error:true});
  }
  if(Keys[aKeyIndex].useOnlyForItsProperty == true) {
	if(req.headers['Referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['Referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
	if(req.headers['referer']) {
		if(Keys[aKeyIndex].fromSiteDomain != req.headers['referer'].replace('http://','').replace('https://','').replace('/','')) {
			return res.json({error:true});
		}
	}
  }
  if(Keys[aKeyIndex].quotaLimitCounter >= Keys[aKeyIndex].definedQuotaLimit) {
	Keys[aKeyIndex].hasGoneOverQuotaLimit = true;
  }
  Keys[aKeyIndex].quotaLimitCounter += 0.10;
   if(aKeyIndex == sKeyIndex && Keys[aKeyIndex].hasGoneOverQuotaLimit == false && Keys[aKeyIndex].disabled == false) {
  var payload = getCachedPayload('top50_youtube', 1000, function () {
    var list = [];
    for (var [a, e] of Object.entries(temp1)) {
      // subscriberCountFake: just the part FYSC added on top of the
      // channel's real API count (scene_main.html's milestones use it).
      if(e && e.cid && e.cid.length == 24 && e.renamedTo) {
          list.push({ cid: e.cid, subscriberCountRealEst: e.subscriberCountRealEst, subscriberCountRealAPI: e.subscriberCountRealEst, subscriberCountFake: Math.round(e.subscriberCountTemp), cname: e.renamedTo, cimage: e.cimage, country: e.flag || e.country || null, created: e.channelCreatedAt || null});
      } else {
	  list.push({ cid: e.cid, subscriberCountRealEst: e.subscriberCountRealEst, subscriberCountRealAPI: e.subscriberCountRealEst, subscriberCountFake: Math.round(e.subscriberCountTemp), cname: e.cname, cimage: e.cimage, country: e.flag || e.country || null, created: e.channelCreatedAt || null});
      }
    }
    list.sort(
      (a, b) =>
        Math.round(b.subscriberCountRealEst) -
        Math.round(a.subscriberCountRealEst)
    );
    return list;
  });
  return sendPayload(req, res, payload);
  }
  // Key disabled or over its quota -- answer instead of leaving the request
  // hanging open until the overlay's browser gives up on it.
  return res.json({error:true});
});
app.get("/top50_youtube_hexzd/private/live", function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
var ip = req.headers['x-forwarded-for'] ||
     req.socket.remoteAddress ||
     null;

  var temp1 = Data;
  var temp = [];
  for (var [a, e] of Object.entries(temp1)) {
    temp.push({cid: e.cid, subscriberCountRealEst: e.subscriberCountRealEst, subscriberCountRealAPI: e.apiSubCount, cname: e.cname, cimage: e.cimage});
  }
  temp.sort(
    (a, b) =>
      Math.round(b.subscriberCountRealEst) -
      Math.round(a.subscriberCountRealEst)
  );
  //temp.sort(function (a, b) { return 0.5 — Math.random() })
  return res.json(temp);
});
app.get("/promotions", verifyAuth, function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  return res.json(PromoData);
});
function Form(val, g) {
  g = g;
  var fd = ((((g)^(val))^g) / (((val)^(g))^g) + val) - g / val ^ g;
  return fd;
}
/*

x-youtube-client-name: 62
x-youtube-client-version: 1.20201201.04.00
x-youtube-delegation-context: EhhVQ0NkdDRwVEJneEZUNTdjTWxpWEFqeWcqAggI
x-youtube-page-cl: 345113415
x-youtube-page-label: youtube.studio.web_20201201_04_RC00
x-youtube-time-zone: America/Los_Angeles
x-youtube-utc-offset: -480

*/

// app.get("/yt_channels/:cid/:none", function(req, res) {
//   res.setHeader("Access-Control-Allow-Origin", "*");
//   if (req.params.cid == undefined) {
//     console.log("lol.");
//     return;
//   }
//     if(!Data[req.params.cid]) {
//             Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
//               //savedata(Data);
//             }
//   if (Data[req.params.cid]) {
//   var padd = pad(
//       Data[req.params.cid].apiSubCount.toString().substring(3).length
//     );
//   var subs = clamp(Data[req.params.cid].subscriberCountTemp, -padd, padd);
//   var toLimit = Math.round(Data[req.params.cid].apiSubCount + subs);
//   return res.json({
//         items: [
//           {
//             snippet: {
//               id: req.params.cid,
//               channel: {
//                 title: Data[req.params.cid].cname
//               },
//               pictures: {
//                 avatar: Data[req.params.cid].cimage
//               }
//             },
//             statistics: {
//               subscriberCount: toLimit,
//               numbers: {
//                 estimate: toLimit
//               }
//             }
//           }
//         ]
//       });
//   }
// });


app.get("/api/yt/channels/:cid", (request1, response) => {
  var req = request1;
  var res = response;
  response.setHeader("Access-Control-Allow-Origin", "*");
  // express helps us take JS objects and send them as JSON
  //response.json(dreams);
  //var dataType = request.query.dataType||'';
  var data = request1.params.data || "";
  var parts = request1.query.parts || "";
  var key = request1.query.key || "";
  var value = request1.query.value || "";
  var url = "https://studio.youtube.com/youtubei/v1/creator/get_creator_channels?alt=json&key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
  console.log(url);
  request(
    {
      method: "POST",
      url: url,
      json: true,
     headers: {
          Cookie: ytApiCookie,
	  'user-agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/101.0.4951.67 Safari/537.36',
          'x-goog-pageid':'undefined',
          'x-goog-request-time': (Date.now()).toString(), 
          'x-origin':'https://youtubei.googleapis.com',
          'x-goog-visitor-id':'Cgtfd3hkb2VfT0pXQSi9iKKUBg==',
          'x-goog-authuser':'1',
	  'x-youtube-client-name':'62', 
	  'x-youtube-client-version': googleVersion,
	  'x-youtube-page-cl': '449551798',
	  'x-youtube-page-label': googlePageLabel,
          'x-youtube-time-zone': 'America/New_York',
	  'x-youtube-utc-offset': '-240',
	  'x-client-data': 'CIm2yQEIprbJAQjEtskBCKmdygEIydLKAQixlcsBCJShywEI2+/LAQif+csBCOaEzAEI3qnMAQj9qswBCMKszAEIsq7MAQikr8wBCLOwzAEYq6nKAQ==',
          Referer:
            "https://youtubei.googleapis.com"
	   },
	 body: JSON.stringify({"channelIds":[req.params.cid],"context":{"client":{"clientName":62,"clientVersion":"1.20220727.0.0","hl":"en","gl":"US","experimentIds":[]},"request":{"returnLogEntry":true,"internalExperimentFlags":[]},"user":{"onBehalfOfUser":"117740531351941966997"}},"mask":{"channelId":true,"contentOwnerAssociation":{"all":false},"features":{"all":false},"metric":{"all":true},"monetizationDetails":{"all":false},"monetizationStatus":true,"permissions":{"all":false},"settings":{"coreSettings":{"featureCountry":false}}}}),
	 form: JSON.stringify({"channelIds":[req.params.cid],"context":{"client":{"clientName":62,"clientVersion":"1.20220727.0.0","hl":"en","gl":"US","experimentIds":[]},"request":{"returnLogEntry":true,"internalExperimentFlags":[]},"user":{"onBehalfOfUser":"117740531351941966997"}},"mask":{"channelId":true,"contentOwnerAssociation":{"all":false},"features":{"all":false},"metric":{"all":true},"monetizationDetails":{"all":false},"monetizationStatus":true,"permissions":{"all":false},"settings":{"coreSettings":{"featureCountry":false}}}}),
	 forms: JSON.stringify({"channelIds":[req.params.cid],"context":{"client":{"clientName":62,"clientVersion":"1.20220727.0.0","hl":"en","gl":"US","experimentIds":[]},"request":{"returnLogEntry":true,"internalExperimentFlags":[]},"user":{"onBehalfOfUser":"117740531351941966997"}},"mask":{"channelId":true,"contentOwnerAssociation":{"all":false},"features":{"all":false},"metric":{"all":true},"monetizationDetails":{"all":false},"monetizationStatus":true,"permissions":{"all":false},"settings":{"coreSettings":{"featureCountry":false}}}})
    },
    function(err, res, text) {
      // err is checked first -- a network failure leaves text undefined,
      // and the old typeof check returned before ever replying.
      if (err) {
        console.log(err);
        // err is an Error object, which serializes to {} -- send its text.
        return response.json({ errorSon: "yes daddy", msg: err.message || String(err) });
      }
      if (typeof text !== "object" || text === null) {
        return response.status(502).json({ error: true, msg: "YouTube sent back something that isn't JSON." });
      }
      return response.json(text);
    }
  );
});

/*app.get("/yt_channels/:cid", function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.params.cid == undefined) {
    console.log("lol.");
    return;
  }
  if(!getUrlParameter(req.params.cid, "apiKey") && !getUrlParameter(req.params.cid, "secretKey")) {
    return res.json({success: false, msg: "Please enter in: apiKey and secretKey!"});
  }
  var gKey = Keys.findIndex(k=>k.apiKey==getUrlParameter(req.params.cid, "apiKey"));
  var sKey = Keys.findIndex(k=>k.secretKey==getUrlParameter(req.params.cid, "secretKey"));
  if(gKey == -1  || sKey == -1 && Keys[gKey].disabled == true) {
    return res.json({success: false, msg: "Either one of these are invalid: apiKey and secretKey!"});
  }
    if(!Data[req.params.cid]) {
            Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
              //savedata(Data);
            }
  if (Data[req.params.cid]) {
  var padd = pad(
      Data[req.params.cid].apiSubCount.toString().substring(3).length
    );
  var subs = clamp(Data[req.params.cid].subscriberCountTemp, -padd, padd);
  var toLimit = Math.round(Data[req.params.cid].apiSubCount + subs);
  return res.json({
        items: [
          {
            snippet: {
              id: req.params.cid,
              channel: {
                title: Data[req.params.cid].cname
              },
              pictures: {
                avatar: Data[req.params.cid].cimage
              }
            },
            statistics: {
              subscriberCount: toLimit,
              numbers: {
                estimate: toLimit
              }
            }
          }
        ]
      });
  }
});*/
function toAvgGain(c) {
  //var a = ( ourCount - fromCount )/((fromTime/1000)-(toTime/1000));
  return Math.floor((((c)/4)));
  //return a;
}
function linear(duration, range, current) {
  return ((duration * 2) / Math.pow(range, 2)) * current;
}
function calculateDuration(duration, range, current) {
  return (Math.round(easing(duration, range, current)));
}
var calculate1 = function(dataObjArray,days=60){
	var sum = 0;
	var result = false;
	dataObjArray = dataObjArray.slice((dataObjArray.length - days))
	try{
		for(var i=days-1;i>-1;i--){
			sum += dataObjArray[i];
		}

		result = (parseFloat(sum) / days);
		//console.log('SMA Result : ' + result);
	} catch(err) {
		result = false;
		console.log("SMA Error : " + err);
	}

	return Math.round(result);
};
const arrAvg = arr => arr.reduce((a,b) => a + b, 0)
function calculate(array,days=-1) {
    if(array == undefined) {
      return 0;
    }
    //array = array.slice((array.length - days))
    var sum = 0;
    array.forEach(num => {
        sum += num;
    });
    //var sub = parseInt(sum.toString().substring(3));
    //return ((Math.round(sum)/60)/100)+(Math.round(sum)/100);
    //return (Math.round(sum)/100);
    return ((Math.round(sum)/days));
}
function calculate11(array,array2) {
    if(array == undefined) {
      return 0;
    }
    array = array.slice((array.length - 60))
    var sum = 0;
    /*array.forEach(num => {
        sum += (num * value);
    });*/
    //var sub = parseInt(sum.toString().substring(3));
    //return ((Math.round(sum)/60)/100)+(Math.round(sum)/100);
    //return (Math.round(sum)/100);
    return (((((Math.round(sum)/100)/60)/60)/28)/100);
}
function calculatedr(array) {
    if(array == undefined) {
      return 0;
    }
    //array = array.slice((array.length - 100))
    var sum = 0;
    array.forEach(num => {
        sum += num;
    });
    return parseInt(Math.round(sum));
}
function calculater(array) {
    if(array == undefined) {
      return 0;
    }
    //array = array.slice((array.length - days))
    var sum = 0;
    array.forEach(num => {
        sum += num;
    });
    //var sub = parseInt(sum.toString().substring(3));
    //return ((Math.round(sum)/60)/100)+(Math.round(sum)/100);
    //return (Math.round(sum)/100);
    return (Math.round(sum));	
}
function calculatev2(array) {
    if(array == undefined) {
      return 0;
    }
    array = array.slice((array.length - 60))
    var sum = 0;
    array.forEach(num => {
        sum += num;
    });
    //var sub = parseInt(sum.toString().substring(3));
    //return ((Math.round(sum)/60)/100)+(Math.round(sum)/100);
    //return (Math.round(sum)/100);
    return ((Math.round(sum)/60)/100);
}
/*
function calculate(array) {
    if(array == undefined) {
      return 0;
    }

    var sum = 0;
    array.forEach(num => {
        sum += num;
    });
    var sub = parseInt(sum.toString().substring(3));
    //return ((Math.round(sum)/60)/100)+(Math.round(sum)/100);
    //return (Math.round(sum)/100);
    return ((Math.round(sum))/365/30/14);
}
*/
function calculated1(array) {
    if(array == undefined) {
      return 0;
    }

    var sum = 0;
    array.forEach(num => {
        sum += num++;
    });
    var sub = parseInt(sum.toString().substring(3));
    //return ((Math.round(sum)/60)/100)+(Math.round(sum)/100);
  return ((Math.round(sum)/60)/7);
}
function calculated(array) {
  return (calculated1(array)/365)/7;
}
/*
function calculate(array) {
    var sum = 0;
    array.forEach(num => {
        sum += num / 100;
    });
    var sub = parseInt(sum.toString().substring(1));
    return (Math.round(sum)-sub) / 1000;
}
*/

function wait(ms) {
  //if(ms<-1) return;
  for(var i = 0; i<ms;i++) {}
}
function checkPromoExpiration() {
  //PromoData = require("./data_promotions.json");
  for(var i = PromoData.length - 1; i >= 0; i--) {
      if(PromoData[i].expires <= Date.now()) {
          PromoData.splice(i, 1);
      }
  }
  for (var [a, e] of Object.entries(FCData)) {
      if(e && !e.expires) {
          e = undefined;
      }
      if(e && e.expires <= Date.now()) {
          //PromoData.splice(i, 1);
          e = undefined;
      }
  }
  for(var i = Keys.length - 1; i >= 0; i--) {
      if(Keys[i].expiresAt != undefined && Keys[i].expiresAt <= Date.now()) {
          Keys[i].disabled = true;
      }
  }
  //savepromodata(PromoData);
}
function getPercentageChange(oldNumber, newNumber){
    var decreaseValue = oldNumber - newNumber;

    return (decreaseValue / oldNumber) * 100;
}
/*
var subsTheyDeserve = 0;
var speed = 7000;
var range = subsTheyDeserve - start;

// Fucking magic math shit starts here
var stepTime = Math.abs(Math.floor(speed / range));
stepTime = Math.max(stepTime, 50);
var startTime = new Date().getTime();
var endTime = startTime + speed;
var timer;
*/
function maxSumArr(arr, num) {
    let maxSum = 0;
    let tempSum = 0;
    if(arr.length < num) return null;
    for(let i = 0; i < num; i++) {
       tempSum += arr[i];
    }
    tempSum = maxSum;
    for(let i = num; i < arr.length; i++) {
       tempSum = tempSum - arr[i - num] + arr[i];
       maxSum = Math.max(tempSum, maxSum);
       }      
       return maxSum;
}
function calcStd(from, to) {
	return Math.abs(to-from);
}
function calcZScore(m, v, s) {
	return ((v-m)/s);
}

// Every channel's growth (estSubGain, what grinding adds to) shrinks a little on each 1-second tick.
// It used to divide by 1.000067 every second, which halves the growth about every 2.9 hours, so a
// grind faded away way too fast. It is now set by a half-life: the growth halves every
// GROWTH_HALFLIFE_HOURS (default 24). Set the env var GROWTH_HALFLIFE_HOURS=0 to stop the decay completely.
var GROWTH_HALFLIFE_HOURS = process.env.GROWTH_HALFLIFE_HOURS === undefined || process.env.GROWTH_HALFLIFE_HOURS === '' ? 24 : Number(process.env.GROWTH_HALFLIFE_HOURS);
if (!Number.isFinite(GROWTH_HALFLIFE_HOURS) || GROWTH_HALFLIFE_HOURS < 0) GROWTH_HALFLIFE_HOURS = 24;
var GROWTH_DECAY_PER_TICK = GROWTH_HALFLIFE_HOURS > 0 ? Math.pow(2, 1 / (GROWTH_HALFLIFE_HOURS * 3600)) : 1;   // 1 = no decay

// Idle channels decay faster. A channel counts as "grinding" while its growth keeps going up (any command, boost, collab
// drip...). Once nothing has added to it for GROWTH_IDLE_AFTER_MINUTES (default 10), its growth halves every
// GROWTH_IDLE_HALFLIFE_MINUTES (default 360 = 6 hours) instead of the normal GROWTH_HALFLIFE_HOURS, and it goes back to the
// slow decay the moment somebody grinds it again. Set GROWTH_IDLE_HALFLIFE_MINUTES=0 to turn the faster idle decay off.
function envNumber(name, def) { var v = process.env[name]; if (v === undefined || v === '') return def; v = Number(v); return Number.isFinite(v) && v >= 0 ? v : def; }
var GROWTH_IDLE_AFTER_MS = envNumber('GROWTH_IDLE_AFTER_MINUTES', 10) * 60 * 1000;
// 2026-11-27: default is now 0 = no faster idle decay, every channel decays at the grinding rate. hypeReward() adds 1-4
// growth to almost every channel every few seconds, so almost every channel always counted as "grinding" and never got
// the idle rate; only a couple of channels (titouc, ILikeDucks) whose like scores break that algorithm actually did,
// so they lost growth much faster than everyone else. Set GROWTH_IDLE_HALFLIFE_MINUTES=360 to bring the idle decay back.
var GROWTH_IDLE_HALFLIFE_MINUTES = envNumber('GROWTH_IDLE_HALFLIFE_MINUTES', 0);
var GROWTH_IDLE_DECAY_PER_TICK = GROWTH_IDLE_HALFLIFE_MINUTES > 0 ? Math.pow(2, 1 / (GROWTH_IDLE_HALFLIFE_MINUTES * 60)) : 1;
// Decay table: how much growth a channel loses per 5 minutes, for a channel that is grinding and for one that is idle
// (idle = nothing added for GROWTH_IDLE_AFTER_MINUTES). Values in between are blended in a straight line, so there are no
// cliffs; below 100M the loss shrinks in proportion, above 1B it keeps rising at the last slope.
//   growth   grinding   idle
//   100M     -0.5M      -3.5M
//   250M     -1M        -8M
//   400M     -2M        -15M
//   780M     -4M        -25M
//   800M     -5M        -30M
//   900M     -9M        -38M
//   1B       -16M       -55M
//   1.2B     -35M       -90M
//   1.5B     -80M       -160M
// GROWTH_LOSS_SCALE multiplies the whole table (1 = as listed, 0.5 = half as harsh, 2 = twice as harsh).
var GROWTH_LOSS_TABLE = [   // [growth, loss per 5 min while grinding, loss per 5 min while idle]
    [100e6, 0.5e6, 3.5e6], [250e6, 1e6, 8e6], [400e6, 2e6, 15e6], [780e6, 4e6, 25e6], [800e6, 5e6, 30e6],
    [900e6, 9e6, 38e6], [1000e6, 16e6, 55e6], [1200e6, 35e6, 90e6], [1500e6, 80e6, 160e6]
];
var GROWTH_LOSS_SCALE = envNumber('GROWTH_LOSS_SCALE', 1);
function growthLossPer5Min(g, idle) {
    var t = GROWTH_LOSS_TABLE, k = idle ? 2 : 1, n = t.length;
    if (g <= t[0][0]) return t[0][k] * g / t[0][0];
    for (var i = 1; i < n; i++) {
        if (g <= t[i][0]) return t[i - 1][k] + (t[i][k] - t[i - 1][k]) * (g - t[i - 1][0]) / (t[i][0] - t[i - 1][0]);
    }
    var slope = (t[n - 1][k] - t[n - 2][k]) / (t[n - 1][0] - t[n - 2][0]);
    return t[n - 1][k] + slope * (g - t[n - 1][0]);
}
// turns a loss per 5 minutes into the divisor for one 1-second tick
function lossToTickFactor(g, lossPer5Min) {
    var perTick = lossPer5Min * GROWTH_LOSS_SCALE / 300;
    if (!(g > 0) || !(perTick > 0)) return 1;
    return perTick >= g ? 1.5 : g / (g - perTick);
}
// ---- Growth audit near 1B ---------------------------------------------------------------------------------------
// Works on whatever raised the growth since the last tick (any command, chat or website, boosts, collabs, effects...),
// so no command or workaround gets around it. Admin "Set growth", merges and reverts are not touched (they reset
// _lastGainSeen). GROWTH_AUDIT=0 turns all of this off.
//  a) Diminishing returns: above GROWTH_AUDIT_FROM (600M) only part of each gain counts:
//       600M 100%   700M 84%   800M 68%   900M 51%   1B 35%   1.25B 25%   1.5B+ 15%
//  b) Burst audit: from 700M, if a channel gained more than the limit in the last 10 minutes (40M at 700M, falling to
//     15M at 1B and above), most of those 10 minutes' gains are taken back (60% at 700M, rising to 90% at 1B),
//     then that channel can't be burst-audited again for 5 minutes. Every burst audit goes into the Logs tab.
var GROWTH_AUDIT_ON = envNumber('GROWTH_AUDIT', 1) > 0;
var GROWTH_AUDIT_FROM = envNumber('GROWTH_AUDIT_FROM', 600e6);
var GROWTH_BURST_FROM = 700e6, GROWTH_BURST_WINDOW_MS = 10 * 60 * 1000, GROWTH_BURST_COOLDOWN_MS = 5 * 60 * 1000;
var growthAuditState = {};   // cid -> { b: [[minute, gained]...], last: time of the last burst audit } (memory only)
function growthKeepShare(g) {
    if (g <= GROWTH_AUDIT_FROM) return 1;
    if (g <= 1e9) return 1 - 0.65 * (g - GROWTH_AUDIT_FROM) / Math.max(1, 1e9 - GROWTH_AUDIT_FROM);
    if (g <= 1.5e9) return 0.35 - 0.2 * (g - 1e9) / 0.5e9;
    return 0.15;
}
function growthBurstLimit(g) { return g >= 1e9 ? 15e6 : 40e6 - 25e6 * (g - GROWTH_BURST_FROM) / (1e9 - GROWTH_BURST_FROM); }
function growthBurstShare(g) { return g >= 1e9 ? 0.9 : 0.6 + 0.3 * (g - GROWTH_BURST_FROM) / (1e9 - GROWTH_BURST_FROM); }
function growthAuditTick(u, now) {
    if (!GROWTH_AUDIT_ON || !u || !u.cid) return;
    var prev = u._lastGainSeen, g = Number(u.estSubGain) || 0;
    if (prev == null || !(g > prev)) return;               // nothing was added since the last tick
    var kept = (g - prev) * growthKeepShare(prev);
    u.estSubGain = prev + kept;
    if (prev + kept < GROWTH_AUDIT_FROM * 0.9 && !growthAuditState[u.cid]) return;   // far from the top: nothing to track
    var st = growthAuditState[u.cid] || (growthAuditState[u.cid] = { b: [], last: 0 });
    var minute = Math.floor(now / 60000), b = st.b;
    if (b.length && b[b.length - 1][0] === minute) b[b.length - 1][1] += kept; else b.push([minute, kept]);
    while (b.length && (minute - b[0][0]) * 60000 >= GROWTH_BURST_WINDOW_MS) b.shift();
    var g2 = u.estSubGain;
    if (g2 < GROWTH_BURST_FROM || now - st.last < GROWTH_BURST_COOLDOWN_MS) return;
    var sum = 0; for (var i = 0; i < b.length; i++) sum += b[i][1];
    if (sum <= growthBurstLimit(g2)) return;
    var take = Math.round(sum * growthBurstShare(g2));
    u.estSubGain = Math.max(0, g2 - take);
    st.b = []; st.last = now;
    console.log('[growth-audit] ' + (u.cname || u.cid) + ': gained ' + Math.round(sum).toLocaleString('en-US') + ' in 10 min at ' +
        Math.round(g2).toLocaleString('en-US') + ' growth, took back ' + take.toLocaleString('en-US'));
    try {
        if (typeof commandLogs !== 'undefined' && commandLogs) commandLogs.admin({ admin: 'system', action: 'growth-audit', status: 200,
            fields: { cid: u.cid, gained10min: Math.round(sum), removed: take, growthBefore: Math.round(g2), growthAfter: Math.round(u.estSubGain) } });
    } catch (e) {}
}
function growthDecayFor(u, now) {
    growthAuditTick(u, now);
    var g = Number(u.estSubGain) || 0;
    if (u.lastGrindAt == null) u.lastGrindAt = now;                      // first time we see this channel: start the idle clock now
    if (u._lastGainSeen != null && g > u._lastGainSeen) u.lastGrindAt = now;   // growth went up since the last tick = grinding
    var idle = now - u.lastGrindAt >= GROWTH_IDLE_AFTER_MS && GROWTH_IDLE_DECAY_PER_TICK > GROWTH_DECAY_PER_TICK;
    return lossToTickFactor(g, growthLossPer5Min(g, idle));
}

function startCalcAvgSubs(u, val, isYT = false) {
    //console.log(u);
    u.estSubGainMin = u.estSubGain / 2;
    u.gainSpeedMin = Math.round(u.estSubGainMin + (Math.round(CounterFormula(Date.now() / 1000, 2, (((u.estSubGainMin / 8640))), 100) / 86400)) / 60);
    u.gainSpeedMax = Math.round(u.estSubGain + (Math.round(CounterFormula(Date.now() / 1000, 2, (((u.estSubGain / 8640))), 100) / 86400)) / 60);
    //u.speed = Math.round(u.gainSpeed);
    //[(is score higher?), (is gain higher?), (  //[(is score higher?), (is gain higher?), (is subscribercounttemp low?)]
    var factor_score = 1, factor_gain = 0, factor_subtemplow = 1;
    //clearInterval(funcTimers[u.cid]);
    if (!u.invalids) {
        u.invalids = [];
    }
    if (!u.auditCount) {
        u.auditCount = 0;
    }
    if (!u.slowDownTimer) {
        u.slowDownTimer = 0;
    }
    if (!u.isAudited) {
        u.isAudited = false;
    }
    if (!u.auditCountLast) {
        u.auditCountLast = 0;
    }
    if (!u.ml1) {
        u.ml1 = [];
    }
    if (!u.retBack) {
        u.retBack = [];
    }
    // {
    //   "Score": 80,
    //   "countGain": 25,
    //   "ourGain": 15,
    //   "defined":"spam"
    // }
    if (!u.rf) {
        u.rf = [];
    }
    if (u.subscriberCountTemp <= 10) {
        factor_subtemplow = 0;
    }
    if (u.apiSubCount == undefined) {
        return;
    }

    var gain = (u.estBoostGainMax);
    var end = Math.round(pad(u.apiSubCount.toString().substring(3).length) - (Math.round(pad(u.apiSubCount.toString().substring(3).length) / 100))) + 1;
    var start = Math.round(u.subscriberCountTemp);
    var range = end - start;
    u.slowDownThresh = end;
    if (u.subscriberCountRealEst != null || u.subscriberCountRealEst != undefined) {
        var range1 = parseInt(Math.round(u.apiSubCount + (end - 2)) - (Math.round(u.apiSubCount + pad(u.subscriberCountRealEst.toString().substring(3).length))));
    }
    u.channelGoal = range;
    var ranger = ((range + end) / start);
    //if() {
    var actualTimestamp = Math.round(Date.now());
    var elapsedTimeMin = Math.round(actualTimestamp / (Math.abs(u.gainSpeedMin)));
    var elapsedTimeMax = Math.round(actualTimestamp / (Math.abs(u.estSubGain)));
    var expiredTimestampMax = Math.round(Date.now() + ((elapsedTimeMax / 86400)));
    var expiredTimestampMin = Math.round(Date.now() + ((elapsedTimeMin / 86400)));

    //}
    //u._duration -= slowDown;
    var d = u.lastTime;
    if (u.expiresNowMax == undefined || u.expiresNowMax == false) {
        if (range == undefined) return;
        u._duration = easing(1000, (range - 1), start);
        u.durationMax = parseInt(expiredTimestampMax);
        //u.durationMin = parseInt(expiredTimestampMin+u._duration); // +u._duration
        u.expiresNowMax = true;
    }
    if (u.expiresNowMin == undefined || u.expiresNowMin == false) {
        if (range == undefined) return;
        u._duration = easing(1000, (range - 1), start);
        //u.durationMax = parseInt(expiredTimestampMax+u._duration); 
        u.durationMin = parseInt(expiredTimestampMin); // +u._duration
        u.expiresNowMin = true;
    }
    if (u.durationMax == null || u._duration == undefined || elapsedTimeMax == null || expiredTimestampMax == null) {
        u.expiresNow = false;
    }
    /*if(Math.round(u.apiSubCount+u.subscriberCountTemp) >= Math.round(u.apiSubCount+u.slowDownThresh)) {
      u.subscriberCountTemp = u.slowDownThresh-1;
      u.expiresNow = false;
    }*/
    // if(u.duration <= 0 || u.duration >= Infinity || u.duration == NaN) {
    //       return;
    // }
    u.minChance = random(2, 100);
    u.maxChance = random(1, 200);
    //(len(y_random_followers) - no_fakes_y) * 100 / len(y_random_followers)
    u.spamDecrease = parseInt((u.viewCount / (u.apiSubCount)));
    u.spamDecreaser = parseInt(((u.viewCount) / (u.apiSubCount + u.subscriberCountTemp)));
    u.spam = ((u.subscriberCountTemp - (u.spamDecrease)) * u.subscriberCountTemp / u.subscriberCountTemp);
    //u.auditCount = u.spam;
    //console.log(u.authenticity);
    if (u.spamDecrease || u.authenticity) {
        u.legitimacyRevert = parseInt(u.subscriberCountTemp / u.authenticity);
    } else {
        u.legitimacyRevert = 0;
    }
    //clearInterval(funcTimers[u.cid]);
    var subscriberCount = u.apiSubCount;
    var totalViewCount = ((((Date.now()) - (u.lastTime)) / 1000) * ((u.estSubGain / 86400)));
    var scoring = parseInt((totalViewCount) / subscriberCount);
    var amt = Math.round(totalViewCount);
    var total = 0;
    //console.log(total);
    //u.subscriberCount = u.subscriberCount + randomNumber(getMin(u.oldAPISubCount, u.apiSubCount, gain), getMax(u.oldAPISubCount, u.apiSubCount, gain) + (gain/86400));
    //funcTimers[u.cid] = setTimeout(function () {
    //var freezeIt = false;
    //console.log(range1);
    //wait(Math.abs(((u.lastTime)/u.estSubGain)));
    //wait(Math.abs(u._duration));
    //var gain = getEstSubGain(u.oldAPISubCount, u.apiSubCount);
    var Gain = u.estSubGain;
    //var slowGain = Math.round(((Gain)/86400)*4);
    //u.expires = Math.abs((u.estSubGain/(u.lastTime)));
    //if(isYT == false) {
    //}
    var Max = getMax(Math.abs(u.estSubGain));
    var Min = getMin(Math.abs(u.estSubGainMin));
    //u.estSubGainMin = 0;
    var realEst = u.subscriberCountTemp;
    //u.subscriberCountRealEst = parseInt(subscriberCount+realEst);
    var a = u.apiSubCount;
    //console.log("Min: ", u.cname, Min);
    //console.log("Max: ", u.cname, Max);
    //console.log(range);
    //console.log((elapsedTime/86400)*4);
    /*if(gain > 1) {
      u.subscriberCount = u.subscriberCount + randomNumber(getMin(u.oldAPISubCount, u.apiSubCount, gain) - u._duration, getMax(u.oldAPISubCount, u.apiSubCount, gain) - u._duration);
    //UpdateDaemon
    } else if(gain < -1) {
      u.subscriberCount = u.subscriberCount - randomNumber(getMin(u.oldAPISubCount, u.apiSubCount, gain) - u._duration, getMax(u.oldAPISubCount, u.apiSubCount, gain) - u._duration);
    }*/
    u.estSubGainMax2 = Gain / 8;
    u.estSubGainMin2 = Gain / 16;

    let estGain = 2 + ((((u.estSubGain) / 8640)));
    let estGainMin = (1 + ((u.gainSpeedMin) / 8640));
    let newGainLossAudit = random(random(estGainMin, (1 + estGain)), (2 + estGain));
    let newGainAudit = random(random(estGainMin, (1 + estGain)), (2 + estGain));
    //var yoyo = newGain;
    //u.Gaining += newGain;
    var oldTemp = u.subscriberCountTemp;
    //console.log(Math.round(u.duration - u.lastTime));
    //var subscriberCount = Math.round(a+newGain);
    //var easeSubCount = newGain;
    var From = u.subscriberCountTemp;
    //u.subscriberCountTemp = parseInt(CounterFormula(val, -(calculate(u.subGains,100)/86400), (calculate(u.subGains,100)/86400), (calculate(u.subGains,100))))||0;
    var growthDecay = isYT ? GROWTH_DECAY_PER_TICK : growthDecayFor(u, Date.now());   // real channels (Data) keep the normal decay
    if (Date.now() >= u.durationMax) {
        // isYT is the real-channel Data path; event boosts only apply to the
        // fake-counts board (FCData), which is what the chart shows.
        u.subscriberCountTemp += random(0, estGain) * (isYT ? 1 : effectBoostMultiplier(u.cid));
        u.estSubGain = u.estSubGain / growthDecay;
        u.expiresNowMax = false;
    }
    if (!isYT) u._lastGainSeen = u.estSubGain;
    if (u.newGainTemp > 1) {
        factor_gain = 1;
        factor_score = 0;
    }
    if (u.spam < 100) {
        factor_score = 0;
    }
    if (!u.minAudit) {
        u.minAudit = new Date().getMinutes();
        u.auditCount = 0;
    }
    if (u.ml1 == undefined) return;
    //u.ml1.push(u.subscriberCountTemp);
    var m = maxSumArr(u.ml1, u.ml1.length);
    var s = calcStd(u.ml1[u.ml1.length - 1], u.ml1[u.ml1.length]);
    //[(is score higher?), (is gain higher?), (is subscribercounttemp low?)]
    //u.maxChance = random(getPercentageChange(oldTemp, u.subscriberCountTemp),u.minChance);
    //temper.splice(50);
    //console.log(temper);
    //console.log(u.lastTime - u.duration);
    //var a = anomalies[u.cid].pushMeta(u.subscriberCountTemp);
    //var aInc = anomaliesInc[u.cid].pushMeta(u.subscriberCountTemp);
    //var a2 = anomalies2[u.cid].pushMeta(u.subscriberCountTemp);
    //console.log(check.spam);
    u.subscriberCountRealEst = Math.round(subscriberCount + u.subscriberCountTemp);
    if (anomalies[u.cid] == undefined || anomaliesInc[u.cid] == undefined || u.ml1 == undefined || anomalies2[u.cid] == undefined) return;
    var a = anomalies[u.cid].pushMeta(u.subscriberCountTemp);
    //var e = isAudit(u.cid, a.stddev);
    //console.log(e);
    //console.log(u.auditCount);
    var ie = anomaliesInc[u.cid].pushMeta(u.subscriberCountTemp);
    u.aScore = ie.stddev;
    //if(u.retBack == undefined) return;
    var ia = anomalies[u.cid].pushMeta(u.subscriberCountTemp);
    u.bScore = ia.stddev;
    //u.auditCount = Math.abs(random(ie.stddev/4,ia.stddev/2));
    /*var aInc = anomaliesInc[u.cid].pushMeta(u.subscriberCountTemp);
    if(e == "WAIT" && aInc.anomaly == true) {
    //u.subscriberCountTemp -= u.auditCount;
    console.log("lol.");
    u.isAudited = e;
    u.auditCount = random(u.auditCount,aInc.stddev);
    anomalies[u.cid] = new AnomalyDetection({confidenceInterval:4, trendingFactor: random(55, 100)});
        anomaliesInc[u.cid] = new AnomalyDetection({confidenceInterval:4, trendingFactor: 55});
    }*/
    //u.subscriberCount += newGain;
    //u.subscriberCountTemp = u.subscriberCount / u.estSubGain;
    //u.subscriberCount += (((Min^Max)^(val))/((((Min^Max)^gain) / ((Max^Min)^gain) * ((Min^Max)^gain))/gain));
    //console.log(slowDown);
    //savedata(Data);
    //savedata(Data);
    //u.lastScore = scorify
    //if(u.viewCount == undefined) console.log('booo...'); return;
    // learn

    //});
}


function startCalcAvgSubsTT(u, val, isYT = null) {
  u.gainSpeed = Math.round(RbxFormula(Date.now(), -(u.estSubGain/100), u.estSubGain, 100)/100);
  //[(is score higher?), (is gain higher?), (is subscribercounttemp low?)]
  var factor_score = 1, factor_gain = 0, factor_subtemplow = 1;
  //clearInterval(funcTimers[u.cid]);
  if(!u.invalids) {
     u.invalids=[];
  }
  if(!u.auditCount) {
	u.auditCount = 0;
  }
  if(!u.isAudited) {
	u.isAudited = false;
  }
  if(!u.auditCountLast) {
	u.auditCountLast = 0;
  }
  if(!u.slowDownTimer) {
	u.slowDownTimer = 0;
  }
  if(!u.ml1) {
  u.ml1 = [];
  }
  if(!u.retBack) {
  u.retBack = [];
  }
  // {
  //   "Score": 80,
  //   "countGain": 25,
  //   "ourGain": 15,
  //   "defined":"spam"
  // }
  if(!u.rf) {
    u.rf = [];
  }
  if(u.subscriberCountTemp <= 10) {
    factor_subtemplow = 0;
  }
  if(u.subscriberCountTemp == null || u.subscriberCountTemp == undefined || !u.subscriberCountTemp) {
     //console.log('1');
    u.subscriberCountTemp = 0;
  }
  if(u.subscriberCountTemp < -1 && u.estSubGain>=1) {
    //console.log('2');
    u.subscriberCountTemp = 0;
  }
  if(u.subscriberCountTemp <= 0 && u.estSubGain<0) {
   // console.log('2');
    u.subscriberCountTemp = parseInt((u.slowDownThresh-6));
  }
  if(u.apiSubCount == undefined) {
    return;
  }
  var gain = (u.estSubGain);
  var end = Math.round(pad(u.apiSubCount.toString().substring(4).length)-(Math.round(pad(u.apiSubCount.toString().substring(4).length)/100)))+1;
  if(u.apiSubCount < 100000000) {
	end = parseInt(pad(u.apiSubCount.toString().substring(2).length));
  }
  if(u.apiSubCount > 10000000 && u.apiSubCount < 99999999) {
	end = parseInt(pad(u.apiSubCount.toString().substring(3).length));
  }
  var start = Math.round(u.subscriberCountTemp);
  var range = end - start;
  u.slowDownThresh = end;
  if(u.subscriberCountRealEst != null || u.subscriberCountRealEst != undefined) {
  	var range1 = parseInt(Math.round(u.apiSubCount+(end-2)) - (Math.round(u.apiSubCount+pad(u.subscriberCountRealEst.toString().substring(3).length))));
  }
  u.channelGoal = range;
  var ranger = ((range + end) / start);
  //if() {
  var actualTimestamp = Math.round(Date.now());
  var elapsedTime = Math.round(actualTimestamp/(Math.abs(u.estSubGain)));
  var expiredTimestamp = Math.round(Date.now()+((elapsedTime/86400)));
  //}
  //u._duration -= slowDown;
  var d = u.lastTime;
  if(u.expiresNow == undefined || u.expiresNow == false) {
        if(range == undefined) return;
        u._duration = easing(1000, range, start);
        u.duration = parseInt(Math.abs(expiredTimestamp+u._duration )); // +u._duration
        u.expiresNow = true;
  }
  if(u.duration == null || u._duration == undefined || elapsedTime == null || expiredTimestamp == null) {
    u.expiresNow = false;
  }
  /*
  if(Math.round(u.apiSubCount+u.subscriberCountTemp) >= Math.round(u.apiSubCount+u.slowDownThresh)) {
	u.subscriberCountTemp = u.slowDownThresh-5;
	u.expiresNow = false;
  }*/
  // if(u.duration <= 0 || u.duration >= Infinity || u.duration == NaN) {
  //       return;
  // }
  u.minChance = random(2,100);
  u.maxChance = random(1,200);
  //(len(y_random_followers) - no_fakes_y) * 100 / len(y_random_followers)
  u.spamDecrease = parseInt((u.viewCount/(u.apiSubCount)));
  u.spamDecreaser = parseInt(((u.viewCount)/(u.apiSubCount+u.subscriberCountTemp)));
  u.spam = ((u.subscriberCountTemp - (u.spamDecrease)) * u.subscriberCountTemp / u.subscriberCountTemp);
  //u.auditCount = u.spam;
  //console.log(u.authenticity);
  if(u.spamDecrease || u.authenticity) {
    u.legitimacyRevert = parseInt(u.subscriberCountTemp/u.authenticity);
  } else {
    u.legitimacyRevert = 0;
  }
  //clearInterval(funcTimers[u.cid]);
var subscriberCount = u.apiSubCount;
var totalViewCount = ((((Date.now())-(u.lastTime))/1000)*((u.estSubGain/86400)));
var scoring = parseInt((totalViewCount)/subscriberCount);
var amt = Math.round(totalViewCount);
var total = 0;
//console.log(total);

  //u.subscriberCount = u.subscriberCount + randomNumber(getMin(u.oldAPISubCount, u.apiSubCount, gain), getMax(u.oldAPISubCount, u.apiSubCount, gain) + (gain/86400));
  //funcTimers2[u.cid] = setTimeout(function () {
    //console.log(range1);
    //wait(Math.abs(((u.lastTime)/u.estSubGain)));
    //wait(Math.abs(u._duration));
    //var gain = getEstSubGain(u.oldAPISubCount, u.apiSubCount);
    var Gain = u.estSubGain;
    //var slowGain = Math.round(((Gain)/86400)*4);
    //u.expires = Math.abs((u.estSubGain/(u.lastTime)));
    //if(isYT == false) {
    u.estSubGainMin = Gain/16;
    //}
    var Max = getMax(Math.abs(u.estSubGain));
    var Min = getMin(Math.abs(u.estSubGainMin));
    //u.estSubGainMin = 0;
    var realEst = u.subscriberCountTemp;
    //u.subscriberCountRealEst = parseInt(subscriberCount+realEst);
    var a = u.apiSubCount;
    //console.log("Min: ", u.cname, Min);
    //console.log("Max: ", u.cname, Max);
    //console.log(range);
    //console.log((elapsedTime/86400)*4);
    /*if(gain > 1) {
      u.subscriberCount = u.subscriberCount + randomNumber(getMin(u.oldAPISubCount, u.apiSubCount, gain) - u._duration, getMax(u.oldAPISubCount, u.apiSubCount, gain) - u._duration);
    //UpdateDaemon
    } else if(gain < -1) {
      u.subscriberCount = u.subscriberCount - randomNumber(getMin(u.oldAPISubCount, u.apiSubCount, gain) - u._duration, getMax(u.oldAPISubCount, u.apiSubCount, gain) - u._duration);
    }*/
    let estGain = 1+((((u.estSubGain)/8640)*4));
    let estGainMin = -(((u.estSubGainMin)/8640)*2);
    let newGain = random(random(estGainMin, estGain), random(estGainMin, estGain));
    let newGainLossAudit = random(estGainMin, (1+estGain));
    let newGainAudit = random(estGainMin, (1+estGain));
    var yoyo = newGain;
    //u.Gaining += newGain;
    var oldTemp = u.subscriberCountTemp;
    //console.log(Math.round(u.duration - u.lastTime));
    //var subscriberCount = Math.round(a+newGain);
    //var easeSubCount = newGain;
    var From = u.subscriberCountTemp;
	///u.subscriberCountTemp = parseInt(CounterFormula(val, -(calculate(u.subGains,100)/86400), (calculate(u.subGains,100)/86400), (calculate(u.subGains,100)/100)))||0;
        //if(1) { // Date.now() >= 
u.duration
	if(Date.now() >= u.duration) { // Date.now() >= u.duration	
	if((1/((u.slowDownThresh)/u.subscriberCountTemp)) >= 1 && u.estSubGain > 0 && isYT) {
		u.estSubGain = u.estSubGain/1.25;
		//u.expiresNow = true;
	}

	//}

       	//if(Date.now()>=(Date.now()+u.slowDownTimer)) {
	u.subscriberCountTemp += newGain
       //}
       if(u.subscriberCountAudited == undefined && u.subscriberCountOfficialEst == undefined) {
	u.subscriberCountAudited = u.subscriberCountTemp;
	u.subscriberCountAudited += newGainLossAudit;
	u.subscriberCountOfficialEst = u.subscriberCountTemp;
	u.subscriberCountOfficialEst += newGainAudit;
       }
       u.subscriberCountAudited += newGainLossAudit;
       u.subscriberCountOfficialEst += newGainAudit;
       u.expiresNow = false;
    //u.ml1.push({gained: newGain, timeToGain: Date.now(), subCountNow: u.subscriberCountTemp});
    u.newGainTemp = Math.abs(u.subscriberCountTemp-oldTemp);
//    u.invalids.push(u.newGainTemp);
    //u.spamScore = u.score/u.subscriberCountTemp;
        u.newGainTemp = getPercentageChange(u.oldTemp, u.subscriberCountTemp);
        //u.series.push([Date.now(), u.newGainTemp]);
    }
    //u.ml1.push({gained: newGain, timeToGain: Date.now(), subCountNow: u.subscriberCountTemp});
    u.newGainTemp = Math.abs(u.subscriberCountTemp-oldTemp);
//    u.invalids.push(u.newGainTemp);
    //u.spamScore = u.score/u.subscriberCountTemp;
      //if(u.series !== undefined) {
        u.newGainTemp = getPercentageChange(u.oldTemp, u.subscriberCountTemp);
        //u.series.push([Date.now(), u.newGainTemp]);
      //}
    if(u.newGainTemp > 1) {
      factor_gain = 1;
      factor_score = 0;
    }
    if(u.spam < 100) {
      factor_score = 0;
    }
    //[(is score higher?), (is gain higher?), (is subscribercounttemp low?)]
    //u.maxChance = random(getPercentageChange(oldTemp, u.subscriberCountTemp),u.minChance);
    //temper.splice(50);
    //console.log(temper);
    //console.log(u.lastTime - u.duration);
    //var a = anomalies[u.cid].pushMeta(u.subscriberCountTemp);
    //var aInc = anomaliesInc[u.cid].pushMeta(u.subscriberCountTemp);
    //var a2 = anomalies2[u.cid].pushMeta(u.subscriberCountTemp);
    //console.log(check.spam);
    u.subscriberCountRealEst = Math.round(subscriberCount+u.subscriberCountTemp);
    if(anomalies[u.cid] == undefined || anomaliesInc[u.cid] == undefined || u.ml1 == undefined || anomalies2[u.cid] == undefined) return;
    var a = anomalies[u.cid].pushMeta(u.subscriberCountTemp);
    //var e = isAudit(u.cid, a.stddev);
    //console.log(e);
    //console.log(u.auditCount);
    var ie = anomaliesInc[u.cid].pushMeta(u.subscriberCountTemp);
    u.aScore = ie.stddev;
    //if(u.retBack == undefined) return;
    var ia = anomalies[u.cid].pushMeta(u.subscriberCountTemp);
    u.bScore = ia.stddev;
    //u.auditCount = Math.abs(random(ie.stddev/4,ia.stddev/2));
    /*var aInc = anomaliesInc[u.cid].pushMeta(u.subscriberCountTemp);
    if(e == "WAIT" && aInc.anomaly == true) {
	//u.subscriberCountTemp -= u.auditCount;
	console.log("lol.");
	u.isAudited = e;
	u.auditCount = random(u.auditCount,aInc.stddev);
	anomalies[u.cid] = new AnomalyDetection({confidenceInterval:4, trendingFactor: random(55, 100)});
        anomaliesInc[u.cid] = new AnomalyDetection({confidenceInterval:4, trendingFactor: 55});
    }*/
    //u.subscriberCount += newGain;
    //u.subscriberCountTemp = u.subscriberCount / u.estSubGain;
    //u.subscriberCount += (((Min^Max)^(val))/((((Min^Max)^gain) / ((Max^Min)^gain) * ((Min^Max)^gain))/gain));
    //console.log(slowDown);
    //savedata(Data);
    //savedata(Data);
    //u.lastScore = scorify
    //if(u.viewCount == undefined) console.log('booo...'); return;
    // learn

  //});
}

var urlencodedParser = bodyParser.urlencoded({ extended: false })
var jsonParser = bodyParser.json()
app.post('/postPromo', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    console.log(u.body);
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);
    PromoData.push({"username":u.body.username,"expires":m.getTime(),"service":u.body.userservice,"endpoint":u.body.userendpoint,"avatar":u.body.useravatar});

    return res.json({msg:"OK."});

  } else {

    return res.send('wtf');

  }
})

app.get('/recommendation_yt', function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var temp1 = Data;
  var temp_r = [];
  for (const [key, e] of Object.entries(temp1)) {
        if(e.rank == null || e.apiSubCount <= 0 || e.cimage == null || e.cname == null || e.cbannerimg == null) continue;
	temp_r.push({cname: e.cname, ranking: e.rank, cimage: e.cimage, cbannerimg: e.cbannerimg, cid: e.cid});
  }
  temp_r.sort((a,b)=>{
	return b.ranking - a.ranking;
  });
  return res.json(temp_r);
})

app.post('/verification/youtube/verifyChannel', requireAdminSecret, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(!Data[u.query.cid]) {
	return res.json({error:true,verified:false});
  }
  if(Data[u.query.cid]) {
	Data[u.query.cid].verified = true;
	return res.json({error:false,verified:true});
  } else {
	return res.json({error:true,verified:false});
  }
})
app.post('/verification/youtube/unVerifyChannel', requireAdminSecret, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(!Data[u.query.cid]) {
	return res.json({error:true,verified:false});
  }
  if(Data[u.query.cid]) {
	Data[u.query.cid].verified = false;
	return res.json({error:false,verified:false});
  } else {
	return res.json({error:true,verified:false});
  }
})
/*
ytch.getChannelInfo(channelId, channelIdType).then((response) => {
   console.log(response)
}).catch((err) => {
   console.log(err)
})
*/
app.post('/registerNewKey', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(isAdminSecret(u.body.secretCode)){
    console.log(u.body);
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    /*
  {
    "fromSiteDomain": "t1ch.com",
    "apiKey": "1456907299",
    "secretKey": "6681084873",
    "disabled": false
  }
    */
    if(u.query.myDomainOnly && u.query.myDomainOnly == "yes") {
    	Keys.push({fromSiteDomain:u.body.myDomain,apiKey:"API-_key-"+makeid2(41),secretKey:makeid2(46),disabled:true,activationCode:makeid2(6),useOnlyForItsProperty:true,captchaCode:makeid2(5),expiresAt:m.getTime()});
    } else {
	Keys.push({fromSiteDomain:u.body.myDomain,apiKey:"API-_key-"+makeid2(41),secretKey:makeid2(46),disabled:true,activationCode:makeid2(6),useOnlyForItsProperty:false,captchaCode:makeid2(5),expiresAt:m.getTime()});
    }
    return res.json({msg:"OK.",activationCode:Keys[Keys.length-1].activationCode,captchaCode:Keys[Keys.length-1].captchaCode});

  /*} else {

    return res.send('wtf');

  }*/
})
app.post('/admin/raiseKeyQuotaLimit', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode) && u.query.howMuch != undefined){
    console.log(u.body);
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);
    
    /*
  {
    "fromSiteDomain": "t1ch.com",
    "apiKey": "1456907299",
    "secretKey": "6681084873",
    "disabled": false
  }
    */
    //Keys.push({fromSiteDomain:u.body.myDomain,apiKey:"API-_key-"+makeid2(41),secretKey:makeid2(46),disabled:true,activationCode:makeid2(6),captchaCode:makeid2(5),expiresAt:m.getTime()});
    var ind = Keys.findIndex(e1=>e1.apiKey==u.query.akey);
    if(ind == -1 || Keys[ind] == undefined) return res.send('wtf');
    var k = Keys[ind];
    k.expiresAt = m; // extend quota time :3
    k.definedQuotaLimit = parseInt(u.query.howMuch);
    return res.json({msg:"OK.",raised:k.definedQuotaLimit});

  } else {

    return res.send('wtf');

  }
})
/*

	if(!req.query._signature || req.query._signature == "") {
		return res.send("");
	}
	var _sigVerifyInd = _signatures.findIndex((s) => s._signature == req.query._signature);
	if(_sigVerifyInd == -1) {
		return res.send("");
	}
	if(_signatures[_sigVerifyInd].slen != req.query.slen && _signatures[_sigVerifyInd].device_platform != req.query.device_platform && _signatures[_sigVerifyInd].htoken != req.query.htoken && _signatures[_sigVerifyInd]._signature != req.query._signature) {
		return res.send("");
	}

*/

app.post('/v1/newDeviceSignature', function (req,res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const time = req.query.confirmation
    if (time != (parseInt(Date.now()/1657000)).toString() && req.query.offset != "1657000") {
         res.status(403).send("")
    } else {
	/*
	 _signatures.push({
		slen: "100",
		device_platform: "web",
		htoken: makeid(15),
		_signature: makeid(100)
	 });
        */ 
	res.json({_s: {
		slen: "100",
		device_platform: "web",
		htoken: makeid(15),
		_signature: makeid(100)
	 }})
    }
});
app.post('/activateNewKey', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(isAdminSecret(u.body.secretCode)){
    console.log(u.body);
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    /*
  {
    "fromSiteDomain": "t1ch.com",
    "apiKey": "1456907299",
    "secretKey": "6681084873",
    "disabled": false
  }
    */
    //Keys.push({fromSiteDomain:u.body.myDomain,apiKey:"API-_key-"+makeid2(41),secretKey:random(10,10).toString(),disabled:true,activationCode:random(4,4).toString(),ownerEmail:"",captchaCode:random(4,4)});
    //savekeysdata(Keys);
    var keyIndex = Keys.findIndex(key=>key.fromSiteDomain==u.body.fromSiteDomain)
    if(Keys[keyIndex] && Keys[keyIndex].activationCode == u.body.activationCode && Keys[keyIndex].captchaCode == u.body.captchaCode) {
        Keys[keyIndex].disabled = false;
    	return res.json({msg:"OK.",yourAPIKeyData:Keys[keyIndex]});
    } else {
	return res.send("???");
    }
  /*} else {

    return res.send('wtf');

  }*/
})
app.post('/channel/postAudit', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  // The admin password (see isAdminSecret), not the old code that was
  // written into admin.html for anyone to read.
  if (!isAdminSecret(u.body.secretCode)) return res.status(403).send('wtf');
  var channel = FCData[u.body.cid];
  // An unknown cid used to crash here reading the missing channel.
  if (!channel) return res.status(404).json({ msg: 'No channel with that ID on the board.' });
  if (u.body.confirmed == "set") {
    var howMuch = parseInt(u.body.howMuch);
    // NaN would save as null and break the channel's counts.
    if (isNaN(howMuch)) return res.status(400).json({ msg: 'howMuch must be a whole number.' });
    channel.subscriberCountTemp = howMuch;
  }
  return res.json({ msg: "OK.", result: channel.subscriberCountTemp });
})

app.get('/hype/:cid', function (u, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    for (const [key, e] of Object.entries(FCData)) {
        if (e.cname == u.params.cid) {
            FCData[e.cid].likes += 1;
            //FCData[u.params.cid].expiresNow = false;
            return res.send('has hyped up '+e.cname+'!');
        }
    }
    res.send('They are not in the system yet...');
})

app.get('/nohype/:cid', function (u, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    for (const [key, e] of Object.entries(FCData)) {
        if (e.cname == u.params.cid) {
            FCData[e.cid].dislikes += 1;
            //FCData[u.params.cid].expiresNow = false;
            return res.send('has not hyped up '+e.cname+'!');
        }
    }
    res.send('They are not in the system yet...');
})
app.get('/List', function (u, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    //var chan = reccTop10[random(0, reccTop10.length)];
    return res.json(FCData);
})
app.get('/recommendedList', function (u, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    //var chan = reccTop10[random(0, reccTop10.length)];
    return res.json({ recommended: reccTop10 });
})
app.get('/recommended', function (u, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    var chan = reccTop10[random(0, reccTop10.length)];
    if (!chan) {
        return res.send('None at the moment!');
    }
    return res.send('A recent recommended channel is: ' + chan.videoTitle + '! ( ' + chan.channelLink + ' )!');
})

app.post('/est/youtube/postSubGain', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    if(u.body.cid == "all") {
	UpdateDaemonTT3();
	return res.json({msg:"OK."});
    }
    if(Data[u.body.cid]) {
      if(u.body.setGain != "auto") {
        Data[u.body.cid].manualGain = true;
        Data[u.body.cid].estSubGain = parseInt(u.body.setGain);
      } else if(u.body.setGain == "auto") {
        Data[u.body.cid].manualGain = null;
      }
    }
    Data[u.body.cid].expiresNow = false;
    return res.json({msg:"OK.", result: Data[u.body.cid].estSubGain});

  } else {

    return res.send('wtf');

  }
})
// Data[req.params.cid].slogan
app.post('/est/youtube/postSlogan', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    Data[u.body.cid].slogan = u.body.slogan;
    return res.json({msg:"OK.", result: Data[u.body.cid].slogan});
  } else {

    return res.send('wtf');

  }
})

app.post('/est/youtube/postEmoji', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    Data[u.body.cid].customEmojiImg = u.body.customEmojiImg;
    return res.json({msg:"OK.", result: Data[u.body.cid].customEmojiImg});
  } else {

    return res.send('wtf');

  }
})


app.post('/est/youtube/postAudit', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    if(Data[u.body.cid]) {
      if(u.body.confirmed == "decrease") {
        Data[u.body.cid].subscriberCountTemp -= parseInt(u.body.howMuch);
      } else if(u.body.confirmed == "increase") {
        Data[u.body.cid].subscriberCountTemp += parseInt(u.body.howMuch);
      }
    }
    return res.json({msg:"OK.", result: Data[u.body.cid].subscriberCountTemp});

  } else {

    return res.send('wtf');

  }
})
//Data[req.params.cid] = {"cid":req.params.cid,"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
app.post('/est/youtube/postNewChannel', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    if(!Data[u.body.cid]) {
      Data[u.body.cid] = {"cid":u.body.cid,"_ViewCount":0,"isNew":false,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
    }
    return res.json({msg:"OK.", result: Data[u.body.cid]});

  } else {

    return res.send('wtf');

  }
})
// Adds a fresh placeholder entry for cid to the fake-counts board. Returns
// false (and changes nothing) if that channel is already on it. Shared by
// /postNewChannel/:cid and the mobile console's add-channel route.
function createFCChannel(cid) {
  if (FCData[cid]) return false;
  var getAndAddFromCurrMonth = new Date().getMonth()+1;
  var m = new Date();
  m.setMonth(getAndAddFromCurrMonth);

  FCData[cid] = {"cid":cid,"isRecent":true,cimage:'/avatar/' + cid,cname:'A New Channel!',"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration": -1,"estSubGain":0, "estSubGainMin": 0, "expires": m.getTime()};
  return true;
}

// Takes cid off the fake-counts board for good. Returns false (and changes
// nothing) if it isn't on it. Shared by /removeChannel/:cid and the mobile
// console's remove route. This used to only zero subscriberCountTemp and
// estSubGain, which left the entry in fakecounts_data.json and still listed
// on every board.
function removeFCChannel(cid) {
  if (!Object.prototype.hasOwnProperty.call(FCData, cid) || !FCData[cid]) return false;
  delete FCData[cid];

  // Drop the per-channel helper state so nothing stale lingers.
  delete anomalies[cid];
  delete anomalies2[cid];
  delete anomaliesInc[cid];
  delete algorithms[cid];

  // Lists are cached for ~1s; clear so the channel disappears right away.
  listCache.clear();

  // The removal is written to fakecounts_data.json by the regular
  // UpdateDaemon1 save, same as every other change to FCData.
  return true;
}

app.get('/postNewChannel/:cid', requireCommandKey, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
  if (createFCChannel(u.params.cid)) {
    return res.send('Your channel is successfully added to the system.');
  } else {
    return res.send('You were already added...');
  }
})

// --- channel name rules: 30 character limit + inappropriate-name filter -----------------------------
// Enforced where a name is SET (/rename and /web/rename) and re-checked by a sweep, so a bad name is never
// stored or shown. It reads the same nameFilter.json as the overlay's /nameFilter route below ("words" are
// blocked, "allow" are normal words that merely contain one, e.g. "hancock") and re-reads it whenever the file
// changes, so adding a word takes effect without a restart. The overlay's own masking is untouched.
//
// A name is checked after undoing the usual tricks: accents and fullwidth letters (NFKD), look-alike letters
// (Cyrillic/Greek), leetspeak (f0ck, sh1t, a$$), zero-width characters, stretched letters (fuuuck) and
// separators / single letters spread out (f u c k, f.u.c.k, f_u_c_k).
var MAX_CHANNEL_NAME_LENGTH = 30;
var NAME_RULES_FILTER_FILE = path.join(__dirname, 'nameFilter.json');
var nameRules = { mtime: -1, words: [], allow: [] };
var NAME_INVISIBLE_RE = /[\u0000-\u001F\u007F-\u009F­​-‏‪-‮⁠-⁯﻿]/g;
var NAME_LOOKALIKES = {
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x',
  'і': 'i', 'ј': 'j', 'ѕ': 's', 'һ': 'h', 'к': 'k', 'м': 'm', 'н': 'h',
  'т': 't', 'в': 'b', 'ο': 'o', 'ν': 'v', 'α': 'a', 'ι': 'i', 'κ': 'k',
  'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ε': 'e', 'β': 'b',
  'ø': 'o', 'ł': 'l', 'đ': 'd', 'ß': 'ss', 'æ': 'ae', 'ı': 'i'
};
var NAME_LEET = { '0': 'o', '3': 'e', '4': 'a', '@': 'a', '5': 's', '$': 's', '7': 't', '+': 't', '!': 'i', '|': 'i' };

// Lower-case letters only, with other characters kept as separators. "1" can be an i or an l, so there are two versions.
function nameLetterVariants(text) {
  var base = String(text || '').replace(NAME_INVISIBLE_RE, '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return ['i', 'l'].map(function (one) {
    var out = '';
    for (var ch of base) {
      if (ch === '1') out += one;
      else out += (NAME_LOOKALIKES[ch] || NAME_LEET[ch] || ch);
    }
    return out;
  });
}

function loadNameRules() {
  var mtime = 0;
  try { mtime = fs.statSync(NAME_RULES_FILTER_FILE).mtimeMs; } catch (e) { mtime = 0; }
  if (mtime === nameRules.mtime) return nameRules;
  var parsed = {};
  try { parsed = JSON.parse(fs.readFileSync(NAME_RULES_FILTER_FILE, 'utf8')); } catch (e) { parsed = {}; }
  function clean(list) {
    var seen = {}, out = [];
    (Array.isArray(list) ? list : []).forEach(function (w) {
      if (typeof w !== 'string') return;
      var letters = nameLetterVariants(w)[0].replace(/[^a-z]/g, '');
      if (letters.length < 3 || seen[letters]) return;   // 1-2 letter "words" would match half the alphabet
      seen[letters] = true;
      out.push(letters);
    });
    return out;
  }
  var words = clean(parsed.words);
  nameRules = {
    mtime: mtime,
    // every word becomes a pattern where a letter may be stretched: "fuck" also matches "fuuuuck", "ass" needs two s's
    words: words.map(function (w) {
      return new RegExp(w.replace(/(.)\1*/g, function (run, ch) { return ch + '{' + run.length + ',}'; }));
    }),
    wordLengths: words.map(function (w) { return w.length; }),
    allow: clean(parsed.allow).sort(function (a, b) { return b.length - a.length; })
  };
  return nameRules;
}

// true when the name contains a blocked word (after the tricks above)
function nameIsInappropriate(name) {
  var rules = loadNameRules();
  if (!rules.words.length) return false;
  function hits(text, minWordLength) {
    rules.allow.forEach(function (a) { text = text.split(a).join('|'); });   // normal words that contain a blocked one
    for (var i = 0; i < rules.words.length; i++) {
      if (rules.wordLengths[i] >= minWordLength && rules.words[i].test(text)) return true;
    }
    return false;
  }
  return nameLetterVariants(name).some(function (v) {
    var tokens = v.split(/[^a-z]+/).filter(Boolean);
    // single letters spread out ("f u c k", "f.u.c.k") count as one word
    var pieces = [], run = '';
    tokens.forEach(function (t) {
      if (t.length === 1) { run += t; return; }
      if (run) { pieces.push(run); run = ''; }
      pieces.push(t);
    });
    if (run) pieces.push(run);
    if (pieces.some(function (p) { return hits(p, 3); })) return true;
    // words glued across spaces ("fu ck"), only for 4+ letter words so "pass it" isn't read as "ass"
    return tokens.length > 1 && hits(tokens.join(''), 4);
  });
}

function nameLength(name) { return Array.from(String(name)).length; }   // a letter or emoji counts once

// Applies a new name to a channel. Returns { ok, text } -- ok is false when the name was refused (nothing
// was changed). A name over the limit is not refused: the channel goes back to its default name (YouTube's).
function applyChannelRename(cid, raw) {
  var e = FCData[cid];
  var name = (typeof raw === 'string' ? raw : '').replace(NAME_INVISIBLE_RE, '').replace(/\s+/g, ' ').trim();
  if (!name) { e.renamedTo = ''; return { ok: true, text: 'Your channel is renamed successfully.' }; }
  if (nameLength(name) > MAX_CHANNEL_NAME_LENGTH) {
    e.renamedTo = '';
    console.log('[rename] ' + cid + ' name over ' + MAX_CHANNEL_NAME_LENGTH + ' characters -> back to the default name');
    return { ok: false, reset: true, text: 'That name is too long (max ' + MAX_CHANNEL_NAME_LENGTH + ' characters), so your channel name was changed back to your default channel name.' };
  }
  if (nameIsInappropriate(name)) {
    console.log('[rename] ' + cid + ' name refused by the name filter');
    return { ok: false, text: "That name isn't allowed. Pick a different one." };
  }
  e.renamedTo = name;
  return { ok: true, text: 'Your channel is renamed successfully.' };
}

// Puts any channel whose current name breaks the rules back to its default name: names set before these
// rules existed, and names a newly added filter word now catches. Runs at start, whenever nameFilter.json
// changes (checked every 30s) and every 10 minutes.
var lastNameSweep = 0, lastNameSweepRulesMtime = -2;
function sweepChannelNames() {
  var rules = loadNameRules();
  var fixed = 0;
  Object.keys(FCData).forEach(function (cid) {
    var e = FCData[cid];
    if (!e || typeof e.renamedTo !== 'string' || !e.renamedTo) {
      if (e && e.renamedTo && typeof e.renamedTo !== 'string') { e.renamedTo = ''; fixed++; }
      return;
    }
    if (nameLength(e.renamedTo) > MAX_CHANNEL_NAME_LENGTH || nameIsInappropriate(e.renamedTo)) {
      console.log('[rename] sweep: ' + cid + ' "' + e.renamedTo.slice(0, 40) + '" -> default name');
      e.renamedTo = '';
      fixed++;
    }
  });
  lastNameSweep = Date.now();
  lastNameSweepRulesMtime = rules.mtime;
  if (fixed) { try { listCache.clear(); } catch (err) { /* cache not created yet */ } }
  return fixed;
}
sweepChannelNames();
setInterval(function () {
  var rules = loadNameRules();
  if (rules.mtime !== lastNameSweepRulesMtime || Date.now() - lastNameSweep > 10 * 60 * 1000) sweepChannelNames();
}, 30 * 1000).unref();
// --- end channel name rules -------------------------------------------------------------------------

app.get('/rename/:cid', requireCommandKey, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!FCData[u.params.cid]) {
    // Used to send nothing at all here, which left Nightbot's urlfetch
    // hanging until it timed out -- and whatever Nightbot prints for a
    // failed urlfetch can include the full request URL, key included.
    // Always responding closes that off.
    return res.status(404).send("This channel isn't registered yet -- !add first.");
  }
  // Always a 200 with text, even when refused: Nightbot only prints the reply on a 2xx.
  return res.send(applyChannelRename(u.params.cid, u.query.to).text);
})

// Same as /rename/:cid above, but requires a login token for this specific
// cid (see requireChannelAuth) -- this is the one the website calls now.
// /rename/:cid itself stays open and unchanged since nothing deployed
// against it needs a login.
app.get('/web/rename/:cid', requireChannelAuth, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (FCData[u.params.cid]) {
    var renamed = applyChannelRename(u.params.cid, u.query.to);
    // 422 = refused / reset: the page shows the text instead of "renamed"
    if (!renamed.ok) return res.status(422).send(renamed.text);
    return res.send(renamed.text);
  }
  return res.status(404).send("This channel isn't registered yet -- !add first.");
})

// --- !flag <country> ----------------------------------------------------
// Lets a chatter pick the flag shown on their card, e.g. "!flag philippines".
// Stored as FCData[cid].flag, separate from .country -- UpdateDaemonYT
// rewrites .country from YouTube on every poll, which would undo a choice
// made in chat. The boards show flag first, then fall back to country.
//
// Country name -> ISO code table is built from Node's own Intl region names
// (every valid 2-letter code), so there's no hand-kept list to go stale.
// Matching ignores case, accents and punctuation ("Côte d'Ivoire" ==
// "cote divoire"), and a bare 2-letter code ("!flag ph") works too.
function normalizeCountryName(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/^the\s+/, '')
    // Intl writes "Bosnia & Herzegovina", "St. Lucia"; chat writes "and", "saint".
    .replace(/&/g, ' and ').replace(/\bsaint\b/g, 'st')
    .replace(/[^a-z]/g, '');
}
var COUNTRY_LOOKUP = (function () {
  var lookup = {};
  var names = new Intl.DisplayNames(['en'], { type: 'region' });
  for (var a = 65; a <= 90; a++) {
    for (var b = 65; b <= 90; b++) {
      var code = String.fromCharCode(a, b);
      var name;
      try { name = names.of(code); } catch (e) { continue; }
      // Unassigned codes come back as the code itself or "Unknown Region";
      // the X? pseudo-locales and QO aren't real flags.
      if (!name || name === code || /unknown|pseudo|outlying/i.test(name)) continue;
      lookup[normalizeCountryName(name)] = code;
      lookup[code.toLowerCase()] = code;
    }
  }
  // Common names chat will actually type that differ from the official ones.
  var aliases = {
    usa: 'US', america: 'US', unitedstatesofamerica: 'US',
    uk: 'GB', britain: 'GB', greatbritain: 'GB', england: 'GB', scotland: 'GB', wales: 'GB',
    korea: 'KR', southkorea: 'KR', northkorea: 'KP', russia: 'RU', vietnam: 'VN',
    czechrepublic: 'CZ', ivorycoast: 'CI', turkey: 'TR', holland: 'NL',
    uae: 'AE', emirates: 'AE', drc: 'CD', congo: 'CG', burma: 'MM'
  };
  Object.keys(aliases).forEach(function (k) { lookup[k] = aliases[k]; });
  return lookup;
})();
var FLAG_CLEAR_WORDS = ['none', 'off', 'remove', 'clear', 'reset'];

// Nightbot command:
//   $(urlfetch https://<api>/flag/$(userid)?to=$(querystring)&key=<command key>)
// Always answers 200 -- Nightbot only prints the reply on a 2xx, anything
// else gets swapped for its own generic error in chat.
app.get('/flag/:cid', requireCommandKey, cooldownFor('flag', 200), function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var channel = FCData[u.params.cid];
  if (!channel) return res.send("This channel isn't registered yet -- !add first.");

  var input = typeof u.query.to === 'string' ? u.query.to.trim() : '';
  if (!input) return res.send('type !flag followed by your country, e.g. !flag philippines');

  if (FLAG_CLEAR_WORDS.indexOf(input.toLowerCase()) !== -1) {
    delete channel.flag;
    listCache.clear(); // boards cache the list for ~1s
    return res.send('your flag was removed.');
  }

  var code = COUNTRY_LOOKUP[normalizeCountryName(input)];
  if (!code) return res.send("couldn't find a country called \"" + input.slice(0, 40) + '" -- try its full name or 2-letter code.');

  channel.flag = code;
  listCache.clear();
  trackCommand('flag');
  var countryName = new Intl.DisplayNames(['en'], { type: 'region' }).of(code);
  return res.send('your flag is now ' + countryName + '!');
})

// --- website side of !flag ------------------------------------------------
// GET /web/profile/:cid -> { name, country }: what the website's profile menu shows. 'country' is the same
// value the boards show (!flag choice first, then the YouTube country), so a flag set with !flag in chat
// shows up on the website too. Public data only (it's already in /public/s1_data).
app.get('/web/profile/:cid', function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader('Cache-Control', 'no-store');
  var channel = FCData[u.params.cid];
  if (!channel) return res.status(404).json({ error: true });
  return res.json({ name: channel.renamedTo || channel.cname || '', country: channel.flag || channel.country || '' });
});

// POST /web/country/:cid { country } -- the website's "Flag" picker. Needs the channel's login (like
// /web/rename). Accepts a 2-letter code or a country name, stores it as FCData[cid].flag (the same field
// !flag writes), and an empty value / "none" removes it. Clears the board cache so it shows up right away.
app.post('/web/country/:cid', authJsonParser, requireChannelAuth, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var channel = FCData[u.params.cid];
  if (!channel) return res.status(404).send("This channel isn't registered yet -- !add first.");
  var input = String((u.body && u.body.country) || '').trim();
  if (!input || FLAG_CLEAR_WORDS.indexOf(input.toLowerCase()) !== -1) {
    delete channel.flag;
    listCache.clear();
    return res.json({ ok: true, country: channel.country || '' });
  }
  var code = COUNTRY_LOOKUP[normalizeCountryName(input)];
  if (!code) return res.status(422).send("couldn't find a country called \"" + input.slice(0, 40) + '"');
  channel.flag = code;
  listCache.clear();
  trackCommand('flag');
  return res.json({ ok: true, country: code });
});

// --- !collab <channel name> ---------------------------------------------
// The chatter and the named channel both gain the same COLLAB_GAIN_MIN..MAX
// growth (estSubGain, like the grind commands), e.g. "!collab YouTube Statistics".
// :cid is the chatter ($(userid)), who has to be registered. It used to add
// the subs to the count instantly (subscriberCountTemp).
//
// The limit is on both sides: a channel that was in a collab (either the
// one typing or the one named) can't be in another for COLLAB_COOLDOWN_MS.
// A per-chatter cooldown alone would let two channels take turns
// collabbing each other and double up.
var COLLAB_GAIN_MIN = 210000;   // -30% (was 300k..750k)
var COLLAB_GAIN_MAX = 525000;
var COLLAB_COOLDOWN_MS = 10 * 60 * 1000;
// The subs from a collab are no longer added in one go: the full amount is paid out evenly over
// COLLAB_DRIP_MS (default 5 minutes), so the counter climbs instead of jumping.
// Set COLLAB_DRIP_SECONDS=1 to get the old near-instant behaviour back.
var COLLAB_DRIP_MS = Math.max(1000, parseFloat(process.env.COLLAB_DRIP_SECONDS || '300') * 1000);

// "12m 05s" / "45s" for the cooldown message.
function formatWait(ms) {
  var sec = Math.ceil(ms / 1000);
  var min = Math.floor(sec / 60);
  sec = sec % 60;
  if (!min) return sec + 's';
  return min + 'm ' + (sec < 10 ? '0' : '') + sec + 's';
}

// Exact name match first (ignoring case); otherwise the biggest channel
// whose name starts with what was typed, so "!collab youtube stat" works.
function findChannelByName(input) {
  var q = input.toLowerCase();
  var prefixMatch = null;
  for (var cid in FCData) {
    var e = FCData[cid];
    if (!e || !e.cid || typeof e.apiSubCount !== 'number' || !Number.isFinite(e.subscriberCountRealEst)) continue;
    var name = String(effectChannelName(e) || '').trim().toLowerCase();
    if (!name) continue;
    if (name === q) return e;
    if (name.startsWith(q) && (!prefixMatch || e.subscriberCountRealEst > prefixMatch.subscriberCountRealEst)) {
      prefixMatch = e;
    }
  }
  return prefixMatch;
}

function collabWait(cid, now) {
  var last = lastCommandUse['collabpair:' + cid];
  if (last === undefined || (now - last) >= COLLAB_COOLDOWN_MS) return 0;
  return COLLAB_COOLDOWN_MS - (now - last);
}

function addTempSubs(e, amount) {
  e.subscriberCountTemp = (Number(e.subscriberCountTemp) || 0) + amount;
  e.subscriberCountRealEst = Math.round((Number(e.apiSubCount) || 0) + e.subscriberCountTemp);
}

// Queues `amount` subs on a channel to be paid out evenly over COLLAB_DRIP_MS. Stored on the channel
// entry itself (e.collabDrip), so it is saved with fakecounts_data.json and a restart doesn't lose it.
function queueCollabDrip(e, amount) {
  var d = e.collabDrip;
  var left = (d && d.remaining > 0 ? d.remaining : 0) + amount;   // add to a drip that is somehow still running
  e.collabDrip = { remaining: left, perMs: left / COLLAB_DRIP_MS, last: Date.now() };
}

// Pays out the queued collab subs a little every second.
function tickCollabDrips() {
  var now = Date.now(), paid = false;
  for (var cid in FCData) {
    var e = FCData[cid], d = e && e.collabDrip;
    if (!d) continue;
    if (!(d.remaining > 0) || !(d.perMs > 0)) { delete e.collabDrip; continue; }
    var give = Math.min(d.remaining, Math.floor(d.perMs * Math.max(0, now - d.last)));
    if (give <= 0) continue;   // keep d.last, so the time keeps adding up until at least 1 sub is due
    addTempSubs(e, give);
    d.remaining -= give;
    d.last = now;
    paid = true;
    if (d.remaining <= 0) delete e.collabDrip;
  }
  if (paid) listCache.clear();
}
setInterval(tickCollabDrips, 1000).unref();

function addCollabGrowth(e, amount) {
  if (!Number.isFinite(e.estSubGain)) e.estSubGain = 0;
  e.estSubGain += amount;
  e.lastGrindAt = Date.now();   // counts as grinding, like any other command
  e.expiresNowMax = false;
}

// Shared by the chat command and the website. Checks both cooldowns, then gives both channels the same
// random amount of growth, once. Returns { error: 'text' } (nothing used up) or { amount, target }.
function runCollab(meCid, target) {
  if (!target) return { error: "couldn't find that channel." };
  if (target.cid === meCid) return { error: "you can't collab with yourself." };
  var now = Date.now();
  var myWait = collabWait(meCid, now);
  if (myWait) return { error: 'Your collab is on cooldown -- try again in ' + formatWait(myWait) + '.' };
  var theirWait = collabWait(target.cid, now);
  if (theirWait) return { error: 'This user was just in a collab -- try them again in ' + formatWait(theirWait) + '.' };
  lastCommandUse['collabpair:' + meCid] = now;
  lastCommandUse['collabpair:' + target.cid] = now;
  var amount = random(COLLAB_GAIN_MIN, COLLAB_GAIN_MAX + 1);
  // Added to both channels' growth (estSubGain), like a grind command -- not to their sub counts.
  addCollabGrowth(FCData[meCid], amount);
  addCollabGrowth(target, amount);
  listCache.clear();
  console.log('[collab] ' + effectChannelName(FCData[meCid]) + ' + ' + effectChannelName(target) + ': +' + amount + ' growth each');
  trackCommand('collab');
  return { amount: amount, target: target };
}

// Website side: the page sends the picked channel's id (or a typed name) as "to".
function findCollabTarget(input) {
  input = String(input || '').trim();
  if (!input) return null;
  var byId = FCData[input];
  if (byId && byId.cid && typeof byId.apiSubCount === 'number' && Number.isFinite(byId.subscriberCountRealEst)) return byId;
  return findChannelByName(input);
}

// Nightbot command:
//   $(urlfetch https://<api>/collab/$(userid)?to=$(querystring)&key=<command key>)
// Always answers 200 -- Nightbot only prints the reply on a 2xx. Cooldowns
// are checked here rather than with cooldownFor, so a typo'd name or
// "can't collab with yourself" doesn't use them up.
app.get('/collab/:cid', requireCommandKey, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var me = FCData[u.params.cid];
  if (!me) return res.send("This channel isn't registered yet -- !add first.");

  var input = typeof u.query.to === 'string' ? u.query.to.trim() : '';
  if (!input) return res.send('type !collab followed by a channel name, e.g. !collab YouTube Statistics');

  var target = findChannelByName(input);
  if (!target) return res.send("couldn't find a channel called \"" + input.slice(0, 40) + '".');
  if (target.cid === u.params.cid) return res.send("you can't collab with yourself.");

  var result = runCollab(u.params.cid, target);
  if (result.error) return res.send(result.error);
  return res.send('your collab with ' + effectChannelName(target) + ' gave you both +' + result.amount.toLocaleString('en-US') + ' growth!');
})

// --- !disstrack <channel name> ------------------------------------------
// !collab's opposite: knocks DISSTRACK_LOSS_MIN..MAX subs off another
// channel, e.g. "!disstrack YouTube Statistics". :cid is the chatter
// ($(userid)), who has to be registered and is the one the cooldown applies
// to. The loss goes through subscriberCountTemp and can't take a channel
// below zero.
// Nightbot command:
//   $(urlfetch https://<api>/disstrack/$(userid)?to=$(querystring)&key=<command key>)
var DISSTRACK_LOSS_MIN = 50000;
var DISSTRACK_LOSS_MAX = 120000;
// Per chatter, to stop it being spammed at one channel.
var DISSTRACK_COOLDOWN_MS = 30 * 60 * 1000;

// Shared by the !disstrack chat command and the website's disstrack (see
// applyGainCommand), so both follow the same rules and share one cooldown
// per channel. Returns { error } or { target, amount }. The cooldown is
// checked here rather than with cooldownFor, so a typo'd name or "can't
// diss yourself" doesn't use it up.
function runDisstrack(meCid, target) {
  if (target.cid === meCid) return { error: "you can't diss yourself." };
  // Nothing left to take -- don't burn the cooldown on a 0-sub loss.
  if (Math.round(target.subscriberCountRealEst) <= 0) return { error: effectChannelName(target) + " has no subscribers left to lose." };

  var cooldownKey = 'disstrack:' + meCid;
  var now = Date.now();
  var last = lastCommandUse[cooldownKey];
  if (last !== undefined && (now - last) < DISSTRACK_COOLDOWN_MS) {
    return { error: 'Your disstrack is on cooldown -- try again in ' + formatWait(DISSTRACK_COOLDOWN_MS - (now - last)) + '.' };
  }
  lastCommandUse[cooldownKey] = now;

  var amount = random(DISSTRACK_LOSS_MIN, DISSTRACK_LOSS_MAX + 1);
  amount = Math.min(amount, Math.max(0, Math.round(target.subscriberCountRealEst)));
  addTempSubs(target, -amount);
  listCache.clear();
  console.log('[disstrack] ' + effectChannelName(FCData[meCid]) + ' -> ' + effectChannelName(target) + ': -' + amount + ' subs');
  trackCommand('disstrack');
  return { target: target, amount: amount };
}

app.get('/disstrack/:cid', requireCommandKey, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!FCData[u.params.cid]) return res.send("This channel isn't registered yet -- !add first.");

  var input = typeof u.query.to === 'string' ? u.query.to.trim() : '';
  if (!input) return res.send('type !disstrack followed by a channel name, e.g. !disstrack YouTube Statistics');

  var target = findCollabTarget(input);   // a channel ID or a name
  if (!target) return res.send("couldn't find a channel called \"" + input.slice(0, 40) + '".');

  var result = runDisstrack(u.params.cid, target);
  if (result.error) return res.send(result.error);
  return res.send(effectChannelName(target) + ' has lost ' + result.amount.toLocaleString('en-US') + ' subscribers from your disstrack!');
})


// Deletes a channel for good -- admin only (it used to be open to anyone).
app.get('/removeChannel/:cid', requireAdminSecret, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (removeFCChannel(u.params.cid)) {
    return res.send('channel removed.');
  }
  return res.send('...');
})
// --- Merge channels ---------------------------------------------------------
// Moves subscribers from one channel (the source) onto another (the target):
// admin.html's "Merge Channels" card and the bot's /admin merge channel both
// land here.
//   * amount mode  -- takes `amount` subs off the source and puts them on the
//                     target. The source's growth is left alone.
//   * entire mode  -- takes everything the source has, and also removes the
//                     source's growth (estSubGain, plus any queued collab
//                     drip), so it doesn't start building the subs back up.
// Subs are moved through subscriberCountTemp (the fake offset on top of the
// real apiSubCount), the same field "Set Subscriber Count" edits, so the
// source's real API count keeps tracking YouTube while its displayed count
// drops. The source stays on the board, at 0 subs after an entire merge.
// Returns { error, status } (nothing changed) or the details of the merge.
// The last few merges, kept so one can be reverted if it was a mistake. Saved
// to merge_history.json so a restart doesn't lose them.
var MERGE_HISTORY_FILE = path.join(__dirname, 'merge_history.json');
var MERGE_HISTORY_MAX = 20;
var MergeHistory = [];
try {
  var loadedMerges = JSON.parse(fs.readFileSync(MERGE_HISTORY_FILE, 'utf8'));
  if (Array.isArray(loadedMerges)) MergeHistory = loadedMerges;
} catch (e) { /* no history yet */ }
function saveMergeHistory() {
  try {
    fs.writeFileSync(MERGE_HISTORY_FILE + '.tmp', JSON.stringify(MergeHistory));
    fs.renameSync(MERGE_HISTORY_FILE + '.tmp', MERGE_HISTORY_FILE);
  } catch (e) {
    console.error('[merge] could not save merge_history.json:', e.message);
  }
}

function mergeFCChannels(targetCid, sourceCid, opts) {
  opts = opts || {};
  var target = Object.prototype.hasOwnProperty.call(FCData, targetCid) ? FCData[targetCid] : null;
  var source = Object.prototype.hasOwnProperty.call(FCData, sourceCid) ? FCData[sourceCid] : null;
  if (!target) return { status: 404, error: 'Target channel not found on the board.' };
  if (!source) return { status: 404, error: 'Source channel not found on the board.' };
  if (target.cid === source.cid) return { status: 400, error: "A channel can't be merged into itself." };

  var available = Math.round((Number(source.apiSubCount) || 0) + (Number(source.subscriberCountTemp) || 0));
  if (available <= 0) return { status: 400, error: effectChannelName(source) + ' has no subscribers to merge.' };

  var amount;
  if (opts.entire) {
    amount = available;
  } else {
    amount = Math.trunc(Number(opts.amount));
    if (!Number.isFinite(amount) || amount <= 0) return { status: 400, error: 'Amount must be a whole number above 0.' };
    if (amount > available) {
      return { status: 400, error: effectChannelName(source) + ' only has ' + available.toLocaleString('en-US') + ' subscribers, so ' + amount.toLocaleString('en-US') + ' is too many.' };
    }
  }

  // What an entire merge is about to wipe from the source, so a revert can put it back.
  var prevGrowth = opts.entire ? {
    estSubGain: Number(source.estSubGain) || 0,
    estSubGainMin: Number(source.estSubGainMin) || 0,
    collabDrip: source.collabDrip ? JSON.parse(JSON.stringify(source.collabDrip)) : null
  } : null;

  addTempSubs(source, -amount);
  addTempSubs(target, amount);

  var growthRemoved = 0;
  if (opts.entire) {
    // No growth left on the source, so nothing rebuilds its count. These are
    // the same fields "Set growth" and the collab commands feed.
    growthRemoved = Math.round(Number(source.estSubGain) || 0);
    source.estSubGain = 0;
    source._lastGainSeen = 0;
    source.estSubGainMin = 0;
    source.expiresNow = false;
    source.expiresNowMax = false;
    delete source.collabDrip;
  }

  listCache.clear();
  MergeHistory.push({
    id: Date.now(), at: Date.now(), reverted: false,
    targetCid: target.cid, sourceCid: source.cid,
    targetName: effectChannelName(target), sourceName: effectChannelName(source),
    amount: amount, entire: !!opts.entire, prevGrowth: prevGrowth
  });
  while (MergeHistory.length > MERGE_HISTORY_MAX) MergeHistory.shift();
  saveMergeHistory();
  console.log('[merge] ' + (opts.entire ? 'entire channel: ' : '') + effectChannelName(source) + ' -> ' + effectChannelName(target) +
    ': ' + amount + ' subs moved' + (opts.entire ? ', source growth removed (was ' + growthRemoved + '/day)' : ''));
  return {
    amount: amount,
    entire: !!opts.entire,
    growthRemoved: growthRemoved,
    target: { cid: target.cid, name: effectChannelName(target), subs: Math.round(target.subscriberCountRealEst) },
    source: { cid: source.cid, name: effectChannelName(source), subs: Math.round(source.subscriberCountRealEst) }
  };
}

// Admin only. Body: targetCid, sourceCid, and either entire=true or amount=<n>.
// The password goes in secretCode (like Set growth) or an X-Admin-Secret header.
app.post('/admin/mergeChannels', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!isAdminSecret(u.body.secretCode || u.headers['x-admin-secret'])) return res.status(403).send('wtf');
  var entire = u.body.entire === true || String(u.body.entire).toLowerCase() === 'true';
  var amount = Number(String(u.body.amount === undefined ? '' : u.body.amount).replace(/[,\s]/g, ''));
  if (!entire && String(u.body.amount === undefined ? '' : u.body.amount).trim() === '') {
    return res.status(400).json({ msg: 'Give an amount, or merge the entire channel.' });
  }
  var result = mergeFCChannels(String(u.body.targetCid || ''), String(u.body.sourceCid || ''), { entire: entire, amount: amount });
  if (result.error) return res.status(result.status || 400).json({ msg: result.error });
  var msg = result.amount.toLocaleString('en-US') + ' subs moved from ' + result.source.name + ' to ' + result.target.name + '.';
  if (result.entire) msg += ' ' + result.source.name + "'s growth was removed.";
  return res.json({ msg: msg, result: result });
})

// Undoes a merge. Three ways to call it:
//   * no channels            -> the most recent merge that hasn't been reverted
//   * both channels          -> the latest recorded merge from that source into
//                               that target, restored in full (incl. growth)
//   * both channels + amount -> when no merge is recorded for that pair (e.g. it
//                               was made before reverts existed), or the amount
//                               differs from the recorded one, that many subs are
//                               simply moved from the target back to the source.
//                               An optional growth (per day) is put back on the
//                               source as well.
// Subs are moved by amount rather than restored to old totals, so anything
// either channel earned since is kept.
function revertMerge(opts) {
  opts = opts || {};
  var tc = String(opts.targetCid || '').trim();
  var sc = String(opts.sourceCid || '').trim();
  if ((tc && !sc) || (!tc && sc)) return { status: 400, error: 'Pick both channels, or leave both empty to revert the latest merge.' };
  var amount = Math.trunc(Number(opts.amount));
  var hasAmount = Number.isFinite(amount) && amount > 0;
  var growth = Number(opts.growth);
  var hasGrowth = Number.isFinite(growth) && growth > 0;

  var entry = null;
  for (var i = MergeHistory.length - 1; i >= 0; i--) {
    var m = MergeHistory[i];
    if (m.reverted) continue;
    if ((!tc && !sc) || (m.targetCid === tc && m.sourceCid === sc)) { entry = m; break; }
  }
  if (!tc && !entry) return { status: 404, error: 'There is no merge to revert.' };
  if (tc && !entry && !hasAmount) {
    return { status: 404, error: 'No recorded merge from that source into that target (it may have been made before reverts existed). Enter the amount of subs to move back.' };
  }
  if (tc && tc === sc) return { status: 400, error: 'Pick two different channels.' };

  var useEntry = !!entry && (!hasAmount || amount === entry.amount);
  var targetCid = useEntry ? entry.targetCid : tc;
  var sourceCid = useEntry ? entry.sourceCid : sc;
  var amt = useEntry ? entry.amount : amount;
  var target = Object.prototype.hasOwnProperty.call(FCData, targetCid) ? FCData[targetCid] : null;
  var source = Object.prototype.hasOwnProperty.call(FCData, sourceCid) ? FCData[sourceCid] : null;
  if (!target || !source) {
    return { status: 404, error: "Can't revert: " + (!target ? (useEntry ? entry.targetName : 'the target channel') : (useEntry ? entry.sourceName : 'the source channel')) + ' is not on the board.' };
  }
  var targetHas = Math.round((Number(target.apiSubCount) || 0) + (Number(target.subscriberCountTemp) || 0));
  if (targetHas < amt) {
    return { status: 400, error: "Can't revert: " + effectChannelName(target) + ' now has only ' + targetHas.toLocaleString('en-US') + ' subscribers, less than the ' + amt.toLocaleString('en-US') + ' to move back.' };
  }

  addTempSubs(target, -amt);
  addTempSubs(source, amt);
  var growthRestored = false;
  if (useEntry && entry.entire && entry.prevGrowth) {
    source.estSubGain = entry.prevGrowth.estSubGain;
    source.estSubGainMin = entry.prevGrowth.estSubGainMin;
    if (entry.prevGrowth.collabDrip) source.collabDrip = entry.prevGrowth.collabDrip;
    growthRestored = true;
  } else if (hasGrowth) {
    source.estSubGain = growth;
    growthRestored = true;
  }
  if (growthRestored) { source.expiresNow = false; source.expiresNowMax = false; source._lastGainSeen = source.estSubGain; }
  if (useEntry) {
    entry.reverted = true;
    entry.revertedAt = Date.now();
    saveMergeHistory();
  }
  listCache.clear();
  console.log('[merge] reverted' + (useEntry ? '' : ' (manual)') + ': ' + amt + ' subs back from ' + effectChannelName(target) + ' to ' + effectChannelName(source) + (growthRestored ? ', growth restored' : ''));
  return {
    amount: amt,
    entire: growthRestored,
    manual: !useEntry,
    target: { cid: target.cid, name: effectChannelName(target), subs: Math.round(target.subscriberCountRealEst) },
    source: { cid: source.cid, name: effectChannelName(source), subs: Math.round(source.subscriberCountRealEst) }
  };
}

// Admin only. Body (all optional): targetCid, sourceCid, amount, growth, plus the
// password (secretCode or X-Admin-Secret). With no channels it undoes the latest merge.
app.post('/admin/revertMerge', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!isAdminSecret(u.body.secretCode || u.headers['x-admin-secret'])) return res.status(403).send('wtf');
  var clean = function (v) { return String(v === undefined ? '' : v).replace(/[,\s]/g, ''); };
  var result = revertMerge({
    targetCid: u.body.targetCid, sourceCid: u.body.sourceCid,
    amount: clean(u.body.amount) === '' ? NaN : Number(clean(u.body.amount)),
    growth: clean(u.body.growth) === '' ? NaN : Number(clean(u.body.growth))
  });
  if (result.error) return res.status(result.status || 400).json({ msg: result.error });
  var msg = 'Reverted: ' + result.amount.toLocaleString('en-US') + ' subs moved back from ' + result.target.name + ' to ' + result.source.name + '.';
  if (result.entire) msg += ' ' + result.source.name + "'s growth was restored.";
  return res.json({ msg: msg, result: result });
})

app.get('/postNewVideo/:cid', requireCommandKey, grindGateChat, cooldownFor('postNewVideo', 200), grindRecordChat, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].estSubGain += random(0, 84350);   // -30% (was 120500)

    FCData[u.params.cid].expiresNowMax = false;
    return res.send('posted a new video!');
    } else {

        return res.send('You are not in the system yet...');

    }
  }

)
app.get('/postNewViral/:cid', requireCommandKey, grindGateChat, cooldownFor('postNewViral', 200), grindRecordChat, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].estSubGain += random(0, 70000);   // -30% (was 100000)

    FCData[u.params.cid].expiresNowMax = false;
    return res.send('just went viral!');
    } else {

        return res.send('You are not in the system yet...');

    }
})

app.get('/postNewsponsor/:cid', requireCommandKey, grindGateChat, cooldownFor('postNewsponsor', 200), grindRecordChat, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].estSubGain += random(0, 98000);   // -30% (was 140000)

    FCData[u.params.cid].expiresNowMax = false;
    return res.send('just got sponsored!');
    } else {

        return res.send('You are not in the system yet...');

    }
})

function battleHandle() {
  if(Battle.battle == true) {
    if(Date.now() <= Battle.timeToBattleSeconds) {
      Battle.battle = false;
      Battle.from = "";
      Battle.to = "";
      Battle.timeToBattleSeconds = 0;
      return;
    }
  }
}
app.get('/battle/:from/:to', function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
  if(FCData[u.params.from] == undefined) return res.send('You are not in the system yet...');
  if(FCData[u.params.from].cname.toLowerCase() == u.params.to.toLowerCase()) return res.send('You cannot battle yourself!');
  for (const [key, e] of Object.entries(FCData)) {
    if(e.cname.toLowerCase() == u.params.to.toLowerCase() && FCData[u.params.from] && Battle.battle == false) {
    var getAndAddFromCurrMonth = new Date().getSeconds()+Battle.maxBattleSeconds;
    var m = new Date();
    m.setSeconds(getAndAddFromCurrMonth);

    Battle.battle = true;
    Battle.from = FCData[u.params.from].cid;
    Battle.to = e.cname;
    Battle.timeToBattleSeconds = m.getTime();
  
    return res.send('Battle has been started!');
    }
  }
  return res.send('There is currently a active battle, please try again later!');
})
app.get('/battle', function (u, res) {
  return res.json(Battle);
});
// Tracks !commands actually typed in a channel's live YouTube chat, keyed
// by video ID — this is what backs the top 5 used commands overlay now,
// instead of the CommandUsage tracker above (which only ever counted the
// handful of fake /post/:cid/<name> webhook hits and had nothing to do
// with real chat).
//
// This reads chat the same way YouTube's own web player does internally
// (the "InnerTube" endpoints), not the official YouTube Data API v3 —
// every key in ytkeys.json turned out to be dead/quota-exhausted, and
// getting a fresh one requires a Google Cloud project. InnerTube needs no
// developer key or quota at all: the public web-client key baked into
// every youtube.com page (extracted fresh from the page itself below,
// since it can rotate) is all that's required to read a public stream's
// chat. This is the same "scrape the page YouTube itself renders" approach
// the rest of this file already relies on elsewhere for view/sub counts —
// unofficial, so it can break if YouTube changes its page structure, but
// it doesn't depend on anyone's personal API quota.
//
// Each session polls at whatever cadence YouTube itself reports back
// (timeoutMs on each continuation), and is torn down once nobody has asked
// for its video's rankings in over a minute.
var LiveChatSessions = {};

function extractChatCommand(text) {
  if (!text) return null;
  var match = text.trim().match(/^!([a-zA-Z0-9_]+)/);
  return match ? match[1].toLowerCase() : null;
}

var YT_SCRAPE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9'
};

// A continuation can come back under a few different keys depending on
// whether it's a live poll, a slower "invalidation" poll, or a reload —
// they all carry the same {continuation, timeoutMs} shape underneath.
function extractContinuation(node) {
  if (!node) return null;
  var data = node.invalidationContinuationData || node.timedContinuationData ||
    node.reloadContinuationData || node.liveChatReplayContinuationData;
  return (data && data.continuation) ? { token: data.continuation, timeoutMs: data.timeoutMs } : null;
}

function extractMessageText(renderer) {
  if (!renderer || !renderer.message || !renderer.message.runs) return '';
  return renderer.message.runs.map(function (run) { return run.text || ''; }).join('');
}

// YouTube sends colors as ARGB integers.
function argbToCss(n) {
  if (typeof n !== 'number') return null;
  return 'rgba(' + ((n >>> 16) & 255) + ',' + ((n >>> 8) & 255) + ',' + (n & 255) + ',' +
    (((n >>> 24) & 255) / 255).toFixed(2) + ')';
}

function lastThumbnail(image) {
  var thumbs = image && image.thumbnails;
  return thumbs && thumbs.length ? thumbs[thumbs.length - 1].url : null;
}

// A chat item cut down to what scene_main.html's chat draws, or null for
// anything that isn't a text or paid message.
function toChatMessage(item) {
  var paid = item.liveChatPaidMessageRenderer;
  var r = item.liveChatTextMessageRenderer || paid;
  if (!r) return null;

  var type = '';
  (r.authorBadges || []).forEach(function (b) {
    var badge = b.liveChatAuthorBadgeRenderer || {};
    var icon = badge.icon && badge.icon.iconType;
    if (icon === 'OWNER') type = 'owner';
    else if (icon === 'MODERATOR' && type !== 'owner') type = 'moderator';
    else if (badge.customThumbnail && !type) type = 'member';
  });

  // The viewer leaderboard pill (a crown and "#2") YouTube puts before the
  // message.
  var rank = null;
  (r.beforeContentButtons || []).some(function (b) {
    var v = b.buttonViewModel;
    if (!v || !v.title) return false;
    rank = {
      text: v.title,
      icon: v.iconName || null,
      bg: argbToCss(v.customBackgroundColor),
      fg: argbToCss(v.customFontColor)
    };
    return true;
  });

  var runs = ((r.message && r.message.runs) || []).map(function (run) {
    if (run.emoji) {
      return { emoji: lastThumbnail(run.emoji.image), alt: run.emoji.emojiId || (run.emoji.shortcuts || [])[0] || '' };
    }
    return { text: run.text || '' };
  });

  return {
    id: r.id,
    author: (r.authorName && r.authorName.simpleText) || '',
    photo: lastThumbnail(r.authorPhoto),
    type: type,
    rank: rank,
    runs: runs,
    paid: paid ? {
      amount: (paid.purchaseAmountText && paid.purchaseAmountText.simpleText) || '',
      bg: argbToCss(paid.bodyBackgroundColor)
    } : null
  };
}

var CHAT_MESSAGES_KEPT = 30;

// Adds new messages to a session's recent ones (oldest first) and drops
// deleted ones.
function recordChatActions(session, actions) {
  (actions || []).forEach(function (action) {
    var item = action.addChatItemAction && action.addChatItemAction.item;
    var msg = item && toChatMessage(item);
    if (msg && msg.id && !session.messages.some(function (m) { return m.id === msg.id; })) {
      session.messages.push(msg);
    }
    var deleted = action.markChatItemAsDeletedAction;
    if (deleted) {
      session.messages = session.messages.filter(function (m) { return m.id !== deleted.targetItemId; });
    }
  });
  if (session.messages.length > CHAT_MESSAGES_KEPT) {
    session.messages = session.messages.slice(-CHAT_MESSAGES_KEPT);
  }
}

// Loads the live chat popout page for a video and pulls out the InnerTube
// API key, request context, and initial continuation token — everything
// needed to start polling get_live_chat directly.
function bootstrapLiveChat(videoId, cb) {
  var request = require('request');
  var url = 'https://www.youtube.com/live_chat?v=' + videoId + '&is_popout=1';
  request({ method: 'GET', url: url, headers: YT_SCRAPE_HEADERS }, function (err, res, html) {
    if (err || !html) return cb({ error: err ? (err.message || err.code || String(err) || 'request failed') : 'empty response fetching chat page' });

    var ytcfgMatch = html.match(/ytcfg\.set\(\s*(\{.+?\})\s*\);/);
    var initialDataMatch = html.match(/var ytInitialData = (\{.+?\});/) || html.match(/window\["ytInitialData"\]\s*=\s*(\{.+?\});/);
    if (!ytcfgMatch || !initialDataMatch) {
      return cb({ error: 'could not find chat data on the page (video may not exist, or YouTube changed its page layout)' });
    }

    var ytcfg, initialData;
    try {
      ytcfg = JSON.parse(ytcfgMatch[1]);
      initialData = JSON.parse(initialDataMatch[1]);
    } catch (e) {
      return cb({ error: 'failed to parse chat page data: ' + e.message });
    }

    var apiKey = ytcfg.INNERTUBE_API_KEY;
    var context = ytcfg.INNERTUBE_CONTEXT;
    var liveChatRenderer = initialData.contents && initialData.contents.liveChatRenderer;
    var continuation = liveChatRenderer && extractContinuation((liveChatRenderer.continuations || [])[0]);
    if (!apiKey || !context || !continuation) {
      return cb({ notLive: true });
    }
    cb({ apiKey: apiKey, context: context, continuation: continuation.token, actions: liveChatRenderer.actions });
  });
}

function fetchLiveChatPage(session, cb) {
  var request = require('request');
  var url = 'https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=' + session.apiKey;
  request({
    method: 'POST',
    url: url,
    json: true,
    headers: YT_SCRAPE_HEADERS,
    body: { context: session.context, continuation: session.continuation }
  }, function (err, res, body) {
    if (err || !body) return cb({ error: err ? (err.message || err.code || String(err) || 'request failed') : 'empty response polling live chat' });
    var liveChatContinuation = body.continuationContents && body.continuationContents.liveChatContinuation;
    if (!liveChatContinuation) return cb({ ended: true });
    cb({ liveChatContinuation: liveChatContinuation });
  });
}

function pollLiveChatCommands(videoId) {
  var session = LiveChatSessions[videoId];
  if (!session) return;

  if (!session.continuation) {
    bootstrapLiveChat(videoId, function (result) {
      if (result.error !== undefined) {
        session.status = 'error';
        session.lastError = result.error;
        console.log('[top5UsedCommands] ' + videoId + ' bootstrap error: ' + result.error);
        session.pollingIntervalMillis = 8000;
        return;
      }
      if (result.notLive) {
        session.status = 'not_live';
        session.lastError = null;
        session.pollingIntervalMillis = 10000;
        return;
      }
      session.apiKey = result.apiKey;
      session.context = result.context;
      session.continuation = result.continuation;
      // The page's own recent messages, so the chat isn't empty at first.
      // Not counted as commands: those were typed before we started.
      session.messages = [];
      recordChatActions(session, result.actions);
      session.status = 'ok';
      session.lastError = null;
      session.pollingIntervalMillis = 3000;
    });
    return;
  }

  fetchLiveChatPage(session, function (result) {
    if (result.error !== undefined) {
      session.status = 'error';
      session.lastError = result.error;
      console.log('[top5UsedCommands] ' + videoId + ' poll error: ' + result.error);
      session.continuation = null; // force a fresh bootstrap next time
      session.pollingIntervalMillis = 8000;
      return;
    }
    if (result.ended) {
      session.status = 'not_live';
      session.lastError = null;
      session.continuation = null;
      session.pollingIntervalMillis = 10000;
      return;
    }

    if (!result.liveChatContinuation) { session.continuation = null; session.pollingIntervalMillis = 8000; return; }   // never crash on an odd reply
    (result.liveChatContinuation.actions || []).forEach(function (action) {
      var addItem = action.addChatItemAction;
      var renderer = addItem && addItem.item && addItem.item.liveChatTextMessageRenderer;
      if (!renderer) return;
      var cmd = extractChatCommand(extractMessageText(renderer));
      if (cmd) session.commandCounts[cmd] = (session.commandCounts[cmd] || 0) + 1;
    });
    recordChatActions(session, result.liveChatContinuation.actions);

    var next = extractContinuation((result.liveChatContinuation.continuations || [])[0]);
    session.status = 'ok';
    session.lastError = null;
    if (next) {
      session.continuation = next.token;
      session.pollingIntervalMillis = Math.min(15000, Math.max(1500, next.timeoutMs || 3000));
    } else {
      session.continuation = null; // stream likely ended — re-bootstrap next time
      session.pollingIntervalMillis = 8000;
    }
  });
}

// One ticker for every active session instead of a setInterval per video —
// each session just tracks when it's next due, using the polling interval
// YouTube itself reported back on its last successful poll.
setInterval(function () {
  var now = Date.now();
  Object.keys(LiveChatSessions).forEach(function (videoId) {
    var session = LiveChatSessions[videoId];
    if (now - session.lastRequested > 60000) {
      delete LiveChatSessions[videoId];
      return;
    }
    if (now - session.lastPolled >= session.pollingIntervalMillis) {
      session.lastPolled = now;
      pollLiveChatCommands(videoId);
    }
  });
}, 2000);

// Ranks the !commands actually typed in a channel's live YouTube chat by
// how many times each has been used, most-used first. Backs the top 5
// used commands overlay. ?videoId=<the stream's video ID> selects which
// chat to read.
// Starts reading a video's chat on first request, and keeps it going for
// as long as something keeps asking (see the 60s teardown above).
function getLiveChatSession(videoId) {
  var session = LiveChatSessions[videoId];
  if (!session) {
    session = LiveChatSessions[videoId] = {
      apiKey: null,
      context: null,
      continuation: null,
      pollingIntervalMillis: 5000,
      commandCounts: {},
      messages: [],
      lastPolled: 0,
      lastRequested: Date.now(),
      status: 'pending',
      lastError: null
    };
    pollLiveChatCommands(videoId);
  } else {
    session.lastRequested = Date.now();
  }
  return session;
}

app.get('/top5UsedCommands', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var videoId = req.query.videoId;
  if (!videoId) {
    return res.json({ commands: [] });
  }

  var session = getLiveChatSession(videoId);

  var ranked = Object.entries(session.commandCounts)
    .map(function ([name, count]) { return { command: name, uses: count }; })
    .sort(function (a, b) { return b.uses - a.uses; })
    .slice(0, 5);
  // status/error surfaced alongside the ranking so the overlay (and anyone
  // debugging it) can tell "no commands yet" apart from "can't reach this
  // video's chat at all" instead of both just looking like an empty list.
  return res.json({ commands: ranked, status: session.status, error: session.lastError });
});

// The last CHAT_MESSAGES_KEPT messages of a video's live chat, oldest
// first, for the chat drawn in scene_main.html. ?videoId= as above.
app.get('/liveChatMessages', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var videoId = req.query.videoId;
  if (!videoId) {
    return res.json({ messages: [] });
  }
  var session = getLiveChatSession(videoId);
  return res.json({ messages: session.messages, status: session.status, error: session.lastError });
});

// perfConfig.json holds the admin panel's overlay switches, which the FYSC
// overlay (fysccc.html) polls to apply without a reload:
// - performanceMode: turns off the CPU-heavy effects (fire GIFs, shaking
//   arrows, highlight flash, sparklines).
// - showDailyGain: the "+X/day" growth label next to each channel's name.
//   On unless it's been explicitly turned off.
var PERF_CONFIG_FILE = path.join(__dirname, 'perfConfig.json');
function loadPerfConfig() {
  try {
    var fs = require('fs');
    var parsed = JSON.parse(fs.readFileSync(PERF_CONFIG_FILE, 'utf8'));
    return { performanceMode: parsed.performanceMode === true, showDailyGain: parsed.showDailyGain !== false };
  } catch (e) {
    return { performanceMode: false, showDailyGain: true };
  }
}

app.get('/perfConfig', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.json(loadPerfConfig());
});

// nameFilter.json holds the words scene_main.html masks out of channel
// names and chat authors ("words"), plus normal words that contain one of
// them and must be left alone ("allow", e.g. "hancock"). Read on every
// request, so edits to the file show up on the overlay without a restart.
var NAME_FILTER_FILE = path.join(__dirname, 'nameFilter.json');
app.get('/nameFilter', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  function strings(list) {
    return (Array.isArray(list) ? list : []).filter(function (w) { return typeof w === 'string' && w.trim(); });
  }
  try {
    var parsed = JSON.parse(fs.readFileSync(NAME_FILTER_FILE, 'utf8'));
    res.json({ words: strings(parsed.words), allow: strings(parsed.allow) });
  } catch (e) {
    res.json({ words: [], allow: [] });
  }
});

// YouTube's own name (cname, from snippet.title) for every channel that's
// been renamed -- /top50_youtube_hexzd/live sends renamedTo instead for
// those. scene_main.html shows this one when the renamed name hits the
// name filter. Same rename rule as /top50_youtube_hexzd/live.
app.get('/ytNames', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var names = {};
  Object.values(FCData).forEach(function (e) {
    if (e && e.cid && e.cid.length == 24 && e.renamedTo && e.cname) names[e.cid] = e.cname;
  });
  res.json(names);
});

// How long this PC (the stream PC, where this server runs) has been on,
// in seconds -- shown next to the clock in scene_main.html.
app.get('/pcUptime', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.json({ uptime: Math.floor(require('os').uptime()) });
});

app.post('/perfConfig', urlencodedParser, function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  // The admin password (see isAdminSecret), not the old code that was
  // written into admin.html for anyone to read.
  if (!isAdminSecret(req.body.secretCode)) return res.status(403).send('wtf');

  var changes = {};
  if (req.body.performanceMode !== undefined) changes.performanceMode = req.body.performanceMode === 'true';
  if (req.body.showDailyGain !== undefined) changes.showDailyGain = req.body.showDailyGain === 'true';
  try {
    var next = updatePerfConfig(changes);
    return res.json({ msg: 'OK.', performanceMode: next.performanceMode, showDailyGain: next.showDailyGain });
  } catch (e) {
    return res.status(500).json({ msg: 'Failed to write perfConfig.json: ' + e.message });
  }
});

// Sets only the given switches (performanceMode, showDailyGain) and keeps
// the rest as they are. Shared by /perfConfig and adminApi.js's /perf.
// Throws if perfConfig.json can't be written.
function updatePerfConfig(changes) {
  var next = loadPerfConfig();
  if (typeof changes.performanceMode === 'boolean') next.performanceMode = changes.performanceMode;
  if (typeof changes.showDailyGain === 'boolean') next.showDailyGain = changes.showDailyGain;
  fs.writeFileSync(PERF_CONFIG_FILE, JSON.stringify(next, null, 2));
  return next;
}

// --- server-side gain table for /post/:cid/:type/:gain -----------------
// These routes used to trust :gain straight from the URL, so anyone could
// open the browser console and call e.g. /web/post/<cid>/ad/999999999999
// -- or /ad/abc, which made random(0, NaN) turn the channel's estSubGain
// into NaN (saved to disk as null) and broke its counts for good. Any :type
// was accepted too, and since the cooldown is keyed by :type, a made-up
// type on every request skipped the cooldown entirely.
//
// Now :type has to be one of the commands below and the gain always comes
// from this table; the :gain segment is kept in the URL only so the
// deployed Nightbot command URLs keep working, and is ignored. Numbers match
// the deployed Nightbot commands (and views/grinding.html in fyscchannels).
// cooldownMs overrides the default 5s floor -- boost's cooldown (now 2m30s) used to be
// shown by the website only and never enforced.
var GAIN_COMMANDS = {
  // The stream PC's own command list (its Nightbot commands use these).
  // gain = chat (Nightbot) amount. webGain = the grinding WEBSITE's amount, which is
  // bigger on purpose: chat boost stays at 187.5k so chat grinding doesn't get out of hand.
  // 2026-11-22: every amount below was cut by 25% (e.g. music video 520k -> 390k, website boost 75k..750k).
  // 2026-11-29: now 70% of the original amounts (-30% in total; briefly -35%), e.g. music video 520k -> 364k, website boost 70k..700k.
  // webMin = the least a website boost can give, so every boost lands between webMin and webGain
  // (100k to 1M) and nobody gets a 2k dud. Cooldown is 2m30s.
  // After a website boost every other website command is paused for WEB_BOOST_PAUSE_MS.
  'boost':                 { gain: 175000, webGain: 700000, webMin: 70000, cooldownMs: 150 * 1000 },
  'highlight video':        { gain: 105000 },
  'meme':                   { gain: 7000  },
  'moai sigma video':       { gain: 280000 },
  'news video':             { gain: 84000 },
  'music video':            { gain: 364000 },
  'gaming video':           { gain: 64400  },
  'insane phonk song':      { gain: 175000 },
  'podcast':                { gain: 47523  },
  'community post':         { gain: 84000 },
  'premiere video':         { gain: 49000  },
  'qna video':              { gain: 66500  },
  'review video':           { gain: 35000  },
  'short':                  { gain: 105000 },
  'banger song':            { gain: 137900 },
  'sponsor video':          { gain: 7000  },
  'vlog':                   { gain: 69136  },
  'trending video':         { gain: 133000 },
  'trickortreat':           { gain: 70000 },
  'jackolantern':           { gain: 63000  },
  'halloween':              { gain: 59500  },
  'live':                   { gain: 31500  },
  'ad':                     { gain: 24197  },
  'album':                  { gain: 59500  },
  'broadcast':              { gain: 63000  },
  'behind the scenes':      { gain: 42000  },
  'challenge video':        { gain: 56000  },
  'collab':                 { gain: 64750  },
  'clip':                   { gain: 62300  },
  'compilation video':      { gain: 70000 },
  'cooking video':          { gain: 35000  },
  'disstrack music video':  { gain: 175000 },
  'documentary video':      { gain: 21000  },
  'flex':                   { gain: 8400  },
  'video':                  { gain: 42000  },
  // !viral: chat used the old /postNewViral route; now it is a normal gain command so the grinding
  // website can use it too (0..100k, shared cooldown like every other command).
  'viral':                  { gain: 70000 },
  // these had their own /post/:cid/<name> routes before (same amount and reply)
  'live':                   { gain: 70350, reply: 'posted a new live!' },
  'news':                   { gain: 98350, reply: 'posted a new commentary video!' },
  'trending':               { gain: 112350, reply: 'just got in trending!' },
  'christmas':              { gain: 84350, reply: 'just posted a christmas song!' },
  'santa':                  { gain: 154350, reply: 'just got subbotted by santa ho ho ho!' },
  'halloween':              { gain: 112350, reply: 'posted: halloween video' },
  'pumpkin':                { gain: 308700, reply: 'posted: pumpkin video' },
  'jackolantern':           { gain: 14000, reply: 'posted: jack-o-lantern video' },
  'costume':                { gain: 29400, reply: 'posted: costume video' },
  'trickortreat':           { gain: 17500, reply: 'posted: trick or treat video' },
  'candy':                  { gain: 28000, reply: 'posted: candy video' },
};
var loggedUnknownGainTypes = {};
// Commands switched off while they're being fixed. Remove a name from this list to turn it back on.
var GAIN_MAINTENANCE = {};
// ---------------------------------------------------------------------------
// Commands hub (views/commands.html)
//
// GAIN_COMMANDS above holds the default commands. commands.html can change
// each one's amounts, reply and on/off, and add custom commands. That list is
// saved in commands.json and replaces the table below on start and on every
// save, so the defaults above only matter until the first save (or when you
// press "Add missing defaults back").
//   gain     = the most a chat (Nightbot) use gives (random 0..gain)
//   exact    = true: a chat use gives exactly gain, no random range (optional)
//   webGain  = the most a grinding-website use gives (optional, else gain)
//   webMin   = the least a grinding-website use gives (optional)
//   cooldownSec = this command's own cooldown in seconds (optional, else the normal one)
//   reply    = what Nightbot answers; {type} and {gain} are filled in
//   enabled  = false answers "This cmd is in maintenance" instead
// ---------------------------------------------------------------------------
var COMMANDS_FILE = path.join(__dirname, 'commands.json');
var DEFAULT_COMMANDS = Object.keys(GAIN_COMMANDS).map(function (type) {
  var d = GAIN_COMMANDS[type], c = { chat: '!' + type.replace(/[^a-z0-9]/g, ''), type: type, gain: d.gain };
  if (d.webGain) c.webGain = d.webGain;
  if (d.webMin) c.webMin = d.webMin;
  if (d.cooldownMs) c.cooldownSec = Math.round(d.cooldownMs / 1000);
  if (d.exact) c.exact = true;
  c.reply = d.reply || 'posted: {type}';
  c.enabled = !GAIN_MAINTENANCE[type];
  c.builtin = true;
  return c;
});
var CMD_TYPE_RE = /^[a-z0-9][a-z0-9 _-]{0,39}$/, CMD_CHAT_RE = /^![a-z0-9_-]{1,30}$/, CMD_MAX_GAIN = 1e12;

// Checks one entry; returns a clean copy, or an error text.
function cleanHubCommand(c, i) {
  if (!c || typeof c !== 'object') return 'entry ' + (i + 1) + ' is empty';
  var type = String(c.type || '').trim().toLowerCase();
  var chat = String(c.chat || '').trim().toLowerCase();
  if (chat && chat[0] !== '!') chat = '!' + chat;
  var reply = String(c.reply == null ? '' : c.reply).trim();
  if (!CMD_TYPE_RE.test(type)) return 'type "' + type + '": use 1-40 letters, numbers, spaces, - or _';
  if (chat && !CMD_CHAT_RE.test(chat)) return 'chat command "' + chat + '": use ! and 1-30 letters, numbers, - or _';
  if (reply.length > 200) return 'type "' + type + '": the reply is longer than 200 characters';
  var out = { chat: chat, type: type };
  var nums = { gain: true, webGain: false, webMin: false, cooldownSec: false };
  for (var k in nums) {
    var v = c[k];
    if (v === '' || v === null || v === undefined) { if (nums[k]) return 'type "' + type + '": the max gain is missing'; continue; }
    v = Number(v);
    if (!Number.isFinite(v) || v < 0 || v > CMD_MAX_GAIN || Math.floor(v) !== v) return 'type "' + type + '": ' + k + ' must be a whole number from 0 to 1,000,000,000,000';
    if (k === 'cooldownSec' && v > 86400) return 'type "' + type + '": the cooldown can be at most 86400 seconds (1 day)';
    if (nums[k] || v > 0) out[k] = v;
  }
  if (out.webMin && out.webGain && out.webMin > out.webGain) return 'type "' + type + '": the website minimum is bigger than the website maximum';
  if (c.exact === true) out.exact = true;
  out.reply = reply || 'posted: {type}';
  out.enabled = c.enabled !== false;
  out.builtin = DEFAULT_COMMANDS.some(function (d) { return d.type === type; });
  return out;
}

// Puts a checked list into GAIN_COMMANDS / GAIN_MAINTENANCE (same objects, so every route sees it at once).
function applyHubCommands(list) {
  Object.keys(GAIN_COMMANDS).forEach(function (k) { delete GAIN_COMMANDS[k]; });
  Object.keys(GAIN_MAINTENANCE).forEach(function (k) { delete GAIN_MAINTENANCE[k]; });
  list.forEach(function (c) {
    var d = { gain: c.gain, reply: c.reply };
    if (c.exact) d.exact = true;
    if (c.webGain) d.webGain = c.webGain;
    if (c.webMin) d.webMin = c.webMin;
    if (c.cooldownSec) d.cooldownMs = c.cooldownSec * 1000;
    GAIN_COMMANDS[c.type] = d;
    if (!c.enabled) GAIN_MAINTENANCE[c.type] = true;
  });
}
function hubCommandList() {
  return Object.keys(GAIN_COMMANDS).map(function (type) {
    var d = GAIN_COMMANDS[type], saved = HubChatNames[type];
    var c = { chat: saved === undefined ? '!' + type.replace(/[^a-z0-9]/g, '') : saved, type: type, gain: d.gain };
    if (d.webGain) c.webGain = d.webGain;
    if (d.webMin) c.webMin = d.webMin;
    if (d.cooldownMs) c.cooldownSec = Math.round(d.cooldownMs / 1000);
    if (d.exact) c.exact = true;
    c.reply = d.reply || 'posted: {type}';
    c.enabled = !GAIN_MAINTENANCE[type];
    c.builtin = DEFAULT_COMMANDS.some(function (x) { return x.type === type; });
    return c;
  });
}
var HubChatNames = {};
(function loadHubCommands() {
  var list = null;
  try { list = JSON.parse(fs.readFileSync(COMMANDS_FILE, 'utf8')); }
  catch (e) { if (fs.existsSync(COMMANDS_FILE)) console.log('[commands] commands.json could not be read (' + e.message + ') -- using the defaults until it is saved again'); }
  if (!Array.isArray(list)) list = DEFAULT_COMMANDS;
  var clean = list.map(cleanHubCommand).filter(function (c) { return typeof c === 'object'; });
  clean.forEach(function (c) { HubChatNames[c.type] = c.chat; });
  applyHubCommands(clean);
  if (!fs.existsSync(COMMANDS_FILE)) fs.writeFileSync(COMMANDS_FILE, JSON.stringify(clean, null, 2));
  console.log('[commands] ' + clean.length + ' commands loaded');
})();

function hubAdminOk(req) { return isAdminSecret(req.headers['x-admin-password'] || req.headers['x-admin-secret']); }

// The list for commands.html.
app.get('/api/commands', function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ commands: hubCommandList(), defaults: DEFAULT_COMMANDS });
});
// The Nightbot command key, so commands.html can put it in the copied commands. Admin only.
app.get('/api/commands/key', function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!hubAdminOk(req)) return res.status(401).json({ error: adminPassword() ? 'Wrong admin password.' : 'Set a password in admin_panel_secret.json first.' });
  res.json({ key: COMMAND_KEY || '' });
});
// Make a new random command key (commands.html "Make a new key", for when the old one leaked).
// The old key stops working right away -- every Nightbot command has to be copied again. Admin only.
app.post('/api/commands/key/new', function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!hubAdminOk(req)) return res.status(401).json({ error: adminPassword() ? 'Wrong admin password.' : 'Set a password in admin_panel_secret.json first.' });
  if (process.env.FYSC_COMMAND_KEY) return res.status(409).json({ error: 'The key comes from the FYSC_COMMAND_KEY setting -- change it there and restart.' });
  var key = require('crypto').randomBytes(18).toString('base64url');
  var tmp = COMMAND_KEY_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ key: key }, null, 2));
    fs.renameSync(tmp, COMMAND_KEY_FILE);
  } catch (e) {
    return res.status(500).json({ error: 'Could not save commandKey.json: ' + e.message });
  }
  COMMAND_KEY = key;
  console.log('[commandKey] a new command key was made from commands.html -- the old one no longer works');
  res.json({ key: key });
});
// Save the whole list from commands.html. Admin only.
app.post('/api/commands', jsonParser, function (req, res) {
  if (!hubAdminOk(req)) return res.status(401).json({ error: adminPassword() ? 'Wrong admin password.' : 'Set a password in admin_panel_secret.json first.' });
  var list = req.body && req.body.commands;
  if (!Array.isArray(list)) return res.status(400).json({ error: 'No command list was sent.' });
  if (list.length > 200) return res.status(400).json({ error: 'At most 200 commands.' });
  var clean = [], seenType = {}, seenChat = {};
  for (var i = 0; i < list.length; i++) {
    var c = cleanHubCommand(list[i], i);
    if (typeof c === 'string') return res.status(400).json({ error: c });
    if (seenType[c.type]) return res.status(400).json({ error: 'The type "' + c.type + '" is used twice.' });
    if (c.chat && seenChat[c.chat]) return res.status(400).json({ error: 'The chat command "' + c.chat + '" is used twice.' });
    seenType[c.type] = true; if (c.chat) seenChat[c.chat] = true;
    clean.push(c);
  }
  var tmp = COMMANDS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
  fs.renameSync(tmp, COMMANDS_FILE);
  HubChatNames = {}; clean.forEach(function (c) { HubChatNames[c.type] = c.chat; });
  applyHubCommands(clean);
  console.log('[commands] saved ' + clean.length + ' commands from commands.html');
  res.json({ ok: true, commands: hubCommandList() });
});

// The public address from tunnel.js (npm run live / npm run tunnel), for commands.html.
// { url: null } when no tunnel is running.
app.get('/api/tunnel', function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    var t = JSON.parse(fs.readFileSync(path.join(__dirname, 'tunnel.json'), 'utf8'));
    try { process.kill(t.pid, 0); } catch (e) { return res.json({ url: null }); }   // tunnel.js isn't running any more
    if (typeof t.url === 'string' && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(t.url)) return res.json({ url: t.url, startedAt: t.startedAt });
  } catch (e) {}
  res.json({ url: null });
});

// ---- Scene settings (scene_main.html) ----
// The season text, title, host and Christmas dates, edited in admin.html (Scene settings)
// and saved in scene.json. scene_main.html reads them from /api/scene when it loads.
var SCENE_FILE = path.join(__dirname, 'scene.json');
var SCENE_DEFAULTS = {
  tabTitle: 'FYSC Season 1', titleBold: 'FAKING YOUR', titleRest: 'SUB COUNTS',
  liveTag: 'LIVE INTERACTIVE STREAM', season: 'SEASON 1', website: '', host: '',
  tagSeconds: 10, christmas: 'auto', christmasStart: '12-01', christmasEnd: '01-06',
  showStreamStats: true, showStreamPc: true, streamId: '', font: 'Outfit', customFonts: [],
  loadingText: '', loadingDoneText: 'Loaded successfully.', loadingSpinner: true, loadingColor: '', loadingLogo: true, loadingLogoUrl: '', loadingDim: 51,
  effectsOn: true, effectScale: 1, effects: {}, style: {}
};
// The growth effects shown on a channel's rank box (frozen, bars, fires). threshold = growth per day where it starts.
// scene_main.html uses the same ids; canOff = can be switched off on its own.
var SCENE_EFFECTS = [{"id":"snow","name":"Frozen (snowflakes)","threshold":0,"img":"/MDM-lilianaV-FYSC/snowflakes.gif","canOff":false},{"id":"normal","name":"Normal (no effect)","threshold":25000,"img":"","canOff":false},{"id":"bar1","name":"Bar 1/8","threshold":250000,"img":"","canOff":false},{"id":"bar2","name":"Bar 1/4","threshold":350000,"img":"","canOff":false},{"id":"bar3","name":"Bar 1/2","threshold":500000,"img":"","canOff":false},{"id":"bar4","name":"Bar 3/4","threshold":750000,"img":"","canOff":false},{"id":"bar5","name":"Bar full","threshold":1000000,"img":"","canOff":false},{"id":"orange","name":"Big Fire","threshold":2000000,"img":"/MDM-lilianaV-FYSC/orangefirefixed.gif","canOff":true},{"id":"darkred","name":"Darkred Fire","threshold":3500000,"img":"/MDM-lilianaV-FYSC/redextremefire.gif","canOff":true},{"id":"yellow","name":"Yellow Fire","threshold":5000000,"img":"/MDM-lilianaV-FYSC/yellow_fire.gif","canOff":true},{"id":"red","name":"Red Fire","threshold":7500000,"img":"/MDM-lilianaV-FYSC/red_fire.gif","canOff":true},{"id":"green","name":"Green Fire","threshold":10000000,"img":"/MDM-lilianaV-FYSC/green_fire.gif","canOff":true},{"id":"blue","name":"Blue Fire","threshold":15000000,"img":"/MDM-lilianaV-FYSC/blue_fire.gif","canOff":true},{"id":"purple","name":"Purple Fire","threshold":25000000,"img":"/MDM-lilianaV-FYSC/purple_fire.gif","canOff":true},{"id":"aurora","name":"Aurora Fire","threshold":35000000,"img":"/MDM-lilianaV-FYSC/blue_flame.gif","canOff":true},{"id":"white","name":"White Fire","threshold":50000000,"img":"/MDM-lilianaV-FYSC/white_splash.gif","canOff":true},{"id":"rainbow","name":"Rainbow","threshold":65000000,"img":"/MDM-lilianaV-FYSC/rainbow.gif","canOff":true},{"id":"rainring","name":"Rainbow Ring","threshold":80000000,"img":"/MDM-lilianaV-FYSC/rainring.gif","canOff":true},{"id":"doublering","name":"Double Rainbow Ring","threshold":100000000,"img":"/MDM-lilianaV-FYSC/double_rainbow_ring.gif","canOff":true},{"id":"rainbowfire","name":"Rainbow Fire","threshold":200000000,"img":"/MDM-lilianaV-FYSC/rainbow_fire_90.gif","canOff":true}];
var SCENE_STYLE_COLORS = ['pageBg', 'glowColor', 'textColor', 'countColor', 'cardBg', 'cardBorder', 'avatarBorder', 'gainColor', 'loseColor', 'rankColor', 'titleColor'];
var SCENE_STYLE_HIDE = ['ranks', 'images', 'names', 'counts', 'gains', 'graphs'];
// Google Fonts offered in admin.html's font lists (admin.html reads this list from /api/scene).
var SCENE_FONTS = ["Outfit", "Inter", "Roboto", "Montserrat", "Poppins", "Nunito", "Open Sans", "Lato", "Rubik", "Space Grotesk", "Oswald", "Arimo", "Raleway", "Ubuntu", "Quicksand", "Work Sans", "Manrope", "DM Sans", "Plus Jakarta Sans", "Sora", "Lexend", "Urbanist", "Archivo", "Noto Sans", "Josefin Sans", "Kanit", "Exo 2", "Titillium Web", "Roboto Condensed", "Barlow", "Barlow Condensed", "Saira", "Rajdhani", "Teko", "Chakra Petch", "Orbitron", "Audiowide", "Russo One", "Bebas Neue", "Anton", "Bungee", "Righteous", "Fredoka", "Baloo 2", "Comfortaa", "Bangers", "Press Start 2P", "Silkscreen", "VT323", "JetBrains Mono", "Roboto Mono", "Source Code Pro", "Space Mono", "Playfair Display", "Merriweather", "Cinzel", "Lobster", "Pacifico", "Caveat", "Dancing Script", "Permanent Marker"];
// Imported fonts (Scene settings > Your fonts): font files uploaded from admin.html are kept in fonts/
// (served at /fonts/...), or a font can come from a link: a Google Fonts (or other) CSS link, or a font file.
var FONT_DIR = path.join(__dirname, 'fonts');
try { fs.mkdirSync(FONT_DIR, { recursive: true }); } catch (e) {}
var FONT_TYPES = { woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf' };
app.use('/fonts', express.static(FONT_DIR, { setHeaders: function (res) { res.setHeader('Cache-Control', 'public, max-age=86400'); } }));
function cleanCustomFonts(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw 'The imported fonts are not valid.';
  if (list.length > 30) throw 'At most 30 imported fonts.';
  var out = [], seen = {};
  list.forEach(function (f) {
    if (!f || typeof f !== 'object') throw 'An imported font is not valid.';
    var name = String(f.name || '').trim();
    if (!/^[A-Za-z0-9 _-]{1,40}$/.test(name)) throw 'A font name can only have letters, numbers, spaces, - and _ (up to 40).';
    if (seen[name.toLowerCase()]) throw 'Two imported fonts are called "' + name + '".';
    seen[name.toLowerCase()] = 1;
    var src = String(f.src || '').trim(), css = String(f.css || '').trim(), item = { name: name };
    if (src) {
      var local = /^\/fonts\/([A-Za-z0-9_-]{1,80}\.(?:woff2?|ttf|otf))$/.exec(src);
      if (local) {
        // file gone (deleted by hand): drop just this font, don't reject the whole scene.json
        if (!fs.existsSync(path.join(FONT_DIR, local[1]))) { console.log('[scene] font file missing, dropped: ' + src); return; }
      }
      else if (!/^https:\/\/[^\s"'()<>]{1,400}$/i.test(src)) throw 'The address for the font "' + name + '" must start with https://.';
      item.src = src;
    } else if (css) {
      if (!/^https:\/\/[^\s"'()<>]{1,600}$/i.test(css)) throw 'The CSS link for the font "' + name + '" must start with https://.';
      item.css = css;
    } else throw 'The font "' + name + '" has no file or link.';
    out.push(item);
  });
  return out;
}
function cleanUnusedFonts(settings) {
  var used = {};
  (settings.customFonts || []).forEach(function (f) { if (f.src && f.src.indexOf('/fonts/') === 0) used[f.src.slice(7)] = 1; });
  try {
    fs.readdirSync(FONT_DIR).forEach(function (file) {
      if (used[file] || !/\.(woff2?|ttf|otf)$/i.test(file)) return;
      var full = path.join(FONT_DIR, file);
      if (Date.now() - fs.statSync(full).mtimeMs < 60 * 60 * 1000) return; // uploaded in the last hour: maybe not saved yet
      fs.unlinkSync(full);
      console.log('[scene] unused font file deleted: ' + file);
    });
  } catch (e) {}
}
// Upload a font file: POST /api/scene/font?name=My+Font&ext=woff2 with the file as the body.
app.post('/api/scene/font', express.raw({ type: '*/*', limit: '10mb' }), function (req, res) {
  if (!hubAdminOk(req)) return res.status(401).json({ error: adminPassword() ? 'Wrong admin password.' : 'Set a password in admin_panel_secret.json first.' });
  var name = String(req.query.name || '').trim(), ext = String(req.query.ext || '').toLowerCase().replace(/^\./, '');
  if (!/^[A-Za-z0-9 _-]{1,40}$/.test(name)) return res.status(400).json({ error: 'A font name can only have letters, numbers, spaces, - and _ (up to 40).' });
  if (!FONT_TYPES[ext]) return res.status(400).json({ error: 'Pick a .woff2, .woff, .ttf or .otf file.' });
  var buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 100) return res.status(400).json({ error: 'That file is empty or not a font.' });
  // check the file really is a font (its first bytes)
  var magic = buf.slice(0, 4).toString('latin1'), hex = buf.slice(0, 4).toString('hex');
  if (!(magic === 'wOF2' || magic === 'wOFF' || magic === 'OTTO' || magic === 'true' || hex === '00010000')) return res.status(400).json({ error: 'That file is not a font (.woff2, .woff, .ttf or .otf).' });
  var file = name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) + '-' + Date.now().toString(36) + '.' + ext;
  fs.writeFileSync(path.join(FONT_DIR, file), buf);
  console.log('[scene] font imported: ' + file);
  res.json({ ok: true, font: { name: name, src: '/fonts/' + file } });
});
var SCENE_TEXT = ['tabTitle', 'titleBold', 'titleRest', 'liveTag', 'season', 'website', 'host'];
function validDay(s) {
  var m = /^(\d\d)-(\d\d)$/.exec(s || '');
  if (!m) return false;
  var mo = Number(m[1]), d = Number(m[2]);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
}
// Returns the cleaned settings, or an error message.
function cleanScene(o) {
  try { return cleanSceneInner(o); } catch (e) { if (typeof e === 'string') return e; throw e; }
}
function cleanSceneInner(o) {
  if (!o || typeof o !== 'object') return 'No settings were sent.';
  var out = {};
  for (var i = 0; i < SCENE_TEXT.length; i++) {
    var k = SCENE_TEXT[i], v = o[k] === undefined ? SCENE_DEFAULTS[k] : o[k];
    if (typeof v !== 'string') return 'The ' + k + ' must be text.';
    v = v.replace(/[\r\n\t]+/g, ' ').trim();
    if (v.length > 60) return 'The ' + k + ' can be at most 60 characters.';
    out[k] = v;
  }
  var secs = Number(o.tagSeconds === undefined ? SCENE_DEFAULTS.tagSeconds : o.tagSeconds);
  if (!isFinite(secs) || secs < 3 || secs > 120) return 'The tag time must be 3 to 120 seconds.';
  out.tagSeconds = Math.round(secs);
  out.christmas = o.christmas === undefined ? SCENE_DEFAULTS.christmas : o.christmas;
  if (['auto', 'on', 'off'].indexOf(out.christmas) < 0) return 'Christmas must be auto, on or off.';
  out.christmasStart = o.christmasStart === undefined ? SCENE_DEFAULTS.christmasStart : o.christmasStart;
  out.christmasEnd = o.christmasEnd === undefined ? SCENE_DEFAULTS.christmasEnd : o.christmasEnd;
  out.showStreamStats = o.showStreamStats === undefined ? SCENE_DEFAULTS.showStreamStats : o.showStreamStats;
  out.showStreamPc = o.showStreamPc === undefined ? SCENE_DEFAULTS.showStreamPc : o.showStreamPc;
  if (typeof out.showStreamStats !== 'boolean' || typeof out.showStreamPc !== 'boolean') return 'Stream stats and stream PC must be on or off.';
  // stream (video) ID: a bare ID or a pasted youtube link; empty = no stream stats / chat on the scene
  var sid = String(o.streamId === undefined ? SCENE_DEFAULTS.streamId : o.streamId).trim();
  if (sid) { var sm = /(?:v=|youtu[.]be[/]|[/]live[/]|[/]shorts[/]|[/]embed[/])([A-Za-z0-9_-]{11})/.exec(sid); if (sm) sid = sm[1]; }
  if (sid && !/^[A-Za-z0-9_-]{11}$/.test(sid)) return 'The stream ID must be the 11 characters of the video ID (or a youtube link).';
  out.streamId = sid;
  try { out.customFonts = cleanCustomFonts(o.customFonts); } catch (e) { return String(e); }
  out.font = o.font === undefined ? SCENE_DEFAULTS.font : o.font;
  if (typeof out.font !== 'string') return 'Pick a font from the list.';
  // a font that isn't offered any more (or an imported one whose file is gone): back to the default
  if (SCENE_FONTS.indexOf(out.font) < 0 && !out.customFonts.some(function (f) { return f.name === out.font; })) out.font = SCENE_DEFAULTS.font;
  // loading screen
  var lt = o.loadingText === undefined ? SCENE_DEFAULTS.loadingText : o.loadingText, ld = o.loadingDoneText === undefined ? SCENE_DEFAULTS.loadingDoneText : o.loadingDoneText;
  if (typeof lt !== 'string' || typeof ld !== 'string') return 'The loading texts must be text.';
  out.loadingText = lt.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
  out.loadingDoneText = ld.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
  out.loadingSpinner = o.loadingSpinner === undefined ? SCENE_DEFAULTS.loadingSpinner : o.loadingSpinner;
  out.loadingLogo = o.loadingLogo === undefined ? SCENE_DEFAULTS.loadingLogo : o.loadingLogo;
  if (typeof out.loadingSpinner !== 'boolean' || typeof out.loadingLogo !== 'boolean') return 'The loading spinner and logo must be on or off.';
  out.loadingColor = String(o.loadingColor === undefined ? SCENE_DEFAULTS.loadingColor : o.loadingColor).trim();
  if (out.loadingColor && !/^#[0-9a-fA-F]{6}$/.test(out.loadingColor)) return 'The spinner colour must look like #ff2fb0.';
  out.loadingLogoUrl = String(o.loadingLogoUrl === undefined ? SCENE_DEFAULTS.loadingLogoUrl : o.loadingLogoUrl).trim();
  if (out.loadingLogoUrl && !/^(https?:[/][/]|[/])[^\s"'<>()]{1,300}$/.test(out.loadingLogoUrl)) return 'The logo address must start with http(s):// or / and have no spaces.';
  var dim = Number(o.loadingDim === undefined ? SCENE_DEFAULTS.loadingDim : o.loadingDim);
  if (!isFinite(dim) || dim < 0 || dim > 100) return 'The loading background darkness must be 0 to 100.';
  out.loadingDim = Math.round(dim);
  // growth effects
  out.effectsOn = o.effectsOn === undefined ? SCENE_DEFAULTS.effectsOn : o.effectsOn;
  if (typeof out.effectsOn !== 'boolean') return 'Effects must be on or off.';
  var es = Number(o.effectScale === undefined ? SCENE_DEFAULTS.effectScale : o.effectScale);
  if (!isFinite(es) || es < 0.05 || es > 20) return 'The effect difficulty must be between 0.05 and 20.';
  out.effectScale = Math.round(es * 100) / 100;
  out.effects = {};
  var eo = o.effects === undefined ? {} : o.effects;
  if (!eo || typeof eo !== 'object' || Array.isArray(eo)) return 'The effects list is not valid.';
  for (var ei = 0; ei < SCENE_EFFECTS.length; ei++) {
    var ef = SCENE_EFFECTS[ei], ev = eo[ef.id];
    if (!ev || typeof ev !== 'object') continue;
    var item = {};
    if (ev.threshold !== undefined && ev.threshold !== null && ev.threshold !== '' && ef.id !== 'snow') {
      var th = Number(ev.threshold);
      if (!isFinite(th) || th < 0 || th > 1e12 || Math.floor(th) !== th) return 'The start of "' + ef.name + '" must be a whole number from 0 up.';
      if (th !== ef.threshold) item.threshold = th;
    }
    if (ev.enabled === false && ef.canOff) item.enabled = false;
    if (Object.keys(item).length) out.effects[ef.id] = item;
  }
  // style (colours, shapes, what to hide, custom CSS) -- modelled on the Styling / Design settings of lcedit.com/top50
  var so = o.style === undefined ? {} : o.style;
  if (!so || typeof so !== 'object' || Array.isArray(so)) return 'The style settings are not valid.';
  var st = {}, i2;
  for (i2 = 0; i2 < SCENE_STYLE_COLORS.length; i2++) {
    var ck = SCENE_STYLE_COLORS[i2], cv = so[ck];
    if (cv === undefined || cv === null || cv === '') continue;
    if (typeof cv !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(cv)) return 'The colour for "' + ck + '" must look like #ff2fb0.';
    st[ck] = cv.toLowerCase();
  }
  var snum = { cardRadius: [0, 100], imageRadius: [0, 50], cardBorderWidth: [0, 10], bgVideoOpacity: [0, 100], countOffset: [-30, 30] };
  for (var nk in snum) {
    var nv = so[nk];
    if (nv === undefined || nv === null || nv === '') continue;
    nv = Number(nv);
    if (!isFinite(nv) || nv < snum[nk][0] || nv > snum[nk][1]) return '"' + nk + '" must be a number from ' + snum[nk][0] + ' to ' + snum[nk][1] + '.';
    st[nk] = Math.round(nv * 10) / 10;
  }
  var senum = { nameAlign: ['left', 'center', 'right'], countAlign: ['left', 'center', 'right'], countWeight: ['100', '200', '300', '400', '500', '600', '700', '800', '900'] };
  for (var ek in senum) {
    var evv = so[ek];
    if (evv === undefined || evv === null || evv === '') continue;
    evv = String(evv);
    if (senum[ek].indexOf(evv) < 0) return '"' + ek + '" has a value that is not in the list.';
    st[ek] = evv;
  }
  if (so.hide !== undefined) {
    if (!Array.isArray(so.hide)) return 'The hide list is not valid.';
    var hh = so.hide.filter(function (x, ix, arr) { return SCENE_STYLE_HIDE.indexOf(x) >= 0 && arr.indexOf(x) === ix; });
    if (hh.length) st.hide = hh;
  }
  if (so.bgImage) {
    var bi = String(so.bgImage).trim();
    if (!/^(https?:[/][/]|[/])[^\s"'<>()]{1,300}$/.test(bi)) return 'The background picture address must start with http(s):// or / and have no spaces.';
    st.bgImage = bi;
  }
  if (so.bgVideo) {
    var bv = String(so.bgVideo).trim();
    if (!/^(https?:[/][/]|[/])[^\s"'<>()]{1,300}$/.test(bv)) return 'The background video address must start with http(s):// or / and have no spaces.';
    st.bgVideo = bv;
  }
  if (so.customCss) {
    var cc = String(so.customCss);
    if (cc.length > 20000) return 'The custom CSS can be at most 20000 characters.';
    if (/<[/]?\s*style|<[/]?\s*script/i.test(cc)) return 'The custom CSS can only hold CSS (no HTML tags).';
    st.customCss = cc;
  }
  // text: font, size, weight, italic, case and spacing for the name, the count and the rank number
  if (so.text !== undefined) {
    var tx = so.text;
    if (!tx || typeof tx !== 'object' || Array.isArray(tx)) return 'The text settings are not valid.';
    var cleanText = {};
    ['name', 'count', 'rank'].forEach(function (part) {
      var tp = tx[part];
      if (!tp || typeof tp !== 'object') return;
      var tc = {};
      if (tp.font) {
        var fn = String(tp.font).trim();
        if (!/^[A-Za-z0-9 _-]{1,40}$/.test(fn)) throw 'The font for the ' + part + ' can only have letters, numbers, spaces, - and _ (a Google Fonts name or one of your imported fonts).';
        tc.font = fn;
      }
      if (tp.size !== undefined && tp.size !== null && tp.size !== '') {
        var sz = Number(tp.size);
        if (!isFinite(sz) || sz < 30 || sz > 250) throw 'The size of the ' + part + ' must be 30 to 250 %.';
        tc.size = Math.round(sz);
      }
      if (tp.weight) {
        if (['100', '200', '300', '400', '500', '600', '700', '800', '900'].indexOf(String(tp.weight)) < 0) throw 'The weight of the ' + part + ' is not in the list.';
        tc.weight = String(tp.weight);
      }
      if (tp.italic === true) tc.italic = true;
      if (tp.caseMode) {
        if (['upper', 'lower'].indexOf(tp.caseMode) < 0) throw 'The letter case of the ' + part + ' is not in the list.';
        tc.caseMode = tp.caseMode;
      }
      if (tp.spacing !== undefined && tp.spacing !== null && tp.spacing !== '') {
        var sp = Number(tp.spacing);
        if (!isFinite(sp) || sp < -5 || sp > 20) throw 'The letter spacing of the ' + part + ' must be -5 to 20 px.';
        tc.spacing = Math.round(sp * 10) / 10;
      }
      if (Object.keys(tc).length) cleanText[part] = tc;
    });
    if (tx.alsoFast === true) cleanText.alsoFast = true;
    if (Object.keys(cleanText).length) st.text = cleanText;
  }
  out.style = st;
  if (!validDay(out.christmasStart) || !validDay(out.christmasEnd)) return 'The Christmas dates must be real days (MM-DD).';
  return out;
}
var SceneSettings = Object.assign({}, SCENE_DEFAULTS);
(function loadScene() {
  try {
    var c = cleanScene(JSON.parse(fs.readFileSync(SCENE_FILE, 'utf8')));
    if (typeof c === 'object') SceneSettings = c;
    else console.log('[scene] scene.json: ' + c + ' -- using the defaults until it is saved again');
  } catch (e) {
    if (fs.existsSync(SCENE_FILE)) console.log('[scene] scene.json could not be read (' + e.message + ') -- using the defaults');
  }
})();
app.get('/api/scene', function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ settings: SceneSettings, defaults: SCENE_DEFAULTS, effectList: SCENE_EFFECTS, fonts: SCENE_FONTS });
});
app.post('/api/scene', jsonParser, function (req, res) {
  if (!hubAdminOk(req)) return res.status(401).json({ error: adminPassword() ? 'Wrong admin password.' : 'Set a password in admin_panel_secret.json first.' });
  var c = cleanScene(req.body && req.body.settings);
  if (typeof c === 'string') return res.status(400).json({ error: c });
  var tmp = SCENE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2));
  fs.renameSync(tmp, SCENE_FILE);
  SceneSettings = c;
  console.log('[scene] settings saved from admin.html');
  cleanUnusedFonts(c);
  res.json({ ok: true, settings: c });
});


// ---- Profile pictures: /avatar/<channel id> ---------------------------------------------------------
// The pages ask for this when a channel's YouTube picture doesn't load. It answers with the first that works:
//   1. avatars/custom/<channel id>.png (or .jpg/.webp/.gif) -- your own picture, never replaced
//   2. the saved copy in avatars/, if it was saved less than a day ago (it came from the sources below anyway)
//   3. the channel's YouTube picture, fetched by the server
//   4. the picture on the channel's YouTube page (no API key needed)
//   5. banner.yt (its "not found" placeholder is skipped)
//   6. unavatar.io
//   7. the saved copy in avatars/, however old -- the backup when every source above fails
//   8. the default picture: avatars/custom/default.png (or .jpg/.webp/.gif/.svg) if you made one,
//      else a faceless grey person
// Whatever 3-6 find is saved in avatars/ (about 5 KB a channel). Saved pictures of channels that are no
// longer on the board are deleted. FYSC_SAVE_AVATARS=0 turns off the saving in the background.
var AVATAR_DIR = path.join(__dirname, 'avatars');
var AVATAR_CUSTOM_DIR = path.join(AVATAR_DIR, 'custom');
try { fs.mkdirSync(AVATAR_CUSTOM_DIR, { recursive: true }); } catch (e) {}
var AVATAR_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml' };
var AVATAR_DEFAULT_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 128 128'>" +
  "<rect width='128' height='128' fill='#9aa0a6'/>" +
  "<circle cx='64' cy='50' r='24' fill='#e8eaed'/>" +
  "<path d='M18 128c3-28 22-44 46-44s43 16 46 44z' fill='#e8eaed'/></svg>";
var AVATAR_FRESH_MS = 24 * 60 * 60 * 1000;
var AVATAR_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var avatarMiss = {};      // cid -> when every online source last failed (they're tried again after an hour)
var avatarBusy = {};      // cid -> lookup in progress (one at a time per channel)

function avatarCidOk(cid) { return /^UC[\w-]{22}$/.test(cid); }
function findAvatarFile(dir, name, allowSvg) {
  for (var ext in AVATAR_TYPES) {
    if (ext === 'svg' && !allowSvg) continue;
    var f = path.join(dir, name + '.' + ext);
    if (fs.existsSync(f)) return f;
  }
  return null;
}
function sendAvatarFile(res, file, maxAge) {
  res.setHeader('Cache-Control', 'public, max-age=' + maxAge);
  res.type(AVATAR_TYPES[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream');
  res.sendFile(file);
}
function sendDefaultAvatar(res) {
  var own = findAvatarFile(AVATAR_CUSTOM_DIR, 'default', true);
  if (own) return sendAvatarFile(res, own, 300);
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.type('image/svg+xml').send(AVATAR_DEFAULT_SVG);
}
// YouTube serves any size from the same address (=sNNN); 240px is plenty for every page
function avatarSizedUrl(url) { return /yt3\.(ggpht|googleusercontent)\.com/.test(url) ? url.replace(/=s\d+/, '=s240') : url; }
function fetchAvatarImage(url) {
  if (!url) return Promise.resolve(null);
  return axios.get(url, {
    responseType: 'arraybuffer', timeout: 10000, maxContentLength: 1024 * 1024, maxRedirects: 3,
    headers: { 'User-Agent': AVATAR_UA }, validateStatus: function (s) { return s === 200; }
  }).then(function (r) {
    if (String(r.headers['x-banner-status'] || '').toLowerCase() === 'not-found') return null;   // banner.yt's "Y" placeholder
    var type = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    var ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[type];
    if (!ext || !r.data || r.data.byteLength < 100) return null;
    return { ext: ext, data: Buffer.from(r.data) };
  }).catch(function () { return null; });
}
// the og:image on the channel's YouTube page (a made-up or deleted channel has none)
function fetchYouTubePageAvatar(cid) {
  return axios.get('https://www.youtube.com/channel/' + cid, {
    responseType: 'text', timeout: 15000, maxContentLength: 4 * 1024 * 1024, maxRedirects: 3,
    headers: { 'User-Agent': AVATAR_UA, 'Accept-Language': 'en', 'Cookie': 'CONSENT=YES+1; SOCS=CAI' },
    validateStatus: function (s) { return s === 200; }
  }).then(function (r) {
    var m = /<meta property="og:image" content="([^"]+)"/.exec(String(r.data || ''));
    return m && /^https:\/\/yt3\.(ggpht|googleusercontent)\.com\//.test(m[1]) ? fetchAvatarImage(avatarSizedUrl(m[1])) : null;
  }).catch(function () { return null; });
}
// tries the sources one after another, stops at the first picture
function firstAvatar(sources) {
  return sources.reduce(function (p, next) {
    return p.then(function (img) { return img || next(); });
  }, Promise.resolve(null));
}
function saveAvatarFile(cid, img) {
  for (var ext in AVATAR_TYPES) if (ext !== img.ext) { try { fs.unlinkSync(path.join(AVATAR_DIR, cid + '.' + ext)); } catch (e) {} }
  var f = path.join(AVATAR_DIR, cid + '.' + img.ext);
  fs.writeFileSync(f + '.tmp', img.data);
  fs.renameSync(f + '.tmp', f);
  return f;
}
// Looks the picture up online and saves it. onlyYouTube = only YouTube's own sources (the background saver).
// Resolves to the saved file, or null.
function downloadAvatar(cid, onlyYouTube) {
  if (avatarBusy[cid]) return avatarBusy[cid];
  var e = FCData[cid];
  var yt = e && /^https?:\/\//.test(e.cimage || '') ? avatarSizedUrl(e.cimage) : null;
  var sources = [
    function () { return fetchAvatarImage(yt); },
    function () { return fetchYouTubePageAvatar(cid); }
  ];
  if (!onlyYouTube) sources.push(
    function () { return fetchAvatarImage('https://www.banner.yt/' + cid + '/avatar'); },
    function () { return fetchAvatarImage('https://unavatar.io/youtube/' + cid + '?fallback=false'); }
  );
  var p = firstAvatar(sources)
    .then(function (img) {
      if (!img) { if (!onlyYouTube) avatarMiss[cid] = Date.now(); return null; }
      delete avatarMiss[cid];
      try { return saveAvatarFile(cid, img); }
      catch (err) { console.log('[avatars] could not save ' + cid + ': ' + err.message); return null; }
    })
    .finally(function () { delete avatarBusy[cid]; });
  avatarBusy[cid] = p;
  return p;
}

app.get('/avatar/:cid', function (req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  var cid = String(req.params.cid || '').replace(/\.(png|jpe?g|webp|gif|svg)$/i, '');
  if (!avatarCidOk(cid)) return sendDefaultAvatar(res);          // also /avatar/default
  var own = findAvatarFile(AVATAR_CUSTOM_DIR, cid, false);
  if (own) return sendAvatarFile(res, own, 300);
  var saved = findAvatarFile(AVATAR_DIR, cid, false);
  var savedAge = Infinity;
  if (saved) { try { savedAge = Date.now() - fs.statSync(saved).mtimeMs; } catch (e) {} }
  if (saved && savedAge < AVATAR_FRESH_MS) return sendAvatarFile(res, saved, 3600);
  function backup() {                                             // the folder, then the default
    if (res.headersSent) return;
    var f = findAvatarFile(AVATAR_DIR, cid, false);
    if (f) return sendAvatarFile(res, f, 600);
    sendDefaultAvatar(res);
  }
  if (avatarMiss[cid] && Date.now() - avatarMiss[cid] < 60 * 60 * 1000) return backup();
  downloadAvatar(cid, false).then(function (file) {
    if (res.headersSent) return;
    if (file) return sendAvatarFile(res, file, 3600);
    backup();
  });
});

// Saving in the background: one picture every 1.5s, only from YouTube (so a copy exists before YouTube fails).
var avatarQueue = [], avatarQueued = {};
function queueAvatarSave(cid) {
  if (process.env.FYSC_SAVE_AVATARS === '0' || !avatarCidOk(cid) || avatarQueued[cid]) return;
  avatarQueued[cid] = true;
  avatarQueue.push(cid);
}
setInterval(function () {
  var cid = avatarQueue.shift();
  if (!cid) return;
  delete avatarQueued[cid];
  downloadAvatar(cid, true);
}, 1500).unref();
// 30s after the start, then every 6 hours: save the channels that have no copy yet,
// and delete the saved copies of channels that are no longer on the board
function checkSavedAvatars() {
  var have = {};
  var boardLoaded = Object.keys(FCData).length > 0;   // never clean up against an empty board
  try {
    fs.readdirSync(AVATAR_DIR).forEach(function (f) {
      var m = /^(UC[\w-]{22})\.(png|jpe?g|webp|gif)(\.tmp)?$/i.exec(f);
      if (!m) return;
      if (boardLoaded && !FCData[m[1]]) { try { fs.unlinkSync(path.join(AVATAR_DIR, f)); } catch (e) {} return; }
      if (!m[3]) have[m[1]] = true;
    });
  } catch (e) {}
  Object.keys(FCData).forEach(function (cid) {
    var e = FCData[cid];
    if (!have[cid] && e && /^https?:\/\//.test(e.cimage || '')) queueAvatarSave(cid);
  });
}
setTimeout(checkSavedAvatars, 30 * 1000).unref();
setInterval(checkSavedAvatars, 6 * 60 * 60 * 1000).unref();


// Rejects unknown :type before the cooldown runs, so made-up types can't
// bypass it or pile up entries in lastCommandUse.
function requireKnownGainType(req, res, next) {
  var type = String(req.params.type || '').toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(GAIN_COMMANDS, type)) {
    if (!loggedUnknownGainTypes[type] && Object.keys(loggedUnknownGainTypes).length < 200) {
      loggedUnknownGainTypes[type] = true;
      console.log('[gainCommands] rejected unknown type "' + type + '" -- add it to GAIN_COMMANDS if a real Nightbot command uses it.');
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.status(400).send('Unknown command.');
  }
  if (GAIN_MAINTENANCE[type]) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    // 422 for the website (the page shows the text), 200 for Nightbot (it only prints 2xx bodies)
    return res.status(req.fromWeb ? 422 : 200).send('This cmd is in maintenance, try again soon.');
  }
  req.gainType = type;
  next();
}

// Shared check behind gainCooldown/gainCooldownWeb below -- returns the
// seconds still left on cooldown, or null (and records this use) if it's
// clear to proceed.
function checkGainCooldown(req) {
  var cooldownMs = GAIN_COMMANDS[req.gainType].cooldownMs || COMMAND_COOLDOWN_MS;
  var key = req.gainType + ':' + req.params.cid;
  var now = Date.now();
  var last = lastCommandUse[key];
  if (last !== undefined && (now - last) < cooldownMs) {
    return Math.ceil((cooldownMs - (now - last)) / 1000);
  }
  lastCommandUse[key] = now;
  if (GAIN_COMMANDS[req.gainType].cooldownMs) saveGrindBudgetSoon();   // long cooldowns (boost) survive a restart
  return null;
}

// Used by the Nightbot-only /post/:cid/:type/:gain route. Responds 200 (not
// 429) when on cooldown -- Nightbot's $(urlfetch ...) only prints the
// response body into chat on a 2xx status; anything else gets replaced with
// its own generic "Remote Server Returned Code <n>", which hid this message.
function gainCooldown(req, res, next) {
  var waitSec = checkGainCooldown(req);
  if (waitSec !== null) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.status(200).send('Slow down! Try again in ' + waitSec + 's.');
  }
  next();
}

// Same check, but a real 429 -- used by the /web/post routes a website
// could call, since a grind-page UI would branch on response.status === 429
// to show its own "on cooldown" state instead of just printing the text.
function gainCooldownWeb(req, res, next) {
  var waitSec = checkGainCooldown(req);
  if (waitSec !== null) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.status(429).send('Slow down! Try again in ' + waitSec + 's.');
  }
  next();
}

// --- anti-macro for the website grind routes ----------------------------
// A combined cap across ALL command types per channel (see GRIND_RATE_WINDOW_MS / GRIND_RATE_MAX below),
// only on the /web/post routes. There is no human check / captcha while grinding any more -- the captcha
// is for login only. In-memory only, like lastCommandUse.
//
// The cap is shared with the livechat (Nightbot) routes too -- see grindGateChat below. It used to count
// website grinds only, so a channel being ground from chat and the website at the same time got
// both budgets stacked on top of each other.
var GRIND_RATE_WINDOW_MS = 3 * 1000; // the stream PC's setting
var GRIND_RATE_MAX = 1;          // grinds per channel per minute, all types AND sources combined
// times: every grind from chat or website (for the shared cap)
var grindActivity = {}; // cid -> { times: [] }

function getGrindActivity(cid) {
  if (!grindActivity[cid]) grindActivity[cid] = { times: [] };
  return grindActivity[cid];
}

// Seconds until this channel's shared per-minute cap frees up, or null if
// it's under the cap.
function grindCapWaitSec(activity) {
  var now = Date.now();
  var inWindow = activity.times.filter(function (t) { return now - t < GRIND_RATE_WINDOW_MS; });
  if (inWindow.length < GRIND_RATE_MAX) return null;
  return Math.ceil((GRIND_RATE_WINDOW_MS - (now - inWindow[0])) / 1000);
}

function pushGrindTime(list) {
  list.push(Date.now());
  if (list.length > 50) list.shift();
}

// Website boost pause: when a channel's website boost goes through, every OTHER website
// command on that channel is paused for WEB_BOOST_PAUSE_MS. Boost itself is not part of the
// pause -- it keeps its own 2m30s cooldown (GAIN_COMMANDS.boost.cooldownMs). Chat is not
// affected: a channel grinds from chat OR the website, never both (see getGrindMode).
var WEB_BOOST_PAUSE_MS = 10 * 1000;
var webBoostPauseUntil = {}; // cid -> ms timestamp the pause ends (in memory, like lastCommandUse)

// Tags a request as coming from the grinding website (the /web/post routes), so
// applyGainCommand can give the website's boost amount and start the pause.
function markWebGrind(req, res, next) {
  req.fromWeb = true;
  next();
}

// Runs before the cooldown, so a blocked request doesn't use up the
// command's cooldown. 429 = over the per-minute cap.
function grindGate(req, res, next) {
  var activity = getGrindActivity(req.params.cid);
  res.setHeader("Access-Control-Allow-Origin", "*");
  // Grinding method: a channel grinds either from the website or from chat, never both.
  if (getGrindMode(req.params.cid) !== 'website') {
    return res.status(409).send('Website grinding is turned off for this channel (grinding method: chat). Switch the method on the grinding page first.');
  }
  // Paused after a website boost (boost itself is exempt, it has its own 2m30s cooldown).
  var pauseLeftMs = (webBoostPauseUntil[req.params.cid] || 0) - Date.now();
  if (pauseLeftMs > 0 && req.gainType !== 'boost') {
    var pauseSec = Math.ceil(pauseLeftMs / 1000);
    return res.status(429).json({ error: true, kind: 'pause', retryAfterSeconds: pauseSec, message: 'Commands are paused after a boost. Try again in ' + pauseSec + 's.' });
  }
  var budgetWait = grindBudgetBlockedMs(req.params.cid, Date.now());
  if (budgetWait > 0) {   // same JSON shape the grinding page already understands
    return res.status(429).json({ error: true, kind: 'daily', retryAfterSeconds: Math.ceil(budgetWait / 1000), message: grindBudgetMessage(budgetWait) });
  }
  var waitSec = grindCapWaitSec(activity);
  if (waitSec !== null) {
    return res.status(429).send('Too many grinds this minute. Try again in ' + waitSec + 's.');
  }
  next();
}

// Runs after the cooldown passes: records the grind for the shared cap and the daily budget.
function grindRecord(req, res, next) {
  commandLogs.command(req.params.cid, 'web', req);
  grindBudgetCredit(req.params.cid);
  pushGrindTime(getGrindActivity(req.params.cid).times);
  next();
}

// Livechat (Nightbot) side of the shared cap. 200 instead of 429 for the
// same reason as gainCooldown: Nightbot only prints the body on a 2xx.
// Who typed the chat command? Nightbot sends a "Nightbot-User" header with every $(urlfetch), e.g.
// name=...&displayName=...&provider=youtube&providerId=...&userLevel=moderator -- so no YouTube
// lookup is needed. Returns the grind limit (ms) for that person. A request with no usable header
// (not sent by Nightbot, or a timer) gets the stricter mod limit.
function chatGrindLimitMs(req) {
  var level = '';
  try { level = String(new URLSearchParams(String(req.headers['nightbot-user'] || '')).get('userLevel') || '').toLowerCase(); } catch (e) { level = ''; }
  if (!level || level === 'moderator' || level === 'owner') return GRIND_LIMIT_MS;
  return GRIND_LIMIT_CHAT_NONMOD_MS;
}

function grindGateChat(req, res, next) {
  // Grinding method: chat commands only work while the channel is set to "chat". 200, not 4xx, so
  // Nightbot prints the message in chat.
  if (getGrindMode(req.params.cid) !== 'chat') {
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.status(200).send('Chat grinding is turned off for this channel (grinding method: website). Switch it back to chat on the grinding website.');
  }
  var chatLimitMs = chatGrindLimitMs(req);
  var budgetWaitChat = grindBudgetBlockedMs(req.params.cid, Date.now(), chatLimitMs);
  if (budgetWaitChat > 0) {   // 200 so Nightbot prints it in chat
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.status(200).send(grindBudgetMessage(budgetWaitChat, chatLimitMs / 3600000));
  }
  var waitSec = grindCapWaitSec(getGrindActivity(req.params.cid));
  if (waitSec !== null) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.status(200).send('This channel is being grinded too fast (chat or website). Try again in ' + waitSec + 's.');
  }
  next();
}

// Runs after the chat route's cooldown passes, same as grindRecord.
function grindRecordChat(req, res, next) {
  commandLogs.command(req.params.cid, 'chat', req);
  grindBudgetCredit(req.params.cid);
  pushGrindTime(getGrindActivity(req.params.cid).times);
  next();
}

// --- universal daily grind budget: website AND chat share ONE budget per channel -----------------
// A channel may grind at most GRIND_HOURS_PER_DAY hours of "active time" per CALENDAR DAY (default 12;
// 0 turns it off). The day runs 00:00 -> 00:00 in GRIND_RESET_TIMEZONE (default Europe/Amsterdam) and
// at 00:00 everyone is back to the full amount. Nothing counts down in the background: the used time
// only goes up when the channel really sends commands, and it stays exactly where it is while idle.
// Once it is used up nothing works for that channel (website buttons and Nightbot commands alike) until
// 00:00 -- so 12 hours on the website and then 12 more from chat is not possible.
//
// Active time = the time between commands that belong to the same grinding session. The timer only runs
// while commands keep coming: once nobody has sent a command for GRIND_ACTIVE_GAP_SECONDS (default 60 s)
// the person has stopped grinding, the timer stops, that quiet time is NOT counted, and the next command
// starts a new session that credits only GRIND_SESSION_START_MS. (It used to credit up to 5 minutes
// for every command after a break, which is why people hit the limit without grinding all day.)
// Note: someone who only presses boost (one click per 2m30s) is therefore charged a few seconds per
// click, not the 5 minutes in between.
// Saved to grindBudget.json so a restart doesn't hand everyone a fresh budget.
var GRIND_HOURS_PER_DAY = Math.max(0, parseFloat(process.env.GRIND_HOURS_PER_DAY || '12'));
var GRIND_ACTIVE_GAP_MS = Math.max(15 * 1000, parseFloat(process.env.GRIND_ACTIVE_GAP_SECONDS || '60') * 1000);   // never under 15 s: the post-boost pause alone is 10 s
var GRIND_SESSION_START_MS = 5000;
var GRIND_BUDGET_FILE = process.env.GRIND_BUDGET_FILE || path.join(__dirname, 'grindBudget.json');
var GRIND_LIMIT_MS = GRIND_HOURS_PER_DAY * 3600 * 1000;
// Chat (Nightbot) grinding: the limit depends on who typed the command. Chat moderators (and the
// channel owner) use GRIND_HOURS_PER_DAY (12); everyone else gets GRIND_HOURS_CHAT_NONMOD (default 16).
// It is still ONE shared pool per channel (website + chat): a non-mod's command is allowed while the
// channel's used time is under 16h, a mod's while it is under 12h. The website keeps the 12h limit.
// 0 turns the non-mod limit off, and GRIND_HOURS_PER_DAY=0 turns every limit off.
var GRIND_HOURS_CHAT_NONMOD = Math.max(0, parseFloat(process.env.GRIND_HOURS_CHAT_NONMOD || '16'));
var GRIND_LIMIT_CHAT_NONMOD_MS = GRIND_LIMIT_MS ? GRIND_HOURS_CHAT_NONMOD * 3600 * 1000 : 0;

// The "day" the budget resets on: 00:00 in this time zone (an IANA name, e.g. America/New_York or UTC).
var GRIND_RESET_TIMEZONE = process.env.GRIND_RESET_TIMEZONE || 'Europe/Amsterdam';
var grindDayFormat;
try {
  grindDayFormat = new Intl.DateTimeFormat('en-US', { timeZone: GRIND_RESET_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
} catch (e) {
  console.log('[grindBudget] unknown GRIND_RESET_TIMEZONE "' + GRIND_RESET_TIMEZONE + '" (' + e.message + ') -- using UTC instead.');
  GRIND_RESET_TIMEZONE = 'UTC';
  grindDayFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
}
// "2026-11-04": which budget day this moment belongs to
function grindDayKey(now) {
  var p = {};
  grindDayFormat.formatToParts(new Date(now)).forEach(function (x) { p[x.type] = x.value; });
  return p.year + '-' + p.month + '-' + p.day;
}
// ms until the next 00:00 in GRIND_RESET_TIMEZONE (found by search, so 23h/25h daylight-saving days are exact)
function msUntilGrindReset(now) {
  var key = grindDayKey(now);
  var lo = now, hi = now + 26 * 3600 * 1000;   // a day is never longer than 25h
  while (hi - lo > 1000) {
    var mid = Math.floor((lo + hi) / 2);
    if (grindDayKey(mid) === key) lo = mid; else hi = mid;
  }
  return Math.max(1000, hi - now);
}

// cid -> { day: '2026-11-04', usedMs: active ms used that day, lastOk: ms timestamp of the last command }
// (entries from the old rolling-24h format have no "day" and are dropped automatically)
//
// SAVED so a restart never hands anyone their time back: written to GRIND_BUDGET_FILE a couple of seconds
// after every change (atomic: temp file + rename, and the previous good copy is kept as .bak), and flushed
// when the process stops (Ctrl+C, SIGTERM, closing the terminal, a crash). If the main file is ever
// unreadable it falls back to the .bak. The boost cooldown (2m30s) is saved the same way in
// GRIND_COOLDOWN_FILE, so restarting doesn't reset that either.
var GRIND_COOLDOWN_FILE = process.env.GRIND_COOLDOWN_FILE || path.join(__dirname, 'grindCooldowns.json');
var GRIND_SAVE_DELAY_MS = 2000;

function writeJsonAtomic(file, obj) {
  var tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  try { if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak'); } catch (e) { /* the .bak is best effort */ }
  fs.renameSync(tmp, file);
}
// the file, or its .bak if the file is missing/corrupt; {} (and a log line saying why) if neither works
function readJsonWithBackup(file, label) {
  var problems = [];
  var names = [file, file + '.bak'];
  for (var i = 0; i < names.length; i++) {
    try {
      var data = JSON.parse(fs.readFileSync(names[i], 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        if (i === 1) console.log('[' + label + '] ' + file + ' was unreadable (' + problems.join('; ') + ') -- restored from ' + names[i]);
        return data;
      }
      problems.push(names[i] + ': not a JSON object');
    } catch (e) {
      problems.push(path.basename(names[i]) + ': ' + (e.code === 'ENOENT' ? 'not found' : e.message));
    }
  }
  console.log('[' + label + '] starting empty -- nothing could be loaded from ' + file + ' (' + problems.join('; ') + ')');
  return {};
}

var GrindBudget = readJsonWithBackup(GRIND_BUDGET_FILE, 'grindBudget');
console.log('[grindBudget] loaded ' + Object.keys(GrindBudget).length + ' channel record(s) from ' + GRIND_BUDGET_FILE);

// Long cooldowns (boost's 2m30s) that are still running are restored into lastCommandUse.
(function restoreGrindCooldowns() {
  var saved = readJsonWithBackup(GRIND_COOLDOWN_FILE, 'grindCooldowns');
  var now = Date.now(), n = 0;
  Object.keys(saved).forEach(function (key) {
    var type = key.slice(0, key.indexOf(':'));
    var def = Object.prototype.hasOwnProperty.call(GAIN_COMMANDS, type) ? GAIN_COMMANDS[type] : null;
    var last = Number(saved[key]);
    if (def && def.cooldownMs && Number.isFinite(last) && last <= now && now - last < def.cooldownMs) { lastCommandUse[key] = last; n++; }
  });
  if (n) console.log('[grindCooldowns] restored ' + n + ' running cooldown(s)');
})();
function runningLongCooldowns() {
  var now = Date.now(), out = {};
  Object.keys(lastCommandUse).forEach(function (key) {
    var i = key.indexOf(':');
    var type = i > 0 ? key.slice(0, i) : '';
    var def = Object.prototype.hasOwnProperty.call(GAIN_COMMANDS, type) ? GAIN_COMMANDS[type] : null;
    if (def && def.cooldownMs && now - lastCommandUse[key] < def.cooldownMs) out[key] = lastCommandUse[key];
  });
  return out;
}

var grindStateDirty = false;
var grindBudgetSaveTimer = null;
function saveGrindBudgetNow() {
  grindStateDirty = false;
  try { writeJsonAtomic(GRIND_BUDGET_FILE, GrindBudget); }
  catch (err) { grindStateDirty = true; console.log('[grindBudget] failed to save: ' + err.message); }
  try { writeJsonAtomic(GRIND_COOLDOWN_FILE, runningLongCooldowns()); }
  catch (err) { grindStateDirty = true; console.log('[grindCooldowns] failed to save: ' + err.message); }
}
function saveGrindBudgetSoon() {
  grindStateDirty = true;
  if (grindBudgetSaveTimer) return;
  grindBudgetSaveTimer = setTimeout(function () { grindBudgetSaveTimer = null; if (grindStateDirty) saveGrindBudgetNow(); }, GRIND_SAVE_DELAY_MS);
  if (grindBudgetSaveTimer.unref) grindBudgetSaveTimer.unref();
}
function flushGrindBudget() { if (grindStateDirty) saveGrindBudgetNow(); }
process.on('exit', flushGrindBudget);   // runs for process.exit(), including the Ctrl+C/SIGTERM and crash handlers above
// Closing the terminal window (SIGHUP, or SIGBREAK on Windows) used to stop the server without saving.
['SIGHUP', 'SIGBREAK'].forEach(function (sig) {
  try { process.on(sig, function () { flushGrindBudget(); process.exit(0); }); } catch (e) { /* signal not supported on this OS */ }
});

// this channel's record for TODAY, or null (a record from an earlier day is thrown away: new day, full budget)
function grindBudgetToday(cid, now) {
  var st = GrindBudget[cid];
  if (!st) return null;
  if (st.day !== grindDayKey(now) || !Number.isFinite(st.usedMs)) { delete GrindBudget[cid]; return null; }
  return st;
}
// ms until this channel has budget again (0 = it has budget now). That is always the next 00:00.
// limitMs defaults to the normal limit; chat passes the limit for the person who typed the command.
function grindBudgetBlockedMs(cid, now, limitMs) {
  if (limitMs === undefined) limitMs = GRIND_LIMIT_MS;
  if (!limitMs) return 0;
  var st = grindBudgetToday(cid, now);
  if (!st || st.usedMs < limitMs) return 0;
  return msUntilGrindReset(now);
}
// called for every command that passed its gates, from the website OR from chat
function grindBudgetCredit(cid, now) {
  if (!GRIND_LIMIT_MS) return;
  if (now === undefined) now = Date.now();
  var st = grindBudgetToday(cid, now);
  if (!st) st = GrindBudget[cid] = { day: grindDayKey(now), usedMs: 0, lastOk: 0 };
  var gap = st.lastOk ? Math.max(0, now - st.lastOk) : Infinity;
  st.usedMs += gap <= GRIND_ACTIVE_GAP_MS ? gap : GRIND_SESSION_START_MS;   // same session: the time since the last command; after a break: just the start credit
  st.lastOk = now;
  saveGrindBudgetSoon();
}
function grindBudgetDurText(ms) {
  var m = Math.ceil(ms / 60000);
  return m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm' : m + 'm';
}
function grindBudgetMessage(blockedMs, hours) {
  if (hours === undefined) hours = GRIND_HOURS_PER_DAY;
  return 'Daily grind limit reached (' + hours + ' hours per day, chat or website). It resets at 00:00 ' + GRIND_RESET_TIMEZONE + ', in ' + grindBudgetDurText(blockedMs) + '.';
}
setInterval(function () {   // forget channels whose record is from an earlier day
  var now = Date.now();
  for (var cid in GrindBudget) grindBudgetToday(cid, now);
}, 10 * 60 * 1000).unref();

// What a channel's grind budget looks like right now (shared by the endpoints below).
// locked = used up its time and waiting out the lock; unlocksInMs = rest of that lock.
function grindBudgetInfo(cid, now) {
  var st = grindBudgetToday(cid, now);
  var used = st ? st.usedMs : 0;
  var modLimit = GRIND_LIMIT_MS, nonModLimit = GRIND_LIMIT_CHAT_NONMOD_MS;
  var blockedMs = grindBudgetBlockedMs(cid, now);
  var nonModBlockedMs = nonModLimit ? grindBudgetBlockedMs(cid, now, nonModLimit) : 0;
  return {
    usedMs: used,
    usedText: grindBudgetDurText(used),
    limitMs: modLimit,
    remainingMs: modLimit ? Math.max(0, modLimit - used) : null,
    remainingText: modLimit ? grindBudgetDurText(Math.max(0, modLimit - used)) : 'no limit',
    remainingChatNonModMs: nonModLimit ? Math.max(0, nonModLimit - used) : null,
    remainingChatNonModText: nonModLimit ? grindBudgetDurText(Math.max(0, nonModLimit - used)) : 'no limit',
    locked: blockedMs > 0,
    unlocksInMs: blockedMs > 0 ? blockedMs : null,
    unlocksInText: blockedMs > 0 ? grindBudgetDurText(blockedMs) : null,
    chatNonModLocked: nonModBlockedMs > 0
  };
}

// Public, read-only: how much grind time a channel has used / has left (the grinding page shows it).
app.get('/grind-budget/:cid', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  var now = Date.now();
  var info = grindBudgetInfo(req.params.cid, now);
  return res.json({
    limitMs: GRIND_LIMIT_MS, usedMs: info.usedMs,
    remainingMs: info.remainingMs,
    blockedForMs: info.locked ? info.unlocksInMs : 0,
    locked: info.locked,
    resetsInMs: msUntilGrindReset(now), resetTimezone: GRIND_RESET_TIMEZONE
  });
});

// Public, read-only: EVERY channel's grind time left, in one list.
//   /grind-budget-all              -> JSON (channels sorted by least time left)
//   /grind-budget-all?format=text  -> plain, human-readable table (open it in a browser)
// Two limits are shown per channel because they are the same pool with two ceilings:
//   website / chat mods + owner: GRIND_HOURS_PER_DAY (12h)   |   chat non-mods: GRIND_HOURS_CHAT_NONMOD (16h)
// A channel with no commands yet shows the full amount. hasAccount = it has set a password on the grinding website.
app.get('/grind-budget-all', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  var now = Date.now();
  var modLimit = GRIND_LIMIT_MS;
  var nonModLimit = GRIND_LIMIT_CHAT_NONMOD_MS;
  var rows = [];
  for (var cid in FCData) {
    var e = FCData[cid];
    if (!e || !e.cid) continue;
    var info = grindBudgetInfo(cid, now);
    info.cid = cid;
    info.name = String(effectChannelName(e) || cid);
    info.cimage = e.cimage || null;
    info.grindMode = getGrindMode(cid);
    info.hasAccount = !!ChannelAuth[cid];
    rows.push(info);
  }
  rows.sort(function (a, b) {
    if (a.locked !== b.locked) return a.locked ? -1 : 1;                       // locked channels first, soonest to unlock on top
    if (a.locked) return a.unlocksInMs - b.unlocksInMs;
    var ar = a.remainingMs === null ? Infinity : a.remainingMs, br = b.remainingMs === null ? Infinity : b.remainingMs;
    return (ar - br) || a.name.localeCompare(b.name);
  });
  var summary = {
    limitHoursWebsiteAndChatMods: GRIND_HOURS_PER_DAY,
    limitHoursChatNonMods: modLimit ? GRIND_HOURS_CHAT_NONMOD : 0,
    resetsInMs: msUntilGrindReset(now), resetsInText: grindBudgetDurText(msUntilGrindReset(now)),
    resetTimezone: GRIND_RESET_TIMEZONE,
    channels: rows.length,
    channelsWithAccount: rows.filter(function (r) { return r.hasAccount; }).length,
    channelsLocked: rows.filter(function (r) { return r.locked; }).length
  };
  if (String(req.query.format || '').toLowerCase() === 'text') {
    var lines = [];
    lines.push('Grind time left (website + chat share one pool per channel)');
    lines.push('Limit: ' + (modLimit ? GRIND_HOURS_PER_DAY + 'h for the website and chat mods/owner, ' + GRIND_HOURS_CHAT_NONMOD + 'h for regular chat viewers' : 'none (limits are turned off)'));
    lines.push('Resets at 00:00 ' + GRIND_RESET_TIMEZONE + ' (in ' + summary.resetsInText + ').  ' + summary.channelsLocked + ' of ' + summary.channels + ' channels are out of time.');
    lines.push('');
    rows.forEach(function (r) {
      lines.push(r.name + '  [' + r.grindMode + (r.hasAccount ? ', account' : ', no account') + ']  used ' + r.usedText + ' | ' +
        (r.locked ? 'OUT OF TIME, grind again in ' + r.unlocksInText : r.remainingText + ' left (website + mods)') +
        ' | ' + r.remainingChatNonModText + ' left (chat non-mods)');
    });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.send(lines.join('\n'));
  }
  return res.json({ summary: summary, channels: rows });
});

// The page: https://<api>/grind-time-limit
// Lists the channels that have an account on the grinding website (set a password): grind time used/left,
// and for locked ones a live countdown to when they can grind again. A checkbox shows the other channels too.
// Reads /grind-budget-all every 10s; countdowns tick locally in between.
var GRIND_LIMIT_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Grind limit - time left</title>
<style>
  :root{color-scheme:dark;--bg:#0f1115;--card:#181b22;--line:#262b36;--text:#e8eaf0;--mute:#8b93a7;--ok:#3ecf8e;--warn:#f5b84b;--bad:#ff6b6b}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  main{max-width:980px;margin:0 auto;padding:20px 16px 48px}
  h1{font-size:22px;margin:0 0 4px}
  .sub{color:var(--mute);margin:0 0 16px}
  .bar{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center;margin-bottom:14px}
  .bar input[type=search]{flex:1 1 200px;min-width:0;background:var(--card);border:1px solid var(--line);border-radius:8px;color:var(--text);padding:8px 10px;font:inherit}
  .bar label{color:var(--mute);display:flex;gap:6px;align-items:center;cursor:pointer}
  .stats{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}
  .stat{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 12px;color:var(--mute)}
  .stat b{color:var(--text)}
  .row{display:grid;grid-template-columns:40px 1fr minmax(140px,220px) 120px;gap:12px;align-items:center;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:8px}
  .av{width:40px;height:40px;border-radius:50%;background:var(--line);object-fit:cover}
  .nm{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .meta{color:var(--mute);font-size:13px}
  .track{height:8px;border-radius:99px;background:var(--line);overflow:hidden;margin-bottom:4px}
  .fill{height:100%;border-radius:99px;background:var(--ok)}
  .fill.mid{background:var(--warn)}.fill.hi{background:var(--bad)}
  .left{font-size:13px;color:var(--mute)}
  .badge{justify-self:end;font-size:12px;font-weight:600;padding:4px 10px;border-radius:99px;border:1px solid var(--line);white-space:nowrap}
  .badge.locked{color:var(--bad);border-color:var(--bad);font-variant-numeric:tabular-nums}
  .badge.free{color:var(--ok);border-color:var(--ok)}
  .empty{color:var(--mute);text-align:center;padding:32px 0}
  @media(max-width:640px){.row{grid-template-columns:40px 1fr;}.row .bw,.row .badge{grid-column:1 / -1;justify-self:stretch;text-align:center}}
</style></head><body><main>
  <h1>Grind limit - time left</h1>
  <p class="sub" id="sub">Loading...</p>
  <div class="bar">
    <input type="search" id="q" placeholder="Search a channel...">
    <label><input type="checkbox" id="all"> Only channels with an account</label>
  </div>
  <div class="stats" id="stats"></div>
  <div id="list"></div>
</main>
<script>
(function(){
  var data=null, fetchedAt=0;
  var q=document.getElementById('q'), all=document.getElementById('all');
  function dur(ms){var s=Math.max(0,Math.ceil(ms/1000)),h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;
    return h?h+'h '+String(m).padStart(2,'0')+'m '+String(x).padStart(2,'0')+'s':m+'m '+String(x).padStart(2,'0')+'s';}
  function mins(ms){var m=Math.ceil(ms/60000);return m>=60?Math.floor(m/60)+'h '+(m%60)+'m':m+'m';}
  function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!==undefined)e.textContent=x;return e;}
  function render(){
    if(!data)return;
    var s=data.summary, elapsed=Date.now()-fetchedAt, term=q.value.trim().toLowerCase(), onlyAcc=all.checked;
    document.getElementById('sub').textContent='Each channel can grind '+s.limitHoursWebsiteAndChatMods+'h (website and chat mods), '+s.limitHoursChatNonMods+'h for regular chat viewers. When the time is used up the channel is locked until 00:00 ('+s.resetTimezone+'), when everyone starts again with the full amount. Resets in '+dur(s.resetsInMs-elapsed)+'.';
    var rows=data.channels.filter(function(r){return (!onlyAcc||r.hasAccount)&&(!term||r.name.toLowerCase().indexOf(term)!==-1);});
    var st=document.getElementById('stats');st.textContent='';
    [['Channels',s.channels],['With account',s.channelsWithAccount],['Out of time',s.channelsLocked],['Shown',rows.length]].forEach(function(p){
      var d=el('div','stat',p[0]+': ');d.appendChild(el('b','',p[1]));st.appendChild(d);});
    var list=document.getElementById('list');list.textContent='';
    if(!rows.length){list.appendChild(el('div','empty','No channels to show.'));return;}
    rows.forEach(function(r){
      var row=el('div','row');
      var av=el('img','av');av.alt='';if(r.cimage)av.src=r.cimage;row.appendChild(av);
      var mid=el('div');mid.appendChild(el('div','nm',r.name));
      mid.appendChild(el('div','meta',(r.hasAccount?'Account':'No account')+' - grinding via '+r.grindMode));row.appendChild(mid);
      var bw=el('div','bw');
      var pct=r.limitMs?Math.min(100,r.usedMs/r.limitMs*100):0;
      var tr=el('div','track'),fl=el('div','fill'+(pct>=90?' hi':pct>=60?' mid':''));fl.style.width=pct+'%';tr.appendChild(fl);bw.appendChild(tr);
      bw.appendChild(el('div','left',r.locked?'Used '+r.usedText:'Used '+r.usedText+' - '+r.remainingText+' left'));row.appendChild(bw);
      var left=r.locked?r.unlocksInMs-elapsed:0;
      var b;
      if(r.locked&&left>0){b=el('div','badge locked','Locked '+dur(left));b.dataset.end=String(fetchedAt+r.unlocksInMs);}
      else{b=el('div','badge free','Can grind');}
      row.appendChild(b);list.appendChild(row);
    });
  }
  function tick(){document.querySelectorAll('.badge.locked').forEach(function(b){
    var left=Number(b.dataset.end)-Date.now();
    if(left<=0){load();return;}
    b.textContent='Locked '+dur(left);});}
  function load(){
    fetch('/grind-budget-all',{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){data=j;fetchedAt=Date.now();render();}).catch(function(){});
  }
  q.addEventListener('input',render);all.addEventListener('change',render);
  load();setInterval(load,10000);setInterval(tick,1000);
})();
</script></body></html>`;
app.get('/grind-time-limit', function (req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.type('html').send(GRIND_LIMIT_PAGE);
});

// --- grinding method: "chat" (Nightbot commands) or "website" (the grinding page), per channel ---
// Default is chat. It lives on the channel's login record in channelAuth.json, so it survives restarts.
// A channel with no login yet can't use the website anyway, so it is simply "chat".
function getGrindMode(cid) {
  var rec = ChannelAuth[cid];
  return rec && rec.grindMode === 'website' ? 'website' : 'chat';
}

// Public, read-only: the grinding page asks which method a channel is on.
app.get('/grind-mode/:cid', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  return res.json({ mode: getGrindMode(req.params.cid) });
});

// Sets (or, with no valid `wanted`, flips) a channel's grinding method and saves it. Shared by the
// website button (POST /web/grind-mode/:cid) and the chat command (!switch -> GET /switch/:cid), so both
// do exactly the same thing. The caller has already checked the channel has a login (ChannelAuth record).
// Returns the new mode.
function switchGrindMode(cid, wanted) {
  var next = (wanted === 'chat' || wanted === 'website') ? wanted : (getGrindMode(cid) === 'chat' ? 'website' : 'chat');
  ChannelAuth[cid].grindMode = next;
  saveChannelAuth();
  lastGrindModeSwitch[cid] = Date.now();
  console.log('[grindMode] ' + cid + ' -> ' + next);
  return next;
}

// Website: needs this channel's login. Body {mode: 'chat'|'website'} sets it; no body flips it.
var lastGrindModeSwitch = {};
app.post('/web/grind-mode/:cid', jsonParser, requireChannelAuth, function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var cid = req.params.cid;
  var now = Date.now();
  if (lastGrindModeSwitch[cid] && now - lastGrindModeSwitch[cid] < 1000) {
    return res.status(429).send('Slow down! Try again in 1s.');
  }
  return res.json({ mode: switchGrindMode(cid, req.body && req.body.mode) });   // requireChannelAuth already checked the record exists
});

// Chat: the !switch Nightbot command. Does what the website's grinding-method button does, from chat:
// flips the channel between "chat" and "website" grinding (or sets it: !switch website / !switch chat).
// A channel is the YouTube channel of whoever types the command -- the same as every other grind command
// ($(userid) is the chatter's channel id) -- so you switch your OWN channel, exactly like the website, where
// you log in as your channel. No mod/owner check. Always answers 200 with plain text, so Nightbot prints it.
// Nightbot command:
//   $(urlfetch https://<api>/switch/$(userid)?key=<command key>)
// (optionally add &to=$(querystring) for !switch chat / !switch website)
// If the id in the URL isn't a channel on the board (e.g. a variable Nightbot didn't fill in), the chatter's
// own YouTube id from the Nightbot-User header is used instead.
app.get(['/switch', '/switch/:cid'], requireCommandKey, function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var cid = req.params.cid;
  if (!cid || !FCData[cid]) {
    var typer = parseNightbotHeader(req.headers['nightbot-user']);
    if (typer.provider === 'youtube' && typer.providerId && FCData[typer.providerId]) cid = typer.providerId;
  }
  if (!cid || !FCData[cid]) return res.send("This channel isn't registered yet -- !add first.");
  if (!ChannelAuth[cid]) return res.send('Set a password for this channel on the grinding website first -- until then it grinds from chat only.');

  var now = Date.now();
  if (lastGrindModeSwitch[cid] && now - lastGrindModeSwitch[cid] < 1000) {
    return res.send('Slow down! Try again in 1s.');
  }
  var typed = typeof req.query.to === 'string' ? req.query.to.trim().toLowerCase() : '';
  if (typed && typed !== 'chat' && typed !== 'website') return res.send('type !switch to flip the grinding method, or !switch chat / !switch website.');
  if (typed && typed === getGrindMode(cid)) return res.send('the grinding method is already: ' + typed);
  return res.send('you switched grinding method to: ' + switchGrindMode(cid, typed));
});

function applyGainCommand(u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var channel = FCData[u.params.cid];
  if (!channel) return res.send('You are not in the system yet...');
  if (!Number.isFinite(channel.estSubGain)) channel.estSubGain = 0; // heal entries already broken by NaN
  var cmd = GAIN_COMMANDS[u.gainType];

  // Website collab: the page sends { type: 'collab', to: <channel id> }. Both channels get the same
  // amount; 422 (not 429) for "can't do that", so the page shows the text without locking buttons.
  if (u.fromWeb && u.gainType === 'collab') {
    var collabTarget = findCollabTarget(u.body && u.body.to);
    if (!collabTarget) return res.status(422).send('Pick a channel to collab with first.');
    var collab = runCollab(u.params.cid, collabTarget);
    if (collab.error) return res.status(422).send(collab.error);
    return res.json({ msg: 'posted: collab', gain: collab.amount, with: effectChannelName(collab.target), withCid: collab.target.cid });
  }

  // Disstrack music video: it disses the channel picked on the website (the
  // page sends { type: 'disstrack music video', to: <channel id or name> }),
  // which loses DISSTRACK_LOSS_MIN..MAX subs -- same as !disstrack in chat,
  // sharing its 30-minute cooldown. It doesn't add subs to the poster.
  if (u.gainType === 'disstrack music video') {
    // Chat has its own command that takes a channel name.
    if (!u.fromWeb) return res.send('To diss a channel, type !disstrack followed by its name, e.g. !disstrack YouTube Statistics');
    var dissTarget = findCollabTarget(u.body && u.body.to);
    if (!dissTarget) return res.status(422).send('Pick a channel to diss first.');
    var diss = runDisstrack(u.params.cid, dissTarget);
    if (diss.error) return res.status(422).send(diss.error);
    return res.json({ msg: 'posted: disstrack music video', loss: diss.amount, target: effectChannelName(diss.target), targetCid: diss.target.cid });
  }

  // Website requests use webGain when a command has one (boost); chat always uses gain.
  // A website boost lands between webMin and webGain (100k to 1M), every other command 0 to its gain.
  var maxGain = (u.fromWeb && cmd.webGain) ? cmd.webGain : cmd.gain;
  var minGain = (u.fromWeb && cmd.webGain && cmd.webMin) ? cmd.webMin : 0;
  var gained = minGain ? random(minGain, maxGain + 1) : random(0, maxGain);   // 0..max unchanged for everything else
  // 'Exact' commands (commands.html) give precisely what they say in chat, no random range. Website boosts keep their own webMin..webGain range.
  if (cmd.exact && !u.fromWeb) gained = maxGain;
  channel.estSubGain += gained;
  channel.lastGrindAt = Date.now();   // grinding resets the idle clock (even a 0 roll)
  channel.expiresNowMax = false;
  if (u.fromWeb && u.gainType === 'boost') {
    webBoostPauseUntil[u.params.cid] = Date.now() + WEB_BOOST_PAUSE_MS;
    // the page shows this at the top ("Boost gained +123,456")
    return res.json({ msg: 'posted: boost', gain: gained });
  }
  var replyText = String(cmd.reply || 'posted: {type}');
  return res.send(replyText.split('{type}').join(u.gainType).split('{gain}').join(gained.toLocaleString('en-US')));
}

app.get('/post/:cid/:type/:gain', requireCommandKey, requireKnownGainType, grindGateChat, gainCooldown, grindRecordChat, applyGainCommand);
// The same without a value: /post/<cid>/ad/?key=... (or /post/<cid>/ad?key=...). Whatever value a Nightbot
// command puts after the type is ignored anyway -- the amount always comes from GAIN_COMMANDS.
app.get('/post/:cid/:type', requireCommandKey, requireKnownGainType, grindGateChat, gainCooldown, grindRecordChat, applyGainCommand);

// Same as /post/:cid/:type/:gain above, but requires a login token for this
// specific cid (see requireChannelAuth) -- this is the one the website
// calls. Response text/shape matches the legacy route (same "not in the
// system"/429 handling the front-end already expects either way).
app.get('/web/post/:cid/:type/:gain', requireChannelAuth, markWebGrind, requireKnownGainType, grindGate, gainCooldownWeb, grindRecord, applyGainCommand);

// Same effect as the GET route above, but takes :type in a JSON body
// instead of the URL -- keeps the command type (and the amount it adds)
// out of the request URL, so a casual look at a browser's Network tab
// only shows the channel id, not e.g. ".../boost/50000" spelled out in
// the request itself. Mirrors the same fix made on fysca_devasset after
// a report that this was visible from fyscchannels' grinding page. No
// client in this project's own views calls /web/post today, but the
// route is added here too in case something external does.
app.post('/web/post/:cid', jsonParser, requireChannelAuth, markWebGrind, function (req, res, next) {
  req.params.type = req.body && req.body.type;
  next();
}, requireKnownGainType, grindGate, gainCooldownWeb, grindRecord, applyGainCommand);


app.get('/postNewShort/:cid', requireCommandKey, grindGateChat, cooldownFor('postNewShort', 200), grindRecordChat, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].estSubGain += random(0, 113400);   // -30% (was 162000)

    FCData[u.params.cid].expiresNowMax = false;
    return res.send('posted a new short!');
    } else {

        return res.send('You are not in the system yet...');

    }
})

app.get('/insaneboost/:cid', requireCommandKey, cooldownFor('insaneboost'), function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].estSubGain += random(8000000000500, 8000000000500);

    FCData[u.params.cid].expiresNowMax = false;
    return res.send('mega boosted done.');
    } else {

        return res.send('You are not in the system yet...');

    }
})


// Sets a channel's growth to an exact value (admin.html's "Set growth").
// Its secretCode check had been commented out, so anyone could set any
// channel's growth to anything from the browser console -- including
// garbage that parseInt turned into NaN, which saves as null and breaks
// that channel's counts. Admin-only again, and only accepts a real number.
app.post('/api/public/fakecounts/postSubGain', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!isAdminSecret(u.body.secretCode)) return res.status(403).send('wtf');
  var channel = FCData[u.body.cid];
  if (!channel) return res.status(404).json({ msg: 'Channel not found.' });
  if (u.body.setGain != "auto") {
    var subGain = Number(String(u.body.subGain).replace(/[,\s]/g, ''));
    if (!Number.isFinite(subGain)) return res.status(400).json({ msg: 'subGain must be a number.' });
    channel.estSubGain = Math.trunc(subGain);
    channel._lastGainSeen = channel.estSubGain;   // an admin's value, not a gain: the growth audit leaves it alone
    channel.expiresNow = false;
  }
  return res.json({ msg: "OK.", result: channel.estSubGain });
})
app.post('/est/tiktok/postNewChannel', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    if(!TikTokData[u.body.cid]) {
      TikTokData[u.body.cid] = {"cid":u.body.cid,"ttName":u.body.ttname,"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
    }
    return res.json({msg:"OK.", result: Data[u.body.cid]});

  } else {

    return res.send('wtf');

  }
})
app.post('/est/roblox_items/newItem', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    if(!ItemData[u.body.assetId]) {
      ItemData[u.body.assetId] = {"cid":u.body.assetId,"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3,"estSubGain":0,"cimage":u.body.aimage, "lastPublished":new Date(u.body.assetTime).getTime()};
    }
    return res.json({msg:"OK.", result: ItemData[u.body.assetId]});

  } else {

    return res.send('wtf');

  }
})
// --- Random effect event --------------------------------------------------
// Event-only (off until turned on from admin.html's Random Effects card).
// While on, every EFFECT_ROLL_INTERVAL_MS a random effect is rolled: a growth
// boost for a while (2X/3X either every channel or one random channel from
// the chart, the rest one random channel), an instant audit gain or loss, or
// nothing. The chart
// (fysc3_testing.html) polls /effectEvent to show the popup and boosted
// channels; views/liliana/effect_countdown.html shows the countdown and
// running boosts as its own OBS source.
//
// In memory only, like lastCommandUse: a server restart ends the event and
// any running boosts.
var EFFECT_ROLL_INTERVAL_MS = 30 * 60 * 1000;
// weight = relative odds. mult = growth multiplier while it lasts (applied in
// startCalcAvgSubs, so grind commands get boosted too -- they raise the
// growth rate that tick runs on). allChannels = the boost hits every channel
// instead of one random one. cooldownRolls = how many rolls after this one
// can't land the same effect again (a blocked effect just isn't in the
// draw, so the roll lands on something else). audit = +1 gain / -1 loss.
var EFFECT_TYPES = {
  boost5x:    { weight: 8,  mult: 5,   durationMs: 5 * 60 * 1000 },
  boost3xAll: { weight: 6,  mult: 3,   durationMs: 2 * 60 * 1000,  allChannels: true, cooldownRolls: 1 },
  boost3x:    { weight: 6,  mult: 3,   durationMs: 30 * 60 * 1000, cooldownRolls: 1 },
  boost2xAll: { weight: 9,  mult: 2,   durationMs: 2 * 60 * 1000,  allChannels: true, cooldownRolls: 1 },
  boost2x:    { weight: 9,  mult: 2,   durationMs: 30 * 60 * 1000, cooldownRolls: 1 },
  boost05x:  { weight: 14, mult: 0.5, durationMs: 30 * 60 * 1000 },
  auditGain: { weight: 16, audit: 1 },
  auditLoss: { weight: 14, audit: -1 },
  nothing:   { weight: 18 }
};
// Audit sizes, in subscribers.
var AUDIT_GAIN_MIN = 2000;
var AUDIT_GAIN_MAX = 20000;
var AUDIT_LOSS_MIN = 2000;
var AUDIT_LOSS_MAX = 50000;
// Only channels actually on the chart can be picked: its top 50, minus the
// names it hides. Keep in sync with `excluded`/howManyChans in
// views/liliana/fysc3_testing.html.
var EFFECT_POOL_SIZE = 50;
var EFFECT_EXCLUDED_NAMES = ['RyanTheYT', 'YouTube Movies', 'Gaming', 'Music', 'Jarold', 'Orestas', 'Alex YT'];

// boosts: cid -> { type, mult, until, cname, cimage } (one per channel; a new
// boost on the same channel replaces the old one). An all-channels boost is
// stored under ALL_CHANNELS_KEY.
var ALL_CHANNELS_KEY = '*';
// cooldowns: effect type -> rolls left before it can come up again.
global.effectEvent = { enabled: false, nextRollAt: null, lastRoll: null, boosts: {}, cooldowns: {} };

// A channel's own boost and an all-channels boost stack (multiply), e.g. its
// own 5X during an all-channels 2X runs at 10X.
function effectBoostMultiplier(cid) {
  var now = Date.now();
  var mult = 1;
  [global.effectEvent.boosts[cid], global.effectEvent.boosts[ALL_CHANNELS_KEY]].forEach(function (boost) {
    if (boost && now < boost.until) mult *= boost.mult;
  });
  return mult;
}

// Same name the chart shows (see /top50_youtube_hexzd/live).
function effectChannelName(e) {
  return (e.cid.length == 24 && e.renamedTo) ? e.renamedTo : e.cname;
}

function pickEffectChannel() {
  var pool = Object.values(FCData)
    .filter(function (e) {
      return e && e.cid && typeof e.apiSubCount === 'number'
        && Number.isFinite(e.subscriberCountRealEst)
        && EFFECT_EXCLUDED_NAMES.indexOf(effectChannelName(e)) === -1;
    })
    .sort(function (a, b) {
      return Math.round(b.subscriberCountRealEst) - Math.round(a.subscriberCountRealEst);
    })
    .slice(0, EFFECT_POOL_SIZE);
  return pool.length ? pool[random(0, pool.length)] : null;
}

function pickEffectType() {
  var cooldowns = global.effectEvent.cooldowns;
  var types = Object.keys(EFFECT_TYPES).filter(function (t) { return !(cooldowns[t] > 0); });
  var total = types.reduce(function (sum, t) { return sum + EFFECT_TYPES[t].weight; }, 0);
  var roll = Math.random() * total;
  for (var i = 0; i < types.length; i++) {
    roll -= EFFECT_TYPES[types[i]].weight;
    if (roll < 0) return types[i];
  }
  return types[types.length - 1];
}

function rollEffect() {
  var type = pickEffectType();
  var def = EFFECT_TYPES[type];
  var channel = null;
  if (!def.allChannels) {
    channel = pickEffectChannel();
    if (!channel) return null;
  }

  // This roll used up one roll of every running cooldown; then start this
  // effect's own.
  var cooldowns = global.effectEvent.cooldowns;
  for (var t in cooldowns) {
    if (--cooldowns[t] <= 0) delete cooldowns[t];
  }
  if (def.cooldownRolls) cooldowns[type] = def.cooldownRolls;

  var now = Date.now();
  // cid null + allChannels: true tells the boards it's everyone.
  var roll = {
    id: now, type: type, at: now,
    cid: channel ? channel.cid : null,
    cname: channel ? effectChannelName(channel) : 'All channels',
    cimage: channel ? channel.cimage : null,
    allChannels: !!def.allChannels,
    mult: def.mult || null, until: null, amount: 0
  };

  if (def.mult) {
    roll.until = now + def.durationMs;
    global.effectEvent.boosts[channel ? channel.cid : ALL_CHANNELS_KEY] = {
      type: type, mult: def.mult, until: roll.until, cname: roll.cname, cimage: roll.cimage
    };
  } else if (def.audit) {
    // Flat ranges rather than scaled to the channel's growth -- a day of a
    // heavily ground channel's growth came out in the millions.
    var amount;
    if (def.audit < 0) {
      amount = random(AUDIT_LOSS_MIN, AUDIT_LOSS_MAX + 1);
      // A loss can't take the displayed count below zero.
      amount = Math.min(amount, Math.max(0, Math.round(channel.subscriberCountRealEst)));
    } else {
      amount = random(AUDIT_GAIN_MIN, AUDIT_GAIN_MAX + 1);
    }
    channel.subscriberCountTemp += def.audit * amount;
    channel.subscriberCountRealEst = Math.round(channel.apiSubCount + channel.subscriberCountTemp);
    roll.amount = def.audit * amount;
  }

  global.effectEvent.lastRoll = roll;
  console.log('[effectEvent] ' + type + ' -> ' + roll.cname + ' (' + roll.cid + ')' + (roll.amount ? ' ' + roll.amount : ''));
  return roll;
}

setInterval(function () {
  var ev = global.effectEvent;
  var now = Date.now();
  for (var cid in ev.boosts) {
    if (now >= ev.boosts[cid].until) delete ev.boosts[cid];
  }
  if (!ev.enabled || !ev.nextRollAt || now < ev.nextRollAt) return;
  rollEffect();
  ev.nextRollAt = now + EFFECT_ROLL_INTERVAL_MS;
}, 1000);

app.get('/effectEvent', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var ev = global.effectEvent;
  var now = Date.now();
  var boosts = Object.keys(ev.boosts)
    .filter(function (cid) { return now < ev.boosts[cid].until; })
    .map(function (cid) {
      var all = cid === ALL_CHANNELS_KEY;
      return Object.assign({ cid: all ? null : cid, allChannels: all }, ev.boosts[cid]);
    });
  return res.json({
    enabled: ev.enabled,
    nextRollAt: ev.nextRollAt,
    serverNow: now, // lets boards correct for their own clock being off
    rollIntervalMs: EFFECT_ROLL_INTERVAL_MS,
    lastRoll: ev.lastRoll,
    boosts: boosts
  });
});

// action: "enable" (first roll in EFFECT_ROLL_INTERVAL_MS), "disable" (also
// ends any running boosts, so a 0.5X doesn't outlive the event), or "roll"
// (roll right now and restart the countdown from here).
app.post('/effectEvent', urlencodedParser, function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!isAdminSecret(req.body.secretCode)) return res.status(403).send('wtf');
  var result = applyEffectEventAction(req.body.action);
  if (result.error) return res.status(result.status).json({ msg: result.error });
  return res.json({ msg: 'OK.', enabled: result.enabled, nextRollAt: result.nextRollAt, lastRoll: result.lastRoll });
});

// Shared by /effectEvent and adminApi.js's /effects. Returns the event's
// state, or { error, status } if the action can't be done.
function applyEffectEventAction(action) {
  var ev = global.effectEvent;
  if (action === 'enable') {
    ev.enabled = true;
    ev.nextRollAt = Date.now() + EFFECT_ROLL_INTERVAL_MS;
  } else if (action === 'disable') {
    ev.enabled = false;
    ev.nextRollAt = null;
    ev.boosts = {};
    ev.cooldowns = {};
  } else if (action === 'roll') {
    if (!ev.enabled) return { error: 'Turn the event on first.', status: 400 };
    if (!rollEffect()) return { error: 'No channel to pick from.', status: 500 };
    ev.nextRollAt = Date.now() + EFFECT_ROLL_INTERVAL_MS;
  } else {
    return { error: 'Unknown action.', status: 400 };
  }
  return { enabled: ev.enabled, nextRollAt: ev.nextRollAt, lastRoll: ev.lastRoll };
}

// Announcement banner shown on the live overlay boards. Kept as one
// server-side value (not per-client) so every open board shows the same
// message, and stamped with an id so a page that's already displayed a
// given message doesn't re-trigger its slide-in animation on a later poll.
global.currentAnnouncement = { id: 0, message: '' };

// Slightly longer than the overlay's own ANNOUNCEMENT_DISPLAY_MS (12s), so
// the banner has already faded out on every open board before the server
// drops the message too. Without this, currentAnnouncement stayed "live"
// forever until someone clicked Clear — so admin's status kept reading
// "Live: ..." long after the banner had visually disappeared, and a board
// that reloaded (e.g. from /refresh) after that point would see the same
// id/message again and pop the banner right back up.
var ANNOUNCEMENT_AUTO_CLEAR_MS = 15000;

function setCurrentAnnouncement(message) {
  clearTimeout(global.announcementAutoClearTimer);
  global.currentAnnouncement = { id: Date.now(), message: message };
  if (message) {
    global.announcementAutoClearTimer = setTimeout(function () {
      global.currentAnnouncement = { id: Date.now(), message: '' };
    }, ANNOUNCEMENT_AUTO_CLEAR_MS);
  }
}

app.post('/announcement', urlencodedParser, function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  // The admin password (see isAdminSecret), like the routes below.
  if (!isAdminSecret(req.body.secretCode)) return res.status(403).send('wtf');
  setCurrentAnnouncement((req.body.message || '').toString());
  return res.json({ msg: "OK.", announcement: global.currentAnnouncement });
});

app.get('/announcement', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  return res.json(global.currentAnnouncement);
});

// Announcements queued to go live at a future time instead of immediately.
// A background timer below promotes each one to global.currentAnnouncement
// once its sendAt has passed.
global.scheduledAnnouncements = [];

// Queues message to go live at sendAt (ms timestamp). Returns the queued
// entry, or null if sendAt isn't a future time. Shared by the legacy route
// below and the mobile console API.
function scheduleAnnouncement(message, sendAt) {
  sendAt = parseInt(sendAt);
  if (!sendAt || isNaN(sendAt) || sendAt <= Date.now()) return null;
  var scheduled = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2),
    message: (message || '').toString(),
    sendAt: sendAt
  };
  global.scheduledAnnouncements.push(scheduled);
  return scheduled;
}

// Drops a queued announcement by id. Returns how many were removed (0 or 1).
function cancelScheduledAnnouncement(id) {
  var before = global.scheduledAnnouncements.length;
  global.scheduledAnnouncements = global.scheduledAnnouncements.filter(function (s) {
    return s.id !== id;
  });
  return before - global.scheduledAnnouncements.length;
}

app.post('/announcement/schedule', urlencodedParser, function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!isAdminSecret(req.body.secretCode)) return res.status(403).send('wtf');
  var scheduled = scheduleAnnouncement(req.body.message, req.body.sendAt);
  if (!scheduled) {
    return res.status(400).json({ msg: "sendAt must be a future timestamp (ms)." });
  }
  return res.json({ msg: "OK.", scheduled: scheduled });
});

app.get('/announcement/schedule', function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  return res.json(global.scheduledAnnouncements);
});

app.post('/announcement/schedule/cancel', urlencodedParser, function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!isAdminSecret(req.body.secretCode)) return res.status(403).send('wtf');
  return res.json({ msg: "OK.", removed: cancelScheduledAnnouncement(req.body.id) });
});

// Checked frequently (not just once) so a scheduled announcement goes live
// within a few seconds of its target time rather than waiting for whatever
// long-running timer happened to be already scheduled.
setInterval(function () {
  if (global.scheduledAnnouncements.length === 0) return;
  var now = Date.now();
  var due = global.scheduledAnnouncements.filter(function (s) { return s.sendAt <= now; });
  if (due.length === 0) return;
  global.scheduledAnnouncements = global.scheduledAnnouncements.filter(function (s) { return s.sendAt > now; });
  // If more than one came due in the same tick, the most recently
  // scheduled one wins — same as a normal post overwriting whatever
  // was live before it.
  var next = due[due.length - 1];
  setCurrentAnnouncement(next.message);
}, 5000);

// Tells every open board (fysc3.html, top51display.html, etc.) to reload on
// its next /checkForRefresh poll. Shared by /refresh and the mobile console.
function triggerGlobalRefresh() {
  isRefreshing = true;
  refreshAckedClients.clear(); // new refresh cycle — nobody's seen it yet
  // Safety net: isRefreshing should get cleared once every currently-open
  // page has acknowledged it, but there's no way to know how many pages
  // are actually open. If one never polls again (closed tab, crashed
  // browser source, etc.) the flag would otherwise stay true forever and
  // any NEW client_id that starts polling later would immediately be told
  // to refresh too. 30s is comfortably longer than the polling interval
  // any page uses, so a legitimate refresh always gets through first.
  clearTimeout(global.refreshExpiryTimer);
  global.refreshExpiryTimer = setTimeout(() => {
    isRefreshing = false;
  }, 30000);
}

app.get('/refresh', (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  triggerGlobalRefresh();
  return res.send("A new refresh has been scheduled. This may take a moment!");
});
app.get('/checkForRefresh', (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  // clientId lets each page (fysc3.html, top51display.html, etc.) track its
  // own "have I seen this refresh yet" state, instead of one shared flag
  // that whichever page polls first immediately resets for everyone else.
  // Falls back to the old single-flag behavior if a page doesn't send one.
  var clientId = req.query.clientId;
  if (!clientId) {
    var oneTime = isRefreshing;
    isRefreshing = false;
    return res.json({isRefreshing: oneTime});
  }
  if (isRefreshing && !refreshAckedClients.has(clientId)) {
    refreshAckedClients.add(clientId);
    return res.json({isRefreshing: true});
  }
  return res.json({isRefreshing: false});
});

// Private mobile console (fysca_privateadminpanelmobile). Unlike the legacy
// admin routes above, everything under /admin/api needs a password-issued
// token — see adminApi.js.
require('./adminApi')(app, {
  FCData: FCData,
  setCurrentAnnouncement: setCurrentAnnouncement,
  scheduleAnnouncement: scheduleAnnouncement,
  cancelScheduledAnnouncement: cancelScheduledAnnouncement,
  triggerGlobalRefresh: triggerGlobalRefresh,
  createFCChannel: createFCChannel,
  removeFCChannel: removeFCChannel,
  loadPerfConfig: loadPerfConfig,
  updatePerfConfig: updatePerfConfig,
  applyEffectEventAction: applyEffectEventAction
});

app.post('/est/tiktok/postSubGain', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    if(u.body.cid == "all") {
	UpdateDaemonTT3();	
	return res.json({msg:"OK."});
    }
    if(TikTokData[u.body.cid]) {
      if(u.body.setGain != "auto") {
        TikTokData[u.body.cid].manualGain = true;
        TikTokData[u.body.cid].estSubGain = parseInt(u.body.setGain);
      } else if(u.body.setGain == "auto") {
        TikTokData[u.body.cid].manualGain = null;
      }
    }
    TikTokData[u.body.cid].expiresNow = false;
    return res.json({msg:"OK.", result: TikTokData[u.body.cid].estSubGain});

  } else {

    return res.send('wtf');

  }
})
app.post('/est/tiktok/importSubGains', urlencodedParser, function (u, res) {
  var req = u;
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    if(TikTokData[u.body.cid]) {
        //TikTokData[u.body.cid].manualGain = true;
        TikTokData[u.body.cid].subGains = req.body.rawInputData;
	var tmpgains = [];
    }
    //TikTokData[u.body.cid].expiresNow = false;
    return res.json({msg:"OK.", result: TikTokData[u.body.cid].subGains});

  } else {

    return res.send('wtf');

  }
})
app.post('/est/youtube/importSubGains', urlencodedParser, function (u, res) {
  var req = u;
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdminSecret(u.body.secretCode)){
    if(Data[u.body.cid]) {
        //Data[u.body.cid].manualGain = true;
        Data[u.body.cid].subGains = req.body.rawInputData;
	var tmpgains = [];
    }
    //TikTokData[u.body.cid].expiresNow = false;
    return res.json({msg:"OK.", result: Data[u.body.cid].subGains});

  } else {

    return res.send('wtf');

  }
})
// https://expressjs.com/en/starter/basic-routing.html
function UpdateDaemon1() {
  savedata(Data);
  savekeysdata(Keys);
  savepromodata(PromoData);
  savettdata(TikTokData);
  //savedsdata(DataSet);
  saverobloxdata(ItemData);
  saveidsdata(IDData);
  savefcdata(FCData);
  saveCommandUsage(CommandUsage);
  // (Used to also do `tokenSecret = makeid(172);` here. With no `var
  // tokenSecret` in this file that assigned global.tokenSecret, silently
  // rotating the login/captcha signing secret every 150s and logging every
  // channel out. The persisted secret above is the only one now.)
  _signatures = [];
}
function updateCounters() {
  for (const [key, e] of Object.entries(Data)) {
    if(e) {
    	startCalcAvgSubs(e, (Date.now()/1000)-(e.lastTime/1000), true);
    }
  }
}
function updateCountersFC() {
  for (const [key, e] of Object.entries(FCData)) {
    if(e) {
   	 startCalcAvgSubs(e, (Date.now()/1000)-(e.lastTime/1000), false);
    }
  }
}
function updateCountersTT() {
  for (const [key, e] of Object.entries(TikTokData)) {
    startCalcAvgSubsTT(e, (Date.now()/1000)-(e.lastTime/1000));
  }
}
function updateCountersRbxItems() {
  for (const [key, e] of Object.entries(ItemData)) {
    //startCalcAvgSubs(e, 0);
    //RbxFormula(val, Min, Max, g)
    if(e.lastPublished !== undefined) {
      e.subscriberCountTemp = Math.abs(RbxFormula((e.lastPublished/1000)-(Date.now()/1000), getMin(e.estSubGain), getMax(e.estSubGain), e.estSubGain));
    }
  }
}
//https://catalog.roblox.com/v1/favorites/assets/<itemid>/count
function UpdateDaemonRoblox() {
  for (const [key, e] of Object.entries(ItemData)) {
    //var e = value;
    //console.log(e);
    var url = 'https://catalog.roblox.com/v1/favorites/assets/'+e.cid+'/count';
    request(
      {
        method: "GET",
        url: url
      },
      function(err, response, text) {
        if (err || text == undefined) {
          return;
        }
        console.log(text);
        e.estSubGain = parseInt(text);
      });
  }
}
function UpdateDaemonTT() {
    for (const [key, e] of Object.entries(TikTokData)) {

        e.subGainsPerDay = [];
        //var e = value;
        //console.log(e);
        //https://api.allorigins.win/raw?url=https://www.tiktok.com/node/share/user/@CharliDamelio
        //var h = {
        // //         'Accept': 'application/json',
        // //         'User-Agent': 'okhttp/3.10.0.1',
        // //         'passport-sdk-version': '19',
        // //         'sdk-version': '2',
        // //         'X-SS-REQ-TICKET': Math.floor(Date.now()),
        // //         'X-Khronos': Math.floor(Date.now()/1000),
        // //         'Host': 'api-h2.tiktokv.com',
        // //         'Connection': 'Keep-Alive',
        // //         'Cookie': '...'
        // //     };
        var eachHost = require('./verifyKeys.json');
        var pickOneKey = eachHost[random(0, eachHost.length)];
        //var pickOneName = "https://api-details.livecounts.me";
        //var url = "http://api-details.livecounts.me/apis/tiktok_api/doNotStealThis?q="+e.cid;   
        //var url = pickOneName+"/apis/tiktok_api/doNotStealThis?q="+e.cid;
        //const TikTokScraper = require('tiktok-scraper');
        var newVKey = "verify_l5mk4wbm_ncwDu8ZN_lFi1_49DC_Awhw_c2VgOLiIp3FX"; // "verify_"+makeid(36);

        const cheerio = require("cheerio");
        const axios = require('axios');


// Middleware function to restrict access by IP range
const restrictIPMiddleware = (req, res, next) => {
    // Get the client's IP address
    const clientIP = req.connection.remoteAddress;

    // Convert IPv6-mapped IPv4 address to IPv4 format
    const ipv4 = clientIP.includes('::ffff:') ? clientIP.split('::ffff:')[1] : clientIP;

    // Log the client's IP address for debugging
    console.log('Client IP:', ipv4);

    // Define allowed IP ranges
    const allowedIPRanges = [
        { start: '149.0.0.0', end: '149.255.255.255' },
        { start: '86.0.0.0', end: '86.255.255.255' },
        { start: '85.0.0.0', end: '85.255.255.255' }
        // Add more ranges if needed
    ];

    // Check if the client's IP is within the allowed ranges
    const isAllowed = allowedIPRanges.some(range => {
        const start = ipToInt(range.start);
        const end = ipToInt(range.end);
        const client = ipToInt(ipv4);
        return client >= start && client <= end;
    });

    // Log the check result for debugging
    console.log('Allowed:', isAllowed);

    // If the client's IP is allowed, proceed
    if (isAllowed) {
        next();
    } else {
        res.status(403).send('Access forbidden');
    }
};

// Helper function to convert IP address to integer representation
function ipToInt(ip) {
    return ip.split('.').reduce((acc, octet) => (acc << 8) + parseInt(octet, 10), 0) >>> 0;
}

// Apply the IP restriction middleware to all routes
app.use(restrictIPMiddleware);

// Define your routes and application logic below
// For example:
app.get('/', (req, res) => {
    res.send('Welcome! Your IP is allowed.');
});


        axios.get('https://www.tiktok.com/@' + e.cid)
            .then(res1 => {

                const $ = cheerio.load(res1.data);
                //return res.json(JSON.parse($("#SIGI_STATE").text()));
                (async () => {

                    try {
                        var a = JSON.parse($("#SIGI_STATE").text());
                        //console.log(a);
                        //a = a.props.pageProps;
                        if (!a) {
                            return;
                        }
                        if (!a.UserModule.users[e.cid]) {
                            return;
                        }
                        if (a.UserModule.users[e.cid] != undefined) {
                            e.ttimage = a.UserModule.users[e.cid].avatarLarger;
                            e.ttName = a.UserModule.users[e.cid].nickname;
                        }
                        console.log(a.UserModule.stats[e.cid]);
                        //console.log(a)
                        //console.log(text);
                        //e.cimage = a.items[0].snippet.
                        /*var padd = pad(
                            TikTokData[req.params.cid].apiSubCount.toString().substring(3).length
                        );*/

                        if (e.apiSubCount != tiktokfix(a.UserModule.stats[e.cid].followerCount) && e.oldAPISubCount == 0) {
                            //var estSubGainAutomatic = ();
                            //e.oldAPISubCount = a.UserModule.stats[e.cid].followerCount;
                            //e._ViewCount = a.items[0].statistics.subscriberCount;
                            //e.lastTime = Date.now();
                            e.apiSubCount = tiktokfix(a.UserModule.stats[e.cid].followerCount);
                            e.subscriberCountTemp = 0;
                            e.expiresNow = false;
                            e.slowDownTimer = 0;
                            //e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round((e.subscriberCountRealEst-e.subGainsPerDay[e.subGainsPerDay.length-1].currentAPICount)), timeNS: Date.now()});
                         //e.subGains.push((e.apiSubCount - e.oldAPISubCount));
                            e.subGainsv2.push(e.apiSubCount);
                        }
                        if (e.heartCount == undefined) {
                            e.heartCount = 0;
                            e.gainedHearts = 0;
                        }
                        if (e.heartCount != parseInt(a.UserModule.stats[e.cid].heart)) {
                            e.gainedHearts = (parseInt(a.UserModule.stats[e.cid].heart) - parseInt(e.heartCount));
                            if (e.heartCountsGains == undefined) {
                                e.heartCountsGains = [];
                            }
                            if (e.heartCountsGains != undefined) {
                                e.heartCountsGains.push(e.gainedHearts);
                            }
                            if (e.heartCountsGains.length >= 60) {
                                e.heartCountsGains.shift();
                            }
                            e.heartCount = parseInt(a.UserModule.stats[e.cid].heart);
                            e.lastTime = Date.now();
                        }
                        //var a1 = parseInt(getEstSubGain(a.UserModule.stats[e.cid].followerCount, e.apiSubCount, Date.now(), e.lastTime));
                        if (e.apiSubCount != tiktokfix(a.UserModule.stats[e.cid].followerCount)) {
					e.lastTime1 = Date.now();
					//if(e.manualGain != true) { 
						//e.estSubGain = Math.round(calculate(e.subGains, 60));           
					//}         
			           //var s = calculate();
                    		 //e.estSubGain = Math.round(calculate(e.subGains, 30));                    
                            //var estSubGainAutomatic = ();
                            //e.oldAPISubCount = a.UserModule.stats[e.cid].followerCount;
                            //e._ViewCount = a.items[0].statistics.subscriberCount;
                            //e.estSubGain = parseInt(getEstSubGain(a.UserModule.stats[e.cid].followerCount, e.apiSubCount, Date.now(), e.lastTime));
                            e.lastTime = Date.now();
                            //e.oldAPISubCount = a.UserModule.stats[e.cid].followerCount;
                            e.apiSubCount = tiktokfix(a.UserModule.stats[e.cid].followerCount);
                            e.subscriberCountTemp = 0;
                            e.expiresNow = false;
                            e.slowDownTimer = 0;
                            //e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round((e.subscriberCountRealEst-e.subGainsPerDay[e.subGainsPerDay.length-1].currentAPICount)), timeNS: Date.now()});
                            //e.subGains.push((e.apiSubCount - e.oldAPISubCount));
                            e.subGainsv2.push(e.apiSubCount);
                            e.boostMax = (e.estSubGain / 8640);
                            e.boostMin = (e.estSubGainMin / 8640);
                            if (!anomalies["tiktok"]) return;
                            if (anomalies["tiktok"][e.cid]) {
                                anomalies["tiktok"][e.cid] = {
                                    max: new AnomalyDetection({ confidenceInterval: 3, trendingFactor: 55 }),
                                    min: new AnomalyDetection({ confidenceInterval: 4, trendingFactor: 55 })
                                };
                            }
                        }
                        e.userId = a.UserModule.users[e.cid].id;
                    } catch (error) {
                        console.log(error);
                    }

                })();
                //e.gainSpeed = Math.round(calculate(e.subGains, 60));
            }).catch((err) => {
                console.log(err)
            })
        //e.estSubGain = parseInt(calculate(e.subGains, 60));
        //startCalcAvgSubs(e, Date.now() / 1000 - e.lastTime / 1000);

        //savedata(Data);
    }
}

function isString(obj)
{
    return obj !== undefined && obj !== null && obj.constructor == String;
}
var Hour = new Date().getUTCHours();
var dates = new Date().getDay();
var _hourToAudit = 0;
var firstRun = false;
function sleepy(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Round-number subscriber thresholds used for the Discord "milestone"
// alert below -- NOT the same as the e.apiSubCount != ... check further
// down, which fires on basically every poll (that field is never actually
// kept in sync for YouTube channels) and would spam the webhook if used
// directly.
var MILESTONE_THRESHOLDS = [
  1000, 5000, 10000, 25000, 50000, 100000, 250000, 500000,
  1000000, 2500000, 5000000, 10000000, 25000000, 50000000,
  100000000, 250000000, 500000000, 1000000000
];
// Returns the highest threshold that newCount reaches but oldCount hadn't
// yet, or null if nothing was crossed between the two.
function highestMilestoneCrossed(oldCount, newCount) {
  var crossed = null;
  for (var i = 0; i < MILESTONE_THRESHOLDS.length; i++) {
    var t = MILESTONE_THRESHOLDS[i];
    if (newCount >= t && oldCount < t) crossed = t;
  }
  return crossed;
}

// Applies one YouTube channels.list result item to its matching FCData
// entry. Split out of UpdateDaemonYT so that function can request many
// channels per API call instead of one call per channel.
function applyYtChannelStats(e, item) {
    if (item.snippet != undefined) {
        var oldCimage = e.cimage;
        e.cimage = item.snippet.thumbnails.high.url || "";
        if (e.cimage && e.cimage !== oldCimage) queueAvatarSave(e.cid);
        e.cname = item.snippet.title || "";
        e.cUrl = item.snippet.customUrl || "";
        // Only a fraction of channels have this filled in (it's the
        // "Country" field under the channel's About page) — leave whatever
        // we already have alone rather than clearing it on a poll where
        // YouTube happens not to return it.
        if (item.snippet.country) {
            e.country = item.snippet.country;
        }
        // When the channel was made (ISO date) -- fysc3_top105 and
        // scene_main only tag a channel entering their board as NEW if it's
        // actually a new one.
        if (item.snippet.publishedAt) {
            e.channelCreatedAt = item.snippet.publishedAt;
        }
    }
    if (!item.statistics) return;

    if (anomalies[e.cid] == undefined) {
        anomalies[e.cid] = new AnomalyDetection({ confidenceInterval: 4, trendingFactor: random(55, 100) });
    }
    if (anomalies2[e.cid] == undefined) {
        anomalies2[e.cid] = new AnomalyDetection({ confidenceInterval: 4.6, trendingFactor: 43 });
    }
    if (anomaliesInc[e.cid] == undefined) {
        anomaliesInc[e.cid] = new AnomalyDetection({ confidenceInterval: 4, trendingFactor: random(55, 100) });
    }
    if (e.viewCount == undefined) {
        e.viewCount = 0;
        e.gainedViews = 0;
    }
    if (e.viewCount != parseInt(item.statistics.viewCount)) {
        e.gainedViews = (parseInt(item.statistics.viewCount) - parseInt(e.viewCount));
        if (!e.viewCountsGains) {
            e.viewCountsGains = [];
        }
        if (e.viewCountsGains) {
            e.viewCountsGains.push(Math.abs(e.gainedViews));
        }
        if (e.viewCountsGains.length >= 100) {
            e.viewCountsGains.shift();
        }
        e.viewCount = parseInt(item.statistics.viewCount);
        if (e.viewCountEst) {
            e.viewCountEst = e.viewCount;
        }
    }
    if (e.viewCount && e.viewCountEst == undefined) {
        e.viewCountEst = e.viewCount;
        e.gainedViewsEst = 0;
    }
    if (e.estViewsGains == undefined) {
        e.viewCountsGains = [];
    }
    //Gaining
    if (e.apiSubCount != parseInt(item.statistics.subscriberCount)) {
        e.estSubGaintimeMin = 0;
        e.estSubGaintimeMax = 0;
        e.auditCount = 0;
        e.ml1 = [];
        e.lastTime = Date.now();
        e.lastTime1 = Date.now();
        anomalies2[e.cid] = new AnomalyDetection({ confidenceInterval: 4.6, trendingFactor: 43 });
        anomalies[e.cid] = new AnomalyDetection({ confidenceInterval: 4, trendingFactor: random(55, 100) });
        anomaliesInc[e.cid] = new AnomalyDetection({ confidenceInterval: 4, trendingFactor: random(55, 100) });
        e.expiresNow = false;
        e.boostMax = (e.estSubGain / 8640);
        e.boostMin = (e.estSubGainMin / 8640);
        var newSubCount = parseInt(item.statistics.subscriberCount);
        var milestone = highestMilestoneCrossed(
          e.lastMilestoneCount !== undefined ? e.lastMilestoneCount : newSubCount,
          newSubCount
        );
        if (milestone !== null) {
          console.log("new milestone for cid: ", e.cid, newSubCount);
          sendDiscordAlert(
            (e.cname || e.cid) + ' hit a new milestone!',
            (e.cname || e.cid) + ' (' + e.cid + ') just crossed ' + milestone.toLocaleString() +
              ' subscribers -- now at ' + newSubCount.toLocaleString() + '.',
            16766720 // gold -- milestone reached
          );
        }
        e.lastMilestoneCount = newSubCount;
        e.ml = undefined;
        e.ml1 = [];
        e.retBack = [];
        e.slowDownTimer = 0;
        if (!anomalies["youtube"]) return;
        if (anomalies["youtube"][e.cid]) {
            anomalies["youtube"][e.cid] = {
                max: new AnomalyDetection({ confidenceInterval: 3, trendingFactor: 55 }),
                min: new AnomalyDetection({ confidenceInterval: 4, trendingFactor: 55 }),
                subCountAuditDown: new AnomalyDetection({ confidenceInterval: 4, trendingFactor: 55 }),
                subCountAuditUp: new AnomalyDetection({ confidenceInterval: 6, trendingFactor: 55 })
            };
        }
    }
    if (e.verified == undefined) {
        e.verified = false;
    }
    e.now = Date.now();
}

// YouTube's channels.list endpoint accepts up to 50 comma-separated ids per
// call. Batching into groups of 50 instead of firing one request per
// channel turns ~150 simultaneous outbound requests every cycle (at current
// channel counts) into ~3 — far less connection/response-burst pressure on
// the event loop, and far less API quota spent.
const YT_BATCH_SIZE = 50;

function UpdateDaemonYT() {
    Hour = new Date().getUTCHours();
    const entries = Object.entries(FCData);

    for (let i = 0; i < entries.length; i += YT_BATCH_SIZE) {
        const batch = entries.slice(i, i + YT_BATCH_SIZE);
        const idToEntry = {};

        batch.forEach(function ([key, e]) {
            e.subGainsPerDay = [];
            e.cbannerimg = "https://www.banner.yt/" + e.cid;
            idToEntry[e.cid] = e;
            if (e.socialMedias == undefined) {
                e.socialMedias = [];
            }
            if (e.Bio == undefined) {
                e.Bio = "";
            }
            if (e.discordServers == undefined) {
                e.discordServers = [];
            }
        });

        const ids = batch.map(function ([key, e]) { return e.cid; }).join(',');
        const url =
            "https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=" +
            ids + '&key=' + getKey();

        request(
            {
                method: "GET",
                url: url,
                json: true,
                headers: {}
            },
            function (err, response, text) {
                if (err || typeof text !== "object" || !text || !text.items) {
                    return;
                }
                text.items.forEach(function (item) {
                    var e = idToEntry[item.id];
                    if (e) {
                        applyYtChannelStats(e, item);
                    }
                });
            }
        );
    }

    firstRun = true;
    _hourToAudit = Hour;
}

  //dates = new Date().getDay();
//  console.log(DataSet);
  //savedata(Data);

function UpdateDaemon3() {
  var temp1 = [];
	//anomalies[e.cid] = new AnomalyDetection({confidenceInterval:4, trendingFactor: random(55, 100)});
	if(!anomalies["tiktok"]) {
		anomalies["tiktok"] = [];
	}
	if(!anomalies["youtube"]) {
		anomalies["youtube"] = [];
	}
  for (const [key, e] of Object.entries(Data)) {
		if(!e.estViewsGains1) {
			e.estViewsGains1 = [];	
		}
		temp1.push(e.cid);
		if(e.subGains && e.manualGain != true) { // && e.manualGain != true
			if(e.estViewsGains1 && e.gainedViewsEst) {
				//e.viewCount = e.viewCountEst;
				console.log(e.gainedViewsEst);
				e.estViewsGains1.push(Math.abs(e.gainedViewsEst));
			}
			if(e.estViewsGains1 && e.estViewsGains1.length >= 100) {
				e.estViewsGains1.shift();
			}
			if(!e.estSubGainOrig) {
				e.estSubGainOrig = 0;	
			}
			if(!e.estSubGainN) {
				e.estSubGainN = 0;
			}
			//e.estSubGain = Math.round(calculate(e.subGains,100));


			e.estSubGain = Math.round(calculate(e.subGains,100));
			
			//e.estSubGain = Math.round((e.apiSubCount / (calculate(e.subGains, 30) / parseInt(e.viewCountEst))));
			//e.gainSpeed = Math.round(calculate(e.subGains,100));
			//if(linearRegression(e.subGains, e.estViewsGains1).gain != null) {
			//e.estSubGain = Math.round(((((((e.estSubGain1)+(e.estViewToSubGain)/100))*100)/(Date.now()/1000)*(e.lastTime/1000))/60));
			//}
			var subGains = e.subGains;
			var slSubGains = subGains;
			//const arrAvg = arr => arr.reduce((a,b) => a + b, 0)
			//e.viewToSubsRatio = calculate(e.viewCountsGains,60)/calculate(e.subGains,60);
			//if() {
			//e.estSubGain = Math.round(calculate(e.estViewsGains1, 60));
			e.estViewToSubGain = Math.round(calculate(e.viewCountsGains, 100));
			//e.estViewToSubGainMin = Math.round(e.estViewToSubGain/2);
				//e.dailyGain = Math.round(calculate11(e.subGains,Math.abs(e.viewCountsGains)))
			//}
			e.estSubGain1 = Math.round(calculate(e.subGains, 60));
			e.subGainAdded = ((((((e.estSubGain1)+(e.estViewToSubGain)/100))*100)/(Date.now()/1000)*(e.lastTime/1000))/60);
//			let estGain = (0.5+((u.estSubGain/60)/60));
// 			let estGainMin = -(0.5+((u.estSubGainMin/60)/60));
//			e.estSubGainNew += random(estGainMin, estGain);
			e.estSubGainSmth = Math.round(e.estSubGain1);
			//e.estSubGain1 = Math.floor(((((((((calculate(e.subGains, 30)) / 60)))) * 28) / 100) - ((e.lastTime/1000) - (Date.now()/1000))) + (((e.gainedViews/60)*28)/100));
			e.estSubGain1 = Math.round((calculater(e.subGains)*Math.abs(e.gainedViews))/60)
			e.estSubGain2 = Math.floor(((((e.estSubGain1 / 60) / 60)) * 28) / 100);
			//e.estSubGain = Math.round((e.estSubGain2/60)/28);
			//e.estSubGain = Math.floor(((((((calculate(e.subGains, 30)) / 60)))) * 28) / 100);
			//e.subsToViewRatio = calculate(e.subGains,60)/calculate(e.viewCountsGains,60);
			//e.addItUp = e.subsToViewRatio;
			//((e.gainedViews/100)/86400)
			//e.estSubGain = parseInt((((e.gainedViews/100)/8640))^calculate(e.subGains,60))))))));
			//e.estSubGain = parseInt((((((Date.now()/1000) + (e.dailyGain * e.gainedViews) / 60 / 60) / 60)/1000)));
			e.gainedSubs = Math.round(e.gainedPerDaily/((Date.now()/1000)-(e.lastTime/1000)))
			// 1630124687/60/60/60/60*28
			// Math.floor(((((1630124687 / 60) / 60) / 60) / 60) * 28)
			// Math.floor((((((1630124687 / 60) / 60) / 60) / 60) * 28) / 100)
			//e.estSubGain = Math.floor((((((((e.gainedViews/e.dailyGain)) / 60) / 60) / 60) / 60) * 28) / 100)
			//e.estSubGain = Math.round(((((e.dailyGain*60)))*60)/100);
			//e.estSubGain = Math.round(calculate(e.subGains,100)+e.dailyGain);
			//e.estSubGain = Math.round(linearRegression(e.subGains, e.viewCountsGains));
			//e.estSubGain = Math.round(linearRegression(e.subGains, e.estViewsGains).gain);
			//if(linearRegression(e.subGains, e.estViewsGains1).gain != null) {
			console.log(e.estViewsGains1);
			//}
			//if(e.viewCountsGains !== undefined) {
		if(!e.estSubGainMin) {
			e.estSubGainMin = e.estSubGain/24;
		}
			//e.estSubGain = parseInt((e.viewCount/864000)/2);
			console.log("new viewcount for: "+e.cname, e.viewCount);
			console.log("new subgain for: "+e.cname, e.estSubGain);
		}	
			if(!e.boostMax && !e.boostMin) {
				e.boostMax = (e.estSubGain/8640);
				e.boostMin = (e.estSubGainMin/8640);
			}
			e.boostMax += (1/e.estSubGain);
			e.boostMin += (1/e.estSubGainMin);
			e.estBoostGainMin = Math.round(e.estSubGainMin)
			e.estBoostGainMax = Math.round(e.estSubGain)
			if(e.estBoostGainMin > e.estSubGain) {
				e.boostMax -= (1/e.estSubGain);
			} else if(e.estSubGain > e.estBoostGainMin) {
				e.boostMin -= (1/e.estSubGainMin);
			}
			if(e.estBoostGainMin > (e.gainedViews/100)) {
				e.boostMax -= (1/e.estSubGain);
			} else if((e.gainedViews/100) > e.estBoostGainMin) {
				e.boostMin -= (1/e.estSubGainMin);
			}
			

	if(!anomalies["youtube"][e.cid]) {
		anomalies["youtube"][e.cid] = {
			max: new AnomalyDetection({confidenceInterval:3, trendingFactor: 55}),
			min: new AnomalyDetection({confidenceInterval:4, trendingFactor: 55}),
			subCountAuditDown: new AnomalyDetection({confidenceInterval:4, trendingFactor: 55}),
			subCountAuditUp: new AnomalyDetection({confidenceInterval:6, trendingFactor: 55})
		};
	}
	/*
	var anomalyMax = anomalies["youtube"][e.cid].max.pushMeta(e.estSubGain);
	if(anomalyMax.anomaly == true) {
		e.estSubGain -= random(0,anomalyMax.stddev);
	}
	var anomalyMin = anomalies["youtube"][e.cid].min.pushMeta(e.estSubGainMin );
	if(anomalyMin.anomaly == true) {
		e.estSubGainMin -= random(0,anomalyMin.stddev);
	}*/
	/*
	var anomalyUp = anomalies["youtube"][e.cid].subCountAuditUp.pushMeta(e.subscriberCountTemp);
	if(anomalyUp.anomaly == true) {
		Minutes = new Date().getMinutes();
		e.subscriberCountTemp += Math.abs(random(0,anomalyUp.stddev));
	}
	var anomalyDown = anomalies["youtube"][e.cid].subCountAuditDown.pushMeta(e.subscriberCountTemp);
	if(anomalyDown.anomaly == true) {
		Minutes = parseInt((new Date().getMinutes()));
		e.subscriberCountTemp -= Math.abs(random(0,anomalyDown.stddev));
	}*/
	//Minutes
	if(e.subGains == undefined) {
		e.subGains = [];
	}
        if(e.subGainsv2 == undefined) {
		e.subGainsv2 = [];
		//for(var i = 0; i<100;i++) { e.subGainsv2.push(e.apiSubCount); }
	}
	var day = new Date().getDay();
	if(e.gainDay == undefined) {
		e.gainDay = -9999;
	}
	if(e.subGains.length >= 100 && e.gainDay != day) {
		//e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round(u.subscriberCountRealEst), timeNS: Date.now()});
		e.subGains.shift();
		//e.gainDay = day;
		//e.subGainsPerDay = filteredItems;
		//e.subGains = filteredItems1;
		//console.log(filteredItems1)
		//e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round(e.subscriberCountTemp-e.subGainsPerDay[e.subGainsPerDay.length-1]), timeNS: Date.now()});
	} else 	if(e.subGainsv2.length >= 100 && e.gainDay != day) {
		e.subGainsv2.shift();
		//e.gainDay = day;
		//e.subGainsPerDay = filteredItems;
		//e.subGainsv2 = filteredItems1;
		//console.log(filteredItems1)
		//e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round(e.subscriberCountTemp-e.subGainsPerDay[e.subGainsPerDay.length-1]), timeNS: Date.now()});
	}
	else if(e.gainDay != day) {
		e.gainDay = day;
		e.subGains.push((e.apiSubCount - e.oldAPISubCount));
		e.oldAPISubCount = e.apiSubCount;
		//console.log("Gained: ", Math.round((e.subscriberCountRealEst-e.subGainsPerDay[e.subGainsPerDay.length-1].currentAPICount)));
		//const items = e.subGains;
		//const i = 0
		//const filteredItems = items.slice(0, i).concat(items.slice(i+1, items.length))
		//e.subGainsPerDay = filteredItems;
		//e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round((e.subscriberCountRealEst-e.subGainsPerDay[e.subGainsPerDay.length-1].currentAPICount)), timeNS: Date.now()});
	}
        if(e.estSubGain && e.manualGain != true) {
          e.rankScore = parseInt(((Math.round(e.apiSubCount+e.subscriberCountTemp)/e.estSubGain)));
	  e.ranked=((Date.now()*e.rankScore+e.estSubGain/e.estSubGain));
	  e.rankedPop=((Date.now()*e.rankScore-e.estSubGain/e.estSubGain));
	  e.unpopscore = parseInt(e.ranked/Date.now());
	  e.popscore = parseInt(e.rankedPop/Date.now());
	  e.rank = Math.round((temp1.length/Wilson(e.popscore,e.unpopscore)));
        } else {
          e.rankScore = 1;
        }
  }
  temp1 = [];
  for (const [key, e] of Object.entries(TikTokData)) {
		temp1.push(e.cid);
		if(e.subGains && e.manualGain != true) {
			var subGains = e.subGains;
			var slSubGains = subGains;
			//e.estSubGain = Math.round(calculate(e.subGains,100));
//			if(e.heartCountsGains != undefined && e.heartCountsGains.length >= 10) {
//				console.log(e.heartCountsGains);
//				e.estSubGain = Math.round(linearRegression(e.subGains, e.heartCountsGains).gain);
//			} else {
//				e.estSubGain = Math.round(calculate(e.subGains,60));
//			}
			if(!e.estSubGainN) {
				e.estSubGainN = 0;
			}
			

			e.estSubGain = Math.round(calculate(e.subGains,100));
					

			//e.estSubGain = Math.round((e.apiSubCount / (calculate(e.subGains, 30) / parseInt(e.heartCount))));

			//e.estSubGain = parseInt(calculate(e.subGains, 60));
		if(!e.estSubGainMin) {
			e.estSubGainMin = e.estSubGain/24;
		}
		
			//e.estSubGain = parseInt((e.viewCount/864000)/2);
			console.log("new viewcount for: "+e.cname, e.viewCount);
			console.log("new subgain for: "+e.cname, e.estSubGain);
		}	
			if(!e.boostMax && !e.boostMin) {
				e.boostMax = (e.estSubGain/8640);
				e.boostMin = (e.estSubGainMin/8640);
			}
			e.boostMax += (1/e.estSubGain);
			e.boostMin += (1/e.estSubGainMin);
			e.estBoostGainMin = Math.round(e.estSubGainMin)
			e.estBoostGainMax = Math.round(e.estSubGain)
			if(e.estBoostGainMin > e.estSubGain) {
				e.boostMax -= (1/e.estSubGain);
			} else if(e.estSubGain > e.estBoostGainMin) {
				e.boostMin -= (1/e.estSubGainMin);
			}
			
			if(e.estBoostGainMin > (e.gainedHearts/100)) {
				e.boostMax -= (1/e.estSubGain);
			} else if((e.gainedHearts/100) > e.estBoostGainMin) {
				e.boostMin -= (1/e.estSubGainMin);
			}
	if(!anomalies["tiktok"][e.cid]) {
		anomalies["tiktok"][e.cid] = {
			max: new AnomalyDetection({confidenceInterval:3, trendingFactor: 55}),
			min: new AnomalyDetection({confidenceInterval:4, trendingFactor: 55})
		};
	}
	var anomalyMax = anomalies["tiktok"][e.cid].max.pushMeta(e.estBoostGainMax);
	if(anomalyMax.anomaly == true) {
		e.boostMax -= random(0,anomalyMax.stddev);
	}
	var anomalyMin = anomalies["tiktok"][e.cid].min.pushMeta(e.estBoostGainMin);
	if(anomalyMin.anomaly == true) {
		e.boostMin -= random(0,anomalyMin.stddev);
	}
		//e.estSubGainMin = parseInt(gain/2);
	if(e.subGains == undefined) {
		e.subGains = [];
	}
        if(e.subGainsv2 == undefined) {
		e.subGainsv2 = [];
		//for(var i = 0; i<100;i++) { e.subGainsv2.push(e.apiSubCount); }
	}
	var day = new Date().getDay();
	if(e.gainDay == undefined) {
		e.gainDay = -9999;
	}
	if(e.subGains.length >= 100 && e.gainDay != day) {
		//e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round(u.subscriberCountRealEst), timeNS: Date.now()});
		e.subGains.shift();
		//e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round(e.subscriberCountTemp-e.subGainsPerDay[e.subGainsPerDay.length-1]), timeNS: Date.now()});
	
		e.subGainsPerDay.shift();
	} else if(e.subGainsv2.length >= 100 && e.gainDay != day) {
		//e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round(u.subscriberCountRealEst), timeNS: Date.now()});
		e.subGainsv2.shift();
		//e.gainDay = day;
		//e.subGainsPerDay = filteredItems;
		//e.subGainsv2 = filteredItems1;
		//console.log(filteredItems1)
		//e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round(e.subscriberCountTemp-e.subGainsPerDay[e.subGainsPerDay.length-1]), timeNS: Date.now()});
		e.subGainsPerDay.shift();
	}
	else if(e.gainDay != day) {
		e.gainDay = day;
		e.subGains.push((e.apiSubCount - e.oldAPISubCount));
		e.oldAPISubCount = e.apiSubCount;
		//console.log("Gained: ", Math.round((e.subscriberCountRealEst-e.subGainsPerDay[e.subGainsPerDay.length-1].currentAPICount)));
		//const items = e.subGains;
		//const i = 0
		//const filteredItems = items.slice(0, i).concat(items.slice(i+1, items.length))
		//e.subGainsPerDay = filteredItems;
		//e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round((e.subscriberCountRealEst-e.subGainsPerDay[e.subGainsPerDay.length-1].currentAPICount)), timeNS: Date.now()});
	}
  }
  var day1 = new Date().getDay();
  Keys.forEach((e)=>{
	if(e.definedQuotaLimit == undefined) {
		e.definedQuotaLimit = 100000;
		e.hasGoneOverQuotaLimit = false;
		e.day = -9999;
	}
	if(e.expiresAt == undefined) {
		e.definedQuotaLimit = 10000000;
	}
	if(e.quotaLimitCounter == undefined) {
		e.quotaLimitCounter = 0;
	}
	if(e.hasGoneOverQuotaLimit == true && e.day == day1) {
		e.disabled = true;
	}
	if(e.hasGoneOverQuotaLimit == true && e.day != day1) {
		e.disabled = false;
		e.hasGoneOverQuotaLimit = false;
		e.quotaLimitCounter = 0;
		e.day = day1;
	}
  });
}
function UpdateDaemonTT3() {
  var cookies = process.env.TT_COOKIE || '';
  for (const [key, e] of Object.entries(TikTokData)) {
    //var e = value;
    //console.log(e);
    console.log(url);
    if(!e.userId) return;
    var url = 'https://www.noxinfluencer.com/ws/mobile/tiktok/trend/'+e.userId +'?type=increase&dimension=sub&interval=daily&window=100';
    console.log(url);
    let Humanoid; try { Humanoid = require("humanoid-js"); } catch (e) { console.log("[TikTok estimate] humanoid-js is not installed (optional) -- skipped"); return; }
    let humanoid = new Humanoid();
    humanoid.get(url)
    .then(res => {
	//if(e.manualGain != null) return;
	if(res == undefined) return;
	var a = JSON.parse(res.body);
      if(typeof res !== "object") {
	   console.log("nope");
        return;
	}

	var Gains = [];
	if(!a.retData) return;
        for(const [e1,e2] of Object.entries(a.retData.history)) {
          // console.log(e2);
          //if(e2.value != 0) {
          Gains.push(e2.value);
          //}
        }
	e.subGains = Gains;
	//e.estSubGain = parseInt(calculate(e.subGains));
	//e,
	//e.estSubGain = parseInt(calculate(e.subGains));
	console.log(e.subGains);
    })
  }
  for (const [key, e] of Object.entries(Data)) {
    //var e = value;
    //console.log(e);
    var url = 'https://www.noxinfluencer.com/ws/mobile/trend/'+e.cid+'?type=total&dimension=sub&interval=daily&window=100';
    console.log(url);
    let Humanoid; try { Humanoid = require("humanoid-js"); } catch (e) { console.log("[TikTok estimate] humanoid-js is not installed (optional) -- skipped"); return; }
    let humanoid = new Humanoid();
    humanoid.get(url)
    .then(res => {
	//if(e.manualGain != null) return;
	if(res == undefined) return;
      if(typeof res !== "object") {
	   console.log("nope");
        return;
	}
	console.log(res.body);
	var a = JSON.parse(res.body);
	if(!a.retData) return;

	var Gains = [];
        for(const [e1,e2] of Object.entries(a.retData.history)) {
          // console.log(e2);
          //if(e2.value != 0) {
          Gains.push(e2.value);
          //}
        }
	e.subGains = Gains;
	//e.estSubGain = parseInt(calculate(e.subGains));
	//e,
	//e.estSubGain = parseInt(calculate(e.subGains));
	console.log(e.subGains);
    })
  }
}
// four possible steps for recreation of yt audit system:
// one: channel id.
// two: view count
// three: api count
// finally four: estimate count

//global.isAudit = function (cid, howmanysubs, abbrCount, estCount) {

function AuditGainCounters() {
	for (const [key, e] of Object.entries(Data)) {
    		//if(defineSpam(e.subscriberCountTemp) == "SPAM") {
		//spamSystemPredict(gainsX, gainsY, countEpochs, estCount)
		if(!e.estSubGaintimeMin) {
			e.estSubGaintimeMin = 0;
		}
		if(!e.estSubGaintimeMax) {
			e.estSubGaintimeMax = 0;
		}
		//if(!e.estSubGain) return;
		//isAudit = function (cid, howmanysubs)
		e.auditCounttimeMin = isAudit(e.cid, e.subscriberCountRealEst, e.viewCountEst, e.estSubGain);
	     if(e.auditCounttimeMin == "INVALID") {
			e.estSubGain -= 1;
		} else if(e.auditCounttimeMin == "VALID") {
			//if(!brainAudit[e.cid]) {
			//}
			e.estSubGain += 1;
		}
	
		e.auditCounttime = isAudit(e.cid, e.estSubGain, e.subGains, Date.now());
    		if(e.auditCounttime == "INVALID") {
			e.estSubGain -= 1;
		} else if(e.auditCounttime == "VALID") {
			//if(!brainAudit[e.cid]) {
			//}
			e.estSubGain += 1;
		}
		e.auditCount = e.auditCounttimeMin || e.auditCounttimeMax;
	}
}
function AuditCounters() {
	for (const [key, e] of Object.entries(Data)) {    		//console.log(defineSpam(e.subscriberCountTemp));
		if(e.statsPerMin2 == undefined) {
			e.statsPerMin2 = -9999;
		}
		if(e.statHistory == undefined) {
			e.statHistory = [];
			//if(!e.subscriberCountRealEst) return;
		} else if(e.statsPerMin2 != new Date().getDay()) {
			if(!e.subscriberCountRealEst) return;
			console.log(e.statHistory);
			if(e.statHistory.length <= 0) {
				e.statHistory.push({subCount: Math.round(e.subscriberCountRealEst), subGain: Math.round(0), totalViews: e.viewCountEst, viewGain: Math.round(0), timeNS: Date.now()});
				e.statsPerMin2 = new Date().getDay();
			}
			e.statHistory.push({subCount: Math.round(e.subscriberCountRealEst), subGain: Math.round(0||((e.subscriberCountRealEst-e.statHistory[e.statHistory.length-1].subCount))), totalViews: e.viewCountEst, viewGain: Math.round(0||((e.viewCountEst-e.statHistory[e.statHistory.length-1].totalViews))), timeNS: Date.now()});
			e.statsPerMin2 = new Date().getDay();
			if(e.statHistory.length >= 100) {
				e.statHistory.shift();
			}
		}
	}
	for (const [key, e] of Object.entries(TikTokData)) {    		//console.log(defineSpam(e.subscriberCountTemp));
		if(e.statsPerMin2 == undefined) {
			e.statsPerMin2 = -9999;
		}
		if(e.statHistory == undefined) {
			e.statHistory = [];
			//if(!e.subscriberCountRealEst) return;
		} else if(e.statsPerMin2 != new Date().getDay()) {
			if(!e.subscriberCountRealEst) return;
			console.log(e.statHistory);
			if(e.statHistory.length <= 0) {
				e.statHistory.push({subCount: Math.round(e.subscriberCountRealEst), subGain: Math.round(0), totalHearts: e.heartCount, viewGain: Math.round(0), timeNS: Date.now()});
			}
			e.statHistory.push({subCount: Math.round(e.subscriberCountRealEst), subGain: Math.round(0||((e.subscriberCountRealEst-e.statHistory[e.statHistory.length-1].subCount))), totalHearts: e.heartCount, viewGain: Math.round(0||((e.heartCount-e.statHistory[e.statHistory.length-1].totalHearts))), timeNS: Date.now()});
			e.statsPerMin2 = new Date().getDay();
			if(e.statHistory.length >= 100) {
				e.statHistory.shift();
			}
		}
	}
}

  // Ping test (checkping.html measures the round trip itself, so this answers right away -- no artificial delay).
  // Also tells the page how long the server has been running.
  app.get('/ping', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, serverTime: Date.now(), uptimeSec: Math.round(process.uptime()) });
  });

  // Serve the HTML file from the 'views' directory
  app.get('/checkping.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'checkping.html'));
  });
  
// Express listens directly (no fastify wrapper). A port that's already taken
// now crashes into handleFatal's restart/alert path instead of fastify
// quietly carrying on with nothing listening.
const PORT = process.env.PORT || 3333;
// HOST=127.0.0.1 (set by npm run live) = only this PC can reach the server; the built-in proxy is the way in.
const HOST = process.env.HOST || "0.0.0.0";
const server = app.listen(PORT, HOST, () => {
  console.log("FYSC is running on http://localhost:" + PORT);
  //checkApiKeys();
  //UpdateDaemon3();
  //UpdateDaemon1();
  //AuditCounters();
  //UpdateDaemonTT3();
  //UpdateDaemon();
  //UpdateDaemonTT();
  //updateCounters();
  //updateCountersTT();
  //checkPromoExpiration();
  //UpdateDaemon3();
  //checkWhatsRecommended();
  //updateCountersFC()
  //setInterval(updateAuditYT, 5000);
  //UpdateDaemonRoblox();
  //setInterval(checkWhatsRecommended, 50000);
  //setInterval(UpdateDaemon3, 2000);
  hypeReward();
  setInterval(updateCountersFC, 1000);
  //setInterval(UpdateDaemonTT3, 18500);
  setInterval(UpdateDaemonYT, 45000);
  //setInterval(checkPromoExpiration,100);
  //setInterval(UpdateDaemonTT, 20000);
  setInterval(UpdateDaemon1, 150000);
  setInterval(hypeReward, 1000);
  setInterval(battleHandle, 1000);
  //setInterval(updateCounters, 1000);
  //setInterval(verifyKeyFinder, 4000);
  //setInterval(updateCountersTT, 1000);
  //setInterval(UpdateDaemonRoblox, 55000);
  //setInterval(updateCountersRbxItems, 4000);
  //setInterval(AuditCounters, 2000);
  //setInterval(AuditGainCounters, 1000);
  //setInterval(findNewKey, 1000);
  //setInterval(checkApiKeys, 50000);
  console.log("Your app is listening on port "+(process.env.PORT || 5213));
  sendDiscordAlert(
    DEPLOYMENT_TAG + ' server started',
    'Listening on port ' + (process.env.PORT || 5213) + ' at ' + new Date().toISOString(),
    3066993 // green -- came up fine
  );

});
// Same idle keep-alive fastify used (72s), so overlays polling every 1-2s
// keep reusing one connection. headersTimeout has to stay above it.
server.keepAliveTimeout = 72 * 1000;
server.headersTimeout = 73 * 1000;